'use strict';
// V3 可信度回归测试：SMC Golden 对照基准、Freqtrade 式零前视/递归一致性检测、影子账本时间止损与占槽防死锁、状态窗口对齐
const test=require('node:test'),a=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm');
const SmcCore=require('./smc.js');
const OrderFlowCore=require('./orderflow.js');
const MetaLabelCore=require('./meta-label.js');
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

test('MetaLabelCore 零前视、缺值防伪与时效契约：未收盘/未来柱严格剥离、缺 tbq/5m 流绝不补零且禁硬否决、断档与陈旧标未验证',()=>{
  const H=MetaLabelCore.HOUR_MS,N=90,NOW=N*H;
  const mkRaw1h=(i,mult=1,tbqVal='auto')=>{
    const t=i*H,endT=(i+1)*H-1;
    const c=(120+i*0.18+Math.sin(i*0.33)*2.2)*mult;
    const o=c-0.3*mult,h=c+1.1*mult,l=o-0.9*mult,q=350000*mult;
    const tbq=tbqVal==='auto'?String(q*0.55):tbqVal;
    return [t,String(o),String(h),String(l),String(c),String(q/c),endT,String(q),420,'0',tbq];
  };
  const cleanRaw=Array.from({length:N},(_,i)=>mkRaw1h(i,1,'auto'));
  const dirtyRaw=[
    ...cleanRaw,
    mkRaw1h(N,0.25,'auto'),   /* 在途未收盘暴跌柱 (endT = (N+1)H-1 >= NOW) */
    mkRaw1h(N+1,2.80,'auto')  /* 未来暴涨柱 */
  ];
  const parsedClean=MetaLabelCore.parseClosedBarsStrict(cleanRaw,H,NOW);
  const parsedDirty=MetaLabelCore.parseClosedBarsStrict(dirtyRaw,H,NOW);
  a.equal(parsedClean.length,N);
  a.deepEqual(parsedDirty,parsedClean,'未收盘与未来 1h K 线必须 100% 剥离');

  const flowOk={usable:true,tail3DeltaPct:12.5,trap:false,highConviction:true,passiveAbsorption:true,deltaInflection:true};
  const evClean=MetaLabelCore.evaluateCandidate(parsedClean,'long',{intervalMs:H,flow5m:flowOk,microVerified:true,asOf:NOW,expectedClosedEnd:NOW-1});
  const evDirty=MetaLabelCore.evaluateCandidate(parsedDirty,'long',{intervalMs:H,flow5m:flowOk,microVerified:true,asOf:NOW,expectedClosedEnd:NOW-1});
  a.equal(evClean.usable,true);
  a.equal(evClean.verified,true);
  a.deepEqual(evDirty,evClean,'追加未收盘/未来极端 K 线后元标签概率与特征归因逐项恒等');

  /* 1) 1h 时间断档必须返回 unverified，绝不跨缺口硬算概率 */
  const gapped=parsedClean.filter((_,idx)=>idx!==60);
  const evGap=MetaLabelCore.evaluateCandidate(gapped,'long',{intervalMs:H,flow5m:flowOk,microVerified:true});
  a.equal(evGap.usable,false);
  a.equal(evGap.grade,'unverified');
  a.equal(evGap.qualityReason,'time_gap');
  a.equal(evGap.hardVeto,false);

  /* 2) 陈旧 1h 闭合窗口 (滞后 6 小时) 必须标 stale_ltf_window / unverified */
  const evStale=MetaLabelCore.evaluateCandidate(parsedClean,'long',{intervalMs:H,flow5m:flowOk,microVerified:true,asOf:NOW+6*H});
  a.equal(evStale.usable,false);
  a.equal(evStale.grade,'unverified');
  a.equal(evStale.qualityReason,'stale_ltf_window');

  /* 3) 缺失主动买量 tbq (null/'')：严禁补 0 伪造 -100% 卖盘，必须标 partialFeatures 且禁用硬否决与升 S */
  const rawMissingTbq=cleanRaw.map((r,idx)=>idx===N-1?[r[0],r[1],r[2],r[3],r[4],r[5],r[6],r[7],r[8],r[9],null]:r);
  const barsMissingTbq=MetaLabelCore.parseClosedBarsStrict(rawMissingTbq,H,NOW);
  a.equal(barsMissingTbq[N-1].tbq,null,'缺失 tbq 须严格保留 null');
  a.equal(barsMissingTbq[N-1].delta,null,'缺失 tbq 时 delta 须保留 null 而非 -q');

  /* 构造一棵极低概率测试模型 (rawMargin=-2.0 => P≈11.9% < 0.42) 验证缺流时绝不误触发硬否决 */
  const ForceVetoModel={
    ...MetaLabelCore.DEFAULT_MODEL,
    lightgbm:{nTrees:1,maxDepth:1,numLeaves:2,learningRate:0.1,trees:[{l:-2.0,ev:-2.0}]}
  };
  const evPartialLow=MetaLabelCore.evaluateCandidate(barsMissingTbq,'long',{
    intervalMs:H,flow5m:flowOk,microVerified:true,asOf:NOW,expectedClosedEnd:NOW-1,model:ForceVetoModel
  });
  a.equal(evPartialLow.usable,true);
  a.equal(evPartialLow.verified,false);
  a.equal(evPartialLow.partialFeatures,true);
  a.equal(evPartialLow.features.values.ltf_cvd4_dir,null);
  a.equal(evPartialLow.hardVeto,false,'缺失主动买量字段时即使树输出 <0.42 也严禁硬否决');
  a.equal(evPartialLow.allowUpgradeS,false);
  a.match(evPartialLow.badge,/缺流仅参考/);
});

test('路线三决策引擎三级过滤集成：低胜算硬拦截、边缘区 0.5R 半仓保护、高确信升 S、缺流与 15m 跨周期禁硬否决',async()=>{
  const H=3600000,M15=900000,N=110,NOW=N*H;
  const buildCleanKlines=(iv,total,missingLastTbq=false)=>{
    const startT=NOW-total*iv;
    return Array.from({length:total},(_,i)=>{
      const t=startT+i*iv,endT=t+iv-1;
      const c=150+i*0.2+Math.sin(i*0.3)*1.8;
      const o=c-0.25,h=c+0.9,l=o-0.7,q=280000;
      return [t,o,h,l,c,q/c,endT,q,260,0,missingLastTbq&&i===total-1?null:q*0.56];
    });
  };
  const k1hFull=buildCleanKlines(H,N,false);
  const k1hNoTbq=buildCleanKlines(H,N,true);
  const k15mFull=buildCleanKlines(M15,120,false);

  /* 用受控确定性单树模型分别按入场特征 dist_e20_atr / m5_flow_score 精确覆盖 4 个概率区间 (<0.42, 0.42..0.48, >=0.56) */
  const CustomModel={
    ...MetaLabelCore.DEFAULT_MODEL,
    thresholds:{vetoBelow:0.42,halfRiskBelow:0.48,boostAbove:0.53,highConvictionAbove:0.56},
    lightgbm:{
      nTrees:1,maxDepth:2,numLeaves:3,learningRate:0.1,
      trees:[{
        f:11,t:-0.5,d:true,m:'NaN',ev:0.0,
        L:{l:-0.85,ev:-0.85}, /* m5_flow_score <= -0.5 或 NaN -> P = sigmoid(-0.85) ≈ 29.9% (<0.42) */
        R:{
          f:11,t:0.2,d:true,m:'None',ev:0.1,
          L:{l:-0.20,ev:-0.20}, /* -0.5 < m5_flow_score <= 0.2 -> P = sigmoid(-0.20) ≈ 45.0% (0.42..0.48 半仓) */
          R:{l:0.55,ev:0.55}    /* m5_flow_score > 0.2 -> P = sigmoid(0.55) ≈ 63.4% (>=0.56 高确信) */
        }
      }]
    }
  };
  const customMlCore=Object.assign({},MetaLabelCore,{
    evaluateCandidate:(bars,side,opts)=>MetaLabelCore.evaluateCandidate(bars,side,{...opts,model:CustomModel})
  });

  const mockKlineMap={
    'VETO1H|1h':k1hFull,
    'HALF1H|1h':k1hFull,
    'HIGH1H|1h':k1hFull,
    'PARTIAL1H|1h':k1hNoTbq,
    'CROSS15M|15m':k15mFull
  };

  const src=fs.readFileSync(__dirname+'/decision.js','utf8');
  const RealDate=Date;
  function MockDate(...args){return args.length?new RealDate(...args):new RealDate(NOW)}
  MockDate.now=()=>NOW;MockDate.UTC=RealDate.UTC;MockDate.parse=RealDate.parse;
  const ctx=vm.createContext({
    console,Date:MockDate,Map,Set,Promise,Math,Number,JSON,setTimeout,clearTimeout,setInterval,clearInterval,
    encodeURIComponent,OrderFlowCore,SmcCore,MetaLabelCore:customMlCore,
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

  const mkPlan=(sym,f5,microOk=true,score=77)=>({
    sym,base:sym,name:sym,isStock:false,
    side:'long',execMode:'market',tier:'A',tag:'顺势回踩确认',indepLeader:false,
    score,estExpR:0.25,wf:{n:4,wr:75,avgR:0.30},
    close:172,entry:172,sl:168,tp1:176,tp2:181,atr:1.5,
    stopPct:4/172,tp1Pct:4/172,tp2Pct:9/172,costPct:0.08,netRR1:0.9,netRR2:2.1,
    reasons:['主信号触发'],invalidNote:'原始铁律',
    microFlow:{usable:microOk,verified:microOk,grade:'neutral',badge:'📊 微观中性',_flow5m:f5}
  });

  ctx.DECIDE.style='swing';
  const swingOut=await ctx.refinePlansWithMetaLabel([
    mkPlan('VETO1H',{usable:true,tail3DeltaPct:-20,trap:false}),                  /* m5_flow_score = -0.80 -> P≈29.9% -> 硬否决 */
    mkPlan('HALF1H',{usable:true,tail3DeltaPct:0,trap:false}),                    /* m5_flow_score = 0.00  -> P≈45.0% -> 0.5R 半仓保护 */
    mkPlan('HIGH1H',{usable:true,tail3DeltaPct:12,highConviction:true},true,77),  /* m5_flow_score = +1.28 -> P≈63.4% -> +5分且升 S */
    mkPlan('PARTIAL1H',{usable:true,tail3DeltaPct:-20,trap:false})                /* 缺 1h tbq -> P≈29.9% 但缺流仅参考，绝不硬否决 */
  ]);
  a.equal(swingOut.vetoed,1,'仅全特征就绪且 P_lgb<0.42 的 VETO1H 被拦截');
  a.equal(swingOut.plans.length,3);

  const pHalf=swingOut.plans.find(p=>p.sym==='HALF1H');
  a.equal(pHalf.indepLeader,true,'0.42..0.48 边缘通过单自动开启 indepLeader (0.5R 半仓保护)');
  a.equal(pHalf.metaLabel.halfRiskRecommend,true);

  const pHigh=swingOut.plans.find(p=>p.sym==='HIGH1H');
  a.equal(pHigh.tier,'S','全特征高确信单 (>=0.56 且总分>=80、回测胜率>=62%) 自动晋升 S 级');
  a.equal(pHigh.score,82);
  a.ok(!('_flow5m' in pHigh.microFlow),'内部临时字段 _flow5m 已被清理');

  const pPart=swingOut.plans.find(p=>p.sym==='PARTIAL1H');
  a.equal(pPart.metaLabel.verified,false);
  a.equal(pPart.metaLabel.partialFeatures,true);
  a.match(pPart.metaLabel.badge,/缺流仅参考/);

  /* 切换至 15m 日内模式 (isCrossTimeframe=true)：即使 P_lgb<0.42 也严禁跨周期硬否决 */
  ctx.DECIDE.style='intraday';
  const intraOut=await ctx.refinePlansWithMetaLabel([
    mkPlan('CROSS15M',{usable:true,tail3DeltaPct:-20,trap:false})
  ]);
  a.equal(intraOut.vetoed,0,'15m 日内跨周期模式下严禁使用 1h 元标签阈值硬否决');
  a.equal(intraOut.plans.length,1);
  a.equal(intraOut.plans[0].metaLabel.grade,'cross_tf_ref');
  a.match(intraOut.plans[0].metaLabel.badge,/15m跨周期参考/);
});

test('GexState 单标的真实时间戳隔离与 Deribit 实时直连完整交割表（含 XRP 小数行权价 0d8）自愈测试',async()=>{
  const NOW=Date.UTC(2026,11,7,13,30,0);
  const RealDate=Date;
  function MockDate(...args){return args.length?new RealDate(...args):new RealDate(NOW)}
  MockDate.now=()=>NOW;MockDate.UTC=RealDate.UTC;MockDate.parse=RealDate.parse;

  const mockSnap={
    updatedAt:NOW-60000,
    symbols:[
      /* 模拟 --merge-existing 中某只旧归档美股保留了 20 小时前的真实采集时间，绝不能被顶层 updatedAt 洗白 */
      {sym:'AAPLUSDT',src:'Yahoo期权',updatedAt:NOW-20*3600000,spot:345,netGex:-80,cw:350,pw:340,hvl:346,pcr:0.9,mainExp:'2026-12-11',strikes:[[340,100,200,-1],[350,300,80,2]],exps:[['2026-12-11',680,400,280,0.7,345,350,340]]},
      {sym:'SPYUSDT',src:'Nasdaq期权',updatedAt:NOW-60000,spot:728,netGex:-1200,cw:750,pw:700,hvl:738,pcr:1.2,mainExp:'2026-12-11',strikes:[[700,200,900,-8],[750,850,150,7]],exps:[['2026-12-11',2100,1050,1050,1.0,725,750,700]]}
    ]
  };
  const mockUsdcDeribit={
    result:[
      {instrument_name:'XRP_USDC-18DEC26-0d6-P',open_interest:1800,underlying_price:0.80,mark_iv:62},
      {instrument_name:'XRP_USDC-18DEC26-0d75-P',open_interest:1400,underlying_price:0.80,mark_iv:58},
      {instrument_name:'XRP_USDC-18DEC26-0d8-C',open_interest:1200,underlying_price:0.80,mark_iv:56},
      {instrument_name:'XRP_USDC-18DEC26-0d9-C',open_interest:1600,underlying_price:0.80,mark_iv:60},
      {instrument_name:'XRP_USDC-18DEC26-1d1-C',open_interest:2400,underlying_price:0.80,mark_iv:65}
    ]
  };

  const hostDom={innerHTML:'',querySelectorAll:()=>[]};
  const ctx=vm.createContext({
    console,Date:MockDate,Intl,Map,Set,Promise,Math,Number,String,Array,Object,JSON,isFinite,
    setTimeout,clearTimeout,setInterval:()=>1,clearInterval:()=>{},
    API:'https://api.test',
    $:sel=>sel==='#stockHost'?hostDom:null,
    document:{hidden:false},
    esc:s=>String(s??''),clsP:()=>'',fPrice:v=>String(v),fC:v=>String(v),toast:()=>{},
    fetch:async()=>({ok:true,json:async()=>({generatedAt:NOW,coins:[]})}),
    jget:async(url)=>{
      if(url.startsWith('gex-snapshot.json'))return mockSnap;
      if(url.includes('currency=USDC'))return mockUsdcDeribit;
      if(url.includes('currency=BTC')||url.includes('currency=ETH'))return {result:[]};
      return [];
    }
  });
  vm.runInContext(fs.readFileSync(__dirname+'/stock.js','utf8'),ctx);

  await ctx.GexState.loadQuiet(true);
  a.equal(ctx.GexState.freshOf('AAPLUSDT',6*3600000,NOW),null,'旧合并标的必须保留自身 20h 前时间戳，严禁被顶层 updatedAt 洗白');
  a.equal(ctx.GexState.freshOf('SPYUSDT',6*3600000,NOW).cw,750,'新鲜采集标的正常通过 6h 新鲜度门禁');

  await ctx.GexState.refreshCryptoLive(true);
  const xrp=ctx.GexState.freshOf('XRPUSDT',6*3600000,NOW);
  a.ok(xrp,'XRP_USDC 小数行权价 (0d6 / 1d1) 必须正常解析生成实时期权墙');
  a.equal(xrp.pw,0.6);
  a.equal(xrp.cw,1.1);
  a.equal(xrp.mainExp,'2026-12-18');
  a.ok(Array.isArray(xrp.exps)&&xrp.exps.length===1&&xrp.maxPain!=null,'Deribit 实时直连必须补齐完整到期日明细表与 Max Pain');
});

test('防山顶追高与防破位接飞刀（零砍单保频率机制）：正常回踩维持市价，BTC 1h 巨量派发或过热追高自动转结构挂单，未成交挂单遇派发自动撤单',async()=>{
  const H=3600000,NOW=150*H;
  const RealDate=Date;
  function MockDate(...args){return args.length?new RealDate(...args):new RealDate(NOW)}
  MockDate.now=()=>NOW;MockDate.UTC=RealDate.UTC;MockDate.parse=RealDate.parse;

  /* 构造一组带真实摆动结构且满足战法①顺势回踩 EMA20 闭线确认的 1h+4h K 线 */
  const closed1h=Array.from({length:120},(_,i)=>{
    const wave=Math.sin(i*0.45)*3.2;
    const base=100+i*0.18+wave;
    const isPrev=(i===118),isLast=(i===119);
    const mid=100+i*0.18;
    const c=isPrev?(mid-1.8):(isLast?(mid+0.9):base);
    const o=isLast?(mid-1.2):(isPrev?(c+0.9):(c-0.25));
    const h=Math.max(o,c)+0.85,l=isPrev?(mid-2.9):(isLast?(o-0.5):(Math.min(o,c)-0.85));
    return {t:i*H,endT:(i+1)*H-1,o,h,l,c,v:5000,q:500000,tbq:340000,delta:isPrev?-40000:180000};
  });
  const closed4h=Array.from({length:60},(_,i)=>{
    const c=92+i*0.55+Math.sin(i*0.48)*1.6;
    return {t:i*4*H,endT:(i+1)*4*H-1,o:c-0.7,h:c+1.2,l:c-1.1,c,v:18000,q:1800000,tbq:1150000,delta:500000};
  });

  const src=fs.readFileSync(__dirname+'/decision.js','utf8').replace(
    '  root.DECIDE=DECIDE;',
    '  root.__test={detectDirectionalSetup};root.DECIDE=DECIDE;'
  );
  const ctx=vm.createContext({
    console,Date:MockDate,Intl,Map,Set,Promise,Math,Number,String,Array,Object,JSON,isFinite,
    encodeURIComponent,SmcCore,OrderFlowCore,MetaLabelCore,
    setTimeout,clearTimeout,setInterval:()=>1,clearInterval:()=>{},
    localStorage:{getItem:()=>null,setItem:()=>{}},
    $:()=>null,document:{hidden:false},navigator:{},
    API:'https://api.test',clsP:()=>'',toast:()=>{},fC:v=>String(v),fN:v=>String(v),
    pool:async(xs,n,f)=>Promise.all(xs.map(f)),
    jget:async()=>[]
  });
  vm.runInContext(src,ctx);

  const nowPx=closed1h.at(-1).c;
  const meta={
    sym:'DOGEUSDT',base:'DOGE',name:'DOGE',isStock:false,sectorKey:'crypto',sectorName:'加密永续',underlyingGroup:'DOGEUSDT',
    px:nowPx,quoteSourceAt:NOW,quoteReceivedAt:NOW,quoteAt:NOW,priceSource:'markPrice',
    chg24:6.2,excess24:1.2,vol24:800e6,spreadPct:0.02,fr:0.0001
  };
  const wfOk={n:6,wr:66.7,tp1Rate:75,avgR:0.25,shrunkR:0.20,limPass:true,limAvgR:0.12,limFillRate:0.85,pass:true};
  const hSmc=SmcCore.analyze(closed4h,{sLen:8}),lSmc=SmcCore.analyze(closed1h,{sLen:10});

  /* 1. 正常健康多头顺风：维持 market 现价直入，零误杀 */
  ctx.DECIDE.style='swing';
  ctx.DECIDE.benchData={crypto:{usable:true,bull:true,bear:false,climaxDump:false,shockDump:false,b1hDeltaPct:7.5}};
  const planNormal=ctx.__test.detectDirectionalSetup('long',meta,closed1h,closed4h,null,{t:120*H,c:nowPx},hSmc,lSmc,wfOk,0.001);
  a.ok(planNormal,'正常顺风回踩信号正常生成');
  a.equal(planNormal.execMode,'market');

  /* 2. 当 BTC 出现 1h 巨量主动卖盘派发 (climaxDump=true, Delta=-11.8%) 时：信号数量不丢（仍返回有效 plan），但自动由 market 降级为结构支撑 limit 单 */
  ctx.DECIDE.benchData={crypto:{usable:true,bull:true,bear:false,climaxDump:true,shockDump:false,b1hDeltaPct:-11.8}};
  const planClimax=ctx.__test.detectDirectionalSetup('long',meta,closed1h,closed4h,null,{t:120*H,c:nowPx},hSmc,lSmc,wfOk,0.001);
  a.ok(planClimax,'BTC 1h 冲顶派发时不得一刀切删单导致踏空或零信号');
  a.equal(planClimax.execMode,'limit','市价追多必须自动柔性降级为下方结构回踩限价挂单');
  a.ok(planClimax.entry<nowPx&&planClimax.entry>planClimax.sl,'转挂单后入场价显著低于现价且高于硬止损');
  a.match(planClimax.invalidNote,/卖盘破位/);
});

test('20261207-2131 验收十五项回归门禁：元标签域外/时效/模型结构校验/缺基础量/禁布尔强转、词法 API 解析、反事实落盘错误保留、同币跨战法/周期诊断隔离及 Deribit 08:00 UTC 同日交割门禁',async()=>{
  const MarketStateUi=require('./market-state-ui.js');
  const Diagnostics=require('./tools/market-state-diagnostics.js');
  const H=3600000,M5=300000,NOW=Date.UTC(2026,11,7,21,0,0);
  const mkRaw=(iv,n,end=NOW)=>Array.from({length:n},(_,i)=>{
    const c=100+i*0.06+Math.sin(i*0.6)*2,o=c-0.1,h=c+1,l=c-1,t=end-(n-i)*iv;
    return [t,o,h,l,c,100,t+iv-1,10000,100,60,6000];
  });
  const rawH=mkRaw(H,160),raw5=mkRaw(M5,72);
  const bars=MetaLabelCore.parseClosedBarsStrict(rawH,H,NOW);
  const flow=OrderFlowCore.analyzeWindow(OrderFlowCore.parseClosedMicroKlines(raw5,M5,NOW),'long',{intervalMs:M5,asOf:NOW,expectedClosedEnd:NOW-1});
  const baseOpts={intervalMs:H,asOf:NOW,expectedClosedEnd:NOW-1,flow5m:flow,microVerified:true};

  /* O1: 美股域外 / 非回踩战法域外 / 30m 非训练周期 均须标 verified=false 且禁硬否决/升S */
  const evStock=MetaLabelCore.evaluateCandidate(bars,'long',{...baseOpts,isStock:true,isOutOfDomain:true});
  a.equal(evStock.verified,false);
  a.equal(evStock.qualityReason,'out_of_domain_stock');
  a.equal(evStock.allowUpgradeS,false);
  a.equal(evStock.scoreDelta,0);

  const evStrategy=MetaLabelCore.evaluateCandidate(bars,'long',{...baseOpts,isOutOfDomain:true,setupTag:'流动性扫损反转'});
  a.equal(evStrategy.verified,false);
  a.equal(evStrategy.qualityReason,'out_of_domain_strategy');
  a.equal(evStrategy.scoreDelta,0);

  const bars30m=MetaLabelCore.parseClosedBarsStrict(mkRaw(1800000,160),1800000,NOW);
  const ev30m=MetaLabelCore.evaluateCandidate(bars30m,'long',{...baseOpts,intervalMs:1800000,isCrossTimeframe:false});
  a.equal(ev30m.verified,false);
  a.equal(ev30m.qualityReason,'untrained_timeframe');
  a.equal(ev30m.scoreDelta,0);

  /* O2: 过期 5m 微观流 asOf 与未来模型时间戳必须拦截 */
  const evStale5m=MetaLabelCore.evaluateCandidate(bars,'long',{...baseOpts,flow5m:{...flow,asOf:NOW-20*60000}});
  a.equal(evStale5m.verified,false);
  a.equal(evStale5m.qualityReason,'stale_5m_flow');
  a.equal(evStale5m.allowUpgradeS,false);

  const futureModel={...JSON.parse(JSON.stringify(MetaLabelCore.DEFAULT_MODEL)),generatedAt:NOW+24*H};
  MetaLabelCore.setActiveModel(futureModel);
  const evFutureModel=MetaLabelCore.evaluateCandidate(bars,'long',baseOpts);
  a.equal(evFutureModel.usable,false);
  a.equal(evFutureModel.qualityReason,'future_model_timestamp');
  MetaLabelCore.setActiveModel(MetaLabelCore.DEFAULT_MODEL);

  /* O3: 损坏树结构、乱序特征、非法阈值、篡改哈希、显式非法 override 均须拒绝 */
  const featOk=MetaLabelCore.extractFeatures(bars,'long',baseOpts);
  for(const mut of [
    m=>{delete m.logisticRegression.medians},
    m=>{m.features.reverse()},
    m=>{m.lightgbm.trees=[{f:999,t:0,d:true,m:'NaN',ev:0,L:{l:1,ev:1}}]},
    m=>{m.thresholds={vetoBelow:'bad',halfRiskBelow:'bad',boostAbove:'bad',highConvictionAbove:'bad'}},
    m=>{m.modelSha256='0'.repeat(64)}
  ]){
    const bad=JSON.parse(JSON.stringify(MetaLabelCore.DEFAULT_MODEL));
    mut(bad);
    a.equal(MetaLabelCore.setActiveModel(bad),false);
  }
  const badOverride=MetaLabelCore.predictFromFeatures(featOk,{model:{schemaVersion:2},microVerified:true});
  a.equal(badOverride.usable,false);
  a.equal(badOverride.qualityReason,'invalid_model');
  a.equal(MetaLabelCore.predictFromFeatures({usable:true,vector:[],partialFeatures:false},{microVerified:true}).qualityReason,'invalid_feature_vector');

  /* O4 & O5: 缺基础量 v 拒绝近似；boolean true 严禁强转为 1 */
  const rawNoV=rawH.map(k=>{const c=k.slice();c[5]=null;return c});
  const parsedNoV=MetaLabelCore.parseClosedBarsStrict(rawNoV,H,NOW);
  a.equal(parsedNoV.at(-1).v,null);
  const evNoV=MetaLabelCore.evaluateCandidate(parsedNoV,'long',baseOpts);
  a.equal(evNoV.usable,false);
  a.equal(evNoV.qualityReason,'missing_base_volume');

  const rawBoolTbq=rawH.map((k,idx)=>{const c=k.slice();if(idx===rawH.length-1)c[10]=true;return c});
  const parsedBool=MetaLabelCore.parseClosedBarsStrict(rawBoolTbq,H,NOW);
  a.equal(parsedBool.at(-1).tbq,null);
  a.equal(parsedBool.at(-1).delta,null);
  const evBool=MetaLabelCore.evaluateCandidate(parsedBool,'long',baseOpts);
  a.equal(evBool.verified,false);

  /* E1: 顶层词法 const API 解析与网络错误分类（严禁吞错伪报 K 线不足） */
  const vmCalls=[];
  const vmCtx=vm.createContext({console,Date,setTimeout,clearTimeout,AbortController,__calls:vmCalls});
  vm.runInContext(`const API='https://www.binance.com';const jget=async(u)=>{__calls.push(u);throw new Error('upstream_503')};`,vmCtx);
  vm.runInContext(fs.readFileSync(__dirname+'/meta-label.js','utf8'),vmCtx);
  const errBundle=await vmCtx.MetaLabelCore.fetchSymbolMetaBundle('BTCUSDT',{nowMs:NOW});
  a.ok(vmCalls.every(u=>u.startsWith('https://www.binance.com/')),'必须优先读取顶层词法 const API');
  a.equal(errBundle.closed1h.length,0);
  a.match(errBundle.error1h,/upstream_503/);

  /* L1: 反事实账本 QuotaExceededError 在主键 saveLedger 成功后仍必须保留 storageErr 与告警 */
  const toasts=[],store=new Map();
  const decSrc=fs.readFileSync(__dirname+'/decision.js','utf8').replace(
    '  root.DECIDE=DECIDE;',
    '  root.__testL1={recordBlockedCounterfactuals,saveLedger};root.DECIDE=DECIDE;'
  );
  const l1Ctx=vm.createContext({
    console,Date,Intl,Map,Set,Promise,Math,Number,String,Array,Object,JSON,isFinite,
    encodeURIComponent,SmcCore,
    setTimeout:()=>1,clearTimeout:()=>{},setInterval:()=>1,clearInterval:()=>{},
    localStorage:{
      getItem:k=>store.get(k)||null,
      setItem:(k,v)=>{if(k==='oif_state_counterfactual_v1')throw new Error('QuotaExceededError cf');store.set(k,v)}
    },
    $:()=>null,document:{hidden:false},navigator:{},
    API:'https://api.test',clsP:()=>'',toast:msg=>toasts.push(msg),fC:String,fN:String,
    pool:async(xs,n,f)=>Promise.all(xs.map(f)),jget:async()=>[]
  });
  vm.runInContext(decSrc,l1Ctx);
  const nowL1=Date.now();
  const addedCf=l1Ctx.__testL1.recordBlockedCounterfactuals([{
    sym:'BLOCKUSDT',base:'BLOCK',side:'long',entry:100,sl:98,tp1:102,tp2:105,stopPct:0.02,costPct:0.1,
    execMode:'market',tier:'A',tag:'顺势回踩确认',
    quoteSourceAt:nowL1,quoteReceivedAt:nowL1,quoteAt:nowL1,planCreatedAt:nowL1,priceSource:'markPrice',
    marketState:{version:'market-state-v1',recordMode:'shadow-forward',observedAt:nowL1-1000,ltf:{intervalMs:H,key:'high/trend'},htf:{intervalMs:4*H,key:'mid/trend'}}
  }]);
  a.equal(addedCf,1);
  l1Ctx.__testL1.saveLedger();
  a.match(l1Ctx.DECIDE.storageErr,/反事实/);
  a.ok(toasts.some(t=>/反事实/.test(t)));

  /* L2, L3, L4: 同币不同战法/不同周期/允许vs反事实队列严格分桶隔离，且 Markdown 报告真实输出前向统计 */
  const mkRec=(sym,tag,iv,key,i)=>({
    id:'t_'+i+'_'+tag+'_'+iv+'_'+key,sym,tag,side:'long',execMode:'market',status:'tp2_win',
    replayVersion:1,auditComplete:true,realizedR:1.0,openedAt:NOW,closedAt:NOW+1000,
    marketState:{version:'market-state-v1',recordMode:'shadow-forward',observedAt:NOW-1000,ltf:{intervalMs:iv,key},htf:{intervalMs:4*H,key:'mid/trend'}}
  });
  const main30=Array.from({length:30},(_,i)=>mkRec('BTCUSDT',i<15?'顺势回踩确认':'流动性扫损反转',i<20?H:900000,'low/trend',i));
  const cf30=Array.from({length:30},(_,i)=>mkRec('BTCUSDT','顺势回踩确认',H,'high/trend',100+i));
  const expPayload=MarketStateUi.exportPayload(main30,cf30);
  const combined=Diagnostics.futureCohort([...expPayload.records,...expPayload.counterfactualRecords],{freezeEpoch:MarketStateUi.EPOCH});
  a.equal(combined.n,60);
  a.equal(combined.readyIndependentGroups,1,'仅 30 笔同币同战法同周期的反事实组达标 n>=30，其余混合战法/周期组绝不得凑满 30');

  const os=require('node:os'),crypto=require('node:crypto'),path=require('node:path');
  const tmpDir=fs.mkdtempSync(path.join(os.tmpdir(),'oi-diag-l2l4-'));
  try{
    const dDir=path.join(tmpDir,'data'),inDir=path.join(tmpDir,'in'),outDir=path.join(tmpDir,'out');
    fs.mkdirSync(dDir,{recursive:true});fs.mkdirSync(inDir,{recursive:true});
    const sha=b=>crypto.createHash('sha256').update(b).digest('hex');
    const mkBars=(n,iv)=>Array.from({length:n},(_,i)=>{const c=100+i*0.04;return [i*iv,String(c-0.1),String(c+1),String(c-1),String(c),'1',(i+1)*iv-1]});
    const man={schemaVersion:1,symbols:['TESTUSDT'],warmupStart:0,startTime:100*H,endTime:200*H-1,serverTime:200*H,days:100/24,warmupDays:100/24,files:[],errors:[],warnings:[]};
    for(const kind of ['1h','4h','funding']){
      const raw=kind==='funding'?Array.from({length:25},(_,i)=>({fundingTime:(i+1)*8*H-1,fundingRate:'0.0001',markPrice:'100'})):mkBars(kind==='1h'?200:50,kind==='1h'?H:4*H);
      const fn='TESTUSDT-'+kind+'.json',buf=Buffer.from(JSON.stringify(raw));
      fs.writeFileSync(path.join(dDir,fn),buf);
      man.files.push({file:fn,sha256:sha(buf),bytes:buf.length,count:raw.length,symbol:'TESTUSDT',interval:kind,firstTime:kind==='funding'?raw[0].fundingTime:raw[0][0],lastTime:kind==='funding'?raw.at(-1).fundingTime:raw.at(-1)[0]});
    }
    const manBuf=Buffer.from(JSON.stringify(man));
    fs.writeFileSync(path.join(dDir,'manifest.json'),manBuf);
    const t0={id:'fix1',strategy:'legacy_structure',symbol:'TESTUSDT',side:'long',archetype:'pullback',signalIndex:150,signalTime:151*H-1,entry:100,sl:95,tp1Price:104,tp2Price:110,filledAt:151*H,closedAt:152*H-1,status:'closed',performanceEligible:true,r:0.8,grossR:1.0,costPaidFrac:0.012,fundingR:-0.08,fundingPaidFrac:0.008,unitRisk:0.1};
    const ag=Diagnostics.aggregate([t0]);
    fs.writeFileSync(path.join(inDir,'results.json'),JSON.stringify({version:'fix',source:{manifestSha256:sha(manBuf)},trades:[t0],strategies:{legacy_structure:{overall:{total:ag.n,closed:ag.closed,unresolved:ag.unresolved,wins:ag.wins,losses:ag.losses,flat:ag.flat,netWinRate:ag.netWinRate,netAverageR:ag.meanR,netTotalR:ag.totalR,pf:ag.pf,grossWinR:ag.positiveR,grossLossR:-ag.negativeR}}}}));
    const fwdPath=path.join(inDir,'forward.json');
    fs.writeFileSync(fwdPath,JSON.stringify(expPayload));
    const runRes=Diagnostics.run({dataDir:dDir,tradesPath:path.join(inDir,'results.json'),outputDir:outDir,forwardPath:fwdPath});
    a.equal(runRes.future.n,60,'Diagnostics.run 必须同时消费 payload.records 与 payload.counterfactualRecords');
    a.equal(runRes.future.allowedCohort.n,30);
    a.equal(runRes.future.counterfactualCohort.n,30);
    const md=fs.readFileSync(path.join(outDir,'report.md'),'utf8');
    a.ok(md.includes('shadow-forward新样本：60')&&!md.includes('未提供冻结epoch'),'Markdown 前向隔离章节必须输出真实计数与冻结 epoch');
  }finally{
    fs.rmSync(tmpDir,{recursive:true,force:true});
  }

  /* G2: Deribit 同日 08:00 UTC 交割后（如 2026-12-07 08:05 UTC）必须判定过期 */
  const stockSrc=fs.readFileSync(__dirname+'/stock.js','utf8');
  const gxCtx=vm.createContext({
    console,Date,Intl,Map,Set,Promise,Math,Number,String,Array,Object,JSON,isFinite,
    setTimeout,clearTimeout,setInterval:()=>1,clearInterval:()=>{},
    jget:async()=>({
      updatedAt:Date.UTC(2026,11,7,7,50,0),
      symbols:[{sym:'BTCUSDT',src:'Deribit期权',updatedAt:Date.UTC(2026,11,7,7,50,0),mainExp:'2026-12-07',spot:99000,netGex:50,cw:100000,pw:95000,strikes:[[100000,10,5,1]],exps:[['2026-12-07',15,10,5,0.5,98000,100000,95000]]}]
    }),
    $:()=>null,$$:()=>[],document:{getElementById:()=>null,createElement:()=>({})},
    localStorage:{getItem:()=>null,setItem:()=>{}},API:'https://www.binance.com'
  });
  vm.runInContext(stockSrc,gxCtx);
  await gxCtx.GexState.loadQuiet(true);
  a.ok(gxCtx.GexState.freshOf('BTCUSDT',6*H,Date.UTC(2026,11,7,7,59,0)),'07:59 UTC 尚未交割时有效');
  a.equal(gxCtx.GexState.freshOf('BTCUSDT',6*H,Date.UTC(2026,11,7,8,1,0)),null,'Deribit 同日 08:00 UTC 交割后在 08:01 UTC 必须立即失效');
});
