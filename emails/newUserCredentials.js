const { BRAND, html, page, appUrl, button, details, greeting } = require('./layout');

module.exports = function newUserCredentials({
  to,
  userName,
  temporaryPassword,
  role = 'VIEWER',
  organizationName,
  loginUrl,
  createdBy,
}) {
  const org = organizationName || `${BRAND} Workspace`;
  const loginLink = loginUrl || appUrl('/login');
  const roleDisplay = (role || 'VIEWER').toUpperCase();
  const creator = createdBy || 'An administrator';
  const subject = `Your ${BRAND} Account & Login Details (${org})`;
  const body = html`
    <h1>Your Account Has Been Created</h1>
    ${greeting(userName, 'Operator')}
    <p>${creator} created a ${BRAND} account for you in <strong>${org}</strong> with role <strong>${roleDisplay}</strong>.</p>
    ${details([
      ['Login URL', loginLink],
      ['Email', to],
      ['Temporary password', html`<span class="secret">${temporaryPassword}</span>`],
    ])}
    <p class="muted">Sign in with these details, then change your password in your Profile settings.</p>
    ${button(loginLink, `Sign In to ${BRAND}`)}`;
  const text = `Hello ${userName || 'Operator'},

${creator} created a ${BRAND} account for you in ${org} (role: ${roleDisplay}).

Login details:
- Login URL: ${loginLink}
- Email: ${to}
- Temporary password: ${temporaryPassword}

Sign in and change your password in your Profile settings.

— ${BRAND} Control Plane`;
  return { subject, html: page({ title: subject, tagline: 'Account provisioning', body }), text };
};
