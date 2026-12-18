'use strict';

const crypto = require('node:crypto');
const os = require('node:os');
const fs = require('node:fs');
const config = require('./config');
const chatLib = require('./chat');

const ADMIN_USER = process.env.ADMIN_USER || 'jack';
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'jackscottjackxtop';

function safeEqual(a, b) {
  const ba = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}

function isAuthorized(req) {
  const header = req.headers && req.headers.authorization ? String(req.headers.authorization) : '';
  if (!header.startsWith('Basic ')) return false;
  try {
    const decoded = Buffer.from(header.slice(6), 'base64').toString('utf8');
    const idx = decoded.indexOf(':');
    if (idx < 0) return false;
    return safeEqual(decoded.slice(0, idx), ADMIN_USER) && safeEqual(decoded.slice(idx + 1), ADMIN_PASSWORD);
  } catch (_) {
    return false;
  }
}

function esc(value) {
  return String(value ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function intCell(value) { return Number.isFinite(value) ? String(value) : '0'; }

function renderPage(db) {
  const counts = {
    users: db.prepare('SELECT COUNT(*) AS n FROM users').get().n,
    chats: db.prepare('SELECT COUNT(*) AS n FROM chats').get().n,
    messages: db.prepare('SELECT COUNT(*) AS n FROM messages').get().n,
    memories: db.prepare('SELECT COUNT(*) AS n FROM memories').get().n,
  };
  const users = db.prepare(`SELECT u.id, u.username, u.status, u.role, d.strength AS device_strength FROM users u LEFT JOIN devices d ON d.id=u.device_id ORDER BY u.id ASC`).all();
  const chats = db.prepare(`
    SELECT c.id, c.title, c.mode, c.web_search, u.username AS owner,
      (SELECT COUNT(*) FROM messages m WHERE m.chat_id=c.id) AS message_count,
      (SELECT content FROM messages m WHERE m.chat_id=c.id ORDER BY m.id DESC LIMIT 1) AS latest_preview
    FROM chats c JOIN users u ON u.id=c.user_id
    ORDER BY c.updated_at DESC LIMIT 100
  `).all();
  const modeList = Object.keys(chatLib.MODES).join(', ');
  const load = os.loadavg()[0].toFixed(2);
  const totalMem = os.totalmem();
  const usedMem = totalMem - os.freemem();
  const memPct = Math.round((usedMem / totalMem) * 100);
  let dbBytes = 0;
  try { dbBytes = fs.statSync(config.dbPath).size; } catch (_) {}

  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>godcoder · Admin</title><style>
:root{color-scheme:dark;--bg:#090d14;--panel:#111825;--panel2:#151d2b;--border:#263247;--text:#edf3ff;--muted:#92a0b8;--accent:#78e5c1;--accent2:#7aa7ff;--danger:#ff7c92}*{box-sizing:border-box}body{margin:0;background:radial-gradient(circle at 85% 0,#172440 0,transparent 32%),var(--bg);color:var(--text);font:14px/1.55 Inter,system-ui,-apple-system,sans-serif}.shell{max-width:1280px;margin:auto;padding:28px}.top{display:flex;justify-content:space-between;align-items:center;margin-bottom:24px}.brand{display:flex;gap:12px;align-items:center}.mark{width:42px;height:42px;border-radius:12px;background:linear-gradient(135deg,var(--accent),var(--accent2));display:grid;place-items:center;color:#071019;font-weight:900;font-size:20px}.brand h1{font-size:20px;margin:0}.brand p{margin:1px 0 0;color:var(--muted);font-size:12px}.actions{display:flex;gap:8px}.btn{border:1px solid var(--border);background:var(--panel);color:var(--text);border-radius:9px;padding:8px 12px;text-decoration:none}.btn:hover{border-color:#4a5b78}.grid{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:12px}.card{background:linear-gradient(145deg,var(--panel),var(--panel2));border:1px solid var(--border);border-radius:14px;padding:16px}.metric{font-size:28px;font-weight:750;letter-spacing:-.03em}.label{color:var(--muted);font-size:12px;text-transform:uppercase;letter-spacing:.08em}.dot{display:inline-block;width:8px;height:8px;border-radius:50%;background:var(--accent);box-shadow:0 0 12px var(--accent);margin-right:7px}.section{margin-top:16px}.section-title{display:flex;justify-content:space-between;align-items:center;margin-bottom:8px}.section-title h2{font-size:15px;margin:0}.table-wrap{overflow:auto;border:1px solid var(--border);border-radius:14px;background:var(--panel)}table{width:100%;border-collapse:collapse}th,td{padding:10px 12px;text-align:left;border-bottom:1px solid var(--border)}th{color:var(--muted);font-size:11px;text-transform:uppercase;letter-spacing:.06em}tr:last-child td{border-bottom:0}.badge{display:inline-block;border-radius:999px;padding:3px 8px;background:#1b3540;color:var(--accent);font-size:12px}.badge.general{background:#24304d;color:#a9baff}.two{display:grid;grid-template-columns:1fr 1fr;gap:12px}.info{display:grid;grid-template-columns:130px 1fr;gap:8px}.info div:nth-child(odd){color:var(--muted)}code{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;color:#bde8dc}.bar{height:6px;border-radius:99px;background:#263247;overflow:hidden;margin-top:10px}.bar i{display:block;height:100%;background:linear-gradient(90deg,var(--accent),var(--accent2));width:${memPct}%}@media(max-width:800px){.shell{padding:16px}.grid{grid-template-columns:1fr 1fr}.two{grid-template-columns:1fr}.top{align-items:flex-start}.actions{flex-direction:column}.metric{font-size:24px}}@media(max-width:480px){.grid{grid-template-columns:1fr}}
</style></head><body><main class="shell">
<div class="top"><div class="brand"><div class="mark">G</div><div><h1>godcoder Control</h1><p><span class="dot"></span>System administrator</p></div></div><div class="actions"><a class="btn" href="/" target="_blank">Open admin refresh</a><a class="btn" href="/" target="_top">Refresh</a></div></div>
<div class="grid">
<div class="card"><div class="label">Users</div><div class="metric">${intCell(counts.users)}</div></div>
<div class="card"><div class="label">Chats</div><div class="metric">${intCell(counts.chats)}</div></div>
<div class="card"><div class="label">Messages</div><div class="metric">${intCell(counts.messages)}</div></div>
<div class="card"><div class="label">Memories</div><div class="metric">${intCell(counts.memories)}</div></div>
</div>
<div class="two section"><section class="card"><div class="section-title"><h2>Runtime</h2><span class="badge">online</span></div><div class="info"><div>Model</div><div><code>${esc(config.model)}</code></div><div>Context</div><div><code>${intCell(config.contextWindow)} tokens</code></div><div>Load average</div><div><code>${load}</code></div><div>Memory</div><div><code>${memPct}%</code></div><div>Database</div><div><code>${(dbBytes / 1048576).toFixed(1)} MB</code></div></div><div class="bar"><i></i></div></section>
<section class="card"><div class="section-title"><h2>Configuration</h2></div><div class="info"><div>Default mode</div><div><code>${esc(config.defaultChatMode)}</code></div><div>Modes</div><div><code>${esc(modeList)}</code></div><div>Web search</div><div><code>${config.tavilyApiKey ? 'enabled' : 'disabled'}</code></div><div>Bind</div><div><code>127.0.0.1:${intCell(config.adminPort)}</code></div><div>Ollama</div><div><code>127.0.0.1:11434</code></div></div></section></div>
<section class="section"><div class="section-title"><h2>Users</h2><span class="label">${users.length} accounts</span></div><div class="table-wrap"><table><thead><tr><th>ID</th><th>Username</th><th>Role</th><th>Status</th><th>Device</th></tr></thead><tbody>${users.map(u=>`<tr><td>${intCell(u.id)}</td><td>${esc(u.username)}</td><td>${esc(u.role)}</td><td>${esc(u.status)}</td><td>${esc(u.device_strength || '-')}</td></tr>`).join('')}</tbody></table></div></section>
<section class="section"><div class="section-title"><h2>Recent chats</h2><span class="label">latest 100 · newest 5 retained per account</span></div><div class="table-wrap"><table><thead><tr><th>ID</th><th>Title</th><th>Owner</th><th>Mode</th><th>Messages</th><th>Latest preview</th><th>Search</th></tr></thead><tbody>${chats.map(c=>`<tr><td>${intCell(c.id)}</td><td>${esc(c.title)}</td><td>${esc(c.owner)}</td><td><span class="badge ${esc(c.mode)}">${esc(c.mode)}</span></td><td>${intCell(c.message_count)}</td><td>${esc((c.latest_preview||'').slice(0,180))}</td><td>${c.web_search?'on':'off'}</td></tr>`).join('')}</tbody></table></div></section>
</main></body></html>`;
}

function createAdminHandler(db) {
  return function onAdminRequest(req, res) {
    if (!isAuthorized(req)) {
      res.writeHead(401, {'Content-Type':'text/plain; charset=utf-8','WWW-Authenticate':'Basic realm="godcoder-admin"','Cache-Control':'no-store'});
      res.end('Unauthorized'); return;
    }
    if (req.method && req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, {'Content-Type':'text/plain; charset=utf-8',Allow:'GET, HEAD'}); res.end('Method not allowed.'); return;
    }
    const html = renderPage(db);
    res.writeHead(200, {'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-store','X-Frame-Options':'DENY','X-Content-Type-Options':'nosniff','Referrer-Policy':'no-referrer'});
    if (req.method === 'HEAD') return res.end();
    res.end(html);
  };
}

module.exports = { createAdminHandler, isAuthorized, ADMIN_USER, ADMIN_PASSWORD };