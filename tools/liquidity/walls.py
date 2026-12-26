"""Single-venue, single-instrument L2 wall estimates. All timestamps are ms.

Use one ordered book stream; trades may arrive on either side of a reduction.
Reset on feed gaps. L2 levels are not order IDs. Ratios use base units divided
by initial size + all observed net additions in this above-threshold episode.
"""
from collections import deque
from dataclasses import dataclass, field
from heapq import nlargest
from math import isfinite

_GRACE = 2000  # match the collector's arrival tolerance
_SKEW = 1000   # exchange timestamp difference between a print and a net drop
_BEFORE, _AFTER = 1000, 3000
_ACTIVE, _RECENT, _DEPTH = 512, 128, 8192
_HISTORY = 60_000


def _take(pool, ts, qty):
    """Consume compatible, previously unmatched millisecond buckets once."""
    for t in tuple(pool):
        if abs(ts - t) > _SKEW:
            continue
        used = min(qty, pool[t])
        qty -= used
        pool[t] -= used
        if not pool[t]:
            del pool[t]
        if not qty:
            break
    return qty


@dataclass(slots=True, eq=False)
class _Wall:
    side: str
    price: float
    start: int
    initial: float
    birth_mid: float
    gain: float = 0.0  # visible net increase when the level crossed the threshold
    qty: float = field(init=False)
    ts: int = field(init=False)
    end: int | None = None
    exit: str = ''
    near: bool = False
    touches: int = 0
    added: float = 0.0
    filled: float = 0.0
    cancelled: float = 0.0
    tape: dict = field(default_factory=dict)
    pending: dict = field(default_factory=dict)
    # Only a wholly unexplained final disappearance can initiate a move.
    depart: float = 0.0
    last_mid: float = 0.0
    exit_mid: float = 0.0
    first_change: int | None = None
    moves: int = 0
    origin: float | None = None
    dest: float | None = None

    def __post_init__(self):
        self.qty, self.ts = self.initial, self.start

    def settle(self, now):
        # Book timestamps are monotone; at most 2001 live reduction buckets.
        while self.pending:
            t = next(iter(self.pending))
            if t + _GRACE >= now:
                break
            self.cancelled += self.pending.pop(t)

    def trade(self, ts, qty):
        left = _take(self.pending, ts, qty)
        self.filled += qty - left
        if left < qty:
            self.ts = max(self.ts, ts)
            if self.depart and self.pending.get(self.end) != self.depart:
                self.depart = 0.0
        if left and self.end is None:
            if len(self.tape) >= 1024 and ts not in self.tape:
                self.tape.pop(next(iter(self.tape)))
            self.tape[ts] = self.tape.get(ts, 0) + left

    def observe(self, ts, qty, mid):
        if qty != self.qty:
            self.ts = max(ts, self.ts)
            if self.first_change is None:
                self.first_change = ts
            if qty > self.qty:
                self.added += qty - self.qty
            else:
                self.settle(ts)
                loss = self.qty - qty
                left = _take(self.tape, ts, loss)
                self.filled += loss - left
                if left:
                    if not qty and self.near and left == loss and ts not in self.pending:
                        self.depart, self.exit_mid = loss, mid
                    self.pending[ts] = self.pending.get(ts, 0) + left
                if self.tape:
                    self.tape = {t: q for t, q in self.tape.items() if t >= ts - _SKEW}
            self.qty = qty
        if qty:
            near = abs(self.price - mid) <= mid * 0.001000000001
            if near != self.near:
                self.touches += int(near)
                self.ts = max(ts, self.ts)
            self.near, self.last_mid = near, mid

    def row(self, now):
        self.settle(now)
        total = self.initial + self.added
        pending = sum(self.pending.values())
        if self.dest is not None:
            state = '疑似后撤'
        elif self.exit:
            state = self.exit
        elif pending:
            state = '减量待核'
        elif self.origin is not None and self.end is None:
            state = '疑似后撤'
        elif self.filled and self.cancelled:
            state = '疑似混合减量'
        elif self.cancelled:
            state = '疑似撤单'
        elif self.filled:
            state = '疑似消耗'
        elif self.added:
            state = '疑似补量'
        else:
            state = '近价挂量' if self.near else '可见挂量'
        return dict(side=self.side, price=self.price, remainingUsd=self.qty * self.price,
                    wallAge=((now if self.end is None else self.end) - self.start) / 1000,
                    touchCount=self.touches, filledRatio=min(1., self.filled / total),
                    cancelRatio=min(1., self.cancelled / total),
                    replenishRatio=self.added / total, pendingRatio=min(1., pending / total),
                    retreatCount=self.moves, retreatFrom=self.origin, retreatTo=self.dest,
                    state=state, ts=self.ts)


def _possible(src, dst):
    """One edge per departure and per arrival; require a growing distance."""
    if (dst.origin is not None or src.dest is not None or src.side != dst.side
            or not -_BEFORE <= dst.start - src.end <= _AFTER
            or dst.start <= src.start
            or (dst.first_change is not None and dst.first_change <= src.end)
            or (dst.end is not None and dst.end <= src.end)
            or abs(dst.gain - src.depart) > src.depart * 0.010000000001):
        return False
    sign = 1 if src.side == 'ask' else -1
    step = sign * (dst.price - src.price)
    # An early arrival must still be further away at the actual handoff.
    mid = src.exit_mid if dst.start <= src.end else dst.birth_mid
    drift = sign * (mid - src.last_mid)
    # Reject same-direction quote tracking, including near-parallel repricing.
    return step > 0 and drift < 0.9 * step


def _link(src, dst):
    src.dest, dst.origin = dst.price, src.price
    src.moves += 1
    dst.moves = src.moves
    src.ts = max(src.ts, dst.start)
    dst.ts = max(dst.ts, src.end)


class Walls:
    """Synchronous tracker. Inputs: full visible positive books, taker prints.

    Active ends below min_usd. Outside visible depth we freeze last seen USD,
    never infer a drop. recent holds at most 128 ended episodes for 60 seconds.
    pendingRatio is neither a fill nor a cancellation until matched/expired.
    """
    def __init__(self, min_usd=100_000):
        if not isfinite(min_usd) or min_usd <= 0:
            raise ValueError('min_usd must be finite and positive')
        self.min_usd = min_usd
        self._book_ts = -1
        self._now = 0
        self._active = {}
        self._prev = {}
        self._recent = deque(maxlen=_RECENT)
        self._closing = deque()
        self._late = {}
        self._births = deque(maxlen=_ACTIVE)
        self._sources = deque(maxlen=_RECENT)

    def _pop_close(self):
        wall = self._closing.popleft()
        key = wall.side, wall.price
        queue = self._late[key]
        queue.popleft()
        if not queue:
            del self._late[key]
        return wall

    def _advance(self, ts):
        now = self._now = max(ts, self._now)
        # Process expired sources in book order BEFORE pruning arrivals: even
        # multiple quick successive moves can form a chain between snapshots.
        while self._closing and self._closing[0].end + _GRACE < now:
            src = self._pop_close()
            src.settle(now)
            if src.depart:
                dst = min((b for b in self._births if _possible(src, b)), default=None,
                          key=lambda b: (abs(b.start - src.end), abs(b.gain - src.depart),
                                         abs(b.price - src.price)))
                if dst is not None:
                    _link(src, dst)
                elif src.end + _AFTER >= now:
                    self._sources.append(src)
        while self._sources and self._sources[0].end + _AFTER < now:
            self._sources.popleft()
        while self._births and self._births[0].start + _BEFORE + _GRACE < now:
            self._births.popleft()
        while self._recent and self._recent[0].end + _HISTORY < now:
            self._recent.popleft()

    def trade(self, ts_ms, side, price, qty):
        if (side not in ('buy', 'sell') or not isfinite(price) or price <= 0
                or not isfinite(qty) or qty <= 0 or not isinstance(ts_ms, int)):
            return
        key = ('ask' if side == 'buy' else 'bid', price)
        w = self._active.get(key)
        if w is None or ts_ms < w.start:
            # Do not transfer unused prints between generations of one level.
            w = next((x for x in reversed(self._late.get(key, ())) if x.start <= ts_ms), None)
        if w is not None:
            w.settle(self._now)
            w.trade(ts_ms, qty)

    def _close(self, key, w, ts, reason):
        w.end, w.exit, w.ts = ts, reason, max(ts, w.ts)
        w.tape.clear()
        self._recent.append(w)
        if len(self._closing) == _RECENT:
            self._pop_close()
        self._closing.append(w)
        self._late.setdefault(key, deque()).append(w)
        del self._active[key]

    def _open(self, key, qty, ts, mid):
        side, price = key
        w = self._active[key] = _Wall(side, price, ts, qty, mid)
        w.observe(ts, qty, mid)
        if side not in self._prev:
            return
        far, seen = self._prev[side]
        if (price < far if side == 'bid' else price > far):
            return  # Could have entered view rather than been placed.
        w.gain = qty - seen.get(price, 0)
        self._births.append(w)
        for src in self._sources:
            if _possible(src, w):
                _link(src, w)
                break

    def book(self, ts_ms, bids, asks):
        if (not isinstance(ts_ms, int) or ts_ms < 0 or ts_ms < self._book_ts
                or not bids or not asks):
            return
        levels = {'bid': bids, 'ask': asks}
        candidates = {}
        for side, book in levels.items():
            for p, q in book.items():
                usd = p * q
                if p <= 0 or q <= 0 or not isfinite(usd):
                    return  # Never interpret a malformed book as a mass exit.
                if usd >= self.min_usd and (side, p) not in self._active:
                    candidates[side, p] = q
        bid, ask = max(bids), min(asks)
        if bid >= ask:
            return
        mid = bid * 0.5 + ask * 0.5
        far = {'bid': min(bids), 'ask': max(asks)}
        self._book_ts = ts_ms
        self._advance(ts_ms)
        for key, w in tuple(self._active.items()):
            side, p = key
            qty = levels[side].get(p, 0)
            if not qty and (p < far[side] if side == 'bid' else p > far[side]):
                self._close(key, w, ts_ms, '移出深度')
                continue
            w.observe(ts_ms, qty, mid)
            if p * qty < self.min_usd:
                self._close(key, w, ts_ms, '低于阈值' if qty else '')
        # Keep existing episodes under overload, then take the largest new ones.
        room = _ACTIVE - len(self._active)
        keys = (candidates if len(candidates) <= room else
                nlargest(room, candidates, key=lambda k: k[1] * candidates[k]))
        for key in keys:
            self._open(key, candidates[key], ts_ms, mid)
        self._prev = {s: (far[s], dict(book)) for s, book in levels.items()
                      if len(book) <= _DEPTH}

    def snapshot(self, now_ms):
        self._advance(now_ms)
        return {'active': [w.row(self._now) for w in self._active.values()],
                'recent': [w.row(self._now) for w in reversed(self._recent)]}
