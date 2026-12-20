'use strict';

// Migrations for the Azeroth Exchange SQLite store.
//
// Discipline (binding, never broken):
// - Migrations are ADDITIVE only: they create tables and indexes. Nothing is ever dropped,
//   rewritten, or reseeded destructively. Old migrations are never deleted or edited.
// - A backup of the database file is taken BEFORE any migration runs on an existing
//   database (see src/db.js). This list may only grow: new entries are appended.

const MIGRATIONS = [
  {
    id: '001_init',
    sql: `
CREATE TABLE IF NOT EXISTS schema_migrations (
  id TEXT PRIMARY KEY,
  applied_at INTEGER NOT NULL
);

-- OAuth app token cache for the Blizzard Battle.net API (one row only, id = 1).
-- The token is runtime state for the local data directory. It is never logged.
CREATE TABLE IF NOT EXISTS token_cache (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  region TEXT NOT NULL DEFAULT 'us',
  access_token TEXT,
  expires_at INTEGER,
  obtained_at INTEGER,
  refresh_count INTEGER NOT NULL DEFAULT 0,
  last_error TEXT
);

-- Item classes synced from the static game data namespace (static-forever-<region>):
-- the real category tree, keyed per region namespace.
CREATE TABLE IF NOT EXISTS item_classes (
  region TEXT NOT NULL,
  id INTEGER NOT NULL,
  name TEXT,
  fetched_at INTEGER NOT NULL,
  PRIMARY KEY (region, id)
);

-- Item subclasses per class, same namespace family. Names may be absent if the
-- game data omits them; the sync stores what it gets.
CREATE TABLE IF NOT EXISTS item_subclasses (
  region TEXT NOT NULL,
  item_class_id INTEGER NOT NULL,
  id INTEGER NOT NULL,
  name TEXT,
  fetched_at INTEGER NOT NULL,
  PRIMARY KEY (region, item_class_id, id)
);

-- Item metadata keyed per region namespace (the "namespace region" column).
-- lookup_state: 0 = pending lookup, 1 = synced from static item data, 2 = the static
-- item lookup returned not found (row is kept so the id is never refetched in a loop).
CREATE TABLE IF NOT EXISTS items (
  region TEXT NOT NULL,
  id INTEGER NOT NULL,
  name TEXT,
  quality TEXT,
  required_level INTEGER,
  item_class_id INTEGER,
  item_subclass_id INTEGER,
  fetched_at INTEGER NOT NULL,
  lookup_state INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (region, id)
);

CREATE INDEX IF NOT EXISTS idx_items_class ON items (region, item_class_id);

-- Discovered auction houses. Phase 1 region is us; house ids are stored per region.
-- ruleset_ids is a JSON array of the rulesets whose index listed this house (data is
-- identical across rulesets for a given house id, so pulls key on house ids only).
-- last_modified_header caches the Last-Modified value of the house dump endpoint so
-- pulls can be conditional.
CREATE TABLE IF NOT EXISTS houses (
  house_id INTEGER NOT NULL,
  region TEXT NOT NULL,
  ruleset_ids TEXT NOT NULL DEFAULT '[]',
  primary_ruleset_id INTEGER,
  last_modified_header TEXT,
  first_seen_at INTEGER NOT NULL,
  last_seen_at INTEGER,
  PRIMARY KEY (house_id, region)
);

-- One price snapshot row per item per completed house pull.
-- min_copper / normal_copper / max_copper come from the buyout values (copper, per unit)
-- of that house dump; semantics live in src/price.js (normal is a median).
CREATE TABLE IF NOT EXISTS auction_snapshots (
  house_id INTEGER NOT NULL,
  fetched_at_utc INTEGER NOT NULL,
  item_id INTEGER NOT NULL,
  min_copper INTEGER,
  normal_copper INTEGER,
  max_copper INTEGER,
  total_quantity INTEGER NOT NULL DEFAULT 0,
  auction_count INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (house_id, fetched_at_utc, item_id)
);

-- Chart read path: a single item's full time series.
CREATE INDEX IF NOT EXISTS idx_snap_item_time ON auction_snapshots (item_id, fetched_at_utc);

-- Browse read path: latest snapshot rows per item (and latest-two-per-item change reads).
CREATE INDEX IF NOT EXISTS idx_snap_house_item_time ON auction_snapshots (house_id, item_id, fetched_at_utc);

-- One row per pull attempt (house dumps, discovery, class sync, token refresh).
CREATE TABLE IF NOT EXISTS pull_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  house_id INTEGER,
  region TEXT,
  pull_kind TEXT NOT NULL DEFAULT 'house',
  started_at INTEGER NOT NULL,
  finished_at INTEGER,
  http_status INTEGER,
  bytes INTEGER,
  entries INTEGER,
  route_form TEXT,
  notes TEXT
);

CREATE INDEX IF NOT EXISTS idx_pull_log_started ON pull_log (started_at DESC);
`
  },
  {
    id: '002_unknown_item_hardening',
    sql: `
-- Negative cache for item metadata lookups that the static namespace cannot resolve
-- (404/400). One row per (region, item id) with the last check time: the item catch-up
-- queue retries these at most daily. Rows are cache state (not user data): they are
-- removed when a later lookup succeeds.
CREATE TABLE IF NOT EXISTS item_missing (
  region TEXT NOT NULL,
  item_id INTEGER NOT NULL,
  last_checked INTEGER NOT NULL,
  http_status INTEGER,
  PRIMARY KEY (region, item_id)
);

-- Pseudo entity classification (additive, from pull-time entry inspection): kind is for
-- example 'pet-cage' for caged pet pseudo ids. detail carries the species id when cheaply
-- derivable from entry modifiers, else NULL. The item endpoint is never called for rows
-- listed here.
CREATE TABLE IF NOT EXISTS item_kinds (
  region TEXT NOT NULL,
  item_id INTEGER NOT NULL,
  kind TEXT NOT NULL,
  detail INTEGER,
  detected_at INTEGER NOT NULL,
  PRIMARY KEY (region, item_id)
);

CREATE INDEX IF NOT EXISTS idx_pull_log_house ON pull_log (house_id, started_at DESC);
`
  },
  {
    id: '003_listing_distributions',
    sql: `
-- Listing depth capture (package C2, additive): at snapshot time the poller computes a
-- compact price distribution per item from that snapshot's buyout-bearing entries: about
-- 16 equal-listing-count (quantile) buckets across the item's buyout range, each bucket
-- carrying its price span (lo/hi in copper) and the summed quantity that falls inside.
-- Captured only for snapshots with enough listings to shape a distribution (a named
-- constant in the price module). One row per item per snapshot; no older data changes.
CREATE TABLE IF NOT EXISTS listing_distributions (
  house_id INTEGER NOT NULL,
  fetched_at_utc INTEGER NOT NULL,
  item_id INTEGER NOT NULL,
  bucket_count INTEGER NOT NULL,
  range_low_copper INTEGER NOT NULL,
  range_high_copper INTEGER NOT NULL,
  buckets_json TEXT NOT NULL,
  PRIMARY KEY (house_id, fetched_at_utc, item_id)
);

CREATE INDEX IF NOT EXISTS idx_dist_item_time ON listing_distributions (item_id, fetched_at_utc);
`
  },
  {
    id: '004_retention_time_index',
    sql: `
-- Retention and scope read paths (phase 2, additive): global age filters over the
-- snapshot table (retention sweep, purge preview, first snapshot per source) filter on
-- fetched_at_utc across all houses, so a leading-time index keeps those lookups on
-- indexed columns instead of a full table scan. Only an index is created; no rows change.
CREATE INDEX IF NOT EXISTS idx_snap_fetched_time ON auction_snapshots (fetched_at_utc);
`
  },
  {
    id: '005_region_keyed_rows',
    sql: `
-- Row-level region keying (phase 2, additive, exposed by the live multi-region proof):
-- Forever shares ONE house id band across regions (the 2026-12-20 eu probe listed the
-- same 15 ids as us), so (house_id, fetched_at_utc, item_id) alone cannot tell a US
-- house 111 row from an EU house 111 row. The column is added and every existing row
-- backfills from the pull_log row that stored it (house_id + started_at <= fetched_at),
-- falling back to 'us' (every phase 1 install was single region: 'us'). No rows are
-- dropped, rewritten in content, or reseeds; the pre-migration backup covers the file.
ALTER TABLE auction_snapshots ADD COLUMN region;
UPDATE auction_snapshots SET region = COALESCE(
  (SELECT p.region FROM pull_log p
   WHERE p.pull_kind = 'house' AND p.house_id = auction_snapshots.house_id
     AND p.started_at <= auction_snapshots.fetched_at_utc
   ORDER BY p.started_at DESC, p.id DESC LIMIT 1),
  'us'
);

ALTER TABLE listing_distributions ADD COLUMN region;
UPDATE listing_distributions SET region = COALESCE(
  (SELECT p.region FROM pull_log p
   WHERE p.pull_kind = 'house' AND p.house_id = listing_distributions.house_id
     AND p.started_at <= listing_distributions.fetched_at_utc
   ORDER BY p.started_at DESC, p.id DESC LIMIT 1),
  'us'
);
`
  }
];

module.exports = { MIGRATIONS };
