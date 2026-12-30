import { isDeepStrictEqual } from 'node:util';
import type { Request, Response } from 'express';
import type { EmployeeSessions } from './employeeSession';
import { enterpriseAccess, EnterpriseAccessError } from './access';
import { OpenIDFamilyError } from '../auth/openid/familyErrors';
import { EMPLOYEE_TURN_TIMEOUT } from './employeeSession';

type Operation =
  | 'conversations'
  | 'memory'
  | 'me'
  | 'employees'
  | 'messages'
  | 'approvals'
  | 'watch'
  | 'inbox'
  | 'read'
  | 'schedule-draft'
  | 'schedule-confirm'
  | 'plans'
  | 'manage';
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const approvalTicket = /^[A-Za-z0-9_-]{8,64}$/;
const approvalAllowedKeys = new Set(['decision', 'note', 'conversation_id', 'request_id']);

type ApprovalBody = {
  decision: 'approve' | 'reject';
  note?: string;
  conversation_id?: string;
  request_id?: string;
};

function parseApprovalBody(
  raw: unknown,
): { ok: true; value: ApprovalBody } | { ok: false; error: string } {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: '审批请求格式无效。' };
  }
  const proto = Object.getPrototypeOf(raw);
  if (proto !== Object.prototype && proto !== null) {
    return { ok: false, error: '审批请求格式无效。' };
  }
  const record = raw as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (!approvalAllowedKeys.has(key)) {
      return { ok: false, error: '审批请求包含不允许的字段。' };
    }
  }
  const { decision, note, conversation_id, request_id } = record;
  if (decision !== 'approve' && decision !== 'reject') {
    return { ok: false, error: '审批决策无效，仅支持 approve 或 reject。' };
  }
  if (note !== undefined && (typeof note !== 'string' || note.length > 500)) {
    return { ok: false, error: '审批备注必须为不超过 500 字的文本。' };
  }
  if (
    conversation_id !== undefined &&
    (typeof conversation_id !== 'string' || !uuid.test(conversation_id))
  ) {
    return { ok: false, error: '会话标识无效。' };
  }
  if (request_id !== undefined && (typeof request_id !== 'string' || !uuid.test(request_id))) {
    return { ok: false, error: '请求标识无效。' };
  }
  const value: ApprovalBody = { decision };
  if (note !== undefined) value.note = note;
  if (conversation_id !== undefined) value.conversation_id = conversation_id;
  if (request_id !== undefined) value.request_id = request_id;
  return { ok: true, value };
}

/** Only the server's resolved lists cross the wire. The legacy alias can contain a full PDF. */
function resolvedFiles(res: Response) {
  const { attachment, attachments, history_attachments } = res.locals?.employeeAttachments ?? {};
  if (attachment && attachments?.length && !isDeepStrictEqual(attachment, attachments[0])) {
    throw new Error('Conflicting resolved employee attachments');
  }
  const current = attachment && !attachments?.length ? [attachment] : attachments;
  return { attachments: current, history_attachments };
}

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
        ...(operation === 'messages' && body.async_run === true ? { async_run: true } : {}),
        text: body.text,
        request_id: body.request_id,
        ...(operation === 'messages' ? resolvedFiles(res) : {}),
      };
  }
}

/** Proxy only the allowlisted employee operations, in the authenticated request scope. */
export function employeeAppHandler(
  operation: Operation,
  sessions?: EmployeeSessions,
): (req: Request, res: Response) => Promise<Response> {
  return async (req: Request, res: Response) => {
    res.set('Cache-Control', 'no-store');
    const turn = (operation === 'messages' || operation === 'approvals') && req.method === 'POST';
    const disconnect = turn ? new AbortController() : undefined;
    const abort = () => disconnect?.abort();
    let connection: Awaited<ReturnType<EmployeeSessions['open']>> | undefined;
    if (turn) {
      if (res.destroyed || req.aborted) return res;
      res.once('close', abort);
      req.once?.('aborted', abort);
    }
    try {
      const context = await enterpriseAccess.employeeAppContext();
      if (disconnect?.signal.aborted) return res;
      if (!context) {
        return operation === 'me' ? res.json({ apps: [] }) : res.sendStatus(404);
      }
      if (operation === 'approvals' && req.method !== 'POST') {
        return res.sendStatus(405);
      }
      const id = req.params.id;
      let path: string = operation;
      let approvalPayload: ApprovalBody | undefined;
      if (operation === 'approvals') {
        const ticketId = req.params.ticketId;
        if (typeof id !== 'string' || !uuid.test(id)) return res.sendStatus(404);
        if (typeof ticketId !== 'string' || !approvalTicket.test(ticketId)) {
          return res.status(400).json({ error: '审批单标识无效。' });
        }
        const parsed = parseApprovalBody(req.body);
        if (!parsed.ok) {
          return res.status(400).json({ error: parsed.error });
        }
        approvalPayload = parsed.value;
        path = 'employees/' + encodeURIComponent(id) + '/approvals/' + encodeURIComponent(ticketId);
      } else if (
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
        const run = req.query?.delivery_run_id;
        if (operation === 'messages' && req.method === 'GET' && run !== undefined) {
          if (
            typeof run !== 'string' ||
            !uuid.test(run) ||
            !url.searchParams.has('conversation_id') ||
            url.searchParams.has('before')
          ) {
            return res.sendStatus(400);
          }
          url.searchParams.set('delivery_run_id', run);
        }
      }
      if (operation === 'conversations' && req.query?.archived === 'true')
        url.searchParams.set('archived', 'true');
      if (operation === 'plans' && req.query.employee_id !== undefined) {
        const employee = req.query.employee_id;
        if (typeof employee !== 'string' || !uuid.test(employee)) return res.sendStatus(400);
        url.searchParams.set('employee_id', employee);
      }
      const timeout = AbortSignal.timeout(req.method === 'POST' ? EMPLOYEE_TURN_TIMEOUT : 15000);
      const signal = disconnect ? AbortSignal.any([timeout, disconnect.signal]) : timeout;
      const body =
        req.method === 'POST'
          ? JSON.stringify({
              ...(operation === 'approvals' ? approvalPayload : upstreamBody(operation, req, res)),
              ...(turn && sessions ? { employee_session_protocol: 1 } : {}),
            })
          : undefined;
      const headers: Record<string, string> = {
        Authorization: 'Bearer ' + context.token,
        'Content-Type': 'application/json',
      };
      if (turn && sessions && body != null) {
        connection = await sessions.open(req, url.pathname, context.token, body, signal);
        signal.throwIfAborted();
        headers['X-MT-Employee-Receipt'] = connection.receipt;
      }
      const upstream = await fetch(url, {
        method: req.method,
        redirect: 'error',
        headers,
        body,
        signal,
      });
      if (!upstream.ok) {
        await upstream.body?.cancel().catch(() => undefined);
        if (disconnect?.signal.aborted) return res;
        let error = '应用请求未完成，请检查权限、模型配置或稍后重试。';
        if (operation === 'approvals' && upstream.status === 403) {
          error = '无权处理此写操作审批，权限可能已变更。';
        } else if (operation === 'approvals' && upstream.status === 409) {
          error = '该审批单已被处理或状态已变化，请刷新对话查看最新结果。';
        } else if (operation === 'approvals' && upstream.status === 410) {
          error = '该审批单已过期，请重新发起操作。';
        } else if (turn && upstream.status === 504) {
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
      // A successful legacy response cannot attest that MT claimed this exact turn.
      if (connection && !(await connection.mayDeliver())) {
        signal.throwIfAborted();
        return res.sendStatus(503);
      }
      if (turn) signal.throwIfAborted();
      return res.json(data);
    } catch (error) {
      if (disconnect?.signal.aborted) return res;
      if (error instanceof OpenIDFamilyError) return res.sendStatus(error.statusCode);
      return res.sendStatus(error instanceof EnterpriseAccessError ? error.status : 503);
    } finally {
      connection?.close();
      if (turn) {
        res.off('close', abort);
        req.off?.('aborted', abort);
      }
    }
  };
}

type HarnessAction = 'get' | 'events' | 'steer' | 'cancel' | 'artifact';
const safeFileId = /^[A-Za-z0-9_.-]{1,128}$/;
const nonNegInt = /^\d{1,12}$/;

/**
 * Proxy allowlisted MT Durable Agent Harness run inspection, SSE streaming,
 * mid-run steering, explicit cancel, and authenticated artifact downloads.
 *
 * Strictly obeys D5: closing the client SSE connection aborts ONLY the upstream
 * SSE reader and NEVER cancels the backend run.
 */
export function harnessRunHandler(
  action: HarnessAction,
): (req: Request, res: Response) => Promise<Response | void> {
  return async (req: Request, res: Response) => {
    res.set('Cache-Control', 'no-store');
    const runId = req.params.runId;
    if (typeof runId !== 'string' || !uuid.test(runId)) {
      return res.sendStatus(404);
    }
    const fileId = req.params.fileId;
    if (action === 'artifact' && (typeof fileId !== 'string' || !safeFileId.test(fileId))) {
      return res.sendStatus(400);
    }

    const isStream = action === 'events';
    const disconnect = isStream ? new AbortController() : undefined;
    const abort = () => disconnect?.abort();
    if (isStream) {
      if (res.destroyed) return res;
      res.once('close', abort);
    }

    try {
      const context = await enterpriseAccess.employeeAppContext();
      if (disconnect?.signal.aborted) return res;
      if (!context) {
        return res.sendStatus(404);
      }

      let path = `/api/v1/harness/runs/${encodeURIComponent(runId)}`;
      let method: 'GET' | 'POST' = 'GET';
      let bodyStr: string | undefined;

      if (action === 'events') {
        path += '/events';
      } else if (action === 'steer') {
        method = 'POST';
        path += '/steer';
        const rawInstruction = req.body?.instruction;
        if (
          typeof rawInstruction !== 'string' ||
          !rawInstruction.trim() ||
          rawInstruction.trim().length > 4000
        ) {
          return res.status(422).json({ error: '补充转向指令必须为 1 至 4000 字的非空文本。' });
        }
        bodyStr = JSON.stringify({ instruction: rawInstruction.trim() });
      } else if (action === 'cancel') {
        method = 'POST';
        path += '/cancel';
      } else if (action === 'artifact') {
        path += `/artifacts/${encodeURIComponent(fileId)}`;
      }

      const url = new URL(path, context.origin);
      const headers: Record<string, string> = {
        Authorization: 'Bearer ' + context.token,
      };
      if (bodyStr !== undefined) {
        headers['Content-Type'] = 'application/json';
      }

      if (action === 'events') {
        const afterSeq = req.query?.after_seq;
        if (afterSeq !== undefined) {
          if (typeof afterSeq !== 'string' || !nonNegInt.test(afterSeq)) {
            return res.status(422).json({ error: 'after_seq 必须为非负整数。' });
          }
          url.searchParams.set('after_seq', afterSeq);
        }
        const lastEventId = req.headers['last-event-id'];
        if (typeof lastEventId === 'string' && nonNegInt.test(lastEventId.trim())) {
          headers['Last-Event-ID'] = lastEventId.trim();
        }
        headers['Accept'] = 'text/event-stream';
      } else if (action === 'artifact' && req.query?.inline === 'true') {
        url.searchParams.set('inline', 'true');
      }

      let timeoutMs = 15000;
      if (action === 'events') {
        timeoutMs = 300000;
      } else if (action === 'artifact') {
        timeoutMs = 60000;
      }
      const timeout = AbortSignal.timeout(timeoutMs);
      const signal = disconnect ? AbortSignal.any([timeout, disconnect.signal]) : timeout;

      const upstream = await fetch(url, {
        method,
        redirect: 'error',
        headers,
        body: bodyStr,
        signal,
      });

      if (!upstream.ok) {
        await upstream.body?.cancel().catch(() => undefined);
        if (disconnect?.signal.aborted) return res;
        let error = '运行请求未完成，请稍后重试。';
        if (upstream.status === 403) {
          error = '无权访问该运行任务或权限已变更。';
        } else if (upstream.status === 404) {
          error = action === 'artifact' ? '运行产物不存在或已过期。' : '运行任务不存在。';
        } else if (upstream.status === 409 && action === 'steer') {
          error = '当前任务已结束，无法追加转向指令。';
        } else if (upstream.status === 429 && action === 'steer') {
          error = '待处理补充指令过多，请等待当前步骤消化后再发送。';
        }
        return res.status(upstream.status).json({ error });
      }

      if (action === 'events') {
        res.set('Content-Type', 'text/event-stream; charset=utf-8');
        res.set('Cache-Control', 'no-cache, no-store');
        res.set('X-Accel-Buffering', 'no');
        res.flushHeaders?.();
        if (!upstream.body) {
          res.end();
          return;
        }
        const reader = upstream.body.getReader();
        try {
          while (!disconnect?.signal.aborted) {
            const { value, done } = await reader.read();
            if (done) break;
            if (value && value.byteLength > 0 && !res.destroyed) {
              res.write(Buffer.from(value));
              (res as Response & { flush?: () => void }).flush?.();
            }
          }
        } finally {
          await reader.cancel().catch(() => undefined);
          if (!res.writableEnded) {
            res.end();
          }
        }
        return;
      }

      if (action === 'artifact') {
        const ct = upstream.headers.get('content-type') || 'application/octet-stream';
        const cd = upstream.headers.get('content-disposition');
        res.set('Content-Type', ct);
        res.set('X-Content-Type-Options', 'nosniff');
        res.set('Cache-Control', 'private, no-store');
        if (cd) {
          res.set('Content-Disposition', cd);
        }
        const buf = Buffer.from(await upstream.arrayBuffer());
        return res.status(200).send(buf);
      }

      const data = await upstream.json();
      return res.json(data);
    } catch (error) {
      if (disconnect?.signal.aborted) return res;
      if (res.headersSent) {
        if (!res.writableEnded) res.end();
        return;
      }
      return res.sendStatus(error instanceof EnterpriseAccessError ? error.status : 503);
    } finally {
      if (isStream) res.off('close', abort);
    }
  };
}
