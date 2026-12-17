require('./setup');
const { after, afterEach, beforeEach, describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { createApp } = require('../index');
const prisma = require('../models/prisma');
const { closeConnections } = require('../utils/connections');
const { encrypt } = require('../utils/crypto');
const { parseGitHubRepo, classifyCommit } = require('../services/github.service');
const { createUser, login, resetDb } = require('./helpers');

const app = createApp();
const HOUR = 60 * 60 * 1000;
const SHA_A = 'a'.repeat(40);
const SHA_B = 'b'.repeat(40);

let deployer;
let viewer;
let project;
let target;
let otherTarget;

after(closeConnections);

const api = (session, method, url) =>
  session.agent[method](`/api/v1${url}`).set('X-CSRF-Token', session.csrf);

const ago = (ms) => new Date(Date.now() - ms);

function deployment(overrides = {}) {
  return prisma.deployment.create({
    data: { targetId: target.id, trigger: 'MANUAL', status: 'SUCCESS', branch: 'main', ...overrides },
  });
}

beforeEach(async () => {
  await resetDb();
  deployer = await login(app, await createUser('DEPLOYER'));
  viewer = await login(app, await createUser('VIEWER'));
  const server = await prisma.server.create({
    data: { name: 'Web 1', host: '10.0.0.1', username: 'deploy', authType: 'PASSWORD', secretEnc: encrypt('x') },
  });
  project = await prisma.project.create({
    data: { name: 'Shop', repoUrl: 'https://github.com/acme/shop.git', webhookSecretEnc: encrypt('s') },
  });
  const targetData = { projectId: project.id, serverId: server.id, preDeploy: '', postDeploy: '' };
  target = await prisma.target.create({ data: { ...targetData, name: 'Production', path: '/var/www/shop' } });
  otherTarget = await prisma.target.create({ data: { ...targetData, name: 'Staging', path: '/var/www/shop-staging' } });
});

describe('POST /deployments/:id/retry', () => {
  it('re-runs a failed deploy on the same target and branch only', async () => {
    const failed = await deployment({ status: 'FAILED', branch: 'release', finishedAt: new Date() });

    const res = await api(deployer, 'post', `/deployments/${failed.id}/retry`).expect(202);

    assert.equal(res.body.targetId, target.id);
    const created = await prisma.deployment.findUnique({ where: { id: res.body.id } });
    assert.equal(created.branch, 'release');
    assert.equal(created.status, 'QUEUED');
    assert.equal(await prisma.deployment.count({ where: { targetId: otherTarget.id } }), 0);
    assert.equal(await prisma.auditLog.count({ where: { action: 'deploy.retry' } }), 1);
  });

  it('keeps the pinned commit when retrying a rollback', async () => {
    const failed = await deployment({ status: 'FAILED', trigger: 'ROLLBACK', requestedSha: SHA_A });
    const res = await api(deployer, 'post', `/deployments/${failed.id}/retry`).expect(202);
    const created = await prisma.deployment.findUnique({ where: { id: res.body.id } });
    assert.equal(created.trigger, 'ROLLBACK');
    assert.equal(created.requestedSha, SHA_A);
  });

  it('refuses a deploy that did not fail', async () => {
    const ok = await deployment();
    const res = await api(deployer, 'post', `/deployments/${ok.id}/retry`).expect(422);
    assert.equal(res.body.error.code, 'NOT_RETRYABLE');
  });

  it('answers 409 when the target is already deploying', async () => {
    const failed = await deployment({ status: 'FAILED' });
    await api(deployer, 'post', `/deployments/${failed.id}/retry`).expect(202);
    const res = await api(deployer, 'post', `/deployments/${failed.id}/retry`).expect(409);
    assert.equal(res.body.error.code, 'DEPLOY_ALREADY_RUNNING');
  });

  it('is not allowed for viewers', async () => {
    const failed = await deployment({ status: 'FAILED' });
    await api(viewer, 'post', `/deployments/${failed.id}/retry`).expect(403);
  });
});

describe('GET /telemetry/dora', () => {
  it('computes the four metrics from finished deploys in the window', async () => {
    // Production: a failure recovered 2 hours later, then a rollback.
    await deployment({ queuedAt: ago(10 * HOUR), finishedAt: ago(10 * HOUR - 5 * 60_000) }); // 5 min lead time
    await deployment({ status: 'FAILED', queuedAt: ago(8 * HOUR), finishedAt: ago(8 * HOUR) });
    await deployment({ queuedAt: ago(6 * HOUR), finishedAt: ago(6 * HOUR) });
    await deployment({ trigger: 'ROLLBACK', queuedAt: ago(4 * HOUR), finishedAt: ago(4 * HOUR) });
    // Ignored: cancelled, and older than the window.
    await deployment({ status: 'CANCELLED', queuedAt: ago(HOUR) });
    await deployment({ queuedAt: ago(40 * 24 * HOUR), finishedAt: ago(40 * 24 * HOUR) });

    const { body } = await api(viewer, 'get', '/telemetry/dora?timeframe=30d').expect(200);

    assert.equal(body.totalCount, 4);
    assert.equal(body.deploymentFrequency.value, (3 / (30 / 7)).toFixed(1));
    // 1 failed + 1 rollback over 3 changes
    assert.equal(body.changeFailureRate.value, '66.7%');
    assert.equal(body.changeFailureRate.rating, 'LOW');
    assert.equal(body.meanTimeToRecovery.value, '2.0h');
    assert.equal(body.meanTimeToRecovery.rating, 'HIGH');
    assert.ok(['ELITE', 'HIGH', 'MEDIUM', 'LOW'].includes(body.overallRating));
  });

  it('reports an empty window without errors', async () => {
    const { body } = await api(viewer, 'get', '/telemetry/dora?timeframe=7d').expect(200);
    assert.equal(body.totalCount, 0);
    assert.equal(body.deploymentFrequency.rating, 'INITIAL');
    assert.equal(body.meanTimeToRecovery.value, '0 incidents');
  });

  it('rejects an unknown timeframe', async () => {
    await api(viewer, 'get', '/telemetry/dora?timeframe=1y').expect(400);
  });
});

describe('GET /projects/:id/compare', () => {
  const realFetch = global.fetch;
  let requested;
  afterEach(() => {
    global.fetch = realFetch;
  });

  function stubGitHub(body, status = 200) {
    requested = [];
    global.fetch = async (url, opts) => {
      requested.push({ url: String(url), headers: opts?.headers ?? {} });
      return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
    };
  }

  const ghCommit = (sha, message) => ({
    sha,
    html_url: `https://github.com/acme/shop/commit/${sha}`,
    commit: { message, author: { name: 'Ada', date: '2026-12-01T10:00:00Z' } },
    author: { login: 'ada', avatar_url: 'https://avatars/ada' },
  });

  it("compares the target's last successful commit with the branch", async () => {
    await deployment({ commitSha: SHA_A, finishedAt: ago(HOUR) });
    stubGitHub({
      status: 'ahead',
      ahead_by: 2,
      behind_by: 0,
      total_commits: 2,
      merge_base_commit: { sha: SHA_A },
      commits: [ghCommit(SHA_B, 'fix: typo'), ghCommit('c'.repeat(40), 'feat!: new checkout\n\nbody')],
      files: [{ filename: 'src/a.js', status: 'modified', additions: 10, deletions: 3 }],
    });

    const { body } = await api(viewer, 'get', `/projects/${project.id}/compare?targetId=${target.id}`).expect(200);

    assert.match(requested[0].url, new RegExp(`/repos/acme/shop/compare/${SHA_A}\\.\\.\\.main$`));
    assert.equal(requested[0].headers.Authorization, undefined);
    assert.equal(body.aheadBy, 2);
    assert.equal(body.commits[0].message, 'feat!: new checkout'); // newest first
    assert.equal(body.commits[0].isBreaking, true);
    assert.equal(body.hasBreakingChanges, true);
    assert.deepEqual([body.filesChanged, body.insertions, body.deletions], [1, 10, 3]);
  });

  it('lists recent commits for a target never deployed', async () => {
    stubGitHub([ghCommit(SHA_B, 'chore: init')]);
    const { body } = await api(viewer, 'get', `/projects/${project.id}/compare?targetId=${target.id}`).expect(200);
    assert.match(requested[0].url, /\/commits\?sha=main&per_page=20$/);
    assert.equal(body.initial, true);
    assert.equal(body.commits.length, 1);
  });

  it('explains a missing or private repository', async () => {
    stubGitHub({ message: 'Not Found' }, 404);
    const res = await api(viewer, 'get', `/projects/${project.id}/compare?baseSha=${SHA_A}`).expect(422);
    assert.equal(res.body.error.code, 'COMPARE_NOT_FOUND');
  });

  it('is unavailable for repositories outside GitHub', async () => {
    await prisma.project.update({ where: { id: project.id }, data: { repoUrl: 'git@gitlab.com:acme/shop.git' } });
    const res = await api(viewer, 'get', `/projects/${project.id}/compare`).expect(422);
    assert.equal(res.body.error.code, 'COMPARE_UNSUPPORTED');
  });

  it('rejects a target from another project', async () => {
    const res = await api(viewer, 'get', `/projects/${project.id}/compare?targetId=ckx9z0q8h0000abcd`).expect(422);
    assert.equal(res.body.error.code, 'UNKNOWN_TARGET');
  });
});

describe('GitHub helpers', () => {
  it('reads owner and repo from common clone URLs', () => {
    for (const url of [
      'https://github.com/acme/shop.git',
      'https://github.com/acme/shop',
      'git@github.com:acme/shop.git',
      'ssh://git@github.com/acme/shop.git',
      'https://token@github.com/acme/shop.git',
    ]) {
      assert.deepEqual(parseGitHubRepo(url), { owner: 'acme', repo: 'shop' }, url);
    }
    assert.equal(parseGitHubRepo('git@gitlab.com:acme/shop.git'), null);
  });

  it('classifies conventional commits', () => {
    assert.deepEqual(classifyCommit('feat(api): add'), { type: 'feat', isBreaking: false });
    assert.deepEqual(classifyCommit('fix!: drop v1'), { type: 'fix', isBreaking: true });
    assert.deepEqual(classifyCommit('update\n\nBREAKING CHANGE: removed x'), { type: null, isBreaking: true });
  });
});
