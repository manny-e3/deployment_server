const auditLogModel = require('../models/auditLog.model');

// A workspace admin sees their own workspace's history only.
exports.list = async (req, res) => {
  res.json(await auditLogModel.list({ ...req.query, organizationId: req.user.organizationId ?? null }));
};
