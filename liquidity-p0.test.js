'use strict';
const test=require('node:test'),a=require('node:assert/strict'),vm=require('node:vm');
const {check}=require('./liquidity');
const src=require('node:fs').readFileSync(require.resolve('./liquidity'),'utf8');
const T=1800000002000;
function fixture(){
  const venues=['binance','bybit'];
  const legs=venues.flatMap(venue=>['spot','perp'].map(market=>({venue,market,visible:.002,mid:22,bookAt:T,tradeAt:T,observedSec:302})));
  const f={cvd:-10,imbalance:-.2};
  const x={legs,radius:.001,depth:{},active:[],recent:[],flows:{60:{spot:f,perp:f,divergence:{gapPp:0,label:'aligned'}},300:{}}};
  return {schema:'oi-liquidity-v1',asOf:T,flowEnd:T-2000,venues,target:.0025,symbols:{BTCUSDT:x,ETHUSDT:structuredClone(x)}};
}
test('只读面板拒绝过期、未来、无效市场和缺失通道',()=>{
  const d=fixture();a.ok(check(d,'BTCUSDT',T));
  a.equal(check(d,'BTCUSDT',T+8001),null);a.equal(check(d,'ETHUSDT',T-1001),null);
  a.equal(check(d,'SOLUSDT',T),null);d.symbols.BTCUSDT.legs.pop();a.equal(check(d,'BTCUSDT',T),null);
});
test('跨所数据半径和已观测时长约束',()=>{
  const d=fixture(),x=d.symbols.ETHUSDT;
  for(const patch of [{visible:.0001},{bookAt:T-5001},{observedSec:59},{tradeAt:T-30001}]){
    const c=structuredClone(d);Object.assign(c.symbols.ETHUSDT.legs[1],patch);a.equal(check(c,'ETHUSDT',T),null);
  }
  x.legs[1].mid=null;x.radius=null;x.flows[60]={};a.ok(check(d,'ETHUSDT',T));
});
test('迟到 BTC 请求不能覆盖 ETH，切换其他币种停止拉取',async()=>{
  const panel={open:true,getClientRects:()=>[1],addEventListener:()=>{}},body={},stamp={};
  const doc={hidden:false,getElementById:id=>({liqP0:panel,liqBody:body,liqStatus:stamp})[id],addEventListener:()=>{}};
  const jobs=[];let tick;
  const ctx={document:doc,location:new URL('https://example.org/'),URL,AbortController,Date:{now:()=>T},
    S:{dt:{sym:'BTCUSDT'}},setInterval:fn=>{tick=fn;},setTimeout:()=>{},clearTimeout:()=>{},
    fetch:(url,opts)=>new Promise(resolve=>jobs.push({resolve,opts}))};
  vm.runInNewContext(src,ctx);a.equal(jobs.length,1);a.equal(jobs[0].opts.credentials,'omit');
  ctx.S.dt.sym='ETHUSDT';tick();a.ok(jobs[0].opts.signal.aborted);a.equal(jobs.length,2);
  jobs[0].resolve({ok:false});await new Promise(setImmediate);a.match(body.textContent,/正在核对/);
  jobs[1].resolve({ok:false});await new Promise(setImmediate);a.match(body.textContent,/不参与决策/);
  ctx.S.dt.sym='SOLUSDT';tick();a.ok(panel.hidden);a.equal(jobs.length,2);
});
