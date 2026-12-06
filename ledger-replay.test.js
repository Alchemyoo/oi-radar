'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { applyBars, nextStartTime } = require('./ledger-replay');
const I = 300000;
function trade(overrides = {}) {
  return { side: 'long', status: 'open', execMode: 'market', style: 'intraday',
    entry: 100, sl: 90, tp1: 110, tp2: 120, costPct: 0.10,
    openedAt: 0, filledAt: 0, hitTp1: false, realizedR: null, floatR: 0,
    ...overrides };
}
function bar(t, h = 105, l = 95, c = 100, o = Math.min(h, Math.max(l, 100))) {
  return { t, endT: t + I - 1, o, h, l, c };
}
function replay(t, bars, now = 4 * I, extra = {}) {
  return applyBars(t, bars, { now, ...extra });
}
const short = () => trade({ side: 'short', sl: 110, tp1: 90, tp2: 80 });
const pending = overrides => trade({ status: 'pending', execMode: 'limit', filledAt: null, ...overrides });
function net(price, side = 'long', cost = 0.001) {
  return ((side === 'long' ? price - 100 : 100 - price) / 100 - cost) / (0.10 + cost);
}
const round = v => Number(v.toFixed(2));

test('CommonJS and browser global exports; no browser dependencies', () => {
  const context = vm.createContext({});
  vm.runInContext(fs.readFileSync(require.resolve('./ledger-replay'), 'utf8'), context);
  assert.equal(typeof context.LedgerReplay.applyBars, 'function');
  assert.equal(typeof context.LedgerReplay.nextStartTime, 'function');
});

test('full post-open bars only; never use boundary candle pre-entry extremes', () => {
  const t = trade({ openedAt: 100000, filledAt: 100000 });
  const r = replay(t, [bar(0, 130, 80), bar(I)], 2 * I);
  assert.equal(r.processed, 1);
  assert.equal(r.trade.status, 'open');
  assert.equal(r.trade.hitTp1, false);
  assert.equal(nextStartTime(t), I);
  assert.equal(nextStartTime(r.trade), 2 * I);
  assert.equal(r.needsGap, null);
});

test('aligned market entry can consume that complete candle', () => {
  const r = replay(trade(), [bar(0, 111)], I);
  assert.equal(r.trade.hitTp1, true);
  assert.equal(r.processed, 1);
});

test('endT equal now and the current unclosed bar are never consumed', () => {
  const t = trade();
  const r = replay(t, [bar(0, 125, 80)], I - 1);
  assert.equal(r.changed, false);
  assert.equal(r.processed, 0);
  assert.deepEqual(r.trade, t);
  assert.equal(r.error.code, 'NO_CLOSED_BARS');
  const s = replay(t, [bar(0), bar(I, 125, 80)], 2 * I - 1);
  assert.equal(s.processed, 1);
  assert.equal(s.trade.status, 'open');
});

test('TP1 bar does not replay its old low against the new break-even stop', () => {
  const t = Object.freeze(trade());
  const b = Object.freeze(bar(0, 125, 95, 109));
  const r = replay(t, [b], I);
  assert.equal(r.trade.status, 'open');
  assert.equal(r.trade.hitTp1, true);
  assert.ok(Math.abs(r.trade.activeSl - 100.6) < 1e-12);
  assert.equal(r.trade.remainingWeight, 1 - 0.72);
  assert.equal(r.trade.lockedR, 0.72 * net(110));
  assert.equal(r.trade.floatR, round(0.72 * net(110) + 0.28 * net(109)));
  const again = replay(r.trade, [b], I);
  assert.equal(again.changed, false);
  assert.equal(again.processed, 0);
  assert.deepEqual(again.trade, r.trade);
  assert.equal(t.hitTp1, false);
});

test('full history overlap cannot apply persistent hitTp1 to an older bar', () => {
  const bars = [bar(0, 105, 95), bar(I, 111, 96, 109), bar(2 * I, 112, 101, 111)];
  const first = replay(trade(), bars.slice(0, 2), 2 * I);
  const second = replay(first.trade, bars, 3 * I);
  assert.equal(second.processed, 1);
  assert.equal(second.trade.status, 'open');
  assert.equal(second.trade.auditedThrough, 3 * I - 1);
});

test('long: original SL and TP1/TP2 same bar conservatively stop first', () => {
  const r = replay(trade(), [bar(0, 125, 89)], I);
  assert.equal(r.trade.status, 'sl_loss');
  assert.equal(r.trade.realizedR, -1);
  assert.equal(r.trade.hitTp1, false);
  assert.equal(r.trade.closedAt, I - 1);
  assert.equal(nextStartTime(r.trade), null);
});

test('long: TP1+TP2 first bar processes TP1 only, then TP2 on later bar', () => {
  const r = replay(trade(), [bar(0, 125, 95, 109)], I);
  assert.equal(r.trade.status, 'open');
  const s = replay(r.trade, [bar(I, 121, 101, 120, 109)], 2 * I);
  assert.equal(s.trade.status, 'tp2_win');
  assert.equal(s.trade.realizedR, round(0.72 * net(110) + 0.28 * net(120)));
});

test('after TP1 the next bar uses BE before TP2', () => {
  const r = replay(trade(), [bar(0, 111, 95, 109)], I);
  const s = replay(r.trade, [bar(I, 125, 100, 110)], 2 * I);
  assert.equal(s.trade.status, 'be_win');
  assert.equal(s.trade.realizedR, round(0.72 * net(110) + 0.28 * net(100.6)));
});

test('short: first TP1 ignores earlier high; later BE precedes TP2', () => {
  const r = replay(short(), [bar(0, 105, 75, 91)], I);
  assert.equal(r.trade.status, 'open');
  assert.equal(r.trade.hitTp1, true);
  assert.equal(r.trade.activeSl, 99.4);
  const s = replay(r.trade, [bar(I, 100, 75, 90, 91)], 2 * I);
  assert.equal(s.trade.status, 'be_win');
  assert.equal(s.trade.realizedR, round(0.72 * net(90, 'short') + 0.28 * net(99.4, 'short')));
});

test('short hard SL priority and later TP2 net R', () => {
  const loss = replay(short(), [bar(0, 111, 75)], I);
  assert.equal(loss.trade.realizedR, -1);
  assert.equal(loss.trade.hitTp1, false);
  const win = replay(short(), [bar(0, 105, 89, 91), bar(I, 99, 79, 80, 91)], 2 * I);
  assert.equal(win.trade.status, 'tp2_win');
  assert.equal(win.trade.realizedR, round(0.72 * net(90, 'short') + 0.28 * net(80, 'short')));
});

test('sort raw Binance klines, deduplicate identical copies, preserve inputs', () => {
  const bars = [bar(I), bar(0), bar(0)];
  const raw = bars.map(b => [b.t, String(b.o), String(b.h), String(b.l), String(b.c), '0', b.endT]);
  const before = JSON.stringify(raw);
  const r = replay(trade(), raw, 2 * I);
  assert.equal(r.processed, 2);
  assert.equal(r.needsGap, null);
  assert.equal(JSON.stringify(raw), before);
});

test('gap stops before a later stop candle; refill gap resumes causally', () => {
  const first = replay(trade(), [bar(0), bar(2 * I, 105, 80)], 3 * I);
  assert.equal(first.processed, 1);
  assert.equal(first.trade.status, 'open');
  assert.deepEqual(first.needsGap, { startTime: I, endTime: 2 * I - 1, expectedT: I, receivedT: 2 * I, intervalMs: I });
  assert.equal(nextStartTime(first.trade), I);
  const filled = replay(first.trade, [bar(I), bar(2 * I, 105, 80)], 3 * I);
  assert.equal(filled.trade.status, 'sl_loss');
  assert.equal(filled.processed, 2);
});

test('missing first/tail bars are explicit and never invented', () => {
  const first = replay(trade(), [bar(I, 130, 80)], 2 * I);
  assert.equal(first.changed, false);
  assert.equal(first.needsGap.startTime, 0);
  const tail = replay(trade(), [bar(0)], 3 * I);
  assert.equal(tail.needsGap.startTime, I);
  assert.equal(tail.needsGap.endTime, 3 * I - 1);
});

test('pending fill candle: original SL priority, both sides', () => {
  for (const side of ['long', 'short']) {
    const p = pending(side === 'long' ? {} : { side, sl: 110, tp1: 90, tp2: 80 });
    const r = replay(p, [bar(0, 125, 75)], I);
    assert.equal(r.trade.status, 'sl_loss');
    assert.equal(r.trade.realizedR, -1);
    assert.equal(r.trade.filledAt, 0);
    assert.equal(r.trade.hitTp1, false);
  }
});

test('pending fill candle TP1+TP2 only handles TP1', () => {
  const r = replay(pending(), [bar(0, 125, 95, 109)], I);
  assert.equal(r.trade.status, 'open');
  assert.equal(r.trade.hitTp1, true);
  assert.equal(r.trade.realizedR, null);
});

test('pending unfilled TP1 cancels for both sides', () => {
  const long = replay(pending(), [bar(0, 111, 101, 105, 105)], I);
  const s = pending({ side: 'short', sl: 110, tp1: 90, tp2: 80 });
  const shortResult = replay(s, [bar(0, 99, 89, 95, 95)], I);
  for (const r of [long, shortResult]) {
    assert.equal(r.trade.status, 'cancelled');
    assert.equal(r.trade.realizedR, 0);
  }
});

test('pending 2h/8h expiration requires complete pre-expiry coverage', () => {
  for (const [style, hours] of [['intraday', 2], ['swing', 8]]) {
    const expiry = hours * 3600000;
    const bars = Array.from({ length: expiry / I }, (_, i) => bar(i * I, 106, 101, 103, 103));
    const before = replay(pending({ style }), bars.slice(0, -1), expiry - I);
    assert.equal(before.trade.status, 'pending');
    const done = replay(before.trade, bars.slice(-1), expiry);
    assert.equal(done.trade.status, 'cancelled');
    assert.equal(done.trade.closedAt, expiry);
    assert.equal(done.trade.realizedR, 0);
    const missing = replay(pending({ style }), bars.slice(1), expiry + I);
    assert.equal(missing.trade.status, 'pending');
    assert.equal(missing.processed, 0);
    assert.equal(missing.needsGap.startTime, 0);
  }
});

test('pending boundary at placement and expiry is not tick precision', () => {
  const openedAt = 100000;
  const expiry = openedAt + 7200000;
  const rows = Array.from({ length: 23 }, (_, i) => bar((i + 1) * I, 106, 101, 103, 103));
  // Boundary placement candle would have filled/stopped, but is intentionally ignored.
  // Boundary expiry candle also could have filled before/after expiry; discard it.
  const r = replay(pending({ openedAt }), [bar(0, 130, 80), ...rows, bar(24 * I, 130, 80)], 25 * I);
  assert.equal(r.trade.status, 'cancelled');
  assert.equal(r.trade.closedAt, expiry);
  assert.equal(r.trade.filledAt, null);
  assert.equal(r.processed, 23);
  assert.equal(r.trade.auditedThrough, 24 * I - 1);
});

test('upstream failure/empty history cannot masquerade as audited expiration', () => {
  const p = pending();
  const failed = replay(p, null, 100 * I);
  assert.equal(failed.error.code, 'INVALID_BARS');
  assert.equal(failed.changed, false);
  assert.deepEqual(failed.trade, p);
  const empty = replay(p, [], 100 * I);
  assert.equal(empty.trade.status, 'pending');
  assert.equal(empty.changed, false);
  assert.equal(empty.error.code, 'NO_CLOSED_BARS');
  assert.ok(empty.needsGap);
});

test('one-shot versus all possible overlapping two-batch splits, long/short/pending', () => {
  const paths = [
    [trade(), [bar(0), bar(I, 125, 95, 109), bar(2 * I, 115, 101, 110), bar(3 * I, 125, 101, 120, 110)]],
    [short(), [bar(0), bar(I, 105, 75, 91), bar(2 * I, 99, 85, 90, 91), bar(3 * I, 99, 79, 80, 90)]],
    [pending(), [bar(0, 106, 101, 103, 103), bar(I, 125, 95, 109), bar(2 * I, 125, 100, 110)]]
  ];
  for (const [initial, bars] of paths) {
    const all = replay(initial, bars, bars.length * I);
    for (let split = 1; split <= bars.length; split++) {
      const first = replay(initial, bars.slice(0, split), split * I);
      const second = replay(first.trade, bars, bars.length * I);
      assert.deepEqual(second.trade, all.trade);
    }
    let state = initial;
    for (let i = 0; i < bars.length; i++) state = replay(state, [bars[i]], (i + 1) * I).trade;
    assert.deepEqual(state, all.trade);
  }
});

test('custom TP1 weight and exact legacy zero/missing cost behavior', () => {
  const bars = [bar(0, 111, 95, 109), bar(I, 121, 101, 120, 109)];
  for (const costPct of [undefined, 0, 0.10]) {
    const r = replay(trade({ costPct }), bars, 2 * I, { tp1Weight: 0.6 });
    assert.equal(r.trade.realizedR, round(0.6 * net(110) + 0.4 * net(120)));
  }
});

test('invalid inputs fail atomically rather than consuming a valid prefix', () => {
  const invalidTrades = [
    { side: 'buy' }, { entry: NaN }, { sl: Infinity }, { costPct: Infinity },
    { costPct: -1 }, { entry: '' }, { tp1: null }, { tp1: 85 }, { tp2: 105 },
    { openedAt: -1 }, { hitTp1: 'true' }, { status: 'unknown' }
  ];
  for (const overrides of invalidTrades) {
    const initial = trade(overrides);
    const r = replay(initial, [bar(0)], I);
    assert.ok(r.error, JSON.stringify(overrides));
    assert.equal(r.changed, false);
    assert.equal(r.processed, 0);
    assert.deepEqual(r.trade, initial);
  }
  const badBars = [bar(I, Infinity), { ...bar(I), l: 110 }, { ...bar(I), endT: 2 * I }, { ...bar(I), t: I + 1 }, { ...bar(I), c: null }];
  for (const b of badBars) {
    const r = replay(trade(), [bar(0), b], 2 * I);
    assert.ok(r.error);
    assert.equal(r.changed, false);
    assert.equal(r.processed, 0);
  }
  for (const opts of [{ now: NaN }, { intervalMs: 0 }, { tp1Weight: 1 }, { tp1Weight: NaN }]) {
    assert.ok(applyBars(trade(), [bar(0)], { now: I, ...opts }).error);
  }
  assert.equal(replay(trade(), [bar(0), bar(0, 106)], I).error.code, 'CONFLICTING_BAR');
});

test('legacy TP1 without cursor is rejected; persisted interval/weight cannot change', () => {
  const legacy = trade({ hitTp1: true });
  const r = replay(legacy, [bar(0, 125, 95)], I);
  assert.equal(r.error.code, 'LEGACY_REPLAY_REQUIRED');
  assert.deepEqual(r.trade, legacy);
  assert.throws(() => nextStartTime(legacy), /clean historical rebuild/);
  const live = replay(trade(), [bar(0)], I).trade;
  assert.equal(replay(live, [], 2 * I, { intervalMs: 900000 }).error.code, 'INTERVAL_MISMATCH');
  assert.equal(replay(live, [], 2 * I, { tp1Weight: 0.7 }).error.code, 'WEIGHT_MISMATCH');
  assert.equal(replay(trade({ auditedThrough: 1000 }), [], I).error.code, 'INVALID_CURSOR');
});

test('finished trades are immutable no-ops even with later bars', () => {
  const closed = replay(trade(), [bar(0, 105, 89)], I).trade;
  const r = replay(closed, [bar(I, 130, 80)], 2 * I);
  assert.deepEqual(r.trade, closed);
  assert.equal(r.changed, false);
  assert.equal(r.processed, 0);
});

test('1000-bar paging keeps the 5m detail and consumes only the remainder', () => {
  const bars = Array.from({ length: 1201 }, (_, i) => bar(i * I));
  bars[1199] = bar(1199 * I, 111, 95, 109);
  bars[1200] = bar(1200 * I, 125, 100, 110);
  const now = bars.length * I;
  const first = replay(trade(), bars.slice(0, 1000), now);
  assert.equal(first.processed, 1000);
  assert.equal(first.needsGap.startTime, 1000 * I);
  assert.equal(nextStartTime(first.trade), 1000 * I);
  const second = replay(first.trade, bars.slice(1000), now);
  assert.equal(second.processed, 201);
  assert.equal(second.trade.status, 'be_win');
  assert.deepEqual(second.trade, replay(trade(), bars, now).trade);
});

test('finite inputs with overflowing R or unsafe aligned cursor are rejected', () => {
  const huge = trade({ entry: 1e-200, sl: 5e-201, tp1: 1e200, tp2: 2e200 });
  const r = replay(huge, [], I);
  assert.equal(r.error.code, 'INVALID_RISK');
  assert.equal(r.changed, false);
  assert.equal(replay(trade({ openedAt: Number.MAX_SAFE_INTEGER, filledAt: null }), [], I).error.code, 'INVALID_TIME');
});
