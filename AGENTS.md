# AGENTS.md

Guide for AI coding agents working in this repository: the project definition, the start commands, the verified architecture map, the binding ground rules, and the verification steps. Read it once before making changes, then keep it open while you work.

## What this project is

Azeroth Exchange is an unofficial fan project, open source under the GNU AGPL-3.0: a local-first World of Warcraft auction house candle terminal for the WoW Forever ruleset. It runs on one machine, reads auction house data only from the public Blizzard Battle.net API, and keeps all state on disk (a SQLite database plus JSON files inside a gitignored `data/` directory). No cloud account, no external database, no build step.

The golden rule: relative paths everywhere. The start scripts and the server resolve the data directory, views, and static assets relative to their own location, so always run commands from the repository root and reference sibling files by their relative path.

## Quickstart for an AI coding session

1. Get the repository: clone it, or download the ZIP and uncompress it.
2. Start the server: run `start.cmd` on Windows or `start.sh` on macOS or Linux. Both scripts create the `data/` directory when missing, install dependencies only when `node_modules/` is absent, load a gitignored `data/local.env` file when one exists, and refuse to double start (they exit quietly when this app already holds the port). Plain npm works anywhere: `npm install && npm start`.
3. Open http://localhost:4780. On the very first run the whole app is gated behind the setup wizard: it needs one free Blizzard API client id and secret pair, and that page carries step by step portal instructions plus a Test connection button. Follow the page's own instructions; nothing is paid and nothing is uploaded anywhere by this app.
4. The stored credentials, the SQLite database, settings, caches, backups, and logs all live in the gitignored `data/` directory. Never commit, echo, copy, or move the stored credentials: the app manages them itself.

Environment: Node.js 20 or newer (the `engines` floor in package.json; a current Node 24 is the working baseline). Runtime dependencies number exactly three: express, ejs, better-sqlite3. There is no separate frontend build.

## Architecture map

One Node process (src/server.js): server rendered EJS pages for browsing, a small JSON API feeding the item chart terminal, SQLite storage, and an in-process poller. Module by module:

- src/server.js: Express app assembly. The response signature header, static serving from public/, the first-run gate, security headers, and the data directory resolution live here. Default port 4780; the settings page can change it (applies after a restart).
- src/routes/pages.js: every server rendered page (route list below). Data shaping happens here and in the store; templates receive fully prepared values and hold presentation only.
- src/routes/api.js: the two JSON endpoints the chart terminal consumes (listed below).
- src/db.js and src/migrations.js: the database. better-sqlite3 primary (with a `node:sqlite` fallback of the same schema, see docs/plan.md). Migrations are additive only: 001_init, 002_unknown_item_hardening, and 003_listing_distributions exist today, and a backup copy lands in data/backups/ before any migration runs against an existing database.
- src/settings.js: the settings.json file store (pollEnabled, pollIntervalMinutes, region, port, chartShowMaxDefault) plus the per region memory of the working house index route form.
- src/credentials.js: the stored Blizzard API pair in data/credentials.json (atomic temp file plus rename writes; the secret is never displayed again after saving). Resolution order at runtime: the AZEROTH_CLIENT_ID and AZEROTH_CLIENT_SECRET environment values, then the AZEROTH_CLIENT_ID_FILE and AZEROTH_CLIENT_SECRET_FILE file values, then the stored file.
- src/blizzard/client.js: the Battle.net client. The token lifecycle: a client credentials grant against the OAuth token endpoint with HTTP Basic, roughly 24 hour token lifetimes, and proactive refresh with a 60 second margin. Every request carries the Bearer token plus the namespace (dynamic-forever-<region> for auction data, static-forever-<region> for game data) and locale. It honors 429 Retry-After with one bounded retry (never a spin) and retries at most once after a token refresh when the API answers 401. House index discovery probes both documented route forms (an /index suffix form and a trailing slash form) and remembers the working form per region in settings.
- src/poller.js: the scheduler and pull engine. In-process (no system cron): one pull per house per interval, default hourly (30 minutes, 1 hour, or 2 hours in settings), staggered, strictly serialized (never two house pulls in flight), pause and resume observed within its 30 second tick, one pull_log row per pull, caged pet pseudo entities detected and excluded from pricing, and unknown item ids queued for background name catch-up. Unconfigured state idles harmlessly and makes zero Blizzard calls.
- src/price.js: the single documented price function over one house dump. Per item and per snapshot: min is the lowest observed buyout, normal is the median of the per-auction buyouts (with a 10 percent trimmed mean fallback below 10 listings, the MIN_LISTINGS_FOR_MEDIAN constant), and max is the highest observed buyout (it includes junk listings, so it reads high on illiquid items). Entries without a buyout (bid-only listings) are skipped everywhere. The module also computes the roughly 16 quantile bucket listing distribution that powers the depth view.
- src/candles.js: the single chart assembly point, holding the candle math law. 24H yields exactly 24 one-hour candles inside the last 24 hours, gap filled so the count is always 24; 7D yields exactly 7 daily candles; 30D exactly 30 daily candles; ALL buckets daily within a 45 day span and 7 day weekly buckets beyond it, with no gap fill. The open-continuity law: each candle's open is the first snapshot's normal price in the bucket (falling back to that snapshot's min), the close is the last snapshot's normal price (same fallback), the high is the bucket's max of maxes, and the low is its min of mins; a single-snapshot bucket opens from the previous bucket's close for chart continuity, and gap buckets render flat at the previous close with zero volume. Volume is the summed listed quantity per bucket.
- src/store.js: the SQLite read paths (browse queries, item reads, series assembly). src/sources.js maps internal house ids to user facing labels (region, ruleset, faction); house ids themselves never render on any user facing surface. src/format.js formats prices and times.

### Pages (server rendered)

- Home: `/` and `/?cat=<classId>`: category sidebar (built only from the synced Blizzard item classes, never hardcoded) plus the items table. Sorting is server side (trend change by default, then name, min, normal) and the table is bounded to the first 500 rows of the result; the search box filters client side.
- Category: `/category/<classId>/<subclassId>`: the subclass filtered listing.
- Item: `/item/<id>` redirects to `/item/<id>/<slug>`; the slug is cosmetic (resolution uses id and synced name). The item page renders the candle terminal, the min/normal/max band overlays, the listings depth view, and the crosshair readout; interval chips and series toggles persist per user.
- Settings: `/settings` (GET and POST) for polling on/off, interval (30 minutes, 1 hour, 2 hours), region (only us is enabled in this phase), port (1024 to 65535), and the chart defaults, plus the credentials replacement (`POST /settings/credentials`) and the inline test tool (`POST /settings/credentials/test`). Confirmations are inline, never popups; a port change applies after a restart.
- Setup: `/setup` (GET) with `POST /setup/test` and `POST /setup/save`: the first run wizard. The gate is a hard gate with no bypass: while credentials are unconfigured, every path except /setup, its two form posts, and the /css/, /js/, and /vendor/ static prefixes redirects to /setup.
- Status: `/status`: read only observability (insight tiles, queue cards, the source table, sweep progress, recent events), auto-refreshing.
- Styled 404 and error views everywhere; nothing renders unstyled.

### JSON API

- `GET /api/item/:id/series?tf=<interval>&house=<houseId>`: both query parameters are optional. `tf` defaults to 24h and accepts 24h, 7d, 30d, or all (parsed case insensitively; a leading tf: or tf- prefix is stripped). `house` takes a positive internal house id to scope the series to one auction house. The response carries the item metadata, the interval and its label, the candles (OHLC plus volume per bucket), the min/normal/max band series, the latest snapshot with its source label, and lastClose with prevClose.
- `GET /api/item/:id/depth`: the latest captured listing distribution for the item, split at the newest normal price (falling back to the distribution's range midpoint), returned as two cumulative curves (listed quantity below rising toward the split, quantity above falling away on an ascending price axis), with the split price, bucket count, a view truncation flag, and totals. Buckets exist only for snapshots captured after depth capture landed; older items answer with has false.

Everything else is server rendered; there is no client framework and no bundler.

### Views and assets

- views/: home.ejs, item.ejs, settings.ejs, setup.ejs, status.ejs, 404.ejs, plus the header and footer partials. EJS only.
- public/css/site.css: the single stylesheet (dark theme).
- public/js/: item-chart.js (the chart terminal), category-tree.js (the sidebar tree), table-filter.js, status-filters.js, and setup-flow.js (the wizard's test and save flow).
- public/vendor/: the vendored TradingView Lightweight Charts 5.4.0 standalone build (Apache-2.0, a single file loaded by script tag, license header comment at the top of the file). It is the project's chart engine and stays exactly as vendored; see docs/vendored-libs.md.

### The data directory (gitignored)

data/ holds all runtime state: exchange.sqlite (the schema_migrations, token_cache, item_classes, item_subclasses, items, houses, auction_snapshots, and pull_log tables), settings.json, credentials.json, logs/app.log, and backups/ (pre-migration database copies). Nothing in data/ is ever committed. An alternate directory can be set with the AZEROTH_DATA_DIR environment value (an advanced knob for tests and backups).

### Supporting scripts

- scripts/probe-port.js: the port probe the start scripts run, so a repeated start exits quietly when this app already listens, and fails loudly when some other program holds the port.

## Ground rules (binding conventions)

Any change that violates one of these is wrong, no matter how it looks otherwise:

- Dark theme only. Never introduce light mode, white backgrounds, or unstyled form controls.
- No JavaScript popups anywhere: never alert(), never confirm(), never prompt(). Confirmations, notes, and result panels are styled HTML and CSS overlays or inline panels (the settings page confirms inline; the setup wizard and the credentials test report in inline panels).
- Touch targets of at least 44px on every interactive element.
- No logic in templates: templates hold presentation only; data shaping lives in the route controllers and the data layer.
- SQLite migrations are additive only: new entries are appended, old entries are never edited or deleted, and every migration only creates tables and indexes. Never run destructive database commands (drop, truncate, wipe, reseed) against a database holding real data; the pre-migration backup mechanism exists to keep history safe.
- No em dashes (U+2014) or en dashes (U+2013) in any file ever: not in code, not in docs, not in comments, not in copy. Use ordinary punctuation; a spaced hyphen or a colon does the job.
- Friendly, terse tone in user facing copy: describe what it does, skip the hype.
- No copied third-party assets: study patterns freely, but never copy asset bytes (images, fonts, compiled libraries) into the repository. The one exception is the already vendored chart engine, which stays exactly as vendored with its license header intact.
- Credentials stay in their lane: environment values, credential file values, or the stored pair in data/. Never log them, never echo them into responses or reports, never commit them.

## Verification duty

After any change to server code, views, styles, routes, or migrations, run the server and confirm that these render: the home page, one category listing page, one item page with the 24H candles, the settings page, the setup page, and the status page. Report honestly what you verified and what you did not; never claim a render you did not see. When a document and the code disagree, check the code first and treat the difference as a doc bug to flag.

## Contribution flow

- Small, focused pull requests; one change at a time reviews faster and lands sooner.
- Large changes: open an issue and discuss the approach first, so nobody builds something that ends up rejected.
- AGPL-3.0 inbound equals outbound: by contributing, your work is licensed under the same GNU AGPL-3.0 as the project.
- Choosing work: see CONTRIBUTING.md and the roadmap at docs/ROADMAP.md. Operations details live in docs/running.md and planning notes in docs/plan.md.
