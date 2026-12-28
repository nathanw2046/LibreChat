import { CornerDownRight, Loader2, Square } from 'lucide-react';
import { Button } from '@librechat/client';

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
        <CornerDownRight
          className="h-3.5 w-3.5 shrink-0 text-blue-600 dark:text-blue-400"
          aria-hidden="true"
        />
        <span className="truncate">
          {cancelRequested
            ? '正在停止当前任务…'
            : '任务执行中 · 可直接输入补充要求，系统将在下一步安全采纳'}
        </span>
      </div>
      <Button
        type="button"
        variant="outline"
        size="sm"
        disabled={canceling || cancelRequested}
        onClick={onCancel}
        className="h-7 shrink-0 gap-1 px-2.5 text-xs"
      >
        {canceling || cancelRequested ? (
          <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" />
        ) : (
          <Square className="h-3 w-3 fill-current" aria-hidden="true" />
        )}
        <span>停止任务</span>
      </Button>
    </div>
  );
}
