import { useState } from 'react';
import { Link, useMatch } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { Button } from '@librechat/client';
import { Bot, CalendarClock } from 'lucide-react';
import { employeeAppService, QueryKeys } from 'librechat-data-provider';
import useEmployeeApp, { employeeChatPath } from '~/hooks/useEmployeeApp';
import { useLocalize } from '~/hooks';
import WorkPlans from '../Chat/WorkPlans';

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
  const [search, setSearch] = useState('');
  const [offset, setOffset] = useState(0);
  const [expanded, setExpanded] = useState('');
  const list = useQuery(
    [QueryKeys.employeeDirectory, viewer, search, offset],
    () => employeeAppService.directory(search, offset),
    { retry: false, cacheTime: 0 },
  );
  return (
    <section aria-label="AI 员工列表" className="text-text-primary flex h-full min-h-0 flex-col">
      <header className="shrink-0 space-y-2 px-3 py-3">
        <h2 className="font-semibold">AI 员工</h2>
        <input
          type="search"
          placeholder={t('com_ui_search')}
          aria-label="搜索 AI 员工"
          maxLength={100}
          value={search}
          className="border-border-medium bg-surface-primary w-full min-w-0 rounded-lg border px-2 py-1.5 text-sm"
          onChange={(e) => {
            setSearch(e.target.value);
            setOffset(0);
          }}
        />
      </header>
      <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-3">
        {list.isLoading ? (
          <p role="status">{t('com_ui_loading')}</p>
        ) : list.isError ? (
          <Button variant="outline" onClick={() => void list.refetch()}>
            {t('com_ui_retry')}
          </Button>
        ) : !list.data?.items.length ? (
          <p>{t(search ? 'com_ui_composer_no_results' : 'com_mt_employee_empty')}</p>
        ) : (
          <ul>
            {list.data.items.map((employee) => {
              const name = employee.name + '(' + employee.username + ')';
              const show = expanded === employee.id;
              return (
                <li key={employee.id} className="mb-1">
                  <div className="flex min-w-0 items-center gap-1">
                    <Link
                      to={employeeChatPath(employee.id)}
                      aria-current={employee.id === selected ? 'page' : undefined}
                      title={name}
                      className="hover:bg-surface-nav-hover aria-[current=page]:bg-surface-nav-selected flex min-w-0 flex-1 items-center gap-2 rounded-lg px-2 py-2 text-sm"
                      onClick={(e) => {
                        if (!e.ctrlKey && !e.metaKey && !e.shiftKey && !e.altKey) onSelect?.();
                      }}
                    >
                      <Bot aria-hidden="true" className="size-4 shrink-0" />
                      <span className="truncate">{name}</span>
                    </Link>
                    <button
                      type="button"
                      title="定时任务"
                      aria-label={name + '的定时任务'}
                      aria-expanded={show}
                      aria-controls={show ? 'employee-plans-' + employee.id : undefined}
                      className="hover:bg-surface-nav-hover aria-expanded:bg-surface-nav-selected flex shrink-0 items-center gap-1 rounded-md px-1.5 py-2 text-xs"
                      onClick={() => setExpanded(show ? '' : employee.id)}
                    >
                      <CalendarClock aria-hidden="true" className="size-4" />
                      <span>定时任务</span>
                    </button>
                  </div>
                  {show && (
                    <div id={'employee-plans-' + employee.id} className="mt-1">
                      <WorkPlans viewer={viewer} employeeId={employee.id} />
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        )}
        <div className="flex flex-wrap gap-1">
          {offset > 0 && (
            <Button variant="nav" onClick={() => setOffset(offset - 30)}>
              {t('com_ui_back')}
            </Button>
          )}
          {offset + 30 < (list.data?.total ?? 0) && (
            <Button variant="nav" onClick={() => setOffset(offset + 30)}>
              {t('com_ui_next')}
            </Button>
          )}
        </div>
      </div>
    </section>
  );
}
