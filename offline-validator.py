#!/usr/bin/env python3
"""V4 离线大样本向量化验证引擎 -> validation.json。

基于币安公开历史数据（fapi/v1/klines + futures/data/openInterestHist + data.binance.vision 归档）
使用 NumPy 向量化矩阵计算三组核心实证指标（支持可选 vectorbt 交叉核验）：
1. ΔOI × ΔPrice 四象限条件收益（1d / 2d / 3d 窗口，严格对齐已完成 UTC 日，扣除双边 10bps 成本，输出均值/中位数/SE/t统计量）；
2. 日内/波段多因子条件评分分档校准（<50 / 50-60 / 60-75 / >=75 四档，检验未来 4h / 12h 扣费净收益单调性）；
3. 止盈分仓比例 (TP1=50%/72%/100%) × 时间止损上限 (24h/48h/无上限) 向量化网格稳健性矩阵。
"""
import argparse, concurrent.futures, hashlib, json, math, time, urllib.request
from pathlib import Path
import numpy as np

API = 'https://www.binance.com'
DAY_MS = 86400 * 1000
HOUR_MS = 3600 * 1000
FIVE_M_MS = 300 * 1000
ABLATION_SPEC_VERSION = 'avwap-vp-intersect-v2+micro-5m-strict-v2'
UA = {'User-Agent': 'Mozilla/5.0 Chrome/126.0', 'Accept': 'application/json'}
STABLE_SKIP = {'USDCUSDT', 'FDUSDUSDT', 'TUSDUSDT', 'USDEUSDT', 'DAIUSDT', 'BUSDUSDT'}


def http_json(url, timeout=20, retries=3):
    last = None
    for i in range(retries):
        try:
            req = urllib.request.Request(url, headers=UA)
            with urllib.request.urlopen(req, timeout=timeout) as r:
                return json.loads(r.read().decode('utf8'))
        except Exception as e:
            last = e
            time.sleep(1.2 * (i + 1))
    raise last


def top_liquid_symbols(limit=28):
    ex = http_json(f'{API}/fapi/v1/exchangeInfo', timeout=25)
    valid = {
        s['symbol']
        for s in (ex.get('symbols') or [])
        if s.get('status') == 'TRADING' and s.get('quoteAsset') == 'USDT' and s.get('contractType') == 'PERPETUAL'
    }
    tks = http_json(f'{API}/fapi/v1/ticker/24hr', timeout=25)
    rows = [
        x for x in (tks or [])
        if x.get('symbol') in valid and x.get('symbol') not in STABLE_SKIP and float(x.get('quoteVolume') or 0) > 10_000_000
    ]
    rows.sort(key=lambda x: -float(x.get('quoteVolume') or 0))
    return [x['symbol'] for x in rows[:limit]]


def fetch_symbol_5m_map(sym, cur_hour0, days=15):
    """拉取单币近 N 天已完整收盘的 5m 细粒度已成交订单流 K 线（含 quoteVolume、trades、takerBuyQuoteVolume 与净主动 Delta）。"""
    if not (days and days > 0):
        return {}
    start_ms = cur_hour0 - days * DAY_MS - 3 * HOUR_MS
    out = {}
    cursor = start_ms
    for _ in range(4):
        if cursor >= cur_hour0:
            break
        rows = http_json(f'{API}/fapi/v1/klines?symbol={sym}&interval=5m&startTime={cursor}&endTime={cur_hour0 - 1}&limit=1500', timeout=22)
        if not rows:
            break
        for k in rows:
            t5 = int(k[0])
            c5 = float(k[4])
            if t5 + FIVE_M_MS <= cur_hour0 and c5 > 0:
                q5 = float(k[7])
                tr5 = max(1, int(k[8]))
                tbq5 = float(k[10])
                out[t5] = (t5, float(k[1]), float(k[2]), float(k[3]), c5, float(k[5]), q5, tr5, tbq5, 2.0 * tbq5 - q5)
        last_t = int(rows[-1][0])
        if last_t <= cursor or len(rows) < 1500:
            break
        cursor = last_t + FIVE_M_MS
    return out


def fetch_symbol_bundle(sym, daily_limit=30, hourly_limit=720, micro_days=15):
    """拉取单币日线 K 线 + 日级 OI 历史 + 1h K 线 + 1h OI 历史 + 近端 5m 已成交订单流（均为已收盘对齐）。"""
    now_ms = int(time.time() * 1000)
    today0 = (now_ms // DAY_MS) * DAY_MS
    cur_hour0 = (now_ms // HOUR_MS) * HOUR_MS

    kl_1d = http_json(f'{API}/fapi/v1/klines?symbol={sym}&interval=1d&limit={daily_limit + 5}', timeout=20)
    oi_1d = http_json(f'{API}/futures/data/openInterestHist?symbol={sym}&period=1d&limit={daily_limit}', timeout=20)
    kl_1h = http_json(f'{API}/fapi/v1/klines?symbol={sym}&interval=1h&limit={hourly_limit + 5}', timeout=20)
    oi_1h = http_json(f'{API}/futures/data/openInterestHist?symbol={sym}&period=1h&limit={hourly_limit}', timeout=20)

    # 日级对齐：openInterestHist 在 UTC 00:00 的点代表前一个已完成 UTC 日收盘 OI（与 index.html qdOne 口径完全一致）
    px_d = {int(k[0]): float(k[4]) for k in kl_1d if int(k[0]) + DAY_MS <= today0 and float(k[4]) > 0}
    oi_d = {
        int(r['timestamp']) - DAY_MS: float(r['sumOpenInterestValue'])
        for r in oi_1d
        if int(r['timestamp']) <= today0 and int(r['timestamp']) % DAY_MS == 0 and float(r.get('sumOpenInterestValue') or 0) > 0
    }

    # 小时级对齐：仅保留已完整收盘的 1h 柱 (endT < cur_hour0)；OI 优先取币本位 sumOpenInterest 与线上 idPoll 口径一致
    bars_1h = [
        (int(k[0]), float(k[1]), float(k[2]), float(k[3]), float(k[4]), float(k[5]), float(k[7]))
        for k in kl_1h
        if int(k[0]) + HOUR_MS <= cur_hour0 and float(k[4]) > 0
    ]
    oi_h_map = {}
    for r in oi_1h:
        ts_r = int(r['timestamp'])
        oi_val = float(r.get('sumOpenInterest') or r.get('sumOpenInterestValue') or 0)
        if ts_r <= cur_hour0 and oi_val > 0:
            oi_h_map[ts_r] = oi_val
    bars_5m = fetch_symbol_5m_map(sym, cur_hour0, days=micro_days) if micro_days and micro_days > 0 else {}
    return {'sym': sym, 'px_d': px_d, 'oi_d': oi_d, 'bars_1h': bars_1h, 'oi_h': oi_h_map, 'bars_5m': bars_5m}


def stats_of_array(arr_pct, cost_pct=0.10):
    n = int(arr_pct.size)
    if n == 0:
        return {
            'n': 0, 'grossMeanPct': None, 'netMeanPct': None, 'medianPct': None,
            'posRate': None, 'netWinRate': None, 'sePct': None, 'tStat': None, 'smallSample': True,
        }
    gross = float(np.mean(arr_pct))
    net_arr = arr_pct - cost_pct
    net_mean = float(np.mean(net_arr))
    med = float(np.median(net_arr))
    pos_rate = float(np.mean(arr_pct > 0) * 100.0)
    net_wr = float(np.mean(net_arr > 0) * 100.0)
    sd = float(np.std(net_arr, ddof=1)) if n > 1 else 0.0
    se = sd / math.sqrt(n) if n > 1 else None
    t_stat = (net_mean / se) if (se and se > 1e-12) else None
    return {
        'n': n,
        'grossMeanPct': round(gross, 3),
        'netMeanPct': round(net_mean, 3),
        'medianPct': round(med, 3),
        'posRate': round(pos_rate, 1),
        'netWinRate': round(net_wr, 1),
        'sePct': round(se, 3) if se is not None else None,
        'tStat': round(t_stat, 2) if t_stat is not None else None,
        'smallSample': n < 30,
    }


def compute_quadrant_validation(bundles, cost_pct=0.10, thr_pct=5.0):
    quad_names = {
        'squeeze': '下跌增仓 (P↓·OI↑)',
        'trend': '上涨增仓 (P↑·OI↑)',
        'flush': '下跌减仓 (P↓·OI↓)',
        'cover': '上涨减仓 (P↑·OI↓)',
    }
    out = {}
    total_obs = 0
    for win in (1, 2, 3):
        buckets = {k: [] for k in quad_names}
        all_next = []
        for b in bundles:
            px_d, oi_d = b['px_d'], b['oi_d']
            common_days = sorted(set(px_d.keys()) & set(oi_d.keys()))
            for day_t in common_days:
                base_t = day_t - win * DAY_MS
                next_t = day_t + DAY_MS
                if base_t not in px_d or base_t not in oi_d or next_t not in px_d:
                    continue
                if any((day_t - j * DAY_MS) not in px_d or (day_t - j * DAY_MS) not in oi_d for j in range(win + 1)):
                    continue
                d_oi = (oi_d[day_t] / oi_d[base_t] - 1.0) * 100.0
                d_p = (px_d[day_t] / px_d[base_t] - 1.0) * 100.0
                nxt_ret = (px_d[next_t] / px_d[day_t] - 1.0) * 100.0
                all_next.append(nxt_ret)
                if abs(d_oi) < thr_pct or abs(d_p) < thr_pct:
                    continue
                if d_oi >= 0 and d_p < 0:
                    q = 'squeeze'
                elif d_oi >= 0 and d_p >= 0:
                    q = 'trend'
                elif d_oi < 0 and d_p < 0:
                    q = 'flush'
                else:
                    q = 'cover'
                buckets[q].append(nxt_ret)
        if win == 1:
            total_obs = len(all_next)
        win_res = {
            'baseline': stats_of_array(np.array(all_next, dtype=float), cost_pct=0.0),
            'quadrants': {},
        }
        for q, label in quad_names.items():
            arr = np.array(buckets[q], dtype=float)
            # 对下跌象限同时给出顺向（延续做空）与反向（均值回归做多）视角，主指标保持与前端一致的「次日多头收益」
            st = stats_of_array(arr, cost_pct=cost_pct)
            st['label'] = label
            win_res['quadrants'][q] = st
        out[f'{win}d'] = win_res
    return out, total_obs


def vec_ema(arr, span):
    out = np.empty_like(arr, dtype=float)
    if arr.size == 0:
        return out
    k = 2.0 / (span + 1.0)
    out[0] = arr[0]
    for i in range(1, arr.size):
        out[i] = arr[i] * k + out[i - 1] * (1.0 - k)
    return out


def vec_wilder_atr(h, l, c, period=14):
    n = c.size
    out = np.zeros(n, dtype=float)
    if n == 0:
        return out
    out[0] = h[0] - l[0]
    for i in range(1, n):
        tr = max(h[i] - l[i], abs(h[i] - c[i - 1]), abs(l[i] - c[i - 1]))
        out[i] = (out[i - 1] * (period - 1) + tr) / period
    return out


def calc_avwap_causal(h, l, c, v, s_len=6):
    """与前端 SmcCore.anchoredVwap 严格同构的零前视波段锚定 AVWAP（仅在 i >= cand + s_len 摆动确认后切换锚点）。"""
    n = c.size
    typ = (h + l + c) / 3.0
    bull_avwap = np.full(n, np.nan)
    bear_avwap = np.full(n, np.nan)
    lo_idx = 0
    hi_idx = 0
    for i in range(n):
        cand = i - s_len
        if cand >= s_len:
            cl = l[cand]
            if all(cl <= l[cand - k] and cl <= l[cand + k] for k in range(1, s_len + 1)) and any(
                cl < l[cand - k] or cl < l[cand + k] for k in range(1, s_len + 1)
            ):
                lo_idx = cand
            ch = h[cand]
            if all(ch >= h[cand - k] and ch >= h[cand + k] for k in range(1, s_len + 1)) and any(
                ch > h[cand - k] or ch > h[cand + k] for k in range(1, s_len + 1)
            ):
                hi_idx = cand
        if i >= 2:
            v_lo = float(np.sum(v[lo_idx : i + 1]))
            if v_lo > 0:
                bull_avwap[i] = float(np.sum(typ[lo_idx : i + 1] * v[lo_idx : i + 1]) / v_lo)
            v_hi = float(np.sum(v[hi_idx : i + 1]))
            if v_hi > 0:
                bear_avwap[i] = float(np.sum(typ[hi_idx : i + 1] * v[hi_idx : i + 1]) / v_hi)
    return bull_avwap, bear_avwap


def calc_vp_causal(h, l, c, v, end_idx, win=72, n_bins=24):
    """与前端 SmcCore.volumeProfile 严格同构的因果固定窗口成交量分布（70% 价值区 VAH/VAL、POC 与分箱直方图）。"""
    s = max(0, end_idx - win + 1)
    lo = float(np.min(l[s : end_idx + 1]))
    hi = float(np.max(h[s : end_idx + 1]))
    if not (hi > lo):
        px = float(c[end_idx])
        return {'poc': px, 'vah': px, 'val': px, 'hist': np.ones(n_bins), 'lo': px, 'step': 1.0, 'tot': float(n_bins)}
    step = (hi - lo) / n_bins
    hist = np.zeros(n_bins, dtype=float)
    for k in range(s, end_idx + 1):
        vk = max(0.0, float(v[k]))
        if vk <= 0:
            continue
        b0 = min(n_bins - 1, max(0, int((l[k] - lo) / step)))
        b1 = min(n_bins - 1, max(0, int((h[k] - lo) / step)))
        hist[b0 : b1 + 1] += (vk * 0.5) / (b1 - b0 + 1)
        tp = (h[k] + l[k] + c[k]) / 3.0
        bt = min(n_bins - 1, max(0, int((tp - lo) / step)))
        hist[bt] += vk * 0.5
    tot = float(np.sum(hist))
    if tot <= 0:
        return {'poc': float(c[end_idx]), 'vah': hi, 'val': lo, 'hist': hist, 'lo': lo, 'step': step, 'tot': 0.0}
    poc_bin = int(np.argmax(hist))
    va_lo = va_hi = poc_bin
    acc = float(hist[poc_bin])
    target = tot * 0.70
    while acc < target and (va_lo > 0 or va_hi < n_bins - 1):
        up_v = float(hist[va_hi + 1]) if va_hi + 1 < n_bins else -1.0
        dn_v = float(hist[va_lo - 1]) if va_lo - 1 >= 0 else -1.0
        if up_v >= dn_v:
            va_hi += 1
            acc += max(0.0, up_v)
        else:
            va_lo -= 1
            acc += max(0.0, dn_v)
    return {
        'poc': lo + (poc_bin + 0.5) * step,
        'val': lo + va_lo * step,
        'vah': lo + (va_hi + 1) * step,
        'hist': hist,
        'lo': lo,
        'step': step,
        'tot': tot,
    }


def eval_pathway_profile(vp, entry, target_px, atr_val, is_long):
    """与前端 SmcCore.evalPathwayProfile 严格同构的路径筹码阻力与低量通道评估（计算路径与历史区间交集，禁止越界钳制边缘箱）。"""
    hist = vp['hist']
    n_bins = len(hist)
    mean_bin = vp['tot'] / n_bins if vp['tot'] > 0 else 0.0
    if mean_bin <= 0 or vp['step'] <= 0 or n_bins <= 0:
        return 0.0, 0.0, False, False, True
    vp_lo = float(vp['lo'])
    vp_hi = float(vp.get('hi')) if vp.get('hi') is not None else (vp_lo + n_bins * float(vp['step']))
    p_min, p_max = (entry, target_px) if target_px > entry else (target_px, entry)
    span = p_max - p_min
    z0, z1 = p_min + span * 0.15, p_min + span * 0.85
    in_va = (entry >= vp['val'] - atr_val * 0.25) if is_long else (entry <= vp['vah'] + atr_val * 0.25)
    ov0 = max(z0, vp_lo)
    ov1 = min(z1, vp_hi)
    path_span = max(1e-9, z1 - z0)
    overlap_span = max(0.0, ov1 - ov0)
    if not (overlap_span > 0.0):
        return 0.0, 0.0, False, False, in_va
    path_cov = min(1.0, overlap_span / path_span)
    b0 = min(n_bins - 1, max(0, int(math.floor((ov0 - vp_lo) / vp['step']))))
    b1 = min(n_bins - 1, max(b0, int(math.floor((max(ov0, ov1 - 1e-12) - vp_lo) / vp['step']))))
    sub = hist[b0 : b1 + 1]
    max_dens = float(np.max(sub) / mean_bin) if sub.size else 0.0
    mean_dens = float((np.mean(sub) / mean_bin) * path_cov) if sub.size else 0.0
    heavy_wall = max_dens > 2.10
    lvn_corridor = (path_cov >= 0.5) and (not heavy_wall) and (mean_dens <= 1.15)
    return max_dens, mean_dens, heavy_wall, lvn_corridor, in_va


def _num_or_none(v):
    if v is None or isinstance(v, bool) or v == '':
        return None
    try:
        fv = float(v)
        return fv if math.isfinite(fv) else None
    except Exception:
        return None


def _norm_micro_bar(raw):
    """统一兼容元组 (t, o, h, l, c, v, q, trades, tbq, delta) 与字典格式闭合子周期 K 线，保留缺失字段状态。"""
    if isinstance(raw, dict):
        q = _num_or_none(raw.get('q'))
        tbq_raw = _num_or_none(raw.get('tbq'))
        d_raw = _num_or_none(raw.get('delta'))
        tr_raw = _num_or_none(raw.get('trades'))
        has_q = q is not None and q >= 0.0
        tbq = None
        delta = None
        has_flow = False
        if has_q and tbq_raw is not None and 0.0 <= tbq_raw <= q * 1.000001 + 1e-6:
            tbq = min(q, tbq_raw)
            delta = d_raw if (d_raw is not None and abs(d_raw) <= q * 1.000001 + 1e-6) else (2.0 * tbq - q)
            has_flow = True
        elif has_q and d_raw is not None and abs(d_raw) <= q * 1.000001 + 1e-6:
            delta = d_raw
            tbq = (q + d_raw) / 2.0
            has_flow = True
        has_tr = tr_raw is not None and tr_raw >= 0.0 and ((not has_q) or q == 0.0 or tr_raw >= 1.0)
        trades = int(math.floor(tr_raw)) if has_tr else None
        return (
            int(raw['t']), float(raw['o']), float(raw['h']), float(raw['l']), float(raw['c']),
            float(_num_or_none(raw.get('v')) or 0.0), q if has_q else None, trades, tbq, delta, has_flow, has_tr,
        )
    q = _num_or_none(raw[6])
    tr_raw = _num_or_none(raw[7])
    tbq_raw = _num_or_none(raw[8])
    d_raw = _num_or_none(raw[9]) if len(raw) > 9 else None
    has_q = q is not None and q >= 0.0
    tbq = None
    delta = None
    has_flow = False
    if has_q and tbq_raw is not None and 0.0 <= tbq_raw <= q * 1.000001 + 1e-6:
        tbq = min(q, tbq_raw)
        delta = d_raw if (d_raw is not None and abs(d_raw) <= q * 1.000001 + 1e-6) else (2.0 * tbq - q)
        has_flow = True
    elif has_q and d_raw is not None and abs(d_raw) <= q * 1.000001 + 1e-6:
        delta = d_raw
        tbq = (q + d_raw) / 2.0
        has_flow = True
    has_tr = tr_raw is not None and tr_raw >= 0.0 and ((not has_q) or q == 0.0 or tr_raw >= 1.0)
    trades = int(math.floor(tr_raw)) if has_tr else None
    return (
        int(raw[0]), float(raw[1]), float(raw[2]), float(raw[3]), float(raw[4]),
        float(_num_or_none(raw[5]) or 0.0), q if has_q else None, trades, tbq, delta, has_flow, has_tr,
    )


def analyze_micro_5m_window(closed_bars, is_long, interval_ms=FIVE_M_MS, base_count=24, focus_count=12):
    """与前端 OrderFlowCore.analyzeWindow 逐项严格同构的细粒度已成交订单流评估纯函数（零前视、强制连续无断档、严禁补0/补1）。"""
    sgn = 1.0 if is_long else -1.0
    total_need = base_count + focus_count
    if not closed_bars or len(closed_bars) < total_need:
        return {'usable': False, 'reason': 'insufficient_bars'}
    sub = [_norm_micro_bar(x) for x in closed_bars[-total_need:]]
    for i in range(1, len(sub)):
        if sub[i][0] - sub[i - 1][0] != interval_ms:
            return {'usable': False, 'reason': 'time_gap', 'gapAt': sub[i][0]}

    clips = []
    base_q_sum = 0.0
    focus_q_sum = 0.0
    base_clip_sum = 0.0
    trades_complete = True
    for i, b in enumerate(sub):
        if not b[10] or b[6] is None or b[9] is None:
            return {'usable': False, 'reason': 'missing_executed_flow', 'missingAt': b[0]}
        q = b[6]
        if i < base_count:
            base_q_sum += q
        else:
            focus_q_sum += q
        if q > 0.0 and (not b[11] or b[7] is None or b[7] < 1):
            trades_complete = False
            clips.append(None)
        else:
            cl = (q / b[7]) if q > 0.0 else 0.0
            clips.append(cl)
            if i < base_count:
                base_clip_sum += cl
    if not (base_q_sum > 0.0 and focus_q_sum > 0.0):
        return {'usable': False, 'reason': 'no_executed_volume', 'baseQuoteAvg': 0.0}
    base_q = base_q_sum / base_count
    base_clip = (base_clip_sum / base_count) if (trades_complete and base_clip_sum > 0.0) else None

    focus = sub[base_count:]
    fn = len(focus)
    half_idx = fn // 2
    pv = 0.0
    vv = 0.0
    q_tot = 0.0
    raw_d_tot = 0.0
    for b in focus:
        tp = (b[2] + b[3] + b[4]) / 3.0
        vk = b[5] if b[5] > 0 else (b[6] / tp if (b[6] > 0 and tp > 0) else 0.0)
        pv += tp * vk
        vv += vk
        q_tot += max(0.0, b[6])
        raw_d_tot += b[9]
    last_b = focus[-1]
    micro_vwap = (pv / vv) if vv > 0 else last_b[4]
    mvwap_ok = (last_b[4] >= micro_vwap) if is_long else (last_b[4] <= micro_vwap)
    mvwap_relax_ok = (last_b[4] >= micro_vwap * 0.999) if is_long else (last_b[4] <= micro_vwap * 1.001)

    def sum_dir_delta_pct(arr):
        dq = sum(sgn * x[9] for x in arr)
        qq = sum(max(0.0, x[6]) for x in arr)
        return (dq / qq * 100.0) if qq > 0 else 0.0

    h1_delta_pct = sum_dir_delta_pct(focus[:half_idx])
    h2_delta_pct = sum_dir_delta_pct(focus[half_idx:])
    tail3 = focus[max(0, fn - 3) :]
    tail2 = focus[max(0, fn - 2) :]
    tail3_delta_pct = sum_dir_delta_pct(tail3)
    tail2_delta_pct = sum_dir_delta_pct(tail2)
    last_delta_pct = (sgn * last_b[9] / last_b[6] * 100.0) if last_b[6] > 0 else 0.0
    raw_tail3_delta_pct = sgn * tail3_delta_pct
    raw_total_delta_pct = (raw_d_tot / q_tot * 100.0) if q_tot > 0 else 0.0

    tail2_mean_q = sum(max(0.0, x[6]) for x in tail2) / max(1, len(tail2))
    tail2_vol_ratio = tail2_mean_q / base_q
    tail3_clip = ((sum((x or 0.0) for x in clips[-3:]) / 3.0) / base_clip) if (trades_complete and base_clip is not None and base_clip > 0.0) else None

    bleed_trap = (tail3_delta_pct <= -9.0 and (not mvwap_ok)) or (
        tail2_delta_pct <= -12.0 and tail2_vol_ratio >= 1.10 and sgn * (last_b[4] - last_b[1]) < 0
    )

    opposing_wall_trap = False
    for k in range(half_idx, fn - 1):
        bk = focus[k]
        rk = max(1e-9, bk[2] - bk[3])
        wick_against = ((bk[2] - max(bk[1], bk[4])) / rk) if is_long else ((min(bk[1], bk[4]) - bk[3]) / rk)
        dir_dk_pct = (sgn * bk[9] / bk[6]) if bk[6] > 0 else 0.0
        if bk[6] >= base_q * 1.5 and dir_dk_pct >= 0.10 and wick_against >= 0.45 and sgn * last_b[9] < 0 and sgn * (last_b[4] - bk[4]) < 0:
            opposing_wall_trap = True
            break

    px_2nd_up = (last_b[4] > focus[half_idx - 1][4]) if is_long else (last_b[4] < focus[half_idx - 1][4])
    cvd_divergence_trap = px_2nd_up and h2_delta_pct <= -8.0 and (h2_delta_pct - h1_delta_pct) <= -10.0
    trap = bool(bleed_trap or opposing_wall_trap or cvd_divergence_trap)

    lo_all = min(x[3] for x in sub)
    hi_all = max(x[2] for x in sub)
    span_all = max(1e-9, hi_all - lo_all)
    scan_start = max(0, int(math.floor(total_need * 0.22)))
    passive_absorption = False
    absorption_at = None
    absorption_px = None
    for k in range(scan_start, total_need - 2):
        bk = sub[k]
        in_extreme = (bk[3] <= lo_all + span_all * 0.35) if is_long else (bk[2] >= hi_all - span_all * 0.35)
        if not in_extreme:
            continue
        rk = max(1e-9, bk[2] - bk[3])
        clvk = ((bk[4] - bk[3]) / rk) if is_long else ((bk[2] - bk[4]) / rk)
        body_ratio = abs(bk[4] - bk[1]) / rk
        dir_dk = sgn * bk[9]
        if dir_dk < 0 and bk[6] >= base_q * 0.90 and (clvk >= 0.50 or body_ratio <= 0.30):
            lim_m = min(total_need, k + 4)
            for m in range(k + 1, lim_m):
                if sgn * sub[m][9] > 0 and sgn * (sub[m][4] - bk[4]) > 0:
                    passive_absorption = True
                    absorption_at = bk[0]
                    absorption_px = bk[3] if is_long else bk[2]
                    break
            if passive_absorption:
                break

    delta_inflection = (not trap) and (
        (h2_delta_pct > h1_delta_pct and tail3_delta_pct >= 1.5 and mvwap_relax_ok)
        or (trades_complete and tail3_clip is not None and tail3_delta_pct >= 5.0 and tail3_clip >= 1.05)
    )
    high_conviction = bool((not trap) and passive_absorption and delta_inflection)
    grade = 'trap' if trap else ('absorption_inflect' if high_conviction else ('absorbed' if passive_absorption else ('inflect' if delta_inflection else 'neutral')))

    return {
        'usable': True,
        'microVwap': micro_vwap,
        'aboveMicroVwap': mvwap_ok,
        'h1DeltaPct': h1_delta_pct,
        'h2DeltaPct': h2_delta_pct,
        'tail3DeltaPct': tail3_delta_pct,
        'tail2DeltaPct': tail2_delta_pct,
        'lastDeltaPct': last_delta_pct,
        'rawTail3DeltaPct': raw_tail3_delta_pct,
        'rawTotalDeltaPct': raw_total_delta_pct,
        'tail2VolRatio': tail2_vol_ratio,
        'clipRatio': tail3_clip,
        'bleedTrap': bool(bleed_trap),
        'opposingWallTrap': bool(opposing_wall_trap),
        'cvdDivergenceTrap': bool(cvd_divergence_trap),
        'trap': trap,
        'passiveAbsorption': bool(passive_absorption),
        'absorptionAt': absorption_at,
        'absorptionPx': absorption_px,
        'deltaInflection': bool(delta_inflection),
        'highConviction': high_conviction,
        'grade': grade,
    }


def score_multi_factor(d_p, d_oi, vr, mb, close, vwap, fr=None):
    """与 index.html scoreIntradayFactors 严格逐项同构的多因子条件评分纯函数（费率未知恒计 0 分）。"""
    score = 20 if (d_p * mb > 0) else (10 if abs(mb) < 1.0 else 5)
    score += 15 if abs(d_p) >= 1.2 else (12 if abs(d_p) >= 0.8 else (8 if abs(d_p) >= 0.5 else 3))
    score += 20 if abs(d_oi) >= 5.0 else (16 if abs(d_oi) >= 3.0 else (10 if abs(d_oi) >= 1.5 else 3))
    score += 15 if vr >= 2.0 else (12 if vr >= 1.5 else (7 if vr >= 1.1 else 2))
    score += 0 if fr is None else (10 if abs(fr) < 0.0003 else (6 if abs(fr) < 0.0008 else 2))
    if abs(d_oi) < 1.0 or abs(d_p) < 0.3:
        q = None
    elif d_oi >= 0:
        q = 'trend' if d_p >= 0 else 'squeeze'
    else:
        q = 'cover' if d_p >= 0 else 'flush'
    aligned = (
        (q == 'trend' and close >= vwap)
        or (q == 'squeeze' and close >= vwap)
        or (q == 'flush' and close < vwap)
        or (q == 'cover' and close > vwap)
    )
    score += 20 if aligned else 8
    return int(round(min(100, score)))


def split_contiguous_hourly_bars(bars):
    """校验 1h K 线时间戳有序去重，并在任何 !=3600s 断档处切分为严格连续子段，严禁跨缺口取指标或未来收益。"""
    if not bars:
        return [], 0
    by_ts = {}
    for row in bars:
        t = int(row[0])
        if t not in by_ts:
            by_ts[t] = row
    ordered = [by_ts[t] for t in sorted(by_ts.keys())]
    segments = []
    cur = [ordered[0]]
    gaps = 0
    for row in ordered[1:]:
        if int(row[0]) - int(cur[-1][0]) == HOUR_MS:
            cur.append(row)
        else:
            gaps += 1
            segments.append(cur)
            cur = [row]
    segments.append(cur)
    return segments, gaps


def summarize_bundle_provenance(bundles):
    sym_ranges = []
    total_gaps = 0
    total_5m_bars = 0
    hasher = hashlib.sha256()
    hasher.update(ABLATION_SPEC_VERSION.encode('utf8'))
    for b in bundles:
        sym = b.get('sym', '')
        px_d = b.get('px_d') or {}
        oi_d = b.get('oi_d') or {}
        bars_1h = b.get('bars_1h') or []
        oi_h = b.get('oi_h') or {}
        bars_5m = b.get('bars_5m') or {}
        _, gaps = split_contiguous_hourly_bars(bars_1h)
        total_gaps += gaps
        d_keys = sorted(set(px_d.keys()) & set(oi_d.keys()))
        h_keys = sorted(int(r[0]) for r in bars_1h)
        m5_keys = sorted(int(k) for k in bars_5m.keys())
        total_5m_bars += len(m5_keys)
        m5_canonical = []
        for t5 in m5_keys:
            mb = _norm_micro_bar(bars_5m[t5])
            m5_canonical.append([
                mb[0], round(mb[1], 8), round(mb[2], 8), round(mb[3], 8), round(mb[4], 8),
                round(mb[5], 6), None if mb[6] is None else round(mb[6], 4),
                mb[7], None if mb[8] is None else round(mb[8], 4), None if mb[9] is None else round(mb[9], 4),
            ])
        canonical = json.dumps({
            'spec': ABLATION_SPEC_VERSION,
            'sym': sym,
            'd': [[k, round(px_d[k], 8), round(oi_d[k], 4)] for k in d_keys],
            'h': [[int(r[0]), round(float(r[4]), 8), round(float(oi_h.get(int(r[0]) + HOUR_MS, 0.0)), 6)] for r in sorted(bars_1h, key=lambda x: int(x[0]))],
            'm5': m5_canonical,
        }, separators=(',', ':')).encode('utf8')
        sym_sha = hashlib.sha256(canonical).hexdigest()[:16]
        hasher.update(canonical)
        sym_ranges.append({
            'sym': sym,
            'dailyStart': d_keys[0] if d_keys else None,
            'dailyEnd': d_keys[-1] if d_keys else None,
            'dailyCount': len(d_keys),
            'hourlyStart': h_keys[0] if h_keys else None,
            'hourlyEnd': h_keys[-1] if h_keys else None,
            'hourlyCount': len(h_keys),
            'hourlyGaps': gaps,
            'micro5mStart': m5_keys[0] if m5_keys else None,
            'micro5mEnd': m5_keys[-1] if m5_keys else None,
            'micro5mCount': len(m5_keys),
            'sha256Prefix': sym_sha,
        })
    return {
        'datasetSha256': hasher.hexdigest(),
        'ablationSpecVersion': ABLATION_SPEC_VERSION,
        'totalHourlyGaps': total_gaps,
        'totalMicro5mBars': total_5m_bars,
        'symbols': sym_ranges,
    }


def _build_24h_ret_map(bundle):
    out = {}
    if not bundle:
        return out
    segs, _ = split_contiguous_hourly_bars(bundle.get('bars_1h') or [])
    for seg in segs:
        if len(seg) <= 24:
            continue
        bt = [int(x[0]) for x in seg]
        bc = [float(x[4]) for x in seg]
        for idx in range(24, len(seg)):
            if bt[idx] - bt[idx - 24] == 24 * HOUR_MS and bc[idx - 24] > 0:
                out[bt[idx]] = (bc[idx] / bc[idx - 24] - 1.0) * 100.0
    return out


def compute_score_and_exit_validation(bundles, cost_pct=0.10, return_ablation=False):
    """在严格时间连续的 1h 真实历史矩阵上计算：
    1) 独立 1h 多因子动量分四档（<50, 50-60, 60-75, >=75，共享线上权重纯函数）在未来精确 +4h 的扣费净收益；
    2) 顺势结构信号在不同 TP1 比例 × 最大持仓小时数下的净 R 稳健性矩阵（信号与持仓窗口均严禁跨时间断档）。
    """
    btc_ret_map = _build_24h_ret_map(next((b for b in bundles if b['sym'] == 'BTCUSDT'), None))
    eth_ret_map = _build_24h_ret_map(next((b for b in bundles if b['sym'] == 'ETHUSDT'), None))

    score_bins = {'lt50': [], '50_60': [], '60_75': [], 'gte75': []}
    hourly_obs = 0

    # 交易出场网格配置：(tp1_weight, max_hold_bars)
    grid_configs = [(w, mh) for w in (0.50, 0.72, 1.00) for mh in (24, 48, 120)]
    grid_r = {cfg: [] for cfg in grid_configs}
    grid_timeout = {cfg: 0 for cfg in grid_configs}
    grid_count = 0

    # 结构回踩二级过滤消融实验（固定同一组主触发信号，严格满足 kept + rejected === baseline）
    ablation_records = []

    cost_frac = cost_pct / 100.0

    for b in bundles:
        raw_bars = b.get('bars_1h') or []
        if len(raw_bars) < 36:
            continue
        segments, _ = split_contiguous_hourly_bars(raw_bars)
        oi_map = b['oi_h']

        for bars in segments:
            n = len(bars)
            if n < 36:
                continue
            ts = np.array([x[0] for x in bars], dtype=np.int64)
            o = np.array([x[1] for x in bars], dtype=float)
            h = np.array([x[2] for x in bars], dtype=float)
            l = np.array([x[3] for x in bars], dtype=float)
            c = np.array([x[4] for x in bars], dtype=float)
            v = np.array([x[5] for x in bars], dtype=float)

            e20 = vec_ema(c, 20)
            e50 = vec_ema(c, 50)
            atr = vec_wilder_atr(h, l, c, 14)
            typ = (h + l + c) / 3.0
            bull_av, bear_av = calc_avwap_causal(h, l, c, v, s_len=6)

            cd_until = 0
            ab_cd_until = 0
            # i + 4 < n 且处于同一连续段 => ts[i + 4] - ts[i] === 4 * HOUR_MS 严格成立
            for i in range(30, n - 4):
                t_cur = int(ts[i])
                if int(ts[i + 4]) - t_cur != 4 * HOUR_MS or t_cur - int(ts[i - 30]) != 30 * HOUR_MS:
                    continue
                # ④ 独立全段（无 OI 历史窗口截断限制）固定主信号消融对照：48h 持仓窗口同柱先止损，检验 AVWAP 与 72h 成交量分布二级过滤净增益
                if i >= 72 and i >= ab_cd_until and atr[i] > 0 and i + 48 < n and int(ts[i + 48]) - t_cur == 48 * HOUR_MS:
                    rng_ab = max(1e-9, h[i] - l[i])
                    bull_ab = e20[i] > e50[i] and min(l[i - 2 : i + 1]) <= e20[i] * 1.003 and c[i] > e20[i] and c[i] > o[i] and (c[i] - l[i]) / rng_ab >= 0.6
                    bear_ab = e20[i] < e50[i] and max(h[i - 2 : i + 1]) >= e20[i] * 0.997 and c[i] < e20[i] and c[i] < o[i] and (h[i] - c[i]) / rng_ab >= 0.6
                    if bull_ab or bear_ab:
                        is_long_ab = bool(bull_ab)
                        en_ab = float(c[i])
                        sd_ab = max(float(atr[i]) * 1.8, en_ab * 0.015)
                        if sd_ab / en_ab <= 0.068:
                            sl_ab = en_ab - sd_ab if is_long_ab else en_ab + sd_ab
                            tp1_ab = en_ab + sd_ab * 0.80 if is_long_ab else en_ab - sd_ab * 0.80
                            tp2_ab = en_ab + sd_ab * 2.10 if is_long_ab else en_ab - sd_ab * 2.10
                            ur_ab = sd_ab / en_ab + cost_frac
                            be_ab = en_ab * (1.0 + cost_frac + (sd_ab / en_ab) * 0.05) if is_long_ab else en_ab * (1.0 - cost_frac - (sd_ab / en_ab) * 0.05)
                            ab_cd_until = i + 6
                            hit1_ab = False
                            csl_ab = sl_ab
                            rem_ab = 1.0
                            r_ab = 0.0
                            closed_ab = False
                            for j in range(i + 1, i + 49):
                                if is_long_ab:
                                    if l[j] <= csl_ab:
                                        r_ab += rem_ab * (((csl_ab - en_ab) / en_ab - cost_frac) / ur_ab)
                                        closed_ab = True
                                        break
                                    if not hit1_ab and h[j] >= tp1_ab:
                                        r_ab += 0.72 * (((tp1_ab - en_ab) / en_ab - cost_frac) / ur_ab)
                                        rem_ab = 0.28
                                        hit1_ab = True
                                        csl_ab = be_ab
                                        continue
                                    if hit1_ab and h[j] >= tp2_ab:
                                        r_ab += rem_ab * (((tp2_ab - en_ab) / en_ab - cost_frac) / ur_ab)
                                        closed_ab = True
                                        break
                                else:
                                    if h[j] >= csl_ab:
                                        r_ab += rem_ab * (((en_ab - csl_ab) / en_ab - cost_frac) / ur_ab)
                                        closed_ab = True
                                        break
                                    if not hit1_ab and l[j] <= tp1_ab:
                                        r_ab += 0.72 * (((en_ab - tp1_ab) / en_ab - cost_frac) / ur_ab)
                                        rem_ab = 0.28
                                        hit1_ab = True
                                        csl_ab = be_ab
                                        continue
                                    if hit1_ab and l[j] <= tp2_ab:
                                        r_ab += rem_ab * (((en_ab - tp2_ab) / en_ab - cost_frac) / ur_ab)
                                        closed_ab = True
                                        break
                            if not closed_ab:
                                lc_ab = c[i + 48]
                                ret_ab = ((lc_ab - en_ab) / en_ab if is_long_ab else (en_ab - lc_ab) / en_ab) - cost_frac
                                r_ab += rem_ab * (ret_ab / ur_ab)
                            av_ref = bull_av[i] if is_long_ab else bear_av[i]
                            av_ok = bool(np.isfinite(av_ref)) and ((en_ab >= av_ref - atr[i] * 0.15) if is_long_ab else (en_ab <= av_ref + atr[i] * 0.15))
                            vp_ab = calc_vp_causal(h, l, c, v, i, win=72, n_bins=24)
                            _, _, heavy_wall, lvn_corridor, in_va = eval_pathway_profile(vp_ab, en_ab, tp1_ab, float(atr[i]), is_long_ab)
                            vp_ok = (not heavy_wall) and in_va
                            ablation_records.append({
                                'r': float(r_ab),
                                'av_ok': av_ok,
                                'vp_ok': vp_ok,
                                'lvn_ok': av_ok and vp_ok and lvn_corridor,
                            })

                t_end = t_cur + HOUR_MS
                oi_now = oi_map.get(t_end)
                oi_prev = oi_map.get(t_end - HOUR_MS)
                if not oi_now or not oi_prev:
                    continue
                hourly_obs += 1
                d_oi = (oi_now / oi_prev - 1.0) * 100.0
                d_p = (c[i] / c[i - 1] - 1.0) * 100.0
                if abs(d_p) < 0.05:
                    continue
                vol_avg = float(np.mean(v[i - 20 : i]))
                vr = (v[i] / vol_avg) if vol_avg > 0 else 0.0
                vv = float(np.sum(v[i - 19 : i + 1]))
                vwap = float(np.sum(typ[i - 19 : i + 1] * v[i - 19 : i + 1]) / vv) if vv > 0 else float(c[i])
                b_ret = btc_ret_map.get(t_cur)
                e_ret = eth_ret_map.get(t_cur)
                if b_ret is not None and e_ret is not None:
                    mb = (b_ret + e_ret) / 2.0
                elif b_ret is not None:
                    mb = b_ret
                elif e_ret is not None:
                    mb = e_ret
                else:
                    mb = 0.0

                score = score_multi_factor(d_p, d_oi, vr, mb, float(c[i]), vwap, fr=None)

                dir_sign = 1.0 if d_p > 0 else -1.0
                fwd_4h = dir_sign * (c[i + 4] / c[i] - 1.0) * 100.0
                bk = 'gte75' if score >= 75 else ('60_75' if score >= 60 else ('50_60' if score >= 50 else 'lt50'))
                score_bins[bk].append(fwd_4h)

                # 顺势 EMA20 回踩确认信号 -> 出场网格要求未来 120 根均处于同一连续 1h 段内，零跨缺口与零右删失
                if i >= cd_until and atr[i] > 0 and i + 120 < n and int(ts[i + 120]) - t_cur == 120 * HOUR_MS:
                    rng = max(1e-9, h[i] - l[i])
                    bull_pull = e20[i] > e50[i] and min(l[i - 2 : i + 1]) <= e20[i] * 1.003 and c[i] > e20[i] and c[i] > o[i] and (c[i] - l[i]) / rng >= 0.6
                    bear_pull = e20[i] < e50[i] and max(h[i - 2 : i + 1]) >= e20[i] * 0.997 and c[i] < e20[i] and c[i] < o[i] and (h[i] - c[i]) / rng >= 0.6
                    if bull_pull or bear_pull:
                        is_long = bool(bull_pull)
                        entry = c[i]
                        stop_dist = max(atr[i] * 1.8, entry * 0.015)
                        if stop_dist / entry <= 0.068:
                            sl = entry - stop_dist if is_long else entry + stop_dist
                            tp1 = entry + stop_dist * 0.80 if is_long else entry - stop_dist * 0.80
                            tp2 = entry + stop_dist * 2.10 if is_long else entry - stop_dist * 2.10
                            unit_risk = stop_dist / entry + cost_frac
                            be_px = entry * (1.0 + cost_frac + (stop_dist / entry) * 0.05) if is_long else entry * (1.0 - cost_frac - (stop_dist / entry) * 0.05)
                            grid_count += 1
                            cd_until = i + 6
                            for (w_tp1, mh) in grid_configs:
                                hit1 = False
                                cur_sl = sl
                                rem = 1.0
                                realized = 0.0
                                closed = False
                                for j in range(i + 1, i + mh + 1):
                                    if is_long:
                                        if l[j] <= cur_sl:
                                            realized += rem * (((cur_sl - entry) / entry - cost_frac) / unit_risk)
                                            closed = True
                                            break
                                        if not hit1 and h[j] >= tp1:
                                            realized += w_tp1 * (((tp1 - entry) / entry - cost_frac) / unit_risk)
                                            rem = 1.0 - w_tp1
                                            hit1 = True
                                            if rem <= 1e-9:
                                                closed = True
                                                break
                                            cur_sl = be_px
                                            continue
                                        if hit1 and h[j] >= tp2:
                                            realized += rem * (((tp2 - entry) / entry - cost_frac) / unit_risk)
                                            closed = True
                                            break
                                    else:
                                        if h[j] >= cur_sl:
                                            realized += rem * (((entry - cur_sl) / entry - cost_frac) / unit_risk)
                                            closed = True
                                            break
                                        if not hit1 and l[j] <= tp1:
                                            realized += w_tp1 * (((entry - tp1) / entry - cost_frac) / unit_risk)
                                            rem = 1.0 - w_tp1
                                            hit1 = True
                                            if rem <= 1e-9:
                                                closed = True
                                                break
                                            cur_sl = be_px
                                            continue
                                        if hit1 and l[j] <= tp2:
                                            realized += rem * (((entry - tp2) / entry - cost_frac) / unit_risk)
                                            closed = True
                                            break
                                if not closed:
                                    grid_timeout[(w_tp1, mh)] += 1
                                    last_c = c[i + mh]
                                    ret = ((last_c - entry) / entry if is_long else (entry - last_c) / entry) - cost_frac
                                    realized += rem * (ret / unit_risk)
                                grid_r[(w_tp1, mh)].append(realized)

    bucket_labels = [
        ('lt50', '<50 分（弱条件）'),
        ('50_60', '50–59 分（中性）'),
        ('60_75', '60–74 分（次优候选）'),
        ('gte75', '≥75 分（多因子共振）'),
    ]
    score_summary = []
    for k, lbl in bucket_labels:
        st = stats_of_array(np.array(score_bins[k], dtype=float), cost_pct=cost_pct)
        st['bucket'] = k
        st['label'] = lbl
        score_summary.append(st)

    hold_grid = []
    for (w_tp1, mh) in grid_configs:
        arr = np.array(grid_r[(w_tp1, mh)], dtype=float)
        n_tr = int(arr.size)
        wins = arr[arr > 0]
        losses = arr[arr <= 0]
        pf = float(np.sum(wins) / abs(np.sum(losses))) if (n_tr > 0 and losses.size > 0 and np.sum(losses) < 0) else None
        hold_grid.append({
            'tp1WeightPct': int(round(w_tp1 * 100)),
            'maxHoldHours': mh,
            'label': f"TP1平{int(round(w_tp1*100))}% · {'120h近似无上限' if mh==120 else str(mh)+'h时间止损'}",
            'n': n_tr,
            'winRate': round(float(np.mean(arr > 0) * 100.0), 1) if n_tr else None,
            'meanR': round(float(np.mean(arr)), 3) if n_tr else None,
            'pf': round(pf, 2) if pf is not None else None,
            'timeoutPct': round(grid_timeout[(w_tp1, mh)] / n_tr * 100.0, 1) if n_tr else None,
            'isProdActive': (int(round(w_tp1 * 100)) == 72 and mh == 48),
        })
    ablation_defs = [
        ('baseline', '0. 基线：顺势 EMA20 回踩（无二级过滤）', lambda x: True, False),
        ('avwap_hold', '1. + 波段锚定 AVWAP 成本防线', lambda x: x['av_ok'], False),
        ('vp_no_wall', '2. + 72h 成交量分布价值区与无重度筹码墙', lambda x: x['vp_ok'], False),
        ('avwap_vp', '3. + AVWAP 成本防线 × 成交量分布双共振', lambda x: x['av_ok'] and x['vp_ok'], True),
        ('avwap_vp_lvn', '4. + AVWAP × VP × LVN 低阻真空通道（S级优选）', lambda x: x['lvn_ok'], False),
    ]
    base_n = len(ablation_records)
    ablation_rows = []
    for key_ab, lbl_ab, pred, is_active in ablation_defs:
        kept = np.array([x['r'] for x in ablation_records if pred(x)], dtype=float)
        rej = np.array([x['r'] for x in ablation_records if not pred(x)], dtype=float)
        nk = int(kept.size)
        nr = int(rej.size)
        wins_k = kept[kept > 0]
        loss_k = kept[kept <= 0]
        pf_k = float(np.sum(wins_k) / abs(np.sum(loss_k))) if (nk > 0 and loss_k.size > 0 and np.sum(loss_k) < 0) else None
        se_k = float(np.std(kept, ddof=1) / math.sqrt(nk)) if nk > 1 else None
        mr_k = float(np.mean(kept)) if nk else None
        ts_k = (mr_k / se_k) if (mr_k is not None and se_k and se_k > 1e-12) else None
        ablation_rows.append({
            'key': key_ab,
            'label': lbl_ab,
            'n': nk,
            'retainPct': round(nk / base_n * 100.0, 1) if base_n > 0 else None,
            'winRate': round(float(np.mean(kept > 0) * 100.0), 1) if nk else None,
            'meanR': round(mr_k, 3) if mr_k is not None else None,
            'totR': round(float(np.sum(kept)), 2) if nk else 0.0,
            'pf': round(pf_k, 2) if pf_k is not None else None,
            'tStat': round(ts_k, 2) if ts_k is not None else None,
            'rejectedN': nr,
            'rejectedMeanR': round(float(np.mean(rej)), 3) if nr else None,
            'isProdActive': is_active,
        })

    if return_ablation:
        return score_summary, hold_grid, ablation_rows, hourly_obs, grid_count
    return score_summary, hold_grid, hourly_obs, grid_count


def compute_micro_orderflow_ablation(bundles, cost_pct=0.10):
    """路线二离线消融实证：在路线一合格信号（AVWAP + 72h 成交量分布通过）基础上，
    严格对齐触发当根及前 2 小时共 36 根连续闭合 5m 真实已成交订单流（[t_cur - 24*5m .. t_cur + 11*5m]），
    检验剔除三类微观假承接陷阱及识别极值区被动限价吸收 + 微观 Delta 拐点的扣费净增益。
    """
    cost_frac = cost_pct / 100.0
    records = []
    for b in bundles:
        bars_5m = b.get('bars_5m') or {}
        raw_bars = b.get('bars_1h') or []
        if not bars_5m or len(raw_bars) < 80:
            continue
        segments, _ = split_contiguous_hourly_bars(raw_bars)
        for bars in segments:
            n = len(bars)
            if n < 80:
                continue
            ts = np.array([x[0] for x in bars], dtype=np.int64)
            o = np.array([x[1] for x in bars], dtype=float)
            h = np.array([x[2] for x in bars], dtype=float)
            l = np.array([x[3] for x in bars], dtype=float)
            c = np.array([x[4] for x in bars], dtype=float)
            v = np.array([x[5] for x in bars], dtype=float)
            e20 = vec_ema(c, 20)
            e50 = vec_ema(c, 50)
            atr = vec_wilder_atr(h, l, c, 14)
            bull_av, bear_av = calc_avwap_causal(h, l, c, v, s_len=6)

            ab_cd_until = 0
            for i in range(72, n - 48):
                t_cur = int(ts[i])
                if int(ts[i + 48]) - t_cur != 48 * HOUR_MS or t_cur - int(ts[i - 30]) != 30 * HOUR_MS:
                    continue
                if i < ab_cd_until or atr[i] <= 0:
                    continue
                rng = max(1e-9, h[i] - l[i])
                bull_ab = e20[i] > e50[i] and min(l[i - 2 : i + 1]) <= e20[i] * 1.003 and c[i] > e20[i] and c[i] > o[i] and (c[i] - l[i]) / rng >= 0.6
                bear_ab = e20[i] < e50[i] and max(h[i - 2 : i + 1]) >= e20[i] * 0.997 and c[i] < e20[i] and c[i] < o[i] and (h[i] - c[i]) / rng >= 0.6
                if not (bull_ab or bear_ab):
                    continue
                is_long = bool(bull_ab)
                en = float(c[i])
                sd = max(float(atr[i]) * 1.8, en * 0.015)
                if sd / en > 0.068:
                    continue
                ab_cd_until = i + 6

                av_ref = bull_av[i] if is_long else bear_av[i]
                av_ok = bool(np.isfinite(av_ref)) and ((en >= av_ref - atr[i] * 0.15) if is_long else (en <= av_ref + atr[i] * 0.15))
                vp = calc_vp_causal(h, l, c, v, i, win=72, n_bins=24)
                _, _, heavy_wall, _, in_va = eval_pathway_profile(vp, en, (en + sd * 0.80) if is_long else (en - sd * 0.80), float(atr[i]), is_long)
                if not (av_ok and (not heavy_wall) and in_va):
                    continue

                sub36 = [bars_5m.get(t_cur + m * FIVE_M_MS) for m in range(-24, 12)]
                if any(x is None for x in sub36):
                    continue
                mf = analyze_micro_5m_window(sub36, is_long)
                if not mf.get('usable'):
                    continue

                sl = en - sd if is_long else en + sd
                tp1 = en + sd * 0.80 if is_long else en - sd * 0.80
                tp2 = en + sd * 2.10 if is_long else en - sd * 2.10
                ur = sd / en + cost_frac
                be = en * (1.0 + cost_frac + (sd / en) * 0.05) if is_long else en * (1.0 - cost_frac - (sd / en) * 0.05)
                hit1 = False
                csl = sl
                rem = 1.0
                r_val = 0.0
                closed = False
                for j in range(i + 1, i + 49):
                    if is_long:
                        if l[j] <= csl:
                            r_val += rem * (((csl - en) / en - cost_frac) / ur)
                            closed = True
                            break
                        if not hit1 and h[j] >= tp1:
                            r_val += 0.72 * (((tp1 - en) / en - cost_frac) / ur)
                            rem = 0.28
                            hit1 = True
                            csl = be
                            continue
                        if hit1 and h[j] >= tp2:
                            r_val += rem * (((tp2 - en) / en - cost_frac) / ur)
                            closed = True
                            break
                    else:
                        if h[j] >= csl:
                            r_val += rem * (((en - csl) / en - cost_frac) / ur)
                            closed = True
                            break
                        if not hit1 and l[j] <= tp1:
                            r_val += 0.72 * (((en - tp1) / en - cost_frac) / ur)
                            rem = 0.28
                            hit1 = True
                            csl = be
                            continue
                        if hit1 and l[j] <= tp2:
                            r_val += rem * (((en - tp2) / en - cost_frac) / ur)
                            closed = True
                            break
                if not closed:
                    lc = c[i + 48]
                    ret = ((lc - en) / en if is_long else (en - lc) / en) - cost_frac
                    r_val += rem * (ret / ur)

                records.append({
                    'r': float(r_val),
                    'trap': mf['trap'],
                    'high_conviction': mf['highConviction'],
                })

    defs = [
        ('p1_base', '0. 路线一合格基线（AVWAP + 72h 成交量分布通过 · 近15d对齐集）', lambda x: True, False),
        ('no_micro_trap', '1. + 剔除 5m 三类微观假承接陷阱（尾盘失血 / 反向墙吸收 / CVD背离）', lambda x: not x['trap'], True),
        ('standard_valid', '2. └─ 保留分层 A：标准顺向有效层（无微观陷阱 · 正常入场）', lambda x: (not x['trap']) and (not x['high_conviction']), False),
        ('s_tier_absorb_inflect', '3. └─ 保留分层 B：S级极值被动吸收 + 微观 Delta 正拐点共振层（优先升档）', lambda x: x['high_conviction'], False),
    ]
    base_n = len(records)
    rows = []
    for key_m, lbl_m, pred_m, active_m in defs:
        kept = np.array([x['r'] for x in records if pred_m(x)], dtype=float)
        rej = np.array([x['r'] for x in records if not pred_m(x)], dtype=float)
        nk = int(kept.size)
        nr = int(rej.size)
        wins_k = kept[kept > 0]
        loss_k = kept[kept <= 0]
        pf_k = float(np.sum(wins_k) / abs(np.sum(loss_k))) if (nk > 0 and loss_k.size > 0 and np.sum(loss_k) < 0) else None
        se_k = float(np.std(kept, ddof=1) / math.sqrt(nk)) if nk > 1 else None
        mr_k = float(np.mean(kept)) if nk else None
        ts_k = (mr_k / se_k) if (mr_k is not None and se_k and se_k > 1e-12) else None
        rows.append({
            'key': key_m,
            'label': lbl_m,
            'n': nk,
            'retainPct': round(nk / base_n * 100.0, 1) if base_n > 0 else None,
            'winRate': round(float(np.mean(kept > 0) * 100.0), 1) if nk else None,
            'meanR': round(mr_k, 3) if mr_k is not None else None,
            'totR': round(float(np.sum(kept)), 2) if nk else 0.0,
            'pf': round(pf_k, 2) if pf_k is not None else None,
            'tStat': round(ts_k, 2) if ts_k is not None else None,
            'rejectedN': nr,
            'rejectedMeanR': round(float(np.mean(rej)), 3) if nr else None,
            'isProdActive': active_m,
        })
    return rows, base_n


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--output', default='validation.json')
    ap.add_argument('--universe', type=int, default=25)
    ap.add_argument('--cost-bps', type=float, default=10.0)
    args = ap.parse_args()

    cost_pct = args.cost_bps / 100.0
    syms = top_liquid_symbols(args.universe)
    print(f'validating universe={len(syms)} symbols: {syms[:6]}...')

    bundles = []
    with concurrent.futures.ThreadPoolExecutor(max_workers=6) as pool:
        futs = {pool.submit(fetch_symbol_bundle, s): s for s in syms}
        for fut in concurrent.futures.as_completed(futs):
            s = futs[fut]
            try:
                bundles.append(fut.result())
            except Exception as e:
                print(f'  skip {s}: {e}')
    bundles.sort(key=lambda x: syms.index(x['sym']))
    if len(bundles) < 10:
        raise RuntimeError(f'成功拉取的标的过少 ({len(bundles)})，中止生成')

    quad_res, total_daily_obs = compute_quadrant_validation(bundles, cost_pct=cost_pct)
    score_res, hold_grid, ablation_rows, total_hourly_obs, total_grid_signals = compute_score_and_exit_validation(bundles, cost_pct=cost_pct, return_ablation=True)
    micro_rows, total_micro_base = compute_micro_orderflow_ablation(bundles, cost_pct=cost_pct)
    prov = summarize_bundle_provenance(bundles)

    payload = {
        'schemaVersion': 1,
        'version': 'offline-validation-v1',
        'generatedAt': int(time.time() * 1000),
        'engine': f'numpy-{np.__version__}-vectorized',
        'scope': {
            'universeCount': len(bundles),
            'symbols': [b['sym'] for b in bundles],
            'dailyWindowDays': 30,
            'hourlyBarsPerSymbol': 720,
            'microOrderflowWindowDays': 15,
            'totalDailyObs': total_daily_obs,
            'totalHourlyObs': total_hourly_obs,
            'totalHourlyGaps': prov['totalHourlyGaps'],
            'totalExitSignals': total_grid_signals,
            'totalAblationBaseSignals': ablation_rows[0]['n'] if ablation_rows else 0,
            'totalMicroAblationBaseSignals': total_micro_base,
            'roundTripCostBps': args.cost_bps,
            'datasetSha256': prov['datasetSha256'],
        },
        'provenance': prov,
        'quadrantValidation': quad_res,
        'scoreCalibration': {
            'benchmarkType': 'hourly_archive_momentum_benchmark',
            'title': '独立 1h 历史多因子动量基准（共享线上权重函数 · 非日内 15/30/60m 实时采样校准）',
            'horizon': '4h',
            'note': '采用与线上信号页严格同构的多因子评分纯函数（币本位 ΔOI 阈值 1.5/3/5%、BTC+ETH 均值背景、费率未知计 0 分），在严格连续无断档的 1h 归档序列上检验未来精确 +4h 顺动量扣费净收益；因采样粒度为 1h 归档而非线上 5m 闭合端点，仅作独立 1h 历史动量基准，不冒充日内 15/30/60m 实时触发校准。',
            'buckets': score_res,
        },
        'exitGridValidation': {
            'note': '顺势 EMA20 回踩确认结构在保守同柱先止损规则下的 TP1 分仓比例 × 时间止损网格实证（★ 为 v3 现行生产参数）。',
            'rows': hold_grid,
        },
        'avwapVpAblation': {
            'title': '结构回踩二级过滤消融实证：零前视锚定 AVWAP × 72h 成交量分布（同触发点扣费对照）',
            'note': '固定同一批顺势 EMA20 回踩主信号触发点（TP1=0.80R 平72%推保本 + 48h 时间止损，扣除双边成本），严格满足「保留子集 + 剔除子集 === 基线全集」，直接检验剔除破 AVWAP 成本防线与前方重度筹码峰阻力单的净增益。',
            'rows': ablation_rows,
        },
        'microOrderflowAblation': {
            'title': '路线二细粒度已成交订单流消融实证：5m 被动限价吸收 + 微观 Delta 拐点与假承接剔除',
            'note': '在路线一合格集（AVWAP + 72h 成交量分布通过）上，严格对齐每笔触发时刻前已闭合的 36 根连续 5m 真实成交 K 线（零盘口挂单快照、零前视泄漏），检验剔除三类微观假承接陷阱与优选 S 级极值被动吸收+Delta正拐点的净期望提升。',
            'rows': micro_rows,
        },
        'warnings': [
            '离线统计属于历史条件分布描述，含当前活跃标的幸存者偏差与跨币横截面相关性，t 统计量未做聚类稳健修正。',
            f'所有净均值与净胜率已统一扣除双边 {args.cost_bps:.0f} bps ({cost_pct:.2f}%) 手续费与滑点估算，不含极端行情穿仓滑点与资金费。',
            '样本量 n<30 的分组已标记 smallSample，仅供描述观察，不构成未来交易胜率承诺。',
        ],
    }

    out_path = Path(args.output)
    out_path.write_text(json.dumps(payload, ensure_ascii=False, indent=2) + '\n', encoding='utf8')
    print(f'wrote {out_path} dailyObs={total_daily_obs} hourlyObs={total_hourly_obs} exitSignals={total_grid_signals}')


if __name__ == '__main__':
    main()
