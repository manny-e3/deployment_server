// Daily usage snapshot per workspace (members, projects, servers, deploys that day), written by
// the worker's maintenance queue just after midnight UTC for the day before.
const prisma = require('../models/prisma');

const DAY_MS = 24 * 60 * 60 * 1000;

/** Midnight UTC of the day before `now`. */
const yesterdayUtc = (now = new Date()) => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()) - DAY_MS);

const countBy = (rows, key = 'organizationId') => new Map(rows.map((r) => [r[key], r._count._all]));

async function snapshotAll(day = yesterdayUtc()) {
  const dayEnd = new Date(day.getTime() + DAY_MS);
  const orgs = await prisma.organization.findMany({ select: { id: true } });
  if (!orgs.length) return { workspaces: 0, day };

  const [members, projects, servers, deployRows] = await Promise.all([
    prisma.user.groupBy({ by: ['organizationId'], where: { organizationId: { not: null }, isActive: true }, _count: { _all: true } }),
    prisma.project.groupBy({ by: ['organizationId'], where: { organizationId: { not: null } }, _count: { _all: true } }),
    prisma.server.groupBy({ by: ['organizationId'], where: { organizationId: { not: null } }, _count: { _all: true } }),
    prisma.$queryRaw`
      SELECT p.organizationId AS organizationId,
             COUNT(*) AS deploys,
             SUM(CASE WHEN d.status = 'FAILED' THEN 1 ELSE 0 END) AS failed
      FROM Deployment d
      JOIN Target t ON t.id = d.targetId
      JOIN Project p ON p.id = t.projectId
      WHERE d.queuedAt >= ${day} AND d.queuedAt < ${dayEnd} AND p.organizationId IS NOT NULL
      GROUP BY p.organizationId`,
  ]);
  const m = countBy(members);
  const pr = countBy(projects);
  const sv = countBy(servers);
  const dep = new Map(deployRows.map((r) => [r.organizationId, { deploys: Number(r.deploys), failed: Number(r.failed ?? 0) }]));

  for (const { id } of orgs) {
    const data = {
      members: m.get(id) ?? 0,
      projects: pr.get(id) ?? 0,
      servers: sv.get(id) ?? 0,
      deploys: dep.get(id)?.deploys ?? 0,
      deploysFailed: dep.get(id)?.failed ?? 0,
    };
    await prisma.usageSnapshot.upsert({
      where: { organizationId_day: { organizationId: id, day } },
      create: { organizationId: id, day, ...data },
      update: data,
    });
  }
  return { workspaces: orgs.length, day };
}

module.exports = { snapshotAll, yesterdayUtc };
