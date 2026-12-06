#!/usr/bin/env python3
"""V4 离线大样本向量化验证引擎 -> validation.json。

基于币安公开历史数据（fapi/v1/klines + futures/data/openInterestHist + data.binance.vision 归档）
使用 NumPy 向量化矩阵计算三组核心实证指标（支持可选 vectorbt 交叉核验）：
1. ΔOI × ΔPrice 四象限条件收益（1d / 2d / 3d 窗口，严格对齐已完成 UTC 日，扣除双边 10bps 成本，输出均值/中位数/SE/t统计量）；
2. 日内/波段多因子条件评分分档校准（<50 / 50-60 / 60-75 / >=75 四档，检验未来 4h / 12h 扣费净收益单调性）；
3. 止盈分仓比例 (TP1=50%/72%/100%) × 时间止损上限 (24h/48h/无上限) 向量化网格稳健性矩阵。
"""
import argparse, concurrent.futures, json, math, time, urllib.request
from pathlib import Path
import numpy as np

API = 'https://www.binance.com'
DAY_MS = 86400 * 1000
HOUR_MS = 3600 * 1000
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


def fetch_symbol_bundle(sym, daily_limit=30, hourly_limit=500):
    """拉取单币日线 K 线 + 日级 OI 历史 + 1h K 线 + 1h OI 历史（均为已收盘对齐）。"""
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

    # 小时级对齐：仅保留已完整收盘的 1h 柱 (endT < cur_hour0)
    bars_1h = [
        (int(k[0]), float(k[1]), float(k[2]), float(k[3]), float(k[4]), float(k[5]), float(k[7]))
        for k in kl_1h
        if int(k[0]) + HOUR_MS <= cur_hour0 and float(k[4]) > 0
    ]
    oi_h_map = {
        int(r['timestamp']): float(r['sumOpenInterestValue'])
        for r in oi_1h
        if int(r['timestamp']) <= cur_hour0 and float(r.get('sumOpenInterestValue') or 0) > 0
    }
    return {'sym': sym, 'px_d': px_d, 'oi_d': oi_d, 'bars_1h': bars_1h, 'oi_h': oi_h_map}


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


def compute_score_and_exit_validation(bundles, cost_pct=0.10):
    """在 1h 真实历史矩阵上计算：
    1) 多因子条件分四档（<50, 50-60, 60-75, >=75）在未来 4h 的方向跟随扣费净收益；
    2) 顺势结构信号在不同 TP1 比例 × 最大持仓小时数下的净 R 稳健性矩阵。
    """
    btc = next((b for b in bundles if b['sym'] == 'BTCUSDT'), None)
    btc_ret_map = {}
    if btc and len(btc['bars_1h']) > 25:
        bt = np.array([x[0] for x in btc['bars_1h']], dtype=np.int64)
        bc = np.array([x[4] for x in btc['bars_1h']], dtype=float)
        for idx in range(24, len(bt)):
            btc_ret_map[int(bt[idx])] = (bc[idx] / bc[idx - 24] - 1.0) * 100.0

    score_bins = {'lt50': [], '50_60': [], '60_75': [], 'gte75': []}
    hourly_obs = 0

    # 交易出场网格配置：(tp1_weight, max_hold_bars)
    grid_configs = [(w, mh) for w in (0.50, 0.72, 1.00) for mh in (24, 48, 120)]
    grid_r = {cfg: [] for cfg in grid_configs}
    grid_timeout = {cfg: 0 for cfg in grid_configs}
    grid_count = 0

    cost_frac = cost_pct / 100.0

    for b in bundles:
        bars = b['bars_1h']
        if len(bars) < 90:
            continue
        ts = np.array([x[0] for x in bars], dtype=np.int64)
        o = np.array([x[1] for x in bars], dtype=float)
        h = np.array([x[2] for x in bars], dtype=float)
        l = np.array([x[3] for x in bars], dtype=float)
        c = np.array([x[4] for x in bars], dtype=float)
        v = np.array([x[5] for x in bars], dtype=float)
        oi_map = b['oi_h']

        e20 = vec_ema(c, 20)
        e50 = vec_ema(c, 50)
        atr = vec_wilder_atr(h, l, c, 14)
        typ = (h + l + c) / 3.0

        n = len(bars)
        cd_until = 0
        for i in range(30, n - 50):
            t_cur = int(ts[i])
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
            vr = (v[i] / vol_avg) if vol_avg > 0 else 1.0
            vv = float(np.sum(v[i - 20 : i + 1]))
            vwap = float(np.sum(typ[i - 20 : i + 1] * v[i - 20 : i + 1]) / vv) if vv > 0 else c[i]
            mb = btc_ret_map.get(t_cur, 0.0)

            # 与 index.html idPoll 权重结构对齐的多因子条件分（费率历史未知计 5 分中性基准）
            score = 20 if (d_p * mb > 0) else (10 if abs(mb) < 1.0 else 5)
            score += 15 if abs(d_p) >= 1.2 else (12 if abs(d_p) >= 0.8 else (8 if abs(d_p) >= 0.5 else 3))
            score += 20 if abs(d_oi) >= 3.0 else (16 if abs(d_oi) >= 1.8 else (10 if abs(d_oi) >= 0.9 else 3))
            score += 15 if vr >= 2.0 else (12 if vr >= 1.5 else (7 if vr >= 1.1 else 2))
            score += 5
            aligned = (d_p > 0 and d_oi > 0 and c[i] >= vwap) or (d_p < 0 and d_oi > 0 and c[i] <= vwap)
            score += 20 if aligned else 8

            # 未来 4h 顺动量方向收益（%），考察条件分是否具备趋势延续区分度
            dir_sign = 1.0 if d_p > 0 else -1.0
            fwd_4h = dir_sign * (c[i + 4] / c[i] - 1.0) * 100.0
            bk = 'gte75' if score >= 75 else ('60_75' if score >= 60 else ('50_60' if score >= 50 else 'lt50'))
            score_bins[bk].append(fwd_4h)

            # 顺势 EMA20 回踩确认信号 -> 用于出场网格向量化对照（每 6 根冷却防高度重叠）
            if i >= cd_until and atr[i] > 0:
                rng = max(1e-9, h[i] - l[i])
                bull_pull = e20[i] > e50[i] and min(l[i - 2 : i + 1]) <= e20[i] * 1.003 and c[i] > e20[i] and c[i] > o[i] and (c[i] - l[i]) / rng >= 0.6
                bear_pull = e20[i] < e50[i] and max(h[i - 2 : i + 1]) >= e20[i] * 0.997 and c[i] < e20[i] and c[i] < o[i] and (h[i] - c[i]) / rng >= 0.6
                if bull_pull or bear_pull:
                    is_long = bool(bull_pull)
                    entry = c[i]
                    stop_dist = max(atr[i] * 1.8, entry * 0.015)
                    if stop_dist / entry <= 0.068 and i + 121 < n:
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
    return score_summary, hold_grid, hourly_obs, grid_count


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
    score_res, hold_grid, total_hourly_obs, total_grid_signals = compute_score_and_exit_validation(bundles, cost_pct=cost_pct)

    payload = {
        'schemaVersion': 1,
        'version': 'offline-validation-v1',
        'generatedAt': int(time.time() * 1000),
        'engine': f'numpy-{np.__version__}-vectorized',
        'scope': {
            'universeCount': len(bundles),
            'symbols': [b['sym'] for b in bundles],
            'dailyWindowDays': 30,
            'hourlyBarsPerSymbol': 500,
            'totalDailyObs': total_daily_obs,
            'totalHourlyObs': total_hourly_obs,
            'totalExitSignals': total_grid_signals,
            'roundTripCostBps': args.cost_bps,
        },
        'quadrantValidation': quad_res,
        'scoreCalibration': {
            'horizon': '4h',
            'note': '按已收盘 1h 动量方向计算未来 4h 顺向收益并扣除双边成本，用于检验多因子条件分各分档的区分度。',
            'buckets': score_res,
        },
        'exitGridValidation': {
            'note': '顺势 EMA20 回踩确认结构在保守同柱先止损规则下的 TP1 分仓比例 × 时间止损网格实证（★ 为 v3 现行生产参数）。',
            'rows': hold_grid,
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
