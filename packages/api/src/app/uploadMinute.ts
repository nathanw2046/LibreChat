import { rateLimit } from 'express-rate-limit';
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import type { RateLimitInfo } from 'express-rate-limit';
import { limiterCache } from '../cache/cacheFactory';
import { cacheConfig } from '../cache/cacheConfig';
import { publishedUploadLimit } from './runtime';

type UploadRequest = Request & {
  user?: { id?: string };
  chatUploadMinute?: RateLimitInfo;
};
// Reuse the host's native file-limit handler and violation accounting.
type LimitHandler = (
  req: Request,
  res: Response,
  next: NextFunction,
  options: { limit: number; windowMs: number },
) => unknown;

const windowMs = 60_000;

const exceeded = new Error('Upload minute exhausted');
let shared: RequestHandler | undefined;

/** Keep the existing minute key across releases, route factories and policy changes.
 * Never reinterpret a native counter whose window may be longer than one minute. */
function createMinute(): RequestHandler {
  const store = limiterCache('mt_chat_upload_user_minute');
  if (cacheConfig.USE_REDIS && !store)
    return (_req, _res, next) => next(new Error('Upload counter unavailable'));
  return rateLimit({
    store,
    windowMs,
    requestPropertyName: 'chatUploadMinute',
    keyGenerator: (req: UploadRequest) => req.user?.id ?? '',
    limit: () => publishedUploadLimit() ?? 0,
    handler: (_req, _res, next) => next(exceeded),
  });
}

export function withUploadMinute(native: RequestHandler, onLimit: LimitHandler): RequestHandler {
  const minute = (shared ??= createMinute());
  return (req: UploadRequest, res, next) =>
    native(req, res, (err) => {
      if (err) return next(err);
      const max = publishedUploadLimit();
      if (max == null) return next();
      const id = req.user?.id;
      if (!id || !Number.isSafeInteger(max) || max < 1)
        return next(new Error('Upload counter unavailable'));
      return minute(req, res, (error) => {
        const counter = req.chatUploadMinute;
        // A policy can change while Redis is incrementing. A stale result is
        // neither permission to upload nor grounds to score a violation.
        if (
          (error && error !== exceeded) ||
          counter?.key !== id ||
          counter.limit !== max ||
          publishedUploadLimit() !== max ||
          !Number.isSafeInteger(counter.used) ||
          counter.used < 1 ||
          counter.used > max !== (error === exceeded)
        ) {
          return next(new Error('Upload counter unavailable'));
        }
        if (error === exceeded) {
          return Promise.resolve(onLimit(req, res, next, { limit: max, windowMs })).catch(next);
        }
        return next();
      });
    });
}
