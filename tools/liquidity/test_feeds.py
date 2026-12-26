"""python3 -B test_feeds.py  or  python3 -B test_feeds.py --live 60"""
import asyncio
import itertools
import math
import sys
import unittest
from unittest.mock import AsyncMock, Mock, patch

import aiohttp

if __package__:
    from . import feeds
else:
    import feeds


SNAP = dict(lastUpdateId=100, bids=[['10', '1'], ['9', '2']], asks=[['11', '1']])


def diff(first, last, prev=0):
    return dict(U=first, u=last, pu=prev, b=[['10', '0'], ['8', '99']],
                a=[['11', '3'], ['12', '2']])


class Protocol(unittest.TestCase):
    def test_spot_bridge_and_gap(self):
        b = feeds._BinanceBook(SNAP, False)
        self.assertFalse(b.update(diff(98, 100)))
        self.assertTrue(b.update(diff(100, 103)))
        self.assertEqual((b.bids, b.asks), ({9.: 2.}, {11.: 3.}))
        self.assertFalse(b.update(diff(100, 103)))
        self.assertTrue(b.update(diff(104, 105)))
        with self.assertRaises(ValueError):
            b.update(diff(107, 109))

    def test_perp_snapshot_and_pu(self):
        b = feeds._BinanceBook(SNAP, True)
        self.assertFalse(b.update(diff(97, 99)))
        self.assertTrue(b.update(diff(98, 100)))
        self.assertTrue(b.update(diff(105, 108, 100)))
        with self.assertRaises(ValueError):
            b.update(diff(109, 110, 107))
        with self.assertRaises(ValueError):
            feeds._BinanceBook(SNAP, True).update(diff(105, 110, 102))

    def test_bybit_snapshot_delta_resync(self):
        b = feeds._BybitBook()
        d = dict(b=[['10', '2']], a=[['11', '1']], u=1, seq=55)
        with self.assertRaises(ValueError):
            b.update('delta', d)
        b.update('snapshot', d)
        b.update('delta', dict(b=[['10', '0'], ['9', '1']], a=[], u=2, seq=60))
        self.assertEqual(b.bids, {9.: 1.})
        for u, seq in [(4, 63), (3, 59), (1, 64)]:
            with self.assertRaises(ValueError):
                b.update('delta', dict(d, u=u, seq=seq))
        b.update('snapshot', d)
        self.assertEqual(b.bids, {10.: 2.})
        b.asks[10.] = 1.
        with self.assertRaises(ValueError):
            b.publish(Mock(), feeds._ms())
        with self.assertRaises(ValueError):
            feeds._patch({}, [('12', 'nan')])

    def test_spot_trade_gap(self):
        t = feeds._Trades(Mock(), 'binance', 'spot', 'BTCUSDT')
        d = dict(e='trade', T=t.since, p='100', q='2.3', t=7, m=False)
        t.binance(d)
        with self.assertRaises(ValueError):
            t.binance(dict(d, t=9))

    def test_taker_units_and_duplicates(self):
        s = Mock()
        t = feeds._Trades(s, 'binance', 'perp', 'ETHUSDT')
        ts = t.since
        d = dict(e='aggTrade', T=ts, p='100', q='2.3', a=7, m=True)
        t.binance(d)
        t.binance(d)
        s.trade.assert_called_once_with(ts, 'sell', 100., 2.3, 'binance:perp:ETHUSDT:7')
        t.binance(dict(d, a=8, m=False))
        self.assertEqual(s.trade.call_args.args[1], 'buy')
        b = feeds._Trades(s, 'bybit', 'spot', 'BTCUSDT')
        b.bybit(dict(T=b.since-10, S='Sell', p='10', v='1', i='old'))
        self.assertEqual(s.trade.call_count, 2)
        b.bybit(dict(T=b.since, S='Buy', p='10', v='1', i='t'))
        s.trade.assert_called_with(b.since, 'buy', 10., 1., 'bybit:spot:BTCUSDT:t')


class Lifetime(unittest.IsolatedAsyncioTestCase):
    async def test_disconnect_and_timeout(self):
        ws = Mock(receive=AsyncMock(return_value=Mock(type=aiohttp.WSMsgType.CLOSED)),
                  exception=Mock(return_value=None))
        now = asyncio.get_running_loop().time()
        with self.assertRaises(ConnectionError):
            await feeds._recv(ws, now + 1)
        ws.receive = asyncio.Event().wait
        with self.assertRaises(TimeoutError):
            await feeds._recv(ws, now)

    async def test_bybit_bootstrap_is_not_live(self):
        ws = AsyncMock()
        ws.__aenter__.return_value = ws
        sink = Mock()
        data = dict(s='BTCUSDT', b=[['9', '1']], a=[['11', '2']], u=1, seq=7)
        first = dict(topic='orderbook.1000.BTCUSDT', type='snapshot', cts=8000, data=data)
        second = dict(first, type='delta', cts=10001,
                      data=dict(data, u=2, seq=19, b=[['9', '2']], a=[]))
        events = [dict(op='subscribe', success=True), first, second, ConnectionError()]
        with patch.object(feeds, '_connect', return_value=ws), patch.object(
                feeds, '_ms', return_value=10000), patch.object(feeds, '_recv', side_effect=events):
            with self.assertRaises(ConnectionError):
                await feeds.run(None, 'bybit', 'spot', 'BTCUSDT', sink)
        sink.book.assert_called_once_with(10001, {9.: 2.}, {11.: 2.})

    async def test_both_sockets_stop(self):
        stopped = asyncio.Event()

        async def wait(*args):
            try:
                await asyncio.Event().wait()
            finally:
                stopped.set()

        with patch.object(feeds, '_bin_depth', wait), patch.object(
                feeds, '_bin_trades', side_effect=ConnectionError('closed')):
            with self.assertRaises(ConnectionError):
                await feeds.run(None, 'binance', 'spot', 'BTCUSDT', Mock())
        self.assertTrue(stopped.is_set())


class Probe:
    def __init__(self, key):
        self.key = key
        self.books = self.trades = self.last = 0
        self.ids = set()
        self.max_lag = 0

    def book(self, ts, bids, asks):
        assert ts >= self.last and max(bids) < min(asks)
        for levels in (bids, asks):
            assert all(isinstance(p, float) and isinstance(q, float) and
                       p > 0 and q > 0 and math.isfinite(p*q) for p, q in levels.items())
        self.books += 1
        self.last = ts
        self.max_lag = max(self.max_lag, feeds._ms()-ts)
        self.sizes = (len(bids), len(asks))

    def trade(self, ts, side, price, qty, uid):
        assert side in ('buy', 'sell') and price > 0 and qty > 0
        assert isinstance(price, float) and isinstance(qty, float) and math.isfinite(price*qty)
        assert uid.startswith(':'.join(self.key)+':') and uid not in self.ids
        self.ids.add(uid)
        self.trades += 1
        self.max_lag = max(self.max_lag, feeds._ms()-ts)


async def live(seconds):
    streams = [Probe(k) for k in itertools.product(
        feeds.VENUES, ('spot', 'perp'), ('BTCUSDT', 'ETHUSDT'))]
    async with aiohttp.ClientSession() as session:
        async with asyncio.TaskGroup() as g:
            tasks = [g.create_task(feeds.run(session, *p.key, p)) for p in streams]
            await asyncio.sleep(seconds)
            for t in tasks:
                t.cancel()
        assert not session.closed and all(t.cancelled() for t in tasks)
    for s in streams:
        print(*s.key, 'books', s.books, 'trades', s.trades, 'levels',
              getattr(s, 'sizes', (0, 0)), 'max_lag_ms', s.max_lag)
    assert all(s.books >= 2 and s.trades and feeds._ms()-s.last < 5000 for s in streams), (
        'missing book or trade; increase sampling time on quiet markets')


if __name__ == '__main__':
    if sys.argv[1:2] == ['--live']:
        asyncio.run(live(float(sys.argv[2]) if len(sys.argv) > 2 else 60))
    else:
        unittest.main()
