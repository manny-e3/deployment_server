// Platform console: usage and revenue reports, billing details, read-only support sessions.
const platform = require('../services/platform.service');
const billing = require('../services/billing.service');
const reports = require('../services/platformReports.service');
const website = require('../services/websiteAnalytics.service');
const supportAccess = require('../services/supportAccess.service');
const platformBilling = require('../services/platformBilling.service');
const payments = require('../services/paymentSettings.service');
const planCatalog = require('../services/planCatalog.service');

module.exports = {
  // Paystack connection and the Pro price (owners change; the key is never shown)
  paymentStatus: async (_req, res) => res.json(await payments.status()),
  paymentPricing: async (_req, res) => res.json(await payments.pricing()),
  savePaymentKey: async (req, res) => res.json(await payments.saveKey(req.body, req.user, req.ip)),
  removePaymentKey: async (req, res) => res.json(await payments.removeKey(req.body, req.user, req.ip)),
  chooseProPlan: async (req, res) => res.json(await payments.choosePlan(req.body, req.user, req.ip)),
  createProPlan: async (req, res) => res.status(201).json(await payments.createPlan(req.body, req.user, req.ip)),
  updateProPrice: async (req, res) => res.json(await payments.updatePrice(req.body, req.user, req.ip)),

  // What each plan allows, and the trial length
  getPlanCatalog: async (_req, res) => res.json(await planCatalog.describe()),
  setPlanCatalog: async (req, res) => res.json(await planCatalog.set(req.body, req.user, req.ip)),
  resetPlanCatalog: async (req, res) => res.json(await planCatalog.reset(req.body, req.user, req.ip)),

  // Workspace detail with its subscription, payments and recent support sessions.
  getOrganization: async (req, res) => {
    const [detail, billingInfo, sessions] = await Promise.all([
      platform.getOrganization(req.params.id),
      billing.forOrganization(req.params.id),
      supportAccess.list({ organizationId: req.params.id, page: 1, pageSize: 5 }),
    ]);
    res.json({ ...detail, billing: billingInfo, supportSessions: sessions.items });
  },

  usageReport: async (req, res) => res.json(await reports.usage(req.query)),
  exportUsageReport: async (req, res) => {
    const { csv, rows } = await reports.usageCsv(req.query, req.user, req.ip);
    const stamp = new Date().toISOString().slice(0, 10);
    res
      .set('Content-Type', 'text/csv; charset=utf-8')
      .set('Content-Disposition', `attachment; filename="usage-report-${stamp}.csv"`)
      .set('X-Export-Rows', String(rows))
      .send(csv);
  },
  revenueReport: async (_req, res) => res.json(await reports.revenue()),

  websiteReport: async (req, res) => res.json(await website.report(req.query)),
  websiteVisits: async (req, res) => {
    const { items, ...rest } = await website.visits(req.query, req.user);
    res.json({ visits: items, ...rest });
  },
  websiteVisit: async (req, res) => res.json({ visit: await website.visit(req.params.id, req.user) }),
  exportWebsiteVisits: async (req, res) => {
    const { csv, rows } = await website.visitsCsv(req.query, req.user, req.ip);
    const stamp = new Date().toISOString().slice(0, 10);
    res
      .set('Content-Type', 'text/csv; charset=utf-8')
      .set('Content-Disposition', `attachment; filename="website-visits-${stamp}.csv"`)
      .set('X-Export-Rows', String(rows))
      .send(csv);
  },

  startSupportSession: async (req, res) =>
    res.status(201).json(await supportAccess.start(req.params.id, req.body, req.user, req.ip)),
  listSupportSessions: async (req, res) => {
    const { items, ...rest } = await supportAccess.list(req.query);
    res.json({ sessions: items, ...rest });
  },
  billingOverview: async (_req, res) => res.json(await platformBilling.overview()),
  listSubscriptions: async (req, res) => {
    const { items, ...rest } = await platformBilling.subscriptions(req.query);
    res.json({ subscriptions: items, ...rest });
  },
  listPayments: async (req, res) => {
    const { items, ...rest } = await platformBilling.payments(req.query);
    res.json({ payments: items, ...rest });
  },

  endSupportSession: async (req, res) => res.json({ session: await supportAccess.end(req.params.id, req.user, req.ip) }),
};
