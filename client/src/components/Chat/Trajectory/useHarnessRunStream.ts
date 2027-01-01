import { useCallback, useEffect, useRef, useState } from 'react';
import { harnessRunService, request } from 'librechat-data-provider';
import type { HarnessPublicEvent } from 'librechat-data-provider';
import type { TrajectoryState } from './trajectoryReducer';
import {
  addQueuedSteer,
  applyPublicEvent,
  applyRunSummary,
  createInitialTrajectoryState,
  hasRunEnded,
  isTerminalRunStatus,
  setReconnectState,
} from './trajectoryReducer';

type UseHarnessRunStreamOptions = {
  runId: string | null | undefined;
  /** 'live' subscribes to SSE and auto-reconnects; 'replay' loads snapshot + past events on demand. */
  mode: 'live' | 'replay';
  /** When false (e.g. collapsed historical card), no network requests are made. */
  enabled?: boolean;
  /** Called once when a live run reaches a terminal or waiting_approval state. */
  onTerminal?: (status: string, runId: string) => void;
};

type ParsedSseFrame = {
  id?: string;
  event?: string;
  data: string;
};

function parseSseBuffer(buffer: string, onFrame: (frame: ParsedSseFrame) => void): string {
  const normalized = buffer.replace(/\r\n/g, '\n');
  let remainder = normalized;
  let splitIdx = remainder.indexOf('\n\n');
  while (splitIdx !== -1) {
    const rawBlock = remainder.slice(0, splitIdx);
    remainder = remainder.slice(splitIdx + 2);
    const lines = rawBlock.split('\n');
    let id: string | undefined;
    let event: string | undefined;
    const dataLines: string[] = [];
    for (const line of lines) {
      if (!line || line.startsWith(':')) continue;
      if (line.startsWith('id:')) {
        id = line.slice(3).trim();
      } else if (line.startsWith('event:')) {
        event = line.slice(6).trim();
      } else if (line.startsWith('data:')) {
        dataLines.push(line.slice(5).trimStart());
      }
    }
    if (dataLines.length > 0) {
      onFrame({ id, event, data: dataLines.join('\n') });
    }
    splitIdx = remainder.indexOf('\n\n');
  }
  return remainder;
}

const MAX_RECONNECT_ATTEMPTS = 8;

function isReadDenied(cause: unknown) {
  const error = cause as { status?: number; response?: { status?: number } } | null;
  const status = error?.response?.status ?? error?.status;
  return status === 401 || status === 403 || status === 404;
}

export function useHarnessRunStream({
  runId,
  mode,
  enabled = true,
  onTerminal,
}: UseHarnessRunStreamOptions) {
  const [state, setState] = useState<TrajectoryState>(() =>
    createInitialTrajectoryState(runId ?? ''),
  );
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [canceling, setCanceling] = useState(false);

  const lastSeqRef = useRef(0);
  const readDenied = useRef(false);
  const terminalNotifiedRef = useRef(false);
  const onTerminalRef = useRef(onTerminal);
  onTerminalRef.current = onTerminal;

  useEffect(() => {
    lastSeqRef.current = 0;
    readDenied.current = false;
    terminalNotifiedRef.current = false;
    setState(createInitialTrajectoryState(runId ?? ''));
    setError(null);
    setCanceling(false);
  }, [runId]);

  useEffect(() => {
    if (!runId || !enabled || readDenied.current) return;

    let disposed = false;
    let attempt = 0;
    let expectedSeq = 0;
    let activeController: AbortController | null = null;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;

    const denyRead = () => {
      if (disposed) return;
      disposed = true;
      readDenied.current = true;
      activeController?.abort();
      if (reconnectTimer) clearTimeout(reconnectTimer);
      lastSeqRef.current = 0;
      setState({ ...createInitialTrajectoryState(runId), status: 'unavailable' });
      setLoading(false);
      setError('当前无法读取任务轨迹，请刷新页面后重试。');
    };

    const notifyTerminalOnce = (status: string) => {
      if (mode === 'live' && !terminalNotifiedRef.current && isTerminalRunStatus(status)) {
        terminalNotifiedRef.current = true;
        onTerminalRef.current?.(status, runId);
      }
    };

    const loadSummary = async (): Promise<string | null> => {
      try {
        const summary = await harnessRunService.getRun(runId);
        if (disposed || summary.id !== runId || summary.last_seq < lastSeqRef.current) return null;
        expectedSeq = Math.max(expectedSeq, summary.last_seq);
        setState((prev) => applyRunSummary(prev, summary));
        return summary.status;
      } catch (cause) {
        if (isReadDenied(cause)) denyRead();
        return null;
      }
    };

    const connectStream = async () => {
      if (disposed) return;
      if (lastSeqRef.current === 0) {
        setLoading(true);
      }
      setError(null);

      const openingStatus = await loadSummary();
      if (disposed) return;

      const controller = new AbortController();
      activeController = controller;
      const url = harnessRunService.eventsUrl(runId, lastSeqRef.current);

      try {
        const response = await request.authenticatedFetch(url, {
          method: 'GET',
          headers: {
            Accept: 'text/event-stream',
            ...(lastSeqRef.current > 0 ? { 'Last-Event-ID': String(lastSeqRef.current) } : {}),
          },
          signal: controller.signal,
        });

        if (disposed) return;
        setLoading(false);

        if (!response.ok) {
          if (isReadDenied(response)) return denyRead();
          throw new Error(`SSE HTTP ${response.status}`);
        }

        if (!response.body) throw new Error('Missing event stream');
        setState((prev) => setReconnectState(prev, false, 0));

        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        let terminalStatus: string | undefined;

        while (!disposed) {
          const { done, value } = await reader.read();
          if (disposed) return;
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          buffer = parseSseBuffer(buffer, (frame) => {
            let parsed: HarnessPublicEvent;
            try {
              parsed = JSON.parse(frame.data);
            } catch {
              // Ignore non-JSON heartbeat/diagnostic frames.
              return;
            }
            if (
              parsed?.run_id !== runId ||
              !Number.isSafeInteger(parsed.seq) ||
              parsed.seq <= lastSeqRef.current
            )
              return;
            // The append-only run stream includes empty projections. Never jump over one.
            if (parsed.seq !== lastSeqRef.current + 1) throw new Error('Missing progress event');
            lastSeqRef.current = parsed.seq;
            attempt = 0;
            setState((prev) => applyPublicEvent(prev, parsed));
            if (['run_completed', 'run_failed', 'run_cancelled'].includes(parsed.event_type)) {
              terminalStatus = parsed.event_type.slice(4);
            }
          });
        }

        if (disposed) return;

        // Refresh final run snapshot (picks up final output_artifacts & todos).
        const latestStatus = await loadSummary();
        if (disposed) return;

        if (lastSeqRef.current < expectedSeq || buffer.trim()) {
          scheduleReconnect();
          return;
        }
        // Even a replay can end mid-run on a complete frame boundary.
        // Waiting states can resume after the first snapshot. Only a final status is durable.
        const status =
          terminalStatus ?? latestStatus ?? (hasRunEnded(openingStatus) ? openingStatus : null);
        if (status && isTerminalRunStatus(status)) {
          notifyTerminalOnce(status);
          return;
        }
        scheduleReconnect();
      } catch (cause) {
        if (disposed || controller.signal.aborted) return;
        if (isReadDenied(cause)) return denyRead();
        controller.abort();
        setLoading(false);
        scheduleReconnect();
      }
    };

    const scheduleReconnect = () => {
      if (disposed) return;
      attempt += 1;
      if (attempt > MAX_RECONNECT_ATTEMPTS) {
        setState((prev) => setReconnectState(prev, false, attempt));
        setError(
          mode === 'replay'
            ? '加载历史轨迹失败，请稍后重试。'
            : '实时进度连接已断开，请点击刷新获取最新结果。',
        );
        return;
      }
      const delayMs = Math.min(1000 * Math.pow(1.6, attempt - 1), 10000);
      setState((prev) => setReconnectState(prev, true, attempt));
      reconnectTimer = setTimeout(() => {
        void connectStream();
      }, delayMs);
    };

    void connectStream();

    return () => {
      disposed = true;
      // Only abort local SSE connection; NEVER call /cancel on disconnect/unmount (D5).
      activeController?.abort();
      if (reconnectTimer) clearTimeout(reconnectTimer);
    };
  }, [runId, mode, enabled]);

  const enqueueSteer = useCallback(
    async (instruction: string) => {
      if (!runId) return { ok: false as const, status: 400 };
      const trimmed = instruction.trim();
      if (!trimmed) return { ok: false as const, status: 400 };
      try {
        const receipt = await harnessRunService.steer(runId, trimmed);
        setState((prev) =>
          prev.runId === runId && prev.status !== 'unavailable'
            ? addQueuedSteer(prev, trimmed, receipt.id)
            : prev,
        );
        return { ok: true as const, receipt };
      } catch (cause) {
        const status = (cause as { response?: { status?: number } })?.response?.status ?? 500;
        return { ok: false as const, status };
      }
    },
    [runId],
  );

  const cancelRun = useCallback(async () => {
    if (!runId || canceling) return false;
    setCanceling(true);
    try {
      await harnessRunService.cancel(runId);
      setState((prev) =>
        prev.runId === runId && prev.status !== 'unavailable'
          ? { ...prev, cancelRequested: true }
          : prev,
      );
      return true;
    } catch {
      return false;
    } finally {
      setCanceling(false);
    }
  }, [runId, canceling]);

  return {
    state,
    loading,
    error,
    canceling,
    enqueueSteer,
    cancelRun,
  };
}
