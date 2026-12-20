'use strict';

// Port probe for the start scripts. Prints exactly ONE word on stdout:
//   OURS: our app is listening on the configured port (its signature header is present).
//   OTHER: some other program holds the port (the start scripts fail loudly on this).
//   FREE: the port is free: safe to start the server.
// The port comes from data/settings.json when valid; the default is 4780.

const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');

let port = 4780;
try {
  const settings = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'data', 'settings.json'), 'utf8'));
  if (Number.isInteger(settings.port) && settings.port >= 1024 && settings.port <= 65535) port = settings.port;
} catch (err) {
  // No settings file yet: keep the default port.
}

const req = http.get({ host: '127.0.0.1', port, path: '/setup', timeout: 3000 }, (res) => {
  res.resume();
  process.stdout.write(res.headers['x-azeroth-exchange'] === 'azeroth-exchange' ? 'OURS' : 'OTHER');
  process.exit(0);
});
req.on('timeout', () => {
  req.destroy(new Error('probe timeout'));
});
req.on('error', () => {
  process.stdout.write('FREE');
  process.exit(0);
});
