'use strict';

// Data layer: all SQLite queries for pages and the JSON series endpoint live here.
// Routes stay thin, templates stay presentation-only; the classic AH category order is
// applied by NAME matching here (never by hardcoded class ids: only synced class data
// decides what exists and what it is called).
//
// Phase 2 scope law (ONE MARKET AT A TIME, owner order 2026-12-20): every read path
// that answers a market question is scoped to exactly ONE enabled market of the
// download matrix ("us|2|horde"). There is no combined or union view anywhere: when no
// scope argument arrives, the routes resolve the DEFAULT market (the first enabled
// market in deterministic order that carries snapshot rows) and answer that market's
// own deep history unchanged.
//
// The change computation (window based, owner order 2026-12-20): last = the item's latest
// snapshot normal within the scope; previous = the latest snapshot at or before
// (now - changeWindowHours); when no snapshot exists that old, the OLDEST available
// snapshot fills in (flagged in results as usedOldest). A longer 7 day context change
// rides the same function with a 7 day cutoff.

const { buildTerminalCandles } = require('./candles');
const { copperToText, quantityToText, utcText, changeText, slugify } = require('./format');
const { sourceForHouse, sourceLabelForHouse } = require('./sources');
const {
  parseMarketKey,
  marketLabel,
  marketPickLabel,
  rulesetLabel,
  FACTION_LABELS
} = require('./markets');
const fs = require('node:fs');

// The classic auction house category order, matched case-insensitively by class name.
// Classes whose names do not match any entry are appended after, alphabetically.
const CLASSIC_ORDER = [
  'weapons', 'armor', 'container', 'consumable', 'trade goods', 'projectile',
  'quiver', 'recipe', 'reagent', 'miscellaneous', 'keys', 'quest'
];// Home table sort keys, whitelisted; the ORDER BY fragment is chosen from this map only.
// display_name carries the Unknown (id N) fallback so unnamed rows sort honestly. Each
// key carries its table header sort text (short) and its long label.
const SORTS = {
  change: { sql: 'change_pct DESC, display_name COLLATE NOCASE ASC', label: 'trend change (largest first)', short: 'Window change (high first)' },
  changeAsc: { sql: 'change_pct ASC NULLS LAST, display_name COLLATE NOCASE ASC', label: 'trend change (smallest first)', short: 'Window change (low first)' },
  name: { sql: 'display_name COLLATE NOCASE ASC', label: 'name (a to z)', short: 'Name' },
  min: { sql: 'min_copper ASC NULLS LAST, display_name COLLATE NOCASE ASC', label: 'min price (low first)', short: 'Min' },
  normal: { sql: 'normal_copper ASC NULLS LAST, display_name COLLATE NOCASE ASC', label: 'normal price (low first)', short: 'Normal' }
};

const BROWSE_LIMIT = 500;   // explicit bound: the table shows the first 500 rows by the chosen sort
const MOVERS_CAP = 50;      // hard ceiling for per-side mover counts
const WATCHLIST_MAX_IDS = 500;   // bounded id list for the watchlist read path
const WATCHLIST_CHUNK = 300;     // ids per query round (bounded IN lists)
const SEVEN_DAY_SECONDS = 7 * 86400;

function createStore({ db, settingsStore }) {
  function region() {
    return settingsStore.get().region;
  }

  function changeWindowSeconds() {
    const hours = settingsStore.get().changeWindowHours;
    return (Number.isFinite(hours) && hours > 0 ? hours : 12) * 3600;
  }

  function qualityClassFor(quality) {
    if (!quality) return 'q-unknown';
    return `q-${quality.toLowerCase().replace(/[^a-z]/g, '')}`;
  }

  // ---- Scope resolution ----

  // ONE MARKET AT A TIME (owner order, 2026-12-20, refined by the 2026-12-20 default-view
  // order): the default market is us|2|alliance whenever it is enabled and carries
  // snapshot rows; otherwise the first enabled market in deterministic order
  // (region, ruleset, faction) that carries rows; when no enabled market has rows yet,
  // the first enabled market itself (the per-source collecting state covers it).
  function defaultMarketKey() {
    const s = settingsStore.get();
    const map = s.marketHouseMap || {};
    const ordered = (Array.isArray(s.markets) ? s.markets.slice() : [])
      .map(parseMarketKey)
      .filter(Boolean)
      .sort((a, b) => {
        if (a.region !== b.region) return a.region < b.region ? -1 : 1;
        if (a.rulesetId !== b.rulesetId) return a.rulesetId - b.rulesetId;
        return a.faction < b.faction ? -1 : 1;
      })
      .map((p) => p.key);
    if (ordered.length === 0) return null;
    const rowsByPair = new Map(db.prepare('SELECT house_id, region, COUNT(*) AS n FROM auction_snapshots GROUP BY house_id, region')
      .all().map((r) => [`${r.region}|${r.house_id}`, Number(r.n)]));
    const hasRows = (key) => {
      const parsed = parseMarketKey(key);
      const houseId = map[key];
      return Boolean(parsed && Number.isInteger(houseId) && (rowsByPair.get(`${parsed.region}|${houseId}`) || 0) > 0);
    };
    // The owner's default view first, the first-with-data rule second.
    if (ordered.includes('us|2|alliance') && hasRows('us|2|alliance')) return 'us|2|alliance';
    for (const key of ordered) {
      if (hasRows(key)) return key;
    }
    return ordered[0];
  }

  function resolveScope(rawSource) {
    const s = settingsStore.get();
    const enabledKeys = Array.isArray(s.markets) ? s.markets.slice() : [];
    const map = s.marketHouseMap || {};

    function houseIdFor(key) {
      const mapped = map[key];
      return Number.isInteger(mapped) && mapped > 0 ? mapped : null;
    }

    function buildScope(key, parsed) {
      const id = houseIdFor(key);
      return {
        kind: 'market',
        key,
        label: marketLabel(key),
        pickLabel: marketPickLabel(key),
        region: parsed.region,
        rulesetId: parsed.rulesetId,
        faction: parsed.faction,
        houseIds: id !== null ? [id] : [],
        resolved: id !== null,
        caption: `${marketPickLabel(key)} only: this market's own full history, unchanged.`
      };
    }

    if (rawSource === undefined || rawSource === null || String(rawSource).trim() === '') {
      const key = defaultMarketKey();
      if (!key) {
        return { ok: false, reason: 'no market is enabled in the download matrix yet' };
      }
      const scope = buildScope(key, parseMarketKey(key));
      return { ok: true, scope: { ...scope, regions: regionsForScope(scope) } };
    }

    const raw = String(rawSource).trim().toLowerCase().replace(/:/g, '|');
    const parsed = parseMarketKey(raw);
    if (!parsed) {
      return { ok: false, reason: `source "${rawSource}" is not a valid market key (region|ruleset|faction, lowercase)` };
    }
    if (!enabledKeys.includes(parsed.key)) {
      return { ok: false, reason: `source "${parsed.key}" is not an enabled market in the download matrix` };
    }
    const scope = buildScope(parsed.key, parsed);
    return { ok: true, scope: { ...scope, regions: [parsed.region] } };
  }

  // ---- Change and SQL helpers ----

  // The regions a scope reads from: a market scope reads its own region only, and the
  // legacy single-house kind reads the configured region. Region column row filtering is
  // what keeps the shared house id band apart (the 2026-12-20 eu proof: Forever lists
  // the same 15 house ids per region).
  function regionsForScope(scope) {
    if (!scope) return [region()];
    if (scope.kind === 'market') return [scope.region];
    if (scope.kind === 'house') return [region()];
    return [region()];
  }

  // Shared CTE chain: scoped rows -> per (item, timestamp) median values -> per item
  // windowed change fields. holders are positional parameter values. withCutoff binds
  // the cutoff parameter (change reads: 'both' binds two cutoffs, the trend table's
  // window change and its 7 day context); without it the CTE binds one parameter fewer
  // (pure combination reads).
  function scopedChangeSql(houseIds, regions, itemIds, withCutoff) {
    const withWindow = withCutoff !== false;
    const houseHolders = houseIds.map(() => '?').join(', ');
    const regionHolders = regions.map(() => '?').join(', ');
    const itemFilter = Array.isArray(itemIds) && itemIds.length > 0
      ? ` AND s.item_id IN (${itemIds.map(() => '?').join(', ')})`
      : '';
    const cutoffExpr = withCutoff === 'both'
      ? `MAX(CASE WHEN t <= ? THEN t END) OVER (PARTITION BY item_id) AS cut_t,
               MAX(CASE WHEN t <= ? THEN t END) OVER (PARTITION BY item_id) AS cut7_t,`
      : (withWindow
        ? 'MAX(CASE WHEN t <= ? THEN t END) OVER (PARTITION BY item_id) AS cut_t,'
        : 'NULL AS cut_t,');
    return `
      WITH scoped AS (
        SELECT s.item_id AS item_id, s.fetched_at_utc AS t, s.normal_copper AS n,
               s.min_copper AS mn, s.max_copper AS mx,
               s.total_quantity AS q, s.auction_count AS ac
        FROM auction_snapshots s
        WHERE s.house_id IN (${houseHolders}) AND s.region IN (${regionHolders})${itemFilter}
      ),
      ranks AS (
        SELECT item_id, t, n, mn, mx, q, ac,
               ROW_NUMBER() OVER (PARTITION BY item_id, t ORDER BY n, mn) AS rn,
               COUNT(*) OVER (PARTITION BY item_id, t) AS cnt
        FROM scoped
      ),
      med AS (
        SELECT item_id, t,
               MIN(mn) AS min_c, MAX(mx) AS max_c,
               SUM(q) AS qty, SUM(ac) AS ac,
               AVG(n) AS normal
        FROM ranks
        WHERE rn IN ((cnt + 1) / 2, (cnt + 2) / 2)
        GROUP BY item_id, t
      ),
      marked AS (
        SELECT item_id, t, normal, min_c, max_c, qty, ac,
               MAX(t) OVER (PARTITION BY item_id) AS max_t,
               ${cutoffExpr}
               MIN(t) OVER (PARTITION BY item_id) AS min_t
        FROM med
      )
    `;
  }

  function changePercent(last, prev) {
    if (last === null || prev === null || last <= 0 || prev <= 0) return null;
    return (last - prev) * 100.0 / prev;
  }

  // Per item: the latest median values plus the windowed previous normal (cutoff-
  // capped, oldest fallback) inside one house-id scope. Returns rows:
  // { itemId, t, min, normal, max, qty, auctionCount, prevNormal, prevT, usedOldest }.
  function scopedChangeRows(houseIds, cutoffSec, itemIds, regions) {
    if (!Array.isArray(houseIds) || houseIds.length === 0) return [];
    const activeRegions = Array.isArray(regions) && regions.length > 0 ? regions : regionsForScope(null);
    const itemFilter = Array.isArray(itemIds) && itemIds.length > 0
      ? itemIds.map(() => '?').join(', ')
      : null;
    const cte = scopedChangeSql(houseIds, activeRegions, itemIds);
    const baseParams = [...houseIds, ...activeRegions];
    if (itemFilter) baseParams.push(...itemIds);
    baseParams.push(cutoffSec);

    const sql = `${cte}
      SELECT item_id,
             MAX(CASE WHEN t = max_t THEN normal END) AS last_normal,
             MAX(CASE WHEN t = max_t THEN min_c END) AS last_min,
             MAX(CASE WHEN t = max_t THEN max_c END) AS last_max,
             MAX(CASE WHEN t = max_t THEN qty END) AS last_qty,
             MAX(CASE WHEN t = max_t THEN ac END) AS last_ac,
             MAX(max_t) AS last_t,
             MAX(CASE WHEN cut_t IS NOT NULL AND t = cut_t THEN normal END) AS prev_normal,
             MAX(CASE WHEN cut_t IS NOT NULL AND t = cut_t THEN t END) AS prev_t,
             MAX(CASE WHEN cut_t IS NULL AND t = min_t THEN normal END) AS oldest_normal,
             MAX(CASE WHEN cut_t IS NULL AND t = min_t THEN t END) AS oldest_t
      FROM marked
      GROUP BY item_id
    `;
    return db.prepare(sql).all(...baseParams).map((r) => {
      const usedOldest = !(r.prev_normal !== null && r.prev_normal !== undefined);
      const prevNormal = usedOldest ? r.oldest_normal : r.prev_normal;
      const prevT = usedOldest ? r.oldest_t : r.prev_t;
      return {
        itemId: r.item_id,
        t: r.last_t,
        min: r.last_min === null ? null : Number(r.last_min),
        normal: r.last_normal === null ? null : Number(r.last_normal),
        max: r.last_max === null ? null : Number(r.last_max),
        qty: r.last_qty === null ? null : Number(r.last_qty),
        auctionCount: r.last_ac === null ? null : Number(r.last_ac),
        prevT: prevT === null || prevT === undefined ? null : Number(prevT),
        prevNormal: prevNormal === null || prevNormal === undefined ? null : Number(prevNormal),
        changePct: changePercent(
          r.last_normal === null || r.last_normal === undefined ? null : Number(r.last_normal),
          prevNormal
        ),
        usedOldest
      };
    });
  }

  // ---- Categories (unchanged law) ----

  function getCategories(selectedId, selectedSubclassId) {
    const reg = region();
    const classRows = db.prepare(`
      SELECT c.id, c.name, COUNT(i.id) AS n
      FROM item_classes c
      LEFT JOIN items i ON i.region = c.region AND i.item_class_id = c.id
      LEFT JOIN item_kinds k ON k.region = i.region AND k.item_id = i.id AND k.kind = 'pet-cage'
      WHERE c.region = ? AND k.item_id IS NULL
      GROUP BY c.id, c.name
    `).all(reg);
    // Subclass counts ride the SAME coverage source as class counts (the synced items
    // rows); names come from Blizzard's synced item-class and subclass data only.
    const subRows = db.prepare(`
      SELECT s.item_class_id AS classId, s.id, s.name, COUNT(i.id) AS n
      FROM item_subclasses s
      LEFT JOIN items i ON i.region = s.region AND i.item_class_id = s.item_class_id AND i.item_subclass_id = s.id
      LEFT JOIN item_kinds k ON k.region = i.region AND k.item_id = i.id AND k.kind = 'pet-cage'
      WHERE s.region = ? AND k.item_id IS NULL
      GROUP BY s.item_class_id, s.id, s.name
    `).all(reg);

    const mapped = classRows.map((r) => ({
      id: r.id,
      name: r.name ? r.name : `Class ${r.id}`,
      count: r.n,
      // Selection flags: NOTHING is selected on the home route (null must not coerce
      // through Number(null) === 0, which marked the id-0 "Miscellaneous" subclass as
      // selected on every page and force-expanded its branch at every load).
      selected: selectedId !== null && selectedId !== undefined && Number(selectedId) === r.id,
      subclasses: subRows
        .filter((s) => s.classId === r.id)
        .map((s) => ({
          id: s.id,
          name: s.name ? s.name : `Subclass ${s.id}`,
          count: s.n,
          selected: selectedSubclassId !== null && selectedSubclassId !== undefined && Number(selectedSubclassId) === s.id
        })).sort((a, b) => a.name.localeCompare(b.name))
    })).filter((c) => (c.count > 0) || (c.subclasses.length > 0));
    mapped.sort((a, b) => {
      const ai = CLASSIC_ORDER.indexOf(String(a.name).toLowerCase());
      const bi = CLASSIC_ORDER.indexOf(String(b.name).toLowerCase());
      if (ai !== -1 && bi !== -1) return ai - bi;
      if (ai !== -1) return -1;
      if (bi !== -1) return 1;
      return a.name.localeCompare(b.name);
    });
    return mapped;
  }

  // ---- Browse (home and category tables) ----

  // Browse: the LATEST values per item inside the scope, the windowed change
  // column (changeWindowHours, oldest fallback flagged by the shared computation), the
  // synced names (Unknown (id N) fallback), pseudo entities excluded, SQL-sorted on a
  // whitelisted key and bounded by BROWSE_LIMIT.
  function getBrowseItems(classId, sortKey, subclassId, scope) {
    const reg = region();
    const activeScope = scope && scope.ok !== false ? scope : resolveScope(null).scope;
    const sort = SORTS[sortKey] ? sortKey : 'change';
    if (!activeScope.houseIds || activeScope.houseIds.length === 0) {
      return { sort, sortLabel: SORTS[sort].label, limit: BROWSE_LIMIT, items: [], scope: activeScope };
    }

    const cutoff = Math.floor(Date.now() / 1000) - changeWindowSeconds();
    const cutoff7 = Math.floor(Date.now() / 1000) - SEVEN_DAY_SECONDS;
    const activeRegions = Array.isArray(activeScope.regions) && activeScope.regions.length > 0
      ? activeScope.regions
      : regionsForScope(activeScope);
    const withSub = subclassId !== null && subclassId !== undefined;
    const classFilter = classId === null
      ? ''
      : ` AND r.item_id IN (SELECT it.id FROM items it WHERE it.region = ? AND it.item_class_id = ?${withSub ? ' AND it.item_subclass_id = ?' : ''})`;
    const classParams = classId === null
      ? []
      : (withSub ? [reg, Number(classId), Number(subclassId)] : [reg, Number(classId)]);

    const query = `
      ${scopedChangeSql(activeScope.houseIds, activeRegions, null, 'both')}
      , latest AS (
        SELECT item_id,
               MAX(CASE WHEN t = max_t THEN normal END) AS last_normal,
               MAX(CASE WHEN t = max_t THEN min_c END) AS last_min,
               MAX(CASE WHEN t = max_t THEN max_c END) AS last_max,
               MAX(CASE WHEN t = max_t THEN qty END) AS total_quantity,
               MAX(CASE WHEN t = max_t THEN ac END) AS auction_count,
               MAX(max_t) AS fetched_at_utc,
               MAX(CASE WHEN cut_t IS NOT NULL AND t = cut_t THEN normal
                        WHEN cut_t IS NULL AND t = min_t THEN normal END) AS prev_normal,
               MAX(CASE WHEN cut7_t IS NOT NULL AND t = cut7_t THEN normal
                        WHEN cut7_t IS NULL AND t = min_t THEN normal END) AS prev7_normal
        FROM marked
        GROUP BY item_id
      ),
      r AS (
        SELECT item_id, fetched_at_utc,
               last_min AS min_copper,
               last_normal AS normal_copper,
               last_max AS max_copper,
               total_quantity,
               auction_count,
               CASE WHEN prev_normal IS NOT NULL AND prev_normal > 0
                         AND last_normal IS NOT NULL AND last_normal > 0
                    THEN (last_normal - prev_normal) * 100.0 / prev_normal
                    ELSE NULL END AS change_pct,
               CASE WHEN prev7_normal IS NOT NULL AND prev7_normal > 0
                         AND last_normal IS NOT NULL AND last_normal > 0
                    THEN (last_normal - prev7_normal) * 100.0 / prev7_normal
                    ELSE NULL END AS change7_pct
        FROM latest
      )
      SELECT r.item_id, r.fetched_at_utc, r.min_copper, r.normal_copper, r.max_copper,
             r.total_quantity, r.auction_count, r.change_pct, r.change7_pct,
             COALESCE(i.name, 'Unknown (id ' || r.item_id || ')') AS display_name,
             CASE WHEN i.name IS NULL THEN 1 ELSE 0 END AS is_unnamed,
             i.quality
      FROM r
      LEFT JOIN items i ON i.region = ? AND i.id = r.item_id
      LEFT JOIN item_kinds k ON k.region = ? AND k.item_id = r.item_id AND k.kind = 'pet-cage'
      WHERE k.item_id IS NULL${classFilter}
      ORDER BY ${SORTS[sort].sql}
      LIMIT ${BROWSE_LIMIT}
    `;
    const values = [...activeScope.houseIds, ...activeRegions, cutoff, cutoff7, reg, reg, ...classParams];
    // Parameter order follows the SQL text exactly: house ids, regions, the two cutoffs
    // (window then 7 days), the two name-join regions (they sit in the FROM, ahead of
    // WHERE), then the class filter params last.
    const items = db.prepare(query).all(...values).map((r) => {
      const change = changeText(r.change_pct === null || r.change_pct === undefined ? null : Number(r.change_pct));
      const change7 = changeText(r.change7_pct === null || r.change7_pct === undefined ? null : Number(r.change7_pct));
      return {
        id: r.item_id,
        slug: slugify(r.display_name),
        name: r.display_name,
        isUnnamed: r.is_unnamed === 1,
        qualityClass: qualityClassFor(r.quality),
        minText: copperToText(r.min_copper, true),
        normalText: copperToText(r.normal_copper, true),
        maxText: copperToText(r.max_copper, true),
        change,
        change7,
        quantityText: quantityToText(r.total_quantity),
        auctionCountText: quantityToText(r.auction_count),
        asOfText: utcText(r.fetched_at_utc)
      };
    });
    return { sort, sortLabel: SORTS[sort].label, limit: BROWSE_LIMIT, items, scope: activeScope };
  }

  function hasAnySnapshot() {
    return db.prepare('SELECT COUNT(*) AS n FROM auction_snapshots').get().n > 0;
  }

  function hasScopeData(scope) {
    if (!scope || !Array.isArray(scope.houseIds) || scope.houseIds.length === 0) return false;
    const holders = scope.houseIds.map(() => '?').join(', ');
    return db.prepare(`SELECT COUNT(*) AS n FROM auction_snapshots WHERE house_id IN (${holders})`)
      .get(...scope.houseIds).n > 0;
  }

  function getLatestPullTime() {
    const row = db.prepare(`
      SELECT s.fetched_at_utc FROM auction_snapshots s
      JOIN houses h ON h.house_id = s.house_id AND h.region = ?
      ORDER BY s.fetched_at_utc DESC LIMIT 1
    `).get(region());
    return row ? row.fetched_at_utc : null;
  }

  // ---- Item reads ----

  function findItem(id) {
    const reg = region();
    // Preferred match is the configured region; fallback to any region row ever synced.
    return db.prepare('SELECT * FROM items WHERE id = ? ORDER BY (region = ?) DESC, fetched_at DESC LIMIT 1').get(Number(id), reg);
  }

  function getItemContext(item) {
    const cls = item.item_class_id !== null && item.item_class_id !== undefined
      ? db.prepare('SELECT name FROM item_classes WHERE region = ? AND id = ?').get(item.region, item.item_class_id)
      : null;
    const sub = item.item_subclass_id !== null && item.item_subclass_id !== undefined
      ? db.prepare('SELECT name FROM item_subclasses WHERE region = ? AND item_class_id = ? AND id = ?').get(item.region, item.item_class_id, item.item_subclass_id)
      : null;
    return {
      className: cls && cls.name ? cls.name : null,
      classId: item.item_class_id,
      subName: sub && sub.name ? sub.name : null,
      subId: sub ? item.item_subclass_id : null
    };
  }

  // All snapshot rows of the item, optionally of one explicit house and explicit
  // regions. No region filter means every stored row (existence checks and legacy
  // reads). The region filter is what keeps the shared house id band apart (an eu
  // house 111 row is not a us house 111 row). The qty alias feeds the candle law's
  // volume field (per-bucket quantity sums).
  function getSnapshotRows(itemId, houseId, regions) {
    const houseParam = houseId === null || houseId === undefined ? null : Number(houseId);
    const regionFilter = Array.isArray(regions) && regions.length > 0
      ? ` AND s.region IN (${regions.map(() => '?').join(', ')})`
      : '';
    const params = [Number(itemId), houseParam, houseParam];
    if (Array.isArray(regions) && regions.length > 0) params.push(...regions);
    return db.prepare(`
      SELECT s.fetched_at_utc AS t, s.min_copper AS min, s.normal_copper AS normal,
             s.max_copper AS max, s.total_quantity AS qty, s.house_id AS house, s.region AS region
      FROM auction_snapshots s
      WHERE s.item_id = ? AND (? IS NULL OR s.house_id = ?)${regionFilter}
      ORDER BY s.fetched_at_utc ASC, s.house_id ASC
    `).all(...params);
  }

  // Series assembly for the chart terminal, scoped to ONE market (or the legacy single
  // house scope): that market's own deep history unchanged, region filtered. There is no
  // combined view (owner order 2026-12-20): with no scope argument the routes resolve the
  // default market before calling.
  function getSeries(itemId, tf, scope) {
    const activeScope = scope || resolveScope(null).scope;
    const activeRegions = Array.isArray(activeScope.regions) && activeScope.regions.length > 0
      ? activeScope.regions
      : regionsForScope(activeScope);
    const rows = (activeScope.kind === 'market' || activeScope.kind === 'house') && activeScope.houseIds.length > 0
      ? getSnapshotRows(itemId, activeScope.houseIds[0], activeRegions)
      : [];
    const latest = rows.length > 0 ? rows[rows.length - 1] : null;
    const houseIdForLegacy = (activeScope.kind === 'market' || activeScope.kind === 'house') && activeScope.houseIds.length > 0
      ? Number(activeScope.houseIds[0])
      : null;
    const mappedScope = houseIdForLegacy !== null
      ? { ...activeScope, houseId: houseIdForLegacy }
      : activeScope;
    return {
      candles: buildTerminalCandles(rows, tf),
      latest,
      previousNormal: rows.length > 1 ? rows[rows.length - 2].normal : null,
      rowTotal: rows.length,
      scope: mappedScope
    };
  }

  // The newest price row within a scope (depth split price, latest value reads): single
  // market or house rows come from that house in its own region. Answers null when the
  // scope holds nothing for the item.
  function getScopedLatest(itemId, scope) {
    const activeScope = scope || resolveScope(null).scope;
    const activeRegions = Array.isArray(activeScope.regions) && activeScope.regions.length > 0
      ? activeScope.regions
      : regionsForScope(activeScope);
    if (!((activeScope.kind === 'market' || activeScope.kind === 'house') && activeScope.houseIds.length > 0)) return null;
    const rows = getSnapshotRows(itemId, activeScope.houseIds[0], activeRegions);
    const last = rows.length > 0 ? rows[rows.length - 1] : null;
    return last ? { t: last.t, min: last.min, normal: last.normal, max: last.max, houseId: last.house, region: last.region } : null;
  }

  // Depth view data (package C2): the LATEST snapshotted distribution for the item plus
  // the split price (the newest normal). One market at a time (owner order 2026-12-20):
  // the distribution rows carry their own region (migration 005) so the scope reaches
  // exactly its own region's rows (the shared house id band makes region keying
  // mandatory). Older items without a captured distribution return null: the client
  // shows the honest empty state.
  function parseDistributionRow(row) {
    if (!row) return null;
    let buckets = [];
    try {
      buckets = JSON.parse(row.buckets_json).buckets || [];
    } catch (err) {
      buckets = [];
    }
    return {
      fetchedAtSec: Number(row.fetched_at_utc),
      bucketCount: Number(row.bucket_count),
      low: Number(row.range_low_copper),
      high: Number(row.range_high_copper),
      houseId: Number(row.house_id),
      region: row.region || null,
      sourceLabel: sourceLabelForHouse(row.house_id),
      buckets
    };
  }

  function getLatestDistribution(itemId, scope) {
    const activeScope = scope || resolveScope(null).scope;
    const activeRegions = Array.isArray(activeScope.regions) && activeScope.regions.length > 0
      ? activeScope.regions
      : regionsForScope(activeScope);
    if ((activeScope.kind === 'market' || activeScope.kind === 'house') && activeScope.houseIds.length > 0) {
      const row = db.prepare(`
        SELECT d.fetched_at_utc, d.bucket_count, d.range_low_copper, d.range_high_copper, d.buckets_json, d.house_id, d.region
        FROM listing_distributions d
        WHERE d.item_id = ? AND d.house_id = ? AND d.region IN (${activeRegions.map(() => '?').join(', ')})
        ORDER BY d.fetched_at_utc DESC
        LIMIT 1
      `).get(Number(itemId), Number(activeScope.houseIds[0]), ...activeRegions);
      return parseDistributionRow(row);
    }
    // Legacy unscoped path over the configured region (no scope semantics).
    const reg = region();
    const row = db.prepare(`
      SELECT d.fetched_at_utc, d.bucket_count, d.range_low_copper, d.range_high_copper, d.buckets_json, d.house_id, d.region
      FROM listing_distributions d
      WHERE d.item_id = ? AND d.region IN (${activeRegions.map(() => '?').join(', ')})
      ORDER BY d.fetched_at_utc DESC
      LIMIT 1
    `).get(Number(itemId), ...activeRegions);
    return parseDistributionRow(row);
  }

  // Latest values panel for the item page (most recent snapshot row of the configured
  // region: the hero block keeps its phase 2 legacy single-region read until the item
  // page scope wiring lands).
  function latestValues(itemId) {
    const reg = region();
    const row = db.prepare(`
      SELECT s.fetched_at_utc, s.min_copper, s.normal_copper, s.max_copper, s.total_quantity, s.auction_count, s.house_id
      FROM auction_snapshots s
      JOIN houses h ON h.house_id = s.house_id AND h.region = ?
      WHERE s.item_id = ?
      ORDER BY s.fetched_at_utc DESC, s.house_id DESC
      LIMIT 1
    `).get(reg, Number(itemId));
    if (!row) return null;
    return {
      minText: copperToText(row.min_copper),
      normalText: copperToText(row.normal_copper),
      maxText: copperToText(row.max_copper),
      minPrice: row.min_copper,
      normalPrice: row.normal_copper,
      maxPrice: row.max_copper,
      quantityText: quantityToText(row.total_quantity),
      auctionCountText: quantityToText(row.auction_count),
      asOfText: utcText(row.fetched_at_utc),
      t: row.fetched_at_utc,
      houseId: row.house_id,
      sourceLabel: sourceLabelForHouse(row.house_id)
    };
  }

  // Pseudo entity kind for one id (caged pets): { isPseudo, kind, detail }.
  function getPseudoKind(itemId) {
    const reg = region();
    const row = db.prepare('SELECT kind, detail FROM item_kinds WHERE region = ? AND item_id = ?').get(reg, Number(itemId));
    if (!row) return { isPseudo: false, kind: null, detail: null };
    return { isPseudo: row.kind === 'pet-cage', kind: row.kind, detail: row.detail };
  }

  // ---- Names for movers and watchlist ----

  function namesForItems(ids) {
    const out = new Map();
    for (let i = 0; i < ids.length; i += WATCHLIST_CHUNK) {
      const chunk = ids.slice(i, i + WATCHLIST_CHUNK);
      const rows = db.prepare(`
        SELECT id, name, region, quality FROM items
        WHERE id IN (${chunk.map(() => '?').join(', ')})
        ORDER BY (region = ?) DESC, fetched_at DESC
      `).all(...chunk, region());
      for (const row of rows) {
        if (!out.has(row.id)) out.set(row.id, { name: row.name, quality: row.quality });
      }
    }
    return out;
  }

  function displayNameFor(namesMap, id) {
    const found = namesMap.get(id);
    return found && found.name ? `${found.name}` : `Unknown (id ${id})`;
  }

  // ---- Movers (top gainers and losers over the change window, scoped) ----

  function getMovers(scope, perSide, windowSeconds) {
    const activeScope = scope && scope.ok !== false ? scope : resolveScope(null).scope;
    const side = Math.max(1, Math.min(Number(perSide) || 6, MOVERS_CAP));
    const win = Number(windowSeconds) > 0 ? Number(windowSeconds) : changeWindowSeconds();
    const cutoff = Math.floor(Date.now() / 1000) - win;
    const rows = scopedChangeRows(activeScope.houseIds, cutoff, null, regionsForScope(activeScope));
    const withChange = rows.filter((r) => r.changePct !== null && r.normal !== null && r.normal > 0);
    const ids = withChange.map((r) => r.itemId);
    const names = namesForItems(ids);

    const decorate = (r) => ({
      id: r.itemId,
      name: displayNameFor(names, r.itemId),
      isUnnamed: !names.has(r.itemId) || !names.get(r.itemId).name,
      slug: slugify(displayNameFor(names, r.itemId)),
      change: changeText(r.changePct),
      changePct: r.changePct,
      normalText: copperToText(r.normal, true),
      minText: copperToText(r.min, true),
      quantityText: quantityToText(r.qty),
      asOfText: utcText(r.t),
      usedOldest: r.usedOldest
    });

    const sorted = withChange.slice().sort((a, b) => b.changePct - a.changePct);
    const gainers = sorted.slice(0, side).map(decorate);
    const losers = sorted.slice(-side).reverse().map(decorate);
    return {
      scope: activeScope,
      caption: activeScope.caption,
      windowSeconds: win,
      perSide: side,
      gainers,
      losers
    };
  }

  // ---- Watchlist (bounded id list: latest price, window change, 7 day change) ----

  function getWatchlistItems(rawIds, scope) {
    const activeScope = scope && scope.ok !== false ? scope : resolveScope(null).scope;
    const clean = Array.from(new Set((Array.isArray(rawIds) ? rawIds : [])
      .map((v) => Number.parseInt(v, 10))
      .filter((v) => Number.isInteger(v) && v > 0)))
      .slice(0, WATCHLIST_MAX_IDS);
    if (clean.length === 0 || !Array.isArray(activeScope.houseIds) || activeScope.houseIds.length === 0) {
      return { scope: activeScope, caption: activeScope.caption, items: [] };
    }

    const now = Math.floor(Date.now() / 1000);
    const windowCutoff = now - changeWindowSeconds();
    const sevenCutoff = now - SEVEN_DAY_SECONDS;

    const windowByItem = new Map();
    const sevenByItem = new Map();
    const latestByItem = new Map();
    const scopeRegions = regionsForScope(activeScope);
    for (let i = 0; i < clean.length; i += WATCHLIST_CHUNK) {
      const chunk = clean.slice(i, i + WATCHLIST_CHUNK);
      for (const r of scopedChangeRows(activeScope.houseIds, windowCutoff, chunk, scopeRegions)) windowByItem.set(r.itemId, r);
      for (const r of scopedChangeRows(activeScope.houseIds, sevenCutoff, chunk, scopeRegions)) sevenByItem.set(r.itemId, r);
    }
    const names = namesForItems(clean);

    const items = clean.map((id) => {
      const winRow = windowByItem.get(id) || null;
      const sevenRow = sevenByItem.get(id) || null;
      const name = displayNameFor(names, id);
      return {
        id,
        name,
        isUnnamed: !names.has(id) || !names.get(id).name,
        slug: slugify(name),
        latestText: copperToText(winRow ? winRow.normal : null, true),
        normalText: copperToText(winRow ? winRow.normal : null, true),
        minText: copperToText(winRow ? winRow.min : null, true),
        maxText: copperToText(winRow ? winRow.max : null, true),
        quantityText: quantityToText(winRow ? winRow.qty : null),
        asOfText: winRow ? utcText(winRow.t) : '-',
        change: changeText(winRow ? winRow.changePct : null),
        change7d: changeText(sevenRow ? sevenRow.changePct : null),
        inScope: Boolean(winRow)
      };
    });
    return { scope: activeScope, caption: activeScope.caption, items };
  }

  // ---- Source facts, insights, pull logs ----

  // Per-house facts across every known region (the raw shape; the plan merge happens in
  // the routes so the poller's schedule memory and the store's data facts meet there).
  // Facts keys are "region|house_id" pairs: Forever shares one house id band across
  // regions (the eu proof), so the region belongs in the key. Snapshot/pull aggregates
  // stay house-id wide (shared ids show the combined file totals).
  function getHouseFacts() {
    const rows = db.prepare(`
      SELECT h.house_id AS house_id, h.region AS house_region,
             (SELECT COUNT(*) FROM auction_snapshots s WHERE s.house_id = h.house_id) AS snapshot_rows,
             (SELECT MIN(s.fetched_at_utc) FROM auction_snapshots s WHERE s.house_id = h.house_id) AS first_snapshot_at,
             (SELECT MAX(s.fetched_at_utc) FROM auction_snapshots s WHERE s.house_id = h.house_id) AS last_snapshot_at,
             (SELECT MAX(started_at) FROM pull_log p WHERE p.house_id = h.house_id AND p.pull_kind = 'house' AND p.region = h.region) AS last_pull_at,
             (SELECT p.http_status FROM pull_log p WHERE p.house_id = h.house_id AND p.pull_kind = 'house' AND p.region = h.region ORDER BY p.id DESC LIMIT 1) AS last_status,
             (SELECT COALESCE(p.entries, 0) FROM pull_log p WHERE p.house_id = h.house_id AND p.pull_kind = 'house' AND p.region = h.region ORDER BY p.id DESC LIMIT 1) AS last_entries,
             (SELECT COALESCE(p.bytes, 0) FROM pull_log p WHERE p.house_id = h.house_id AND p.pull_kind = 'house' AND p.region = h.region ORDER BY p.id DESC LIMIT 1) AS last_bytes
      FROM houses h
      ORDER BY h.region, h.house_id
    `).all();
    const facts = new Map();
    for (const r of rows) {
      const src = sourceForHouse(r.house_id);
      facts.set(`${r.house_region}|${r.house_id}`, {
        houseId: Number(r.house_id),
        region: r.house_region,
        ruleset: src ? src.ruleset : null,
        faction: src ? src.faction : null,
        snapshotRows: Number(r.snapshot_rows || 0),
        firstSnapshotAtSec: r.first_snapshot_at === null ? null : Number(r.first_snapshot_at),
        lastSnapshotAtSec: r.last_snapshot_at === null ? null : Number(r.last_snapshot_at),
        lastPullAtSec: r.last_pull_at === null ? null : Number(r.last_pull_at),
        lastHttpStatus: r.last_status === null ? null : Number(r.last_status),
        lastEntries: Number(r.last_entries || 0),
        lastBytes: Number(r.last_bytes || 0)
      });
    }
    return facts;
  }

  // Enabled market facts in one call (the page selector and collecting states read this):
  // coords label, mapped house id, snapshot row count, first snapshot time, last pull
  // time, and the history start (the market's first successful pull: the collecting-since
  // anchor for a zero-row source).
  function getEnabledSourceFacts(scheduleForMarketKey) {
    const s = settingsStore.get();
    const keys = Array.isArray(s.markets) ? s.markets : [];
    const map = s.marketHouseMap || {};
    const houseRowCounts = db.prepare(`
      SELECT house_id, region, COUNT(*) AS n FROM auction_snapshots GROUP BY house_id, region
    `).all();
    const rowCountByPair = new Map(houseRowCounts.map((r) => [`${r.region}|${r.house_id}`, Number(r.n)]));
    const firstByPair = new Map(db.prepare(`
      SELECT house_id, region, MIN(fetched_at_utc) AS first_at FROM auction_snapshots GROUP BY house_id, region
    `).all().map((r) => [`${r.region}|${r.house_id}`, Number(r.first_at)]));
    const lastPullByPair = new Map(db.prepare(`
      SELECT house_id, region, MAX(started_at) AS last_at FROM pull_log WHERE pull_kind = 'house' GROUP BY house_id, region
    `).all().map((r) => [`${r.region}|${r.house_id}`, Number(r.last_at)]));
    const firstPullByPair = new Map(db.prepare(`
      SELECT house_id, region, MIN(started_at) AS first_at FROM pull_log
      WHERE pull_kind = 'house' AND http_status = 200 GROUP BY house_id, region
    `).all().map((r) => [`${r.region}|${r.house_id}`, Number(r.first_at)]));
    return keys.map((key) => {
      const parsed = parseMarketKey(key);
      const houseId = parsed && Number.isInteger(map[key]) ? map[key] : null;
      const factKey = parsed && houseId !== null ? `${parsed.region}|${houseId}` : null;
      return {
        key,
        label: marketLabel(key),
        coordsText: marketLabel(key),
        region: parsed ? parsed.region : null,
        rulesetId: parsed ? parsed.rulesetId : null,
        rulesetLabel: parsed ? rulesetLabel(parsed.rulesetId) : null,
        faction: parsed ? parsed.faction : null,
        factionLabel: parsed ? FACTION_LABELS[parsed.faction] : null,
        houseId,
        resolved: houseId !== null,
        snapshotRows: factKey !== null ? (rowCountByPair.get(factKey) || 0) : 0,
        firstSnapshotAtSec: factKey !== null ? (firstByPair.get(factKey) || null) : null,
        lastPullAtSec: factKey !== null ? (lastPullByPair.get(factKey) || null) : null,
        historyStartAtSec: factKey !== null ? (firstPullByPair.get(factKey) || null) : null,
        nextScheduledAtSec: scheduleForMarketKey ? scheduleForMarketKey(key) : null
      };
    });
  }

  // Data counts for one market (the purge confirmation preview reads these): snapshot
  // rows and depth distribution rows for that market's (house id, region) pair.
  function getMarketDataCounts(rawKey) {
    const parsed = parseMarketKey(rawKey);
    if (!parsed) return { ok: false, reason: 'not a valid market key' };
    const map = settingsStore.get().marketHouseMap || {};
    const houseId = Number.isInteger(map[parsed.key]) ? map[parsed.key] : null;
    if (houseId === null) return { ok: false, market: parsed.key, label: marketLabel(parsed.key), reason: 'not mapped yet' };
    const snapshots = db.prepare(
      'SELECT COUNT(*) AS n FROM auction_snapshots WHERE house_id = ? AND region = ?'
    ).get(houseId, parsed.region).n;
    const distributions = db.prepare(
      'SELECT COUNT(*) AS n FROM listing_distributions WHERE house_id = ? AND region = ?'
    ).get(houseId, parsed.region).n;
    return {
      ok: true,
      market: parsed.key,
      label: marketLabel(parsed.key),
      houseId,
      snapshots,
      distributions
    };
  }

  // Sweep preview counts for one retention cutoff (the purge-now confirmation reads
  // these): the same age windows the sweep actually deletes by.
  function getSweepPreviewCounts(cutoffSec) {
    return {
      snapshots: db.prepare('SELECT COUNT(*) AS n FROM auction_snapshots WHERE fetched_at_utc < ?').get(cutoffSec).n,
      distributions: db.prepare('SELECT COUNT(*) AS n FROM listing_distributions WHERE fetched_at_utc < ?').get(cutoffSec).n,
      pullLog: db.prepare('SELECT COUNT(*) AS n FROM pull_log WHERE started_at < ?').get(cutoffSec).n
    };
  }

  // B1 insight tile data: ages, retention preview, and the db file size. The retention
  // preview reads the SAME retention setting the sweep applies, so settings and status
  // never disagree.
  function getInsights(dbFilePath) {
    const row = db.prepare('SELECT MIN(fetched_at_utc) AS oldest, MAX(fetched_at_utc) AS newest, COUNT(*) AS total FROM auction_snapshots').get();
    let dbSizeBytes = 0;
    try {
      dbSizeBytes = fs.statSync(dbFilePath).size;
    } catch (err) {
      dbSizeBytes = 0;
    }
    const purgeHorizonSec = Math.floor(Date.now() / 1000) - 7 * 86400;
    const purgePreview = db.prepare('SELECT COUNT(*) AS n FROM auction_snapshots WHERE fetched_at_utc < ?').get(purgeHorizonSec).n;
    const retention = settingsStore.get().retentionDays;
    let retentionCutoffSec = null;
    let retentionPreviewRows = null;
    if (retention !== 'never') {
      retentionCutoffSec = Math.floor(Date.now() / 1000) - Number(retention) * 86400;
      retentionPreviewRows = db.prepare('SELECT COUNT(*) AS n FROM auction_snapshots WHERE fetched_at_utc < ?').get(retentionCutoffSec).n;
    }
    return {
      oldestAtSec: row.oldest,
      newestAtSec: row.newest,
      totalSnapshots: row.total,
      dbSizeBytes,
      purgePreview7d: purgePreview,
      retentionDays: retention,
      retentionCutoffSec,
      retentionPreviewRows
    };
  }

  function getPullLogs(limit) {
    return db.prepare('SELECT * FROM pull_log ORDER BY id DESC LIMIT ?').all(limit || 10);
  }

  function getScopedCounts() {
    const reg = region();
    const itemsN = db.prepare('SELECT COUNT(*) AS n FROM items WHERE region = ?').get(reg).n;
    const housesN = db.prepare('SELECT COUNT(*) AS n FROM houses WHERE region = ?').get(reg).n;
    const snapsN = db.prepare('SELECT COUNT(*) AS n FROM auction_snapshots').get().n;
    const pullsN = db.prepare('SELECT COUNT(*) AS n FROM pull_log').get().n;
    const classesN = db.prepare('SELECT COUNT(*) AS n FROM item_classes WHERE region = ?').get(reg).n;
    return { items: itemsN, houses: housesN, snapshots: snapsN, pulls: pullsN, classes: classesN };
  }

  // A4 coverage chain: every step between a discovery and what the pages can render,
  // printed as one object so the gap between adjacent steps locates any break.
  function getCoverageSummary() {
    const reg = region();
    const discovered = db.prepare('SELECT COUNT(*) AS n FROM houses WHERE region = ?').get(reg).n;
    const pulledAgg = db.prepare(`
      SELECT COUNT(DISTINCT house_id) AS houses,
             COUNT(*) AS pull_rows,
             COALESCE(SUM(entries), 0) AS entries,
             MAX(started_at) AS last_pull_at,
             MIN(started_at) AS first_pull_at
      FROM pull_log
      WHERE pull_kind = 'house' AND region = ? AND http_status = 200
    `).get(reg);
    const stored = db.prepare('SELECT COUNT(*) AS n FROM auction_snapshots').get().n;
    const distinctItems = db.prepare('SELECT COUNT(DISTINCT item_id) AS n FROM auction_snapshots').get().n;
    const itemsRows = db.prepare('SELECT COUNT(*) AS n FROM items WHERE region = ?').get(reg).n;
    const named = db.prepare('SELECT COUNT(*) AS n FROM items WHERE region = ? AND name IS NOT NULL').get(reg).n;
    const missing = db.prepare('SELECT COUNT(*) AS n FROM item_missing WHERE region = ?').get(reg).n;
    const pseudo = db.prepare("SELECT COUNT(*) AS n FROM item_kinds WHERE region = ? AND kind = 'pet-cage'").get(reg).n;
    return {
      housesDiscovered: discovered,
      housesPulled: pulledAgg.houses,
      pullRows: pulledAgg.pull_rows,
      entriesLogged: pulledAgg.entries,
      firstPullAt: pulledAgg.first_pull_at,
      lastPullAt: pulledAgg.last_pull_at,
      snapshotRows: stored,
      distinctStoredItems: distinctItems,
      itemRows: itemsRows,
      namedItems: named,
      unnamedItems: itemsRows - named,
      negativelyCached: missing,
      pseudoEntities: pseudo
    };
  }

  return {
    getCategories,
    getBrowseItems,
    hasAnySnapshot,
    hasScopeData,
    getLatestPullTime,
    findItem,
    getItemContext,
    getSnapshotRows,
    getSeries,
    getScopedLatest,
    getLatestDistribution,
    latestValues,
    getPseudoKind,
    getPullLogs,
    getScopedCounts,
    getCoverageSummary,
    getHouseFacts,
    getEnabledSourceFacts,
    getMarketDataCounts,
    getSweepPreviewCounts,
    getMovers,
    getWatchlistItems,
    resolveScope,
    changeWindowSeconds,
    getInsights
  };
}
module.exports = { createStore, SORTS, BROWSE_LIMIT, WATCHLIST_MAX_IDS };
