'use strict';

// Credentials custody for the Blizzard API client pair (owner order, 2026-12-20):
// - The app stores the pair itself in the gitignored data directory (credentials.json,
//   one object { clientId, clientSecret, updatedAt }), written ONLY by this module with an
//   atomic temp file plus rename write.
// - Resolution precedence at runtime: direct environment values (AZEROTH_CLIENT_ID,
//   AZEROTH_CLIENT_SECRET), then the *_FILE path env vars, then the stored credentials.json,
//   then unconfigured (state in which the whole app gates to the /setup wizard).
// - The *_FILE path support stays in code for future automation; the owner instance uses
//   the stored file written through the first-run wizard.
// - Values are never logged, echoed, or rendered: only presence, the source kind, and the
//   client id (the client id is not a secret and may be shown in settings).
// - Resolution is cached in memory and revalidated against the file mtime: hot paths
//   (poller ticks, page requests) never re-read the file per call (package A fix: the
//   per-iteration reads of the old resolve() starved the event loop during catch-up).

const fs = require('node:fs');
const path = require('node:path');

function createCredentials({ dataDir, log }) {
  const file = path.join(dataDir, 'credentials.json');

  let cachedResolved = null;
  let cachedMtimeMs = -1;
  let cacheFresh = false;

  function readTrimmedEnv(name) {
    const value = process.env[name];
    return value && String(value).trim() ? String(value).trim() : null;
  }

  // Reads a raw-value file pointed at by an env var; content never leaves this function.
  function readSecretFileEnv(envName) {
    if (!process.env[envName]) return null;
    try {
      const text = fs.readFileSync(process.env[envName], 'utf8').trim();
      return text || null;
    } catch (err) {
      if (log) log('warn', 'credentials: a credential file environment value points somewhere unreadable (content not shown)');
      return null;
    }
  }

  function fromEnv() {
    const clientId = readTrimmedEnv('AZEROTH_CLIENT_ID');
    const clientSecret = readTrimmedEnv('AZEROTH_CLIENT_SECRET');
    if (clientId && clientSecret) return { clientId, clientSecret, source: 'env' };
    return null;
  }

  function fromEnvFiles() {
    const clientId = readSecretFileEnv('AZEROTH_CLIENT_ID_FILE');
    const clientSecret = readSecretFileEnv('AZEROTH_CLIENT_SECRET_FILE');
    if (clientId && clientSecret) return { clientId, clientSecret, source: 'envfile' };
    return null;
  }

  function fromFile() {
    let parsed;
    try {
      parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (err) {
      return null;
    }
    if (!parsed || typeof parsed !== 'object') return null;
    const clientId = typeof parsed.clientId === 'string' ? parsed.clientId.trim() : '';
    const clientSecret = typeof parsed.clientSecret === 'string' ? parsed.clientSecret.trim() : '';
    if (!clientId || !clientSecret) return null;
    return { clientId, clientSecret, source: 'file', updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : null };
  }

  function resolve() {
    let mtimeMs = -1;
    try {
      mtimeMs = fs.statSync(file).mtimeMs;
    } catch (err) {
      mtimeMs = -1;
    }
    if (cacheFresh && mtimeMs === cachedMtimeMs) return cachedResolved;

    // Environment values are read fresh per revalidation (cheap, no disk); the stored file
    // costs one read only when the mtime changed.
    cachedResolved = fromEnv() || fromEnvFiles() || fromFile();
    cachedMtimeMs = mtimeMs;
    cacheFresh = true;
    return cachedResolved;
  }

  function isConfigured() {
    return resolve() !== null;
  }

  // Display-safe shape for the settings page: presence, source, the client id, and the
  // stored file's update timestamp (not a secret).
  function info() {
    const resolved = resolve();
    if (!resolved) return { configured: false, source: 'none', clientId: null, updatedAt: null };
    return { configured: true, source: resolved.source, clientId: resolved.clientId, updatedAt: resolved.updatedAt };
  }

  function save(clientId, clientSecret) {
    const cleanId = String(clientId || '').trim();
    const cleanSecret = String(clientSecret || '').trim();
    if (!cleanId || !cleanSecret) throw new Error('both a client id and a client secret are required');
    const payload = JSON.stringify({ clientId: cleanId, clientSecret: cleanSecret, updatedAt: new Date().toISOString() }, null, 2) + '\n';
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, payload, 'utf8');
    fs.renameSync(tmp, file);
    cacheFresh = false;
    if (log) log('info', 'credentials: stored the client credential pair in the data directory (values never logged)');
    return true;
  }

  return { resolve, isConfigured, info, save };
}

module.exports = { createCredentials };
