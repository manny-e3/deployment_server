// Settings a workspace's admins choose (Settings > General and Security), stored as JSON on the
// Organization. A key left out uses its default; null means "use the plan or server value".
const { z } = require('zod');

const DEFAULTS = {
  maxConcurrentDeploys: null, // at most the plan's limit
  deployTimeoutMin: null, // at most the server's DEPLOY_TIMEOUT_MIN
  protectedBranches: false, // production targets only from the default branch, main, master or release/*
  autoRollback: false, // a failed deploy redeploys the target's last successful commit
  requireMfa: false, // every member needs two-factor sign-in
  sessionIdleMinutes: null, // sign out after this long without activity (null = only the 7-day limit)
  logRetentionDays: null, // delete deploy logs sooner than the server does
};

const schema = z
  .object({
    maxConcurrentDeploys: z.number().int().min(1).max(100).nullable(),
    deployTimeoutMin: z.number().int().min(1).max(24 * 60).nullable(),
    protectedBranches: z.boolean(),
    autoRollback: z.boolean(),
    requireMfa: z.boolean(),
    sessionIdleMinutes: z.number().int().min(5).max(7 * 24 * 60).nullable(),
    logRetentionDays: z.number().int().min(1).max(3650).nullable(),
  })
  .partial()
  .strict();

/** The stored JSON with defaults filled in (unknown or bad values fall back to defaults). */
function resolve(stored) {
  const parsed = schema.safeParse(stored && typeof stored === 'object' ? stored : {});
  return { ...DEFAULTS, ...(parsed.success ? parsed.data : {}) };
}

/** Whether a branch may be deployed to production when protectedBranches is on. */
const isProtectedBranchAllowed = (branch, defaultBranch) =>
  branch === defaultBranch || branch === 'main' || branch === 'master' || /^release\/[\w.\-/]+$/.test(branch ?? '');

module.exports = { DEFAULTS, schema, resolve, isProtectedBranchAllowed };
