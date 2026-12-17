// Every feature switch the code knows about, and its value until a platform owner changes it.
// A flag is only useful once code asks featureFlag.service whether it is on; add the check
// where the feature starts (creating the thing, or doing the work), not in the UI alone.
const FLAGS = {
  api_tokens: {
    label: 'API tokens',
    description: 'Workspaces can create personal API tokens for CI and scripts. Turning it off stops new tokens; existing ones keep working until revoked.',
    default: true,
  },
  chat_notifications: {
    label: 'Chat notifications',
    description: 'Deploy messages to Slack, Teams or Discord. Off: no messages are sent and channels cannot be set up.',
    default: true,
  },
  ai_assistant: {
    label: 'AI assistant',
    description: 'Failure triage, release notes and script generation. Also needs a plan that includes AI features.',
    default: true,
  },
};

const isKnown = (key) => Object.prototype.hasOwnProperty.call(FLAGS, key);

module.exports = { FLAGS, isKnown };
