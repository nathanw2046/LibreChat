import { useRef } from 'react';
import { Button, Checkbox, Dropdown } from '@librechat/client';
import type { Directory, Entry, Labels, Operation } from './types';
import useLocalize from '~/hooks/useLocalize';

type Props = {
  directory: Directory;
  target: string;
  onTarget: (id: string) => void;
  labels: Labels;
  visible: readonly Entry[];
  selected: readonly Entry[];
  onChange: (items: readonly Entry[]) => void;
};

export default function Selection({
  directory,
  labels,
  visible,
  selected,
  onChange,
  target,
  onTarget,
}: Props) {
  const localize = useLocalize();
  const { management, onUse } = directory;
  const control = useRef<HTMLButtonElement>(null);
  const picked = new Set(selected);
  const all = visible.length > 0 && visible.every((entry) => picked.has(entry));
  const clear = (items: readonly Entry[]) => {
    onChange(items);
    control.current?.focus();
  };
  const files = selected.filter(
    (entry): entry is Extract<Entry, { kind: 'file' }> =>
      entry.kind === 'file' && entry.usable === true,
  );
  const canUse = files.length === selected.length;
  const allows = (operation: Operation) =>
    selected.every((entry) => entry.operations?.includes(operation));
  const valid = management?.targets.some((item) => item.id === target) && !!target;
  const restricted =
    selected.length > 0 &&
    ((onUse && !canUse) ||
      (management && (!allows('delete') || !allows('move') || !allows('copy'))));

  return (
    <div className="bg-surface-secondary space-y-2 rounded-lg p-3">
      <div className="flex flex-wrap items-center gap-2">
        <label className="flex items-center gap-2">
          <Checkbox
            ref={control}
            aria-label={labels.selectVisible}
            aria-disabled={!visible.length}
            checked={all}
            onCheckedChange={(checked) =>
              visible.length > 0 &&
              onChange(
                checked
                  ? [...new Set([...selected, ...visible])]
                  : selected.filter((entry) => !visible.includes(entry)),
              )
            }
          />
          {labels.selectVisible}
        </label>
        <span aria-live="polite">
          {labels.selected} {selected.length}
        </span>
        {!!selected.length && (
          <Button type="button" variant="ghost" size="compact" onClick={() => clear([])}>
            {localize('com_ui_clear_all')}
          </Button>
        )}
      </div>
      {!!selected.length && (
        <>
          <div className="flex flex-wrap gap-2">
            {selected.map((entry) => (
              <Button
                type="button"
                key={entry.id}
                variant="outline"
                size="compact"
                className="h-auto min-w-0 whitespace-normal"
                aria-label={localize('com_ui_clear') + ' ' + entry.name}
                onClick={() => clear(selected.filter((item) => item !== entry))}
              >
                <bdi>{entry.name}</bdi>
                {entry.kind === 'file' && (
                  <span className="text-text-secondary">{entry.version}</span>
                )}
                <span aria-hidden>×</span>
              </Button>
            ))}
          </div>
          {restricted && <p className="text-status-warning text-xs">{labels.mixed}</p>}
          {onUse && (
            <div className="flex flex-wrap gap-2">
              {(['focus', 'exclusive'] as const).map((mode) => (
                <Button
                  key={mode}
                  type="button"
                  variant="outline"
                  size="compact"
                  disabled={!canUse}
                  onClick={() => onUse(files, mode)}
                >
                  {labels[mode]}
                </Button>
              ))}
            </div>
          )}
          {management && (
            <div
              role="group"
              aria-label={labels.management}
              className="flex flex-wrap items-center gap-2"
            >
              <Dropdown
                ariaLabel={labels.destination}
                placeholder={labels.destination}
                variant="field"
                className="min-w-0 basis-full sm:flex-1"
                triggerClassName="w-full"
                value={target}
                disabled={!management.targets.length || (!allows('move') && !allows('copy'))}
                options={management.targets.map((item) => ({ value: item.id, label: item.path }))}
                onChange={onTarget}
                portal={false}
                sameWidth
              />
              {(['move', 'copy', 'delete'] as const).map((operation) => (
                <Button
                  key={operation}
                  type="button"
                  variant={operation === 'delete' ? 'destructive-soft' : 'outline'}
                  size="compact"
                  disabled={!allows(operation) || (operation !== 'delete' && !valid)}
                  onClick={() =>
                    management.onPreview(
                      operation === 'delete'
                        ? { operation, entries: selected }
                        : { operation, entries: selected, target },
                    )
                  }
                >
                  {localize('com_ui_preview')} {labels[operation]}
                </Button>
              ))}
            </div>
          )}
        </>
      )}
    </div>
  );
}
