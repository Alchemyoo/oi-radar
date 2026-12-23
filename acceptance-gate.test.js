'use strict';
/* 生产级独立验收门禁回归测试集（覆盖 OI-Radar-Acceptance-20261206 全部 P1 + P2 缺陷复现用例） */
const test=require('node:test'),a=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const {execFileSync}=require('node:child_process');

const ROOT=__dirname;
const Replay=require('./ledger-replay.js');
const Audit=require('./ledger-audit.js');
const MarketStateUi=require('./market-state-ui.js');
const SmcCore=require('./smc.js');
const LiveLiq=require('./live-liq.js');

function findPython(){
  for(const cmd of ['python','python3']){
    try{execFileSync(cmd,['--version'],{stdio:'ignore'});return cmd}catch(e){}
  }
  throw new Error('未找到可用 Python 解释器');
}

function makeDecisionHost(extra={}){
  const storage=new Map();
  const el={innerHTML:'',querySelectorAll:()=>[],append:()=>{}};
  const c=vm.createContext({
    console,Date,Map,Set,Promise,Math,Number,JSON,Object,Array,String,
    setTimeout,clearTimeout,setInterval,clearInterval,
    SmcCore,
    localStorage:{getItem:k=>storage.get(k)||null,setItem:(k,v)=>storage.set(k,v)},
    $:s=>s==='#decideHost'?el:null,
    $$:()=>[],
    fC:v=>String(v),fN:(v,d=2)=>Number(v).toFixed(d),fPrice:v=>String(v),
    document:{hidden:false,createElement:()=>({className:'',textContent:'',append:()=>{},querySelector:()=>({})})},
    navigator:{},API:'https://api.test',clsP:()=>'',toast:()=>{},
    pool:async(xs,n,f)=>Promise.all(xs.map(f)),
    jget:async()=>{throw Error('offline')},
    ...extra
  });
  const src=fs.readFileSync(path.join(ROOT,'decision.js'),'utf8');
  vm.runInContext(src.replace('  root.DECIDE=DECIDE;',`  root.__test={ledgerSummary,calcSizing,trackPlanInLedger,simOneTrade,walkForwardAuditSymbol,decisionGet,loadBenchmarks,gatherUniverse,evaluateCandidate,detectDirectionalSetup,saveLedger,saveRiskCfg,decideScan,decideOpenInCockpit,
  setSim:fn=>{simOneTrade=fn},setEvaluate:fn=>{evaluateCandidate=fn},setUniverse:fn=>{gatherUniverse=fn}};\n  root.DECIDE=DECIDE;`),c);
  return {c,s:c.DECIDE,t:c.__test,storage,el};
}

function mkPlan(extra={}){
  const now=Date.now();
  return {
    sym:'BTCUSDT',base:'BTC',name:'BTC',side:'long',isStock:false,
    entry:100,sl:99,tp1:101,tp2:102,stopPct:0.01,costPct:0.10,riskScale:1,
    execMode:'market',tier:'S',tag:'顺势回踩闭线确认',close:100,estExpR:0.25,
    priceSource:'markPrice',quoteAt:now,quoteSourceAt:now,quoteReceivedAt:now,planCreatedAt:now,
    ...extra
  };
}

const flushMicro=async()=>{for(let i=0;i<10;i++)await Promise.resolve()};

test('A/P1-2 & P1-5：跨页面风控仓位预算、半仓系数、杠杆上限与 oif_risk_cfg 存储完全一致',()=>{
  /* 1. 以损定仓模式：0.5R 半仓计划传入单币作战室后，名义仓位与实担风险完全一致，绝不翻倍越权 */
  const h=makeDecisionHost();
  vm.runInContext(fs.readFileSync(path.join(ROOT,'smc.js'),'utf8'),h.c);
  h.s.sizingMode='risk_budget';h.s.accountUsd=5000;h.s.riskUsd=100;
  const pHalf=mkPlan({riskScale:0.5,estExpR:0.2});
  const expectedHalf=h.t.calcSizing(pHalf);
  h.t.decideOpenInCockpit(pHalf,[pHalf]);
  const actualHalf=h.c.SmcState.riskCalc();
  a.ok(Math.abs(actualHalf.riskUsd-expectedHalf.effectiveRiskUsd)<1e-9,'0.5R 实担风险严格等于 $50');
  a.ok(Math.abs(actualHalf.notional-expectedHalf.notional)<1e-6,'0.5R 名义仓位与决策页完全一致');

  /* 2. 小本金触发 10x 杠杆上限时，作战室同样遵守 $1000 封顶与 $11.00 实担风险 */
  h.s.accountUsd=100;h.s.riskUsd=100;
  const pCap=mkPlan({riskScale:1.0});
  const expectedCap=h.t.calcSizing(pCap);
  a.equal(expectedCap.notional,1000);
  a.equal(expectedCap.margin10x,100);
  a.ok(Math.abs(expectedCap.effectiveRiskUsd-11.0)<1e-9);
  h.t.decideOpenInCockpit(pCap,[pCap]);
  const actualCap=h.c.SmcState.riskCalc();
  a.equal(actualCap.notional,1000);
  a.ok(Math.abs(actualCap.riskUsd-11.0)<1e-9);

  /* 3. smc.js riskSaveCfg 绝不抹除 localStorage 中的 accountUsd */
  h.storage.set('oif_risk_cfg',JSON.stringify({accountUsd:1000,riskUsd:100,feePct:0.08}));
  h.s.accountUsd=1000;
  vm.runInContext('RISK.riskUsd=200;riskSaveCfg()',h.c);
  const saved=JSON.parse(h.storage.get('oif_risk_cfg'));
  a.equal(saved.accountUsd,1000,'修改作战室定损后 accountUsd 必须无损保留');
  a.equal(saved.riskUsd,200);
});

test('B/P1-6 & 完整性门禁：杠杆封顶后账户 R 与美元盈亏同尺度，缺失 realizedR 不得认证完成',()=>{
  const h=makeDecisionHost();
  h.s.sizingMode='risk_budget';h.s.accountUsd=100;h.s.riskUsd=100; // 1 账户 R = $100
  h.t.trackPlanInLedger(mkPlan(),false);
  const tr=h.s.ledger[0];
  a.ok(Math.abs(tr.riskUsd-11.0)<1e-9);
  Object.assign(tr,{status:'sl_loss',realizedR:-1,auditComplete:true,closedAt:Date.now()});
  const sum=h.t.ledgerSummary();
  a.ok(Math.abs(sum.totUsd-(-11.0))<1e-9);
  a.ok(Math.abs(sum.totR-(sum.totUsd/h.s.riskUsd))<1e-9,'账户净 R 必须等于 -$11.0 / $100 = -0.11R');
  a.equal(sum.circuitTripped,false,'亏损 $5.5 远未达 -$200 (-2R) 单日回撤红线');

  /* MISSING_R_CERTIFIED：realizedR 为 null 的异常记录绝不计入 30 笔前向验证完成数 */
  h.s.ledger=Array.from({length:30},(_,i)=>({id:i,status:'time_exit',replayVersion:1,auditComplete:true,realizedR:null}));
  const badSum=h.t.ledgerSummary();
  a.equal(badSum.verifiedCnt,0);
  a.equal(badSum.closedCnt,0);
  a.equal(badSum.legacyCnt,30);
});

test('B/P1-3 & P1-7：HTTP 429 瞬时核验失败不释放风险槽位，81+ 活跃持仓 100% 无损持久化',async()=>{
  const h=makeDecisionHost();
  a.equal(h.t.trackPlanInLedger(mkPlan(),true),true);
  const old=h.s.ledger[0];
  old.openedAt-=600000;old.filledAt=old.openedAt;
  await Audit.run([old],{now:Date.now(),fetchKlines:async()=>{throw Error('HTTP 429')}});
  a.equal(old.status,'open');
  a.equal(old.auditError,'HTTP 429');

  /* 同币及同宏观桶 CRYPTO_BETA|long（在 bucket_cap 组合并发模式下）均必须拒绝重复自动建仓 */
  a.equal(h.t.trackPlanInLedger(mkPlan(),true),false);
  h.s.autoTrackMode='bucket_cap';
  a.equal(h.t.trackPlanInLedger(mkPlan({sym:'ETHUSDT',base:'ETH'}),true),false);
  a.equal(h.s.ledger.filter(t=>t.status==='open').length,1);

  /* 85 条活跃记录保存至 localStorage 不得截断丢失任何一笔 */
  const h2=makeDecisionHost();
  for(let i=0;i<85;i++)h2.s.ledger.push({id:'act_'+i,status:'open'});
  h2.t.saveLedger();
  const persisted=JSON.parse(h2.storage.get('oif_live_ledger_v3'));
  a.equal(persisted.length,85);
  a.equal(h2.s.ledger.length,85);
});

test('B/P1-1 & P1-4：拦截陈旧报价追单与右删失未完结回测样本',()=>{
  const H=3600000,h=makeDecisionHost();

  /* 1. 右删失保护：仅剩 1 根后验 K 线且未触及止损/TP2 时返回 unresolved，绝不按浮盈结算 */
  const bs=[{t:0,o:100,h:101,l:99,c:100},{t:H,o:100,h:106,l:99,c:105}];
  const short=h.t.simOneTrade(bs,0,'long','market',100,90,110,120,0.001,48);
  a.equal(short.closed,false);
  a.equal(short.unresolved,true);
  a.equal(short.r,null);
  const ext=bs.concat([{t:2*H,o:105,h:106,l:89,c:90}]);
  const full=h.t.simOneTrade(ext,0,'long','market',100,90,110,120,0.001,48);
  a.equal(full.closed,true);
  a.equal(full.r,-1);

  /* walkForwardAuditSymbol 绝不将尾部不足 maxHold 的未决交易混入已完成统计 */
  const mk=(n,step,start,phase=0)=>Array.from({length:n},(_,i)=>{
    const k=i+phase,p=100+0.01*k+Math.sin(k*0.25);
    return {t:start+i*step,o:p-0.2,c:p,h:p+0.5,l:p-1,q:100,v:1,delta:30};
  });
  const orig=h.t.simOneTrade,settledShort=[];
  h.t.setSim((...args)=>{
    const tr=orig(...args);
    if(tr&&tr.closed!==false&&tr.exitReason==='time_exit'&&(tr.exitIdx-args[1])<args[9])settledShort.push(tr);
    return tr;
  });
  const l=mk(720,H,400*H,10),ht=mk(280,4*H,0,10);
  const wfStats=h.t.walkForwardAuditSymbol(l,ht,null,false,0.001,l,ht);
  a.equal(settledShort.length,0,'任何不足 maxHold 的尾部时间退出均不得作为已完结交易结算');
  a.ok(wfStats.unresolved>=1);

  /* 2. 报价时效门禁：无 quoteAt 的旧 meta.px 不得覆盖已涨 +3% 的最新 K 线价 */
  h.s.benchData.crypto={usable:true,bull:true,bear:false,ret48:0};
  const ht2=Array.from({length:280},(_,i)=>({t:i*4*H,o:100+0.03*i-0.2,c:100+0.03*i,h:100+0.03*i+0.5,l:100+0.03*i-1,q:100,v:1,delta:30}));
  const l2=Array.from({length:720},(_,i)=>{const k=i+8,p=100+0.03*k+Math.sin(k*0.25);return {t:(400+i)*H,o:p-0.2,c:p,h:p+0.5,l:p-1,q:100,v:1,delta:30}});
  const px=l2.at(-1).c;
  const staleMeta={sym:'TESTUSDT',base:'TEST',isStock:false,px,excess24:3,chg24:3,spreadPct:0.01,fr:-0.0001};
  const wfOk={n:20,wr:80,avgR:0.3,shrunkR:0.3,tp1Rate:80,pass:true};
  const chased=h.t.detectDirectionalSetup('long',staleMeta,l2,ht2,null,{c:px*1.03},SmcCore.analyze(ht2,{sLen:8}),SmcCore.analyze(l2,{sLen:10}),wfOk,0.001);
  a.equal(chased,null,'最新 K 线已偏离 +3% 时不得沿用陈旧 meta.px 生成市价追高计划');

  /* 过期超过 30s 的计划禁止按当前时间伪造市价入账 */
  const expiredPlan=mkPlan({quoteAt:Date.now()-45000,planCreatedAt:Date.now()-45000});
  a.equal(h.t.trackPlanInLedger(expiredPlan,false),false);
});

test('B/P2-1, P2-2, P2-3, P2-4：手动记录状态冻结、闭线零滞后缓存、ADX 前缀因果与旧错误隔离',async()=>{
  /* P2-1：手动入账同样冻结 marketState */
  const h=makeDecisionHost();
  const st={version:'market-state-v1',observedAt:Date.now()-1000,recordMode:'shadow-forward',ltf:{intervalMs:3600000,key:'mid/trend'}};
  const p=mkPlan({marketState:st});
  h.t.trackPlanInLedger(p,false);
  a.deepEqual(h.s.ledger[0].marketState,st);

  /* P2-2：整点收盘后 1 秒即识别上一根闭合柱落后并强制重拉 */
  const H=3600000;
  let calls=0,forced=[];
  class Clock extends Date{static now(){return 61*H+1000}}
  const rows=Array.from({length:61},(_,i)=>[i*H,100,101,99,100,1,(i+1)*H-1]);
  const hCache=makeDecisionHost({
    Date:Clock,
    reusePublic:async(k,ttl,load,f)=>{forced.push(!!f);return f?load():rows},
    jget:async()=>{calls++;return rows.concat([[61*H,100,101,99,100,1,62*H-1]])}
  });
  await hCache.t.decisionGet('https://api.test/fapi/v1/klines?symbol=BTCUSDT&interval=1h&limit=720');
  a.equal(calls,1);
  a.deepEqual(forced,[false,true]);

  /* P2-3：SmcCore.adx 任意前缀截断严格恒等 */
  const bs=Array.from({length:35},(_,i)=>({t:i*H,o:100+i,h:102+i,l:99+i,c:101+i,v:1,q:100}));
  const fullAdx=SmcCore.adx(bs,14);
  for(let m=1;m<=bs.length;m++){
    a.deepEqual(SmcCore.adx(bs.slice(0,m),14),fullAdx.slice(0,m),`ADX prefix m=${m}`);
  }

  /* P2-4：旧币种异步报错绝不覆盖已切换的新币种面板 */
  let rejectOld;
  const body={innerHTML:'',firstChild:{textContent:''}};
  const hSmc=makeDecisionHost({$:s=>s==='#smcBody'?body:null,S:{dt:{sym:'AUSDT'}},jget:()=>new Promise((_,j)=>{rejectOld=j})});
  vm.runInContext(fs.readFileSync(path.join(ROOT,'smc.js'),'utf8'),hSmc.c);
  const pending=vm.runInContext('smcRender()',hSmc.c);
  hSmc.c.S.dt.sym='BUSDT';
  body.innerHTML='correct B panel';
  rejectOld(new Error('A failed late'));
  await pending;
  a.equal(body.innerHTML,'correct B panel');
});

test('C & E：LiveLiq 真实在线覆盖区间、乱序帧排序、过期裁剪与旧连接隔离',()=>{
  let now=1800000000000;
  const all=[];
  class WS{constructor(){all.push(this)}close(){}open(){this.onopen?.()}closed(){this.onclose?.()}}
  const l=LiveLiq.create({now:()=>now,WebSocket:WS,noVisibilityHook:true});

  /* 未触发 onopen 时覆盖时长必须为 0 */
  l.start();now+=600000;
  a.equal(l.summary(900000).coveredMs,0);

  /* 连接 60s 后断开 10m：15m 窗口内有效覆盖严格为 60s */
  all[0].open();now+=60000;l.stop(true);now+=600000;
  a.equal(l.summary(900000).coveredMs,60000);

  /* 再暂停 1h 重连瞬间：最近 15m 窗口内有效覆盖从 0 重新累积，且旧 socket 迟到 onclose 不污染新连接 */
  now+=3600000;l.start(true);all[1].open();
  a.equal(l.summary(900000).coveredMs,0);
  all[0].closed();
  a.equal(l.isConnected(),true);
  l.stop(true);

  /* 乱序批量帧全排序防漏算 + tape 自动过期裁剪 */
  const r=LiveLiq.create({now:()=>now,noVisibilityHook:true,retentionMs:60000});
  const ev=t=>({o:{s:'BTCUSDT',S:'SELL',ap:'100',z:'1',T:t}});
  r.ingest([ev(now-1000),ev(now-120000),ev(now-500)],now);
  a.equal(r.summary(60000,'',now).count,2);
  now+=120000;
  a.equal(r.tape().length,0);
});

test('C：Stock 过期 GEX 看板停用止盈参考，美股法定节假日与黑五半日市准确识别',()=>{
  const host={innerHTML:'',querySelectorAll:()=>[]};
  const ctx=vm.createContext({
    console,Date,Map,Set,Number,Math,Intl,Promise,setTimeout,clearTimeout,setInterval,clearInterval,
    $:s=>s==='#stockHost'?host:null,$$:()=>[],
    fC:v=>String(v),fN:v=>String(v),fPrice:v=>String(v),clsP:()=>'',toast:()=>{}
  });
  ctx.globalThis=ctx;
  vm.runInContext(fs.readFileSync(path.join(ROOT,'stock.js'),'utf8'),ctx);

  /* 感恩节、黑五 14:00 ET（13:00 提前收市后）、圣诞节均不得误判为 regular 常规盘中 */
  a.equal(ctx.stockMarketSession(Date.parse('2026-11-26T15:00:00Z')).code,'holiday');
  a.equal(ctx.stockMarketSession(Date.parse('2026-11-27T19:00:00Z')).code,'early_after');
  a.equal(ctx.stockMarketSession(Date.parse('2026-12-25T15:00:00Z')).code,'holiday');
  a.equal(ctx.stockMarketSession(Date.parse('2026-11-27T15:30:00Z')).code,'regular');

  /* 过期 GEX 快照渲染警告横幅，不展示“止盈参考 / 真 GEX”误导文案 */
  const staleTime=Date.now()-75*3600000;
  ctx.GexState.raw.map.set('NVDAUSDT',{sym:'NVDAUSDT',src:'Yahoo期权链',updatedAt:staleTime,spot:150.49,cw:160,pw:145,hvl:148,netGex:12.5,pcr:0.8,mainExp:'2020-01-01',strikes:[[145,10,20,-1],[160,30,5,2]]});
  ctx.GexState.raw.list=[ctx.GexState.raw.map.get('NVDAUSDT')];
  ctx.STOCK.rows=[{sym:'NVDAUSDT',base:'NVDA',name:'英伟达',sectorKey:'semi',sectorName:'💾 AI算力',px:135,chg:-2,excess:-1,vol:50000000}];
  ctx.STOCK.liveAt=Date.now();
  ctx.STOCK.gexSym='NVDAUSDT';
  ctx.stockLoad(false);
  a.match(host.innerHTML,/期权快照已过期/);
  a.doesNotMatch(host.innerHTML,/止盈参考|真 GEX/);
});

test('E：工程集成十项门禁（WS停止取消重连、SW作用域隔离、CG超时结算、图表库重试、V4词法作用域、巨鲸转义与全仓/逐仓映射、部署包同步）',async()=>{
  const html=fs.readFileSync(path.join(ROOT,'index.html'),'utf8');

  /* 1 & 2. 行情 WebSocket 停止取消重连 + 旧连接 onclose 不清空新连接 */
  const mkWs=()=>{
    const all=[],timers=[],nodes=new Map();
    class WS{constructor(){all.push(this)}close(){}open(){this.onopen?.()}closed(){this.onclose?.()}}
    const c=vm.createContext({
      S:{ws:{on:true,sock:null,retry:0},ov:{ready:false}},
      WebSocket:WS,document:{hidden:false,addEventListener(){}},
      setTimeout:f=>{timers.push(f);return timers.length},clearTimeout(){},
      setDot(){},toast(){},
      $:s=>{if(!nodes.has(s))nodes.set(s,{textContent:'',classList:{toggle(){}}});return nodes.get(s)}
    });
    vm.runInContext(html.slice(html.indexOf('function wsInit(){'),html.indexOf('/* ================= 详情·资金费历史')),c);
    return {c,all,timers};
  };
  {
    const x=mkWs();x.c.wsInit();x.all[0].closed();x.c.wsToggle(false);x.timers.forEach(f=>f());
    a.equal(x.all.length,1);
  }
  {
    const x=mkWs();x.c.wsInit();x.c.wsInit();const cur=x.all[1];cur.open();x.all[0].closed();
    a.equal(x.c.S.ws.sock,cur);
  }

  /* 3. Service Worker 清理仅注销本应用自身 scope，绝不误伤同源兄弟站点 */
  {
    const calls=[];
    const rs=[
      {scope:'https://alchemyoo.github.io/oi-radar/',unregister:()=>calls.push('ours')},
      {scope:'https://alchemyoo.github.io/other-app/',unregister:()=>calls.push('sibling')}
    ];
    const c=vm.createContext({URL,navigator:{serviceWorker:{getRegistrations:async()=>rs}},window:{}});
    vm.runInContext(html.slice(html.indexOf("try{\n  if('serviceWorker'"),html.indexOf('(function bindTradingEnhancements')),c);
    await flushMicro();
    a.deepEqual(calls,['ours']);
  }

  /* 4. cgGet 完整响应超时：即使底层 fetch 忽略 AbortSignal 也必须准时失败结算 */
  {
    const timers=[],c=vm.createContext({AbortController,Promise,Error,setTimeout:f=>{timers.push(f);return 1},clearTimeout(){},fetch:()=>new Promise(()=>{})});
    vm.runInContext(fs.readFileSync(path.join(ROOT,'cg.js'),'utf8'),c);
    let rejected=false;
    c.cgGet('snapshot.json',20).catch(()=>{rejected=true});
    timers[0]();await flushMicro();
    a.equal(rejected,true);
  }

  /* 5. TacChart 懒加载失败后再次调用 ensure() 必须重新插入新 script 并支持恢复 */
  {
    const scripts=[],c=vm.createContext({Date,Promise,Error,Set,Object,Math,Number,Array,String,module:{exports:{}},document:{createElement:()=>({}),head:{appendChild:s=>scripts.push(s)}}});
    vm.runInContext(fs.readFileSync(path.join(ROOT,'tac-chart.js'),'utf8'),c);
    const p1=c.module.exports.ensure();
    scripts[0].onerror();
    await a.rejects(p1);
    const p2=c.module.exports.ensure();
    a.equal(scripts.length,2);
    c.LightweightCharts={version:'5.3.0'};
    scripts[1].onload();
    a.deepEqual(await p2,{version:'5.3.0'});
  }

  /* 6 & 7. ValidationView 正确读取经典脚本词法作用域 const jget / reusePublic / const S */
  {
    const c=vm.createContext({Date,Promise,Error,Math,Number,Array,String,Object,AbortController,setTimeout,clearTimeout});
    vm.runInContext("const jget=(u,t)=>{globalThis.helperCalls=(globalThis.helperCalls||0)+1;return Promise.resolve({coins:[]})}; function reusePublic(k,t,f){return f()}",c);
    vm.runInContext(fs.readFileSync(path.join(ROOT,'validation-view.js'),'utf8'),c);
    await c.ValidationView.ensureMultiOi();
    a.equal(c.helperCalls,1);
  }
  {
    let hits=0;
    const c=vm.createContext({Date,Promise,Error,Math,Number,Array,String,Object,document:{getElementById:()=>{hits++;return null}}});
    vm.runInContext("const S={dt:{sym:'BTCUSDT'}}",c);
    vm.runInContext(fs.readFileSync(path.join(ROOT,'validation-view.js'),'utf8'),c);
    c.ValidationView.onNavigate('detail');
    a.ok(hits>0);
  }

  /* 8. 巨鲸模块：HTML 转义防注入 + cross=全仓 / isolated=逐仓准确映射 */
  {
    const host={innerHTML:''};
    const c=vm.createContext({
      Date,Math,Number,String,Array,encodeURIComponent,
      $:s=>s==='#whaleHost'?host:null,$$:()=>[],fN:String,fC:String,clearInterval(){}
    });
    vm.runInContext(fs.readFileSync(path.join(ROOT,'whale.js'),'utf8'),c);
    vm.runInContext(`WHALE.data={generatedAt:Date.now(),usersScanned:1,accountsHit:1,lagNote:'ok',coins:[{coin:'BTC<img src=x onerror=alert(1)>',mark:100,wl:{vL:100,vS:50,l:1,s:1},holders:[{a:'0x12345678',s:'L',sz:1,v:100,e:95,up:5,roe:0.1,lv:10,lt:'cross',lq:85},{a:'0x87654321',s:'S',sz:1,v:50,e:105,up:-2,roe:-0.05,lv:5,lt:'isolated',lq:120}]}]};whaleRender()`,c);
    a.doesNotMatch(host.innerHTML,/<img src=x onerror=/);
    a.match(host.innerHTML,/10x 全仓/);
    a.match(host.innerHTML,/5x 逐仓/);
  }
});

test('C & E：Python 采集器口径、评分公式跨语言同构、1h 断档隔离与部署压缩包一致性',()=>{
  const py=findPython();
  const html=fs.readFileSync(path.join(ROOT,'index.html'),'utf8');
  const scoreCtx=vm.createContext({Math,Number});
  vm.runInContext(html.slice(html.indexOf('function idQuad('),html.indexOf('function fundingEvidence(')),scoreCtx);

  const vectors=[
    [1.3,2.0,2.0,1.0,101,100,null],
    [-1.5,5.2,2.5,-2.0,98,100,0.0001],
    [0.9,3.5,1.6,0.5,102,100,-0.0005],
    [-0.6,-3.2,1.2,1.8,97,100,0.0012],
    [0.4,-1.8,0.9,-1.5,103,100,null],
    [0.2,0.5,1.0,0.0,100,100,null]
  ];
  const jsScores=vectors.map(v=>scoreCtx.scoreIntradayFactors(...v));

  const pyScript=`
import importlib.util, json, pathlib, sys, tempfile, types
root = pathlib.Path(sys.argv[1])
vecs = json.loads(sys.argv[2])

def load(name, rel):
    spec = importlib.util.spec_from_file_location(name, root / rel)
    m = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(m)
    return m

alpha = load('alpha_mod', 'alpha-card-collector.py')
multi = load('multi_mod', 'multi-oi-collector.py')
off = load('off_mod', 'offline-validator.py')
zip_tool = load('zip_mod', 'tools/build_deploy_zip.py')

# 1. Alpha 永续合约名必须补全 USDT 后缀，且 OI 失败时显式标记降级模式
calls = []
def fake_get(url, **kw):
    calls.append(url)
    if 'openInterestHist' in url:
        raise RuntimeError('net_blocked')
    if 'klines' in url:
        return [[i*900000,'1','1.1','0.9',str(1+i*0.002),'100'] for i in range(36)]
    return []
alpha.get = fake_get
arow = alpha.build_coin({'cexCoinName':'1000CHEEMS','symbol':'Cheems','contractAddress':'0xabc','chainId':'56'}, {}, {}, {})
assert 'symbol=1000CHEEMSUSDT' in calls[0], calls[0]
assert arow['scoreMode'] == 'degraded_price_vol_only', arow

# 2. Bybit ccxt 与 Bitget 4h/1h 资金费率精确折算为 8h，未知间隔返回 None
class FakeBybit:
    def __init__(self, *a, **kw): pass
    def fetch_tickers(self, **kw):
        return {
            '0G/USDT:USDT': {'info': {'symbol': '0GUSDT', 'openInterestValue': '2000000', 'fundingRate': '-0.0012', 'fundingIntervalHour': '4', 'markPrice': '2.5'}, 'last': '2.5'},
            'UNK/USDT:USDT': {'info': {'symbol': 'UNKUSDT', 'openInterestValue': '2000000', 'fundingRate': '0.001', 'markPrice': '1.0'}, 'last': '1.0'},
        }
sys.modules['ccxt'] = types.SimpleNamespace(bybit=FakeBybit)
bb = multi.fetch_bybit(use_ccxt=True)['coins']
assert abs(bb['0G']['fr8h'] - (-0.0024)) < 1e-12, bb['0G']
assert bb['UNK']['fr8h'] is None, bb['UNK']

def fake_bg_http(url, **kw):
    if 'contracts' in url:
        return {'data': [{'symbol': 'SOONUSDT', 'fundInterval': '4'}, {'symbol': 'HYPEUSDT', 'fundInterval': '1'}]}
    return {'data': [
        {'symbol': 'SOONUSDT', 'markPrice': '1.0', 'holdingAmount': '1000000', 'fundingRate': '0.0005'},
        {'symbol': 'HYPEUSDT', 'markPrice': '20.0', 'holdingAmount': '100000', 'fundingRate': '-0.0002'},
        {'symbol': 'NOIVUSDT', 'markPrice': '1.0', 'holdingAmount': '1000000', 'fundingRate': '0.0005'},
    ]}
orig_http = multi.http_json
multi.http_json = fake_bg_http
bg = multi.fetch_bitget()['coins']
assert abs(bg['SOON']['fr8h'] - 0.0010) < 1e-12, bg['SOON']
assert abs(bg['HYPE']['fr8h'] - (-0.0016)) < 1e-12, bg['HYPE']
assert bg['NOIV']['fr8h'] is None, bg['NOIV']

# 3. Binance 拒绝超过 2 小时的陈旧 cap-snapshot 兜底
with tempfile.NamedTemporaryFile('w', suffix='.json', delete=False) as tf:
    tf.write(json.dumps({'generatedAt': 1000, 'coins': [{'s': 'BTCUSDT', 'oi': 500}]}))
    old_cap = tf.name
def fake_bn_http(url, **kw):
    if 'exchangeInfo' in url:
        return {'symbols': [{'symbol': 'BTCUSDT', 'status': 'TRADING', 'quoteAsset': 'USDT', 'contractType': 'PERPETUAL'}]}
    if 'ticker/24hr' in url:
        return [{'symbol': 'BTCUSDT', 'lastPrice': '90000', 'quoteVolume': '50000000'}]
    if 'premiumIndex' in url:
        return [{'symbol': 'BTCUSDT', 'lastFundingRate': '0.0001'}]
    return []
multi.http_json = fake_bn_http
bn_res = multi.fetch_binance(old_cap, top_oi_fetch=0, now_ms=10_000_000_000)
assert bn_res['status'] == 'stale_cap_fallback' and len(bn_res['coins']) == 0, bn_res

# 4. 离线 1h 断档严格切段隔离：绝不跨 i=60 缺口取 5h 充当 4h 收益
H = off.HOUR_MS
bars = []
for i in range(180):
    t = i * H + (H if i >= 60 else 0)
    c = 100.0 + i * 0.1
    bars.append((t, c - 0.05, c + 0.2, c - 0.2, c, 100.0, c * 100.0))
ois = {r[0] + H: 100000.0 + i * 100.0 for i, r in enumerate(bars)}
segs, gaps = off.split_contiguous_hourly_bars(bars)
assert gaps == 1 and len(segs) == 2 and len(segs[0]) == 60 and len(segs[1]) == 120
sc, grid, obs, g_cnt = off.compute_score_and_exit_validation([{'sym': 'TESTUSDT', 'bars_1h': bars, 'oi_h': ois}])
# 第一段仅 i=30..55 (26个)，第二段仅 i=30..115 (86个)，合计 112 个严格 4h 连续观测（旧版跨缺口误算为 100+ 含 i=57）
assert obs == 112, f'unexpected obs={obs}'

# 5. 部署压缩包按需构建与逐字节同步校验（临时目录验证，不再要求 Git 追踪二进制 zip） & cg-snapshot levelsMeta 校验
import tempfile
with tempfile.TemporaryDirectory() as _td:
    _tmp_zip = pathlib.Path(_td) / 'oi-radar-deploy.zip'
    zip_tool.build_zip(root, _tmp_zip)
    zip_cnt = zip_tool.verify_zip(root, _tmp_zip)
cg_snap = json.loads((root / 'cg-snapshot.json').read_text(encoding='utf8'))
assert 'levelsMeta' in cg_snap and cg_snap['levelsMeta']['primarySource'] == 'coinglass_encrypted_key_levels'

py_scores = [off.score_multi_factor(*v) for v in vecs]
print(json.dumps({'pyScores': py_scores, 'zipCount': zip_cnt}))
`;

  const out=JSON.parse(execFileSync(py,['-B','-c',pyScript,ROOT,JSON.stringify(vectors)],{encoding:'utf8'}));
  a.deepEqual(out.pyScores,jsScores,'Python 离线评分函数与 index.html 线上纯函数在全部向量上 100% 恒等');
  a.equal(out.pyScores[0],80,'费率缺失时严格计 0 分（得分 80 而非旧版 91）');
  a.ok(out.zipCount>=50);
});

test('F：右侧反转主升捕获、主流流动性保底入池与日内趋势免误杀回归门禁',async()=>{
  /* 1. 即使存在 45 个高超额负费率小市值山寨币，BTC/ETH/SOL/HYPE/XRP 等高成交主流龙头仍保底进入扫描池 */
  const alts=Array.from({length:45},(_,i)=>({
    symbol:`ALT${i}USDT`,lastPrice:'1.0',priceChangePercent:'22.5',quoteVolume:'25000000'
  }));
  const majors=[
    {symbol:'BTCUSDT',lastPrice:'46200',priceChangePercent:'7.5',quoteVolume:'16000000000'},
    {symbol:'ETHUSDT',lastPrice:'1430',priceChangePercent:'8.0',quoteVolume:'10000000000'},
    {symbol:'SOLUSDT',lastPrice:'61.2',priceChangePercent:'9.8',quoteVolume:'2150000000'},
    {symbol:'HYPEUSDT',lastPrice:'62.5',priceChangePercent:'6.8',quoteVolume:'700000000'},
    {symbol:'XRPUSDT',lastPrice:'0.77',priceChangePercent:'6.6',quoteVolume:'780000000'}
  ];
  const allTicks=[...majors,...alts];
  const allBooks=allTicks.map(x=>({symbol:x.symbol,bidPrice:String(+x.lastPrice*0.9999),askPrice:String(+x.lastPrice*1.0001)}));
  const allPrems=alts.map(x=>({symbol:x.symbol,lastFundingRate:'-0.0008',markPrice:x.lastPrice,indexPrice:x.lastPrice}));

  /* 构造大跌后 1h 右侧 V 反收复 EMA50 的真实形态（滞后 4h EMA20 仍低于 EMA50，且 1h EMA20 尚未金叉 EMA50） */
  const H=3600000;
  const raw1h=Array.from({length:260},(_,i)=>{
    let p;
    if(i<246)p=60000-i*70; // 60000 -> 42850 深跌
    else if(i<254)p=42850+(i-246)*320; // 先放量拉升收复 EMA50
    else p=45410+(i-254)*90; // 近 5 根温和推进 (<1.6% 不触发急拉熔断)，站稳 EMA50 上方但 EMA20 仍低于 EMA50
    const o=p-45,h=p+55,l=p-65,q=5000000,tbq=3300000;
    return [i*H,String(o),String(h),String(l),String(p),'100',(i+1)*H-1,String(q),100,0,String(tbq)];
  });
  const raw4h=Array.from({length:90},(_,i)=>{
    const p=i<86?(62000-i*220):(43080+(i-86)*120); // 4h 刚止跌企稳，仍明显低于 4h EMA20 与 EMA50 (h4Bull=false -> strictBull=false)
    return [i*4*H,String(p-60),String(p+80),String(p-90),String(p),'400',(i+1)*4*H-1,'20000000',400,0,'12000000'];
  });

  const h=makeDecisionHost({
    capEnsureQuiet:async()=>[],whaleEnsureQuiet:async()=>null,
    jget:async u=>{
      if(u.includes('/ticker/24hr'))return allTicks;
      if(u.includes('/bookTicker'))return allBooks;
      if(u.includes('/premiumIndex'))return allPrems;
      if(u.includes('interval=4h'))return raw4h;
      return raw1h;
    }
  });
  const uni=await h.t.gatherUniverse();
  const uniSyms=new Set(uni.map(x=>x.sym));
  for(const m of ['BTCUSDT','ETHUSDT','SOLUSDT','HYPEUSDT','XRPUSDT']){
    a.ok(uniSyms.has(m),`主流高流动性标的 ${m} 不得被高波动小币挤出扫描池`);
  }
  a.equal(h.s.benchData.crypto.bull,true,'1h 收复 EMA50 且吊灯翻多时，即使滞后 4h EMA20<EMA50 也必须识别右侧翻多');
  a.equal(h.s.benchData.crypto.recoveryBull,true);
  a.match(h.s.regime.crypto.label,/右侧企稳主升/);

  /* 2. 日内主升日（基准 48 根 15m 涨幅 +8.2% > +5.5%）下，BTC 自身 (excess24=0) 顺势回踩确认正常生成计划，且逆 4h 均线自动挂载 0.5R 半仓保护 */
  h.s.style='intraday';
  const M15=900000;
  const closed15=Array.from({length:220},(_,i)=>{
    const wave=Math.sin(i*0.45)*95;
    const base=42000+i*15+wave;
    const isLast=(i===219),isPrev=(i===218);
    const c=isPrev?(42000+i*15-110):(isLast?(42000+i*15+40):base);
    const o=isLast?c-90:(isPrev?c+40:c-15);
    const hi=Math.max(o,c)+35,lo=isPrev?c-60:(isLast?o-40:Math.min(o,c)-45);
    return {t:i*M15,endT:(i+1)*M15-1,o,h:hi,l:lo,c,v:100,q:5000000,tbq:3400000,delta:isPrev?-400000:1800000};
  });
  const closed1h=Array.from({length:90},(_,i)=>{
    const c=41500+i*58;
    return {t:i*H,endT:(i+1)*H-1,o:c-25,h:c+35,l:c-40,c,v:400,q:20000000,tbq:13000000,delta:6000000};
  });
  const closed4hBearLag=Array.from({length:60},(_,i)=>{
    const c=i<48?(54000-i*240):(42480+(i-48)*310);
    return {t:i*4*H,endT:(i+1)*4*H-1,o:c-50,h:c+70,l:c-80,c,v:1200,q:60000000,tbq:36000000,delta:12000000};
  });
  h.s.benchData.crypto={usable:true,bull:true,bear:false,ret48:8.2,shockDump:false,shockPump:false};
  const nowPx=closed15.at(-1).c;
  const nowMsF=Date.now();
  const btcMeta={
    sym:'BTCUSDT',base:'BTC',name:'BTC',isStock:false,sectorKey:'crypto',sectorName:'加密永续',underlyingGroup:'BTCUSDT',
    px:nowPx,quoteSourceAt:nowMsF,quoteReceivedAt:nowMsF,quoteAt:nowMsF,priceSource:'markPrice',chg24:7.5,excess24:0,vol24:16e9,spreadPct:0.01,fr:0.00005
  };
  const wfPass={n:12,wr:66.7,tp1Rate:75,avgR:0.22,shrunkR:0.18,limPass:true,limAvgR:0.15,limFillRate:0.85,pass:true};
  const plan=h.t.detectDirectionalSetup('long',btcMeta,closed15,closed1h,closed4hBearLag,{t:220*M15,c:nowPx},SmcCore.analyze(closed1h,{sLen:8}),SmcCore.analyze(closed15,{sLen:10}),wfPass,0.0009);
  a.ok(plan,'日内基准 12h 涨幅 >5.5% 的健康趋势日中，BTC (excess24=0) 顺势回踩不得被误杀');
  a.equal(plan.side,'long');
  a.equal(plan.indepLeader,true,'滞后 4h 尚未完成多头排列时，自动开启 0.5R 半仓风险护盾');
});

test('G / P1-A & P1-B：关键价位过期源硬隔离、Gamma 单位去伪名义额与新鲜度原子覆盖',async()=>{
  const py=findPython();
  /* 1. Python 采集器：过期 >2h 的 GEX 与巨鲸缓存严禁产出价位；新鲜 GEX 严禁伪造 $500k/$1M 名义额或把 netGex 复制给 HVL */
  const pyCheck=`
import importlib.util, io, json, sys, tempfile, urllib.request
from pathlib import Path
root = Path(sys.argv[1])
spec = importlib.util.spec_from_file_location('cg_col', root / 'cg-snapshot-collector.py')
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)

now_ms = int(m.time.time() * 1000)
class FakeResp:
    def __init__(self, obj): self._raw = json.dumps(obj).encode('utf8')
    def read(self): return self._raw
    def __enter__(self): return self
    def __exit__(self, *a): return False

def fake_urlopen(req, timeout=15):
    u = req.full_url if hasattr(req, 'full_url') else str(req)
    if '/api/v3/depth' in u:
        return FakeResp({'bids': [['49200', '40'], ['48800', '90']], 'asks': [['50800', '35'], ['51200', '95']]})
    if '/fapi/v1/depth' in u:
        return FakeResp({'T': now_ms - 400, 'bids': [['49600', '30'], ['49100', '80']], 'asks': [['50400', '25'], ['50900', '85']]})
    raise RuntimeError('unexpected ' + u)

urllib.request.urlopen = fake_urlopen
with tempfile.TemporaryDirectory() as td:
    tmp = Path(td)
    m.ROOT = tmp
    (tmp / 'hl-whale-cache.json').write_text(json.dumps({'updatedAt': now_ms - 5 * 3600 * 1000, 'coins': [{'coin': 'BTC', 'holders': [{'s': 'L', 'lq': 48500, 'v': 5000000}]}]}), encoding='utf8')
    (tmp / 'gex-snapshot.json').write_text(json.dumps({'updatedAt': now_ms - 80 * 3600 * 1000, 'symbols': [{'sym': 'BTCUSDT', 'updatedAt': now_ms - 80 * 3600 * 1000, 'cw': 52000, 'pw': 47500, 'hvl': 49900, 'netGex': 9.05}]}), encoding='utf8')
    res_stale = m.fetch_public_levels('BTC')
    assert res_stale['sources']['gex_options']['status'] == 'stale_archived'
    assert res_stale['sources']['hyperliquid_whale_liq']['status'] == 'stale_archived'
    assert all(not r[0].startswith(('gex_', 'option_', 'liquidation_')) for r in res_stale['rows'])
    assert all(r[7]['metricUnit'] == 'usd_notional' and r[7]['gammaUsd1Pct'] is None and r[7]['sourceAsOf'] > 0 for r in res_stale['rows'])

    (tmp / 'gex-snapshot.json').write_text(json.dumps({'updatedAt': now_ms - 60000, 'symbols': [{'sym': 'BTCUSDT', 'updatedAt': now_ms - 60000, 'cw': 52000, 'pw': 47500, 'hvl': 49900, 'netGex': None}]}), encoding='utf8')
    res_fresh = m.fetch_public_levels('BTC')
    g_rows = [r for r in res_fresh['rows'] if r[7]['source'] == 'gex_options']
    assert {r[0] for r in g_rows} == {'gex_call_wall', 'gex_put_wall', 'gex_hvl'}
    assert all(r[5] is None and r[7]['gammaUsd1Pct'] is None for r in g_rows), f'unexpected g_rows={g_rows}'

snap = json.loads((root / 'cg-snapshot.json').read_text(encoding='utf8'))
for sym, lv in (snap.get('levels') or {}).items():
    st_gex = ((lv.get('sources') or {}).get('gex_options') or {}).get('status')
    for r in (lv.get('rows') or []):
        assert len(r) >= 8 and isinstance(r[7], dict)
        assert 'source' in r[7] and 'sourceAsOf' in r[7] and 'metricUnit' in r[7]
        if st_gex != 'ok':
            assert r[7].get('source') != 'gex_options', f'{sym} leaked stale gex row {r}'
        if r[7].get('source') == 'gex_options':
            assert r[0] != 'option_max_pain' and r[5] is None, f'{sym} gex row fabricated amt or max_pain {r}'
print('OK')
`;
  const pyOut=execFileSync(py,['-B','-c',pyCheck,ROOT],{encoding:'utf8'}).trim();
  a.equal(pyOut,'OK');

  /* 2. 前端 cg.js：禁止回退 GexState.raw.map 过期缓存；新 live 数据原子覆盖旧非空 snap；>2h 旧 snap 自动隔离 */
  let nowCg=1800000000000;
  class CgClock extends Date{static now(){return nowCg}}
  const cgCtx=vm.createContext({
    Date:CgClock,console,Math,Number,Object,Array,String,Map,Set,Promise,setTimeout,clearTimeout,
    AbortController,
    localStorage:{getItem:()=>null,setItem:()=>{}},
    fN:(v,d=2)=>Number(v).toFixed(d),fC:v=>String(v),
    $:()=>null,$$:()=>[],
    GexState:{
      freshOf:()=>null,
      raw:{map:new Map([['BTCUSDT',{sym:'BTCUSDT',updatedAt:nowCg-80*3600*1000,cw:99999,pw:11111,hvl:50000,netGex:9.05}]])}
    },
    fetch:async u=>{
      if(u.includes('/fapi/v1/depth'))return {ok:true,json:async()=>({T:nowCg-100,bids:[['108','10'],['105','50000']],asks:[['108.2','10'],['112','50000']]})};
      if(u.includes('/api/v3/depth'))return {ok:true,json:async()=>({bids:[['108','10'],['105','20000']],asks:[['108.2','10'],['112','20000']]})};
      return {ok:true,json:async()=>({})};
    }
  });
  vm.runInContext(fs.readFileSync(path.join(ROOT,'cg.js'),'utf8'),cgCtx);
  const CG=vm.runInContext('CG',cgCtx);
  CG.sym='BTC';
  CG.unit='usd';
  CG.snapT=nowCg-1800000;
  const btcRow={s:'BTC',px:108.1,oi:1e9,mc:2e10};
  CG.rows=[btcRow];
  /* 预置 30 分钟前的旧非空 snap（买墙=90） */
  CG.levels={BTC:{
    px:100,t:nowCg-1800000,sourceAsOf:nowCg-1800000,st:'public-depth-whale-gex',
    rows:[['spot_buy_wall','spot','Binance 现货',90,-10,2e6,'现货盘口大额买墙',{source:'binance_spot_depth',sourceAsOf:nowCg-1800000,metricUnit:'usd_notional',gammaUsd1Pct:null}]]
  }};
  a.equal(cgCtx.cgLevelsOf('BTC').rows[0][3],90,'未实时重算前且 snap 在 2h 内时可读 snap');

  /* 点击「↻ 实时重算」后，最新 live（买墙=105）必须覆盖旧非空 snap（买墙=90），且绝不混入 GexState.raw.map 过期 99999 墙 */
  await cgCtx.cgEnsureLiveLevels('BTC',true);
  const chosen=cgCtx.cgLevelsOf('BTC');
  a.equal(chosen.st,'live-multi','更新的 live 关键价位必须优先于旧 snap');
  a.ok(chosen.rows.some(r=>r[3]===105),'实时重算买墙 105 必须覆盖旧快照买墙 90');
  a.ok(chosen.rows.every(r=>r[3]!==90),'不得残留旧 snap 买墙 90');
  a.ok(chosen.rows.every(r=>!String(r[0]).startsWith('gex_')&&r[3]!==99999),'严禁从过期 GexState.raw.map 回退混入期权墙');
  a.equal(chosen.sources.gex_options.status,'stale_archived');

  /* 若注入新鲜 GEX，Gamma 行与 HVL 行不得占用订单名义额宽度条 */
  cgCtx.GexState.freshOf=()=>({cw:115,pw:101,hvl:108.5,netGex:9.05,updatedAt:nowCg-5000});
  CG.lvOpen=true;
  await cgCtx.cgEnsureLiveLevels('BTC',true);
  const panelHtml=cgCtx.cgLevelsPanel(btcRow);
  a.match(panelHtml,/净Gamma[\s\S]*\/1%波动/);
  a.doesNotMatch(panelHtml,/最大痛点/);
  const hvlRow=cgCtx.cgLevelsOf('BTC').rows.find(r=>r[0]==='gex_hvl');
  a.equal(hvlRow[5],null);
  a.equal(hvlRow[7].gammaUsd1Pct,null,'HVL 转折位不得复制总净 Gamma 冒充单行墙体强度');
  /* 验证期权行 DOM 不含 cg-lvi 强度宽度条 */
  const gexRowMatch=panelHtml.match(/<div class="cg-lvrow[^"]*" data-price="115">([\s\S]*?)<\/button><\/div>/);
  a.ok(gexRowMatch);
  a.doesNotMatch(gexRowMatch[1],/cg-lvi/,'Gamma 关键位严禁与订单名义挂单额共用长度强度条');

  /* 当 snap 超过 2h 且 live 清空时，cgLevelsOf 必须返回 null 并隔离披露 */
  CG.liveLevels={};
  CG.levels.BTC.t=nowCg-7200001;
  CG.levels.BTC.sourceAsOf=nowCg-7200001;
  CG.levels.BTC.rows[0][7].sourceAsOf=nowCg-7200001;
  a.equal(cgCtx.cgLevelsOf('BTC'),null,'超 2h 陈旧静态关键价位不得继续作为有效点位返回');
  a.ok(cgCtx.cgStaleSnapInfo('BTC'),'过期静态快照应单独进入隔离态供界面提示');
});

test('H / P1-C：三时钟严格隔离（25秒慢速并发延迟反例、缺失上游源时间反例、缓存接收时间保留与入账复核）',async()=>{
  /* 1. 验证 index.html reusePublic 命中缓存时保留首次真实接收时间 _receivedAt，而非缓存读取时间 */
  let idxNow=1800000000000;
  class IdxClock extends Date{static now(){return idxNow}}
  const idxSrc=fs.readFileSync(path.join(ROOT,'index.html'),'utf8');
  const mReuse=idxSrc.match(/const PUBLIC_CACHE_MAX=400;[\s\S]*?function reusePublic\([\s\S]*?\n\}/);
  a.ok(mReuse,'必须能提取 index.html 中的 reusePublic 实现');
  const rCtx=vm.createContext({Date:IdxClock,Promise,Map,Object});
  vm.runInContext(mReuse[0]+'\nthis.reusePublic=reusePublic;',rCtx);
  const v1=await rCtx.reusePublic('tickers',5000,async()=>([{symbol:'BTCUSDT'}]),false);
  a.equal(v1._receivedAt,1800000000000);
  idxNow=1800000004000;
  const v2=await rCtx.reusePublic('tickers',5000,async()=>([{symbol:'BTCUSDT'}]),false);
  a.equal(v2._receivedAt,1800000000000,'命中 5s 缓存时必须保留首次接收时刻，不得刷新为读取时刻');

  /* 2. 独立审计反例：markPrice 在 T=0 返回 (p.time=T)，同批慢请求拖延 25s 后才完成组装 -> hasFreshQuote=false，禁止生成市价单 */
  let simNow=1800000000000;
  class SimClock extends Date{static now(){return simNow}}
  const H=3600000,M15=900000;
  const closed15=Array.from({length:220},(_,i)=>{
    const wave=Math.sin(i*0.45)*95,base=42000+i*15+wave;
    const isLast=(i===219),isPrev=(i===218);
    const c=isPrev?(42000+i*15-110):(isLast?(42000+i*15+40):base);
    const o=isLast?c-90:(isPrev?c+40:c-15);
    const hi=Math.max(o,c)+35,lo=isPrev?c-60:(isLast?o-40:Math.min(o,c)-45);
    return {t:1799000000000+i*M15,endT:1799000000000+(i+1)*M15-1,o,h:hi,l:lo,c,v:100,q:5000000,tbq:3400000,delta:isPrev?-400000:1800000};
  });
  const closed1h=Array.from({length:90},(_,i)=>{
    const c=41500+i*58;
    return {t:1799000000000+i*H,endT:1799000000000+(i+1)*H-1,o:c-25,h:c+35,l:c-40,c,v:400,q:20000000,tbq:13000000,delta:6000000};
  });
  const nowPx=closed15.at(-1).c;

  const hDelay=makeDecisionHost({
    Date:SimClock,
    capEnsureQuiet:async()=>[],
    whaleEnsureQuiet:async()=>{
      /* 先让快速行情请求在 T=1800000000000 完成接收与打戳，随后慢请求耗时 25s 完成 */
      await Promise.resolve();await Promise.resolve();await Promise.resolve();
      simNow=1800000025000;
      return null;
    },
    jget:async u=>{
      if(u.includes('/ticker/24hr'))return [{symbol:'BTCUSDT',lastPrice:String(nowPx),priceChangePercent:'7.5',quoteVolume:'16000000000',closeTime:1800000000000}];
      if(u.includes('/premiumIndex'))return [{symbol:'BTCUSDT',markPrice:String(nowPx),indexPrice:String(nowPx),lastFundingRate:'0.00005',time:1800000000000}];
      if(u.includes('/bookTicker'))return [{symbol:'BTCUSDT',bidPrice:String(nowPx*0.9999),askPrice:String(nowPx*1.0001),time:1800000000000}];
      return [];
    }
  });
  hDelay.c.__setBench=()=>({usable:true,bull:true,bear:false,ret48:4.0,shockDump:false,shockPump:false});
  vm.runInContext('loadBenchmarks=async()=>{DECIDE.benchData={crypto:__setBench(),stock:{usable:true}}}',hDelay.c);

  const uniDelayed=await hDelay.t.gatherUniverse();
  a.equal(simNow,1800000025000);
  const btcDelayed=uniDelayed.find(x=>x.sym==='BTCUSDT');
  a.equal(btcDelayed.quoteSourceAt,1800000000000,'必须保留上游真实报价时间，绝不被 25s 后的组装时刻覆盖');
  a.equal(btcDelayed.quoteReceivedAt,1800000000000,'必须在自身 Promise 完成瞬间记录接收时刻');
  a.equal(btcDelayed.quoteAt,1800000000000);

  hDelay.s.style='intraday';
  const wfNoLim={n:12,wr:66.7,tp1Rate:75,avgR:0.22,shrunkR:0.18,limPass:false,limAvgR:-0.20,limFillRate:0.5,pass:true};
  const planDelayed=hDelay.t.detectDirectionalSetup('long',btcDelayed,closed15,closed1h,null,{t:closed15.at(-1).endT+1,c:nowPx},SmcCore.analyze(closed1h,{sLen:8}),SmcCore.analyze(closed15,{sLen:10}),wfNoLim,0.0009);
  a.equal(planDelayed,null,'报价已滞后 25s (>15s) 时严禁放行市价计划');

  /* 3. 缺失上游事件时间（无 time / closeTime）时，quoteSourceMissing=true，严禁生成市价单，也严禁入账 market */
  simNow=1800000030000;
  const hMissing=makeDecisionHost({
    Date:SimClock,
    capEnsureQuiet:async()=>[],whaleEnsureQuiet:async()=>null,
    jget:async u=>{
      if(u.includes('/ticker/24hr'))return [{symbol:'BTCUSDT',lastPrice:String(nowPx),priceChangePercent:'7.5',quoteVolume:'16000000000'}];
      if(u.includes('/premiumIndex'))return [{symbol:'BTCUSDT',markPrice:String(nowPx),indexPrice:String(nowPx),lastFundingRate:'0.00005'}];
      if(u.includes('/bookTicker'))return [{symbol:'BTCUSDT',bidPrice:String(nowPx*0.9999),askPrice:String(nowPx*1.0001)}];
      return [];
    }
  });
  vm.runInContext('loadBenchmarks=async()=>{DECIDE.benchData={crypto:{usable:true,bull:true,bear:false},stock:{usable:true}}}',hMissing.c);
  const uniNoTs=await hMissing.t.gatherUniverse();
  const btcNoTs=uniNoTs[0];
  a.equal(btcNoTs.quoteSourceMissing,true);
  a.equal(btcNoTs.quoteSourceAt,null);
  a.equal(btcNoTs.quoteAt,null,'缺失上游报价时间时严禁以本地 Date.now() 冒充 quoteAt');
  hMissing.s.style='intraday';
  const planNoTs=hMissing.t.detectDirectionalSetup('long',btcNoTs,closed15,closed1h,null,{t:closed15.at(-1).endT+1,c:nowPx},SmcCore.analyze(closed1h,{sLen:8}),SmcCore.analyze(closed15,{sLen:10}),wfNoLim,0.0009);
  a.equal(planNoTs,null,'缺失上游源时间时严禁生成市价单');

  /* 入账二次门禁：kline_close 或缺失 quoteSourceAt 的引擎市价单、或任一时钟超 30s 的市价单一律拒绝 */
  a.equal(hMissing.t.trackPlanInLedger(mkPlan({priceSource:'kline_close',planCreatedAt:simNow}),false),false);
  a.equal(hMissing.t.trackPlanInLedger(mkPlan({quoteSourceAt:null,quoteReceivedAt:simNow,quoteAt:null,planCreatedAt:simNow}),false),false);
  a.equal(hMissing.t.trackPlanInLedger(mkPlan({quoteSourceAt:simNow-35000,quoteReceivedAt:simNow-2000,quoteAt:simNow-35000,planCreatedAt:simNow-2000}),false),false);
  a.equal(hMissing.t.trackPlanInLedger(mkPlan({quoteSourceAt:simNow-2000,quoteReceivedAt:simNow-1500,quoteAt:simNow-2000,planCreatedAt:simNow-1000}),false),true);
  a.equal(hMissing.s.ledger[0].quoteSourceAt,simNow-2000);
  a.equal(hMissing.s.ledger[0].quoteReceivedAt,simNow-1500);
});

test('I / P2-1..P2-5：LF许可证零CRLF、隐藏页重连取消、挂单同棒TP1一致性、归档账本汇总与多所OI过期横幅',()=>{
  /* P2-1：vendor/LIGHTWEIGHT-CHARTS-LICENSE.txt 工作区与部署 ZIP 均零 CRLF */
  const licBytes=fs.readFileSync(path.join(ROOT,'vendor/LIGHTWEIGHT-CHARTS-LICENSE.txt'));
  a.equal(licBytes.includes(Buffer.from('\r\n')),false,'许可证文件必须保持纯 LF 换行');

  /* P2-2：LiveLiq 断线排队重连后页面切至后台 (document.hidden=true)，定时器触发绝不新建第 2 个 WebSocket */
  let now=1800000000000;
  const all=[],timers=[];
  const listeners={};
  const fakeDoc={
    hidden:false,
    addEventListener:(ev,fn)=>{listeners[ev]=fn}
  };
  const origSetTimeout=global.setTimeout,origClearTimeout=global.clearTimeout;
  const activeTimers=new Set();
  let nextTid=1;
  global.setTimeout=(fn,ms)=>{const id=nextTid++;activeTimers.add(id);timers.push({id,fn,ms});return id};
  global.clearTimeout=id=>{activeTimers.delete(id)};
  try{
    class WS{constructor(){all.push(this)}close(){}open(){this.onopen?.()}closed(){this.onclose?.()}}
    const liq=LiveLiq.create({now:()=>now,WebSocket:WS,document:fakeDoc});
    liq.start(true);
    a.equal(all.length,1);
    all[0].open();
    all[0].closed(); /* 此时 hidden=false，排队了一个重连 retryTimer */
    a.ok(timers.length>=1);
    fakeDoc.hidden=true;
    listeners.visibilitychange?.();
    for(const t of timers.slice()){
      if(activeTimers.has(t.id))t.fn();
    }
    /* 即使外部强行调用已被取消前的回调，connect() 入口的 isDocHidden() 也必须二次拦截 */
    timers.forEach(t=>t.fn());
    a.equal(all.length,1,'页面处于 hidden 状态期间绝不允许重连创建第 2 个 WebSocket');
    fakeDoc.hidden=false;
    listeners.visibilitychange?.();
    a.equal(all.length,2,'页面恢复可见后正常恢复单连接');
  }finally{
    global.setTimeout=origSetTimeout;
    global.clearTimeout=origClearTimeout;
  }

  /* P2-3：挂单成交当根同时触及 TP1（未触及 SL），下一根回撤触及保本价 BE -> simOneTrade 与 LedgerReplay 100% 同构 */
  const IV=300000,h=makeDecisionHost();
  const bars=[
    {t:0,endT:IV-1,o:102,h:103,l:101,c:102},
    {t:IV,endT:2*IV-1,o:102,h:105,l:99,c:104.5},      /* 挂单 100 成交且未破 SL=95，同棒上冲 105 >= TP1(104) */
    {t:2*IV,endT:3*IV-1,o:104,h:104.2,l:100.1,c:100.2} /* 下一棒回落触及保本价 BE=100.35 */
  ];
  const sim=h.t.simOneTrade(bars,0,'long','limit',100,95,104,110,0.001,48);
  const rep=Replay.applyBars({
    id:'lim_parity',sym:'BTCUSDT',side:'long',execMode:'limit',status:'pending',
    entry:100,sl:95,tp1:104,tp2:110,costPct:0.10,openedAt:1,replayVersion:1
  },bars.slice(1),{now:3*IV,intervalMs:IV,tp1Weight:0.72});
  a.equal(sim.tp1,true);
  a.equal(sim.exitReason,'be_win');
  a.equal(rep.trade.status,'be_win');
  a.equal(Number(sim.r.toFixed(2)),rep.trade.realizedR,'simOneTrade 与 LedgerReplay 在挂单同棒达 TP1 后的净 R 必须严格相等');

  /* P2-4：超过 200 笔完结记录自动转入 oif_live_ledger_archive_v3 后，ledgerSummary 与一键导出仍完整计入全部 215 笔 */
  const hArc=makeDecisionHost();
  const baseT=Date.now()-3600000;
  for(let i=0;i<215;i++){
    hArc.s.ledger.push({
      id:'closed_'+i,sym:'BTCUSDT',base:'BTC',side:'long',status:'tp2_win',
      replayVersion:1,auditComplete:true,realizedR:1.0,riskUsd:100,baseRiskUsd:100,effectiveAccountScale:1,
      openedAt:baseT+i*1000,closedAt:baseT+i*1000+500
    });
  }
  hArc.t.saveLedger();
  a.equal(hArc.s.ledger.length,200,'主表仅保留最近 200 笔完结单防止渲染膨胀');
  const sumArc=hArc.t.ledgerSummary();
  a.equal(sumArc.archivedCnt,15);
  a.equal(sumArc.verifiedCnt,215,'汇总统计必须无损纳入归档库中的 15 笔已核验记录');
  a.equal(sumArc.totR,215);
  const exported=hArc.c.exportFullLedgerJson();
  a.equal(exported.activeAndMain.length,200);
  a.equal(exported.archived.length,15);

  /* P2-5：机会页五所 OI 快照超过 2h 时必须展示历史归档横幅并取消实时高亮 */
  const ValidationView=require('./validation-view.js');
  const staleMoi={
    generatedAt:Date.now()-80*3600*1000,
    sourceAsOf:Date.now()-80*3600*1000,
    totals:{totalOiUsd:1e10},
    venueStats:{binance:{status:'ok',totalOiUsd:4e9,asOf:Date.now()-80*3600*1000},hyperliquid:{status:'ok',totalOiUsd:6e9,asOf:Date.now()-80*3600*1000}},
    coins:[{base:'HYPE',sym:'HYPEUSDT',totalOiUsd:1e9,binanceSharePct:20,frSpreadBps:12.5,venues:{binance:{oi:2e8,share:20},hyperliquid:{oi:8e8,share:80}}}]
  };
  ValidationView._state.moi=staleMoi;
  ValidationView._state.moiLoadedAt=Date.now();
  const hostMoi={innerHTML:'',querySelectorAll:()=>[],querySelector:()=>null};
  const foldMoi={id:'opMultiOiFold',open:true};
  const opRes={insertAdjacentElement:()=>{}};
  const prevDoc=global.document;
  global.document={
    getElementById:id=>id==='opResFold'?opRes:(id==='opMultiOiFold'?foldMoi:(id==='opMultiOiHost'?hostMoi:null)),
    createElement:()=>foldMoi
  };
  try{
    ValidationView.renderOpMultiOi();
    a.match(hostMoi.innerHTML,/历史归档快照/);
    a.match(hostMoi.innerHTML,/已超 2h 实时有效窗/);
    a.doesNotMatch(hostMoi.innerHTML,/<td class="up">/,'过期多所快照严禁继续渲染实时异动绿色高亮');
  }finally{
    global.document=prevDoc;
  }
});

test('J / 20261207-1741 生产验收十二项全量回归门禁 (P1-01/02 + P2-01..P2-10)',async()=>{
  const OrderFlowCore=require('./orderflow.js');
  const MarketStateUi=require('./market-state-ui.js');
  const {futureCohort}=require('./tools/market-state-diagnostics.js');
  const IV5=300000,IV1=60000,H=3600000,NOW=Date.UTC(2026,11,7,9,40);

  const mkSeries=(iv,n,fn,end=NOW)=>Array.from({length:n},(_,i)=>{
    const d=fn(i),t=end-(n-i)*iv;
    return [t,d.o,d.h,d.l,d.c,d.q>0?d.q/d.c:0,t+iv-1,d.q,d.trades===undefined?100:d.trades,0,d.tbq===undefined?(d.q+d.delta)/2:d.tbq];
  });
  const healthy5=mkSeries(IV5,40,i=>i===28?{o:98.6,h:98.8,l:97.5,c:98.5,q:320000,delta:-65000,trades:120}:i===29?{o:98.5,h:99.4,l:98.4,c:99.2,q:260000,delta:48000}:i>=37?{o:99.6,h:100.6,l:99.5,c:100.4,q:300000,delta:42000,trades:85}:{o:99.5,h:100.2,l:99.2,c:99.7,q:200000,delta:4000});
  const healthy1=mkSeries(IV1,65,i=>i>=60?{o:100.1,h:100.5,l:100,c:100.4,q:60000,delta:9000,trades:32}:{o:100,h:100.3,l:99.9,c:100.1,q:45000,delta:2500,trades:40});
  const trap1=mkSeries(IV1,65,i=>i>=62?{o:100.2,h:100.3,l:99.2,c:99.3,q:90000,delta:-24000,trades:60}:{o:100.2,h:100.6,l:100,c:100.4,q:45000,delta:3000,trades:40});

  class FrozenClock extends Date{constructor(...args){super(...(args.length?args:[NOW]))}static now(){return NOW}}
  const runRefine=async(raw5,raw1,over={})=>{
    const map={'TESTUSDT|5m':raw5,'TESTUSDT|1m':raw1};
    const h=makeDecisionHost({
      Date:FrozenClock,OrderFlowCore,
      jget:async url=>{
        const m=/symbol=([^&]+)&interval=([^&]+)/.exec(url);
        const v=m&&map[m[1]+'|'+m[2]];
        if(v instanceof Error)throw v;
        return v||[];
      }
    });
    const basePlan={
      sym:'TESTUSDT',base:'TEST',name:'TEST',isStock:false,side:'long',execMode:'market',tier:'A',
      tag:'顺势回踩确认',score:75,estExpR:0.24,wf:{n:4,wr:75,avgR:0.32},
      close:100.4,entry:100.4,sl:98.8,tp1:102.6,tp2:106,atr:1.1,costPct:0.08,
      reasons:['主信号触发'],invalidNote:'原始铁律',...over
    };
    return h.c.refinePlansWithMicroOrderFlow([basePlan]);
  };

  /* P1-01(a)：缺失 takerBuyQuoteVolume (null) 严禁补 0 制造 -100% 假卖流误删候选 */
  const neutral5=mkSeries(IV5,40,i=>i>=37?{o:100.2,h:100.3,l:99.9,c:99.99,q:200000,delta:15000}:{o:100,h:100.4,l:99.9,c:100.2,q:200000,delta:15000});
  const noTbq5=neutral5.map(k=>{const c=k.slice();c[10]=null;return c});
  const anNoTbq=OrderFlowCore.analyzeWindow(OrderFlowCore.parseClosedMicroKlines(noTbq5,IV5,NOW),'long',{intervalMs:IV5,asOf:NOW});
  a.equal(anNoTbq.usable,false);
  a.equal(anNoTbq.reason,'missing_executed_flow');
  const refNoTbq=await runRefine(noTbq5,healthy1);
  a.equal(refNoTbq.vetoed,0,'缺失主动买额时严禁制造假 bleedTrap 一票否决候选');
  a.equal(refNoTbq.plans.length,1);

  /* P1-01(b)：缺失 trades (null) 严禁补 1 制造 100x 巨单虚假升 S */
  const fading5=mkSeries(IV5,40,i=>i===14?{o:98.6,h:98.8,l:97.5,c:98.5,q:200000,delta:-65000}:i===15?{o:98.5,h:99.4,l:98.4,c:99.2,q:200000,delta:48000}:{o:99.6,h:100.6,l:99.5,c:100.4,q:200000,delta:i>=34?12000:60000});
  const missingTrades5=fading5.map(k=>{const c=k.slice();if(c[0]>=NOW-3*IV5)c[8]=null;return c});
  const anNoTr=OrderFlowCore.analyzeWindow(OrderFlowCore.parseClosedMicroKlines(missingTrades5,IV5,NOW),'long',{intervalMs:IV5,asOf:NOW});
  a.equal(anNoTr.clipRatio,null,'笔数缺失时 clipRatio 必须为 null，严禁伪造 100x');
  a.equal(anNoTr.highConviction,false);
  const refNoTr=await runRefine(missingTrades5,healthy1);
  a.equal(refNoTr.plans[0].tier,'A','笔数缺失不得触发高笔均拐点虚假晋升 S 级');
  a.equal(refNoTr.plans[0].score,79);

  /* P1-01(c)：全 0 无成交窗口必须识别为 no_executed_volume 并标记“微观未验证” */
  const zero5=mkSeries(IV5,40,()=>({o:100,h:101,l:99,c:100,q:0,delta:0,trades:0}));
  const anZero=OrderFlowCore.analyzeWindow(OrderFlowCore.parseClosedMicroKlines(zero5,IV5,NOW),'long',{intervalMs:IV5,asOf:NOW});
  a.equal(anZero.usable,false);
  a.equal(anZero.reason,'no_executed_volume');
  const refBothFail=await runRefine(new Error('5m down'),new Error('1m down'));
  a.equal(refBothFail.plans[0].microFlow.grade,'unverified');
  a.match(refBothFail.plans[0].microFlow.badge,/微观未验证/);

  /* P1-02：隔日 24h 旧 5m 窗口绝不可与当前 1m 组成假“双周期共振”升 S */
  const stale5=healthy5.map(k=>{const c=k.slice();c[0]-=24*H;c[6]-=24*H;return c});
  const anStale5=OrderFlowCore.analyzeWindow(OrderFlowCore.parseClosedMicroKlines(stale5,IV5,NOW),'long',{intervalMs:IV5,asOf:NOW});
  a.equal(anStale5.usable,false);
  a.equal(anStale5.reason,'stale_window');
  const refStale5=await runRefine(stale5,healthy1);
  a.notEqual(refStale5.plans[0].tier,'S','24h 过期 5m 严禁与当前 1m 组成双共振升 S');
  a.notEqual(refStale5.plans[0].microFlow.grade,'dual_s_confirm');

  /* P2-08：解释忠实性（5m 缺失不称“5m有效”；原 limit 单不称“已转挂单”；未破 VWAP 不称“失守微观VWAP”） */
  const refMiss5=await runRefine(new Error('5m down'),trap1);
  a.doesNotMatch(refMiss5.plans[0].reasons.join(' '),/5m结构有效|5m结构未见/);
  a.match(refMiss5.plans[0].reasons.join(' '),/5m微观未验证/);
  const refOrigLim=await runRefine(healthy5,trap1,{execMode:'limit'});
  a.equal(refOrigLim.delayed,0);
  a.doesNotMatch(refOrigLim.plans[0].reasons.join(' '),/已将市价候选转为|已自动放弃市价/);
  a.match(refOrigLim.plans[0].reasons.join(' '),/维持原回踩限价挂单/);
  const aboveVwapBleed=mkSeries(IV5,40,i=>i>=38?{o:110,h:110.5,l:108.5,c:109,q:260000,delta:-52000}:{o:100,h:101,l:99,c:100,q:200000,delta:0});
  const anAboveBleed=OrderFlowCore.analyzeWindow(OrderFlowCore.parseClosedMicroKlines(aboveVwapBleed,IV5,NOW),'long',{intervalMs:IV5,asOf:NOW});
  a.equal(anAboveBleed.bleedTrap,true);
  a.equal(anAboveBleed.aboveMicroVwap,true);
  a.doesNotMatch(anAboveBleed.trapReasons.join(' '),/失守微观VWAP|跌破微观VWAP/);

  /* P2-01：筹码路径完全在历史分布区间外（long/short 对称）严禁 clamp 到边缘箱判重度阻力墙 */
  for(const side of ['long','short']){
    const vpBars=Array.from({length:72},(_,i)=>side==='long'
      ?{t:i*H,o:99.95,c:99.95,h:100,l:i===0?90:99.9,v:100,q:9995}
      :{t:i*H,o:90.05,c:90.05,h:i===0?100:90.1,l:90,v:100,q:9005});
    const vp=SmcCore.volumeProfile(vpBars,71,{win:72,bins:24});
    const pp=SmcCore.evalPathwayProfile(vp,side==='long'?100.5:89.5,side==='long'?102:88,1,side);
    a.equal(pp.outOfProfile,true);
    a.equal(pp.heavyWall,false,`${side} 越界突破路径不得把身后边缘箱判为前方重墙`);
    a.equal(pp.extremeWall,false);
    a.equal(pp.maxPathDensity,0);
    a.equal(pp.meanPathDensity,0);
  }

  /* P2-02：归档库 QuotaExceededError 写失败时，严禁裁剪删除内存与主表中的溢出记录 */
  const failStore=new Map();
  const hQuota=makeDecisionHost({
    localStorage:{
      getItem:k=>failStore.get(k)||null,
      setItem:(k,v)=>{
        if(k==='oif_live_ledger_archive_v3')throw new Error('QuotaExceededError');
        failStore.set(k,v);
      }
    }
  });
  hQuota.s.ledger=Array.from({length:215},(_,i)=>({
    id:'q_'+i,sym:'BTCUSDT',base:'BTC',side:'long',execMode:'market',status:'tp2_win',
    replayVersion:1,auditComplete:true,realizedR:1,riskUsd:100,baseRiskUsd:100,effectiveAccountScale:1,
    openedAt:NOW-H-i*1000,closedAt:NOW-i*1000
  }));
  const savedOk=hQuota.t.saveLedger();
  a.equal(savedOk,false);
  a.equal(hQuota.s.ledger.length,215,'归档写失败时内存必须无损保留全部 215 条记录');
  a.equal(JSON.parse(failStore.get('oif_live_ledger_v3')).length,215);
  a.equal(hQuota.t.ledgerSummary().verifiedCnt,215);
  a.equal(hQuota.t.ledgerSummary().totR,215);
  a.ok(hQuota.s.storageErr.length>0);

  /* P2-03：限价单 maxHold=48h 时间止损与 LedgerReplay 5m 回放严格同截止时刻与同净 R（不偷吃第 49 小时） */
  const hHold=makeDecisionHost();
  const ltf51=Array.from({length:51},(_,i)=>({t:i*H,endT:(i+1)*H-1,o:100,h:i===0?103:106,l:i===0?101:99,c:i===0?102:(i===49?105:100)}));
  const m5_600=Array.from({length:50*12},(_,i)=>{
    const hr=Math.floor(i/12);
    return {t:i*IV5,endT:(i+1)*IV5-1,o:hr===0?102:100,h:hr===0?103:106,l:hr===0?101:99,c:hr===0?102:(hr===49?105:100)};
  });
  const simHold=hHold.t.simOneTrade(ltf51,0,'long','limit',100,90,110,120,0.001,48);
  const repHold=Replay.applyBars({
    sym:'BTCUSDT',side:'long',execMode:'limit',style:'swing',status:'pending',
    entry:100,sl:90,tp1:110,tp2:120,costPct:0.1,openedAt:H,filledAt:null,hitTp1:false,maxHoldMs:48*H,replayVersion:1
  },m5_600,{now:51*H});
  a.equal(ltf51[simHold.exitIdx].endT,repHold.trade.closedAt,'simOneTrade 与 LedgerReplay 时间止损截止毫秒严格一致 (48h)');
  a.equal(Number(simHold.r.toFixed(2)),repHold.trade.realizedR);

  /* P2-04：挂单成交率只统计限价单，99 笔市价成交 + 1 笔限价撤单必须得 0% 而非 99% */
  const hFill=makeDecisionHost();
  hFill.s.ledger=Array.from({length:99},(_,i)=>({
    id:'m_'+i,sym:'BTCUSDT',execMode:'market',status:'tp2_win',replayVersion:1,auditComplete:true,realizedR:1,riskUsd:100,baseRiskUsd:100,effectiveAccountScale:1,openedAt:NOW-H,closedAt:NOW
  }));
  hFill.s.ledger.push({id:'lim_c1',sym:'ETHUSDT',execMode:'limit',status:'cancelled',replayVersion:1,auditComplete:true,realizedR:0,openedAt:NOW-H,closedAt:NOW});
  const sumFill=hFill.t.ledgerSummary();
  a.equal(sumFill.limitFillRate,0,'0 限价成交 + 1 限价撤单的挂单成交率必须为 0%');
  a.equal(sumFill.fillRate,0);

  /* P2-05 & P2-06：预登记每币独立分组（30 币各 1 笔产生 30 个 smallSample=true 组）+ high/trend 拦截并行写入反事实队列 */
  const stLow={version:'market-state-v1',recordMode:'shadow-forward',observedAt:NOW-1000,ltf:{intervalMs:H,key:'low/trend'},htf:{intervalMs:4*H,key:'mid/trend'}};
  const cross30=Array.from({length:30},(_,i)=>({
    id:'c30_'+i,sym:'COIN'+i+'USDT',tag:'顺势回踩闭线确认',side:'long',status:'tp2_win',
    replayVersion:1,auditComplete:true,auditError:'',realizedR:0.5,openedAt:NOW,closedAt:NOW+1000,marketState:stLow
  }));
  const uiSum=MarketStateUi.summarize(cross30);
  a.equal(uiSum.rows.length,30,'30 个不同币种各 1 笔必须拆分为 30 个独立币种组');
  a.ok(uiSum.rows.every(r=>r.n===1&&r.smallSample===true),'每组仅 1 笔时严禁跨币合并标记 smallSample=false');
  const fc30=futureCohort(MarketStateUi.exportPayload(cross30).records,{freezeEpoch:MarketStateUi.EPOCH});
  a.equal(fc30.status,'collecting','无任何单币独立组满 30 笔时，前向队列状态必须维持 collecting');

  const hGate=makeDecisionHost({
    Date:FrozenClock,MarketStateUi,
    jget:async url=>{
      if(url.includes('/fapi/v1/premiumIndex'))return [
        {symbol:'BLOCKUSDT',markPrice:'100',time:NOW},
        {symbol:'ALLOWUSDT',markPrice:'100',time:NOW}
      ];
      if(url.includes('/fapi/v1/ticker/bookTicker'))return [
        {symbol:'BLOCKUSDT',bidPrice:'99.995',askPrice:'100.005',time:NOW},
        {symbol:'ALLOWUSDT',bidPrice:'99.995',askPrice:'100.005',time:NOW}
      ];
      throw Error('offline');
    }
  });
  const cardFields={adx:28,cvd4Pct:6,spreadPct:0.01,tp1Pct:0.01,tp2Pct:0.02,netRR1:0.9,netRR2:2.0,slReason:'sl',tp1Src:'tp1',tp2Src:'tp2',reasons:['主信号'],invalidNote:'铁律'};
  const blockedPlan=mkPlan({...cardFields,sym:'BLOCKUSDT',base:'BLOCK',underlyingGroup:'BLOCKUSDT',quoteSourceAt:NOW,quoteReceivedAt:NOW,quoteAt:NOW,planCreatedAt:NOW,priceSource:'markPrice',marketState:{...stLow,ltf:{intervalMs:H,key:'high/trend'}}});
  const allowedPlan=mkPlan({...cardFields,sym:'ALLOWUSDT',base:'ALLOW',underlyingGroup:'ALLOWUSDT',quoteSourceAt:NOW,quoteReceivedAt:NOW,quoteAt:NOW,planCreatedAt:NOW,priceSource:'markPrice',marketState:stLow});
  hGate.t.setUniverse(async()=>[{sym:'BLOCKUSDT'},{sym:'ALLOWUSDT'}]);
  hGate.t.setEvaluate(async x=>({plan:x.sym==='BLOCKUSDT'?blockedPlan:allowedPlan}));
  await hGate.c.decideScan(true);
  a.deepEqual(Array.from(hGate.s.plans,x=>x.sym),['ALLOWUSDT']);
  a.deepEqual(Array.from(hGate.s.ledger,x=>x.sym),['ALLOWUSDT']);
  a.deepEqual(Array.from(hGate.s.counterfactualLedger,x=>x.sym),['BLOCKUSDT'],'被门控拦截信号必须进入独立反事实纸面队列');
  a.ok(hGate.storage.has('oif_state_counterfactual_v1'));

  /* P2-09 & P2-10：CG 公共兜底新鲜 GEX 正常输出（无 math NameError）+ 多空比实时外层时间与归档时间严格分列 */
  let py='python';
  for(const cmd of ['python','python3']){try{execFileSync(cmd,['--version'],{stdio:'ignore'});py=cmd;break}catch(e){}}
  const pyCgCheck=`
import importlib.util, json, sys, tempfile, time, urllib.request
from pathlib import Path
root = Path(sys.argv[1])
spec = importlib.util.spec_from_file_location('cg_col', root / 'cg-snapshot-collector.py')
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
now_ms = int(time.time() * 1000)
class FakeResp:
    def __init__(self, obj): self._raw = json.dumps(obj).encode('utf8')
    def read(self): return self._raw
    def __enter__(self): return self
    def __exit__(self, *a): return False
urllib.request.urlopen = lambda req, timeout=15: FakeResp({'T': now_ms - 200, 'bids': [['1480', '60'], ['1440', '200']], 'asks': [['1520', '50'], ['1560', '200']]})
with tempfile.TemporaryDirectory() as td:
    tmp = Path(td); m.ROOT = tmp
    (tmp / 'gex-snapshot.json').write_text(json.dumps({'updatedAt': now_ms - 30000, 'symbols': [{'sym': 'ETHUSDT', 'updatedAt': now_ms - 30000, 'netGex': 9.05, 'cw': 1550, 'pw': 1450, 'hvl': 1500}]}), encoding='utf8')
    out = m.fetch_public_levels('ETH')
    assert out['sources']['gex_options']['status'] == 'ok', out['sources']
    cw = next(r for r in out['rows'] if r[0] == 'gex_call_wall')
    assert cw[5] is None and cw[7]['gammaUsd1Pct'] == 9050000.0
print('CG_MATH_OK')
`;
  a.equal(execFileSync(py,['-B','-c',pyCgCheck,ROOT],{encoding:'utf8'}).trim(),'CG_MATH_OK');

  const lsBody={innerHTML:''},lsStamp={textContent:''};
  const lsCtx=vm.createContext({
    Date:class extends Date{static now(){return Date.UTC(2026,11,7,9,48)}},Math,Number,String,Array,Object,Map,Set,Promise,isFinite,encodeURIComponent,AbortSignal,
    setTimeout:()=>1,clearTimeout:()=>{},
    window:{},
    S:{dt:{sym:'SOLUSDT',rows:[{t:Date.UTC(2026,10,14,23,55),ret:1.2,top:1.3,pos:1.4,taker:0.98}]}},
    document:{querySelector:sel=>sel==='#lsBody'?lsBody:(sel==='#lsStamp'?lsStamp:null)},
    fetch:async()=>({ok:true,json:async()=>({
      global:{longShortRatio:'2.1500',timestamp:Date.UTC(2026,11,7,9,45)},
      topAccount:{longShortRatio:'2.3000',timestamp:Date.UTC(2026,11,7,9,45)},
      topPosition:{longShortRatio:'2.6000',timestamp:Date.UTC(2026,11,7,9,45)}
    })})
  });
  vm.runInContext(fs.readFileSync(path.join(ROOT,'ls-ratio.js'),'utf8'),lsCtx);
  lsCtx.window.lsRender();
  await new Promise(r=>setImmediate(r));
  a.match(lsStamp.textContent,/实时截至 UTC 12-07 09:45/);
  a.match(lsStamp.textContent,/归档走势截至 11-14 23:55/);
  a.doesNotMatch(lsStamp.textContent,/实时值 · 最新 UTC 11-14/);
});
