import { useState } from 'react';
import { ChevronDown, ChevronRight, Loader2, Sparkles, WifiOff } from 'lucide-react';
import type { HarnessArtifactRef } from 'librechat-data-provider';
import type { TrajectoryState } from './trajectoryReducer';
import { useHarnessRunStream } from './useHarnessRunStream';
import { isTerminalRunStatus } from './trajectoryReducer';
import TrajectoryTimeline from './TrajectoryTimeline';
import RunArtifactCards from './RunArtifactCards';
import RunTodoCard from './RunTodoCard';

const COPY = {
  syncing: '正在同步执行轨迹…',
  emptyDone: '本轮对话未产生额外工具调用轨迹。',
  emptyLive: '已启动任务，正在规划下一步…',
} as const;

type HarnessTrajectoryBlockProps = {
  runId: string;
  /** Live active run (expanded by default) vs historical completed turn (collapsed by default). */
  isLive: boolean;
  /** Optional external state when parent owns the live stream (for Steer/Cancel wiring). */
  externalState?: TrajectoryState;
  externalLoading?: boolean;
  externalError?: string | null;
  /** Fallback artifacts from turn summary before historical trajectory is expanded. */
  initialArtifacts?: HarnessArtifactRef[] | null;
  /** Whether to render artifact download cards inside this block (default true). */
  showArtifacts?: boolean;
};

function statusLabel(state: TrajectoryState, isLive: boolean): string {
  if (state.isReconnecting) {
    return `连接已中断，正在恢复实时进度（第 ${state.reconnectAttempt} 次）…`;
  }
  if (state.cancelRequested && !isTerminalRunStatus(state.status)) return '正在停止任务…';
  if (state.status === 'waiting_approval') return '等待写操作本人确认';
  if (state.status === 'cancelled') return '任务已停止';
  if (state.status === 'failed') return '执行未完成';
  if (state.status === 'completed' || state.status === 'done' || !isLive) {
    const parts: string[] = [];
    if (state.stepsUsed > 0) parts.push(`${state.stepsUsed} 步`);
    if (state.toolCallsUsed > 0) parts.push(`${state.toolCallsUsed} 次工具`);
    return parts.length > 0 ? `执行过程（${parts.join(' · ')}）` : '查看执行过程';
  }
  const activeStep = state.stepsUsed > 0 ? ` · 第 ${state.stepsUsed} 步` : '';
  return `正在执行任务${activeStep}`;
}

function renderStatusIcon(isReconnecting: boolean, isTerminal: boolean) {
  if (isReconnecting) {
    return <WifiOff className="text-text-secondary h-3.5 w-3.5 shrink-0" aria-hidden="true" />;
  }
  if (!isTerminal) {
    return <Loader2 className="text-link h-3.5 w-3.5 shrink-0 animate-spin" aria-hidden="true" />;
  }
  return <Sparkles className="text-text-secondary h-3.5 w-3.5 shrink-0" aria-hidden="true" />;
}

export default function HarnessTrajectoryBlock({
  runId,
  isLive,
  externalState,
  externalLoading,
  externalError,
  initialArtifacts,
  showArtifacts = true,
}: HarnessTrajectoryBlockProps) {
  const [expanded, setExpanded] = useState(isLive);

  const internalStream = useHarnessRunStream({
    runId: externalState ? null : runId,
    mode: isLive ? 'live' : 'replay',
    enabled: !externalState && (isLive || expanded),
  });

  const state = externalState ?? internalStream.state;
  const loading = externalState ? Boolean(externalLoading) : internalStream.loading;
  const error = externalState ? (externalError ?? null) : internalStream.error;

  if (state.status === 'unavailable') {
    return (
      <div
        data-testid="harness-trajectory-block"
        role="alert"
        className="text-text-secondary my-2 text-xs"
      >
        {error}
      </div>
    );
  }
  const isTerminal = isTerminalRunStatus(state.status) || !isLive;
  let artifacts: HarnessArtifactRef[] = [];
  if (state.artifacts.length > 0) {
    artifacts = state.artifacts;
  } else if (Array.isArray(initialArtifacts)) {
    artifacts = initialArtifacts;
  }

  return (
    <div data-testid="harness-trajectory-block" className="my-2 w-full max-w-3xl space-y-2">
      {state.todos.length > 0 && <RunTodoCard todos={state.todos} isTerminal={isTerminal} />}

      <div className="border-border-light bg-surface-secondary/30 rounded-xl border">
        <button
          type="button"
          aria-expanded={expanded}
          onClick={() => setExpanded((v) => !v)}
          className="hover:bg-surface-secondary/60 flex w-full items-center gap-2 rounded-xl px-3 py-2 text-left text-xs transition-colors"
        >
          {expanded ? (
            <ChevronDown className="text-text-secondary h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          ) : (
            <ChevronRight className="text-text-secondary h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          )}
          {renderStatusIcon(state.isReconnecting, isTerminal)}
          <span className="min-w-0 flex-1 truncate font-medium">{statusLabel(state, isLive)}</span>
        </button>

        {expanded && (
          <div className="border-border-light space-y-2 border-t px-3 py-2.5">
            {loading && state.items.length === 0 && (
              <p className="text-text-secondary flex items-center gap-1.5 text-xs">
                <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                <span>{COPY.syncing}</span>
              </p>
            )}
            {error && (
              <p role="alert" className="text-text-secondary text-xs">
                {error}
              </p>
            )}
            <TrajectoryTimeline items={state.items} />
            {!loading && !error && state.items.length === 0 && (
              <p className="text-text-secondary text-xs">
                {isTerminal ? COPY.emptyDone : COPY.emptyLive}
              </p>
            )}
          </div>
        )}
      </div>

      {showArtifacts && artifacts.length > 0 && (
        <RunArtifactCards runId={runId} artifacts={artifacts} />
      )}
    </div>
  );
}
