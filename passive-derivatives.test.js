'use strict';
/* 第一步回归测试：Tokyo 守护进程与浏览器被动只读 GEX / Hyperliquid 特征随单记录
 * 核心不变量：
 * 1) 零政策指纹漂移（default currentPolicySha256 严格锁定 5b0397fd...）、零开单评分/门控干预
 * 2) 严格因果零未来泄漏（obs <= openedAt，GEX <= 6h 且未到期，HL <= 2h，拒绝 alias）
 * 3) 仅打标本轮新生成记录（主账本/2.1对照/反事实/研究事件），绝不回填历史旧单
 * 4) 无损穿透 slimTrade / shadow-daemon-snapshot.json，离线失败零报错
 * 5) LedgerSelfReview passiveFactorAudit 仅做描述性分层，绝不改变 readiness / stage / findings */
const test=require('node:test');
const a=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const vm=require('node:vm');

const ROOT=__dirname;
const runner=require('./tools/shadow-runner.js');
const LedgerSelfReview=require('./ledger-self-review.js');
const SmcCore=require('./smc.js');
const MetaLabelCore=require('./meta-label.js');

const EXPECTED_POLICY_SHA='5b0397fd08059ef207317237f6875580963c466168def6cce7d2458d6f6c5191';

function mkGexSnap(ts,overrides={}){
  return {
    updatedAt:ts,
    source:'deribit+yahoo',
    symbols:[
      {
        sym:'BTCUSDT',src:'Deribit实时期权',updatedAt:ts,mainExp:'2026-12-27',
        spot:95000,netGex:-12.4,cw:100000,pw:90000,hvl:96000,maxPain:94000,
        buy25:89000,sell25:102000,rr25:-3.2,pcr:0.85,
        atmIv:78.5,nearExp:'2026-12-27',nearIv:78.5,farExp:'2027-01-24',farIv:60.8,termSlopePct:-22.5,
        ...(overrides.btc||{})
      },
      {
        sym:'NVDLUSDT',aliasOf:'NVDAUSDT',src:'Yahoo期权链',updatedAt:ts,mainExp:'2026-12-27',
        spot:50,netGex:5,cw:55,pw:45,hvl:48,termSlopePct:12.0
      }
    ]
  };
}

function mkWhaleSnap(ts,overrides={}){
  return {
    generatedAt:ts,
    source:'hyperliquid',
    usersScanned:1500,
    accountsHit:1480,
    rebalance:{
      historyHours:6,
      windows:{'1h':{available:true},'4h':{available:true},'24h':{available:false}}
    },
    coins:[
      {
        coin:'BTC',mark:95000,oi:600000000,
        wl:{n:50,l:32,s:18,vL:32000000,vS:18000000,avgLongPx:93200,avgShortPx:96800},
        rebalance:{
          '1h':{netDelta:-320000,lAdd:120000,lSub:90000,sAdd:400000,sSub:50000,whalesChanged:7,spanMin:60,topLongAdd:{px:94800,usd:120000},topShortAdd:{px:95200,usd:400000}},
          '4h':{netDelta:1800000,lAdd:2400000,lSub:200000,sAdd:500000,sSub:100000,whalesChanged:18,spanMin:240,topLongAdd:{px:94100,usd:1100000},topShortAdd:{px:95600,usd:300000}}
        },
        holders:[
          {a:'0x1',s:'L',sz:10,v:950000,e:93200,lq:84000},
          {a:'0x2',s:'S',sz:-5,v:475000,e:96800,lq:106000}
        ],
        ...(overrides.btc||{})
      },
      {
        coin:'PEPE-USD',mark:0.02,oi:50000000,
        wl:{n:10,l:6,s:4,vL:600000,vS:400000},
        rebalance:{'4h':{netDelta:25000,lAdd:25000,lSub:0,sAdd:0,sSub:0,whalesChanged:1,spanMin:240}},
        holders:[
          {a:'0x3',s:'L',sz:10000000,v:200000,e:0.018,lq:0.015},
          {a:'0x4',s:'L',sz:30000000,v:600000,e:0.020,lq:0.016},
          {a:'0x5',s:'S',sz:-20000000,v:400000,e:0.022,lq:0.026}
        ]
      }
    ]
  };
}

test('不变量 1：默认政策指纹严格不变且 Tokyo 运行时不暴露 HL 巨鲸给决策打分引擎',()=>{
  const rt=runner.createRuntime({});
  a.equal(rt.ctx.currentPolicySha256(),EXPECTED_POLICY_SHA,'默认政策 SHA-256 必须与当前线上冻结指纹逐字节一致');
  a.equal(typeof rt.ctx.whaleGetCoinSummary,'undefined','Tokyo VM 严禁暴露 whaleGetCoinSummary 以防改动 derivPts 或 TP1 magnets');
  a.equal(typeof rt.ctx.WHALE,'undefined','Tokyo VM 严禁暴露全局 WHALE 对象');
});

test('不变量 2：被动特征提取严格遵守因果零未来泄漏、过期拦截、去别名与方向对齐语义',()=>{
  const openedAt=Date.UTC(2026,11,25,14,0,0);
  const idx=runner.buildPassiveDerivativesIndex(
    mkGexSnap(openedAt-20*60000),
    mkWhaleSnap(openedAt-15*60000),
    openedAt
  );
  a.equal(idx.health.gexFresh,true);
  a.equal(idx.health.whaleFresh,true);
  a.equal(idx.health.whaleHistoryHours,6);
  a.equal(idx.health.whaleRebalanceWindows['4h'],true);

  /* BTC 做多：4h 净加多 +$1.8M -> aligned，1h 净加空 -$320K -> counter，期限倒挂 -22.5% -> inverted，现价 < HVL -> below */
  const pfLong=runner.extractPassiveFeaturesForTrade({sym:'BTCUSDT',side:'long',entry:95000,openedAt},idx,openedAt);
  a.equal(pfLong.version,'passive-deriv-v1');
  a.equal(pfLong.mode,'read_only_no_gating');
  a.equal(pfLong.gex.termSlopePct,-22.5);
  a.equal(pfLong.gex.spotVsHvl,'below');
  a.equal(pfLong.gex.maxPain,94000);
  a.equal(pfLong.whale.avgLongPx,93200);
  a.equal(pfLong.whale.avgShortPx,96800);
  a.equal(pfLong.whale.nearLongPx,84000);
  a.equal(pfLong.whale.nearShortPx,106000);
  a.equal(pfLong.whale.rb4h.netDelta,1800000);
  a.equal(pfLong.whale.rb4h.topLongAddPx,94100);
  a.equal(pfLong.whale.rb4h.topLongAddUsd,1100000,'必须按真实采集器字段 topLongAdd.usd 正确提取金额');
  a.equal(pfLong.whale.rb4h.topShortAddPx,95600);
  a.equal(pfLong.whale.rb4h.topShortAddUsd,300000,'必须按真实采集器字段 topShortAdd.usd 正确提取金额');
  a.equal(pfLong.whale.rb1h.topLongAddUsd,120000);
  a.equal(pfLong.whale.rb1h.topShortAddUsd,400000);
  a.equal(pfLong.flags.gexTermRegime,'inverted');
  a.equal(pfLong.flags.gexSpotVsHvl,'below');
  a.equal(pfLong.flags.gexNetRegime,'neg_gamma');
  a.equal(pfLong.flags.whaleBias4h,'aligned');
  a.equal(pfLong.flags.whaleBias1h,'counter');
  a.equal(pfLong.flags.whaleCrowding,'aligned_crowded');

  /* 同快照 BTC 做空：4h/1h 方向语义严格反转 */
  const pfShort=runner.extractPassiveFeaturesForTrade({sym:'BTCUSDT',side:'short',entry:95000,openedAt},idx,openedAt);
  a.equal(pfShort.flags.whaleBias4h,'counter');
  a.equal(pfShort.flags.whaleBias1h,'aligned');
  a.equal(pfShort.flags.whaleCrowding,'contrarian');

  /* 1000PEPEUSDT 归一化命中 PEPE-USD，无 preset avgLongPx 时从 holders 加权回算，小额净调仓 $25K (<$50K) 标为 neutral */
  const pfPepe=runner.extractPassiveFeaturesForTrade({sym:'1000PEPEUSDT',side:'long',entry:0.02,openedAt},idx,openedAt);
  a.equal(pfPepe.gex,null);
  a.ok(Math.abs(pfPepe.whale.avgLongPx-0.0195)<1e-6,'holders 加权均价 (10M*0.018+30M*0.020)/40M = 0.0195');
  a.equal(pfPepe.whale.rb4h.topLongAddPx,null,'缺失 topLongAdd 时必须为 null 而非 0');
  a.equal(pfPepe.whale.rb4h.topLongAddUsd,null,'缺失 topLongAdd.usd 时必须为 null 而非 0');
  a.equal(pfPepe.flags.whaleBias4h,'neutral','绝对值 <$50K 调仓不得归为同向/逆向');

  /* 零未来泄漏：哪怕只比 openedAt 晚 1ms 也必须彻底拒绝 */
  const idxFuture=runner.buildPassiveDerivativesIndex(mkGexSnap(openedAt+1),mkWhaleSnap(openedAt+1),openedAt+1000);
  a.equal(runner.extractPassiveFeaturesForTrade({sym:'BTCUSDT',side:'long',entry:95000,openedAt},idxFuture,openedAt+1000),null,'晚于 openedAt 的未来快照必须被拒');

  /* 过期与到期拦截：GEX >6h / mainExp 已到期 / aliasOf / HL >2h 一律拒绝 */
  const idxStale=runner.buildPassiveDerivativesIndex(mkGexSnap(openedAt-6*3600000-1),mkWhaleSnap(openedAt-2*3600000-1),openedAt);
  a.equal(runner.extractPassiveFeaturesForTrade({sym:'BTCUSDT',side:'long',entry:95000,openedAt},idxStale,openedAt),null);
  const idxExpiredExp=runner.buildPassiveDerivativesIndex(mkGexSnap(openedAt-1000,{btc:{mainExp:'2026-12-25'}}),null,openedAt);
  a.equal(runner.extractPassiveFeaturesForTrade({sym:'BTCUSDT',side:'long',entry:95000,openedAt},idxExpiredExp,openedAt),null,'Deribit 08:00 UTC 已交割期权链必须被拒');
  a.equal(runner.extractPassiveFeaturesForTrade({sym:'NVDLUSDT',side:'long',entry:50,openedAt},idx,openedAt),null,'aliasOf 期权映射不得混入主特征');
});

test('不变量 3 & 4：runCycle 仅给新单打标、不回填旧单、穿透 snapshot，且 auditOnly/离线零报错',async()=>{
  const tmpDir=fs.mkdtempSync(path.join(os.tmpdir(),'oi-passive-test-'));
  const statePath=path.join(tmpDir,'state.json');
  const outPath=path.join(tmpDir,'snap.json');
  const now=Date.UTC(2026,11,25,14,0,0);
  const probe=runner.createRuntime({});
  const polSha=probe.ctx.currentPolicySha256();
  const histTrade={
    id:'tr_hist_old',sym:'BTCUSDT',base:'BTC',tag:'顺势回踩闭线确认',side:'long',execMode:'market',style:'swing',
    sizingMode:'fixed_margin',accountUsd:500,marginUsd:500,leverage:10,unitRiskAtFill:90,riskUsd:90,
    entry:94000,sl:92500,tp1:96000,tp2:98000,costPct:0.1,
    replayVersion:1,auditComplete:true,auditError:'',status:'tp2_win',realizedR:1.2,pnlUsd:108,
    policySha256:polSha,freezeEpoch:now-86400000,openedAt:now-7200000,filledAt:now-7200000,closedAt:now-3600000
  };
  fs.writeFileSync(statePath,JSON.stringify({
    schema:'oi-shadow-state-v1',updatedAt:now-60000,meta:{runsTotal:10},
    storage:{
      oif_risk_cfg:JSON.stringify({policySha256:polSha,freezeEpoch:now-86400000}),
      oif_live_ledger_v3:JSON.stringify([histTrade])
    }
  }),'utf8');

  try{
    /* 1) auditOnly 模式严禁主动拉取 gex-snapshot.json / hl-whale-cache.json */
    const auditUrls=[];
    const auditRes=await runner.runCycle(
      {state:statePath,out:outPath,style:'swing',scope:'crypto',autoTrackMode:'bucket_cap',auditOnly:true},
      {noWrite:true,jget:async u=>{auditUrls.push(u);return []}}
    );
    a.equal(auditUrls.some(u=>String(u).includes('gex-snapshot')||String(u).includes('hl-whale')),false,'auditOnly 周期不应发起冗余 GEX/HL 拉取');
    a.equal(auditRes.snap.closedMain[0].passiveFeatures,null,'历史旧单不得被回填 passiveFeatures');

    /* 2) 验证 slimTrade & buildSnapshot 无损保留 passiveFeatures 及 inputHealth.passiveDerivatives */
    const idx=runner.buildPassiveDerivativesIndex(mkGexSnap(now-600000),mkWhaleSnap(now-600000),now);
    const newTrade={
      ...histTrade,id:'tr_new_1',status:'open',auditComplete:false,realizedR:null,pnlUsd:null,closedAt:null,
      openedAt:now,filledAt:now,entry:95000
    };
    newTrade.passiveFeatures=runner.extractPassiveFeaturesForTrade(newTrade,idx,now);
    const rtSnap=runner.createRuntime({
      storageInit:{
        oif_risk_cfg:JSON.stringify({policySha256:polSha,freezeEpoch:now-86400000}),
        oif_live_ledger_v3:JSON.stringify([newTrade,histTrade])
      }
    });
    const snap=runner.buildSnapshot(rtSnap,{
      startedAt:now-500,finishedAt:now,auditOnly:false,newStudy21Added:0,runsTotal:11,
      passiveDerivatives:{...idx.health,stampedThisCycle:{main:1,study21:0,counterfactual:0,research:0}}
    });
    a.equal(snap.activeMain[0].id,'tr_new_1');
    a.equal(snap.activeMain[0].passiveFeatures.version,'passive-deriv-v1');
    a.equal(snap.activeMain[0].passiveFeatures.flags.gexTermRegime,'inverted');
    a.equal(snap.activeMain[0].passiveFeatures.flags.whaleBias4h,'aligned');
    a.equal(snap.closedMain[0].id,'tr_hist_old');
    a.equal(snap.closedMain[0].passiveFeatures,null,'未打标旧单在快照中仍保持 null');
    a.equal(snap.inputHealth.passiveDerivatives.mode,'read_only_post_admission_no_gating');
    a.equal(snap.inputHealth.passiveDerivatives.stampedThisCycle.main,1);

    /* 3) 非 audit 周期若 gex/hl 离线报错，决不导致 run.err 崩溃（模拟 decideScan 仅抛离线时 passive 分支自愈） */
    const offRes=await runner.runCycle(
      {state:statePath,out:outPath,style:'swing',scope:'crypto',autoTrackMode:'bucket_cap',auditOnly:false},
      {noWrite:true,jget:async u=>{
        if(String(u).includes('gex-snapshot')||String(u).includes('hl-whale'))throw new Error('offline_passive');
        if(String(u).includes('ticker/24hr')||String(u).includes('premiumIndex')||String(u).includes('bookTicker'))return [];
        if(String(u).includes('exchangeInfo'))return {symbols:[]};
        return [];
      }}
    );
    a.equal(offRes.snap.inputHealth.passiveDerivatives.gexFresh,false);
    a.equal(offRes.snap.inputHealth.passiveDerivatives.whaleFresh,false);
    a.doesNotMatch(String(offRes.snap.run.err||''),/offline_passive/,'被动衍生品拉取失败绝不可污染主扫描错误字段');
  }finally{
    fs.rmSync(tmpDir,{recursive:true,force:true});
  }
});

test('不变量 5：浏览器端 decision.js 入账只读记录 GEX/HL 特征，且严格拒绝未来时间戳、零影响风控与指纹',()=>{
  const now=Date.UTC(2026,11,25,14,0,0);
  class FrozenDate extends Date{constructor(...args){super(...(args.length?args:[now]))}static now(){return now}}
  const storage=new Map();
  const makeHost=(gObs,wObs)=>{
    const gSnap=mkGexSnap(gObs).symbols[0];
    const wSnap=mkWhaleSnap(wObs);
    const ctx=vm.createContext({
      console,Date:FrozenDate,Map,Set,Promise,Math,Number,JSON,Object,Array,String,
      setTimeout,clearTimeout,setInterval,clearInterval,
      SmcCore,MetaLabelCore,
      localStorage:{getItem:k=>storage.get(k)||null,setItem:(k,v)=>storage.set(k,v)},
      $:()=>null,$$:()=>[],
      fC:v=>String(v),fN:(v,d=2)=>Number(v).toFixed(d),fPrice:v=>String(v),
      document:{hidden:false,createElement:()=>({className:'',textContent:'',append:()=>{},querySelector:()=>({})})},
      navigator:{},API:'https://api.test',clsP:()=>'',toast:()=>{},
      pool:async(xs,n,f)=>Promise.all(xs.map(f)),
      jget:async()=>{throw Error('offline')},
      GexState:{freshOf:(sym)=>sym==='BTCUSDT'?gSnap:null},
      WHALE:{data:wSnap},
      whaleGetCoinSummary:(sym)=>sym==='BTCUSDT'?{
        coin:'BTC',base:'BTC',mark:95000,wl:wSnap.coins[0].wl,longPct:64,
        nearLongPx:84000,nearShortPx:106000,avgLongPx:93200,avgShortPx:96800,
        rebalance:wSnap.coins[0].rebalance
      }:null
    });
    const src=fs.readFileSync(path.join(ROOT,'decision.js'),'utf8');
    vm.runInContext(src.replace('  root.DECIDE=DECIDE;','  root.__test={admitPlanToLedger,currentPolicySha256};\n  root.DECIDE=DECIDE;'),ctx);
    return ctx;
  };

  const plan={
    sym:'BTCUSDT',base:'BTC',name:'BTC',side:'long',isStock:false,
    entry:95000,sl:93800,tp1:97000,tp2:99500,stopPct:1200/95000,costPct:0.10,riskScale:1,
    execMode:'market',tier:'S',tag:'顺势回踩闭线确认',close:95000,estExpR:0.30,score:82,
    priceSource:'markPrice',quoteAt:now,quoteSourceAt:now,quoteReceivedAt:now,planCreatedAt:now
  };

  /* 正常因果快照：成功随单写入 ledger 与 researchEvents，政策指纹不变 */
  const cOk=makeHost(now-600000,now-300000);
  a.equal(cOk.__test.currentPolicySha256(),EXPECTED_POLICY_SHA);
  const resOk=cOk.__test.admitPlanToLedger(plan,{isAutoShadow:true});
  a.equal(resOk.ok,true);
  a.equal(resOk.record.entry,95000);
  a.equal(resOk.record.tp1,97000);
  a.equal(resOk.record.passiveFeatures.version,'passive-deriv-v1');
  a.equal(resOk.record.passiveFeatures.flags.gexTermRegime,'inverted');
  a.equal(resOk.record.passiveFeatures.flags.whaleBias4h,'aligned');
  a.equal(resOk.record.passiveFeatures.whale.rb4h.topLongAddUsd,1100000,'浏览器端同样按 .usd 正确冻结 topLongAddUsd');
  a.equal(resOk.record.passiveFeatures.whale.rb4h.topShortAddUsd,300000);
  a.equal(cOk.DECIDE.researchEvents[0].passiveFeatures.flags.whaleBias4h,'aligned');

  /* 未来时间戳快照：浏览器端同样严禁写入未来数据 */
  storage.clear();
  const cFut=makeHost(now+5000,now+5000);
  const resFut=cFut.__test.admitPlanToLedger(plan,{isAutoShadow:true});
  a.equal(resFut.ok,true);
  a.equal(resFut.record.passiveFeatures,undefined,'未来时间戳快照严禁随单落盘');
});

test('不变量 6：LedgerSelfReview passiveFactorAudit 准确分层且零影响 readiness / stage / findings',()=>{
  const now=Date.UTC(2026,11,25,14,0,0),DAY=86400000;
  const polSha=EXPECTED_POLICY_SHA;
  const mkClosed=(i,r,flags)=>({
    id:'p_'+i,sym:'BTCUSDT',base:'BTC',side:'long',execMode:'market',style:'swing',
    sizingMode:'fixed_margin',marginUsd:500,leverage:10,unitRiskAtFill:90,riskUsd:90,
    entry:95000,sl:93800,tp1:97000,tp2:99000,costPct:0.1,
    tag:'顺势回踩闭线确认',replayVersion:1,auditComplete:true,auditError:'',
    status:r>0?'tp2_win':'sl_loss',realizedR:r,pnlUsd:r*90,
    policySha256:polSha,freezeEpoch:now-10*DAY,
    openedAt:now-(i%4)*DAY-7200000,filledAt:now-(i%4)*DAY-7200000,closedAt:now-(i%4)*DAY-3600000,
    ...(flags?{passiveFeatures:{version:'passive-deriv-v1',mode:'read_only_no_gating',capturedAt:now,gex:{termSlopePct:flags.gexTermRegime==='inverted'?-20:10,spotVsHvl:flags.gexSpotVsHvl},whale:{rb4h:{netDelta:flags.whaleBias4h==='aligned'?500000:-500000}},flags}}:{})
  });

  const withPf=[
    mkClosed(1,1.2,{gexTermRegime:'contango',gexSpotVsHvl:'above',whaleBias4h:'aligned',whaleBias1h:'aligned'}),
    mkClosed(2,0.8,{gexTermRegime:'contango',gexSpotVsHvl:'above',whaleBias4h:'aligned',whaleBias1h:'neutral'}),
    mkClosed(3,-1.0,{gexTermRegime:'inverted',gexSpotVsHvl:'below',whaleBias4h:'counter',whaleBias1h:'counter'}),
    mkClosed(4,-1.0,{gexTermRegime:'inverted',gexSpotVsHvl:'below',whaleBias4h:'counter',whaleBias1h:'counter'}),
    mkClosed(5,0.6,null)
  ];
  const withoutPf=withPf.map(({passiveFeatures,...rest})=>rest);

  const aWith=LedgerSelfReview.analyze({activeAndMain:withPf,archived:[],policySha256:polSha,freezeEpoch:now-10*DAY});
  const aWithout=LedgerSelfReview.analyze({activeAndMain:withoutPf,archived:[],policySha256:polSha,freezeEpoch:now-10*DAY});

  /* 严禁影响 readiness、stage、canMutateStrategy 或 findings */
  a.deepEqual(aWith.readiness,aWithout.readiness);
  a.deepEqual(aWith.findings,aWithout.findings);

  /* 分层数字严格准确 */
  const pfa=aWith.passiveFactorAudit;
  a.equal(pfa.coveredCnt,4);
  a.equal(pfa.totalClosedCnt,5);
  const inv=pfa.byGexTermRegime.find(g=>g.key.includes('倒挂'));
  const con=pfa.byGexTermRegime.find(g=>g.key.includes('升水'));
  a.equal(inv.n,2);a.equal(inv.wr,0);a.equal(inv.meanNetR,-1);
  a.equal(con.n,2);a.equal(con.wr,100);a.equal(con.meanNetR,1);
  const aligned4h=pfa.byWhaleBias4h.find(g=>g.key.includes('同向'));
  const counter4h=pfa.byWhaleBias4h.find(g=>g.key.includes('逆向'));
  a.equal(aligned4h.n,2);a.equal(aligned4h.wr,100);
  a.equal(counter4h.n,2);a.equal(counter4h.wr,0);

  /* Markdown 与 HTML 渲染按覆盖情况条件展示 */
  const mdWith=LedgerSelfReview.buildMarkdownReport(aWith);
  a.match(mdWith,/被动衍生品只读观察分层（未参与开单 · 覆盖 4\/5 笔）/);
  a.match(mdWith,/近端IV倒挂/);
  a.match(mdWith,/HL大户调仓同向/);
  const htmlWith=LedgerSelfReview.buildPanelHtml(aWith);
  a.match(htmlWith,/被动 GEX\/HL 观察分层/);

  const mdWithout=LedgerSelfReview.buildMarkdownReport(aWithout);
  a.doesNotMatch(mdWithout,/被动衍生品只读观察分层/);
  const htmlWithout=LedgerSelfReview.buildPanelHtml(aWithout);
  a.doesNotMatch(htmlWithout,/被动 GEX\/HL 观察分层/);
});
