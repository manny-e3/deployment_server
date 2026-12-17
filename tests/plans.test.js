require('./setup');
const { after, beforeEach, describe, it } = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');
const { createApp } = require('../index');
const prisma = require('../models/prisma');
const { closeConnections } = require('../utils/connections');
const { encrypt } = require('../utils/crypto');
const { snapshotAll } = require('../services/usage.service');
const { effectivePlan, limitsFor } = require('../utils/plans');
const { createPlatformUser, createUser, login, resetDb } = require('./helpers');

const app = createApp();
after(closeConnections);

const as = (session, method, url) => session.agent[method](`/api/v1${url}`).set('X-CSRF-Token', session.csrf);
const DAY = 24 * 60 * 60 * 1000;

let org;
let admin;
let adminUser;

async function workspace(data) {
  org = await prisma.organization.create({ data: { name: `Org ${Date.now()}`, ...data } });
  adminUser = await createUser('ADMIN');
  await prisma.user.update({ where: { id: adminUser.id }, data: { organizationId: org.id } });
  admin = await login(app, adminUser);
}

const addProject = (i) =>
  prisma.project.create({
    data: { organizationId: org.id, name: `P${i}-${Date.now()}`, repoUrl: 'https://github.com/a/b.git', webhookSecretEnc: encrypt('s') },
  });
const addServer = (i) =>
  prisma.server.create({
    data: { organizationId: org.id, name: `S${i}-${Date.now()}`, host: '10.0.0.1', username: 'u', authType: 'PASSWORD', secretEnc: encrypt('x') },
  });
const newProject = (n) => ({ name: `New ${n}`, repoUrl: 'https://github.com/acme/new.git' });

beforeEach(resetDb);

describe('plan rules', () => {
  it('treats an expired trial as Free and applies overrides on top', () => {
    const expired = { plan: 'TRIAL', trialEndsAt: new Date(Date.now() - DAY), limits: null };
    assert.deepEqual(effectivePlan(expired), { plan: 'FREE', trialExpired: true });
    assert.equal(limitsFor(expired).projects, 3);
    assert.equal(limitsFor({ plan: 'PRO', limits: { projects: 75, aiFeatures: false } }).projects, 75);
    assert.equal(limitsFor({ plan: 'ENTERPRISE', limits: null }).servers, null);
  });
});

describe('a new workspace', () => {
  it('starts a 14-day trial and can read its plan', async () => {
    const res = await request(app)
      .post('/api/v1/auth/register')
      .send({ name: 'Ada', email: 'ada@test.local', password: 'correct-horse-battery-1', organizationName: 'Ada Co' })
      .expect(201);
    const row = await prisma.organization.findFirst({ where: { name: 'Ada Co' } });
    assert.equal(row.plan, 'TRIAL');
    const days = (row.trialEndsAt - Date.now()) / DAY;
    assert.ok(days > 13.9 && days <= 14, `trial days ${days}`);

    const user = await prisma.user.findUnique({ where: { email: 'ada@test.local' } });
    await prisma.user.update({ where: { id: user.id }, data: { isEmailVerified: true } });
    const session = await login(app, user, 'correct-horse-battery-1');
    const { body } = await as(session, 'get', '/workspace/plan').expect(200);
    assert.equal(body.plan.plan, 'TRIAL');
    assert.equal(body.plan.trialDaysLeft, 14);
    assert.equal(body.plan.limits.projects, 10);
    assert.deepEqual(body.plan.usage, { projects: 0, servers: 0, members: 1, concurrentDeploys: 0 });
    assert.ok(res.body);
  });
});

describe('limits', () => {
  it('stops adding projects at the plan limit, with a clear error', async () => {
    await workspace({ plan: 'FREE' });
    for (let i = 0; i < 3; i += 1) await addProject(i);
    const res = await as(admin, 'post', '/projects').send(newProject(4)).expect(422);
    assert.equal(res.body.error.code, 'PLAN_LIMIT_REACHED');
    assert.deepEqual(res.body.error.details, { limit: 'projects', max: 3, plan: 'FREE' });
    assert.match(res.body.error.message, /Free plan allows 3 projects/);
  });

  it('stops adding servers and members at the plan limit', async () => {
    await workspace({ plan: 'FREE' });
    await addServer(1);
    await addServer(2);
    const server = await as(admin, 'post', '/servers')
      .send({ name: 'Third', host: '10.0.0.9', port: 22, username: 'deploy', authType: 'PASSWORD', secret: 'pw' })
      .expect(422);
    assert.equal(server.body.error.details.limit, 'servers');

    for (const n of [1, 2]) {
      const u = await createUser('VIEWER');
      await prisma.user.update({ where: { id: u.id }, data: { organizationId: org.id } });
      assert.ok(n);
    }
    const member = await as(admin, 'post', '/users').send({ name: 'Four', email: 'four@test.local', role: 'VIEWER' }).expect(422);
    assert.equal(member.body.error.details.limit, 'members');
  });

  it('applies Free limits once the trial has ended', async () => {
    await workspace({ plan: 'TRIAL', trialEndsAt: new Date(Date.now() - DAY) });
    for (let i = 0; i < 3; i += 1) await addProject(i);
    const res = await as(admin, 'post', '/projects').send(newProject(4)).expect(422);
    assert.match(res.body.error.message, /trial has ended/);
  });

  it('lets an override raise a limit, and Enterprise has none', async () => {
    await workspace({ plan: 'FREE', limits: { projects: 4 } });
    for (let i = 0; i < 3; i += 1) await addProject(i);
    await as(admin, 'post', '/projects').send(newProject(4)).expect(201);

    await prisma.organization.update({ where: { id: org.id }, data: { plan: 'ENTERPRISE', limits: null } });
    for (let i = 10; i < 15; i += 1) await addProject(i);
    await as(admin, 'post', '/projects').send(newProject(5)).expect(201);
  });

  it('leaves people without a workspace alone', async () => {
    const session = await login(app, await createUser('ADMIN'));
    await as(session, 'post', '/projects').send(newProject(1)).expect(201);
    assert.equal((await as(session, 'get', '/workspace/plan').expect(200)).body.plan, null);
  });

  it('caps deploys running at once by plan', async () => {
    await workspace({ plan: 'FREE' });
    const project = await addProject(1);
    const server = await addServer(1);
    const targets = await Promise.all(
      [1, 2, 3].map((i) =>
        prisma.target.create({ data: { projectId: project.id, serverId: server.id, name: `T${i}`, path: `/srv/${i}`, preDeploy: '', postDeploy: '' } }),
      ),
    );
    for (const t of targets.slice(0, 2)) {
      await prisma.deployment.create({ data: { targetId: t.id, trigger: 'MANUAL', branch: 'main', status: 'RUNNING', startedAt: new Date() } });
    }
    const res = await as(admin, 'post', `/projects/${project.id}/deploy`).send({ targetIds: [targets[2].id] }).expect(422);
    assert.equal(res.body.error.code, 'ORG_QUEUE_LIMIT_EXCEEDED');
    assert.equal(res.body.error.details.max, 2);
  });

  it('turns AI features off on plans without them', async () => {
    await workspace({ plan: 'FREE' });
    const project = await addProject(1);
    const server = await addServer(1);
    const target = await prisma.target.create({
      data: { projectId: project.id, serverId: server.id, name: 'T', path: '/srv/t', preDeploy: '', postDeploy: '' },
    });
    const d = await prisma.deployment.create({ data: { targetId: target.id, trigger: 'MANUAL', branch: 'main', status: 'FAILED' } });
    const res = await as(admin, 'post', `/deployments/${d.id}/triage`).expect(422);
    assert.equal(res.body.error.code, 'PLAN_FEATURE_UNAVAILABLE');
  });
});

describe('platform owners changing a plan', () => {
  it('changes plan and overrides, audited with the reason', async () => {
    await workspace({ plan: 'FREE' });
    const owner = await createPlatformUser(app, 'OWNER');
    const reason = 'Signed the Pro contract';

    const { body } = await as(owner, 'patch', `/platform/organizations/${org.id}/plan`)
      .send({ plan: 'PRO', limits: { servers: 80 }, reason })
      .expect(200);
    assert.equal(body.plan.plan, 'PRO');
    assert.equal(body.plan.limits.servers, 80);
    assert.equal(body.plan.limits.projects, 50);

    const entry = await prisma.auditLog.findFirst({ where: { action: 'platform.org_plan_changed' } });
    assert.equal(entry.organizationId, org.id);
    assert.equal(entry.details.reason, reason);
    assert.equal(entry.details.from.plan, 'FREE');

    const cleared = (await as(owner, 'patch', `/platform/organizations/${org.id}/plan`).send({ plan: 'TRIAL', limits: null, reason }).expect(200)).body;
    assert.equal(cleared.plan.overrides, null);
    assert.equal(cleared.plan.trialDaysLeft, 14);

    await as(owner, 'patch', `/platform/organizations/${org.id}/plan`).send({ plan: 'PRO', limits: { bogus: 1 }, reason }).expect(400);
  });

  it('filters workspaces by plan and shows plan and usage in the detail', async () => {
    await workspace({ plan: 'PRO' });
    await prisma.organization.create({ data: { name: 'Other', plan: 'FREE' } });
    const owner = await createPlatformUser(app, 'READONLY');
    const list = (await as(owner, 'get', '/platform/organizations?plan=PRO').expect(200)).body;
    assert.deepEqual(list.organizations.map((o) => o.id), [org.id]);

    await addProject(1);
    const detail = (await as(owner, 'get', `/platform/organizations/${org.id}`).expect(200)).body;
    assert.equal(detail.plan.effectivePlan, 'PRO');
    assert.equal(detail.plan.usage.projects, 1);
  });
});

describe('usage snapshots', () => {
  it('records one row per workspace per day', async () => {
    await workspace({ plan: 'PRO' });
    const project = await addProject(1);
    const server = await addServer(1);
    const target = await prisma.target.create({
      data: { projectId: project.id, serverId: server.id, name: 'T', path: '/srv/t', preDeploy: '', postDeploy: '' },
    });
    const day = new Date(Date.UTC(2026, 11, 10));
    await prisma.deployment.create({ data: { targetId: target.id, trigger: 'MANUAL', branch: 'main', status: 'FAILED', queuedAt: new Date(day.getTime() + 3600_000) } });
    await prisma.deployment.create({ data: { targetId: target.id, trigger: 'MANUAL', branch: 'main', status: 'SUCCESS', queuedAt: new Date(day.getTime() + 7200_000) } });
    await prisma.deployment.create({ data: { targetId: target.id, trigger: 'MANUAL', branch: 'main', status: 'SUCCESS', queuedAt: new Date(day.getTime() + 2 * DAY) } });

    await snapshotAll(day);
    await snapshotAll(day); // runs twice safely
    const rows = await prisma.usageSnapshot.findMany({ where: { organizationId: org.id } });
    assert.equal(rows.length, 1);
    assert.deepEqual(
      { members: rows[0].members, projects: rows[0].projects, servers: rows[0].servers, deploys: rows[0].deploys, failed: rows[0].deploysFailed },
      { members: 1, projects: 1, servers: 1, deploys: 2, failed: 1 },
    );
  });
});
