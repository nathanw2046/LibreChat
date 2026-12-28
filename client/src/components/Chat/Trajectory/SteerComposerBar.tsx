import { Button } from '@librechat/client';
import { CornerDownRight, Loader2, Square } from 'lucide-react';

const COPY = {
  stopping: '正在停止当前任务…',
  running: '任务执行中 · 可直接输入补充要求，系统将在下一步安全采纳',
  stopBtn: '停止任务',
} as const;

type SteerComposerBarProps = {
  canceling: boolean;
  cancelRequested: boolean;
  onCancel: () => void;
};

export default function SteerComposerBar({
  canceling,
  cancelRequested,
  onCancel,
}: SteerComposerBarProps) {
  return (
    <div
      data-testid="harness-steer-bar"
      className="border-border-light bg-surface-secondary/70 text-text-primary mb-1.5 flex flex-wrap items-center justify-between gap-2 rounded-lg border px-3 py-1.5 text-xs"
    >
      <div className="flex min-w-0 items-center gap-1.5">
        <CornerDownRight className="text-link h-3.5 w-3.5 shrink-0" aria-hidden="true" />
        <span className="truncate">{cancelRequested ? COPY.stopping : COPY.running}</span>
      </div>
      <Button
        type="button"
        variant="outline"
        size="sm"
        disabled={canceling || cancelRequested}
        onClick={onCancel}
        className="shrink-0"
      >
        {canceling || cancelRequested ? (
          <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" />
        ) : (
          <Square className="h-3 w-3 fill-current" aria-hidden="true" />
        )}
        <span>{COPY.stopBtn}</span>
      </Button>
    </div>
  );
}
