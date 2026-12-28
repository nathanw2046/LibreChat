import { useState } from 'react';
import {
  CheckCircle2,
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

const AUTO_COLLAPSE_THRESHOLD = 4;

type SubagentChildDetailProps = {
  subagentRunId: string;
  isLive: boolean;
  blockedTools: string[];
};

function SubagentChildDetail({
  subagentRunId,
  isLive,
  blockedTools,
}: SubagentChildDetailProps) {
  const { state, loading, error } = useHarnessRunStream({
    runId: subagentRunId,
    mode: isLive ? 'live' : 'replay',
    enabled: true,
  });

  return (
    <div className="border-border-light bg-surface-secondary/50 space-y-2 border-t px-3 py-2 text-xs">
      {blockedTools.length > 0 && (
        <div className="text-text-secondary flex flex-wrap items-center gap-1.5">
          <ShieldCheck className="h-3.5 w-3.5 shrink-0 text-emerald-600 dark:text-emerald-400" />
          <span>只读隔离 · 已禁用写工具：</span>
          {blockedTools.slice(0, 6).map((tool) => (
            <code
              key={tool}
              className="bg-surface-primary border-border-light rounded border px-1.5 py-0.5 font-mono text-[11px]"
            >
              {tool}
            </code>
          ))}
          {blockedTools.length > 6 && <span>+{blockedTools.length - 6}</span>}
        </div>
      )}

      {loading && state.items.length === 0 && (
        <p className="text-text-secondary flex items-center gap-1.5">
          <Loader2 className="h-3 w-3 animate-spin" />
          正在加载子代理步骤…
        </p>
      )}
      {error && <p className="text-text-secondary">{error}</p>}
      {!loading && !error && state.items.length === 0 && (
        <p className="text-text-secondary">子代理暂无公开工具调用记录。</p>
      )}
      {state.items.length > 0 && (
        <ul className="space-y-1">
          {state.items.map((item) => {
            if (item.kind === 'skill') {
              return (
                <li
                  key={item.id}
                  className="text-text-secondary flex items-center gap-1.5"
                >
                  <Lock className="h-3 w-3 shrink-0" aria-hidden="true" />
                  <span>已应用公司规范：{item.label}（内容受保护）</span>
                </li>
              );
            }
            if (item.kind === 'tool') {
              return (
                <li key={item.id} className="flex flex-wrap items-center gap-1.5">
                  <span className="font-mono text-[11px]">{item.toolName}</span>
                  {item.durationMs !== null && (
                    <span className="text-text-secondary">{Math.round(item.durationMs)} ms</span>
                  )}
                  {item.offloaded && (
                    <span className="bg-surface-primary border-border-light rounded border px-1 py-0.5 text-[10px]">
                      大结果已转存沙箱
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
  if (child.status === 'completed') return '已完成';
  if (child.status === 'running') return '执行中';
  if (child.status === 'cancelled') return '已停止';
  return '执行失败';
}

export default function SubagentTreeCard({
  group,
}: {
  group: TrajectorySubagentGroupItem;
}) {
  const count = group.children.length;
  const completedCount = group.children.filter((c) => c.status === 'completed').length;
  const runningCount = group.children.filter((c) => c.status === 'running').length;

  // Auto-collapse list when > 4 concurrent subagents to keep vertical rhythm clean.
  const [groupOpen, setGroupOpen] = useState(count <= AUTO_COLLAPSE_THRESHOLD);
  // Single-open accordion: at most one child subagent expanded at a time.
  const [openChildId, setOpenChildId] = useState<string | null>(null);

  return (
    <div
      data-testid="harness-subagent-tree"
      className="border-border-light bg-surface-primary overflow-hidden rounded-xl border text-xs"
    >
      <button
        type="button"
        aria-expanded={groupOpen}
        onClick={() => setGroupOpen((v) => !v)}
        className="hover:bg-surface-secondary/60 flex w-full flex-wrap items-center gap-2 px-3 py-2 text-left transition-colors"
      >
        {groupOpen ? (
          <ChevronDown className="text-text-secondary h-3.5 w-3.5 shrink-0" aria-hidden="true" />
        ) : (
          <ChevronRight className="text-text-secondary h-3.5 w-3.5 shrink-0" aria-hidden="true" />
        )}
        <GitBranch className="text-text-secondary h-3.5 w-3.5 shrink-0" aria-hidden="true" />
        <span className="font-medium">
          并行子代理调研（{completedCount}/{count}
          {runningCount > 0 ? ` · ${runningCount} 进行中` : ' 已完成'}）
        </span>
        <span className="ml-auto flex items-center gap-1" aria-label="子代理状态总览">
          {group.children.map((child) => (
            <span
              key={child.subagentRunId}
              title={`${child.label}：${statusDotLabel(child)}`}
              className={
                child.status === 'completed'
                  ? 'h-2 w-2 rounded-full bg-emerald-500'
                  : child.status === 'running'
                    ? 'h-2 w-2 animate-pulse rounded-full bg-blue-500'
                    : 'h-2 w-2 rounded-full bg-amber-500'
              }
            />
          ))}
        </span>
      </button>

      {groupOpen && (
        <div className="border-border-light divide-border-light/70 divide-y border-t">
          {group.children.map((child) => {
            const isOpen = openChildId === child.subagentRunId;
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
                  {child.status === 'completed' ? (
                    <CheckCircle2
                      className="h-3.5 w-3.5 shrink-0 text-emerald-600 dark:text-emerald-400"
                      aria-hidden="true"
                    />
                  ) : child.status === 'running' ? (
                    <Loader2
                      className="h-3.5 w-3.5 shrink-0 animate-spin text-blue-600 dark:text-blue-400"
                      aria-hidden="true"
                    />
                  ) : (
                    <XCircle
                      className="h-3.5 w-3.5 shrink-0 text-amber-600 dark:text-amber-400"
                      aria-hidden="true"
                    />
                  )}
                  <span className="min-w-0 flex-1 truncate font-medium">{child.label}</span>
                  <span className="text-text-secondary shrink-0">
                    {child.stepsUsed}
                    {child.maxSteps ? `/${child.maxSteps}` : ''} 步 · {child.toolCallsUsed} 次工具
                  </span>
                  {child.blockedTools.length > 0 && (
                    <span className="border-border-light bg-surface-secondary text-text-secondary shrink-0 rounded border px-1.5 py-0.5 text-[10px]">
                      只读隔离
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
