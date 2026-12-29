import { Input, Button } from '@librechat/client';
import type { Labels } from './types';
import useLocalize from '~/hooks/useLocalize';

type Category =
  | 'folder'
  | 'input'
  | 'output'
  | 'reference'
  | 'added'
  | 'modified'
  | 'moved'
  | 'deleted'
  | 'risk';
export type Filter = { query: string; category?: Category };

export function includes(text: string, query: string) {
  return text
    .normalize()
    .toLocaleLowerCase()
    .includes(query.trim().normalize().toLocaleLowerCase());
}

export default function Search({
  title,
  labels,
  categories,
  filter,
  onChange,
}: {
  title: string;
  labels: Labels;
  categories: readonly Category[];
  filter: Filter;
  onChange: (next: Filter) => void;
}) {
  const localize = useLocalize();
  return (
    <div className="space-y-2">
      <div className="flex items-center gap-2">
        <Input
          type="search"
          autoComplete="off"
          aria-label={title}
          placeholder={title}
          className="min-w-0 flex-1"
          value={filter.query}
          onChange={(event) => onChange({ ...filter, query: event.target.value })}
        />
        <Button
          type="button"
          variant="ghost"
          size="compact"
          onClick={() => onChange({ query: '' })}
        >
          {localize('com_ui_reset')}
        </Button>
      </div>
      <div role="group" aria-label={title} className="flex flex-wrap gap-2">
        {categories.map((category) => (
          <Button
            key={category}
            type="button"
            variant="outline-toggle"
            size="compact"
            aria-pressed={filter.category === category}
            onClick={() =>
              onChange({ ...filter, category: filter.category === category ? undefined : category })
            }
          >
            {labels[category]}
          </Button>
        ))}
      </div>
    </div>
  );
}
