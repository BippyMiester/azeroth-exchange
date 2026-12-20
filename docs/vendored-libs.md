# Vendored libraries

Third-party files vendored directly into this repository (keeping the runtime dependency list free of them, because the app ships with no build step).

## TradingView Lightweight Charts

- Purpose: the item-page price terminal: candlesticks with the volume pane below, band overlays (min, normal, max), the listings depth view, crosshair readout, pan/zoom, and the last-price line with its axis label.
- Version: 5.4.0 (pinned; production standalone build, single file, global `LightweightCharts` object, native pane support for the volume strip).
- Source: official npm package `lightweight-charts@5.4.0`, file `dist/lightweight-charts.standalone.production.js`, copied unmodified into `public/vendor/lightweight-charts-v5.4.0.standalone.production.js`.
- License: Apache License 2.0. The original license header comment sits at the top of the vendored file and stays intact. TradingView, Inc. is the copyright holder (see the header for the 2026 copyright line).
- Upstream: https://github.com/tradingview/lightweight-charts (tag v5.4.0).
- NOTICE (upstream text, mirrored verbatim from the v5.4.0 tag):

  ```
  TradingView Lightweight Charts™
  Copyright (с) 2025 TradingView, Inc. https://www.tradingview.com/
  ```

  Mirrored exactly as upstream publishes it: the upstream NOTICE carries the 2025 copyright year and a Cyrillic es (U+0441) in the copyright line, while the bundled file header reads a 2026 copyright line with a Latin c; both are mirrored as captured and nothing here corrects characters or dates.
- Attribution: the upstream README (captured 2026-12-20) requires naming TradingView as the product creator, by carrying the NOTICE attribution and a link to https://www.tradingview.com/ on the page users interact with; the item pages carry "Charting by TradingView." with that link.
- Why vendored: the no-build dependency rule. The chart loads from a local script tag; the npm dependency list carries only server libraries.
- Engine decision (2026-12-20, bounded research): the site stays on lightweight-charts. Binance's advanced chart integrates TradingView's proprietary Charting Library (not open source, cannot be vendored under our AGPL-3.0 usage), and Apache-2.0 KLineChart would add no capability this build needs for its exact feature list (candles, volume pane, crosshair readout, last-price line, pan/zoom, interval chips, and the custom listings depth view, all natively covered or implemented). No bundle evidence for an engine swap existed (the Binance.US CDN 403s static fetches and publishes no third-party notices page).

No other third-party frontend assets are vendored or served in phase 1.
