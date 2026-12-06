#!/usr/bin/env python3
"""生成 SMC (Smart Money Concepts) 独立参考基准 fixtures/smc-golden.json。

参考口径对齐 ICT / joshyattridge/smart-money-concepts 与 LuxAlgo Pine v6 因果确认模型：
- 摆动高低点在 bar i 形成后，必须等待右侧 sLen 根 K 线全部走完（confirmAt = i + sLen）才可确认，严禁提前可见；
- 结构延续为 BOS，结构反转（sDir 由 -1 翻 +1 或 +1 翻 -1）为 CHoCH；
- 突破前最近一根反向 K 线记为订单块 OB，后续收盘击穿底/顶则标记 state=2（失效，绝不再参与评分）；
- 三根 K 线缺口 >= fvgMinAtr * ATR14 记为 FVG，收盘反向击穿转为失衡翻转 (state=1)，再次反向击穿失效 (state=2)。
"""
import json, math
from pathlib import Path


def ref_sma_atr(bars, n=14):
    out = [None] * len(bars)
    trs = []
    for i, b in enumerate(bars):
        pc = bars[i - 1]['c'] if i else b['c']
        trs.append(max(b['h'] - b['l'], abs(b['h'] - pc), abs(b['l'] - pc)))
        if i >= n - 1:
            out[i] = sum(trs[i - n + 1 : i + 1]) / n
    return out


def ref_pivots(bars, length, kind):
    res = []
    for i in range(length, len(bars) - length):
        a = bars[i]['h'] if kind == 'h' else bars[i]['l']
        ok = True
        gt = False
        for k in range(1, length + 1):
            lv = bars[i - k]['h'] if kind == 'h' else bars[i - k]['l']
            rv = bars[i + k]['h'] if kind == 'h' else bars[i + k]['l']
            if (a < lv or a < rv) if kind == 'h' else (a > lv or a > rv):
                ok = False
                break
            if (a > lv or a > rv) if kind == 'h' else (a < lv or a < rv):
                gt = True
        if ok and gt:
            res.append({'i': i, 'price': a, 'confirmAt': i + length})
    return res


def ref_analyze(bars, s_len=5, ob_lookback=20, fvg_min_atr=0.15, eq_tol=0.15):
    n = len(bars)
    if n < s_len * 3 + 5:
        return None
    atr = ref_sma_atr(bars, 14)
    ph = ref_pivots(bars, s_len, 'h')
    pl = ref_pivots(bars, s_len, 'l')
    events = {'bos': 0, 'bearBos': 0, 'choch': 0, 'bearChoch': 0, 'sweepBuy': 0, 'sweepSell': 0}
    swing_high = None
    swing_low = None
    s_dir = 0
    hi_broken = False
    lo_broken = False
    obs, fvgs, eq, swings_h, swings_l = [], [], [], [], []
    last_sweep_buy = -10**9
    last_sweep_sell = -10**9
    last_event = None
    pi = 0
    pli = 0

    def find_ob(idx, bull):
        for k in range(1, min(ob_lookback, idx) + 1):
            c = bars[idx - k]
            if (c['c'] < c['o']) if bull else (c['c'] > c['o']):
                return {'dir': 1 if bull else -1, 'top': c['h'], 'bottom': c['l'], 'bar': idx - k, 'state': 0}
        return None

    for i in range(1, n):
        while pi < len(ph) and ph[pi]['confirmAt'] <= i:
            p = ph[pi]
            pi += 1
            if swing_high is not None and atr[i] and abs(p['price'] - swing_high) <= atr[i] * eq_tol:
                eq.append({'type': 'EQH', 'price': max(p['price'], swing_high), 'bar': p['i'], 'swept': False})
            swings_h.append({'price': p['price'], 'bar': p['i'], 'swept': False})
            swing_high = p['price']
            hi_broken = False
        while pli < len(pl) and pl[pli]['confirmAt'] <= i:
            p = pl[pli]
            pli += 1
            if swing_low is not None and atr[i] and abs(p['price'] - swing_low) <= atr[i] * eq_tol:
                eq.append({'type': 'EQL', 'price': min(p['price'], swing_low), 'bar': p['i'], 'swept': False})
            swings_l.append({'price': p['price'], 'bar': p['i'], 'swept': False})
            swing_low = p['price']
            lo_broken = False

        b = bars[i]
        for e in eq:
            if not e['swept']:
                if e['type'] == 'EQH' and b['h'] > e['price']:
                    e['swept'] = True
                elif e['type'] == 'EQL' and b['l'] < e['price']:
                    e['swept'] = True
        for sh in swings_h:
            if not sh['swept'] and b['h'] > sh['price']:
                sh['swept'] = True
        for sl in swings_l:
            if not sl['swept'] and b['l'] < sl['price']:
                sl['swept'] = True

        if swing_high is not None and not hi_broken and b['c'] > swing_high:
            if s_dir == -1:
                events['choch'] += 1
                last_event = {'type': 'CHoCH↑', 'bar': i, 'price': swing_high}
            else:
                events['bos'] += 1
                last_event = {'type': 'BOS↑', 'bar': i, 'price': swing_high}
            ob = find_ob(i, True)
            if ob:
                obs.append(ob)
            s_dir = 1
            hi_broken = True

        if swing_low is not None and not lo_broken and b['c'] < swing_low:
            if s_dir == 1:
                events['bearChoch'] += 1
                last_event = {'type': 'CHoCH↓', 'bar': i, 'price': swing_low}
            else:
                events['bearBos'] += 1
                last_event = {'type': 'BOS↓', 'bar': i, 'price': swing_low}
            ob = find_ob(i, False)
            if ob:
                obs.append(ob)
            s_dir = -1
            lo_broken = True

        if swing_high is not None and not hi_broken and b['h'] > swing_high and b['c'] < swing_high:
            events['sweepBuy'] += 1
            last_sweep_buy = i
            hi_broken = True
        if swing_low is not None and not lo_broken and b['l'] < swing_low and b['c'] > swing_low:
            events['sweepSell'] += 1
            last_sweep_sell = i
            lo_broken = True

        if i >= 2 and atr[i]:
            gap_up = b['l'] - bars[i - 2]['h']
            gap_dn = bars[i - 2]['l'] - b['h']
            if gap_up > 0 and gap_up >= atr[i] * fvg_min_atr:
                fvgs.append({'dir': 1, 'top': b['l'], 'bottom': bars[i - 2]['h'], 'bar': i, 'state': 0})
            if gap_dn > 0 and gap_dn >= atr[i] * fvg_min_atr:
                fvgs.append({'dir': -1, 'top': bars[i - 2]['l'], 'bottom': b['h'], 'bar': i, 'state': 0})

        for o in obs:
            if o['state'] == 2:
                continue
            if o['dir'] == 1:
                if b['c'] < o['bottom']:
                    o['state'] = 2
                elif o['state'] == 0 and b['l'] <= o['top']:
                    o['state'] = 1
            else:
                if b['c'] > o['top']:
                    o['state'] = 2
                elif o['state'] == 0 and b['h'] >= o['bottom']:
                    o['state'] = 1

        for f in fvgs:
            if f['state'] == 2:
                continue
            if f['state'] == 0 and f['dir'] == 1 and b['c'] < f['bottom']:
                f['state'] = 1
                f['dir'] = -1
            elif f['state'] == 0 and f['dir'] == -1 and b['c'] > f['top']:
                f['state'] = 1
                f['dir'] = 1
            elif f['state'] == 1 and ((f['dir'] == -1 and b['c'] > f['top']) or (f['dir'] == 1 and b['c'] < f['bottom'])):
                f['state'] = 2

    last = n - 1
    close = bars[last]['c']
    atr_now = atr[last] or 0
    pd_pos = (close - swing_low) / (swing_high - swing_low) if (swing_high is not None and swing_low is not None and swing_high > swing_low) else None
    live_obs = [o for o in obs if o['state'] != 2][-8:]
    live_fvgs = [f for f in fvgs if f['state'] != 2][-8:]
    near_ob = [o for o in live_obs if atr_now and ((o['top'] >= close - atr_now * 4) if o['dir'] == 1 else (o['bottom'] <= close + atr_now * 4))]
    unswept_bsl = sorted([x for x in swings_h if not x['swept'] and x['price'] > close], key=lambda x: x['price'])[:3]
    unswept_ssl = sorted([x for x in swings_l if not x['swept'] and x['price'] < close], key=lambda x: -x['price'])[:3]
    score = 0
    parts = []
    if s_dir != 0 and pd_pos is not None:
        if (s_dir == 1 and pd_pos < 0.5) or (s_dir == -1 and pd_pos > 0.5):
            score += 25
            parts.append('折价区 25')
        score += 25
        parts.append('结构 25')
        if any(o['dir'] == s_dir for o in near_ob):
            score += 20
            parts.append('邻近OB 20')
        if any(f['dir'] == s_dir for f in live_fvgs):
            score += 15
            parts.append('FVG 15')
        if ((last - last_sweep_sell) <= 30) if s_dir == 1 else ((last - last_sweep_buy) <= 30):
            score += 15
            parts.append('扫单 15')

    return {
        'dir': s_dir,
        'lastEvent': last_event,
        'swingHigh': swing_high,
        'swingLow': swing_low,
        'events': events,
        'obs': live_obs,
        'fvgs': live_fvgs,
        'bsl': unswept_bsl,
        'ssl': unswept_ssl,
        'score': min(100, score),
        'scoreParts': parts,
    }


def make_bar(idx, o, h, l, c, v=1000.0):
    return {'t': idx * 3600000, 'o': round(o, 4), 'h': round(h, 4), 'l': round(l, 4), 'c': round(c, 4), 'v': v}


def build_scenarios():
    scenarios = []

    # 1. 多头阶梯上升 BOS↑ + 有效需求 OB + 看涨 FVG 回踩折价区
    b1 = []
    for i in range(80):
        wave = math.sin(i * 0.45) * 4.0
        trend = i * 0.32
        c = 100.0 + trend + wave
        o = c - (0.8 if math.cos(i * 0.45) >= 0 else -0.8)
        # 在第 58 根制造强脉冲看涨 FVG
        if i == 58:
            o, c = 116.0, 123.5
        elif i == 57:
            o, c = 117.5, 115.8  # 突破前阴线 → 需求 OB
        h = max(o, c) + 0.9
        l = min(o, c) - 0.9
        b1.append(make_bar(i, o, h, l, c))
    scenarios.append({'name': 'bull_bos_ob_fvg', 'sLen': 5, 'bars': b1, 'expected': ref_analyze(b1, s_len=5)})

    # 2. 先涨后暴跌击穿需求 OB 触发 CHoCH↓，验证失效多头 OB 绝不残留计分
    b2 = []
    for i in range(90):
        if i < 55:
            c = 100.0 + i * 0.35 + math.sin(i * 0.5) * 3.5
        else:
            c = 119.0 - (i - 55) * 0.95 + math.sin(i * 0.5) * 2.2
        o = c - (0.7 if (i == 0 or c >= b2[-1]['c']) else -0.9)
        h = max(o, c) + 0.8
        l = min(o, c) - 0.8
        b2.append(make_bar(i, o, h, l, c))
    scenarios.append({'name': 'choch_down_and_broken_ob_invalidated', 'sLen': 5, 'bars': b2, 'expected': ref_analyze(b2, s_len=5)})

    # 3. 等高流动性 (EQH) 插针扫损 (Sweep) 后反转下行
    b3 = []
    pts = [100 + math.sin(i * 0.42) * 5.0 for i in range(85)]
    for i, base_c in enumerate(pts):
        o = pts[i - 1] if i else base_c - 0.5
        c = base_c
        h = max(o, c) + 0.7
        l = min(o, c) - 0.7
        if i == 48:
            # 对前高插针扫损但收盘收回前高下方
            h = 108.5
            c = 103.2
        if i > 60:
            c = 102.0 - (i - 60) * 0.65 + math.sin(i * 0.5) * 1.8
            o = c + 0.6
            h = max(o, c) + 0.6
            l = min(o, c) - 0.6
        b3.append(make_bar(i, o, h, l, c))
    scenarios.append({'name': 'liquidity_sweep_and_bear_break', 'sLen': 5, 'bars': b3, 'expected': ref_analyze(b3, s_len=5)})

    return {
        'schemaVersion': 1,
        'spec': 'ICT-SMC-causal-pivot-v1',
        'scenarios': scenarios,
    }


def main():
    out = Path(__file__).resolve().parent.parent / 'fixtures' / 'smc-golden.json'
    data = build_scenarios()
    out.write_text(json.dumps(data, ensure_ascii=False, indent=2) + '\n', encoding='utf8')
    print(f"wrote {out} scenarios={len(data['scenarios'])}")
    for sc in data['scenarios']:
        ex = sc['expected']
        print(f"  - {sc['name']}: dir={ex['dir']} lastEvent={ex['lastEvent']} obs={len(ex['obs'])} fvgs={len(ex['fvgs'])} score={ex['score']}")


if __name__ == '__main__':
    main()
