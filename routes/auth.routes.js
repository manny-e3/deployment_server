const { Router } = require('express');
const auth = require('../controllers/auth.controller');
const authenticate = require('../middlewares/authenticate');
const validate = require('../middlewares/validate');
const { loginLimiter, mfaLimiter, registerLimiter, forgotPasswordLimiter } = require('../middlewares/rateLimit');
const {
  changePasswordBody,
  updateProfileBody,
  loginBody,
  registerBody,
  confirmEmailBody,
  resendConfirmationBody,
  acceptInviteBody,
  forgotPasswordBody,
  resetPasswordBody,
  mfaCodeBody,
  mfaVerifyBody,
} = require('../utils/schemas');

const router = Router();

// GET /auth/registration: whether the sign-up form should be offered (open, invite_only, closed).
router.get('/registration', async (_req, res) => {
  res.json({ mode: await require('../services/platformSettings.service').get('registrationMode') });
});
router.post('/register', validate({ body: registerBody }), registerLimiter, auth.register);
router.post('/confirm-email', auth.confirmEmail);
router.get('/confirm-email', auth.confirmEmail);
router.post('/resend-confirmation', validate({ body: resendConfirmationBody }), auth.resendConfirmation);
router.post('/accept-invite', validate({ body: acceptInviteBody }), auth.acceptInvite);
router.post('/login', validate({ body: loginBody }), loginLimiter, auth.login);
router.get('/google', auth.googleAuth);
router.get('/google/callback', auth.googleCallback);
router.post('/google/exchange', auth.googleExchange);
router.get('/github', auth.githubAuth);
router.post('/github/exchange', auth.githubExchange);
router.post('/refresh', auth.refresh);
router.post('/mfa/verify', validate({ body: mfaVerifyBody }), mfaLimiter, auth.verifyMfa);
router.get('/mfa', authenticate, auth.mfaStatus);
router.post('/mfa/setup', authenticate, auth.mfaSetup);
router.post('/mfa/enable', authenticate, validate({ body: mfaCodeBody }), auth.mfaEnable);
router.post('/mfa/disable', authenticate, validate({ body: mfaCodeBody }), auth.mfaDisable);
router.post('/mfa/recovery-codes', authenticate, validate({ body: mfaCodeBody }), auth.mfaRecoveryCodes);
router.post('/logout', auth.logout);
router.post('/forgot-password', validate({ body: forgotPasswordBody }), forgotPasswordLimiter, auth.forgotPassword);
router.get('/verify-reset-token', auth.verifyResetToken);
router.post('/reset-password', validate({ body: resetPasswordBody }), auth.resetPassword);
router.get('/me', authenticate, auth.me);
router.patch('/profile', authenticate, validate({ body: updateProfileBody }), auth.updateProfile);
router.patch('/password', authenticate, validate({ body: changePasswordBody }), auth.changePassword);
router.post('/test-alert', authenticate, auth.sendTestAlert);

module.exports = router;
