const deploymentService = require('./services/deployment.service');
const prisma = require('./models/prisma');

async function trigger() {
  const user = await prisma.user.findFirst();
  const res = await deploymentService.start({
    projectId: 'cmws4r3iu003cp641aqqye4ua',
    targetIds: ['cmws4u2rb003ep641tw4swao7'],
    branch: 'main',
    trigger: 'MANUAL',
    user,
    ip: '127.0.0.1'
  });
  console.log('Deployment triggered:', res);
}

trigger()
  .then(() => prisma.$disconnect())
  .catch(err => {
    console.error(err);
    return prisma.$disconnect();
  });

