import { z } from 'zod';
import type { Request, Response, RequestHandler } from 'express';
import type { AppConfig } from '@librechat/data-schemas';
import type { RateLimitInfo } from 'express-rate-limit';
import type { AttachmentLocations } from './attachmentLocations';
import type { EmployeeSessions } from '../employeeSession';
import type { AuthorizeKnowledge } from './knowledge';
import type { ProjectionStore } from './store';
import type { Generation } from './contract';
import {
  active,
  cancelled,
  checkSnapshot,
  isControlled,
  knowledgeScope,
  command,
  endpoint,
  generation,
  id,
  millis,
  PortalError,
  requireValid,
  status,
} from './contract';
import {
  authorizeConversation,
  confirmControlled,
  serveHistory,
  projectFirst,
  verifyPredecessor,
} from './history';
import { getPreinspectedPrivateText } from '../../protection/private/submission';
import { OpenIDFamilyError } from '../../auth/openid/familyErrors';
import { personalProject, chatUpload } from './projects';
import { projection, resumeState } from './projection';
import { EnterpriseAccessError } from '../access';
import { transport } from './transport';
import { subscribe } from './stream';

type Host = {
  sources?: boolean;
  db: ProjectionStore;
  authorizeKnowledge?: AuthorizeKnowledge;
  sessions?: EmployeeSessions;
  attachmentLocations?: AttachmentLocations;
  protocol: (req: Request) => number;
  send: typeof fetch;
};
type ChatRequest = Request & {
  user?: { id?: string };
  config?: AppConfig;
  rateLimit?: RateLimitInfo;
  chatUploadMinute?: RateLimitInfo;
  _isAgentTrigger?: boolean;
};

type Operation =
  | 'start'
  | 'status'
  | 'stream'
  | 'abort'
  | 'active'
  | 'history'
  | 'conversations'
  | 'projects'
  | 'upload';
const abort = z.object({
  streamId: id.nullish(),
  conversationId: id.or(z.literal('new')).nullish(),
  abortKey: z.string().max(512).nullish(),
  generationCreatedAt: millis,
});
const streamEpoch = z
  .string()
  .regex(/^(?:0|[1-9]\d{0,15})$/)
  .transform(Number)
  .pipe(millis);

function identity(view: Generation) {
  return {
    conversationId: view.conversation_id,
    streamId: view.conversation_id,
    generationCreatedAt: view.generation_created_at,
  };
}

function fail(res: Response, error: unknown) {
  if (res.destroyed || res.writableEnded) return;
  if (res.headersSent) {
    res.destroy();
    return;
  }
  if (error instanceof OpenIDFamilyError || error instanceof EnterpriseAccessError) {
    res.status(403).json({ code: 'CHAT_ACCESS_DENIED', generationProtocolVersion: 2 });
    return;
  }
  const fault = error instanceof PortalError ? error : new PortalError(503, 'CHAT_UNAVAILABLE');
  res.status(fault.status).json({ code: fault.code, generationProtocolVersion: 2 });
}

function charged(counter: RateLimitInfo | undefined, id: string) {
  return (
    counter?.key === id &&
    Number.isSafeInteger(counter.used) &&
    counter.used > 0 &&
    Number.isSafeInteger(counter.limit) &&
    counter.used <= counter.limit
  );
}

/** The common upload middleware has already charged both counters. Reject a missing
 * receipt, another user's receipt or a configuration change during the request. */
function limitChatUploads(upload: RequestHandler): RequestHandler {
  return (req: ChatRequest, res, next) => {
    res.set('Cache-Control', 'no-store');
    const id = req.user?.id;
    if (!id || req._isAgentTrigger) return fail(res, new PortalError(403, 'CHAT_ACCESS_DENIED'));
    const policy = req.config?.config?.rateLimits?.fileUploads;
    const max = policy?.userMax;
    if (
      policy?.userWindowInMinutes !== 1 ||
      max == null ||
      !Number.isSafeInteger(max) ||
      max < 1 ||
      max > 600 ||
      !charged(req.rateLimit, id) ||
      req.chatUploadMinute?.limit !== max ||
      !charged(req.chatUploadMinute, id)
    )
      return fail(res, undefined);
    return upload(req, res, next);
  };
}

/** Runs on the existing authenticated LC routes. In harness mode no rejected
 * request can continue to a GenerationJobManager or LangGraph handler. */
export function createWebChat(
  host: Host,
): Record<
  Operation | 'controls' | 'unavailable' | 'uploadLimited' | 'uploadUnavailable',
  RequestHandler
> {
  const handle =
    (operation: Operation): RequestHandler =>
    async (req: ChatRequest, res, next) => {
      res.set('Cache-Control', 'no-store');
      res.set('X-LibreChat-Generation-Protocol', '2');
      const api = transport(req, res, host.sessions, host.send, host.authorizeKnowledge);
      const json = (body: object) => res.json({ ...body, generationProtocolVersion: 2 });
      try {
        if (!req.user?.id || req._isAgentTrigger) throw new PortalError(403, 'CHAT_ACCESS_DENIED');
        if (operation === 'projects' || operation === 'upload') {
          const mode = req.config?.interfaceConfig?.retentionMode;
          if (!req.config || (mode && mode !== 'temporary'))
            throw new PortalError(
              403,
              operation === 'upload' ? 'CHAT_ACCESS_DENIED' : 'PROJECT_UNAVAILABLE',
            );
          if (operation === 'upload') {
            const locations = host.attachmentLocations;
            if (locations && !host.sessions) throw new PortalError(503, 'CHAT_UNAVAILABLE');
            await chatUpload(req, res, api, locations);
          } else await personalProject(req, res, api);
          return;
        }
        if (
          !['active', 'history', 'conversations'].includes(operation) &&
          host.protocol(req) !== 2
        ) {
          throw new PortalError(400, 'GENERATION_PROTOCOL_REQUIRED');
        }
        const store = projection(host.db, req.user.id);
        if (operation === 'history') {
          await serveHistory(req, res, api, store);
          return;
        }
        if (operation === 'conversations') {
          await authorizeConversation(req, api, store);
          next();
          return;
        }
        const latest = (conversationId: string, persist: boolean, expected?: number | Generation) =>
          api.request(
            'status',
            { conversation_id: conversationId },
            status,
            async (current, check) => {
              if (!('snapshot' in current)) return null;
              requireValid(
                current.conversation_id === conversationId &&
                  current.active === (current.snapshot.status === 'running') &&
                  (current.active
                    ? ['started', 'resumed'].includes(current.state)
                    : current.state === 'settled'),
              );
              checkSnapshot(current.snapshot, current);
              const epoch =
                typeof expected === 'number' ? expected : expected?.generation_created_at;
              if (
                (epoch != null && current.generation_created_at !== epoch) ||
                (typeof expected === 'object' &&
                  (expected.generation_id !== current.generation_id ||
                    current.response_message_id !== expected.response_message_id))
              )
                throw new PortalError(409, 'GENERATION_REPLACED');
              if (typeof expected === 'object') requireValid(!current.active);
              if (persist) await store.persist(current.snapshot, check);
              // A refresh needs the current generation to stop it. Keep both
              // controls bound to the live owner even if search was revoked.
              if (current.snapshot.knowledge_chat) {
                const control = operation === 'status' || operation === 'abort';
                await api.checkKnowledge(
                  check,
                  knowledgeScope(current.snapshot, control ? 'read' : 'delivery'),
                );
              }
              return current;
            },
          );

        if (operation === 'active') {
          await api.request('active', {}, active, async (data) => {
            requireValid(data.active.every((v) => v.state === 'started' || v.state === 'resumed'));
            json({ activeJobIds: data.active.map((v) => v.conversation_id) });
          });
          return;
        }

        if (operation === 'start') {
          const policy = req.config?.interfaceConfig;
          if (
            req.config?.modelSpecs?.enforce ||
            getPreinspectedPrivateText(req) != null ||
            (policy?.retentionMode && policy.retentionMode !== 'temporary')
          ) {
            throw new PortalError(400, 'UNSUPPORTED_CHAT_POLICY');
          }
          const input = command(req.body, host.sources === true);
          const selection = input.targets[0].mcp;
          if (selection.mode !== 'off') {
            const names = selection.servers ?? [];
            if (names.length === 1 && names[0] === 'mt_knowledge') await api.checkKnowledge();
            else await api.checkKnowledge(undefined, { servers: names });
          }
          await verifyPredecessor(api, store, input);
          try {
            await api.request('start', input, generation, async (view, check) => {
              requireValid(
                !input.conversation_id || input.conversation_id === view.conversation_id,
              );
              const conversationId = view.conversation_id;
              if (view.state !== 'replaced') {
                requireValid(view.response_message_id);
                if (!input.conversation_id) await projectFirst(api, store, input, view);
                else {
                  // Mark the conversation before replaying even a settled start.
                  // A downgraded status must never project an attachment turn as text.
                  await store.anchor(conversationId, undefined, {
                    attachment_chat: input.turn.file_ids ? true : undefined,
                  });
                  if (view.state === 'settled')
                    requireValid(await latest(conversationId, true, view));
                }
              }
              await check();
              json({
                ...identity(view),
                status: view.state,
                responseMessageId: view.response_message_id,
                ...(!input.conversation_id &&
                  (view.state === 'started' || view.state === 'resumed') && {
                    bindNewConversationAbort: true,
                  }),
              });
            });
          } catch (error) {
            if (
              !(error instanceof PortalError) ||
              error.code !== 'GENERATION_PREDECESSOR_MISMATCH' ||
              !input.conversation_id
            )
              throw error;
            const current = await latest(input.conversation_id, false);
            if (!current) throw error;
            res.status(409);
            json({
              ...identity(current),
              status: 'predecessor_mismatch',
              predecessorVerified: true,
              active: current.active,
              code: error.code,
            });
          }
          return;
        }

        if (operation === 'status') {
          const parsed = id.safeParse(req.params.conversationId);
          if (!parsed.success) throw new PortalError(400, 'INVALID_GENERATION_IDENTITY');
          const current = await latest(parsed.data, true);
          if (!current || !current.active) {
            json({ active: false });
            return;
          }
          const resume = resumeState(current.snapshot);
          if (isControlled(current.snapshot))
            await confirmControlled(api, current.snapshot, 'read');
          json({
            active: true,
            streamId: parsed.data,
            createdAt: current.generation_created_at,
            status: 'running',
            isTemporary: false,
            aggregatedContent: resume.aggregatedContent,
            resumeState: resume,
          });
          return;
        }

        const stop = operation === 'abort' ? abort.safeParse(req.body) : null;
        if (stop && !stop.success) throw new PortalError(400, 'INVALID_ABORT_TARGET');
        const target = stop?.data;
        const parsed = id.safeParse(
          target?.streamId ?? target?.conversationId ?? req.params.streamId,
        );
        const epoch = target
          ? millis.safeParse(target.generationCreatedAt)
          : streamEpoch.safeParse(req.query.generationCreatedAt);
        if (
          !parsed.success ||
          !epoch.success ||
          (target?.conversationId &&
            target.conversationId !== 'new' &&
            target.conversationId !== parsed.data) ||
          (target?.abortKey && target.abortKey.split(':')[0] !== parsed.data)
        ) {
          throw new PortalError(400, 'INVALID_GENERATION_IDENTITY');
        }
        const current = await latest(parsed.data, operation === 'abort', epoch.data);
        if (!current) throw new PortalError(404, 'CHAT_NOT_FOUND');
        const bound = {
          conversation_id: parsed.data,
          generation_id: current.generation_id,
          generation_created_at: current.generation_created_at,
        };
        if (operation === 'abort') {
          if (!current.active && current.snapshot.status !== 'interrupted') {
            json({ success: false, settled: true, streamId: parsed.data });
            return;
          }
          try {
            await api.request('abort', bound, cancelled, async () => {
              json({ success: true, aborted: parsed.data });
            });
          } catch (error) {
            if (!(error instanceof PortalError) || error.code !== 'GENERATION_SETTLED') throw error;
            requireValid(await latest(parsed.data, true, current));
            json({ success: false, settled: true, streamId: parsed.data });
          }
          return;
        }
        await api.stream(bound, (frames, check, signal) =>
          subscribe(res, current, store, req.query.resume === 'true', frames, check, signal, api),
        );
      } catch (error) {
        fail(res, error);
      } finally {
        api.close();
      }
    };

  const unavailable: RequestHandler = (_req, res) => {
    fail(res, new PortalError(409, 'UNSUPPORTED_CHAT_REQUEST'));
  };
  const controls: RequestHandler = (req, res, next) => {
    if (req.method === 'POST' && req.path === '/' + encodeURIComponent(endpoint)) {
      next();
      return;
    }
    unavailable(req, res, next);
  };
  return {
    projects: handle('projects'),
    uploadLimited: (_req: Request, res: Response) => {
      res.set('Cache-Control', 'no-store');
      fail(res, new PortalError(429, 'CHAT_REQUEST_LIMIT'));
    },
    uploadUnavailable: (_req: Request, res: Response) => {
      res.set('Cache-Control', 'no-store');
      fail(res, undefined);
    },
    upload: limitChatUploads(handle('upload')),
    history: handle('history'),
    conversations: handle('conversations'),
    start: handle('start'),
    status: handle('status'),
    stream: handle('stream'),
    abort: handle('abort'),
    active: handle('active'),
    controls,
    unavailable,
  };
}
