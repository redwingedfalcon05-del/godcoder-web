'use strict';

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');

function findChrome() {
  const candidates = [
    process.env.CHROME_PATH,
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ].filter(Boolean);
  for (const candidate of candidates) {
    try { if (fs.existsSync(candidate)) return candidate; } catch (_) {}
  }
  return null;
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

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function launchChrome({ width = 1280, height = 900 } = {}) {
  const chromePath = findChrome();
  if (!chromePath) throw new Error('No Chrome/Chromium binary found; set CHROME_PATH to run browser tests.');
  const dir = fs.mkdtempSync(path.join('/tmp/opencode', 'gcw-chrome-'));
  const port = await freePort();
  const proc = spawn(chromePath, [
    '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
    '--disable-extensions', '--disable-background-networking', '--disable-component-update',
    '--disable-sync', '--disable-translate', '--mute-audio',
    `--remote-debugging-port=${port}`, `--user-data-dir=${dir}`, `--window-size=${width},${height}`,
    'about:blank',
  ], { stdio: ['ignore', 'ignore', 'pipe'] });
  let stderr = '';
  proc.stderr.on('data', (c) => { stderr += c.toString(); });
  const base = `http://127.0.0.1:${port}`;
  let version = null;
  for (let i = 0; i < 100; i++) {
    try {
      const r = await fetch(`${base}/json/version`);
      if (r.ok) { version = await r.json(); break; }
    } catch (_) {}
    await sleep(100);
  }
  if (!version) {
    try { proc.kill('SIGKILL'); } catch (_) {}
    throw new Error('Chrome failed to start: ' + stderr.slice(0, 500));
  }

  async function newPage() {
    const r = await fetch(`${base}/json/new?about:blank`, { method: 'PUT' });
    const target = await r.json();
    const ws = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
    let seq = 0;
    const pending = new Map();
    const listeners = new Map();
    ws.onmessage = (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && pending.has(msg.id)) {
        const { resolve, reject } = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message + ' ' + (msg.error.data || '')));
        else resolve(msg.result);
      } else if (msg.method) {
        for (const fn of listeners.get(msg.method) || []) fn(msg.params);
      }
    };
    function send(method, params = {}) {
      const id = ++seq;
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        ws.send(JSON.stringify({ id, method, params }));
      });
    }
    function on(method, fn) {
      if (!listeners.has(method)) listeners.set(method, []);
      listeners.get(method).push(fn);
    }
    await send('Page.enable');
    await send('Runtime.enable');
    await send('Log.enable');
    await send('Network.enable');
    const events = { exceptions: [], console: [], logs: [], failedRequests: [] };
    on('Runtime.exceptionThrown', (p) => events.exceptions.push(p.exceptionDetails && (p.exceptionDetails.exception?.description || p.exceptionDetails.text)));
    on('Runtime.consoleAPICalled', (p) => events.console.push({ type: p.type, text: p.args.map((a) => a.value !== undefined ? String(a.value) : (a.description || '')).join(' ') }));
    on('Log.entryAdded', (p) => events.logs.push({ level: p.entry.level, text: p.entry.text, source: p.entry.source }));
    on('Network.loadingFailed', (p) => { if (!p.canceled) events.failedRequests.push(p.errorText); });

    async function evaluate(expression) {
      const res = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture: true });
      if (res.exceptionDetails) {
        throw new Error('eval failed: ' + (res.exceptionDetails.exception?.description || res.exceptionDetails.text));
      }
      return res.result.value;
    }
    async function navigate(url) {
      const loaded = new Promise((resolve) => {
        const handler = () => {
          const list = listeners.get('Page.loadEventFired') || [];
          const idx = list.indexOf(handler);
          if (idx >= 0) list.splice(idx, 1);
          resolve();
        };
        on('Page.loadEventFired', handler);
      });
      await send('Page.navigate', { url });
      await loaded;
    }
    async function waitFor(expression, timeout = 12000, interval = 80) {
      const start = Date.now();
      let lastErr = null;
      while (Date.now() - start < timeout) {
        try {
          if (await evaluate(expression)) return true;
        } catch (err) { lastErr = err; }
        await sleep(interval);
      }
      throw new Error(`waitFor timed out: ${expression}${lastErr ? ` (${lastErr.message})` : ''}`);
    }
    async function setViewport(width, height, mobile = false) {
      await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile });
    }
    function close() { try { ws.close(); } catch (_) {} }
    return { send, on, evaluate, navigate, waitFor, setViewport, close, events };
  }

  function close() {
    try { proc.kill('SIGTERM'); } catch (_) {}
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {}
  }
  return { proc, port, base, newPage, close };
}

module.exports = { launchChrome, findChrome };
