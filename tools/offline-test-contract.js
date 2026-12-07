'use strict';
// Test-only contract: validate reported observations, never require profitable outcomes.
const a=require('node:assert/strict');
const finite=(v,label,lo=-Infinity,hi=Infinity)=>a.ok(typeof v==='number'&&Number.isFinite(v)&&v>=lo&&v<=hi,label);
const count=(v,label)=>a.ok(Number.isSafeInteger(v)&&v>=0,label);
const near=(x,y,tol,label)=>{finite(x,label);finite(y,label);a.ok(Math.abs(x-y)<=tol+1e-9,`${label}: ${x} vs ${y}`)};
function assertRows(rows,label){
  a.ok(Array.isArray(rows)&&rows.length>0,label);
  const base=rows[0];count(base.n,`${label}.base.n`);
  const keys=new Set();
  for(const r of rows){
    a.ok(typeof r.key==='string'&&r.key&&!keys.has(r.key),`${label}.unique key`);keys.add(r.key);
    a.ok(typeof r.label==='string'&&r.label,`${r.key}.label`);
    count(r.n,`${r.key}.n`);count(r.rejectedN,`${r.key}.rejectedN`);
    a.equal(r.n+r.rejectedN,base.n,`${r.key}.partition`);
    a.equal(typeof r.isProdActive,'boolean');
    near(r.retainPct,base.n?r.n/base.n*100:0,0.051,`${r.key}.retainPct`);
    finite(r.totR,`${r.key}.totR`);
    if(r.n){
      finite(r.meanR,`${r.key}.meanR`);finite(r.winRate,`${r.key}.winRate`,0,100);
      near(r.meanR*r.n,r.totR,r.n*0.0005+0.005,`${r.key}.meanR*n=totR (rounded)`);
    }else{a.equal(r.meanR,null);a.equal(r.winRate,null);a.equal(r.totR,0)}
    for(const k of ['pf','tStat']){a.ok(Object.hasOwn(r,k),`${r.key}.${k} exists`);if(r[k]!==null)finite(r[k],`${r.key}.${k}`,k==='pf'?0:-Infinity)}
    if(r.rejectedN){
      finite(r.rejectedMeanR,`${r.key}.rejectedMeanR`);
      near(r.totR+r.rejectedN*r.rejectedMeanR,base.totR,r.rejectedN*0.0005+0.01,`${r.key}.kept+rejected total`);
    }else a.equal(r.rejectedMeanR,null);
  }
}
function resolveModelArtifact(v){
  const scope=v.scope,artifact=scope.metaModelArtifact===undefined?'meta-label-model.json':scope.metaModelArtifact;
  a.ok(['meta-label-model.json','meta-label-candidate.json'].includes(artifact),'recognized local model artifact only');
  if(scope.modelPublication===undefined)a.equal(artifact,'meta-label-model.json','legacy snapshot uses live model');
  else{a.equal(scope.modelPublication,'candidate-only');a.equal(artifact,'meta-label-candidate.json')}
  return artifact;
}
function researchRowsToTraining(rows){
  return rows.map(r=>{
    const out={...r};
    if(Object.hasOwn(out,'matchesProductionRule')){
      a.equal(out.isProdActive,false,'research row must not claim active production');
      a.equal(typeof out.matchesProductionRule,'boolean');
      out.isProdActive=out.matchesProductionRule;delete out.matchesProductionRule;
    }
    return out;
  });
}
function assertOfflineSnapshot(v,model,core,productionModel=core.DEFAULT_MODEL){
  a.equal(v.schemaVersion,1);a.equal(v.version,'offline-validation-v1');
  const s=v.scope,d=v.metaLabelAblation.diagnostics;
  resolveModelArtifact(v);
  const candidateOnly=s.modelPublication==='candidate-only';
  a.equal(core.isValidModel(productionModel,true),true,'live production strict validation');
  a.equal(productionModel.modelSha256,core.DEFAULT_MODEL.modelSha256,'live production remains equal to embedded fallback');
  a.equal(core.computeModelSha256(productionModel),productionModel.modelSha256);
  if(candidateOnly){
    a.equal(s.productionModelSha256,productionModel.modelSha256,'candidate report binds unchanged production identity');
    for(const rows of [v.metaLabelAblation.rows,d.walkForwardAblation.rows]){
      for(const r of rows){
        a.equal(r.isProdActive,false,'candidate rows are never production active');
        a.equal(r.matchesProductionRule,r.key==='prod_p12_lgb42'||r.key==='wf_prod_p12_lgb42','production rule counterpart is explicit');
      }
    }
  }
  for(const k of ['universeCount','totalDailyObs','totalHourlyObs','totalHourlyGaps','totalExitSignals','totalAblationBaseSignals','totalMicroAblationBaseSignals','totalMetaLabelBaseSignals'])count(s[k],`scope.${k}`);
  finite(v.generatedAt,'generatedAt',1);finite(s.roundTripCostBps,'cost',0);
  a.equal(s.dailyWindowDays,30);a.equal(s.hourlyBarsPerSymbol,720);a.equal(s.microOrderflowWindowDays,30);
  a.ok(Array.isArray(s.symbols));a.equal(s.symbols.length,s.universeCount);a.equal(new Set(s.symbols).size,s.symbols.length);
  a.match(s.datasetSha256,/^[a-f0-9]{64}$/);a.equal(v.provenance.datasetSha256,s.datasetSha256);
  const cost=s.roundTripCostBps/100;
  for(const r of [...Object.values(v.quadrantValidation['1d'].quadrants),...Object.values(v.quadrantValidation['2d'].quadrants),...Object.values(v.quadrantValidation['3d'].quadrants),...v.scoreCalibration.buckets]){
    count(r.n,'distribution.n');a.equal(r.smallSample,r.n<30);
    for(const k of ['grossMeanPct','netMeanPct','medianPct','posRate','netWinRate','sePct','tStat']){
      a.ok(Object.hasOwn(r,k),`distribution.${k} exists`);
      if(!r.n)a.equal(r[k],null);else if(r[k]!==null)finite(r[k],`distribution.${k}`,['posRate','netWinRate'].includes(k)?0:(k==='sePct'?0:-Infinity),['posRate','netWinRate'].includes(k)?100:Infinity);
      else a.ok(['sePct','tStat'].includes(k),`distribution.${k} required`);
    }
    if(r.n)near(r.grossMeanPct-cost,r.netMeanPct,0.0011,'net=gross-cost');
  }
  for(const [key,len] of [['avwapVpAblation',5],['microOrderflowAblation',4],['metaLabelAblation',6]]){a.equal(v[key].rows.length,len);assertRows(v[key].rows,key)}
  const ab=v.avwapVpAblation.rows,mf=v.microOrderflowAblation.rows,ml=v.metaLabelAblation.rows;
  a.equal(ab[0].n,s.totalAblationBaseSignals);a.equal(mf[0].n,s.totalMicroAblationBaseSignals);a.equal(ml[0].n,s.totalMetaLabelBaseSignals);
  a.equal(mf[2].n+mf[3].n,mf[1].n);near(mf[2].totR+mf[3].totR,mf[1].totR,0.015,'micro strata total');
  a.equal(d.evalProtocol,'purged_5fold_embargo6h_plus_strict_past_walkforward');a.equal(d.embargoHours,6);
  a.equal(d.totalPrimarySignals,ml[0].n);count(d.micro5mAlignedSignals,'micro aligned');a.ok(d.micro5mAlignedSignals<=ml[0].n);
  a.equal(d.purgedCountPerFold.length,5);for(const n of d.purgedCountPerFold){count(n,'purge count');a.ok(n>0&&n<ml[0].n)}
  for(const k of ['unweightedPositiveRatePct','weightedTargetCenterPct'])finite(d[k],k,0,100);
  count(d.walkForwardMetrics.oosSignals,'WF count');a.ok(d.walkForwardMetrics.oosSignals<=ml[0].n);
  for(const family of ['oofMetrics','walkForwardMetrics'])for(const name of ['lightgbm','logisticRegression'])for(const metric of family==='oofMetrics'?['rocAuc','brierScore','logLoss']:['rocAuc','brierScore']){
    const x=d[family][name][metric];if(family==='walkForwardMetrics'&&d.walkForwardMetrics.oosSignals<=30)a.equal(x,null);else finite(x,`${family}.${name}.${metric}`,0,metric==='logLoss'?Infinity:1);
  }
  if(d.walkForwardMetrics.oosSignals>30)finite(d.walkForwardMetrics.pastOnlyPrevalenceBrier,'WF prevalence Brier',0,1);else a.equal(d.walkForwardMetrics.pastOnlyPrevalenceBrier,null);
  a.equal(d.walkForwardAblation.rows.length,6);assertRows(d.walkForwardAblation.rows,'walkForward');
  a.equal(d.walkForwardAblation.oosSignals,d.walkForwardMetrics.oosSignals);a.equal(d.walkForwardAblation.rows[0].n,d.walkForwardMetrics.oosSignals);
  const p12=ml.find(r=>r.key==='p12_only'),prod=ml.find(r=>r.key==='prod_p12_lgb42'),p53=ml.find(r=>r.key==='prod_p12_lgb53'),mg=d.marginalOnRoute12;
  for(const [prefix,row] of [['route12',p12],['keptAt42',prod]])for(const [suffix,k] of [['BaseN','n'],['WinRate','winRate'],['MeanR','meanR'],['TotR','totR']]){
    const field=prefix==='keptAt42'&&suffix==='BaseN'?'keptAt42N':prefix+suffix;a.equal(mg[field],row[k],field);
  }
  a.equal(mg.keptAt53N,p53.n);a.equal(mg.keptAt53MeanR,p53.meanR);
  for(const cutoff of ['42','53']){
    const n=mg[`marginalRejectedAt${cutoff}N`],keptN=mg[`keptAt${cutoff}N`];count(n,'marginal rejected');a.equal(n+keptN,p12.n);
    const mean=mg[`marginalRejectedAt${cutoff}MeanR`];if(n)finite(mean,'marginal mean');else a.equal(mean,null);
    const keptMean=mg[`keptAt${cutoff}MeanR`];if(p12.n)near((keptN?(keptN*keptMean):0)+(n?n*mean:0),p12.totR,p12.n*0.0005+0.005,'marginal partition total');
  }
  if(p12.n&&prod.n)near(mg.meanRDeltaVsRoute12,prod.meanR-p12.meanR,0.0011,'signed marginal delta');else a.equal(mg.meanRDeltaVsRoute12,null);
  if(mg.marginalRejectedAt42N){finite(mg.marginalRejectedAt42WinRate,'marginal win',0,100);near(mg.marginalRejectedAt42MeanR*mg.marginalRejectedAt42N,mg.marginalRejectedAt42TotR,mg.marginalRejectedAt42N*0.0005+0.005,'marginal mean total')}else{a.equal(mg.marginalRejectedAt42WinRate,null);a.equal(mg.marginalRejectedAt42TotR,0)}
  near(mg.keptAt42TotR+mg.marginalRejectedAt42TotR,mg.route12TotR,0.015,'marginal total conservation');
  a.equal(core.isValidModel(model,true),true,'external strict model validation');
  a.equal(core.computeModelSha256(model),model.modelSha256);a.equal(model.datasetSha256,s.datasetSha256);a.equal(model.modelSha256,s.metaModelSha256);
  a.equal(model.modelId,core.DEFAULT_MODEL.modelId);a.equal(model.ablationSpecVersion,core.DEFAULT_MODEL.ablationSpecVersion);
  a.deepEqual(model.thresholds,{vetoBelow:0.42,halfRiskBelow:0.48,boostAbove:0.53,highConvictionAbove:0.56});
  a.equal(model.scopeNotice,core.DEFAULT_MODEL.scopeNotice,'same trained domain, exit and cost contract');
  a.equal(model.trainingSummary.roundTripCostBps,s.roundTripCostBps);a.equal(model.trainingSummary.sampleCount,ml[0].n);
  a.equal(model.trainingSummary.positiveRatePct,d.unweightedPositiveRatePct);
  for(const [k,val] of Object.entries(d)){
    if(candidateOnly&&k==='walkForwardAblation'){
      // Wrapper metadata changes publication status, not native training observations.
      const actual={...model.trainingSummary[k],rows:researchRowsToTraining(model.trainingSummary[k].rows)};
      const expected={...val,rows:researchRowsToTraining(val.rows)};
      a.deepEqual(actual,expected,`trainingSummary.${k} (publication metadata normalized)`);
    }else a.deepEqual(model.trainingSummary[k],val,`trainingSummary.${k}`);
  }
  a.deepEqual(v.metaLabelAblation.featureImportance,model.features);
  a.equal(core.isValidModel(core.DEFAULT_MODEL,true),true,'embedded fallback strict self validation');
  a.equal(core.computeModelSha256(core.DEFAULT_MODEL),core.DEFAULT_MODEL.modelSha256,'fallback owns its hash; may differ from external');
}
module.exports={assertOfflineSnapshot,assertRows,resolveModelArtifact};
