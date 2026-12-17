const deploymentService = require('../services/deployment.service');

// POST /projects/:id/deploy — answers at once; progress arrives over Socket.IO.
exports.start = async (req, res) => {
  const result = await deploymentService.start({
    projectId: req.params.id,
    targetIds: req.body.targetIds,
    branch: req.body.branch,
    emergencyBypass: req.body.emergencyBypass,
    trigger: 'MANUAL',
    user: req.user,
    ip: req.ip,
  });
  res.status(202).json(result);
};

exports.list = async (req, res) => {
  res.json(await deploymentService.list(req.query, req.user));
};

exports.get = async (req, res) => {
  res.json(await deploymentService.get(req.params.id, req.user));
};

exports.logs = async (req, res) => {
  res.json(await deploymentService.logs(req.params.id, req.query, req.user));
};

exports.cancel = async (req, res) => {
  res.status(202).json(await deploymentService.cancel(req.params.id, req.user, req.ip));
};

exports.rollback = async (req, res) => {
  res.status(202).json(await deploymentService.rollback(req.params.id, req.user, req.ip));
};

exports.retry = async (req, res) => {
  res.status(202).json(await deploymentService.retry(req.params.id, req.user, req.ip));
};

exports.triage = async (req, res) => {
  res.json(await deploymentService.triage(req.params.id, req.user));
};

exports.clientNotes = async (req, res) => {
  const tone = req.body?.tone || req.query?.tone || 'professional';
  const force = req.body?.force === true || req.query?.force === 'true' || req.query?.force === '1';
  res.json(await deploymentService.generateClientNotes(req.params.id, { tone, force }, req.user));
};
