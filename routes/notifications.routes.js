const { Router } = require('express');
const notifications = require('../controllers/notifications.controller');
const authenticate = require('../middlewares/authenticate');
const authorize = require('../middlewares/authorize');
const validate = require('../middlewares/validate');
const { rateLimit } = require('../middlewares/rateLimit');
const { channelKindParams, saveChannelBody } = require('../utils/schemas');

// Slack, Teams and Discord deploy alerts for the workspace. Admins only.
const router = Router();

router.use(authenticate, authorize('notifications:manage'));

// Test messages hit a third-party service; 10 a minute per user is plenty.
const testLimiter = rateLimit({ name: 'notify_test', limit: 10, windowSec: 60, key: (req) => req.user.id });
const byKind = validate({ params: channelKindParams });

router.get('/channels', notifications.list);
router.put('/channels/:kind', validate({ params: channelKindParams, body: saveChannelBody }), notifications.save);
router.delete('/channels/:kind', byKind, notifications.remove);
router.post('/channels/:kind/test', byKind, testLimiter, notifications.test);

module.exports = router;
