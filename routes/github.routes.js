const { Router } = require('express');
const github = require('../controllers/github.controller');
const authenticate = require('../middlewares/authenticate');

const router = Router();

router.get('/status', authenticate, github.status);
router.post('/connect-url', authenticate, github.connectUrl);
router.get('/callback', github.callback);
router.get('/repos', authenticate, github.repos);
router.delete('/disconnect', authenticate, github.disconnect);

module.exports = router;
