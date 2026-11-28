const deploymentService = require('./services/deployment.service');
const prisma = require('./models/prisma');

async function trigger() {
  const user = await prisma.user.findFirst();

  // Deploy API
  const apiRes = await deploymentService.start({
    projectId: 'cmwkr3hgg004aqy4humkciqe4',
    targetIds: ['cmwkr5fev004cqy4hywo1z3vd'],
    branch: 'main',
    trigger: 'MANUAL',
    user,
    ip: '127.0.0.1'
  });
  console.log('API deployment triggered:', apiRes);

  // Deploy Web
  const webRes = await deploymentService.start({
    projectId: 'cmwko1b8n003vqy4hyiz0mspw',
    targetIds: ['cmwko3fs4003xqy4h0pho5dit'],
    branch: 'main',
    trigger: 'MANUAL',
    user,
    ip: '127.0.0.1'
  });
  console.log('Web deployment triggered:', webRes);
}

trigger()
  .then(() => prisma.$disconnect())
  .catch(err => {
    console.error(err);
    return prisma.$disconnect();
  });

