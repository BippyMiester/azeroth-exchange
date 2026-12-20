'use strict';

// Database module: opens the SQLite store and applies migrations additively.
//
// Engine: better-sqlite3 is the primary store. If its native binding cannot build on the
// host, the module falls back to the Node built-in node:sqlite (Node 24+) with the
// identical schema through the same tiny wrapper surface. Both engines expose:
//   exec(sql)              run raw SQL
//   prepare(sql)           prepared statement with .get / .all / .run
//   transaction(fn)        run fn inside one immediate transaction, roll back on throw
//   engine                 'better-sqlite3' or 'node:sqlite'
//
// Backup rule: before any migration runs against an existing database file, the file is
// copied into <data dir>/backups/ first. Fresh empty databases skip the copy (nothing to
// back up). Databases are never dropped, truncated, or reset here.

const fs = require('node:fs');
const path = require('node:path');
const { MIGRATIONS } = require('./migrations');

function backupDatabaseFile(dbFile, dataDir) {
  const backupDir = path.join(dataDir, 'backups');
  fs.mkdirSync(backupDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[^0-9T]/g, '').replace('T', '-');
  const target = path.join(backupDir, `pre-migration-${stamp}.sqlite`);
  fs.copyFileSync(dbFile, target);
  return target;
}

function openBetterSqlite(dbFile) {
  const Database = require('better-sqlite3');
  const raw = new Database(dbFile);
  raw.pragma('journal_mode = WAL');
  raw.pragma('foreign_keys = ON');
  return {
    engine: 'better-sqlite3',
    raw,
    exec: (sql) => raw.exec(sql),
    prepare: (sql) => raw.prepare(sql),
    // Returns a runner: db.transaction(fn)() executes fn inside one immediate transaction.
    transaction: (fn) => raw.transaction(fn),
    close: () => raw.close()
  };
}

function openNodeSqlite(dbFile) {
  const { DatabaseSync } = require('node:sqlite');
  const raw = new DatabaseSync(dbFile);
  raw.exec('PRAGMA journal_mode = WAL;');
  raw.exec('PRAGMA foreign_keys = ON;');
  return {
    engine: 'node:sqlite',
    raw,
    exec: (sql) => raw.exec(sql),
    prepare: (sql) => raw.prepare(sql),
    transaction: (fn) => () => {
      raw.exec('BEGIN IMMEDIATE');
      try {
        const result = fn();
        raw.exec('COMMIT');
        return result;
      } catch (err) {
        try { raw.exec('ROLLBACK'); } catch (rollErr) { /* keep the original error */ }
        throw err;
      }
    },
    close: () => raw.close()
  };
}

function openDb(dataDir, log) {
  fs.mkdirSync(dataDir, { recursive: true });
  const dbFile = path.join(dataDir, 'exchange.sqlite');
  const fileHasContent = fs.existsSync(dbFile) && fs.statSync(dbFile).size > 0;

  let db;
  let engineNote = '';
  try {
    db = openBetterSqlite(dbFile);
  } catch (betterErr) {
    if (log) {
      log('warn', `db: better-sqlite3 native binding unavailable (${betterErr.message}), falling back to node:sqlite`);
    }
    db = openNodeSqlite(dbFile);
    engineNote = 'node:sqlite fallback';
  }

  // Verify which migrations are already applied, then apply the pending ones additively.
  db.exec('CREATE TABLE IF NOT EXISTS schema_migrations (id TEXT PRIMARY KEY, applied_at INTEGER NOT NULL)');
  const appliedRows = db.prepare('SELECT id FROM schema_migrations').all();
  const applied = new Set(appliedRows.map((r) => r.id));
  const pending = MIGRATIONS.filter((m) => !applied.has(m.id));

  if (pending.length > 0 && fileHasContent) {
    const backupPath = backupDatabaseFile(dbFile, dataDir);
    if (log) log('info', `db: backup written before migration: backups/${path.basename(backupPath)}`);
  }

  for (const migration of pending) {
    db.transaction(() => {
      db.exec(migration.sql);
      db.prepare('INSERT OR IGNORE INTO schema_migrations (id, applied_at) VALUES (?, ?)').run(migration.id, Math.floor(Date.now() / 1000));
    })();
    if (log) log('info', `db: migration applied: ${migration.id} (engine ${db.engine})`);
  }

  if (pending.length === 0 && log) {
    log('info', `db: open with ${MIGRATIONS.length} known migration(s), engine ${db.engine}${engineNote}`);
  }

  return db;
}

module.exports = { openDb };
