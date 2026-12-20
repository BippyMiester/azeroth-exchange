Where Azeroth Exchange goes next; pick a task and open a PR; AGPL-3.0

Status marks are verified against the tree on 2026-12-20: a delivered mark means the feature exists in the running app today, an open mark means it does not exist yet.

## Phase 1, Core (delivered)

- Blizzard-only hourly poller with per-house snapshots and dual route forms.
- Min, normal, and max candle pages (TradingView Lightweight Charts, vendored).
- Category tree from Blizzard item classes.
- Browse tables with sort and search.
- Settings page: poll on/off, interval, port, chart defaults, pause, and the credentials section.
- First-run setup wizard with the hard gate, portal instructions, and the test connection tool.
- Status page.
- One-command start scripts.
- Runbook docs.

## Phase 2, Daily use

1. Always-on service and auto-start at PC boot via a Task Scheduler task with restart on failure: DELIVERED (the documented task setup lives in docs/running.md).
2. Daily and weekly candle aggregation over hourly snapshots with lazy timeframe loading: DELIVERED by the phase 1 interval system (24H, 7D, 30D, and the ALL weekly bucketing in src/candles.js load per request), so it ships there rather than as a separate build.
3. Watchlist: star items, a watchlist page, change since watch start, stored locally: PARTLY DELIVERED. Stars with the list stored in the browser (key azx-watchlist, capped at 500 ids) and the /favorites page (the adopt pattern via ?ids=) are in; change-since-watch-start is not and stays on the open list.
4. Top movers dashboard tile: DELIVERED, the home movers panel (biggest gainers and losers over the change window, scoped to the view).
5. Lookback trend columns (24h and 7d percentage change) in browse tables: DELIVERED as the window change (12 or 24 hours, the changeWindowHours setting) plus the 7 day context column, sortable both directions (change, changeAsc).
6. Item and quality icons via the Blizzard media endpoint, cached locally and rate-limit friendly: OPEN.
7. Normal price algorithm controls: trim percent, and a max series capped at a percentile instead of the literal max: OPEN.
8. Snapshot retention settings (optional keep last N days, additive and safe): DELIVERED as retentionDays (1 to 365, or never, default 30), sweeps after each pull cycle and on every save, purge now, the per-market purge with the styled confirm dialog, and GET /settings/purge/preview.
9. Fast latest-view table plus pagination for the huge categories: OPEN.
10. CSV export of item history and the current browse view: OPEN.

Also delivered with the phase 2 batch (owner order 2026-12-20), beyond this list's original items: the download matrix settings page (32 market slots over region, ruleset, and faction; US Normal both factions by default when no plan is stored; an explicit all-off save stores an empty plan; changed plans apply live without a restart), the one-market view selector (one option per enabled market, labeled US - Normal - Alliance style, no combined view, first-visit default us|2|alliance), and the display timezone selector (seven zones, default America/New_York, applies on save).

Open phase 2 remainder: item 6 (icons), item 7 (price algorithm controls), the change-since-watch-start remainder of item 3, item 9 (fast latest-view and pagination), and item 10 (CSV export).

## Phase 3, Reach (open)

11. EU, KR, and TW region support with a region switcher: LARGELY DELIVERED by the download matrix (the eu/kr/tw slots exist, and each region's own auction index decode learns its house id mapping before it polls). What remains open here: the legacy single-region switcher on the settings page and any region-specific polish.
12. Local price alerts (in-app bell list, per-item thresholds, checked on snapshot writes): OPEN.
13. Chart upgrades: 7 day moving-average overlay, a quantity-listed secondary series, a log scale toggle: OPEN.
14. Keyboard shortcuts and an accessibility pass (aria tree, focus states): OPEN.
15. PWA installable shell with offline cached views: OPEN.
16. Docker single-command contributor path: OPEN.
17. ARCHITECTURE.md plus a test harness and GitHub Actions lint and test for contributors: OPEN.
18. Other-edition hook: isolate the game edition constants so future Blizzard game editions can plug in: OPEN.
