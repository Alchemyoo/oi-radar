import json
import unittest
from unittest.mock import patch

from collector import Archive, Service, encode
from core import Channel, Gap, snapshot, SYMBOLS, MARKETS, compare

NOW = 1_800_000_002_000
VENUES = ('one', 'two')


class CoreTest(unittest.TestCase):
    def setUp(self):
        self.cs = {}
        for s in SYMBOLS:
            for m in MARKETS:
                for v in VENUES:
                    c = self.cs[v, m, s] = Channel(v, m, s, 100, lambda: NOW)
                    c.book(NOW-50, {99.99: 3, 99.9 if v=='one' else 99.: 4}, {100.01: 5, 101.: 7})
                    # Balanced prints keep this tape continuous; an actual >30s silence
                    # intentionally triggers new warm-up and is covered separately.
                    for age in range(302, 2, -1):
                        if age not in (302, 62, 3) and (302-age) % 30 == 0:
                            c.now = lambda: NOW-age*1000
                            for side in ('buy','sell'):
                                c.trade(c.now(), side, 100., 1., (age,side))
                        if age not in (302, 62, 3):
                            continue
                        side, qty = {302: ('buy',5),62: ('sell',1),3: ('buy' if m=='spot' else 'sell',2)}[age]
                        c.now = lambda: NOW-age*1000
                        c.trade(c.now(), side, 100., qty, age)
                        c.trade(c.now(), side, 100., qty, age)
                    c.now = lambda: NOW
                    c.trade(NOW-2000, 'sell', 100., 30, 'exclusive')
        self.c = self.cs['one','spot',SYMBOLS[0]]

    def data(self, symbol=SYMBOLS[0], t=NOW):
        return snapshot(self.cs, VENUES, t)['symbols'][symbol]

    def test_common_depth_does_not_sum_extra_levels(self):
        x = self.data()
        self.assertAlmostEqual(x['radius'], .001)
        self.assertAlmostEqual(x['depth']['spot']['bid'], 2*3*99.99+4*99.9)
        self.assertAlmostEqual(x['depth']['spot']['ask'], 2*5*100.01)
        self.assertIsNone(self.c.depth(.01))
        self.assertIsNone(self.c.depth(.00001))

    def test_bucket_edges_dedup_divergence(self):
        f = self.data()['flows']
        self.assertEqual(f['60']['spot']['cvd'], 200)
        self.assertEqual(f['60']['perp']['cvd'], -600)
        self.assertEqual(f['300']['perp']['cvd'], 400)
        self.assertEqual(f['60']['spot']['count'], 8)
        self.assertEqual(f['60']['divergence']['label'],'spot_buy')
        self.assertEqual(f['300']['divergence']['label'],'aligned')
        self.assertAlmostEqual(f['60']['divergence']['gapPp'], (200/1000+600/1000)*100)
        self.assertEqual(compare({'imbalance': -.4},{'imbalance': .1})['label'],'perp_buy')

    def test_reset_isolated_and_warmup(self):
        self.c.reset()
        x = self.data()
        self.assertIsNone(x['radius'])
        self.assertIsNone(x['flows']['60']['spot'])
        self.assertIsNone(x['flows']['60']['divergence'])
        self.assertIsNotNone(x['flows']['60']['perp'])
        self.assertIsNotNone(self.data(SYMBOLS[1])['radius'])
        self.c.book(NOW, {99: 5}, {101: 5})
        self.c.trade(NOW,'buy',100,1,'new')
        self.assertIsNone(self.c.flow(NOW, 60))
        self.assertIsNone(self.c.flow(NOW, 300))

    def test_expiry_and_skew(self):
        self.assertFalse(self.data(t=NOW+5100)['active'])
        self.c.ts -= 2400
        self.assertIsNone(self.data()['radius'])
        self.c.last = NOW-31000
        self.assertIsNone(self.c.flow(NOW, 60))
        self.c.trade(NOW, 'sell', 99, 1, 'new')
        self.assertIsNone(self.c.flow(NOW, 60))

    def test_invalid_feed(self):
        for b in ({}, {100: float('nan')}, {120: 1}):
            with self.assertRaises(Gap):
                self.c.book(NOW, b, {101: 2})
        with self.assertRaises(Gap):
            self.c.trade(NOW-3000, 'buy', 10, 1, 'late')
        with self.assertRaises(Gap):
            self.c.book(NOW-100, {99: 4}, {101: 4})

    def test_observed_only_retention(self):
        a = Archive(':memory:')
        self.addCleanup(a.close)
        for n in (0, 1, 3, 10080):
            a.record(NOW+n*60000, b'a')
            a.record(NOW+n*60000+2, b'b')
        self.assertEqual(list(a.db.execute('select payload from observations')),[(b'a',)]*3)


class LocalApi(unittest.IsolatedAsyncioTestCase):
    async def test_clock_guard_and_serialization(self):
        s = Service(':memory:', {k: 100 for k in SYMBOLS})
        self.addCleanup(s.archive.close)
        self.assertEqual((await s.latest(None)).status,503)
        s.updated = NOW
        s.payload = encode(snapshot(s.channels, ('binance','bybit'), NOW))
        with patch('collector.clock', return_value=NOW):
            r = await s.latest(None)
            self.assertEqual(r.status,200)
            self.assertEqual(r.headers['Cache-Control'],'no-store')
            self.assertIsNone(json.loads(r.body)['symbols'][SYMBOLS[0]]['radius'])
        with patch('collector.clock', return_value=NOW+6000):
            self.assertEqual((await s.latest(None)).status,503)
