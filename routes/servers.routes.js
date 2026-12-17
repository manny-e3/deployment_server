const { Router } = require('express');
const servers = require('../controllers/servers.controller');
const authenticate = require('../middlewares/authenticate');
const authorize = require('../middlewares/authorize');
const validate = require('../middlewares/validate');
const { rateLimit } = require('../middlewares/rateLimit');
const {
  createServerBody,
  testServerBody,
  idParams,
  paginationQuery,
  updateServerBody,
} = require('../utils/schemas');

const router = Router();

router.use(authenticate);

const view = authorize('servers:view');
const manage = authorize('servers:manage');
const byId = validate({ params: idParams });

router.get('/', view, validate({ query: paginationQuery }), servers.list);
router.post('/', manage, validate({ body: createServerBody }), servers.create);
// Try credentials before saving: 10 a minute per person, since each opens an SSH connection.
const probeLimiter = rateLimit({ name: 'server-probe', limit: 10, windowSec: 60, key: (req) => `user:${req.user.id}` });
router.post('/test-connection', manage, probeLimiter, validate({ body: testServerBody }), servers.probe);
router.get('/:id', view, byId, servers.get);
router.patch('/:id', manage, validate({ params: idParams, body: updateServerBody }), servers.update);
router.delete('/:id', manage, byId, servers.remove);
router.post('/:id/test', manage, byId, servers.test);
router.post('/:id/reset-fingerprint', manage, byId, servers.resetFingerprint);

module.exports = router;
