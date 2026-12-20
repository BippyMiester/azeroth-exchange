'use strict';

// JSON API for chart data. Pages other than chart data stay server-rendered; this surface
// feeds the item-page chart terminal (candles, band overlays, depth view).
//
// Phase 2 scope law (ONE MARKET AT A TIME, owner order 2026-12-20): both endpoints accept
// the validated source query parameter (source=us|2|horde for one enabled market; colon
// separated input normalizes). An invalid or not-enabled market answers 400. There is no
// combined or union view: source=all is just another invalid value. When the parameter is
// absent the endpoints answer the DEFAULT market (the first enabled market in
// deterministic order that carries snapshot rows), the same market the pages render.

const express = require('express');
const { TF_KEYS, TF_24H, TF_LABELS } = require('../candles');
const { estText, copperToText } = require('../format');
const { sourceLabelForHouse } = require('../sources');

function createApiRouter({ store }) {
  const router = express.Router();

  router.get('/api/item/:id/series', (req, res) => {
    const id = Number.parseInt(String(req.params.id), 10);
    if (!Number.isInteger(id) || id <= 0) {
      res.status(404).json({ error: 'unknown item id' });
      return;
    }

    const scopeResolved = store.resolveScope(req.query.source);
    if (!scopeResolved.ok) {
      res.status(400).json({ error: scopeResolved.reason });
      return;
    }
    const scope = scopeResolved.scope;

    const item = store.findItem(id);
    const hasSnapshots = store.getSnapshotRows(id, null).length > 0;
    if (!item && !hasSnapshots) {
      res.status(404).json({ error: 'unknown item id' });
      return;
    }

    const tfCandidate = String(req.query.tf || TF_24H).toLowerCase().replace(/^tf[-:]?/, '');
    const tf = TF_KEYS.includes(tfCandidate) ? tfCandidate : TF_24H;
    let houseId = null;
    if (req.query.house !== undefined && String(req.query.house).trim() !== '') {
      const parsed = Number.parseInt(String(req.query.house), 10);
      if (Number.isInteger(parsed) && parsed > 0) houseId = parsed;
    }

    // A source parameter overrides the legacy house parameter (scope responses are the
    // phase 2 contract, and always ONE market: the owner order removed any combined
    // view); without a source parameter the house parameter keeps its historical
    // single-house meaning, and with neither the DEFAULT market applies (the first
    // enabled market that carries data). source=all answers invalid (no combined view).
    let seriesScope = null;
    if (req.query.source !== undefined) {
      seriesScope = scope;
    } else if (houseId !== null) {
      seriesScope = { kind: 'house', houseIds: [houseId], caption: `single house ${houseId}`, label: sourceLabelForHouse(houseId), region: null };
    }
    const series = store.getSeries(id, tf, seriesScope);

    const name = item && item.name ? item.name : null;
    const candles = series.candles.candles;
    const lastCandle = candles.length > 0 ? candles[candles.length - 1] : null;
    const prevClose = candles.length > 1 ? candles[candles.length - 2].close : null;

    res.json({
      item: { id, name, quality: item ? item.quality : null },
      interval: tf,
      intervalNote: TF_LABELS[tf],
      scope: {
        kind: series.scope.kind,
        key: series.scope.key || null,
        label: series.scope.label || null,
        caption: series.scope.caption || null
      },
      candles,
      series: {
        min: series.candles.bands.min,
        normal: series.candles.bands.normal,
        max: series.candles.bands.max
      },
      latest: series.latest
        ? {
            time: series.latest.t,
            asOfText: estText(series.latest.t),
            sourceLabel: series.latest.house !== undefined && series.latest.house !== null
              ? sourceLabelForHouse(series.latest.house)
              : (series.scope.kind === 'house' && series.scope.houseId ? sourceLabelForHouse(series.scope.houseId) : null),
            min: series.latest.min,
            normal: series.latest.normal,
            max: series.latest.max,
            houseId: series.latest.house !== undefined ? series.latest.house : null
          }
        : null,
      lastClose: lastCandle ? lastCandle.close : null,
      prevClose
    });
  });

  // Depth view data: the item's latest snapshotted listing distribution, split at the
  // newest normal price. Two curves on one price axis: below (rising toward the split)
  // and above (falling away from it). The scope filter is exactly ONE market (the owner
  // order removed any combined view): its own distribution, region filtered; source=all
  // answers invalid like every other unsupported scope.
  router.get('/api/item/:id/depth', (req, res) => {
    const id = Number.parseInt(String(req.params.id), 10);
    if (!Number.isInteger(id) || id <= 0) {
      res.status(404).json({ error: 'unknown item id' });
      return;
    }

    const scopeResolved = store.resolveScope(req.query.source);
    if (!scopeResolved.ok) {
      res.status(400).json({ error: scopeResolved.reason });
      return;
    }
    const scope = scopeResolved.scope;

    const item = store.findItem(id);
    const hasSnapshots = store.getSnapshotRows(id, null).length > 0;
    if (!item && !hasSnapshots) {
      res.status(404).json({ error: 'unknown item id' });
      return;
    }

    const dist = store.getLatestDistribution(id, scope);
    if (!dist || !Array.isArray(dist.buckets) || dist.buckets.length === 0) {
      res.json({
        item: { id },
        has: false,
        scope: { kind: scope.kind, key: scope.key || null, label: scope.label || null },
        note: 'no captured distribution for this item yet: buckets exist only for snapshots taken after depth capture landed'
      });
      return;
    }

    // The split price reads the newest normal within the requested scope (that market's
    // own newest normal; the legacy single-house read without a source parameter).
    const scopedLatest = store.getScopedLatest(id, scope);
    const splitPrice = scopedLatest && Number.isFinite(Number(scopedLatest.normal)) && Number(scopedLatest.normal) > 0
      ? Math.round(Number(scopedLatest.normal))
      : null;
    const split = splitPrice !== null ? splitPrice : Math.round((dist.low + dist.high) / 2);

    // Build the two curves on an ascending price axis. Curve x positions use each
    // bucket's START price. Truncation: deep junk tails (single wildly overpriced
    // listings) would stretch the view past the useful region, so buckets beyond
    // 50x the split price are dropped from the VIEW (never from storage) and the
    // response flags the truncation.
    const viewCap = split * 50;
    let truncatedAbove = false;
    const ordered = dist.buckets.slice().sort((a, b) => a.lo - b.lo).filter((b) => {
      if (b.lo > viewCap) { truncatedAbove = true; return false; }
      return true;
    });
    const below = [];
    const above = [];
    let belowQty = 0;
    let aboveQty = 0;

    for (const b of ordered) {
      const price = b.lo;
      if (price <= split) {
        belowQty += Number(b.qty || 0);
        below.push({ price, cum: belowQty });
      } else {
        aboveQty += Number(b.qty || 0);
        above.push({ price, cum: aboveQty });
      }
    }

    res.json({
      item: { id, name: item && item.name ? item.name : null },
      has: true,
      asOfText: estText(dist.fetchedAtSec),
      sourceLabel: dist.sourceLabel,
      capturedText: estText(dist.fetchedAtSec),
      scope: { kind: scope.kind, key: scope.key || null, label: scope.label || null },
      splitPrice,
      splitText: copperToText(split),
      buckets: ordered.length,
      viewTruncated: truncatedAbove,
      totals: { below: belowQty, above: aboveQty },
      curves: { below, above }
    });
  });

  return router;
}

module.exports = { createApiRouter };
