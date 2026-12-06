'use strict';
const test=require('node:test'),a=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm');
const src=fs.readFileSync(__dirname+'/decision.js','utf8');
function host(extra={}){
 const storage=new Map(),el={innerHTML:'',querySelectorAll:()=>[]};
 const c=vm.createContext({console,Date,Map,Set,Promise,Math,Number,JSON,setTimeout,clearTimeout,setInterval,clearInterval,
  SmcCore:{ema:x=>x.slice(),wilderAtr:()=>[],rsi:()=>[],adx:()=>[]},
  localStorage:{getItem:k=>storage.get(k)||null,setItem:(k,v)=>storage.set(k,v)},
  $:s=>s==='#decideHost'?el:null,document:{hidden:false},navigator:{},
  API:'https://api.test',clsP:()=>'',toast:()=>{},
  pool:async(xs,n,f)=>Promise.all(xs.map(f)),jget:async()=>{throw Error('offline')},...extra});
 vm.runInContext(src.replace('  root.DECIDE=DECIDE;',`  root.__test={ledgerSummary,decideRender,loadBenchmarks,evaluateCandidate,decideScan,gatherUniverse,decisionGet,trackPlanInLedger,
 setEvaluate:fn=>{evaluateCandidate=fn},setBenchLoader:fn=>{loadBenchmarks=fn},setUniverse:fn=>{gatherUniverse=fn}};\n  root.DECIDE=DECIDE;`),c);
 return {c,el,t:c.__test,s:c.DECIDE};
}
test('empty forward ledger makes no fixed performance claim and places controls first',()=>{
 const h=host();h.t.decideRender();
 a.match(h.el.innerHTML,/影子验证 0\/30/);a.match(h.el.innerHTML,/未完成前向验证/);
 a.doesNotMatch(h.el.innerHTML,/胜率82|稳定盈利|74%\+|前向验证门禁/);
 a.ok(h.el.innerHTML.indexOf('dc-controls')<h.el.innerHTML.indexOf('dc-ledger'));
 a.doesNotMatch(h.el.innerHTML,/<details class="card dc-ledger" open/);
});
test('legacy and incomplete records do not certify forward validation; no fake 9.9 PF',()=>{
 const h=host();h.s.ledger=[
 {status:'tp2_win',realizedR:.5,riskScale:1},
 {status:'tp2_win',realizedR:1,riskScale:.5,replayVersion:1,auditComplete:true},
 {status:'sl_loss',realizedR:-1,replayVersion:1,auditComplete:false}
 ];const sum=h.t.ledgerSummary();a.equal(sum.closedCnt,1);a.equal(sum.verifiedCnt,1);a.equal(sum.legacyCnt,2);a.equal(sum.totR,.5);
 h.s.ledger=h.s.ledger.slice(0,2);a.equal(h.t.ledgerSummary().pf,null);
});
test('failed benchmark is unknown, never both bullish and bearish',async()=>{
 const h=host();await h.t.loadBenchmarks();
 for(const b of Object.values(h.s.benchData)){a.equal(b.usable,false);a.equal(b.bull,false);a.equal(b.bear,false)}
 const r=await h.t.evaluateCandidate({isStock:false});a.equal(r.dataError,'基准数据不可用');
});
test('duplicate benchmark/candidate request is one request within scan',async()=>{
 let calls=0,resolve;const h=host({jget:()=>{calls++;return new Promise(r=>resolve=r)}});
 const one=h.t.decisionGet('x',1000),two=h.t.decisionGet('x',1000);a.equal(one,two);a.equal(calls,1);
 resolve([1]);await one;a.equal(await h.t.decisionGet('x',1000),await two);
});
test('rejected request can retry instead of poisoning cache',async()=>{
 let calls=0;const h=host({jget:async()=>{if(++calls===1)throw Error('transient');return [1]}});
 await a.rejects(h.t.decisionGet('x'));await h.t.decisionGet('x');a.equal(calls,2);
});
test('scan separately reports transport failures and strategy rejection',async()=>{
 const h=host();h.t.setUniverse(async()=>[{sym:'A'},{sym:'B'},{sym:'C'}]);
 h.t.setEvaluate(async x=>{if(x.sym==='A')throw Error('timeout');if(x.sym==='B')return {dataError:'missing'};return {plan:null,vetoChop:true}});
 await h.t.decideScan(true);a.equal(h.s.failed,2);a.equal(h.s.rejected,1);a.equal(h.s.scanned,3);
 a.match(h.el.innerHTML,/数据不完整/);a.doesNotMatch(h.el.innerHTML,/当前空仓保护中/);a.equal(h.s.loading,false);
});
test('empty side filter is not labeled a market-wide absence',()=>{
 const h=host();h.s.plans=[{side:'long'}];h.s.sideFilter='short';h.t.decideRender();a.match(h.el.innerHTML,/当前筛选没有结果/);
});
test('CG all-market omp cannot replace Binance-only ratio; missing book is excluded',async()=>{
 const now=Date.now();
 const h=host({
  capEnsureQuiet:async()=>[],whaleEnsureQuiet:async()=>null,
  CG:{rows:[{s:'ETH',omp:98,oi:100,mc:1000}],snapT:now},
  jget:async u=>u.includes('/ticker/24hr')?[{symbol:'ETHUSDT',lastPrice:'2000',priceChangePercent:'1',quoteVolume:'200000000'}]:u.includes('/bookTicker')?[{symbol:'ETHUSDT',bidPrice:'1999.9',askPrice:'2000.1'}]:[],
  GexState:{loadQuiet:async()=>null,freshOf:()=>null,of:()=>({cw:99999})}
 });h.t.setBenchLoader(async()=>{h.s.benchData={crypto:{usable:true},stock:{usable:true}}});
 const rows=await h.t.gatherUniverse();a.equal(rows.length,1);a.equal(rows[0].ratioPct,null);a.equal(rows[0].oiv,null);a.equal(rows[0].gex,null);
});
test('fresh GEX checks per-asset time, rejects aliases, stale, missing and future times',()=>{
 const h=host();vm.runInContext(fs.readFileSync(__dirname+'/stock.js','utf8'),h.c);
 const gx=h.c.GexState,now=Date.now();
 gx.raw.map.set('NVDAUSDT',{sym:'NVDAUSDT',updatedAt:now,cw:160});
 a.equal(gx.freshOf('NVDAUSDT',3600000,now).cw,160);a.equal(gx.freshOf('NVDLUSDT',3600000,now),null);
 for(const updatedAt of [0,undefined,now-7200000,now+120000]){gx.raw.map.set('BTCUSDT',{updatedAt});a.equal(gx.freshOf('BTCUSDT',3600000,now),null)}
});
test('source timestamp is preserved on load, not replaced with fetch time',async()=>{
 const h=host({jget:async()=>({symbols:[{sym:'BTCUSDT',cw:60000}],updatedAt:0})});
 vm.runInContext(fs.readFileSync(__dirname+'/stock.js','utf8'),h.c);
 await h.c.GexState.loadQuiet();a.equal(h.c.GexState.raw.updatedAt,0);a.equal(h.c.GexState.freshOf('BTCUSDT'),null);
});
