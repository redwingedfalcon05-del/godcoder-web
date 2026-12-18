'use strict';

const { spawn } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');

function randomToken() {
  return crypto.randomBytes(32).toString('base64url');
}
function randomFingerprint() {
  return crypto.randomBytes(32).toString('hex');
}
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const port = srv.address().port;
      srv.close(() => resolve(port));
    });
  });
}

async function waitForHttp(url, timeoutMs = 10000) {
  const start = Date.now();
  let lastErr = null;
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(url);
      if (res.ok) return;
      lastErr = new Error(`HTTP ${res.status}`);
    } catch (err) { lastErr = err; }
    await sleep(80);
  }
  throw new Error(`Timed out waiting for ${url}: ${lastErr && lastErr.message}`);
}

function makeTempDir(prefix = 'godcoder-test-') {
  return fs.mkdtempSync(path.join('/tmp/opencode', prefix));
}

async function startApp({ dbPath, port, env = {} }) {
  const actualPort = port || await freePort();
  const childEnv = {
    ...process.env,
    APP_PORT: String(actualPort),
    GODCODER_DB_PATH: dbPath,
    SESSION_SECRET: process.env.TEST_SESSION_SECRET || crypto.randomBytes(32).toString('hex'),
    TAILSCALE_FQDN: '',
    TAVILY_API_KEY: '',
    OLLAMA_MODEL: 'godcoder',
    ...env,
  };
  // Make sure .env values cannot leak into test instances.
  if (env.TAILSCALE_FQDN === undefined) childEnv.TAILSCALE_FQDN = '';
  if (env.TAVILY_API_KEY === undefined) childEnv.TAVILY_API_KEY = '';
  let output = '';
  const proc = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: childEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  proc.stdout.on('data', (c) => { output += c.toString(); });
  proc.stderr.on('data', (c) => { output += c.toString(); });
  const baseUrl = `http://127.0.0.1:${actualPort}`;
  try {
    await waitForHttp(`${baseUrl}/healthz`);
  } catch (err) {
    try { proc.kill('SIGKILL'); } catch (_) {}
    throw new Error(`App failed to start: ${err.message}\n${output}`);
  }
  return {
    proc,
    port: actualPort,
    baseUrl,
    dbPath,
    env: childEnv,
    output: () => output,
    async stop(signal = 'SIGTERM') {
      if (proc.exitCode !== null) return proc.exitCode;
      const exited = new Promise((resolve) => proc.once('exit', (code) => resolve(code)));
      try { proc.kill(signal); } catch (_) {}
      const result = await Promise.race([
        exited,
        sleep(6000).then(() => 'timeout'),
      ]);
      if (result === 'timeout') {
        try { proc.kill('SIGKILL'); } catch (_) {}
      }
      return result;
    },
  };
}

class Client {
  constructor(baseUrl, opts = {}) {
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.cookies = new Map();
    this.csrfToken = '';
    this.installToken = opts.installToken === null ? '' : (opts.installToken || randomToken());
    this.fingerprint = opts.fingerprint === null ? '' : (opts.fingerprint || randomFingerprint());
    this.extraHeaders = opts.headers || {};
    this.user = null;
    this.lastMe = null;
  }

  storeCookies(headers) {
    const list = typeof headers.getSetCookie === 'function' ? headers.getSetCookie() : [];
    for (const raw of list) {
      const parts = raw.split(';').map((s) => s.trim());
      const eq = parts[0].indexOf('=');
      if (eq < 1) continue;
      const name = parts[0].slice(0, eq);
      const value = parts[0].slice(eq + 1);
      let remove = value === '';
      let expired = false;
      for (const attr of parts.slice(1)) {
        const [k, v] = attr.split('=');
        if (/^max-age$/i.test(k) && Number(v) <= 0) remove = true;
        if (/^expires$/i.test(k)) {
          const t = Date.parse(v);
          if (Number.isFinite(t) && t <= Date.now()) expired = true;
        }
      }
      if (remove || expired) this.cookies.delete(name);
      else this.cookies.set(name, value);
    }
  }

  cookieHeader() {
    return Array.from(this.cookies.entries()).map(([k, v]) => `${k}=${v}`).join('; ');
  }

  buildHeaders(method, hasJsonBody, opts = {}) {
    const headers = { ...this.extraHeaders, ...(opts.headers || {}) };
    const cookie = this.cookieHeader();
    if (cookie) headers.Cookie = cookie;
    if (hasJsonBody) headers['Content-Type'] = 'application/json';
    if (!['GET', 'HEAD'].includes(method) && opts.csrf !== false) {
      headers['X-CSRF-Token'] = opts.csrfToken !== undefined ? opts.csrfToken : this.csrfToken;
    }
    if (this.installToken && opts.deviceHeaders !== false) headers['X-Device-Install-Token'] = this.installToken;
    if (this.fingerprint && opts.deviceHeaders !== false) headers['X-Device-Fingerprint'] = this.fingerprint;
    if (opts.origin) headers.Origin = opts.origin;
    return headers;
  }

  async request(pathname, opts = {}) {
    const method = (opts.method || 'GET').toUpperCase();
    const hasBody = opts.body !== undefined;
    const headers = this.buildHeaders(method, hasBody, opts);
    let res;
    try {
      res = await fetch(this.baseUrl + pathname, {
        method,
        headers,
        body: hasBody ? JSON.stringify(opts.body) : undefined,
        signal: opts.signal,
        redirect: opts.redirect || 'follow',
      });
    } catch (err) {
      if (err && err.name === 'AbortError') throw err;
      const e = new Error(`Request error: ${err && err.message}`);
      e.cause = err;
      throw e;
    }
    this.storeCookies(res.headers);
    const buf = Buffer.from(await res.arrayBuffer());
    const ct = res.headers.get('content-type') || '';
    let json = null;
    let text = '';
    if (ct.includes('application/json')) {
      text = buf.toString('utf8');
      try { json = JSON.parse(text); } catch (_) {}
      if (json && typeof json.csrfToken === 'string' && json.csrfToken) this.csrfToken = json.csrfToken;
    } else {
      text = buf.toString('utf8');
    }
    return { status: res.status, headers: res.headers, body: buf, text, json, contentType: ct };
  }

  get(pathname, opts = {}) { return this.request(pathname, { ...opts, method: 'GET' }); }
  post(pathname, body, opts = {}) { return this.request(pathname, { ...opts, method: 'POST', body: body === undefined ? {} : body }); }
  put(pathname, body, opts = {}) { return this.request(pathname, { ...opts, method: 'PUT', body }); }
  patch(pathname, body, opts = {}) { return this.request(pathname, { ...opts, method: 'PATCH', body }); }
  del(pathname, opts = {}) { return this.request(pathname, { ...opts, method: 'DELETE' }); }

  async me() {
    const r = await this.get('/api/me');
    if (r.json) {
      this.lastMe = r.json;
      this.user = r.json.user || null;
    }
    return r;
  }

  async signup(username, password) {
    const r = await this.post('/api/auth/signup', { username, password });
    if (r.status === 201 && r.json) {
      this.user = r.json.user;
      this.csrfToken = r.json.csrfToken;
    }
    return r;
  }

  async login(username, password) {
    const r = await this.post('/api/auth/login', { username, password });
    if (r.status === 200 && r.json) {
      this.user = r.json.user;
      this.csrfToken = r.json.csrfToken;
    }
    return r;
  }

  async stream(pathname, body, opts = {}) {
    const method = 'POST';
    const headers = this.buildHeaders(method, true, opts);
    if (opts.accept !== undefined) headers.Accept = opts.accept;
    const res = await fetch(this.baseUrl + pathname, {
      method,
      headers,
      body: JSON.stringify(body === undefined ? {} : body),
      signal: opts.signal,
    });
    this.storeCookies(res.headers);
    const events = [];
    if (!res.ok) {
      const text = await res.text();
      let json = null;
      try { json = JSON.parse(text); } catch (_) {}
      return { status: res.status, events, terminal: null, errorBody: json || text, headers: res.headers };
    }
    if (!res.body) throw new Error('No response body stream');
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let terminal = null;
    let frames = 0;

    const processFrame = async (frame) => {
      let event = 'message';
      const dataLines = [];
      for (const rawLine of frame.split('\n')) {
        const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
        if (line.startsWith('event:')) event = line.slice(6).trim();
        else if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart());
      }
      if (!dataLines.length) return;
      let data = null;
      try { data = JSON.parse(dataLines.join('\n')); } catch (_) { return; }
      const entry = { event, data, at: Date.now() };
      events.push(entry);
      if (['done', 'stopped', 'error'].includes(event)) terminal = entry;
      if (opts.onEvent) await opts.onEvent(event, data, entry);
    };

    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let idx;
        while ((idx = buffer.indexOf('\n\n')) >= 0) {
          const frame = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 2);
          frames += 1;
          await processFrame(frame);
        }
      }
      if (buffer.trim()) {
        frames += 1;
        await processFrame(buffer);
      }
    } catch (err) {
      if (opts.captureAbort) {
        return { status: res.status, events, terminal, aborted: true, error: err, headers: res.headers };
      }
      throw err;
    }
    return { status: res.status, events, terminal, headers: res.headers, frames };
  }
}

function adminEnv(env, extra = {}) {
  return {
    ...process.env,
    GODCODER_DB_PATH: env.dbPath || env.GODCODER_DB_PATH,
    SESSION_SECRET: env.SESSION_SECRET || process.env.TEST_SESSION_SECRET,
    TAILSCALE_FQDN: '',
    TAVILY_API_KEY: '',
    ...extra,
  };
}

module.exports = {
  ROOT,
  randomToken,
  randomFingerprint,
  sleep,
  freePort,
  waitForHttp,
  makeTempDir,
  startApp,
  Client,
  adminEnv,
};
