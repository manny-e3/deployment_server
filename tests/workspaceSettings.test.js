require('./setup');
const { after, beforeEach, describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { createApp } = require('../index');
const prisma = require('../models/prisma');
const { closeConnections } = require('../utils/connections');
const { encrypt } = require('../utils/crypto');
const { autoRollback } = require('../jobs/deploy.job');
const { purgeWorkspaceLogs } = require('../services/retention.service');
const { createUser, enableMfa, login, loginWithMfa, resetDb } = require('./helpers');

const app = createApp();
after(closeConnections);

const as = (session, method, url) => session.agent[method](`/api/v1${url}`).set('X-CSRF-Token', session.csrf);
const DAY = 86_400_000;

let org;
let adminUser;
let admin;
let viewerUser;
let viewer;
let project;
let prod;
let staging;

async function member(role) {
  const user = await createUser(role);
  return prisma.user.update({ where: { id: user.id }, data: { organizationId: org.id } });
}

const setSettings = (settings) => prisma.organization.update({ where: { id: org.id }, data: { settings } });

beforeEach(async () => {
  await resetDb();
  org = await prisma.organization.create({ data: { name: 'Acme', plan: 'PRO' } });
  adminUser = await member('ADMIN');
  admin = await login(app, adminUser);
  viewerUser = await member('VIEWER');
  viewer = await login(app, viewerUser);
  const server = await prisma.server.create({
    data: { organizationId: org.id, name: 'Web 1', host: '10.0.0.1', username: 'deploy', authType: 'PASSWORD', secretEnc: encrypt('x') },
  });
  project = await prisma.project.create({
    data: { organizationId: org.id, name: 'Shop', repoUrl: 'https://github.com/acme/shop.git', webhookSecretEnc: encrypt('s') },
  });
  const t = { projectId: project.id, serverId: server.id, preDeploy: '', postDeploy: '' };
  prod = await prisma.target.create({ data: { ...t, name: 'Production', path: '/var/www/shop' } });
  staging = await prisma.target.create({ data: { ...t, name: 'Staging', path: '/var/www/shop-staging' } });
});

describe('reading and saving workspace settings', () => {
  it('returns defaults, the workspace and the server ceilings', async () => {
    const { body } = await as(viewer, 'get', '/workspace/settings').expect(200);
    assert.equal(body.workspace.name, 'Acme');
    assert.equal(body.settings.requireMfa, false);
    assert.equal(body.settings.maxConcurrentDeploys, null);
    assert.ok(body.ceilings.maxConcurrentDeploys >= 1);
    assert.ok(body.ceilings.deployTimeoutMin >= 1);
    assert.ok(body.ceilings.logRetentionDays >= 1);
  });

  it('lets an admin rename the workspace and change settings, and audits it', async () => {
    const { body } = await as(admin, 'patch', '/workspace/settings')
      .send({ name: 'Acme Ltd', settings: { maxConcurrentDeploys: 2, autoRollback: true, logRetentionDays: 7 } })
      .expect(200);
    assert.equal(body.workspace.name, 'Acme Ltd');
    assert.equal(body.settings.maxConcurrentDeploys, 2);
    assert.equal(body.settings.autoRollback, true);
    // A partial update keeps what was saved before.
    await as(admin, 'patch', '/workspace/settings').send({ settings: { autoRollback: false } }).expect(200);
    const row = await prisma.organization.findUnique({ where: { id: org.id } });
    assert.equal(row.settings.maxConcurrentDeploys, 2);
    assert.equal(row.settings.autoRollback, false);
    const entry = await prisma.auditLog.findFirst({ where: { action: 'workspace.settings_updated' } });
    assert.ok(entry);
  });

  it('is for admins only', async () => {
    await as(viewer, 'patch', '/workspace/settings').send({ settings: { autoRollback: true } }).expect(403);
  });

  it('rejects unknown keys and values above the server ceiling', async () => {
    await as(admin, 'patch', '/workspace/settings').send({ settings: { telemetryInterval: 5 } }).expect(400);
    const { body } = await as(admin, 'get', '/workspace/settings').expect(200);
    const res = await as(admin, 'patch', '/workspace/settings')
      .send({ settings: { deployTimeoutMin: body.ceilings.deployTimeoutMin + 1 } });
    assert.ok([400, 422].includes(res.status), `got ${res.status}`);
  });
});

describe('required two-factor sign-in', () => {
  it('cannot be turned on by an admin without 2FA', async () => {
    const res = await as(admin, 'patch', '/workspace/settings').send({ settings: { requireMfa: true } });
    assert.equal(res.status, 400);
    assert.match(JSON.stringify(res.body.error), /two-factor/i);
  });

  it('blocks members without 2FA from everything but /auth', async () => {
    const secret = await enableMfa(adminUser);
    const mfaAdmin = await loginWithMfa(app, adminUser, secret);
    await as(mfaAdmin, 'patch', '/workspace/settings').send({ settings: { requireMfa: true } }).expect(200);

    const blocked = await as(viewer, 'get', '/projects').expect(403);
    assert.equal(blocked.body.error.code, 'WORKSPACE_MFA_REQUIRED');
    const me = await as(viewer, 'get', '/auth/me').expect(200);
    assert.equal(me.body.mfaRequiredByWorkspace, true);
    // The admin with 2FA carries on.
    await as(mfaAdmin, 'get', '/projects').expect(200);
  });
});

describe('enforcement', () => {
  it('keeps production on protected branches, but not other targets', async () => {
    await setSettings({ protectedBranches: true });
    const res = await as(admin, 'post', `/projects/${project.id}/deploy`)
      .send({ targetIds: [prod.id], branch: 'feature/x' })
      .expect(422);
    assert.equal(res.body.error.code, 'BRANCH_NOT_ALLOWED');
    await as(admin, 'post', `/projects/${project.id}/deploy`).send({ targetIds: [staging.id], branch: 'feature/x' }).expect(202);
    await as(admin, 'post', `/projects/${project.id}/deploy`).send({ targetIds: [prod.id], branch: 'release/1.2' }).expect(202);
  });

  it('caps deploys running at once at the workspace limit', async () => {
    await setSettings({ maxConcurrentDeploys: 1 });
    await prisma.deployment.create({ data: { targetId: staging.id, trigger: 'MANUAL', status: 'RUNNING', branch: 'main' } });
    const res = await as(admin, 'post', `/projects/${project.id}/deploy`).send({ targetIds: [prod.id], branch: 'main' });
    assert.equal(res.status, 422);
  });

  it('signs a session out at refresh after the idle time', async () => {
    await setSettings({ sessionIdleMinutes: 5 });
    await prisma.refreshToken.updateMany({ where: { userId: viewerUser.id }, data: { createdAt: new Date(Date.now() - DAY) } });
    const res = await as(viewer, 'post', '/auth/refresh').expect(401);
    assert.equal(res.body.error.code, 'SESSION_IDLE');
  });

  it('rolls back to the last good commit when a deploy fails', async () => {
    await setSettings({ autoRollback: true });
    const good = await prisma.deployment.create({
      data: { targetId: prod.id, trigger: 'MANUAL', status: 'SUCCESS', branch: 'main', commitSha: 'a'.repeat(40) },
    });
    const failed = await prisma.deployment.create({ data: { targetId: prod.id, trigger: 'MANUAL', status: 'FAILED', branch: 'main' } });
    const started = await autoRollback(failed, project);
    assert.ok(started);
    const row = await prisma.deployment.findUnique({ where: { id: started.id } });
    assert.equal(row.trigger, 'ROLLBACK');
    assert.equal(row.requestedSha, good.commitSha);
    assert.equal(await prisma.auditLog.count({ where: { action: 'deploy.auto_rollback' } }), 1);
  });

  it('deletes deploy logs sooner for workspaces with a shorter retention', async () => {
    await setSettings({ logRetentionDays: 7 });
    const d = await prisma.deployment.create({ data: { targetId: prod.id, trigger: 'MANUAL', status: 'SUCCESS', branch: 'main' } });
    await prisma.deploymentLog.createMany({
      data: [
        { deploymentId: d.id, seq: 1, stream: 'STDOUT', line: 'old', createdAt: new Date(Date.now() - 10 * DAY) },
        { deploymentId: d.id, seq: 2, stream: 'STDOUT', line: 'new' },
      ],
    });
    assert.equal(await purgeWorkspaceLogs(30), 1);
    const left = await prisma.deploymentLog.findMany({ where: { deploymentId: d.id } });
    assert.deepEqual(left.map((l) => l.line), ['new']);
  });
});
