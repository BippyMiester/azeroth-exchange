# Azeroth Exchange: architecture plan

Collaborative planning notes for the build. These notes reflect planning as of 2026-12-20; revisit them after the first live data probes.

## Phase 1 status (2026-12-20)

The v1 core (phase 1) is implemented and runs locally on the default port 4780. Owner decisions in force: the project draws ALL data from the Blizzard Battle.net API (the TradeSkillMaster-based merge design below was descheduled by that decision and stays out of code; only the honest credit line remains in the README), the stack is a lean no-build Node.js + Express + EJS server with better-sqlite3 and the vendored TradingView Lightweight Charts, and the default region is us.

Implemented modules (file map):

- Server entry (`src/server.js`): one Express process, server-rendered EJS pages plus the JSON series endpoint, styled 404 and error views, loud port-busy failure.
- Database (`src/db.js`, `src/migrations.js`): better-sqlite3 primary with a node:sqlite fallback of identical schema; three additive migrations exist today: 001_init creating the token cache, item classes, item subclasses, items, houses, auction snapshots, and pull log tables plus the chart and browse indexes, 002_unknown_item_hardening adding the item_missing negative cache and item_kinds pseudo entity tables plus a pull log index, and 003_listing_distributions adding the listing_distributions table (one compact listing distribution per item snapshot and house) plus its index; a backup copy lands in the data directory before any migration runs against an existing database.
- Settings (`src/settings.js`): the settings.json file store (pollEnabled, pollIntervalMinutes, region, port, chartShowMaxDefault, and the per-region route-form memory); credentials resolved from the environment only, presence only.
- Price computation (`src/price.js`): the single documented function: min = lowest buyout, normal = median of per-auction buyouts (10 percent trimmed mean below 10 listings, one named constant), max = highest buyout; bid-only entries (no buyout) are skipped entirely.
- Blizzard client (`src/blizzard/client.js`): token fetch and auto-refresh with a one-retry rule on 401, one bounded Retry-After retry on 429, namespace and locale handling, the dual route-form probe with per-region memory, house index discovery, item metadata fetch with a background catch-up queue, and the static item class and subclass sync; every request passes through one fetch helper.
- Poller (`src/poller.js`): in-process scheduler (no system cron), hourly per unique house id, staggered, strictly serialized, pause and resume from settings, one pull_log row per pull, unconfigured state idles harmlessly.
- Data layer (`src/store.js`) and chart assembly (`src/candles.js`): the browse query (latest snapshot per item plus the change column), item reads, series assembly, and the documented candle mapping (bucket semantics live in one place: `src/candles.js`).
- Pages (`views/`, `public/`): home with the category sidebar and items table, item pages with the candlestick chart, settings page with inline confirmation, status page; single stylesheet, dark theme, 44px minimum touch targets, no popups anywhere.
- Docs: README quickstart and reconciled data sources, `docs/running.md` (operations), `docs/vendored-libs.md` (the vendored chart and its Apache-2.0 license).

The module list below predates the owner decisions and is kept as planning history: modules 1 and 3 (the TradeSkillMaster CSV fetcher and the merge service) are descheduled, module 2 became the poller plus Blizzard client above, and the schema sketch below was superseded by migration 001.

## Goals

- Local first: everything runs on one machine, SQLite is the only storage, no external database, auto-start on boot.
- Honest charts: min, normal, and max price snapshots rendered as candlesticks, not single line charts.
- Simple operations: one Node server, one database file, one background service.
- First target: World of Warcraft Forever. Other game editions stay possible later.

## High level modules

1. TradeSkillMaster CSV fetcher: polls the public CSV endpoints on an hourly backbone. No auth required.
2. Blizzard house fetcher: polls auction data per auction house. Uses a free OAuth client credentials app token with automatic refresh.
3. Merge service: joins Blizzard auction data with TradeSkillMaster item prices. Blizzard data is preferred; TradeSkillMaster data is the fallback.
4. Snapshot store: SQLite database keyed by auction house id, timestamp, and item id, holding the min, normal, and max series.
5. API layer: JSON endpoints for the frontend: item series, category tree, settings.
6. Chart frontend: category tree navigation, candlestick item pages, settings page.
7. Service packaging: background service for auto-start on boot.

### Snapshot store schema sketch

```sql
CREATE TABLE item_price_snapshots (
  house_id INTEGER NOT NULL,
  ts       INTEGER NOT NULL,          -- snapshot timestamp
  item_id  INTEGER NOT NULL,
  min      REAL,                      -- merged min price
  normal   REAL,                      -- merged normal price
  max      REAL,                      -- merged max price
  source   TEXT,                      -- which source won the merge for this row
  PRIMARY KEY (house_id, ts, item_id)
);
```

Column and index decisions land with the store module; the sketch fixes direction, not detail.

## Data flow

- TradeSkillMaster CSV files carry hourly item prices per region and ruleset family, served for free at public-data.tradeskillmaster.com, with no auth.
- Blizzard data carries live per auction house market state, merged on top with preference to Blizzard when both sources have values.
- The merge service emits one snapshot row per house, timestamp, and item.

### Polling plan

- TradeSkillMaster: one hourly CSV pull per region and ruleset family in the backbone.
- Blizzard: one poll per auction house per hourly refresh window, with conditional request patterns where the API supports caching.
- Budget: roughly one call per house per hour, so a full sweep of the region's houses is about 15 calls per hour, well inside the documented Battle.net limits of 36,000 requests per hour and 100 requests per second.
- Token: free OAuth client credentials app token, refreshed well before expiry; observed lifetimes run close to a full day.

## Open questions

- Rate limit self-protection: how conservative should client side throttling be relative to the documented limits?
- Ruleset versus house dedupe: identical data across rulesets was observed during research; decide where dedupe happens.
- Response shapes: pending a live token probe against the auction endpoints.
- Anything not settled above goes through an issue before it becomes code.

## Pointers

- Full source research lives outside this repository; this document only carries what the build needs.
- The README carries the project disclaimer and data source credit.
