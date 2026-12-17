// Deploy keys for private repositories: storing them safely, and fetching with them over SSH.
// The end-to-end part serves the test repo over SSH from the sshd container, accepting only the key.
require('./setup');
const { after, before, beforeEach, describe, it } = require('node:test');
const assert = require('node:assert/strict');
const nodeCrypto = require('node:crypto');
const request = require('supertest');
const { createApp } = require('../index');
const prisma = require('../models/prisma');
const { runDeployment } = require('../jobs/deploy.job');
const { buildScript } = require('../utils/buildScript');
const { closeConnections } = require('../utils/connections');
const { sshRepoUrl } = require('../utils/deployKey');
const { createUser, login, resetDb } = require('./helpers');
const { E2E_DIR, REPO, createFixtures, createRepo, logLines, remote } = require('./deployHelpers');

const app = createApp();
after(async () => {
  await remote(`sed -i '/portalops-deploy-key/d' "$HOME/.ssh/authorized_keys" 2>/dev/null || true`).catch(() => {});
  await closeConnections();
});

const api = (s, method, url) => s.agent[method](`/api/v1${url}`).set('X-CSRF-Token', s.csrf);

describe('deploy key settings', () => {
  let admin;
  let deployer;
  let project;

  beforeEach(async () => {
    await resetDb();
    admin = await login(app, await createUser('ADMIN'));
    deployer = await login(app, await createUser('DEPLOYER'));
    project = await prisma.project.create({ data: { name: 'Private app', repoUrl: 'https://github.com/acme/private-app', webhookSecretEnc: 'x' } });
  });

  it('generates a key and only ever returns the public half', async () => {
    const res = await api(admin, 'put', `/projects/${project.id}/deploy-key`).send({ generate: true }).expect(200);
    assert.match(res.body.deployKey.publicKey, /^ssh-ed25519 \S+ portalops-deploy-key$/);
    assert.match(res.body.deployKey.fingerprint, /^SHA256:/);
    assert.equal(res.body.sshRepoUrl, 'git@github.com:acme/private-app.git');

    const row = await prisma.project.findUnique({ where: { id: project.id } });
    assert.ok(row.deployKeyEnc.startsWith('v1:'));
    assert.ok(!row.deployKeyEnc.includes('PRIVATE KEY'));

    for (const url of [`/projects/${project.id}`, '/projects', `/projects/${project.id}/deploy-key`]) {
      const body = JSON.stringify((await api(admin, 'get', url).expect(200)).body);
      assert.ok(!body.includes('deployKeyEnc') && !body.includes('PRIVATE KEY'), url);
    }
    const one = await api(admin, 'get', `/projects/${project.id}`).expect(200);
    assert.equal(one.body.deployKeyFingerprint, res.body.deployKey.fingerprint);

    const log = await prisma.auditLog.findFirst({ where: { action: 'project.deploy_key_added' } });
    assert.equal(log.details.fingerprint, res.body.deployKey.fingerprint);
  });

  it('accepts a pasted RSA key, refuses public keys and keys with a passphrase', async () => {
    const { privateKey } = nodeCrypto.generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs1', format: 'pem' } });
    const ok = await api(admin, 'put', `/projects/${project.id}/deploy-key`).send({ privateKey }).expect(200);
    assert.match(ok.body.deployKey.publicKey, /^ssh-rsa /);

    const locked = nodeCrypto.generateKeyPairSync('rsa', {
      modulusLength: 2048,
      privateKeyEncoding: { type: 'pkcs1', format: 'pem', cipher: 'aes-256-cbc', passphrase: 'secret1' },
    }).privateKey;
    const bad = await api(admin, 'put', `/projects/${project.id}/deploy-key`).send({ privateKey: locked }).expect(400);
    assert.match(bad.body.error.details.fields[0].message, /passphrase/);
    await api(admin, 'put', `/projects/${project.id}/deploy-key`).send({ privateKey: ok.body.deployKey.publicKey }).expect(400);
    await api(admin, 'put', `/projects/${project.id}/deploy-key`).send({}).expect(400);
  });

  it('only admins manage it; removing it is audited', async () => {
    await api(deployer, 'put', `/projects/${project.id}/deploy-key`).send({ generate: true }).expect(403);
    await api(admin, 'put', `/projects/${project.id}/deploy-key`).send({ generate: true }).expect(200);
    const res = await api(admin, 'delete', `/projects/${project.id}/deploy-key`).expect(200);
    assert.equal(res.body.deployKey, null);
    const row = await prisma.project.findUnique({ where: { id: project.id } });
    assert.equal(row.deployKeyEnc, null);
    assert.ok(await prisma.auditLog.findFirst({ where: { action: 'project.deploy_key_removed' } }));
    await api(admin, 'delete', `/projects/${project.id}/deploy-key`).expect(422);
  });

  it('turns HTTPS repository URLs into SSH ones', () => {
    assert.equal(sshRepoUrl('https://ghp_token@github.com/acme/shop.git'), 'git@github.com:acme/shop.git');
    assert.equal(sshRepoUrl('https://gitlab.com/group/sub/app/'), 'git@gitlab.com:group/sub/app.git');
    assert.equal(sshRepoUrl('git@github.com:acme/shop.git'), 'git@github.com:acme/shop.git');
    assert.equal(sshRepoUrl('ssh://git@host:2222/acme/shop.git'), 'ssh://git@host:2222/acme/shop.git');
  });

  it('the deploy script uses the key for the fetch only, then deletes it', () => {
    const script = buildScript({ repoUrl: 'git@github.com:a/b.git', branch: 'main', path: '/var/www/app', deployKeyFile: '$HOME/.portalops/deploykey_x' });
    const lines = script.split('\n');
    const exported = lines.findIndex((l) => l.startsWith('export GIT_SSH_COMMAND='));
    const commit = lines.findIndex((l) => l.includes('__COMMIT__'));
    const removed = lines.findIndex((l, i) => i > commit && l.startsWith('rm -f "$KEYFILE"'));
    assert.ok(exported > 0 && commit > exported && removed > commit);
    assert.ok(lines.some((l) => l.startsWith('trap ') && l.includes('$KEYFILE')));
    assert.ok(!buildScript({ repoUrl: 'x', branch: 'main', path: '/var/www/app' }).includes('KEYFILE'));
  });
});

describe('private repository over SSH (sshd container)', () => {
  let admin;
  let fixtures;
  let publicKey;
  // The container serves the repo over SSH on its own port 2222, accepting the deploy key only.
  const sshRepo = `ssh://deploy@127.0.0.1:2222${REPO}`;

  before(async () => {
    await resetDb();
    await createRepo();
    fixtures = await createFixtures();
    await prisma.project.update({ where: { id: fixtures.project.id }, data: { repoUrl: sshRepo } });
    admin = await login(app, await createUser('ADMIN'));
    const res = await api(admin, 'put', `/projects/${fixtures.project.id}/deploy-key`).send({ generate: true }).expect(200);
    publicKey = res.body.deployKey.publicKey;
  });

  it('test access fails until the key is authorized, then lists the branches', async () => {
    await remote(`sed -i '/portalops-deploy-key/d' "$HOME/.ssh/authorized_keys" 2>/dev/null || true`);
    const refused = await api(admin, 'post', `/projects/${fixtures.project.id}/deploy-key/test`).send({ serverId: fixtures.server.id }).expect(200);
    assert.equal(refused.body.ok, false, JSON.stringify(refused.body));
    assert.match(refused.body.message, /refused the key|cannot read|could not read/i);

    await remote(`mkdir -p "$HOME/.ssh" && chmod 700 "$HOME/.ssh" && echo '${publicKey}' >> "$HOME/.ssh/authorized_keys" && chmod 600 "$HOME/.ssh/authorized_keys"`);
    const ok = await api(admin, 'post', `/projects/${fixtures.project.id}/deploy-key/test`).send({ serverId: fixtures.server.id }).expect(200);
    assert.equal(ok.body.ok, true, JSON.stringify(ok.body));
    assert.deepEqual(ok.body.branches, ['main']);

    const left = await remote(`ls "$HOME/.portalops" 2>/dev/null | grep -c deploykey || true`);
    assert.equal(left, '0');
  });

  it('a deploy fetches with the key and leaves no key file behind', async () => {
    const target = await fixtures.makeTarget();
    const deployment = await prisma.deployment.create({ data: { targetId: target.id, trigger: 'MANUAL', branch: 'main' } });
    await runDeployment(deployment.id, { healthCheck: { attempts: 1, intervalMs: 10 } });

    const done = await prisma.deployment.findUnique({ where: { id: deployment.id } });
    const lines = (await logLines(deployment.id)).map((l) => l.line).join('\n');
    assert.equal(done.status, 'SUCCESS', lines);
    assert.match(lines, /Using the project's deploy key/);
    assert.ok(!lines.includes('PRIVATE KEY'));
    assert.equal(await remote(`cat ${E2E_DIR}/site-1/version.txt`), 'v1');
    assert.equal(await remote(`ls "$HOME/.portalops" 2>/dev/null | grep -c deploykey || true`), '0');
  });
});
