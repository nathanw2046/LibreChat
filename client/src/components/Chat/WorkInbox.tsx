import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiBaseUrl, request } from 'librechat-data-provider';
import { Button, Tabs, TabsList, TabsTrigger, TabsContent } from '@librechat/client';
import { Link, useSearchParams } from 'react-router-dom';
import MarkdownLite from './Messages/Content/MarkdownLite';
import WorkPlans from './WorkPlans';
import useEmployeeApp, { employeeChatPath } from '~/hooks/useEmployeeApp';
import useDrawerViewport from '~/hooks/Nav/useDrawerViewport';
import OpenSidebar from './Menus/OpenSidebar';

const base = () => apiBaseUrl() + '/api/models/lc-apps';
const labels = {
  work_orders: '工单数',
  products: '产品数',
  planned_quantity: '计划量',
  stocked_quantity: '入库量',
  scrapped_quantity: '报废量',
};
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
  if (!report.employee_id || report.origin_available === false)
    return <p>此报告的来源会话暂时无法打开。</p>;
  const query = new URLSearchParams({ report: report.id });
  if (report.conversation_id) query.set('chat', report.conversation_id);
  return (
    <Link className="block" to={employeeChatPath(report.employee_id) + '?' + query}>
      打开委派会话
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
  return (
    <section className="border-border-light bg-surface-primary mx-auto mb-2 w-full max-w-3xl rounded-xl border p-3 text-sm">
      <strong>{watch.data?.active ? '正在跟进生产进度' : '确认定时任务'}</strong>
      <p>
        每小时检查一次（新加坡时间）。按工单开工日期，跟进最近有数据月份的工单数、产品数、计划量、入库量和报废量。
      </p>
      <p>收件人：我。首次建立基线，有变化时发送到工作收件箱。</p>
      {watch.data?.checked_at && (
        <p>
          上次检查：{new Date(watch.data.checked_at).toLocaleString()} ·{' '}
          {
            (
              {
                baseline: '已建立基线',
                reported: '已发送报告',
                unchanged: '没有变化',
                source_error: '数据暂不可用',
                access_denied: '权限已变化',
              } as Record<string, string>
            )[watch.data.status || '']
          }
        </p>
      )}
      {save.isError && (
        <p role="alert">
          {(save.error as { response?: { status?: number } })?.response?.status === 409
            ? '计划状态已变化或已在另一会话中开启，请从「我的定时计划」查看。'
            : '保存失败，请检查制造数据授权和调度服务后重试。'}
        </p>
      )}
      <Button
        type="button"
        variant="outline"
        disabled={save.isLoading || !watch.isSuccess}
        onClick={() => save.mutate(!watch.data?.active)}
      >
        {watch.data?.active ? '暂停跟进' : '确认开启'}
      </Button>
      {
        <Button type="button" variant="nav" onClick={onDismiss}>
          取消
        </Button>
      }
    </section>
  );
}

export default function WorkInbox() {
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
  return (
    <main className="bg-surface-primary text-text-primary flex h-full min-w-0 flex-col">
      <header className="border-border-light flex h-14 shrink-0 items-center gap-3 border-b px-4">
        {mobile && <OpenSidebar />}
        <h1 className="font-semibold">工作收件箱</h1>
      </header>
      <Tabs
        value={tab}
        onValueChange={(value) => setParams(value === 'plans' ? { tab: 'plans' } : {})}
        className="flex min-h-0 flex-1 flex-col"
      >
        <TabsList aria-label="工作收件箱视图" className="work-inbox-tabs mx-4 mt-2 gap-1 self-start">
          <TabsTrigger value="reports">报告</TabsTrigger>
          <TabsTrigger value="plans">我的定时计划</TabsTrigger>
        </TabsList>
        <TabsContent value="plans" className="min-h-0 flex-1 overflow-y-auto p-4">
          <div className="mx-auto max-w-3xl">
            {available ? (
              <WorkPlans key={viewer} viewer={viewer} />
            ) : (
              <p>{discovery.isLoading ? '加载中…' : '没有应用使用权'}</p>
            )}
          </div>
        </TabsContent>
        <TabsContent value="reports" className="min-h-0 flex-1 overflow-y-auto p-4">
          <div className="mx-auto max-w-3xl space-y-3">
            {!available ? (
              <p>{discovery.isLoading ? '加载中…' : '没有应用使用权'}</p>
            ) : query.isError ? (
              <Button onClick={() => void query.refetch()}>重新加载报告</Button>
            ) : query.isLoading ? (
              <p>加载中…</p>
            ) : !query.data?.items.length ? (
              <p>暂无工作报告</p>
            ) : (
              query.data.items.map((r) => {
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
                          {report.title} · 第 {report.sequence} 份报告
                        </strong>{' '}
                        · {r.read_at ? '已读' : '未读'}
                        <br />
                        {r.employee} · {new Date(r.created_at).toLocaleString()}
                      </button>
                      {opened === r.id && (
                        <div className="markdown prose dark:prose-invert mt-3">
                          <MarkdownLite content={report.text} codeExecution={false} />
                          <small>数据源 {report.source}</small>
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
                        {before.acceptance_sample ? '验收回放 · 生产进度有变化' : '生产进度有变化'}
                      </strong>{' '}
                      · {r.read_at ? '已读' : '未读'}
                      <br />
                      {r.employee} · {new Date(r.created_at).toLocaleString()}
                    </button>
                    {opened === r.id && (
                      <div className="mt-3 space-y-1">
                        <p>
                          {after.start} 至 {after.end} · 制造数据 · 工单开工日期
                        </p>
                        {before.acceptance_sample && (
                          <p>开发验收使用模拟的上次入库量。当前值由只读制造工具查询。</p>
                        )}
                        {rollover && <p>统计月份已切换，本期数据如下。</p>}
                        {(Object.keys(labels) as (keyof typeof labels)[])
                          .filter((k) => rollover || before[k] !== after[k])
                          .map((k) => (
                            <p key={k}>
                              {labels[k]}：{rollover ? '' : before[k] + ' → '}
                              {after[k]}
                            </p>
                          ))}
                        <small>查询凭据 {r.evidence.trace}</small>
                        <ReportSource report={r} />
                      </div>
                    )}
                  </article>
                );
              })
            )}
            {read.isError && <p role="alert">报告暂时无法打开，请检查权限后重试。</p>}
            {offset > 0 && <Button onClick={() => setOffset(offset - 30)}>上一页</Button>}
            {query.data?.more && <Button onClick={() => setOffset(offset + 30)}>下一页</Button>}
          </div>
        </TabsContent>
      </Tabs>
    </main>
  );
}
