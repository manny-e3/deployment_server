// Platform reports: usage per workspace over a period, and revenue from subscriptions.
// Money is in minor units (kobo, cents) and never added across currencies.
const prisma = require('../models/prisma');
const { recordPlatformAction } = require('./audit.service');
const { csvCell } = require('./platformAudit.service');

const DAY_MS = 24 * 60 * 60 * 1000;
const OPEN_SUBSCRIPTION = ['ACTIVE', 'NON_RENEWING', 'PAST_DUE'];

/** The period asked for, default the last 30 days; `to` is exclusive. */
function period({ from, to }) {
  const end = to ? new Date(to) : new Date();
  const start = from ? new Date(from) : new Date(end.getTime() - 30 * DAY_MS);
  return { start, end };
}

const countBy = (rows) => new Map(rows.map((r) => [r.organizationId, r._count._all]));

/** One row per workspace: what it has now, and what it did and paid in the period. */
async function usage(query) {
  const { start, end } = period(query);
  const [orgs, members, projects, servers, deployRows, payments] = await Promise.all([
    prisma.organization.findMany({
      select: {
        id: true,
        name: true,
        plan: true,
        isActive: true,
        createdAt: true,
        subscription: { select: { status: true, amount: true, currency: true, interval: true } },
      },
    }),
    prisma.user.groupBy({ by: ['organizationId'], where: { organizationId: { not: null }, isActive: true }, _count: { _all: true } }),
    prisma.project.groupBy({ by: ['organizationId'], where: { organizationId: { not: null } }, _count: { _all: true } }),
    prisma.server.groupBy({ by: ['organizationId'], where: { organizationId: { not: null } }, _count: { _all: true } }),
    prisma.$queryRaw`
      SELECT p.organizationId AS organizationId,
             COUNT(*) AS deploys,
             SUM(CASE WHEN d.status = 'SUCCESS' THEN 1 ELSE 0 END) AS succeeded,
             SUM(CASE WHEN d.status = 'FAILED' THEN 1 ELSE 0 END) AS failed
      FROM Deployment d
      JOIN Target t ON t.id = d.targetId
      JOIN Project p ON p.id = t.projectId
      WHERE d.queuedAt >= ${start} AND d.queuedAt < ${end} AND p.organizationId IS NOT NULL
      GROUP BY p.organizationId`,
    prisma.payment.groupBy({
      by: ['organizationId', 'currency'],
      where: { status: 'SUCCESS', paidAt: { gte: start, lt: end } },
      _sum: { amount: true },
    }),
  ]);
  const m = countBy(members);
  const pr = countBy(projects);
  const sv = countBy(servers);
  const dep = new Map(deployRows.map((r) => [r.organizationId, r]));
  const paid = new Map();
  for (const p of payments) {
    if (!paid.has(p.organizationId)) paid.set(p.organizationId, []);
    paid.get(p.organizationId).push({ currency: p.currency, amount: p._sum.amount ?? 0 });
  }

  const rows = orgs.map((o) => {
    const d = dep.get(o.id);
    const deploys = Number(d?.deploys ?? 0);
    const failed = Number(d?.failed ?? 0);
    return {
      organization: { id: o.id, name: o.name },
      plan: o.plan,
      isActive: o.isActive,
      createdAt: o.createdAt,
      subscription: o.subscription,
      members: m.get(o.id) ?? 0,
      projects: pr.get(o.id) ?? 0,
      servers: sv.get(o.id) ?? 0,
      deploys,
      deploysFailed: failed,
      successRate: deploys ? Math.round((Number(d?.succeeded ?? 0) / deploys) * 100) : null,
      revenue: paid.get(o.id) ?? [],
    };
  });
  rows.sort((a, b) => b.deploys - a.deploys || a.organization.name.localeCompare(b.organization.name));

  const totals = rows.reduce(
    (t, r) => ({
      workspaces: t.workspaces + 1,
      members: t.members + r.members,
      projects: t.projects + r.projects,
      servers: t.servers + r.servers,
      deploys: t.deploys + r.deploys,
      deploysFailed: t.deploysFailed + r.deploysFailed,
    }),
    { workspaces: 0, members: 0, projects: 0, servers: 0, deploys: 0, deploysFailed: 0 },
  );
  return { from: start, to: end, rows, totals };
}

const money = (list) => list.map((r) => `${r.currency} ${(r.amount / 100).toFixed(2)}`).join('; ');

async function usageCsv(query, actor, ip) {
  const report = await usage(query);
  const header = ['Workspace', 'Plan', 'Status', 'Subscription', 'Members', 'Projects', 'Servers', 'Deploys', 'Failed', 'Success %', 'Revenue'];
  const lines = [header.map(csvCell).join(',')];
  for (const r of report.rows) {
    lines.push(
      [
        r.organization.name,
        r.plan,
        r.isActive ? 'active' : 'suspended',
        r.subscription?.status ?? '',
        r.members,
        r.projects,
        r.servers,
        r.deploys,
        r.deploysFailed,
        r.successRate ?? '',
        money(r.revenue),
      ]
        .map(csvCell)
        .join(','),
    );
  }
  await recordPlatformAction(actor, ip, {
    action: 'platform.usage_report_exported',
    entity: 'report',
    entityId: 'usage',
    details: { from: report.from, to: report.to, rows: report.rows.length },
  });
  return { csv: `${lines.join('\r\n')}\r\n`, rows: report.rows.length };
}

// Monthly value of a subscription, for MRR.
const MONTHLY_FACTOR = { daily: 30, weekly: 52 / 12, monthly: 1, quarterly: 1 / 3, biannually: 1 / 6, annually: 1 / 12 };

/** MRR and subscriber counts now, payments per month for the last 12 months, recent churn. */
async function revenue(now = new Date()) {
  const firstMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 11, 1));
  const [subs, monthly, churned30d] = await Promise.all([
    prisma.subscription.findMany({ select: { status: true, amount: true, currency: true, interval: true } }),
    prisma.$queryRaw`
      SELECT DATE_FORMAT(paidAt, '%Y-%m') AS month, currency, SUM(amount) AS amount, COUNT(*) AS payments
      FROM Payment
      WHERE status = 'SUCCESS' AND paidAt >= ${firstMonth}
      GROUP BY month, currency
      ORDER BY month`,
    prisma.subscription.count({ where: { status: 'CANCELLED', cancelledAt: { gte: new Date(now.getTime() - 30 * DAY_MS) } } }),
  ]);

  const mrr = {};
  const byStatus = { ACTIVE: 0, NON_RENEWING: 0, PAST_DUE: 0, CANCELLED: 0 };
  for (const s of subs) {
    byStatus[s.status] += 1;
    // Non-renewing ones still count until they end; past-due ones don't.
    if (s.status === 'ACTIVE' || s.status === 'NON_RENEWING') {
      mrr[s.currency] = (mrr[s.currency] ?? 0) + Math.round(s.amount * (MONTHLY_FACTOR[s.interval] ?? 1));
    }
  }

  // Every month in the window, with zeros, for each currency seen.
  const currencies = [...new Set([...Object.keys(mrr), ...monthly.map((r) => r.currency)])];
  const months = [];
  for (let i = 0; i < 12; i += 1) {
    const d = new Date(Date.UTC(firstMonth.getUTCFullYear(), firstMonth.getUTCMonth() + i, 1));
    months.push(d.toISOString().slice(0, 7));
  }
  const perMonth = Object.fromEntries(
    currencies.map((c) => [
      c,
      months.map((month) => {
        const row = monthly.find((r) => r.month === month && r.currency === c);
        return { month, amount: Number(row?.amount ?? 0), payments: Number(row?.payments ?? 0) };
      }),
    ]),
  );

  return {
    mrr: Object.entries(mrr).map(([currency, amount]) => ({ currency, amount })),
    subscribers: byStatus,
    paying: byStatus.ACTIVE + byStatus.NON_RENEWING + byStatus.PAST_DUE,
    churned30d,
    currencies,
    perMonth,
    openStatuses: OPEN_SUBSCRIPTION,
  };
}

module.exports = { usage, usageCsv, revenue };
