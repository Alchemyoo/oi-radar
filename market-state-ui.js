/* Passive state annotations. No scoring, filtering, sizing, or order changes. */
(function(root,factory){
  if(typeof module==='object'&&module.exports)module.exports=factory(require('./market-state.js'));
  else root.MarketStateUi=factory(root.MarketState);
})(typeof globalThis!=='undefined'?globalThis:this,function(M){
 'use strict';
 const EPOCH=Date.parse('2026-12-06T04:04:27Z');
 const fin=x=>typeof x==='number'&&Number.isFinite(x);
 const esc=x=>String(x??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
 const tf=ms=>ms===900000?'15m':ms===3600000?'1h':ms===14400000?'4h':fin(ms)?(ms/60000)+'m':'未知周期';
 function normalize(raw){return Array.isArray(raw)?raw.map(k=>({t:+k[0],endT:+k[6],o:+k[1],h:+k[2],l:+k[3],c:+k[4]})):[]}
 function label(s){return s?tf(s.ltf?.intervalMs)+' '+M.format(s.ltf)+' · '+tf(s.htf?.intervalMs)+' '+M.format(s.htf):'状态缺失（未回填）'}
 async function annotate(plans,newRecords,options){
  const {api,getCached,style,observedAt}=options;
  const swing=style==='swing',li=swing?'1h':'15m',hi=swing?'4h':'1h',limit=swing?720:1440,hLimit=swing?280:420;
  const uri=(sym,iv,n)=>api+'/fapi/v1/klines?symbol='+encodeURIComponent(sym)+'&interval='+iv+'&limit='+n;
  await Promise.all(plans.map(async p=>{
   if(p.marketState)return;
   try{
    // Cache only; never submit additional market requests or admit partial final bars.
    const [l,h]=await Promise.all([getCached(uri(p.sym,li,limit)),getCached(uri(p.sym,hi,hLimit))]);
    const lClosed=normalize(Array.isArray(l)?l.slice(0,-1):[]),hClosed=normalize(Array.isArray(h)?h.slice(0,-1):[]);
    // observedAt is the source's last closed bar availability, not the later recording time.
    const asOf=lClosed.length?lClosed[lClosed.length-1].endT+1:observedAt;
    const state=M.snapshot({ltf:lClosed,htf:hClosed,ltfIntervalMs:swing?3600000:900000,htfIntervalMs:swing?14400000:3600000},{asOf,mode:'shadow-forward'});
    p.marketState=state;
   }catch(e){p.marketState=M.snapshot({}, {asOf:observedAt,mode:'shadow-forward'})}
  }));
  let changed=0;
  for(const t of newRecords){
   /* 手动与自动新增影子记录一致冻结开仓时市场状态，且校验 observedAt 不晚于 openedAt */
   if(t.marketState)continue;
   const p=plans.find(p=>p.sym===t.sym&&p.side===t.side&&p.entry===t.entry&&p.sl===t.sl&&p.tp1===t.tp1&&p.tp2===t.tp2);
   if(p?.marketState&&(!fin(p.marketState.observedAt)||!fin(t.openedAt)||p.marketState.observedAt<=t.openedAt)){
    t.marketState=JSON.parse(JSON.stringify(p.marketState));changed++;
   }
  }
  return changed;
 }
 const CLOSED_STATUSES=['tp2_win','be_win','sl_loss','time_exit'];
 /* V3：asOf 为上一根闭线 endT+1，有效窗口应覆盖当前整个执行周期 + 90s 扫描宽限（原固定 90s 会误筛 97% 正常扫描） */
 function maxStateLagMs(s){const iv=s?.ltf?.intervalMs;return (fin(iv)&&iv>0?iv:0)+90000}
 function summarize(records,epoch=EPOCH){
  const groups=new Map();let excluded=0,active=0,closed=0;
  for(const t of records||[]){
   const s=t.marketState;
   /* 严格晚于冻结起点 (> epoch)，与 FORWARD_PREREGISTRATION.md 及 CLI futureCohort 口径完全一致 */
   if(!s||s.version!==M.VERSION||s.recordMode!=='shadow-forward'||!fin(s.observedAt)||s.observedAt<=epoch||!fin(t.openedAt)||t.openedAt<=epoch||s.observedAt>t.openedAt||t.openedAt-s.observedAt>maxStateLagMs(s)){excluded++;continue}
   if(t.status==='pending'||t.status==='open'){active++;continue}
   if(!CLOSED_STATUSES.includes(t.status)||!fin(t.realizedR)||!t.auditComplete||t.auditError||t.replayVersion!==1){excluded++;continue}
   closed++;
   /* 严格遵照预登记契约：每个「币种 / 战法 / 周期 / 状态 / 方向」组独立统计，严禁跨币合并凑满 n=30 */
   const sym=t.sym||t.symbol||'UNKNOWN';
   const strat=t.tag||t.strategyTag||'原版信号';
   const frame=tf(s.ltf?.intervalMs);
   const stKey=s.ltf?.key||'unknown';
   const key=sym+' / '+strat+' / '+frame+' / '+stKey+' / '+t.side;
   if(!groups.has(key))groups.set(key,{key,sym,strategyTag:strat,timeframe:frame,stateKey:stKey,side:t.side,n:0,wins:0,sumR:0,gain:0,loss:0});
   const g=groups.get(key),r=t.realizedR;g.n++;g.wins+=r>0?1:0;g.sumR+=r;if(r>0)g.gain+=r;else g.loss-=r;
  }
  const rows=[...groups.values()].sort((a,b)=>a.key.localeCompare(b.key)).map(g=>({...g,winRate:g.wins/g.n,meanR:g.sumR/g.n,pf:g.loss>0?g.gain/g.loss:null,smallSample:g.n<30}));
  return {closed,active,excluded,readyGroups:rows.filter(r=>!r.smallSample).length,rows};
 }
 function shouldBlock(plan,style){
  return style==='swing'&&!!plan&&!plan.isStock&&plan.marketState?.ltf?.key==='high/trend';
 }
 function mapExportRow(t,isCounterfactual){
  const s=t.marketState,valid=fin(t.openedAt)&&fin(s.observedAt)&&s.observedAt<=t.openedAt&&t.openedAt-s.observedAt<=maxStateLagMs(s);
  const closed=CLOSED_STATUSES.includes(t.status)&&t.auditComplete&&!t.auditError&&t.replayVersion===1&&fin(t.realizedR);
  return {...t,symbol:t.symbol||t.sym||'UNKNOWN',counterfactual:!!(isCounterfactual||t.counterfactual),gateDecision:(isCounterfactual||t.counterfactual)?(t.gateDecision||'block_high_trend'):'allow',strategy:t.strategy||t.profile||'legacy_structure',archetype:t.archetype||t.tag||'unknown',state:s,entryTime:t.openedAt,observedAt:s.observedAt,recordMode:valid?s.recordMode:'stale-context',r:closed?t.realizedR:null,status:closed?'closed':'open'};
 }
 function exportPayload(records,counterfactualRecords){
  const mainOut=(records||[]).filter(t=>t&&t.marketState).map(t=>mapExportRow(t,false));
  const cfOut=(counterfactualRecords||[]).filter(t=>t&&t.marketState).map(t=>mapExportRow(t,true));
  const out={version:M.VERSION,freezeEpoch:EPOCH,mode:'shadow-forward',independentUnit:'symbol/strategy/timeframe/state/side',evidence:'local-ohlc-shadow-not-exchange-fills',records:mainOut};
  if(Array.isArray(counterfactualRecords))out.counterfactualRecords=cfOut;
  return out;
 }
 function render(host,state,shown=state.plans,sourceView){
  if(typeof document==='undefined'||!host||typeof host.append!=='function')return;
  host.querySelectorAll('[data-dc-chart]').forEach(b=>{
   const p=shown[+b.dataset.dcChart];if(!p)return;
   const card=b.closest('.dc-card');if(!card||card.querySelector('.dc-state-tags'))return;
   const line=document.createElement('p');line.className='dc-state-tags';line.textContent=label(p.marketState);line.title='已闭线市场状态标签；4h+1h 加密波段在 1h 高波/趋势效率高状态暂停新开仓，被拦截信号转入独立反事实纸面队列。';
   card.append(line);
  });
  const view=sourceView||state?._activeLedgerView||null;
  const activeRecords=Array.isArray(view?.records)?view.records:(state.ledger||[]);
  const activeCf=Array.isArray(view?.counterfactual)?view.counterfactual:(state.counterfactualLedger||[]);
  const isTokyo=!!view?.isTokyo;
  const winNotice=view?.windowMeta?.mainTruncated?`（当前展示远程窗口明细 ${activeRecords.length} 条；全量汇总见主账本卡）`:'';
  const sum=summarize(activeRecords),cfSum=summarize(activeCf),box=document.createElement('details');box.className='card dc-state-report';box.id='dcStateReport';
  const cfHtml=(cfSum.closed||cfSum.active)?
   '<b style="font-size:12px;display:block;margin:8px 0 4px">门控拦截反事实纸面队列（1h high/trend · 未建仓独立追踪：已核验 '+cfSum.closed+' · 进行中 '+cfSum.active+'）</b>'+
   '<div class="tblwrap"><table class="tbl"><thead><tr><th>币种 / 战法 / 状态 / 方向 (反事实)</th><th>笔数</th><th>净盈利占比</th><th>平均R</th><th>PF</th></tr></thead><tbody>'+
   (cfSum.rows.length?cfSum.rows.map(g=>'<tr><td>'+esc(g.key)+(g.smallSample?' · 样本不足':'')+'</td><td>'+g.n+'</td><td>'+(g.winRate*100).toFixed(1)+'%</td><td>'+g.meanR.toFixed(3)+'</td><td>'+(g.pf===null?'—':g.pf.toFixed(2))+'</td></tr>').join(''):'<tr><td colspan="5">反事实记录进行中，等待 5m 闭线完结核验。</td></tr>')+
   '</tbody></table></div>':'';
  box.innerHTML='<summary><b>市场状态诊断 · 新记录'+(isTokyo?' (🛰️ Tokyo 24h)':' (💻 本机)')+'</b><span>放行已核验 '+sum.closed+' (进行中 '+sum.active+') · 反事实已核验 '+cfSum.closed+' (进行中 '+cfSum.active+')</span></summary>'+
   '<p class="mut">冻结版本之后的影子记录；旧记录与历史回测不回填。每个「币种/战法/状态/方向」独立计组（不足30笔标样本不足，严禁跨币合并凑数）。被 1h 高波/趋势门控拦截的信号并行存入独立反事实纸面队列。'+esc(winNotice)+'</p>'+
   '<div class="tblwrap"><table class="tbl"><thead><tr><th>币种 / 战法 / 状态 / 方向</th><th>笔数</th><th>净盈利占比</th><th>平均R</th><th>PF</th></tr></thead><tbody>'+
   (sum.rows.length?sum.rows.map(g=>'<tr><td>'+esc(g.key)+(g.smallSample?' · 样本不足':'')+'</td><td>'+g.n+'</td><td>'+(g.winRate*100).toFixed(1)+'%</td><td>'+g.meanR.toFixed(3)+'</td><td>'+(g.pf===null?'—':g.pf.toFixed(2))+'</td></tr>').join(''):'<tr><td colspan="5">尚无足够新状态样本；不能填写历史胜率。</td></tr>')+
   '</tbody></table></div>'+cfHtml+'<p class="mut">未纳入新状态统计 '+sum.excluded+' 条（无状态、旧版本、非前向或未核验）。冻结起点 '+new Date(EPOCH).toISOString()+'</p><button type="button" class="btn mini" id="dcStateExport">导出状态与反事实记录 JSON'+(isTokyo?' (Tokyo)':'')+'</button>';
  host.append(box);
  box.querySelector('#dcStateExport').onclick=()=>{
   const payload=exportPayload(activeRecords,activeCf);
   const blob=new Blob([JSON.stringify(payload,null,2)],{type:'application/json'}),url=URL.createObjectURL(blob),a=document.createElement('a');a.href=url;a.download=isTokyo?'oi-state-records-tokyo.json':'oi-state-records.json';a.click();setTimeout(()=>URL.revokeObjectURL(url),1000);
  };
 }
 return Object.freeze({EPOCH,normalize,annotate,summarize,label,render,exportPayload,shouldBlock});
});
