#!/usr/bin/env node
'use strict';

const config = require('../lib/config');
const { openDb, closeDb } = require('../lib/db');
const auth = require('../lib/auth');

const db = openDb();

function usage() {
  console.log(`godcoder Web admin CLI (local terminal only; not exposed over the web)

Usage:
  node scripts/admin.js list
  node scripts/admin.js unbind-device <username>
  node scripts/admin.js reset-password <username>
  node scripts/admin.js ban <username>
  node scripts/admin.js unban <username>
  node scripts/admin.js delete <username> [--yes]
  node scripts/admin.js exempt-device <username> [on|off]
  node scripts/admin.js help

Environment:
  GODCODER_DB_PATH   Override database path (default: ${config.dbPath})
  ADMIN_NEW_PASSWORD New password for reset-password (otherwise prompted securely)
`);
}

function readLine(question) {
  return new Promise((resolve) => {
    const readline = require('node:readline');
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    rl.question(question, (answer) => {
      rl.close();
      resolve(answer);
    });
  });
}

function readSecret(promptText) {
  return new Promise((resolve) => {
    process.stdout.write(promptText);
    if (!process.stdin.isTTY) {
      let data = '';
      const onData = (chunk) => {
        data += chunk.toString('utf8');
        const idx = data.search(/\r?\n/);
        if (idx >= 0) {
          cleanup();
          resolve(data.slice(0, idx));
        }
      };
      const onEnd = () => { cleanup(); resolve(data.replace(/\r?\n$/, '')); };
      function cleanup() {
        process.stdin.removeListener('data', onData);
        process.stdin.removeListener('end', onEnd);
        process.stdin.pause();
      }
      process.stdin.setEncoding('utf8');
      process.stdin.on('data', onData);
      process.stdin.on('end', onEnd);
      return;
    }
    process.stdin.setRawMode(true);
    process.stdin.resume();
    process.stdin.setEncoding('utf8');
    let value = '';
    const onData = (chunk) => {
      for (const ch of chunk) {
        if (ch === '\u0003') {
          process.stdout.write('\n');
          cleanup();
          process.exit(130);
        }
        if (ch === '\r' || ch === '\n') {
          process.stdout.write('\n');
          cleanup();
          resolve(value);
          return;
        }
        if (ch === '\u007f' || ch === '\b') {
          if (value.length) value = value.slice(0, -1);
        } else {
          value += ch;
        }
      }
    };
    function cleanup() {
      process.stdin.removeListener('data', onData);
      process.stdin.setRawMode(false);
      process.stdin.pause();
    }
    process.stdin.on('data', onData);
  });
}

function findUser(username) {
  return db.prepare('SELECT * FROM users WHERE username = ?').get(String(username || '').trim().toLowerCase());
}

function iso(ms) {
  if (!ms) return '-';
  try { return new Date(ms).toISOString().replace('T', ' ').slice(0, 19); } catch (_) { return String(ms); }
}

function cmdList() {
  const rows = db.prepare(`
    SELECT u.id, u.username, u.status, u.role, u.created_at, u.last_login_at, u.device_id,
           d.strength AS device_strength, d.tailscale_login, d.is_exempt, d.fingerprint_hash
    FROM users u LEFT JOIN devices d ON d.id = u.device_id
    ORDER BY u.id ASC
  `).all();
  if (!rows.length) {
    console.log('No accounts yet.');
  } else {
    console.log('Accounts:');
    for (const r of rows) {
      console.log(`  #${r.id} ${r.username}  status=${r.status} role=${r.role}`);
      console.log(`      created=${iso(r.created_at)} last_login=${iso(r.last_login_at)}`);
      if (r.device_id) {
        const exempt = r.is_exempt ? 'yes (device can host multiple accounts)' : 'no';
        console.log(`      device #${r.device_id} lock=${r.device_strength || 'unknown'} tailnet=${r.tailscale_login || '-'} exempt=${exempt} fingerprint=${r.fingerprint_hash ? 'recorded' : 'none'}`);
      } else {
        console.log('      device=(unbound)');
      }
    }
  }
  console.log('\nDevice-lock strength and limits:');
  const strengths = new Set(rows.map((r) => r.device_strength).filter(Boolean));
  for (const strength of ['tailscale-node', 'tailnet-browser', 'browser']) {
    if (!strengths.size || strengths.has(strength)) {
      console.log(`  - ${auth.strengthDisclosure(strength, config.lockLoginToDevice)}`);
    }
  }
  console.log('  Bypasses/limits: the browser-token fallback is weaker than node identity — clearing cookies AND IndexedDB site data, a private window, or another browser yields a new device identity and can sign up again. Tailscale node identity requires Serve + LocalAPI whois to succeed; tagged devices or Funnel requests may not receive identity headers. Logins from other tailnet devices are allowed unless LOCK_LOGIN_TO_DEVICE=true. Exempt devices allow extra accounts until exemption is turned off; unbinding/delete frees the device.');
}

function cmdUnbind(username) {
  const user = findUser(username);
  if (!user) throw new Error(`User not found: ${username}`);
  db.exec('BEGIN');
  try {
    db.prepare('UPDATE devices SET bound_user_id = NULL WHERE bound_user_id = ?').run(user.id);
    db.prepare('UPDATE users SET device_id = NULL WHERE id = ?').run(user.id);
    if (user.device_id) {
      const remaining = db.prepare('SELECT COUNT(*) AS n FROM users WHERE device_id = ?').get(user.device_id).n;
      if (!remaining) db.prepare('UPDATE devices SET bound_user_id = NULL WHERE id = ?').run(user.device_id);
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  console.log(`Unbound device from ${user.username}. That device can now sign up for another account.`);
}

async function cmdResetPassword(username) {
  const user = findUser(username);
  if (!user) throw new Error(`User not found: ${username}`);
  let password = process.env.ADMIN_NEW_PASSWORD;
  if (!password) password = await readSecret('New password (min 10 chars): ');
  const valid = auth.validatePassword(password);
  if (!valid.ok) throw new Error(valid.error);
  const hash = await auth.hashPassword(password);
  db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(hash, user.id);
  const deleted = db.prepare('DELETE FROM sessions WHERE user_id = ?').run(user.id);
  console.log(`Password reset for ${user.username}. Active sessions revoked: ${Number(deleted.changes)}.`);
}

function cmdBan(username, banned) {
  const user = findUser(username);
  if (!user) throw new Error(`User not found: ${username}`);
  db.prepare('UPDATE users SET status = ? WHERE id = ?').run(banned ? 'banned' : 'active', user.id);
  if (banned) db.prepare('DELETE FROM sessions WHERE user_id = ?').run(user.id);
  console.log(`${banned ? 'Banned' : 'Unbanned'} ${user.username}.`);
}

async function cmdDelete(username, args) {
  const user = findUser(username);
  if (!user) throw new Error(`User not found: ${username}`);
  const confirmed = args.includes('--yes') || args.includes('-y');
  if (!confirmed) {
    if (!process.stdin.isTTY) throw new Error('Refusing to delete without --yes in non-interactive mode.');
    const answer = await readLine(`Type "yes" to permanently delete ${user.username} and all their chats/memories: `);
    if (answer.trim().toLowerCase() !== 'yes') {
      console.log('Deletion cancelled.');
      return;
    }
  }
  db.exec('BEGIN');
  try {
    db.prepare('DELETE FROM sessions WHERE user_id = ?').run(user.id);
    db.prepare('DELETE FROM users WHERE id = ?').run(user.id);
    db.prepare('UPDATE devices SET bound_user_id = NULL WHERE bound_user_id = ?').run(user.id);
    if (user.device_id) {
      const remaining = db.prepare('SELECT COUNT(*) AS n FROM users WHERE device_id = ?').get(user.device_id).n;
      if (!remaining) db.prepare('UPDATE devices SET bound_user_id = NULL WHERE id = ?').run(user.device_id);
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  console.log(`Deleted account ${user.username} (including chats, messages, memories, settings, sessions).`);
}

function cmdExempt(username, modeArg) {
  const user = findUser(username);
  if (!user) throw new Error(`User not found: ${username}`);
  if (!user.device_id) throw new Error(`${user.username} has no bound device.`);
  const device = db.prepare('SELECT * FROM devices WHERE id = ?').get(user.device_id);
  if (!device) throw new Error('Bound device record was not found.');
  let on = modeArg === undefined ? !device.is_exempt : ['on', 'true', '1', 'yes'].includes(String(modeArg).toLowerCase());
  if (modeArg !== undefined && !['on', 'off', 'true', 'false', '1', '0', 'yes', 'no'].includes(String(modeArg).toLowerCase())) {
    throw new Error('Use: exempt-device <username> [on|off]');
  }
  if (modeArg !== undefined) on = ['on', 'true', '1', 'yes'].includes(String(modeArg).toLowerCase());
  db.prepare('UPDATE devices SET is_exempt = ? WHERE id = ?').run(on ? 1 : 0, device.id);
  console.log(`${on ? 'Exempted' : 'Removed exemption for'} ${user.username}'s device (#${device.id}). ${on ? 'This device can now host more than one account.' : 'One account per device is enforced again.'}`);
}

async function main() {
  const [cmd, ...args] = process.argv.slice(2);
  if (!cmd || cmd === 'help' || cmd === '--help' || cmd === '-h') {
    usage();
    return;
  }
  if (cmd === 'list' || cmd === 'accounts') {
    cmdList();
    return;
  }
  if (cmd === 'unbind-device' || cmd === 'unbind') {
    if (!args[0]) throw new Error('Usage: unbind-device <username>');
    cmdUnbind(args[0]);
    return;
  }
  if (cmd === 'reset-password') {
    if (!args[0]) throw new Error('Usage: reset-password <username>');
    await cmdResetPassword(args[0]);
    return;
  }
  if (cmd === 'ban') {
    if (!args[0]) throw new Error('Usage: ban <username>');
    cmdBan(args[0], true);
    return;
  }
  if (cmd === 'unban') {
    if (!args[0]) throw new Error('Usage: unban <username>');
    cmdBan(args[0], false);
    return;
  }
  if (cmd === 'delete') {
    if (!args[0]) throw new Error('Usage: delete <username> [--yes]');
    await cmdDelete(args[0], args.slice(1));
    return;
  }
  if (cmd === 'exempt-device' || cmd === 'exempt') {
    if (!args[0]) throw new Error('Usage: exempt-device <username> [on|off]');
    cmdExempt(args[0], args[1]);
    return;
  }
  throw new Error(`Unknown command: ${cmd}. Run "node scripts/admin.js help".`);
}

main()
  .catch((err) => {
    console.error('Error:', err && err.message ? err.message : String(err));
    process.exitCode = 1;
  })
  .finally(() => {
    try { closeDb(); } catch (_) {}
  });
