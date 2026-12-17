const { BRAND, html, page, appUrl, button, details } = require('./layout');

module.exports = function colleagueJoined({
  userName,
  newMemberName,
  newMemberEmail,
  newMemberRole,
  newMemberTitle,
  organizationName,
  teamUrl,
}) {
  const who = newMemberName || newMemberEmail;
  const subject = `[${BRAND}] New Colleague Joined: ${who} (${organizationName})`;
  const finalTeamUrl = teamUrl || appUrl('/users');
  const body = html`
    <div class="badge">NEW TEAM MEMBER</div>
    <h1>A new engineer joined your workspace</h1>
    <p>Hello${userName ? html` <strong>${userName}</strong>` : ''},</p>
    <p><strong>${who}</strong> has completed onboarding and joined <strong>${organizationName}</strong>.</p>
    ${details([
      ['Full name', newMemberName || 'N/A'],
      ['Email address', newMemberEmail],
      ['Assigned role', newMemberRole],
      ['Job title / team', newMemberTitle],
    ])}
    ${button(finalTeamUrl, 'View Workspace Team')}`;
  const text = `${BRAND}: new team member joined
${who} has joined ${organizationName} as ${newMemberRole}.
Role: ${newMemberRole}
Title: ${newMemberTitle || 'Team Member'}

View team at: ${finalTeamUrl}`;
  return {
    subject,
    html: page({
      title: subject,
      tagline: 'Team activity',
      body,
      footer: html`You receive this alert because you opted in to team activity notifications in your ${BRAND} profile.`,
    }),
    text,
  };
};
