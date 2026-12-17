const crypto = require('node:crypto');
const { redis } = require('../utils/redis');
const { logger } = require('../utils/logger');
const { TooManyRequests } = require('../utils/errors');
const { ACCESS_COOKIE } = require('../utils/cookies');
const { verifyAccessToken } = require('../utils/tokens');
const platformSettings = require('../services/platformSettings.service');

/**
 * Fixed-window rate limit stored in Redis.
 *   rateLimit({ name: 'login', limit: 5, windowSec: 900, key: (req) => req.ip })
 * limit may be a function returning the number, read on each request (e.g. from platform settings).
 * The returned middleware also has .reset(req), to clear the counter (e.g. after a good login).
 * If Redis is down, requests are let through and a warning is logged.
 */
function rateLimit({ name, limit, windowSec, key }) {
  const redisKey = (req) => `rl:${name}:${key(req)}`;

  const middleware = async (req, res, next) => {
    const k = redisKey(req);
    let count;
    let ttl;
    try {
      const results = await redis.multi().incr(k).expire(k, windowSec, 'NX').ttl(k).exec();
      count = results[0][1];
      ttl = results[2][1];
    } catch (err) {
      logger.warn({ err, limiter: name }, 'rate limit check failed, allowing request');
      return next();
    }

    const max = typeof limit === 'function' ? await limit() : limit;
    if (count > max) {
      res.set('Retry-After', String(ttl > 0 ? ttl : windowSec));
      return next(new TooManyRequests());
    }
    next();
  };

  middleware.reset = async (req) => {
    try {
      await redis.del(redisKey(req));
    } catch (err) {
      logger.warn({ err, limiter: name }, 'rate limit reset failed');
    }
  };

  return middleware;
}

// The limits platform owners can change (Settings in the platform console); defaults in
// services/platformSettings.service.js. Read from a 30-second cache, never failing a request.
const fromSettings = (key) => async () => (await platformSettings.get('rateLimits'))[key];

// 5 login attempts per 15 minutes for each IP + email pair. Runs after validate, so the email
// is already lower-cased.
const loginLimiter = rateLimit({
  name: 'login',
  limit: fromSettings('login'),
  windowSec: 15 * 60,
  key: (req) => `${req.ip}:${req.body.email}`,
});

const forgotPasswordLimiter = rateLimit({
  name: 'forgot_password',
  limit: fromSettings('forgotPassword'),
  windowSec: 15 * 60,
  key: (req) => `${req.ip}:${req.body?.email || ''}`,
});

const registerLimiter = rateLimit({
  name: 'register',
  limit: fromSettings('register'),
  windowSec: 15 * 60,
  key: (req) => `${req.ip}`,
});

// 20 two-factor code attempts per 15 minutes per IP (each sign-in also allows only 5).
const mfaLimiter = rateLimit({
  name: 'mfa_verify',
  limit: fromSettings('mfa'),
  windowSec: 15 * 60,
  key: (req) => `${req.ip}`,
});

// 300 API requests per minute per user (or per IP before login). The user is read from the
// access token without a database call; a bad token simply counts against the IP.
const apiLimiter = rateLimit({
  name: 'api',
  limit: fromSettings('api'),
  windowSec: 60,
  key: (req) => {
    try {
      const auth = req.get('authorization');
      const token = (auth && auth.startsWith('Bearer ') ? auth.slice(7).trim() : null) || req.cookies?.[ACCESS_COOKIE];
      // API tokens: count per token (by a hash prefix, never the token itself).
      if (token?.startsWith('dp_live_')) {
        return `token:${crypto.createHash('sha256').update(token).digest('hex').slice(0, 24)}`;
      }
      return `user:${verifyAccessToken(token).sub}`;
    } catch {
      return `ip:${req.ip}`;
    }
  },
});

// 30 deploy dispatch requests per minute per user or organization to prevent queue flooding
const deployLimiter = rateLimit({
  name: 'deploy',
  limit: 30,
  windowSec: 60,
  key: (req) => req.user?.organizationId ? `org:${req.user.organizationId}` : (req.user?.id ? `user:${req.user.id}` : `ip:${req.ip}`),
});

module.exports = { rateLimit, mfaLimiter, loginLimiter, registerLimiter, forgotPasswordLimiter, apiLimiter, deployLimiter };
