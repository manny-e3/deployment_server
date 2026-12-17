// Platform console: announcements, email broadcasts, the support inbox, feature flags and settings.
const announcements = require('../services/announcement.service');
const broadcasts = require('../services/broadcast.service');
const support = require('../services/support.service');
const featureFlags = require('../services/featureFlag.service');
const settings = require('../services/platformSettings.service');

const page = (key, { items, ...rest }) => ({ [key]: items, ...rest });

module.exports = {
  listAnnouncements: async (req, res) => res.json(page('announcements', await announcements.list(req.query))),
  createAnnouncement: async (req, res) =>
    res.status(201).json({ announcement: await announcements.create(req.body, req.user, req.ip) }),
  updateAnnouncement: async (req, res) =>
    res.json({ announcement: await announcements.update(req.params.id, req.body, req.user, req.ip) }),
  archiveAnnouncement: async (req, res) =>
    res.json({ announcement: await announcements.archive(req.params.id, req.body, req.user, req.ip) }),

  listBroadcasts: async (req, res) => res.json(page('broadcasts', await broadcasts.list(req.query))),
  previewBroadcast: async (req, res) => res.json(await broadcasts.preview(req.body)),
  createBroadcast: async (req, res) => res.status(201).json({ broadcast: await broadcasts.create(req.body, req.user, req.ip) }),
  getBroadcast: async (req, res) => res.json({ broadcast: await broadcasts.get(req.params.id) }),

  listSupport: async (req, res) => res.json(page('messages', await support.list(req.query, req.user))),
  getSupport: async (req, res) => res.json({ message: await support.get(req.params.id) }),
  updateSupport: async (req, res) => res.json({ message: await support.update(req.params.id, req.body, req.user, req.ip) }),
  addSupportNote: async (req, res) => res.status(201).json({ event: await support.addNote(req.params.id, req.body, req.user, req.ip) }),
  replySupport: async (req, res) => res.json({ message: await support.reply(req.params.id, req.body, req.user, req.ip) }),

  listFlags: async (_req, res) => res.json({ flags: await featureFlags.list() }),
  setFlag: async (req, res) => res.json(await featureFlags.setGlobal(req.params.key, req.body, req.user, req.ip)),
  setFlagOverride: async (req, res) =>
    res.json(await featureFlags.setOverride(req.params.key, req.params.id, req.body, req.user, req.ip)),

  listSettings: async (_req, res) => res.json({ settings: await settings.list() }),
  setSetting: async (req, res) => res.json(await settings.set(req.params.key, req.body, req.user, req.ip)),
};
