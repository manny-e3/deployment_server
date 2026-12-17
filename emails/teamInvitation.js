const { BRAND, html, page, appUrl, button, details, linkFallback } = require('./layout');

const defaultTitle = (role) =>
  role === 'ADMIN' ? 'Platform Admin' : role === 'VIEWER' ? 'Telemetry Observer' : 'Platform Deployer';

module.exports = function teamInvitation({
  to,
  memberName,
  inviterName,
  organizationName,
  role = 'DEPLOYER',
  roleTitle,
  inviteUrl,
  temporaryPassword,
  expiresInDays = 7,
}) {
  const org = organizationName || `${BRAND} Workspace`;
  const inviter = inviterName || 'A team administrator';
  const roleDisplay = (role || 'DEPLOYER').toUpperCase();
  const title = roleTitle || defaultTitle(roleDisplay);
  const loginLink = appUrl('/login');
  const acceptLink =
    inviteUrl || appUrl(`/accept-invite?email=${encodeURIComponent(to)}&org=${encodeURIComponent(org)}`);
  const subject = `You've been invited to join ${org} on ${BRAND}`;

  const credentials = temporaryPassword
    ? html`
      ${details([
        ['Login URL', loginLink],
        ['Email', to],
        ['Temporary password', html`<span class="secret">${temporaryPassword}</span>`],
      ])}
      <p class="muted">Accept the invitation below to set your own password, or sign in with the temporary password and change it in your Profile settings.</p>`
    : '';

  const body = html`
    <h1>You're invited to collaborate!</h1>
    <p>Hello${memberName ? html` <strong>${memberName}</strong>` : ''},</p>
    <div class="notice"><strong>${inviter}</strong> has invited you to join the <strong>${org}</strong> workspace on ${BRAND}.</div>
    ${details([
      ['Workspace', org],
      ['Assigned role', roleDisplay],
      ['Title / team', title],
      ['Invited by', inviter],
    ])}
    ${credentials}
    <p>Accept this invitation to activate your access and start collaborating on deployments:</p>
    ${button(acceptLink, 'Accept Invitation & Join Team')}
    ${linkFallback(acceptLink)}
    <p class="muted">This invitation expires in ${expiresInDays} days. If you weren't expecting it, you can ignore this email.</p>`;

  const credentialsText = temporaryPassword
    ? `\nDirect login:\n- Login URL: ${loginLink}\n- Email: ${to}\n- Temporary password: ${temporaryPassword}\n`
    : '';
  const text = `Hello${memberName ? ` ${memberName}` : ''},

${inviter} has invited you to join the ${org} team on ${BRAND}.

Invitation details:
- Workspace: ${org}
- Role: ${roleDisplay}
- Title / team: ${title}
- Invited by: ${inviter}
${credentialsText}
Accept your invitation here:
${acceptLink}

This invitation link expires in ${expiresInDays} days.

— ${BRAND} Security & Infrastructure Team`;
  return { subject, html: page({ title: subject, tagline: 'Team invitation', body }), text };
};
