'use strict';
// Behavioral regressions only: isolated VM, fake clock/network/storage, no side effects.
const test=require('node:test'),a=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm');
const html=fs.readFileSync(__dirname+'/index.html','utf8');
function fn(name){const m=new RegExp('(?:async\\s+)?function '+name+'\\(').exec(html);a.ok(m,name);return html.slice(m.index,html.indexOf('\n}',m.index)+2)}
const defer=()=>{let resolve,reject;const promise=new Promise((r,j)=>{resolve=r;reject=j});return {promise,resolve,reject}};
const flush=async()=>{for(let i=0;i<8;i++)await Promise.resolve()};
function network(fetcher){
 const timers=new Map(),calls=[],clock={now:Date.UTC(2026,11,6,8)};let tid=0;
 const c={AbortController,URL,Date:class extends Date{static now(){return clock.now}},location:{href:'https://alchemyoo.github.io/oi-radar/',origin:'https://alchemyoo.github.io'},
 setTimeout:(f,ms)=>{timers.set(++tid,{f,ms});return tid},clearTimeout:id=>timers.delete(id),
 fetch:(u,o)=>{calls.push({u,o});return fetcher(u,o)}};
 vm.createContext(c);vm.runInContext(html.slice(html.indexOf('let apiCooldownUntil='),html.indexOf('/* 零依赖 ZIP')),c);
 const get=(s)=>vm.runInContext(s,c),fire=()=>{for(const {f} of [...timers.values()])f()};
 return {c,calls,timers,clock,get,fire};
}
const ok=value=>({ok:true,json:async()=>value,blob:async()=>value});
const limited=(n=120)=>({ok:false,status:429,headers:{get:()=>String(n)}});
function snapshots(fetcher,saved=null){
 const x=network(fetcher),records=new Map();if(saved)records.set('oif_cap_rows_v2',JSON.stringify(saved));
 x.c.localStorage={getItem:k=>records.get(k)||null,setItem:(k,v)=>records.set(k,v)};
 vm.runInContext(fs.readFileSync(__dirname+'/capview.js','utf8')+'\n'+fs.readFileSync(__dirname+'/whale.js','utf8'),x.c);
 return {...x,records};
}
const cap=t=>({generatedAt:t,coins:[{s:'BTCUSDT',p:100,oi:10,mc:10000}]});
const whale=t=>({generatedAt:t,coins:[{coin:'BTC',mark:100,wl:{vL:20,vS:10,l:1,s:1},holders:[]}]});

test('Binance origin cooldown retains legacy mirror but leaves local snapshots and vision available',async()=>{
 const x=network(u=>Promise.resolve(u.includes('www.binance.com')?limited():ok({value:1})));
 await a.rejects(x.c.fetchX('https://www.binance.com/fapi/v1/time','json'),/429/);
 a.ok(x.get('apiCooldownUntil')>x.clock.now);
 await a.rejects(x.c.fetchX('https://www.binance.com/fapi/v1/klines','json'),/冷却/);
 a.equal((await x.c.fetchX('cap-snapshot.json','json')).value,1);
 a.equal((await x.c.fetchX('https://data.binance.vision/day.zip','blob')).value,1);
 a.equal(x.calls.length,3);
});
test('independent service cooldown cannot poison Binance and Retry-After is not shortened',async()=>{
 const x=network(u=>Promise.resolve(u.includes('service.test')?limited(3600):ok([])));
 await a.rejects(x.c.fetchX('https://service.test/a','json'),/429/);
 await x.c.fetchX('https://www.binance.com/fapi/v1/time','json');
 x.clock.now+=301000;await a.rejects(x.c.fetchX('https://service.test/b','json'),/冷却/);
 a.equal(x.get('apiCooldownUntil'),0);a.equal(x.calls.length,2);
});
test('deadline settles stalled fetch and body, releases controllers and honors scope cancellation',async()=>{
 for(const fetcher of [()=>new Promise(()=>{}),()=>Promise.resolve({ok:true,json:()=>new Promise(()=>{})})]){
  const x=network(fetcher),p=x.c.fetchX('cache.json','json',10000);await flush();
  a.equal([...x.timers.values()][0].ms,10000);x.fire();await a.rejects(p,/超时/);
  a.equal(x.get('activeRequests.size'),0);a.equal(x.timers.size,0);a.equal(x.calls[0].o.signal.aborted,true);
 }
 const x=network(()=>new Promise(()=>{})),scope=new AbortController(),p=x.c.fetchX('cache.json','json',10000,{signal:scope.signal});scope.abort();await a.rejects(p,/aborted/);
 a.equal(x.calls[0].o.signal.aborted,true);a.equal(x.timers.size,0);
 await a.rejects(x.c.fetchX('never.json','json',10000,{signal:scope.signal}),/aborted/);a.equal(x.calls.length,1);
});
test('CAP deduplicates pending work, accepts hourly sources, and revalidates after thirty minutes',async()=>{
 const d=defer(),x=snapshots(()=>d.promise);const p=x.c.capEnsureQuiet();a.equal(p,x.c.capEnsureQuiet());await flush();a.equal(x.calls.length,1);
 d.resolve(ok(cap(x.clock.now-110*60000)));a.ok(await p);a.equal(x.get('CAP.loading'),null);
 x.clock.now+=29*60000;a.equal(await x.c.capEnsureQuiet(),null);a.equal(x.calls.length,1); // source is now expired despite young retrieval
 x.c.fetch=(u,o)=>{x.calls.push({u,o});return Promise.resolve(ok(cap(x.clock.now-60000)))};
 x.clock.now+=60000;a.ok(await x.c.capEnsureQuiet());a.equal(x.calls.length,2);
});
test('CAP localStorage preserves source time; legacy retrieval time never invents source freshness',async()=>{
 const now=Date.UTC(2026,11,6,8),rows=[['BTCUSDT',100,0,1,10,10000,'Bitcoin']];
 const x=snapshots(()=>Promise.resolve(ok(cap(now))),{t:now,generatedAt:now-3600000,rows});a.ok(await x.c.capEnsureQuiet());a.equal(x.get('CAP.snapT'),now-3600000);a.equal(x.calls.length,0);
 const y=snapshots(()=>Promise.resolve(ok(cap(now-3*3600000))),{t:now,rows});a.equal(await y.c.capEnsureQuiet(),null);a.equal(y.calls.length,1);a.equal(y.get('CAP.rows.length'),1);
 a.equal(JSON.parse(y.records.get('oif_cap_rows_v2')).generatedAt,now-3*3600000);
});
test('CAP/WHALE ten-second hanging snapshot requests finish null and clear pending state',async()=>{
 const x=snapshots(()=>new Promise(()=>{})),p=x.c.capEnsureQuiet(),q=x.c.whaleEnsureQuiet();await flush();
 a.equal(x.calls.length,2);a.ok([...x.timers.values()].every(t=>t.ms===10000));x.fire();a.equal(await p,null);a.equal(await q,null);
 a.equal(x.get('CAP.loading'),null);a.equal(x.get('WHALE.pending'),null);a.equal(x.get('WHALE.loading'),false);
 a.equal(x.get('activeRequests.size'),0);
});
test('WHALE quiet/open share pending request, thirty-minute TTL, expiry returns null but keeps history',async()=>{
 const d=defer(),x=snapshots(()=>d.promise);x.c.whaleRender=()=>{};x.c.whaleRenderLoading=()=>{};
 const p=x.c.whaleEnsureQuiet(),open=x.c.whaleOpen();a.equal(p,x.c.whaleEnsureQuiet());await flush();a.equal(x.calls.length,1);
 d.resolve(ok(whale(x.clock.now-110*60000)));a.ok(await p);await open;a.ok(x.c.whaleGetCoinSummary('BTCUSDT'));
 x.clock.now+=29*60000;a.equal(await x.c.whaleEnsureQuiet(),null);a.equal(x.c.whaleGetCoinSummary('BTCUSDT'),null);a.equal(x.get('WHALE.data.coins.length'),1);a.equal(x.calls.length,1);
 x.c.fetch=(u,o)=>{x.calls.push({u,o});return Promise.resolve(ok(whale(x.clock.now)))};x.clock.now+=60000;a.ok(await x.c.whaleEnsureQuiet());a.equal(x.calls.length,2);
});
test('expired, missing and future source times never become fresh CAP/WHALE decision inputs',async()=>{
 for(const stamp of [0,Date.UTC(2026,11,6,8)-7200001,Date.UTC(2026,11,6,8)+60000]){
  const x=snapshots(u=>Promise.resolve(ok(u.includes('cap-')?cap(stamp):whale(stamp))));
  a.equal(await x.c.capEnsureQuiet(),null);a.equal(await x.c.whaleEnsureQuiet(),null);a.equal(x.c.whaleGetCoinSummary('BTCUSDT'),null);
  a.equal(x.get('CAP.rows.length'),1);a.equal(x.get('WHALE.data.coins.length'),1);
 }
});
function detail(){
 const nodes=new Map(),exports=[],messages=[];
 const $=s=>{if(!nodes.has(s))nodes.set(s,{value:'',innerHTML:'',style:{},classList:{add(){},remove(){},toggle(){}}});return nodes.get(s)};
 const c={AbortController,S:{symSet:new Set(['BTCUSDT','ETHUSDT']),fav:new Set(),dt:{sym:'BTCUSDT',tab:'day',rows:[{t:1}],day:[{d:'oldBTC',dod:0}],px:{old:1},miss:['old'],fh:[{old:1}],dataSym:'BTCUSDT'},tac:{sym:'BTCUSDT',tf:'15m'}},
 $,$$:()=>[],store:{set(){}},LSK:{},API:'https://test',toast:m=>messages.push(m),csvDown:(...x)=>exports.push(x),fmtT:String,
 dtDayRender(){},dtMinRender(){},dtChips(){},dtTacticalDraw(){},renderCoinEvidence(){}};
 vm.createContext(c);vm.runInContext(['dtSetSym','dtCsv','dtTacticalLoad'].map(fn).join('\n'),c);
 return {c,nodes,$,exports,messages};
}
test('real symbol change clears all old datasets and invalidates requests; same-symbol favorite action preserves them',()=>{
 const x=detail(),s=x.c.S.dt,rows=s.rows,day=s.day,oldCtl=new AbortController();x.c.S.tac.ctl=oldCtl;
 x.c.dtSetSym('BTCUSDT');a.equal(s.rows,rows);a.equal(s.day,day);a.equal(s.dataSym,'BTCUSDT');a.equal(oldCtl.signal.aborted,false);
 x.c.dtSetSym('ETHUSDT');a.equal(s.rows.length,0);a.equal(s.day.length,0);a.equal(Object.keys(s.px).length,0);a.equal(s.miss.length,0);a.equal(s.fh,null);a.equal(s.dataSym,null);a.equal(oldCtl.signal.aborted,true);a.ok(s.request>0&&s.fhRequest>0);
});
test('CSV rejects loading and wrong-symbol datasets, accepts completed matching data',()=>{
 const x=detail(),s=x.c.S.dt;s.loading=true;x.c.dtCsv();s.loading=false;s.dataSym='ETHUSDT';x.c.dtCsv();a.equal(x.exports.length,0);
 s.dataSym='BTCUSDT';x.c.dtCsv();a.equal(x.exports.length,1);a.equal(x.exports[0][0],'BTCUSDT_OI日汇总.csv');
 s.tab='min';s.dataSym='ETHUSDT';x.c.dtCsv();a.equal(x.exports.length,1);
});
const bars=v=>[[1,2,3,1,v,4,0,8]];
test('tactical old-period rejection cannot clear newer successful chart; old scope aborted',async()=>{
 const x=detail(),old=defer(),calls=[];x.c.jget=(u,t,s)=>{calls.push({u,s});return u.includes('interval=15m')?old.promise:Promise.resolve(bars(9))};
 const p=x.c.dtTacticalLoad('BTCUSDT','15m');await x.c.dtTacticalLoad('BTCUSDT','1h');a.equal(calls[0].s.signal.aborted,true);a.equal(x.c.S.tac.bars[0].c,9);
 old.reject(Error('old failure'));await p;a.equal(x.c.S.tac.bars[0].c,9);a.equal(x.c.S.tac.tf,'1h');a.equal(x.c.S.tac.err,'');a.equal(x.c.S.tac.loading,false);
});
test('tactical A-B-A old success/finally cannot overwrite newest chart or loading state',async()=>{
 const x=detail(),one=defer(),two=defer(),three=defer();let n=0;x.c.jget=()=>[one,two,three][n++].promise;
 const p=x.c.dtTacticalLoad('BTCUSDT','15m'),q=x.c.dtTacticalLoad('BTCUSDT','1h'),r=x.c.dtTacticalLoad('BTCUSDT','15m');
 one.resolve(bars(1));await p;a.equal(x.c.S.tac.loading,true);a.equal(x.c.S.tac.bars,null);
 three.resolve(bars(3));await r;two.reject(Error('old 1h'));await q;a.equal(x.c.S.tac.bars[0].c,3);a.equal(x.c.S.tac.loading,false);a.equal(x.c.S.tac.err,'');
});
test('tactical active failure clears loading and 4h requests share one cancellation scope',async()=>{
 const x=detail(),calls=[];x.c.jget=(u,t,s)=>{calls.push(s);return Promise.reject(Error('current failure'))};
 await x.c.dtTacticalLoad('BTCUSDT','4h');a.equal(calls.length,2);a.equal(calls[0].signal,calls[1].signal);a.equal(x.c.S.tac.loading,false);a.equal(x.c.S.tac.err,'current failure');a.equal(x.c.S.tac.ctl,null);a.equal(calls[0].signal.aborted,true);
});
test('archive reload clears day not days, commits dataSym only for current completed response',async()=>{
 const x=detail(),d=defer(),c=x.c;c.S.tac=null;
 Object.assign(c,{DAY:86400000,utcToday0:()=>Date.parse('2026-12-06'),dstr:t=>new Date(t).toISOString().slice(0,10),ban(){},escText:String,
 loadKlines:()=>d.promise,pool:async(items,n,f)=>{for(const item of items)await f(item)},fetchDay:async()=>[{t:Date.parse('2026-12-04'),oi:2,oiv:20}],dtDayBuild(){c.S.dt.day=[{d:'current',dod:0}]},dtTab(){},setTimeout(){},dtChartRender(){},fN:String});
 vm.runInContext(fn('dtLoad'),c);x.$('#dtSym').value='BTCUSDT';x.$('#dtStart').value='2026-12-04';x.$('#dtEnd').value='2026-12-04';
 const p=c.dtLoad();a.equal(c.S.dt.day.length,0);a.equal(c.S.dt.dataSym,null);a.equal(c.S.dt.loading,true);c.dtCsv();a.equal(x.exports.length,0);
 d.resolve([]);await p;a.equal(c.S.dt.dataSym,'BTCUSDT');a.equal(c.S.dt.loading,false);c.dtCsv();a.equal(x.exports.length,1);
});
test('snapshot request errors release locks and allow retry without promoting expired history',async()=>{
 let broken=false;const x=snapshots(u=>broken?Promise.reject(Error('offline')):Promise.resolve(ok(u.includes('cap-')?cap(x.clock.now):whale(x.clock.now))));
 await x.c.capEnsureQuiet();await x.c.whaleEnsureQuiet();broken=true;x.clock.now+=7200001;
 a.equal(await x.c.capEnsureQuiet(),null);a.equal(await x.c.whaleEnsureQuiet(),null);a.equal(x.get('CAP.loading'),null);a.equal(x.get('WHALE.pending'),null);
 broken=false;a.ok(await x.c.capEnsureQuiet());a.ok(await x.c.whaleEnsureQuiet());
});
test('expired whale data remains renderable as history and escaped error never hides the snapshot',async()=>{
 let broken=false;const x=snapshots(()=>broken?Promise.reject(Error('<img onerror=1>')):Promise.resolve(ok(whale(x.clock.now-3*3600000))));
 const host={innerHTML:''};Object.assign(x.c,{$:s=>s==='#whaleHost'?host:null,$$:()=>[],fC:String,fN:String});
 a.equal(await x.c.whaleEnsureQuiet(),null);x.c.whaleRender();a.match(host.innerHTML,/历史快照/);a.match(host.innerHTML,/BTC/);
 broken=true;x.clock.now+=31*60000;a.equal(await x.c.whaleEnsureQuiet(),null);x.c.whaleRender();a.match(host.innerHTML,/历史快照/);a.match(host.innerHTML,/&lt;img/);a.doesNotMatch(host.innerHTML,/<img onerror/);
});
test('real-time detail strip rejects retained CAP history while historical rows remain available',async()=>{
 const x=snapshots(()=>Promise.resolve(ok(cap(x.clock.now-3*3600000)))),host={innerHTML:''};
 Object.assign(x.c,{$:()=>host,fC:String,fPrice:String,clsP:()=>'',S:{liveMeta:new Map(),tick:{BTCUSDT:{px:100,chg:0,vol:1000}}}});
 vm.runInContext(fn('dtLiveStripRender'),x.c);a.equal(await x.c.capEnsureQuiet(),null);x.c.dtLiveStripRender('BTCUSDT');a.match(host.innerHTML,/OI —/);a.equal(x.get('CAP.rows.length'),1);
 x.get('CAP.snapT=Date.now()');x.c.dtLiveStripRender('BTCUSDT');a.match(host.innerHTML,/OI \$1000/);
});
test('detail GEX overlay selects freshOf and fails closed for stale or unavailable per-symbol rows',()=>{
 const declaration=fn('dtTacticalDraw').match(/const gx=.*;/)[0],calls=[];let fresh=false;
 const GexState={of:()=>{throw Error('legacy/raw path must not enter a current price chart')},freshOf:sym=>{calls.push(sym);return fresh?{symbol:sym,wall:100}:null}};
 const read=state=>vm.runInNewContext(declaration+';gx',{T:{sym:'BTCUSDT'},GexState:state});
 a.equal(read(GexState),null);fresh=true;a.equal(read(GexState).symbol,'BTCUSDT');a.deepEqual(calls,['BTCUSDT','BTCUSDT']);a.equal(read({of:GexState.of}),null);
});
