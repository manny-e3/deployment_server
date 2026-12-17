const prisma = require('../models/prisma');
const audit = require('./audit.service');
const { BusinessRuleError, NotFound } = require('../utils/errors');

function inferTargetEnvironment(targetName = '') {
  const lower = String(targetName).toLowerCase();
  if (lower.includes('staging') || lower.includes('stage')) return 'staging';
  if (lower.includes('qa') || lower.includes('test')) return 'qa';
  if (lower.includes('preview')) return 'preview';
  if (lower.includes('dev')) return 'development';
  return 'production';
}

async function listFreezeWindows(actor) {
  const where = actor?.organizationId ? { organizationId: actor.organizationId } : { organizationId: null };
  const items = await prisma.freezeWindow.findMany({
    where,
    orderBy: { createdAt: 'desc' },
  });
  return { items };
}

async function createFreezeWindow(data, actor, ip) {
  const created = await prisma.freezeWindow.create({
    data: {
      organizationId: actor?.organizationId ?? null,
      name: data.name,
      reason: data.reason,
      environment: data.environment,
      startsAt: data.startsAt,
      endsAt: data.endsAt,
      enabled: data.enabled ?? true,
      allowedRoles: data.allowedRoles ?? ['ADMIN'],
      createdById: actor?.id ?? null,
    },
  });
  await audit.record({
    userId: actor?.id,
    action: 'governance.freeze_created',
    entity: 'freeze_window',
    entityId: created.id,
    details: { name: created.name, environment: created.environment, startsAt: created.startsAt, endsAt: created.endsAt },
    ip,
  });
  return created;
}

async function findOwnedFreezeWindow(id, actor) {
  const existing = await prisma.freezeWindow.findUnique({ where: { id } });
  if (!existing) throw new NotFound('Freeze window');
  if (actor?.organizationId && existing.organizationId !== actor.organizationId) {
    throw new NotFound('Freeze window');
  }
  return existing;
}

async function updateFreezeWindow(id, data, actor, ip) {
  const existing = await findOwnedFreezeWindow(id, actor);
  const nextStartsAt = data.startsAt ?? existing.startsAt;
  const nextEndsAt = data.endsAt ?? existing.endsAt;
  if (nextEndsAt <= nextStartsAt) {
    throw new BusinessRuleError('INVALID_WINDOW', 'endsAt must be after startsAt');
  }

  const updated = await prisma.freezeWindow.update({
    where: { id },
    data: {
      ...(data.name !== undefined ? { name: data.name } : {}),
      ...(data.reason !== undefined ? { reason: data.reason } : {}),
      ...(data.environment !== undefined ? { environment: data.environment } : {}),
      ...(data.startsAt !== undefined ? { startsAt: data.startsAt } : {}),
      ...(data.endsAt !== undefined ? { endsAt: data.endsAt } : {}),
      ...(data.enabled !== undefined ? { enabled: data.enabled } : {}),
      ...(data.allowedRoles !== undefined ? { allowedRoles: data.allowedRoles } : {}),
    },
  });
  await audit.record({
    userId: actor?.id,
    action: 'governance.freeze_updated',
    entity: 'freeze_window',
    entityId: updated.id,
    details: data,
    ip,
  });
  return updated;
}

async function deleteFreezeWindow(id, actor, ip) {
  await findOwnedFreezeWindow(id, actor);
  await prisma.freezeWindow.delete({ where: { id } });
  await audit.record({
    userId: actor?.id,
    action: 'governance.freeze_deleted',
    entity: 'freeze_window',
    entityId: id,
    ip,
  });
}

async function getGuardrails(actor) {
  const orgId = actor?.organizationId ?? null;
  const config = orgId
    ? await prisma.guardrailConfig.findUnique({ where: { organizationId: orgId } })
    : await prisma.guardrailConfig.findFirst({ where: { organizationId: null } });
  return Array.isArray(config?.policies) ? config.policies : [];
}

async function putGuardrails(policies, actor, ip) {
  const orgId = actor?.organizationId ?? null;
  if (orgId) {
    await prisma.guardrailConfig.upsert({
      where: { organizationId: orgId },
      create: { organizationId: orgId, policies, updatedById: actor?.id ?? null },
      update: { policies, updatedById: actor?.id ?? null },
    });
  } else {
    const existing = await prisma.guardrailConfig.findFirst({ where: { organizationId: null } });
    if (existing) {
      await prisma.guardrailConfig.update({
        where: { id: existing.id },
        data: { policies, updatedById: actor?.id ?? null },
      });
    } else {
      await prisma.guardrailConfig.create({
        data: { organizationId: null, policies, updatedById: actor?.id ?? null },
      });
    }
  }
  await audit.record({
    userId: actor?.id,
    action: 'governance.guardrails_updated',
    entity: 'guardrail_config',
    entityId: orgId ?? 'global',
    details: { count: policies.length },
    ip,
  });
  return policies;
}

/**
 * Enforces active freeze windows and blocking time-window guardrails before a deployment is queued.
 * Returns { bypassedFreeze, bypassedGuardrail } when an authorized operator supplies emergencyBypass.
 */
async function evaluateDeploymentGovernance({ organizationId = null, targets = [], user, trigger, emergencyBypass }) {
  const now = new Date();
  const targetEnvs = new Set(targets.map((t) => inferTargetEnvironment(t.name)));
  const orgFilter = organizationId ? { organizationId } : { organizationId: null };

  const activeWindows = await prisma.freezeWindow.findMany({
    where: {
      ...orgFilter,
      enabled: true,
      startsAt: { lte: now },
      endsAt: { gte: now },
    },
  });

  let bypassedFreeze = null;
  for (const win of activeWindows) {
    const winEnv = String(win.environment || 'production').toLowerCase();
    const matches = winEnv === 'all' || targetEnvs.has(winEnv);
    if (!matches) continue;

    if (trigger === 'WEBHOOK') {
      throw new BusinessRuleError(
        'DEPLOYMENT_FROZEN',
        `Deployment blocked by active change freeze "${win.name}" (${win.reason})`,
        { freezeWindowId: win.id, environment: winEnv, endsAt: win.endsAt },
      );
    }

    const allowedRoles = Array.isArray(win.allowedRoles) ? win.allowedRoles.map((r) => String(r).toUpperCase()) : ['ADMIN'];
    const userRole = String(user?.role || '').toUpperCase();
    const canBypass = Boolean(user?.isSuperAdmin) || allowedRoles.includes(userRole) || userRole === 'ADMIN';

    if (!canBypass) {
      throw new BusinessRuleError(
        'DEPLOYMENT_FROZEN',
        `${winEnv.toUpperCase()} is locked by change freeze "${win.name}" until ${win.endsAt.toISOString()}. Only ${allowedRoles.join(', ')} can override.`,
        { freezeWindowId: win.id, environment: winEnv, endsAt: win.endsAt },
      );
    }

    if (!emergencyBypass || !String(emergencyBypass).trim()) {
      throw new BusinessRuleError(
        'FREEZE_BYPASS_REQUIRED',
        `Active change freeze "${win.name}" requires an emergency bypass justification.`,
        { freezeWindowId: win.id, environment: winEnv, endsAt: win.endsAt },
      );
    }

    bypassedFreeze = win;
    break;
  }

  const config = organizationId
    ? await prisma.guardrailConfig.findUnique({ where: { organizationId } })
    : await prisma.guardrailConfig.findFirst({ where: { organizationId: null } });

  let bypassedGuardrail = null;
  if (Array.isArray(config?.policies) && targetEnvs.has('production')) {
    const safeHarbor = config.policies.find(
      (p) => p?.id === 'safe_harbor_window' && p.enabled && p.severity === 'BLOCKING',
    );
    if (safeHarbor) {
      const day = now.getUTCDay();
      const hour = now.getUTCHours();
      const inSafeHarbor = (day === 5 && hour >= 16) || day === 6 || day === 0;
      if (inSafeHarbor) {
        const userRole = String(user?.role || '').toUpperCase();
        const canBypass =
          trigger !== 'WEBHOOK' &&
          (Boolean(user?.isSuperAdmin) || ['ADMIN', 'SUPERADMIN'].includes(userRole));
        if (!canBypass || !emergencyBypass?.trim()) {
          throw new BusinessRuleError(
            'GUARDRAIL_BLOCKED',
            'Production deployment blocked by Safe Harbor Change Window guardrail (Fri 16:00 UTC - Sun 23:59 UTC).',
            { policyId: 'safe_harbor_window' },
          );
        }
        bypassedGuardrail = safeHarbor;
      }
    }
  }

  return { bypassedFreeze, bypassedGuardrail };
}

module.exports = {
  inferTargetEnvironment,
  listFreezeWindows,
  createFreezeWindow,
  updateFreezeWindow,
  deleteFreezeWindow,
  getGuardrails,
  putGuardrails,
  evaluateDeploymentGovernance,
};

