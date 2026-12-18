#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const { pipeline } = require('node:stream/promises');
const { DatabaseSync } = require('node:sqlite');
const config = require('../lib/config');

function stamp(d) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}

async function main() {
  if (!fs.existsSync(config.dbPath)) {
    console.error('Database not found:', config.dbPath);
    process.exit(1);
  }
  fs.mkdirSync(config.backupDir, { recursive: true, mode: 0o700 });
  const tmp = path.join(config.backupDir, `.tmp-godcoder-${process.pid}-${Date.now()}.sqlite`);
  let db;
  try {
    db = new DatabaseSync(config.dbPath);
    db.exec('PRAGMA busy_timeout=5000');
    db.exec(`VACUUM INTO '${tmp.replace(/'/g, "''")}'`);
    db.close();
    db = null;

    const check = new DatabaseSync(tmp);
    const result = check.prepare('PRAGMA integrity_check').all();
    check.close();
    if (!(result.length === 1 && result[0].integrity_check === 'ok')) {
      throw new Error('Backup integrity check failed.');
    }

    const base = `godcoder-${stamp(new Date())}`;
    let dest = path.join(config.backupDir, `${base}.sqlite.gz`);
    for (let i = 1; fs.existsSync(dest); i++) dest = path.join(config.backupDir, `${base}-${i}.sqlite.gz`);

    await pipeline(fs.createReadStream(tmp), zlib.createGzip({ level: 9 }), fs.createWriteStream(dest, { mode: 0o600 }));
    fs.chmodSync(dest, 0o600);
    const size = fs.statSync(dest).size;

    const keepDays = Math.max(1, Number.parseInt(process.env.BACKUP_KEEP_DAYS || '14', 10) || 14);
    const cutoff = Date.now() - keepDays * 24 * 60 * 60 * 1000;
    for (const file of fs.readdirSync(config.backupDir)) {
      if (!/^godcoder-.*\.sqlite\.gz$/.test(file)) continue;
      const full = path.join(config.backupDir, file);
      try {
        if (fs.statSync(full).mtimeMs < cutoff) fs.unlinkSync(full);
      } catch (_) {}
    }
    console.log(`Backup written: ${dest} (${size} bytes).`);
    console.log('Restore: stop the app, then run: gunzip -c <backup.sqlite.gz> > data/godcoder.db');
  } finally {
    if (db) { try { db.close(); } catch (_) {} }
    try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch (_) {}
  }
}

main().catch((err) => {
  console.error('Backup failed:', err && err.message ? err.message : String(err));
  process.exit(1);
});
