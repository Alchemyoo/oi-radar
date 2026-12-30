/* OI Radar Decision Engine v8 — Closed-Candle Research Signals
 * Strategy geometry is retained: 4h/1h or 1h/15m, ATR stops,
 * 72% TP1 scaling and factor-based risk slots.
 * Historical simulations and local OHLC shadow records are separate evidence.
 * No fixed win rate or forward performance is asserted by this module. */
'use strict';
(function(root){
  const TP1_WEIGHT=0.72;
/* C1 结构优先模式可选杠杆阶梯（按全局杠杆上限过滤，支持 15x/20x 上限） */
const C1_LEV_LADDER=[1,2,3,5,10,15,20];
  const REM_WEIGHT=0.28;
  const STABLE_SKIP=new Set([
    'USDCUSDT','FDUSDUSDT','TUSDUSDT','DAIUSDT','USDPUSDT','BUSDUSDT','USDEUSDT','USD1USDT','RLUSDUSDT','BTCDOMUSDT'
  ]);
  const CORE_LEADERS_CRYPTO=['BTCUSDT','ETHUSDT','SOLUSDT','BNBUSDT','XRPUSDT','DOGEUSDT','SUIUSDT','HYPEUSDT','AAVEUSDT','LINKUSDT'];
  const CORE_LEADERS_STOCK=['NVDAUSDT','TSLAUSDT','MSTRUSDT','COINUSDT','AAPLUSDT','MSFTUSDT','AMZNUSDT','METAUSDT','GOOGLUSDT','SPYUSDT','QQQUSDT','SPCXUSDT','XAUUSDT','CLUSDT','BABAUSDT','SOXLUSDT','MUUSDT'];

  const UNDERLYING_GROUP={
    NVDA:'G_NVDA',NVDL:'G_NVDA',
    TSLA:'G_TSLA',TSLL:'G_TSLA',
    AMD:'G_AMD',AMDL:'G_AMD',
    MU:'G_MU',MUU:'G_MU',
    MRVL:'G_MRVL',MVLL:'G_MRVL',
    MSTR:'G_MSTR',MSTU:'G_MSTR',
    SKHYNIX:'G_SKHYNIX',SKHY:'G_SKHYNIX',CSOPSKHYNIX2L:'G_SKHYNIX',
    SAMSUNG:'G_SAMSUNG',CSOPSAMSUNG2L:'G_SAMSUNG',SAMSUNGEM:'G_SAMSUNG',
    SOXL:'G_SEMI_ETF',SOXS:'G_SEMI_ETF',SOXX:'G_SEMI_ETF',SMH:'G_SEMI_ETF',
    QQQ:'G_NDX_ETF',TQQQ:'G_NDX_ETF',SQQQ:'G_NDX_ETF',
    KORU:'G_KR_ETF',EWY:'G_KR_ETF',KODEX200:'G_KR_ETF',
    HK0700:'G_TENCENT',TENCENT:'G_TENCENT',
    CL:'G_OIL',BZ:'G_OIL'
  };

  const LEDGER_KEY='oif_live_ledger_v3';
  const LEDGER_ARCHIVE_KEY='oif_live_ledger_archive_v3';
  const STUDY21_KEY='oif_study21_ledger_v1';
  const LEDGER_COUNTERFACTUAL_KEY='oif_state_counterfactual_v1';
  const RESEARCH_ELIGIBLE_KEY='oif_research_eligible_v1';
  const MAX_TERMINAL_LEDGER=200;
  const MAX_ARCHIVED_LEDGER=500;
  const MAX_COUNTERFACTUAL_TERMINAL=300;
  const MAX_RESEARCH_EVENTS=500;
  const MAX_QUOTE_AGE_MS=15000;
  const MAX_PLAN_TRACK_AGE_MS=15000;

  const DECIDE={
    scope:'all',        /* all | crypto | stock */
    style:'swing',      /* swing (4h+1h) | intraday (1h+15m) */
    sideFilter:'all',   /* all | s_tier | market | long | short */
    showAll:false,
    accountUsd:500,
    maxLossUsd:100,     /* 等额模式下单笔计划硬止损上限（含双边费率+点差），默认 500U×杠杆 最多计划风险 100U（10x≤1.89%、5x≤3.89%、3x≤6.56%）；注：为计划风险非跳价保证 */
    riskUsd:100,
    sizingMode:'fixed_margin', /* fixed_margin (默认：每笔固定按 accountUsd × 可调杠杆 等额开仓，直观对照收益与胜率) | risk_budget (以损定仓) */
    slPolicyMode:'precision_tight', /* precision_tight (固定杠杆·三档精准止损/狙击) | structural_auto_lev (主对照 C1：保留完整结构SL，按计划风险预算反推允许杠杆) */
    autoTrackMode:'bucket_cap', /* bucket_cap (默认：同宏观因子每方向限1笔，防相关币同向堆仓爆亏) | all_signals (全部策略提示单自动入账) | off (仅手动) */
    orderLev:10,        /* 可调杠杆倍数（1x~20x，默认 10x；支持 3x / 5x / 10x 一键切换），动态核算名义仓位、止损容忍度、ROE 与逐仓强平安全线 */
    maxLevCrypto:10,
    maxLevStock:10,
    dailyStopR:2.0,
    feePct:0.08,
    autoRefresh:false,
    timer:null,
    loading:false,
    auditing:false,
    progress:{done:0,total:0,phase:''},
    plans:[],
    study21:[],
    daemonSnap:null,
    daemonSnapLoading:false,
    daemonSnapErr:'',
    daemonSnapAt:0,
    ledgerSource:'auto', /* auto | tokyo | local：自动优先接入 Tokyo 24h 影子主账本用于前向验证与自我纠错体检 */
    plansPolicySha256:null,
    plansStale:false,
    freezeEpoch:null,
    lastAdmission:null,
    rejected:0,
    rejectedStopCap:0,
    vetoedChop:0,
    microVetoed:0,
    microDelayed:0,
    metaVetoed:0,
    metaLabelHardVeto:false, /* 离线严格滚动前推 ROC-AUC≈0.515，积累 >=90 天跨周期实证前默认降级为参考/0.5R半仓提示，不执行硬否决 */
    stateBlocked:0,
    deduped:0,
    regime:{crypto:null,stock:null},
    benchData:{crypto:null,stock:null},
    ledger:[],
    counterfactualLedger:[],
    researchEvents:[],
    ledgerOpen:false,
    storageErr:'',
    cfStorageErr:'',
    updatedAt:0,
    scanned:0,
    failed:0,
    universeGaps:0,
    err:'',
    auditFailed:0,
    auditErr:'',
    lastAudit:null,
    _activeLedgerView:null
  };

  const fin=x=>typeof x==='number'&&Number.isFinite(x);
  const esc=v=>String(v??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  const pct=(v,d=2)=>!fin(v)?'—':(v>=0?'+':'')+v.toFixed(d)+'%';
  const clampLev=v=>{const n=Math.round(parseFloat(v));return (Number.isFinite(n)&&n>=1)?Math.min(20,n):10;};

  /* 零依赖同步 SHA-256（优先复用 MetaLabelCore.sha256HexSync，缺失时用纯数组位运算回退，不依赖 TextEncoder/DataView） */
  const _SHA_K=[
    0x428a2f98,0x71374491,0xb5c0fbcf,0xe9b5dba5,0x3956c25b,0x59f111f1,0x923f82a4,0xab1c5ed5,
    0xd807aa98,0x12835b01,0x243185be,0x550c7dc3,0x72be5d74,0x80deb1fe,0x9bdc06a7,0xc19bf174,
    0xe49b69c1,0xefbe4786,0x0fc19dc6,0x240ca1cc,0x2de92c6f,0x4a7484aa,0x5cb0a9dc,0x76f988da,
    0x983e5152,0xa831c66d,0xb00327c8,0xbf597fc7,0xc6e00bf3,0xd5a79147,0x06ca6351,0x14292967,
    0x27b70a85,0x2e1b2138,0x4d2c6dfc,0x53380d13,0x650a7354,0x766a0abb,0x81c2c92e,0x92722c85,
    0xa2bfe8a1,0xa81a664b,0xc24b8b70,0xc76c51a3,0xd192e819,0xd6990624,0xf40e3585,0x106aa070,
    0x19a4c116,0x1e376c08,0x2748774c,0x34b0bcb5,0x391c0cb3,0x4ed8aa4a,0x5b9cca4f,0x682e6ff3,
    0x748f82ee,0x78a5636f,0x84c87814,0x8cc70208,0x90befffa,0xa4506ceb,0xbef9a3f7,0xc67178f2
  ];
  function sha256HexSync(str){
    if(typeof MetaLabelCore!=='undefined'&&MetaLabelCore&&typeof MetaLabelCore.sha256HexSync==='function'){
      return MetaLabelCore.sha256HexSync(str);
    }
    const s=String(str==null?'':str);
    const bytes=[];
    for(let i=0;i<s.length;i++){
      let cp=s.charCodeAt(i);
      if(cp>=0xd800&&cp<=0xdbff&&i+1<s.length){
        const lo=s.charCodeAt(++i);
        cp=((cp-0xd800)<<10)+(lo-0xdc00)+0x10000;
      }
      if(cp<0x80)bytes.push(cp);
      else if(cp<0x800)bytes.push(0xc0|(cp>>6),0x80|(cp&0x3f));
      else if(cp<0x10000)bytes.push(0xe0|(cp>>12),0x80|((cp>>6)&0x3f),0x80|(cp&0x3f));
      else bytes.push(0xf0|(cp>>18),0x80|((cp>>12)&0x3f),0x80|((cp>>6)&0x3f),0x80|(cp&0x3f));
    }
    const origLen=bytes.length;
    bytes.push(0x80);
    while((bytes.length%64)!==56)bytes.push(0);
    const bitHi=Math.floor(origLen/0x20000000),bitLo=(origLen<<3)>>>0;
    bytes.push((bitHi>>>24)&0xff,(bitHi>>>16)&0xff,(bitHi>>>8)&0xff,bitHi&0xff);
    bytes.push((bitLo>>>24)&0xff,(bitLo>>>16)&0xff,(bitLo>>>8)&0xff,bitLo&0xff);
    let h0=0x6a09e667,h1=0xbb67ae85,h2=0x3c6ef372,h3=0xa54ff53a;
    let h4=0x510e527f,h5=0x9b05688c,h6=0x1f83d9ab,h7=0x5be0cd19;
    const w=new Array(64);
    for(let off=0;off<bytes.length;off+=64){
      for(let i=0;i<16;i++)w[i]=((bytes[off+i*4]<<24)|(bytes[off+i*4+1]<<16)|(bytes[off+i*4+2]<<8)|bytes[off+i*4+3])>>>0;
      for(let i=16;i<64;i++){
        const x=w[i-15],y=w[i-2];
        const s0=((x>>>7)|(x<<25))^((x>>>18)|(x<<14))^(x>>>3);
        const s1=((y>>>17)|(y<<15))^((y>>>19)|(y<<13))^(y>>>10);
        w[i]=(w[i-16]+s0+w[i-7]+s1)>>>0;
      }
      let a=h0,b=h1,c=h2,d=h3,e=h4,f=h5,g=h6,h=h7;
      for(let i=0;i<64;i++){
        const S1=((e>>>6)|(e<<26))^((e>>>11)|(e<<21))^((e>>>25)|(e<<7));
        const ch=(e&f)^((~e)&g);
        const t1=(h+S1+ch+_SHA_K[i]+w[i])>>>0;
        const S0=((a>>>2)|(a<<30))^((a>>>13)|(a<<19))^((a>>>22)|(a<<10));
        const maj=(a&b)^(a&c)^(b&c);
        const t2=(S0+maj)>>>0;
        h=g;g=f;f=e;e=(d+t1)>>>0;d=c;c=b;b=a;a=(t1+t2)>>>0;
      }
      h0=(h0+a)>>>0;h1=(h1+b)>>>0;h2=(h2+c)>>>0;h3=(h3+d)>>>0;
      h4=(h4+e)>>>0;h5=(h5+f)>>>0;h6=(h6+g)>>>0;h7=(h7+h)>>>0;
    }
    return [h0,h1,h2,h3,h4,h5,h6,h7].map(v=>v.toString(16).padStart(8,'0')).join('');
  }
  function canonicalJsonStr(val){
    if(val===null||typeof val!=='object')return JSON.stringify(val);
    if(Array.isArray(val))return '['+val.map(canonicalJsonStr).join(',')+']';
    const keys=Object.keys(val).sort();
    return '{'+keys.map(k=>JSON.stringify(k)+':'+canonicalJsonStr(val[k])).join(',')+'}';
  }
  function currentPolicySnapshot(){
    const lev=clampLev(DECIDE.orderLev);
    const sMode=DECIDE.sizingMode==='risk_budget'?'risk_budget':'fixed_margin';
    const slMode=DECIDE.slPolicyMode==='structural_auto_lev'?'structural_auto_lev':'precision_tight';
    const mlMod=(typeof MetaLabelCore!=='undefined'&&MetaLabelCore&&typeof MetaLabelCore.getActiveModel==='function')?MetaLabelCore.getActiveModel():null;
    return {
      policySchemaVersion:3,
      style:DECIDE.style||'swing',
      sizingMode:sMode,
      slPolicyMode:slMode,
      autoTrackMode:DECIDE.autoTrackMode||'bucket_cap',
      accountUsd:Math.round((parseFloat(DECIDE.accountUsd)||500)*100)/100,
      maxLossUsd:sMode==='fixed_margin'?(Math.round((parseFloat(DECIDE.maxLossUsd)||100)*100)/100):null,
      riskUsd:sMode==='risk_budget'?(Math.round((parseFloat(DECIDE.riskUsd)||100)*100)/100):null,
      orderLev:lev,
      feePct:Math.round((parseFloat(DECIDE.feePct)||0.08)*10000)/10000,
      metaLabelHardVeto:!!DECIDE.metaLabelHardVeto,
      modelSha256:mlMod&&mlMod.modelSha256?mlMod.modelSha256:null,
      featureSchemaSha:(typeof MetaLabelCore!=='undefined'&&MetaLabelCore&&MetaLabelCore.FEATURE_SCHEMA_SHA)?MetaLabelCore.FEATURE_SCHEMA_SHA:null,
      tp1Weight:TP1_WEIGHT,
      remWeight:REM_WEIGHT
    };
  }
  function currentPolicySha256(){
    return sha256HexSync(canonicalJsonStr(currentPolicySnapshot()));
  }
  function syncFreezeEpoch(persist){
    const sha=currentPolicySha256();
    if(DECIDE._lastPolicySha!==sha){
      DECIDE._lastPolicySha=sha;
      DECIDE.freezeEpoch=Date.now();
      if(persist){
        try{
          const prev=JSON.parse(localStorage.getItem('oif_risk_cfg')||'{}')||{};
          localStorage.setItem('oif_risk_cfg',JSON.stringify({...prev,policySha256:sha,freezeEpoch:DECIDE.freezeEpoch}));
        }catch(e){}
      }
    }
    return sha;
  }
  function invalidateStalePlans(reason){
    const sha=syncFreezeEpoch(false);
    if(DECIDE.plans.length&&DECIDE.plansPolicySha256&&DECIDE.plansPolicySha256!==sha){
      DECIDE.plansStale=true;
      for(const p of DECIDE.plans)if(p)p._policyStale=true;
      DECIDE.updatedAt=0;
    }else if(DECIDE.plans.length&&reason){
      /* 即使旧 plans 未打标 policySha256，跨页修改杠杆/风控参数后仍立即标记陈旧禁止直接入账 */
      DECIDE.plansStale=true;
      for(const p of DECIDE.plans)if(p)p._policyStale=true;
      DECIDE.updatedAt=0;
    }
    return sha;
  }
  DECIDE.onPolicyChanged=function(src){
    /* 先持久化新政策指纹与冻结纪元（避免 oif_risk_cfg 残留旧指纹导致重载后纪元被重置），再标记旧计划陈旧 */
    syncFreezeEpoch(true);
    invalidateStalePlans(src||'policy_changed');
  };

  try{
    const rk=JSON.parse(localStorage.getItem('oif_risk_cfg')||'null');
    if(rk){
      if(Number.isFinite(+rk.accountUsd)&&+rk.accountUsd>=10)DECIDE.accountUsd=+rk.accountUsd;
      if(Number.isFinite(+rk.maxLossUsd)&&+rk.maxLossUsd>=5)DECIDE.maxLossUsd=+rk.maxLossUsd;
      if(Number.isFinite(+rk.riskUsd)&&+rk.riskUsd>0)DECIDE.riskUsd=+rk.riskUsd;
      if(Number.isFinite(+rk.feePct)&&+rk.feePct>=0)DECIDE.feePct=+rk.feePct;
      if(Number.isFinite(+rk.orderLev)&&+rk.orderLev>=1){
        const lv=clampLev(rk.orderLev);
        DECIDE.orderLev=lv;DECIDE.maxLevCrypto=lv;DECIDE.maxLevStock=lv;
      }
      if(rk.sizingMode==='fixed_margin'||rk.sizingMode==='risk_budget')DECIDE.sizingMode=rk.sizingMode;
      if(rk.slPolicyMode==='precision_tight'||rk.slPolicyMode==='structural_auto_lev')DECIDE.slPolicyMode=rk.slPolicyMode;
      if(rk.autoTrackMode==='all_signals'||rk.autoTrackMode==='bucket_cap'||rk.autoTrackMode==='off')DECIDE.autoTrackMode=rk.autoTrackMode;
      if(typeof rk.policySha256==='string'&&fin(+rk.freezeEpoch)&&+rk.freezeEpoch>0){
        DECIDE._lastPolicySha=rk.policySha256;
        DECIDE.freezeEpoch=+rk.freezeEpoch;
      }
    }
    const lg=JSON.parse(localStorage.getItem(LEDGER_KEY)||'[]');
    if(Array.isArray(lg))DECIDE.ledger=lg;
    const cfLg=JSON.parse(localStorage.getItem(LEDGER_COUNTERFACTUAL_KEY)||'[]');
    if(Array.isArray(cfLg))DECIDE.counterfactualLedger=cfLg;
    const reLg=JSON.parse(localStorage.getItem(RESEARCH_ELIGIBLE_KEY)||'[]');
    if(Array.isArray(reLg))DECIDE.researchEvents=reLg;
    const s21=JSON.parse(localStorage.getItem(STUDY21_KEY)||'[]');
    if(Array.isArray(s21))DECIDE.study21=s21;
  }catch(e){}
  syncFreezeEpoch(false);

  function fixedMarginRiskBudget(){
    if(DECIDE.sizingMode==='risk_budget')return null;
    const margin=Math.max(10,parseFloat(DECIDE.accountUsd)||500);
    const lev=clampLev(DECIDE.orderLev);
    const notional=margin*lev;
    const rawCap=parseFloat(DECIDE.maxLossUsd);
    const maxLoss=Math.max(5,Math.min(margin*0.90,fin(rawCap)&&rawCap>0?rawCap:100));
    return {margin,lev,notional,maxLossUsd:maxLoss,totalRiskPct:maxLoss/notional};
  }
  function effectiveMaxStopPct(isSwing,isSk,costFrac){
    const lev=clampLev(DECIDE.orderLev);
    const liqSafe=Math.max(0.015,(1/lev)-0.022);
    const structCap=isSwing?(isSk?0.060:0.070):(isSk?0.040:0.048);
    const fm=fixedMarginRiskBudget();
    /* 结构优先·自动配杠杆模式 (C1)：保留完整结构止损上限（仅按最高 1x 安全线约束），后续按 L_allowed 反推允许杠杆 */
    if(fm&&DECIDE.slPolicyMode==='structural_auto_lev')return structCap;
    const baseCap=Math.min(structCap,liqSafe);
    if(!fm)return baseCap;
    const cf=(fin(costFrac)&&costFrac>=0)?costFrac:((fin(DECIDE.feePct)?DECIDE.feePct:0.08)/100+0.0002);
    /* 严格扣减双边费率+点差并留 0.01% 余量，确保 notional × (stopPct + costFrac) 100% <= maxLossUsd */
    const budgetStop=fm.totalRiskPct-cf-0.0001;
    if(!(budgetStop>0.0025))return 0.0025;
    return Math.min(baseCap,budgetStop);
  }
  function precisionStopProfile(isSwing,isSk,costFrac){
    const lev=clampLev(DECIDE.orderLev);
    const liqSafe=Math.max(0.015,(1/lev)-0.022);
    const structCap=isSwing?(isSk?0.060:0.070):(isSk?0.040:0.048);
    const fm=fixedMarginRiskBudget();
    if(fm&&DECIDE.slPolicyMode==='structural_auto_lev'){
      /* 主对照 C1：完整结构 SL（不缩结构窗、不压 ATR 倍数），按预算自动匹配杠杆 */
      const minStop=isSk?(isSwing?0.011:0.012):(isSwing?0.014:0.013);
      return {
        fm,lev,baseCap:structCap,maxStop:structCap,isTight:false,ultraTight:false,midTight:false,
        allowSniper:false,autoLevFromStructure:true,slAtr:isSwing?1.8:2.1,slBuf:0.32,swLookback:8,minStop,minBreathAtr:0
      };
    }
    const baseCap=Math.min(structCap,liqSafe);
    const maxStop=effectiveMaxStopPct(isSwing,isSk,costFrac);
    /* 三档平滑止损策略：
       1) 极紧精准档 (maxStop<=2.4%，如 10x/15x/20x 配 $100 止损)：近3根结构 + 1.15/1.25ATR + 狙击限价优化；
       2) 均衡精准档 (2.4%<maxStop<=5.0%，如 5x 配 $100 止损 <=3.89%)：近5根结构 + 1.45/1.60ATR + 狙击限价优化；
       3) 完整结构档 (maxStop>5.0%，如 3x 配 $100 止损 <=6.56% 或以损定仓)：近8根完整结构 + 1.8/2.1ATR，仍受 $maxLossUsd 硬顶约束。 */
    const ultraTight=!!(fm&&maxStop<=0.024);
    const midTight=!!(fm&&!ultraTight&&maxStop<=0.050);
    const isTight=ultraTight||midTight;
    const slAtr=ultraTight?(isSwing?1.15:1.05):(midTight?(isSwing?1.45:1.35):(isSwing?1.8:2.0));
    const slBuf=ultraTight?0.16:(midTight?0.22:0.32);
    const swLookback=ultraTight?3:(midTight?5:8);
    const minStop=ultraTight?(isSk?0.0045:0.0055):(midTight?(isSk?0.0075:0.0085):(isSk?(isSwing?0.011:0.012):(isSwing?0.014:0.013)));
    /* 波段 4h+1h 止损呼吸底线定为 1.00 ATR（84 笔全量复盘 <1.00 ATR 胜率 33.3%/-1.47R/PF 0.63，1.00~1.10 ATR 为 75%/+2.97R 保留不误杀）；日内维持 0.72 不变 */
    const minBreathAtr=isTight?(isSwing?1.00:0.72):0;
    const allowSniper=!!(fm&&(isTight||maxStop<baseCap));
    return {fm,lev,baseCap,maxStop,isTight,ultraTight,midTight,allowSniper,autoLevFromStructure:false,slAtr,slBuf,swLookback,minStop,minBreathAtr};
  }

  function saveRiskCfg(){
    try{
      const lv=clampLev(DECIDE.orderLev);
      DECIDE.orderLev=lv;DECIDE.maxLevCrypto=lv;DECIDE.maxLevStock=lv;
      const prevSha=DECIDE._lastPolicySha;
      const nextSha=syncFreezeEpoch(false);
      if(prevSha&&prevSha!==nextSha)invalidateStalePlans('save_risk_cfg');
      const prev=JSON.parse(localStorage.getItem('oif_risk_cfg')||'{}')||{};
      const next={...prev,accountUsd:DECIDE.accountUsd,maxLossUsd:DECIDE.maxLossUsd,orderLev:lv,riskUsd:DECIDE.riskUsd,feePct:DECIDE.feePct,sizingMode:DECIDE.sizingMode,slPolicyMode:DECIDE.slPolicyMode,autoTrackMode:DECIDE.autoTrackMode,policySha256:nextSha,freezeEpoch:DECIDE.freezeEpoch};
      localStorage.setItem('oif_risk_cfg',JSON.stringify(next));
      if(typeof SmcState!=='undefined'&&SmcState.RISK){
        SmcState.RISK.accountUsd=DECIDE.accountUsd;
        SmcState.RISK.maxLossUsd=DECIDE.maxLossUsd;
        SmcState.RISK.leverage=lv;
        SmcState.RISK.riskUsd=DECIDE.riskUsd;
        SmcState.RISK.feePct=DECIDE.feePct;
        SmcState.RISK.sizingMode=DECIDE.sizingMode;
      }
    }catch(e){}
  }
  function loadArchivedLedger(){
    try{
      const arr=JSON.parse(localStorage.getItem(LEDGER_ARCHIVE_KEY)||'[]');
      return Array.isArray(arr)?arr:[];
    }catch(e){return []}
  }
  function allLedgerRecords(){
    const arc=loadArchivedLedger();
    if(!arc.length)return {records:DECIDE.ledger.slice(),archivedCnt:0};
    const seen=new Set(),out=[];
    let archivedCnt=0;
    for(const t of DECIDE.ledger){
      if(!t)continue;
      if(t.id)seen.add(t.id);
      out.push(t);
    }
    for(const t of arc){
      if(!t||(t.id&&seen.has(t.id)))continue;
      if(t.id)seen.add(t.id);
      out.push(t);
      archivedCnt++;
    }
    return {records:out,archivedCnt};
  }
  function saveLedger(){
    const fullSnapshot=DECIDE.ledger.slice();
    const active=[],terminal=[];
    for(const t of fullSnapshot){
      if(t&&(t.status==='open'||t.status==='pending'))active.push(t);
      else if(t)terminal.push(t);
    }
    /* 先写归档成功，再允许裁剪主表；若归档写入抛出 QuotaExceededError，无损保留全部内存/主表记录并显式告警，严禁静默丢账 */
    if(terminal.length>MAX_TERMINAL_LEDGER){
      const overflow=terminal.slice(MAX_TERMINAL_LEDGER);
      const keptTerminal=terminal.slice(0,MAX_TERMINAL_LEDGER);
      const keepSet=new Set([...active,...keptTerminal]);
      const oldArc=loadArchivedLedger();
      const seenArc=new Set(),deduped=[];
      for(const item of [...overflow,...oldArc]){
        if(!item)continue;
        if(item.id){
          if(seenArc.has(item.id))continue;
          seenArc.add(item.id);
        }
        deduped.push(item);
        if(deduped.length>=MAX_ARCHIVED_LEDGER)break;
      }
      try{
        localStorage.setItem(LEDGER_ARCHIVE_KEY,JSON.stringify(deduped));
      }catch(arcErr){
        DECIDE.ledger=fullSnapshot;
        DECIDE.storageErr='本地归档库写入失败（存储空间不足）：已保留全部内存账本记录，请及时点击导出备份';
        try{localStorage.setItem(LEDGER_KEY,JSON.stringify(fullSnapshot))}catch(eMain){}
        if(typeof toast==='function')toast(DECIDE.storageErr);
        return false;
      }
      const trimmed=fullSnapshot.filter(t=>keepSet.has(t));
      try{
        localStorage.setItem(LEDGER_KEY,JSON.stringify(trimmed));
        DECIDE.ledger=trimmed;
        DECIDE.storageErr='';
        return true;
      }catch(mainErr){
        /* 主表写入失败时回滚归档库至写入前状态，避免最旧归档记录被不可逆截断 */
        try{localStorage.setItem(LEDGER_ARCHIVE_KEY,JSON.stringify(oldArc))}catch(rbErr){}
        DECIDE.ledger=fullSnapshot;
        DECIDE.storageErr='主账本持久化写入失败（存储空间不足）：已保留全部内存记录';
        if(typeof toast==='function')toast(DECIDE.storageErr);
        return false;
      }
    }
    try{
      localStorage.setItem(LEDGER_KEY,JSON.stringify(fullSnapshot));
      DECIDE.storageErr='';
      return true;
    }catch(e){
      DECIDE.storageErr='账本存储写入失败：'+(e&&e.message||e);
      if(typeof toast==='function')toast(DECIDE.storageErr);
      return false;
    }
  }
  function saveCounterfactualLedger(){
    const full=DECIDE.counterfactualLedger.slice();
    const active=[],terminal=[];
    for(const t of full){
      if(t&&(t.status==='open'||t.status==='pending'))active.push(t);
      else if(t)terminal.push(t);
    }
    const next=terminal.length>MAX_COUNTERFACTUAL_TERMINAL?[...active,...terminal.slice(0,MAX_COUNTERFACTUAL_TERMINAL)]:full;
    try{
      localStorage.setItem(LEDGER_COUNTERFACTUAL_KEY,JSON.stringify(next));
      DECIDE.counterfactualLedger=next;
      DECIDE.cfStorageErr='';
      return true;
    }catch(e){
      DECIDE.cfStorageErr='反事实纸面队列存储写入失败：'+(e&&e.message||e);
      return false;
    }
  }
  function saveStudy21(){
    try{
      /* 活跃 (open/pending) 研究记录 100% 无损保留，1200 条上限仅裁剪已终结记录 */
      const full=Array.isArray(DECIDE.study21)?DECIDE.study21.slice():[];
      const active=[],terminal=[];
      for(const t of full){
        if(t&&(t.status==='open'||t.status==='pending'))active.push(t);
        else if(t)terminal.push(t);
      }
      const keepTerminal=terminal.slice(0,1200);
      const keepSet=new Set([...active,...keepTerminal]);
      const next=full.filter(t=>keepSet.has(t));
      localStorage.setItem(STUDY21_KEY,JSON.stringify(next));
      DECIDE.study21=next;
    }catch(e){}
  }
  function saveResearchEvents(){
    try{
      if(DECIDE.researchEvents.length>MAX_RESEARCH_EVENTS){
        DECIDE.researchEvents=DECIDE.researchEvents.slice(0,MAX_RESEARCH_EVENTS);
      }
      localStorage.setItem(RESEARCH_ELIGIBLE_KEY,JSON.stringify(DECIDE.researchEvents));
      return true;
    }catch(e){return false}
  }
  /* 独立研究 eligible 事件记录：即便因去重/因子限额/门控未进入主账本，仍冻结源时间、输入hash、模型与政策快照，与账户风险槽位完全隔离 */
  function recordResearchEligibleEvent(plan,admission){
    if(!plan||!plan.sym)return null;
    const now=Date.now();
    const evId=`ev_${plan.sym}_${plan.signalAt||plan.planCreatedAt||now}_${(plan.policySha256||currentPolicySha256()).slice(0,8)}`;
    const sz=admission&&admission.sizing?admission.sizing:calcSizing(plan);
    const feeOpen=fin(DECIDE.feePct)?DECIDE.feePct/2:0.04;
    const feeClose=fin(DECIDE.feePct)?DECIDE.feePct/2:0.04;
    const ltfStepMs=DECIDE.style==='intraday'?900000:3600000;
    const waitUntil=plan.execMode==='limit'?(now+8*ltfStepMs):now;
    const maxHold=DECIDE.style==='swing'?48*3600000:44*900000;
    const rec={
      eventId:evId,
      symbol:plan.sym,
      assetClass:plan.isStock?'stock_perp':'crypto_perp',
      side:plan.side,
      strategy:plan.tag||'',
      timeframe:DECIDE.style==='intraday'?'15m':'1h',
      regime:plan.marketState?.regime||plan.marketState?.state||null,
      signalClosedAt:fin(plan.signalAt)?plan.signalAt:null,
      observedAt:now,
      sourceAsOfByFeed:{
        quoteSourceAt:fin(plan.quoteSourceAt)?plan.quoteSourceAt:null,
        quoteReceivedAt:fin(plan.quoteReceivedAt)?plan.quoteReceivedAt:null,
        featureAsOf:plan.metaLabel?.featureAsOf??null,
        flow5mAsOf:plan.metaLabel?.flow5mAsOf??null
      },
      inputHash:plan.inputHash||null,
      featureSchemaSha:plan.metaLabel?.featureSchemaSha||((typeof MetaLabelCore!=='undefined'&&MetaLabelCore?.FEATURE_SCHEMA_SHA)||null),
      modelSha:plan.metaLabel?.modelSha256||null,
      featureVector:plan.metaLabel?.featureValues||null,
      missingKeys:Array.isArray(plan.metaLabel?.missingKeys)?plan.metaLabel.missingKeys.slice():[],
      pLR:fin(plan.metaLabel?.probLr)?plan.metaLabel.probLr:null,
      pLGB:fin(plan.metaLabel?.probLgb)?plan.metaLabel.probLgb:null,
      policySha:plan.policySha256||currentPolicySha256(),
      freezeEpoch:plan.freezeEpoch||DECIDE.freezeEpoch||now,
      sizingMode:sz?.sizingMode||DECIDE.sizingMode,
      slPolicyMode:plan.slPolicyMode||DECIDE.slPolicyMode,
      autoTrackMode:DECIDE.autoTrackMode||'bucket_cap',
      margin:sz?.margin10x??DECIDE.accountUsd,
      leverage:sz?.leverage??clampLev(DECIDE.orderLev),
      maxLoss:DECIDE.maxLossUsd,
      execMode:plan.execMode,
      entry:plan.entry,
      structuralSL:fin(plan.structuralSl)?plan.structuralSl:plan.sl,
      finalSL:plan.sl,
      tp1:plan.tp1,
      tp2:plan.tp2,
      waitUntil,
      maxHold,
      admittedToLedger:!!(admission&&admission.ok),
      admissionReason:admission?admission.reason:'recorded',
      fillStatus:admission&&admission.ok?(plan.execMode==='market'?'filled':'pending'):'not_admitted',
      fillSource:'shadow_5m_ohlc',
      filledAt:admission&&admission.ok&&plan.execMode==='market'?now:null,
      fillPx:admission&&admission.ok&&plan.execMode==='market'?plan.entry:null,
      closedAt:null,exitPx:null,reason:null,unresolved:true,
      feeOpen,feeClose,
      spread:fin(plan.spreadPct)?plan.spreadPct:null,
      slippage:null,funding:null,costMissing:['slippage','funding'],
      unitRiskAtFill:sz?.effectiveRiskUsd??null,
      netR:null,pnlUsd:null,
      direction1h:null,direction4h:null,direction48h:null
    };
    const passiveEv=captureBrowserPassiveFeatures(plan.sym,plan.side,plan.entry,now);
    if(passiveEv)rec.passiveFeatures=passiveEv;
    const idx=DECIDE.researchEvents.findIndex(x=>x&&x.eventId===evId);
    if(idx>=0)DECIDE.researchEvents[idx]=rec;
    else DECIDE.researchEvents.unshift(rec);
    saveResearchEvents();
    return rec;
  }
  function isTradeInCurrentPolicyEpoch(t,curSha,curEpoch){
    if(!t||!curSha||t.policySha256!==curSha)return false;
    if(fin(curEpoch)&&curEpoch>0){
      if(fin(t.freezeEpoch)&&t.freezeEpoch>0&&t.freezeEpoch!==curEpoch)return false;
      if(!fin(t.openedAt)||t.openedAt<curEpoch)return false;
    }
    return true;
  }
  function hydrateStudy21Stat(st){
    if(!st||typeof st!=='object')return st;
    const isInf=st.pf===Infinity||st.pf==='Infinity'||st.pfInfinite===true;
    return isInf?{...st,pf:'Infinity',pfInfinite:true}:{...st};
  }
  function hydrateStudy21Summary(s){
    if(!s||typeof s!=='object')return null;
    const out={...s};
    if(s.arms&&typeof s.arms==='object'){
      out.arms={};
      for(const [k,v] of Object.entries(s.arms))out.arms[k]=hydrateStudy21Stat(v);
    }
    if(s.paired&&typeof s.paired==='object'){
      out.paired={};
      for(const [pk,pv] of Object.entries(s.paired)){
        if(!pv||typeof pv!=='object'){out.paired[pk]=pv;continue}
        const cp={...pv};
        for(const armKey of ['base72','base50','sel72','sel50']){
          if(cp[armKey])cp[armKey]=hydrateStudy21Stat(cp[armKey]);
        }
        out.paired[pk]=cp;
      }
    }
    if(Array.isArray(s.health)){
      out.health=s.health.map(h=>{
        if(!h||typeof h!=='object')return h;
        const regs=h.regimes&&typeof h.regimes==='object'
          ?Object.fromEntries(Object.entries(h.regimes).map(([rk,rv])=>[rk,hydrateStudy21Stat(rv)]))
          :h.regimes;
        return {...h,all:hydrateStudy21Stat(h.all),d30:hydrateStudy21Stat(h.d30),regimes:regs};
      });
    }
    return out;
  }
  function normalizeDaemonTrade(t,snap){
    if(!t)return null;
    const pol=snap?.policy?.snapshot||{};
    /* 严禁替缺证/历史记录伪造 replayVersion=1 或回填快照当前政策指纹，缺证行仅作展示绝不计达标 */
    const rv=fin(t.replayVersion)?t.replayVersion:null;
    const pSha=(typeof t.policySha256==='string'&&t.policySha256)?t.policySha256:null;
    const regTxt=(t.regime&&t.regime!=='unknown')?` · ${t.regime}`:'';
    return {
      ...t,
      base:t.base||t.sym,
      style:t.style||snap?.run?.style||'swing',
      isStock:!!t.isStock,
      sizingMode:t.sizingMode||pol.sizingMode||'fixed_margin',
      marginUsd:fin(t.marginUsd)?t.marginUsd:(fin(pol.accountUsd)?pol.accountUsd:500),
      leverage:fin(t.leverage)?t.leverage:(fin(pol.orderLev)?pol.orderLev:10),
      riskScale:fin(t.riskScale)?t.riskScale:1,
      replayVersion:rv,
      policySha256:pSha,
      freezeEpoch:fin(t.freezeEpoch)?t.freezeEpoch:null,
      note:t.note||`${t.tag||'Tokyo影子'}${regTxt}`
    };
  }
  function daemonMainView(snap){
    if(!snap||snap.schema!=='oi-shadow-daemon-v1')return null;
    const ms=snap.mainSummary||{};
    const rawList=[...(snap.activeMain||[]),...(snap.closedMain||[]),...(snap.recentMain||[])];
    const byId=new Map();
    const termSet=new Set([...CLOSED_LEDGER_STATUSES,'cancelled']);
    for(const item of rawList){
      const nt=normalizeDaemonTrade(item,snap);
      if(!nt||!nt.id)continue;
      const prev=byId.get(nt.id);
      if(!prev||(termSet.has(nt.status)&&!termSet.has(prev.status))||((nt.auditedThrough||0)>(prev.auditedThrough||0))){
        byId.set(nt.id,nt);
      }
    }
    const records=[...byId.values()].sort((a,b)=>(b.openedAt||0)-(a.openedAt||0));
    const closedRecords=records.filter(t=>CLOSED_LEDGER_STATUSES.includes(t.status)&&t.replayVersion===1&&t.auditComplete===true&&!t.auditError&&fin(t.realizedR));
    const cohorts=Array.isArray(ms.cohorts)?ms.cohorts:[];
    /* 严禁回退到 cohorts[0]（旧政策队列）或抹除显式 0，当前政策进度必须严格来自 isCurrentPolicy 队列或显式 currentPolicyVerifiedCnt */
    const curCohort=cohorts.find(c=>c&&c.isCurrentPolicy===true)||null;
    const msWinRate=fin(ms.winRate)?ms.winRate:(fin(ms.wr)?ms.wr:(()=>{
      const cs=cohorts.filter(c=>fin(c?.wr)&&c.verifiedCnt>0);
      const tot=cs.reduce((a,c)=>a+c.verifiedCnt,0);
      return tot>0?cs.reduce((a,c)=>a+c.wr*c.verifiedCnt,0)/tot:null;
    })());
    const verifiedCnt=fin(ms.verifiedCnt)?ms.verifiedCnt:closedRecords.length;
    const curVerCnt=fin(ms.currentPolicyVerifiedCnt)
      ?ms.currentPolicyVerifiedCnt
      :(fin(curCohort?.verifiedCnt)?curCohort.verifiedCnt:0);
    const limClosed=closedRecords.filter(t=>t.execMode==='limit').length;
    const limOpenFilled=records.filter(t=>t.execMode==='limit'&&t.status==='open'&&fin(t.filledAt)).length;
    const limFilled=fin(ms.limitFilledCnt)&&ms.limitResolvedCnt>0?ms.limitFilledCnt:(limClosed+limOpenFilled);
    const limCanc=fin(ms.limitCancelledCnt)&&ms.limitResolvedCnt>0?ms.limitCancelledCnt:records.filter(t=>t.execMode==='limit'&&t.status==='cancelled').length;
    const limPend=fin(ms.limitPendingCnt)?ms.limitPendingCnt:records.filter(t=>t.execMode==='limit'&&t.status==='pending').length;
    const limRes=fin(ms.limitResolvedCnt)&&ms.limitResolvedCnt>0?ms.limitResolvedCnt:(limFilled+limCanc);
    const limFillRate=fin(ms.limitFillRate)?ms.limitFillRate:(limRes>0?(limFilled/limRes*100):null);
    const summary={
      closedCnt:verifiedCnt,
      verifiedCnt,
      currentCohortVerifiedCnt:curVerCnt,
      legacyCnt:ms.legacyCnt||0,
      archivedCnt:ms.archivedCnt||0,
      activeCnt:fin(ms.activeCnt)?ms.activeCnt:records.filter(t=>t.status==='open'||t.status==='pending').length,
      wr:msWinRate,
      usdPf:ms.usdPf??null,
      totUsd:ms.totUsd??0,
      strategyTotR:ms.strategyTotR??0,
      todayR:ms.todayR??0,
      marginReturnPct:fin(ms.marginReturnPct)?ms.marginReturnPct:(curCohort?.marginReturnPct??null),
      limitFillRate:limFillRate,
      limitFilledCnt:limFilled,
      limitCancelledCnt:limCanc,
      limitResolvedCnt:limRes,
      limitPendingCnt:limPend,
      mixedUnits:cohorts.length>1,
      cohorts,
      currentPolicySha256:snap.policy?.policySha256||currentPolicySha256(),
      freezeEpoch:snap.policy?.freezeEpoch??null,
      circuitTripped:(ms.todayR??0)<=-DECIDE.dailyStopR
    };
    const counterfactual=(snap.counterfactual||[]).map(t=>normalizeDaemonTrade(t,snap)).filter(Boolean);
    return {
      records,
      closedRecords,
      summary,
      counterfactual,
      mainSelfReview:snap.mainSelfReview||null,
      windowMeta:snap.windowMeta||null,
      run:snap.run||null,
      policySha:snap.policy?.policySha256||currentPolicySha256(),
      policySnapshot:snap.policy?.snapshot||currentPolicySnapshot(),
      freezeEpoch:snap.policy?.freezeEpoch??DECIDE.freezeEpoch,
      updatedAt:snap.updatedAt||null,
      updatedAtIso:snap.updatedAtIso||'',
      runsTotal:snap.run?.runsTotal||1
    };
  }
  function resolveLedgerView(localSum){
    const dm=daemonMainView(DECIDE.daemonSnap);
    const tokyoHasData=!!(dm&&((dm.summary.verifiedCnt||0)>0||(dm.summary.activeCnt||0)>0||dm.records.length>0));
    const localN=(localSum.verifiedCnt||0)+(localSum.activeCnt||0);
    const tokyoN=tokyoHasData?((dm.summary.verifiedCnt||0)+(dm.summary.activeCnt||0)):0;
    const useTokyo=tokyoHasData&&(DECIDE.ledgerSource==='tokyo'||(DECIDE.ledgerSource!=='local'&&tokyoN>localN));
    return {
      isTokyo:useTokyo,
      tokyoAvailable:tokyoHasData,
      sum:useTokyo?dm.summary:localSum,
      rows:useTokyo?dm.records.slice(0,30):DECIDE.ledger.slice(0,20),
      closedAsc:useTokyo
        ?dm.closedRecords.slice().sort((a,b)=>(a.closedAt||a.openedAt)-(b.closedAt||b.openedAt))
        :allLedgerRecords().records.filter(isValidVerifiedClosedTrade).sort((a,b)=>(a.closedAt||a.openedAt)-(b.closedAt||b.openedAt)),
      daemon:dm,
      localCount:localSum.verifiedCnt||0,
      tokyoCount:dm?dm.summary.verifiedCnt||0:0
    };
  }
  function getSelfReviewAnalysis(sourceMode){
    const sr=typeof LedgerSelfReview!=='undefined'?LedgerSelfReview:(root&&root.LedgerSelfReview?root.LedgerSelfReview:null);
    if(!sr||typeof sr.analyze!=='function')return null;
    const lv=resolveLedgerView(ledgerSummary());
    const useTokyo=sourceMode==='tokyo'?(!!lv.daemon):(sourceMode==='local'?false:lv.isTokyo);
    if(useTokyo&&lv.daemon){
      /* 若远程快照已附带生产端全量主账本计算的 mainSelfReview，直接复用并标示窗口元数据，避免因导出截断产生全量与窗口口径不一致 */
      if(lv.daemon.mainSelfReview&&typeof lv.daemon.mainSelfReview==='object'){
        return {
          ...lv.daemon.mainSelfReview,
          fromFullProducerLedger:true,
          windowMeta:lv.daemon.windowMeta||null
        };
      }
      const ana=sr.analyze({
        activeAndMain:lv.daemon.records.slice(),
        archived:[],
        counterfactual:lv.daemon.counterfactual.slice(),
        researchEligibleEvents:[],
        policySha256:lv.daemon.policySha,
        policySnapshot:lv.daemon.policySnapshot,
        freezeEpoch:lv.daemon.freezeEpoch
      });
      return {...ana,fromFullProducerLedger:false,windowMeta:lv.daemon.windowMeta||null};
    }
    return sr.analyze({
      activeAndMain:DECIDE.ledger.slice(),
      archived:loadArchivedLedger(),
      counterfactual:DECIDE.counterfactualLedger.slice(),
      researchEligibleEvents:DECIDE.researchEvents.slice(),
      policySha256:currentPolicySha256(),
      policySnapshot:currentPolicySnapshot(),
      freezeEpoch:DECIDE.freezeEpoch
    });
  }
  function exportFullLedgerJson(){
    const localSum=ledgerSummary();
    const lv=resolveLedgerView(localSum);
    const s21Local=typeof Study21!=='undefined'?Study21.summarize(DECIDE.study21,Date.now(),currentPolicySha256(),DECIDE.freezeEpoch):null;
    const msUi=typeof MarketStateUi!=='undefined'?MarketStateUi:(root&&root.MarketStateUi?root.MarketStateUi:null);
    const payload=lv.isTokyo&&lv.daemon?{
      exportedAt:new Date().toISOString(),
      schemaVersion:'ledger-export-v2-tokyo',
      source:'tokyo-systemd-shadow-runner',
      runsTotal:lv.daemon.runsTotal,
      snapshotUpdatedAt:lv.daemon.updatedAtIso,
      policySha256:lv.daemon.policySha,
      policySnapshot:lv.daemon.policySnapshot,
      freezeEpoch:lv.daemon.freezeEpoch,
      windowMeta:lv.daemon.windowMeta||null,
      summary:lv.sum,
      selfReview:getSelfReviewAnalysis('tokyo'),
      cohorts:lv.sum.cohorts||[],
      activeAndMain:lv.daemon.records.slice(),
      counterfactual:lv.daemon.counterfactual.slice(),
      study21Summary:hydrateStudy21Summary(DECIDE.daemonSnap?.study21Summary||null),
      activeStudy21:Array.isArray(DECIDE.daemonSnap?.activeStudy21)?DECIDE.daemonSnap.activeStudy21.slice():[],
      closedStudy21:Array.isArray(DECIDE.daemonSnap?.closedStudy21)?DECIDE.daemonSnap.closedStudy21.slice():(DECIDE.daemonSnap?.recentStudy21||[]),
      marketStateForward:(msUi&&typeof msUi.exportPayload==='function')?msUi.exportPayload(lv.daemon.records,lv.daemon.counterfactual):null
    }:{
      exportedAt:new Date().toISOString(),
      schemaVersion:'ledger-export-v2',
      policySha256:currentPolicySha256(),
      policySnapshot:currentPolicySnapshot(),
      freezeEpoch:DECIDE.freezeEpoch,
      capacityPolicy:{active:'unbounded_lossless',mainTerminalMax:MAX_TERMINAL_LEDGER,archiveTerminalMax:MAX_ARCHIVED_LEDGER,counterfactualTerminalMax:MAX_COUNTERFACTUAL_TERMINAL,researchEventsMax:MAX_RESEARCH_EVENTS},
      summary:localSum,
      selfReview:getSelfReviewAnalysis('local'),
      cohorts:localSum.cohorts||[],
      activeAndMain:DECIDE.ledger.slice(),
      archived:loadArchivedLedger(),
      counterfactual:DECIDE.counterfactualLedger.slice(),
      researchEligibleEvents:DECIDE.researchEvents.slice(),
      study21Summary:hydrateStudy21Summary(s21Local),
      activeStudy21:DECIDE.study21.filter(t=>t&&(t.status==='open'||t.status==='pending')),
      closedStudy21:DECIDE.study21.filter(t=>t&&CLOSED_LEDGER_STATUSES.includes(t.status)),
      study21:DECIDE.study21.slice(),
      marketStateForward:(msUi&&typeof msUi.exportPayload==='function')?msUi.exportPayload(DECIDE.ledger,DECIDE.counterfactualLedger):null
    };
    try{
      if(typeof Blob!=='undefined'&&typeof URL!=='undefined'&&typeof URL.createObjectURL==='function'&&typeof document!=='undefined'&&typeof document.createElement==='function'){
        const blob=new Blob([JSON.stringify(payload,null,2)],{type:'application/json;charset=utf-8'});
        const url=URL.createObjectURL(blob);
        const aEl=document.createElement('a');
        aEl.href=url;
        aEl.download=`oi-radar-${lv.isTokyo?'tokyo-':''}shadow-ledger-${new Date().toISOString().slice(0,10)}.json`;
        if(document.body&&typeof document.body.appendChild==='function')document.body.appendChild(aEl);
        if(typeof aEl.click==='function')aEl.click();
        if(aEl.parentNode)aEl.parentNode.removeChild(aEl);
        if(typeof URL.revokeObjectURL==='function')setTimeout(()=>URL.revokeObjectURL(url),1000);
        toast(lv.isTokyo?'已导出 Tokyo 24h 影子账本与自我纠错复盘包 JSON':'已导出完整影子账本（含本地归档记录）');
      }
    }catch(e){}
    return payload;
  }

  function decimalsFor(ref){
    const a=Math.abs(ref||0);
    if(a>=1000)return 2;
    if(a>=100)return 2;
    if(a>=10)return 3;
    if(a>=1)return 4;
    if(a>=0.1)return 5;
    if(a>=0.01)return 5;
    if(a>=0.001)return 6;
    return 7;
  }
  function fmtScale(v,ref){
    if(!fin(v)||v<=0)return '—';
    return v.toFixed(decimalsFor(ref||v));
  }

  /* ---------- 纯数学指标序列（全部基于已收盘K线计算，零未来函数；缺 tbq 时严格留空绝不补零伪造 -100% 卖盘） ---------- */
  function parseKlines(raw){
    return (Array.isArray(raw)?raw:[]).map(k=>{
      const q=+k[7]||0;
      const hasTbq=k[10]!==null&&k[10]!==undefined&&k[10]!==''&&fin(+k[10]);
      const rawTbq=hasTbq?+k[10]:null;
      const tbqValid=rawTbq!==null&&rawTbq>=0&&(q<=0||rawTbq<=q*1.005);
      const tbq=tbqValid?rawTbq:null;
      const delta=(tbq!==null&&q>0)?(2*tbq-q):null;
      return {t:+k[0],o:+k[1],h:+k[2],l:+k[3],c:+k[4],v:+k[5]||0,q,tbq,delta};
    }).filter(b=>fin(b.t)&&fin(b.o)&&fin(b.h)&&fin(b.l)&&fin(b.c)&&b.c>0&&b.h>=b.l);
  }

  /* ---------- 指标算子复用 SmcCore 统一实现，消除跨文件重复 ---------- */
  const calcEmaSeries=SmcCore.ema;
  const calcAtrSeries=SmcCore.wilderAtr;
  const calcRsiSeries=SmcCore.rsi;
  const calcAdxSeries=SmcCore.adx;

  function calcEffRatio(bars,endIdx,win=16){
    if(endIdx<win)return 0;
    const net=Math.abs(bars[endIdx].c-bars[endIdx-win].c);
    let path=0;
    for(let k=endIdx-win+1;k<=endIdx;k++)path+=Math.abs(bars[k].c-bars[k-1].c);
    return path>0?net/path:0;
  }

  function calcRollingVwap(bars,endIdx,win){
    if(!bars.length)return null;
    const s=Math.max(0,endIdx-win+1);
    let pv=0,vv=0;
    for(let k=s;k<=endIdx;k++){
      const b=bars[k],typ=(b.h+b.l+b.c)/3;
      if(fin(typ)&&b.v>0){pv+=typ*b.v;vv+=b.v}
    }
    return vv>0?pv/vv:bars[endIdx].c;
  }

  /* 剥离美股永续非交易时段零成交平盘 K 线，避免死水小时拉平 EMA/ATR 指标失真 */
  function stripFlatBars(bars,isStock){
    if(!isStock||!Array.isArray(bars))return bars||[];
    const act=bars.filter(b=>b.v>0&&b.h>b.l);
    return act.length>=90?act:bars;
  }

  /* ---------- 单币滚动回测验真器（保守Bar级口径：同K线同时触及止损与止盈一律先判止损；挂单成交当根与LedgerReplay对齐仅可触发SL或TP1锁利推保本，BE/TP2自下一根完整闭线起生效） ---------- */
  function simOneTrade(bars,startIdx,side,execMode,entry,sl,tp1,tp2,costFrac,maxHold=48){
    const isLong=(side==='long');
    const stopPct=Math.abs(entry-sl)/entry;
    const unitRisk=stopPct+costFrac;
    if(!(unitRisk>0))return null;
    let fillIdx=startIdx;
    let hit1=false,curSl=sl,rem=1.0,realized=0;
    if(execMode==='limit'){
      fillIdx=-1;
      const waitTarget=startIdx+8;
      const waitEnd=Math.min(bars.length-1,waitTarget);
      for(let j=startIdx+1;j<=waitEnd;j++){
        const b=bars[j];
        if(isLong){
          if(b.l<=entry){
            if(b.l<=sl)return {r:-1,tp1:false,exitIdx:j,closed:true,unresolved:false,exitReason:'sl'};
            fillIdx=j;
            if(b.h>=tp1){
              realized+=TP1_WEIGHT*(((tp1-entry)/entry-costFrac)/unitRisk);
              rem-=TP1_WEIGHT;hit1=true;
              curSl=entry*(1+costFrac+stopPct*0.05);
            }
            break;
          }
          if(b.h>=tp1)return null;
        }else{
          if(b.h>=entry){
            if(b.h>=sl)return {r:-1,tp1:false,exitIdx:j,closed:true,unresolved:false,exitReason:'sl'};
            fillIdx=j;
            if(b.l<=tp1){
              realized+=TP1_WEIGHT*(((entry-tp1)/entry-costFrac)/unitRisk);
              rem-=TP1_WEIGHT;hit1=true;
              curSl=entry*(1-costFrac-stopPct*0.05);
            }
            break;
          }
          if(b.l<=tp1)return null;
        }
      }
      if(fillIdx<0)return null;
    }
    /* 时间止损窗口与 LedgerReplay 严格统一：市价单于 startIdx 收盘入场（持有 startIdx+1..startIdx+maxHold 共 maxHold 根）；
       限价单于 fillIdx 柱内成交（模型起算时刻为 bars[fillIdx].t，持有 fillIdx..fillIdx+maxHold-1 共 maxHold 根） */
    const targetEnd=execMode==='limit'?(fillIdx+Math.max(1,maxHold)-1):(fillIdx+maxHold);
    const holdEnd=Math.min(bars.length-1,targetEnd);
    for(let j=fillIdx+1;j<=holdEnd;j++){
      const b=bars[j];
      if(isLong){
        if(b.l<=curSl){
          realized+=rem*(((curSl-entry)/entry-costFrac)/unitRisk);
          return {r:realized,tp1:hit1,exitIdx:j,closed:true,unresolved:false,exitReason:hit1?'be_win':'sl'};
        }
        if(!hit1&&b.h>=tp1){
          realized+=TP1_WEIGHT*(((tp1-entry)/entry-costFrac)/unitRisk);
          rem-=TP1_WEIGHT;hit1=true;
          curSl=entry*(1+costFrac+stopPct*0.05);
          continue;
        }
        if(hit1&&b.h>=tp2){
          realized+=rem*(((tp2-entry)/entry-costFrac)/unitRisk);
          return {r:realized,tp1:true,exitIdx:j,closed:true,unresolved:false,exitReason:'tp2'};
        }
      }else{
        if(b.h>=curSl){
          realized+=rem*(((entry-curSl)/entry-costFrac)/unitRisk);
          return {r:realized,tp1:hit1,exitIdx:j,closed:true,unresolved:false,exitReason:hit1?'be_win':'sl'};
        }
        if(!hit1&&b.l<=tp1){
          realized+=TP1_WEIGHT*(((entry-tp1)/entry-costFrac)/unitRisk);
          rem-=TP1_WEIGHT;hit1=true;
          curSl=entry*(1-costFrac-stopPct*0.05);
          continue;
        }
        if(hit1&&b.l<=tp2){
          realized+=rem*(((entry-tp2)/entry-costFrac)/unitRisk);
          return {r:realized,tp1:true,exitIdx:j,closed:true,unresolved:false,exitReason:'tp2'};
        }
      }
    }
    /* 右删失保护：若剩余已收盘 K 线不足 maxHold 且未触及硬止损/TP2，绝不当作已完成时间止损平仓计入历史胜率 */
    if(targetEnd>=bars.length){
      return {r:null,tp1:hit1,exitIdx:holdEnd,closed:false,unresolved:true,exitReason:'unresolved'};
    }
    const lastC=bars[targetEnd].c;
    const ret=(isLong?(lastC-entry)/entry:(entry-lastC)/entry)-costFrac;
    realized+=rem*(ret/unitRisk);
    return {r:realized,tp1:hit1,exitIdx:targetEnd,closed:true,unresolved:false,exitReason:'time_exit'};
  }

  /* v8.2 因果零前视滚动回测门禁：覆盖顺势回踩、右侧 EMA50 收复突破/回踩、吊灯右侧反转与扫损收回，另独立审计顺势回踩挂单期望 */
  function walkForwardAuditSymbol(closedLtf,closedHtf,closedH4,isStock,costFrac,benchClosed,benchHtfClosed){
    const n=closedLtf.length;
    if(n<100||closedHtf.length<45)return {n:0,trig:0,fillRate:0,wr:null,tp1Rate:null,avgR:0,shrunkR:0,pf:null,limPass:false,limAvgR:0,limFillRate:0.85,pass:false};
    const isSwing=DECIDE.style==='swing';
    const spProf=precisionStopProfile(isSwing,isStock,costFrac);
    const slAtr=spProf.slAtr,slBuf=spProf.slBuf,tp1R=0.80,tp2R=2.15,maxHold=isSwing?48:44;
    const minAdx=isSwing?(isStock?21:21):20;
    const minStop=spProf.minStop;
    /* 动态杠杆逐仓防爆仓与单笔止损硬上限：在等额模式下严格收紧至 maxLossUsd/notional-costFrac（10x≤1.89%、5x≤3.89%、3x≤6.56%） */
    const maxStop=spProf.maxStop;
    const isTight=spProf.isTight;
    const allowSniper=spProf.allowSniper;
    const minBreathAtr=spProf.minBreathAtr;
    const fitWfSig=(side,mode,en,sl,r1,r2,tag)=>{
      const isL=side==='long';
      if(!(en>0&&sl>0)||(isL?sl>=en:sl<=en))return null;
      const dist=Math.abs(en-sl),sp=dist/en;
      if(sp<minStop*0.95)return null;
      if(sp<=maxStop){
        if(isTight&&atrNow>0&&dist<atrNow*minBreathAtr)return null;
        return [side,mode,en,sl,isL?en+dist*r1:en-dist*r1,isL?en+dist*r2:en-dist*r2,tag];
      }
      /* 精准狙击挂单优化：若真实结构止损略宽于硬限（1.0x~1.85x），不硬砍止损，改为在更优回调/反抽位挂单保留真结构止损并控损 <=maxLossUsd */
      if(allowSniper&&sp<=maxStop*1.85&&atrNow>0&&(!isTight||(atrNow*minBreathAtr)/sl<=maxStop)){
        const tStop=maxStop*0.94;
        const sEn=isL?(sl/(1-tStop)):(sl/(1+tStop));
        const moveDist=Math.abs(en-sEn);
        const sDist=Math.abs(sEn-sl);
        const betterPx=isL?(sEn<en*0.9995):(sEn>en*1.0005);
        const maxMovePct=Math.max(0.022,maxStop*0.70);
        if(betterPx&&moveDist<=Math.min(atrNow*1.25,en*maxMovePct)&&(!isTight||sDist>=atrNow*minBreathAtr)&&sDist/sEn<=maxStop){
          return [side,'limit',sEn,sl,isL?sEn+sDist*r1:sEn-sDist*r1,isL?sEn+sDist*r2:sEn-sDist*r2,tag];
        }
      }
      return null;
    };
    let atrNow=0;

    const closes=closedLtf.map(b=>b.c);
    const e10=calcEmaSeries(closes,10),e20=calcEmaSeries(closes,20),e50=calcEmaSeries(closes,50);
    const atr=calcAtrSeries(closedLtf,14),adx=calcAdxSeries(closedLtf,14),rsi=calcRsiSeries(closes,14);
    const hc=closedHtf.map(b=>b.c),he10=calcEmaSeries(hc,10),he20=calcEmaSeries(hc,20),he50=calcEmaSeries(hc,50);
    const htfMs=isSwing?14400000:3600000;

    const canRs=(typeof SmcCore!=='undefined'&&typeof SmcCore.calcRegimeSwitch==='function');
    const rsData=(canRs&&n>=60)?SmcCore.calcRegimeSwitch(closedLtf):null;
    const hRs=(canRs&&closedHtf.length>=60)?SmcCore.calcRegimeSwitch(closedHtf):null;
    const canAv=(typeof SmcCore!=='undefined'&&typeof SmcCore.anchoredVwap==='function'&&typeof SmcCore.volumeProfile==='function'&&typeof SmcCore.evalPathwayProfile==='function');
    const avData=(canAv&&n>=20)?SmcCore.anchoredVwap(closedLtf,6):null;

    const bMap=new Map();
    let bC=[],bE10=[],bE20=[],bE50=[],bAtr=[],bRsi=[],bRs=null;
    if(Array.isArray(benchClosed)&&benchClosed.length>=60){
      benchClosed.forEach((b,idx)=>bMap.set(b.t,idx));
      bC=benchClosed.map(b=>b.c);
      bE10=calcEmaSeries(bC,10);
      bE20=calcEmaSeries(bC,20);
      bE50=calcEmaSeries(bC,50);
      bAtr=calcAtrSeries(benchClosed,14);
      bRsi=calcRsiSeries(bC,14);
      if(canRs)bRs=SmcCore.calcRegimeSwitch(benchClosed);
    }
    const useBenchHtf=(!isStock&&Array.isArray(benchHtfClosed)&&benchHtfClosed.length>=40);
    const useBenchH4=isSwing&&useBenchHtf;
    const benchHtfMs=isSwing?14400000:3600000;
    const bhC=useBenchHtf?benchHtfClosed.map(b=>b.c):[],bhE20=useBenchHtf?calcEmaSeries(bhC,20):[],bhE50=useBenchHtf?calcEmaSeries(bhC,50):[];

    const evalBenchAt=(curT,bhIdx)=>{
      const bi=bMap.get(curT);
      let bBull=true,bBear=true,bRet24=0,bTopExhaust=false,bShockPump=false,bDeltaPct=0;
      if(bi!=null){
        const bc=bC[bi],bBar=benchClosed[bi];
        if(bi>=24)bRet24=(bc/bC[bi-24]-1)*100;
        const bRet12=bi>=12?(bc/bC[bi-12]-1)*100:0;
        const bRet4=bi>=4?(bc/bC[bi-4]-1)*100:0;
        const bRng=bBar?Math.max(1e-9,bBar.h-bBar.l):1;
        const bUpperRej=bBar?((bBar.h-bBar.c)/bRng):0;
        bDeltaPct=(!isStock&&bBar&&bBar.q>0&&fin(bBar.delta))?(bBar.delta/bBar.q*100):0;
        if(bi>=3){
          let bCvd4=0,bQ4=0,bPeakRsi4=50,bPeakDist4=0;
          for(let k=bi-3;k<=bi;k++){
            bCvd4+=benchClosed[k].delta||0;
            bQ4+=benchClosed[k].q||0;
            if(fin(bRsi[k])&&bRsi[k]>bPeakRsi4)bPeakRsi4=bRsi[k];
            if(bAtr[k]>0)bPeakDist4=Math.max(bPeakDist4,(benchClosed[k].h-bE20[k])/bAtr[k]);
          }
          bShockPump=!isStock&&bRet4>=1.6&&bc>bE20[bi]&&(bCvd4/(bQ4||1))>0.04;
          let bPrevHi12=bBar?bBar.h:bc;
          if(bi>=12){
            bPrevHi12=0;
            for(let k=bi-12;k<bi;k++)if(benchClosed[k].h>bPrevHi12)bPrevHi12=benchClosed[k].h;
          }
          bTopExhaust=!!(bBar&&(bPeakDist4>=1.40||bPeakRsi4>=64)&&(
            (bBar.h>=bPrevHi12*0.998&&bUpperRej>=0.58&&(bBar.c<bBar.o||bDeltaPct<0))
            ||(!isStock&&bc>=bE20[bi]*0.995&&bDeltaPct<=-6.0&&bBar.c<bBar.o)
            ||(bi>=1&&bC[bi-1]>=bE10[bi-1]&&bc<bE10[bi]&&bBar.c<bBar.o&&bUpperRej>=0.55)
          ));
        }
        if(isStock){
          bBull=bc>=bE20[bi];
          bBear=bc<=bE50[bi];
        }else if(isSwing){
          const b4Bull=(!useBenchH4||bhIdx<20)?true:(bhC[bhIdx]>=bhE20[bhIdx]||(bc>bE20[bi]&&bE20[bi]>bE50[bi]&&bhC[bhIdx]>bhE50[bhIdx]));
          const b4Bear=(!useBenchH4||bhIdx<20)?true:(bhC[bhIdx]<=bhE20[bhIdx]||bhC[bhIdx]<bhE50[bhIdx]);
          const strictB=bc>bE20[bi]&&bE20[bi]>=bE50[bi]*0.995&&b4Bull;
          const recovB=bi>=3&&bc>bE20[bi]&&bE10[bi]>=bE20[bi]*0.998&&bE20[bi]>=bE20[bi-2]&&(bc>bE50[bi]*0.996||bRs?.chanDir?.[bi]===1||bRet12>=2.0);
          const strictS=bc<bE20[bi]&&bc<bE50[bi]&&b4Bear;
          const recovS=bi>=3&&bc<bE20[bi]&&bE10[bi]<=bE20[bi]*1.002&&bE20[bi]<=bE20[bi-2]&&(bc<bE50[bi]*1.004||bRs?.chanDir?.[bi]===-1||bRet12<=-2.0);
          bBull=strictB||recovB;
          bBear=strictS||recovS;
        }else{
          /* 日内 evalBenchAt 与 loadBenchmarks 严格同构：保留 strictBull / strictBear 并叠加 recoveryBull / recoveryBear */
          const b1hBull=(!useBenchHtf||bhIdx<20)?false:(bhC[bhIdx]>bhE20[bhIdx]);
          const strictB=bc>bE20[bi]&&(bc>bE50[bi]||b1hBull);
          const strictS=bc<bE20[bi]&&bc<bE50[bi];
          const recovB=bi>=3?(bc>bE20[bi]&&bE10[bi]>=bE20[bi]*0.998&&bE20[bi]>=bE20[bi-2]&&(bc>bE50[bi]*0.996||bRs?.chanDir?.[bi]===1||bRet12>=2.0)):(bc>bE20[bi]||bc>bE50[bi]);
          const recovS=bi>=3?(bc<bE20[bi]&&bE10[bi]<=bE20[bi]*1.002&&bE20[bi]<=bE20[bi-2]&&(bc<bE50[bi]*1.004||bRs?.chanDir?.[bi]===-1||bRet12<=-2.0)):(bc<bE20[bi]&&bc<bE50[bi]);
          bBull=strictB||recovB;
          bBear=!bBull&&(strictS||recovS);
        }
      }
      return {bBull,bBear,bRet24,bTopExhaust,bShockPump,bDeltaPct};
    };

    let hp=0,bhP=0,cdUntil=0,trig=0,unresolved=0;
    const trades=[];
    let limCdUntil=0,limTrig=0,limUnresolved=0;
    const limTrades=[];

    for(let i=60;i<n-1;i++){
      const curT=closedLtf[i].t;
      while(hp+1<closedHtf.length&&closedHtf[hp+1].t<=curT-htfMs)hp++;
      if(useBenchHtf)while(bhP+1<benchHtfClosed.length&&benchHtfClosed[bhP+1].t<=curT-benchHtfMs)bhP++;
      if(hp<30)continue;
      const b=closedLtf[i],prev=closedLtf[i-1],c=b.c,o=b.o,h=b.h,l=b.l,a=atr[i];
      if(!(a>0&&c>0))continue;
      if(isStock&&prev.c>0&&Math.abs(o-prev.c)/prev.c>0.015)continue;
      const rng=Math.max(1e-9,h-l),clvB=(c-l)/rng,clvS=(h-c)/rng;
      let avgQ=0;for(let k=i-20;k<i;k++)avgQ+=closedLtf[k].q;avgQ/=20;
      if(!(avgQ>0))continue;

      const r4Wf=closedLtf.slice(Math.max(0,i-3),i+1).filter(x=>fin(x.delta)&&x.q>0);
      const cvd4=r4Wf.reduce((s,x)=>s+x.delta,0);
      const q4=r4Wf.reduce((s,x)=>s+x.q,0);
      const cvd4Pct=q4>0?(cvd4/q4*100):0;
      const er=calcEffRatio(closedLtf,i,16);

      const hFullBull=hc[hp]>he20[hp]&&he20[hp]>he50[hp];
      const hFullBear=hc[hp]<he20[hp]&&he20[hp]<he50[hp];
      const hTurnBull=isSwing
        ?(c>e50[i]&&e10[i]>e20[i]&&e20[i]>e20[i-3]&&rsData?.chanDir?.[i]===1&&(hc[hp]>hc[Math.max(0,hp-1)]||hc[hp]>he10[hp]))
        :(hc[hp]>he20[hp]&&he10[hp]>he20[hp]&&(he20[hp]>he20[Math.max(0,hp-2)]||hc[hp]>he50[hp])&&(hc[hp]>he50[hp]*0.996||hRs?.chanDir?.[hp]===1));
      const hTurnBear=isSwing
        ?(c<e50[i]&&e10[i]<e20[i]&&e20[i]<e20[i-3]&&rsData?.chanDir?.[i]===-1&&(hc[hp]<hc[Math.max(0,hp-1)]||hc[hp]<he10[hp]))
        :(hc[hp]<he20[hp]&&he10[hp]<he20[hp]&&(he20[hp]<he20[Math.max(0,hp-2)]||hc[hp]<he50[hp])&&(hc[hp]<he50[hp]*1.004||hRs?.chanDir?.[hp]===-1));

      const {bBull,bBear,bRet24,bTopExhaust,bShockPump,bDeltaPct}=evalBenchAt(curT,bhP);
      const ret12=i>=12?(c/closedLtf[i-12].c-1)*100:0;
      const ret24=(c/closedLtf[i-24].c-1)*100;
      const ex24=ret24-bRet24;
      const indLeader=(!isStock&&isSwing&&ex24>=8.0);
      const effMaxStop=maxStop;
      const distAtr=Math.abs(c-e20[i])/a;
      const signedDistAtr=(c-e20[i])/a;
      const distE50Atr=(c-e50[i])/a;
      const isExtendedWave=e20[i]>e50[i]&&distE50Atr>1.60;
      const noLateLong=!bTopExhaust&&distAtr<=(indLeader?1.95:(isExtendedWave?1.40:1.75))&&rsi[i]<=(indLeader?69:(isExtendedWave?64:67))&&ret12<(indLeader?30:(isSwing?14:10.0));
      const noLateShort=distAtr<=2.30&&rsi[i]>=(isSwing?32:31)&&ret12>(isSwing?-15:-10.5);
      const adxCur=fin(adx[i])?adx[i]:20;

      const pLo3=Math.min(closedLtf[i-2].l,closedLtf[i-1].l,l),pHi3=Math.max(closedLtf[i-2].h,closedLtf[i-1].h,h);
      let swLo8=1e18,swHi8=0;
      const swWin=isTight?3:8;
      for(let k=i-swWin;k<=i;k++){if(closedLtf[k].l<swLo8)swLo8=closedLtf[k].l;if(closedLtf[k].h>swHi8)swHi8=closedLtf[k].h}
      atrNow=a;

      if(i>=cdUntil){
        let sig=null;
        /* 战法 ①：顺势 EMA10/20 回踩/反抽确认（日内放宽 15m EMA10 顺势回踩门槛，与实盘 AVWAP/VP 兜底严格对齐） */
        if(adxCur>=minAdx&&(isSwing||er>=0.18)){
          const pullLong=pLo3<=e20[i]*1.004||(signedDistAtr<=(isSwing?1.15:1.35)&&adxCur>=(isSwing?33:22)&&e10[i]>e20[i]&&pLo3<=e10[i]*1.005&&c>e10[i]);
          const pullShort=pHi3>=e20[i]*0.996||(adxCur>=(isSwing?33:22)&&e10[i]<e20[i]&&pHi3>=e10[i]*0.995&&c<e10[i]);
          const avHoldL=!avData||!fin(avData.bull[i])||c>=avData.bull[i]-a*0.15;
          const avHoldS=!avData||!fin(avData.bear[i])||c<=avData.bear[i]+a*0.15;
          if((bBull||ex24>=3.5)&&(hFullBull||hTurnBull)&&noLateLong&&avHoldL&&e20[i]>e50[i]&&pullLong&&c>e20[i]&&c>o&&clvB>=0.58&&(b.delta>0||cvd4Pct>=3.0)&&rsi[i]>=43){
            const sl=Math.min(swLo8-a*slBuf,c-a*slAtr,c*(1-minStop));
            sig=fitWfSig('long','market',c,sl,tp1R,tp2R,'pull');
          }else if((bBear||ex24<=-3.5)&&(hFullBear||hTurnBear)&&noLateShort&&avHoldS&&e20[i]<e50[i]&&pullShort&&c<e20[i]&&c<o&&clvS>=0.58&&(b.delta<0||cvd4Pct<=-3.0)&&rsi[i]<=57){
            const sl=Math.max(swHi8+a*slBuf,c+a*slAtr,c*(1+minStop));
            sig=fitWfSig('short','market',c,sl,tp1R,tp2R,'pull');
          }
          if(sig&&sig[6]==='pull'&&canAv&&i>=72){
            const vpI=SmcCore.volumeProfile(closedLtf,i,{win:72,bins:24});
            const ppI=SmcCore.evalPathwayProfile(vpI,sig[2],sig[4],a,sig[0]);
            if(isSwing?(ppI.heavyWall||!ppI.inValueSupport):(ppI.extremeWall||(!ppI.inValueSupport&&!(sig[0]==='long'?avHoldL:avHoldS))))sig=null;
          }
        }

        /* 战法 ②：右侧 EMA50 收复突破/回踩企稳 & 吊灯右侧反转突破（波段与日内共用，日内须 1h 不逆势） */
        if(!sig&&rsData&&i>=60){
          const slopeUp=e10[i]>e20[i]&&e20[i]>e20[i-3];
          const slopeDn=e10[i]<e20[i]&&e20[i]<e20[i-3];
          const chanBull=rsData.chanDir[i]===1,chanBear=rsData.chanDir[i]===-1;
          const freshBreakL=chanBull&&slopeUp&&c>e50[i]&&prev.c<=e50[i-1]*1.003&&c>o&&clvB>=0.60&&b.delta>0&&b.q>=avgQ*1.15&&rsi[i]>=50;
          const retestHoldL=chanBull&&slopeUp&&c>e50[i]&&prev.c>e50[i-1]&&l<=e50[i]*1.006&&c>o&&clvB>=0.56&&(b.delta>0||cvd4Pct>=2.5)&&rsi[i]>=48;
          const chanFlipL=chanBull&&rsData.chanDir[i-1]===-1&&slopeUp&&(c>e50[i]||c>rsData.e200[i])&&c>o&&clvB>=0.60&&b.q>=avgQ*1.10&&b.delta>0;

          const freshBreakS=chanBear&&slopeDn&&c<e50[i]&&prev.c>=e50[i-1]*0.997&&c<o&&clvS>=0.60&&b.delta<0&&b.q>=avgQ*1.15&&rsi[i]<=50;
          const retestHoldS=chanBear&&slopeDn&&c<e50[i]&&prev.c<e50[i-1]&&h>=e50[i]*0.994&&c<o&&clvS>=0.56&&(b.delta<0||cvd4Pct<=-2.5)&&rsi[i]<=52;
          const chanFlipS=chanBear&&rsData.chanDir[i-1]===1&&slopeDn&&(c<e50[i]||c<rsData.e200[i])&&c<o&&clvS>=0.60&&b.q>=avgQ*1.10&&b.delta<0;

          const h1OkL=isSwing||(!hFullBear&&(hFullBull||hTurnBull||chanFlipL));
          const h1OkS=isSwing||(!hFullBull&&(hFullBear||hTurnBear||chanFlipS));
          if((bBull||ex24>=3.5)&&h1OkL&&noLateLong&&(freshBreakL||retestHoldL||chanFlipL)){
            const sl=isTight?Math.min(swLo8-a*slBuf,c-a*slAtr,c*(1-minStop)):Math.min(rsData.chanLo[i],swLo8-a*0.28,c-a*1.75,c*(1-minStop));
            sig=fitWfSig('long','market',c,sl,tp1R,2.20);
          }else if((bBear||ex24<=-3.5)&&h1OkS&&noLateShort&&(freshBreakS||retestHoldS||chanFlipS)){
            const sl=isTight?Math.max(swHi8+a*slBuf,c+a*slAtr,c*(1+minStop)):Math.max(rsData.chanHi[i],swHi8+a*0.28,c+a*1.75,c*(1+minStop));
            sig=fitWfSig('short','market',c,sl,tp1R,2.20);
          }
        }

        /* 战法 ③：4h+1h 流动性扫损收回 / 冲高扫损诱多回落（高位逆势扫损必须同步实质跌破 EMA10 确认拐头，严禁在 c>=EMA10 时抢跑摸顶） */
        if(!sig&&isSwing){
          let swLo22=1e18,swHi22=0;
          for(let k=i-22;k<i;k++){if(closedLtf[k].l<swLo22)swLo22=closedLtf[k].l;if(closedLtf[k].h>swHi22)swHi22=closedLtf[k].h}
          const topSweepUnlocked=!bShockPump&&(((bBear||ex24<=-3.0)&&!hFullBull)||(c<e10[i]&&(bTopExhaust||(rsi[i-1]>=66&&(h-e20[i])/a>=1.70))));
          if((bBull||ex24>=3.0)&&!hFullBear&&noLateLong&&l<swLo22&&c>swLo22&&c>o&&clvB>=0.65&&b.q>=avgQ*1.25&&b.delta>0&&rsi[i-1]<=44){
            const sl=Math.min(l-a*slBuf,c-a*slAtr,c*(1-minStop));
            sig=fitWfSig('long','market',c,sl,tp1R,tp2R);
          }else if(topSweepUnlocked&&noLateShort&&h>swHi22&&c<swHi22&&c<o&&clvS>=0.65&&b.q>=avgQ*1.25&&b.delta<0&&rsi[i-1]>=56){
            const sl=Math.max(h+a*slBuf,c+a*slAtr,c*(1+minStop));
            sig=fitWfSig('short','market',c,sl,tp1R,tp2R);
          }
        }

        /* 战法 ④ & ④S：多空镜像极值反转 —— 超卖急跌放量承接V反多 & 山顶过热力竭破EMA10回调空 */
        if(!sig){
          let swLo16=1e18;
          for(let k=i-16;k<i;k++)if(closedLtf[k].l<swLo16)swLo16=closedLtf[k].l;
          if(!bTopExhaust&&l<swLo16&&rsi[i-1]<=28&&c>o&&clvB>=0.68&&b.delta>0&&b.q>=avgQ*1.40){
            const sl=Math.min(l-a*slBuf,c-a*slAtr,c*(1-minStop));
            sig=fitWfSig('long','market',c,sl,tp1R,tp2R);
          }
          if(!sig&&!bShockPump&&(bTopExhaust||bBear||bDeltaPct<=1.5)){
            let peakRsi4=0,peakHiDist4=0,peakHi4=h;
            for(let k=i-3;k<=i;k++){
              if(fin(rsi[k])&&rsi[k]>peakRsi4)peakRsi4=rsi[k];
              if(atr[k]>0)peakHiDist4=Math.max(peakHiDist4,(closedLtf[k].h-e20[k])/atr[k]);
              if(closedLtf[k].h>peakHi4)peakHi4=closedLtf[k].h;
            }
            const barDeltaPct=(b.q>0&&fin(b.delta))?(b.delta/b.q*100):0;
            const sellerOk=isStock?(b.q>=avgQ*1.25&&clvS>=0.68):(barDeltaPct<=-2.0);
            if(peakRsi4>=(isSwing?66:67)&&peakHiDist4>=(isSwing?1.70:1.75)&&prev.c>=e10[i-1]*0.998&&c<e10[i]&&c>e20[i]*0.996&&c<o&&clvS>=0.62&&sellerOk){
              const sl=Math.max(peakHi4+a*(isTight?0.16:0.25),c+a*(isTight?slAtr:1.45),c*(1+minStop));
              sig=fitWfSig('short','market',c,sl,0.75,1.80);
            }
          }
        }

        /* 战法 ⑤：RegimeSwitch 中继震荡波动轨 (±1σ进 / ±2σ止盈 / 止损EMA200，仅ADX<28) */
        if(!sig&&!isStock&&rsData&&i>=210&&adxCur<28&&rsData.sigma[i]>0&&rsData.sigma[i-1]>0){
          const m=rsData.e200[i],s=rsData.sigma[i];
          const z=(c-m)/s,pz=(prev.c-rsData.e200[i-1])/rsData.sigma[i-1];
          const poc=rsData.poc4h[i];
          const maxOscStop=Math.min(isSwing?0.065:0.048,maxStop);
          if(bBear&&(isSwing||!hFullBull)&&noLateShort&&m<rsData.e200[i-10]&&pz>-1.0&&z<=-1.0&&c<o&&(poc==null||c<poc)){
            const sl=m,sp=(sl-c)/c;
            if(sp>=minStop&&sp<=maxOscStop)sig=['short','market',c,sl,m-2.0*s,m-2.8*s];
          }else if(bBull&&(isSwing||!hFullBear)&&noLateLong&&m>rsData.e200[i-10]&&pz<1.0&&z>=1.0&&c>o&&(poc==null||c>poc)){
            const sl=m,sp=(c-sl)/c;
            if(sp>=minStop&&sp<=maxOscStop)sig=['long','market',c,sl,m+2.0*s,m+2.8*s];
          }
        }

        /* 战法 ⑥：独立强势龙头顺势浅回踩延续 (EMA10承接 + 防冲顶过热收紧至 <=1.75ATR / RSI<=68) */
        if(!sig&&!isStock&&!bTopExhaust&&ex24>=(isSwing?10.0:6.0)&&(hFullBull||hTurnBull)&&distAtr<=1.75&&c>e10[i]&&e10[i]>e20[i]&&e20[i]>e50[i]&&adxCur>=(isSwing?24:21)&&rsi[i]>=48&&rsi[i]<=68){
          if(Math.min(prev.l,l)<=e10[i]*1.006&&c>o&&clvB>=0.60&&(b.delta>0||cvd4Pct>=2.5)&&b.q>=avgQ*1.05){
            const sl=Math.min(swLo8-a*(isTight?slBuf:0.30),c-a*(isTight?slAtr:1.6),c*(1-minStop));
            sig=fitWfSig('long','market',c,sl,tp1R,2.40);
          }
        }

        if(sig){
          trig++;
          const tr=simOneTrade(closedLtf,i,sig[0],sig[1],sig[2],sig[3],sig[4],sig[5],costFrac,maxHold);
          if(tr){
            if(tr.unresolved||tr.closed===false||!fin(tr.r)){
              unresolved++;
              cdUntil=tr.exitIdx+2;
            }else{
              trades.push(tr);
              cdUntil=tr.exitIdx+2;
            }
          }else{
            cdUntil=i+4;
          }
        }
      }

      /* 独立审计顺势主升/主跌动态支撑回踩挂单 (Limit)：仅统计真实成交率与净期望，供实时挂单决策门禁使用 */
      if(i>=limCdUntil){
        const trendStrL=adxCur>=(isSwing?20:19)||(er>=0.24&&rsData?.chanDir?.[i]===1&&(e10[i]-e20[i])/a>=0.14);
        const trendStrS=adxCur>=(isSwing?20:19)||(er>=0.24&&rsData?.chanDir?.[i]===-1&&(e20[i]-e10[i])/a>=0.14);
        const aboveZoneL=isSwing?(c>e10[i]):(c>=e20[i]*1.002);
        const belowZoneS=isSwing?(c<e10[i]):(c<=e20[i]*0.998);
        const activeUp=trendStrL&&(bBull||ex24>=3.5)&&(hFullBull||hTurnBull)&&aboveZoneL&&e10[i]>e20[i]&&e20[i]>e20[i-3]&&(e20[i]>e50[i]||(c>e50[i]&&rsData?.chanDir?.[i]===1))&&(cvd4Pct>=0||b.delta>0)&&rsi[i]>=(isSwing?50:46)&&rsi[i]<=(indLeader?76:74);
        const activeDn=trendStrS&&(bBear||ex24<=-3.5)&&(hFullBear||hTurnBear)&&belowZoneS&&e10[i]<e20[i]&&e20[i]<e20[i-3]&&(e20[i]<e50[i]||(c<e50[i]&&rsData?.chanDir?.[i]===-1))&&(cvd4Pct<=0||b.delta<0)&&rsi[i]<=(isSwing?50:54)&&rsi[i]>=27;
        let lSig=null;
        if(activeUp){
          const avB=(avData&&fin(avData.bull[i]))?avData.bull[i]:null;
          const deepSup=(avB!==null&&avB>=e20[i]*0.995&&avB<=0.5*(e10[i]+e20[i]))
            ?avB
            :((signedDistAtr>1.15||bTopExhaust)?e20[i]*1.002:Math.min(0.35*e10[i]+0.65*e20[i],e20[i]+a*0.25));
          const supRef=(c>e50[i]&&e50[i]>e10[i]&&e50[i]<c-a*0.15)?e50[i]:deepSup;
          const pullPx=Math.min(supRef,c-a*(isSwing?0.32:0.18));
          if(pullPx>=e20[i]*(isSwing?0.992:0.988)&&(isSwing||pullPx<c-a*0.12)&&(c-pullPx)<=a*1.85){
            const sl=Math.min(swLo8-a*slBuf,pullPx-a*slAtr,pullPx*(1-minStop));
            const ls=fitWfSig('long','limit',pullPx,sl,tp1R,tp2R);
            if(ls)lSig=['long',ls[2],ls[3],ls[4],ls[5]];
          }
        }else if(activeDn){
          const resRef=(c<e50[i]&&e50[i]<e10[i]&&e50[i]>c+a*0.15)?e50[i]:e10[i];
          const pullPx=Math.max(resRef,c+a*(isSwing?0.20:0.18));
          if(pullPx<=e20[i]*(isSwing?1.005:1.012)&&(isSwing||pullPx>c+a*0.12)&&(pullPx-c)<=a*1.85){
            const sl=Math.max(swHi8+a*slBuf,pullPx+a*slAtr,pullPx*(1+minStop));
            const ls=fitWfSig('short','limit',pullPx,sl,tp1R,tp2R);
            if(ls)lSig=['short',ls[2],ls[3],ls[4],ls[5]];
          }
        }
        if(lSig&&canAv&&i>=72){
          const avLimOk=lSig[0]==='long'
            ?(!avData||!fin(avData.bull[i])||lSig[1]>=avData.bull[i]-a*0.35)
            :(!avData||!fin(avData.bear[i])||lSig[1]<=avData.bear[i]+a*0.35);
          const vpL=SmcCore.volumeProfile(closedLtf,i,{win:72,bins:24});
          const ppL=SmcCore.evalPathwayProfile(vpL,lSig[1],lSig[3],a,lSig[0]);
          if(!avLimOk||ppL.extremeWall||(isSwing&&!ppL.inValueSupport))lSig=null;
        }
        if(lSig){
          limTrig++;
          const ltr=simOneTrade(closedLtf,i,lSig[0],'limit',lSig[1],lSig[2],lSig[3],lSig[4],costFrac,maxHold);
          if(ltr){
            if(ltr.unresolved||ltr.closed===false||!fin(ltr.r)){
              limUnresolved++;limCdUntil=ltr.exitIdx+1;
            }else{
              limTrades.push(ltr);limCdUntil=ltr.exitIdx+1;
            }
          }else{
            limCdUntil=i+3;
          }
        }
      }
    }
    const resolvedTrig=Math.max(0,trig-unresolved);
    const resolvedLimTrig=Math.max(0,limTrig-limUnresolved);
    const limFillRate=resolvedLimTrig>0?Math.max(0.35,Math.min(1,limTrades.length/resolvedLimTrig)):0.80;
    const limAvgR=limTrades.length?limTrades.reduce((a,t)=>a+t.r,0)/limTrades.length:0;
    const limWr=limTrades.length?limTrades.filter(t=>t.r>0).length/limTrades.length*100:null;
    const limTp1Rate=limTrades.length?limTrades.filter(t=>t.tp1).length/limTrades.length*100:null;
    const limPass=limTrades.length>=2&&limWr>=55&&limAvgR>=0.02;

    const totalUnresolved=unresolved+limUnresolved;
    if(!trades.length){
      return {n:0,unresolved:totalUnresolved,trig,fillRate:0,wr:null,tp1Rate:null,avgR:0,shrunkR:0,pf:null,limN:limTrades.length,limWr,limTp1Rate,limAvgR,limFillRate,limPass,pass:(!isSwing&&limPass)};
    }
    const wins=trades.filter(t=>t.r>0).length;
    const tp1s=trades.filter(t=>t.tp1).length;
    const totR=trades.reduce((a,t)=>a+t.r,0);
    const avgR=totR/trades.length;
    const wr=wins/trades.length*100;
    const gw=trades.filter(t=>t.r>0).reduce((a,t)=>a+t.r,0);
    const gl=Math.abs(trades.filter(t=>t.r<=0).reduce((a,t)=>a+t.r,0));
    const pf=gl>0?gw/gl:(gw>0?9.9:1);
    const shrunkR=(trades.length*avgR)/(trades.length+3);
    /* 高胜率严苛门禁：近30天同策略需 >=2 笔且胜率 >=60% 且 avgR>=+0.05R；日内若限价回测已通过(limPass)则绝不因市价样本少而误杀 */
    const pass=(n<160&&avgR>=0)||(trades.length>=2&&wr>=60&&avgR>=0.05)||(trades.length===1&&wr===100&&avgR>=(isSwing?0.45:0.22))||(!isSwing&&limPass&&avgR>=-0.05);
    return {
      n:trades.length,
      unresolved:totalUnresolved,
      trig,
      fillRate:resolvedTrig>0?trades.length/resolvedTrig:1,
      wr,
      tp1Rate:tp1s/trades.length*100,
      avgR,
      shrunkR,
      pf,
      limN:limTrades.length,
      limWr,
      limTp1Rate,
      limAvgR,
      limFillRate,
      limPass,
      pass
    };
  }

  const KLINE_IV_MS={'1m':60000,'5m':300000,'15m':900000,'1h':3600000,'4h':14400000,'1d':86400000};
  const scanRequests=new Map();
  /* V2：闭线 K 线按收盘时刻智能缓存（90s 自动刷新无需重复下载未变的历史闭线，请求量下降 ~95%；跨整点自动失效） */
  function decisionGet(url,timeout){
    if(scanRequests.has(url))return scanRequests.get(url);
    const load=()=>{
      if(typeof reusePublic==='function'&&typeof url==='string'&&url.includes('/fapi/v1/klines?')&&!url.includes('startTime=')){
        const m=/[?&]interval=([^&]+)/.exec(url);
        const ivMs=m?KLINE_IV_MS[m[1]]:0;
        if(ivMs>0){
          const now=Date.now();
          const expectedClosedEnd=Math.floor(now/ivMs)*ivMs-1;
          const ttl=Math.max(2500,(ivMs-(now%ivMs))+2500);
          return reusePublic('kl|'+url,ttl,()=>jget(url,timeout)).then(rows=>{
            /* 若缓存跨过收盘边界且倒数第二根未追平上一闭合柱，强制重拉一次确保闭线零滞后 */
            if(Array.isArray(rows)&&rows.length>=2){
              const lastClosedEnd=Number(rows[rows.length-2]?.[6]);
              if(Number.isFinite(lastClosedEnd)&&lastClosedEnd<expectedClosedEnd){
                return reusePublic('kl|'+url,ttl,()=>jget(url,timeout),true);
              }
            }
            return rows;
          });
        }
      }
      return jget(url,timeout);
    };
    const request=load().catch(error=>{scanRequests.delete(url);throw error});
    scanRequests.set(url,request);
    return request;
  }

  /* ---------- 阶段 1：全市场多源采集 + 盘口点差 + 大盘风向标深度测算 ---------- */
  async function loadBenchmarks(){
    const isSwing=DECIDE.style==='swing';
    const ltfIv=isSwing?'1h':'15m';
    const htfIv=isSwing?'4h':'1h';
    const ltfLim=isSwing?720:1440;
    const htfLim=isSwing?280:420;
    const fetchPair=async (sym,isSk)=>{
      try{
        const [lRaw,hRaw]=await Promise.all([
          decisionGet(`${API}/fapi/v1/klines?symbol=${sym}&interval=${ltfIv}&limit=${ltfLim}`,15000),
          decisionGet(`${API}/fapi/v1/klines?symbol=${sym}&interval=${htfIv}&limit=${htfLim}`,15000)
        ]);
        if(!Array.isArray(lRaw)||lRaw.length<60||!Array.isArray(hRaw)||hRaw.length<55)throw Error('基准K线不足');
        const lClosed=stripFlatBars(parseKlines(lRaw).slice(0,-1),isSk);
        const hClosed=stripFlatBars(parseKlines(hRaw).slice(0,-1),isSk);
        if(lClosed.length<50||hClosed.length<50||![...lClosed.slice(-50),...hClosed.slice(-50)].every(b=>fin(b.c)&&b.c>0))throw Error('基准K线异常');
        const lc=lClosed.map(b=>b.c),hc=hClosed.map(b=>b.c);
        const le10=calcEmaSeries(lc,10),le20=calcEmaSeries(lc,20),le50=calcEmaSeries(lc,50);
        const he20=calcEmaSeries(hc,20),he50=calcEmaSeries(hc,50);
        const bRs=(!isSk&&lClosed.length>=60&&typeof SmcCore!=='undefined'&&typeof SmcCore.calcRegimeSwitch==='function')?SmcCore.calcRegimeSwitch(lClosed):null;
        const li=lClosed.length-1,hi=hClosed.length-1;
        const ret4=li>=4?(lc[li]/lc[li-4]-1)*100:0;
        const ret12=li>=12?(lc[li]/lc[li-12]-1)*100:0;
        const ret48=li>=48?(lc[li]/lc[li-48]-1)*100:0;
        const b4Valid=lClosed.slice(-4).filter(b=>fin(b.delta)&&b.q>0);
        const cvd4=b4Valid.reduce((a,b)=>a+b.delta,0);
        const q4=b4Valid.reduce((a,b)=>a+b.q,0);
        const cvdRatio=q4>0?(cvd4/q4):0;
        const shockDump=ret4<=-1.6&&lc[li]<le20[li]&&cvdRatio<-0.04;
        const shockPump=ret4>=1.6&&lc[li]>le20[li]&&cvdRatio>0.04;
        const bAtr=calcAtrSeries(lClosed,14),bRsi=calcRsiSeries(lc,14);
        const bLast=lClosed[li];
        const bRng=bLast?Math.max(1e-9,bLast.h-bLast.l):1;
        const bUpperRej=bLast?((bLast.h-bLast.c)/bRng):0;
        const bDeltaPct=(!isSk&&bLast&&bLast.q>0&&fin(bLast.delta))?(bLast.delta/bLast.q*100):0;
        let peakRsi4=50,peakDist4=0;
        for(let k=Math.max(0,li-3);k<=li;k++){
          if(fin(bRsi[k])&&bRsi[k]>peakRsi4)peakRsi4=bRsi[k];
          if(bAtr[k]>0)peakDist4=Math.max(peakDist4,(lClosed[k].h-le20[k])/bAtr[k]);
        }
        let bPrevHi12=bLast?bLast.h:lc[li];
        if(li>=12){
          bPrevHi12=0;
          for(let k=li-12;k<li;k++)if(lClosed[k].h>bPrevHi12)bPrevHi12=lClosed[k].h;
        }
        const topExhaust=!!(bLast&&(peakDist4>=1.40||peakRsi4>=64)&&(
          (bLast.h>=bPrevHi12*0.998&&bUpperRej>=0.58&&(bLast.c<bLast.o||bDeltaPct<0))
          ||(!isSk&&lc[li]>=le20[li]*0.995&&bDeltaPct<=-6.0&&bLast.c<bLast.o)
          ||(li>=1&&lc[li-1]>=le10[li-1]&&lc[li]<le10[li]&&bLast.c<bLast.o&&bUpperRej>=0.55)
        ));
        const h4Bull=hc[hi]>=he20[hi]||(lc[li]>le20[li]&&le20[li]>le50[li]&&hc[hi]>he50[hi]);
        const h4Bear=hc[hi]<=he20[hi]||hc[hi]<he50[hi];
        const strictBull=isSk?(lc[li]>=le20[li]):(isSwing?(lc[li]>le20[li]&&le20[li]>=le50[li]*0.995&&h4Bull):(lc[li]>le20[li]&&(lc[li]>le50[li]||hc[hi]>he20[hi])));
        const strictBear=isSk?(lc[li]<=le50[li]):(isSwing?(lc[li]<le20[li]&&lc[li]<le50[li]&&h4Bear):(lc[li]<le20[li]&&lc[li]<le50[li]));
        const recoveryBull=!isSk&&!shockDump&&lc[li]>le20[li]&&le10[li]>=le20[li]*0.998&&le20[li]>=le20[Math.max(0,li-2)]&&(lc[li]>le50[li]*0.996||bRs?.chanDir?.[li]===1||ret12>=2.0);
        const recoveryBear=!isSk&&!shockPump&&lc[li]<le20[li]&&le10[li]<=le20[li]*1.002&&le20[li]<=le20[Math.max(0,li-2)]&&(lc[li]<le50[li]*1.004||bRs?.chanDir?.[li]===-1||ret12<=-2.0);
        const finalBull=strictBull||recoveryBull;
        const finalBear=!finalBull&&(strictBear||recoveryBear);
        const htfBull=hc[hi]>he20[hi]&&he20[hi]>=he50[hi];
        const htfBear=hc[hi]<he20[hi]&&he20[hi]<=he50[hi];
        const h4NotBear=!(hc[hi]<he20[hi]&&he20[hi]<he50[hi]);
        const h4NotBull=!(hc[hi]>he20[hi]&&he20[hi]>he50[hi]);
        return {
          usable:true,
          bull:finalBull,
          bear:finalBear,
          strictBull,
          strictBear,
          recoveryBull:!!(!strictBull&&recoveryBull),
          recoveryBear:!!(!strictBear&&recoveryBear),
          htfBull,
          htfBear,
          h4NotBear,
          h4NotBull,
          ret4,ret12,ret48,cvdRatio,bDeltaPct,peakDist4,peakRsi4,topExhaust,shockDump,shockPump,closedBars:lClosed,closedHtf:hClosed
        };
      }catch(e){
        return {usable:false,error:String(e.message||e),bull:false,bear:false,htfBull:false,htfBear:false,ret4:0,ret48:0,cvdRatio:0,bDeltaPct:0,peakDist4:0,peakRsi4:50,topExhaust:false,shockDump:false,shockPump:false,closedBars:null,closedHtf:null};
      }
    };
    const [cB,sB]=await Promise.all([
      fetchPair('BTCUSDT',false),
      fetchPair('QQQUSDT',true).then(r=>r.closedBars?r:fetchPair('SPYUSDT',true))
    ]);
    DECIDE.benchData={crypto:cB,stock:sB};
  }

  async function gatherUniverse(){
    const timed=p=>Promise.resolve(p).then(val=>({
      val,
      receivedAt:(val&&typeof val==='object'&&fin(val._receivedAt)&&val._receivedAt>0)?val._receivedAt:Date.now()
    }));
    const [capRows,cgRes,whaleData,gexSnap,tickTimed,premTimed,bookTimed,exInfo]=await Promise.all([
      typeof capEnsureQuiet==='function'?capEnsureQuiet():Promise.resolve(null),
      (typeof CG!=='undefined'&&CG.rows&&CG.snapT>0&&Date.now()-CG.snapT<=7200000)?Promise.resolve({coins:CG.rows,generatedAt:CG.snapT}):jget('cg-snapshot.json',10000).catch(()=>null),
      typeof whaleEnsureQuiet==='function'?whaleEnsureQuiet():Promise.resolve(null),
      (typeof GexState!=='undefined'&&typeof GexState.loadQuiet==='function')?GexState.loadQuiet():Promise.resolve(null),
      /* 复用 index.html 的 reusePublic('tickers') 缓存并保留首次真实接收时间 _receivedAt，绝不用慢速并发请求完成后的组装时间冒充报价时间 */
      timed(typeof reusePublic==='function'?reusePublic('tickers',5000,()=>jget(API+'/fapi/v1/ticker/24hr',25000)):jget(API+'/fapi/v1/ticker/24hr',25000)),
      timed((typeof reusePublic==='function'?reusePublic('premiumIndex',5000,()=>jget(API+'/fapi/v1/premiumIndex',25000)):jget(API+'/fapi/v1/premiumIndex',25000)).catch(()=>[])),
      timed(jget(API+'/fapi/v1/ticker/bookTicker',25000).catch(()=>[])),
      (typeof reusePublic==='function'?reusePublic('fapiExInfo',300000,()=>jget(API+'/fapi/v1/exchangeInfo',15000)):jget(API+'/fapi/v1/exchangeInfo',15000)).catch(()=>null),
      loadBenchmarks()
    ]);
    const tickArr=tickTimed.val,tickReceivedAt=tickTimed.receivedAt;
    const premArr=premTimed.val,premReceivedAt=premTimed.receivedAt;
    const bookArr=bookTimed.val,bookReceivedAt=bookTimed.receivedAt;
    const nonTradingSyms=new Set();
    if(exInfo&&Array.isArray(exInfo.symbols)){
      for(const s of exInfo.symbols){
        const st=s&&(s.status||s.contractStatus);
        if(s&&s.symbol&&st&&st!=='TRADING')nonTradingSyms.add(s.symbol);
      }
    }
    const cgTime=Number(cgRes?.generatedAt),sourceNow=Date.now();
    const cgFresh=Number.isFinite(cgTime)&&cgTime>0&&cgTime<=sourceNow+60000&&sourceNow-cgTime<=7200000;
    if(cgFresh&&Array.isArray(cgRes.coins)&&typeof CG!=='undefined'){CG.rows=cgRes.coins;CG.snapT=cgTime;if(cgRes.levels&&Object.keys(cgRes.levels).length)CG.levels=cgRes.levels}
    const capMap=new Map((capRows||[]).map(r=>[r.sym,r]));
    const cgMap=new Map();
    for(const c of (cgFresh?cgRes.coins||[]:[])){
      const k=String(c.bs||c.s||'').toUpperCase();
      if(k)cgMap.set(k,c);
    }
    const prMap=new Map();
    const nowMs=Date.now();
    for(const p of (Array.isArray(premArr)?premArr:[])){
      if(!p.symbol)continue;
      const mk=+p.markPrice,ix=+p.indexPrice,nf=+p.nextFundingTime;
      const pTime=(fin(+p.time)&&+p.time>0)?+p.time:null;
      prMap.set(p.symbol,{
        fr:fin(+p.lastFundingRate)?+p.lastFundingRate:null,
        mark:mk>0?mk:null,index:ix>0?ix:null,
        sourceAt:pTime,
        basis:(mk>0&&ix>0)?(mk/ix-1)*100:null,
        minsToFunding:nf>nowMs?Math.round((nf-nowMs)/60000):null
      });
    }
    const bookMap=new Map();
    for(const b of (Array.isArray(bookArr)?bookArr:[])){
      if(!b.symbol)continue;
      const bid=+b.bidPrice,ask=+b.askPrice;
      if(bid>0&&ask>=bid){
        const mid=(bid+ask)/2;
        const bTime=(fin(+b.time)&&+b.time>0)?+b.time:null;
        bookMap.set(b.symbol,{bid,ask,spreadPct:(ask-bid)/mid*100,sourceAt:bTime});
      }
    }
    const tickMap=new Map();
    const gTick=(root.S&&root.S.tick&&typeof root.S.tick==='object')?root.S.tick:null;
    for(const t of (Array.isArray(tickArr)?tickArr:[])){
      if(t.symbol&&t.symbol.endsWith('USDT')){
        const px=+t.lastPrice,chg=+t.priceChangePercent,vol=+t.quoteVolume;
        const tTime=(fin(+t.closeTime)&&+t.closeTime>0)?+t.closeTime:null;
        /* V2：同步刷新全局 S.tick，避免长会话挂机时总览与日内背景涨跌幅停留在首屏快照 */
        if(gTick&&px>0)gTick[t.symbol]={...(gTick[t.symbol]||{}),px,chg,vol};
        if(!STABLE_SKIP.has(t.symbol))tickMap.set(t.symbol,{px,chg,vol,sourceAt:tTime});
      }
    }

    const btc=tickMap.get('BTCUSDT')||{chg:0,px:0};
    const eth=tickMap.get('ETHUSDT')||{chg:0,px:0};
    const spy=tickMap.get('SPYUSDT')||{chg:0,px:0};
    const qqq=tickMap.get('QQQUSDT')||{chg:0,px:0};
    const cBench=DECIDE.benchData.crypto||{},sBench=DECIDE.benchData.stock||{};

    const cryptoBias=(btc.chg*0.6+eth.chg*0.4);
    const stockBias=(spy.chg*0.5+qqq.chg*0.5);
    const stockSess=typeof stockMarketSession==='function'?stockMarketSession():{badge:'24/7交易',code:'regular'};

    DECIDE.regime={
      crypto:{
        btcChg:btc.chg,ethChg:eth.chg,bias:cryptoBias,
        shockDump:cBench.shockDump,shockPump:cBench.shockPump,topExhaust:!!cBench.topExhaust,
        label:cBench.usable!==true?'BTC基准K线不可用 · 暂停方向判定'
             :cBench.shockDump?'🛡️ BTC 短线放量急跌熔断护盾开启（自动拦截逆势市价接飞刀做多）'
             :cBench.topExhaust?`⚠️ BTC 冲顶力竭派发预警（高位偏离 ${(cBench.peakDist4||0).toFixed(2)}ATR / 主动Delta ${(cBench.bDeltaPct||0).toFixed(1)}%）：已暂停全场市价追多，解锁右侧破 EMA10 回调做空`
             :cBench.shockPump?'🛡️ BTC 短线逼空急拉护盾开启（自动拦截逆势摸顶市价做空）'
             :cBench.htfBull?'大小周期共振多头排列（优先顺势做多强势龙头与扫损收回）'
             :cBench.recoveryBull?'📈 大盘右侧企稳主升（执行周期收复EMA50/吊灯翻多，放行主流顺势与回踩多单，逆4h均线自动配0.5R半仓护盾）'
             :cBench.bull?'大盘短线企稳翻多（执行周期站上EMA50，优选多头主升与回踩结构）'
             :cBench.htfBear?'大小周期空头压制（优先反弹做空弱势币）'
             :cBench.recoveryBear?'📉 大盘右侧转弱下探（执行周期跌破EMA20/吊灯翻空，严控多单优先高空）'
             :'大盘偏弱整理（执行周期位于EMA20/50下方，严控多单仅做清晰右侧结构）'
      },
      stock:{
        spyChg:spy.chg,qqqChg:qqq.chg,bias:stockBias,
        session:stockSess,
        shockDump:sBench.shockDump,shockPump:sBench.shockPump,topExhaust:!!sBench.topExhaust,
        label:sBench.usable!==true?'美股基准K线不可用 · 暂停方向判定'
             :(stockSess.code==='weekend'||stockSess.code==='holiday')?'⚠️ 美股休市时段（已自动剥离夜间零成交平盘K线，仅限确认限价/次日开盘结构）'
             :sBench.topExhaust?`⚠️ 美股指数冲顶力竭预警（高位偏离 ${(sBench.peakDist4||0).toFixed(2)}ATR）：已暂停市价追多，解锁过热破 EMA10 回调做空`
             :stockBias>=1?'美股风险偏好走强（4h+1h 剥离平盘K线预处理 + QQQ过滤，优选高胜率科技/大宗）'
             :stockBias<=-1?'美股指数承压（优选 4h+1h 顺势做空破位股或对冲大宗）'
             :'美股窄幅整理（仅放行 4h+1h 因果胜率 >=55% 的领涨龙头标的）'
      }
    };

    const all=[];
    for(const [sym,tk] of tickMap.entries()){
      if(!(tk.px>0))continue;
      /* 交易所停牌/待交割/下架合约（如 SNXXUSDT 处于 TRADING_HALT）无实时 bookTicker 挂单，须在初筛前直接剔除，防止误报「标的缺少盘口」 */
      if(nonTradingSyms.has(sym))continue;
      const isSk=typeof isTradFiSymbol==='function'&&isTradFiSymbol(sym);
      if(DECIDE.scope==='crypto'&&isSk)continue;
      if(DECIDE.scope==='stock'&&!isSk)continue;
      /* v6 实证：美股永续在 1h+15m 震荡磨损极高（胜率33%/PF 0.45），而在 4h+1h 去平盘预处理后样本外胜率高达 90.9%；故日内模式自动过滤美股，波段模式全放行 */
      if(DECIDE.style==='intraday'&&isSk)continue;
      const minVol=isSk?2e6:18e6;
      const isCore=CORE_LEADERS_CRYPTO.includes(sym)||CORE_LEADERS_STOCK.includes(sym);
      if(!isCore&&(tk.vol||0)<minVol)continue;

      const bk=bookMap.get(sym)||null;
      if(!bk){
        /* 兜底：若 bookTicker 接口整体健康（bookMap 非空），但个别美股休市或标的 24hr 成交时间戳已冻结超 10 分钟（交易所临时停盘而 exchangeInfo 缓存未刷新），静默跳过不计入盘口缺失故障 */
        if(bookMap.size>0&&((isSk&&stockSess.code!=='regular')||(fin(tk.sourceAt)&&sourceNow-tk.sourceAt>600000)))continue;
        DECIDE.universeGaps++;continue;
      }
      const spreadPct=bk.spreadPct;
      /* 硬性流动性门禁：买卖一价点差 >0.22% 的高滑点品种直接初筛淘汰 */
      if(spreadPct>0.22)continue;

      const cr=capMap.get(sym)||null;
      const base=sym.slice(0,-4);
      const baseClean=base.replace(/^(1000000|10000|1000)/,'');
      const cg=!isSk?(cgMap.get(baseClean)||cgMap.get(base)||null):null;
      const pr=prMap.get(sym)||null;
      const wh=(whaleData&&!isSk&&typeof whaleGetCoinSummary==='function')?whaleGetCoinSummary(sym):null;
      const skMeta=(isSk&&typeof stockMetaOf==='function')?stockMetaOf(sym):null;
      const benchChg=isSk?stockBias:btc.chg;
      const excess24=tk.chg-benchChg;
      const ratioPct=(!isSk&&Number.isFinite(cr?.ratio)&&cr.ratio>=0)?cr.ratio*100:null;
      const liqTot=cg?((cg.ll||0)+(cg.ls||0)):null;
      const longLiqPct=(liqTot&&liqTot>0)?(cg.ll||0)/liqTot*100:null;

      let preScore=Math.log10(Math.max(1e6,tk.vol||1e6))*4.5-spreadPct*40;
      if(Math.abs(excess24)>=8.0)preScore+=15;
      else if(Math.abs(excess24)>=3.0)preScore+=9;
      if(ratioPct!=null&&ratioPct>=12)preScore+=7;
      if(pr?.fr!=null&&pr.fr<=-0.0001&&excess24>0)preScore+=13;
      if(pr?.fr!=null&&pr.fr>=0.00025&&tk.chg>=5)preScore+=10;
      if(longLiqPct!=null&&(longLiqPct>=72||longLiqPct<=28)&&(liqTot||0)>=400000)preScore+=9;
      /* 仅当核心大盘币真有相对异动或超2亿成交时给予温和加分，防止横盘主流币把高换手异动币挤出池外 */
      if(isCore)preScore+=(Math.abs(excess24)>=2.0||tk.vol>=200e6)?6:2;

      const useMark=!!(pr&&pr.mark>0);
      const quoteSourceAt=useMark?(pr.sourceAt??null):(tk.sourceAt??null);
      const quoteReceivedAt=useMark?premReceivedAt:tickReceivedAt;
      const quoteSourceMissing=!(fin(quoteSourceAt)&&quoteSourceAt>0);
      const quoteAt=(!quoteSourceMissing&&fin(quoteReceivedAt)&&quoteReceivedAt>0)?Math.min(quoteSourceAt,quoteReceivedAt):null;
      const bookSourceAt=bk.sourceAt??null;
      const bookAt=(fin(bookSourceAt)&&bookSourceAt>0&&fin(bookReceivedAt)&&bookReceivedAt>0)?Math.min(bookSourceAt,bookReceivedAt):bookReceivedAt;

      all.push({
        sym,base,isStock:isSk,
        stockSessCode:stockSess.code,
        underlyingGroup:UNDERLYING_GROUP[base]||sym,
        sectorKey:skMeta?skMeta.s:'crypto',
        name:skMeta?skMeta.n:base,
        sectorName:skMeta?skMeta.sectorName:'加密永续',
        px:useMark?pr.mark:tk.px,lastPx:tk.px,
        quoteSourceAt,quoteReceivedAt,quoteSourceMissing,quoteAt,
        priceSource:useMark?'markPrice':'ticker24h',
        bid:bk.bid,ask:bk.ask,bookSourceAt,bookReceivedAt,bookAt,
        chg24:tk.chg,vol24:tk.vol,excess24,
        spreadPct,
        fr:pr?.fr??null,minsToFunding:pr?.minsToFunding??null,basis:pr?.basis??null,
        oiv:cr?.oiv??null,ratioPct,
        liqTot,longLiqPct,whale:wh,gex:(typeof GexState!=='undefined'&&typeof GexState.freshOf==='function')?GexState.freshOf(sym):null,preScore
      });
    }

    all.sort((a,b)=>b.preScore-a.preScore);
    const seenGroup=new Set(),secCnt={};
    /* 保障核心高流动性大市值龙头（BTC/ETH/SOL/HYPE/XRP/MSTR/NVDA 等）绝不被小市值高异动山寨币挤出扫描池 */
    const pickFrom=(poolList,maxTotal,maxPerStockSec)=>{
      const res=[];
      const tryAdd=item=>{
        if(res.length>=maxTotal||seenGroup.has(item.underlyingGroup))return;
        if(item.isStock){
          const c=secCnt[item.sectorKey]||0;
          if(c>=maxPerStockSec)return;
          secCnt[item.sectorKey]=c+1;
        }
        seenGroup.add(item.underlyingGroup);
        res.push(item);
      };
      const reserveCap=Math.min(14,Math.max(4,Math.floor(maxTotal*0.4)));
      for(const item of poolList){
        if(res.length>=reserveCap)break;
        const isPriority=item.isStock
          ?(CORE_LEADERS_STOCK.includes(item.sym)||(item.vol24||0)>=50e6)
          :(CORE_LEADERS_CRYPTO.includes(item.sym)||(item.vol24||0)>=250e6);
        if(isPriority)tryAdd(item);
      }
      for(const item of poolList){
        if(res.length>=maxTotal)break;
        tryAdd(item);
      }
      return res;
    };

    if(DECIDE.scope==='all'){
      return [...pickFrom(all.filter(x=>!x.isStock),52,99),...pickFrom(all.filter(x=>x.isStock),14,4)];
    }
    if(DECIDE.scope==='stock')return pickFrom(all,28,6);
    return pickFrom(all,64,99);
  }

  /* ---------- 阶段 2：v6 闭线高胜率三支柱战法 + 订单流验真 + 0.85R 锁利数学期望 ---------- */
  function detectDirectionalSetup(side,meta,closedLtf,closedHtf,closedH4,liveBar,htfSmc,ltfSmc,wfStats,costFrac){
    const isLong=(side==='long');
    const isSk=meta.isStock;
    const isSwing=DECIDE.style==='swing';
    const isCryptoEq247=!!(isSk&&meta.sectorKey==='crypto_eq'&&(meta.vol24||0)>=20e6&&meta.spreadPct<=0.10);
    const useCryptoBenchForSk=isCryptoEq247&&(meta.stockSessCode==='weekend'||meta.stockSessCode==='holiday')&&DECIDE.benchData.crypto?.usable===true;
    const bench=isSk?(useCryptoBenchForSk?(DECIDE.benchData.crypto||{}):(DECIDE.benchData.stock||{})):(DECIDE.benchData.crypto||{});

    /* 大盘急跌/逼空熔断护盾：严禁在大盘放量瀑布时市价接弱势币多单，或逼空急拉时摸顶做空 */
    if(isLong&&bench.shockDump&&meta.excess24<3.5)return null;
    if(!isLong&&bench.shockPump&&meta.excess24>-3.5)return null;
    /* 深度负费率防逼空；正费率对普通币严格阻断 (>=0.06%)，但对高超额强庄龙头放宽至 <0.25% 并强制 0.5R 半仓 */
    if(!isLong&&meta.fr!=null&&meta.fr<=-0.00035)return null;
    if(isLong&&meta.fr!=null&&meta.fr>=0.00060&&(meta.excess24<8.0||meta.fr>=0.0025))return null;

    const n=closedLtf.length,lastIdx=n-1;
    if(lastIdx<60||closedHtf.length<45)return null;
    /* 隔夜/周末大幅跳空保护：美股永续最近一根收线开盘跳空 >1.5% 时暂停开仓，等结构企稳 */
    if(isSk&&closedLtf[lastIdx-1]?.c>0&&Math.abs(closedLtf[lastIdx].o-closedLtf[lastIdx-1].c)/closedLtf[lastIdx-1].c>0.015)return null;

    /* 三时钟严格隔离与新鲜度校验：分离 quoteSourceAt（交易所事件时间）、quoteReceivedAt（本地真实接收时间）与 planCreatedAt。
       缺失上游源时间或超过 15s 新鲜度窗口时，严禁以组装时刻冒充 quoteAt，并强制禁用市价单（allowMarket=false） */
    const nowEval=Date.now();
    const effQuoteAt=fin(meta?.quoteSourceAt)?meta.quoteSourceAt:meta?.quoteAt;
    const recvFresh=!fin(meta?.quoteReceivedAt)||(meta.quoteReceivedAt>0&&meta.quoteReceivedAt<=nowEval+5000&&nowEval-meta.quoteReceivedAt<=MAX_QUOTE_AGE_MS);
    const hasFreshQuote=!!(
      meta&&!meta.quoteSourceMissing&&fin(meta.px)&&meta.px>0&&
      fin(effQuoteAt)&&effQuoteAt>0&&effQuoteAt<=nowEval+5000&&nowEval-effQuoteAt<=MAX_QUOTE_AGE_MS&&
      recvFresh&&(!fin(liveBar?.t)||effQuoteAt>=liveBar.t)
    );
    const klinePx=(liveBar&&fin(liveBar.c)&&liveBar.c>0)?liveBar.c:null;
    const livePx=hasFreshQuote?meta.px:(klinePx!=null?klinePx:(fin(meta?.px)&&meta.px>0?meta.px:null));
    if(!(livePx>0))return null;
    if(hasFreshQuote&&klinePx!=null&&Math.abs(meta.px-klinePx)/klinePx>0.012)return null;
    const closes=closedLtf.map(b=>b.c);
    const e10=calcEmaSeries(closes,10),e20=calcEmaSeries(closes,20),e50=calcEmaSeries(closes,50);
    const atrArr=calcAtrSeries(closedLtf,14),adxArr=calcAdxSeries(closedLtf,14),rsiArr=calcRsiSeries(closes,14);
    const hc=closedHtf.map(b=>b.c),he10=calcEmaSeries(hc,10),he20=calcEmaSeries(hc,20),he50=calcEmaSeries(hc,50);
    const hi=closedHtf.length-1;
    const canRs=(typeof SmcCore!=='undefined'&&typeof SmcCore.calcRegimeSwitch==='function');
    const rsData=(canRs&&n>=60)?SmcCore.calcRegimeSwitch(closedLtf):null;
    const hRs=(canRs&&closedHtf.length>=60)?SmcCore.calcRegimeSwitch(closedHtf):null;

    const atr=atrArr[lastIdx]||ltfSmc.atr||livePx*0.015;
    const adx=fin(adxArr[lastIdx])?adxArr[lastIdx]:20;
    const er=calcEffRatio(closedLtf,lastIdx,16);
    const vwap=calcRollingVwap(closedLtf,lastIdx,isSwing?24:96)||livePx;
    const canAv=(typeof SmcCore!=='undefined'&&typeof SmcCore.anchoredVwap==='function'&&typeof SmcCore.volumeProfile==='function'&&typeof SmcCore.evalPathwayProfile==='function');
    const avSeries=(canAv&&n>=20)?SmcCore.anchoredVwap(closedLtf,6):null;
    const vp72=(canAv&&n>=24)?SmcCore.volumeProfile(closedLtf,lastIdx,{win:Math.min(72,n),bins:24}):null;
    const avRef=avSeries?(isLong?avSeries.bull[lastIdx]:avSeries.bear[lastIdx]):null;
    const avHold=(!fin(avRef))?true:(isLong?(livePx>=avRef-atr*0.15):(livePx<=avRef+atr*0.15));
    const avLimOk=(!fin(avRef))?true:(isLong?(livePx>=avRef-atr*0.35):(livePx<=avRef+atr*0.35));

    const htfFullTrend=isLong
      ?(hc[hi]>he20[hi]&&he20[hi]>he50[hi])
      :(hc[hi]<he20[hi]&&he20[hi]<he50[hi]);
    const htfNotCounter=isLong?!(hc[hi]<he20[hi]&&he20[hi]<he50[hi]):!(hc[hi]>he20[hi]&&he20[hi]>he50[hi]);
    const htfTurnTrend=isLong
      ?(isSwing
        ?(htfNotCounter&&closes[lastIdx]>e50[lastIdx]&&e10[lastIdx]>e20[lastIdx]&&e20[lastIdx]>e20[lastIdx-3]&&rsData?.chanDir?.[lastIdx]===1&&(hc[hi]>hc[Math.max(0,hi-1)]||hc[hi]>he10[hi]))
        :(hc[hi]>he20[hi]&&he10[hi]>he20[hi]&&(he20[hi]>he20[Math.max(0,hi-2)]||hc[hi]>he50[hi])&&(hc[hi]>he50[hi]*0.996||hRs?.chanDir?.[hi]===1)))
      :(isSwing
        ?(htfNotCounter&&closes[lastIdx]<e50[lastIdx]&&e10[lastIdx]<e20[lastIdx]&&e20[lastIdx]<e20[lastIdx-3]&&rsData?.chanDir?.[lastIdx]===-1&&(hc[hi]<hc[Math.max(0,hi-1)]||hc[hi]<he10[hi]))
        :(hc[hi]<he20[hi]&&he10[hi]<he20[hi]&&(he20[hi]<he20[Math.max(0,hi-2)]||hc[hi]<he50[hi])&&(hc[hi]<he50[hi]*1.004||hRs?.chanDir?.[hi]===-1)));
    let h4Aligned=true;
    if(!isSwing&&Array.isArray(closedH4)&&closedH4.length>=40){
      const h4c=closedH4.map(b=>b.c),h4e20=calcEmaSeries(h4c,20),h4e50=calcEmaSeries(h4c,50),h4i=h4c.length-1;
      h4Aligned=isLong?(h4c[h4i]>h4e20[h4i]&&h4e20[h4i]>h4e50[h4i]):(h4c[h4i]<h4e20[h4i]&&h4e20[h4i]<h4e50[h4i]);
    }
    const htfTrendOk=htfFullTrend||htfTurnTrend;
    const rightSideHalfRisk=!htfFullTrend||(!isSwing&&!h4Aligned);

    /* 近 4 根已收盘 K 线真实 Taker CVD 主动买卖净占比（仅统计含有效 tbq 的柱，缺失绝不伪造负流） */
    const recent4=closedLtf.slice(-4).filter(b=>fin(b.delta)&&b.q>0);
    const q4=recent4.reduce((a,b)=>a+b.q,0);
    const cvd4Pct=q4>0?(recent4.reduce((a,b)=>a+b.delta,0)/q4*100):0;
    let avgQ20=0;for(let k=lastIdx-20;k<lastIdx;k++)avgQ20+=closedLtf[k].q;avgQ20=avgQ20/20||1;

    const spProf=precisionStopProfile(isSwing,isSk,costFrac);
    const fmBudget=spProf.fm;
    const isTight=spProf.isTight;
    const allowSniper=spProf.allowSniper;
    const slAtr=spProf.slAtr,slBuf=spProf.slBuf;
    const minStopPct=spProf.minStop;
    const minBreathAtr=spProf.minBreathAtr;
    /* 动态杠杆逐仓防爆仓与等额单笔最大止损硬上限（10x≤1.89%、5x≤3.89%、3x≤6.56%） */
    const maxStopPct=spProf.maxStop;
    const indLeaderLong=(isLong&&(!isSk||isCryptoEq247)&&isSwing&&meta.excess24>=8.0);
    const effMaxStopPct=maxStopPct;
    /* 允许各战法将略宽的结构止损（<=1.85× 硬限）送入末尾「精准狙击挂单优化器」，保留真实结构止损并优化入场价 */
    const rawArchCap=allowSniper?effMaxStopPct*1.85:effMaxStopPct;
    const swLookback=spProf.swLookback;

    /* 美股开盘前 15 分钟 (09:25–09:45 ET) 集合竞价上下插针剧震窗口保护 + 周末休市保护（MSTR/COIN 等 24/7 高换手低点差加密股永续允许 0.5R 跟踪 BTC） */
    let usOpenWhip=false;
    if(isSk){
      try{
        const parts=new Intl.DateTimeFormat('en-US',{timeZone:'America/New_York',weekday:'short',hour:'2-digit',minute:'2-digit',hour12:false}).formatToParts(new Date());
        const wd=parts.find(x=>x.type==='weekday')?.value||'';
        const hh=+(parts.find(x=>x.type==='hour')?.value||0),mm=+(parts.find(x=>x.type==='minute')?.value||0);
        const mins=hh*60+mm;
        if(!['Sat','Sun'].includes(wd)&&mins>=565&&mins<=585)usOpenWhip=true;
      }catch(e){}
    }
    const skBlockedMkt=isSk&&(((meta.stockSessCode==='weekend'||meta.stockSessCode==='holiday')&&!isCryptoEq247)||usOpenWhip||meta.spreadPct>0.12);
    const allowMarket=hasFreshQuote&&!skBlockedMkt&&meta.spreadPct<=0.15;

    /* ATR 标准化防衰竭追涨杀跌闸门：已展开主升段 (EMA20>EMA50 且距EMA50>1.6ATR) 严格收紧市价追多至 <=1.40 ATR & RSI<=64（保留底部首根收复 EMA50 突破的空间），且大盘 topExhaust 时暂停全部市价追多 */
    const ret12=lastIdx>=12?(livePx/closedLtf[lastIdx-12].c-1)*100:0;
    const ret48=lastIdx>=48?(livePx/closedLtf[lastIdx-48].c-1)*100:0;
    const distE20Atr=atr>0?Math.abs(livePx-e20[lastIdx])/atr:0;
    const signedDistE20Atr=atr>0?(livePx-e20[lastIdx])/atr:0;
    const distE50Atr=atr>0?(livePx-e50[lastIdx])/atr:0;
    const isExtendedWave=e20[lastIdx]>e50[lastIdx]&&distE50Atr>1.60;
    const noLateLong=!bench.topExhaust&&distE20Atr<=(indLeaderLong?1.95:(isExtendedWave?1.40:1.75))&&rsiArr[lastIdx]<=(indLeaderLong?69:(isExtendedWave?64:67))&&ret12<(indLeaderLong?30:(isSwing?14:10.0));
    const noLateShort=distE20Atr<=2.30&&rsiArr[lastIdx]>=(isSwing?32:31)&&ret12>(isSwing?-15:-10.5);
    const longLateOk=noLateLong;

    const maxLimDistAbs=Math.min(atr*1.85,livePx*(isSwing?(isSk?0.060:0.065):(isSk?0.036:0.042)));
    /* 对称 4H 反逆势护盾（波段模式）：闭合 excess24>=±8% 绕过漏洞，禁止在 BTC 4H 或 1h 明确反趋势时强开逆势顺势单 */
    const benchH4NotCounter=isLong?(bench.h4NotBear!==false&&bench.htfBear!==true):(bench.h4NotBull!==false&&bench.htfBull!==true);
    const benchStrictBullOk=bench.strictBull===true||bench.htfBull===true||(bench.bull===true&&bench.strictBull===undefined&&bench.htfBull===undefined);
    const benchAligned=isSwing
      ?(isLong?(benchH4NotCounter&&(bench.bull||(!bench.bear&&meta.excess24>=8.0))):(benchH4NotCounter&&(bench.bear||(!bench.bull&&meta.excess24<=-8.0))))
      :(isLong?(bench.bull||meta.excess24>=3.5):(bench.bear||meta.excess24<=-3.5));
    const minAdx=isSwing?(isSk?21:21):20;

    let archetype=null; /* {tier, tag, execMode, entry, sl, entryReason, slReason, baseScore} */
    const lastB=closedLtf[lastIdx],lastRng=Math.max(1e-9,lastB.h-lastB.l);
    const lastClv=isLong?(lastB.c-lastB.l)/lastRng:(lastB.h-lastB.c)/lastRng;

    /* === 战法 ①：S/A级 · 顺势 EMA10/20/OB 回踩/反抽闭线确认（偏离 EMA20 > 1.15ATR 时严禁仅摸高空 EMA10/高位OB 就市价追多） === */
    if(benchAligned&&htfTrendOk&&avHold&&adx>=minAdx&&(isSwing||er>=0.18)){
      let swLo8=1e18,swHi8=0;
      for(let k=lastIdx-swLookback;k<=lastIdx;k++){if(closedLtf[k].l<swLo8)swLo8=closedLtf[k].l;if(closedLtf[k].h>swHi8)swHi8=closedLtf[k].h}

      const maxPullPct=maxLimDistAbs/livePx;
      const alignedObs=[...(ltfSmc.obs||[]),...(htfSmc.obs||[])].filter(o=>o.state!==2&&o.dir===(isLong?1:-1)&&(isLong?o.bottom<livePx:o.top>livePx)&&Math.abs((o.top+o.bottom)/2-livePx)<=livePx*maxPullPct);
      const nearOb=alignedObs.sort((a,b2)=>isLong?(b2.top-a.top):(a.bottom-b2.bottom))[0]||null;

      for(const idx of [lastIdx,lastIdx-1]){
        if(archetype||idx<10)continue;
        const b=closedLtf[idx],bRng=Math.max(1e-9,b.h-b.l);
        const bClv=isLong?(b.c-b.l)/bRng:(b.h-b.c)/bRng;
        const pLo3=Math.min(closedLtf[idx-2].l,closedLtf[idx-1].l,b.l);
        const pHi3=Math.max(closedLtf[idx-2].h,closedLtf[idx-1].h,b.h);
        if(isLong&&longLateOk&&(!isSwing||(htfFullTrend&&benchStrictBullOk)||indLeaderLong)&&e20[idx]>e50[idx]&&lastB.c>=e20[lastIdx]){
          const barDistAtr=atr>0?(b.c-e20[idx])/atr:0;
          const pulled=pLo3<=e20[idx]*1.004||(barDistAtr<=(isSwing?1.15:1.35)&&adx>=(isSwing?33:22)&&e10[idx]>e20[idx]&&pLo3<=e10[idx]*1.005&&b.c>e10[idx])||(barDistAtr<=(isSwing?1.15:1.35)&&nearOb&&pLo3<=nearOb.top*1.004);
          if(pulled&&b.c>e20[idx]&&b.c>b.o&&bClv>=0.58&&(b.delta>0||cvd4Pct>=3.0)&&rsiArr[idx]>=43&&allowMarket&&Math.abs(livePx-b.c)<=atr*0.50){
            const en=livePx;
            const obFits=nearOb&&nearOb.bottom<en&&(!isTight||(en-nearOb.bottom)/en<=rawArchCap);
            const structLo=obFits?Math.min(swLo8,nearOb.bottom):swLo8;
            const sl=Math.min(structLo-atr*slBuf,en-atr*slAtr,en*(1-minStopPct));
            if(en>sl){
              const halfProtect=rightSideHalfRisk||useCryptoBenchForSk||(indLeaderLong&&(!bench.bull||(en-sl)/en>maxStopPct));
              archetype={
                tier:(adx>=25&&cvd4Pct>=3.5&&!rightSideHalfRisk)?'S':'A',
                tag:halfProtect&&indLeaderLong?'独立强势回踩确认':'顺势回踩闭线确认',
                execMode:'market',entry:en,sl,indep:halfProtect,
                entryReason:`${rightSideHalfRisk?'右侧主升拐头确认':'大小周期共振多头排列'}，已回踩 EMA10/20${nearOb?'/需求OB':''} 并收出多头拒绝阳线（主动买盘确认）${halfProtect?'，已自动配 0.5R 半仓护盾':''}`,
                slReason:`跌破近 ${swLookback} 根结构低点 (${fmtScale(structLo,en)}) - ${slBuf}ATR 与 ${slAtr}ATR 精准止损`,
                baseScore:35
              };
            }
          }
        }else if(!isLong&&noLateShort&&e20[idx]<e50[idx]&&lastB.c<=e20[lastIdx]){
          const pulled=pHi3>=e20[idx]*0.996||(adx>=(isSwing?33:22)&&e10[idx]<e20[idx]&&pHi3>=e10[idx]*0.995&&b.c<e10[idx])||(nearOb&&pHi3>=nearOb.bottom*0.996);
          if(pulled&&b.c<e20[idx]&&b.c<b.o&&bClv>=0.58&&(b.delta<0||cvd4Pct<=-3.0)&&rsiArr[idx]<=57&&allowMarket&&Math.abs(livePx-b.c)<=atr*0.50){
            const en=livePx;
            const obFits=nearOb&&nearOb.top>en&&(!isTight||(nearOb.top-en)/en<=rawArchCap);
            const structHi=obFits?Math.max(swHi8,nearOb.top):swHi8;
            const sl=Math.max(structHi+atr*slBuf,en+atr*slAtr,en*(1+minStopPct));
            if(sl>en){
              archetype={
                tier:(adx>=25&&cvd4Pct<=-3.5&&!rightSideHalfRisk)?'S':'A',
                tag:'顺势反抽受阻确认',
                execMode:'market',entry:en,sl,indep:rightSideHalfRisk||useCryptoBenchForSk,
                entryReason:`${rightSideHalfRisk?'右侧转弱拐头确认':'大小周期空头压制'}，已反抽至 EMA10/20${nearOb?'/供给OB':''} 并收出受阻阴线，主动卖盘主导`,
                slReason:`突破近 ${swLookback} 根结构高点 (${fmtScale(structHi,en)}) + ${slBuf}ATR 与 ${slAtr}ATR 精准止损`,
                baseScore:35
              };
            }
          }
        }
      }
    }

    /* === 战法 ②B：S/A级 · 右侧 EMA50 破位/反抽 & 吊灯反转（波段强制 4H 共振护盾，日内强制 1h 不逆势且逆 4H 配 0.5R 半仓） === */
    if(!archetype&&benchAligned&&htfNotCounter&&rsData&&allowMarket){
      let swLo8=1e18,swHi8=0;
      for(let k=lastIdx-swLookback;k<=lastIdx;k++){if(closedLtf[k].l<swLo8)swLo8=closedLtf[k].l;if(closedLtf[k].h>swHi8)swHi8=closedLtf[k].h}
      for(const idx of [lastIdx,lastIdx-1]){
        if(archetype||idx<60)continue;
        const b=closedLtf[idx],prev=closedLtf[idx-1],bRng=Math.max(1e-9,b.h-b.l);
        const clvB=(b.c-b.l)/bRng,clvS=(b.h-b.c)/bRng;
        const slopeUp=e10[idx]>e20[idx]&&e20[idx]>e20[idx-3];
        const slopeDn=e10[idx]<e20[idx]&&e20[idx]<e20[idx-3];
        const chanBull=rsData.chanDir[idx]===1,chanBear=rsData.chanDir[idx]===-1;
        if(isLong&&noLateLong&&lastB.c>e50[lastIdx]&&Math.abs(livePx-b.c)<=atr*0.55){
          /* 波段保留 90 天 4H+BTC 严格多头共振约束；日内放行 1h 同向或吊灯反转右侧突破，并按 rightSideHalfRisk 配 0.5R 半仓护盾 */
          const strictLong4h=isSwing?((htfFullTrend&&benchStrictBullOk)||indLeaderLong):htfTrendOk;
          const freshBreakL=strictLong4h&&chanBull&&slopeUp&&b.c>e50[idx]&&prev.c<=e50[idx-1]*1.003&&b.c>b.o&&clvB>=0.60&&b.delta>0&&b.q>=avgQ20*1.15&&rsiArr[idx]>=50;
          const retestHoldL=strictLong4h&&chanBull&&slopeUp&&b.c>e50[idx]&&prev.c>e50[idx-1]&&b.l<=e50[idx]*1.006&&b.c>b.o&&clvB>=0.56&&(b.delta>0||cvd4Pct>=2.5)&&rsiArr[idx]>=48;
          const chanFlipL=chanBull&&rsData.chanDir[idx-1]===-1&&slopeUp&&(b.c>e50[idx]||b.c>rsData.e200[idx])&&b.c>b.o&&clvB>=0.60&&b.q>=avgQ20*1.10&&b.delta>0;
          if(freshBreakL||retestHoldL||chanFlipL){
            const sl=isTight?Math.min(swLo8-atr*slBuf,livePx-atr*slAtr,livePx*(1-minStopPct)):Math.min(rsData.chanLo[idx],swLo8-atr*0.28,livePx-atr*1.75,livePx*(1-minStopPct));
            if(livePx>sl&&(livePx-sl)/livePx<=rawArchCap){
              const tag=freshBreakL?'右侧EMA50突破确认':(retestHoldL?'右侧EMA50回踩企稳':'吊灯反转右侧突破');
              archetype={
                tier:!rightSideHalfRisk?'S':'A',
                tag,execMode:'market',entry:livePx,sl,tp1Mult:0.80,indep:rightSideHalfRisk||useCryptoBenchForSk,
                entryReason:`闭线站稳 ${isSwing?'1h':'15m'} EMA50 (${fmtScale(e50[idx],livePx)}) 且 Chandelier 吊灯多头共振（EMA10>EMA20 斜率向上 + 主动买盘确认）${rightSideHalfRisk?'，逆滞后大周期均线自动配 0.5R 半仓护盾':''}`,
                slReason:isTight?`跌破近 ${swLookback} 根结构低点 (${fmtScale(swLo8,livePx)}) - ${slBuf}ATR 精准止损`:`跌破吊灯多头保护轨 (${fmtScale(rsData.chanLo[idx],livePx)}) 与近 ${swLookback} 根低点宽止损`,
                baseScore:35
              };
            }
          }
        }else if(!isLong&&noLateShort&&lastB.c<e50[lastIdx]&&Math.abs(livePx-b.c)<=atr*0.55){
          const strictShort4h=isSwing?true:htfTrendOk;
          const freshBreakS=strictShort4h&&chanBear&&slopeDn&&b.c<e50[idx]&&prev.c>=e50[idx-1]*0.997&&b.c<b.o&&clvS>=0.60&&b.delta<0&&b.q>=avgQ20*1.15&&rsiArr[idx]<=50;
          const retestHoldS=strictShort4h&&chanBear&&slopeDn&&b.c<e50[idx]&&prev.c<e50[idx-1]&&b.h>=e50[idx]*0.994&&b.c<b.o&&clvS>=0.56&&(b.delta<0||cvd4Pct<=-2.5)&&rsiArr[idx]<=52;
          const chanFlipS=chanBear&&rsData.chanDir[idx-1]===1&&slopeDn&&(b.c<e50[idx]||b.c<rsData.e200[idx])&&b.c<b.o&&clvS>=0.60&&b.q>=avgQ20*1.10&&b.delta<0;
          if(freshBreakS||retestHoldS||chanFlipS){
            const sl=isTight?Math.max(swHi8+atr*slBuf,livePx+atr*slAtr,livePx*(1+minStopPct)):Math.max(rsData.chanHi[idx],swHi8+atr*0.28,livePx+atr*1.75,livePx*(1+minStopPct));
            if(sl>livePx&&(sl-livePx)/livePx<=rawArchCap){
              const tag=freshBreakS?'右侧EMA50破位确认':(retestHoldS?'右侧EMA50反抽受阻':'吊灯反转顺势追空');
              archetype={
                tier:!rightSideHalfRisk?'S':'A',
                tag,execMode:'market',entry:livePx,sl,tp1Mult:0.80,indep:rightSideHalfRisk||useCryptoBenchForSk,
                entryReason:`闭线跌破 ${isSwing?'1h':'15m'} EMA50 (${fmtScale(e50[idx],livePx)}) 且 Chandelier 吊灯翻空共振（EMA10<EMA20 斜率向下 + 主动卖盘确认）`,
                slReason:isTight?`突破近 ${swLookback} 根结构高点 (${fmtScale(swHi8,livePx)}) + ${slBuf}ATR 精准止损`:`突破吊灯空头保护轨 (${fmtScale(rsData.chanHi[idx],livePx)}) 与近 ${swLookback} 根高点宽止损`,
                baseScore:35
              };
            }
          }
        }
      }
    }

    /* === 战法 ②：S级 · 流动性扫损收回 / 冲高扫损诱多回落（解锁过热高点与大盘冲顶力竭窗口下的扫损回落空单，逆大周期自动配 0.5R 半仓） === */
    for(const idx of [lastIdx,lastIdx-1]){
      if(!isSwing||archetype||idx<25)continue;
      const b=closedLtf[idx],rng=Math.max(1e-9,b.h-b.l);
      const clv=isLong?(b.c-b.l)/rng:(b.h-b.c)/rng;
      let swLo=1e18,swHi=0;
      for(let k=idx-22;k<idx;k++){if(closedLtf[k].l<swLo)swLo=closedLtf[k].l;if(closedLtf[k].h>swHi)swHi=closedLtf[k].h}
      const topSweepOk=!isLong&&!bench.shockPump&&((benchAligned&&htfNotCounter)||(b.c<e10[idx]&&(bench.topExhaust||(rsiArr[idx-1]>=66&&atr>0&&(b.h-e20[idx])/atr>=1.70))));
      if(isLong&&benchAligned&&htfNotCounter&&noLateLong&&b.l<swLo&&b.c>swLo&&b.c>b.o&&clv>=0.65&&b.q>=avgQ20*1.25&&b.delta>0&&rsiArr[idx-1]<=44){
        const sl=Math.min(b.l-atr*slBuf,livePx-atr*slAtr,livePx*(1-minStopPct));
        if(livePx>sl&&Math.abs(livePx-b.c)<=atr*0.55&&allowMarket){
          archetype={
            tier:'S',tag:'流动性扫损收回',execMode:'market',entry:livePx,sl,
            entryReason:`刚完成假跌破前低 (${fmtScale(swLo,livePx)}) 扫损并放量阳线收回，主动买盘吸收明确，现价可入`,
            slReason:`跌破扫损针尖低点 (${fmtScale(b.l,livePx)}) - ${slBuf}ATR 与 ${slAtr}ATR 宽保护`,
            baseScore:36
          };
        }
      }else if(topSweepOk&&noLateShort&&b.h>swHi&&b.c<swHi&&b.c<b.o&&clv>=0.65&&b.q>=avgQ20*1.25&&b.delta<0&&rsiArr[idx-1]>=56){
        const sl=Math.max(b.h+atr*slBuf,livePx+atr*slAtr,livePx*(1+minStopPct));
        if(livePx<sl&&Math.abs(livePx-b.c)<=atr*0.55&&allowMarket){
          const counterTrendHalf=!htfNotCounter||!bench.bear;
          archetype={
            tier:counterTrendHalf?'A':'S',tag:'冲高扫损诱多回落',execMode:'market',entry:livePx,sl,indep:counterTrendHalf,
            entryReason:`刚完成假突破前高 (${fmtScale(swHi,livePx)}) 诱多扫损并放量阴线跌回，主动卖盘砸盘确认，现价可空${counterTrendHalf?'（高位逆大周期回调配 0.5R 半仓护盾）':''}`,
            slReason:`突破扫损针尖高点 (${fmtScale(b.h,livePx)}) + ${slBuf}ATR 与 ${slAtr}ATR 宽保护`,
            baseScore:36
          };
        }
      }
    }

    /* === 战法 ③ & ③S：多空对称极值反转 —— 超卖急跌放量承接V反多 & 山顶过热力竭破EMA10回调空（实测扣费胜率 73.3% / PF 1.93） === */
    if(!archetype&&isLong&&!bench.topExhaust&&!(bench.shockDump&&meta.excess24<0)&&meta.chg24>-22&&allowMarket){
      let swLo16=1e18;
      for(let k=lastIdx-16;k<lastIdx;k++)if(closedLtf[k].l<swLo16)swLo16=closedLtf[k].l;
      if(lastB.l<swLo16&&rsiArr[lastIdx-1]<=28&&lastB.c>lastB.o&&lastClv>=0.68&&lastB.delta>0&&lastB.q>=avgQ20*1.40&&Math.abs(livePx-lastB.c)<=atr*0.55){
        const sl=Math.min(lastB.l-atr*slBuf,livePx-atr*slAtr,livePx*(1-minStopPct));
        if(livePx>sl){
          archetype={
            tier:'S',tag:'超卖放量承接V反',execMode:'market',entry:livePx,sl,
            entryReason:`RSI 跌入深度超卖区 (${rsiArr[lastIdx-1].toFixed(0)}) 刺破前低后已收出 1.4x 放量阳线强力收回，空头宣泄衰竭`,
            slReason:`跌破承接针低点 (${fmtScale(lastB.l,livePx)}) - ${slBuf}ATR 与 ${slAtr}ATR 宽止损`,
            baseScore:34
          };
        }
      }
    }
    if(!archetype&&!isLong&&!bench.shockPump&&(bench.topExhaust||bench.bear||(bench.bDeltaPct==null||bench.bDeltaPct<=1.5))&&allowMarket){
      let peakRsi4=0,peakHiDist4=0,peakHi4=lastB.h;
      for(let k=Math.max(0,lastIdx-3);k<=lastIdx;k++){
        if(fin(rsiArr[k])&&rsiArr[k]>peakRsi4)peakRsi4=rsiArr[k];
        if(atrArr[k]>0)peakHiDist4=Math.max(peakHiDist4,(closedLtf[k].h-e20[k])/atrArr[k]);
        if(closedLtf[k].h>peakHi4)peakHi4=closedLtf[k].h;
      }
      const lastDeltaPct=(lastB.q>0&&fin(lastB.delta))?(lastB.delta/lastB.q*100):0;
      const sellerConfirmed=isSk?(lastB.q>=avgQ20*1.25&&lastClv>=0.68):(lastDeltaPct<=-2.0);
      const prevB=closedLtf[lastIdx-1];
      if(peakRsi4>=(isSwing?66:67)&&peakHiDist4>=(isSwing?1.70:1.75)
          &&prevB&&prevB.c>=e10[lastIdx-1]*0.998&&lastB.c<e10[lastIdx]&&lastB.c>e20[lastIdx]*0.996
          &&lastB.c<lastB.o&&lastClv>=0.62&&sellerConfirmed&&Math.abs(livePx-lastB.c)<=atr*0.50){
        const sl=Math.max(peakHi4+atr*(isTight?0.16:0.25),livePx+atr*(isTight?slAtr:1.45),livePx*(1+minStopPct));
        if(sl>livePx&&(sl-livePx)/livePx<=rawArchCap){
          archetype={
            tier:(bench.topExhaust||lastDeltaPct<=-6.0||peakRsi4>=70)?'S':'A',
            tag:'山顶力竭破线回调空',execMode:'market',entry:livePx,sl,tp1Mult:0.75,indep:true,
            entryReason:`前期冲顶过热 (偏离EMA20 +${peakHiDist4.toFixed(2)}ATR / 峰值RSI ${peakRsi4.toFixed(0)}) 后闭线收阴实质跌破 EMA10 (${fmtScale(e10[lastIdx],livePx)})，主动卖盘主导${!isSk?' (Delta '+lastDeltaPct.toFixed(1)+'%)':''}${bench.topExhaust?' 且大盘同步冲顶力竭':''}，配 0.5R 半仓博取向 EMA20/AVWAP 均值回归`,
            slReason:`突破近 4 根冲顶针尖最高点 (${fmtScale(peakHi4,livePx)}) + ${isTight?'0.16':'0.25'}ATR 精准止损保护`,
            baseScore:36
          };
        }
      }
    }

    /* === 战法 ④ & ⑤：RegimeSwitch 加密双态模块（吊灯趋势追随 + EMA200±σ 震荡中继 + 4H POC，波段与日内共用） === */
    if(!archetype&&!isSk&&benchAligned&&n>=215&&typeof SmcCore!=='undefined'&&typeof SmcCore.calcRegimeSwitch==='function'){
      const rsData=SmcCore.calcRegimeSwitch(closedLtf);
      if(rsData&&rsData.sigma[lastIdx]>0){
        /* 战法 ④：吊灯反转趋势追随 (Chandelier 22,3.0 + EMA200 + 不逆大周期/BTC同向，近两根闭线内翻转且现价未追远) */
        for(const idx of [lastIdx,lastIdx-1]){
          if(archetype||idx<210||!htfNotCounter)continue;
          const b=closedLtf[idx],m=rsData.e200[idx];
          if(isLong&&noLateLong&&rsData.chanDir[idx]===1&&rsData.chanDir[idx-1]===-1&&b.c>m&&b.q>=avgQ20*0.90&&allowMarket&&Math.abs(livePx-b.c)<=atr*0.55){
            const sl=Math.min(rsData.chanLo[idx],livePx*(1-minStopPct));
            if(livePx>sl&&(livePx-sl)/livePx>=minStopPct&&(livePx-sl)/livePx<=rawArchCap){
              archetype={
                tier:!rightSideHalfRisk?'S':'A',tag:'吊灯反转趋势追随',execMode:'market',entry:livePx,sl,tp1Mult:0.80,indep:rightSideHalfRisk,
                entryReason:`大周期与BTC未逆势，价格站稳 EMA200 (${fmtScale(m,livePx)}) 上方且 Chandelier(22,3.0) 吊灯由空翻多，0.80R 平72%推保本锁定高胜率趋势段`,
                slReason:`跌破 Chandelier 吊灯动态止损轨 (${fmtScale(rsData.chanLo[idx],livePx)})`,
                baseScore:35
              };
            }
          }else if(!isLong&&noLateShort&&rsData.chanDir[idx]===-1&&rsData.chanDir[idx-1]===1&&b.c<m&&b.q>=avgQ20*0.90&&allowMarket&&Math.abs(livePx-b.c)<=atr*0.55){
            const sl=Math.max(rsData.chanHi[idx],livePx*(1+minStopPct));
            if(sl>livePx&&(sl-livePx)/livePx>=minStopPct&&(sl-livePx)/livePx<=rawArchCap){
              archetype={
                tier:!rightSideHalfRisk?'S':'A',tag:'吊灯反转顺势追空',execMode:'market',entry:livePx,sl,tp1Mult:0.80,indep:rightSideHalfRisk,
                entryReason:`大周期与BTC空头对齐，价格受制 EMA200 (${fmtScale(m,livePx)}) 下方且 Chandelier(22,3.0) 吊灯由多翻空，0.80R 平72%推保本追踪主跌`,
                slReason:`突破 Chandelier 吊灯动态止损轨 (${fmtScale(rsData.chanHi[idx],livePx)})`,
                baseScore:35
              };
            }
          }
        }
        /* 战法 ⑤：震荡中继波动轨 (±1σ 进 / ±2σ 止盈 / EMA200 止损 + 4H POC 与大盘同向过滤 + 仅市价闭线确认) */
        if(!archetype&&adx<28&&htfNotCounter&&rsData.sigma[lastIdx-1]>0&&allowMarket&&Math.abs(livePx-lastB.c)<=atr*0.45){
          const prevB=closedLtf[lastIdx-1],m=rsData.e200[lastIdx],s=rsData.sigma[lastIdx];
          const z=(lastB.c-m)/s,pz=(prevB.c-rsData.e200[lastIdx-1])/rsData.sigma[lastIdx-1];
          const poc=rsData.poc4h[lastIdx];
          const maxOscCap=Math.min(isSwing?0.065:0.048,rawArchCap);
          if(!isLong&&noLateShort&&m<rsData.e200[lastIdx-10]&&pz>-1.0&&z<=-1.0&&lastB.c<lastB.o&&(poc==null||livePx<poc)){
            const sl=m,en=livePx,sp=(sl-en)/en;
            if(sp>=minStopPct&&sp<=maxOscCap){
              archetype={
                tier:'A',tag:'中继震荡波动轨',execMode:'market',entry:en,sl,indep:rightSideHalfRisk,
                tp1Fixed:m-2.0*s,tp2Fixed:m-2.8*s,
                entryReason:`ADX=${adx.toFixed(0)} 震荡市中 BTC 与 EMA200 (${fmtScale(m,en)}) 向下共振，闭线下破 -1σ (${fmtScale(m-s,en)})${poc!=null?' 且压制于 4H POC ('+fmtScale(poc,en)+') 下方':''}，狙击 -2σ 轨道`,
                slReason:`反抽收复 EMA200 中轴 (${fmtScale(m,en)}) 止损`,
                baseScore:32
              };
            }
          }else if(isLong&&noLateLong&&m>rsData.e200[lastIdx-10]&&pz<1.0&&z>=1.0&&lastB.c>lastB.o&&(poc==null||livePx>poc)){
            const sl=m,en=livePx,sp=(en-sl)/en;
            if(sp>=minStopPct&&sp<=maxOscCap){
              archetype={
                tier:'A',tag:'中继震荡波动轨',execMode:'market',entry:en,sl,indep:rightSideHalfRisk,
                tp1Fixed:m+2.0*s,tp2Fixed:m+2.8*s,
                entryReason:`ADX=${adx.toFixed(0)} 震荡市中 BTC 与 EMA200 (${fmtScale(m,en)}) 向上共振，闭线上穿 +1σ (${fmtScale(m+s,en)})${poc!=null?' 且站稳 4H POC ('+fmtScale(poc,en)+') 上方':''}，狙击 +2σ 轨道`,
                slReason:`跌破 EMA200 中轴 (${fmtScale(m,en)}) 止损`,
                baseScore:32
              };
            }
          }
        }
      }
    }

    /* === 战法 ⑥：S/A级 · 独立强庄顺势浅回踩延续 (防冲顶过热收紧至 <=1.75ATR & RSI<=68 且大盘非冲顶力竭) === */
    if(!archetype&&isLong&&!bench.topExhaust&&(!isSk||isCryptoEq247)&&meta.excess24>=(isSwing?10.0:6.0)&&htfTrendOk&&distE20Atr<=1.75&&adx>=(isSwing?24:21)&&ret48<60&&allowMarket&&Math.abs(livePx-lastB.c)<=atr*0.45){
      const prevB=closedLtf[lastIdx-1];
      if(lastB.c>e10[lastIdx]&&e10[lastIdx]>e20[lastIdx]&&e20[lastIdx]>e50[lastIdx]&&rsiArr[lastIdx]>=48&&rsiArr[lastIdx]<=68&&Math.min(prevB.l,lastB.l)<=e10[lastIdx]*1.006&&lastB.c>lastB.o&&lastClv>=0.60&&(lastB.delta>0||cvd4Pct>=2.5)&&lastB.q>=avgQ20*1.05){
        let swLo8=1e18;for(let k=lastIdx-swLookback;k<=lastIdx;k++)if(closedLtf[k].l<swLo8)swLo8=closedLtf[k].l;
        const sl=Math.min(swLo8-atr*(isTight?slBuf:0.30),livePx-atr*(isTight?slAtr:1.6),livePx*(1-minStopPct));
        if(livePx>sl&&(livePx-sl)/livePx<=rawArchCap){
          archetype={
            tier:(adx>=28&&meta.excess24>=15)?'S':'A',
            tag:'独立强势EMA10延续',execMode:'market',entry:livePx,sl,indep:true,
            entryReason:`独立主升龙头（24h超额BTC ${pct(meta.excess24,1)}，ADX ${adx.toFixed(0)}），大周期与执行周期多头共振中浅回踩 EMA10 放量阳线收回`,
            slReason:`跌破近 ${swLookback} 根结构低点 (${fmtScale(swLo8,livePx)}) - ${isTight?slBuf:0.30}ATR 精准止损`,
            baseScore:35
          };
        }
      }
    }

    /* === 战法 ⑦：A/S级 · 主跌反抽压力高空（波段已下线 90 天牛/震荡/熊三周期 263 笔统计显著负期望的「主升回踩支撑低吸」，仅保留正期望主跌高空与日内 15m 低吸） === */
    const limHistoryVerified=!!(wfStats&&(wfStats.limPass||(wfStats.pass&&wfStats.wr>=60&&wfStats.avgR>=0.05&&(wfStats.limAvgR==null||wfStats.limAvgR>=-0.05))));
    if(!archetype&&limHistoryVerified&&avLimOk&&benchAligned&&htfTrendOk&&(hasFreshQuote||Math.abs(livePx-lastB.c)<=atr*0.80)){
      const trendStrL=adx>=(isSwing?20:19)||(er>=0.24&&rsData?.chanDir?.[lastIdx]===1&&(e10[lastIdx]-e20[lastIdx])/atr>=0.14);
      const trendStrS=adx>=(isSwing?20:19)||(er>=0.24&&rsData?.chanDir?.[lastIdx]===-1&&(e20[lastIdx]-e10[lastIdx])/atr>=0.14);
      let swLo8=1e18,swHi8=0;
      for(let k=lastIdx-swLookback;k<=lastIdx;k++){if(closedLtf[k].l<swLo8)swLo8=closedLtf[k].l;if(closedLtf[k].h>swHi8)swHi8=closedLtf[k].h}
      if(isLong&&!isSwing&&trendStrL&&lastB.c>=e20[lastIdx]*1.002&&e10[lastIdx]>e20[lastIdx]&&e20[lastIdx]>e20[lastIdx-3]&&(e20[lastIdx]>e50[lastIdx]||(lastB.c>e50[lastIdx]&&rsData?.chanDir?.[lastIdx]===1))&&(cvd4Pct>=0||lastB.delta>0)&&rsiArr[lastIdx]>=46&&rsiArr[lastIdx]<=(indLeaderLong?76:74)){
        const useE50Flip=(lastB.c>e50[lastIdx]&&e50[lastIdx]>e10[lastIdx]&&e50[lastIdx]<livePx-atr*0.15);
        const deepSup=(fin(avRef)&&avRef>=e20[lastIdx]*0.995&&avRef<=0.5*(e10[lastIdx]+e20[lastIdx]))
          ?avRef
          :((signedDistE20Atr>1.15||bench.topExhaust)?e20[lastIdx]*1.002:Math.min(0.35*e10[lastIdx]+0.65*e20[lastIdx],e20[lastIdx]+atr*0.25));
        const supRef=useE50Flip?e50[lastIdx]:deepSup;
        const pullPx=Math.min(supRef,livePx-atr*0.18);
        if(pullPx>=e20[lastIdx]*0.988&&pullPx<livePx-atr*0.12&&(livePx-pullPx)<=maxLimDistAbs){
          const sl=Math.min(swLo8-atr*slBuf,pullPx-atr*slAtr,pullPx*(1-minStopPct));
          if(pullPx>sl&&(pullPx-sl)/pullPx<=rawArchCap){
            const halfProtect=rightSideHalfRisk||useCryptoBenchForSk||indLeaderLong||!!bench.topExhaust;
            const supLabel=useE50Flip?'EMA50突破回踩位':'EMA20与锚定AVWAP共振支撑带';
            archetype={
              tier:((wfStats.limPass||wfStats.wr>=65)&&!halfProtect)?'S':'A',
              tag:'主升回踩支撑低吸',execMode:'limit',entry:pullPx,sl,indep:halfProtect,
              entryReason:`已突破进入主升通道（EMA10>EMA20 斜率向上），拒绝山顶浅层接盘，下移至 ${supLabel} (${fmtScale(pullPx,livePx)}) 预埋深回踩低吸单${halfProtect?'（配0.5R半仓护盾）':''}`,
              slReason:`跌破近 ${swLookback} 根结构低点 (${fmtScale(swLo8,pullPx)}) - ${slBuf}ATR 与 ${slAtr}ATR 精准止损`,
              baseScore:34
            };
          }
        }
      }else if(!isLong&&trendStrS&&(isSwing?(lastB.c<e10[lastIdx]):(lastB.c<=e20[lastIdx]*0.998))&&e10[lastIdx]<e20[lastIdx]&&e20[lastIdx]<e20[lastIdx-3]&&(e20[lastIdx]<e50[lastIdx]||(lastB.c<e50[lastIdx]&&rsData?.chanDir?.[lastIdx]===-1))&&(cvd4Pct<=0||lastB.delta<0)&&rsiArr[lastIdx]<=(isSwing?50:54)&&rsiArr[lastIdx]>=26){
        const useE50Flip=(lastB.c<e50[lastIdx]&&e50[lastIdx]<e10[lastIdx]&&e50[lastIdx]>livePx+atr*0.15);
        const resRef=useE50Flip?e50[lastIdx]:e10[lastIdx];
        const pullPx=Math.max(resRef,livePx+atr*(isSwing?0.20:0.18));
        if(pullPx<=e20[lastIdx]*(isSwing?1.005:1.012)&&(isSwing||pullPx>livePx+atr*0.12)&&(pullPx-livePx)<=maxLimDistAbs){
          const sl=Math.max(swHi8+atr*slBuf,pullPx+atr*slAtr,pullPx*(1+minStopPct));
          if(sl>pullPx&&(sl-pullPx)/pullPx<=rawArchCap){
            const supLabel=useE50Flip?'EMA50破位反抽位':'EMA10顺势压力带';
            archetype={
              tier:((wfStats.limPass||wfStats.wr>=65)&&!rightSideHalfRisk)?'S':'A',
              tag:'主跌反抽压力高空',execMode:'limit',entry:pullPx,sl,indep:rightSideHalfRisk||useCryptoBenchForSk,
              entryReason:`主跌通道运行中（EMA10<EMA20 斜率向下），拒绝底部盲追，在 ${supLabel} (${fmtScale(pullPx,livePx)}) 预埋反抽高空单`,
              slReason:`突破近 ${swLookback} 根结构高点 (${fmtScale(swHi8,pullPx)}) + ${slBuf}ATR 与 ${slAtr}ATR 精准止损`,
              baseScore:34
            };
          }
        }
      }
    }

    if(!archetype)return null;
    if(archetype.execMode==='market'&&!hasFreshQuote)return null;

    let entry=archetype.entry,sl=archetype.sl,execMode=archetype.execMode,precisionSniper=false;
    let stopPct=Math.abs(entry-sl)/entry;
    const effMinStop=isTight?minStopPct*0.95:(archetype.tag.includes('吊灯')||archetype.tag.includes('波动轨')?0.008:minStopPct*0.92);

    /* 精准止损硬上限 + 狙击挂单优化器：
       1) 绝不硬砍真实结构止损位；若真实结构止损距离在 (effMaxStopPct, 1.85×effMaxStopPct] 且标的波动率允许（ATR 呼吸空间足够），
          则保留真实结构 sl 不变，自动将入场价优化为更贴近支撑/阻力的回踩/反抽狙击挂单，实现「高胜率 + 真结构止损 + 单笔计划风险严格 <=$maxLossUsd」；
       2) 若标的本身单柱噪音过大（ATR×minBreathAtr 超过止损上限）或结构止损过宽，坚决淘汰，避免高噪插针币拉低精准度。 */
    if(allowSniper&&stopPct>effMaxStopPct){
      const canBreathe=!isTight||!(atr>0&&(atr*minBreathAtr)/sl>effMaxStopPct);
      if(canBreathe&&stopPct<=effMaxStopPct*1.85){
        const targetStop=effMaxStopPct*0.94;
        const sniperEn=isLong?(sl/(1-targetStop)):(sl/(1+targetStop));
        const betterThanLive=isLong?(sniperEn<livePx*0.9995):(sniperEn>livePx*1.0005);
        const moveDist=Math.abs(livePx-sniperEn);
        const sniperRisk=Math.abs(sniperEn-sl);
        const maxMovePct=Math.max(0.022,effMaxStopPct*0.70);
        if(betterThanLive&&moveDist<=Math.min(atr*1.25,livePx*maxMovePct)&&(!isTight||!(atr>0)||sniperRisk>=atr*minBreathAtr)&&sniperRisk/sniperEn<=effMaxStopPct){
          entry=sniperEn;
          execMode='limit';
          stopPct=sniperRisk/entry;
          precisionSniper=true;
        }
      }
    }

    if(!(sl>0)||stopPct>effMaxStopPct||stopPct<effMinStop){
      if(fmBudget&&stopPct>effMaxStopPct)DECIDE.rejectedStopCap=(DECIDE.rejectedStopCap||0)+1;
      return null;
    }
    if(isTight&&atr>0&&Math.abs(entry-sl)<atr*minBreathAtr){
      DECIDE.rejectedStopCap=(DECIDE.rejectedStopCap||0)+1;
      return null;
    }
    let recommendedLev=null,allowedLev=null;
    if(spProf.autoLevFromStructure&&fmBudget&&typeof SmcCore!=='undefined'&&typeof SmcCore.calcRiskAllowedLeverage==='function'){
      const levPlan=SmcCore.calcRiskAllowedLeverage({
        marginUsd:fmBudget.margin,maxLossUsd:fmBudget.maxLossUsd,stopPct,costFrac,
        ladder:C1_LEV_LADDER,allowCustom:false,maxExchangeLev:clampLev(DECIDE.orderLev)
      });
      if(!levPlan||!levPlan.ok){
        DECIDE.rejectedStopCap=(DECIDE.rejectedStopCap||0)+1;
        return null;
      }
      recommendedLev=levPlan.chosenLev;
      allowedLev=levPlan.allowedLev;
    }else if(fmBudget&&fmBudget.notional*(stopPct+costFrac)>fmBudget.maxLossUsd+0.01){
      /* 双重美元止损硬核验：确保在等额模式下单笔含费计划风险 100% <= maxLossUsd */
      DECIDE.rejectedStopCap=(DECIDE.rejectedStopCap||0)+1;
      return null;
    }

    const riskNow=Math.abs(entry-sl);
    /* 抑制波段远端限价单逆向选择与踏空撤单：84 笔全量复盘 >1.15R 远端单负期望且易被逼空吃单，0.95R~1.15R 保留大赢单，故波段上限收紧至 1.15R；日内维持原参数 */
    if(execMode==='limit'&&Math.abs(entry-livePx)>Math.min(maxLimDistAbs,riskNow*(isSwing?1.15:(isTight?1.85:1.60))))return null;

    /* 墙前防硬顶：若 0.70R 内紧贴强未破反向 OB 墙，放弃市价单防止碰壁即止损 */
    const oppObs=[...(ltfSmc.obs||[]),...(htfSmc.obs||[])].filter(o=>o.state===0&&o.dir===(isLong?-1:1));
    const wall=oppObs.find(o=>isLong?(o.bottom>entry&&(o.bottom-entry)<riskNow*0.70):(o.top<entry&&(entry-o.top)<riskNow*0.70));
    if(wall&&execMode==='market')return null;

    /* v6 高胜率止盈几何 + 期权 GEX 墙磁吸联动：CallWall 作多单压力目标，PutWall 作空单支撑目标
       波段限价单防未成交先触 TP1 撤单留 0.30R 缓冲即可，避免把 TP1 从 0.80R 拉远到 1.5R+ 导致浮盈逾 1R 仍无法推保本 */
    const magnets=[];
    const gx=meta.gex||null;
    const clearBuf=(isSwing&&execMode==='limit')?0.30:0.55;
    const minClearPx=isLong?(livePx+riskNow*clearBuf):Math.max(entry*0.15,livePx-riskNow*clearBuf);
    if(isLong){
      for(const b of (ltfSmc.bsl||[]))if(b.price>Math.max(entry,minClearPx))magnets.push({p:b.price,src:'小周期未扫前高流动性(BSL)'});
      for(const b of (htfSmc.bsl||[]))if(b.price>Math.max(entry,minClearPx))magnets.push({p:b.price,src:'大周期未扫前高流动性(BSL)'});
      for(const e of (ltfSmc.eq||[]))if(!e.swept&&e.price>Math.max(entry,minClearPx))magnets.push({p:e.price,src:'等高止损池(EQH)'});
      if(gx?.cw>Math.max(entry,minClearPx))magnets.push({p:gx.cw,src:'期权 GEX Call Wall 压力墙'});
      if(gx?.maxPosGex>Math.max(entry,minClearPx)&&gx.maxPosGex!==gx.cw)magnets.push({p:gx.maxPosGex,src:'期权正 Gamma 磁吸极值(+Γ)'});
      if(meta.whale?.nearShortPx>Math.max(entry,minClearPx))magnets.push({p:meta.whale.nearShortPx,src:'HL巨鲸空单强平簇'});
      if(htfSmc.swingHigh>Math.max(entry,minClearPx))magnets.push({p:htfSmc.swingHigh,src:'大周期摆动高点'});
      magnets.sort((a,b)=>a.p-b.p);
    }else{
      for(const s of (ltfSmc.ssl||[]))if(s.price>0&&s.price<Math.min(entry,minClearPx))magnets.push({p:s.price,src:'小周期未扫前低流动性(SSL)'});
      for(const s of (htfSmc.ssl||[]))if(s.price>0&&s.price<Math.min(entry,minClearPx))magnets.push({p:s.price,src:'大周期未扫前低流动性(SSL)'});
      for(const e of (ltfSmc.eq||[]))if(!e.swept&&e.price>0&&e.price<Math.min(entry,minClearPx))magnets.push({p:e.price,src:'等低止损池(EQL)'});
      if(gx?.pw>0&&gx.pw<Math.min(entry,minClearPx))magnets.push({p:gx.pw,src:'期权 GEX Put Support 支撑墙'});
      if(gx?.maxNegGex>0&&gx.maxNegGex<Math.min(entry,minClearPx)&&gx.maxNegGex!==gx.pw)magnets.push({p:gx.maxNegGex,src:'期权负 Gamma 极值目标'});
      if(meta.whale?.nearLongPx>0&&meta.whale.nearLongPx<Math.min(entry,minClearPx))magnets.push({p:meta.whale.nearLongPx,src:'HL巨鲸多单强平簇'});
      if(htfSmc.swingLow>0&&htfSmc.swingLow<Math.min(entry,minClearPx))magnets.push({p:htfSmc.swingLow,src:'大周期摆动低点'});
      if(archetype.tag.includes('力竭')){
        if(e20[lastIdx]>0&&e20[lastIdx]<Math.min(entry,minClearPx))magnets.push({p:e20[lastIdx],src:'EMA20 均值回归中轴'});
        if(fin(avRef)&&avRef>0&&avRef<Math.min(entry,minClearPx))magnets.push({p:avRef,src:'波段锚定 AVWAP 回归目标'});
      }
      magnets.sort((a,b)=>b.p-a.p);
    }

    const tp1Mult=archetype.tp1Mult||0.80;
    const minTp1Dist=riskNow*Math.max(0.76,tp1Mult*0.95)+entry*costFrac*1.80;
    const validTp1=m=>{
      const d=Math.abs(m.p-entry);
      if(d<minTp1Dist||d>riskNow*1.30)return false;
      if(execMode==='limit')return isLong?(m.p>=minClearPx):(m.p<=minClearPx);
      return isLong?(m.p>entry):(m.p<entry);
    };
    const tp1Cand=archetype.tp1Fixed?null:magnets.find(validTp1);
    let tp1,tp1Src;
    if(archetype.tp1Fixed&&(isLong?(archetype.tp1Fixed>entry+riskNow*0.76):(archetype.tp1Fixed<entry-riskNow*0.76))){
      tp1=archetype.tp1Fixed;tp1Src='波动轨 ±2σ 中继目标';
    }else if(tp1Cand){tp1=tp1Cand.p;tp1Src=tp1Cand.src}
    else{
      const baseT=isLong?entry+Math.max(minTp1Dist,riskNow*tp1Mult):Math.max(entry*0.15,entry-Math.max(minTp1Dist,riskNow*tp1Mult));
      tp1=execMode==='limit'?(isLong?Math.max(baseT,minClearPx):Math.min(baseT,minClearPx)):baseT;
      tp1Src=archetype.tp1Mult?`吊灯 ${tp1Mult.toFixed(2)}R 保本锁定位`:'高胜率 0.80R 锁利推保本位';
    }
    const maxTp2Dist=Math.min(riskNow*3.4,entry*(isSwing?0.15:0.10));
    const tp2Cand=archetype.tp2Fixed?null:magnets.find(m=>{
      const d=Math.abs(m.p-entry);
      return d<=maxTp2Dist&&(isLong?(m.p>tp1+riskNow*0.65):(m.p<tp1-riskNow*0.65));
    });
    const tp2=(archetype.tp2Fixed&&(isLong?(archetype.tp2Fixed>tp1+riskNow*0.5):(archetype.tp2Fixed<tp1-riskNow*0.5)))
      ?archetype.tp2Fixed
      :(tp2Cand?tp2Cand.p:(isLong?Math.max(tp1+riskNow*0.95,entry+riskNow*2.10):Math.max(entry*0.1,Math.min(tp1-riskNow*0.95,entry-riskNow*2.10))));
    const tp2Src=archetype.tp2Fixed?'波动轨 ±2.8σ 延伸目标':(tp2Cand?tp2Cand.src:'趋势 2.10R 尾仓延伸目标');

    const tp1Pct=Math.abs(tp1-entry)/entry;
    const tp2Pct=Math.abs(tp2-entry)/entry;
    const unitLoss=stopPct+costFrac;
    const netRR1=(tp1Pct-costFrac)/unitLoss;
    const netRR2=(tp2Pct-costFrac)/unitLoss;
    if(!(netRR1>=0.68))return null;

    /* 路线一二级过滤：零前视波段锚定 AVWAP × 72柱成交量分布（POC / VAH-VAL / LVN 低阻通道） */
    const pathVp=(canAv&&vp72)?SmcCore.evalPathwayProfile(vp72,entry,tp1,atr,side):null;
    const isReversalSweep=archetype.tag.includes('超卖')||archetype.tag.includes('扫损')||archetype.tag.includes('力竭');
    if(pathVp&&!isReversalSweep){
      if(!pathVp.inValueSupport&&!avHold)return null;
      if(execMode==='market'&&(isSwing?(pathVp.heavyWall&&!archetype.indep):pathVp.extremeWall))return null;
      if(execMode==='limit'&&pathVp.extremeWall)return null;
    }

    /* 多维正期望打分 */
    let score=archetype.baseScore;
    const reasons=[archetype.entryReason];
    if(precisionSniper&&fmBudget){
      reasons.unshift(`🎯 精准止损狙击挂单：保留真实结构止损 (${fmtScale(sl,entry)}) 不妥协，入场优化至 ${fmtScale(entry,entry)}（止损 -${(stopPct*100).toFixed(2)}%，计划 ${fmBudget.lev}x 含费风险 ≤$${Math.round(fmBudget.maxLossUsd)}）`);
    }else if(recommendedLev!=null&&fmBudget){
      const estRiskC1=Math.round(fmBudget.margin*recommendedLev*(stopPct+costFrac));
      reasons.unshift(`结构优先 (C1)：完整保留结构止损 (${fmtScale(sl,entry)}，-${(stopPct*100).toFixed(2)}%)，按 $${Math.round(fmBudget.maxLossUsd)} 计划预算匹配 ${recommendedLev}x 杠杆（计划风险 $${estRiskC1}，不含跳价/资费保证）`);
    }

    if(pathVp){
      if(!isLong&&archetype.tag.includes('力竭')&&entry>pathVp.vah){
        score+=5;
        reasons.push(`价格悬于 72柱价值区上沿 VAH (${fmtScale(pathVp.vah,entry)}) 之上超买溢价区，向筹码重心 POC (${fmtScale(pathVp.poc,entry)}) 回归空间清晰`);
      }else if(avHold&&pathVp.inValueSupport&&pathVp.lvnCorridor){
        score+=7;
        reasons.push(`守住波段锚定 AVWAP (${fmtScale(avRef||vwap,entry)}) 与价值区${isLong?'下沿VAL':'上沿VAH'} (${fmtScale(isLong?pathVp.val:pathVp.vah,entry)})，至 TP1 为 LVN 低阻通道 (密度 ${pathVp.meanPathDensity.toFixed(2)}x)`);
      }else if(avHold&&pathVp.inValueSupport&&!pathVp.heavyWall){
        score+=4;
        reasons.push(`站稳波段锚定成本 AVWAP (${fmtScale(avRef||vwap,entry)})，72柱筹码峰 POC ${fmtScale(pathVp.poc,entry)} 未构成近端阻挡`);
      }else if(pathVp.heavyWall){
        score-=6;
        reasons.push(`⚠️ 注意入场至 TP1 路径存在密集筹码峰 POC ${fmtScale(pathVp.poc,entry)} (峰值密度 ${pathVp.maxPathDensity.toFixed(1)}x)`);
      }
    }

    if((isLong&&bench.bull)||(!isLong&&(bench.bear||bench.topExhaust)))score+=8;
    if(isLong&&meta.excess24>=2.0){
      score+=9;reasons.push(`相对大盘超额走强 ${pct(meta.excess24,1)}，资金承接领先`);
    }else if(!isLong&&meta.excess24<=-2.0){
      score+=9;reasons.push(`相对大盘明显走弱 ${pct(meta.excess24,1)}，空头宣泄主导`);
    }else if(!isLong&&archetype.tag.includes('力竭')){
      score+=7;reasons.push(`前期拉升过热后买盘枯竭跌破 EMA10，捕捉高位多头获利盘回吐段`);
    }else if((isLong&&meta.excess24>0)||(!isLong&&meta.excess24<0)){
      score+=4;
    }else if((meta.sym==='BTCUSDT'||meta.sym==='ETHUSDT')&&((isLong&&meta.chg24>=2.5)||(!isLong&&meta.chg24<=-2.5))){
      score+=6;reasons.push(`大盘核心流动性中军同步领涨/领跌 (${pct(meta.chg24,1)})，深度最优`);
    }

    if((isLong&&cvd4Pct>=5)||(!isLong&&cvd4Pct<=-5)){
      score+=10;
      reasons.push(`近 4 根闭线主动${isLong?'买盘':'卖盘'}净优势 (CVD ${pct(cvd4Pct,1)})，真金白银订单流同向确认`);
    }else if((isLong&&cvd4Pct>0)||(!isLong&&cvd4Pct<0)){
      score+=5;
    }

    let derivPts=4;
    if(isLong){
      if(meta.fr!=null&&meta.fr<=-0.00008){
        derivPts+=10;
        const fNote=meta.minsToFunding!=null&&meta.minsToFunding<=90?`（距结算仅 ${meta.minsToFunding}m）`:'';
        reasons.push(`负资金费率 ${(meta.fr*100).toFixed(4)}%${fNote}，持多顺收空头补贴且具轧空燃料`);
      }else if(meta.fr!=null&&meta.fr>=0.00045){
        derivPts-=8;
      }
      if(meta.ratioPct!=null&&meta.ratioPct>=14)derivPts+=4;
      if(meta.whale?.longPct!=null&&meta.whale.longPct>=56)derivPts+=3;
    }else{
      if(meta.fr!=null&&meta.fr>=0.00020){
        derivPts+=10;
        reasons.push(`正资金费率 +${(meta.fr*100).toFixed(4)}%，多头杠杆拥挤，做空顺收资费`);
      }else if(meta.fr!=null&&meta.fr<=-0.00020){
        derivPts-=6;
      }
      if(meta.basis!=null&&meta.basis>=0.10){
        derivPts+=4;reasons.push(`合约标记溢价 +${meta.basis.toFixed(2)}%，具均值回归引力`);
      }
      if(meta.whale?.longPct!=null&&meta.whale.longPct<=44)derivPts+=3;
    }
    score+=Math.max(-4,Math.min(18,derivPts));

    if(wfStats.n>=2){
      if(wfStats.wr>=65&&wfStats.avgR>=0.25){
        score+=12;
        reasons.push(`近${isSwing?30:15}天同模型因果实测 ${wfStats.n} 次：胜率 ${wfStats.wr.toFixed(0)}% · 均赚 +${wfStats.avgR.toFixed(2)}R/笔`);
      }else if(wfStats.avgR>=0.05){
        score+=7;
        reasons.push(`近${isSwing?30:15}天因果回测 ${wfStats.n} 次：胜率 ${wfStats.wr.toFixed(0)}% · 净期望 +${wfStats.avgR.toFixed(2)}R`);
      }
    }else if(wfStats.limN>=2&&wfStats.limPass){
      score+=wfStats.limWr>=65?10:7;
      reasons.push(`近${isSwing?30:15}天因果限价回测 ${wfStats.limN} 次：胜率 ${wfStats.limWr.toFixed(0)}% · 均+${wfStats.limAvgR.toFixed(2)}R`);
    }

    /* 期权 GEX 墙与 HVL 零 Gamma 状态联动评分 */
    if(gx){
      if(gx.hvl>0){
        if(livePx>gx.hvl&&gx.netGex>0){
          score+=(archetype.tag.includes('波动轨')||archetype.tag.includes('回踩'))?5:2;
          reasons.push(`期权处于 HVL(${fmtScale(gx.hvl,livePx)}) 上方正 Gamma(+${gx.netGex.toFixed(1)}M) 控盘区，支撑 ${fmtScale(gx.pw,livePx)} / 压力 ${fmtScale(gx.cw,livePx)}`);
        }else if(livePx<gx.hvl&&gx.netGex<0){
          score+=(archetype.tag.includes('吊灯')||archetype.tag.includes('确认'))?5:2;
          reasons.push(`期权跌破 HVL(${fmtScale(gx.hvl,livePx)}) 进入负 Gamma(${gx.netGex.toFixed(1)}M) 波动加速区，趋势爆发力强`);
        }
      }
      if(isLong&&gx.cw>entry&&(gx.cw-entry)<riskNow*0.70){
        score-=6;reasons.push(`⚠️ 注意前方 ${fmtScale(gx.cw,entry)} 紧邻 Call Wall 强压墙，到位易受阻回落`);
      }else if(!isLong&&gx.pw>0&&gx.pw<entry&&(entry-gx.pw)<riskNow*0.70){
        score-=6;reasons.push(`⚠️ 注意下方 ${fmtScale(gx.pw,entry)} 紧邻 Put Support 强支撑墙，谨防贴墙反弹`);
      }
      if(!isLong&&gx.maxNegGex>0&&gx.maxNegGex<entry&&(entry-gx.maxNegGex)<riskNow*0.95&&gx.maxNegGex!==gx.pw){
        reasons.push(`⚡ 下方 ${fmtScale(gx.maxNegGex,entry)} 为期权负 Gamma 加速极值(-Γ)，破位易引发做市顺向追卖放大波动`);
      }
    }

    score+=netRR1>=0.95?7:5;
    if(adx>=25)score+=4;
    if(meta.spreadPct<=0.04)score+=3;

    score=Math.round(Math.min(98,score));
    if(score<66)return null;

    const wfRefN=execMode==='limit'&&wfStats.limN>=2?wfStats.limN:wfStats.n;
    const wfRefWr=execMode==='limit'&&wfStats.limN>=2&&fin(wfStats.limWr)?wfStats.limWr:wfStats.wr;
    const wfRefShrunkR=execMode==='limit'&&wfStats.limN>=2&&fin(wfStats.limAvgR)?((wfStats.limN*wfStats.limAvgR)/(wfStats.limN+3)):wfStats.shrunkR;
    const tier=(archetype.tier==='S'&&score>=78&&wfRefN>=2&&wfRefWr>=60)?'S':'A';
    const pTp1=(wfStats.n>=2&&fin(wfStats.tp1Rate))?Math.max(0.45,Math.min(0.85,wfStats.tp1Rate/100)):(wfRefN>=2&&fin(wfRefWr)?Math.max(0.48,Math.min(0.85,wfRefWr/100)):(tier==='S'?0.68:0.60));
    const pTp2=pTp1*0.32;
    const capRR1=Math.min(1.4,netRR1),capRR2=Math.min(2.8,netRR2);
    const rawFormulaExp=pTp2*(TP1_WEIGHT*capRR1+REM_WEIGHT*capRR2)+(pTp1-pTp2)*(TP1_WEIGHT*capRR1+REM_WEIGHT*0.03)-(1-pTp1)*1.0;
    const fillDiscount=execMode==='limit'?Math.max(0.82,Math.min(1.0,wfStats.limFillRate||wfStats.fillRate||0.85)):1.0;
    const formulaExpR=rawFormulaExp*fillDiscount;
    const estExpR=wfRefN>=2?Math.min(Math.max(0.05,wfRefShrunkR),formulaExpR):formulaExpR*0.85;
    if(!(estExpR>=0.05))return null;
    const realExpR=wfRefN>=2?Math.min(wfRefShrunkR,formulaExpR):formulaExpR*0.85;

    const invalidNote=execMode==='limit'
      ?`挂单有效窗口 8 根 K 线；若未成交而价格先触及 ${fmtScale(tp1,entry)} 则自动撤单，严禁追单`
      :`已按闭线确认触发；若破硬止损 ${fmtScale(sl,entry)} 无条件离场，达 TP1 立即平 ${Math.round(TP1_WEIGHT*100)}% 并将余仓止损移至保本价`;

    const indepLeader=!!(archetype.indep||stopPct>maxStopPct||(isLong&&!bench.bull&&meta.excess24>=8.0)||(isLong&&meta.fr!=null&&meta.fr>=0.00060));
    if(isLong&&meta.fr!=null&&meta.fr>=0.00060)reasons.push(`高正费率 +${(meta.fr*100).toFixed(3)}% 逼空特征，已强控 0.5R 半仓护盾`);

    const ltfStepMs=isSwing?3600000:900000;
    const signalAt=fin(lastB.endT)?lastB.endT+1:(fin(lastB.t)?lastB.t+ltfStepMs:nowEval);
    const outQuoteSourceAt=hasFreshQuote?(fin(meta.quoteSourceAt)?meta.quoteSourceAt:effQuoteAt):null;
    const outQuoteReceivedAt=fin(meta.quoteReceivedAt)?meta.quoteReceivedAt:(hasFreshQuote?effQuoteAt:null);
    const tailSig=closedLtf.slice(-5).map(b=>[b.t,b.o,b.h,b.l,b.c,b.v,b.q]);
    const inputHash=sha256HexSync(canonicalJsonStr({
      sym:meta.sym,style:DECIDE.style,side,signalAt,quoteSourceAt:outQuoteSourceAt,
      entry,sl,tp1,tp2,tail:tailSig
    }));
    const policyShaNow=syncFreezeEpoch(false);
    return {
      sym:meta.sym,base:meta.base,name:meta.name,isStock:isSk,
      sectorKey:meta.sectorKey,sectorName:meta.sectorName,underlyingGroup:meta.underlyingGroup,
      tier,side,execMode,tag:archetype.tag,indepLeader,
      score,estExpR,realExpR,anchor21:entry,wf:wfStats,
      close:livePx,signalAt,
      quoteSourceAt:outQuoteSourceAt,
      quoteReceivedAt:outQuoteReceivedAt,
      quoteAt:hasFreshQuote?effQuoteAt:null,
      planCreatedAt:nowEval,
      priceSource:hasFreshQuote?(meta.priceSource||'ticker'):'kline_close',
      policySha256:policyShaNow,
      freezeEpoch:DECIDE.freezeEpoch,
      slPolicyMode:DECIDE.slPolicyMode,
      recommendedLev,allowedLev,
      structuralSl:archetype.sl,finalSl:sl,
      inputHash,
      vwap,avwap:fin(avRef)?avRef:null,vpPoc:pathVp?.poc??null,vpVal:pathVp?.val??null,vpVah:pathVp?.vah??null,vpPathDensity:pathVp?.meanPathDensity??null,
      atr,adx,cvd4Pct,spreadPct:meta.spreadPct,costPct:costFrac*100,
      entry,sl,stopPct,slReason:archetype.slReason,
      tp1,tp1Pct,tp1Src,netRR1,
      tp2,tp2Pct,tp2Src,netRR2,
      chg24:meta.chg24,excess24:meta.excess24,fr:meta.fr,minsToFunding:meta.minsToFunding,basis:meta.basis,vol24:meta.vol24,
      reasons:reasons.slice(0,4),invalidNote
    };
  }

  async function evaluateCandidate(meta){
    const benchObj=meta.isStock?(DECIDE.benchData.stock||{}):(DECIDE.benchData.crypto||{});
    if(benchObj.usable!==true)return {plan:null,dataError:'基准数据不可用'};
    const isSwing=DECIDE.style==='swing';
    const htfIv=isSwing?'4h':'1h';
    const ltfIv=isSwing?'1h':'15m';
    const ltfLim=isSwing?720:1440;
    const htfLim=isSwing?280:420;
    const reqs=[
      decisionGet(`${API}/fapi/v1/klines?symbol=${encodeURIComponent(meta.sym)}&interval=${htfIv}&limit=${htfLim}`,18000),
      decisionGet(`${API}/fapi/v1/klines?symbol=${encodeURIComponent(meta.sym)}&interval=${ltfIv}&limit=${ltfLim}`,18000)
    ];
    if(!isSwing)reqs.push(decisionGet(`${API}/fapi/v1/klines?symbol=${encodeURIComponent(meta.sym)}&interval=4h&limit=180`,18000));
    const [htfRaw,ltfRaw,h4Raw]=await Promise.all(reqs);
    if(!Array.isArray(htfRaw)||htfRaw.length<55||!Array.isArray(ltfRaw)||ltfRaw.length<110)return {plan:null,dataError:'候选K线不足'};

    /* 核心纪律：先剥离最后一根未收盘 K 线，再剥离美股零成交平盘 K 线。
       修复：原先顺序相反，当未收盘 bar 本身 v=0 被 strip 掉时，slice(0,-1) 会误删一根真实闭线，liveBar 也会错位。 */
    const htfP=parseKlines(htfRaw),ltfP=parseKlines(ltfRaw);
    const closedHtf=stripFlatBars(htfP.slice(0,-1),meta.isStock);
    const closedLtf=stripFlatBars(ltfP.slice(0,-1),meta.isStock);
    if(closedLtf.length<104||closedHtf.length<44)return {plan:null,vetoChop:false};
    const closedH4=(!isSwing&&Array.isArray(h4Raw)&&h4Raw.length>45)?stripFlatBars(parseKlines(h4Raw).slice(0,-1),meta.isStock):null;
    const liveBar=ltfP[ltfP.length-1];
    const ltfAll=[...closedLtf,liveBar];

    const feeRound=Math.max(0,DECIDE.feePct)/100;
    const costFrac=feeRound+(meta.spreadPct||0.02)/100;

    /* 跑单币 30 天因果高胜率滚动回测门禁：胜率 <60% 或负期望直接一票否决 */
    const wfStats=walkForwardAuditSymbol(closedLtf,closedHtf,closedH4,meta.isStock,costFrac,benchObj.closedBars,benchObj.closedHtf);
    if(!wfStats.pass)return {plan:null,vetoChop:true};

    const htfSmc=SmcCore.analyze(closedHtf,{sLen:8});
    const ltfSmc=SmcCore.analyze(closedLtf,{sLen:10});
    if(!htfSmc||!ltfSmc)return {plan:null,vetoChop:false};

    if(typeof SmcState!=='undefined'&&SmcState.SMCUI){
      const smcCache=SmcState.SMCUI.cache;
      smcCache.set(meta.sym+'|'+ltfIv,{t:Date.now(),res:SmcCore.analyze(ltfAll,{sLen:10})||ltfSmc});
      /* 与 smc.js 保持一致：缓存上限 120 条，按插入顺序淘汰最旧 */
      while(smcCache.size>120)smcCache.delete(smcCache.keys().next().value);
    }

    const longP=detectDirectionalSetup('long',meta,closedLtf,closedHtf,closedH4,liveBar,htfSmc,ltfSmc,wfStats,costFrac);
    const shortP=detectDirectionalSetup('short',meta,closedLtf,closedHtf,closedH4,liveBar,htfSmc,ltfSmc,wfStats,costFrac);
    if(longP&&shortP){
      if(Math.abs(longP.score-shortP.score)<10)return {plan:null,vetoChop:false};
      return {plan:longP.score>shortP.score?longP:shortP,vetoChop:false};
    }
    return {plan:longP||shortP||null,vetoChop:false};
  }

  /* 跨市场宏观风险因子归桶：将 COIN/MSTR 等加密概念股与加密永续归入同一 CRYPTO_BETA 桶，严防同因子双重暴雷 */
  function macroBucketOf(p){
    if(!p.isStock||p.sectorKey==='crypto_eq')return 'CRYPTO_BETA';
    if(['tech','semi','index','consumer'].includes(p.sectorKey))return 'US_EQUITY_BETA';
    if(p.sectorKey==='asia')return 'ASIA_MACRO';
    return 'MACRO_ALT';
  }

  /* 阶段 3：组合相关性去重 + 宏观因子风险预算分配（同一宏观因子第 2 单自动降为 0.5R 半仓槽位） */
  function diversifyAndSlotPlans(rawPlans){
    /* 主账本选槽质量加权：在同级别候选中优先 2.1 精选与中/高波震荡环境，降低低波磨盘态(low/*)挤占 CRYPTO_BETA 唯一槽位的概率 */
    const slotQuality=p=>{
      const vol=p?.marketState?.ltf?.volatility;
      const lowPen=(DECIDE.style==='swing'&&!p.isStock&&vol==='low')?-8:0;
      const selBon=p?.study21?.selected?6:0;
      return (p.score||0)+lowPen+selBon;
    };
    rawPlans.sort((a,b)=>(b.tier==='S'?1:0)-(a.tier==='S'?1:0)||slotQuality(b)-slotQuality(a)||b.score-a.score||b.estExpR-a.estExpR);
    const out=[],secCount={},usedGroup=new Set(),bucketSideCnt={};
    let deduped=0,longSlots=0,shortSlots=0;
    const maxPerStockSec=DECIDE.scope==='stock'?3:2;
    for(const p of rawPlans){
      if(usedGroup.has(p.underlyingGroup)){deduped++;continue}
      if(p.isStock){
        const c=secCount[p.sectorKey]||0;
        if(c>=maxPerStockSec){deduped++;continue}
        secCount[p.sectorKey]=c+1;
      }
      usedGroup.add(p.underlyingGroup);
      const bKey=macroBucketOf(p)+'|'+p.side;
      const bCnt=(bucketSideCnt[bKey]||0)+1;
      bucketSideCnt[bKey]=bCnt;
      p.macroBucket=macroBucketOf(p);
      if(p.side==='long'){
        longSlots++;
        p.slotRank=(longSlots<=2&&bCnt<=2)?longSlots:0;
      }else{
        shortSlots++;
        p.slotRank=(shortSlots<=2&&bCnt<=2)?shortSlots:0;
      }
      /* 独立超额/宽止损/高费率强势龙头自动强控 0.5R 半仓；同宏观因子第 2 单或同向超额第 3+ 备选单（slotRank===0）均强制 <=0.5R 半仓，杜绝备选单回落满仓！ */
      const baseScale=p.indepLeader?0.5:1.0;
      p.riskScale=(bCnt>=2||p.slotRank===0)?Math.min(baseScale,0.5):baseScale;
      out.push(p);
    }
    return {plans:out,deduped};
  }

  /* ---------- 阶段 4：实盘盯盘账本自动 K 线复盘与单日回撤熔断计算 ---------- */
  async function auditLedgerTrades(manualToast){
    if(DECIDE.auditing)return;
    const activeMain=DECIDE.ledger.filter(t=>t.status==='pending'||t.status==='open');
    const activeCf=DECIDE.counterfactualLedger.filter(t=>t.status==='pending'||t.status==='open');
    const activeS21=DECIDE.study21.filter(t=>t.status==='pending'||t.status==='open');
    const active=[...activeMain,...activeCf,...activeS21];
    DECIDE.auditFailed=0;
    DECIDE.auditErr='';
    if(!active.length||typeof LedgerAudit==='undefined'){
      DECIDE.lastAudit={at:Date.now(),activeCnt:0,complete:0,waiting:0,failed:0,lastClosedBarEnd:null,errors:[]};
      if(manualToast)toast('当前无待核验的影子记录');
      return;
    }
    DECIDE.auditing=true;
    try{
      const result=await LedgerAudit.run(active,{
        now:Date.now(),concurrency:4,maxPages:4,budgetMs:30000,tp1Weight:TP1_WEIGHT,
        /* 按时间跨度取最少根数：limit<100 时权重 1，原固定 1000 权重 5 */
        fetchKlines:(sym,start,end)=>jget(`${API}/fapi/v1/klines?symbol=${encodeURIComponent(sym)}&interval=5m&limit=${Math.max(1,Math.min(1000,Math.floor((end-start)/300000)+2))}&startTime=${start}&endTime=${end}`,12000),
        onTP1:t=>{if(!t.counterfactual&&!t.arm&&typeof rtNotifyAlert==='function')rtNotifyAlert(`${t.sym} 影子记录已达TP1（完整5m闭线，非成交回报）`)}
      });
      const auditErrors=active.filter(t=>t&&t.auditError).map(t=>({id:t.id,sym:t.sym,arm:t.arm||null,err:String(t.auditError)}));
      const auditedBars=active.map(t=>t&&fin(t.auditedThrough)?t.auditedThrough:null).filter(x=>x!==null);
      const lastClosedBarEnd=auditedBars.length?Math.max(...auditedBars):null;
      const failCnt=Math.max(result.failed||0,auditErrors.length);
      DECIDE.auditFailed=failCnt;
      DECIDE.auditErr=failCnt?`账本5m闭线核验失败 ${failCnt}/${active.length} 笔：${auditErrors[0]?.err||'fetch_error'}`:'';
      DECIDE.lastAudit={
        at:Date.now(),
        activeCnt:active.length,
        complete:result.complete||0,
        waiting:result.waiting||0,
        failed:failCnt,
        lastClosedBarEnd,
        errors:auditErrors.slice(0,20)
      };
      if(manualToast)toast(failCnt?`核验未完成 ${failCnt} 笔；已保留连续闭线进度`:`核验完成 ${result.complete} 笔，${result.waiting} 笔等待下一根闭线`);
      for(const t of active){
        if(!t)continue;
        /* Study21 对照队列仅在入组已冻结 unitRiskAtFill/riskUsd 时输出模拟美元；无风险基数的旧研究单严禁回退当前可变 DECIDE.riskUsd */
        if(t.arm){
          const frozenRisk=(fin(t.unitRiskAtFill)&&t.unitRiskAtFill>0)?t.unitRiskAtFill:((fin(t.riskUsd)&&t.riskUsd>0)?t.riskUsd:null);
          if(CLOSED_LEDGER_STATUSES.includes(t.status)&&fin(t.realizedR)){
            t.pnlUsd=frozenRisk!=null?(t.realizedR*frozenRisk):null;
          }else if(t.status==='open'&&fin(t.floatR)){
            t.floatPnlUsd=frozenRisk!=null?(t.floatR*frozenRisk):null;
          }
          continue;
        }
        const uRisk=tradeUnitRiskUsd(t);
        if(CLOSED_LEDGER_STATUSES.includes(t.status)&&fin(t.realizedR)){
          t.pnlUsd=t.realizedR*uRisk;
        }else if(t.status==='open'&&fin(t.floatR)){
          t.floatPnlUsd=t.floatR*uRisk;
        }
      }
    }catch(e){
      DECIDE.auditFailed=active.length;
      DECIDE.auditErr='账本核验失败：'+String(e?.message||e);
      DECIDE.lastAudit={at:Date.now(),activeCnt:active.length,complete:0,waiting:0,failed:active.length,lastClosedBarEnd:null,errors:[{id:'audit',sym:'',err:String(e?.message||e)}]};
      if(manualToast)toast(DECIDE.auditErr);
    }finally{
      DECIDE.auditing=false;saveLedger();if(activeCf.length)saveCounterfactualLedger();if(activeS21.length)saveStudy21();decideRender();
    }
  }

  /* 账户净 R 换算系数：冻结建仓时的实际承担风险占比 (effectiveRiskUsd / baseRiskUsd)，
     确保触发 4x/5x 杠杆硬封顶缩仓后，账户 R、美元盈亏与 -2R 单日熔断线严格同尺度对齐 */
  function ledgerRiskScale(t){
    if(!t)return 1;
    if(fin(t.effectiveAccountScale)&&t.effectiveAccountScale>0)return t.effectiveAccountScale;
    if(fin(t.riskUsd)&&t.riskUsd>0&&fin(t.baseRiskUsd)&&t.baseRiskUsd>0)return t.riskUsd/t.baseRiskUsd;
    if(fin(t.riskUsd)&&t.riskUsd>0){
      const base=Math.max(1,parseFloat(DECIDE.riskUsd)||100);
      return t.riskUsd/base;
    }
    return (t.riskScale!=null&&fin(+t.riskScale)&&+t.riskScale>0)?+t.riskScale:1;
  }

  const CLOSED_LEDGER_STATUSES=['tp2_win','be_win','sl_loss','time_exit'];
  /* 风险敞口槽位占用判定：所有未终结 (open/pending) 的 v1 记录一律占用同币与同宏观桶名额，
     绝不因瞬时网络报错 (HTTP 429 / 超时) 释放风险槽位导致重复建仓；仅用户显式隔离 (quarantined) 后释放 */
  function isLiveActiveTrade(t){
    return !!t&&(t.status==='open'||t.status==='pending')&&t.replayVersion===1;
  }
  function isValidVerifiedClosedTrade(t){
    return !!t
      &&CLOSED_LEDGER_STATUSES.includes(t.status)
      &&t.replayVersion===1
      &&t.auditComplete===true
      &&!t.auditError
      &&fin(t.realizedR)
      &&(t.closedAt==null||(fin(t.closedAt)&&t.closedAt>0));
  }

  function tradeUnitRiskUsd(t){
    if(!t)return 100;
    if(fin(t.unitRiskAtFill)&&t.unitRiskAtFill>0)return t.unitRiskAtFill;
    if(fin(t.riskUsd)&&t.riskUsd>0)return t.riskUsd;
    return Math.max(1,parseFloat(DECIDE.riskUsd)||100)*ledgerRiskScale(t);
  }
  function tradePnlUsd(t){
    if(!t)return 0;
    if(fin(t.realizedR))return t.realizedR*tradeUnitRiskUsd(t);
    if(fin(t.pnlUsd))return t.pnlUsd;
    return 0;
  }
  function tradeCohortInfo(t,curSha,curEpoch){
    const hasExplicitMode=(t&&t.sizingMode==='fixed_margin')||(t&&t.sizingMode==='risk_budget');
    const mode=hasExplicitMode?t.sizingMode:'legacy_risk_budget';
    const isLegacy=!hasExplicitMode||!t.policySha256;
    const lev=fin(+t?.leverage)&&+t.leverage>=1?Math.round(+t.leverage):10;
    const riskBase=mode==='fixed_margin'
      ?(fin(t.marginUsd)&&t.marginUsd>0?Math.round(t.marginUsd):(fin(t.riskBaseUsd)&&t.riskBaseUsd>0?Math.round(t.riskBaseUsd):(fin(t.baseRiskUsd)&&t.baseRiskUsd>0?Math.round(t.baseRiskUsd):500)))
      :(fin(t.riskBaseUsd)&&t.riskBaseUsd>0?Math.round(t.riskBaseUsd):(fin(t.baseRiskUsd)&&t.baseRiskUsd>0?Math.round(t.baseRiskUsd):Math.round(parseFloat(DECIDE.riskUsd)||100)));
    const pSha=typeof t?.policySha256==='string'&&t.policySha256?t.policySha256:null;
    const pTag=pSha?pSha.slice(0,8):'legacy';
    const isCurrentPolicy=isTradeInCurrentPolicyEpoch(t,curSha,curEpoch);
    /* A→B→A 费率回退后，旧纪元记录虽与当前政策指纹相同，但冻结纪元不同或开仓早于重置点，必须拆出独立旧纪元队列避免重新计入当前进度 */
    const preEpochSuffix=(pSha&&curSha&&pSha===curSha&&!isCurrentPolicy)?`|pre_${fin(t?.freezeEpoch)?t.freezeEpoch:'epoch'}`:'';
    const cohortKey=pSha?`${mode}|${riskBase}|${pTag}${preEpochSuffix}`:`${mode}|${riskBase}|${lev}x|${pTag}`;
    const levTxt=pSha?'{LEV}':String(lev);
    const epochTag=preEpochSuffix?' · 旧纪元':'';
    const label=mode==='fixed_margin'
      ?`等额 $${riskBase}×${levTxt}x (${pTag}${epochTag})`
      :(hasExplicitMode?`以损定仓 $${riskBase}R×${levTxt}x (${pTag}${epochTag})`:`旧口径 Legacy ($${riskBase}R)`);
    return {
      cohortKey,label,sizingMode:mode,isLegacy,
      isCurrentPolicy,
      policySha256:pSha,leverage:lev,
      marginUsd:mode==='fixed_margin'?riskBase:null,
      riskBaseUsd:riskBase
    };
  }

  function ledgerSummary(){
    const curSha=syncFreezeEpoch(false);
    const {records:allRecs,archivedCnt}=allLedgerRecords();
    const finished=allRecs.filter(t=>CLOSED_LEDGER_STATUSES.includes(t.status));
    const closed=finished.filter(isValidVerifiedClosedTrade);
    const legacyCnt=finished.length-closed.length;
    const cancelled=allRecs.filter(t=>t.status==='cancelled'&&t.replayVersion===1&&t.auditComplete===true&&!t.auditError);
    const active=DECIDE.ledger.filter(t=>t.status==='open'||t.status==='pending');
    const wins=closed.filter(t=>t.realizedR>0);

    /* 1) 统一美元共同单位统计：美元PF = Σ正美元PnL / |Σ负美元PnL|，绝不混用不同资金分母 */
    let totUsd=0,usdGrossWin=0,usdGrossLoss=0,strategyTotR=0;
    let normTotR=0,normGw=0,normGl=0;
    const cohortMap=new Map();
    const unitBuckets=new Set();
    for(const t of closed){
      const pnl=tradePnlUsd(t);
      const uRisk=tradeUnitRiskUsd(t);
      const stratR=uRisk>0?(pnl/uRisk):t.realizedR;
      const sc=ledgerRiskScale(t);
      const nR=t.realizedR*sc;
      totUsd+=pnl;
      if(pnl>0)usdGrossWin+=pnl;else usdGrossLoss+=Math.abs(pnl);
      strategyTotR+=stratR;
      normTotR+=nR;
      if(nR>0)normGw+=nR;else normGl+=Math.abs(nR);

      const ci=tradeCohortInfo(t,curSha,DECIDE.freezeEpoch);
      unitBuckets.add(`${ci.sizingMode}|${ci.riskBaseUsd}`);
      let cg=cohortMap.get(ci.cohortKey);
      if(!cg){
        cg={
          ...ci,closedCnt:0,verifiedCnt:0,wins:0,totUsd:0,usdGrossWin:0,usdGrossLoss:0,
          strategyTotR:0,accountTotR:0,levSet:new Set()
        };
        cohortMap.set(ci.cohortKey,cg);
      }
      cg.levSet.add(ci.leverage);
      cg.closedCnt++;cg.verifiedCnt++;
      if(t.realizedR>0)cg.wins++;
      cg.totUsd+=pnl;
      if(pnl>0)cg.usdGrossWin+=pnl;else cg.usdGrossLoss+=Math.abs(pnl);
      cg.strategyTotR+=stratR;
      cg.accountTotR+=nR;
    }

    const cohorts=[...cohortMap.values()].map(cg=>({
      cohortKey:cg.cohortKey,
      label:cg.label.replace('{LEV}',[...cg.levSet].sort((x,y)=>x-y).join('/')),
      sizingMode:cg.sizingMode,
      isLegacy:cg.isLegacy,isCurrentPolicy:cg.isCurrentPolicy,policySha256:cg.policySha256,
      leverage:cg.levSet.size===1?cg.leverage:null,
      leverages:[...cg.levSet].sort((x,y)=>x-y),
      marginUsd:cg.marginUsd,riskBaseUsd:cg.riskBaseUsd,
      closedCnt:cg.closedCnt,verifiedCnt:cg.verifiedCnt,
      wr:cg.closedCnt?(cg.wins/cg.closedCnt*100):null,
      totUsd:cg.totUsd,
      usdPf:cg.usdGrossLoss>0?(cg.usdGrossWin/cg.usdGrossLoss):null,
      strategyTotR:cg.strategyTotR,
      strategyMeanR:cg.closedCnt?(cg.strategyTotR/cg.closedCnt):null,
      marginReturnPct:(cg.sizingMode==='fixed_margin'&&cg.marginUsd>0)?(cg.totUsd/cg.marginUsd*100):null,
      accountTotR:cg.accountTotR
    })).sort((a,b)=>(b.isCurrentPolicy?1:0)-(a.isCurrentPolicy?1:0)||(a.isLegacy?1:0)-(b.isLegacy?1:0)||b.verifiedCnt-a.verifiedCnt);

    const usdPf=usdGrossLoss>0?(usdGrossWin/usdGrossLoss):null;
    const mixedUnitNormalizedPf=normGl>0?(normGw/normGl):null;
    const mixedUnits=unitBuckets.size>1;
    const mixedCohorts=cohorts.length>1;
    /* 统一 PF 恒使用共同美元单位（同基准单 cohort 下与归一化 PF 数学恒等）；混合资金单位下绝不再把 0.11 之类跨分母比冒充统一 PF */
    const pf=usdPf;
    const totR=mixedUnits?null:normTotR;
    const strategyMeanR=closed.length?(strategyTotR/closed.length):null;
    const singleFixedCohort=(!mixedUnits&&cohorts.length===1&&cohorts[0].sizingMode==='fixed_margin')?cohorts[0]:null;
    const marginReturnPct=singleFixedCohort?singleFixedCohort.marginReturnPct:null;
    const verifiedCnt=closed.length;
    const currentCohort=cohorts.find(c=>c.isCurrentPolicy)||null;
    /* 稳健起见按全部当前政策队列求和，与纠错复盘包按 policySha256 聚合的口径保持一致 */
    const currentCohortVerifiedCnt=cohorts.filter(c=>c.isCurrentPolicy).reduce((a,c)=>a+c.verifiedCnt,0);
    const legacyCohortVerifiedCnt=cohorts.filter(c=>c.isLegacy).reduce((a,c)=>a+c.verifiedCnt,0);

    /* 挂单成交率严格仅统计限价单 (execMode==='limit')：严禁混入市价单稀释撤单分母 */
    const marketClosedCnt=closed.filter(t=>t.execMode!=='limit').length;
    const limitClosedFilledCnt=closed.filter(t=>t.execMode==='limit').length;
    const limitOpenFilledCnt=active.filter(t=>t.execMode==='limit'&&t.status==='open'&&fin(t.filledAt)).length;
    const limitFilledCnt=limitClosedFilledCnt+limitOpenFilledCnt;
    const limitCancelledCnt=cancelled.filter(t=>t.execMode==='limit').length;
    const limitPendingCnt=active.filter(t=>t.execMode==='limit'&&t.status==='pending').length;
    const limitResolvedCnt=limitFilledCnt+limitCancelledCnt;
    const limitFillRate=limitResolvedCnt>0?(limitFilledCnt/limitResolvedCnt*100):null;
    const fillRate=limitFillRate;
    const today0=new Date();today0.setHours(0,0,0,0);
    const todayClosed=closed.filter(t=>(t.closedAt||t.openedAt)>=today0.getTime());
    const todayUsd=todayClosed.reduce((a,t)=>a+tradePnlUsd(t),0);
    const todayCurBase=DECIDE.sizingMode==='fixed_margin'
      ?Math.max(10,parseFloat(DECIDE.accountUsd)||500)
      :Math.max(1,parseFloat(DECIDE.riskUsd)||100);
    const todayR=mixedUnits?(todayUsd/todayCurBase):todayClosed.reduce((a,t)=>a+t.realizedR*ledgerRiskScale(t),0);
    return {
      closedCnt:closed.length,verifiedCnt,currentCohortVerifiedCnt,legacyCohortVerifiedCnt,legacyCnt,archivedCnt,activeCnt:active.length,
      fillRate,limitFillRate,limitFilledCnt,limitCancelledCnt,limitResolvedCnt,limitPendingCnt,marketClosedCnt,
      wr:closed.length?(wins.length/closed.length*100):null,
      totR,mixedAccountR:normTotR,totUsd,usdGrossWin,usdGrossLoss,
      pf,usdPf,mixedUnitNormalizedPf,
      strategyTotR,strategyMeanR,marginReturnPct,
      mixedUnits,mixedCohorts,cohorts,currentCohort,
      currentPolicySha256:curSha,freezeEpoch:DECIDE.freezeEpoch,
      todayR,todayUsd,
      circuitTripped:todayR<=-DECIDE.dailyStopR
    };
  }

  /* 只读被动衍生品快照采集（零网络请求、零开单门控、零政策指纹影响、严格 obs <= refTs 防未来泄漏） */
  function captureBrowserPassiveFeatures(sym,side,entry,refTs){
    const s=String(sym||'').toUpperCase();
    if(!s)return null;
    const ts=fin(refTs)&&refTs>0?refTs:Date.now();
    const refPx=(fin(entry)&&entry>0)?entry:null;
    const pctDist=(lv,base)=>(fin(lv)&&lv>0&&fin(base)&&base>0)?+(((lv/base)-1)*100).toFixed(3):null;
    let gexObj=null;
    if(typeof GexState!=='undefined'&&typeof GexState.freshOf==='function'){
      const gx=GexState.freshOf(s,6*3600000,ts);
      const obs=Number(gx?.updatedAt);
      if(gx&&!gx.aliasOf&&fin(obs)&&obs>0&&obs<=ts&&(ts-obs)<=6*3600000){
        const spot=fin(+gx.spot)&&+gx.spot>0?+gx.spot:null;
        const pxBase=refPx||spot,spotRef=spot||refPx;
        const hvl=fin(+gx.hvl)&&+gx.hvl>0?+gx.hvl:null;
        const cw=fin(+gx.cw)&&+gx.cw>0?+gx.cw:null;
        const pw=fin(+gx.pw)&&+gx.pw>0?+gx.pw:null;
        const maxPain=fin(+gx.maxPain)&&+gx.maxPain>0?+gx.maxPain:null;
        gexObj={
          observedAt:obs,ageMin:+((ts-obs)/60000).toFixed(1),
          src:String(gx.src||''),mainExp:gx.mainExp||null,spot,
          netGex:fin(+gx.netGex)?+gx.netGex:null,cw,pw,hvl,maxPain,
          buy25:fin(+gx.buy25)&&+gx.buy25>0?+gx.buy25:null,
          sell25:fin(+gx.sell25)&&+gx.sell25>0?+gx.sell25:null,
          rr25:fin(+gx.rr25)?+gx.rr25:null,pcr:fin(+gx.pcr)?+gx.pcr:null,
          atmIv:fin(+gx.atmIv)?+gx.atmIv:null,
          nearExp:gx.nearExp||null,nearIv:fin(+gx.nearIv)?+gx.nearIv:null,
          farExp:gx.farExp||null,farIv:fin(+gx.farIv)?+gx.farIv:null,
          termSlopePct:fin(+gx.termSlopePct)?+gx.termSlopePct:null,
          spotVsHvl:(spotRef&&hvl)?(spotRef>=hvl?'above':'below'):null,
          distCwPct:pctDist(cw,pxBase),distPwPct:pctDist(pw,pxBase),distMaxPainPct:pctDist(maxPain,pxBase)
        };
      }
    }
    let whaleObj=null;
    if(typeof whaleGetCoinSummary==='function'&&typeof WHALE!=='undefined'&&WHALE&&WHALE.data){
      const wObs=Number(WHALE.data.generatedAt);
      if(fin(wObs)&&wObs>0&&wObs<=ts&&(ts-wObs)<=2*3600000){
        const ws=whaleGetCoinSummary(s);
        if(ws){
          const mark=fin(+ws.mark)&&+ws.mark>0?+ws.mark:null;
          const pxBase=refPx||mark;
          const vL=fin(+ws.wl?.vL)?+ws.wl.vL:0,vS=fin(+ws.wl?.vS)?+ws.wl.vS:0;
          const pickRb=(rbWin,withTop)=>{
            if(!rbWin||typeof rbWin!=='object')return null;
            const out={
              netDelta:fin(+rbWin.netDelta)?Math.round(+rbWin.netDelta):null,
              lAdd:fin(+rbWin.lAdd)?Math.round(+rbWin.lAdd):0,
              lSub:fin(+rbWin.lSub)?Math.round(+rbWin.lSub):0,
              sAdd:fin(+rbWin.sAdd)?Math.round(+rbWin.sAdd):0,
              sSub:fin(+rbWin.sSub)?Math.round(+rbWin.sSub):0,
              whalesChanged:fin(+rbWin.whalesChanged)?Math.round(+rbWin.whalesChanged):0,
              spanMin:fin(+rbWin.spanMin)?+(+rbWin.spanMin).toFixed(1):null
            };
            if(withTop){
              const tlPx=rbWin.topLongAdd?.px,tlUsd=rbWin.topLongAdd?.usd??rbWin.topLongAdd?.v;
              const tsPx=rbWin.topShortAdd?.px,tsUsd=rbWin.topShortAdd?.usd??rbWin.topShortAdd?.v;
              out.topLongAddPx=(tlPx!=null&&fin(+tlPx))?+tlPx:null;
              out.topLongAddUsd=(tlUsd!=null&&fin(+tlUsd))?Math.round(+tlUsd):null;
              out.topShortAddPx=(tsPx!=null&&fin(+tsPx))?+tsPx:null;
              out.topShortAddUsd=(tsUsd!=null&&fin(+tsUsd))?Math.round(+tsUsd):null;
            }
            return out;
          };
          whaleObj={
            observedAt:wObs,ageMin:+((ts-wObs)/60000).toFixed(1),
            coin:String(ws.coin||ws.base||''),mark,
            longPct:fin(ws.longPct)?+ws.longPct.toFixed(2):null,
            vL:Math.round(vL),vS:Math.round(vS),cov:null,
            avgLongPx:fin(ws.avgLongPx)?ws.avgLongPx:null,
            avgShortPx:fin(ws.avgShortPx)?ws.avgShortPx:null,
            distAvgLongPct:pctDist(ws.avgLongPx,pxBase),
            distAvgShortPct:pctDist(ws.avgShortPx,pxBase),
            nearLongPx:fin(ws.nearLongPx)?ws.nearLongPx:null,
            nearShortPx:fin(ws.nearShortPx)?ws.nearShortPx:null,
            rb1h:pickRb(ws.rebalance?.['1h'],true),
            rb4h:pickRb(ws.rebalance?.['4h'],true),
            rb24h:pickRb(ws.rebalance?.['24h'],false)
          };
        }
      }
    }
    if(!gexObj&&!whaleObj)return null;
    const dir=side==='long'?1:(side==='short'?-1:0);
    const alignOf=nd=>(!fin(nd)||!dir)?null:(Math.abs(nd)<50000?'neutral':((nd*dir)>0?'aligned':'counter'));
    const whaleCrowding=(whaleObj&&fin(whaleObj.longPct)&&dir)
      ?(dir>0?(whaleObj.longPct>=60?'aligned_crowded':(whaleObj.longPct<=40?'contrarian':'balanced'))
        :(whaleObj.longPct<=40?'aligned_crowded':(whaleObj.longPct>=60?'contrarian':'balanced')))
      :null;
    return {
      version:'passive-deriv-v1',mode:'read_only_no_gating',capturedAt:ts,
      gex:gexObj,whale:whaleObj,
      flags:{
        gexTermRegime:(gexObj&&fin(gexObj.termSlopePct))?(gexObj.termSlopePct<=-5?'inverted':(gexObj.termSlopePct>=5?'contango':'flat')):null,
        gexSpotVsHvl:gexObj?.spotVsHvl||null,
        gexNetRegime:(gexObj&&fin(gexObj.netGex))?(gexObj.netGex>0?'pos_gamma':(gexObj.netGex<0?'neg_gamma':'flat')):null,
        whaleBias4h:alignOf(whaleObj?.rb4h?.netDelta),
        whaleBias1h:alignOf(whaleObj?.rb1h?.netDelta),
        whaleCrowding
      }
    };
  }

  /* P1-N1 统一最终入账门：所有自动扫描、自动模式补录、手动加入与作战室返回路径必须经此唯一门禁。
     临写账前依次校验：1) 几何与方向合法性；2) 市价源时钟与计划时钟；3) 政策指纹/模型同快照一致性；
     4) 按当前 sizingMode/margin/leverage/cost/maxLoss 重算仓位与含费风险，fixed_margin 严格阻断 >maxLoss；
     5) 记录独立研究 eligible 事件（与风险槽隔离）；6) 去重与并发槽位校验；7) 冻结全部资金、计划、模型与源时间并落盘。 */
  function admitPlanToLedger(plan,opts){
    const isAutoShadow=!!(opts&&opts.isAutoShadow);
    const fail=(reason,extra)=>{
      const res={ok:false,reason,isAutoShadow,...(extra||{})};
      DECIDE.lastAdmission=res;
      return res;
    };
    if(!plan||plan._quoteInvalid)return fail('invalid_or_quote_invalid_plan');
    const side=plan.side;
    const execMode=plan.execMode;
    if(side!=='long'&&side!=='short')return fail('invalid_side');
    if(execMode!=='market'&&execMode!=='limit')return fail('invalid_exec_mode');
    if(!(fin(plan.entry)&&plan.entry>0&&fin(plan.sl)&&plan.sl>0&&fin(plan.tp1)&&plan.tp1>0)){
      return fail('invalid_levels');
    }
    const isLong=side==='long';
    const validGeom=isLong
      ?(plan.sl<plan.entry&&plan.tp1>plan.entry&&(!fin(plan.tp2)||plan.tp2>=plan.tp1))
      :(plan.sl>plan.entry&&plan.tp1<plan.entry&&(!fin(plan.tp2)||plan.tp2<=plan.tp1));
    if(!validGeom)return fail('invalid_direction_geometry');

    const now=Date.now();
    /* 1) 市价单与限价单时钟硬门禁：市价单必须携带有效新鲜交易所/报价时钟，严禁无时钟或 kline_close 绕过；限价单附带的盘口时钟过期同样拒入 */
    const isBadClock=ts=>fin(ts)&&(ts>now+5000||now-ts>MAX_PLAN_TRACK_AGE_MS);
    if(execMode==='market'){
      const hasPrimaryClock=(fin(plan.quoteSourceAt)&&plan.quoteSourceAt>0)||(fin(plan.quoteAt)&&plan.quoteAt>0);
      const badSource=
        plan.priceSource==='kline_close'||
        !hasPrimaryClock||
        ('quoteSourceAt' in plan&&!(fin(plan.quoteSourceAt)&&plan.quoteSourceAt>0))||
        ('quoteReceivedAt' in plan&&!(fin(plan.quoteReceivedAt)&&plan.quoteReceivedAt>0))||
        ('quoteAt' in plan&&!(fin(plan.quoteAt)&&plan.quoteAt>0));
      const anyStale=isBadClock(plan.quoteSourceAt)||isBadClock(plan.quoteReceivedAt)||isBadClock(plan.quoteAt)||isBadClock(plan.planCreatedAt);
      if(badSource||anyStale){
        if(!isAutoShadow){
          toast('该信号实时报价已过期或缺少交易所源时间，正在重新扫描最新盘口后再确认入账');
          decideScan(true);
        }
        return fail('stale_or_missing_quote_clock');
      }
    }else{
      const anyLimStale=isBadClock(plan.quoteAt)||isBadClock(plan.quoteReceivedAt)||isBadClock(plan.planCreatedAt);
      if(anyLimStale){
        if(!isAutoShadow){
          toast('该限价计划的盘口评估已过期，正在重新扫描最新盘口后再确认入账');
          decideScan(true);
        }
        return fail('stale_or_missing_quote_clock');
      }
    }

    /* 2) 政策指纹与模型同快照校验：参数变了就失效旧计划，严禁跨页调杠杆后沿用旧计划偷渡入账 */
    const activePolicySha=syncFreezeEpoch(false);
    if(plan._policyStale===true||(typeof plan.policySha256==='string'&&plan.policySha256&&plan.policySha256!==activePolicySha)){
      if(!isAutoShadow){
        toast('当前杠杆或风控政策已变更，旧候选计划已失效，正在按最新参数重新扫描…');
        decideScan(true);
      }
      return fail('policy_changed_stale_plan',{planPolicySha:plan.policySha256||null,activePolicySha});
    }
    if(plan.metaLabel&&plan.metaLabel.usable&&fin(plan.metaLabel.evaluatedEntry)){
      const entryDrift=Math.abs(plan.metaLabel.evaluatedEntry-plan.entry);
      const tp1Drift=fin(plan.metaLabel.evaluatedTp1)?Math.abs(plan.metaLabel.evaluatedTp1-plan.tp1):0;
      if(entryDrift>Math.max(1e-9,plan.entry*1e-6)||tp1Drift>Math.max(1e-9,plan.tp1*1e-6)){
        return fail('stale_meta_snapshot',{evaluatedEntry:plan.metaLabel.evaluatedEntry,entry:plan.entry});
      }
    }

    /* 3) 按当前时刻 sizingMode / margin / leverage / cost / maxLoss 重新核算仓位与含费计划风险 */
    const stopPctNow=Math.abs(plan.entry-plan.sl)/plan.entry;
    const sz=calcSizing({...plan,stopPct:stopPctNow});
    if(!sz||!fin(sz.effectiveRiskUsd)||!(sz.notional>0)){
      return fail('invalid_sizing');
    }
    if(sz.sizingMode==='fixed_margin'){
      const fmNow=fixedMarginRiskBudget();
      if(fmNow&&sz.effectiveRiskUsd>fmNow.maxLossUsd+0.01){
        if(!isAutoShadow){
          toast(`拒绝入账：当前 ${sz.leverage}x 含费计划止损风险 $${Math.round(sz.effectiveRiskUsd)} 超出设定上限 $${Math.round(fmNow.maxLossUsd)}（请调低杠杆或重扫）`);
        }
        const rejRes=fail('exceeds_fixed_max_loss',{sizing:sz,plannedRiskUsd:sz.effectiveRiskUsd,maxLossUsd:fmNow.maxLossUsd,leverage:sz.leverage});
        recordResearchEligibleEvent(plan,rejRes);
        return rejRes;
      }
    }

    /* 4) 去重与同宏观因子并发检查（即使被去重/限额挡下，仍先落盘研究 eligible 记录） */
    const bucket=plan.macroBucket||macroBucketOf(plan);
    const bKey=bucket+'|'+side;
    const closedCooldownMs=DECIDE.style==='intraday'?2*3600*1000:6*3600*1000;
    const cancelCooldownMs=30*60*1000;
    const recentDup=DECIDE.ledger.find(t=>t.sym===plan.sym&&(
      (t.status==='open'||t.status==='pending')
      ||(isAutoShadow&&t.status!=='quarantined'&&(now-t.openedAt)<(t.status==='cancelled'?cancelCooldownMs:closedCooldownMs))
    ));
    if(recentDup){
      if(!isAutoShadow)toast(`${plan.base} 已在实盘盯盘账本中`);
      const dupRes=fail('duplicate_active_or_cooldown',{sizing:sz});
      recordResearchEligibleEvent(plan,dupRes);
      return dupRes;
    }
    const effAutoMode=DECIDE.autoTrackMode||'bucket_cap';
    if(isAutoShadow&&effAutoMode==='bucket_cap'){
      const activeBucketDup=DECIDE.ledger.find(t=>isLiveActiveTrade(t)&&((t.macroBucket||macroBucketOf(t))+'|'+t.side)===bKey);
      if(activeBucketDup){
        const bRes=fail('bucket_cap_reached',{sizing:sz,macroBucket:bucket});
        recordResearchEligibleEvent(plan,bRes);
        return bRes;
      }
    }

    /* 5) 通过准入门：冻结全部资金、计划、模型与源时间并写入账本 */
    const tp1PctLabel=Math.round(TP1_WEIGHT*100);
    const maxHoldMs=DECIDE.style==='swing'?48*3600000:44*900000;
    const frozenState=(plan.marketState&&plan.marketState.version==='market-state-v1'&&(!fin(plan.marketState.observedAt)||plan.marketState.observedAt<=now))
      ?JSON.parse(JSON.stringify(plan.marketState)):undefined;
    const riskBaseFrozen=sz.sizingMode==='fixed_margin'?sz.marginUsd:sz.baseRiskUsd;
    const rec={
      id:'tr_'+now+'_'+plan.sym,
      sym:plan.sym,base:plan.base,name:plan.name,isStock:!!plan.isStock,
      macroBucket:bucket,style:DECIDE.style,replayVersion:1,maxHoldMs,auditComplete:false,tag:plan.tag,strategyVersion:plan.strategyVersion||'legacy-v8',
      side,execMode,tier:plan.tier,auto:!!isAutoShadow,
      entry:plan.entry,sl:plan.sl,structuralSl:fin(plan.structuralSl)?plan.structuralSl:plan.sl,finalSl:plan.sl,
      tp1:plan.tp1,tp2:plan.tp2,
      costPct:plan.costPct,
      sizingMode:sz.sizingMode||DECIDE.sizingMode,
      slPolicyMode:plan.slPolicyMode||DECIDE.slPolicyMode,
      marginUsd:sz.margin10x,leverage:sz.leverage||clampLev(DECIDE.orderLev),
      maxLossUsd:DECIDE.maxLossUsd,
      baseRiskUsd:sz.baseRiskUsd,riskBaseUsd:riskBaseFrozen,riskScale:sz.scale||1,
      effectiveAccountScale:sz.effectiveAccountScale,
      riskUsd:sz.effectiveRiskUsd,unitRiskAtFill:sz.effectiveRiskUsd,
      pnlUsd:null,
      accountUsdAtOpen:sz.acct,capped:!!sz.capped,notional:sz.notional,
      policySha256:plan.policySha256||activePolicySha,
      freezeEpoch:plan.freezeEpoch||DECIDE.freezeEpoch||now,
      autoTrackMode:effAutoMode,
      inputHash:plan.inputHash||null,
      evaluatedEntry:plan.metaLabel?.evaluatedEntry??plan.entry,
      evaluatedSl:plan.metaLabel?.evaluatedSl??plan.sl,
      evaluatedTp1:plan.metaLabel?.evaluatedTp1??plan.tp1,
      evaluatedTp2:plan.metaLabel?.evaluatedTp2??plan.tp2,
      featureAsOf:plan.metaLabel?.featureAsOf??null,
      flow5mAsOf:plan.metaLabel?.flow5mAsOf??null,
      modelSha256:plan.metaLabel?.modelSha256??null,
      featureSchemaSha:plan.metaLabel?.featureSchemaSha??null,
      fillSource:'shadow_5m_ohlc',
      signalAt:fin(plan.signalAt)?plan.signalAt:null,
      quoteSourceAt:fin(plan.quoteSourceAt)?plan.quoteSourceAt:null,
      quoteReceivedAt:fin(plan.quoteReceivedAt)?plan.quoteReceivedAt:null,
      quoteAt:fin(plan.quoteAt)?plan.quoteAt:null,
      planCreatedAt:fin(plan.planCreatedAt)?plan.planCreatedAt:null,
      priceSource:plan.priceSource||'plan_ref',
      openedAt:now,filledAt:execMode==='market'?now:null,
      status:execMode==='market'?'open':'pending',
      hitTp1:false,lastPx:plan.close,floatR:0,realizedR:null,
      note:(isAutoShadow?'[自动前向验真] ':'')+(execMode==='market'?`市价建仓盯盘中（达TP1平${tp1PctLabel}%推保本）`:'限价挂单等待回踩确认成交')
    };
    if(frozenState)rec.marketState=frozenState;
    const passiveSnap=captureBrowserPassiveFeatures(plan.sym,side,plan.entry,now);
    if(passiveSnap)rec.passiveFeatures=passiveSnap;
    DECIDE.ledger.unshift(rec);
    saveLedger();
    const okRes={ok:true,reason:'admitted',isAutoShadow,record:rec,sizing:sz,policySha256:rec.policySha256};
    DECIDE.lastAdmission=okRes;
    recordResearchEligibleEvent(plan,okRes);
    if(!isAutoShadow){
      if(!rec.marketState&&typeof MarketStateUi!=='undefined'){
        try{MarketStateUi.annotate([plan],[rec],{api:API,style:DECIDE.style,observedAt:now,getCached:url=>scanRequests.get(url)||jget(url,12000)})
          .then(changed=>{if(changed)saveLedger()}).catch(()=>{});
        }catch(e){}
      }
      decideRender();
      toast(`已加入实盘盯盘：${plan.base}（系统将按真实K线自动追踪止盈止损）`);
    }
    return okRes;
  }

  function trackPlanInLedger(plan,isAutoShadow){
    return admitPlanToLedger(plan,{isAutoShadow:!!isAutoShadow}).ok;
  }

  /* 预登记反事实采集：被 1h high/trend 状态门控拦截的波段加密候选绝不进入候选列表或主账本，
     但并行写入独立反事实纸面队列 oif_state_counterfactual_v1 并按相同 5m 闭线模型核验，避免只看放行样本循环自证 */
  function recordBlockedCounterfactuals(blockedPlans){
    if(!Array.isArray(blockedPlans)||!blockedPlans.length)return 0;
    const now=Date.now();
    let added=0;
    for(const plan of blockedPlans){
      if(!plan||plan._quoteInvalid||!(plan.entry>0&&plan.sl>0))continue;
      if(plan.execMode==='market'){
        const hasClockFields=('planCreatedAt' in plan)||('quoteSourceAt' in plan)||('quoteReceivedAt' in plan)||plan.priceSource==='kline_close';
        const badSource=hasClockFields&&(
          plan.priceSource==='kline_close'||
          !(fin(plan.quoteAt)&&plan.quoteAt>0)||
          ('quoteSourceAt' in plan&&!(fin(plan.quoteSourceAt)&&plan.quoteSourceAt>0))||
          ('quoteReceivedAt' in plan&&!(fin(plan.quoteReceivedAt)&&plan.quoteReceivedAt>0))
        );
        const isBadClock=ts=>fin(ts)&&(ts>now+5000||now-ts>MAX_PLAN_TRACK_AGE_MS);
        const anyStale=isBadClock(plan.quoteSourceAt)||isBadClock(plan.quoteReceivedAt)||isBadClock(plan.quoteAt)||isBadClock(plan.planCreatedAt);
        if(badSource||anyStale)continue;
      }
      const bucket=plan.macroBucket||macroBucketOf(plan);
      const bKey=bucket+'|'+plan.side;
      const dupSym=DECIDE.counterfactualLedger.find(t=>t.sym===plan.sym&&(isLiveActiveTrade(t)||(t.status!=='quarantined'&&now-t.openedAt<12*3600*1000)));
      if(dupSym)continue;
      const dupBucket=DECIDE.counterfactualLedger.find(t=>isLiveActiveTrade(t)&&((t.macroBucket||macroBucketOf(t))+'|'+t.side)===bKey);
      if(dupBucket)continue;
      const sz=calcSizing(plan);
      const maxHoldMs=DECIDE.style==='swing'?48*3600000:44*900000;
      const frozenState=(plan.marketState&&plan.marketState.version==='market-state-v1'&&(!fin(plan.marketState.observedAt)||plan.marketState.observedAt<=now))
        ?JSON.parse(JSON.stringify(plan.marketState)):undefined;
      const rec={
        id:'cf_'+now+'_'+plan.sym,
        counterfactual:true,
        gateDecision:'block_high_trend',
        sym:plan.sym,base:plan.base,name:plan.name,isStock:!!plan.isStock,
        macroBucket:bucket,style:DECIDE.style,replayVersion:1,maxHoldMs,auditComplete:false,tag:plan.tag,strategyVersion:plan.strategyVersion||'legacy-v8',
        side:plan.side,execMode:plan.execMode,tier:plan.tier,auto:true,
        entry:plan.entry,sl:plan.sl,tp1:plan.tp1,tp2:plan.tp2,
        costPct:plan.costPct,baseRiskUsd:sz.baseRiskUsd,riskScale:sz.scale||1,
        effectiveAccountScale:sz.effectiveAccountScale,riskUsd:sz.effectiveRiskUsd,
        accountUsdAtOpen:sz.acct,capped:!!sz.capped,notional:sz.notional,
        policySha256:plan.policySha256||syncFreezeEpoch(false),
        freezeEpoch:plan.freezeEpoch||DECIDE.freezeEpoch||now,
        autoTrackMode:DECIDE.autoTrackMode||'bucket_cap',
        signalAt:fin(plan.signalAt)?plan.signalAt:null,
        quoteSourceAt:fin(plan.quoteSourceAt)?plan.quoteSourceAt:null,
        quoteReceivedAt:fin(plan.quoteReceivedAt)?plan.quoteReceivedAt:null,
        quoteAt:fin(plan.quoteAt)?plan.quoteAt:null,
        planCreatedAt:fin(plan.planCreatedAt)?plan.planCreatedAt:null,
        priceSource:plan.priceSource||'plan_ref',
        openedAt:now,filledAt:plan.execMode==='market'?now:null,
        status:plan.execMode==='market'?'open':'pending',
        hitTp1:false,lastPx:plan.close,floatR:0,realizedR:null,
        note:'[门控反事实纸面观察 · 未建仓] 1h high/trend 拦截信号纸面追踪中'
      };
      if(frozenState)rec.marketState=frozenState;
      const passiveCf=captureBrowserPassiveFeatures(plan.sym,plan.side,plan.entry,now);
      if(passiveCf)rec.passiveFeatures=passiveCf;
      DECIDE.counterfactualLedger.unshift(rec);
      added++;
    }
    if(added>0)saveCounterfactualLedger();
    return added;
  }

  /* 路线二：对通过一阶段闭线+回测+AVWAP筹码门禁的入围候选币，拉取近端已收盘 5m(72根) + 1m(90根) 细粒度已成交订单流，
     执行：1) 5m 结构级假承接陷阱一票否决；2) 1m 临盘逆流自动将市价追单降级为微观回踩限价单；3) 极值区被动限价吸收+Delta拐点共振升档。 */
  async function refinePlansWithMicroOrderFlow(plans){
    const ofCore=typeof OrderFlowCore!=='undefined'?OrderFlowCore:(root&&root.OrderFlowCore?root.OrderFlowCore:null);
    if(!ofCore||!Array.isArray(plans)||!plans.length)return {plans:plans||[],vetoed:0,delayed:0};
    const slots=new Array(plans.length).fill(null);
    let vetoed=0,delayed=0;
    const indices=plans.map((_,i)=>i);
    await pool(indices,4,async idx=>{
      const p=plans[idx];
      if(!p){return}
      try{
        const symEnc=encodeURIComponent(p.sym);
        const [raw5,raw1,rawOi]=await Promise.all([
          decisionGet(`${API}/fapi/v1/klines?symbol=${symEnc}&interval=5m&limit=72`,12000).catch(()=>null),
          decisionGet(`${API}/fapi/v1/klines?symbol=${symEnc}&interval=1m&limit=90`,12000).catch(()=>null),
          (typeof Study21!=='undefined'&&!p.isStock)?decisionGet(`${API}/futures/data/openInterestHist?symbol=${symEnc}&period=5m&limit=4`,8000).catch(()=>null):Promise.resolve(null)
        ]);
        const nowMs=Date.now();
        const exp5End=Math.floor(nowMs/ofCore.FIVE_M_MS)*ofCore.FIVE_M_MS-1;
        const exp1End=Math.floor(nowMs/ofCore.ONE_M_MS)*ofCore.ONE_M_MS-1;
        const c5=ofCore.parseClosedMicroKlines(raw5,ofCore.FIVE_M_MS,nowMs);
        const c1=ofCore.parseClosedMicroKlines(raw1,ofCore.ONE_M_MS,nowMs);
        const f5=ofCore.analyzeWindow(c5,p.side,{intervalMs:ofCore.FIVE_M_MS,baseCount:24,focusCount:12,asOf:nowMs,expectedClosedEnd:exp5End});
        const f1=ofCore.analyzeWindow(c1,p.side,{intervalMs:ofCore.ONE_M_MS,baseCount:45,focusCount:15,asOf:nowMs,expectedClosedEnd:exp1End});
        const mkUnverified=(qReason)=>({
          ...p,
          microFlow:{
            usable:false,verified:false,grade:'unverified',badge:'⚠️ 微观未验证',
            qualityReason:qReason||'unverified',
            highConviction:false,delayedFromMarket:false,
            tail3DeltaPct:null,f1TailDeltaPct:null,clipRatio:null,microVwap:null,
            passiveAbsorption:false,deltaInflection:false
          }
        });
        if(p.isStock&&f5.usable&&f5.baseQuoteAvg<500){
          slots[idx]=mkUnverified('stock_offhours_low_vol');return;
        }
        const comb=ofCore.combineMultiScale(f5,f1,p.side,{asOf:nowMs,context:'plan',execMode:p.execMode});
        if(!comb.usable){
          slots[idx]=mkUnverified(comb.qualityReason||f5.reason||f1.reason||'unavailable');return;
        }
        if(comb.hardVeto){
          vetoed++;return;
        }
        let np={...p,reasons:Array.isArray(p.reasons)?p.reasons.slice():[]};
        let effReason=comb.reason;
        if(comb.delayMarketToLimit&&np.execMode==='market'){
          const isLong=np.side==='long';
          const atrVal=fin(np.atr)&&np.atr>0?np.atr:Math.abs(np.entry-np.sl)*0.5;
          let limEntry;
          if(isLong){
            const vwCand=(f5.usable&&fin(f5.microVwap)&&f5.microVwap<np.entry-atrVal*0.08)?Math.min(f5.microVwap,np.entry-atrVal*0.15):(np.entry-atrVal*0.22);
            limEntry=Math.max(np.sl+atrVal*0.50,vwCand);
          }else{
            const vwCand=(f5.usable&&fin(f5.microVwap)&&f5.microVwap>np.entry+atrVal*0.08)?Math.max(f5.microVwap,np.entry+atrVal*0.15):(np.entry+atrVal*0.22);
            limEntry=Math.min(np.sl-atrVal*0.50,vwCand);
          }
          const validOrder=isLong?(np.sl<limEntry&&limEntry<np.tp1):(np.tp1<limEntry&&limEntry<np.sl);
          const stopPct=limEntry>0?Math.abs(limEntry-np.sl)/limEntry:0;
          const tp1Pct=limEntry>0?Math.abs(np.tp1-limEntry)/limEntry:0;
          const tp2Pct=limEntry>0?Math.abs(np.tp2-limEntry)/limEntry:0;
          const costFrac=(fin(np.costPct)?np.costPct:0.08)/100;
          const unitLoss=stopPct+costFrac;
          const netRR1=unitLoss>0?(tp1Pct-costFrac)/unitLoss:0;
          const netRR2=unitLoss>0?(tp2Pct-costFrac)/unitLoss:0;
          const minLimStop=fixedMarginRiskBudget()?(np.isStock?0.0045:0.0055):0.008;
          const maxLimStop=effectiveMaxStopPct(DECIDE.style==='swing',!!np.isStock,costFrac);
          if(!validOrder||stopPct<minLimStop||stopPct>maxLimStop||netRR1<0.68){
            vetoed++;return;
          }
          np.execMode='limit';
          np.entry=limEntry;
          np.stopPct=stopPct;
          np.tp1Pct=tp1Pct;
          np.tp2Pct=tp2Pct;
          np.netRR1=netRR1;
          np.netRR2=netRR2;
          np.preDelayR=fin(np.realExpR)?np.realExpR:np.estExpR;
          np.realExpR=+(np.preDelayR*0.92).toFixed(4);
          np.estExpR=+(Math.min(np.estExpR,np.estExpR*0.92)).toFixed(4);
          np.invalidNote=`1m临盘逆流保护已转回踩挂单（有效窗 8 根 K 线）；若未成交而价格先触及 ${fmtScale(np.tp1,limEntry)} 则自动撤单，严禁追单`;
          effReason=comb.reason.replace('建议将市价候选转为回踩限价挂单',`已将市价候选转为回踩限价挂单 (${fmtScale(limEntry,p.entry)})`);
          delayed++;
        }
        const microDowngraded=!!(comb.delayMarketToLimit||comb.grade==='watch_5m_limit');
        let pressureMeta=null,pressureBonus=0,pressureNote='';
        if(typeof ofCore.computePressure==='function'&&typeof ofCore.pressureSamplesFromKlines==='function'){
          const pSamples=ofCore.pressureSamplesFromKlines(c5,nowMs);
          const pArr=ofCore.computePressure(pSamples,300);
          const lastP=[...pArr].reverse().find(x=>x&&x.state==='band')||null;
          if(lastP){
            pressureMeta={side:lastP.side,tier:lastP.tier,ratio:+lastP.ratio.toFixed(3),lower:lastP.lower,upper:lastP.upper};
            const pAligned=(np.side==='long'&&lastP.side==='bid')||(np.side==='short'&&lastP.side==='ask');
            if(pAligned&&lastP.tier>=2){
              pressureBonus=2;
              pressureNote=`5m主动${lastP.side==='bid'?'买方':'卖方'}压力 ${lastP.tier}档 (r=${lastP.ratio>=0?'+':''}${lastP.ratio.toFixed(2)}) 共振支撑`;
            }
          }
        }
        const nextScore=Math.round(Math.max(55,Math.min(98,np.score+comb.scoreDelta+pressureBonus)));
        let nextTier=np.tier;
        if(microDowngraded&&nextTier==='S'&&!comb.highConviction)nextTier='A';
        else if(comb.highConviction&&nextScore>=78&&np.wf&&np.wf.n>=2&&np.wf.wr>=60)nextTier='S';
        np.score=nextScore;
        np.tier=nextTier;
        const usedF5=comb.flow5m||null;
        const usedF1=comb.flow1m||null;
        if(typeof Study21!=='undefined'){np.structure21=Study21.structure(c5,nowMs,p.side);np.oi21=Study21.oiChange(rawOi,p.sym,nowMs)}
        np.microFlow={
          usable:true,
          verified:!!comb.verified,
          grade:comb.grade,
          badge:comb.badge,
          highConviction:!!comb.highConviction,
          delayedFromMarket:np.execMode!==p.execMode,
          tail3DeltaPct:usedF5?usedF5.rawTail3DeltaPct:null,
          f1TailDeltaPct:usedF1?usedF1.rawTail3DeltaPct:null,
          clipRatio:usedF5?usedF5.clipRatio:null,
          microVwap:usedF5?usedF5.microVwap:null,
          passiveAbsorption:!!(usedF5&&usedF5.passiveAbsorption),
          deltaInflection:!!(usedF5&&usedF5.deltaInflection),
          asOf5m:usedF5&&fin(usedF5.asOf)?usedF5.asOf:null,
          pressure:pressureMeta,
          _flow5m:usedF5
        };
        if(pressureNote&&np.reasons.length<4)np.reasons.push(pressureNote);
        if(effReason&&comb.grade!=='neutral'){
          np.reasons=[np.reasons[0],effReason,...np.reasons.slice(1)].filter(Boolean).slice(0,4);
        }
        slots[idx]=np;
      }catch(e){
        slots[idx]={...p,microFlow:{usable:false,verified:false,grade:'unverified',badge:'⚠️ 微观未验证',qualityReason:'fetch_error',highConviction:false,delayedFromMarket:false,tail3DeltaPct:null,f1TailDeltaPct:null,clipRatio:null,microVwap:null,passiveAbsorption:false,deltaInflection:false}};
      }
    });
    return {plans:slots.filter(Boolean),vetoed,delayed};
  }

  /* P2-N3 同快照重推理缓存：保存路线三推理时的闭线 K 线、5m 微观流与模型介入前基线状态，
     供 refreshFinalPlansQuotes 修改 entry/目标后立即同快照重算（并重新校验 5m TTL），或无法重算时安全回滚降级 */
  const metaEvalSnapshots=new WeakMap();

  function applyMetaLabelResultToPlan(np,baseState,mlRes,metaCtx){
    const isNonPullbackTag=!!metaCtx.isNonPullbackTag;
    const hardVetoEnabled=!!metaCtx.hardVetoEnabled;
    const mlCore=metaCtx.mlCore||null;
    np.score=baseState.score;
    np.tier=baseState.tier;
    np.indepLeader=baseState.indepLeader;
    np.reasons=baseState.reasons.slice();

    const softLowProb=!isNonPullbackTag&&mlRes.usable&&mlRes.hardVeto&&!hardVetoEnabled;
    const effHalfRisk=!!(softLowProb||(!isNonPullbackTag&&mlRes.usable&&mlRes.halfRiskRecommend));
    if(mlRes.usable&&!isNonPullbackTag){
      const delta=softLowProb?-4:mlRes.scoreDelta;
      const nextScore=Math.round(Math.max(60,Math.min(98,np.score+delta)));
      np.score=nextScore;
      if(effHalfRisk){
        np.indepLeader=true;
        if(np.tier==='S')np.tier='A';
      }else if(mlRes.allowUpgradeS&&nextScore>=80&&np.wf&&np.wf.n>=2&&np.wf.wr>=62){
        np.tier='S';
      }
      const advisoryReason=softLowProb
        ?`LightGBM 元标签胜算偏低 (${(mlRes.probLgb*100).toFixed(1)}%，LR对照 ${(mlRes.probLr*100).toFixed(1)}%)，当前为参考/半仓提示模式，已自动降级为 0.5R 半仓护盾而非硬拦截`
        :mlRes.reason;
      if(advisoryReason&&(softLowProb||mlRes.halfRiskRecommend||mlRes.allowUpgradeS||mlRes.partialFeatures)){
        np.reasons=[...np.reasons.slice(0,3),advisoryReason].slice(0,4);
      }
    }else if(np.score<60){
      np.score=60;
    }
    const pctLgb=fin(mlRes.probLgb)?Math.round(mlRes.probLgb*100):null;
    np.metaLabel={
      usable:!!mlRes.usable,
      verified:isNonPullbackTag?false:!!mlRes.verified,
      partialFeatures:!!mlRes.partialFeatures,
      staleSnapshot:false,
      probLgb:mlRes.probLgb,
      probLr:mlRes.probLr,
      grade:isNonPullbackTag?'reversal_ref':(softLowProb?'low_prob_half':mlRes.grade),
      badge:(isNonPullbackTag&&mlRes.usable&&pctLgb!=null)
        ?`🧠 LGB ${pctLgb}% (反转战法仅参考)`
        :(softLowProb&&pctLgb!=null?`🛡️ LGB低胜率提示 ${pctLgb}% · 0.5R半仓`:mlRes.badge),
      halfRiskRecommend:effHalfRisk,
      advisoryOnly:!hardVetoEnabled,
      qualityReason:mlRes.qualityReason||null,
      topDrivers:mlRes.topDrivers||[],
      evaluatedEntry:np.entry,
      evaluatedSl:np.sl,
      evaluatedTp1:np.tp1,
      evaluatedTp2:np.tp2,
      evaluatedExecMode:np.execMode,
      featureAsOf:mlRes.featureAsOf??mlRes.features?.asOf??null,
      flow5mAsOf:mlRes.flow5mAsOf??mlRes.features?.flow5mAsOf??null,
      modelSha256:mlRes.modelSha256||null,
      featureSchemaSha:mlRes.featureSchemaSha||(mlCore&&mlCore.FEATURE_SCHEMA_SHA)||null,
      featureValues:mlRes.features&&mlRes.features.values?{...mlRes.features.values}:null,
      missingKeys:mlRes.features&&Array.isArray(mlRes.features.missingKeys)?mlRes.features.missingKeys.slice():[],
      _baseState:{score:baseState.score,tier:baseState.tier,indepLeader:baseState.indepLeader,reasons:baseState.reasons.slice()}
    };
  }

  function reconcilePlanMetaSnapshot(plan,nowMs){
    if(!plan||!plan.metaLabel||!plan.metaLabel.usable)return true;
    const ml=plan.metaLabel;
    const entryChanged=fin(ml.evaluatedEntry)&&Math.abs(plan.entry-ml.evaluatedEntry)>Math.max(1e-12,plan.entry*1e-9);
    const slChanged=fin(ml.evaluatedSl)&&Math.abs(plan.sl-ml.evaluatedSl)>Math.max(1e-12,plan.sl*1e-9);
    const tp1Changed=fin(ml.evaluatedTp1)&&Math.abs(plan.tp1-ml.evaluatedTp1)>Math.max(1e-12,plan.tp1*1e-9);
    const tp2Changed=fin(ml.evaluatedTp2)&&fin(plan.tp2)&&Math.abs(plan.tp2-ml.evaluatedTp2)>Math.max(1e-12,plan.tp2*1e-9);
    const snap=metaEvalSnapshots.get(plan);
    const f5=snap?snap.flow5m:null;
    const f5NowExpired=!!(fin(ml.flow5mAsOf)&&fin(nowMs)&&(nowMs-ml.flow5mAsOf>((f5&&f5.intervalMs)||300000)*2+15000));
    if(!entryChanged&&!slChanged&&!tp1Changed&&!tp2Changed&&!f5NowExpired)return true;

    const mlCore=typeof MetaLabelCore!=='undefined'?MetaLabelCore:(root&&root.MetaLabelCore?root.MetaLabelCore:null);
    if(snap&&mlCore&&Array.isArray(snap.closedLtf)){
      const expEnd=Math.floor(nowMs/snap.ltfMs)*snap.ltfMs-1;
      const f5Fresh=!!(f5&&f5.usable===true&&(!fin(f5.asOf)||(nowMs-f5.asOf>=-5000&&nowMs-f5.asOf<=(f5.intervalMs||300000)*2+15000)));
      const microOk=!!(snap.hadMicroVerified&&f5Fresh);
      const mlRes2=mlCore.evaluateCandidate(snap.closedLtf,plan.side,{
        intervalMs:snap.ltfMs,
        entry:plan.entry,
        tp1:plan.tp1,
        flow5m:f5,
        microVerified:microOk,
        asOf:nowMs,
        expectedClosedEnd:expEnd,
        isCrossTimeframe:!snap.isSwing,
        context:'plan'
      });
      if(!snap.isNonPullbackTag&&mlRes2.usable&&mlRes2.hardVeto&&snap.hardVetoEnabled){
        plan._quoteInvalid=true;
        plan._quoteInvalidReason='meta_reval_hard_veto';
        return false;
      }
      applyMetaLabelResultToPlan(plan,snap.baseState,mlRes2,{
        isNonPullbackTag:snap.isNonPullbackTag,
        hardVetoEnabled:snap.hardVetoEnabled,
        mlCore
      });
      return true;
    }

    /* 兜底：若缺乏原始闭线上下文无法重推理，立即撤销本轮模型升档/改分并降级为旧快照仅参考 */
    const base=(snap&&snap.baseState)||ml._baseState;
    if(base){
      plan.score=base.score;
      plan.tier=base.tier;
      plan.indepLeader=base.indepLeader;
      plan.reasons=base.reasons.slice();
    }
    plan.metaLabel={
      ...ml,
      verified:false,
      staleSnapshot:true,
      halfRiskRecommend:false,
      grade:'stale_snapshot_ref',
      badge:'⚠️ 元标签旧快照仅参考',
      qualityReason:'plan_geometry_changed_after_meta'
    };
    return true;
  }

  /* 路线三：在路线一(AVWAP+VP)与路线二(5m+1m已成交订单流)之后，执行浅树单调约束 LightGBM 元标签开仓概率评估（同步计算 L2 逻辑回归基线对照）。
     严格质量与适用域契约：
     1) TradFi 美股永续跳过加密 1h 元标签模型，避免剥离平盘后必然触发 time_gap 且跨资产错配；
     2) 因当前 30 天加密 1h 回踩模型严格滚动前推 ROC-AUC≈0.515，默认（DECIDE.metaLabelHardVeto=false）降级为「参考/0.5R半仓软提示」不执行硬否决，并同步解除 S 级粘性；仅显式启用 metaLabelHardVeto 时拦截尾部 <0.42 标的。 */
  async function refinePlansWithMetaLabel(plans){
    const mlCore=typeof MetaLabelCore!=='undefined'?MetaLabelCore:(root&&root.MetaLabelCore?root.MetaLabelCore:null);
    if(!mlCore||!Array.isArray(plans)||!plans.length)return {plans:plans||[],vetoed:0};
    const isSwing=DECIDE.style==='swing';
    const ltfIv=isSwing?'1h':'15m';
    const ltfMs=isSwing?3600000:900000;
    const ltfLim=isSwing?720:1440;
    const hardVetoEnabled=!!DECIDE.metaLabelHardVeto;
    const slots=new Array(plans.length).fill(null);
    let vetoed=0;
    const indices=plans.map((_,i)=>i);
    await pool(indices,4,async idx=>{
      const p=plans[idx];
      if(!p)return;
      if(p.isStock){
        const np={...p};
        if(np.microFlow&&'_flow5m' in np.microFlow){np.microFlow={...np.microFlow};delete np.microFlow._flow5m}
        np.metaLabel={usable:false,verified:false,partialFeatures:false,staleSnapshot:false,probLgb:null,probLr:null,grade:'stock_exempt',badge:'🏛️ 美股豁免加密LGB',halfRiskRecommend:false,qualityReason:'stock_domain_exempt',topDrivers:[],evaluatedEntry:np.entry,evaluatedSl:np.sl,evaluatedTp1:np.tp1,evaluatedTp2:np.tp2,featureSchemaSha:mlCore.FEATURE_SCHEMA_SHA||null};
        slots[idx]=np;
        return;
      }
      try{
        const nowMs=Date.now();
        const rawLtf=await decisionGet(`${API}/fapi/v1/klines?symbol=${encodeURIComponent(p.sym)}&interval=${ltfIv}&limit=${ltfLim}`,12000).catch(()=>null);
        const closedLtf=mlCore.parseClosedBarsStrict(rawLtf,ltfMs,nowMs);
        const expEnd=Math.floor(nowMs/ltfMs)*ltfMs-1;
        const f5=(p.microFlow&&p.microFlow._flow5m)?p.microFlow._flow5m:null;
        const f5Fresh=!!(f5&&f5.usable===true&&(!fin(f5.asOf)||(nowMs-f5.asOf>=-5000&&nowMs-f5.asOf<=(f5.intervalMs||300000)*2+15000)));
        const microOk=!!(p.microFlow&&p.microFlow.usable&&p.microFlow.verified&&f5Fresh);
        const mlRes=mlCore.evaluateCandidate(closedLtf,p.side,{
          intervalMs:ltfMs,
          entry:p.entry,
          tp1:p.tp1,
          flow5m:f5,
          microVerified:microOk,
          asOf:nowMs,
          expectedClosedEnd:expEnd,
          isCrossTimeframe:!isSwing,
          context:'plan'
        });
        const isNonPullbackTag=typeof p.tag==='string'&&/(力竭|V反|扫损|波动轨|吊灯)/.test(p.tag);
        if(!isNonPullbackTag&&mlRes.usable&&mlRes.hardVeto&&hardVetoEnabled){
          vetoed++;return;
        }
        const baseState={
          score:p.score,
          tier:p.tier,
          indepLeader:!!p.indepLeader,
          reasons:Array.isArray(p.reasons)?p.reasons.slice():[]
        };
        const np={...p,reasons:baseState.reasons.slice()};
        if(np.microFlow&&'_flow5m' in np.microFlow){
          np.microFlow={...np.microFlow};
          delete np.microFlow._flow5m;
        }
        applyMetaLabelResultToPlan(np,baseState,mlRes,{isNonPullbackTag,hardVetoEnabled,mlCore});
        metaEvalSnapshots.set(np,{
          closedLtf,ltfMs,isSwing,flow5m:f5,
          hadMicroVerified:!!(p.microFlow&&p.microFlow.usable&&p.microFlow.verified),
          isNonPullbackTag,hardVetoEnabled,baseState
        });
        slots[idx]=np;
      }catch(e){
        const np={...p};
        if(np.microFlow&&'_flow5m' in np.microFlow){np.microFlow={...np.microFlow};delete np.microFlow._flow5m}
        np.metaLabel={usable:false,verified:false,partialFeatures:false,staleSnapshot:false,probLgb:null,probLr:null,grade:'unverified',badge:'⚠️ 元标签未验证',halfRiskRecommend:false,qualityReason:'eval_error',topDrivers:[],evaluatedEntry:np.entry,evaluatedSl:np.sl,evaluatedTp1:np.tp1,evaluatedTp2:np.tp2,featureSchemaSha:mlCore.FEATURE_SCHEMA_SHA||null};
        slots[idx]=np;
      }
    });
    return {plans:slots.filter(Boolean),vetoed};
  }

  /* 阶段 4 末尾严格刷新并重评最终入围标的实时盘口与风险几何：
     1) P1-R2 铁律：严禁用客户端 nowMs 补造缺失的交易所源时间 quoteSourceAt/quoteAt；缺源时间一律标失效拒绝入账；
     2) P1-R1 铁律：市价计划按最新实时价重算 entry、stopPct、tp1Pct、tp2Pct、成本与净 RR，若已越目标/击穿止损/超止损上限或净 RR 失效则直接淘汰；限价计划固定挂单价但重验有效/失效边界。 */
  async function refreshFinalPlansQuotes(plans){
    if(!Array.isArray(plans)||!plans.length)return;
    const nowMs=Date.now();
    const markInvalid=(plan,reason,freshPx)=>{
      if(!plan)return;
      if(fin(freshPx)&&freshPx>0)plan.close=freshPx;
      plan.quoteSourceAt=null;
      plan.quoteAt=null;
      plan.quoteReceivedAt=nowMs;
      plan._quoteInvalid=true;
      plan._quoteInvalidReason=reason;
    };
    const isFreshExchangeTs=ts=>fin(ts)&&ts>0&&ts<=nowMs+5000&&nowMs-ts<=MAX_PLAN_TRACK_AGE_MS;
    try{
      const [premArr,bookArr]=await Promise.all([
        jget(API+'/fapi/v1/premiumIndex',8000).catch(()=>null),
        jget(API+'/fapi/v1/ticker/bookTicker',8000).catch(()=>null)
      ]);
      /* 断网或两源均不可用时必须禁用待入账候选，严禁沿用过期限价/市价计划放行 */
      if(!Array.isArray(premArr)&&!Array.isArray(bookArr)){
        for(const plan of plans)markInvalid(plan,'quote_refresh_failed',null);
        return;
      }
      const prMap=new Map();
      for(const p of (Array.isArray(premArr)?premArr:[])){
        if(p&&p.symbol)prMap.set(p.symbol,{mark:+p.markPrice,time:(p.time!==null&&p.time!==undefined&&p.time!==''&&typeof p.time!=='boolean'&&fin(+p.time)&&+p.time>0)?+p.time:null});
      }
      const bkMap=new Map();
      for(const b of (Array.isArray(bookArr)?bookArr:[])){
        if(b&&b.symbol&&+b.bidPrice>0&&+b.askPrice>=+b.bidPrice){
          bkMap.set(b.symbol,{bid:+b.bidPrice,ask:+b.askPrice,time:(b.time!==null&&b.time!==undefined&&b.time!==''&&typeof b.time!=='boolean'&&fin(+b.time)&&+b.time>0)?+b.time:null});
        }
      }
      for(const plan of plans){
        if(!plan||!plan.sym)continue;
        const pr=prMap.get(plan.sym);
        const bk=bkMap.get(plan.sym);
        if(!pr&&!bk){
          markInvalid(plan,'quote_refresh_missing_symbol',null);
          continue;
        }
        /* 下单参考价源（markPrice/bookMid）与成本盘口源（bookTicker）必须分别独立验时：
           严禁用新鲜 markPrice 搭配陈旧/缺时间的 bookTicker 算点差与成本，也严禁在 markPrice 过期时静默回退 bookMid */
        let freshPx=null,freshSourceAt=null,freshPriceSource=null;
        if(pr&&fin(pr.mark)&&pr.mark>0){
          freshPx=pr.mark;
          if(!pr.time){
            markInvalid(plan,'missing_exchange_source_time',freshPx);
            continue;
          }
          if(!isFreshExchangeTs(pr.time)){
            markInvalid(plan,'stale_or_invalid_refresh_quote',freshPx);
            continue;
          }
          freshSourceAt=pr.time;freshPriceSource='markPrice';
        }else if(bk&&fin(bk.bid)&&fin(bk.ask)&&bk.bid>0&&bk.ask>=bk.bid){
          freshPx=(bk.bid+bk.ask)/2;
          if(!bk.time){
            markInvalid(plan,'missing_exchange_source_time',freshPx);
            continue;
          }
          if(!isFreshExchangeTs(bk.time)){
            markInvalid(plan,'stale_or_invalid_refresh_quote',freshPx);
            continue;
          }
          freshSourceAt=bk.time;freshPriceSource='bookMid';
        }else{
          markInvalid(plan,'stale_or_invalid_refresh_quote',null);
          continue;
        }
        if(!bk||!(fin(bk.bid)&&fin(bk.ask)&&bk.bid>0&&bk.ask>=bk.bid)){
          markInvalid(plan,'missing_book_quote',freshPx);
          continue;
        }
        if(!bk.time){
          markInvalid(plan,'missing_exchange_source_time',freshPx);
          continue;
        }
        if(!isFreshExchangeTs(bk.time)){
          markInvalid(plan,'stale_book_quote',freshPx);
          continue;
        }
        const isLong=plan.side==='long';
        const newSpreadPct=(bk.ask-bk.bid)/((bk.ask+bk.bid)/2)*100;
        const feeVal=fin(DECIDE.feePct)?DECIDE.feePct:0.08;
        const newCostPct=feeVal+newSpreadPct;
        const spRefresh=precisionStopProfile(DECIDE.style==='swing',!!plan.isStock,newCostPct/100);
        const maxStopCap=spRefresh.maxStop;
        const fmRefresh=spRefresh.fm;
        const minStopCap=fmRefresh?(spRefresh.minStop*0.95):0.008;

        const evalRiskCap=stopPctVal=>{
          let overMaxLoss=false,c1Lev=null,c1AllowedLev=null;
          if(fmRefresh&&spRefresh.autoLevFromStructure&&typeof SmcCore!=='undefined'&&typeof SmcCore.calcRiskAllowedLeverage==='function'){
            const lpRefresh=SmcCore.calcRiskAllowedLeverage({
              marginUsd:fmRefresh.margin,maxLossUsd:fmRefresh.maxLossUsd,stopPct:stopPctVal,costFrac:newCostPct/100,
              ladder:C1_LEV_LADDER,allowCustom:false,maxExchangeLev:clampLev(DECIDE.orderLev)
            });
            if(!lpRefresh||!lpRefresh.ok){
              overMaxLoss=true;
            }else{
              c1Lev=lpRefresh.chosenLev;c1AllowedLev=lpRefresh.allowedLev;
              overMaxLoss=fmRefresh.margin*c1Lev*(stopPctVal+newCostPct/100)>fmRefresh.maxLossUsd+0.01;
            }
          }else{
            overMaxLoss=!!(fmRefresh&&fmRefresh.notional*(stopPctVal+newCostPct/100)>fmRefresh.maxLossUsd+0.01);
          }
          return {overMaxLoss,c1Lev,c1AllowedLev};
        };

        if(plan.execMode==='market'){
          /* 市价计划：已越过 TP1/TP2 或已击穿止损则彻底失效，绝不用新时钟重新认证旧入场价 */
          const inValidRange=isLong?(plan.sl<freshPx&&freshPx<plan.tp1):(plan.tp1<freshPx&&freshPx<plan.sl);
          if(!inValidRange){
            markInvalid(plan,'market_price_crossed_target_or_sl',freshPx);
            continue;
          }
          const newStopPct=Math.abs(freshPx-plan.sl)/freshPx;
          const newTp1Pct=Math.abs(plan.tp1-freshPx)/freshPx;
          const newTp2Pct=Math.abs(plan.tp2-freshPx)/freshPx;
          const unitLoss=newStopPct+newCostPct/100;
          const newNetRR1=unitLoss>0?(newTp1Pct-newCostPct/100)/unitLoss:0;
          const newNetRR2=unitLoss>0?(newTp2Pct-newCostPct/100)/unitLoss:0;
          const {overMaxLoss,c1Lev,c1AllowedLev}=evalRiskCap(newStopPct);
          const atrTooFar=fin(plan.atr)&&plan.atr>0&&Math.abs(freshPx-plan.entry)>plan.atr*0.55;
          if(!(newStopPct>=minStopCap&&newStopPct<=maxStopCap&&!overMaxLoss&&newNetRR1>=0.68&&newSpreadPct<=0.22&&!atrTooFar)){
            markInvalid(plan,'market_reval_failed_risk_gate',freshPx);
            continue;
          }
          if(c1Lev!=null){plan.recommendedLev=c1Lev;plan.allowedLev=c1AllowedLev;}
          plan.entry=freshPx;
          plan.close=freshPx;
          plan.stopPct=newStopPct;
          plan.tp1Pct=newTp1Pct;
          plan.tp2Pct=newTp2Pct;
          plan.spreadPct=newSpreadPct;
          plan.costPct=newCostPct;
          plan.netRR1=newNetRR1;
          plan.netRR2=newNetRR2;
          plan.quoteSourceAt=freshSourceAt;
          plan.quoteAt=freshSourceAt;
          plan.quoteReceivedAt=nowMs;
          plan.planCreatedAt=nowMs;
          plan.priceSource=freshPriceSource;
          plan._quoteInvalid=false;
          plan._quoteInvalidReason='';
          /* P2-N3 同快照保证：市价 entry/目标刷新后立即重推理并重验 5m 时效，或回滚降级为旧快照参考 */
          if(!reconcilePlanMetaSnapshot(plan,nowMs))continue;
        }else{
          /* 限价挂单：保持原挂单价，同时重验现价未提前触及 TP1/SL，并按最新盘口点差重算成本、净盈亏比与等额风控上限 */
          const limInvalid=isLong?(freshPx>=plan.tp1||freshPx<=plan.sl):(freshPx<=plan.tp1||freshPx>=plan.sl);
          if(limInvalid){
            markInvalid(plan,'limit_invalidated_by_live_price',freshPx);
            continue;
          }
          const newStopPct=Math.abs(plan.entry-plan.sl)/plan.entry;
          const newTp1Pct=Math.abs(plan.tp1-plan.entry)/plan.entry;
          const newTp2Pct=Math.abs(plan.tp2-plan.entry)/plan.entry;
          const unitLoss=newStopPct+newCostPct/100;
          const newNetRR1=unitLoss>0?(newTp1Pct-newCostPct/100)/unitLoss:0;
          const newNetRR2=unitLoss>0?(newTp2Pct-newCostPct/100)/unitLoss:0;
          const {overMaxLoss,c1Lev,c1AllowedLev}=evalRiskCap(newStopPct);
          plan.spreadPct=newSpreadPct;
          plan.costPct=newCostPct;
          plan.stopPct=newStopPct;
          plan.tp1Pct=newTp1Pct;
          plan.tp2Pct=newTp2Pct;
          plan.netRR1=newNetRR1;
          plan.netRR2=newNetRR2;
          if(overMaxLoss||!(newNetRR1>=0.68)||!(newSpreadPct<=0.22)){
            markInvalid(plan,'limit_reval_failed_risk_gate',freshPx);
            continue;
          }
          if(c1Lev!=null){plan.recommendedLev=c1Lev;plan.allowedLev=c1AllowedLev;}
          plan.close=freshPx;
          plan.quoteSourceAt=freshSourceAt;
          plan.quoteAt=freshSourceAt;
          plan.quoteReceivedAt=nowMs;
          plan.planCreatedAt=nowMs;
          plan.priceSource=freshPriceSource;
          plan._quoteInvalid=false;
          plan._quoteInvalidReason='';
          reconcilePlanMetaSnapshot(plan,nowMs);
        }
      }
    }catch(e){
      for(const plan of plans)markInvalid(plan,'quote_refresh_failed',null);
    }
  }

  async function decideScan(force){
    if(DECIDE.loading)return;
    if(DECIDE.plans.length&&!force&&Date.now()-DECIDE.updatedAt<45000){decideRender();return}
    let scanStartSha=null,rescanAfter=false;
    DECIDE.loading=true;DECIDE.err='';DECIDE.showAll=false;DECIDE.universeGaps=0;DECIDE.rejectedStopCap=0;DECIDE.stateBlocked=0;DECIDE.microVetoed=0;DECIDE.microDelayed=0;DECIDE.metaVetoed=0;scanRequests.clear();DECIDE.progress={done:0,total:1,phase:'全市场多源盘口与大盘护盾扫描'};
    decideRender();
    try{
      scanStartSha=syncFreezeEpoch(false);
      await auditLedgerTrades(false);
      const cands=await gatherUniverse();
      DECIDE.progress={done:0,total:cands.length,phase:'闭线订单流与30天因果高胜率回测验真'};
      decideRender();
      let rawFound=[];
      let rej=0,vetoChop=0,failed=0;
      await pool(cands,6,async c=>{
        try{
          const r=await evaluateCandidate(c);
          if(r?.dataError)failed++;
          else if(r?.plan)rawFound.push(r.plan);
          else{rej++;if(r?.vetoChop)vetoChop++}
        }catch(e){failed++}
        DECIDE.progress.done++;
        const pTxt=$('#dcProgTxt'),pFill=$('#dcProgBar i');
        if(pTxt)pTxt.textContent=`正在执行闭线信号识别与历史回测验真 ${DECIDE.progress.done}/${DECIDE.progress.total}…`;
        if(pFill&&DECIDE.progress.total>0)pFill.style.width=(DECIDE.progress.done/DECIDE.progress.total*100).toFixed(1)+'%';
      });
      if(rawFound.length){
        const pTxt=$('#dcProgTxt');
        if(pTxt)pTxt.textContent=`正在拉取 ${rawFound.length} 个入围标的 5m+1m 细粒度已成交订单流核验被动吸收…`;
        const mfRes=await refinePlansWithMicroOrderFlow(rawFound);
        rawFound=mfRes.plans;
        DECIDE.microVetoed=mfRes.vetoed;
        DECIDE.microDelayed=mfRes.delayed;
        rej+=mfRes.vetoed;
      }
      if(rawFound.length){
        const mlRes=await refinePlansWithMetaLabel(rawFound);
        rawFound=mlRes.plans;
        DECIDE.metaVetoed=mlRes.vetoed;
        rej+=mlRes.vetoed;
      }
      /* Attach passive state before ranking. The only rule change is the retrospective-derived
         4h+1h crypto gate: no new swing entry in 1h high-volatility / high-efficiency state. */
      if(typeof MarketStateUi!=='undefined'){
        try{await MarketStateUi.annotate(rawFound,[],{api:API,style:DECIDE.style,observedAt:Date.now(),getCached:url=>{
          const pending=scanRequests.get(url);if(pending)return pending;
          const p=jget(url,12000);scanRequests.set(url,p);return p;
        }})}catch(e){}
      }
      let blockedByState=[];
      if(typeof MarketStateUi!=='undefined'&&DECIDE.style==='swing'){
        blockedByState=rawFound.filter(p=>MarketStateUi.shouldBlock(p,DECIDE.style));
        const before=rawFound.length;
        rawFound=rawFound.filter(p=>!MarketStateUi.shouldBlock(p,DECIDE.style));
        DECIDE.stateBlocked=before-rawFound.length;
      }
      if(rawFound.length||blockedByState.length){
        await refreshFinalPlansQuotes([...rawFound,...blockedByState]);
        const beforeRaw=rawFound.length;
        rawFound=rawFound.filter(p=>!p._quoteInvalid);
        rej+=beforeRaw-rawFound.length;
        blockedByState=blockedByState.filter(p=>!p._quoteInvalid);
      }
      if(blockedByState.length){
        recordBlockedCounterfactuals(blockedByState);
        for(const bp of blockedByState)recordResearchEligibleEvent(bp,{ok:false,reason:'state_gate_blocked'});
      }
      if(typeof Study21!=='undefined'&&rawFound.length){
        const now21=Date.now();
        for(const p of rawFound){
          p.study21=Study21.classify(p,now21);
          if(fin(p.study21.estimate.ev))p.realExpR=+p.study21.estimate.ev.toFixed(4);
          if(fin(p.realExpR))p.estExpR=+p.realExpR.toFixed(4);
        }
      }
      /* 终极风控兜底：等额模式下再次逐笔核验有效计划风险 <= maxLossUsd，绝不放行任何超额止损单 */
      const fmFinal=fixedMarginRiskBudget();
      if(fmFinal&&rawFound.length){
        const beforeCap=rawFound.length;
        rawFound=rawFound.filter(p=>calcSizing(p).effectiveRiskUsd<=fmFinal.maxLossUsd+0.01);
        const droppedCap=beforeCap-rawFound.length;
        if(droppedCap>0){rej+=droppedCap;DECIDE.rejectedStopCap=(DECIDE.rejectedStopCap||0)+droppedCap}
      }
      const div=diversifyAndSlotPlans(rawFound);
      const scanEndSha=syncFreezeEpoch(false);
      /* 扫描期间若政策参数被修改（如作战室或控制区改动本金/止损上限），本轮计划可能混用新旧参数：
         一律按扫描开始时的指纹盖章并标记陈旧、禁止自动入账，结束后自动按新政策重扫 */
      const policyDrifted=!!(scanStartSha&&scanEndSha!==scanStartSha);
      const scanPolicySha=policyDrifted?scanStartSha:scanEndSha;
      for(const p of div.plans){
        if(!p)continue;
        p.policySha256=scanPolicySha;
        p.freezeEpoch=DECIDE.freezeEpoch;
        p._policyStale=policyDrifted;
      }
      DECIDE.plans=div.plans;
      DECIDE.plansPolicySha256=scanPolicySha;
      DECIDE.plansStale=policyDrifted;
      if(policyDrifted)rescanAfter=true;
      DECIDE.deduped=div.deduped;
      DECIDE.rejected=rej;
      DECIDE.vetoedChop=vetoChop;
      DECIDE.scanned=cands.length;
      DECIDE.failed=failed;
      if(failed||DECIDE.universeGaps)DECIDE.err=`数据不完整：${failed}/${cands.length}个候选评估失败，${DECIDE.universeGaps}个标的缺少盘口；不是全市场无机会。`;
      DECIDE.updatedAt=Date.now();
      /* 策略提示单自动入账影子信号账本：
         - 默认 bucket_cap：按评分从高到低挑选合格主力槽位(slotRank>0)自动入账，且同宏观因子每方向限 1 笔（防相关山寨同向堆仓暴跌，90天实测最大回撤降低 95%）；
         - all_signals：将本轮扫描产出的全部合格策略提示单自动入账（同币去重）；
         - off：关闭自动入账，仅手动点击加入。 */
      const effAutoMode=DECIDE.autoTrackMode||'bucket_cap';
      let newAutoS=0;
      const added=new Set();
      if(typeof Study21!=='undefined'&&!policyDrifted&&div.plans.length){
        const now21=Date.now(),rows21=[];
        for(const p of div.plans){
          const sz21=calcSizing(p);
          const created=Study21.createRows(p,now21,DECIDE.style,scanPolicySha,sz21?{...sz21,freezeEpoch:DECIDE.freezeEpoch}:{freezeEpoch:DECIDE.freezeEpoch});
          const passive21=captureBrowserPassiveFeatures(p.sym,p.side,p.entry,now21);
          if(passive21)for(const r21 of created)if(r21&&!r21.passiveFeatures)r21.passiveFeatures=JSON.parse(JSON.stringify(passive21));
          rows21.push(...created);
        }
        const merged=Study21.append(DECIDE.study21,rows21);
        if(merged.added){DECIDE.study21=merged.next;saveStudy21()}
      }
      if(effAutoMode!=='off'&&!policyDrifted){
        for(const p of div.plans){
          const eligible=effAutoMode==='all_signals'?true:(p.slotRank>0);
          if(eligible){
            const before=new Set(DECIDE.ledger.map(t=>t.id));
            if(trackPlanInLedger(p,true)){newAutoS++;for(const t of DECIDE.ledger)if(!before.has(t.id))added.add(t)}
          }
        }
      }
      DECIDE.lastAutoAdded=newAutoS;
      if(added.size&&typeof MarketStateUi!=='undefined'){
        /* 修复：annotate 是 async，原先未 await，changed 恒为 Promise（真值）且 saveLedger 先于 marketState 写入执行 */
        try{MarketStateUi.annotate(div.plans,[...added],{api:API,style:DECIDE.style,observedAt:Date.now(),getCached:url=>scanRequests.get(url)||jget(url,12000)})
          .then(changed=>{if(changed)saveLedger()}).catch(()=>{/* State is diagnostic; never alter trade creation on failure. */});
        }catch(e){/* State is diagnostic; never alter trade creation on failure. */}
      }
      if(newAutoS>0){
        if(typeof toast==='function')toast(`已自动将 ${newAutoS} 笔新策略提示单加入影子信号账本`);
        if(typeof rtNotifyAlert==='function'){
          const top=div.plans.find(p=>p.slotRank>0)||div.plans[0];
          if(top)rtNotifyAlert(`v8策略新触发并自动入账 ${newAutoS} 笔信号：${top.base} ${top.side==='long'?'做多':'做空'} (${top.execMode==='market'?'现价':'挂单'} ${fmtScale(top.entry,top.entry)})`);
        }
      }
    }catch(e){
      DECIDE.err='量化决策引擎扫描异常：'+(e.message||e);
    }finally{
      scanRequests.clear();
      DECIDE.loading=false;
      decideRender();
      if(rescanAfter){
        if(typeof toast==='function')toast('扫描期间风控参数已变更，本轮结果已标记失效，正在按新政策重新扫描…');
        setTimeout(()=>decideScan(true),0);
      }
    }
  }

  /* 阶段 5：可调杠杆算仓器（默认 fixed_margin 等额本金×可调杠杆，支持 C1 结构优先按单推荐杠杆与 risk_budget 以损定仓） */
  function calcSizing(plan){
    const autoPlanLev=(plan&&plan.slPolicyMode==='structural_auto_lev'&&fin(plan.recommendedLev)&&plan.recommendedLev>=1)?clampLev(plan.recommendedLev):null;
    const lev=autoPlanLev||clampLev(DECIDE.orderLev);
    const sMode=DECIDE.sizingMode==='risk_budget'?'risk_budget':'fixed_margin';
    const maxLevC=(DECIDE.maxLevCrypto===10&&lev!==10)?lev:(DECIDE.maxLevCrypto||lev);
    const maxLevS=(DECIDE.maxLevStock===10&&lev!==10)?lev:(DECIDE.maxLevStock||lev);
    if(typeof SmcCore!=='undefined'&&typeof SmcCore.calcPositionSizing==='function'){
      const shared=SmcCore.calcPositionSizing({
        sizingMode:sMode,marginUsd:DECIDE.accountUsd,accountUsd:DECIDE.accountUsd,baseRiskUsd:DECIDE.riskUsd,riskScale:plan.riskScale||1.0,side:plan.side,
        entry:plan.entry,sl:plan.sl,stopPct:plan.stopPct,leverage:lev,
        costPct:(plan.costPct!=null?plan.costPct:0.10),
        isStock:!!plan.isStock,maxLevCrypto:maxLevC,maxLevStock:maxLevS,applyCap:true
      });
      if(shared)return shared;
    }
    const costFrac=(plan.costPct!=null?plan.costPct:0.10)/100;
    const unitLoss=plan.stopPct+costFrac;
    const liqDistPct=Math.max(0.01,(1/lev)-0.008);
    const isLong=plan.side==='long';
    const liqPrice=isLong?Math.max(0,plan.entry*(1-liqDistPct)):plan.entry*(1+liqDistPct);
    const stopRoePct=plan.stopPct*lev*100;
    const unitLossRoePct=unitLoss*lev*100;
    if(sMode==='fixed_margin'){
      const marginUsd=Math.max(10,parseFloat(DECIDE.accountUsd)||500);
      const notional=marginUsd*lev;
      const effectiveRiskUsd=notional*unitLoss;
      const effectiveAccountScale=effectiveRiskUsd/marginUsd;
      const qty=notional/plan.entry;
      return {sizingMode:sMode,acct:marginUsd,marginUsd,baseRiskUsd:marginUsd,riskUsd:effectiveRiskUsd,scale:1.0,effectiveRiskUsd,effectiveAccountScale,notional,rawNotional:notional,capped:false,leverage:lev,maxLev:lev,realLev:lev,qty,margin10x:marginUsd,marginPctOfAcct:100,liqDistPct,liqPrice,stopRoePct,unitLossRoePct,margin5x:notional/5};
    }
    const acct=Math.max(100,parseFloat(DECIDE.accountUsd)||5000);
    const baseRiskUsd=Math.max(1,parseFloat(DECIDE.riskUsd)||100);
    const scale=plan.riskScale||1.0;
    const riskUsd=Math.max(0.5,baseRiskUsd*scale);
    const rawNotional=riskUsd/unitLoss;
    const maxLev=(plan.isStock?DECIDE.maxLevStock:DECIDE.maxLevCrypto)*scale;
    const capNotional=acct*maxLev;
    const capped=rawNotional>capNotional;
    const notional=capped?capNotional:rawNotional;
    const effectiveRiskUsd=notional*unitLoss;
    const effectiveAccountScale=effectiveRiskUsd/baseRiskUsd;
    const qty=notional/plan.entry;
    const realLev=notional/acct;
    const margin10x=notional/lev;
    const marginPctOfAcct=margin10x/acct*100;
    return {sizingMode:sMode,acct,marginUsd:margin10x,baseRiskUsd,riskUsd,scale,effectiveRiskUsd,effectiveAccountScale,notional,rawNotional,capped,leverage:lev,maxLev,realLev,qty,margin10x,marginPctOfAcct,liqDistPct,liqPrice,stopRoePct,unitLossRoePct,margin5x:notional/5};
  }

  /* 复制计划、跳转作战室与入账共用同一有效性判定，杜绝失效/超预算旧计划仍被复制或带入作战室 */
  function checkPlanActionable(plan){
    if(!plan||plan._quoteInvalid)return {ok:false,reason:'invalid_or_quote_invalid_plan'};
    if(!(fin(plan.entry)&&plan.entry>0&&fin(plan.sl)&&plan.sl>0&&fin(plan.tp1)&&plan.tp1>0)){
      return {ok:false,reason:'invalid_levels'};
    }
    const activePolicySha=syncFreezeEpoch(false);
    if(DECIDE.plansStale===true||plan._policyStale===true||(typeof plan.policySha256==='string'&&plan.policySha256&&plan.policySha256!==activePolicySha)){
      return {ok:false,reason:'policy_changed_stale_plan'};
    }
    const stopPctNow=Math.abs(plan.entry-plan.sl)/plan.entry;
    const sz=calcSizing({...plan,stopPct:stopPctNow});
    if(!sz||!fin(sz.effectiveRiskUsd)||!(sz.notional>0))return {ok:false,reason:'invalid_sizing'};
    if(sz.sizingMode==='fixed_margin'){
      const fmNow=fixedMarginRiskBudget();
      if(fmNow&&sz.effectiveRiskUsd>fmNow.maxLossUsd+0.01){
        return {ok:false,reason:'exceeds_fixed_max_loss',sizing:sz,maxLossUsd:fmNow.maxLossUsd};
      }
    }
    return {ok:true,reason:'actionable',sizing:sz};
  }

  function decideOpenInCockpit(plan,allShown){
    const chk=checkPlanActionable(plan);
    if(!chk.ok){
      toast(chk.reason==='policy_changed_stale_plan'
        ?'风控或杠杆政策已变更，旧候选计划已失效，请重新扫描后再转入作战室'
        :'该计划已失效或超出单笔止损预算，已禁止带入作战室');
      return false;
    }
    if(typeof setJumpContext==='function'&&Array.isArray(allShown))setJumpContext(allShown.map(p=>p.sym),'今日实战决策单');
    const ltfIv=DECIDE.style==='intraday'?'15m':'1h';
    const sz=chk.sizing||calcSizing(plan);
    if(typeof SmcState!=='undefined'){
      if(SmcState.SMCUI)SmcState.SMCUI.tf=ltfIv;
      if(SmcState.RISK){
        const R=SmcState.RISK;
        R.sym=plan.sym;R.side=plan.side;
        R.entry=fmtScale(plan.entry,plan.entry);
        R.sl=fmtScale(plan.sl,plan.entry);
        R.tp=fmtScale(plan.tp1,plan.entry);
        R.tp2=fmtScale(plan.tp2,plan.entry);
        R.accountUsd=sz.acct;
        R.maxLossUsd=DECIDE.maxLossUsd;
        R.leverage=sz.leverage||clampLev(DECIDE.orderLev);
        R.sizingMode=sz.sizingMode||DECIDE.sizingMode;
        R.riskScale=sz.scale;
        const budgetRiskUsd=sz.sizingMode==='fixed_margin'?DECIDE.riskUsd:sz.baseRiskUsd;
        R.riskUsd=budgetRiskUsd;
        R.feePct=DECIDE.feePct;
        R.planCtx={
          sym:plan.sym,sizingMode:sz.sizingMode||DECIDE.sizingMode,accountUsd:sz.acct,marginUsd:sz.margin10x,maxLossUsd:DECIDE.maxLossUsd,
          budgetRiskUsd,baseRiskUsd:budgetRiskUsd,riskScale:sz.scale,leverage:sz.leverage||clampLev(DECIDE.orderLev),
          baseFeePct:DECIDE.feePct,costPct:(plan.costPct!=null?plan.costPct:0.10),stopPct:plan.stopPct,
          entryNum:plan.entry,slNum:plan.sl,tpNum:plan.tp1,
          isStock:!!plan.isStock,maxLevCrypto:sz.leverage||DECIDE.maxLevCrypto,maxLevStock:sz.leverage||DECIDE.maxLevStock
        };
        const expTxt=fin(plan.estExpR)?plan.estExpR.toFixed(2):'—';
        const lvTxt=sz.leverage||clampLev(DECIDE.orderLev);
        R.note=sz.sizingMode==='fixed_margin'
          ?`来自v8决策总台「${plan.tag}」(等额 $${Math.round(sz.margin10x)}×${lvTxt}x=$${Math.round(sz.notional)} · 期望+${expTxt}R · TP2=${fmtScale(plan.tp2,plan.entry)})`
          :`来自v8高胜率总台「${plan.tag}」(${lvTxt}x杠杆 · 期望+${expTxt}R · 仓位系数${sz.scale}R${sz.capped?' · '+sz.maxLev+'x杠杆封顶':''} · TP2=${fmtScale(plan.tp2,plan.entry)})`;
      }
    }
    if(typeof S!=='undefined'&&S.tac)S.tac.tf=ltfIv;
    if(typeof jumpSym==='function')jumpSym(plan.sym);
    if(typeof SmcState!=='undefined'&&typeof SmcState.riskRender==='function')setTimeout(()=>SmcState.riskRender(),30);
    return true;
  }

  function decideCopyPlan(plan){
    const chk=checkPlanActionable(plan);
    if(!chk.ok){
      toast(chk.reason==='policy_changed_stale_plan'
        ?'风控或杠杆政策已变更，旧候选计划已失效，禁止复制（请先重新扫描）'
        :'该计划已失效或超出单笔止损预算，禁止复制下单指令');
      return false;
    }
    const sz=chk.sizing||calcSizing(plan),ref=plan.entry,lev=sz.leverage||10,isFixed=sz.sizingMode==='fixed_margin';
    const tp1PctLabel=Math.round(TP1_WEIGHT*100),remPctLabel=Math.round(REM_WEIGHT*100);
    const dir=plan.side==='long'?'【做多 LONG】':'【做空 SHORT】';
    const mode=plan.execMode==='market'?'⚡现价执行':'⏳限价挂单(勿追单)';
    const liqStr=fmtScale(sz.liqPrice,ref);
    const costFrac=(plan.costPct!=null?plan.costPct:0.10)/100;
    const tp1Usd=Math.max(0,sz.notional*TP1_WEIGHT*(plan.tp1Pct-costFrac));
    const tp2Usd=Math.max(0,sz.notional*(TP1_WEIGHT*(plan.tp1Pct-costFrac)+REM_WEIGHT*(plan.tp2Pct-costFrac)));
    const slUsd=Math.round(sz.effectiveRiskUsd);
    const txt=`[${plan.tier}级·${isFixed?`等额$${Math.round(sz.margin10x)}×${lev}x`:`${lev}x杠杆`}] ${dir}${plan.sym} (${plan.name}) · ${mode} · 评分${plan.score} · 期望+${plan.estExpR.toFixed(2)}R/笔\n`+
      `📍 入场：${fmtScale(plan.entry,ref)}（现价 ${fmtScale(plan.close,ref)} · 点差 ${plan.spreadPct.toFixed(3)}%）\n`+
      `🛑 ${isFixed?`计划止损(≤$${Math.round(DECIDE.maxLossUsd)})`:'硬止损'}：${fmtScale(plan.sl,ref)}（-${(plan.stopPct*100).toFixed(2)}% / ${lev}x回撤-${(plan.stopPct*lev*100).toFixed(0)}% · 计划风险-$${slUsd} · ${plan.slReason}）\n`+
      `🎯 止盈TP1：${fmtScale(plan.tp1,ref)}（+${(plan.tp1Pct*100).toFixed(2)}% / ${lev}x收益+${(plan.tp1Pct*lev*100).toFixed(0)}% · 平${tp1PctLabel}%预计+$${Math.round(tp1Usd)} · 净${plan.netRR1.toFixed(2)}R）\n`+
      `🚀 止盈TP2：${fmtScale(plan.tp2,ref)}（+${(plan.tp2Pct*100).toFixed(2)}% / ${lev}x收益+${(plan.tp2Pct*lev*100).toFixed(0)}% · 预计+$${Math.round(tp2Usd)} · 净${plan.netRR2.toFixed(2)}R）\n`+
      `💰 ${lev}x仓位：每笔本金 $${Math.round(sz.margin10x)} × ${lev}x → 名义仓位 $${Math.round(sz.notional)}（约 ${sz.qty.toPrecision(4)} ${plan.base} · ${lev}x逐仓预估强平 ${liqStr}）\n`+
      `失效条件 · ${plan.invalidNote}\n计划风险为估算，跳价、滑点和资金费可能使实际损失超出预算。`;
    if(navigator.clipboard?.writeText)navigator.clipboard.writeText(txt).then(()=>toast(`已复制 ${lev}x 杠杆完整下单与风控指令`)).catch(()=>toast(txt));
    else toast(txt);
    return true;
  }

  async function loadDaemonShadowSnap(force){
    if(DECIDE.daemonSnapLoading)return DECIDE.daemonSnap;
    const now=Date.now();
    if(!force&&DECIDE.daemonSnap&&now-DECIDE.daemonSnapAt<120000)return DECIDE.daemonSnap;
    DECIDE.daemonSnapLoading=true;DECIDE.daemonSnapErr='';
    try{
      const url='shadow-daemon-snapshot.json?v='+Math.floor(now/60000);
      const d=await jget(url,12000,{cache:'no-store'});
      if(d&&d.schema==='oi-shadow-daemon-v1'){
        DECIDE.daemonSnap=d;DECIDE.daemonSnapAt=now;
      }else{
        DECIDE.daemonSnapErr='快照格式不匹配';
      }
    }catch(e){
      DECIDE.daemonSnapErr=String(e?.message||e||'暂无远程快照');
    }finally{
      DECIDE.daemonSnapLoading=false;
      if($('#reviewBook'))decideRender();
    }
    return DECIDE.daemonSnap;
  }
  function renderDaemonShadowCard(){
    const d=DECIDE.daemonSnap;
    const fmt=(v,u='')=>fin(v)?v.toFixed(u==='%'?1:2)+u:'—';
    const fmtAgo=ts=>{
      if(!fin(ts))return '—';
      const mins=Math.max(0,Math.round((Date.now()-ts)/60000));
      return mins<60?`${mins}分钟前`:`${(mins/60).toFixed(1)}小时前`;
    };
    if(!d){
      const msg=DECIDE.daemonSnapLoading?'正在读取 Tokyo 24h 影子快照…':(DECIDE.daemonSnapErr?`暂未读取到 Tokyo 24h 快照（${esc(DECIDE.daemonSnapErr)}）`:'尚未同步 Tokyo 24h 影子快照');
      return `<details class="card" id="dcDaemonShadow" open style="margin-top:10px;padding:10px 13px"><summary><b>🛰️ Tokyo 24h 自动影子收集（纯模拟）</b> · <small class="mut">${msg}</small></summary>`+
        `<div class="row" style="justify-content:space-between;align-items:center;margin-top:8px;gap:8px"><span class="mut" style="font-size:11.5px">由 tokyo VPS 每 15 分钟无头运行相同 2.1 引擎并推送至 data 分支；仅纸面模拟核验，不发实盘单。</span><button type="button" class="btn mini" id="dcRefreshDaemon" ${DECIDE.daemonSnapLoading?'disabled':''}>↻ 刷新远程进度</button></div></details>`;
    }
    const ms=d.mainSummary||{},s21=d.study21Summary||{},run=d.run||{},arms=s21.arms||{};
    /* 兼容旧快照中 winRate 为空的情况：优先取 winRate/wr，否则按已核验 cohort 加权回推 */
    const msWinRate=fin(ms.winRate)?ms.winRate:(fin(ms.wr)?ms.wr:(()=>{
      const cs=(ms.cohorts||[]).filter(c=>fin(c?.wr)&&c.verifiedCnt>0);
      const tot=cs.reduce((a,c)=>a+c.verifiedCnt,0);
      return tot>0?cs.reduce((a,c)=>a+c.wr*c.verifiedCnt,0)/tot:null;
    })());
    const fmtPf=a=>(a&&(a.pf===Infinity||a.pf==='Infinity'||a.pfInfinite===true))?'∞':fmt(a?.pf);
    const armRows=[['base72','2.0 基准 72%/48h'],['base50','退出对照 50%/24h'],['sel72','2.1 精选 72%/48h'],['sel50','2.1 精选 50%/24h']].map(([k,n])=>{
      const a=arms[k]||{n:0};
      return `<tr><td>${n}</td><td>${a.n||0}</td><td>${fmt(a.win,'%')}</td><td>${fmt(a.ev,'R')}</td><td>${fmtPf(a)}</td><td>${fmt(a.dd,'R')}</td></tr>`;
    }).join('');
    const recent=(d.recentMain||[]).slice(0,8).map(t=>`<tr><td>${esc(t.base||t.sym)}</td><td>${t.side==='long'?'多':'空'}/${t.execMode==='limit'?'限':'市'}</td><td>${esc(t.status||'')}</td><td>${fin(t.entry)?fmtScale(t.entry,t.entry):'—'}</td><td>${fin(t.realizedR)?(t.realizedR>=0?'+':'')+t.realizedR.toFixed(2)+'R':(fin(t.floatR)?(t.floatR>=0?'+':'')+t.floatR.toFixed(2)+'R':'—')}</td><td>${esc(t.tag||'')}</td></tr>`).join('')
      ||'<tr><td colspan="6" class="mut">Tokyo 守护进程已启动，正在等待首个合格信号触发</td></tr>';
    const pol=String(d.policy?.policySha256||'').slice(0,8)||'—';
    const slBadge=d.policy?.snapshot?.slPolicyMode==='structural_auto_lev'?' · 🛡️C1自选杠杆':'';
    const auditWarn=run.auditFailed?` · ⚠️ 核验失败 ${run.auditFailed} 笔`:'';
    const lastBarTxt=fin(run.lastAuditedBarEnd)?` · 闭线至 ${new Date(run.lastAuditedBarEnd).toISOString().slice(11,16)} UTC`:'';
    return `<details class="card" id="dcDaemonShadow" open style="margin-top:10px;padding:10px 13px">`+
      `<summary><b>🛰️ Tokyo 24h 自动影子收集（纯模拟）</b> · 更新于 ${fmtAgo(d.updatedAt)} · 已跑 ${run.runsTotal||1} 轮 · 主账本已结 ${ms.verifiedCnt||0} / 活跃 ${ms.activeCnt||0} · 2.1 对照 ${s21.total||0} 笔</summary>`+
      `<div class="row" style="justify-content:space-between;align-items:center;margin:8px 0;gap:8px;flex-wrap:wrap">`+
        `<span class="mut" style="font-size:11.5px">时间 ${esc((d.updatedAtIso||'').replace('T',' ').slice(0,16))} UTC · 政策 <code>${esc(pol)}</code>${slBadge} · 本轮扫描 ${run.scanned||0} 币 / 失败 ${run.failed||0} / 合格 ${run.plansFound||0} · 主账本胜率 ${fmt(msWinRate,'%')} / PF ${fmt(ms.usdPf)} / 策略 ${fin(ms.strategyTotR)?(ms.strategyTotR>=0?'+':'')+ms.strategyTotR.toFixed(2)+'R':'—'}${lastBarTxt}${auditWarn}${run.err?` · ⚠️ ${esc(run.err)}`:''}</span>`+
        `<button type="button" class="btn mini" id="dcRefreshDaemon" ${DECIDE.daemonSnapLoading?'disabled':''}>↻ 刷新远程进度</button>`+
      `</div>`+
      `<div style="overflow-x:auto"><table class="tbl"><thead><tr><th>Tokyo 2.1 对照队列</th><th>已结</th><th>净胜率</th><th>均期望</th><th>PF</th><th>最大回撤</th></tr></thead><tbody>${armRows}</tbody></table></div>`+
      `<div style="overflow-x:auto;margin-top:8px"><table class="tbl"><thead><tr><th>近期主账本</th><th>方向</th><th>状态</th><th>入场</th><th>净R</th><th>战法</th></tr></thead><tbody>${recent}</tbody></table></div>`+
    `</details>`;
  }
  function renderStudy21Card(){
    if(typeof Study21==='undefined')return '';
    /* 与主账本、自我纠错体检、导出严格共用同一次 resolveLedgerView 选源，消除自动选源分裂 */
    const lv=resolveLedgerView(ledgerSummary());
    const localS=Study21.summarize(DECIDE.study21,Date.now(),currentPolicySha256(),DECIDE.freezeEpoch);
    const remoteS=DECIDE.daemonSnap?.study21Summary||null;
    const useRemote=!!lv.isTokyo;
    const s=useRemote?(hydrateStudy21Summary(remoteS)||{total:0,active:0,arms:{},health:[],paired:null}):localS;
    const arms=s.arms||{};
    const healthArr=Array.isArray(s.health)?s.health:[];
    const fmt=(v,u='')=>fin(v)?v.toFixed(u==='%'?1:2)+u:'—';
    const fmtPf=a=>(a&&(a.pf===Infinity||a.pf==='Infinity'||a.pfInfinite===true))?'∞':fmt(a?.pf);
    const rows=[['base72','2.0 基准 72%/48h'],['base50','退出对照 50%/24h'],['sel72','2.1 精选 72%/48h'],['sel50','2.1 精选 50%/24h']].map(([k,n])=>{const a=arms[k]||{n:0,dd:0};return `<tr><td>${n}</td><td>${a.n||0}</td><td>${fmt(a.win,'%')}</td><td>${fmt(a.ev,'R')}</td><td>${fmtPf(a)}</td><td>${fmt(a.dd,'R')}</td></tr>`}).join('');
    const health=healthArr.length?healthArr.map(h=>`<tr><td>${esc(h.tag||'未命名')}</td><td>${h.all?.n||0}</td><td>${fmt(h.all?.win,'%')}</td><td>${fmt(h.all?.ev,'R')}</td><td>${fmtPf(h.all)}</td><td>${h.all?.streak||0}</td><td>${fmt(h.d30?.win,'%')}</td><td>${esc(h.status||'')}</td></tr>`).join(''):'<tr><td colspan="8" class="mut">当前政策尚未积累 2.1 已结对照样本（目标前向 ≥100 笔再评估）</td></tr>';
    const srcTag=useRemote?` <span class="dc-setup-tag" style="margin:0 0 0 4px;border-color:rgba(46,189,133,.5);color:var(--up);font-size:11px">🛰️ Tokyo 24h</span>`:'';
    const pb=s.paired?.base;
    const pairedNote=(pb&&pb.n>0)?`配对基线 ${pb.n} 对（未匹配 base72:${pb.unmatchedA||0}/base50:${pb.unmatchedB||0}；配对均值 ${fmt(pb.base72?.ev,'R')} vs ${fmt(pb.base50?.ev,'R')}；TP1比例与持有期同时变化，不可单归因于分仓）。`:'';
    const missingRemoteNote=(useRemote&&!remoteS)?'（Tokyo 快照暂未包含 2.1 对照摘要）':'';
    return `<details class="card" id="dcStudy21" open style="margin-top:10px;padding:10px 13px"><summary><b>2.1 双组对照与策略健康度</b>${srcTag} · 已录 ${s.total||0} 笔（活跃 ${s.active||0}）</summary>`+
      `<p class="mut" style="margin:6px 0 8px;font-size:11.5px">${useRemote?`已与主账本统一使用 Tokyo 24h 数据源${missingRemoteNote}（可在上方「模拟账本 · 前向验证」切回本机浏览器账本）；`:'仅记录波段加密同源已闭线前向影子对照；'}核心指标以策略 R 统计（非账户实盘美元）；${pairedNote}7个月 1h 代理回放（214天/1321笔）均值为负，实效待独立前向样本验证。</p>`+
      `<div style="overflow-x:auto"><table class="tbl"><thead><tr><th>对照队列</th><th>已结</th><th>净胜率</th><th>均期望</th><th>PF</th><th>最大回撤</th></tr></thead><tbody>${rows}</tbody></table></div>`+
      `<div style="overflow-x:auto;margin-top:8px"><table class="tbl"><thead><tr><th>战法</th><th>已结</th><th>净胜率</th><th>均期望</th><th>PF</th><th>连亏</th><th>近30天</th><th>状态</th></tr></thead><tbody>${health}</tbody></table></div></details>`;
  }
  function renderLedgerSection(localSum){
    const lv=resolveLedgerView(localSum);
    const lgSum=lv.sum;
    const rows=lv.rows;
    const wrTxt=lgSum.wr!=null?lgSum.wr.toFixed(0)+'%':'—';
    const usdPfTxt=lgSum.usdPf!=null?lgSum.usdPf.toFixed(2):'—';
    const totUsdCls=lgSum.totUsd>0?'up':(lgSum.totUsd<0?'down':'');
    const stratRTxt=lgSum.verifiedCnt?`${lgSum.strategyTotR>=0?'+':''}${lgSum.strategyTotR.toFixed(2)}R`:'—';
    const tdCls=lgSum.todayR>0?'up':(lgSum.todayR<0?'down':'');
    const curVerCnt=lgSum.currentCohortVerifiedCnt||0;
    const otherVerCnt=Math.max(0,(lgSum.verifiedCnt||0)-curVerCnt);

    const autoMode=DECIDE.autoTrackMode||'bucket_cap';
    const srcBadge=lv.isTokyo
      ?`<span class="dc-setup-tag" style="margin:0 0 0 6px;border-color:rgba(46,189,133,.55);color:var(--up);font-size:11px">🛰️ Tokyo 24h · 已跑 ${lv.daemon.runsTotal} 轮</span>`
      :'';
    const autoBadge=lv.isTokyo?'':(autoMode==='all_signals'
      ?`<span class="dc-setup-tag" style="margin:0 0 0 6px;border-color:rgba(46,189,133,.5);color:var(--up);font-size:11px">⚡ 策略单全自动入账${DECIDE.lastAutoAdded?` (+${DECIDE.lastAutoAdded})`:''}</span>`
      :(autoMode==='bucket_cap'
        ?`<span class="dc-setup-tag" style="margin:0 0 0 6px;border-color:rgba(240,185,11,.5);color:var(--acc);font-size:11px">⚖️ 同因子限1单自动入账${DECIDE.lastAutoAdded?` (+${DECIDE.lastAutoAdded})`:''}</span>`
        :`<span class="dc-setup-tag" style="margin:0 0 0 6px;font-size:11px">⏸ 仅手动入账</span>`));

    const cohortStrip=(lgSum.cohorts&&lgSum.cohorts.length)
      ?`<div class="row" style="gap:6px;flex-wrap:wrap;margin:0 2px 7px;font-size:11px">`+
         `<span class="mut">队列分组(Cohort隔离)：</span>`+
         lgSum.cohorts.slice(0,6).map(cg=>{
           const pfS=cg.usdPf!=null?cg.usdPf.toFixed(2):'—';
           const retS=cg.marginReturnPct!=null?` · 本金${cg.marginReturnPct>=0?'+':''}${cg.marginReturnPct.toFixed(1)}%`:'';
           return `<span class="dc-setup-tag" style="margin:0;font-size:11px;${cg.isCurrentPolicy?'border-color:rgba(46,189,133,.5);color:var(--up)':(cg.isLegacy?'opacity:.78':'')}">${cg.isCurrentPolicy?'当前政策 · ':''}${esc(cg.label)}: ${cg.verifiedCnt}笔 · ${cg.totUsd>=0?'+$':'-$'}${Math.abs(Math.round(cg.totUsd))} · 美元PF ${pfS} · 策略${cg.strategyTotR>=0?'+':''}${cg.strategyTotR.toFixed(2)}R${retS}</span>`;
         }).join('')+
       `</div>`
      :'';

    const srcSwitchHtml=lv.tokyoAvailable
      ?`<div class="row" style="gap:6px;align-items:center"><span class="mut" style="font-size:11.5px">前向数据源：</span>`+
         `<div class="seg">`+
           `<button type="button" data-dc-lsrc="tokyo" class="${lv.isTokyo?'on':''}" title="使用 Tokyo 24h 无人值守连续跑出的纯模拟前向主账本与自我纠错体检">🛰️ Tokyo 24h (${lv.tokyoCount}笔)</button>`+
           `<button type="button" data-dc-lsrc="local" class="${!lv.isTokyo?'on':''}" title="查看当前浏览器本地 localStorage 模拟账本">💻 本机账本 (${lv.localCount}笔)</button>`+
         `</div>`+
       `</div>`
      :'';

    let h=`<details class="card dc-ledger" ${DECIDE.ledgerOpen?'open':''} id="dcLedgerFold">`+
      `<summary class="dc-ledger-sum">`+
        `<span>📋 <b>模拟账本 · 前向验证</b>${srcBadge}${autoBadge} <small class="mut">（${lv.isTokyo?'Tokyo 24h 远程OHLC模拟记录，非交易所成交':'本地OHLC模拟记录，非交易所成交'}）</small></span>`+
        `<span class="dc-ledger-kpis">`+
          `<span>当前政策 <b>${Math.min(30,curVerCnt)}/30笔</b>${otherVerCnt?` (另含历史/异模式${otherVerCnt}笔不混算)`:''}${lgSum.archivedCnt?` · 归档${lgSum.archivedCnt}笔`:''}${lgSum.legacyCnt?` · ${lgSum.legacyCnt}笔未核验`:''}</span>`+
          `<span>进行中 <b>${lgSum.activeCnt}</b></span>`+
          (lgSum.limitFillRate!=null?`<span>挂单兑现 <b>${lgSum.limitFillRate.toFixed(0)}%</b> (${lgSum.limitFilledCnt}/${lgSum.limitResolvedCnt}${lgSum.limitPendingCnt?` · 待决${lgSum.limitPendingCnt}`:''})</span>`:(lgSum.limitPendingCnt?`<span>挂单待成交 <b>${lgSum.limitPendingCnt}</b></span>`:''))+
          `<span>路径胜率 <b>${wrTxt}</b></span>`+
          `<span>美元PF <b>${usdPfTxt}</b></span>`+
          `<span>美元累计 <b class="${totUsdCls}">${lgSum.totUsd>=0?'+$':'-$'}${Math.abs(Math.round(lgSum.totUsd))}</b> <small class="mut">(策略净R ${stratRTxt}${lgSum.marginReturnPct!=null?` · 本金${lgSum.marginReturnPct>=0?'+':''}${lgSum.marginReturnPct.toFixed(1)}%`:''})</small></span>`+
          `<span>今日 <b class="${tdCls}">${lgSum.todayR>=0?'+':''}${lgSum.todayR.toFixed(2)}R</b> / 红线 -${DECIDE.dailyStopR}R</span>`+
        `</span>`+
      `</summary>`+
      `<div style="margin-top:9px">`+
      cohortStrip+
      `<div class="row" style="justify-content:space-between;gap:8px;margin:0 2px 7px;flex-wrap:wrap;align-items:center">`+
        srcSwitchHtml+
        (lv.isTokyo
          ?`<span class="mut" style="font-size:11px">政策指纹 <code>${esc((lgSum.currentPolicySha256||'').slice(0,10))}</code> · Tokyo 24h 只读镜像（${esc((lv.daemon.updatedAtIso||'').replace('T',' ').slice(0,16))} UTC） · ${lv.daemon.windowMeta?.mainTruncated?`窗口明细 ${lv.daemon.records.length}/${lv.daemon.windowMeta.mainTotal} 笔（汇总与纠错体检为全量）`:`含 ${lv.daemon.records.length} 笔明细与全量自我纠错体检`}</span>`
          :`<div class="row" style="gap:6px;align-items:center"><span class="mut" style="font-size:11.5px">策略单自动入账：</span>`+
            `<div class="seg">`+
              `<button type="button" data-dc-at="all_signals" class="${autoMode==='all_signals'?'on':''}" title="所有合格策略提示单自动加入影子账本（同币持仓自动去重）">⚡ 全部策略单</button>`+
              `<button type="button" data-dc-at="bucket_cap" class="${autoMode==='bucket_cap'?'on':''}" title="仅 S 级或首选主战单自动入账，且同宏观因子每方向最多 1 笔并发">⚖️ 同因子限1单</button>`+
              `<button type="button" data-dc-at="off" class="${autoMode==='off'?'on':''}" title="关闭自动入账，改为点击卡片手动加入盯盘">⏸ 仅手动</button>`+
            `</div>`+
          `</div>`+
          `<span class="mut" style="font-size:11px">政策指纹 <code>${esc((lgSum.currentPolicySha256||'').slice(0,10))}</code> · 活跃单 100% 保留 · 研究队列 ${DECIDE.researchEvents.length}/${MAX_RESEARCH_EVENTS} · 归档 ${lgSum.archivedCnt||0}/${MAX_ARCHIVED_LEDGER}</span>`)+
      `</div>`;

    if(!rows.length){
      h+=`<div class="row" style="justify-content:space-between;padding:6px 2px;gap:8px;align-items:center">`+
        `<span class="mut">当前主表暂无活跃或近期记录。符合条件的信号会自动入账，仅按完整已收盘 5m K 线顺序核验。</span>`+
        ((lgSum.archivedCnt||DECIDE.researchEvents.length)?`<button type="button" class="btn mini" id="dcExportLedger" title="导出完整账本、Cohort 汇总与研究 eligible 队列 JSON">📥 导出完整账本</button>`:'')+
      `</div>`;
    }else{
      const closedAsc=lv.closedAsc;
      let eqSvg='';
      if(closedAsc.length>=1){
        const pts=[0];let acc=0;
        for(const ct of closedAsc){acc+=lgSum.mixedUnits?tradePnlUsd(ct):(ct.realizedR*ledgerRiskScale(ct));pts.push(acc)}
        const mn=Math.min(0,...pts),mx=Math.max(lgSum.mixedUnits?10:0.5,...pts),span=Math.max(lgSum.mixedUnits?10:0.5,mx-mn);
        const W=220,H=34;
        const poly=pts.map((v,i)=>`${(i/(Math.max(1,pts.length-1))*W).toFixed(1)},${(H-4-((v-mn)/span)*(H-8)).toFixed(1)}`).join(' ');
        const y0=(H-4-((0-mn)/span)*(H-8)).toFixed(1);
        eqSvg=`<svg width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" style="background:#0d121c;border:1px solid var(--line);border-radius:6px;flex:none" title="${lgSum.mixedUnits?'跨模式已结美元累计 PnL 曲线（已按共同美元单位隔离）':'已结实盘累计净R资金曲线（含归档库已核验记录）'}">`+
          `<line x1="0" y1="${y0}" x2="${W}" y2="${y0}" stroke="rgba(139,148,169,.28)" stroke-dasharray="3 3"/>`+
          `<polyline fill="none" stroke="${acc>=0?'var(--up)':'var(--down)'}" stroke-width="2" points="${poly}"/>`+
        `</svg>`;
      }
      h+=`<div class="row" style="justify-content:space-between;margin-bottom:6px;align-items:center">`+
        `<div class="row" style="gap:8px;align-items:center">${eqSvg}<span class="mut">达 TP1 按「平${Math.round(TP1_WEIGHT*100)}% + 余${Math.round(REM_WEIGHT*100)}%推保本」高胜率规则核算净 R</span></div>`+
        `<div class="row" style="gap:6px">`+
          (lv.isTokyo
            ?`<button type="button" class="btn mini" id="dcRefreshDaemonTop" ${DECIDE.daemonSnapLoading?'disabled':''}>↻ 刷新 Tokyo 快照</button>`+
             `<button type="button" class="btn mini" id="dcExportLedger" title="导出 Tokyo 24h 影子主账本、2.1 对照与自我纠错复盘包 JSON">📥 导出 Tokyo 账本</button>`
            :`<button type="button" class="btn mini" id="dcAuditNow" ${DECIDE.auditing?'disabled':''}>↻ 立即核验K线盈亏</button>`+
             `<button type="button" class="btn mini" id="dcExportLedger" title="导出活跃单 + 主表完结单 + 本地归档库完整 JSON">📥 导出完整账本</button>`+
             `<button type="button" class="btn mini" id="dcClearClosed">清理已结单</button>`+
             `<button type="button" class="btn mini" id="dcResetAll" style="opacity:.85" title="清空主表与归档库旧账本，按当前规则重新累计战绩">🧹 重置账本</button>`)+
        `</div>`+
      `</div>`+
      `<div class="tblwrap"><table class="tbl">`+
        `<thead><tr><th>标的/方向</th><th>状态</th><th>入场/现价</th><th>止损/目标</th><th>浮动/已结R</th><th>风控备注</th><th>${lv.isTokyo?'来源':'操作'}</th></tr></thead><tbody>`;
      for(const t of rows){
        const ref=t.entry;
        const stMap={
          pending:['⏳ 待回踩成交','mut'],
          open:[t.hitTp1?'🛡️ 已达TP1(保本持仓)':'🟢 持仓盯盘中','up'],
          tp2_win:['🏆 TP1+TP2全胜','up'],
          be_win:['⚖️ TP1预计+保本赢','up'],
          sl_loss:['🛑 止损离场','down'],
          time_exit:['⏱️ 时间止损平仓','mut'],
          cancelled:['⚪ 踏空自动撤单','mut'],
          quarantined:['🔒 已手动隔离','mut']
        };
        const isTimeoutCancel=t.status==='cancelled'&&/超时/.test(String(t.note||''))&&!/TP1|踏空/.test(String(t.note||''));
        const [stTxt,stCls]=isTimeoutCancel?['⚪ 超时自动撤单','mut']:(stMap[t.status]||[esc(t.status),'mut']);
        const rRaw=(t.status==='open')?t.floatR:t.realizedR;
        const rVal=(fin(rRaw))?(rRaw*ledgerRiskScale(t)):null;
        const usdVal=(fin(t.pnlUsd)&&t.status!=='open'&&t.status!=='pending')?t.pnlUsd:((fin(rRaw))?(rRaw*tradeUnitRiskUsd(t)):null);
        const isFixedRec=t.sizingMode==='fixed_margin'&&fin(t.marginUsd)&&t.marginUsd>0;
        const rStr=usdVal!=null
          ?(isFixedRec
            ?`${usdVal>=0?'+$':'-$'}${Math.abs(Math.round(usdVal))} (${(usdVal/t.marginUsd*100)>=0?'+':''}${(usdVal/t.marginUsd*100).toFixed(1)}%)`
            :`${rVal>=0?'+':''}${Number(rVal).toFixed(2)}R (${usdVal>=0?'+$':'-$'}${Math.abs(Math.round(usdVal))})`)
          :'—';
        const rCls=rVal>0?'up':(rVal<0?'down':'mut');
        const canQuarantine=!lv.isTokyo&&(t.status==='open'||t.status==='pending')&&(t.auditError||t.replayVersion!==1);
        h+=`<tr>`+
          `<td><b>${esc(t.base)}</b> <span class="${t.side==='long'?'up':'down'}">${t.side==='long'?'多':'空'}</span> <small class="mut">${t.leverage||10}x ${t.execMode==='market'?'市':'限'}</small></td>`+
          `<td class="${stCls}"><b>${stTxt}</b>${t.auditError?`<br><small class="down" title="${esc(t.auditError)}">待重验</small>`:''}</td>`+
          `<td>${fmtScale(t.entry,ref)} / <span class="mut">${t.lastPx?fmtScale(t.lastPx,ref):'—'}</span></td>`+
          `<td><span class="down">${fmtScale(t.sl,ref)}</span> / <span class="up">${fmtScale(t.tp1,ref)}</span></td>`+
          `<td class="${rCls}"><b>${rStr}</b></td>`+
          `<td class="mut" style="max-width:210px;overflow:hidden;text-overflow:ellipsis">${esc(t.note||'')}</td>`+
          `<td>${lv.isTokyo?'<span class="mut" style="font-size:11px">Tokyo</span>':`<div class="row" style="gap:4px">${canQuarantine?`<button type="button" class="btn mini" data-lg-quar="${esc(t.id)}" style="padding:2px 6px;font-size:11px" title="手动归档隔离不可重建异常单，释放槽位">隔离</button>`:''}<button type="button" class="btn mini" data-lg-del="${esc(t.id)}" style="padding:2px 7px;font-size:11px">移除</button></div>`}</td>`+
        `</tr>`;
      }
      h+=`</tbody></table></div>`;
    }
    const srCore=typeof LedgerSelfReview!=='undefined'?LedgerSelfReview:(root&&root.LedgerSelfReview?root.LedgerSelfReview:null);
    if(srCore&&typeof srCore.buildPanelHtml==='function'){
      h+=srCore.buildPanelHtml(getSelfReviewAnalysis(lv.isTokyo?'tokyo':'local'));
    }
    h+=`</div></details>`;
    return h;
  }

  function decideRender(){
    const host=$('#decideHost');if(!host)return;
    const rc=DECIDE.regime.crypto,rs=DECIDE.regime.stock;
    const lgSum=ledgerSummary();

    const allFiltered=DECIDE.plans.filter(p=>{
      if(DECIDE.sideFilter==='s_tier')return p.tier==='S';
      if(DECIDE.sideFilter==='focus21')return !!p.study21?.selected;
      if(DECIDE.sideFilter==='long')return p.side==='long';
      if(DECIDE.sideFilter==='short')return p.side==='short';
      if(DECIDE.sideFilter==='market')return p.execMode==='market';
      return true;
    });
    const shown=DECIDE.showAll?allFiltered:allFiltered.slice(0,8);
    const hiddenMore=Math.max(0,allFiltered.length-shown.length);

    const cntS=DECIDE.plans.filter(p=>p.tier==='S').length;
    const cnt21=DECIDE.plans.filter(p=>p.study21?.selected).length;
    const cntLong=DECIDE.plans.filter(p=>p.side==='long').length;
    const cntShort=DECIDE.plans.filter(p=>p.side==='short').length;
    const cntMkt=DECIDE.plans.filter(p=>p.execMode==='market').length;
    const upStr=DECIDE.updatedAt?new Date(DECIDE.updatedAt).toTimeString().slice(0,8):'待扫描';
    const isFixedMode=DECIDE.sizingMode!=='risk_budget';
    const levNow=clampLev(DECIDE.orderLev);
    const fmUi=fixedMarginRiskBudget();
    const fixedNotional=fmUi?fmUi.notional:Math.max(10,parseFloat(DECIDE.accountUsd)||500)*levNow;
    const fixedMaxLoss=fmUi?fmUi.maxLossUsd:(parseFloat(DECIDE.maxLossUsd)||100);
    const uiCostFrac=(Math.max(0,DECIDE.feePct||0.08)/100+0.0002);
    const fixedMaxStopPctUi=effectiveMaxStopPct(DECIDE.style==='swing',DECIDE.scope==='stock',uiCostFrac)*100;
    const liqDistUiPct=(Math.max(0.01,(1/levNow)-0.008)*100).toFixed(1);
    const baseStopCapUiPct=(Math.min(DECIDE.style==='swing'?(DECIDE.scope==='stock'?0.060:0.070):(DECIDE.scope==='stock'?0.040:0.048),Math.max(0.015,(1/levNow)-0.022))*100).toFixed(1);
    const levSegHtml=`<div class="seg" style="margin:0 1px" title="一键切换杠杆倍数（3x / 5x / 10x）并按新止损容忍空间重新扫描">`+
      [3,5,10].map(lv=>`<button type="button" data-dc-lv="${lv}" class="${levNow===lv?'on':''}" style="padding:4px 7px;font-size:12px">${lv}x</button>`).join('')+
      `</div>`+
      `<input id="dcLev" type="number" min="1" max="20" step="1" value="${levNow}" style="width:46px;padding:5px 6px;font-size:13px;border-color:rgba(240,185,11,.6);color:var(--acc);font-weight:700;text-align:center" title="自定义杠杆倍数（1x~20x，修改后自动重扫）">`+
      `<span class="mut" style="font-weight:700;color:var(--acc)">x</span>`;
    const riskPctOfAcct=(DECIDE.riskUsd/Math.max(100,DECIDE.accountUsd))*100;

    let html='';
    if(lgSum.circuitTripped){
      html+=`<div class="banner on err" style="margin-bottom:9px;font-weight:600">单日影子回撤提示：今日已核验记录累计 ${lgSum.todayR.toFixed(2)}R，触及 -${DECIDE.dailyStopR}R 阈值。此提示只来自本地影子账本，不是交易所账户的熔断或下单锁。</div>`;
    }
    if(DECIDE.storageErr){
      html+=`<div class="banner on warn" style="margin-bottom:9px">⚠️ ${esc(DECIDE.storageErr)}</div>`;
    }
    if(DECIDE.cfStorageErr){
      html+=`<div class="banner on warn" style="margin-bottom:9px">⚠️ ${esc(DECIDE.cfStorageErr)}</div>`;
    }
    if(DECIDE.plansStale&&DECIDE.plans.length){
      html+=`<div class="banner on warn" style="margin-bottom:9px">⚠️ 杠杆或风控设置已变更，下方旧候选计划已失效（统一入账门已禁止直接入账），请点击「↻ 重新扫描验真」按最新政策重新生成。</div>`;
    }
    if(!isFixedMode&&riskPctOfAcct>=5){
      html+=`<div class="banner on err" style="margin-bottom:9px;font-weight:600">🚨 高风险定损警告：当前单笔定损 ($${DECIDE.riskUsd}) 占账户本金 ($${DECIDE.accountUsd}) 高达 <b>${riskPctOfAcct.toFixed(1)}%</b>！连损 3~5 笔即触发大幅回撤，强烈建议立即调回 <b>1%～2%</b>（约 $${Math.round(DECIDE.accountUsd*0.01)}～$${Math.round(DECIDE.accountUsd*0.02)}）。</div>`;
    }else if(!isFixedMode&&riskPctOfAcct>2.5){
      html+=`<div class="banner on warn" style="margin-bottom:9px">⚠️ 仓位风险提示：你当前单笔定损 ($${DECIDE.riskUsd}) 占账户本金 ($${DECIDE.accountUsd}) 高达 <b>${riskPctOfAcct.toFixed(1)}%</b>！长期稳定复利强烈建议将单笔定损调至本金的 <b>1%～2%</b>（约 $${Math.round(DECIDE.accountUsd*0.01)}～$${Math.round(DECIDE.accountUsd*0.02)}）。</div>`;
    }

    html+=`<div class="dc-regime-grid">`+
      `<div class="dc-regcard">`+
        `<div class="row" style="justify-content:space-between"><span>加密市场风向标与护盾</span><b>BTC <em class="${clsP(rc?.btcChg)}">${rc?pct(rc.btcChg):'—'}</em> · ETH <em class="${clsP(rc?.ethChg)}">${rc?pct(rc.ethChg):'—'}</em></b></div>`+
        `<p>${esc(rc?.label||'正在读取大盘状态与主动买卖订单流…')}</p>`+
      `</div>`+
      `<div class="dc-regcard">`+
        `<div class="row" style="justify-content:space-between"><span>币安股票合约风向标</span><b>SPY <em class="${clsP(rs?.spyChg)}">${rs?pct(rs.spyChg):'—'}</em> · QQQ <em class="${clsP(rs?.qqqChg)}">${rs?pct(rs.qqqChg):'—'}</em></b></div>`+
        `<p>${esc(rs?.session?.badge||'')} · ${esc(rs?.label||'正在读取美股时段与流动性…')}</p>`+
      `</div>`+
    `</div>`;

    const evView=resolveLedgerView(lgSum);
    const evCurCnt=evView.sum.currentCohortVerifiedCnt||0;
    const evActiveCnt=evView.sum.activeCnt||0;
    const evPrefix=evView.isTokyo?`Tokyo 24h · `:'';
    html+=`<div class="dc-evidence"><button type="button" id="goReview">影子验证 ${evCurCnt}/30 ›</button><span>${evPrefix}模拟跟踪 ${evActiveCnt} 笔 · ${evCurCnt<30?'未完成前向验证':'仍需独立核验'}</span></div>`;

    html+=`<div class="card dc-controls" style="padding:10px 12px">`+
      `<div class="row" style="gap:6px;margin-bottom:8px">`+
        `<div class="seg">`+
          `<button type="button" data-dc-st="swing" class="${DECIDE.style==='swing'?'on':''}" title="4h+1h 闭线结构与历史模拟筛选；前向表现以影子账本为准">波段 · 4h+1h</button>`+
          `<button type="button" data-dc-st="intraday" class="${DECIDE.style==='intraday'?'on':''}" title="1h+15m 多战法共振（逆4H自动0.5R半仓护盾），仅加密永续">日内 · 1h+15m</button>`+
        `</div>`+
        `<div class="seg">`+
          `<button type="button" data-dc-sc="all" class="${DECIDE.scope==='all'?'on':''}">全市场</button>`+
          `<button type="button" data-dc-sc="crypto" class="${DECIDE.scope==='crypto'?'on':''}">仅加密</button>`+
          `<button type="button" data-dc-sc="stock" class="${DECIDE.scope==='stock'?'on':''}">仅股票</button>`+
        `</div>`+
        `<button type="button" class="btn mini pri" id="dcRefreshBtn" ${DECIDE.loading?'disabled':''}>↻ 重新扫描验真</button>`+
        `<button type="button" class="btn mini${DECIDE.autoRefresh?' pri':''}" id="dcAutoBtn">${DECIDE.autoRefresh?'⏱ 90s自动刷新中':'⏱ 自动刷新'}</button>`+
      `</div>`+
      `<div class="row" style="gap:8px;justify-content:space-between">`+
        `<div class="seg" ${DECIDE.plans.length?'':'hidden'}>`+
          `<button type="button" data-dc-sd="all" class="${DECIDE.sideFilter==='all'?'on':''}">全部合格 (${DECIDE.plans.length})</button>`+
          `<button type="button" data-dc-sd="focus21" class="${DECIDE.sideFilter==='focus21'?'on':''}">2.1 精选 (${cnt21})</button>`+
          `<button type="button" data-dc-sd="s_tier" class="${DECIDE.sideFilter==='s_tier'?'on':''}">S 级 (${cntS})</button>`+
          `<button type="button" data-dc-sd="market" class="${DECIDE.sideFilter==='market'?'on':''}">现价计划 (${cntMkt})</button>`+
          `<button type="button" data-dc-sd="long" class="${DECIDE.sideFilter==='long'?'on':''}">🟢 做多 (${cntLong})</button>`+
          `<button type="button" data-dc-sd="short" class="${DECIDE.sideFilter==='short'?'on':''}">🔴 做空 (${cntShort})</button>`+
        `</div>`+
        `<details id="dcRiskSettings" ${$('#dcRiskSettings')?.open?'open':''}><summary>风险设置 · ${isFixedMode?(DECIDE.slPolicyMode==='structural_auto_lev'?'结构优先 ≤':'等额 ')+levNow+'x':'以损定仓'} · 计划预算 $${isFixedMode?fixedMaxLoss:DECIDE.riskUsd} / 笔</summary>`+
        `<div class="row" style="gap:5px;flex-wrap:wrap">`+
          `<div class="seg" style="margin-right:2px">`+
            `<button type="button" data-dc-sm="fixed_margin" class="${isFixedMode?'on':''}" title="每笔建议统一用同等本金 × ${levNow}x 杠杆开仓，直观对照每单真实盈亏与胜率">等额×${levNow}x</button>`+
            `<button type="button" data-dc-sm="risk_budget" class="${!isFixedMode?'on':''}" title="按单笔固定止损金额反推名义仓位">以损定仓</button>`+
          `</div>`+
          `<span style="display:inline-flex;align-items:center;gap:5px;white-space:nowrap"><span class="mut">${isFixedMode?'每笔本金':'账户本金'}</span>`+
          `<input id="dcAcctUsd" type="number" min="${isFixedMode?10:100}" step="${isFixedMode?100:500}" value="${DECIDE.accountUsd}" style="width:74px;padding:5px 7px;font-size:13px" title="${isFixedMode?`每笔订单固定投入的保证金金额，统一乘以 ${levNow}x 杠杆核算开仓与收益`:'用于限制最大杠杆，防止窄止损算仓过大导致爆仓'}">`+
          (isFixedMode?`<span class="mut">U</span>`:'')+`</span>`+
          (isFixedMode
            ?`<div class="seg" style="margin:0 1px" title="对比两种止损政策：精准止损按所选固定杠杆压控价差；结构优先(C1)保留完整结构SL并反推允许杠杆">`+
               `<button type="button" data-dc-slm="precision_tight" class="${DECIDE.slPolicyMode!=='structural_auto_lev'?'on':''}" style="padding:4px 7px;font-size:11.5px">固定杠杆</button>`+
               `<button type="button" data-dc-slm="structural_auto_lev" class="${DECIDE.slPolicyMode==='structural_auto_lev'?'on':''}" style="padding:4px 7px;font-size:11.5px">结构优先</button>`+
             `</div>`+
             `<span class="mut">×</span>`+levSegHtml+
             `<span class="dc-setup-tag" style="margin:0;border-color:rgba(240,185,11,.6);color:var(--acc);font-weight:700" title="${DECIDE.slPolicyMode==='structural_auto_lev'?`结构优先(C1)模式：最高杠杆上限 ${levNow}x，每单保留完整结构 SL 后自动选择 ≤L_allowed 的杠杆档位`:`每张开单建议均按 $${DECIDE.accountUsd} 本金 × ${levNow}x 杠杆 = 固定 $${typeof fC==='function'?fC(fixedNotional):Math.round(fixedNotional)} 名义仓位核算真实盈亏与胜率`}">${DECIDE.slPolicyMode==='structural_auto_lev'?`上限${levNow}x`:`= $${typeof fC==='function'?fC(fixedNotional):Math.round(fixedNotional)}`}</span>`+
             `<span class="mut">· 止损上限</span>`+
             `<input id="dcMaxLossUsd" type="number" min="5" max="${Math.max(10,Math.round(DECIDE.accountUsd*0.9))}" step="10" value="${Math.round(fixedMaxLoss)}" style="width:62px;padding:5px 7px;font-size:13px;border-color:rgba(46,189,133,.55);color:var(--up);font-weight:700" title="计划最大止损预算（含费率+点差，非跳价市场保证）">`+
             `<span class="dc-setup-tag" style="margin:0;border-color:rgba(46,189,133,.45);color:var(--up);font-weight:600" title="${DECIDE.slPolicyMode==='structural_auto_lev'?`结构优先模式：完整保留结构 SL（≤${fixedMaxStopPctUi.toFixed(1)}%），按 L_allowed = $${Math.round(fixedMaxLoss)} / ($${DECIDE.accountUsd}×(SL+费)) 自动匹配杠杆`:`扣除双边费率与点差后，当前 ${levNow}x 杠杆下允许的最大止损价差约 ${fixedMaxStopPctUi.toFixed(2)}%，计划风险 <= $${Math.round(fixedMaxLoss)}`}">U (${DECIDE.slPolicyMode==='structural_auto_lev'?`结构≤${fixedMaxStopPctUi.toFixed(1)}%`:`精准≤${fixedMaxStopPctUi.toFixed(2)}%`})</span>`
            :`<span class="mut">U · 单笔定损</span>`+
             `<input id="dcRiskUsd" type="number" min="5" step="10" value="${DECIDE.riskUsd}" style="width:66px;padding:5px 7px;font-size:13px${riskPctOfAcct>=5?';border-color:rgba(246,70,93,.8);color:var(--dn)':(riskPctOfAcct>2.5?';border-color:rgba(240,185,11,.75);color:var(--acc)':'')}" title="建议设为账户本金的 1%~2%">`+
             `<span class="dc-setup-tag" style="margin:0;${riskPctOfAcct>=5?'border-color:rgba(246,70,93,.7);color:var(--dn);font-weight:700':(riskPctOfAcct>2.5?'border-color:rgba(240,185,11,.6);color:var(--acc)':'border-color:rgba(46,189,133,.4);color:var(--up)')}" title="单笔满额止损占账户总本金比例（建议 1%~2%）">${riskPctOfAcct.toFixed(1)}%本金</span>`+
             `<span class="mut">· 杠杆</span>`+levSegHtml+
             `<span class="dc-setup-tag" style="margin:0;border-color:rgba(240,185,11,.55);color:var(--acc);font-weight:700" title="全部开单建议统一基于交易所 ${levNow}x 杠杆核算保证金与 ROE，并硬控最大止损 <=${baseStopCapUiPct}% 位于 ${levNow}x 逐仓强平线（约${liqDistUiPct}%）内侧">⚡ ${levNow}x杠杆基准</span>`)+
          `<span class="mut">· ${upStr}${DECIDE.rejected?` (拦截低质/高滑点 ${DECIDE.rejected} 个${DECIDE.rejectedStopCap?`，超$${Math.round(fixedMaxLoss)}止损过滤 ${DECIDE.rejectedStopCap} 个`:''}${DECIDE.vetoedChop?`，回测否决 ${DECIDE.vetoedChop} 个`:''}${DECIDE.microVetoed?`，5m假承接拦截 ${DECIDE.microVetoed} 个`:''}${DECIDE.metaVetoed?`，LGB元标签拦截 ${DECIDE.metaVetoed} 个`:''})`:''}${DECIDE.microDelayed?` · 1m逆流转挂单 ${DECIDE.microDelayed} 个`:''}${DECIDE.stateBlocked?` · 高波/趋势门控 ${DECIDE.stateBlocked} 个`:''}</span>`+
        `</div><p class="mut">结构优先按失效位反推可用杠杆。预算包含估算交易成本，成交滑点、跳价和资金费可能使实际损失更高。</p></details>`+
      `</div>`+
      (DECIDE.loading?`<div class="pbar on" id="dcProgBar" style="margin-top:8px"><i></i></div><p class="mut" id="dcProgTxt" style="margin-top:4px"><span class="spin"></span> ${esc(DECIDE.progress.phase)}…</p>`:'')+
      (DECIDE.err?`<div class="banner on err" style="margin-top:8px">${esc(DECIDE.err)}</div>`:'')+
    `</div>`;
    if(DECIDE.style==='swing')html+=`<p class="mut" style="margin:6px 2px 0;font-size:11px">状态门控：1h高波/趋势效率高时暂停加密新开仓（回顾性规则，尚待前向验证）${DECIDE.stateBlocked?` · 本轮拦截 ${DECIDE.stateBlocked} 个`:''}。</p>`;

    if(!DECIDE.loading&&!shown.length){
      const incomplete=!!DECIDE.err||!DECIDE.scanned||DECIDE.failed>=DECIDE.scanned;
      const emptyTitle=DECIDE.plans.length?'当前筛选没有结果':incomplete?'数据不完整，暂时无法判断':'已评估的候选中暂无合格机会，继续等待';
      const reasons=[['超出止损预算',DECIDE.rejectedStopCap],['微观确认未通过',DECIDE.microVetoed],['市场状态限制',DECIDE.stateBlocked],['历史模拟未通过',DECIDE.vetoedChop]].filter(x=>x[1]>0).map(([k,n])=>`${k} ${n}`).join(' · ');
      html+=`<div class="card dc-wait" role="status"><b>${emptyTitle}</b>`+
        `<p>候选 ${DECIDE.scanned} · 合格 ${DECIDE.plans.length} · 未通过 ${DECIDE.rejected} · 评估失败 ${DECIDE.failed}</p>`+
        `<small>${DECIDE.plans.length?'切回「全部合格」查看其他计划':incomplete?'请检查行情源后重新扫描':reasons?'规则触发次数 · '+reasons:'闭线结构、成本与风险条件未同时满足'}</small></div>`;
    }else{
      html+=`<div class="dc-cards">`;
      shown.forEach((p,idx)=>{
        const isLong=p.side==='long',ref=p.entry;
        const sz=calcSizing(p);
        const lvCard=sz.leverage||levNow;
        const costFracCard=(p.costPct!=null?p.costPct:0.10)/100;
        const slUsdCard=Math.round(sz.effectiveRiskUsd);
        const tp1UsdCard=Math.round(Math.max(0,sz.notional*TP1_WEIGHT*(p.tp1Pct-costFracCard)));
        const tp2UsdCard=Math.round(Math.max(0,sz.notional*(TP1_WEIGHT*(p.tp1Pct-costFracCard)+REM_WEIGHT*(p.tp2Pct-costFracCard))));
        const distFromNow=(p.entry/p.close-1)*100;
        const badgeCls=isLong?(p.execMode==='market'?'dc-b-long':'dc-b-long-lim'):(p.execMode==='market'?'dc-b-short':'dc-b-short-lim');
        const badgeTxt=(isLong?'做多 LONG':'做空 SHORT')+' · '+(p.execMode==='market'?'现价计划':'⏳ 确认挂单');
        const tierBadge=p.tier==='S'?`<span class="dc-tier-s">S 级</span>`:`<span class="dc-tier-a">🎯 A级严选</span>`;
        const slotBadge=sz.sizingMode==='fixed_margin'
          ?(p.slotRank>0
            ?(p.indepLeader?`<span class="dc-slot-ok" title="右侧拐头/独立信号；当前为等额本金×${lvCard}x对照模式，统一按 $${Math.round(sz.margin10x)} × ${lvCard}x 核算收益与胜率">⚡ 右侧信号 · 等额${lvCard}x</span>`:`<span class="dc-slot-ok" title="当前为等额本金×${lvCard}x对照模式，每笔统一按 $${Math.round(sz.margin10x)} × ${lvCard}x = $${fC(sz.notional)} 名义仓位核算收益与胜率">✅ 等额 $${Math.round(sz.margin10x)}×${lvCard}x</span>`)
            :`<span class="dc-slot-sub" title="同宏观方向已有2张更高分单；当前仍按等额 $${Math.round(sz.margin10x)}×${lvCard}x 展示以方便统一对比收益">👀 同向备选 · 等额${lvCard}x</span>`)
          :(p.slotRank>0
            ?(p.indepLeader?`<span class="dc-slot-ok" title="右侧反转拐头（滞后4h均线尚未金叉）或独立宽止损龙头，已自动降为0.5R半仓并缩小实际杠杆控制波动回撤">⚡ 右侧/独立半仓 (0.5R)</span>`:(p.riskScale<1?`<span class="dc-slot-ok" title="与第1单属同一宏观Beta因子（如MSTR/COIN与加密币），已自动缩减至0.5R半仓防共振回撤">⚖️ 同因子半仓槽位 (0.5R)</span>`:`<span class="dc-slot-ok" title="独立宏观因子首选满额槽位 (1.0R)">✅ 主力满额槽位 (1.0R)</span>`))
            :`<span class="dc-slot-sub" title="同宏观方向已有2张更高分单，严禁叠加第3单">👀 同向备选观察</span>`);
        const mktTag=p.isStock?`<span class="bdg-sk">${esc(p.sectorName.replace(/^[^\s]+\s/,''))}</span>`:`<span class="dc-tag-crypto">加密永续</span>`;
        const enStr=fmtScale(p.entry,ref),slStr=fmtScale(p.sl,ref),tp1Str=fmtScale(p.tp1,ref),tp2Str=fmtScale(p.tp2,ref),curStr=fmtScale(p.close,ref);
        const trackedRec=DECIDE.ledger.find(t=>t.sym===p.sym&&isLiveActiveTrade(t))||null;
        const tracked=!!trackedRec;
        const wfTxt=p.wf&&p.wf.n>=2
          ?`滚动回测 ${p.wf.n}笔(胜率${p.wf.wr.toFixed(0)}%/均${p.wf.avgR>=0?'+':''}${p.wf.avgR.toFixed(2)}R)`
          :((p.wf&&p.wf.limN>=2&&fin(p.wf.limWr))?`限价回测 ${p.wf.limN}笔(胜率${p.wf.limWr.toFixed(0)}%/均${p.wf.limAvgR>=0?'+':''}${p.wf.limAvgR.toFixed(2)}R)`:`新结构首触发`);

        html+=`<article class="dc-card ${isLong?'is-long':'is-short'}${p.tier==='S'?' is-stier':''}">`+
          `<div class="dc-card-hd">`+
            `<div class="row" style="gap:6px">`+
              `<span class="dc-rank">#${idx+1}</span>`+
              `${tierBadge}`+
              `<span class="dc-dir-badge ${badgeCls}">${badgeTxt}</span>`+
              `<b class="dc-sym">${esc(p.base)}</b>`+
              `<span class="mut" style="font-size:12px">${esc(p.name!==p.base?p.name:'')}</span>`+
              `${mktTag}`+
              `<span class="dc-setup-tag">${esc(p.tag)}</span>`+
              (p.microFlow&&p.microFlow.badge?`<span class="dc-setup-tag" style="${p.microFlow.highConviction?'border-color:rgba(46,189,133,.5);color:var(--up)':((p.microFlow.delayedFromMarket||p.microFlow.grade==='watch_5m_limit')?'border-color:rgba(240,185,11,.55);color:var(--acc)':'')}" title="路线二：5m+1m 已收盘细粒度真实成交订单流评估">${esc(p.microFlow.badge)}</span>`:'')+
              (p.metaLabel&&p.metaLabel.badge?`<span class="dc-setup-tag" style="${p.metaLabel.grade==='high_conviction'?'border-color:rgba(46,189,133,.55);color:var(--up)':(p.metaLabel.halfRiskRecommend?'border-color:rgba(240,185,11,.55);color:var(--acc)':'')}" title="路线三：浅树单调约束 LightGBM 元标签开仓概率 vs L2 逻辑回归线性基线对照">${esc(p.metaLabel.badge)}</span>`:'')+
              `${slotBadge}`+
            `</div>`+
            `<div class="dc-score">`+
              (p.study21?`<span class="dc-setup-tag" title="实验分 ${p.study21.score}/100（非胜率） · 资金 ${esc(p.study21.behavior)} · ${esc(p.study21.estimate.confidence)}可信度(${p.study21.estimate.n}笔)">2.1 ${esc(p.study21.grade)} · ${esc(p.study21.state)}</span>`:'')+
              `<span class="dc-ev-pill" title="已取消收益保底；历史样本不足时为低可信度先验估算">期望 ${p.estExpR>=0?'+':''}${p.estExpR.toFixed(2)}R/笔</span>`+
              `评分 <b>${p.score}</b><small>/100</small>`+
            `</div>`+
          `</div>`+

          `<div class="dc-levels">`+
            `<div class="dc-lv entry" data-copy="${enStr}" title="点击复制入场价">`+
              `<span>📍 ${p.execMode==='market'?'建议入场价 (闭线确认可入)':'建议确认挂单 (严禁追单)'}</span>`+
              `<b>${enStr}</b>`+
              `<small>现价 ${curStr} (${p.execMode==='market'?'点差 '+p.spreadPct.toFixed(3)+'%':'距挂单 '+pct(distFromNow,2)})</small>`+
            `</div>`+
            `<div class="dc-lv sl" data-copy="${slStr}" title="点击复制计划止损价。跳空、滑点和资金费可能使损失超出预算。">`+
              `<span>计划止损 SL · ${lvCard}x</span>`+
              `<b>${slStr} <em>-${(p.stopPct*100).toFixed(2)}% (${lvCard}x -${(p.stopPct*lvCard*100).toFixed(0)}% · -$${slUsdCard})</em></b>`+
              `<small>${esc(p.slReason)}</small>`+
            `</div>`+
            `<div class="dc-lv tp1" data-copy="${tp1Str}" title="点击复制第一止盈价">`+
              `<span>🎯 止盈 TP1 (平${Math.round(TP1_WEIGHT*100)}%推保本)</span>`+
              `<b>${tp1Str} <em>+${(p.tp1Pct*100).toFixed(2)}% (${lvCard}x +${(p.tp1Pct*lvCard*100).toFixed(0)}% · 预计+$${tp1UsdCard})</em></b>`+
              `<small>${esc(p.tp1Src)} · 净${p.netRR1.toFixed(2)}R</small>`+
            `</div>`+
            `<div class="dc-lv tp2" data-copy="${tp2Str}" title="点击复制第二止盈价">`+
              `<span>🚀 止盈 TP2 (余${Math.round(REM_WEIGHT*100)}%博趋势)</span>`+
              `<b>${tp2Str} <em>+${(p.tp2Pct*100).toFixed(2)}% (${lvCard}x +${(p.tp2Pct*lvCard*100).toFixed(0)}% · 预计+$${tp2UsdCard})</em></b>`+
              `<small>${esc(p.tp2Src)} · 净${p.netRR2.toFixed(2)}R</small>`+
            `</div>`+
          `</div>`+

          `<div class="dc-sizing">`+
            (sz.sizingMode==='fixed_margin'
              ?`<span>💰 <b>固定等额 ${lvCard}x 开仓</b>（单笔本金 <b style="color:var(--acc)">$${fC(sz.margin10x)}</b> × <b>${lvCard}x</b>）：名义仓位 <b style="color:var(--acc)">$${fC(sz.notional)}</b>（约 <b>${fN(sz.qty,sz.qty>=10?1:4)}</b> ${esc(p.base)} · 计划风险 <b class="down">-$${slUsdCard}</b> · TP1预计 <b class="up">+$${tp1UsdCard}</b> · 触及TP2预计 <b class="up">+$${tp2UsdCard}</b> · ${lvCard}x逐仓强平≈<b>${fmtScale(sz.liqPrice,ref)}</b>）</span>`
              :`<span>💰 <b>${lvCard}x 杠杆算仓</b>（本金 $${fC(sz.acct)} · 实担风险 $${slUsdCard}）：<b>${lvCard}x 保证金 <em style="color:var(--acc);font-style:normal">$${fC(sz.margin10x)}</em></b> (${sz.marginPctOfAcct.toFixed(1)}%本金) → ${lvCard}x 名义开仓 <b style="color:var(--acc)">$${fC(sz.notional)}</b>（约 <b>${fN(sz.qty,sz.qty>=10?1:4)}</b> ${esc(p.base)} · 总敞口 ${sz.realLev.toFixed(2)}x · ${lvCard}x逐仓预估强平 <b>${fmtScale(sz.liqPrice,ref)}</b>${sz.capped?` · <em style="color:#ffd479;font-style:normal">已触发${sz.maxLev}x安全封顶</em>`:''}）</span>`)+
            `<span class="mut">CVD ${pct(p.cvd4Pct,1)}${p.microFlow&&fin(p.microFlow.tail3DeltaPct)?` · 5m尾Delta ${pct(p.microFlow.tail3DeltaPct,1)}`:''} · ADX ${p.adx.toFixed(0)}${fin(p.avwap)?` · AVWAP ${fmtScale(p.avwap,ref)}`:''}${fin(p.vpPoc)?` · POC ${fmtScale(p.vpPoc,ref)}`:''} · ${wfTxt}</span>`+
          `</div>`+

          `<details class="dc-why"><summary>交易依据 · ${esc(p.reasons[0]||p.tag)}</summary><ul class="dc-reasons">${p.reasons.slice(1).map(r=>`<li>${esc(r)}</li>`).join('')}</ul></details>`+
          `<div class="dc-foot">`+
            `<span class="dc-invalid">失效条件 · ${esc(p.invalidNote)}</span>`+
            `<div class="row" style="gap:6px;margin-left:auto">`+
              `<button type="button" class="btn mini${tracked?' on':''}" data-dc-track="${idx}">${tracked?(trackedRec.auto?'✓ 自动盯盘中':'✓ 盯盘中'):'📌 加入盯盘'}</button>`+
              `<button type="button" class="btn mini" data-dc-copy="${idx}">复制计划</button>`+
              `<button type="button" class="btn mini pri" data-dc-chart="${idx}">查看图表 ›</button>`+
              `<a class="btn mini" href="https://www.binance.com/zh-CN/futures/${encodeURIComponent(p.sym)}" target="_blank" rel="noopener" style="text-decoration:none">🔶 下单</a>`+
            `</div>`+
          `</div>`+
        `</article>`;
      });
      html+=`</div>`;
      if(hiddenMore>0||(DECIDE.showAll&&allFiltered.length>8)){
        html+=`<div style="text-align:center;margin-top:10px"><button type="button" class="btn mini" id="dcToggleMore">${DECIDE.showAll?'收起（仅显示前 8 张最高正期望决策单）':`展开其余 ${hiddenMore} 张合格候选单（共 ${allFiltered.length} 张）`}</button></div>`;
      }
    }

    html+=renderLedgerSection(lgSum)+renderDaemonShadowCard()+renderStudy21Card();
    html+=`<details class="card dc-playbook" style="margin-top:10px;padding:10px 13px">`+
      `<summary><b>风险预算与模拟核算规则</b></summary>`+
      `<div class="dc-rules-grid" style="margin-top:8px">`+
        `<div><b>1. 可调杠杆基准 (${levNow}x) 与单笔止损硬上限</b><p>支持 3x / 5x / 10x 一键切换及 1x~20x 自定义杠杆；当前 ${levNow}x 下按 $${DECIDE.accountUsd}×${levNow}x=$${typeof fC==='function'?fC(fixedNotional):Math.round(fixedNotional)} 核算保证金、ROE 与逐仓强平（约 ${liqDistUiPct}%），并硬控最大止损 ≤${isFixedMode?fixedMaxStopPctUi.toFixed(2):baseStopCapUiPct}% 以兼顾结构与计划风险预算。</p></div>`+
        `<div><b>2. 策略单自动入账与相关性说明</b><p>默认「策略单全自动入账」：每次扫描产出的全部合格策略提示单自动按当前本金×${levNow}x入账并按完整 5m 闭线追踪盈亏（账本标明每单杠杆，同币持仓自动去重）。跨币信号具同向相关性，可随时切为「同因子限1单」约束并发敞口。</p></div>`+
        `<div><b>3. TP1分仓与Bar级保守回放</b><p>历史滚动筛选（1h/15m OHLC）与影子账本复盘（5m OHLC）统一采用相同Bar级规则：同根先判SL；挂单成交当根仅可触发SL或TP1平72%推保本，BE/TP2须下一根完整闭线起生效。两者K线粒度不同，均不推断逐笔tick成交顺序。</p></div>`+
        `<div><b>4. 单日影子回撤提示</b><p>今日已结记录累计低于-2R时显示提示；本页不会向交易所发单、平仓或强制停止真实交易。</p></div>`+
      `</div>`+
    `</details>`;

    const book=$('#reviewBook'),study=$('#reviewStudy');
    const wasOpen=$('#dcLedgerFold')?.open??true,reportOpen=$('#dcStateReport')?.open,s21Open=$('#dcStudy21')?.open??true,daemonOpen=$('#dcDaemonShadow')?.open??true;
    if(book)book.replaceChildren();
    host.innerHTML=html;
    const go=$('#goReview');if(go)go.onclick=()=>layoutNavigate('review');
    const refDaemonBtn=$('#dcRefreshDaemon');
    if(refDaemonBtn)refDaemonBtn.onclick=()=>loadDaemonShadowSnap(true);
    const refDaemonTop=$('#dcRefreshDaemonTop');
    if(refDaemonTop)refDaemonTop.onclick=()=>loadDaemonShadowSnap(true);
    host.querySelectorAll('[data-dc-lsrc]').forEach(b=>b.onclick=()=>{
      DECIDE.ledgerSource=b.dataset.dcLsrc;
      decideRender();
    });

    const lgFold=$('#dcLedgerFold');
    if(lgFold)lgFold.ontoggle=()=>{DECIDE.ledgerOpen=lgFold.open};
    const audBtn=$('#dcAuditNow');
    if(audBtn)audBtn.onclick=()=>auditLedgerTrades(true);
    const expBtn=$('#dcExportLedger');
    if(expBtn)expBtn.onclick=()=>exportFullLedgerJson();
    const srCopyBtn=$('#dcCopySelfReview');
    if(srCopyBtn)srCopyBtn.onclick=()=>{
      const srCore=typeof LedgerSelfReview!=='undefined'?LedgerSelfReview:(root&&root.LedgerSelfReview?root.LedgerSelfReview:null);
      const ana=getSelfReviewAnalysis();
      if(!srCore||!ana){toast('自我纠错模块暂不可用');return}
      const md=srCore.buildMarkdownReport(ana);
      if(navigator.clipboard?.writeText)navigator.clipboard.writeText(md).then(()=>toast('已复制影子账本自我纠错复盘包（可直接贴给 AI 开展下一轮精准迭代）')).catch(()=>toast(md.slice(0,180)+'…'));
      else toast('已生成自我纠错复盘包');
    };
    const clrBtn=$('#dcClearClosed');
    if(clrBtn)clrBtn.onclick=()=>{
      DECIDE.ledger=DECIDE.ledger.filter(t=>t.status==='open'||t.status==='pending');
      saveLedger();decideRender();toast('已清理历史完结记录');
    };
    const rstBtn=$('#dcResetAll');
    if(rstBtn)rstBtn.onclick=()=>{
      DECIDE.ledger=[];
      DECIDE.counterfactualLedger=[];
      try{localStorage.setItem(LEDGER_ARCHIVE_KEY,'[]');localStorage.setItem(LEDGER_COUNTERFACTUAL_KEY,'[]')}catch(e){}
      saveLedger();decideRender();toast('已重置旧账本、反事实队列与本地归档，后续信号将按最新规则入账');
    };
    host.querySelectorAll('[data-lg-quar]').forEach(b=>b.onclick=()=>{
      const hit=DECIDE.ledger.find(t=>t.id===b.dataset.lgQuar);
      if(hit){hit.status='quarantined';hit.quarantinedAt=Date.now();saveLedger();decideRender();toast('已手动隔离该异常记录并释放风险槽位')}
    });
    host.querySelectorAll('[data-dc-at]').forEach(b=>b.onclick=()=>{
      DECIDE.autoTrackMode=b.dataset.dcAt;saveRiskCfg();
      if(DECIDE.autoTrackMode!=='off'&&DECIDE.plans.length){
        if(DECIDE.plansStale){
          toast('杠杆或风控设置已变更，旧候选计划已失效，跳过旧单补录并正在按新政策重扫…');
          decideScan(true);
          return;
        }
        let addedNow=0;
        for(const p of DECIDE.plans){
          const ok=DECIDE.autoTrackMode==='all_signals'?true:(p.slotRank>0);
          if(ok&&trackPlanInLedger(p,true))addedNow++;
        }
        if(addedNow>0)toast(`已立即自动补录 ${addedNow} 笔当前策略提示单至影子账本`);
      }
      decideRender();
    });
    host.querySelectorAll('[data-lg-del]').forEach(b=>b.onclick=()=>{
      DECIDE.ledger=DECIDE.ledger.filter(t=>t.id!==b.dataset.lgDel);
      saveLedger();decideRender();
    });

    host.querySelectorAll('[data-dc-sc]').forEach(b=>b.onclick=()=>{
      if(DECIDE.loading)return;
      DECIDE.scope=b.dataset.dcSc;
      if(DECIDE.scope==='stock'&&DECIDE.style==='intraday'){DECIDE.style='swing';toast('美股永续仅在 4h+1h 去平盘波段模式保持高胜率，已自动切换至「稳健波段(4h+1h)」')}
      decideScan(true);
    });
    host.querySelectorAll('[data-dc-st]').forEach(b=>b.onclick=()=>{
      if(DECIDE.loading)return;
      const st=b.dataset.dcSt;
      if(st===DECIDE.style)return;
      DECIDE.style=st;
      if(st==='intraday'&&DECIDE.scope==='stock'){DECIDE.scope='all';toast('日内猎手(1h+15m)已剔除高磨损美股，已切换至加密扫描')}
      /* 风格属于政策字段：立即标记旧计划陈旧，即使重扫失败也不会用旧风格计划入账 */
      DECIDE.onPolicyChanged('style_changed');
      decideScan(true);
    });
    host.querySelectorAll('[data-dc-sd]').forEach(b=>b.onclick=()=>{DECIDE.sideFilter=b.dataset.dcSd;DECIDE.showAll=false;decideRender()});
    const tm=$('#dcToggleMore');if(tm)tm.onclick=()=>{DECIDE.showAll=!DECIDE.showAll;decideRender()};
    const rf=$('#dcRefreshBtn');if(rf)rf.onclick=()=>decideScan(true);
    const ab=$('#dcAutoBtn');
    if(ab)ab.onclick=()=>{
      DECIDE.autoRefresh=!DECIDE.autoRefresh;
      clearInterval(DECIDE.timer);DECIDE.timer=null;
      if(DECIDE.autoRefresh){
        DECIDE.timer=setInterval(()=>{if(typeof Layout!=='undefined'&&Layout.current==='decide'&&!document.hidden)decideScan(true)},90000);
      }
      decideRender();
    };
    const applyOrderLev=rawLev=>{
      const lv=clampLev(rawLev);
      if(DECIDE.loading)return;
      if(lv===DECIDE.orderLev&&DECIDE.maxLevCrypto===lv&&DECIDE.maxLevStock===lv)return;
      DECIDE.orderLev=lv;DECIDE.maxLevCrypto=lv;DECIDE.maxLevStock=lv;
      saveRiskCfg();
      const nt=Math.round(DECIDE.accountUsd*lv);
      const spLim=(effectiveMaxStopPct(DECIDE.style==='swing',DECIDE.scope==='stock',uiCostFrac)*100).toFixed(2);
      toast(DECIDE.sizingMode==='fixed_margin'
        ?`已切换至 ${lv}x 杠杆（$${DECIDE.accountUsd}×${lv}x=$${nt} · 单笔≤$${Math.round(fixedMaxLoss)}对应止损≤${spLim}%），正在重新扫描…`
        :`已切换至 ${lv}x 杠杆基准，正在重新扫描…`);
      decideScan(true);
    };
    host.querySelectorAll('[data-dc-lv]').forEach(b=>b.onclick=()=>applyOrderLev(b.dataset.dcLv));
    const lvInp=$('#dcLev');
    if(lvInp)lvInp.onchange=()=>{
      const lv=clampLev(lvInp.value);
      lvInp.value=String(lv);
      applyOrderLev(lv);
    };
    host.querySelectorAll('[data-dc-slm]').forEach(b=>b.onclick=()=>{
      if(DECIDE.loading||DECIDE.slPolicyMode===b.dataset.dcSlm)return;
      DECIDE.slPolicyMode=b.dataset.dcSlm;saveRiskCfg();
      toast(DECIDE.slPolicyMode==='structural_auto_lev'
        ?'已切换为「结构优先·自选杠杆 (C1)」：完整保留结构止损，按预算自动匹配允许杠杆'
        :'已切换为「固定杠杆·精准止损」：按当前杠杆收紧止损与狙击限价');
      decideScan(true);
    });
    const busyGuard=()=>{
      if(!DECIDE.loading)return false;
      toast('扫描进行中，请等待本轮完成后再修改风控参数');
      decideRender();
      return true;
    };
    host.querySelectorAll('[data-dc-sm]').forEach(b=>b.onclick=()=>{
      if(busyGuard())return;
      if(DECIDE.sizingMode===b.dataset.dcSm)return;
      DECIDE.sizingMode=b.dataset.dcSm;saveRiskCfg();
      if(DECIDE.plans.length)decideScan(true);else decideRender();
    });
    const acInp=$('#dcAcctUsd');
    if(acInp)acInp.onchange=()=>{
      if(busyGuard())return;
      const v=parseFloat(acInp.value);
      const minV=DECIDE.sizingMode==='fixed_margin'?10:100;
      if(v>=minV){
        DECIDE.accountUsd=v;saveRiskCfg();
        if(DECIDE.sizingMode==='fixed_margin'&&DECIDE.plans.length)decideScan(true);
        else decideRender();
      }
    };
    const mlInp=$('#dcMaxLossUsd');
    if(mlInp)mlInp.onchange=()=>{
      if(busyGuard())return;
      const v=parseFloat(mlInp.value);
      if(v>=5){
        DECIDE.maxLossUsd=Math.min(v,Math.max(10,DECIDE.accountUsd*0.9));
        saveRiskCfg();
        toast(`已更新单笔最大止损上限 ≤$${Math.round(DECIDE.maxLossUsd)}，正在按精准止损重新筛选…`);
        decideScan(true);
      }
    };
    const rkInp=$('#dcRiskUsd');
    if(rkInp)rkInp.onchange=()=>{
      if(busyGuard())return;
      const v=parseFloat(rkInp.value);
      if(v>0){
        DECIDE.riskUsd=v;saveRiskCfg();
        if(typeof SmcState!=='undefined'&&SmcState.RISK)SmcState.RISK.riskUsd=v;
        const pctNow=(v/Math.max(100,DECIDE.accountUsd))*100;
        if(pctNow>=5)toast(`⚠️ 高风险警示：单笔定损已占本金 ${pctNow.toFixed(1)}%，建议调回 1%~2%！`);
        decideRender();
      }
    };
    host.querySelectorAll('[data-dc-track]').forEach(b=>b.onclick=()=>{
      const p=shown[+b.dataset.dcTrack];
      if(p)trackPlanInLedger(p);
    });
    host.querySelectorAll('[data-dc-chart]').forEach(b=>b.onclick=()=>{
      const p=shown[+b.dataset.dcChart];
      if(p)decideOpenInCockpit(p,shown);
    });
    host.querySelectorAll('[data-dc-copy]').forEach(b=>b.onclick=()=>{
      const p=shown[+b.dataset.dcCopy];
      if(p)decideCopyPlan(p);
    });
    host.querySelectorAll('.dc-lv[data-copy]').forEach(el=>el.onclick=()=>{
      const v=el.dataset.copy;if(!v)return;
      if(navigator.clipboard?.writeText)navigator.clipboard.writeText(v).then(()=>toast('已复制价格 '+v));
    });
    DECIDE._activeLedgerView={
      records:evView.isTokyo&&evView.daemon?evView.daemon.records:DECIDE.ledger,
      counterfactual:evView.isTokyo&&evView.daemon?evView.daemon.counterfactual:DECIDE.counterfactualLedger,
      isTokyo:evView.isTokyo,
      windowMeta:evView.isTokyo&&evView.daemon?evView.daemon.windowMeta:null
    };
    if(typeof MarketStateUi!=='undefined')MarketStateUi.render(host,DECIDE,shown);
    if(book&&lgFold){
      lgFold.open=wasOpen;book.append(lgFold);
      const dm=$('#dcDaemonShadow');if(dm){dm.open=daemonOpen;book.append(dm)}
      const s21=$('#dcStudy21');if(s21){s21.open=s21Open;book.append(s21)}
      const report=$('#dcStateReport');if(report){report.open=!!reportOpen;book.append(report)}
      const rules=host.querySelector('.dc-playbook');if(rules)book.append(rules);
      if(!DECIDE.daemonSnap&&!DECIDE.daemonSnapLoading&&!DECIDE.daemonSnapErr&&typeof jget==='function')loadDaemonShadowSnap(false);
    }
    if(study&&typeof ValidationView!=='undefined')ValidationView.mountValidationCard('reviewStudy','v4ValDecide',false);
  }

  function decideInit(){
    if(!DECIDE.plans.length&&!DECIDE.loading)decideScan(false);
    else decideRender();
  }

  root.DECIDE=DECIDE;
  root.decideInit=decideInit;
  root.decideScan=decideScan;
  root.admitPlanToLedger=admitPlanToLedger;
  root.currentPolicySha256=currentPolicySha256;
  root.currentPolicySnapshot=currentPolicySnapshot;
  root.refreshFinalPlansQuotes=refreshFinalPlansQuotes;
  root.refinePlansWithMicroOrderFlow=refinePlansWithMicroOrderFlow;
  root.refinePlansWithMetaLabel=refinePlansWithMetaLabel;
  root.exportFullLedgerJson=exportFullLedgerJson;
  root.getSelfReviewAnalysis=getSelfReviewAnalysis;
  root.auditLedgerTrades=auditLedgerTrades;
})(typeof globalThis!=='undefined'?globalThis:window);
