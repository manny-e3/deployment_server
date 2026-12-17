const crypto = require('node:crypto');
const projectModel = require('../models/project.model');
const deploymentModel = require('../models/deployment.model');
const audit = require('./audit.service');
const geminiService = require('./gemini.service');
const planService = require('./plan.service');
const githubService = require('./github.service');
const prisma = require('../models/prisma');
const { encrypt } = require('../utils/crypto');
const { diffFields } = require('../utils/diff');
const { BusinessRuleError, Conflict, NotFound } = require('../utils/errors');

const newWebhookSecret = () => crypto.randomBytes(32).toString('hex');

/** Adds lastDeploy (or null) to every target of every project given. */
async function withLastDeploys(projects) {
  const targetIds = projects.flatMap((p) => p.targets.map((t) => t.id));
  const last = await deploymentModel.lastPerTarget(targetIds);
  return projects.map((p) => ({
    ...p,
    targets: p.targets.map((t) => ({ ...t, lastDeploy: last.get(t.id) ?? null })),
  }));
}

/** One page of projects, each with its targets and their last deploy. */
async function list(query, actor) {
  if (actor?.organizationId) {
    const page = await projectModel.list({
      ...query,
      organizationId: actor.organizationId,
    });
    return { items: await withLastDeploys(page.items), nextCursor: page.nextCursor };
  }
  const page = await projectModel.list(query);
  return { items: await withLastDeploys(page.items), nextCursor: page.nextCursor };
}

async function get(id, actor) {
  const project = await projectModel.findByIdWithTargets(id);
  if (!project) throw new NotFound('Project');
  if (actor?.organizationId && project.organizationId && project.organizationId !== actor.organizationId) {
    throw new NotFound('Project');
  }
  const [withDeploys] = await withLastDeploys([project]);
  return withDeploys;
}

async function getPlain(id, actor) {
  const project = await projectModel.findById(id);
  if (!project) throw new NotFound('Project');
  if (actor?.organizationId && project.organizationId && project.organizationId !== actor.organizationId) {
    throw new NotFound('Project');
  }
  return project;
}

/** Creates a project. The webhook secret is in this response only; it is stored encrypted. */
async function create(body, actor, ip) {
  await planService.assertCanAdd(actor?.organizationId, 'projects');
  const webhookSecret = newWebhookSecret();
  const project = await projectModel.create({
    ...body,
    ...(actor?.organizationId && { organizationId: actor.organizationId }),
    webhookSecretEnc: encrypt(webhookSecret),
  });
  await audit.record({
    userId: actor.id,
    action: 'project.created',
    entity: 'project',
    entityId: project.id,
    details: { name: project.name, repoUrl: project.repoUrl, defaultBranch: project.defaultBranch },
    ip,
  });
  return { ...project, webhookSecret };
}

async function update(id, body, actor, ip) {
  const before = await getPlain(id, actor);
  const diff = diffFields(before, body);
  if (Object.keys(diff).length === 0) return before;

  const project = await projectModel.update(id, body);
  await audit.record({
    userId: actor.id,
    action: 'project.updated',
    entity: 'project',
    entityId: id,
    details: diff,
    ip,
  });
  return project;
}

/** Deletes the project with its targets, env vars and deploy history. Refused mid-deploy. */
async function remove(id, actor, ip) {
  const project = await getPlain(id, actor);
  if ((await projectModel.countBusyTargets(id)) > 0) {
    throw new Conflict('DEPLOY_RUNNING', `${project.name} has a deploy queued or running`);
  }
  await projectModel.remove(id);
  await audit.record({
    userId: actor.id,
    action: 'project.deleted',
    entity: 'project',
    entityId: id,
    details: { name: project.name },
    ip,
  });
}

/** Replaces the webhook secret and returns the new one, once. The old one stops working. */
async function regenerateWebhookSecret(id, actor, ip) {
  await getPlain(id, actor);
  const webhookSecret = newWebhookSecret();
  await projectModel.update(id, { webhookSecretEnc: encrypt(webhookSecret) });
  await audit.record({
    userId: actor.id,
    action: 'project.webhook_secret_regenerated',
    entity: 'project',
    entityId: id,
    ip,
  });
  return { webhookSecret };
}

async function generateScripts(id, { manifestFiles, serverOs, webServer, targetPath } = {}, actor) {
  const project = await getPlain(id, actor);
  await planService.assertFeature(actor?.organizationId, 'aiFeatures');
  return await geminiService.generateDeploymentScripts({
    manifestFiles: manifestFiles || {},
    serverOs: serverOs || 'Ubuntu Linux VPS',
    webServer: webServer || 'Nginx',
    targetPath: targetPath || '/var/www/app',
  });
}

/**
 * What a deploy would ship: commits between what a target runs and the branch (or commit) to deploy.
 * Without baseSha, the base is the target's last successful deploy; a target never deployed
 * gets the latest commits on the branch instead.
 */
async function compare(id, { baseSha, headRef, targetId }, actor) {
  const project = await get(id, actor);
  const target = targetId ? project.targets.find((t) => t.id === targetId) : null;
  if (targetId && !target) {
    throw new BusinessRuleError('UNKNOWN_TARGET', 'This target is not part of this project', { targetIds: [targetId] });
  }

  let base = baseSha ?? null;
  if (!base && target) {
    const last = await prisma.deployment.findFirst({
      where: { targetId: target.id, status: 'SUCCESS', commitSha: { not: null } },
      orderBy: { finishedAt: 'desc' },
      select: { commitSha: true },
    });
    base = last?.commitSha ?? null;
  }
  const head = headRef || target?.branch || project.defaultBranch;

  const result = await githubService.compareCommits({
    userId: actor?.id,
    repoUrl: project.repoUrl,
    base,
    head,
  });
  return { ...result, projectId: project.id, targetId: target?.id ?? null };
}

module.exports = { list, get, getPlain, create, update, remove, regenerateWebhookSecret, generateScripts, compare };
