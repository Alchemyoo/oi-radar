'use strict';
// V3 可信度回归测试：SMC Golden 对照基准、Freqtrade 式零前视/递归一致性检测、影子账本时间止损与占槽防死锁、状态窗口对齐
const test=require('node:test'),a=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm');
const SmcCore=require('./smc.js');
const MarketState=require('./market-state.js');
const MarketStateUi=require('./market-state-ui.js');
const {applyBars,nextStartTime}=require('./ledger-replay.js');
const Audit=require('./ledger-audit.js');

test('SMC Golden 基准对照：结构方向、BOS/CHoCH、OB/FVG 与评分逐项严格一致，失效 OB 绝不计分',()=>{
  const golden=JSON.parse(fs.readFileSync(__dirname+'/fixtures/smc-golden.json','utf8'));
  a.ok(golden.scenarios.length>=3);
  for(const sc of golden.scenarios){
    const got=SmcCore.analyze(sc.bars,{sLen:sc.sLen});
    const exp=sc.expected;
    a.equal(got.dir,exp.dir,sc.name+': dir');
    a.deepEqual(got.lastEvent,exp.lastEvent,sc.name+': lastEvent');
    a.deepEqual(got.events,exp.events,sc.name+': events');
    a.equal(got.obs.length,exp.obs.length,sc.name+': active obs count');
    a.ok(got.obs.every(o=>o.state!==2),sc.name+': 返回的 obs 中不得混入 state===2 失效订单块');
    a.equal(got.score,exp.score,sc.name+': score');
    a.deepEqual(got.scoreParts,exp.scoreParts,sc.name+': scoreParts');
  }
});

test('Freqtrade 式零前视与递归截断检测：未来极端暴涨/暴跌绝不污染 T 时刻任何指标、SMC 事件或市场状态',()=>{
  const H=3600000,N=260,T=200;
  const base=Array.from({length:N},(_,i)=>{
    const c=100+i*0.12+Math.sin(i*0.37)*3.2;
    const o=c+(i%2?0.4:-0.4),w=1.1+(i%5)*0.25;
    return {t:i*H,endT:(i+1)*H-1,o,h:Math.max(o,c)+w,l:Math.min(o,c)-w,c,v:500+(i%9)*40,q:(500+(i%9)*40)*c};
  });
  const pump=base.map((b,i)=>i<=T?{...b}:{...b,o:b.o*1.8,h:b.h*1.9,l:b.l*1.75,c:b.c*1.85,q:b.q*5});
  const crash=base.map((b,i)=>i<=T?{...b}:{...b,o:b.o*0.35,h:b.h*0.38,l:b.l*0.30,c:b.c*0.32,q:b.q*5});
  const trunc=base.slice(0,T+1);

  /* 1. 基础指标在 <=T 区间内逐点恒等 */
  for(const alt of [pump,crash]){
    const c0=trunc.map(b=>b.c),c1=alt.map(b=>b.c);
    a.deepEqual(SmcCore.ema(c1,20).slice(0,T+1),SmcCore.ema(c0,20));
    a.deepEqual(SmcCore.wilderAtr(alt,14).slice(0,T+1),SmcCore.wilderAtr(trunc,14));
    a.deepEqual(SmcCore.smaAtr(alt,14).slice(0,T+1),SmcCore.smaAtr(trunc,14));
    a.deepEqual(SmcCore.rsi(c1,14).slice(0,T+1),SmcCore.rsi(c0,14));
    a.deepEqual(SmcCore.adx(alt,14).slice(0,T+1),SmcCore.adx(trunc,14));
    a.deepEqual(SmcCore.rollingVwap(alt,24).slice(0,T+1),SmcCore.rollingVwap(trunc,24));
    const avAlt=SmcCore.anchoredVwap(alt,6),avTrunc=SmcCore.anchoredVwap(trunc,6);
    a.deepEqual(avAlt.bull.slice(0,T+1),avTrunc.bull,'anchoredVwap.bull 零前视不变');
    a.deepEqual(avAlt.bear.slice(0,T+1),avTrunc.bear,'anchoredVwap.bear 零前视不变');
    a.deepEqual(avAlt.bullAnchor.slice(0,T+1),avTrunc.bullAnchor);
    a.deepEqual(avAlt.bearAnchor.slice(0,T+1),avTrunc.bearAnchor);
    const vpAlt=SmcCore.volumeProfile(alt,T,{win:72,bins:24}),vpTrunc=SmcCore.volumeProfile(trunc,T,{win:72,bins:24});
    a.equal(vpAlt.poc,vpTrunc.poc,'volumeProfile.poc 零前视不变');
    a.equal(vpAlt.vah,vpTrunc.vah,'volumeProfile.vah 零前视不变');
    a.equal(vpAlt.val,vpTrunc.val,'volumeProfile.val 零前视不变');

    /* 2. MarketState.at 在全序列 vs 截断序列上对 T 时刻判定完全一致 */
    const stTrunc=MarketState.at(trunc,T,{intervalMs:H,asOf:trunc[T].endT+1});
    const stFull=MarketState.at(alt,T,{intervalMs:H,asOf:alt[T].endT+1});
    a.deepEqual(stFull,stTrunc,'MarketState 在未来剧变下保持 100% 因果不变');

    /* 3. RegimeSwitch 在 T 时刻的输出与截断序列完全一致 */
    const rsTrunc=SmcCore.calcRegimeSwitch(trunc);
    const rsAltTrunc=SmcCore.calcRegimeSwitch(alt.slice(0,T+1));
    a.deepEqual(rsAltTrunc,rsTrunc);
    const rsFull=SmcCore.calcRegimeSwitch(alt);
    a.equal(rsFull.e200[T],rsTrunc.e200[T]);
    a.equal(rsFull.sigma[T],rsTrunc.sigma[T]);
    a.equal(rsFull.chanDir[T],rsTrunc.chanDir[T]);
  }

  /* 4. SMC 在 T 时刻的结构结果不受 T+1..N 未来 K 线影响（摆动点 confirmAt=i+sLen 严格因果） */
  const smcAtT=SmcCore.analyze(trunc,{sLen:8});
  const smcPumpSlice=SmcCore.analyze(pump.slice(0,T+1),{sLen:8});
  a.deepEqual(smcPumpSlice.lastEvent,smcAtT.lastEvent);
  a.equal(smcPumpSlice.score,smcAtT.score);
});

test('LedgerReplay 时间止损 (time_exit)：到期收盘平仓、TP1 分仓兼容、任意分批重放严格幂等',()=>{
  const IV=300000;
  const mkBar=(t,h=103,l=97,c=102)=>({t,endT:t+IV-1,o:Math.min(h,Math.max(l,c)),h,l,c});
  const holdMs=12*IV; // 1 小时（12 根 5m）
  const baseTrade={
    sym:'BTCUSDT',side:'long',status:'open',style:'intraday',execMode:'market',
    entry:100,sl:90,tp1:110,tp2:120,costPct:0.10,
    openedAt:0,filledAt:0,hitTp1:false,maxHoldMs:holdMs,replayVersion:1
  };
  const bars=Array.from({length:15},(_,i)=>mkBar(i*IV,104,96,102));
  const full=applyBars(baseTrade,bars,{now:15*IV});
  a.equal(full.trade.status,'time_exit');
  a.equal(full.trade.closedAt,12*IV-1,'第 12 根闭线结束恰满 1h，触发时间止损，后续 K 线不再消费');
  a.equal(full.processed,12);
  a.equal(nextStartTime(full.trade),null);
  const expectedR=Number((((102-100)/100-0.001)/(0.10+0.001)).toFixed(2));
  a.equal(full.trade.realizedR,expectedR);

  /* 逐根与两段分批重放结果必须与一次性重放完全一致 */
  for(let split=1;split<12;split++){
    const p1=applyBars(baseTrade,bars.slice(0,split),{now:split*IV});
    a.equal(p1.trade.status,'open');
    const p2=applyBars(p1.trade,bars,{now:15*IV});
    a.deepEqual(p2.trade,full.trade);
  }

  /* 先触及 TP1 再在保本价上方横盘超时：按 72% TP1 锁利 + 28% 收盘价结算 time_exit */
  const tp1Bars=bars.map((b,i)=>i<2?mkBar(i*IV,105,99,103):(i===2?mkBar(i*IV,112,99,106):mkBar(i*IV,115,102,106)));
  const tp1Res=applyBars(baseTrade,tp1Bars,{now:15*IV});
  a.equal(tp1Res.trade.status,'time_exit');
  a.equal(tp1Res.trade.hitTp1,true);
  a.ok(tp1Res.trade.realizedR>expectedR);
});

test('decision 影子账本：新单自动注入 maxHoldMs，time_exit 纳入统计，异常旧单不卡死并发槽位',async()=>{
  const src=fs.readFileSync(__dirname+'/decision.js','utf8');
  const storage=new Map(),el={innerHTML:'',querySelectorAll:()=>[]};
  const c=vm.createContext({
    console,Date,Map,Set,Promise,Math,Number,JSON,setTimeout,clearTimeout,setInterval,clearInterval,
    SmcCore:{ema:x=>x.slice(),wilderAtr:()=>[],rsi:()=>[],adx:()=>[]},
    localStorage:{getItem:k=>storage.get(k)||null,setItem:(k,v)=>storage.set(k,v)},
    $:s=>s==='#decideHost'?el:null,document:{hidden:false},navigator:{},
    API:'https://api.test',clsP:()=>'',toast:()=>{},fC:v=>String(v),fN:v=>String(v),
    pool:async(xs,n,f)=>Promise.all(xs.map(f)),jget:async()=>{throw Error('offline')}
  });
  vm.runInContext(src.replace('  root.DECIDE=DECIDE;','  root.__t={trackPlanInLedger,ledgerSummary,decideRender};\n  root.DECIDE=DECIDE;'),c);

  /* 1. 瞬时报错 (如 HTTP 429) 的活跃 v1 持仓仍必须占住同币与同宏观桶风险槽位，杜绝重复开仓；仅显式 quarantined 后释放 */
  c.DECIDE.style='swing';
  c.DECIDE.ledger=[
    {id:'transient429',sym:'BTCUSDT',macroBucket:'CRYPTO_BETA',side:'long',status:'open',replayVersion:1,auditError:'HTTP 429',openedAt:Date.now()-3600000},
    {id:'legacy1',sym:'ETHUSDT',macroBucket:'CRYPTO_BETA',side:'long',status:'open',openedAt:Date.now()-86400000}
  ];
  const samplePlan={
    sym:'BTCUSDT',base:'BTC',name:'Bitcoin',isStock:false,macroBucket:'CRYPTO_BETA',
    side:'long',execMode:'market',tier:'S',tag:'顺势回踩',entry:90000,sl:88000,tp1:91600,tp2:94200,
    close:90000,stopPct:0.0222,costPct:0.10,riskScale:1
  };
  a.equal(c.__t.trackPlanInLedger(samplePlan,true),false,'HTTP 429 瞬时报错期间不得释放风险槽位导致重复建仓');
  c.DECIDE.ledger[0].status='quarantined';
  const ok=c.__t.trackPlanInLedger(samplePlan,true);
  a.equal(ok,true,'显式手动隔离 (quarantined) 不可恢复异常单与旧口径单后，正常释放新前向记录槽位');
  a.equal(c.DECIDE.ledger[0].maxHoldMs,48*3600000,'波段单自动注入 48h 时间止损');

  /* 2. 经 LedgerAudit 跑完 48h 横盘后自动转为 time_exit 并计入已核验笔数 */
  const IV=300000,t0=Math.ceil(c.DECIDE.ledger[0].openedAt/IV)*IV;
  const totalBars=48*12+2;
  const flatBars=Array.from({length:totalBars},(_,i)=>({t:t0+i*IV,endT:t0+(i+1)*IV-1,o:90100,h:90500,l:89500,c:90300}));
  await Audit.run([c.DECIDE.ledger[0]],{now:t0+totalBars*IV,fetchKlines:async()=>flatBars});
  a.equal(c.DECIDE.ledger[0].status,'time_exit');
  a.equal(c.DECIDE.ledger[0].auditComplete,true);
  const sum=c.__t.ledgerSummary();
  a.equal(sum.verifiedCnt,1,'time_exit 已核验记录正常计入前向验证完成笔数');
});

test('MarketStateUi：同一 1h 执行周期内（如第 25 分钟）扫描入账的状态记录正常纳入新样本，跨多根旧柱仍判过期',()=>{
  const I=3600000,asOf=MarketStateUi.EPOCH+I;
  const mkBars=(n,step,end)=>Array.from({length:n},(_,i)=>({t:end-(n-i)*step,endT:end-(n-1-i)*step-1,o:100,h:101,l:99,c:100.2}));
  const st={...MarketState.snapshot({ltf:mkBars(260,I,asOf-1),htf:mkBars(70,4*I,asOf-1),ltfIntervalMs:I,htfIntervalMs:4*I},{asOf,mode:'shadow-forward'}),observedAt:asOf};
  const midHourTrade={id:'ok25m',sym:'BTCUSDT',tag:'顺势',side:'long',status:'time_exit',openedAt:asOf+25*60*1000,filledAt:asOf+25*60*1000,auditComplete:true,auditError:'',replayVersion:1,realizedR:0.25,marketState:st};
  const twoHoursLate={...midHourTrade,id:'late2h',openedAt:asOf+2*I};

  const sum=MarketStateUi.summarize([midHourTrade,twoHoursLate]);
  a.equal(sum.closed,1,'整点后第 25 分钟触发的 time_exit 记录正常进入统计');
  a.equal(sum.excluded,1,'滞后 2 小时的陈旧状态记录被排除');

  const exp=MarketStateUi.exportPayload([midHourTrade,twoHoursLate]).records;
  a.equal(exp[0].recordMode,'shadow-forward');
  a.equal(exp[0].status,'closed');
  a.equal(exp[1].recordMode,'stale-context');
});
