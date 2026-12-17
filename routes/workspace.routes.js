const { Router } = require('express');
const authenticate = require('../middlewares/authenticate');
const planService = require('../services/plan.service');
const featureFlags = require('../services/featureFlag.service');
const workspaceSettings = require('../services/workspaceSettings.service');
const authorize = require('../middlewares/authorize');
const validate = require('../middlewares/validate');
const { z } = require('zod');

const router = Router();

// GET /workspace/plan: the caller's workspace plan, limits and usage (null without a workspace).
router.get('/plan', authenticate, async (req, res) => {
  res.json({ plan: await planService.summary(req.user.organizationId) });
});

// GET /workspace/features: which switchable features are on for the caller's workspace.
router.get('/features', authenticate, async (req, res) => {
  res.json({ features: await featureFlags.forWorkspace(req.user.organizationId ?? null) });
});

// GET /workspace/settings: name and settings, with the plan/server ceilings (any member).
router.get('/settings', authenticate, async (req, res) => res.json(await workspaceSettings.get(req.user.organizationId)));

// PATCH /workspace/settings: { name?, settings?: { ...only the keys to change } } (admins).
const settingsBody = z
  .object({
    name: z.string().trim().min(2).max(191).optional(),
    settings: z.record(z.string(), z.unknown()).optional(),
  })
  .strict();
router.patch('/settings', authenticate, authorize('workspace:manage'), validate({ body: settingsBody }), async (req, res) =>
  res.json(await workspaceSettings.update(req.user.organizationId, req.body, req.user, req.ip)),
);

module.exports = router;
