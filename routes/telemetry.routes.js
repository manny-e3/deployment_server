const { Router } = require('express');
const telemetry = require('../controllers/telemetry.controller');
const authenticate = require('../middlewares/authenticate');
const authorize = require('../middlewares/authorize');
const validate = require('../middlewares/validate');
const { doraQuery } = require('../utils/schemas');

const router = Router();

router.use(authenticate);

router.get('/dora', authorize('deployments:view'), validate({ query: doraQuery }), telemetry.dora);

module.exports = router;
