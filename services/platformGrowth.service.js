// Onboarding funnel: how far new workspaces get, which ones are stuck, and pending invitations.
const { Prisma } = require('@prisma/client');
const prisma = require('../models/prisma');

const DAY_MS = 24 * 60 * 60 * 1000;
const INVITE_WAITING_DAYS = 7;

const STAGES = [
  { key: 'registered', label: 'Registered' },
  { key: 'emailConfirmed', label: 'Email confirmed' },
  { key: 'firstServer', label: 'Added a server' },
  { key: 'firstProject', label: 'Added a project' },
  { key: 'firstDeploy', label: 'First successful deploy' },
  { key: 'teamInvited', label: 'Second member joined' },
];

/** Workspaces created in the last `days` days, the stage each reached, and who is stuck. */
async function funnel({ days = 90, stuckDays = 3 } = {}) {
  const now = Date.now();
  const since = new Date(now - days * DAY_MS);
  const orgs = await prisma.organization.findMany({
    where: { createdAt: { gte: since } },
    orderBy: { createdAt: 'asc' },
    take: 5000,
    select: {
      id: true,
      name: true,
      plan: true,
      isActive: true,
      createdAt: true,
      _count: { select: { servers: true, projects: true, users: true } },
    },
  });
  const ids = orgs.map((o) => o.id);

  const [verified, deployed] = ids.length
    ? await Promise.all([
        prisma.user.groupBy({ by: ['organizationId'], where: { organizationId: { in: ids }, isEmailVerified: true }, _count: { _all: true } }),
        prisma.$queryRaw`
          SELECT DISTINCT p.organizationId AS organizationId
          FROM Deployment d
          JOIN Target t ON t.id = d.targetId
          JOIN Project p ON p.id = t.projectId
          WHERE d.status = 'SUCCESS' AND p.organizationId IN (${Prisma.join(ids)})`,
      ])
    : [[], []];
  const verifiedSet = new Set(verified.map((v) => v.organizationId));
  const deployedSet = new Set(deployed.map((d) => d.organizationId));

  const reachedOf = (o) => ({
    registered: true,
    emailConfirmed: verifiedSet.has(o.id),
    firstServer: o._count.servers > 0,
    firstProject: o._count.projects > 0,
    firstDeploy: deployedSet.has(o.id),
    teamInvited: o._count.users >= 2,
  });

  const counts = Object.fromEntries(STAGES.map((s) => [s.key, 0]));
  const stuckCandidates = [];
  for (const o of orgs) {
    const reached = reachedOf(o);
    for (const s of STAGES) if (reached[s.key]) counts[s.key] += 1;
    // Stuck: old enough, still active, and short of a first successful deploy.
    const next = STAGES.slice(1, 5).find((s) => !reached[s.key]);
    if (next && o.isActive && now - new Date(o.createdAt) >= stuckDays * DAY_MS) {
      stuckCandidates.push({ ...o, nextStep: next.label, nextKey: next.key });
    }
  }

  const stuck = stuckCandidates.slice(0, 100);
  const admins = stuck.length
    ? await prisma.user.findMany({
        where: { organizationId: { in: stuck.map((o) => o.id) }, role: 'ADMIN' },
        orderBy: { createdAt: 'asc' },
        select: { organizationId: true, name: true, email: true, lastLoginAt: true },
      })
    : [];
  const ownerOf = new Map();
  for (const a of admins) if (!ownerOf.has(a.organizationId)) ownerOf.set(a.organizationId, a);

  return {
    days,
    stuckDays,
    total: orgs.length,
    stages: STAGES.map((s) => ({
      ...s,
      count: counts[s.key],
      pct: orgs.length ? Math.round((counts[s.key] / orgs.length) * 100) : 0,
    })),
    stuck: stuck.map((o) => ({
      id: o.id,
      name: o.name,
      plan: o.plan,
      createdAt: o.createdAt,
      daysOld: Math.floor((now - new Date(o.createdAt)) / DAY_MS),
      nextStep: o.nextStep,
      owner: ownerOf.get(o.id) ?? null,
    })),
    stuckTotal: stuckCandidates.length,
  };
}

/** Invitations sent but not accepted yet, oldest first. */
async function pendingInvitations() {
  const now = Date.now();
  const rows = await prisma.user.findMany({
    where: { inviteToken: { not: null }, inviteAcceptedAt: null },
    orderBy: { invitedAt: 'asc' },
    take: 200,
    select: { id: true, name: true, email: true, role: true, invitedAt: true, organization: { select: { id: true, name: true } } },
  });
  return rows.map((u) => {
    const daysWaiting = u.invitedAt ? Math.floor((now - new Date(u.invitedAt)) / DAY_MS) : null;
    return { ...u, daysWaiting, waitingLong: daysWaiting !== null && daysWaiting >= INVITE_WAITING_DAYS };
  });
}

module.exports = { funnel, pendingInvitations, STAGES, INVITE_WAITING_DAYS };
