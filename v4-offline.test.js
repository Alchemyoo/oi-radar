'use strict';
// V4 离线验证与多所永续 OI 聚合回归测试：快照 Schema 不变量、扣费数学一致性与前端渲染模块
const test=require('node:test'),a=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const ValidationView=require('./validation-view.js');
const MetaLabelCore=require('./meta-label.js');
const {assertOfflineSnapshot,resolveModelArtifact}=require('./tools/offline-test-contract.js');

test('validation.json：大样本实证数据结构完整、扣费净均值与小样本标记严格自洽',()=>{
  const v=JSON.parse(fs.readFileSync(path.join(__dirname,'validation.json'),'utf8'));
  a.equal(v.schemaVersion,1);
  a.equal(v.version,'offline-validation-v1');
  a.ok(v.scope.universeCount>=10);
  a.ok(v.scope.totalDailyObs>=200);
  a.ok(v.scope.totalHourlyObs>=2000);
  const costPct=v.scope.roundTripCostBps/100;

  for(const win of ['1d','2d','3d']){
    const w=v.quadrantValidation[win];
    a.ok(w&&w.quadrants,win);
    for(const q of ['squeeze','trend','flush','cover']){
      const row=w.quadrants[q];
      a.ok(row,`${win}.${q}`);
      a.equal(row.smallSample,row.n<30,`${win}.${q} smallSample`);
      if(row.n>0){
        a.ok(Math.abs((row.grossMeanPct-costPct)-row.netMeanPct)<=0.002,`${win}.${q} 净均值须等于毛均减双边成本`);
      }else{
        a.equal(row.netMeanPct,null);
      }
    }
  }

  const buckets=v.scoreCalibration.buckets;
  a.equal(buckets.length,4);
  for(const b of buckets){
    a.equal(b.smallSample,b.n<30);
    if(b.n>0)a.ok(Math.abs((b.grossMeanPct-costPct)-b.netMeanPct)<=0.002);
  }

  const grid=v.exitGridValidation.rows;
  a.equal(grid.length,9);
  const prod=grid.filter(r=>r.isProdActive);
  a.equal(prod.length,1);
  a.equal(prod[0].tp1WeightPct,72);
  a.equal(prod[0].maxHoldHours,48);

  /* 路线一消融实证表：保留子集 + 剔除子集严格等于基线全集，有符号收益与分区总和自洽（允许负增益） */
  a.ok(v.avwapVpAblation&&Array.isArray(v.avwapVpAblation.rows));
  const abRows=v.avwapVpAblation.rows;
  a.equal(abRows.length,5);
  const baseAb=abRows[0];
  a.equal(baseAb.key,'baseline');
  a.ok(baseAb.n>=200);
  for(const r of abRows.slice(1)){
    a.equal(r.n+r.rejectedN,baseAb.n,`${r.key} 保留数+剔除数须严格等于基线总信号数`);
  }

  /* 路线二消融实证表：5m 已成交订单流假承接拦截与被动吸收+Delta拐点分层守恒 */
  a.ok(v.microOrderflowAblation&&Array.isArray(v.microOrderflowAblation.rows));
  const mfRows=v.microOrderflowAblation.rows;
  a.equal(mfRows.length,4);
  const mfBase=mfRows[0],mfNoTrap=mfRows[1],mfStd=mfRows[2],mfStier=mfRows[3];
  a.equal(mfBase.key,'p1_base');
  a.ok(mfBase.n>=100);
  for(const r of mfRows.slice(1)){
    a.equal(r.n+r.rejectedN,mfBase.n,`${r.key} 保留数+剔除数须严格等于路线一合格基线`);
  }
  a.equal(mfNoTrap.isProdActive,true);
  a.equal(mfStd.n+mfStier.n,mfNoTrap.n,'标准有效层 + S级吸收拐点层须精确划分保留全集');

  /* 路线三消融实证表与模型指纹自洽：Purged OOF 时序隔离、保留+剔除守恒、真实指标与模型报告恒等（不假定优胜） */
  a.ok(v.metaLabelAblation&&Array.isArray(v.metaLabelAblation.rows));
  const mlDiag=v.metaLabelAblation.diagnostics;
  a.equal(mlDiag.embargoHours,6);
  a.equal(mlDiag.purgedCountPerFold.length,5);
  a.ok(mlDiag.purgedCountPerFold.every(c=>c>0),'每一折均须真实执行跨边界重叠标签清洗(Purge)');
  const mlRows=v.metaLabelAblation.rows;
  a.equal(mlRows.length,6);
  const mlBase=mlRows[0],mlP12=mlRows.find(r=>r.key==='p12_only'),mlProd=mlRows.find(r=>r.key==='prod_p12_lgb42');
  a.equal(mlBase.key,'primary_base');
  a.ok(mlBase.n>=200);
  a.ok(mlP12&&mlP12.key==='p12_only','必须披露同事件集路线一/二硬门禁基线 p12_only');
  a.ok(mlProd&&mlProd.key==='prod_p12_lgb42');
  a.equal(mlProd.matchesProductionRule??mlProd.isProdActive,true,'生产规则对照行存在，但候选不冒充生产启用');
  for(const r of mlRows.slice(1)){
    a.equal(r.n+r.rejectedN,mlBase.n,`${r.key} 保留数+剔除数须严格等于主信号基线`);
  }
  const mg=mlDiag.marginalOnRoute12;
  a.ok(mg&&mg.route12BaseN===mlP12.n,'路线一/二通过子集上的 LGB 边际剔除诊断须与 p12_only 样本数对齐');
  a.equal(mg.keptAt42N+mg.marginalRejectedAt42N,mlP12.n,'p12_only 通过集须精确划分为 LGB>=0.42 保留集 + LGB<0.42 边际剔除集');
  a.ok(mlDiag.walkForwardAblation&&Array.isArray(mlDiag.walkForwardAblation.rows)&&mlDiag.walkForwardAblation.rows.length===6,'必须输出纯过去滚动前推 Walk-Forward 6 行消融对照');
  a.equal(mlDiag.walkForwardAblation.rows[0].n,mlDiag.walkForwardMetrics.oosSignals);
  a.ok(typeof mlDiag.probabilityTargetNotice==='string'&&mlDiag.probabilityTargetNotice.includes('幅度'),'必须诚实披露样本加权概率口径');

  const modelFile=JSON.parse(fs.readFileSync(path.join(__dirname,resolveModelArtifact(v)),'utf8'));
  const productionModel=JSON.parse(fs.readFileSync(path.join(__dirname,'meta-label-model.json'),'utf8'));
  assertOfflineSnapshot(v,modelFile,MetaLabelCore,productionModel);
  const previousModel=MetaLabelCore.getActiveModel();
  try{
    a.equal(MetaLabelCore.setActiveModel(productionModel),true,'公开激活 API 仅激活当前生产产物，不激活候选');
    a.equal(MetaLabelCore.getActiveModel().modelSha256,productionModel.modelSha256);
  }finally{a.equal(MetaLabelCore.setActiveModel(previousModel),true)}
  a.equal(modelFile.schemaVersion,1);
  a.equal(modelFile.datasetSha256,v.scope.datasetSha256);
  a.equal(modelFile.modelSha256,v.scope.metaModelSha256);
  a.equal(MetaLabelCore.isValidModel(MetaLabelCore.DEFAULT_MODEL,true),true);
});

test('multi-oi-snapshot.json：多所持仓加总、占比归一与 8h 等效费率极差数学自洽',()=>{
  const m=JSON.parse(fs.readFileSync(path.join(__dirname,'multi-oi-snapshot.json'),'utf8'));
  a.equal(m.schemaVersion,1);
  a.ok(Array.isArray(m.activeVenues)&&m.activeVenues.length>=2);
  a.ok(Array.isArray(m.coins)&&m.coins.length>=30);
  a.ok(m.totals.totalOiUsd>1e9);

  for(const c of m.coins.slice(0,30)){
    const vs=Object.values(c.venues);
    a.equal(vs.length,c.venueCount);
    const sumOi=vs.reduce((s,x)=>s+x.oi,0);
    a.ok(Math.abs(sumOi-c.totalOiUsd)<=1.0,`${c.base} 分所 OI 加总对齐`);
    const sumShare=vs.reduce((s,x)=>s+x.share,0);
    a.ok(Math.abs(sumShare-100)<=0.25,`${c.base} 分所占比和约为 100%`);
    const bnOi=c.venues.binance?.oi||0;
    a.ok(Math.abs(bnOi/c.totalOiUsd*100-c.binanceSharePct)<=0.05,`${c.base} 币安占比准确`);
    const frs=vs.map(x=>x.fr8h).filter(x=>typeof x==='number');
    if(frs.length>=2){
      const sp=(Math.max(...frs)-Math.min(...frs))*10000;
      a.ok(Math.abs(sp-c.frSpreadBps)<=0.05,`${c.base} 8h 费率极差准确`);
    }
  }
});

test('ValidationView：币种映射（含 1000 前缀）、三向排序与离线面板 HTML 转义',()=>{
  const m=JSON.parse(fs.readFileSync(path.join(__dirname,'multi-oi-snapshot.json'),'utf8'));
  const v=JSON.parse(fs.readFileSync(path.join(__dirname,'validation.json'),'utf8'));

  const btc=ValidationView.coinOfMultiOi('BTCUSDT',m);
  a.ok(btc&&btc.base==='BTC');
  const pepe=ValidationView.coinOfMultiOi('1000PEPEUSDT',{coins:[{base:'PEPE',sym:'1000PEPEUSDT',totalOiUsd:100}]});
  a.ok(pepe&&pepe.base==='PEPE');

  const byOff=ValidationView.sortMultiCoins(m.coins,'offbn','');
  a.ok(byOff[0].binanceSharePct<=byOff[byOff.length-1].binanceSharePct);

  const bySpread=ValidationView.sortMultiCoins(m.coins,'spread','');
  a.ok((bySpread[0].frSpreadBps??-1)>=(bySpread[1].frSpreadBps??-1));

  const html=ValidationView.buildValidationHtml({...v,engine:'numpy<script>alert(1)</script>'});
  a.ok(html.includes('numpy&lt;script&gt;'));
  a.ok(!html.includes('<script>alert'));
  a.ok(html.includes('★ 现行'));
  a.ok(html.includes('④ 结构回踩二级过滤消融实证'));
  a.ok(html.includes('⑤ 路线二细粒度已成交订单流消融实证'));
  a.ok(html.includes('⑥ 路线三三重障碍元标签消融实证'));
  a.ok(html.includes('Purged OOF AUC'));
});

test('路线一跨语言同构：Python offline-validator 与 JS SmcCore 的锚定 AVWAP 及 72 柱成交量分布逐点恒等',()=>{
  const {execFileSync}=require('node:child_process');
  const SmcCore=require('./smc.js');
  let py='python';
  for(const cmd of ['python','python3']){
    try{execFileSync(cmd,['--version'],{stdio:'ignore'});py=cmd;break}catch(e){}
  }
  const bars=Array.from({length:110},(_,i)=>{
    const c=200+i*0.35+Math.sin(i*0.42)*6.5;
    const o=c+(i%2?0.8:-0.7),h=Math.max(o,c)+1.9+(i%4)*0.4,l=Math.min(o,c)-1.8-(i%5)*0.35;
    const v=120+(i%11)*25;
    return {t:i*3600000,o,h,l,c,v,q:v*c};
  });
  const jsAv=SmcCore.anchoredVwap(bars,6);
  const jsVp=SmcCore.volumeProfile(bars,109,{win:72,bins:24});
  const jsPath=SmcCore.evalPathwayProfile(jsVp,bars[109].c,bars[109].c+8,3.2,'long');

  const pyCode=`
import importlib.util, json, sys, numpy as np
from pathlib import Path
spec = importlib.util.spec_from_file_location('ov', Path(sys.argv[1]) / 'offline-validator.py')
ov = importlib.util.module_from_spec(spec); spec.loader.exec_module(ov)
bs = json.loads(sys.argv[2])
h = np.array([b['h'] for b in bs], dtype=float)
l = np.array([b['l'] for b in bs], dtype=float)
c = np.array([b['c'] for b in bs], dtype=float)
v = np.array([b['v'] for b in bs], dtype=float)
bull, bear = ov.calc_avwap_causal(h, l, c, v, s_len=6)
vp = ov.calc_vp_causal(h, l, c, v, 109, win=72, n_bins=24)
mx, mn, hw, lvn, inva = ov.eval_pathway_profile(vp, float(c[109]), float(c[109] + 8.0), 3.2, True)
print(json.dumps({
    'bull': [None if np.isnan(x) else float(x) for x in bull],
    'bear': [None if np.isnan(x) else float(x) for x in bear],
    'poc': vp['poc'], 'vah': vp['vah'], 'val': vp['val'],
    'mx': mx, 'mn': mn, 'hw': hw, 'lvn': lvn, 'inva': inva
}))
`;
  const pyOut=JSON.parse(execFileSync(py,['-B','-c',pyCode,__dirname,JSON.stringify(bars)],{encoding:'utf8'}));
  for(let i=0;i<bars.length;i++){
    if(jsAv.bull[i]==null)a.equal(pyOut.bull[i],null);
    else a.ok(Math.abs(jsAv.bull[i]-pyOut.bull[i])<1e-9,`bull[${i}]`);
    if(jsAv.bear[i]==null)a.equal(pyOut.bear[i],null);
    else a.ok(Math.abs(jsAv.bear[i]-pyOut.bear[i])<1e-9,`bear[${i}]`);
  }
  a.ok(Math.abs(jsVp.poc-pyOut.poc)<1e-9,'VP POC 跨语言恒等');
  a.ok(Math.abs(jsVp.vah-pyOut.vah)<1e-9,'VP VAH 跨语言恒等');
  a.ok(Math.abs(jsVp.val-pyOut.val)<1e-9,'VP VAL 跨语言恒等');
  a.ok(Math.abs(jsPath.maxPathDensity-pyOut.mx)<1e-9);
  a.ok(Math.abs(jsPath.meanPathDensity-pyOut.mn)<1e-9);
  a.equal(jsPath.heavyWall,pyOut.hw);
  /* 越界不相交路径（突破历史分布上/下界）跨语言同样返回 0 密度且无重墙，且 5m 数据变更必改变 datasetSha256 */
  const jsOutHi=SmcCore.evalPathwayProfile(jsVp,jsVp.hi+5,jsVp.hi+15,3.2,'long');
  const jsOutLo=SmcCore.evalPathwayProfile(jsVp,jsVp.lo-5,jsVp.lo-15,3.2,'short');
  a.equal(jsOutHi.heavyWall,false);a.equal(jsOutHi.maxPathDensity,0);
  a.equal(jsOutLo.heavyWall,false);a.equal(jsOutLo.maxPathDensity,0);

  const pyProvenanceCheck=`
import importlib.util, json, sys, numpy as np
from pathlib import Path
spec = importlib.util.spec_from_file_location('ov', Path(sys.argv[1]) / 'offline-validator.py')
ov = importlib.util.module_from_spec(spec); spec.loader.exec_module(ov)
vp = {'hist': np.ones(24), 'tot': 24.0, 'lo': 90.0, 'hi': 100.0, 'step': 10.0 / 24.0, 'val': 92.0, 'vah': 98.0}
assert ov.eval_pathway_profile(vp, 100.5, 102.0, 1.0, True)[:3] == (0.0, 0.0, False)
assert ov.eval_pathway_profile(vp, 89.5, 88.0, 1.0, False)[:3] == (0.0, 0.0, False)
b1 = [{'sym': 'BTCUSDT', 'px_d': {0: 100.0}, 'oi_d': {0: 1000.0}, 'bars_1h': [(0, 100, 101, 99, 100, 10, 1000)], 'oi_h': {3600000: 50.0}, 'bars_5m': {0: (0, 100, 101, 99, 100, 10, 1000.0, 20, 620.0, 240.0)}}]
b2 = [{'sym': 'BTCUSDT', 'px_d': {0: 100.0}, 'oi_d': {0: 1000.0}, 'bars_1h': [(0, 100, 101, 99, 100, 10, 1000)], 'oi_h': {3600000: 50.0}, 'bars_5m': {0: (0, 100, 101, 99, 100, 10, 1000.0, 20, 500.0, 0.0)}}]
p1 = ov.summarize_bundle_provenance(b1)
p2 = ov.summarize_bundle_provenance(b2)
assert p1['datasetSha256'] != p2['datasetSha256'], '5m Delta 变化必须改变 datasetSha256'
assert p1['totalMicro5mBars'] == 1 and p1['ablationSpecVersion']
print('PROV_OK')
`;
  a.equal(execFileSync(py,['-B','-c',pyProvenanceCheck,__dirname],{encoding:'utf8'}).trim(),'PROV_OK');
});

test('路线二跨语言同构：Python analyze_micro_5m_window 与 JS OrderFlowCore.analyzeWindow 逐字段严格恒等',()=>{
  const {execFileSync}=require('node:child_process');
  const OrderFlowCore=require('./orderflow.js');
  let py='python';
  for(const cmd of ['python','python3']){
    try{execFileSync(cmd,['--version'],{stdio:'ignore'});py=cmd;break}catch(e){}
  }
  const IV=OrderFlowCore.FIVE_M_MS;
  const mkCase=(fn)=>Array.from({length:36},(_,i)=>{
    const d=fn(i);
    return {t:i*IV,endT:(i+1)*IV-1,o:d.o,h:d.h,l:d.l,c:d.c,v:d.q/d.c,q:d.q,trades:d.trades||100,tbq:(d.q+d.delta)/2,delta:d.delta};
  });
  const cases=[
    {side:'long',bars:mkCase(i=>i===22?{o:98.4,h:98.6,l:97.2,c:98.3,q:320000,delta:-70000}:(i===23?{o:98.3,h:99.3,l:98.2,c:99.1,q:270000,delta:52000}:(i>=33?{o:99.5,h:100.5,l:99.4,c:100.3,q:310000,delta:46000,trades:80}:{o:99.3,h:99.9,l:99.0,c:99.5,q:200000,delta:5000})))},
    {side:'long',bars:mkCase(i=>i>=33?{o:100.4,h:100.5,l:98.7,c:98.9,q:420000,delta:-95000}:{o:100.1,h:100.9,l:99.8,c:100.4,q:200000,delta:12000})},
    {side:'short',bars:mkCase(i=>i===32?{o:100.2,h:100.5,l:98.2,c:99.9,q:380000,delta:-65000}:(i===35?{o:99.9,h:100.8,l:99.8,c:100.6,q:250000,delta:40000}:{o:100.3,h:100.8,l:99.9,c:100.2,q:200000,delta:-8000}))},
    {side:'long',bars:mkCase(i=>i<24?{o:100,h:100.5,l:99.6,c:100.1,q:200000,delta:10000}:(i<30?{o:100.0,h:100.4,l:99.8,c:100.2,q:200000,delta:18000}:{o:100.2,h:100.6,l:100.0,c:100.35,q:220000,delta:-26000}))}
  ];
  const pyCode=`
import importlib.util, json, sys
from pathlib import Path
spec = importlib.util.spec_from_file_location('ov', Path(sys.argv[1]) / 'offline-validator.py')
ov = importlib.util.module_from_spec(spec); spec.loader.exec_module(ov)
cases = json.loads(sys.argv[2])
out = [ov.analyze_micro_5m_window(c['bars'], c['side'] == 'long') for c in cases]
print(json.dumps(out))
`;
  const pyOut=JSON.parse(execFileSync(py,['-B','-c',pyCode,__dirname,JSON.stringify(cases)],{encoding:'utf8'}));
  for(let idx=0;idx<cases.length;idx++){
    const jsRes=OrderFlowCore.analyzeWindow(cases[idx].bars,cases[idx].side,{intervalMs:IV,baseCount:24,focusCount:12});
    const pyRes=pyOut[idx];
    for(const k of ['usable','aboveMicroVwap','bleedTrap','opposingWallTrap','cvdDivergenceTrap','trap','passiveAbsorption','deltaInflection','highConviction','grade']){
      a.equal(jsRes[k],pyRes[k],`case#${idx}.${k}`);
    }
    for(const fk of ['microVwap','h1DeltaPct','h2DeltaPct','tail3DeltaPct','tail2DeltaPct','lastDeltaPct','clipRatio']){
      a.ok(Math.abs(jsRes[fk]-pyRes[fk])<1e-9,`case#${idx}.${fk}: js=${jsRes[fk]} py=${pyRes[fk]}`);
    }
  }
});

test('离线验证工作流与服务端定时配置齐全',()=>{
  const wf=fs.readFileSync(path.join(__dirname,'.github/workflows/offline-validation.yml'),'utf8');
  a.match(wf,/multi-oi-collector\.py/);
  a.match(wf,/offline-validator\.py/);
  a.match(wf,/v4-offline\.test\.js/);
  a.ok(fs.existsSync(path.join(__dirname,'tools/tokyo/multi-oi.service')));
  a.ok(fs.existsSync(path.join(__dirname,'tools/tokyo/multi-oi.timer')));
  a.ok(fs.existsSync(path.join(__dirname,'tools/tokyo/multi-oi.sh')));
  a.ok(fs.existsSync(path.join(__dirname,'.github/workflows/gex-snapshot.yml')));
  a.ok(fs.existsSync(path.join(__dirname,'tools/tokyo/gex-snapshot.service')));
  a.ok(fs.existsSync(path.join(__dirname,'tools/tokyo/gex-snapshot.timer')));
  a.ok(fs.existsSync(path.join(__dirname,'tools/tokyo/gex-snapshot.sh')));
  a.match(wf,/(?:meta-label-(?:model|candidate)\.json|offline-candidate\.py)/,'工作流显式使用模型产物或候选隔离包装器');
});

test('路线三跨语言 1e-12 精度同构：Python offline-validator 与 JS MetaLabelCore 的 12 维特征、LightGBM 树路径贡献、NaN 分支及 LR 概率严格恒等',()=>{
  const {execFileSync}=require('node:child_process');
  const OrderFlowCore=require('./orderflow.js');
  let py='python';
  for(const cmd of ['python','python3']){
    try{execFileSync(cmd,['--version'],{stdio:'ignore'});py=cmd;break}catch(e){}
  }
  const snapshot=JSON.parse(fs.readFileSync(path.join(__dirname,'validation.json'),'utf8'));
  const externalModel=JSON.parse(fs.readFileSync(path.join(__dirname,resolveModelArtifact(snapshot)),'utf8'));
  a.equal(MetaLabelCore.isValidModel(externalModel,true),true,'跨语言双方必须使用同一严格校验的外部模型');
  const H=MetaLabelCore.HOUR_MS,M5=OrderFlowCore.FIVE_M_MS;
  const bars1h=Array.from({length:110},(_,i)=>{
    const c=180+i*0.28+Math.sin(i*0.39)*5.4+Math.cos(i*0.17)*2.1;
    const o=c+(i%2?-0.65:0.55);
    const h=Math.max(o,c)+1.6+(i%4)*0.35;
    const l=Math.min(o,c)-1.5-(i%5)*0.30;
    const v=220+(i%9)*35;
    const q=v*c;
    const tbq=q*(0.46+(i%7)*0.018);
    return {t:i*H,endT:(i+1)*H-1,o,h,l,c,v,q,trades:300+i,tbq,delta:2*tbq-q};
  });
  const lastT=bars1h[109].t;
  const bars5m=Array.from({length:36},(_,m)=>{
    const t=lastT+(m-24)*M5;
    const c=210+Math.sin(m*0.45)*1.4+(m>=30?0.6:0);
    const o=c-(m>=30?0.25:-0.1);
    const h=Math.max(o,c)+0.45,l=Math.min(o,c)-(m===22?1.25:0.40);
    const q=180000+(m===22?160000:(m>=33?140000:0));
    const delta=m===22?-48000:(m===23?39000:(m>=33?32000:4000));
    const tbq=(q+delta)/2;
    return {t,endT:t+M5-1,o,h,l,c,v:q/c,q,trades:110,tbq,delta};
  });

  const entryL=bars1h[109].c,tp1L=entryL+4.8;
  const entryS=bars1h[109].c,tp1S=entryS-4.8;
  const mfLong=OrderFlowCore.analyzeWindow(bars5m,'long',{intervalMs:M5,baseCount:24,focusCount:12});
  const mfShort=OrderFlowCore.analyzeWindow(bars5m,'short',{intervalMs:M5,baseCount:24,focusCount:12});

  const jsFeatL=MetaLabelCore.extractFeatures(bars1h,'long',{intervalMs:H,entry:entryL,tp1:tp1L,flow5m:mfLong});
  const jsFeatS=MetaLabelCore.extractFeatures(bars1h,'short',{intervalMs:H,entry:entryS,tp1:tp1S,flow5m:mfShort});
  const barsNoTbq=bars1h.map((b,idx)=>idx===108?{...b,tbq:null,delta:null}:b);
  const jsFeatMissing=MetaLabelCore.extractFeatures(barsNoTbq,'long',{intervalMs:H,entry:entryL,tp1:tp1L,flow5m:{usable:false}});

  a.equal(jsFeatL.usable,true);a.equal(jsFeatL.partialFeatures,false);
  a.equal(jsFeatS.usable,true);a.equal(jsFeatS.partialFeatures,false);
  a.equal(jsFeatMissing.usable,true);a.equal(jsFeatMissing.partialFeatures,true);
  a.deepEqual(jsFeatMissing.missingKeys,['ltf_cvd4_dir','m5_flow_score']);

  const pyCode=`
import importlib.util, json, sys, numpy as np
from pathlib import Path
repo = Path(sys.argv[1])
spec = importlib.util.spec_from_file_location('ov', repo / 'offline-validator.py')
ov = importlib.util.module_from_spec(spec); spec.loader.exec_module(ov)
payload = json.load(sys.stdin)
model_artifact = json.loads((repo / 'validation.json').read_text(encoding='utf8'))['scope'].get('metaModelArtifact', 'meta-label-model.json')
model = json.loads((repo / model_artifact).read_text(encoding='utf8'))

def run_extract(bs, m5, is_long, en, tp1):
    h = np.array([b['h'] for b in bs], dtype=float)
    l = np.array([b['l'] for b in bs], dtype=float)
    c = np.array([b['c'] for b in bs], dtype=float)
    v = np.array([b['v'] for b in bs], dtype=float)
    q = np.array([np.nan if b.get('q') is None else float(b['q']) for b in bs], dtype=float)
    tbq = np.array([np.nan if b.get('tbq') is None else float(b['tbq']) for b in bs], dtype=float)
    e20, e50 = ov.vec_ema(c, 20), ov.vec_ema(c, 50)
    atr = ov.vec_wilder_atr(h, l, c, 14)
    rsi = ov.vec_wilder_rsi(c, 14)
    adx = ov.vec_wilder_adx(h, l, c, 14)
    b_av, s_av = ov.calc_avwap_causal(h, l, c, v, s_len=6)
    mf = ov.analyze_micro_5m_window(m5, is_long) if m5 is not None else {'usable': False}
    vec = ov.extract_meta_features_at(h, l, c, v, q, tbq, e20, e50, atr, rsi, adx, b_av, s_av, len(bs)-1, is_long, en, tp1, mf)
    lgb_p, lgb_raw, lgb_base, lgb_c = ov.eval_serialized_lgb(model['lightgbm'], vec)
    lr_p, lr_raw, lr_base, lr_c = ov.eval_serialized_lr(model['logisticRegression'], vec)
    clean_vec = [None if (x is None or (isinstance(x, float) and np.isnan(x))) else float(x) for x in vec]
    return {'vec': clean_vec, 'lgb': [lgb_p, lgb_raw, lgb_base, lgb_c], 'lr': [lr_p, lr_raw, lr_base, lr_c]}

print(json.dumps({
    'long': run_extract(payload['bars1h'], payload['bars5m'], True, payload['entryL'], payload['tp1L']),
    'short': run_extract(payload['bars1h'], payload['bars5m'], False, payload['entryS'], payload['tp1S']),
    'missing': run_extract(payload['barsNoTbq'], None, True, payload['entryL'], payload['tp1L']),
}))
`;
  const pyOut=JSON.parse(execFileSync(py,['-B','-c',pyCode,__dirname],{
    input:JSON.stringify({bars1h,bars5m,barsNoTbq,entryL,tp1L,entryS,tp1S}),
    encoding:'utf8'
  }));

  for(const [tag,jsF,pyCase] of [['long',jsFeatL,pyOut.long],['short',jsFeatS,pyOut.short],['missing',jsFeatMissing,pyOut.missing]]){
    for(let j=0;j<12;j++){
      if(pyCase.vec[j]===null)a.equal(jsF.vector[j],null,`${tag}.feat[${j}] null`);
      else a.ok(Math.abs(jsF.vector[j]-pyCase.vec[j])<1e-12,`${tag}.feat[${j}]: js=${jsF.vector[j]} py=${pyCase.vec[j]}`);
    }
    const jsLgb=MetaLabelCore.evalLgbModel(externalModel.lightgbm,jsF.vector);
    const jsLr=MetaLabelCore.evalLrModel(externalModel.logisticRegression,jsF.vector);
    a.ok(Math.abs(jsLgb.prob-pyCase.lgb[0])<1e-12,`${tag}.lgb.prob`);
    a.ok(Math.abs(jsLgb.rawMargin-pyCase.lgb[1])<1e-12,`${tag}.lgb.rawMargin`);
    a.ok(Math.abs(jsLgb.baseMargin-pyCase.lgb[2])<1e-12,`${tag}.lgb.baseMargin`);
    const sumC=jsLgb.contribs.reduce((s,x)=>s+x,0);
    a.ok(Math.abs((jsLgb.baseMargin+sumC)-jsLgb.rawMargin)<1e-12,`${tag}.lgb 树路径加性特征贡献严格守恒`);
    a.ok(Math.abs(jsLr.prob-pyCase.lr[0])<1e-12,`${tag}.lr.prob`);
    a.ok(Math.abs(jsLr.rawMargin-pyCase.lr[1])<1e-12,`${tag}.lr.rawMargin`);
    for(let j=0;j<12;j++){
      a.ok(Math.abs(jsLgb.contribs[j]-pyCase.lgb[3][j])<1e-12,`${tag}.lgb.contrib[${j}]`);
      a.ok(Math.abs(jsLr.contribs[j]-pyCase.lr[3][j])<1e-12,`${tag}.lr.contrib[${j}]`);
    }
  }

  /* M1 & M2 回归门禁：1h O/H/L/baseVolume 扰动必须改变 datasetSha256；全列 NaN 时固定 12 维插补与标准化器严禁删列 */
  const pyBoundCode=`
import importlib.util, json, sys, numpy as np
from pathlib import Path
repo = Path(sys.argv[1])
spec = importlib.util.spec_from_file_location('ov', repo / 'offline-validator.py')
ov = importlib.util.module_from_file = importlib.util.module_from_spec(spec); spec.loader.exec_module(ov)
H = ov.HOUR_MS
base_b = [{'sym':'TESTUSDT','px_d':{0:100.0},'oi_d':{0:1000.0},'oi_h':{H:1000.0},'bars_1h':[[0,100.0,105.0,95.0,102.0,50.0,5100.0,120,2800.0]],'bars_5m':{}}]
sha0 = ov.summarize_bundle_provenance(base_b)['datasetSha256']
diffs = []
for idx in (1, 2, 3, 5):
    b2 = json.loads(json.dumps(base_b))
    b2[0]['px_d'] = {int(k):v for k,v in b2[0]['px_d'].items()}
    b2[0]['oi_d'] = {int(k):v for k,v in b2[0]['oi_d'].items()}
    b2[0]['oi_h'] = {int(k):v for k,v in b2[0]['oi_h'].items()}
    b2[0]['bars_5m'] = {}
    b2[0]['bars_1h'][0][idx] *= 1.1
    diffs.append(ov.summarize_bundle_provenance(b2)['datasetSha256'] != sha0)

X = np.random.RandomState(42).randn(40, 12)
X[:, 10] = np.nan
X[:, 11] = np.nan
imp = ov._FixedDimMedianImputer().fit(X)
sc = ov._FixedDimStandardScaler().fit(imp.transform(X))
Xt = sc.transform(imp.transform(X))
print(json.dumps({'m2Diffs': diffs, 'medLen': len(imp.statistics_), 'meanLen': len(sc.mean_), 'scaleLen': len(sc.scale_), 'xtShape': list(Xt.shape), 'allFinite': bool(np.all(np.isfinite(Xt)))}))
`;
  const boundRes=JSON.parse(execFileSync(py,['-B','-c',pyBoundCode,__dirname],{encoding:'utf8'}));
  a.deepEqual(boundRes.m2Diffs,[true,true,true,true],'1h open/high/low/baseVolume 任何一项变化均须改变 datasetSha256');
  a.equal(boundRes.medLen,12);
  a.equal(boundRes.meanLen,12);
  a.equal(boundRes.scaleLen,12);
  a.deepEqual(boundRes.xtShape,[40,12]);
  a.equal(boundRes.allFinite,true);
});
