"""Run with python3 -B tools/liquidity/test_walls.py (no network required)."""
import json
import unittest

if __package__:
    from .walls import Walls
else:
    from walls import Walls


class TestWalls(unittest.TestCase):
    def setUp(self):
        self.w = Walls(500)

    def book(self, t, bids=None, asks=None, mid=100):
        self.w.book(t, {mid - 1: 1, mid - .01: 1, **(bids or {})},
                    {mid + 1: 1, mid + .01: 1, **(asks or {})})

    def row(self, t, group='active', index=0):
        return self.w.snapshot(t)[group][index]

    def test_threshold_touch_age_and_snapshot_isolation(self):
        self.w.book(0, {99: 1, 100: 5, 99.9: 5}, {100.02: 1})
        self.w.book(100, {100: 5, 99: 1}, {100.02: 1})
        self.assertEqual(len(self.w.snapshot(200)['active']), 1)
        self.row(200)['price'] = -1
        self.book(300, {100: 5}, mid=100.5)
        self.book(500, {100: 5}, mid=100.1)
        r = self.row(1300)
        self.assertEqual((r['side'], r['price'], r['remainingUsd']), ('bid', 100, 500))
        self.assertEqual((r['wallAge'], r['touchCount'], r['ts']), (1.3, 2, 500))
        json.dumps(r, allow_nan=False)

    def test_consumption_cancellation_replenishment(self):
        self.book(0, {99.95: 12})
        self.w.trade(20, 'buy', 99.95, 99)
        self.w.trade(30, 'sell', 99.94, 99)
        self.w.trade(40, 'sell', 99.95, 4)
        self.book(100, {99.95: 9})
        self.book(110, {99.95: 6})
        self.book(120, {99.95: 10})
        r = self.row(200)
        self.assertEqual((r['filledRatio'], r['pendingRatio'], r['cancelRatio']), (.25, .125, 0))
        self.w.trade(105, 'sell', 99.95, 1)
        r = self.row(2400)
        self.assertEqual(r['replenishRatio'], .25)
        self.assertEqual((r['filledRatio'], r['cancelRatio']), (5 / 16, 1 / 16))
        self.w.trade(120, 'sell', 99.95, 1)  # already settled
        self.assertEqual(r, self.row(2400))

    def test_late_fill_and_generation_isolation(self):
        self.book(0, asks={100.05: 10})
        self.book(100, asks={100.25: 10})
        self.book(150, asks={100.05: 10, 100.25: 10})
        self.assertEqual(self.row(1800, 'recent')['pendingRatio'], 1)
        self.w.trade(110, 'buy', 100.05, 20)
        self.book(1850, asks={100.05: 6, 100.25: 10})
        data = self.w.snapshot(5000)
        r = data['recent'][0]
        self.assertEqual((r['filledRatio'], r['retreatCount'], r['wallAge']), (1, 0, .1))
        self.assertEqual(sum(x['filledRatio'] for x in data['active']), 0)

    def test_nonzero_below_threshold(self):
        self.book(0, {99.95: 10})
        self.book(200, {99.95: 4})
        self.assertFalse(self.w.snapshot(200)['active'])
        r = self.row(3000, 'recent')
        self.assertEqual((r['remainingUsd'], r['cancelRatio']), (99.95 * 4, .6))
        self.book(3200, {99.95: 7})
        self.assertEqual(self.row(3300)['wallAge'], .1)

    def test_visibility_and_ordering(self):
        self.book(100, {99.95: 10}, {100.05: 10})
        self.book(90)
        self.w.book(110, {}, {100.5: 1})
        self.w.book(120, {101: 1}, {100: 1})
        self.w.book(130, {99: float('nan')}, {101: 1})
        self.assertEqual(len(self.w.snapshot(150)['active']), 2)
        self.w.book(200, {99.99: 1}, {100.01: 1})
        data = self.w.snapshot(5000)
        self.assertEqual([r['cancelRatio'] for r in data['recent']], [0, 0])
        self.assertTrue(all(r['state'] == '移出深度' for r in data['recent']))
        self.assertFalse(self.w.snapshot(60201)['recent'])

    def test_retreat_window_quantity_and_replays(self):
        for delta, qty, count in [(-1000, 9.9, 1), (-1001, 10, 0), (0, 10.1, 1),
                                  (3000, 10, 1), (3001, 10, 0), (20, 10.101, 0)]:
            with self.subTest(delta=delta, qty=qty):
                self.w = Walls(500)
                self.book(0, {99.9: 10})
                if delta < 0:
                    self.book(2000 + delta, {99.9: 10, 99.75: qty})
                if delta > 0:
                    self.book(2000)
                self.book(max(2000, 2000 + delta), {99.75: qty})
                self.book(6000, {99.75: qty})
                self.assertEqual(self.row(7000)['retreatCount'], count)
                self.assertEqual(self.row(7100, 'recent')['retreatCount'], count)

    def test_two_sources_one_arrival(self):
        self.book(0, asks={100.03: 10, 100.05: 10})
        self.book(100, asks={100.08: 10})
        data = self.w.snapshot(3500)
        self.assertEqual(sorted(r['retreatCount'] for r in data['recent']), [0, 1])
        self.assertEqual(data['active'][0]['retreatCount'], 1)

    def test_one_source_two_arrivals_and_chain(self):
        self.book(0, asks={100.03: 10})
        self.book(100, asks={100.08: 10})
        self.book(200, asks={100.2: 10, 100.3: 10})
        data = self.w.snapshot(3500)
        self.assertEqual(sorted(r['retreatCount'] for r in data['active']), [0, 2])
        self.assertEqual(sorted(r['retreatCount'] for r in data['recent']), [1, 2])
        self.assertEqual(self.row(4000, 'recent')['retreatTo'], 100.2)

    def test_counterexamples(self):
        for source, bids, asks, mid in [
            (99.5, {99.2: 10}, {}, 100),      # never close
            (99.95, {99.97: 10}, {}, 100),    # closer
            (99.95, {}, {100.2: 10}, 100),    # wrong side
            (99.95, {99.75: 10}, {}, 99.8),   # tracks mid
            (99.95, {98.99: 10}, {}, 100),    # enters visible depth
        ]:
            with self.subTest(source=source, bids=bids, asks=asks, mid=mid):
                self.w = Walls(500)
                self.book(0, {source: 10})
                self.book(200, bids, asks, mid)
                self.assertEqual(self.row(4000)['retreatCount'], 0)

    def test_net_new_quantity_and_late_partial(self):
        for late in (False, True):
            self.w = Walls(500)
            self.book(0, {99.95: 10, 99.7: 2})
            self.book(200, {99.7: 12})
            if late:
                self.w.trade(250, 'sell', 99.95, 2)
            r = self.row(2600, 'recent')
            self.assertEqual(r['retreatCount'], int(not late))
            self.assertAlmostEqual(r['cancelRatio'], .8 if late else 1)

    def test_preposted_candidate_tracks_mid_at_handoff(self):
        self.book(0, {99.95: 10})
        self.book(100, {99.95: 10, 99.75: 10})
        self.book(200, {99.75: 10}, mid=99.8)
        self.assertEqual(self.row(4000)['retreatCount'], 0)

    def test_stale_print_and_deep_book_reentry(self):
        self.book(0, asks={100.05: 10})
        self.w.trade(30, 'buy', 100.05, 5)
        self.book(1100, asks={100.05: 8})
        self.w.trade(100, 'buy', 100.05, 1)
        self.assertEqual(self.row(4000)['filledRatio'], .1)
        self.w.book(4200, {99.99: 1}, {100.01: 1})
        self.book(4300, asks={100.05: 8})
        self.assertEqual(self.row(4400)['wallAge'], .1)
        self.assertEqual(self.row(4400)['filledRatio'], 0)

    def test_churn_is_bounded(self):
        for i in range(1000):
            self.book(i, {99.95: 10} if i % 2 == 0 else {})
        self.assertLessEqual(len(self.w.snapshot(1000)['recent']), 128)
        self.assertLessEqual(sum(map(len, self.w._late.values())), 128)
        self.assertFalse(self.w.snapshot(62000)['recent'])
        self.assertFalse(self.w._late)


if __name__ == '__main__':
    unittest.main()
