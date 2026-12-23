'use strict';
// Read-only retrospective labels. No signal, execution or threshold code is run here.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const assert = require('node:assert/strict');
const HOUR = 3600000;
const VERSION = 'market-state-diagnostics-v1';
const sha = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const finite = x => typeof x === 'number' && Number.isFinite(x);
const fail = message => { throw new Error(message); };
const closeEnough = (a, b) => a === b || (finite(a) && finite(b) && Math.abs(a - b) <= 1e-10 * Math.max(1, Math.abs(a), Math.abs(b)));
function aggregate(trades) {
  const settled = trades.filter(t => t.status === 'closed' && t.performanceEligible !== false && finite(t.r));
  let wins = 0, losses = 0, flat = 0, totalR = 0, positiveR = 0, negativeR = 0;
  let grossR = 0, costR = 0, fundingR = 0, costPaidFrac = 0, fundingPaidFrac = 0, contributionN = 0;
  for (const t of settled) {
    totalR += t.r;
    if (t.r > 0) { wins++; positiveR += t.r; }
    else if (t.r < 0) { losses++; negativeR += t.r; }
    else flat++;
    if (finite(t.grossR) && finite(t.costPaidFrac) && finite(t.fundingR) && finite(t.unitRisk) && t.unitRisk > 0) {
      const fee = -t.costPaidFrac / t.unitRisk;
      if (!closeEnough(t.r, t.grossR + fee + t.fundingR)) fail('Net R contribution mismatch: ' + t.id);
      if (finite(t.fundingPaidFrac) && !closeEnough(t.fundingR, -t.fundingPaidFrac / t.unitRisk)) fail('Funding R mismatch: ' + t.id);
      grossR += t.grossR; costR += fee; fundingR += t.fundingR;
      costPaidFrac += t.costPaidFrac;
      if (finite(t.fundingPaidFrac)) fundingPaidFrac += t.fundingPaidFrac;
      contributionN++;
    }
  }
  return { n: trades.length, closed: settled.length, unresolved: trades.length - settled.length,
    wins, losses, flat, netWinRate: settled.length ? wins / settled.length : null,
    meanR: settled.length ? totalR / settled.length : null, totalR,
    pf: negativeR < 0 ? positiveR / -negativeR : null, positiveR, negativeR,
    contributions: { n: contributionN, missing: settled.length - contributionN,
      grossR: contributionN ? grossR : null, costR: contributionN ? costR : null,
      fundingR: contributionN ? fundingR : null, costPaidFrac: contributionN ? costPaidFrac : null,
      fundingPaidFrac: contributionN ? fundingPaidFrac : null },
    stateCoverage: { '1h': coverage(trades, 'ltf'), '4h': coverage(trades, 'htf') },
    insufficientSample: settled.length < 30, note: settled.length < 30 ? 'n<30：样本不足，不能据此筛选战法或状态' : null };
}
function stateKey(t, frame) { return t.state && t.state[frame] && t.state[frame].key || 'unknown'; }
function grouped(trades, dimensions) {
  const buckets = new Map();
  for (const t of trades) {
    const values = dimensions.map(d => d === '1h_state' ? stateKey(t, 'ltf') : d === '4h_state' ? stateKey(t, 'htf') : String(t[d] ?? 'unknown'));
    const key = JSON.stringify(values);
    if (!buckets.has(key)) buckets.set(key, { values, trades: [] });
    buckets.get(key).trades.push(t);
  }
  // Lexical order only; never rank by performance.
  return [...buckets.entries()].sort((a, b) => a[0].localeCompare(b[0], 'en')).map(([, b]) => ({
    ...Object.fromEntries(dimensions.map((d, i) => [d, b.values[i]])), ...aggregate(b.trades) }));
}
function verifyPartition(groups, overall) {
  for (const k of ['n', 'closed', 'unresolved', 'wins', 'losses', 'flat', 'totalR']) {
    const sum = groups.reduce((s, g) => s + g[k], 0);
    if (!closeEnough(sum, overall[k])) fail('Group partition mismatch: ' + k);
  }
  return true;
}
function verifyOverall(trades, strategies) {
  const comparisons = {};
  if (!strategies || !Object.keys(strategies).length) fail('results.json has no strategy overall reference');
  for (const [strategy, source] of Object.entries(strategies)) {
    const actual = aggregate(trades.filter(t => t.strategy === strategy)), expected = source.overall;
    if (!expected) fail('Missing overall for ' + strategy);
    const map = { n: 'total', closed: 'closed', unresolved: 'unresolved', wins: 'wins', losses: 'losses', flat: 'flat',
      netWinRate: 'netWinRate', meanR: 'netAverageR', totalR: 'netTotalR', pf: 'pf', positiveR: 'grossWinR' };
    for (const [a, b] of Object.entries(map)) if (actual[a] !== expected[b]) fail('Original overall mismatch: ' + strategy + '.' + b);
    if (-actual.negativeR !== expected.grossLossR) fail('Original loss sum mismatch: ' + strategy);
    comparisons[strategy] = { matched: true, matchedExact: true, actual, originalOverall: expected };
  }
  if (trades.some(t => !Object.hasOwn(strategies, t.strategy))) fail('Unexpected strategy without overall reference');
  return comparisons;
}
function timeframeOf(t) {
  if (typeof t.timeframe === 'string' && t.timeframe) return t.timeframe;
  const iv = t.state && t.state.ltf && t.state.ltf.intervalMs;
  if (iv === 900000) return '15m';
  if (iv === 3600000) return '1h';
  if (iv === 14400000) return '4h';
  if (finite(iv) && iv > 0) return (iv / 60000) + 'm';
  if (t.style === 'intraday') return '15m';
  if (t.style === 'swing') return '1h';
  return 'unknown';
}
function strategyUnitOf(t) {
  const tag = t.tag || t.strategyTag || (t.archetype && t.archetype !== 'unknown' ? t.archetype : null);
  if (tag) return String(tag);
  return String(t.strategy || 'unknown');
}
function futureCohort(records, { freezeEpoch, counterfactualRecords } = {}) {
  if (!Number.isSafeInteger(freezeEpoch) || freezeEpoch <= 0) fail('Explicit persisted freezeEpoch is required for forward cohort');
  const taggedInputs = [
    ...(Array.isArray(records) ? records.map(r => ({ row: r, isCf: !!(r && (r.counterfactual || (r.gateDecision && r.gateDecision !== 'allow'))) })) : []),
    ...(Array.isArray(counterfactualRecords) ? counterfactualRecords.map(r => ({ row: r, isCf: true })) : [])
  ];
  const admitted = [], rejected = {};
  for (const { row: t, isCf } of taggedInputs) {
    if (!t || typeof t !== 'object') { rejected['invalid-row'] = (rejected['invalid-row'] || 0) + 1; continue; }
    const state = t.state || {}, mode = t.recordMode ?? state.recordMode;
    const observedAt = t.observedAt ?? state.observedAt;
    const entryTime = t.entryTime ?? t.filledAt;
    let reason = null;
    if (mode !== 'shadow-forward' || (state.recordMode && state.recordMode !== 'shadow-forward')) reason = 'not-shadow-forward';
    else if (t.state && state.version !== 'market-state-v1') reason = 'unsupported-state-version';
    else if (!Number.isSafeInteger(observedAt) || observedAt <= freezeEpoch) reason = 'observed-before-freeze-or-missing';
    else if (!Number.isSafeInteger(entryTime) || entryTime <= freezeEpoch) reason = 'entry-before-freeze-or-missing';
    else if (observedAt > entryTime) reason = 'observed-after-entry';
    if (reason) rejected[reason] = (rejected[reason] || 0) + 1;
    else admitted.push({
      ...t,
      symbol: t.symbol || t.sym || 'UNKNOWN',
      strategyUnit: strategyUnitOf(t),
      timeframe: timeframeOf(t),
      counterfactual: isCf,
      gateDecision: isCf ? (t.gateDecision && t.gateDecision !== 'allow' ? t.gateDecision : 'block_high_trend') : 'allow'
    });
  }
  const totals = aggregate(admitted);
  const allowRows = admitted.filter(t => !t.counterfactual);
  const cfRows = admitted.filter(t => t.counterfactual);
  /* L3：严格对齐前端 MarketStateUi 独立验证契约——按「币种 / 战法 / 周期 / 1h状态 / 方向 / 门控」独立达标，严禁跨战法或跨周期拼凑 n=30 */
  const byIndependentUnit = grouped(admitted, ['symbol', 'strategyUnit', 'timeframe', '1h_state', 'side', 'gateDecision']);
  const groups = {
    byIndependentUnit,
    bySymbolStrategySideState: byIndependentUnit,
    byGateDecisionState: grouped(admitted, ['gateDecision', '1h_state']),
    byStrategyState: grouped(admitted, ['strategy', '1h_state']),
    byStrategyArchetypeState: grouped(admitted, ['strategy', 'archetype', '1h_state'])
  };
  for (const gs of Object.values(groups)) verifyPartition(gs, totals);
  const readyIndependentGroups = byIndependentUnit.filter(g => !g.insufficientSample).length;
  return {
    mode: 'shadow-forward',
    freezeEpoch,
    independentUnit: 'symbol/strategy/timeframe/state/side',
    readyIndependentGroups,
    status: readyIndependentGroups > 0 ? 'descriptive-only' : 'collecting',
    ...totals,
    allow: aggregate(allowRows),
    counterfactual: aggregate(cfRows),
    rejected,
    records: admitted,
    groups
  };
}
function parseCsv(text) {
  const rows = [], row = []; let value = '', quote = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '"') { if (quote && text[i + 1] === '"') { value += '"'; i++; } else quote = !quote; }
    else if (!quote && (c === ',' || c === '\n')) { row.push(value); value = ''; if (c === '\n') { rows.push(row.splice(0)); } }
    else if (c !== '\r' || quote) value += c;
  }
  if (quote) fail('Unterminated CSV quote');
  if (value || row.length) { row.push(value); rows.push(row); }
  const headers = rows.shift();
  if (!headers || new Set(headers).size !== headers.length) fail('Invalid CSV header');
  const numeric = new Set(['signalIndex','signalTime','entry','signalClose','sl','tp1Price','tp2Price','r','filledAt','closedAt','exitIdx','fundingR','fundingFrac','grossR','exitPrice','remainingWeight','realizedR','costPaidFrac','fundingPaidFrac','unitRisk','tp1At']);
  const bool = new Set(['tp1','performanceEligible']);
  return rows.filter(r => r.length > 1).map(r => {
    if (r.length !== headers.length) fail('CSV column count mismatch');
    return Object.fromEntries(headers.map((k, i) => {
      let v = r[i];
      if (numeric.has(k)) { v = v === '' ? null : Number(v); if (v !== null && !finite(v)) fail('Invalid numeric CSV field ' + k); }
      if (bool.has(k)) { if (!['true','false',''].includes(v)) fail('Invalid boolean CSV field ' + k); v = v === '' ? null : v === 'true'; }
      return [k, v];
    }));
  });
}
function csv(trades) {
  const fields = [...new Set(trades.flatMap(t => Object.keys(t)))].filter(k => k !== 'state'); fields.push('state');
  const cell = x => { const s = x == null ? '' : typeof x === 'object' ? JSON.stringify(x) : String(x); return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };
  return fields.map(cell).join(',') + '\n' + trades.map(t => fields.map(k => cell(t[k])).join(',')).join('\n') + '\n';
}
function trackedRead(file, hashes) {
  const resolved = path.resolve(file), bytes = fs.readFileSync(resolved), digest = sha(bytes);
  if (hashes[resolved] && hashes[resolved] !== digest) fail('Input changed during read: ' + resolved);
  hashes[resolved] = digest;
  return bytes;
}
function checkUnchanged(hashes) {
  for (const [file, before] of Object.entries(hashes)) if (sha(fs.readFileSync(file)) !== before) fail('Input changed: ' + file);
  return true;
}
function loadInput(tradesPath, hashes) {
  let file = path.resolve(tradesPath);
  if (fs.statSync(file).isDirectory()) file = path.join(file, 'results.json');
  // JSON is authoritative; CSV companion is verified as a lossless primitive projection.
  const companion = path.join(path.dirname(file), 'results.json');
  const isCsv = path.extname(file).toLowerCase() === '.csv';
  if (isCsv && fs.existsSync(companion)) {
    const rows = parseCsv(trackedRead(file, hashes).toString());
    const results = JSON.parse(trackedRead(companion, hashes));
    if (rows.length !== results.trades.length) fail('CSV/JSON trade count differs');
    for (let i = 0; i < rows.length; i++) for (const [k, v] of Object.entries(rows[i])) assert.deepEqual(results.trades[i][k], v, 'CSV/JSON projection ' + i + '.' + k);
    return { file: companion, requestedFile: file, results, trades: results.trades, source: 'results.json (preferred; CSV projection verified)' };
  }
  const bytes = trackedRead(file, hashes);
  if (isCsv) return { file, requestedFile: file, results: null, trades: parseCsv(bytes.toString()), source: 'standalone CSV; no overall reference available' };
  const results = JSON.parse(bytes);
  if (!Array.isArray(results.trades)) fail('results.json.trades must be an array');
  return { file, requestedFile: file, results, trades: results.trades, source: 'results.json' };
}
function parseBars(raw, intervalMs, name) {
  if (!Array.isArray(raw) || !raw.length) fail('Missing bars: ' + name);
  return raw.map((k, i) => {
    const b = Array.isArray(k) ? { t: Number(k[0]), endT: Number(k[6]), o: Number(k[1]), h: Number(k[2]), l: Number(k[3]), c: Number(k[4]) } : { t: k.t, endT: k.endT, o: k.o, h: k.h, l: k.l, c: k.c };
    if (!Number.isSafeInteger(b.t) || b.t % intervalMs || b.endT !== b.t + intervalMs - 1) fail('Invalid inclusive bar duration: ' + name + ':' + i);
    if (![b.o,b.h,b.l,b.c].every(x => finite(x) && x > 0) || b.h < Math.max(b.o,b.c,b.l) || b.l > Math.min(b.o,b.c)) fail('Invalid OHLC: ' + name + ':' + i);
    const prevT = i ? (Array.isArray(raw[i - 1]) ? Number(raw[i - 1][0]) : raw[i - 1].t) : null;
    if (i && b.t - prevT !== intervalMs) fail('Duplicate/unordered/gapped bars: ' + name + ':' + i);
    return b;
  });
}
function loadData(dataDir, hashes, results, marketState) {
  const root = path.resolve(dataDir), manifestFile = path.join(root, 'manifest.json');
  const manifestBytes = trackedRead(manifestFile, hashes), manifestHash = sha(manifestBytes), m = JSON.parse(manifestBytes);
  if (results && results.source && results.source.manifestSha256 !== manifestHash) fail('Original results manifestSHA mismatch');
  if (!Array.isArray(m.errors) || m.errors.length) fail('Manifest has missing/error collection status');
  if (!Array.isArray(m.symbols) || !m.symbols.length || new Set(m.symbols).size !== m.symbols.length) fail('Invalid manifest symbols');
  if (!Array.isArray(m.files) || m.files.length !== m.symbols.length * 3) fail('Manifest must have 1h/4h/funding for every symbol');
  if (![m.warmupStart,m.startTime,m.endTime,m.serverTime].every(Number.isSafeInteger) || !(m.warmupStart < m.startTime && m.startTime < m.endTime && m.endTime <= m.serverTime)) fail('Invalid manifest time window');
  const datasets = {}, validation = [], records = new Map();
  for (const rec of m.files) {
    if (!rec || typeof rec.file !== 'string' || path.basename(rec.file) !== rec.file || records.has(rec.file)) fail('Invalid/duplicate manifest file');
    records.set(rec.file, rec);
  }
  for (const symbol of m.symbols) {
    if (typeof symbol !== 'string' || !/^[A-Z0-9]+$/.test(symbol)) fail('Invalid symbol');
    const dataset = {};
    for (const kind of ['1h','4h','funding']) {
      const name = symbol + '-' + kind + '.json', rec = records.get(name);
      if (!rec || rec.symbol !== symbol || rec.interval !== kind) fail('Missing/wrong manifest record ' + name);
      const bytes = trackedRead(path.join(root, name), hashes), raw = JSON.parse(bytes);
      if (sha(bytes) !== rec.sha256 || bytes.length !== rec.bytes || !Array.isArray(raw) || raw.length !== rec.count) fail('Manifest SHA/count/bytes mismatch ' + name);
      if (results && results.data && Array.isArray(results.data.coverage)) {
        const ref = results.data.coverage.find(x => x.file === name);
        if (!ref || ref.sha256 !== rec.sha256) fail('Original coverage SHA mismatch ' + name);
      }
      let first, last;
      if (kind !== 'funding') {
        const interval = kind === '1h' ? HOUR : 4 * HOUR;
        const bars = parseBars(raw, interval, name);
        first = bars[0].t; last = bars.at(-1).t;
        const expectedFirst = Math.ceil(m.warmupStart / interval) * interval;
        const expectedLast = Math.floor((m.endTime - interval + 1) / interval) * interval;
        if (first > expectedFirst || last < expectedLast) fail('Insufficient warmup/end coverage ' + name);
        const used = bars.filter(b => b.t >= Math.floor(m.warmupStart / interval) * interval && b.endT <= m.endTime);
        dataset[kind === '1h' ? 'ltfBars' : 'htfBars'] = used;
        dataset[kind === '1h' ? 'ltf' : 'htf'] = marketState.prepare(used, { intervalMs: interval });
      } else {
        first = raw[0].fundingTime; last = raw.at(-1).fundingTime;
        for (let i = 0; i < raw.length; i++) {
          const e = raw[i];
          if (!Number.isSafeInteger(e.fundingTime) || !finite(Number(e.fundingRate)) || e.fundingRate === null || e.fundingRate === '' || (i && e.fundingTime <= raw[i-1].fundingTime)) fail('Invalid/unordered funding ' + name);
        }
        const used = raw.filter(e => e.fundingTime >= m.startTime && e.fundingTime <= m.endTime), maxGap = 8 * HOUR + 1000;
        if (!used.length || used[0].fundingTime - m.startTime > maxGap || m.endTime - used.at(-1).fundingTime > maxGap || used.some((e,i) => i && e.fundingTime - used[i-1].fundingTime > maxGap)) fail('Funding gap >8h+1s ' + name);
      }
      if (first !== rec.firstTime || last !== rec.lastTime) fail('Manifest time extent mismatch ' + name);
      validation.push({ file: name, sha256: rec.sha256, count: raw.length, continuity: 'verified', firstTime: first, lastTime: last });
    }
    datasets[symbol] = dataset;
  }
  return { manifest: m, manifestSha256: manifestHash, datasets, validation };
}
function annotate(trades, datasets, marketState) {
  return trades.map(t => {
    if (Object.hasOwn(t, 'state')) fail('Historical input already has state; refusing overwrite');
    const d = datasets[t.symbol];
    if (!d || !Number.isSafeInteger(t.signalTime) || !Number.isSafeInteger(t.signalIndex)) fail('Missing symbol/signal timestamp/index: ' + t.id);
    const source = d.ltfBars[t.signalIndex];
    if (!source || source.endT !== t.signalTime) fail('signalTime must equal inclusive source endT: ' + t.id);
    const asOf = t.signalTime + 1;
    if (finite(t.filledAt) && t.filledAt < asOf) fail('Entry precedes observation: ' + t.id);
    const state = marketState.snapshot({ ltf: d.ltf, htf: d.htf, ltfIntervalMs: HOUR, htfIntervalMs: 4 * HOUR }, { asOf, mode: 'retrospective' });
    if (state.recordMode !== 'retrospective' || state.observedAt !== asOf) fail('State observation/mode mismatch');
    for (const [frame, ms] of [['ltf',HOUR],['htf',4*HOUR]]) {
      const s = state[frame];
      if (!s || s.intervalMs !== ms) fail('State interval mismatch');
      if (finite(s.closeTime) && !(s.closeTime < asOf)) fail('State contains unclosed/future bar');
      if (finite(s.availableAt) && s.availableAt > asOf) fail('State not yet available');
    }
    const enriched = { ...t, state }, { state: ignored, ...projection } = enriched;
    assert.deepEqual(projection, t, 'Historical trade changed: ' + t.id);
    return enriched;
  });
}
function coverage(trades, frame) {
  let unknown = 0; const reasons = {}, qualities = {}, states = {};
  for (const t of trades) {
    const s = t.state && t.state[frame], key = stateKey(t, frame);
    states[key] = (states[key] || 0) + 1;
    const quality = s && s.quality || 'missing'; qualities[quality] = (qualities[quality] || 0) + 1;
    if (!s || s.volatility === 'unknown' || s.efficiency === 'unknown' || key.includes('unknown')) {
      unknown++; const reason = s && s.reason || 'missing'; reasons[reason] = (reasons[reason] || 0) + 1;
    }
  }
  return { n: trades.length, known: trades.length - unknown, unknown,
    knownRate: trades.length ? (trades.length - unknown) / trades.length : null,
    unknownRate: trades.length ? unknown / trades.length : null, reasons, qualities, states };
}
const fmt = (x, n = 4) => finite(x) ? x.toFixed(n) : 'null';
const pct = x => finite(x) ? (100 * x).toFixed(2) + '%' : 'null';
function report(d) {
  const lines = ['# OI Radar 状态×战法只读历史诊断', '',
    '**模式：retrospective。以下544笔（或所选输入）来自原120天旧实验，不是新样本外、前向或实盘。**', '',
    '## 边界与复核', '',
    '- 仅复制历史交易并新增state；不重跑策略、不改变价格、方向、净R、手续费或资金费。',
    '- signalTime已逐笔核对为1h源K线inclusive endT；asOf=signalTime+1。1h/4h仅允许endT<asOf，绝不借用入场后或未来K线。',
    '- 使用原30天暖机；按manifest核对所有文件SHA、字节数、数量、连续性和时间覆盖，不合成数据。',
    '- PF基于已结净R；没有负R时为null；未结样本不进收益分母；n<30仅提示样本不足。',
    '- 0.12%成本已在原R中（0.08%手续费+0.04%假设滑点），funding已含历史mark；贡献表仅分解，不再次扣减。',
    '- 跨币样本相关，累计R不是可投资组合收益；不计算或宣称portfolio DD，不排名最佳战法、不推荐过滤。',
    '', '输入读取前后SHA未变：' + (d.metadata.inputFilesUnchanged ? '通过' : '未通过'),
    '状态版本：`' + d.metadata.stateVersion + '`；状态代码SHA256：`' + d.metadata.stateCodeSha256 + '`',
    'manifest SHA256：`' + d.metadata.manifestSha256 + '`',
    '', '## 两组旧实验总量复算', '',
    '| 战法 | n/已结 | 净胜率 | mean净R | 总净R | PF | grossR | 成本R | fundingR | 原overall一致 |',
    '|---|---:|---:|---:|---:|---:|---:|---:|---:|---|'];
  for (const g of d.groups.byStrategy) lines.push('| ' + [g.strategy, g.n+'/'+g.closed, pct(g.netWinRate), fmt(g.meanR), fmt(g.totalR), fmt(g.pf), fmt(g.contributions.grossR), fmt(g.contributions.costR), fmt(g.contributions.fundingR), d.originalOverallVerification[g.strategy]?.matched ? '通过' : '无参考'].join(' | ') + ' |');
  lines.push('', '## 状态覆盖', '', '| 周期 | n | 已知 | unknown | 覆盖率 |', '|---|---:|---:|---:|---:|');
  for (const [frame, c] of Object.entries(d.coverage)) lines.push('| '+[frame,c.n,c.known,c.unknown,pct(c.knownRate)].join(' | ')+' |');
  lines.push('', '## 分组规模与样本不足', '', '| 视图 | 分组数 | 已结n<30分组 |', '|---|---:|---:|');
  for (const [name, gs] of Object.entries(d.groups)) lines.push('| '+[name,gs.length,gs.filter(g=>g.insufficientSample).length].join(' | ')+' |');
  lines.push('', '## 战法×archetype×1h状态（按名称排序，非收益排名）', '',
    '| 战法 | archetype | 1h状态 | n | 净胜率 | mean净R | PF | 成本R | fundingR | 样本提示 |',
    '|---|---|---|---:|---:|---:|---:|---:|---:|---|');
  for (const g of d.groups.byStrategyArchetypeState) lines.push('| '+[g.strategy,g.archetype,g['1h_state'],g.n,pct(g.netWinRate),fmt(g.meanR),fmt(g.pf),fmt(g.contributions.costR),fmt(g.contributions.fundingR),g.insufficientSample?'n<30':'仅描述'].join(' | ')+' |');
  lines.push('', '## 方向和币种（均为原策略统计，不附加交易门槛）', '');
  for (const name of ['bySide','bySymbol']) {
    lines.push('### '+name, '', '| 战法 | '+(name==='bySide'?'方向':'币种')+' | n | 净胜率 | mean净R | PF | 成本R | fundingR |', '|---|---|---:|---:|---:|---:|---:|---:|');
    for (const g of d.groups[name]) lines.push('| '+[g.strategy,g.side||g.symbol,g.n,pct(g.netWinRate),fmt(g.meanR),fmt(g.pf),fmt(g.contributions.costR),fmt(g.contributions.fundingR)].join(' | ')+' |');
    lines.push('');
  }
  lines.push('## 前向隔离', '');
  const fut = d.future || { n: 0, closed: 0, freezeEpoch: null, status: 'collecting' };
  if (fut.freezeEpoch != null || fut.n > 0) {
    const epochIso = finite(fut.freezeEpoch) ? new Date(fut.freezeEpoch).toISOString() : 'null';
    const allowN = fut.allow ? `${fut.allow.n}/${fut.allow.closed}` : '0/0';
    const cfN = fut.counterfactual ? `${fut.counterfactual.n}/${fut.counterfactual.closed}` : '0/0';
    lines.push(
      `shadow-forward新样本：${fut.n}（已结 ${fut.closed}，未结 ${fut.unresolved || 0}）；冻结epoch：\`${fut.freezeEpoch}\`（${epochIso}）；状态：${fut.status}；独立达标组数(n≥30)：${fut.readyIndependentGroups || 0}（独立单位：\`${fut.independentUnit || 'symbol/strategy/timeframe/state/side'}\`）。`,
      `- 放行队列（n/已结）：${allowN}；门控反事实队列（n/已结）：${cfN}；拒收统计：\`${JSON.stringify(fut.rejected || {})}\`；来源：\`${fut.source || 'inline'}\`（证据级别：\`${fut.evidence || 'unspecified'}\`）。`
    );
    const unitRows = fut.groups && Array.isArray(fut.groups.byIndependentUnit) ? fut.groups.byIndependentUnit : [];
    if (unitRows.length) {
      lines.push('', '| 币种 | 战法 | 周期 | 1h状态 | 方向 | 门控 | n/已结 | 净胜率 | mean净R | PF | 样本提示 |',
        '|---|---|---|---|---|---|---:|---:|---:|---:|---|');
      for (const g of unitRows) {
        lines.push('| ' + [g.symbol, g.strategyUnit, g.timeframe, g['1h_state'], g.side, g.gateDecision, g.n + '/' + g.closed, pct(g.netWinRate), fmt(g.meanR), fmt(g.pf), g.insufficientSample ? 'n<30' : '仅描述'].join(' | ') + ' |');
      }
    }
  } else {
    lines.push('shadow-forward新样本：0；状态：collecting / 收集中。未提供冻结epoch与独立新记录，回顾交易从不转入前向。纯函数仅接收明确shadow-forward且observedAt与entry时间均严格晚于显式冻结epoch的记录。');
  }
  lines.push('',
    '## 限制', '', '原120天及first60/last60拆分均只属回顾诊断。固定12币有选择/幸存者偏差；1h OHLC无法验证真实逐笔成交、盘口、滑点及同柱顺序；费用为原假设；多分组与小样本差异不构成可推广优势。', '',
    '完整精度、4h及交叉方向/币种统计见diagnostics.json；附标CSV保留全部原字段（execution等嵌套字段以JSON编码）。', '');
  return lines.join('\n');
}
function run({ dataDir, tradesPath, outputDir, forwardPath, freezeEpoch }) {
  const hashes = {}, stateFile = path.resolve(__dirname, '..', 'market-state.js');
  const codeBytes = fs.readFileSync(stateFile), codeHash = sha(codeBytes);
  delete require.cache[require.resolve(stateFile)];
  const marketState = require(stateFile);
  if (!marketState.VERSION || !marketState.PARAMETERS || typeof marketState.prepare !== 'function' || typeof marketState.snapshot !== 'function') fail('MarketState interface not ready');
  const input = loadInput(tradesPath, hashes), original = JSON.stringify(input.trades);
  const companionCsv = path.join(path.dirname(input.file), 'trades.csv');
  if (path.extname(input.file) === '.json' && fs.existsSync(companionCsv)) {
    const rows = parseCsv(trackedRead(companionCsv, hashes).toString());
    if (rows.length !== input.trades.length) fail('Companion CSV count differs');
    for (let i=0;i<rows.length;i++) for (const [k,v] of Object.entries(rows[i])) assert.deepEqual(input.trades[i][k],v,'Companion CSV projection '+i+'.'+k);
  }
  const data = loadData(dataDir, hashes, input.results, marketState);
  const trades = annotate(input.trades, data.datasets, marketState);
  assert.equal(JSON.stringify(input.trades), original, 'Input objects mutated');
  const overall = aggregate(trades);
  const originalOverallVerification = input.results ? verifyOverall(trades, input.results.strategies) : {};
  const dimensions = { byStrategy:['strategy'], byStrategyArchetypeState:['strategy','archetype','1h_state'],
    byState1h:['strategy','1h_state'], byState4h:['strategy','4h_state'], bySide:['strategy','side'],
    bySymbol:['strategy','symbol'], byArchetype:['strategy','archetype'], bySideState:['strategy','side','1h_state'],
    bySymbolState:['strategy','symbol','1h_state'] };
  const groups = Object.fromEntries(Object.entries(dimensions).map(([name,dims])=>[name,grouped(trades,dims)]));
  for (const gs of Object.values(groups)) verifyPartition(gs, overall);
  const inputFilesUnchanged = checkUnchanged(hashes);
  if (sha(fs.readFileSync(stateFile)) !== codeHash) fail('State code changed during diagnostic; rerun after module freeze');
  let future = {mode:'shadow-forward',freezeEpoch:null,n:0,closed:0,status:'collecting',reason:'No separate new records supplied; explicit persisted freeze epoch required; historical rows excluded'};
  if (forwardPath) {
    const payload = JSON.parse(trackedRead(forwardPath, hashes).toString());
    if (!payload || payload.mode !== 'shadow-forward' || !Array.isArray(payload.records)) fail('Forward export must be shadow-forward with records[]');
    const epoch = freezeEpoch === undefined ? payload.freezeEpoch : freezeEpoch;
    if (freezeEpoch !== undefined && payload.freezeEpoch !== undefined && freezeEpoch !== payload.freezeEpoch) fail('Forward freeze epoch mismatch');
    const cfRows = Array.isArray(payload.counterfactualRecords)
      ? payload.counterfactualRecords
      : (Array.isArray(payload.counterfactual) ? payload.counterfactual : []);
    future = { ...futureCohort(payload.records, { freezeEpoch: epoch, counterfactualRecords: cfRows }),
      source: path.basename(forwardPath), evidence: payload.evidence || 'unspecified' };
  }
  const diagnostic = { schemaVersion:1, version:VERSION, mode:'retrospective',
    metadata:{ mode:'retrospective', generatedAt:new Date().toISOString(), stateVersion:marketState.VERSION,
      stateParameters:marketState.PARAMETERS, stateCodeSha256:codeHash, diagnosticsCodeSha256:sha(fs.readFileSync(__filename)),
      manifestSha256:data.manifestSha256, inputHashes:hashes, inputFilesUnchanged, originalProjectionUnchanged:true,
      source:input.source, sourceResultsVersion:input.results && input.results.version,
      signalTimeMeaning:'inclusive 1h source bar endT, verified against signalIndex; observation=signalTime+1; closed endT<asOf',
      dataset:{symbols:data.manifest.symbols,days:data.manifest.days,warmupDays:data.manifest.warmupDays,startTime:data.manifest.startTime,endTime:data.manifest.endTime},
      validation:data.validation, groupOrder:'lexical, never performance rank' },
    overall, originalOverallVerification, groupPartitionsVerified:true, groups,
    coverage:{'1h':coverage(trades,'ltf'),'4h':coverage(trades,'htf')},
    future,
    warnings:['Retrospective only; original 120-day experiment is not new out-of-sample or forward evidence.',
      'Correlated cross-symbol trades; summed R is not portfolio return or portfolio drawdown.',
      'n<30 groups are insufficient; no strategy ranking, state filters or changed thresholds.',
      ...(data.manifest.warnings||[]), ...(input.results?.warnings||[])] };
  const out = path.resolve(outputDir);
  for (const name of ['diagnostics.json','trades-with-state.csv','report.md']) if (hashes[path.join(out,name)]) fail('Output would overwrite an input');
  fs.mkdirSync(out,{recursive:true});
  fs.writeFileSync(path.join(out,'diagnostics.json'),JSON.stringify(diagnostic,null,2)+'\n');
  fs.writeFileSync(path.join(out,'trades-with-state.csv'),csv(trades));
  fs.writeFileSync(path.join(out,'report.md'),report(diagnostic));
  checkUnchanged(hashes);
  return diagnostic;
}
function main(args) {
  const opts = {};
  for (let i=0;i<args.length;i+=2) {
    if (!['--data','--trades','--output','--forward','--freeze-epoch'].includes(args[i]) || !args[i+1]) fail('Usage: node tools/market-state-diagnostics.js --data <dir> --trades <results.json|CSV> --output <dir> [--forward <export.json> --freeze-epoch <ms>]');
    if (opts[args[i]]) fail('Duplicate argument '+args[i]); opts[args[i]]=args[i+1];
  }
  if (!opts['--data'] || !opts['--trades'] || !opts['--output']) fail('Required: --data --trades --output');
  let freezeEpoch;
  if (opts['--freeze-epoch'] !== undefined) { freezeEpoch = Number(opts['--freeze-epoch']); if (!Number.isSafeInteger(freezeEpoch) || freezeEpoch <= 0) fail('Invalid --freeze-epoch'); }
  const d=run({dataDir:opts['--data'],tradesPath:opts['--trades'],outputDir:opts['--output'],forwardPath:opts['--forward'],freezeEpoch});
  console.log(JSON.stringify({mode:d.mode,totals:d.groups.byStrategy,coverage:d.coverage,
    groups:Object.fromEntries(Object.entries(d.groups).map(([k,gs])=>[k,{n:gs.length,insufficient:gs.filter(g=>g.insufficientSample).length}])),
    originalOverallMatched:Object.values(d.originalOverallVerification).every(x=>x.matched),inputFilesUnchanged:d.metadata.inputFilesUnchanged,future:{n:d.future.n,closed:d.future.closed,status:d.future.status,rejected:d.future.rejected}},null,2));
}
module.exports={VERSION,aggregate,grouped,verifyPartition,verifyOverall,futureCohort,parseCsv,csv,parseBars,annotate,coverage,report,run};
if(require.main===module){try{main(process.argv.slice(2));}catch(e){console.error('Diagnostic failed: '+e.message);process.exitCode=1;}}
