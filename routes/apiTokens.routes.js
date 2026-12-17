const { Router } = require('express');
const apiTokens = require('../controllers/apiTokens.controller');
const authenticate = require('../middlewares/authenticate');
const authorize = require('../middlewares/authorize');
const validate = require('../middlewares/validate');
const { createApiTokenBody, idParams } = require('../utils/schemas');

// Personal API tokens for CI. Admins only; a token can never manage tokens.
const router = Router();

router.use(authenticate, authorize('tokens:manage'));

router.get('/', apiTokens.list);
router.post('/', validate({ body: createApiTokenBody }), apiTokens.create);
router.delete('/:id', validate({ params: idParams }), apiTokens.revoke);

module.exports = router;
