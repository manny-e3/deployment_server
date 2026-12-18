// Website analytics report for the platform console: visits to the public site, where they came
// from (search, social, campaigns, other sites), where visitors are, and the pages they view.
// A "visit" is one browser tab's session on the site (30 minutes idle ends it). Visitors are not
// followed across visits; "unique visitors" counts distinct IP addresses, an estimate.
const { Prisma } = require('@prisma/client');
const prisma = require('../models/prisma');
const { NotFound } = require('../utils/errors');
const { recordPlatformAction } = require('./audit.service');
const { csvCell } = require('./platformAudit.service');

const DAY_MS = 24 * 60 * 60 * 1000;
const ROLE_RANK = { READONLY: 1, SUPPORT: 2, OWNER: 3 };
// IP addresses are personal data: shown to support staff and owners, not to read-only staff.
const canSeeIp = (actor) => (ROLE_RANK[actor?.platformRole] ?? 0) >= ROLE_RANK.SUPPORT;

function period({ from, to } = {}) {
  const end = to ? new Date(to) : new Date();
  const start = from ? new Date(from) : new Date(end.getTime() - 30 * DAY_MS);
  return { start, end };
}

const n = (v) => Number(v ?? 0);

/** Filters shared by the report and the visit list. */
function whereOf(query) {
  const { start, end } = period(query);
  return {
    startedAt: { gte: start, lt: end },
    ...(query.channel && { channel: query.channel }),
    ...(query.source && { source: query.source }),
    ...(query.country && { country: query.country }),
    ...(query.landingPath && { landingPath: query.landingPath }),
  };
}

/** The same filters as whereOf, as SQL on AnalyticsSession aliased s. */
function sqlWhere(query) {
  const { start, end } = period(query);
  const parts = [Prisma.sql`s.startedAt >= ${start}`, Prisma.sql`s.startedAt < ${end}`];
  if (query.channel) parts.push(Prisma.sql`s.channel = ${query.channel}`);
  if (query.source) parts.push(Prisma.sql`s.source = ${query.source}`);
  if (query.country) parts.push(Prisma.sql`s.country = ${query.country}`);
  if (query.landingPath) parts.push(Prisma.sql`s.landingPath = ${query.landingPath}`);
  return Prisma.join(parts, ' AND ');
}

const top = async (by, where, take = 10, extraWhere = {}) => {
  const rows = await prisma.analyticsSession.groupBy({
    by,
    where: { ...where, ...extraWhere },
    _count: { _all: true, signedUpAt: true },
    _sum: { pageViews: true },
    orderBy: { _count: { [by[0]]: 'desc' } },
    take,
  });
  return rows.map((r) => ({ ...Object.fromEntries(by.map((k) => [k, r[k]])), visits: r._count._all, pageViews: n(r._sum.pageViews), signups: r._count.signedUpAt }));
};

/** Everything on the report page, for one period (and optional filters). */
async function report(query = {}) {
  const { start, end } = period(query);
  const where = whereOf(query);
  const sw = sqlWhere(query);
  const pvWhere = { createdAt: { gte: start, lt: end }, session: where };

  const [totals, signups, uniqueIps, bounces, perDay, channels, sources, referrers, campaigns, landing, countries, cities, devices, browsers, systems, pages] =
    await Promise.all([
      prisma.analyticsSession.aggregate({ where, _count: { _all: true }, _sum: { pageViews: true } }),
      prisma.analyticsSession.count({ where: { ...where, signedUpAt: { not: null } } }),
      prisma.$queryRaw`SELECT COUNT(DISTINCT s.ip) AS n FROM AnalyticsSession s WHERE ${sw}`.then((r) => n(r[0]?.n)),
      prisma.analyticsSession.count({ where: { ...where, pageViews: { lte: 1 } } }),
      prisma.$queryRaw`SELECT DATE_FORMAT(s.startedAt, '%Y-%m-%d') AS day, COUNT(*) AS visits, SUM(s.pageViews) AS pageViews
        FROM AnalyticsSession s WHERE ${sw} GROUP BY day`,
      top(['channel'], where, 5),
      top(['channel', 'source'], where, 15, { source: { not: null } }),
      top(['referrerHost'], where, 15, { referrerHost: { not: null } }),
      top(['source', 'medium', 'campaign'], where, 15, { channel: 'CAMPAIGN' }),
      top(['landingPath'], where, 15),
      top(['country'], where, 20),
      top(['country', 'region', 'city'], where, 15, { city: { not: null } }),
      top(['deviceType'], where, 3),
      top(['browser'], where, 8),
      top(['os'], where, 8),
      prisma.analyticsPageView.groupBy({
        by: ['path'],
        where: pvWhere,
        _count: { _all: true },
        orderBy: { _count: { path: 'desc' } },
        take: 20,
      }),
    ]);

  // Visits and page views per day (UTC), every day of the period present.
  const days = new Map();
  const first = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), start.getUTCDate()));
  for (let d = first; d < end; d = new Date(d.getTime() + DAY_MS)) days.set(d.toISOString().slice(0, 10), { visits: 0, pageViews: 0 });
  for (const r of perDay) {
    const day = days.get(r.day);
    if (day) {
      day.visits = n(r.visits);
      day.pageViews = n(r.pageViews);
    }
  }

  // Distinct visits per page (a visit viewing /pricing three times counts once).
  const pagePaths = pages.map((p) => p.path);
  const pageVisits = pagePaths.length
    ? await prisma.$queryRaw`SELECT p.path AS path, COUNT(DISTINCT p.sessionId) AS visits
        FROM AnalyticsPageView p JOIN AnalyticsSession s ON s.id = p.sessionId
        WHERE p.createdAt >= ${start} AND p.createdAt < ${end} AND p.path IN (${Prisma.join(pagePaths)}) AND ${sw}
        GROUP BY p.path`
    : [];
  const visitsPerPath = new Map(pageVisits.map((r) => [r.path, n(r.visits)]));

  const visits = totals._count._all;
  const pageViews = n(totals._sum.pageViews);
  return {
    from: start,
    to: end,
    totals: {
      visits,
      pageViews,
      uniqueVisitors: uniqueIps,
      bounceRate: visits ? Math.round((bounces / visits) * 1000) / 10 : null,
      signups,
      signupRate: visits ? Math.round((signups / visits) * 1000) / 10 : null,
      pagesPerVisit: visits ? Math.round((pageViews / visits) * 10) / 10 : null,
    },
    perDay: [...days].map(([day, v]) => ({ day, ...v })),
    channels,
    sources,
    referrers,
    campaigns,
    landingPages: landing,
    countries,
    cities,
    devices,
    browsers,
    systems,
    pages: pages.map((p) => ({ path: p.path, pageViews: p._count._all, visits: visitsPerPath.get(p.path) ?? 0 })),
  };
}

const visitSelect = (withIp) => ({
  id: true,
  startedAt: true,
  lastSeenAt: true,
  landingPath: true,
  channel: true,
  source: true,
  medium: true,
  campaign: true,
  referrerHost: true,
  referrerPath: true,
  country: true,
  region: true,
  city: true,
  deviceType: true,
  browser: true,
  os: true,
  language: true,
  pageViews: true,
  signedUpAt: true,
  ip: withIp,
});

/** Visits, newest first, with filters. */
async function visits(query, actor) {
  const where = whereOf(query);
  const page = query.page ?? 1;
  const pageSize = query.pageSize ?? 25;
  const [total, items] = await Promise.all([
    prisma.analyticsSession.count({ where }),
    prisma.analyticsSession.findMany({
      where,
      select: visitSelect(canSeeIp(actor)),
      orderBy: { startedAt: 'desc' },
      skip: (page - 1) * pageSize,
      take: pageSize,
    }),
  ]);
  return { items, total, page, pageSize };
}

/** One visit and the pages it viewed, in order. */
async function visit(id, actor) {
  const v = await prisma.analyticsSession.findUnique({
    where: { id },
    select: { ...visitSelect(canSeeIp(actor)), pages: { select: { path: true, title: true, createdAt: true }, orderBy: { createdAt: 'asc' } } },
  });
  if (!v) throw new NotFound('Visit not found');
  return v;
}

const EXPORT_MAX = 50_000;

/** CSV of the visits in the period (support staff and owners; IPs included; audited). */
async function visitsCsv(query, actor, ip) {
  const where = whereOf(query);
  const rows = await prisma.analyticsSession.findMany({ where, select: visitSelect(true), orderBy: { startedAt: 'desc' }, take: EXPORT_MAX });
  const header = ['Started (UTC)', 'Channel', 'Source', 'Medium', 'Campaign', 'Referrer', 'Landing page', 'Pages viewed', 'Signed up', 'Country', 'Region', 'City', 'IP address', 'Device', 'Browser', 'System', 'Language'];
  const lines = [header.map(csvCell).join(',')];
  for (const r of rows) {
    lines.push(
      [
        r.startedAt.toISOString(),
        r.channel,
        r.source ?? '',
        r.medium ?? '',
        r.campaign ?? '',
        r.referrerHost ? `${r.referrerHost}${r.referrerPath ?? ''}` : '',
        r.landingPath,
        r.pageViews,
        r.signedUpAt ? 'yes' : '',
        r.country ?? '',
        r.region ?? '',
        r.city ?? '',
        r.ip ?? '',
        r.deviceType ?? '',
        r.browser ?? '',
        r.os ?? '',
        r.language ?? '',
      ]
        .map(csvCell)
        .join(','),
    );
  }
  const { start, end } = period(query);
  await recordPlatformAction(actor, ip, {
    action: 'platform.website_visits_exported',
    entity: 'report',
    entityId: 'website-visits',
    details: { from: start, to: end, rows: rows.length, filters: { channel: query.channel, source: query.source, country: query.country } },
  });
  return { csv: `${lines.join('\r\n')}\r\n`, rows: rows.length };
}

module.exports = { report, visits, visit, visitsCsv, canSeeIp };
