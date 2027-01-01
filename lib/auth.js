'use strict';

const crypto = require('node:crypto');
const http = require('node:http');
const fs = require('node:fs');
const argon2 = require('argon2');
const config = require('./config');

const ARGON2_OPTIONS = { type: argon2.argon2id, memoryCost: 19456, timeCost: 2, parallelism: 1 };
const USERNAME_RE = /^[a-zA-Z0-9_-]{3,32}$/;
const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;
const FINGERPRINT_RE = /^[a-f0-9]{64}$/;

function now() { return Date.now(); }
function tokenHash(token) {
  return crypto.createHmac('sha256', config.sessionSecret).update(String(token)).digest('hex');
}
function randomToken() { return crypto.randomBytes(32).toString('base64url'); }
function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

async function hashPassword(password) {
  return argon2.hash(password, ARGON2_OPTIONS);
}
async function verifyPassword(hash, password) {
  try { return await argon2.verify(hash, password); } catch (_) { return false; }
}

function validateUsername(value) {
  if (typeof value !== 'string') return { ok: false, error: 'Username is required.' };
  const username = value.trim().toLowerCase();
  if (!USERNAME_RE.test(username)) {
    return { ok: false, error: 'Username must be 3–32 characters using letters, numbers, underscores or hyphens.' };
  }
  return { ok: true, value: username };
}

function validatePassword(value) {
  if (typeof value !== 'string') return { ok: false, error: 'Password is required.' };
  if (value.length < 10) return { ok: false, error: 'Password must be at least 10 characters long.' };
  if (Buffer.byteLength(value, 'utf8') > 1024) return { ok: false, error: 'Password is too long.' };
  return { ok: true, value };
}

function parseCookies(req) {
  const out = {};
  const header = req.headers.cookie;
  if (!header) return out;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx < 0) continue;
    const key = part.slice(0, idx).trim();
    let val = part.slice(idx + 1).trim();
    try { val = decodeURIComponent(val); } catch (_) {}
    if (key && !(key in out)) out[key] = val;
  }
  return out;
}

function appendSetCookie(res, cookie) {
  const existing = res.getHeader('Set-Cookie');
  if (!existing) res.setHeader('Set-Cookie', [cookie]);
  else if (Array.isArray(existing)) existing.push(cookie);
  else res.setHeader('Set-Cookie', [String(existing), cookie]);
}

function requestHostname(req) {
  const host = String(req.headers.host || '').trim().toLowerCase();
  if (!host) return '';
  if (host.startsWith('[')) {
    const end = host.indexOf(']');
    return end >= 0 ? host.slice(0, end + 1) : host;
  }
  return host.split(':')[0];
}

function isLoopbackAddress(addr) {
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
}

function isHttpsRequest(req) {
  if (req.socket && req.socket.encrypted) return true;
  const host = requestHostname(req);
  if (config.tailscaleFqdn && host === config.tailscaleFqdn) return true;
  const xfp = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
  return xfp === 'https';
}

function cookieAttrs(req, { httpOnly = true, maxAgeSec, sameSite = 'Lax' } = {}) {
  const parts = ['Path=/', `SameSite=${sameSite}`];
  if (httpOnly) parts.push('HttpOnly');
  if (isHttpsRequest(req)) parts.push('Secure');
  if (typeof maxAgeSec === 'number') parts.push(`Max-Age=${Math.max(0, Math.floor(maxAgeSec))}`);
  return parts.join('; ');
}

function setDeviceCookie(req, res, token) {
  appendSetCookie(res, `gcw_device=${encodeURIComponent(token)}; ${cookieAttrs(req, { httpOnly: true, maxAgeSec: 400 * 24 * 60 * 60 })}`);
}
function setSessionCookie(req, res, token) {
  appendSetCookie(res, `gcw_session=${encodeURIComponent(token)}; ${cookieAttrs(req, { httpOnly: true, maxAgeSec: Math.floor(config.sessionTtlMs / 1000) })}`);
}
function clearSessionCookie(req, res) {
  appendSetCookie(res, `gcw_session=; ${cookieAttrs(req, { httpOnly: true, maxAgeSec: 0 })}`);
}
function setCsrfCookie(req, res, token) {
  appendSetCookie(res, `gcw_csrf=${encodeURIComponent(token)}; ${cookieAttrs(req, { httpOnly: false, maxAgeSec: 7 * 24 * 60 * 60 })}`);
}
function ensureCsrfCookie(req, res) {
  const cookies = parseCookies(req);
  let token = cookies.gcw_csrf;
  if (!token || !TOKEN_RE.test(token)) {
    token = randomToken();
    setCsrfCookie(req, res, token);
  }
  return token;
}
function rotateCsrfCookie(req, res) {
  const token = randomToken();
  setCsrfCookie(req, res, token);
  return token;
}

function decodeRfc2047(value) {
  if (typeof value !== 'string') return '';
  const m = /^=\?utf-8\?q\?(.*)\?=$/i.exec(value.trim());
  if (!m) return value.trim();
  const bytes = [];
  const q = m[1].replace(/_/g, ' ');
  for (let i = 0; i < q.length; i++) {
    if (q[i] === '=' && i + 2 < q.length && /^[0-9a-f]{2}$/i.test(q.slice(i + 1, i + 3))) {
      bytes.push(parseInt(q.slice(i + 1, i + 3), 16));
      i += 2;
    } else {
      bytes.push(q.charCodeAt(i));
    }
  }
  try { return Buffer.from(bytes).toString('utf8'); } catch (_) { return value; }
}

function localApiGet(pathWithQuery, timeoutMs = 1500) {
  return new Promise((resolve, reject) => {
    const sockets = [config.tailscaleSocket, config.tailscaleSocketFallback].filter(Boolean);
    let sock = null;
    for (const candidate of sockets) {
      try { if (fs.existsSync(candidate)) { sock = candidate; break; } } catch (_) {}
    }
    if (!sock) return reject(new Error('tailscaled socket not found'));
    const req = http.request({
      socketPath: sock,
      path: pathWithQuery,
      method: 'GET',
      headers: { Host: 'local-tailscaled.sock' },
      timeout: timeoutMs,
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        if (res.statusCode !== 200) return reject(new Error(`whois HTTP ${res.statusCode}`));
        try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
        catch (e) { reject(e); }
      });
    });
    req.on('timeout', () => req.destroy(new Error('whois timeout')));
    req.on('error', reject);
    req.end();
  });
}

async function resolveTailscale(req) {
  const result = {
    available: false,
    fromServe: false,
    login: '',
    name: '',
    nodeStableId: '',
    viaWhois: false,
  };
  if (!isLoopbackAddress(req.socket && req.socket.remoteAddress)) return result;
  const loginRaw = req.headers['tailscale-user-login'];
  const nameRaw = req.headers['tailscale-user-name'];
  const headersInfo = req.headers['tailscale-headers-info'];
  // Funnel public 443 requests do not receive a Tailscale node-login identity.
  // Only use Tailnet identity when Serve actually supplies identity headers.
  if (!loginRaw && !nameRaw && !headersInfo) return result;
  if (!config.tailscaleFqdn) return result;
  if (requestHostname(req) !== config.tailscaleFqdn) return result;

  const xffParts = String(req.headers['x-forwarded-for'] || '').split(',').map((s) => s.trim()).filter(Boolean);
  // Use the last hop, which is the address appended by the nearest proxy (Tailscale Serve)
  // rather than any client-supplied leading X-Forwarded-For value.
  const xff = xffParts.length ? xffParts[xffParts.length - 1] : '';
  result.fromServe = Boolean(loginRaw || nameRaw || headersInfo || xff);
  result.login = decodeRfc2047(Array.isArray(loginRaw) ? loginRaw[0] : loginRaw);
  result.name = decodeRfc2047(Array.isArray(nameRaw) ? nameRaw[0] : nameRaw);

  if (xff && !isLoopbackAddress(xff)) {
    try {
      const addr = xff.includes(':') && !xff.startsWith('[') ? `[${xff}]:443` : `${xff}:443`;
      const who = await localApiGet(`/localapi/v0/whois?addr=${encodeURIComponent(addr)}`);
      const node = who && who.Node;
      const stableId = node && node.StableID ? String(node.StableID) : '';
      const profileLogin = who && who.UserProfile && who.UserProfile.LoginName ? String(who.UserProfile.LoginName) : '';
      if (stableId && (!result.login || !profileLogin || profileLogin.toLowerCase() === result.login.toLowerCase())) {
        result.nodeStableId = stableId;
        result.viaWhois = true;
        if (!result.login && profileLogin) result.login = profileLogin;
      }
    } catch (_) {
      // Tailscale LocalAPI may be unavailable/permission-restricted; fall back honestly.
    }
  }
  result.available = Boolean(result.login || result.nodeStableId);
  return result;
}

function strengthDisclosure(strength, lockLoginToDevice) {
  const lockNote = lockLoginToDevice
    ? ' Logins to each account are currently locked to its original device (LOCK_LOGIN_TO_DEVICE=true).'
    : ' Logins are allowed from other tailnet devices (LOCK_LOGIN_TO_DEVICE=false).';
  if (strength === 'tailscale-node') {
    return 'Device lock: strong — Tailscale node identity (resolved from Tailscale Serve + LocalAPI whois) identifies this device. One account per device; an admin can exempt or unbind this device.' + lockNote;
  }
  if (strength === 'tailnet-browser') {
    return 'Device lock: weaker — Tailscale recognized your tailnet login, but Tailscale Serve did not provide a per-device node ID, so this device is identified by a random 256-bit httpOnly cookie token + IndexedDB install token + light browser fingerprint hash. Clearing site data or using a private window creates a new device identity.' + lockNote;
  }
  return 'Device lock: weaker — no Tailscale device identity was available, so this device is identified by a random 256-bit httpOnly cookie token + IndexedDB install token + light browser fingerprint hash. Clearing site data, using a private window, or using another browser creates a new device identity.' + lockNote;
}

/**
 * Resolve and upsert the current device record.
 * Tailscale node StableID is used when available via LocalAPI whois; otherwise a
 * random 256-bit device token in an httpOnly cookie, recoverable through an
 * IndexedDB-stored install token, plus a light fingerprint hash.
 */
async function resolveDevice(req, res, db) {
  const ts = await resolveTailscale(req);
  const cookies = parseCookies(req);
  const t = now();
  const fpRaw = typeof req.headers['x-device-fingerprint'] === 'string' ? req.headers['x-device-fingerprint'].trim().toLowerCase() : '';
  const fingerprint = FINGERPRINT_RE.test(fpRaw) ? fpRaw : null;
  const installRaw = typeof req.headers['x-device-install-token'] === 'string' ? req.headers['x-device-install-token'].trim() : '';
  const installHash = TOKEN_RE.test(installRaw) ? tokenHash(installRaw) : null;

  if (ts.nodeStableId) {
    const deviceKey = `tsnode:${ts.nodeStableId}`;
    let device = db.prepare('SELECT * FROM devices WHERE device_key = ?').get(deviceKey);
    if (!device) {
      const info = db.prepare(`
        INSERT INTO devices (device_key, strength, tailscale_login, node_stable_id, token_hash, install_token_hash, fingerprint_hash, created_at, last_seen_at)
        VALUES (?, 'tailscale-node', ?, ?, NULL, ?, ?, ?, ?)
      `).run(deviceKey, ts.login || null, ts.nodeStableId, installHash, fingerprint, t, t);
      device = db.prepare('SELECT * FROM devices WHERE id = ?').get(Number(info.lastInsertRowid));
    } else {
      db.prepare(`
        UPDATE devices SET
          strength = 'tailscale-node',
          tailscale_login = COALESCE(?, tailscale_login),
          node_stable_id = COALESCE(?, node_stable_id),
          install_token_hash = COALESCE(install_token_hash, ?),
          fingerprint_hash = COALESCE(?, fingerprint_hash),
          last_seen_at = ?
        WHERE id = ?
      `).run(ts.login || null, ts.nodeStableId, installHash, fingerprint, t, device.id);
      device = db.prepare('SELECT * FROM devices WHERE id = ?').get(device.id);
    }
    return {
      device,
      token: '',
      newToken: false,
      tailscale: ts,
      strength: 'tailscale-node',
      disclosure: strengthDisclosure('tailscale-node', config.lockLoginToDevice),
    };
  }

  const strength = ts.fromServe && ts.login ? 'tailnet-browser' : 'browser';
  const cookieToken = typeof cookies.gcw_device === 'string' && TOKEN_RE.test(cookies.gcw_device) ? cookies.gcw_device : '';
  const cookieHash = cookieToken ? tokenHash(cookieToken) : null;

  let device = null;
  if (cookieHash) {
    device = db.prepare("SELECT * FROM devices WHERE token_hash = ? AND strength != 'tailscale-node'").get(cookieHash);
  }
  let recoveredByInstall = false;
  if (!device && installHash) {
    device = db.prepare("SELECT * FROM devices WHERE install_token_hash = ? AND strength != 'tailscale-node' ORDER BY id LIMIT 1").get(installHash);
    if (device) recoveredByInstall = true;
  }

  let newToken = false;
  let newCookieToken = cookieToken;
  if (!device) {
    newCookieToken = randomToken();
    const tHash = tokenHash(newCookieToken);
    const deviceKey = `browser:${randomToken()}`;
    const info = db.prepare(`
      INSERT INTO devices (device_key, strength, tailscale_login, node_stable_id, token_hash, install_token_hash, fingerprint_hash, created_at, last_seen_at)
      VALUES (?, ?, ?, NULL, ?, ?, ?, ?, ?)
    `).run(deviceKey, strength, ts.login || null, tHash, installHash, fingerprint, t, t);
    device = db.prepare('SELECT * FROM devices WHERE id = ?').get(Number(info.lastInsertRowid));
    newToken = true;
  } else {
    const tokenMatches = cookieHash && cookieHash === device.token_hash;
    if (recoveredByInstall || !tokenMatches) {
      // Re-issue the httpOnly cookie token while keeping the same device record.
      newCookieToken = randomToken();
      const tHash = tokenHash(newCookieToken);
      db.prepare(`
        UPDATE devices SET
          strength = ?, tailscale_login = COALESCE(?, tailscale_login),
          token_hash = ?, install_token_hash = COALESCE(install_token_hash, ?),
          fingerprint_hash = COALESCE(?, fingerprint_hash), last_seen_at = ?
        WHERE id = ?
      `).run(strength, ts.login || null, tHash, installHash, fingerprint, t, device.id);
      newToken = true;
    } else {
      db.prepare(`
        UPDATE devices SET
          strength = ?, tailscale_login = COALESCE(?, tailscale_login),
          install_token_hash = COALESCE(install_token_hash, ?),
          fingerprint_hash = COALESCE(?, fingerprint_hash), last_seen_at = ?
        WHERE id = ?
      `).run(strength, ts.login || null, installHash, fingerprint, t, device.id);
    }
    device = db.prepare('SELECT * FROM devices WHERE id = ?').get(device.id);
  }
  if (newToken) setDeviceCookie(req, res, newCookieToken);

  return {
    device,
    token: newCookieToken,
    newToken,
    tailscale: ts,
    strength,
    disclosure: strengthDisclosure(strength, config.lockLoginToDevice),
  };
}

function createSession(req, res, db, userId, deviceId) {
  const token = randomToken();
  const csrfToken = randomToken();
  const t = now();
  const expiresAt = t + config.sessionTtlMs;
  db.prepare(`
    INSERT INTO sessions (token_hash, user_id, device_id, csrf_token, created_at, expires_at)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(tokenHash(token), userId, deviceId || null, csrfToken, t, expiresAt);
  setCsrfCookie(req, res, csrfToken);
  setSessionCookie(req, res, token);
  return { token, csrfToken, expiresAt };
}

function getSession(req, db) {
  const cookies = parseCookies(req);
  const raw = cookies.gcw_session;
  if (!raw || !TOKEN_RE.test(raw)) return null;
  const th = tokenHash(raw);
  const row = db.prepare(`
    SELECT s.token_hash, s.user_id, s.device_id, s.csrf_token, s.created_at, s.expires_at,
           u.username, u.status, u.role
    FROM sessions s JOIN users u ON u.id = s.user_id
    WHERE s.token_hash = ?
  `).get(th);
  if (!row) return null;
  if (row.expires_at <= now() || row.status !== 'active') {
    db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(th);
    return null;
  }
  return {
    tokenHash: row.token_hash,
    userId: row.user_id,
    deviceId: row.device_id,
    csrfToken: row.csrf_token,
    username: row.username,
    role: row.role,
    expiresAt: row.expires_at,
  };
}

function destroySession(req, res, db, session) {
  if (session && session.tokenHash) {
    db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(session.tokenHash);
  }
  clearSessionCookie(req, res);
}

function csrfValid(req, session) {
  const method = String(req.method || 'GET').toUpperCase();
  if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) return true;
  // Browser origin check when Origin is present.
  const origin = req.headers.origin;
  if (origin) {
    try {
      const o = new URL(origin);
      if (!req.headers.host || o.host.toLowerCase() !== String(req.headers.host).toLowerCase()) return false;
    } catch (_) { return false; }
  }
  const header = req.headers['x-csrf-token'];
  if (typeof header !== 'string' || !header) return false;
  if (session) return safeEqual(header, session.csrfToken);
  const cookies = parseCookies(req);
  const cookieToken = cookies.gcw_csrf;
  if (!cookieToken || !TOKEN_RE.test(cookieToken)) return false;
  return safeEqual(header, cookieToken);
}

function createRateLimiters() {
  const loginAttempts = new Map();
  const ipWindows = new Map();

  function pruneMap(map, maxSize = 2000) {
    if (map.size <= maxSize) return;
    const cutoff = now() - Math.max(config.loginWindowMs, config.chatRateWindowMs, config.signupIpWindowMs, 60_000);
    for (const [k, v] of map) {
      const t = Array.isArray(v) ? (v[v.length - 1] || 0) : (v.lockedUntil || v.firstAt || 0);
      if (t < cutoff) map.delete(k);
    }
    while (map.size > maxSize) map.delete(map.keys().next().value);
  }

  function slidingAllow(key, max, windowMs) {
    pruneMap(ipWindows);
    const t = now();
    const arr = (ipWindows.get(key) || []).filter((x) => x > t - windowMs);
    if (arr.length >= max) {
      const retryMs = Math.max(1000, arr[0] + windowMs - t);
      ipWindows.set(key, arr);
      return { allowed: false, retryAfterSec: Math.ceil(retryMs / 1000) };
    }
    arr.push(t);
    ipWindows.set(key, arr);
    return { allowed: true, remaining: max - arr.length };
  }

  function loginLockState(username) {
    const key = username.toLowerCase();
    const entry = loginAttempts.get(key);
    if (!entry) return { locked: false };
    const t = now();
    if (entry.lockedUntil && entry.lockedUntil > t) {
      return { locked: true, retryAfterSec: Math.ceil((entry.lockedUntil - t) / 1000) };
    }
    if ((entry.lockedUntil && entry.lockedUntil <= t) || (t - entry.firstAt > config.loginWindowMs)) {
      loginAttempts.delete(key);
      return { locked: false };
    }
    return { locked: false };
  }

  function recordLoginFailure(username) {
    pruneMap(loginAttempts);
    const key = username.toLowerCase();
    const t = now();
    let entry = loginAttempts.get(key);
    if (!entry || (t - entry.firstAt > config.loginWindowMs && (!entry.lockedUntil || entry.lockedUntil <= t))) {
      entry = { count: 0, firstAt: t, lockedUntil: 0 };
    }
    entry.count += 1;
    if (entry.count >= config.loginMaxFailures) {
      entry.lockedUntil = t + config.loginLockMs;
    }
    loginAttempts.set(key, entry);
    return { locked: entry.lockedUntil > t, retryAfterSec: entry.lockedUntil > t ? Math.ceil((entry.lockedUntil - t) / 1000) : 0, count: entry.count };
  }

  function clearLoginFailures(username) {
    loginAttempts.delete(username.toLowerCase());
  }

  // Per-user burst limiter for expensive non-chat endpoints (vision, archive).
  const burstWindows = new Map();
  function checkBurstRate(userId, kind, max) {
    pruneMap(burstWindows);
    const key = `b:${kind}:${userId}`;
    const windowMs = config.burstWindowMs;
    const t = now();
    const arr = (burstWindows.get(key) || []).filter((x) => x > t - windowMs);
    if (arr.length >= max) {
      burstWindows.set(key, arr);
      return { allowed: false, retryAfterSec: Math.max(1, Math.ceil((arr[0] + windowMs - t) / 1000)) };
    }
    arr.push(t);
    burstWindows.set(key, arr);
    return { allowed: true, remaining: max - arr.length };
  }

  const chatWindows = new Map();
  function checkChatRate(userId) {
    pruneMap(chatWindows);
    const key = `u:${userId}`;
    const t = now();
    const arr = (chatWindows.get(key) || []).filter((x) => x > t - config.chatRateWindowMs);
    if (arr.length >= config.chatRateMax) {
      chatWindows.set(key, arr);
      return { allowed: false, retryAfterSec: Math.max(1, Math.ceil((arr[0] + config.chatRateWindowMs - t) / 1000)) };
    }
    arr.push(t);
    chatWindows.set(key, arr);
    return { allowed: true, remaining: config.chatRateMax - arr.length };
  }

  return {
    loginLockState,
    recordLoginFailure,
    clearLoginFailures,
    checkChatRate,
    checkVisionRate(userId) { return checkBurstRate(userId, 'vision', config.visionRateMax); },
    checkArchiveRate(userId) { return checkBurstRate(userId, 'archive', config.archiveRateMax); },
    checkSandboxRate(userId) { return checkBurstRate(userId, 'sandbox', config.sandboxRateMax); },
    checkLoginIp(ip) { return slidingAllow(`login:${ip}`, config.loginIpMaxAttempts, config.loginWindowMs); },
    checkSignupIp(ip) { return slidingAllow(`signup:${ip}`, config.signupIpMax, config.signupIpWindowMs); },
  };
}

function looksLikeSecret(text) {
  const s = String(text || '');
  const patterns = [
    /tvly-[A-Za-z0-9_-]{10,}/i,
    /\bsk-[A-Za-z0-9_-]{16,}\b/,
    /\bgh[pousr]_[A-Za-z0-9]{20,}\b/,
    /\bgithub_pat_[A-Za-z0-9_]{20,}\b/,
    /\bAKIA[0-9A-Z]{16}\b/,
    /\bAIza[0-9A-Za-z_-]{30,}\b/,
    /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/,
    /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/,
    /\b(?:my\s+)?(?:password|passwd|passcode|pin)\s*(?:is|[:=])\s*\S+/i,
    /\b(?:api[ _-]?key|access[ _-]?token|auth[ _-]?token|secret[ _-]?key|client[ _-]?secret)\s*(?:is|[:=])\s*\S+/i,
    /\b(?:password|passwd|passcode)\s*[:=]\s*\S+/i,
  ];
  return patterns.some((re) => re.test(s));
}

function validateMemoryContent(raw) {
  if (typeof raw !== 'string') return { ok: false, error: 'Memory text is required.' };
  const content = raw.replace(/\s+/g, ' ').trim();
  if (!content) return { ok: false, error: 'Memory text cannot be empty.' };
  if (content.length > config.maxMemoryChars) return { ok: false, error: `Memory must be ${config.maxMemoryChars} characters or fewer.` };
  if (looksLikeSecret(content)) return { ok: false, error: 'Refusing to save this: it looks like a password, token, or API key.' };
  return { ok: true, value: content };
}

module.exports = {
  ARGON2_OPTIONS,
  TOKEN_RE,
  tokenHash,
  randomToken,
  safeEqual,
  hashPassword,
  verifyPassword,
  validateUsername,
  validatePassword,
  validateMemoryContent,
  looksLikeSecret,
  parseCookies,
  appendSetCookie,
  requestHostname,
  isLoopbackAddress,
  isHttpsRequest,
  setCsrfCookie,
  ensureCsrfCookie,
  rotateCsrfCookie,
  setSessionCookie,
  clearSessionCookie,
  resolveTailscale,
  resolveDevice,
  strengthDisclosure,
  createSession,
  getSession,
  destroySession,
  csrfValid,
  createRateLimiters,
};
