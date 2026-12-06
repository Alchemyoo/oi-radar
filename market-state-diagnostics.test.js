'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const D = require('./tools/market-state-diagnostics');
const H = 3600000;
const base = { id:'fixture', strategy:'legacy_structure', symbol:'TESTUSDT', side:'long', archetype:'pullback',
  signalIndex:150, signalTime:151*H-1, entry:100, sl:95, tp1Price:104, tp2Price:110,
  filledAt:151*H, closedAt:152*H-1, status:'closed', performanceEligible:true,
  r:0.8, grossR:1, costPaidFrac:0.012, fundingR:-0.08, fundingPaidFrac:0.008, unitRisk:0.1,
  execution:{entry:100,r:0.8,fees:[0.012],fundingEvents:[{markPrice:101}]} };
function bars(n, interval=H) { return Array.from({length:n},(_,i)=>{
  const c=100+i*0.04+Math.sin(i/4)*0.5;
  return {t:i*interval,endT:(i+1)*interval-1,o:c-0.1,h:c+1,l:c-1,c};
}); }
function overall(ts) { const a=D.aggregate(ts); return { total:a.n,closed:a.closed,unresolved:a.unresolved,
  wins:a.wins,losses:a.losses,flat:a.flat,netWinRate:a.netWinRate,netAverageR:a.meanR,
  netTotalR:a.totalR,pf:a.pf,grossWinR:a.positiveR,grossLossR:-a.negativeR }; }
function state(key='mid/trend') { return {intervalMs:H,quality:'ok',reason:null,closeTime:base.signalTime,
  availableAt:base.signalTime+1,volatility:key.includes('unknown')?'unknown':'mid',efficiency:key.includes('unknown')?'unknown':'trend',direction:'bull',key}; }

test('group partitions preserve count, outcomes and total net R; no-loss PF is null',()=>{
  const trades=[{...base,state:{ltf:state()}},{...base,id:'loss',side:'short',r:-0.9,grossR:-0.7,state:{ltf:state('unknown')}},
    {...base,id:'flat',r:0,grossR:0.2,state:{ltf:state()}}];
  const a=D.aggregate(trades);
  assert.equal(a.n,3);assert.equal(a.wins,1);assert.equal(a.losses,1);assert.equal(a.flat,1);
  assert.equal(a.netWinRate,1/3);assert.ok(Math.abs(a.totalR+0.1)<1e-12);
  for(const dims of [['strategy','archetype','1h_state'],['strategy','side'],['strategy','symbol']]) assert.equal(D.verifyPartition(D.grouped(trades,dims),a),true);
  assert.equal(D.aggregate([base]).pf,null);
  assert.equal(D.aggregate([]).meanR,null);
  assert.equal(D.aggregate(trades).insufficientSample,true);
  assert.equal(D.verifyOverall(trades,{legacy_structure:{overall:overall(trades)}}).legacy_structure.matched,true);
  assert.throws(()=>D.verifyOverall(trades,{legacy_structure:{overall:{...overall(trades),total:4}}}),/mismatch/);
  assert.throws(()=>D.verifyPartition([{...a,n:9}],a),/partition mismatch/);
});

test('future cohort never admits retrospective/missing mode, stale observations or stale entries',()=>{
  const epoch=200*H;
  const good={...base,id:'forward',recordMode:'shadow-forward',observedAt:epoch+1,filledAt:epoch+2};
  const records=[base,{...good,id:'retro',recordMode:'retrospective'},
    {...good,id:'stale-observation',observedAt:epoch}, {...good,id:'stale-entry',filledAt:epoch},
    {...good,id:'late-observation',observedAt:epoch+3}, good];
  const f=D.futureCohort(records,{freezeEpoch:epoch});assert.equal(f.n,1);assert.equal(f.closed,1);assert.equal(f.status,'collecting');assert.equal(f.records[0].id,'forward');
  assert.equal(D.futureCohort([base],{freezeEpoch:epoch}).n,0);
  assert.equal(D.futureCohort([],{freezeEpoch:epoch}).status,'collecting');
  assert.throws(()=>D.futureCohort([good]),/freezeEpoch/);
});

test('unknown is a disclosed group and remains in outcome totals',()=>{
  const trades=[{...base,state:{ltf:state('unknown'),htf:state('unknown')}}];
  assert.equal(D.grouped(trades,['strategy','1h_state'])[0]['1h_state'],'unknown');
  assert.equal(D.coverage(trades,'ltf').unknown,1);
  assert.equal(D.coverage(trades,'ltf').knownRate,0);
  assert.equal(D.aggregate(trades).totalR,base.r);
});

test('annotation preserves every original property including execution/price/fees/funding',()=>{
  const ts=[structuredClone(base)], before=structuredClone(ts), b=bars(200);
  const stub={snapshot:(_,options)=>({version:'fixture',observedAt:options.asOf,recordMode:options.mode,
    ltf:state(),htf:{...state(),intervalMs:4*H,closeTime:148*H-1,availableAt:148*H}})};
  const out=D.annotate(ts,{TESTUSDT:{ltfBars:b,ltf:{},htf:{}}},stub);
  const {state:extra,...projection}=out[0];assert.deepEqual(projection,before[0]);assert.deepEqual(ts,before);
  assert.equal(extra.observedAt,base.signalTime+1);assert.equal(extra.recordMode,'retrospective');
  assert.throws(()=>D.annotate([{...base,signalTime:base.signalTime-1}],{TESTUSDT:{ltfBars:b}},stub),/inclusive source endT/);
});

test('bar continuity fails closed rather than repairing gaps/duplicates/invalid OHLC',()=>{
  const b=bars(10);assert.equal(D.parseBars(b,H,'fixture').length,10);
  const gap=b.slice();gap.splice(4,1);assert.throws(()=>D.parseBars(gap,H,'gap'),/gapped/);
  assert.throws(()=>D.parseBars([b[0],b[0]],H,'duplicate'),/gapped/);
  assert.throws(()=>D.parseBars([{...b[0],endT:H}],H,'duration'),/duration/);
  assert.throws(()=>D.parseBars([{...b[0],c:NaN}],H,'nan'),/OHLC/);
});

test('real MarketState strict inclusive-end cutoff, raw/prepared agreement and warmup preparation',()=>{
  const M=require('./market-state');const b=bars(200), prepared=M.prepare(b,{intervalMs:H});
  const cutoff=b[150].endT;
  const before=M.atTime(prepared,cutoff,{intervalMs:H});
  const after=M.atTime(prepared,cutoff+1,{intervalMs:H});
  assert.equal(before.closeTime,b[149].endT);assert.equal(after.closeTime,b[150].endT);
  assert.ok(after.availableAt<=cutoff+1);
  assert.deepEqual(M.atTime(b,cutoff+1,{intervalMs:H}),after);
  const short=M.atTime(M.prepare(b.slice(0,20),{intervalMs:H}),b[19].endT+1,{intervalMs:H});
  assert.equal(short.volatility,'unknown');
  const ready=M.atTime(prepared,b[199].endT+1,{intervalMs:H});assert.notEqual(ready.volatility,'unknown');
  const changed=b.map((x,i)=>i>150?{...x,c:x.c*2,h:x.h*2,l:x.l*2,o:x.o*2}:x);
  assert.deepEqual(M.atTime(M.prepare(changed,{intervalMs:H}),cutoff+1,{intervalMs:H}),after);
  const htf=bars(60,4*H), snap=M.snapshot({ltf:prepared,htf:M.prepare(htf,{intervalMs:4*H}),ltfIntervalMs:H,htfIntervalMs:4*H},{asOf:151*H,mode:'retrospective'});
  assert.equal(snap.htf.closeTime,148*H-1);assert.ok(snap.htf.closeTime<snap.observedAt);
});

test('full fixture diagnostics verifies manifest, immutable original, outputs and unknown HTF',()=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'oi-state-diagnostic-'));
  const inputDir=path.join(root,'inputs'),dataDir=path.join(root,'data'),outDir=path.join(root,'out');
  fs.mkdirSync(inputDir);fs.mkdirSync(dataDir);
  const hash=x=>crypto.createHash('sha256').update(x).digest('hex');
  const startTime=100*H,endTime=200*H-1;
  const m={schemaVersion:1,symbols:['TESTUSDT'],warmupStart:0,startTime,endTime,serverTime:200*H,
    days:100/24,warmupDays:100/24,files:[],errors:[],warnings:[]};
  for(const kind of ['1h','4h','funding']){
    const interval=kind==='1h'?H:4*H;
    const raw=kind==='funding'?Array.from({length:25},(_,i)=>({fundingTime:(i+1)*8*H-1,fundingRate:'0.0001',markPrice:'100'})):
      bars(kind==='1h'?200:50,interval).map(b=>[b.t,String(b.o),String(b.h),String(b.l),String(b.c),'1',b.endT]);
    const file='TESTUSDT-'+kind+'.json',bytes=Buffer.from(JSON.stringify(raw));
    fs.writeFileSync(path.join(dataDir,file),bytes);
    m.files.push({file,sha256:hash(bytes),bytes:bytes.length,count:raw.length,symbol:'TESTUSDT',interval:kind,
      firstTime:kind==='funding'?raw[0].fundingTime:raw[0][0],lastTime:kind==='funding'?raw.at(-1).fundingTime:raw.at(-1)[0]});
  }
  const manifestBytes=Buffer.from(JSON.stringify(m));fs.writeFileSync(path.join(dataDir,'manifest.json'),manifestBytes);
  const trades=[structuredClone(base)],results={version:'fixture-history',source:{manifestSha256:hash(manifestBytes)},
    trades,strategies:{legacy_structure:{overall:overall(trades)}}};
  const resultsFile=path.join(inputDir,'results.json'),resultsBytes=Buffer.from(JSON.stringify(results));fs.writeFileSync(resultsFile,resultsBytes);
  const d=D.run({dataDir,tradesPath:resultsFile,outputDir:outDir});
  assert.equal(d.mode,'retrospective');assert.equal(d.metadata.inputFilesUnchanged,true);
  assert.equal(d.groupPartitionsVerified,true);assert.equal(d.originalOverallVerification.legacy_structure.matched,true);
  assert.equal(d.future.n,0);assert.equal(d.future.status,'collecting');assert.equal(d.coverage['4h'].unknown,1);
  assert.deepEqual(fs.readFileSync(resultsFile),resultsBytes);
  const rows=D.parseCsv(fs.readFileSync(path.join(outDir,'trades-with-state.csv'),'utf8'));
  const {state:label,execution,...projection}=rows[0];const {execution:originalExecution,...originalProjection}=base;
  assert.deepEqual(projection,originalProjection);assert.deepEqual(JSON.parse(execution),originalExecution);
  assert.equal(JSON.parse(label).recordMode,'retrospective');
  assert.match(fs.readFileSync(path.join(outDir,'report.md'),'utf8'),/不是新样本外/);
  fs.appendFileSync(path.join(dataDir,'TESTUSDT-1h.json'),' ');
  assert.throws(()=>D.run({dataDir,tradesPath:resultsFile,outputDir:path.join(root,'corrupt-output')}),/SHA\/count\/bytes mismatch/);
});
