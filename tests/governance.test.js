require('./setup');
const { after, before, beforeEach, describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { createApp } = require('../index');
const prisma = require('../models/prisma');
const { closeConnections } = require('../utils/connections');
const { createUser, login, resetDb } = require('./helpers');

const app = createApp();

async function cleanAll() {
  await prisma.freezeWindow.deleteMany();
  await prisma.guardrailConfig.deleteMany();
  await resetDb();
}

before(cleanAll);
after(closeConnections);

describe('Governance API & Deployment Enforcement', () => {
  beforeEach(cleanAll);

  it('allows ADMIN to create, list, toggle, and delete freeze windows, and blocks DEPLOYER mutations', async () => {
    const admin = await createUser('ADMIN');
    const deployer = await createUser('DEPLOYER');
    const { agent: adminAgent, csrf: adminCsrf } = await login(app, admin);
    const { agent: deployerAgent, csrf: deployerCsrf } = await login(app, deployer);

    const startsAt = new Date(Date.now() - 60_000).toISOString();
    const endsAt = new Date(Date.now() + 3_600_000).toISOString();

    await deployerAgent
      .post('/api/v1/governance/freeze-windows')
      .set('X-CSRF-Token', deployerCsrf)
      .send({ name: 'Nope', reason: 'Nope', environment: 'production', startsAt, endsAt })
      .expect(403);

    const createRes = await adminAgent
      .post('/api/v1/governance/freeze-windows')
      .set('X-CSRF-Token', adminCsrf)
      .send({
        name: 'Weekend Lockout',
        reason: 'Release stabilization',
        environment: 'production',
        startsAt,
        endsAt,
      })
      .expect(201);

    assert.equal(createRes.body.name, 'Weekend Lockout');
    assert.equal(createRes.body.enabled, true);

    const listRes = await deployerAgent
      .get('/api/v1/governance/freeze-windows')
      .expect(200);
    assert.equal(listRes.body.items.length, 1);

    const patchRes = await adminAgent
      .patch(`/api/v1/governance/freeze-windows/${createRes.body.id}`)
      .set('X-CSRF-Token', adminCsrf)
      .send({ enabled: false })
      .expect(200);
    assert.equal(patchRes.body.enabled, false);

    await adminAgent
      .delete(`/api/v1/governance/freeze-windows/${createRes.body.id}`)
      .set('X-CSRF-Token', adminCsrf)
      .expect(204);
  });

  it('persists and retrieves guardrail policies', async () => {
    const admin = await createUser('ADMIN');
    const { agent, csrf } = await login(app, admin);

    const initial = await agent.get('/api/v1/governance/guardrails').expect(200);
    assert.deepEqual(initial.body, []);

    const policies = [
      {
        id: 'safe_harbor_window',
        name: 'Safe Harbor Change Window',
        description: 'Weekend blackout',
        category: 'Governance',
        severity: 'BLOCKING',
        scope: 'production',
        enabled: true,
        requiresBypassRole: ['ADMIN'],
      },
    ];

    const putRes = await agent
      .put('/api/v1/governance/guardrails')
      .set('X-CSRF-Token', csrf)
      .send({ policies })
      .expect(200);
    assert.equal(putRes.body.length, 1);
    assert.equal(putRes.body[0].id, 'safe_harbor_window');

    const fetched = await agent.get('/api/v1/governance/guardrails').expect(200);
    assert.equal(fetched.body.length, 1);
    assert.equal(fetched.body[0].id, 'safe_harbor_window');
  });

  it('enforces active freeze windows on POST /projects/:id/deploy and allows ADMIN emergency bypass', async () => {
    const org = await prisma.organization.create({ data: { name: 'Acme Ops' } });
    const admin = await createUser('ADMIN');
    const deployer = await createUser('DEPLOYER');
    await prisma.user.updateMany({
      where: { id: { in: [admin.id, deployer.id] } },
      data: { organizationId: org.id },
    });

    const { agent: adminAgent, csrf: adminCsrf } = await login(app, admin);
    const { agent: deployerAgent, csrf: deployerCsrf } = await login(app, deployer);

    const server = await prisma.server.create({
      data: {
        organizationId: org.id,
        name: 'prod-01',
        host: '127.0.0.1',
        port: 22,
        username: 'deploy',
        authType: 'PASSWORD',
        secretEnc: 'unused',
      },
    });
    const project = await prisma.project.create({
      data: {
        organizationId: org.id,
        name: 'billing-api',
        repoUrl: 'https://github.com/acme/billing-api.git',
        defaultBranch: 'main',
        webhookSecretEnc: 'unused',
      },
    });
    const target = await prisma.target.create({
      data: {
        projectId: project.id,
        serverId: server.id,
        name: 'Production',
        path: '/var/www/billing',
        preDeploy: '',
        postDeploy: '',
      },
    });

    await adminAgent
      .post('/api/v1/governance/freeze-windows')
      .set('X-CSRF-Token', adminCsrf)
      .send({
        name: 'Black Friday Freeze',
        reason: 'Peak traffic protection',
        environment: 'production',
        startsAt: new Date(Date.now() - 60_000).toISOString(),
        endsAt: new Date(Date.now() + 3_600_000).toISOString(),
      })
      .expect(201);

    // DEPLOYER is blocked
    const blockedRes = await deployerAgent
      .post(`/api/v1/projects/${project.id}/deploy`)
      .set('X-CSRF-Token', deployerCsrf)
      .send({ targetIds: [target.id] })
      .expect(422);
    assert.equal(blockedRes.body.error.code, 'DEPLOYMENT_FROZEN');

    // ADMIN without bypass note is prompted for justification
    const needBypassRes = await adminAgent
      .post(`/api/v1/projects/${project.id}/deploy`)
      .set('X-CSRF-Token', adminCsrf)
      .send({ targetIds: [target.id] })
      .expect(422);
    assert.equal(needBypassRes.body.error.code, 'FREEZE_BYPASS_REQUIRED');

    // ADMIN with emergencyBypass succeeds (202) and records audit entry
    const bypassRes = await adminAgent
      .post(`/api/v1/projects/${project.id}/deploy`)
      .set('X-CSRF-Token', adminCsrf)
      .send({ targetIds: [target.id], emergencyBypass: 'Hotfix for P1 payment bug' })
      .expect(202);
    assert.equal(bypassRes.body.started.length, 1);

    const auditEntry = await prisma.auditLog.findFirst({
      where: { action: 'deploy.governance_bypassed', entityId: project.id },
    });
    assert.ok(auditEntry);
  });
});
