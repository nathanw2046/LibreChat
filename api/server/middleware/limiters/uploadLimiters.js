const rateLimit = require('express-rate-limit');
const { ViolationTypes } = require('librechat-data-provider');
const { cacheConfig, limiterCache, removePorts, withUploadMinute } = require('@librechat/api');
const logViolation = require('~/cache/logViolation');

const getEnvironmentVariables = () => {
  const FILE_UPLOAD_IP_MAX = parseInt(process.env.FILE_UPLOAD_IP_MAX) || 100;
  const FILE_UPLOAD_IP_WINDOW = parseInt(process.env.FILE_UPLOAD_IP_WINDOW) || 15;
  const FILE_UPLOAD_USER_MAX = parseInt(process.env.FILE_UPLOAD_USER_MAX) || 50;
  const FILE_UPLOAD_USER_WINDOW = parseInt(process.env.FILE_UPLOAD_USER_WINDOW) || 15;
  const FILE_UPLOAD_VIOLATION_SCORE = process.env.FILE_UPLOAD_VIOLATION_SCORE;

  const fileUploadIpWindowMs = FILE_UPLOAD_IP_WINDOW * 60 * 1000;
  const fileUploadIpMax = FILE_UPLOAD_IP_MAX;

  const fileUploadUserWindowMs = FILE_UPLOAD_USER_WINDOW * 60 * 1000;
  const fileUploadUserMax = FILE_UPLOAD_USER_MAX;

  return {
    fileUploadIpWindowMs,
    fileUploadIpMax,
    fileUploadUserWindowMs,
    fileUploadUserMax,
    fileUploadViolationScore: FILE_UPLOAD_VIOLATION_SCORE,
  };
};

const createFileUploadHandler = (ip, onLimit) => {
  const { fileUploadViolationScore } = getEnvironmentVariables();

  return async (req, res, next, { limit, windowMs }) => {
    const type = ViolationTypes.FILE_UPLOAD_LIMIT;
    const errorMessage = {
      type,
      max: limit,
      limiter: ip ? 'ip' : 'user',
      windowInMinutes: windowMs / 60000,
    };

    // express-rate-limit does not await an async limit handler.
    try {
      await logViolation(req, res, type, errorMessage, fileUploadViolationScore);
    } catch (error) {
      return next(error);
    }
    if (onLimit) {
      return onLimit(req, res);
    }
    res.status(429).json({ message: 'Too many file upload requests. Try again later' });
  };
};

const createFileLimiters = ({ onLimit, onUnavailable } = {}) => {
  const { fileUploadIpWindowMs, fileUploadIpMax, fileUploadUserWindowMs, fileUploadUserMax } =
    getEnvironmentVariables();

  const ipLimiterOptions = {
    windowMs: fileUploadIpWindowMs,
    max: fileUploadIpMax,
    handler: createFileUploadHandler(true, onLimit),
    keyGenerator: removePorts,
    store: limiterCache('file_upload_ip_limiter'),
  };

  const userLimiterOptions = {
    windowMs: fileUploadUserWindowMs,
    max: fileUploadUserMax,
    handler: createFileUploadHandler(false, onLimit),
    keyGenerator: function (req) {
      return req.user?.id;
    },
    store: limiterCache('file_upload_user_limiter'),
  };

  const gate = (options, perUser) => {
    // Do not silently fall back to a fresh in-process window on a Redis site.
    if (cacheConfig.USE_REDIS && !options.store) {
      return onUnavailable ?? ((_req, _res, next) => next(new Error('Upload counter unavailable')));
    }
    const native = rateLimit(options);
    const limiter = perUser ? withUploadMinute(native, options.handler) : native;
    if (!onUnavailable) return limiter;
    return (req, res, next) =>
      limiter(req, res, (error) => (error ? onUnavailable(req, res, next) : next()));
  };
  return {
    fileUploadIpLimiter: gate(ipLimiterOptions, false),
    fileUploadUserLimiter: gate(userLimiterOptions, true),
  };
};

/**
 * Per-user limiter for the `/files/usage` TTL hold. Deliberately separate from
 * the upload limiters: a metadata touch must not consume upload quota, but it
 * still writes to the DB and so cannot go unmetered. Sized well above the
 * enqueue-driven call rate a real client produces.
 */
const createFileUsageLimiter = () => {
  const windowMinutes = parseInt(process.env.FILE_USAGE_USER_WINDOW) || 15;
  const max = parseInt(process.env.FILE_USAGE_USER_MAX) || 120;
  const windowMs = windowMinutes * 60 * 1000;

  return rateLimit({
    windowMs,
    max,
    handler: async (req, res) => {
      const type = ViolationTypes.FILE_UPLOAD_LIMIT;
      await logViolation(
        req,
        res,
        type,
        { type, max, limiter: 'user', windowInMinutes: windowMinutes },
        process.env.FILE_UPLOAD_VIOLATION_SCORE,
      );
      res.status(429).json({ message: 'Too many file usage requests. Try again later' });
    },
    keyGenerator: function (req) {
      return req.user?.id;
    },
    store: limiterCache('file_usage_user_limiter'),
  });
};

module.exports = {
  createFileLimiters,
  createFileUsageLimiter,
};
