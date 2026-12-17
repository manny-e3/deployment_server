const { Router } = require('express');
const { z } = require('zod');
const { email } = require('../utils/schemas');
const validate = require('../middlewares/validate');
const { rateLimit } = require('../middlewares/rateLimit');
const supportService = require('../services/support.service');

const router = Router();

const contactBody = z.object({
  name: z.string().trim().min(1, 'is required').max(191),
  email,
  category: z.string().trim().max(64).optional().transform((v) => v || 'General'),
  subject: z.string().trim().max(200).optional().transform((v) => v || 'PortalOps Support Inquiry'),
  message: z.string().trim().min(1, 'is required').max(10_000),
});

// 5 messages per hour from one address: enough for a person, not for a script.
const contactLimiter = rateLimit({ name: 'contact', limit: 5, windowSec: 60 * 60, key: (req) => req.ip });

// POST /contact: public contact form. Stored in the platform support inbox and emailed to the
// contact inbox; the sender gets the same answer whether or not the email went out.
router.post('/', contactLimiter, validate({ body: contactBody }), async (req, res) => {
  await supportService.submit(req.body, req.ip);
  res.json({
    ok: true,
    message: 'Thanks, your message reached the PortalOps team. We will reply by email.',
  });
});

module.exports = router;
