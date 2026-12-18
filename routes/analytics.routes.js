const { Router } = require('express');
const { z } = require('zod');
const validate = require('../middlewares/validate');
const { rateLimit } = require('../middlewares/rateLimit');
const { isTrustedOrigin } = require('../middlewares/csrf');
const { logger } = require('../utils/logger');
const analytics = require('../services/analytics.service');

const router = Router();

const text = (max) => z.string().max(2000).optional().transform((v) => (v ? v.slice(0, max) : undefined));

const collectBody = z.object({
  // Random visit id the browser keeps for the visit (rotated after 30 minutes idle).
  sid: z.string().regex(/^[A-Za-z0-9_-]{16,40}$/),
  path: z.string().min(1).max(2000),
  title: text(300),
  referrer: text(2000),
  utm: z
    .object({ source: text(100), medium: text(100), campaign: text(191) })
    .optional(),
  lang: text(16),
  screen: text(16),
});

// A person browsing makes a few page views a minute; this stops a script flooding the tables.
const collectLimiter = rateLimit({ name: 'analytics', limit: 120, windowSec: 60, key: (req) => req.ip });

// POST /analytics/collect: one page view of the public website, sent by the site itself.
// Always answers 204 (nothing to tell the page). Requests that don't come from our own pages
// are accepted and dropped, so the endpoint can't be used to fill the report with fake visits
// from another site.
router.post('/collect', collectLimiter, validate({ body: collectBody }), async (req, res) => {
  if (isTrustedOrigin(req)) {
    try {
      await analytics.collect(req.body, { ip: req.ip, userAgent: req.get('user-agent') || '', origin: req.get('origin') });
    } catch (err) {
      logger.warn({ err }, 'analytics collect failed');
    }
  }
  res.status(204).end();
});

module.exports = router;
