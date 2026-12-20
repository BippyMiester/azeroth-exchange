/* Item page chart terminal (package C2): candles by default with a volume pane below,
   interval chips, band overlays (min/normal/max), a listings depth view, a crosshair
   OHLC + EST time + percent-change readout, and a last-price line with an axis label.
   Intervals and toggles persist per user in localStorage. No popups anywhere. */
(function () {
  'use strict';
  var el = document.getElementById('chart');
  if (!el || !window.LightweightCharts) return;

  var itemId = el.getAttribute('data-item-id');
  var showMaxDefault = el.getAttribute('data-show-max') === 'true';
  var status = document.getElementById('chart-status');
  var emptyPanel = document.getElementById('chart-empty');
  var asof = document.getElementById('chart-asof');
  var readout = document.getElementById('term-readout');
  var depthNote = document.getElementById('depth-note');

  var TF_STORAGE = 'azx-terminal-interval';
  var OVERLAY_STORAGE = 'azx-terminal-overlays';
  var DEPTH_STORAGE = 'azx-terminal-depth';
  var VALID = ['24h', '7d', '30d', 'all'];

  var state = {
    tf: '24h',
    mode: 'candles',
    overlays: { min: false, normal: false, max: showMaxDefault },
    chart: null,
    priceSeries: null,
    volumeSeries: null,
    bandSeries: {},
    depthSeries: [],
    candles: null,
    lastClose: null,
    prevClose: null
  };

  try {
    var savedTf = localStorage.getItem(TF_STORAGE);
    if (savedTf && VALID.indexOf(savedTf) !== -1) state.tf = savedTf;
    var savedOverlays = localStorage.getItem(OVERLAY_STORAGE);
    if (savedOverlays) {
      var parsed = JSON.parse(savedOverlays);
      if (typeof parsed.min === 'boolean') state.overlays.min = parsed.min;
      if (typeof parsed.normal === 'boolean') state.overlays.normal = parsed.normal;
      if (typeof parsed.max === 'boolean') state.overlays.max = parsed.max;
    }
  } catch (e) { /* storage unavailable: keep defaults */ }

  function setStatus(text) {
    if (status) status.textContent = text;
  }

  // The scope caption line: the series response carries the market caption (one market
  // at a time); update it whenever the response names a market.
  function renderScopeCaption(data) {
    var caption = document.getElementById('term-caption');
    if (!caption) return;
    var scope = data && data.scope ? data.scope : null;
    if (scope && scope.caption) {
      caption.hidden = false;
      caption.textContent = scope.caption;
    }
  }

  // The collecting-state copy for a market scope with zero snapshots: the page context
  // carries the active source's facts (history start from its first pull).
  function activeSourceFact() {
    var raw = el.getAttribute('data-active-source');
    if (!raw) return null;
    try {
      return JSON.parse(raw);
    } catch (err) {
      return null;
    }
  }

  function renderEmptyState(scope) {
    if (!emptyPanel) return;
    var fact = activeSourceFact();
    var title = document.getElementById('chart-empty-title');
    var body = document.getElementById('chart-empty-text');
    if (scope && scope.kind === 'market' && fact) {
      var when = null;
      if (fact.firstSnapshotAtSec) when = estTime(fact.firstSnapshotAtSec);
      else if (fact.historyStartAtSec) when = estTime(fact.historyStartAtSec);
      if (title) title.textContent = 'No data for ' + fact.label + ' yet';
      if (body) {
        body.textContent = when
          ? 'This market has an empty history at this item: collecting data since ' + when
              + ' (the item may exist only in the other enabled markets).'
          : 'This market has an empty history at this item: it starts collecting as soon as its next pull lands.';
      }
      return;
    }
    if (title) title.textContent = 'No price points in this timeframe';
    if (body) body.textContent = 'This item has snapshots, but none fall inside the selected timeframe. Try a longer one.';
  }

  // The per-request source: the URL's source parameter is the single truth; when it is
  // absent the page context already names the server-resolved default market, so the
  // chart follows EXACTLY the market the page rendered (the owner order: one market at
  // a time; storage alone never picks the market for a page view).
  function activeSourceParam() {
    try {
      var params = new URLSearchParams(window.location.search);
      var src = params.get('source');
      if (src) return String(src).trim().toLowerCase().replace(/:/g, '|');
    } catch (err) { /* URL parsing unavailable */ }
    return '';
  }

  function scopedUrl(path) {
    var src = activeSourceParam();
    if (!src) {
      // The page context's own market (the server-resolved default or explicit scope).
      try {
        var fact = JSON.parse(el.getAttribute('data-active-source') || 'null');
        if (fact && fact.key) src = fact.key;
      } catch (err) { /* malformed context attribute: the API answers its default */ }
    }
    if (!src) return path;
    return path + (path.indexOf('?') !== -1 ? '&' : '?') + 'source=' + encodeURIComponent(src);
  }

  // The display timezone the page rendered under (storage stays UTC; the label comes
  // from the settings displayTimezone).
  var displayTz = (el.getAttribute('data-display-tz') || '').trim() || 'America/New_York';

  function copper(price) {
    if (!Number.isFinite(Number(price))) return '-';
    var v = Math.round(Number(price));
    var g = Math.floor(v / 10000);
    var s = Math.floor((v % 10000) / 100);
    var c = v % 100;
    var parts = [];
    if (g > 0) parts.push(g.toLocaleString('en-US') + 'g');
    if (s > 0) parts.push(s + 's');
    if (c > 0 || parts.length === 0) parts.push(c + 'c');
    return parts.join(' ');
  }

  function estTime(unixSeconds) {
    if (!Number.isFinite(Number(unixSeconds))) return '-';
    try {
      return new Intl.DateTimeFormat('en-US', {
        timeZone: displayTz,
        month: 'short',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        hour12: false
      }).format(new Date(Number(unixSeconds) * 1000));
    } catch (e) {
      return new Date(Number(unixSeconds) * 1000).toISOString();
    }
  }

  var SERIES_COLORS = { min: '#4f8ede', normal: '#ffc46e', max: '#ff7a85' };
  var UP = '#58e6a9';
  var DOWN = '#ff7a85';

  function destroyChart() {
    if (state.chart) {
      try { state.chart.remove(); } catch (e) { /* already gone */ }
    }
    state.chart = null;
    state.priceSeries = null;
    state.volumeSeries = null;
    state.bandSeries = {};
    state.depthSeries = [];
  }

  function buildChart() {
    state.chart = LightweightCharts.createChart(el, {
      autoSize: true,
      layout: {
        background: { color: 'transparent' },
        textColor: '#8ea0af'
      },
      grid: {
        vertLines: { color: '#1c242d' },
        horzLines: { color: '#1c242d' }
      },
      timeScale: { timeVisible: true, secondsVisible: false },
      rightPriceScale: { borderColor: '#262f3a' },
      crosshair: {
        vertLine: { color: '#64778a', labelBackgroundColor: '#262f3a' },
        horzLine: { color: '#64778a', labelBackgroundColor: '#262f3a' }
      },
      localization: { priceFormatter: function (p) { return copper(p); } }
    });
  }

  function buildCandleSeries() {
    state.priceSeries = state.chart.addSeries(LightweightCharts.CandlestickSeries, {
      upColor: UP,
      downColor: DOWN,
      wickVisible: true,
      wickColor: '#46515e',
      borderVisible: true,
      borderColor: '#46515e',
      priceFormat: { type: 'price', precision: 0, minMove: 1 }
    });
    try {
      state.volumeSeries = state.chart.addSeries(LightweightCharts.HistogramSeries, {
        priceScaleId: 'volpane',
        priceFormat: { type: 'volume' },
        color: '#46515e'
      }, 1);
      var panes = state.chart.panes ? state.chart.panes() : null;
      if (panes && panes.length > 1 && panes[1].setStretchFactor) {
        panes[0].setStretchFactor(4);
        panes[1].setStretchFactor(1);
      }
    } catch (e) {
      // Older engine builds without panes: overlay the volume at the pane bottom.
      state.volumeSeries = state.chart.addSeries(LightweightCharts.HistogramSeries, {
        priceScaleId: 'vol',
        priceFormat: { type: 'volume' }
      });
      state.chart.priceScale('vol').applyOptions({ scaleMargins: { top: 0.85, bottom: 0 } });
    }
  }

  function buildBandSeries() {
    ['min', 'normal', 'max'].forEach(function (key) {
      state.bandSeries[key] = state.chart.addSeries(LightweightCharts.LineSeries, {
        color: SERIES_COLORS[key],
        lineWidth: 1,
        priceLineVisible: false,
        lastValueVisible: false,
        crosshairMarkerVisible: false,
        visible: state.overlays[key]
      });
    });
  }

  function applyOverlays() {
    ['min', 'normal', 'max'].forEach(function (key) {
      var btn = document.querySelector('[data-series="' + key + '"]');
      if (btn) {
        btn.classList.toggle('is-active', state.overlays[key]);
        btn.setAttribute('aria-pressed', state.overlays[key] ? 'true' : 'false');
      }
      try { localStorage.setItem(OVERLAY_STORAGE, JSON.stringify(state.overlays)); } catch (e) { /* ignore */ }
      if (state.chart && state.bandSeries[key] && state.mode === 'candles') {
        state.bandSeries[key].applyOptions({ visible: state.overlays[key] });
      }
    });
  }

  function renderReadout(candle, asOfText, prevCloseOverride) {
    if (!readout) return;
    if (!candle) {
      readout.textContent = 'O - H - L - C - : -';
      return;
    }
    var base = prevCloseOverride !== undefined && prevCloseOverride !== null
      ? prevCloseOverride
      : candle.open;
    var pct = (base !== null && base !== undefined && base !== 0)
      ? (((candle.close - base) / base) * 100)
      : null;
    var pctText = pct === null ? '' : ' (' + (pct > 0 ? '+' : '') + pct.toFixed(2) + '%)';
    readout.textContent =
      'O ' + copper(candle.open) +
      '  H ' + copper(candle.high) +
      '  L ' + copper(candle.low) +
      '  C ' + copper(candle.close) +
      '  ' + (asOfText || '') + ' (ET)' +
      (pctText ? '  ' + pctText.trim() : '');
  }

  function loadCandles() {
    setStatus('Loading: ' + state.tf + ' interval');
    fetch(scopedUrl('/api/item/' + itemId + '/series?tf=' + encodeURIComponent(state.tf)), {
      headers: { Accept: 'application/json' }
    })
      .then(function (res) {
        if (!res.ok) throw new Error('series request answered ' + res.status);
        return res.json();
      })
      .then(function (data) {
        renderScopeCaption(data);
        buildChart();
        buildCandleSeries();
        buildBandSeries();
        var candles = data.candles || [];
        var lastClose = data.lastClose;
        var prevClose = data.prevClose;
        state.candles = candles;
        state.lastClose = lastClose;
        state.prevClose = prevClose;
        if (candles.length === 0 || !lastClose) {
          if (emptyPanel) emptyPanel.hidden = false;
          el.hidden = false;
          renderEmptyState(data && data.scope ? data.scope : null);
          setStatus('No price points in this timeframe: try a longer one');
          renderReadout(null);
          return;
        }
        if (emptyPanel) emptyPanel.hidden = true;
        el.hidden = false;
        state.priceSeries.setData(candles);
        if (state.volumeSeries) {
          state.volumeSeries.setData(candles.map(function (c) {
            var isUp = c.close >= c.open;
            return { time: c.time, value: c.volume, color: isUp ? 'rgba(70, 194, 106, 0.55)' : 'rgba(229, 97, 92, 0.55)' };
          }));
        }
        var bands = (data.series || {});
        ['min', 'normal', 'max'].forEach(function (key) {
          if (state.bandSeries[key]) state.bandSeries[key].setData(bands[key] || []);
        });
        if (state.priceSeries && state.priceSeries.createPriceLine) {
          state.priceSeries.createPriceLine({
            price: lastClose,
            color: '#ffc46e',
            lineWidth: 1,
            lineStyle: LightweightCharts.LineStyle.Dashed,
            axisLabelVisible: true,
            title: 'Last'
          });
        }
        // The newest snapshot readout (crosshair-free default).
        var last = candles[candles.length - 1];
        var prev = candles.length > 1 ? candles[candles.length - 2] : null;
        var asOf = (data.latest && data.latest.asOfText)
          ? estTime(data.latest.time)
          : estTime(last.time);
        renderReadout(last, asOf, prev ? prev.close : last.open);
        if (data.latest) {
          if (asof) asof.textContent = data.latest.asOfText + ' : ' + (data.latest.sourceLabel || '');
        }
        setStatus('Updated: ' + candles.length + ' candle(s) loaded');
        // Crosshair readout: OHLC + EST time + percent change vs the previous close.
        state.chart.subscribeCrosshairMove(function (param) {
          if (!param || param.time === undefined || !state.candles) {
            var lastC = state.candles ? state.candles[state.candles.length - 1] : null;
            var prevC = state.candles && state.candles.length > 1 ? state.candles[state.candles.length - 2] : null;
            renderReadout(lastC, lastC ? estTime(lastC.time) : '', prevC ? prevC.close : (lastC ? lastC.open : undefined));
            return;
          }
          for (var i = 0; i < state.candles.length; i += 1) {
            if (state.candles[i].time === param.time) {
              var candle = state.candles[i];
              var prev = i > 0 ? state.candles[i - 1] : null;
              var prevClose = prev ? prev.close : candle.open;
              renderReadout(candle, estTime(candle.time), prevClose);
              return;
            }
          }
        });
        state.chart.timeScale().fitContent();
      })
      .catch(function (err) {
        setStatus('Chart data unavailable (' + (err && err.message ? err.message : 'request failed') + ')');
      });
  }

  function loadDepth() {
    setStatus('Loading depth');
    fetch(scopedUrl('/api/item/' + itemId + '/depth'), { headers: { Accept: 'application/json' } })
      .then(function (res) {
        if (!res.ok) throw new Error('depth request answered ' + res.status);
        return res.json();
      })
      .then(function (data) {
        buildChart();
        el.hidden = false;
        if (emptyPanel) emptyPanel.hidden = true;
        if (depthNote) depthNote.hidden = false;
        if (!data.has) {
          if (emptyPanel) {
            emptyPanel.querySelector('h3').textContent = 'No captured depth yet';
            emptyPanel.querySelector('p').textContent = data.note || 'Buckets exist only for snapshots taken after depth capture landed.';
            emptyPanel.hidden = false;
          }
          el.hidden = true;
          setStatus('Depth empty for this item');
          renderReadout(null);
          return;
        }
        var below = (data.curves && data.curves.below) || [];
        var above = (data.curves && data.curves.above) || [];
        if (below.length === 0 && above.length === 0) {
          setStatus('Depth empty for this item');
          renderReadout(null);
          return;
        }
        // Price on the x axis: lightweight-charts keeps a time-like ascending axis, so the
        // depth curves ride it with price as the coordinate and copper-formatted tick marks.
        var priceAxisFormatter = function (p) { return copper(Math.round(Number(p))); };
        state.chart.applyOptions({
          localization: {
            timeFormatter: priceAxisFormatter
          },
          timeScale: {
            timeVisible: false,
            secondsVisible: false,
            tickMarkFormatter: function (time) { return copper(Math.round(Number(time))); }
          }
        });
        var bidSeries = state.chart.addSeries(LightweightCharts.AreaSeries, {
          lineColor: '#46c26a',
          topColor: 'rgba(70, 194, 106, 0.30)',
          bottomColor: 'rgba(70, 194, 106, 0.04)',
          lineWidth: 2,
          priceFormat: { type: 'price', precision: 0, minMove: 1 }
        });
        bidSeries.setData(below.map(function (p) { return { time: p.price, value: p.cum }; }));

        var askSeries = state.chart.addSeries(LightweightCharts.AreaSeries, {
          lineColor: '#e5615c',
          topColor: 'rgba(229, 97, 92, 0.30)',
          bottomColor: 'rgba(229, 97, 92, 0.04)',
          lineWidth: 2,
          priceFormat: { type: 'price', precision: 0, minMove: 1 }
        });
        var ascendingAbove = above.slice(0).reverse();
        askSeries.setData(ascendingAbove.map(function (p) { return { time: p.price, value: p.cum }; }));

        readout.textContent = 'Listing depth (snapshotted) split at ' + (data.splitText || copper(data.splitPrice)) +
          ': ' + (data.totals ? data.totals.below.toLocaleString('en-US') : '0') + ' listed below, ' +
          (data.totals ? data.totals.above.toLocaleString('en-US') : '0') + ' above, captured ' + (data.asOfText || '') + ' (ET)' +
          (data.viewTruncated ? ' (deep tail truncated on display)' : '');
        setStatus('Listing depth loaded from ' + (data.asOfText || 'the latest snapshot') + ' (ET)');
        state.chart.timeScale().fitContent();
      })
      .catch(function (err) {
        setStatus('Depth data unavailable (' + (err && err.message ? err.message : 'request failed') + ')');
      });
  }

  function load() {
    destroyChart();
    if (depthNote) depthNote.hidden = true;
    if (state.mode === 'depth') loadDepth();
    else loadCandles();
  }

  // Interval chips.
  var tfButtons = Array.prototype.slice.call(document.querySelectorAll('#term-intervals .tf'));
  tfButtons.forEach(function (btn) {
    var tf = btn.getAttribute('data-interval');
    if (tf === state.tf) {
      tfButtons.forEach(function (b) { b.classList.toggle('is-active', b === btn); b.setAttribute('aria-pressed', b === btn ? 'true' : 'false'); });
    }
    btn.addEventListener('click', function () {
      if (tf === state.tf) return;
      state.tf = tf;
      state.mode = 'candles';
      var depthBtn = document.querySelector('[data-depth]');
      if (depthBtn) { depthBtn.classList.remove('is-active'); depthBtn.setAttribute('aria-pressed', 'false'); }
      tfButtons.forEach(function (b) {
        var isActive = b === btn;
        b.classList.toggle('is-active', isActive);
        b.setAttribute('aria-pressed', isActive ? 'true' : 'false');
      });
      try { localStorage.setItem(TF_STORAGE, state.tf); } catch (e) { /* ignore */ }
      load();
    });
  });

  // Series overlay chips.
  var seriesButtons = Array.prototype.slice.call(document.querySelectorAll('[data-series]'));
  seriesButtons.forEach(function (btn) {
    var key = btn.getAttribute('data-series');
    btn.classList.toggle('is-active', state.overlays[key]);
    btn.setAttribute('aria-pressed', state.overlays[key] ? 'true' : 'false');
    btn.addEventListener('click', function () {
      state.overlays[key] = !state.overlays[key];
      applyOverlays();
    });
  });

  // Depth toggle.
  var depthBtn = document.querySelector('[data-depth]');
  if (depthBtn) {
    try {
      if (localStorage.getItem(DEPTH_STORAGE) === '1') {
        state.mode = 'depth';
        depthBtn.classList.add('is-active');
        depthBtn.setAttribute('aria-pressed', 'true');
      }
    } catch (e) { /* ignore */ }
    depthBtn.addEventListener('click', function () {
      var entering = state.mode !== 'depth';
      state.mode = entering ? 'depth' : 'candles';
      depthBtn.classList.toggle('is-active', entering);
      depthBtn.setAttribute('aria-pressed', entering ? 'true' : 'false');
      try { localStorage.setItem(DEPTH_STORAGE, entering ? '1' : '0'); } catch (e) { /* ignore */ }
      load();
    });
  }

  applyOverlays();
  load();
})();
