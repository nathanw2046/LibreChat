import { useCallback, useEffect, useRef, useState } from 'react';
import { harnessRunService, request } from 'librechat-data-provider';
import type { HarnessPublicEvent } from 'librechat-data-provider';
import {
  addQueuedSteer,
  applyPublicEvent,
  applyRunSummary,
  createInitialTrajectoryState,
  isTerminalRunStatus,
  setReconnectState,
} from './trajectoryReducer';
import type { TrajectoryState } from './trajectoryReducer';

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

function parseSseBuffer(
  buffer: string,
  onFrame: (frame: ParsedSseFrame) => void,
): string {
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
  const terminalNotifiedRef = useRef(false);
  const onTerminalRef = useRef(onTerminal);
  onTerminalRef.current = onTerminal;

  useEffect(() => {
    lastSeqRef.current = 0;
    terminalNotifiedRef.current = false;
    setState(createInitialTrajectoryState(runId ?? ''));
    setError(null);
    setCanceling(false);
  }, [runId]);

  useEffect(() => {
    if (!runId || !enabled) return;

    let disposed = false;
    let attempt = 0;
    let activeController: AbortController | null = null;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;

    const notifyTerminalOnce = (status: string) => {
      if (mode === 'live' && !terminalNotifiedRef.current && isTerminalRunStatus(status)) {
        terminalNotifiedRef.current = true;
        onTerminalRef.current?.(status, runId);
      }
    };

    const loadSummary = async (): Promise<string | null> => {
      try {
        const summary = await harnessRunService.getRun(runId);
        if (disposed) return null;
        setState((prev) => applyRunSummary(prev, summary));
        if (isTerminalRunStatus(summary.status)) {
          notifyTerminalOnce(summary.status);
        }
        return summary.status;
      } catch {
        return null;
      }
    };

    const connectStream = async () => {
      if (disposed) return;
      if (lastSeqRef.current === 0) {
        setLoading(true);
      }
      setError(null);

      await loadSummary();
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
          if (response.status === 401 || response.status === 403 || response.status === 404) {
            setError('当前无法读取任务轨迹，请刷新页面后重试。');
            return;
          }
          throw new Error(`SSE HTTP ${response.status}`);
        }

        if (!response.body) {
          await loadSummary();
          return;
        }

        attempt = 0;
        setState((prev) => setReconnectState(prev, false, 0));

        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        let sawTerminalEvent = false;

        while (!disposed) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          buffer = parseSseBuffer(buffer, (frame) => {
            try {
              const parsed = JSON.parse(frame.data) as HarnessPublicEvent;
              if (typeof parsed.seq === 'number' && parsed.seq > lastSeqRef.current) {
                lastSeqRef.current = parsed.seq;
              }
              setState((prev) => {
                const next = applyPublicEvent(prev, parsed);
                if (isTerminalRunStatus(next.status)) {
                  sawTerminalEvent = true;
                  notifyTerminalOnce(next.status);
                }
                return next;
              });
            } catch {
              // Ignore non-JSON heartbeat/diagnostic frames.
            }
          });
        }

        if (disposed) return;

        // Refresh final run snapshot (picks up final output_artifacts & todos).
        const latestStatus = await loadSummary();
        if (disposed) return;

        if (mode === 'replay' || sawTerminalEvent || isTerminalRunStatus(latestStatus)) {
          return;
        }

        // Live stream ended unexpectedly while run is still active -> schedule reconnect.
        scheduleReconnect();
      } catch (err) {
        if (disposed || controller.signal.aborted) return;
        setLoading(false);
        if (mode === 'replay') {
          setError('加载历史轨迹失败，请稍后重试。');
          return;
        }
        scheduleReconnect(err);
      }
    };

    const scheduleReconnect = (_err?: unknown) => {
      if (disposed || mode !== 'live') return;
      attempt += 1;
      if (attempt > MAX_RECONNECT_ATTEMPTS) {
        setState((prev) => setReconnectState(prev, false, attempt));
        setError('实时进度连接已断开，请点击刷新获取最新结果。');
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
        setState((prev) => addQueuedSteer(prev, trimmed, receipt.id));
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
      setState((prev) => ({ ...prev, cancelRequested: true }));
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
