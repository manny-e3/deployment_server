const { BRAND, html, page, appUrl, button, details } = require('./layout');

module.exports = function deploymentStatus({
  userName,
  projectName,
  targetName,
  serverHost,
  status,
  branch,
  commitSha,
  commitMessage,
  error,
  aiDiagnosis,
  durationSec,
  deployUrl,
}) {
  const isSuccess = status === 'SUCCESS';
  const subject = isSuccess
    ? `[${BRAND}] Deployment Succeeded: ${projectName} (${branch})`
    : `[${BRAND} Alert] Deployment Failed: ${projectName} (${branch})`;
  const shortSha = commitSha ? commitSha.slice(0, 8) : 'HEAD';
  const logsUrl = deployUrl || appUrl('/deployments');

  const diagnosis = aiDiagnosis
    ? html`
      <div class="warning">
        <div style="font-size: 11px; font-weight: 700; text-transform: uppercase;">AI deployment triage [${aiDiagnosis.badge || 'ERROR'}]</div>
        <div style="font-size: 15px; font-weight: 700; color: #1c1917; margin: 6px 0;">${aiDiagnosis.title || 'Root cause identified'}</div>
        <div>${aiDiagnosis.summary || ''}</div>
        ${aiDiagnosis.suggestedFix ? html`<div class="error-box" style="background:#fafaf9;border-color:#e7e5e4;color:#1c1917;"><strong>Suggested fix:</strong>\n${aiDiagnosis.suggestedFix}</div>` : ''}
      </div>`
    : '';

  const body = html`
    <div class="badge ${isSuccess ? 'badge-success' : 'badge-danger'}">${isSuccess ? '✓ DEPLOYMENT SUCCEEDED' : '✕ DEPLOYMENT FAILED'}</div>
    <h1>${isSuccess ? 'Release Succeeded' : 'Release Pipeline Incident'}</h1>
    <p>Hello${userName ? html` <strong>${userName}</strong>` : ''},</p>
    <p>The deployment of <strong>${projectName}</strong> from branch <strong>${branch}</strong> ${isSuccess ? 'finished successfully.' : 'failed and was halted.'}</p>
    ${details([
      ['Project', projectName],
      ['Target server', `${targetName}${serverHost ? ` (${serverHost})` : ''}`],
      ['Branch & commit', `${branch} @ ${shortSha}`],
      ['Commit message', commitMessage],
      ['Elapsed time', durationSec ? `${durationSec} seconds` : null],
    ])}
    ${diagnosis}
    ${error ? html`<div class="error-box"><strong>Failure reason:</strong>\n${error}</div>` : ''}
    ${button(logsUrl, 'Inspect Deployment Logs')}`;

  const text = `${BRAND}: ${isSuccess ? 'DEPLOYMENT SUCCEEDED' : 'DEPLOYMENT FAILED'}
Project: ${projectName}
Target: ${targetName} (${serverHost || 'Target'})
Branch: ${branch} @ ${shortSha}
${commitMessage ? `Commit message: ${commitMessage}\n` : ''}${durationSec ? `Duration: ${durationSec}s\n` : ''}${error ? `Error: ${error}\n` : ''}
View logs at: ${logsUrl}`;

  return {
    subject,
    html: page({
      title: subject,
      tagline: 'Release orchestration',
      body,
      footer: html`You receive this alert because you opted in to deployment notifications in your ${BRAND} profile.`,
    }),
    text,
  };
};
