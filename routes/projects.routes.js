const { Router } = require('express');
const projects = require('../controllers/projects.controller');
const deployments = require('../controllers/deployments.controller');
const authenticate = require('../middlewares/authenticate');
const authorize = require('../middlewares/authorize');
const validate = require('../middlewares/validate');
const { deployLimiter, rateLimit } = require('../middlewares/rateLimit');
const deployKeys = require('../services/deployKey.service');
const {
  createProjectBody,
  compareQuery,
  createTargetBody,
  deployBody,
  idParams,
  paginationQuery,
  targetParams,
  updateProjectBody,
  updateTargetBody,
  setDeployKeyBody,
  testDeployKeyBody,
} = require('../utils/schemas');

const router = Router();

router.use(authenticate);

const view = authorize('projects:view');
const manage = authorize('projects:manage');
const byId = validate({ params: idParams });

router.get('/', view, validate({ query: paginationQuery }), projects.list);
router.post('/', manage, validate({ body: createProjectBody }), projects.create);
router.get('/:id', view, byId, projects.get);
router.patch('/:id', manage, validate({ params: idParams, body: updateProjectBody }), projects.update);
router.delete('/:id', manage, byId, projects.remove);
router.post('/:id/webhook-secret', manage, byId, projects.regenerateWebhookSecret);
// Deploy key for private repositories (the private half is never returned)
const keyTestLimiter = rateLimit({ name: 'deploy-key-test', limit: 10, windowSec: 60, key: (req) => req.user.id });
router.get('/:id/deploy-key', view, byId, async (req, res) => res.json(await deployKeys.get(req.params.id, req.user)));
router.put('/:id/deploy-key', manage, validate({ params: idParams, body: setDeployKeyBody }), async (req, res) =>
  res.json(await deployKeys.set(req.params.id, req.body, req.user, req.ip)),
);
router.delete('/:id/deploy-key', manage, byId, async (req, res) => res.json(await deployKeys.remove(req.params.id, req.user, req.ip)));
router.post('/:id/deploy-key/test', manage, keyTestLimiter, validate({ params: idParams, body: testDeployKeyBody }), async (req, res) =>
  res.json(await deployKeys.test(req.params.id, req.body, req.user, req.ip)),
);
router.get('/:id/compare', view, validate({ params: idParams, query: compareQuery }), projects.compare);
router.post('/:id/generate-scripts', manage, byId, projects.generateScripts);
router.post(
  '/:id/deploy',
  authorize('deploy:create'),
  deployLimiter,
  validate({ params: idParams, body: deployBody }),
  deployments.start,
);

router.post(
  '/:id/targets',
  manage,
  validate({ params: idParams, body: createTargetBody }),
  projects.createTarget,
);
router.patch(
  '/:id/targets/:targetId',
  manage,
  validate({ params: targetParams, body: updateTargetBody }),
  projects.updateTarget,
);
router.delete(
  '/:id/targets/:targetId',
  manage,
  validate({ params: targetParams }),
  projects.removeTarget,
);

module.exports = router;
