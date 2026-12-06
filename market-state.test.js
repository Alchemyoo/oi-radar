'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const M = require('./market-state');
const Core = require('./smc');
const H = 3600000;
function bars(n = 360, ms = H, price = i => 100 + i * .08 + Math.sin(i * .43) * .9) {
  return Array.from({ length: n }, (_, i) => { const c = price(i), w = .4 + (i % 19) * .045;
    return { t: i * ms, endT: (i + 1) * ms - 1, o: c, h: c + w, l: c - w, c }; });
}
const at = (b, i = b.length - 1) => M.at(b, i, { intervalMs: H, asOf: b[i].endT + 1 });
const near = (a, b, tol = 1e-12) => assert.ok(Math.abs(a - b) <= tol * Math.max(1, Math.abs(a), Math.abs(b)), `${a} != ${b}`);
function unknown(s, reason) {
  assert.equal(s.quality, 'unknown'); assert.equal(s.key, 'unknown');
  for (const k of ['volatility', 'efficiency', 'direction']) assert.equal(s[k], 'unknown');
  assert.equal(s.version, M.VERSION); assert.equal(s.parameters, M.PARAMETERS);
  assert.ok(Object.hasOwn(s, 'observedAt')); assert.ok(Object.hasOwn(s, 'closeTime'));
  if (reason) assert.equal(s.reason, reason);
  for (const v of Object.values(s.features)) assert.ok(v === null || Number.isFinite(v));
}

test('fixed version, parameters and eight-feature contract are immutable', () => {
  assert.equal(M.PARAMETERS.atrPeriod, 14); assert.equal(M.PARAMETERS.atrHistory, 100);
  assert.deepEqual(M.PARAMETERS.quantiles, [1 / 3, 2 / 3]);
  assert.equal(M.PARAMETERS.vhfPeriod, 28); assert.equal(M.PARAMETERS.vhfThreshold, .30);
  assert.equal(M.PARAMETERS.erPeriod, 16); assert.equal(M.PARAMETERS.adxPeriod, 14);
  assert.equal(M.PARAMETERS.diagnosticOnly, true);
  assert.ok(Object.isFrozen(M)); assert.ok(Object.isFrozen(M.PARAMETERS.quantiles));
  assert.deepEqual(Object.keys(at(bars()).features), ['atrPct', 'vhf', 'er', 'adx', 'ema20', 'ema50', 'qLow', 'qHigh']);
});
test('CommonJS core exports existing indicator operators unchanged', () => {
  assert.equal(typeof Core.wilderAtr, 'function'); assert.equal(typeof Core.adx, 'function'); assert.equal(typeof Core.ema, 'function');
  assert.equal(Core.wilderAtr([{h:102,l:98,c:100}],14)[0], 4);
});
test('browser global works with lexical SmcCore and no module/DOM/network', () => {
  const context = vm.createContext({});
  vm.runInContext(fs.readFileSync(require.resolve('./smc'), 'utf8'), context);
  vm.runInContext(fs.readFileSync(require.resolve('./market-state'), 'utf8'), context);
  assert.equal(context.MarketState.VERSION, M.VERSION);
  assert.deepEqual(JSON.parse(JSON.stringify(context.MarketState.at(bars(), 160, {intervalMs:H,asOf:161*H}))), at(bars(),160));
});
test('missing browser core is an unknown passive result, not a throw', () => {
  const context = vm.createContext({});
  vm.runInContext(fs.readFileSync(require.resolve('./market-state'), 'utf8'), context);
  assert.equal(context.MarketState.at(bars(),160,{intervalMs:H,asOf:161*H}).reason, 'smc-unavailable');
});
test('raw and prepared at/atTime agree, and preparation does not mutate input', () => {
  const b=bars(), before=JSON.stringify(b), p=M.prepare(b,{intervalMs:H}), asOf=301*H;
  const expected=M.at(b,300,{intervalMs:H,asOf});
  assert.deepEqual(M.at(p,300,{asOf}),expected); assert.deepEqual(M.atTime(p,asOf),expected);
  assert.deepEqual(M.atTime(b,asOf,{intervalMs:H}),expected); assert.equal(JSON.stringify(b),before);
  assert.ok(Object.isFrozen(p)); assert.ok(Object.isFrozen(p.bars)); assert.ok(Object.isFrozen(p.bars[0]));
  assert.ok(Object.isFrozen(p.states[300].features)); assert.ok(Object.isFrozen(p.states[300].source));
  b[300].c=999; assert.deepEqual(M.atTime(p,asOf),expected);
  assert.throws(()=>{p.bars[300].c=999;},TypeError);
});
test('every prefix is invariant including core ADX length-dependent warmup', () => {
  const b=bars(180), p=M.prepare(b,{intervalMs:H});
  for(let n=1;n<=180;n++) assert.deepEqual(at(b.slice(0,n)),M.at(p,n-1,{asOf:n*H}), 'prefix '+n);
  assert.equal(M.at(p,28,{asOf:29*H}).features.adx,null);
  assert.ok(Number.isFinite(M.at(p,29,{asOf:30*H}).features.adx));
});
test('future appended bars never change any earlier observation', () => {
  const b=bars(380), short=M.prepare(b.slice(0,220),{intervalMs:H}), full=M.prepare(b,{intervalMs:H});
  for(let i=0;i<220;i++) assert.deepEqual(M.at(full,i,{asOf:(i+1)*H}),M.at(short,i,{asOf:(i+1)*H}));
});
test('future price perturbations and future invalid/gap/duplicates do not leak backwards', () => {
  const b=bars(360), i=170, expected=at(b,i);
  const changed=b.map((x,j)=>j<=i?x:{...x,o:x.o*7,h:x.h*7,l:x.l*7,c:x.c*7});
  changed[230]={...changed[230],c:NaN}; changed.splice(270,1); changed.splice(300,0,{...changed[299]});
  assert.deepEqual(at(changed,i),expected);
  assert.deepEqual(M.atTime(M.prepare(changed,{intervalMs:H}),(i+1)*H),expected);
});
test('raw lookup does not even read unclosed future OHLC', () => {
  const b=bars(190), i=170;
  Object.defineProperty(b[171],'c',{get(){throw new Error('future OHLC read');}});
  assert.equal(M.atTime(b,171*H,{intervalMs:H}).quality,'ok');
  assert.equal(M.at(b,i,{intervalMs:H,asOf:171*H}).quality,'ok');
});
test('inclusive end requires strict endT < asOf; availability is endT+1', () => {
  const b=bars(), p=M.prepare(b,{intervalMs:H}), end=b[200].endT;
  assert.equal(M.atTime(p,end).closeTime,b[199].endT);
  assert.equal(M.atTime(p,end+1).closeTime,end); assert.equal(M.atTime(p,end+1).availableAt,end+1);
  unknown(M.at(p,200,{asOf:end}),'not-closed'); assert.equal(M.at(p,200,{asOf:end}).closeTime,null);
  unknown(M.atTime(p,0),'no-closed-bar');
});
test('HTF uses its own most recent closed bar, never the forming 4h bar', () => {
  const ltf=bars(700),htf=bars(175,4*H),asOf=650*H;
  const s=M.snapshot({ltf,htf,ltfIntervalMs:H,htfIntervalMs:4*H},{asOf});
  assert.equal(s.observedAt,asOf); assert.equal(s.recordMode,'shadow-forward');
  assert.equal(s.ltf.closeTime,650*H-1); assert.equal(s.htf.closeTime,648*H-1);
  assert.equal(s.htf.intervalMs,4*H); assert.equal(s.htf.observedAt,asOf); assert.equal(s.htf.quality,'ok');
  const future=htf.map((b,i)=>i>=162?{...b,c:b.c*4,o:b.o*4,h:b.h*4,l:b.l*4}:b);
  assert.deepEqual(M.snapshot({ltf,htf:future,ltfIntervalMs:H,htfIntervalMs:4*H},{asOf}),s);
});
test('snapshot frame independence and explicit retrospective mode', () => {
  const b=bars(), asOf=300*H;
  const s=M.snapshot({ltf:b,htf:[],ltfIntervalMs:H,htfIntervalMs:4*H},{asOf,mode:'retrospective'});
  assert.deepEqual(Object.keys(s),['version','observedAt','recordMode','ltf','htf']);
  assert.equal(s.recordMode,'retrospective'); assert.equal(s.ltf.quality,'ok'); unknown(s.htf,'missing-data');
  assert.equal(s.htf.observedAt,asOf); assert.equal(s.version,M.VERSION);
});
test('ATR14 borrows SmcCore, 100 preceding valid ATR percentages and linear quantiles', () => {
  const b=bars(),i=250,s=at(b,i),a=Core.wilderAtr(b,14);
  const hist=a.slice(i-100,i).map((v,j)=>v/b[i-100+j].c*100).sort((x,y)=>x-y);
  const q=f=>{const p=99*f,l=Math.floor(p),h=Math.ceil(p);return hist[l]+(hist[h]-hist[l])*(p-l);};
  near(s.features.atrPct,a[i]/b[i].c*100); near(s.features.qLow,q(1/3)); near(s.features.qHigh,q(2/3));
  assert.equal(s.source.atrHistoryCount,100); assert.equal(s.source.thresholdLastCloseTime,b[i-1].endT);
  const shocked=b.map((x,j)=>j===i?{...x,h:x.h+500}:x),z=at(shocked,i);
  assert.equal(z.features.qLow,s.features.qLow); assert.equal(z.features.qHigh,s.features.qHigh);
  assert.ok(z.features.atrPct>s.features.atrPct); assert.equal(z.volatility,'high');
});
test('warmup starts exactly at 114 bars, early seeds are never threshold observations', () => {
  const b=bars(114); unknown(at(b,112),'warmup'); assert.equal(at(b,113).quality,'ok');
  const s=at(b,112); assert.equal(s.features.qLow,null); assert.equal(s.features.qHigh,null);
  unknown(at(b,12),'warmup'); assert.equal(at(b,12).features.atrPct,null);
  assert.ok(Number.isFinite(at(b,13).features.atrPct));
});
test('VHF28 spans last 28 closes and uses 28 changes requiring 29 closes', () => {
  const b=bars(29,H,i=>i===0?1000:100+i);
  assert.equal(at(b,27).features.vhf,null);
  const s=at(b,28); near(s.features.vhf,27/926); near(s.features.er,1);
});
test('ER16, ADX14 and EMA20/50 match existing core without gating efficiency', () => {
  const b=bars(),i=280,s=at(b,i),c=b.map(x=>x.c);
  near(s.features.ema20,Core.ema(c,20)[i]); near(s.features.ema50,Core.ema(c,50)[i]); near(s.features.adx,Core.adx(b,14)[i]);
  let sum=0;for(let j=i-15;j<=i;j++)sum+=Math.abs(c[j]-c[j-1]); near(s.features.er,Math.abs(c[i]-c[i-16])/sum);
  const wide=b.map((x,j)=>({...x,h:x.h+20+10*Math.sin(j),l:x.l-20-10*Math.cos(j)}));
  const s2=at(wide,i); assert.equal(s2.features.vhf,s.features.vhf); assert.equal(s2.efficiency,s.efficiency);
  assert.notEqual(s2.features.adx,s.features.adx);
});
test('ER zero-denominator can be null while VHF classification remains available', () => {
  const b=bars(160,H,i=>i<140?100+i*.02:105);
  const s=at(b,159); assert.equal(s.quality,'ok'); assert.equal(s.features.er,null);
  assert.ok(Number.isFinite(s.features.vhf));
});
test('fixed VHF .30 is diagnostic: monotonic versus oscillating closes', () => {
  const trend=at(bars(160,H,i=>100+i*.1)), range=at(bars(160,H,i=>100+(i%2?1:-1)));
  assert.equal(trend.efficiency,'trend'); near(trend.features.vhf,27/28);
  assert.equal(range.efficiency,'range'); near(range.features.vhf,1/28);
  assert.equal(trend.label,({low:'低波',mid:'中波',high:'高波'})[trend.volatility]+'/趋势效率高');
  assert.equal(range.label,({low:'低波',mid:'中波',high:'高波'})[range.volatility]+'/趋势效率低');
});
test('direction is a strict close/EMA20/EMA50 ordering; ties and disagreement are mixed', () => {
  assert.equal(at(bars(180,H,i=>100+i*.1)).direction,'bull');
  assert.equal(at(bars(180,H,i=>200-i*.1)).direction,'bear');
  const b=bars(180,H,i=>100+i*.1); b[179]={...b[179],o:115,c:115,h:120,l:114};
  assert.equal(at(b).direction,'mixed');
});
test('collapsed quantiles have deterministic mid equality, low below and high above', () => {
  const b=bars(150,H,()=>100).map(x=>({...x,h:102,l:98})); b[100]={...b[100],c:101};
  const mid=at(b,120); assert.equal(mid.features.qLow,4); assert.equal(mid.features.qHigh,4);
  assert.equal(mid.features.atrPct,4); assert.equal(mid.volatility,'mid'); assert.equal(mid.quality,'ok');
  for(const [c,v] of [[101,'low'],[99,'high']]) {
    const x=b.map((k,j)=>j===120?{...k,c}:k); const s=at(x,120);
    assert.equal(s.features.qLow,4); assert.equal(s.features.qHigh,4); assert.equal(s.volatility,v);
  }
});
test('constant OHLC zero movement never masquerades as a trend or fake ADX default', () => {
  const b=bars(180,H,()=>100).map(x=>({...x,h:100,l:100})),s=at(b);
  unknown(s,'zero-vhf-denominator'); assert.equal(s.features.atrPct,0);
  assert.equal(s.features.vhf,null); assert.equal(s.features.er,null); assert.equal(s.features.adx,0);
  assert.equal(s.features.qLow,0); assert.equal(s.features.qHigh,0);
});
test('constant closes with genuine range still have undefined efficiency, not VHF=0', () => {
  const b=bars(180,H,()=>100).map(x=>({...x,h:101,l:99})),s=at(b);
  unknown(s,'zero-vhf-denominator'); assert.equal(s.features.atrPct,2); assert.equal(s.features.vhf,null);
});
for(const [name,patch] of [['zero',{o:0,h:0,l:0,c:0}],['negative',{c:-1}],['nan',{c:NaN}],['infinity',{h:Infinity}],['string',{c:'100'}],['inverted-range',{h:1}],['bad-end',{endT:151*H}],['missing-close',{c:undefined}]]) {
  test('invalid '+name+' bar is unknown without zero substitution',()=>{
    const b=bars(180); b[150]={...b[150],...patch}; const s=M.at(b,150,{intervalMs:H,asOf:152*H});
    unknown(s,'invalid-bar'); for(const v of Object.values(s.features))assert.equal(v,null);
    assert.deepEqual(at(b,149),at(bars(180),149)); unknown(at(b,151),'warmup');
  });
}
test('gap and duplicate/out-of-order are disclosed and require a fresh contiguous warmup', () => {
  const b=bars(400),g=b.slice();g.splice(150,1); unknown(at(g,150),'gap');unknown(at(g,200),'warmup');assert.equal(at(g,264).quality,'ok');
  const d=b.slice();d.splice(150,0,{...b[149]});unknown(at(d,150),'duplicate');unknown(at(d,200),'warmup');assert.equal(at(d,264).quality,'ok');
  const o=b.slice();o[150]={...b[140]};unknown(at(o,150),'out-of-order');unknown(at(o,151),'gap');
});
test('very large finite inputs produce unknown instead of nonfinite serialized features', () => {
  const b=bars(180,H,()=>1e308).map(x=>({...x,h:1.2e308,l:.8e308}));const s=at(b);
  unknown(s);for(const v of Object.values(s.features))assert.ok(v===null||Number.isFinite(v));
  assert.doesNotThrow(()=>JSON.stringify(s));
});
test('400/600/800-bar warmup windows converge numerically without fitting full samples', () => {
  const b=bars(1000),last=999,reference=at(b,last);
  for(const length of [400,600,800]) {
    const window=b.slice(-length),s=at(window);
    assert.equal(s.quality,'ok'); assert.equal(s.key,reference.key); assert.equal(s.direction,reference.direction);
    for(const k of Object.keys(s.features))near(s.features[k],reference.features[k],3e-7);
    assert.equal(s.closeTime,reference.closeTime); assert.equal(s.availableAt,reference.availableAt);
  }
});
test('unknown inputs/options retain version and observation time and never throw', () => {
  const asOf=300*H;
  for(const input of [null,undefined,{},[],[null]]) { const s=M.atTime(input,asOf,{intervalMs:H});unknown(s);assert.equal(s.observedAt,asOf); }
  unknown(M.at(bars(),-1,{intervalMs:H,asOf}),'invalid-index');
  unknown(M.at(bars(),999,{intervalMs:H,asOf}),'invalid-index');
  unknown(M.atTime(bars(),NaN,{intervalMs:H}),'invalid-asof');
  unknown(M.atTime(bars(),asOf,{intervalMs:0}),'invalid-interval');
  unknown(M.atTime(M.prepare(bars(),{intervalMs:H}),asOf,{intervalMs:4*H}),'interval-mismatch');
  assert.doesNotThrow(()=>M.prepare(null)); assert.doesNotThrow(()=>M.snapshot(null,{asOf}));
});
test('format is descriptive, safely handles unknown and does not mutate snapshots', () => {
  const s=M.snapshot({ltf:bars(),htf:[],ltfIntervalMs:H,htfIntervalMs:4*H},{asOf:300*H}),json=JSON.stringify(s);
  assert.equal(M.format(null),'状态未知'); assert.equal(M.format(s.htf),'状态未知');
  assert.equal(M.format(s.ltf),s.ltf.label);assert.equal(M.format(s),'1h '+s.ltf.label+' · 4h 状态未知');
  assert.equal(JSON.stringify(s),json);
});
test('exact VHF .30 boundary is high efficiency; a lower value is range', () => {
  const b=bars(121,H,i=>i===94||i===96?103:i>=97?102:100);
  const s=at(b); assert.equal(s.features.vhf,.30); assert.equal(s.efficiency,'trend');
  const low=b.map((x,j)=>j===120?{...x,c:101.999}:x);
  assert.ok(at(low).features.vhf<.30); assert.equal(at(low).efficiency,'range');
});
test('sparse or throwing future bars remain local unknowns, without poisoning prepared past', () => {
  for(const kind of ['sparse','throwing']) {
    const b=bars(220),baseline=at(b,160);
    if(kind==='sparse') delete b[190];
    else Object.defineProperty(b[190],'c',{get(){throw new Error('bad future bar');}});
    const p=M.prepare(b,{intervalMs:H}); assert.deepEqual(M.atTime(p,161*H),baseline);
    unknown(M.at(p,190,{asOf:191*H}),'invalid-bar');
  }
});
test('browser core can arrive after MarketState without changing browser algorithms', () => {
  const context=vm.createContext({});
  vm.runInContext(fs.readFileSync(require.resolve('./market-state'),'utf8'),context);
  assert.equal(context.MarketState.at(bars(),160,{intervalMs:H,asOf:161*H}).quality,'unknown');
  vm.runInContext(fs.readFileSync(require.resolve('./smc'),'utf8'),context);
  assert.equal(context.MarketState.at(bars(),160,{intervalMs:H,asOf:161*H}).quality,'ok');
});
