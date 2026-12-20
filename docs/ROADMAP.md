Where Azeroth Exchange goes next; pick a task and open a PR; AGPL-3.0

## Phase 1, Core (in progress)

- Blizzard-only hourly poller with per-house snapshots and dual route forms.
- Min, normal, and max candle pages (TradingView Lightweight Charts, vendored).
- Category tree from Blizzard item classes.
- Browse tables with sort and search.
- Settings page: poll on/off, interval, port, chart defaults, pause, and the credentials section.
- First-run setup wizard with the hard gate, portal instructions, and the test connection tool.
- Status page.
- One-command start scripts.
- Runbook docs.

## Phase 2, Daily use (next up)

1. Always-on service and auto-start at PC boot via a Task Scheduler task with restart on failure.
2. Daily and weekly candle aggregation over hourly snapshots with lazy timeframe loading.
3. Watchlist: star items, a watchlist page, change since watch start, stored locally.
4. Top movers dashboard tile (biggest 24h and 7d percentage movers).
5. Lookback trend columns (24h and 7d percentage change) in browse tables.
6. Item and quality icons via the Blizzard media endpoint, cached locally and rate-limit friendly.
7. Normal price algorithm controls: trim percent, and a max series capped at a percentile instead of the literal max.
8. Snapshot retention settings (optional keep last N days, additive and safe).
9. Fast latest-view table plus pagination for the huge categories.
10. CSV export of item history and the current browse view.

## Phase 3, Reach

11. EU, KR, and TW region support with a region switcher.
12. Local price alerts (in-app bell list, per-item thresholds, checked on snapshot writes).
13. Chart upgrades: 7 day moving-average overlay, a quantity-listed secondary series, a log scale toggle.
14. Keyboard shortcuts and an accessibility pass (aria tree, focus states).
15. PWA installable shell with offline cached views.
16. Docker single-command contributor path.
17. ARCHITECTURE.md plus a test harness and GitHub Actions lint and test for contributors.
18. Other-edition hook: isolate the game edition constants so future Blizzard game editions can plug in.
