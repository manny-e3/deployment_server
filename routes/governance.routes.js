const { Router } = require('express');
const governance = require('../controllers/governance.controller');
const authenticate = require('../middlewares/authenticate');
const authorize = require('../middlewares/authorize');
const validate = require('../middlewares/validate');
const {
  createFreezeWindowBody,
  idParams,
  putGuardrailsBody,
  updateFreezeWindowBody,
} = require('../utils/schemas');

const router = Router();

router.use(authenticate);

const view = authorize('governance:view');
const manage = authorize('governance:manage');
const byId = validate({ params: idParams });

router.get('/freeze-windows', view, governance.listFreezeWindows);
router.post('/freeze-windows', manage, validate({ body: createFreezeWindowBody }), governance.createFreezeWindow);
router.patch(
  '/freeze-windows/:id',
  manage,
  validate({ params: idParams, body: updateFreezeWindowBody }),
  governance.updateFreezeWindow,
);
router.delete('/freeze-windows/:id', manage, byId, governance.deleteFreezeWindow);

router.get('/guardrails', view, governance.getGuardrails);
router.put('/guardrails', manage, validate({ body: putGuardrailsBody }), governance.putGuardrails);

module.exports = router;

