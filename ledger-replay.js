/* OI Radar causal ledger replay. No I/O; Binance timestamps are inclusive.
 * Default/fixed production timeline: 5m. Never switch interval on a live cursor.
 * Discard the candle containing openedAt unless openedAt equals its open time:
 * OHLC cannot distinguish pre-entry ticks. The same rule applies to limit orders.
 * auditedThrough is the inclusive endT of the last consumed contiguous bar.
 * Legacy hitTp1 without a cursor must be rebuilt, never replayed as fresh state.
 */
(function (root, factory) {
  'use strict';
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.LedgerReplay = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';
  const DEFAULT_INTERVAL = 300000;
  const ACTIVE = new Set(['pending', 'open']);
  const TERMINAL = new Set(['cancelled', 'sl_loss', 'be_win', 'tp2_win', 'time_exit']);
  function fail(code, message) {
    const e = new Error(message); e.code = code; throw e;
  }
  function number(value, name) {
    if (!((typeof value === 'number') ||
      (typeof value === 'string' && value.trim() !== '')) || !Number.isFinite(Number(value))) {
      fail('INVALID_NUMBER', name + ' must be finite');
    }
    return Number(value);
  }
  function time(value, name) {
    const n = number(value, name);
    if (!Number.isSafeInteger(n) || n < 0) fail('INVALID_TIME', name + ' must be a nonnegative safe integer');
    return n;
  }
  function interval(value) {
    const n = time(value, 'intervalMs');
    if (n < 1) fail('INVALID_INTERVAL', 'intervalMs must be positive');
    return n;
  }
  function firstTime(trade, iv) {
    const start = Math.ceil(time(trade.openedAt, 'openedAt') / iv) * iv;
    if (!Number.isSafeInteger(start)) fail('INVALID_TIME', 'aligned start exceeds safe timestamp range');
    return start;
  }
  /** Next Binance startTime, inclusive; null for a finished trade. Throws on bad cursor. */
  function nextStartTime(trade, intervalMs = DEFAULT_INTERVAL) {
    const iv = interval(intervalMs);
    if (!trade || typeof trade !== 'object' || Array.isArray(trade)) fail('INVALID_TRADE', 'trade must be an object');
    if (!ACTIVE.has(trade.status) && !TERMINAL.has(trade.status)) fail('INVALID_STATUS', 'unknown trade status');
    if (TERMINAL.has(trade.status)) return null;
    const first = firstTime(trade, iv);
    if (trade.auditedIntervalMs != null && number(trade.auditedIntervalMs, 'auditedIntervalMs') !== iv) {
      fail('INTERVAL_MISMATCH', 'do not change interval on an existing replay');
    }
    if (trade.auditedThrough == null) {
      if (trade.hitTp1 === true) fail('LEGACY_REPLAY_REQUIRED', 'hitTp1 without auditedThrough requires a clean historical rebuild');
      return first;
    }
    const cursor = time(trade.auditedThrough, 'auditedThrough');
    if (cursor < first + iv - 1 || (cursor + 1) % iv !== 0) fail('INVALID_CURSOR', 'auditedThrough must be a consumed bar inclusive endT');
    return cursor + 1;
  }
  function normalize(rows, iv) {
    if (!Array.isArray(rows)) fail('INVALID_BARS', 'upstream klines must be an array; a failed response is not empty history');
    const byTime = new Map();
    for (const row of rows) {
      if (!row || typeof row !== 'object') fail('INVALID_BAR', 'each bar must be a kline or normalized object');
      const raw = Array.isArray(row);
      const b = {
        t: time(raw ? row[0] : row.t, 'bar.t'),
        endT: time(raw ? row[6] : row.endT, 'bar.endT'),
        o: number(raw ? row[1] : row.o, 'bar.o'),
        h: number(raw ? row[2] : row.h, 'bar.h'),
        l: number(raw ? row[3] : row.l, 'bar.l'),
        c: number(raw ? row[4] : row.c, 'bar.c')
      };
      if (b.t % iv !== 0 || b.endT !== b.t + iv - 1) fail('INVALID_BAR_INTERVAL', 'only complete aligned bars with endT=t+intervalMs-1 are accepted');
      if (!(b.l > 0 && b.l <= b.o && b.o <= b.h && b.l <= b.c && b.c <= b.h)) {
        fail('INVALID_BAR_GEOMETRY', 'OHLC must be positive and low<=open/close<=high');
      }
      const prev = byTime.get(b.t);
      if (prev && ['endT', 'o', 'h', 'l', 'c'].some(k => prev[k] !== b[k])) {
        fail('CONFLICTING_BAR', 'conflicting copies of the same candle');
      }
      byTime.set(b.t, b);
    }
    return Array.from(byTime.values()).sort((a, b) => a.t - b.t);
  }
  function parameters(trade, opts) {
    const iv = interval(opts.intervalMs === undefined ? DEFAULT_INTERVAL : opts.intervalMs);
    const now = time(opts.now === undefined ? Date.now() : opts.now, 'now');
    const weight = number(opts.tp1Weight === undefined ? 0.72 : opts.tp1Weight, 'tp1Weight');
    if (!(weight > 0 && weight < 1)) fail('INVALID_WEIGHT', 'tp1Weight must be between 0 and 1');
    const start = nextStartTime(trade, iv);
    if (trade.side !== 'long' && trade.side !== 'short') fail('INVALID_SIDE', 'side must be long or short');
    const e = number(trade.entry, 'entry'), sl = number(trade.sl, 'sl');
    const tp1 = number(trade.tp1, 'tp1'), tp2 = number(trade.tp2, 'tp2');
    const long = trade.side === 'long';
    if (!(Math.min(e, sl, tp1, tp2) > 0 && (long ? sl < e && e < tp1 && tp1 < tp2 : tp2 < tp1 && tp1 < e && e < sl))) {
      fail('INVALID_GEOMETRY', 'expected long SL<entry<TP1<TP2 or short TP2<TP1<entry<SL');
    }
    const costPct = trade.costPct == null ? 0.10 : number(trade.costPct, 'costPct');
    if (costPct < 0) fail('INVALID_COST', 'costPct cannot be negative');
    // Preserve decision.js's (costPct || 0.10)/100, including its zero fallback.
    const cost = (costPct || 0.10) / 100;
    const stop = Math.abs(e - sl) / e, risk = stop + cost;
    const be = e * (long ? 1 + cost + stop * 0.05 : 1 - cost - stop * 0.05);
    if (!(Number.isFinite(risk) && risk > 0 && Number.isFinite(be) && be > 0)) fail('INVALID_RISK', 'invalid risk or break-even stop');
    if (trade.hitTp1 != null && typeof trade.hitTp1 !== 'boolean') fail('INVALID_STATE', 'hitTp1 must be boolean');
    if (trade.replayTp1Weight != null && number(trade.replayTp1Weight, 'replayTp1Weight') !== weight) fail('WEIGHT_MISMATCH', 'do not change allocation during replay');
    if (trade.auditedThrough != null && number(trade.auditedThrough, 'auditedThrough') >= now) fail('FUTURE_CURSOR', 'cursor cannot include an unclosed candle');
    if (trade.filledAt != null && time(trade.filledAt, 'filledAt') < time(trade.openedAt, 'openedAt')) fail('INVALID_TIME', 'filledAt precedes openedAt');
    const expiry = time(trade.openedAt, 'openedAt') + (trade.style === 'intraday' ? 2 : 8) * 3600000;
    if (!Number.isSafeInteger(expiry)) fail('INVALID_TIME', 'expiry exceeds safe timestamp range');
    /* V3：可选最大持仓时长（时间止损），与回测 maxHold 口径对齐；未配置时保持原无限期行为以兼容旧记录 */
    const rawMaxHold = opts.maxHoldMs !== undefined ? opts.maxHoldMs : trade.maxHoldMs;
    let maxHoldMs = null;
    if (rawMaxHold != null) {
      maxHoldMs = time(rawMaxHold, 'maxHoldMs');
      if (maxHoldMs < iv) fail('INVALID_MAX_HOLD', 'maxHoldMs must be at least one intervalMs');
    }
    if (trade.replayMaxHoldMs != null && maxHoldMs != null && number(trade.replayMaxHoldMs, 'replayMaxHoldMs') !== maxHoldMs) {
      fail('MAX_HOLD_MISMATCH', 'do not change maxHoldMs during replay');
    }
    const effMaxHoldMs = trade.replayMaxHoldMs != null ? number(trade.replayMaxHoldMs, 'replayMaxHoldMs') : maxHoldMs;
    return { iv, now, weight, start, e, sl, tp1, tp2, long, cost, risk, be, expiry, maxHoldMs: effMaxHoldMs };
  }
  /**
   * applyBars(trade, rawKlinesOrNormalizedBars, {now, intervalMs=300000, tp1Weight=0.72})
   * -> {trade: shallow copy, changed: boolean, processed: count, needsGap: null|object, error?}
   * Invalid input is atomic: no bars/cursor/state committed. Gaps commit only the prefix.
   * needsGap={startTime,endTime,expectedT,receivedT,intervalMs}; endTime is inclusive.
   * Prices are modeled at configured entry/SL/TP, NOT tick-perfect fills/slippage.
   * pending expiry: require contiguous pre-expiry full bars first; discard any candle
   * straddling expiry (unknown tick order), then cancel at the exact 2h/8h deadline.
   */
  function applyBars(trade, rows, opts = {}) {
    const original = trade && typeof trade === 'object' && !Array.isArray(trade) ? { ...trade } : trade;
    const result = { trade: original, changed: false, processed: 0, needsGap: null };
    try {
      if (!opts || typeof opts !== 'object' || Array.isArray(opts)) fail('INVALID_OPTIONS', 'options must be an object');
      const p = parameters(trade, opts);
      const bars = normalize(rows, p.iv);
      if (TERMINAL.has(trade.status)) return result;
      const out = { ...trade };
      let expected = p.start;
      const latestClosedT = Math.floor((p.now - p.iv) / p.iv) * p.iv;
      const lastPreExpiryT = Math.floor((p.expiry - p.iv) / p.iv) * p.iv;
      const net = price => {
        const r = ((p.long ? price - p.e : p.e - price) / p.e - p.cost) / p.risk;
        if (!Number.isFinite(r)) fail('INVALID_RISK', 'net R exceeds finite numeric range');
        return r;
      };
      // Validate target arithmetic even when no usable candles were returned.
      net(p.sl); net(p.tp1); net(p.tp2); net(p.be);
      const locked = () => out.hitTp1 ? p.weight * net(p.tp1) : 0;
      const remaining = () => out.hitTp1 ? 1 - p.weight : 1;
      const round = n => Number(n.toFixed(2));
      const pct = Math.round(p.weight * 100);
      function close(status, at, price, note) {
        out.status = status; out.closedAt = at;
        out.realizedR = price == null ? 0 : round(locked() + remaining() * net(price));
        out.floatR = 0; out.note = note(out.realizedR);
        result.changed = true;
      }
      function expire() {
        if (out.status === 'pending' && p.now >= p.expiry && expected > lastPreExpiryT) {
          close('cancelled', p.expiry, null, () => '挂单超时' + (trade.style === 'intraday' ? '2' : '8') + '小时未成交，已自动撤单（边界蜡烛不推断tick）');
          return true;
        }
        return false;
      }
      function gap(receivedT, lastMissingT) {
        result.needsGap = {
          startTime: expected, endTime: lastMissingT + p.iv - 1,
          expectedT: expected, receivedT, intervalMs: p.iv
        };
      }
      for (const b of bars) {
        if (!ACTIVE.has(out.status) || expire()) break;
        if (b.t < expected || b.endT >= p.now) continue;
        if (b.t > expected) {
          const due = out.status === 'pending' ? Math.min(latestClosedT, lastPreExpiryT) : latestClosedT;
          if (expected <= due) gap(b.t, Math.min(b.t - p.iv, due));
          break;
        }
        // This is exactly the next closed, full, post-open candle.
        out.auditedThrough = b.endT;
        out.auditedIntervalMs = p.iv;
        out.replayTp1Weight = p.weight;
        if (p.maxHoldMs != null) out.replayMaxHoldMs = p.maxHoldMs;
        out.lastPx = b.c;
        result.processed++; result.changed = true;
        expected = b.t + p.iv;
        let filledThisBar = false;
        if (out.status === 'pending') {
          const fill = p.long ? b.l <= p.e : b.h >= p.e;
          if (fill) {
            out.status = 'open'; out.filledAt = b.t;
            filledThisBar = true;
            out.note = '完整挂单后K线触及入场价（仅bar级成交时间）';
          } else if (p.long ? b.h >= p.tp1 : b.l <= p.tp1) {
            close('cancelled', b.endT, null, () => '未成交先达TP1，已自动撤单');
          }
        }
        if (out.status === 'open') {
          // Snapshot the stop applicable at the START of this bar.
          const hadTp1 = out.hitTp1 === true;
          const stopPrice = hadTp1 ? p.be : p.sl;
          out.activeSl = stopPrice;
          const hitSl = p.long ? b.l <= stopPrice : b.h >= stopPrice;
          if (hitSl) {
            close(hadTp1 ? 'be_win' : 'sl_loss', b.endT, stopPrice,
              r => hadTp1 ? 'TP1平' + pct + '%后余仓保本出局 (' + r + 'R)' : '触及硬止损离场 (' + r + 'R)');
          } else if (!hadTp1 && (p.long ? b.h >= p.tp1 : b.l <= p.tp1)) {
            out.hitTp1 = true; out.tp1At = b.endT;
            out.activeSl = p.be; out.lockedR = p.weight * net(p.tp1);
            out.remainingWeight = 1 - p.weight;
            if (filledThisBar) {
              /* 限价单在同一根 5m OHLC 内既触及入场价又触及 TP1：无法从 OHLC 分辨先达 TP1(应撤单)还是先成交后达 TP1，必须显式标记歧义 */
              out.sameBarFillTp1Ambiguous = true;
              out.sameBarAmbiguityBarT = b.t;
              out.sameBarAmbiguityReason = 'pending_fill_and_tp1_same_ohlc_bar';
              out.note = '已达TP1(平' + pct + '%)，余仓止损已推至保本价（同根5m OHLC同时触及限价与TP1，无法判定先后次序）';
            } else {
              out.note = '已达TP1(平' + pct + '%)，余仓止损已推至保本价';
            }
            // Never re-use this candle's earlier low/high for the NEW stop or TP2.
          } else if (hadTp1 && (p.long ? b.h >= p.tp2 : b.l <= p.tp2)) {
            close('tp2_win', b.endT, p.tp2, r => 'TP1+TP2 全目标止盈 (' + r + 'R)');
          }
          if (out.status === 'open' && p.maxHoldMs != null) {
            const holdSince = out.filledAt != null ? out.filledAt : time(trade.openedAt, 'openedAt');
            if (b.endT + 1 - holdSince >= p.maxHoldMs) {
              const hrs = Number((p.maxHoldMs / 3600000).toFixed(1));
              close('time_exit', b.endT, b.c, r => '持仓满' + hrs + 'h时间止损按收盘平仓 (' + r + 'R)');
            }
          }
          if (out.status === 'open') {
            out.lockedR = locked(); out.remainingWeight = remaining();
            out.floatR = round(locked() + remaining() * net(b.c));
          }
        }
      }
      if (ACTIVE.has(out.status) && !result.needsGap && !expire()) {
        const due = out.status === 'pending' ? Math.min(latestClosedT, lastPreExpiryT) : latestClosedT;
        if (expected <= due) gap(null, due);
      }
      result.trade = out;
      if (!result.processed && trade.auditedThrough == null && ACTIVE.has(out.status)) {
        result.error = { code: 'NO_CLOSED_BARS', message: 'no contiguous closed post-open candle was processed' };
      }
      return result;
    } catch (e) {
      return { trade: original, changed: false, processed: 0, needsGap: null,
        error: { code: e.code || 'INVALID_INPUT', message: e.message || String(e) } };
    }
  }
  return Object.freeze({ applyBars, nextStartTime });
});
