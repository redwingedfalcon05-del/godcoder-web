'use strict';

const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const config = require('./config');
const auth = require('./auth');
const chatLib = require('./chat');
const archiveSandbox = require('./archive-sandbox');
const codeSandbox = require('./code-sandbox');

const generationQueue = new chatLib.GenerationQueue();
const runningJobs = new Map(); // `${userId}:${chatId}` -> Set<job>
const limiters = auth.createRateLimiters();

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.md': 'text/markdown; charset=utf-8',
};

const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data:",
  "connect-src 'self'",
  "font-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "frame-ancestors 'none'",
  "form-action 'self'",
].join('; ');

class HttpError extends Error {
  constructor(status, message, code, headers) {
    super(message);
    this.status = status;
    this.code = code || '';
    this.headers = headers || null;
  }
}

function makeAbortError() {
  const e = new Error('Generation aborted');
  e.name = 'AbortError';
  return e;
}

function setSecurityHeaders(req, res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  res.setHeader('Content-Security-Policy', CSP);
  if (auth.isHttpsRequest(req)) {
    res.setHeader('Strict-Transport-Security', 'max-age=15552000; includeSubDomains');
  }
}

function sendJson(res, status, obj, headers = {}) {
  if (res.writableEnded || res.destroyed) return;
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body),
    ...headers,
  });
  res.end(body);
}

function parseBase64Image(value) {
  if (typeof value !== 'string') throw new HttpError(400, 'Image must be base64 text.');
  const compact = value.replace(/\s/g, '').replace(/^data:image\/[a-zA-Z0-9.+-]+;base64,/i, '');
  if (!compact || compact.length > 16 * 1024 * 1024) throw new HttpError(413, 'Image is too large.');
  if (!/^([A-Za-z0-9+/]{4})*([A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(compact)) {
    throw new HttpError(400, 'Image base64 is invalid.');
  }
  const buffer = Buffer.from(compact, 'base64');
  if (!buffer.length || buffer.length > config.maxImageBytes) throw new HttpError(413, 'Image exceeds the 12 MB limit.');
  const jpeg = buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
  const png = buffer.length >= 8 && buffer.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10]));
  const webp = buffer.length >= 12 && buffer.subarray(0, 4).toString('ascii') === 'RIFF' && buffer.subarray(8, 12).toString('ascii') === 'WEBP';
  if (!jpeg && !png && !webp) throw new HttpError(400, 'Only JPEG, PNG, and WebP images are accepted.');
  return { compact, buffer };
}

function readArchive(req, limit = archiveSandbox.LIMITS.maxCompressedBytes) {
  return new Promise((resolve, reject) => {
    let size = 0;
    let tooLarge = false;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        tooLarge = true;
        chunks.length = 0;
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (tooLarge) return reject(new HttpError(413, 'Compressed archive exceeds the 1 GB upload limit.'));
      resolve(Buffer.concat(chunks));
    });
    req.on('aborted', () => reject(new HttpError(400, 'Archive upload was interrupted.')));
    req.on('error', () => reject(new HttpError(400, 'Could not read archive upload.')));
  });
}

function readJson(req, limit = 131072) {
  return new Promise((resolve, reject) => {
    let size = 0;
    let tooLarge = false;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) { tooLarge = true; return; }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (tooLarge) return reject(new HttpError(413, 'Request body is too large.'));
      if (!chunks.length) return resolve({});
      const text = Buffer.concat(chunks).toString('utf8');
      if (!text.trim()) return resolve({});
      let obj;
      try { obj = JSON.parse(text); }
      catch (_) { return reject(new HttpError(400, 'Request body must be valid JSON.')); }
      if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
        return reject(new HttpError(400, 'Request body must be a JSON object.'));
      }
      resolve(obj);
    });
    req.on('error', () => reject(new HttpError(400, 'Could not read request body.')));
  });
}

function requireAuth(req) {
  if (!req.session) throw new HttpError(401, 'Please log in.', 'unauthenticated');
  return req.session;
}

function parseId(raw) {
  if (!/^\d+$/.test(String(raw || ''))) return null;
  const n = Number(raw);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

function devicePublic(info) {
  return {
    id: info.device.id,
    strength: info.strength,
    weaker: info.strength !== 'tailscale-node',
    disclosure: info.disclosure,
    exempt: Boolean(info.device.is_exempt),
  };
}

function clientIp(req) {
  const remote = (req.socket && req.socket.remoteAddress) || 'unknown';
  if (!auth.isLoopbackAddress(remote)) return remote;
  // Tailscale Serve runs on this machine and appends the real client tailnet IP
  // as the last X-Forwarded-For hop. Only trust it for the configured Serve hostname.
  if (config.tailscaleFqdn && auth.requestHostname(req) === config.tailscaleFqdn) {
    const hops = String(req.headers['x-forwarded-for'] || '').split(',').map((s) => s.trim()).filter(Boolean);
    const last = hops.length ? hops[hops.length - 1] : '';
    if (last && net.isIP(last)) return last;
  }
  return remote;
}

function getOwnedChat(db, chatId, userId) {
  const id = parseId(chatId);
  if (!id) throw new HttpError(404, 'Chat not found.');
  const chat = db.prepare('SELECT id, user_id, title, web_search, mode, created_at, updated_at FROM chats WHERE id = ? AND user_id = ?').get(id, userId);
  if (!chat) throw new HttpError(404, 'Chat not found.');
  return chat;
}

function publicChat(chat) {
  return {
    id: chat.id,
    title: chat.title,
    web_search: chat.web_search ? 1 : 0,
    mode: chatLib.normalizeMode(chat.mode),
    created_at: chat.created_at,
    updated_at: chat.updated_at,
  };
}

function parseChatMode(value) {
  if (value !== 'coding' && value !== 'general') {
    throw new HttpError(400, 'Mode must be coding or general.');
  }
  return value;
}

function loadMessages(db, chatId) {
  return db.prepare('SELECT id, role, content, stopped, created_at FROM messages WHERE chat_id = ? ORDER BY id ASC').all(chatId);
}

function validateMessageContent(body) {
  if (typeof body !== 'string') throw new HttpError(400, 'Message content is required.');
  const content = body.trim();
  if (!content) throw new HttpError(400, 'Message cannot be empty.');
  if (content.length > config.maxMessageChars) {
    throw new HttpError(400, `Message is too long (maximum ${config.maxMessageChars} characters).`);
  }
  return content;
}

function normalizedMemoryKey(text) {
  return String(text || '').replace(/\s+/g, ' ').trim().replace(/[.!?]+$/, '').toLowerCase();
}

function findDuplicateMemory(db, userId, content, excludeId = null) {
  const key = normalizedMemoryKey(content);
  if (!key) return null;
  const rows = db.prepare('SELECT id, content FROM memories WHERE user_id = ?').all(userId);
  return rows.find((row) => (excludeId === null || row.id !== excludeId) && normalizedMemoryKey(row.content) === key) || null;
}

function captureRemember(db, userId, content) {
  const fact = chatLib.parseRememberCommand(content);
  if (!fact) return null;
  const settings = chatLib.getSettings(db, userId);
  if (!settings.memory_enabled) {
    return { saved: false, reason: 'Memory is turned off in Settings, so this was not saved.' };
  }
  const valid = auth.validateMemoryContent(fact);
  if (!valid.ok) return { saved: false, reason: valid.error };
  const existing = findDuplicateMemory(db, userId, valid.value);
  if (existing) return { saved: false, reason: 'That fact is already in memory.', existing: true };
  const countRow = db.prepare('SELECT COUNT(*) AS n FROM memories WHERE user_id = ?').get(userId);
  if (countRow.n >= config.maxMemories) {
    return { saved: false, reason: `Memory is full (${config.maxMemories} facts maximum).` };
  }
  const t = Date.now();
  const info = db.prepare('INSERT INTO memories (user_id, content, created_at, updated_at) VALUES (?, ?, ?, ?)').run(userId, valid.value, t, t);
  return {
    saved: true,
    memory: { id: Number(info.lastInsertRowid), content: valid.value, created_at: t, updated_at: t },
  };
}

function addJob(userId, chatId, job) {
  const key = `${userId}:${chatId}`;
  if (!runningJobs.has(key)) runningJobs.set(key, new Set());
  runningJobs.get(key).add(job);
  return () => {
    const set = runningJobs.get(key);
    if (!set) return;
    set.delete(job);
    if (!set.size) runningJobs.delete(key);
  };
}

function initSse(req, res) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    'Connection': 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  if (req.socket && req.socket.setNoDelay) req.socket.setNoDelay(true);
  if (typeof res.flushHeaders === 'function') res.flushHeaders();
}

function sseSend(res, event, data) {
  if (res.writableEnded || res.destroyed) return;
  try {
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  } catch (_) {
    // Client went away; the close handler aborts generation.
  }
}

function friendlyError(err) {
  if (err && err.message) return String(err.message).slice(0, 500);
  return 'Something went wrong while generating a reply. Please try again.';
}

function saveAssistant(db, chatId, content, stopped) {
  if (!content) return null;
  const t = Date.now();
  const info = db.prepare('INSERT INTO messages (chat_id, role, content, stopped, created_at) VALUES (?, ?, ?, ?, ?)')
    .run(chatId, 'assistant', content, stopped ? 1 : 0, t);
  return { id: Number(info.lastInsertRowid), role: 'assistant', content, stopped: stopped ? 1 : 0, created_at: t };
}

async function extractAutoMemories(db, userId, chatId, { signal } = {}) {
  if (process.env.NODE_ENV === 'test') return;
  if (signal && signal.aborted) return;
  if (!db.prepare('SELECT id FROM users WHERE id = ?').get(userId)) return;
  const settings = chatLib.getSettings(db, userId);
  if (!settings || !settings.memory_enabled) return;
  const countRow = db.prepare('SELECT COUNT(*) AS n FROM memories WHERE user_id = ?').get(userId);
  if (countRow.n >= config.maxMemories) return;
  const reversed = db.prepare('SELECT role, content FROM messages WHERE chat_id = ? ORDER BY id DESC LIMIT 8').all(chatId);
  if (!reversed.length) return;
  const messages = reversed.slice().reverse();
  const convo = messages.map((m) => `${m.role === 'user' ? 'User' : 'Assistant'}: ${m.content}`).join('\n\n').slice(0, 6000);
  const existing = new Set(db.prepare('SELECT content FROM memories WHERE user_id = ?').all(userId).map((r) => normalizedMemoryKey(r.content)));
  const instructions = [
    'You extract durable facts about the user that are worth remembering for future conversations.',
    'Return ONLY a JSON array of up to 2 short strings, for example ["Prefers TypeScript", "Works on Minecraft plugins"].',
    'Only include facts the user stated about themselves, their preferences, or their projects. Never include passwords, API keys, tokens, or other secrets.',
    'If there is nothing worth saving, return [].',
  ].join('\n');
  const payload = [
    { role: 'system', content: `${config.baseSystem}\n\n${instructions}` },
    { role: 'user', content: `Conversation so far:\n\n${convo}\n\nReturn ONLY the JSON array.` },
  ];
  try {
    const result = await chatLib.callOllama(payload, { signal: signal || new AbortController().signal });
    if (signal && signal.aborted) return;
    if (!db.prepare('SELECT id FROM users WHERE id = ?').get(userId)) return;
    const raw = String(result.content || '');
    const suggestions = parseSuggestions(raw, existing);
    let count = countRow.n;
    for (const suggestion of suggestions) {
      if (count >= config.maxMemories) break;
      const valid = auth.validateMemoryContent(suggestion);
      if (!valid.ok) continue;
      if (findDuplicateMemory(db, userId, valid.value)) continue;
      db.prepare('INSERT INTO memories (user_id, content, created_at, updated_at) VALUES (?, ?, ?, ?)')
        .run(userId, valid.value, Date.now(), Date.now());
      count += 1;
    }
  } catch (err) {
    if ((err && err.name === 'AbortError') || (signal && signal.aborted)) return;
    console.error('[auto-memory] extraction failed:', err && err.message ? err.message : String(err));
  }
}

const autoMemoryTasks = new Map();

function cancelAutoMemories(userId) {
  const task = autoMemoryTasks.get(userId);
  if (!task) return;
  autoMemoryTasks.delete(userId);
  if (task.timer) clearTimeout(task.timer);
  if (task.controller) {
    try { task.controller.abort(); } catch (_) {}
  }
}

function cancelAllAutoMemories() {
  for (const userId of [...autoMemoryTasks.keys()]) cancelAutoMemories(userId);
}

function scheduleAutoMemories(db, userId, chatId, delayMs = config.autoMemoryDelayMs) {
  if (process.env.NODE_ENV === 'test') return;
  if (!db.prepare('SELECT id FROM users WHERE id = ?').get(userId)) return;
  const settings = chatLib.getSettings(db, userId);
  if (!settings || !settings.memory_enabled) return;
  const countRow = db.prepare('SELECT COUNT(*) AS n FROM memories WHERE user_id = ?').get(userId);
  if (countRow.n >= config.maxMemories) return;
  const existing = autoMemoryTasks.get(userId);
  if (existing) {
    if (existing.timer) clearTimeout(existing.timer);
    if (existing.controller) {
      try { existing.controller.abort(); } catch (_) {}
    }
  }
  const task = { timer: null, controller: null, chatId };
  autoMemoryTasks.set(userId, task);
  const schedule = (delay) => {
    task.timer = setTimeout(() => {
      task.timer = null;
      if (autoMemoryTasks.get(userId) !== task) return;
      const stats = generationQueue.stats();
      if (stats.active || stats.waiting > 0) {
        schedule(1200);
        return;
      }
      const ac = new AbortController();
      task.controller = ac;
      extractAutoMemories(db, userId, task.chatId, { signal: ac.signal }).finally(() => {
        if (autoMemoryTasks.get(userId) === task) autoMemoryTasks.delete(userId);
      });
    }, delay);
    if (task.timer && typeof task.timer.unref === 'function') task.timer.unref();
  };
  schedule(delayMs);
}

function updateChatAfterGeneration(db, userId, chat, history, assistantMsg) {
  const t = Date.now();
  let title = chat.title;
  if (assistantMsg && (!title || title === 'New chat')) {
    const firstUser = history.find((m) => m.role === 'user');
    const candidate = chatLib.autoTitleFromText(firstUser ? firstUser.content : assistantMsg.content);
    if (candidate && candidate !== 'New chat') title = candidate;
  }
  db.prepare('UPDATE chats SET title = ?, updated_at = ? WHERE id = ? AND user_id = ?').run(title, t, chat.id, userId);
  const updated = db.prepare('SELECT id, title, web_search, mode, created_at, updated_at FROM chats WHERE id = ? AND user_id = ?').get(chat.id, userId);
  return { chat: publicChat(updated) };
}

function runChatGeneration(req, res, db, session, opts) {
  const { chat, history, memoryEvent } = opts;
  const userId = session.userId;
  const chatId = chat.id;
  cancelAllAutoMemories();
  const ac = new AbortController();
  let finished = false;
  let aborted = false;
  let streamed = '';
  let resolveFinished;
  const finishedPromise = new Promise((resolve) => { resolveFinished = resolve; });
  let unregister = () => {};

  function finalize(event, data) {
    if (finished) return;
    finished = true;
    unregister();
    if (event) sseSend(res, event, data);
    try { res.end(); } catch (_) {}
    resolveFinished();
  }

  const job = {
    state: 'waiting',
    onQueue(position) {
      if (!finished) sseSend(res, 'queued', { position, chatId });
    },
    onStart() {
      if (!finished) sseSend(res, 'started', { chatId });
    },
    execute: async () => {
      try {
        if (aborted || ac.signal.aborted) throw makeAbortError();
        const settings = chatLib.getSettings(db, userId);
        let memories = [];
        if (settings.memory_enabled) {
          memories = db.prepare('SELECT content FROM memories WHERE user_id = ? ORDER BY updated_at DESC, id DESC LIMIT ?')
            .all(userId, config.maxMemories);
        }
        let searchContext = '';
        let verifiedAnswer = '';
        const lastUserForSearch = [...history].reverse().find((m) => m.role === 'user');
        const latestText = lastUserForSearch ? lastUserForSearch.content : '';
        const liveIntent = chatLib.detectLiveIntent(latestText);
        const identityQuestion = chatLib.isIdentityQuestion(latestText);
        const greetingOnly = chatLib.isGreetingMessage(latestText);
        const searchWorthy = chatLib.isSearchWorthyMessage(latestText);
        const liveFactNeedsSearch = liveIntent.president || liveIntent.otherPresident || liveIntent.vicePresident ||
          liveIntent.ordinalPresident || liveIntent.historicalPresident || liveIntent.otherTime || liveIntent.date || liveIntent.time;
        const liveTopic = /\b(?:today|date|time|president|who\s+is\s+president|current\s+president|utc|right\s+now|latest|recent|news|weather|current)\b/i.test(latestText);
        const liveFactQuestion = searchWorthy && (liveFactNeedsSearch || liveTopic);
        const shouldSearch = !identityQuestion && !greetingOnly && (
          chat.mode === 'coding'
            ? (Boolean(chat.web_search) || (Boolean(config.tavilyApiKey) && liveFactQuestion))
            : (Boolean(config.tavilyApiKey) && searchWorthy)
        );
        if (shouldSearch) {
          const lastUser = [...history].reverse().find((m) => m.role === 'user');
          sseSend(res, 'status', { message: 'Searching the web…' });
          try {
            const searchQuery = liveIntent.president
              ? chatLib.OFFICIAL_PRESIDENT_QUERY
              : (lastUser ? lastUser.content : '');
            const search = await chatLib.tavilySearch(searchQuery, { signal: ac.signal });
            if (liveIntent.president) {
              const evidence = chatLib.verifyPresidentFromResults(search.results);
              verifiedAnswer = evidence
                ? chatLib.formatPresidentAnswer(evidence)
                : chatLib.formatPresidentUnavailableAnswer();
            } else if (liveIntent.date || liveIntent.time) {
              verifiedAnswer = chatLib.formatDateAnswer(search.results, {
                includeDate: liveIntent.date,
                includeTime: liveIntent.time,
              });
            } else if (search.results.length === 0 && (
              liveIntent.otherPresident || liveIntent.vicePresident || liveIntent.ordinalPresident ||
              liveIntent.historicalPresident || liveIntent.otherTime
            )) {
              verifiedAnswer = chatLib.formatLiveFactUnavailableAnswer();
            }
            let factRule;
            if (liveIntent.president) {
              factRule = "MANDATORY LIVE FACT CHECK: Search-injected content is authoritative for date, time, president, current event, news, public figure, and time-sensitive facts. Never answer these topics from model memory. Never use 2024 or an old date unless the user explicitly asks about history. For today's date, use the verified system UTC date injected above. For the president, use official government sources and answer only the person confirmed by live search. Cite each real source URL. If evidence conflicts or is missing, say verification is unavailable instead of guessing.";
            } else if (liveIntent.historicalPresident || liveIntent.ordinalPresident) {
              factRule = "MANDATORY LIVE FACT CHECK: Search-injected content is authoritative for historical and current facts. Answer the exact historical/ordinal officeholder question asked directly from the live search results (for example, for 'president in YEAR' or '46th president', name who held that office and the relevant dates), not a different current officeholder. Never answer current president facts from model memory. Cite each real source URL that supports the answer; if the results do not confirm the answer, say verification is unavailable.";
            } else {
              factRule = "MANDATORY LIVE FACT CHECK: Search-injected content is authoritative for date, time, president, current event, news, public figure, and time-sensitive facts. Never answer these topics from model memory. Never use 2024 or an old date unless the user explicitly asks about history. Answer the exact country, office, person, or question asked using only facts confirmed by the live search results below; do not substitute a different country's or office's leader. Cite each real source URL. Only call a source official if its URL is an official government or primary domain; never attach a citation that does not support the answer. If evidence conflicts or is missing, say verification is unavailable instead of guessing.";
            }
            searchContext = [factRule, '', search.text].join('\n');
            sseSend(res, 'search', { results: search.results.length });
          } catch (err) {
            const msg = err && err.message ? err.message : String(err);
            if (msg.includes('not configured')) throw err;
            // Search unavailable (e.g., transient Tavily failure): never let the model guess live facts.
            console.error('[chat] web search skipped:', msg);
            if (liveIntent.president) {
              verifiedAnswer = chatLib.formatPresidentUnavailableAnswer();
            } else if (liveIntent.date || liveIntent.time) {
              verifiedAnswer = chatLib.formatDateAnswer([], {
                includeDate: liveIntent.date,
                includeTime: liveIntent.time,
              });
            } else if (liveIntent.otherPresident || liveIntent.vicePresident || liveIntent.ordinalPresident || liveIntent.historicalPresident || liveIntent.otherTime) {
              verifiedAnswer = chatLib.formatLiveFactUnavailableAnswer();
            }
          }
        }
        if (verifiedAnswer) {
          if (aborted || ac.signal.aborted) throw makeAbortError();
          sseSend(res, 'status', { message: 'godcoder is thinking…' });
          sseSend(res, 'delta', { text: verifiedAnswer });
          streamed = verifiedAnswer;
          if (aborted || ac.signal.aborted) throw makeAbortError();
          const saved = saveAssistant(db, chatId, verifiedAnswer, 0);
          scheduleAutoMemories(db, userId, chatId);
          const finalState = updateChatAfterGeneration(db, userId, chat, history, saved);
          finalize('done', {
            chat: finalState.chat,
            message: saved,
            stopped: false,
            usage: { promptEvalCount: 0, evalCount: 0 },
          });
          return;
        }
        let systemContent = chatLib.buildSystemPrompt({ settings, memories, searchContext, mode: chat.mode });
        if (identityQuestion) {
          systemContent += '\n\nIDENTITY OVERRIDE: Your name and model name are godcoder, and you were created by Jack Scott. Answer identity questions directly from these instructions only. Do not add or cite web sources for identity questions.';
        } else if (liveIntent.ordinalPresident || liveIntent.historicalPresident) {
          systemContent += '\n\nHISTORICAL/OFFICEHOLDER OVERRIDE: Answer the exact historical or ordinal officeholder question asked using the injected live search results, with the year/dates and real supporting source URL(s). Do not replace the question with a different current officeholder or answer from memory.';
        } else if (liveIntent.otherPresident || liveIntent.vicePresident) {
          systemContent += '\n\nLIVE FACT OVERRIDE: Answer only the exact office, country, or person the user asked about using the injected live search results. Never substitute the current U.S. president unless that is what the user asked. Never answer a current leader from model memory. If the injected evidence does not confirm the answer, state that verification is unavailable.';
        } else if (liveIntent.otherTime) {
          systemContent += '\n\nLIVE TIME OVERRIDE: Use only the injected live search results for the requested location/time; never guess the current time from memory. Cite the real source URL that supports the time.';
        }
        const ollamaMessages = chatLib.trimMessagesForContext(systemContent, history);
        sseSend(res, 'status', { message: 'godcoder is thinking…' });
        const temperature = chat.mode === 'coding' ? config.temperatureCoding : config.temperatureGeneral;
        const ollamaModel = chat.mode === 'coding' ? config.modelCoding : config.modelGeneral;
        const streamDelta = (piece) => {
          if (finished) return;
          streamed += piece;
          sseSend(res, 'delta', { text: piece });
        };
        let result = await chatLib.callOllama(ollamaMessages, {
          signal: ac.signal,
          temperature,
          model: ollamaModel,
          onDelta: streamDelta,
        });
        if (aborted || ac.signal.aborted) throw makeAbortError();
        let finalContent = String(result.content || '');
        if (chat.mode === 'coding') {
          const priorAssistant = history.filter((m) => m.role === 'assistant').map((m) => m.content);
          const criticalRe = /\b(?:inline event handler|missing requested identifier|placeholder|skeleton|uses Locale without importing|Java method is outside|requested parameter name|shell command does not correctly|missing requested feature|HTML uses inline)\b/i;
          let issues = chatLib.assessCodingReply(latestText, finalContent, priorAssistant);
          let retryCount = 0;
          while (issues.length && retryCount < 2) {
            sseSend(res, 'reset', { text: '' });
            streamed = '';
            const retryHistory = [
              ...history,
              { role: 'assistant', content: finalContent },
              { role: 'user', content: chatLib.formatCodingRepairPrompt(issues) },
            ];
            const retryMessages = chatLib.trimMessagesForContext(systemContent, retryHistory);
            const retryResult = await chatLib.callOllama(retryMessages, {
              signal: ac.signal,
              temperature,
              model: ollamaModel,
              onDelta: streamDelta,
            });
            if (aborted || ac.signal.aborted) throw makeAbortError();
            result = retryResult;
            finalContent = String(result.content || '');
            retryCount += 1;
            issues = chatLib.assessCodingReply(latestText, finalContent, priorAssistant);
            const stillCritical = issues.some((i) => criticalRe.test(i));
            if (!stillCritical) break;
          }
          if (issues.length) {
            console.warn('[coding] reply still has quality warnings after retry(s):', issues.join('; '));
          }
          const normalized = chatLib.normalizeCodingOutput(latestText, finalContent);
          if (normalized !== finalContent) {
            finalContent = normalized;
            streamed = normalized;
            sseSend(res, 'replace', { text: normalized });
          }
        } else {
          const issues = chatLib.assessGeneralReply(latestText, finalContent);
          if (issues.length) {
            sseSend(res, 'reset', { text: '' });
            streamed = '';
            const retryHistory = [
              ...history,
              { role: 'assistant', content: finalContent },
              { role: 'user', content: chatLib.formatGeneralRepairPrompt(issues) },
            ];
            const retryMessages = chatLib.trimMessagesForContext(systemContent, retryHistory);
            const retryResult = await chatLib.callOllama(retryMessages, {
              signal: ac.signal,
              temperature,
              model: ollamaModel,
              onDelta: streamDelta,
            });
            if (aborted || ac.signal.aborted) throw makeAbortError();
            result = retryResult;
            finalContent = String(result.content || '');
            const remaining = chatLib.assessGeneralReply(latestText, finalContent);
            if (remaining.length) {
              console.warn('[general] reply still has quality warnings after retry:', remaining.join('; '));
            }
          }
          const normalized = chatLib.normalizeGeneralOutput(latestText, finalContent);
          if (normalized !== finalContent) {
            finalContent = normalized;
            streamed = normalized;
            sseSend(res, 'replace', { text: normalized });
          }
        }
        const saved = saveAssistant(db, chatId, finalContent, 0);
        scheduleAutoMemories(db, userId, chatId);
        const finalState = updateChatAfterGeneration(db, userId, chat, history, saved);
        finalize('done', {
          chat: finalState.chat,
          message: saved,
          stopped: false,
          usage: { promptEvalCount: result.promptEvalCount, evalCount: result.evalCount },
        });
      } catch (err) {
        if (finished) return;
        const isAbort = aborted || ac.signal.aborted || (err && err.name === 'AbortError');
        try {
          if (streamed) {
            const saved = saveAssistant(db, chatId, streamed, 1);
            scheduleAutoMemories(db, userId, chatId);
            const finalState = updateChatAfterGeneration(db, userId, chat, history, saved);
            if (isAbort) {
              finalize('stopped', { chat: finalState.chat, message: saved, stopped: true });
            } else {
              finalize('error', { message: friendlyError(err), chat: finalState.chat, savedMessage: saved, stopped: true });
            }
          } else if (isAbort) {
            finalize('stopped', { chat: publicChat(chat), message: null, stopped: true });
          } else {
            finalize('error', { message: friendlyError(err) });
          }
        } catch (saveErr) {
          console.error('[chat] failed to finalize generation:', saveErr && saveErr.message ? saveErr.message : String(saveErr));
          finalize('error', { message: friendlyError(err) });
        }
      }
    },
  };

  job.cancel = () => {
    if (finished) return finishedPromise;
    aborted = true;
    ac.abort();
    if (job.state === 'waiting') {
      generationQueue.removeWaiting(job);
      finalize('stopped', { chat: publicChat(chat), message: null, stopped: true });
    }
    return finishedPromise;
  };

  const onClose = () => {
    if (finished) return;
    aborted = true;
    ac.abort();
    if (job.state === 'waiting') {
      generationQueue.removeWaiting(job);
      finalize(null, null);
    }
  };
  res.on('close', onClose);

  initSse(req, res);
  if (memoryEvent) sseSend(res, 'memory', memoryEvent);
  unregister = addJob(userId, chatId, job);
  if (!generationQueue.enqueue(job)) {
    finalize('error', { message: 'The server is busy right now (generation queue is full). Please wait a moment and try again.' });
  }
}

function parseSuggestions(raw, existingSet) {
  let text = String(raw || '').trim();
  text = text.replace(/^```(?:json)?\s*/i, '').replace(/```$/i, '').trim();
  let arr = null;
  try { arr = JSON.parse(text); } catch (_) {}
  if (!Array.isArray(arr)) {
    const m = /\[[\s\S]*\]/.exec(text);
    if (m) { try { arr = JSON.parse(m[0]); } catch (_) {} }
  }
  if (!Array.isArray(arr)) {
    arr = text.split(/\r?\n+/).map((line) => line.replace(/^\s*(?:[-*]|\d+[.)])\s*/, '').trim()).filter(Boolean);
  }
  const out = [];
  const seen = new Set();
  for (const item of arr) {
    if (out.length >= 3) break;
    const str = typeof item === 'string' ? item : (item && typeof item.content === 'string' ? item.content : '');
    const valid = auth.validateMemoryContent(str);
    if (!valid.ok) continue;
    const key = normalizedMemoryKey(valid.value);
    if (seen.has(key) || (existingSet && existingSet.has(key))) continue;
    seen.add(key);
    out.push(valid.value);
  }
  return out;
}

async function suggestMemories(req, res, db, session, chat) {
  const rate = limiters.checkChatRate(session.userId);
  if (!rate.allowed) {
    throw new HttpError(429, `You are sending requests too quickly. Try again in ${rate.retryAfterSec} seconds.`, 'rate_limited', { 'Retry-After': String(rate.retryAfterSec) });
  }
  if (!generationQueue.canAccept()) {
    throw new HttpError(429, 'The server is busy right now (generation queue is full). Please wait a moment and try again.', 'queue_full');
  }
  const reversed = db.prepare('SELECT role, content FROM messages WHERE chat_id = ? ORDER BY id DESC LIMIT 12').all(chat.id);
  if (!reversed.length) throw new HttpError(400, 'Send a message in this chat first.');
  const messages = reversed.slice().reverse();
  const convo = messages.map((m) => `${m.role === 'user' ? 'User' : 'Assistant'}: ${m.content}`).join('\n\n').slice(0, 9000);
  const existing = new Set(db.prepare('SELECT content FROM memories WHERE user_id = ?').all(session.userId).map((r) => normalizedMemoryKey(r.content)));
  const instructions = [
    'You extract durable facts about the user that are worth remembering for future conversations.',
    'Return ONLY a JSON array of up to 3 short strings, for example ["Prefers TypeScript", "Works on Minecraft plugins"].',
    'Only include facts the user stated about themselves, their preferences, or their projects. Never include passwords, API keys, tokens, or other secrets.',
    'If there is nothing worth saving, return [].',
  ].join('\n');
  const payload = [
    { role: 'system', content: `${config.baseSystem}\n\n${instructions}` },
    { role: 'user', content: `Conversation so far:\n\n${convo}\n\nReturn ONLY the JSON array.` },
  ];
  const ac = new AbortController();
  let settle;
  const resultPromise = new Promise((resolve, reject) => { settle = { resolve, reject }; });
  let settled = false;
  const job = {
    state: 'waiting',
    execute: async () => {
      try {
        if (ac.signal.aborted) throw makeAbortError();
        const result = await chatLib.callOllama(payload, { signal: ac.signal });
        if (ac.signal.aborted) throw makeAbortError();
        if (!settled) { settled = true; settle.resolve(result.content); }
      } catch (err) {
        if (!settled) { settled = true; settle.reject(err); }
      }
    },
  };
  res.on('close', () => {
    if (settled || res.writableEnded) return;
    ac.abort();
    if (job.state === 'waiting') {
      generationQueue.removeWaiting(job);
      if (!settled) { settled = true; settle.reject(makeAbortError()); }
    }
  });
  if (!generationQueue.enqueue(job)) {
    throw new HttpError(429, 'The server is busy right now. Please wait a moment and try again.');
  }
  let raw;
  try {
    raw = await resultPromise;
  } catch (err) {
    if (res.writableEnded || res.destroyed) return;
    if (err && err.name === 'AbortError') throw new HttpError(499, 'Suggestion request was cancelled.');
    throw new HttpError(502, friendlyError(err));
  }
  sendJson(res, 200, { suggestions: parseSuggestions(raw, existing) });
}

function buildMarkdownExport(chat, messages) {
  const lines = [`# ${chat.title || 'New chat'}`, ''];
  lines.push(`_Exported from godcoder Web on ${new Date().toISOString()}_`);
  lines.push('');
  for (const m of messages) {
    lines.push(`## ${m.role === 'user' ? 'You' : 'godcoder'}${m.stopped ? ' _(stopped early)_' : ''}`);
    lines.push('');
    lines.push(m.content);
    lines.push('');
  }
  return lines.join('\n');
}

function validateSettingsInput(body, current) {
  const next = { ...current };
  if (Object.prototype.hasOwnProperty.call(body, 'personality_preset')) {
    if (typeof body.personality_preset !== 'string' || !Object.prototype.hasOwnProperty.call(chatLib.PRESETS, body.personality_preset)) {
      throw new HttpError(400, 'Unknown personality preset.');
    }
    next.personality_preset = body.personality_preset;
  }
  if (Object.prototype.hasOwnProperty.call(body, 'custom_instructions')) {
    if (typeof body.custom_instructions !== 'string') throw new HttpError(400, 'Custom instructions must be text.');
    const v = body.custom_instructions.replace(/\r\n/g, '\n').trim();
    if (v.length > config.maxCustomInstructions) {
      throw new HttpError(400, `Custom instructions must be ${config.maxCustomInstructions} characters or fewer.`);
    }
    next.custom_instructions = v;
  }
  if (Object.prototype.hasOwnProperty.call(body, 'call_me')) {
    if (typeof body.call_me !== 'string') throw new HttpError(400, 'Preferred name must be text.');
    const v = body.call_me.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
    if (v.length > 40) throw new HttpError(400, 'Preferred name must be 40 characters or fewer.');
    next.call_me = v;
  }
  if (Object.prototype.hasOwnProperty.call(body, 'response_length')) {
    if (typeof body.response_length !== 'string' || !Object.prototype.hasOwnProperty.call(chatLib.RESPONSE_LENGTHS, body.response_length)) {
      throw new HttpError(400, 'Response length must be short, normal, or detailed.');
    }
    next.response_length = body.response_length;
  }
  if (Object.prototype.hasOwnProperty.call(body, 'memory_enabled')) {
    const v = body.memory_enabled;
    if (typeof v === 'boolean' || v === 0 || v === 1) next.memory_enabled = v ? 1 : 0;
    else throw new HttpError(400, 'memory_enabled must be true or false.');
  }
  if (Object.prototype.hasOwnProperty.call(body, 'default_mode')) {
    if (typeof body.default_mode !== 'string' || !Object.prototype.hasOwnProperty.call(chatLib.MODES, body.default_mode)) {
      throw new HttpError(400, 'Default mode must be coding or general.');
    }
    next.default_mode = body.default_mode;
  }
  return next;
}

function saveSettings(db, userId, next) {
  const t = Date.now();
  db.prepare(`
    UPDATE settings SET personality_preset = ?, custom_instructions = ?, call_me = ?, response_length = ?, memory_enabled = ?, default_mode = ?, updated_at = ?
    WHERE user_id = ?
  `).run(next.personality_preset, next.custom_instructions, next.call_me, next.response_length, next.memory_enabled, next.default_mode, t, userId);
  return chatLib.getSettings(db, userId);
}

function buildMePayload(req, session, deviceInfo) {
  const csrfToken = session ? session.csrfToken : auth.ensureCsrfCookie(req, req.res);
  if (session) auth.setCsrfCookie(req, req.res, session.csrfToken);
  return {
    authenticated: Boolean(session),
    user: session ? { id: session.userId, username: session.username, role: session.role } : null,
    csrfToken,
    settings: session ? chatLib.getSettings(req.db, session.userId) : null,
    device: devicePublic(deviceInfo),
    config: {
      model: config.model,
      webSearchAvailable: Boolean(config.tavilyApiKey),
      lockLoginToDevice: config.lockLoginToDevice,
      contextWindow: config.contextWindow,
      defaultMode: config.defaultChatMode,
      modes: Object.keys(chatLib.MODES),
      maxMessageChars: config.maxMessageChars,
      maxMemoryChars: config.maxMemoryChars,
      maxMemories: config.maxMemories,
      maxCustomInstructions: config.maxCustomInstructions,
    },
    queue: generationQueue.stats(),
  };
}

async function handleSignup(req, res, db) {
  const ipCheck = limiters.checkSignupIp(clientIp(req));
  if (!ipCheck.allowed) {
    throw new HttpError(429, `Too many signups from this address. Try again in ${ipCheck.retryAfterSec} seconds.`, 'rate_limited', { 'Retry-After': String(ipCheck.retryAfterSec) });
  }
  const body = await readJson(req);
  const u = auth.validateUsername(body.username);
  if (!u.ok) throw new HttpError(400, u.error);
  const p = auth.validatePassword(body.password);
  if (!p.ok) throw new HttpError(400, p.error);
  const username = u.value;
  const deviceInfo = req.deviceInfo;
  let device = deviceInfo.device;

  function checkDeviceBound() {
    device = db.prepare('SELECT * FROM devices WHERE id = ?').get(device.id) || device;
    if (device.is_exempt) return;
    const bound = db.prepare('SELECT id FROM users WHERE device_id = ? LIMIT 1').get(device.id);
    if (bound) {
      throw new HttpError(409, 'This device is already linked to an account. Only one account is allowed per device; an admin can unbind this device or exempt it using the admin CLI.', 'device_bound');
    }
  }
  checkDeviceBound();
  const existing = db.prepare('SELECT id FROM users WHERE username = ?').get(username);
  if (existing) throw new HttpError(409, 'That username is already taken.', 'username_taken');

  const passwordHash = await auth.hashPassword(p.value);
  // Re-check after the async hash to close races on the same device/username.
  checkDeviceBound();
  const existingAgain = db.prepare('SELECT id FROM users WHERE username = ?').get(username);
  if (existingAgain) throw new HttpError(409, 'That username is already taken.', 'username_taken');

  const t = Date.now();
  let info;
  try {
    info = db.prepare(`
      INSERT INTO users (username, password_hash, status, role, device_id, created_at, last_login_at)
      VALUES (?, ?, 'active', 'user', ?, ?, ?)
    `).run(username, passwordHash, device.id, t, t);
  } catch (err) {
    if (/UNIQUE/i.test(String(err && err.message))) throw new HttpError(409, 'That username is already taken.', 'username_taken');
    throw err;
  }
  const userId = Number(info.lastInsertRowid);
  db.prepare('UPDATE devices SET bound_user_id = COALESCE(bound_user_id, ?) WHERE id = ?').run(userId, device.id);
  const settings = chatLib.getSettings(db, userId);
  const session = auth.createSession(req, res, db, userId, device.id);
  sendJson(res, 201, {
    authenticated: true,
    user: { id: userId, username, role: 'user' },
    csrfToken: session.csrfToken,
    settings,
    device: devicePublic({ ...deviceInfo, device }),
  });
}

async function handleLogin(req, res, db) {
  const ipCheck = limiters.checkLoginIp(clientIp(req));
  if (!ipCheck.allowed) {
    throw new HttpError(429, `Too many login attempts from this address. Try again in ${ipCheck.retryAfterSec} seconds.`, 'rate_limited', { 'Retry-After': String(ipCheck.retryAfterSec) });
  }
  const body = await readJson(req);
  if (typeof body.username !== 'string' || typeof body.password !== 'string' || !body.username.trim() || !body.password) {
    throw new HttpError(400, 'Username and password are required.');
  }
  const username = body.username.trim().toLowerCase();
  const password = body.password;
  const locked = limiters.loginLockState(username);
  if (locked.locked) {
    throw new HttpError(429, `Too many failed login attempts. This account is temporarily locked; try again in ${locked.retryAfterSec} seconds.`, 'login_locked', { 'Retry-After': String(locked.retryAfterSec) });
  }
  const userRow = db.prepare('SELECT * FROM users WHERE username = ?').get(username);
  if (!userRow) {
    // Equalize timing for unknown usernames.
    const dummyHash = await auth.hashPassword(auth.randomToken());
    await auth.verifyPassword(dummyHash, password);
    const fail = limiters.recordLoginFailure(username);
    if (fail.locked) {
      throw new HttpError(429, `Too many failed login attempts. This account is temporarily locked; try again in ${fail.retryAfterSec} seconds.`, 'login_locked', { 'Retry-After': String(fail.retryAfterSec) });
    }
    throw new HttpError(401, 'Incorrect username or password.', 'bad_credentials');
  }
  const ok = await auth.verifyPassword(userRow.password_hash, password);
  if (!ok) {
    const fail = limiters.recordLoginFailure(username);
    if (fail.locked) {
      throw new HttpError(429, `Too many failed login attempts. This account is temporarily locked; try again in ${fail.retryAfterSec} seconds.`, 'login_locked', { 'Retry-After': String(fail.retryAfterSec) });
    }
    throw new HttpError(401, 'Incorrect username or password.', 'bad_credentials');
  }
  if (userRow.status !== 'active') {
    throw new HttpError(403, 'This account has been disabled.', 'account_disabled');
  }
  if (config.lockLoginToDevice && userRow.device_id !== req.deviceInfo.device.id) {
    throw new HttpError(403, 'This account is locked to its original device (LOCK_LOGIN_TO_DEVICE=true). Use the original device or ask an admin to unbind it.', 'device_locked');
  }
  limiters.clearLoginFailures(username);
  const t = Date.now();
  db.prepare('UPDATE users SET last_login_at = ? WHERE id = ?').run(t, userRow.id);
  const settings = chatLib.getSettings(db, userRow.id);
  const session = auth.createSession(req, res, db, userRow.id, req.deviceInfo.device.id);
  sendJson(res, 200, {
    authenticated: true,
    user: { id: userRow.id, username: userRow.username, role: userRow.role },
    csrfToken: session.csrfToken,
    settings,
    device: devicePublic(req.deviceInfo),
  });
}

async function cancelChatJobs(userId, chatId, timeoutMs = 3000) {
  const key = `${userId}:${chatId}`;
  const set = runningJobs.get(key);
  if (!set || !set.size) return 0;
  const jobs = [...set];
  const waits = jobs.map((job) => (typeof job.cancel === 'function' ? job.cancel() : Promise.resolve()));
  await Promise.race([
    Promise.allSettled(waits),
    new Promise((resolve) => setTimeout(resolve, timeoutMs)),
  ]);
  return jobs.length;
}

async function handleApiRequest(req, res, db) {
  const url = new URL(req.url, 'http://127.0.0.1');
  const pathname = url.pathname;
  const method = req.method || 'GET';
  res.setHeader('Cache-Control', 'no-store');

  const session = auth.getSession(req, db);
  const deviceInfo = await auth.resolveDevice(req, res, db);
  req.session = session;
  req.deviceInfo = deviceInfo;
  req.db = db;
  req.res = res;

  if (!['GET', 'HEAD', 'OPTIONS'].includes(method)) {
    if (!auth.csrfValid(req, session)) {
      throw new HttpError(403, 'CSRF validation failed. Refresh the page and try again.', 'csrf');
    }
  }

  if (pathname === '/api/me' && method === 'GET') {
    return sendJson(res, 200, buildMePayload(req, session, deviceInfo));
  }

  if (pathname === '/api/auth/signup' && method === 'POST') {
    return handleSignup(req, res, db);
  }
  if (pathname === '/api/auth/login' && method === 'POST') {
    return handleLogin(req, res, db);
  }
  if (pathname === '/api/auth/logout' && method === 'POST') {
    if (session) auth.destroySession(req, res, db, session);
    const csrfToken = auth.rotateCsrfCookie(req, res);
    return sendJson(res, 200, { ok: true, csrfToken });
  }

  const authed = requireAuth(req);

  if (pathname === '/api/queue' && method === 'GET') {
    return sendJson(res, 200, { queue: generationQueue.stats() });
  }

  if (pathname === '/api/vision/analyze' && method === 'POST') {
    const rate = limiters.checkVisionRate(authed.userId);
    if (!rate.allowed) {
      throw new HttpError(429, `Vision rate limit reached. Try again in ${rate.retryAfterSec}s.`, 'rate_limit', { 'Retry-After': String(rate.retryAfterSec) });
    }
    const body = await readJson(req, 16 * 1024 * 1024);
    const image = parseBase64Image(body.image);
    const prompt = typeof body.prompt === 'string'
      ? body.prompt.replace(/\s+/g, ' ').trim().slice(0, 4000)
      : 'Describe this image accurately and clearly.';
    initSse(req, res);
    const ac = new AbortController();
    let finished = false;
    const chatId = parseId(String(req.headers['x-chat-id'] || ''));
    const onClose = () => ac.abort();
    res.on('close', onClose);
    const result = await chatLib.callOllamaVision(prompt, [image.compact], {
      signal: ac.signal,
      onDelta: (piece) => { if (!finished) sseSend(res, 'delta', { text: piece }); },
    }).catch((err) => {
      finished = true;
      sseSend(res, 'error', { message: err && err.message ? err.message : 'Vision analysis failed.' });
      res.end();
      return null;
    });
    if (!result) return;
    finished = true;
    if (chatId) {
      const chat = getOwnedChat(db, String(chatId), authed.userId);
      const t = Date.now();
      db.prepare('INSERT INTO messages (chat_id, role, content, stopped, created_at) VALUES (?, ?, ?, 0, ?)').run(chat.id, 'user', prompt, t);
      saveAssistant(db, chat.id, result.content, 0);
      db.prepare('UPDATE chats SET updated_at = ? WHERE id = ? AND user_id = ?').run(t, chat.id, authed.userId);
    }
    sseSend(res, 'done', { content: result.content, model: config.visionModel });
    res.end();
  }

  if (pathname === '/api/archive/extract' && method === 'POST') {
    const rate = limiters.checkArchiveRate(authed.userId);
    if (!rate.allowed) {
      throw new HttpError(429, `Archive rate limit reached. Try again in ${rate.retryAfterSec}s.`, 'rate_limit', { 'Retry-After': String(rate.retryAfterSec) });
    }
    const uploadName = String(req.headers['x-archive-name'] || '').replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 255);
    if (!uploadName) throw new HttpError(400, 'X-Archive-Name header is required.');
    let buffer;
    try { buffer = await readArchive(req); }
    catch (err) { throw err instanceof HttpError ? err : new HttpError(400, 'Could not read archive upload.'); }
    let result;
    try {
      result = await archiveSandbox.extractArchive(buffer, uploadName);
    } catch (err) {
      if (err instanceof archiveSandbox.ArchiveLimitError) {
        throw new HttpError(413, err.message, 'archive_limit');
      }
      throw new HttpError(400, 'The archive could not be opened safely.', 'archive_invalid');
    }
    try {
      return sendJson(res, 200, {
        ok: true,
        format: result.type,
        fileCount: result.fileCount,
        bytesExtracted: result.bytesExtracted,
        maxExtractedBytes: archiveSandbox.LIMITS.maxExtractedBytes,
      });
    } finally {
      await result.cleanup();
    }
  }

  if (pathname === '/api/sandbox/run' && method === 'POST') {
    const rate = limiters.checkSandboxRate(authed.userId);
    if (!rate.allowed) {
      throw new HttpError(429, `Sandbox rate limit reached. Try again in ${rate.retryAfterSec}s.`, 'rate_limit', { 'Retry-After': String(rate.retryAfterSec) });
    }
    const body = await readJson(req);
    const code = typeof body.code === 'string' ? body.code : '';
    try {
      const result = await codeSandbox.runSandboxed(code);
      return sendJson(res, 200, result);
    } catch (err) {
      if (err instanceof codeSandbox.SandboxLimitError) {
        throw new HttpError(413, err.message, 'sandbox_limit');
      }
      throw err;
    }
  }

  if (pathname === '/api/settings' && method === 'GET') {
    return sendJson(res, 200, { settings: chatLib.getSettings(db, authed.userId) });
  }
  if (pathname === '/api/settings' && method === 'PUT') {
    const body = await readJson(req);
    const current = chatLib.getSettings(db, authed.userId);
    const next = validateSettingsInput(body, current);
    const settings = saveSettings(db, authed.userId, next);
    return sendJson(res, 200, { settings });
  }

  // Chats
  if (pathname === '/api/chats' && method === 'GET') {
    const q = (url.searchParams.get('q') || '').trim().slice(0, 100);
    let rows;
    if (q) {
      const like = `%${q.replace(/[\\%_]/g, (c) => '\\' + c)}%`;
      rows = db.prepare(`
        SELECT c.id, c.title, c.web_search, c.mode, c.created_at, c.updated_at
        FROM chats c
        WHERE c.user_id = ? AND (
          c.title LIKE ? ESCAPE '\\' OR
          EXISTS (SELECT 1 FROM messages m WHERE m.chat_id = c.id AND m.content LIKE ? ESCAPE '\\')
        )
        ORDER BY c.updated_at DESC, c.id DESC
        LIMIT 200
      `).all(authed.userId, like, like);
    } else {
      rows = db.prepare(`
        SELECT id, title, web_search, mode, created_at, updated_at
        FROM chats WHERE user_id = ?
        ORDER BY updated_at DESC, id DESC
        LIMIT 200
      `).all(authed.userId);
    }
    return sendJson(res, 200, { chats: rows.map(publicChat) });
  }
  if (pathname === '/api/chats' && method === 'POST') {
    const body = await readJson(req);
    const webSearch = body && Object.prototype.hasOwnProperty.call(body, 'web_search')
      ? (body.web_search === true || body.web_search === 1 || body.web_search === '1' ? 1 : 0)
      : 1;
    const settings = chatLib.getSettings(db, authed.userId);
    const mode = body && Object.prototype.hasOwnProperty.call(body, 'mode') && body.mode !== undefined
      ? parseChatMode(body.mode)
      : chatLib.normalizeMode(settings.default_mode || config.defaultChatMode);
    const t = Date.now();
    const info = db.prepare('INSERT INTO chats (user_id, title, web_search, mode, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(authed.userId, 'New chat', webSearch, mode, t, t);
    const chat = db.prepare('SELECT id, title, web_search, mode, created_at, updated_at FROM chats WHERE id = ? AND user_id = ?')
      .get(Number(info.lastInsertRowid), authed.userId);
    const excess = db.prepare(`
      SELECT id FROM chats WHERE user_id = ?
      ORDER BY updated_at DESC, id DESC
      LIMIT -1 OFFSET 5
    `).all(authed.userId);
    for (const old of excess) {
      db.prepare('DELETE FROM chats WHERE id = ? AND user_id = ?').run(old.id, authed.userId);
    }
    return sendJson(res, 201, { chat: publicChat(chat) });
  }

  let m = /^\/api\/chats\/([^/]+)$/.exec(pathname);
  if (m) {
    const chat = getOwnedChat(db, m[1], authed.userId);
    if (method === 'GET') {
      return sendJson(res, 200, { chat: publicChat(chat), messages: loadMessages(db, chat.id) });
    }
    if (method === 'PATCH') {
      const body = await readJson(req);
      let title = chat.title;
      let webSearch = chat.web_search ? 1 : 0;
      let mode = chatLib.normalizeMode(chat.mode);
      let changed = false;
      if (Object.prototype.hasOwnProperty.call(body, 'title')) {
        if (typeof body.title !== 'string') throw new HttpError(400, 'Title must be text.');
        const v = body.title.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
        if (!v) throw new HttpError(400, 'Title cannot be empty.');
        if (v.length > 80) throw new HttpError(400, 'Title must be 80 characters or fewer.');
        title = v;
        changed = true;
      }
      if (Object.prototype.hasOwnProperty.call(body, 'web_search')) {
        const v = body.web_search;
        if (v === true || v === 1 || v === '1') webSearch = 1;
        else if (v === false || v === 0 || v === '0') webSearch = 0;
        else throw new HttpError(400, 'web_search must be true or false.');
        changed = true;
      }
      if (Object.prototype.hasOwnProperty.call(body, 'mode')) {
        mode = parseChatMode(body.mode);
        changed = true;
      }
      if (!changed) throw new HttpError(400, 'Nothing to update.');
      db.prepare('UPDATE chats SET title = ?, web_search = ?, mode = ? WHERE id = ? AND user_id = ?').run(title, webSearch, mode, chat.id, authed.userId);
      const updated = db.prepare('SELECT id, title, web_search, mode, created_at, updated_at FROM chats WHERE id = ? AND user_id = ?').get(chat.id, authed.userId);
      return sendJson(res, 200, { chat: publicChat(updated) });
    }
    if (method === 'DELETE') {
      await cancelChatJobs(authed.userId, chat.id);
      const info = db.prepare('DELETE FROM chats WHERE id = ? AND user_id = ?').run(chat.id, authed.userId);
      if (!info.changes) throw new HttpError(404, 'Chat not found.');
      return sendJson(res, 200, { ok: true });
    }
  }

  m = /^\/api\/chats\/([^/]+)\/export$/.exec(pathname);
  if (m && method === 'GET') {
    const chat = getOwnedChat(db, m[1], authed.userId);
    const messages = loadMessages(db, chat.id);
    const md = buildMarkdownExport(chat, messages);
    const slug = String(chat.title || 'chat').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || `chat-${chat.id}`;
    const filename = `godcoder-${slug}.md`;
    const body = Buffer.from(md, 'utf8');
    res.writeHead(200, {
      'Content-Type': 'text/markdown; charset=utf-8',
      'Content-Disposition': `attachment; filename="${filename}"; filename*=UTF-8''${encodeURIComponent(filename)}`,
      'Content-Length': body.length,
      'Cache-Control': 'no-store',
    });
    return res.end(body);
  }

  m = /^\/api\/chats\/([^/]+)\/messages$/.exec(pathname);
  if (m && method === 'POST') {
    const chat = getOwnedChat(db, m[1], authed.userId);
    const body = await readJson(req);
    const content = validateMessageContent(body.content);
    const rate = limiters.checkChatRate(authed.userId);
    if (!rate.allowed) {
      throw new HttpError(429, `You are sending messages too quickly. Try again in ${rate.retryAfterSec} seconds.`, 'rate_limited', { 'Retry-After': String(rate.retryAfterSec) });
    }
    if (!generationQueue.canAccept()) {
      throw new HttpError(429, 'The server is busy right now (generation queue is full). Please wait a moment and try again.', 'queue_full');
    }
    const t = Date.now();
    db.prepare('INSERT INTO messages (chat_id, role, content, stopped, created_at) VALUES (?, ?, ?, 0, ?)').run(chat.id, 'user', content, t);
    db.prepare('UPDATE chats SET updated_at = ? WHERE id = ? AND user_id = ?').run(t, chat.id, authed.userId);
    const memoryEvent = captureRemember(db, authed.userId, content);
    const history = loadMessages(db, chat.id);
    return runChatGeneration(req, res, db, authed, { chat, history, memoryEvent });
  }

  m = /^\/api\/chats\/([^/]+)\/regenerate$/.exec(pathname);
  if (m && method === 'POST') {
    const chat = getOwnedChat(db, m[1], authed.userId);
    const rate = limiters.checkChatRate(authed.userId);
    if (!rate.allowed) {
      throw new HttpError(429, `You are sending messages too quickly. Try again in ${rate.retryAfterSec} seconds.`, 'rate_limited', { 'Retry-After': String(rate.retryAfterSec) });
    }
    let messages = loadMessages(db, chat.id);
    if (!messages.length) throw new HttpError(400, 'Nothing to regenerate yet.');
    if (!generationQueue.canAccept()) {
      throw new HttpError(429, 'The server is busy right now (generation queue is full). Please wait a moment and try again.', 'queue_full');
    }
    const last = messages[messages.length - 1];
    if (last.role === 'assistant') {
      db.prepare('DELETE FROM messages WHERE id = ? AND chat_id = ?').run(last.id, chat.id);
      messages = messages.slice(0, -1);
    }
    if (!messages.some((msg) => msg.role === 'user')) throw new HttpError(400, 'There is no user message to answer.');
    const t = Date.now();
    db.prepare('UPDATE chats SET updated_at = ? WHERE id = ? AND user_id = ?').run(t, chat.id, authed.userId);
    return runChatGeneration(req, res, db, authed, { chat, history: messages, memoryEvent: null });
  }

  m = /^\/api\/chats\/([^/]+)\/edit-last$/.exec(pathname);
  if (m && method === 'POST') {
    const chat = getOwnedChat(db, m[1], authed.userId);
    const body = await readJson(req);
    const content = validateMessageContent(body.content);
    const rate = limiters.checkChatRate(authed.userId);
    if (!rate.allowed) {
      throw new HttpError(429, `You are sending messages too quickly. Try again in ${rate.retryAfterSec} seconds.`, 'rate_limited', { 'Retry-After': String(rate.retryAfterSec) });
    }
    let messages = loadMessages(db, chat.id);
    let lastUserIdx = -1;
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i].role === 'user') { lastUserIdx = i; break; }
    }
    if (lastUserIdx < 0) throw new HttpError(404, 'There is no message to edit.');
    if (!generationQueue.canAccept()) {
      throw new HttpError(429, 'The server is busy right now (generation queue is full). Please wait a moment and try again.', 'queue_full');
    }
    const lastUserId = messages[lastUserIdx].id;
    db.prepare('DELETE FROM messages WHERE chat_id = ? AND id > ?').run(chat.id, lastUserId);
    db.prepare('UPDATE messages SET content = ?, stopped = 0 WHERE id = ? AND chat_id = ?').run(content, lastUserId, chat.id);
    const t = Date.now();
    db.prepare('UPDATE chats SET updated_at = ? WHERE id = ? AND user_id = ?').run(t, chat.id, authed.userId);
    messages = messages.slice(0, lastUserIdx + 1).map((msg) => (msg.id === lastUserId ? { ...msg, content } : msg));
    return runChatGeneration(req, res, db, authed, { chat, history: messages, memoryEvent: null });
  }

  m = /^\/api\/chats\/([^/]+)\/stop$/.exec(pathname);
  if (m && method === 'POST') {
    const chat = getOwnedChat(db, m[1], authed.userId);
    const stopped = await cancelChatJobs(authed.userId, chat.id);
    return sendJson(res, 200, { ok: true, stopped });
  }

  // Memories
  if (pathname === '/api/memories' && method === 'GET') {
    const memories = db.prepare('SELECT id, content, created_at, updated_at FROM memories WHERE user_id = ? ORDER BY updated_at DESC, id DESC')
      .all(authed.userId);
    return sendJson(res, 200, { memories, maxMemories: config.maxMemories, maxMemoryChars: config.maxMemoryChars, memory_enabled: chatLib.getSettings(db, authed.userId).memory_enabled });
  }
  if (pathname === '/api/memories' && method === 'POST') {
    const body = await readJson(req);
    const valid = auth.validateMemoryContent(body.content);
    if (!valid.ok) throw new HttpError(400, valid.error);
    const dup = findDuplicateMemory(db, authed.userId, valid.value);
    if (dup) throw new HttpError(409, 'That fact is already in memory.', 'duplicate');
    const countRow = db.prepare('SELECT COUNT(*) AS n FROM memories WHERE user_id = ?').get(authed.userId);
    if (countRow.n >= config.maxMemories) {
      throw new HttpError(400, `Memory is full (${config.maxMemories} facts maximum). Delete one first.`);
    }
    const t = Date.now();
    const info = db.prepare('INSERT INTO memories (user_id, content, created_at, updated_at) VALUES (?, ?, ?, ?)').run(authed.userId, valid.value, t, t);
    const memory = db.prepare('SELECT id, content, created_at, updated_at FROM memories WHERE id = ? AND user_id = ?').get(Number(info.lastInsertRowid), authed.userId);
    return sendJson(res, 201, { memory });
  }
  if (pathname === '/api/memories' && method === 'DELETE') {
    const info = db.prepare('DELETE FROM memories WHERE user_id = ?').run(authed.userId);
    return sendJson(res, 200, { ok: true, deleted: Number(info.changes) });
  }
  if (pathname === '/api/memories/suggest' && method === 'POST') {
    const body = await readJson(req);
    if (body.chatId === undefined || body.chatId === null) throw new HttpError(400, 'chatId is required.');
    const chat = getOwnedChat(db, String(body.chatId), authed.userId);
    return suggestMemories(req, res, db, authed, chat);
  }
  m = /^\/api\/memories\/([^/]+)$/.exec(pathname);
  if (m && (method === 'PATCH' || method === 'DELETE')) {
    const id = parseId(m[1]);
    if (!id) throw new HttpError(404, 'Memory not found.');
    const existing = db.prepare('SELECT id, content, created_at, updated_at FROM memories WHERE id = ? AND user_id = ?').get(id, authed.userId);
    if (!existing) throw new HttpError(404, 'Memory not found.');
    if (method === 'DELETE') {
      db.prepare('DELETE FROM memories WHERE id = ? AND user_id = ?').run(id, authed.userId);
      return sendJson(res, 200, { ok: true });
    }
    const body = await readJson(req);
    const valid = auth.validateMemoryContent(body.content);
    if (!valid.ok) throw new HttpError(400, valid.error);
    const dup = findDuplicateMemory(db, authed.userId, valid.value, id);
    if (dup) throw new HttpError(409, 'That fact is already in memory.', 'duplicate');
    const t = Date.now();
    db.prepare('UPDATE memories SET content = ?, updated_at = ? WHERE id = ? AND user_id = ?').run(valid.value, t, id, authed.userId);
    const memory = db.prepare('SELECT id, content, created_at, updated_at FROM memories WHERE id = ? AND user_id = ?').get(id, authed.userId);
    return sendJson(res, 200, { memory });
  }

  throw new HttpError(404, 'Not found.');
}

function serveStatic(req, res, pathname) {
  if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(405, 'Method not allowed.');
  let decoded;
  try { decoded = decodeURIComponent(pathname); }
  catch (_) { throw new HttpError(400, 'Bad path.'); }
  if (decoded.includes('\0')) throw new HttpError(400, 'Bad path.');
  const rel = decoded === '/' ? '/index.html' : decoded;
  const filePath = path.resolve(config.publicDir, '.' + rel);
  if (!filePath.startsWith(config.publicDir + path.sep)) throw new HttpError(404, 'Not found.');
  let stat;
  try { stat = fs.statSync(filePath); } catch (_) { throw new HttpError(404, 'Not found.'); }
  if (!stat.isFile()) throw new HttpError(404, 'Not found.');
  const ext = path.extname(filePath).toLowerCase();
  const type = MIME[ext] || 'application/octet-stream';
  res.writeHead(200, {
    'Content-Type': type,
    'Content-Length': stat.size,
    'Cache-Control': ext === '.html' ? 'no-cache' : 'public, max-age=300',
  });
  if (req.method === 'HEAD') return res.end();
  const stream = fs.createReadStream(filePath);
  stream.on('error', () => { try { res.destroy(); } catch (_) {} });
  stream.pipe(res);
}

function createRequestHandler(db) {
  return async function onRequest(req, res) {
    setSecurityHeaders(req, res);
    try {
      const url = new URL(req.url, 'http://127.0.0.1');
      if (url.pathname === '/healthz' && req.method === 'GET') {
        return sendJson(res, 200, { ok: true, queue: generationQueue.stats() });
      }
      if (url.pathname.startsWith('/api/')) {
        return await handleApiRequest(req, res, db);
      }
      return serveStatic(req, res, url.pathname);
    } catch (err) {
      if (res.headersSent) {
        if (!res.writableEnded) { try { res.end(); } catch (_) {} }
        return;
      }
      if (err instanceof HttpError) {
        return sendJson(res, err.status, { error: err.message, code: err.code || undefined }, err.headers || {});
      }
      console.error('[server] request failed:', err && err.message ? err.message : String(err));
      return sendJson(res, 500, { error: 'Internal server error.' });
    }
  };
}

module.exports = {
  createRequestHandler,
  generationQueue,
  runningJobs,
};
