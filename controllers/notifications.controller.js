const notificationService = require('../services/notification.service');

exports.list = async (req, res) => {
  res.json(await notificationService.list(req.user));
};

exports.save = async (req, res) => {
  res.json(await notificationService.save(req.params.kind, req.body, req.user, req.ip));
};

exports.remove = async (req, res) => {
  await notificationService.remove(req.params.kind, req.user, req.ip);
  res.status(204).end();
};

exports.test = async (req, res) => {
  res.json(await notificationService.test(req.params.kind, req.user));
};
