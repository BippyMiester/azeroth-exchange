'use strict';

// In-process poller (no system cron, no external scheduler).
//
// Behavior:
// - With credentials configured and pollEnabled true: polls every unique discovered house id
//   once per interval (default hourly), staggered a few minutes apart, one house pull at a
//   time (strictly serialized; never two house pulls in flight). 15 to 20 requests per cycle
//   plus bounded metadata pacing sits far inside the documented 36,000 requests per hour limit.
// - Without credentials: the poller stays PAUSED and logs the unconfigured state (once per
//   state change). Harmless by design; no Blizzard calls happen unconfigured.
// - A settings page toggle (pollEnabled in settings.json) pauses or resumes; the next 30
//   second tick observes it, and an in-flight cycle also breaks early when paused.
// - Every pull writes a pull_log row (status, bytes, entries, route form, notes).
// - Unknown item ids from each pull are enqueued for background metadata catch-up.

const { computeHousePrices, computeListingDistributions } = require('./price');
const { sourceLabelForHouse } = require('./sources');

const TICK_MS = 30000;                  // idle observation cadence
const BACKGROUND_DRAIN_MS = 6000;       // continuous metadata catch-up cadence
const BACKGROUND_DRAIN_BUDGET = 30;     // ids per background drain tick (6 in flight max)
const STALE_LOOKUP_SWEEP_LIMIT = 100;   // retried negatively cached lookups per sweep
const SWEEP_INTERVAL_SECONDS = 3600;    // daily-cache retries sweep hourly, 100 per sweep
const CLASS_SYNC_INTERVAL_SECONDS = 24 * 3600;
const ID_EXISTENCE_CHUNK = 400;         // chunk size for item existence checks per pull

// THE PSEUDO ENTITY RULE (documented once, from the 2026-12-20 live dump inspection):
// Caged pet auction entries are pseudo entities: the item id is a cage template and every
// listing is a different pet, so they must not be aggregated into one priced catalog item,
// and the item endpoint is never called for them. Grounded in the live audit of house 119
// (42,214 entries: the failed-lookup modifier histogram carried type 28 only, zero pet
// markers): detection is modifier type 14 (pet level) plus the retail-era cage base id
// 82800 as a defensive secondary match (zero live hits either way so far). The species id
// rides modifier type 3 when present; display falls back to Pet (id <cage id>).
const PSEUDO_CAGE_BASE_ID = 82800;

function classifyEntries(entries) {
  const regular = [];
  const pseudoRows = [];
  for (const e of entries) {
    if (!e || !e.item || !Number.isInteger(e.item.id)) {
      regular.push(e);
      continue;
    }
    const modifiers = Array.isArray(e.item.modifiers) ? e.item.modifiers : [];
    const petLevel = modifiers.find((m) => Number.isFinite(Number(m && m.type)) && Number(m.type) === 14);
    const speciesMod = modifiers.find((m) => Number.isFinite(Number(m && m.type)) && Number(m.type) === 3);
    if (petLevel || e.item.id === PSEUDO_CAGE_BASE_ID) {
      pseudoRows.push({
        itemId: e.item.id,
        species: speciesMod && Number.isInteger(Number(speciesMod.value)) ? Number(speciesMod.value) : null
      });
    } else {
      regular.push(e);
    }
  }
  return { regular, pseudoRows };
}

function createPoller({ db, client, settingsStore, log }) {
  let timer = null;
  let queueTimer = null;
  let busy = false;
  let drainBusy = false;
  let nextRunAt = 0;
  let lastLoggedState = '';
  let lastClassSyncAt = 0;
  let lastSweepAt = 0;
  let drainLogCounter = 0;
  let startedAtSec = Math.floor(Date.now() / 1000);

  // Observability (package B): a small event ring and per-queue stats. Purely additive:
  // counters and text snapshots only, zero change to cadence or data semantics.
  const events = [];
  function pushEvent(kind, text) {
    events.push({ at: Math.floor(Date.now() / 1000), kind, text: String(text || '') });
    if (events.length > 120) events.splice(0, events.length - 120);
  }

  const houseStats = {
    state: 'idle',
    depth: 0,
    inFlight: 0,
    completed: 0,
    errors: 0,
    lastActionAtSec: null,
    lastActionText: 'not started yet'
  };

  const itemStats = {
    state: 'idle',
    depth: 0,
    inFlight: 0,
    lastActionAtSec: null,
    lastActionText: ''
  };

  // Per-source schedule memory: the cycle pulls houses in ascending id order with a fixed
  // stagger, so next scheduled pull per source derives from the last cycle's start time.
  let lastCycle = { startSec: 0, staggerMs: 0, houseIds: [] };

  function scheduleForHouse(houseId) {
    const { startSec, staggerMs, houseIds } = lastCycle;
    if (!staggerMs || houseIds.length === 0) return null;
    const index = houseIds.indexOf(Number(houseId));
    if (index === -1) return null;
    const cycleStart = startSec || Math.floor(nextRunAt / 1000);
    let slot = cycleStart + Math.floor((index * staggerMs) / 1000);
    const now = Math.floor(Date.now() / 1000);
    const intervalSec = settingsStore.get().pollIntervalMinutes * 60;
    while (slot <= now) slot += intervalSec;
    return slot;
  }

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  function logStateOnce(state, message) {
    if (lastLoggedState !== state) {
      lastLoggedState = state;
      log('info', message);
    }
  }

  async function tick() {
    if (busy) return;
    busy = true;
    try {
      const s = settingsStore.get();
      if (!client.isConfigured()) {
        logStateOnce('unconfigured', 'poller: credentials not configured, staying paused (set AZEROTH_CLIENT_ID and AZEROTH_CLIENT_SECRET to enable polling)');
        houseStats.state = 'idle';
        houseStats.lastActionText = 'waiting for credentials';
        return;
      }
      if (!s.pollEnabled) {
        logStateOnce('paused', 'poller: paused by the settings toggle (pollEnabled false in settings.json)');
        houseStats.state = 'paused';
        houseStats.lastActionText = 'paused by the settings toggle';
        pushEvent('queue', 'house pull queue paused by the settings toggle');
        return;
      }
      logStateOnce('scheduled', `poller: enabled, region ${s.region}, interval ${s.pollIntervalMinutes} min`);
      if (houseStats.state === 'paused') pushEvent('queue', 'house pull queue resumed by the settings toggle');
      const now = Date.now();
      if (now < nextRunAt) {
        if (houseStats.state !== 'backoff') houseStats.state = 'idle';
        return;
      }
      nextRunAt = now + s.pollIntervalMinutes * 60000;
      await runCycle(s);
    } finally {
      busy = false;
    }
  }

  async function runCycle(s) {
    const cycleStart = Date.now();

    // Class sync: once per day, before the pulls (needs only static data plus token).
    if (Date.now() / 1000 - lastClassSyncAt > CLASS_SYNC_INTERVAL_SECONDS) {
      try {
        const result = await client.syncItemClasses();
        lastClassSyncAt = Date.now() / 1000;
        log('info', `poller: class sync ok (${result.classes} classes, ${result.subclasses} subclasses)`);
        pushEvent('sync', `class tree synced: ${result.classes} classes, ${result.subclasses} subclasses`);
      } catch (err) {
        if (err && err.unconfigured) throw err;
        log('warn', `poller: class sync failed (${err.name || 'error'}: ${err.message || 'no message'}, status ${err.status || 'none'}); continuing with pulls`);
      }
    }

    // Discovery: one house index call per configured ruleset, deduped to unique house ids.
    const houseIds = await client.discoverHouses();
    log('info', `poller: discovery found ${houseIds.length} unique houses in region ${s.region}`);
    pushEvent('discovery', `house index discovery: ${houseIds.length} unique sources (region ${s.region})`);
    if (houseIds.length === 0) {
      log('warn', 'poller: no houses discovered this cycle; skipping pulls');
      return;
    }
    // Stagger: spread the pulls across the interval, a few minutes apart, never less than
    // a minute between houses. The metadata catch-up queue is drained continuously by its
    // own background loop, so pulls and naming overlap freely.
    const intervalMs = s.pollIntervalMinutes * 60000;
    const staggerMs = Math.max(60000, Math.floor(intervalMs / (houseIds.length + 1)));
    lastCycle = { startSec: Math.floor(Date.now() / 1000), staggerMs, houseIds: houseIds.slice() };
    houseStats.state = 'running';
    houseStats.depth = houseIds.length;
    houseStats.inFlight = 1;
    pushEvent('queue', `new cycle: ${houseIds.length} sources scheduled this cycle`);

    for (let i = 0; i < houseIds.length; i += 1) {
      // An in-flight cycle breaks early when the owner pauses or removes credentials.
      const current = settingsStore.get();
      if (!current.pollEnabled) {
        log('info', 'poller: paused mid-cycle by the settings toggle; stopping pulls gracefully');
        break;
      }
      if (!client.isConfigured()) {
        log('info', 'poller: credentials disappeared mid-cycle; stopping pulls gracefully');
        break;
      }

      houseStats.lastActionAtSec = Math.floor(Date.now() / 1000);
      houseStats.lastActionText = `pulling ${sourceLabelForHouse(houseIds[i])} (region ${s.region})`;
      await pullHouseOnce(houseIds[i], s.region);
      houseStats.depth = Math.max(0, houseIds.length - (i + 1));

      if (i < houseIds.length - 1) await sleep(staggerMs);
    }

    houseStats.inFlight = 0;
    houseStats.state = 'idle';
    houseStats.lastActionText = `cycle done (${houseIds.length} sources)`;
    log('info', `poller: cycle done in ${Math.round((Date.now() - cycleStart) / 1000)}s (${houseIds.length} houses, next in ${s.pollIntervalMinutes} min)`);
  }

  // One house pull: fetch the dump, compute prices, store one snapshot row per item, log it.
  async function pullHouseOnce(houseId, reg) {
    const startedAt = Math.floor(Date.now() / 1000);
    const pulled = await client.pullHouse(houseId);
    const finishedAt = Math.floor(Date.now() / 1000);
    const forms = settingsStore.get().routeForms || {};
    const routeForm = forms[reg] ? forms[reg] : 'index';

    if (pulled.status !== 200) {
      // 304 (no-op pull, zero entries) and every other non-200 state both land in pull_log.
      const notes = pulled.status === 304
        ? 'not modified since the previous pull (304 no-op, zero entries)'
        : (pulled.errorName ? `pull error: ${pulled.errorName}` : 'house dump unavailable this cycle');
      db.prepare(`
        INSERT INTO pull_log (house_id, region, pull_kind, started_at, finished_at, http_status, bytes, entries, route_form, notes)
        VALUES (?, ?, 'house', ?, ?, ?, ?, 0, ?, ?)
      `).run(houseId, reg, startedAt, finishedAt, pulled.status || null, pulled.bytes || 0, routeForm, notes);
      log(pulled.status === 304 ? 'info' : 'warn', `poller: house ${houseId} pull ended with status ${pulled.status}`);
      if (pulled.status === 304) {
        houseStats.completed += 1;
        houseStats.lastActionAtSec = finishedAt;
        houseStats.lastActionText = `${sourceLabelForHouse(houseId)} answered 304 (nothing changed): no-op, still counted`;
        pushEvent('pull', `${sourceLabelForHouse(houseId)}: 304 not-modified, zero entries (no-op)`);
      } else {
        houseStats.errors += 1;
        houseStats.lastActionAtSec = finishedAt;
        houseStats.lastActionText = `${sourceLabelForHouse(houseId)} pull failed (http ${pulled.status || 'none'})`;
        pushEvent('pull-error', `${sourceLabelForHouse(houseId)}: pull failed with http ${pulled.status || 'none'}`);
      }
      return;
    }

    const { regular, pseudoRows } = classifyEntries(pulled.auctions);
    const prices = computeHousePrices(regular);
    const distributions = computeListingDistributions(regular);
    const fetchedAtUtc = Math.floor(Date.now() / 1000);
    const itemIds = [];
    let storedRows = 0;
    let storedDistributions = 0;
    let pseudoKinds = 0;

    // Pseudo entities land in the kinds table only (never fetched, never priced additively).
    if (pseudoRows.length > 0) {
      const regNow = region();
      const kindUpsert = db.prepare(`
        INSERT INTO item_kinds (region, item_id, kind, detail, detected_at)
        VALUES (?, ?, 'pet-cage', ?, ?)
        ON CONFLICT (region, item_id) DO UPDATE SET
          detail = COALESCE(excluded.detail, item_kinds.detail),
          detected_at = excluded.detected_at
      `);
      const seenKinds = new Set();
      const writeKinds = db.transaction(() => {
        for (const p of pseudoRows) {
          if (seenKinds.has(p.itemId)) continue;
          seenKinds.add(p.itemId);
          kindUpsert.run(regNow, p.itemId, p.species, Math.floor(Date.now() / 1000));
          pseudoKinds += 1;
        }
      });
      writeKinds();
      if (log) log('info', `poller: house ${houseId} carried ${pseudoKinds} caged pet pseudo entit(ies): recorded in item_kinds, excluded from pricing`);
    }

    // Cache the fresh Last-Modified of this exact endpoint so the NEXT pull can be
    // conditional (If-Modified-Since); 304 no-op pulls are the intended happy path after it.
    if (pulled.lastModified) {
      db.prepare('UPDATE houses SET last_modified_header = ? WHERE house_id = ? AND region = ?')
        .run(pulled.lastModified, houseId, reg);
    }

    const insertBatch = db.transaction(() => {
      const insert = db.prepare(`
        INSERT OR IGNORE INTO auction_snapshots
          (house_id, fetched_at_utc, item_id, min_copper, normal_copper, max_copper, total_quantity, auction_count)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `);
      for (const [itemId, p] of prices) {
        insert.run(houseId, fetchedAtUtc, itemId, p.min, p.normal, p.max, p.totalQuantity, p.auctionCount);
        storedRows += 1;
        itemIds.push(itemId);
      }
    });
    insertBatch();

    // Depth capture (package C2): quantile buckets per qualifying item, additive only.
    if (distributions.size > 0) {
      const insertDist = db.prepare(`
        INSERT OR IGNORE INTO listing_distributions
          (house_id, fetched_at_utc, item_id, bucket_count, range_low_copper, range_high_copper, buckets_json)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `);
      const writeDists = db.transaction(() => {
        for (const [itemId, dist] of distributions) {
          const ok = insertDist.run(
            houseId, fetchedAtUtc, itemId, dist.buckets.length, dist.low, dist.high,
            JSON.stringify({ buckets: dist.buckets })
          );
          storedDistributions += ok.changes;
        }
      });
      writeDists();
    }

    // Queue the item ids this dump touched that have no synced item row yet (background
    // catch-up drains the queue continuously; the freshness re-check means known ids cost
    // nothing). Pseudo ids are excluded by design: prices never contained them.
    for (let i = 0; i < itemIds.length; i += ID_EXISTENCE_CHUNK) {
      const chunk = itemIds.slice(i, i + ID_EXISTENCE_CHUNK);
      const known = new Set(
        db.prepare(`SELECT id FROM items WHERE region = ? AND id IN (${chunk.map(() => '?').join(', ')})`)
          .all(reg, ...chunk)
          .map((row) => row.id)
      );
      client.enqueueItemIds(chunk.filter((id) => !known.has(id)));
    }

    db.prepare(`
      INSERT INTO pull_log (house_id, region, pull_kind, started_at, finished_at, http_status, bytes, entries, route_form, notes)
      VALUES (?, ?, 'house', ?, ?, ?, ?, ?, ?, ?)
    `).run(houseId, reg, startedAt, finishedAt, 200, pulled.bytes, pulled.auctions.length, routeForm,
      `stored ${storedRows} item snapshot(s), ${storedDistributions} depth capture(s), ${pulled.auctions.length} raw entr(ies), ${pseudoKinds} pseudo ent(ies) skipped`);

    log('info', `poller: house ${houseId} pull stored ${storedRows} snapshot row(s), ${storedDistributions} depth distribution(s) from ${pulled.auctions.length} entr(ies) in ${pulled.ms} ms`);
    houseStats.completed += 1;
    houseStats.lastActionAtSec = Math.floor(Date.now() / 1000);
    houseStats.lastActionText = `${sourceLabelForHouse(houseId)} pulled: ${pulled.auctions.length} entr(ies), ${storedRows} snapshot row(s)`;
    pushEvent('pull', `${sourceLabelForHouse(houseId)}: pull complete, ${pulled.auctions.length} entr(ies), ${(pulled.bytes / 1024 / 1024).toFixed(1)} MB in payload, ${storedRows} snapshot row(s)`);
  }

  // Continuous background metadata catch-up: bounded pool, priority lane for page-visible
  // ids, negative cache respected. Runs between and across cycles for as long as the app
  // is configured and the poll toggle is on.
  async function queueTick() {
    if (drainBusy) return;
    drainBusy = true;
    try {
      if (!client.isConfigured() || !settingsStore.get().pollEnabled) {
        itemStats.state = 'paused';
        return;
      }
      if (client.queueSize() === 0) {
        itemStats.state = 'idle';
        if (itemStats.lastActionText === '' || itemStats.lastActionText.startsWith('catch-up idling')) {
          itemStats.lastActionText = `catch-up idling: ${client.queueSize()} ids queued`;
        }
        return;
      }
      itemStats.state = 'running';
      itemStats.depth = client.queueSize();
      itemStats.inFlight = client.inflightLookups();
      const drain = await client.drainItemQueue({
        budget: BACKGROUND_DRAIN_BUDGET,
        shouldStop: () => (!client.isConfigured() || !settingsStore.get().pollEnabled)
      });
      if (drain.processed > 0) {
        drainLogCounter += drain.processed;
        itemStats.lastActionAtSec = Math.floor(Date.now() / 1000);
        itemStats.lastActionText = `checked ${drain.processed} id(s) this tick: ${client.metadataCounters().fetchedNamed} named since start, ${drain.remaining} still queued`;
        if (drainLogCounter >= 200) {
          drainLogCounter = 0;
          log('info', `poller: metadata catch-up working (${drain.fetched} fetched, ${drain.failed} without a record in the last batch, ${drain.remaining} ids still queued)`);
        }
      }
    } finally {
      drainBusy = false;
    }
  }

  function sweepTick() {
    if (!client.isConfigured() || !settingsStore.get().pollEnabled) return;
    const now = Math.floor(Date.now() / 1000);
    if (now - lastSweepAt < SWEEP_INTERVAL_SECONDS) return;
    lastSweepAt = now;
    try {
      const swept = client.enqueueStaleFailedLookups(STALE_LOOKUP_SWEEP_LIMIT);
      if (swept > 0) log('info', `poller: requeued ${swept} negatively cached item lookups for the daily retry`);
    } catch (err) {
      log('warn', `poller: stale lookup sweep failed (${err.name || 'error'})`);
    }
  }

  function start() {
    if (timer) return;
    log('info', 'poller: starting (in-process scheduler, no system cron)');
    client.setEventSink((kind, text) => {
      pushEvent(kind, text);
      if (kind === '429') itemStats.lastActionText = 'rate limited: bounded backoff, then one retry';
      if (kind === '401') itemStats.lastActionText = 'token refreshed after a 401';
    });
    timer = setInterval(() => {
      tick().catch((err) => {
        if (!(err && err.unconfigured)) {
          log('error', `poller: unexpected tick error: ${err.name || 'error'}: ${err.message || ''}`.trim());
        }
      });
    }, TICK_MS);
    queueTimer = setInterval(() => {
      queueTick().catch((err) => {
        log('warn', `poller: metadata catch-up loop error (${err.name || 'error'}: ${err.message || ''})`);
      });
    }, BACKGROUND_DRAIN_MS);
    // First tick runs immediately for a friendly startup log and a fast first cycle.
    setImmediate(() => {
      tick().catch((err) => {
        if (!(err && err.unconfigured)) log('error', `poller: unexpected first-tick error: ${err.name || 'error'}: ${err.message || ''} ${err.stack ? String(err.stack).split('\n')[1] || '' : ''}`.trim());
      });
    });
  }

  function stop() {
    if (timer) clearInterval(timer);
    timer = null;
    if (queueTimer) clearInterval(queueTimer);
    queueTimer = null;
    client.clearItemQueue();
  }

  // Status page summary.
  function summary() {
    const s = settingsStore.get();
    if (!client.isConfigured()) return { state: 'idle-unconfigured', queueSize: client.queueSize() };
    if (!s.pollEnabled) return { state: 'paused', queueSize: client.queueSize() };
    if (busy) return { state: 'running', queueSize: client.queueSize() };
    return {
      state: 'scheduled',
      nextRunSecondsLeft: Math.max(0, Math.round((nextRunAt - Date.now()) / 1000)),
      queueSize: client.queueSize()
    };
  }

  // Coverage sweep progress (package B renders the tile; data lives here now).
  function sweepProgress() {
    const s = settingsStore.get();
    const scheduled = db.prepare('SELECT COUNT(*) AS n FROM houses WHERE region = ?').get(s.region).n;
    const windowStart = Math.floor(Date.now() / 1000) - s.pollIntervalMinutes * 2 * 60;
    const pulledRows = db.prepare(`
      SELECT house_id, MAX(started_at) AS last_at, COUNT(*) AS pull_rows, SUM(entries) AS entries
      FROM pull_log
      WHERE pull_kind = 'house' AND region = ? AND http_status = 200 AND started_at >= ?
      GROUP BY house_id ORDER BY house_id
    `).all(s.region, windowStart);
    const pulled = pulledRows.length;
    return { scheduled, pulled, windowStart, perHouse: pulledRows };
  }

  // Observability snapshot for the status page (package B): queues, events, schedule.
  function getObservability() {
    const counters = client.metadataCounters();
    const backoffActive = counters.backoffActiveMs > 0;
    const house = { ...houseStats };
    if (house.state === 'running' && backoffActive) house.state = 'backoff';
    const items = {
      state: (itemStats.state === 'running' && backoffActive) ? 'backoff' : itemStats.state,
      depth: client.queueSize(),
      inFlight: client.inflightLookups(),
      completed: counters.fetchedNamed,
      errors: counters.failed,
      rateLimited: counters.rateLimited,
      backoffActiveMs: counters.backoffActiveMs,
      lastActionAtSec: itemStats.lastActionAtSec,
      lastActionText: itemStats.lastActionText
    };
    return {
      startedAtSec,
      events: events.slice(-40).reverse(),
      house,
      items,
      backoffActiveMs: counters.backoffActiveMs,
      scheduleForHouse
    };
  }

  return { start, stop, tick, summary, sweepProgress, getObservability, pushEvent };
}

module.exports = { createPoller };
