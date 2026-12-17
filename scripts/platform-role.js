// Grants or removes a platform role from the command line. This is how the first platform OWNER
// is made (the console itself needs an owner to grant roles). The change is audited.
//
//   npm run platform:role -- someone@example.com OWNER     (READONLY, SUPPORT or OWNER)
//   npm run platform:role -- someone@example.com none
const prisma = require('../models/prisma');
const audit = require('../services/audit.service');
const authCache = require('../utils/authCache');
const { closeConnections } = require('../utils/connections');

const ROLES = ['READONLY', 'SUPPORT', 'OWNER'];

async function main() {
  const [email, roleArg] = process.argv.slice(2);
  const role = String(roleArg ?? '').toUpperCase();
  if (!email || !(ROLES.includes(role) || role === 'NONE')) {
    console.error('Usage: npm run platform:role -- <email> <READONLY|SUPPORT|OWNER|none>');
    process.exitCode = 1;
    return;
  }
  const platformRole = role === 'NONE' ? null : role;

  const user = await prisma.user.findUnique({ where: { email: email.toLowerCase().trim() } });
  if (!user) throw new Error(`No user with email ${email}`);
  if (user.platformRole === 'OWNER' && platformRole !== 'OWNER') {
    const owners = await prisma.user.count({ where: { platformRole: 'OWNER', isActive: true } });
    if (owners <= 1) throw new Error('This is the last active platform owner. Make someone else an owner first.');
  }

  await prisma.user.update({ where: { id: user.id }, data: { platformRole, isSuperAdmin: platformRole !== null } });
  await authCache.invalidate(user.id);
  await audit.record({
    action: platformRole ? 'platform.role_granted' : 'platform.role_revoked',
    entity: 'user',
    entityId: user.id,
    organizationId: user.organizationId ?? null,
    actorType: 'SYSTEM',
    isPlatformAction: true,
    details: { email: user.email, from: user.platformRole, to: platformRole, via: 'command line' },
  });

  console.log(`${user.email}: platform role ${user.platformRole ?? 'none'} -> ${platformRole ?? 'none'}`);
  if (platformRole && !user.mfaEnabled) {
    console.log('They must turn on two-factor sign-in (Profile > Security) before the platform console opens.');
  }
}

main()
  .catch((err) => {
    console.error(err.message);
    process.exitCode = 1;
  })
  .finally(closeConnections);
