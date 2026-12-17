const apiTokenService = require('../services/apiToken.service');

exports.list = async (req, res) => {
  res.json(await apiTokenService.list(req.user));
};

// The response holds the token itself; this is the only time it is ever shown.
exports.create = async (req, res) => {
  res.status(201).json(await apiTokenService.create(req.body, req.user, req.ip));
};

exports.revoke = async (req, res) => {
  await apiTokenService.revoke(req.params.id, req.user, req.ip);
  res.status(204).end();
};
