// API side of deploys: start, list, read logs, cancel, roll back.
// The API never opens SSH for a deploy; it creates a QUEUED row and queues a job for the worker.
const prisma = require('../models/prisma');
const deploymentModel = require('../models/deployment.model');
const deploymentLogModel = require('../models/deploymentLog.model');
const projectModel = require('../models/project.model');
const targetModel = require('../models/target.model');
const audit = require('./audit.service');
const geminiService = require('./gemini.service');
const governanceService = require('./governance.service');
const planService = require('./plan.service');
const { cancelKey, publishStatus } = require('../utils/events');
const { deployQueue, enqueueDeploy } = require('../utils/queue');
const { redis } = require('../utils/redis');
const { logger } = require('../utils/logger');
const { BusinessRuleError, Conflict, NotFound } = require('../utils/errors');
const workspaceSettings = require('../utils/workspaceSettings');

const statusOf = (d, projectId) => ({ ...d, projectId, targetId: d.targetId });

/**
 * Starts a deploy on each chosen target (all of them when targetIds is omitted).
 * A target that already has a deploy queued or running is skipped, not queued twice.
 * Returns { started: [...], skipped: [{ targetId, reason }] }.
 */
async function start({ projectId, targetIds, branch, trigger = 'MANUAL', requestedSha = null, emergencyBypass = null, user, ip }) {
  const project = await projectModel.findByIdWithTargets(projectId);
  if (!project) throw new NotFound('Project');
  if (user?.organizationId && project.organizationId && project.organizationId !== user.organizationId) {
    throw new NotFound('Project');
  }

  const chosen = targetIds
    ? project.targets.filter((t) => targetIds.includes(t.id))
    : project.targets;
  const unknown = (targetIds ?? []).filter((id) => !project.targets.some((t) => t.id === id));
  if (unknown.length) {
    throw new BusinessRuleError('UNKNOWN_TARGET', 'Some targets are not part of this project', {
      targetIds: unknown,
    });
  }
  if (chosen.length === 0) throw new BusinessRuleError('NO_TARGETS', 'This project has no targets yet');

  const { bypassedFreeze, bypassedGuardrail } = await governanceService.evaluateDeploymentGovernance({
    organizationId: project.organizationId ?? user?.organizationId ?? null,
    targets: chosen,
    user,
    trigger,
    emergencyBypass,
  });

  if (bypassedFreeze || bypassedGuardrail) {
    await audit.record({
      ...audit.actorOf(user),
      organizationId: project.organizationId ?? null,
      action: 'deploy.governance_bypassed',
      entity: 'project',
      entityId: projectId,
      details: {
        reason: emergencyBypass,
        freezeWindowId: bypassedFreeze?.id ?? null,
        freezeWindowName: bypassedFreeze?.name ?? null,
        guardrailId: bypassedGuardrail?.id ?? null,
      },
      ip,
    });
  }

  // Workspace setting: production targets only take the default branch, main, master or release/*.
  // (A rollback goes back to a commit that was allowed when it was deployed.)
  if (project.organizationId && trigger !== 'ROLLBACK') {
    const org = await prisma.organization.findUnique({ where: { id: project.organizationId }, select: { settings: true } });
    if (workspaceSettings.resolve(org?.settings).protectedBranches) {
      for (const t of chosen) {
        const b = branch ?? t.branch ?? project.defaultBranch;
        if (governanceService.inferTargetEnvironment(t.name) === 'production' && !workspaceSettings.isProtectedBranchAllowed(b, project.defaultBranch)) {
          throw new BusinessRuleError(
            'BRANCH_NOT_ALLOWED',
            `Production target "${t.name}" only takes ${project.defaultBranch}, main, master or release/* branches; "${b}" is not one of them.`,
            { targetId: t.id, branch: b },
          );
        }
      }
    }
  }

  if (project.organizationId) {
    const activeOrQueued = await prisma.deployment.count({
      where: {
        target: { project: { organizationId: project.organizationId } },
        status: { in: ['QUEUED', 'RUNNING'] },
      },
    });
    // The plan's limit, never above the server-wide MAX_CONCURRENT_ORG_DEPLOYS.
    const { max } = await planService.concurrentDeployLimit(project.organizationId);
    if (activeOrQueued >= max) {
      throw new BusinessRuleError(
        'ORG_QUEUE_LIMIT_EXCEEDED',
        `Your workspace can have ${max} deploys queued or running at once. Wait for one to finish.`,
        { limit: 'concurrentDeploys', max },
      );
    }
  }

  const started = [];
  const skipped = [];
  for (const target of chosen) {
    const deployBranch = branch ?? target.branch ?? project.defaultBranch;

    let deployment;
    try {
      deployment = await prisma.$transaction(async (tx) => {
        // Lock the target row first. A second click at the same moment waits here, then sees
        // the lock taken. (Inserting first would deadlock: the insert's foreign-key check takes a
        // shared lock on the same row in both requests.)
        const [row] = await tx.$queryRaw`
          SELECT activeDeploymentId FROM \`Target\` WHERE id = ${target.id} FOR UPDATE`;
        if (row?.activeDeploymentId) throw new Conflict('DEPLOY_ALREADY_RUNNING');

        const created = await tx.deployment.create({
          data: {
            targetId: target.id,
            triggeredById: user?.id ?? null,
            trigger,
            branch: deployBranch,
            requestedSha,
          },
          select: { id: true, number: true, targetId: true, status: true },
        });
        if (!(await targetModel.claimLock(target.id, created.id, tx))) {
          throw new Conflict('DEPLOY_ALREADY_RUNNING');
        }
        return created;
      });
    } catch (err) {
      if (err instanceof Conflict) {
        skipped.push({ targetId: target.id, reason: 'DEPLOY_ALREADY_RUNNING' });
        continue;
      }
      throw err;
    }

    try {
      await enqueueDeploy(deployment.id);
    } catch (err) {
      logger.error({ err, deploymentId: deployment.id }, 'queueing a deploy failed');
      await deploymentModel.update(deployment.id, {
        status: 'FAILED',
        error: 'QUEUE_UNAVAILABLE',
        finishedAt: new Date(),
      });
      await targetModel.releaseLock(deployment.id);
      skipped.push({ targetId: target.id, reason: 'QUEUE_UNAVAILABLE' });
      continue;
    }

    started.push(deployment);
    await audit.record({
      ...audit.actorOf(user),
      organizationId: project.organizationId ?? null,
      action: 'deploy.started',
      entity: 'deployment',
      entityId: deployment.id,
      details: {
        projectId,
        targetId: target.id,
        number: deployment.number,
        branch: deployBranch,
        trigger,
        requestedSha,
        ...(user?.apiToken && { apiTokenId: user.apiToken.id, apiTokenName: user.apiToken.name }),
      },
      ip,
    });
    await publishStatus(statusOf(deployment, projectId));
  }
  return { started, skipped };
}

const list = (query, actor) => {
  if (actor?.organizationId) {
    return deploymentModel.list({
      ...query,
      organizationId: actor.organizationId,
    });
  }
  return deploymentModel.list(query);
};

async function get(id, actor) {
  const deployment = await deploymentModel.findById(id);
  if (!deployment) throw new NotFound('Deployment');
  if (actor?.organizationId && deployment.target?.project?.organizationId && deployment.target.project.organizationId !== actor.organizationId) {
    throw new NotFound('Deployment');
  }
  return deployment;
}

/** Log lines after afterSeq, for the first load and for filling a gap after a reconnect. */
async function logs(id, { afterSeq, limit }, actor) {
  const deployment = await get(id, actor);
  const rows = await deploymentLogModel.listAfter(id, afterSeq, limit);
  return {
    lines: rows.map((r) => ({ seq: r.seq, stream: r.stream, line: r.line, at: r.createdAt })),
    lastSeq: rows.at(-1)?.seq ?? afterSeq,
    finished: !['QUEUED', 'RUNNING'].includes(deployment.status),
  };
}

/**
 * A queued deploy is cancelled at once. A running one gets a cancel signal the worker checks
 * every second; the answer is then { status: 'CANCELLING' }.
 */
async function cancel(id, user, ip) {
  const deployment = await get(id, user);
  const projectId = deployment.target.project.id;

  if (deployment.status === 'QUEUED' && (await deploymentModel.cancelIfQueued(id))) {
    await targetModel.releaseLock(id);
    await deployQueue.remove(id).catch(() => {});
    await audit.record({ ...audit.actorOf(user), action: 'deploy.cancelled', entity: 'deployment', entityId: id, ip });
    await publishStatus(statusOf({ ...deployment, status: 'CANCELLED', finishedAt: new Date() }, projectId));
    return { status: 'CANCELLED' };
  }

  // Either RUNNING, or the worker took it between our read and our update.
  const fresh = await get(id, user);
  if (fresh.status === 'RUNNING' || fresh.status === 'QUEUED') {
    await redis.set(cancelKey(id), user.id, 'EX', 3600);
    await audit.record({
      ...audit.actorOf(user),
      action: 'deploy.cancel_requested',
      entity: 'deployment',
      entityId: id,
      ip,
    });
    return { status: 'CANCELLING' };
  }
  throw new BusinessRuleError('NOT_CANCELLABLE', `This deploy has already finished (${fresh.status})`);
}

/** Deploys the exact commit of an earlier successful deploy again, as a new deployment. */
async function rollback(id, user, ip) {
  const from = await get(id, user);
  if (from.status !== 'SUCCESS' || !from.commitSha) {
    throw new BusinessRuleError('NOT_ROLLBACKABLE', 'Only a successful deploy with a known commit can be rolled back to');
  }
  const { started, skipped } = await start({
    projectId: from.target.project.id,
    targetIds: [from.targetId],
    branch: from.branch,
    trigger: 'ROLLBACK',
    requestedSha: from.commitSha,
    user,
    ip,
  });
  if (skipped.length) {
    throw new Conflict('DEPLOY_ALREADY_RUNNING', `A deploy is already running on ${from.target.name}`);
  }
  await audit.record({
    ...audit.actorOf(user),
    action: 'deploy.rollback',
    entity: 'deployment',
    entityId: started[0].id,
    details: { fromDeploymentId: id, commitSha: from.commitSha },
    ip,
  });
  return started[0];
}

/**
 * Runs a failed or cancelled deploy again on the same target and branch (and the same pinned
 * commit, for a rollback or webhook deploy). Never touches the project's other targets.
 */
async function retry(id, user, ip) {
  const from = await get(id, user);
  if (!['FAILED', 'CANCELLED'].includes(from.status)) {
    throw new BusinessRuleError('NOT_RETRYABLE', `Only a failed or cancelled deploy can be retried (this one is ${from.status})`);
  }
  const { started, skipped } = await start({
    projectId: from.target.project.id,
    targetIds: [from.targetId],
    branch: from.branch,
    trigger: from.trigger === 'ROLLBACK' ? 'ROLLBACK' : 'MANUAL',
    requestedSha: from.requestedSha ?? null,
    user,
    ip,
  });
  if (!started.length) {
    const reason = skipped[0]?.reason;
    if (reason === 'QUEUE_UNAVAILABLE') {
      throw new BusinessRuleError('QUEUE_UNAVAILABLE', 'The deploy queue is unavailable; try again shortly');
    }
    throw new Conflict('DEPLOY_ALREADY_RUNNING', `A deploy is already running on ${from.target.name}`);
  }
  await audit.record({
    ...audit.actorOf(user),
    action: 'deploy.retry',
    entity: 'deployment',
    entityId: started[0].id,
    details: { fromDeploymentId: id },
    ip,
  });
  return started[0];
}

async function triage(id, actor) {
  const deployment = await get(id, actor);
  await planService.assertFeature(actor?.organizationId, 'aiFeatures');
  const rows = await deploymentLogModel.listAfter(id, 0, 500);
  const target = await prisma.target.findUnique({
    where: { id: deployment.targetId },
    include: { server: true, project: true },
  });

  const diagnosis = await geminiService.triageDeploymentFailure({
    logs: rows,
    projectName: target?.project?.name || 'Application',
    serverName: target?.server?.name || 'Server',
    serverHost: target?.server?.host || '',
    targetPath: target?.path || '',
    branch: deployment.branch,
    commitSha: deployment.commitSha || deployment.requestedSha,
    commitMessage: deployment.commitMessage,
    exitCode: deployment.exitCode,
    error: deployment.error,
  });

  if (diagnosis) {
    await deploymentModel.update(id, { aiDiagnosis: diagnosis });
  }

  return { diagnosis, aiDiagnosis: diagnosis };
}

async function generateClientNotes(id, { tone = 'professional', force = false } = {}, actor) {
  const deployment = await get(id, actor);
  await planService.assertFeature(actor?.organizationId, 'aiFeatures');

  if (!force && tone === 'professional' && deployment.clientNotes) {
    return { notes: deployment.clientNotes, clientNotes: deployment.clientNotes };
  }

  const target = await prisma.target.findUnique({
    where: { id: deployment.targetId },
    include: { project: true },
  });

  const commits = [
    { sha: deployment.commitSha, message: deployment.commitMessage || 'Release deployment' },
  ];

  const notes = await geminiService.generateClientReleaseNotes({
    commits,
    projectName: target?.project?.name || 'Application',
    branch: deployment.branch,
    commitSha: deployment.commitSha || deployment.requestedSha,
    previousSha: deployment.previousSha,
    tone,
  });

  if (notes) {
    await deploymentModel.update(id, { clientNotes: notes });
  }

  return { notes, clientNotes: notes };
}

module.exports = { start, list, get, logs, cancel, rollback, retry, triage, generateClientNotes };
