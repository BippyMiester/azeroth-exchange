# Running Azeroth Exchange

Operations reference for the running app: start scripts, setup, credentials, settings fields, the data directory, the always-on scheduled task, and troubleshooting. The full three step quickstart lives in the README.

## Start scripts (single command)

Windows: `start.cmd`. POSIX: `start.sh`. Each script:

- creates the data directory when missing,
- installs dependencies only when `node_modules/` is missing (first run, no build step),
- loads a gitignored `data/local.env` (KEY=VALUE lines) into the environment when present,
- checks the port before starting: if the port is already OUR app (signature header present), the script exits quietly with code 0, so a logon triggered start never double-runs; if some OTHER program holds it, the script fails loudly with instructions and a nonzero exit,
- opens the default browser at the app URL after the server answers (Windows uses the default browser; POSIX falls back silently when no opener exists), unless the environment flag `AZEROTH_SILENT=1` is set,
- runs the server in the foreground of the script (so a scheduler wrapper sees the real exit code).

Advanced knobs: `AZEROTH_SILENT=1` skips the browser-open step (used by the scheduled task so a logon start never pops a tab); `AZEROTH_DATA_DIR` points the app at an alternate data directory for tests or backups; `npm start` still works directly without the scripts.

## First-run gate and setup wizard

Without credentials the whole app stays gated: every route except `/setup` (and its static assets) redirects to the setup wizard. The server still listens, so the wizard is reachable. The wizard carries:

- step by step portal instructions (free Blizzard API client, the develop.battle.net portal, what each form field means),
- a form with Client ID and Client Secret (the secret is never displayed again after saving),
- a Test connection button that performs the client credentials grant once and reports the token lifetime in hours (or the HTTP status and a reason) in an inline panel,
- Save and continue, which writes the pair into the gitignored data directory (atomic write), validates with one token fetch when the form did not already test it, and redirects home.

There is no bypass: every page stays behind the gate until a working pair is stored.

## Credentials

- Storage: the app writes `credentials.json` (one JSON object with the client id, the secret, and an update timestamp) into the gitignored data directory, with an atomic temp file plus rename write. It is never committed, never uploaded, never displayed.
- Runtime precedence: AZEROTH_CLIENT_ID and AZEROTH_CLIENT_SECRET (direct values), then AZEROTH_CLIENT_ID_FILE and AZEROTH_CLIENT_SECRET_FILE (files holding one raw value each), then the stored credentials.json, then unconfigured. The FILE variant stays supported for future automation; the wizard path is the normal one.
- Replacing or removing the pair: Settings, section "Blizzard API credentials". It shows Configured with the client id and the active source; the secret reads "Stored, replace to change". The replacement form keeps the stored value for any field left empty, carries the same Test connection tool, and saves with an atomic rewrite. The poller resumes automatically when a working pair becomes available; it never resumes a toggle you paused yourself.
- Changing credentials: nothing else to do; the change reaches the poller on its next tick (30 seconds).

## Settings page (polling, the download matrix, retention, timezone)

Saving writes the local settings file atomically, shows an inline confirmation banner (no popups exist anywhere in this app), and applies most values live: the poller observes a saved plan within its 30 second tick and starts the next cycle immediately when the matrix changed (no restart). The port remains the one apply-after-restart value. Setting values and their laws:

| Field | Key in settings.json | Meaning |
| --- | --- | --- |
| Polling enabled | pollEnabled | On: every enabled market of the download matrix is polled once per interval. Off: the poller pauses (an in-flight cycle stops gracefully). |
| Poll interval | pollIntervalMinutes | 30 minutes, 1 hour (default), or 2 hours. Blizzard refreshes the data about hourly, so longer intervals mostly save duplicate bytes. |
| Legacy region | region | The phase 1 single region key, kept stored with only us selectable; the download matrix below governs what actually polls. |
| Port | port | The server port (1024 to 65535). Applies after a restart. Default 4780. |
| Show max series by default | chartShowMaxDefault | The item chart shows min and normal always; this toggles whether the max series starts visible. The series can also be toggled per view on the item page. |
| Download matrix | markets + marketHouseMap | Which markets poll and where their house ids came from; both detailed below. |
| Change based on | changeWindowHours | The window behind the trend columns, the movers captions, and the favorites change header: last 12 hours (default) or last 24 hours. Applies on save. |
| Display timezone | displayTimezone | Where timestamps render; detailed in Display timezone below. |
| Retention | retentionDays | How long data lives; detailed in Retention and purge below. |

### Download matrix (what polls)

The download plan is a matrix over regions (us, eu, kr, tw), rulesets (1 = PvP, 2 = Normal, 3 = Roleplay, 15 = Roleplay PvP), and factions (alliance, horde): 32 market slots, each checked or unchecked. A checked slot is polled and its rows stored; an unchecked slot is simply not polled. Keys read "us|2|horde" (lowercase, pipe separated) everywhere.

- Owner default: when settings.json carries no markets key, US Normal both factions (us|2|alliance and us|2|horde) come up ON and the other 30 slots stay OFF. Data collected earlier for other markets stays stored and ages out per the retention setting; switching a slot off never deletes anything (purge is explicit).
- The saving flow carries a marketsSubmitted marker, so a save with every slot cleared stores an empty plan: all-off is a real state, not a reset.
- The mapping layer: the faction IS the house. The house id layout is decoded strictly from each region's own auction index (the US decode is grounded in src/sources.js; other regions learn the same layout from their own index), and the learned market key to house id mapping persists additively in marketHouseMap. Markets whose mapping cannot be derived are simply not polled: no guessed ids are ever pulled.

### Retention and purge (data management)

- retentionDays: an integer 1 to 365 (default 30) or the literal "never" (no automatic sweep). The settings page offers 30 days, a custom day count within the bounds, and Never.
- The retention sweep removes snapshot rows older than the window, their depth distributions, and the matching pull log entries. It runs after each pull cycle and on every settings save; Never skips it honestly.
- Purge now applies the saved window immediately (with retention Never it answers the skip instead of deleting).
- The per-market purge deletes exactly that market's snapshot rows, depth distributions, and pull log entries, and only after the styled confirm dialog names the exact counts (an HTML and CSS overlay dialog: Confirm delete is the only path that deletes; Cancel takes the default focus, and Esc or the backdrop close it).
- GET /settings/purge/preview answers the exact counts ahead of the confirm: mode=market for one market key, mode=retention for the current window.

## Where data lives

Everything runtime lives in the data directory next to the server sources (one folder, git ignored):

- exchange.sqlite: the SQLite database (five additive migrations so far: 001_init (core schema), 002_unknown_item_hardening (the negative item cache and pseudo entity kinds), 003_listing_distributions (the depth buckets), 004_retention_time_index (a fetched time index for retention and scope reads), 005_region_keyed_rows (a region column on snapshot and distribution rows, backfilled from the pull log); a backup copy is written into backups/ before any migration runs).
- settings.json: the settings page values and the per-region memory of the working route form for the house index endpoint (the route family flipped between an /index suffix form and a trailing slash form; the app probes both and remembers the winner).
- credentials.json: the stored Blizzard API client pair (app managed, atomic writes, never displayed).
- logs/app.log: timestamped server and poller lines.
- backups/: pre-migration database copies.

An alternate data directory for tests or special setups: set AZEROTH_DATA_DIR to a directory path before starting (advanced, optional knob).

## Market identity: the three-coordinate law

A market on this app has EXACTLY THREE coordinates: region, ruleset, faction. The faction IS the auction house; there is no fourth "house" dimension, and numeric house ids are internal request-routing keys that never render on a user-facing surface (pages, labels, status rows). The stored rows keep their internal ids and the read-time mapping layer (src/sources.js) turns them into source labels like "Alliance : PvP" or "Blackwater : Roleplay PvP".

The (ruleset, faction) to house id mapping, documented once, grounded in the research decode plus the 2026-12-20 live probe (all four rulesets listed the same 15 house ids; houses 112, 115, and 118 answered zero entries):

- PvP (ruleset 1): Alliance 110, Horde 113, Blackwater 116.
- Normal (ruleset 2): Alliance 111, Horde 114, Blackwater 117.
- Hardcore (no user-facing ruleset; decode says id 4): Alliance 112, Horde 115, Blackwater 118.
- Roleplay (ruleset 3): Alliance 119, Horde 120, Blackwater 121.
- Roleplay PvP (ruleset 15): Alliance 123, Horde 124, Blackwater 125.

Flagged honestly: the Hardcore houses never appear in the ruleset index, so their "Hardcore" label rests on the decode, not on the index itself. Unknown house ids read "Unmapped source" until the map learns them.

Region-keyed rows (the 2026-12-20 multi-region proof): Forever shares ONE house id band across regions (the eu probe listed the same 15 ids as us), so a snapshot row's (house, time, item) alone cannot tell a US house 111 row from an EU house 111 row. Migration 005 added a region column to the snapshot and distribution rows (backfilled from the pull log the row came from), and every read keys (region, house) pairs, so two regions can never collide on the same house id.

## Why some labels read Unknown (id N)

The market table never hides items: every snapshot item renders, and labels fill in as metadata lands. An "Unknown (id N)" row means one of:

1. Queue lag: the item's name lookup is still in the catch-up queue (page-visible ids ride a priority lane, so the label usually self-heals within minutes).
2. Blizzard build lag: the static item namespace (pinned to an older client build, per the 2026-11-14 research) answers 404 for some live auction ids, mostly classic-era goods. Those go into a per-id negative cache and are retried at most daily, so the queue never spins on them.
3. Caged pet pseudo entities: entries like pet listings are not single catalog goods; they are detected at pull time, excluded from pricing, and render as "Caged Pet (id N)" if ever surfaced.
4. Other statuses: rare transient states that retry soon.

The classification is cheap to rerun (one function over the store) and every pull row notes how many pseudo entities it skipped.

## Spacing tokens (the layout vocabulary)

One spacing scale drives the whole stylesheet as CSS custom properties: --space-1 4px, --space-2 8px, --space-3 12px, --space-4 16px, --space-5 24px, --space-6 32px. Every padding, margin, gap, and page gutter rides it (page gutters 24 to 32px desktop, 16px mobile; cards 16 or 24px; table rows about 8 to 12px vertical). Documented exceptions stay literal on purpose: 1px hairline borders, chart rendering pixels (chart heights, trend glyph borders), touch-target sizes (44px/46px/22px), and container max-widths.

## Display timezone

displayTimezone decides where timestamps render: America/New_York (the default), America/Chicago, America/Denver, America/Los_Angeles, Europe/London, Europe/Paris, or UTC, one exactly. It applies on save (the next page render uses it; nothing restarts). Storage stays UTC everywhere; only the presentation layer converts. The status tiles, table timestamps, and the chart readout all follow the chosen zone.

## Always-on scheduled task (Windows)

The repository does not touch the Windows Task Scheduler itself. The owner's scheduled task (created once on this instance) is:

- Task name: AzerothExchange.
- Trigger: at log on for the owner's user.
- Action: a hidden PowerShell window that sets `AZEROTH_SILENT=1` and runs the repo's `start.cmd` from the repository directory as its working directory (the app then starts headless; no browser opens on logon starts).
- Failure handling: restart on failure, up to 3 restarts at 1 minute intervals; StartWhenAvailable on; unlimited execution time; runs and survives on battery power.
- No secret values anywhere in the task: the task only starts the script, and the server reads the locally stored pair from the data directory.

Remove the task (PowerShell):

    Unregister-ScheduledTask -TaskName AzerothExchange -Confirm:$false

Recreate it (PowerShell; replace the repo path placeholder with your clone path):

    $repo = "<repo-directory>"
    $action = New-ScheduledTaskAction -Execute "powershell.exe" -Argument "-NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -Command `"\$env:AZEROTH_SILENT = '1'; & '$repo\start.cmd'; exit \$LASTEXITCODE`"" -WorkingDirectory $repo
    $trigger = New-ScheduledTaskTrigger -AtLogOn -User "$env:COMPUTERNAME\$env:USERNAME"
    $settings = New-ScheduledTaskSettingsSet -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1) -StartWhenAvailable -ExecutionTimeLimit ([TimeSpan]::Zero) -DisallowStartIfOnBatteries:$false -StopIfGoingOnBatteries:$false
    Register-ScheduledTask -TaskName AzerothExchange -Action $action -Trigger $trigger -Settings $settings -Description "Azeroth Exchange local server keep-alive"

The app idempotently tolerates the task firing while it already runs: the start script detects its own listener on the port and exits quietly.

## Status page (observability)

The status page is read-only observability. The page script (public/js/status-poll.js) fetch-polls /status every 15 seconds (no meta refresh): it re-reads the server rendered page, holds the scroll position, pauses while the tab is hidden, and the Refresh now button forces an immediate poll (no popups anywhere).

- Insight tiles: total snapshots stored, database file size, naming coverage (percent plus the named-of-known breakdown), oldest and newest snapshot ages (display timezone), and the retention tile (rows older than the configured retention window: the same window the sweeps and purge apply).
- Queue cards: one for the house pull queue and one for the item name catch-up queue. Each shows state (running, paused, idle, or backoff), queue depth, in-flight count, completed-since-server-start, error and 429 counts, the last action timestamp in the display timezone, and a short plain-language line (for example: "pulling US | PvP | Alliance", or "catch-up at 2,830 named of 6,440 known ids, 4 in flight").
- Source table: every tracked source as a three-coordinate row labeled "US | PvP | Alliance" style (region included even in the single-region phase; house ids never appear). Columns: last pull time (display timezone, with a helpful relative form), last result, entries count, snapshot age, and the next scheduled pull. Region, ruleset, and faction selects filter the rows client side.
- Sweep progress: sources pulled versus scheduled plus the next scheduled source with its time.
- Recent events: the last about 30 significant events since this server start (pulls with source, entries, and payload size; 401 and 429 with backoff notes; queue pause and resume; discovery and class sync results). Times render in the display timezone.

## Category tree (sidebar)

The sidebar is an expandable tree built ONLY from Blizzard's synced item class and subclass data (never hardcoded names): Cloth, Leather, Mail, and Plate sit under Armor, and the real weapon subclasses sit under Weapons, exactly as the class sync stored them.

- Routes: a class row shows the class listing ("/" or "/?cat=<classId>"); a subclass row shows a filtered listing at /category/<classId>/<subclassId>. The change, min, normal, and name sort options work on every level.
- Expand model: single-expanded-at-a-time. Opening one class closes the others (keyboard accessible disclosure buttons, 44px touch targets). The open class persists in localStorage (key azx-tree-expanded), so the tree keeps its state across pages and reloads.
- Counts: class and subclass counts come from the same coverage source (the synced items rows); unknown-name rendering follows the Unknown (id N) law in every level.
- Classes without subclasses render exactly as today: direct links with no disclosure control.

## Views and watching (one market at a time)

The site shows exactly one market at a time. The header view selector carries EXACTLY ONE OPTION PER ENABLED MARKET, labeled "US - Normal - Alliance" style (spaced hyphens). There is no combined or all-markets view anywhere in the app, and source=all is simply an invalid value.

- First visit: with no stored choice and no source parameter, the page opens US - Normal - Alliance when that market is enabled and has rows; otherwise the first enabled market that has rows. A stored explicit choice always wins. A stale stored value (a market that is no longer enabled, or an old combined-view token) resets once, quietly: the stale choice is dropped and the page falls back to the default, no error, no loop.
- The source= query parameter is the single per-request truth: canonical form us|2|horde (colon separated input normalizes to pipes). An unknown or not-enabled market answers a styled invalid-source page; the JSON API answers 400 with a reason.
- A market with zero snapshot rows renders a friendly "collecting data" note (with the first pull time once known) instead of empty table silence.
- Watchlist: star items wherever a row shows its star; the list lives in localStorage (key azx-watchlist, capped at 500 ids) and persists across pages. The /favorites page renders starred items for the current view, and links carry the ids (?ids=25,1608) so a shared or bookmarked list just works.
- Top movers: the home page carries a movers panel (biggest gainers and biggest losers) over the active view's change window, scoped exactly like the browse table.
- Item chart: the terminal sends the active market on its series and depth requests (the URL's source parameter), and the caption above the chart names the active market ("US - Normal - Alliance only: this market").
- Status page refresh: see the status section below for the fetch-poll mechanism.

## What the numbers mean

- min: the lowest observed buyout of the item's listings in that house dump.
- normal: the median of the per-auction buyout values (average of the two middle values on an even count). With fewer than 10 listings, normal falls back to a 10 percent trimmed mean, because a tiny listing set makes a median unstable. The cutoff is one named constant in the price module (MIN_LISTINGS_FOR_MEDIAN).
- max: the highest observed buyout. It includes junk listings (single wildly overpriced entries), so it reads high on illiquid items.
- Prices are per unit copper; listings with no buyout (bid-only entries) are skipped entirely, in price computation and in quantity totals.
- Change columns (home and favorites tables, and the movers ranks): the window change compares the normal price across the change window, set on the settings page by the "Change based on" control (changeWindowHours: last 12 hours by default, last 24 hours the other allowed value; when no snapshot sits at the window edge, the oldest snapshot inside the window anchors the comparison), and the 7 day column applies the same law across 7 days. Both render with a small up or down trend marker.
- Sorting and paging (home and favorites tables): sorting is server side by the chosen key (trend change largest first by default, smallest first, name, min, normal), always bounded to the first 500 rows of the result. The search box filters by name client side.

## Chart terminal: candle math law and depth view

The item page terminal (candles by default) assembles candles from the per-pull snapshots under one documented law (the single mapping lives in src/candles.js):

- Intervals: 24H = exactly 24 one-hour candles (gap filled so the count is always 24, leading hours rendered flat at the first known price), 7D = exactly 7 daily candles, 30D = exactly 30 daily candles, ALL = daily buckets when the total span is 45 days or less and 7-day weekly buckets beyond it (no gap filling).
- Per bucket: close = the LAST snapshot's normal price (falling back to that snapshot's min when normal is unknown); open = the FIRST snapshot's normal on multi-snapshot buckets (a single-snapshot bucket opens from the previous bucket's close for chart continuity); high = the bucket's max of maxes; low = the bucket's min of mins (both clamped to cover the body). Single-snapshot buckets: the wick spans that snapshot's min..max and the body spans the continuity open..close. Gap buckets render flat with zero volume.
- Volume pane: the summed listed quantity of the bucket's snapshots, tinted by candle direction, sitting in its own pane below the price (with an overlay fallback on older builds).
- Readout: the crosshair shows OHLC, the time in the display timezone, and the percent change versus the previous close; a dashed last-price line with an axis label sits at the newest close.
- Interval chips and series toggles persist per user in localStorage (keys azx-terminal-interval, azx-terminal-overlays, azx-terminal-depth).

Listing depth (the DEPTH toggle): a listings depth view, NOT a bid/ask order book: Blizzard serves no order book, so the poller computes a compact price distribution at snapshot time: about 16 equal-listing-count (quantile) buckets across the item's buyout range with quantities, stored additively per snapshot (listing_distributions). The view splits at the newest normal price and draws two cumulative curves (listed quantity below rising toward the split, quantity above falling away), with the split price labeled in gold format. Honest notes rendered with the view: buckets exist only for snapshots captured after depth capture landed, older snapshots show the empty state, the raw dump is never re-fetched for a view, and deep junk tails are truncated on display beyond about 50 times the split price (storage keeps everything).

## Theme tokens (--ax)

The site's skin rides one root token sheet: four-tier glass surfaces (--ax-surface-0/1/2 with solid fallbacks, the hover wash, and the inset deep surface), a four-tier text ladder, a neon accent scale with text/border/glow per accent (primary cyan, success mint, danger coral, warn amber anchor, plus the copper digit tint), border and glow tokens, the 6/10/16/999 radius ladder, and the --ax-space aliases over the spacing scale. Zero pure white or pure black fills anywhere; prices use tabular numerals; the hero price block groups gold, silver, and copper digits in tints.

## Troubleshooting

- The app only shows the setup wizard: exactly one free client pair is missing or invalid. Finish or redo the wizard (it carries the portal instructions), or complete the credentials section in Settings. The gate lifts as soon as a working pair is stored.
- 401 from the API: the pair was rejected or the token is stale. The client refreshes the token once on a 401 by itself; a persistent 401 means the client id or secret is wrong. Use the Test connection tool in Settings, fix the values, and save; nothing else needs a restart.
- 429 from the API: the documented per-second or per-hour limits were hit. The client honors Retry-After with a bounded wait and retries once. The default cadence (hourly per house, staggered, one pull at a time) sits far inside the limits, so a 429 usually points at another process sharing the same credentials.
- No snapshots yet: the home page shows a friendly empty state. Snapshots appear after the first full cycle: house discovery, class sync, and one house dump per discovered house. Check the status page pull log rows for what happened.
- Item pages with "unknown item": the static item lookup may not know every id that appears in auctions (a known gap in Forever data). Unknown ids are marked and retried after a week; the page shows a styled not-found view instead of an error.
- Port busy on start: the start script detects a stranger's listener and exits loudly with instructions. Stop the other program or change the port on the settings page (restart to apply), then start again.
- Scheduled task starts but the site stays down: run `start.cmd` by hand to see the message; the task only runs the same script with the silent flag. Check the task's last run result in the Task Scheduler, and the data directory log (logs/app.log) for the server side.
- Logs: see the data directory (logs/app.log) for every poll, discovery, class sync, credential change, and state change line. Values of credentials and tokens never appear in the log.

## Release workflow

Every push to the main branch releases. `.github/workflows/release.yml` checks the repository out with full history and tags and runs `node scripts/release.js`, which computes the version from the conventional commit subjects since the newest `v*` tag, tags the head commit, publishes a GitHub Release, and records the version in package.json through its own `chore(release): vX.Y.Z [skip ci]` commit (authored by github-actions[bot]). The contributor facing rules and the mapping table live in AGENTS.md (Versioning and releases); the mapping again, for quick reference:

| Commit subject form | Bump |
| --- | --- |
| `feat:` or `feat(scope):` | minor |
| `fix:`, `docs:`, `chore:`, `refactor:`, `test:`, `ci:`, `perf:`, `style:`, `build:` | patch |
| `!` before the colon, or a body line starting with `BREAKING CHANGE:` | major |
| any unrecognized prefix | patch |

The strongest bump wins. With no `v*` tag in the history, the release is the 1.0.0 baseline and its notes cover the full history.

Why releases cannot recurse (three layers):

1. The workflow triggers on pushes to the main branch only. The release tag is a tag push, so it starts nothing.
2. The version bump commit carries the `[skip ci]` marker, which the runner skips natively, so the push of that commit runs no workflow.
3. The script excludes `chore(release): vX.Y.Z [skip ci]` administrative commits from its bump analysis, so a run that sees only those counts as zero new commits and exits cleanly without publishing anything.

Where releases appear: the Releases tab of the repository, each with grouped notes (Features, Fixes, Docs, Other) and a compare link for the full changelog. Tags are owned by the automation: never move or rewrite one, and never create `v*` tags manually.
