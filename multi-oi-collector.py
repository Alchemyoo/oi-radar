#!/usr/bin/env python3
"""多交易所永续合约 OI 与资金费率聚合采集器 -> multi-oi-snapshot.json。

支持：
1. 若环境安装了 ccxt 且显式开启 --use-ccxt，优先走 ccxt 统一衍生品行情接口；
2. 默认零第三方依赖高速批量采集（每所仅 1~2 次批量公开请求）：
   - Binance USDⓈ-M (www.binance.com/fapi + cap-snapshot 兜底)
   - OKX USDT 永续 (www.okx.com/api/v5/public/open-interest)
   - Bitget USDT 永续 (api.bitget.com/api/v2/mix/market/tickers)
   - Hyperliquid 永续 (api.hyperliquid.xyz/info metaAndAssetCtxs)
   - Bybit USDT 永续 (api.bybit.com/v5/market/tickers，海外节点如 tokyo-01 自动生效，受限地区平滑标注 geo_blocked)

所有资金费率统一折算为「8h 等效费率」以便跨所横向对比基点差（frSpreadBps）。
"""
import argparse, concurrent.futures, json, math, time, urllib.error, urllib.request
from pathlib import Path

UA = {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/126.0 Safari/537.36',
    'Accept': 'application/json',
}
STABLE_BASES = {'USDC', 'USDT', 'FDUSD', 'TUSD', 'USDE', 'DAI', 'BUSD', 'PYUSD', 'USD1'}


def num(v):
    try:
        f = float(v)
        return f if math.isfinite(f) else None
    except (TypeError, ValueError):
        return None


def norm_base(raw):
    s = str(raw or '').strip().upper()
    for pfx in ('1000000', '100000', '10000', '1000', 'K'):
        if s.startswith(pfx) and len(s) > len(pfx) + 1 and (pfx != 'K' or s in ('KPEPE', 'KSHIB', 'KBONK', 'KFLOKI', 'KLUNC')):
            s = s[len(pfx):]
            break
    return s


def http_json(url, method='GET', body=None, timeout=20):
    headers = dict(UA)
    data = None
    if body is not None:
        data = json.dumps(body).encode('utf8')
        headers['Content-Type'] = 'application/json'
    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return json.loads(resp.read().decode('utf8'))


def normalize_fr8h(raw_fr, interval_hours):
    """按合约真实结算间隔折算为 8h 等效资金费率；间隔未知或非法时返回 None，绝不默认按 8h 假定。"""
    fr = num(raw_fr)
    iv = num(interval_hours)
    if fr is None or iv is None or iv <= 0 or iv > 24:
        return None
    return fr * (8.0 / iv)


MAX_CAP_SNAPSHOT_AGE_MS = 2 * 3600 * 1000


def fetch_binance(cap_file='cap-snapshot.json', top_oi_fetch=90, max_cap_age_ms=MAX_CAP_SNAPSHOT_AGE_MS, now_ms=None):
    now_ms = int(now_ms if now_ms is not None else time.time() * 1000)
    base_url = 'https://www.binance.com'
    ex = http_json(base_url + '/fapi/v1/exchangeInfo', timeout=25)
    crypto_syms = {
        s['symbol']
        for s in (ex.get('symbols') or [])
        if s.get('status') == 'TRADING' and s.get('quoteAsset') == 'USDT' and s.get('contractType') == 'PERPETUAL'
    }
    tk_list = http_json(base_url + '/fapi/v1/ticker/24hr', timeout=25)
    prem_list = http_json(base_url + '/fapi/v1/premiumIndex', timeout=25)
    fi_ok = False
    try:
        fi_list = http_json(base_url + '/fapi/v1/fundingInfo', timeout=20)
        fi_ok = isinstance(fi_list, list)
    except Exception:
        fi_list = []
    iv_map = {x['symbol']: num(x.get('fundingIntervalHours')) for x in (fi_list or []) if x.get('symbol') and num(x.get('fundingIntervalHours'))}
    prem_map = {x['symbol']: x for x in (prem_list or []) if x.get('symbol')}

    # 仅在 cap-snapshot.json 存在且 generatedAt 在新鲜度阈值内（默认 <=2h）时才允许作为长尾币数兜底
    cap_oi = {}
    cap_gen_at = None
    cap_fresh = False
    p = Path(cap_file)
    if p.exists():
        try:
            snap = json.loads(p.read_text(encoding='utf8'))
            gen_raw = num(snap.get('generatedAt'))
            if gen_raw is not None and gen_raw > 0:
                cap_gen_at = int(gen_raw)
                age = now_ms - cap_gen_at
                if -60_000 <= age <= max_cap_age_ms:
                    cap_fresh = True
                    for r in snap.get('coins') or []:
                        sym = r.get('s')
                        oi_coin = num(r.get('oi'))
                        if sym and oi_coin and oi_coin > 0:
                            cap_oi[sym] = oi_coin
        except Exception:
            pass

    usdt_rows = [
        x for x in (tk_list or [])
        if x.get('symbol') in crypto_syms and (num(x.get('lastPrice')) or 0) > 0
    ]
    usdt_rows.sort(key=lambda x: -(num(x.get('quoteVolume')) or 0))

    live_oi = {}
    def pull_one(sym):
        try:
            d = http_json(f'{base_url}/fapi/v1/openInterest?symbol={sym}', timeout=12)
            v = num(d.get('openInterest'))
            if v and v > 0:
                live_oi[sym] = (v, int(num(d.get('time')) or now_ms))
        except Exception:
            pass

    if top_oi_fetch > 0:
        with concurrent.futures.ThreadPoolExecutor(max_workers=8) as ex_pool:
            list(ex_pool.map(pull_one, [x['symbol'] for x in usdt_rows[:top_oi_fetch]]))

    out = {}
    for x in usdt_rows:
        sym = x['symbol']
        raw_base = sym[:-4]
        base = norm_base(raw_base)
        if not base or base in STABLE_BASES:
            continue
        px = num(x.get('lastPrice'))
        live_hit = live_oi.get(sym)
        if live_hit:
            oi_coin, oi_as_of, oi_src = live_hit[0], live_hit[1], 'live_fapi'
        elif sym in cap_oi:
            oi_coin, oi_as_of, oi_src = cap_oi[sym], cap_gen_at, 'cap_snapshot'
        else:
            continue
        if not px or not oi_coin:
            continue
        oiv = oi_coin * px
        pr = prem_map.get(sym) or {}
        fr_raw = num(pr.get('lastFundingRate'))
        # Binance fundingInfo 仅返回曾调整过结算周期的合约，其余标准永续在接口可达时固定为 8h；接口失败时置 None
        iv_h = iv_map.get(sym, 8.0 if fi_ok else None)
        fr8h = normalize_fr8h(fr_raw, iv_h)
        vol = num(x.get('quoteVolume')) or 0.0
        prev = out.get(base)
        if not prev or oiv > prev['oiUsd']:
            out[base] = {
                'sym': sym, 'px': px, 'oiUsd': oiv,
                'rawFr': fr_raw, 'intervalHours': iv_h, 'fr8h': fr8h,
                'asOf': oi_as_of, 'oiSource': oi_src, 'vol24h': vol,
            }
    status = 'ok' if out else ('stale_cap_fallback' if (cap_gen_at is not None and not cap_fresh) else 'empty')
    return {
        'status': status,
        'asOf': now_ms,
        'capSnapshotAt': cap_gen_at,
        'capSnapshotFresh': cap_fresh,
        'coins': out,
    }


def fetch_okx():
    now_ms = int(time.time() * 1000)
    oi_res = http_json('https://www.okx.com/api/v5/public/open-interest?instType=SWAP', timeout=20)
    tk_res = http_json('https://www.okx.com/api/v5/market/tickers?instType=SWAP', timeout=20)
    vol_map = {}
    px_map = {}
    for t in tk_res.get('data') or []:
        iid = t.get('instId', '')
        if iid.endswith('-USDT-SWAP'):
            px_map[iid] = num(t.get('last'))
            vol_map[iid] = num(t.get('volCcy24h')) or 0.0

    out = {}
    for r in oi_res.get('data') or []:
        iid = str(r.get('instId') or '')
        if not iid.endswith('-USDT-SWAP'):
            continue
        base = norm_base(iid.split('-')[0])
        if not base or base in STABLE_BASES:
            continue
        oiv = num(r.get('oiUsd'))
        if not oiv or oiv <= 0:
            continue
        px = px_map.get(iid)
        vol = vol_map.get(iid, 0.0)
        vol_usd = (vol * px) if (px and vol < oiv * 50) else vol
        row_ts = int(num(r.get('ts')) or now_ms)
        prev = out.get(base)
        if not prev or oiv > prev['oiUsd']:
            out[base] = {
                'oiUsd': oiv, 'px': px, 'rawFr': None, 'intervalHours': None,
                'fr8h': None, 'asOf': row_ts, 'vol24h': vol_usd, 'instId': iid,
            }

    # 为前 45 大持仓币补拉 OKX 实时资金费率与真实结算间隔（t1 - t0，缺失间隔不假定 8h）
    top_items = sorted(out.items(), key=lambda kv: -kv[1]['oiUsd'])[:45]
    def pull_fr(item):
        base, info = item
        try:
            d = http_json(f"https://www.okx.com/api/v5/public/funding-rate?instId={info['instId']}", timeout=10)
            row = (d.get('data') or [None])[0] or {}
            fr = num(row.get('fundingRate'))
            t0 = num(row.get('fundingTime'))
            t1 = num(row.get('nextFundingTime'))
            iv_h = round((t1 - t0) / 3600000.0, 2) if (t0 and t1 and t1 > t0) else None
            info['rawFr'] = fr
            info['intervalHours'] = iv_h
            info['fr8h'] = normalize_fr8h(fr, iv_h)
        except Exception:
            pass

    with concurrent.futures.ThreadPoolExecutor(max_workers=8) as pool:
        list(pool.map(pull_fr, top_items))
    return {'status': 'ok', 'asOf': now_ms, 'coins': out}


def fetch_bitget():
    now_ms = int(time.time() * 1000)
    res = http_json('https://api.bitget.com/api/v2/mix/market/tickers?productType=USDT-FUTURES', timeout=20)
    # Bitget USDT 永续同时存在 8h / 4h / 1h 结算间隔，必须读取 contracts.fundInterval 逐合约精确折算
    iv_map = {}
    try:
        ct_res = http_json('https://api.bitget.com/api/v2/mix/market/contracts?productType=USDT-FUTURES', timeout=20)
        for c in (ct_res.get('data') or []):
            cs = str(c.get('symbol') or '').upper()
            iv_val = num(c.get('fundInterval'))
            if cs and iv_val and iv_val > 0:
                iv_map[cs] = iv_val
    except Exception:
        iv_map = {}

    out = {}
    for r in res.get('data') or []:
        if r.get('deliveryTime'):
            continue
        sym = str(r.get('symbol') or '').upper()
        if not sym.endswith('USDT'):
            continue
        base = norm_base(sym[:-4])
        if not base or base in STABLE_BASES:
            continue
        px = num(r.get('markPrice')) or num(r.get('lastPr'))
        hold = num(r.get('holdingAmount'))
        if not px or not hold or px <= 0 or hold <= 0:
            continue
        oiv = hold * px
        fr = num(r.get('fundingRate'))
        iv_h = iv_map.get(sym) or num(r.get('fundingInterval')) or num(r.get('fundInterval'))
        fr8h = normalize_fr8h(fr, iv_h)
        row_ts = int(num(r.get('ts')) or now_ms)
        vol = num(r.get('usdtVolume')) or num(r.get('quoteVolume')) or 0.0
        prev = out.get(base)
        if not prev or oiv > prev['oiUsd']:
            out[base] = {
                'oiUsd': oiv, 'px': px,
                'rawFr': fr, 'intervalHours': iv_h, 'fr8h': fr8h,
                'asOf': row_ts, 'vol24h': vol,
            }
    return {'status': 'ok', 'asOf': now_ms, 'coins': out}


def fetch_hyperliquid():
    now_ms = int(time.time() * 1000)
    res = http_json('https://api.hyperliquid.xyz/info', method='POST', body={'type': 'metaAndAssetCtxs'}, timeout=20)
    if not isinstance(res, list) or len(res) < 2:
        raise RuntimeError('hyperliquid payload unexpected')
    uni = (res[0] or {}).get('universe') or []
    ctxs = res[1] or []
    out = {}
    for meta, ctx in zip(uni, ctxs):
        if meta.get('isDelisted'):
            continue
        base = norm_base(meta.get('name'))
        if not base or base in STABLE_BASES:
            continue
        px = num(ctx.get('markPx')) or num(ctx.get('midPx'))
        oi_coin = num(ctx.get('openInterest'))
        if not px or not oi_coin or px <= 0 or oi_coin <= 0:
            continue
        oiv = oi_coin * px
        # Hyperliquid 协议固定 1h 资金费率，按 1h -> 8h 精确乘以 8
        fr1h = num(ctx.get('funding'))
        fr8h = normalize_fr8h(fr1h, 1.0)
        vol = num(ctx.get('dayNtlVlm')) or 0.0
        prev = out.get(base)
        if not prev or oiv > prev['oiUsd']:
            out[base] = {
                'oiUsd': oiv, 'px': px,
                'rawFr': fr1h, 'intervalHours': 1.0, 'fr8h': fr8h,
                'asOf': now_ms, 'vol24h': vol,
            }
    return {'status': 'ok', 'asOf': now_ms, 'coins': out}


def fetch_bybit(use_ccxt=False):
    now_ms = int(time.time() * 1000)
    if use_ccxt:
        try:
            import ccxt  # type: ignore
            ex = ccxt.bybit({'enableRateLimit': True})
            tickers = ex.fetch_tickers(params={'category': 'linear'})
            out = {}
            for sym, t in tickers.items():
                info = t.get('info') or {}
                raw_sym = str(info.get('symbol') or '')
                if not raw_sym.endswith('USDT'):
                    continue
                base = norm_base(raw_sym[:-4])
                oiv = num(info.get('openInterestValue'))
                fr = num(info.get('fundingRate'))
                iv_h = num(info.get('fundingIntervalHour')) or num(t.get('fundingInterval'))
                fr8h = normalize_fr8h(fr, iv_h)
                px = num(info.get('markPrice')) or num(t.get('last'))
                if base and base not in STABLE_BASES and oiv and oiv > 0:
                    prev = out.get(base)
                    if not prev or oiv > prev['oiUsd']:
                        out[base] = {
                            'oiUsd': oiv, 'px': px,
                            'rawFr': fr, 'intervalHours': iv_h, 'fr8h': fr8h,
                            'asOf': int(num(t.get('timestamp')) or now_ms),
                            'vol24h': num(info.get('turnover24h')) or 0.0,
                        }
            if out:
                return {'status': 'ok', 'asOf': now_ms, 'coins': out}
        except Exception:
            pass
    try:
        res = http_json('https://api.bybit.com/v5/market/tickers?category=linear', timeout=15)
        res_ts = int(num(res.get('time')) or now_ms)
        out = {}
        for r in ((res.get('result') or {}).get('list') or []):
            sym = str(r.get('symbol') or '')
            if not sym.endswith('USDT'):
                continue
            base = norm_base(sym[:-4])
            if not base or base in STABLE_BASES:
                continue
            oiv = num(r.get('openInterestValue'))
            px = num(r.get('markPrice')) or num(r.get('lastPrice'))
            fr = num(r.get('fundingRate'))
            iv_h = num(r.get('fundingIntervalHour'))
            fr8h = normalize_fr8h(fr, iv_h)
            if oiv and oiv > 0:
                prev = out.get(base)
                if not prev or oiv > prev['oiUsd']:
                    out[base] = {
                        'oiUsd': oiv, 'px': px,
                        'rawFr': fr, 'intervalHours': iv_h, 'fr8h': fr8h,
                        'asOf': res_ts, 'vol24h': num(r.get('turnover24h')) or 0.0,
                    }
        return {'status': 'ok' if out else 'empty', 'asOf': res_ts, 'coins': out}
    except urllib.error.HTTPError as e:
        return {'status': 'geo_blocked' if e.code in (403, 451) else f'http_{e.code}', 'asOf': now_ms, 'coins': {}}
    except Exception as e:
        return {'status': f'error:{type(e).__name__}', 'asOf': now_ms, 'coins': {}}


def aggregate_snapshots(venue_results, limit=120):
    venue_order = ['binance', 'okx', 'bybit', 'bitget', 'hyperliquid']
    active_venues = [v for v in venue_order if venue_results.get(v, {}).get('status') == 'ok' and venue_results[v].get('coins')]
    venue_stats = {}
    for v in venue_order:
        vr = venue_results.get(v) or {'status': 'missing', 'coins': {}}
        coins = vr.get('coins') or {}
        venue_stats[v] = {
            'status': vr.get('status', 'missing'),
            'asOf': vr.get('asOf'),
            'coinCount': len(coins),
            'totalOiUsd': round(sum(c['oiUsd'] for c in coins.values()), 2),
        }

    all_bases = set()
    for v in active_venues:
        all_bases.update(venue_results[v]['coins'].keys())

    rows = []
    for base in all_bases:
        bn = venue_results.get('binance', {}).get('coins', {}).get(base)
        # 仅纳入币安已上线加密永续合约且至少 2 家主流所共有的标的，杜绝股票合约/已下架币混入并确保点击直达作战室
        present = {v: venue_results[v]['coins'][base] for v in active_venues if base in venue_results[v]['coins']}
        if not bn or len(present) < 2:
            continue
        tot_oi = sum(x['oiUsd'] for x in present.values())
        if tot_oi < 500_000:
            continue
        px = (bn or next(iter(present.values()))).get('px')
        sym = bn['sym'] if bn and bn.get('sym') else (base + 'USDT')
        frs = [x['fr8h'] for x in present.values() if x.get('fr8h') is not None]
        fr_spread_bps = round((max(frs) - min(frs)) * 10000.0, 2) if len(frs) >= 2 else None
        bn_oi = bn['oiUsd'] if bn else 0.0
        venues_compact = {
            v: {
                'oi': round(info['oiUsd'], 2),
                'share': round(info['oiUsd'] / tot_oi * 100.0, 2),
                'fr8h': round(info['fr8h'], 6) if info.get('fr8h') is not None else None,
                **({'rawFr': round(info['rawFr'], 6)} if info.get('rawFr') is not None else {}),
                **({'intervalHours': info['intervalHours']} if info.get('intervalHours') is not None else {}),
                **({'asOf': info['asOf']} if info.get('asOf') is not None else {}),
            }
            for v, info in present.items()
        }
        rows.append({
            'base': base,
            'sym': sym,
            'inBinance': bool(bn),
            'px': px,
            'totalOiUsd': round(tot_oi, 2),
            'binanceSharePct': round(bn_oi / tot_oi * 100.0, 2) if tot_oi > 0 else 0.0,
            'venueCount': len(present),
            'frSpreadBps': fr_spread_bps,
            'venues': venues_compact,
        })

    rows.sort(key=lambda r: -r['totalOiUsd'])
    grand_total = sum(venue_stats[v]['totalOiUsd'] for v in active_venues)
    bn_total = venue_stats['binance']['totalOiUsd']
    now_ms = int(time.time() * 1000)
    active_asofs = [int(venue_stats[v]['asOf']) for v in active_venues if venue_stats[v].get('asOf')]
    source_as_of = min(active_asofs) if active_asofs else now_ms
    return {
        'schemaVersion': 1,
        'version': 'multi-oi-v1',
        'generatedAt': now_ms,
        'sourceAsOf': source_as_of,
        'maxFreshAgeMs': MAX_CAP_SNAPSHOT_AGE_MS,
        'activeVenues': active_venues,
        'venueStats': venue_stats,
        'totals': {
            'totalOiUsd': round(grand_total, 2),
            'binanceSharePct': round(bn_total / grand_total * 100.0, 2) if grand_total > 0 else None,
            'trackedCoins': len(rows),
        },
        'note': '跨所永续 OI（USD 名义值）与 8h 等效资金费率横向聚合；未可用交易所显式标注状态，绝不以 0 伪造。',
        'coins': rows[:limit],
    }


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--output', default='multi-oi-snapshot.json')
    ap.add_argument('--limit', type=int, default=120)
    ap.add_argument('--use-ccxt', action='store_true')
    args = ap.parse_args()

    jobs = {
        'binance': lambda: fetch_binance(),
        'okx': fetch_okx,
        'bitget': fetch_bitget,
        'hyperliquid': fetch_hyperliquid,
        'bybit': lambda: fetch_bybit(use_ccxt=args.use_ccxt),
    }
    results = {}
    with concurrent.futures.ThreadPoolExecutor(max_workers=5) as pool:
        futs = {pool.submit(fn): name for name, fn in jobs.items()}
        for fut in concurrent.futures.as_completed(futs):
            name = futs[fut]
            try:
                results[name] = fut.result()
            except Exception as e:
                results[name] = {'status': f'error:{type(e).__name__}', 'asOf': int(time.time() * 1000), 'coins': {}}
            st = results[name]
            print(f"[{name}] status={st.get('status')} coins={len(st.get('coins') or {})}")

    payload = aggregate_snapshots(results, limit=args.limit)
    if len(payload['activeVenues']) < 2 or not payload['coins']:
        raise RuntimeError('有效交易所不足 2 家，拒绝覆盖快照')
    out_path = Path(args.output)
    out_path.write_text(json.dumps(payload, ensure_ascii=False, separators=(',', ':')) + '\n', encoding='utf8')
    print(f"wrote {out_path} active={payload['activeVenues']} coins={len(payload['coins'])} totalOi=${payload['totals']['totalOiUsd']:,.0f}")


if __name__ == '__main__':
    main()
