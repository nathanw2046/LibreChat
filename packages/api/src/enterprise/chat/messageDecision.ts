import { z } from 'zod';
import { isDeepStrictEqual } from 'node:util';
import { attachmentHeader, removalReceipt } from 'librechat-data-provider';
import type { AttachmentLocations } from './attachmentLocations';
import type { OpenIDRequest } from '../../auth/openid/types';
import type { EmployeeSessions } from '../employeeSession';
import { EMPLOYEE_TURN_TIMEOUT } from '../employeeSession';
import { millis, PortalError } from './contract';

const path = '/api/v1/integrations/librechat/chat/delete';
const uuid = attachmentHeader.shape.operation_id;
const head = { current_generation_id: uuid, current_generation_created_at: millis };
const target = {
  operation_id: uuid,
  conversation_id: uuid,
  generation_id: uuid,
  generation_created_at: millis,
  message_id: uuid,
  revision: z.number().int().positive().max(0x7fffffff),
};
const reference = z.object({ ...head, ...target }).strict();
const command = z
  .object({ ...target, action: z.literal('delete_message'), confirmed: z.literal(true) })
  .strict();
const name = z
  .string()
  .min(1)
  .refine((value) => value.trim() === value && !/\p{Cc}/u.test(value));
const owner = z
  .object({
    site: name,
    applicationId: name,
    appUserId: name,
    tenantId: name.or(z.literal('')),
    openidSubject: name,
    openidIssuer: name,
    familyId: name,
    lifecycleRevision: millis.positive(),
  })
  .strict();
const confirmation = z.object({ ...head, owner, body: z.string().min(1).max(2048) }).strict();

type Host = Pick<AttachmentLocations, 'site' | 'family' | 'getConfig'> & {
  sessions: Pick<EmployeeSessions, 'open'>;
  employeeAppContext: () => { token: string } | null;
  readConfirmation: (
    identity: Readonly<z.infer<typeof owner>>,
    operationId: string,
  ) => Promise<z.infer<typeof confirmation> | null>;
  // Dedicated in-process adapter only. The ordinary HTTP endpoint deletes a conversation.
  submitMessage: (request: {
    method: 'POST';
    path: typeof path;
    headers: {
      'Content-Type': 'application/json';
      Authorization: string;
      'X-MT-Employee-Receipt': string;
    };
    body: string;
    signal: AbortSignal;
  }) => Promise<unknown>;
};

function allow(ok: boolean): asserts ok {
  if (!ok) throw new PortalError(403, 'CHAT_ACCESS_DENIED');
}

async function principal(host: Host, req: OpenIDRequest) {
  const [config, login] = await Promise.all([
    host.getConfig(),
    host.family.assertRequestCurrent({ req, user: req.user }),
  ]);
  allow(config?.enabled === true && !!login && login.appUserId === req.user?.id);
  return owner.parse({
    site: host.site,
    applicationId: config.applicationId?.trim(),
    appUserId: login.appUserId,
    tenantId: login.tenantId ?? '',
    openidSubject: login.openidSubject,
    openidIssuer: login.openidIssuer,
    familyId: login.familyId,
    lifecycleRevision: login.lifecycleRevision,
  });
}

function originalBody(body: string, expected: z.infer<typeof reference>) {
  // Validated keys and values are flat and colon-free. Count duplicate keys and
  // reject decimal/exponent spellings before JSON.parse can round them to integers.
  allow(Buffer.byteLength(body) <= 2048);
  const fields = body.split(':').slice(1);
  allow(fields.length === 8 && fields.every((part) => /^\s*(?:"|true\b|[0-9]+\s*[,}])/.test(part)));
  const parsed = command.parse(JSON.parse(body));
  const { current_generation_id, current_generation_created_at, ...position } = expected;
  allow(
    current_generation_id !== position.generation_id ||
      current_generation_created_at === position.generation_created_at,
  );
  allow(isDeepStrictEqual(parsed, { ...position, action: 'delete_message', confirmed: true }));
}

/** Internal only. The caller supplies an original server reference and the live disconnect signal.
 * Neither the reference nor an online receipt proves an action. Never read browser intent here. */
export function createMessageDecision(host?: Host) {
  if (
    !host?.site?.trim() ||
    !host.sessions?.open ||
    !host.family?.assertRequestCurrent ||
    !host.getConfig ||
    typeof host.employeeAppContext !== 'function' ||
    !host.readConfirmation ||
    !host.submitMessage
  )
    return;

  return async (
    req: OpenIDRequest,
    original: z.infer<typeof reference>,
    disconnect: AbortSignal,
  ) => {
    try {
      const signal = AbortSignal.any([disconnect, AbortSignal.timeout(EMPLOYEE_TURN_TIMEOUT)]);
      signal.throwIfAborted();
      const expected = reference.parse(original);
      const identity = Object.freeze(await principal(host, req));
      const read = async () => {
        signal.throwIfAborted();
        const record = confirmation.parse(
          await host.readConfirmation(identity, expected.operation_id),
        );
        allow(
          isDeepStrictEqual(record.owner, identity) &&
            record.current_generation_id === expected.current_generation_id &&
            record.current_generation_created_at === expected.current_generation_created_at,
        );
        return record.body;
      };
      const body = await read();
      originalBody(body, expected);
      const current = async () => {
        allow((await read()) === body && isDeepStrictEqual(await principal(host, req), identity));
        signal.throwIfAborted();
      };
      const token = host.employeeAppContext()?.token;
      allow(!!token);
      const connection = await host.sessions.open(req, path, token, body, signal);
      try {
        await current();
        const result = await host.submitMessage({
          method: 'POST',
          path,
          headers: {
            'Content-Type': 'application/json',
            Authorization: 'Bearer ' + token,
            'X-MT-Employee-Receipt': connection.receipt,
          },
          body,
          signal,
        });
        const receipt = removalReceipt.parse(result);
        await current();
        allow((await connection.mayDeliver()) === true);
        signal.throwIfAborted();
        return receipt;
      } finally {
        connection.close();
      }
    } catch (error) {
      if (
        error instanceof PortalError &&
        error.status === 403 &&
        error.code === 'CHAT_ACCESS_DENIED'
      ) {
        throw new PortalError(403, 'CHAT_ACCESS_DENIED');
      }
      throw new PortalError(503, 'CHAT_UNAVAILABLE');
    }
  };
}
