const telemetryService = require('../services/telemetry.service');

exports.dora = async (req, res) => {
  res.json(await telemetryService.dora(req.query, req.user));
};
