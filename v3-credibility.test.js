'use strict';
// V3 可信度回归测试：SMC Golden 对照基准、Freqtrade 式零前视/递归一致性检测、影子账本时间止损与占槽防死锁、状态窗口对齐
const test=require('node:test'),a=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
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
  const nowSample=Date.now();
  const samplePlan={
    sym:'BTCUSDT',base:'BTC',name:'Bitcoin',isStock:false,macroBucket:'CRYPTO_BETA',
    side:'long',execMode:'market',tier:'S',tag:'顺势回踩',entry:90000,sl:88500,tp1:91600,tp2:94200,
    close:90000,stopPct:1500/90000,costPct:0.10,riskScale:1,
    priceSource:'markPrice',quoteAt:nowSample,quoteSourceAt:nowSample,quoteReceivedAt:nowSample,planCreatedAt:nowSample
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

  /* 1) 默认软提示模式 (DECIDE.metaLabelHardVeto=false)：低胜算不再硬拦截而是转为 0.5R 半仓护盾并解除 S 级粘性；美股豁免加密模型 */
  ctx.DECIDE.style='swing';
  a.equal(ctx.DECIDE.metaLabelHardVeto,false,'默认须开启 LightGBM 参考/半仓软提示模式而非硬拦截');
  const softOut=await ctx.refinePlansWithMetaLabel([
    {...mkPlan('VETO1H',{usable:true,tail3DeltaPct:-20,trap:false}),tier:'S',score:88},
    {...mkPlan('STOCKNVDA',{usable:true,tail3DeltaPct:-20,trap:false}),isStock:true,tier:'A',score:82}
  ]);
  a.equal(softOut.vetoed,0,'默认软提示模式下低胜算标的绝不硬否决');
  a.equal(softOut.plans.length,2);
  const pSoft=softOut.plans.find(p=>p.sym==='VETO1H');
  a.equal(pSoft.indepLeader,true,'低胜算标的在软提示模式下自动开启 0.5R 半仓护盾');
  a.equal(pSoft.tier,'A','原 S 级标的触发元标签低胜率降级后须解除 S 级粘性降至 A 级');
  a.equal(pSoft.metaLabel.grade,'low_prob_half');
  a.match(pSoft.metaLabel.badge,/LGB低胜率提示.*0\.5R半仓/);
  const pStock=softOut.plans.find(p=>p.sym==='STOCKNVDA');
  a.equal(pStock.metaLabel.grade,'stock_exempt','美股永续须直接豁免加密 1h 元标签模型，不触发 time_gap');
  a.match(pStock.metaLabel.badge,/美股豁免加密LGB/);

  /* 2) 显式开启硬否决模式 (DECIDE.metaLabelHardVeto=true) 下的完整三级过滤与 S 级防粘性验证 */
  ctx.DECIDE.metaLabelHardVeto=true;
  const swingOut=await ctx.refinePlansWithMetaLabel([
    mkPlan('VETO1H',{usable:true,tail3DeltaPct:-20,trap:false}),                  /* m5_flow_score = -0.80 -> P≈29.9% -> 硬否决 */
    {...mkPlan('HALF1H',{usable:true,tail3DeltaPct:0,trap:false}),tier:'S'},      /* m5_flow_score = 0.00  -> P≈45.0% -> 0.5R 半仓保护 + S 级降 A */
    mkPlan('HIGH1H',{usable:true,tail3DeltaPct:12,highConviction:true},true,77),  /* m5_flow_score = +1.28 -> P≈63.4% -> +5分且升 S */
    mkPlan('PARTIAL1H',{usable:true,tail3DeltaPct:-20,trap:false})                /* 缺 1h tbq -> P≈29.9% 但缺流仅参考，绝不硬否决 */
  ]);
  a.equal(swingOut.vetoed,1,'显式开启硬否决模式时，仅全特征就绪且 P_lgb<0.42 的 VETO1H 被拦截');
  a.equal(swingOut.plans.length,3);

  const pHalf=swingOut.plans.find(p=>p.sym==='HALF1H');
  a.equal(pHalf.indepLeader,true,'0.42..0.48 边缘通过单自动开启 indepLeader (0.5R 半仓保护)');
  a.equal(pHalf.tier,'A','原 S 级单落入 0.42..0.48 边缘区须同步降级为 A 级');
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

test('防山顶追多与右侧冲顶力竭反手回调空三步闭环：拦截 >1.4ATR/RSI>64 山顶市价追高并下移挂单至 EMA20/AVWAP、大盘 topExhaust 撤防、过热冲顶后收阴破 EMA10 触发 0.5R 回调空且不被回踩元标签误杀',async()=>{
  const H=3600000,NOW=200*H;
  const RealDate=Date;
  function MockDate(...args){return args.length?new RealDate(...args):new RealDate(NOW)}
  MockDate.now=()=>NOW;MockDate.UTC=RealDate.UTC;MockDate.parse=RealDate.parse;

  /* 构造 4h 多头排列大周期 + 1h 主升后冲顶过热序列 */
  const closed4h=Array.from({length:60},(_,i)=>{
    const c=85+i*0.65+Math.sin(i*0.4)*1.2;
    return {t:i*4*H,endT:(i+1)*4*H-1,o:c-0.6,h:c+1.1,l:c-0.9,c,v:18000,q:1800000,tbq:1150000,delta:500000};
  });

  /* 场景 A：拉升末期山顶过热阳线 (偏离 EMA20 > 1.55 ATR, RSI > 65, 仅摸高空 EMA10) —— 必须拦截市价追多，仅允许深挂 EMA20/AVWAP 限价单 */
  const closed1hOverheated=Array.from({length:120},(_,i)=>{
    const base=100+i*0.22+Math.sin(i*0.45)*1.8;
    if(i<116){
      return {t:i*H,endT:(i+1)*H-1,o:base-0.3,h:base+0.8,l:base-0.8,c:base,v:5000,q:500000,tbq:310000,delta:120000};
    }
    /* 最后 4 根加速拉离 EMA20 制造山顶过热 (dist > 1.7 ATR, RSI >= 67)，最后一根浅摸 EMA10 后收阳 */
    const surge=[127.8,129.6,131.4,132.2][i-116];
    const lo=i===119?129.3:(surge-0.9);
    return {t:i*H,endT:(i+1)*H-1,o:surge-0.8,h:surge+0.7,l:lo,c:surge,v:7000,q:900000,tbq:580000,delta:260000};
  });

  /* 场景 B：紧接上述过热冲顶后，下一根 1h 放量收阴实质跌破 EMA10 且主动卖盘主导 (Delta < -2%) —— 必须解锁「山顶力竭破线回调空」(0.5R 半仓) */
  const e10Before=SmcCore.ema(closed1hOverheated.map(b=>b.c),10).at(-1);
  const e20Before=SmcCore.ema(closed1hOverheated.map(b=>b.c),20).at(-1);
  const breakClose=e20Before+(e10Before-e20Before)*0.45; /* 实质跌破 EMA10，且上方距高点、下方距 EMA20 均有充足空间 */
  const closed1hTopBreak=[
    ...closed1hOverheated.slice(1),
    {
      t:120*H,endT:121*H-1,
      o:132.1,h:132.6,l:breakClose-0.35,c:breakClose,
      v:9500,q:1250000,tbq:475000,delta:2*475000-1250000 /* Delta = -300k (-24.0% 主动砸盘) */
    }
  ].map((b,idx)=>({...b,t:(80+idx)*H,endT:(81+idx)*H-1}));

  const decSrc=fs.readFileSync(__dirname+'/decision.js','utf8').replace(
    '  root.DECIDE=DECIDE;',
    '  root.__testTop={detectDirectionalSetup,loadBenchmarks};root.DECIDE=DECIDE;'
  );
  const klineStore=new Map();
  const ForceVetoPullbackModel={
    ...MetaLabelCore.DEFAULT_MODEL,
    lightgbm:{nTrees:1,maxDepth:1,numLeaves:2,learningRate:0.1,trees:[{l:-1.8,ev:-1.8}]} /* 模拟回踩模型对反转空单给出 P≈14% < 0.42 */
  };
  const customMl=Object.assign({},MetaLabelCore,{
    evaluateCandidate:(bars,side,opts)=>MetaLabelCore.evaluateCandidate(bars,side,{...opts,model:ForceVetoPullbackModel})
  });

  const ctx=vm.createContext({
    console,Date:MockDate,Intl,Map,Set,Promise,Math,Number,String,Array,Object,JSON,isFinite,
    encodeURIComponent,SmcCore,OrderFlowCore,MetaLabelCore:customMl,
    setTimeout,clearTimeout,setInterval:()=>1,clearInterval:()=>{},
    localStorage:{getItem:()=>null,setItem:()=>{}},
    $:()=>null,document:{hidden:false},navigator:{},
    API:'https://api.test',clsP:()=>'',toast:()=>{},fC:String,fN:String,
    pool:async(xs,n,f)=>Promise.all(xs.map(f)),
    jget:async(url)=>{
      const m=/symbol=([^&]+)&interval=([^&]+)/.exec(url);
      return (m&&klineStore.get(m[1]+'|'+m[2]))||[];
    }
  });
  vm.runInContext(decSrc,ctx);
  ctx.DECIDE.style='swing';
  /* 宽止损 (4%) 山顶力竭反手空原型测试在 risk_budget 模式下校验方向与结构触发逻辑（等额 500U×10x <=100U 另有独立精准止损专测） */
  ctx.DECIDE.sizingMode='risk_budget';

  const wfOk={n:8,wr:68.0,tp1Rate:75,avgR:0.26,shrunkR:0.21,limPass:true,limAvgR:0.14,limFillRate:0.85,pass:true};
  const hSmc=SmcCore.analyze(closed4h,{sLen:8});

  /* 1. 验证步骤一：拉升尾声过热阳线严禁触发 market 追多；若转挂单则挂单价必须深锚在 EMA20 附近而非高空现价 */
  ctx.DECIDE.benchData={crypto:{usable:true,bull:true,bear:false,topExhaust:false,shockDump:false,shockPump:false,bDeltaPct:3.0}};
  const pxA=closed1hOverheated.at(-1).c;
  const metaA={
    sym:'SOLUSDT',base:'SOL',name:'SOL',isStock:false,sectorKey:'crypto',sectorName:'加密永续',underlyingGroup:'SOLUSDT',
    px:pxA,quoteSourceAt:NOW,quoteReceivedAt:NOW,quoteAt:NOW,priceSource:'markPrice',
    chg24:9.5,excess24:2.8,vol24:950e6,spreadPct:0.02,fr:0.0001
  };
  const planLongA=ctx.__testTop.detectDirectionalSetup('long',metaA,closed1hOverheated,closed4h,null,{t:120*H,c:pxA},hSmc,SmcCore.analyze(closed1hOverheated,{sLen:10}),wfOk,0.001);
  a.ok(!planLongA||planLongA.execMode==='limit','山顶过热区 (>1.40ATR / RSI>64) 必须彻底拦截市价追多');
  if(planLongA){
    const e20Cur=SmcCore.ema(closed1hOverheated.map(b=>b.c),20).at(-1);
    a.ok(planLongA.entry<=e20Cur*1.005,'限价挂单必须下移至深层 EMA20/AVWAP 支撑区，严禁挂在浅层高空 EMA10');
  }

  /* 2. 验证步骤二 & 三：即便 4h 仍是多头排列且 BTC 尚未跌破 EMA50，一旦冲顶过热后收阴跌破 EMA10 + 主动卖盘砸盘，立即触发「山顶力竭破线回调空」(0.5R 半仓) */
  ctx.DECIDE.benchData={crypto:{usable:true,bull:true,bear:false,topExhaust:true,peakDist4:1.85,bDeltaPct:-7.5,shockDump:false,shockPump:false}};
  const pxB=closed1hTopBreak.at(-1).c;
  const metaB={...metaA,px:pxB};
  const planLongDuringExhaust=ctx.__testTop.detectDirectionalSetup('long',metaB,closed1hTopBreak,closed4h,null,{t:120*H,c:pxB},hSmc,SmcCore.analyze(closed1hTopBreak,{sLen:10}),wfOk,0.001);
  a.ok(!planLongDuringExhaust||planLongDuringExhaust.execMode!=='market','大盘 topExhaust 冲顶力竭预警期间严禁任何市价做多');

  const planShortB=ctx.__testTop.detectDirectionalSetup('short',metaB,closed1hTopBreak,closed4h,null,{t:120*H,c:pxB},hSmc,SmcCore.analyze(closed1hTopBreak,{sLen:10}),wfOk,0.001);
  a.ok(planShortB,'冲顶过热后放量收阴实质跌破 EMA10 必须解锁右侧反手回调空单');
  a.equal(planShortB.side,'short');
  a.equal(planShortB.execMode,'market');
  a.equal(planShortB.tag,'山顶力竭破线回调空');
  a.equal(planShortB.indepLeader,true,'逆大周期均线的山顶回调空单必须强制开启 0.5R 半仓护盾');
  a.ok(planShortB.sl>132.6,'止损必须严格置于近 4 根冲顶最高点上方');

  /* 3. 验证元标签防误杀：回踩专用元标签模型不得将反转类「山顶力竭破线回调空」误判硬否决 */
  const rawK1h=closed1hTopBreak.map(b=>[b.t,b.o,b.h,b.l,b.c,b.v,b.endT,b.q,300,0,b.tbq]);
  klineStore.set('SOLUSDT|1h',rawK1h);
  const mlOut=await ctx.refinePlansWithMetaLabel([{...planShortB,microFlow:{usable:true,verified:true,_flow5m:{usable:true,tail3DeltaPct:-12,trap:false}}}]);
  a.equal(mlOut.vetoed,0,'顺势回踩训练的元标签模型严禁硬否决山顶力竭反转空单');
  a.equal(mlOut.plans.length,1);
  a.equal(mlOut.plans[0].metaLabel.verified,false);
  a.match(mlOut.plans[0].metaLabel.badge,/反转战法仅参考/);
});

test('停牌合约（TRADING_HALT）免误报盘口缺失与 5m 订单流对未成交回踩限价单（limit）免自相矛盾误杀契约',async()=>{
  const IV5=300000,IV1=60000,NOW=Date.UTC(2026,11,8,2,20,0);
  const RealDate=Date;
  function MockDate(...args){return args.length?new RealDate(...args):new RealDate(NOW)}
  MockDate.now=()=>NOW;MockDate.UTC=RealDate.UTC;MockDate.parse=RealDate.parse;

  /* Part A: gatherUniverse 过滤 exchangeInfo 中 status !== TRADING 的停牌合约（如 SNXXUSDT TRADING_HALT），同时对真实在交易却缺盘口的标的保留 universeGaps 报警 */
  let includeActiveMissingBook=false;
  const decSrc=fs.readFileSync(__dirname+'/decision.js','utf8').replace(
    '  root.DECIDE=DECIDE;',
    '  root.__testFix={gatherUniverse,setBenchLoader:fn=>{loadBenchmarks=fn}};root.DECIDE=DECIDE;'
  );
  const ctx=vm.createContext({
    console,Date:MockDate,Intl,Map,Set,Promise,Math,Number,String,Array,Object,JSON,isFinite,
    encodeURIComponent,OrderFlowCore,SmcCore,
    setTimeout,clearTimeout,setInterval:()=>1,clearInterval:()=>{},
    localStorage:{getItem:()=>null,setItem:()=>{}},
    $:()=>null,document:{hidden:false},navigator:{},
    API:'https://api.test',clsP:()=>'',toast:()=>{},fC:String,fN:String,
    capEnsureQuiet:async()=>[],whaleEnsureQuiet:async()=>null,
    GexState:{loadQuiet:async()=>null,freshOf:()=>null},
    isTradFiSymbol:s=>s==='SNXXUSDT',
    stockMarketSession:()=>({badge:'24/5夜盘',code:'regular'}),
    pool:async(xs,n,f)=>Promise.all(xs.map(f)),
    jget:async(url)=>{
      if(url.includes('/fapi/v1/exchangeInfo')){
        return {symbols:[
          {symbol:'BTCUSDT',status:'TRADING',contractType:'PERPETUAL'},
          {symbol:'ETHUSDT',status:'TRADING',contractType:'PERPETUAL'},
          {symbol:'SNXXUSDT',status:'TRADING_HALT',contractType:'TRADIFI_PERPETUAL'},
          {symbol:'LOSTUSDT',status:'TRADING',contractType:'PERPETUAL'}
        ]};
      }
      if(url.includes('/fapi/v1/ticker/24hr')){
        const arr=[
          {symbol:'BTCUSDT',lastPrice:'98000',priceChangePercent:'1.2',quoteVolume:'900000000',closeTime:String(NOW-1000)},
          {symbol:'ETHUSDT',lastPrice:'3600',priceChangePercent:'0.8',quoteVolume:'500000000',closeTime:String(NOW-1000)},
          {symbol:'SNXXUSDT',lastPrice:'42.5',priceChangePercent:'0.0',quoteVolume:'293100000',closeTime:String(NOW-3600000)}
        ];
        if(includeActiveMissingBook){
          arr.push({symbol:'LOSTUSDT',lastPrice:'12.0',priceChangePercent:'2.1',quoteVolume:'85000000',closeTime:String(NOW-1000)});
        }
        return arr;
      }
      if(url.includes('/fapi/v1/ticker/bookTicker')){
        return [
          {symbol:'BTCUSDT',bidPrice:'97999',askPrice:'98001',time:NOW-500},
          {symbol:'ETHUSDT',bidPrice:'3599.8',askPrice:'3600.2',time:NOW-500}
        ];
      }
      if(url.includes('/fapi/v1/klines')){
        const is5m=url.includes('interval=5m');
        const iv=is5m?IV5:IV1,tot=is5m?40:65,startT=NOW-tot*iv;
        return Array.from({length:tot},(_,i)=>{
          const t=startT+i*iv,endT=t+iv-1;
          /* 构造做空方案遇到 5m 短线反抽买盘 (tail3Delta > +22% 且站上微观 VWAP => 对空单构成 f5.trap = bleedTrap) */
          if(is5m&&i>=37){
            const q=450000,delta=115000,tbq=(q+delta)/2;
            return [t,100.0,101.4,99.9,101.2,q/101.2,endT,q,150,0,tbq];
          }
          const q=is5m?200000:45000,delta=is5m?-12000:-2000,tbq=(q+delta)/2;
          return [t,100.2,100.5,99.7,100.0,q/100.0,endT,q,90,0,tbq];
        });
      }
      return [];
    }
  });
  vm.runInContext(decSrc,ctx);
  ctx.__testFix.setBenchLoader(async()=>{ctx.DECIDE.benchData={crypto:{usable:true},stock:{usable:true}}});

  ctx.DECIDE.universeGaps=0;
  const rowsClean=await ctx.__testFix.gatherUniverse();
  a.equal(ctx.DECIDE.universeGaps,0,'交易所 TRADING_HALT 停牌标的缺少 bookTicker 不得误触发 universeGaps');
  a.ok(!rowsClean.some(r=>r.sym==='SNXXUSDT'),'停牌标的必须从候选池彻底剔除');

  includeActiveMissingBook=true;
  ctx.DECIDE.universeGaps=0;
  await ctx.__testFix.gatherUniverse();
  a.equal(ctx.DECIDE.universeGaps,1,'真实 TRADING 活跃交易标的缺失盘口时仍须诚实累计 universeGaps');

  /* Part B: 同一 5m 短线反抽订单流下，现价追空（market）必须硬否决，而上方等待反抽到位的限价空单（limit）必须保留并标 watch_5m_limit */
  const baseShort={
    isStock:false,side:'short',tier:'S',score:89,estExpR:0.25,wf:{n:5,wr:72,avgR:0.28},
    close:101.2,sl:104.5,tp1:98.4,tp2:95.0,atr:1.4,
    stopPct:0.025,tp1Pct:0.032,tp2Pct:0.065,costPct:0.08,netRR1:1.15,netRR2:2.4,
    reasons:['主跌结构延续'],invalidNote:'突破失效'
  };
  const ofRes=await ctx.refinePlansWithMicroOrderFlow([
    {...baseShort,sym:'MKTSHORTUSDT',base:'MKTSHORT',name:'MKTSHORT',execMode:'market',tag:'顺势破位追空',entry:101.2},
    {...baseShort,sym:'LIMSHORTUSDT',base:'LIMSHORT',name:'LIMSHORT',execMode:'limit',tag:'主跌反抽压力高空',entry:102.6}
  ]);
  a.equal(ofRes.vetoed,1,'现价市价空单遇到 5m 强反抽假承接仍须硬性一票否决');
  a.equal(ofRes.plans.length,1,'远端等待反抽承接的限价挂单严禁在反抽途中被自相矛盾误杀');
  const kept=ofRes.plans[0];
  a.equal(kept.sym,'LIMSHORTUSDT');
  a.equal(kept.execMode,'limit');
  a.equal(kept.microFlow.grade,'watch_5m_limit');
  a.equal(kept.microFlow.badge,'⏳ 5m回撤·维持挂单');
  a.equal(kept.score,86,'5m 短线逆向回撤进行中的挂单温和扣减 3 分而不误删');
  a.equal(kept.tier,'A','5m 逆向回撤降级时同步解除 S 级粘性降至 A 级');
});

test('P0 风控闭环、15s入账报价自刷新、缺 tbq 防伪与 data 分支双源快照回退契约',async()=>{
  const NOW=Date.UTC(2026,11,8,3,0,0);
  const RealDate=Date;
  function MockDate(...args){return args.length?new RealDate(...args):new RealDate(NOW)}
  MockDate.now=()=>NOW;MockDate.UTC=RealDate.UTC;MockDate.parse=RealDate.parse;

  /* 1) decision.js: slotRank===0 强制 <=0.5R、parseKlines 缺 tbq 保留 null、refreshFinalPlansQuotes 消除 >15s 慢扫丢单 */
  const decSrc=fs.readFileSync(__dirname+'/decision.js','utf8').replace(
    '  root.DECIDE=DECIDE;',
    '  root.__p0={parseKlines,diversifyAndSlotPlans,refreshFinalPlansQuotes,trackPlanInLedger};root.DECIDE=DECIDE;'
  );
  const ctx=vm.createContext({
    console,Date:MockDate,Intl,Map,Set,Promise,Math,Number,String,Array,Object,JSON,isFinite,
    encodeURIComponent,SmcCore,OrderFlowCore,
    setTimeout,clearTimeout,setInterval:()=>1,clearInterval:()=>{},
    localStorage:{getItem:()=>null,setItem:()=>{}},
    $:()=>null,document:{hidden:false},navigator:{},
    API:'https://api.test',clsP:()=>'',toast:()=>{},fC:String,fN:String,
    pool:async(xs,n,f)=>Promise.all(xs.map(f)),
    jget:async(url)=>{
      if(url.includes('/fapi/v1/premiumIndex'))return [{symbol:'BTCUSDT',markPrice:'98100',time:NOW-500}];
      if(url.includes('/fapi/v1/ticker/bookTicker'))return [{symbol:'BTCUSDT',bidPrice:'98099',askPrice:'98101',time:NOW-400}];
      return [];
    }
  });
  vm.runInContext(decSrc,ctx);

  /* parseKlines 缺 tbq 不得伪造 -100% 卖盘，且过滤非法 OHLC */
  const parsed=ctx.__p0.parseKlines([
    [1000,'100','105','99','104','10',1999,'1040',50,'0',null],
    [2000,'104','108','102','106','10',2999,'1060',50,'0',''],
    [3000,'106','109','105','108','10',3999,'1080',50,'0','648'],
    [4000,'0','0','0','0','0',4999,'0',0,'0','0']
  ]);
  a.equal(parsed.length,3,'非正价格 K 线须被过滤');
  a.equal(parsed[0].tbq,null);a.equal(parsed[0].delta,null,'缺失 tbq 严禁补 0 伪造 -q 卖盘');
  a.equal(parsed[1].tbq,null);a.equal(parsed[1].delta,null,'空串 tbq 严禁补 0');
  a.equal(parsed[2].delta,2*648-1080,'有效 tbq 正常计算真实主动净流');

  /* slotRank === 0（第 3+ 同向/同宏观桶备选单）必须强制 <=0.5R 半仓，严禁回落 1.0R 满仓 */
  const mkSlotPlan=(sym,score)=>({
    sym,base:sym.replace('USDT',''),name:sym,isStock:false,underlyingGroup:sym,
    side:'long',execMode:'limit',tier:'A',score,estExpR:0.22,indepLeader:false
  });
  const div=ctx.__p0.diversifyAndSlotPlans([
    mkSlotPlan('BTCUSDT',92),
    mkSlotPlan('ETHUSDT',88),
    mkSlotPlan('SOLUSDT',84)
  ]);
  a.equal(div.plans[0].slotRank,1);a.equal(div.plans[0].riskScale,1.0);
  a.equal(div.plans[1].slotRank,2);a.equal(div.plans[1].riskScale,0.5);
  a.equal(div.plans[2].slotRank,0,'第 3 张同向备选单 slotRank 为 0');
  a.equal(div.plans[2].riskScale,0.5,'slotRank === 0 的备选单必须强控 0.5R 半仓，严禁回落满仓 1.0R');

  /* 慢扫 (>15s) 候选经 refreshFinalPlansQuotes 刷新后顺利通过 MAX_PLAN_TRACK_AGE_MS 门禁入账 */
  const slowPlan={
    sym:'BTCUSDT',base:'BTC',name:'BTC',isStock:false,macroBucket:'CRYPTO_BETA',
    side:'long',execMode:'market',tier:'S',tag:'顺势回踩确认',score:90,estExpR:0.25,
    close:98000,entry:98000,sl:96700,tp1:99600,tp2:101500,stopPct:1300/98000,costPct:0.08,riskScale:1.0,
    priceSource:'markPrice',quoteSourceAt:NOW-25000,quoteReceivedAt:NOW-25000,quoteAt:NOW-25000,planCreatedAt:NOW-25000
  };
  a.equal(ctx.__p0.trackPlanInLedger(slowPlan,true),false,'未刷新前 >15s 过期报价正确被门禁拦截');
  await ctx.__p0.refreshFinalPlansQuotes([slowPlan]);
  a.equal(slowPlan.entry,98100,'市价计划刷新后入场价同步更新为最新实时价并重算风控几何');
  a.equal(slowPlan.quoteReceivedAt,NOW,'阶段末刷新后时钟更新至最新');
  a.equal(ctx.__p0.trackPlanInLedger(slowPlan,true),true,'刷新实时报价后顺利完成自动影子入账');

  /* 2) smc.js: 作战室微调 TP1 / 费率不得静默撤销 0.5R 半仓护盾，也不得用半仓实担额覆写全局 DECIDE.riskUsd，且 >=5% 报红警示 */
  const hostMap=new Map();
  const makeEl=(tag)=>{
    const obj={tag,innerHTML:'',textContent:'',value:'',onchange:null,onclick:null,dataset:{},
      querySelector:(sel)=>hostMap.get(sel)||null,
      querySelectorAll:()=>[]};
    return obj;
  };
  const rkBody=makeEl('div');
  const rkTp=makeEl('input');rkTp.value='105';
  const rkFee=makeEl('input');rkFee.value='0.06';
  hostMap.set('#rkTp',rkTp);hostMap.set('#rkFee',rkFee);
  const storage=new Map();
  const smcCtx=vm.createContext({
    console,Date:MockDate,Map,Set,Math,Number,String,Array,Object,JSON,isFinite,parseFloat,
    localStorage:{getItem:k=>storage.get(k)||null,setItem:(k,v)=>storage.set(k,v)},
    $:sel=>sel==='#riskBody'?rkBody:null,$$:()=>[],
    fC:v=>String(Math.round(v)),fN:(v,d)=>Number(v).toFixed(d||2),toast:()=>{},
    DECIDE:{accountUsd:5000,riskUsd:100,feePct:0.08}
  });
  vm.runInContext(fs.readFileSync(__dirname+'/smc.js','utf8'),smcCtx);
  Object.assign(smcCtx.SmcState.RISK,{
    sym:'BTCUSDT',side:'long',entry:'100',sl:'96',tp:'104',accountUsd:5000,riskUsd:100,riskScale:0.5,feePct:0.08,
    planCtx:{sym:'BTCUSDT',accountUsd:5000,baseRiskUsd:100,riskScale:0.5,costPct:0.08,stopPct:0.04,entryNum:100,slNum:96,tpNum:104,isStock:false,maxLevCrypto:5,maxLevStock:4}
  });
  smcCtx.SmcState.riskRender();
  rkTp.onchange();
  a.equal(smcCtx.SmcState.RISK.riskScale,0.5,'微调 TP1 时必须保留 0.5R 半仓护盾，严禁静默还原 1.0R 满仓');
  rkFee.onchange();
  a.equal(smcCtx.SmcState.RISK.riskScale,0.5,'微调双边费率时必须保留 0.5R 半仓护盾');
  a.equal(smcCtx.DECIDE.riskUsd,100,'保存费率配置绝不得把半仓折算额覆写到全局 DECIDE.riskUsd');
  smcCtx.DECIDE.riskUsd=500;smcCtx.SmcState.RISK.riskUsd=500;smcCtx.SmcState.RISK.riskScale=1;smcCtx.SmcState.RISK.planCtx=null;
  smcCtx.SmcState.riskRender();
  a.match(rkBody.innerHTML,/高风险定损警告.*10\.0%/,'单笔定损占本金 >=5% 时作战室必须展示红色高风险定损警告');

  /* 3) index.html fetchX: 生产域名优先读取独立 data 分支快照，404 时无缝回退同源基线文件 */
  const html=fs.readFileSync(__dirname+'/index.html','utf8');
  const calls=[];
  const netCtx={
    AbortController,URL,Date:MockDate,setTimeout,clearTimeout,
    location:{href:'https://alchemyoo.github.io/oi-radar/',origin:'https://alchemyoo.github.io',hostname:'alchemyoo.github.io'},
    fetch:async(u)=>{
      calls.push(u);
      if(u.startsWith('https://raw.githubusercontent.com/Alchemyoo/oi-radar/data/cap-snapshot.json')){
        return {ok:true,json:async()=>({src:'data-branch'})};
      }
      if(u.startsWith('https://raw.githubusercontent.com/Alchemyoo/oi-radar/data/gex-snapshot.json')){
        return {ok:false,status:404,headers:{get:()=>null}};
      }
      return {ok:true,json:async()=>({src:'main-fallback'})};
    }
  };
  vm.createContext(netCtx);
  vm.runInContext(html.slice(html.indexOf('let apiCooldownUntil='),html.indexOf('/* 零依赖 ZIP')),netCtx);
  const rData=await netCtx.jget('cap-snapshot.json',5000);
  a.equal(rData.src,'data-branch','线上 GitHub Pages 优先命中独立 data 分支实时快照');
  const rFallback=await netCtx.jget('gex-snapshot.json?t=123',5000);
  a.equal(rFallback.src,'main-fallback','若 data 分支暂返回 404，自动无缝回退至同源 main 基线快照');
  a.equal(calls.length,3);
});

test('10x 杠杆开单统一基准：10x 保证金/ROE/预估强平核算、10x 封顶、作战室 >=7.5% 强平预警与 <=7.0% 防爆仓止损硬红线',()=>{
  /* 1) SmcCore.calcPositionSizing 10x 数学核算与半仓封顶校验 */
  const szFull=SmcCore.calcPositionSizing({
    accountUsd:5000,baseRiskUsd:100,riskScale:1.0,side:'short',
    entry:60,sl:61.8,costPct:0.10,isStock:false
  });
  a.equal(szFull.leverage,10,'默认基准杠杆必须为 10x');
  a.equal(szFull.maxLev,10,'满额槽位杠杆上限为 10x');
  a.ok(Math.abs(szFull.margin10x-szFull.notional/10)<1e-9,'10x 保证金须严格等于名义仓位 / 10');
  a.ok(Math.abs(szFull.stopRoePct-30)<1e-6,'3% 止损对应 10x 保证金回撤 30%');
  a.ok(Math.abs(szFull.liqPrice-60*(1+0.092))<1e-6,'做空 10x 逐仓预估强平价位于入场价上方约 9.2%');

  const szHalfCap=SmcCore.calcPositionSizing({
    accountUsd:500,baseRiskUsd:200,riskScale:0.5,side:'long',
    entry:100,sl:98.5,costPct:0.10,isStock:true
  });
  a.equal(szHalfCap.maxLev,5,'美股/加密半仓 (0.5R) 杠杆封顶统一为 5x（10x 保证金上限占本金 50%）');
  a.equal(szHalfCap.capped,true);
  a.equal(szHalfCap.notional,2500);
  a.equal(szHalfCap.margin10x,250);

  /* 2) decision.js 默认配置为 10x，且策略层绝不再放行 >7.0%（如旧版 12%）在 10x 逐仓必爆仓的宽止损 */
  const decSrc=fs.readFileSync(__dirname+'/decision.js','utf8');
  const dCtx=vm.createContext({
    console,Date,Map,Set,Promise,Math,Number,String,Array,Object,JSON,isFinite,
    SmcCore,OrderFlowCore,localStorage:{getItem:()=>null,setItem:()=>{}},
    $:()=>null,document:{hidden:false},navigator:{},API:'https://api.test',clsP:()=>'',toast:()=>{},fC:String,fN:String
  });
  vm.runInContext(decSrc,dCtx);
  a.equal(dCtx.DECIDE.orderLev,10);
  a.equal(dCtx.DECIDE.maxLevCrypto,10);
  a.equal(dCtx.DECIDE.maxLevStock,10);
  a.doesNotMatch(decSrc,/effMaxStop\s*=\s*indLeader\s*\?\s*0\.12|effMaxStopPct\s*=\s*indLeaderLong\s*\?\s*0\.12|\(livePx-sl\)\/livePx<=0\.12/,'严禁残留 12% 宽止损豁免（10x 逐仓必先爆仓后止损）');

  /* 3) smc.js 单币作战室展示 10x 保证金与强平价，且止损 >=7.5% 时触发红色 10x 强平预警 */
  const rkBody={innerHTML:'',querySelector:()=>null,querySelectorAll:()=>[]};
  const sCtx=vm.createContext({
    console,Date,Map,Set,Math,Number,String,Array,Object,JSON,isFinite,parseFloat,
    localStorage:{getItem:()=>null,setItem:()=>{}},$:sel=>sel==='#riskBody'?rkBody:null,$$:()=>[],
    fC:v=>String(Math.round(v)),fN:(v,d)=>Number(v).toFixed(d||2),toast:()=>{},
    DECIDE:{accountUsd:5000,riskUsd:100,feePct:0.08}
  });
  vm.runInContext(fs.readFileSync(__dirname+'/smc.js','utf8'),sCtx);
  Object.assign(sCtx.SmcState.RISK,{sym:'SOLUSDT',side:'long',sizingMode:'risk_budget',entry:'100',sl:'91.5',tp:'115',accountUsd:5000,riskUsd:100,riskScale:1,feePct:0.08,planCtx:null});
  sCtx.SmcState.riskRender();
  a.match(rkBody.innerHTML,/10x 逐仓强平预警/,'止损距离 8.5% 必须触发红色 10x 逐仓强平预警');
  a.match(rkBody.innerHTML,/10x 所需保证金 \/ 预估强平/,'作战室须明确展示 10x 所需保证金与预估强平价');
});

test('等额本金×10x 默认模式：不同止损宽度与不同槽位统一按 $500×10x=$5000 名义仓位核算真实美元盈亏、胜率与 PF',()=>{
  const decSrc=fs.readFileSync(__dirname+'/decision.js','utf8').replace(
    '  root.DECIDE=DECIDE;',
    '  root.__eq={calcSizing,trackPlanInLedger,ledgerSummary};root.DECIDE=DECIDE;'
  );
  const dCtx=vm.createContext({
    console,Date,Map,Set,Promise,Math,Number,String,Array,Object,JSON,isFinite,
    SmcCore,OrderFlowCore,localStorage:{getItem:()=>null,setItem:()=>{}},
    $:()=>null,document:{hidden:false},navigator:{},API:'https://api.test',clsP:()=>'',toast:()=>{},fC:String,fN:String
  });
  vm.runInContext(decSrc,dCtx);

  /* 默认即为 fixed_margin 模式，默认每笔本金 $500 × 10x = $5000；本用例专测宽止损 $155/$305 等额多笔会计，故放宽本例 maxLossUsd 至 350 */
  a.equal(dCtx.DECIDE.sizingMode,'fixed_margin','默认须启用等额本金×10x模式');
  a.equal(dCtx.DECIDE.accountUsd,500,'默认单笔本金为 500U');
  dCtx.DECIDE.maxLossUsd=350;

  const pA={sym:'SOLUSDT',base:'SOL',name:'SOL',isStock:false,side:'short',execMode:'limit',tier:'S',tag:'主跌反抽压力高空',entry:100,sl:103,tp1:97,tp2:93,close:99,stopPct:0.03,tp1Pct:0.03,tp2Pct:0.07,costPct:0.10,riskScale:1.0,estExpR:0.25};
  const pB={sym:'ALGOUSDT',base:'ALGO',name:'ALGO',isStock:false,side:'short',execMode:'limit',tier:'A',tag:'主跌反抽压力高空',entry:0.1,sl:0.106,tp1:0.095,tp2:0.088,close:0.099,stopPct:0.06,tp1Pct:0.05,tp2Pct:0.12,costPct:0.10,riskScale:0.5,estExpR:0.20};
  const szA=dCtx.__eq.calcSizing(pA);
  const szB=dCtx.__eq.calcSizing(pB);
  a.equal(szA.notional,5000,'A 币 (3% 止损) 固定名义仓位 $500×10x = $5000');
  a.equal(szB.notional,5000,'B 币 (6% 止损且原 0.5R 槽位) 同样固定 $500×10x = $5000，确保同金额同杠杆对照');
  a.equal(szA.margin10x,500);a.equal(szB.margin10x,500);
  a.ok(Math.abs(szA.effectiveRiskUsd-5000*0.031)<1e-9,'3% 止损+0.1% 费 => 打止损实亏 $155');
  a.ok(Math.abs(szB.effectiveRiskUsd-5000*0.061)<1e-9,'6% 止损+0.1% 费 => 打止损实亏 $305');

  /* 验证影子账本按真实 $500×10x 美元盈亏与 PF 精确核算 */
  dCtx.__eq.trackPlanInLedger(pA,false);
  dCtx.__eq.trackPlanInLedger(pB,false);
  const [recB,recA]=dCtx.DECIDE.ledger;
  /* A 币全胜（假设 realizedR = +1.0 -> 赚 $155），B 币打止损（realizedR = -1.0 -> 亏 $305） */
  Object.assign(recA,{status:'tp2_win',realizedR:1.0,auditComplete:true,closedAt:Date.now()});
  Object.assign(recB,{status:'sl_loss',realizedR:-1.0,auditComplete:true,closedAt:Date.now()});
  const sum=dCtx.__eq.ledgerSummary();
  a.equal(sum.wr,50,'1 赢 1 亏胜率精确为 50%');
  a.ok(Math.abs(sum.totUsd-(155-305))<1e-6,'累计美元净盈亏严格等于 +$155 - $305 = -$150');
  a.ok(Math.abs(sum.totR-(-150/500))<1e-6,'累计本金单位回报率精确等于 -$150 / $500 = -0.30R (-30%)');
  a.ok(Math.abs(sum.pf-(155/305))<1e-6,'PF 精确等于美元总盈利 $155 / 美元总亏损 $305');
});

test('验收闭环 P1-R1 / P1-R2 / L1：刷新市价已越目标或净RR塌缩必拒、缺交易所time严禁伪造源时钟、CF保存失败错误独立持久化',async()=>{
  const NOW=Date.UTC(2026,11,8,4,30,0);
  const RealDate=Date;
  function MockDate(...args){return args.length?new RealDate(...args):new RealDate(NOW)}
  MockDate.now=()=>NOW;MockDate.UTC=RealDate.UTC;MockDate.parse=RealDate.parse;

  const decSrc=fs.readFileSync(__dirname+'/decision.js','utf8').replace(
    '  root.DECIDE=DECIDE;',
    '  root.__acc={refreshFinalPlansQuotes,trackPlanInLedger,saveLedger,saveCounterfactualLedger,decideRender};root.DECIDE=DECIDE;'
  );
  let premMock=[],bookMock=[],throwCfSet=false;
  const hostEl={innerHTML:'',querySelectorAll:()=>[],querySelector:()=>null};
  const store=new Map();
  const ctx=vm.createContext({
    console,Date:MockDate,Intl,Map,Set,Promise,Math,Number,String,Array,Object,JSON,isFinite,
    encodeURIComponent,SmcCore,OrderFlowCore,
    setTimeout,clearTimeout,setInterval:()=>1,clearInterval:()=>{},
    localStorage:{
      getItem:k=>store.get(k)||null,
      setItem:(k,v)=>{
        if(throwCfSet&&k==='oif_state_counterfactual_v1')throw new Error('QuotaExceededError');
        store.set(k,v);
      }
    },
    $:sel=>sel==='#decideHost'?hostEl:null,document:{hidden:false},navigator:{},
    API:'https://api.test',clsP:()=>'',toast:()=>{},fC:String,fN:String,
    pool:async(xs,n,f)=>Promise.all(xs.map(f)),
    jget:async(url)=>{
      if(url.includes('/fapi/v1/premiumIndex'))return premMock;
      if(url.includes('/fapi/v1/ticker/bookTicker'))return bookMock;
      return [];
    }
  });
  vm.runInContext(decSrc,ctx);

  /* P1-R1 反例 1：25s 旧市价计划 entry=100, SL=99, TP1=101, TP2=102，新行情 mark=105（已越 TP2）必须淘汰拒入账 */
  premMock=[{symbol:'P1R1USDT',markPrice:'105',time:NOW-200}];
  bookMock=[{symbol:'P1R1USDT',bidPrice:'104.99',askPrice:'105.01',time:NOW-100}];
  const crossedPlan={
    sym:'P1R1USDT',base:'P1R1',name:'P1R1',isStock:false,macroBucket:'CRYPTO_BETA',
    side:'long',execMode:'market',tier:'S',tag:'顺势回踩确认',score:90,estExpR:0.25,atr:2.0,
    close:100,entry:100,sl:99,tp1:101,tp2:102,stopPct:0.01,tp1Pct:0.01,tp2Pct:0.02,costPct:0.10,netRR1:0.82,netRR2:1.72,riskScale:1.0,
    priceSource:'markPrice',quoteSourceAt:NOW-25000,quoteReceivedAt:NOW-25000,quoteAt:NOW-25000,planCreatedAt:NOW-25000
  };
  await ctx.__acc.refreshFinalPlansQuotes([crossedPlan]);
  a.equal(crossedPlan._quoteInvalid,true,'新现价 105 已越 TP1/TP2 时必须标记 _quoteInvalid');
  a.equal(crossedPlan.quoteSourceAt,null,'失效计划不得被重新盖上新 quoteSourceAt');
  a.equal(ctx.__acc.trackPlanInLedger(crossedPlan,true),false,'已越目标的过期市价计划严禁自动入账');
  a.equal(ctx.__acc.trackPlanInLedger(crossedPlan,false),false,'已越目标的过期市价计划严禁手动入账');

  /* P1-R1 反例 2：市价漂移导致 netRR1 塌缩至 <0.68（entry=98000->98500, SL=96000, TP1=100000）必须拒判 */
  premMock=[{symbol:'RRDROPUSDT',markPrice:'98500',time:NOW-200}];
  bookMock=[{symbol:'RRDROPUSDT',bidPrice:'98499',askPrice:'98501',time:NOW-100}];
  const rrDropPlan={
    sym:'RRDROPUSDT',base:'RRDROP',name:'RRDROP',isStock:false,macroBucket:'CRYPTO_BETA',
    side:'long',execMode:'market',tier:'S',tag:'顺势回踩确认',score:88,estExpR:0.22,atr:2000,
    close:98000,entry:98000,sl:96000,tp1:100000,tp2:103000,stopPct:2000/98000,costPct:0.10,riskScale:1.0,
    priceSource:'markPrice',quoteSourceAt:NOW-25000,quoteReceivedAt:NOW-25000,quoteAt:NOW-25000,planCreatedAt:NOW-25000
  };
  await ctx.__acc.refreshFinalPlansQuotes([rrDropPlan]);
  a.equal(rrDropPlan._quoteInvalid,true,'现价漂移导致净 RR1 跌破 0.68 时必须淘汰');
  a.equal(ctx.__acc.trackPlanInLedger(rrDropPlan,true),false);

  /* P1-R1 反例 3：限价挂单在刷新时现价已先触及 TP1（踏空失效）必须淘汰 */
  premMock=[{symbol:'LIMXUSDT',markPrice:'103.5',time:NOW-200}];
  bookMock=[{symbol:'LIMXUSDT',bidPrice:'103.49',askPrice:'103.51',time:NOW-100}];
  const limCrossed={
    sym:'LIMXUSDT',base:'LIMX',name:'LIMX',isStock:false,macroBucket:'CRYPTO_BETA',
    side:'long',execMode:'limit',tier:'A',tag:'顺势回踩确认',score:82,estExpR:0.20,
    close:100,entry:99.5,sl:97,tp1:103,tp2:107,stopPct:2.5/99.5,costPct:0.10,riskScale:1.0,
    priceSource:'markPrice',quoteSourceAt:NOW-25000,quoteReceivedAt:NOW-25000,quoteAt:NOW-25000,planCreatedAt:NOW-25000
  };
  await ctx.__acc.refreshFinalPlansQuotes([limCrossed]);
  a.equal(limCrossed._quoteInvalid,true,'限价单现价已越 TP1 须判踏空失效');
  a.equal(ctx.__acc.trackPlanInLedger(limCrossed,true),false);

  /* P1-R2 反例：上游 premiumIndex 与 bookTicker 均缺少交易所 time 时严禁用客户端 nowMs 补造 quoteSourceAt */
  premMock=[{symbol:'NOTIMEUSDT',markPrice:'100.1'}];
  bookMock=[{symbol:'NOTIMEUSDT',bidPrice:'100.09',askPrice:'100.11'}];
  const noTimePlan={
    sym:'NOTIMEUSDT',base:'NOTIME',name:'NOTIME',isStock:false,macroBucket:'CRYPTO_BETA',
    side:'long',execMode:'market',tier:'S',tag:'顺势回踩确认',score:88,estExpR:0.25,atr:2.0,
    close:100,entry:100,sl:97,tp1:103,tp2:107,stopPct:0.03,tp1Pct:0.03,tp2Pct:0.07,costPct:0.10,riskScale:1.0,
    priceSource:'markPrice',quoteSourceAt:NOW-25000,quoteReceivedAt:NOW-25000,quoteAt:NOW-25000,planCreatedAt:NOW-25000
  };
  await ctx.__acc.refreshFinalPlansQuotes([noTimePlan]);
  a.equal(noTimePlan.quoteSourceAt,null,'上游缺交易所 time 时 quoteSourceAt 必须保持 null (unknown)');
  a.equal(noTimePlan.quoteAt,null,'上游缺交易所 time 时 quoteAt 必须保持 null');
  a.equal(noTimePlan.quoteReceivedAt,NOW,'quoteReceivedAt 仅作为本地接收代理保留');
  a.equal(noTimePlan._quoteInvalid,true);
  a.equal(ctx.__acc.trackPlanInLedger(noTimePlan,true),false,'缺交易所源时间的计划严禁绕过时钟门禁入账');

  /* L1 反例：反事实队列保存失败后，主账本保存成功绝不能清空反事实错误提示 */
  throwCfSet=true;
  ctx.DECIDE.counterfactualLedger=[{id:'cf_1',sym:'BTCUSDT',status:'open'}];
  ctx.__acc.saveCounterfactualLedger();
  a.match(ctx.DECIDE.cfStorageErr,/反事实纸面队列存储写入失败/);
  ctx.__acc.saveLedger();
  a.equal(ctx.DECIDE.storageErr,'','主账本保存成功仅清空主账本错误');
  a.match(ctx.DECIDE.cfStorageErr,/反事实纸面队列存储写入失败/,'主账本保存成功严禁冲掉独立的 cfStorageErr');
  ctx.__acc.decideRender();
  a.match(hostEl.innerHTML,/反事实纸面队列存储写入失败/,'UI 必须持续渲染独立的反事实落盘失败告警');
});

test('验收闭环 O2 / O3 / O4 / O5 / E1：5m 12分钟过期拒升S、非法树与篡改SHA拒同步、缺v与tbq=true防伪、详情走www域名并显错',async()=>{
  const H=MetaLabelCore.HOUR_MS,M5=OrderFlowCore.FIVE_M_MS,N=90,NOW=N*H;
  const mkRaw1h=(i,patch={})=>{
    const t=i*H,endT=(i+1)*H-1;
    const c=120+i*0.18+Math.sin(i*0.33)*2.2;
    const o=c-0.3,h=c+1.1,l=o-0.9,q=350000;
    return [
      t,String(o),String(h),String(l),String(c),
      'v' in patch?patch.v:String(q/c),
      endT,String(q),420,'0',
      'tbq' in patch?patch.tbq:String(q*0.55)
    ];
  };
  const cleanRaw=Array.from({length:N},(_,i)=>mkRaw1h(i));
  const cleanBars=MetaLabelCore.parseClosedBarsStrict(cleanRaw,H,NOW);

  /* O2：真实 5m 订单流在时钟推进 12 分钟（> 2×5m+15s）后，extractFeatures 必须拒用陈旧 5m 流并降级未验证 */
  const staleFlow5m={usable:true,intervalMs:M5,asOf:NOW-12*60000,tail3DeltaPct:18.0,trap:false,highConviction:true,passiveAbsorption:true,deltaInflection:true};
  const evO2=MetaLabelCore.evaluateCandidate(cleanBars,'long',{intervalMs:H,flow5m:staleFlow5m,microVerified:true,asOf:NOW,expectedClosedEnd:NOW-1});
  a.equal(evO2.usable,true);
  a.equal(evO2.verified,false,'12分钟前陈旧 5m 流不得被元标签继续视为 verified');
  a.equal(evO2.partialFeatures,true);
  a.equal(evO2.features.values.m5_flow_score,null,'过期 5m 流必须置 m5_flow_score=null 走原生 NaN 分支');
  a.equal(evO2.allowUpgradeS,false,'过期 5m 流严禁允许升 S');

  /* O3：非法树 f=999 或缺右支 R 必须被 isValidModel / setActiveModel / evaluateCandidate 拒绝，篡改 SHA 必须被 syncExternalModel 拒绝 */
  const badTreeModel={
    ...MetaLabelCore.DEFAULT_MODEL,
    lightgbm:{nTrees:1,maxDepth:2,numLeaves:2,learningRate:0.1,trees:[{f:999,t:0.5,d:true,m:'None',ev:0.0,L:{l:4.0,ev:4.0}}]}
  };
  a.equal(MetaLabelCore.isValidModel(badTreeModel),false,'越界特征索引 f=999 且缺右支 R 必须判非法模型');
  a.equal(MetaLabelCore.setActiveModel(badTreeModel),false,'setActiveModel 必须拒绝非法树结构');
  const evBadModel=MetaLabelCore.evaluateCandidate(cleanBars,'long',{intervalMs:H,model:badTreeModel});
  a.equal(evBadModel.usable,false);
  a.equal(evBadModel.qualityReason,'invalid_model');

  const diskModel=JSON.parse(fs.readFileSync(path.join(__dirname,'meta-label-model.json'),'utf8'));
  a.equal(await MetaLabelCore.verifyModelSha256(diskModel),true,'真实 meta-label-model.json 必须通过严格 SHA-256 指纹校验');
  const tamperedModel={...diskModel,logisticRegression:{...diskModel.logisticRegression,intercept:diskModel.logisticRegression.intercept+0.5}};
  a.equal(await MetaLabelCore.verifyModelSha256(tamperedModel),false,'参数被篡改后 SHA-256 校验必须失败');
  const prevFetch=globalThis.fetch;
  try{
    globalThis.fetch=async()=>({ok:true,json:async()=>tamperedModel});
    a.equal(await MetaLabelCore.syncExternalModel('meta-label-model.json'),false,'热同步遇到 SHA 不匹配模型必须拒绝激活');
    globalThis.fetch=async()=>({ok:true,json:async()=>badTreeModel});
    a.equal(await MetaLabelCore.syncExternalModel('meta-label-model.json'),false,'热同步遇到非法树模型必须拒绝激活');
  }finally{
    globalThis.fetch=prevFetch;
  }

  /* O4：1h 响应 v=null 时严禁走 q/price 近似回退，必须直接拒判 missing_base_volume */
  const rawMissingV=cleanRaw.map((r,i)=>i===N-1?mkRaw1h(i,{v:null}):r);
  const barsMissingV=MetaLabelCore.parseClosedBarsStrict(rawMissingV,H,NOW);
  a.equal(barsMissingV[N-1].v,null,'缺失基础成交量 v 必须保留 null 而非补 0');
  const evO4=MetaLabelCore.evaluateCandidate(barsMissingV,'long',{intervalMs:H,asOf:NOW,expectedClosedEnd:NOW-1});
  a.equal(evO4.usable,false);
  a.equal(evO4.qualityReason,'missing_base_volume','缺基础成交量 v 时必须与训练合同一致返回 missing_base_volume');

  /* O5：1h 末 4 根 tbq=true 严禁被强转成 1 伪造 delta=-9998 / CVD=-99.98% */
  const rawBoolTbq=cleanRaw.map((r,i)=>i>=N-4?mkRaw1h(i,{tbq:true}):r);
  const barsBoolTbq=MetaLabelCore.parseClosedBarsStrict(rawBoolTbq,H,NOW);
  a.equal(barsBoolTbq[N-1].tbq,null,'布尔值 tbq=true 必须拒收并保留 null');
  a.equal(barsBoolTbq[N-1].delta,null,'布尔值 tbq=true 严禁伪造负 delta');
  const evO5=MetaLabelCore.evaluateCandidate(barsBoolTbq,'long',{intervalMs:H,asOf:NOW,expectedClosedEnd:NOW-1});
  a.equal(evO5.verified,false,'tbq=true 缺失流不得判 verified');
  a.equal(evO5.features.values.ltf_cvd4_dir,null);
  a.equal(evO5.allowUpgradeS,false);

  /* E1：词法 const API='https://www.binance.com' 必须被正确解析（不再隐式回退 fapi.binance.com），且网络失败显式报 fetchErr 而非伪报 insufficient_bars */
  const seenUrls=[];
  const mlVmCtx=vm.createContext({
    console,Date,Map,Set,Promise,Math,Number,String,Array,Object,JSON,isFinite,encodeURIComponent,
    SmcCore,OrderFlowCore,API:'https://www.binance.com',
    jget:async(url)=>{seenUrls.push(url);throw new Error('HTTP 502 upstream');}
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname,'meta-label.js'),'utf8'),mlVmCtx);
  const failBundle=await mlVmCtx.MetaLabelCore.fetchSymbolMetaBundle('SOLUSDT');
  a.ok(seenUrls.every(u=>u.startsWith('https://www.binance.com/fapi/v1/klines')),'详情面板必须走统一 www.binance.com 域名而非 CORS 受阻的 fapi');
  a.match(failBundle.fetchErr,/HTTP 502/);
  const failHtml=mlVmCtx.MetaLabelCore.buildDetailHtml('SOLUSDT',failBundle,'long');
  a.match(failHtml,/1h K 线网络请求失败/,'网络错误必须明示拉取失败而非伪报 K 线不足');
  a.ok(!failHtml.includes('insufficient_bars'),'拉取失败不得误导为 insufficient_bars');
});

test('验收闭环 E3 / G2 / E2：fetchX 共享总预算不翻倍、Deribit 08:00 UTC 同日到期截断、data 分支 hydrate 零污染 main 索引',async()=>{
  /* E3：fetchX 主源 data 分支与同源回退共享单一总 deadline（10s），绝不翻倍至 20s，且双源均失败时同时披露两源错误 */
  const html=fs.readFileSync(path.join(__dirname,'index.html'),'utf8');
  const sIdx=html.indexOf('let apiCooldownUntil=0;');
  const fEnd=html.indexOf('\nconst jget=',sIdx);
  a.ok(sIdx>0&&fEnd>sIdx,'定位 index.html 中 resolveSnapshotUrl 与 fetchX');
  let fakeNow=1000000;
  const timers=[];
  const fetchedUrls=[];
  let fetchHandler=null;
  const fxCtx=vm.createContext({
    AbortController,Error,Promise,Math,Number,String,Array,Object,Set,Map,URL,
    Date:{now:()=>fakeNow,parse:Date.parse},
    setTimeout:(fn,ms)=>{const id=timers.length+1;timers.push({id,ms,at:fakeNow+Math.max(0,ms|0),fn,cleared:false});return id},
    clearTimeout:(id)=>{const t=timers.find(x=>x.id===id);if(t)t.cleared=true},
    location:{protocol:'https:',hostname:'alchemyoo.github.io',pathname:'/oi-radar/',href:'https://alchemyoo.github.io/oi-radar/'},
    fetch:(url,opts)=>{fetchedUrls.push(url);return fetchHandler(url,opts)}
  });
  vm.runInContext(html.slice(sIdx,fEnd),fxCtx);

  /* E3-1：主源挂满 10s -> 触发 TimeoutError 立即结束，不发 fallback，不拖成 20s */
  fetchHandler=(url,opts)=>new Promise((_,rej)=>{
    if(opts?.signal?.aborted)return rej(Object.assign(new Error('Aborted'),{name:'AbortError'}));
    opts?.signal?.addEventListener('abort',()=>rej(Object.assign(new Error('Aborted'),{name:'AbortError'})));
  });
  let err1=null;
  const p1=fxCtx.fetchX('gex-snapshot.json','json',10000).catch(e=>{err1=e});
  fakeNow=1000000+10000;
  for(const t of timers.slice())if(!t.cleared&&t.at<=fakeNow){t.cleared=true;t.fn()}
  await p1;
  a.ok(err1&&err1.name==='TimeoutError','主源挂满 10s 必须抛出 TimeoutError');
  a.equal(fetchedUrls.length,1,'主源超时耗尽总预算后绝不得再启动第二个 10s 回退请求');

  /* E3-2：主源在第 6s 返回 HTTP 404 -> 回退请求只能拿到剩余 4s 预算，绝非再给完整 10s */
  timers.length=0;fetchedUrls.length=0;fakeNow=2000000;
  fetchHandler=(url,opts)=>{
    if(url.startsWith('https://raw.githubusercontent.com/')){
      return new Promise(res=>{fakeNow+=6000;res({ok:false,status:404,headers:{get:()=>null}})});
    }
    return new Promise((_,rej)=>{
      opts?.signal?.addEventListener('abort',()=>rej(Object.assign(new Error('Aborted'),{name:'AbortError'})));
    });
  };
  let err2=null;
  const p2=fxCtx.fetchX('gex-snapshot.json','json',10000).catch(e=>{err2=e});
  await new Promise(r=>setImmediate(r));
  const fbTimer=timers.find(t=>!t.cleared);
  a.ok(fbTimer&&fbTimer.ms===4000,`主源耗时 6s 后，同源回退仅允许剩余 4000ms 预算（实际 ${fbTimer&&fbTimer.ms}）`);
  fakeNow=2000000+10000;
  for(const t of timers.slice())if(!t.cleared&&t.at<=fakeNow){t.cleared=true;t.fn()}
  await p2;
  a.ok(err2&&err2.name==='TimeoutError','总耗时 10s 时回退请求立即超时终止');

  /* E3-3：主源 HTTP 502 + 回退 HTTP 404 -> 抛出的错误同时包含两源原因 */
  timers.length=0;fetchedUrls.length=0;fakeNow=3000000;
  fetchHandler=(url)=>Promise.resolve(url.startsWith('https://raw.githubusercontent.com/')?{ok:false,status:502,headers:{get:()=>null}}:{ok:false,status:404,headers:{get:()=>null}});
  let err3=null;
  await fxCtx.fetchX('gex-snapshot.json','json',10000).catch(e=>{err3=e});
  a.ok(err3,'双源失败必须拒绝');
  a.match(err3.message,/HTTP 502.*HTTP 404/,'双源失败必须同时披露 data 分支与同源回退两个错误');

  /* G2：同日 Deribit 08:00 UTC 到期行在 07:59 UTC 仍有效、08:01 UTC 在前端 freshOf 与 Python merge-existing 双端同时淘汰 */
  const tBefore=Date.UTC(2026,11,8,7,59,0);
  const tAfter=Date.UTC(2026,11,8,8,1,0);
  const deribitRow={sym:'BTCUSDT',src:'Deribit期权',updatedAt:tBefore-60000,spot:98000,netGex:120,cw:100000,pw:95000,hvl:97000,pcr:0.8,mainExp:'2026-12-08'};
  const stockCtx=vm.createContext({
    console,Date,Intl,Map,Set,Promise,Math,Number,String,Array,Object,JSON,isFinite,
    setTimeout,clearTimeout,setInterval:()=>1,clearInterval:()=>{},
    API:'https://api.test',$:()=>null,document:{hidden:false},esc:String,clsP:()=>'',fPrice:String,fC:String,toast:()=>{},
    fetch:async()=>({ok:true,json:async()=>({generatedAt:tBefore,coins:[]})}),
    jget:async(url)=>url.startsWith('gex-snapshot.json')?{updatedAt:tBefore-60000,symbols:[deribitRow]}:[]
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname,'stock.js'),'utf8'),stockCtx);
  await stockCtx.GexState.loadQuiet(true);
  a.ok(stockCtx.GexState.freshOf('BTCUSDT',6*3600000,tBefore),'07:59 UTC 距 Deribit 08:00 UTC 到期前仍应放行');
  a.equal(stockCtx.GexState.freshOf('BTCUSDT',6*3600000,tAfter),null,'08:01 UTC 超过 Deribit 08:00 UTC 交割时刻后必须立即拦截');

  const {execFileSync}=require('node:child_process');
  let py='python';
  for(const cmd of ['python','python3']){try{execFileSync(cmd,['--version'],{stdio:'ignore'});py=cmd;break}catch(e){}}
  const pyG2=`
import importlib.util, json, sys
from pathlib import Path
spec = importlib.util.spec_from_file_location('gex', Path(sys.argv[1]) / 'gex-snapshot-collector.py')
mod = importlib.util.module_from_spec(spec); spec.loader.exec_module(mod)
row = json.loads(sys.argv[2])
before_ms, after_ms = int(sys.argv[3]), int(sys.argv[4])
r_before = mod.filter_merge_existing_rows([row], before_ms - 60000, before_ms)
r_after = mod.filter_merge_existing_rows([row], before_ms - 60000, after_ms)
assert 'BTCUSDT' in r_before, '07:59 UTC 应保留'
assert 'BTCUSDT' not in r_after, '08:01 UTC 已过 Deribit 08:00 UTC 交割时刻必须剔除'
print('G2_PY_OK')
`;
  a.equal(execFileSync(py,['-B','-c',pyG2,__dirname,JSON.stringify(deribitRow),String(tBefore),String(tAfter)],{encoding:'utf8'}).trim(),'G2_PY_OK');

  /* E2：静态检查 + 本地隔离 bare Git 端到端验证：git show FETCH_HEAD:FILE 写工作树绝不污染 main 索引，且主分支后续 pull --ff-only 零阻断 */
  for(const rel of ['.github/workflows/gex-snapshot.yml','tools/tokyo/cg-snapshot.sh','tools/tokyo/gex-snapshot.sh']){
    const txt=fs.readFileSync(path.join(__dirname,rel),'utf8');
    a.ok(!txt.includes('git checkout FETCH_HEAD --'),`${rel} 严禁使用会污染 main 索引的 git checkout FETCH_HEAD --`);
    a.ok(txt.includes('git show'),`${rel} 必须使用只写工作树的 git show 导出 data 分支快照`);
  }
  for(const fn of fs.readdirSync(path.join(__dirname,'tools/tokyo')).filter(f=>f.endsWith('.sh'))){
    const txt=fs.readFileSync(path.join(__dirname,'tools/tokyo',fn),'utf8');
    a.ok(!/git pull[^\n]*\|\|\s*true/.test(txt),`tools/tokyo/${fn} 不得用 || true 静默吞掉 git pull 同步失败`);
  }
  const os=require('node:os');
  const findGitBin=()=>{
    const cands=['git','C:\\Program Files\\Git\\cmd\\git.exe','C:\\Program Files (x86)\\Git\\cmd\\git.exe'];
    const localApp=process.env.LOCALAPPDATA||'';
    if(localApp){
      const ghdDir=path.join(localApp,'GitHubDesktop');
      try{
        for(const d of fs.readdirSync(ghdDir).filter(x=>x.startsWith('app-')).sort().reverse()){
          cands.push(path.join(ghdDir,d,'resources','app','git','cmd','git.exe'));
        }
      }catch(e){}
    }
    for(const c of cands){
      try{execFileSync(c,['--version'],{stdio:'ignore'});return c}catch(e){}
    }
    return null;
  };
  const gitBin=findGitBin();
  a.ok(gitBin,'需要可用 git 可执行程序以端到端验证 data 分支 hydrate 隔离');
  const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'oi-e2-git-'));
  try{
    const git=(cwd,args)=>execFileSync(gitBin,args,{cwd,encoding:'utf8',env:{...process.env,GIT_AUTHOR_NAME:'t',GIT_AUTHOR_EMAIL:'t@t',GIT_COMMITTER_NAME:'t',GIT_COMMITTER_EMAIL:'t@t'}}).trim();
    const bare=path.join(tmp,'origin.git'),w1=path.join(tmp,'worker'),w2=path.join(tmp,'upstream');
    fs.mkdirSync(bare);git(bare,['init','--bare']);
    git(tmp,['clone',bare,w1]);
    git(w1,['checkout','-b','main']);
    fs.writeFileSync(path.join(w1,'gex-snapshot.json'),'{"updatedAt":1000}\n');
    git(w1,['add','gex-snapshot.json']);git(w1,['commit','-m','init main 1000']);git(w1,['push','-u','origin','main']);
    /* 创建孤立 data 分支含 updatedAt:2000 */
    const wt=path.join(tmp,'wt-data');
    git(w1,['worktree','add','--detach',wt,'HEAD']);
    git(wt,['checkout','--orphan','data']);git(wt,['rm','-rf','--ignore-unmatch','.']);
    fs.writeFileSync(path.join(wt,'gex-snapshot.json'),'{"updatedAt":2000}\n');
    git(wt,['add','gex-snapshot.json']);git(wt,['commit','-m','data 2000']);git(wt,['push','origin','HEAD:refs/heads/data']);
    git(w1,['worktree','remove','--force',wt]);
    /* E2 修复路径：只写工作树 git show FETCH_HEAD:gex-snapshot.json，随后显式 reset+checkout HEAD 还原 */
    git(w1,['fetch','--depth=1','origin','data']);
    const blob=git(w1,['show','FETCH_HEAD:gex-snapshot.json']);
    a.match(blob,/2000/);
    fs.writeFileSync(path.join(w1,'gex-snapshot.json'),blob+'\n');
    a.equal(git(w1,['diff','--cached','--name-only']),'','git show hydrate 绝不能向 main 索引写入任何暂存变更');
    git(w1,['reset','-q','HEAD','--','gex-snapshot.json']);
    git(w1,['checkout','-q','HEAD','--','gex-snapshot.json']);
    a.equal(git(w1,['status','--porcelain']),'','按 HEAD 还原后 main 索引与工作树必须 100% 干净');
    /* 另一克隆推进 origin/main 同文件至 1500，验证 worker 执行 git pull --ff-only origin main 无冲突顺利更新 */
    git(tmp,['clone','-b','main',bare,w2]);
    fs.writeFileSync(path.join(w2,'gex-snapshot.json'),'{"updatedAt":1500}\n');
    git(w2,['add','gex-snapshot.json']);git(w2,['commit','-m','main 1500']);git(w2,['push','origin','main']);
    git(w1,['pull','--ff-only','--quiet','origin','main']);
    a.match(fs.readFileSync(path.join(w1,'gex-snapshot.json'),'utf8'),/1500/,'main 后续 fast-forward 同步必须零阻断拉取最新代码');
  }finally{
    fs.rmSync(tmp,{recursive:true,force:true});
  }
});

test('精准止损引擎（500U×10x 硬控单笔实亏 ≤100U）：硬限换算、狙击挂单保留真结构止损、高噪插针币自动淘汰、刷新漂移超限拒入账与作战室告警',async()=>{
  const H=3600000,NOW=Date.UTC(2026,11,8,5,30,0);
  const RealDate=Date;
  function MockDate(...args){return args.length?new RealDate(...args):new RealDate(NOW)}
  MockDate.now=()=>NOW;MockDate.UTC=RealDate.UTC;MockDate.parse=RealDate.parse;

  const decSrc=fs.readFileSync(__dirname+'/decision.js','utf8').replace(
    '  root.DECIDE=DECIDE;',
    '  root.__sl={fixedMarginRiskBudget,effectiveMaxStopPct,precisionStopProfile,detectDirectionalSetup,refreshFinalPlansQuotes,trackPlanInLedger,calcSizing};root.DECIDE=DECIDE;'
  );
  let premMock=[],bookMock=[];
  const ctx=vm.createContext({
    console,Date:MockDate,Intl,Map,Set,Promise,Math,Number,String,Array,Object,JSON,isFinite,
    encodeURIComponent,SmcCore,OrderFlowCore,
    setTimeout,clearTimeout,setInterval:()=>1,clearInterval:()=>{},
    localStorage:{getItem:()=>null,setItem:()=>{}},
    $:()=>null,document:{hidden:false},navigator:{},
    API:'https://api.test',clsP:()=>'',toast:()=>{},fC:String,fN:String,
    pool:async(xs,n,f)=>Promise.all(xs.map(f)),
    jget:async(url)=>{
      if(url.includes('/fapi/v1/premiumIndex'))return premMock;
      if(url.includes('/fapi/v1/ticker/bookTicker'))return bookMock;
      return [];
    }
  });
  vm.runInContext(decSrc,ctx);

  /* 1) 默认配置与数学换算：500U × 10x = $5000，止损上限 $100，扣 0.10% 成本后允许价差 <= 1.89%，含费实亏 <= $99.5 <= $100 */
  a.equal(ctx.DECIDE.sizingMode,'fixed_margin');
  a.equal(ctx.DECIDE.accountUsd,500);
  a.equal(ctx.DECIDE.orderLev,10);
  a.equal(ctx.DECIDE.maxLossUsd,100);
  const maxSp=ctx.__sl.effectiveMaxStopPct(true,false,0.0010);
  a.ok(Math.abs(maxSp-0.0189)<1e-9,`500U×10x 扣0.10%费后最大允许价差须为 1.89%，实际 ${maxSp}`);
  a.ok(5000*(maxSp+0.0010)<=100.0,'按最大允许价差核算含费实亏必须严格 <= $100');

  /* 2) 精准狙击挂单优化：结构止损距离 2.35% (>1.89%) 但标的 ATR≈1.1% 具备呼吸空间 -> 自动转限价狙击挂单保留真结构 SL 且实亏 <= $100 */
  const wfOk={n:10,wr:70,tp1Rate:78,avgR:0.28,shrunkR:0.22,limPass:true,limAvgR:0.16,limFillRate:0.85,pass:true};
  ctx.DECIDE.style='swing';
  ctx.DECIDE.benchData={crypto:{usable:true,bull:true,bear:false,topExhaust:false,shockDump:false,shockPump:false,bDeltaPct:3.0}};
  const closed4h=Array.from({length:60},(_,i)=>{
    const c=100+i*0.5;
    return {t:i*4*H,endT:(i+1)*4*H-1,o:c-0.3,h:c+0.6,l:c-0.5,c,v:12000,q:1200000,tbq:760000,delta:320000};
  });
  const closed1hSniper=Array.from({length:120},(_,i)=>{
    const base=i<112?(100+i*0.20+(i%3===0?-0.5:0.3)):(122.4+(i%2===0?-0.4:0.2));
    if(i===118){
      /* 前一根回踩 EMA20 留下真实结构低点 120.2，距现价 122.8 约 2.29% (>1.89% 硬限) */
      return {t:i*H,endT:(i+1)*H-1,o:122.1,h:122.4,l:120.2,c:121.8,v:8000,q:950000,tbq:480000,delta:10000};
    }
    if(i===119){
      return {t:i*H,endT:(i+1)*H-1,o:121.9,h:123.0,l:121.7,c:122.8,v:9500,q:1150000,tbq:760000,delta:370000};
    }
    return {t:i*H,endT:(i+1)*H-1,o:base-(i%2===0?-0.35:0.30),h:base+0.55,l:base-0.55,c:base,v:6000,q:720000,tbq:430000,delta:140000};
  });
  const pxS=closed1hSniper.at(-1).c;
  const metaS={sym:'SNIPERUSDT',base:'SNIPER',name:'SNIPER',isStock:false,sectorKey:'crypto',sectorName:'加密永续',underlyingGroup:'SNIPERUSDT',px:pxS,quoteSourceAt:NOW,quoteReceivedAt:NOW,quoteAt:NOW,priceSource:'markPrice',chg24:4.2,excess24:2.5,vol24:600e6,spreadPct:0.02,fr:0.0001};
  const sniperPlan=ctx.__sl.detectDirectionalSetup('long',metaS,closed1hSniper,closed4h,null,{t:120*H,c:pxS},SmcCore.analyze(closed4h,{sLen:8}),SmcCore.analyze(closed1hSniper,{sLen:10}),wfOk,0.0010);
  a.ok(sniperPlan,'温和波动标的略宽于 1.89% 的结构止损应通过精准狙击挂单优化通过');
  a.equal(sniperPlan.execMode,'limit','必须转为回踩狙击限价单，严禁现价盲追导致实亏超 $100');
  a.ok(sniperPlan.entry<pxS,'多单狙击挂单入场价必须优于现价');
  const szS=ctx.__sl.calcSizing(sniperPlan);
  a.ok(szS.effectiveRiskUsd<=100.01,`狙击挂单 10x 含费实亏必须 <= $100，实际 $${szS.effectiveRiskUsd.toFixed(2)}`);
  a.ok(sniperPlan.reasons.some(r=>r.includes('精准止损狙击挂单')),'须在理由中清晰披露精准狙击挂单优化');

  /* 3) 高噪插针币自动淘汰：1h ATR 约 4.0% 的剧烈波动币（0.85×ATR=3.4% > 1.89%）必须被硬过滤 */
  const closed1hNoisy=Array.from({length:120},(_,i)=>{
    const base=100+i*0.18;
    const o=base-1.5,h=base+2.5,l=base-2.5,c=i===119?base+1.8:base;
    return {t:i*H,endT:(i+1)*H-1,o,h,l,c,v:6000,q:720000,tbq:460000,delta:200000};
  });
  const pxN=closed1hNoisy.at(-1).c;
  const noisyPlan=ctx.__sl.detectDirectionalSetup('long',{...metaS,sym:'NOISYUSDT',base:'NOISY',px:pxN},closed1hNoisy,closed4h,null,{t:120*H,c:pxN},SmcCore.analyze(closed4h,{sLen:8}),SmcCore.analyze(closed1hNoisy,{sLen:10}),wfOk,0.0010);
  a.equal(noisyPlan,null,'1h 单柱波动 4%+ 的高噪插针币在 <=$100 硬限下必须直接淘汰');

  /* 4) 阶段 4 刷新漂移超 $100 硬限必须立即拒绝入账 */
  premMock=[{symbol:'DRIFTUSDT',markPrice:'100.45',time:NOW-100}];
  bookMock=[{symbol:'DRIFTUSDT',bidPrice:'100.44',askPrice:'100.46',time:NOW-100}];
  const driftPlan={
    sym:'DRIFTUSDT',base:'DRIFT',name:'DRIFT',isStock:false,macroBucket:'CRYPTO_BETA',
    side:'long',execMode:'market',tier:'S',tag:'顺势回踩确认',score:88,estExpR:0.25,atr:1.2,
    close:100,entry:100,sl:98.35,tp1:102.5,tp2:105,stopPct:0.0165,tp1Pct:0.025,tp2Pct:0.05,costPct:0.10,netRR1:1.37,netRR2:2.8,riskScale:1.0,
    priceSource:'markPrice',quoteSourceAt:NOW-20000,quoteReceivedAt:NOW-20000,quoteAt:NOW-20000,planCreatedAt:NOW-20000
  };
  await ctx.__sl.refreshFinalPlansQuotes([driftPlan]);
  a.equal(driftPlan._quoteInvalid,true,'现价漂移后导致 10x 含费实亏达 ~$109.5 > $100 时必须淘汰');
  a.equal(ctx.__sl.trackPlanInLedger(driftPlan,true),false);

  /* 5) smc.js 单币作战室：超 $100 显示红警；自动取点严格控制在 <= $100 内 */
  const rkBody={innerHTML:'',querySelector:()=>null,querySelectorAll:()=>[]};
  const sCtx=vm.createContext({
    console,Date:MockDate,Map,Set,Math,Number,String,Array,Object,JSON,isFinite,parseFloat,
    localStorage:{getItem:()=>null,setItem:()=>{}},$:sel=>sel==='#riskBody'?rkBody:null,$$:()=>[],
    fC:v=>String(Math.round(v)),fN:(v,d)=>Number(v).toFixed(d||2),toast:()=>{},
    DECIDE:{sizingMode:'fixed_margin',accountUsd:500,maxLossUsd:100,riskUsd:100,feePct:0.08}
  });
  vm.runInContext(fs.readFileSync(__dirname+'/smc.js','utf8'),sCtx);
  Object.assign(sCtx.SmcState.RISK,{sym:'SOLUSDT',side:'long',sizingMode:'fixed_margin',entry:'100',sl:'97.0',tp:'106',accountUsd:500,maxLossUsd:100,feePct:0.08,planCtx:null});
  sCtx.SmcState.riskRender();
  a.match(rkBody.innerHTML,/超出单笔止损上限.*\$154.*\$100/,'作战室止损 3%（10x实亏 $154 > $100）必须触发红色超限告警');
});

test('策略提示单全自动加入影子信号账本：S/A 级现价与挂单全自动入账、同币 HTTP 429 不重复建仓、支持切换同因子限1单与仅手动',async()=>{
  const NOW=Date.UTC(2026,11,8,5,45,0);
  const RealDate=Date;
  function MockDate(...args){return args.length?new RealDate(...args):new RealDate(NOW)}
  MockDate.now=()=>NOW;MockDate.UTC=RealDate.UTC;MockDate.parse=RealDate.parse;

  const decSrc=fs.readFileSync(__dirname+'/decision.js','utf8').replace(
    '  root.DECIDE=DECIDE;',
    '  root.__auto={decideScan,trackPlanInLedger,decideRender,setUniverse:fn=>{gatherUniverse=fn},setEvaluate:fn=>{evaluateCandidate=fn}};root.DECIDE=DECIDE;'
  );
  const hostEl={innerHTML:'',querySelectorAll:()=>[],querySelector:()=>null};
  const store=new Map();
  const ctx=vm.createContext({
    console,Date:MockDate,Intl,Map,Set,Promise,Math,Number,String,Array,Object,JSON,isFinite,
    encodeURIComponent,SmcCore,
    setTimeout,clearTimeout,setInterval:()=>1,clearInterval:()=>{},
    localStorage:{getItem:k=>store.get(k)||null,setItem:(k,v)=>store.set(k,v)},
    $:sel=>sel==='#decideHost'?hostEl:null,document:{hidden:false},navigator:{},
    API:'https://api.test',clsP:()=>'',toast:()=>{},fC:String,fN:String,
    pool:async(xs,n,f)=>Promise.all(xs.map(f)),
    jget:async(url)=>{
      if(url.includes('/fapi/v1/premiumIndex')){
        return [
          {symbol:'NEARUSDT',markPrice:'2.95',time:NOW-200},
          {symbol:'SOLUSDT',markPrice:'150.0',time:NOW-200},
          {symbol:'ETHUSDT',markPrice:'3500.0',time:NOW-200}
        ];
      }
      if(url.includes('/fapi/v1/ticker/bookTicker')){
        return [
          {symbol:'NEARUSDT',bidPrice:'2.949',askPrice:'2.951',time:NOW-100},
          {symbol:'SOLUSDT',bidPrice:'149.98',askPrice:'150.02',time:NOW-100},
          {symbol:'ETHUSDT',bidPrice:'3499.5',askPrice:'3500.5',time:NOW-100}
        ];
      }
      return [];
    }
  });
  vm.runInContext(decSrc,ctx);

  /* 默认模式现为 bucket_cap（90天跨牛熊实测可将最大回撤降低 95%），同宏观因子每方向仅自动入账最高分 1 笔 */
  a.equal(ctx.DECIDE.autoTrackMode,'bucket_cap','默认须启用同宏观因子限1单自动入账，防止相关山寨同向堆仓暴亏');

  const mkCard=(sym,tier,execMode,entry,sl,tp1,tp2,expR)=>({
    sym,base:sym.replace('USDT',''),name:sym,isStock:false,sectorKey:'crypto',sectorName:'加密永续',underlyingGroup:sym,
    macroBucket:'CRYPTO_BETA',side:'long',execMode,tier,tag:'顺势回踩闭线确认',indepLeader:false,
    score:tier==='S'?86:76,estExpR:expR,wf:{n:6,wr:68,avgR:0.20},
    close:entry,entry,sl,tp1,tp2,atr:entry*0.011,adx:26,cvd4Pct:4.5,spreadPct:0.02,costPct:0.10,
    stopPct:Math.abs(entry-sl)/entry,tp1Pct:Math.abs(tp1-entry)/entry,tp2Pct:Math.abs(tp2-entry)/entry,
    netRR1:1.15,netRR2:2.4,slReason:'结构低点',tp1Src:'前高',tp2Src:'延伸',
    quoteSourceAt:NOW-500,quoteReceivedAt:NOW-500,quoteAt:NOW-500,planCreatedAt:NOW-500,priceSource:'markPrice',
    reasons:['主信号'],invalidNote:'跌破止损'
  });

  const planMap=new Map([
    ['NEARUSDT',mkCard('NEARUSDT','A','limit',2.91,2.87,2.98,3.04,0.14)],
    ['SOLUSDT',mkCard('SOLUSDT','A','market',150.0,147.8,153.2,157.0,0.16)],
    ['ETHUSDT',mkCard('ETHUSDT','S','limit',3460,3410,3540,3640,0.24)]
  ]);
  ctx.__auto.setUniverse(async()=>[{sym:'NEARUSDT'},{sym:'SOLUSDT'},{sym:'ETHUSDT'}]);
  ctx.__auto.setEvaluate(async c=>({plan:planMap.get(c.sym)}));

  /* 首次扫描（默认 bucket_cap）：3 张同桶 CRYPTO_BETA|long 仅自动入账最高分的 ETHUSDT */
  await ctx.__auto.decideScan(true);
  a.equal(ctx.DECIDE.plans.length,3);
  a.equal(ctx.DECIDE.ledger.length,1,'默认 bucket_cap 模式下同宏观桶同方向仅自动入账最高分 1 笔');
  a.equal(ctx.DECIDE.ledger[0].sym,'ETHUSDT');
  a.match(hostEl.innerHTML,/同因子限1单自动入账/,'账本标题须标示同因子限1单自动入账');

  /* 切换为 all_signals 模式：全部 3 张策略提示单（含 A 级且期望 0.14R）全部自动加入影子账本 */
  ctx.DECIDE.autoTrackMode='all_signals';
  await ctx.__auto.decideScan(true);
  a.equal(ctx.DECIDE.ledger.length,3,'切换 all_signals 后全部 3 张策略提示单必须全部自动入账');
  a.deepEqual(ctx.DECIDE.ledger.map(t=>t.sym).sort(),['ETHUSDT','NEARUSDT','SOLUSDT']);
  a.ok(ctx.DECIDE.ledger.every(t=>t.auto===true&&t.sizingMode==='fixed_margin'&&t.marginUsd===500&&t.leverage===10&&t.riskUsd<=100.01),'每笔自动入账均须冻结 $500×10x 且实亏 <= $100');
  a.match(hostEl.innerHTML,/✓ 自动盯盘中/,'已自动入账的卡片按钮须明确展示「✓ 自动盯盘中」');
  a.match(hostEl.innerHTML,/策略单全自动入账/,'账本标题须明确标示策略单全自动入账');

  /* 二次扫描 + HTTP 429 瞬时报错：同币活跃记录严禁重复入账 */
  ctx.DECIDE.ledger.find(t=>t.sym==='SOLUSDT').auditError='HTTP 429';
  await ctx.__auto.decideScan(true);
  a.equal(ctx.DECIDE.ledger.length,3,'再次扫描不得对已在账本中的活跃/429标的发生重复入账');

  /* 切换为 off 模式后，新提示币种不再自动入账 */
  ctx.DECIDE.autoTrackMode='off';
  planMap.set('AVAXUSDT',mkCard('AVAXUSDT','S','limit',35.0,34.5,36.0,37.2,0.28));
  ctx.__auto.setUniverse(async()=>[{sym:'AVAXUSDT'}]);
  await ctx.__auto.decideScan(true);
  a.equal(ctx.DECIDE.ledger.length,3,'关闭自动入账 (off) 后不再自动写入新信号');
});

test('可调杠杆引擎 (3x / 5x / 10x / 20x)：不同杠杆下严格守住 $100 止损上限、5x/3x 解锁波段结构单、账本标明杠杆且作战室双向联动',()=>{
  const H=3600000,NOW=Date.UTC(2026,11,8,6,0,0);
  const RealDate=Date;
  function MockDate(...args){return args.length?new RealDate(...args):new RealDate(NOW)}
  MockDate.now=()=>NOW;MockDate.UTC=RealDate.UTC;MockDate.parse=RealDate.parse;

  const decSrc=fs.readFileSync(__dirname+'/decision.js','utf8').replace(
    '  root.DECIDE=DECIDE;',
    '  root.__lv={effectiveMaxStopPct,precisionStopProfile,detectDirectionalSetup,calcSizing,trackPlanInLedger,decideRender,saveRiskCfg};root.DECIDE=DECIDE;'
  );
  const hostEl={innerHTML:'',querySelectorAll:()=>[],querySelector:()=>null};
  const store=new Map();
  const ctx=vm.createContext({
    console,Date:MockDate,Intl,Map,Set,Promise,Math,Number,String,Array,Object,JSON,isFinite,
    encodeURIComponent,SmcCore,OrderFlowCore,
    setTimeout,clearTimeout,setInterval:()=>1,clearInterval:()=>{},
    localStorage:{getItem:k=>store.get(k)||null,setItem:(k,v)=>store.set(k,v)},
    $:sel=>sel==='#decideHost'?hostEl:null,document:{hidden:false},navigator:{},
    API:'https://api.test',clsP:()=>'',toast:()=>{},fC:v=>String(Math.round(v)),fN:(v,d)=>Number(v).toFixed(d||2)
  });
  vm.runInContext(decSrc,ctx);

  /* 1) 各杠杆下最大允许止损价差与 $100 硬顶数学一致性校验（500U 本金，0.10% 成本） */
  const expectCaps=[
    [10,0.0189,5000],
    [5,0.0389,2500],
    [3,100/1500-0.0010-0.0001,1500],
    [2,0.0700,1000],
    [20,0.0089,10000]
  ];
  for(const [lv,expStop,expNotional] of expectCaps){
    ctx.DECIDE.orderLev=lv;ctx.DECIDE.maxLevCrypto=lv;ctx.DECIDE.maxLevStock=lv;
    const sp=ctx.__lv.effectiveMaxStopPct(true,false,0.0010);
    a.ok(Math.abs(sp-expStop)<1e-6,`${lv}x 杠杆允许最大止损应为 ${(expStop*100).toFixed(2)}%，实际 ${(sp*100).toFixed(2)}%`);
    a.ok(expNotional*(sp+0.0010)<=100.01,`${lv}x 杠杆按最大止损含费实亏必须 <= $100`);
  }

  /* 2) 中等波幅 1h 波段结构（ATR≈1.8%，结构止损约 3.2%）：10x 下超 $100 被拒，切至 5x / 3x 自动放行且单笔实亏严格 <= $100 */
  const wfOk={n:10,wr:70,tp1Rate:78,avgR:0.28,shrunkR:0.22,limPass:true,limAvgR:0.16,limFillRate:0.85,pass:true};
  ctx.DECIDE.style='swing';
  ctx.DECIDE.benchData={crypto:{usable:true,bull:true,bear:false,topExhaust:false,shockDump:false,shockPump:false,bDeltaPct:3.0}};
  const closed4h=Array.from({length:60},(_,i)=>{
    const c=100+i*0.6;
    return {t:i*4*H,endT:(i+1)*4*H-1,o:c-0.4,h:c+0.9,l:c-0.8,c,v:12000,q:1200000,tbq:760000,delta:320000};
  });
  const closed1hMidVol=Array.from({length:120},(_,i)=>{
    /* 先稳步上行至 158，近 6 根温和回踩 EMA20 释放 RSI 至 ~61，随后收阳企稳（1h ATR≈2.5%：10x 被 1.89% 硬限拒绝，5x 3.65% / 3x 4.53% 顺利解锁） */
    const base=i<112?(100+i*0.52+(i%3===0?-0.7:0.45)):(158.0-(i-112)*0.75);
    if(i===118){
      return {t:i*H,endT:(i+1)*H-1,o:154.2,h:154.8,l:152.2,c:153.4,v:8000,q:1150000,tbq:600000,delta:50000};
    }
    if(i===119){
      return {t:i*H,endT:(i+1)*H-1,o:153.5,h:156.2,l:153.2,c:155.8,v:9800,q:1450000,tbq:980000,delta:510000};
    }
    return {t:i*H,endT:(i+1)*H-1,o:base-(i%2===0?-0.5:0.45),h:base+2.05,l:base-2.05,c:base,v:6500,q:920000,tbq:550000,delta:180000};
  });
  const pxM=closed1hMidVol.at(-1).c;
  const metaM={sym:'MIDVOLUSDT',base:'MIDVOL',name:'MIDVOL',isStock:false,sectorKey:'crypto',sectorName:'加密永续',underlyingGroup:'MIDVOLUSDT',px:pxM,quoteSourceAt:NOW,quoteReceivedAt:NOW,quoteAt:NOW,priceSource:'markPrice',chg24:5.5,excess24:3.2,vol24:500e6,spreadPct:0.02,fr:0.0001};
  const htfSmc=SmcCore.analyze(closed4h,{sLen:8}),ltfSmc=SmcCore.analyze(closed1hMidVol,{sLen:10});

  ctx.DECIDE.orderLev=10;ctx.DECIDE.maxLevCrypto=10;ctx.DECIDE.maxLevStock=10;
  const plan10x=ctx.__lv.detectDirectionalSetup('long',metaM,closed1hMidVol,closed4h,null,{t:120*H,c:pxM},htfSmc,ltfSmc,wfOk,0.0010);
  a.equal(plan10x,null,'10x 杠杆配 $100 上限时，ATR~1.8% / 止损>3% 的波段结构必须被拒');

  ctx.DECIDE.orderLev=5;ctx.DECIDE.maxLevCrypto=5;ctx.DECIDE.maxLevStock=5;
  const plan5x=ctx.__lv.detectDirectionalSetup('long',metaM,closed1hMidVol,closed4h,null,{t:120*H,c:pxM},htfSmc,ltfSmc,wfOk,0.0010);
  a.ok(plan5x,'调低至 5x 杠杆（允许 ≤3.89% 止损）后，中等波幅波段结构单应顺利解锁');
  const sz5x=ctx.__lv.calcSizing(plan5x);
  a.equal(sz5x.leverage,5);
  a.equal(sz5x.notional,2500);
  a.ok(sz5x.effectiveRiskUsd<=100.01,`5x 杠杆单笔含费实亏必须 <= $100，实际 $${sz5x.effectiveRiskUsd.toFixed(2)}`);

  ctx.DECIDE.plans=[plan5x];
  ctx.__lv.trackPlanInLedger(plan5x,true);
  ctx.__lv.decideRender();
  a.equal(ctx.DECIDE.ledger[0].leverage,5,'影子账本须冻结该单开仓杠杆 5x');
  a.match(hostEl.innerHTML,/等额×5x.*精准≤3\.89%/,'决策总台工具栏须动态展示 5x 与 ≤3.89% 精准止损');
  a.match(hostEl.innerHTML,/5x (市|限)/,'影子账本行须明确展示该笔记录的杠杆倍数');

  ctx.DECIDE.orderLev=3;ctx.DECIDE.maxLevCrypto=3;ctx.DECIDE.maxLevStock=3;
  const plan3x=ctx.__lv.detectDirectionalSetup('long',metaM,closed1hMidVol,closed4h,null,{t:120*H,c:pxM},htfSmc,ltfSmc,wfOk,0.0010);
  a.ok(plan3x,'调低至 3x 杠杆（允许 ≤6.56% 止损）后，波段结构单应完整放行');
  const sz3x=ctx.__lv.calcSizing(plan3x);
  a.equal(sz3x.leverage,3);
  a.equal(sz3x.notional,1500);
  a.ok(sz3x.effectiveRiskUsd<=100.01,`3x 杠杆单笔含费实亏必须 <= $100，实际 $${sz3x.effectiveRiskUsd.toFixed(2)}`);

  /* 3) smc.js 单币作战室：同一 3.0% 止损从 10x 切换至 5x / 3x，实亏从 $154 降至 $77 / $46，自动消除超限红警并持久化 orderLev */
  const rkBody={innerHTML:'',querySelector:()=>null,querySelectorAll:()=>[]};
  const sStore=new Map();
  const sDecide={sizingMode:'fixed_margin',accountUsd:500,maxLossUsd:100,orderLev:10,maxLevCrypto:10,maxLevStock:10,riskUsd:100,feePct:0.08};
  const sCtx=vm.createContext({
    console,Date:MockDate,Map,Set,Math,Number,String,Array,Object,JSON,isFinite,parseFloat,
    localStorage:{getItem:k=>sStore.get(k)||null,setItem:(k,v)=>sStore.set(k,v)},$:sel=>sel==='#riskBody'?rkBody:null,$$:()=>[],
    fC:v=>String(Math.round(v)),fN:(v,d)=>Number(v).toFixed(d||2),toast:()=>{},
    DECIDE:sDecide
  });
  vm.runInContext(fs.readFileSync(__dirname+'/smc.js','utf8'),sCtx);
  Object.assign(sCtx.SmcState.RISK,{sym:'SOLUSDT',side:'long',sizingMode:'fixed_margin',entry:'100',sl:'97.0',tp:'106',accountUsd:500,maxLossUsd:100,leverage:10,feePct:0.08,planCtx:null});
  sCtx.SmcState.riskRender();
  a.match(rkBody.innerHTML,/超出单笔止损上限.*10x.*\$154/);

  sCtx.SmcState.RISK.leverage=5;
  /* 模拟作战室杠杆按钮/输入框的显式改杠杆路径（applyRiskLev → riskSaveCfg({levExplicit:true})） */
  sCtx.riskSaveCfg({levExplicit:true});
  sCtx.SmcState.riskRender();
  a.equal(sDecide.orderLev,5,'作战室调整杠杆为 5x 须双向同步至 DECIDE.orderLev');
  a.equal(JSON.parse(sStore.get('oif_risk_cfg')).orderLev,5,'oif_risk_cfg 须持久化 orderLev=5');
  a.doesNotMatch(rkBody.innerHTML,/超出单笔止损上限/,'5x 杠杆下 3.0% 止损实亏 $77 <= $100，红警必须消除');
  a.match(rkBody.innerHTML,/5x 名义开仓.*\$2500/);

  sCtx.SmcState.RISK.leverage=3;
  sCtx.SmcState.riskRender();
  a.match(rkBody.innerHTML,/3x 名义开仓.*\$1500/);
  a.doesNotMatch(rkBody.innerHTML,/超出单笔止损上限/);
});

test('优化方案 P0 全闭环（P1-N1 统一入账门 / P2-N1 Schema语义 / P2-N2 Cohort美元PF / P2-N3 同快照重推理）与 P1 结构反推杠杆',async()=>{
  const {execFileSync}=require('node:child_process');
  const NOW=Date.UTC(2026,11,8,14,0,0),H=3600000,M5=300000;
  const RealDate=Date;
  function MockDate(...args){return args.length?new RealDate(...args):new RealDate(NOW)}
  MockDate.now=()=>NOW;MockDate.UTC=RealDate.UTC;MockDate.parse=RealDate.parse;

  /* ---------- 1) P1-N1：统一最终入账门 + 作战室真实 3x->5x->10x 控件 + 手动/自动补录回归 ---------- */
  const store1=new Map();
  let decHostHtml='';
  const decBtnMap=new Map();
  const decHost={
    get innerHTML(){return decHostHtml},
    set innerHTML(v){decHostHtml=v},
    querySelector:sel=>decBtnMap.get(sel)||null,
    querySelectorAll:sel=>decBtnMap.get(sel)||[]
  };
  const rkButtons=[];
  let rkHtml='';
  const rkBody={
    get innerHTML(){return rkHtml},
    set innerHTML(v){
      rkHtml=v;
      rkButtons.length=0;
      for(const lv of [3,5,10])rkButtons.push({dataset:{rkLv:String(lv)},onclick:null});
    },
    querySelector:()=>null,
    querySelectorAll:sel=>sel==='[data-rk-lv]'?rkButtons:[]
  };
  const ctx1=vm.createContext({
    console,Date:MockDate,Intl,Map,Set,Promise,Math,Number,String,Array,Object,JSON,isFinite,parseFloat,
    encodeURIComponent,SmcCore,OrderFlowCore,MetaLabelCore,
    setTimeout,clearTimeout,setInterval:()=>1,clearInterval:()=>{},
    localStorage:{getItem:k=>store1.get(k)||null,setItem:(k,v)=>store1.set(k,v)},
    $:sel=>sel==='#decideHost'?decHost:(sel==='#riskBody'?rkBody:null),
    $$:()=>[],document:{hidden:false},navigator:{},API:'https://www.binance.com',
    clsP:()=>'',toast:()=>{},fC:v=>String(Math.round(v)),fN:(v,d)=>Number(v).toFixed(d||2),
    pool:async(xs,n,f)=>Promise.all(xs.map(f)),
    jget:async()=>[]
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname,'smc.js'),'utf8'),ctx1);
  const decSrc1=fs.readFileSync(path.join(__dirname,'decision.js'),'utf8').replace(
    '  root.DECIDE=DECIDE;',
    '  root.__p0={admitPlanToLedger,trackPlanInLedger,ledgerSummary,calcSizing,decideOpenInCockpit,decideRender,currentPolicySha256,saveRiskCfg};root.DECIDE=DECIDE;'
  );
  vm.runInContext(decSrc1,ctx1);

  /* 正对照 3x (54U) 与 5x (90U) 合法放行（本例专测杠杆上限入账门禁，显式设 all_signals 隔离同桶并发限额）；切至 10x (180U > 100U) 经由作战室真实控件、手动入账与自动补录均必拒 */
  ctx1.DECIDE.sizingMode='fixed_margin';ctx1.DECIDE.autoTrackMode='all_signals';ctx1.DECIDE.accountUsd=500;ctx1.DECIDE.maxLossUsd=100;
  ctx1.DECIDE.orderLev=3;ctx1.DECIDE.maxLevCrypto=3;ctx1.DECIDE.maxLevStock=3;ctx1.__p0.saveRiskCfg();
  const mkLevPlan=(sym,sl,extra={})=>({
    sym,base:sym.replace('USDT',''),name:sym,isStock:false,sectorKey:'crypto',sectorName:'加密永续',macroBucket:'CRYPTO_BETA',
    side:'long',execMode:'limit',tier:'S',tag:'顺势回踩闭线确认',score:88,estExpR:0.25,
    close:100.5,entry:100,sl,tp1:104,tp2:108,stopPct:Math.abs(100-sl)/100,tp1Pct:0.04,tp2Pct:0.08,
    spreadPct:0.02,costPct:0.10,netRR1:1.05,netRR2:2.15,adx:26,cvd4Pct:4.5,riskScale:1.0,
    slReason:'结构低点',tp1Src:'前高',tp2Src:'延伸',reasons:['主信号'],invalidNote:'跌破止损',
    policySha256:ctx1.__p0.currentPolicySha256(),
    quoteSourceAt:NOW-1000,quoteReceivedAt:NOW-1000,quoteAt:NOW-1000,planCreatedAt:NOW-1000,priceSource:'markPrice',
    ...extra
  });

  const r3=ctx1.__p0.admitPlanToLedger(mkLevPlan('LEV3USDT',96.5),{isAutoShadow:true});
  a.equal(r3.ok,true,'3x 下 3.5% 止损含费风险 54U <= 100U 必须放行');
  a.ok(Math.abs(r3.record.unitRiskAtFill-54)<1e-6);

  ctx1.DECIDE.orderLev=5;ctx1.DECIDE.maxLevCrypto=5;ctx1.DECIDE.maxLevStock=5;ctx1.__p0.saveRiskCfg();
  const r5=ctx1.__p0.admitPlanToLedger(mkLevPlan('LEV5USDT',96.5),{isAutoShadow:true});
  a.equal(r5.ok,true,'5x 下 3.5% 止损含费风险 90U <= 100U 必须放行');
  a.ok(Math.abs(r5.record.unitRiskAtFill-90)<1e-6);

  /* 真实跨页作战室控件：先载入 3x 合法旧计划，真实触发 SMC 3x -> 5x -> 10x 按钮 */
  ctx1.DECIDE.orderLev=3;ctx1.DECIDE.maxLevCrypto=3;ctx1.DECIDE.maxLevStock=3;ctx1.__p0.saveRiskCfg();
  const old3xPlan=mkLevPlan('OLD3XUSDT',96.5);
  ctx1.DECIDE.plans=[old3xPlan];
  ctx1.DECIDE.plansPolicySha256=old3xPlan.policySha256;
  ctx1.DECIDE.plansStale=false;
  ctx1.__p0.decideOpenInCockpit(old3xPlan,[old3xPlan]);
  ctx1.SmcState.riskRender();
  rkButtons.find(b=>b.dataset.rkLv==='5').onclick();
  a.equal(ctx1.DECIDE.orderLev,5);
  rkButtons.find(b=>b.dataset.rkLv==='10').onclick();
  a.equal(ctx1.DECIDE.orderLev,10,'作战室点击 10x 按钮必须同步 DECIDE.orderLev=10');
  a.equal(ctx1.DECIDE.plansStale,true,'跨页调杠杆后旧 plans 必须立即标记为陈旧失效');

  /* 三条入账路径对 10x 下 180U 旧计划均必须拒绝 */
  const rejAuto=ctx1.__p0.admitPlanToLedger(old3xPlan,{isAutoShadow:true});
  a.equal(rejAuto.ok,false,'自动入账必须拒绝 3x->10x 失效旧计划');
  const rejManual=ctx1.__p0.admitPlanToLedger(old3xPlan,{isAutoShadow:false});
  a.equal(rejManual.ok,false,'手动入账必须拒绝 3x->10x 失效旧计划');
  await new Promise(r=>setTimeout(r,20));
  /* 直接传入匹配 10x policySha 但风险 180U 的计划，也必须因 exceeds_fixed_max_loss 拒绝 */
  const freshOver=mkLevPlan('OVER10USDT',96.5,{policySha256:ctx1.__p0.currentPolicySha256()});
  const rejBudget=ctx1.__p0.admitPlanToLedger(freshOver,{isAutoShadow:false});
  a.equal(rejBudget.ok,false,'10x 含费风险 180U > 100U 无论自动/手动均必须拒绝');
  a.equal(rejBudget.reason,'exceeds_fixed_max_loss');
  a.ok(ctx1.DECIDE.researchEvents.some(e=>e.symbol==='OVER10USDT'&&e.admissionReason==='exceeds_fixed_max_loss'),'被拒 eligible 事件须保留在独立研究队列');

  /* 保留低风险正对照：10x 下 1.5% 止损含费风险 80U <= 100U 必须正常放行（防“全拒让测试绿”） */
  const ok10=ctx1.__p0.admitPlanToLedger(mkLevPlan('OK10USDT',98.5,{policySha256:ctx1.__p0.currentPolicySha256()}),{isAutoShadow:true});
  a.equal(ok10.ok,true,'10x 含费风险 80U <= 100U 低风险正对照必须正常放行');
  a.ok(Math.abs(ok10.record.unitRiskAtFill-80)<1e-6);

  /* ---------- 2) P2-N2：资金单位与 Cohort 隔离（-20U / +55U -> 总 +35U、美元 PF 2.75） ---------- */
  ctx1.DECIDE.plans=[];
  ctx1.DECIDE.ledger=[];
  ctx1.DECIDE.sizingMode='risk_budget';ctx1.DECIDE.accountUsd=5000;ctx1.DECIDE.riskUsd=20;ctx1.__p0.saveRiskCfg();
  const rbPlan=mkLevPlan('RB20USDT',96.5,{policySha256:ctx1.__p0.currentPolicySha256()});
  a.equal(ctx1.__p0.trackPlanInLedger(rbPlan,false),true);
  Object.assign(ctx1.DECIDE.ledger[0],{status:'sl_loss',realizedR:-1.0,auditComplete:true,closedAt:NOW});

  ctx1.DECIDE.sizingMode='fixed_margin';ctx1.DECIDE.accountUsd=500;ctx1.DECIDE.maxLossUsd=100;ctx1.DECIDE.orderLev=10;ctx1.__p0.saveRiskCfg();
  const fmPlan=mkLevPlan('FM55USDT',99.0,{policySha256:ctx1.__p0.currentPolicySha256()});
  a.equal(ctx1.__p0.trackPlanInLedger(fmPlan,false),true);
  Object.assign(ctx1.DECIDE.ledger[0],{status:'tp2_win',realizedR:1.0,auditComplete:true,closedAt:NOW});

  const sumMixed=ctx1.__p0.ledgerSummary();
  a.ok(Math.abs(sumMixed.totUsd-35)<1e-6,`总美元 PnL 须为 +35U，实际 ${sumMixed.totUsd}`);
  a.ok(Math.abs(sumMixed.usdPf-2.75)<1e-6,`统一美元 PF 须为 55/20 = 2.75，实际 ${sumMixed.usdPf}`);
  a.ok(Math.abs(sumMixed.pf-2.75)<1e-6,'统一 pf 不得再用跨分母 0.11 冒充美元 PF');
  a.ok(Math.abs(sumMixed.mixedUnitNormalizedPf-0.11)<1e-6,'跨基准归一化比 0.11 须单独命名隔离');
  a.equal(sumMixed.mixedUnits,true);
  a.equal(sumMixed.totR,null,'混合资金单位下 totR 置 null，避免把 -0.89R 当作统一 R 展示');
  a.equal(sumMixed.cohorts.length,2,'必须拆分为 2 个独立资金模式 Cohort');
  a.equal(sumMixed.currentCohortVerifiedCnt,1,'当前政策前向进度仅计当前 Cohort (1 笔)，绝不跨模式凑数');

  /* ---------- 3) P2-N1：有效重算 SHA 但 key 错位 (atr_pct <-> rsi_dir) 必须拒绝 ---------- */
  const diskModel=JSON.parse(fs.readFileSync(path.join(__dirname,'meta-label-model.json'),'utf8'));
  a.equal(MetaLabelCore.isValidModel(diskModel),true,'正常线盘模型必须接受');
  a.equal(await MetaLabelCore.verifyModelSha256(diskModel),true);

  const swappedModel=JSON.parse(JSON.stringify(diskModel));
  const k0=swappedModel.features[0].key,l0=swappedModel.features[0].label;
  swappedModel.features[0].key=swappedModel.features[4].key;
  swappedModel.features[0].label=swappedModel.features[4].label;
  swappedModel.features[4].key=k0;
  swappedModel.features[4].label=l0;
  swappedModel.modelSha256=await MetaLabelCore.computeModelSha256(swappedModel);
  a.equal(MetaLabelCore.isValidModel(swappedModel),false,'即使重算合法 SHA，交换 atr_pct/rsi_dir 必须被语义校验拒绝');
  a.equal(await MetaLabelCore.verifyModelSha256(swappedModel),false);
  a.equal(MetaLabelCore.setActiveModel(swappedModel),false,'setActiveModel 必须拒绝错位 key 模型并保留原模型');

  const dupKeyModel=JSON.parse(JSON.stringify(diskModel));
  dupKeyModel.features[4].key=dupKeyModel.features[0].key;
  a.equal(MetaLabelCore.isValidModel(dupKeyModel),false,'重复 key 必须拒绝');
  const unknownKeyModel=JSON.parse(JSON.stringify(diskModel));
  unknownKeyModel.features[4].key='unknown_feat_x';
  a.equal(MetaLabelCore.isValidModel(unknownKeyModel),false,'未知 key 必须拒绝');
  const badSchemaShaModel=JSON.parse(JSON.stringify(diskModel));
  badSchemaShaModel.featureSchemaSha='0'.repeat(64);
  a.equal(MetaLabelCore.isValidModel(badSchemaShaModel),false,'错误的 featureSchemaSha 必须拒绝');

  /* ---------- 4) P2-N3：最终市价刷新 entry 111.367337 -> 110.567337 强制同快照重推理 ---------- */
  const mkRaw=(iv,n,end=NOW)=>Array.from({length:n},(_,i)=>{
    const c=100+i*0.06+Math.sin(i*0.6)*2,t=end-(n-i)*iv;
    return [t,String(c-0.1),String(c+1),String(c-1),String(c),'100',t+iv-1,'10000',100,'60','6000'];
  });
  const raw1h=mkRaw(H,160,NOW),raw5m=mkRaw(M5,72,NOW);
  const flow5m=OrderFlowCore.analyzeWindow(OrderFlowCore.parseClosedMicroKlines(raw5m,M5,NOW),'long',{intervalMs:M5,asOf:NOW,expectedClosedEnd:NOW-1});
  const initEntry=+raw1h.at(-1)[4]; /* 111.36733738371834 */
  const newEntry=initEntry-0.8;     /* 110.56733738371834 */
  let fakeNow3=NOW;
  function MockDate3(...args){return args.length?new RealDate(...args):new RealDate(fakeNow3)}
  MockDate3.now=()=>fakeNow3;MockDate3.UTC=RealDate.UTC;MockDate3.parse=RealDate.parse;
  const ctx3=vm.createContext({
    console,Date:MockDate3,Intl,Map,Set,Promise,Math,Number,String,Array,Object,JSON,isFinite,parseFloat,
    encodeURIComponent,SmcCore,OrderFlowCore,MetaLabelCore,
    setTimeout,clearTimeout,setInterval:()=>1,clearInterval:()=>{},
    localStorage:{getItem:()=>null,setItem:()=>{}},$:()=>null,document:{hidden:false},navigator:{},
    API:'https://www.binance.com',clsP:()=>'',toast:()=>{},fC:String,fN:String,
    pool:async(xs,n,f)=>Promise.all(xs.map(f)),
    jget:async(url)=>{
      if(url.includes('/fapi/v1/klines')&&url.includes('interval=1h'))return raw1h;
      if(url.includes('/fapi/v1/premiumIndex'))return [{symbol:'TESTUSDT',markPrice:String(newEntry),time:fakeNow3}];
      if(url.includes('/fapi/v1/ticker/bookTicker'))return [{symbol:'TESTUSDT',bidPrice:String(newEntry-0.005),askPrice:String(newEntry+0.005),time:fakeNow3}];
      return [];
    }
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname,'decision.js'),'utf8'),ctx3);
  ctx3.DECIDE.style='swing';ctx3.DECIDE.sizingMode='fixed_margin';ctx3.DECIDE.accountUsd=500;ctx3.DECIDE.maxLossUsd=100;ctx3.DECIDE.orderLev=10;
  const pubPlan={
    sym:'TESTUSDT',base:'TEST',name:'TEST',isStock:false,side:'long',tag:'顺势回踩闭线确认',
    execMode:'market',tier:'A',score:85,estExpR:0.24,wf:{n:4,wr:75},
    close:initEntry,entry:initEntry,sl:initEntry-2,tp1:initEntry+3,tp2:initEntry+6,
    atr:2,costPct:0.10,spreadPct:0.02,stopPct:2/initEntry,
    microFlow:{usable:true,verified:true,_flow5m:flow5m},
    reasons:['主信号触发']
  };
  const mlOut=await ctx3.refinePlansWithMetaLabel([pubPlan]);
  const refreshedPlan=mlOut.plans[0];
  a.ok(Math.abs(refreshedPlan.metaLabel.featureValues.dist_e20_atr-1.1610343623383055)<1e-6,'刷新前 dist_e20_atr 应约 1.16103436');
  a.ok(Math.abs(refreshedPlan.metaLabel.probLr-0.6195731485667358)<1e-6,'刷新前 LR 概率应约 0.61957315');

  await ctx3.refreshFinalPlansQuotes([refreshedPlan]);
  a.equal(refreshedPlan._quoteInvalid,false);
  a.ok(Math.abs(refreshedPlan.entry-newEntry)<1e-9);
  a.ok(Math.abs(refreshedPlan.metaLabel.evaluatedEntry-newEntry)<1e-9,'刷新后 metaLabel.evaluatedEntry 必须与最终 entry 同快照');
  a.ok(Math.abs(refreshedPlan.metaLabel.featureValues.dist_e20_atr-0.7713306918323103)<1e-6,`最终 EMA 距离特征须更新为 0.77133069，实际 ${refreshedPlan.metaLabel.featureValues.dist_e20_atr}`);
  a.ok(Math.abs(refreshedPlan.metaLabel.probLr-0.6577908112462812)<1e-6,`最终 LR 概率须更新为 0.65779081，实际 ${refreshedPlan.metaLabel.probLr}`);
  a.ok(refreshedPlan.reasons.some(r=>r.includes('65.8%')),'展示理由须同步刷新为最终 LR 65.8%');

  /* 5m 时效重验反例：时钟推进 12 分钟后再刷新，不能复活旧 5m 流，必须降级 verified=false 且撤回 S 升档 */
  fakeNow3=NOW+12*60000;
  refreshedPlan.entry=newEntry-0.02;
  await ctx3.refreshFinalPlansQuotes([refreshedPlan]);
  a.equal(refreshedPlan.metaLabel.verified,false,'刷新时 5m 流已过 12 分钟必须重验失效，严禁沿用 verified=true');
  a.equal(refreshedPlan.tier,'A','5m 过期重算后须撤销本轮 S 级升档');

  /* ---------- 5) P1 结构优先反推杠杆 (SmcCore + offline-validator.py 跨语言同构 & 四指标/Bootstrap) ---------- */
  const c1Ex1=SmcCore.calcRiskAllowedLeverage({marginUsd:500,maxLossUsd:100,stopPct:0.035,costFrac:0.001,ladder:[3,5,10]});
  a.equal(c1Ex1.ok,true);a.equal(c1Ex1.chosenLev,5);a.ok(Math.abs(c1Ex1.plannedRiskUsd-90)<1e-6,'3.5% SL + 0.1% 成本 => 5x 风险 90U');
  const c1Ex2Custom=SmcCore.calcRiskAllowedLeverage({marginUsd:500,maxLossUsd:100,stopPct:0.04,costFrac:0.001,allowCustom:true});
  a.equal(c1Ex2Custom.chosenLev,4);a.ok(Math.abs(c1Ex2Custom.plannedRiskUsd-82)<1e-6,'4% SL 自定义 => 4x 风险 82U');
  const c1Ex2Ladder=SmcCore.calcRiskAllowedLeverage({marginUsd:500,maxLossUsd:100,stopPct:0.04,costFrac:0.001,ladder:[3,5,10],allowCustom:false});
  a.equal(c1Ex2Ladder.chosenLev,3);a.ok(Math.abs(c1Ex2Ladder.plannedRiskUsd-61.5)<1e-6,'4% SL 固定 3/5/10 档 => 3x 风险 61.5U');
  const c1TooWide=SmcCore.calcRiskAllowedLeverage({marginUsd:500,maxLossUsd:100,stopPct:0.25,costFrac:0.001});
  a.equal(c1TooWide.ok,false,'1x 仍超 100U 必须拒绝而非擅自上移结构 SL');

  const pyCmd=(()=>{for(const c of ['python','python3']){try{execFileSync(c,['--version'],{stdio:'ignore'});return c}catch(e){}}throw Error('no python')})();
  const pyOut=execFileSync(pyCmd,['-c',`
import importlib.util, json
spec = importlib.util.spec_from_file_location('ov', 'offline-validator.py')
ov = importlib.util.module_from_spec(spec); spec.loader.exec_module(ov)
H = 3600000
bars = []
for i in range(160):
    c = 100.0 + i * 0.12 + (1.4 if i % 4 == 0 else -0.6)
    bars.append({'t': i*H, 'endT': (i+1)*H-1, 'o': c-0.3, 'h': c+1.8, 'l': c-1.8, 'c': c, 'v': 1000.0, 'q': 100000.0})
ev = [{'sym': 'TESTUSDT', 'idx': k, 'side': 'long'} for k in range(30, 100, 5)]
cmp_res = ov.evaluate_policy_comparison({'TESTUSDT': bars}, ev, cost_bps=10.0, margin_usd=500.0, max_loss_usd=100.0)
zero_ci = ov.paired_time_block_bootstrap([0.0]*20, [i*24*H for i in range(20)], block_hours=24, n_boot=200)
const_b = ov.past_only_constant_baseline([1,0,1,1,0], [0,H,2*H,10*H,20*H], [H,2*H,3*H,15*H,25*H], [3,4])
print(json.dumps({
  'schemaSha': ov.compute_feature_schema_sha(),
  'pyEx1': ov.calc_risk_allowed_leverage(500, 100, 0.035, 0.001, (3,5,10), False),
  'arms': list(cmp_res['arms'].keys()),
  'c1MaxRisk': cmp_res['arms']['C1_struct_auto_lev']['metrics']['risk']['maxObservedPlannedRiskUsd'],
  'zeroVerdict': zero_ci['verdict'],
  'constB': [round(float(x), 4) for x in const_b]
}))
`],{cwd:__dirname,encoding:'utf8'});
  const pyRes=JSON.parse(pyOut.trim());
  a.equal(pyRes.schemaSha,MetaLabelCore.FEATURE_SCHEMA_SHA,'Python 与 JS 的 12 维 featureSchemaSha 必须逐字节恒等');
  a.equal(pyRes.pyEx1.chosenLev,5);
  a.ok(Math.abs(pyRes.pyEx1.plannedRiskUsd-90)<1e-6);
  a.deepEqual(pyRes.arms,['C0_full_struct','C1_struct_auto_lev','C2_precision_tight','C3_struct_sniper_limit']);
  a.ok(pyRes.c1MaxRisk<=100.01,'离线 C1 分支最大计划风险必须严格 <= $100');
  a.equal(pyRes.zeroVerdict,'未证实改善','CI 含 0 时必须诚实输出未证实改善');
  a.ok(Math.abs(pyRes.constB[0]-2/3)<1e-3,'past-only 常数基准仅使用 t_close<=t_open 的历史标签');
});

test('影子账本自我纠错引擎 (LedgerSelfReview)：防过拟合样本门禁、踏空/快扫止损/战法/反事实归因、UTC日块Bootstrap与CLI复盘',()=>{
  const {execFileSync}=require('node:child_process');
  const os=require('node:os');
  const SelfReview=require('./ledger-self-review.js');
  const DAY=86400000,H=3600000,T0=Date.UTC(2026,11,8,0,0,0);

  /* 1) 早期实盘分布（1 笔已结 + 2 笔 10x 限价踏空 + 3 笔在途）：必须锁定观察期禁止调参，但精准捕捉 10x 限价踏空 */
  const earlyPayload={
    policySha256:'pol_cur_01',freezeEpoch:T0,
    activeAndMain:[
      {id:'t1',sym:'XLMUSDT',base:'XLM',side:'long',execMode:'market',leverage:10,sizingMode:'fixed_margin',marginUsd:500,unitRiskAtFill:92,riskUsd:92,entry:0.12278,sl:0.12062,tp1:0.12489,status:'be_win',realizedR:0.65,replayVersion:1,auditComplete:true,openedAt:T0,closedAt:T0+3*H,policySha256:'pol_cur_01',tag:'顺势回踩闭线确认'},
      {id:'t2',sym:'PIEVERSEUSDT',base:'PIEVERSE',side:'long',execMode:'limit',leverage:10,sizingMode:'fixed_margin',marginUsd:500,entry:4.1277,sl:3.9773,tp1:4.3100,status:'cancelled',replayVersion:1,auditComplete:true,openedAt:T0+H,note:'未成交先达TP1，已自动撤单',policySha256:'pol_cur_01'},
      {id:'t3',sym:'XMRUSDT',base:'XMR',side:'long',execMode:'limit',leverage:10,sizingMode:'fixed_margin',marginUsd:500,entry:318.0,sl:305.81,tp1:336.61,status:'cancelled',replayVersion:1,auditComplete:true,openedAt:T0+H,note:'未成交先达TP1，已自动撤单',policySha256:'pol_cur_01'},
      {id:'t4',sym:'XAUUSDT',base:'XAU',side:'long',execMode:'limit',leverage:5,sizingMode:'fixed_margin',marginUsd:500,unitRiskAtFill:21,entry:3780.37,sl:3752.02,tp1:3814.83,status:'open',filledAt:T0+2*H,floatR:0.24,replayVersion:1,openedAt:T0+H,policySha256:'pol_cur_01'},
      {id:'t5',sym:'TRUMPUSDT',base:'TRUMP',side:'long',execMode:'market',leverage:5,sizingMode:'fixed_margin',marginUsd:500,unitRiskAtFill:79,entry:0.761,sl:0.73768,tp1:0.783,status:'open',filledAt:T0+2*H,floatR:-0.44,replayVersion:1,openedAt:T0+2*H,policySha256:'pol_cur_01'}
    ]
  };
  const rEarly=SelfReview.analyze(earlyPayload);
  a.equal(rEarly.readiness.stage,'collecting','仅 1 笔已结必须处于观察积累期');
  a.equal(rEarly.readiness.canMutateStrategy,false,'未满 30 笔严禁放行自动/盲目调参');
  a.equal(rEarly.executionAudit.limitCancelledCnt,2);
  a.ok(rEarly.findings.some(f=>f.id==='LIMIT_TP1_MISS_HIGH'&&f.evidence.includes('PIEVERSE(10x)')&&f.evidence.includes('XMR(10x)')),'须精准捕捉 10x 限价踏空标的');
  const htmlEarly=SelfReview.buildPanelHtml(rEarly);
  a.match(htmlEarly,/影子账本自我纠错体检/);
  a.match(htmlEarly,/dcCopySelfReview/);

  /* 2) 满 32 笔跨 4 个独立 UTC 日块：解锁 actionable 阶段，检测快扫噪声止损、弱势战法、反事实误杀与 CLI 报告 */
  const matureList=[];
  for(let i=0;i<32;i++){
    const dayOff=Math.floor(i/8)*DAY;
    const isWeakTag=i<8;
    const isSl=isWeakTag?(i<6):(i%4===0);
    matureList.push({
      id:'m_'+i,sym:isWeakTag?'MEMEUSDT':'BTCUSDT',base:isWeakTag?'MEME':'BTC',
      side:'long',execMode:'market',style:'swing',leverage:5,sizingMode:'fixed_margin',marginUsd:500,
      unitRiskAtFill:80,riskUsd:80,entry:100,sl:97,tp1:103,
      status:isSl?'sl_loss':(i%2===0?'be_win':'tp2_win'),
      realizedR:isSl?-1.0:(i%2===0?0.6:1.4),
      replayVersion:1,auditComplete:true,
      openedAt:T0+dayOff+H,filledAt:T0+dayOff+H,
      closedAt:T0+dayOff+H+(isSl?30*60000:8*H), /* 全部止损在 30min 内被快扫 */
      policySha256:'pol_mature_02',
      tag:isWeakTag?'高噪市价追多':'顺势回踩闭线确认'
    });
  }
  const cfList=Array.from({length:30},(_,i)=>({
    id:'cf_'+i,sym:'ETHUSDT',base:'ETH',tag:'顺势回踩闭线确认',style:'swing',side:'long',status:'tp2_win',realizedR:1.1,
    unitRiskAtFill:80,riskUsd:80,replayVersion:1,auditComplete:true,openedAt:T0+i*H,closedAt:T0+(i+5)*H,
    marketState:{version:'market-state-v1',recordMode:'shadow-forward',observedAt:T0+i*H-1000,ltf:{intervalMs:H,key:'high/trend'}}
  }));
  const maturePayload={policySha256:'pol_mature_02',freezeEpoch:T0,activeAndMain:matureList,counterfactual:cfList};
  const rMature=SelfReview.analyze(maturePayload);
  a.equal(rMature.readiness.stage,'actionable','满 32 笔且覆盖 4 个独立 UTC 日块应进入可执行迭代期');
  a.equal(rMature.readiness.canMutateStrategy,true);
  a.equal(rMature.readiness.uniqueUtcDaysCurrent,4);
  a.ok(rMature.findings.some(f=>f.id==='FAST_NOISE_STOP'),'短时 30min 快扫止损占比 100% 必须触发 FAST_NOISE_STOP 预警');
  a.ok(rMature.findings.some(f=>f.id==='WEAK_TAG_高噪市价追多'),'均值显著为负的弱势战法必须被精准点名');
  a.ok(rMature.findings.some(f=>f.id==='STATE_GATE_OVERBLOCKING'),'反事实被拦样本高正期望必须触发误杀提醒');
  a.ok(Number.isFinite(rMature.bootstrapCurrent.ciLow)&&Number.isFinite(rMature.bootstrapCurrent.ciHigh));

  const tmpFile=path.join(os.tmpdir(),`oi-self-review-${Date.now()}.json`);
  try{
    fs.writeFileSync(tmpFile,JSON.stringify(maturePayload),'utf8');
    const cliMd=execFileSync(process.execPath,[path.join(__dirname,'tools','review_ledger.js'),tmpFile],{encoding:'utf8'});
    a.match(cliMd,/OI Radar 影子账本自我纠错复盘包/);
    a.match(cliMd,/FAST_NOISE_STOP/);
    a.match(cliMd,/WEAK_TAG_高噪市价追多/);
  }finally{
    try{fs.unlinkSync(tmpFile)}catch(e){}
  }
});

test('防政策指纹漂移与作战室点差防污染：planCtx.costPct 绝不回写全局 feePct，浏览 scope 与非激活资金字段不切裂前向队列，复盘包输出参数与交易明细',()=>{
  const SelfReview=require('./ledger-self-review.js');
  const storage=new Map();
  const makeMockEl=(val)=>{const el={value:String(val),onchange:null,onclick:null,dataset:{}};return el;};
  const els={
    '#rkEntry':makeMockEl('100'),
    '#rkSl':makeMockEl('97.5'),
    '#rkTp':makeMockEl('106'),
    '#rkMargin':makeMockEl('500'),
    '#rkMaxLoss':makeMockEl('100'),
    '#rkUsd':makeMockEl('10'),
    '#rkFee':makeMockEl('0.08'),
    '#rkLev':makeMockEl('5')
  };
  const rkBody={
    innerHTML:'',
    querySelector:sel=>els[sel]||null,
    querySelectorAll:()=>[]
  };
  const ctx=vm.createContext({
    console,Date,Map,Set,Math,Number,String,Array,Object,JSON,isFinite,parseFloat,setTimeout:fn=>fn(),clearTimeout:()=>{},setInterval:()=>{},clearInterval:()=>{},
    encodeURIComponent,OrderFlowCore,MetaLabelCore,LedgerSelfReview:SelfReview,
    localStorage:{getItem:k=>storage.has(k)?storage.get(k):null,setItem:(k,v)=>storage.set(k,String(v))},
    $:sel=>sel==='#riskBody'?rkBody:null,$$:()=>[],document:{hidden:false},navigator:{},
    API:'https://api.test',clsP:()=>'',toast:()=>{},fC:v=>String(Math.round(v)),fN:(v,d)=>Number(v).toFixed(d||2),
    pool:async(xs,n,f)=>Promise.all(xs.map(f)),jget:async()=>[]
  });
  vm.runInContext(fs.readFileSync(__dirname+'/smc.js','utf8'),ctx);
  vm.runInContext(
    fs.readFileSync(__dirname+'/decision.js','utf8').replace(
      'root.currentPolicySnapshot=currentPolicySnapshot;',
      'root.currentPolicySnapshot=currentPolicySnapshot;root.__rev2={currentPolicySha256,decideOpenInCockpit,getSelfReviewAnalysis};root.DECIDE=DECIDE;'
    ),
    ctx
  );

  /* 1) 验证作战室点差绝不回写全局 feePct 与政策指纹 */
  ctx.DECIDE.sizingMode='fixed_margin';
  ctx.DECIDE.slPolicyMode='precision_tight';
  ctx.DECIDE.accountUsd=500;
  ctx.DECIDE.maxLossUsd=100;
  ctx.DECIDE.orderLev=5;
  ctx.DECIDE.feePct=0.08;
  const shaBefore=ctx.__rev2.currentPolicySha256();

  const planWithSpread={
    sym:'XRPUSDT',base:'XRP',name:'XRP',isStock:false,
    side:'long',execMode:'market',tier:'A',tag:'顺势回踩闭线确认',
    score:80,estExpR:0.25,close:1.0,entry:1.0,sl:0.975,tp1:1.03,tp2:1.07,
    stopPct:0.025,tp1Pct:0.03,tp2Pct:0.07,spreadPct:0.0125,costPct:0.0925,netRR1:1.1,netRR2:2.6
  };
  ctx.__rev2.decideOpenInCockpit(planWithSpread,[planWithSpread]);
  a.equal(ctx.SmcState.RISK.feePct,0.08,'打开卡片后 RISK.feePct 须保持纯基础费率 0.08%');
  a.equal(ctx.SmcState.RISK.planCtx.baseFeePct,0.08);
  a.equal(ctx.SmcState.RISK.planCtx.costPct,0.0925);
  a.match(rkBody.innerHTML,/value="0\.08"/,'#rkFee 输入框须展示纯基础费率而非叠加点差后的 costPct');
  a.match(rkBody.innerHTML,/\(\+0\.01[23]%点差\)/,'含瞬时点差的预览单须清晰标注点差而不污染输入框');

  /* 模拟在作战室里修改止损上限并保存配置（历史上这一步会把 0.0925 写进 DECIDE.feePct 与 oif_risk_cfg） */
  els['#rkMaxLoss'].value='100';
  els['#rkMaxLoss'].onchange();
  a.equal(ctx.SmcState.RISK.feePct,0.08,'修改作战室其他字段后 RISK.feePct 绝不得被 planCtx.costPct(0.0925) 污染');
  a.equal(ctx.DECIDE.feePct,0.08,'DECIDE.feePct 绝不得被单币点差污染');
  const savedCfg=JSON.parse(storage.get('oif_risk_cfg')||'{}');
  a.equal(savedCfg.feePct,0.08,'localStorage oif_risk_cfg.feePct 绝不得持久化单币点差');
  a.equal(ctx.__rev2.currentPolicySha256(),shaBefore,'未改策略参数时政策指纹必须严格不变');

  /* 2) 验证浏览 scope 与非激活资金字段不切裂政策指纹 */
  ctx.DECIDE.scope='crypto';
  a.equal(ctx.__rev2.currentPolicySha256(),shaBefore,'切换仅加密视图不应改变单笔交易政策指纹');
  ctx.DECIDE.scope='stock';
  a.equal(ctx.__rev2.currentPolicySha256(),shaBefore,'切换仅股票视图不应改变单笔交易政策指纹');
  ctx.DECIDE.scope='all';
  ctx.DECIDE.riskUsd=10;
  a.equal(ctx.__rev2.currentPolicySha256(),shaBefore,'等额模式下未使用的 riskUsd 变化不应改变政策指纹');
  ctx.DECIDE.orderLev=3;
  a.notEqual(ctx.__rev2.currentPolicySha256(),shaBefore,'修改有效杠杆 5x->3x 必须立即生成新政策指纹');
  ctx.DECIDE.orderLev=5;
  ctx.DECIDE.sizingMode='risk_budget';
  const rbSha=ctx.__rev2.currentPolicySha256();
  ctx.DECIDE.maxLossUsd=50;
  a.equal(ctx.__rev2.currentPolicySha256(),rbSha,'以损定仓模式下未使用的 maxLossUsd 变化不应改变政策指纹');

  /* 3) 验证增强版纠错复盘包：输出可读政策参数、最近已结交易明细、踏空明细，并能识别残留小数费率污染 */
  const T0=Date.UTC(2026,11,9,0,0,0),H=3600000;
  const cleanAna=SelfReview.analyze({
    policySha256:shaBefore,
    policySnapshot:{style:'swing',sizingMode:'fixed_margin',slPolicyMode:'precision_tight',accountUsd:500,maxLossUsd:100,riskUsd:null,orderLev:5,feePct:0.08},
    freezeEpoch:T0,
    activeAndMain:[
      {id:'c1',sym:'XLMUSDT',base:'XLM',side:'long',execMode:'market',leverage:5,sizingMode:'fixed_margin',marginUsd:500,unitRiskAtFill:80,riskUsd:80,entry:0.12,sl:0.117,tp1:0.124,status:'be_win',realizedR:0.65,replayVersion:1,auditComplete:true,openedAt:T0,filledAt:T0,closedAt:T0+3*H,policySha256:shaBefore,tag:'顺势回踩闭线确认'},
      {id:'m1',sym:'BNBUSDT',base:'BNB',side:'long',execMode:'limit',leverage:5,sizingMode:'fixed_margin',marginUsd:500,entry:600,sl:585,tp1:620,status:'cancelled',replayVersion:1,auditComplete:true,openedAt:T0+H,note:'未成交先达TP1，已自动撤单',policySha256:shaBefore}
    ]
  });
  a.equal(cleanAna.findings.some(f=>f.id==='FEE_PCT_SPREAD_POLLUTION'),false,'标准 0.08% 费率不得误报污染');
  const mdClean=SelfReview.buildMarkdownReport(cleanAna);
  a.match(mdClean,/当前政策参数：波段\(4h\+1h\) · 等额本金 \$500 × 5x · 止损上限 \$100 · 🎯固定杠杆·精准SL · 基础费率 0\.08%/);
  a.match(mdClean,/最近已结交易明细/);
  a.match(mdClean,/XLM 多 5x 市 \[顺势回踩闭线确认\]/);
  a.match(mdClean,/限价踏空明细/);
  a.match(mdClean,/BNB 多 5x 限/);

  const pollutedAna=SelfReview.analyze({
    policySha256:'polluted_sha',
    policySnapshot:{style:'swing',sizingMode:'fixed_margin',slPolicyMode:'precision_tight',accountUsd:500,maxLossUsd:100,riskUsd:null,orderLev:5,feePct:0.0925},
    freezeEpoch:T0,activeAndMain:[]
  });
  a.ok(pollutedAna.findings.some(f=>f.id==='FEE_PCT_SPREAD_POLLUTION'),'异常 4 位小数基础费率(0.0925%)必须触发残留点差污染提示');
});

test('验收整改 20261209：C1 作战室杠杆不回写全局、C1 同政策不按杠杆拆队列、超时撤单不计踏空、C1 报价复核按单笔杠杆、扫描中改参数自动作废重扫',async()=>{
  const SelfReview=require('./ledger-self-review.js');
  const NOW=Date.UTC(2026,11,9,8,0,0),H=3600000,DAY=86400000;
  const RealDate=Date;
  function MockDate(...args){return args.length?new RealDate(...args):new RealDate(NOW)}
  MockDate.now=()=>NOW;MockDate.UTC=RealDate.UTC;MockDate.parse=RealDate.parse;

  /* ---------- 1) 作战室：C1 单笔推荐杠杆 3x 只用于试算，改其它字段绝不回写全局 orderLev；显式改杠杆才写回 ---------- */
  const storage=new Map();
  const mkEl=v=>({value:String(v),onchange:null,onclick:null,dataset:{}});
  const els={'#rkEntry':mkEl('100'),'#rkSl':mkEl('95'),'#rkTp':mkEl('110'),'#rkMargin':mkEl('500'),'#rkMaxLoss':mkEl('100'),'#rkUsd':mkEl('10'),'#rkFee':mkEl('0.08'),'#rkLev':mkEl('3')};
  const rkBody={innerHTML:'',querySelector:sel=>els[sel]||null,querySelectorAll:()=>[]};
  const ctx=vm.createContext({
    console,Date:MockDate,Map,Set,Math,Number,String,Array,Object,JSON,isFinite,parseFloat,Promise,
    setTimeout:fn=>fn(),clearTimeout:()=>{},setInterval:()=>1,clearInterval:()=>{},
    encodeURIComponent,OrderFlowCore,MetaLabelCore,LedgerSelfReview:SelfReview,
    localStorage:{getItem:k=>storage.has(k)?storage.get(k):null,setItem:(k,v)=>storage.set(k,String(v))},
    $:sel=>sel==='#riskBody'?rkBody:null,$$:()=>[],document:{hidden:false},navigator:{},
    API:'https://api.test',clsP:()=>'',toast:()=>{},fC:v=>String(Math.round(v)),fN:(v,d)=>Number(v).toFixed(d||2),
    pool:async(xs,n,f)=>Promise.all(xs.map(f)),jget:async()=>[]
  });
  vm.runInContext(fs.readFileSync(__dirname+'/smc.js','utf8'),ctx);
  vm.runInContext(
    fs.readFileSync(__dirname+'/decision.js','utf8').replace(
      'root.currentPolicySnapshot=currentPolicySnapshot;',
      'root.currentPolicySnapshot=currentPolicySnapshot;root.__r9={currentPolicySha256,decideOpenInCockpit,ledgerSummary};root.DECIDE=DECIDE;'
    ),
    ctx
  );
  Object.assign(ctx.DECIDE,{sizingMode:'fixed_margin',slPolicyMode:'structural_auto_lev',accountUsd:500,maxLossUsd:100,orderLev:5,maxLevCrypto:5,maxLevStock:5,feePct:0.08,style:'swing'});
  const shaC1=ctx.__r9.currentPolicySha256();
  const c1Plan={
    sym:'WIDEUSDT',base:'WIDE',name:'WIDE',isStock:false,side:'long',execMode:'market',tier:'A',tag:'顺势回踩闭线确认',
    score:80,estExpR:0.2,close:100,entry:100,sl:95,tp1:110,tp2:120,stopPct:0.05,tp1Pct:0.10,tp2Pct:0.20,
    spreadPct:0.02,costPct:0.10,netRR1:1.9,netRR2:3.9,slPolicyMode:'structural_auto_lev',recommendedLev:3,allowedLev:3.92
  };
  ctx.__r9.decideOpenInCockpit(c1Plan,[c1Plan]);
  a.equal(ctx.SmcState.RISK.leverage,3,'作战室须按 C1 单笔推荐杠杆 3x 试算');
  els['#rkMaxLoss'].onchange();
  a.equal(ctx.DECIDE.orderLev,5,'修改止损上限时绝不得把 C1 单笔杠杆 3x 回写成全局杠杆上限');
  a.equal(JSON.parse(storage.get('oif_risk_cfg')).orderLev,5,'oif_risk_cfg 须保持全局杠杆上限 5x');
  a.equal(ctx.__r9.currentPolicySha256(),shaC1,'未改真实政策时指纹必须不变');
  a.equal(ctx.SmcState.RISK.leverage,3,'作战室试算仍保持单笔 3x');
  els['#rkLev'].value='10';
  els['#rkLev'].onchange();
  a.equal(ctx.DECIDE.orderLev,10,'用户在作战室显式改杠杆时才同步全局杠杆上限');
  const persisted=JSON.parse(storage.get('oif_risk_cfg'));
  a.equal(persisted.policySha256,ctx.__r9.currentPolicySha256(),'作战室改动政策后 oif_risk_cfg 须同步持久化新政策指纹');
  ctx.DECIDE.orderLev=5;ctx.DECIDE.maxLevCrypto=5;ctx.DECIDE.maxLevStock=5;

  /* ---------- 2) C1 同一政策下 3x/5x 已结单合并为一个队列，主界面 x/30 不少算 ---------- */
  const curSha=ctx.__r9.currentPolicySha256();
  const mkClosed=(id,lev,r)=>({id,sym:id+'USDT',base:id,side:'long',execMode:'market',leverage:lev,sizingMode:'fixed_margin',marginUsd:500,
    unitRiskAtFill:80,riskUsd:80,entry:100,sl:95,tp1:110,tp2:120,status:r>0?'be_win':'sl_loss',realizedR:r,
    replayVersion:1,auditComplete:true,openedAt:NOW,filledAt:NOW,closedAt:NOW+4*H,policySha256:curSha,freezeEpoch:ctx.DECIDE.freezeEpoch,tag:'顺势回踩闭线确认'});
  ctx.DECIDE.ledger=[mkClosed('AA',3,0.6),mkClosed('BB',5,-1),mkClosed('CC',3,0.7)];
  const sum=ctx.__r9.ledgerSummary();
  a.equal(sum.currentCohortVerifiedCnt,3,'C1 同政策 3x/5x 混合杠杆单必须全部计入当前政策进度');
  a.equal(sum.cohorts.length,1,'同一政策指纹只应形成一个队列');
  a.match(sum.cohorts[0].label,/3\/5x/,'队列标签须展示混合杠杆 3/5x');
  const anaC1=SelfReview.analyze({policySha256:curSha,activeAndMain:ctx.DECIDE.ledger});
  a.equal(anaC1.breakdowns.byCohort.length,1,'复盘包同样不得按单笔杠杆拆分同一政策');
  a.equal(anaC1.findings.some(f=>f.id==='MIXED_COHORT_NOTICE'),false,'同政策混合杠杆不得误报多队列');

  /* ---------- 3) 超时撤单不计入 TP1 踏空；2 个 UTC 日块不输出置信区间 ---------- */
  const lim=(id,note)=>({id,sym:id+'USDT',base:id,side:'long',execMode:'limit',leverage:5,sizingMode:'fixed_margin',marginUsd:500,entry:100,sl:95,tp1:110,status:'cancelled',replayVersion:1,auditComplete:true,openedAt:NOW-10*H,note});
  const anaCancel=SelfReview.analyze({policySha256:'x',activeAndMain:[
    lim('T1','未成交先达TP1，已自动撤单'),
    lim('T2','挂单超时8小时未成交，已自动撤单（边界蜡烛不推断tick）'),
    lim('T3','挂单超时8小时未成交，已自动撤单（边界蜡烛不推断tick）'),
    {...mkClosed('DD',5,0.6),execMode:'limit'}
  ]});
  a.equal(anaCancel.executionAudit.tp1MissedCnt,1,'仅「未成交先达TP1」计为踏空');
  a.equal(anaCancel.executionAudit.timeoutCancelledCnt,2,'挂单超时撤单单独统计');
  a.equal(anaCancel.executionAudit.tp1MissRatePct,25,'踏空率 = 1/4 = 25%（不得把超时撤单计入）');
  a.match(SelfReview.buildMarkdownReport(anaCancel),/超时撤单 2笔/);
  const boot2=SelfReview.utcDayBlockBootstrap([{realizedR:1,closedAt:NOW},{realizedR:-1,closedAt:NOW+DAY}],t=>t.realizedR);
  a.equal(boot2.ciLow,null,'仅 2 个 UTC 日块时不得输出无意义的置信区间');
  a.equal(boot2.nBlocks,2);

  /* ---------- 4) C1 报价复核：按刷新后止损重推单笔杠杆，不再用全局 5x 名义仓位误杀；精准模式仍严格拦截 ---------- */
  const mkRefreshCtx=()=>{
    const c=vm.createContext({
      console,Date:MockDate,Intl,Map,Set,Promise,Math,Number,String,Array,Object,JSON,isFinite,parseFloat,
      encodeURIComponent,SmcCore,OrderFlowCore,
      setTimeout,clearTimeout,setInterval:()=>1,clearInterval:()=>{},
      localStorage:{getItem:()=>null,setItem:()=>{}},$:()=>null,document:{hidden:false},navigator:{},
      API:'https://api.test',clsP:()=>'',toast:()=>{},fC:String,fN:String,
      pool:async(xs,n,f)=>Promise.all(xs.map(f)),
      jget:async(url)=>{
        if(url.includes('/fapi/v1/premiumIndex'))return [{symbol:'WIDEUSDT',markPrice:'100',time:NOW-100}];
        if(url.includes('/fapi/v1/ticker/bookTicker'))return [{symbol:'WIDEUSDT',bidPrice:'99.99',askPrice:'100.01',time:NOW-100}];
        return [];
      }
    });
    vm.runInContext(fs.readFileSync(__dirname+'/decision.js','utf8'),c);
    Object.assign(c.DECIDE,{style:'swing',sizingMode:'fixed_margin',accountUsd:500,maxLossUsd:100,orderLev:5,maxLevCrypto:5,maxLevStock:5,feePct:0.08});
    return c;
  };
  const mkWide=mode=>({...c1Plan,slPolicyMode:mode,recommendedLev:mode==='structural_auto_lev'?3:null,atr:2,
    priceSource:'markPrice',quoteSourceAt:NOW-25000,quoteReceivedAt:NOW-25000,quoteAt:NOW-25000,planCreatedAt:NOW-25000});
  const rc1=mkRefreshCtx();rc1.DECIDE.slPolicyMode='structural_auto_lev';
  const pC1=mkWide('structural_auto_lev');
  await rc1.refreshFinalPlansQuotes([pC1]);
  a.equal(pC1._quoteInvalid,false,'C1 宽结构止损(5%)市价单按 3x 核算风险 $76.5 ≤ $100，刷新后必须保留');
  a.equal(pC1.recommendedLev,3,'刷新后须按新止损重推 C1 推荐杠杆');
  const c1Risk=500*pC1.recommendedLev*(pC1.stopPct+pC1.costPct/100);
  a.ok(c1Risk<=100.01,`C1 刷新后单笔计划风险须 ≤ $100，实际 $${c1Risk}`);
  const rcP=mkRefreshCtx();rcP.DECIDE.slPolicyMode='precision_tight';
  const pP=mkWide('precision_tight');
  await rcP.refreshFinalPlansQuotes([pP]);
  a.equal(pP._quoteInvalid,true,'精准模式下 5x×5% 止损超出 $100 预算，必须继续拦截');

  /* ---------- 5) 扫描期间政策被改：本轮计划标记陈旧并禁止自动入账，结束后自动重扫 ---------- */
  const src=fs.readFileSync(__dirname+'/decision.js','utf8');
  a.match(src,/const policyDrifted=!!\(scanStartSha&&scanEndSha!==scanStartSha\)/);
  a.match(src,/if\(effAutoMode!=='off'&&!policyDrifted\)/);
  a.match(src,/host\.querySelectorAll\('\[data-dc-sm\]'\)\.forEach\(b=>b\.onclick=\(\)=>\{\n\s*if\(busyGuard\(\)\)return;/);
});

test('复盘引擎统计学防误报与逆向选择诊断：3日块/14笔严禁误判统计显著，自动识别市价vs限价逆向选择并输出执行/方向分层',()=>{
  const SelfReview=require('./ledger-self-review.js');
  const DAY=86400000,H=3600000,T0=Date.UTC(2026,11,9,0,0,0);

  /* 1) 3 个全部略正的 UTC 日块、共 14 笔样本：Bootstrap 下界虽 >0，但日块<5且样本<20，严禁误报「统计显著正期望」 */
  const recs14=[];
  for(let d=0;d<3;d++){
    for(let i=0;i<(d===2?4:5);i++){
      recs14.push({realizedR:d===0?0.07:(d===1?0.15:0.81),closedAt:T0+d*DAY+i*H});
    }
  }
  const boot3=SelfReview.utcDayBlockBootstrap(recs14,t=>t.realizedR);
  a.equal(boot3.nBlocks,3);
  a.equal(boot3.nSamples,14);
  a.ok(boot3.ciLow>0,'3 日块全正时下界必然 >0');
  a.notEqual(boot3.verdict,'统计显著正期望','3 日块 14 笔严禁误判为统计显著正期望');
  a.match(boot3.verdict,/暂不判显著/);

  /* 5 个 UTC 日块、共 25 笔稳定正期望：应正常判为「统计显著正期望」 */
  const recs25=[];
  for(let d=0;d<5;d++){
    for(let i=0;i<5;i++)recs25.push({realizedR:0.5+0.1*d,closedAt:T0+d*DAY+i*H});
  }
  const boot5=SelfReview.utcDayBlockBootstrap(recs25,t=>t.realizedR);
  a.equal(boot5.verdict,'统计显著正期望','5 日块 25 笔且下界 >0 应判为统计显著正期望');

  /* 2) 市价(6笔 83.3% +0.49R) vs 限价(8笔 50% -0.095R) + 踏空：触发 LIMIT_ADVERSE_SELECTION 并在报告展示执行与方向分层 */
  const mk=(id,execMode,side,r,u=80)=>({
    id,sym:id+'USDT',base:id,side,execMode,leverage:5,sizingMode:'fixed_margin',marginUsd:500,
    unitRiskAtFill:u,riskUsd:u,entry:100,sl:98,tp1:103,status:r>0?'be_win':'sl_loss',realizedR:r,
    replayVersion:1,auditComplete:true,openedAt:T0,filledAt:T0,closedAt:T0+4*H,policySha256:'pol_test',tag:'测试战法'
  });
  const trades=[
    mk('M1','market','long',0.81),mk('M2','market','long',1.35),mk('M3','market','long',0.60),
    mk('M4','market','short',0.53),mk('M5','market','long',0.65),mk('M6','market','long',-1.00),
    mk('L1','limit','short',0.77),mk('L2','limit','short',0.77),mk('L3','limit','short',1.11,5),mk('L4','limit','short',0.59,5),
    mk('L5','limit','short',-1.00),mk('L6','limit','short',-1.00),mk('L7','limit','long',-1.00),mk('L8','limit','long',-1.00,5),
    {id:'C1',sym:'BNBUSDT',base:'BNB',side:'long',execMode:'limit',leverage:5,entry:450,sl:444,tp1:461,status:'cancelled',replayVersion:1,auditComplete:true,openedAt:T0,note:'未成交先达TP1，已自动撤单'}
  ];
  const ana=SelfReview.analyze({policySha256:'pol_test',activeAndMain:trades});
  a.ok(ana.findings.some(f=>f.id==='LIMIT_ADVERSE_SELECTION'),'市价与限价收益剪刀差 >=0.35R 须触发逆向选择告警');
  const md=SelfReview.buildMarkdownReport(ana);
  a.match(md,/执行「市价执行」：n=6/);
  a.match(md,/执行「限价挂单」：n=8/);
  a.match(md,/方向「做多 long」/);
  a.match(md,/方向「做空 short」/);
});

test('90天跨周期止血优化回归：默认同因子限1单、政策v3、对称4H禁逆势护盾、下线波段主升低吸并保留高空、WEAK_ASSET按资产精准文案',()=>{
  const SelfReview=require('./ledger-self-review.js');
  const H=3600000,NOW=Date.UTC(2026,11,11,10,0,0);
  const RealDate=Date;
  function MockDate(...args){return args.length?new RealDate(...args):new RealDate(NOW)}
  MockDate.now=()=>NOW;MockDate.UTC=RealDate.UTC;MockDate.parse=RealDate.parse;
  const ctx=vm.createContext({
    console,Date:MockDate,Intl,Map,Set,Promise,Math,Number,String,Array,Object,JSON,isFinite,parseFloat,
    encodeURIComponent,LedgerSelfReview:SelfReview,
    setTimeout,clearTimeout,setInterval:()=>1,clearInterval:()=>{},
    localStorage:{getItem:()=>null,setItem:()=>{}},$:()=>null,$$:()=>[],document:{hidden:false},navigator:{},
    API:'https://api.test',clsP:()=>'',toast:()=>{},fC:String,fN:String,
    pool:async(xs,n,f)=>Promise.all(xs.map(f)),jget:async()=>[]
  });
  vm.runInContext(fs.readFileSync(__dirname+'/smc.js','utf8'),ctx);
  vm.runInContext(
    fs.readFileSync(__dirname+'/decision.js','utf8').replace(
      'root.currentPolicySnapshot=currentPolicySnapshot;',
      'root.currentPolicySnapshot=currentPolicySnapshot;root.__v3={detectDirectionalSetup};root.DECIDE=DECIDE;'
    ),
    ctx
  );

  /* 1) 默认 autoTrackMode 为 bucket_cap 且政策版本升级为 v3 */
  a.equal(ctx.DECIDE.autoTrackMode,'bucket_cap');
  a.equal(ctx.currentPolicySnapshot().policySchemaVersion,3);

  /* 2) 对称 4H 反逆势护盾：BTC 4H 空头 (htfBear=true, h4NotBear=false) 下即使 1h recoveryBull=true 也禁止逆势做多；反之 BTC 4H 多头下禁止逆势做空 */
  ctx.DECIDE.style='swing';ctx.DECIDE.orderLev=5;ctx.DECIDE.maxLevCrypto=5;ctx.DECIDE.maxLevStock=5;
  const closed4hBull=Array.from({length:60},(_,i)=>{const c=100+i*0.6;return {t:i*4*H,endT:(i+1)*4*H-1,o:c-0.3,h:c+0.7,l:c-0.6,c,v:10000,q:1000000,tbq:650000,delta:300000};});
  const closed4hBear=Array.from({length:60},(_,i)=>{const c=200-i*0.6;return {t:i*4*H,endT:(i+1)*4*H-1,o:c+0.3,h:c+0.6,l:c-0.7,c,v:10000,q:1000000,tbq:350000,delta:-300000};});
  const closed1hUp=Array.from({length:120},(_,i)=>{
    const base=100+i*0.50;
    if(i===118)return {t:i*H,endT:(i+1)*H-1,o:159.4,h:160.2,l:155.5,c:158.8,v:8000,q:1100000,tbq:620000,delta:120000};
    if(i===119)return {t:i*H,endT:(i+1)*H-1,o:158.9,h:161.2,l:158.6,c:160.9,v:9500,q:1400000,tbq:950000,delta:500000};
    return {t:i*H,endT:(i+1)*H-1,o:base-0.3,h:base+1.3,l:base-1.3,c:base,v:6000,q:900000,tbq:550000,delta:200000};
  });
  const closed1hDn=Array.from({length:120},(_,i)=>{
    const base=200-i*0.50;
    if(i===118)return {t:i*H,endT:(i+1)*H-1,o:140.6,h:144.5,l:139.8,c:141.2,v:8000,q:1100000,tbq:480000,delta:-120000};
    if(i===119)return {t:i*H,endT:(i+1)*H-1,o:141.1,h:141.4,l:138.8,c:139.1,v:9500,q:1400000,tbq:450000,delta:-500000};
    return {t:i*H,endT:(i+1)*H-1,o:base+0.3,h:base+1.3,l:base-1.3,c:base,v:6000,q:900000,tbq:350000,delta:-200000};
  });
  const wfOk={n:6,wr:68,tp1Rate:74,avgR:0.26,shrunkR:0.20,limPass:true,limAvgR:0.18,limFillRate:0.85,pass:true};
  const mkMeta=(sym,px,ex)=>({sym,base:sym.replace('USDT',''),name:sym,isStock:false,sectorKey:'crypto',sectorName:'加密永续',underlyingGroup:sym,px,quoteSourceAt:NOW,quoteReceivedAt:NOW,quoteAt:NOW,priceSource:'markPrice',chg24:ex,excess24:ex,vol24:5e8,spreadPct:0.02,fr:0.0001});

  /* BTC 4H 空头下即使 recoveryBull=true (bull:true, strictBull:false, htfBear:true, h4NotBear:false) 必须阻断逆势多单 */
  ctx.DECIDE.benchData={crypto:{usable:true,bull:true,bear:false,strictBull:false,recoveryBull:true,htfBull:false,htfBear:true,h4NotBear:false,h4NotBull:true,shockDump:false,shockPump:false,topExhaust:false}};
  const blockedLong=ctx.__v3.detectDirectionalSetup('long',mkMeta('FAKEBULLUSDT',closed1hUp.at(-1).c,2.0),closed1hUp,closed4hBull,null,{t:120*H,c:closed1hUp.at(-1).c},ctx.SmcCore.analyze(closed4hBull,{sLen:8}),ctx.SmcCore.analyze(closed1hUp,{sLen:10}),wfOk,0.001);
  a.equal(blockedLong,null,'BTC 4H 处于空头排列时，即使 1h recoveryBull=true 也必须阻断普通逆势多单');

  /* 对称：BTC 4H 多头下即使 recoveryBear=true (bear:true, htfBull:true, h4NotBull:false) 必须阻断逆势空单 */
  ctx.DECIDE.benchData={crypto:{usable:true,bull:false,bear:true,strictBear:false,recoveryBear:true,htfBull:true,htfBear:false,h4NotBear:true,h4NotBull:false,shockDump:false,shockPump:false,topExhaust:false}};
  const blockedShort=ctx.__v3.detectDirectionalSetup('short',mkMeta('FAKEBEARUSDT',closed1hDn.at(-1).c,-2.0),closed1hDn,closed4hBear,null,{t:120*H,c:closed1hDn.at(-1).c},ctx.SmcCore.analyze(closed4hBear,{sLen:8}),ctx.SmcCore.analyze(closed1hDn,{sLen:10}),wfOk,0.001);
  a.equal(blockedShort,null,'BTC 4H 处于多头排列时，即使 1h recoveryBear=true 也必须阻断普通逆势空单');

  /* 本币 4H 空头下即使 BTC 多头也严禁在波段模式放行做多 */
  ctx.DECIDE.benchData={crypto:{usable:true,bull:true,bear:false,strictBull:true,htfBull:true,htfBear:false,h4NotBear:true,h4NotBull:false,shockDump:false,shockPump:false,topExhaust:false}};
  const blockedCoin4h=ctx.__v3.detectDirectionalSetup('long',mkMeta('COUNTER4HUSDT',closed1hUp.at(-1).c,2.0),closed1hUp,closed4hBear,null,{t:120*H,c:closed1hUp.at(-1).c},ctx.SmcCore.analyze(closed4hBear,{sLen:8}),ctx.SmcCore.analyze(closed1hUp,{sLen:10}),wfOk,0.001);
  a.equal(blockedCoin4h,null,'本币 4H 处于空头排列时波段模式禁止放行逆 4H 多单');

  /* 3) WEAK_ASSET 按资产类别输出针对性建议（不再对核心主流/美股误报山寨文案） */
  const mkLoss=(id,sym,isStock)=>({id,sym,base:sym.replace('USDT',''),isStock,side:'long',execMode:'market',leverage:5,sizingMode:'fixed_margin',marginUsd:500,unitRiskAtFill:80,riskUsd:80,entry:100,sl:98,tp1:103,status:'sl_loss',realizedR:-1,replayVersion:1,auditComplete:true,openedAt:NOW-5*H,filledAt:NOW-5*H,closedAt:NOW-H,policySha256:'p1',tag:'测试'});
  const anaAsset=SelfReview.analyze({
    policySha256:'p1',
    activeAndMain:[
      ...Array.from({length:5},(_,i)=>mkLoss('c'+i,'BTCUSDT',false)),
      ...Array.from({length:5},(_,i)=>mkLoss('s'+i,'NVDAUSDT',true))
    ]
  });
  const fCore=anaAsset.findings.find(f=>f.id==='WEAK_ASSET_加密核心主流');
  const fStock=anaAsset.findings.find(f=>f.id==='WEAK_ASSET_美股与大宗');
  a.ok(fCore&&fCore.suggestion.includes('同因子限1单')&&!fCore.suggestion.includes('山寨/Meme'),'加密核心主流弱势预警不得输出山寨文案');
  a.ok(fStock&&fStock.suggestion.includes('美股/大宗')&&!fStock.suggestion.includes('山寨/Meme'),'美股与大宗弱势预警须输出针对性美股/大宗建议');
});

test('健康检查闭环回归：共振池严格拒收缺失/非有限字段并单列条件未核验、CG 复用与拉取强制执行 2h 源时间门禁且展示源时间',async()=>{
  const html=fs.readFileSync(path.join(__dirname,'index.html'),'utf8');
  const startIdx=html.indexOf('const RES_PRESETS={');
  const endIdx=html.indexOf('/* ---------- 自选雷达声音与桌面通知 ---------- */');
  a.ok(startIdx>0&&endIdx>startIdx,'须能从 index.html 提取共振池源码');
  const resSrc=html.slice(startIdx,endIdx);

  const H=3600000,NOW=Date.UTC(2026,11,11,12,0,0);
  const RealDate=Date;
  function MockDate(...args){return args.length?new RealDate(...args):new RealDate(NOW)}
  MockDate.now=()=>NOW;MockDate.UTC=RealDate.UTC;MockDate.parse=RealDate.parse;

  let cgFetchCnt=0;
  let mockCgResp=null;
  const hostEl={innerHTML:'',querySelector:()=>null,querySelectorAll:()=>[]};
  const ctx=vm.createContext({
    console,Date:MockDate,Map,Set,Array,Object,Number,Math,String,JSON,Promise,isFinite,parseFloat,
    API:'https://api.test',
    S:{tick:{BTCUSDT:{chg:1.0}},ov:{list:[]},res:{preset:'flush',loading:false,rows:[],ready:false,ts:0,cgFresh:false,cgSourceAt:null,capFresh:false,capSourceAt:null,premSourceAt:null}},
    CG:{rows:[{s:'STALE',bs:'STALE',ll:900000,ls:100000,oc:-5.0,omp:20}],snapT:NOW-3*H},
    CAP:{snapT:NOW-10*60000},
    capFresh:()=>true,
    capEnsureQuiet:async()=>[{sym:'TESTUSDT',base:'TEST',px:10,chg:8.0,vol:5e7,oiv:1e7,mcap:5e7,ratio:0.20}],
    isTradFiSymbol:()=>false,
    $:sel=>sel==='#opResHost'?hostEl:null,
    fPrice:v=>String(v),fC:v=>String(Math.round(v)),clsP:()=>'',
    setJumpContext:()=>{},jumpSym:()=>{},
    jget:async(url)=>{
      if(url==='cg-snapshot.json'){cgFetchCnt++;return mockCgResp;}
      if(url.includes('/fapi/v1/premiumIndex')){
        return [{symbol:'TESTUSDT',lastFundingRate:'0.0003',markPrice:'10.01',indexPrice:'10.00',time:NOW-5000}];
      }
      return [];
    }
  });
  vm.runInContext(resSrc,ctx);

  /* 1) 健康报告原样反例 + 非有限数反例：缺失 oiChg24 / basis / NaN / Infinity 严禁入池，须归入「条件未核验」 */
  const flushMiss=[{sym:'TESTUSDT',base:'TEST',longLiqPct:80,liqTot:500000,oiChg24:null}];
  a.equal(ctx.resFilterBy('flush',flushMiss,0).length,0,'多头洗盘池缺失 oiChg24 (null) 严禁入池');
  a.equal(ctx.resUnverifiedBy('flush',flushMiss,0).length,1,'多头洗盘池缺失 oiChg24 须计入条件未核验');
  a.equal(ctx.resFilterBy('flush',[{sym:'T2USDT',longLiqPct:80,liqTot:500000,oiChg24:NaN}],0).length,0,'NaN 严禁入池');
  a.equal(ctx.resFilterBy('flush',[{sym:'T3USDT',longLiqPct:80,liqTot:500000,oiChg24:-Infinity}],0).length,0,'-Infinity 严禁入池');
  a.equal(ctx.resFilterBy('flush',[{sym:'T4USDT',longLiqPct:80,liqTot:500000,oiChg24:-3.2}],0).length,1,'有效负 oiChg24 正常入池');

  const crowdMiss=[{sym:'TESTUSDT',base:'TEST',fr:0.0003,basis:null,chg:7}];
  a.equal(ctx.resFilterBy('crowded',crowdMiss,0).length,0,'多头过热池缺失 basis (null) 严禁入池');
  a.equal(ctx.resUnverifiedBy('crowded',crowdMiss,0).length,1,'多头过热池缺失 basis 须计入条件未核验');
  a.equal(ctx.resFilterBy('crowded',[{sym:'T2USDT',fr:0.0003,basis:NaN,chg:7}],0).length,0,'basis=NaN 严禁入池');
  a.equal(ctx.resFilterBy('crowded',[{sym:'T3USDT',fr:0.0003,basis:Infinity,chg:7}],0).length,0,'basis=Infinity 严禁入池');
  a.equal(ctx.resFilterBy('crowded',[{sym:'T4USDT',fr:0.0003,basis:0.08,chg:7}],0).length,1,'有效正基差正常入池');

  /* 2) 动态陈旧 CG 源时间门禁：内存 CG.snapT 已超 2h 时禁止复用并触发重拉；若拉回快照同样超 2h，则停用 CG 字段并展示过期警告与源时间 */
  mockCgResp={generatedAt:NOW-3*H,coins:[{s:'TEST',bs:'TEST',ll:900000,ls:100000,oc:-5.0,omp:25}]};
  await ctx.resScreenerLoad(false);
  a.equal(cgFetchCnt,1,'内存中超 2h 的旧 CG.rows 不得直接复用，必须重拉 cg-snapshot.json');
  a.equal(ctx.S.res.cgFresh,false,'超 2h 的 cg-snapshot.json 必须判为过期');
  a.equal(ctx.S.res.cgSourceAt,NOW-3*H,'必须单独记录 CG 源时间而非本地接收时间');
  a.equal(ctx.resFilterBy('flush',ctx.S.res.rows,1.0).length,0,'CG 过期停用后严禁将旧 CG 爆仓/OI 数据纳入洗盘池');
  a.match(hostEl.innerHTML,/Coinglass 爆仓\/OI 快照已过期.*超过 2h 门禁/,'渲染区必须显式提示 CG 快照过期停用');
  a.match(hostEl.innerHTML,/源时间声明/,'渲染区须明确展示各数据源源时间');

  /* 3) force=true 强制刷新拿到新鲜 CG (10 分钟前) 时，不复用旧缓存并正确放行合格洗盘标的 */
  mockCgResp={generatedAt:NOW-10*60000,coins:[{s:'TEST',bs:'TEST',ll:900000,ls:100000,oc:-5.0,omp:25}]};
  await ctx.resScreenerLoad(true);
  a.equal(cgFetchCnt,2,'force=true 必须跳过内存缓存重新拉取 cg-snapshot.json');
  a.equal(ctx.S.res.cgFresh,true,'10 分钟前的新鲜 CG 快照应通过 2h 源时间门禁');
  a.equal(ctx.resFilterBy('flush',ctx.S.res.rows,1.0).length,1,'新鲜 CG 且字段齐全的洗盘标的应正常入池');
});

function makeIntradayDecisionHost(){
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
    jget:async()=>{throw Error('offline')}
  });
  const src=fs.readFileSync(path.join(__dirname,'decision.js'),'utf8');
  vm.runInContext(src.replace('  root.DECIDE=DECIDE;',`  root.__t={precisionStopProfile,walkForwardAuditSymbol,detectDirectionalSetup,diversifyAndSlotPlans,loadBenchmarks,calcEmaSeries,calcAtrSeries,calcAdxSeries};\n  root.DECIDE=DECIDE;`),c);
  return {c,s:c.DECIDE,t:c.__t};
}

function buildTrendBars({len=240,stepMs=900000,startPx=100,drift=0.14,waveAmp=0.65,waveFreq=1.15,wickHi=0.35,wickLo=0.35,bodyAmp=0.12,vol=100,qBase=1000000,deltaRatio=0.25,t0=1700000000000}){
  const bars=[];
  for(let i=0;i<len;i++){
    const prevM=startPx+(i-1)*drift+waveAmp*Math.sin((i-1)*waveFreq);
    const mid=startPx+i*drift+waveAmp*Math.sin(i*waveFreq);
    const up=i===0||mid>=prevM;
    const o=up?(mid-bodyAmp*0.5):(mid+bodyAmp*0.5);
    const c=up?(mid+bodyAmp*0.5):(mid-bodyAmp*0.5);
    const h=Math.max(o,c)+wickHi;
    const l=Math.min(o,c)-wickLo;
    const q=qBase*(1+(i%4)*0.05);
    bars.push({t:t0+i*stepMs,endT:t0+(i+1)*stepMs-1,o,h,l,c,v:vol*(q/qBase),q,tbq:q*(0.5+deltaRatio*0.5),delta:q*deltaRatio});
  }
  return bars;
}

test('日内 1h+15m 精准止损与波动包容：10x 中等 15m 波动顺利出单，2.85% 高噪与 $100 硬顶仍被严格拦截',()=>{
  const h=makeIntradayDecisionHost();
  h.s.style='intraday';
  h.s.sizingMode='fixed_margin_risk';
  h.s.slPolicyMode='tight_atr_sniper';
  h.s.accountUsd=500;
  h.s.maxLossUsd=100;
  h.s.orderLev=10;

  /* 1. precisionStopProfile 仅对日内收窄 1.05ATR / 0.72ATR 呼吸底线，波段保持原参数不变 */
  const idProf=h.t.precisionStopProfile(false,false,0.001);
  const swProf=h.t.precisionStopProfile(true,false,0.001);
  a.equal(idProf.ultraTight,true);
  a.equal(idProf.slAtr,1.05);
  a.equal(idProf.minBreathAtr,0.72);
  a.equal(swProf.slAtr,1.15);
  a.equal(swProf.minBreathAtr,1.00);

  const M15=900000,H=3600000;
  const htf=buildTrendBars({len:90,stepMs:H,startPx:92,drift:0.35,waveAmp:1.0,waveFreq:1.0,wickHi:0.4,wickLo:0.4,bodyAmp:0.25});
  const h4=buildTrendBars({len:60,stepMs:4*H,startPx:75,drift:0.75,waveAmp:2.0,waveFreq:1.0,wickHi:0.8,wickLo:0.8,bodyAmp:0.5});
  h.s.benchData.crypto={usable:true,bull:true,bear:false,strictBull:true,htfBull:true,h4NotBear:true,topExhaust:false,shockDump:false,shockPump:false};

  /* 2. 日内 15m ATR ≈ 1.65%（10x 硬限 1.89%）：过去 1.25ATR + 0.95 呼吸底线易被挤压误杀，现由 1.05ATR + 0.72 呼吸底线安全放行 */
  const ltfMod=buildTrendBars({len:220,stepMs:M15,startPx:80,drift:0.14,waveAmp:0.65,waveFreq:1.15,wickHi:0.72,wickLo:0.90,bodyAmp:0.20,qBase:2000000,deltaRatio:0.18});
  const e20Mod=h.t.calcEmaSeries(ltfMod.map(b=>b.c),20);
  const atrMod=h.t.calcAtrSeries(ltfMod,14)[219];
  const targetC19=e20Mod[218]+atrMod*0.45;
  ltfMod[218]={...ltfMod[218],o:targetC19+0.15,h:targetC19+0.40,l:e20Mod[218]*0.999,c:targetC19-0.10,delta:-100000,tbq:ltfMod[218].q*0.45};
  const mQ=ltfMod[219].q*1.45;
  ltfMod[219]={...ltfMod[219],o:targetC19-0.15,h:targetC19+0.65,l:targetC19-0.30,c:targetC19+0.55,q:mQ,tbq:mQ*0.65,delta:mQ*0.30};

  const nowMs=Date.now();
  const pxMod=ltfMod[219].c;
  const wfOk={n:6,wr:66.7,tp1Rate:75,avgR:0.22,shrunkR:0.16,limN:4,limWr:75,limAvgR:0.18,limFillRate:0.85,limPass:true,pass:true};
  const metaMod={sym:'MODUSDT',base:'MOD',name:'MOD',isStock:false,sectorKey:'crypto',sectorName:'加密永续',underlyingGroup:'MODUSDT',px:pxMod,quoteSourceAt:nowMs,quoteReceivedAt:nowMs,quoteAt:nowMs,priceSource:'markPrice',chg24:8.5,excess24:4.2,vol24:1e8,spreadPct:0.02,fr:0.00005};
  const planMod=h.t.detectDirectionalSetup('long',metaMod,ltfMod,htf,h4,{t:ltfMod[219].t+M15,c:pxMod},SmcCore.analyze(htf,{sLen:8}),SmcCore.analyze(ltfMod,{sLen:10}),wfOk,0.001);
  a.ok(planMod,'10x 15m ~1.65% ATR 健康回踩多单应顺利通过并生成计划');
  const modStopPct=Math.abs(planMod.entry-planMod.finalSl)/planMod.entry;
  a.ok((modStopPct+0.001)*5000<=100.01,'含手续费计划最大亏损必须严格 <=$100 硬上限');

  /* 3. 负对照：15m ATR 拉高至 ~2.85%（0.72*ATR > 1.89%）的高噪插针币，及缺失实时报价的市价单，均必须被坚决拦截 */
  const ltfHiVol=ltfMod.map((b,i)=>i<185?b:{...b,h:b.c+1.85,l:b.c-1.85});
  const planHiVol=h.t.detectDirectionalSetup('long',{...metaMod,sym:'HIVOLUSDT',px:ltfHiVol[219].c},ltfHiVol,htf,h4,{t:ltfHiVol[219].t+M15,c:ltfHiVol[219].c},SmcCore.analyze(htf,{sLen:8}),SmcCore.analyze(ltfHiVol,{sLen:10}),wfOk,0.001);
  a.equal(planHiVol,null,'15m 高噪高波动币 (>2.8% ATR) 在 10x $100 硬限下必须被拒绝');

  const wfNoLim={...wfOk,limPass:false,limN:0,limWr:null,limAvgR:-0.10};
  const planMissingQuote=h.t.detectDirectionalSetup('long',{...metaMod,quoteSourceAt:null,quoteAt:null,quoteSourceMissing:true},ltfMod,htf,h4,{t:ltfMod[219].t+M15,c:pxMod},SmcCore.analyze(htf,{sLen:8}),SmcCore.analyze(ltfMod,{sLen:10}),wfNoLim,0.001);
  a.equal(planMissingQuote,null,'缺失实时报价源时间时，市价模型必须维持拦截');
});

test('日内 walkForwardAuditSymbol 全面回归：限价回测独立通关、evalBenchAt 稳步多头识别、战法②B突破与震荡拦截',()=>{
  const h=makeIntradayDecisionHost();
  h.s.style='intraday';
  h.s.sizingMode='fixed_margin_risk';
  h.s.accountUsd=500;
  h.s.maxLossUsd=100;
  h.s.orderLev=5;

  const M15=900000,H=3600000;
  const htf=buildTrendBars({len:120,stepMs:H,startPx:90,drift:0.35,waveAmp:1.0,waveFreq:1.0,wickHi:0.4,wickLo:0.4,bodyAmp:0.25});

  /* 1. 稳步缓涨 BTC 基准（单段 12 根涨幅 < 2.0%，但 15m/1h 稳居均线之上）搭配「仅限价回调成交、市价clv全在0.50以下不触发」的标的 */
  const bench15=buildTrendBars({len:280,stepMs:M15,startPx:40000,drift:22,waveAmp:90,waveFreq:1.1,wickHi:40,wickLo:40,bodyAmp:20,deltaRatio:0.06});
  const bench1h=buildTrendBars({len:100,stepMs:H,startPx:39800,drift:88,waveAmp:120,waveFreq:1.0,wickHi:90,wickLo:90,bodyAmp:60,deltaRatio:0.06});

  /* 构造单币跟随大盘稳步缓涨（ex24≈0 依赖 evalBenchAt 判多）：阳线全部故意压低收盘位置 (clvB < 0.56) 使市价战法 ①②③⑥ 不触发，但周期性精确回踩至限价位后继续上涨触及 TP1 */
  const coinLimRaw=buildTrendBars({len:280,stepMs:M15,startPx:95,drift:0.10,waveAmp:0.55,waveFreq:1.15,wickHi:0.55,wickLo:0.35,bodyAmp:0.08,deltaRatio:0.12});
  const coinLim=coinLimRaw.map((b,i)=>{
    const c=b.c,o=c-0.06,hh=c+0.65;
    let l=o-0.30;
    if(i>=90&&i<265&&i%22===2){l=coinLimRaw[i-1].c-0.55;}
    return {...b,o,h:hh,l,c,delta:b.q*0.10};
  });
  const wfLimOnly=h.t.walkForwardAuditSymbol(coinLim,htf,null,false,0.001,bench15,bench1h);
  a.equal(wfLimOnly.n,0,'构造样本中市价策略应为 0 笔');
  a.ok(wfLimOnly.limN>=2&&wfLimOnly.limPass,'BTC 稳步缓涨下 evalBenchAt 应放行且日内限价回测独立达标 (limPass=true)');
  a.equal(wfLimOnly.pass,true,'日内限价回测达标时，即使市价样本 n===0 也不得一刀切否决');

  h.s.style='swing';
  const wfSw=h.t.walkForwardAuditSymbol(coinLim,htf,null,false,0.001,bench15,bench1h);
  a.equal(wfSw.pass,false,'波段模式应保持原风控规则，不得因日内限价放宽而改动波段');
  h.s.style='intraday';

  /* 2. 右侧 EMA50 突破（战法 ②B）在日内 15m 应正常计入 WF 样本 */
  const ltfFlip=[];
  for(let i=0;i<240;i++){
    const mFn=k=>k<130?(132-k*0.24+0.5*Math.sin(k*1.1)):(100.8+(k-130)*0.22+0.65*Math.sin(k*1.15));
    const mid=mFn(i),prevMid=i===0?mid:mFn(i-1),up=mid>=prevMid;
    const o=up?(mid-0.15):(mid+0.15),cc=up?(mid+0.25):(mid-0.15);
    const hh=Math.max(o,cc)+(up?0.20:0.45),l=Math.min(o,cc)-(up?0.70:0.45);
    const q=1500000*(up&&i>=145&&i<=185?1.55:1.0);
    ltfFlip.push({t:1700000000000+i*M15,endT:1700000000000+(i+1)*M15-1,o,h:hh,l,c:cc,v:100*q/1500000,q,tbq:q*(up?0.65:0.35),delta:q*(up?0.30:-0.30)});
  }
  const htfFlip=Array.from({length:90},(_,i)=>{
    const c=100+i*0.28+0.7*Math.sin(i*1.0);
    return {t:1700000000000+i*H,endT:1700000000000+(i+1)*H-1,o:c-0.15,h:c+0.35,l:c-0.35,c,v:400,q:5000000,tbq:3200000,delta:1000000};
  });
  const wfFlip=h.t.walkForwardAuditSymbol(ltfFlip,htfFlip,null,false,0.001,bench15,bench1h);
  a.ok(wfFlip.n>=1&&wfFlip.pass,'解锁战法 ②B 与单笔日内门槛后，日内右侧 EMA50 上破应在 walkForwardAuditSymbol 计入正样本');

  /* 3. 负对照：横盘锯齿震荡行情必须被严格拦截 */
  const chop15=Array.from({length:240},(_,i)=>{
    const c=100+Math.sin(i*0.72)*2.4;
    const o=c+(i%2?0.5:-0.5);
    return {t:1700000000000+i*M15,endT:1700000000000+(i+1)*M15-1,o,h:Math.max(o,c)+0.6,l:Math.min(o,c)-0.6,c,v:100,q:1000000,tbq:500000,delta:0};
  });
  const chopHtf=Array.from({length:90},(_,i)=>{
    const c=100+Math.sin(i*0.8)*1.5;
    return {t:1700000000000+i*H,endT:1700000000000+(i+1)*H-1,o:c-0.2,h:c+0.5,l:c-0.5,c,v:400,q:4000000,tbq:2000000,delta:0};
  });
  const wfChop=h.t.walkForwardAuditSymbol(chop15,chopHtf,null,false,0.001,bench15,bench1h);
  a.equal(wfChop.pass,false,'无趋势横盘锯齿行情下 walkForwardAuditSymbol 仍必须返回 pass=false');
});

test('日内实时决策修复：战法⑦去死区、4H+1H 筹码墙去反直觉拦截、BE期望修复与 MarketStateUi 缓存同源',async()=>{
  const h=makeIntradayDecisionHost();
  h.s.style='intraday';
  h.s.sizingMode='fixed_margin_risk';
  h.s.accountUsd=500;
  h.s.maxLossUsd=100;
  h.s.orderLev=10;

  const M15=900000,H=3600000;
  const htf=buildTrendBars({len:90,stepMs:H,startPx:92,drift:0.35,waveAmp:1.0,waveFreq:1.0,wickHi:0.4,wickLo:0.4,bodyAmp:0.25});
  const h4=buildTrendBars({len:60,stepMs:4*H,startPx:75,drift:0.75,waveAmp:2.0,waveFreq:1.0,wickHi:0.8,wickLo:0.8,bodyAmp:0.5});
  h.s.benchData.crypto={usable:true,bull:true,bear:false,strictBull:true,htfBull:true,h4NotBear:true,topExhaust:false,shockDump:false,shockPump:false};
  const nowMs=Date.now();

  /* 1. 战法 ⑦ 死区消除 + BE 锁利与 limFillRate 修复（使 0.05R <= estExpR 且 e20 < close < e10 正常挂单） */
  const ltf7=buildTrendBars({len:220,stepMs:M15,startPx:82,drift:0.14,waveAmp:0.65,waveFreq:1.15,wickHi:0.55,wickLo:0.35,bodyAmp:0.18,deltaRatio:0.18});
  const e20_7=h.t.calcEmaSeries(ltf7.map(b=>b.c),20);
  const atr7=h.t.calcAtrSeries(ltf7,14)[219];
  const e20End=e20_7[219];
  /* 让最后一根收在 e20 < c < e10 且 clv < 0.56，确保精准落入原日内战法⑦的 dead-zone，现应触发限价低吸单 */
  const targetClose=e20End*1.004;
  ltf7[219]={...ltf7[219],o:targetClose-0.05,h:targetClose+0.50,l:targetClose-0.25,c:targetClose,delta:ltf7[219].q*0.18};
  const livePx7=targetClose+atr7*0.26;
  const wfLimOnly={n:0,wr:null,tp1Rate:null,avgR:0,shrunkR:0,limN:5,limWr:60,limAvgR:0.062,limFillRate:0.85,limPass:true,pass:true};
  const meta7={sym:'LIM7USDT',base:'LIM7',name:'LIM7',isStock:false,sectorKey:'crypto',sectorName:'加密永续',underlyingGroup:'LIM7USDT',px:livePx7,quoteSourceAt:nowMs,quoteReceivedAt:nowMs,quoteAt:nowMs,priceSource:'markPrice',chg24:6.2,excess24:2.8,vol24:8e7,spreadPct:0.02,fr:0.00005};
  const plan7=h.t.detectDirectionalSetup('long',meta7,ltf7,htf,h4,{t:ltf7[219].t+M15,c:livePx7},SmcCore.analyze(htf,{sLen:8}),SmcCore.analyze(ltf7,{sLen:10}),wfLimOnly,0.001);
  a.ok(plan7,'日内战法 ⑦ 在 e20 < close < e10 区间且 limPass=true 时应正常挂出回踩限价单');
  a.equal(plan7.execMode,'limit');
  a.equal(plan7.tag,'主升回踩支撑低吸');
  a.ok(plan7.entry>=e20End*0.988&&plan7.entry<livePx7-atr7*0.12,'限价挂单价应在结构支撑带且不追高');
  a.ok(plan7.estExpR>=0.05,'BE 锁利与限价期望修正后应通过 >=0.05R 门槛');

  /* 2. 4H+1H 顺周期共振市价单 (indep=false)：仅在 extremeWall 才拦截，局部筹码密集峰 heavyWall 不再反直觉拦截 4H 对齐标的 */
  const ltfBase=buildTrendBars({len:220,stepMs:M15,startPx:80,drift:0.14,waveAmp:0.65,waveFreq:1.15,wickHi:0.72,wickLo:0.90,bodyAmp:0.20,qBase:2000000,deltaRatio:0.18});
  const e20B=h.t.calcEmaSeries(ltfBase.map(b=>b.c),20);
  const atrB0=h.t.calcAtrSeries(ltfBase,14)[219];
  const tgtB=e20B[218]+atrB0*0.45;
  ltfBase[218]={...ltfBase[218],o:tgtB+0.15,h:tgtB+0.40,l:e20B[218]*0.999,c:tgtB-0.10,delta:-100000,tbq:ltfBase[218].q*0.45};
  const q219=ltfBase[219].q*1.45;
  ltfBase[219]={...ltfBase[219],o:tgtB-0.15,h:tgtB+0.65,l:tgtB-0.30,c:tgtB+0.55,q:q219,tbq:q219*0.65,delta:q219*0.30};
  const wfMkt={n:8,wr:62.5,tp1Rate:75,avgR:0.24,shrunkR:0.17,limN:4,limWr:75,limAvgR:0.15,limFillRate:0.85,limPass:true,pass:true};
  const pxB=ltfBase[219].c;
  const metaB={...meta7,sym:'VPUSDT',base:'VP',name:'VP',underlyingGroup:'VPUSDT',px:pxB,chg24:8.5,excess24:4.2};
  const basePlan=h.t.detectDirectionalSetup('long',metaB,ltfBase,htf,h4,{t:ltfBase[219].t+M15,c:pxB},SmcCore.analyze(htf,{sLen:8}),SmcCore.analyze(ltfBase,{sLen:10}),wfMkt,0.001);
  a.ok(basePlan&&basePlan.execMode==='market','基准场景必须命中市价模型');
  a.equal(basePlan.indepLeader,false,'4H+1H+BTC 三周期对齐应为 indepLeader=false');

  /* 将单一高量 POC 峰放置在 72 柱 VP 窗内且位于最近一次 6-bar AVWAP 锚点之前（i=152），同时造出一个后续 6-bar 摆动低点(i=198)避免抬高当前 avRef，确保触发 heavyWall=true 且 extremeWall=false 且保持市价模式 */
  const pocPx=basePlan.entry+(basePlan.tp1-basePlan.entry)*0.45;
  const ltfHeavy=ltfBase.map((b,i)=>{
    if(i===152)return {...b,o:pocPx-0.01,h:pocPx+0.01,l:pocPx-0.01,c:pocPx,v:900,q:18000000};
    if(i===198)return {...b,l:b.l-0.80};
    return b;
  });
  const atrB=h.t.calcAtrSeries(ltfHeavy,14)[219];
  const ppHeavy=SmcCore.evalPathwayProfile(SmcCore.volumeProfile(ltfHeavy,219,{win:72,bins:24}),basePlan.entry,basePlan.tp1,atrB,'long');
  a.equal(ppHeavy.heavyWall,true,'测试夹具必须成功构造 heavyWall=true');
  a.equal(ppHeavy.extremeWall,false,'测试夹具应满足 extremeWall=false');
  a.equal(ppHeavy.inValueSupport,true);
  const planHeavy=h.t.detectDirectionalSetup('long',metaB,ltfHeavy,htf,h4,{t:ltfHeavy[219].t+M15,c:pxB},SmcCore.analyze(htf,{sLen:8}),SmcCore.analyze(ltfHeavy,{sLen:10}),wfMkt,0.001);
  a.ok(planHeavy&&planHeavy.execMode==='market','4H+1H 顺势对齐的日内市价单遇到仅 heavyWall (!extremeWall) 时不得再被反直觉拦截');

  /* 再构造路径全程大面积天量密墙 (extremeWall=true)，确认极端墙依然被严格拦截 */
  const ltfExt=ltfBase.map((b,i)=>i>=165&&i<=215?{...b,o:basePlan.entry+(i-165)/50*(basePlan.tp1-basePlan.entry),h:basePlan.tp1,l:basePlan.entry,c:basePlan.tp1*0.999,v:800,q:16000000}:b);
  const ppExt=SmcCore.evalPathwayProfile(SmcCore.volumeProfile(ltfExt,219,{win:72,bins:24}),basePlan.entry,basePlan.tp1,atrB,'long');
  a.equal(ppExt.extremeWall,true);
  const planExt=h.t.detectDirectionalSetup('long',metaB,ltfExt,htf,h4,{t:ltfExt[219].t+M15,c:pxB},SmcCore.analyze(htf,{sLen:8}),SmcCore.analyze(ltfExt,{sLen:10}),wfMkt,0.001);
  a.equal(planExt,null,'遭遇极端密集筹码强墙 (extremeWall) 时日内必须依然拦截');

  /* 3. MarketStateUi.annotate 请求长度对齐 decision.js (15m:1440, 1h:420)，确保命中并发缓存不重复抓取 */
  const reqUrls=[];
  const toRawRows=bars=>[...bars.map(b=>[b.t,b.o,b.h,b.l,b.c,b.v,b.endT]),[bars.at(-1).t+M15,100,101,99,100,1,bars.at(-1).endT+M15]];
  await MarketStateUi.annotate([plan7],[],{
    api:'https://api.test',
    style:'intraday',
    observedAt:nowMs,
    getCached:async url=>{
      reqUrls.push(url);
      return url.includes('interval=15m')?toRawRows(ltf7):toRawRows(htf);
    }
  });
  a.ok(reqUrls.some(u=>u.includes('interval=15m&limit=1440')),'MarketStateUi 日内 15m limit 必须与 decision.js (1440) 一致');
  a.ok(reqUrls.some(u=>u.includes('interval=1h&limit=420')),'MarketStateUi 日内 1h limit 必须与 decision.js (420) 一致');
});

test('波段止损复盘优化：1.00ATR 呼吸底线、闭合 excess24 绕过 4H 护盾、1.15R 限价距现价与 0.30R TP1 缓冲、主账本低波降权选槽',()=>{
  const h=makeIntradayDecisionHost();
  h.s.style='swing';
  h.s.sizingMode='fixed_margin_risk';
  h.s.slPolicyMode='tight_atr_sniper';
  h.s.accountUsd=500;
  h.s.maxLossUsd=100;
  h.s.orderLev=10;

  const H=3600000,NOW=Date.now();
  const htfBull=Array.from({length:60},(_,i)=>{const c=100+i*0.6;return {t:i*4*H,endT:(i+1)*4*H-1,o:c-0.3,h:c+0.7,l:c-0.6,c,v:10000,q:1000000,tbq:650000,delta:300000};});
  const htfBear=Array.from({length:60},(_,i)=>{const c=200-i*0.6;return {t:i*4*H,endT:(i+1)*4*H-1,o:c+0.3,h:c+0.6,l:c-0.7,c,v:10000,q:1000000,tbq:350000,delta:-300000};});
  const ltfUp=Array.from({length:120},(_,i)=>{
    const base=100+i*0.50;
    if(i===118)return {t:i*H,endT:(i+1)*H-1,o:159.4,h:160.2,l:155.5,c:158.8,v:8000,q:1100000,tbq:620000,delta:120000};
    if(i===119)return {t:i*H,endT:(i+1)*H-1,o:158.9,h:161.2,l:158.6,c:160.9,v:9500,q:1400000,tbq:950000,delta:500000};
    return {t:i*H,endT:(i+1)*H-1,o:base-0.3,h:base+1.1,l:base-1.1,c:base,v:6000,q:900000,tbq:550000,delta:200000};
  });
  const ltfDn=Array.from({length:120},(_,i)=>{
    const base=200-i*0.50;
    if(i===118)return {t:i*H,endT:(i+1)*H-1,o:140.6,h:144.5,l:139.8,c:141.2,v:8000,q:1100000,tbq:480000,delta:-120000};
    if(i===119)return {t:i*H,endT:(i+1)*H-1,o:141.1,h:141.4,l:138.8,c:139.1,v:9500,q:1400000,tbq:450000,delta:-500000};
    return {t:i*H,endT:(i+1)*H-1,o:base+0.3,h:base+1.1,l:base-1.1,c:base,v:6000,q:900000,tbq:350000,delta:-200000};
  });
  const wfOk={n:16,wr:68,tp1Rate:74,avgR:0.24,shrunkR:0.20,limN:16,limWr:68,limTp1Rate:74,limPass:true,limAvgR:0.20,limFillRate:0.85,pass:true};
  const mkMeta=(sym,px,ex)=>({sym,base:sym.replace('USDT',''),name:sym,isStock:false,sectorKey:'crypto',sectorName:'加密永续',underlyingGroup:sym,px,quoteSourceAt:NOW,quoteReceivedAt:NOW,quoteAt:NOW,priceSource:'markPrice',chg24:ex,excess24:ex,vol24:5e8,spreadPct:0.02,fr:0.0001});

  /* 1) 闭合 excess24>=±8% 绕过 4H BTC 反逆势护盾的漏洞 */
  h.s.orderLev=5;h.s.maxLevCrypto=5;h.s.maxLevStock=5;
  h.s.benchData.crypto={usable:true,bull:false,bear:true,strictBull:false,strictBear:true,htfBull:false,htfBear:true,h4NotBear:false,h4NotBull:true,shockDump:false,shockPump:false,topExhaust:false};
  const counterLongEx=h.t.detectDirectionalSetup('long',mkMeta('OPTESTUSDT',ltfUp.at(-1).c,9.5),ltfUp,htfBull,null,{t:120*H,c:ltfUp.at(-1).c},SmcCore.analyze(htfBull,{sLen:8}),SmcCore.analyze(ltfUp,{sLen:10}),wfOk,0.001);
  a.equal(counterLongEx,null,'BTC 4H 空头下即便 excess24=+9.5% 也不得绕过对称护盾强开波段多单');

  h.s.benchData.crypto={usable:true,bull:true,bear:false,strictBull:true,strictBear:false,htfBull:true,htfBear:false,h4NotBear:true,h4NotBull:false,shockDump:false,shockPump:false,topExhaust:false};
  const counterShortEx=h.t.detectDirectionalSetup('short',mkMeta('PUMPTESTUSDT',ltfDn.at(-1).c,-9.5),ltfDn,htfBear,null,{t:120*H,c:ltfDn.at(-1).c},SmcCore.analyze(htfBear,{sLen:8}),SmcCore.analyze(ltfDn,{sLen:10}),wfOk,0.001);
  a.equal(counterShortEx,null,'BTC 4H 多头下即便 excess24=-9.5% 也不得绕过对称护盾强开波段空单');

  /* 2) 波段 10x 下 1h ATR >2.0% 的高噪币（stop/ATR < 1.00x）必须被 1.00ATR 呼吸底线拦截 */
  h.s.orderLev=10;h.s.maxLevCrypto=10;h.s.maxLevStock=10;
  h.s.benchData.crypto={usable:true,bull:false,bear:true,strictBull:false,strictBear:true,htfBull:false,htfBear:true,h4NotBear:false,h4NotBull:true,shockDump:false,shockPump:false,topExhaust:false};
  const ltfNoisyDn=ltfDn.map((b,i)=>i<95?b:{...b,h:b.c+1.85,l:b.c-1.85});
  const noisyAtrPct=h.t.calcAtrSeries(ltfNoisyDn,14).at(-1)/ltfNoisyDn.at(-1).c*100;
  a.ok(noisyAtrPct>2.05,'测试夹具 1h ATR 应 >2.05% 以触发 10x 1.00ATR 呼吸底线校验');
  const blockedNoisy=h.t.detectDirectionalSetup('short',mkMeta('NOISYUSDT',ltfNoisyDn.at(-1).c,-4.0),ltfNoisyDn,htfBear,null,{t:120*H,c:ltfNoisyDn.at(-1).c},SmcCore.analyze(htfBear,{sLen:8}),SmcCore.analyze(ltfNoisyDn,{sLen:10}),wfOk,0.001);
  a.equal(blockedNoisy,null,'波段 10x 下 1h ATR 过高导致止损被压至 <1.00ATR 时必须拦截');

  /* 3) 波段限价单挂单距现价 <=1.15R 且 TP1 缓冲缩至 0.30R，不再把 TP1 推远至 >=1.55R；过远挂单 (>1.15R) 必须直接拦截防逆向选择 */
  const ltfLimDn=buildTrendBars({len:120,stepMs:H,startPx:200,drift:-0.20,waveAmp:1.2,waveFreq:0.9,wickHi:0.55,wickLo:0.55,bodyAmp:0.25,deltaRatio:-0.20});
  const e10Lim=h.t.calcEmaSeries(ltfLimDn.map(b=>b.c),10);
  const atrLim=h.t.calcAtrSeries(ltfLimDn,14).at(-1);
  const closeLim=e10Lim.at(-1)-atrLim*0.35;
  ltfLimDn[119]={...ltfLimDn[119],o:closeLim+0.2,h:closeLim+0.4,l:closeLim-0.3,c:closeLim,delta:-ltfLimDn[119].q*0.20};
  const pxLim=closeLim-atrLim*0.10;
  const planLim=h.t.detectDirectionalSetup('short',mkMeta('LIMSWUSDT',pxLim,-3.0),ltfLimDn,htfBear,null,{t:120*H,c:pxLim},SmcCore.analyze(htfBear,{sLen:8}),SmcCore.analyze(ltfLimDn,{sLen:10}),wfOk,0.001);
  a.ok(planLim&&planLim.execMode==='limit','正常近端波段主跌反抽限价单必须顺利产出');
  const riskLim=Math.abs(planLim.entry-planLim.finalSl);
  a.ok(Math.abs(planLim.entry-pxLim)<=riskLim*1.15+1e-9,'波段限价单距现价不得超过 1.15R');
  a.ok(Math.abs(planLim.tp1-planLim.entry)/riskLim<=1.45,'波段限价单 TP1 不得被 minClearPx 推远至 1.55R+');

  const pxFar=planLim.entry-riskLim*1.25;
  const planFar=h.t.detectDirectionalSetup('short',mkMeta('FARLIMUSDT',pxFar,-3.0),ltfLimDn,htfBear,null,{t:120*H,c:pxFar},SmcCore.analyze(htfBear,{sLen:8}),SmcCore.analyze(ltfLimDn,{sLen:10}),wfOk,0.001);
  a.equal(planFar,null,'挂单距现价超过 1.15R 的远端波段限价单必须拦截以防逼空逆向选择');

  /* 4) 主账本选槽 diversifyAndSlotPlans 在同级候选中优先 mid/high 波动与 2.1 精选，避免 low/* 磨盘单挤占唯一主槽 */
  const divRes=h.t.diversifyAndSlotPlans([
    {sym:'LOWUSDT',underlyingGroup:'LOWUSDT',isStock:false,side:'short',tier:'S',score:88,estExpR:0.15,marketState:{ltf:{volatility:'low',key:'low/trend'}},study21:{selected:false}},
    {sym:'MIDUSDT',underlyingGroup:'MIDUSDT',isStock:false,side:'short',tier:'S',score:84,estExpR:0.14,marketState:{ltf:{volatility:'high',key:'high/range'}},study21:{selected:false}},
    {sym:'SELUSDT',underlyingGroup:'SELUSDT',isStock:false,side:'short',tier:'S',score:82,estExpR:0.13,marketState:{ltf:{volatility:'mid',key:'mid/trend'}},study21:{selected:true}}
  ]);
  a.equal(divRes.plans[0].sym,'SELUSDT','2.1 精选且非低波标的应优先占据 CRYPTO_BETA 主槽');
  a.equal(divRes.plans[1].sym,'MIDUSDT','high/range 正常波动标的应排在 low/trend 之前');
  a.equal(divRes.plans[2].sym,'LOWUSDT','low/trend 标的保留在对照列表中但排在最后');
});
