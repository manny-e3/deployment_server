// Workspace billing through Paystack (monthly Pro subscription).
//
// Flow: a workspace admin starts checkout → Paystack's payment page → back to /billing, where
// the payment is verified. Paystack's webhooks (charge.success, subscription.create,
// subscription.not_renew, subscription.disable, invoice.payment_failed) keep the subscription in
// step afterwards; every handler is safe to run twice. A cancelled subscription keeps Pro until
// the paid period ends, then the workspace moves to Free (expireLapsed, run daily by the worker).
// Enterprise is arranged by hand and is never changed here.
const crypto = require('node:crypto');
const prisma = require('../models/prisma');
const paystack = require('../utils/paystack');
const audit = require('./audit.service');
const planService = require('./plan.service');
const { env } = require('../utils/env');
const { logger } = require('../utils/logger');
const { BusinessRuleError, NotFound, Unauthorized, ValidationError } = require('../utils/errors');

const DAY_MS = 24 * 60 * 60 * 1000;
const PAST_DUE_GRACE_DAYS = 7;
const OPEN_STATUSES = ['ACTIVE', 'PAST_DUE'];

const appUrl = (path) => (env.FRONTEND_URL || env.APP_URL || 'http://localhost:5173').replace(/\/+$/, '') + path;

const system = (action, organizationId, details) =>
  audit.record({ action, entity: 'billing', entityId: organizationId, organizationId, actorType: 'SYSTEM', isPlatformAction: false, details });

// ---- Price of the Pro plan, read from Paystack (cached 10 minutes)

let priceCache = null;
async function proPrice() {
  if (!(await paystack.isConfigured())) return null;
  const code = await paystack.proPlanCode();
  if (priceCache && priceCache.code === code && Date.now() - priceCache.at < 10 * 60 * 1000) return priceCache.value;
  const p = await paystack.request('GET', `/plan/${encodeURIComponent(code)}`);
  const value = { planCode: p.plan_code, name: p.name, amount: Number(p.amount), currency: p.currency, interval: p.interval };
  priceCache = { at: Date.now(), code, value };
  return value;
}
const clearPriceCache = () => {
  priceCache = null;
};

// ---- What a workspace sees

const publicSubscription = (s) =>
  s && {
    plan: s.plan,
    status: s.status,
    amount: s.amount,
    currency: s.currency,
    interval: s.interval,
    currentPeriodEnd: s.currentPeriodEnd,
    cancelledAt: s.cancelledAt,
    canManage: Boolean(s.subscriptionCode),
    createdAt: s.createdAt,
  };

const paymentFields = { id: true, reference: true, amount: true, currency: true, status: true, plan: true, channel: true, paidAt: true, createdAt: true };

async function forOrganization(organizationId) {
  const [subscription, payments] = await Promise.all([
    prisma.subscription.findUnique({ where: { organizationId } }),
    prisma.payment.findMany({ where: { organizationId }, orderBy: { createdAt: 'desc' }, take: 24, select: paymentFields }),
  ]);
  return { subscription: publicSubscription(subscription), payments };
}

async function summary(organizationId) {
  if (!organizationId) throw new BusinessRuleError('NO_WORKSPACE', 'Billing is per workspace, and you are not in one.');
  const [plan, mine] = await Promise.all([planService.summary(organizationId), forOrganization(organizationId)]);
  const enabled = await paystack.isConfigured();
  let price = null;
  let priceError = null;
  if (enabled) {
    try {
      price = await proPrice();
    } catch (err) {
      priceError = err.message;
    }
  }
  const sub = mine.subscription;
  return {
    enabled,
    plan,
    price,
    priceError,
    ...mine,
    canSubscribe: Boolean(price) && plan?.plan !== 'ENTERPRISE' && !(sub && OPEN_STATUSES.includes(sub.status)),
  };
}

// ---- Public pricing page

/** Plans and their limits for the public site, with the Pro price when Paystack is set up. */
async function publicPricing() {
  const catalog = await require('./planCatalog.service').get();
  let pro = null;
  if (await paystack.isConfigured()) {
    try {
      const p = await proPrice();
      pro = { amount: p.amount, currency: p.currency, interval: p.interval };
    } catch (err) {
      logger.warn({ err: err.message }, 'pricing: could not read the Pro price from Paystack');
    }
  }
  return { trialDays: catalog.trialDays, plans: catalog.plans, proPrice: pro };
}

// ---- Checkout

async function checkout(actor, ip) {
  if (!(await paystack.isConfigured())) throw new BusinessRuleError('BILLING_DISABLED', 'Billing is not set up on this server.');
  const s = await summary(actor.organizationId);
  if (s.plan?.plan === 'ENTERPRISE') throw new BusinessRuleError('ENTERPRISE_PLAN', 'Enterprise billing is arranged with our team.');
  if (!s.canSubscribe) throw new BusinessRuleError('ALREADY_SUBSCRIBED', 'This workspace already has an active subscription.');

  const reference = `dp_${crypto.randomBytes(12).toString('hex')}`;
  const data = await paystack.request('POST', '/transaction/initialize', {
    email: actor.email,
    amount: s.price.amount,
    plan: s.price.planCode,
    reference,
    callback_url: appUrl('/billing'),
    metadata: { organizationId: actor.organizationId, userId: actor.id, plan: 'PRO' },
  });
  await audit.record({
    ...audit.actorOf(actor),
    action: 'billing.checkout_started',
    entity: 'billing',
    entityId: actor.organizationId,
    details: { reference, amount: s.price.amount, currency: s.price.currency },
    ip,
  });
  return { authorizationUrl: data.authorization_url, reference };
}

/** Called when the admin comes back from Paystack: checks the payment and applies it. */
async function verify(reference, actor) {
  const data = await paystack.request('GET', `/transaction/verify/${encodeURIComponent(reference)}`);
  const orgId = data.metadata?.organizationId;
  if (orgId !== actor.organizationId) throw new NotFound('Payment');
  if (data.status === 'success') await applyCharge(data);
  return { status: data.status, billing: await summary(actor.organizationId) };
}

// ---- Applying provider events (webhooks and verify)

const planCodeOf = (plan) => (typeof plan === 'string' ? plan : plan?.plan_code) || null;
const isProPlan = async (data) => data.metadata?.plan === 'PRO' || planCodeOf(data.plan) === (await paystack.proPlanCode());

function addInterval(date, interval) {
  const d = new Date(date);
  const months = { monthly: 1, quarterly: 3, biannually: 6, annually: 12 }[interval];
  if (months) d.setUTCMonth(d.getUTCMonth() + months);
  else d.setTime(d.getTime() + (interval === 'weekly' ? 7 : interval === 'daily' ? 1 : 30) * DAY_MS);
  return d;
}

/** Which workspace a provider event is about: metadata, then a known customer, then the payer's account. */
async function findOrganization({ metadata, customer }) {
  if (metadata?.organizationId) {
    const org = await prisma.organization.findUnique({ where: { id: String(metadata.organizationId) }, select: { id: true } });
    if (org) return org.id;
  }
  if (customer?.customer_code) {
    const sub = await prisma.subscription.findFirst({ where: { customerCode: customer.customer_code }, select: { organizationId: true } });
    if (sub) return sub.organizationId;
  }
  if (customer?.email) {
    const user = await prisma.user.findUnique({ where: { email: String(customer.email).toLowerCase() }, select: { organizationId: true } });
    if (user?.organizationId) return user.organizationId;
  }
  return null;
}

async function setPlan(organizationId, plan, why) {
  const org = await prisma.organization.findUnique({ where: { id: organizationId }, select: { plan: true } });
  if (!org || org.plan === 'ENTERPRISE' || org.plan === plan) return;
  await prisma.organization.update({ where: { id: organizationId }, data: { plan, trialEndsAt: null } });
  await system('billing.plan_changed', organizationId, { from: org.plan, to: plan, why });
}

/** A successful charge: records the payment, starts or renews the subscription, moves to Pro. */
async function applyCharge(data) {
  const organizationId = await findOrganization(data);
  if (!organizationId) {
    logger.warn({ reference: data.reference }, 'Paystack charge for an unknown workspace');
    return { ignored: 'unknown workspace' };
  }
  const existing = await prisma.payment.findUnique({ where: { reference: String(data.reference) } });
  if (existing) return { duplicate: true };

  const paidAt = data.paid_at || data.paidAt ? new Date(data.paid_at || data.paidAt) : new Date();
  const pro = await isProPlan(data);
  await prisma.payment.create({
    data: {
      organizationId,
      reference: String(data.reference),
      amount: Number(data.amount),
      currency: String(data.currency || 'NGN').slice(0, 3),
      status: 'SUCCESS',
      plan: pro ? 'PRO' : null,
      channel: data.channel ? String(data.channel).slice(0, 32) : null,
      paidAt,
    },
  });
  if (pro) {
    const interval = (typeof data.plan === 'object' && data.plan?.interval) || 'monthly';
    const fields = {
      plan: 'PRO',
      status: 'ACTIVE',
      amount: Number(data.amount),
      currency: String(data.currency || 'NGN').slice(0, 3),
      interval,
      currentPeriodEnd: addInterval(paidAt, interval),
      cancelledAt: null,
      ...(data.customer?.customer_code && { customerCode: data.customer.customer_code }),
      ...(data.customer?.email && { customerEmail: String(data.customer.email).toLowerCase() }),
    };
    await prisma.subscription.upsert({ where: { organizationId }, create: { organizationId, ...fields }, update: fields });
    await setPlan(organizationId, 'PRO', 'payment received');
  }
  await system('billing.payment_received', organizationId, { reference: data.reference, amount: Number(data.amount), currency: data.currency });
  return { organizationId };
}

async function applySubscriptionCreate(data) {
  const organizationId = await findOrganization(data);
  if (!organizationId) return { ignored: 'unknown workspace' };
  const fields = {
    plan: 'PRO',
    status: 'ACTIVE',
    subscriptionCode: data.subscription_code,
    emailToken: data.email_token ?? null,
    amount: Number(data.amount ?? data.plan?.amount ?? 0),
    currency: String(data.plan?.currency || data.currency || 'NGN').slice(0, 3),
    interval: data.plan?.interval || 'monthly',
    ...(data.next_payment_date && { currentPeriodEnd: new Date(data.next_payment_date) }),
    ...(data.customer?.customer_code && { customerCode: data.customer.customer_code }),
    ...(data.customer?.email && { customerEmail: String(data.customer.email).toLowerCase() }),
  };
  await prisma.subscription.upsert({ where: { organizationId }, create: { organizationId, ...fields }, update: fields });
  await setPlan(organizationId, 'PRO', 'subscription started');
  return { organizationId };
}

const bySubscriptionCode = (code) => (code ? prisma.subscription.findUnique({ where: { subscriptionCode: code } }) : null);

async function applyNotRenew(data) {
  const sub = await bySubscriptionCode(data.subscription_code);
  if (!sub) return { ignored: 'unknown subscription' };
  await prisma.subscription.update({ where: { id: sub.id }, data: { status: 'NON_RENEWING', cancelledAt: sub.cancelledAt ?? new Date() } });
  await system('billing.subscription_not_renewing', sub.organizationId, { until: sub.currentPeriodEnd });
  return { organizationId: sub.organizationId };
}

/** Subscription ended: Free at once if the paid period is over, else at its end (expireLapsed). */
async function applyDisable(data) {
  const sub = await bySubscriptionCode(data.subscription_code);
  if (!sub) return { ignored: 'unknown subscription' };
  const stillPaid = sub.currentPeriodEnd && sub.currentPeriodEnd > new Date();
  await prisma.subscription.update({
    where: { id: sub.id },
    data: { status: stillPaid ? 'NON_RENEWING' : 'CANCELLED', cancelledAt: sub.cancelledAt ?? new Date() },
  });
  if (!stillPaid) await setPlan(sub.organizationId, 'FREE', 'subscription ended');
  await system('billing.subscription_ended', sub.organizationId, { paidUntil: sub.currentPeriodEnd });
  return { organizationId: sub.organizationId };
}

async function applyPaymentFailed(data) {
  const sub = await bySubscriptionCode(data.subscription?.subscription_code ?? data.subscription_code);
  if (!sub) return { ignored: 'unknown subscription' };
  await prisma.subscription.update({ where: { id: sub.id }, data: { status: 'PAST_DUE' } });
  await system('billing.payment_failed', sub.organizationId, {});
  return { organizationId: sub.organizationId };
}

const HANDLERS = {
  'charge.success': applyCharge,
  'subscription.create': applySubscriptionCreate,
  'subscription.not_renew': applyNotRenew,
  'subscription.disable': applyDisable,
  'invoice.payment_failed': applyPaymentFailed,
};

/**
 * A Paystack webhook. Refuses a bad signature (401). Each event is applied once: redeliveries
 * of an event already handled are acknowledged and skipped.
 */
async function handleWebhook(rawBody, signature) {
  const raw = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(String(rawBody ?? ''));
  if (!(await paystack.verifySignature(raw, signature))) throw new Unauthorized('Bad signature', 'BAD_SIGNATURE');
  let event;
  try {
    event = JSON.parse(raw.toString('utf8'));
  } catch {
    throw new ValidationError([{ field: 'body', message: 'is not JSON' }]);
  }
  const data = event?.data ?? {};
  const handler = HANDLERS[event?.event];
  if (!handler) return { ignored: event?.event ?? 'unknown' };

  const id = data.id ?? data.reference ?? data.subscription_code ?? data.invoice_code ?? '';
  const eventKey = `paystack:${event.event}:${id}:${data.status ?? ''}`.slice(0, 191);
  if (await prisma.billingEvent.findUnique({ where: { eventKey } })) return { duplicate: true };

  const result = await handler(data);
  await prisma.billingEvent
    .create({ data: { provider: 'paystack', eventKey, type: event.event, organizationId: result?.organizationId ?? null } })
    .catch(() => {}); // a parallel delivery already recorded it
  return result;
}

// ---- Managing an existing subscription

async function activeSubscription(organizationId) {
  const sub = await prisma.subscription.findUnique({ where: { organizationId } });
  if (!sub || !sub.subscriptionCode) throw new BusinessRuleError('NO_SUBSCRIPTION', 'This workspace has no subscription to manage.');
  return sub;
}

/** A Paystack page where the admin updates the card. */
async function manageLink(actor) {
  const sub = await activeSubscription(actor.organizationId);
  const data = await paystack.request('GET', `/subscription/${encodeURIComponent(sub.subscriptionCode)}/manage/link`);
  return { link: data.link };
}

/** Stops renewal. Pro stays until the paid period ends. */
async function cancel(actor, ip) {
  const sub = await activeSubscription(actor.organizationId);
  if (!OPEN_STATUSES.includes(sub.status)) throw new BusinessRuleError('NOT_ACTIVE', 'The subscription is already cancelled.');
  await paystack.request('POST', '/subscription/disable', { code: sub.subscriptionCode, token: sub.emailToken });
  await prisma.subscription.update({ where: { id: sub.id }, data: { status: 'NON_RENEWING', cancelledAt: new Date() } });
  await audit.record({
    ...audit.actorOf(actor),
    action: 'billing.subscription_cancelled',
    entity: 'billing',
    entityId: actor.organizationId,
    details: { paidUntil: sub.currentPeriodEnd },
    ip,
  });
  return summary(actor.organizationId);
}

/** Daily: moves workspaces whose paid period is over (or 7 days past due) to Free. */
async function expireLapsed(now = new Date()) {
  const graceEnd = new Date(now.getTime() - PAST_DUE_GRACE_DAYS * DAY_MS);
  const lapsed = await prisma.subscription.findMany({
    where: {
      OR: [
        { status: 'NON_RENEWING', currentPeriodEnd: { lte: now } },
        { status: 'PAST_DUE', currentPeriodEnd: { lte: graceEnd } },
      ],
    },
  });
  for (const sub of lapsed) {
    await prisma.subscription.update({ where: { id: sub.id }, data: { status: 'CANCELLED', cancelledAt: sub.cancelledAt ?? now } });
    await setPlan(sub.organizationId, 'FREE', sub.status === 'PAST_DUE' ? 'payment overdue' : 'paid period ended');
  }
  return { expired: lapsed.length };
}

module.exports = {
  summary,
  publicPricing,
  forOrganization,
  checkout,
  verify,
  handleWebhook,
  manageLink,
  cancel,
  expireLapsed,
  applyCharge,
  clearPriceCache,
};
