"""P0: event-time tapes, bounded depth and paired market comparisons. No trading hooks."""
from collections import deque
import math
import time

from walls import Walls

SYMBOLS = ('BTCUSDT', 'ETHUSDT')
MARKETS = ('spot', 'perp')
WINDOWS = (60, 300)
MAX_BOOK_AGE = 5000
MAX_TRADE_AGE = 30000
GRACE = 2000
CAP = .0025


def clock():
    return time.time_ns() // 1_000_000


class Gap(ValueError):
    """Reject this session: a gap starts new wall IDs and fresh rolling windows."""


class Channel:
    def __init__(self, venue, market, symbol, minimum, now=clock):
        self.venue, self.market, self.symbol = venue, market, symbol
        self.minimum, self.now = minimum, now
        self.resets = -1
        self.reset()

    def reset(self):
        self.resets += 1
        self.walls = Walls(min_usd=self.minimum)
        self.bids, self.asks = {}, {}
        self.mid = self.radius = None
        self.ts = self.first = self.last = 0
        self.ids, self.queue, self.buckets = set(), deque(), {}

    def book(self, ts_ms, bids, asks):
        t = int(ts_ms)
        if not -1000 <= self.now()-t <= MAX_BOOK_AGE or t < self.ts:
            raise Gap('invalid book clock')
        if self.ts and t-self.ts > MAX_BOOK_AGE:
            raise Gap('book stalled')
        if not bids or not asks:
            raise Gap('empty book')
        for levels in (bids, asks):
            if not all(p > 0 and q > 0 and math.isfinite(p*q) for p, q in levels.items()):
                raise Gap('invalid level')
        b, a = max(bids), min(asks)
        if b >= a:
            raise Gap('crossed book')
        self.mid = (b+a)/2
        self.radius = min(1-min(bids)/self.mid, max(asks)/self.mid-1)
        self.ts, self.bids, self.asks = t, bids.copy(), asks.copy()
        self.walls.book(t, self.bids, self.asks)

    def trade(self, ts_ms, side, price, qty, uid):
        t = int(ts_ms)
        if (not uid and uid != 0) or side not in ('buy', 'sell') or not (
                price > 0 and qty > 0 and math.isfinite(price*qty)):
            raise Gap('invalid trade')
        if uid in self.ids:
            return
        now = self.now()
        if not -1000 <= now-t <= GRACE:
            raise Gap('delayed trade')
        if self.last and t-self.last > MAX_TRADE_AGE:
            # A silent tape may have gaps even with an active depth socket.
            self.first = t
            self.walls = Walls(min_usd=self.minimum)
        self.first = self.first or t
        self.last = max(t, self.last)
        self.ids.add(uid)
        self.queue.append((now, uid))
        while self.queue[0][0] < now-10000:
            self.ids.discard(self.queue.popleft()[1])
        sec = t//1000
        if sec not in self.buckets:
            self.buckets = {s: v for s, v in self.buckets.items() if s >= sec-310}
            self.buckets[sec] = [0., 0., 0]
        row = self.buckets[sec]
        row[0 if side == 'buy' else 1] += price*qty
        row[2] += 1
        if self.ts:
            self.walls.trade(t, side, price, qty)

    def fresh(self, now):
        return self.ts > 0 and 0 <= now-self.ts <= MAX_BOOK_AGE

    def depth(self, radius):
        if radius is None or radius <= 0 or self.radius is None or radius > self.radius+1e-12:
            return None
        b = sum(p*q for p, q in self.bids.items() if p >= self.mid*(1-radius-1e-12))
        a = sum(p*q for p, q in self.asks.items() if p <= self.mid*(1+radius+1e-12))
        if not b or not a:
            return None
        return {'bid': b, 'ask': a, 'obi': (b-a)/(b+a)}

    def flow(self, now, seconds):
        end = (now-GRACE)//1000
        if not self.first or self.first > (end-seconds)*1000 or not 0 <= now-self.last <= MAX_TRADE_AGE:
            return None
        rows = [v for s, v in self.buckets.items() if end-seconds <= s < end]
        if not rows:
            return None
        return {'buy': sum(r[0] for r in rows), 'sell': sum(r[1] for r in rows),
                'count': sum(r[2] for r in rows)}


def combine(rows, keys):
    if not rows or any(x is None for x in rows):
        return None
    out = {k: sum(x[k] for x in rows) for k in keys}
    a, b = (out[k] for k in keys[:2])
    if a+b <= 0:
        return None
    if 'buy' in out:
        out.update(cvd=a-b, imbalance=(a-b)/(a+b))
    else:
        out.update(obi=(a-b)/(a+b))
    return out


def compare(spot, perp):
    if not spot or not perp:
        return None
    a, b = spot['imbalance'], perp['imbalance']
    label = ('spot_buy' if a > 0 else 'perp_buy') if a*b < 0 else ('aligned' if a*b > 0 else 'flat')
    return {'label': label, 'gapPp': (a-b)*100}


def snapshot(channels, venues, now):
    """Full configured set required. Aggregate only within one currency and market."""
    data = {'schema': 'oi-liquidity-v1', 'asOf': now, 'flowEnd': (now-GRACE)//1000*1000,
            'venues': list(venues), 'target': CAP, 'symbols': {}}
    for symbol in SYMBOLS:
        group = [channels[v, m, symbol] for v in venues for m in MARKETS]
        live = [c for c in group if c.fresh(now)]
        aligned = len(live) == len(group) and max(c.ts for c in live)-min(c.ts for c in live) <= 2000
        radius = min(CAP, min(c.radius for c in live)) if aligned else None
        legs, active, recent = [], [], []
        for c in group:
            ok = c.fresh(now)
            legs.append({'venue': c.venue, 'market': c.market, 'bookAt': c.ts or None,
                         'tradeAt': c.last or None, 'mid': c.mid if ok else None,
                         'resets': c.resets, 'visible': c.radius if ok else None,
                         'depth': c.depth(radius) if ok else None,
                         'observedSec': max(0, (data['flowEnd']-c.first)//1000) if c.first and
                         0 <= now-c.last <= MAX_TRADE_AGE else 0,
                         'flows': {str(s): c.flow(now, s) if ok else None for s in WINDOWS}})
            if ok and c.last and 0 <= now-c.last <= MAX_TRADE_AGE:
                walls = c.walls.snapshot(now)
                for tag, dst in (('active', active), ('recent', recent)):
                    dst.extend(dict(row, venue=c.venue, market=c.market) for row in walls[tag])
        out = {'legs': legs, 'radius': radius, 'depth': {}, 'flows': {},
               'minUsd': group[0].minimum,
               'active': sorted(active, key=lambda x: -x['remainingUsd'])[:16],
               'recent': sorted(recent, key=lambda x: -x['ts'])[:16]}
        for m in MARKETS:
            out['depth'][m] = combine([x['depth'] for x in legs if x['market'] == m], ('bid', 'ask'))
        for seconds in map(str, WINDOWS):
            f = {m: combine([x['flows'][seconds] for x in legs if x['market'] == m],
                            ('buy', 'sell', 'count')) for m in MARKETS}
            f['divergence'] = compare(f['spot'], f['perp'])
            out['flows'][seconds] = f
        data['symbols'][symbol] = out
    return data
