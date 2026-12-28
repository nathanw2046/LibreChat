import { useEffect, useState } from 'react';
import { CheckCircle2, ChevronDown, ChevronRight, Circle, Loader2, XCircle } from 'lucide-react';
import type { HarnessTodoItem } from 'librechat-data-provider';

type RunTodoCardProps = {
  todos: HarnessTodoItem[];
  isTerminal?: boolean;
};

export default function RunTodoCard({ todos, isTerminal = false }: RunTodoCardProps) {
  const [expanded, setExpanded] = useState(!isTerminal);

  const total = todos.length;
  const completed = todos.filter((t) => t.status === 'completed').length;
  const inProgress = todos.find((t) => t.status === 'in_progress');
  const allDone = total > 0 && completed === total;

  useEffect(() => {
    if (isTerminal || allDone) {
      setExpanded(false);
    }
  }, [isTerminal, allDone]);

  if (total === 0) return null;

  const pct = Math.round((completed / total) * 100);

  return (
    <section
      aria-label="任务执行步骤"
      data-testid="harness-todo-card"
      className="border-border-light bg-surface-primary text-text-primary rounded-xl border text-xs"
    >
      <button
        type="button"
        aria-expanded={expanded}
        onClick={() => setExpanded((v) => !v)}
        className="hover:bg-surface-secondary/60 flex w-full items-center gap-2 rounded-xl px-3 py-2 text-left transition-colors"
      >
        {expanded ? (
          <ChevronDown className="text-text-secondary h-3.5 w-3.5 shrink-0" aria-hidden="true" />
        ) : (
          <ChevronRight className="text-text-secondary h-3.5 w-3.5 shrink-0" aria-hidden="true" />
        )}
        <span className="font-medium">
          任务进度 {completed}/{total}
        </span>
        {!expanded && inProgress && (
          <span className="text-text-secondary min-w-0 flex-1 truncate">
            · 正在执行：{inProgress.title}
          </span>
        )}
        {(expanded || !inProgress) && <span className="flex-1" />}
        <span className="bg-surface-secondary h-1.5 w-16 shrink-0 overflow-hidden rounded-full">
          <span
            className="bg-text-primary block h-full rounded-full transition-all duration-300"
            style={{ width: `${pct}%` }}
          />
        </span>
      </button>

      {expanded && (
        <ol className="border-border-light divide-border-light/60 divide-y border-t px-3 py-1">
          {todos.map((item) => {
            const isRunning = item.status === 'in_progress';
            const isDone = item.status === 'completed';
            const isCancelled = item.status === 'cancelled';
            return (
              <li key={item.id} className="flex items-start gap-2 py-1.5">
                {isDone ? (
                  <CheckCircle2
                    className="mt-0.5 h-3.5 w-3.5 shrink-0 text-emerald-600 dark:text-emerald-400"
                    aria-hidden="true"
                  />
                ) : isRunning ? (
                  <Loader2
                    className="mt-0.5 h-3.5 w-3.5 shrink-0 animate-spin text-blue-600 dark:text-blue-400"
                    aria-hidden="true"
                  />
                ) : isCancelled ? (
                  <XCircle
                    className="text-text-secondary mt-0.5 h-3.5 w-3.5 shrink-0"
                    aria-hidden="true"
                  />
                ) : (
                  <Circle
                    className="text-text-secondary/70 mt-0.5 h-3.5 w-3.5 shrink-0"
                    aria-hidden="true"
                  />
                )}
                <span
                  className={
                    isDone
                      ? 'text-text-secondary line-through'
                      : isRunning
                        ? 'text-text-primary font-medium'
                        : 'text-text-secondary'
                  }
                >
                  {item.title}
                </span>
              </li>
            );
          })}
        </ol>
      )}
    </section>
  );
}
