import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiBaseUrl, request } from 'librechat-data-provider';
import { Button } from '@librechat/client';
import { Link } from 'react-router-dom';
import { employeeChatPath } from '~/hooks/useEmployeeApp';

type Lifecycle = 'running' | 'paused' | 'ended';
type Action = 'pause' | 'resume' | 'end';
type Plan = {
  id: string;
  employee_id: string;
  conversation_id?: string | null;
  origin_available?: boolean;
  employee: string;
  name: string;
  frequency: string;
  kind?: string;
  status?: string;
  delivered?: number;
  target_count?: number | null;
  next_due?: string | null;
  lifecycle: Lifecycle;
  revision: number;
  checked_at: string | null;
};
const status = { running: '运行中', paused: '已暂停', ended: '已结束' };

export default function WorkPlans({ viewer, employeeId }: { viewer: string; employeeId?: string }) {
  const [offset, setOffset] = useState(0);
  const [ending, setEnding] = useState('');
  const [feedback, setFeedback] = useState('');
  const client = useQueryClient();
  const base = apiBaseUrl() + '/api/models/lc-apps/plans';
  const key = ['employeeWorkPlans', viewer];
  const plans = useQuery(
    [...key, employeeId ?? null, offset],
    () =>
      request.get<{ items: Plan[]; more: boolean }>(
        base +
          '?' +
          new URLSearchParams({
            offset: String(offset),
            ...(employeeId ? { employee_id: employeeId } : {}),
          }),
      ),
    { cacheTime: 0, retry: false, refetchInterval: 60000 },
  );
  const manage = useMutation(
    ({ plan, action }: { plan: Plan; action: Action }) =>
      request.post(base + '/' + plan.id + '/manage', { action, revision: plan.revision }),
    {
      onMutate: () => setFeedback(''),
      onSuccess: (_, { action }) => {
        setEnding('');
        setFeedback(
          {
            pause: '计划已暂停',
            resume: '计划已恢复',
            end: '计划已结束，历史报告已保留',
          }[action],
        );
      },
      onError: (error: { response?: { status?: number } }) =>
        setFeedback(
          error?.response?.status === 409
            ? '计划状态已变化，请查看最新状态。'
            : '操作未完成，请检查权限或稍后重试。',
        ),
      onSettled: async (_, __, { plan }) => {
        await Promise.all([
          client.invalidateQueries(key),
          client.invalidateQueries(['productionWatch', viewer, plan.employee_id]),
        ]);
      },
    },
  );
  if (plans.isError) return <Button onClick={() => void plans.refetch()}>重新加载计划</Button>;
  if (plans.isLoading) return <p>加载中…</p>;
  return (
    <div className="space-y-3">
      {feedback && <p role="status">{feedback}</p>}
      {!plans.data?.items.length && <p>暂无定时计划</p>}
      {plans.data?.items.map((plan) => (
        <article
          key={plan.id}
          className={
            employeeId
              ? 'border-border-light bg-surface-primary rounded-lg border p-2 text-sm'
              : 'border-border-light rounded-lg border p-4'
          }
        >
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <h2 className="font-semibold">{plan.name}</h2>
            <span>{plan.status === 'provisioning' ? '等待调度验证' : status[plan.lifecycle]}</span>
          </div>
          <p>{employeeId ? plan.frequency : plan.employee + ' · ' + plan.frequency}</p>
          {plan.kind === 'query' && (
            <p>
              已发送 {plan.delivered}
              {plan.target_count ? ' / ' + plan.target_count : ''} 份报告
              {plan.next_due && plan.lifecycle === 'running'
                ? ' · 下次执行 ' + new Date(plan.next_due).toLocaleString()
                : ''}
            </p>
          )}
          <p className="text-text-secondary text-sm">
            最近检查：{plan.checked_at ? new Date(plan.checked_at).toLocaleString() : '尚未检查'}
          </p>
          {plan.status === 'unknown' && (
            <p>本轮缺少新鲜、完整的观测，未判断为恢复，也未发送报告。</p>
          )}
          {plan.status === 'provisioning' && <p>请回原确认卡重试，或在此结束。</p>}
          {plan.employee_id && plan.origin_available !== false && (
            <Link
              className="text-text-secondary text-sm underline"
              to={
                employeeChatPath(plan.employee_id) +
                (plan.conversation_id ? '?chat=' + plan.conversation_id : '')
              }
            >
              打开委派会话
            </Link>
          )}
          {plan.status === 'observed' && <p>已取得新观测，尚未达到通知条件。</p>}
          {plan.status === 'matched' && <p>已达到通知条件。</p>}
          {plan.status === 'unchanged' && <p>本轮没有新的观测时间，继续等待更新。</p>}
          {plan.status === 'access_denied' && <p>查询授权已变化，此轮未生成报告。</p>}
          {plan.status === 'source_error' && <p>此轮业务查询未完成，请检查数据源或模型额度。</p>}
          {plan.lifecycle !== 'ended' && (
            <div className="mt-3 flex flex-wrap items-center gap-2">
              {ending !== plan.id ? (
                <>
                  {plan.status !== 'provisioning' && (
                    <Button
                      variant="outline"
                      disabled={manage.isLoading}
                      onClick={() =>
                        manage.mutate({
                          plan,
                          action: plan.lifecycle === 'running' ? 'pause' : 'resume',
                        })
                      }
                    >
                      {plan.lifecycle === 'running' ? '暂停' : '恢复'}
                    </Button>
                  )}
                  <Button
                    variant="outline"
                    disabled={manage.isLoading}
                    onClick={() => setEnding(plan.id)}
                  >
                    结束计划
                  </Button>
                </>
              ) : (
                <>
                  <p>结束后无法恢复，历史报告仍可查看。</p>
                  <Button
                    variant="outline"
                    disabled={manage.isLoading}
                    onClick={() => manage.mutate({ plan, action: 'end' })}
                  >
                    确认结束
                  </Button>
                  <Button variant="nav" disabled={manage.isLoading} onClick={() => setEnding('')}>
                    取消
                  </Button>
                </>
              )}
            </div>
          )}
        </article>
      ))}
      {offset > 0 && <Button onClick={() => setOffset(offset - 30)}>上一页</Button>}
      {plans.data?.more && <Button onClick={() => setOffset(offset + 30)}>下一页</Button>}
    </div>
  );
}
