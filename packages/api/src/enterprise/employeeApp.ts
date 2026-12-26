import type { Request, Response } from 'express';
import { enterpriseAccess, EnterpriseAccessError } from './access';

type Operation =
  | 'conversations'
  | 'memory'
  | 'me'
  | 'employees'
  | 'messages'
  | 'watch'
  | 'inbox'
  | 'read'
  | 'schedule-draft'
  | 'schedule-confirm'
  | 'plans'
  | 'manage';
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

function upstreamBody(operation: Operation, req: Request, res: Response) {
  const body = req.body;
  switch (operation) {
    case 'memory':
      return {
        content: body.content,
        revision: body.revision,
        original_entry: body.original_entry,
      };
    case 'conversations':
      return {
        request_id: body.request_id,
        id: body.id,
        title: body.title,
        archived: body.archived,
      };
    case 'watch':
      return {
        active: body.active,
        expected_id: body.expected_id,
        revision: body.revision,
        conversation_id: body.conversation_id,
      };
    case 'schedule-confirm':
      return {
        conversation_id: body.conversation_id,
        token: body.token,
        cancel: body.cancel === true,
      };
    case 'manage':
      return { action: body.action, revision: body.revision };
    case 'read':
      return {};
    default:
      return {
        conversation_id: body.conversation_id,
        ...(operation === 'messages' ? { report_id: body.report_id } : {}),
        text: body.text,
        request_id: body.request_id,
        ...res.locals?.employeeAttachments,
      };
  }
}

/** Proxy only the allowlisted employee operations, in the authenticated request scope. */
export function employeeAppHandler(
  operation: Operation,
): (req: Request, res: Response) => Promise<Response> {
  return async (req: Request, res: Response) => {
    res.set('Cache-Control', 'no-store');
    const turn = operation === 'messages' && req.method === 'POST';
    const disconnect = turn ? new AbortController() : undefined;
    const abort = () => disconnect?.abort();
    if (turn) {
      if (res.destroyed) return res;
      res.once('close', abort);
    }
    try {
      const context = await enterpriseAccess.employeeAppContext();
      if (disconnect?.signal.aborted) return res;
      if (!context) {
        return operation === 'me' ? res.json({ apps: [] }) : res.sendStatus(404);
      }
      const id = req.params.id;
      let path: string = operation;
      if (
        [
          'memory',
          'conversations',
          'messages',
          'watch',
          'read',
          'manage',
          'schedule-draft',
          'schedule-confirm',
        ].includes(operation)
      ) {
        if (typeof id !== 'string' || !uuid.test(id)) return res.sendStatus(404);
        if (operation === 'manage') path = 'plans/' + id + '/manage';
        else if (operation === 'read') path = 'inbox/' + id + '/read';
        else path = 'employees/' + id + '/' + operation;
      }
      const url = new URL('/api/v1/lc-apps/' + path, context.origin);
      if (['employees', 'conversations', 'inbox', 'plans'].includes(operation)) {
        for (const param of ['q', 'offset', 'limit']) {
          const value = req.query?.[param];
          if (typeof value === 'string') url.searchParams.set(param, value);
        }
      }
      if (operation === 'messages' || operation === 'watch') {
        for (const key of operation === 'messages'
          ? ['conversation_id', 'before']
          : ['conversation_id']) {
          const value = req.query?.[key];
          if (value === undefined) continue;
          if (typeof value !== 'string' || !uuid.test(value)) return res.sendStatus(400);
          url.searchParams.set(key, value);
        }
      }
      if (operation === 'conversations' && req.query?.archived === 'true')
        url.searchParams.set('archived', 'true');
      if (operation === 'plans' && req.query.employee_id !== undefined) {
        const employee = req.query.employee_id;
        if (typeof employee !== 'string' || !uuid.test(employee)) return res.sendStatus(400);
        url.searchParams.set('employee_id', employee);
      }
      const timeout = AbortSignal.timeout(req.method === 'POST' ? 195000 : 15000);
      const signal = disconnect ? AbortSignal.any([timeout, disconnect.signal]) : timeout;
      const upstream = await fetch(url, {
        method: req.method,
        redirect: 'error',
        headers: { Authorization: 'Bearer ' + context.token, 'Content-Type': 'application/json' },
        body: req.method === 'POST' ? JSON.stringify(upstreamBody(operation, req, res)) : undefined,
        signal,
      });
      if (!upstream.ok) {
        await upstream.body?.cancel().catch(() => undefined);
        if (disconnect?.signal.aborted) return res;
        let error = '应用请求未完成，请检查权限、模型配置或稍后重试。';
        if (turn && upstream.status === 504) {
          error = '本轮处理超时，请缩小问题范围。';
        } else if (
          turn &&
          upstream.status === 422 &&
          upstream.headers.get('X-MT-Turn-Limit') === 'budget'
        ) {
          error = '本轮查询达到上限，请缩小问题范围。';
        } else if (upstream.status === 429) {
          error = '员工模型额度不足，请降低输出上限或申请额度。';
        } else if (upstream.status === 413) {
          error = '附件过大，请拆分后重试。';
        } else if (
          upstream.status === 422 &&
          (res.locals?.employeeAttachments?.attachment ||
            res.locals?.employeeAttachments?.attachments?.length)
        ) {
          error = '附件或请求不受此模型支持，请检查文件后重试。';
        }
        return res.status(upstream.status).json({ error });
      }
      const data = await upstream.json();
      if (turn) signal.throwIfAborted();
      return res.json(data);
    } catch (error) {
      if (disconnect?.signal.aborted) return res;
      return res.sendStatus(error instanceof EnterpriseAccessError ? error.status : 503);
    } finally {
      if (turn) res.off('close', abort);
    }
  };
}
