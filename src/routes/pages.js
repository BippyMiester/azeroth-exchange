'use strict';

// Server-rendered page routes: home (category browse), item page, settings, status.
// All data shaping and formatting happens here or in the store/format modules; templates
// receive fully prepared values and hold presentation only.

const express = require('express');
const path = require('node:path');
const { quantityToText, estText, tzLabelText, uptimeText, copperToParts } = require('../format');
const { SORTS } = require('../store');
const { sourceLabelForHouse } = require('../sources');

function relativeTime(unixSeconds) {
  if (!Number.isFinite(Number(unixSeconds))) return 'unknown age';
  const diff = Math.floor(Date.now() / 1000) - Number(unixSeconds);
  if (diff < 60) return 'just now';
  if (diff < 3600) return `about ${Math.max(1, Math.floor(diff / 60))} min ago`;
  if (diff < 86400) return `about ${Math.floor(diff / 3600)} h ago`;
  return `about ${Math.floor(diff / 86400)} d ago`;
}

const SETUP_PORTAL_URL = 'https://develop.battle.net/access/clients';

function qualityClassFor(quality) {
  if (!quality) return 'q-unknown';
  return `q-${quality.toLowerCase().replace(/[^a-z]/g, '')}`;
}

function credentialsSourceText(source) {
  if (source === 'env') return 'active from environment values';
  if (source === 'envfile') return 'active from credential file values (AZEROTH_CLIENT_ID_FILE and AZEROTH_CLIENT_SECRET_FILE)';
  return 'stored in the data directory (credentials.json, gitignored)';
}

function createPagesRouter({ store, client, settingsStore, credentialsStore, poller, log, appStartedAtMs, dataDir }) {
  const router = express.Router();

  function render404(res) {
    res.status(404);
    res.render('404', { title: 'Not found' });
  }

  // Shared browse renderer: home (All or a class) and the subclass category pages.
  function renderBrowse(req, res, classId, subclassId) {
    const s = settingsStore.get();
    const sortKey = SORTS[req.query.sort] ? String(req.query.sort) : 'change';

    const categories = store.getCategories(classId, subclassId);
    const hasClasses = categories.length > 0;
    const categoryRow = classId === null ? null : categories.find((c) => c.id === classId);
    const subclassRow = (categoryRow && subclassId !== null) ? categoryRow.subclasses.find((sc) => sc.id === subclassId) : null;
    const requestedClassButUnknown = classId !== null && !categoryRow;

    const browse = store.getBrowseItems(classId, sortKey, subclassId);
    const hasSnapshots = store.hasAnySnapshot();
    const latestPull = store.getLatestPullTime();
    const latestPullText = latestPull ? estText(latestPull) : null;

    // On-page name fill: the ids visible in this render (bounded) ride the priority lane,
    // so the next minutes self-heal the labels the reader is looking at. Fire and forget:
    // the response never waits on metadata.
    const unnamedIds = browse.items.filter((it) => it.isUnnamed).map((it) => it.id).slice(0, 100);
    if (unnamedIds.length > 0 && client.isConfigured()) {
      try { client.enqueuePriorityIds(unnamedIds); } catch (err) { if (log) log('warn', `pages: prioritized name fill enqueue failed (${err.name || 'error'})`); }
    }

    const categoryName = classId === null
      ? 'All items'
      : (categoryRow
        ? (subclassRow ? `${categoryRow.name} : ${subclassRow.name}` : categoryRow.name)
        : (subclassRow ? `Class ${classId} : ${subclassRow.name}` : `Class ${classId}`));

    const queryBase = classId === null
      ? '/'
      : (subclassRow ? `/category/${classId}/${subclassId}` : `/?cat=${classId}`);
    const sortLinks = Object.keys(SORTS).map((key) => ({
      key,
      label: key === 'change' ? 'Trend change' : (key === 'name' ? 'Name' : (key === 'min' ? 'Min' : 'Normal')),
      labelLong: SORTS[key].label,
      active: key === sortKey,
      href: `${queryBase}${queryBase.includes('?') ? '&' : '?'}sort=${key}`
    }));

    res.render('home', {
      title: `${categoryName} : Azeroth Exchange`,
      region: s.region,
      selectedClassId: classId,
      selectedSubclassId: subclassId,
      categories,
      hasClasses,
      categoryName,
      requestedClassButUnknown,
      items: browse.items,
      itemsTruncated: browse.items.length >= browse.limit,
      browseLimitLabel: `first ${browse.limit} by the chosen sort`,
      sortLinks,
      sortLabelLong: browse.sortLabel,
      currentSort: browse.sort,
      hasSnapshots,
      latestPullText,
      tzNote: tzLabelText(),
      pageFillQueued: unnamedIds.length > 0
    });
  }

  // Home: category sidebar and the items table for the selected category.
  router.get('/', (req, res) => {
    let classId = null;
    if (req.query.cat !== undefined && String(req.query.cat) !== 'all') {
      const parsed = Number.parseInt(String(req.query.cat), 10);
      if (Number.isInteger(parsed) && parsed >= 0) classId = parsed;
    }
    renderBrowse(req, res, classId, null);
  });

  // Subclass category page: the tree's target (the law: names come from the synced data).
  router.get('/category/:classId/:subclassId', (req, res, next) => {
    const classId = Number.parseInt(String(req.params.classId), 10);
    const subclassId = Number.parseInt(String(req.params.subclassId), 10);
    if (!Number.isInteger(classId) || classId < 0 || !Number.isInteger(subclassId) || subclassId < 0) return next();
    renderBrowse(req, res, classId, subclassId);
  });

  // Slugless item URL: resolve, then redirect to the canonical slug form.
  router.get('/item/:id', (req, res, next) => {
    const id = Number.parseInt(String(req.params.id), 10);
    if (!Number.isInteger(id) || id <= 0) return next();
    const item = store.findItem(id);
    const hasSnapshots = store.getSnapshotRows(id, null).length > 0;
    if (!item && !hasSnapshots) {
      if (log) log('info', `pages: unknown item ${id} requested (404)`);
      return render404(res);
    }
    const name = item && item.name ? item.name : `item-${id}`;
    const slug = String(name).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'item';
    res.redirect(302, `/item/${id}/${slug}`);
    return undefined;
  });

  // Item page; the slug is cosmetic (resolution and headings use id and synced name).
  // The display law: unnamed items head as Unknown (id N) and pseudo entities as
  // Caged Pet (id N); a data attribute carries the id so later name syncs self-heal.
  router.get('/item/:id/:slug', async (req, res, next) => {
    const id = Number.parseInt(String(req.params.id), 10);
    if (!Number.isInteger(id) || id <= 0) return next();
    const load = () => {
      const item = store.findItem(id);
      const hasSnapshots = store.getSnapshotRows(id, null).length > 0;
      return { item, hasSnapshots };
    };

    let loaded = load();
    if (!loaded.item && !loaded.hasSnapshots) {
      if (log) log('info', `pages: unknown item ${id} requested (404)`);
      return render404(res);
    }

    // Inline name fill for this one id (never for pseudo entities: their endpoint is never
    // called). One bounded await so the label lands on the very first view when possible.
    if (client.isConfigured() && (!loaded.item || loaded.item.lookup_state !== 1)) {
      const pseudoKind = store.getPseudoKind(id);
      if (!pseudoKind.isPseudo) {
        try { await client.fetchItemMetadata(id); } catch (err) { if (log) log('warn', `pages: inline name fill failed for item ${id} (${err.name || 'error'})`); }
        loaded = load();
      }
    }
    const { item, hasSnapshots } = loaded;

    const pseudoRow = store.getPseudoKind(id);
    const isPseudo = pseudoRow.isPseudo;
    const s = settingsStore.get();
    const context = item ? store.getItemContext(item) : { className: null, classId: null, subName: null };
    let displayLabel;
    if (isPseudo) {
      displayLabel = pseudoRow.detail !== null && pseudoRow.detail !== undefined
        ? `Caged Pet (id ${id}, species ${pseudoRow.detail})`
        : `Caged Pet (id ${id})`;
    } else if (item && item.name) {
      displayLabel = item.name;
    } else {
      displayLabel = `Unknown (id ${id})`;
    }
    const latest = store.latestValues(id);
    const latestDisplay = latest
      ? {
          minParts: copperToParts(latest.minPrice),
          normalParts: copperToParts(latest.normalPrice),
          maxParts: copperToParts(latest.maxPrice),
          minText: latest.minText,
          normalText: latest.normalText,
          maxText: latest.maxText,
          quantityText: latest.quantityText,
          auctionCountText: latest.auctionCountText,
          asOfText: estText(latest.t),
          ageText: relativeTime(latest.t),
          sourceText: latest.sourceLabel
        }
      : null;

    res.render('item', {
      title: `${displayLabel} : Azeroth Exchange`,
      chartShowMaxDefault: s.chartShowMaxDefault,
      headingAttr: item.isRealNamed ? '' : ` data-item-id="${item.id}"`,
      item: {
        id,
        displayName: displayLabel,
        isRealNamed: Boolean(item && item.name) && !isPseudo,
        qualityClass: item ? qualityClassFor(item.quality) : 'q-unknown',
        requiredLevel: item && item.required_level !== null && item.required_level !== undefined && Number.isFinite(Number(item.required_level))
          ? Number(item.required_level)
          : null,
        region: item ? item.region : null
      },
      context,
      latest: latestDisplay,
      hasSnapshots,
      tzNote: tzLabelText()
    });
    return undefined;
  });

  // Settings page (styled dark form; confirms inline, no dialogs).
  router.get('/settings', (req, res) => {
    const s = settingsStore.get();
    const creds = credentialsStore.info();
    const saved = req.query.saved === '1';
    const credsReplaced = req.query.credsReplaced === '1';
    const regionOptions = [
      { value: 'us', label: 'us', disabled: false, selected: s.region === 'us' },
      { value: 'eu', label: 'eu', disabled: true, selected: false },
      { value: 'kr', label: 'kr', disabled: true, selected: false },
      { value: 'tw', label: 'tw', disabled: true, selected: false }
    ];
    const intervalOptions = [
      { value: 30, label: 'Every 30 minutes', selected: s.pollIntervalMinutes === 30 },
      { value: 60, label: 'Every hour (default)', selected: s.pollIntervalMinutes === 60 },
      { value: 120, label: 'Every 2 hours', selected: s.pollIntervalMinutes === 120 }
    ];
    res.render('settings', {
      title: 'Settings : Azeroth Exchange',
      settings: {
        pollEnabled: s.pollEnabled,
        pollIntervalMinutes: s.pollIntervalMinutes,
        port: s.port,
        chartShowMaxDefault: s.chartShowMaxDefault
      },
      regionOptions,
      intervalOptions,
      saved,
      credsReplaced,
      credError: req.query.credError === '1' ? 'No replacement pair could be prepared: the values you entered failed the connection test, so nothing was written.' : null,
      creds: {
        configured: creds.configured,
        clientId: creds.clientId,
        sourceText: creds.configured ? credentialsSourceText(creds.source) : null,
        secretNote: creds.configured ? 'Stored, replace to change' : null,
        updatedText: creds.configured && creds.updatedAt ? estText(Math.floor(new Date(creds.updatedAt).getTime() / 1000)) : null,
        envNames: ['AZEROTH_CLIENT_ID', 'AZEROTH_CLIENT_SECRET', 'AZEROTH_CLIENT_ID_FILE', 'AZEROTH_CLIENT_SECRET_FILE']
      },
      tzNote: tzLabelText()
    });
  });

  // Settings save: validate, persist, redirect (post redirect get; confirmation is inline).
  router.post('/settings', (req, res) => {
    const patch = {};
    patch.pollEnabled = req.body.pollEnabled === 'on';
    patch.chartShowMaxDefault = req.body.chartShowMaxDefault === 'on';

    const interval = Number.parseInt(String(req.body.pollIntervalMinutes || ''), 10);
    if (interval === 30 || interval === 60 || interval === 120) patch.pollIntervalMinutes = interval;

    const port = Number.parseInt(String(req.body.port || ''), 10);
    if (Number.isInteger(port) && port >= 1024 && port <= 65535) patch.port = port;
    // Region is accepted only when it reaches the field enabled: phase 1 allows 'us';
    // disabled selects never submit a value, so nothing else lands here.
    if (String(req.body.region || '') === 'us') patch.region = 'us';

    settingsStore.save(patch);
    if (log) log('info', `pages: settings saved (poll ${patch.pollEnabled ? 'on' : 'off'}, interval ${patch.pollIntervalMinutes || 'kept'} min, port ${patch.port || 'kept'}, restart to apply port)`);
    res.redirect(303, '/settings?saved=1');
  });

  // Credentials replacement (settings page): leaving a field as-is keeps the stored value.
  // Atomic rewrite of the stored pair; the poller picks the new pair up on its next tick
  // automatically and never touches the paused-by-user toggle.
  router.post('/settings/credentials', async (req, res) => {
    const current = credentialsStore.resolve();
    const typedId = String(req.body.credClientId || '').trim();
    const typedSecret = String(req.body.credClientSecret || '').trim();
    const nextId = typedId ? typedId : (current ? current.clientId : '');
    const nextSecret = typedSecret ? typedSecret : (current ? current.clientSecret : '');

    if (!nextId || !nextSecret) {
      if (log) log('info', 'pages: credentials replacement skipped (nothing stored yet and no full pair typed)');
      res.redirect(303, '/settings?credError=1');
      return;
    }

    // Validate the effective pair before writing when the form did not already test it.
    if (req.body.credTested !== '1') {
      const result = await client.testCredentialPair(nextId, nextSecret);
      if (!result.ok) {
        if (log) log('info', `pages: credentials replacement refused (test failed with http ${result.status || 'none'})`);
        res.redirect(303, '/settings?credError=1');
        return;
      }
    }

    try {
      credentialsStore.save(nextId, nextSecret);
    } catch (err) {
      if (log) log('warn', `pages: credentials replacement failed to store (${err.name || 'error'})`);
      res.redirect(303, '/settings?credError=1');
      return;
    }
    if (log) log('info', 'pages: credentials replaced through the settings form');
    res.redirect(303, '/settings?saved=1&credsReplaced=1');
  });

  // Inline test tool for the settings credentials section. Blank fields mean: test the
  // currently stored pair. Returns JSON for the inline result panel (no values echoed).
  router.post('/settings/credentials/test', async (req, res) => {
    const typedId = String(req.body.credClientId || '').trim();
    const typedSecret = String(req.body.credClientSecret || '').trim();
    let id = typedId;
    let secret = typedSecret;
    if (!id || !secret) {
      const current = credentialsStore.resolve();
      id = id || (current ? current.clientId : '');
      secret = secret || (current ? current.clientSecret : '');
    }
    const result = await client.testCredentialPair(id, secret);
    res.json({ ok: result.ok, status: result.status, reason: result.reason || null, expiresHours: result.expiresHours || null });
  });

  // ---- First-run wizard (the hard gate sends every unconfigured visitor here) ----

  router.get('/setup', (req, res) => {
    res.render('setup', {
      title: 'Setup : Azeroth Exchange',
      alreadyConfigured: credentialsStore.isConfigured(),
      saveError: null,
      typedClientId: '',
      portalUrl: SETUP_PORTAL_URL
    });
  });

  // Test connection tool for the wizard form: performs the client credentials grant with
  // the typed values only; nothing is written and no value is echoed anywhere.
  router.post('/setup/test', async (req, res) => {
    const result = await client.testCredentialPair(req.body.clientId, req.body.clientSecret);
    res.json({ ok: result.ok, status: result.status, reason: result.reason || null, expiresHours: result.expiresHours || null });
  });

  // Wizard save: writes the stored pair atomically, validates with one token fetch when the
  // form did not already test it, then unlocks the app by redirecting home.
  router.post('/setup/save', async (req, res) => {
    const clientId = String(req.body.clientId || '').trim();
    const clientSecret = String(req.body.clientSecret || '').trim();
    if (!clientId || !clientSecret) {
      if (log) log('info', 'pages: setup save rejected (missing client id or client secret)');
      res.status(200);
      res.render('setup', {
        title: 'Setup : Azeroth Exchange',
        alreadyConfigured: credentialsStore.isConfigured(),
        saveError: 'Both the client id and the client secret are required. Copy them again from the client page.',
        typedClientId: clientId,
        portalUrl: SETUP_PORTAL_URL
      });
      return;
    }

    if (req.body.tested !== '1') {
      const result = await client.testCredentialPair(clientId, clientSecret);
      if (!result.ok) {
        if (log) log('info', `pages: setup save refused (test failed with http ${result.status || 'none'})`);
        res.status(200);
        res.render('setup', {
          title: 'Setup : Azeroth Exchange',
          alreadyConfigured: false,
          saveError: `The connection test failed${result.status ? ` (http ${result.status})` : ''}: ${result.reason || 'unknown reason'}. Nothing was stored: check both values and try again.`,
          typedClientId: clientId,
          portalUrl: SETUP_PORTAL_URL
        });
        return;
      }
    }

    try {
      credentialsStore.save(clientId, clientSecret);
    } catch (err) {
      if (log) log('warn', `pages: setup save failed to store (${err.name || 'error'})`);
      res.status(200);
      res.render('setup', {
        title: 'Setup : Azeroth Exchange',
        alreadyConfigured: false,
        saveError: 'Writing the credential file failed. Check that the data directory is writable, then try again.',
        typedClientId: clientId,
        portalUrl: SETUP_PORTAL_URL
      });
      return;
    }
    if (log) log('info', 'pages: setup wizard completed, the app is now unlocked');
    res.redirect(302, '/');
  });

  // Status page: the observability surface (package B): read-only, every queue visible,
  // sources as three-coordinate rows (no house ids on any user-facing label), insights,
  // and recent events. Data comes from the poller's counters and event ring plus the store.
  router.get('/status', (req, res) => {
    const s = settingsStore.get();
    const token = client.tokenStateSummary();
    const counts = store.getScopedCounts();
    const forms = s.routeForms || {};
    const routeForm = forms[s.region] ? forms[s.region] : 'index (default, unprobed)';
    const obs = poller.getObservability();
    const sweep = poller.sweepProgress();
    const coverage = store.getCoverageSummary();
    const insights = store.getInsights(path.join(dataDir, 'exchange.sqlite'));
    const sourceRows = store.getSourcesTable(obs.scheduleForHouse);

    const regionLabel = String(s.region).toUpperCase();
    const nowSecNow = Math.floor(Date.now() / 1000);
    const upcoming = sourceRows
      .filter((r) => r.nextScheduledAtSec !== null && r.nextScheduledAtSec > nowSecNow)
      .sort((a, b) => a.nextScheduledAtSec - b.nextScheduledAtSec);
    const nextSourceText = upcoming.length > 0
      ? `${upcoming[0].label} at ${estText(upcoming[0].nextScheduledAtSec)}`
      : 'none scheduled right now';

    function relativeMinutes(sec) {
      if (sec === null || sec === undefined) return '-';
      const diff = nowSecNow - Number(sec);
      if (diff < 60) return 'just now';
      if (diff < 3600) return `${Math.floor(diff / 60)} min ago`;
      if (diff < 86400) return `${Math.floor(diff / 3600)} h ago`;
      return `${Math.floor(diff / 86400)} d ago`;
    }

    function inMinutesText(sec) {
      if (sec === null || sec === undefined) return '-';
      const diff = Number(sec) - nowSecNow;
      if (diff <= 0) return 'due now';
      if (diff < 60) return 'in under a minute';
      if (diff < 3600) return `in about ${Math.max(1, Math.round(diff / 60))} min`;
      return `in about ${Math.round(diff / 3600)} h`;
    }

    function statusTextFor(pullStatus, lastPullAtSec) {
      if (lastPullAtSec === null) return 'never pulled';
      if (pullStatus === 200) return 'ok (200)';
      if (pullStatus === 304) return 'ok (304 not modified)';
      if (pullStatus === null) return 'no record';
      return `last result http ${pullStatus}`;
    }

    const sourceTable = sourceRows.map((r) => ({
      label: r.label,
      lastPullText: r.lastPullAtSec === null ? '-' : estText(r.lastPullAtSec),
      lastPullRelative: relativeMinutes(r.lastPullAtSec),
      lastResult: statusTextFor(r.lastHttpStatus, r.lastPullAtSec),
      entriesText: quantityToText(r.lastEntries),
      snapshotAge: relativeMinutes(r.snapshotMaxAtSec),
      nextScheduledText: r.nextScheduledAtSec === null ? '-' : inMinutesText(r.nextScheduledAtSec),
      dataRegion: r.region.toLowerCase(),
      dataRuleset: (r.ruleset || 'unmapped').toLowerCase(),
      dataFaction: (r.faction || 'unmapped').toLowerCase()
    }));

    const coveragePct = coverage.distinctStoredItems > 0
      ? (coverage.namedItems / coverage.distinctStoredItems) * 100
      : 0;

    const queueCards = [
      {
        key: 'house',
        title: 'House pull queue',
        state: obs.house.state,
        depthText: quantityToText(obs.house.depth),
        inFlightText: String(obs.house.inFlight),
        completedText: quantityToText(obs.house.completed),
        errorsText: quantityToText(obs.house.errors),
        rateLimitedText: null,
        lastActionText: obs.house.lastActionAtSec ? estText(obs.house.lastActionAtSec) : '-',
        line: `${obs.house.lastActionText}${obs.house.state !== 'running' && upcoming.length > 0 ? `, next source ${nextSourceText}` : ''}`
      },
      {
        key: 'items',
        title: 'Item name catch-up queue',
        state: obs.items.state,
        depthText: quantityToText(obs.items.depth),
        inFlightText: String(obs.items.inFlight),
        completedText: quantityToText(coverage.namedItems),
        errorsText: quantityToText(obs.items.errors),
        rateLimitedText: quantityToText(obs.items.rateLimited),
        lastActionText: obs.items.lastActionAtSec ? estText(obs.items.lastActionAtSec) : '-',
        line: `catch-up at ${coverage.namedItems.toLocaleString('en-US')} named of ${coverage.distinctStoredItems.toLocaleString('en-US')} known ids, ${obs.items.inFlight} in flight${obs.items.depth > 0 ? `, ${quantityToText(obs.items.depth)} in backlog` : ''}`
      }
    ];

    const eventsList = obs.events.slice(0, 30).map((e) => ({
      atText: estText(e.at),
      kind: e.kind,
      text: e.text
    }));

    const pollerStateText = obs.house.state === 'running'
      ? 'Running a cycle now'
      : (obs.house.state === 'paused'
        ? 'Paused by the settings toggle'
        : (obs.house.state === 'backoff'
          ? 'In bounded backoff after a 429'
          : 'Idle (cycle scheduled)'));

    res.render('status', {
      title: 'Status : Azeroth Exchange',
      uptimeText: uptimeText(appStartedAtMs),
      token: {
        stateText: token.state === 'not-configured' ? 'Not configured' : (token.state === 'absent' ? 'Never obtained (no pulls yet)' : (token.state === 'valid' ? 'Valid' : 'Expired')),
        detailText: token.state === 'valid' ? `about ${token.hoursLeft.toFixed(1)} h remaining` : (token.state === 'expired' ? 'renews on the next pull' : ''),
        hasToken: token.state === 'valid' || token.state === 'expired'
      },
      routeForm,
      region: regionLabel,
      countsSummary: {
        classesText: quantityToText(counts.classes),
        itemsText: quantityToText(counts.items),
        housesText: quantityToText(counts.houses),
        snapshotsText: quantityToText(counts.snapshots),
        pullsText: quantityToText(counts.pulls)
      },
      tiles: {
        snapshotsText: quantityToText(insights.totalSnapshots),
        dbSizeText: insights.dbSizeBytes >= 1024 * 1024
          ? `${(insights.dbSizeBytes / 1024 / 1024).toFixed(1)} MB`
          : `${Math.max(1, Math.round(insights.dbSizeBytes / 1024))} KB`,
        coveragePctText: `${coveragePct.toFixed(1)}%`,
        oldestText: insights.oldestAtSec ? `${estText(insights.oldestAtSec)} (${relativeMinutes(insights.oldestAtSec)})` : '-',
        newestText: insights.newestAtSec ? `${estText(insights.newestAtSec)} (${relativeMinutes(insights.newestAtSec)})` : '-',
        purgePreviewText: quantityToText(insights.purgePreview7d)
      },
      sweep: {
        pulledText: quantityToText(sweep.pulled),
        scheduledText: quantityToText(sweep.scheduled),
        windowHoursText: String(Math.max(1, Math.round((Date.now() / 1000 - sweep.windowStart) / 3600))),
        nextSourceText
      },
      poller: {
        stateText: pollerStateText,
        queueText: obs.items.depth ? quantityToText(obs.items.depth) : 'empty'
      },
      queueCards,
      sourceTable,
      events: eventsList,
      hasEvents: eventsList.length > 0,
      tzNote: tzLabelText()
    });
  });

  return router;
}

module.exports = { createPagesRouter };
