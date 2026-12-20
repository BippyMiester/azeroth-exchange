'use strict';

// Server-rendered page routes: home (category browse), item page, settings, status.
// All data shaping and formatting happens here or in the store/format modules; templates
// receive fully prepared values and hold presentation only.
//
// Phase 2 scope law: page routes accept the validated source query parameter
// (source=us|2|horde or source=all; colon separated input normalizes) and answer 400 for
// invalid or not-enabled markets. Pages receive the enabled-source facts (coords label,
// snapshot row count, first snapshot time, last pull time) so the UI can render the
// selector and collecting states. The settings POST accepts the download matrix, the
// change window, the display timezone, and the retention window, then drives the plan
// change live (new cycle within 30 seconds) and runs the on-save retention sweep.

const express = require('express');
const path = require('node:path');
const {
  quantityToText, estText, tzLabelText, uptimeText, copperToParts,
  setDisplayTimezone, displayTimezone, timezoneShortLabel,
  TIMEZONE_OPTIONS, TIMEZONE_LABELS
} = require('../format');
const { SORTS, WATCHLIST_MAX_IDS } = require('../store');
const { parseMarketKey, normalizeMarketList, marketLabel, marketPickLabel, allMarketKeys, MARKET_RULESETS, FACTION_LABELS } = require('../markets');
const { ALLOWED_CHANGE_WINDOWS, RETENTION_MIN_DAYS, RETENTION_MAX_DAYS } = require('../settings');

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

function createPagesRouter({ store, client, settingsStore, credentialsStore, poller, housekeeping, log, appStartedAtMs, dataDir }) {
  const router = express.Router();

  const REGION_LABELS = { us: 'Americas (US)', eu: 'Europe (EU)', kr: 'Korea (KR)', tw: 'Taiwan (TW)' };
  const REGION_CODES = ['us', 'eu', 'kr', 'tw'];
  const MATRIX_FACTIONS = ['alliance', 'horde'];

  // Accessible full-market text for one matrix cell: "US Normal Alliance".
  function matrixAriaText(code, rulesetLabel, factionLabel) {
    return `${code.toUpperCase()} ${rulesetLabel} ${factionLabel}`;
  }

  // The download matrix grouped for the settings grid: per region, one row per faction,
  // one cell per ruleset, each carrying its key, its checked state, and the full
  // accessible label. Columns come from the owner-ordered ruleset id list.
  function matrixGroups(enabledKeys) {
    return REGION_CODES.map((code) => ({
      code,
      codeUpper: code.toUpperCase(),
      label: REGION_LABELS[code],
      rows: MATRIX_FACTIONS.map((faction) => ({
        faction,
        factionLabel: FACTION_LABELS[faction],
        cells: MARKET_RULESETS.map((ruleset) => {
          const key = `${code}|${ruleset.id}|${faction}`;
          return {
            key,
            enabled: enabledKeys.includes(key),
            rulesetShort: ruleset.label === 'Roleplay PvP' ? 'RP PvP' : ruleset.label,
            rulesetLabel: ruleset.label,
            ariaText: matrixAriaText(code, ruleset.label, FACTION_LABELS[faction])
          };
        })
      }))
    }));
  }

  // The matrix's JSON state for the hidden form field (the source of truth the save
  // posts; the picker script keeps it in sync as checkboxes toggle).
  function matrixJson(enabledKeys) {
    return JSON.stringify(enabledKeys.slice());
  }

  // Shared page context: every page gets the enabled-source facts and the view scope
  // the site header's source picker renders from (parent locals reach the partial).
  function pageBase(req) {
    const raw = typeof req.query.source === 'string' ? req.query.source : '';
    const scopeResolved = store.resolveScope(raw);
    const sources = store.getEnabledSourceFacts(null).map((f) => ({
      ...f,
      pickLabel: marketPickLabel(f.key),
      collectingNote: f.snapshotRows === 0
        ? 'collecting data' + (f.historyStartAtSec ? ' since ' + estText(f.historyStartAtSec) : ': first pull pending')
        : null
    }));
    const defaultKey = !scopeResolved.ok ? null : scopeResolved.scope.key;
    const fallback = scopeResolved.ok ? scopeResolved.scope : null;
    return {
      enabledSources: sources,
      marketScope: fallback ? {
        kind: fallback.kind,
        key: fallback.key,
        label: fallback.label,
        pickLabel: fallback.pickLabel,
        caption: fallback.caption || null,
        keys: [fallback.key]
      } : null,
      picker: {
        // The server-resolved current market: the URL parameter when valid, otherwise
        // the default market (the first enabled market that carries data).
        current: defaultKey
      },
      scopeInvalid: !scopeResolved.ok ? scopeResolved.reason : null
    };
  }

  function render404(res, noteText) {
    res.status(404);
    res.render('404', { title: 'Not found', noteText: noteText || null });
  }

  function renderInvalidSource(res, req, reason) {
    res.status(400);
    res.render('404', {
      title: 'Invalid source : Azeroth Exchange',
      ...pageBase(req),
      noteText: `${reason} The source parameter views exactly one enabled market (for example us|2|horde); with no parameter the page opens on the first enabled market that has data.`
    });
  }

  // Scope resolution for page routes: invalid answers 400, valid answers the scope.
  function scopeForRequest(req) {
    return store.resolveScope(req.query.source);
  }

  // Shared browse renderer: home (All or a class) and the subclass category pages.
  function renderBrowse(req, res, classId, subclassId) {
    const s = settingsStore.get();
    const sortKey = SORTS[req.query.sort] ? String(req.query.sort) : 'change';

    const scopeResolved = scopeForRequest(req);
    if (!scopeResolved.ok) {
      if (log) log('info', `pages: invalid source parameter "${String(req.query.source)}" (400)`);
      return renderInvalidSource(res, req, scopeResolved.reason);
    }
    const scope = scopeResolved.scope;

    const categories = store.getCategories(classId, subclassId);
    const hasClasses = categories.length > 0;
    const categoryRow = classId === null ? null : categories.find((c) => c.id === classId);
    const subclassRow = (categoryRow && subclassId !== null) ? categoryRow.subclasses.find((sc) => sc.id === subclassId) : null;
    const requestedClassButUnknown = classId !== null && !categoryRow;

    const browse = store.getBrowseItems(classId, sortKey, subclassId, scope);
    const hasSnapshots = store.hasScopeData(scope);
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
      label: SORTS[key].short,
      labelLong: SORTS[key].label,
      active: key === sortKey,
      href: `${queryBase}${queryBase.includes('?') ? '&' : '?'}sort=${key}`
    }));
    // The window change column header toggles between the descending and ascending
    // window sorts; the glyph shows which direction is active.
    const isWindowDesc = sortKey === 'change';
    const windowSortHref = `${queryBase}${queryBase.includes('?') ? '&' : '?'}sort=${isWindowDesc ? 'changeAsc' : 'change'}`;
    const changeWindowLabel = `Change (${s.changeWindowHours}h)`;

    // Home only: the movers cards (largest window change in each direction), scoped like
    // the table. Empty cards stay honest when history is too short to rank anything.
    let moversCards = null;
    if (classId === null && scope.houseIds.length > 0) {
      const movers = store.getMovers(scope, 6, s.changeWindowHours * 3600);
      const windowLabel = `last ${s.changeWindowHours} hours`;
      const card = (title, list) => ({
        title,
        windowLabel,
        empty: list.length === 0,
        rows: list.map((m) => ({
          id: m.id,
          href: `/item/${m.id}/${m.slug}`,
          name: m.name,
          isUnnamed: m.isUnnamed,
          changeText: m.change.text,
          changeDirection: m.change.direction
        }))
      });
      moversCards = [
        card('Biggest gainers', movers.gainers),
        card('Biggest losers', movers.losers)
      ];
    }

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
      windowSort: {
        href: windowSortHref,
        label: changeWindowLabel,
        descActive: isWindowDesc,
        ascActive: !isWindowDesc && sortKey === 'changeAsc'
      },
      moversCards,
      hasSnapshots,
      latestPullText,
      // Shared picker + sources context and the scope the table rendered under.
      ...pageBase(req),
      changeWindowHours: s.changeWindowHours,
      tzNote: tzLabelText(),
      pageFillQueued: unnamedIds.length > 0
    });
    return undefined;
  }

  // Home: category sidebar and the items table for the selected category.
  router.get('/', (req, res) => {
    let classId = null;
    if (req.query.cat !== undefined && String(req.query.cat) !== 'all') {
      const parsed = Number.parseInt(String(req.query.cat), 10);
      if (Number.isInteger(parsed) && parsed >= 0) classId = parsed;
    }
    return renderBrowse(req, res, classId, null);
  });

  // Subclass category page: the tree's target (the law: names come from the synced data).
  router.get('/category/:classId/:subclassId', (req, res, next) => {
    const classId = Number.parseInt(String(req.params.classId), 10);
    const subclassId = Number.parseInt(String(req.params.subclassId), 10);
    if (!Number.isInteger(classId) || classId < 0 || !Number.isInteger(subclassId) || subclassId < 0) return next();
    return renderBrowse(req, res, classId, subclassId);
  });

  // Favorites: the starred list of THIS browser (no accounts, no server storage of
  // stars). The page accepts the id list in the query (the page script adopts it from
  // localStorage once and re-adopts after toggles); unknown ids keep their honest
  // Unknown (id N) rows rather than being dropped. The view selector scope applies.
  router.get('/favorites', (req, res) => {
    const scopeResolved = scopeForRequest(req);
    if (!scopeResolved.ok) {
      if (log) log('info', `pages: invalid source parameter "${String(req.query.source)}" on favorites (400)`);
      return renderInvalidSource(res, req, scopeResolved.reason);
    }
    const scope = scopeResolved.scope;
    const s = settingsStore.get();
    const rawIds = String(req.query.ids || '')
      .split(',')
      .map((part) => Number.parseInt(part.trim(), 10))
      .filter((v) => Number.isInteger(v) && v > 0);
    const ids = Array.from(new Set(rawIds)).slice(0, WATCHLIST_MAX_IDS);
    const truncated = ids.length === WATCHLIST_MAX_IDS && rawIds.length > ids.length;

    const watch = store.getWatchlistItems(ids, scope);
    const rows = watch.items.map((w) => ({
      id: w.id,
      href: `/item/${w.id}/${w.slug}`,
      name: w.name,
      isUnnamed: w.isUnnamed,
      inScope: w.inScope,
      normalText: w.normalText,
      minText: w.minText,
      maxText: w.maxText,
      change: w.change,
      change7d: w.change7d,
      asOfText: w.asOfText
    }));

    res.render('favorites', {
      title: 'Favorites : Azeroth Exchange',
      ...pageBase(req),
      rows,
      hasIds: ids.length > 0,
      idCount: ids.length,
      truncated,
      idsEcho: ids.join(','),
      listCappedNote: truncated ? `the starred list capped at ${WATCHLIST_MAX_IDS} items: star fewer items for the rest to show` : null,
      changeWindowHours: s.changeWindowHours,
      tzNote: tzLabelText()
    });
    return undefined;
  });

  // Slugless item URL: resolve, then redirect to the canonical slug form.
  router.get('/item/:id', (req, res, next) => {
    const id = Number.parseInt(String(req.params.id), 10);
    if (!Number.isInteger(id) || id <= 0) return next();
    const scopeResolved = scopeForRequest(req);
    if (!scopeResolved.ok) {
      if (log) log('info', `pages: invalid source parameter "${String(req.query.source)}" on item ${id} (400)`);
      return renderInvalidSource(res, req, scopeResolved.reason);
    }
    const item = store.findItem(id);
    const hasSnapshots = store.getSnapshotRows(id, null).length > 0;
    if (!item && !hasSnapshots) {
      if (log) log('info', `pages: unknown item ${id} requested (404)`);
      return render404(res);
    }
    const name = item && item.name ? item.name : `item-${id}`;
    const slug = String(name).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'item';
    res.redirect(302, `/item/${id}/${slug}${req.query.source !== undefined ? `?source=${encodeURIComponent(String(req.query.source))}` : ''}`);
    return undefined;
  });

  // Item page; the slug is cosmetic (resolution and headings use id and synced name).
  // The display law: unnamed items head as Unknown (id N) and pseudo entities as
  // Caged Pet (id N); a data attribute carries the id so later name syncs self-heal.
  router.get('/item/:id/:slug', async (req, res, next) => {
    const scopeResolved = scopeForRequest(req);
    if (!scopeResolved.ok) {
      if (log) log('info', `pages: invalid source parameter "${String(req.query.source)}" on item page (400)`);
      return renderInvalidSource(res, req, scopeResolved.reason);
    }
    const scope = scopeResolved.scope;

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
    const base = pageBase(req);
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
      headingAttr: (item && item.isRealNamed) ? '' : ` data-item-id="${id}"`,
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
      // Shared picker + sources context, plus the active source's collecting facts for
      // the terminal's no-data state (market scope: that market's history start). The
      // JSON string rides as activeSourceJson so the template emits ONE cleanly quoted
      // attribute (the delimiters stay literal HTML; only the JSON goes through EJS
      // escaping).
      ...base,
      activeSourceJson: (() => {
        if (scope.kind !== 'market') return '';
        const fact = base.enabledSources.find((f) => f.key === scope.key);
        const src = fact ? {
          key: fact.key,
          label: fact.pickLabel || fact.label,
          resolved: fact.resolved,
          snapshotRows: fact.snapshotRows,
          firstSnapshotAtSec: fact.firstSnapshotAtSec,
          historyStartAtSec: fact.historyStartAtSec
        } : null;
        return src ? JSON.stringify(src) : '';
      })(),
      changeWindowHours: s.changeWindowHours,
      chartTz: displayTimezone(),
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
    const timezoneOptions = TIMEZONE_OPTIONS.map((tz) => ({ value: tz, label: tz, shortLabel: timezoneShortLabel(tz), selected: s.displayTimezone === tz }));
    const retention = s.retentionDays;
    const retentionPreset = retention === 'never' ? 'never' : (retention === 30 ? '30' : 'custom');
    // The sources list for the per-market purge rows + the data-size tiles: the SAME
    // store functions the status page reads, so status and settings never disagree.
    const insights = store.getInsights(path.join(dataDir, 'exchange.sqlite'));
    const sources = store.getEnabledSourceFacts(null);
    const sourceRows = sources.map((f) => ({
      key: f.key,
      label: f.label,
      resolved: f.resolved,
      snapshotRows: f.snapshotRows,
      snapshotRowsText: quantityToText(f.snapshotRows),
      firstSnapshotText: f.firstSnapshotAtSec ? estText(f.firstSnapshotAtSec) : null,
      historyStartText: f.historyStartAtSec ? estText(f.historyStartAtSec) : (f.lastPullAtSec ? estText(f.lastPullAtSec) : null),
      collecting: f.snapshotRows === 0
    }));
    res.render('settings', {
      title: 'Settings : Azeroth Exchange',
      // Shared picker + sources context (the header selector renders from it).
      ...pageBase(req),
      settings: {
        pollEnabled: s.pollEnabled,
        pollIntervalMinutes: s.pollIntervalMinutes,
        port: s.port,
        chartShowMaxDefault: s.chartShowMaxDefault,
        markets: s.markets,
        changeWindowHours: s.changeWindowHours,
        displayTimezone: s.displayTimezone,
        retentionDays: retention
      },
      matrix: {
        groups: matrixGroups(s.markets),
        stateJson: matrixJson(s.markets),
        enabledCount: s.markets.length,
        colHeads: MARKET_RULESETS.map((r) => (r.label === 'Roleplay PvP' ? 'RP PvP' : r.label))
      },
      changeWindowOptions: ALLOWED_CHANGE_WINDOWS.map((h) => ({ value: h, selected: s.changeWindowHours === h })),
      timezoneOptions,
      retention: {
        preset: retentionPreset,
        customDays: retention !== 'never' && retention !== 30 ? retention : '',
        bounds: { min: RETENTION_MIN_DAYS, max: RETENTION_MAX_DAYS },
        never: retention === 'never'
      },
      dataSize: {
        snapshotsText: quantityToText(insights.totalSnapshots),
        dbSizeText: insights.dbSizeBytes >= 1024 * 1024
          ? `${(insights.dbSizeBytes / 1024 / 1024).toFixed(1)} MB`
          : `${Math.max(1, Math.round(insights.dbSizeBytes / 1024))} KB`
      },
      sourceRows,
      timezone: {
        current: s.displayTimezone,
        shortLabel: timezoneShortLabel(s.displayTimezone)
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

  // The markets field arrives as repeated checkbox values with a submitted marker
  // (the matrix form: marker present means the full matrix state was posted, so an
  // all-off matrix saves an empty plan), or as one JSON string (marketsJson), or as a
  // comma-joined string. Absent fields keep the stored value (old form saves stay safe).
  function parseMarketsField(body) {
    if (body.marketsJson !== undefined && String(body.marketsJson).trim() !== '') {
      try {
        return normalizeMarketList(JSON.parse(String(body.marketsJson)));
      } catch (err) {
        return null;
      }
    }
    if (String(body.marketsSubmitted || '') === '1') {
      const parsed = Array.isArray(body.markets)
        ? body.markets
        : (body.markets !== undefined ? String(body.markets).split(',').map((p) => p.trim()).filter((p) => p !== '') : []);
      return normalizeMarketList(parsed);
    }
    if (body.markets !== undefined) {
      const parsed = Array.isArray(body.markets)
        ? body.markets
        : String(body.markets).split(',').map((part) => part.trim()).filter((part) => part !== '');
      return normalizeMarketList(parsed);
    }
    return undefined;
  }

  // Settings save: validate, persist, then apply the live side effects (timezone, plan
  // change, on-save retention sweep) within this same request. Redirect (post redirect
  // get); the confirmation is inline.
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

    // Download matrix (phase 2): present fields update the plan, absent fields keep it.
    const marketsField = parseMarketsField(req.body);
    if (marketsField !== undefined && marketsField !== null) patch.markets = marketsField;

    const windowRaw = String(req.body.changeWindowHours || '').trim();
    if (windowRaw !== '') {
      const w = Number.parseInt(windowRaw, 10);
      if (w === 12 || w === 24) patch.changeWindowHours = w;
    }

    const tzRaw = typeof req.body.displayTimezone === 'string' ? req.body.displayTimezone.trim() : '';
    if (TIMEZONE_OPTIONS.includes(tzRaw)) patch.displayTimezone = tzRaw;

    // Retention: the form posts either the direct retentionDays value or the preset
    // pair (preset 30 | never | custom plus the custom number, required only then).
    const presetRaw = String(req.body.retentionPreset || '').trim();
    if (presetRaw === 'never') {
      patch.retentionDays = 'never';
    } else if (presetRaw === 'custom') {
      const customDays = Number.parseInt(String(req.body.retentionCustomDays || '').trim(), 10);
      if (Number.isInteger(customDays) && customDays >= RETENTION_MIN_DAYS && customDays <= RETENTION_MAX_DAYS) {
        patch.retentionDays = customDays;
      }
    } else if (presetRaw === '30') {
      patch.retentionDays = 30;
    } else {
      const retentionRaw = String(req.body.retentionDays || '').trim();
      if (retentionRaw !== '') {
        if (retentionRaw.toLowerCase() === 'never') {
          patch.retentionDays = 'never';
        } else {
          const days = Number.parseInt(retentionRaw, 10);
          if (Number.isInteger(days) && days >= RETENTION_MIN_DAYS && days <= RETENTION_MAX_DAYS) patch.retentionDays = days;
        }
      }
    }

    const savedSettings = settingsStore.save(patch);
    setDisplayTimezone(savedSettings.displayTimezone);
    const planChanged = poller.notifyPlanChanged();

    // On-save retention sweep: with a numeric retention the sweep applies the window
    // immediately; with "never" the housekeeping module logs the skip.
    let sweepNote = 'sweep skipped (retention never)';
    if (housekeeping) {
      try {
        const sweep = housekeeping.runRetentionSweep();
        if (sweep && !sweep.skipped) {
          sweepNote = `sweep kept the ${savedSettings.retentionDays}d window (${sweep.snapshotsDeleted} old snapshot row(s), ${sweep.distributionsDeleted} old depth distribution(s), ${sweep.pullLogDeleted} old log line(s))`;
        }
      } catch (err) {
        sweepNote = 'sweep failed (logged)';
        if (log) log('warn', `pages: on-save retention sweep failed (${err.name || 'error'})`);
      }
    }

    if (log) {
      log('info', `pages: settings saved (poll ${patch.pollEnabled ? 'on' : 'off'}, interval ${patch.pollIntervalMinutes || 'kept'} min, port ${patch.port || 'kept'}, plan ${savedSettings.markets.length} market(s), ${planChanged ? 'plan changed, cycle rescheduled' : 'plan unchanged'}, window ${savedSettings.changeWindowHours}h, tz ${savedSettings.displayTimezone}, retention ${savedSettings.retentionDays}, ${sweepNote})`);
    }
    res.redirect(303, '/settings?saved=1');
  });

  // Per-market purge (deliverable 3): deletes exactly one market's snapshot rows (its
  // mapped house ids) and that house's pull log lines. Body field: market=us|2|horde
  // (colon separated input normalized). Answers JSON with the counts.
  router.post('/settings/purge', (req, res) => {
    const marketRaw = String(req.body.market || '').trim().toLowerCase().replace(/:/g, '|');
    const parsed = parseMarketKey(marketRaw);
    if (!parsed) {
      res.status(400).json({
        ok: false,
        error: 'market must be a valid region|ruleset|faction key (for example us|2|horde)'
      });
      return;
    }
    const result = housekeeping.purgeSource(parsed.key);
    if (!result.ok) {
      res.status(400).json({ ok: false, error: result.error });
      return;
    }
    res.json({
      ok: true,
      market: result.market,
      label: result.label,
      houseIds: result.houseIds,
      snapshotsDeleted: result.snapshotsDeleted,
      distributionsDeleted: result.distributionsDeleted,
      pullLogDeleted: result.pullLogDeleted
    });
  });

  // Purge confirmation preview (cheap counts only, nothing deletes here): market mode
  // reads the exact (house, region) counts the purge will act on; retention mode reads
  // the age windows the sweep applies at the current setting.
  router.get('/settings/purge/preview', (req, res) => {
    const mode = String(req.query.mode || 'market').trim().toLowerCase();
    if (mode === 'retention') {
      const s = settingsStore.get();
      if (s.retentionDays === 'never') {
        res.status(400).json({ ok: false, skipped: true, reason: 'retention is set to never: there is nothing an automatic sweep would delete' });
        return;
      }
      const cutoff = Math.floor(Date.now() / 1000) - Number(s.retentionDays) * 86400;
      const counts = store.getSweepPreviewCounts(cutoff);
      res.json({
        ok: true,
        mode: 'retention',
        retentionDays: s.retentionDays,
        cutoffSec: cutoff,
        snapshots: counts.snapshots,
        distributions: counts.distributions,
        pullLog: counts.pullLog
      });
      return;
    }
    const marketRaw = String(req.query.market || '').trim().toLowerCase().replace(/:/g, '|');
    const parsed = parseMarketKey(marketRaw);
    if (!parsed) {
      res.status(400).json({ ok: false, error: 'market must be a valid region|ruleset|faction key (for example us|2|horde)' });
      return;
    }
    const counts = store.getMarketDataCounts(parsed.key);
    if (!counts || counts.ok !== true) {
      res.status(400).json({ ok: false, error: (counts && counts.reason) || 'market data unavailable' });
      return;
    }
    res.json({
      ok: true,
      mode: 'market',
      market: counts.market,
      label: counts.label,
      houseId: counts.houseId,
      snapshots: counts.snapshots,
      distributions: counts.distributions
    });
  });

  // Purge now (deliverable 3): applies the current retention window immediately and
  // returns the counts. With retention "never" it answers the skip honestly.
  router.post('/settings/purge-now', (req, res) => {
    const result = housekeeping.purgeNow();
    if (!result.ok) {
      res.status(400).json({ ok: false, skipped: result.skipped === true, reason: result.reason || null });
      return;
    }
    res.json({
      ok: true,
      retentionDays: result.retentionDays,
      cutoffSec: result.cutoffSec,
      snapshotsDeleted: result.snapshotsDeleted,
      distributionsDeleted: result.distributionsDeleted,
      pullLogDeleted: result.pullLogDeleted
    });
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
      ...pageBase(req),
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
  router.post('/setup/save', async (req, res, next) => {
    const clientId = String(req.body.clientId || '').trim();
    const clientSecret = String(req.body.clientSecret || '').trim();
    if (!clientId || !clientSecret) {
      if (log) log('info', 'pages: setup save rejected (missing client id or client secret)');
      res.status(200);
      res.render('setup', {
        title: 'Setup : Azeroth Exchange',
        ...pageBase(req),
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
          ...pageBase(req),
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
        ...pageBase(req),
        alreadyConfigured: false,
        saveError: 'Writing the credential file failed. Check that the data directory is writable, then try again.',
        typedClientId: clientId,
        portalUrl: SETUP_PORTAL_URL
      });
      return;
    }
    if (log) log('info', 'pages: setup wizard completed, the app is now unlocked');
    res.redirect(302, '/');
    return undefined;
  });

  // Status page: the observability surface: read only, every queue visible, sources as
  // three-coordinate rows carrying the matrix plan state (no house ids on any user
  // facing label), insights with the retention preview, and recent events. Data comes
  // from the poller's counters, plan memory, and event ring plus the store.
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
    const scopeFacts = store.getEnabledSourceFacts(obs.scheduleForMarketKey);
    const houseFacts = store.getHouseFacts();

    const nowSecNow = Math.floor(Date.now() / 1000);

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

    function planTextFor(onPlan, resolved) {
      if (!onPlan) return 'off plan';
      return resolved ? 'on plan' : 'on plan, mapping pending';
    }

    function makeRow({ label, regionLower, rulesetLower, factionLower, onPlan, resolved, fact, nextScheduled }) {
      const f = fact || {};
      return {
        label,
        planText: planTextFor(onPlan, resolved),
        onPlan,
        resolved,
        coordLabel: `${regionLower.toUpperCase()} | ${rulesetLower} | ${factionLower}`,
        lastPullText: f.lastPullAtSec === null || f.lastPullAtSec === undefined ? '-' : estText(f.lastPullAtSec),
        lastPullRelative: relativeMinutes(f.lastPullAtSec === null || f.lastPullAtSec === undefined ? null : f.lastPullAtSec),
        lastResult: statusTextFor(f.lastHttpStatus === null || f.lastHttpStatus === undefined ? null : f.lastHttpStatus, f.lastPullAtSec === null || f.lastPullAtSec === undefined ? null : f.lastPullAtSec),
        entriesText: quantityToText(f.lastEntries || 0),
        snapshotCountText: quantityToText(f.snapshotRows || 0),
        firstSnapshotText: f.firstSnapshotAtSec ? estText(f.firstSnapshotAtSec) : '-',
        snapshotAge: relativeMinutes(f.lastSnapshotAtSec === null || f.lastSnapshotAtSec === undefined ? null : f.lastSnapshotAtSec),
        nextScheduledText: nextScheduled === null || nextScheduled === undefined ? '-' : inMinutesText(nextScheduled),
        dataRegion: regionLower,
        dataRuleset: rulesetLower,
        dataFaction: factionLower
      };
    }

    const enabledFacts = new Set(scopeFacts.filter((f) => f.houseId !== null).map((f) => `${f.region}|${f.houseId}`));
    const sourceRows = [];

    for (const f of scopeFacts) {
      const fact = f.houseId !== null ? houseFacts.get(`${f.region}|${f.houseId}`) : null;
      sourceRows.push(makeRow({
        label: f.label,
        regionLower: f.region,
        rulesetLower: (f.rulesetLabel || 'unmapped').toLowerCase(),
        factionLower: f.faction,
        onPlan: true,
        resolved: f.resolved,
        fact,
        nextScheduled: f.houseId !== null ? f.nextScheduledAtSec : null
      }));
    }
    for (const [factKey, fact] of houseFacts) {
      if (enabledFacts.has(factKey)) continue;
      const regionLower = String(fact.region || 'unknown');
      const hasCoords = Boolean(fact.ruleset) && Boolean(fact.faction);
      sourceRows.push(makeRow({
        label: hasCoords
          ? `${regionLower.toUpperCase()} | ${fact.ruleset} | ${fact.faction}`
          : `${regionLower.toUpperCase()} | Unmapped source`,
        regionLower,
        rulesetLower: hasCoords ? String(fact.ruleset).toLowerCase() : 'unmapped',
        factionLower: hasCoords ? String(fact.faction).toLowerCase() : 'unmapped',
        onPlan: false,
        resolved: true,
        fact,
        nextScheduled: null
      }));
    }
    sourceRows.sort((a, b) => {
      if (a.onPlan !== b.onPlan) return a.onPlan ? -1 : 1;
      if (a.dataRegion !== b.dataRegion) return a.dataRegion < b.dataRegion ? -1 : 1;
      return a.coordLabel < b.coordLabel ? -1 : 1;
    });

    const regionOptions = Array.from(new Set(sourceRows.map((r) => r.dataRegion))).sort()
      .map((regionLower) => ({ value: regionLower, label: regionLower.toUpperCase() }));

    const upcomingFacts = scopeFacts
      .filter((f) => f.houseId !== null && f.nextScheduledAtSec !== null && f.nextScheduledAtSec > nowSecNow)
      .sort((a, b) => a.nextScheduledAtSec - b.nextScheduledAtSec);
    const nextFact = upcomingFacts.length > 0 ? upcomingFacts[0] : null;
    const nextSourceText = nextFact
      ? `${nextFact.label} at ${estText(nextFact.nextScheduledAtSec)}`
      : 'none scheduled right now';

    const sourceTable = sourceRows;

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
        line: `${obs.house.lastActionText}${obs.house.state !== 'running' && nextFact ? `, next source ${nextSourceText}` : ''}`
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

    const planList = scopeFacts.map((f) => ({
      label: f.label,
      resolved: f.resolved
    }));
    const planText = planList.length > 0
      ? planList.map((p) => `${p.label}${p.resolved ? '' : ' (mapping pending)'}`).join(', ')
      : 'no markets enabled';

    const retentionTile = s.retentionDays === 'never'
      ? { label: 'Retention set to never (no automatic sweep)', valueText: '-' }
      : {
          label: `Rows older than the ${s.retentionDays}d retention window`,
          valueText: quantityToText(insights.retentionPreviewRows === null ? 0 : insights.retentionPreviewRows)
        };

    res.render('status', {
      title: 'Status : Azeroth Exchange',
      ...pageBase(req),
      uptimeText: uptimeText(appStartedAtMs),
      token: {
        stateText: token.state === 'not-configured' ? 'Not configured' : (token.state === 'absent' ? 'Never obtained (no pulls yet)' : (token.state === 'valid' ? 'Valid' : 'Expired')),
        detailText: token.state === 'valid' ? `about ${token.hoursLeft.toFixed(1)} h remaining` : (token.state === 'expired' ? 'renews on the next pull' : ''),
        hasToken: token.state === 'valid' || token.state === 'expired'
      },
      routeForm,
      region: String(s.region).toUpperCase(),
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
        purgePreviewText: retentionTile.valueText,
        purgePreviewLabel: retentionTile.label
      },
      sweep: {
        pulledText: quantityToText(sweep.pulled),
        scheduledText: quantityToText(sweep.scheduled),
        windowHoursText: String(Math.max(1, Math.round((Date.now() / 1000 - sweep.windowStart) / 3600))),
        nextSourceText
      },
      plan: {
        text: planText,
        countText: quantityToText(s.markets.length),
        changeWindowHours: s.changeWindowHours,
        displayTimezone: s.displayTimezone,
        displayTimezoneShort: timezoneShortLabel(s.displayTimezone),
        retentionText: s.retentionDays === 'never' ? 'never (no automatic sweep)' : `${s.retentionDays} days`
      },
      poller: {
        stateText: pollerStateText,
        queueText: obs.items.depth ? quantityToText(obs.items.depth) : 'empty'
      },
      queueCards,
      sourceTable,
      regionOptions,
      events: eventsList,
      hasEvents: eventsList.length > 0,
      tzShortLabel: timezoneShortLabel(displayTimezone()),
      tzNote: tzLabelText()
    });
  });

  return router;
}

module.exports = { createPagesRouter };
