'use strict';
// V4 离线验证与多所永续 OI 聚合回归测试：快照 Schema 不变量、扣费数学一致性与前端渲染模块
const test=require('node:test'),a=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const ValidationView=require('./validation-view.js');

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

  /* 路线一消融实证表：保留子集 + 剔除子集严格等于基线全集，且生产启用项净期望优于基线 */
  a.ok(v.avwapVpAblation&&Array.isArray(v.avwapVpAblation.rows));
  const abRows=v.avwapVpAblation.rows;
  a.equal(abRows.length,5);
  const baseAb=abRows[0];
  a.equal(baseAb.key,'baseline');
  a.ok(baseAb.n>=200);
  for(const r of abRows.slice(1)){
    a.equal(r.n+r.rejectedN,baseAb.n,`${r.key} 保留数+剔除数须严格等于基线总信号数`);
    a.ok(r.meanR>=baseAb.meanR,`${r.key} 二级过滤单笔净期望不低于基线`);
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
  a.ok(mfNoTrap.meanR>=mfBase.meanR,'剔除 5m 假承接陷阱后净均 R 须提升');
  a.ok(mfNoTrap.rejectedMeanR<mfBase.meanR,'被拦截的 5m 假承接陷阱子集净均 R 显著劣于基线');
  a.equal(mfStd.n+mfStier.n,mfNoTrap.n,'标准有效层 + S级吸收拐点层须精确划分保留全集');
  a.ok(mfStier.meanR>mfStd.meanR,'S级被动吸收+Delta拐点层净均 R 优于普通层');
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
});
