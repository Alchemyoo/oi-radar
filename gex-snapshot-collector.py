#!/usr/bin/env python3
"""Options GEX / Call Wall / Put Wall / HVL / Max Pain snapshot -> gex-snapshot.json.

Sources:
  1. Crypto Options: Deribit public API (BTC, ETH, SOL_USDC, XRP_USDC) -> exact Strike/OI/IV/Exp.
  2. US Equity / ETF Options: Yahoo Finance public v7 options chain (NVDA, QQQ, SPY, MU, SOXL, ...).
  3. Optional Futu OpenD (--futu-host 127.0.0.1:11111): overlays HK/Pre-IPO/US quotes when user enables it.

Outputs compact gex-snapshot.json (~80-160 KB) matching oi-radar static-snapshot convention.
"""
import argparse, datetime, json, math, os, re, subprocess, sys, tempfile, time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

ROOT = Path(__file__).resolve().parent
UA = ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
      "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36")

# Symbols mapped to Binance TRADIFI_PERPETUAL contract names
DEFAULT_US_TICKERS = [
    "SPY", "QQQ", "IWM", "SOXL", "SOXS", "TQQQ", "SQQQ", "SMH", "IBIT", "BITO", "GDX", "XLE",
    "NVDA", "AMD", "MU", "SNDK", "AVGO", "ASML", "TSM", "MRVL", "SMCI", "INTC", "ARM",
    "TSLA", "AAPL", "MSFT", "GOOGL", "AMZN", "META", "ORCL", "PLTR", "NFLX", "ANT",
    "CRWD", "PANW", "SHOP", "UBER", "COST", "LLY", "JPM", "UNH", "XOM",
    "COIN", "MSTR", "HOOD", "MARA", "CRCL", "OKLO", "RKLB", "ASTS", "IONQ", "GME", "DJT",
    "BABA", "PDD"
]

def log(*a):
    print(time.strftime("%H:%M:%S"), *a, flush=True)


def expiry_utc_ms(exp_str, src_name=""):
    """按期权交易场所计算精确交割截止 UTC 毫秒时间戳：
    - Deribit 加密期权：到期日 08:00:00 UTC；
    - 美股/ETF 期权 (Yahoo / Nasdaq)：到期日纽约 16:00 ET（夏令时 EDT 20:00 UTC，冬令时 EST 21:00 UTC）。
    """
    if not isinstance(exp_str, str) or not re.match(r"^\d{4}-\d{2}-\d{2}$", exp_str):
        return None
    try:
        yr, mon, day = int(exp_str[:4]), int(exp_str[5:7]), int(exp_str[8:10])
        if "deribit" in str(src_name or "").lower():
            dt = datetime.datetime(yr, mon, day, 8, 0, 0, tzinfo=datetime.timezone.utc)
            return int(dt.timestamp() * 1000)
        # US DST: 2nd Sunday of March .. 1st Sunday of November
        mar1_wd = datetime.date(yr, 3, 1).weekday()  # Mon=0..Sun=6
        dst_start = 1 + ((6 - mar1_wd) % 7) + 7
        nov1_wd = datetime.date(yr, 11, 1).weekday()
        dst_end = 1 + ((6 - nov1_wd) % 7)
        is_dst = (3 < mon < 11) or (mon == 3 and day >= dst_start) or (mon == 11 and day < dst_end)
        dt = datetime.datetime(yr, mon, day, 20 if is_dst else 21, 0, 0, tzinfo=datetime.timezone.utc)
        return int(dt.timestamp() * 1000)
    except Exception:
        return None

def norm_cdf(x):
    return 0.5 * (1.0 + math.erf(x / math.sqrt(2.0)))

def norm_pdf(x):
    return math.exp(-0.5 * x * x) / math.sqrt(2.0 * math.pi)

def bs_greeks(spot, strike, t_yrs, iv, is_call, r=0.042):
    if spot <= 0 or strike <= 0 or t_yrs <= 0 or iv <= 0:
        return 0.0, 0.0
    iv = max(0.05, min(4.0, iv))
    t_eff = max(1.0 / 365.0, t_yrs)
    sq_t = math.sqrt(t_eff)
    d1 = (math.log(spot / strike) + (r + 0.5 * iv * iv) * t_eff) / (iv * sq_t)
    gamma = norm_pdf(d1) / (spot * iv * sq_t)
    delta = norm_cdf(d1) if is_call else (norm_cdf(d1) - 1.0)
    return gamma, delta

def curl_json(url, cookie_jar=None, timeout=15):
    cmd = ["curl", "-sS", "-L", "--compressed", "-m", str(timeout), "-A", UA, "-H", "accept: application/json"]
    if cookie_jar:
        cmd += ["-b", cookie_jar]
    cmd.append(url)
    r = subprocess.run(cmd, capture_output=True)
    if r.returncode != 0 or not r.stdout:
        raise RuntimeError(f"curl failed {url}")
    return json.loads(r.stdout.decode("utf-8", "ignore"))

def yahoo_session():
    tf = tempfile.NamedTemporaryFile(delete=False)
    cj = tf.name
    tf.close()
    subprocess.run(["curl", "-sS", "-L", "-c", cj, "-m", "12", "-A", UA, "https://fc.yahoo.com"], capture_output=True)
    crumb = subprocess.run(["curl", "-sS", "-b", cj, "-m", "12", "-A", UA,
                            "https://query1.finance.yahoo.com/v1/test/getcrumb"],
                           capture_output=True).stdout.decode("utf-8", "ignore").strip()
    if not crumb or "<" in crumb:
        raise RuntimeError(f"Yahoo crumb failed: {crumb[:60]}")
    return cj, crumb

def compute_metrics(sym, src_name, spot, contracts, mult=100.0):
    """
    contracts: list of dicts {exp: 'YYYY-MM-DD', t_yrs: float, strike: float, is_call: bool, oi: float, iv: float}
    Returns compact dict or None.
    """
    if not contracts or spot <= 0:
        return None
    # Group by strike & expiration
    strike_map = {}   # K -> [call_oi, put_oi, net_gex_dollars, call_gex, put_gex]
    exp_map = {}      # exp -> [call_oi, put_oi, strikes_oi_dict]
    for c in contracts:
        k = float(c["strike"])
        oi = float(c["oi"] or 0.0)
        iv = float(c["iv"] or 0.0)
        t_yrs = float(c["t_yrs"])
        exp = c["exp"]
        if oi <= 0 or k <= 0 or t_yrs <= 0:
            continue
        gam, _ = bs_greeks(spot, k, t_yrs, iv if iv > 0.03 else 0.45, c["is_call"])
        # Dealer GEX convention: SpotGamma / Futu style ($ per 1% move -> OI * mult * Gamma * S^2 * 0.01)
        gex = oi * mult * gam * (spot * spot) * 0.01
        signed_gex = gex if c["is_call"] else -gex

        st = strike_map.setdefault(k, [0.0, 0.0, 0.0, 0.0, 0.0])
        if c["is_call"]:
            st[0] += oi; st[2] += signed_gex; st[3] += gex
        else:
            st[1] += oi; st[2] += signed_gex; st[4] += gex

        em = exp_map.setdefault(exp, {"c": 0.0, "p": 0.0, "k_oi": {}, "k_cg": {}, "k_pg": {}})
        co, po = em["k_oi"].get(k, (0.0, 0.0))
        if c["is_call"]:
            em["c"] += oi; em["k_oi"][k] = (co + oi, po)
            em["k_cg"][k] = em["k_cg"].get(k, 0.0) + gex
        else:
            em["p"] += oi; em["k_oi"][k] = (co, po + oi)
            em["k_pg"][k] = em["k_pg"].get(k, 0.0) + gex

    if not strike_map:
        return None

    # Total Net GEX ($M)
    net_gex_m = sum(v[2] for v in strike_map.values()) / 1e6

    # Call Wall (压力墙 >= 0.98*S) & Put Wall (支撑墙 <= 1.02*S)
    near_ks = [k for k in strike_map if 0.55 * spot <= k <= 1.65 * spot]
    tot_oi_all = sum(v[0] + v[1] for v in strike_map.values())
    # Guard against Yahoo pre-market OI=0 reset leaving only sparse LEAPS strikes
    if len(near_ks) < 5 or (mult >= 50 and tot_oi_all < 500):
        return None
    cw_ks = [k for k in near_ks if k >= spot * 0.98] or near_ks
    pw_ks = [k for k in near_ks if k <= spot * 1.02] or near_ks
    call_wall = max(cw_ks, key=lambda k: strike_map[k][3] * 1e-6 + strike_map[k][0] * 1e-3)
    put_wall = max(pw_ks, key=lambda k: strike_map[k][4] * 1e-6 + strike_map[k][1] * 1e-3)

    # HVL (Zero Gamma Flip Level): evaluate Net GEX across spot grid [0.65*S .. 1.35*S]
    grid_n = 41
    s_lo, s_hi = spot * 0.65, spot * 1.35
    grid_vals = []
    # Pre-filter active contracts with OI > 0 for fast HVL sweep
    active_c = [c for c in contracts if c["oi"] > 0 and 0.5 * spot <= c["strike"] <= 1.7 * spot]
    if len(active_c) > 450:
        active_c = sorted(active_c, key=lambda x: x["oi"], reverse=True)[:450]
    for gi in range(grid_n):
        s_test = s_lo + (s_hi - s_lo) * gi / (grid_n - 1)
        g_sum = 0.0
        for c in active_c:
            iv = c["iv"] if c["iv"] > 0.03 else 0.45
            gam, _ = bs_greeks(s_test, c["strike"], c["t_yrs"], iv, c["is_call"])
            gex = c["oi"] * mult * gam * (s_test * s_test) * 0.01
            g_sum += gex if c["is_call"] else -gex
        grid_vals.append((s_test, g_sum))

    hvl = None
    best_cross_dist = 1e18
    for gi in range(len(grid_vals) - 1):
        s1, g1 = grid_vals[gi]
        s2, g2 = grid_vals[gi + 1]
        if (g1 <= 0 <= g2) or (g1 >= 0 >= g2):
            denom = abs(g1) + abs(g2)
            s_cross = s1 + (s2 - s1) * (abs(g1) / denom) if denom > 0 else (s1 + s2) / 2.0
            if abs(s_cross - spot) < best_cross_dist:
                best_cross_dist = abs(s_cross - spot)
                hvl = s_cross

    # 25-Delta IV Skew & Zones (from nearest major expiration >= 3 days out)
    sorted_exps = sorted(exp_map.keys())
    near_exp = sorted_exps[0]
    now_str = datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%d")
    for e_str in sorted_exps:
        if e_str > now_str:
            near_exp = e_str
            break
    c25_cand, p25_cand = [], []
    for c in contracts:
        if c["exp"] != near_exp or c["iv"] <= 0.03:
            continue
        _, delta = bs_greeks(spot, c["strike"], c["t_yrs"], c["iv"], c["is_call"])
        if c["is_call"] and 0.15 <= delta <= 0.38:
            c25_cand.append((abs(delta - 0.25), c["strike"], c["iv"]))
        elif (not c["is_call"]) and -0.38 <= delta <= -0.15:
            p25_cand.append((abs(abs(delta) - 0.25), c["strike"], c["iv"]))
    c25 = min(c25_cand, key=lambda x: x[0]) if c25_cand else None
    p25 = min(p25_cand, key=lambda x: x[0]) if p25_cand else None
    rr25 = round((c25[2] - p25[2]) * 100.0, 1) if (c25 and p25) else None

    # Helper for Max Pain on any strike->(call_oi, put_oi) dict
    def calc_max_pain(koi):
        ks = sorted(koi.keys())
        if not ks: return None
        best_k, best_loss = ks[0], 1e30
        for p_settle in ks:
            loss = 0.0
            for k, (co, po) in koi.items():
                if p_settle > k: loss += (p_settle - k) * co
                elif p_settle < k: loss += (k - p_settle) * po
            if loss < best_loss:
                best_loss = loss; best_k = p_settle
        return best_k

    # Expirations table (top 6 chronological unexpired expirations with meaningful OI)
    now_calc_ms = int(time.time() * 1000)
    exps_out = []
    for exp in sorted_exps:
        exp_ms_chk = expiry_utc_ms(exp, src_name)
        if exp_ms_chk is not None and now_calc_ms >= exp_ms_chk:
            continue
        em = exp_map[exp]
        tot = em["c"] + em["p"]
        if tot <= 0: continue
        pcr_e = round(em["p"] / max(1.0, em["c"]), 2)
        mp_e = calc_max_pain(em["k_oi"])
        cw_e = max(em["k_oi"].keys(), key=lambda k: em["k_cg"].get(k, 0.0) * 1e-6 + em["k_oi"][k][0] * 1e-3)
        pw_e = max(em["k_oi"].keys(), key=lambda k: em["k_pg"].get(k, 0.0) * 1e-6 + em["k_oi"][k][1] * 1e-3)
        exps_out.append([exp, round(tot, 1), round(em["c"], 1), round(em["p"], 1), pcr_e, mp_e, cw_e, pw_e])
        if len(exps_out) >= 6:
            break
    if not exps_out:
        return None

    # Compact Strikes list ([k, call_oi, put_oi, net_gex_m]) within +-45% sorted by strike (max 34)
    k_list = sorted([k for k in strike_map if 0.55 * spot <= k <= 1.55 * spot])
    if len(k_list) > 34:
        top_by_oi = set(sorted(k_list, key=lambda k: strike_map[k][0] + strike_map[k][1], reverse=True)[:34])
        k_list = sorted(top_by_oi)
    strikes_out = [[round(k, 4), round(strike_map[k][0], 1), round(strike_map[k][1], 1), round(strike_map[k][2] / 1e6, 3)] for k in k_list]

    tot_c = sum(v[0] for v in strike_map.values())
    tot_p = sum(v[1] for v in strike_map.values())
    # Primary expiration Max Pain (largest OI expiration)
    main_exp = max(exps_out, key=lambda x: x[1]) if exps_out else None
    main_exp_str = main_exp[0] if main_exp else None
    expires_at_ms = expiry_utc_ms(main_exp_str, src_name) if main_exp_str else None

    return {
        "sym": sym,
        "src": src_name,
        "spot": round(spot, 4),
        "netGex": round(net_gex_m, 2),
        "cw": call_wall,
        "pw": put_wall,
        "hvl": round(hvl, 4) if hvl is not None else None,
        "pcr": round(tot_p / max(1.0, tot_c), 2),
        "rr25": rr25,
        "buy25": round(p25[1], 4) if p25 else None,
        "sell25": round(c25[1], 4) if c25 else None,
        "maxPain": main_exp[5] if main_exp else None,
        "mainExp": main_exp_str,
        "expiresAt": expires_at_ms,
        "strikes": strikes_out,
        "exps": exps_out
    }

def fetch_yahoo_symbol(ticker, cj, crumb):
    now_ts = time.time()
    d0 = curl_json(f"https://query2.finance.yahoo.com/v7/finance/options/{ticker}?crumb={crumb}", cj, timeout=14)
    res0 = (d0.get("optionChain", {}).get("result") or [None])[0]
    if not res0: return None
    spot = float((res0.get("quote") or {}).get("regularMarketPrice") or 0)
    if spot <= 0: return None
    exp_ts_list = [ts for ts in (res0.get("expirationDates") or []) if ts > now_ts - 86400][:5]
    if not exp_ts_list: return None

    chains = []
    if res0.get("options"):
        chains.append(res0["options"][0])
    first_ts = exp_ts_list[0]
    for ets in exp_ts_list[1:]:
        try:
            di = curl_json(f"https://query2.finance.yahoo.com/v7/finance/options/{ticker}?crumb={crumb}&date={ets}", cj, timeout=12)
            r_i = (di.get("optionChain", {}).get("result") or [None])[0]
            if r_i and r_i.get("options"):
                chains.append(r_i["options"][0])
        except Exception:
            pass

    contracts = []
    for ch in chains:
        exp_ts = ch.get("expirationDate") or first_ts
        exp_str = datetime.datetime.fromtimestamp(exp_ts, datetime.timezone.utc).strftime("%Y-%m-%d")
        t_yrs = max(1.0, (exp_ts - now_ts) / 86400.0) / 365.0
        if t_yrs > 0.35: continue # Focus 0~125 DTE where dealer Gamma concentrates
        for is_call, arr in [(True, ch.get("calls") or []), (False, ch.get("puts") or [])]:
            for o in arr:
                oi = float(o.get("openInterest") or 0)
                if oi <= 0: continue
                contracts.append({
                    "exp": exp_str, "t_yrs": t_yrs,
                    "strike": float(o.get("strike") or 0),
                    "is_call": is_call, "oi": oi,
                    "iv": float(o.get("impliedVolatility") or 0.45)
                })
    return compute_metrics(ticker + "USDT", "Yahoo期权", spot, contracts, mult=100.0)

def _bs_price(spot, strike, t_yrs, sigma, is_call, r=0.042):
    sq_t = math.sqrt(t_yrs)
    d1 = (math.log(spot / strike) + (r + 0.5 * sigma * sigma) * t_yrs) / (sigma * sq_t)
    d2 = d1 - sigma * sq_t
    if is_call:
        return spot * norm_cdf(d1) - strike * math.exp(-r * t_yrs) * norm_cdf(d2)
    return strike * math.exp(-r * t_yrs) * norm_cdf(-d2) - spot * norm_cdf(-d1)

def _solve_iv(spot, strike, t_yrs, px, is_call):
    if px <= 0 or spot <= 0 or strike <= 0 or t_yrs <= 0:
        return 0.55
    intrinsic = max(0.0, spot - strike if is_call else strike - spot)
    if px <= intrinsic + 1e-4:
        return 0.45
    lo, hi = 0.05, 3.0
    for _ in range(18):
        mid = 0.5 * (lo + hi)
        if _bs_price(spot, strike, t_yrs, mid, is_call) > px:
            hi = mid
        else:
            lo = mid
    return 0.5 * (lo + hi)

def _parse_num(val):
    s = str(val or "").replace(",", "").strip()
    if not s or s == "--":
        return 0.0
    try:
        return float(s)
    except Exception:
        return 0.0

def fetch_nasdaq_symbol(ticker):
    now_dt = datetime.datetime.now(datetime.timezone.utc)
    now_ts = now_dt.timestamp()
    d_from = now_dt.strftime("%Y-%m-%d")
    d_to = (now_dt + datetime.timedelta(days=125)).strftime("%Y-%m-%d")
    for ac in ("stocks", "etf"):
        url = (f"https://api.nasdaq.com/api/quote/{ticker}/option-chain"
               f"?assetclass={ac}&limit=5000&fromdate={d_from}&todate={d_to}"
               f"&excode=oprac&callput=callput&money=all&type=all")
        try:
            cmd = ["curl", "-sS", "-L", "--compressed", "-m", "15", "-A", UA, "-H", "Accept: application/json", url]
            r = subprocess.run(cmd, capture_output=True)
            if r.returncode != 0 or not r.stdout:
                continue
            d = json.loads(r.stdout.decode("utf-8", "ignore"))
        except Exception:
            continue
        data = d.get("data") or {}
        rows = (data.get("table") or {}).get("rows") or []
        if not rows:
            continue
        m = re.search(r"\$([0-9,.]+)", data.get("lastTrade") or "")
        if not m:
            continue
        spot = _parse_num(m.group(1))
        if spot <= 0:
            continue
        contracts = []
        for row in rows:
            drill = row.get("drillDownURL") or ""
            dm = re.search(r"---(\d{6})c", drill)
            if not dm or not row.get("strike"):
                continue
            yy, mm, dd = int("20" + dm.group(1)[:2]), int(dm.group(1)[2:4]), int(dm.group(1)[4:6])
            exp_dt = datetime.datetime(yy, mm, dd, 21, 0, tzinfo=datetime.timezone.utc)
            t_yrs = max(1.0, (exp_dt.timestamp() - now_ts) / 86400.0) / 365.0
            if t_yrs > 0.35:
                continue
            exp_str = f"{yy:04d}-{mm:02d}-{dd:02d}"
            k = _parse_num(row["strike"])
            if k <= 0:
                continue
            for is_call, oik, bk, ak, lk in [
                (True, "c_Openinterest", "c_Bid", "c_Ask", "c_Last"),
                (False, "p_Openinterest", "p_Bid", "p_Ask", "p_Last"),
            ]:
                oi = _parse_num(row.get(oik))
                if oi <= 0:
                    continue
                b, a, l = _parse_num(row.get(bk)), _parse_num(row.get(ak)), _parse_num(row.get(lk))
                px = 0.5 * (b + a) if (b > 0 and a >= b) else l
                iv = _solve_iv(spot, k, t_yrs, px, is_call)
                contracts.append({"exp": exp_str, "t_yrs": t_yrs, "strike": k, "is_call": is_call, "oi": oi, "iv": iv})
        res = compute_metrics(ticker + "USDT", "Nasdaq期权", spot, contracts, mult=100.0)
        if res:
            return res
    return None

def fetch_deribit_crypto():
    out = []
    now_ms = time.time() * 1000.0
    # BTC & ETH directly; SOL & XRP via USDC options book
    specs = [("BTC", "BTC", 1.0), ("ETH", "ETH", 1.0), ("USDC", "SOL_USDC", 1.0), ("USDC", "XRP_USDC", 1.0)]
    cache = {}
    for cur in ("BTC", "ETH", "USDC"):
        try:
            d = curl_json(f"https://www.deribit.com/api/v2/public/get_book_summary_by_currency?currency={cur}&kind=option", timeout=15)
            cache[cur] = d.get("result") or []
        except Exception as e:
            log("Deribit error", cur, e)
            cache[cur] = []

    months = {"JAN":1,"FEB":2,"MAR":3,"APR":4,"MAY":5,"JUN":6,"JUL":7,"AUG":8,"SEP":9,"OCT":10,"NOV":11,"DEC":12}
    for cur, prefix, mult in specs:
        rows = [r for r in cache.get(cur, []) if r.get("instrument_name", "").startswith(prefix + "-") and (r.get("open_interest") or 0) > 0]
        if not rows: continue
        spot = float(rows[0].get("underlying_price") or 0)
        if spot <= 0: continue
        contracts = []
        for r in rows:
            parts = r["instrument_name"].split("-")
            if len(parts) < 4: continue
            exp_raw, k_str, cp = parts[-3], parts[-2], parts[-1]
            try:
                day = int(exp_raw[:-5]) if len(exp_raw) == 7 else int(exp_raw[:-5])
                mon = months.get(exp_raw[-5:-2].upper(), 1)
                yr = 2000 + int(exp_raw[-2:])
                dt = datetime.datetime(yr, mon, day, 8, 0, tzinfo=datetime.timezone.utc)
                if dt.timestamp() * 1000.0 <= now_ms: continue
                exp_str = dt.strftime("%Y-%m-%d")
                t_yrs = max(0.25, (dt.timestamp() * 1000.0 - now_ms) / 86400000.0) / 365.0
                if t_yrs > 0.35: continue
                strike_val = float(str(k_str).replace("d", "."))
                if strike_val <= 0: continue
                contracts.append({
                    "exp": exp_str, "t_yrs": t_yrs,
                    "strike": strike_val, "is_call": (cp == "C"),
                    "oi": float(r["open_interest"]),
                    "iv": float(r.get("mark_iv") or 55.0) / 100.0
                })
            except Exception:
                continue
        sym_base = prefix.split("_")[0]
        m = compute_metrics(sym_base + "USDT", "Deribit期权", spot, contracts, mult=mult)
        if m: out.append(m)
    return out

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", default=str(ROOT / "gex-snapshot.json"))
    ap.add_argument("--tickers", nargs="*", default=DEFAULT_US_TICKERS)
    ap.add_argument("--merge-existing", action="store_true", help="Preserve prior valid US/crypto symbols if live fetch returns empty/pre-market reset")
    args = ap.parse_args()

    now_run_ms = int(time.time() * 1000)
    today_utc = datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%d")
    items = {}
    if args.merge_existing and os.path.exists(args.out):
        try:
            old = json.loads(Path(args.out).read_text(encoding="utf-8"))
            old_top_ts = old.get("updatedAt") if isinstance(old.get("updatedAt"), (int, float)) else 0
            for s in (old.get("symbols") or []):
                if not (s and s.get("sym")):
                    continue
                s_ts = s.get("updatedAt") if isinstance(s.get("updatedAt"), (int, float)) else old_top_ts
                main_exp = s.get("mainExp")
                raw_exp_ms = s.get("expiresAt")
                valid_raw_exp = int(raw_exp_ms) if (not isinstance(raw_exp_ms, bool) and isinstance(raw_exp_ms, (int, float)) and raw_exp_ms > 0) else None
                calc_exp_ms = expiry_utc_ms(main_exp, s.get("src"))
                if valid_raw_exp is not None and calc_exp_ms is not None:
                    exp_ms = min(valid_raw_exp, calc_exp_ms)
                else:
                    exp_ms = calc_exp_ms if calc_exp_ms is not None else valid_raw_exp
                # 严禁将主力交割时刻已过（含同日 Deribit 08:00 UTC 已交割）或超过 72 小时的历史旧快照混入合并池
                if exp_ms is not None and now_run_ms >= exp_ms:
                    continue
                if isinstance(main_exp, str) and len(main_exp) == 10 and main_exp < today_utc:
                    continue
                if not s_ts or (now_run_ms - int(s_ts)) > 72 * 3600 * 1000:
                    continue
                s_copy = dict(s)
                s_copy["updatedAt"] = int(s_ts)
                if exp_ms is not None:
                    s_copy["expiresAt"] = exp_ms
                items[s["sym"]] = s_copy
            log(f"Loaded {len(items)} unexpired symbols from {args.out} for merge")
        except Exception as e:
            log("Merge load skipped:", e)

    log("Fetching Deribit Crypto options...")
    for m in fetch_deribit_crypto():
        m["updatedAt"] = int(time.time() * 1000)
        items[m["sym"]] = m
        log(f"  [Crypto] {m['sym']:8s} spot={m['spot']:<9g} netGex={m['netGex']:+7.2f}M PW={m['pw']} HVL={m['hvl']} CW={m['cw']}")

    if args.tickers:
        log(f"Fetching Nasdaq (primary) + Yahoo (fallback) US Stock/ETF options ({len(args.tickers)} tickers)...")
        cj, crumb = None, None
        def worker(tk):
            res = None
            try: res = fetch_nasdaq_symbol(tk)
            except Exception: res = None
            return tk, res
        missing = []
        with ThreadPoolExecutor(max_workers=8) as pool:
            for tk, m in pool.map(worker, args.tickers):
                if m:
                    m["updatedAt"] = int(time.time() * 1000)
                    items[m["sym"]] = m
                    log(f"  [US]     {m['sym']:8s} ({m['src']}) spot={m['spot']:<9g} netGex={m['netGex']:+7.2f}M PW={m['pw']} HVL={m['hvl']} CW={m['cw']}")
                else:
                    missing.append(tk)
        if missing:
            log(f"Yahoo fallback for {len(missing)} remaining tickers...")
            try:
                cj, crumb = yahoo_session()
                def y_worker(tk):
                    try: return fetch_yahoo_symbol(tk, cj, crumb)
                    except Exception: return None
                with ThreadPoolExecutor(max_workers=6) as pool:
                    for m in pool.map(y_worker, missing):
                        if m:
                            m["updatedAt"] = int(time.time() * 1000)
                            items[m["sym"]] = m
                            log(f"  [US-Y]   {m['sym']:8s} ({m['src']}) spot={m['spot']:<9g} netGex={m['netGex']:+7.2f}M PW={m['pw']} HVL={m['hvl']} CW={m['cw']}")
            except Exception as e:
                log("Yahoo fallback skipped:", e)
            finally:
                if cj and os.path.exists(cj):
                    os.remove(cj)

    final_now_ms = int(time.time() * 1000)
    payload = {
        "updatedAt": final_now_ms,
        "updatedIso": datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "source": "Deribit + Nasdaq/Yahoo Options (Black-Scholes GEX/HVL)",
        "count": len(items),
        "symbols": sorted(items.values(), key=lambda x: abs(x["netGex"]), reverse=True)
    }
    Path(args.out).write_bytes((json.dumps(payload, ensure_ascii=False, separators=(",", ":")) + "\n").encode("utf-8"))
    log(f"Wrote {len(items)} symbols to {args.out} ({os.path.getsize(args.out)} bytes)")

if __name__ == "__main__":
    main()
