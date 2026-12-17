require('./setup');
const { after, afterEach, beforeEach, describe, it } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const request = require('supertest');
const { createApp } = require('../index');
const prisma = require('../models/prisma');
const { env } = require('../utils/env');
const { encrypt } = require('../utils/crypto');
const { closeConnections } = require('../utils/connections');
const paystack = require('../utils/paystack');
const billing = require('../services/billing.service');
const { createPlatformUser, createUser, login, resetDb } = require('./helpers');

const app = createApp();
after(closeConnections);

const as = (s, method, url) => s.agent[method](`/api/v1${url}`).set('X-CSRF-Token', s.csrf);
const platform = (s, method, url) => as(s, method, `/platform${url}`);
const reason = 'Customer ticket 4411 about deploys';

const SECRET = 'sk_test_unit';
const PLAN = 'PLN_pro_test';
const realRequest = paystack.request;
let calls;

/** Stands in for Paystack: answers by path, records each call. */
function fakePaystack(answers) {
  calls = [];
  paystack.request = async (method, path, body) => {
    calls.push({ method, path, body });
    for (const [prefix, answer] of Object.entries(answers)) {
      if (path.startsWith(prefix)) return typeof answer === 'function' ? answer(body, path) : answer;
    }
    throw new Error(`unexpected Paystack call ${method} ${path}`);
  };
}

const sign = (body) => crypto.createHmac('sha512', SECRET).update(body).digest('hex');
const webhook = (event) => {
  const body = JSON.stringify(event);
  return request(app).post('/api/v1/webhooks/paystack').set('Content-Type', 'application/json').set('x-paystack-signature', sign(body)).send(body);
};

let org;
let admin;
let adminSession;

beforeEach(async () => {
  await resetDb();
  billing.clearPriceCache();
  env.PAYSTACK_SECRET_KEY = SECRET;
  env.PAYSTACK_PRO_PLAN = PLAN;
  org = await prisma.organization.create({ data: { name: 'Acme', plan: 'TRIAL', trialEndsAt: new Date(Date.now() + 86400000) } });
  admin = await createUser('ADMIN');
  admin = await prisma.user.update({ where: { id: admin.id }, data: { organizationId: org.id, isEmailVerified: true } });
  adminSession = await login(app, admin);
  fakePaystack({ '/plan/': { plan_code: PLAN, name: 'Pro', amount: 2_500_000, currency: 'NGN', interval: 'monthly' } });
});

afterEach(() => {
  paystack.request = realRequest;
  env.PAYSTACK_SECRET_KEY = undefined;
  env.PAYSTACK_PRO_PLAN = undefined;
});

const charge = (extra = {}) => ({
  id: 9001,
  status: 'success',
  reference: 'dp_ref_1',
  amount: 2_500_000,
  currency: 'NGN',
  paid_at: new Date().toISOString(),
  channel: 'card',
  customer: { customer_code: 'CUS_1', email: admin.email },
  plan: { plan_code: PLAN, interval: 'monthly' },
  metadata: { organizationId: org.id, plan: 'PRO' },
  ...extra,
});

describe('billing (Paystack)', () => {
  it('is off until the key and plan are set', async () => {
    env.PAYSTACK_SECRET_KEY = undefined;
    const { body } = await as(adminSession, 'get', '/billing').expect(200);
    assert.equal(body.enabled, false);
    assert.equal(body.canSubscribe, false);
  });

  it('checks out, verifies the payment and moves the workspace to Pro', async () => {
    const summary = (await as(adminSession, 'get', '/billing').expect(200)).body;
    assert.equal(summary.price.amount, 2_500_000);
    assert.equal(summary.canSubscribe, true);

    fakePaystack({
      '/plan/': { plan_code: PLAN, amount: 2_500_000, currency: 'NGN', interval: 'monthly' },
      '/transaction/initialize': (body) => ({ authorization_url: 'https://checkout.paystack.com/x', reference: body.reference }),
      '/transaction/verify/': (_b, path) => charge({ reference: decodeURIComponent(path.split('/').pop()) }),
    });
    const { body } = await as(adminSession, 'post', '/billing/checkout').expect(200);
    assert.equal(body.authorizationUrl, 'https://checkout.paystack.com/x');
    const init = calls.find((c) => c.path === '/transaction/initialize').body;
    assert.equal(init.plan, PLAN);
    assert.equal(init.metadata.organizationId, org.id);

    const verified = (await as(adminSession, 'post', '/billing/verify').send({ reference: body.reference }).expect(200)).body;
    assert.equal(verified.billing.plan.plan, 'PRO');
    assert.equal(verified.billing.subscription.status, 'ACTIVE');
    assert.equal(verified.billing.subscription.emailToken, undefined);

    // Verifying again (or the webhook arriving) doesn't record the payment twice.
    await as(adminSession, 'post', '/billing/verify').send({ reference: body.reference }).expect(200);
    assert.equal(await prisma.payment.count(), 1);
    const stored = await prisma.organization.findUnique({ where: { id: org.id } });
    assert.equal(stored.trialEndsAt, null);
  });

  it("won't verify another workspace's payment", async () => {
    const other = await prisma.organization.create({ data: { name: 'Other' } });
    fakePaystack({ '/transaction/verify/': charge({ metadata: { organizationId: other.id } }) });
    await as(adminSession, 'post', '/billing/verify').send({ reference: 'dp_ref_1' }).expect(404);
    assert.equal(await prisma.payment.count(), 0);
  });

  it('keeps billing to workspace admins, and Enterprise out of checkout', async () => {
    const viewer = await createUser('VIEWER');
    await prisma.user.update({ where: { id: viewer.id }, data: { organizationId: org.id } });
    await as(await login(app, viewer), 'get', '/billing').expect(403);

    await prisma.organization.update({ where: { id: org.id }, data: { plan: 'ENTERPRISE' } });
    const res = await as(adminSession, 'post', '/billing/checkout').expect(422);
    assert.equal(res.body.error.code, 'ENTERPRISE_PLAN');
  });

  it('refuses webhooks with a bad signature', async () => {
    const body = JSON.stringify({ event: 'charge.success', data: charge() });
    await request(app).post('/api/v1/webhooks/paystack').set('Content-Type', 'application/json').set('x-paystack-signature', 'a'.repeat(128)).send(body).expect(401);
    await request(app).post('/api/v1/webhooks/paystack').set('Content-Type', 'application/json').send(body).expect(401);
    assert.equal(await prisma.payment.count(), 0);
  });

  it('follows the subscription through webhooks, once per event', async () => {
    await webhook({ event: 'charge.success', data: charge() }).expect(200);
    await webhook({ event: 'charge.success', data: charge() }).expect(200); // redelivery
    assert.equal(await prisma.payment.count(), 1);

    const nextMonth = new Date(Date.now() + 30 * 86400000).toISOString();
    await webhook({
      event: 'subscription.create',
      data: { id: 77, subscription_code: 'SUB_1', email_token: 'tok_1', status: 'active', amount: 2_500_000, next_payment_date: nextMonth, plan: { plan_code: PLAN, interval: 'monthly', currency: 'NGN' }, customer: { customer_code: 'CUS_1', email: admin.email } },
    }).expect(200);
    let sub = await prisma.subscription.findUnique({ where: { organizationId: org.id } });
    assert.equal(sub.subscriptionCode, 'SUB_1');

    // Disabled while still paid: keeps Pro until the period ends.
    await webhook({ event: 'subscription.disable', data: { id: 77, subscription_code: 'SUB_1', status: 'complete' } }).expect(200);
    sub = await prisma.subscription.findUnique({ where: { organizationId: org.id } });
    assert.equal(sub.status, 'NON_RENEWING');
    assert.equal((await prisma.organization.findUnique({ where: { id: org.id } })).plan, 'PRO');

    // The daily job moves it to Free once the period is over.
    await prisma.subscription.update({ where: { id: sub.id }, data: { currentPeriodEnd: new Date(Date.now() - 1000) } });
    assert.deepEqual(await billing.expireLapsed(), { expired: 1 });
    assert.equal((await prisma.organization.findUnique({ where: { id: org.id } })).plan, 'FREE');
    assert.ok(await prisma.auditLog.findFirst({ where: { action: 'billing.plan_changed', organizationId: org.id } }));
  });

  it('cancels at the end of the paid period', async () => {
    await webhook({ event: 'charge.success', data: charge() }).expect(200);
    await prisma.subscription.update({ where: { organizationId: org.id }, data: { subscriptionCode: 'SUB_2', emailToken: 'tok_2' } });
    fakePaystack({ '/subscription/disable': {}, '/plan/': { plan_code: PLAN, amount: 2_500_000, currency: 'NGN', interval: 'monthly' } });
    const { body } = await as(adminSession, 'post', '/billing/cancel').expect(200);
    assert.equal(body.subscription.status, 'NON_RENEWING');
    assert.deepEqual(calls.find((c) => c.path === '/subscription/disable').body, { code: 'SUB_2', token: 'tok_2' });
    assert.equal(body.plan.plan, 'PRO');
  });
});

describe('reports', () => {
  it('reports usage per workspace and revenue', async () => {
    const owner = await createPlatformUser(app, 'READONLY');
    const server = await prisma.server.create({ data: { organizationId: org.id, name: 'W', host: 'h', username: 'u', authType: 'PASSWORD', secretEnc: encrypt('x') } });
    const project = await prisma.project.create({ data: { organizationId: org.id, name: 'P', repoUrl: 'https://github.com/a/b.git', webhookSecretEnc: encrypt('s') } });
    const target = await prisma.target.create({ data: { projectId: project.id, serverId: server.id, name: 'T', path: '/x', preDeploy: '', postDeploy: '' } });
    for (const status of ['SUCCESS', 'SUCCESS', 'FAILED']) {
      await prisma.deployment.create({ data: { targetId: target.id, trigger: 'MANUAL', branch: 'main', status } });
    }
    await webhook({ event: 'charge.success', data: charge() }).expect(200);

    const usage = (await platform(owner, 'get', '/reports/usage').expect(200)).body;
    const acme = usage.rows.find((r) => r.organization.id === org.id);
    assert.equal(acme.deploys, 3);
    assert.equal(acme.deploysFailed, 1);
    assert.equal(acme.successRate, 67);
    assert.deepEqual(acme.revenue, [{ currency: 'NGN', amount: 2_500_000 }]);

    const revenue = (await platform(owner, 'get', '/reports/revenue').expect(200)).body;
    assert.deepEqual(revenue.mrr, [{ currency: 'NGN', amount: 2_500_000 }]);
    assert.equal(revenue.subscribers.ACTIVE, 1);
    assert.equal(revenue.perMonth.NGN.length, 12);
    assert.equal(revenue.perMonth.NGN.at(-1).amount, 2_500_000);

    await platform(owner, 'get', '/reports/usage/export').expect(403); // READONLY can't export
    await platform(owner, 'get', '/reports/usage?from=2026-02-01&to=2026-01-01').expect(400);
  });
});

describe('read-only support access', () => {
  let support;
  let project;

  beforeEach(async () => {
    support = await createPlatformUser(app, 'SUPPORT');
    project = await prisma.project.create({ data: { organizationId: org.id, name: 'Shop', repoUrl: 'https://github.com/a/b.git', webhookSecretEnc: encrypt('s') } });
    await prisma.project.create({ data: { organizationId: (await prisma.organization.create({ data: { name: 'Elsewhere' } })).id, name: 'Hidden', repoUrl: 'https://github.com/a/c.git', webhookSecretEnc: encrypt('s') } });
  });

  const open = async (session = support) =>
    (await platform(session, 'post', `/organizations/${org.id}/support-sessions`).send({ reason, minutes: 30 }).expect(201)).body;
  const viewing = (token, method, url) => as(support, method, url).set('X-Support-Session', token);

  it('shows the workspace as a viewer would, and audits it', async () => {
    const { token, session } = await open();
    assert.ok(token.startsWith('dpss_'));
    assert.equal(session.organization.id, org.id);

    const me = (await viewing(token, 'get', '/auth/me').expect(200)).body;
    assert.equal(me.organizationId, org.id);
    assert.equal(me.role, 'VIEWER');
    assert.equal(me.platformRole, null);
    assert.equal(me.supportSession.organizationName, 'Acme');

    const projects = (await viewing(token, 'get', '/projects').expect(200)).body;
    const names = (projects.projects ?? projects.items ?? projects).map((p) => p.name);
    assert.deepEqual(names, ['Shop']);

    const started = await prisma.auditLog.findFirst({ where: { action: 'platform.support_session_started' } });
    assert.equal(started.organizationId, org.id);
    assert.equal(started.details.reason, reason);
  });

  it('refuses every change and every admin-only read', async () => {
    const { token } = await open();
    const res = await viewing(token, 'patch', `/projects/${project.id}`).send({ name: 'Changed' }).expect(403);
    assert.equal(res.body.error.code, 'SUPPORT_SESSION_READ_ONLY');
    await viewing(token, 'get', '/api-tokens').expect(403);
    await viewing(token, 'get', '/billing').expect(403);
    await viewing(token, 'get', '/platform/overview').expect(403);
    assert.equal((await prisma.project.findUnique({ where: { id: project.id } })).name, 'Shop');
  });

  it('ends on request, and only works for the staff member who opened it', async () => {
    const { token } = await open();
    const other = await createPlatformUser(app, 'SUPPORT');
    const res = await as(other, 'get', '/auth/me').set('X-Support-Session', token).expect(401);
    assert.equal(res.body.error.code, 'SUPPORT_SESSION_ENDED');

    await viewing(token, 'post', '/support-session/end').expect(200);
    await viewing(token, 'get', '/projects').expect(401);
    assert.ok(await prisma.auditLog.findFirst({ where: { action: 'platform.support_session_ended', organizationId: org.id } }));
  });

  it('expires, and is not for READONLY staff', async () => {
    const { token, session } = await open();
    await prisma.supportSession.update({ where: { id: session.id }, data: { expiresAt: new Date(Date.now() - 1000) } });
    await viewing(token, 'get', '/projects').expect(401);

    const ro = await createPlatformUser(app, 'READONLY');
    await platform(ro, 'post', `/organizations/${org.id}/support-sessions`).send({ reason }).expect(403);
  });

  it('shows sessions on the workspace detail page for the platform team', async () => {
    await open();
    const detail = (await platform(support, 'get', `/organizations/${org.id}`).expect(200)).body;
    assert.equal(detail.supportSessions.length, 1);
    assert.equal(detail.supportSessions[0].active, true);
    assert.ok('billing' in detail);
  });
});
