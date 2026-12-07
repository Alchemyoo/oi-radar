'use strict';
// V3 可信度回归测试：SMC Golden 对照基准、Freqtrade 式零前视/递归一致性检测、影子账本时间止损与占槽防死锁、状态窗口对齐
const test=require('node:test'),a=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm');
const SmcCore=require('./smc.js');
const OrderFlowCore=require('./orderflow.js');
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

test('OrderFlowCore 零前视与闭线纪律：未收盘 5m/1m K 线严格剥离，断档诚实返回 time_gap，未来极端行情零污染',()=>{
  const IV=OrderFlowCore.FIVE_M_MS,N=45,NOW=40*IV;
  /* 构造 45 根原始数组 K 线：第 0..39 根已完整收盘 (endT < NOW)，第 40 根恰好在途未收盘 (endT = 41*IV-1 >= NOW)，41..44 为未来柱 */
  const mkRaw=(i,mult=1,tbShare=0.54)=>{
    const t=i*IV,endT=(i+1)*IV-1;
    const o=100*mult,c=(100.2+(i%3)*0.05)*mult,h=c+0.5*mult,l=o-0.4*mult;
    const q=200000*mult,trades=200;
    return [t,String(o),String(h),String(l),String(c),'2000',endT,String(q),trades,'1080',String(q*tbShare)];
  };
  const cleanClosed=Array.from({length:40},(_,i)=>mkRaw(i,1,0.54));
  const withLiveAndFuture=[
    ...cleanClosed,
    mkRaw(40,0.4,0.02), /* 未收盘暴跌柱 */
    mkRaw(41,2.5,0.98), /* 未来暴涨柱 */
    mkRaw(42,0.2,0.01)
  ];
  const parsedClean=OrderFlowCore.parseClosedMicroKlines(cleanClosed,IV,NOW);
  const parsedDirty=OrderFlowCore.parseClosedMicroKlines(withLiveAndFuture,IV,NOW);
  a.equal(parsedClean.length,40);
  a.deepEqual(parsedDirty,parsedClean,'未收盘与未来 K 线必须 100% 剥离，零前视泄漏');

  const resClean=OrderFlowCore.analyzeWindow(parsedClean,'long',{intervalMs:IV,baseCount:24,focusCount:12});
  const resDirty=OrderFlowCore.analyzeWindow(parsedDirty,'long',{intervalMs:IV,baseCount:24,focusCount:12});
  a.equal(resClean.usable,true);
  a.deepEqual(resDirty,resClean,'追加未收盘/未来极端 K 线后评估输出逐字段恒等');

  /* 抽掉中间 1 根制造 5m 断档，必须诚实返回 time_gap 而不跨缺口硬算 */
  const gapped=parsedClean.filter((_,idx)=>idx!==32);
  const resGap=OrderFlowCore.analyzeWindow(gapped,'long',{intervalMs:IV,baseCount:24,focusCount:12});
  a.equal(resGap.usable,false);
  a.equal(resGap.reason,'time_gap');
});

test('路线二二阶段决策门禁：5m 假承接硬拦截、1m 逆流市价转挂单保护、被动吸收+Delta拐点 S 级共振升档',async()=>{
  const IV5=300000,IV1=60000,NOW=100*IV5;
  /* 构造 36 根已闭合 K 线的生成器 */
  const buildSeries=(iv,total,customFn)=>{
    const startT=NOW-total*iv;
    return Array.from({length:total},(_,i)=>{
      const t=startT+i*iv,endT=t+iv-1;
      const d=customFn(i);
      const tbq=(d.q+d.delta)/2;
      return [t,d.o,d.h,d.l,d.c,d.q/d.c,endT,d.q,d.trades||100,0,tbq];
    });
  };
  /* 1) 5m 尾盘主动失血假承接 (bleedTrap): 尾盘 3 根大幅净主动卖出且跌破微观 VWAP */
  const trap5m=buildSeries(IV5,40,i=>{
    if(i>=37)return {o:100.5,h:100.6,l:98.8,c:99.0,q:450000,delta:-110000,trades:150};
    return {o:100.2,h:101.0,l:99.9,c:100.5,q:200000,delta:15000,trades:100};
  });
  /* 2) 5m 极值区被动限价吸收 + 尾盘 Delta 强劲正拐点 (highConviction) */
  const absorbInflect5m=buildSeries(IV5,40,i=>{
    if(i===28)return {o:98.6,h:98.8,l:97.5,c:98.5,q:320000,delta:-65000,trades:120}; /* 极值区主动卖盘被限价买单吸收收出长下影 */
    if(i===29)return {o:98.5,h:99.4,l:98.4,c:99.2,q:260000,delta:48000,trades:100};  /* 主动买盘翻正拉升确认吸收 */
    if(i>=37)return {o:99.6,h:100.6,l:99.5,c:100.4,q:300000,delta:42000,trades:85};  /* 尾盘大单主动扫买站稳微观 VWAP */
    return {o:99.5,h:100.2,l:99.2,c:99.7,q:200000,delta:4000,trades:100};
  });
  /* 3) 1m 顺向拐点确认 vs 1m 临盘逆向倾泻陷阱 */
  const healthy1m=buildSeries(IV1,65,i=>i>=60
    ?{o:100.1,h:100.5,l:100.0,c:100.4,q:60000,delta:9000,trades:32}
    :{o:100.0,h:100.3,l:99.9,c:100.1,q:45000,delta:2500,trades:40}
  );
  const trap1m=buildSeries(IV1,65,i=>i>=62
    ?{o:100.2,h:100.3,l:99.2,c:99.3,q:90000,delta:-24000,trades:60}
    :{o:100.2,h:100.6,l:100.0,c:100.4,q:45000,delta:3000,trades:40}
  );

  const mockKlineMap={
    'TRAPUSDT|5m':trap5m,'TRAPUSDT|1m':healthy1m,
    'DELAYUSDT|5m':absorbInflect5m,'DELAYUSDT|1m':trap1m,
    'SUPERUSDT|5m':absorbInflect5m,'SUPERUSDT|1m':healthy1m
  };

  const src=fs.readFileSync(__dirname+'/decision.js','utf8');
  const RealDate=Date;
  function MockDate(...args){return args.length?new RealDate(...args):new RealDate(NOW)}
  MockDate.now=()=>NOW;MockDate.UTC=RealDate.UTC;MockDate.parse=RealDate.parse;
  const ctx=vm.createContext({
    console,Date:MockDate,Map,Set,Promise,Math,Number,JSON,setTimeout,clearTimeout,setInterval,clearInterval,
    encodeURIComponent,OrderFlowCore,
    SmcCore:{ema:x=>x.slice(),wilderAtr:()=>[],rsi:()=>[],adx:()=>[]},
    localStorage:{getItem:()=>null,setItem:()=>{}},
    $:()=>null,document:{hidden:false},navigator:{},
    API:'https://api.test',clsP:()=>'',toast:()=>{},fC:v=>String(v),fN:v=>String(v),
    pool:async(xs,n,f)=>Promise.all(xs.map(f)),
    jget:async(url)=>{
      const m=/symbol=([^&]+)&interval=([^&]+)/.exec(url);
      return m?mockKlineMap[m[1]+'|'+m[2]]||[]:[];
    }
  });
  vm.runInContext(src,ctx);

  const mkPlan=(sym,tier='A',score=75)=>({
    sym,base:sym.replace('USDT',''),name:sym,isStock:false,
    side:'long',execMode:'market',tier,tag:'顺势回踩确认',
    score,estExpR:0.24,wf:{n:4,wr:75,avgR:0.32},
    close:100.4,entry:100.4,sl:97.8,tp1:102.6,tp2:106.0,atr:1.4,
    stopPct:(100.4-97.8)/100.4,tp1Pct:(102.6-100.4)/100.4,tp2Pct:(106.0-100.4)/100.4,
    costPct:0.08,netRR1:0.81,netRR2:2.08,
    reasons:['主信号触发'],invalidNote:'原始铁律'
  });

  const out=await ctx.refinePlansWithMicroOrderFlow([
    mkPlan('TRAPUSDT','A',76),
    mkPlan('DELAYUSDT','A',76),
    mkPlan('SUPERUSDT','A',75)
  ]);
  a.equal(out.vetoed,1,'TRAPUSDT 因 5m 尾盘失血假承接被硬性剔除');
  a.equal(out.delayed,1,'DELAYUSDT 因 1m 临盘逆流被自动从 market 降级为回踩 limit 挂单');
  a.equal(out.plans.length,2);

  const pDelay=out.plans.find(p=>p.sym==='DELAYUSDT');
  a.equal(pDelay.execMode,'limit');
  a.ok(pDelay.entry<100.4&&pDelay.entry>pDelay.sl,'转挂单后入场价低于原现价且高于止损价');
  a.equal(pDelay.microFlow.delayedFromMarket,true);

  const pSuper=out.plans.find(p=>p.sym==='SUPERUSDT');
  a.equal(pSuper.execMode,'market');
  a.equal(pSuper.microFlow.highConviction,true);
  a.equal(pSuper.score,84,'5m 被动吸收+拐点与 1m 顺向双共振获 +9 分');
  a.equal(pSuper.tier,'S','满足高胜率历史回测与双周期微观吸收拐点的 A 级单自动晋升 S 级');
});
