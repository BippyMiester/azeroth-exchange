'use strict';

// JSON API for chart data. Pages other than chart data stay server-rendered; this surface
// feeds the item-page chart terminal (candles, band overlays, depth view).

const express = require('express');
const { TF_KEYS, TF_ALL, TF_30D, TF_7D, TF_24H, TF_LABELS } = require('../candles');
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

    const item = store.findItem(id);
    const hasSnapshots = store.getSnapshotRows(id, null).length > 0;
    if (!item && !hasSnapshots) {
      res.status(404).json({ error: 'unknown item id' });
      return;
    }

    const tfCandidate = String(req.query.tf || TF_24H).toLowerCase().replace(/^tf[-:]?/, '');
    const aliasMap = { '24h': TF_24H, '7d': TF_7D, '30d': TF_30D, all: TF_ALL };
    const tf = TF_KEYS.includes(tfCandidate) ? tfCandidate : TF_24H;
    void aliasMap;
    let houseId = null;
    if (req.query.house !== undefined && String(req.query.house).trim() !== '') {
      const parsed = Number.parseInt(String(req.query.house), 10);
      if (Number.isInteger(parsed) && parsed > 0) houseId = parsed;
    }

    const series = store.getSeries(id, tf, houseId);
    const name = item && item.name ? item.name : null;
    const candles = series.candles.candles;
    const lastCandle = candles.length > 0 ? candles[candles.length - 1] : null;
    const prevClose = candles.length > 1 ? candles[candles.length - 2].close : null;

    res.json({
      item: { id, name, quality: item ? item.quality : null },
      interval: tf,
      intervalNote: TF_LABELS[tf],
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
            sourceLabel: sourceLabelForHouse(series.latest.house),
            min: series.latest.min,
            normal: series.latest.normal,
            max: series.latest.max,
            houseId: series.latest.house
          }
        : null,
      lastClose: lastCandle ? lastCandle.close : null,
      prevClose
    });
  });

  // Depth view data: the item's latest snapshotted listing distribution, split at the
  // newest normal price. Two curves on one price axis: below (rising toward the split)
  // and above (falling away from it).
  router.get('/api/item/:id/depth', (req, res) => {
    const id = Number.parseInt(String(req.params.id), 10);
    if (!Number.isInteger(id) || id <= 0) {
      res.status(404).json({ error: 'unknown item id' });
      return;
    }
    const item = store.findItem(id);
    const hasSnapshots = store.getSnapshotRows(id, null).length > 0;
    if (!item && !hasSnapshots) {
      res.status(404).json({ error: 'unknown item id' });
      return;
    }

    const dist = store.getLatestDistribution(id);
    if (!dist || !Array.isArray(dist.buckets) || dist.buckets.length === 0) {
      res.json({ item: { id }, has: false, note: 'no captured distribution for this item yet: buckets exist only for snapshots taken after depth capture landed' });
      return;
    }

    const snapshotRows = store.getSnapshotRows(id, null);
    const lastRow = snapshotRows.length > 0 ? snapshotRows[snapshotRows.length - 1] : null;
    const splitPrice = lastRow && Number.isFinite(Number(lastRow.normal)) && Number(lastRow.normal) > 0
      ? Math.round(Number(lastRow.normal))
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
