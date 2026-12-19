// Creative roadmap, Phase 4 — a thin Jellyfin client for the "now playing"
// widget. Just the transport: global fetch + an AbortController timeout, no
// client library, same instinct as comfy.js / ollama.js. Auth is the API key
// (config.jellyfin.apiKey) sent in the standard Authorization header using
// Jellyfin's MediaBrowser scheme (Jellyfin 12 removed the old X-Emby-Token /
// X-MediaBrowser-Token / X-Emby-Authorization headers and ?api_key=). It never
// reaches the browser — sanitizeConfig strips it, the image proxy below
// keeps it server-side, and only the settings route ever writes it.

import { normalizeBaseUrl } from './ollama.js';

const TIMEOUT_MS = 6000;
const TICKS_PER_SEC = 10_000_000; // Jellyfin measures time in 100-nanosecond ticks

const COMMANDS = new Set(['PlayPause', 'Pause', 'Unpause', 'Stop', 'NextTrack', 'PreviousTrack']);

// Jellyfin 12 only accepts `Authorization: MediaBrowser Token="…"` (or the
// ?ApiKey= query param, which we avoid). Client/Device/DeviceId/Version are
// optional with an API key but make this show up sensibly in the dashboard's
// Devices/Activity pages. Values are URL-encoded, per the Jellyfin auth spec.
const AUTH_INFO = { Client: 'MissionControl', Device: 'MissionControl', DeviceId: 'mission-control', Version: '1.0' };

function authHeader(apiKey) {
  const parts = { Token: apiKey, ...AUTH_INFO };
  return `MediaBrowser ${Object.entries(parts).map(([k, v]) => `${k}="${encodeURIComponent(v)}"`).join(', ')}`;
}

function creds(config) {
  const baseUrl = normalizeBaseUrl(config.jellyfin?.baseUrl || '');
  const apiKey = (config.jellyfin?.apiKey || '').trim();
  return { baseUrl, apiKey };
}

export function isConfigured(config) {
  const { baseUrl, apiKey } = creds(config);
  return !!baseUrl && !!apiKey;
}

async function jf(config, path, { method = 'GET', body } = {}) {
  const { baseUrl, apiKey } = creds(config);
  if (!baseUrl) throw new Error('no Jellyfin URL is configured');
  if (!apiKey) throw new Error('no Jellyfin API key is configured');

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers: { Authorization: authHeader(apiKey), ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: controller.signal,
    });
    if (res.status === 401) throw new Error('Jellyfin rejected the API key (check it still exists under Dashboard → API Keys)');
    if (res.status === 403) throw new Error('Jellyfin refused this request — the API key lacks permission');
    if (!res.ok) throw new Error(`Jellyfin ${method} ${path.split('?')[0]} returned ${res.status}`);
    const text = await res.text();
    return text ? JSON.parse(text) : null;
  } catch (err) {
    if (err.name === 'AbortError') throw new Error(`Jellyfin didn't respond within ${TIMEOUT_MS / 1000}s`);
    if (err.cause?.code === 'ECONNREFUSED') throw new Error(`nothing is listening at ${baseUrl}`);
    if (err.cause?.code === 'ENOTFOUND') throw new Error(`can't resolve the Jellyfin host in "${baseUrl}"`);
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

// GET /System/Info — the "Test connection" button.
export async function pingJellyfin(config) {
  const info = await jf(config, '/System/Info');
  return { serverName: info?.ServerName || null, version: info?.Version || null };
}

const sec = (ticks) => (ticks ? Math.round(ticks / TICKS_PER_SEC) : 0);

// GET /Sessions → just the ones actually playing something, normalised for
// the widget.
export async function getNowPlaying(config) {
  const sessions = await jf(config, '/Sessions');
  return (Array.isArray(sessions) ? sessions : [])
    .filter((s) => s.NowPlayingItem)
    .map((s) => {
      const item = s.NowPlayingItem;
      const ps = s.PlayState || {};
      const tc = s.TranscodingInfo || null;
      const supported = Array.isArray(s.SupportedCommands) ? s.SupportedCommands : [];
      const reasons = tc?.TranscodeReasons;
      return {
        sessionId: s.Id,
        deviceName: s.DeviceName || s.Client || 'a device',
        userName: s.UserName || null,
        title: item.Name || 'Unknown',
        subtitle: item.SeriesName || item.Album || item.ProductionYear || null,
        type: item.Type || null,
        itemId: item.Id || null,
        imageTag: item.ImageTags?.Primary || null,
        durationSec: sec(item.RunTimeTicks),
        positionSec: sec(ps.PositionTicks),
        isPaused: !!ps.IsPaused,
        // Seek / volume. canSeek comes from the client; volume only shows when
        // the device says it handles SetVolume.
        canSeek: ps.CanSeek !== false,
        volume: Number.isFinite(ps.VolumeLevel) ? ps.VolumeLevel : null,
        isMuted: !!ps.IsMuted,
        canSetVolume: supported.includes('SetVolume'),
        // Direct play / direct stream / transcode, plus why.
        playMethod: ps.PlayMethod || null,
        transcode: tc
          ? {
              videoDirect: tc.IsVideoDirect ?? null,
              audioDirect: tc.IsAudioDirect ?? null,
              videoCodec: tc.VideoCodec || null,
              audioCodec: tc.AudioCodec || null,
              bitrate: tc.Bitrate || null,
              hwAccel: tc.HardwareAccelerationType || null,
              reasons: Array.isArray(reasons) ? reasons : reasons ? String(reasons).split(',').map((r) => r.trim()) : [],
            }
          : null,
      };
    });
}

// POST /Sessions/{id}/Playing/{command}
export async function sendCommand(config, sessionId, command) {
  if (!COMMANDS.has(command)) throw new Error(`unsupported command: ${command}`);
  await jf(config, `/Sessions/${encodeURIComponent(sessionId)}/Playing/${command}`, { method: 'POST' });
}

// POST /Sessions/{id}/Playing/Seek
export async function seekTo(config, sessionId, positionSec) {
  const ticks = Math.round(Number(positionSec) * TICKS_PER_SEC);
  if (!Number.isFinite(ticks) || ticks < 0) throw new Error('bad seek position');
  await jf(config, `/Sessions/${encodeURIComponent(sessionId)}/Playing/Seek?seekPositionTicks=${ticks}`, { method: 'POST' });
}

// POST /Sessions/{id}/Command — a GeneralCommand (SetVolume / Mute / Unmute).
async function generalCommand(config, sessionId, name, args) {
  await jf(config, `/Sessions/${encodeURIComponent(sessionId)}/Command`, {
    method: 'POST',
    body: { Name: name, ...(args ? { Arguments: args } : {}) },
  });
}

export async function setVolume(config, sessionId, volume) {
  const v = Math.round(Number(volume));
  if (!Number.isFinite(v) || v < 0 || v > 100) throw new Error('volume must be 0-100');
  await generalCommand(config, sessionId, 'SetVolume', { Volume: String(v) });
}

export async function setMuted(config, sessionId, muted) {
  await generalCommand(config, sessionId, muted ? 'Mute' : 'Unmute');
}

// GET /Users — needs an admin API key (which is what a dashboard key is).
export async function listUsers(config) {
  const users = await jf(config, '/Users');
  return (Array.isArray(users) ? users : [])
    .filter((u) => !u.Policy?.IsDisabled)
    .map((u) => ({ id: u.Id, name: u.Name }));
}

// Devices that can be told to play something. activeWithinSeconds matches what
// Jellyfin's own Dashboard uses, so stale sessions don't clutter the list.
export async function getTargets(config) {
  const sessions = await jf(config, '/Sessions?activeWithinSeconds=960');
  return (Array.isArray(sessions) ? sessions : [])
    .filter((s) => s.SupportsRemoteControl)
    .map((s) => ({
      sessionId: s.Id,
      deviceName: s.DeviceName || 'a device',
      client: s.Client || null,
      userName: s.UserName || null,
      isPlaying: !!s.NowPlayingItem,
    }));
}

const PLAYABLE_TYPES = 'Movie,Series,Episode,Audio,MusicAlbum';

function subtitleFor(i) {
  switch (i.Type) {
    case 'Episode': {
      const se = i.ParentIndexNumber != null && i.IndexNumber != null ? ` · S${i.ParentIndexNumber}E${i.IndexNumber}` : '';
      return `${i.SeriesName || ''}${se}`.trim() || null;
    }
    case 'Audio':
      return [i.Artists?.[0] || i.AlbumArtist, i.Album].filter(Boolean).join(' — ') || null;
    case 'MusicAlbum':
      return i.AlbumArtist || null;
    default:
      return i.ProductionYear ? String(i.ProductionYear) : null;
  }
}

function normaliseItem(i) {
  return {
    id: i.Id,
    name: i.Name || 'Unknown',
    type: i.Type || null,
    subtitle: subtitleFor(i),
    imageTag: i.ImageTags?.Primary || null,
    durationSec: sec(i.RunTimeTicks),
    resumeSec: sec(i.UserData?.PlaybackPositionTicks),
  };
}

// GET /Items?searchTerm=… — scoped to a user so the results respect that
// user's library access.
export async function searchItems(config, userId, query) {
  const qs = new URLSearchParams({
    userId,
    searchTerm: query,
    includeItemTypes: PLAYABLE_TYPES,
    recursive: 'true',
    limit: '24',
    enableTotalRecordCount: 'false',
    imageTypeLimit: '1',
    enableImageTypes: 'Primary',
  });
  const data = await jf(config, `/Items?${qs}`);
  return (data?.Items || []).map(normaliseItem);
}

// "Continue watching" + "Next up" for the empty-search state. Each half fails
// independently so one missing route doesn't blank the whole picker.
export async function browseItems(config, userId) {
  const common = { userId, limit: '12', enableTotalRecordCount: 'false', imageTypeLimit: '1', enableImageTypes: 'Primary' };

  const resume = async () => {
    const qs = new URLSearchParams({ ...common, mediaTypes: 'Video,Audio' });
    try {
      return await jf(config, `/UserItems/Resume?${qs}`);
    } catch (err) {
      if (!/returned 404/.test(err.message)) throw err;
      return jf(config, `/Users/${encodeURIComponent(userId)}/Items/Resume?${qs}`); // older route
    }
  };
  const nextUp = () => jf(config, `/Shows/NextUp?${new URLSearchParams(common)}`);

  const [r, n] = await Promise.allSettled([resume(), nextUp()]);
  if (r.status === 'rejected' && n.status === 'rejected') throw r.reason;
  return {
    continueWatching: r.status === 'fulfilled' ? (r.value?.Items || []).map(normaliseItem) : [],
    nextUp: n.status === 'fulfilled' ? (n.value?.Items || []).map(normaliseItem) : [],
  };
}

// POST /Sessions/{id}/Playing?playCommand=PlayNow — the server expands a
// series/album into its episodes/tracks for the controlling user.
export async function playItem(config, sessionId, itemId, { userId, startPositionSec } = {}) {
  const qs = new URLSearchParams({ playCommand: 'PlayNow', itemIds: itemId });
  if (userId) qs.set('controllingUserId', userId);
  if (startPositionSec > 0) qs.set('startPositionTicks', String(Math.round(startPositionSec * TICKS_PER_SEC)));
  await jf(config, `/Sessions/${encodeURIComponent(sessionId)}/Playing?${qs}`, { method: 'POST' });
}

// GET /Items/{id}/Images/Primary — proxied so the <img> tag doesn't need the
// token. Returns { buffer, contentType } or null (a missing poster is not an
// error worth surfacing).
export async function fetchImage(config, itemId, tag) {
  const { baseUrl, apiKey } = creds(config);
  if (!baseUrl || !apiKey) return null;
  const qs = new URLSearchParams({ maxHeight: '200', quality: '82' });
  if (tag) qs.set('tag', tag);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(`${baseUrl}/Items/${encodeURIComponent(itemId)}/Images/Primary?${qs}`, {
      headers: { Authorization: authHeader(apiKey) },
      signal: controller.signal,
    });
    if (!res.ok) return null;
    return { buffer: Buffer.from(await res.arrayBuffer()), contentType: res.headers.get('content-type') || 'image/jpeg' };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}
