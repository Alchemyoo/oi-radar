#!/usr/bin/env node
/* OI Radar 2.1 headless 24/7 shadow runner (Node 22, no browser, no live orders).
 * Loads the exact production decision.js + study21.js + orderflow.js + meta-label.js
 * + market-state-ui.js + ledger-audit.js modules, persists state to disk, and emits
 * a public read-only snapshot JSON for the Review workspace. */
'use strict';
const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),vm=require('node:vm');

const ROOT=path.resolve(__dirname,'..');
const DEFAULT_STATE='/opt/alpha-card/shadow-state/oi-radar-shadow-state.json';
const DEFAULT_OUT=path.join(ROOT,'shadow-daemon-snapshot.json');

function parseArgs(argv){
  const cfg={
    state:DEFAULT_STATE,
    out:DEFAULT_OUT,
    style:'swing',
    scope:'crypto',
    slPolicyMode:'structural_auto_lev',
    autoTrackMode:'bucket_cap',
    auditOnly:false,
    selfTest:false,
    maxHistory:80
  };
  for(let i=0;i<argv.length;i++){
    const k=argv[i];
    if(k==='--state'&&argv[i+1])cfg.state=argv[++i];
    else if(k==='--out'&&argv[i+1])cfg.out=argv[++i];
    else if(k==='--style'&&argv[i+1])cfg.style=argv[++i];
    else if(k==='--scope'&&argv[i+1])cfg.scope=argv[++i];
    else if(k==='--sl-policy'&&argv[i+1])cfg.slPolicyMode=argv[++i];
    else if(k==='--auto-track'&&argv[i+1])cfg.autoTrackMode=argv[++i];
    else if(k==='--audit-only')cfg.auditOnly=true;
    else if(k==='--self-test')cfg.selfTest=true;
  }
  return cfg;
}

function readJsonSafe(file,fallback){
  try{
    if(!fs.existsSync(file))return fallback;
    return JSON.parse(fs.readFileSync(file,'utf8'));
  }catch(_){return fallback}
}

/* 区分首次启动与状态文件损坏：损坏时保留原文件并生成备份，严禁静默回退空对象覆盖历史账本 */
function loadStateFile(file){
  if(!fs.existsSync(file)){
    return {ok:true,isFresh:true,data:{storage:{},meta:{runsTotal:0}}};
  }
  let raw='';
  try{
    raw=fs.readFileSync(file,'utf8');
  }catch(e){
    return {ok:false,error:'state_file_read_error: '+(e&&e.message||e),backupPath:null};
  }
  try{
    const parsed=JSON.parse(raw);
    if(!parsed||typeof parsed!=='object'||Array.isArray(parsed)||(parsed.storage!=null&&(typeof parsed.storage!=='object'||Array.isArray(parsed.storage)))){
      throw new Error('invalid_state_root_schema');
    }
    return {ok:true,isFresh:false,data:parsed};
  }catch(e){
    let backupPath=null;
    try{
      backupPath=`${file}.corrupt.${Date.now()}`;
      fs.writeFileSync(backupPath,raw,'utf8');
    }catch(_){backupPath=null}
    return {ok:false,error:'state_file_corrupt: '+(e&&e.message||e),backupPath};
  }
}

function writeJsonAtomic(file,obj){
  fs.mkdirSync(path.dirname(file),{recursive:true});
  const tmp=file+'.tmp.'+process.pid;
  fs.writeFileSync(tmp,JSON.stringify(obj,null,2)+'\n','utf8');
  fs.renameSync(tmp,file);
}

function createDiskStorage(initial){
  const map=new Map(Object.entries(initial||{}));
  return {
    getItem:k=>map.has(k)?String(map.get(k)):null,
    setItem:(k,v)=>{map.set(String(k),String(v))},
    removeItem:k=>{map.delete(String(k))},
    dump:()=>Object.fromEntries(map.entries())
  };
}

function createFetchJson(rootDir,customFetch){
  const fetchImpl=customFetch||globalThis.fetch;
  return async function jget(url,timeoutMs){
    if(typeof url==='string'&&!/^(https?:)?\/\//i.test(url)){
      const clean=url.replace(/^\.\//,'').split('?')[0];
      const localPath=path.join(rootDir,clean);
      let localJson=null;
      if(fs.existsSync(localPath)){
        try{localJson=JSON.parse(fs.readFileSync(localPath,'utf8'));}catch(_){localJson=null}
      }
      /* 本地追踪的快照基线若已过期（>2小时），优先从 data 分支拉取最新快照，失败再回退本地文件 */
      const localTs=Number(localJson?.generatedAt||localJson?.updatedAt);
      const localFresh=localJson&&(!Number.isFinite(localTs)||Date.now()-localTs<=7200000);
      if(localFresh)return localJson;
      try{
        const rawUrl='https://raw.githubusercontent.com/Alchemyoo/oi-radar/data/'+clean;
        const r=await fetchImpl(rawUrl,{signal:AbortSignal.timeout(timeoutMs||15000)});
        if(r.ok)return await r.json();
      }catch(_){}
      if(localJson)return localJson;
      const rawUrl='https://raw.githubusercontent.com/Alchemyoo/oi-radar/data/'+clean;
      const r=await fetchImpl(rawUrl,{signal:AbortSignal.timeout(timeoutMs||15000)});
      if(!r.ok)throw new Error('HTTP '+r.status);
      return await r.json();
    }
    const r=await fetchImpl(url,{signal:AbortSignal.timeout(timeoutMs||20000)});
    if(!r.ok){
      const e=new Error('HTTP '+r.status+' '+url);
      e.status=r.status;
      throw e;
    }
    return await r.json();
  };
}

async function pool(items,limit,fn){
  const arr=Array.isArray(items)?items:[];
  const n=Math.max(1,Math.min(limit||4,arr.length||1));
  let idx=0;
  const out=new Array(arr.length);
  await Promise.all(Array.from({length:n},async()=>{
    while(idx<arr.length){
      const cur=idx++;
      out[cur]=await fn(arr[cur],cur);
    }
  }));
  return out;
}

function createRuntime(opts){
  const storage=createDiskStorage(opts.storageInit||{});
  const jget=opts.jget||createFetchJson(ROOT,opts.fetchImpl);
  const SmcCore=require(path.join(ROOT,'smc.js'));
  const OrderFlowCore=require(path.join(ROOT,'orderflow.js'));
  const MetaLabelCore=require(path.join(ROOT,'meta-label.js'));
  const MarketState=require(path.join(ROOT,'market-state.js'));
  const MarketStateUi=require(path.join(ROOT,'market-state-ui.js'));
  const LedgerReplay=require(path.join(ROOT,'ledger-replay.js'));
  const LedgerAudit=require(path.join(ROOT,'ledger-audit.js'));
  const LedgerSelfReview=require(path.join(ROOT,'ledger-self-review.js'));
  const Study21=require(path.join(ROOT,'study21.js'));

  const ctx=vm.createContext({
    console,Date,Map,Set,Promise,Math,Number,JSON,Object,Array,String,RegExp,Error,
    parseInt,parseFloat,isFinite,isNaN,encodeURIComponent,decodeURIComponent,
    setTimeout,clearTimeout,setInterval,clearInterval,AbortController,AbortSignal,URL,
    SmcCore,OrderFlowCore,MetaLabelCore,MarketState,MarketStateUi,
    LedgerReplay,LedgerAudit,LedgerSelfReview,Study21,
    localStorage:storage,
    API:'https://fapi.binance.com',
    S:{tick:{},dt:{}},
    $:()=>null,
    $$:()=>[],
    document:{hidden:true,createElement:()=>({className:'',textContent:'',style:{},append:()=>{},querySelector:()=>null})},
    navigator:{},
    fC:v=>String(v),fN:(v,d=2)=>Number(v).toFixed(d),fPrice:v=>String(v),clsP:()=>'',
    toast:()=>{},
    pool,
    jget,
    reusePublic:(_k,_ttl,fn)=>fn()
  });

  // Load stock helpers so isTradFiSymbol / stockMarketSession behave identically to the browser.
  vm.runInContext(fs.readFileSync(path.join(ROOT,'stock.js'),'utf8'),ctx,{filename:'stock.js'});
  // Load local meta-label model if present (no network wait, exact SHA verification inside MetaLabelCore).
  const mlModel=readJsonSafe(path.join(ROOT,'meta-label-model.json'),null);
  if(mlModel&&typeof MetaLabelCore.setExternalModel==='function'){
    try{MetaLabelCore.setExternalModel(mlModel)}catch(_){}
  }
  const decisionSrc=fs.readFileSync(path.join(ROOT,'decision.js'),'utf8');
  vm.runInContext(
    decisionSrc.replace('  root.DECIDE=DECIDE;','  root.__daemon={ledgerSummary,saveLedger,saveRiskCfg,saveStudy21,saveCounterfactualLedger,saveResearchEvents,allLedgerRecords,gatherUniverse,renderDaemonShadowCard,renderLedgerSection,renderStudy21Card,resolveLedgerView};\n  root.DECIDE=DECIDE;'),
    ctx,
    {filename:'decision.js'}
  );
  return {ctx,storage,jget,Study21,MetaLabelCore};
}

/* ================= 被动只读 GEX / Hyperliquid 特征提取（零开单干预 · 零未来泄漏） ================= */
const PASSIVE_DERIV_VERSION='passive-deriv-v1';
const PASSIVE_GEX_MAX_AGE_MS=6*3600000;
const PASSIVE_WHALE_MAX_AGE_MS=2*3600000;
const PASSIVE_WHALE_BIAS_MIN_USD=50000;

function pFin(x){return typeof x==='number'&&Number.isFinite(x)}

function passiveGexMainExpUtcMs(row){
  const exp=String(row?.mainExp||'');
  const m=/^(\d{4})-(\d{2})-(\d{2})$/.exec(exp);
  if(!m)return null;
  const y=+m[1],mo=+m[2]-1,d=+m[3];
  const isCrypto=String(row?.src||'').includes('Deribit')||/^(BTC|ETH|SOL|XRP|BNB|DOGE)USDT$/i.test(String(row?.sym||''));
  return Date.UTC(y,mo,d,isCrypto?8:21,0,0);
}

function passiveWhaleNormBase(sym){
  return String(sym||'').toUpperCase().replace(/-USD$/,'').replace(/USDT$/,'').replace(/^(1000000|10000|1000)/,'');
}

function passiveWhaleAvgEntry(c,side){
  const preset=side==='L'?c?.wl?.avgLongPx:c?.wl?.avgShortPx;
  if(pFin(preset)&&preset>0)return preset;
  let num=0,den=0;
  for(const h of (c?.holders||[])){
    if(!h||h.s!==side)continue;
    const ep=+h.e;if(!(ep>0))continue;
    const w=Math.abs(+h.sz||0)>0?Math.abs(+h.sz):(+h.v>0?(+h.v/ep):0);
    if(w>0){num+=w*ep;den+=w}
  }
  return den>0?+(num/den).toFixed(6):null;
}

function passiveWhaleNearLiqPx(c,side){
  const cur=+c?.mark;
  if(!(cur>0))return null;
  const list=(c?.holders||[]).filter(h=>h&&h.s===side&&+h.lq>0&&(side==='L'?+h.lq<cur:+h.lq>cur));
  if(!list.length)return null;
  const best=list.reduce((a,b)=>Math.abs(+b.lq-cur)<Math.abs(+a.lq-cur)?b:a);
  return +best.lq;
}

function computePassiveFlags(gexObj,whaleObj,side){
  const dir=side==='long'?1:(side==='short'?-1:0);
  const gexTermRegime=(gexObj&&pFin(gexObj.termSlopePct))
    ?(gexObj.termSlopePct<=-5?'inverted':(gexObj.termSlopePct>=5?'contango':'flat'))
    :null;
  const gexSpotVsHvl=gexObj?.spotVsHvl||null;
  const gexNetRegime=(gexObj&&pFin(gexObj.netGex))
    ?(gexObj.netGex>0?'pos_gamma':(gexObj.netGex<0?'neg_gamma':'flat'))
    :null;
  const alignOf=netDelta=>{
    if(!pFin(netDelta)||!dir)return null;
    if(Math.abs(netDelta)<PASSIVE_WHALE_BIAS_MIN_USD)return 'neutral';
    return (netDelta*dir)>0?'aligned':'counter';
  };
  const whaleBias4h=alignOf(whaleObj?.rb4h?.netDelta);
  const whaleBias1h=alignOf(whaleObj?.rb1h?.netDelta);
  let whaleCrowding=null;
  if(whaleObj&&pFin(whaleObj.longPct)&&dir){
    const lp=whaleObj.longPct;
    whaleCrowding=dir>0
      ?(lp>=60?'aligned_crowded':(lp<=40?'contrarian':'balanced'))
      :(lp<=40?'aligned_crowded':(lp>=60?'contrarian':'balanced'));
  }
  return {gexTermRegime,gexSpotVsHvl,gexNetRegime,whaleBias4h,whaleBias1h,whaleCrowding};
}

function buildPassiveDerivativesIndex(gexSnap,whaleSnap,nowMs=Date.now()){
  const gexMap=new Map();
  const gexRootTs=(gexSnap&&pFin(+gexSnap.updatedAt)&&+gexSnap.updatedAt>0)?+gexSnap.updatedAt:0;
  if(gexSnap&&Array.isArray(gexSnap.symbols)){
    for(const s of gexSnap.symbols){
      if(!s||!s.sym||s.aliasOf)continue;
      const sym=String(s.sym).toUpperCase();
      const obs=(s.updatedAt!==undefined&&s.updatedAt!==null&&pFin(+s.updatedAt)&&+s.updatedAt>0)?+s.updatedAt:gexRootTs;
      gexMap.set(sym,{...s,sym,observedAt:obs});
    }
  }
  const whaleMap=new Map();
  const whaleObservedAt=(whaleSnap&&pFin(+whaleSnap.generatedAt)&&+whaleSnap.generatedAt>0)?+whaleSnap.generatedAt:0;
  if(whaleSnap&&Array.isArray(whaleSnap.coins)){
    for(const c of whaleSnap.coins){
      if(!c||!c.coin)continue;
      const base=passiveWhaleNormBase(c.coin);
      if(base&&!whaleMap.has(base))whaleMap.set(base,c);
    }
  }
  const rbWins=whaleSnap?.rebalance?.windows;
  const whaleRebalanceWindows=(rbWins&&typeof rbWins==='object')
    ?Object.fromEntries(Object.entries(rbWins).map(([k,w])=>[k,!!(w&&w.available)]))
    :{};
  const health={
    mode:'read_only_post_admission_no_gating',
    version:PASSIVE_DERIV_VERSION,
    gexUpdatedAt:gexRootTs||null,
    gexFresh:!!(gexRootTs>0&&gexRootTs<=nowMs&&nowMs-gexRootTs<=PASSIVE_GEX_MAX_AGE_MS),
    gexSymbolCount:gexMap.size,
    whaleGeneratedAt:whaleObservedAt||null,
    whaleFresh:!!(whaleObservedAt>0&&whaleObservedAt<=nowMs&&nowMs-whaleObservedAt<=PASSIVE_WHALE_MAX_AGE_MS),
    whaleCoinCount:whaleMap.size,
    whaleHistoryHours:pFin(+whaleSnap?.rebalance?.historyHours)?+whaleSnap.rebalance.historyHours:0,
    whaleRebalanceWindows
  };
  return {gexMap,whaleMap,gexRootTs,whaleObservedAt,health};
}

function extractPassiveFeaturesForTrade(trade,passiveIdx,nowMs=Date.now()){
  if(!trade||!passiveIdx)return null;
  const sym=String(trade.sym||trade.symbol||'').toUpperCase();
  if(!sym)return null;
  const side=trade.side==='short'?'short':(trade.side==='long'?'long':null);
  const refTs=(pFin(trade.openedAt)&&trade.openedAt>0)?trade.openedAt
    :((pFin(trade.observedAt)&&trade.observedAt>0)?trade.observedAt
    :((pFin(trade.signalAt)&&trade.signalAt>0)?trade.signalAt:nowMs));
  const refPx=(pFin(trade.entry)&&trade.entry>0)?trade.entry:null;
  const pctDist=(lv,base)=>(pFin(lv)&&lv>0&&pFin(base)&&base>0)?+(((lv/base)-1)*100).toFixed(3):null;

  let gexObj=null;
  const gx=passiveIdx.gexMap?.get(sym)||null;
  if(gx&&!gx.aliasOf){
    const obs=Number(gx.observedAt);
    const expMs=passiveGexMainExpUtcMs(gx);
    if(pFin(obs)&&obs>0&&obs<=refTs&&(refTs-obs)<=PASSIVE_GEX_MAX_AGE_MS&&(expMs===null||expMs>refTs)){
      const spot=pFin(+gx.spot)&&+gx.spot>0?+gx.spot:null;
      const pxBase=refPx||spot;
      const spotRef=spot||refPx;
      const hvl=pFin(+gx.hvl)&&+gx.hvl>0?+gx.hvl:null;
      const cw=pFin(+gx.cw)&&+gx.cw>0?+gx.cw:null;
      const pw=pFin(+gx.pw)&&+gx.pw>0?+gx.pw:null;
      const maxPain=pFin(+gx.maxPain)&&+gx.maxPain>0?+gx.maxPain:null;
      gexObj={
        observedAt:obs,
        ageMin:+((refTs-obs)/60000).toFixed(1),
        src:String(gx.src||''),
        mainExp:gx.mainExp||null,
        spot,
        netGex:pFin(+gx.netGex)?+gx.netGex:null,
        cw,pw,hvl,maxPain,
        buy25:pFin(+gx.buy25)&&+gx.buy25>0?+gx.buy25:null,
        sell25:pFin(+gx.sell25)&&+gx.sell25>0?+gx.sell25:null,
        rr25:pFin(+gx.rr25)?+gx.rr25:null,
        pcr:pFin(+gx.pcr)?+gx.pcr:null,
        atmIv:pFin(+gx.atmIv)?+gx.atmIv:null,
        nearExp:gx.nearExp||null,
        nearIv:pFin(+gx.nearIv)?+gx.nearIv:null,
        farExp:gx.farExp||null,
        farIv:pFin(+gx.farIv)?+gx.farIv:null,
        termSlopePct:pFin(+gx.termSlopePct)?+gx.termSlopePct:null,
        spotVsHvl:(spotRef&&hvl)?(spotRef>=hvl?'above':'below'):null,
        distCwPct:pctDist(cw,pxBase),
        distPwPct:pctDist(pw,pxBase),
        distMaxPainPct:pctDist(maxPain,pxBase)
      };
    }
  }

  let whaleObj=null;
  const base=passiveWhaleNormBase(sym||trade.base||'');
  const wc=base?(passiveIdx.whaleMap?.get(base)||null):null;
  const wObs=Number(passiveIdx.whaleObservedAt);
  if(wc&&pFin(wObs)&&wObs>0&&wObs<=refTs&&(refTs-wObs)<=PASSIVE_WHALE_MAX_AGE_MS){
    const mark=pFin(+wc.mark)&&+wc.mark>0?+wc.mark:null;
    const pxBase=refPx||mark;
    const vL=pFin(+wc.wl?.vL)?+wc.wl.vL:0;
    const vS=pFin(+wc.wl?.vS)?+wc.wl.vS:0;
    const tot=vL+vS;
    const longPct=tot>0?+(vL/tot*100).toFixed(2):null;
    const avgLongPx=passiveWhaleAvgEntry(wc,'L');
    const avgShortPx=passiveWhaleAvgEntry(wc,'S');
    const pickRb=(rbWin,withTop)=>{
      if(!rbWin||typeof rbWin!=='object')return null;
      const out={
        netDelta:pFin(+rbWin.netDelta)?Math.round(+rbWin.netDelta):null,
        lAdd:pFin(+rbWin.lAdd)?Math.round(+rbWin.lAdd):0,
        lSub:pFin(+rbWin.lSub)?Math.round(+rbWin.lSub):0,
        sAdd:pFin(+rbWin.sAdd)?Math.round(+rbWin.sAdd):0,
        sSub:pFin(+rbWin.sSub)?Math.round(+rbWin.sSub):0,
        whalesChanged:pFin(+rbWin.whalesChanged)?Math.round(+rbWin.whalesChanged):0,
        spanMin:pFin(+rbWin.spanMin)?+(+rbWin.spanMin).toFixed(1):null
      };
      if(withTop){
        const tlPx=rbWin.topLongAdd?.px,tlUsd=rbWin.topLongAdd?.usd??rbWin.topLongAdd?.v;
        const tsPx=rbWin.topShortAdd?.px,tsUsd=rbWin.topShortAdd?.usd??rbWin.topShortAdd?.v;
        out.topLongAddPx=(tlPx!=null&&pFin(+tlPx))?+tlPx:null;
        out.topLongAddUsd=(tlUsd!=null&&pFin(+tlUsd))?Math.round(+tlUsd):null;
        out.topShortAddPx=(tsPx!=null&&pFin(+tsPx))?+tsPx:null;
        out.topShortAddUsd=(tsUsd!=null&&pFin(+tsUsd))?Math.round(+tsUsd):null;
      }
      return out;
    };
    whaleObj={
      observedAt:wObs,
      ageMin:+((refTs-wObs)/60000).toFixed(1),
      coin:String(wc.coin||base),
      mark,
      longPct,
      vL:Math.round(vL),
      vS:Math.round(vS),
      cov:(pFin(+wc.oi)&&+wc.oi>0&&tot>0)?+(tot/+wc.oi*100).toFixed(2):null,
      avgLongPx,
      avgShortPx,
      distAvgLongPct:pctDist(avgLongPx,pxBase),
      distAvgShortPct:pctDist(avgShortPx,pxBase),
      nearLongPx:passiveWhaleNearLiqPx(wc,'L'),
      nearShortPx:passiveWhaleNearLiqPx(wc,'S'),
      rb1h:pickRb(wc.rebalance?.['1h'],true),
      rb4h:pickRb(wc.rebalance?.['4h'],true),
      rb24h:pickRb(wc.rebalance?.['24h'],false)
    };
  }

  if(!gexObj&&!whaleObj)return null;
  return {
    version:PASSIVE_DERIV_VERSION,
    mode:'read_only_no_gating',
    capturedAt:nowMs,
    gex:gexObj,
    whale:whaleObj,
    flags:computePassiveFlags(gexObj,whaleObj,side)
  };
}

function mergePassiveFeatures(existing,incoming,side){
  if(!incoming)return existing||null;
  if(!existing)return incoming;
  const gex=existing.gex||incoming.gex||null;
  const whale=existing.whale||incoming.whale||null;
  if(!gex&&!whale)return null;
  return {
    version:PASSIVE_DERIV_VERSION,
    mode:'read_only_no_gating',
    capturedAt:existing.capturedAt||incoming.capturedAt||Date.now(),
    gex,
    whale,
    flags:computePassiveFlags(gex,whale,side)
  };
}

function stampNewPassiveRecords(records,beforeIds,idKey,passiveIdx,nowMs){
  if(!Array.isArray(records)||!passiveIdx)return 0;
  let stamped=0;
  for(const rec of records){
    if(!rec)continue;
    const id=rec[idKey];
    if(id&&beforeIds&&beforeIds.has(id))continue;
    const pf=extractPassiveFeaturesForTrade(rec,passiveIdx,nowMs);
    if(!pf)continue;
    const merged=mergePassiveFeatures(rec.passiveFeatures,pf,rec.side);
    if(merged){rec.passiveFeatures=merged;stamped++}
  }
  return stamped;
}

function slimTrade(t){
  if(!t)return null;
  const fin=x=>typeof x==='number'&&Number.isFinite(x);
  return {
    id:t.id,sym:t.sym,base:t.base||t.sym,arm:t.arm||null,version:t.version||null,tag:t.tag||'',side:t.side,
    execMode:t.execMode,style:t.style||'swing',isStock:!!t.isStock,
    counterfactual:!!t.counterfactual,gateDecision:t.gateDecision||null,
    sizingMode:t.sizingMode||null,slPolicyMode:t.slPolicyMode||null,marginUsd:t.marginUsd??null,leverage:t.leverage??null,riskScale:t.riskScale??1,
    autoTrackMode:t.autoTrackMode||null,
    tier:t.tier||null,grade:t.grade||null,score:t.score??null,
    status:t.status,replayVersion:fin(t.replayVersion)?t.replayVersion:null,auditComplete:!!t.auditComplete,auditError:t.auditError||'',
    entry:t.entry,sl:t.sl,tp1:t.tp1,tp2:t.tp2,costPct:t.costPct??null,lastPx:t.lastPx??null,
    tp1Weight:t.tp1Weight??0.72,maxHoldMs:t.maxHoldMs??null,
    hitTp1:!!t.hitTp1,realizedR:t.realizedR??null,floatR:t.floatR??null,
    pnlUsd:t.pnlUsd??null,unitRiskAtFill:fin(t.unitRiskAtFill)?t.unitRiskAtFill:(fin(t.riskUsd)?t.riskUsd:null),
    openedAt:t.openedAt??null,filledAt:t.filledAt??null,closedAt:t.closedAt??null,
    auditedThrough:t.auditedThrough??null,policySha256:t.policySha256||null,
    freezeEpoch:fin(t.freezeEpoch)?t.freezeEpoch:null,
    regime:t.regime||t.marketState?.ltf?.key||'unknown',
    marketState:t.marketState?JSON.parse(JSON.stringify(t.marketState)):null,
    passiveFeatures:t.passiveFeatures?JSON.parse(JSON.stringify(t.passiveFeatures)):null,
    sameBarFillTp1Ambiguous:!!t.sameBarFillTp1Ambiguous,
    sameBarAmbiguityReason:t.sameBarAmbiguityReason||null,
    note:t.note||''
  };
}

function buildSnapshot(runtime,meta){
  const {ctx,Study21}=runtime;
  const D=ctx.DECIDE;
  const now=meta.finishedAt||Date.now();
  const policySha=ctx.currentPolicySha256();
  const policySnapshot=ctx.currentPolicySnapshot();
  const lgSum=ctx.__daemon.ledgerSummary();
  const s21=Study21.summarize(D.study21||[],now,policySha,D.freezeEpoch);
  const CLOSED_SET=new Set(['sl_loss','be_win','tp2_win','time_exit']);
  const allMain=ctx.__daemon.allLedgerRecords().records;
  const allClosedMain=allMain.filter(t=>t&&CLOSED_SET.has(t.status));
  const activeMain=D.ledger.filter(t=>t&&(t.status==='open'||t.status==='pending')).map(slimTrade);
  const recentMain=allMain.slice(0,60).map(slimTrade);
  const closedMain=allClosedMain.slice(0,120).map(slimTrade);
  const allS21=D.study21||[];
  const allClosedS21=allS21.filter(t=>t&&CLOSED_SET.has(t.status));
  const activeStudy21=allS21.filter(t=>t&&(t.status==='open'||t.status==='pending')).map(slimTrade);
  const recentStudy21=allS21.slice(0,80).map(slimTrade);
  const closedStudy21=allClosedS21.slice(0,240).map(slimTrade);
  const allCf=D.counterfactualLedger||[];
  const counterfactual=allCf.slice(0,60).map(slimTrade);
  /* 全量未截断主账本自我纠错体检：在窗口裁剪之前计算，彻底消除全量摘要与窗口明细口径分裂 */
  const mainSelfReview=(ctx.LedgerSelfReview&&typeof ctx.LedgerSelfReview.analyze==='function')
    ?ctx.LedgerSelfReview.analyze({
      activeAndMain:allMain,
      archived:[],
      counterfactual:allCf,
      researchEligibleEvents:D.researchEvents||[],
      policySha256:policySha,
      policySnapshot,
      freezeEpoch:D.freezeEpoch||null
    })
    :null;
  const currentPlans=(D.plans||[]).slice(0,12).map(p=>({
    sym:p.sym,base:p.base,side:p.side,execMode:p.execMode,tier:p.tier,tag:p.tag,
    score:p.score,estExpR:p.estExpR,entry:p.entry,sl:p.sl,tp1:p.tp1,tp2:p.tp2,
    signalAt:p.signalAt,quoteSourceAt:p.quoteSourceAt,
    study21:p.study21?{
      grade:p.study21.grade,score:p.study21.score,selected:!!p.study21.selected,
      state:p.study21.state,behavior:p.study21.behavior,
      confidence:p.study21.estimate?.confidence||null,n:p.study21.estimate?.n??0
    }:null
  }));
  const combinedErr=[D.err,D.auditErr,meta.extraErr].filter(Boolean).join(' ; ');
  const auditMeta=D.lastAudit||{};
  const lastAuditedBarEnd=(()=>{
    if(Number.isFinite(auditMeta.lastClosedBarEnd))return auditMeta.lastClosedBarEnd;
    const bars=[...allMain,...allS21,...allCf].map(t=>t&&Number.isFinite(t.auditedThrough)?t.auditedThrough:null).filter(x=>x!==null);
    return bars.length?Math.max(...bars):null;
  })();
  return {
    schema:'oi-shadow-daemon-v1',
    source:'tokyo-systemd-shadow-runner',
    mode:'paper_shadow_only_no_live_orders',
    updatedAt:now,
    updatedAtIso:new Date(now).toISOString(),
    run:{
      startedAt:meta.startedAt,
      finishedAt:now,
      durationMs:now-meta.startedAt,
      auditOnly:!!meta.auditOnly,
      style:D.style,
      scope:D.scope,
      slPolicyMode:D.slPolicyMode,
      autoTrackMode:D.autoTrackMode,
      scanned:D.scanned||0,
      failed:D.failed||0,
      rejected:D.rejected||0,
      stateBlocked:D.stateBlocked||0,
      microVetoed:D.microVetoed||0,
      plansFound:(D.plans||[]).length,
      newMainAdded:D.lastAutoAdded||0,
      newStudy21Added:meta.newStudy21Added||0,
      auditActive:auditMeta.activeCnt??0,
      auditComplete:auditMeta.complete??0,
      auditWaiting:auditMeta.waiting??0,
      auditFailed:D.auditFailed||0,
      auditErrors:(auditMeta.errors||[]).slice(0,12),
      lastAuditedBarEnd,
      err:combinedErr,
      runsTotal:meta.runsTotal||1
    },
    inputHealth:{
      runtime:'headless_node',
      unavailableBrowserModules:['capview','whale','gex'],
      passiveDerivatives:meta.passiveDerivatives||null,
      note:'无头守护仅运行加密永续决策引擎，不将 HL 巨鲸或新衍生品接入评分/门控；新开单后会以只读方式随单冻结因果有效的 GEX/HL 被动特征'
    },
    policy:{
      policySha256:policySha,
      snapshot:policySnapshot,
      freezeEpoch:D.freezeEpoch||null
    },
    windowMeta:{
      mainTotal:allMain.length,
      mainClosedTotal:allClosedMain.length,
      mainClosedExported:closedMain.length,
      mainRecentExported:recentMain.length,
      mainTruncated:allClosedMain.length>closedMain.length||allMain.length>recentMain.length,
      study21Total:allS21.length,
      study21ClosedTotal:allClosedS21.length,
      study21ClosedExported:closedStudy21.length,
      study21Truncated:allClosedS21.length>closedStudy21.length,
      counterfactualTotal:allCf.length,
      counterfactualExported:counterfactual.length,
      counterfactualTruncated:allCf.length>counterfactual.length
    },
    mainSummary:{
      verifiedCnt:lgSum.verifiedCnt||0,
      currentPolicyVerifiedCnt:lgSum.currentCohortVerifiedCnt??lgSum.currentPolicyVerifiedCnt??0,
      activeCnt:lgSum.activeCnt||0,
      legacyCnt:lgSum.legacyCnt||0,
      archivedCnt:lgSum.archivedCnt||0,
      winRate:lgSum.wr??lgSum.winRate??null,
      usdPf:lgSum.usdPf??null,
      totUsd:lgSum.totUsd??0,
      strategyTotR:lgSum.strategyTotR??0,
      todayR:lgSum.todayR??0,
      marginReturnPct:lgSum.marginReturnPct??null,
      limitFillRate:lgSum.limitFillRate??null,
      limitFilledCnt:lgSum.limitFilledCnt??0,
      limitCancelledCnt:lgSum.limitCancelledCnt??0,
      limitResolvedCnt:lgSum.limitResolvedCnt??0,
      limitPendingCnt:lgSum.limitPendingCnt??0,
      cohorts:(lgSum.cohorts||[]).slice(0,6)
    },
    mainSelfReview,
    study21Summary:s21,
    currentPlans,
    activeMain,
    recentMain,
    closedMain,
    activeStudy21,
    recentStudy21,
    closedStudy21,
    counterfactual
  };
}

async function runCycle(cfg,overrides={}){
  const startedAt=Date.now();
  const loaded=loadStateFile(cfg.state);
  if(!loaded.ok){
    const finishedAt=Date.now();
    const errSnap={
      schema:'oi-shadow-daemon-v1',
      source:'tokyo-systemd-shadow-runner',
      mode:'paper_shadow_only_no_live_orders',
      updatedAt:finishedAt,
      updatedAtIso:new Date(finishedAt).toISOString(),
      stateCorrupt:true,
      corruptBackupPath:loaded.backupPath||null,
      run:{
        startedAt,finishedAt,durationMs:finishedAt-startedAt,
        auditOnly:!!cfg.auditOnly,style:cfg.style||'swing',scope:cfg.scope||'crypto',
        slPolicyMode:cfg.slPolicyMode||null,
        autoTrackMode:cfg.autoTrackMode||'bucket_cap',
        scanned:0,failed:0,rejected:0,stateBlocked:0,microVetoed:0,plansFound:0,
        newMainAdded:0,newStudy21Added:0,
        auditActive:0,auditComplete:0,auditWaiting:0,auditFailed:0,auditErrors:[],lastAuditedBarEnd:null,
        stateCorrupt:true,
        corruptBackupPath:loaded.backupPath||null,
        err:loaded.error,
        runsTotal:0
      },
      policy:{policySha256:null,snapshot:null,freezeEpoch:null},
      mainSummary:{verifiedCnt:0,currentPolicyVerifiedCnt:0,activeCnt:0,legacyCnt:0,archivedCnt:0,cohorts:[]},
      study21Summary:{version:'focus-21.1',total:0,active:0,arms:{},health:[]},
      currentPlans:[],activeMain:[],recentMain:[],closedMain:[],activeStudy21:[],recentStudy21:[],closedStudy21:[],counterfactual:[]
    };
    return {snap:errSnap,storage:{},stateCorrupt:true,corruptBackupPath:loaded.backupPath||null};
  }
  const saved=loaded.data;
  const runtime=createRuntime({
    storageInit:saved.storage||{},
    fetchImpl:overrides.fetchImpl,
    jget:overrides.jget
  });
  const {ctx,storage}=runtime;
  const D=ctx.DECIDE;
  D.style=cfg.style||'swing';
  D.scope=cfg.scope||'crypto';
  if(cfg.slPolicyMode==='structural_auto_lev'||cfg.slPolicyMode==='precision_tight')D.slPolicyMode=cfg.slPolicyMode;
  D.autoTrackMode=cfg.autoTrackMode||'bucket_cap';
  ctx.__daemon.saveRiskCfg();

  const beforeS21=(D.study21||[]).length;
  const beforeMainIds=new Set((D.ledger||[]).map(t=>t&&t.id).filter(Boolean));
  const beforeS21Ids=new Set((D.study21||[]).map(t=>t&&t.id).filter(Boolean));
  const beforeCfIds=new Set((D.counterfactualLedger||[]).map(t=>t&&t.id).filter(Boolean));
  const beforeResIds=new Set((D.researchEvents||[]).map(t=>t&&t.eventId).filter(Boolean));
  if(cfg.auditOnly){
    await ctx.auditLedgerTrades(false);
  }else{
    await ctx.decideScan(true);
  }
  // Ensure any active trades added on previous cycles are audited even if scan errored early.
  if(D.err&&((D.ledger||[]).some(t=>t.status==='open'||t.status==='pending')||(D.study21||[]).some(t=>t.status==='open'||t.status==='pending'))){
    await ctx.auditLedgerTrades(false);
  }
  /* 只读被动记录 GEX / HL 调仓特征：严格在 decideScan 决策完成之后、仅对本轮新生成的记录打标，
     不改动任何现有开单规则/评分/门控/政策指纹，也不回填历史旧单；快照离线时静默降级绝不报错 */
  let passiveDerivatives=null;
  if(!cfg.auditOnly||overrides.passiveSnapshots){
    try{
      const nowPassive=Date.now();
      let gexSnap=null,whaleSnap=null;
      if(overrides.passiveSnapshots){
        gexSnap=overrides.passiveSnapshots.gex||null;
        whaleSnap=overrides.passiveSnapshots.whale||null;
      }else{
        [gexSnap,whaleSnap]=await Promise.all([
          runtime.jget('gex-snapshot.json',10000).catch(()=>null),
          runtime.jget('hl-whale-cache.json',10000).catch(()=>null)
        ]);
      }
      const pIdx=buildPassiveDerivativesIndex(gexSnap,whaleSnap,nowPassive);
      const mainStamped=stampNewPassiveRecords(D.ledger,beforeMainIds,'id',pIdx,nowPassive);
      const s21Stamped=stampNewPassiveRecords(D.study21,beforeS21Ids,'id',pIdx,nowPassive);
      const cfStamped=stampNewPassiveRecords(D.counterfactualLedger,beforeCfIds,'id',pIdx,nowPassive);
      const resStamped=stampNewPassiveRecords(D.researchEvents,beforeResIds,'eventId',pIdx,nowPassive);
      if(cfStamped>0&&typeof ctx.__daemon.saveCounterfactualLedger==='function')ctx.__daemon.saveCounterfactualLedger();
      if(resStamped>0&&typeof ctx.__daemon.saveResearchEvents==='function')ctx.__daemon.saveResearchEvents();
      passiveDerivatives={
        ...pIdx.health,
        stampedThisCycle:{main:mainStamped,study21:s21Stamped,counterfactual:cfStamped,research:resStamped}
      };
    }catch(_){
      passiveDerivatives={mode:'read_only_post_admission_no_gating',version:PASSIVE_DERIV_VERSION,error:'passive_capture_failed'};
    }
  }
  ctx.__daemon.saveLedger();
  ctx.__daemon.saveStudy21();
  const afterS21=(D.study21||[]).length;
  const runsTotal=(saved.meta?.runsTotal||0)+1;
  const finishedAt=Date.now();
  const snap=buildSnapshot(runtime,{
    startedAt,finishedAt,auditOnly:cfg.auditOnly,
    newStudy21Added:Math.max(0,afterS21-beforeS21),runsTotal,
    passiveDerivatives
  });

  if(!overrides.noWrite){
    writeJsonAtomic(cfg.state,{
      schema:'oi-shadow-state-v1',
      updatedAt:finishedAt,
      meta:{runsTotal,lastDurationMs:finishedAt-startedAt,lastErr:snap.run.err||'',lastAuditFailed:snap.run.auditFailed||0},
      storage:storage.dump()
    });
    writeJsonAtomic(cfg.out,snap);
  }
  return {snap,storage:storage.dump(),stateCorrupt:false};
}

async function selfTest(){
  const assert=require('node:assert/strict');
  const tmpDir=fs.mkdtempSync(path.join(os.tmpdir(),'oi-shadow-selftest-'));
  const statePath=path.join(tmpDir,'state.json');
  const outPath=path.join(tmpDir,'snap.json');
  const now=Date.UTC(2026,11,13,12,16,5);
  const M=60000,H=60*M;
  const first=Math.ceil(now/(5*M))*5*M;
  const mockBars=Array.from({length:300},(_,i)=>{
    const t=first+i*5*M,c=i===0?102.5:101;
    return [t,100.5,i===0?102.5:101.2,100.4,c,10,t+5*M-1];
  });
  const probe=createRuntime({});
  const polSha=probe.ctx.currentPolicySha256();
  const seedStudy=[
    {id:'s21_base72_BTCUSDT_1',arm:'base72',version:'focus-21.1',sym:'BTCUSDT',base:'BTC',tag:'顺势回踩确认',side:'long',execMode:'market',style:'swing',replayVersion:1,tp1Weight:0.72,maxHoldMs:48*H,auditComplete:false,entry:100,sl:98,tp1:102,tp2:105,costPct:0.1,policySha256:polSha,freezeEpoch:now-60000,openedAt:now,filledAt:now,status:'open',hitTp1:false,floatR:0,realizedR:null},
    {id:'s21_base50_BTCUSDT_1',arm:'base50',version:'focus-21.1',sym:'BTCUSDT',base:'BTC',tag:'顺势回踩确认',side:'long',execMode:'market',style:'swing',replayVersion:1,tp1Weight:0.5,maxHoldMs:24*H,auditComplete:false,entry:100,sl:98,tp1:102,tp2:105,costPct:0.1,policySha256:polSha,freezeEpoch:now-60000,openedAt:now,filledAt:now,status:'open',hitTp1:false,floatR:0,realizedR:null}
  ];
  writeJsonAtomic(statePath,{
    schema:'oi-shadow-state-v1',
    updatedAt:now,
    meta:{runsTotal:0},
    storage:{
      oif_risk_cfg:JSON.stringify({policySha256:polSha,freezeEpoch:now-60000}),
      oif_study21_ledger_v1:JSON.stringify(seedStudy)
    }
  });
  const origNow=Date.now;
  Date.now=()=>first+295*5*M;
  try{
    const {snap}=await runCycle(
      {state:statePath,out:outPath,style:'swing',scope:'crypto',autoTrackMode:'bucket_cap',auditOnly:true},
      {jget:async()=>mockBars}
    );
    const byId=Object.fromEntries(snap.recentStudy21.map(r=>[r.id,r]));
    assert.equal(byId.s21_base50_BTCUSDT_1.status,'time_exit');
    assert.equal(byId.s21_base72_BTCUSDT_1.status,'open');
    assert.equal(snap.mode,'paper_shadow_only_no_live_orders');
    assert.equal(snap.study21Summary.total,2);
    assert.ok(fs.existsSync(statePath)&&fs.existsSync(outPath));
    console.log(JSON.stringify({selfTest:'passed',base50Status:byId.s21_base50_BTCUSDT_1.status,base72Status:byId.s21_base72_BTCUSDT_1.status}));
  }finally{
    Date.now=origNow;
    fs.rmSync(tmpDir,{recursive:true,force:true});
  }
}

if(require.main===module){
  const cfg=parseArgs(process.argv.slice(2));
  const run=cfg.selfTest?selfTest():runCycle(cfg).then(({snap,stateCorrupt})=>{
    const ok=!snap.run.err&&!stateCorrupt;
    console.log(JSON.stringify({
      ok,
      stateCorrupt:!!stateCorrupt,
      updatedAt:snap.updatedAtIso,
      durationMs:snap.run.durationMs,
      slPolicyMode:snap.run.slPolicyMode||null,
      scanned:snap.run.scanned,
      failed:snap.run.failed,
      auditFailed:snap.run.auditFailed||0,
      lastAuditedBarEnd:snap.run.lastAuditedBarEnd??null,
      plansFound:snap.run.plansFound,
      mainActive:snap.mainSummary.activeCnt,
      mainVerified:snap.mainSummary.verifiedCnt,
      study21Total:snap.study21Summary.total,
      study21Active:snap.study21Summary.active,
      err:snap.run.err||null
    }));
    if(!ok)process.exitCode=1;
  });
  run.catch(err=>{
    console.error('[shadow-runner] fatal:',err&&err.stack?err.stack:err);
    process.exit(1);
  });
}

module.exports={parseArgs,createRuntime,runCycle,buildSnapshot,loadStateFile,selfTest,buildPassiveDerivativesIndex,extractPassiveFeaturesForTrade,slimTrade};
