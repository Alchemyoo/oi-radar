'use strict';
const test=require('node:test'),a=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const Study=require('./study21.js'),Audit=require('./ledger-audit.js');
const M=60000,H=60*M,NOW=Date.UTC(2026,11,13,12,16,5);

function bars5m(end,closes){
  return closes.map((c,i)=>{const e=end-(closes.length-1-i)*5*M;return {t:e-5*M+1,endT:e,o:i?closes[i-1]:c-.5,h:c+1,l:c-1,c}});
}
function plan(over={}){
  const lEnd=Math.floor(NOW/H)*H-1,hEnd=Math.floor(NOW/(4*H))*4*H-1,f5End=Math.floor(NOW/(5*M))*5*M-1,qEnd=Math.floor(NOW/(15*M))*15*M-1;
  return {
    sym:'BTCUSDT',base:'BTC',tag:'顺势回踩确认',side:'long',execMode:'market',isStock:false,
    entry:100,anchor21:100,sl:98,tp1:102,tp2:105,atr:2,costPct:.1,netRR1:.95,netRR2:2.3,cvd4Pct:4.2,
    signalAt:lEnd+1,quoteSourceAt:NOW-2000,inputHash:'abc12345deadbeef',policySha256:'pol21',
    wf:{n:40,wr:65,tp1Rate:70,avgR:.18,limN:40,limWr:65,limTp1Rate:70,limAvgR:.18,limFillRate:.9},
    marketState:{observedAt:lEnd+1,ltf:{quality:'ok',intervalMs:H,closeTime:lEnd,volatility:'mid',efficiency:'trend',direction:'bull',key:'mid/trend'},htf:{quality:'ok',intervalMs:4*H,closeTime:hEnd,direction:'bull'}},
    microFlow:{usable:true,verified:true,passiveAbsorption:true,deltaInflection:true,delayedFromMarket:false,_flow5m:{asOf:f5End}},
    structure21:{at:qEnd,ok:true},oi21:{at:Math.floor(NOW/(5*M))*5*M,pct:1.2},...over
  };
}

test('estimate drops expectation floor, isolates limit history, and prevents post-delay uplift',()=>{
  const low=Study.estimate({execMode:'market',netRR1:.8,netRR2:2,wf:{n:40,wr:52,tp1Rate:55,avgR:-.04}});
  a.ok(low.ev<0);
  const delayed=Study.estimate({execMode:'limit',netRR1:.9,netRR2:2.2,preDelayR:.06,microFlow:{delayedFromMarket:true},
    wf:{n:40,wr:80,tp1Rate:80,avgR:.3,limN:20,limWr:60,limTp1Rate:65,limAvgR:.07,limFillRate:1}});
  a.ok(delayed.ev<=.06*.92+1e-9);
  const noLim=Study.estimate({execMode:'limit',netRR1:.9,netRR2:2.2,wf:{n:50,wr:70,tp1Rate:70,avgR:.2,limN:0,limWr:null,limTp1Rate:null,limAvgR:0,limFillRate:.8}});
  a.equal(noLim.n,0);a.equal(noLim.ev,null);
});

test('classify caps small-sample S grade, checks 15m structure, regime match, and OI freshness',()=>{
  a.equal(Study.classify(plan(),NOW).selected,true);
  const small=Study.classify(plan({wf:{n:5,wr:100,tp1Rate:100,avgR:.4}}),NOW);
  a.equal(small.selected,false);a.equal(small.grade,'A');a.equal(small.state,'样本不足');
  const staleOi=Study.oiChange([{symbol:'BTCUSDT',sumOpenInterest:'100',timestamp:NOW-20*M},{symbol:'BTCUSDT',sumOpenInterest:'105',timestamp:NOW-15*M}],'BTCUSDT',NOW);
  a.equal(staleOi,null);
  const s15=Study.structure(bars5m(Math.floor(NOW/(15*M))*15*M-1,[100,100.5,101,101.2,101.5,102]),NOW,'long');
  a.equal(s15.ok,true);
  const badRegime=Study.classify(plan({marketState:{observedAt:Math.floor(NOW/H)*H,ltf:{quality:'ok',intervalMs:H,closeTime:Math.floor(NOW/H)*H-1,volatility:'mid',efficiency:'range',direction:'mixed',key:'mid/range'},htf:{quality:'ok',intervalMs:4*H,closeTime:Math.floor(NOW/(4*H))*4*H-1,direction:'bull'}}}),NOW);
  a.equal(badRegime.selected,false);a.equal(badRegime.state,'环境不符');
  const drifted=Study.classify(plan({entry:102}),NOW);
  a.equal(drifted.selected,false);a.equal(drifted.state,'偏离入场');
});

test('dual exit arms replay independently on identical 5m bars and health excludes unverified rows',async()=>{
  const p=plan();p.study21=Study.classify(p,NOW);
  const rows=Study.createRows(p,NOW,'swing','pol21');
  a.deepEqual(rows.map(r=>r.arm),['base72','base50','sel72','sel50']);
  const first=Math.ceil(NOW/(5*M))*5*M;
  const candles=Array.from({length:300},(_,i)=>{
    const t=first+i*5*M,c=i===0?102.5:101;
    return [t,100.5,i===0?102.5:101.2,100.4,c,10,t+5*M-1];
  });
  await Audit.run(rows,{now:first+295*5*M,maxPages:1,fetchKlines:async()=>candles});
  const byArm=Object.fromEntries(rows.map(r=>[r.arm,r]));
  a.equal(byArm.base50.status,'time_exit');a.equal(byArm.base72.status,'open');
  a.notEqual(byArm.base50.realizedR,byArm.base72.realizedR);
  const sum=Study.summarize([...rows,{...byArm.base50,id:'bad',arm:'base72',auditComplete:false,realizedR:5}],NOW+25*H,'pol21');
  a.equal(sum.arms.base50.n,1);a.equal(sum.arms.base72.n,0);
  a.ok(fs.readFileSync(path.join(__dirname,'decision.js'),'utf8').includes('STUDY21_KEY'));
});
