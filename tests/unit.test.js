'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

// Use deterministic config for in-process unit tests; never print secrets.
process.env.SESSION_SECRET = process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex');
process.env.TAVILY_API_KEY = '';
process.env.TAILSCALE_FQDN = '';
process.env.LOCK_LOGIN_TO_DEVICE = 'false';

const config = require('../lib/config');
const chatLib = require('../lib/chat');
const authLib = require('../lib/auth');
const mock = require('./mock-ollama');
const archiveSandbox = require('../lib/archive-sandbox');

let passed = 0;
async function test(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`  ok - ${name}`);
  } catch (err) {
    console.error(`  FAIL - ${name}`);
    throw err;
  }
}

(async () => {
  console.log('unit tests');

  await test('base system prompt is the required Author string', () => {
    assert.equal(
      config.baseSystem,
      'Author: JackXtop. You are a fast, precise coding agent. Use your own knowledge first, search for factual or current information instead of guessing, make small working edits, cite real source URLs when search is used, and keep going until the task is done.'
    );
    const prompt = chatLib.buildSystemPrompt({ settings: chatLib.defaultSettings(), memories: [] });
    assert.ok(prompt.startsWith(config.baseSystem));
  });

  await test('system prompt order: base -> personality -> memory -> search', () => {
    const prompt = chatLib.buildSystemPrompt({
      settings: {
        personality_preset: 'minecraft_helper',
        custom_instructions: 'CUSTOM_MARKER prefer clear examples',
        call_me: 'CAPTAIN_MARKER',
        response_length: 'detailed',
        memory_enabled: 1,
      },
      memories: [{ content: 'MEMORY_MARKER likes Paper plugins' }],
      searchContext: 'SEARCH_MARKER instructions and results',
    });
    const iBase = prompt.indexOf(config.baseSystem);
    const iPreset = prompt.indexOf('Minecraft Paper plugin development assistant');
    const iCustom = prompt.indexOf('CUSTOM_MARKER');
    const iCall = prompt.indexOf('CAPTAIN_MARKER');
    const iLen = prompt.indexOf('Response length: detailed');
    const iMem = prompt.indexOf('MEMORY_MARKER');
    const iSearch = prompt.indexOf('SEARCH_MARKER');
    assert.equal(iBase, 0);
    for (const idx of [iPreset, iCustom, iCall, iLen, iMem, iSearch]) assert.ok(idx > 0, 'missing marker');
    assert.ok(iPreset < iCustom && iCustom < iCall && iCall < iLen);
    assert.ok(iLen < iMem && iMem < iSearch);
  });

  await test('memory disabled or absent is not injected; max 20 facts enforced', () => {
    const settings = { ...chatLib.defaultSettings(), memory_enabled: 0 };
    const prompt = chatLib.buildSystemPrompt({ settings, memories: [{ content: 'hidden fact' }] });
    assert.ok(!prompt.includes('hidden fact'));
    const many = Array.from({ length: 30 }, (_, i) => ({ content: `fact-${i + 1}` }));
    const p2 = chatLib.buildSystemPrompt({ settings: { ...chatLib.defaultSettings(), memory_enabled: 1 }, memories: many });
    const injected = p2.split('\n').filter((l) => l.startsWith('- fact-'));
    assert.equal(injected.length, 20);
    assert.ok(!p2.includes('- fact-21'));
  });

  await test('trimMessagesForContext keeps system prompt and newest messages within budget', () => {
    const system = config.baseSystem;
    const hugeHistory = [];
    for (let i = 0; i < 500; i++) {
      hugeHistory.push({ role: i % 2 === 0 ? 'user' : 'assistant', content: `turn-${i} ` + 'x'.repeat(900) });
    }
    hugeHistory.push({ role: 'user', content: 'LATEST_MESSAGE_MARKER' });
    const trimmed = chatLib.trimMessagesForContext(system, hugeHistory);
    assert.equal(trimmed[0].role, 'system');
    assert.equal(trimmed[0].content, system);
    assert.equal(trimmed[trimmed.length - 1].content, 'LATEST_MESSAGE_MARKER');
    assert.ok(trimmed.length < hugeHistory.length + 1);
    assert.ok(!trimmed.some((m) => m.content.includes('turn-0 ')));
    // Never starts the kept history with an orphaned assistant turn.
    if (trimmed.length > 1) assert.equal(trimmed[1].role, 'user');
    const total = trimmed.slice(1).reduce((sum, m) => sum + chatLib.estimateTokens(m.content) + 8, 0);
    assert.ok(total <= config.contextWindow - config.outputReserveTokens, 'history fits context budget');
    // Even an oversized system prompt is never dropped; history may be emptied to keep base rules.
    const oversized = 's'.repeat(config.contextWindow * 4);
    const only = chatLib.trimMessagesForContext(oversized, [{ role: 'user', content: 'newest' }]);
    assert.equal(only.length, 1);
    assert.equal(only[0].role, 'system');
    assert.equal(only[0].content, oversized);
  });

  await test('large context window default and mode-specific prompts include identity, safety, and HTML5/Java guidance', () => {
    // 32768 = qwen2.5 native max. The model swap to godcoder-7b made the old
    // 131072 impossible: a 128K KV cache alone exceeds this machine's 8 GB VRAM.
    assert.equal(config.contextWindow, 32768);
    assert.ok(config.outputReserveTokens >= 3072);
    assert.ok(chatLib.MODES.coding && chatLib.MODES.general);

    const coding = chatLib.buildSystemPrompt({ settings: chatLib.defaultSettings(), mode: 'coding' });
    assert.equal(coding.indexOf(config.baseSystem), 0);
    assert.ok(coding.indexOf(config.identityLine) === config.baseSystem.length + 2, 'identity follows base prompt');
    assert.match(coding, /created by Jack Scott/);
    assert.match(coding, /model name are godcoder|model name is godcoder/i);
    assert.match(coding, /HTML5 editing/);
    assert.match(coding, /Java editing/);
    assert.match(coding, /explicit sexual content or sexual roleplay/);
    assert.match(coding, /Do not include minors in sexual or romantic roleplay/);
    assert.match(coding, /never use inline event handler attributes/);
    assert.match(coding, /addEventListener/);

    const general = chatLib.buildSystemPrompt({ settings: chatLib.defaultSettings(), mode: 'general' });
    assert.equal(general.indexOf(config.generalSystem), 0);
    assert.match(general, /created by Jack Scott/);
    assert.match(general, /model name is godcoder/);
    assert.match(general, /General mode \(non-coding\)/);
    assert.match(general, /explicit sexual content or sexual roleplay/);
    assert.match(general, /Do not include minors in sexual or romantic roleplay/);
    assert.ok(!general.includes('You are a fast, precise coding agent.'));
    assert.ok(!general.includes('HTML5 editing:'));
    assert.ok(!general.includes('Java editing:'));

    // General mode keeps personality -> memory -> search order after its own base prompt.
    const p = chatLib.buildSystemPrompt({
      settings: { ...chatLib.defaultSettings(), personality_preset: 'concise' },
      memories: [{ content: 'MEMORY_MARKER' }],
      searchContext: 'SEARCH_MARKER',
      mode: 'general',
    });
    const iBase = p.indexOf(config.generalSystem);
    const iPreset = p.indexOf('Be concise and direct.');
    const iMem = p.indexOf('MEMORY_MARKER');
    const iSearch = p.indexOf('SEARCH_MARKER');
    assert.equal(iBase, 0);
    assert.ok(iPreset > iBase && iMem > iPreset && iSearch > iMem);
  });

  await test('callOllama sends num_ctx option without overriding Modelfile sampling', async () => {
    assert.equal(config.contextWindow, 32768);
    const server = require('node:http').createServer(async (req, res) => {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      const body = JSON.parse(raw);
      // Echo back the options we received so the assertion can inspect them.
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
      res.write(JSON.stringify({ message: { role: 'assistant', content: JSON.stringify(body.options || null) }, done: false }) + '\n');
      res.write(JSON.stringify({ message: { role: 'assistant', content: '' }, done: true, done_reason: 'stop', prompt_eval_count: 1, eval_count: 1 }) + '\n');
      res.end();
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    const originalUrl = config.ollamaUrl;
    config.ollamaUrl = `http://127.0.0.1:${port}`;
    try {
      const result = await chatLib.callOllama([{ role: 'user', content: 'hi' }]);
      const sent = JSON.parse(result.content);
      assert.deepEqual(sent, { num_ctx: 32768 });
    } finally {
      config.ollamaUrl = originalUrl;
      await new Promise((resolve) => server.close(resolve));
    }
  });

  await test('archive sandbox uses a 5 GiB extracted limit and blocks unsafe names/formats', () => {
    assert.equal(archiveSandbox.LIMITS.maxExtractedBytes, 5 * 1024 * 1024 * 1024);
    assert.equal(archiveSandbox.LIMITS.maxCompressedBytes, 1024 * 1024 * 1024);
    assert.equal(archiveSandbox.LIMITS.maxPerFileBytes, 1024 * 1024 * 1024);
    assert.equal(archiveSandbox.LIMITS.maxFiles, 100000);
    assert.equal(archiveSandbox.LIMITS.maxDepth, 32);
    assert.equal(archiveSandbox.safeArchiveName('project.zip').type, 'zip');
    assert.equal(archiveSandbox.safeArchiveName('project.7z').type, '7z');
    assert.equal(archiveSandbox.safeArchiveName('project.tar.gz').type, 'tar.gz');
    assert.throws(() => archiveSandbox.safeArchiveName('project.exe'), /not supported/i);
    assert.throws(() => archiveSandbox.safeArchiveName(''), /invalid/i);
  });

  await test('defaults include chat modes and normalize invalid values to general', () => {
    const d = chatLib.defaultSettings();
    assert.equal(d.default_mode, 'general');
    assert.equal(chatLib.normalizeMode('general'), 'general');
    assert.equal(chatLib.normalizeMode('coding'), 'coding');
    assert.equal(chatLib.normalizeMode('nonsense'), 'general');
    assert.equal(chatLib.normalizeSettings({ default_mode: 'general' }).default_mode, 'general');
    assert.equal(chatLib.normalizeSettings({ default_mode: 'bogus' }).default_mode, 'general');
  });

  await test('auto title and remember parsing', () => {
    assert.equal(chatLib.autoTitleFromText('How do I center a div in CSS?'), 'How do I center a div in CSS?');
    assert.equal(chatLib.autoTitleFromText('one two three four five six seven eight nine ten eleven'), 'one two three four five six seven eight nine…');
    assert.ok(chatLib.autoTitleFromText('a '.repeat(40)).length <= 49);
    assert.equal(chatLib.autoTitleFromText('```js\nconst x = 1;\n```'), 'New chat');
    assert.equal(chatLib.parseRememberCommand('remember I prefer tabs over spaces'), 'I prefer tabs over spaces');
    assert.equal(chatLib.parseRememberCommand('Please remember that my editor is Helix.'), 'my editor is Helix.');
    assert.equal(chatLib.parseRememberCommand('remember: uses Windows'), 'uses Windows');
    assert.equal(chatLib.parseRememberCommand('remember'), null);
    assert.equal(chatLib.parseRememberCommand('do not remember this'), null);
  });

  await test('secret detection blocks passwords/tokens and allows normal facts', () => {
    for (const bad of [
      'my password is hunter2',
      'password: correct-horse-battery',
      'api_key=abc123456789',
      'sk-abcdefghijklmnopqrstuvwxyz123456',
      'ghp_abcdefghijklmnopqrstuvwxyz0123456789',
      'tvly-abcdefghijklmnop',
      '-----BEGIN OPENSSH PRIVATE KEY-----',
      'access token: abcdef123456',
    ]) {
      assert.equal(authLib.validateMemoryContent(bad).ok, false, `should block: ${bad}`);
    }
    assert.equal(authLib.validateMemoryContent('Prefers TypeScript over JavaScript').ok, true);
    assert.equal(authLib.validateMemoryContent('Working on a Paper plugin for Minecraft 1.21').ok, true);
    assert.equal(authLib.validateMemoryContent('x'.repeat(config.maxMemoryChars)).ok, true);
    assert.equal(authLib.validateMemoryContent('x'.repeat(config.maxMemoryChars + 1)).ok, false);
    assert.equal(authLib.validateMemoryContent('   ').ok, false);
  });

  await test('login lockout is temporary and clears after lock window', () => {
    const realNow = Date.now;
    let fake = realNow();
    Date.now = () => fake;
    try {
      const limiters = authLib.createRateLimiters();
      for (let i = 0; i < config.loginMaxFailures - 1; i++) {
        const r = limiters.recordLoginFailure('tester');
        assert.equal(r.locked, false);
      }
      const locked = limiters.recordLoginFailure('tester');
      assert.equal(locked.locked, true);
      assert.ok(locked.retryAfterSec > 0);
      assert.equal(limiters.loginLockState('tester').locked, true);
      assert.equal(limiters.loginLockState('other').locked, false);
      fake += config.loginLockMs + 1000;
      assert.equal(limiters.loginLockState('tester').locked, false);
      const after = limiters.recordLoginFailure('tester');
      assert.equal(after.locked, false);
      assert.equal(after.count, 1);
      limiters.clearLoginFailures('tester');
      assert.equal(limiters.loginLockState('tester').locked, false);
    } finally {
      Date.now = realNow;
    }
  });

  await test('per-user chat rate limit is isolated per user and recovers after window', () => {
    const realNow = Date.now;
    let fake = realNow();
    Date.now = () => fake;
    try {
      const limiters = authLib.createRateLimiters();
      for (let i = 0; i < config.chatRateMax; i++) {
        assert.equal(limiters.checkChatRate(1).allowed, true);
      }
      const blocked = limiters.checkChatRate(1);
      assert.equal(blocked.allowed, false);
      assert.ok(blocked.retryAfterSec > 0);
      assert.equal(limiters.checkChatRate(2).allowed, true, 'other users unaffected');
      fake += config.chatRateWindowMs + 10;
      assert.equal(limiters.checkChatRate(1).allowed, true);
    } finally {
      Date.now = realNow;
    }
  });

  await test('device strength disclosure is explicit about strong vs weaker and lock env', () => {
    const strong = authLib.strengthDisclosure('tailscale-node', false);
    assert.match(strong, /strong/);
    assert.match(strong, /Tailscale node identity/);
    assert.match(strong, /LOCK_LOGIN_TO_DEVICE=false/);
    const weaker = authLib.strengthDisclosure('browser', false);
    assert.match(weaker, /weaker/);
    assert.match(weaker, /256-bit/);
    assert.match(weaker, /IndexedDB/);
    assert.match(weaker, /fingerprint/);
    const locked = authLib.strengthDisclosure('tailscale-node', true);
    assert.match(locked, /LOCK_LOGIN_TO_DEVICE=true/);
  });

  await test('mock Ollama streams NDJSON chunks and detects aborts', async () => {
    const m = mock.createMockOllama();
    const port = await m.listen(0);
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'godcoder', messages: [{ role: 'system', content: 's' }, { role: 'user', content: 'hello' }], stream: true }),
      });
      assert.equal(res.status, 200);
      const text = await res.text();
      const lines = text.trim().split('\n').map((l) => JSON.parse(l));
      assert.ok(lines.some((l) => l.message && l.message.content.includes('mock-reply')));
      assert.equal(lines[lines.length - 1].done, true);
      const ctl = new AbortController();
      const slow = await fetch(`http://127.0.0.1:${port}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'godcoder', messages: [{ role: 'user', content: 'SLOW_STREAM' }], stream: true }),
        signal: ctl.signal,
      });
      const reader = slow.body.getReader();
      await reader.read();
      ctl.abort();
      for (let i = 0; i < 30; i++) {
        if (m.state.active === 0) break;
        await new Promise((r) => setTimeout(r, 50));
      }
      assert.equal(m.state.active, 0);
      assert.ok(m.state.aborted >= 1);
    } finally {
      await m.close();
    }
  });

  await test('detectLiveIntent classifies date, time, president, and identity questions', () => {
    const expectIntent = (q, key, value) => {
      const intent = chatLib.detectLiveIntent(q);
      assert.equal(intent[key], value, `${JSON.stringify(q)}.${key} should be ${value}`);
    };
    expectIntent("What's today's date?", 'date', true);
    expectIntent("What day is it today?", 'date', true);
    expectIntent("What's today's date and the current UTC time?", 'date', true);
    expectIntent("What's today's date and the current UTC time?", 'time', true);
    expectIntent('What time is it in UTC right now?', 'time', true);
    expectIntent('Who is the current president of the United States?', 'president', true);
    expectIntent('Who is the president of France?', 'otherPresident', true);
    expectIntent('Who is the vice president?', 'vicePresident', true);
    expectIntent('Who is the 46th president?', 'historicalPresident', true);
    expectIntent('Who is the 46th president?', 'ordinalPresident', 46);
    expectIntent('Who was the president in 2020?', 'historicalPresident', true);
    expectIntent('Who created you and what is your model name?', 'president', false);
    expectIntent('How do I format a date in JavaScript?', 'date', false);
    expectIntent('How do I format a date in JavaScript?', 'time', false);
  });

  await test('isGreetingMessage detects pure greetings and ignores real questions', () => {
    for (const q of ['yo', 'yo bro', 'hi', 'Hi!', 'hello', 'hey', 'HEY THERE', 'hi there godcoder', 'hey buddy', 'hiya', 'howdy', 'sup', "what's up", 'whats up', 'good morning', 'good evening', 'good night', 'bye', 'thanks', 'thank you', 'see you later', 'ok', 'cool', 'hii', 'yo yo', 'hi godcoder', 'hello everyone', 'hey, how are you?', 'how are you doing today', "how's everything", 'hola', 'bonjour', 'hi 👋', '👋', '👋🏽']) {
      assert.equal(chatLib.isGreetingMessage(q), true, `${JSON.stringify(q)} should be a greeting`);
    }
    for (const q of ['', 'hi, who is the president?', 'hey can you write Java code?', 'yo tell me the news', 'how do I center a div in CSS?', 'hello world program', 'good morning, what is the date?', 'ok write me Java code', 'thanks, now search the news']) {
      assert.equal(chatLib.isGreetingMessage(q), false, `${JSON.stringify(q)} should not be a greeting`);
    }
  });

  await test('isSearchWorthyMessage skips statements/greetings and flags questions, info requests, and live fragments', () => {
    const worthy = [
      'AUTO_SEARCH_PROBE tell me something current',
      "What's the president",
      "What's today's date?",
      'Who is the president?',
      'What is new in Node.js 22?',
      'Tell me about the latest Node.js release',
      'Show me today’s top news',
      'Look up the current weather in Tokyo',
      'Search for the latest AI news',
      'I want to know the latest news',
      'president of France',
      'latest news',
      'weather in Paris',
      'current time',
      'time in Tokyo',
      "today's date",
      'Can you tell me the latest news?',
    ];
    for (const q of worthy) {
      assert.equal(chatLib.isSearchWorthyMessage(q), true, `${JSON.stringify(q)} should be search-worthy`);
    }
    const notWorthy = [
      'I really enjoy pizza on Friday nights.',
      'I had a good time today.',
      'The current president is Donald Trump.',
      'The weather is nice today.',
      'I love the latest version of Node.js.',
      'Search engines are useful.',
      'Google is a search engine.',
      'Google search is easy.',
      'Search history is useful.',
      'I want to build a search engine.',
      'I need to search for a new job.',
      'I went to the store today.',
      'I updated my app yesterday.',
      'Today is a good day.',
      'Count from 1 to 80 one more time',
      'Count from 1 to 80, and one more time today.',
      'One more time',
      'They tell me the current president is Donald Trump.',
      'Tell me a story.',
      'Tell me a joke',
      'Can you write a poem about cats?',
      'Write a short story about a dragon.',
      'Give me a second.',
      'Show me what you can do.',
      'Tell me about yourself.',
      'Who created you?',
      "What's your model name?",
      'Are you a search engine?',
      'Are you ChatGPT?',
      'are you chatgpt',
      'Are you made by OpenAI?',
      'Is this GPT-4?',
      'Are you Qwen?',
      'Do you come from Anthropic?',
      'are you really Gemini?',
      'were you built by Meta?',
      'hi',
      'hello',
      'yo',
      'good morning',
      'thanks',
    ];
    for (const q of notWorthy) {
      assert.equal(chatLib.isSearchWorthyMessage(q), false, `${JSON.stringify(q)} should not be search-worthy`);
    }
  });

  await test('identity hardening: vendor claims are identity questions and prompts deny OpenAI/ChatGPT/base-model leakage', () => {
    // Vendor identity claims are detected as identity questions and never trigger web search.
    const vendorClaims = [
      'Are you ChatGPT?', 'are you chatgpt', 'Are you made by OpenAI?', 'Is this GPT-4?',
      'Are you Qwen?', 'are you Qwen', 'Do you come from Anthropic?', 'Is this Claude?',
      'are you really Gemini?', 'were you built by Meta?', 'are you from Google?',
    ];
    for (const q of vendorClaims) {
      assert.equal(chatLib.isIdentityQuestion(q), true, `${JSON.stringify(q)} should be an identity question`);
      assert.equal(chatLib.isSearchWorthyMessage(q), false, `${JSON.stringify(q)} should not trigger web search`);
    }
    // Existing identity questions are still detected.
    for (const q of ['Who created you?', "What's your model name?", 'what model are you', 'who are you']) {
      assert.equal(chatLib.isIdentityQuestion(q), true, `${JSON.stringify(q)} should be an identity question`);
    }
    // Ordinary questions are NOT misclassified as identity questions.
    const ordinary = [
      "What's the president", 'Who is the president?', 'latest news', 'weather in Paris',
      'What is new in Node.js 22?', 'Google is a search engine.', 'tell me a joke',
    ];
    for (const q of ordinary) {
      assert.equal(chatLib.isIdentityQuestion(q), false, `${JSON.stringify(q)} should not be an identity question`);
    }
    // Both mode prompts explicitly deny being OpenAI/ChatGPT/other vendors and hide the base model.
    const coding = chatLib.buildSystemPrompt({ settings: chatLib.defaultSettings(), mode: 'coding' });
    const general = chatLib.buildSystemPrompt({ settings: chatLib.defaultSettings(), mode: 'general' });
    for (const [label, prompt] of [['coding', coding], ['general', general]]) {
      assert.match(prompt, /not made by OpenAI/i, `${label} prompt must deny being made by OpenAI`);
      assert.match(prompt, /not ChatGPT/i, `${label} prompt must deny being ChatGPT`);
      assert.match(prompt, /underlying base model or architecture/i, `${label} prompt must hide the base model`);
      assert.match(prompt, /created by Jack Scott/i, `${label} prompt must keep the Jack Scott creator`);
    }
    // The final general rules reinforce the denial.
    assert.match(general, /Never claim to be ChatGPT/i);
  });

  await test('formatDateAnswer returns UTC date and optional time', () => {
    const dateOnly = chatLib.formatDateAnswer([], { includeDate: true, includeTime: false });
    assert.ok(dateOnly.includes("Today's date is"));
    assert.ok(dateOnly.includes('(UTC)'));
    const dateTime = chatLib.formatDateAnswer([], { includeDate: true, includeTime: true });
    assert.ok(dateTime.includes("Today's date is"));
    assert.ok(dateTime.includes('UTC time'));
    const timeOnly = chatLib.formatDateAnswer([], { includeDate: false, includeTime: true });
    assert.ok(timeOnly.includes('UTC time'));
    assert.ok(!timeOnly.includes("Today's date is"));
  });

  await test('requested length helpers parse digits and number words', () => {
    const bullets = (q) => chatLib.requestedBulletCount(q);
    const sentences = (q) => chatLib.requestedSentenceCount(q);
    assert.equal(bullets('Explain let vs const in 3 bullets.'), 3);
    assert.equal(bullets('Give five bullets.'), 5);
    assert.equal(bullets('Tell me about Jupiter.'), null);
    assert.equal(sentences('Explain in two sentences why the sky is blue.'), 2);
    assert.equal(sentences('Say it in one sentence.'), 1);
    assert.equal(sentences('Write a function.'), null);
  });

  await test('assessGeneralReply flags wrong length and meta commentary', () => {
    const codingQuestions = [
      ['How many bullets?', 'Give me exactly 3 bullets about the moon.\n\n1. Moon.\n2. Moon.\n3. Moon.'],
      ['two sentences', 'Explain in two sentences why the sky is blue.\nThe sky is blue.\nThat is all.'],
    ];
    const bad = chatLib.assessGeneralReply('Explain in two sentences why the sky is blue.', 'The sky is blue because of Rayleigh scattering.');
    assert.ok(bad.some((i) => i.includes('1 sentence') || i.includes('sentence')), JSON.stringify(bad));
    const metaBad = chatLib.assessGeneralReply('What is the largest planet?', 'Jupiter is the largest planet.\nThis is a factual question about astronomy; no coding is needed.');
    assert.ok(metaBad.some((i) => i.includes('meta commentary')), JSON.stringify(metaBad));
    const officialBad = chatLib.assessGeneralReply('What is the capital of Australia?', 'Canberra is the capital. This is verified from official government sources.');
    assert.ok(officialBad.some((i) => i.includes('official government without citing')), JSON.stringify(officialBad));
  });

  await test('normalizeGeneralOutput strips identity citations and mode meta', () => {
    const identity = chatLib.normalizeGeneralOutput(
      'Who created you?',
      'I was created by Jack Scott.\n\nSource: https://news.ycombinator.com/item?id=1'
    );
    assert.equal(identity, 'I was created by Jack Scott.');
    const noMeta = chatLib.normalizeGeneralOutput('What is the largest planet?', 'Jupiter is the largest planet.\nThis is a factual question about astronomy; no coding is needed.');
    assert.ok(!/no coding/i.test(noMeta), noMeta);
  });

  await test('assessCodingReply detects renamed parameters and missing names', () => {
    const renamed = chatLib.assessCodingReply(
      'Fix this JavaScript function so it returns only even numbers: function evens(a){ return a.filter(n => n % 2); } Return only the corrected function.',
      'function evens(arr) { return arr.filter(n => n % 2 === 0); }'
    );
    assert.ok(renamed.some((i) => i.includes('parameter name(s)')), JSON.stringify(renamed));
    const missing = chatLib.assessCodingReply(
      'Write a complete Java method titleCase(String input) that capitalizes both parts of hyphenated words.',
      'public static String toTitleCase(String input) { return input; }'
    );
    assert.ok(missing.some((i) => i.includes('titleCase')), JSON.stringify(missing));
    const missingHyphen = chatLib.assessCodingReply(
      'Write a complete Java method titleCase(String input) that capitalizes both parts of hyphenated words.',
      'public static String titleCase(String input) { return input; }'
    );
    assert.ok(missingHyphen.some((i) => i.includes('hyphenated')), JSON.stringify(missingHyphen));
  });

  console.log(`\n${passed} unit tests passed.`);
})().catch((err) => {
  console.error(err && err.stack ? err.stack : err);
  process.exit(1);
});
