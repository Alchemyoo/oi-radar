"""Usage: python collector.py --db /path/to/history.db [--port 8766]."""
import argparse
import asyncio
import json
import logging
from pathlib import Path
import random
import sqlite3

import aiohttp
from aiohttp import web

import feeds
from core import SYMBOLS, MARKETS, Channel, clock, snapshot

ORIGIN = 'https://alchemyoo.github.io'
LOG = logging.getLogger('liquidity')


def encode(value):
    return json.dumps(value, ensure_ascii=False, allow_nan=False, separators=(',', ':')).encode()


class Archive:
    """One observed point per UTC minute (not a mean or a completed candle)."""
    def __init__(self, path):
        self.db = sqlite3.connect(path, timeout=2, check_same_thread=False)
        self.db.execute('PRAGMA journal_mode=WAL')
        self.db.execute('CREATE TABLE IF NOT EXISTS observations('
                        'minute INTEGER PRIMARY KEY, observed INTEGER NOT NULL, payload BLOB NOT NULL)')
        self.minute = None

    def record(self, ts, payload):
        minute = ts//60000
        if minute == self.minute:
            return
        with self.db:
            self.db.execute('INSERT OR IGNORE INTO observations VALUES (?,?,?)', (minute, ts, payload))
            self.db.execute('DELETE FROM observations WHERE minute<=?', (minute-7*1440,))
        self.minute = minute

    def close(self):
        self.db.close()


async def watch(session, channel):
    delay = 1
    label = f'{channel.venue}/{channel.market}/{channel.symbol}'
    while True:
        since = clock()
        try:
            await feeds.run(session, channel.venue, channel.market, channel.symbol, channel)
            raise ConnectionError('end of stream')
        except Exception as error:
            channel.reset()
            delay = 1 if clock()-since > 60000 else min(delay*2, 60)
            LOG.warning('%s restarting (%s: %.150s) in %ds', label, type(error).__name__, error, delay)
            await asyncio.sleep(delay+random.random())


class Service:
    def __init__(self, db, thresholds):
        self.archive = Archive(db)
        self.channels = {(v, m, s): Channel(v, m, s, thresholds[s])
                         for s in SYMBOLS for v in feeds.VENUES for m in MARKETS}
        self.payload = None
        self.updated = 0

    async def produce(self):
        while True:
            t = clock()
            try:
                data = snapshot(self.channels, feeds.VENUES, t)
                self.payload = encode(data)
                self.updated = t
                if t//60000 != self.archive.minute:
                    write = asyncio.create_task(asyncio.to_thread(self.archive.record, t, self.payload))
                    try:
                        await asyncio.shield(write)
                    except asyncio.CancelledError:
                        await write  # Do not close SQLite while the thread is still writing.
                        raise
            except Exception:
                LOG.exception('snapshot or archive error')
            await asyncio.sleep(1)

    async def lifecycle(self, app):
        timeout = aiohttp.ClientTimeout(total=None, sock_connect=8)
        async with aiohttp.ClientSession(timeout=timeout) as session:
            jobs = [asyncio.create_task(watch(session, c)) for c in self.channels.values()]
            publisher = asyncio.create_task(self.produce())
            try:
                yield
            finally:
                for task in jobs:
                    task.cancel()
                publisher.cancel()
                await asyncio.gather(*jobs, publisher, return_exceptions=True)
                self.archive.close()

    async def latest(self, request):
        headers = {'Access-Control-Allow-Origin': ORIGIN, 'Cache-Control': 'no-store',
                   'X-Content-Type-Options': 'nosniff'}
        if self.payload is None or not 0 <= clock()-self.updated <= 5000:
            return web.json_response({'status': 'unavailable'}, status=503, headers=headers)
        return web.Response(body=self.payload, content_type='application/json', headers=headers)

    def app(self):
        app = web.Application()
        app.router.add_get('/v1/liquidity', self.latest)
        app.cleanup_ctx.append(self.lifecycle)
        return app


if __name__ == '__main__':
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument('--db', type=Path, required=True)
    p.add_argument('--port', type=int, default=8766)
    p.add_argument('--btc', type=int, default=250000)
    p.add_argument('--eth', type=int, default=100000)
    p.add_argument('--preview-zip', type=Path, help='optional trusted static build ZIP for localhost demo')
    args = p.parse_args()
    if min(args.btc, args.eth) <= 0:
        p.error('wall thresholds must be positive')
    logging.basicConfig(level=logging.INFO, format='%(asctime)s %(levelname)s %(message)s')
    service = Service(args.db, {'BTCUSDT': args.btc, 'ETHUSDT': args.eth})
    app = service.app()
    if args.preview_zip:
        import mimetypes
        import zipfile
        with zipfile.ZipFile(args.preview_zip) as z:
            assets = {n: z.read(n) for n in z.namelist() if Path(n).suffix in
                      ('.html', '.js', '.css', '.webmanifest', '.png', '.svg', '.json', '.ico')}
        if 'index.html' not in assets:
            p.error('missing index.html in preview zip')

        async def asset(request):
            name = request.match_info['name'] or 'index.html'
            if name not in assets:
                raise web.HTTPNotFound()
            return web.Response(body=assets[name], content_type=mimetypes.guess_type(name)[0] or
                                'application/octet-stream', headers={'Cache-Control': 'no-store'})

        app.router.add_get('/{name:.*}', asset)
    web.run_app(app, host='127.0.0.1', port=args.port, access_log=None, shutdown_timeout=5)
