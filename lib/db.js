'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const config = require('./config');

let db = null;

function openDb() {
  if (db) return db;
  fs.mkdirSync(path.dirname(config.dbPath), { recursive: true, mode: 0o700 });
  db = new DatabaseSync(config.dbPath);
  db.exec('PRAGMA journal_mode=WAL');
  db.exec('PRAGMA foreign_keys=ON');
  db.exec('PRAGMA busy_timeout=5000');
  db.exec(`
    CREATE TABLE IF NOT EXISTS devices (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      device_key TEXT NOT NULL UNIQUE,
      strength TEXT NOT NULL DEFAULT 'browser',
      tailscale_login TEXT,
      node_stable_id TEXT,
      token_hash TEXT,
      install_token_hash TEXT,
      fingerprint_hash TEXT,
      bound_user_id INTEGER,
      is_exempt INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      last_seen_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'active',
      role TEXT NOT NULL DEFAULT 'user',
      device_id INTEGER REFERENCES devices(id) ON DELETE SET NULL,
      created_at INTEGER NOT NULL,
      last_login_at INTEGER
    );

    CREATE TABLE IF NOT EXISTS sessions (
      token_hash TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      device_id INTEGER,
      csrf_token TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS chats (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      title TEXT NOT NULL DEFAULT 'New chat',
      web_search INTEGER NOT NULL DEFAULT 1,
      mode TEXT NOT NULL DEFAULT 'general',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_chats_user_updated ON chats(user_id, updated_at DESC);

    CREATE TABLE IF NOT EXISTS messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      chat_id INTEGER NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
      role TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
      content TEXT NOT NULL,
      stopped INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_messages_chat_id ON messages(chat_id, id);

    CREATE TABLE IF NOT EXISTS memories (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      content TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_memories_user ON memories(user_id, id);

    CREATE TABLE IF NOT EXISTS settings (
      user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      personality_preset TEXT NOT NULL DEFAULT 'default',
      custom_instructions TEXT NOT NULL DEFAULT '',
      call_me TEXT NOT NULL DEFAULT '',
      response_length TEXT NOT NULL DEFAULT 'normal',
      memory_enabled INTEGER NOT NULL DEFAULT 1,
      default_mode TEXT NOT NULL DEFAULT 'general',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
  `);
  const deviceCols = db.prepare('PRAGMA table_info(devices)').all().map((c) => c.name);
  if (!deviceCols.includes('install_token_hash')) {
    db.exec('ALTER TABLE devices ADD COLUMN install_token_hash TEXT');
  }
  const chatCols = db.prepare('PRAGMA table_info(chats)').all().map((c) => c.name);
  if (!chatCols.includes('mode')) {
    db.exec("ALTER TABLE chats ADD COLUMN mode TEXT NOT NULL DEFAULT 'general'");
  }
  const settingsCols = db.prepare('PRAGMA table_info(settings)').all().map((c) => c.name);
  if (!settingsCols.includes('default_mode')) {
    db.exec("ALTER TABLE settings ADD COLUMN default_mode TEXT NOT NULL DEFAULT 'general'");
  }
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_devices_token_hash ON devices(token_hash);
    CREATE INDEX IF NOT EXISTS idx_devices_install_token_hash ON devices(install_token_hash);
  `);
  try { fs.chmodSync(config.dbPath, 0o600); } catch (_) {}
  return db;
}

function closeDb() {
  if (db) {
    try { db.close(); } catch (_) {}
    db = null;
  }
}

module.exports = { openDb, closeDb };
