const { Router } = require('express');
const csrf = require('../middlewares/csrf');
const { apiLimiter } = require('../middlewares/rateLimit');
const healthRoutes = require('./health.routes');
const authRoutes = require('./auth.routes');
const userRoutes = require('./users.routes');
const serverRoutes = require('./servers.routes');
const projectRoutes = require('./projects.routes');
const targetRoutes = require('./targets.routes');
const deploymentRoutes = require('./deployments.routes');
const auditLogRoutes = require('./auditLogs.routes');
const platformRoutes = require('./platform.routes');
const contactRoutes = require('./contact.routes');
const governanceRoutes = require('./governance.routes');
const githubRoutes = require('./github.routes');
const telemetryRoutes = require('./telemetry.routes');
const apiTokenRoutes = require('./apiTokens.routes');
const notificationRoutes = require('./notifications.routes');
const workspaceRoutes = require('./workspace.routes');
const announcementRoutes = require('./announcements.routes');
const billingRoutes = require('./billing.routes');
const supportSessionRoutes = require('./supportSession.routes');
const analyticsRoutes = require('./analytics.routes');

// Everything here is served under /api/v1. Webhooks are mounted separately in index.js.
const router = Router();

router.use('/health', healthRoutes);

// Website visitor analytics: public, sent on every page view, so it has its own per-IP limit
// and an Origin check instead of the CSRF token (visitors have no session).
router.use('/analytics', analyticsRoutes);

// Below this line: 300 requests per minute per user, and every write request needs the
// X-CSRF-Token header (login excepted).
router.use(apiLimiter);
router.use(csrf);

// Public: plans, limits and the Pro price, for the pricing page.
router.get('/pricing', async (_req, res) => {
  res.set('Cache-Control', 'public, max-age=300').json(await require('../services/billing.service').publicPricing());
});
router.use('/auth', authRoutes);
router.use('/users', userRoutes);
router.use('/servers', serverRoutes);
router.use('/projects', projectRoutes);
router.use('/targets', targetRoutes);
router.use('/deployments', deploymentRoutes);
router.use('/audit-logs', auditLogRoutes);
router.use('/platform', platformRoutes);
router.use('/contact', contactRoutes);
router.use('/governance', governanceRoutes);
router.use('/github', githubRoutes);
router.use('/telemetry', telemetryRoutes);
router.use('/api-tokens', apiTokenRoutes);
router.use('/notifications', notificationRoutes);
router.use('/workspace', workspaceRoutes);
router.use('/announcements', announcementRoutes);
router.use('/billing', billingRoutes);
router.use('/support-session', supportSessionRoutes);

module.exports = router;
