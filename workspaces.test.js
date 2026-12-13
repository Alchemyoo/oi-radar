'use strict';
const test=require('node:test'),a=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm');
const code=f=>fs.readFileSync(__dirname+'/'+f,'utf8');
const layout=vm.runInNewContext(code('layout.js')+';({focusMetrics,workspaceFor})');
test('四个工作区覆盖全部旧入口，复盘与决策分开',()=>{
 for(const [key,values] of Object.entries({market:['market','opportunity','signal','stock'],cg:['cg','whale','studies'],review:['review','evidence','model'],decide:['decide']}))for(const x of values)a.equal(layout.workspaceFor(x),key);
 const html=code('index.html');a.equal((html.match(/data-ly="\w+" class="on"/g)||[]).length,3);
 a.doesNotMatch(code('decision.js'),/dcAltStyleBtn|降为 5x 杠杆重扫|实亏严格/);
});
test('核心指标忽略未收盘 K 线并拒绝断档及过期样本',()=>{
 const step=900000,now=230*step,bars=Array.from({length:231},(_,i)=>({endT:(i+1)*step-1,c:100,q:20,tbq:15}));
 bars.at(-1).tbq=0;bars.at(-1).c=1;
 const read=()=>layout.focusMetrics(bars,'15m',now);
 a.equal(read().ema,100);a.equal(read().cvd,120);a.equal(read().delta,10);
 bars.at(-2).tbq=null;a.equal(read().delta,null);a.equal(read().cvd,null);
 bars.splice(-4,1);a.equal(read().ema,null);a.equal(layout.focusMetrics(bars,'15m',now+3*step),null);
});
function chain(){const c=vm.createContext({localStorage:{getItem:()=>null},$:()=>null,$$:()=>[]});vm.runInContext(code('stock.js'),c);return c.GexState}
test('Deribit 次近缺失时禁用，周月选择窗口末档，08:00 到期不复用',()=>{
 const s=chain(),now=Date.UTC(2026,11,13,8),rows=[13,14,18,25].map(x=>({exp:'2026-12-'+x}));
 const pick=k=>s.selectGexExpiryContracts(rows,k,now).expiryLabel;
 a.equal(pick('0'),'2026-12-14');a.equal(pick('w1'),'2026-12-18');a.equal(pick('M1'),'2026-12-25');a.equal(s.selectGexExpiryContracts(rows.slice(0,2),'1',now).picked.length,0);
 s.raw.map.set('BTCUSDT',{sym:'BTCUSDT',updatedAt:now,mainExp:'2026-12-25',cw:99,byExpiry:{'0':{expiryLabel:'2026-12-13',cw:77}}});
 a.equal(s.sliceOf('BTCUSDT','0',5000,now),null);a.equal(s.sliceOf('BTCUSDT','1',5000,now),null);a.equal(s.sliceOf('BTCUSDT','ALL',5000,now).cw,99);
});
test('多空比拒绝过期、未来、不同时间戳及历史查询残留',async()=>{
 for(const [offset,skew] of [[-3600000,0],[60000,0],[-60000,300000]]){
  const now=Date.now(),row={longShortRatio:9.125,timestamp:now+offset};const body={},stamp={};
  const c=vm.createContext({Date,AbortSignal,setTimeout:()=>0,clearTimeout:()=>{},document:{querySelector:s=>s==='#lsStamp'?stamp:s==='#lsBody'?body:null},S:{dt:{sym:'BTCUSDT',rows:[{t:now-30*86400000,ret:8}] }},fetchDay:async()=>[{t:now-86400000,ret:1.11,top:1.15,pos:1.22,taker:.9}],fetch:async()=>({ok:true,json:async()=>({global:row,topAccount:row,topPosition:{...row,timestamp:row.timestamp+skew}})})});
  vm.runInContext(code('ls-ratio.js'),c);c.lsRender();await new Promise(r=>setImmediate(r));
  a.match(stamp.textContent,/归档截至/);a.match(body.innerHTML,/1\.1100/);a.doesNotMatch(body.innerHTML,/9\.1250|8\.0000/);
 }
});
