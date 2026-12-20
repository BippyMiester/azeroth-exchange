'use strict';

// Azeroth Exchange server entry point. One Node process, no build step:
//   npm install
//   npm start
// then open http://localhost:4780 (port configurable on the settings page, applied after a
// restart). Server-rendered EJS pages plus one small JSON API for chart data.

const fs = require('node:fs');
const path = require('node:path');
const express = require('express');

const { openDb } = require('./db');
const { createLogger } = require('./logging');
const settingsModule = require('./settings');
const { createStore } = require('./store');
const { createCredentials } = require('./credentials');
const { createClient } = require('./blizzard/client');
const { createPoller } = require('./poller');
const { createHousekeeping } = require('./housekeeping');
const { createPagesRouter } = require('./routes/pages');
const { createApiRouter } = require('./routes/api');
const { setDisplayTimezone } = require('./format');

// Advanced knob: an alternate data directory (tests, backups; default is the repo data dir).
// Everything runtime: the sqlite database, settings.json, data caches, and logs live here.
function resolveDataDir() {
  const env = process.env.AZEROTH_DATA_DIR;
  if (env && String(env).trim()) return path.resolve(String(env).trim());
  return path.resolve(__dirname, '..', 'data');
}

function clampPort(rawPort) {
  const port = Number.isInteger(rawPort) ? rawPort : 4780;
  if (port < 1024 || port > 65535) return 4780;
  return port;
}

function main() {
  const dataDir = resolveDataDir();
  fs.mkdirSync(dataDir, { recursive: true });
  const log = createLogger(dataDir);

  const db = openDb(dataDir, log);
  const settingsStore = settingsModule.createSettings({ dataDir, log });
  const credentialsStore = createCredentials({ dataDir, log });
  const store = createStore({ db, settingsStore });
  const client = createClient({ db, settingsStore, credentialsStore, log });
  // The display timezone (phase 2): one formatter rule, set at boot from the setting and
  // re-set after every settings save (the save handler owns that second call).
  setDisplayTimezone(settingsStore.get().displayTimezone);
  const appStartedAtMs = Date.now();

  const app = express();
  app.disable('x-powered-by');
  app.set('view engine', 'ejs');
  app.set('views', path.resolve(__dirname, '..', 'views'));

  // App signature header: lets the start scripts tell our listener on the port apart from
  // any other program that happens to hold it (idempotent start requirement).
  app.use((req, res, next) => {
    res.setHeader('X-Azeroth-Exchange', 'azeroth-exchange');
    next();
  });

  app.use(express.static(path.resolve(__dirname, '..', 'public'), { maxAge: '1h' }));

  // First-run gate (owner order, deliberate, no bypass): with credentials unconfigured
  // every route except the setup wizard and its static assets redirects to /setup. The
  // setup action paths carry the test and save posts for the wizard's forms.
  const GATE_EXEMPT_PREFIXES = ['/css/', '/js/', '/vendor/'];
  const GATE_EXEMPT_PATHS = new Set(['/setup', '/setup/test', '/setup/save']);
  app.use((req, res, next) => {
    if (credentialsStore.isConfigured()) return next();
    if (GATE_EXEMPT_PATHS.has(req.path)) return next();
    for (const prefix of GATE_EXEMPT_PREFIXES) {
      if (req.path.startsWith(prefix)) return next();
    }
    res.redirect(302, '/setup');
  });

  app.use(express.urlencoded({ extended: false }));
  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    next();
  });

  const housekeeping = createHousekeeping({ db, settingsStore, log });
  const poller = createPoller({ db, client, settingsStore, housekeeping, log });
  // The housekeeping sweep events ride the poller's event ring (the same late-binding
  // pattern the client uses for its events).
  housekeeping.setEventSink((kind, text) => poller.pushEvent(kind, text));
  const pagesRouter = createPagesRouter({ store, client, settingsStore, credentialsStore, poller, housekeeping, log, appStartedAtMs, dataDir });
  const apiRouter = createApiRouter({ store, log: undefined });

  app.use(pagesRouter);
  app.use(apiRouter);

  // Everything else: the styled not-found page (also covers unknown item ids reached this way).
  app.use((req, res) => {
    res.status(404);
    res.render('404', { title: 'Not found', noteText: null });
  });

  // Friendly error page (never a crash, never a popup).
  app.use((err, req, res, next) => {
    if (log) log('error', `server: request error on ${req.method} ${req.originalUrl}: ${err.name || 'error'} ${err.message || ''}`.trim());
    if (res.headersSent) {
      next(err);
      return;
    }
    res.status(500);
    res.render('404', { title: 'Something went wrong', noteText: null });
  });

  const settingsNow = settingsStore.get();
  const port = clampPort(settingsNow.port);

  const server = app.listen(port, '127.0.0.1');
  server.on('listening', () => {
    log('info', `server: listening on http://localhost:${port} (region ${settingsNow.region}, data local, no build step)`);
  });
  server.on('error', (err) => {
    if (err && err.code === 'EADDRINUSE') {
      // Fail loudly with instructions; do not silently pick another port.
      // eslint-disable-next-line no-console
      console.error(`PORT ${port} IS BUSY: another program is listening on it.`);
      // eslint-disable-next-line no-console
      console.error('Stop that program, or set a different port on the settings page (applied after a restart), and start again.');
      if (log) log('error', `server: port ${port} busy, aborting start (EADDRINUSE)`);
      process.exit(1);
      return;
    }
    // eslint-disable-next-line no-console
    console.error(`server: listen failed: ${err.name || 'error'} ${err.message || ''}`.trim());
    if (log) log('error', `server: listen failed: ${err.code || err.name}`);
    process.exit(1);
  });

  poller.start();

  const shutdown = () => {
    log('info', 'server: shutting down');
    poller.stop();
    try { db.close(); } catch (err) { /* already closed */ }
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main();
