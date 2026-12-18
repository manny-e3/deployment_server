const { Router } = require('express');
const authenticate = require('../middlewares/authenticate');
const validate = require('../middlewares/validate');
const { platformAccess, requirePlatformRole } = require('../middlewares/requirePlatformRole');
const c = require('../controllers/platform.controller');
const comms = require('../controllers/platformComms.controller');
const commercial = require('../controllers/platformCommercial.controller');
const { idParams } = require('../utils/schemas');
const s = require('../utils/platformSchemas');
const { rateLimit } = require('../middlewares/rateLimit');

const router = Router();

// Every platform route: a signed-in person with a platform role and two-factor sign-in.
router.use(authenticate, platformAccess);

const READONLY = requirePlatformRole('READONLY');
const SUPPORT = requirePlatformRole('SUPPORT');
const OWNER = requirePlatformRole('OWNER');
const byId = validate({ params: idParams });
const withReason = validate({ params: idParams, body: s.reasonBody });

router.get('/overview', READONLY, c.overview);

// Workspaces
router.get('/organizations', READONLY, validate({ query: s.listOrganizationsQuery }), c.listOrganizations);
router.post('/organizations', OWNER, validate({ body: s.createOrganizationBody }), c.createOrganization);
router.get('/organizations/:id', READONLY, byId, commercial.getOrganization);
router.patch('/organizations/:id/status', OWNER, validate({ params: idParams, body: s.setStatusBody }), c.setOrganizationStatus);
router.patch('/organizations/:id/plan', OWNER, validate({ params: idParams, body: s.setPlanBody }), c.setOrganizationPlan);
router.post('/organizations/:id/notes', SUPPORT, validate({ params: idParams, body: s.createNoteBody }), c.addOrganizationNote);

// People
router.get('/users', READONLY, validate({ query: s.listUsersQuery }), c.listUsers);
router.get('/users/:id', READONLY, byId, c.getUser);
router.patch('/users/:id/status', OWNER, validate({ params: idParams, body: s.setStatusBody }), c.setUserStatus);
router.patch('/users/:id/platform-role', OWNER, validate({ params: idParams, body: s.setPlatformRoleBody }), c.setPlatformRole);
router.post('/users/:id/force-logout', SUPPORT, withReason, c.forceLogout);
router.post('/users/:id/password-reset', SUPPORT, withReason, c.sendPasswordReset);
router.post('/users/:id/resend-verification', SUPPORT, withReason, c.resendVerification);
router.post('/users/:id/revoke-tokens', SUPPORT, withReason, c.revokeApiTokens);
router.post('/users/:id/mfa-reset', OWNER, withReason, c.resetMfa);

// Deployments, health, backups
router.get('/deployments', READONLY, validate({ query: s.listDeploymentsQuery }), c.listDeployments);
router.get('/system-health', READONLY, c.getSystemHealth);
router.get('/backups', OWNER, c.listBackups);
router.post('/backup', OWNER, validate({ body: s.reasonBody }), c.triggerBackup);
router.post('/backups/verify', OWNER, validate({ body: s.verifyBackupBody }), c.verifyBackup);

// Operations: queue, workers, stuck deploys and locks
router.get('/operations', READONLY, c.operations);
router.post('/deployments/:id/cancel', OWNER, validate({ params: idParams, body: s.cancelDeploymentBody }), c.cancelDeployment);
router.post('/targets/:id/release-lock', OWNER, withReason, c.releaseTargetLock);

// Growth: onboarding funnel, stuck workspaces, pending invitations
router.get('/funnel', READONLY, validate({ query: s.funnelQuery }), c.funnel);

// Audit explorer
router.get('/audit-logs', READONLY, validate({ query: s.auditLogsQuery }), c.listAuditLogs);
router.get('/audit-logs/export', SUPPORT, validate({ query: s.auditFilters }), c.exportAuditLogs);

// Communications: in-app announcements and email broadcasts to workspace admins
router.get('/announcements', READONLY, validate({ query: s.listAnnouncementsQuery }), comms.listAnnouncements);
router.post('/announcements', OWNER, validate({ body: s.createAnnouncementBody }), comms.createAnnouncement);
router.patch('/announcements/:id', OWNER, validate({ params: idParams, body: s.updateAnnouncementBody }), comms.updateAnnouncement);
router.post('/announcements/:id/archive', OWNER, withReason, comms.archiveAnnouncement);
router.get('/broadcasts', READONLY, validate({ query: s.pageQuery }), comms.listBroadcasts);
router.post('/broadcasts/preview', OWNER, validate({ body: s.broadcastAudienceBody }), comms.previewBroadcast);
router.post('/broadcasts', OWNER, validate({ body: s.createBroadcastBody }), comms.createBroadcast);
router.get('/broadcasts/:id', READONLY, byId, comms.getBroadcast);

// Support inbox (contact-form messages)
router.get('/support', READONLY, validate({ query: s.listSupportQuery }), comms.listSupport);
router.get('/support/:id', READONLY, byId, comms.getSupport);
router.patch('/support/:id', SUPPORT, validate({ params: idParams, body: s.updateSupportBody }), comms.updateSupport);
router.post('/support/:id/notes', SUPPORT, validate({ params: idParams, body: s.createNoteBody }), comms.addSupportNote);
router.post('/support/:id/reply', SUPPORT, validate({ params: idParams, body: s.supportReplyBody }), comms.replySupport);

// Feature flags (platform value, per-workspace overrides) and platform settings
router.get('/feature-flags', READONLY, comms.listFlags);
router.put('/feature-flags/:key', OWNER, validate({ params: s.flagKeyParams, body: s.setFlagBody }), comms.setFlag);
router.put(
  '/feature-flags/:key/organizations/:id',
  OWNER,
  validate({ params: s.flagOverrideParams, body: s.setFlagOverrideBody }),
  comms.setFlagOverride,
);
router.get('/settings', READONLY, comms.listSettings);
router.put('/settings/:key', OWNER, validate({ params: s.settingKeyParams, body: s.setSettingBody }), comms.setSetting);

// Reports: usage per workspace, revenue from subscriptions
router.get('/reports/usage', READONLY, validate({ query: s.reportQuery }), commercial.usageReport);
router.get('/reports/usage/export', SUPPORT, validate({ query: s.reportQuery }), commercial.exportUsageReport);
router.get('/reports/revenue', READONLY, commercial.revenueReport);

// Website analytics: visits to the public site. IP addresses only for support staff and owners.
router.get('/website/report', READONLY, validate({ query: s.websiteReportQuery }), commercial.websiteReport);
router.get('/website/visits', READONLY, validate({ query: s.websiteVisitsQuery }), commercial.websiteVisits);
router.get('/website/visits/export', SUPPORT, validate({ query: s.websiteReportQuery }), commercial.exportWebsiteVisits);
router.get('/website/visits/:id', READONLY, validate({ params: s.websiteVisitParams }), commercial.websiteVisit);

// Billing across workspaces: subscriptions, payments, what needs attention
router.get('/billing/overview', READONLY, commercial.billingOverview);
router.get('/billing/subscriptions', READONLY, validate({ query: s.listSubscriptionsQuery }), commercial.listSubscriptions);
router.get('/billing/payments', READONLY, validate({ query: s.listPaymentsQuery }), commercial.listPayments);

// Payments: the Paystack key (stored encrypted, never shown), the Pro plan and its price
const paymentLimit = rateLimit({ name: 'platform-payments', limit: 20, windowSec: 60, key: (req) => req.user.id });
router.get('/payments', READONLY, commercial.paymentStatus);
router.get('/payments/pricing', READONLY, commercial.paymentPricing);
router.put('/payments/key', OWNER, paymentLimit, validate({ body: s.paystackSecretKeyBody }), commercial.savePaymentKey);
router.delete('/payments/key', OWNER, validate({ body: s.reasonBody }), commercial.removePaymentKey);
router.put('/payments/pro-plan', OWNER, paymentLimit, validate({ body: s.chooseProPlanBody }), commercial.chooseProPlan);
router.post('/payments/pro-plan', OWNER, paymentLimit, validate({ body: s.createProPlanBody }), commercial.createProPlan);
router.patch('/payments/pro-plan', OWNER, paymentLimit, validate({ body: s.updateProPriceBody }), commercial.updateProPrice);

// Plans: what each allows, and the trial length
router.get('/plans', READONLY, commercial.getPlanCatalog);
router.put('/plans', OWNER, validate({ body: s.setPlanCatalogBody }), commercial.setPlanCatalog);
router.delete('/plans', OWNER, validate({ body: s.reasonBody }), commercial.resetPlanCatalog);

// Read-only support access ("view as workspace"); the workspace's admins are emailed
router.post(
  '/organizations/:id/support-sessions',
  SUPPORT,
  validate({ params: idParams, body: s.startSupportSessionBody }),
  commercial.startSupportSession,
);
router.get('/support-sessions', READONLY, validate({ query: s.listSupportSessionsQuery }), commercial.listSupportSessions);
router.post('/support-sessions/:id/end', SUPPORT, byId, commercial.endSupportSession);

module.exports = router;
