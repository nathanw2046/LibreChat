import type { Request, Response } from 'express';
import { enterpriseAccess, EnterpriseAccessError } from './access';

type Operation =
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

/** Proxy only the allowlisted employee operations, in the authenticated request scope. */
export function employeeAppHandler(
  operation: Operation,
): (req: Request, res: Response) => Promise<Response> {
  return async (req: Request, res: Response) => {
    res.set('Cache-Control', 'no-store');
    try {
      const context = await enterpriseAccess.employeeAppContext();
      if (!context) {
        return operation === 'me' ? res.json({ apps: [] }) : res.sendStatus(404);
      }
      const id = req.params.id;
      if (
        ['messages', 'watch', 'read', 'manage', 'schedule-draft', 'schedule-confirm'].includes(
          operation,
        ) &&
        (typeof id !== 'string' || !uuid.test(id))
      ) {
        return res.sendStatus(404);
      }
      const path =
        operation === 'manage'
          ? 'plans/' + id + '/manage'
          : operation === 'read'
            ? 'inbox/' + id + '/read'
            : ['watch', 'messages', 'schedule-draft', 'schedule-confirm'].includes(operation)
              ? 'employees/' + id + '/' + operation
              : operation;
      const url = new URL('/api/v1/lc-apps/' + path, context.origin);
      if (['employees', 'inbox', 'plans'].includes(operation)) {
        for (const param of ['q', 'offset', 'limit']) {
          const value = req.query[param];
          if (typeof value === 'string') url.searchParams.set(param, value);
        }
      }
      if (operation === 'plans' && req.query.employee_id !== undefined) {
        const employee = req.query.employee_id;
        if (typeof employee !== 'string' || !uuid.test(employee)) return res.sendStatus(400);
        url.searchParams.set('employee_id', employee);
      }
      const upstream = await fetch(url, {
        method: req.method,
        redirect: 'error',
        headers: { Authorization: 'Bearer ' + context.token, 'Content-Type': 'application/json' },
        body:
          req.method === 'POST'
            ? operation === 'watch'
              ? JSON.stringify({
                  active: req.body.active,
                  expected_id: req.body.expected_id,
                  revision: req.body.revision,
                })
              : operation === 'schedule-confirm'
                ? JSON.stringify({ token: req.body.token, cancel: req.body.cancel === true })
                : operation === 'manage'
                  ? JSON.stringify({ action: req.body.action, revision: req.body.revision })
                  : operation === 'read'
                    ? '{}'
                    : JSON.stringify({
                        text: req.body.text,
                        request_id: req.body.request_id,
                        ...res.locals?.employeeAttachments,
                      })
            : undefined,
        signal: AbortSignal.timeout(req.method === 'POST' ? 195000 : 15000),
      });
      if (!upstream.ok)
        return res.status(upstream.status).json({
          error:
            upstream.status === 429
              ? '模型额度不足，请降低输出上限或申请额度。'
              : upstream.status === 413
                ? '附件过大，请拆分后重试。'
                : upstream.status === 422 && res.locals?.employeeAttachments?.attachment
                  ? '附件或请求不受此模型支持，请检查文件后重试。'
                  : '应用请求未完成，请检查权限、模型配置或稍后重试。',
        });
      return res.json(await upstream.json());
    } catch (error) {
      return res.sendStatus(error instanceof EnterpriseAccessError ? error.status : 503);
    }
  };
}
