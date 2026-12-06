'use strict';
const test=require('node:test'),a=require('node:assert/strict'),Audit=require('./ledger-audit.js');
const I=300000;
const trade=()=>({sym:'XUSDT',side:'long',status:'open',style:'swing',execMode:'market',entry:100,sl:90,tp1:110,tp2:120,costPct:.1,openedAt:0,filledAt:0,hitTp1:false,replayVersion:1});
const bar=(t,h=105,l=95,c=100)=>({t,endT:t+I-1,o:100,h,l,c});
test('bounded audit uses persistent starts and repeated TP1 is idempotent',async()=>{
 const t=trade(),calls=[],alerts=[];
 const fetchKlines=async(sym,start,end)=>{calls.push([sym,start,end]);return [bar(0,111,95,109)]};
 const r=await Audit.run([t],{now:I,fetchKlines,onTP1:x=>alerts.push(x.sym)});
 a.equal(r.complete,1);a.equal(t.status,'open');a.equal(t.hitTp1,true);a.equal(t.auditComplete,true);a.equal(alerts.length,1);
 const again=await Audit.run([t],{now:I,fetchKlines,onTP1:x=>alerts.push(x.sym)});
 a.equal(calls.length,1);a.equal(again.waiting,1);a.equal(alerts.length,1);
});
test('failed history does not certify performance or mutate trade outcome',async()=>{
 const t=trade();const r=await Audit.run([t],{now:I,fetchKlines:async()=>{throw Error('HTTP 429')}});
 a.equal(r.failed,1);a.equal(t.status,'open');a.equal(t.auditedThrough,undefined);a.equal(t.auditComplete,false);a.match(t.auditError,/429/);
});
test('empty page never closes an expired pending order without history',async()=>{
 const t={...trade(),status:'pending',execMode:'limit',filledAt:null};
 const r=await Audit.run([t],{now:30*I,fetchKlines:async()=>[]});a.equal(r.failed,1);a.equal(t.status,'pending');a.equal(t.closedAt,undefined);
});
test('maxPages preserves prefix and next audit continues from exact cursor',async()=>{
 const t=trade(),starts=[];
 let r=await Audit.run([t],{now:3*I,maxPages:1,fetchKlines:async(s,start)=>{starts.push(start);return [bar(0)]}});
 a.equal(r.failed,1);a.equal(t.auditedThrough,I-1);a.equal(t.auditComplete,false);
 r=await Audit.run([t],{now:3*I,fetchKlines:async(s,start)=>{starts.push(start);return [bar(I),bar(2*I,105,89)]}});
 a.equal(starts[1],I);a.equal(r.complete,1);a.equal(t.status,'sl_loss');a.equal(t.realizedR,-1);a.equal(t.auditComplete,true);
});
test('legacy records are kept and cannot silently enter new validation cohort',async()=>{
 const t={...trade(),replayVersion:undefined,hitTp1:true};let fetched=0;
 const r=await Audit.run([t],{now:3*I,fetchKlines:async()=>{fetched++;return []}});
 a.equal(r.failed,1);a.equal(fetched,0);a.equal(t.status,'open');a.equal(t.hitTp1,true);a.match(t.auditError,/旧口径/);
});
test('a historical gap is not skipped; incomplete prefix retains an error',async()=>{
 const t=trade();let calls=0;
 const r=await Audit.run([t],{now:3*I,fetchKlines:async()=>{calls++;return [bar(0),bar(2*I,125,80)]}});
 a.equal(r.failed,1);a.equal(t.status,'open');a.equal(t.auditedThrough,I-1);a.equal(t.auditComplete,false);a.ok(calls<=4);
});
