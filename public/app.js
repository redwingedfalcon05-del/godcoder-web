(function () {
  'use strict';

  const $ = (selector, root) => (root || document).querySelector(selector);
  const $$ = (selector, root) => Array.from((root || document).querySelectorAll(selector));

  const ASSISTANT_ICON = '<svg viewBox="0 0 32 32" aria-hidden="true"><rect width="32" height="32" rx="9" fill="currentColor"/><path d="M11.4 11.3 7.6 16l3.8 4.7" fill="none" stroke="#fffdf8" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/><path d="M18.2 11.3 22 16l-3.8 4.7" fill="none" stroke="#fffdf8" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/><rect x="14.1" y="19.4" width="6.2" height="2.2" rx="1.1" fill="#fffdf8"/></svg>';

  const PRESET_HELP = {
    default: 'No extra style preset — uses the active mode’s base instructions and normal response length.',
    concise: 'Short, direct answers and small examples unless more detail is requested.',
    friendly_teacher: 'Patient step-by-step explanations with clear, approachable examples.',
    blunt_reviewer: 'Direct, no-nonsense code review that points out bugs, risks, and bad patterns with fixes.',
    minecraft_helper: 'Practical Java 21 and Paper API examples for Minecraft plugin development.',
  };

  const MODE_UI = {
    coding: {
      title: 'What are we building?',
      desc: 'Ask godcoder to explain, debug, write, or edit HTML5 and Java code. It only sees what you type here — no tools, no files, no code execution.',
      prompts: [
        { label: 'Explain a concept', prompt: 'Explain how a JavaScript Promise works, with a tiny example.' },
        { label: 'Edit HTML5', prompt: 'Edit this HTML5 snippet to be accessible and toggle a dark-mode class on <body>. Return the complete edited snippet:\n<div onclick="document.body.className=\'dark\'">Dark mode</div>' },
        { label: 'Edit Java', prompt: 'Edit this Java method to be null-safe and return uppercase non-blank names using a stream. Return the complete edited method with imports:\nList<String> clean(List<String> names) { List<String> out = new ArrayList<>(); for (String n : names) { if (n != null && !n.isBlank()) out.add(n.toUpperCase()); } return out; }' },
      ],
    },
    general: {
      title: 'What’s on your mind?',
      desc: 'Chat with godcoder about everyday questions, writing, planning, or ideas — non-coding General mode. It only sees what you type here.',
      prompts: [
        { label: 'Plan a rainy weekend', prompt: 'Give me three fun indoor activities for a rainy weekend and a simple dinner idea.' },
        { label: 'Draft an email', prompt: 'Help me write a short, friendly email asking to reschedule a meeting to next week.' },
        { label: 'Make a checklist', prompt: 'Give me a short packing checklist for a weekend road trip.' },
      ],
    },
  };

  const state = {
    me: null,
    user: null,
    config: {},
    device: null,
    settings: null,
    csrfToken: '',
    installToken: '',
    fingerprint: '',
    authMode: 'login',
    chats: [],
    activeChat: null,
    messages: [],
    live: null,
    liveRenderTimer: null,
    streaming: false,
    stopRequested: false,
    abortController: null,
    editing: null,
    pendingWebSearch: true,
    pendingMode: null,
    chatError: null,
    lastSubmission: null,
    confirmResolver: null,
    memorySuggestions: [],
    memoriesCache: [],
    sessionExpiredHandled: false,
  };

  /* ================= Device identity helpers ================= */

  function bytesToBase64Url(bytes) {
    let binary = '';
    for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
    return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }

  function randomInstallToken() {
    const bytes = new Uint8Array(32);
    crypto.getRandomValues(bytes);
    return bytesToBase64Url(bytes);
  }

  function openDeviceDb() {
    return new Promise((resolve, reject) => {
      if (!('indexedDB' in window)) return reject(new Error('IndexedDB unavailable'));
      const req = indexedDB.open('godcoder-web-device', 1);
      req.onupgradeneeded = () => {
        if (!req.result.objectStoreNames.contains('kv')) req.result.createObjectStore('kv');
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error || new Error('IndexedDB open failed'));
    });
  }

  async function getOrCreateInstallToken() {
    try {
      const existing = sessionStorage.getItem('gcw_install_token');
      if (existing) return existing;
    } catch (_) {}
    try {
      const db = await openDeviceDb();
      const token = await new Promise((resolve, reject) => {
        let value = '';
        const tx = db.transaction('kv', 'readwrite');
        const store = tx.objectStore('kv');
        const getReq = store.get('install-token');
        getReq.onerror = () => reject(getReq.error);
        getReq.onsuccess = () => {
          if (typeof getReq.result === 'string' && /^[A-Za-z0-9_-]{43}$/.test(getReq.result)) {
            value = getReq.result;
          } else {
            value = randomInstallToken();
            store.put(value, 'install-token');
          }
        };
        tx.oncomplete = () => { try { db.close(); } catch (_) {} resolve(value); };
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error);
      });
      try { sessionStorage.setItem('gcw_install_token', token); } catch (_) {}
      return token;
    } catch (_) {
      const token = randomInstallToken();
      try { sessionStorage.setItem('gcw_install_token', token); } catch (_) {}
      return token;
    }
  }

  async function computeFingerprint() {
    try {
      const parts = [
        navigator.userAgent || '',
        navigator.platform || '',
        navigator.language || '',
        (navigator.languages || []).join(','),
        `${screen.width}x${screen.height}x${screen.colorDepth}`,
        String(navigator.hardwareConcurrency || 0),
        String(window.devicePixelRatio || 1),
        (Intl.DateTimeFormat().resolvedOptions().timeZone) || '',
      ];
      const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(parts.join('|')));
      return Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, '0')).join('');
    } catch (_) {
      return '';
    }
  }

  function buildHeaders(method, hasBody) {
    const headers = {};
    if (hasBody) headers['Content-Type'] = 'application/json';
    if (!['GET', 'HEAD'].includes(method) && state.csrfToken) headers['X-CSRF-Token'] = state.csrfToken;
    if (state.installToken) headers['X-Device-Install-Token'] = state.installToken;
    if (state.fingerprint) headers['X-Device-Fingerprint'] = state.fingerprint;
    return headers;
  }

  /* ================= API / streaming ================= */

  async function api(path, options = {}) {
    const method = (options.method || 'GET').toUpperCase();
    const hasBody = options.body !== undefined;
    let res;
    try {
      res = await fetch(path, {
        method,
        headers: buildHeaders(method, hasBody),
        credentials: 'same-origin',
        body: hasBody ? JSON.stringify(options.body) : undefined,
        signal: options.signal,
      });
    } catch (err) {
      if (err && err.name === 'AbortError') throw err;
      const e = new Error('Network error. Check that the server is running and try again.');
      e.notStarted = true;
      throw e;
    }
    const ct = res.headers.get('content-type') || '';
    let data = null;
    if (ct.includes('application/json')) {
      try { data = await res.json(); } catch (_) {}
    }
    if (!res.ok) {
      const err = new Error((data && data.error) || `Request failed (${res.status}).`);
      err.status = res.status;
      err.code = data && data.code;
      err.notStarted = true;
      if (res.status === 401 && !path.startsWith('/api/auth/') && state.user) handleSessionExpired();
      throw err;
    }
    if (data && typeof data.csrfToken === 'string' && data.csrfToken) state.csrfToken = data.csrfToken;
    return data;
  }

  async function postStream(path, body, signal, handlers, extraHeaders = {}) {
    let res;
    try {
      res = await fetch(path, {
        method: 'POST',
        headers: { ...buildHeaders('POST', true), ...extraHeaders },
        credentials: 'same-origin',
        body: JSON.stringify(body === undefined ? {} : body),
        signal,
      });
    } catch (err) {
      if (err && err.name === 'AbortError') throw err;
      const e = new Error('Network error. Check that the server is running and try again.');
      e.notStarted = true;
      throw e;
    }
    if (!res.ok) {
      let data = null;
      try { data = await res.json(); } catch (_) {}
      const err = new Error((data && data.error) || `Request failed (${res.status}).`);
      err.status = res.status;
      err.code = data && data.code;
      err.notStarted = true;
      if (res.status === 401 && state.user) handleSessionExpired();
      throw err;
    }
    if (!res.body) throw new Error('Streaming is not supported by this browser.');

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let failed = null;
    const processFrame = (frame) => {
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
      if (typeof handlers[event] === 'function') handlers[event](data);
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
          processFrame(frame);
        }
      }
      if (buffer.trim()) processFrame(buffer);
    } catch (err) {
      failed = err;
    }
    if (failed) throw failed;
  }

  function handleSessionExpired() {
    if (state.sessionExpiredHandled) return;
    state.sessionExpiredHandled = true;
    try { if (state.abortController) state.abortController.abort(); } catch (_) {}
    resetAppState();
    refreshMe().catch(() => {}).finally(() => {
      state.authMode = 'login';
      showAuth();
      showToast('Your session expired. Please log in again.', 'error');
      setTimeout(() => { state.sessionExpiredHandled = false; }, 1000);
    });
  }

  function applyMe(me) {
    state.me = me;
    state.user = me.user || null;
    state.config = me.config || {};
    state.device = me.device || null;
    if (me.settings) state.settings = me.settings;
    if (me.csrfToken) state.csrfToken = me.csrfToken;
    const modelName = $('#auth-model-name');
    if (modelName) modelName.textContent = state.config.model || 'godcoder';
    applyConfigToUi();
  }

  async function refreshMe() {
    const me = await api('/api/me', { method: 'GET' });
    applyMe(me);
    return me;
  }

  function applyConfigToUi() {
    const maxMsg = state.config.maxMessageChars;
    const maxMem = state.config.maxMemoryChars;
    const maxCustom = state.config.maxCustomInstructions;
    if (maxMsg) $('#composer-input').maxLength = maxMsg;
    if (maxMem) {
      $('#memory-add-input').maxLength = maxMem;
      $('#memory-save-input').maxLength = maxMem;
    }
    if (maxCustom) $('#setting-custom').maxLength = maxCustom;
    updateWebSearchToggle();
    updateModeUi();
  }

  function normalizeMode(mode) {
    return mode === 'general' ? 'general' : 'coding';
  }
  function defaultMode() {
    return normalizeMode((state.settings && state.settings.default_mode) || state.config.defaultMode || 'general');
  }
  function currentMode() {
    if (state.activeChat) return normalizeMode(state.activeChat.mode);
    return normalizeMode(state.pendingMode || defaultMode());
  }
  function updateModeUi() {
    const mode = currentMode();
    const select = $('#mode-select');
    if (select) {
      select.value = mode;
      select.disabled = state.streaming;
    }
    const ui = MODE_UI[mode] || MODE_UI.coding;
    const titleEl = $('#empty-title');
    if (titleEl) titleEl.textContent = ui.title;
    const descEl = $('#empty-desc');
    if (descEl) descEl.textContent = ui.desc;
    $$('.suggestion-chip').forEach((chip, i) => {
      const item = ui.prompts[i];
      if (!item) return;
      chip.textContent = item.label;
      chip.setAttribute('data-prompt', item.prompt);
    });
    updateWebSearchToggle();
  }

  /* ================= Toasts / modals / confirm ================= */

  function showToast(message, type) {
    const container = $('#toast-container');
    const el = document.createElement('div');
    el.className = `toast${type ? ' ' + type : ''}`;
    el.textContent = message;
    container.appendChild(el);
    setTimeout(() => {
      el.style.opacity = '0';
      el.style.transition = 'opacity .18s ease';
      setTimeout(() => el.remove(), 200);
    }, 3600);
  }

  function openModal(id) {
    const el = document.getElementById(id);
    if (el) el.classList.remove('hidden');
  }
  function closeModal(id) {
    const el = document.getElementById(id);
    if (el) el.classList.add('hidden');
  }
  function openConfirm({ title = 'Are you sure?', message = '', okText = 'Delete' }) {
    return new Promise((resolve) => {
      state.confirmResolver = resolve;
      $('#confirm-title').textContent = title;
      $('#confirm-message').textContent = message;
      $('#confirm-ok').textContent = okText;
      openModal('confirm-modal');
      $('#confirm-ok').focus();
    });
  }
  function resolveConfirm(ok) {
    closeModal('confirm-modal');
    const resolver = state.confirmResolver;
    state.confirmResolver = null;
    if (resolver) resolver(Boolean(ok));
  }

  /* ================= Clipboard / markdown ================= */

  function escapeHtml(text) {
    return String(text || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  async function copyText(text) {
    try {
      if (navigator.clipboard && window.isSecureContext) {
        await navigator.clipboard.writeText(text);
        return true;
      }
    } catch (_) {}
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', '');
      ta.className = 'clipboard-helper';
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand('copy');
      ta.remove();
      return ok;
    } catch (_) {
      return false;
    }
  }

  function parseMarkdown(md) {
    if (window.marked && typeof window.marked.parse === 'function') {
      try {
        return window.marked.parse(String(md || ''), { gfm: true, breaks: true, async: false });
      } catch (_) {}
    }
    return escapeHtml(md || '').replace(/\n/g, '<br>');
  }

  function sanitizeHtml(html) {
    if (window.DOMPurify && typeof window.DOMPurify.sanitize === 'function') {
      return window.DOMPurify.sanitize(html, {
        USE_PROFILES: { html: true },
        ALLOW_DATA_ATTR: false,
        FORBID_TAGS: ['style', 'form', 'input', 'button', 'textarea', 'select', 'option', 'iframe', 'object', 'embed', 'svg', 'math', 'video', 'audio', 'source', 'img', 'picture', 'link', 'meta', 'base'],
        FORBID_ATTR: ['style', 'srcset', 'formaction', 'ping', 'action', 'id', 'name'],
      });
    }
    return escapeHtml(html);
  }

  function renderMarkdownInto(el, md, { live = false, autoPreview = false, autoRun = false } = {}) {
    el.replaceChildren();
    const clean = sanitizeHtml(parseMarkdown(md));
    const template = document.createElement('template');
    template.innerHTML = clean;
    const frag = template.content;

    frag.querySelectorAll('a').forEach((a) => {
      const href = a.getAttribute('href') || '';
      if (/^(https?:\/\/|mailto:)/i.test(href)) {
        a.setAttribute('target', '_blank');
        a.setAttribute('rel', 'noopener noreferrer nofollow');
      } else {
        a.removeAttribute('href');
      }
    });

    Array.from(frag.querySelectorAll('pre')).forEach((pre) => {
      const code = pre.querySelector('code');
      const rawText = (code ? code.textContent : pre.textContent) || '';
      let label = 'text';
      let highlighted = '';
      const langClass = code ? Array.from(code.classList).find((c) => c.startsWith('language-')) : null;
      const lang = langClass ? langClass.slice('language-'.length).toLowerCase() : '';
      if (!live && window.hljs) {
        try {
          if (lang && typeof window.hljs.getLanguage === 'function' && window.hljs.getLanguage(lang)) {
            highlighted = window.hljs.highlight(rawText, { language: lang }).value;
            label = lang;
          } else {
            const auto = window.hljs.highlightAuto(rawText);
            highlighted = auto.value;
            label = auto.language || 'text';
          }
        } catch (_) {
          highlighted = escapeHtml(rawText);
        }
      } else {
        if (live && lang) label = lang;
        highlighted = escapeHtml(rawText);
      }
      const wrapper = document.createElement('div');
      wrapper.className = 'code-block';
      const bar = document.createElement('div');
      bar.className = 'code-block-bar';
      const langEl = document.createElement('span');
      langEl.className = 'code-lang';
      langEl.textContent = label;
      const copyBtn = document.createElement('button');
      copyBtn.type = 'button';
      copyBtn.className = 'code-copy';
      copyBtn.textContent = 'Copy';
      copyBtn.addEventListener('click', async () => {
        const ok = await copyText(rawText);
        copyBtn.textContent = ok ? 'Copied' : 'Copy failed';
        setTimeout(() => { copyBtn.textContent = 'Copy'; }, 1300);
      });
      bar.append(langEl, copyBtn);
      if (label === 'html' || label === 'htm') {
        const previewBtn = document.createElement('button');
        previewBtn.type = 'button';
        previewBtn.className = 'code-copy code-action';
        previewBtn.textContent = 'Preview';
        previewBtn.addEventListener('click', () => openHtmlPreview(rawText));
        bar.append(previewBtn);
      } else if (label === 'js' || label === 'javascript') {
        const runBtn = document.createElement('button');
        runBtn.type = 'button';
        runBtn.className = 'code-copy code-action';
        runBtn.textContent = 'Run';
        runBtn.addEventListener('click', () => openSandboxRun(rawText));
        bar.append(runBtn);
      }
      const newPre = document.createElement('pre');
      const newCode = document.createElement('code');
      const safeLabel = /^[a-z0-9_+-]+$/i.test(label) ? label : 'text';
      newCode.className = `hljs language-${safeLabel}`;
      newCode.innerHTML = sanitizeHtml(highlighted);
      newPre.appendChild(newCode);
      wrapper.append(bar, newPre);
      if (!live && autoPreview && (label === 'html' || label === 'htm')) {
        const pv = document.createElement('div');
        pv.className = 'auto-preview';
        const frame = document.createElement('iframe');
        frame.className = 'auto-preview-frame';
        frame.setAttribute('sandbox', 'allow-scripts');
        frame.title = 'Auto sandboxed preview (no cookies, storage, or page access)';
        frame.srcdoc = buildPreviewDoc(rawText, false);
        pv.appendChild(frame);
        wrapper.appendChild(pv);
      }
      if (!live && autoRun && (label === 'js' || label === 'javascript')) {
        mountAutoRun(wrapper, rawText);
      }
      pre.replaceWith(wrapper);
    });

    el.appendChild(frag);
  }

  /* ================= Sandbox & HTML preview ================= */

  function openSandboxRun(code) {
    const input = $('#sandbox-input');
    if (typeof code === 'string' && code.trim()) input.value = code;
    const errEl = $('#sandbox-error');
    errEl.classList.add('hidden');
    errEl.textContent = '';
    openModal('sandbox-modal');
    input.focus();
  }

  async function runSandboxCode() {
    const code = $('#sandbox-input').value;
    const errEl = $('#sandbox-error');
    const outEl = $('#sandbox-output');
    const statusEl = $('#sandbox-status');
    const runBtn = $('#sandbox-run-btn');
    errEl.classList.add('hidden');
    if (!code.trim()) {
      errEl.textContent = 'Write some code first.';
      errEl.classList.remove('hidden');
      return;
    }
    runBtn.disabled = true;
    statusEl.textContent = 'Running…';
    outEl.classList.add('hidden');
    try {
      const r = await api('/api/sandbox/run', { method: 'POST', body: { code } });
      const parts = [];
      if (r.stdout) parts.push(r.stdout);
      if (r.stderr) parts.push((parts.length ? '\n--- stderr ---\n' : '') + r.stderr);
      outEl.textContent = parts.length ? parts.join('') : '(no output)';
      outEl.classList.remove('hidden');
      const caps = r.limits ? ` · ${r.limits.memoryMax} / ${r.limits.cpuQuota}` : '';
      statusEl.textContent = `${r.ok ? 'exit 0' : 'exit ' + (r.exitCode === null || r.exitCode === undefined ? '?' : r.exitCode)} · ${(r.durationMs / 1000).toFixed(1)}s${r.timedOut ? ' · timed out' : ''}${r.cgroup ? ' · cgroup' + caps : ''}`;
    } catch (err) {
      errEl.textContent = err.message;
      errEl.classList.remove('hidden');
      statusEl.textContent = '';
    } finally {
      runBtn.disabled = false;
    }
  }

  // Auto-run cache: code -> {status:'running'|'done'|'error', result?, message?}.
  // Dedupes by code so re-renders never re-fire the sandbox.
  const autoRunCache = new Map();

  function mountAutoRun(wrapper, code) {
    if (code.length > 8192) return; // too big to auto-run; the Run button stays
    let entry = autoRunCache.get(code);
    if (!entry) {
      entry = { status: 'running' };
      autoRunCache.set(code, entry);
      api('/api/sandbox/run', { method: 'POST', body: { code } })
        .then((r) => {
          entry.status = 'done';
          entry.result = r;
          if (!state.streaming) renderMessages();
        })
        .catch((err) => {
          entry.status = 'error';
          entry.message = err.message;
          if (!state.streaming) renderMessages();
        });
    }
    renderAutoRunInto(wrapper, entry);
  }

  function renderAutoRunInto(wrapper, entry) {
    let panel = wrapper.querySelector('.auto-run-result');
    if (!panel) {
      panel = document.createElement('div');
      panel.className = 'auto-run-result';
      wrapper.appendChild(panel);
    }
    panel.textContent = '';
    if (entry.status === 'running') {
      panel.textContent = 'Running in sandbox (2 GB RAM · 0.5 CPU · 25 s limit)…';
      panel.classList.add('running');
      return;
    }
    panel.classList.remove('running');
    if (entry.status === 'error') {
      panel.textContent = 'Auto-run failed: ' + (entry.message || 'unknown error') + ' — use Run to try again.';
      panel.classList.add('errored');
      return;
    }
    panel.classList.remove('errored');
    const r = entry.result || {};
    const head = document.createElement('div');
    head.className = 'auto-run-head';
    head.textContent = `${r.ok ? '✓ exit 0' : '✗ exit ' + (r.exitCode === null || r.exitCode === undefined ? '?' : r.exitCode)} · ${((r.durationMs || 0) / 1000).toFixed(1)}s · sandbox${r.timedOut ? ' · timed out' : ''}`;
    const pre = document.createElement('pre');
    const parts = [];
    if (r.stdout) parts.push(r.stdout);
    if (r.stderr) parts.push((parts.length ? '\n--- stderr ---\n' : '') + r.stderr);
    pre.textContent = parts.length ? parts.join('') : '(no output)';
    panel.append(head, pre);
  }

  function buildPreviewDoc(html, withBridge = true) {
    const bridge = !withBridge ? '' : '<script>(function(){' +
      'var send=function(level,args){try{parent.postMessage({__godcoderPreview:true,level:level,text:Array.prototype.map.call(args,function(a){try{return typeof a==="string"?a:JSON.stringify(a)}catch(e){return String(a)}}).join(" ")}},"*")}catch(e){}};' +
      '["log","info","warn","error","debug"].forEach(function(k){var o=console[k].bind(console);console[k]=function(){send(k,arguments);o.apply(null,arguments)}});' +
      'window.addEventListener("error",function(e){send("error",[e.message])});' +
      'window.addEventListener("unhandledrejection",function(e){send("error",["Unhandled rejection: "+e.reason])});' +
      '})();<\/script>';
    const csp = '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; script-src \'unsafe-inline\'; style-src \'unsafe-inline\'; img-src data:;">';
    const src = String(html);
    if (/<html[\s>]/i.test(src)) {
      return src.replace(/<head([^>]*)>/i, '<head$1>' + csp + bridge);
    }
    return '<!DOCTYPE html><html><head><meta charset="utf-8">' + csp + bridge + '</head><body>' + src + '</body></html>';
  }

  function openHtmlPreview(html) {
    const frame = $('#preview-frame');
    const consoleEl = $('#preview-console');
    consoleEl.textContent = '';
    frame.srcdoc = buildPreviewDoc(html);
    openModal('preview-modal');
  }

  window.addEventListener('message', (e) => {
    const frame = $('#preview-frame');
    if (!frame || e.source !== frame.contentWindow) return;
    const d = e.data;
    if (!d || d.__godcoderPreview !== true) return;
    const consoleEl = $('#preview-console');
    const line = document.createElement('span');
    if (d.level === 'error') line.className = 'pv-err';
    else if (d.level === 'warn') line.className = 'pv-warn';
    line.textContent = '[' + d.level + '] ' + d.text + '\n';
    consoleEl.appendChild(line);
    consoleEl.scrollTop = consoleEl.scrollHeight;
  });

  /* ================= Auth UI ================= */

  function showAuthError(message) {
    const el = $('#auth-error');
    if (!message) { el.classList.add('hidden'); el.textContent = ''; return; }
    el.textContent = message;
    el.classList.remove('hidden');
  }

  function renderDeviceDisclosure() {
    const el = $('#device-disclosure');
    if (!el) return;
    const device = state.device || (state.me && state.me.device);
    if (!device) {
      el.textContent = 'Checking device identity…';
      el.className = 'device-disclosure';
      return;
    }
    el.textContent = device.disclosure || '';
    el.className = `device-disclosure ${device.weaker ? 'weak' : 'strong'}`;
  }

  function switchAuthMode(mode) {
    state.authMode = mode === 'signup' ? 'signup' : 'login';
    const isSignup = state.authMode === 'signup';
    const loginTab = $('#auth-tab-login');
    const signupTab = $('#auth-tab-signup');
    loginTab.classList.toggle('active', !isSignup);
    signupTab.classList.toggle('active', isSignup);
    loginTab.setAttribute('aria-selected', String(!isSignup));
    signupTab.setAttribute('aria-selected', String(isSignup));
    $('#auth-confirm-wrap').classList.toggle('hidden', !isSignup);
    $('#auth-password').setAttribute('autocomplete', isSignup ? 'new-password' : 'current-password');
    $('#auth-password').placeholder = isSignup ? 'At least 10 characters' : 'Your password';
    $('#auth-submit').textContent = isSignup ? 'Create account' : 'Log in';
    $('#signup-notice').classList.toggle('hidden', !isSignup);
    if (isSignup) renderDeviceDisclosure();
    showAuthError('');
  }

  function showAuth() {
    $('#main-screen').classList.add('hidden');
    $('#auth-screen').classList.remove('hidden');
    state.authMode = 'login';
    switchAuthMode('login');
    renderDeviceDisclosure();
  }

  async function handleAuthSubmit(event) {
    event.preventDefault();
    const mode = state.authMode;
    const username = $('#auth-username').value.trim();
    const password = $('#auth-password').value;
    const confirm = $('#auth-confirm').value;
    showAuthError('');
    if (!username) return showAuthError('Enter a username.');
    if (!password) return showAuthError('Enter a password.');
    if (mode === 'signup') {
      if (password.length < 10) return showAuthError('Password must be at least 10 characters long.');
      if (password !== confirm) return showAuthError('Passwords do not match.');
    }
    const btn = $('#auth-submit');
    btn.disabled = true;
    btn.textContent = mode === 'signup' ? 'Creating account…' : 'Logging in…';
    try {
      const data = await api(mode === 'signup' ? '/api/auth/signup' : '/api/auth/login', {
        method: 'POST',
        body: { username, password },
      });
      state.user = data.user;
      state.settings = data.settings;
      if (data.device) state.device = data.device;
      if (data.csrfToken) state.csrfToken = data.csrfToken;
      $('#auth-password').value = '';
      $('#auth-confirm').value = '';
      await enterApp();
      showToast(mode === 'signup' ? `Welcome, ${state.user.username}!` : `Welcome back, ${state.user.username}!`, 'success');
    } catch (err) {
      showAuthError(err && err.message ? err.message : 'Could not complete that request.');
    } finally {
      btn.disabled = false;
      btn.textContent = state.authMode === 'signup' ? 'Create account' : 'Log in';
    }
  }

  /* ================= App enter / reset / logout ================= */

  function updateAccountUi() {
    const username = state.user ? state.user.username : '';
    $('#account-name').textContent = username;
    $('#account-avatar').textContent = username ? username.slice(0, 1) : '?';
  }

  async function enterApp() {
    $('#auth-screen').classList.add('hidden');
    $('#main-screen').classList.remove('hidden');
    $('#main-screen').classList.remove('mobile-sidebar-open');
    $('#main-screen').classList.remove('sidebar-collapsed');
    $('#sidebar-backdrop').classList.add('hidden');
    $('#auth-password').value = '';
    $('#auth-confirm').value = '';
    updateAccountUi();
    if (!state.settings) {
      try { const data = await api('/api/settings'); state.settings = data.settings; } catch (_) {}
    }
    await loadChats();
    if (state.chats.length) await openChat(state.chats[0].id);
    else startNewChat({ skipGuard: true });
  }

  function resetAppState() {
    if (state.liveRenderTimer) { clearTimeout(state.liveRenderTimer); state.liveRenderTimer = null; }
    if (state.abortController) { try { state.abortController.abort(); } catch (_) {} }
    state.user = null;
    state.chats = [];
    state.activeChat = null;
    state.messages = [];
    state.live = null;
    state.streaming = false;
    state.stopRequested = false;
    state.abortController = null;
    state.editing = null;
    state.chatError = null;
    state.lastSubmission = null;
    state.pendingWebSearch = true;
    state.pendingMode = null;
    state.memorySuggestions = [];
    state.memoriesCache = [];
    state.settings = null;
    ['settings-modal', 'memories-modal', 'memory-save-modal', 'confirm-modal'].forEach(closeModal);
    closeAccountMenu();
    $('#messages').replaceChildren();
    $('#chat-list').replaceChildren();
    $('#chat-search').value = '';
    $('#composer-input').value = '';
    resizeComposer();
    hideEditBanner();
  }

  async function logout() {
    closeAccountMenu();
    if (state.streaming) {
      showToast('Stop or wait for the current reply before logging out.', 'info');
      return;
    }
    try {
      const data = await api('/api/auth/logout', { method: 'POST', body: {} });
      if (data && data.csrfToken) state.csrfToken = data.csrfToken;
    } catch (_) {}
    resetAppState();
    try { await refreshMe(); } catch (_) {}
    state.authMode = 'login';
    showAuth();
  }

  /* ================= Sidebar / chats ================= */

  function isMobile() { return window.innerWidth <= 820; }
  function openSidebar() {
    const ms = $('#main-screen');
    if (isMobile()) {
      ms.classList.remove('sidebar-collapsed');
      ms.classList.add('mobile-sidebar-open');
      $('#sidebar-backdrop').classList.remove('hidden');
    } else {
      ms.classList.remove('sidebar-collapsed');
    }
  }
  function closeMobileSidebar() {
    $('#main-screen').classList.remove('mobile-sidebar-open');
    $('#sidebar-backdrop').classList.add('hidden');
  }
  function closeSidebar() {
    if (isMobile()) closeMobileSidebar();
    else $('#main-screen').classList.add('sidebar-collapsed');
  }

  function dateBucket(ts) {
    const now = new Date();
    const today = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    const t = Number(ts) || Date.now();
    if (t >= today) return 'Today';
    if (t >= today - 86400000) return 'Yesterday';
    if (t >= today - 7 * 86400000) return 'Previous 7 days';
    return 'Older';
  }

  function renderChatList() {
    const container = $('#chat-list');
    container.replaceChildren();
    const query = $('#chat-search').value.trim();
    if (!state.chats.length) {
      const empty = document.createElement('div');
      empty.className = 'chat-list-empty';
      empty.textContent = query ? `No chats match “${query}”.` : 'No chats yet. Start a new conversation.';
      container.appendChild(empty);
      return;
    }
    const order = ['Today', 'Yesterday', 'Previous 7 days', 'Older'];
    const groups = new Map(order.map((g) => [g, []]));
    for (const chat of state.chats) groups.get(dateBucket(chat.updated_at)).push(chat);
    for (const label of order) {
      const chats = groups.get(label);
      if (!chats.length) continue;
      const group = document.createElement('div');
      group.className = 'chat-group';
      const heading = document.createElement('div');
      heading.className = 'chat-group-label';
      heading.textContent = label;
      group.appendChild(heading);
      for (const chat of chats) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = `chat-item${state.activeChat && state.activeChat.id === chat.id ? ' active' : ''}`;
        btn.textContent = chat.title || 'New chat';
        btn.title = chat.title || 'New chat';
        btn.addEventListener('click', () => openChat(chat.id));
        group.appendChild(btn);
      }
      container.appendChild(group);
    }
  }

  async function loadChats() {
    const query = $('#chat-search').value.trim();
    try {
      const data = await api('/api/chats' + (query ? `?q=${encodeURIComponent(query)}` : ''));
      state.chats = data.chats || [];
      renderChatList();
    } catch (err) {
      if (err.status !== 401) showToast(err.message || 'Could not load chats.', 'error');
    }
  }

  function startNewChat(options = {}) {
    if (state.streaming && !options.skipGuard) {
      showToast('Stop or wait for the current reply before starting a new chat.', 'info');
      return;
    }
    state.activeChat = null;
    state.messages = [];
    state.live = null;
    state.editing = null;
    state.chatError = null;
    state.pendingWebSearch = true;
    hideEditBanner();
    clearComposer();
    updateChatHeader();
    renderMessages();
    renderChatList();
    closeMobileSidebar();
    $('#composer-input').focus();
  }

  async function openChat(id, options = {}) {
    if (state.streaming && !options.force) {
      if (!state.activeChat || state.activeChat.id !== id) {
        showToast('Stop or wait for the current reply before switching chats.', 'info');
        return;
      }
      return;
    }
    try {
      const data = await api(`/api/chats/${id}`);
      state.activeChat = data.chat;
      state.messages = data.messages || [];
      state.pendingWebSearch = Boolean(data.chat.web_search);
      state.pendingMode = normalizeMode(data.chat.mode);
      state.live = null;
      state.editing = null;
      state.chatError = null;
      hideEditBanner();
      clearComposer();
      updateChatHeader();
      renderMessages();
      renderChatList();
      closeMobileSidebar();
      scrollToBottom(true);
      if (isMobile()) closeMobileSidebar();
    } catch (err) {
      if (err.status === 401) return;
      if (err.status === 404) {
        showToast('That chat no longer exists.', 'error');
        await loadChats();
        if (state.chats.length) await openChat(state.chats[0].id, { force: true });
        else startNewChat({ skipGuard: true });
        return;
      }
      showToast(err.message || 'Could not open chat.', 'error');
    }
  }

  async function reloadActiveChat() {
    if (!state.activeChat) return;
    const id = state.activeChat.id;
    try {
      const data = await api(`/api/chats/${id}`);
      if (!state.activeChat || state.activeChat.id !== id) return;
      state.activeChat = data.chat;
      state.messages = data.messages || [];
      state.pendingWebSearch = Boolean(data.chat.web_search);
      state.pendingMode = normalizeMode(data.chat.mode);
      updateChatHeader();
      renderMessages();
      await loadChats();
    } catch (err) {
      if (err.status !== 401 && err.status !== 404) showToast(err.message || 'Could not refresh chat.', 'error');
    }
  }

  function updateChatHeader() {
    const title = state.activeChat ? state.activeChat.title : 'New chat';
    const titleEl = $('#chat-title');
    titleEl.textContent = title;
    if ($('#chat-title-input').classList.contains('hidden')) titleEl.classList.remove('hidden');
    const hasChat = Boolean(state.activeChat);
    const disabled = !hasChat || state.streaming;
    $('#rename-chat-btn').disabled = disabled;
    $('#export-chat-btn').disabled = disabled;
    $('#delete-chat-btn').disabled = disabled;
    updateWebSearchToggle();
    updateComposerState();
  }

  async function changeMode(rawMode) {
    const mode = normalizeMode(rawMode);
    const select = $('#mode-select');
    if (state.streaming) {
      updateModeUi();
      return;
    }
    if (!state.activeChat) {
      state.pendingMode = mode;
      updateModeUi();
      showToast(mode === 'general' ? 'New chats will use General (non-coding) mode.' : 'New chats will use Coding mode.', 'info');
      return;
    }
    if (normalizeMode(state.activeChat.mode) === mode) {
      updateModeUi();
      return;
    }
    if (select) select.disabled = true;
    try {
      const data = await api(`/api/chats/${state.activeChat.id}`, { method: 'PATCH', body: { mode } });
      state.activeChat = { ...state.activeChat, ...data.chat };
      state.pendingMode = normalizeMode(data.chat.mode);
      const idx = state.chats.findIndex((c) => c.id === data.chat.id);
      if (idx >= 0) state.chats[idx] = { ...state.chats[idx], ...data.chat };
      updateChatHeader();
      updateModeUi();
      renderChatList();
      showToast(mode === 'general' ? 'Switched to General (non-coding) mode.' : 'Switched to Coding mode.', 'info');
    } catch (err) {
      if (err.status !== 401) showToast(err.message || 'Could not change mode.', 'error');
      updateModeUi();
    } finally {
      if (select) select.disabled = state.streaming;
    }
  }

  function updateWebSearchToggle() {
    const btn = $('#web-search-toggle');
    if (!btn) return;
    const available = Boolean(state.config.webSearchAvailable);
    const autoGeneral = currentMode() === 'general';
    const active = autoGeneral || (state.activeChat ? Boolean(state.activeChat.web_search) : Boolean(state.pendingWebSearch));
    btn.disabled = autoGeneral || !available || state.streaming;
    btn.classList.toggle('auto-always', autoGeneral);
    btn.setAttribute('aria-checked', active ? 'true' : 'false');
    const label = btn.querySelector('span');
    if (label) label.textContent = autoGeneral ? 'Auto search' : 'Search the web';
    if (autoGeneral) {
      btn.title = available
        ? 'Automatic live web search for questions and current topics in General mode; plain statements skip search'
        : 'Automatic live web search is unavailable (TAVILY_API_KEY is not set)';
    } else if (!available) btn.title = 'Web search is not configured on the server (TAVILY_API_KEY is not set).';
    else if (state.streaming) btn.title = 'Web search can be changed after the current reply.';
    else btn.title = active ? 'Web search is ON for this chat' : 'Search the web for this chat';
  }

  async function toggleWebSearch() {
    if (currentMode() === 'general') return;
    if (!state.config.webSearchAvailable) {
      showToast('Web search is not configured on the server.', 'info');
      return;
    }
    if (state.streaming) return;
    if (state.activeChat) {
      const next = !state.activeChat.web_search;
      try {
        const data = await api(`/api/chats/${state.activeChat.id}`, { method: 'PATCH', body: { web_search: next } });
        state.activeChat = { ...state.activeChat, ...data.chat };
        state.pendingWebSearch = Boolean(data.chat.web_search);
        const idx = state.chats.findIndex((c) => c.id === data.chat.id);
        if (idx >= 0) state.chats[idx] = { ...state.chats[idx], ...data.chat };
        updateWebSearchToggle();
        renderChatList();
        showToast(next ? 'Web search enabled for this chat.' : 'Web search disabled for this chat.', 'info');
      } catch (err) {
        if (err.status !== 401) showToast(err.message || 'Could not change web search.', 'error');
      }
    } else {
      state.pendingWebSearch = !state.pendingWebSearch;
      updateWebSearchToggle();
    }
  }

  function beginRename() {
    if (!state.activeChat || state.streaming) return;
    const input = $('#chat-title-input');
    $('#chat-title').classList.add('hidden');
    input.value = state.activeChat.title;
    input.classList.remove('hidden');
    input.focus();
    input.select();
  }
  async function commitRename() {
    const input = $('#chat-title-input');
    if (input.classList.contains('hidden')) return;
    const value = input.value.trim();
    input.classList.add('hidden');
    $('#chat-title').classList.remove('hidden');
    if (!state.activeChat) return;
    if (!value || value === state.activeChat.title) return;
    try {
      const data = await api(`/api/chats/${state.activeChat.id}`, { method: 'PATCH', body: { title: value } });
      state.activeChat = { ...state.activeChat, ...data.chat };
      updateChatHeader();
      await loadChats();
      showToast('Chat renamed.', 'success');
    } catch (err) {
      if (err.status !== 401) showToast(err.message || 'Could not rename chat.', 'error');
    }
  }
  function cancelRename() {
    $('#chat-title-input').classList.add('hidden');
    $('#chat-title').classList.remove('hidden');
  }

  function exportActiveChat() {
    if (!state.activeChat || state.streaming) return;
    const a = document.createElement('a');
    a.href = `/api/chats/${state.activeChat.id}/export`;
    a.download = '';
    document.body.appendChild(a);
    a.click();
    a.remove();
  }

  async function deleteActiveChat() {
    if (!state.activeChat || state.streaming) return;
    const chat = state.activeChat;
    const ok = await openConfirm({
      title: 'Delete chat?',
      message: `“${chat.title || 'New chat'}” and all of its messages will be permanently deleted.`,
      okText: 'Delete chat',
    });
    if (!ok) return;
    try {
      await api(`/api/chats/${chat.id}`, { method: 'DELETE' });
      showToast('Chat deleted.', 'success');
      state.activeChat = null;
      state.messages = [];
      await loadChats();
      if (state.chats.length) await openChat(state.chats[0].id, { force: true });
      else startNewChat({ skipGuard: true });
    } catch (err) {
      if (err.status !== 401) showToast(err.message || 'Could not delete chat.', 'error');
    }
  }

  /* ================= Account menu ================= */

  function toggleAccountMenu() {
    const menu = $('#account-menu');
    const willOpen = menu.classList.contains('hidden');
    menu.classList.toggle('hidden', !willOpen);
    $('#account-btn').setAttribute('aria-expanded', String(willOpen));
  }
  function closeAccountMenu() {
    const menu = $('#account-menu');
    if (!menu) return;
    menu.classList.add('hidden');
    const btn = $('#account-btn');
    if (btn) btn.setAttribute('aria-expanded', 'false');
  }

  /* ================= Message rendering ================= */

  function scrollToBottom(force) {
    const sc = $('#chat-scroll');
    if (!sc) return;
    if (force || sc.scrollHeight - sc.scrollTop - sc.clientHeight < 160) sc.scrollTop = sc.scrollHeight;
  }
  function isNearBottom() {
    const sc = $('#chat-scroll');
    if (!sc) return true;
    return sc.scrollHeight - sc.scrollTop - sc.clientHeight < 160;
  }

  function createMessageShell(role) {
    const article = document.createElement('article');
    article.className = `message message-${role}`;
    const avatar = document.createElement('div');
    avatar.className = 'message-avatar';
    avatar.setAttribute('aria-hidden', 'true');
    if (role === 'assistant') {
      avatar.innerHTML = ASSISTANT_ICON;
    } else {
      const name = state.user && state.user.username ? state.user.username : '?';
      avatar.textContent = name.slice(0, 1);
    }
    const main = document.createElement('div');
    main.className = 'message-main';
    article.append(avatar, main);
    return { article, main };
  }

  function startEditingMessage(msg) {
    if (state.streaming) return;
    state.editing = msg.id;
    const input = $('#composer-input');
    input.value = msg.content;
    resizeComposer();
    $('#edit-banner').classList.remove('hidden');
    input.focus();
    try { input.setSelectionRange(input.value.length, input.value.length); } catch (_) {}
  }
  function hideEditBanner() {
    const banner = $('#edit-banner');
    if (banner) banner.classList.add('hidden');
  }
  function cancelEdit() {
    state.editing = null;
    hideEditBanner();
    clearComposer();
    $('#composer-input').focus();
  }

  function openSaveMemoryModal(msg) {
    const maxLen = state.config.maxMemoryChars || 280;
    let text = String(msg.content || '').replace(/\s+/g, ' ').trim();
    if (text.length > maxLen) text = text.slice(0, maxLen - 1).trimEnd() + '…';
    $('#memory-save-input').value = text;
    $('#memory-save-error').classList.add('hidden');
    $('#memory-save-error').textContent = '';
    $('#memory-save-btn').disabled = false;
    openModal('memory-save-modal');
    $('#memory-save-input').focus();
  }

  async function saveMemoryFromModal() {
    const input = $('#memory-save-input');
    const errorEl = $('#memory-save-error');
    const btn = $('#memory-save-btn');
    errorEl.classList.add('hidden');
    const content = input.value.trim();
    if (!content) {
      errorEl.textContent = 'Enter a fact to save.';
      errorEl.classList.remove('hidden');
      return;
    }
    btn.disabled = true;
    try {
      await api('/api/memories', { method: 'POST', body: { content } });
      closeModal('memory-save-modal');
      showToast('Saved to memory.', 'success');
      if (!$('#memories-modal').classList.contains('hidden')) await loadMemoriesList();
    } catch (err) {
      if (err.status !== 401) {
        errorEl.textContent = err.message || 'Could not save memory.';
        errorEl.classList.remove('hidden');
      }
    } finally {
      btn.disabled = false;
    }
  }

  function createMessageEl(msg, index) {
    const { article, main } = createMessageShell(msg.role);
    if (msg.id != null) article.dataset.id = String(msg.id);

    if (msg.role === 'assistant') {
      const meta = document.createElement('div');
      meta.className = 'message-meta';
      const author = document.createElement('span');
      author.className = 'message-author';
      author.textContent = 'godcoder';
      meta.appendChild(author);
      if (msg.stopped) {
        const badge = document.createElement('span');
        badge.className = 'stopped-badge';
        badge.textContent = 'Stopped early';
        meta.appendChild(badge);
      }
      main.appendChild(meta);
    }

    const content = document.createElement('div');
    content.className = 'message-content markdown-body';
    const isAssistant = msg.role === 'assistant';
    renderMarkdownInto(content, msg.content || '', {
      autoPreview: isAssistant,
      autoRun: isAssistant && index === state.messages.length - 1 && !state.streaming,
    });
    main.appendChild(content);

    const actions = document.createElement('div');
    actions.className = 'message-actions';

    const copyBtn = document.createElement('button');
    copyBtn.type = 'button';
    copyBtn.className = 'msg-action';
    copyBtn.textContent = 'Copy';
    copyBtn.addEventListener('click', async () => {
      const ok = await copyText(msg.content || '');
      copyBtn.textContent = ok ? 'Copied' : 'Copy failed';
      setTimeout(() => { copyBtn.textContent = 'Copy'; }, 1300);
    });
    actions.appendChild(copyBtn);

    const memBtn = document.createElement('button');
    memBtn.type = 'button';
    memBtn.className = 'msg-action';
    memBtn.textContent = 'Save to memory';
    memBtn.addEventListener('click', () => openSaveMemoryModal(msg));
    actions.appendChild(memBtn);

    const lastUserIndex = (() => {
      for (let i = state.messages.length - 1; i >= 0; i--) if (state.messages[i].role === 'user') return i;
      return -1;
    })();

    if (!state.streaming && msg.role === 'user' && index === lastUserIndex) {
      const editBtn = document.createElement('button');
      editBtn.type = 'button';
      editBtn.className = 'msg-action';
      editBtn.textContent = 'Edit';
      editBtn.addEventListener('click', () => startEditingMessage(msg));
      actions.appendChild(editBtn);
    }

    if (!state.streaming && msg.role === 'assistant' && index === state.messages.length - 1) {
      const regenBtn = document.createElement('button');
      regenBtn.type = 'button';
      regenBtn.className = 'msg-action';
      regenBtn.textContent = 'Regenerate';
      regenBtn.addEventListener('click', () => runGeneration('regenerate'));
      actions.appendChild(regenBtn);
    }

    main.appendChild(actions);
    return article;
  }

  function createLiveEl() {
    const { article, main } = createMessageShell('assistant');
    article.classList.add('live');
    const meta = document.createElement('div');
    meta.className = 'message-meta';
    const author = document.createElement('span');
    author.className = 'message-author';
    author.textContent = 'godcoder';
    meta.appendChild(author);
    main.appendChild(meta);

    if (state.live && state.live.content) {
      const content = document.createElement('div');
      content.className = 'message-content markdown-body live-content';
      renderMarkdownInto(content, state.live.content, { live: true });
      main.appendChild(content);
    } else {
      const status = document.createElement('div');
      status.className = 'live-status';
      const text = document.createElement('span');
      text.className = 'live-text';
      text.textContent = (state.live && state.live.status) || 'Working…';
      const dots = document.createElement('span');
      dots.className = 'dots';
      dots.setAttribute('aria-hidden', 'true');
      dots.innerHTML = '<i></i><i></i><i></i>';
      status.append(text, dots);
      main.appendChild(status);
    }
    return article;
  }

  function createErrorNotice() {
    const notice = document.createElement('div');
    notice.className = 'chat-error';
    notice.setAttribute('role', 'alert');
    const text = document.createElement('span');
    text.textContent = state.chatError.message || 'Something went wrong.';
    notice.appendChild(text);
    if (state.activeChat) {
      const retry = document.createElement('button');
      retry.type = 'button';
      retry.textContent = 'Try again';
      retry.addEventListener('click', () => {
        state.chatError = null;
        runGeneration('regenerate');
      });
      notice.appendChild(retry);
    }
    return notice;
  }

  function renderMessages() {
    const container = $('#messages');
    const showEmpty = state.messages.length === 0 && !state.live;
    $('#empty-state').classList.toggle('hidden', !showEmpty);
    container.replaceChildren();
    state.messages.forEach((msg, idx) => container.appendChild(createMessageEl(msg, idx)));
    if (state.live) container.appendChild(createLiveEl());
    if (state.chatError) container.appendChild(createErrorNotice());
  }

  function renderLiveOnly() {
    if (!state.live) return;
    const article = document.querySelector('#messages .message.live');
    if (!article) { renderMessages(); return; }
    const main = article.querySelector('.message-main');
    if (!main) { renderMessages(); return; }
    const stick = isNearBottom();
    const contentEl = main.querySelector('.live-content');
    if (state.live.content) {
      const statusEl = main.querySelector('.live-status');
      if (statusEl) statusEl.remove();
      let el = contentEl;
      if (!el) {
        el = document.createElement('div');
        el.className = 'message-content markdown-body live-content';
        main.appendChild(el);
      }
      renderMarkdownInto(el, state.live.content, { live: true });
    } else if (contentEl) {
      const status = document.createElement('div');
      status.className = 'live-status';
      const text = document.createElement('span');
      text.className = 'live-text';
      text.textContent = state.live.status || 'Working…';
      const dots = document.createElement('span');
      dots.className = 'dots';
      dots.setAttribute('aria-hidden', 'true');
      dots.innerHTML = '<i></i><i></i><i></i>';
      status.append(text, dots);
      main.appendChild(status);
    }
    if (stick) scrollToBottom(true);
  }

  function scheduleLiveRender(immediate = false) {
    if (state.liveRenderTimer) return;
    state.liveRenderTimer = setTimeout(() => {
      state.liveRenderTimer = null;
      renderLiveOnly();
    }, immediate ? 0 : 70);
  }

  /* ================= Composer / generation ================= */

  function resizeComposer() {
    const el = $('#composer-input');
    if (!el) return;
    el.style.height = 'auto';
    const max = 220;
    const h = Math.min(el.scrollHeight, max);
    el.style.height = `${Math.max(24, h)}px`;
    el.style.overflowY = el.scrollHeight > max ? 'auto' : 'hidden';
  }
  let pendingImage = null;

  async function handleImageUpload(event) {
    const file = event.target.files && event.target.files[0];
    if (!file) return;
    if (!['image/png', 'image/jpeg', 'image/webp'].includes(file.type)) {
      showToast('Only PNG, JPEG, and WebP images are accepted.', 'error');
      event.target.value = '';
      return;
    }
    if (file.size > 12 * 1024 * 1024) {
      showToast('Image exceeds the 12 MB limit.', 'error');
      event.target.value = '';
      return;
    }
    pendingImage = file;
    showToast(`${file.name} attached — add a prompt, or send to describe it.`, 'success');
  }

  async function analyzePendingImage(content) {
    if (!pendingImage) return null;
    const file = pendingImage;
    const dataUrl = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onerror = () => reject(new Error('Could not read the image.'));
      reader.onload = () => resolve(String(reader.result || ''));
      reader.readAsDataURL(file);
    });
    const chatId = state.activeChat ? String(state.activeChat.id) : '';
    const response = await postStream('/api/vision/analyze', {
      prompt: content || 'Describe this image accurately. Identify objects, text, layout, and any obvious issues.',
      image: dataUrl,
    }, state.abortController && state.abortController.signal, {
      delta(data) { if (state.live) { state.live.content += data.text || ''; renderMessages(); } },
      done(data) { state.live = null; },
      error(data) { throw new Error(data.message || 'Vision analysis failed.'); },
    }, chatId ? { 'X-Chat-ID': chatId } : {});
    pendingImage = null;
    $('#image-upload').value = '';
    return response;
  }

  function clearComposer() {
    const el = $('#composer-input');
    if (el) el.value = '';
    resizeComposer();
  }

  function updateComposerState() {
    const streaming = state.streaming;
    $('#send-btn').classList.toggle('hidden', streaming);
    $('#stop-btn').classList.toggle('hidden', !streaming);
    $('#stop-btn').disabled = Boolean(state.stopRequested);
    const qs = $('#queue-status');
    const live = state.live;
    if (streaming && live && !live.content && live.status) {
      qs.textContent = live.status;
      qs.classList.remove('hidden');
    } else {
      qs.textContent = '';
      qs.classList.add('hidden');
    }
    updateWebSearchToggle();
    updateModeUi();
  }

  async function submitComposer() {
    if (state.streaming) return;
    const input = $('#composer-input');
    const content = input.value.trim();
    if (!content && !pendingImage) {
      showToast('Type a message or attach an image first.', 'info');
      input.focus();
      return;
    }
    const maxLen = state.config.maxMessageChars || 20000;
    if (content.length > maxLen) {
      showToast(`Message is too long (maximum ${maxLen} characters).`, 'error');
      return;
    }
    if (state.editing !== null) {
      if (!state.activeChat) {
        state.editing = null;
        hideEditBanner();
        showToast('Open a chat before editing.', 'info');
        return;
      }
      await runGeneration('edit', { content });
    } else {
      await runGeneration('send', { content });
    }
  }

  async function runGeneration(mode, payload = {}) {
    if (state.streaming) return;
    let chat = state.activeChat;
    if ((mode === 'edit' || mode === 'regenerate') && !chat) {
      showToast('There is nothing to regenerate yet.', 'info');
      return;
    }
    const content = payload.content || '';
    state.stopRequested = false;
    state.chatError = null;

    if (mode === 'send' && !chat) {
      try {
        const mode = currentMode();
        const data = await api('/api/chats', { method: 'POST', body: { web_search: mode === 'general' ? 1 : (state.pendingWebSearch ? 1 : 0), mode } });
        chat = data.chat;
        state.activeChat = chat;
        state.pendingWebSearch = Boolean(chat.web_search);
        state.pendingMode = normalizeMode(chat.mode);
        state.chats.unshift(chat);
        renderChatList();
      } catch (err) {
        if (err.status !== 401) showToast(err.message || 'Could not create chat.', 'error');
        return;
      }
    }

    if (mode === 'send') {
      state.messages.push({ id: 'local-' + Date.now(), role: 'user', content: content || 'Describe this image.', stopped: 0, created_at: Date.now(), local: true });
    } else if (mode === 'edit') {
      let idx = -1;
      for (let i = state.messages.length - 1; i >= 0; i--) {
        if (state.messages[i].role === 'user') { idx = i; break; }
      }
      if (idx < 0) { showToast('There is no message to edit.', 'error'); return; }
      state.messages = state.messages.slice(0, idx + 1).map((m, i) => (i === idx ? { ...m, content } : m));
      state.editing = null;
      hideEditBanner();
      clearComposer();
    } else if (mode === 'regenerate') {
      if (state.messages.length && state.messages[state.messages.length - 1].role === 'assistant') state.messages.pop();
      state.chatError = null;
    }

    state.lastSubmission = mode === 'send' || mode === 'edit' ? { mode, content } : null;
    state.streaming = true;
    state.abortController = new AbortController();
    state.live = { content: '', status: 'Waiting for the model…', phase: 'queued' };
    if (mode === 'send') clearComposer();
    updateChatHeader();
    updateComposerState();
    renderMessages();
    scrollToBottom(true);

    if (mode === 'send' && pendingImage) {
      state.streaming = true;
      state.live = { content: '', status: 'Analyzing image…', phase: 'streaming' };
      updateComposerState();
      try {
        const imageResult = await analyzePendingImage(content);
        if (imageResult !== null) {
          state.live = null;
          await refreshChat(chat.id);
        }
      } catch (err) {
        state.live = null;
        showToast(err.message || 'Image analysis failed.', 'error');
      } finally {
        state.streaming = false;
        pendingImage = null;
        clearComposer();
        updateComposerState();
        renderMessages();
      }
      return;
    }

    const path = mode === 'send'
      ? `/api/chats/${chat.id}/messages`
      : mode === 'edit'
        ? `/api/chats/${chat.id}/edit-last`
        : `/api/chats/${chat.id}/regenerate`;
    const body = mode === 'regenerate' ? {} : { content };
    let terminal = null;
    let streamFailure = null;

    const handlers = {
      queued(data) {
        if (!state.live) return;
        state.live.phase = 'queued';
        state.live.status = `Queued — position ${data.position}`;
        renderMessages();
        updateComposerState();
        scrollToBottom(true);
      },
      started() {
        if (!state.live) return;
        state.live.phase = 'thinking';
        state.live.status = 'Starting godcoder…';
        renderMessages();
        updateComposerState();
      },
      status(data) {
        if (!state.live) return;
        state.live.phase = /search/i.test(data.message || '') ? 'search' : 'thinking';
        state.live.status = data.message || 'Working…';
        renderMessages();
        updateComposerState();
      },
      search(data) {
        if (!state.live) return;
        state.live.phase = 'thinking';
        const n = Number(data.results) || 0;
        state.live.status = `Found ${n} web result${n === 1 ? '' : 's'} — thinking…`;
        renderMessages();
        updateComposerState();
      },
      delta(data) {
        if (!state.live) return;
        const firstChunk = !state.live.content;
        state.live.phase = 'streaming';
        state.live.status = '';
        state.live.content += data.text || '';
        if (firstChunk) {
          const qs = $('#queue-status');
          if (qs) { qs.textContent = ''; qs.classList.add('hidden'); }
        }
        scheduleLiveRender(firstChunk);
      },
      reset(data) {
        if (!state.live) return;
        state.live.phase = 'thinking';
        state.live.status = 'Refining the answer…';
        state.live.content = (data && data.text) || '';
        updateComposerState();
        scheduleLiveRender();
      },
      replace(data) {
        if (!state.live) return;
        state.live.phase = 'streaming';
        state.live.status = '';
        state.live.content = (data && data.text) || '';
        updateComposerState();
        scheduleLiveRender();
      },
      memory(data) {
        if (data && data.saved && data.memory) {
          showToast(`Saved to memory: ${data.memory.content}`, 'success');
          if (!$('#memories-modal').classList.contains('hidden')) loadMemoriesList();
        } else if (data && data.reason) {
          showToast(`Memory not saved: ${data.reason}`, 'info');
        }
      },
      done(data) { terminal = { type: 'done', data }; },
      stopped(data) { terminal = { type: 'stopped', data }; },
      error(data) { terminal = { type: 'error', data }; },
    };

    try {
      await postStream(path, body, state.abortController.signal, handlers);
    } catch (err) {
      if (err && err.name === 'AbortError') {
        if (state.stopRequested) terminal = terminal || { type: 'stopped', data: { stopped: true } };
        else streamFailure = new Error('The response was interrupted.');
      } else {
        streamFailure = err;
      }
    }

    if (!terminal && !streamFailure) {
      if (state.stopRequested) terminal = { type: 'stopped', data: { stopped: true } };
      else streamFailure = new Error('The connection closed before the reply finished.');
    }

    await finishGeneration(chat.id, terminal, streamFailure);
  }

  async function stopGeneration() {
    if (!state.streaming || state.stopRequested) return;
    state.stopRequested = true;
    updateComposerState();
    if (state.live) {
      state.live.status = 'Stopping…';
      renderMessages();
    }
    const ac = state.abortController;
    try {
      if (state.activeChat) await api(`/api/chats/${state.activeChat.id}/stop`, { method: 'POST', body: {} });
    } catch (_) {
      if (ac) { try { ac.abort(); } catch (_) {} }
    }
    setTimeout(() => {
      if (state.streaming && state.abortController === ac) {
        try { ac.abort(); } catch (_) {}
      }
    }, 2500);
  }

  async function finishGeneration(chatId, terminal, streamFailure) {
    if (state.liveRenderTimer) {
      clearTimeout(state.liveRenderTimer);
      state.liveRenderTimer = null;
    }
    const wasStopRequested = state.stopRequested;
    const submission = state.lastSubmission;
    state.streaming = false;
    state.stopRequested = false;
    state.abortController = null;
    state.live = null;
    state.lastSubmission = null;
    state.editing = null;
    hideEditBanner();

    let errorMessage = '';
    if (terminal) {
      if (terminal.type === 'done') {
        if (terminal.data && terminal.data.chat) state.activeChat = terminal.data.chat;
      } else if (terminal.type === 'stopped') {
        if (terminal.data && terminal.data.chat) state.activeChat = terminal.data.chat;
        if (wasStopRequested) showToast('Stopped.', 'info');
      } else if (terminal.type === 'error') {
        errorMessage = (terminal.data && terminal.data.message) || 'godcoder could not reply.';
        showToast('godcoder could not reply.', 'error');
      }
    }
    if (streamFailure) {
      errorMessage = streamFailure.message || 'Something went wrong.';
      showToast(errorMessage, 'error');
    }
    state.chatError = errorMessage ? { message: errorMessage } : null;

    if (streamFailure && streamFailure.notStarted && submission) {
      if (submission.mode === 'send' || submission.mode === 'edit') {
        const input = $('#composer-input');
        if (!input.value) {
          input.value = submission.content;
          resizeComposer();
        }
      }
    }

    updateChatHeader();
    updateComposerState();
    renderMessages();
    await reloadActiveChat();
    scrollToBottom(true);
    const input = $('#composer-input');
    if (input && !state.streaming) {
      try { input.focus({ preventScroll: true }); } catch (_) { input.focus(); }
    }
  }

  /* ================= Settings modal ================= */

  function updatePresetHelp() {
    const val = $('#setting-preset').value;
    $('#preset-help').textContent = PRESET_HELP[val] || '';
  }
  function updateCustomCount() {
    const el = $('#setting-custom');
    const max = state.config.maxCustomInstructions || 1500;
    $('#custom-count').textContent = `${el.value.length} / ${max}`;
  }
  function openSettings() {
    closeAccountMenu();
    const s = state.settings || {};
    $('#setting-preset').value = s.personality_preset || 'default';
    $('#setting-default-mode').value = s.default_mode || state.config.defaultMode || 'general';
    $('#setting-callme').value = s.call_me || '';
    $('#setting-length').value = s.response_length || 'normal';
    $('#setting-custom').value = s.custom_instructions || '';
    $('#setting-memory-enabled').checked = Boolean(s.memory_enabled);
    updatePresetHelp();
    updateCustomCount();
    $('#settings-device-disclosure').textContent = state.device && state.device.disclosure ? state.device.disclosure : '';
    const err = $('#settings-error');
    err.classList.add('hidden');
    err.textContent = '';
    openModal('settings-modal');
  }
  async function saveSettingsModal() {
    const btn = $('#settings-save');
    const errEl = $('#settings-error');
    errEl.classList.add('hidden');
    errEl.textContent = '';
    const previousDefaultMode = defaultMode();
    const payload = {
      personality_preset: $('#setting-preset').value,
      default_mode: $('#setting-default-mode').value,
      call_me: $('#setting-callme').value,
      response_length: $('#setting-length').value,
      custom_instructions: $('#setting-custom').value,
      memory_enabled: $('#setting-memory-enabled').checked,
    };
    btn.disabled = true;
    try {
      const data = await api('/api/settings', { method: 'PUT', body: payload });
      state.settings = data.settings;
      if (defaultMode() !== previousDefaultMode) state.pendingMode = defaultMode();
      updateModeUi();
      closeModal('settings-modal');
      showToast('Settings saved.', 'success');
    } catch (err) {
      if (err.status !== 401) {
        errEl.textContent = err.message || 'Could not save settings.';
        errEl.classList.remove('hidden');
      }
    } finally {
      btn.disabled = false;
    }
  }

  /* ================= Memories modal ================= */

  function showMemoryError(message) {
    const el = $('#memory-error');
    if (!message) { el.classList.add('hidden'); el.textContent = ''; return; }
    el.textContent = message;
    el.classList.remove('hidden');
  }

  function renderMemoriesList(data) {
    const container = $('#memories-list');
    container.replaceChildren();
    const maxMemories = (data && data.maxMemories) || state.config.maxMemories || 20;
    $('#memories-count').textContent = `${state.memoriesCache.length} / ${maxMemories} saved`;
    if (!state.memoriesCache.length) {
      const empty = document.createElement('div');
      empty.className = 'empty-list';
      empty.textContent = 'No memories saved yet. Add one above or use “Save to memory” on a message.';
      container.appendChild(empty);
      return;
    }
    for (const memory of state.memoriesCache) {
      const row = document.createElement('div');
      row.className = 'memory-row';
      const text = document.createElement('span');
      text.className = 'memory-text';
      text.textContent = memory.content;
      const actions = document.createElement('div');
      actions.className = 'memory-row-actions';
      const editBtn = document.createElement('button');
      editBtn.type = 'button';
      editBtn.className = 'memory-action';
      editBtn.textContent = 'Edit';
      editBtn.addEventListener('click', () => renderMemoryEditor(row, memory));
      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'memory-action danger';
      delBtn.textContent = 'Delete';
      delBtn.addEventListener('click', async () => {
        try {
          await api(`/api/memories/${memory.id}`, { method: 'DELETE' });
          showToast('Memory deleted.', 'success');
          await loadMemoriesList();
        } catch (err) {
          if (err.status !== 401) showMemoryError(err.message || 'Could not delete memory.');
        }
      });
      actions.append(editBtn, delBtn);
      row.append(text, actions);
      container.appendChild(row);
    }
  }

  function renderMemoryEditor(row, memory) {
    row.replaceChildren();
    const maxLen = state.config.maxMemoryChars || 280;
    const input = document.createElement('textarea');
    input.className = 'memory-edit-input';
    input.rows = 2;
    input.maxLength = maxLen;
    input.value = memory.content;
    const actions = document.createElement('div');
    actions.className = 'memory-row-actions';
    const saveBtn = document.createElement('button');
    saveBtn.type = 'button';
    saveBtn.className = 'memory-action';
    saveBtn.textContent = 'Save';
    const cancelBtn = document.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.className = 'memory-action';
    cancelBtn.textContent = 'Cancel';
    saveBtn.addEventListener('click', async () => {
      saveBtn.disabled = true;
      try {
        await api(`/api/memories/${memory.id}`, { method: 'PATCH', body: { content: input.value } });
        showToast('Memory updated.', 'success');
        await loadMemoriesList();
      } catch (err) {
        if (err.status !== 401) showMemoryError(err.message || 'Could not update memory.');
        saveBtn.disabled = false;
      }
    });
    cancelBtn.addEventListener('click', () => { showMemoryError(''); loadMemoriesList(); });
    actions.append(saveBtn, cancelBtn);
    row.append(input, actions);
    input.focus();
  }

  async function loadMemoriesList() {
    try {
      const data = await api('/api/memories');
      state.memoriesCache = data.memories || [];
      $('#memories-enabled').checked = state.settings ? Boolean(state.settings.memory_enabled) : Boolean(data.memory_enabled);
      renderMemoriesList(data);
    } catch (err) {
      if (err.status !== 401) showMemoryError(err.message || 'Could not load memories.');
    }
  }

  async function openMemories() {
    closeAccountMenu();
    showMemoryError('');
    state.memorySuggestions = [];
    renderMemorySuggestions();
    openModal('memories-modal');
    await loadMemoriesList();
  }

  async function toggleMemoryEnabled() {
    const checkbox = $('#memories-enabled');
    const value = checkbox.checked;
    checkbox.disabled = true;
    try {
      const data = await api('/api/settings', { method: 'PUT', body: { memory_enabled: value } });
      state.settings = data.settings;
      const settingsCheck = $('#setting-memory-enabled');
      if (settingsCheck) settingsCheck.checked = Boolean(state.settings.memory_enabled);
      showToast(value ? 'Memories enabled.' : 'Memories disabled.', 'info');
    } catch (err) {
      checkbox.checked = !value;
      if (err.status !== 401) showToast(err.message || 'Could not update memory setting.', 'error');
    } finally {
      checkbox.disabled = false;
    }
  }

  async function addMemoryFromForm(event) {
    event.preventDefault();
    showMemoryError('');
    const input = $('#memory-add-input');
    const content = input.value.trim();
    if (!content) { showMemoryError('Enter a fact to save.'); return; }
    try {
      await api('/api/memories', { method: 'POST', body: { content } });
      input.value = '';
      showToast('Memory added.', 'success');
      await loadMemoriesList();
    } catch (err) {
      if (err.status !== 401) showMemoryError(err.message || 'Could not add memory.');
    }
  }

  async function clearAllMemories() {
    if (!state.memoriesCache.length) {
      showToast('There are no memories to clear.', 'info');
      return;
    }
    const ok = await openConfirm({
      title: 'Clear all memories?',
      message: 'This removes every saved fact for your account. This cannot be undone.',
      okText: 'Clear all',
    });
    if (!ok) return;
    try {
      await api('/api/memories', { method: 'DELETE' });
      showToast('All memories cleared.', 'success');
      await loadMemoriesList();
    } catch (err) {
      if (err.status !== 401) showMemoryError(err.message || 'Could not clear memories.');
    }
  }

  function renderMemorySuggestions() {
    const container = $('#memory-suggestions');
    container.replaceChildren();
    if (!state.memorySuggestions.length) {
      container.classList.add('hidden');
      return;
    }
    container.classList.remove('hidden');
    state.memorySuggestions.forEach((suggestion, idx) => {
      const row = document.createElement('div');
      row.className = 'suggestion-row';
      const text = document.createElement('span');
      text.textContent = suggestion;
      const actions = document.createElement('div');
      actions.className = 'suggestion-actions';
      const saveBtn = document.createElement('button');
      saveBtn.type = 'button';
      saveBtn.className = 'btn btn-small btn-primary';
      saveBtn.textContent = 'Save';
      saveBtn.addEventListener('click', async () => {
        saveBtn.disabled = true;
        try {
          await api('/api/memories', { method: 'POST', body: { content: suggestion } });
          state.memorySuggestions.splice(idx, 1);
          renderMemorySuggestions();
          showToast('Memory saved.', 'success');
          await loadMemoriesList();
        } catch (err) {
          saveBtn.disabled = false;
          if (err.status !== 401) showMemoryError(err.message || 'Could not save suggested memory.');
          if (err.code === 'duplicate') {
            state.memorySuggestions.splice(idx, 1);
            renderMemorySuggestions();
          }
        }
      });
      const dismissBtn = document.createElement('button');
      dismissBtn.type = 'button';
      dismissBtn.className = 'btn btn-small';
      dismissBtn.textContent = 'Dismiss';
      dismissBtn.addEventListener('click', () => {
        state.memorySuggestions.splice(idx, 1);
        renderMemorySuggestions();
      });
      actions.append(saveBtn, dismissBtn);
      row.append(text, actions);
      container.appendChild(row);
    });
  }

  async function suggestMemories() {
    showMemoryError('');
    if (!state.activeChat || !state.messages.length) {
      showToast('Open a chat with at least one message first.', 'info');
      return;
    }
    if (state.streaming) {
      showToast('Wait for the current reply to finish before asking for suggestions.', 'info');
      return;
    }
    const btn = $('#memory-suggest-btn');
    const prev = btn.textContent;
    btn.disabled = true;
    btn.textContent = 'Looking for facts to remember…';
    try {
      const data = await api('/api/memories/suggest', { method: 'POST', body: { chatId: state.activeChat.id } });
      state.memorySuggestions = data.suggestions || [];
      renderMemorySuggestions();
      if (!state.memorySuggestions.length) showToast('No new facts were suggested.', 'info');
    } catch (err) {
      if (err.status !== 401) showMemoryError(err.message || 'Could not get memory suggestions.');
    } finally {
      btn.disabled = false;
      btn.textContent = prev;
    }
  }

  /* ================= Event binding ================= */

  function bindEvents() {
    $('#auth-tab-login').addEventListener('click', () => switchAuthMode('login'));
    $('#auth-tab-signup').addEventListener('click', () => switchAuthMode('signup'));
    $('#auth-form').addEventListener('submit', handleAuthSubmit);

    $('#sidebar-close').addEventListener('click', closeSidebar);
    $('#sidebar-open').addEventListener('click', openSidebar);
    $('#sidebar-backdrop').addEventListener('click', closeMobileSidebar);
    $('#new-chat-btn').addEventListener('click', () => startNewChat());
    let searchTimer = null;
    $('#chat-search').addEventListener('input', () => {
      if (searchTimer) clearTimeout(searchTimer);
      searchTimer = setTimeout(() => loadChats(), 250);
    });

    $('#account-btn').addEventListener('click', (event) => {
      event.stopPropagation();
      toggleAccountMenu();
    });
    document.addEventListener('click', (event) => {
      const menu = $('#account-menu');
      if (!menu || menu.classList.contains('hidden')) return;
      if (!menu.contains(event.target) && event.target !== $('#account-btn') && !$('#account-btn').contains(event.target)) {
        closeAccountMenu();
      }
    });
    $('#menu-settings').addEventListener('click', openSettings);
    $('#menu-memories').addEventListener('click', openMemories);
    $('#menu-logout').addEventListener('click', logout);

    $('#rename-chat-btn').addEventListener('click', beginRename);
    const titleInput = $('#chat-title-input');
    titleInput.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') { event.preventDefault(); titleInput.blur(); }
      else if (event.key === 'Escape') { event.preventDefault(); cancelRename(); }
    });
    titleInput.addEventListener('blur', () => { commitRename(); });
    $('#export-chat-btn').addEventListener('click', exportActiveChat);
    $('#delete-chat-btn').addEventListener('click', deleteActiveChat);

    $$('.suggestion-chip').forEach((chip) => {
      chip.addEventListener('click', () => {
        if (state.streaming) return;
        const prompt = chip.getAttribute('data-prompt') || '';
        $('#composer-input').value = prompt;
        resizeComposer();
        submitComposer();
      });
    });

    const composer = $('#composer-input');
    composer.addEventListener('input', resizeComposer);
    composer.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
        event.preventDefault();
        if (!state.streaming) submitComposer();
      }
    });
    $('#send-btn').addEventListener('click', submitComposer);
    $('#stop-btn').addEventListener('click', stopGeneration);
    $('#mode-select').addEventListener('change', (event) => changeMode(event.target.value));
    $('#web-search-toggle').addEventListener('click', toggleWebSearch);
    $('#sandbox-btn').addEventListener('click', () => openSandboxRun(''));
    $('#sandbox-run-btn').addEventListener('click', runSandboxCode);
    $('#preview-console-clear').addEventListener('click', () => { $('#preview-console').textContent = ''; });
    $('#image-upload-btn').addEventListener('click', () => $('#image-upload').click());
    $('#image-upload').addEventListener('change', handleImageUpload);
    $('#cancel-edit-btn').addEventListener('click', cancelEdit);

    $('#setting-preset').addEventListener('change', updatePresetHelp);
    $('#setting-custom').addEventListener('input', updateCustomCount);
    $('#settings-cancel').addEventListener('click', () => closeModal('settings-modal'));
    $('#settings-save').addEventListener('click', saveSettingsModal);

    $('#memories-enabled').addEventListener('change', toggleMemoryEnabled);
    $('#memory-add-form').addEventListener('submit', addMemoryFromForm);
    $('#memories-clear-btn').addEventListener('click', clearAllMemories);
    $('#memory-suggest-btn').addEventListener('click', suggestMemories);
    $('#memory-save-btn').addEventListener('click', saveMemoryFromModal);

    $('#confirm-ok').addEventListener('click', () => resolveConfirm(true));
    $('#confirm-cancel').addEventListener('click', () => resolveConfirm(false));

    $$('[data-close]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const id = btn.getAttribute('data-close');
        if (id === 'confirm-modal') resolveConfirm(false);
        else closeModal(id);
      });
    });
    $$('.modal-overlay').forEach((overlay) => {
      overlay.addEventListener('click', (event) => {
        if (event.target !== overlay) return;
        if (overlay.id === 'confirm-modal') resolveConfirm(false);
        else closeModal(overlay.id);
      });
    });
    document.addEventListener('keydown', (event) => {
      if (event.key !== 'Escape') return;
      const visible = $$('.modal-overlay').filter((el) => !el.classList.contains('hidden'));
      if (visible.length) {
        const top = visible[visible.length - 1];
        if (top.id === 'confirm-modal') resolveConfirm(false);
        else closeModal(top.id);
        return;
      }
      closeAccountMenu();
    });
  }

  /* ================= Init ================= */

  async function init() {
    bindEvents();
    state.authMode = 'login';
    state.installToken = await getOrCreateInstallToken();
    state.fingerprint = await computeFingerprint();
    try {
      await refreshMe();
    } catch (err) {
      showAuth();
      showAuthError('Could not reach the server. Check that godcoder Web is running.');
      return;
    }
    if (state.user) {
      await enterApp();
    } else {
      state.authMode = 'login';
      showAuth();
    }
  }

  init();
})();
