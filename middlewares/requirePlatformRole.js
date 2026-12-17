const { env } = require('../utils/env');
const { Forbidden } = require('../utils/errors');

// Platform staff roles, lowest to highest. READONLY sees everything (never secrets), SUPPORT can
// help users (sign-outs, reset emails, notes), OWNER can suspend, change roles and run backups.
const LEVELS = { READONLY: 1, SUPPORT: 2, OWNER: 3 };

/**
 * Gate for every /platform route: a platform role, a real session (never an API token) and,
 * unless PLATFORM_REQUIRE_MFA=false, two-factor sign-in turned on.
 */
function platformAccess(req, _res, next) {
  const user = req.user;
  if (!user || user.apiToken || !LEVELS[user.platformRole]) {
    return next(new Forbidden('Platform console access requires a platform role', 'PLATFORM_ROLE_REQUIRED'));
  }
  if (env.PLATFORM_REQUIRE_MFA && !user.mfaEnabled) {
    return next(new Forbidden('Turn on two-factor sign-in in your profile to use the platform console', 'MFA_REQUIRED'));
  }
  return next();
}

/** Allows the route for this platform role and the ones above it. */
const requirePlatformRole = (min) => (req, _res, next) => {
  if ((LEVELS[req.user?.platformRole] ?? 0) >= LEVELS[min]) return next();
  return next(new Forbidden(`This needs the ${min} platform role or higher`, 'PLATFORM_ROLE_TOO_LOW'));
};

module.exports = { platformAccess, requirePlatformRole, PLATFORM_ROLE_LEVELS: LEVELS };
