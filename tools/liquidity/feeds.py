"""Public BTC/ETH USDT L2 and taker flow. One run = one stream lifetime.

Binance: REST 1000/side + 100 ms diff-depth, spot trade / USD-M aggTrade.
Bybit: V5 orderbook.1000 (200 ms) + publicTrade, spot / linear.
Both quote in USDT and report sizes in base coins, not USD or contract lots.
The synchronous sink must copy the two price maps if it retains a book.
The caller owns the HTTP session, state reset and reconnect/backoff.
"""
import asyncio
import math
import time
from collections import OrderedDict

import aiohttp

VENUES = ('binance', 'bybit')
_SYMBOLS = ('BTCUSDT', 'ETHUSDT')
_LEVELS = 1000
_BOOK_TIMEOUT = 10


def _ms():
    return time.time_ns() // 1_000_000


def _current(ts):
    if not -3000 <= _ms() - ts <= 8000:
        raise ValueError(f'stale stream or clock skew: {ts}')


def _patch(side, changes, lo=0, hi=math.inf):
    for px, size in changes:
        p, q = float(px), float(size)
        if not (0 < p < math.inf and 0 <= q < math.inf):
            raise ValueError('invalid level')
        if lo <= p <= hi:
            if q:
                side[p] = q
            else:
                side.pop(p, None)


class _Book:
    def __init__(self):
        self.bids, self.asks = {}, {}
        self.u = self.ts = None

    def publish(self, sink, ts):
        _current(ts)
        if self.ts is not None and ts < self.ts:
            raise ValueError('book timestamp regression')
        if not self.bids or not self.asks or max(self.bids) >= min(self.asks):
            raise ValueError('empty or crossed book')
        self.ts = ts
        sink.book(ts, self.bids, self.asks)


class _BinanceBook(_Book):
    def __init__(self, snapshot, perp, prev_ts=None):
        super().__init__()
        self.perp = perp
        self.u = snapshot['lastUpdateId']
        self.ts = prev_ts
        _patch(self.bids, snapshot['bids'])
        _patch(self.asks, snapshot['asks'])
        # Diffs outside the snapshot have unknown neighbours. Only publish
        # the continuous known range, and trigger an in-place REST resync
        # before depletion so normal price drift never kills the trade tape.
        self.floor, self.ceiling = min(self.bids), max(self.asks)
        self.minimum = max(1, min(len(self.bids), len(self.asks)) // 4)
        self.synced = False

    def needs_resync(self):
        return min(len(self.bids), len(self.asks)) < self.minimum

    def update(self, d):
        first, last = d['U'], d['u']
        if first > last:
            raise ValueError('invalid Binance depth interval')
        if self.perp:
            if not self.synced:
                if last < self.u:
                    return False
                # USD-M bridges at the snapshot ID itself; subsequent U
                # values need not be consecutive across matching events.
                valid = first <= self.u or d['pu'] == self.u
            else:
                valid = d['pu'] == self.u and last > self.u
        else:
            if last <= self.u:
                return False
            valid = first <= self.u + 1 <= last
        if not valid:
            raise ValueError(f'Binance depth gap after {self.u}: {first}..{last}')
        _patch(self.bids, d['b'], lo=self.floor)
        _patch(self.asks, d['a'], hi=self.ceiling)
        self.u, self.synced = last, True
        return True


class _BybitBook(_Book):
    def update(self, kind, d):
        u, seq = d['u'], d['seq']
        if kind == 'snapshot':
            self.bids.clear()
            self.asks.clear()
        elif kind != 'delta' or self.u is None or u != self.u + 1 or seq <= self.seq:
            raise ValueError(f'Bybit depth gap after {self.u}: {kind} {u}/{seq}')
        _patch(self.bids, d['b'])
        _patch(self.asks, d['a'])
        self.u, self.seq = u, seq


class _Trades:
    def __init__(self, sink, venue, market, symbol):
        self.sink = sink
        self.prefix = f'{venue}:{market}:{symbol}:'
        self.since = _ms()
        self.seen = OrderedDict()
        self.last_binance = None

    def emit(self, ts, side, price, qty, uid):
        if ts < self.since or uid in self.seen:
            return
        _current(ts)
        p, q = float(price), float(qty)
        if (side not in ('buy', 'sell') or uid in ('', None)
                or not (0 < p < math.inf and 0 < q < math.inf)):
            raise ValueError('invalid trade')
        self.seen[uid] = None
        if len(self.seen) > 16384:
            self.seen.popitem(last=False)
        self.sink.trade(ts, side, p, q, self.prefix + str(uid))

    def binance(self, d):
        if not isinstance(d['m'], bool):
            raise ValueError('invalid maker flag')
        uid = d['a'] if d['e'] == 'aggTrade' else d['t']
        if uid in self.seen or d['T'] < self.since:
            return
        if self.last_binance is not None and uid != self.last_binance + 1:
            raise ValueError(f'Binance trade gap: {self.last_binance} to {uid}')
        self.last_binance = uid
        self.emit(d['T'], 'sell' if d['m'] else 'buy', d['p'], d['q'], uid)

    def bybit(self, d):
        self.emit(d['T'], d['S'].lower(), d['p'], d['v'], d['i'])


async def _connect(session, url):
    async with asyncio.timeout(12):
        return await session.ws_connect(url, heartbeat=15, autoping=True, timeout=3)


async def _recv(ws, deadline):
    # receive() can complete synchronously from a non-empty aiohttp queue.
    if asyncio.get_running_loop().time() >= deadline:
        raise TimeoutError('feed deadline expired')
    async with asyncio.timeout_at(deadline):
        msg = await ws.receive()
    if msg.type != aiohttp.WSMsgType.TEXT:
        raise ConnectionError(f'WS closed: {msg.type}, code={ws.close_code}') from ws.exception()
    d = msg.json()
    if d.get('success') is False or 'code' in d:
        raise ConnectionError(f'WS rejected: {str(d)[:200]}')
    return d


_SPOT = 'wss://stream.binance.com:9443/ws/'
_FUT = 'wss://fstream.binance.com/'


async def _bin_depth(session, perp, symbol, sink):
    base = _FUT + 'public/ws/' if perp else _SPOT
    rest = ('https://fapi.binance.com/fapi/v1/depth' if perp
            else 'https://api.binance.com/api/v3/depth')
    clock = asyncio.get_running_loop().time
    async with await _connect(session, base + symbol.lower() + '@depth@100ms') as ws:
        deadline = clock() + _BOOK_TIMEOUT
        book = None
        last_ts = None
        while True:
            d = await _recv(ws, deadline)
            if d['e'] != 'depthUpdate' or d['s'] != symbol:
                raise ValueError('unexpected Binance depth event')
            if book is None:
                # Wait for the first diff before fetching REST. aiohttp queues
                # subsequent diffs on the live socket while the fetch runs.
                params = {'symbol': symbol, 'limit': _LEVELS}
                async with session.get(rest, params=params, timeout=6) as r:
                    r.raise_for_status()
                    book = _BinanceBook(await r.json(), perp, prev_ts=last_ts)
            if book.update(d):
                ts = d['T'] if perp else d['E']
                if book.needs_resync():
                    # 行情滑出旧 REST 1000 档覆盖窗：保留现有 WS 与成交流，原地重新拉取居中快照续接
                    if book.bids and book.asks and max(book.bids) < min(book.asks):
                        book.publish(sink, ts)
                        last_ts = book.ts
                        deadline = clock() + _BOOK_TIMEOUT
                    book = None
                else:
                    book.publish(sink, ts)
                    last_ts = book.ts
                    deadline = clock() + _BOOK_TIMEOUT


async def _bin_trades(session, perp, symbol, trades):
    base = _FUT + 'market/ws/' if perp else _SPOT
    event = 'aggTrade' if perp else 'trade'
    async with await _connect(session, base + symbol.lower() + '@' + event) as ws:
        while True:
            d = await _recv(ws, asyncio.get_running_loop().time() + 120)
            if d['e'] != event or d['s'] != symbol:
                raise ValueError('unexpected Binance trade event')
            trades.binance(d)


async def _bybit(session, perp, symbol, sink, trades):
    url = 'wss://stream.bybit.com/v5/public/' + ('linear' if perp else 'spot')
    depth = f'orderbook.{_LEVELS}.{symbol}'
    flow = f'publicTrade.{symbol}'
    book = _BybitBook()
    clock = asyncio.get_running_loop().time
    async with await _connect(session, url) as ws:
        # Bybit often warms up with a snapshot and several seconds of old
        # deltas. Reconstruct silently until an actual post-subscribe update.
        since = trades.since = _ms()
        await ws.send_json({'op': 'subscribe', 'args': [depth, flow]})
        ack_by = book_by = clock() + _BOOK_TIMEOUT
        trade_by = clock() + 120
        ping_at = clock() + 15
        pong_by = math.inf
        while True:
            if clock() >= ping_at:
                await ws.send_json({'op': 'ping'})
                ping_at, pong_by = clock() + 15, clock() + 8
            d = await _recv(ws, min(book_by, trade_by, ack_by, pong_by))
            if d.get('op') == 'subscribe' and d['success']:
                ack_by = math.inf
            elif d.get('ret_msg') == 'pong' or d.get('op') == 'pong':
                pong_by = math.inf
            elif d.get('topic') == depth and d['data']['s'] == symbol:
                if d['type'] == 'snapshot' and book.ts is not None:
                    raise ValueError('Bybit depth resnapshot: restart wall tracking')
                book.update(d['type'], d['data'])
                if d['cts'] >= since:
                    book.publish(sink, d['cts'])
                    book_by = clock() + _BOOK_TIMEOUT
            elif d.get('topic') == flow:
                for row in d['data']:
                    if row['s'] != symbol:
                        raise ValueError('unexpected Bybit trade symbol')
                    trades.bybit(row)
                    trade_by = clock() + 120
            else:
                raise ValueError(f'unexpected Bybit event: {str(d)[:160]}')


async def run(session, venue, market, symbol, sink):
    """Stream until cancellation or raise. Never reconnect or close session."""
    if venue not in VENUES or market not in ('spot', 'perp') or symbol not in _SYMBOLS:
        raise ValueError((venue, market, symbol))
    trades = _Trades(sink, venue, market, symbol)
    perp = market == 'perp'
    if venue == 'bybit':
        await _bybit(session, perp, symbol, sink, trades)
    else:
        # USD-M separates public (depth) and market (trade) routes. Tear
        # down both sockets together if either breaks, including on cancel.
        try:
            async with asyncio.TaskGroup() as group:
                group.create_task(_bin_depth(session, perp, symbol, sink))
                group.create_task(_bin_trades(session, perp, symbol, trades))
        except ExceptionGroup as exc:
            raise exc.exceptions[0] from exc
