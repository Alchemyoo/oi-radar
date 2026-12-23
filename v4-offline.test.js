'use strict';
// V4 离线验证与多所永续 OI 聚合回归测试：快照 Schema 不变量、扣费数学一致性与前端渲染模块
const test=require('node:test'),a=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const ValidationView=require('./validation-view.js');
const MetaLabelCore=require('./meta-label.js');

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

  /* 路线一消融实证表：保留子集 + 剔除子集严格等于基线全集；滚动重训 (ALLOW_MODEL_DRIFT=1) 仅校验守恒与有限性，解耦行情敏感的经验均值波动 */
  const allowDrift=process.env.ALLOW_MODEL_DRIFT==='1';
  a.ok(v.avwapVpAblation&&Array.isArray(v.avwapVpAblation.rows));
  const abRows=v.avwapVpAblation.rows;
  a.equal(abRows.length,5);
  const baseAb=abRows[0];
  a.equal(baseAb.key,'baseline');
  a.ok(baseAb.n>=200);
  for(const r of abRows.slice(1)){
    a.equal(r.n+r.rejectedN,baseAb.n,`${r.key} 保留数+剔除数须严格等于基线总信号数`);
    a.ok(Number.isFinite(r.meanR),`${r.key} 净均 R 须为有限数值`);
    if(!allowDrift)a.ok(r.meanR>=baseAb.meanR,`${r.key} 二级过滤单笔净期望不低于基线`);
  }

  /* 路线二消融实证表：5m 已成交订单流假承接拦截与被动吸收+Delta拐点分层守恒（滚动重训解耦行情敏感大小关系，防止误阻断数据发布） */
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
  a.ok(Number.isFinite(mfNoTrap.meanR)&&Number.isFinite(mfStd.meanR)&&Number.isFinite(mfStier.meanR),'路线二各分层净均 R 须为有限数值');
  a.equal(mfStd.n+mfStier.n,mfNoTrap.n,'标准有效层 + S级吸收拐点层须精确划分保留全集');
  if(!allowDrift){
    a.ok(mfNoTrap.meanR>=mfBase.meanR,'剔除 5m 假承接陷阱后净均 R 须提升');
    a.ok(mfNoTrap.rejectedMeanR<mfBase.meanR,'被拦截的 5m 假承接陷阱子集净均 R 显著劣于基线');
    a.ok(mfStier.meanR>mfStd.meanR,'S级被动吸收+Delta拐点层净均 R 优于普通层');
  }

  /* 路线三消融实证表与模型指纹自洽：Purged OOF 时序隔离、保留+剔除守恒、有限性与模型指纹一致（解耦行情敏感的经验 AUC 波动，防止离线重训误挂 CI） */
  a.ok(v.metaLabelAblation&&Array.isArray(v.metaLabelAblation.rows));
  const mlDiag=v.metaLabelAblation.diagnostics;
  a.equal(mlDiag.embargoHours,6);
  a.equal(mlDiag.purgedCountPerFold.length,5);
  a.ok(mlDiag.purgedCountPerFold.every(c=>c>0),'每一折均须真实执行跨边界重叠标签清洗(Purge)');
  a.ok(Number.isFinite(mlDiag.oofMetrics.lightgbm.rocAuc)&&mlDiag.oofMetrics.lightgbm.rocAuc>0&&mlDiag.oofMetrics.lightgbm.rocAuc<1,'Purged OOF LightGBM ROC-AUC 须为合法概率区间');
  a.ok(Number.isFinite(mlDiag.oofMetrics.logisticRegression.rocAuc)&&mlDiag.oofMetrics.logisticRegression.rocAuc>0&&mlDiag.oofMetrics.logisticRegression.rocAuc<1,'Purged OOF LR ROC-AUC 须为合法概率区间');
  a.ok(Number.isFinite(mlDiag.oofMetrics.lightgbm.brierScore)&&mlDiag.oofMetrics.lightgbm.brierScore>0&&mlDiag.oofMetrics.lightgbm.brierScore<1,'Purged OOF LightGBM Brier 须为有限正值');
  a.ok(Number.isFinite(mlDiag.oofMetrics.logisticRegression.brierScore)&&mlDiag.oofMetrics.logisticRegression.brierScore>0&&mlDiag.oofMetrics.logisticRegression.brierScore<1,'Purged OOF LR Brier 须为有限正值');
  const mlRows=v.metaLabelAblation.rows;
  a.ok(mlRows.length>=5);
  const mlBase=mlRows[0],mlProd=mlRows.find(r=>r.key==='prod_p12_lgb42');
  a.equal(mlBase.key,'primary_base');
  a.ok(mlBase.n>=200);
  a.ok(mlProd&&mlProd.key==='prod_p12_lgb42');
  for(const r of mlRows.slice(1)){
    a.equal(r.n+r.rejectedN,mlBase.n,`${r.key} 保留数+剔除数须严格等于主信号基线`);
  }
  a.ok(Number.isFinite(mlProd.meanR)&&Number.isFinite(mlProd.rejectedMeanR),'生产元标签过滤子集与剔除子集均 R 须为有限数值');

  const modelRel=process.env.OFFLINE_MODEL_FILE||'meta-label-model.json';
  const modelFile=JSON.parse(fs.readFileSync(path.join(__dirname,modelRel),'utf8'));
  a.equal(modelFile.schemaVersion,1);
  a.equal(modelFile.datasetSha256,v.scope.datasetSha256);
  a.equal(modelFile.modelSha256,v.scope.metaModelSha256);
  if(!allowDrift){
    a.equal(MetaLabelCore.DEFAULT_MODEL.modelSha256,modelFile.modelSha256,'前端内嵌模型指纹须与主分支基线 meta-label-model.json 100% 同步');
  }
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
  a.ok(fs.existsSync(path.join(__dirname,'tools/tokyo/offline-val.service')));
  a.ok(fs.existsSync(path.join(__dirname,'tools/tokyo/offline-val.timer')));
  a.ok(fs.existsSync(path.join(__dirname,'tools/tokyo/offline-val.sh')));
  a.ok(fs.existsSync(path.join(__dirname,'.github/workflows/gex-snapshot.yml')));
  a.ok(fs.existsSync(path.join(__dirname,'tools/tokyo/gex-snapshot.service')));
  a.ok(fs.existsSync(path.join(__dirname,'tools/tokyo/gex-snapshot.timer')));
  a.ok(fs.existsSync(path.join(__dirname,'tools/tokyo/gex-snapshot.sh')));
  a.match(wf,/collect-multi-oi:/,'工作流须将实时多所 OI 独立为单 Job，防止离线校验失败阻断实时 OI 发布');
  a.match(wf,/meta-label-model\.candidate\.json/,'定时离线重训仅允许输出候选模型，严禁静默覆盖生产 meta-label-model.json');
  const multiSh=fs.readFileSync(path.join(__dirname,'tools/tokyo/multi-oi.sh'),'utf8');
  a.doesNotMatch(multiSh,/offline-validator\.py/,'tokyo 实时 multi-oi.sh 必须与离线重训彻底解耦');
  const oiTimer=fs.readFileSync(path.join(__dirname,'tools/tokyo/oi-cache.timer'),'utf8');
  a.match(oiTimer,/02,12,22,32,42,52/,'oi-cache.timer 须每 10 分钟采集一次以严格对齐 15 分钟 TTL');
});

test('路线三跨语言 1e-12 精度同构：Python offline-validator 与 JS MetaLabelCore 的 12 维特征、LightGBM 树路径贡献、NaN 分支及 LR 概率严格恒等',()=>{
  const {execFileSync}=require('node:child_process');
  const OrderFlowCore=require('./orderflow.js');
  let py='python';
  for(const cmd of ['python','python3']){
    try{execFileSync(cmd,['--version'],{stdio:'ignore'});py=cmd;break}catch(e){}
  }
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
model = json.loads((repo / 'meta-label-model.json').read_text(encoding='utf8'))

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
    const jsLgb=MetaLabelCore.evalLgbModel(MetaLabelCore.DEFAULT_MODEL.lightgbm,jsF.vector);
    const jsLr=MetaLabelCore.evalLrModel(MetaLabelCore.DEFAULT_MODEL.logisticRegression,jsF.vector);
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
});

test('验收闭环 M1 / M2 / M3：整列NaN插补保12维不缩维、1h O/H/L/v 变更必改 datasetSha256、软提示模式取消历史硬过滤★门控并补 P12-only 边际对照',()=>{
  const {execFileSync}=require('node:child_process');
  let py='python';
  for(const cmd of ['python','python3']){
    try{execFileSync(cmd,['--version'],{stdio:'ignore'});py=cmd;break}catch(e){}
  }
  const pyM12=`
import importlib.util, sys, numpy as np
from pathlib import Path
from sklearn.preprocessing import StandardScaler
from sklearn.linear_model import LogisticRegression
spec = importlib.util.spec_from_file_location('ov', Path(sys.argv[1]) / 'offline-validator.py')
ov = importlib.util.module_from_spec(spec); spec.loader.exec_module(ov)

# M1：第 12 列整列 NaN 时，fit_safe_median_imputer 必须保持 12 维，LR 导出 12 维系数零 IndexError
rng = np.random.default_rng(42)
X = rng.normal(size=(40, 12))
X[:, 11] = np.nan
y = np.array([0, 1] * 20)
imp, X_imp = ov.fit_safe_median_imputer(X)
assert X_imp.shape == (40, 12), f'expected (40, 12), got {X_imp.shape}'
assert len(imp.statistics_) == 12 and np.all(np.isfinite(imp.statistics_))
X_te_imp = ov.transform_safe_median_imputer(imp, X[:5])
assert X_te_imp.shape == (5, 12) and np.all(np.isfinite(X_te_imp))
sc = StandardScaler(); X_sc = sc.fit_transform(X_imp)
lr = LogisticRegression(C=0.15, max_iter=500, random_state=42).fit(X_sc, y)
assert lr.coef_.shape == (1, 12) and len(sc.mean_) == 12 and len(sc.scale_) == 12

# M2：仅扰动 1h open / high / low / volume 时，datasetSha256 必须逐一变化
mk_b = lambda o,h,l,v: [{'sym': 'BTCUSDT', 'px_d': {0: 100.0}, 'oi_d': {0: 1000.0}, 'bars_1h': [(0, o, h, l, 100.0, v, 1000.0, 20, 550.0)], 'oi_h': {3600000: 50.0}, 'bars_5m': {}}]
base_sha = ov.summarize_bundle_provenance(mk_b(100.0, 101.0, 99.0, 10.0))['datasetSha256']
assert ov.summarize_bundle_provenance(mk_b(100.5, 101.0, 99.0, 10.0))['datasetSha256'] != base_sha, '1h open 变更须改变指纹'
assert ov.summarize_bundle_provenance(mk_b(100.0, 105.0, 99.0, 10.0))['datasetSha256'] != base_sha, '1h high 变更须改变指纹'
assert ov.summarize_bundle_provenance(mk_b(100.0, 101.0, 95.0, 10.0))['datasetSha256'] != base_sha, '1h low 变更须改变指纹'
assert ov.summarize_bundle_provenance(mk_b(100.0, 101.0, 99.0, 25.0))['datasetSha256'] != base_sha, '1h volume 变更须改变指纹'
print('M1_M2_OK')
`;
  a.equal(execFileSync(py,['-B','-c',pyM12,__dirname],{encoding:'utf8'}).trim(),'M1_M2_OK');

  /* M3：源码新增 p12_only 边际对照行；前端在默认软提示模式下不得对历史硬过滤行标 ★ 门控，且显示软提示声明与 P12-only 基线 */
  const pySrc=fs.readFileSync(path.join(__dirname,'offline-validator.py'),'utf8');
  a.match(pySrc,/'p12_only'/,'offline-validator.py 须包含 P12-only 边际对照行');
  const v=JSON.parse(fs.readFileSync(path.join(__dirname,'validation.json'),'utf8'));
  const htmlSoft=ValidationView.buildValidationHtml(v);
  const sec6=htmlSoft.slice(htmlSoft.indexOf('⑥'));
  a.ok(!sec6.includes('★ 门控'),'默认软提示模式下，路线三历史硬过滤行不得再标 ★ 门控');
  a.match(sec6,/历史硬过滤实验/,'须明确标示为历史硬过滤实验');
  a.match(sec6,/参考 \/ 0\.5R 半仓软提示模式/,'须明确披露当前默认软提示模式边界');
  a.match(sec6, /路线一\/二边际对照|P12-only/, '须展示路线一/二（P12-only）边际对照');
const stripP12 = (x) => Array.isArray(x)
  ? x.filter((r) => !(r && typeof r === 'object' && Object.values(r).includes('p12_only'))).map(stripP12)
  : (x && typeof x === 'object'
    ? Object.fromEntries(Object.entries(x).filter(([k]) => k !== 'p12_only').map(([k, val]) => [k, stripP12(val)]))
    : x);
const htmlLegacy = ValidationView.buildValidationHtml(stripP12(v));
const sec6Legacy = htmlLegacy.slice(htmlLegacy.indexOf('⑥'));
a.match(sec6, /路线一\/二边际对照|P12-only/, '须展示路线一/二（P12-only）边际对照');
const stripP12 = (x) => Array.isArray(x)
  ? x.filter((r) => !(r && typeof r === 'object' && Object.values(r).includes('p12_only'))).map(stripP12)
  : (x && typeof x === 'object'
    ? Object.fromEntries(Object.entries(x).filter(([k]) => k !== 'p12_only').map(([k, val]) => [k, stripP12(val)]))
    : x);
const htmlLegacy = ValidationView.buildValidationHtml(stripP12(v));
const sec6Legacy = htmlLegacy.slice(htmlLegacy.indexOf('⑥'));
a.match(sec6Legacy, /P12-only/, '即使加载旧基线 JSON 也须展示 P12-only 边际对照');
});
