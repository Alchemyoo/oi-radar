'use strict';
/* 2026-12-23 上线验收全部 P1 + P2 反例转固回归门禁（失败即阻断发布） */
const test=require('node:test');
const a=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const vm=require('node:vm');
const {execFileSync}=require('node:child_process');

const ROOT=__dirname;
const runner=require('./tools/shadow-runner.js');
const Study21=require('./study21.js');
const Replay=require('./ledger-replay.js');
const MarketStateUi=require('./market-state-ui.js');
const {futureCohort}=require('./tools/market-state-diagnostics.js');

const round=x=>Number(x.toFixed(5));

/* ---------- P1-A：预算隔离、限价成本重算、盘口/标记价独立验时、断网禁用、无时钟拒入、复制与跳转同门禁 ---------- */
test('P1-A：等额单转SMC切以损定仓仅改费率绝不将500U本金串写为全局定损，且旧计划复制/跳转同步拦截',()=>{
  const T=1800000000000,symbol='XUSDT';
  const scripts=['smc.js','decision.js'].map(f=>new vm.Script(fs.readFileSync(path.join(ROOT,f),'utf8'),{filename:f}));
  function makeHost(cfg={}){
    const db=new Map([['oif_risk_cfg',JSON.stringify(cfg)]]);
    const clip=[];
    const lev=['5','10'].map(rkLv=>({dataset:{rkLv}}));
    const copy={dataset:{dcCopy:'0'}},chart={dataset:{dcChart:'0'}},track={dataset:{dcTrack:'0'}};
    const ui={querySelectorAll:q=>({'[data-dc-copy]':[copy],'[data-dc-chart]':[chart],'[data-dc-track]':[track]})[q]||[]};
    const modeBtn={dataset:{m:'risk_budget'}},fee={};
    const rk={querySelectorAll:q=>q==='[data-rk-lv]'?lev:q==='#rkMode button'?[modeBtn]:[],querySelector:q=>q==='#rkFee'?fee:null};
    const c=vm.createContext({
      Date:class extends Date{static now(){return T}},
      localStorage:{getItem:k=>db.get(k),setItem:(k,v)=>db.set(k,v)},
      $:q=>({'#riskBody':rk,'#decideHost':ui})[q],
      document:{},
      navigator:{clipboard:{writeText:async s=>clip.push(s)}},
      fC:String,fN:String,clsP:String,toast(){},setTimeout(){},
      pool:async(xs,n,f)=>Promise.all(xs.map(f)),
      API:'mock:',
      jget:async()=>[]
    });
    scripts.forEach(s=>s.runInContext(c));
    const d=c.DECIDE;
    const plan=(sl=98.5,execMode='market',age=1000)=>({
      sym:symbol,name:'X',base:'X',side:'long',execMode,tier:'A',tag:'test',adx:20,cvd4Pct:2,reasons:[],estExpR:.2,
      entry:100,close:100,sl,slReason:'结构低点',tp1:104,tp2:108,stopPct:(100-sl)/100,tp1Pct:.04,tp2Pct:.08,
      netRR1:2,netRR2:4,spreadPct:.02,costPct:.1,
      priceSource:'markPrice',quoteAt:T-age,quoteReceivedAt:T-age,quoteSourceAt:T-age,planCreatedAt:T-age,
      policySha256:c.currentPolicySha256(),slPolicyMode:d.slPolicyMode
    });
    return {c,d,lev,copy,chart,track,clip,plan,modeBtn,fee,admit:p=>c.admitPlanToLedger(p,{isAutoShadow:true})};
  }

  /* 1) 历史 3->5->10x 旧计划在入账、复制、再跳转三条路径全部同步阻断 */
  const h1=makeHost({orderLev:3});
  const pOld=h1.plan(96.5,'limit');
  h1.d.plans=[pOld];h1.d.plansPolicySha256=pOld.policySha256;
  h1.c.decideInit();h1.chart.onclick();h1.c.SmcState.riskRender();
  const risks=[round(h1.c.SmcState.riskCalc().riskUsd)];
  for(const b of h1.lev){b.onclick();risks.push(round(h1.c.SmcState.riskCalc().riskUsd))}
  a.deepEqual(risks,[54,90,180]);
  h1.c.decideInit();
  h1.copy.onclick();
  a.equal(h1.clip.length,0,'旧政策失效计划严禁复制到剪贴板');
  a.equal(h1.admit(pOld).reason,'policy_changed_stale_plan');
  h1.track.onclick();
  a.equal(h1.d.lastAdmission.reason,'policy_changed_stale_plan');
  a.equal(h1.d.ledger.length,0);

  /* 2) 等额 500U 转 SMC -> 切以损定仓 -> 只改费率 0.09%：全局定损必须严格保持 100U */
  const h2=makeHost();
  const q=h2.plan();
  h2.d.plans=[q];h2.c.decideInit();h2.chart.onclick();h2.c.SmcState.riskRender();
  h2.modeBtn.onclick();
  a.equal(h2.d.sizingMode,'risk_budget');
  a.equal(h2.d.riskUsd,100,'切以损定仓后全局定损必须保持 100U');
  a.equal(h2.c.SmcState.riskCalc().baseRiskUsd,100,'预览定损基数必须保持 100U 而非 500U 保证金');
  h2.fee.value='0.09';h2.fee.onchange();
  a.equal(h2.d.riskUsd,100,'仅修改费率后全局定损绝不得被写成 500U');
  const next=h2.plan(96.5,'limit');
  Object.assign(next,{tp1:106,tp1Pct:.06,costPct:.11});
  const r2=h2.admit(next);
  a.equal(r2.reason,'admitted');
  a.ok(Math.abs(r2.record.riskUsd-100)<1e-6,'新计划风险应严格按 100U 定损核算而非 180.5U');
});

test('P1-A：限价单刷新重算点差/成本/风险上限、盘口与标记价分别验时、断网禁入、缺全部时钟市价拒入',async()=>{
  const T=1800000000000,symbol='XUSDT';
  const scripts=['smc.js','decision.js'].map(f=>new vm.Script(fs.readFileSync(path.join(ROOT,f),'utf8'),{filename:f}));
  function makeHost(cfg,mark,bid,ask,mt,bt){
    const db=new Map([['oif_risk_cfg',JSON.stringify(cfg||{})]]);
    const c=vm.createContext({
      Date:class extends Date{static now(){return T}},
      localStorage:{getItem:k=>db.get(k),setItem:(k,v)=>db.set(k,v)},
      $:()=>null,document:{},navigator:{},
      fC:String,fN:String,clsP:String,toast(){},setTimeout(){},
      pool:async(xs,n,f)=>Promise.all(xs.map(f)),
      API:'mock:',
      jget:async u=>{
        if(mark===null)throw Error('offline');
        if(u.endsWith('premiumIndex'))return [{symbol,markPrice:mark,time:mt}];
        if(u.endsWith('bookTicker'))return [{symbol,bidPrice:bid,askPrice:ask,time:bt}];
        return [];
      }
    });
    scripts.forEach(s=>s.runInContext(c));
    const d=c.DECIDE;
    const plan=(sl=98.15,execMode='limit',age=600000)=>({
      sym:symbol,name:'X',base:'X',side:'long',execMode,tier:'A',tag:'test',adx:20,cvd4Pct:2,reasons:[],estExpR:.2,
      entry:100,close:execMode==='limit'?100.5:100,sl,slReason:'结构低点',tp1:104,tp2:108,
      stopPct:(100-sl)/100,tp1Pct:.04,tp2Pct:.08,netRR1:2,netRR2:4,spreadPct:.02,costPct:.1,
      priceSource:'markPrice',quoteAt:T-age,quoteReceivedAt:T-age,quoteSourceAt:T-age,planCreatedAt:T-age,
      policySha256:c.currentPolicySha256(),slPolicyMode:d.slPolicyMode
    });
    return {c,d,plan,admit:p=>c.admitPlanToLedger(p,{isAutoShadow:true})};
  }

  /* 1) 直调准入：市价 15s 边界通过，15.001s / -5.001s / 缺全部时钟 / 10分钟陈旧限价单均拒入 */
  {
    const h=makeHost({},100,99.99,100.01,T,T);
    a.equal(h.admit(h.plan(98.5,'market',15000)).reason,'admitted');
    const h2=makeHost({},100,99.99,100.01,T,T);
    a.equal(h2.admit(h2.plan(98.5,'market',15001)).reason,'stale_or_missing_quote_clock');
    a.equal(h2.admit(h2.plan(98.5,'market',-5001)).reason,'stale_or_missing_quote_clock');
    const noClocks=h2.plan(98.5,'market',1000);
    for(const k of ['quoteAt','quoteSourceAt','quoteReceivedAt','planCreatedAt'])delete noClocks[k];
    a.equal(h2.admit(noClocks).reason,'stale_or_missing_quote_clock','缺失全部报价时钟的市价计划必须拒绝');
    a.equal(h2.admit(h2.plan(98.5,'limit',600000)).reason,'stale_or_missing_quote_clock','10分钟过期限价单直调准入必须拒绝');
  }

  /* 2) 限价单盘口放宽 100.4/100.6（最新含费风险 $106.45 > $100）必须拒入 */
  {
    const h=makeHost({},100.5,100.4,100.6,T,T),q=h.plan(98.15,'limit',600000);
    await h.c.refreshFinalPlansQuotes([q]);
    a.equal(q._quoteInvalid,true);
    a.equal(q._quoteInvalidReason,'limit_reval_failed_risk_gate');
    a.ok(q.costPct>0.27,'限价刷新须同步重算最新点差成本');
    a.equal(h.admit(q).ok,false);
  }

  /* 3) 新鲜 markPrice 搭配 10 分钟陈旧 bookTicker 必须拒入 */
  {
    const h=makeHost({},100,99.99,100.01,T,T-600000),q=h.plan(98.15,'market',600000);
    await h.c.refreshFinalPlansQuotes([q]);
    a.equal(q._quoteInvalid,true);
    a.equal(q._quoteInvalidReason,'stale_book_quote');
    a.equal(h.admit(q).ok,false);
  }

  /* 4) 断网两源均失败时 10 分钟前限价单必须作废禁入 */
  {
    const h=makeHost({},null),q=h.plan(98.15,'limit',600000);
    await h.c.refreshFinalPlansQuotes([q]);
    a.equal(q._quoteInvalid,true);
    a.equal(q._quoteInvalidReason,'quote_refresh_failed');
    a.equal(h.admit(q).ok,false);
  }

  /* 5) C1 结构优先刷新仍正常降杠杆 10x -> 5x 并放行 */
  {
    const h=makeHost({slPolicyMode:'structural_auto_lev'},100.3,100.29,100.31,T,T),q=h.plan(98.15,'market',600000);
    q.recommendedLev=10;
    await h.c.refreshFinalPlansQuotes([q]);
    const r=h.admit(q);
    a.equal(r.reason,'admitted');
    a.equal(r.record.leverage,5);
    a.ok(r.record.riskUsd<100);
  }
});

/* ---------- P1-B & P2：政策/纪元隔离、全量与窗口快照一致性、统一选源、预登记对齐与反事实归因 ---------- */
test('P1-B & P2：旧政策0保留、缺证记录禁补标、A->B->A冻结隔离、全量自纠与窗口元数据、统一选源与预登记对齐',()=>{
  const deny=()=>{throw Error('offline')};
  const rt=()=>runner.createRuntime({jget:deny,fetchImpl:deny});
  const DAY=86400000,T=Date.UTC(2026,11,23,10);
  const origNow=Date.now;
  let clock=T-10*DAY;
  Date.now=()=>clock;
  try{
    const src=rt(),ui=rt(),c=ui.ctx,d=c.DECIDE,h=c.__daemon,D=src.ctx.DECIDE;
    const sha=src.ctx.currentPolicySha256(),oldSha='b'.repeat(64);
    const mkRow=(i,policySha256=sha)=>{
      const closedAt=T-1e5-(i%5)*DAY-i*60000,openedAt=closedAt-3600000;
      return {
        id:`row${i}`,sym:'BTCUSDT',side:'long',tag:'ema20_pullback',style:'swing',execMode:'limit',
        entry:100,sl:99,tp1:101,tp2:102,sizingMode:'fixed_margin',marginUsd:500,leverage:10,unitRiskAtFill:55,
        realizedR:1,status:'tp2_win',replayVersion:1,auditComplete:true,policySha256,
        openedAt,filledAt:openedAt+600000,closedAt,freezeEpoch:D.freezeEpoch,
        marketState:{version:'market-state-v1',recordMode:'shadow-forward',observedAt:openedAt-1,ltf:{key:'low/trend',intervalMs:3600000}}
      };
    };
    const mkRows=(n,p)=>Array.from({length:n},(_,i)=>mkRow(i,p)).sort((x,y)=>y.openedAt-x.openedAt);
    const mkStudy=n=>mkRows(n).map(t=>({...t,version:src.Study21.VERSION,arm:'base72'}));
    const runProbe=(main,s21=[],local=[],local21=[],mode='auto')=>{
      D.ledger=main;D.study21=s21;
      const raw=runner.buildSnapshot(src,{startedAt:T-500,finishedAt:T});
      const snap=JSON.parse(JSON.stringify(raw));
      Object.assign(d,{daemonSnap:snap,ledgerSource:mode,ledger:local,study21:local21});
      const sum=h.ledgerSummary(),v=h.resolveLedgerView(sum),exp=c.exportFullLedgerJson(),r=exp.selfReview.readiness;
      return {
        raw,snap,exp,v,
        out:{
          producerN:snap.mainSummary.verifiedCnt,
          producerCurrent:snap.mainSummary.currentPolicyVerifiedCnt,
          ledger:v.isTokyo?'Tokyo':'local',
          progress:h.renderLedgerSection(sum).match(/当前政策 <b>([^<]+)/)?.[1],
          review:r.currentVerifiedN,
          stage:r.stage,
          canMutate:r.canMutateStrategy,
          health:h.renderStudy21Card().includes('🛰️ Tokyo 24h')?'Tokyo':'local',
          exportCurrent:exp.summary.currentCohortVerifiedCnt
        }
      };
    };

    /* 1) oldOnly：仅有 30 笔旧政策 -> 当前政策进度、复盘与导出均为 0，不进入 actionable */
    const oldOnly=runProbe(mkRows(30,oldSha)).out;
    a.equal(oldOnly.producerCurrent,0);
    a.equal(oldOnly.progress,'0/30笔');
    a.equal(oldOnly.review,0);
    a.equal(oldOnly.exportCurrent,0);
    a.equal(oldOnly.stage,'collecting');
    a.equal(oldOnly.canMutate,false);

    /* 2) legacy：缺 replayVersion 与 policySha256 的 30 笔记录在 auto 与强制 tokyo 模式下均保持 0 */
    for(const mode of ['auto','tokyo']){
      const leg=runProbe(mkRows(30,null).map(t=>({...t,replayVersion:undefined})),[],[],[],mode).out;
      a.equal(leg.producerN,0);
      a.equal(leg.producerCurrent,0);
      a.equal(leg.progress,'0/30笔');
      a.equal(leg.review,0);
      a.equal(leg.exportCurrent,0);
      a.equal(leg.stage,'collecting');
      a.equal(leg.canMutate,false);
    }

    /* 3) split1 / split2：主账本与 2.1 健康度共用同一选源，彻底消除分裂 */
    const s1=runProbe(mkRows(2),mkStudy(1),mkRows(1),mkStudy(2)).out;
    a.equal(s1.ledger,'Tokyo');a.equal(s1.health,'Tokyo');
    const s2=runProbe(mkRows(1),mkStudy(2),mkRows(2),mkStudy(1)).out;
    a.equal(s2.ledger,'local');a.equal(s2.health,'local');

    /* 4) truncation：121 已结 + 1 撤单，241 已结研究 + 1 活跃研究 */
    const full=mkRows(121);
    full.push({...mkRow(199),status:'cancelled',note:'未成交先达TP1，已自动撤单',openedAt:T-7*DAY,realizedR:null});
    const st=mkStudy(241);
    st.unshift({...mkRow(300),arm:'base50',version:src.Study21.VERSION,status:'open',auditComplete:false,closedAt:null,realizedR:null});
    const tr=runProbe(full,st);
    a.equal(tr.out.review,121,'全量自我纠错体检必须覆盖完整 121 笔而非窗口 120 笔');
    a.equal(tr.exp.selfReview.executionAudit.limitFillRatePct,99.2,'限价成交率须包含早期撤单 (121/122=99.2%)');
    a.equal(tr.exp.windowMeta.mainTruncated,true,'导出须显式标注窗口截断元数据');
    a.equal(tr.exp.activeStudy21.length,1,'导出须包含活跃 2.1 记录');
    a.equal(src.Study21.summarize(tr.exp.closedStudy21,T,sha).total,240,'导出 2.1 明细保留 version 可被原函数复算');
    a.equal(tr.exp.study21Summary.arms.base72.pf,'Infinity','全胜 PF 经 JSON 往返不得退化为 null');
    a.equal(MarketStateUi.summarize(tr.exp.activeAndMain).closed,120,'Tokyo 导出明细须保留 marketState');
    a.equal(futureCohort(tr.exp.marketStateForward.records,{freezeEpoch:tr.exp.marketStateForward.freezeEpoch}).closed,120,'marketStateForward 须可直接被 CLI futureCohort 消费');

    /* 5) revert：费率 A -> B -> A 冻结纪元重置后，旧 30 笔主账与研究均归 0 */
    const before=mkRows(30),beforeStudy=mkStudy(30),fee=D.feePct;
    clock=T-60000;D.feePct=fee+0.01;src.ctx.__daemon.ledgerSummary();
    a.notEqual(src.ctx.currentPolicySha256(),sha);
    clock=T;D.feePct=fee;src.ctx.__daemon.ledgerSummary();
    a.equal(src.ctx.currentPolicySha256(),sha);
    const rev=runProbe(before,beforeStudy);
    a.equal(rev.out.producerCurrent,0);
    a.equal(rev.out.progress,'0/30笔');
    a.equal(rev.out.review,0);
    a.equal(rev.out.exportCurrent,0);
    a.equal(rev.out.stage,'collecting');
    a.equal(rev.out.canMutate,false);
    a.equal(rev.snap.study21Summary.health.length,0,'A->B->A 回退后旧纪元 2.1 样本不得重新计入策略健康度');
    a.equal('freezeEpoch' in rev.exp.activeAndMain[0],true,'导出逐笔须保留 freezeEpoch');

    /* 6) prereg：equalFreeze 与 wrongVersion 在 UI 与 CLI 上完全一致 (0/0) */
    const cmp=row=>{
      const x=MarketStateUi.exportPayload([row]);
      const f=futureCohort(x.records,{freezeEpoch:x.freezeEpoch});
      return {ui:MarketStateUi.summarize([row]).closed,cli:f.closed};
    };
    const eqRow=mkRow(0);eqRow.marketState.observedAt=MarketStateUi.EPOCH;eqRow.openedAt=MarketStateUi.EPOCH+1000;
    a.deepEqual(cmp(eqRow),{ui:0,cli:0},'observedAt === EPOCH 时 UI 与 CLI 必须一致排除');
    const badVerRow=mkRow(1);badVerRow.marketState.version='market-state-v0';
    a.deepEqual(cmp(badVerRow),{ui:0,cli:0},'旧状态版本 market-state-v0 在 UI 与 CLI 必须一致排除');
    a.deepEqual(cmp(mkRow(2)),{ui:1,cli:1});

    /* 7) counterfactual：5 币各 1 笔缺指纹反事实，不补指纹且不触发 STATE_GATE_OVERBLOCKING */
    D.counterfactualLedger=mkRows(5,null).map((t,i)=>({
      ...t,sym:`CF${i}USDT`,gateDecision:'block_high_trend',counterfactual:true,
      marketState:{...t.marketState,ltf:{key:'high/trend',intervalMs:3600000}}
    }));
    const cfProbe=runProbe(mkRows(1));
    a.equal(cfProbe.exp.selfReview.counterfactualAudit.readyGroups,0);
    a.equal(cfProbe.exp.selfReview.findings.some(f=>f.id==='STATE_GATE_OVERBLOCKING'),false,'未达每独立组30笔门槛严禁触发反事实误杀预警');
    a.equal(cfProbe.exp.counterfactual.filter(t=>t.policySha256===sha).length,0,'缺指纹反事实严禁被补成当前政策指纹');

    /* 8) modeSwitch：autoTrackMode 切换改变政策指纹与冻结纪元 */
    const epBefore=D.freezeEpoch;
    clock+=10000;
    D.autoTrackMode='all_signals';
    src.ctx.__daemon.saveRiskCfg();
    a.notEqual(src.ctx.currentPolicySha256(),sha,'切换 autoTrackMode 必须区分政策指纹');
    a.notEqual(D.freezeEpoch,epBefore,'切换 autoTrackMode 必须刷新冻结纪元');
  }finally{
    Date.now=origNow;
  }
});

/* ---------- P1-C & P1-D & P2：坏状态停写、活跃100%保留、核验失败透传、研究风险冻结、配对入组、同根歧义与OI调度 ---------- */
test('P1-C & P1-D & P2：坏状态停写备份、活跃研究单无损保留、断网核验显错、Study21资金解耦、配对入组与同根歧义标记',async()=>{
  const tmpDir=fs.mkdtempSync(path.join(os.tmpdir(),'oi-acc-20261223-'));
  const statePath=path.join(tmpDir,'state.json');
  const outPath=path.join(tmpDir,'out.json');
  const iv=300000,now=Date.UTC(2026,11,23,14,15,0),start=now-iv;
  const origNow=Date.now;
  try{
    /* 1) 损坏 JSON 状态文件：停写、保留原坏文件、生成备份、run.err 非空且 stateCorrupt=true */
    fs.writeFileSync(statePath,'{broken','utf8');
    const bad=await runner.runCycle({auditOnly:true,state:statePath,out:outPath},{jget:async()=>[]});
    a.equal(bad.stateCorrupt,true);
    a.equal(bad.snap.run.stateCorrupt,true);
    a.match(bad.snap.run.err,/state_file_corrupt/);
    a.equal(fs.readFileSync(statePath,'utf8'),'{broken','损坏状态文件严禁被空状态覆盖');
    a.equal(fs.existsSync(outPath),false,'状态损坏时严禁写出空快照覆盖线上文件');
    a.ok(bad.corruptBackupPath&&fs.existsSync(bad.corruptBackupPath),'须保留损坏文件备份');
    /* CLI 对坏状态必须返回非零退出码 */
    let cliExit=0;
    try{
      execFileSync(process.execPath,[path.join(ROOT,'tools/shadow-runner.js'),'--audit-only','--state',statePath,'--out',outPath],{encoding:'utf8'});
    }catch(e){cliExit=e.status||1}
    a.notEqual(cliExit,0,'状态损坏时 shadow-runner CLI 必须以非零状态码退出');

    /* 2) saveStudy21：1201 条中末尾活跃单重载 100% 保留 */
    const rtRet=runner.createRuntime({});
    const polSha=rtRet.ctx.currentPolicySha256();
    const plan={
      sym:'BTCUSDT',side:'long',entry:100,sl:99,tp1:102,tp2:104,costPct:.1,
      signalAt:start,quoteSourceAt:start,execMode:'limit',
      study21:{selected:true,grade:'S',score:85,estimate:{}},inputHash:'12345678'
    };
    const rowsUnfrozen=Study21.createRows(plan,start,'swing',polSha);
    rtRet.ctx.DECIDE.study21=Array.from({length:1201},(_,i)=>({...rowsUnfrozen[0],id:'s_'+i,status:i===1200?'open':'cancelled'}));
    rtRet.ctx.__daemon.saveStudy21();
    const persisted=JSON.parse(rtRet.storage.dump().oif_study21_ledger_v1);
    a.equal(persisted.length,1201);
    a.equal(persisted.filter(t=>t.status==='open').length,1,'末尾活跃研究记录绝不得被 1200 上限裁丢');

    /* 3) 成对入组：base72 在途占位时，base50 同步跳过保持配对，仅 sel72/sel50 成对进入 */
    const appended=Study21.append([{...rowsUnfrozen[0],id:'prior',status:'open'}],rowsUnfrozen);
    a.deepEqual(appended.next.map(t=>`${t.arm}:${t.id}`),[
      `sel72:${rowsUnfrozen[2].id}`,
      `sel50:${rowsUnfrozen[3].id}`,
      'base72:prior'
    ]);

    /* 4) 断网核验失败：run.auditFailed=5、run.err 非空、记录 auditErrors 与 lastAuditedBarEnd */
    const seedMain={
      id:'tr_main_1',sym:'BTCUSDT',base:'BTC',side:'long',execMode:'limit',style:'swing',
      entry:100,sl:99,tp1:102,tp2:104,costPct:.1,sizingMode:'fixed_margin',marginUsd:500,leverage:10,
      unitRiskAtFill:55,riskUsd:55,replayVersion:1,auditComplete:false,openedAt:start,filledAt:null,
      status:'pending',hitTp1:false,floatR:0,realizedR:null,policySha256:polSha,freezeEpoch:start-60000
    };
    const writeSeed=riskUsd=>fs.writeFileSync(statePath,JSON.stringify({
      schema:'oi-shadow-state-v1',
      meta:{runsTotal:9},
      storage:{
        oif_risk_cfg:JSON.stringify({riskUsd,policySha256:polSha,freezeEpoch:start-60000}),
        oif_live_ledger_v3:JSON.stringify([seedMain]),
        oif_study21_ledger_v1:JSON.stringify(rowsUnfrozen)
      }
    }),'utf8');
    Date.now=()=>now;
    writeSeed(100);
    const off=await runner.runCycle({auditOnly:true,state:statePath,out:outPath},{noWrite:true,jget:async()=>{throw Error('offline fixture')}});
    a.equal(off.snap.run.auditFailed,5,'5 笔核验断网失败必须计入 run.auditFailed');
    a.equal(off.snap.run.auditErrors.length,5);
    a.match(off.snap.run.err,/核验失败 5\/5/);

    /* 5) Study21 风险解耦：未冻结 unitRiskAtFill 的研究单不随 riskUsd (100 vs 37) 变美元；冻结后恒等于主账 -55U */
    writeSeed(100);
    const sl100=await runner.runCycle({auditOnly:true,state:statePath,out:outPath},{noWrite:true,jget:async()=>[[start,101,101,98,99,10,now-1]]});
    writeSeed(37);
    const sl37=await runner.runCycle({auditOnly:true,state:statePath,out:outPath},{noWrite:true,jget:async()=>[[start,101,101,98,99,10,now-1]]});
    a.equal(sl100.snap.closedMain[0].pnlUsd,-55);
    a.equal(sl37.snap.closedMain[0].pnlUsd,-55);
    a.ok(sl100.snap.closedStudy21.every(t=>t.pnlUsd===null&&t.unitRiskAtFill===null),'无冻结风险的研究单 pnlUsd 必须为 null');
    a.ok(sl37.snap.closedStudy21.every(t=>t.pnlUsd===null&&t.unitRiskAtFill===null),'切换 riskUsd=37 不得改变研究单美元值');

    const rowsFrozen=Study21.createRows(plan,start,'swing',polSha,{sizingMode:'fixed_margin',marginUsd:500,leverage:10,effectiveRiskUsd:55,freezeEpoch:start-60000});
    fs.writeFileSync(statePath,JSON.stringify({
      schema:'oi-shadow-state-v1',meta:{runsTotal:9},
      storage:{
        oif_risk_cfg:JSON.stringify({riskUsd:37,policySha256:polSha,freezeEpoch:start-60000}),
        oif_study21_ledger_v1:JSON.stringify(rowsFrozen)
      }
    }),'utf8');
    const slFrozen=await runner.runCycle({auditOnly:true,state:statePath,out:outPath},{noWrite:true,jget:async()=>[[start,101,101,98,99,10,now-1]]});
    a.ok(slFrozen.snap.closedStudy21.every(t=>t.unitRiskAtFill===55&&t.pnlUsd===-55),'入组冻结 unitRiskAtFill=55 后即使 riskUsd=37 仍恒为 -55U');

    /* 6) 同根 5m OHLC 同时触及限价入场与 TP1：显式标记 sameBarFillTp1Ambiguous */
    const rep=Replay.applyBars(seedMain,[[start,101,103,99.5,100,10,now-1]],{now});
    a.equal(rep.trade.status,'open');
    a.equal(rep.trade.hitTp1,true);
    a.equal(rep.trade.sameBarFillTp1Ambiguous,true);
    a.equal(rep.trade.sameBarAmbiguityReason,'pending_fill_and_tp1_same_ohlc_bar');
    a.match(rep.trade.note,/同根5m OHLC同时触及限价与TP1/);

    /* 7) Tokyo OI/multi-OI 采集脚本节奏与仓锁解耦验证（未放宽 15m TTL） */
    const oiTimer=fs.readFileSync(path.join(ROOT,'tools/tokyo/oi-cache.timer'),'utf8');
    const oiSh=fs.readFileSync(path.join(ROOT,'tools/tokyo/oi-cache.sh'),'utf8');
    const multiTimer=fs.readFileSync(path.join(ROOT,'tools/tokyo/multi-oi.timer'),'utf8');
    const multiSh=fs.readFileSync(path.join(ROOT,'tools/tokyo/multi-oi.sh'),'utf8');
    const oiCol=fs.readFileSync(path.join(ROOT,'oi-cache-collector.py'),'utf8');
    a.match(oiTimer,/01,06,11,16,21,26,31,36,41,46,51,56/);
    a.match(oiSh,/oi-radar-oi-cache\.lock/);
    a.match(oiSh,/TMP_OUT=/);
    a.match(multiTimer,/08,38:00/);
    a.match(multiSh,/oi-radar-multi-oi\.lock/);
    a.match(oiCol,/min\(generated\+900000,end\+900000\)/,'15 分钟 TTL 硬约束严禁放宽');
  }finally{
    Date.now=origNow;
    fs.rmSync(tmpDir,{recursive:true,force:true});
  }
});
