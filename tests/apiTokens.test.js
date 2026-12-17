require('./setup');
const { after, beforeEach, describe, it } = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');
const { createApp } = require('../index');
const prisma = require('../models/prisma');
const { closeConnections } = require('../utils/connections');
const { encrypt } = require('../utils/crypto');
const { hashToken } = require('../services/apiToken.service');
const { createUser, login, resetDb } = require('./helpers');

const app = createApp();

let admin;
let adminUser;
let viewer;
let project;
let target;

after(closeConnections);

const as = (session, method, url) => session.agent[method](`/api/v1${url}`).set('X-CSRF-Token', session.csrf);
// A CI client: no cookies, no CSRF header, only the token.
const withToken = (token, method, url) => request(app)[method](`/api/v1${url}`).set('Authorization', `Bearer ${token}`);

async function createToken(body = { name: 'CI', scope: 'deploy:write' }) {
  return (await as(admin, 'post', '/api-tokens').send(body).expect(201)).body;
}

beforeEach(async () => {
  await resetDb();
  adminUser = await createUser('ADMIN');
  admin = await login(app, adminUser);
  viewer = await login(app, await createUser('VIEWER'));
  const server = await prisma.server.create({
    data: { name: 'Web 1', host: '10.0.0.1', username: 'deploy', authType: 'PASSWORD', secretEnc: encrypt('x') },
  });
  project = await prisma.project.create({
    data: { name: 'Shop', repoUrl: 'https://github.com/acme/shop.git', webhookSecretEnc: encrypt('s') },
  });
  target = await prisma.target.create({
    data: { projectId: project.id, serverId: server.id, name: 'Production', path: '/var/www/shop', preDeploy: '', postDeploy: '' },
  });
});

describe('managing API tokens', () => {
  it('shows the token once and stores only its hash', async () => {
    const created = await createToken({ name: 'GitHub Actions', scope: 'deploy:write', expiresInDays: 30 });

    assert.match(created.token, /^dp_live_[A-Za-z0-9_-]{43}$/);
    assert.ok(created.token.startsWith(created.prefix));
    assert.equal(created.scope, 'deploy:write');
    assert.ok(new Date(created.expiresAt) > new Date());

    const row = await prisma.apiToken.findUnique({ where: { id: created.id } });
    assert.equal(row.tokenHash, hashToken(created.token));
    assert.ok(!JSON.stringify(row).includes(created.token));

    const { body } = await as(admin, 'get', '/api-tokens').expect(200);
    assert.equal(body.items.length, 1);
    assert.equal(body.items[0].token, undefined);
    assert.equal(body.items[0].tokenHash, undefined);
    assert.equal(await prisma.auditLog.count({ where: { action: 'api_token.created' } }), 1);
  });

  it('is for admins only', async () => {
    await as(viewer, 'get', '/api-tokens').expect(403);
    await as(viewer, 'post', '/api-tokens').send({ name: 'x' }).expect(403);
  });

  it('validates the request', async () => {
    await as(admin, 'post', '/api-tokens').send({ name: '' }).expect(400);
    await as(admin, 'post', '/api-tokens').send({ name: 'x', scope: 'admin' }).expect(400);
    await as(admin, 'post', '/api-tokens').send({ name: 'x', expiresInDays: 5 }).expect(400);
  });
});

describe('calling the API with a token', () => {
  it('lists projects without cookies or CSRF header', async () => {
    const { token } = await createToken({ name: 'reader', scope: 'deploy:read' });
    const { body } = await withToken(token, 'get', '/projects').expect(200);
    assert.equal(body.items[0].id, project.id);
  });

  it('starts a deploy with a write token and records the token in the audit log', async () => {
    const { token, id } = await createToken();
    const res = await withToken(token, 'post', `/projects/${project.id}/deploy`).send({ branch: 'main' }).expect(202);
    assert.equal(res.body.started.length, 1);

    const deployment = await prisma.deployment.findFirst({ where: { targetId: target.id } });
    assert.equal(deployment.triggeredById, adminUser.id);
    const entry = await prisma.auditLog.findFirst({ where: { action: 'deploy.started' } });
    assert.equal(entry.details.apiTokenId, id);
  });

  it('refuses to deploy with a read token', async () => {
    const { token } = await createToken({ name: 'reader', scope: 'deploy:read' });
    await withToken(token, 'post', `/projects/${project.id}/deploy`).send({}).expect(403);
  });

  it('never gives admin rights, even when an admin created it', async () => {
    const { token } = await createToken();
    await withToken(token, 'post', '/projects').send({ name: 'X', repoUrl: 'https://github.com/a/b.git' }).expect(403);
    await withToken(token, 'get', '/api-tokens').expect(403);
  });

  it('cannot be used on account and admin endpoints', async () => {
    const { token } = await createToken();
    for (const url of ['/auth/me', '/users', '/notifications/channels', '/platform/overview']) {
      const res = await withToken(token, 'get', url);
      assert.equal(res.status, 403, url);
      assert.equal(res.body.error.code, 'API_TOKEN_NOT_ALLOWED', url);
    }
  });

  it('follows its creator: demoted to viewer means read only, deactivated means rejected', async () => {
    const { token } = await createToken();
    await prisma.user.update({ where: { id: adminUser.id }, data: { role: 'VIEWER' } });
    await withToken(token, 'post', `/projects/${project.id}/deploy`).send({}).expect(403);
    await withToken(token, 'get', '/projects').expect(200);

    await prisma.user.update({ where: { id: adminUser.id }, data: { isActive: false } });
    const res = await withToken(token, 'get', '/projects').expect(401);
    assert.equal(res.body.error.code, 'API_TOKEN_INVALID');
  });

  it('stops working at once when revoked', async () => {
    const { token, id } = await createToken();
    await withToken(token, 'get', '/projects').expect(200);
    await as(admin, 'delete', `/api-tokens/${id}`).expect(204);
    const res = await withToken(token, 'get', '/projects').expect(401);
    assert.equal(res.body.error.code, 'API_TOKEN_INVALID');
    assert.equal(await prisma.auditLog.count({ where: { action: 'api_token.revoked' } }), 1);
  });

  it('stops working once expired', async () => {
    const { token, id } = await createToken();
    await prisma.apiToken.update({ where: { id }, data: { expiresAt: new Date(Date.now() - 1000) } });
    const res = await withToken(token, 'get', '/projects').expect(401);
    assert.equal(res.body.error.code, 'API_TOKEN_EXPIRED');
  });

  it('rejects an unknown token', async () => {
    await withToken('dp_live_notarealtoken', 'get', '/projects').expect(401);
  });

  it('records when it was last used', async () => {
    const { token, id } = await createToken();
    await withToken(token, 'get', '/projects').expect(200);
    // lastUsedAt is written without waiting for it.
    let row;
    for (let i = 0; i < 20 && !row?.lastUsedAt; i++) {
      await new Promise((r) => setTimeout(r, 50));
      row = await prisma.apiToken.findUnique({ where: { id } });
    }
    assert.ok(row.lastUsedAt);
  });
});
