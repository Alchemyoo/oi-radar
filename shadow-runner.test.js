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
