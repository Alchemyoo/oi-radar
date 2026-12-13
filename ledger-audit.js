/* OI Radar bounded 5m shadow audit. Transport is injected; no live orders. */
(function(root,factory){
  'use strict';
  if(typeof module==='object'&&module.exports)module.exports=factory(require('./ledger-replay.js'));
  else root.LedgerAudit=factory(root.LedgerReplay);
})(typeof globalThis!=='undefined'?globalThis:this,function(Replay){
  'use strict';
  const IV=300000,active=t=>t.status==='pending'||t.status==='open';
  async function run(trades,opts){
    if(!Replay||!Array.isArray(trades)||typeof opts?.fetchKlines!=='function')throw Error('Ledger audit dependencies unavailable');
    const now=opts.now??Date.now(),lastEnd=Math.floor(now/IV)*IV-1;
    const deadline=Date.now()+(opts.budgetMs??30000);
    const result={updated:0,complete:0,failed:0,waiting:0};
    let cursor=0;
    async function one(t){
      if(!active(t))return;
      const hadTp1=!!t.hitTp1,priorCursor=t.auditedThrough;
      t.auditComplete=false;t.auditError='';
      try{
        if(t.replayVersion!==1)throw Error('旧口径记录需另行重建；保留原值，不计入前向验证');
        let next=Replay.nextStartTime(t,IV);
        if(next>lastEnd){t.auditComplete=true;result.waiting++;return}
        for(let page=0;page<(opts.maxPages??4)&&active(t);page++){
          if(Date.now()>deadline)throw Error('核验时间预算已用尽，游标保留至已处理闭线');
          const rows=await opts.fetchKlines(t.sym,next,lastEnd);
          if(!Array.isArray(rows)||!rows.length)throw Error('待核验区间无完整K线');
          const replay=Replay.applyBars(t,rows,{now,intervalMs:IV,tp1Weight:t.tp1Weight??opts.tp1Weight??0.72,maxHoldMs:t.maxHoldMs});
          if(replay.error)throw Error(replay.error.message);
          if(replay.changed)Object.assign(t,replay.trade);
          if(!active(t)){t.auditComplete=true;break}
          const after=Replay.nextStartTime(t,IV);
          if(after>lastEnd){t.auditComplete=true;break}
          if(!replay.processed||after<=next)throw Error('历史K线缺口，禁止跨缺口结算');
          next=after;
        }
        if(!t.auditComplete)throw Error('分页尚未追平闭线，保留进度待下轮核验');
        t.auditedAt=now;result.complete++;
      }catch(e){
        t.auditError=String(e.message||e);result.failed++;
      }finally{
        if(t.auditedThrough!==priorCursor)result.updated++;
        if(!hadTp1&&t.hitTp1&&typeof opts.onTP1==='function'){
          try{opts.onTP1(t)}catch(e){/* Notification failure never rewrites accounting. */}
        }
      }
    }
    const workers=Array.from({length:Math.min(opts.concurrency??4,trades.length)},async()=>{
      while(cursor<trades.length){const t=trades[cursor++];await one(t)}
    });
    await Promise.all(workers);
    return result;
  }
  return Object.freeze({run});
});
