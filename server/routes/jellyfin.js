// Creative roadmap, Phase 4 — Jellyfin now-playing + transport (+ seek, volume,
// search and play-to-device). The
// connection lives in config.jellyfin (Settings → Jellyfin); the board's
// 'jellyfin' widget polls /now-playing and POSTs /command. Sending a
// play/pause to a media server on the LAN is low-stakes (nobody loses data),
// so it's just the normal session — activity-logged, no confirm card.

import { Router } from 'express';
import { loadConfig } from '../config.js';
import {
  pingJellyfin, getNowPlaying, sendCommand, fetchImage, isConfigured,
  seekTo, setVolume, setMuted, listUsers, getTargets, searchItems, browseItems, playItem,
} from '../jellyfin.js';
import { logActivity } from '../activityLog.js';
import { clientIp } from '../net.js';

export const jellyfinRouter = Router();

// Test button in Settings — hits the *saved* config.
jellyfinRouter.get('/status', async (req, res) => {
  const config = await loadConfig();
  try {
    res.json({ connected: true, ...(await pingJellyfin(config)) });
  } catch (err) {
    res.status(502).json({ connected: false, error: err.message });
  }
});

// The widget polls this on its own interval. A not-configured or unreachable
// Jellyfin comes back 200 with a flag/message so the tile shows it inline
// rather than the poll just failing.
jellyfinRouter.get('/now-playing', async (req, res) => {
  const config = await loadConfig();
  if (!isConfigured(config)) return res.json({ configured: false, sessions: [] });
  try {
    res.json({ configured: true, sessions: await getNowPlaying(config) });
  } catch (err) {
    res.json({ configured: true, sessions: [], error: err.message });
  }
});

jellyfinRouter.post('/command', async (req, res) => {
  const config = await loadConfig();
  const sessionId = String(req.body?.sessionId || '');
  const command = String(req.body?.command || '');
  if (!sessionId || !command) return res.status(400).json({ error: 'sessionId and command are required' });
  try {
    await sendCommand(config, sessionId, command);
    logActivity('control', `Jellyfin: ${command}`, clientIp(req));
    res.json({ ok: true });
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

// ---------- Seek / volume (on a playing session) ----------
// Activity-logged on commit only — the widget sends these on slider release /
// bar click, not on every drag tick.

const SESSION_ID_RE = /^[a-zA-Z0-9-]{8,64}$/;
const ITEM_ID_RE = /^[a-f0-9-]{16,40}$/i;

jellyfinRouter.post('/seek', async (req, res) => {
  const config = await loadConfig();
  const sessionId = String(req.body?.sessionId || '');
  const positionSec = Number(req.body?.positionSec);
  if (!SESSION_ID_RE.test(sessionId) || !Number.isFinite(positionSec) || positionSec < 0) {
    return res.status(400).json({ error: 'sessionId and a positionSec >= 0 are required' });
  }
  try {
    await seekTo(config, sessionId, positionSec);
    logActivity('control', `Jellyfin: seek to ${Math.round(positionSec)}s`, clientIp(req));
    res.json({ ok: true });
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

jellyfinRouter.post('/volume', async (req, res) => {
  const config = await loadConfig();
  const sessionId = String(req.body?.sessionId || '');
  const volume = Number(req.body?.volume);
  if (!SESSION_ID_RE.test(sessionId) || !Number.isFinite(volume) || volume < 0 || volume > 100) {
    return res.status(400).json({ error: 'sessionId and a volume of 0-100 are required' });
  }
  try {
    await setVolume(config, sessionId, volume);
    logActivity('control', `Jellyfin: volume ${Math.round(volume)}`, clientIp(req));
    res.json({ ok: true });
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

jellyfinRouter.post('/mute', async (req, res) => {
  const config = await loadConfig();
  const sessionId = String(req.body?.sessionId || '');
  if (!SESSION_ID_RE.test(sessionId) || typeof req.body?.muted !== 'boolean') {
    return res.status(400).json({ error: 'sessionId and muted (true/false) are required' });
  }
  try {
    await setMuted(config, sessionId, req.body.muted);
    logActivity('control', `Jellyfin: ${req.body.muted ? 'mute' : 'unmute'}`, clientIp(req));
    res.json({ ok: true });
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

// ---------- Search + play-to-device ----------
// Library browsing is per-user in Jellyfin (an API key has no user of its
// own), so these use config.jellyfin.userId — set in Settings → Jellyfin. If
// it's unset and the server has exactly one user, that user is used.

const NEEDS_USER = 'Pick which Jellyfin user to browse as in Settings → Jellyfin';

async function resolveUserId(config) {
  const saved = config.jellyfin?.userId;
  if (saved) return saved;
  const users = await listUsers(config);
  return users.length === 1 ? users[0].id : null;
}

jellyfinRouter.get('/users', async (req, res) => {
  const config = await loadConfig();
  try {
    res.json({ users: await listUsers(config), selected: config.jellyfin?.userId || '' });
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

// Devices that can be remote-controlled right now.
jellyfinRouter.get('/targets', async (req, res) => {
  const config = await loadConfig();
  try {
    res.json({ targets: await getTargets(config) });
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

jellyfinRouter.get('/search', async (req, res) => {
  const config = await loadConfig();
  const q = String(req.query.q || '').trim().slice(0, 100);
  if (!q) return res.json({ items: [] });
  try {
    const userId = await resolveUserId(config);
    if (!userId) return res.status(400).json({ error: NEEDS_USER });
    res.json({ items: await searchItems(config, userId, q) });
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

// Continue watching + next up — what the picker shows before you type.
jellyfinRouter.get('/browse', async (req, res) => {
  const config = await loadConfig();
  try {
    const userId = await resolveUserId(config);
    if (!userId) return res.status(400).json({ error: NEEDS_USER });
    res.json(await browseItems(config, userId));
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

jellyfinRouter.post('/play', async (req, res) => {
  const config = await loadConfig();
  const sessionId = String(req.body?.sessionId || '');
  const itemId = String(req.body?.itemId || '');
  const startPositionSec = Math.max(0, Number(req.body?.startPositionSec) || 0);
  const title = String(req.body?.title || '').replace(/[\r\n]+/g, ' ').trim().slice(0, 80);
  if (!SESSION_ID_RE.test(sessionId) || !ITEM_ID_RE.test(itemId)) {
    return res.status(400).json({ error: 'sessionId and itemId are required' });
  }
  try {
    const userId = await resolveUserId(config);
    await playItem(config, sessionId, itemId, { userId, startPositionSec });
    logActivity('control', `Jellyfin: play${title ? ` "${title}"` : ''}`, clientIp(req));
    res.json({ ok: true });
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

// Poster proxy — keeps the API key server-side (an <img> can't send a header).
jellyfinRouter.get('/image/:itemId', async (req, res) => {
  if (!ITEM_ID_RE.test(req.params.itemId)) return res.status(400).json({ error: 'bad id' });
  const config = await loadConfig();
  const img = await fetchImage(config, req.params.itemId, String(req.query.tag || ''));
  if (!img) return res.status(404).end();
  res.type(img.contentType);
  res.set('X-Content-Type-Options', 'nosniff');
  res.set('Cache-Control', 'public, max-age=3600');
  res.send(img.buffer);
});
