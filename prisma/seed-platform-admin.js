// Seeds the platform console's first OWNER (the overall admin).
//
//   npm run db:seed:platform-admin                     creates it, or makes an existing account OWNER
//   npm run db:seed:platform-admin -- --reset-password  also sets the password again
//
// Defaults are for local development: admin@portalops.online / password. Override with
// PLATFORM_ADMIN_EMAIL and PLATFORM_ADMIN_PASSWORD. In production a password under 12 characters
// is refused, so the development password can never protect a real platform owner.
// The account still has to turn on two-factor sign-in (Profile > Security) before the console
// opens, unless PLATFORM_REQUIRE_MFA=false.
const fs = require('node:fs');
const path = require('node:path');
const { PrismaClient } = require('@prisma/client');
const { hashPassword } = require('../utils/password');

const envFile = path.join(__dirname, '..', '.env');
if (fs.existsSync(envFile) && typeof process.loadEnvFile === 'function') {
  process.loadEnvFile(envFile);
}

const prisma = new PrismaClient();

async function main() {
  const email = (process.env.PLATFORM_ADMIN_EMAIL?.trim() || 'admin@portalops.online').toLowerCase();
  const password = process.env.PLATFORM_ADMIN_PASSWORD?.trim() || 'password';
  const resetPassword = process.argv.includes('--reset-password');

  if (process.env.NODE_ENV === 'production' && password.length < 12) {
    throw new Error('In production, set PLATFORM_ADMIN_PASSWORD (at least 12 characters) before seeding.');
  }

  const existing = await prisma.user.findUnique({ where: { email } });
  const user = existing
    ? await prisma.user.update({
        where: { id: existing.id },
        data: {
          platformRole: 'OWNER',
          isSuperAdmin: true,
          isActive: true,
          isEmailVerified: true,
          ...(resetPassword && { passwordHash: await hashPassword(password), tokenVersion: { increment: 1 } }),
        },
      })
    : await prisma.user.create({
        data: {
          name: 'Platform Admin',
          email,
          passwordHash: await hashPassword(password),
          role: 'ADMIN',
          platformRole: 'OWNER',
          isSuperAdmin: true,
          isActive: true,
          isEmailVerified: true,
        },
      });

  if (!existing || existing.platformRole !== 'OWNER') {
    await prisma.auditLog.create({
      data: {
        action: 'platform.role_granted',
        entity: 'user',
        entityId: user.id,
        organizationId: user.organizationId ?? null,
        actorType: 'SYSTEM',
        isPlatformAction: true,
        details: { email, from: existing?.platformRole ?? null, to: 'OWNER', via: 'seed' },
      },
    });
  }

  console.log(`Platform owner ready: ${email}`);
  if (existing && !resetPassword) console.log('Account already existed: password left unchanged (add --reset-password to set it).');
  if (!user.mfaEnabled) {
    console.log('Next: sign in and turn on two-factor sign-in (Profile > Security) to open the platform console.');
  }
}

main()
  .catch((err) => {
    console.error(err.message);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
