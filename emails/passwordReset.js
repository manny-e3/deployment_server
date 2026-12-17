const { BRAND, html, page, button, linkFallback, greeting } = require('./layout');

module.exports = function passwordReset({ to, userName, resetUrl, expiresInMinutes = 60 }) {
  const subject = `Reset Your ${BRAND} Password`;
  const body = html`
    <h1>Reset Your Password</h1>
    ${greeting(userName, 'Operator')}
    <p>We received a request to reset the password for the ${BRAND} account <strong>${to}</strong>.</p>
    ${button(resetUrl, 'Reset Password')}
    <p class="muted">This link is valid for <strong>${expiresInMinutes} minutes</strong>. If you did not ask for it, you can ignore this email; your password will not change.</p>
    ${linkFallback(resetUrl)}`;
  const text = `Hello ${userName || 'Operator'},

We received a request to reset your ${BRAND} account password.

Open this link to choose a new password:
${resetUrl}

This link is valid for ${expiresInMinutes} minutes.

If you did not request a password reset, ignore this email. Your password will not change.

— ${BRAND} Security Team`;
  return {
    subject,
    html: page({ title: subject, tagline: 'Account security', body, footer: html`${BRAND} Security Team • Automated notification<br>Please do not reply directly to this email.` }),
    text,
  };
};
