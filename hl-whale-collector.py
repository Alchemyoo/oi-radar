#!/usr/bin/env python3
"""Hyperliquid whale snapshot -> explicit fresh JSON cache. No keys/proxy.

Public sources only:
  - https://stats-data.hyperliquid.xyz/Mainnet/leaderboard  (all accounts)
  - https://api.hyperliquid.xyz/info  POST clearinghouseState / metaAndAssetCtxs
Output: hl-whale-cache.json  (current positions of the top-N accounts by accountValue)
"""
import argparse, concurrent.futures, datetime as dt, json, math, time, urllib.request, urllib.error
from pathlib import Path

API='https://api.hyperliquid.xyz/info'
LB='https://stats-data.hyperliquid.xyz/Mainnet/leaderboard'

def post(obj, retries=4, timeout=25):
    last=None
    for i in range(retries):
        try:
            req=urllib.request.Request(API, data=json.dumps(obj).encode(),
                headers={'Content-Type':'application/json','User-Agent':'oi-radar-cache/1.0'})
            with urllib.request.urlopen(req, timeout=timeout) as r:
                return json.load(r)
        except urllib.error.HTTPError as e:
            if e.code in (429,418):
                last=e; time.sleep(3*(i+1)); continue
            raise
        except Exception as e:
            last=e; time.sleep(1.5*(i+1))
    raise last

def num(x, nd=None):
    try: v=float(x)
    except (TypeError,ValueError): return None
    if not math.isfinite(v): return None
    if nd is not None: v=round(v, nd)
    return v

def weighted_avg_entry(holders, side):
    num_sum=0.0; den_sum=0.0
    for h in holders:
        if h.get('s')!=side: continue
        sz=abs(num(h.get('sz')) or 0.0)
        ep=num(h.get('e'))
        if sz>0 and ep and ep>0:
            num_sum+=sz*ep; den_sum+=sz
    return round(num_sum/den_sum, 8) if den_sum>0 else None

def build_history_frame(ts_ms, marks, per_coin, min_pos_usd=10_000):
    """Build compact position snapshot using exact signed coin quantity (sz) so price drift never fakes adds."""
    pos_map={}
    for coin, holders in per_coin.items():
        c_pos={}
        for h in holders:
            v=h.get('v') or 0
            sz=num(h.get('sz'))
            if v<min_pos_usd or sz is None or sz==0: continue
            c_pos[h['a']]=[round(sz, 6), num(h.get('e'), 8)]
        if c_pos: pos_map[coin]=c_pos
    return {'ts': int(ts_ms), 'marks': {k: v for k, v in marks.items() if k in pos_map and v}, 'pos': pos_map}

def load_history_frames(history_path):
    p=Path(history_path)
    if not p.exists(): return []
    try:
        raw=json.loads(p.read_text(encoding='utf8'))
        frames=raw.get('frames') if isinstance(raw, dict) else (raw if isinstance(raw, list) else [])
        return [f for f in frames if isinstance(f, dict) and isinstance(f.get('ts'), (int, float)) and isinstance(f.get('pos'), dict)]
    except Exception:
        try:
            backup=p.with_name(f"{p.name}.corrupt.{int(time.time())}")
            backup.write_bytes(p.read_bytes())
        except Exception:
            pass
        return []

def update_history_frames(frames, new_frame, max_age_ms=28*3600*1000, max_frames=30):
    cur_ts=int(new_frame['ts'])
    kept=[]
    for f in sorted(frames, key=lambda x: x['ts']):
        ft=int(f['ts'])
        if cur_ts-ft>max_age_ms: continue
        # Deduplicate reruns within 10 minutes of current frame so 1h baseline stays genuine.
        if abs(cur_ts-ft)<600_000: continue
        kept.append(f)
    kept.append(new_frame)
    return kept[-max_frames:]

def save_history_frames(history_path, frames):
    p=Path(history_path)
    p.parent.mkdir(parents=True, exist_ok=True)
    tmp=p.with_suffix('.tmp')
    tmp.write_text(json.dumps({'schema': 'hl-whale-history-v1', 'updatedAt': int(time.time()*1000), 'frames': frames},
                              ensure_ascii=False, separators=(',', ':')), encoding='utf8')
    tmp.replace(p)

def pick_baseline_frame(frames, cur_ts, target_ms):
    lo=target_ms*0.55; hi=target_ms*1.65
    best=None; best_err=1e18
    for f in frames:
        dt_ms=cur_ts-int(f['ts'])
        if dt_ms<lo or dt_ms>hi: continue
        err=abs(dt_ms-target_ms)
        if err<best_err:
            best_err=err; best=f
    return best

def _bin_rebalance_events(events, mark_px):
    if not events: return []
    pxs=[e['px'] for e in events if e['px'] and e['px']>0]
    if not pxs: return []
    lo_p=min(pxs); hi_p=max(pxs)
    span=hi_p-lo_p
    ref=mark_px if (mark_px and mark_px>0) else (lo_p+hi_p)/2.0
    if span<=ref*0.002:
        half=ref*0.0025
        buckets=[{'lo': round(ref-half, 6), 'hi': round(ref+half, 6), 'mid': round(ref, 6),
                  'lAdd': 0, 'lSub': 0, 'sAdd': 0, 'sSub': 0, 'whales': []}]
        for e in events:
            b=buckets[0]
            b['lAdd']+=e['lAdd']; b['lSub']+=e['lSub']; b['sAdd']+=e['sAdd']; b['sSub']+=e['sSub']
            if e['tag'] not in b['whales'] and len(b['whales'])<10: b['whales'].append(e['tag'])
    else:
        nb=min(8, max(4, len(set(round(p, 4) for p in pxs))))
        step=span/nb
        buckets=[{'lo': round(lo_p+i*step, 6), 'hi': round(lo_p+(i+1)*step, 6), 'mid': round(lo_p+(i+0.5)*step, 6),
                  'lAdd': 0, 'lSub': 0, 'sAdd': 0, 'sSub': 0, 'whales': []} for i in range(nb)]
        for e in events:
            idx=min(nb-1, max(0, int((e['px']-lo_p)/step)))
            b=buckets[idx]
            b['lAdd']+=e['lAdd']; b['lSub']+=e['lSub']; b['sAdd']+=e['sAdd']; b['sSub']+=e['sSub']
            if e['tag'] not in b['whales'] and len(b['whales'])<10: b['whales'].append(e['tag'])
    out=[]
    for b in buckets:
        if (b['lAdd']+b['lSub']+b['sAdd']+b['sSub'])<5000: continue
        b['lAdd']=int(round(b['lAdd'])); b['lSub']=int(round(b['lSub']))
        b['sAdd']=int(round(b['sAdd'])); b['sSub']=int(round(b['sSub']))
        b['netLong']=b['lAdd']-b['lSub']; b['netShort']=b['sAdd']-b['sSub']
        out.append(b)
    out.sort(key=lambda x: -x['mid'])
    return out

def compute_rebalance_deltas(cur_frame, history_frames, coin_ranks=None, min_delta_usd=5000):
    """Compute exact 1h / 4h / 24h whale position quantity deltas and price-band footprints."""
    cur_ts=int(cur_frame['ts'])
    win_specs=[('1h', 3600*1000), ('4h', 4*3600*1000), ('24h', 24*3600*1000)]
    windows_out={}
    per_coin_out={}
    coin_ranks=coin_ranks or {}
    for w_key, target_ms in win_specs:
        base=pick_baseline_frame(history_frames, cur_ts, target_ms)
        if not base:
            windows_out[w_key]={'available': False, 'baseAt': None, 'spanMin': None,
                                'coinsNetUp': 0, 'coinsNetDown': 0, 'topInflow': [], 'topOutflow': []}
            continue
        base_ts=int(base['ts'])
        span_min=round((cur_ts-base_ts)/60000.0, 1)
        board_rows=[]
        cur_pos_all=cur_frame.get('pos', {})
        base_pos_all=base.get('pos', {})
        cur_marks=cur_frame.get('marks', {})
        base_marks=base.get('marks', {})
        for coin in cur_pos_all.keys():
            c_map=cur_pos_all.get(coin, {})
            b_map=base_pos_all.get(coin, {})
            mark=num(cur_marks.get(coin)) or num(base_marks.get(coin))
            if not mark or mark<=0: continue
            r_map=coin_ranks.get(coin, {})
            l_add=l_sub=s_add=s_sub=0.0
            changed_addrs=0
            events=[]
            for addr in set(c_map.keys()) | set(b_map.keys()):
                c_rec=c_map.get(addr)
                b_rec=b_map.get(addr)
                c_sz=float(c_rec[0]) if c_rec else 0.0
                b_sz=float(b_rec[0]) if b_rec else 0.0
                c_ep=num(c_rec[1]) if c_rec else None
                d_l_sz=max(0.0, c_sz)-max(0.0, b_sz)
                d_s_sz=max(0.0, -c_sz)-max(0.0, -b_sz)
                # Newly opened positions use exact fill entryPx when plausible; incremental changes use window mark price.
                px_ref=(c_ep if (b_sz==0 and c_ep and 0.75*mark<=c_ep<=1.25*mark) else mark)
                dl_add=max(0.0, d_l_sz)*px_ref
                dl_sub=max(0.0, -d_l_sz)*px_ref
                ds_add=max(0.0, d_s_sz)*px_ref
                ds_sub=max(0.0, -d_s_sz)*px_ref
                tot_chg=dl_add+dl_sub+ds_add+ds_sub
                if tot_chg<min_delta_usd: continue
                changed_addrs+=1
                l_add+=dl_add; l_sub+=dl_sub; s_add+=ds_add; s_sub+=ds_sub
                rk=r_map.get(addr)
                tag=f"#{rk}" if rk else ('0x..'+addr[-4:])
                events.append({'px': px_ref, 'lAdd': dl_add, 'lSub': dl_sub, 'sAdd': ds_add, 'sSub': ds_sub, 'tag': tag})
            net_delta=(l_add-l_sub)-(s_add-s_sub)
            bands=_bin_rebalance_events(events, mark)
            top_l=max(bands, key=lambda x: x['lAdd']) if bands and max(b['lAdd'] for b in bands)>0 else None
            top_s=max(bands, key=lambda x: x['sAdd']) if bands and max(b['sAdd'] for b in bands)>0 else None
            c_summary={
                'baseAt': base_ts, 'spanMin': span_min,
                'netDelta': int(round(net_delta)),
                'lAdd': int(round(l_add)), 'lSub': int(round(l_sub)),
                'sAdd': int(round(s_add)), 'sSub': int(round(s_sub)),
                'whalesChanged': changed_addrs,
                'topLongAdd': {'px': top_l['mid'], 'usd': top_l['lAdd']} if top_l else None,
                'topShortAdd': {'px': top_s['mid'], 'usd': top_s['sAdd']} if top_s else None,
                'bands': bands
            }
            per_coin_out.setdefault(coin, {})[w_key]=c_summary
            if abs(net_delta)>=min_delta_usd or (l_add+s_add)>=min_delta_usd:
                board_rows.append({'coin': coin, 'netDelta': int(round(net_delta)),
                                   'lAdd': int(round(l_add)), 'sAdd': int(round(s_add)),
                                   'whalesChanged': changed_addrs, 'mark': mark})
        inflow=sorted([x for x in board_rows if x['netDelta']>0], key=lambda x: -x['netDelta'])[:12]
        outflow=sorted([x for x in board_rows if x['netDelta']<0], key=lambda x: x['netDelta'])[:12]
        windows_out[w_key]={
            'available': True, 'baseAt': base_ts, 'spanMin': span_min,
            'coinsNetUp': sum(1 for x in board_rows if x['netDelta']>=50_000),
            'coinsNetDown': sum(1 for x in board_rows if x['netDelta']<=-50_000),
            'topInflow': inflow, 'topOutflow': outflow
        }
    return {'historyHours': len(history_frames), 'windows': windows_out}, per_coin_out

def collect(users_n=1500, holders_n=80, min_coin_usd=1_500_000, history_file=None):
    t0=time.time()
    req=urllib.request.Request(LB, headers={'User-Agent':'oi-radar-cache/1.0'})
    with urllib.request.urlopen(req, timeout=120) as r:
        lb=json.load(r)
    rows=sorted(lb['leaderboardRows'], key=lambda x: float(x.get('accountValue') or 0), reverse=True)[:users_n]
    addrs=[r['ethAddress'] for r in rows]

    states={}
    with concurrent.futures.ThreadPoolExecutor(max_workers=10) as pool:
        futs={pool.submit(post, {'type':'clearinghouseState','user':a}): a for a in addrs}
        for f in concurrent.futures.as_completed(futs):
            a=futs[f]
            try: d=f.result()
            except Exception: continue
            if isinstance(d, dict) and 'assetPositions' in d: states[a]=d
    if not states: raise ValueError('No clearinghouse states collected')

    meta=post({'type':'metaAndAssetCtxs'})
    marks={}; ois={}; fund={}
    for u, c in zip(meta[0]['universe'], meta[1]):
        coin=u['name']
        marks[coin]=num(c.get('markPx'), 8)
        try: ois[coin]=float(c.get('openInterest') or 0)*float(c.get('markPx') or 0)
        except (TypeError,ValueError): ois[coin]=None
        fund[coin]=num(c.get('funding'), 8)

    per_coin={}
    for a, d in states.items():
        for ap in d.get('assetPositions', []):
            p=ap.get('position') or {}
            try: szi=float(p.get('szi') or 0)
            except (TypeError,ValueError): continue
            if szi==0: continue
            coin=p.get('coin')
            if not coin: continue
            side='L' if szi>0 else 'S'
            val=abs(num(p.get('positionValue')) or 0)
            if val<=0: continue
            lev=p.get('leverage') or {}
            rec={'a':a.lower(),'s':side,'sz':num(p.get('szi'),6),'v':int(val),
                 'e':num(p.get('entryPx'),8),'lv':num(lev.get('value')),'lt':lev.get('type') or 'c',
                 'up':num(p.get('unrealizedPnl')),'roe':num(p.get('returnOnEquity'),4),
                 'lq':num(p.get('liquidationPx'),8)}
            per_coin.setdefault(coin, []).append(rec)

    coins_out=[]
    coin_ranks={}
    for coin, holders in per_coin.items():
        holders.sort(key=lambda x: -x['v'])
        coin_ranks[coin]={h['a']: idx+1 for idx, h in enumerate(holders[:200])}
        keep=holders[:holders_n]
        vL=sum(h['v'] for h in holders if h['s']=='L')
        vS=sum(h['v'] for h in holders if h['s']=='S')
        if vL+vS<min_coin_usd: continue
        coins_out.append({'coin':coin,'mark':marks.get(coin),
            'oi':int(ois[coin]) if ois.get(coin) else None,'fund':fund.get(coin),
            'wl':{'n':len(holders),'l':sum(1 for h in holders if h['s']=='L'),
                  's':sum(1 for h in holders if h['s']=='S'),
                  'vL':int(vL),'vS':int(vS),'cov':num((vL+vS)/ois[coin],4) if ois.get(coin) else None,
                  'avgLongPx':weighted_avg_entry(holders, 'L'),
                  'avgShortPx':weighted_avg_entry(holders, 'S')},
            'holders':keep})
    coins_out.sort(key=lambda c: -(c['wl']['vL']+c['wl']['vS']))
    now_ms=int(time.time()*1000)
    rebalance_top=None
    if history_file:
        tracked={c['coin'] for c in coins_out}
        tracked_per_coin={k: v for k, v in per_coin.items() if k in tracked}
        cur_frame=build_history_frame(now_ms, marks, tracked_per_coin)
        prev_frames=load_history_frames(history_file)
        next_frames=update_history_frames(prev_frames, cur_frame)
        rebalance_top, per_coin_rb=compute_rebalance_deltas(cur_frame, next_frames, coin_ranks)
        save_history_frames(history_file, next_frames)
        for c in coins_out:
            if c['coin'] in per_coin_rb:
                c['rebalance']=per_coin_rb[c['coin']]
    out={'generatedAt':now_ms,'source':'hyperliquid',
         'usersScanned':users_n,'accountsHit':len(states),
         'lagNote':'hourly snapshot of top-N accounts by accountValue; per-symbol ranking covers these whales only',
         'coins':coins_out}
    if rebalance_top is not None:
        out['rebalance']=rebalance_top
    return out

def main():
    ap=argparse.ArgumentParser()
    ap.add_argument('--users', type=int, default=1500)
    ap.add_argument('--holders', type=int, default=80)
    ap.add_argument('--min-coin-usd', type=float, default=1_500_000)
    ap.add_argument('--output', default='hl-whale-cache.json')
    ap.add_argument('--history-file', default=None, help='Persistent 24h rolling hourly history JSON for 1h/4h/24h rebalance deltas')
    a=ap.parse_args()
    data=collect(a.users, a.holders, a.min_coin_usd, history_file=a.history_file)
    out_p=Path(a.output)
    tmp=out_p.with_suffix('.tmp')
    tmp.write_text(json.dumps(data, ensure_ascii=False, separators=(',',':')), encoding='utf8')
    tmp.replace(out_p)
    size=out_p.stat().st_size
    hist_h=data.get('rebalance', {}).get('historyHours', 0)
    print(f"coins={len(data['coins'])} accountsHit={data['accountsHit']} historyHours={hist_h} bytes={size} "
          f"at={time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime(data['generatedAt']/1000))}")

if __name__=='__main__':
    main()
