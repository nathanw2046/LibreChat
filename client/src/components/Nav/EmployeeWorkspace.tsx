import * as Menu from '@radix-ui/react-dropdown-menu';
import { Fragment, useEffect, useRef, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { employeeAppService, QueryKeys } from 'librechat-data-provider';
import type { AppEmployee, EmployeeConversation } from 'librechat-data-provider';
import { BookOpen, ChevronDown, Search, SquarePen } from 'lucide-react';
import { Button } from '@librechat/client';
import { employeeChatPath } from '~/hooks/useEmployeeApp';

const inputClass =
  'border-border-medium bg-surface-primary w-full rounded-lg border px-2 py-1.5 text-sm';

function dayGroup(updated?: string) {
  if (!updated) return '更早';
  const day = new Date(updated).toDateString();
  const today = new Date();
  if (day === today.toDateString()) return '今天';
  today.setDate(today.getDate() - 1);
  return day === today.toDateString() ? '昨天' : '更早';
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
        status === 409
          ? '已被其他会话修改。请复制需要保留的草稿，再重新读取。'
          : '操作未完成，请刷新后重试。',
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
          <p className="emp-quiet">{archived ? '暂无已归档会话' : '没有匹配的会话'}</p>
        )}
        {list.isError && <button onClick={() => void list.refetch()}>重新加载会话</button>}
        {list.data?.items.map((t, i, items) => (
          <Fragment key={t.id}>
            {!archived &&
              (i === 0 || dayGroup(t.updated_at) !== dayGroup(items[i - 1].updated_at)) && (
                <h3 className="text-text-secondary px-1 pt-2 text-xs font-normal">
                  {dayGroup(t.updated_at)}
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
                    aria-label={t.title + '的操作'}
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
                    className="border-border-light bg-surface-primary text-text-primary z-50 min-w-28 rounded-lg border p-1 whitespace-nowrap shadow-lg"
                  >
                    <Menu.Item
                      disabled={busy}
                      className="data-[highlighted]:bg-surface-nav-hover cursor-pointer rounded px-3 py-2 text-sm outline-none"
                      onSelect={() => setEditor({ id: t.id, title: t.title })}
                    >
                      重命名
                    </Menu.Item>
                    <Menu.Item
                      disabled={busy}
                      className="data-[highlighted]:bg-surface-nav-hover cursor-pointer rounded px-3 py-2 text-sm outline-none"
                      onSelect={() => void run(() => change({ id: t.id, archived: !archived }))}
                    >
                      {archived ? '恢复' : '归档'}
                    </Menu.Item>
                  </Menu.Content>
                </Menu.Portal>
              </Menu.Root>
            </div>
          </Fragment>
        ))}
        {offset > 0 && <button onClick={() => setOffset(Math.max(0, offset - 20))}>上一页</button>}
        {list.data && offset + 20 < list.data.total && (
          <button onClick={() => setOffset(offset + 20)}>下一页</button>
        )}
      </>
    );
  }
  return (
    <section aria-label="会话和个人记忆" className="px-1 py-2 text-sm">
      <div className="mb-3 grid">
        <Button
          variant="nav"
          className="emp-action justify-start gap-2"
          disabled={busy}
          onClick={() =>
            void run(() => change({ title: '新会话', request_id: crypto.randomUUID() }))
          }
        >
          <SquarePen size={16} /> 新会话
        </Button>
        <Button
          variant="nav"
          className="emp-action justify-start gap-2"
          disabled={busy}
          onClick={() => {
            const next = new URLSearchParams(params);
            next.set('memory', '1');
            navigate(path + '?' + next);
            onSelect?.();
          }}
        >
          <BookOpen size={16} />
          个人记忆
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
            autoFocus
            required
            maxLength={160}
            aria-label="会话名称"
            placeholder="会话名称"
            className={inputClass}
            value={editor.title}
            onChange={(e) => setEditor({ ...editor, title: e.target.value })}
          />
          <Button type="submit" variant="outline" disabled={busy || !editor.title.trim()}>
            {editor.id ? '保存名称' : '创建'}
          </Button>
          <Button type="button" variant="nav" onClick={() => setEditor(null)}>
            取消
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
          历史会话
          <ChevronDown />
        </button>
        <button
          className="emp-search"
          aria-label="搜索会话"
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
              autoFocus
              type="search"
              aria-label="搜索会话"
              placeholder="搜索会话"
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
              默认会话（含旧版记录）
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
          已归档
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
