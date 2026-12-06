import { useState } from 'react';
import { Link, useMatch, useNavigate, useSearchParams } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { Button } from '@librechat/client';
import { Bot, CalendarClock, Search } from 'lucide-react';
import { employeeAppService, QueryKeys } from 'librechat-data-provider';
import useEmployeeApp, { employeeChatPath } from '~/hooks/useEmployeeApp';
import { useLocalize } from '~/hooks';
import EmployeeWorkspace from './EmployeeWorkspace';

export default function EmployeeDirectoryPanel({ onSelect }: { onSelect?: () => void }) {
  const { viewer, available, discovery } = useEmployeeApp();
  const t = useLocalize();
  if (!available)
    return (
      <p role="status" className="p-3">
        {t(discovery.isLoading ? 'com_ui_loading' : 'com_mt_employee_unavailable')}
      </p>
    );
  return <Directory key={viewer} viewer={viewer} onSelect={onSelect} />;
}

function Directory({ viewer, onSelect }: { viewer: string; onSelect?: () => void }) {
  const t = useLocalize();
  const selected = useMatch('/employees/:employeeId')?.params.employeeId;
  const [finding, setFinding] = useState(false);
  const [search, setSearch] = useState('');

  const navigate = useNavigate();
  const [params] = useSearchParams();
  const list = useQuery(
    [QueryKeys.employeeDirectory, viewer, 'all'],
    async ({ signal }) => {
      const first = await employeeAppService.directory('', 0);
      const items = [...first.items];
      let total = first.total;
      while (items.length && items.length < total && !signal?.aborted) {
        const page = await employeeAppService.directory('', items.length);
        if (!page.items.length) break;
        items.push(...page.items);
        total = page.total;
      }
      return Array.from(new Map(items.map((employee) => [employee.id, employee])).values());
    },
    { retry: false, cacheTime: 0 },
  );
  const visible = list.data?.filter((employee) =>
    (employee.name + ' ' + employee.username).toLowerCase().includes(search.trim().toLowerCase()),
  );
  const active = list.data?.find((employee) => employee.id === selected);
  return (
    <section
      aria-label="AI 员工列表"
      className="employee-sidebar text-text-primary flex h-full min-h-0 flex-col"
    >
      <header className="shrink-0 space-y-2 px-3 py-3">
        <div className="flex h-8 items-center justify-between">
          <h2 className="text-sm font-semibold">AI 员工</h2>
          {(list.data?.length ?? 0) > 1 && (
            <button
              className="emp-search"
              aria-label="搜索 AI 员工"
              aria-expanded={finding}
              onClick={() => {
                setFinding(!finding);
                setSearch('');
              }}
            >
              <Search size={16} />
            </button>
          )}
        </div>
        {finding && (
          <input
            autoFocus
            type="search"
            placeholder={t('com_ui_search')}
            aria-label="搜索 AI 员工"
            maxLength={100}
            value={search}
            className="border-border-medium bg-surface-primary w-full min-w-0 rounded-lg border px-2 py-1.5 text-sm"
            onChange={(e) => {
              setSearch(e.target.value);
            }}
          />
        )}
      </header>
      <div className="max-h-[40%] min-h-0 shrink overflow-y-auto px-2 pb-2">
        {list.isLoading ? (
          <p role="status">{t('com_ui_loading')}</p>
        ) : list.isError ? (
          <Button variant="outline" onClick={() => void list.refetch()}>
            {t('com_ui_retry')}
          </Button>
        ) : !visible?.length ? (
          <p>{t(search ? 'com_ui_composer_no_results' : 'com_mt_employee_empty')}</p>
        ) : (
          <ul>
            {visible.map((employee) => {
              const name = employee.name + '(' + employee.username + ')';
              const show = selected === employee.id && params.get('view') === 'plans';
              return (
                <li key={employee.id} className="mb-1">
                  <div className="flex min-w-0 items-center gap-1">
                    <Link
                      to={employeeChatPath(employee.id)}
                      aria-current={employee.id === selected ? 'page' : undefined}
                      title={name}
                      aria-label={name}
                      className="hover:bg-surface-nav-hover aria-[current=page]:bg-surface-nav-selected flex min-w-0 flex-1 items-center gap-2 rounded-lg px-2 py-2 text-sm"
                      onClick={(e) => {
                        if (!e.ctrlKey && !e.metaKey && !e.shiftKey && !e.altKey) onSelect?.();
                      }}
                    >
                      <Bot aria-hidden="true" className="size-4 shrink-0" />
                      <span className="min-w-0 text-left">
                        <span className="block truncate">{employee.name}</span>
                        <small className="text-text-secondary block truncate text-xs">
                          {employee.username}
                        </small>
                      </span>
                    </Link>
                    <button
                      type="button"
                      title="定时任务"
                      aria-label={name + '的定时任务'}
                      aria-pressed={show}
                      className="hover:bg-surface-nav-hover aria-pressed:bg-surface-nav-selected flex shrink-0 items-center gap-1 rounded-md px-1.5 py-2 text-xs"
                      onClick={() => {
                        navigate(employeeChatPath(employee.id) + '?view=plans');
                        onSelect?.();
                      }}
                    >
                      <CalendarClock aria-hidden="true" className="size-4" />
                      <span className="sr-only">定时任务</span>
                    </button>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </div>
      <hr className="border-border-light m-0 shrink-0 border-0 border-t" />
      <div className="min-h-0 flex-1 overflow-y-auto px-2">
        {active && (
          <EmployeeWorkspace
            key={viewer + active.id}
            viewer={viewer}
            employee={active}
            onSelect={onSelect}
          />
        )}
      </div>
    </section>
  );
}
