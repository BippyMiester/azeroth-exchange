'use strict';

// Display formatting helpers. All values passed to templates are preformatted here
// (templates hold presentation only, no formatting logic).

// A5 EST DISPLAY LAW (owner order, 2026-12-20), extended by phase 2: storage stays UTC;
// every user-facing timestamp renders in ONE named display timezone, driven by the
// displayTimezone setting. The documented default (and the fallback when the setting is
// unset) stays America/New_York. The active zone is process state set at server start
// and after each settings save; nothing here reaches back into the settings store, so
// the single formatter never becomes a second settings reader.
const DEFAULT_DISPLAY_TZ = 'America/New_York';

const TIMEZONE_OPTIONS = [
  'America/New_York',
  'America/Chicago',
  'America/Denver',
  'America/Los_Angeles',
  'Europe/London',
  'Europe/Paris',
  'UTC'
];

const TIMEZONE_LABELS = {
  'America/New_York': 'Eastern Time',
  'America/Chicago': 'Central Time',
  'America/Denver': 'Mountain Time',
  'America/Los_Angeles': 'Pacific Time',
  'Europe/London': 'London time (GMT/BST)',
  'Europe/Paris': 'Central European Time',
  'UTC': 'UTC'
};

let displayTz = DEFAULT_DISPLAY_TZ;

function setDisplayTimezone(tz) {
  if (typeof tz === 'string' && TIMEZONE_OPTIONS.includes(tz)) displayTz = tz;
  return displayTz;
}

function displayTimezone() {
  return displayTz;
}

function timezoneShortLabel(tz) {
  return TIMEZONE_LABELS[tz] || tz;
}

const DISPLAY_TZ = DEFAULT_DISPLAY_TZ;
const DISPLAY_TZ_LABEL = 'Times shown in Eastern Time (America/New_York)';

function estText(unixSeconds) {
  if (!Number.isFinite(Number(unixSeconds))) return '-';
  const date = new Date(Number(unixSeconds) * 1000);
  const stamp = new Intl.DateTimeFormat('en-US', {
    timeZone: displayTz,
    year: 'numeric',
    month: 'short',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false
  }).format(date);
  return stamp.replace(', ', ' ');
}

function tzLabelText() {
  return `Times shown in ${timezoneShortLabel(displayTz)} (${displayTz})`;
}

// Copper conversion: 100 copper = 1 silver, 100 silver = 10000 copper = 1 gold.
function copperToText(value, compact) {
  if (value === null || value === undefined || !Number.isFinite(Number(value))) return '-';
  const v = Math.round(Number(value));
  if (v < 0) return '-';
  const gold = Math.floor(v / 10000);
  const silver = Math.floor((v % 10000) / 100);
  const copper = v % 100;
  const parts = [];
  if (gold > 0) parts.push(`${gold.toLocaleString('en-US')}g`);
  if (silver > 0) parts.push(`${silver}s`);
  if (copper > 0 || parts.length === 0) parts.push(`${copper}c`);
  const text = parts.join(' ');
  if (!compact) return text;
  // Compact view: gold and one smaller unit, so wide tables stay readable on mobile.
  return parts.slice(0, 2).join(' ');
}

// C3 hero digit groups: three separate groups for the tinted g/s/c spans.
function copperToParts(value) {
  if (value === null || value === undefined || !Number.isFinite(Number(value)) || Number(value) < 0) return null;
  const v = Math.round(Number(value));
  const gold = Math.floor(v / 10000);
  const silver = Math.floor((v % 10000) / 100);
  const copper = v % 100;
  return {
    gold: gold > 0 ? gold.toLocaleString('en-US') : null,
    silver: silver > 0 || gold > 0 ? String(silver) : (gold === 0 ? String(silver) : null),
    copper: String(copper)
  };
}

function quantityToText(value) {
  if (value === null || value === undefined || !Number.isFinite(Number(value))) return '-';
  return Number(value).toLocaleString('en-US');
}

function utcText(unixSeconds) {
  if (!Number.isFinite(Number(unixSeconds))) return '-';
  return new Date(Number(unixSeconds) * 1000).toISOString().replace('T', ' ').replace(/\..*$/, ' UTC');
}

function uptimeText(startedAtMs, nowMs) {
  const seconds = Math.max(0, Math.floor(((nowMs || Date.now()) - startedAtMs) / 1000));
  const days = Math.floor(seconds / 86400);
  const hours = Math.floor((seconds % 86400) / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  if (days > 0) return `${days}d ${hours}h ${minutes}m`;
  if (hours > 0) return `${hours}h ${minutes}m`;
  return `${minutes}m ${seconds % 60}s`;
}

// Percent change as display text and a direction key for the trend indicator.
// The home table change column: percent change of the normal series across the change
// window (12 or 24 hours, the changeWindowHours setting; see docs/running.md for the
// exact reading and the scope semantics).
function changeText(changePct) {
  if (changePct === null || changePct === undefined || !Number.isFinite(Number(changePct))) {
    return { text: '-', direction: 'flat' };
  }
  const pct = Number(changePct);
  if (pct > 0) return { text: `+${pct.toFixed(1)}%`, direction: 'up' };
  if (pct < 0) return { text: `${pct.toFixed(1)}%`, direction: 'down' };
  return { text: '0.0%', direction: 'flat' };
}

// The slug in /item/<id>/<slug> is cosmetic: it is only used to make URLs human readable.
function slugify(text) {
  return String(text || 'item')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'item';
}

module.exports = {
  copperToText,
  copperToParts,
  quantityToText,
  utcText,
  uptimeText,
  changeText,
  slugify,
  estText,
  tzLabelText,
  setDisplayTimezone,
  displayTimezone,
  timezoneShortLabel,
  TIMEZONE_OPTIONS,
  TIMEZONE_LABELS,
  DISPLAY_TZ,
  DISPLAY_TZ_LABEL
};
