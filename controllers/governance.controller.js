const governanceService = require('../services/governance.service');

exports.listFreezeWindows = async (req, res) => {
  res.json(await governanceService.listFreezeWindows(req.user));
};

exports.createFreezeWindow = async (req, res) => {
  res.status(201).json(await governanceService.createFreezeWindow(req.body, req.user, req.ip));
};

exports.updateFreezeWindow = async (req, res) => {
  res.json(await governanceService.updateFreezeWindow(req.params.id, req.body, req.user, req.ip));
};

exports.deleteFreezeWindow = async (req, res) => {
  await governanceService.deleteFreezeWindow(req.params.id, req.user, req.ip);
  res.status(204).end();
};

exports.getGuardrails = async (req, res) => {
  res.json(await governanceService.getGuardrails(req.user));
};

exports.putGuardrails = async (req, res) => {
  res.json(await governanceService.putGuardrails(req.body.policies, req.user, req.ip));
};

