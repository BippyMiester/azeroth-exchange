'use strict';

// Settings module: reads and writes data/settings.json (the only app settings store).
//
// Keys: pollEnabled, pollIntervalMinutes, region, port, chartShowMaxDefault, routeForms.
// routeForms remembers, per region, which route form of the auction house index worked
// ("index" for the /index suffix form, "slash" for the trailing slash form). The Blizzard
// route family flipped between those two forms in documented ways, so the client probes
// and persists the working form here.
//
// Writes are atomic (temp file plus rename). Reads are cached in memory and revalidated
// against the file's mtime, so hot loops never touch the disk per call (package A fix:
// the per-iteration reads of the old get() starved the event loop during catch-up).

const fs = require('node:fs');
const path = require('node:path');

const DEFAULTS = {
  pollEnabled: true,
  pollIntervalMinutes: 60,
  region: 'us',
  port: 4780,
  chartShowMaxDefault: false,
  routeForms: {}
};

const ALLOWED_REGIONS = ['us', 'eu', 'kr', 'tw'];   // only 'us' is selectable in phase 1
const ALLOWED_INTERVALS = [30, 60, 120];

function settingsFile(dataDir) {
  return path.join(dataDir, 'settings.json');
}

function mergeDefaults(fileData) {
  const merged = { ...DEFAULTS, ...fileData };
  merged.routeForms = { ...DEFAULTS.routeForms };
  if (fileData && typeof fileData === 'object' && fileData.routeForms && typeof fileData.routeForms === 'object') {
    merged.routeForms = { ...merged.routeForms, ...fileData.routeForms };
  }
  if (typeof merged.pollEnabled !== 'boolean') merged.pollEnabled = DEFAULTS.pollEnabled;
  if (typeof merged.chartShowMaxDefault !== 'boolean') merged.chartShowMaxDefault = DEFAULTS.chartShowMaxDefault;
  if (!Number.isFinite(merged.pollIntervalMinutes)) merged.pollIntervalMinutes = DEFAULTS.pollIntervalMinutes;
  if (!Number.isInteger(merged.port)) merged.port = DEFAULTS.port;
  if (typeof merged.region !== 'string' || !ALLOWED_REGIONS.includes(merged.region)) merged.region = DEFAULTS.region;
  return merged;
}

function createSettings({ dataDir, log }) {
  const file = settingsFile(dataDir);

  // In-memory merged view; only a changed file mtime forces a re-read.
  let cachedMerged = null;
  let cachedMtimeMs = -1;

  function readMerged() {
    let mtimeMs = -1;
    try {
      mtimeMs = fs.statSync(file).mtimeMs;
    } catch (err) {
      mtimeMs = -1;
    }
    if (cachedMerged !== null && mtimeMs === cachedMtimeMs) return cachedMerged;

    let fileData = {};
    try {
      fileData = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (err) {
      fileData = {};
    }
    cachedMerged = mergeDefaults(fileData);
    cachedMtimeMs = mtimeMs;
    return cachedMerged;
  }

  function get() {
    return readMerged();
  }

  function save(patch) {
    const merged = mergeDefaults({ ...get() });

    if (typeof patch === 'object' && patch !== null) {
      if (typeof patch.pollEnabled === 'boolean') merged.pollEnabled = patch.pollEnabled;
      if (typeof patch.chartShowMaxDefault === 'boolean') merged.chartShowMaxDefault = patch.chartShowMaxDefault;
      if (ALLOWED_INTERVALS.includes(patch.pollIntervalMinutes)) merged.pollIntervalMinutes = patch.pollIntervalMinutes;
      if (typeof patch.region === 'string' && ALLOWED_REGIONS.includes(patch.region)) merged.region = patch.region;
      if (Number.isInteger(patch.port) && patch.port >= 1024 && patch.port <= 65535) merged.port = patch.port;
      if (typeof patch.routeForm === 'object' && patch.routeForm !== null) {
        const { region, form } = patch.routeForm;
        if (typeof region === 'string' && ALLOWED_REGIONS.includes(region) && (form === 'index' || form === 'slash')) {
          merged.routeForms[region] = form;
        }
      }
    }

    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(merged, null, 2)}\n`, 'utf8');
    fs.renameSync(tmp, file);
    cachedMerged = mergeDefaults({ ...merged });
    cachedMtimeMs = -1;   // force one mtime revalidation on the next read
    if (log) log('info', 'settings: saved settings.json');
    return merged;
  }

  return { get, save };
}

module.exports = { createSettings, DEFAULTS, ALLOWED_REGIONS, ALLOWED_INTERVALS };
