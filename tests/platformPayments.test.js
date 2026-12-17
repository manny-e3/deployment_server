// Platform console: the Paystack key and Pro price, and the editable plan catalog.
require('./setup');
const { after, afterEach, beforeEach, describe, it } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const request = require('supertest');
const { createApp } = require('../index');
const prisma = require('../models/prisma');
const { env } = require('../utils/env');
const { closeConnections } = require('../utils/connections');
const paystack = require('../utils/paystack');
const paymentConfig = require('../utils/paymentConfig');
const planCatalog = require('../services/planCatalog.service');
const planService = require('../services/plan.service');
const billing = require('../services/billing.service');
const { createPlatformUser, resetDb } = require('./helpers');

const app = createApp();
after(closeConnections);

const platform = (s, method, url) => s.agent[method](`/api/v1/platform${url}`).set('X-CSRF-Token', s.csrf);
const reason = 'Moving billing to the console';

const ENV_KEY = ['sk', 'test', 'envkey0000000000000000aaaa'].join('_');
const NEW_KEY = ['sk', 'live', 'consolekey000000000000zzzz'].join('_');
const realRequestWith = paystack.requestWith;
let calls;

/** Stands in for Paystack: answers by "METHOD path" prefix, records each call with its key. */
function fakePaystack(answers) {
  calls = [];
  paystack.requestWith = async (key, method, path, body) => {
    calls.push({ key, method, path, body });
    for (const [prefix, answer] of Object.entries(answers)) {
      if (`${method} ${path}`.startsWith(prefix)) return typeof answer === 'function' ? answer(key, body, path) : answer;
    }
    throw new Error(`unexpected Paystack call ${method} ${path}`);
  };
}

const proPlan = { plan_code: 'PLN_live0001', name: 'Pro', amount: 2_500_000, currency: 'NGN', interval: 'monthly', subscriptions: [] };

let owner;
beforeEach(async () => {
  await resetDb();
  paymentConfig.clearCache();
  planCatalog.clearCache();
  billing.clearPriceCache();
  env.PAYSTACK_SECRET_KEY = ENV_KEY;
  env.PAYSTACK_PRO_PLAN = undefined;
  owner = await createPlatformUser(app, 'OWNER');
});

afterEach(() => {
  paystack.requestWith = realRequestWith;
  env.PAYSTACK_SECRET_KEY = undefined;
  env.PAYSTACK_PRO_PLAN = undefined;
  paymentConfig.clearCache();
  planCatalog.clearCache();
});

describe('payment settings', () => {
  it('shows where the key comes from, never the key', async () => {
    const res = await platform(owner, 'get', '/payments').expect(200);
    assert.equal(res.body.keySource, 'env');
    assert.equal(res.body.keyHint, 'sk_test_…aaaa');
    assert.equal(res.body.mode, 'test');
    assert.equal(res.body.configured, false); // no Pro plan yet
    assert.ok(!JSON.stringify(res.body).includes(ENV_KEY));
  });

  it('checks a key with Paystack, stores it encrypted, and audits without it', async () => {
    fakePaystack({ 'GET /plan': [] });
    const res = await platform(owner, 'put', '/payments/key').send({ secretKey: NEW_KEY, reason }).expect(200);
    assert.equal(res.body.keySource, 'console');
    assert.equal(res.body.keyHint, 'sk_live_…zzzz');
    assert.equal(res.body.mode, 'live');
    assert.equal(calls[0].key, NEW_KEY);

    const row = await prisma.platformSetting.findUnique({ where: { key: 'paystack' } });
    assert.ok(!JSON.stringify(row.value).includes(NEW_KEY));
    assert.equal((await paymentConfig.current()).secretKey, NEW_KEY);

    const log = await prisma.auditLog.findFirst({ where: { action: 'platform.payment_key_changed' } });
    assert.ok(log.isPlatformAction);
    assert.ok(!JSON.stringify(log.details).includes(NEW_KEY));
    assert.equal(log.details.reason, reason);
  });

  it('refuses a key Paystack rejects, and keeps the old one', async () => {
    paystack.requestWith = async () => {
      const { BusinessRuleError } = require('../utils/errors');
      throw new BusinessRuleError('PAYMENT_KEY_INVALID', 'Invalid key');
    };
    const res = await platform(owner, 'put', '/payments/key').send({ secretKey: NEW_KEY, reason }).expect(422);
    assert.equal(res.body.error.code, 'PAYMENT_KEY_INVALID');
    assert.equal((await paymentConfig.current()).secretKey, ENV_KEY);
  });

  it('needs an owner, a reason and a real-looking key', async () => {
    const ro = await createPlatformUser(app, 'READONLY');
    await platform(ro, 'get', '/payments').expect(200);
    await platform(ro, 'put', '/payments/key').send({ secretKey: NEW_KEY, reason }).expect(403);
    await platform(owner, 'put', '/payments/key').send({ secretKey: NEW_KEY }).expect(400);
    await platform(owner, 'put', '/payments/key').send({ secretKey: 'pk_live_public', reason }).expect(400);
  });

  it('removing the console key falls back to .env', async () => {
    fakePaystack({ 'GET /plan': [] });
    await platform(owner, 'put', '/payments/key').send({ secretKey: NEW_KEY, reason }).expect(200);
    const res = await platform(owner, 'delete', '/payments/key').send({ reason }).expect(200);
    assert.equal(res.body.keySource, 'env');
    assert.equal(await prisma.platformSetting.count({ where: { key: 'paystack' } }), 0);
  });

  it('creates the Pro plan, then changes its price for new subscribers only', async () => {
    fakePaystack({
      'POST /plan': (_k, body) => ({ ...proPlan, ...body }),
      'GET /plan/PLN_live0001': proPlan,
      'PUT /plan/PLN_live0001': { message: 'Plan updated' },
      'GET /plan': [proPlan],
    });
    const created = await platform(owner, 'post', '/payments/pro-plan')
      .send({ name: 'Pro', amount: 2_500_000, currency: 'NGN', interval: 'monthly', reason })
      .expect(201);
    assert.equal(created.body.status.proPlanCode, 'PLN_live0001');
    assert.equal(created.body.status.configured, true);

    await platform(owner, 'patch', '/payments/pro-plan').send({ amount: 3_000_000, reason }).expect(200);
    const put = calls.find((c) => c.method === 'PUT');
    assert.deepEqual(put.body, { amount: 3_000_000, update_existing_subscriptions: false });
    const log = await prisma.auditLog.findFirst({ where: { action: 'platform.pro_price_changed' } });
    assert.equal(log.details.before.amount, 2_500_000);
    assert.equal(log.details.after.amount, 3_000_000);
  });

  it('refuses a Paystack plan that renews too often for Pro', async () => {
    fakePaystack({ 'GET /plan/PLN_daily0001': { ...proPlan, plan_code: 'PLN_daily0001', interval: 'daily' } });
    const res = await platform(owner, 'put', '/payments/pro-plan').send({ planCode: 'PLN_daily0001', reason }).expect(422);
    assert.equal(res.body.error.code, 'PLAN_INTERVAL_UNSUPPORTED');
  });

  it('webhooks are checked with the key saved in the console', async () => {
    fakePaystack({ 'GET /plan': [] });
    await platform(owner, 'put', '/payments/key').send({ secretKey: NEW_KEY, reason }).expect(200);
    const body = JSON.stringify({ event: 'something.else', data: {} });
    const good = crypto.createHmac('sha512', NEW_KEY).update(body).digest('hex');
    const old = crypto.createHmac('sha512', ENV_KEY).update(body).digest('hex');
    await request(app).post('/api/v1/webhooks/paystack').set('Content-Type', 'application/json').set('x-paystack-signature', good).send(body).expect(200);
    await request(app).post('/api/v1/webhooks/paystack').set('Content-Type', 'application/json').set('x-paystack-signature', old).send(body).expect(401);
  });
});

describe('plan catalog', () => {
  const edited = () => ({
    trialDays: 21,
    plans: {
      FREE: { projects: 1, servers: 1, members: 2, concurrentDeploys: 1, aiFeatures: false },
      TRIAL: { projects: 10, servers: 10, members: 10, concurrentDeploys: 5, aiFeatures: true },
      PRO: { projects: 100, servers: 100, members: 100, concurrentDeploys: 10, aiFeatures: true },
      ENTERPRISE: { projects: null, servers: null, members: null, concurrentDeploys: null, aiFeatures: true },
    },
  });

  it('owners change limits and trial length; workspaces and the pricing page follow', async () => {
    const org = await prisma.organization.create({ data: { name: 'Acme', plan: 'FREE' } });
    const before = await planService.summary(org.id);
    assert.equal(before.limits.projects, 3);

    const res = await platform(owner, 'put', '/plans').send({ value: edited(), reason }).expect(200);
    assert.equal(res.body.trialDays, 21);
    assert.equal(res.body.isDefault, false);

    const after_ = await planService.summary(org.id);
    assert.equal(after_.limits.projects, 1);
    await prisma.project.create({ data: { name: 'one', repoUrl: 'https://github.com/a/b.git', webhookSecretEnc: 'x', organizationId: org.id } });
    await assert.rejects(planService.assertCanAdd(org.id, 'projects'), (e) => e.code === 'PLAN_LIMIT_REACHED');

    const pricing = await request(app).get('/api/v1/pricing').expect(200);
    assert.equal(pricing.body.trialDays, 21);
    assert.equal(pricing.body.plans.PRO.projects, 100);

    const days = (await planCatalog.trialEnd(new Date(0))).getTime() / 86400000;
    assert.equal(days, 21);

    const log = await prisma.auditLog.findFirst({ where: { action: 'platform.plans_changed' } });
    assert.equal(log.details.before.plans.FREE.projects, 3);
  });

  it('refuses bad values and non-owners, and can go back to the defaults', async () => {
    const bad = edited();
    bad.plans.FREE.members = 0;
    await platform(owner, 'put', '/plans').send({ value: bad, reason }).expect(400);
    const ro = await createPlatformUser(app, 'READONLY');
    await platform(ro, 'get', '/plans').expect(200);
    await platform(ro, 'put', '/plans').send({ value: edited(), reason }).expect(403);

    await platform(owner, 'put', '/plans').send({ value: edited(), reason }).expect(200);
    const reset = await platform(owner, 'delete', '/plans').send({ reason }).expect(200);
    assert.equal(reset.body.isDefault, true);
    assert.equal(reset.body.plans.FREE.projects, 3);
  });

  it('a workspace\'s own overrides still win over the catalog', async () => {
    await platform(owner, 'put', '/plans').send({ value: edited(), reason }).expect(200);
    const org = await prisma.organization.create({ data: { name: 'Big', plan: 'FREE', limits: { projects: 7 } } });
    assert.equal((await planService.summary(org.id)).limits.projects, 7);
  });

  it('with nothing saved in the console, the defaults apply', async () => {
    assert.equal((await planCatalog.get()).trialDays, 14);
    assert.equal((await planCatalog.plans()).FREE.projects, 3);
  });
});
