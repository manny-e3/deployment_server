const { BRAND, html, page, appUrl, button, details, linkFallback, greeting } = require('./layout');

module.exports = function registrationConfirmation({
  to,
  userName,
  organizationName,
  role = 'ADMIN',
  confirmUrl,
  expiresInHours = 24,
}) {
  const subject = `Confirm Your ${BRAND} Account - Action Required`;
  const ctaUrl = confirmUrl || appUrl('/confirm-email');
  const body = html`
    <h1>Confirm Your Email Address</h1>
    ${greeting(userName, 'Operator')}
    <p>Thank you for registering on <strong>${BRAND}</strong>. Confirm your email address to open your workspace and onboarding.</p>
    ${details([
      ['Registered email', to],
      ['Workspace', organizationName || 'Default Workspace'],
      ['Role', role || 'ADMIN'],
    ])}
    ${button(ctaUrl, 'Confirm Email & Launch Onboarding')}
    <p class="muted">This link expires in ${expiresInHours} hours.</p>
    ${linkFallback(ctaUrl)}
    <div class="warning"><strong>Security notice:</strong> If you did not create a ${BRAND} account, ignore this email. No workspace is created without confirmation.</div>`;
  const text = `Hello ${userName || 'Operator'},

Thank you for registering on ${BRAND}. Confirm your email address to open your workspace:
${ctaUrl}

This confirmation link expires in ${expiresInHours} hours.

Account details:
- Registered email: ${to}
- Workspace: ${organizationName || 'Default Workspace'}
- Role: ${role || 'ADMIN'}

If you did not create this account, ignore this email.

— ${BRAND} Security & Infrastructure Team`;
  return { subject, html: page({ title: subject, tagline: 'Account verification', body }), text };
};
