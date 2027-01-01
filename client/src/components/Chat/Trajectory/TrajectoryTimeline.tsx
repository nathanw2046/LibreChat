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
import type { TrajectoryTimelineItem, TrajectoryToolItem } from './trajectoryReducer';
import { skillBadgeText } from './trajectoryReducer';
import SubagentTreeCard from './SubagentTreeCard';

const COPY = {
  offloadedBadge: '大结果已转存沙箱处理',
  steerApplied: '已采纳你的补充要求',
  steerQueued: '补充要求已排队（下一步生效）',
} as const;

type TrajectoryTimelineProps = {
  items: TrajectoryTimelineItem[];
};

function renderToolIcon(status: TrajectoryToolItem['status']) {
  if (status === 'running') {
    return <Loader2 className="text-link h-3.5 w-3.5 shrink-0 animate-spin" aria-hidden="true" />;
  }
  if (status === 'completed') {
    return <CheckCircle2 className="text-text-primary h-3.5 w-3.5 shrink-0" aria-hidden="true" />;
  }
  return <XCircle className="text-text-secondary h-3.5 w-3.5 shrink-0" aria-hidden="true" />;
}

export default function TrajectoryTimeline({ items }: TrajectoryTimelineProps) {
  if (items.length === 0) return null;

  return (
    <div data-testid="harness-trajectory-timeline" className="space-y-2 text-xs">
      {items.map((item) => {
        switch (item.kind) {
          case 'skill': {
            const skillText = skillBadgeText(item.label);
            return (
              <div
                key={item.id}
                data-testid="harness-skill-redacted"
                className="border-border-light bg-surface-secondary/50 text-text-secondary flex items-center gap-2 rounded-lg border px-2.5 py-1.5"
              >
                <Lock className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                <span className="min-w-0 truncate">{skillText}</span>
              </div>
            );
          }

          case 'tool':
            return (
              <div
                key={item.id}
                className="border-border-light bg-surface-primary flex flex-col gap-1 rounded-lg border px-2.5 py-1.5"
              >
                <div className="flex flex-wrap items-center gap-2">
                  {renderToolIcon(item.status)}
                  <Wrench className="text-text-secondary h-3 w-3 shrink-0" aria-hidden="true" />
                  <span className="text-2xs font-mono font-medium">{item.toolName}</span>
                  {item.durationMs !== null && (
                    <span className="text-text-secondary">{`${Math.round(item.durationMs)} ms`}</span>
                  )}
                  {item.offloaded && (
                    <span
                      data-testid="harness-offload-badge"
                      className="border-border-light bg-surface-secondary text-text-secondary text-2xs inline-flex items-center gap-1 rounded border px-1.5 py-0.5"
                    >
                      <Database className="h-2.5 w-2.5" aria-hidden="true" />
                      <span>{COPY.offloadedBadge}</span>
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
                <CornerDownRight className="text-link h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                <span className="font-medium">
                  {item.status === 'applied' ? COPY.steerApplied : COPY.steerQueued}
                </span>
                {item.instruction && (
                  <span className="text-text-secondary min-w-0 flex-1 truncate">
                    {`“${item.instruction}”`}
                  </span>
                )}
              </div>
            );

          case 'compaction': {
            const compactText = `已自动整理早期上下文（第 ${item.compactionCount} 次），核心事实与任务进度已保留`;
            return (
              <div
                key={item.id}
                data-testid="harness-compaction-divider"
                className="text-text-secondary flex items-center gap-2 py-1"
              >
                <span className="bg-border-light h-px flex-1" />
                <span className="inline-flex items-center gap-1 whitespace-nowrap">
                  <Layers className="h-3 w-3 shrink-0" aria-hidden="true" />
                  <span>{compactText}</span>
                </span>
                <span className="bg-border-light h-px flex-1" />
              </div>
            );
          }

          case 'hitl': {
            const hitlText =
              item.phase === 'paused'
                ? `写操作待本人确认${item.toolName ? `（${item.toolName}）` : ''}`
                : `写操作审批已继续${item.decision ? `（${item.decision}）` : ''}`;
            return (
              <div
                key={item.id}
                className="border-border-light bg-status-warning-subtle/60 text-text-primary flex items-center gap-2 rounded-lg border px-2.5 py-1.5"
              >
                <ShieldAlert className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                <span>{hitlText}</span>
              </div>
            );
          }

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
