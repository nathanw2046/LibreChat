import {
  AlertTriangle,
  CheckCircle2,
  CornerDownRight,
  Database,
  Layers,
  Loader2,
  Lock,
  ShieldAlert,
  Wrench,
  XCircle,
} from 'lucide-react';
import type { TrajectoryTimelineItem } from './trajectoryReducer';
import SubagentTreeCard from './SubagentTreeCard';

type TrajectoryTimelineProps = {
  items: TrajectoryTimelineItem[];
};

export default function TrajectoryTimeline({ items }: TrajectoryTimelineProps) {
  if (items.length === 0) return null;

  return (
    <div data-testid="harness-trajectory-timeline" className="space-y-2 text-xs">
      {items.map((item) => {
        switch (item.kind) {
          case 'skill':
            // LC-019: Strictly static, non-expandable badge. Never expose SKILL.md or paths.
            return (
              <div
                key={item.id}
                data-testid="harness-skill-redacted"
                className="border-border-light bg-surface-secondary/50 text-text-secondary flex items-center gap-2 rounded-lg border px-2.5 py-1.5"
              >
                <Lock className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                <span className="min-w-0 truncate">
                  已应用公司规范：{item.label}（内容受保护）
                </span>
              </div>
            );

          case 'tool':
            return (
              <div
                key={item.id}
                className="border-border-light bg-surface-primary flex flex-col gap-1 rounded-lg border px-2.5 py-1.5"
              >
                <div className="flex flex-wrap items-center gap-2">
                  {item.status === 'running' ? (
                    <Loader2
                      className="h-3.5 w-3.5 shrink-0 animate-spin text-blue-600 dark:text-blue-400"
                      aria-hidden="true"
                    />
                  ) : item.status === 'completed' ? (
                    <CheckCircle2
                      className="h-3.5 w-3.5 shrink-0 text-emerald-600 dark:text-emerald-400"
                      aria-hidden="true"
                    />
                  ) : (
                    <XCircle
                      className="h-3.5 w-3.5 shrink-0 text-red-600 dark:text-red-400"
                      aria-hidden="true"
                    />
                  )}
                  <Wrench className="text-text-secondary h-3 w-3 shrink-0" aria-hidden="true" />
                  <span className="font-mono text-[11px] font-medium">{item.toolName}</span>
                  {item.durationMs !== null && (
                    <span className="text-text-secondary">{Math.round(item.durationMs)} ms</span>
                  )}
                  {item.offloaded && (
                    <span
                      data-testid="harness-offload-badge"
                      className="border-border-light bg-surface-secondary text-text-secondary inline-flex items-center gap-1 rounded border px-1.5 py-0.5 text-[10px]"
                    >
                      <Database className="h-2.5 w-2.5" aria-hidden="true" />
                      大结果已转存沙箱处理
                    </span>
                  )}
                </div>
                {item.summary && (
                  <p className="text-text-secondary pl-5 break-words">{item.summary}</p>
                )}
              </div>
            );

          case 'subagent_group':
            return <SubagentTreeCard key={item.id} group={item} />;

          case 'steer':
            return (
              <div
                key={item.id}
                data-testid="harness-steer-node"
                className="border-border-light bg-surface-secondary/70 flex flex-wrap items-center gap-2 rounded-lg border px-2.5 py-1.5"
              >
                <CornerDownRight
                  className="h-3.5 w-3.5 shrink-0 text-blue-600 dark:text-blue-400"
                  aria-hidden="true"
                />
                <span className="font-medium">
                  {item.status === 'applied' ? '已采纳你的补充要求' : '补充要求已排队（下一步生效）'}
                </span>
                {item.instruction && (
                  <span className="text-text-secondary min-w-0 flex-1 truncate">
                    “{item.instruction}”
                  </span>
                )}
              </div>
            );

          case 'compaction':
            return (
              <div
                key={item.id}
                data-testid="harness-compaction-divider"
                className="text-text-secondary flex items-center gap-2 py-1"
              >
                <span className="bg-border-light h-px flex-1" />
                <span className="inline-flex items-center gap-1 whitespace-nowrap">
                  <Layers className="h-3 w-3 shrink-0" aria-hidden="true" />
                  已自动整理早期上下文（第 {item.compactionCount} 次），核心事实与任务进度已保留
                </span>
                <span className="bg-border-light h-px flex-1" />
              </div>
            );

          case 'hitl':
            return (
              <div
                key={item.id}
                className="border-border-light bg-status-warning-subtle/60 text-text-primary flex items-center gap-2 rounded-lg border px-2.5 py-1.5"
              >
                <ShieldAlert className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                <span>
                  {item.phase === 'paused'
                    ? `写操作待本人确认${item.toolName ? `（${item.toolName}）` : ''}`
                    : `写操作审批已继续${item.decision ? `（${item.decision}）` : ''}`}
                </span>
              </div>
            );

          case 'status':
            return (
              <div
                key={item.id}
                className="border-border-light bg-surface-secondary/60 text-text-secondary flex items-center gap-2 rounded-lg border px-2.5 py-1.5"
              >
                <AlertTriangle className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                <span>{item.label}</span>
              </div>
            );

          default:
            return null;
        }
      })}
    </div>
  );
}
