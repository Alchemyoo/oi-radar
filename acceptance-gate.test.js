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
  return {
    sym:'BTCUSDT',base:'BTC',name:'BTC',side:'long',isStock:false,
    entry:100,sl:99,tp1:101,tp2:102,stopPct:0.01,costPct:0.10,riskScale:1,
    execMode:'market',tier:'S',tag:'顺势回踩闭线确认',close:100,estExpR:0.25,
    ...extra
  };
}

const flushMicro=async()=>{for(let i=0;i<10;i++)await Promise.resolve()};

test('A/P1-2 & P1-5：跨页面风控仓位预算、半仓系数、杠杆上限与 oif_risk_cfg 存储完全一致',()=>{
  /* 1. 0.5R 半仓计划传入单币作战室后，名义仓位与实担风险完全一致，绝不翻倍越权 */
  const h=makeDecisionHost();
  vm.runInContext(fs.readFileSync(path.join(ROOT,'smc.js'),'utf8'),h.c);
  h.s.accountUsd=5000;h.s.riskUsd=100;
  const pHalf=mkPlan({riskScale:0.5,estExpR:0.2});
  const expectedHalf=h.t.calcSizing(pHalf);
  h.t.decideOpenInCockpit(pHalf,[pHalf]);
  const actualHalf=h.c.SmcState.riskCalc();
  a.ok(Math.abs(actualHalf.riskUsd-expectedHalf.effectiveRiskUsd)<1e-9,'0.5R 实担风险严格等于 $50');
  a.ok(Math.abs(actualHalf.notional-expectedHalf.notional)<1e-6,'0.5R 名义仓位与决策页完全一致');

  /* 2. 小本金触发 5x 杠杆上限时，作战室同样遵守 $500 封顶与 $5.50 实担风险 */
  h.s.accountUsd=100;h.s.riskUsd=100;
  const pCap=mkPlan({riskScale:1.0});
  const expectedCap=h.t.calcSizing(pCap);
  a.equal(expectedCap.notional,500);
  a.ok(Math.abs(expectedCap.effectiveRiskUsd-5.5)<1e-9);
  h.t.decideOpenInCockpit(pCap,[pCap]);
  const actualCap=h.c.SmcState.riskCalc();
  a.equal(actualCap.notional,500);
  a.ok(Math.abs(actualCap.riskUsd-5.5)<1e-9);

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
  h.s.accountUsd=100;h.s.riskUsd=100; // 1 账户 R = $100
  h.t.trackPlanInLedger(mkPlan(),false);
  const tr=h.s.ledger[0];
  a.ok(Math.abs(tr.riskUsd-5.5)<1e-9);
  Object.assign(tr,{status:'sl_loss',realizedR:-1,auditComplete:true,closedAt:Date.now()});
  const sum=h.t.ledgerSummary();
  a.ok(Math.abs(sum.totUsd-(-5.5))<1e-9);
  a.ok(Math.abs(sum.totR-(sum.totUsd/h.s.riskUsd))<1e-9,'账户净 R 必须等于 -$5.5 / $100 = -0.055R');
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

  /* 同币及同宏观桶 CRYPTO_BETA|long 均必须拒绝重复自动建仓 */
  a.equal(h.t.trackPlanInLedger(mkPlan(),true),false);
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

# 5. 部署压缩包逐字节同步校验 & cg-snapshot levelsMeta 校验
zip_cnt = zip_tool.verify_zip(root, root / 'oi-radar-deploy.zip')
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
  const btcMeta={
    sym:'BTCUSDT',base:'BTC',name:'BTC',isStock:false,sectorKey:'crypto',sectorName:'加密永续',underlyingGroup:'BTCUSDT',
    px:nowPx,quoteAt:Date.now(),priceSource:'markPrice',chg24:7.5,excess24:0,vol24:16e9,spreadPct:0.01,fr:0.00005
  };
  const wfPass={n:12,wr:66.7,tp1Rate:75,avgR:0.22,shrunkR:0.18,limPass:true,limAvgR:0.15,limFillRate:0.85,pass:true};
  const plan=h.t.detectDirectionalSetup('long',btcMeta,closed15,closed1h,closed4hBearLag,{t:220*M15,c:nowPx},SmcCore.analyze(closed1h,{sLen:8}),SmcCore.analyze(closed15,{sLen:10}),wfPass,0.0009);
  a.ok(plan,'日内基准 12h 涨幅 >5.5% 的健康趋势日中，BTC (excess24=0) 顺势回踩不得被误杀');
  a.equal(plan.side,'long');
  a.equal(plan.indepLeader,true,'滞后 4h 尚未完成多头排列时，自动开启 0.5R 半仓风险护盾');
});
