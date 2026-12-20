'use strict';

// Data layer: all SQLite queries for pages and the JSON series endpoint live here.
// Routes stay thin, templates stay presentation-only; the classic AH category order is
// applied by NAME matching here (never by hardcoded class ids: only synced class data
// decides what exists and what it is called).

const { buildTerminalCandles } = require('./candles');
const { copperToText, quantityToText, utcText, changeText, slugify } = require('./format');
const { sourceForHouse, sourceLabelForHouse } = require('./sources');
const fs = require('node:fs');

// The classic auction house category order, matched case-insensitively by class name.
// Classes whose names do not match any entry are appended after, alphabetically.
const CLASSIC_ORDER = [
  'weapons', 'armor', 'container', 'consumable', 'trade goods', 'projectile',
  'quiver', 'recipe', 'reagent', 'miscellaneous', 'keys', 'quest'
];

// Home table sort keys, whitelisted; the ORDER BY fragment is chosen from this map only.
// display_name carries the Unknown (id N) fallback so unnamed rows sort honestly.
const SORTS = {
  change: { sql: 'change_pct DESC, display_name COLLATE NOCASE ASC', label: 'trend change (largest first)' },
  name: { sql: 'display_name COLLATE NOCASE ASC', label: 'name (a to z)' },
  min: { sql: 'min_copper ASC NULLS LAST, display_name COLLATE NOCASE ASC', label: 'min price (low first)' },
  normal: { sql: 'normal_copper ASC NULLS LAST, display_name COLLATE NOCASE ASC', label: 'normal price (low first)' }
};

const BROWSE_LIMIT = 500;   // explicit bound: the table shows the first 500 rows by the chosen sort

function createStore({ db, settingsStore }) {
  function region() {
    return settingsStore.get().region;
  }

  function qualityClassFor(quality) {
    if (!quality) return 'q-unknown';
    return `q-${quality.toLowerCase().replace(/[^a-z]/g, '')}`;
  }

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
      selected: Number(selectedId) === r.id,
      subclasses: subRows
        .filter((s) => s.classId === r.id)
        .map((s) => ({
          id: s.id,
          name: s.name ? s.name : `Subclass ${s.id}`,
          count: s.n,
          selected: Number(selectedSubclassId) === s.id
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

  // Home browse: EVERY discovered snapshot item speaks (the three-coordinate law keeps
  // sources mapped at read time; names fill in through the catch-up queue and render as
  // Unknown (id N) until they land). Per item its LATEST snapshot row (any house in the
  // region, mapped to its source coordinates), plus the normal value of that item's
  // previous snapshot row for the change column (reading documented in docs/running.md).
  // Sorted in SQL by a whitelisted key and bounded by BROWSE_LIMIT. Strictly positional
  // parameters for engine portability. Caged pet pseudo entities are excluded (they are
  // not catalog items; see the pseudo entity rule in the poller).
  function browseQuery(reg, classId, orderBySql, subclassId) {
    const withSub = (subclassId !== null && subclassId !== undefined);
    const head = classId === null
      ? 'WITH r AS ('
      : `WITH it AS (SELECT id FROM items i WHERE i.region = ? AND i.item_class_id = ?${withSub ? ' AND i.item_subclass_id = ?' : ''}),
        r AS (`;
    const itJoin = classId === null ? '' : 'JOIN it ON it.id = s.item_id';
    const query = `
      ${head}
        SELECT s.item_id, s.house_id, s.fetched_at_utc, s.min_copper, s.normal_copper,
               s.max_copper, s.total_quantity, s.auction_count,
               ROW_NUMBER() OVER (PARTITION BY s.item_id ORDER BY s.fetched_at_utc DESC, s.house_id DESC) AS rn,
               LAG(s.normal_copper) OVER (PARTITION BY s.item_id ORDER BY s.fetched_at_utc ASC, s.house_id ASC) AS prev_normal
        FROM auction_snapshots s
        JOIN houses h ON h.house_id = s.house_id AND h.region = ?
        ${itJoin}
      )
      SELECT r.item_id, r.house_id, r.fetched_at_utc, r.min_copper, r.normal_copper, r.max_copper,
             r.total_quantity, r.auction_count, r.prev_normal,
             CASE WHEN r.prev_normal IS NOT NULL AND r.prev_normal > 0
                       AND r.normal_copper IS NOT NULL AND r.normal_copper > 0
                  THEN (r.normal_copper - r.prev_normal) * 100.0 / r.prev_normal
                  ELSE NULL END AS change_pct,
             COALESCE(i.name, 'Unknown (id ' || r.item_id || ')') AS display_name,
             CASE WHEN i.name IS NULL THEN 1 ELSE 0 END AS is_unnamed,
             i.quality
      FROM r
      LEFT JOIN items i ON i.region = ? AND i.id = r.item_id
      LEFT JOIN item_kinds k ON k.region = ? AND k.item_id = r.item_id AND k.kind = 'pet-cage'
      WHERE r.rn = 1 AND k.item_id IS NULL
      ORDER BY ${orderBySql}
      LIMIT ${BROWSE_LIMIT}
    `;
    // Parameter order: (category: items region, class?, subclass?) then (houses region)
    // then (items region for the name join) then (item_kinds region). The All case drops
    // the category CTE, so browse covers every snapshot item the region ever stored.
    if (classId === null) return { query, values: [reg, reg, reg] };
    if (!withSub) return { query, values: [reg, Number(classId), reg, reg, reg] };
    return { query, values: [reg, Number(classId), Number(subclassId), reg, reg, reg] };
  }

  function getBrowseItems(classId, sortKey, subclassId) {
    const reg = region();
    const sort = SORTS[sortKey] ? sortKey : 'change';
    const { query, values } = browseQuery(reg, classId === null ? null : Number(classId), SORTS[sort].sql, subclassId === null || subclassId === undefined ? null : Number(subclassId));
    const items = db.prepare(query).all(...values).map((r) => {
      const change = changeText(r.change_pct === null || r.change_pct === undefined ? null : Number(r.change_pct));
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
        quantityText: quantityToText(r.total_quantity),
        auctionCountText: quantityToText(r.auction_count),
        asOfText: utcText(r.fetched_at_utc)
      };
    });
    return { sort, sortLabel: SORTS[sort].label, limit: BROWSE_LIMIT, items };
  }

  function hasAnySnapshot() {
    return db.prepare('SELECT COUNT(*) AS n FROM auction_snapshots').get().n > 0;
  }

  function getLatestPullTime() {
    const row = db.prepare(`
      SELECT s.fetched_at_utc FROM auction_snapshots s
      JOIN houses h ON h.house_id = s.house_id AND h.region = ?
      ORDER BY s.fetched_at_utc DESC LIMIT 1
    `).get(region());
    return row ? row.fetched_at_utc : null;
  }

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

  // All snapshot rows of the item, scoped to the configured region's houses, ascending.
  function getSnapshotRows(itemId, houseId) {
    const reg = region();
    const houseParam = houseId === null || houseId === undefined ? null : Number(houseId);
    return db.prepare(`
      SELECT s.fetched_at_utc AS t, s.min_copper AS min, s.normal_copper AS normal,
             s.max_copper AS max, s.house_id AS house
      FROM auction_snapshots s
      JOIN houses h ON h.house_id = s.house_id AND h.region = ?
      WHERE s.item_id = ? AND (? IS NULL OR s.house_id = ?)
      ORDER BY s.fetched_at_utc ASC, s.house_id ASC
    `).all(reg, Number(itemId), houseParam, houseParam);
  }

  function getSeries(itemId, tf, houseId) {
    const rows = getSnapshotRows(itemId, houseId);
    const latest = rows.length > 0 ? rows[rows.length - 1] : null;
    return {
      candles: buildTerminalCandles(rows, tf),
      latest,
      previousNormal: rows.length > 1 ? rows[rows.length - 2].normal : null,
      rowTotal: rows.length
    };
  }

  // Depth view data (package C2): the LATEST snapshotted distribution for the item plus
  // the split price (the newest normal). Older items without a captured distribution
  // return null: the client shows the honest empty state.
  function getLatestDistribution(itemId) {
    const reg = region();
    const row = db.prepare(`
      SELECT d.fetched_at_utc, d.bucket_count, d.range_low_copper, d.range_high_copper, d.buckets_json, d.house_id
      FROM listing_distributions d
      JOIN houses h ON h.house_id = d.house_id AND h.region = ?
      WHERE d.item_id = ?
      ORDER BY d.fetched_at_utc DESC
      LIMIT 1
    `).get(reg, Number(itemId));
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
      sourceLabel: sourceLabelForHouse(row.house_id),
      buckets
    };
  }

  // Latest values panel for the item page (most recent snapshot row of the region).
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

  // B1 source table: every tracked source as a three-coordinate row. House ids stay in
  // the store layer only: labels come from the mapping (region is part of the label even
  // though phase 1 tracks one region). scheduleForHouse comes from the poller.
  function getSourcesTable(scheduleForHouse) {
    const reg = region();
    const rows = db.prepare(`
      SELECT h.house_id,
             (SELECT MAX(started_at) FROM pull_log p WHERE p.house_id = h.house_id AND p.pull_kind = 'house') AS last_pull_at,
             (SELECT p.http_status FROM pull_log p WHERE p.house_id = h.house_id AND p.pull_kind = 'house' ORDER BY p.id DESC LIMIT 1) AS last_status,
             (SELECT COALESCE(p.entries, 0) FROM pull_log p WHERE p.house_id = h.house_id AND p.pull_kind = 'house' ORDER BY p.id DESC LIMIT 1) AS last_entries,
             (SELECT COALESCE(p.bytes, 0) FROM pull_log p WHERE p.house_id = h.house_id AND p.pull_kind = 'house' ORDER BY p.id DESC LIMIT 1) AS last_bytes,
             (SELECT MAX(s.fetched_at_utc) FROM auction_snapshots s WHERE s.house_id = h.house_id) AS snapshot_max_at
      FROM houses h
      WHERE h.region = ?
      ORDER BY h.house_id
    `).all(reg);

    return rows.map((r) => {
      const src = sourceForHouse(r.house_id) || { faction: null, ruleset: null };
      const label = src.faction && src.ruleset
        ? `${String(reg).toUpperCase()} | ${src.ruleset} | ${src.faction}`
        : `${String(reg).toUpperCase()} | Unmapped source`;
      return {
        label,
        region: String(reg).toUpperCase(),
        ruleset: src.ruleset,
        faction: src.faction,
        lastPullAtSec: r.last_pull_at === null ? null : Number(r.last_pull_at),
        lastHttpStatus: r.last_status === null ? null : Number(r.last_status),
        lastEntries: Number(r.last_entries || 0),
        lastBytes: Number(r.last_bytes || 0),
        snapshotMaxAtSec: r.snapshot_max_at === null ? null : Number(r.snapshot_max_at),
        nextScheduledAtSec: scheduleForHouse ? scheduleForHouse(r.house_id) : null
      };
    });
  }

  // B1 insight tile data: ages, purge preview, and the db file size.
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
    return {
      oldestAtSec: row.oldest,
      newestAtSec: row.newest,
      totalSnapshots: row.total,
      dbSizeBytes,
      purgePreview7d: purgePreview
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
    getLatestPullTime,
    findItem,
    getItemContext,
    getSnapshotRows,
    getSeries,
    getLatestDistribution,
    latestValues,
    getPseudoKind,
    getPullLogs,
    getScopedCounts,
    getCoverageSummary,
    getSourcesTable,
    getInsights
  };
}
module.exports = { createStore, SORTS, BROWSE_LIMIT };
