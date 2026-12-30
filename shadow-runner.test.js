'use strict';
const test=require('node:test'),a=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const runner=require('./tools/shadow-runner.js');

test('shadow-runner headless cycle audits dual exit arms and persists snapshot cleanly',async()=>{
  await runner.selfTest();
});

test('shadow-runner systemd units, shell script, and frontend snapshot wiring exist',()=>{
  const root=__dirname;
  const html=fs.readFileSync(path.join(root,'index.html'),'utf8');
  const dec=fs.readFileSync(path.join(root,'decision.js'),'utf8');
  const sh=fs.readFileSync(path.join(root,'tools/tokyo/shadow-runner.sh'),'utf8');
  const svc=fs.readFileSync(path.join(root,'tools/tokyo/shadow-runner.service'),'utf8');
  const tmr=fs.readFileSync(path.join(root,'tools/tokyo/shadow-runner.timer'),'utf8');
  a.ok(html.includes("'shadow-daemon-snapshot.json'"));
  a.ok(dec.includes('dcDaemonShadow'));
  a.ok(dec.includes('shadow-daemon-snapshot.json'));
  a.ok(sh.includes('tools/shadow-runner.js'));
  a.ok(sh.includes('--sl-policy "${SHADOW_SL_POLICY:-structural_auto_lev}"'));
  a.ok(sh.includes('push_data_branch.sh'));
  a.ok(svc.includes('shadow-runner.sh'));
  a.ok(tmr.includes('*:01,16,31,46:00'));
});

test('shadow-runner populates mainSummary.winRate & currentPolicyVerifiedCnt and UI falls back on legacy snapshots',()=>{
  const probe=runner.createRuntime({});
  const polSha=probe.ctx.currentPolicySha256();
  const now=Date.UTC(2026,11,21,14,46,0);
  const mkTrade=(id,status,realizedR,pnlUsd)=>({
    id,sym:'BTCUSDT',base:'BTC',tag:'主跌反抽压力高空',side:'short',execMode:'limit',style:'swing',
    sizingMode:'fixed_margin',accountUsd:500,marginUsd:500,leverage:10,unitRiskAtFill:95,riskUsd:95,
    entry:45000,sl:45800,tp1:44000,tp2:43000,costPct:0.1,
    replayVersion:1,auditComplete:true,auditError:'',status,realizedR,pnlUsd,
    policySha256:polSha,openedAt:now-3600000,filledAt:now-3000000,closedAt:now-600000
  });
  const rt=runner.createRuntime({
    storageInit:{
      oif_risk_cfg:JSON.stringify({policySha256:polSha,freezeEpoch:now-10*86400000}),
      oif_live_ledger_v3:JSON.stringify([
        mkTrade('tr_1','tp2_win',1.3,123.5),
        mkTrade('tr_2','be_win',0.56,53.2),
        mkTrade('tr_3','sl_loss',-1.0,-95.0)
      ])
    }
  });
  const snap=runner.buildSnapshot(rt,{startedAt:now-1000,finishedAt:now,auditOnly:false,newStudy21Added:0,runsTotal:655});
  a.equal(snap.mainSummary.verifiedCnt,3);
  a.equal(snap.mainSummary.currentPolicyVerifiedCnt,3);
  a.ok(Math.abs(snap.mainSummary.winRate-66.6667)<0.01);

  // 新快照直接显示主账本胜率
  rt.ctx.DECIDE.daemonSnap=snap;
  const htmlNew=rt.ctx.__daemon.renderDaemonShadowCard();
  a.ok(htmlNew.includes('主账本胜率 66.7%'));

  // 兼容旧快照 winRate:null：从 cohorts[].wr 加权恢复胜率
  rt.ctx.DECIDE.daemonSnap={
    ...snap,
    mainSummary:{...snap.mainSummary,winRate:null,cohorts:[{verifiedCnt:15,wr:60,isCurrentPolicy:true}]}
  };
  const htmlLegacy=rt.ctx.__daemon.renderDaemonShadowCard();
  a.ok(htmlLegacy.includes('主账本胜率 60.0%'));

  // 快照单独保留 closedMain / closedStudy21，避免大量 cancelled 撤单挤掉已结明细
  a.equal(snap.closedMain.length,3);
  const cancelledPad=Array.from({length:70},(_,i)=>mkTrade('canc_'+i,'cancelled',0,0));
  const rtPad=runner.createRuntime({
    storageInit:{
      oif_live_ledger_v3:JSON.stringify([...cancelledPad,mkTrade('tr_old_win','tp2_win',1.2,114)]),
      oif_study21_ledger_v1:JSON.stringify([
        ...cancelledPad.map((t,i)=>({...t,id:'s21_canc_'+i,arm:'base72',version:'focus-21.1'})),
        {...mkTrade('s21_old_sl','sl_loss',-1.0,-95),arm:'base72',version:'focus-21.1'}
      ])
    }
  });
  const snapPad=runner.buildSnapshot(rtPad,{startedAt:now-1000,finishedAt:now,auditOnly:false,newStudy21Added:0,runsTotal:842});
  a.equal(snapPad.recentMain.length,60);
  a.ok(snapPad.closedMain.some(t=>t.id==='tr_old_win'),'70 条撤单之后早期已结主账本单仍必须保留在 closedMain 中');
  a.ok(snapPad.closedStudy21.some(t=>t.id==='s21_old_sl'),'70 条撤单之后早期已结 2.1 对照单仍必须保留在 closedStudy21 中');
});

test('模拟账本·前向验证、自我纠错体检与 2.1 策略健康度自动联动 Tokyo 24h 快照且支持无缝切回本机账本',()=>{
  const probe=runner.createRuntime({});
  const polSha=probe.ctx.currentPolicySha256();
  const now=Date.UTC(2026,11,23,13,0,0),DAY=86400000;
  // 构造跨 6 个独立 UTC 日块的 16 笔已结主账本（10 胜 6 负）以进入自我纠错「初诊参考期」
  const trades=Array.from({length:16},(_,i)=>{
    const win=i<10;
    const tClose=now-(i%6)*DAY-3600000;
    return {
      id:`tk_${i}`,sym:i%2===0?'BTCUSDT':'ETHUSDT',base:i%2===0?'BTC':'ETH',
      tag:i%2===0?'主跌反抽压力高空':'右侧EMA50破位确认',side:'short',execMode:'limit',style:'swing',
      sizingMode:'fixed_margin',accountUsd:500,marginUsd:500,leverage:10,unitRiskAtFill:90,riskUsd:90,
      entry:45000,sl:45800,tp1:44100,tp2:43200,costPct:0.1,
      replayVersion:1,auditComplete:true,auditError:'',status:win?'be_win':'sl_loss',
      realizedR:win?0.72:-1.0,pnlUsd:win?64.8:-90,
      policySha256:polSha,openedAt:tClose-7200000,filledAt:tClose-5400000,closedAt:tClose
    };
  });
  const rtSrc=runner.createRuntime({storageInit:{oif_risk_cfg:JSON.stringify({policySha256:polSha,freezeEpoch:now-10*DAY}),oif_live_ledger_v3:JSON.stringify(trades)}});
  const snap=runner.buildSnapshot(rtSrc,{startedAt:now-1500,finishedAt:now,auditOnly:false,newStudy21Added:0,runsTotal:841});
  snap.study21Summary={
    version:'focus-21.1',total:295,active:0,
    arms:{base72:{n:84,win:58.3,ev:0.17,pf:1.42,dd:11},base50:{n:85,win:57.6,ev:0.19,pf:1.46,dd:9.39},sel72:{n:3,win:66.7,ev:0.23,pf:1.68,dd:1},sel50:{n:3,win:66.7,ev:0.06,pf:1.19,dd:1}},
    health:[{tag:'主跌反抽压力高空',all:{n:25,win:64,ev:0.30,pf:1.83,dd:5,streak:3},d30:{n:25,win:64},status:'研究观察'}]
  };

  // 空本机浏览器加载 Tokyo 快照：自动切换到 Tokyo 24h 前向验证与自我纠错体检
  const rtUi=runner.createRuntime({});
  rtUi.ctx.DECIDE.daemonSnap=snap;
  const localSum=rtUi.ctx.__daemon.ledgerSummary();
  a.equal(localSum.verifiedCnt,0,'本机 localStorage 账本必须保持纯净 0 笔不被污染');
  const lvAuto=rtUi.ctx.__daemon.resolveLedgerView(localSum);
  a.equal(lvAuto.isTokyo,true);
  a.equal(lvAuto.sum.currentCohortVerifiedCnt,16);

  const ledgerHtml=rtUi.ctx.__daemon.renderLedgerSection(localSum);
  a.ok(ledgerHtml.includes('Tokyo 24h · 已跑 841 轮'));
  a.ok(ledgerHtml.includes('当前政策 <b>16/30笔</b>'));
  a.ok(ledgerHtml.includes('路径胜率 <b>63%</b>'));
  a.ok(ledgerHtml.includes('data-dc-lsrc="tokyo"'));
  a.ok(ledgerHtml.includes('初诊参考期 (16/30笔'));
  a.ok(ledgerHtml.includes('<svg '),'Tokyo 模式下必须绘制前向已结资金曲线');

  const s21Html=rtUi.ctx.__daemon.renderStudy21Card();
  a.ok(s21Html.includes('🛰️ Tokyo 24h'));
  a.ok(s21Html.includes('已录 295 笔'));
  a.ok(s21Html.includes('主跌反抽压力高空'));

  // 兼容旧版快照（缺少 replayVersion / closedMain / marginUsd）也能正常做前向统计与自我纠错
  const legacySnap={
    ...snap,
    closedMain:undefined,
    recentMain:snap.recentMain.map(({replayVersion,sizingMode,marginUsd,leverage,note,...rest})=>rest)
  };
  rtUi.ctx.DECIDE.daemonSnap=legacySnap;
  const anaLegacy=rtUi.ctx.getSelfReviewAnalysis('tokyo');
  a.equal(anaLegacy.readiness.currentVerifiedN,16,'旧格式 Tokyo 快照经规范化回填后仍须完整计入自我纠错体检');
  a.equal(anaLegacy.readiness.stage,'early_diagnostic');
  a.equal(anaLegacy.readiness.uniqueUtcDaysCurrent,6);
  const expTokyo=rtUi.ctx.exportFullLedgerJson();
  a.equal(expTokyo.schemaVersion,'ledger-export-v2-tokyo');

  // 手动切换回本机账本：立即恢复 0/30 笔本机视图
  rtUi.ctx.DECIDE.ledgerSource='local';
  const localHtml=rtUi.ctx.__daemon.renderLedgerSection(localSum);
  a.ok(localHtml.includes('当前政策 <b>0/30笔</b>'));
  a.ok(!localHtml.includes('Tokyo 24h · 已跑 841 轮'));
  const s21LocalHtml=rtUi.ctx.__daemon.renderStudy21Card();
  a.ok(s21LocalHtml.includes('已录 0 笔'));
});

test('Tokyo 守护默认启用 C1 结构优先·自选杠杆（支持 --sl-policy 覆写、严格隔离旧政策）且加密扫描池扩容至 64 币',async()=>{
  const os=require('node:os');
  /* 1) CLI 参数默认启用 structural_auto_lev，且允许显式切回 precision_tight */
  const defCfg=runner.parseArgs([]);
  a.equal(defCfg.slPolicyMode,'structural_auto_lev');
  a.equal(runner.parseArgs(['--sl-policy','precision_tight']).slPolicyMode,'precision_tight');

  /* 2) 从旧 precision_tight 状态切换至 C1 时生成新政策指纹与新冻结纪元，旧 9 笔严格隔离不计入新进度 */
  const tmpDir=fs.mkdtempSync(path.join(os.tmpdir(),'oi-c1-switch-'));
  const statePath=path.join(tmpDir,'state.json');
  const outPath=path.join(tmpDir,'snap.json');
  const now=Date.UTC(2026,11,30,15,0,0);
  const probe=runner.createRuntime({});
  const oldSha=probe.ctx.currentPolicySha256();
  const oldTrades=Array.from({length:9},(_,i)=>({
    id:'old_'+i,sym:'BTCUSDT',base:'BTC',tag:'顺势回踩闭线确认',side:'long',execMode:'limit',style:'swing',
    sizingMode:'fixed_margin',slPolicyMode:'precision_tight',accountUsd:500,marginUsd:500,leverage:10,
    unitRiskAtFill:90,riskUsd:90,entry:48000,sl:47200,tp1:49000,tp2:50000,costPct:0.1,
    replayVersion:1,auditComplete:true,auditError:'',status:i<5?'be_win':'sl_loss',
    realizedR:i<5?0.6:-1.0,pnlUsd:i<5?54:-90,
    policySha256:oldSha,freezeEpoch:now-7*86400000,openedAt:now-3600000*(i+2),filledAt:now-3600000*(i+2),closedAt:now-3600000*(i+1)
  }));
  fs.writeFileSync(statePath,JSON.stringify({
    schema:'oi-shadow-state-v1',updatedAt:now-60000,meta:{runsTotal:1496},
    storage:{
      oif_risk_cfg:JSON.stringify({slPolicyMode:'precision_tight',policySha256:oldSha,freezeEpoch:now-7*86400000}),
      oif_live_ledger_v3:JSON.stringify(oldTrades)
    }
  }),'utf8');
  try{
    const {snap}=await runner.runCycle(
      {state:statePath,out:outPath,style:'swing',scope:'crypto',slPolicyMode:'structural_auto_lev',autoTrackMode:'bucket_cap',auditOnly:true},
      {noWrite:true,jget:async()=>[]}
    );
    a.equal(snap.run.slPolicyMode,'structural_auto_lev');
    a.equal(snap.policy.snapshot.slPolicyMode,'structural_auto_lev');
    a.notEqual(snap.policy.policySha256,oldSha,'切换 C1 必须生成新政策指纹');
    a.equal(snap.mainSummary.verifiedCnt,9,'历史已结总笔数完整保留');
    a.equal(snap.mainSummary.currentPolicyVerifiedCnt,0,'旧 precision_tight 9 笔严禁混入新 C1 0/30 进度');
    const rtCard=runner.createRuntime({});
    rtCard.ctx.DECIDE.daemonSnap=snap;
    a.ok(rtCard.ctx.__daemon.renderDaemonShadowCard().includes('🛡️C1自选杠杆'));
  }finally{
    fs.rmSync(tmpDir,{recursive:true,force:true});
  }

  /* 3) 加密扫描池扩容校验：80 个合格 USDT 永续中，crypto 范围取满 64 币、all 范围加密切片取满 52 币 */
  const exSyms=Array.from({length:80},(_,i)=>({symbol:`ALT${i}USDT`,status:'TRADING',contractType:'PERPETUAL',quoteAsset:'USDT'}));
  exSyms.push({symbol:'BTCUSDT',status:'TRADING',contractType:'PERPETUAL',quoteAsset:'USDT'});
  const tickers=exSyms.map((s,i)=>({symbol:s.symbol,lastPrice:'10',priceChangePercent:String((80-i)*0.2),quoteVolume:String(30e6+(80-i)*1e6),closeTime:now}));
  const prems=exSyms.map(s=>({symbol:s.symbol,markPrice:'10',indexPrice:'10',lastFundingRate:'0.0001',nextFundingTime:now+3600000,time:now}));
  const books=exSyms.map(s=>({symbol:s.symbol,bidPrice:'9.999',askPrice:'10.001',time:now}));
  const mkBars=()=>Array.from({length:80},(_,i)=>[now-(80-i)*3600000,'10','10.1','9.9','10','1000',now-(79-i)*3600000-1,'10000',50,'500','5000']);
  const jgetMock=async u=>{
    if(u.includes('exchangeInfo'))return {symbols:exSyms};
    if(u.includes('ticker/24hr'))return tickers;
    if(u.includes('premiumIndex'))return prems;
    if(u.includes('bookTicker'))return books;
    if(u.includes('klines'))return mkBars();
    return null;
  };
  const rtPool=runner.createRuntime({jget:jgetMock});
  rtPool.ctx.DECIDE.scope='crypto';
  const cryptoPool=await rtPool.ctx.__daemon.gatherUniverse();
  a.equal(cryptoPool.length,64,'crypto 范围扫描池必须扩容至 64 币');
  rtPool.ctx.DECIDE.scope='all';
  const allPool=await rtPool.ctx.__daemon.gatherUniverse();
  a.equal(allPool.filter(x=>!x.isStock).length,52,'all 范围加密切片必须扩容至 52 币');
});
