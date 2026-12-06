/* Passive, causal diagnostics only. Never a signal, score or execution gate. */
(function (root, factory) {
  'use strict';
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = factory(() => require('./smc.js'));
  } else {
    root.MarketState = factory(() => typeof SmcCore !== 'undefined' ? SmcCore : root.SmcCore);
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function (getCore) {
  'use strict';
  const VERSION = 'market-state-v1';
  const PARAMETERS = Object.freeze({ atrPeriod: 14, atrHistory: 100,
    quantiles: Object.freeze([1 / 3, 2 / 3]), quantileMethod: 'linear',
    quantileTiePolicy: 'collapsed-equal-mid;otherwise-low-inclusive-high-inclusive',
    vhfPeriod: 28, vhfThreshold: 0.30, erPeriod: 16, adxPeriod: 14,
    emaFast: 20, emaSlow: 50, minimumBars: 114,
    atrSeed: 'SmcCore.wilderAtr:first-range', emaSeed: 'SmcCore.ema:first-close',
    adxWarmupBars: 30, closeRule: 'endT<asOf', diagnosticOnly: true });
  const prepared = new WeakSet();
  const finite = x => typeof x === 'number' && Number.isFinite(x);
  const time = x => Number.isSafeInteger(x) && x >= 0;
  const interval = x => Number.isSafeInteger(x) && x > 0;
  const fields = ['atrPct', 'vhf', 'er', 'adx', 'ema20', 'ema50', 'qLow', 'qHigh'];
  const clean = x => finite(x) ? x : null;
  function features(values) {
    return Object.freeze(Object.fromEntries(fields.map(k => [k, clean(values && values[k])])));
  }
  function unknown(reason, ms, asOf, bar, index, values, source) {
    const closed = bar && time(bar.endT) && time(asOf) && bar.endT < asOf;
    return Object.freeze({ version: VERSION, observedAt: time(asOf) ? asOf : null,
      parameters: PARAMETERS, quality: 'unknown', reason,
      intervalMs: interval(ms) ? ms : null, closeTime: closed ? bar.endT : null,
      availableAt: closed && time(bar.endT + 1) ? bar.endT + 1 : null,
      source: source || Object.freeze({ index: Number.isInteger(index) ? index : null,
        t: closed && time(bar.t) ? bar.t : null, endT: closed ? bar.endT : null }),
      features: features(values), volatility: 'unknown', efficiency: 'unknown',
      direction: 'unknown', key: 'unknown', label: '状态未知' });
  }
  function observed(state, asOf) { return Object.freeze({ ...state, observedAt: asOf }); }
  function quantile(sorted, q) {
    const p = (sorted.length - 1) * q, lo = Math.floor(p), hi = Math.ceil(p);
    return sorted[lo] + (sorted[hi] - sorted[lo]) * (p - lo);
  }
  function validBar(b, ms) {
    return b && time(b.t) && time(b.endT) && time(b.t + ms) && b.endT === b.t + ms - 1 &&
      [b.o, b.h, b.l, b.c].every(x => finite(x) && x > 0) &&
      b.h >= Math.max(b.o, b.c, b.l) && b.l <= Math.min(b.o, b.c);
  }
  function copyBar(b) {
    try {
      if (!b || typeof b !== 'object') return Object.freeze({});
      return Object.freeze({ t: b.t, endT: b.endT, o: b.o, h: b.h, l: b.l, c: b.c });
    } catch (_) { return Object.freeze({}); }
  }
  function computeSegment(bars, start, stop, states, ms, core) {
    if (stop <= start) return;
    const run = bars.slice(start, stop), closes = run.map(b => b.c);
    const atr = core.wilderAtr(run, PARAMETERS.atrPeriod), adx = core.adx(run, PARAMETERS.adxPeriod);
    const fast = core.ema(closes, PARAMETERS.emaFast), slow = core.ema(closes, PARAMETERS.emaSlow);
    const atrPct = atr.map((a, j) => clean(a / closes[j] * 100));
    for (let j = 0; j < run.length; j++) {
      const index = start + j, b = run[j], asOf = b.endT + 1;
      const source = Object.freeze({ index, t: b.t, endT: b.endT,
        segmentStartTime: run[0].t, contiguousBars: j + 1,
        atrHistoryCount: Math.min(100, Math.max(0, j - 13)),
        thresholdLastCloseTime: j ? run[j - 1].endT : null });
      const f = { atrPct: j >= 13 ? atrPct[j] : null,
        adx: j + 1 >= PARAMETERS.adxWarmupBars ? clean(adx[j]) : null,
        ema20: j >= 19 ? clean(fast[j]) : null, ema50: j >= 49 ? clean(slow[j]) : null };
      let vhfDenom = null;
      if (j >= 28) {
        let min = Infinity, max = -Infinity, sum = 0;
        // 28 closes for span, 28 changes (29 closes) for denominator.
        for (let k = j - 27; k <= j; k++) { min = Math.min(min, closes[k]); max = Math.max(max, closes[k]); }
        for (let k = j - 27; k <= j; k++) sum += Math.abs(closes[k] - closes[k - 1]);
        vhfDenom = sum; f.vhf = sum > 0 && finite(sum) ? clean((max - min) / sum) : null;
      }
      if (j >= 16) {
        let sum = 0;
        for (let k = j - 15; k <= j; k++) sum += Math.abs(closes[k] - closes[k - 1]);
        f.er = sum > 0 && finite(sum) ? clean(Math.abs(closes[j] - closes[j - 16]) / sum) : null;
      }
      if (j >= 113) {
        // Excludes current bar, and excludes the first 13 ATR seed/warmup outputs.
        const history = atrPct.slice(j - 100, j);
        if (history.every(finite)) {
          history.sort((a, b) => a - b);
          f.qLow = quantile(history, 1 / 3); f.qHigh = quantile(history, 2 / 3);
        }
      }
      let reason = j < 113 ? 'warmup' : vhfDenom === 0 ? 'zero-vhf-denominator' : null;
      // ER and ADX are diagnostics, never classification gates.
      if (!reason && !['atrPct', 'vhf', 'ema20', 'ema50', 'qLow', 'qHigh'].every(k => finite(f[k]))) reason = 'non-finite-feature';
      if (reason) { states[index] = unknown(reason, ms, asOf, b, index, f, source); continue; }
      const volatility = f.qLow === f.qHigh ? (f.atrPct < f.qLow ? 'low' : f.atrPct > f.qHigh ? 'high' : 'mid') :
        f.atrPct <= f.qLow ? 'low' : f.atrPct >= f.qHigh ? 'high' : 'mid';
      const efficiency = f.vhf >= PARAMETERS.vhfThreshold ? 'trend' : 'range';
      const direction = b.c > f.ema20 && f.ema20 > f.ema50 ? 'bull' :
        b.c < f.ema20 && f.ema20 < f.ema50 ? 'bear' : 'mixed';
      states[index] = Object.freeze({ version: VERSION, observedAt: asOf, parameters: PARAMETERS,
        quality: 'ok', intervalMs: ms, closeTime: b.endT, availableAt: asOf, source,
        features: features(f), volatility, efficiency, direction, key: volatility + '/' + efficiency,
        label: ({ low: '低波', mid: '中波', high: '高波' })[volatility] + '/' +
          (efficiency === 'trend' ? '趋势效率高' : '趋势效率低') });
    }
  }
  function prepare(input, options) {
    let ms = null, bars = [], states = [], reason = null;
    try {
      ms = options && options.intervalMs;
      if (!interval(ms)) reason = 'invalid-interval';
      else if (!Array.isArray(input)) reason = 'missing-data';
      else {
        bars = Array.from(input, copyBar); states = new Array(bars.length);
        let core;
        try { core = getCore(); } catch (_) { /* passive failure */ }
        if (!core || !['wilderAtr', 'adx', 'ema'].every(k => typeof core[k] === 'function')) reason = 'smc-unavailable';
        else {
          let start = 0, previous = null;
          for (let i = 0; i < bars.length; i++) {
            const b = bars[i]; let error = validBar(b, ms) ? null : 'invalid-bar';
            if (!error && previous && time(previous.t)) {
              if (b.t === previous.t) error = 'duplicate';
              else if (b.t < previous.t) error = 'out-of-order';
              else if (b.t - previous.t !== ms) error = 'gap';
            }
            if (error) {
              computeSegment(bars, start, i, states, ms, core);
              states[i] = unknown(error, ms, time(b.endT + 1) ? b.endT + 1 : null, b, i);
              // Discontinuity is disclosed, not silently skipped/filled. Rewarm next run.
              start = i + 1;
            }
            previous = b;
          }
          computeSegment(bars, start, bars.length, states, ms, core);
        }
      }
    } catch (_) { reason = 'invalid-data'; }
    if (reason) states = bars.map((b, i) => unknown(reason, ms, time(b.endT + 1) ? b.endT + 1 : null, b, i));
    const result = Object.freeze({ kind: 'market-state-prepared-v1', version: VERSION,
      parameters: PARAMETERS, intervalMs: interval(ms) ? ms : null, reason,
      bars: Object.freeze(bars), states: Object.freeze(states) });
    prepared.add(result); return result;
  }
  function getMs(data, options) {
    return options && options.intervalMs !== undefined ? options.intervalMs : prepared.has(data) ? data.intervalMs : null;
  }
  function getAsOf(options) { return options && options.asOf !== undefined ? options.asOf : Date.now(); }
  function at(data, index, options) {
    let ms = null, asOf = null;
    try {
      ms = getMs(data, options); asOf = getAsOf(options);
      if (!time(asOf)) return unknown('invalid-asof', ms, asOf);
      if (!interval(ms)) return unknown('invalid-interval', ms, asOf);
      if (!Number.isInteger(index) || index < 0) return unknown('invalid-index', ms, asOf, null, index);
      const p = prepared.has(data) ? data : prepare(Array.isArray(data) ? data.slice(0, index + 1) : data, { intervalMs: ms });
      if (p.intervalMs !== ms) return unknown('interval-mismatch', ms, asOf);
      if (p.reason) return unknown(p.reason, ms, asOf);
      if (index >= p.bars.length) return unknown(p.bars.length ? 'invalid-index' : 'missing-data', ms, asOf, null, index);
      const b = p.bars[index];
      if (time(b.endT) && b.endT >= asOf) return unknown('not-closed', ms, asOf, null, index);
      return observed(p.states[index] || unknown('invalid-bar', ms, asOf, b, index), asOf);
    } catch (_) { return unknown('invalid-data', ms, asOf); }
  }
  function atTime(data, asOf, options) {
    let ms = null;
    try {
      ms = getMs(data, options);
      if (!time(asOf)) return unknown('invalid-asof', ms, asOf);
      if (!interval(ms)) return unknown('invalid-interval', ms, asOf);
      const isPrepared = prepared.has(data), bars = isPrepared ? data.bars : data;
      if (!Array.isArray(bars)) return unknown('missing-data', ms, asOf);
      if (isPrepared && data.intervalMs !== ms) return unknown('interval-mismatch', ms, asOf);
      if (isPrepared && data.reason) return unknown(data.reason, ms, asOf);
      let index = -1;
      // Ordered source prefix only; never sort or search past an unclosed/future bar.
      for (let i = 0; i < bars.length; i++) {
        const b = bars[i];
        if (b && ((time(b.t) && b.t >= asOf) || (time(b.endT) && b.endT >= asOf))) break;
        index = i;
      }
      if (index < 0) return unknown(bars.length ? 'no-closed-bar' : 'missing-data', ms, asOf);
      return at(data, index, { intervalMs: ms, asOf });
    } catch (_) { return unknown('invalid-data', ms, asOf); }
  }
  function snapshot(input, options) {
    let asOf = null;
    try {
      asOf = getAsOf(options); const d = input || {};
      return Object.freeze({ version: VERSION, observedAt: time(asOf) ? asOf : null,
        recordMode: options && options.mode || 'shadow-forward',
        ltf: atTime(d.ltf, asOf, { intervalMs: d.ltfIntervalMs }),
        htf: atTime(d.htf, asOf, { intervalMs: d.htfIntervalMs }) });
    } catch (_) {
      return Object.freeze({ version: VERSION, observedAt: time(asOf) ? asOf : null,
        recordMode: 'shadow-forward', ltf: unknown('invalid-data', null, asOf), htf: unknown('invalid-data', null, asOf) });
    }
  }
  function format(value) {
    try {
      if (value && (value.ltf || value.htf)) return '1h ' + format(value.ltf) + ' · 4h ' + format(value.htf);
      if (!value || value.quality !== 'ok') return '状态未知';
      return value.label || '状态未知';
    } catch (_) { return '状态未知'; }
  }
  return Object.freeze({ VERSION, PARAMETERS, prepare, at, atTime, snapshot, format });
});
