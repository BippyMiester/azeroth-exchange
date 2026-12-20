'use strict';

// Candle assembly: THE chart data assembly point (package C2 law, the single documented
// mapping, replacing the earlier per-snapshot semantics).
//
// THE CANDLE MATH LAW (implemented exactly):
// - Intervals: '24H' = exactly 24 candles of 1 hour each inside the last 24 hours, gap
//   filled so the count is always 24; '7D' = exactly 7 daily candles, gap filled;
//   '30D' = exactly 30 daily candles, gap filled; 'ALL' = aggregation over the total span:
//   daily buckets when the span is 45 days or less, 7-day weekly buckets beyond it, no gap
//   filling (bucket count follows the span).
// - Per bucket (from the snapshots whose fetched time falls inside):
//   open  = the FIRST snapshot's normal price of the bucket (falling back to that
//           snapshot's min when normal is unknown); a single-snapshot bucket opens from
//           the PREVIOUS bucket's close on the same series where one exists (chart
//           continuity), else from its own value;
//   close = the LAST snapshot's normal price of the bucket, falling back to that
//           snapshot's min when normal is unknown;
//   high  = the maximum of the bucket's max prices (clamped to cover the body);
//   low   = the minimum of the bucket's min prices (clamped to cover the body).
// - Single-snapshot buckets: the wick spans that snapshot's min..max, the body spans the
//   continuity open and the close. Gap filled buckets: open = close = previous close,
//   no wick, zero volume (an empty hour or day).
// - Volume: the sum of the snapshots' total listed quantities inside the bucket, rendered
//   in the lower pane tinted by candle direction.
//
// Reference for the shared OHLC anatomy (body spans open..close, wicks reach high/low):
// https://chartschool.stockcharts.com/table-of-contents/chart-analysis/candlestick-charts/introduction-to-candlesticks
// and https://en.wikipedia.org/wiki/Candlestick_chart: our law extends these semantics
// with continuity chaining and the min/normal/max snapshot price model.

const TF_ALL = 'all';
const TF_30D = '30d';
const TF_7D = '7d';
const TF_24H = '24h';
const TF_KEYS = [TF_24H, TF_7D, TF_30D, TF_ALL];
const TF_LABELS = {
  [TF_24H]: 'last 24 hours: exactly 24 one-hour candles',
  [TF_7D]: 'last 7 days: exactly 7 daily candles',
  [TF_30D]: 'last 30 days: exactly 30 daily candles',
  [TF_ALL]: 'whole history: daily candles inside 45 days, weekly beyond'
};

const HOUR_SECONDS = 3600;
const DAY_SECONDS = 86400;

const CANDLE_COUNT = { [TF_24H]: 24, [TF_7D]: 7, [TF_30D]: 30 };
const BUCKET_SIZE = { [TF_24H]: HOUR_SECONDS, [TF_7D]: DAY_SECONDS, [TF_30D]: DAY_SECONDS };

function intervalSpec(tf) {
  if (tf === TF_24H || tf === TF_7D || tf === TF_30D) {
    return { bucketSize: BUCKET_SIZE[tf], count: CANDLE_COUNT[tf], gapFill: true };
  }
  // ALL: span-dependent (documented above), no gap fill.
  const last = rows => rows && rows.length ? rows[rows.length - 1].t : 0;
  return { bucketSize: null, count: null, gapFill: false, spanAware: true, peekLast: last };
}

function pickCloseValue(row) {
  if (row.normal !== null && row.normal !== undefined && Number.isFinite(Number(row.normal)) && Number(row.normal) > 0) {
    return Math.round(Number(row.normal));
  }
  return Number.isFinite(Number(row.min)) && Number(row.min) > 0 ? Math.round(Number(row.min)) : null;
}

// rows: ascending [{ t, min, normal, max, qty }].
// Returns { candles: [{ time, open, high, low, close, volume }], bands: { min, normal, max } }
// where bands carry per-bucket overlay line points for the min/normal/max series modes.
function buildTerminalCandles(rows, tf) {
  const spec = intervalSpec(tf);
  let bucketSize = spec.bucketSize;
  let count = spec.count;

  if (spec.spanAware) {
    if (rows.length === 0) return { candles: [], bands: { min: [], normal: [], max: [] } };
    const span = rows[rows.length - 1].t - rows[0].t;
    bucketSize = span <= 45 * DAY_SECONDS ? DAY_SECONDS : 7 * DAY_SECONDS;
    count = null;
  }

  // Group rows by bucket start.
  const buckets = new Map();
  for (const row of rows) {
    const key = Math.floor(row.t / bucketSize) * bucketSize;
    let bucket = buckets.get(key);
    if (!bucket) {
      bucket = [];
      buckets.set(key, bucket);
    }
    bucket.push(row);
  }

  const orderedKeys = Array.from(buckets.keys()).sort((a, b) => a - b);
  const orderedKeySet = new Set(orderedKeys);

  // Window trimming for the fixed-count intervals: keep the last `count` buckets, then
  // prepend synthesized gap buckets so the candle count is exact.
  let startKey;
  if (spec.gapFill) {
    if (orderedKeys.length > count) {
      const trimmed = orderedKeys.slice(-count);
      for (const k of orderedKeys) if (!trimmed.includes(k)) buckets.delete(k);
      orderedKeys.length = 0;
      orderedKeys.push(...trimmed);
    }
    const lastKey = orderedKeys.length > 0 ? orderedKeys[orderedKeys.length - 1] : Math.floor(Date.now() / 1000 / bucketSize) * bucketSize;
    startKey = lastKey - (count - 1) * bucketSize;
  } else {
    startKey = orderedKeys.length > 0 ? orderedKeys[0] : 0;
  }

  const candles = [];
  const bands = { min: [], normal: [], max: [] };
  let chainClose = null;

  // Seed for leading empty buckets in the fixed-count intervals: the first known close,
  // so the law's exact candle count still renders flat, wickless hours before any pull.
  let firstDataKey = null;
  for (const key of orderedKeys) {
    const rowsInBucket = buckets.get(key);
    if (rowsInBucket && rowsInBucket.length > 0) {
      firstDataKey = key;
      // Seed with the first data bucket's own OPEN value so the leading flat candles end
      // exactly where the first real candle begins (no visual price gap).
      const seed = pickCloseValue(rowsInBucket.length > 1 ? rowsInBucket[0] : rowsInBucket[rowsInBucket.length - 1]);
      if (seed !== null) {
        chainClose = seed;
        break;
      }
    }
  }

  const endKey = spec.gapFill ? startKey + (count - 1) * bucketSize : (orderedKeys.length > 0 ? orderedKeys[orderedKeys.length - 1] : startKey);
  const gapFillSeed = spec.gapFill ? chainClose : null;
  for (let key = startKey; key <= endKey; key += bucketSize) {
    const rowsInBucket = buckets.get(key);
    let open = chainClose;
    let close;
    let high;
    let low;
    let volume = 0;

    if (!rowsInBucket || rowsInBucket.length === 0) {
      // Gap bucket: continuity with no wick and no volume. Leading buckets before any
      // pull render flat at the first known close (fixed-count intervals only).
      if (spec.gapFill === false && orderedKeySet.size > 0 && !orderedKeySet.has(key)) {
        // ALL interval: skip times that had no data at all (no gap filling).
        continue;
      }
      close = chainClose !== null ? chainClose : gapFillSeed;
      high = close;
      low = close;
    } else {
      const first = rowsInBucket[0];
      const last = rowsInBucket[rowsInBucket.length - 1];
      close = pickCloseValue(last);
      if (rowsInBucket.length > 1) {
        open = pickCloseValue(first);
        if (open === null) open = chainClose;
      } else if (open === null) {
        open = close;
      }
      const maxes = rowsInBucket.map((r) => (Number.isFinite(Number(r.max)) && Number(r.max) > 0 ? Number(r.max) : null)).filter(Boolean);
      const mins = rowsInBucket.map((r) => (Number.isFinite(Number(r.min)) && Number(r.min) > 0 ? Number(r.min) : null)).filter(Boolean);
      high = maxes.length > 0 ? Math.max(...maxes) : Math.max(open, close);
      low = mins.length > 0 ? Math.min(...mins) : Math.min(open, close);
      high = Math.max(high, open, close);
      low = Math.min(low, open, close);
      volume = rowsInBucket.reduce((acc, r) => acc + (Number.isFinite(Number(r.qty)) ? Number(r.qty) : 0), 0);

      const bucketLow = low;
      const bucketHigh = high;
      bands.min.push({ time: key, value: bucketLow });
      bands.max.push({ time: key, value: bucketHigh });
      bands.normal.push({ time: key, value: close });
    }

    if (open === null || close === null) {
      // Nothing to anchor continuity (a leading empty bucket): skip it.
      continue;
    }

    candles.push({
      time: key,
      open,
      high: Math.max(high, open, close),
      low: Math.min(low, open, close),
      close,
      volume
    });
    chainClose = close;
  }

  return { candles, bands };
}

module.exports = { buildTerminalCandles, TF_KEYS, TF_LABELS, TF_ALL, TF_30D, TF_7D, TF_24H };
