// Platform console > Billing: subscriptions and payments across every workspace, and what needs
// attention (late payments, cancellations about to end, trials about to run out).
// Never returns Paystack codes or the subscription's email token.
const prisma = require('../models/prisma');

const DAY_MS = 24 * 60 * 60 * 1000;
const PAST_DUE_GRACE_DAYS = 7; // same as billing.service: a late workspace moves to Free after this
const SOON_DAYS = 14;
const TRIAL_SOON_DAYS = 7;

const orgSelect = { id: true, name: true, plan: true, isActive: true };

const presentSubscription = (s) => ({
  id: s.id,
  organization: s.organization,
  plan: s.plan,
  status: s.status,
  amount: s.amount,
  currency: s.currency,
  interval: s.interval,
  customerEmail: s.customerEmail,
  currentPeriodEnd: s.currentPeriodEnd,
  cancelledAt: s.cancelledAt,
  createdAt: s.createdAt,
  // When a late or cancelled subscription stops giving Pro.
  dropsToFreeAt:
    s.status === 'PAST_DUE' && s.currentPeriodEnd
      ? new Date(s.currentPeriodEnd.getTime() + PAST_DUE_GRACE_DAYS * DAY_MS)
      : s.status === 'NON_RENEWING'
        ? s.currentPeriodEnd
        : null,
});

const presentPayment = (p) => ({
  id: p.id,
  organization: p.organization,
  reference: p.reference,
  amount: p.amount,
  currency: p.currency,
  status: p.status,
  plan: p.plan,
  channel: p.channel,
  paidAt: p.paidAt,
  createdAt: p.createdAt,
});

/** Totals and the lists that need someone to act. */
async function overview(now = new Date()) {
  const since = new Date(now.getTime() - 30 * DAY_MS);
  const soon = new Date(now.getTime() + SOON_DAYS * DAY_MS);
  const trialSoon = new Date(now.getTime() + TRIAL_SOON_DAYS * DAY_MS);

  const [byStatus, pastDue, endingSoon, trialsEnding, paid, failedCount] = await Promise.all([
    prisma.subscription.groupBy({ by: ['status'], _count: { _all: true } }),
    prisma.subscription.findMany({
      where: { status: 'PAST_DUE' },
      orderBy: { currentPeriodEnd: 'asc' },
      take: 50,
      include: { organization: { select: orgSelect } },
    }),
    prisma.subscription.findMany({
      where: { status: 'NON_RENEWING', currentPeriodEnd: { lte: soon } },
      orderBy: { currentPeriodEnd: 'asc' },
      take: 50,
      include: { organization: { select: orgSelect } },
    }),
    prisma.organization.findMany({
      where: { plan: 'TRIAL', trialEndsAt: { gt: now, lte: trialSoon } },
      orderBy: { trialEndsAt: 'asc' },
      take: 50,
      select: { ...orgSelect, trialEndsAt: true, _count: { select: { users: true } } },
    }),
    prisma.payment.groupBy({ by: ['currency'], where: { status: 'SUCCESS', paidAt: { gte: since } }, _sum: { amount: true }, _count: { _all: true } }),
    prisma.payment.count({ where: { status: 'FAILED', createdAt: { gte: since } } }),
  ]);

  const counts = { ACTIVE: 0, NON_RENEWING: 0, PAST_DUE: 0, CANCELLED: 0 };
  for (const row of byStatus) counts[row.status] = row._count._all;

  return {
    counts,
    collected30d: paid.map((p) => ({ currency: p.currency, amount: p._sum.amount ?? 0, payments: p._count._all })),
    failedPayments30d: failedCount,
    pastDue: pastDue.map(presentSubscription),
    endingSoon: endingSoon.map(presentSubscription),
    trialsEnding: trialsEnding.map((o) => ({
      organization: { id: o.id, name: o.name, plan: o.plan, isActive: o.isActive },
      trialEndsAt: o.trialEndsAt,
      members: o._count.users,
    })),
    // For the console's sidebar badge.
    attention: counts.PAST_DUE,
  };
}

async function subscriptions({ status, plan, search, page, pageSize }) {
  const where = {
    ...(status && { status }),
    ...(plan && { plan }),
    ...(search && {
      OR: [{ organization: { name: { contains: search } } }, { customerEmail: { contains: search } }],
    }),
  };
  const [total, rows] = await Promise.all([
    prisma.subscription.count({ where }),
    prisma.subscription.findMany({
      where,
      orderBy: { updatedAt: 'desc' },
      skip: (page - 1) * pageSize,
      take: pageSize,
      include: { organization: { select: orgSelect } },
    }),
  ]);
  return { items: rows.map(presentSubscription), page, pageSize, total };
}

async function payments({ status, organizationId, search, page, pageSize }) {
  const where = {
    ...(status && { status }),
    ...(organizationId && { organizationId }),
    ...(search && { OR: [{ organization: { name: { contains: search } } }, { reference: { contains: search } }] }),
  };
  const [total, rows] = await Promise.all([
    prisma.payment.count({ where }),
    prisma.payment.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      skip: (page - 1) * pageSize,
      take: pageSize,
      include: { organization: { select: { id: true, name: true } } },
    }),
  ]);
  return { items: rows.map(presentPayment), page, pageSize, total };
}

module.exports = { overview, subscriptions, payments };
