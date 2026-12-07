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
ABLATION_SPEC_VERSION = 'avwap-vp-intersect-v2+micro-5m-strict-v2+meta-lgb-lr-v2'
META_FEATURE_SPEC = [
    {'key': 'atr_pct', 'label': '1h ATR波动占比%', 'mono': -1},
    {'key': 'atr_rank72', 'label': '72h波动分位秩', 'mono': -1},
    {'key': 'vhf28', 'label': '28h趋势效率VHF', 'mono': 0},
    {'key': 'adx14', 'label': 'Wilder ADX14', 'mono': 0},
    {'key': 'rsi_dir', 'label': '顺向居中RSI14', 'mono': 0},
    {'key': 'ema_spread_atr', 'label': '均线发散度/ATR', 'mono': 0},
    {'key': 'dist_e20_atr', 'label': '距EMA20紧凑度/ATR', 'mono': -1},
    {'key': 'avwap_dist_atr', 'label': '距锚定AVWAP/ATR', 'mono': 0},
    {'key': 'vp_max_dens', 'label': '前方筹码墙峰值密度', 'mono': -1},
    {'key': 'vp_va_pos', 'label': '相对72h POC价值区位置', 'mono': 0},
    {'key': 'ltf_cvd4_dir', 'label': '近4柱顺向主动Delta%', 'mono': 1},
    {'key': 'm5_flow_score', 'label': '5m被动吸收与拐点分', 'mono': 1},
]
UA = {'User-Agent': 'Mozilla/5.0 Chrome/126.0', 'Accept': 'application/json'}
STABLE_SKIP = {'USDCUSDT', 'FDUSDUSDT', 'TUSDUSDT', 'USDEUSDT', 'DAIUSDT', 'BUSDUSDT'}


def http_json(url, timeout=25, retries=5):
    last = None
    for i in range(retries):
        try:
            req = urllib.request.Request(url, headers=UA)
            with urllib.request.urlopen(req, timeout=timeout) as r:
                return json.loads(r.read().decode('utf8'))
        except Exception as e:
            last = e
            time.sleep(1.0 * (i + 1))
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


def fetch_symbol_5m_map(sym, cur_hour0, days=30):
    """拉取单币近 N 天已完整收盘的 5m 细粒度已成交订单流 K 线（含 quoteVolume、trades、takerBuyQuoteVolume 与净主动 Delta）。"""
    if not (days and days > 0):
        return {}
    start_ms = cur_hour0 - days * DAY_MS - 4 * HOUR_MS
    out = {}
    cursor = start_ms
    max_pages = max(4, int(math.ceil((days * 288 + 60) / 1500.0)) + 1)
    for _ in range(max_pages):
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


def fetch_symbol_bundle(sym, daily_limit=30, hourly_limit=720, micro_days=30):
    """拉取单币日线 K 线 + 日级 OI 历史 + 1h K 线（含真实主动买额与笔数）+ 1h OI 历史 + 30天对齐 5m 已成交订单流。"""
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

    # 小时级对齐：仅保留已完整收盘的 1h 柱 (endT < cur_hour0)，同步保留成交额 q、成交笔数 trades 与主动买额 tbq
    bars_1h = [
        (int(k[0]), float(k[1]), float(k[2]), float(k[3]), float(k[4]), float(k[5]), float(k[7]), max(1, int(k[8])), float(k[10]))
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


def vec_wilder_rsi(c, period=14):
    """与前端 SmcCore.rsi 逐点严格同构的 Wilder RSI(14)。"""
    n = c.size
    out = np.full(n, 50.0, dtype=float)
    if n <= period:
        return out
    ag = sum(max(0.0, float(c[i] - c[i - 1])) for i in range(1, period + 1)) / period
    al = sum(max(0.0, -float(c[i] - c[i - 1])) for i in range(1, period + 1)) / period
    out[period] = 100.0 if al == 0.0 else (100.0 - 100.0 / (1.0 + ag / al))
    for i in range(period + 1, n):
        d = float(c[i] - c[i - 1])
        ag = (ag * (period - 1) + max(0.0, d)) / period
        al = (al * (period - 1) + max(0.0, -d)) / period
        out[i] = 100.0 if al == 0.0 else (100.0 - 100.0 / (1.0 + ag / al))
    return out


def vec_wilder_adx(h, l, c, period=14):
    """与前端 SmcCore.adx 逐点严格同构的因果前缀不变 Wilder ADX(14)（i < 2*period - 1 恒为 NaN）。"""
    n = c.size
    out = np.full(n, np.nan, dtype=float)
    if n < period * 2:
        return out
    tr_s = pdm_s = ndm_s = 0.0
    dxs = []
    for i in range(1, n):
        up = float(h[i] - h[i - 1])
        dn = float(l[i - 1] - l[i])
        pdm = up if (up > dn and up > 0.0) else 0.0
        ndm = dn if (dn > up and dn > 0.0) else 0.0
        pc = float(c[i - 1])
        tr = max(float(h[i] - l[i]), abs(float(h[i]) - pc), abs(float(l[i]) - pc))
        if i <= period:
            tr_s += tr
            pdm_s += pdm
            ndm_s += ndm
            if i == period:
                pdi = 100.0 * pdm_s / tr_s if tr_s > 0 else 0.0
                ndi = 100.0 * ndm_s / tr_s if tr_s > 0 else 0.0
                dxs.append((i, 100.0 * abs(pdi - ndi) / (pdi + ndi) if (pdi + ndi) > 0 else 0.0))
        else:
            tr_s = tr_s - tr_s / period + tr
            pdm_s = pdm_s - pdm_s / period + pdm
            ndm_s = ndm_s - ndm_s / period + ndm
            pdi = 100.0 * pdm_s / tr_s if tr_s > 0 else 0.0
            ndi = 100.0 * ndm_s / tr_s if tr_s > 0 else 0.0
            dxs.append((i, 100.0 * abs(pdi - ndi) / (pdi + ndi) if (pdi + ndi) > 0 else 0.0))
    if len(dxs) >= period:
        cur = sum(dxs[k][1] for k in range(period)) / period
        out[dxs[period - 1][0]] = cur
        for k in range(period, len(dxs)):
            cur = (cur * (period - 1) + dxs[k][1]) / period
            out[dxs[k][0]] = cur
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
            'h': [
                [
                    int(r[0]),
                    round(float(r[1]), 8),
                    round(float(r[2]), 8),
                    round(float(r[3]), 8),
                    round(float(r[4]), 8),
                    round(float(r[5]), 6) if len(r) > 5 and r[5] is not None else None,
                    round(float(oi_h.get(int(r[0]) + HOUR_MS, 0.0)), 6),
                    round(float(r[6]), 4) if len(r) > 6 and r[6] is not None else None,
                    int(r[7]) if len(r) > 7 and r[7] is not None else None,
                    round(float(r[8]), 4) if len(r) > 8 and r[8] is not None else None,
                ]
                for r in sorted(bars_1h, key=lambda x: int(x[0]))
            ],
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
        ('p1_base', '0. 路线一合格基线（AVWAP + 72h 成交量分布通过 · 30d全量对齐集）', lambda x: True, False),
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


def extract_meta_features_at(h, l, c, v, q, tbq, e20, e50, atr, rsi, adx, bull_av, bear_av, idx, is_long, entry, tp1, mf5=None):
    """与前端 MetaLabelCore.extractFeatures 逐项严格同构的 12 维零前视无量纲特征提取纯函数。
    缺失的主动成交字段严格保持 np.nan，绝不补 0 伪造卖盘或微观中性。
    """
    if idx < 72 or not (atr[idx] > 0.0 and c[idx] > 0.0):
        return None
    sgn = 1.0 if is_long else -1.0
    atr_i = float(atr[idx])
    atr_pct = atr_i / float(c[idx]) * 100.0
    win_c = c[idx - 71 : idx + 1]
    win_atr_pct = np.where(win_c > 0, atr[idx - 71 : idx + 1] / win_c * 100.0, 0.0)
    atr_rank72 = float(np.sum(win_atr_pct <= atr_pct) / 72.0)

    c_win28 = c[idx - 27 : idx + 1]
    vhf_num = float(np.max(c_win28) - np.min(c_win28))
    vhf_den = float(np.sum(np.abs(np.diff(c[idx - 28 : idx + 1]))))
    vhf28 = (vhf_num / vhf_den) if vhf_den > 0.0 else 0.0

    adx_v = float(adx[idx]) if np.isfinite(adx[idx]) else np.nan
    rsi_dir = sgn * (float(rsi[idx]) - 50.0)
    ema_spread_atr = sgn * float(e20[idx] - e50[idx]) / atr_i
    dist_e20_atr = sgn * (float(entry) - float(e20[idx])) / atr_i

    av_ref = bull_av[idx] if is_long else bear_av[idx]
    avwap_dist_atr = (sgn * (float(entry) - float(av_ref)) / atr_i) if np.isfinite(av_ref) else np.nan

    vp = calc_vp_causal(h, l, c, v, idx, win=72, n_bins=24)
    mx_d, _, _, _, _ = eval_pathway_profile(vp, float(entry), float(tp1), atr_i, is_long)
    va_span = max(atr_i, float(vp['vah'] - vp['val']))
    vp_va_pos = (sgn * (float(entry) - float(vp['poc'])) / va_span) if va_span > 0.0 else 0.0

    cvd4_dir = np.nan
    if q is not None and tbq is not None:
        q4_sub = q[idx - 3 : idx + 1]
        tbq4_sub = tbq[idx - 3 : idx + 1]
        if (
            q4_sub.size == 4
            and np.all(np.isfinite(q4_sub))
            and np.all(np.isfinite(tbq4_sub))
            and np.all(q4_sub >= 0.0)
            and np.all(tbq4_sub >= 0.0)
            and np.all(tbq4_sub <= q4_sub * 1.000001 + 1e-6)
        ):
            q4_tot = float(np.sum(q4_sub))
            if q4_tot > 0.0:
                d4_tot = float(np.sum(2.0 * tbq4_sub - q4_sub))
                cvd4_dir = sgn * d4_tot / q4_tot * 100.0

    m5_flow_score = np.nan
    if isinstance(mf5, dict) and mf5.get('usable') is True and mf5.get('tail3DeltaPct') is not None:
        t3 = max(-25.0, min(25.0, float(mf5['tail3DeltaPct']))) / 25.0
        bonus = -1.2 if mf5.get('trap') else (
            0.8 if mf5.get('highConviction') else (
                0.35 if (mf5.get('passiveAbsorption') or mf5.get('deltaInflection')) else 0.0
            )
        )
        m5_flow_score = t3 + bonus

    return [
        atr_pct, atr_rank72, vhf28, adx_v, rsi_dir, ema_spread_atr,
        dist_e20_atr, avwap_dist_atr, float(mx_d), vp_va_pos, cvd4_dir, m5_flow_score,
    ]


def compute_uniqueness_weights(t_open, t_close, r_arr):
    """López de Prado Ch.4 并发唯一度 × 盈亏幅度加权（严格仅在当前训练折内部统计，零测试折信息泄漏）。"""
    counts = {}
    for o_ms, c_ms in zip(t_open, t_close):
        for h_ts in range(int(o_ms), int(c_ms), HOUR_MS):
            counts[h_ts] = counts.get(h_ts, 0) + 1
    weights = np.ones(len(t_open), dtype=float)
    for idx, (o_ms, c_ms, rv) in enumerate(zip(t_open, t_close, r_arr)):
        hrs = range(int(o_ms), int(c_ms), HOUR_MS)
        u_i = float(np.mean([1.0 / counts[h_ts] for h_ts in hrs])) if len(hrs) > 0 else 1.0
        weights[idx] = u_i * (0.4 + abs(float(rv)))
    mean_w = float(np.mean(weights)) if weights.size else 1.0
    return (weights / mean_w) if mean_w > 0 else weights


def _serialize_lgb_tree_node(nd):
    """导出紧凑且具备精确路径特征归因守恒 (E[root] + sum(E[child]-E[parent]) === leaf_value) 的树节点 JSON。"""
    if 'leaf_value' in nd:
        lv = float(nd['leaf_value'])
        lw = float(nd.get('leaf_weight') or nd.get('leaf_count') or 1.0)
        return {'l': lv, 'w': lw, 'ev': lv}
    lc = _serialize_lgb_tree_node(nd['left_child'])
    rc = _serialize_lgb_tree_node(nd['right_child'])
    w_tot = lc['w'] + rc['w']
    ev = ((lc['w'] * lc['ev'] + rc['w'] * rc['ev']) / w_tot) if w_tot > 0.0 else (0.5 * (lc['ev'] + rc['ev']))
    return {
        'f': int(nd['split_feature']),
        't': float(nd['threshold']),
        'd': bool(nd.get('default_left', True)),
        'm': str(nd.get('missing_type', 'None')),
        'ev': ev,
        'w': w_tot,
        'L': lc,
        'R': rc,
    }


def _strip_node_weights(nd):
    if 'l' in nd:
        return {'l': nd['l'], 'ev': nd['ev']}
    return {
        'f': nd['f'], 't': nd['t'], 'd': nd['d'], 'm': nd['m'], 'ev': nd['ev'],
        'L': _strip_node_weights(nd['L']),
        'R': _strip_node_weights(nd['R']),
    }


def eval_serialized_lgb(model_lgb, x_vec):
    """与前端 MetaLabelCore.evalLgbModel 100% 同构的树模型推理与精确特征贡献分解器。"""
    contribs = [0.0] * len(META_FEATURE_SPEC)
    base_margin = 0.0
    raw_margin = 0.0
    for tree in model_lgb['trees']:
        base_margin += float(tree['ev'])
        nd = tree
        while 'l' not in nd:
            f_idx = nd['f']
            val = x_vec[f_idx]
            is_nan = (val is None) or (isinstance(val, float) and math.isnan(val))
            mt = nd['m']
            dl = nd['d']
            thr = nd['t']
            if is_nan:
                if mt == 'NaN':
                    go_left = dl
                else:
                    go_left = dl if mt == 'Zero' else (0.0 <= thr)
            else:
                v_num = float(val)
                go_left = dl if (mt == 'Zero' and v_num == 0.0) else (v_num <= thr)
            nxt = nd['L'] if go_left else nd['R']
            contribs[f_idx] += float(nxt['ev']) - float(nd['ev'])
            nd = nxt
        raw_margin += float(nd['l'])
    prob = 1.0 / (1.0 + math.exp(-max(-35.0, min(35.0, raw_margin))))
    return prob, raw_margin, base_margin, contribs


def eval_serialized_lr(model_lr, x_vec):
    """与前端 MetaLabelCore.evalLrModel 100% 同构的标准化 L2 逻辑回归推理（缺失值取训练集精确中位数，标准化 z=0）。"""
    contribs = [0.0] * len(META_FEATURE_SPEC)
    logit = float(model_lr['intercept'])
    for j, w_j in enumerate(model_lr['weights']):
        val = x_vec[j]
        if val is None or (isinstance(val, float) and math.isnan(val)):
            imp_v = float(model_lr['medians'][j])
        else:
            imp_v = float(val)
        sd_j = float(model_lr['stds'][j])
        z_j = ((imp_v - float(model_lr['means'][j])) / sd_j) if sd_j > 1e-12 else 0.0
        c_j = float(w_j) * z_j
        contribs[j] = c_j
        logit += c_j
    prob = 1.0 / (1.0 + math.exp(-max(-35.0, min(35.0, logit))))
    return prob, logit, float(model_lr['intercept']), contribs


class _FixedDimMedianImputer:
    """固定维度中位数插补器：即使某特征列在训练折内 100% 为 NaN，也严格保留全部 D 列并以 0.0 兜底，
    杜绝 SimpleImputer 默认丢弃全空列导致后续逻辑回归权重错位或越界。
    """

    def __init__(self):
        self.statistics_ = None

    def fit(self, X_arr):
        arr = np.asarray(X_arr, dtype=float)
        d = arr.shape[1]
        meds = np.zeros(d, dtype=float)
        for j in range(d):
            col = arr[:, j]
            fin = col[np.isfinite(col)]
            meds[j] = float(np.median(fin)) if fin.size > 0 else 0.0
        self.statistics_ = meds
        return self

    def transform(self, X_arr):
        arr = np.asarray(X_arr, dtype=float).copy()
        for j in range(arr.shape[1]):
            mask = ~np.isfinite(arr[:, j])
            if np.any(mask):
                arr[mask, j] = self.statistics_[j]
        return arr

    def fit_transform(self, X_arr):
        return self.fit(X_arr).transform(X_arr)


class _FixedDimStandardScaler:
    """固定维度标准化器：零方差或全常数列 scale_ 置 1.0，严格保留全部 D 列维度。"""

    def __init__(self):
        self.mean_ = None
        self.scale_ = None

    def fit(self, X_arr):
        arr = np.asarray(X_arr, dtype=float)
        self.mean_ = np.mean(arr, axis=0, dtype=float)
        raw_sd = np.std(arr, axis=0, ddof=0, dtype=float)
        self.scale_ = np.where(raw_sd > 1e-12, raw_sd, 1.0)
        return self

    def transform(self, X_arr):
        arr = np.asarray(X_arr, dtype=float)
        return (arr - self.mean_) / self.scale_

    def fit_transform(self, X_arr):
        return self.fit(X_arr).transform(X_arr)


def _js_num_str(x):
    """按 ECMAScript Number::toString 规范序列化有限浮点数，使跨语言 JSON SHA-256 逐字节一致。"""
    xf = float(x)
    if not math.isfinite(xf):
        return 'null'
    if xf == 0.0:
        return '0'
    neg = '-' if xf < 0.0 else ''
    s = repr(abs(xf))
    if 'e' in s or 'E' in s:
        mant, exp_s = s.lower().split('e')
        exp10 = int(exp_s)
    else:
        mant, exp10 = s, 0
    if '.' in mant:
        ip, fp = mant.split('.')
        digits = (ip + fp).lstrip('0')
        p = exp10 - len(fp)
    else:
        digits = mant.lstrip('0')
        p = exp10
    while len(digits) > 1 and digits.endswith('0'):
        digits = digits[:-1]
        p += 1
    L = len(digits)
    n = L + p
    e = n - 1
    if L <= n <= 21:
        body = digits + ('0' * (n - L))
    elif 0 < n <= 21:
        body = digits[:n] + '.' + digits[n:]
    elif -5 <= n <= 0:
        body = '0.' + ('0' * (-n)) + digits
    else:
        m_str = digits[0] if L == 1 else (digits[0] + '.' + digits[1:])
        body = f"{m_str}e{'+' + str(e) if e >= 0 else str(e)}"
    return neg + body


def _js_canonical_json(obj):
    """递归按键名排序并采用与 JS JSON.stringify 完全一致的数值字面量输出紧凑 JSON。"""
    if obj is None:
        return 'null'
    if isinstance(obj, bool):
        return 'true' if obj else 'false'
    if isinstance(obj, int):
        return str(obj)
    if isinstance(obj, float):
        return _js_num_str(obj)
    if isinstance(obj, str):
        return json.dumps(obj, ensure_ascii=False, separators=(',', ':'))
    if isinstance(obj, (list, tuple)):
        return '[' + ','.join(_js_canonical_json(v) for v in obj) + ']'
    if isinstance(obj, dict):
        items = [
            json.dumps(str(k), ensure_ascii=False, separators=(',', ':')) + ':' + _js_canonical_json(obj[k])
            for k in sorted(obj.keys())
        ]
        return '{' + ','.join(items) + '}'
    raise TypeError(f'Unsupported canonical JSON type: {type(obj)!r}')


def _summarize_ablation_subset(pool, key_r, lbl_r, pred_r, active_r=False):
    total_n = len(pool)
    kept = np.array([e['r'] for e in pool if pred_r(e)], dtype=float)
    rej = np.array([e['r'] for e in pool if not pred_r(e)], dtype=float)
    nk = int(kept.size)
    nr = int(rej.size)
    wins_k = kept[kept > 0]
    loss_k = kept[kept <= 0]
    pf_k = float(np.sum(wins_k) / abs(np.sum(loss_k))) if (nk > 0 and loss_k.size > 0 and np.sum(loss_k) < 0) else None
    se_k = float(np.std(kept, ddof=1) / math.sqrt(nk)) if nk > 1 else None
    mr_k = float(np.mean(kept)) if nk else None
    ts_k = (mr_k / se_k) if (mr_k is not None and se_k and se_k > 1e-12) else None
    return {
        'key': key_r,
        'label': lbl_r,
        'n': nk,
        'retainPct': round(nk / total_n * 100.0, 1) if total_n > 0 else 0.0,
        'winRate': round(float(np.mean(kept > 0) * 100.0), 1) if nk else None,
        'meanR': round(mr_k, 3) if mr_k is not None else None,
        'totR': round(float(np.sum(kept)), 2) if nk else 0.0,
        'pf': round(pf_k, 2) if pf_k is not None else None,
        'tStat': round(ts_k, 2) if ts_k is not None else None,
        'rejectedN': nr,
        'rejectedMeanR': round(float(np.mean(rej)), 3) if nr else None,
        'isProdActive': active_r,
    }


def compute_meta_labeling_validation_and_model(bundles, dataset_sha256, cost_pct=0.10):
    """路线三：三重障碍元标签（Triple-Barrier Meta-Labeling）严格零前视 Purged OOF + 历史完结滚动前推实证，
    同步训练并导出浅树单调约束 LightGBM 与 L2 逻辑回归对照模型产物。
    """
    import lightgbm as lgb
    from sklearn.linear_model import LogisticRegression
    from sklearn.metrics import brier_score_loss, log_loss, roc_auc_score

    cost_frac = cost_pct / 100.0
    events = []
    for b in bundles:
        sym = b.get('sym', '')
        bars_5m = b.get('bars_5m') or {}
        raw_bars = b.get('bars_1h') or []
        if len(raw_bars) < 80:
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
            q = np.array([float(x[6]) if len(x) > 6 and x[6] is not None else np.nan for x in bars], dtype=float)
            tbq = np.array([float(x[8]) if len(x) > 8 and x[8] is not None else np.nan for x in bars], dtype=float)

            e20 = vec_ema(c, 20)
            e50 = vec_ema(c, 50)
            atr = vec_wilder_atr(h, l, c, 14)
            rsi = vec_wilder_rsi(c, 14)
            adx = vec_wilder_adx(h, l, c, 14)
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
                exit_j = i + 48
                for j in range(i + 1, i + 49):
                    if is_long:
                        if l[j] <= csl:
                            r_val += rem * (((csl - en) / en - cost_frac) / ur)
                            closed = True
                            exit_j = j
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
                            exit_j = j
                            break
                    else:
                        if h[j] >= csl:
                            r_val += rem * (((en - csl) / en - cost_frac) / ur)
                            closed = True
                            exit_j = j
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
                            exit_j = j
                            break
                if not closed:
                    lc = c[i + 48]
                    ret = ((lc - en) / en if is_long else (en - lc) / en) - cost_frac
                    r_val += rem * (ret / ur)
                    exit_j = i + 48

                av_ref = bull_av[i] if is_long else bear_av[i]
                av_ok = bool(np.isfinite(av_ref)) and ((en >= av_ref - atr[i] * 0.15) if is_long else (en <= av_ref + atr[i] * 0.15))
                vp = calc_vp_causal(h, l, c, v, i, win=72, n_bins=24)
                _, _, heavy_wall, _, in_va = eval_pathway_profile(vp, en, tp1, float(atr[i]), is_long)
                p1_ok = av_ok and (not heavy_wall) and in_va

                sub36 = [bars_5m.get(t_cur + m * FIVE_M_MS) for m in range(-24, 12)] if bars_5m else None
                mf = analyze_micro_5m_window(sub36, is_long) if (sub36 and all(x is not None for x in sub36)) else {'usable': False}
                m5_trap = bool(mf.get('usable') and mf.get('trap'))
                feats = extract_meta_features_at(h, l, c, v, q, tbq, e20, e50, atr, rsi, adx, bull_av, bear_av, i, is_long, en, tp1, mf)
                if feats is None:
                    continue

                events.append({
                    'sym': sym,
                    't_open': t_cur + HOUR_MS,
                    't_close': int(ts[exit_j]) + HOUR_MS,
                    'r': float(r_val),
                    'y': 1 if r_val > 0.0 else 0,
                    'p1_ok': p1_ok,
                    'p2_ok': p1_ok and (not m5_trap),
                    'has_5m': bool(mf.get('usable')),
                    'x': feats,
                })

    events.sort(key=lambda e: (e['t_open'], e['sym']))
    n = len(events)
    if n < 120:
        raise RuntimeError(f'元标签主信号样本不足 ({n} < 120)')

    X = np.array([e['x'] for e in events], dtype=float)
    y = np.array([e['y'] for e in events], dtype=int)
    r = np.array([e['r'] for e in events], dtype=float)
    t_open = np.array([e['t_open'] for e in events], dtype=np.int64)
    t_close = np.array([e['t_close'] for e in events], dtype=np.int64)
    mono = [int(f['mono']) for f in META_FEATURE_SPEC]

    def fit_pair(tr_idx):
        sw = compute_uniqueness_weights(t_open[tr_idx], t_close[tr_idx], r[tr_idx])
        imp = _FixedDimMedianImputer()
        sc = _FixedDimStandardScaler()
        X_tr_imp = imp.fit_transform(X[tr_idx])
        X_tr_sc = sc.fit_transform(X_tr_imp)
        lr = LogisticRegression(C=0.15, max_iter=500, random_state=42)
        lr.fit(X_tr_sc, y[tr_idx], sample_weight=sw)

        clf = lgb.LGBMClassifier(
            n_estimators=45, max_depth=2, num_leaves=4, learning_rate=0.045,
            min_child_samples=max(22, len(tr_idx) // 14),
            monotone_constraints=mono,
            subsample=0.8, subsample_freq=1, colsample_bytree=0.8,
            reg_alpha=1.5, reg_lambda=5.0, random_state=42, deterministic=True, verbose=-1,
        )
        clf.fit(X[tr_idx], y[tr_idx], sample_weight=sw)
        return (imp, sc, lr), clf

    # 1. Purged + Embargoed 5-Fold Temporal OOF (embargo = 6h, 零跨边界三重障碍重叠泄漏)
    embargo_ms = 6 * HOUR_MS
    bounds = np.linspace(0, n, 6, dtype=int)
    oof_lr = np.full(n, np.nan)
    oof_lgb = np.full(n, np.nan)
    purged_per_fold = []
    for k in range(5):
        te = np.arange(bounds[k], bounds[k + 1])
        t_s = int(np.min(t_open[te]))
        t_max_c = int(np.max(t_close[te]))
        tr = np.where((t_close <= t_s) | (t_open >= t_max_c + embargo_ms))[0]
        purged_per_fold.append(int(n - len(te) - len(tr)))
        (imp, sc, lr), clf = fit_pair(tr)
        oof_lr[te] = lr.predict_proba(sc.transform(imp.transform(X[te])))[:, 1]
        oof_lgb[te] = clf.predict_proba(X[te])[:, 1]

    # 2. Strictly Past-Only Expanding Walk-Forward (严格满足 max(train.t_close) <= min(test.t_open))
    wf_lr = np.full(n, np.nan)
    wf_lgb = np.full(n, np.nan)
    wf_prev = np.full(n, np.nan)
    warmup = int(n * 0.35)
    step = max(25, (n - warmup) // 8)
    for s_idx in range(warmup, n, step):
        e_idx = min(n, s_idx + step)
        te = np.arange(s_idx, e_idx)
        t_cut = int(np.min(t_open[te]))
        tr = np.where(t_close <= t_cut)[0]
        if len(tr) < 80 or len(np.unique(y[tr])) < 2:
            continue
        assert int(np.max(t_close[tr])) <= t_cut
        (imp, sc, lr), clf = fit_pair(tr)
        wf_lr[te] = lr.predict_proba(sc.transform(imp.transform(X[te])))[:, 1]
        wf_lgb[te] = clf.predict_proba(X[te])[:, 1]
        wf_prev[te] = float(np.mean(y[tr]))

    for idx_e, ev in enumerate(events):
        ev['oof_lr'] = float(oof_lr[idx_e])
        ev['oof_lgb'] = float(oof_lgb[idx_e])
        ev['wf_lr'] = float(wf_lr[idx_e]) if np.isfinite(wf_lr[idx_e]) else None
        ev['wf_lgb'] = float(wf_lgb[idx_e]) if np.isfinite(wf_lgb[idx_e]) else None

    row_defs = [
        ('primary_base', '0. 主模型基线：顺势 EMA20 回踩（无二级门禁与元标签过滤）', lambda e: True, False),
        ('lr_oof_50', '1. 对照基线：L2 逻辑回归元标签（Purged OOF P_lr ≥ 0.50 · 线性超平面）', lambda e: e['oof_lr'] >= 0.50, False),
        ('lgb_oof_50', '2. 单模型过滤：LightGBM 元标签（Purged OOF P_lgb ≥ 0.50 · 浅树单调约束）', lambda e: e['oof_lgb'] >= 0.50, False),
        ('p12_only', '3. 同事件集路线一/二硬门禁基线（AVWAP+筹码+5m防陷阱 · 无元标签过滤）', lambda e: e['p2_ok'], False),
        ('prod_p12_lgb42', '4. 路线一/二硬门禁 × LightGBM 尾部剔除（Purged OOF P_lgb ≥ 0.42 生产联立）', lambda e: e['p2_ok'] and e['oof_lgb'] >= 0.42, True),
        ('prod_p12_lgb53', '5. └─ 其中：路线一/二通过 × LightGBM 高确信优选层（Purged OOF P_lgb ≥ 0.53）', lambda e: e['p2_ok'] and e['oof_lgb'] >= 0.53, False),
    ]
    ab_rows = [_summarize_ablation_subset(events, key_r, lbl_r, pred_r, active_r) for key_r, lbl_r, pred_r, active_r in row_defs]

    # 路线一/二通过子集上的 LightGBM 边际剔除诊断（同事件集直接对照 p12_only -> prod_p12_lgb42 / lgb53）
    p12_pool = [e for e in events if e['p2_ok']]
    p12_kept42 = np.array([e['r'] for e in p12_pool if e['oof_lgb'] >= 0.42], dtype=float)
    p12_rej42 = np.array([e['r'] for e in p12_pool if e['oof_lgb'] < 0.42], dtype=float)
    p12_kept53 = np.array([e['r'] for e in p12_pool if e['oof_lgb'] >= 0.53], dtype=float)
    p12_rej53 = np.array([e['r'] for e in p12_pool if e['oof_lgb'] < 0.53], dtype=float)
    p12_all_r = np.array([e['r'] for e in p12_pool], dtype=float)
    marginal_on_p12 = {
        'route12BaseN': int(p12_all_r.size),
        'route12WinRate': round(float(np.mean(p12_all_r > 0) * 100.0), 1) if p12_all_r.size else None,
        'route12MeanR': round(float(np.mean(p12_all_r)), 3) if p12_all_r.size else None,
        'route12TotR': round(float(np.sum(p12_all_r)), 2) if p12_all_r.size else 0.0,
        'keptAt42N': int(p12_kept42.size),
        'keptAt42WinRate': round(float(np.mean(p12_kept42 > 0) * 100.0), 1) if p12_kept42.size else None,
        'keptAt42MeanR': round(float(np.mean(p12_kept42)), 3) if p12_kept42.size else None,
        'keptAt42TotR': round(float(np.sum(p12_kept42)), 2) if p12_kept42.size else 0.0,
        'marginalRejectedAt42N': int(p12_rej42.size),
        'marginalRejectedAt42WinRate': round(float(np.mean(p12_rej42 > 0) * 100.0), 1) if p12_rej42.size else None,
        'marginalRejectedAt42MeanR': round(float(np.mean(p12_rej42)), 3) if p12_rej42.size else None,
        'marginalRejectedAt42TotR': round(float(np.sum(p12_rej42)), 2) if p12_rej42.size else 0.0,
        'meanRDeltaVsRoute12': round(float(np.mean(p12_kept42) - np.mean(p12_all_r)), 4) if (p12_kept42.size and p12_all_r.size) else None,
        'keptAt53N': int(p12_kept53.size),
        'keptAt53MeanR': round(float(np.mean(p12_kept53)), 3) if p12_kept53.size else None,
        'marginalRejectedAt53N': int(p12_rej53.size),
        'marginalRejectedAt53MeanR': round(float(np.mean(p12_rej53)), 3) if p12_rej53.size else None,
    }

    wf_valid = np.isfinite(wf_lr) & np.isfinite(wf_lgb)
    wf_pool = [events[idx] for idx in np.where(wf_valid)[0]]
    wf_row_defs = [
        ('wf_primary_base', '0. 纯过去滚动样本外全集（无二级门禁与元标签过滤）', lambda e: True, False),
        ('wf_lr_50', '1. 纯过去滚动样本外：L2 逻辑回归（Past-Only WF P_lr ≥ 0.50）', lambda e: e['wf_lr'] >= 0.50, False),
        ('wf_lgb_50', '2. 纯过去滚动样本外：LightGBM（Past-Only WF P_lgb ≥ 0.50）', lambda e: e['wf_lgb'] >= 0.50, False),
        ('wf_p12_only', '3. 纯过去滚动样本外：同事件集路线一/二硬门禁基线（无元标签过滤）', lambda e: e['p2_ok'], False),
        ('wf_prod_p12_lgb42', '4. 纯过去滚动样本外：路线一/二 × LightGBM 联立（WF P_lgb ≥ 0.42）', lambda e: e['p2_ok'] and e['wf_lgb'] >= 0.42, True),
        ('wf_prod_p12_lgb53', '5. └─ 纯过去滚动样本外：路线一/二 × LightGBM 高确信层（WF P_lgb ≥ 0.53）', lambda e: e['p2_ok'] and e['wf_lgb'] >= 0.53, False),
    ]
    wf_ab_rows = [_summarize_ablation_subset(wf_pool, k_w, l_w, p_w, a_w) for k_w, l_w, p_w, a_w in wf_row_defs] if wf_pool else []

    sw_full_desc = compute_uniqueness_weights(t_open, t_close, r)
    weighted_pos_rate = float(np.sum(sw_full_desc * y) / np.sum(sw_full_desc)) if np.sum(sw_full_desc) > 0 else float(np.mean(y))
    diagnostics = {
        'evalProtocol': 'purged_5fold_embargo6h_plus_strict_past_walkforward',
        'embargoHours': 6,
        'totalPrimarySignals': n,
        'micro5mAlignedSignals': int(sum(1 for e in events if e['has_5m'])),
        'purgedCountPerFold': purged_per_fold,
        'unweightedPositiveRatePct': round(float(np.mean(y) * 100.0), 2),
        'weightedTargetCenterPct': round(weighted_pos_rate * 100.0, 2),
        'probabilityTargetNotice': (
            '训练目标采用并发唯一度 × |R| 幅度样本加权（单笔止损 -1R 权重显著高于 TP1 部分止盈小盈单），'
            '故输出概率 P_lgb/P_lr 度量风险幅度加权下的正期望排序/风控分层信号，校准中心低于未加权原始命中率，不直接等于未校准原始胜率频率。'
        ),
        'oofMetrics': {
            'logisticRegression': {
                'rocAuc': round(float(roc_auc_score(y, oof_lr)), 4),
                'brierScore': round(float(brier_score_loss(y, oof_lr)), 4),
                'logLoss': round(float(log_loss(y, oof_lr)), 4),
            },
            'lightgbm': {
                'rocAuc': round(float(roc_auc_score(y, oof_lgb)), 4),
                'brierScore': round(float(brier_score_loss(y, oof_lgb)), 4),
                'logLoss': round(float(log_loss(y, oof_lgb)), 4),
            },
        },
        'walkForwardMetrics': {
            'oosSignals': int(np.sum(wf_valid)),
            'pastOnlyPrevalenceBrier': round(float(brier_score_loss(y[wf_valid], wf_prev[wf_valid])), 4) if np.sum(wf_valid) > 30 else None,
            'logisticRegression': {
                'rocAuc': round(float(roc_auc_score(y[wf_valid], wf_lr[wf_valid])), 4) if np.sum(wf_valid) > 30 else None,
                'brierScore': round(float(brier_score_loss(y[wf_valid], wf_lr[wf_valid])), 4) if np.sum(wf_valid) > 30 else None,
            },
            'lightgbm': {
                'rocAuc': round(float(roc_auc_score(y[wf_valid], wf_lgb[wf_valid])), 4) if np.sum(wf_valid) > 30 else None,
                'brierScore': round(float(brier_score_loss(y[wf_valid], wf_lgb[wf_valid])), 4) if np.sum(wf_valid) > 30 else None,
            },
        },
        'marginalOnRoute12': marginal_on_p12,
        'walkForwardAblation': {
            'oosSignals': len(wf_pool),
            'note': '严格满足 max(train.t_close) <= min(test.t_open) 的纯过去滚动扩张窗口（零未来折样本参与训练）。',
            'rows': wf_ab_rows,
        },
    }

    # 3. 训练全量并发唯一度加权模型并导出纯静态前端零依赖 JSON 模型产物
    (imp_all, sc_all, lr_all), clf_all = fit_pair(np.arange(n))
    dump = clf_all.booster_.dump_model()
    trees_clean = [_strip_node_weights(_serialize_lgb_tree_node(t['tree_structure'])) for t in dump['tree_info']]
    gains = clf_all.booster_.feature_importance(importance_type='gain')
    splits = clf_all.booster_.feature_importance(importance_type='split')
    gain_tot = float(np.sum(gains)) or 1.0

    feat_meta = []
    for idx_f, f_def in enumerate(META_FEATURE_SPEC):
        feat_meta.append({
            'index': idx_f,
            'key': f_def['key'],
            'label': f_def['label'],
            'monotone': f_def['mono'],
            'gainPct': round(float(gains[idx_f]) / gain_tot * 100.0, 2),
            'splitCount': int(splits[idx_f]),
            'lrCoefStd': round(float(lr_all.coef_[0][idx_f]), 5),
        })

    core_body = {
        'schemaVersion': 1,
        'modelId': 'oi-radar-metalabel-lgb-lr-v1',
        'datasetSha256': dataset_sha256,
        'ablationSpecVersion': ABLATION_SPEC_VERSION,
        'thresholds': {
            'vetoBelow': 0.42,
            'halfRiskBelow': 0.48,
            'boostAbove': 0.53,
            'highConvictionAbove': 0.56,
        },
        'features': feat_meta,
        'lightgbm': {
            'nTrees': len(trees_clean),
            'maxDepth': 2,
            'numLeaves': 4,
            'learningRate': 0.045,
            'trees': trees_clean,
        },
        'logisticRegression': {
            'cParam': 0.15,
            'medians': [float(v) for v in imp_all.statistics_],
            'means': [float(v) for v in sc_all.mean_],
            'stds': [float(v) for v in sc_all.scale_],
            'weights': [float(v) for v in lr_all.coef_[0]],
            'intercept': float(lr_all.intercept_[0]),
        },
    }
    model_sha = hashlib.sha256(_js_canonical_json(core_body).encode('utf8')).hexdigest()
    model_artifact = {
        **core_body,
        'generatedAt': int(time.time() * 1000),
        'modelSha256': model_sha,
        'trainingSummary': {
            'sampleCount': n,
            'positiveRatePct': round(float(np.mean(y) * 100.0), 2),
            'weightedTargetCenterPct': diagnostics['weightedTargetCenterPct'],
            'roundTripCostBps': round(cost_pct * 100.0, 1),
            **diagnostics,
        },
        'scopeNotice': (
            '本模型仅针对加密永续 1h 顺势回踩三重障碍（TP1=0.80R平72%推保本+48h时间止损，扣10bps成本）离线训练；'
            '输出概率经并发唯一度与 |R| 幅度加权用于排序/风控分层（非未校准原始命中频率），跨战法/跨周期/美股域外场景仅作描述性展示，不触发生产门控。'
        ),
    }

    # 自校验：确认导出 JSON 推理器与原生 LightGBM C++ / scikit-learn 预测误差 < 1e-12
    sample_check = X[:: max(1, n // 25)]
    p_lgb_native = clf_all.predict_proba(sample_check)[:, 1]
    p_lr_native = lr_all.predict_proba(sc_all.transform(imp_all.transform(sample_check)))[:, 1]
    for row_x, pn_g, pn_l in zip(sample_check, p_lgb_native, p_lr_native):
        ps_g, _, _, _ = eval_serialized_lgb(model_artifact['lightgbm'], row_x)
        ps_l, _, _, _ = eval_serialized_lr(model_artifact['logisticRegression'], row_x)
        if abs(ps_g - float(pn_g)) > 1e-12 or abs(ps_l - float(pn_l)) > 1e-12:
            raise RuntimeError(f'导出元标签模型序列化精度校验失败: lgb_diff={abs(ps_g-pn_g)} lr_diff={abs(ps_l-pn_l)}')

    return ab_rows, diagnostics, model_artifact


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--output', default='validation.json')
    ap.add_argument('--model-output', default='meta-label-model.json')
    ap.add_argument('--universe', type=int, default=25)
    ap.add_argument('--cost-bps', type=float, default=10.0)
    args = ap.parse_args()

    cost_pct = args.cost_bps / 100.0
    syms = top_liquid_symbols(args.universe)
    print(f'validating universe={len(syms)} symbols: {syms[:6]}...')

    bundles = []
    with concurrent.futures.ThreadPoolExecutor(max_workers=4) as pool:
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
    meta_rows, meta_diag, meta_model = compute_meta_labeling_validation_and_model(bundles, prov['datasetSha256'], cost_pct=cost_pct)

    payload = {
        'schemaVersion': 1,
        'version': 'offline-validation-v1',
        'generatedAt': int(time.time() * 1000),
        'engine': f'numpy-{np.__version__}-vectorized+lightgbm-purged-oof',
        'scope': {
            'universeCount': len(bundles),
            'symbols': [b['sym'] for b in bundles],
            'dailyWindowDays': 30,
            'hourlyBarsPerSymbol': 720,
            'microOrderflowWindowDays': 30,
            'totalDailyObs': total_daily_obs,
            'totalHourlyObs': total_hourly_obs,
            'totalHourlyGaps': prov['totalHourlyGaps'],
            'totalExitSignals': total_grid_signals,
            'totalAblationBaseSignals': ablation_rows[0]['n'] if ablation_rows else 0,
            'totalMicroAblationBaseSignals': total_micro_base,
            'totalMetaLabelBaseSignals': meta_diag['totalPrimarySignals'],
            'roundTripCostBps': args.cost_bps,
            'datasetSha256': prov['datasetSha256'],
            'metaModelSha256': meta_model['modelSha256'],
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
        'metaLabelAblation': {
            'title': '路线三三重障碍元标签消融实证：浅树单调约束 LightGBM vs L2 逻辑回归基线对照（Purged OOF + 纯过去滚动前推）',
            'note': (
                f"基于 López de Prado 三重障碍与并发唯一度 × |R| 幅度加权（未加权正例率 {meta_diag['unweightedPositiveRatePct']:.1f}% -> 加权校准中心 {meta_diag['weightedTargetCenterPct']:.1f}%，故 P_lgb/P_lr 用于正期望排序与风控分层，不直接等于未校准原始胜率频率）。"
                f"同事件集路线一/二通过子集（{meta_diag['marginalOnRoute12']['route12BaseN']}笔，均 {meta_diag['marginalOnRoute12']['route12MeanR']:+.3f}R）叠 P_lgb≥0.42 后保留 {meta_diag['marginalOnRoute12']['keptAt42N']}笔（均 {meta_diag['marginalOnRoute12']['keptAt42MeanR']:+.3f}R），"
                f"边际剔除 {meta_diag['marginalOnRoute12']['marginalRejectedAt42N']}笔（均 {meta_diag['marginalOnRoute12']['marginalRejectedAt42MeanR'] if meta_diag['marginalOnRoute12']['marginalRejectedAt42MeanR'] is not None else 0.0:+.3f}R）；"
                f"Purged OOF AUC LGB {meta_diag['oofMetrics']['lightgbm']['rocAuc']:.4f} vs LR {meta_diag['oofMetrics']['logisticRegression']['rocAuc']:.4f}，"
                f"OOF Brier LGB {meta_diag['oofMetrics']['lightgbm']['brierScore']:.4f} vs LR {meta_diag['oofMetrics']['logisticRegression']['brierScore']:.4f}，"
                f"纯过去滚动前推 WF({meta_diag['walkForwardMetrics']['oosSignals']}笔) Brier LGB {meta_diag['walkForwardMetrics']['lightgbm']['brierScore']:.4f} vs LR {meta_diag['walkForwardMetrics']['logisticRegression']['brierScore']:.4f}"
                f"（纯过去滚动历史基准率 Brier {meta_diag['walkForwardMetrics']['pastOnlyPrevalenceBrier']:.4f}）。"
            ),
            'diagnostics': meta_diag,
            'featureImportance': meta_model['features'],
            'rows': meta_rows,
        },
        'warnings': [
            '离线统计属于历史条件分布描述，含当前活跃标的幸存者偏差与跨币横截面相关性，t 统计量未做聚类稳健修正。',
            f'所有净均值与净胜率已统一扣除双边 {args.cost_bps:.0f} bps ({cost_pct:.2f}%) 手续费与滑点估算，不含极端行情穿仓滑点与资金费。',
            '样本量 n<30 的分组已标记 smallSample，仅供描述观察，不构成未来交易胜率承诺。',
            '元标签模型仅对 1h 顺势回踩固定三重障碍历史分布建模；线上多战法与 15m 日内周期属于跨分布迁移参考，实盘有效性须以前向影子账本为准。',
        ],
    }

    out_path = Path(args.output)
    out_path.write_text(json.dumps(payload, ensure_ascii=False, indent=2) + '\n', encoding='utf8')
    model_path = Path(args.model_output)
    model_path.write_text(json.dumps(meta_model, ensure_ascii=False, indent=2) + '\n', encoding='utf8')
    print(f'wrote {out_path} & {model_path} dailyObs={total_daily_obs} hourlyObs={total_hourly_obs} exitSignals={total_grid_signals} metaSignals={meta_diag["totalPrimarySignals"]}')


if __name__ == '__main__':
    main()
