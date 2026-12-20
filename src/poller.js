'use strict';

// In-process poller (no system cron, no external scheduler).
//
// Behavior:
// - The poll plan is the settings download matrix (src/markets.js law): exactly the
//   enabled markets (region|ruleset|faction) are polled, one pull per interval, staggered
//   a few minutes apart, strictly serialized (never two house pulls in flight).
// - Settings saves drive the plan LIVE: a new cycle is scheduled immediately after a plan
//   change, the per-pull loop re-reads the settings every pull (removed markets are
//   skipped mid-cycle, newly enabled markets join the running cycle), no restart ever.
// - Newly enabled markets in a region whose mapping is unknown run that region's own
//   auction index discovery first; the (ruleset, faction) to house-id mapping derived
//   from the region's index is persisted additively into settings.marketHouseMap.
//   Markets whose mapping cannot be derived are simply not polled (no guessed ids).
// - Without credentials: the poller stays PAUSED and logs the unconfigured state (once
//   per state change). Harmless by design; no Blizzard calls happen unconfigured.
// - A settings toggle (pollEnabled) pauses or resumes; the next 30 second tick observes
//   it, and an in-flight cycle also breaks early when paused.
// - Every pull writes a pull_log row (status, bytes, entries, route form, notes).
// - After each pull cycle, and on each settings save, the retention sweep runs when the
//   retention setting is a number (src/housekeeping.js owns the deletion counts).
// - Unknown item ids from each pull are enqueued for background metadata catch-up (the
//   configured region only: the catch-up queue is single region until a later pass makes
//   it region aware, so other regions' pulls defer naming rather than mis-namespace it).

const { computeHousePrices, computeListingDistributions } = require('./price');
const { sourceLabelForHouse } = require('./sources');
const {
  parseMarketKey,
  marketLabel,
  usHouseForMarket,
  deriveRegionHouseMap,
  houseMapFragmentFromDecode
} = require('./markets');

const TICK_MS = 30000;                  // idle observation cadence
const BACKGROUND_DRAIN_MS = 6000;       // continuous metadata catch-up cadence
const BACKGROUND_DRAIN_BUDGET = 30;     // ids per background drain tick (6 in flight max)
const STALE_LOOKUP_SWEEP_LIMIT = 100;   // retried negatively cached lookups per sweep
const SWEEP_INTERVAL_SECONDS = 3600;    // daily-cache retries sweep hourly, 100 per sweep
const CLASS_SYNC_INTERVAL_SECONDS = 24 * 3600;
const ID_EXISTENCE_CHUNK = 400;         // chunk size for item existence checks per pull
const CYCLE_ITERATION_CAP = 64;         // safety cap: max pulls per cycle (plan is <= 32)
const REGION_DISCOVERY_BACKOFF_MS = 10 * 60000;   // retry a failed region mapping after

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

function createPoller({ db, client, settingsStore, housekeeping, log }) {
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

  // The market plan (phase 2): per-pull plan memory. lastPlan.order holds the keys in
  // actual pull order this cycle (joiners appended), so scheduleForMarketKey mirrors
  // reality; lastEnabledKeys is the change-detection snapshot for notifyPlanChanged.
  let lastPlan = { startSec: 0, staggerMs: 0, order: [] };
  let lastEnabledKeys = null;
  const regionDiscoveryBackoff = new Map();   // region -> not-before epoch ms

  function enabledMarketsNow() {
    const s = settingsStore.get();
    return Array.isArray(s.markets) ? s.markets.slice() : [];
  }

  // Resolve one market key to its poll entry: the persisted mapping first, the grounded
  // US decode second (belt and braces for a partially seeded or hand-edited map).
  function resolveMarketEntry(key) {
    const parsed = parseMarketKey(key);
    if (!parsed) return null;
    const s = settingsStore.get();
    const mapped = s.marketHouseMap && s.marketHouseMap[key];
    const fromMap = Number.isInteger(mapped) && mapped > 0 ? mapped : null;
    const fromDecode = fromMap !== null ? null : usHouseForMarket(parsed.region, parsed.rulesetId, parsed.faction);
    const houseId = fromMap !== null ? fromMap : fromDecode;
    return {
      key,
      parsed,
      label: marketLabel(key),
      region: parsed.region,
      houseId: Number.isInteger(houseId) && houseId > 0 ? houseId : null
    };
  }

  function planEntrySort(a, b) {
    if (a.region !== b.region) return a.region < b.region ? -1 : 1;
    if (a.parsed.rulesetId !== b.parsed.rulesetId) return a.parsed.rulesetId - b.parsed.rulesetId;
    return a.parsed.faction < b.parsed.faction ? -1 : 1;
  }

  function buildPullList(settingsSnapshot) {
    const keys = Array.isArray(settingsSnapshot.markets) ? settingsSnapshot.markets : [];
    const entries = keys.map(resolveMarketEntry).filter(Boolean);
    entries.sort(planEntrySort);
    return entries;
  }

  // Discovery-on-demand: for every planned market whose house id is not yet known, run
  // that region's own auction index discovery ONCE, derive the (ruleset, faction) to id
  // mapping from the id set, persist the learned ids additively into marketHouseMap, and
  // fill the plan entries. A region whose shape refuses the documented layout is backed
  // off for ten minutes and its markets are simply not polled this cycle.
  async function ensurePlanResolved(entries) {
    const pendingByRegion = new Map();
    for (const entry of entries) {
      if (entry.houseId !== null) continue;
      if (!pendingByRegion.has(entry.region)) pendingByRegion.set(entry.region, entry);
    }
    for (const [reg, probe] of pendingByRegion) {
      const backoffUntil = regionDiscoveryBackoff.get(reg) || 0;
      if (Date.now() < backoffUntil) {
        if (log) log('info', `poller: region ${reg} mapping in backoff, its markets stay unplanned this cycle`);
        pushEvent('plan', `region ${reg}: mapping deferred (backoff), markets unplanned`);
        continue;
      }
      try {
        const index = await client.fetchRulesetIndex(reg, probe.parsed.rulesetId);
        if (!index.ok || !Array.isArray(index.ids) || index.ids.length === 0) {
          regionDiscoveryBackoff.set(reg, Date.now() + REGION_DISCOVERY_BACKOFF_MS);
          pushEvent('discovery', `region ${reg}: house index unavailable, mapping deferred`);
          continue;
        }
        const derived = deriveRegionHouseMap(reg, index.ids);
        if (!derived.ok) {
          regionDiscoveryBackoff.set(reg, Date.now() + REGION_DISCOVERY_BACKOFF_MS);
          pushEvent('discovery-error', `region ${reg}: mapping refused (${derived.reason})`);
          log('warn', `poller: region ${reg} mapping refused: ${derived.reason}`);
          continue;
        }
        const fragment = houseMapFragmentFromDecode(reg, derived.entries);
        settingsStore.save({ marketHouseMap: fragment });
        let filled = 0;
        for (const [key, houseId] of Object.entries(fragment)) {
          const target = entries.find((e) => e.key === key);
          if (target && target.houseId === null) {
            target.houseId = houseId;
            filled += 1;
          }
        }
        pushEvent('discovery', `region ${reg}: ${Object.keys(fragment).length} market mapping(s) learned and persisted (${filled} planned)`);
      } catch (err) {
        if (err && err.unconfigured) throw err;
        regionDiscoveryBackoff.set(reg, Date.now() + REGION_DISCOVERY_BACKOFF_MS);
        pushEvent('discovery-error', `region ${reg} discovery failed: ${err.name || 'error'}`);
      }
    }
    return entries;
  }

  // The live plan-update hook: called after each settings save. Compares the enabled
  // market set and, when it changed, immediately reschedules the cycle so joiners and
  // removals take effect without a restart (the next 30 second tick starts the cycle).
  function notifyPlanChanged() {
    const keys = enabledMarketsNow();
    const before = lastEnabledKeys;
    lastEnabledKeys = keys;
    if (before === null) return false;
    const beforeSet = new Set(before);
    const afterSet = new Set(keys);
    const added = keys.filter((k) => !beforeSet.has(k));
    const removed = before.filter((k) => !afterSet.has(k));
    if (added.length === 0 && removed.length === 0) {
      if (log) log('info', 'poller: settings saved, plan unchanged');
      return false;
    }
    pushEvent('plan', `matrix plan changed: ${keys.length} enabled, added ${added.length > 0 ? added.join(', ') : 'none'}, removed ${removed.length > 0 ? removed.join(', ') : 'none'}`);
    log('info', `poller: plan changed (+${added.length} -${removed.length}); the next cycle starts immediately to apply it`);
    nextRunAt = 0;
    return true;
  }

  function scheduleForMarketKey(key) {
    const { startSec, staggerMs, order } = lastPlan;
    if (!staggerMs || order.length === 0) return null;
    const index = order.indexOf(key);
    if (index === -1) return null;
    let slot = (startSec || Math.floor(nextRunAt / 1000)) + Math.floor((index * staggerMs) / 1000);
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
      const onPlan = enabledMarketsNow().length;
      logStateOnce('scheduled', `poller: enabled, interval ${s.pollIntervalMinutes} min, ${onPlan} market(s) on the download plan`);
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

    // The plan-driven pull loop. The settings are re-read BEFORE EVERY pull, so a save
    // that enables markets joins the running cycle (discovery runs inline on first plan
    // sight) and a save that removes markets cancels their scheduled pulls immediately;
    // in-flight work of other sources is never interrupted mid-pull.
    const done = new Set();
    lastPlan = { startSec: Math.floor(cycleStart / 1000), staggerMs: 0, order: [] };
    let pulledCount = 0;
    let iterations = 0;

    houseStats.state = 'running';
    houseStats.inFlight = 1;

    try {
      while (iterations < CYCLE_ITERATION_CAP) {
        iterations += 1;
        const sNow = settingsStore.get();
        if (!sNow.pollEnabled) {
          log('info', 'poller: paused mid-cycle by the settings toggle; stopping pulls gracefully');
          break;
        }
        if (!client.isConfigured()) {
          log('info', 'poller: credentials disappeared mid-cycle; stopping pulls gracefully');
          break;
        }

        let list = await ensurePlanResolved(buildPullList(sNow));
        const next = list.find((e) => e.houseId !== null && !done.has(e.key));
        if (!next) break;

        done.add(next.key);
        if (!lastPlan.order.includes(next.key)) lastPlan.order.push(next.key);
        const intervalMs = Math.max(1, sNow.pollIntervalMinutes) * 60000;
        lastPlan.staggerMs = Math.max(60000, Math.floor(intervalMs / (Math.max(list.filter((e) => e.houseId !== null).length, 1) + 1)));

        houseStats.depth = Math.max(0, list.filter((e) => e.houseId !== null && !done.has(e.key)).length);
        houseStats.lastActionAtSec = Math.floor(Date.now() / 1000);
        houseStats.lastActionText = `pulling ${next.label}`;

        await pullHouseOnce(next, sNow);
        pulledCount += 1;

        // A save that happened mid-pull joins on the next loop pass (the list rebuilds
        // each iteration); the stagger pauses between pulls only while work remains.
        const remaining = list.some((e) => e.houseId !== null && !done.has(e.key));
        if (remaining) await sleep(lastPlan.staggerMs);
      }
    } finally {
      houseStats.inFlight = 0;
      houseStats.state = settingsStore.get().pollEnabled && client.isConfigured() ? 'idle' : 'paused';
      houseStats.lastActionText = `cycle done (${pulledCount} source(s) pulled this cycle)`;
      log('info', `poller: cycle done in ${Math.round((Date.now() - cycleStart) / 1000)}s (${pulledCount} market(s) pulled, next in ${s.pollIntervalMinutes} min)`);
    }

    // Retention housekeeping (deliverable 3): after each pull cycle, when retention is a
    // number, the sweep applies the configured window (a no-op when nothing qualifies).
    if (housekeeping) {
      try {
        housekeeping.runRetentionSweep();
      } catch (err) {
        log('warn', `poller: retention sweep failed (${err.name || 'error'}: ${err.message || ''})`);
      }
    }
  }

  // One market pull: fetch the dump from its region, compute prices, store one snapshot
  // row per item, log it. The label speaks the three coordinates; house ids stay inside.
  async function pullHouseOnce(entry, sNow) {
    const houseId = entry.houseId;
    const reg = entry.region;
    const label = entry.label || sourceLabelForHouse(houseId);
    const startedAt = Math.floor(Date.now() / 1000);
    const pulled = await client.pullHouse(houseId, reg);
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
      log(pulled.status === 304 ? 'info' : 'warn', `poller: ${label} pull ended with status ${pulled.status}`);
      if (pulled.status === 304) {
        houseStats.completed += 1;
        houseStats.lastActionAtSec = finishedAt;
        houseStats.lastActionText = `${label} answered 304 (nothing changed): no-op, still counted`;
        pushEvent('pull', `${label}: 304 not-modified, zero entries (no-op)`);
      } else {
        houseStats.errors += 1;
        houseStats.lastActionAtSec = finishedAt;
        houseStats.lastActionText = `${label} pull failed (http ${pulled.status || 'none'})`;
        pushEvent('pull-error', `${label}: pull failed with http ${pulled.status || 'none'}`);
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
      const regNow = sNow.region;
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
      if (log) log('info', `poller: ${label} carried ${pseudoKinds} caged pet pseudo entit(ies): recorded in item_kinds, excluded from pricing`);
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
          (house_id, fetched_at_utc, region, item_id, min_copper, normal_copper, max_copper, total_quantity, auction_count)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      for (const [itemId, p] of prices) {
        insert.run(houseId, fetchedAtUtc, reg, itemId, p.min, p.normal, p.max, p.totalQuantity, p.auctionCount);
        storedRows += 1;
        itemIds.push(itemId);
      }
    });
    insertBatch();

    // Depth capture (package C2): quantile buckets per qualifying item, additive only.
    if (distributions.size > 0) {
      const insertDist = db.prepare(`
        INSERT OR IGNORE INTO listing_distributions
          (house_id, fetched_at_utc, region, item_id, bucket_count, range_low_copper, range_high_copper, buckets_json)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `);
      const writeDists = db.transaction(() => {
        for (const [itemId, dist] of distributions) {
          const ok = insertDist.run(
            houseId, fetchedAtUtc, reg, itemId, dist.buckets.length, dist.low, dist.high,
            JSON.stringify({ buckets: dist.buckets })
          );
          storedDistributions += ok.changes;
        }
      });
      writeDists();
    }

    // Queue the item ids this dump touched that have no synced item row yet (background
    // catch-up drains the queue continuously; the freshness re-check means known ids cost
    // nothing). Pseudo ids are excluded by design: prices never contained them. The
    // catch-up queue is single region (the configured one): pulls from OTHER regions
    // defer naming until a region-aware queue lands, rather than mis-namespace the ids.
    if (reg === sNow.region) {
      for (let i = 0; i < itemIds.length; i += ID_EXISTENCE_CHUNK) {
        const chunk = itemIds.slice(i, i + ID_EXISTENCE_CHUNK);
        const known = new Set(
          db.prepare(`SELECT id FROM items WHERE region = ? AND id IN (${chunk.map(() => '?').join(', ')})`)
            .all(reg, ...chunk)
            .map((row) => row.id)
        );
        client.enqueueItemIds(chunk.filter((id) => !known.has(id)));
      }
    }

    db.prepare(`
      INSERT INTO pull_log (house_id, region, pull_kind, started_at, finished_at, http_status, bytes, entries, route_form, notes)
      VALUES (?, ?, 'house', ?, ?, ?, ?, ?, ?, ?)
    `).run(houseId, reg, startedAt, finishedAt, 200, pulled.bytes, pulled.auctions.length, routeForm,
      `stored ${storedRows} item snapshot(s), ${storedDistributions} depth capture(s), ${pulled.auctions.length} raw entr(ies), ${pseudoKinds} pseudo ent(ies) skipped`);

    log('info', `poller: ${label} (market ${entry.key}) pull stored ${storedRows} snapshot row(s), ${storedDistributions} depth distribution(s) from ${pulled.auctions.length} entr(ies) in ${pulled.ms} ms`);
    houseStats.completed += 1;
    houseStats.lastActionAtSec = Math.floor(Date.now() / 1000);
    houseStats.lastActionText = `${label} pulled: ${pulled.auctions.length} entr(ies), ${storedRows} snapshot row(s)`;
    pushEvent('pull', `${label}: pull complete, ${pulled.auctions.length} entr(ies), ${(pulled.bytes / 1024 / 1024).toFixed(1)} MB in payload, ${storedRows} snapshot row(s)`);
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
    lastEnabledKeys = enabledMarketsNow();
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

  // Coverage sweep progress (the status page renders the tile; plan based now):
  // scheduled = enabled markets with a mapped house id, pulled = those pulled in window.
  // Keys are (house_id, region) pairs: the shared house id band across regions makes the
  // region part of the pair mandatory.
  function sweepProgress() {
    const s = settingsStore.get();
    const windowStart = Math.floor(Date.now() / 1000) - s.pollIntervalMinutes * 2 * 60;
    const list = buildPullList(s).filter((e) => e.houseId !== null);
    const scheduled = list.length;
    const perSource = [];
    const pullRow = db.prepare(`
      SELECT MAX(p.started_at) AS last_at, COUNT(*) AS pull_rows, COALESCE(SUM(p.entries), 0) AS entries
      FROM pull_log p
      WHERE p.pull_kind = 'house' AND p.http_status = 200 AND p.started_at >= ?
        AND p.house_id = ? AND p.region = ?
    `);
    for (const entry of list) {
      const row = pullRow.get(windowStart, entry.houseId, entry.region);
      if (row && row.pull_rows > 0) {
        perSource.push({
          key: entry.key,
          label: entry.label,
          lastAt: row.last_at,
          pullRows: row.pull_rows,
          entries: row.entries
        });
      }
    }
    return { scheduled, pulled: perSource.length, windowStart, perSource };
  }

  // Observability snapshot for the status page: queues, events, plan state, schedule.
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
    const plan = {
      enabledKeys: enabledMarketsNow(),
      entries: buildPullList(settingsStore.get()).map((e) => ({
        key: e.key,
        label: e.label,
        region: e.region,
        houseId: e.houseId,
        resolved: e.houseId !== null
      })),
      discoveryBackoffs: Array.from(regionDiscoveryBackoff.entries())
        .filter(([, until]) => until > Date.now())
        .map(([reg, until]) => ({ region: reg, untilSec: Math.floor(until / 1000) }))
    };
    return {
      startedAtSec,
      events: events.slice(-40).reverse(),
      house,
      items,
      backoffActiveMs: counters.backoffActiveMs,
      plan,
      scheduleForMarketKey
    };
  }

  return {
    start,
    stop,
    tick,
    summary,
    sweepProgress,
    getObservability,
    notifyPlanChanged,
    pushEvent
  };
}

module.exports = { createPoller };
