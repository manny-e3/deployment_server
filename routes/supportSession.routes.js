const { Router } = require('express');
const authenticate = require('../middlewares/authenticate');
const supportAccess = require('../services/supportAccess.service');

// The support session this browser tab is using (sent in X-Support-Session), if any.
const router = Router();
router.use(authenticate);

router.get('/current', (req, res) => res.json({ session: req.user.supportSession ?? null }));
// Ends the current support session (allowed although the session is read-only).
router.post('/end', async (req, res) => {
  if (!req.user.supportSession) return res.json({ ended: false });
  await supportAccess.end(req.user.supportSession.id, req.user, req.ip);
  res.json({ ended: true });
});

module.exports = router;
