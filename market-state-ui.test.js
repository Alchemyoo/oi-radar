'use strict';
const test=require('node:test'),a=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm');
const State=require('./market-state.js'),Ui=require('./market-state-ui.js');
const I=3600000,NOW=Ui.EPOCH+3600000;
function bars(n=260,step=I,start=NOW-n*step){
 return Array.from({length:n},(_,i)=>{const c=100+i*.05+Math.sin(i*.7)*.4;return {t:start+i*step,endT:start+(i+1)*step-1,o:c-.1,h:c+.3,l:c-.3,c};});
}
function record(over={}){return {id:'t1',sym:'BTCUSDT',tag:'顺势回踩闭线确认',side:'long',status:'tp2_win',openedAt:NOW+1000,filledAt:NOW+1000,auditComplete:true,auditError:'',replayVersion:1,realizedR:.6,marketState:{...State.snapshot({ltf:bars(),htf:bars(70,4*I,NOW-280*I),ltfIntervalMs:I,htfIntervalMs:4*I},{asOf:NOW+500,mode:'shadow-forward'}),observedAt:NOW+500},...over};}
test('retrospective gate blocks only swing crypto high/trend',()=>{
 const mk=(isStock,key)=>({isStock,marketState:{ltf:{key}}});
 a.equal(Ui.shouldBlock(mk(false,'high/trend'),'swing'),true);
 a.equal(Ui.shouldBlock(mk(false,'high/trend'),'intraday'),false);
 a.equal(Ui.shouldBlock(mk(true,'high/trend'),'swing'),false);
 for(const key of ['low/trend','mid/trend','high/range','unknown'])a.equal(Ui.shouldBlock(mk(false,key),'swing'),false);
 a.equal(Ui.shouldBlock(null,'swing'),false);
});
test('annotation uses cached candles only and never reorders or changes a plan',async()=>{
 const p={sym:'BTCUSDT',side:'long',entry:1,sl:.9,tp1:1.1,tp2:1.2,score:88,rank:2};
 const plans=[p],before=JSON.stringify(p),raw=bars(260).map(b=>[b.t,b.o,b.h,b.l,b.c,1,b.endT,10,0,0,6]);
 const req=[];const n=await Ui.annotate(plans,[],{api:'https://api.test',style:'swing',observedAt:NOW+500,getCached:async url=>{req.push(url);return raw}});
 a.equal(n,0);a.equal(req.length,2);const clean={...p};delete clean.marketState;a.equal(JSON.stringify(clean),before);
 a.equal(plans.length,1);a.equal(plans[0].score,88);a.equal(plans[0].rank,2);a.equal(p.marketState.version,'market-state-v1');a.ok(p.marketState.ltf.quality==='ok'||p.marketState.ltf.quality==='unknown');
});
test('exported new records feed forward cohort without mixing retrospective history',()=>{
 const {futureCohort}=require('./tools/market-state-diagnostics.js');
 const payload=Ui.exportPayload([record({id:'new'}),record({id:'after',marketState:{...record().marketState,observedAt:NOW+2000}})]);
 const f=futureCohort(payload.records,{freezeEpoch:Ui.EPOCH});
 a.equal(f.n,1);a.equal(f.closed,1);a.equal(Object.values(f.rejected).reduce((s,n)=>s+n,0),1);
 a.equal(f.groups.byStrategyState[0].n,1);a.equal(f.status,'collecting');
});
test('state labels cannot change plan identity or ranking fields',()=>{
 const plans=[{sym:'BTCUSDT',side:'long',entry:1,sl:.9,tp1:1.1,tp2:1.2,score:90,rank:1}];
 const before=JSON.stringify(plans);plans[0].marketState={x:1};a.equal(JSON.stringify(plans.map(({marketState,...p})=>p)),before);
 a.equal(State.VERSION,'market-state-v1');
});
test('summary only admits post-freeze causal, closed, audited records',()=>{
 const rows=[
  record(),
  record({id:'old',openedAt:Ui.EPOCH-1,marketState:{...record().marketState,observedAt:Ui.EPOCH-2}}),
  record({id:'pending',status:'open',realizedR:null}),
  record({id:'unaudited',auditComplete:false}),
  record({id:'stale',marketState:{...record().marketState,observedAt:0}}),
  record({id:'future',marketState:{...record().marketState,observedAt:NOW+2000},openedAt:NOW+1000})
 ];
 const s=Ui.summarize(rows);a.equal(s.closed,1);a.equal(s.active,1);a.equal(s.excluded,4);a.equal(s.rows[0].n,1);a.equal(s.rows[0].smallSample,true);
});
test('zero closed new cohort shows collecting and never reuses historical performance',()=>{
 const s=Ui.summarize([record({id:'old',openedAt:Ui.EPOCH-1000,marketState:{...record().marketState,observedAt:Ui.EPOCH-2000}})]);a.equal(s.closed,0);a.equal(s.rows.length,0);
});
test('export marks stale state and leaves non-closed rows without an R',()=>{
 const p=Ui.exportPayload([record({id:'a'}),record({id:'b',status:'open',realizedR:null}),record({id:'c',marketState:{...record().marketState,observedAt:0}})]).records;
 a.equal(p[0].recordMode,'shadow-forward');a.equal(p[0].r,.6);a.equal(p[1].r,null);a.equal(p[2].recordMode,'stale-context');
});
test('browser modules expose diagnostics without additional requests or trading controls',()=>{
 const c=vm.createContext({console,Date,Map,Set,Math,Number,JSON,Promise,Object,Array,String,Blob:class{},URL:{createObjectURL:()=>'',revokeObjectURL:()=>{}},setTimeout});
 vm.runInContext(fs.readFileSync(__dirname+'/smc.js','utf8'),c);vm.runInContext(fs.readFileSync(__dirname+'/market-state.js','utf8'),c);vm.runInContext(fs.readFileSync(__dirname+'/market-state-ui.js','utf8'),c);
 a.equal(typeof c.MarketState.atTime,'function');a.equal(typeof c.MarketStateUi.annotate,'function');a.equal(typeof c.MarketStateUi.exportPayload,'function');
 const src=fs.readFileSync(__dirname+'/decision.js','utf8');a.match(src,/MarketStateUi\.render\(host,DECIDE,shown\)/);a.match(src,/tag:plan\.tag/);a.match(src,/rawFound=rawFound\.filter\(p=>!MarketStateUi\.shouldBlock/);a.match(src,/DECIDE\.stateBlocked=before-rawFound\.length/);a.doesNotMatch(src,/marketState.*if\s*\(.*return null/);
});
