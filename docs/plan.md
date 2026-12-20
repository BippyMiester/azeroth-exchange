# Azeroth Exchange: architecture plan

Collaborative planning notes for the build. These notes reflect planning as of 2026-12-20; revisit them after the first live data probes.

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
