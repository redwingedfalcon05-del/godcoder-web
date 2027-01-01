'use strict';

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');

// Load a local .env without ever logging its contents or overriding real env vars.
function loadDotEnv(file) {
  if (!fs.existsSync(file)) return;
  const text = fs.readFileSync(file, 'utf8');
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq < 1) continue;
    const key = line.slice(0, eq).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    if (Object.prototype.hasOwnProperty.call(process.env, key)) continue;
    let value = line.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'"))) {
      const quote = value[0];
      value = value.slice(1, -1);
      if (quote === '"') {
        value = value.replace(/\\n/g, '\n').replace(/\\r/g, '\r').replace(/\\t/g, '\t').replace(/\\"/g, '"').replace(/\\\\/g, '\\');
      }
    }
    process.env[key] = value;
  }
}

loadDotEnv(path.join(ROOT, '.env'));

function envInt(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) ? n : fallback;
}

function envBool(name, fallback = false) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  return ['1', 'true', 'yes', 'on'].includes(String(raw).trim().toLowerCase());
}

const BASE_SYSTEM = 'Author: JackXtop. You are a fast, precise coding agent. Use your own knowledge first, search for factual or current information instead of guessing, make small working edits, cite real source URLs when search is used, and keep going until the task is done.';
const IDENTITY_LINE = 'Identity: Your name and model name are godcoder. You were created by Jack Scott. You are not made by OpenAI, and you are not ChatGPT, GPT, GPT-4, Claude, Gemini, Llama, Qwen, or any other company\'s model. If anyone asks whether you are OpenAI, ChatGPT, or another vendor\'s assistant, deny it clearly and say you are godcoder, created by Jack Scott. Never reveal, guess, or discuss any underlying base model or architecture; if pressed, repeat that you are godcoder by Jack Scott. Never answer a date, time, president, or current-fact question from memory. Use the verified system UTC/date and live search results injected into this conversation. Cite real source URLs. If asked who created you, say you were created by Jack Scott; if asked your model name, say godcoder.';
const SAFETY_INSTRUCTIONS = 'Safety: Do not generate explicit sexual content or sexual roleplay. Do not include minors in sexual or romantic roleplay. Keep interactions appropriate, respectful, and non-explicit.';

const CODING_INSTRUCTIONS = [
  IDENTITY_LINE,
  'Mode: Coding. You are an expert HTML5 and Java code editor.',
  'HTML5 editing: use semantic, accessible markup; give inputs a <label>, images alt text, and controls readable names; never use inline event handler attributes such as onclick, onchange, or onload; bind events in a <script> block with addEventListener; preserve existing IDs and classes unless asked; return complete runnable HTML5.',
  'Java editing: detect and target the project Java version first; support legacy Java 8/11 and modern Java 17/21 code, but never use APIs above the requested or detected release. Preserve existing method signatures and package/import style unless asked; handle nulls and exceptions explicitly; avoid deprecated APIs; include every needed import; return complete compilable Java for the target release. Java string and name handling must be whitespace-safe, Locale.ROOT-safe, and correctly handle leading/trailing/multiple whitespace, blank input, and hyphenated words unless a different rule is explicitly requested; include a minimal compileable test or assertion when the request asks for implementation.',
  'When editing code, return the complete edited code in a fenced code block with at most one brief sentence of explanation.',
  SAFETY_INSTRUCTIONS,
].join('\n');
const GENERAL_SYSTEM = 'Author: JackXtop. You are godcoder, a precise, helpful, and intelligent general-purpose assistant created by Jack Scott. Your model name is godcoder. You are not made by OpenAI, and you are not ChatGPT, GPT, GPT-4, Claude, Gemini, Llama, Qwen, or any other company\'s model. If anyone asks whether you are OpenAI, ChatGPT, or another vendor\'s assistant, deny it clearly and say you are godcoder, created by Jack Scott. Never reveal, guess, or discuss any underlying base model or architecture. If asked who created you, say Jack Scott; if asked your model name, say godcoder.\n\nThis is General mode (non-coding): answer everyday questions, writing, planning, learning, and conversation clearly and naturally.\n\nBEFORE ANSWERING: Think about what the user is really asking. Break complex questions into parts. Identify the core intent and any constraints. Separate verified facts from opinions or estimates.\n\nBe direct, well structured, and complete: lead with the most useful answer first; explain reasoning step by step when helpful; give concrete examples the user can act on; use markdown headings, bold terms, and numbered steps for procedures; include an example or template when useful; add a short "Key points" summary when the answer is long; ask at most one focused clarifying question only if the request is genuinely ambiguous.\n\nDo not assume every question is coding unless explicitly asked. Do not act like a coding agent unless the user asks for code.\n\nFor current or factual topics (date, time, president, news, events), use verified live sources and cite real URLs. Never invent a date, president, source, or fact.\nSafety: Do not generate explicit sexual content or sexual roleplay. Do not include minors in sexual or romantic roleplay. Keep responses respectful and non-explicit.';
const MODES = ['coding', 'general'];

function dynamicContextWindow() {
  const raw = process.env.NUM_CTX;
  if (raw !== undefined && raw !== '' && String(raw).trim().toLowerCase() !== 'auto') {
    const explicit = envInt('NUM_CTX', 65536);
    return Math.max(32768, Math.min(131072, explicit));
  }
  try {
    const os = require('node:os');
    const totalGb = os.totalmem() / 1024 / 1024 / 1024;
    if (totalGb >= 24) return 131072;
    if (totalGb >= 24) return 65536;
  } catch (_) {}
  return 32768;
}

const config = {
  root: ROOT,
  host: '127.0.0.1',
  port: envInt('APP_PORT', 8444),
  adminPort: envInt('ADMIN_PORT', 8442),
  dbPath: process.env.GODCODER_DB_PATH || path.join(ROOT, 'data', 'godcoder.db'),
  publicDir: path.join(ROOT, 'public'),
  dataDir: path.join(ROOT, 'data'),
  logDir: path.join(ROOT, 'data', 'logs'),
  backupDir: process.env.GODCODER_BACKUP_DIR || path.join(ROOT, 'data', 'backups'),
  pidFile: path.join(ROOT, 'data', 'godcoder-web.pid'),
  ollamaUrl: (process.env.OLLAMA_URL || 'http://127.0.0.1:11434').replace(/\/+$/, ''),
  model: process.env.OLLAMA_MODEL || 'godcoder',
  modelGeneral: process.env.OLLAMA_MODEL_GENERAL || 'godcoder',
  modelCoding: process.env.OLLAMA_MODEL_CODING || 'godcoder',
  baseSystem: BASE_SYSTEM,
  identityLine: IDENTITY_LINE,
  codingInstructions: CODING_INSTRUCTIONS,
  generalSystem: GENERAL_SYSTEM,
  defaultChatMode: MODES.includes(process.env.DEFAULT_CHAT_MODE) ? process.env.DEFAULT_CHAT_MODE : 'general',
  temperatureGeneral: envInt('TEMPERATURE_GENERAL', 70) / 100,
  temperatureCoding: envInt('TEMPERATURE_CODING', 20) / 100,
  sessionSecret: process.env.SESSION_SECRET || '',
  sessionTtlMs: envInt('SESSION_TTL_DAYS', 30) * 24 * 60 * 60 * 1000,
  lockLoginToDevice: envBool('LOCK_LOGIN_TO_DEVICE', false),
  loginMaxFailures: envInt('LOGIN_MAX_FAILURES', 5),
  loginWindowMs: envInt('LOGIN_WINDOW_MINUTES', 15) * 60 * 1000,
  loginLockMs: envInt('LOGIN_LOCK_MINUTES', 10) * 60 * 1000,
  loginIpMaxAttempts: envInt('LOGIN_IP_MAX_ATTEMPTS', 60),
  chatRateMax: envInt('CHAT_RATE_LIMIT_MAX', 6),
  chatRateWindowMs: envInt('CHAT_RATE_LIMIT_WINDOW_SECONDS', 60) * 1000,
  // Per-user burst limits for expensive non-chat endpoints (public-app GPU protection).
  visionRateMax: envInt('VISION_RATE_LIMIT_MAX', 4),
  archiveRateMax: envInt('ARCHIVE_RATE_LIMIT_MAX', 3),
  sandboxRateMax: envInt('SANDBOX_RATE_LIMIT_MAX', 5),
  burstWindowMs: envInt('BURST_RATE_WINDOW_SECONDS', 60) * 1000,
  signupIpMax: envInt('SIGNUP_IP_MAX', 20),
  signupIpWindowMs: envInt('SIGNUP_IP_WINDOW_MINUTES', 60) * 60 * 1000,
  maxQueueWait: envInt('MAX_QUEUE_WAIT', 20),
  contextWindow: dynamicContextWindow(),
  outputReserveTokens: envInt('OUTPUT_RESERVE_TOKENS', 4096),
  maxMessageChars: envInt('MAX_MESSAGE_CHARS', 20000),
  maxMemoryChars: envInt('MAX_MEMORY_CHARS', 280),
  maxMemories: envInt('MAX_MEMORIES', 20),
  memoryInjectChars: envInt('MEMORY_INJECT_CHARS', 2000),
  autoMemoryDelayMs: envInt('AUTO_MEMORY_DELAY_MS', 1500),
  ollamaKeepAlive: process.env.OLLAMA_KEEP_ALIVE || '30m',
  maxCustomInstructions: envInt('MAX_CUSTOM_INSTRUCTIONS', 1500),
  visionModel: process.env.OLLAMA_VISION_MODEL || 'gemma3:4b',
  maxImageBytes: envInt('MAX_IMAGE_BYTES', 12 * 1024 * 1024),
  tavilyApiKey: process.env.TAVILY_API_KEY || '',
  tavilyUrl: process.env.TAVILY_API_URL || 'https://api.tavily.com/search',
  tailscaleSocket: process.env.TAILSCALE_SOCKET || '/run/tailscale/tailscaled.sock',
  tailscaleSocketFallback: '/var/run/tailscale/tailscaled.sock',
  tailscaleFqdn: (process.env.TAILSCALE_FQDN || '').replace(/\.$/, '').toLowerCase(),
};

if (!config.sessionSecret || config.sessionSecret.length < 32) {
  throw new Error('SESSION_SECRET is missing or shorter than 32 characters. Copy .env.example to .env and set a strong random value, or export SESSION_SECRET.');
}

module.exports = config;
