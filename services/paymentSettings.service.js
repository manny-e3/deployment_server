// Platform console: the Paystack connection and the Pro plan's price.
//
// Owners save the secret key (checked with Paystack first, stored encrypted, never shown again:
// only "sk_live_…abcd"), choose which Paystack plan is Pro, create one, or change its price.
// Everyone with a platform role can see the state. Every change needs a reason and is audited,
// never with the key itself.
const { env } = require('../utils/env');
const paystack = require('../utils/paystack');
const paymentConfig = require('../utils/paymentConfig');
const billing = require('./billing.service');
const { recordPlatformAction } = require('./audit.service');
const { BusinessRuleError } = require('../utils/errors');

const appUrl = (path) => (env.FRONTEND_URL || env.APP_URL || 'http://localhost:5173').replace(/\/+$/, '') + path;

const CURRENCIES = ['NGN', 'GHS', 'ZAR', 'KES', 'USD'];
const INTERVALS = ['monthly', 'quarterly', 'biannually', 'annually'];

const plainPlan = (p) =>
  p && {
    planCode: p.plan_code,
    name: p.name,
    amount: Number(p.amount),
    currency: p.currency,
    interval: p.interval,
    // Paystack lists a plan's subscriptions; only the count leaves the API.
    activeSubscriptions: Array.isArray(p.subscriptions) ? p.subscriptions.filter((s) => s.status === 'active').length : null,
  };

const changed = () => {
  paymentConfig.clearCache();
  billing.clearPriceCache();
};

/** What the console shows: never the key, only where it comes from and its last 4 characters. */
async function status() {
  const cfg = await paymentConfig.current();
  return {
    configured: Boolean(cfg.secretKey && cfg.proPlanCode),
    keySource: cfg.keySource,
    keyHint: paymentConfig.hint(cfg.secretKey),
    mode: paymentConfig.modeOf(cfg.secretKey),
    proPlanCode: cfg.proPlanCode,
    planSource: cfg.planSource,
    envKeySet: Boolean(env.PAYSTACK_SECRET_KEY),
    envPlanSet: Boolean(env.PAYSTACK_PRO_PLAN),
    updatedAt: cfg.updatedAt,
    webhookUrl: appUrl('/api/v1/webhooks/paystack'),
    callbackUrl: appUrl('/billing'),
    currencies: CURRENCIES,
    intervals: INTERVALS,
  };
}

/** The Pro plan as Paystack has it, and the account's plans to choose from. */
async function pricing() {
  const cfg = await paymentConfig.current();
  if (!cfg.secretKey) return { current: null, plans: [], error: null };
  let current = null;
  let plans = [];
  let error = null;
  try {
    const list = await paystack.requestWith(cfg.secretKey, 'GET', '/plan?perPage=100');
    plans = (Array.isArray(list) ? list : []).map(plainPlan);
    if (cfg.proPlanCode) {
      current = plans.find((p) => p.planCode === cfg.proPlanCode) ?? plainPlan(await paystack.requestWith(cfg.secretKey, 'GET', `/plan/${encodeURIComponent(cfg.proPlanCode)}`));
    }
  } catch (err) {
    error = err.code === 'PAYMENT_NOT_FOUND' ? `Paystack has no plan ${cfg.proPlanCode} for this key.` : err.message;
  }
  return { current, plans, error };
}

/** Checks a key with Paystack, then stores it encrypted. Keeps the Pro plan if the new key has it. */
async function saveKey({ secretKey, reason }, actor, ip) {
  const key = secretKey.trim();
  try {
    await paystack.requestWith(key, 'GET', '/plan?perPage=1');
  } catch (err) {
    if (err.code === 'PAYMENT_KEY_INVALID') throw new BusinessRuleError('PAYMENT_KEY_INVALID', 'Paystack did not accept this secret key.');
    throw err;
  }
  const before = await paymentConfig.current();
  // Test and live keys see different plans: drop a stored Pro plan the new key cannot see.
  let keepPlan = true;
  if (before.stored.proPlanCode) {
    keepPlan = await paystack
      .requestWith(key, 'GET', `/plan/${encodeURIComponent(before.stored.proPlanCode)}`)
      .then(() => true)
      .catch(() => false);
  }
  await paymentConfig.save({ secretKey: key, ...(keepPlan ? {} : { proPlanCode: null }) }, actor.id);
  changed();
  await recordPlatformAction(actor, ip, {
    action: 'platform.payment_key_changed',
    entity: 'platform_setting',
    entityId: paymentConfig.KEY,
    reason,
    details: {
      before: before.secretKey ? { source: before.keySource, key: paymentConfig.hint(before.secretKey) } : null,
      after: { source: 'console', key: paymentConfig.hint(key), mode: paymentConfig.modeOf(key) },
      ...(!keepPlan && { proPlanCleared: before.stored.proPlanCode }),
    },
  });
  return status();
}

/** Forgets the key saved in the console. The .env key, if any, is used again. */
async function removeKey({ reason }, actor, ip) {
  const before = await paymentConfig.current();
  if (before.keySource !== 'console') throw new BusinessRuleError('NOTHING_TO_REMOVE', 'No key is saved in the console.');
  await paymentConfig.save({ secretKey: null }, actor.id);
  changed();
  await recordPlatformAction(actor, ip, {
    action: 'platform.payment_key_removed',
    entity: 'platform_setting',
    entityId: paymentConfig.KEY,
    reason,
    details: { key: paymentConfig.hint(before.secretKey), fallsBackToEnv: Boolean(env.PAYSTACK_SECRET_KEY) },
  });
  return status();
}

async function needKey() {
  const cfg = await paymentConfig.current();
  if (!cfg.secretKey) throw new BusinessRuleError('BILLING_DISABLED', 'Save a Paystack secret key first.');
  return cfg;
}

/** Makes an existing Paystack plan the Pro plan (null: back to the .env plan). */
async function choosePlan({ planCode, reason }, actor, ip) {
  const cfg = await needKey();
  let plan = null;
  if (planCode) {
    plan = plainPlan(await paystack.requestWith(cfg.secretKey, 'GET', `/plan/${encodeURIComponent(planCode)}`));
    if (!INTERVALS.includes(plan.interval)) {
      throw new BusinessRuleError('PLAN_INTERVAL_UNSUPPORTED', `Pro must renew monthly, quarterly, twice a year or yearly; this plan is ${plan.interval}.`);
    }
  }
  await paymentConfig.save({ proPlanCode: planCode || null }, actor.id);
  changed();
  await recordPlatformAction(actor, ip, {
    action: 'platform.pro_plan_changed',
    entity: 'platform_setting',
    entityId: paymentConfig.KEY,
    reason,
    details: { before: cfg.proPlanCode, after: planCode || null, ...(plan && { amount: plan.amount, currency: plan.currency, interval: plan.interval }) },
  });
  return status();
}

/** Creates a plan on Paystack and makes it the Pro plan. `amount` is in the minor unit. */
async function createPlan({ name, amount, currency, interval, reason }, actor, ip) {
  const cfg = await needKey();
  const created = await paystack.requestWith(cfg.secretKey, 'POST', '/plan', { name, amount, currency, interval });
  const plan = plainPlan(created);
  await paymentConfig.save({ proPlanCode: plan.planCode }, actor.id);
  changed();
  await recordPlatformAction(actor, ip, {
    action: 'platform.pro_plan_created',
    entity: 'platform_setting',
    entityId: paymentConfig.KEY,
    reason,
    details: { before: cfg.proPlanCode, after: plan.planCode, name, amount, currency, interval },
  });
  return { status: await status(), plan };
}

/**
 * Changes the Pro plan's price (and name) on Paystack. With `updateExisting` false, people who
 * already subscribe keep paying the old price; new subscribers pay the new one.
 */
async function updatePrice({ amount, name, updateExisting, reason }, actor, ip) {
  const cfg = await needKey();
  if (!cfg.proPlanCode) throw new BusinessRuleError('NO_PRO_PLAN', 'Choose or create the Pro plan first.');
  const path = `/plan/${encodeURIComponent(cfg.proPlanCode)}`;
  const before = plainPlan(await paystack.requestWith(cfg.secretKey, 'GET', path));
  await paystack.requestWith(cfg.secretKey, 'PUT', path, {
    amount,
    ...(name && { name }),
    update_existing_subscriptions: Boolean(updateExisting),
  });
  changed();
  await recordPlatformAction(actor, ip, {
    action: 'platform.pro_price_changed',
    entity: 'platform_setting',
    entityId: paymentConfig.KEY,
    reason,
    details: {
      planCode: cfg.proPlanCode,
      before: { amount: before.amount, name: before.name },
      after: { amount, name: name || before.name },
      currency: before.currency,
      updateExisting: Boolean(updateExisting),
    },
  });
  return pricing();
}

module.exports = { status, pricing, saveKey, removeKey, choosePlan, createPlan, updatePrice, CURRENCIES, INTERVALS };
