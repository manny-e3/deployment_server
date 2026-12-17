require('./setup');
const { after, beforeEach, describe, it } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { createApp } = require('../index');
const prisma = require('../models/prisma');
const { closeConnections } = require('../utils/connections');
const { createPlatformUser, createUser, login, resetDb } = require('./helpers');

const app = createApp();
after(closeConnections);

const as = (s, method, url) => s.agent[method](`/api/v1${url}`).set('X-CSRF-Token', s.csrf);
const platform = (s, method, url) => as(s, method, `/platform${url}`);
const DAY = 86_400_000;

let staff;
let late;
let leaving;
let paying;

const sub = (organizationId, data) =>
  prisma.subscription.create({
    data: {
      organizationId,
      plan: 'PRO',
      amount: 500000,
      currency: 'NGN',
      interval: 'monthly',
      subscriptionCode: `SUB_${crypto.randomUUID()}`,
      emailToken: 'secret-email-token',
      customerCode: 'CUS_secret',
      ...data,
    },
  });

beforeEach(async () => {
  await resetDb();
  staff = await createPlatformUser(app, 'READONLY');
  late = await prisma.organization.create({ data: { name: 'Late Ltd', plan: 'PRO' } });
  leaving = await prisma.organization.create({ data: { name: 'Leaving Co', plan: 'PRO' } });
  paying = await prisma.organization.create({ data: { name: 'Paying Inc', plan: 'PRO' } });
  await prisma.organization.create({ data: { name: 'Trial Co', plan: 'TRIAL', trialEndsAt: new Date(Date.now() + 3 * DAY) } });
  await prisma.organization.create({ data: { name: 'Long Trial', plan: 'TRIAL', trialEndsAt: new Date(Date.now() + 12 * DAY) } });

  await sub(late.id, { status: 'PAST_DUE', currentPeriodEnd: new Date(Date.now() - DAY) });
  await sub(leaving.id, { status: 'NON_RENEWING', currentPeriodEnd: new Date(Date.now() + 5 * DAY), cancelledAt: new Date() });
  await sub(paying.id, { status: 'ACTIVE', currentPeriodEnd: new Date(Date.now() + 20 * DAY) });
  await prisma.payment.createMany({
    data: [
      { organizationId: paying.id, reference: 'ref-ok-1', amount: 500000, currency: 'NGN', status: 'SUCCESS', plan: 'PRO', paidAt: new Date() },
      { organizationId: late.id, reference: 'ref-fail-1', amount: 500000, currency: 'NGN', status: 'FAILED', plan: 'PRO' },
    ],
  });
});

describe('platform billing', () => {
  it('shows what needs attention, without Paystack codes', async () => {
    const { body } = await platform(staff, 'get', '/billing/overview').expect(200);
    assert.deepEqual(body.counts, { ACTIVE: 1, NON_RENEWING: 1, PAST_DUE: 1, CANCELLED: 0 });
    assert.equal(body.attention, 1);
    assert.equal(body.failedPayments30d, 1);
    assert.deepEqual(body.collected30d, [{ currency: 'NGN', amount: 500000, payments: 1 }]);

    assert.equal(body.pastDue[0].organization.name, 'Late Ltd');
    // Moves to Free 7 days after the period it didn't pay for.
    const expected = new Date(body.pastDue[0].currentPeriodEnd).getTime() + 7 * DAY;
    assert.equal(new Date(body.pastDue[0].dropsToFreeAt).getTime(), expected);
    assert.equal(body.endingSoon[0].organization.name, 'Leaving Co');
    assert.deepEqual(body.trialsEnding.map((t) => t.organization.name), ['Trial Co']);

    const text = JSON.stringify(body);
    for (const secret of ['secret-email-token', 'CUS_secret', 'SUB_']) assert.ok(!text.includes(secret), secret);
  });

  it('lists subscriptions and payments with filters', async () => {
    const all = await platform(staff, 'get', '/billing/subscriptions').expect(200);
    assert.equal(all.body.total, 3);
    assert.ok(!JSON.stringify(all.body).includes('secret-email-token'));

    const lateOnly = await platform(staff, 'get', '/billing/subscriptions?status=PAST_DUE').expect(200);
    assert.deepEqual(lateOnly.body.subscriptions.map((s) => s.organization.name), ['Late Ltd']);
    const search = await platform(staff, 'get', '/billing/subscriptions?search=Paying').expect(200);
    assert.equal(search.body.total, 1);

    const failed = await platform(staff, 'get', '/billing/payments?status=FAILED').expect(200);
    assert.deepEqual(failed.body.payments.map((p) => p.reference), ['ref-fail-1']);
    const byOrg = await platform(staff, 'get', `/billing/payments?organizationId=${paying.id}`).expect(200);
    assert.equal(byOrg.body.total, 1);
  });

  it('is for platform staff only', async () => {
    const admin = await login(app, await createUser('ADMIN'));
    await platform(admin, 'get', '/billing/overview').expect(403);
    await platform(admin, 'get', '/billing/payments').expect(403);
  });
});

describe('support access across workspaces', () => {
  it('filters sessions by staff member and by active or ended', async () => {
    const support = await createPlatformUser(app, 'SUPPORT');
    const other = await createPlatformUser(app, 'SUPPORT');
    const reason = 'Customer ticket 9001 about deploys';
    await platform(support, 'post', `/organizations/${late.id}/support-sessions`).send({ reason }).expect(201);
    const { session } = (await platform(other, 'post', `/organizations/${paying.id}/support-sessions`).send({ reason }).expect(201)).body;
    await platform(other, 'post', `/support-sessions/${session.id}/end`).expect(200);

    const mine = await platform(staff, 'get', `/support-sessions?staffId=${support.user.id}`).expect(200);
    assert.deepEqual(mine.body.sessions.map((s) => s.organization.name), ['Late Ltd']);
    const active = await platform(staff, 'get', '/support-sessions?active=true').expect(200);
    assert.equal(active.body.total, 1);
    const ended = await platform(staff, 'get', '/support-sessions?active=false').expect(200);
    assert.deepEqual(ended.body.sessions.map((s) => s.organization.name), ['Paying Inc']);
  });
});

describe('public pricing', () => {
  it('serves the plans without signing in', async () => {
    const request = require('supertest');
    const { body } = await request(app).get('/api/v1/pricing').expect(200);
    assert.equal(body.trialDays, 14);
    assert.equal(body.plans.FREE.projects, 3);
    assert.equal(body.plans.ENTERPRISE.projects, null);
    assert.ok('proPrice' in body);
  });
});
