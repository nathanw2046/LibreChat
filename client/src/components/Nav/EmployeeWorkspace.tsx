import { Fragment, useEffect, useRef, useState } from 'react';
import { Button } from '@librechat/client';
import * as Menu from '@radix-ui/react-dropdown-menu';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { employeeAppService, QueryKeys } from 'librechat-data-provider';
import { BookOpen, ChevronDown, Search, SquarePen } from 'lucide-react';
import type { AppEmployee, EmployeeConversation } from 'librechat-data-provider';
import { employeeChatPath } from '~/hooks/useEmployeeApp';
import { useLocalize } from '~/hooks';

const inputClass =
  'border-border-medium bg-surface-primary w-full rounded-lg border px-2 py-1.5 text-sm';

function dayGroup(updated?: string) {
  if (!updated) return 'com_mt_employee_earlier';
  const day = new Date(updated).toDateString();
  const today = new Date();
  if (day === today.toDateString()) return 'com_ui_date_today';
  today.setDate(today.getDate() - 1);
  return day === today.toDateString() ? 'com_ui_date_yesterday' : 'com_mt_employee_earlier';
}

export default function EmployeeWorkspace({
  viewer,
  employee,
  onSelect,
}: {
  viewer: string;
  employee: AppEmployee;
  onSelect?: () => void;
}) {
  const path = employeeChatPath(employee.id);
  const localize = useLocalize();
  const navigate = useNavigate();
  const cache = useQueryClient();
  const [params] = useSearchParams();
  const current = params.get('chat');
  const [recent, setRecent] = useState(true);
  const [finding, setFinding] = useState(false);
  const [archiveOffset, setArchiveOffset] = useState(0);
  const [archived, setArchived] = useState(false);
  const [search, setSearch] = useState('');
  const [offset, setOffset] = useState(0);
  const [editor, setEditor] = useState<{ id?: string; request_id?: string; title: string } | null>(
    null,
  );
  const [busy, setBusy] = useState(false);
  const searchInput = useRef<HTMLInputElement>(null);
  const nameInput = useRef<HTMLInputElement>(null);
  const pendingRename = useRef<string | null>(null);
  useEffect(() => {
    if (finding && recent) searchInput.current?.focus();
  }, [finding, recent]);
  const lock = useRef(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const prefix = ['employeeThreads', viewer, employee.id];
  const list = useQuery(
    [...prefix, false, search, offset],
    () => employeeAppService.conversations(employee.id, false, search, offset),
    { cacheTime: 0, retry: false },
  );

  const archiveList = useQuery(
    [...prefix, true, '', archiveOffset],
    () => employeeAppService.conversations(employee.id, true, '', archiveOffset),
    { enabled: archived, cacheTime: 0, retry: false },
  );
  async function run(work: () => Promise<void>) {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    setError('');
    setMessage('');
    try {
      await work();
    } catch (cause) {
      const status = (cause as { response?: { status?: number } })?.response?.status;

      setError(
        localize(status === 409 ? 'com_mt_employee_chat_conflict' : 'com_mt_employee_chat_failed'),
      );
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }
  async function change(body: Partial<EmployeeConversation> & { request_id?: string }) {
    const saved = await employeeAppService.updateConversation(employee.id, body);
    setEditor(null);
    await cache.invalidateQueries(prefix);
    await cache.invalidateQueries([QueryKeys.employeeMessages, viewer, employee.id, saved.id]);
    if (!mounted.current) return;
    if (!body.id || body.archived === false) {
      setOffset(0);
      setSearch('');
      setRecent(true);
      setArchived(false);
      navigate(path + '?chat=' + saved.id);
      onSelect?.();
    } else if (body.archived && current === saved.id) {
      setArchived(true);
      setArchiveOffset(0);
    }
  }
  function renderList(
    list: typeof archiveList,
    archived: boolean,
    offset: number,
    setOffset: (n: number) => void,
  ) {
    return (
      <>
        {list.isSuccess && !list.data.items.length && (archived || search) && (
          <p className="emp-quiet">
            {localize(archived ? 'com_mt_employee_no_archives' : 'com_mt_employee_no_matches')}
          </p>
        )}
        {list.isError && (
          <button onClick={() => void list.refetch()}>
            {localize('com_mt_employee_retry_chats')}
          </button>
        )}
        {list.data?.items.map((t, i, items) => (
          <Fragment key={t.id}>
            {!archived &&
              (i === 0 || dayGroup(t.updated_at) !== dayGroup(items[i - 1].updated_at)) && (
                <h3 className="text-text-secondary px-1 pt-2 text-xs font-normal">
                  {localize(dayGroup(t.updated_at))}
                </h3>
              )}
            <div
              key={t.id}
              className="emp-thread"
              data-selected={current === t.id && params.get('view') !== 'plans'}
            >
              <Link
                aria-current={
                  current === t.id && params.get('view') !== 'plans' ? 'page' : undefined
                }
                className="aria-[current=page]:bg-surface-nav-selected min-w-0 flex-1 truncate rounded px-1 py-1"
                title={t.title}
                to={path + '?chat=' + t.id}
                onClick={onSelect}
              >
                {t.title}
              </Link>
              <Menu.Root>
                <Menu.Trigger asChild>
                  <button
                    type="button"
                    aria-label={localize('com_mt_employee_chat_actions', { title: t.title })}
                    className="emp-more hover:bg-surface-nav-hover rounded px-2 py-1"
                  >
                    ···
                  </button>
                </Menu.Trigger>
                <Menu.Portal>
                  <Menu.Content
                    align="end"
                    sideOffset={4}
                    collisionPadding={8}
                    onCloseAutoFocus={(event) => {
                      if (pendingRename.current !== t.id) return;
                      pendingRename.current = null;
                      if (nameInput.current) {
                        event.preventDefault();
                        nameInput.current.focus();
                      }
                    }}
                    className="border-border-light bg-surface-primary text-text-primary z-50 min-w-28 rounded-lg border p-1 whitespace-nowrap shadow-lg"
                  >
                    <Menu.Item
                      disabled={busy}
                      className="data-[highlighted]:bg-surface-nav-hover cursor-pointer rounded px-3 py-2 text-sm outline-none"
                      onSelect={() => {
                        pendingRename.current = t.id;
                        setEditor({ id: t.id, title: t.title });
                      }}
                    >
                      {localize('com_ui_rename')}
                    </Menu.Item>
                    <Menu.Item
                      disabled={busy}
                      className="data-[highlighted]:bg-surface-nav-hover cursor-pointer rounded px-3 py-2 text-sm outline-none"
                      onSelect={() => void run(() => change({ id: t.id, archived: !archived }))}
                    >
                      {localize(archived ? 'com_mt_employee_restore_chat' : 'com_ui_archive')}
                    </Menu.Item>
                  </Menu.Content>
                </Menu.Portal>
              </Menu.Root>
            </div>
          </Fragment>
        ))}
        {offset > 0 && (
          <button onClick={() => setOffset(Math.max(0, offset - 20))}>
            {localize('com_ui_prev')}
          </button>
        )}
        {list.data && offset + 20 < list.data.total && (
          <button onClick={() => setOffset(offset + 20)}>{localize('com_ui_next')}</button>
        )}
      </>
    );
  }
  return (
    <section aria-label={localize('com_mt_employee_workspace')} className="px-1 py-2 text-sm">
      <div className="mb-3 grid">
        <Button
          variant="nav"
          className="min-h-9 justify-start"
          disabled={busy}
          onClick={() =>
            void run(() => change({ title: '新会话', request_id: crypto.randomUUID() }))
          }
        >
          <span className="emp-action contents">
            <SquarePen size={16} />
            {localize('com_mt_employee_new_chat')}
          </span>
        </Button>
        <Button
          variant="nav"
          className="min-h-9 justify-start"
          disabled={busy}
          onClick={() => {
            const next = new URLSearchParams(params);
            next.set('memory', '1');
            navigate(path + '?' + next);
            onSelect?.();
          }}
        >
          <span className="emp-action contents">
            <BookOpen size={16} />
            {localize('com_mt_employee_memory')}
          </span>
        </Button>
      </div>
      {editor && (
        <form
          className="space-y-1"
          onSubmit={(e) => {
            e.preventDefault();
            if (editor.title.trim())
              void run(() => change({ ...editor, title: editor.title.trim() }));
          }}
        >
          <input
            ref={nameInput}
            required
            maxLength={160}
            aria-label={localize('com_mt_employee_chat_name')}
            placeholder={localize('com_mt_employee_chat_name')}
            className={inputClass}
            value={editor.title}
            onChange={(e) => setEditor({ ...editor, title: e.target.value })}
          />
          <Button type="submit" variant="outline" disabled={busy || !editor.title.trim()}>
            {localize(editor.id ? 'com_mt_employee_save_name' : 'com_ui_create')}
          </Button>
          <Button type="button" variant="nav" onClick={() => setEditor(null)}>
            {localize('com_ui_cancel')}
          </Button>
        </form>
      )}
      <div className="emp-section-line">
        <button
          className="emp-disclosure"
          aria-controls="emp-history"
          aria-expanded={recent}
          onClick={() => setRecent(!recent)}
        >
          {localize('com_mt_employee_history')}
          <ChevronDown />
        </button>
        <button
          className="emp-search"
          aria-label={localize('com_mt_employee_search_chats')}
          aria-expanded={finding && recent}
          onClick={() => {
            setRecent(true);
            const open = !recent || !finding;
            setFinding(open);
            if (!open) {
              setSearch('');
              setOffset(0);
            }
          }}
        >
          <Search size={16} />
        </button>
      </div>
      {recent && (
        <div id="emp-history">
          {finding && (
            <input
              ref={searchInput}
              type="search"
              aria-label={localize('com_mt_employee_search_chats')}
              placeholder={localize('com_mt_employee_search_chats')}
              className={inputClass}
              value={search}
              onChange={(e) => {
                setOffset(0);
                setSearch(e.target.value);
              }}
            />
          )}
          {renderList(list, false, offset, setOffset)}
          {!search && (
            <Link
              className="emp-default"
              to={path}
              onClick={onSelect}
              aria-current={!current && params.get('view') !== 'plans' ? 'page' : undefined}
            >
              {localize('com_mt_employee_default_chat')}
            </Link>
          )}
        </div>
      )}
      <div className="emp-section-line">
        <button
          className="emp-disclosure"
          aria-controls="emp-archive"
          aria-expanded={archived}
          onClick={() => setArchived(!archived)}
        >
          {localize('com_mt_employee_archived_chats')}
          <ChevronDown />
        </button>
      </div>
      {archived && (
        <div id="emp-archive">{renderList(archiveList, true, archiveOffset, setArchiveOffset)}</div>
      )}
      {error && <p role="alert">{error}</p>}
      {message && <p role="status">{message}</p>}
    </section>
  );
}
