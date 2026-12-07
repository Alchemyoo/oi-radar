'use strict';
// Synthetic adversarial fixtures are in-memory only; never rewrite published observations.
const test=require('node:test'),a=require('node:assert/strict');
const Core=require('./meta-label.js');
const {assertOfflineSnapshot,assertRows,resolveModelArtifact}=require('./tools/offline-test-contract.js');
const fresh=()=>{
  const v=structuredClone(require('./validation.json'));
  return {v,m:structuredClone(require('./'+resolveModelArtifact(v))),p:structuredClone(require('./meta-label-model.json'))};
};
function syncReport(v,m){m.trainingSummary={...m.trainingSummary,...structuredClone(v.metaLabelAblation.diagnostics)}}
function unfavorableFixture(){
  const {v,m,p}=fresh(),d=v.metaLabelAblation.diagnostics,rows=v.metaLabelAblation.rows,base=rows[0];
  for(const r of rows){
    const mean=r.key==='primary_base'||r.key==='p12_only'?0:(r.key==='prod_p12_lgb53'?-0.2:-0.1);
    r.meanR=r.n?mean:null;r.totR=r.n*mean;r.pf=r.n?(mean<0?0.9:1):null;r.tStat=r.n?mean:null;
    r.rejectedMeanR=r.rejectedN?-r.totR/r.rejectedN:null;
  }
  const p12=rows.find(r=>r.key==='p12_only'),p42=rows.find(r=>r.key==='prod_p12_lgb42'),p53=rows.find(r=>r.key==='prod_p12_lgb53'),mg=d.marginalOnRoute12;
  for(const [prefix,r] of [['route12',p12],['keptAt42',p42]])for(const [suffix,k] of [['MeanR','meanR'],['TotR','totR']])mg[prefix+suffix]=r[k];
  mg.keptAt53MeanR=p53.meanR;
  for(const cut of ['42','53']){
    const r=cut==='42'?p42:p53,n=mg[`marginalRejectedAt${cut}N`];
    mg[`marginalRejectedAt${cut}MeanR`]=n?(p12.totR-r.totR)/n:null;
  }
  mg.marginalRejectedAt42TotR=p12.totR-p42.totR;mg.meanRDeltaVsRoute12=p42.n?p42.meanR-p12.meanR:null;
  d.oofMetrics.lightgbm={rocAuc:0.4,brierScore:0.3,logLoss:0.8};
  d.oofMetrics.logisticRegression={rocAuc:0.6,brierScore:0.2,logLoss:0.6};
  syncReport(v,m);return {v,m,p};
}
test('离线契约接受真实不利方向：合成 LGB 劣于 LR、负边际增益，不篡改产物',()=>{
  const {v,m,p}=unfavorableFixture();
  a.ok(v.metaLabelAblation.diagnostics.oofMetrics.lightgbm.rocAuc<v.metaLabelAblation.diagnostics.oofMetrics.logisticRegression.rocAuc);
  a.ok(v.metaLabelAblation.diagnostics.marginalOnRoute12.meanRDeltaVsRoute12<0);
  a.doesNotThrow(()=>assertOfflineSnapshot(v,m,Core,p));
  // Route 1/2 contracts must also accept a losing retained subset.
  const row={key:'base',label:'synthetic base',n:200,retainPct:100,winRate:50,meanR:0,totR:0,pf:1,tStat:0,rejectedN:0,rejectedMeanR:null,isProdActive:false};
  a.doesNotThrow(()=>assertRows([row,{...row,key:'losing',n:100,retainPct:50,meanR:-1,totR:-100,pf:0.5,tStat:-1,rejectedN:100,rejectedMeanR:1}],'synthetic negative uplift'));
});
test('离线契约拒绝缺失、非有限、有符号收益/分区/诊断/模型指纹不一致',()=>{
  const mutations=[
    ({v})=>{delete v.metaLabelAblation.diagnostics.oofMetrics.lightgbm.rocAuc},
    ({v})=>{v.metaLabelAblation.diagnostics.oofMetrics.lightgbm.brierScore=NaN},
    ({v})=>{v.avwapVpAblation.rows[1].meanR=Infinity},
    ({v})=>{delete v.microOrderflowAblation.rows[1].rejectedMeanR},
    ({v})=>{v.metaLabelAblation.rows[1].totR+=100},
    ({v})=>{v.microOrderflowAblation.rows[2].n++},
    ({v})=>{v.metaLabelAblation.diagnostics.marginalOnRoute12.meanRDeltaVsRoute12+=1},
    ({v})=>{v.metaLabelAblation.diagnostics.purgedCountPerFold[0]=0},
    ({v})=>{v.scope.hourlyBarsPerSymbol=719},
    ({v})=>{v.scope.metaModelSha256='0'.repeat(64)},
    ({m})=>{m.trainingSummary.oofMetrics.lightgbm.rocAuc+=0.01},
    ({m})=>{m.scopeNotice='out-of-domain experiment'},
    ({m})=>{m.thresholds.vetoBelow=0.41;m.modelSha256=Core.computeModelSha256(m)}
  ];
  for(const [i,mutate] of mutations.entries()){const f=fresh();mutate(f);a.throws(()=>assertOfflineSnapshot(f.v,f.m,Core,f.p),`mutation ${i} rejected`)}
});
test('外部模型严格密码校验及激活：不同内嵌指纹合法，篡改拒绝且保留上一模型',async()=>{
  const previous=Core.getActiveModel(),external=structuredClone(require('./meta-label-model.json'));
  // A different provenance identity is valid when its own core hash is recomputed.
  external.datasetSha256='a'.repeat(64);external.modelSha256=Core.computeModelSha256(external);
  a.notEqual(external.modelSha256,Core.DEFAULT_MODEL.modelSha256);
  a.equal(Core.isValidModel(external,true),true);
  try{
    a.equal(Core.setActiveModel(external),true);a.equal(Core.getActiveModel().modelSha256,external.modelSha256);
    const bad=structuredClone(external);bad.lightgbm.trees[0].ev+=0.125;
    a.equal(Core.isValidModel(bad,true),false);a.equal(Core.setActiveModel(bad),false);
    a.equal(Core.getActiveModel().modelSha256,external.modelSha256);
    const oldFetch=global.fetch;
    try{
      global.fetch=async()=>({ok:true,json:async()=>external});a.equal(await Core.syncExternalModel('fixture.json'),true);
      global.fetch=async()=>({ok:true,json:async()=>bad});a.equal(await Core.syncExternalModel('fixture.json'),false);
      a.equal(Core.getActiveModel().modelSha256,external.modelSha256);
      global.fetch=async()=>({ok:false});a.equal(await Core.syncExternalModel('fixture.json'),false);
    }finally{global.fetch=oldFetch}
    a.equal(Core.isValidModel(Core.DEFAULT_MODEL,true),true);
    a.equal(Core.computeModelSha256(Core.DEFAULT_MODEL),Core.DEFAULT_MODEL.modelSha256);
  }finally{a.equal(Core.setActiveModel(previous),true)}
});

test('候选研究政策：独立模型身份、未启用生产、原生训练摘要与发布注解一致',()=>{
  const {v,m,p}=fresh();
  v.scope.metaModelArtifact='meta-label-candidate.json';
  v.scope.modelPublication='candidate-only';v.scope.productionModelSha256=p.modelSha256;
  // Synthetic identity only: never write this fixture or activate it as production.
  m.datasetSha256='b'.repeat(64);m.modelSha256=Core.computeModelSha256(m);
  v.scope.datasetSha256=m.datasetSha256;v.provenance.datasetSha256=m.datasetSha256;v.scope.metaModelSha256=m.modelSha256;
  for(const rows of [v.metaLabelAblation.rows,v.metaLabelAblation.diagnostics.walkForwardAblation.rows])for(const r of rows){
    r.matchesProductionRule=r.matchesProductionRule??r.isProdActive;r.isProdActive=false;
  }
  a.equal(resolveModelArtifact(v),'meta-label-candidate.json');a.notEqual(m.modelSha256,p.modelSha256);
  a.doesNotThrow(()=>assertOfflineSnapshot(v,m,Core,p));
  a.equal(Core.getActiveModel().modelSha256,p.modelSha256,'验证候选不改变生产激活模型');
  const mutations=[
    f=>{f.v.scope.productionModelSha256='0'.repeat(64)},
    f=>{f.v.scope.metaModelArtifact='meta-label-model.json'},
    f=>{f.v.scope.metaModelArtifact='../meta-label-candidate.json'},
    f=>{delete f.v.scope.modelPublication},
    f=>{f.v.metaLabelAblation.rows[4].isProdActive=true},
    f=>{delete f.v.metaLabelAblation.rows[4].matchesProductionRule},
    f=>{f.v.metaLabelAblation.diagnostics.walkForwardAblation.rows[4].matchesProductionRule=false},
    f=>{f.m.trainingSummary.walkForwardAblation.rows[4].meanR+=1},
    f=>{f.p.logisticRegression.intercept+=1}
  ];
  for(const [i,mutate] of mutations.entries()){
    const f={v:structuredClone(v),m:structuredClone(m),p:structuredClone(p)};mutate(f);
    a.throws(()=>assertOfflineSnapshot(f.v,f.m,Core,f.p),`candidate policy mutation ${i} rejected`);
  }
});

test('合成候选文件路由回归：Python与JS读取同一候选，生产模型字节不变',()=>{
  const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),{execFileSync}=require('node:child_process');
  const temp=fs.mkdtempSync(path.join(os.tmpdir(),'offline-candidate-contract-'));
  try{
    for(const name of fs.readdirSync(__dirname))if(/\.(?:js|json|py|html)$/.test(name))fs.copyFileSync(path.join(__dirname,name),path.join(temp,name));
    for(const name of ['.github','tools/tokyo'])fs.cpSync(path.join(__dirname,name),path.join(temp,name),{recursive:true});
    fs.copyFileSync(path.join(__dirname,'tools/offline-test-contract.js'),path.join(temp,'tools/offline-test-contract.js'));
    const {v,m,p}=fresh(),liveBytes=fs.readFileSync(path.join(temp,'meta-label-model.json'));
    v.scope.metaModelArtifact='meta-label-candidate.json';v.scope.modelPublication='candidate-only';v.scope.productionModelSha256=p.modelSha256;
    // Deliberately different synthetic coefficients detect accidentally using the live model.
    // This fixture is inference-routing evidence, not a trained-model performance claim.
    m.logisticRegression.intercept+=0.125;m.modelSha256=Core.computeModelSha256(m);v.scope.metaModelSha256=m.modelSha256;
    for(const rows of [v.metaLabelAblation.rows,v.metaLabelAblation.diagnostics.walkForwardAblation.rows])for(const r of rows){r.matchesProductionRule=r.matchesProductionRule??r.isProdActive;r.isProdActive=false}
    fs.writeFileSync(path.join(temp,'validation.json'),JSON.stringify(v));
    fs.writeFileSync(path.join(temp,'meta-label-candidate.json'),JSON.stringify(m));
    const env={...process.env};delete env.NODE_TEST_CONTEXT;
    const output=execFileSync(process.execPath,['--test','--test-reporter=tap','v4-offline.test.js'],{cwd:temp,env,encoding:'utf8',timeout:120000,maxBuffer:4*1024*1024});
    a.match(output,/# pass 7/);a.match(output,/# fail 0/);
    a.deepEqual(fs.readFileSync(path.join(temp,'meta-label-model.json')),liveBytes);
    a.equal(Core.getActiveModel().modelSha256,p.modelSha256);
  }finally{fs.rmSync(temp,{recursive:true,force:true})}
});
