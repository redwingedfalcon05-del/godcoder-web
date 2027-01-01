'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');

const {
  ROOT,
  sleep,
  makeTempDir,
  startApp,
  Client,
} = require('./helpers');
const { createMockOllama } = require('./mock-ollama');
const { launchChrome, findChrome } = require('./cdp');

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

function createMockTavily(apiKey) {
  const state = { requests: [] };
  const server = http.createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    let body = {};
    try { body = JSON.parse(raw); } catch (_) {}
    state.requests.push({ auth: req.headers.authorization || '', body });
    if (req.headers.authorization !== `Bearer ${apiKey}`) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ detail: 'bad key' }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      results: [
        { title: 'Browser search result', url: 'https://example.com/browser-result', content: 'A sample search result for browser UI testing.' },
      ],
    }));
  });
  return {
    state,
    listen(port = 0) {
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, '127.0.0.1', () => resolve(server.address().port));
      });
    },
    close() { return new Promise((resolve) => server.close(() => resolve())); },
  };
}

(async () => {
  console.log('Browser E2E tests (headless Chrome)');
  if (!findChrome()) {
    console.log('SKIP: no Chrome/Chromium binary found (set CHROME_PATH to run).');
    return;
  }

  const secret = crypto.randomBytes(32).toString('hex');
  const tavilyKey = `tvly-browser-${crypto.randomBytes(16).toString('hex')}`;
  const tmpDir = makeTempDir('browser-');
  const dbPath = path.join(tmpDir, 'browser.db');
  const mockOllama = createMockOllama();
  const mockPort = await mockOllama.listen(0);
  const ollamaUrl = `http://127.0.0.1:${mockPort}`;
  const mockTavily = createMockTavily(tavilyKey);
  const tavilyPort = await mockTavily.listen(0);
  const tavilyUrl = `http://127.0.0.1:${tavilyPort}/search`;

  const app = await startApp({
    dbPath,
    env: {
      OLLAMA_URL: ollamaUrl,
      SESSION_SECRET: secret,
      NODE_ENV: 'test',
      TAVILY_API_KEY: tavilyKey,
      TAVILY_API_URL: tavilyUrl,
      LOCK_LOGIN_TO_DEVICE: 'false',
      LOGIN_MAX_FAILURES: '500',
      LOGIN_IP_MAX_ATTEMPTS: '500',
      SIGNUP_IP_MAX: '500',
      CHAT_RATE_LIMIT_MAX: '500',
      CHAT_RATE_LIMIT_WINDOW_SECONDS: '60',
      MAX_QUEUE_WAIT: '20',
      TAILSCALE_FQDN: '',
    },
  });

  const mockStats = async () => (await fetch(`${ollamaUrl}/debug/stats`)).json();
  const mockReset = async () => { await fetch(`${ollamaUrl}/debug/reset`, { method: 'POST' }); mockOllama.reset(); };

  const chrome = await launchChrome({ width: 1280, height: 900 });
  let page1 = null;
  let page2 = null;
  try {
    page1 = await chrome.newPage();
    const page = page1;
    await page.setViewport(1280, 900, false);
    await page.send('Page.bringToFront');

    // Clipboard permission is best-effort; copy correctness is asserted either via real clipboard or captured writeText.
    let clipboardGranted = false;
    try {
      await page.send('Browser.grantPermissions', {
        origin: app.baseUrl,
        permissions: ['clipboardReadWrite', 'clipboardSanitizedWrite'],
      });
      clipboardGranted = true;
    } catch (_) {}

    const js = (v) => JSON.stringify(v);
    const setVal = (selector, value) => page.evaluate(`(() => {
      const el = document.querySelector(${js(selector)});
      if (!el) throw new Error('missing ' + ${js(selector)});
      el.focus();
      el.value = ${js(value)};
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return el.value;
    })()`);
    const click = (selector) => page.evaluate(`(() => {
      const el = document.querySelector(${js(selector)});
      if (!el) throw new Error('missing ' + ${js(selector)});
      el.click();
      return true;
    })()`);
    const clickText = (selector, text) => page.evaluate(`(() => {
      const els = Array.from(document.querySelectorAll(${js(selector)}));
      const el = els.find((e) => e.textContent.trim() === ${js(text)}) || els.find((e) => e.textContent.includes(${js(text)}));
      if (!el) throw new Error('missing text ' + ${js(text)} + ' in ' + ${js(selector)});
      el.click();
      return true;
    })()`);
    const pageJson = (url) => page.evaluate(`(async () => {
      const r = await fetch(${js(url)});
      return await r.json();
    })()`);
    const readInstallToken = (p = page) => p.evaluate(`(async () => {
      const db = await new Promise((resolve, reject) => {
        const req = indexedDB.open('godcoder-web-device', 1);
        req.onupgradeneeded = () => { if (!req.result.objectStoreNames.contains('kv')) req.result.createObjectStore('kv'); };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
      return await new Promise((resolve, reject) => {
        const tx = db.transaction('kv', 'readonly');
        const get = tx.objectStore('kv').get('install-token');
        get.onsuccess = () => resolve(get.result || '');
        get.onerror = () => reject(get.error);
      });
    })()`);
    const sendMessage = async (text) => {
      await setVal('#composer-input', text);
      await click('#send-btn');
      await page.waitFor(`(() => {
        const users = document.querySelectorAll('#messages .message-user');
        return users.length > 0 && users[users.length - 1].querySelector('.message-content').textContent.includes(${js(text.slice(0, 40))});
      })()`);
    };
    const waitIdle = async () => {
      await page.waitFor(`!document.querySelector('.message.live') && !document.querySelector('#send-btn').classList.contains('hidden') && !document.querySelector('#composer-input').disabled`);
    };

    await test('branding, CSP-safe assets, weaker device disclosure and signup/login forms load cleanly', async () => {
      const css = await (await fetch(`${app.baseUrl}/styles.css`)).text();
      assert.ok(!/claude|anthropic/i.test(css), 'no Claude/Anthropic references in CSS');
      await page.navigate(app.baseUrl);
      await page.waitFor(`document.querySelector('#auth-screen') && !document.querySelector('#auth-screen').classList.contains('hidden')`);
      await page.waitFor(`document.querySelector('#device-disclosure').textContent.length > 20`);
      const info = await page.evaluate(`(() => {
        const disc = document.querySelector('#device-disclosure');
        return {
          title: document.title,
          secure: window.isSecureContext,
          authVisible: !document.querySelector('#auth-screen').classList.contains('hidden'),
          mainHidden: document.querySelector('#main-screen').classList.contains('hidden'),
          brand: document.querySelector('.brand-large span').textContent,
          hasLogo: Boolean(document.querySelector('.brand-large svg.brand-mark')),
          model: document.querySelector('#auth-model-name').textContent,
          disclosure: disc.textContent,
          disclosureClass: disc.className,
          bodyHasForbiddenNames: /claude|anthropic/i.test(document.body.innerHTML),
          vendor: { marked: typeof marked, purify: typeof DOMPurify, hljs: typeof hljs },
          cssApplied: getComputedStyle(document.body).backgroundColor,
        };
      })()`);
      assert.equal(info.title, 'godcoder — private AI chat by Jack Scott');
      assert.equal(info.secure, true);
      assert.equal(info.authVisible, true);
      assert.equal(info.mainHidden, true);
      assert.equal(info.brand, 'godcoder');
      assert.equal(info.hasLogo, true);
      assert.equal(info.model, 'godcoder');
      assert.equal(info.bodyHasForbiddenNames, false);
      assert.equal(info.disclosureClass, 'device-disclosure weak');
      assert.match(info.disclosure, /weaker/);
      assert.match(info.disclosure, /256-bit/);
      assert.match(info.disclosure, /IndexedDB/);
      assert.match(info.disclosure, /fingerprint/);
      assert.deepEqual(info.vendor, { marked: 'object', purify: 'function', hljs: 'object' });

      await click('#auth-tab-signup');
      const signupInfo = await page.evaluate(`(() => ({
        noticeVisible: !document.querySelector('#signup-notice').classList.contains('hidden'),
        confirmVisible: !document.querySelector('#auth-confirm-wrap').classList.contains('hidden'),
        submitText: document.querySelector('#auth-submit').textContent,
        disclosure: document.querySelector('#device-disclosure').textContent,
      }))()`);
      assert.equal(signupInfo.noticeVisible, true);
      assert.equal(signupInfo.confirmVisible, true);
      assert.equal(signupInfo.submitText, 'Create account');
      assert.match(signupInfo.disclosure, /One account per device|weaker/i);
      await click('#auth-tab-login');
      assert.equal(await page.evaluate(`document.querySelector('#signup-notice').classList.contains('hidden')`), true);
      assert.equal(await page.evaluate(`document.querySelector('#auth-submit').textContent`), 'Log in');
    });

    await test('signup through the UI creates session cookies, IndexedDB token, and persists across reload', async () => {
      await click('#auth-tab-signup');
      await setVal('#auth-username', 'browseruser');
      await setVal('#auth-password', 'browser-pass-12345');
      await setVal('#auth-confirm', 'browser-pass-12345');
      await click('#auth-submit');
      await page.waitFor(`!document.querySelector('#main-screen').classList.contains('hidden')`);
      await page.waitFor(`document.querySelector('#account-name').textContent === 'browseruser'`);
      await page.waitFor(`document.querySelector('#empty-state') && !document.querySelector('#empty-state').classList.contains('hidden')`);
      await page.waitFor(`Boolean(document.querySelector('#chat-list .chat-list-empty'))`);

      const { cookies } = await page.send('Network.getAllCookies');
      const byName = Object.fromEntries(cookies.filter((c) => c.domain === '127.0.0.1').map((c) => [c.name, c]));
      assert.ok(byName.gcw_session, 'session cookie set');
      assert.equal(byName.gcw_session.httpOnly, true);
      assert.equal(byName.gcw_session.sameSite, 'Lax');
      assert.ok(byName.gcw_device, 'device cookie set');
      assert.ok(byName.gcw_device.httpOnly, true);
      assert.equal(byName.gcw_device.sameSite, 'Lax');
      assert.ok(byName.gcw_csrf, 'csrf cookie set');
      assert.equal(byName.gcw_csrf.httpOnly, false);
      assert.equal(byName.gcw_csrf.sameSite, 'Lax');

      const token = await readInstallToken();
      assert.match(token, /^[A-Za-z0-9_-]{43}$/);
      const sessionToken = await page.evaluate(`sessionStorage.getItem('gcw_install_token')`);
      assert.equal(sessionToken, token);
      const preview = await page.evaluate(`(() => ({
        brand: document.querySelector('#sidebar .brand span').textContent,
        user: document.querySelector('#account-name').textContent,
        emptyTip: document.querySelector('.empty-tip').textContent,
        chips: document.querySelectorAll('.suggestion-chip').length,
        composerPlaceholder: document.querySelector('#composer-input').placeholder,
        title: document.querySelector('#chat-title').textContent,
      }))()`);
      assert.equal(preview.brand, 'godcoder');
      assert.equal(preview.user, 'browseruser');
      assert.match(preview.emptyTip, /remember/);
      assert.equal(preview.chips, 3);
      assert.match(preview.composerPlaceholder, /Message godcoder/);
      assert.equal(preview.title, 'New chat');

      await page.navigate(app.baseUrl);
      await page.waitFor(`!document.querySelector('#main-screen').classList.contains('hidden')`);
      await page.waitFor(`document.querySelector('#account-name').textContent === 'browseruser'`);
      await page.waitFor(`!document.querySelector('#empty-state').classList.contains('hidden')`);
      await page.waitFor(`Boolean(document.querySelector('#chat-list .chat-list-empty'))`);
    });

    await test('streaming markdown renders headings/tables/syntax-highlighted code with working copy and auto-title', async () => {
      await sendMessage('MARKDOWN_PARTS explain markdown tables');
      await page.waitFor(`document.querySelectorAll('#messages .message-assistant:not(.live)').length === 1 && document.querySelectorAll('#messages .code-block').length === 1`);
      await waitIdle();
      const md = await page.evaluate(`(() => {
        const a = document.querySelector('#messages .message-assistant .markdown-body');
        const code = a.querySelector('.code-block pre code');
        const copyBtn = a.querySelector('.code-block .code-copy');
        const title = document.querySelector('#chat-title').textContent;
        const item = document.querySelector('#chat-list .chat-item');
        const group = document.querySelector('#chat-list .chat-group-label');
        return {
          h2: a.querySelector('h2') ? a.querySelector('h2').textContent : '',
          table: Boolean(a.querySelector('table')),
          tableRows: a.querySelectorAll('table tr').length,
          codeClass: code.className,
          codeText: code.textContent,
          spanCount: code.querySelectorAll('span[class^="hljs-"]').length,
          langLabel: a.querySelector('.code-lang').textContent,
          copyText: copyBtn.textContent,
          title,
          itemText: item ? item.textContent : '',
          itemActive: item ? item.classList.contains('active') : false,
          group: group ? group.textContent : '',
          renameEnabled: !document.querySelector('#rename-chat-btn').disabled,
          exportEnabled: !document.querySelector('#export-chat-btn').disabled,
          deleteEnabled: !document.querySelector('#delete-chat-btn').disabled,
          emptyHidden: document.querySelector('#empty-state').classList.contains('hidden'),
        };
      })()`);
      assert.equal(md.h2, 'Heading');
      assert.equal(md.table, true);
      assert.ok(md.tableRows >= 2);
      assert.match(md.codeClass, /hljs/);
      assert.match(md.codeClass, /language-python/);
      assert.equal(md.codeText.trimEnd(), 'def add(a, b):\n    return a + b');
      assert.ok(md.spanCount >= 3, 'syntax highlighting spans applied');
      assert.equal(md.langLabel, 'python');
      assert.equal(md.title, 'MARKDOWN PARTS explain markdown tables');
      assert.equal(md.itemText, 'MARKDOWN PARTS explain markdown tables');
      assert.equal(md.itemActive, true);
      assert.equal(md.group, 'Today');
      assert.equal(md.renameEnabled, true);
      assert.equal(md.exportEnabled, true);
      assert.equal(md.deleteEnabled, true);
      assert.equal(md.emptyHidden, true);

      if (!clipboardGranted) {
        // Capture the writeText call in environments where CDP clipboard permission is unavailable.
        await page.evaluate(`(() => {
          window.__copiedText = null;
          const stub = { writeText: async (t) => { window.__copiedText = t; } };
          try { Object.defineProperty(navigator, 'clipboard', { value: stub, configurable: true }); } catch (_) {}
        })()`);
      }
      await click('.code-block .code-copy');
      await page.waitFor(`document.querySelector('.code-block .code-copy').textContent === 'Copied'`);
      if (clipboardGranted) {
        const clip = await page.evaluate(`navigator.clipboard.readText()`);
        assert.ok(clip.includes('def add(a, b):') && clip.includes('return a + b'), 'clipboard contains code block text');
      } else {
        const copied = await page.evaluate(`window.__copiedText`);
        assert.ok(copied && copied.includes('def add(a, b):') && copied.includes('return a + b'));
      }
    });

    await test('queued generation shows queue position in the UI and then completes', async () => {
      const other = new Client(app.baseUrl);
      await other.me();
      assert.equal((await other.signup('queueuser', 'queue-pass-12345')).status, 201);
      const otherChat = (await other.post('/api/chats', {})).json.chat;
      await mockReset();
      const slowPromise = other.stream(`/api/chats/${otherChat.id}/messages`, { content: 'SLOW_STREAM hold the GPU' });
      for (let i = 0; i < 100; i++) {
        if ((await mockStats()).active === 1) break;
        await sleep(30);
      }
      assert.equal((await mockStats()).active, 1);

      await click('#new-chat-btn');
      await page.waitFor(`document.querySelector('#chat-title').textContent === 'New chat' && !document.querySelector('#empty-state').classList.contains('hidden')`);
      await sendMessage('SLOW_QUEUE browser queued');
      await page.waitFor(`(() => {
        const qs = document.querySelector('#queue-status');
        return !qs.classList.contains('hidden') && qs.textContent.includes('Queued — position 1');
      })()`);
      const queuedState = await page.evaluate(`(() => ({
        queueText: document.querySelector('#queue-status').textContent,
        liveStatus: document.querySelector('.message.live .live-text') ? document.querySelector('.message.live .live-text').textContent : '',
        stopVisible: !document.querySelector('#stop-btn').classList.contains('hidden'),
      }))()`);
      assert.equal(queuedState.queueText, 'Queued — position 1');
      assert.match(queuedState.liveStatus, /Queued — position 1/);
      assert.equal(queuedState.stopVisible, true);

      const stoppedOther = await other.post(`/api/chats/${otherChat.id}/stop`, {});
      assert.equal(stoppedOther.status, 200);
      const slowRes = await slowPromise;
      assert.equal(slowRes.terminal.event, 'stopped');

      await page.waitFor(`(() => {
        const list = document.querySelectorAll('#messages .message-assistant:not(.live)');
        return list.length === 1 && list[0].querySelector('.markdown-body').textContent.includes('queue-8');
      })()`);
      await waitIdle();
      const after = await page.evaluate(`(() => ({
        queueHidden: document.querySelector('#queue-status').classList.contains('hidden'),
        reply: document.querySelector('#messages .message-assistant .markdown-body').textContent,
        title: document.querySelector('#chat-title').textContent,
      }))()`);
      assert.equal(after.queueHidden, true);
      assert.match(after.reply, /queue-1 .*queue-8/);
      assert.equal(after.title, 'SLOW QUEUE browser queued');
    });

    await test('Stop button aborts streaming and persists a marked partial reply', async () => {
      await click('#new-chat-btn');
      await waitIdle();
      await sendMessage('SLOW_STREAM browser stop test');
      await page.waitFor(`(() => {
        const live = document.querySelector('.message.live .live-content');
        return live && live.textContent.includes('slow-1');
      })()`);
      const mid = await page.evaluate(`(() => ({
        stopVisible: !document.querySelector('#stop-btn').classList.contains('hidden'),
        sendHidden: document.querySelector('#send-btn').classList.contains('hidden'),
        liveText: document.querySelector('.message.live .live-content').textContent,
      }))()`);
      assert.equal(mid.stopVisible, true);
      assert.equal(mid.sendHidden, true);
      assert.ok(mid.liveText.length > 0);
      await click('#stop-btn');
      await page.waitFor(`!document.querySelector('.message.live') && !document.querySelector('#send-btn').classList.contains('hidden')`);
      await page.waitFor(`Boolean(document.querySelector('#messages .message-assistant .stopped-badge'))`);
      const after = await page.evaluate(`(() => {
        const a = document.querySelector('#messages .message-assistant');
        return {
          badge: a.querySelector('.stopped-badge').textContent,
          text: a.querySelector('.markdown-body').textContent,
          stopHidden: document.querySelector('#stop-btn').classList.contains('hidden'),
          toast: document.querySelector('#toast-container').textContent,
        };
      })()`);
      assert.equal(after.badge, 'Stopped early');
      assert.ok(after.text.includes('slow-1'));
      assert.ok(!after.text.includes('slow-60'), 'stopped before full stream');
      assert.ok(after.text.length < 600);
      assert.equal(after.stopHidden, true);
      assert.match(after.toast, /Stopped\./);
      const chatData = await pageJson('/api/chats');
      const stoppedChat = chatData.chats.find((c) => c.title === 'SLOW STREAM browser stop test');
      assert.ok(stoppedChat, 'stopped chat listed');
      const detail = await pageJson(`/api/chats/${stoppedChat.id}`);
      assert.equal(detail.messages.length, 2);
      assert.equal(detail.messages[1].role, 'assistant');
      assert.equal(detail.messages[1].stopped, 1);
      assert.ok(detail.messages[1].content.length < 600);
    });

    await test('XSS payloads are sanitized in streaming markdown while safe formatting stays intact', async () => {
      await click('#new-chat-btn');
      await waitIdle();
      await sendMessage('XSS_TEST render safely');
      await page.waitFor(`document.querySelectorAll('#messages .message-assistant:not(.live)').length === 1`);
      await waitIdle();
      const audit = await page.evaluate(`(() => {
        const a = document.querySelector('#messages .message-assistant .message-content');
        const descendants = Array.from(a.querySelectorAll('*'));
        const badTags = descendants.map((el) => el.tagName.toLowerCase()).filter((t) =>
          ['script', 'img', 'svg', 'iframe', 'object', 'embed', 'style', 'form', 'input', 'textarea', 'select', 'option', 'video', 'audio', 'source', 'math', 'link', 'meta', 'base', 'picture'].includes(t)
        );
        const badAttrs = [];
        for (const el of descendants) {
          for (const attr of Array.from(el.attributes)) {
            if (/^on/i.test(attr.name)) badAttrs.push(el.tagName + ':' + attr.name);
            else if (/^javascript:/i.test(attr.value.trim())) badAttrs.push(el.tagName + ':' + attr.name + '=js');
            else if (['style', 'id', 'name'].includes(attr.name)) badAttrs.push(el.tagName + ':' + attr.name);
          }
        }
        const links = Array.from(a.querySelectorAll('a')).map((el) => ({
          text: el.textContent,
          href: el.getAttribute('href'),
          target: el.getAttribute('target'),
          rel: el.getAttribute('rel'),
        }));
        const code = a.querySelector('.code-block pre code');
        return {
          typeofXss: typeof window.__xss,
          badTags,
          badAttrs,
          links,
          strong: a.querySelector('strong') ? a.querySelector('strong').textContent : '',
          inlineCode: Array.from(a.querySelectorAll('p code')).map((e) => e.textContent),
          listItems: a.querySelectorAll('ol li').length,
          codeText: code ? code.textContent : '',
          codeSpans: code ? code.querySelectorAll('span[class^="hljs-"]').length : 0,
          hasXssDiv: Boolean(a.querySelector('#xss-div') || document.querySelector('#xss-div')),
          copyButtons: a.querySelectorAll('.code-copy:not(.code-action)').length,
          codeBlocks: a.querySelectorAll('.code-block').length,
        };
      })()`);
      assert.equal(audit.typeofXss, 'undefined', 'no injected script executed');
      assert.deepEqual(audit.badTags, []);
      assert.deepEqual(audit.badAttrs, []);
      assert.equal(audit.hasXssDiv, false);
      assert.equal(audit.strong, 'bold');
      assert.ok(audit.inlineCode.includes('inline'));
      assert.equal(audit.listItems, 2);
      assert.equal(audit.codeBlocks, 1);
      assert.equal(audit.copyButtons, 1);
      assert.ok(audit.codeSpans > 0);
      assert.ok(audit.codeText.includes('<img src=x onerror=window.__xss=8>'), 'literal code payload remains text');
      assert.ok(audit.links.length >= 2);
      for (const link of audit.links) {
        if (!/^https?:\/\//i.test(link.href || '')) assert.equal(link.href, null, 'non-http(s) link href stripped');
      }
      const badLink = audit.links.find((l) => l.text.includes('bad link'));
      if (badLink) assert.equal(badLink.href, null, 'javascript: link href stripped');
      const goodLink = audit.links.find((l) => l.text.includes('good link'));
      assert.ok(goodLink);
      assert.ok(goodLink);
      assert.equal(goodLink.href, 'https://example.com/docs');
      assert.equal(goodLink.target, '_blank');
      assert.match(goodLink.rel, /noopener/);
      assert.match(goodLink.rel, /noreferrer/);
      assert.match(goodLink.rel, /nofollow/);
      assert.equal(page.events.exceptions.length, 0, 'no page exceptions');
    });

    await test('html code blocks get an automatic sandboxed preview with no click', async () => {
      await click('#new-chat-btn');
      await waitIdle();
      await sendMessage('HTML_PREVIEW_TEST show me');
      await page.waitFor(`document.querySelectorAll('#messages .message-assistant:not(.live)').length === 1`);
      await waitIdle();
      const audit = await page.evaluate(`(() => {
        const a = document.querySelector('#messages .message-assistant .message-content');
        const frame = a.querySelector('.auto-preview-frame');
        return {
          hasFrame: Boolean(frame),
          sandbox: frame ? frame.getAttribute('sandbox') : null,
          srcdocHasContent: frame ? (frame.getAttribute('srcdoc') || '').includes('Hello preview') : false,
          srcdocHasCsp: frame ? /Content-Security-Policy/.test(frame.getAttribute('srcdoc') || '') : false,
        };
      })()`);
      assert.equal(audit.hasFrame, true, 'auto preview iframe rendered without clicking');
      assert.equal(audit.sandbox, 'allow-scripts', 'iframe is script-only sandbox (no allow-same-origin)');
      assert.equal(audit.srcdocHasContent, true, 'preview contains the model HTML');
      assert.equal(audit.srcdocHasCsp, true, 'preview doc carries a CSP');
      assert.equal(page.events.exceptions.length, 0, 'no page exceptions');
    });

    await test('Ollama error notice, Try again, Regenerate, Edit, rename, sidebar search/export/delete and sidebar collapse', async () => {
      await click('#new-chat-btn');
      await waitIdle();
      await sendMessage('HTTP_500 browser failure');
      await page.waitFor(`Boolean(document.querySelector('#messages .chat-error'))`);
      const errState = await page.evaluate(`(() => ({
        text: document.querySelector('#messages .chat-error').textContent,
        users: document.querySelectorAll('#messages .message-user').length,
        assistants: document.querySelectorAll('#messages .message-assistant').length,
        live: Boolean(document.querySelector('.message.live')),
        retryBtn: Boolean(document.querySelector('#messages .chat-error button')),
      }))()`);
      assert.match(errState.text, /Ollama returned HTTP 500/);
      assert.equal(errState.users, 1);
      assert.equal(errState.assistants, 0);
      assert.equal(errState.live, false);
      assert.equal(errState.retryBtn, true);
      await waitIdle();

      await clickText('#messages .chat-error button', 'Try again');
      await page.waitFor(`document.querySelectorAll('#messages .message-assistant:not(.live)').length === 1 && !document.querySelector('#messages .chat-error')`);
      await waitIdle();
      const firstReply = await page.evaluate(`document.querySelector('#messages .message-assistant .markdown-body').textContent`);
      assert.match(firstReply, /^mock-reply-/);

      await clickText('#messages .message-assistant .msg-action', 'Regenerate');
      await page.waitFor(`(() => {
        const live = document.querySelector('.message.live');
        if (live) return false;
        const as = document.querySelectorAll('#messages .message-assistant:not(.live)');
        return as.length === 1 && as[0].querySelector('.markdown-body').textContent !== ${js(firstReply)} && !document.querySelector('#send-btn').classList.contains('hidden');
      })()`);
      const regenReply = await page.evaluate(`document.querySelector('#messages .message-assistant .markdown-body').textContent`);
      assert.notEqual(regenReply, firstReply);

      await clickText('#messages .message-user .msg-action', 'Edit');
      await page.waitFor(`!document.querySelector('#edit-banner').classList.contains('hidden')`);
      const editPrefill = await page.evaluate(`document.querySelector('#composer-input').value`);
      assert.equal(editPrefill, 'HTTP_500 browser failure');
      await setVal('#composer-input', 'EDITED_UI_MESSAGE works');
      await click('#send-btn');
      await page.waitFor(`(() => {
        const users = document.querySelectorAll('#messages .message-user');
        const last = users[users.length - 1];
        return last && last.querySelector('.markdown-body').textContent.trim() === 'EDITED_UI_MESSAGE works' &&
          !document.querySelector('.message.live') &&
          !document.querySelector('#send-btn').classList.contains('hidden') &&
          document.querySelectorAll('#messages .message-assistant:not(.live)').length === 1;
      })()`);
      assert.equal(await page.evaluate(`document.querySelector('#edit-banner').classList.contains('hidden')`), true);
      assert.ok(!(await page.evaluate(`document.querySelector('#messages').textContent`)).includes('HTTP_500 browser failure'));

      // Export button wiring (stub anchor click so Chrome doesn't start a download).
      const exportHref = await page.evaluate(`(() => {
        const orig = HTMLAnchorElement.prototype.click;
        window.__exportHref = null;
        HTMLAnchorElement.prototype.click = function () { window.__exportHref = this.href; };
        document.querySelector('#export-chat-btn').click();
        HTMLAnchorElement.prototype.click = orig;
        return window.__exportHref;
      })()`);
      assert.match(exportHref, /^http:\/\/127\.0\.0\.1:\d+\/api\/chats\/\d+\/export$/);

      // Rename via header input.
      await click('#rename-chat-btn');
      await page.waitFor(`!document.querySelector('#chat-title-input').classList.contains('hidden')`);
      await page.evaluate(`(() => {
        const el = document.querySelector('#chat-title-input');
        el.focus();
        el.value = 'Renamed browser chat';
        el.blur();
      })()`);
      await page.waitFor(`document.querySelector('#chat-title').textContent === 'Renamed browser chat'`);
      await page.waitFor(`Array.from(document.querySelectorAll('#chat-list .chat-item')).some((e) => e.textContent === 'Renamed browser chat')`);

      // Sidebar search filters chats, shows empty message, and clearing restores groups.
      await setVal('#chat-search', 'EDITED_UI_MESSAGE');
      await page.waitFor(`document.querySelectorAll('#chat-list .chat-item').length === 1 && document.querySelector('#chat-list .chat-item').textContent === 'Renamed browser chat'`);
      await setVal('#chat-search', 'zzz_no_such_chat');
      await page.waitFor(`document.querySelector('.chat-list-empty') && document.querySelector('.chat-list-empty').textContent.includes('No chats match')`);
      await setVal('#chat-search', '');
      await page.waitFor(`document.querySelectorAll('#chat-list .chat-item').length >= 4 && document.querySelector('#chat-list .chat-group-label') && document.querySelector('#chat-list .chat-group-label').textContent === 'Today'`);

      // Delete chat through confirm modal.
      await click('#delete-chat-btn');
      await page.waitFor(`!document.querySelector('#confirm-modal').classList.contains('hidden')`);
      assert.match(await page.evaluate(`document.querySelector('#confirm-message').textContent`), /Renamed browser chat/);
      await click('#confirm-ok');
      await page.waitFor(`!Array.from(document.querySelectorAll('#chat-list .chat-item')).some((e) => e.textContent === 'Renamed browser chat')`);
      const chatsNow = await pageJson('/api/chats');
      assert.ok(!chatsNow.chats.some((c) => c.title === 'Renamed browser chat'));

      // Desktop sidebar collapse/expand.
      await click('#sidebar-close');
      await page.waitFor(`document.querySelector('#main-screen').classList.contains('sidebar-collapsed')`);
      await click('#sidebar-open');
      await page.waitFor(`!document.querySelector('#main-screen').classList.contains('sidebar-collapsed')`);
    });

    await test('Settings and Memories modals update settings, edit/toggle facts, and require approval for suggestions', async () => {
      await click('#account-btn');
      await page.waitFor(`!document.querySelector('#account-menu').classList.contains('hidden')`);
      await click('#menu-settings');
      await page.waitFor(`!document.querySelector('#settings-modal').classList.contains('hidden')`);
      const settingsOpen = await page.evaluate(`(() => ({
        preset: document.querySelector('#setting-preset').value,
        defaultMode: document.querySelector('#setting-default-mode').value,
        length: document.querySelector('#setting-length').value,
        callme: document.querySelector('#setting-callme').value,
        disclosure: document.querySelector('#settings-device-disclosure').textContent,
        deviceInfoVisible: Boolean(document.querySelector('#settings-modal .device-info')),
      }))()`);
      assert.equal(settingsOpen.preset, 'default');
      assert.equal(settingsOpen.defaultMode, 'general');
      assert.equal(settingsOpen.length, 'normal');
      assert.equal(settingsOpen.callme, '');
      assert.match(settingsOpen.disclosure, /weaker/);
      assert.equal(settingsOpen.deviceInfoVisible, true);

      await setVal('#setting-preset', 'friendly_teacher');
      await setVal('#setting-callme', 'Browser Tester');
      await setVal('#setting-length', 'detailed');
      await setVal('#setting-custom', 'Prefer concise code examples.');
      const countText = await page.evaluate(`document.querySelector('#custom-count').textContent`);
      assert.match(countText, /^29 \/ 1500$/);
      const helpText = await page.evaluate(`document.querySelector('#preset-help').textContent`);
      assert.ok(helpText.length > 10);
      await click('#settings-save');
      await page.waitFor(`document.querySelector('#settings-modal').classList.contains('hidden')`);
      await page.waitFor(`(async () => { const s = await fetch('/api/settings').then((r) => r.json()); return s.settings.personality_preset === 'friendly_teacher' && s.settings.call_me === 'Browser Tester' && s.settings.response_length === 'detailed' && s.settings.custom_instructions === 'Prefer concise code examples.' && s.settings.memory_enabled === 1; })()`);

      // Memories modal.
      await click('#account-btn');
      await waitIdle();
      await click('#menu-memories');
      await page.waitFor(`!document.querySelector('#memories-modal').classList.contains('hidden')`);
      await page.waitFor(`Boolean(document.querySelector('#memories-list .empty-list')) || document.querySelectorAll('#memories-list .memory-row').length > 0`);
      assert.equal(await page.evaluate(`document.querySelectorAll('#memories-list .memory-row').length`), 0);
      await setVal('#memory-add-input', 'Prefers tabs over spaces');
      await click('#memory-add-form button[type="submit"]');
      await page.waitFor(`document.querySelectorAll('#memories-list .memory-row').length === 1`);
      assert.equal(await page.evaluate(`document.querySelector('#memories-list .memory-text').textContent`), 'Prefers tabs over spaces');

      // Secrets are blocked with a visible error and not saved.
      await setVal('#memory-add-input', 'my password is hunter2');
      await click('#memory-add-form button[type="submit"]');
      await page.waitFor(`!document.querySelector('#memory-error').classList.contains('hidden')`);
      assert.match(await page.evaluate(`document.querySelector('#memory-error').textContent`), /password|secret|token/i);
      assert.equal(await page.evaluate(`document.querySelectorAll('#memories-list .memory-row').length`), 1);
      await setVal('#memory-add-input', '');

      // Edit a memory.
      await clickText('#memories-list .memory-row .memory-action', 'Edit');
      await page.waitFor(`Boolean(document.querySelector('.memory-edit-input'))`);
      await setVal('.memory-edit-input', 'Prefers tabs over spaces and clear names');
      await clickText('#memories-list .memory-row .memory-action', 'Save');
      await page.waitFor(`document.querySelector('#memories-list .memory-text') && document.querySelector('#memories-list .memory-text').textContent === 'Prefers tabs over spaces and clear names'`);

      // Toggle memory usage off and back on.
      await click('#memories-enabled');
      await page.waitFor(`(async () => { const s = await fetch('/api/settings').then((r) => r.json()); return s.settings.memory_enabled === 0 && !document.querySelector('#memories-enabled').disabled && !document.querySelector('#memories-enabled').checked; })()`);
      await click('#memories-enabled');
      await page.waitFor(`(async () => { const s = await fetch('/api/settings').then((r) => r.json()); return s.settings.memory_enabled === 1 && !document.querySelector('#memories-enabled').disabled && document.querySelector('#memories-enabled').checked; })()`);

      // Model suggestions need approval and are not auto-saved.
      await click('#memory-suggest-btn');
      await page.waitFor(`document.querySelectorAll('#memory-suggestions .suggestion-row').length === 3`);
      assert.equal(await page.evaluate(`document.querySelectorAll('#memories-list .memory-row').length`), 1, 'suggestions not auto-saved');
      const suggestions = await page.evaluate(`Array.from(document.querySelectorAll('#memory-suggestions .suggestion-row')).map((r) => r.querySelector('span').textContent)`);
      assert.deepEqual(suggestions, ['Prefers tabs over spaces', 'Works on Minecraft Paper plugins', 'Likes Rust']);
      await clickText('#memory-suggestions .suggestion-row .btn-primary', 'Save');
      await page.waitFor(`document.querySelectorAll('#memory-suggestions .suggestion-row').length === 2 && document.querySelectorAll('#memories-list .memory-row').length === 2`);
      await clickText('#memory-suggestions .suggestion-row button', 'Dismiss');
      await page.waitFor(`document.querySelectorAll('#memory-suggestions .suggestion-row').length === 1`);
      const mems = await pageJson('/api/memories');
      assert.equal(mems.memories.length, 2);
      assert.ok(mems.memories.some((m) => m.content === 'Prefers tabs over spaces'));
      await page.evaluate(`Array.from(document.querySelectorAll('#memories-modal button')).find((b) => b.textContent.trim() === 'Done').click()`);
      await page.waitFor(`document.querySelector('#memories-modal').classList.contains('hidden')`);
    });

    await test('saved settings/memories affect replies, remember capture saves, and Save to memory modal works', async () => {
      await click('#new-chat-btn');
      await waitIdle();
      await sendMessage('UI_PROBE settings and memory');
      await page.waitFor(`(() => {
        const as = document.querySelectorAll('#messages .message-assistant:not(.live)');
        return as.length === 1 && as[0].querySelector('.markdown-body').textContent.includes('memory=present') && as[0].querySelector('.markdown-body').textContent.includes('call=Browser Tester');
      })()`);
      const probeReply = await page.evaluate(`document.querySelector('#messages .message-assistant .markdown-body').textContent`);
      assert.match(probeReply, /memory=present/);
      assert.match(probeReply, /call=Browser Tester/);

      await sendMessage('remember I use Neovim');
      await page.waitFor(`(async () => { const m = await fetch('/api/memories').then((r) => r.json()); return m.memories.some((x) => x.content === 'I use Neovim'); })()`);
      await page.waitFor(`document.querySelector('#toast-container').textContent.includes('Saved to memory: I use Neovim')`);
      await waitIdle();

      await page.evaluate(`(() => {
        const users = Array.from(document.querySelectorAll('#messages .message-user'));
        const last = users[users.length - 1];
        const btn = Array.from(last.querySelectorAll('.msg-action')).find((b) => b.textContent.trim() === 'Save to memory');
        if (!btn) throw new Error('Save to memory button missing');
        btn.click();
      })()`);
      await page.waitFor(`!document.querySelector('#memory-save-modal').classList.contains('hidden')`);
      const prefill = await page.evaluate(`document.querySelector('#memory-save-input').value`);
      assert.ok(prefill.includes('remember I use Neovim'));
      await setVal('#memory-save-input', 'Likes Rust for CLI tools');
      await click('#memory-save-btn');
      await page.waitFor(`document.querySelector('#memory-save-modal').classList.contains('hidden')`);
      await page.waitFor(`(async () => { const m = await fetch('/api/memories').then((r) => r.json()); return m.memories.length === 4 && m.memories.some((x) => x.content === 'Likes Rust for CLI tools'); })()`);
    });

    await test('General statements stream without web search while General questions still search', async () => {
      await click('#new-chat-btn');
      await waitIdle();
      const before = mockTavily.state.requests.length;
      await sendMessage('I really enjoy pizza on Friday nights.');
      await page.waitFor(`!document.querySelector('.message.live') && document.querySelectorAll('#messages .message-assistant:not(.live)').length === 1`);
      await waitIdle();
      assert.equal(mockTavily.state.requests.length, before, 'General statement must not call Tavily');
      const statementReply = await page.evaluate(`document.querySelector('#messages .message-assistant .markdown-body').textContent`);
      assert.match(statementReply, /mock-reply-/);

      await click('#new-chat-btn');
      await waitIdle();
      await sendMessage('What is the latest Node.js release?');
      await page.waitFor(`!document.querySelector('.message.live') && document.querySelectorAll('#messages .message-assistant:not(.live)').length === 1`);
      await waitIdle();
      assert.equal(mockTavily.state.requests.length, before + 1, 'General question should call Tavily');
    });

    await test('General mode auto-searches without manual toggle and the Coding mode toggle still works', async () => {
      await click('#new-chat-btn');
      await waitIdle();
      const autoState = await page.evaluate(`(() => {
        const btn = document.querySelector('#web-search-toggle');
        return {
          checked: btn.getAttribute('aria-checked'),
          disabled: btn.disabled,
          label: btn.querySelector('span').textContent,
          title: btn.title,
        };
      })()`);
      assert.equal(autoState.checked, 'true');
      assert.equal(autoState.disabled, true);
      assert.equal(autoState.label, 'Auto search');
      assert.match(autoState.title, /Automatic live web search/);
      assert.match(autoState.title, /plain statements skip search/);

      // Coding mode keeps the optional per-chat switch (default ON).
      await setVal('#mode-select', 'coding');
      await page.waitFor(`document.querySelector('#web-search-toggle').disabled === false`);
      const codingBefore = await page.evaluate(`(() => ({
        checked: document.querySelector('#web-search-toggle').getAttribute('aria-checked'),
        label: document.querySelector('#web-search-toggle span').textContent,
      }))()`);
      assert.equal(codingBefore.checked, 'true');
      assert.equal(codingBefore.label, 'Search the web');
      await click('#web-search-toggle');
      await page.waitFor(`document.querySelector('#web-search-toggle').getAttribute('aria-checked') === 'false'`);
      await click('#web-search-toggle');
      await page.waitFor(`document.querySelector('#web-search-toggle').getAttribute('aria-checked') === 'true'`);
      await setVal('#mode-select', 'general');
      await page.waitFor(`document.querySelector('#web-search-toggle').disabled === true`);
      // Verify the Tavily key is never embedded in the page DOM.
      const pageHtml = await page.evaluate(`document.documentElement.outerHTML`);
      assert.ok(!pageHtml.includes(tavilyKey), 'Tavily key never present in page DOM');
    });

    await test('Coding / General (non-coding) mode toggle changes prompts and identity, with big context config', async () => {
      await click('#new-chat-btn');
      await waitIdle();
      await page.waitFor(`document.querySelector('#mode-select').value === 'general'`);
      const initial = await page.evaluate(`(() => ({
        mode: document.querySelector('#mode-select').value,
        title: document.querySelector('#empty-title').textContent,
        desc: document.querySelector('#empty-desc').textContent,
        chipLabels: Array.from(document.querySelectorAll('.suggestion-chip')).map((c) => c.textContent),
      }))()`);
      assert.equal(initial.mode, 'general');
      assert.equal(initial.title, 'What’s on your mind?');
      assert.match(initial.desc, /non-coding General mode/);
      assert.ok(initial.chipLabels.includes('Draft an email'));
      const meInfo = await pageJson('/api/me');
      assert.equal(meInfo.config.contextWindow, 32768);
      assert.deepEqual(meInfo.config.modes, ['coding', 'general']);
      assert.equal(meInfo.config.defaultMode, 'general');

      // Switch to Coding mode through the composer selector.
      await setVal('#mode-select', 'coding');
      await page.waitFor(`document.querySelector('#mode-select').value === 'coding'`);
      const codingEmpty = await page.evaluate(`(() => ({
        title: document.querySelector('#empty-title').textContent,
        desc: document.querySelector('#empty-desc').textContent,
        chipLabels: Array.from(document.querySelectorAll('.suggestion-chip')).map((c) => c.textContent),
      }))()`);
      assert.equal(codingEmpty.title, 'What are we building?');
      assert.match(codingEmpty.desc, /HTML5 and Java/);
      assert.ok(codingEmpty.chipLabels.includes('Edit HTML5'));
      assert.ok(codingEmpty.chipLabels.includes('Edit Java'));

      // Switch back to General.
      await setVal('#mode-select', 'general');
      await page.waitFor(`document.querySelector('#mode-select').value === 'general'`);
      assert.equal(await page.evaluate(`document.querySelector('#empty-title').textContent`), 'What’s on your mind?');
    });

    await test('device-lock refusal, cookie-clear IndexedDB recovery refusal, and login work in the real browser', async () => {
      const installToken = await readInstallToken();
      await page.evaluate(`document.querySelector('#account-btn').click()`);
      await page.waitFor(`!document.querySelector('#account-menu').classList.contains('hidden')`);
      await click('#menu-logout');
      await page.waitFor(`!document.querySelector('#auth-screen').classList.contains('hidden')`);
      await page.waitFor(`document.querySelector('#device-disclosure').textContent.length > 20`);

      // Same device (cookie still present): signup is refused clearly.
      await click('#auth-tab-signup');
      await setVal('#auth-username', 'browseruser2');
      await setVal('#auth-password', 'browser-pass-67890');
      await setVal('#auth-confirm', 'browser-pass-67890');
      await click('#auth-submit');
      await page.waitFor(`!document.querySelector('#auth-error').classList.contains('hidden')`);
      const err1 = await page.evaluate(`document.querySelector('#auth-error').textContent`);
      assert.match(err1, /already linked/i);
      assert.equal(await page.evaluate(`document.querySelector('#main-screen').classList.contains('hidden')`), true);

      // Clear all cookies, then open a brand-new tab (empty sessionStorage, same IndexedDB).
      await page.send('Network.clearBrowserCookies');
      page2 = await chrome.newPage();
      await page2.setViewport(1280, 900, false);
      await page2.navigate(app.baseUrl);
      await page2.waitFor(`document.querySelector('#auth-screen') && !document.querySelector('#auth-screen').classList.contains('hidden')`);
      await page2.waitFor(`document.querySelector('#device-disclosure').textContent.length > 20`);
      const token2 = await readInstallToken(page2);
      assert.equal(token2, installToken, 'same IndexedDB install token recovered in new tab');
      const sessionStorage2 = await page2.evaluate(`sessionStorage.getItem('gcw_install_token')`);
      assert.equal(sessionStorage2, token2, 'new tab started with no sessionStorage token and restored from IndexedDB');

      // Recovery through install token (no device cookie) must still refuse the second signup.
      await page2.evaluate(`document.querySelector('#auth-tab-signup').click()`);
      await page2.evaluate(`(() => {
        document.querySelector('#auth-username').value = 'browseruser2';
        document.querySelector('#auth-password').value = 'browser-pass-67890';
        document.querySelector('#auth-confirm').value = 'browser-pass-67890';
        document.querySelector('#auth-submit').click();
      })()`);
      await page2.waitFor(`!document.querySelector('#auth-error').classList.contains('hidden')`);
      const err2 = await page2.evaluate(`document.querySelector('#auth-error').textContent`);
      assert.match(err2, /already linked/i);
      assert.equal(await page2.evaluate(`document.querySelector('#main-screen').classList.contains('hidden')`), true);

      // Original account can still log in from the original device.
      await page2.evaluate(`document.querySelector('#auth-tab-login').click()`);
      await page2.evaluate(`(() => {
        document.querySelector('#auth-username').value = 'browseruser';
        document.querySelector('#auth-password').value = 'browser-pass-12345';
        document.querySelector('#auth-submit').click();
      })()`);
      await page2.waitFor(`!document.querySelector('#main-screen').classList.contains('hidden')`);
      await page2.waitFor(`document.querySelector('#account-name').textContent === 'browseruser'`);
      await page2.waitFor(`document.querySelectorAll('#chat-list .chat-item').length >= 4`);
    });

    await test('responsive mobile layout has no horizontal overflow and sidebar opens/closes; dark theme switches', async () => {
      const p = page2;
      // Desktop: ~720px conversation column and visible sidebar.
      await p.setViewport(1280, 900, false);
      await sleep(120);
      const desktop = await p.evaluate(`(() => {
        const sb = document.querySelector('#sidebar').getBoundingClientRect();
        const msgs = document.querySelector('.messages');
        const styles = getComputedStyle(msgs);
        const cs = document.querySelector('.composer');
        return {
          sidebarWidth: Math.round(sb.width),
          sidebarVisible: sb.right > 0 && getComputedStyle(document.querySelector('#sidebar')).transform === 'none',
          messagesMaxWidth: styles.maxWidth,
          composerMaxWidth: getComputedStyle(document.querySelector('.composer-area > .composer')).maxWidth,
          lightBg: getComputedStyle(document.body).backgroundColor,
        };
      })()`);
      assert.ok(desktop.sidebarWidth > 200);
      assert.equal(desktop.sidebarVisible, true);
      assert.equal(desktop.messagesMaxWidth, '720px');
      assert.equal(desktop.composerMaxWidth, '720px');

      // Dark theme changes colors.
      await p.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'dark' }] });
      await sleep(120);
      const darkBg = await p.evaluate(`getComputedStyle(document.body).backgroundColor`);
      assert.notEqual(darkBg, desktop.lightBg, 'dark mode changes background');
      await p.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'light' }] });

      // Mobile width: no overflow, off-canvas sidebar, backdrop open/close.
      await p.setViewport(390, 844, true);
      await sleep(200);
      const mobile = await p.evaluate(`(() => {
        const sb = document.querySelector('#sidebar');
        const sbRect = sb.getBoundingClientRect();
        const openBtn = document.querySelector('#sidebar-open');
        const comp = document.querySelector('#composer').getBoundingClientRect();
        return {
          innerWidth: window.innerWidth,
          scrollWidth: document.documentElement.scrollWidth,
          sidebarRight: Math.round(sbRect.right),
          sidebarTransform: getComputedStyle(sb).transform,
          openBtnDisplay: getComputedStyle(openBtn).display,
          composerRight: Math.round(comp.right),
          composerLeft: Math.round(comp.left),
          composerWidth: Math.round(comp.width),
        };
      })()`);
      assert.equal(mobile.innerWidth, 390);
      assert.ok(mobile.scrollWidth <= 391, `no horizontal overflow (scrollWidth=${mobile.scrollWidth})`);
      assert.notEqual(mobile.sidebarTransform, 'none', 'mobile sidebar off-canvas by default');
      assert.ok(mobile.openBtnDisplay !== 'none');
      assert.ok(mobile.composerLeft >= 0 && mobile.composerRight <= 390);
      assert.ok(mobile.composerWidth > 300 && mobile.composerWidth <= 390);

      await p.evaluate(`document.querySelector('#sidebar-open').click()`);
      await p.waitFor(`document.querySelector('#main-screen').classList.contains('mobile-sidebar-open') && !document.querySelector('#sidebar-backdrop').classList.contains('hidden')`);
      await sleep(350);
      const openRect = await p.evaluate(`(() => {
        const sb = document.querySelector('#sidebar').getBoundingClientRect();
        return { left: Math.round(sb.left), right: Math.round(sb.right) };
      })()`);
      assert.ok(openRect.left >= 0 && openRect.right <= 391, 'mobile sidebar slides into view');
      await p.evaluate(`document.querySelector('#sidebar-backdrop').click()`);
      await p.waitFor(`!document.querySelector('#main-screen').classList.contains('mobile-sidebar-open') && document.querySelector('#sidebar-backdrop').classList.contains('hidden')`);

      // Restore desktop viewport and check no page errors accumulated.
      await p.setViewport(1280, 900, false);
      await sleep(120);
      const errors = p.events.logs.filter((l) => l.level === 'error' && !/409 \(Conflict\)/.test(l.text));
      assert.deepEqual(page.events.exceptions, [], 'no exceptions on first page');
      assert.deepEqual(p.events.exceptions, [], 'no exceptions on second page');
      assert.deepEqual(p.events.failedRequests, [], 'no failed requests on first page');
      assert.deepEqual(p.events.failedRequests, [], 'no failed requests on second page');
      assert.deepEqual(errors, [], 'no console/log errors');
    });

    // Optional screenshot for manual visual sanity when SCREENSHOT_DIR is set.
    if (process.env.SCREENSHOT_DIR) {
      try {
        await page2.setViewport(1280, 900, false);
        await sleep(150);
        const shot = await page2.send('Page.captureScreenshot', { format: 'png' });
        fs.mkdirSync(process.env.SCREENSHOT_DIR, { recursive: true });
        fs.writeFileSync(path.join(process.env.SCREENSHOT_DIR, 'godcoder-web-ui.png'), Buffer.from(shot.data, 'base64'));
      } catch (_) {}
    }
  } finally {
    try { if (page2) page2.close(); } catch (_) {}
    try { if (page1) page1.close(); } catch (_) {}
    try { chrome.close(); } catch (_) {}
    try { await app.stop(); } catch (_) {}
    try { await mockTavily.close(); } catch (_) {}
    try { await mockOllama.close(); } catch (_) {}
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
  }

  console.log(`\n${passed} browser tests passed.`);
})().catch((err) => {
  console.error(err && err.stack ? err.stack : err);
  process.exit(1);
});
