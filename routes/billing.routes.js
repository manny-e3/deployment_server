const { Router } = require('express');
const { z } = require('zod');
const authenticate = require('../middlewares/authenticate');
const authorize = require('../middlewares/authorize');
const validate = require('../middlewares/validate');
const billing = require('../services/billing.service');

// Workspace billing (Paystack). Admins only.
const router = Router();
router.use(authenticate, authorize('billing:manage'));

const verifyBody = z.object({ reference: z.string().trim().regex(/^[A-Za-z0-9_.=-]{6,100}$/, 'not a payment reference') });

router.get('/', async (req, res) => res.json(await billing.summary(req.user.organizationId)));
// Starts a Paystack checkout for Pro; the browser goes to authorizationUrl.
router.post('/checkout', async (req, res) => res.json(await billing.checkout(req.user, req.ip)));
// After Paystack sends the admin back: checks and applies the payment.
router.post('/verify', validate({ body: verifyBody }), async (req, res) => res.json(await billing.verify(req.body.reference, req.user)));
router.post('/manage-link', async (req, res) => res.json(await billing.manageLink(req.user)));
router.post('/cancel', async (req, res) => res.json(await billing.cancel(req.user, req.ip)));

module.exports = router;
