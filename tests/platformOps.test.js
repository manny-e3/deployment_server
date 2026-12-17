require('./setup');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// Backups made by these tests go to a temporary folder, never api/backups.
const BACKUP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'portal-test-backups-'));
process.env.BACKUP_DIR = BACKUP_DIR;

const { after, beforeEach, describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { createApp } = require('../index');
const prisma = require('../models/prisma');
const { closeConnections } = require('../utils/connections');
const { encrypt } = require('../utils/crypto');
const { cancelKey } = require('../utils/events');
const { redis } = require('../utils/redis');
const heartbeat = require('../utils/workerHeartbeat');
const { createDatabaseBackup } = require('../services/backup.service');
const { createPlatformUser, createUser, resetDb } = require('./helpers');

const app = createApp();
after(async () => {
  await closeConnections();
  fs.rmSync(BACKUP_DIR, { recursive: true, force: true });
});

const as = (session, method, url) => session.agent[method](`/api/v1/platform${url}`).set('X-CSRF-Token', session.csrf);
const reason = 'Worker died during the outage';
const MIN = 60 * 1000;
const DAY = 24 * 60 * MIN;

let owner;
let org;
let target;

async function deployment(data) {
  return prisma.deployment.create({ data: { targetId: target.id, trigger: 'MANUAL', branch: 'main', ...data } });
}

beforeEach(async () => {
  await resetDb();
  owner = await createPlatformUser(app, 'OWNER');
  org = await prisma.organization.create({ data: { name: 'Acme', plan: 'PRO' } });
  const server = await prisma.server.create({
    data: { organizationId: org.id, name: 'Web', host: '10.0.0.1', username: 'u', authType: 'PASSWORD', secretEnc: encrypt('x') },
  });
  const project = await prisma.project.create({
    data: { organizationId: org.id, name: 'Shop', repoUrl: 'https://github.com/a/b.git', webhookSecretEnc: encrypt('s') },
  });
  target = await prisma.target.create({
    data: { projectId: project.id, serverId: server.id, name: 'Prod', path: '/srv/shop', preDeploy: '', postDeploy: '' },
  });
});

describe('operations view', () => {
  it('lists queues, workers, stuck deploys and stale locks', async () => {
    const stuck = await deployment({ status: 'RUNNING', startedAt: new Date(Date.now() - 3 * 60 * MIN) });
    const fresh = await deployment({ status: 'RUNNING', startedAt: new Date() });
    const done = await deployment({ status: 'SUCCESS', finishedAt: new Date() });
    await prisma.target.update({ where: { id: target.id }, data: { activeDeploymentId: done.id } });
    const stop = heartbeat.start({ concurrency: 3 });

    try {
      const { body } = await as(owner, 'get', '/operations').expect(200);
      assert.deepEqual(body.stuckDeployments.map((d) => d.id), [stuck.id]);
      assert.ok(!body.stuckDeployments.some((d) => d.id === fresh.id));
      assert.equal(body.stuckDeployments[0].organizationName, 'Acme');
      assert.deepEqual(body.staleLocks.map((l) => l.deploymentId), [done.id]);
      assert.equal(body.workers.length, 1);
      assert.equal(body.workers[0].concurrency, 3);
      assert.ok('waiting' in body.queues.deploys.counts);
    } finally {
      await stop();
    }
    assert.equal((await heartbeat.list()).length, 0);
  });

  it('flags no worker and stuck deploys on the overview', async () => {
    await deployment({ status: 'QUEUED', queuedAt: new Date(Date.now() - 60 * MIN) });
    const { body } = await as(owner, 'get', '/overview').expect(200);
    const kinds = body.attention.map((a) => a.kind);
    assert.ok(kinds.includes('no_worker'));
    assert.ok(kinds.includes('stuck_deploys'));
    assert.equal(body.attention[0].severity, 'critical');
    assert.equal(body.trends.deploysPerDay.length, 14);
    assert.equal(body.trends.signupsPerWeek.length, 8);
    assert.equal(body.trends.signupsPerWeek.at(-1).workspaces, 1);
  });
});

describe('stopping deploys', () => {
  it('cancels a queued deploy and frees its target', async () => {
    const d = await deployment({ status: 'QUEUED' });
    await prisma.target.update({ where: { id: target.id }, data: { activeDeploymentId: d.id } });

    const { body } = await as(owner, 'post', `/deployments/${d.id}/cancel`).send({ reason }).expect(200);
    assert.equal(body.status, 'CANCELLED');
    assert.equal((await prisma.target.findUnique({ where: { id: target.id } })).activeDeploymentId, null);
    const entry = await prisma.auditLog.findFirst({ where: { action: 'platform.deploy_cancelled' } });
    assert.equal(entry.organizationId, org.id);
    assert.equal(entry.details.reason, reason);
  });

  it('asks a running deploy to stop, or force-fails it', async () => {
    const d = await deployment({ status: 'RUNNING', startedAt: new Date() });
    await prisma.target.update({ where: { id: target.id }, data: { activeDeploymentId: d.id } });

    assert.equal((await as(owner, 'post', `/deployments/${d.id}/cancel`).send({ reason }).expect(200)).body.status, 'CANCELLING');
    assert.ok(await redis.get(cancelKey(d.id)));
    assert.equal((await prisma.deployment.findUnique({ where: { id: d.id } })).status, 'RUNNING');

    const forced = await as(owner, 'post', `/deployments/${d.id}/cancel`).send({ reason, force: true }).expect(200);
    assert.equal(forced.body.status, 'FAILED');
    const row = await prisma.deployment.findUnique({ where: { id: d.id } });
    assert.deepEqual([row.status, row.error], ['FAILED', 'STOPPED_BY_PLATFORM']);
    assert.equal((await prisma.target.findUnique({ where: { id: target.id } })).activeDeploymentId, null);

    const again = await as(owner, 'post', `/deployments/${d.id}/cancel`).send({ reason }).expect(422);
    assert.equal(again.body.error.code, 'NOT_CANCELLABLE');
  });

  it('is for owners only, and needs a reason', async () => {
    const d = await deployment({ status: 'QUEUED' });
    const support = await createPlatformUser(app, 'SUPPORT');
    await as(support, 'post', `/deployments/${d.id}/cancel`).send({ reason }).expect(403);
    await as(owner, 'post', `/deployments/${d.id}/cancel`).send({}).expect(400);
  });
});

describe('releasing target locks', () => {
  it('frees a lock held by a finished deploy only', async () => {
    const running = await deployment({ status: 'RUNNING', startedAt: new Date() });
    await prisma.target.update({ where: { id: target.id }, data: { activeDeploymentId: running.id } });
    const inUse = await as(owner, 'post', `/targets/${target.id}/release-lock`).send({ reason }).expect(422);
    assert.equal(inUse.body.error.code, 'LOCK_IN_USE');

    await prisma.deployment.update({ where: { id: running.id }, data: { status: 'FAILED', finishedAt: new Date() } });
    assert.equal((await as(owner, 'post', `/targets/${target.id}/release-lock`).send({ reason }).expect(200)).body.released, true);
    const notLocked = await as(owner, 'post', `/targets/${target.id}/release-lock`).send({ reason }).expect(422);
    assert.equal(notLocked.body.error.code, 'NOT_LOCKED');
  });
});

describe('growth funnel', () => {
  it('counts stages, lists stuck workspaces with their owner, and pending invitations', async () => {
    // Acme (from beforeEach) has a server and project but no deploy; make it old.
    await prisma.organization.update({ where: { id: org.id }, data: { createdAt: new Date(Date.now() - 5 * DAY) } });
    const acmeAdmin = await createUser('ADMIN');
    await prisma.user.update({ where: { id: acmeAdmin.id }, data: { organizationId: org.id } });

    // Done: verified owner, server, project, successful deploy, two members.
    const done = await prisma.organization.create({ data: { name: 'Done', createdAt: new Date(Date.now() - 10 * DAY) } });
    for (const role of ['ADMIN', 'VIEWER']) {
      const u = await createUser(role);
      await prisma.user.update({ where: { id: u.id }, data: { organizationId: done.id } });
    }
    const s = await prisma.server.create({ data: { organizationId: done.id, name: 'D', host: 'h', username: 'u', authType: 'PASSWORD', secretEnc: encrypt('x') } });
    const p = await prisma.project.create({ data: { organizationId: done.id, name: 'DP', repoUrl: 'https://github.com/a/c.git', webhookSecretEnc: encrypt('s') } });
    const t = await prisma.target.create({ data: { projectId: p.id, serverId: s.id, name: 'T', path: '/x', preDeploy: '', postDeploy: '' } });
    await prisma.deployment.create({ data: { targetId: t.id, trigger: 'MANUAL', branch: 'main', status: 'SUCCESS' } });

    // New: registered today, nothing else; too new to be "stuck".
    await prisma.organization.create({ data: { name: 'New' } });

    const invitee = await createUser('VIEWER');
    await prisma.user.update({
      where: { id: invitee.id },
      data: { organizationId: org.id, inviteToken: 'tok-1', invitedAt: new Date(Date.now() - 9 * DAY), inviteAcceptedAt: null },
    });

    const { body } = await as(owner, 'get', '/funnel?days=30&stuckDays=3').expect(200);
    const count = Object.fromEntries(body.stages.map((st) => [st.key, st.count]));
    assert.equal(body.total, 3);
    assert.equal(count.registered, 3);
    assert.equal(count.firstServer, 2);
    assert.equal(count.firstDeploy, 1);
    assert.equal(count.teamInvited, 2);

    assert.deepEqual(body.stuck.map((o) => o.name), ['Acme']);
    assert.equal(body.stuck[0].owner.email, acmeAdmin.email);
    assert.equal(body.stuck[0].nextStep, 'First successful deploy');

    assert.equal(body.invitations.length, 1);
    assert.equal(body.invitations[0].email, invitee.email);
    assert.equal(body.invitations[0].waitingLong, true);
  });
});

describe('health and backups', () => {
  it('adds worker, SMTP, disk, logs and backup checks', async () => {
    const { body } = await as(owner, 'get', '/system-health').expect(200);
    const c = body.health.checks;
    assert.equal(c.worker.status, 'down');
    assert.equal(c.smtp.status, 'skipped');
    assert.ok(c.disk.totalBytes > 0);
    assert.equal(c.backups.count, 0);
    assert.equal(c.backups.status, 'warn'); // scheduled, but none yet
    assert.ok(!JSON.stringify(body).includes(process.env.SMTP_PASSWORD || 'no-password-set'));
  });

  it('verifies a backup and catches a damaged one', async () => {
    const backup = await createDatabaseBackup();
    assert.ok(backup.filename.startsWith('portal-backup-'));
    assert.ok(fs.existsSync(path.join(BACKUP_DIR, backup.filename)));

    const ok = (await as(owner, 'post', '/backups/verify').send({ filename: backup.filename }).expect(200)).body;
    assert.deepEqual([ok.ok, ok.checksumMatches, ok.complete], [true, true, true]);

    fs.appendFileSync(path.join(BACKUP_DIR, backup.filename), Buffer.from('garbage'));
    const bad = (await as(owner, 'post', '/backups/verify').send({ filename: backup.filename }).expect(200)).body;
    assert.equal(bad.ok, false);
    assert.equal(bad.checksumMatches, false);

    const { body } = await as(owner, 'get', '/system-health').expect(200);
    assert.equal(body.health.checks.backups.status, 'down');

    await as(owner, 'post', '/backups/verify').send({ filename: '../../etc/passwd' }).expect(400);
  });
});
