'use strict';

// Housekeeping: the deliberate data removal paths (phase 2). Exactly three actions
// exist, each returning the counts it touched; nothing else in the app ever deletes
// snapshot, distribution, or pull_log rows.
//
// - purgeSource(marketKey): deletes exactly ONE market's data: its snapshot rows (the
//   mapped house ids for that (region, ruleset, faction)), the depth distribution rows
//   derived from those snapshots (distributions are snapshot artifacts and follow the
//   snapshots out, so depth ladders cannot outlive their data), and that house's
//   house-pull lines in pull_log. It never touches other markets, items, or any other
//   table.
// - runRetentionSweep(): when the retentionDays setting is a number, deletes every
//   snapshot row older than the window (all stored rows, by age: the setting's global
//   scope), the depth distribution rows from that same age window (snapshot artifacts,
//   they age out with their snapshots), and the pull_log lines from that same age span;
//   with retention "never" it is a documented no-op.
// - purgeNow(): the immediate variant of the sweep, applying the current retention
//   window right away.
//
// Deletion here is the app's own documented behavior driven by owner settings and
// owner-triggered endpoints; this module is also the only place the counts are logged
// (snapshots, distributions, and pull log lines separately).

const { parseMarketKey, marketLabel } = require('./markets');

function nowSec() {
  return Math.floor(Date.now() / 1000);
}

function createHousekeeping({ db, settingsStore, log }) {
  let eventSink = null;

  function setEventSink(fn) {
    eventSink = typeof fn === 'function' ? fn : null;
  }

  function emit(kind, text) {
    if (eventSink) eventSink(kind, text);
  }

  function resolveHouseIdsForMarket(key) {
    const parsed = parseMarketKey(key);
    if (!parsed) return { ok: false, error: 'unknown market key' };
    const map = settingsStore.get().marketHouseMap || {};
    const mapped = map[parsed.key];
    if (isValidHouseIdLike(mapped)) return { ok: true, houseIds: [mapped], parsed };
    return { ok: false, error: `no house id is mapped yet for ${parsed.key} (the market must be discovered first)` };
  }

  function isValidHouseIdLike(value) {
    return Number.isInteger(value) && value > 0;
  }

  // Per-market purge. Additive schema law unaffected; row deletion happens ONLY here.
  // The region rides the market key (a shared house id band across regions makes the
  // region filter mandatory: purging us|2|alliance must never touch an eu|2|alliance
  // row even though both map to the same numeric house id).
  function purgeSource(rawKey) {
    const resolved = resolveHouseIdsForMarket(rawKey);
    if (!resolved.ok) {
      if (log) log('info', `housekeeping: purge refused (${resolved.error})`);
      return { ok: false, error: resolved.error };
    }
    const { houseIds, parsed } = resolved;
    const label = marketLabel(parsed.key);

    let snapshotsDeleted = 0;
    let distributionsDeleted = 0;
    let pullLogDeleted = 0;
    const run = db.transaction(() => {
      for (const houseId of houseIds) {
        const snap = db.prepare('DELETE FROM auction_snapshots WHERE house_id = ? AND region = ?').run(houseId, parsed.region);
        snapshotsDeleted += snap.changes;
        const dists = db.prepare('DELETE FROM listing_distributions WHERE house_id = ? AND region = ?').run(houseId, parsed.region);
        distributionsDeleted += dists.changes;
        const pulls = db.prepare("DELETE FROM pull_log WHERE house_id = ? AND region = ? AND pull_kind = 'house'").run(houseId, parsed.region);
        pullLogDeleted += pulls.changes;
      }
    });
    run();

    if (log) log('info', `housekeeping: purge of ${parsed.key} (${label}) deleted ${snapshotsDeleted} snapshot row(s), ${distributionsDeleted} depth distribution(s) and ${pullLogDeleted} house pull log line(s)`);
    emit('purge', `${label}: purged ${snapshotsDeleted} snapshot row(s), ${distributionsDeleted} depth distribution(s) and ${pullLogDeleted} pull log line(s)`);
    return {
      ok: true,
      market: parsed.key,
      label,
      houseIds,
      snapshotsDeleted,
      distributionsDeleted,
      pullLogDeleted
    };
  }

  function retentionCutoffSec(retention) {
    const value = retention === undefined ? settingsStore.get().retentionDays : retention;
    if (value === 'never') return null;
    const days = Number(value);
    if (!Number.isFinite(days) || days <= 0) return null;
    return nowSec() - Math.floor(days) * 86400;
  }

  function sweepOnce() {
    const s = settingsStore.get();
    if (s.retentionDays === 'never') {
      return { ok: true, skipped: true, reason: 'retention is set to never: no automatic sweep' };
    }
    const cutoff = retentionCutoffSec(s.retentionDays);
    const snapshotsDeleted = db.prepare('DELETE FROM auction_snapshots WHERE fetched_at_utc < ?').run(cutoff).changes;
    const distributionsDeleted = db.prepare('DELETE FROM listing_distributions WHERE fetched_at_utc < ?').run(cutoff).changes;
    const pullLogDeleted = db.prepare('DELETE FROM pull_log WHERE started_at < ?').run(cutoff).changes;
    return {
      ok: true,
      skipped: false,
      retentionDays: s.retentionDays,
      cutoffSec: cutoff,
      snapshotsDeleted,
      distributionsDeleted,
      pullLogDeleted
    };
  }

  // The recurring sweep (after each pull cycle, on each settings save) when retention
  // is a number. Quiet when nothing was deleted; loud (log + event) otherwise.
  function runRetentionSweep() {
    const result = sweepOnce();
    if (!result.ok) return result;
    if (result.skipped) {
      if (log) log('info', `housekeeping: retention sweep skipped (${result.reason})`);
      return result;
    }
    if (result.snapshotsDeleted === 0 && result.distributionsDeleted === 0 && result.pullLogDeleted === 0) {
      return result;
    }
    if (log) {
      log('info', `housekeeping: retention sweep (window ${result.retentionDays}d) deleted ${result.snapshotsDeleted} snapshot row(s), ${result.distributionsDeleted} depth distribution(s) and ${result.pullLogDeleted} pull_log line(s)`);
    }
    emit('sweep', `retention sweep (window ${result.retentionDays}d): ${result.snapshotsDeleted} snapshot row(s), ${result.distributionsDeleted} depth distribution(s), ${result.pullLogDeleted} pull log line(s) removed`);
    return result;
  }

  function purgeNow() {
    const result = sweepOnce();
    if (!result.ok) return { ok: false, error: 'retention sweep failed' };
    if (result.skipped) {
      if (log) log('info', `housekeeping: purge now skipped (${result.reason})`);
      return { ok: false, skipped: true, reason: result.reason };
    }
    if (log) {
      log('info', `housekeeping: purge now applied the retention window (${result.retentionDays}d): ${result.snapshotsDeleted} snapshot row(s), ${result.distributionsDeleted} depth distribution(s), ${result.pullLogDeleted} pull_log line(s) deleted`);
    }
    emit('purge', `purge now (retention ${result.retentionDays}d): ${result.snapshotsDeleted} snapshot row(s), ${result.distributionsDeleted} depth distribution(s), ${result.pullLogDeleted} pull log line(s)`);
    return { ok: true, ...result };
  }

  return { setEventSink, purgeSource, runRetentionSweep, purgeNow, retentionCutoffSec };
}

module.exports = { createHousekeeping };
