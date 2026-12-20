'use strict';

// Settings module: reads and writes data/settings.json (the only app settings store).
//
// Keys (phase 1): pollEnabled, pollIntervalMinutes, region, port, chartShowMaxDefault,
// routeForms. routeForms remembers, per region, which route form of the auction house
// index worked ("index" for the /index suffix form, "slash" for the trailing slash form).
//
// Keys (phase 2, additive, owner order 2026-12-20):
// - markets: the download matrix plan as an array of enabled market keys
//   ("region|rulesetId|faction", lowercase; the 32 slot universe lives in src/markets.js).
//   Documented default when the key is absent: us|2|alliance and us|2|horde ON, all
//   other 30 slots OFF. Applies at load time without touching stored data.
// - marketHouseMap: the (region, ruleset, faction) to house id mapping, learned per
//   region from that region's own auction index discovery and persisted additively.
//   Seeded with the grounded US decode; entries are merged, never wiped, at save.
// - changeWindowHours: 12 or 24 (default 12). Drives the change computation.
// - displayTimezone: one exactly of
//   America/New_York, America/Chicago, America/Denver, America/Los_Angeles,
//   Europe/London, Europe/Paris, UTC (default America/New_York). Storage stays UTC.
// - retentionDays: an integer 1 to 365 (default 30) or the literal string "never"
//   (no automatic sweep).
//
// Writes are atomic (temp file plus rename). Reads are cached in memory and revalidated
// against the file's mtime, so hot loops never touch the disk per call (package A fix:
// the per-iteration reads of the old get() starved the event loop during catch-up).
// Load never rewrites or drops existing keys: absent keys load their documented default,
// invalid values fall back to their default, valid keys survive untouched.

const fs = require('node:fs');
const path = require('node:path');
const {
  MARKET_REGIONS,
  DEFAULT_ENABLED_MARKETS,
  normalizeMarketList,
  usSeedHouseMap,
  isValidHouseMapEntryValue,
  parseMarketKey
} = require('./markets');

const DEFAULTS = {
  pollEnabled: true,
  pollIntervalMinutes: 60,
  region: 'us',
  port: 4780,
  chartShowMaxDefault: false,
  routeForms: {},
  markets: null,               // resolved to the owner-ordered default on merge
  marketHouseMap: null,        // resolved to the US seed on merge
  changeWindowHours: 12,
  displayTimezone: 'America/New_York',
  retentionDays: 30
};

const ALLOWED_REGIONS = ['us', 'eu', 'kr', 'tw'];   // only 'us' is selectable in phase 1
const ALLOWED_INTERVALS = [30, 60, 120];
const ALLOWED_CHANGE_WINDOWS = [12, 24];
const ALLOWED_TIMEZONES = [
  'America/New_York',
  'America/Chicago',
  'America/Denver',
  'America/Los_Angeles',
  'Europe/London',
  'Europe/Paris',
  'UTC'
];
const RETENTION_MIN_DAYS = 1;
const RETENTION_MAX_DAYS = 365;

function settingsFile(dataDir) {
  return path.join(dataDir, 'settings.json');
}

function normalizeRetention(raw) {
  if (raw === 'never' || raw === 'Never') return 'never';
  const n = typeof raw === 'number' ? raw : (typeof raw === 'string' && raw.trim() !== '' ? Number.parseInt(raw, 10) : Number.NaN);
  if (Number.isInteger(n) && n >= RETENTION_MIN_DAYS && n <= RETENTION_MAX_DAYS) return n;
  return null;
}

// Merge file data onto the defaults. Array and object keys are always fresh copies so a
// cached merged view can never be mutated through another reference.
function mergeDefaults(fileData) {
  const source = fileData && typeof fileData === 'object' ? fileData : {};

  const merged = { ...DEFAULTS, ...source };

  merged.routeForms = { ...DEFAULTS.routeForms };
  if (source.routeForms && typeof source.routeForms === 'object') {
    merged.routeForms = { ...merged.routeForms, ...source.routeForms };
  }

  // markets: absent (or not an array) loads the owner-ordered matrix default; a stored
  // array keeps its valid entries in order (invalid entries dropped by validation).
  const normalized = normalizeMarketList(source.markets);
  merged.markets = normalized === null
    ? DEFAULT_ENABLED_MARKETS.slice()
    : normalized;

  // marketHouseMap: absent loads the grounded US seed; present keeps valid entries and
  // merges any missing US seed entries under them (additive only, stored values win).
  merged.marketHouseMap = { ...usSeedHouseMap() };
  if (source.marketHouseMap && typeof source.marketHouseMap === 'object') {
    for (const [key, houseId] of Object.entries(source.marketHouseMap)) {
      if (!parseMarketKey(key)) continue;
      if (!isValidHouseMapEntryValue(houseId)) continue;
      merged.marketHouseMap[key] = houseId;
    }
  }

  if (typeof merged.pollEnabled !== 'boolean') merged.pollEnabled = DEFAULTS.pollEnabled;
  if (typeof merged.chartShowMaxDefault !== 'boolean') merged.chartShowMaxDefault = DEFAULTS.chartShowMaxDefault;
  if (!Number.isFinite(merged.pollIntervalMinutes)) merged.pollIntervalMinutes = DEFAULTS.pollIntervalMinutes;
  if (!Number.isInteger(merged.port)) merged.port = DEFAULTS.port;
  if (typeof merged.region !== 'string' || !ALLOWED_REGIONS.includes(merged.region)) merged.region = DEFAULTS.region;
  if (!ALLOWED_CHANGE_WINDOWS.includes(merged.changeWindowHours)) merged.changeWindowHours = DEFAULTS.changeWindowHours;
  if (typeof merged.displayTimezone !== 'string' || !ALLOWED_TIMEZONES.includes(merged.displayTimezone)) {
    merged.displayTimezone = DEFAULTS.displayTimezone;
  }
  merged.retentionDays = normalizeRetention(merged.retentionDays);
  if (merged.retentionDays === null) merged.retentionDays = DEFAULTS.retentionDays;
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
      if (Array.isArray(patch.markets)) {
        const normalized = normalizeMarketList(patch.markets);
        if (normalized !== null) merged.markets = normalized;
      }
      // marketHouseMap patches merge additively: entries join, nothing is ever removed.
      if (patch.marketHouseMap && typeof patch.marketHouseMap === 'object' && !Array.isArray(patch.marketHouseMap)) {
        for (const [key, houseId] of Object.entries(patch.marketHouseMap)) {
          if (!parseMarketKey(key)) continue;
          if (!isValidHouseMapEntryValue(houseId)) continue;
          merged.marketHouseMap[key] = houseId;
        }
      }
      if (ALLOWED_CHANGE_WINDOWS.includes(patch.changeWindowHours)) merged.changeWindowHours = patch.changeWindowHours;
      if (typeof patch.displayTimezone === 'string' && ALLOWED_TIMEZONES.includes(patch.displayTimezone)) {
        merged.displayTimezone = patch.displayTimezone;
      }
      const retention = normalizeRetention(patch.retentionDays);
      if (retention !== null) merged.retentionDays = retention;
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

module.exports = {
  createSettings,
  DEFAULTS,
  ALLOWED_REGIONS,
  ALLOWED_INTERVALS,
  ALLOWED_TIMEZONES,
  ALLOWED_CHANGE_WINDOWS,
  RETENTION_MIN_DAYS,
  RETENTION_MAX_DAYS
};
