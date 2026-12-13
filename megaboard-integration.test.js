'use strict';
// Megaboard 纯前端算法引擎整合与跨语言等价回归测试（零外网、零后端、严格因果）
const test=require('node:test');
const a=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const vm=require('node:vm');

const OrderFlowCore=require('./orderflow.js');
const LiveLiq=require('./live-liq.js');
const SmcCore=require('./smc.js');
globalThis.SmcCore=SmcCore;
globalThis.OrderFlowCore=OrderFlowCore;
const TacChart=require('./tac-chart.js');

function loadGexContext(){
  const c=vm.createContext({
    console,Date,Map,Set,Math,Number,Object,Array,String,JSON,Promise,
    localStorage:{getItem:()=>null,setItem:()=>{}},
    $:()=>null,$$:()=>[],
    fC:v=>String(v),fPrice:v=>String(v),toast:()=>{},
    jget:async()=>{throw Error('offline')}
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname,'stock.js'),'utf8'),c);
  return c;
}

test('OrderFlowCore 盘口与主动压力带：逐项对齐 te() 公式、翻转抑制、缺失/平衡态与因果截断',()=>{
  const samples=[
    {ts:1000,close:100,bidQuote:800,askQuote:200,complete:true},      // r=0.60, bid tier 2
    {ts:1300,close:101,bidQuote:850,askQuote:200,complete:true},      // r=0.6190476..., bid tier 2
    {ts:1600,close:102,bidQuote:150,askQuote:900,complete:true},      // flip adjacent (300s) -> hidden: flip
    {ts:1900,close:101.5,bidQuote:120,askQuote:950,complete:true},    // ask tier 3
    {ts:2200,close:101.5,bidQuote:500,askQuote:500,complete:true},    // r=0 -> hidden: balanced
    {ts:2500,close:101.5,bidQuote:550,askQuote:450,complete:true},    // |r|=0.10 < 0.30 -> below_threshold
    {ts:2800,close:101.5,bidQuote:0,askQuote:0,complete:true},        // empty
    {ts:3100,close:101.5,bidQuote:800,askQuote:100,complete:false}    // missing
  ];
  const out=OrderFlowCore.computePressure(samples,300);
  a.equal(out[0].state,'band');a.equal(out[0].side,'bid');a.equal(out[0].tier,2);
  a.ok(Math.abs(out[0].ratio-0.6)<1e-12);
  a.ok(Math.abs(out[0].lower-97.5)<1e-12&&Math.abs(out[0].upper-99.0)<1e-12);

  a.ok(Math.abs(out[1].ratio-0.619047619047619)<1e-12);
  a.equal(out[2].state,'hidden');a.equal(out[2].reason,'flip');
  a.equal(out[3].state,'band');a.equal(out[3].side,'ask');a.equal(out[3].tier,3);
  a.ok(Math.abs(out[3].ratio-(-0.7757009345794393))<1e-12);
  a.ok(Math.abs(out[3].lower-102.515)<1e-9&&Math.abs(out[3].upper-104.0375)<1e-9);
  a.equal(out[4].reason,'balanced');
  a.equal(out[5].reason,'below_threshold');
  a.equal(out[6].reason,'empty');
  a.equal(out[7].reason,'missing');

  /* 从 K 线直接抽取样本时，严格剔除 endT >= nowMs 的未收盘柱 */
  const kBars=[
    {t:1000000,endT:1299999,c:100,q:1000,tbq:820},
    {t:1300000,endT:1599999,c:101,q:1000,tbq:150}
  ];
  const ks=OrderFlowCore.pressureSamplesFromKlines(kBars,1500000);
  a.equal(ks.length,1,'未收盘的最后一根 K 线绝不能进入压力样本');
  a.equal(ks[0].bidQuote,820);a.equal(ks[0].askQuote,180);

  /* 实时盘口 ±2.5% 深度加压与过滤边界 */
  const bp=OrderFlowCore.computeOrderbookPressure({
    T:1700000000000,
    bids:[['99.5','500'],['99.0','400'],['90.0','999999']], // 90.0 在 ±2.5% 之外必须剔除
    asks:[['100.5','100'],['110.0','999999']]
  },100);
  a.equal(bp.state,'band');a.equal(bp.side,'bid');a.equal(bp.tier,3);
  a.ok(bp.bidQuote<100000,'远端 90.0 假大单墙不得污染近端 ±2.5% 盘口压力');
});

test('OrderFlowCore 完全吸收 L() 与大单聚合：模块 14669 公式一致、趋势负对照拦截与因果不变性',()=>{
  const pCustom=OrderFlowCore.resolveAbsorptionParams('custom',{maxEfficiency:0.42,minOppRatioPercent:-5});
  a.deepEqual(pCustom,{max_efficiency:0.42,min_reclaim_bps:1,min_reversal_bps:5,min_opp_multiple:1,min_opp_ratio:0.5});
  a.equal(OrderFlowCore.resolveAbsorptionTier('custom',0),0,'custom 且 notional=0 时必须全过滤');
  a.equal(OrderFlowCore.resolveAbsorptionTier('unknown_tier'),2000000,'未知档位安全回落中间档 l2=2M');

  const rawAgg=[
    {a:10,p:'100.0',q:'6000',T:1700000000000,m:true},   // 主动卖出 $600K
    {a:11,p:'99.8',q:'100',T:1700000000500,m:true},     // 主动卖出砸针底 99.8
    {a:12,p:'100.05',q:'7500',T:1700000001000,m:false}  // 主动买盘对冲承接 $750.375K -> 吸收做多
  ];
  const trades=OrderFlowCore.normalizeAggTrades(rawAgg,1700000200000);
  a.equal(trades.length,3);a.equal(trades[0].side,'sell');a.equal(trades[2].side,'buy');

  const candles=[
    {t:1700000000000,endT:1700000059999,o:100,h:100.5,l:99.7,c:100.4},
    {t:1700000060000,endT:1700000119999,o:100.4,h:100.6,l:100.1,c:100.5},
    {t:1700000120000,endT:1700000179999,o:100.5,h:100.5,l:99.0,c:99.2} // 第 3 根闭线击穿下沿终止吸收带
  ];
  const res=OrderFlowCore.analyzeAbsorption(trades,candles,{tier:'l1',density:'medium',tick:0.1,asOfMs:1700000200000});
  a.equal(res.kept.length,1,'典型卖出被买方吸收簇必须命中 L()');
  const s=res.kept[0];
  a.equal(s.side,0);a.equal(s.isLong,true);
  a.ok(Math.abs(s.efficiency-0.2)<1e-11);
  a.ok(Math.abs(s.reclaim_bps-25.050100200400802)<1e-9);
  a.ok(s.opp_ratio>0.55&&s.low===99.8&&s.high===100);
  a.equal(s.resolved_ms,1700000120000,'跌破吸收带下沿-缓冲时严格在该闭合 K 线结束延长');

  /* require_closed_beyond 隐藏开关 + 因果截断验证 */
  const sBuy={side:1,notional:600000,efficiency:0.1,reclaim_bps:5,reversal_bps:10,opp_notional:700000,opp_ratio:0.55,px_lo:100,px_hi:100.5,last_px:100.1};
  a.equal(OrderFlowCore.passesAbsorptionL(sBuy,500000,'all',{max_efficiency:0.5,min_reclaim_bps:1,min_reversal_bps:5,min_opp_multiple:1,min_opp_ratio:0.5,require_closed_beyond:true}),false);
  a.equal(OrderFlowCore.passesAbsorptionL({...sBuy,last_px:99.9},500000,'all',{max_efficiency:0.5,min_reclaim_bps:1,min_reversal_bps:5,min_opp_multiple:1,min_opp_ratio:0.5,require_closed_beyond:true}),true);

  const absPast=OrderFlowCore.analyzeAbsorption(trades,candles,{tier:'l1',density:'medium',tick:0.1,asOfMs:1700000060000});
  const absFutureShock=OrderFlowCore.analyzeAbsorption(trades,[...candles.slice(0,1),{t:1700000060000,endT:1700000119999,o:100.4,h:180,l:50,c:150}],{tier:'l1',density:'medium',tick:0.1,asOfMs:1700000060000});
  a.deepEqual(absFutureShock.kept,absPast.kept,'asOfMs 之后的未来 K 线暴涨暴跌绝不污染当期吸收测算');

  /* 负对照：单边趋势推土机推进（eff ≈ 1.0）必须被 ③ 效率超限拦截并统计在拒因直方图 */
  const trendTrades=[
    {ts:1700000000000,px:100.0,sz:6000,side:'buy',id:1},
    {ts:1700000000400,px:101.0,sz:200,side:'buy',id:2},
    {ts:1700000000800,px:102.0,sz:6000,side:'sell',id:3},
    {ts:1700000001200,px:103.0,sz:100,side:'buy',id:4}
  ];
  const resTrend=OrderFlowCore.analyzeAbsorption(trendTrades,candles,{tier:'l1',density:'medium',tick:0.1,asOfMs:1700000200000});
  a.equal(resTrend.kept.length,0);
  a.ok((resTrend.whyHistogram['③ 效率超限']||0)>=1,'单边推进行情必须命中效率超限过滤');

  /* 大单聚合带 */
  const bigs=OrderFlowCore.aggregateBigTrades([
    {ts:1700000000000,px:100.0,sz:1500,side:'buy',id:1},
    {ts:1700000000500,px:100.1,sz:2000,side:'buy',id:2},
    {ts:1700000010000,px:100.0,sz:2000,side:'sell',id:3}
  ],{minUsd:100000,tick:0.1,bars:candles});
  a.equal(bigs.length,2);
  a.equal(bigs[0].side,1);a.equal(bigs[0].events.length,2);
  a.ok(bigs[0].notional>340000&&bigs[0].vwap>100&&bigs[0].vwap<100.1);
});

test('OrderFlowCore 足迹网格滞回、delta 编解码、POC 同量低价与六周期关键位/价值区',()=>{
  const s1=OrderFlowCore.pickFootprintGridStep(0.05,0.1,12,0);
  a.equal(s1,8);
  const s2=OrderFlowCore.pickFootprintGridStep(0.04,0.1,12,s1);
  a.equal(s2,6,'超过 1.5x 滞回边界后精确降 1 档');
  const sHold=OrderFlowCore.pickFootprintGridStep(0.045,0.1,12,s1);
  a.equal(sHold,8,'在 1.5x 滞回窗口内必须保持原档不抖动');

  const fpTrades=[
    {ts:1700000001000,px:100.0,sz:5,side:'buy',id:1},
    {ts:1700000002000,px:100.1,sz:5,side:'sell',id:2},
    {ts:1700000003000,px:100.2,sz:3,side:'buy',id:3},
    {ts:1700000004000,px:100.3,sz:7,side:'sell',id:4}
  ];
  const fpBars=OrderFlowCore.encodeFootprintBars(fpTrades,60,0.1);
  a.equal(fpBars.length,1);
  const cells=OrderFlowCore.aggregateFootprintCells(fpBars[0],2,0.1);
  a.equal(cells.length,2,'2-tick 步长合并为 2 个价位桶');
  a.equal(cells[0].buy+cells[0].sell,10);a.equal(cells[1].buy+cells[1].sell,10);
  const poc=OrderFlowCore.findFootprintPoc(cells);
  a.equal(poc.price,cells[0].price,'成交量完全并列时 Ik() 必须选择价格较低一格');
  a.equal(OrderFlowCore.footprintCellPeak(cells,'delta'),4);
  a.ok(Math.abs(OrderFlowCore.footprintCellOpacity(2,4,0.85)-0.5)<1e-12);

  /* 六周期关键位 & 70% 价值区 */
  const day0=Date.UTC(2026,11,13,0,0,0),D=86400000;
  const dBars=[
    {t:day0-35*D,o:80,h:85,l:78,c:84},
    {t:day0-7*D,o:90,h:96,l:88,c:94},
    {t:day0-D,o:94,h:99,l:93,c:98},
    {t:day0,o:98,h:101,l:97,c:100}
  ];
  const iBars=Array.from({length:24},(_,i)=>({t:day0+i*300000,o:98+i*0.08,h:98.5+i*0.08,l:97.5+i*0.08,c:98.1+i*0.08,q:100000}));
  const kl=OrderFlowCore.computeMultiPeriodKeyLevels(dBars,iBars,day0+12*3600000);
  a.equal(kl.periods.length,6);
  const prevD=kl.periods.find(p=>p.plotId==='prevDay');
  a.equal(prevD.ohlc.high,99);a.equal(prevD.ohlc.low,93);
  a.ok(kl.valueArea&&kl.valueArea.coverage>=0.70&&kl.valueArea.val<=kl.valueArea.poc&&kl.valueArea.poc<=kl.valueArea.vah);
});

test('GexState BS 完整引擎：NAS100/QQQ 41.13 标度、5 主位与多到期切片 (0DTE/w1/M1/ALL) 及过期拦截',()=>{
  const c=loadGexContext();
  const GS=c.GexState;

  a.equal(GS.NAS100_QQQ_SCALE,41.13);
  const scaleRes=GS.computeGexScale({match:'curated',underlying:'NAS100',uw_symbol:'QQQ',scopeSpot:20565,gexSpot:500});
  a.equal(scaleRes.supported,true);a.equal(scaleRes.scale,41.13);
  a.equal(GS.computeGexScale({match:'curated',underlying:'NAS100',uw_symbol:'QQQ',scopeSpot:0,gexSpot:500}).supported,false,'curated 缺现价必须拒绝绘制');
  const scaled=GS.scaleGexMetrics({net_gex:100,abs_gex:200,net_dex:50,net_oi:1000,call_oi:600,put_oi:400},2);
  a.equal(scaled.net_gex,4);a.equal(scaled.abs_gex,8);a.equal(scaled.net_dex,100);a.equal(scaled.net_oi,1000);

  const nowMs=Date.UTC(2026,11,13,6,0,0);
  const mkName=(dStr,k,cp)=>`BTC-${dStr}-${k}-${cp}`;
  const mockChain=[
    // 0DTE/近端 (14DEC26)
    {instrument_name:mkName('14DEC26',102000,'C'),open_interest:1200,mark_iv:55,underlying_price:98000},
    {instrument_name:mkName('14DEC26',96000,'P'),open_interest:900,mark_iv:58,underlying_price:98000},
    // 次近 + 7D (18DEC26)
    {instrument_name:mkName('18DEC26',105000,'C'),open_interest:2400,mark_iv:52,underlying_price:98000},
    {instrument_name:mkName('18DEC26',94000,'P'),open_interest:2100,mark_iv:56,underlying_price:98000},
    {instrument_name:mkName('18DEC26',98000,'C'),open_interest:1800,mark_iv:50,underlying_price:98000},
    // 月度 (25DEC26)
    {instrument_name:mkName('25DEC26',110000,'C'),open_interest:3000,mark_iv:60,underlying_price:98000},
    {instrument_name:mkName('25DEC26',90000,'P'),open_interest:3200,mark_iv:62,underlying_price:98000}
  ];
  const pkg=GS.buildCryptoGexPackage(mockChain,'BTC','BTCUSDT',nowMs);
  a.ok(pkg&&pkg.cw&&pkg.pw&&pkg.maxPosGex&&pkg.maxNegGex);
  a.ok(Array.isArray(pkg.secondary)&&pkg.secondary.length>=3);
  a.ok(pkg.byExpiry&&pkg.byExpiry['0']&&pkg.byExpiry['1']&&pkg.byExpiry['ALL']);
  a.notEqual(pkg.byExpiry['0'].cw,pkg.byExpiry['1'].cw,'不同到期切片应算出各自的 Call Wall');

  /* sliceOf Freshness 与过期拦截验证 */
  GS.raw.map.set('BTCUSDT',pkg);
  const freshS0=GS.sliceOf('BTCUSDT','0',3600000,nowMs+60000);
  a.equal(freshS0.expiry,'0');a.equal(freshS0.cw,102000);
  const staleS0=GS.sliceOf('BTCUSDT','0',3600000,nowMs+5*3600000);
  a.equal(staleS0,null,'超过有效期门禁时 sliceOf 必须返回 null');
});

test('LiveLiq.computeHeatmap 与 TacChart / Decision 端到端集成校验',async()=>{
  /* 1. LiveLiq 清算热力图：正向 dOI 产生杠杆簇，后续 K 线扫破即因果衰减清除 */
  const t0=1700000000000,H=3600000;
  const bars=[
    {t:t0,endT:t0+H-1,o:100,h:100.5,l:99.5,c:100},
    {t:t0+H,endT:t0+2*H-1,o:100,h:100.5,l:99.5,c:100},      // dOI +100M -> 10x多@90, 10x空@110, 50x多@98, 50x空@102
    {t:t0+2*H,endT:t0+3*H-1,o:100,h:103.0,l:99.5,c:100.2}   // h=103 扫破 50x空(102) 与 100x空(101)
  ];
  const ois=[
    {t:t0,oiv:500000000},
    {t:t0+H,oiv:600000000},
    {t:t0+2*H,oiv:590000000} // 负 dOI 不新增幻觉簇
  ];
  const hm=LiveLiq.computeHeatmap(bars,ois,{asOf:t0+4*H,levs:[10,50],bins:40,bandPct:0.15});
  a.equal(hm.ok,true);a.equal(hm.model,'oi_leverage_approx');
  a.ok(hm.topAbove.every(b=>b.price>105),'已被 103 扫破的 50x 空单簇不得残留在上方热力区');
  a.ok(hm.topBelow.some(b=>b.price<99&&b.longUsd>0),'未扫破的下方多头杠杆簇应完整保留');

  /* 2. TacChart 压力带 / GEX 正负极值 / 吸收与大单时间带联动 */
  const kBars=Array.from({length:60},(_,i)=>{
    const c=100+i*0.05;
    return {t:t0+i*900000,endT:t0+(i+1)*900000-1,o:c-0.1,h:c+0.2,l:c-0.2,c,v:100,q:1000000,tbq:860000};
  });
  const m=TacChart.tacticalModel({
    bars:kBars,tf:'15m',sym:'BTCUSDT',
    layers:{gex:true,pressure:true,oflow:true},
    gx:{pw:95,cw:108,hvl:101,maxPosGex:106,maxNegGex:97,netGex:5.2,expiry:'0'},gxReady:true,
    ofPlus:{
      fetchedAt:t0+60*900000,tick:0.1,
      trades:[
        {ts:t0+20*900000,px:101.0,sz:6000,side:'sell',id:1},
        {ts:t0+20*900000+400,px:100.8,sz:100,side:'sell',id:2},
        {ts:t0+20*900000+900,px:101.05,sz:7500,side:'buy',id:3}
      ],
      bookPressure:{state:'band',side:'bid',tier:3,ratio:0.75,lower:100,upper:101.5},
      keyLevels:{periods:[{plotId:'today',ohlc:{open:101.5,high:104,low:99,close:103}}],valueArea:{poc:102,vah:103,val:101}}
    }
  });
  a.ok(m.bands.length>=1,'启用 pressure 图层应生成压力带 polygon 数据');
  a.ok(m.priceLines.some(l=>l.title==='正Γ磁吸')&&m.priceLines.some(l=>l.title==='负Γ加速'));
  a.ok(m.priceLines.some(l=>l.title==='今日POC'));
  a.ok(m.timeZones.length>=1,'启用 oflow 图层应对大单/吸收渲染真实时间区间带');

  /* 3. decision.js 5m 主动压力共振透传 */
  const storage=new Map();
  const now=Date.now();
  const base5=Math.floor(now/300000)*300000;
  const k5=Array.from({length:72},(_,i)=>{
    const t=base5-(72-i)*300000,c=100+i*0.02;
    return [t,String(c-0.02),String(c+0.05),String(c-0.05),String(c),'1000',String(t+299999),'100000','250','860','86000'];
  });
  const base1=Math.floor(now/60000)*60000;
  const k1=Array.from({length:90},(_,i)=>{
    const t=base1-(90-i)*60000,c=101+i*0.005;
    return [t,String(c),String(c+0.02),String(c-0.02),String(c),'200',String(t+59999),'20000','50','120','12000'];
  });
  const dCtx=vm.createContext({
    console,Date,Map,Set,Promise,Math,Number,JSON,Object,Array,String,
    setTimeout,clearTimeout,setInterval,clearInterval,SmcCore,OrderFlowCore,
    localStorage:{getItem:k=>storage.get(k)||null,setItem:(k,v)=>storage.set(k,v)},
    $:()=>null,$$:()=>[],fC:String,fN:(v,d=2)=>Number(v).toFixed(d),fPrice:String,
    document:{hidden:false,createElement:()=>({})},navigator:{},API:'https://api.test',clsP:()=>'',toast:()=>{},
    pool:async(xs,n,f)=>Promise.all(xs.map(f)),
    jget:async u=>u.includes('interval=5m')?k5:k1
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname,'decision.js'),'utf8'),dCtx);
  const outPlans=await dCtx.refinePlansWithMicroOrderFlow([{
    sym:'BTCUSDT',side:'long',execMode:'market',entry:101,sl:99,tp1:103,tp2:105,stopPct:0.0198,costPct:0.08,
    score:75,tier:'A',estExpR:0.2,reasons:['基准顺势']
  }]);
  a.equal(outPlans.plans.length,1);
  a.ok(outPlans.plans[0].microFlow?.pressure,'5m 主动压力计算应透传到决策计划 microFlow.pressure');
  a.equal(outPlans.plans[0].microFlow.pressure.side,'bid');
  a.ok(outPlans.plans[0].microFlow.pressure.tier>=2);
  a.ok(outPlans.plans[0].reasons.some(r=>r.includes('压力')&&r.includes('共振')),'同向强压力应追加客观共振说明');
});
