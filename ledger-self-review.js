/* OI Radar 影子账本自我纠错与迭代复盘引擎（零依赖 UMD：浏览器前端面板 + Node.js CLI 共用）
 * 设计纪律（对齐 OI-Radar-Optimization-20261208-1412 规格）：
 * 1. 严禁静默自适应篡改线上策略参数（避免破坏 policySha256 与 freezeEpoch 导致整轮不可验）；
 * 2. 严格区分「观察积累期 (<15笔) / 初诊参考期 (15~29笔) / 可执行迭代期 (>=30笔且>=3个独立UTC日块)」；
 * 3. 四维归因诊断：限价踏空率 (TP1 front-run)、短时噪声扫损、TP1->BE/TP2 转化率、资产/战法/多空/杠杆/反事实分拆；
 * 4. 统一采用共同美元单位 PF (Σ正美元 / |Σ负美元|) 与策略净 R (pnlUsd / unitRiskAtFill)，Cohort 严格隔离，绝不混用分母；
 * 5. 对已结净 R 采用 UTC 日块 Bootstrap 95% CI（CI 含 0 严判「未证实稳定正期望」）。 */
'use strict';
(function(root,factory){
  const api=factory();
  if(typeof module!=='undefined'&&module.exports)module.exports=api;
  if(root)root.LedgerSelfReview=api;
})(typeof globalThis!=='undefined'?globalThis:(typeof window!=='undefined'?window:this),function(){
  const CLOSED_STATUSES=new Set(['tp2_win','be_win','sl_loss','time_exit']);
  const CORE_CRYPTO=new Set(['BTCUSDT','ETHUSDT','SOLUSDT','BNBUSDT','XRPUSDT','DOGEUSDT','ADAUSDT','LINKUSDT','SUIUSDT','AVAXUSDT','LTCUSDT','XLMUSDT']);
  const DAY_MS=86400000;
  const fin=x=>typeof x==='number'&&Number.isFinite(x);
  const esc=v=>String(v==null?'':v).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));

  function tradeUnitRisk(t){
    if(!t)return 100;
    if(fin(t.unitRiskAtFill)&&t.unitRiskAtFill>0)return t.unitRiskAtFill;
    if(fin(t.riskUsd)&&t.riskUsd>0)return t.riskUsd;
    return 100;
  }
  function tradePnlUsd(t,useFloat){
    if(!t)return 0;
    if(useFloat){
      if(fin(t.floatR))return t.floatR*tradeUnitRisk(t);
      if(fin(t.floatPnlUsd))return t.floatPnlUsd;
      return 0;
    }
    if(fin(t.realizedR))return t.realizedR*tradeUnitRisk(t);
    if(fin(t.pnlUsd))return t.pnlUsd;
    return 0;
  }
  function tradeStopPct(t){
    if(fin(t?.entry)&&t.entry>0&&fin(t?.sl)&&t.sl>0)return Math.abs(t.entry-t.sl)/t.entry;
    return null;
  }
  function isVerifiedClosed(t){
    return !!t&&CLOSED_STATUSES.has(t.status)&&t.replayVersion===1&&t.auditComplete===true&&!t.auditError&&fin(t.realizedR);
  }
  function isVerifiedCancelled(t){
    return !!t&&t.status==='cancelled'&&t.replayVersion===1&&t.auditComplete===true&&!t.auditError;
  }
  function classifyAsset(t){
    if(!t)return '其他';
    const sym=String(t.sym||'').toUpperCase();
    if(t.isStock||sym==='XAUUSDT'||sym==='XAGUSDT'||sym==='CLUSDT')return '美股与大宗';
    if(CORE_CRYPTO.has(sym))return '加密核心主流';
    return '加密山寨/Meme';
  }
  function cohortKeyOf(t){
    const mode=(t&&t.sizingMode==='fixed_margin')||(t&&t.sizingMode==='risk_budget')?t.sizingMode:'legacy_risk_budget';
    const lev=fin(+t?.leverage)&&+t.leverage>=1?Math.round(+t.leverage):10;
    const base=mode==='fixed_margin'
      ?(fin(t.marginUsd)&&t.marginUsd>0?Math.round(t.marginUsd):500)
      :(fin(t.riskBaseUsd)&&t.riskBaseUsd>0?Math.round(t.riskBaseUsd):(fin(t.baseRiskUsd)&&t.baseRiskUsd>0?Math.round(t.baseRiskUsd):100));
    const hasSha=typeof t?.policySha256==='string'&&!!t.policySha256;
    const pTag=hasSha?t.policySha256.slice(0,8):'legacy';
    /* 与 decision.js 一致：有政策指纹时不再按单笔杠杆拆分（C1 模式同一政策会产生不同杠杆） */
    return hasSha?`${mode}|${base}|${pTag}`:`${mode}|${base}|${lev}x|${pTag}`;
  }

  /* 确定性 Mulberry32 PRNG，用于可复现 UTC 日块 Bootstrap 置信区间 */
  function mulberry32(seed){
    let a=seed>>>0;
    return function(){
      a|=0;a=(a+0x6D2B79F5)|0;
      let t=Math.imul(a^(a>>>15),1|a);
      t=(t+Math.imul(t^(t>>>7),61|t))^t;
      return ((t^(t>>>14))>>>0)/4294967296;
    };
  }
  function utcDayBlockBootstrap(records,valFn,opts){
    opts=opts||{};
    const nBoot=opts.nBoot||400;
    const seed=opts.seed||42;
    const blocks=new Map();
    const vals=[];
    for(const t of records){
      const v=valFn(t);
      if(!fin(v))continue;
      const ts=fin(t.closedAt)?t.closedAt:(fin(t.openedAt)?t.openedAt:0);
      const dayKey=Math.floor(ts/DAY_MS);
      if(!blocks.has(dayKey))blocks.set(dayKey,[]);
      blocks.get(dayKey).push(v);
      vals.push(v);
    }
    if(!vals.length)return {mean:null,ciLow:null,ciHigh:null,nSamples:0,nBlocks:0,verdict:'样本不足'};
    const mean=vals.reduce((a,b)=>a+b,0)/vals.length;
    const blockList=[...blocks.entries()].sort((a,b)=>a[0]-b[0]).map(x=>x[1]);
    const nb=blockList.length;
    if(nb<3)return {mean:Number(mean.toFixed(4)),ciLow:null,ciHigh:null,nSamples:vals.length,nBlocks:nb,verdict:'独立UTC日块不足(<3)·未证实'};
    const rand=mulberry32(seed);
    const boot=new Array(nBoot);
    for(let b=0;b<nBoot;b++){
      let sum=0,cnt=0;
      for(let k=0;k<nb;k++){
        const blk=blockList[Math.floor(rand()*nb)];
        for(let j=0;j<blk.length;j++){sum+=blk[j];cnt++}
      }
      boot[b]=cnt>0?sum/cnt:0;
    }
    boot.sort((a,b)=>a-b);
    const lo=boot[Math.floor(nBoot*0.025)];
    const hi=boot[Math.min(nBoot-1,Math.floor(nBoot*0.975))];
    let verdict='未证实稳定正期望';
    /* 数学防误报：nb=3 时 (1/3)^3=3.7% 高于 2.5% 分位，下界退化为 min(日均值)，且 3 日全正双尾符号检验 p=0.25 远未达显著；
       因此至少需覆盖 >=5 个独立 UTC 日块且 >=20 笔样本才允许下「统计显著」结论 */
    if(nb>=5&&vals.length>=20&&lo>0)verdict='统计显著正期望';
    else if(nb>=5&&vals.length>=20&&hi<0)verdict='统计显著负期望(需纠偏)';
    else if(lo>0||hi<0)verdict='样本/日块不足(<5日或<20笔)·暂不判显著';
    return {
      mean:Number(mean.toFixed(4)),
      ciLow:Number(lo.toFixed(4)),
      ciHigh:Number(hi.toFixed(4)),
      nSamples:vals.length,
      nBlocks:nb,
      verdict
    };
  }

  function summarizeGroup(list,key){
    const n=list.length;
    if(!n)return {key,n:0,wr:null,totUsd:0,usdPf:null,meanNetR:null,totNetR:0};
    let wins=0,totUsd=0,gw=0,gl=0,totNetR=0;
    for(const t of list){
      const pnl=tradePnlUsd(t,false);
      if(t.realizedR>0)wins++;
      totUsd+=pnl;
      if(pnl>0)gw+=pnl;else gl+=Math.abs(pnl);
      totNetR+=t.realizedR;
    }
    return {
      key,n,
      wr:Number((wins/n*100).toFixed(1)),
      totUsd:Number(totUsd.toFixed(2)),
      usdPf:gl>0?Number((gw/gl).toFixed(2)):null,
      meanNetR:Number((totNetR/n).toFixed(3)),
      totNetR:Number(totNetR.toFixed(2))
    };
  }
  function groupByKey(list,keyFn){
    const mp=new Map();
    for(const t of list){
      const k=String(keyFn(t)||'未知');
      if(!mp.has(k))mp.set(k,[]);
      mp.get(k).push(t);
    }
    return [...mp.entries()].map(([k,arr])=>summarizeGroup(arr,k)).sort((a,b)=>b.n-a.n||b.totUsd-a.totUsd);
  }

  function dedupeRecords(mainArr,arcArr){
    const seen=new Set(),out=[];
    for(const src of [mainArr,arcArr]){
      if(!Array.isArray(src))continue;
      for(const t of src){
        if(!t)continue;
        if(t.id){if(seen.has(t.id))continue;seen.add(t.id)}
        out.push(t);
      }
    }
    return out;
  }

  function analyze(input,opts){
    opts=opts||{};
    const data=input||{};
    const mainList=Array.isArray(data.activeAndMain)?data.activeAndMain:(Array.isArray(data.ledger)?data.ledger:(Array.isArray(data.records)?data.records:[]));
    const arcList=Array.isArray(data.archived)?data.archived:[];
    const cfList=Array.isArray(data.counterfactual)?data.counterfactual:(Array.isArray(data.counterfactualLedger)?data.counterfactualLedger:[]);
    const resEvents=Array.isArray(data.researchEligibleEvents)?data.researchEligibleEvents:(Array.isArray(data.researchEvents)?data.researchEvents:[]);
    const curPolicySha=opts.currentPolicySha256||data.policySha256||data.currentPolicySha256||null;
    const policySnapshot=opts.policySnapshot||data.policySnapshot||null;
    const freezeEpoch=opts.freezeEpoch||data.freezeEpoch||null;

    const all=dedupeRecords(mainList,arcList);
    const active=all.filter(t=>t.status==='open'||t.status==='pending');
    const closedAll=all.filter(isVerifiedClosed);
    const cancelledAll=all.filter(isVerifiedCancelled);
    const isCurrentPolicyEpoch=t=>{
      if(!t||!curPolicySha||t.policySha256!==curPolicySha)return false;
      if(fin(freezeEpoch)&&freezeEpoch>0){
        if(fin(t.freezeEpoch)&&t.freezeEpoch>0&&t.freezeEpoch!==freezeEpoch)return false;
        if(!fin(t.openedAt)||t.openedAt<freezeEpoch)return false;
      }
      return true;
    };
    const closedCur=curPolicySha?closedAll.filter(isCurrentPolicyEpoch):closedAll;

    const daySet=arr=>new Set(arr.map(t=>Math.floor((fin(t.closedAt)?t.closedAt:(fin(t.openedAt)?t.openedAt:0))/DAY_MS)).filter(x=>x>0)).size;
    const curDays=daySet(closedCur);
    const allDays=daySet(closedAll);
    const curN=closedCur.length;
    const allN=closedAll.length;

    let stage='collecting';
    let stageLabel=`🟡 观察积累期 (${curN}/30笔) · 暂禁调参防过拟合`;
    if(curN>=30&&curDays>=3){
      stage='actionable';
      stageLabel=`🟢 达标可迭代 (${curN}笔 · ${curDays}个独立UTC日块)`;
    }else if(curN>=15){
      stage='early_diagnostic';
      stageLabel=`🟠 初诊参考期 (${curN}/30笔 · ${curDays}个日块) · 仅输出候选假设`;
    }

    /* 1) 执行兑现与限价踏空诊断（含当前与历史全部已核验限价单） */
    const limitClosed=closedAll.filter(t=>t.execMode==='limit');
    const limitOpenFilled=active.filter(t=>t.execMode==='limit'&&t.status==='open'&&fin(t.filledAt));
    const limitPending=active.filter(t=>t.execMode==='limit'&&t.status==='pending');
    const limitCancelled=cancelledAll.filter(t=>t.execMode==='limit');
    /* 仅「未成交先达 TP1」的撤单计为踏空；挂单超时未成交的撤单单独统计，不得抬高踏空率 */
    const tp1Missed=limitCancelled.filter(t=>/TP1|踏空/.test(String(t.note||'')));
    const timeoutCancelled=limitCancelled.filter(t=>/超时/.test(String(t.note||''))&&!/TP1|踏空/.test(String(t.note||'')));
    const limitFilledCnt=limitClosed.length+limitOpenFilled.length;
    const limitResolvedCnt=limitFilledCnt+limitCancelled.length;
    const limitFillRatePct=limitResolvedCnt>0?Number((limitFilledCnt/limitResolvedCnt*100).toFixed(1)):null;
    const tp1MissRatePct=limitResolvedCnt>0?Number((tp1Missed.length/limitResolvedCnt*100).toFixed(1)):null;
    const executionAudit={
      limitFilledCnt,limitCancelledCnt:limitCancelled.length,limitPendingCnt:limitPending.length,
      tp1MissedCnt:tp1Missed.length,timeoutCancelledCnt:timeoutCancelled.length,
      limitResolvedCnt,limitFillRatePct,tp1MissRatePct,
      missedSamples:tp1Missed.slice(0,8).map(t=>({
        sym:t.sym,base:t.base,side:t.side,leverage:t.leverage||10,
        entry:t.entry,sl:t.sl,tp1:t.tp1,stopPct:tradeStopPct(t)!=null?Number((tradeStopPct(t)*100).toFixed(2)):null,
        note:t.note||''
      }))
    };

    /* 2) 止损结构与噪声扫损诊断 */
    const slTrades=closedAll.filter(t=>t.status==='sl_loss');
    const fastStopTrades=slTrades.filter(t=>{
      const startTs=fin(t.filledAt)?t.filledAt:t.openedAt;
      const endTs=fin(t.closedAt)?t.closedAt:null;
      if(!(fin(startTs)&&fin(endTs)&&endTs>=startTs))return false;
      const thresholdMs=(t.style==='intraday')?(45*60000):(2*3600000);
      return (endTs-startTs)<=thresholdMs;
    });
    const stopBuckets=[
      ['<1.5%',t=>{const s=tradeStopPct(t);return s!=null&&s<0.015}],
      ['1.5%~2.5%',t=>{const s=tradeStopPct(t);return s!=null&&s>=0.015&&s<0.025}],
      ['2.5%~4.0%',t=>{const s=tradeStopPct(t);return s!=null&&s>=0.025&&s<0.040}],
      ['>=4.0%',t=>{const s=tradeStopPct(t);return s!=null&&s>=0.040}]
    ].map(([label,pred])=>summarizeGroup(closedAll.filter(pred),label));
    const stopLossAudit={
      slLossCnt:slTrades.length,
      fastNoiseStopCnt:fastStopTrades.length,
      fastNoiseStopRatePct:slTrades.length?Number((fastStopTrades.length/slTrades.length*100).toFixed(1)):null,
      byStopWidth:stopBuckets
    };

    /* 3) 出场与尾仓效率诊断 */
    const tp2Cnt=closedAll.filter(t=>t.status==='tp2_win').length;
    const beCnt=closedAll.filter(t=>t.status==='be_win').length;
    const timeExitCnt=closedAll.filter(t=>t.status==='time_exit').length;
    const tp1Reached=tp2Cnt+beCnt;
    const exitAudit={
      closedN:allN,tp2Cnt,beCnt,slCnt:slTrades.length,timeExitCnt,
      tp1ReachRatePct:allN?Number((tp1Reached/allN*100).toFixed(1)):null,
      tp2ConversionPct:tp1Reached?Number((tp2Cnt/tp1Reached*100).toFixed(1)):null
    };

    /* 4) 多维归因拆解（已结严格分开；在途浮盈单列，不污染已结战绩） */
    const breakdowns={
      byCohort:groupByKey(closedAll,cohortKeyOf),
      byAssetClass:groupByKey(closedAll,classifyAsset),
      byTag:groupByKey(closedAll,t=>t.tag||'未标注战法'),
      bySide:groupByKey(closedAll,t=>t.side==='short'?'做空 short':'做多 long'),
      byExecMode:groupByKey(closedAll,t=>t.execMode==='limit'?'限价挂单':'市价执行'),
      byLeverage:groupByKey(closedAll,t=>`${t.leverage||10}x`)
    };

    const openSnapshot=active.map(t=>({
      sym:t.sym,base:t.base,side:t.side,execMode:t.execMode,status:t.status,
      leverage:t.leverage||10,sizingMode:t.sizingMode||'legacy_risk_budget',
      assetClass:classifyAsset(t),
      stopPct:tradeStopPct(t)!=null?Number((tradeStopPct(t)*100).toFixed(2)):null,
      floatR:fin(t.floatR)?Number(t.floatR.toFixed(2)):0,
      floatUsd:Number(tradePnlUsd(t,true).toFixed(2)),
      hitTp1:!!t.hitTp1
    }));

    const closedDetails=closedAll.slice().sort((a,b)=>(fin(b.closedAt)?b.closedAt:(b.openedAt||0))-(fin(a.closedAt)?a.closedAt:(a.openedAt||0))).slice(0,15).map(t=>{
      const startTs=fin(t.filledAt)?t.filledAt:t.openedAt;
      const endTs=fin(t.closedAt)?t.closedAt:null;
      const holdMin=(fin(startTs)&&fin(endTs)&&endTs>=startTs)?Math.round((endTs-startTs)/60000):null;
      return {
        sym:t.sym,base:t.base,side:t.side,execMode:t.execMode||'market',style:t.style||'swing',
        leverage:t.leverage||10,sizingMode:t.sizingMode||'legacy_risk_budget',
        tag:t.tag||'未标注战法',assetClass:classifyAsset(t),status:t.status,
        stopPct:tradeStopPct(t)!=null?Number((tradeStopPct(t)*100).toFixed(2)):null,
        holdMin,
        realizedR:fin(t.realizedR)?Number(t.realizedR.toFixed(2)):0,
        pnlUsd:Number(tradePnlUsd(t,false).toFixed(2)),
        policyShort:t.policySha256?String(t.policySha256).slice(0,8):'legacy'
      };
    });

    /* 5) 反事实状态门控有效性评估（严格遵照预登记每独立组 n>=30 门槛，严禁跨币凑数触发误杀告警） */
    const cfClosed=cfList.filter(isVerifiedClosed);
    const cfSummary=summarizeGroup(cfClosed,'state_gate_blocked_cf');
    const cfGroupCounts=new Map();
    for(const t of cfClosed){
      const s=t.marketState;
      const iv=s?.ltf?.intervalMs;
      const tf=iv===900000?'15m':(iv===3600000?'1h':(t.style==='intraday'?'15m':'1h'));
      const stKey=s?.ltf?.key||t.regime||'unknown';
      const gk=`${t.sym||t.symbol||'UNKNOWN'}|${t.tag||t.strategyTag||'unknown'}|${tf}|${stKey}|${t.side||'unknown'}`;
      cfGroupCounts.set(gk,(cfGroupCounts.get(gk)||0)+1);
    }
    const cfReadyGroups=[...cfGroupCounts.values()].filter(n=>n>=30).length;
    const counterfactualAudit={
      totalCf:cfList.length,
      closedCf:cfClosed.length,
      independentGroups:cfGroupCounts.size,
      readyGroups:cfReadyGroups,
      wr:cfSummary.wr,
      meanNetR:cfSummary.meanNetR,
      totUsd:cfSummary.totUsd,
      usdPf:cfSummary.usdPf
    };

    /* 5b) 被动只读 GEX / Hyperliquid 衍生品观察分层（严格只读描述，绝不影响 readiness/stage 或触发调参告警） */
    const pfTrades=closedAll.filter(t=>t&&t.passiveFeatures&&t.passiveFeatures.version==='passive-deriv-v1');
    const pfGexTrades=pfTrades.filter(t=>t.passiveFeatures.gex);
    const pfWhaleTrades=pfTrades.filter(t=>t.passiveFeatures.whale);
    const labelTerm=v=>v==='inverted'?'近端IV倒挂 (≤-5%)':(v==='contango'?'正常升水 (≥+5%)':(v==='flat'?'期限平坦 (-5%~+5%)':'无IV期限数据'));
    const labelHvl=v=>v==='above'?'现价在 HVL 上方':(v==='below'?'现价在 HVL 下方':'无HVL数据');
    const labelWhBias=v=>v==='aligned'?'HL大户调仓同向 (≥$50K)':(v==='counter'?'HL大户调仓逆向 (≥$50K)':(v==='neutral'?'HL大户调仓中性 (<$50K)':'无调仓窗口数据'));
    const passiveFactorAudit={
      version:'passive-deriv-v1',
      mode:'read_only_descriptive',
      coveredCnt:pfTrades.length,
      totalClosedCnt:closedAll.length,
      gexCoveredCnt:pfGexTrades.length,
      whaleCoveredCnt:pfWhaleTrades.length,
      byGexTermRegime:groupByKey(pfGexTrades.filter(t=>t.passiveFeatures.flags&&t.passiveFeatures.flags.gexTermRegime),t=>labelTerm(t.passiveFeatures.flags.gexTermRegime)),
      byGexSpotVsHvl:groupByKey(pfGexTrades.filter(t=>t.passiveFeatures.flags&&t.passiveFeatures.flags.gexSpotVsHvl),t=>labelHvl(t.passiveFeatures.flags.gexSpotVsHvl)),
      byWhaleBias4h:groupByKey(pfWhaleTrades.filter(t=>t.passiveFeatures.flags&&t.passiveFeatures.flags.whaleBias4h),t=>labelWhBias(t.passiveFeatures.flags.whaleBias4h)),
      byWhaleBias1h:groupByKey(pfWhaleTrades.filter(t=>t.passiveFeatures.flags&&t.passiveFeatures.flags.whaleBias1h),t=>labelWhBias(t.passiveFeatures.flags.whaleBias1h)),
      note:'仅被动只读观察分层，未参与任何开单评分或门控；单组样本未满 30 笔严禁据此调参'
    };

    /* 6) UTC 日块 Bootstrap 置信区间（当前政策优先，不足时另报全量参考） */
    const bootCurrent=utcDayBlockBootstrap(closedCur,t=>t.realizedR);
    const bootAll=utcDayBlockBootstrap(closedAll,t=>t.realizedR);
    const overallAll=summarizeGroup(closedAll,'all_verified');
    const overallCur=summarizeGroup(closedCur,'current_policy');

    /* 7) 证据驱动的自我纠错发现列表（每条均带证据数据与防过拟合标签） */
    const findings=[];
    const guardPrefix=stage==='actionable'?'[达标可执行] ':'[观察期·暂勿盲改参数] ';

    if(limitResolvedCnt>=2&&tp1MissRatePct!=null&&tp1MissRatePct>=30){
      const syms=executionAudit.missedSamples.map(x=>`${x.base}(${x.leverage}x)`).join('、');
      findings.push({
        id:'LIMIT_TP1_MISS_HIGH',
        severity:tp1MissRatePct>=40?'warn':'info',
        title:`限价单踏空偏高：${tp1Missed.length}/${limitResolvedCnt} (${tp1MissRatePct}%) 未成交先达 TP1`,
        evidence:`踏空标的：${syms||'—'}；已决限价成交率仅 ${limitFillRatePct}%`,
        suggestion:`${guardPrefix}说明方向识别有效但挂单偏深（常见于高杠杆强压止损导致狙击挂单离现价过远）；建议对比「🛡️ 结构优先·自选杠杆 (C1)」保留结构止损与更优成交率，满 30 笔后在离线 C3 分支做配对净贡献对比。`
      });
    }
    const mktGrp=breakdowns.byExecMode.find(g=>g.key==='市价执行');
    const limGrp=breakdowns.byExecMode.find(g=>g.key==='限价挂单');
    if(mktGrp&&limGrp&&mktGrp.n>=5&&limGrp.n>=5&&fin(mktGrp.meanNetR)&&fin(limGrp.meanNetR)&&(mktGrp.meanNetR-limGrp.meanNetR)>=0.35){
      findings.push({
        id:'LIMIT_ADVERSE_SELECTION',
        severity:'warn',
        title:`限价单出现逆向选择分化：市价均 ${mktGrp.meanNetR>=0?'+':''}${mktGrp.meanNetR}R vs 限价成交均 ${limGrp.meanNetR>=0?'+':''}${limGrp.meanNetR}R`,
        evidence:`市价 n=${mktGrp.n} (胜率${mktGrp.wr}% · $${mktGrp.totUsd} · PF ${mktGrp.usdPf??'—'}) vs 限价成交 n=${limGrp.n} (胜率${limGrp.wr}% · $${limGrp.totUsd} · PF ${limGrp.usdPf??'—'})${tp1Missed.length?`，另有 ${tp1Missed.length} 笔限价未成交先达TP1`:''}`,
        suggestion:`${guardPrefix}典型逆向选择信号（强势好单未接到，回头深接到的反而胜率偏低）；满 30 笔后在离线回测重点对照浅化回踩限价、区分主流币/山寨币挂单深度以及 C1 结构优先分支。`
      });
    }
    if(slTrades.length>=3&&stopLossAudit.fastNoiseStopRatePct>=45){
      findings.push({
        id:'FAST_NOISE_STOP',
        severity:'warn',
        title:`短时噪声扫损占比偏高：${fastStopTrades.length}/${slTrades.length} (${stopLossAudit.fastNoiseStopRatePct}%)`,
        evidence:`超过近半止损单在开仓后短周期内被插针触发`,
        suggestion:`${guardPrefix}重点复核高波动山寨/Meme 市价单与窄止损分桶（<1.5%），避免为保高杠杆压缩 ATR 呼吸空间。`
      });
    }
    if(tp1Reached>=5&&exitAudit.tp2ConversionPct<20){
      findings.push({
        id:'BE_EARLY_EXIT',
        severity:'info',
        title:`TP1 后尾仓转 TP2 偏低：${tp2Cnt}/${tp1Reached} (${exitAudit.tp2ConversionPct}%)`,
        evidence:`多数达 TP1 单在保本位出局（be_win ${beCnt} 笔 vs tp2_win ${tp2Cnt} 笔）`,
        suggestion:`${guardPrefix}后续迭代可在离线网格中对比推保本触发条件或尾仓跟踪止损，不可在无离线配对 CI 前直接改现网规则。`
      });
    }
    if(breakdowns.byCohort.length>1){
      findings.push({
        id:'MIXED_COHORT_NOTICE',
        severity:'info',
        title:`检测到 ${breakdowns.byCohort.length} 个不同政策/资金模式队列`,
        evidence:breakdowns.byCohort.map(c=>`${c.key}:${c.n}笔($${Math.round(c.totUsd)})`).join('；'),
        suggestion:`已按 Cohort 严格隔离资金单位与美元 PF，前向 30 笔达标仅按当前政策指纹统计，绝不跨模式拼凑战绩。`
      });
    }
    const weakTags=breakdowns.byTag.filter(g=>g.n>=5&&g.meanNetR!=null&&g.meanNetR<=-0.15);
    for(const wg of weakTags){
      findings.push({
        id:'WEAK_TAG_'+wg.key,
        severity:'warn',
        title:`弱势战法预警：「${wg.key}」均值 ${wg.meanNetR}R (n=${wg.n})`,
        evidence:`胜率 ${wg.wr}% · 美元累计 ${wg.totUsd>=0?'+$':'-$'}${Math.abs(Math.round(wg.totUsd))} · 美元PF ${wg.usdPf??'—'}`,
        suggestion:`${guardPrefix}该战法在当前样本中拖累净期望，达标后优先纳入离线消融与特征归因排查（必要时降权或收紧入场条件）。`
      });
    }
    const weakAssets=breakdowns.byAssetClass.filter(g=>g.n>=5&&g.meanNetR!=null&&g.meanNetR<=-0.15);
    for(const wa of weakAssets){
      const assetAdvice=wa.key==='加密核心主流'
        ?'主流币回撤偏大时，优先检查宏观 4H 趋势一致性、避免多币种同方向高相关堆仓（启用「同因子限1单」）及逆势接多。'
        :(wa.key==='美股与大宗'
          ?'美股/大宗标的波动结构与隔夜跳空机制异于加密永续，建议复核跳空与止损宽度或先切换「仅加密」独立验证。'
          :'山寨/Meme 波动噪声偏大，建议限制逆势市价追单、严控同因子并发或降低杠杆上限。');
      findings.push({
        id:'WEAK_ASSET_'+wa.key,
        severity:'warn',
        title:`资产分层分化：「${wa.key}」均值 ${wa.meanNetR}R (n=${wa.n})`,
        evidence:`胜率 ${wa.wr}% · 美元累计 ${wa.totUsd>=0?'+$':'-$'}${Math.abs(Math.round(wa.totUsd))}`,
        suggestion:`${guardPrefix}${assetAdvice}`
      });
    }
    if(cfReadyGroups>0&&cfSummary.meanNetR!=null&&cfSummary.meanNetR>0.15){
      findings.push({
        id:'STATE_GATE_OVERBLOCKING',
        severity:'warn',
        title:`反事实门控可能误杀正期望机会：已有 ${cfReadyGroups} 个独立组达 ≥30 笔，均赚 +${cfSummary.meanNetR}R`,
        evidence:`反事实被拒样本共 ${cfClosed.length} 笔 · 胜率 ${cfSummary.wr}% · 美元累计 +$${Math.round(cfSummary.totUsd)}`,
        suggestion:`${guardPrefix}已满足预登记独立组门槛，可复验 1h high/trend 状态门控阈值是否过严。`
      });
    }
    if(policySnapshot&&fin(+policySnapshot.feePct)){
      const fp=+policySnapshot.feePct;
      if(Math.abs(Math.round(fp*100)-fp*100)>1e-4){
        findings.push({
          id:'FEE_PCT_SPREAD_POLLUTION',
          severity:'warn',
          title:`检测到基础双边费率异常小数 (${fp}%)，可能残留旧版点差回写`,
          evidence:`当前配置基础费率 ${fp}%（常规交易所双边费率为 0.08% 或 0.10%）`,
          suggestion:`建议点开任意币种详情页「以损定量」面板将「双边费率%」重置为 0.08（避免重复计提点差及意外改变政策指纹）。`
        });
      }
    }
    if(!findings.length){
      findings.push({
        id:'SAMPLE_ACCUMULATING',
        severity:'info',
        title:`样本积累中（当前政策 ${curN}/30 笔，全历史已结 ${allN} 笔，在途 ${active.length} 笔）`,
        evidence:`已持续冻结每单计划风险、源时间、政策指纹与研究队列 (${resEvents.length} 条)`,
        suggestion:`继续保持当前冻结政策采集真实 5m 闭线前向结果；满 30 笔且覆盖 ≥3 个独立 UTC 日块后，点击「复制纠错复盘包」执行数据驱动迭代。`
      });
    }

    return {
      schemaVersion:'self-review-v2',
      generatedAt:new Date().toISOString(),
      currentPolicySha256:curPolicySha,
      policySnapshot,
      freezeEpoch,
      readiness:{
        stage,stageLabel,
        canMutateStrategy:stage==='actionable',
        currentVerifiedN:curN,
        allVerifiedN:allN,
        activeN:active.length,
        cancelledN:cancelledAll.length,
        researchEventsN:resEvents.length,
        uniqueUtcDaysCurrent:curDays,
        uniqueUtcDaysAll:allDays,
        minTargetN:30,
        minUtcDays:3
      },
      overallCurrent:overallCur,
      overallAll,
      bootstrapCurrent:bootCurrent,
      bootstrapAll:bootAll,
      executionAudit,
      stopLossAudit,
      exitAudit,
      breakdowns,
      closedDetails,
      openSnapshot,
      counterfactualAudit,
      passiveFactorAudit,
      findings
    };
  }

  function formatPolicySummary(ps){
    if(!ps||typeof ps!=='object')return '';
    const st=ps.style==='intraday'?'日内(1h+15m)':'波段(4h+1h)';
    const fee=fin(+ps.feePct)?`${+ps.feePct}%`:'0.08%';
    if(ps.sizingMode==='risk_budget'){
      return `${st} · 以损定仓 $${ps.riskUsd??'—'}/笔（本金$${ps.accountUsd??'—'} × ${ps.orderLev??'—'}x）· 基础费率 ${fee}`;
    }
    const slTxt=ps.slPolicyMode==='structural_auto_lev'?'🛡️结构优先·自选杠杆(C1)':'🎯固定杠杆·精准SL';
    const levTxt=ps.slPolicyMode==='structural_auto_lev'?`上限${ps.orderLev??'—'}x`:`${ps.orderLev??'—'}x`;
    return `${st} · 等额本金 $${ps.accountUsd??'—'} × ${levTxt} · 止损上限 $${ps.maxLossUsd??'—'} · ${slTxt} · 基础费率 ${fee}`;
  }

  function fmtHold(min){
    if(!fin(min)||min<0)return '—';
    if(min<60)return `${min}m`;
    return `${(min/60).toFixed(1)}h`;
  }

  function buildMarkdownReport(a){
    if(!a)return '';
    const r=a.readiness;
    const ex=a.executionAudit;
    const sl=a.stopLossAudit;
    const polLine=formatPolicySummary(a.policySnapshot);
    const closedRows=Array.isArray(a.closedDetails)?a.closedDetails:[];
    const missedRows=Array.isArray(ex.missedSamples)?ex.missedSamples:[];
    const lines=[
      `# OI Radar 影子账本自我纠错复盘包`,
      `- 生成时间：${a.generatedAt}`,
      `- 当前政策指纹：\`${a.currentPolicySha256||'unknown'}\` · 冻结纪元：\`${a.freezeEpoch||'—'}\``,
      ...(polLine?[`- 当前政策参数：${polLine}`]:[]),
      `- 成熟度阶段：**${r.stageLabel}**（当前政策已结 ${r.currentVerifiedN}/30 · 全量已结 ${r.allVerifiedN} · 在途 ${r.activeN} · 撤单 ${r.cancelledN} · 研究队列 ${r.researchEventsN}）`,
      ``,
      `## 1. 四份核心指标快照`,
      `- **路径结果（当前政策）**：n=${a.overallCurrent.n} · 胜率 ${a.overallCurrent.wr??'—'}% · 策略均R ${a.overallCurrent.meanNetR??'—'}R · 美元累计 $${a.overallCurrent.totUsd} · 美元PF ${a.overallCurrent.usdPf??'—'}`,
      `- **路径结果（全量已核验）**：n=${a.overallAll.n} · 胜率 ${a.overallAll.wr??'—'}% · 策略均R ${a.overallAll.meanNetR??'—'}R · 美元累计 $${a.overallAll.totUsd} · 美元PF ${a.overallAll.usdPf??'—'}`,
      `- **UTC 日块 Bootstrap 95% CI（当前/全量）**：当前 ${a.bootstrapCurrent.verdict} (${a.bootstrapCurrent.ciLow??'—'} ~ ${a.bootstrapCurrent.ciHigh??'—'}, ${a.bootstrapCurrent.nBlocks}日块) | 全量 ${a.bootstrapAll.verdict} (${a.bootstrapAll.ciLow??'—'} ~ ${a.bootstrapAll.ciHigh??'—'}, ${a.bootstrapAll.nBlocks}日块)`,
      `- **执行兑现（限价单）**：已决成交率 ${ex.limitFillRatePct??'—'}% (${ex.limitFilledCnt}/${ex.limitResolvedCnt}) · TP1 踏空率 ${ex.tp1MissRatePct??'—'}% (${ex.tp1MissedCnt??0}笔) · 超时撤单 ${ex.timeoutCancelledCnt??0}笔 · 待成交 ${ex.limitPendingCnt}`,
      `- **止损质量**：总止损 ${sl.slLossCnt} 笔 · 短时噪声扫损 ${sl.fastNoiseStopCnt} 笔 (${sl.fastNoiseStopRatePct??'—'}%)`,
      `- **出场转化**：TP1 触达率 ${a.exitAudit.tp1ReachRatePct??'—'}% · TP1→TP2 转化 ${a.exitAudit.tp2ConversionPct??'—'}% (TP2 ${a.exitAudit.tp2Cnt} / BE ${a.exitAudit.beCnt} / TimeExit ${a.exitAudit.timeExitCnt})`,
      ``,
      `## 2. 自我纠错诊断清单`,
      ...a.findings.map((f,i)=>`${i+1}. **[${f.id}] ${f.title}**\n   - 证据：${f.evidence}\n   - 建议：${f.suggestion}`),
      ``,
      `## 3. 战法、执行与资产分层归因（全量已核验）`,
      ...(a.breakdowns.byExecMode.length?a.breakdowns.byExecMode.map(g=>`- 执行「${g.key}」：n=${g.n} · 胜率 ${g.wr}% · 均 ${g.meanNetR}R · 美元 $${g.totUsd} · 美元PF ${g.usdPf??'—'}`):[]),
      ...(a.breakdowns.bySide.length?a.breakdowns.bySide.map(g=>`- 方向「${g.key}」：n=${g.n} · 胜率 ${g.wr}% · 均 ${g.meanNetR}R · 美元 $${g.totUsd} · 美元PF ${g.usdPf??'—'}`):[]),
      ...(a.breakdowns.byTag.length?a.breakdowns.byTag.map(g=>`- 战法「${g.key}」：n=${g.n} · 胜率 ${g.wr}% · 均 ${g.meanNetR}R · 美元 $${g.totUsd} · 美元PF ${g.usdPf??'—'}`):['- 暂无已结战法样本']),
      ...(a.breakdowns.byAssetClass.length?a.breakdowns.byAssetClass.map(g=>`- 资产「${g.key}」：n=${g.n} · 胜率 ${g.wr}% · 均 ${g.meanNetR}R · 美元 $${g.totUsd} · 美元PF ${g.usdPf??'—'}`):[]),
      ``,
      `## 4. 最近已结交易明细（最多 15 笔 · 已核验）`,
      ...(closedRows.length?closedRows.map(c=>`- ${c.base} ${c.side==='long'?'多':'空'} ${c.leverage}x ${c.execMode==='limit'?'限':'市'} [${c.tag}]：SL -${c.stopPct??'—'}% · 持仓 ${fmtHold(c.holdMin)} · ${c.status} · ${c.realizedR>=0?'+':''}${c.realizedR}R (${c.pnlUsd>=0?'+$':'-$'}${Math.abs(c.pnlUsd)}) · 政策 ${c.policyShort}`):['- 暂无已结明细']),
      ...(missedRows.length?['',`## 5. 限价踏空明细`,...missedRows.map(m=>`- ${m.base} ${m.side==='long'?'多':'空'} ${m.leverage}x 限：入场 ${m.entry} / SL ${m.sl} (-${m.stopPct??'—'}%) / TP1 ${m.tp1} · ${m.note||'未成交先达TP1'}`)]:[]),
      ``,
      `## ${missedRows.length?'6':'5'}. 在途持仓观察（未计入已结战绩）`,
      ...(a.openSnapshot.length?a.openSnapshot.map(o=>`- ${o.base} ${o.side==='long'?'多':'空'} ${o.leverage}x ${o.execMode==='limit'?'限':'市'} (${o.status})：SL -${o.stopPct??'—'}% · 浮动 ${o.floatUsd>=0?'+$':'-$'}${Math.abs(Math.round(o.floatUsd))} (${o.floatR>=0?'+':''}${o.floatR}R)`):['- 当前无在途持仓']),
      ...(a.passiveFactorAudit&&a.passiveFactorAudit.coveredCnt>0?[
        ``,
        `## ${missedRows.length?'7':'6'}. 被动衍生品只读观察分层（未参与开单 · 覆盖 ${a.passiveFactorAudit.coveredCnt}/${a.passiveFactorAudit.totalClosedCnt} 笔）`,
        ...a.passiveFactorAudit.byGexTermRegime.map(g=>`- GEX期限「${g.key}」：n=${g.n} · 胜率 ${g.wr}% · 均 ${g.meanNetR}R · 美元 $${g.totUsd}`),
        ...a.passiveFactorAudit.byGexSpotVsHvl.map(g=>`- GEX位置「${g.key}」：n=${g.n} · 胜率 ${g.wr}% · 均 ${g.meanNetR}R · 美元 $${g.totUsd}`),
        ...a.passiveFactorAudit.byWhaleBias4h.map(g=>`- HL 4h「${g.key}」：n=${g.n} · 胜率 ${g.wr}% · 均 ${g.meanNetR}R · 美元 $${g.totUsd}`),
        ...a.passiveFactorAudit.byWhaleBias1h.map(g=>`- HL 1h「${g.key}」：n=${g.n} · 胜率 ${g.wr}% · 均 ${g.meanNetR}R · 美元 $${g.totUsd}`),
        `- 说明：${a.passiveFactorAudit.note}`
      ]:[]),
      ``,
      `> 使用说明：将本复盘包直接发送给 AI 助手，即可结合离线 \`offline-validator.py\` 多政策配对验证开展下一轮代码迭代（改后生成新 \`policySha256\` 与 \`freezeEpoch\`）。`
    ];
    return lines.join('\n');
  }

  function buildPanelHtml(a){
    if(!a)return '';
    const r=a.readiness,ex=a.executionAudit,sl=a.stopLossAudit;
    const polLine=formatPolicySummary(a.policySnapshot);
    const stageCls=r.stage==='actionable'?'border-color:rgba(46,189,133,.55);color:var(--up)':(r.stage==='early_diagnostic'?'border-color:rgba(240,185,11,.55);color:var(--acc)':'border-color:rgba(139,148,169,.4);color:var(--mut)');
    const findHtml=a.findings.map(f=>{
      const col=f.severity==='warn'?'var(--acc)':'var(--txt)';
      return `<li style="margin:4px 0;line-height:1.45"><b style="color:${col}">${esc(f.title)}</b><br><span class="mut">证据：${esc(f.evidence)} · ${esc(f.suggestion)}</span></li>`;
    }).join('');
    const tagRow=a.breakdowns.byTag.slice(0,5).map(g=>`<span class="dc-setup-tag" style="margin:0;font-size:11px">${esc(g.key)}: ${g.n}笔 · 胜率${g.wr}% · ${g.meanNetR>=0?'+':''}${g.meanNetR}R · $${Math.round(g.totUsd)}</span>`).join('');
    const pfa=a.passiveFactorAudit;
    const pfGroups=pfa&&pfa.coveredCnt>0?[
      ...pfa.byGexTermRegime.map(g=>({grp:'GEX期限',g})),
      ...pfa.byGexSpotVsHvl.map(g=>({grp:'HVL位置',g})),
      ...pfa.byWhaleBias4h.map(g=>({grp:'HL 4h',g})),
      ...pfa.byWhaleBias1h.map(g=>({grp:'HL 1h',g}))
    ]:[];
    const pfHtml=pfa&&pfa.coveredCnt>0
      ?`<details style="margin-top:6px;font-size:11px"><summary class="mut" style="cursor:pointer">🛰️ 被动 GEX/HL 观察分层（只读 · 已覆盖 ${pfa.coveredCnt}/${pfa.totalClosedCnt} 笔 · 未参与开单门控）</summary>`+
        `<div class="row" style="gap:5px;flex-wrap:wrap;margin-top:5px">`+
          (pfGroups.length?pfGroups.map(({grp,g})=>`<span class="dc-setup-tag" style="margin:0;font-size:10.5px">${esc(grp)}·${esc(g.key)}: ${g.n}笔 · 胜率${g.wr}% · ${g.meanNetR>=0?'+':''}${g.meanNetR}R</span>`).join(''):`<span class="mut">已记录基础 GEX/HL 均价与多空占比，等待 1h/4h 调仓或期限倒挂样本积累</span>`)+
        `</div></details>`
      :'';
    return `<div style="margin-top:8px;padding:8px 10px;background:rgba(13,18,28,.65);border:1px solid var(--line);border-radius:8px" id="dcSelfReviewBox">`+
      `<div class="row" style="justify-content:space-between;gap:6px;flex-wrap:wrap;align-items:center">`+
        `<div class="row" style="gap:6px;flex-wrap:wrap;align-items:center">`+
          `<b style="font-size:12px">🧠 影子账本自我纠错体检</b>`+
          `<span class="dc-setup-tag" style="margin:0;font-size:11px;${stageCls}">${esc(r.stageLabel)}</span>`+
          `<span class="mut" style="font-size:11px">限价踏空 ${ex.tp1MissRatePct!=null?ex.tp1MissRatePct+'%':'—'} · 快扫止损 ${sl.fastNoiseStopRatePct!=null?sl.fastNoiseStopRatePct+'%':'—'} · TP2转化 ${a.exitAudit.tp2ConversionPct!=null?a.exitAudit.tp2ConversionPct+'%':'—'} · 日块CI: ${esc(a.bootstrapCurrent.nSamples?a.bootstrapCurrent.verdict:a.bootstrapAll.verdict)}</span>`+
        `</div>`+
        `<button type="button" class="btn mini pri" id="dcCopySelfReview" title="一键复制结构化纠错复盘包，直接发给 AI 执行数据驱动迭代">📋 复制纠错复盘包</button>`+
      `</div>`+
      (polLine?`<p class="mut" style="margin:4px 0 0;font-size:11px">当前冻结政策：${esc(polLine)}</p>`:'')+
      (tagRow?`<div class="row" style="gap:5px;flex-wrap:wrap;margin-top:6px"><span class="mut" style="font-size:11px">战法归因：</span>${tagRow}</div>`:'')+
      pfHtml+
      `<ul style="margin:6px 0 0 16px;padding:0;font-size:11.5px">${findHtml}</ul>`+
    `</div>`;
  }

  return Object.freeze({
    analyze,
    utcDayBlockBootstrap,
    formatPolicySummary,
    buildMarkdownReport,
    buildPanelHtml
  });
});
