'use strict';

// Logging: writes timestamped lines to both the console and <data dir>/logs/app.log.
// The logger never receives credential material by call site convention: no token values,
// no client ids, no secret file contents.

const fs = require('node:fs');
const path = require('node:path');

function createLogger(dataDir) {
  const dir = path.join(dataDir, 'logs');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'app.log');
  const stream = fs.createWriteStream(file, { flags: 'a' });

  function log(level, message) {
    const line = `[${new Date().toISOString()}] ${String(level).toUpperCase()} ${message}`;
    // eslint-disable-next-line no-console
    console.log(line);
    stream.write(`${line}\n`);
  }

  return log;
}

module.exports = { createLogger };
