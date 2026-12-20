'use strict';

// Price computation from the raw auction entries of ONE house dump.
// This is the single documented price function used by the poller; nothing else derives
// prices from raw entries.
//
// Rules, documented once and binding everywhere:
// - Input: the raw entries array of one house dump. Entry shape (per the verified research):
//   { id, item: { id, ... }, buyout (copper, per unit), bid (optional), quantity, time_left }.
// - Entries WITHOUT a usable buyout are SKIPPED completely, including bid-only listings that
//   carry no buyout value (a documented minority of entries). Skipping means: not counted in
//   min / normal / max, not counted in auction_count, not counted in total_quantity. A buyout
//   of zero or less is treated the same way: no price signal, skip.
// - min:    the lowest observed buyout for the item.
// - normal: the MEDIAN of the per-auction buyout values for the item (standard median:
//   the middle value on an odd count, the average of the two middle values on an even count).
//   When the item has FEWER listings than MIN_LISTINGS_FOR_MEDIAN (default: 10 listings),
//   the median is considered unstable and normal falls back to a 10 percent TRIMMED MEAN:
//   sort the values, drop the lowest 10 percent and the highest 10 percent, average the rest.
// - max:    the highest observed buyout. NOTE: max includes junk listings (single wildly
//   overpriced listings), so it reads high on illiquid items. The chart series that shows by
//   default (min, normal, and whether max is on) is controlled by the chartShowMaxDefault
//   setting; a later settings toggle can switch the series shown without touching this math.
// - total_quantity: the sum of the quantity field across the counted entries.
// - auction_count:  the number of counted entries (used by pages to show market depth).

const MIN_LISTINGS_FOR_MEDIAN = 10;   // below this listing count, normal uses the trimmed mean
const TRIM_FRACTION = 0.1;            // 10 percent trimmed on each side for the fallback mean

// Depth capture thresholds (package C2): the distribution exists only when listings are
// numerous enough to shape ~16 quantile buckets.
const DISTRIBUTION_BUCKET_COUNT = 16;
const DISTRIBUTION_MIN_ENTRIES = 8;

// About 16 equal-listing-count (quantile) buckets across the item's buyout range:
// each bucket carries the price span it covers and the quantity inside, so the depth view
// can draw cumulative listings vs price. Same skip rules as the price computation
// (buyout-bearing entries only). Returns Map itemId -> { low, high, buckets: [{lo,hi,qty}] }.
function computeListingDistributions(entries) {
  const byItem = new Map();
  if (!Array.isArray(entries)) return byItem;

  for (const entry of entries) {
    const itemId = entry && entry.item && entry.item.id;
    const buyout = entry ? entry.buyout : undefined;
    if (!Number.isInteger(itemId) || !Number.isFinite(Number(buyout)) || Number(buyout) <= 0) continue;
    const price = Math.floor(Number(buyout));
    const quantity = Number.isFinite(Number(entry.quantity)) ? Math.max(0, Math.floor(Number(entry.quantity))) : 1;
    let bucket = byItem.get(itemId);
    if (!bucket) {
      bucket = [];
      byItem.set(itemId, bucket);
    }
    bucket.push({ price, quantity });
  }

  const result = new Map();
  for (const [itemId, rows] of byItem) {
    if (rows.length < DISTRIBUTION_MIN_ENTRIES) continue;
    rows.sort((a, b) => a.price - b.price);
    const low = rows[0].price;
    const high = rows[rows.length - 1].price;
    const bucketCount = Math.min(DISTRIBUTION_BUCKET_COUNT, rows.length);
    const buckets = [];
    for (let k = 0; k < bucketCount; k += 1) {
      const start = Math.floor((k * rows.length) / bucketCount);
      const end = Math.max(start + 1, Math.floor(((k + 1) * rows.length) / bucketCount));
      let qty = 0;
      for (let i = start; i < end; i += 1) qty += rows[i].quantity;
      const first = rows[start];
      const last = rows[Math.min(end, rows.length) - 1];
      buckets.push({ lo: first.price, hi: last.price, qty });
    }
    // Buckets share edges when counts do not divide cleanly: widen each bucket's hi to the
    // next bucket's lo so the price axis stays continuous for the depth view.
    for (let k = 0; k < buckets.length - 1; k += 1) {
      buckets[k].hi = Math.max(buckets[k].hi, buckets[k + 1].lo);
    }
    result.set(itemId, { low, high, buckets });
  }
  return result;
}

function median(sortedValues) {
  const n = sortedValues.length;
  if (n === 0) return null;
  if (n === 1) return sortedValues[0];
  const half = Math.floor(n / 2);
  if (n % 2 === 1) return sortedValues[half];
  return (sortedValues[half - 1] + sortedValues[half]) / 2;
}

function trimmedMean(sortedValues) {
  const n = sortedValues.length;
  if (n === 0) return null;
  if (n === 1) return sortedValues[0];
  const trim = Math.floor(n * TRIM_FRACTION);
  const from = trim;
  const to = n - trim;
  if (to - from < 1) {
    // Tiny list: trimming everything returns no window, keep the plain mean.
    const sum = sortedValues.reduce((acc, v) => acc + v, 0);
    return sum / n;
  }
  let sum = 0;
  for (let i = from; i < to; i += 1) sum += sortedValues[i];
  return sum / (to - from);
}

// Returns a Map keyed by item id: { min, normal, max, totalQuantity, auctionCount }.
// Prices are null only when an item had zero counted entries (all bid-only), which callers
// treat as "no value this pull" (no snapshot row is stored for such items).
function computeHousePrices(entries) {
  const byItem = new Map();
  if (!Array.isArray(entries)) return byItem;

  for (const entry of entries) {
    const itemId = entry && entry.item && entry.item.id;
    const buyout = entry ? entry.buyout : undefined;
    if (!Number.isInteger(itemId) || !Number.isFinite(Number(buyout)) || Number(buyout) <= 0) {
      // Bid-only or otherwise buyout-less entry: skipped per the rules above.
      continue;
    }
    const price = Math.floor(Number(buyout));
    const quantity = Number.isFinite(Number(entry.quantity)) ? Math.max(0, Math.floor(Number(entry.quantity))) : 1;

    let bucket = byItem.get(itemId);
    if (!bucket) {
      bucket = { values: [], quantitySum: 0, count: 0 };
      byItem.set(itemId, bucket);
    }
    bucket.values.push(price);
    bucket.quantitySum += quantity;
    bucket.count += 1;
  }

  const result = new Map();
  for (const [itemId, bucket] of byItem) {
    const values = bucket.values.slice().sort((a, b) => a - b);
    let normal;
    if (values.length < MIN_LISTINGS_FOR_MEDIAN) {
      normal = trimmedMean(values);
    } else {
      normal = median(values);
    }
    result.set(itemId, {
      min: values[0],
      normal: Math.round(normal),
      max: values[values.length - 1],
      totalQuantity: bucket.quantitySum,
      auctionCount: bucket.count
    });
  }
  return result;
}

module.exports = { computeHousePrices, computeListingDistributions, MIN_LISTINGS_FOR_MEDIAN, TRIM_FRACTION, DISTRIBUTION_BUCKET_COUNT, DISTRIBUTION_MIN_ENTRIES };
