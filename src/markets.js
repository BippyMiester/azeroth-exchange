'use strict';

// THE MARKET MATRIX LAW (phase 2, owner order 2026-12-20): the download plan is a matrix
// over regions (us, eu, kr, tw), rulesets (1 = PvP, 2 = Normal, 3 = Roleplay,
// 15 = Roleplay PvP), and factions (alliance, horde): 4 x 4 x 2 = 32 market slots, each
// ON or OFF. ON means polled and stored. Stored market keys read like "us|2|horde":
// lowercase, pipe separated, exactly this format everywhere (settings, query parameters).
//
// The three-coordinate law stands (src/sources.js): the faction IS the house; house ids
// stay internal routing keys. The US (ruleset, faction) to house id mapping is already
// grounded there (decode + 2026-12-20 live probe). For any OTHER region the mapping is
// learned from that region's own auction index discovery, persisted additively into
// settings.marketHouseMap, with the house-id decode below used only to place labels on
// the region's own discovered ids. If a region's id set does not match the documented
// family layout, the mapping stays unresolved and those markets are simply not polled
// (no guessed ids are ever pulled).

const MARKET_REGIONS = ['us', 'eu', 'kr', 'tw'];

// Owner-ordered ruleset labels (2026-12-20): 1 = PvP, 2 = Normal, 3 = Roleplay, 15 = Roleplay PvP.
const MARKET_RULESETS = [
  { id: 1, label: 'PvP' },
  { id: 2, label: 'Normal' },
  { id: 3, label: 'Roleplay' },
  { id: 15, label: 'Roleplay PvP' }
];

const MARKET_FACTIONS = ['alliance', 'horde'];

const FACTION_LABELS = { alliance: 'Alliance', horde: 'Horde' };

// Owner-ordered download matrix default (2026-12-20): US Normal both factions ON,
// everything else OFF. Applied whenever the markets key is absent from settings.json.
const DEFAULT_ENABLED_MARKETS = ['us|2|alliance', 'us|2|horde'];

// The house-id decode layout, generalized from the documented US ground truth
// (110 Alliance PvP, 111 Alliance Normal, 112 Alliance Hardcore, 113 Horde PvP,
// 114 Horde Normal, 115 Horde Hardcore, 116 Blackwater PvP, 117 Blackwater Normal,
// 118 Blackwater Hardcore, 119 Alliance RP, 120 Horde RP, 121 Blackwater RP,
// 123 Alliance RP PvP, 124 Horde RP PvP, 125 Blackwater RP PvP). The decode is a
// positional walk over the region's own ascending id set:
// - the first NINE ids are the family block (three consecutive per faction tier,
//   Alliance, Horde, Blackwater; ruleset position PvP, Normal, Hardcore),
// - the next THREE consecutive ids are the Roleplay block (one per faction tier),
// - the next THREE consecutive ids (possibly after a gap, since the US set famously
//   skips one id) are the Roleplay PvP block,
// - anything else (fewer ids, extra ids, non consecutive blocks) is refused: never a
//   guessed mapping.
const DECODE_FACTION_TIERS = ['alliance', 'horde', 'blackwater'];
const DECODE_FAMILY_RULESETS = [
  { id: 1, label: 'PvP' },
  { id: 2, label: 'Normal' },
  { id: null, label: 'Hardcore' }
];

function marketKey(region, rulesetId, faction) {
  return `${region}|${rulesetId}|${faction}`;
}

function parseMarketKey(raw) {
  const text = String(raw || '').trim().toLowerCase();
  const parts = text.split('|');
  if (parts.length !== 3) return null;
  const [region, rulesetText, faction] = parts;
  if (!MARKET_REGIONS.includes(region)) return null;
  const rulesetId = Number.parseInt(rulesetText, 10);
  if (!Number.isInteger(rulesetId) || !MARKET_RULESETS.some((r) => r.id === rulesetId)) return null;
  if (!MARKET_FACTIONS.includes(faction)) return null;
  return { region, rulesetId, faction, key: text };
}

function rulesetLabel(rulesetId) {
  const found = MARKET_RULESETS.find((r) => r.id === rulesetId);
  return found ? found.label : null;
}

// User-facing coords label: "US | Normal | Horde" (the status table's convention).
function marketLabel(key) {
  const parsed = parseMarketKey(key);
  if (!parsed) return null;
  return `${parsed.region.toUpperCase()} | ${rulesetLabel(parsed.rulesetId)} | ${FACTION_LABELS[parsed.faction]}`;
}

// The view selector's one-market-per-option label, in the owner's spaced-hyphen style:
// "US - Normal - Horde" (never em or en dashes; plain hyphens with spaces).
function marketPickLabel(key) {
  const parsed = parseMarketKey(key);
  if (!parsed) return null;
  return `${parsed.region.toUpperCase()} - ${rulesetLabel(parsed.rulesetId)} - ${FACTION_LABELS[parsed.faction]}`;
}

function allMarketKeys() {
  const keys = [];
  for (const region of MARKET_REGIONS) {
    for (const ruleset of MARKET_RULESETS) {
      for (const faction of MARKET_FACTIONS) {
        keys.push(marketKey(region, ruleset.id, faction));
      }
    }
  }
  return keys;
}

// Validate and normalize a submitted market list: valid matrix keys only, deduped,
// order preserved. Returns null when the input is not an array of strings (the caller
// then keeps the stored value).
function normalizeMarketList(raw) {
  if (!Array.isArray(raw)) return null;
  const seen = new Set();
  const out = [];
  for (const entry of raw) {
    const parsed = parseMarketKey(typeof entry === 'string' ? entry : '');
    if (!parsed || seen.has(parsed.key)) continue;
    seen.add(parsed.key);
    out.push(parsed.key);
  }
  return out;
}

function isValidHouseMapEntryValue(value) {
  return Number.isInteger(value) && value > 0;
}

// The US mapping seed, derived from the grounded decode in src/sources.js (used only to
// place labels; ids come from the documented US probe). Blackwater and Hardcore houses
// stay out: the matrix universe is alliance and horde over rulesets 1, 2, 3, 15.
function usSeedHouseMap() {
  const { HOUSE_SOURCES } = require('./sources');
  const labelToId = { PvP: 1, Normal: 2, Roleplay: 3, 'Roleplay PvP': 15 };
  const map = {};
  for (const [houseId, src] of Object.entries(HOUSE_SOURCES)) {
    if (src.ruleset === 'Hardcore') continue;
    if (typeof src.faction !== 'string') continue;
    const faction = src.faction.toLowerCase();
    if (!MARKET_FACTIONS.includes(faction)) continue;
    const rulesetId = labelToId[src.ruleset];
    if (!rulesetId) continue;
    map[marketKey('us', rulesetId, faction)] = Number(houseId);
  }
  return map;
}

// Resolve the house id for one US market straight from the grounded decode (independent
// of the persisted map; belt and braces for a hand-edited or partially seeded map).
function usHouseForMarket(region, rulesetId, faction) {
  if (region !== 'us') return null;
  const { HOUSE_SOURCES } = require('./sources');
  const labelToId = { 1: 'PvP', 2: 'Normal', 3: 'Roleplay', 15: 'Roleplay PvP' };
  const wantedLabel = labelToId[rulesetId];
  const wantedFaction = FACTION_LABELS[faction];
  if (!wantedLabel || !wantedFaction) return null;
  for (const [houseId, src] of Object.entries(HOUSE_SOURCES)) {
    if (src.ruleset === wantedLabel && src.faction === wantedFaction) return Number(houseId);
  }
  return null;
}

// Decode a region's own auction-index id set into (ruleset, faction) house entries.
// Strict positional walk against the documented family layout (see above); anything
// else is refused (reason returned), never guessed.
function deriveRegionHouseMap(region, houseIds) {
  const ids = Array.from(new Set(houseIds.filter((id) => Number.isInteger(id)))).sort((a, b) => a - b);
  if (ids.length === 0) return { ok: false, reason: 'index listed no house ids' };

  if (ids.length > 15) {
    return { ok: false, reason: `index listed more ids (${ids.length}) than the documented family layout (15), so the block order is unknown; mapping not derived` };
  }
  if (ids.length < 15) {
    return {
      ok: false,
      reason: `index listed ${ids.length} ids, the family layout needs all 15; mapping not derived`
    };
  }

  const familyOk = ids[0] !== undefined && ids[8] === ids[0] + 8;
  if (!familyOk) {
    return { ok: false, reason: 'the first nine ids are not the consecutive family block; mapping not derived' };
  }
  const rpOk = ids[10] === ids[9] + 1 && ids[11] === ids[9] + 2;
  if (!rpOk) {
    return { ok: false, reason: 'the Roleplay ids are not three consecutive ids after the family block; mapping not derived' };
  }
  const rpPvpOk = ids[13] === ids[12] + 1 && ids[14] === ids[12] + 2;
  if (!rpPvpOk) {
    return { ok: false, reason: 'the Roleplay PvP ids are not three consecutive ids after the Roleplay block; mapping not derived' };
  }

  const entries = [];
  for (let p = 0; p < 9; p += 1) {
    const rule = DECODE_FAMILY_RULESETS[p % 3];
    entries.push({
      houseId: ids[p],
      faction: DECODE_FACTION_TIERS[Math.floor(p / 3)],
      rulesetId: rule.id,
      rulesetLabel: rule.label
    });
  }
  for (let p = 0; p < 3; p += 1) {
    entries.push({ houseId: ids[9 + p], faction: DECODE_FACTION_TIERS[p], rulesetId: 3, rulesetLabel: 'Roleplay' });
  }
  for (let p = 0; p < 3; p += 1) {
    entries.push({ houseId: ids[12 + p], faction: DECODE_FACTION_TIERS[p], rulesetId: 15, rulesetLabel: 'Roleplay PvP' });
  }

  return { ok: true, entries, region, base: ids[0] };
}

// Keep only entries that name a valid matrix market for this region, as a marketHouseMap
// fragment (market key to house id), additive by construction.
function houseMapFragmentFromDecode(region, entries) {
  const fragment = {};
  for (const e of entries) {
    if (!e || e.rulesetId === null) continue;
    if (!MARKET_FACTIONS.includes(e.faction)) continue;
    fragment[marketKey(region, e.rulesetId, e.faction)] = e.houseId;
  }
  return fragment;
}

module.exports = {
  MARKET_REGIONS,
  MARKET_RULESETS,
  MARKET_FACTIONS,
  FACTION_LABELS,
  DEFAULT_ENABLED_MARKETS,
  marketKey,
  parseMarketKey,
  rulesetLabel,
  marketLabel,
  marketPickLabel,
  allMarketKeys,
  normalizeMarketList,
  isValidHouseMapEntryValue,
  usSeedHouseMap,
  usHouseForMarket,
  deriveRegionHouseMap,
  houseMapFragmentFromDecode
};
