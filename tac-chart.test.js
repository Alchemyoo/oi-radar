'use strict';
// V1 交互式图表层：纯数据建模与统一指标的行为回归（无 DOM / 无网络）
const test=require('node:test'),a=require('node:assert/strict');
const Core=require('./smc');
globalThis.SmcCore=Core;
const C=require('./tac-chart');
const H=3600000;
function bars(n=260,ms=H){
  return Array.from({length:n},(_,i)=>{const c=100+i*.05+Math.sin(i*.3)*2,w=.6+(i%5)*.35;return {t:i*ms,o:c-.3,h:c+w,l:c-w,c,v:100+(i%7)*10,q:0}});
}

test('SmcCore.sma 预热期为 null 且与朴素实现一致',()=>{
  const v=[1,2,3,4,5,6,7,8,9,10],s=Core.sma(v,3);
  a.deepEqual(s.slice(0,2),[null,null]);
  for(let i=2;i<v.length;i++)a.ok(Math.abs(s[i]-(v[i]+v[i-1]+v[i-2])/3)<1e-12);
});

test('SmcCore.rollingVwap 与原 canvas 版逐点等价（窗口含当前根、前 4 根为空）',()=>{
  const b=bars(150),win=24,vw=Core.rollingVwap(b,win);
  for(let i=0;i<b.length;i++){
    if(i<4){a.equal(vw[i],null);continue}
    const s0=Math.max(0,i-win+1);let pv=0,vv=0;
    for(let j=s0;j<=i;j++){pv+=(b[j].h+b[j].l+b[j].c)/3*b[j].v;vv+=b[j].v}
    a.ok(Math.abs(vw[i]-pv/vv)<1e-9,'i='+i);
  }
});

test('SmcCore 显式区分两种 ATR 口径',()=>{
  const b=bars(60);
  a.equal(typeof Core.smaAtr,'function');a.equal(typeof Core.wilderAtr,'function');
  a.notDeepEqual(Core.smaAtr(b,14).slice(-5),Core.wilderAtr(b,14).slice(-5));
});

test('tacticalModel：时间转秒、折线 whitespace 对齐、近端 ±12% 过滤',()=>{
  const b=bars(),rs=Core.calcRegimeSwitch(b,null),last=b.at(-1).c;
  const m=C.tacticalModel({bars:b,tf:'1h',sym:'BTCUSDT',layers:{rs:true,vwap:true,smc:true,gex:true,rk:true},rs,
    smcRes:{obs:[{dir:1,top:last*1.01,bottom:last*.99,state:0},{dir:-1,top:last*2,bottom:last*1.9,state:0}],fvgs:[],bsl:[{price:last*1.05}],ssl:[{price:last*.5}]},
    gx:{pw:last*.95,cw:last*1.5,hvl:last,netGex:12.3},gxReady:true,wh:{nearLongPx:last*.97},rk:{validSide:true,en:last,sl:last*.98,tp:last*1.03},riskSym:'BTCUSDT',sym2:null});
  a.equal(m.candles.length,b.length);a.equal(m.candles[0].time,0);a.equal(m.candles[5].time,5*3600);
  for(const k of ['e200','s1u','s1d','s2u','s2d','poc','chan','vwap','avwapBull','avwapBear'])a.equal(m.lines[k].length,b.length,k);
  a.ok(m.lines.vwap.slice(0,4).every(p=>!('value' in p)));
  a.ok(m.priceLines.some(p=>p.title==='72柱POC'),'VWAP/筹码图层启用时输出近端 72柱POC 线');
  a.ok(m.hud.some(h=>h.text.includes('锚定AVWAP')),'HUD 显示多空锚定 AVWAP 与 POC 摘要');
  a.equal(m.zones.length,1,'远端 OB 被过滤');
  a.deepEqual(m.priceLines.filter(p=>p.title==='BSL').length,1);a.equal(m.priceLines.filter(p=>p.title==='SSL').length,0);
  a.ok(m.pins.some(p=>p.text.includes('压力')),'远端 CallWall 进入边缘提示');
  a.ok(m.priceLines.some(p=>p.title.startsWith('入场')));
  a.ok(m.cloud.length>=1&&m.cloud.every(s=>s.pts.length>=2));
  a.equal(m.markers.length,rs.chanDir.slice(1).filter((d,i)=>d!==rs.chanDir[i]).length);
  a.ok(m.levels.every(p=>Math.abs(p-last)<=last*.12));
});

test('tacticalModel：图层关闭与数据不足',()=>{
  a.equal(C.tacticalModel({bars:bars(3),layers:{}}),null);
  const m=C.tacticalModel({bars:bars(),tf:'15m',layers:{},rs:null});
  a.deepEqual(Object.keys(m.lines),[]);a.equal(m.zones.length,0);a.equal(m.priceLines.length,0);a.equal(m.hud.length,0);
});

test('tacticalModel：算仓线仅在风控币种与当前币一致时绘制',()=>{
  const b=bars(),last=b.at(-1).c;
  const m=C.tacticalModel({bars:b,tf:'1h',sym:'ETHUSDT',layers:{rk:true},rk:{validSide:true,en:last,sl:last*.98,tp:last*1.03},riskSym:'BTCUSDT'});
  a.equal(m.priceLines.length,0);
});

test('oiModel：日线用业务日字符串、5m 用秒；柱体基线低于最小 OI',()=>{
  const day=[{d:'2026-12-01',close:100,px:10},{d:'2026-12-02',close:120,px:11},{d:'2026-12-03',close:110,px:null}];
  const m=C.oiModel({data:day,res:'day',oiKey:'close',priceOf:d=>d.px});
  a.equal(m.oi[0].time,'2026-12-01');a.equal(m.px[2].value,undefined);a.ok(m.base<100&&m.base>=0);
  const mm=C.oiModel({data:[{t:300000,oi:2,oiv:20},{t:600000,oi:2,oiv:22}],res:'min',oiKey:'oiv',priceOf:d=>d.oiv/d.oi});
  a.equal(mm.oi[1].time,600);a.equal(mm.px[1].value,11);
  a.equal(C.oiModel({data:[day[0]],res:'day',oiKey:'close'}),null);
});

test('cgModel：MA20 与 ±12% 价位线',()=>{
  const rows=bars(40).map(b=>({t:b.t,o:b.o,h:b.h,l:b.l,c:b.c})),last=rows.at(-1).c;
  const m=C.cgModel({rows,ma:true,levels:[{price:last*1.05,title:'a'},{price:last*2,title:'far'}]});
  a.equal(m.ma.length,40);a.ok(!('value' in m.ma[18])&&'value' in m.ma[19]);
  a.equal(m.priceLines.length,1);a.equal(m.levels.length,1);
});

test('pxPrecision 覆盖高价/常规/低价币',()=>{
  a.equal(C.pxPrecision(95000),2);a.equal(C.pxPrecision(2.5),4);a.equal(C.pxPrecision(0.00001234),8);a.equal(C.pxPrecision(0),2);
});

test('无 document 环境下 ensure 安全失败、render* 不抛错',async()=>{
  await a.rejects(C.ensure());
  a.equal(C.renderTactical({bars:bars()}),false);a.equal(C.renderOi({data:[]}),false);a.equal(C.renderCg({rows:[]}),false);
});

test('浏览器脚本顺序加载回归：smc.js 顶层 const SmcCore 与 tac-chart.js 真实联动输出锚定 AVWAP 与 HUD',()=>{
  const fs=require('node:fs'),vm=require('node:vm'),path=require('node:path');
  const ctx=vm.createContext({console,Date,Map,Set,Math,Number,Object,Array,String,localStorage:{getItem:()=>null,setItem:()=>{}},$:()=>null,$$:()=>[]});
  vm.runInContext(fs.readFileSync(path.join(__dirname,'smc.js'),'utf8'),ctx);
  vm.runInContext(fs.readFileSync(path.join(__dirname,'tac-chart.js'),'utf8'),ctx);
  const m=ctx.TacChart.tacticalModel({bars:bars(120),tf:'15m',sym:'BTCUSDT',layers:{vwap:true}});
  a.ok(m.lines.avwapBull&&m.lines.avwapBull.length===120);
  a.ok(m.hud.some(x=>x.text.includes('锚定AVWAP')));
});
