require('./setup');
const { after, beforeEach, describe, it } = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');
const { createApp } = require('../index');
const prisma = require('../models/prisma');
const { closeConnections } = require('../utils/connections');
const broadcastService = require('../services/broadcast.service');
const featureFlags = require('../services/featureFlag.service');
const settings = require('../services/platformSettings.service');
const { createPlatformUser, createUser, login, resetDb } = require('./helpers');

const app = createApp();
after(closeConnections);

const platform = (s, method, url) => s.agent[method](`/api/v1/platform${url}`).set('X-CSRF-Token', s.csrf);
const as = (s, method, url) => s.agent[method](`/api/v1${url}`).set('X-CSRF-Token', s.csrf);
const reason = 'Planned maintenance window';

let owner;
let acme;
let globex;
let acmeAdmin;
let globexAdmin;

async function member(role, org, extra = {}) {
  const u = await createUser(role);
  return prisma.user.update({ where: { id: u.id }, data: { organizationId: org.id, isEmailVerified: true, ...extra } });
}

beforeEach(async () => {
  await resetDb();
  owner = await createPlatformUser(app, 'OWNER');
  acme = await prisma.organization.create({ data: { name: 'Acme', slug: 'acme', plan: 'PRO' } });
  globex = await prisma.organization.create({ data: { name: 'Globex', slug: 'globex', plan: 'FREE' } });
  acmeAdmin = await member('ADMIN', acme);
  globexAdmin = await member('ADMIN', globex);
});

describe('announcements', () => {
  it('shows a live banner to its audience only, and lets people dismiss it', async () => {
    const { body } = await platform(owner, 'post', '/announcements')
      .send({ title: 'Maintenance Saturday', body: 'Deploys pause 02:00-04:00 UTC.', severity: 'WARNING', audienceType: 'PLANS', audience: ['PRO'], reason })
      .expect(201);
    assert.equal(body.announcement.status, 'live');

    const acmeSession = await login(app, acmeAdmin);
    const globexSession = await login(app, globexAdmin);
    const seen = (await as(acmeSession, 'get', '/announcements').expect(200)).body.announcements;
    assert.deepEqual(seen.map((a) => a.title), ['Maintenance Saturday']);
    assert.equal((await as(globexSession, 'get', '/announcements').expect(200)).body.announcements.length, 0);

    await as(acmeSession, 'post', `/announcements/${body.announcement.id}/dismiss`).expect(200);
    assert.equal((await as(acmeSession, 'get', '/announcements').expect(200)).body.announcements.length, 0);

    const audit = await prisma.auditLog.findFirst({ where: { action: 'platform.announcement_created' } });
    assert.equal(audit.isPlatformAction, true);
    assert.equal(audit.details.reason, reason);
  });

  it('hides scheduled, ended and archived banners, and refuses dismissing a fixed one', async () => {
    const hour = 60 * 60 * 1000;
    const make = (extra) =>
      platform(owner, 'post', '/announcements').send({ title: 'Notice', body: 'x', reason, ...extra }).expect(201);
    await make({ startsAt: new Date(Date.now() + hour) });
    await make({ startsAt: new Date(Date.now() - 2 * hour), endsAt: new Date(Date.now() - hour) });
    const archived = (await make({})).body.announcement;
    await platform(owner, 'post', `/announcements/${archived.id}/archive`).send({ reason }).expect(200);
    const fixed = (await make({ title: 'Security notice', dismissible: false, severity: 'CRITICAL' })).body.announcement;

    const s = await login(app, acmeAdmin);
    const seen = (await as(s, 'get', '/announcements').expect(200)).body.announcements;
    assert.deepEqual(seen.map((a) => a.title), ['Security notice']);
    await as(s, 'post', `/announcements/${fixed.id}/dismiss`).expect(400);

    const list = (await platform(owner, 'get', '/announcements?status=scheduled').expect(200)).body;
    assert.equal(list.total, 1);
  });

  it('checks the time window and the audience', async () => {
    await platform(owner, 'post', '/announcements')
      .send({ title: 'Bad window', body: 'x', startsAt: '2027-01-02', endsAt: '2027-01-01', reason })
      .expect(400);
    await platform(owner, 'post', '/announcements')
      .send({ title: 'Nobody', body: 'x', audienceType: 'WORKSPACES', audience: [], reason })
      .expect(400);
    await platform(owner, 'post', '/announcements')
      .send({ title: 'Unknown', body: 'x', audienceType: 'WORKSPACES', audience: ['cjld2cjxh0000qzrmn831i7rn'], reason })
      .expect(400);
  });

  it('only lets platform owners publish', async () => {
    const support = await createPlatformUser(app, 'SUPPORT');
    await platform(support, 'post', '/announcements').send({ title: 'Hello', body: 'x', reason }).expect(403);
    await platform(support, 'get', '/announcements').expect(200);
  });
});

describe('email broadcasts', () => {
  it('previews, queues and sends to active verified admins of the audience', async () => {
    await member('VIEWER', acme); // not an admin
    await member('ADMIN', acme, { isEmailVerified: false }); // not verified
    const preview = (await platform(owner, 'post', '/broadcasts/preview').send({ audienceType: 'WORKSPACES', audience: [acme.id] }).expect(200)).body;
    assert.equal(preview.workspaces, 1);
    assert.equal(preview.recipients, 1);

    const { body } = await platform(owner, 'post', '/broadcasts')
      .send({ subject: 'New region', body: 'We now deploy from eu-west too.', audienceType: 'WORKSPACES', audience: [acme.id], reason })
      .expect(201);
    assert.equal(body.broadcast.status, 'QUEUED');
    assert.equal(body.broadcast.recipients, 1);

    const result = await broadcastService.send(body.broadcast.id);
    assert.deepEqual(result, { sent: 1, failed: 0 });
    const stored = await prisma.broadcast.findUnique({ where: { id: body.broadcast.id } });
    assert.equal(stored.status, 'SENT');
    assert.ok(stored.finishedAt);

    // A second job for the same broadcast sends nothing.
    assert.deepEqual(await broadcastService.send(body.broadcast.id), { skipped: true });
  });

  it('skips suspended workspaces and refuses an audience with nobody in it', async () => {
    await prisma.organization.update({ where: { id: globex.id }, data: { isActive: false } });
    const preview = (await platform(owner, 'post', '/broadcasts/preview').send({ audienceType: 'ALL' }).expect(200)).body;
    assert.equal(preview.workspaces, 1);
    await platform(owner, 'post', '/broadcasts')
      .send({ subject: 'Hi', body: 'Hello there everyone.', audienceType: 'PLANS', audience: ['ENTERPRISE'], reason })
      .expect(400);
  });
});

describe('support inbox', () => {
  const contact = (body) => request(app).post('/api/v1/contact').send(body);

  it('stores contact-form messages, linked to the sender account', async () => {
    await contact({ name: 'Ann', email: acmeAdmin.email.toUpperCase(), subject: 'Billing', message: 'Invoice please' }).expect(200);
    const list = (await platform(owner, 'get', '/support?status=OPEN').expect(200)).body;
    assert.equal(list.total, 1);
    assert.equal(list.counts.OPEN, 1);
    assert.equal(list.messages[0].organization.id, acme.id);
  });

  it('validates the form and limits how often one address can send', async () => {
    await contact({ name: 'Ann', email: 'not-an-email', message: 'x' }).expect(400);
    await contact({ name: 'Ann', email: 'ann@example.com' }).expect(400);
    // The two bad requests count too: 5 per hour in all.
    for (let i = 0; i < 3; i += 1) await contact({ name: 'Ann', email: 'ann@example.com', message: `m${i}` }).expect(200);
    await contact({ name: 'Ann', email: 'ann@example.com', message: 'one more' }).expect(429);
  });

  it('assigns, notes, replies and closes, keeping a history', async () => {
    await contact({ name: 'Bob', email: 'bob@example.com', message: 'Help with deploys' }).expect(200);
    const support = await createPlatformUser(app, 'SUPPORT');
    const id = (await platform(support, 'get', '/support').expect(200)).body.messages[0].id;

    await platform(support, 'patch', `/support/${id}`).send({ assignedToId: acmeAdmin.id }).expect(400); // not staff
    await platform(support, 'patch', `/support/${id}`).send({ assignedToId: support.user.id }).expect(200);
    await platform(support, 'post', `/support/${id}/notes`).send({ body: 'Probably a key issue' }).expect(201);
    const { body } = await platform(support, 'post', `/support/${id}/reply`).send({ body: 'Try re-adding the key.', close: true }).expect(200);

    assert.equal(body.message.status, 'CLOSED');
    assert.deepEqual(body.message.events.map((e) => e.kind), ['ASSIGN', 'NOTE', 'REPLY', 'STATUS']);
    assert.equal(await prisma.auditLog.count({ where: { action: { startsWith: 'platform.support_' } } }), 3);
  });

  it('keeps READONLY staff to reading', async () => {
    await contact({ name: 'Bob', email: 'bob@example.com', message: 'Hello' }).expect(200);
    const ro = await createPlatformUser(app, 'READONLY');
    const id = (await platform(ro, 'get', '/support').expect(200)).body.messages[0].id;
    await platform(ro, 'get', `/support/${id}`).expect(200);
    await platform(ro, 'post', `/support/${id}/notes`).send({ body: 'x' }).expect(403);
  });
});

describe('feature flags', () => {
  it('turns a feature off for everyone, and back on for one workspace', async () => {
    const acmeSession = await login(app, acmeAdmin);
    const globexSession = await login(app, globexAdmin);
    const tokenBody = { name: 'CI', scope: 'deploy:read' };
    await as(acmeSession, 'post', '/api-tokens').send(tokenBody).expect(201);

    await platform(owner, 'put', '/feature-flags/api_tokens').send({ enabled: false, reason }).expect(200);
    const res = await as(acmeSession, 'post', '/api-tokens').send(tokenBody).expect(422);
    assert.equal(res.body.error.code, 'FEATURE_DISABLED');

    await platform(owner, 'put', `/feature-flags/api_tokens/organizations/${acme.id}`).send({ enabled: true, reason }).expect(200);
    await as(acmeSession, 'post', '/api-tokens').send(tokenBody).expect(201);
    await as(globexSession, 'post', '/api-tokens').send(tokenBody).expect(422);
    assert.equal((await as(globexSession, 'get', '/workspace/features').expect(200)).body.features.api_tokens, false);

    // Removing the override puts Acme back on the platform value.
    await platform(owner, 'put', `/feature-flags/api_tokens/organizations/${acme.id}`).send({ enabled: null, reason }).expect(200);
    assert.equal(await featureFlags.isEnabled('api_tokens', acme.id), false);

    const flags = (await platform(owner, 'get', '/feature-flags').expect(200)).body.flags;
    assert.equal(flags.find((f) => f.key === 'api_tokens').enabled, false);
    assert.equal(await prisma.auditLog.count({ where: { action: { startsWith: 'platform.flag_' } } }), 3);
  });

  it('switches off AI features even on a plan that has them', async () => {
    const planService = require('../services/plan.service');
    await planService.assertFeature(acme.id, 'aiFeatures');
    await platform(owner, 'put', '/feature-flags/ai_assistant').send({ enabled: false, reason }).expect(200);
    await assert.rejects(planService.assertFeature(acme.id, 'aiFeatures'), { code: 'FEATURE_DISABLED' });
  });

  it('refuses unknown flags', async () => {
    await platform(owner, 'put', '/feature-flags/no_such_flag').send({ enabled: false, reason }).expect(404);
  });
});

describe('platform settings', () => {
  const register = (email) =>
    request(app).post('/api/v1/auth/register').send({ name: 'New Person', email, password: 'SecurePassword123!' });

  it('closes and reopens sign-up', async () => {
    assert.equal((await request(app).get('/api/v1/auth/registration').expect(200)).body.mode, 'open');
    await platform(owner, 'put', '/settings/registrationMode').send({ value: 'invite_only', reason }).expect(200);
    assert.equal((await request(app).get('/api/v1/auth/registration').expect(200)).body.mode, 'invite_only');
    const res = await register('new@example.com').expect(403);
    assert.equal(res.body.error.code, 'REGISTRATION_INVITE_ONLY');

    await platform(owner, 'put', '/settings/registrationMode').send({ value: 'open', reason }).expect(200);
    await register('new@example.com').expect(201);
  });

  it('blocks extra email domains, subdomains included', async () => {
    await platform(owner, 'put', '/settings/blockedEmailDomains').send({ value: ['Spam.example'], reason }).expect(200);
    const res = await register('x@mail.spam.example').expect(400);
    assert.equal(res.body.error.code, 'EMAIL_DOMAIN_BLOCKED');
    await register('x@example.org').expect(201);
  });

  it('validates values and changes rate limits', async () => {
    await platform(owner, 'put', '/settings/registrationMode').send({ value: 'sometimes', reason }).expect(400);
    await platform(owner, 'put', '/settings/rateLimits').send({ value: { login: 0 }, reason }).expect(400);
    await platform(owner, 'put', '/settings/nope').send({ value: 1, reason }).expect(404);

    const limits = { login: 2, forgotPassword: 5, register: 10, mfa: 20, api: 300 };
    await platform(owner, 'put', '/settings/rateLimits').send({ value: limits, reason }).expect(200);
    const attempt = () => request(app).post('/api/v1/auth/login').send({ email: 'ghost@example.com', password: 'wrong-password' });
    await attempt().expect(401);
    await attempt().expect(401);
    await attempt().expect(429);

    const listed = (await platform(owner, 'get', '/settings').expect(200)).body.settings;
    assert.deepEqual(listed.find((s) => s.key === 'rateLimits').value, limits);
    assert.equal(listed.find((s) => s.key === 'registrationMode').isDefault, true);
    assert.equal(await settings.get('rateLimits').then((v) => v.login), 2);
  });
});
