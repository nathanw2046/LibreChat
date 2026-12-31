import { useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { apiBaseUrl, request } from 'librechat-data-provider';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Button, Tabs, TabsList, TabsTrigger, TabsContent } from '@librechat/client';
import useEmployeeApp, { employeeChatPath } from '~/hooks/useEmployeeApp';
import useDrawerViewport from '~/hooks/Nav/useDrawerViewport';
import MarkdownLite from './Messages/Content/MarkdownLite';
import OpenSidebar from './Menus/OpenSidebar';
import { useLocalize } from '~/hooks';
import WorkPlans from './WorkPlans';

const base = () => apiBaseUrl() + '/api/models/lc-apps';
const labels = {
  work_orders: 'com_mt_employee_orders',
  products: 'com_mt_employee_products',
  planned_quantity: 'com_mt_employee_planned',
  stocked_quantity: 'com_mt_employee_stocked',
  scrapped_quantity: 'com_mt_employee_scrapped',
} as const;
type Metrics = Record<keyof typeof labels, number> & { start: string; end: string };
type Report = {
  id: string;
  employee: string;
  employee_id?: string;
  origin_available?: boolean;
  conversation_id?: string | null;
  plan_id?: string;
  read_at: string | null;
  created_at: string;
  evidence:
    | { kind: 'scheduled_query'; title: string; text: string; sequence: number; source: string }
    | { before: Metrics & { acceptance_sample?: boolean }; after: Metrics; trace: string };
};
type Inbox = { unread: number; items: Report[]; more: boolean };
function ReportSource({ report }: { report: Report }) {
  const t = useLocalize();
  if (!report.employee_id || report.origin_available === false)
    return <p>{t('com_mt_employee_report_missing')}</p>;
  const query = new URLSearchParams({ report: report.id });
  if (report.conversation_id) query.set('chat', report.conversation_id);
  return (
    <Link className="block" to={employeeChatPath(report.employee_id) + '?' + query}>
      {t('com_mt_employee_report_open')}
    </Link>
  );
}

export const inboxPath = '/employees/inbox';
export function useWorkInbox(viewer: string, available: boolean, offset = 0) {
  return useQuery(
    ['employeeWorkInbox', viewer, offset],
    () => request.get<Inbox>(base() + '/inbox?offset=' + offset),
    { enabled: Boolean(viewer && available), cacheTime: 0, retry: false, refetchInterval: 60000 },
  );
}

type Watch = {
  id: string | null;
  revision: number | null;
  active: boolean;
  status: string | null;
  checked_at: string | null;
};
export function WatchCard({
  viewer,
  employeeId,
  thread,
  confirming,
  onDismiss,
}: {
  viewer: string;
  employeeId: string;
  thread?: string;
  confirming: boolean;
  onDismiss: () => void;
}) {
  const url = base() + '/employees/' + encodeURIComponent(employeeId) + '/watch';
  const t = useLocalize();
  const client = useQueryClient();
  const key = ['productionWatch', viewer, employeeId, thread ?? null];
  const stateUrl = url + (thread ? '?conversation_id=' + encodeURIComponent(thread) : '');
  const watch = useQuery(key, () => request.get<Watch>(stateUrl), {
    enabled: confirming,
    cacheTime: 0,
    retry: false,
  });
  const save = useMutation(
    (active: boolean): Promise<Watch> =>
      request.post(url, {
        ...(thread ? { conversation_id: thread } : {}),
        active,
        expected_id: watch.data?.id ?? null,
        revision: watch.data?.revision ?? null,
      }),
    {
      onSuccess: (data) => {
        client.setQueryData(key, data);
        void client.invalidateQueries(['employeeWorkPlans', viewer]);
        onDismiss();
      },
    },
  );
  if (!confirming) return null;
  const statuses: Record<string, string> = {
    baseline: t('com_mt_employee_watch_baseline'),
    reported: t('com_mt_employee_watch_reported'),
    unchanged: t('com_mt_employee_watch_unchanged'),
    source_error: t('com_mt_employee_watch_unavailable'),
    access_denied: t('com_mt_employee_watch_denied'),
  };
  return (
    <section className="border-border-light bg-surface-primary mx-auto mb-2 w-full max-w-3xl rounded-xl border p-3 text-sm">
      <strong>
        {t(watch.data?.active ? 'com_mt_employee_watch_active' : 'com_mt_employee_watch_confirm')}
      </strong>
      <p>{t('com_mt_employee_watch_interval')}</p>
      <p>{t('com_mt_employee_watch_recipient')}</p>
      {watch.data?.checked_at && (
        <p>
          {t('com_mt_employee_watch_checked', {
            time: new Date(watch.data.checked_at).toLocaleString(),
          })}{' '}
          · {statuses[watch.data.status ?? '']}
        </p>
      )}
      {save.isError && (
        <p role="alert">
          {t(
            (save.error as { response?: { status?: number } })?.response?.status === 409
              ? 'com_mt_employee_watch_conflict'
              : 'com_mt_employee_watch_failed',
          )}
        </p>
      )}
      <Button
        type="button"
        variant="outline"
        disabled={save.isLoading || !watch.isSuccess}
        onClick={() => save.mutate(!watch.data?.active)}
      >
        {t(watch.data?.active ? 'com_mt_employee_watch_pause' : 'com_mt_employee_confirm_plan')}
      </Button>
      <Button type="button" variant="nav" onClick={onDismiss}>
        {t('com_ui_cancel')}
      </Button>
    </section>
  );
}

export default function WorkInbox() {
  const t = useLocalize();
  const { viewer, available, discovery } = useEmployeeApp();
  const mobile = useDrawerViewport();
  const [params, setParams] = useSearchParams();
  const tab = params.get('tab') === 'plans' ? 'plans' : 'reports';
  const [offset, setOffset] = useState(0);
  const [opened, setOpened] = useState('');
  const query = useWorkInbox(viewer, available, offset);
  const client = useQueryClient();
  const read = useMutation((id: string) => request.post(base() + '/inbox/' + id + '/read', {}), {
    onSuccess: (_result, id) => {
      setOpened(id);
      return client.invalidateQueries(['employeeWorkInbox', viewer]);
    },
  });
  const unavailable = (
    <p>{t(discovery.isLoading ? 'com_ui_loading' : 'com_mt_employee_inbox_denied')}</p>
  );
  function renderReports() {
    if (!available) return unavailable;
    if (query.isError) {
      return (
        <Button onClick={() => void query.refetch()}>{t('com_mt_employee_retry_reports')}</Button>
      );
    }
    if (query.isLoading) return <p>{t('com_ui_loading')}</p>;
    if (!query.data?.items.length) return <p>{t('com_mt_employee_no_reports')}</p>;
    return query.data.items.map((r) => {
      if ('kind' in r.evidence) {
        const report = r.evidence;
        return (
          <article key={r.id} className="border-border-light rounded-lg border p-4">
            <button
              className="w-full text-start"
              aria-expanded={opened === r.id}
              disabled={read.isLoading}
              onClick={() => {
                setOpened('');
                if (opened !== r.id) read.mutate(r.id);
              }}
            >
              <strong>
                {t('com_mt_employee_report_number', {
                  title: report.title,
                  sequence: report.sequence,
                })}
              </strong>{' '}
              · {t(r.read_at ? 'com_mt_employee_report_read' : 'com_mt_employee_report_unread')}
              <br />
              {r.employee} · {new Date(r.created_at).toLocaleString()}
            </button>
            {opened === r.id && (
              <div className="markdown prose mt-3">
                <MarkdownLite content={report.text} codeExecution={false} />
                <small>{t('com_mt_employee_report_source', { source: report.source })}</small>
                <ReportSource report={r} />
              </div>
            )}
          </article>
        );
      }
      const { before, after } = r.evidence;
      const rollover = before.start !== after.start || before.end !== after.end;
      return (
        <article key={r.id} className="border-border-light rounded-lg border p-4">
          <button
            className="w-full text-start"
            aria-expanded={opened === r.id}
            disabled={read.isLoading}
            onClick={() => {
              setOpened('');
              if (opened !== r.id) read.mutate(r.id);
            }}
          >
            <strong>
              {t(
                before.acceptance_sample
                  ? 'com_mt_employee_progress_replay'
                  : 'com_mt_employee_progress_changed',
              )}
            </strong>{' '}
            · {t(r.read_at ? 'com_mt_employee_report_read' : 'com_mt_employee_report_unread')}
            <br />
            {r.employee} · {new Date(r.created_at).toLocaleString()}
          </button>
          {opened === r.id && (
            <div className="mt-3 space-y-1">
              <p>{t('com_mt_employee_report_dates', { start: after.start, end: after.end })}</p>
              {before.acceptance_sample && <p>{t('com_mt_employee_progress_sample')}</p>}
              {rollover && <p>{t('com_mt_employee_report_rollover')}</p>}
              {(Object.keys(labels) as (keyof typeof labels)[])
                .filter((k) => rollover || before[k] !== after[k])
                .map((k) => (
                  <p key={k}>
                    {t('com_mt_employee_report_metric', {
                      label: t(labels[k]),
                      value: rollover ? after[k] : before[k] + ' → ' + after[k],
                    })}
                  </p>
                ))}
              <small>{t('com_mt_employee_report_trace', { trace: r.evidence.trace })}</small>
              <ReportSource report={r} />
            </div>
          )}
        </article>
      );
    });
  }

  return (
    <main className="bg-surface-primary text-text-primary flex h-full min-w-0 flex-col">
      <header className="border-border-light flex h-14 shrink-0 items-center gap-3 border-b px-4">
        {mobile && <OpenSidebar />}
        <h1 className="font-semibold">{t('com_mt_employee_inbox')}</h1>
      </header>
      <Tabs
        value={tab}
        onValueChange={(value) => setParams(value === 'plans' ? { tab: 'plans' } : {})}
        className="flex min-h-0 flex-1 flex-col"
      >
        <TabsList aria-label={t('com_mt_employee_inbox_view')} className="mx-4 mt-2 self-start">
          <div role="presentation" className="work-inbox-tabs flex gap-1">
            <TabsTrigger value="reports">{t('com_mt_employee_reports')}</TabsTrigger>
            <TabsTrigger value="plans">{t('com_mt_employee_inbox_plans')}</TabsTrigger>
          </div>
        </TabsList>
        <TabsContent value="plans" className="min-h-0 flex-1 overflow-y-auto">
          <div className="mx-auto max-w-3xl">
            {available ? <WorkPlans key={viewer} viewer={viewer} /> : unavailable}
          </div>
        </TabsContent>
        <TabsContent value="reports" className="min-h-0 flex-1 overflow-y-auto">
          <div className="mx-auto max-w-3xl space-y-3">
            {renderReports()}
            {read.isError && <p role="alert">{t('com_mt_employee_report_failed')}</p>}
            {offset > 0 && (
              <Button onClick={() => setOffset(offset - 30)}>{t('com_ui_prev')}</Button>
            )}
            {query.data?.more && (
              <Button onClick={() => setOffset(offset + 30)}>{t('com_ui_next')}</Button>
            )}
          </div>
        </TabsContent>
      </Tabs>
    </main>
  );
}
