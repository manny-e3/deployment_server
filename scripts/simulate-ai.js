// Simulator script to test Gemini AI Failure Triage & Client Release Notes
const geminiService = require('../services/gemini.service');
const prisma = require('../models/prisma');

async function runSimulation() {
  console.log('====================================================');
  console.log('   PORTALOPS AI ENGINE SIMULATOR (POWERED BY GEMINI) ');
  console.log('====================================================\n');

  // -------------------------------------------------------------------------
  // TEST 1: Simulate AI Deployment Failure Triage
  // -------------------------------------------------------------------------
  console.log('▶ [1/2] Simulating Deployment Failure Triage...');
  console.log('Scenario: Next.js / Laravel deployment fails on server due to memory & node mismatch...\n');

  const simulatedLogs = [
    '2026-11-20 09:20:01 [STDOUT] Fetching latest commit 7c3d2e1 from origin/main',
    '2026-11-20 09:20:03 [STDOUT] Checking out commit 7c3d2e1: feat(billing): add stripe webhook handler',
    '2026-11-20 09:20:05 [STDOUT] Running pre-deploy hook: composer install --no-dev --prefer-dist',
    '2026-11-20 09:20:12 [STDERR] PHP Fatal error: Allowed memory size of 134217728 bytes exhausted (tried to allocate 20480 bytes) in phar:///usr/local/bin/composer/src/Composer/DependencyResolver/RuleSet.php:84',
    '2026-11-20 09:20:12 [STDERR] Fatal error encountered during dependency tree resolution.',
    '2026-11-20 09:20:13 [SYSTEM] Script exited with code 1'
  ];

  const triage = await geminiService.triageDeploymentFailure({
    projectName: 'Demo-Ecommerce-API',
    serverName: 'cPanel CloudLinux Host',
    serverHost: '101.10.15.59',
    targetPath: '/home/client/public_html',
    branch: 'main',
    commitSha: '7c3d2e1',
    commitMessage: 'feat(billing): add stripe webhook handler',
    exitCode: 1,
    error: 'Script exited with code 1',
    logs: simulatedLogs,
  });

  if (triage) {
    console.log('✓ Gemini AI Triage Result:');
    console.log('  --------------------------------------------------');
    console.log(`  🏷️  Badge:         [${triage.badge}]`);
    console.log(`  📍 Origin:        ${triage.origin.toUpperCase()}`);
    console.log(`  📌 Title:         ${triage.title}`);
    console.log(`  📝 Summary:       ${triage.summary}`);
    console.log(`  💡 Suggested Fix: ${triage.suggestedFix}`);
    console.log(`  🔍 Culprit Line:  "${triage.highlightedLine}"`);
    console.log('  --------------------------------------------------\n');
  } else {
    console.log('❌ Triage failed. Verify GEMINI_API_KEY in api/.env\n');
  }

  // -------------------------------------------------------------------------
  // TEST 2: Simulate Client-Ready Release Notes
  // -------------------------------------------------------------------------
  console.log('▶ [2/2] Simulating Client-Ready Release Notes Generation...');
  console.log('Scenario: Transforming developer commits into a non-technical WhatsApp / Email update...\n');

  const simulatedCommits = [
    { sha: '7c3d2e1', message: 'feat(billing): add stripe webhook handler and invoice receipt pdf generation' },
    { sha: '4b1a8f9', message: 'fix(auth): resolve session expiration race condition on mobile safari' },
    { sha: '99e21ac', message: 'perf(db): add composite index on orders(created_at, status)' },
    { sha: '11d04ba', message: 'chore: bump dependencies and cleanup unused assets' },
  ];

  const notes = await geminiService.generateClientReleaseNotes({
    projectName: 'PortalOps Client Store',
    branch: 'main',
    commitSha: '7c3d2e1',
    previousSha: '00f1234',
    tone: 'professional',
    commits: simulatedCommits,
  });

  if (notes) {
    console.log('✓ Generated Client Release Notes:\n');
    console.log(notes);
    console.log('\n--------------------------------------------------');
  } else {
    console.log('❌ Release notes failed. Verify GEMINI_API_KEY in api/.env\n');
  }

  // -------------------------------------------------------------------------
  // Bonus: Inject into an existing deployment in DB for instant browser viewing
  // -------------------------------------------------------------------------
  const failedDeployment = await prisma.deployment.findFirst({
    where: { status: 'FAILED' },
    orderBy: { queuedAt: 'desc' },
  });

  if (failedDeployment && triage) {
    await prisma.deployment.update({
      where: { id: failedDeployment.id },
      data: {
        aiDiagnosis: triage,
        clientNotes: notes || null,
      },
    });
    console.log(`✨ Injected live AI diagnosis & release notes into Deployment #${failedDeployment.number} (ID: ${failedDeployment.id})`);
    console.log(`👉 Open http://localhost:5173/deployments in your browser and click on Deployment #${failedDeployment.number} to view the live UI!`);
  }

  console.log('\nSimulation completed successfully!');
  process.exit(0);
}

runSimulation().catch((err) => {
  console.error('Simulation error:', err);
  process.exit(1);
});

