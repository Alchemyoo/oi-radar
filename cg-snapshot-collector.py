#!/usr/bin/env python3
"""Coinglass coin snapshot -> cg-snapshot.json (for oi-radar 清算 page).

Source: Coinglass public Next.js data route
  /_next/data/<buildId>/zh/currencies/<SYM>.json?symbol=<SYM>
It returns the same server-rendered snapshot the coin page shows:
price / 24h change / market cap / OI / 24h liquidation (long & short) /
funding rate / ETF net flow / fear & greed / multi-period performance.

Universe: top N USDT-perp base symbols by market cap from cap-snapshot.json
(falls back to a built-in list when that file is missing).

Output rows are compact (short keys) so the file stays small enough to serve
cheaply from GitHub Pages.
"""
import argparse, base64, gzip, json, math, re, subprocess, sys, tempfile, threading, time, zlib
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

ROOT = Path(__file__).resolve().parent
UA = ('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 '
      '(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36')
BASE = 'https://www.coinglass.com'

# Binance perp symbol prefixes that are not part of the Coinglass symbol name.
PREFIXES = ('1000000', '10000', '1000')
# 稳定币对清算/杠杆分析没有意义，直接跳过
STABLES = {'USDC', 'USDT', 'FDUSD', 'TUSD', 'DAI', 'USDP', 'BUSD', 'USDD', 'PYUSD',
           'USD1', 'EUR', 'EURI', 'AEUR', 'USD', 'USDE', 'USDS', 'RLUSD', 'XAUT'}


def log(*a):
    print(time.strftime('%H:%M:%S'), *a, flush=True)


def curl(url, timeout=20, tries=2):
    """curl subprocess: VPS python urllib TLS fingerprints get blocked by some CDNs."""
    last = None
    for i in range(tries):
        try:
            r = subprocess.run(
                ['curl', '-sS', '--compressed', '-m', str(timeout), '-A', UA,
                 '-H', 'accept-language: zh-CN,zh;q=0.9',
                 '-H', 'accept: application/json,text/html;q=0.9',
                 '-w', '\n%{http_code}', url],
                capture_output=True)
            body = r.stdout
            nl = body.rfind(b'\n')
            if nl < 0:
                raise RuntimeError('curl 无响应')
            code = body[nl + 1:].decode('ascii', 'ignore').strip()
            body = body[:nl]
            if code == '200' and body:
                return body
            last = RuntimeError('HTTP %s' % code)
        except Exception as e:  # noqa: BLE001
            last = e
        if i < tries - 1:
            time.sleep(1.2 * (i + 1))
    raise last


def load_build_id(force=False):
    """Next.js build id changes on every site deploy; cache it for the run."""
    cache = ROOT / '.cg-buildid'
    if not force and cache.exists():
        bid = cache.read_text().strip()
        if re.fullmatch(r'[\w\-]{6,40}', bid or ''):
            return bid
    html = curl(BASE + '/zh/currencies/BTC', timeout=25).decode('utf8', 'ignore')
    m = re.search(r'"buildId":"([^"]+)"', html)
    if not m:
        raise RuntimeError('buildId 未找到')
    bid = m.group(1)
    try:
        cache.write_text(bid)
    except OSError:
        pass
    return bid


def snap_of(bid, sym):
    """fetch one coin snapshot; retries cover both transport cuts and truncated bodies."""
    url = '%s/_next/data/%s/zh/currencies/%s.json?symbol=%s' % (BASE, bid, sym, sym)
    last = None
    for i in range(3):
        try:
            raw = curl(url, timeout=20, tries=2)
            d = json.loads(raw)
            p = d.get('pageProps') or (d.get('props') or {}).get('pageProps') or {}
            return p.get('snap')
        except json.JSONDecodeError as e:
            last = e
            time.sleep(0.8 * (i + 1))
        except Exception as e:  # noqa: BLE001
            if 'HTTP 404' in str(e):
                raise
            last = e
            time.sleep(0.6 * (i + 1))
    raise last or RuntimeError('未取到快照')


def rnd(v, n=6):
    if v is None or isinstance(v, bool):
        return None
    try:
        f = float(v)
    except (TypeError, ValueError):
        return None
    if f != f or f in (float('inf'), float('-inf')):
        return None
    return round(f, n)


def oi_mcap_pct(oi, mc):
    """Same-row USD OI / circulating cap; unknown/invalid inputs stay null."""
    if isinstance(oi, bool) or isinstance(mc, bool):
        return None
    oi, mc = rnd(oi, 0), rnd(mc, 0)
    if oi is None or mc is None or oi <= 0 or mc <= 0:
        return None
    return rnd(oi / mc * 100, 6)


def compact(snap):
    liq = snap.get('liquidation24h') or {}
    etf = snap.get('etfNetFlow') or {}
    fg = snap.get('fearGreed') or {}
    perf = snap.get('performance') or {}
    stats = snap.get('stats') or {}
    flow = snap.get('flow24h') or {}
    ath = snap.get('ath')
    px = snap.get('price')
    rec = {
        's': snap.get('symbol'),
        'n': snap.get('name'),
        'r': snap.get('rank'),
        'px': px,
        'c': rnd(snap.get('priceChangePercent24h'), 4),
        'hi': snap.get('high24h'),
        'lo': snap.get('low24h'),
        'mc': rnd(snap.get('marketCap'), 0),
        'fv': rnd(snap.get('fdv'), 0),
        'oi': rnd(snap.get('openInterest'), 0),
        'oc': rnd(snap.get('oiChangePercent24h'), 3),
        'fr': rnd(snap.get('fundingRate'), 8),
        'fa': rnd(snap.get('fundingRateAnnualized'), 4),
        'll': rnd(liq.get('long'), 0),
        'ls': rnd(liq.get('short'), 0),
        'ef': rnd(etf.get('usd'), 0),
        'ed': etf.get('date'),
        'fg': fg.get('value'),
        'ompRaw': rnd(snap.get('oiMcapPct'), 6),
        'omp': oi_mcap_pct(snap.get('openInterest'), snap.get('marketCap')),
        'm2': rnd(stats.get('ma200Dist'), 3),
        'sn': rnd(flow.get('spotNet'), 0),
        'fn': rnd(flow.get('futNet'), 0),
        'tb': rnd(flow.get('takerBuyPct'), 3),
        'vt': rnd(snap.get('futuresVolUsd'), 0),
        'ath': ath,
        'athd': rnd((px / ath - 1) * 100, 2) if px and ath else None,
        'p': {k: rnd(perf.get(k), 3) for k in ('h1', 'h4', 'h24', 'd7', 'd30', 'd90', 'ytd', 'y1')
              if perf.get(k) is not None},
    }
    return {k: v for k, v in rec.items()
            if k in ('omp', 'ompRaw') or v not in (None, {}, '')}



# ---------- Coinglass 加密接口（关键价位 / 清算密集区 / 期权痛点） ----------
# 请求必须带 `encryption: true`，否则服务端回 {"code":"0","success":true} 无 data（静默空）。
# 响应 = base64(AES-128-ECB(gzip(json)))，密钥链：
#   k1 = b64(密钥材料)[:16] -> 解密响应头 user 得到 k2 -> 用 k2 解密 data
# 密钥材料由响应头 v 决定（前端 _app 拦截器 ef 反混淆后）：
#   v=0 -> 请求头 cache-ts-v2（毫秒时间戳）    ← 当前线上
#   v=1 -> 请求 URL
#   v=2 -> 请求头 time
#   v=55/66/77 -> 站点内置常量（本脚本不内置，直接报错）
# 密钥材料按 v 优先、其余兜底依次尝试，解出 JSON 即认。
def _aes_dec(raw, key16):
    p = subprocess.run(['openssl', 'enc', '-aes-128-ecb', '-d', '-nopad', '-K', key16.encode().hex()],
                       input=raw, capture_output=True)
    if p.returncode != 0:
        raise RuntimeError('openssl: ' + (p.stderr or b'').decode('utf8', 'ignore')[:120])
    out = p.stdout
    pad = out[-1] if out else 0
    if 1 <= pad <= 16:
        out = out[:-pad]
    return out


def _unzip(b):
    if b[:2] == b'\x1f\x8b':
        return gzip.decompress(b)
    try:
        return zlib.decompress(b)
    except Exception:  # noqa: BLE001
        return b


def _hdr(head, name):
    for line in head.split('\n'):
        if line.lower().startswith(name + ':'):
            return line.split(':', 1)[1].strip()
    return None


def _cg_decrypt(user_b64, data_b64, materials):
    """Try key materials in order; return the first payload that parses as JSON."""
    errs = []
    for mat in materials:
        if not mat:
            continue
        try:
            k1 = base64.b64encode(mat.encode()).decode()[:16]
            key2 = _unzip(_aes_dec(base64.b64decode(user_b64), k1)).decode('utf8', 'ignore')
            if len(key2) < 8:
                continue
            txt = _unzip(_aes_dec(base64.b64decode(data_b64), key2[:16])).decode('utf8', 'ignore')
            return json.loads(txt)
        except Exception as e:  # noqa: BLE001
            errs.append('%s:%s' % (mat[:16], e.__class__.__name__))
    raise RuntimeError('解密失败（' + ', '.join(errs[:4]) + '）')


def cg_api(path, params=None, host='fapi', timeout=20):
    """Call a Coinglass protected JSON endpoint and return the decrypted payload."""
    q = ('?' + '&'.join('%s=%s' % (k, v) for k, v in params.items())) if params else ''
    ts = str(int(time.time() * 1000))
    url = 'https://%s.coinglass.com%s%s' % (host, path, q)
    hdr = tempfile.NamedTemporaryFile(delete=False)
    body = tempfile.NamedTemporaryFile(delete=False)
    hdr.close()
    body.close()
    try:
        subprocess.run(['curl', '-sS', '--compressed', '-m', str(timeout), '-A', UA,
                        '-H', 'accept: application/json',
                        '-H', 'origin: https://www.coinglass.com',
                        '-H', 'referer: https://www.coinglass.com/',
                        '-H', 'language: zh',
                        '-H', 'encryption: true',
                        '-H', 'cache-ts-v2: ' + ts,
                        '-H', 'req-time: ' + ts,
                        '-H', 'time: ' + ts,
                        '-D', hdr.name, '-o', body.name, url],
                       check=True, capture_output=True)
        head = open(hdr.name, 'rb').read().decode('latin1')
        user = _hdr(head, 'user')
        ver = _hdr(head, 'v') or ''
        j = json.loads(open(body.name, 'rb').read())
        if not user or not isinstance(j.get('data'), str):
            # 未加密响应：要么缺 encryption 头，要么端点改成公开/换了协议
            raise RuntimeError('未加密响应 code=%s msg=%s' % (j.get('code'), j.get('msg')))
        if ver == '0':
            mats = [ts, path + q, path, url]
        elif ver == '1':
            mats = [path + q, path, url, ts]
        elif ver == '2':
            mats = [ts, path, url]
        else:
            mats = [ts, path + q, path, url]
        return _cg_decrypt(user, j['data'], mats)
    finally:
        for f in (hdr.name, body.name):
            try:
                import os
                os.unlink(f)
            except OSError:
                pass


LEVEL_KEEP = ('type', 'market', 'exchange', 'price', 'distancePercent', 'amountUsd', 'label')


def _cluster_book_walls(levels_raw, mid, is_ask, band_pct, min_dist_pct, min_sep_pct, top_n=2):
    buckets = {}
    step = mid * band_pct
    if step <= 0:
        return []
    for item in levels_raw or []:
        try:
            px, qty = float(item[0]), float(item[1])
        except (TypeError, ValueError, IndexError):
            continue
        if px <= 0 or qty <= 0:
            continue
        dist = (px - mid) / mid
        if is_ask and (dist < min_dist_pct or dist > 0.12):
            continue
        if (not is_ask) and (dist > -min_dist_pct or dist < -0.12):
            continue
        bi = round(px / step)
        b = buckets.get(bi)
        usd = px * qty
        if not b:
            buckets[bi] = [usd, px * usd]
        else:
            b[0] += usd
            b[1] += px * usd
    ranked = sorted(buckets.values(), key=lambda x: -x[0])
    picked = []
    for tot_usd, w_px in ranked:
        avg_px = w_px / tot_usd
        if any(abs(avg_px - p[0]) / mid < min_sep_pct for p in picked):
            continue
        picked.append((round(avg_px, 6 if avg_px < 1 else 2), round(tot_usd, 0)))
        if len(picked) >= top_n:
            break
    return picked


MAX_LEVEL_SOURCE_AGE_MS = 2 * 3600 * 1000


def fetch_public_levels(sym):
    """当 Coinglass 加密接口轮换 v=55/66/77 常量时，从公开权威盘口/期权/巨鲸源构建同构关键价位：
    - 严格保留每行真实源时间戳 sourceAsOf、数据源标识 source 与量纲 metricUnit；
    - 超过 2 小时时效的 GEX / HL 巨鲸快照一律归档隔离，绝不回退混入当前关键价位；
    - 期权 Gamma 暴露 ($/1% 价格变动) 独立存列，绝不伪造为挂单名义金额，绝不设保底值。
    """
    import urllib.request
    def ujson(u, timeout=12):
        req = urllib.request.Request(u, headers={'User-Agent': UA, 'Accept': 'application/json'})
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return json.loads(r.read().decode('utf8'))

    now_ms = int(time.time() * 1000)
    is_major = sym in ('BTC', 'ETH', 'SOL', 'BNB', 'XRP', 'DOGE')
    spot_lim = 5000 if is_major else 1000
    rows = []
    ref_px = None
    cands = [f'{sym}USDT'] + ([f'1000{sym}USDT'] if not sym.startswith('1000') else [])
    sources = {
        'binance_spot_depth': {'status': 'missing', 'sourceAsOf': None},
        'binance_futures_depth': {'status': 'missing', 'sourceAsOf': None},
        'hyperliquid_whale_liq': {'status': 'missing', 'sourceAsOf': None},
        'gex_options': {'status': 'missing', 'sourceAsOf': None},
    }

    # 1. Binance 现货高深度大单墙
    for cs in cands:
        try:
            sp = ujson(f'https://data-api.binance.vision/api/v3/depth?symbol={cs}&limit={spot_lim}', timeout=15)
            sp_ts = int(time.time() * 1000)
            bids, asks = sp.get('bids') or [], sp.get('asks') or []
            if bids and asks:
                mid = (float(bids[0][0]) + float(asks[0][0])) / 2.0
                ref_px = mid
                if cs.startswith('1000') and not sym.startswith('1000'):
                    mid /= 1000.0
                    ref_px = mid
                    bids = [[float(p) / 1000.0, float(q) * 1000.0] for p, q in bids]
                    asks = [[float(p) / 1000.0, float(q) * 1000.0] for p, q in asks]
                meta_sp = {'source': 'binance_spot_depth', 'sourceAsOf': sp_ts, 'metricUnit': 'usd_notional', 'gammaUsd1Pct': None}
                for px, usd in _cluster_book_walls(asks, mid, True, 0.0035, 0.0025, 0.004, 2):
                    rows.append(['spot_sell_wall', 'spot', 'Binance 现货', px, rnd((px / mid - 1) * 100, 3), usd, '现货盘口大额卖墙', dict(meta_sp)])
                for px, usd in _cluster_book_walls(bids, mid, False, 0.0035, 0.0025, 0.004, 2):
                    rows.append(['spot_buy_wall', 'spot', 'Binance 现货', px, rnd((px / mid - 1) * 100, 3), usd, '现货盘口大额买墙', dict(meta_sp)])
                sources['binance_spot_depth'] = {'status': 'ok', 'sourceAsOf': sp_ts}
                break
        except Exception:
            pass

    # 2. Binance USDⓈ-M 永续 1000 档近端盘口墙
    for cs in cands:
        try:
            fu = ujson(f'https://www.binance.com/fapi/v1/depth?symbol={cs}&limit=1000', timeout=12)
            fu_recv = int(time.time() * 1000)
            raw_ft = fu.get('T') or fu.get('E')
            fu_ts = int(raw_ft) if isinstance(raw_ft, (int, float)) and 0 < raw_ft <= fu_recv + 60_000 else fu_recv
            bids, asks = fu.get('bids') or [], fu.get('asks') or []
            if bids and asks:
                mid = (float(bids[0][0]) + float(asks[0][0])) / 2.0
                if cs.startswith('1000') and not sym.startswith('1000'):
                    mid /= 1000.0
                    bids = [[float(p) / 1000.0, float(q) * 1000.0] for p, q in bids]
                    asks = [[float(p) / 1000.0, float(q) * 1000.0] for p, q in asks]
                if not ref_px:
                    ref_px = mid
                meta_fu = {'source': 'binance_futures_depth', 'sourceAsOf': fu_ts, 'metricUnit': 'usd_notional', 'gammaUsd1Pct': None}
                for px, usd in _cluster_book_walls(asks, mid, True, 0.0012, 0.0008, 0.0018, 1):
                    rows.append(['futures_sell_wall', 'futures', 'Binance 永续', px, rnd((px / ref_px - 1) * 100, 3), usd, '永续近端卖单墙', dict(meta_fu)])
                for px, usd in _cluster_book_walls(bids, mid, False, 0.0012, 0.0008, 0.0018, 1):
                    rows.append(['futures_buy_wall', 'futures', 'Binance 永续', px, rnd((px / ref_px - 1) * 100, 3), usd, '永续近端买单墙', dict(meta_fu)])
                sources['binance_futures_depth'] = {'status': 'ok', 'sourceAsOf': fu_ts}
                break
        except Exception:
            pass

    # 3. Hyperliquid 巨鲸真实强平密集簇（仅采信 <=2h 新鲜快照）
    wh_file = ROOT / 'hl-whale-cache.json'
    if wh_file.exists() and ref_px:
        try:
            wh = json.loads(wh_file.read_text(encoding='utf8'))
            raw_wt = wh.get('updatedAt') or wh.get('generatedAt')
            wh_ts = int(raw_wt) if isinstance(raw_wt, (int, float)) and raw_wt > 0 else None
            if wh_ts and -60_000 <= (now_ms - wh_ts) <= MAX_LEVEL_SOURCE_AGE_MS:
                coin_obj = next((c for c in (wh.get('coins') or []) if str(c.get('coin') or '').upper().replace('-USD', '') == sym), None)
                if coin_obj:
                    hs = [h for h in (coin_obj.get('holders') or []) if (h.get('lq') or 0) > 0 and (h.get('v') or 0) > 0]
                    emitted_wh = False
                    for side_code, ltype, lbl in (('S', 'liquidation_short', 'HL 巨鲸空单强平簇'), ('L', 'liquidation_long', 'HL 巨鲸多单强平簇')):
                        sub = [h for h in hs if h.get('s') == side_code and abs(h['lq'] - ref_px) / ref_px <= 0.12 and (h['lq'] > ref_px if side_code == 'S' else h['lq'] < ref_px)]
                        if sub:
                            step = ref_px * 0.006
                            bmap = {}
                            for h in sub:
                                bi = round(h['lq'] / step)
                                b = bmap.setdefault(bi, [0.0, 0.0])
                                b[0] += float(h['v'])
                                b[1] += float(h['lq']) * float(h['v'])
                            best = max(bmap.values(), key=lambda x: x[0])
                            lpx = round(best[1] / best[0], 6 if ref_px < 1 else 2)
                            meta_wh = {'source': 'hyperliquid_whale_liq', 'sourceAsOf': wh_ts, 'metricUnit': 'usd_notional', 'gammaUsd1Pct': None}
                            rows.append([ltype, 'futures', 'Hyperliquid', lpx, rnd((lpx / ref_px - 1) * 100, 3), round(best[0], 0), lbl, meta_wh])
                            emitted_wh = True
                    sources['hyperliquid_whale_liq'] = {'status': 'ok' if emitted_wh else 'no_near_cluster', 'sourceAsOf': wh_ts}
                else:
                    sources['hyperliquid_whale_liq'] = {'status': 'symbol_absent', 'sourceAsOf': wh_ts}
            else:
                sources['hyperliquid_whale_liq'] = {'status': 'stale_archived', 'sourceAsOf': wh_ts}
        except Exception as exc:
            sources['hyperliquid_whale_liq'] = {'status': 'collector_error', 'sourceAsOf': None, 'error': f'{type(exc).__name__}: {exc}'}

    # 4. Deribit / GEX 期权墙（严格 <=2h 时效门禁；Gamma 暴露 $/1% 独立存列，绝不伪造挂单名义额或保底 50万）
    gx_file = ROOT / 'gex-snapshot.json'
    if gx_file.exists() and ref_px:
        try:
            gx = json.loads(gx_file.read_text(encoding='utf8'))
            g_item = next((x for x in (gx.get('symbols') or gx.get('list') or []) if x.get('sym') == f'{sym}USDT'), None)
            if g_item:
                raw_gt = g_item.get('updatedAt') or gx.get('updatedAt') or gx.get('generatedAt')
                g_ts = int(raw_gt) if isinstance(raw_gt, (int, float)) and raw_gt > 0 else None
                if g_ts and -60_000 <= (now_ms - g_ts) <= MAX_LEVEL_SOURCE_AGE_MS:
                    raw_net = g_item.get('netGex')
                    gamma_usd = round(float(raw_net) * 1e6, 0) if isinstance(raw_net, (int, float)) and not isinstance(raw_net, bool) and math.isfinite(float(raw_net)) else None
                    emitted_gx = False
                    for key, gtype, lbl, use_gamma in (
                        ('cw', 'gex_call_wall', '期权 CallWall 压力墙', True),
                        ('pw', 'gex_put_wall', '期权 PutWall 支撑墙', True),
                        ('hvl', 'gex_hvl', '期权 HVL 零Gamma线', False),
                    ):
                        val = rnd(g_item.get(key), 4)
                        if val and val > 0 and abs(val - ref_px) / ref_px <= 0.15:
                            g_val = gamma_usd if use_gamma else None
                            meta_gx = {
                                'source': 'gex_options',
                                'sourceAsOf': g_ts,
                                'metricUnit': 'usd_gamma_1pct' if g_val is not None else 'model_level',
                                'gammaUsd1Pct': g_val,
                            }
                            rows.append([gtype, 'options', 'Deribit 期权', val, rnd((val / ref_px - 1) * 100, 3), None, lbl, meta_gx])
                            emitted_gx = True
                    sources['gex_options'] = {'status': 'ok' if emitted_gx else 'out_of_band', 'sourceAsOf': g_ts}
                else:
                    sources['gex_options'] = {'status': 'stale_archived', 'sourceAsOf': g_ts}
        except Exception as exc:
            sources['gex_options'] = {'status': 'collector_error', 'sourceAsOf': None, 'error': f'{type(exc).__name__}: {exc}'}

    if not rows or not ref_px:
        raise RuntimeError(f'{sym} 公开多源关键价位均不可用')
    rows.sort(key=lambda r: -(r[3] or 0))
    valid_ts = [r[7]['sourceAsOf'] for r in rows if len(r) > 7 and isinstance(r[7], dict) and isinstance(r[7].get('sourceAsOf'), int)]
    eff_as_of = min(valid_ts) if valid_ts else int(time.time() * 1000)
    return {
        't': eff_as_of,
        'sourceAsOf': eff_as_of,
        'generatedAt': int(time.time() * 1000),
        'px': round(ref_px, 6 if ref_px < 1 else 2),
        'st': 'public-depth-whale-gex',
        'sources': sources,
        'rows': rows,
    }


def fetch_levels(sym, limit=12):
    """Key price levels: order-book walls / liquidation clusters / option max pain."""
    d = cg_api('/api/coin/overview/key-levels', {'symbol': sym, 'range': '24h', 'limit': str(limit)})
    v = (d or {}).get('values') or {}
    raw_rt = d.get('readTime')
    read_ts = int(raw_rt) if isinstance(raw_rt, (int, float)) and raw_rt > 0 else None
    rows = []
    for r in v.get('rows') or []:
        amt = rnd(r.get('amountUsd'), 0)
        tp = r.get('type')
        meta = {
            'source': 'coinglass_key_levels',
            'sourceAsOf': read_ts,
            'metricUnit': 'option_oi_notional' if (tp == 'option_max_pain' and amt is not None) else ('usd_notional' if amt is not None else 'model_level'),
            'gammaUsd1Pct': None,
        }
        rows.append([r.get('type'), r.get('market') or '', r.get('exchange') or '',
                     r.get('price'), rnd(r.get('distancePercent'), 3),
                     amt, r.get('label') or '', meta])
    if not rows:
        # 空 rows = 协议/鉴权变了，不能当成「没有关键价位」写进快照
        raise RuntimeError('rows 为空 status=%s supported=%s' % (d.get('status'), v.get('supported')))
    return {'t': read_ts, 'sourceAsOf': read_ts, 'px': v.get('referencePrice'), 'st': d.get('status'),
            'sources': {'coinglass_key_levels': {'status': 'ok', 'sourceAsOf': read_ts}},
            'rows': rows}


def universe(n):
    """Top-N base symbols that actually have a Binance USDT perp."""
    rows = []
    f = ROOT / 'cap-snapshot.json'
    if f.exists():
        try:
            data = json.loads(f.read_text())
            for c in data.get('coins') or []:
                s = str(c.get('s') or '')
                if not s.endswith('USDT'):
                    continue
                rows.append((c.get('mc') or 0, s[:-4]))
        except Exception as e:  # noqa: BLE001
            log('cap-snapshot 读取失败:', e)
    if not rows:
        rows = [(0, s) for s in ('BTC', 'ETH', 'SOL', 'BNB', 'XRP', 'DOGE', 'ADA', 'LINK')]
    rows.sort(key=lambda x: -x[0])
    out, seen = [], set()
    for _, base in rows:
        key = re.sub(r'^(1000000|10000|1000)', '', base)
        if key in seen or key in STABLES or base in STABLES:
            continue
        seen.add(key)
        out.append((base, key))
        if len(out) >= n:
            break
    return out


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--output', '--out', dest='out', default=str(ROOT / 'cg-snapshot.json'))
    ap.add_argument('--top', type=int, default=120, help='按市值取前 N 个币')
    ap.add_argument('--pace', type=float, default=0.45, help='每线程请求间隔秒')
    ap.add_argument('--workers', type=int, default=6, help='并发数')
    ap.add_argument('--limit', type=int, default=0, help='调试：只取前 N 个')
    ap.add_argument('--levels', default='BTC,ETH,SOL,BNB,XRP,DOGE,LINK,AVAX',
                    help='额外抓关键价位的币种，逗号分隔（空字符串关闭）')
    ap.add_argument('--levels-only', action='store_true',
                    help='仅刷新现有 cg-snapshot.json 中的 levels 字段')
    args = ap.parse_args()

    if args.levels_only:
        p = Path(args.out)
        if not p.exists():
            raise RuntimeError('cg-snapshot.json 不存在')
        existing = json.loads(p.read_text(encoding='utf8'))
        lv = {}
        lv_errs = {}
        cg_ok_cnt = 0
        pub_ok_cnt = 0
        for sym in [x.strip().upper() for x in (args.levels or '').split(',') if x.strip()]:
            try:
                lv[sym] = fetch_levels(sym)
                cg_ok_cnt += 1
                log('levels(cg)', sym, len(lv[sym]['rows']), '行')
            except Exception as e:
                lv_errs[sym] = str(e)[:120]
                try:
                    lv[sym] = fetch_public_levels(sym)
                    pub_ok_cnt += 1
                    log('levels(public)', sym, len(lv[sym]['rows']), '行')
                except Exception as e2:
                    lv_errs[sym] = f'{e} | fallback: {e2}'[:160]
        existing['levels'] = lv
        existing['levelsMeta'] = {
            'updatedAt': int(time.time() * 1000),
            'primarySource': 'coinglass_encrypted_key_levels',
            'primaryStatus': 'ok' if cg_ok_cnt > 0 and not lv_errs else ('degraded' if pub_ok_cnt > 0 else 'failed'),
            'fallbackSource': 'public_binance_depth_hl_whale_deribit_gex' if pub_ok_cnt > 0 else None,
            'coinglassCount': cg_ok_cnt,
            'publicFallbackCount': pub_ok_cnt,
            'errors': lv_errs,
        }
        p.write_text(json.dumps(existing, ensure_ascii=False, separators=(',', ':')), encoding='utf8')
        log('仅更新 levels 完成，共', len(lv), '币')
        return 0

    bid = load_build_id()
    log('buildId', bid)
    uni = universe(args.top)
    if args.limit:
        uni = uni[:args.limit]
    log('universe', len(uni))

    done = [0]
    lock = threading.Lock()

    def one(item):
        base, cg_sym = item
        got = None
        for sym in ([cg_sym] if base == cg_sym else [cg_sym, base]):
            try:
                snap = snap_of(bid, sym)
            except Exception as e:  # noqa: BLE001
                if 'HTTP 404' not in str(e):
                    log('  !', base, e)
                continue
            if snap:
                got = compact(snap)
                got.setdefault('s', sym)
                got['bs'] = base          # Binance 侧原始 base（1000PEPE 等）
                break
        time.sleep(args.pace)
        with lock:
            done[0] += 1
            if done[0] % 25 == 0:
                log('%d/%d' % (done[0], len(uni)))
        return base, got

    with ThreadPoolExecutor(max_workers=args.workers) as ex:
        results = list(ex.map(one, uni))

    coins = [g for _, g in results if g]
    miss = [b for b, g in results if not g]

    # 大面积 404 = 站点重新部署，buildId 已轮换：换 id 后补抓一次
    if len(miss) > max(5, len(uni) // 5):
        try:
            bid = load_build_id(force=True)
            log('buildId 刷新，补抓', len(miss), '个')
            retry = [(b, re.sub(r'^(1000000|10000|1000)', '', b)) for b in miss]
            with ThreadPoolExecutor(max_workers=args.workers) as ex:
                again = list(ex.map(one, retry))
            coins += [g for _, g in again if g]
            miss = [b for b, g in again if not g]
        except Exception as e:  # noqa: BLE001
            log('补抓失败', e)

    if not coins:
        log('无有效数据，保留旧文件')
        return 1
    levels = {}
    lv_errs = {}
    cg_ok_cnt = 0
    pub_ok_cnt = 0
    for sym in [x.strip().upper() for x in (args.levels or '').split(',') if x.strip()]:
        try:
            levels[sym] = fetch_levels(sym)
            cg_ok_cnt += 1
            log('levels', sym, len(levels[sym]['rows']), '行')
        except Exception as e:  # noqa: BLE001
            lv_errs[sym] = str(e)[:120]
            try:
                levels[sym] = fetch_public_levels(sym)
                pub_ok_cnt += 1
                log('levels(公开盘口/期权/巨鲸兜底)', sym, len(levels[sym]['rows']), '行')
            except Exception as e2:  # noqa: BLE001
                lv_errs[sym] = f'{e} | fallback: {e2}'[:160]
                log('levels 失败', sym, e, '/', e2)

    out = {
        'generatedAt': int(time.time() * 1000),
        'source': 'coinglass.com/_next/data',
        'buildId': bid,
        'note': 'Coinglass 币种快照：价格/市值/OI/24h爆仓/资金费率/ETF净流入/恐慌贪婪/多周期涨跌',
        'coins': coins,
        'levels': levels,
        'levelsMeta': {
            'updatedAt': int(time.time() * 1000),
            'primarySource': 'coinglass_encrypted_key_levels',
            'primaryStatus': 'ok' if cg_ok_cnt > 0 and not lv_errs else ('degraded' if pub_ok_cnt > 0 else 'failed'),
            'fallbackSource': 'public_binance_depth_hl_whale_deribit_gex' if pub_ok_cnt > 0 else None,
            'coinglassCount': cg_ok_cnt,
            'publicFallbackCount': pub_ok_cnt,
            'errors': lv_errs,
        },
        'missing': miss[:40],
    }
    Path(args.out).write_text(json.dumps(out, ensure_ascii=False, separators=(',', ':')))
    log('写入', args.out, '币种', len(coins), '缺', len(miss))
    return 0


if __name__ == '__main__':
    sys.exit(main())
