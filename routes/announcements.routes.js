const { Router } = require('express');
const authenticate = require('../middlewares/authenticate');
const validate = require('../middlewares/validate');
const { idParams } = require('../utils/schemas');
const announcements = require('../services/announcement.service');

const router = Router();
router.use(authenticate);

// GET /announcements: platform banners for the signed-in person, most severe first.
router.get('/', async (req, res) => res.json({ announcements: await announcements.forUser(req.user) }));

// POST /announcements/:id/dismiss: hides a dismissible banner for this person.
router.post('/:id/dismiss', validate({ params: idParams }), async (req, res) =>
  res.json(await announcements.dismiss(req.params.id, req.user)),
);

module.exports = router;
