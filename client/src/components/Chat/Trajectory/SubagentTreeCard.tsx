import { useState } from 'react';
import {
  CheckCircle2,
  CircleHelp,
  ChevronDown,
  ChevronRight,
  GitBranch,
  Loader2,
  Lock,
  ShieldCheck,
  XCircle,
} from 'lucide-react';
import type { SubagentNodeState, TrajectorySubagentGroupItem } from './trajectoryReducer';
import { useHarnessRunStream } from './useHarnessRunStream';
import { skillBadgeText } from './trajectoryReducer';

const AUTO_COLLAPSE_THRESHOLD = 4;

const COPY = {
  readOnlyBlockedPrefix: '只读隔离 · 已禁用写工具：',
  loadingChild: '正在加载子代理步骤…',
  emptyChild: '子代理暂无公开工具调用记录。',
  offloadedBadge: '大结果已转存沙箱',
  readOnlyBadge: '只读隔离',
  statusAriaLabel: '子代理状态总览',
} as const;

type SubagentChildDetailProps = {
  subagentRunId: string;
  isLive: boolean;
  blockedTools: string[];
};

function SubagentChildDetail({ subagentRunId, isLive, blockedTools }: SubagentChildDetailProps) {
  const { state, loading, error } = useHarnessRunStream({
    runId: subagentRunId,
    mode: isLive ? 'live' : 'replay',
    enabled: true,
  });

  if (state.status === 'unavailable') {
    return (
      <p role="alert" className="text-text-secondary px-3 py-2">
        {error}
      </p>
    );
  }

  return (
    <div className="border-border-light bg-surface-secondary/50 space-y-2 border-t px-3 py-2 text-xs">
      {blockedTools.length > 0 && (
        <div className="text-text-secondary flex flex-wrap items-center gap-1.5">
          <ShieldCheck className="text-text-primary h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          <span>{COPY.readOnlyBlockedPrefix}</span>
          {blockedTools.slice(0, 6).map((tool) => (
            <code
              key={tool}
              className="bg-surface-primary border-border-light text-2xs rounded border px-1.5 py-0.5 font-mono"
            >
              {tool}
            </code>
          ))}
          {blockedTools.length > 6 && <span>{`+${blockedTools.length - 6}`}</span>}
        </div>
      )}

      {loading && state.items.length === 0 && (
        <p className="text-text-secondary flex items-center gap-1.5">
          <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" />
          <span>{COPY.loadingChild}</span>
        </p>
      )}
      {error && <p className="text-text-secondary">{error}</p>}
      {!loading && !error && state.items.length === 0 && (
        <p className="text-text-secondary">{COPY.emptyChild}</p>
      )}
      {state.items.length > 0 && (
        <ul className="space-y-1">
          {state.items.map((item) => {
            if (item.kind === 'skill') {
              const skillText = skillBadgeText(item.label);
              return (
                <li key={item.id} className="text-text-secondary flex items-center gap-1.5">
                  <Lock className="h-3 w-3 shrink-0" aria-hidden="true" />
                  <span>{skillText}</span>
                </li>
              );
            }
            if (item.kind === 'tool') {
              return (
                <li key={item.id} className="flex flex-wrap items-center gap-1.5">
                  <span className="text-2xs font-mono">{item.toolName}</span>
                  {item.durationMs !== null && (
                    <span className="text-text-secondary">{`${Math.round(item.durationMs)} ms`}</span>
                  )}
                  {item.offloaded && (
                    <span className="bg-surface-primary border-border-light text-2xs rounded border px-1 py-0.5">
                      {COPY.offloadedBadge}
                    </span>
                  )}
                  {item.summary && (
                    <span className="text-text-secondary min-w-0 truncate">{item.summary}</span>
                  )}
                </li>
              );
            }
            return null;
          })}
        </ul>
      )}
    </div>
  );
}

function statusDotLabel(child: SubagentNodeState): string {
  if (child.status === 'unreported') return '未收到回报';
  if (child.status === 'completed') return '已完成';
  if (child.status === 'running') return '执行中';
  if (child.status === 'cancelled') return '已停止';
  return '执行失败';
}

function statusDotClass(status: SubagentNodeState['status']): string {
  if (status === 'completed') return 'bg-text-primary h-2 w-2 rounded-full';
  if (status === 'running') return 'bg-link h-2 w-2 animate-pulse rounded-full';
  return 'bg-text-secondary h-2 w-2 rounded-full';
}

function renderChildIcon(status: SubagentNodeState['status']) {
  if (status === 'unreported') {
    return <CircleHelp className="text-text-secondary h-3.5 w-3.5 shrink-0" aria-hidden="true" />;
  }
  if (status === 'completed') {
    return <CheckCircle2 className="text-text-primary h-3.5 w-3.5 shrink-0" aria-hidden="true" />;
  }
  if (status === 'running') {
    return <Loader2 className="text-link h-3.5 w-3.5 shrink-0 animate-spin" aria-hidden="true" />;
  }
  return <XCircle className="text-text-secondary h-3.5 w-3.5 shrink-0" aria-hidden="true" />;
}

export default function SubagentTreeCard({ group }: { group: TrajectorySubagentGroupItem }) {
  const count = group.children.length;
  const completedCount = group.children.filter((c) => c.status === 'completed').length;
  const runningCount = group.children.filter((c) => c.status === 'running').length;

  const [expanded, setExpanded] = useState<boolean>();
  const groupOpen = expanded ?? count <= AUTO_COLLAPSE_THRESHOLD;
  const [openChildId, setOpenChildId] = useState<string | null>(null);

  const failedCount = group.children.filter((c) => c.status === 'failed').length;
  const cancelledCount = group.children.filter((c) => c.status === 'cancelled').length;
  const missingCount = group.children.filter((c) => c.status === 'unreported').length;
  const suffix =
    [
      runningCount && ` · ${runningCount} 进行中`,
      failedCount && ` · ${failedCount} 失败`,
      missingCount && ` · ${missingCount} 未收到回报`,
      cancelledCount && ` · ${cancelledCount} 已停止`,
    ]
      .filter(Boolean)
      .join('') || ' 已完成';
  const headerText = `并行子代理调研（${completedCount}/${count}${suffix}）`;

  return (
    <div
      data-testid="harness-subagent-tree"
      className="border-border-light bg-surface-primary overflow-hidden rounded-xl border text-xs"
    >
      <button
        type="button"
        aria-expanded={groupOpen}
        onClick={() => setExpanded(!groupOpen)}
        className="hover:bg-surface-secondary/60 flex w-full flex-wrap items-center gap-2 px-3 py-2 text-left transition-colors"
      >
        {groupOpen ? (
          <ChevronDown className="text-text-secondary h-3.5 w-3.5 shrink-0" aria-hidden="true" />
        ) : (
          <ChevronRight className="text-text-secondary h-3.5 w-3.5 shrink-0" aria-hidden="true" />
        )}
        <GitBranch className="text-text-secondary h-3.5 w-3.5 shrink-0" aria-hidden="true" />
        <span className="font-medium">{headerText}</span>
        <span className="ml-auto flex items-center gap-1" aria-label={COPY.statusAriaLabel}>
          {group.children.map((child) => (
            <span
              key={child.subagentRunId}
              title={`${child.label}：${statusDotLabel(child)}`}
              className={statusDotClass(child.status)}
            />
          ))}
        </span>
      </button>

      {groupOpen && (
        <div className="border-border-light divide-border-light/70 divide-y border-t">
          {group.children.map((child) => {
            const isOpen = openChildId === child.subagentRunId;
            const stepsSuffix = child.maxSteps ? `/${child.maxSteps}` : '';
            const metricsText =
              child.status === 'unreported' ||
              child.stepsUsed == null ||
              child.toolCallsUsed == null
                ? statusDotLabel(child)
                : `${child.stepsUsed}${stepsSuffix} 步 · ${child.toolCallsUsed} 次工具`;
            return (
              <div key={child.subagentRunId} className="min-w-0">
                <button
                  type="button"
                  aria-expanded={isOpen}
                  onClick={() =>
                    setOpenChildId((prev) =>
                      prev === child.subagentRunId ? null : child.subagentRunId,
                    )
                  }
                  className="hover:bg-surface-secondary/50 flex w-full flex-wrap items-center gap-2 px-3 py-2 text-left transition-colors"
                >
                  {renderChildIcon(child.status)}
                  <span className="min-w-0 flex-1 truncate font-medium">{child.label}</span>
                  <span className="text-text-secondary shrink-0">{metricsText}</span>
                  {child.blockedTools.length > 0 && (
                    <span className="border-border-light bg-surface-secondary text-text-secondary text-2xs shrink-0 rounded border px-1.5 py-0.5">
                      {COPY.readOnlyBadge}
                    </span>
                  )}
                  {isOpen ? (
                    <ChevronDown className="text-text-secondary h-3.5 w-3.5 shrink-0" />
                  ) : (
                    <ChevronRight className="text-text-secondary h-3.5 w-3.5 shrink-0" />
                  )}
                </button>
                {isOpen && (
                  <SubagentChildDetail
                    subagentRunId={child.subagentRunId}
                    isLive={child.status === 'running'}
                    blockedTools={child.blockedTools}
                  />
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
