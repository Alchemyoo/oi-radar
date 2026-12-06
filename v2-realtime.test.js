'use strict';
// V2 实时数据回归测试：!forceOrder@arr 强平流聚合、K线按收盘时刻缓存、publicCache LRU、跨币预警
const test=require('node:test'),a=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm');
const LiveLiq=require('./live-liq.js');
const TacChart=require('./tac-chart.js');

test('LiveLiq：SELL=多单强平，BUY=空单强平，过滤非USDT与异常值，诚实统计覆盖时长',()=>{
  let now=1_700_000_000_000;
  class FakeWS{
    constructor(url){this.url=url;FakeWS.last=this}
    close(){if(this.onclose)this.onclose()}
  }
  const ll=LiveLiq.create({now:()=>now,WebSocket:FakeWS,noVisibilityHook:true});
  ll.start(true);
  FakeWS.last.onopen();
  a.equal(ll.isConnected(),true);

  now+=120_000; // 开启 2 分钟
  const added=ll.ingest([
    {e:'forceOrder',E:now-5000,o:{s:'BTCUSDT',S:'SELL',p:'90000',ap:'90100',q:'2',z:'2',T:now-5000}},
    {e:'forceOrder',E:now-3000,o:{s:'ETHUSDT',S:'BUY',p:'3000',ap:'0',q:'10',z:'0',T:now-3000}},
    {e:'forceOrder',E:now-2000,o:{s:'1000PEPEUSDT',S:'SELL',ap:'0.02',z:'1000000',T:now-2000}},
    {e:'forceOrder',E:now-1000,o:{s:'BTCUSD_PERP',S:'SELL',ap:'90000',z:'1',T:now-1000}}, // 非 USDT 忽略
    {e:'forceOrder',E:now-1000,o:{s:'SOLUSDT',S:'SELL',ap:'-1',z:'5',T:now-1000}} // 非法价格忽略
  ],now);
  a.equal(added,3);

  const sAll=ll.summary(900_000,'',now);
  a.equal(sAll.coveredMs,120_000,'开启 2m 查询 15m 窗口时，coveredMs 只能报 2m，严禁伪造 15m');
  a.equal(sAll.count,3);
  a.equal(sAll.longUsd,90100*2+20000);
  a.equal(sAll.shortUsd,30000);
  a.equal(sAll.largest.sym,'BTCUSDT');

  const sPepe=ll.summary(900_000,'PEPE',now);
  a.equal(sPepe.count,1);
  a.equal(sPepe.totalUsd,20000);

  const tops=ll.topCoins(900_000,5,now);
  a.deepEqual(tops.map(x=>x.base),['BTC','ETH','PEPE']);
  a.equal(ll.tape({minUsd:25000}).length,2);

  ll.stop(true);
  a.equal(ll.isUserPaused(),true);
  ll.ensureStarted();
  a.equal(ll.isOn(),false,'用户手动暂停后 ensureStarted 不得擅自重连');
});

test('LiveLiq：60m 过期裁剪、容量上限与 K 线爆仓气泡时间对齐',()=>{
  let now=3_600_000*10;
  const ll=LiveLiq.create({now:()=>now,maxEvents:5,retentionMs:600_000,noVisibilityHook:true});
  for(let i=0;i<8;i++){
    ll.ingest({o:{s:'BTCUSDT',S:i%2?'BUY':'SELL',ap:'50000',z:'1',T:now-(8-i)*10000}},now);
  }
  a.equal(ll.summary(600_000,'',now).count,5,'超出 maxEvents 自动裁剪最旧记录');

  const bar0=Math.floor((now-60000)/900000)*900000;
  const bars=[{t:bar0-900000,o:1,h:2,l:1,c:2,v:1},{t:bar0,o:1,h:2,l:1,c:2,v:1}];
  const mks=ll.barMarkers('BTCUSDT',900000,bars,10000);
  a.equal(mks.length,1);
  a.equal(mks[0].time,Math.floor(bar0/1000));

  /* 与 TacChart.tacticalModel 叠加后保持时间升序 */
  const tacBars=Array.from({length:20},(_,i)=>({t:bar0-(19-i)*900000,o:100,h:102,l:99,c:101,v:10}));
  const model=TacChart.tacticalModel({bars:tacBars,tf:'15m',sym:'BTCUSDT',layers:{liq:true},liqMarkers:mks});
  a.ok(model.markers.some(m=>m.text.includes('爆')));
  for(let i=1;i<model.markers.length;i++)a.ok(model.markers[i].time>=model.markers[i-1].time);
});

test('decisionGet：K 线按收盘时刻缓存复用，跨整点边界自动失效刷新',async()=>{
  const html=fs.readFileSync(__dirname+'/index.html','utf8');
  const dec=fs.readFileSync(__dirname+'/decision.js','utf8');
  let now=Date.UTC(2026,11,6,8,10,0); // 08:10 UTC，上一根 1h 闭线 endT = 07:59:59.999
  let fetches=0;
  const H=3600000;
  let upstreamClosedEnd=Date.UTC(2026,11,6,8,0,0)-1;
  const makeRows=endT=>Array.from({length:60},(_,i)=>{
    const e=endT-(58-i)*H;
    return [e-H+1,'100','101','99','100','10',e,'1000',1,'5','500'];
  });
  class FakeDate extends Date{static now(){return now}}
  const c=vm.createContext({
    console,Date:FakeDate,Map,Set,Promise,Math,Number,JSON,setTimeout,clearTimeout,setInterval,clearInterval,
    SmcCore:{ema:x=>x.slice(),wilderAtr:()=>[],rsi:()=>[],adx:()=>[]},
    localStorage:{getItem:()=>null,setItem:()=>{}},$:()=>null,document:{hidden:false},navigator:{},
    API:'https://api.test',clsP:()=>'',toast:()=>{},S:{tick:{}},
    pool:async(xs,n,f)=>Promise.all(xs.map(f)),
    jget:async()=>{fetches++;return makeRows(upstreamClosedEnd)}
  });
  vm.runInContext(html.slice(html.indexOf('const PUBLIC_CACHE_MAX='),html.indexOf('function renderTableRows')),c);
  vm.runInContext(dec.replace('  root.DECIDE=DECIDE;','  root.__get=decisionGet;root.__clear=()=>scanRequests.clear();\n  root.DECIDE=DECIDE;'),c);

  const url='https://api.test/fapi/v1/klines?symbol=BTCUSDT&interval=1h&limit=720';
  await c.__get(url,5000);
  a.equal(fetches,1);
  c.__clear(); // 模拟下一轮 90s 自动刷新（scanRequests 已清空，仍在同一小时内 08:11:30）
  now+=90_000;
  await c.__get(url,5000);
  a.equal(fetches,1,'同一根 1h 闭线周期内 90s 刷新命中缓存，0 额外网络请求');

  /* 时间跨过 09:00 整点收盘后（09:01:00），TTL 到期自动拉新闭线 */
  c.__clear();
  now=Date.UTC(2026,11,6,9,1,0);
  upstreamClosedEnd=Date.UTC(2026,11,6,9,0,0)-1;
  const fresh=await c.__get(url,5000);
  a.equal(fetches,2,'跨过整点收盘后自动拉取最新闭线');
  a.equal(fresh[fresh.length-2][6],upstreamClosedEnd);

  /* 验证 publicCache 容量硬上限（PUBLIC_CACHE_MAX=400），长会话绝不内存泄漏 */
  for(let i=0;i<460;i++)await vm.runInContext(`reusePublic('k_${i}',60000,()=>${i})`,c);
  a.ok(vm.runInContext('publicCache.size',c)<=400,'publicCache 严格受限于 400 条 LRU 上限');
});

test('cgCheckAlerts：使用实时 S.tick 价格检查所有币种预警，不局限于当前选中币',()=>{
  const store=new Map();
  const toasts=[];
  const ctx=vm.createContext({
    Date,console,Math,Number,JSON,
    localStorage:{getItem:k=>store.get(k)||null,setItem:(k,v)=>store.set(k,v)},
    S:{tick:{SOLUSDT:{px:215}}},
    toast:m=>toasts.push(m),
    fN:(v,d=2)=>Number(v).toFixed(d),fC:v=>String(v),$:()=>null,$$:()=>[],
    fetch:()=>{throw Error('no net')}
  });
  vm.runInContext(fs.readFileSync(__dirname+'/cg.js','utf8'),ctx);
  vm.runInContext('CG.rows=[{s:"BTC",px:90000},{s:"SOL",px:190}];CG.sym="BTC";',ctx);
  ctx.cgSaveAlert('SOL',210,'up',false);
  ctx.cgCheckAlerts();
  a.equal(toasts.length,1,'当前选中 BTC 时，SOL 实时突破 210 也能正常触发预警');
  a.match(toasts[0],/SOL.*210/);

  /* 关键价位多源兜底：当快照 CG.levels 为空时，cgLevelsOf 读取实时盘口墙聚合结果 */
  const walls=ctx.cgClusterBookWalls([['101.0','50'],['101.05','80'],['104.5','200']],100,true,0.0035,0.0025,0.004,2);
  a.equal(walls.length,2);
  a.ok(walls[0][1]>walls[1][1],'按挂单名义美元额降序选取最强卖墙');
  vm.runInContext('CG.levels={};CG.liveLevels={HYPE:{t:Date.now(),px:60,st:"live-multi",rows:[["spot_sell_wall","spot","Binance 现货",63,5,500000,"卖墙"]]}}',ctx);
  a.equal(ctx.cgLevelsOf('HYPE').rows.length,1);
});
