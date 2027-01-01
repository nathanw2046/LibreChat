import { useEffect, useState } from 'react';
import { CheckCircle2, ChevronDown, ChevronRight, Circle, Loader2, XCircle } from 'lucide-react';
import type { HarnessTodoItem } from 'librechat-data-provider';

const COPY = {
  ariaLabel: '任务执行步骤',
  blocked: '受阻',
} as const;

type RunTodoCardProps = {
  todos: HarnessTodoItem[];
  isTerminal?: boolean;
};

function isDone(status: string) {
  return status === 'completed' || status === 'done';
}

function renderTodoIcon(status: string) {
  if (isDone(status)) {
    return (
      <CheckCircle2 className="text-text-primary mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
    );
  }
  if (status === 'in_progress') {
    return (
      <Loader2 className="text-link mt-0.5 h-3.5 w-3.5 shrink-0 animate-spin" aria-hidden="true" />
    );
  }
  if (status === 'cancelled' || status === 'blocked') {
    return (
      <XCircle className="text-text-secondary mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
    );
  }
  return (
    <Circle className="text-text-secondary/70 mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
  );
}

function todoTitleClass(status: string): string {
  if (isDone(status)) return 'text-text-secondary line-through';
  if (status === 'in_progress') return 'text-text-primary font-medium';
  return 'text-text-secondary';
}

export default function RunTodoCard({ todos, isTerminal = false }: RunTodoCardProps) {
  const [expanded, setExpanded] = useState(!isTerminal);

  const total = todos.length;
  const completed = todos.filter((t) => isDone(t.status)).length;
  const inProgress = !isTerminal && todos.find((t) => t.status === 'in_progress');
  const allDone = total > 0 && completed === total;

  useEffect(() => {
    if (isTerminal || allDone) {
      setExpanded(false);
    }
  }, [isTerminal, allDone]);

  if (total === 0) return null;

  const pct = Math.round((completed / total) * 100);
  const progressTitle = `任务进度 ${completed}/${total}`;
  const activeHint = inProgress ? `· 正在执行：${inProgress.title}` : '';

  return (
    <section
      aria-label={COPY.ariaLabel}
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
        <span className="font-medium">{progressTitle}</span>
        {!expanded && activeHint && (
          <span className="text-text-secondary min-w-0 flex-1 truncate">{activeHint}</span>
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
          {todos.map((item) => (
            <li key={item.id} className="flex items-start gap-2 py-1.5">
              {renderTodoIcon(item.status)}
              <span className={todoTitleClass(item.status)}>{item.title}</span>
              {item.status === 'blocked' && (
                <span className="text-text-secondary">{COPY.blocked}</span>
              )}
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}
