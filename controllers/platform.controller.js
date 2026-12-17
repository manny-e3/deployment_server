const platform = require('../services/platform.service');
const platformAudit = require('../services/platformAudit.service');
const platformOps = require('../services/platformOps.service');
const platformGrowth = require('../services/platformGrowth.service');

const page = (key, { items, ...rest }) => ({ [key]: items, ...rest });

module.exports = {
  overview: async (_req, res) => {
    const [overview, attention] = await Promise.all([platform.getOverview(), platformOps.attention()]);
    res.json({ ...overview, attention });
  },

  listOrganizations: async (req, res) => res.json(page('organizations', await platform.listOrganizations(req.query))),
  getOrganization: async (req, res) => res.json(await platform.getOrganization(req.params.id)),
  createOrganization: async (req, res) =>
    res.status(201).json({ organization: await platform.createOrganization(req.body, req.user, req.ip) }),
  setOrganizationStatus: async (req, res) =>
    res.json({ organization: await platform.setOrganizationStatus(req.params.id, req.body, req.user, req.ip) }),
  setOrganizationPlan: async (req, res) =>
    res.json({ plan: await platform.setOrganizationPlan(req.params.id, req.body, req.user, req.ip) }),
  addOrganizationNote: async (req, res) =>
    res.status(201).json({ note: await platform.addOrganizationNote(req.params.id, req.body, req.user, req.ip) }),

  listUsers: async (req, res) => res.json(page('users', await platform.listUsers(req.query))),
  getUser: async (req, res) => res.json(await platform.getUser(req.params.id)),
  setUserStatus: async (req, res) => res.json({ user: await platform.setUserStatus(req.params.id, req.body, req.user, req.ip) }),
  setPlatformRole: async (req, res) =>
    res.json({ user: await platform.setPlatformRole(req.params.id, req.body, req.user, req.ip) }),
  forceLogout: async (req, res) => res.json(await platform.forceLogout(req.params.id, req.body, req.user, req.ip)),
  sendPasswordReset: async (req, res) => res.json(await platform.sendPasswordReset(req.params.id, req.body, req.user, req.ip)),
  resendVerification: async (req, res) => res.json(await platform.resendVerification(req.params.id, req.body, req.user, req.ip)),
  revokeApiTokens: async (req, res) => res.json(await platform.revokeApiTokens(req.params.id, req.body, req.user, req.ip)),
  resetMfa: async (req, res) => res.json(await platform.resetMfa(req.params.id, req.body, req.user, req.ip)),

  listDeployments: async (req, res) => res.json(page('deployments', await platform.listDeployments(req.query))),
  getSystemHealth: async (_req, res) => {
    const [health, extended] = await Promise.all([platform.getSystemHealthTelemetry(), platformOps.extendedHealth()]);
    res.json({ health: { ...health, checks: { ...health.checks, ...extended } } });
  },
  verifyBackup: async (req, res) => res.json(await platformOps.verifyBackupFile(req.body.filename, req.user, req.ip)),

  operations: async (_req, res) => res.json(await platformOps.operations()),
  cancelDeployment: async (req, res) => res.json(await platformOps.cancelDeployment(req.params.id, req.body, req.user, req.ip)),
  releaseTargetLock: async (req, res) => res.json(await platformOps.releaseTargetLock(req.params.id, req.body, req.user, req.ip)),

  funnel: async (req, res) => {
    const [funnel, invitations] = await Promise.all([platformGrowth.funnel(req.query), platformGrowth.pendingInvitations()]);
    res.json({ ...funnel, invitations });
  },
  listBackups: (_req, res) => res.json({ backups: platform.listAvailableBackups() }),
  triggerBackup: async (req, res) => res.json(await platform.triggerDatabaseBackup(req.body, req.user, req.ip)),

  listAuditLogs: async (req, res) => res.json(page('logs', await platformAudit.list(req.query))),
  exportAuditLogs: async (req, res) => {
    const { csv, rows, truncated } = await platformAudit.exportCsv(req.query, req.user, req.ip);
    const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
    res
      .set('Content-Type', 'text/csv; charset=utf-8')
      .set('Content-Disposition', `attachment; filename="audit-log-${stamp}.csv"`)
      .set('X-Export-Rows', String(rows))
      .set('X-Export-Truncated', String(truncated))
      .send(csv);
  },
};
