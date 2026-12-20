'use strict';

// Blizzard Battle.net API client (World of Warcraft Forever namespaces).
//
// Facts this client encodes (from the verified research under docs; treat endpoint details
// as community-verified until a live probe): token via https://oauth.battle.net/token with
// HTTP Basic client credentials; about 24 h token lifetimes; every request carries a Bearer
// token plus namespace (dynamic-forever-<region> for the auction family, static-forever-<region>
// for game data) and locale. All API traffic goes through ONE helper: apiFetch(). It times
// requests, wraps failures, honors 429 with Retry-After (one bounded retry, never a spin),
// and retries at most once after a token refresh when the API answers 401.
//
// Credential handling (presence only): credentials come from the environment, either as
// direct values (AZEROTH_CLIENT_ID, AZEROTH_CLIENT_SECRET) or as files (AZEROTH_CLIENT_ID_FILE,
// AZEROTH_CLIENT_SECRET_FILE, raw value inside). Values are never logged and never returned
// to callers; only the configured/unconfigured bit is.

const REGION_HOSTS = {
  us: 'us.api.blizzard.com',
  eu: 'eu.api.blizzard.com',
  kr: 'kr.api.blizzard.com',
  tw: 'tw.api.blizzard.com'
};

// Ruleset ids on record: 1 PvP, 2 Normal, 3 Roleplay, 15 Roleplay PvP.
const RULESET_IDS = [1, 2, 3, 15];

const TOKEN_URL = 'https://oauth.battle.net/token';
const TOKEN_MARGIN_SECONDS = 60;     // refresh when less than a minute of life remains
const RETRY_AFTER_CAP_SECONDS = 60;  // never sleep longer than this on a 429
const RETRY_AFTER_DEFAULT_SECONDS = 2;
const REQUEST_TIMEOUT_MS = 120000;   // house dumps are large; generous default
const LOOKUP_STALE_DAYS = 7;         // refetch failed item lookups after this age

function nowSec() {
  return Math.floor(Date.now() / 1000);
}

class NotConfiguredError extends Error {
  constructor() {
    super('blizzard: api credentials are not configured');
    this.name = 'NotConfiguredError';
    this.unconfigured = true;
  }
}

class ApiError extends Error {
  constructor(message, status) {
    super(message);
    this.name = 'ApiError';
    this.status = status || null;
  }
}

function createClient({ db, settingsStore, credentialsStore, log }) {
  // Observability for the item-name catch-up queue (package B): live counters plus an
  // event sink wired late by the poller. Zero effect on cadence or data semantics.
  const metaCounters = { fetchedNamed: 0, failed: 0, rateLimited: 0, backoffUntilMs: 0, inflight: 0 };
  let eventSink = null;

  function setEventSink(fn) {
    eventSink = typeof fn === 'function' ? fn : null;
  }

  function emit(kind, text) {
    if (eventSink) eventSink(kind, text);
  }

  function metadataCounters() {
    return { ...metaCounters, backoffActiveMs: Math.max(0, metaCounters.backoffUntilMs - Date.now()) };
  }

  function inflightLookups() {
    return metaCounters.inflight;
  }

  function region() {
    return settingsStore.get().region;
  }

  function namespaceFor(kind, reg) {
    return `${kind}-forever-${reg}`;
  }

  function isConfigured() {
    return credentialsStore.isConfigured();
  }

  // Token cache: one row (id = 1) in token_cache. Refresh when expired or forced; the
  // lifetime is about a day, so poll cycles check expiry each pull. The app token is
  // minted by the developer app and is not region bound: the SAME token is presented
  // against every region host with that region's namespace, so the cached row is reused
  // across regions (the row's region column records where the token was minted, for
  // observability only).
  async function getToken(force) {
    const creds = credentialsStore.resolve();
    if (!creds) throw new NotConfiguredError();
    const reg = region();
    const now = nowSec();

    if (!force) {
      const row = db.prepare('SELECT * FROM token_cache WHERE id = 1').get();
      if (row && row.access_token && Number(row.expires_at) > now + TOKEN_MARGIN_SECONDS) {
        return row.access_token;
      }
    }

    const basic = Buffer.from(`${creds.clientId}:${creds.clientSecret}`).toString('base64');

    let res;
    try {
      res = await fetch(TOKEN_URL, {
        method: 'POST',
        headers: {
          Authorization: `Basic ${basic}`,
          'Content-Type': 'application/x-www-form-urlencoded'
        },
        body: 'grant_type=client_credentials',
        signal: AbortSignal.timeout(30000)
      });
    } catch (err) {
      db.prepare('UPDATE token_cache SET last_error = ? WHERE id = 1').run(`network error on token fetch: ${err.name}`);
      throw new ApiError(`token fetch network error: ${err.name}`);
    }

    if (!res.ok) {
      db.prepare('UPDATE token_cache SET last_error = ? WHERE id = 1').run(`token endpoint answered http ${res.status}`);
      throw new ApiError(`token endpoint answered http ${res.status}`, res.status);
    }

    let body;
    try {
      body = await res.json();
    } catch (err) {
      db.prepare('UPDATE token_cache SET last_error = ? WHERE id = 1').run('token endpoint returned unreadable json');
      throw new ApiError('token endpoint returned unreadable json');
    }

    const token = body && typeof body.access_token === 'string' ? body.access_token : null;
    if (!token) {
      db.prepare('UPDATE token_cache SET last_error = ? WHERE id = 1').run('token endpoint response missing access_token');
      throw new ApiError('token endpoint response missing access_token');
    }
    const expiresAt = now + (Number.isFinite(Number(body.expires_in)) ? Math.max(60, Math.floor(Number(body.expires_in))) : 86399);

    const existing = db.prepare('SELECT refresh_count FROM token_cache WHERE id = 1').get();
    db.prepare(`
      INSERT INTO token_cache (id, region, access_token, expires_at, obtained_at, refresh_count, last_error)
      VALUES (1, ?, ?, ?, ?, ?, NULL)
      ON CONFLICT (id) DO UPDATE SET
        region = excluded.region,
        access_token = excluded.access_token,
        expires_at = excluded.expires_at,
        obtained_at = excluded.obtained_at,
        refresh_count = excluded.refresh_count,
        last_error = NULL
    `).run(reg, token, expiresAt, now, existing ? Number(existing.refresh_count) + 1 : 1);

    if (log) log('info', `blizzard: token refreshed, expires in ${Math.floor((expiresAt - now) / 3600)} h`);
    return token;
  }

  // ONE fetch helper for every API request. opts.region overrides the namespace and
  // host region (a market of another enabled region is pulled against its own regional
  // endpoints); without it the configured region applies.
  async function apiFetch(path, opts = {}) {
    const kind = opts.namespaceKind === 'static' ? 'static' : 'dynamic';
    const reg = typeof opts.region === 'string' && REGION_HOSTS[opts.region] ? opts.region : region();
    const host = REGION_HOSTS[reg];
    const url = `https://${host}${path}?namespace=${namespaceFor(kind, reg)}&locale=en_US`;
    const startedAt = Date.now();
    const timeoutMs = Number.isFinite(opts.timeoutMs) ? opts.timeoutMs : REQUEST_TIMEOUT_MS;
    let retriedAfterUnauthorized = false;
    let retriedAfterLimited = false;

    for (let attempt = 1; attempt <= 4; attempt += 1) {
      // One normal attempt, at most one 401 refresh retry, at most one 429 retry.
      // The two distinct flags plus the attempt cap keep the loop from ever spinning.
      if (attempt > 3) throw new ApiError('api request exhausted its bounded attempts');
      const token = await getToken(false);
      let res;
      try {
        const headers = {
          Authorization: `Bearer ${token}`,
          Accept: 'application/json'
        };
        if (opts.ifModifiedSince) headers['If-Modified-Since'] = opts.ifModifiedSince;
        res = await fetch(url, { headers, signal: AbortSignal.timeout(timeoutMs) });
      } catch (err) {
        if (attempt >= 3) throw new ApiError(`request failed: ${err.name || 'network error'}`);
        continue; // one more attempt; aborts and socket errors count toward the attempt budget
      }
      const ms = Date.now() - startedAt;

      if (res.status === 401 && !retriedAfterUnauthorized) {
        // Expired or rejected token: refresh exactly once, then retry.
        retriedAfterUnauthorized = true;
        if (log) log('warn', 'blizzard: 401 on api request, refreshing token and retrying once');
        emit('401', 'token answered 401: refreshing once and retrying');
        await getToken(true);
        continue;
      }

      if (res.status === 429 && !retriedAfterLimited) {
        retriedAfterLimited = true;
        let wait = RETRY_AFTER_DEFAULT_SECONDS;
        const headerValue = res.headers.get('retry-after');
        const parsed = headerValue ? Number.parseFloat(headerValue) : Number.NaN;
        if (Number.isFinite(parsed) && parsed > 0) wait = Math.min(parsed, RETRY_AFTER_CAP_SECONDS);
        if (log) log('warn', `blizzard: 429 rate limited, honoring retry-after wait of ${wait}s (bounded)`);
        metaCounters.rateLimited += 1;
        metaCounters.backoffUntilMs = Date.now() + wait * 1000;
        emit('429', `rate limited: backing off about ${wait} second(s) (bounded single retry)`);
        await new Promise((resolve) => setTimeout(resolve, wait * 1000));
        metaCounters.backoffUntilMs = 0;
        emit('429-end', 'backoff ended, retrying the request once');
        continue;
      }

      const text = res.status === 204 ? '' : await res.text();
      return {
        status: res.status,
        headers: {
          get: (name) => res.headers.get(name),
          lastModified: res.headers.get('last-modified')
        },
        text,
        bytes: Buffer.byteLength(text, 'utf8'),
        ms
      };
    }
    throw new ApiError('api request exhausted its bounded attempts');
  }

  async function parseJson(res, whatForLog) {
    if (!res.text) return {};
    try {
      return JSON.parse(res.text);
    } catch (err) {
      if (log) log('warn', `blizzard: unreadable json from ${whatForLog || 'response'} (status ${res.status}, ${res.bytes} chars)`);
      throw new ApiError(`unreadable json from ${whatForLog || 'response'}`, res.status);
    }
  }

  // Route form memory: the house index collection lives at /auctions/index or /auctions/
  // depending on the era; the working form per region is persisted in settings.json.
  // Bare /auctions (no index, no slash) is never called (documented 404).
  async function resolveRouteForm(rulesetId, regOverride) {
    const reg = typeof regOverride === 'string' && REGION_HOSTS[regOverride] ? regOverride : region();
    const settingsNow = settingsStore.get();
    const remembered = settingsNow.routeForms && (settingsNow.routeForms[reg] === 'index' || settingsNow.routeForms[reg] === 'slash')
      ? settingsNow.routeForms[reg]
      : null;
    const order = remembered === 'slash' ? ['slash', 'index'] : ['index', 'slash'];
    const base = `/data/wow/ruleset/${rulesetId}/auctions`;

    for (const form of order) {
      const path = form === 'index' ? `${base}/index` : `${base}/`;
      const res = await apiFetch(path, { region: reg });
      if (res.status === 200) {
        if (remembered !== form) settingsStore.save({ routeForm: { region: reg, form } });
        return { form, res };
      }
      if (res.status === 404) {
        if (log) log('info', `blizzard: house index route form ${form} for ruleset ${rulesetId} answered 404, trying the other form`);
        continue;
      }
      // Other statuses (401, 429 after retries, 5xx): stop here, surface the response.
      return { form: null, res };
    }
    return { form: null, res: null };
  }

  // House index discovery per region; returns the unique house ids (sorted). With no
  // region argument the configured region applies. Every discovered id lands in the
  // houses table keyed (house_id, region).
  async function discoverHouses(regOverride) {
    const reg = typeof regOverride === 'string' && REGION_HOSTS[regOverride] ? regOverride : region();
    const uniqueHouses = new Set();
    const perRuleset = {};
    const startedAt = nowSec();

    for (const rulesetId of RULESET_IDS) {
      const callStart = nowSec();
      try {
        const { form, res } = await resolveRouteForm(rulesetId, reg);
        if (!res || res.status !== 200 || !form) {
          if (log) log('warn', `blizzard: house index discovery for ruleset ${rulesetId} failed (status ${res ? res.status : 'no response'})`);
          db.prepare(`
            INSERT INTO pull_log (house_id, region, pull_kind, started_at, finished_at, http_status, entries, route_form, notes)
            VALUES (NULL, ?, 'discovery', ?, ?, ?, 0, ?, ?)
          `).run(reg, callStart, nowSec(), res ? res.status : null, form || null, `ruleset ${rulesetId} index unavailable`);
          continue;
        }
        const body = await parseJson(res, `ruleset ${rulesetId} house index`);
        const entries = Array.isArray(body && body.auctions)
          ? body.auctions
          : Array.isArray(body && body.houses)
            ? body.houses
            : Array.isArray(body) ? body : [];

        const houseIds = [];
        for (const entry of entries) {
          if (entry && Number.isInteger(entry.id)) houseIds.push(entry.id);
        }
        perRuleset[rulesetId] = houseIds;
        for (const houseId of houseIds) {
          mergeHouseRuleset(houseId, rulesetId, reg, startedAt);
          uniqueHouses.add(houseId);
        }
        if (log) log('info', `blizzard: ruleset ${rulesetId} listed ${houseIds.length} houses via ${form} form`);
        db.prepare(`
          INSERT INTO pull_log (house_id, region, pull_kind, started_at, finished_at, http_status, bytes, entries, route_form, notes)
          VALUES (NULL, ?, 'discovery', ?, ?, ?, ?, ?, ?, ?)
        `).run(reg, callStart, nowSec(), res.status, res.bytes, houseIds.length, form, `ruleset ${rulesetId} house index`);
      } catch (err) {
        const status = err && err.status ? err.status : null;
        if (log) log('warn', `blizzard: house index discovery for ruleset ${rulesetId} errored (status ${status || 'none'})`);
        db.prepare(`
          INSERT INTO pull_log (house_id, region, pull_kind, started_at, finished_at, http_status, entries, notes)
          VALUES (NULL, ?, 'discovery', ?, ?, ?, 0, ?)
        `).run(reg, callStart, nowSec(), status, `ruleset ${rulesetId} errored: ${err.name}`);
      }
    }

    return Array.from(uniqueHouses).sort((a, b) => a - b);
  }

  // One region's ruleset index: the per-region discovery a newly enabled market in a
  // NEW region runs first. Fetches that region's own index for the given ruleset
  // (reusing the route-form memory), lists the house ids, upserts them into the houses
  // table for that region, logs one discovery pull_log row, and returns the id list.
  // The caller derives the (ruleset, faction) to id mapping from this id set.
  async function fetchRulesetIndex(reg, rulesetId) {
    const callStart = nowSec();
    try {
      const { form, res } = await resolveRouteForm(rulesetId, reg);
      if (!res || res.status !== 200 || !form) {
        if (log) log('warn', `blizzard: region ${reg} ruleset ${rulesetId} house index unavailable (status ${res ? res.status : 'no response'})`);
        db.prepare(`
          INSERT INTO pull_log (house_id, region, pull_kind, started_at, finished_at, http_status, entries, route_form, notes)
          VALUES (NULL, ?, 'discovery', ?, ?, ?, 0, ?, ?)
        `).run(reg, callStart, nowSec(), res ? res.status : null, form || null, `region ${reg} ruleset ${rulesetId} index unavailable`);
        return { ok: false, ids: [], status: res ? res.status : null };
      }
      const body = await parseJson(res, `region ${reg} ruleset ${rulesetId} house index`);
      const entries = Array.isArray(body && body.auctions)
        ? body.auctions
        : Array.isArray(body && body.houses)
          ? body.houses
          : Array.isArray(body) ? body : [];
      const ids = [];
      for (const entry of entries) {
        if (entry && Number.isInteger(entry.id)) ids.push(entry.id);
      }
      const seenAt = nowSec();
      for (const houseId of ids) mergeHouseRuleset(houseId, rulesetId, reg, seenAt);
      if (log) log('info', `blizzard: region ${reg} ruleset ${rulesetId} index listed ${ids.length} house(s) via ${form} form`);
      db.prepare(`
        INSERT INTO pull_log (house_id, region, pull_kind, started_at, finished_at, http_status, bytes, entries, route_form, notes)
        VALUES (NULL, ?, 'discovery', ?, ?, ?, ?, ?, ?, ?)
      `).run(reg, callStart, nowSec(), res.status, res.bytes, ids.length, form, `region ${reg} ruleset ${rulesetId} house index`);
      return { ok: true, ids, form };
    } catch (err) {
      const status = err && err.status ? err.status : null;
      if (err instanceof NotConfiguredError) throw err;
      if (log) log('warn', `blizzard: region ${reg} ruleset ${rulesetId} index errored (status ${status || 'none'}, ${err.name || 'error'})`);
      db.prepare(`
        INSERT INTO pull_log (house_id, region, pull_kind, started_at, finished_at, http_status, entries, notes)
        VALUES (NULL, ?, 'discovery', ?, ?, ?, 0, ?)
      `).run(reg, callStart, nowSec(), status, `region ${reg} ruleset ${rulesetId} errored: ${err.name}`);
      return { ok: false, ids: [], status };
    }
  }

  function mergeHouseRuleset(houseId, rulesetId, reg, seenAt) {
    const existing = db.prepare('SELECT ruleset_ids FROM houses WHERE house_id = ? AND region = ?').get(houseId, reg);
    let ids = [];
    if (existing) {
      try {
        const parsed = JSON.parse(existing.ruleset_ids || '[]');
        if (Array.isArray(parsed)) ids = parsed.filter(Number.isInteger);
      } catch (err) {
        ids = [];
      }
    }
    if (!ids.includes(rulesetId)) ids.push(rulesetId);
    const primary = ids.length > 0 ? rulesetId : null;
    db.prepare(`
      INSERT INTO houses (house_id, region, ruleset_ids, primary_ruleset_id, first_seen_at, last_seen_at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT (house_id, region) DO UPDATE SET
        ruleset_ids = excluded.ruleset_ids,
        primary_ruleset_id = excluded.primary_ruleset_id,
        last_seen_at = excluded.last_seen_at
    `).run(houseId, reg, JSON.stringify(ids), primary, seenAt, seenAt);
  }

  // One house dump pull. Uses If-Modified-Since when a prior Last-Modified was seen for
  // this exact endpoint; 304 means a no-op pull (zero entries). The region argument
  // routes the request at that region's host and namespace; without it the configured
  // region applies.
  async function pullHouse(houseId, regOverride) {
    const reg = typeof regOverride === 'string' && REGION_HOSTS[regOverride] ? regOverride : region();
    const row = db.prepare('SELECT * FROM houses WHERE house_id = ? AND region = ?').get(houseId, reg);
    const rulesetForUrl = row && Number.isInteger(row.primary_ruleset_id) ? row.primary_ruleset_id : RULESET_IDS[0];
    const path = `/data/wow/ruleset/${rulesetForUrl}/auctions/${houseId}`;
    const headers = row && row.last_modified_header ? { ifModifiedSince: row.last_modified_header, region: reg } : { region: reg };
    const startedAt = nowSec();
    try {
      const res = await apiFetch(path, { timeoutMs: REQUEST_TIMEOUT_MS, ...headers });
      if (res.status === 304) {
        return { status: 304, auctions: [], lastModified: row && row.last_modified_header ? row.last_modified_header : null, bytes: 0, ms: res.ms };
      }
      if (res.status !== 200) {
        return { status: res.status, auctions: [], lastModified: null, bytes: res.bytes, ms: res.ms };
      }
      const body = await parseJson(res, `house ${houseId} dump`);
      const auctions = Array.isArray(body && body.auctions) ? body.auctions : (Array.isArray(body) ? body : []);
      return { status: 200, auctions, lastModified: res.lastModified, bytes: res.bytes, ms: res.ms };
    } catch (err) {
      const status = err && err.status ? err.status : null;
      if (err instanceof NotConfiguredError) throw err;
      if (log) log('warn', `blizzard: house ${houseId} pull errored (status ${status || 'none'}, ${err.name || 'error'})`);
      return { status: status || 0, auctions: [], lastModified: null, bytes: 0, ms: Date.now() - startedAt * 1000, errorName: err.name || 'error' };
    }
  }

  // Static game data: item classes and subclasses for the category tree.
  async function syncItemClasses() {
    const reg = region();
    const res = await apiFetch('/data/wow/item-class/index', { namespaceKind: 'static' });
    if (res.status !== 200) throw new ApiError(`item class index answered http ${res.status}`, res.status);
    const body = await parseJson(res, 'item class index');
    const classes = Array.isArray(body && body.item_classes) ? body.item_classes : [];

    const upsertClass = db.prepare(`
      INSERT INTO item_classes (region, id, name, fetched_at) VALUES (?, ?, ?, ?)
      ON CONFLICT (region, id) DO UPDATE SET name = excluded.name, fetched_at = excluded.fetched_at
    `);

    let classCount = 0;
    let subclassCount = 0;
    const classRows = db.transaction(() => {
      for (const entry of classes) {
        if (!entry || !Number.isInteger(entry.id)) continue;
        const name = entry && typeof entry.name === 'string' ? entry.name : null;
        upsertClass.run(reg, entry.id, name, nowSec());
        classCount += 1;
      }
    });
    classRows();

    const upsertSubclass = db.prepare(`
      INSERT INTO item_subclasses (region, item_class_id, id, name, fetched_at) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT (region, item_class_id, id) DO UPDATE SET name = excluded.name, fetched_at = excluded.fetched_at
    `);

    for (const entry of classes) {
      const classId = entry && entry.id;
      if (!Number.isInteger(classId)) continue;
      let resSub;
      try {
        resSub = await apiFetch(`/data/wow/item-class/${classId}`, { namespaceKind: 'static' });
      } catch (err) {
        if (log) log('warn', `blizzard: subclass fetch for class ${classId} failed (${err.name || 'error'})`);
        continue;
      }
      if (resSub.status !== 200) continue;
      const subBody = await parseJson(resSub, `item class ${classId}`);
      const subclasses = Array.isArray(subBody && subBody.item_subclasses) ? subBody.item_subclasses : [];
      const write = db.transaction(() => {
        for (const sub of subclasses) {
          if (!sub || !Number.isInteger(sub.id)) continue;
          const subName = typeof sub.name === 'string' ? sub.name : null;
          upsertSubclass.run(reg, classId, sub.id, subName, nowSec());
          subclassCount += 1;
        }
      });
      write();
    }

    if (log) log('info', `blizzard: class sync stored ${classCount} classes and ${subclassCount} subclasses`);
    return { classes: classCount, subclasses: subclassCount };
  }

  // Item metadata fetch (one item). Kept defensive: the static data may not know every
  // id that appears in auctions (a documented gap in Forever: the static namespace lags
  // the live item ids; exact statuses recorded in the negative cache). Pseudo entities
  // (caged pets) are never fetched at all.
  async function fetchItemMetadata(itemId) {
    const reg = region();
    const pseudo = db.prepare("SELECT kind FROM item_kinds WHERE region = ? AND item_id = ? AND kind = 'pet-cage'").get(reg, itemId);
    if (pseudo) {
      return { ok: true, skippedPseudo: true, status: null };
    }
    metaCounters.inflight += 1;
    let result;
    try {
      result = await fetchItemMetadataUncached(reg, itemId);
    } finally {
      metaCounters.inflight = Math.max(0, metaCounters.inflight - 1);
    }
    if (result.ok && !result.skippedPseudo) metaCounters.fetchedNamed += 1;
    if (!result.ok) metaCounters.failed += 1;
    return result;
  }

  async function fetchItemMetadataUncached(reg, itemId) {
    let res;
    try {
      res = await apiFetch(`/data/wow/item/${itemId}`, { namespaceKind: 'static' });
    } catch (err) {
      db.prepare(`
        INSERT INTO items (region, id, name, quality, required_level, item_class_id, item_subclass_id, fetched_at, lookup_state)
        VALUES (?, ?, NULL, NULL, NULL, NULL, NULL, ?, 2)
        ON CONFLICT (region, id) DO UPDATE SET fetched_at = excluded.fetched_at, lookup_state = 2
      `).run(reg, itemId, nowSec());
      db.prepare(`
        INSERT INTO item_missing (region, item_id, last_checked, http_status)
        VALUES (?, ?, ?, NULL)
        ON CONFLICT (region, item_id) DO UPDATE SET last_checked = excluded.last_checked
      `).run(reg, itemId, nowSec());
      return { ok: false, status: err.status || null };
    }

    if (res.status === 404 || res.status === 400) {
      // Missing in static data (Forever build lag on classic-era ids): mark the negative
      // cache (retried at most daily) and keep the items row so names self-heal later.
      db.prepare(`
        INSERT INTO items (region, id, name, quality, required_level, item_class_id, item_subclass_id, fetched_at, lookup_state)
        VALUES (?, ?, NULL, NULL, NULL, NULL, NULL, ?, 2)
        ON CONFLICT (region, id) DO UPDATE SET fetched_at = excluded.fetched_at, lookup_state = 2
      `).run(reg, itemId, nowSec());
      db.prepare(`
        INSERT INTO item_missing (region, item_id, last_checked, http_status)
        VALUES (?, ?, ?, ?)
        ON CONFLICT (region, item_id) DO UPDATE SET last_checked = excluded.last_checked, http_status = excluded.http_status
      `).run(reg, itemId, nowSec(), res.status);
      return { ok: false, missing: true, status: res.status };
    }
    if (res.status !== 200) {
      // Other statuses (5xx and friends): neither named nor negatively cached; retried soon.
      return { ok: false, status: res.status };
    }

    const body = await parseJson(res, `item ${itemId}`);
    const name = body && typeof body.name === 'string' ? body.name : null;
    const qualityRaw = body ? body.quality : null;
    let quality = null;
    if (typeof qualityRaw === 'string') {
      quality = qualityRaw.toLowerCase();
    } else if (qualityRaw && typeof qualityRaw.name === 'string') {
      quality = qualityRaw.name.toLowerCase();
    } else if (qualityRaw && typeof qualityRaw.type === 'string') {
      quality = qualityRaw.type.toLowerCase();
    }
    const requiredLevel = body && Number.isFinite(Number(body.required_level)) ? Number(body.required_level) : (body && Number.isFinite(Number(body.requiredLevel)) ? Number(body.requiredLevel) : null);
    const classId = body && body.item_class && Number.isInteger(body.item_class.id) ? body.item_class.id : null;
    const subclassId = body && body.item_subclass && Number.isInteger(body.item_subclass.id) ? body.item_subclass.id : null;

    db.prepare(`
      INSERT INTO items (region, id, name, quality, required_level, item_class_id, item_subclass_id, fetched_at, lookup_state)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1)
      ON CONFLICT (region, id) DO UPDATE SET
        name = excluded.name,
        quality = excluded.quality,
        required_level = excluded.required_level,
        item_class_id = excluded.item_class_id,
        item_subclass_id = excluded.item_subclass_id,
        fetched_at = excluded.fetched_at,
        lookup_state = 1
    `).run(reg, itemId, name, quality, requiredLevel, classId, subclassId, nowSec());
    // A successful lookup invalidates the negative cache row (cache maintenance only;
    // the items row is the record and is never dropped).
    db.prepare('DELETE FROM item_missing WHERE region = ? AND item_id = ?').run(reg, itemId);
    return { ok: true, status: 200 };
  }

  // Background catch-up queue in memory: unknown item ids from snapshot pulls feed it;
  // the drain runs the ids through a bounded pool (4 to 8 in flight) without pacing, well
  // inside the documented rate limits. A priority lane holds ids visible on the page being
  // viewed so names self-heal near the reader.
  const pendingQueue = new Set();
  const queueOrder = [];
  const pendingPriority = new Set();
  const priorityOrder = [];

  function enqueueIds(ids, store) {
    for (const id of ids) {
      if (Number.isInteger(id) && !store.has(id)) {
        store.add(id);
        if (store === pendingPriority) priorityOrder.push(id);
        else queueOrder.push(id);
      }
    }
  }

  function enqueueItemIds(ids) {
    enqueueIds(ids, pendingQueue);
  }

  function enqueuePriorityIds(ids) {
    // Priority ids fall back to the normal queue when they are already queued there.
    enqueueIds(ids.filter((id) => !pendingQueue.has(id)), pendingPriority);
  }

  function queueSize() {
    return queueOrder.length + priorityOrder.length;
  }

  const MAX_INFLIGHT_LOOKUPS = 6;   // inside the 4 to 8 band the owner set; far below 100/s
  const MISSING_RETRY_SECONDS = 24 * 3600;

  // Takes the next candidate id honoring the priority lane, skipping ids whose negative
  // cache marks them recently missing (retried at most daily via the stale sweep).
  function takeCandidate() {
    let id = null;
    if (priorityOrder.length > 0) {
      id = priorityOrder.shift();
      pendingPriority.delete(id);
    } else if (queueOrder.length > 0) {
      id = queueOrder.shift();
      pendingQueue.delete(id);
    }
    return id;
  }

  // Drain up to `budget` ids with bounded concurrency. A hard iteration cap guarantees the
  // event loop always gets its turn back (package A hardening: diagnose loops rather than
  // starve the server). Returns the outcome counters.
  async function drainItemQueue({ budget, shouldStop }) {
    const reg = region();
    const now = nowSec();
    const staleAfter = now - LOOKUP_STALE_DAYS * 86400;
    let processed = 0;
    let fetched = 0;
    let failed = 0;
    let iterations = 0;
    const MAX_ITERATIONS = budget * 10 + 2000;
    const inflight = new Set();

    const reapOne = async () => {
      const done = await Promise.race(inflight);
      inflight.delete(done.holder.keyed);
      if (done.r.ok && !done.r.skippedPseudo) fetched += 1; else if (!done.r.ok) failed += 1;
    };

    try {
      while (processed < budget && !(shouldStop && shouldStop())) {
        iterations += 1;
        if (iterations > MAX_ITERATIONS) {
          if (log) log('warn', `blizzard: metadata drain hit its iteration cap (${iterations} iterations, ${queueSize()} ids still queued): bailing out to protect the event loop`);
          break;
        }
        if (inflight.size > 0) await reapOne();
        if (inflight.size >= MAX_INFLIGHT_LOOKUPS) continue;

        const id = takeCandidate();
        if (id === null) break;
        const known = db.prepare('SELECT lookup_state, fetched_at FROM items WHERE region = ? AND id = ?').get(reg, id);
        if (known && known.lookup_state === 1 && Number(known.fetched_at) > staleAfter) continue; // fresh, skip silently
        const missing = db.prepare('SELECT last_checked FROM item_missing WHERE region = ? AND item_id = ?').get(reg, id);
        if (missing && now - Number(missing.last_checked) < MISSING_RETRY_SECONDS) continue; // negative cache: retried daily
        processed += 1;
        const task = fetchItemMetadata(id).catch(() => ({ ok: false, status: null }));
        // The keyed promise must carry ITSELF as the reaper's identity, otherwise the
        // inflight set never shrinks (the package A hang: an ever-racing set with a
        // trailing reap loop that can never converge).
        const keyedHolder = {};
        keyedHolder.keyed = task.then((r) => ({ holder: keyedHolder, r }));
        inflight.add(keyedHolder.keyed);
      }
      while (inflight.size > 0) await reapOne();
    } catch (err) {
      // Pool must never wedge the poller: surface the failure, keep counters honest.
      failed += inflight.size;
      inflight.clear();
      throw err;
    }
    return { processed, fetched, failed, remaining: queueSize() };
  }

  // Sweep: retry negatively cached item lookups at a bounded rate (daily cadence).
  function enqueueStaleFailedLookups(limit) {
    const reg = region();
    const staleAfter = nowSec() - MISSING_RETRY_SECONDS;
    const rows = db.prepare(`
      SELECT cm.item_id AS id FROM item_missing cm
      WHERE cm.region = ? AND cm.last_checked < ?
      ORDER BY cm.last_checked ASC
      LIMIT ?
    `).all(reg, staleAfter, limit || 100);
    enqueueItemIds(rows.map((r) => r.id));
    return rows.length;
  }

  function clearItemQueue() {
    pendingQueue.clear();
    queueOrder.length = 0;
    pendingPriority.clear();
    priorityOrder.length = 0;
  }

  // Status page summary: token state only (no values).
  function tokenStateSummary() {
    if (!credentialsStore.isConfigured()) return { state: 'not-configured' };
    const row = db.prepare('SELECT * FROM token_cache WHERE id = 1').get();
    if (!row || !row.access_token || !row.expires_at) return { state: 'absent' };
    const hoursLeft = (Number(row.expires_at) - nowSec()) / 3600;
    if (hoursLeft <= 0) return { state: 'expired', hoursLeft: 0 };
    return { state: 'valid', hoursLeft };
  }

  // One-off credential pair test for the wizard and settings forms: performs the client
  // credentials grant with the given values and reports the outcome WITHOUT storing or
  // logging anything. The acquired token is discarded here (the real client mints and
  // caches its own separately).
  async function testCredentialPair(clientId, clientSecret) {
    const id = String(clientId || '').trim();
    const secret = String(clientSecret || '').trim();
    if (!id || !secret) {
      return { ok: false, status: null, reason: 'enter both the client id and the client secret, or save a pair first and test it stored' };
    }
    const basic = Buffer.from(`${id}:${secret}`).toString('base64');
    let res;
    try {
      res = await fetch(TOKEN_URL, {
        method: 'POST',
        headers: {
          Authorization: `Basic ${basic}`,
          'Content-Type': 'application/x-www-form-urlencoded'
        },
        body: 'grant_type=client_credentials',
        signal: AbortSignal.timeout(30000)
      });
    } catch (err) {
      return { ok: false, status: null, reason: `network error reaching the token endpoint (${err.name || 'error'})` };
    }
    if (!res.ok) {
      const reason = res.status === 401 || res.status === 400
        ? 'this pair was rejected: check both the client id and the client secret (copy them again from the client page)'
        : `the token endpoint answered http ${res.status}`;
      if (log) log('info', `credentials: test connection failed with http ${res.status}`);
      return { ok: false, status: res.status, reason };
    }
    let body;
    try {
      body = await res.json();
    } catch (err) {
      return { ok: false, status: res.status, reason: 'the token endpoint returned unreadable json' };
    }
    const hours = Number.isFinite(Number(body.expires_in)) ? Math.max(0, Number(body.expires_in) / 3600) : null;
    if (log) log('info', 'credentials: test connection passed (token lifetime in hours, token itself never stored by this test)');
    return { ok: true, status: 200, expiresHours: hours };
  }

  return {
    isConfigured,
    getToken,
    apiFetch,
    resolveRouteForm,
    discoverHouses,
    fetchRulesetIndex,
    pullHouse,
    syncItemClasses,
    fetchItemMetadata,
    enqueueItemIds,
    enqueuePriorityIds,
    drainItemQueue,
    enqueueStaleFailedLookups,
    clearItemQueue,
    queueSize,
    tokenStateSummary,
    testCredentialPair,
    setEventSink,
    metadataCounters,
    inflightLookups
  };
}

module.exports = { createClient, REGION_HOSTS, RULESET_IDS, NotConfiguredError, ApiError };
