'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const { DatabaseSync } = require('node:sqlite');

const {
  ROOT,
  sleep,
  freePort,
  makeTempDir,
  startApp,
  Client,
  adminEnv,
} = require('./helpers');
const config = require('../lib/config');
const { createMockOllama } = require('./mock-ollama');

const BASE_SYSTEM = 'Author: JackXtop. You are a fast, precise coding agent. Use your own knowledge first, search for factual or current information instead of guessing, make small working edits, cite real source URLs when search is used, and keep going until the task is done.';
const PASSWORD_ALICE = 'alice-strong-pass-1';

let passed = 0;
async function test(name, fn) {
  process.stdout.write(`- ${name}\n`);
  try {
    await fn();
    passed += 1;
    console.log('  ok');
  } catch (err) {
    console.error(`  FAILED: ${name}`);
    throw err;
  }
}

function waitUntil(fn, timeoutMs = 8000, intervalMs = 25) {
  const caller = new Error().stack.split('\n').slice(2, 4).join(' | ');
  return new Promise((resolve, reject) => {
    const start = Date.now();
    let lastErr = null;
    const tick = async () => {
      try {
        const value = await fn();
        if (value) return resolve(value);
      } catch (err) { lastErr = err; }
      if (Date.now() - start > timeoutMs) {
        return reject(new Error(`waitUntil timed out (${caller})${lastErr ? `: ${lastErr.message}` : ''}`));
      }
      setTimeout(tick, intervalMs);
    };
    tick();
  });
}

function eventsNamed(stream, name) {
  return stream.events.filter((e) => e.event === name);
}

function assertNoSecrets(text, secrets, label) {
  for (const secret of secrets) {
    if (!secret) continue;
    assert.ok(!String(text).includes(secret), `${label} leaked a secret value`);
  }
}

(async () => {
  console.log('API / integration tests');

  const testSecret = crypto.randomBytes(32).toString('hex');
  const tmpDir = makeTempDir('api-');
  const dbPath = path.join(tmpDir, 'godcoder-test.db');
  const mock = createMockOllama();
  const mockPort = await mock.listen(0);
  const mockUrl = `http://127.0.0.1:${mockPort}`;
  const commonEnv = {
    OLLAMA_URL: mockUrl,
    SESSION_SECRET: testSecret,
    NODE_ENV: 'test',
    LOGIN_MAX_FAILURES: '3',
    LOGIN_LOCK_MINUTES: '1',
    LOGIN_IP_MAX_ATTEMPTS: '500',
    SIGNUP_IP_MAX: '500',
    CHAT_RATE_LIMIT_MAX: '500',
    CHAT_RATE_LIMIT_WINDOW_SECONDS: '60',
    MAX_QUEUE_WAIT: '20',
    TAILSCALE_FQDN: '',
    TAVILY_API_KEY: '',
    LOCK_LOGIN_TO_DEVICE: 'false',
  };
  let app = await startApp({ dbPath, env: commonEnv });
  const mainPort = app.port;
  const extraApps = [];

  const mockStats = async () => (await fetch(`${mockUrl}/debug/stats`)).json();
  const mockReset = async () => { await fetch(`${mockUrl}/debug/reset`, { method: 'POST' }); mock.reset(); };

  function queryMain(sql, params = []) {
    const db = new DatabaseSync(dbPath);
    try { return db.prepare(sql).all(...params); } finally { db.close(); }
  }

  function runAdmin(args, extraEnv = {}) {
    return spawnSync(process.execPath, ['scripts/admin.js', ...args], {
      cwd: ROOT,
      env: adminEnv(app.env, extraEnv),
      encoding: 'utf8',
      input: '',
      timeout: 20000,
    });
  }

  let alice;
  let bob;
  let carol;
  let aliceDeviceId;
  let aliceInstallToken;
  let aliceFingerprint;
  let bobMemoryId;
  let aliceChatId;
  let bobChatId;

  try {
    await test('health, static app, headers, cookies and no secret exposure', async () => {
      const h = await fetch(`${app.baseUrl}/healthz`);
      assert.equal(h.status, 200);
      assert.deepEqual(await h.json(), { ok: true, queue: { active: false, waiting: 0 } });

      const home = await fetch(`${app.baseUrl}/`);
      assert.equal(home.status, 200);
      assert.match(home.headers.get('content-security-policy'), /default-src 'self'/);
      assert.equal(home.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(home.headers.get('x-frame-options'), 'DENY');
      const html = await home.text();
      assert.match(html, /godcoder/);
      assert.match(html, /\/vendor\/marked\.umd\.js/);
      assert.match(html, /\/vendor\/purify\.min\.js/);
      assert.match(html, /\/vendor\/highlight\.min\.js/);
      assert.match(html, /\/app\.js/);
      assertNoSecrets(html, [testSecret, 'TAVILY_API_KEY='], 'index.html');

      const asset = async (p, typeRe) => {
        const r = await fetch(`${app.baseUrl}${p}`);
        assert.equal(r.status, 200, p);
        assert.match(r.headers.get('content-type') || '', typeRe, p);
        return r;
      };
      const js = await (await asset('/app.js', /javascript/)).text();
      assertNoSecrets(js, [testSecret], 'app.js');
      await asset('/styles.css', /text\/css/);
      await asset('/favicon.svg', /image\/svg\+xml/);
      await asset('/vendor/marked.umd.js', /javascript/);
      await asset('/vendor/purify.min.js', /javascript/);
      await asset('/vendor/highlight.min.js', /javascript/);

      for (const bad of ['/..%2f..%2f.env', '/%2e%2e/%2e%2e/.env', '/.env', '/data/godcoder.db']) {
        const r = await fetch(`${app.baseUrl}${bad}`);
        assert.equal(r.status, 404, bad);
        const t = await r.text();
        assert.ok(!t.includes('SESSION_SECRET'));
      }

      const c = new Client(app.baseUrl);
      const me = await c.me();
      assert.equal(me.status, 200);
      assert.equal(me.json.authenticated, false);
      assert.equal(me.json.user, null);
      assert.equal(me.json.settings, null);
      assert.match(me.json.csrfToken, /^[A-Za-z0-9_-]{43}$/);
      assert.equal(me.json.config.webSearchAvailable, false);
      assert.equal(me.json.config.model, 'godcoder');
      assert.equal(me.json.config.contextWindow, 131072);
      assert.equal(me.json.config.defaultMode, 'general');
      assert.deepEqual(me.json.config.modes, ['coding', 'general']);
      assert.equal(me.json.device.strength, 'browser');
      assert.equal(me.json.device.weaker, true);
      assert.match(me.json.device.disclosure, /weaker/);
      assert.match(me.json.device.disclosure, /256-bit/);
      assert.match(me.json.device.disclosure, /IndexedDB/);
      assert.match(me.json.device.disclosure, /LOCK_LOGIN_TO_DEVICE=false/);
      assertNoSecrets(JSON.stringify(me.json), [testSecret], '/api/me');
      const rawSetCookies = me.headers.getSetCookie();
      const deviceCookie = rawSetCookies.find((s) => s.startsWith('gcw_device='));
      const csrfCookie = rawSetCookies.find((s) => s.startsWith('gcw_csrf='));
      assert.ok(deviceCookie, 'device cookie set');
      assert.match(deviceCookie, /HttpOnly/);
      assert.match(deviceCookie, /SameSite=Lax/);
      assert.ok(csrfCookie, 'csrf cookie set');
      assert.match(csrfCookie, /SameSite=Lax/);
      assert.ok(!/HttpOnly/.test(csrfCookie), 'csrf cookie is readable by script');
      assert.equal(c.cookies.get('gcw_csrf'), me.json.csrfToken);

      const unauth = await c.get('/api/chats');
      assert.equal(unauth.status, 401);
      assert.equal(unauth.json.code, 'unauthenticated');

      const head = await fetch(`${app.baseUrl}/`, { method: 'HEAD' });
      assert.equal(head.status, 200);
    });

    await test('CSRF protection on signup/login and Origin validation', async () => {
      const c = new Client(app.baseUrl);
      await c.me();
      const body = { username: 'csrfuser', password: 'csrf-strong-pass-1' };
      let r = await c.post('/api/auth/signup', body, { csrf: false });
      assert.equal(r.status, 403);
      assert.equal(r.json.code, 'csrf');
      r = await c.post('/api/auth/signup', body, { csrfToken: 'x'.repeat(43) });
      assert.equal(r.status, 403);
      r = await c.post('/api/auth/signup', body, { origin: 'https://evil.example' });
      assert.equal(r.status, 403);
      assert.equal(r.json.code, 'csrf');
      // Correct token + same Origin passes CSRF and reaches validation.
      r = await c.post('/api/auth/signup', { username: 'csrfuser', password: 'short' }, { origin: app.baseUrl });
      assert.equal(r.status, 400);
      assert.match(r.json.error, /at least 10/);
      r = await c.post('/api/auth/login', { username: 'nobody', password: 'whatever-long' }, { csrf: false });
      assert.equal(r.status, 403);
      assert.equal(r.json.code, 'csrf');
      // CSRF is also required for an authenticated mutation.
      alice = c;
      aliceInstallToken = c.installToken;
      aliceFingerprint = c.fingerprint;
      r = await alice.put('/api/settings', { call_me: 'x' }, { csrf: false });
      assert.equal(r.status, 403);
      assert.equal(r.json.code, 'csrf');
    });

    await test('signup validation, argon2id hashing, device binding and fallback recovery', async () => {
      let r = await alice.signup('ab', 'long-enough-pass');
      assert.equal(r.status, 400);
      r = await alice.signup('alice', 'short');
      assert.equal(r.status, 400);
      r = await alice.signup('alice', '123456789');
      assert.equal(r.status, 400);
      assert.match(r.json.error, /at least 10/);
      aliceDeviceId = (await alice.me()).json.device.id;

      r = await alice.signup('Alice', PASSWORD_ALICE);
      assert.equal(r.status, 201);
      assert.equal(r.json.authenticated, true);
      assert.equal(r.json.user.username, 'alice');
      assert.equal(r.json.user.role, 'user');
      assert.equal(r.json.device.id, aliceDeviceId);
      assert.equal(r.json.device.weaker, true);
      assert.match(r.json.csrfToken, /^[A-Za-z0-9_-]{43}$/);
      assert.equal(r.json.settings.personality_preset, 'default');
      assert.equal(r.json.settings.memory_enabled, 1);
      assert.equal(r.json.settings.default_mode, 'general');
      const sessionCookie = r.headers.getSetCookie().find((s) => s.startsWith('gcw_session='));
      assert.ok(sessionCookie);
      assert.match(sessionCookie, /HttpOnly/);
      assert.match(sessionCookie, /SameSite=Lax/);

      const me = await alice.me();
      assert.equal(me.json.authenticated, true);
      assert.equal(me.json.user.username, 'alice');
      assert.equal(me.json.device.id, aliceDeviceId);
      assertNoSecrets(JSON.stringify(me.json), [PASSWORD_ALICE], '/api/me');

      const rows = queryMain('SELECT username, password_hash, device_id FROM users WHERE username = ?', ['alice']);
      assert.equal(rows.length, 1);
      assert.match(rows[0].password_hash, /^\$argon2id\$/);
      assert.ok(!rows[0].password_hash.includes(PASSWORD_ALICE));
      assert.equal(rows[0].device_id, aliceDeviceId);

      // One account per device: same browser/profile refuses a second signup.
      r = await alice.signup('alice-two', 'alice-two-strong-pass');
      assert.equal(r.status, 409);
      assert.equal(r.json.code, 'device_bound');
      assert.match(r.json.error, /already linked/);

      // Logging out does not free the device.
      const out = await alice.post('/api/auth/logout', {});
      assert.equal(out.status, 200);
      assert.equal(out.json.ok, true);
      assert.ok(!alice.cookies.has('gcw_session'));
      const afterLogoutMe = await alice.me();
      assert.equal(afterLogoutMe.json.authenticated, false);
      assert.equal(afterLogoutMe.json.device.id, aliceDeviceId);
      r = await alice.signup('alice-two', 'alice-two-strong-pass');
      assert.equal(r.status, 409);
      assert.equal(r.json.code, 'device_bound');
      r = await alice.login('alice', PASSWORD_ALICE);
      assert.equal(r.status, 200);
      assert.equal(r.json.user.username, 'alice');

      // Clearing cookies but keeping the IndexedDB install token recovers the same device and is still refused.
      const recovered = new Client(app.baseUrl, { installToken: aliceInstallToken, fingerprint: aliceFingerprint });
      const recoveredMe = await recovered.me();
      assert.equal(recoveredMe.json.device.id, aliceDeviceId);
      assert.equal(recoveredMe.json.device.weaker, true);
      r = await recovered.signup('alice-recover', 'alice-recover-pass-1');
      assert.equal(r.status, 409);
      assert.equal(r.json.code, 'device_bound');
      assert.equal((await alice.me()).json.device.id, aliceDeviceId);

      // A fresh device can try the same username, but usernames are unique.
      bob = new Client(app.baseUrl);
      await bob.me();
      r = await bob.signup('alice', 'another-strong-pass');
      assert.equal(r.status, 409);
      assert.equal(r.json.code, 'username_taken');
      r = await bob.signup('bob', 'bob-strong-pass-1');
      assert.equal(r.status, 201);
      assert.notEqual(r.json.device.id, aliceDeviceId);

      // Login from another device is allowed when LOCK_LOGIN_TO_DEVICE=false.
      const aliceAlt = new Client(app.baseUrl);
      await aliceAlt.me();
      r = await aliceAlt.login('alice', PASSWORD_ALICE);
      assert.equal(r.status, 200);
      assert.notEqual(r.json.device.id, aliceDeviceId);
      assert.equal((await aliceAlt.me()).json.user.username, 'alice');

      // Temporary account lockout after repeated failures.
      const locky = new Client(app.baseUrl);
      await locky.me();
      r = await locky.signup('locky', 'locky-strong-pass-1');
      assert.equal(r.status, 201);
      const tester = new Client(app.baseUrl);
      await tester.me();
      r = await tester.login('locky', 'wrong-password-1');
      assert.equal(r.status, 401);
      r = await tester.login('locky', 'wrong-password-2');
      assert.equal(r.status, 401);
      r = await tester.login('locky', 'wrong-password-3');
      assert.equal(r.status, 429);
      assert.equal(r.json.code, 'login_locked');
      assert.ok(Number(r.headers.get('retry-after')) > 0);
      r = await tester.login('locky', 'locky-strong-pass-1');
      assert.equal(r.status, 429);
      assert.equal(r.json.code, 'login_locked');
      // Lockout is per account; a different account can still log in.
      r = await tester.login('alice', PASSWORD_ALICE);
      assert.equal(r.status, 200);
    });

    await test('chat CRUD, streaming SSE, auto-title, search, rename, export, regenerate, edit-last', async () => {
      await mockReset();
      let r = await alice.post('/api/chats', { web_search: false, mode: 'coding' });
      assert.equal(r.status, 201);
      aliceChatId = r.json.chat.id;
      assert.equal(r.json.chat.title, 'New chat');

      const first = await alice.stream(`/api/chats/${aliceChatId}/messages`, { content: 'How do I center a div in CSS?' });
      assert.equal(first.status, 200);
      assert.equal(first.terminal.event, 'done');
      const firstEvents = first.events.map((e) => e.event);
      assert.ok(firstEvents.indexOf('queued') >= 0 && firstEvents.indexOf('queued') < firstEvents.indexOf('started'));
      assert.ok(firstEvents.includes('status'));
      assert.ok(firstEvents.includes('delta'));
      assert.equal(first.terminal.data.stopped, false);
      assert.equal(first.terminal.data.chat.title, 'How do I center a div in CSS?');
      assert.equal(first.terminal.data.message.role, 'assistant');
      assert.equal(first.terminal.data.message.stopped, 0);
      assert.match(first.terminal.data.message.content, /^mock-reply-1/);
      assert.ok(first.terminal.data.usage.promptEvalCount > 0);

      const firstMock = (await mockStats()).requests.at(-1);
      assert.equal(firstMock.model, config.modelCoding);
      assert.equal(firstMock.stream, true);
      assert.equal(firstMock.messages[0].role, 'system');
      assert.ok(firstMock.messages[0].content.startsWith(BASE_SYSTEM));
      assert.deepEqual(firstMock.messages.slice(1), [{ role: 'user', content: 'How do I center a div in CSS?' }]);

      let chat = await alice.get(`/api/chats/${aliceChatId}`);
      assert.equal(chat.status, 200);
      assert.equal(chat.json.chat.title, 'How do I center a div in CSS?');
      assert.deepEqual(chat.json.messages.map((m) => m.role), ['user', 'assistant']);
      assert.equal(chat.json.messages[0].content, 'How do I center a div in CSS?');

      const second = await alice.stream(`/api/chats/${aliceChatId}/messages`, { content: 'SECOND_MARKER beta searchterm' });
      assert.equal(second.terminal.event, 'done');
      assert.equal(second.terminal.data.chat.title, 'How do I center a div in CSS?');
      chat = await alice.get(`/api/chats/${aliceChatId}`);
      assert.equal(chat.json.messages.length, 4);

      let list = await alice.get('/api/chats?q=center');
      assert.ok(list.json.chats.some((c) => c.id === aliceChatId));
      list = await alice.get('/api/chats?q=SECOND_MARKER');
      assert.ok(list.json.chats.some((c) => c.id === aliceChatId));
      list = await alice.get('/api/chats?q=doesnotexist');
      assert.equal(list.json.chats.length, 0);

      r = await alice.patch(`/api/chats/${aliceChatId}`, { title: 'Renamed CSS chat' });
      assert.equal(r.status, 200);
      assert.equal(r.json.chat.title, 'Renamed CSS chat');
      r = await alice.patch(`/api/chats/${aliceChatId}`, { title: '   ' });
      assert.equal(r.status, 400);
      r = await alice.patch(`/api/chats/${aliceChatId}`, { title: 'x'.repeat(81) });
      assert.equal(r.status, 400);
      r = await alice.patch(`/api/chats/${aliceChatId}`, { unknown: true });
      assert.equal(r.status, 400);
      r = await alice.patch(`/api/chats/${aliceChatId}`, { web_search: true });
      assert.equal(r.status, 200);
      assert.equal(r.json.chat.web_search, 1);
      r = await alice.patch(`/api/chats/${aliceChatId}`, { web_search: false });
      assert.equal(r.status, 200);
      assert.equal(r.json.chat.web_search, 0);
      list = await alice.get('/api/chats?q=Renamed');
      assert.ok(list.json.chats.some((c) => c.id === aliceChatId));

      const exp = await alice.get(`/api/chats/${aliceChatId}/export`);
      assert.equal(exp.status, 200);
      assert.match(exp.contentType, /text\/markdown/);
      assert.match(exp.headers.get('content-disposition'), /attachment/);
      assert.match(exp.headers.get('content-disposition'), /godcoder-renamed-css-chat\.md/);
      assert.match(exp.text, /^# Renamed CSS chat/);
      assert.match(exp.text, /## You/);
      assert.match(exp.text, /## godcoder/);
      assert.match(exp.text, /SECOND_MARKER beta searchterm/);

      // Regenerate removes and replaces only the last assistant reply.
      const beforeRegen = (await alice.get(`/api/chats/${aliceChatId}`)).json.messages;
      const oldLast = beforeRegen[beforeRegen.length - 1];
      await mockReset();
      const regen = await alice.stream(`/api/chats/${aliceChatId}/regenerate`, {});
      assert.equal(regen.terminal.event, 'done');
      assert.notEqual(regen.terminal.data.message.id, oldLast.id);
      assert.equal(regen.terminal.data.message.stopped, 0);
      assert.match(regen.terminal.data.message.content, /^mock-reply-1/);
      const afterRegen = (await alice.get(`/api/chats/${aliceChatId}`)).json.messages;
      assert.equal(afterRegen.length, beforeRegen.length);
      assert.equal(afterRegen[2].content, 'SECOND_MARKER beta searchterm');
      assert.equal(afterRegen[3].id, regen.terminal.data.message.id);
      const regenMock = (await mockStats()).requests.at(-1);
      assert.deepEqual(regenMock.messages.slice(1).map((m) => m.role), ['user', 'assistant', 'user']);
      assert.equal(regenMock.messages.at(-1).content, 'SECOND_MARKER beta searchterm');
      assert.equal(regen.terminal.data.chat.title, 'Renamed CSS chat');

      // Edit-and-resend last user message removes the trailing answer and regenerates.
      await mockReset();
      const edit = await alice.stream(`/api/chats/${aliceChatId}/edit-last`, { content: 'EDITED_MARKER gamma' });
      assert.equal(edit.terminal.event, 'done');
      const afterEdit = (await alice.get(`/api/chats/${aliceChatId}`)).json.messages;
      assert.equal(afterEdit.length, 4);
      assert.equal(afterEdit[2].id, afterRegen[2].id);
      assert.equal(afterEdit[2].content, 'EDITED_MARKER gamma');
      assert.equal(afterEdit[3].role, 'assistant');
      assert.equal(afterEdit[3].stopped, 0);
      const editMock = (await mockStats()).requests.at(-1);
      assert.equal(editMock.messages.at(-1).content, 'EDITED_MARKER gamma');
      assert.ok(!editMock.messages.some((m) => m.content === 'SECOND_MARKER beta searchterm'));

      // Empty chat operations fail cleanly.
      const emptyChat = await alice.post('/api/chats', { web_search: false });
      const emptyId = emptyChat.json.chat.id;
      let emptyRegen = await alice.stream(`/api/chats/${emptyId}/regenerate`, {});
      assert.equal(emptyRegen.status, 400);
      let emptyEdit = await alice.stream(`/api/chats/${emptyId}/edit-last`, { content: 'hello' });
      assert.equal(emptyEdit.status, 404);
      const del = await alice.del(`/api/chats/${emptyId}`);
      assert.equal(del.status, 200);
      assert.equal((await alice.get(`/api/chats/${emptyId}`)).status, 404);
      assert.equal((await alice.get('/api/chats/999999')).status, 404);
      assert.equal((await alice.get('/api/chats/not-a-number')).status, 404);
    });

    await test('Coding and General (non-coding) modes switch prompts, carry identity, validate input and persist defaults', async () => {
      const me = await alice.me();
      assert.equal(me.json.config.contextWindow, 131072);
      assert.equal(me.json.config.defaultMode, 'general');
      assert.deepEqual(me.json.config.modes, ['coding', 'general']);

      // Explicit General (non-coding) chat.
      let r = await alice.post('/api/chats', { mode: 'general', web_search: false });
      assert.equal(r.status, 201);
      assert.equal(r.json.chat.mode, 'general');
      const generalChatId = r.json.chat.id;
      await mockReset();
      let res = await alice.stream(`/api/chats/${generalChatId}/messages`, { content: 'GENERAL_MODE_PROBE hello' });
      assert.equal(res.terminal.event, 'done');
      let req = (await mockStats()).requests.at(-1);
      assert.deepEqual(req.options, { num_ctx: 131072, temperature: 0.7 });
      let sys = req.messages[0].content;
      assert.ok(sys.startsWith('Author: JackXtop. You are godcoder, a precise, helpful, and intelligent general-purpose assistant created by Jack Scott.'));
      assert.ok(sys.includes('model name is godcoder'));
      assert.ok(sys.includes('created by Jack Scott'));
      assert.ok(sys.includes('General mode (non-coding)'));
      assert.ok(!sys.includes(BASE_SYSTEM));
      assert.ok(!sys.includes('HTML5 editing:'));
      assert.ok(!sys.includes('Java editing:'));
      assert.equal(res.terminal.data.chat.mode, 'general');

      // Switching the same chat to Coding mode changes the prompt immediately.
      r = await alice.patch(`/api/chats/${generalChatId}`, { mode: 'coding' });
      assert.equal(r.status, 200);
      assert.equal(r.json.chat.mode, 'coding');
      await mockReset();
      res = await alice.stream(`/api/chats/${generalChatId}/messages`, { content: 'CODING_MODE_PROBE edit html5' });
      assert.equal(res.terminal.event, 'done');
      req = (await mockStats()).requests.at(-1);
      assert.deepEqual(req.options, { num_ctx: 131072, temperature: 0.2 });
      sys = req.messages[0].content;
      assert.equal(sys.indexOf(BASE_SYSTEM), 0);
      assert.ok(sys.includes('created by Jack Scott'));
      assert.ok(sys.includes('model name are godcoder'));
      assert.ok(sys.includes('Mode: Coding. You are an expert HTML5 and Java code editor.'));
      assert.ok(sys.includes('HTML5 editing:'));
      assert.ok(sys.includes('Java editing:'));
      assert.ok(sys.includes('addEventListener'));
      assert.equal(res.terminal.data.chat.mode, 'coding');

      // Validation for chat mode and default mode.
      assert.equal((await alice.post('/api/chats', { mode: 'bogus' })).status, 400);
      assert.equal((await alice.patch(`/api/chats/${generalChatId}`, { mode: 'bogus' })).status, 400);
      assert.equal((await alice.put('/api/settings', { default_mode: 'bogus' })).status, 400);

      // Default mode is used for new chats and persists per user.
      r = await alice.put('/api/settings', { default_mode: 'general' });
      assert.equal(r.status, 200);
      assert.equal(r.json.settings.default_mode, 'general');
      r = await alice.post('/api/chats', { web_search: false });
      assert.equal(r.status, 201);
      assert.equal(r.json.chat.mode, 'general');
      const defaultGeneralChatId = r.json.chat.id;
      let detail = await alice.get(`/api/chats/${defaultGeneralChatId}`);
      assert.equal(detail.json.chat.mode, 'general');
      assert.equal((await bob.get('/api/settings')).json.settings.default_mode, 'general', 'mode default is per-user');
      assert.equal((await alice.patch(`/api/chats/${defaultGeneralChatId}`, { mode: 'coding' })).status, 200);
      detail = await alice.get(`/api/chats/${defaultGeneralChatId}`);
      assert.equal(detail.json.chat.mode, 'coding');

      // Reset default and remove temporary chats so later tests start in Coding mode.
      r = await alice.put('/api/settings', { default_mode: 'coding' });
      assert.equal(r.status, 200);
      assert.equal((await alice.del(`/api/chats/${generalChatId}`)).status, 200);
      assert.equal((await alice.del(`/api/chats/${defaultGeneralChatId}`)).status, 200);
    });

    await test('cross-user isolation across chats, messages, searches, exports, memories and settings', async () => {
      const bobChat = await bob.post('/api/chats', { web_search: false });
      assert.equal(bobChat.status, 201);
      bobChatId = bobChat.json.chat.id;
      let r = await bob.stream(`/api/chats/${bobChatId}/messages`, { content: 'Bob private secret message' });
      assert.equal(r.terminal.event, 'done');
      const bobMem = await bob.post('/api/memories', { content: 'Bob likes Go' });
      assert.equal(bobMem.status, 201);
      bobMemoryId = bobMem.json.memory.id;

      // Alice cannot read or mutate any of Bob's resources.
      for (const p of [`/api/chats/${bobChatId}`, `/api/chats/${bobChatId}/export`]) {
        const res = await alice.get(p);
        assert.equal(res.status, 404, p);
      }
      assert.equal((await alice.patch(`/api/chats/${bobChatId}`, { title: 'hacked' })).status, 404);
      assert.equal((await alice.patch(`/api/chats/${bobChatId}`, { web_search: true })).status, 404);
      assert.equal((await alice.del(`/api/chats/${bobChatId}`)).status, 404);
      assert.equal((await alice.post(`/api/chats/${bobChatId}/stop`, {})).status, 404);
      for (const [pathName, body] of [
        [`/api/chats/${bobChatId}/messages`, { content: 'inject' }],
        [`/api/chats/${bobChatId}/regenerate`, {}],
        [`/api/chats/${bobChatId}/edit-last`, { content: 'inject' }],
      ]) {
        const res = await alice.stream(pathName, body);
        assert.equal(res.status, 404, pathName);
      }
      assert.equal((await alice.post('/api/memories/suggest', { chatId: bobChatId })).status, 404);
      assert.equal((await alice.patch(`/api/memories/${bobMemoryId}`, { content: 'hacked' })).status, 404);
      assert.equal((await alice.del(`/api/memories/${bobMemoryId}`)).status, 404);

      // List and search queries are scoped to the logged-in user.
      const aliceList = await alice.get('/api/chats');
      assert.ok(aliceList.json.chats.some((c) => c.id === aliceChatId));
      assert.ok(!aliceList.json.chats.some((c) => c.id === bobChatId));
      const aliceSearch = await alice.get('/api/chats?q=Bob%20private');
      assert.equal(aliceSearch.json.chats.length, 0);
      const bobSearch = await bob.get('/api/chats?q=Renamed');
      assert.equal(bobSearch.json.chats.length, 0);
      const bobList = await bob.get('/api/chats');
      assert.ok(!bobList.json.chats.some((c) => c.id === aliceChatId));
      assert.equal((await alice.get('/api/memories')).json.memories.length, 0);
      const bobMems = await bob.get('/api/memories');
      assert.deepEqual(bobMems.json.memories.map((m) => m.content), ['Bob likes Go']);

      // Settings are per-user.
      r = await bob.put('/api/settings', { personality_preset: 'concise' });
      assert.equal(r.status, 200);
      assert.equal(r.json.settings.personality_preset, 'concise');
      assert.equal((await alice.get('/api/settings')).json.settings.personality_preset, 'default');

      // Bob's chat and memory were untouched.
      const bobChatReload = await bob.get(`/api/chats/${bobChatId}`);
      assert.equal(bobChatReload.json.messages.length, 2);
      assert.equal(bobChatReload.json.messages[0].content, 'Bob private secret message');
      assert.equal((await bob.get('/api/memories')).json.memories[0].content, 'Bob likes Go');
    });

    await test('settings validation, memory CRUD, prompt order, secret blocking, remember capture, suggestions and limits', async () => {
      // Validation
      assert.equal((await alice.put('/api/settings', { personality_preset: 'bogus' })).status, 400);
      assert.equal((await alice.put('/api/settings', { custom_instructions: 'x'.repeat(1501) })).status, 400);
      assert.equal((await alice.put('/api/settings', { call_me: 'x'.repeat(41) })).status, 400);
      assert.equal((await alice.put('/api/settings', { response_length: 'huge' })).status, 400);
      assert.equal((await alice.put('/api/settings', { memory_enabled: 'yes' })).status, 400);
      assert.equal((await alice.put('/api/settings', { custom_instructions: 'x'.repeat(1500) })).status, 200);

      let r = await alice.put('/api/settings', {
        personality_preset: 'friendly_teacher',
        custom_instructions: 'Always mention tests.',
        call_me: 'Jack',
        response_length: 'short',
        memory_enabled: true,
      });
      assert.equal(r.status, 200);
      assert.deepEqual(r.json.settings, {
        personality_preset: 'friendly_teacher',
        custom_instructions: 'Always mention tests.',
        call_me: 'Jack',
        response_length: 'short',
        memory_enabled: 1,
        default_mode: 'coding',
      });
      const savedSettings = (await alice.get('/api/settings')).json.settings;
      assert.deepEqual(savedSettings, r.json.settings);

      // Memory add validation
      const mem1 = await alice.post('/api/memories', { content: 'Prefers TypeScript over JavaScript' });
      assert.equal(mem1.status, 201);
      const mem2 = await alice.post('/api/memories', { content: 'Building a Minecraft Paper plugin' });
      assert.equal(mem2.status, 201);
      r = await alice.post('/api/memories', { content: 'prefers typescript over javascript' });
      assert.equal(r.status, 409);
      assert.equal(r.json.code, 'duplicate');
      for (const bad of ['my password is hunter2', 'api_key = sk-abcdef1234567890', 'x'.repeat(281), '   ']) {
        r = await alice.post('/api/memories', { content: bad });
        assert.equal(r.status, 400, bad);
      }
      assert.equal((await alice.get('/api/memories')).json.memories.length, 2);

      // Personality + memory appear in the system prompt in the required order and affect the mock reply.
      await mockReset();
      const probe = await alice.stream(`/api/chats/${aliceChatId}/messages`, { content: 'MEMORY_PERSONALITY_PROBE' });
      assert.equal(probe.terminal.event, 'done');
      const probeReq = (await mockStats()).requests.at(-1);
      const system = probeReq.messages[0].content;
      assert.equal(probeReq.messages[0].role, 'system');
      const iBase = system.indexOf(BASE_SYSTEM);
      const iPreset = system.indexOf('friendly, patient teacher');
      const iCustom = system.indexOf('Always mention tests.');
      const iCall = system.indexOf('Address the user as "Jack"');
      const iLen = system.indexOf('Response length: short');
      const iMemBlock = system.indexOf('Saved facts about the user');
      const iMem2 = system.indexOf('Building a Minecraft Paper plugin');
      const iMem1 = system.indexOf('Prefers TypeScript over JavaScript');
      assert.equal(iBase, 0);
      assert.ok(iPreset > iBase && iPreset < iCustom && iCustom < iCall && iCall < iLen);
      assert.ok(iLen < iMemBlock && iMemBlock < iMem2 && iMem2 < iMem1, 'memory injected after personality');
      assert.ok(!system.includes('Web search instructions:'));
      assert.ok(!system.includes('Web search results'));
      assert.ok(probe.terminal.data.message.content.includes('memory=present'));
      assert.ok(probe.terminal.data.message.content.includes('call=Jack'));

      // Turning memory off removes facts from the prompt but keeps memories and settings.
      r = await alice.put('/api/settings', { memory_enabled: false });
      assert.equal(r.status, 200);
      assert.equal(r.json.settings.personality_preset, 'friendly_teacher');
      assert.equal(r.json.settings.call_me, 'Jack');
      const off = await alice.stream(`/api/chats/${aliceChatId}/messages`, { content: 'MEMORY_OFF_PROBE' });
      assert.equal(off.terminal.event, 'done');
      const offSystem = (await mockStats()).requests.at(-1).messages[0].content;
      assert.ok(offSystem.startsWith(BASE_SYSTEM));
      assert.ok(!offSystem.includes('Saved facts about the user'));
      assert.ok(!offSystem.includes('Prefers TypeScript over JavaScript'));
      assert.ok(off.terminal.data.message.content.includes('memory=absent'));
      assert.ok(off.terminal.data.message.content.includes('call=Jack'));
      assert.equal((await alice.get('/api/memories')).json.memories.length, 2);
      r = await alice.put('/api/settings', { memory_enabled: true });
      assert.equal(r.status, 200);

      // Edit and delete a memory.
      r = await alice.patch(`/api/memories/${mem1.json.memory.id}`, { content: 'Prefers Rust over JavaScript' });
      assert.equal(r.status, 200);
      assert.equal(r.json.memory.content, 'Prefers Rust over JavaScript');
      const editedProbe = await alice.stream(`/api/chats/${aliceChatId}/messages`, { content: 'MEMORY_EDIT_PROBE' });
      assert.equal(editedProbe.terminal.event, 'done');
      const editedSystem = (await mockStats()).requests.at(-1).messages[0].content;
      assert.ok(editedSystem.includes('Prefers Rust over JavaScript'));
      assert.ok(!editedSystem.includes('Prefers TypeScript over JavaScript'));
      assert.equal((await alice.del(`/api/memories/${mem2.json.memory.id}`)).status, 200);
      assert.equal((await alice.get('/api/memories')).json.memories.length, 1);
      assert.equal((await alice.del('/api/memories')).json.deleted, 1);
      assert.equal((await alice.get('/api/memories')).json.memories.length, 0);

      // "remember ..." capture
      await mockReset();
      const rem = await alice.stream(`/api/chats/${aliceChatId}/messages`, { content: 'remember I prefer tabs over spaces' });
      assert.equal(rem.terminal.event, 'done');
      const remEvent = rem.events.find((e) => e.event === 'memory');
      assert.ok(remEvent, 'memory event emitted');
      assert.equal(remEvent.data.saved, true);
      assert.equal(remEvent.data.memory.content, 'I prefer tabs over spaces');
      const remMems = (await alice.get('/api/memories')).json.memories;
      assert.equal(remMems.length, 1);
      assert.equal(remMems[0].content, 'I prefer tabs over spaces');
      const remSystem = (await mockStats()).requests.at(-1).messages[0].content;
      assert.ok(remSystem.includes('I prefer tabs over spaces'), 'new memory used for that turn');

      const remDup = await alice.stream(`/api/chats/${aliceChatId}/messages`, { content: 'Please remember that I prefer tabs over spaces.' });
      assert.equal(remDup.terminal.event, 'done');
      const dupEvent = remDup.events.find((e) => e.event === 'memory');
      assert.equal(dupEvent.data.saved, false);
      assert.match(dupEvent.data.reason, /already in memory/);
      assert.equal((await alice.get('/api/memories')).json.memories.length, 1);

      const remSecret = await alice.stream(`/api/chats/${aliceChatId}/messages`, { content: 'remember my password is hunter2' });
      assert.equal(remSecret.terminal.event, 'done');
      const secretEvent = remSecret.events.find((e) => e.event === 'memory');
      assert.equal(secretEvent.data.saved, false);
      assert.match(secretEvent.data.reason, /password|token|API key/i);
      assert.equal((await alice.get('/api/memories')).json.memories.length, 1);

      await alice.put('/api/settings', { memory_enabled: false });
      const remOff = await alice.stream(`/api/chats/${aliceChatId}/messages`, { content: 'remember I use Neovim' });
      assert.equal(remOff.terminal.event, 'done');
      const offEvent = remOff.events.find((e) => e.event === 'memory');
      assert.equal(offEvent.data.saved, false);
      assert.match(offEvent.data.reason, /turned off/);
      await alice.put('/api/settings', { memory_enabled: true });
      assert.equal((await alice.get('/api/memories')).json.memories.length, 1);

      // Suggestions from model: require approval, block secrets, dedupe, cap at 3, never auto-save.
      await mockReset();
      const beforeSuggest = (await alice.get('/api/memories')).json.memories.length;
      const suggest = await alice.post('/api/memories/suggest', { chatId: aliceChatId });
      assert.equal(suggest.status, 200);
      assert.deepEqual(suggest.json.suggestions, ['Prefers tabs over spaces', 'Works on Minecraft Paper plugins', 'Likes Rust']);
      assert.ok(!suggest.json.suggestions.some((s) => /hunter2|password/i.test(s)));
      assert.equal((await alice.get('/api/memories')).json.memories.length, beforeSuggest, 'suggestions not auto-saved');
      const suggestReq = (await mockStats()).requests.at(-1);
      assert.ok(suggestReq.messages[0].content.startsWith(BASE_SYSTEM));
      assert.match(suggestReq.messages[0].content, /Return ONLY a JSON array/);
      const approve = await alice.post('/api/memories', { content: suggest.json.suggestions[0] });
      assert.equal(approve.status, 201);
      assert.equal((await alice.get('/api/memories')).json.memories.length, beforeSuggest + 1);

      // Maximum of 20 memories and clear-all.
      const cleared = await alice.del('/api/memories');
      assert.equal(cleared.json.ok, true);
      assert.equal(cleared.json.deleted, beforeSuggest + 1);
      for (let i = 1; i <= 20; i++) {
        const add = await alice.post('/api/memories', { content: `Fact number ${i}` });
        assert.equal(add.status, 201, `fact ${i}`);
      }
      r = await alice.post('/api/memories', { content: 'Fact number 21' });
      assert.equal(r.status, 400);
      assert.match(r.json.error, /full/i);
      assert.equal((await alice.get('/api/memories')).json.memories.length, 20);
      const cleared2 = await alice.del('/api/memories');
      assert.equal(cleared2.json.deleted, 20);
      assert.equal((await alice.get('/api/memories')).json.memories.length, 0);
    });

    await test('streaming stop, client disconnect abort, mid-stream error and HTTP 500 error handling', async () => {
      const stopChat = await alice.post('/api/chats', { web_search: false });
      const stopChatId = stopChat.json.chat.id;
      await mockReset();

      // Explicit Stop aborts an active generation and preserves a marked partial reply.
      let stopCall = null;
      const slow = await alice.stream(`/api/chats/${stopChatId}/messages`, { content: 'SLOW_STREAM active stop' }, {
        onEvent: async (event) => {
          if (event === 'delta' && !stopCall) {
            stopCall = await alice.post(`/api/chats/${stopChatId}/stop`, {});
          }
        },
      });
      assert.ok(stopCall, 'stop was called on first delta');
      assert.equal(stopCall.status, 200);
      assert.equal(stopCall.json.ok, true);
      assert.ok(stopCall.json.stopped >= 1);
      assert.equal(slow.terminal.event, 'stopped');
      assert.equal(slow.terminal.data.stopped, true);
      assert.ok(slow.terminal.data.message);
      assert.equal(slow.terminal.data.message.stopped, 1);
      assert.ok(slow.terminal.data.message.content.startsWith('slow-1'));
      assert.ok(slow.terminal.data.message.content.length < 300, 'stopped early, not full 60 chunks');
      await waitUntil(async () => (await mockStats()).active === 0);
      const health1 = await (await fetch(`${app.baseUrl}/healthz`)).json();
      assert.deepEqual(health1.queue, { active: false, waiting: 0 });
      let saved = (await alice.get(`/api/chats/${stopChatId}`)).json.messages;
      assert.equal(saved.length, 2);
      assert.equal(saved[1].role, 'assistant');
      assert.equal(saved[1].stopped, 1);
      assert.equal(saved[1].content, slow.terminal.data.message.content);
      assert.ok(saved[1].content.length < 300);

      // Abrupt client disconnect also aborts the upstream generation and saves the partial.
      const ac = new AbortController();
      let abortedOnce = false;
      const disc = await alice.stream(`/api/chats/${stopChatId}/messages`, { content: 'SLOW_STREAM disconnect abort' }, {
        signal: ac.signal,
        captureAbort: true,
        onEvent: (event) => {
          if (event === 'delta' && !abortedOnce) { abortedOnce = true; ac.abort(); }
        },
      });
      assert.equal(abortedOnce, true);
      assert.equal(disc.aborted, true);
      await waitUntil(async () => (await mockStats()).active === 0);
      await waitUntil(async () => {
        const msgs = (await alice.get(`/api/chats/${stopChatId}`)).json.messages;
        return msgs.length === 4 && msgs[3].role === 'assistant' && msgs[3].stopped === 1 && msgs[3].content.startsWith('slow-1');
      });
      saved = (await alice.get(`/api/chats/${stopChatId}`)).json.messages;
      assert.equal(saved[2].content, 'SLOW_STREAM disconnect abort');
      assert.ok(saved[3].content.length < 300);
      assert.deepEqual((await (await fetch(`${app.baseUrl}/healthz`)).json()).queue, { active: false, waiting: 0 });

      // Error after partial output: saved partial is marked stopped, error event is sent, server stays up.
      const mid = await alice.stream(`/api/chats/${stopChatId}/messages`, { content: 'ERR_MIDWAY now' });
      assert.equal(mid.terminal.event, 'error');
      assert.match(mid.terminal.data.message, /mock stream failure/);
      saved = (await alice.get(`/api/chats/${stopChatId}`)).json.messages;
      assert.equal(saved.length, 6);
      assert.equal(saved[5].role, 'assistant');
      assert.equal(saved[5].stopped, 1);
      assert.equal(saved[5].content.trim(), 'partial-before-error');

      // Upstream HTTP 500: clear error, no assistant message, then recover via regenerate.
      const fail = await alice.stream(`/api/chats/${stopChatId}/messages`, { content: 'HTTP_500 fail now' });
      assert.equal(fail.terminal.event, 'error');
      assert.match(fail.terminal.data.message, /Ollama returned HTTP 500/);
      assert.match(fail.terminal.data.message, /mock upstream failure/);
      saved = (await alice.get(`/api/chats/${stopChatId}`)).json.messages;
      assert.equal(saved.length, 7);
      assert.equal(saved[6].role, 'user');
      assert.equal(saved[6].content, 'HTTP_500 fail now');
      assert.equal((await fetch(`${app.baseUrl}/healthz`)).status, 200);
      assert.deepEqual((await (await fetch(`${app.baseUrl}/healthz`)).json()).queue, { active: false, waiting: 0 });
      const retry = await alice.stream(`/api/chats/${stopChatId}/regenerate`, {});
      assert.equal(retry.terminal.event, 'done');
      assert.equal(retry.terminal.data.message.stopped, 0);
      saved = (await alice.get(`/api/chats/${stopChatId}`)).json.messages;
      assert.equal(saved.length, 8);
      assert.match(saved[7].content, /^mock-reply-/);
    });

    await test('global generation queue max 1, queue positions, stop-while-waiting, 3 users', async () => {
      carol = new Client(app.baseUrl);
      await carol.me();
      let r = await carol.signup('carol', 'carol-strong-pass-1');
      assert.equal(r.status, 201);

      const qChatA = (await alice.post('/api/chats', { web_search: false })).json.chat.id;
      const qChatB = (await bob.post('/api/chats', { web_search: false })).json.chat.id;
      const qChatB2 = (await bob.post('/api/chats', { web_search: false })).json.chat.id;
      const qChatC = (await carol.post('/api/chats', { web_search: false })).json.chat.id;
      await mockReset();

      const pA = alice.stream(`/api/chats/${qChatA}/messages`, { content: 'SLOW_QUEUE A' });
      await waitUntil(async () => (await mockStats()).active === 1);

      // B queues behind A; hold its SSE reader on the queued event to inspect state, then Stop it while waiting.
      let bQueued = null;
      let releaseB = null;
      const bGate = new Promise((resolve) => { releaseB = resolve; });
      const pB = bob.stream(`/api/chats/${qChatB}/messages`, { content: 'SLOW_QUEUE B' }, {
        onEvent: async (event, data) => {
          if (event === 'queued' && !bQueued) {
            bQueued = data;
            await bGate;
          }
        },
      });
      await waitUntil(() => Boolean(bQueued));
      assert.equal(bQueued.position, 1);
      const busy1 = await (await fetch(`${app.baseUrl}/healthz`)).json();
      assert.deepEqual(busy1.queue, { active: true, waiting: 1 });
      const stopB = await bob.post(`/api/chats/${qChatB}/stop`, {});
      assert.equal(stopB.status, 200);
      assert.equal(stopB.json.stopped, 1);
      releaseB();
      const resB = await pB;
      assert.equal(resB.terminal.event, 'stopped');
      assert.equal(resB.terminal.data.stopped, true);
      assert.equal(resB.terminal.data.message, null);
      await sleep(40);
      assert.equal((await mockStats()).total, 1, 'B never reached the model');

      // C and D queue while A is still running.
      const cEvents = [];
      const dEvents = [];
      const pC = carol.stream(`/api/chats/${qChatC}/messages`, { content: 'SLOW_QUEUE C' }, {
        onEvent: (event, data) => cEvents.push({ event, data }),
      });
      await waitUntil(() => cEvents.some((e) => e.event === 'queued'));
      const pD = bob.stream(`/api/chats/${qChatB2}/messages`, { content: 'SLOW_QUEUE D' }, {
        onEvent: (event, data) => dEvents.push({ event, data }),
      });
      await waitUntil(() => dEvents.some((e) => e.event === 'queued'));
      const busy2 = await (await fetch(`${app.baseUrl}/healthz`)).json();
      assert.deepEqual(busy2.queue, { active: true, waiting: 2 });
      const initialDPositions = dEvents.filter((e) => e.event === 'queued').map((e) => e.data.position);
      assert.equal(cEvents.find((e) => e.event === 'queued').data.position, 1);
      assert.equal(initialDPositions[0], 2);

      const [resA, resC, resD] = await Promise.all([pA, pC, pD]);
      for (const [label, res] of [['A', resA], ['C', resC], ['D', resD]]) {
        assert.equal(res.terminal.event, 'done', label);
        assert.equal(res.terminal.data.stopped, false, label);
        assert.ok(res.terminal.data.message.content.includes('queue-8'), `${label} finished full stream`);
      }
      const dPositions = dEvents.filter((e) => e.event === 'queued').map((e) => e.data.position);
      assert.deepEqual(dPositions, [2, 1], 'D moved up to position 1 after A finished');
      const started = [resA, resC, resD].map((res) => res.events.find((e) => e.event === 'started').at);
      assert.ok(started[0] <= started[1] && started[1] <= started[2], 'started order A, C, D');
      const doneTimes = [resA, resC, resD].map((res) => res.terminal.at);
      assert.ok(doneTimes[0] <= doneTimes[1] && doneTimes[1] <= doneTimes[2], 'completion order A, C, D');

      const stats = await mockStats();
      assert.equal(stats.maxActive, 1, 'never more than one GPU generation');
      assert.equal(stats.total, 3);
      assert.equal(stats.active, 0);
      await waitUntil(async () => {
        const q = (await (await fetch(`${app.baseUrl}/healthz`)).json()).queue;
        return q.active === false && q.waiting === 0;
      });
      const bMsgs = (await bob.get(`/api/chats/${qChatB}`)).json.messages;
      assert.equal(bMsgs.length, 1);
      assert.equal(bMsgs[0].role, 'user');
      const queueApi = await alice.get('/api/queue');
      assert.deepEqual(queueApi.json.queue, { active: false, waiting: 0 });
    });

    await test('per-user rate limit, queue-full limit and login IP rate limit (separate instance)', async () => {
      const limitsDb = path.join(tmpDir, 'limits.db');
      const limitsApp = await startApp({
        dbPath: limitsDb,
        env: {
          ...commonEnv,
          CHAT_RATE_LIMIT_MAX: '2',
          CHAT_RATE_LIMIT_WINDOW_SECONDS: '1',
          MAX_QUEUE_WAIT: '1',
          LOGIN_IP_MAX_ATTEMPTS: '3',
          LOGIN_MAX_FAILURES: '10',
        },
      });
      extraApps.push(limitsApp);
      try {
        const la = new Client(limitsApp.baseUrl);
        await la.me();
        assert.equal((await la.signup('limiteda', 'limiteda-pass-1')).status, 201);
        const chatA = (await la.post('/api/chats', { web_search: false })).json.chat.id;
        let r = await la.stream(`/api/chats/${chatA}/messages`, { content: 'first message' });
        assert.equal(r.terminal.event, 'done');
        r = await la.stream(`/api/chats/${chatA}/messages`, { content: 'second message' });
        assert.equal(r.terminal.event, 'done');
        const limited = await la.stream(`/api/chats/${chatA}/messages`, { content: 'third message too soon' });
        assert.equal(limited.status, 429);
        assert.equal(limited.errorBody.code, 'rate_limited');
        assert.ok(Number(limited.headers.get('retry-after')) >= 1);
        await sleep(1150);
        r = await la.stream(`/api/chats/${chatA}/messages`, { content: 'after window' });
        assert.equal(r.terminal.event, 'done');

        // Queue full when one is active and one is already waiting (MAX_QUEUE_WAIT=1).
        const lb = new Client(limitsApp.baseUrl);
        await lb.me();
        assert.equal((await lb.signup('limitedb', 'limitedb-pass-1')).status, 201);
        const lc = new Client(limitsApp.baseUrl);
        await lc.me();
        assert.equal((await lc.signup('limitedc', 'limitedc-pass-1')).status, 201);
        const chatB = (await lb.post('/api/chats', { web_search: false })).json.chat.id;
        const chatC = (await lc.post('/api/chats', { web_search: false })).json.chat.id;
        await mockReset();
        const p1 = la.stream(`/api/chats/${chatA}/messages`, { content: 'SLOW_QUEUE hold' });
        await waitUntil(async () => (await mockStats()).active === 1);
        const bEvents = [];
        const p2 = lb.stream(`/api/chats/${chatB}/messages`, { content: 'SLOW_QUEUE wait' }, {
          onEvent: (event, data) => bEvents.push({ event, data }),
        });
        await waitUntil(() => bEvents.some((e) => e.event === 'queued'));
        const full = await lc.stream(`/api/chats/${chatC}/messages`, { content: 'SLOW_QUEUE rejected' });
        assert.equal(full.status, 429);
        assert.equal(full.errorBody.code, 'queue_full');
        // Rejected request must not have inserted the user message.
        const cChat = await lc.get(`/api/chats/${chatC}`);
        assert.equal(cChat.json.messages.length, 0);
        const [d1, d2] = await Promise.all([p1, p2]);
        assert.equal(d1.terminal.event, 'done');
        assert.equal(d2.terminal.event, 'done');
        await waitUntil(async () => (await mockStats()).active === 0);

        // Login IP rate limit (3 attempts from 127.0.0.1).
        const ip = new Client(limitsApp.baseUrl);
        await ip.me();
        for (let i = 1; i <= 3; i++) {
          const bad = await ip.login(`nouser${i}`, 'some-wrong-password');
          assert.equal(bad.status, 401, `attempt ${i}`);
        }
        const ipLimited = await ip.login('limiteda', 'limiteda-pass-1');
        assert.equal(ipLimited.status, 429);
        assert.equal(ipLimited.json.code, 'rate_limited');
        assert.ok(Number(ipLimited.headers.get('retry-after')) > 0);
      } finally {
        await limitsApp.stop();
      }
    });

    await test('Ollama unreachable shows a clear error, server survives, and recovers when Ollama returns', async () => {
      const downPort = await freePort();
      const downDb = path.join(tmpDir, 'down.db');
      const downApp = await startApp({
        dbPath: downDb,
        env: { ...commonEnv, OLLAMA_URL: `http://127.0.0.1:${downPort}` },
      });
      extraApps.push(downApp);
      const downMock = createMockOllama();
      try {
        const c = new Client(downApp.baseUrl);
        await c.me();
        assert.equal((await c.signup('downuser', 'downuser-pass-1')).status, 201);
        const chatId = (await c.post('/api/chats', { web_search: false })).json.chat.id;
        const fail = await c.stream(`/api/chats/${chatId}/messages`, { content: 'hello while ollama is down' });
        assert.equal(fail.status, 200);
        assert.equal(fail.terminal.event, 'error');
        assert.match(fail.terminal.data.message, /Ollama is not reachable right now/);
        const health = await fetch(`${downApp.baseUrl}/healthz`);
        assert.equal(health.status, 200);
        assert.equal((await c.me()).json.authenticated, true, 'server still responsive after error');
        let msgs = (await c.get(`/api/chats/${chatId}`)).json.messages;
        assert.equal(msgs.length, 1);
        assert.equal(msgs[0].role, 'user');

        await downMock.listen(downPort);
        const retry = await c.stream(`/api/chats/${chatId}/regenerate`, {});
        assert.equal(retry.terminal.event, 'done');
        assert.match(retry.terminal.data.message.content, /mock-reply-/);
        msgs = (await c.get(`/api/chats/${chatId}`)).json.messages;
        assert.equal(msgs.length, 2);
      } finally {
        await downMock.close();
        await downApp.stop();
      }
    });

    await test('restart persistence: session, settings, memories, chats and messages survive', async () => {
      let r = await alice.put('/api/settings', {
        personality_preset: 'blunt_reviewer',
        custom_instructions: 'Keep it practical.',
        call_me: 'Jack',
        response_length: 'normal',
        memory_enabled: true,
      });
      assert.equal(r.status, 200);
      await alice.post('/api/memories', { content: 'Remembers facts across restarts' });
      const persistChat = (await alice.post('/api/chats', { web_search: false })).json.chat.id;
      const before = await alice.stream(`/api/chats/${persistChat}/messages`, { content: 'PERSIST_MARKER before restart' });
      assert.equal(before.terminal.event, 'done');
      const beforeChat = (await alice.get(`/api/chats/${persistChat}`)).json;
      assert.equal(beforeChat.messages.length, 2);
      const beforeSettings = (await alice.get('/api/settings')).json.settings;

      const exitCode = await app.stop();
      assert.equal(exitCode, 0, 'graceful SIGTERM exit');
      app = await startApp({ dbPath, port: mainPort, env: commonEnv });
      alice.baseUrl = app.baseUrl;
      bob.baseUrl = app.baseUrl;
      carol.baseUrl = app.baseUrl;

      const me = await alice.me();
      assert.equal(me.json.authenticated, true, 'existing session cookie survives restart');
      assert.equal(me.json.user.username, 'alice');
      assert.equal(me.json.device.id, aliceDeviceId);
      assert.deepEqual((await alice.get('/api/settings')).json.settings, beforeSettings);
      assert.deepEqual((await alice.get('/api/memories')).json.memories.map((m) => m.content), ['Remembers facts across restarts']);
      const list = await alice.get('/api/chats?q=PERSIST_MARKER');
      assert.ok(list.json.chats.some((c) => c.id === persistChat));
      const afterChat = (await alice.get(`/api/chats/${persistChat}`)).json;
      assert.equal(afterChat.messages.length, 2);
      assert.equal(afterChat.messages[0].content, 'PERSIST_MARKER before restart');
      assert.equal(afterChat.messages[1].content, beforeChat.messages[1].content);
      assert.equal(afterChat.chat.title, beforeChat.chat.title);

      const bobMe = await bob.me();
      assert.equal(bobMe.json.authenticated, true);
      assert.equal(bobMe.json.user.username, 'bob');
      assert.equal((await bob.get('/api/settings')).json.settings.personality_preset, 'concise');
      assert.deepEqual((await bob.get('/api/memories')).json.memories.map((m) => m.content), ['Bob likes Go']);

      const fresh = new Client(app.baseUrl);
      await fresh.me();
      r = await fresh.login('alice', PASSWORD_ALICE);
      assert.equal(r.status, 200);
      assert.equal(r.json.user.username, 'alice');
    });

    await test('admin CLI: list, exempt-device, unbind-device, reset-password, ban/unban, delete', async () => {
      let res = spawnSync(process.execPath, ['scripts/admin.js', 'help'], { cwd: ROOT, env: adminEnv(app.env), encoding: 'utf8' });
      assert.equal(res.status, 0);
      assert.match(res.stdout, /unbind-device/);
      assert.match(res.stdout, /exempt-device/);

      res = runAdmin(['list']);
      assert.equal(res.status, 0, res.stderr);
      assert.match(res.stdout, /alice/);
      assert.match(res.stdout, /bob/);
      assert.match(res.stdout, /carol/);
      assert.match(res.stdout, /locky/);
      assert.match(res.stdout, /Device-lock strength/);
      assert.match(res.stdout, /weaker/);
      assert.ok(!res.stdout.includes('$argon2id$'));
      assertNoSecrets(res.stdout, [testSecret, PASSWORD_ALICE], 'admin list');

      // exempt-device allows a second account on the same device until turned off.
      const aliceClone = new Client(app.baseUrl, { installToken: aliceInstallToken, fingerprint: aliceFingerprint });
      assert.equal((await aliceClone.me()).json.device.id, aliceDeviceId);
      let r = await aliceClone.signup('aliceextra', 'aliceextra-pass-1');
      assert.equal(r.status, 409);
      assert.equal(r.json.code, 'device_bound');
      res = runAdmin(['exempt-device', 'alice', 'on']);
      assert.equal(res.status, 0, res.stderr);
      assert.match(res.stdout, /Exempted/);
      r = await aliceClone.signup('aliceextra', 'aliceextra-pass-1');
      assert.equal(r.status, 201, 'exempt device can host another account');
      assert.equal(r.json.device.exempt, true);
      assert.match(runAdmin(['list']).stdout, /exempt=yes/);
      res = runAdmin(['exempt-device', 'alice', 'off']);
      assert.equal(res.status, 0, res.stderr);
      const aliceClone2 = new Client(app.baseUrl, { installToken: aliceInstallToken, fingerprint: aliceFingerprint });
      await aliceClone2.me();
      r = await aliceClone2.signup('aliceextra2', 'aliceextra2-pass-1');
      assert.equal(r.status, 409);
      assert.equal(r.json.code, 'device_bound');
      res = runAdmin(['delete', 'aliceextra', '--yes']);
      assert.equal(res.status, 0, res.stderr);

      // unbind-device frees a device for a new signup.
      const unbindClient = new Client(app.baseUrl);
      await unbindClient.me();
      assert.equal((await unbindClient.signup('unbindme', 'unbindme-pass-1')).status, 201);
      const unbindClone = new Client(app.baseUrl, { installToken: unbindClient.installToken, fingerprint: unbindClient.fingerprint });
      await unbindClone.me();
      r = await unbindClone.signup('unboundblocked', 'unboundblocked-pass-1');
      assert.equal(r.status, 409);
      assert.equal(r.json.code, 'device_bound');
      res = runAdmin(['unbind-device', 'unbindme']);
      assert.equal(res.status, 0, res.stderr);
      assert.match(res.stdout, /Unbound device from unbindme/);
      await unbindClone.me();
      r = await unbindClone.signup('unboundnew', 'unboundnew-pass-1');
      assert.equal(r.status, 201, 'unbound device can sign up again');
      assert.equal((await runAdmin(['delete', 'unbindme', '--yes'])).status, 0);
      assert.equal((await runAdmin(['delete', 'unboundnew', '--yes'])).status, 0);

      // reset-password revokes sessions, rejects old password, accepts new one.
      const oldCarolSession = new Client(app.baseUrl, { installToken: carol.installToken, fingerprint: carol.fingerprint });
      await oldCarolSession.me();
      assert.equal((await oldCarolSession.login('carol', 'carol-strong-pass-1')).status, 200);
      res = runAdmin(['reset-password', 'carol'], { ADMIN_NEW_PASSWORD: 'carol-new-pass-2' });
      assert.equal(res.status, 0, res.stderr);
      assert.match(res.stdout, /Password reset for carol/);
      assert.match(res.stdout, /Active sessions revoked: [1-9]/);
      assertNoSecrets(res.stdout + res.stderr, ['carol-new-pass-2'], 'admin reset-password');
      assert.equal((await oldCarolSession.get('/api/chats')).status, 401);
      oldCarolSession.csrfToken = (await oldCarolSession.me()).json.csrfToken;
      assert.equal((await oldCarolSession.login('carol', 'carol-strong-pass-1')).status, 401);
      assert.equal((await oldCarolSession.login('carol', 'carol-new-pass-2')).status, 200);
      assert.equal((await oldCarolSession.get('/api/chats')).status, 200);
      assert.equal((await runAdmin(['reset-password', 'carol'], { ADMIN_NEW_PASSWORD: 'short' })).status, 1);

      // ban / unban
      res = runAdmin(['ban', 'locky']);
      assert.equal(res.status, 0, res.stderr);
      assert.match(res.stdout, /Banned locky/);
      const banClient = new Client(app.baseUrl);
      await banClient.me();
      r = await banClient.login('locky', 'locky-strong-pass-1');
      assert.equal(r.status, 403);
      assert.equal(r.json.code, 'account_disabled');
      res = runAdmin(['unban', 'locky']);
      assert.equal(res.status, 0, res.stderr);
      assert.match(res.stdout, /Unbanned locky/);
      r = await banClient.login('locky', 'locky-strong-pass-1');
      assert.equal(r.status, 200);

      // delete requires confirmation and cascades all user rows; device becomes free again.
      const delClient = new Client(app.baseUrl);
      await delClient.me();
      assert.equal((await delClient.signup('deleteme', 'deleteme-pass-1')).status, 201);
      const delUserId = (await delClient.me()).json.user.id;
      const delChat = (await delClient.post('/api/chats', { web_search: false })).json.chat.id;
      assert.equal((await delClient.stream(`/api/chats/${delChat}/messages`, { content: 'delete me' })).terminal.event, 'done');
      assert.equal((await delClient.post('/api/memories', { content: 'fact to delete' })).status, 201);
      res = runAdmin(['delete', 'deleteme']);
      assert.equal(res.status, 1);
      assert.match(res.stderr, /Refusing to delete without --yes/);
      res = runAdmin(['delete', 'deleteme', '--yes']);
      assert.equal(res.status, 0, res.stderr);
      assert.match(res.stdout, /Deleted account deleteme/);
      assert.equal(queryMain('SELECT id FROM users WHERE id = ?', [delUserId]).length, 0);
      assert.equal(queryMain('SELECT id FROM chats WHERE user_id = ?', [delUserId]).length, 0);
      assert.equal(queryMain('SELECT id FROM messages WHERE chat_id = ?', [delChat]).length, 0);
      assert.equal(queryMain('SELECT id FROM memories WHERE user_id = ?', [delUserId]).length, 0);
      assert.equal(queryMain('SELECT user_id FROM settings WHERE user_id = ?', [delUserId]).length, 0);
      assert.equal(queryMain('SELECT token_hash FROM sessions WHERE user_id = ?', [delUserId]).length, 0);
      const banCheck = new Client(app.baseUrl);
      await banCheck.me();
      assert.equal((await banCheck.login('deleteme', 'deleteme-pass-1')).status, 401);
      await delClient.me();
      r = await delClient.signup('deleteme2', 'deleteme2-pass-1');
      assert.equal(r.status, 201);
      assert.equal((await runAdmin(['delete', 'deleteme2', '--yes'])).status, 0);
      assert.equal(runAdmin(['unknown-command']).status, 1);
    });

    await test('backup script writes a 0600 gzipped SQLite copy with integrity check', async () => {
      const backupDir = path.join(tmpDir, 'backups');
      const res = spawnSync(process.execPath, ['scripts/backup.js'], {
        cwd: ROOT,
        env: adminEnv(app.env, { GODCODER_BACKUP_DIR: backupDir }),
        encoding: 'utf8',
        timeout: 20000,
      });
      assert.equal(res.status, 0, res.stderr);
      assert.match(res.stdout, /Backup written:/);
      const files = fs.readdirSync(backupDir).filter((f) => /^godcoder-.*\.sqlite\.gz$/.test(f));
      assert.equal(files.length, 1);
      const full = path.join(backupDir, files[0]);
      assert.equal(fs.statSync(full).mode & 0o777, 0o600);
      assert.equal(fs.statSync(backupDir).mode & 0o777, 0o700);
      const restoredPath = path.join(tmpDir, 'restored.sqlite');
      fs.writeFileSync(restoredPath, zlib.gunzipSync(fs.readFileSync(full)));
      const restored = new DatabaseSync(restoredPath);
      try {
        const integrity = restored.prepare('PRAGMA integrity_check').all();
        assert.equal(integrity.length, 1);
        assert.equal(integrity[0].integrity_check, 'ok');
        const user = restored.prepare('SELECT username FROM users WHERE username = ?').get('alice');
        assert.equal(user.username, 'alice');
        const chat = restored.prepare('SELECT title FROM chats WHERE id = ?').get(aliceChatId);
        assert.equal(chat.title, 'Renamed CSS chat');
        // Password hashes remain argon2id, never plaintext.
        const hashRow = restored.prepare('SELECT password_hash FROM users WHERE username = ?').get('alice');
        assert.match(hashRow.password_hash, /^\$argon2id\$/);
      } finally { restored.close(); }
    });

    await test('LOCK_LOGIN_TO_DEVICE=true blocks logins from other devices but allows the original device', async () => {
      const lockDb = path.join(tmpDir, 'lock.db');
      const lockApp = await startApp({
        dbPath: lockDb,
        env: { ...commonEnv, LOCK_LOGIN_TO_DEVICE: 'true' },
      });
      extraApps.push(lockApp);
      try {
        const devA = new Client(lockApp.baseUrl);
        const meA = await devA.me();
        assert.match(meA.json.device.disclosure, /LOCK_LOGIN_TO_DEVICE=true/);
        let r = await devA.signup('lockeduser', 'lockeduser-pass-1');
        assert.equal(r.status, 201);
        assert.match(r.json.device.disclosure, /locked to its original device/);
        const devAId = r.json.device.id;

        const devB = new Client(lockApp.baseUrl);
        await devB.me();
        r = await devB.login('lockeduser', 'lockeduser-pass-1');
        assert.equal(r.status, 403);
        assert.equal(r.json.code, 'device_locked');
        assert.match(r.json.error, /locked to its original device/);
        const meB = await devB.me();
        assert.equal(meB.json.authenticated, false);

        // Original device, including after cookie recovery via install token, may log in.
        assert.equal((await devA.post('/api/auth/logout', {})).status, 200);
        r = await devA.login('lockeduser', 'lockeduser-pass-1');
        assert.equal(r.status, 200);
        assert.equal(r.json.device.id, devAId);
        const devAClone = new Client(lockApp.baseUrl, { installToken: devA.installToken, fingerprint: devA.fingerprint });
        const cloneMe = await devAClone.me();
        assert.equal(cloneMe.json.device.id, devAId);
        r = await devAClone.login('lockeduser', 'lockeduser-pass-1');
        assert.equal(r.status, 200);
        assert.equal(r.json.device.id, devAId);

        // Wrong password still reports bad credentials rather than leaking device-lock state.
        const devC = new Client(lockApp.baseUrl);
        await devC.me();
        r = await devC.login('lockeduser', 'wrong-password-here');
        assert.equal(r.status, 401);
      } finally {
        await lockApp.stop();
      }
    });

    console.log(`\n${passed} integration tests passed.`);
  } finally {
    for (const extra of extraApps) { try { await extra.stop(); } catch (_) {} }
    if (app && app.proc && app.proc.exitCode === null) { try { await app.stop(); } catch (_) {} }
    try { await mock.close(); } catch (_) {}
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
  }
})().catch((err) => {
  console.error(err && err.stack ? err.stack : err);
  process.exit(1);
});
