/* OI 雷达 · V4 离线大样本实证校准 (validation.json) 与五所永续 OI 聚合视图 (multi-oi-snapshot.json)
   纯客观历史分布与跨交易所公开持仓横向对比，不含主观喊单叙事。 */
(function(root,factory){
  'use strict';
  const api=factory(root);
  if(typeof module==='object'&&module.exports)module.exports=api;
  else root.ValidationView=api;
})(typeof globalThis!=='undefined'?globalThis:this,function(root){
  'use strict';
  const VENUE_META={
    binance:{name:'Binance',short:'BN',col:'#f0b90b'},
    bybit:{name:'Bybit',short:'BB',col:'#f97316'},
    hyperliquid:{name:'Hyperliquid',short:'HL',col:'#22d3ee'},
    bitget:{name:'Bitget',short:'BG',col:'#a78bfa'},
    okx:{name:'OKX',short:'OKX',col:'#3b82f6'}
  };
  const VENUE_ORDER=['binance','bybit','hyperliquid','bitget','okx'];
  const MOI_REVALIDATE_MS=5*60*1000;
  const MOI_SOURCE_MAX_AGE_MS=2*60*60*1000;
  const VAL_REVALIDATE_MS=10*60*1000;
  const ST={
    val:null,valLoadedAt:0,valErr:'',valLoading:false,qWin:'1d',
    moi:null,moiLoadedAt:0,moiErr:'',moiLoading:false,moiSort:'total',moiQ:''
  };

  const fin=v=>typeof v==='number'&&Number.isFinite(v);
  const esc=v=>String(v??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  /* 兼容浏览器全局词法作用域（const S / const jget / function reusePublic）与属性挂载两种形态 */
  function resolveJget(){return typeof jget==='function'?jget:(typeof root.jget==='function'?root.jget:null)}
  function resolveReuse(){return typeof reusePublic==='function'?reusePublic:(typeof root.reusePublic==='function'?root.reusePublic:null)}
  function resolveStateS(){return (typeof S!=='undefined'&&S)?S:(root.S||null)}
  function resolveIsTradFi(){return typeof isTradFiSymbol==='function'?isTradFiSymbol:(typeof root.isTradFiSymbol==='function'?root.isTradFiSymbol:null)}

  function fmtUsd(v){
    if(!fin(v))return '—';
    const a=Math.abs(v);
    if(a>=1e9)return '$'+(v/1e9).toFixed(2)+'B';
    if(a>=1e6)return '$'+(v/1e6).toFixed(1)+'M';
    if(a>=1e3)return '$'+(v/1e3).toFixed(0)+'K';
    return '$'+v.toFixed(0);
  }
  function fmtPct(v,d=2){return !fin(v)?'—':(v>=0?'+':'')+v.toFixed(d)+'%'}
  function cls(v){return !fin(v)?'mut':(v>0?'up':(v<0?'down':'mut'))}

  async function fetchSnap(url,key,force){
    const jg=resolveJget(),ru=resolveReuse();
    if(ru&&jg){
      return ru(key,180000,()=>jg(url,12000),!!force);
    }
    if(jg)return jg(url,12000);
    const ctl=typeof AbortController!=='undefined'?new AbortController():null;
    let timer=null;
    const deadline=new Promise((_,reject)=>{
      timer=setTimeout(()=>{
        if(ctl)try{ctl.abort()}catch(e){}
        reject(new Error('请求超时'));
      },12000);
    });
    try{
      const r=await Promise.race([fetch(url,ctl?{signal:ctl.signal}:undefined),deadline]);
      if(!r.ok)throw Error('HTTP '+r.status);
      return await Promise.race([r.json(),deadline]);
    }finally{if(timer)clearTimeout(timer)}
  }

  async function ensureMultiOi(force){
    const now=Date.now();
    if(ST.moi&&!force&&ST.moiLoadedAt>0&&now-ST.moiLoadedAt<MOI_REVALIDATE_MS)return ST.moi;
    if(ST.moiLoading)return ST._moiP;
    ST.moiLoading=true;ST.moiErr='';
    ST._moiP=fetchSnap('multi-oi-snapshot.json?v='+Math.floor(now/300000),'v4_multi_oi',!!force)
      .then(d=>{if(!d||!Array.isArray(d.coins))throw Error('多所快照格式异常');ST.moi=d;ST.moiLoadedAt=Date.now();return d})
      .catch(e=>{ST.moiErr=String(e&&e.message||e);return ST.moi||null})
      .finally(()=>{ST.moiLoading=false;ST._moiP=null});
    return ST._moiP;
  }

  async function ensureValidation(force){
    const now=Date.now();
    if(ST.val&&!force&&ST.valLoadedAt>0&&now-ST.valLoadedAt<VAL_REVALIDATE_MS)return ST.val;
    if(ST.valLoading)return ST._valP;
    ST.valLoading=true;ST.valErr='';
    ST._valP=fetchSnap('validation.json?v='+Math.floor(now/600000),'v4_validation',!!force)
      .then(d=>{if(!d||!d.quadrantValidation)throw Error('离线验证文件格式异常');ST.val=d;ST.valLoadedAt=Date.now();return d})
      .catch(e=>{ST.valErr=String(e&&e.message||e);return ST.val||null})
      .finally(()=>{ST.valLoading=false;ST._valP=null});
    return ST._valP;
  }

  function coinOfMultiOi(symOrBase,moi){
    const d=moi||ST.moi;
    if(!d||!Array.isArray(d.coins)||!symOrBase)return null;
    const raw=String(symOrBase).trim().toUpperCase();
    const base=raw.endsWith('USDT')?raw.slice(0,-4).replace(/^(1000000|100000|10000|1000)/,''):raw;
    return d.coins.find(c=>c.sym===raw||c.base===base)||null;
  }

  function moiFreshness(d,nowMs){
    const now=fin(nowMs)?nowMs:Date.now();
    const rawTs=Number(d?.sourceAsOf||d?.generatedAt);
    const ageMs=(fin(rawTs)&&rawTs>0)?(now-rawTs):Infinity;
    const stale=!(ageMs>=-60000&&ageMs<=MOI_SOURCE_MAX_AGE_MS);
    const ageMin=Number.isFinite(ageMs)?Math.max(0,Math.round(ageMs/60000)):null;
    const ageText=ageMin==null?'时间未知':(ageMin>=120?(ageMin/60).toFixed(1)+'h 前':ageMin+'m 前');
    return {sourceAsOf:fin(rawTs)&&rawTs>0?rawTs:null,ageMs,stale,ageMin,ageText};
  }

  function stackedBarHtml(venues){
    const segs=[];
    for(const k of VENUE_ORDER){
      const v=venues&&venues[k];
      if(!v||!(v.share>0))continue;
      const m=VENUE_META[k];
      segs.push(`<i style="width:${v.share.toFixed(2)}%;background:${m.col}" title="${m.name}: ${fmtUsd(v.oi)} (${v.share.toFixed(1)}%)"></i>`);
    }
    return `<div class="v4-bar">${segs.join('')}</div>`;
  }

  /* ---------------- 1. 单币作战室：跨所 OI 与费率条 ---------------- */
  function renderDetailMultiOi(sym){
    if(typeof document==='undefined')return;
    const strip=document.getElementById('dtLiveStrip');
    if(!strip)return;
    let box=document.getElementById('dtMultiOiBox');
    if(!box){
      box=document.createElement('div');
      box.id='dtMultiOiBox';
      box.className='v4-dt-moi';
      strip.insertAdjacentElement('afterend',box);
    }
    const isTf=resolveIsTradFi();
    if(isTf&&isTf(sym)){
      box.style.display='none';return;
    }
    if(!ST.moi){
      box.style.display='none';
      ensureMultiOi(false).then(d=>{const curS=resolveStateS();if(d&&(!curS?.dt||curS.dt.sym===sym))renderDetailMultiOi(sym)});
      return;
    }
    const {stale,ageText}=moiFreshness(ST.moi);
    const row=coinOfMultiOi(sym,ST.moi);
    if(!row){box.style.display='none';return}
    box.style.display='';
    const vs=ST.moi.venueStats||{};
    const pills=VENUE_ORDER.map(k=>{
      const v=row.venues[k],m=VENUE_META[k],st=vs[k]?.status;
      if(!v){
        if(st&&st!=='ok')return `<span class="v4-vpill" style="opacity:.65"><b>${m.short}</b> <em>(${esc(st)})</em></span>`;
        return '';
      }
      const frTxt=v.fr8h!=null?` · 8h费率 ${(v.fr8h*100).toFixed(4)}%${v.intervalHours&&v.intervalHours!==8?`[${v.intervalHours}h折算]`:''}`:'';
      const vAge=fin(v.asOf)&&v.asOf>0?` title="${m.name} 采样时间: ${new Date(v.asOf).toISOString().slice(0,16).replace('T',' ')} UTC"`:'';
      return `<span class="v4-vpill"${vAge}><i style="background:${m.col}"></i><b>${m.short}</b> ${fmtUsd(v.oi)} <em>(${v.share.toFixed(0)}%${frTxt})</em></span>`;
    }).filter(Boolean).join('');
    box.innerHTML=
      `<div class="row" style="justify-content:space-between;gap:6px;margin-bottom:4px">`+
        `<span style="font-size:11.5px">🌐 <b>${esc(row.base)} ${stale?'历史归档多所 OI':'已达 '+row.venueCount+' 所聚合永续 OI'}：${fmtUsd(row.totalOiUsd)}</b> <span class="mut">（币安占 ${row.binanceSharePct.toFixed(1)}% · 快照 ${ageText}${stale?' · ⚠️已超2h实时有效窗，仅作归档参考':''}）</span></span>`+
        `<span class="mut" style="font-size:11px">${row.frSpreadBps!=null?`跨所 8h 等效费率极差 <b class="${!stale&&row.frSpreadBps>=5?'up':''}">${row.frSpreadBps.toFixed(2)} bps</b>${stale?' <small>[归档]</small>':''}`:''}</span>`+
      `</div>`+
      stackedBarHtml(row.venues)+
      `<div class="v4-vpills">${pills}</div>`;
  }

  /* ---------------- 2. 机会页：五所永续 OI 聚合榜 ---------------- */
  function sortMultiCoins(coins,sortKey,q){
    const query=String(q||'').trim().toUpperCase();
    let list=(coins||[]).filter(c=>!query||c.base.includes(query)||c.sym.includes(query));
    list=list.slice();
    if(sortKey==='spread')list.sort((a,b)=>(b.frSpreadBps??-1)-(a.frSpreadBps??-1)||b.totalOiUsd-a.totalOiUsd);
    else if(sortKey==='offbn')list.sort((a,b)=>(a.binanceSharePct-b.binanceSharePct)||b.totalOiUsd-a.totalOiUsd);
    else list.sort((a,b)=>b.totalOiUsd-a.totalOiUsd);
    return list;
  }

  function renderOpMultiOi(){
    if(typeof document==='undefined')return;
    const opRes=document.getElementById('opResFold');
    if(!opRes)return;
    let fold=document.getElementById('opMultiOiFold');
    if(!fold){
      fold=document.createElement('details');
      fold.id='opMultiOiFold';
      fold.className='fold';
      fold.innerHTML='<summary>全网多所永续 OI 聚合与费率差 <span>Binance · Bybit · Hyperliquid · Bitget · OKX</span></summary><div class="fold-body" id="opMultiOiHost"></div>';
      opRes.insertAdjacentElement('afterend',fold);
      fold.ontoggle=()=>{if(fold.open)renderOpMultiOi()};
    }
    const host=document.getElementById('opMultiOiHost');
    if(!host)return;
    if(!ST.moi){
      if(ST.moiLoading){host.innerHTML='<p class="mut"><span class="spin"></span> 加载多所永续 OI 快照…</p>';return}
      if(ST.moiErr){host.innerHTML=`<p class="mut">多所快照加载失败：${esc(ST.moiErr)} <button type="button" class="btn mini" id="v4MoiRetry">重试</button></p>`;
        const b=host.querySelector('#v4MoiRetry');if(b)b.onclick=()=>{ensureMultiOi(true).then(renderOpMultiOi)};return}
      ensureMultiOi(false).then(renderOpMultiOi);
      host.innerHTML='<p class="mut"><span class="spin"></span> 加载多所永续 OI 快照…</p>';
      return;
    }
    const d=ST.moi,vs=d.venueStats||{};
    const {stale,ageText}=moiFreshness(d);
    const venueSummary=VENUE_ORDER.map(k=>{
      const s=vs[k]||{status:'missing',totalOiUsd:0},m=VENUE_META[k];
      const pct=d.totals?.totalOiUsd>0?(s.totalOiUsd/d.totals.totalOiUsd*100):0;
      const vAsOf=fin(s.asOf)&&s.asOf>0?` title="${m.name} 采样时间: ${new Date(s.asOf).toISOString().slice(0,16).replace('T',' ')} UTC"`:'';
      return `<span class="chip"${vAsOf}><i style="display:inline-block;width:7px;height:7px;border-radius:50%;background:${m.col};margin-right:4px"></i>${m.name} <b>${s.status==='ok'?fmtUsd(s.totalOiUsd):esc(s.status)}</b>${s.status==='ok'?` (${pct.toFixed(1)}%)`:''}</span>`;
    }).join('');
    const list=sortMultiCoins(d.coins,ST.moiSort,ST.moiQ).slice(0,25);
    const rowsHtml=list.map((r,i)=>{
      const bn=r.venues.binance?.oi||0,bb=r.venues.bybit?.oi||0,hl=r.venues.hyperliquid?.oi||0,okx=r.venues.okx?.oi||0,bg=r.venues.bitget?.oi||0;
      return `<tr>`+
        `<td>${i+1}</td>`+
        `<td><a href="javascript:void(0)" data-moi-sym="${esc(r.sym)}"><b>${esc(r.base)}</b></a>${stale?' <small class="mut">[归档]</small>':''}</td>`+
        `<td><b>${fmtUsd(r.totalOiUsd)}</b><div style="width:92px;margin-top:3px">${stackedBarHtml(r.venues)}</div></td>`+
        `<td class="${!stale&&r.binanceSharePct<35?'up':''}">${r.binanceSharePct.toFixed(1)}%</td>`+
        `<td>${bn?fmtUsd(bn):'—'}</td>`+
        `<td>${bb?fmtUsd(bb):'—'}</td>`+
        `<td>${hl?fmtUsd(hl):'—'}</td>`+
        `<td>${fmtUsd(okx+bg)}</td>`+
        `<td class="${!stale&&(r.frSpreadBps||0)>=5?'up':''}">${r.frSpreadBps!=null?r.frSpreadBps.toFixed(2)+' bps':'—'}</td>`+
      `</tr>`;
    }).join('')||`<tr><td colspan="9" style="text-align:center;color:var(--dim);padding:14px">无匹配合约</td></tr>`;

    const staleBanner=stale
      ?`<div class="banner on warn" style="margin:2px 0 8px">⚠️ <b>历史归档快照（${ageText}，已超 2h 实时有效窗）</b>：当前多交易所静态快照已超实时时效阈值，已自动降级为历史归档展示（取消实时高亮），不代表当前实时跨所资金共振。</div>`
      :'';

    host.innerHTML=
      staleBanner+
      `<div class="chips" style="margin:2px 0 8px"><span class="chip">${stale?'归档总 OI':'全网总 OI'} <b>${fmtUsd(d.totals?.totalOiUsd)}</b></span>${venueSummary}<span class="chip">快照 ${ageText}${stale?' · ⚠️历史归档':''}</span></div>`+
      `<div class="row" style="justify-content:space-between;gap:6px;margin-bottom:8px">`+
        `<div class="seg">`+
          `<button type="button" data-moi-s="total" class="${ST.moiSort==='total'?'on':''}">全网总 OI</button>`+
          `<button type="button" data-moi-s="offbn" class="${ST.moiSort==='offbn'?'on':''}">外所主控度</button>`+
          `<button type="button" data-moi-s="spread" class="${ST.moiSort==='spread'?'on':''}">跨所费率差</button>`+
        `</div>`+
        `<div class="row" style="gap:6px">`+
          `<input id="v4MoiSearch" placeholder="筛币种，如 HYPE" value="${esc(ST.moiQ)}" style="background:var(--card2);border:1px solid var(--line);border-radius:8px;padding:5px 9px;font-size:12px;width:128px">`+
          `<button type="button" class="btn mini" id="v4MoiReload">↻</button>`+
        `</div>`+
      `</div>`+
      `<div class="tblwrap"><table class="tbl"><thead><tr><th>#</th><th>币种</th><th>全网总 OI</th><th>币安占%</th><th>Binance</th><th>Bybit</th><th>Hyperliquid</th><th>OKX+Bitget</th><th>8h费率极差</th></tr></thead><tbody>${rowsHtml}</tbody></table></div>`+
      `<p class="mut" style="margin-top:6px">口径：各所 USDT/USD 永续名义持仓横向加总，费率统一折算为 8h 等效基点差（1 bps = 0.01%）。用于识别主战场在币安之外的品种（如 Hyperliquid 主导标的）。</p>`;

    host.querySelectorAll('[data-moi-s]').forEach(b=>b.onclick=()=>{ST.moiSort=b.dataset.moiS;renderOpMultiOi()});
    const inp=host.querySelector('#v4MoiSearch');
    if(inp)inp.oninput=()=>{ST.moiQ=inp.value;renderOpMultiOi();const i2=document.getElementById('v4MoiSearch');if(i2){i2.focus();i2.setSelectionRange(i2.value.length,i2.value.length)}};
    const rl=host.querySelector('#v4MoiReload');
    if(rl)rl.onclick=()=>{ensureMultiOi(true).then(renderOpMultiOi)};
    host.querySelectorAll('[data-moi-sym]').forEach(a=>a.onclick=e=>{
      e.preventDefault();
      if(typeof root.setJumpContext==='function')root.setJumpContext(list.map(x=>x.sym),'多所OI榜');
      if(typeof root.jumpSym==='function')root.jumpSym(a.dataset.moiSym);
    });
  }

  /* ---------------- 3. 历史证据页 / 信号页 / 决策页：离线大样本实证面板 ---------------- */
  function buildValidationHtml(d){
    const sc=d.scope||{};
    const wKey=ST.qWin||'1d';
    const qBlock=(d.quadrantValidation||{})[wKey]||{quadrants:{},baseline:{}};
    const qOrder=['trend','squeeze','flush','cover'];
    const qRows=qOrder.map(k=>{
      const q=(qBlock.quadrants||{})[k]||{label:k,n:0};
      return `<tr>`+
        `<td><b>${esc(q.label||k)}</b>${q.smallSample?' <span class="mut">· 小样本</span>':''}</td>`+
        `<td>${q.n||0}</td>`+
        `<td class="${cls(q.grossMeanPct)}">${fmtPct(q.grossMeanPct,3)}</td>`+
        `<td class="${cls(q.netMeanPct)}"><b>${fmtPct(q.netMeanPct,3)}</b></td>`+
        `<td class="${cls(q.medianPct)}">${fmtPct(q.medianPct,3)}</td>`+
        `<td>${q.netWinRate!=null?q.netWinRate.toFixed(1)+'%':'—'}</td>`+
        `<td class="${fin(q.tStat)&&Math.abs(q.tStat)>=1.96?(q.tStat>0?'up':'down'):'mut'}">${q.tStat!=null?(q.tStat>=0?'+':'')+q.tStat.toFixed(2):'—'}</td>`+
      `</tr>`;
    }).join('');

    const bRows=((d.scoreCalibration||{}).buckets||[]).map(b=>
      `<tr>`+
        `<td><b>${esc(b.label)}</b>${b.smallSample?' <span class="mut">· 小样本</span>':''}</td>`+
        `<td>${b.n}</td>`+
        `<td class="${cls(b.grossMeanPct)}">${fmtPct(b.grossMeanPct,3)}</td>`+
        `<td class="${cls(b.netMeanPct)}"><b>${fmtPct(b.netMeanPct,3)}</b></td>`+
        `<td>${b.netWinRate!=null?b.netWinRate.toFixed(1)+'%':'—'}</td>`+
        `<td class="${fin(b.tStat)&&Math.abs(b.tStat)>=1.96?(b.tStat>0?'up':'down'):'mut'}">${b.tStat!=null?(b.tStat>=0?'+':'')+b.tStat.toFixed(2):'—'}</td>`+
      `</tr>`
    ).join('');

    const gRows=((d.exitGridValidation||{}).rows||[]).map(g=>
      `<tr${g.isProdActive?' style="background:rgba(240,185,11,.08)"':''}>`+
        `<td>${g.isProdActive?'<span class="bdg pick">★ 现行</span> ':''}<b>${esc(g.label)}</b></td>`+
        `<td>${g.n}</td>`+
        `<td>${g.winRate!=null?g.winRate.toFixed(1)+'%':'—'}</td>`+
        `<td class="${cls(g.meanR)}">${g.meanR!=null?(g.meanR>=0?'+':'')+g.meanR.toFixed(3)+'R':'—'}</td>`+
        `<td>${g.pf!=null?g.pf.toFixed(2):'—'}</td>`+
        `<td>${g.timeoutPct!=null?g.timeoutPct.toFixed(1)+'%':'—'}</td>`+
      `</tr>`
    ).join('');

    const renderAblationTbl=(numTag,blk)=>{
      const list=(blk&&Array.isArray(blk.rows))?blk.rows:[];
      if(!list.length)return '';
      return `<b style="font-size:12px;display:block;margin:10px 0 5px">${numTag} ${esc(blk.title||'二级过滤消融实证')}</b>`+
        (blk.note?`<p class="mut" style="font-size:11px;margin:0 0 5px">${esc(blk.note)}</p>`:'')+
        `<div class="tblwrap"><table class="tbl"><thead><tr><th>二级过滤条件组合 (同主信号触发集)</th><th>保留 n (占比)</th><th>扣费胜率</th><th>单笔净均 R</th><th>累计总净 R</th><th>PF</th><th>t 统计量</th><th>被剔除子集均 R</th></tr></thead><tbody>`+
        list.map(r=>
          `<tr${r.isProdActive?' style="background:rgba(46,189,133,.08)"':''}>`+
            `<td>${r.isProdActive?'<span class="bdg pick">★ 门控</span> ':''}<b>${esc(r.label)}</b></td>`+
            `<td>${r.n}${r.retainPct!=null?` <small class="mut">(${r.retainPct.toFixed(0)}%)</small>`:''}</td>`+
            `<td>${r.winRate!=null?r.winRate.toFixed(1)+'%':'—'}</td>`+
            `<td class="${cls(r.meanR)}"><b>${r.meanR!=null?(r.meanR>=0?'+':'')+r.meanR.toFixed(3)+'R':'—'}</b></td>`+
            `<td class="${cls(r.totR)}">${r.totR!=null?(r.totR>=0?'+':'')+r.totR.toFixed(2)+'R':'—'}</td>`+
            `<td>${r.pf!=null?r.pf.toFixed(2):'—'}</td>`+
            `<td class="${fin(r.tStat)&&Math.abs(r.tStat)>=1.96?(r.tStat>0?'up':'down'):'mut'}">${r.tStat!=null?(r.tStat>=0?'+':'')+r.tStat.toFixed(2):'—'}</td>`+
            `<td class="${cls(r.rejectedMeanR)}">${r.rejectedN>0&&r.rejectedMeanR!=null?(r.rejectedMeanR>=0?'+':'')+r.rejectedMeanR.toFixed(3)+'R ('+r.rejectedN+'笔)':'—'}</td>`+
          `</tr>`
        ).join('')+
        `</tbody></table></div>`;
    };
    const renderMetaExtras=(blk)=>{
      if(!blk)return '';
      const dg=blk.diagnostics||{};
      const oofG=dg.oofMetrics?.lightgbm,oofL=dg.oofMetrics?.logisticRegression;
      const wfG=dg.walkForwardMetrics?.lightgbm,wfL=dg.walkForwardMetrics?.logisticRegression;
      const mg=dg.marginalOnRoute12||{};
      const wfAb=dg.walkForwardAblation||{};
      let extra='';
      if(oofG&&oofL){
        extra+=`<div class="chips" style="margin:4px 0 6px">`+
          `<span class="chip">Purged OOF AUC <b class="${oofG.rocAuc>=oofL.rocAuc?'up':'down'}">LGB ${oofG.rocAuc.toFixed(4)}</b> vs <b>LR ${oofL.rocAuc.toFixed(4)}</b></span>`+
          `<span class="chip">OOF Brier <b class="${oofG.brierScore<=oofL.brierScore?'up':'down'}">LGB ${oofG.brierScore.toFixed(4)}</b> vs <b>LR ${oofL.brierScore.toFixed(4)}</b></span>`+
          `<span class="chip">OOF LogLoss <b class="${oofG.logLoss<=oofL.logLoss?'up':'down'}">LGB ${oofG.logLoss.toFixed(4)}</b> vs <b>LR ${oofL.logLoss.toFixed(4)}</b></span>`+
          (wfG?.brierScore!=null&&wfL?.brierScore!=null?`<span class="chip">纯过去WF(${dg.walkForwardMetrics.oosSignals||0}笔) Brier <b class="${wfG.brierScore<=wfL.brierScore?'up':'down'}">LGB ${wfG.brierScore.toFixed(4)}</b> vs <b>LR ${wfL.brierScore.toFixed(4)}</b>${dg.walkForwardMetrics.pastOnlyPrevalenceBrier!=null?` <small class="mut">(历史率基准 ${dg.walkForwardMetrics.pastOnlyPrevalenceBrier.toFixed(4)})</small>`:''}</span>`:'')+
          (fin(dg.unweightedPositiveRatePct)&&fin(dg.weightedTargetCenterPct)?`<span class="chip" title="${esc(dg.probabilityTargetNotice||'')}">加权校准中心 <b>${dg.weightedTargetCenterPct.toFixed(1)}%</b> <small class="mut">(原始正例率 ${dg.unweightedPositiveRatePct.toFixed(1)}%)</small></span>`:'')+
          (fin(mg.route12BaseN)&&fin(mg.marginalRejectedAt42N)?`<span class="chip">路线一/二上LGB边际剔除 <b>${mg.marginalRejectedAt42N}笔</b> <small class="mut">(均 ${mg.marginalRejectedAt42MeanR!=null?(mg.marginalRejectedAt42MeanR>=0?'+':'')+mg.marginalRejectedAt42MeanR.toFixed(3)+'R':'—'} · 保留单笔 ${mg.route12MeanR!=null?(mg.route12MeanR>=0?'+':'')+mg.route12MeanR.toFixed(3):'—'}→${mg.keptAt42MeanR!=null?(mg.keptAt42MeanR>=0?'+':'')+mg.keptAt42MeanR.toFixed(3)+'R':'—'})</small></span>`:'')+
        `</div>`;
      }
      if(dg.probabilityTargetNotice){
        extra+=`<p class="mut" style="font-size:11px;margin:2px 0 6px">⚖️ <b>概率口径说明</b>：${esc(dg.probabilityTargetNotice)}</p>`;
      }
      if(Array.isArray(wfAb.rows)&&wfAb.rows.length){
        extra+=renderAblationTbl('⑥-WF',{
          title:'路线三纯过去滚动前推（Strictly Past-Only Walk-Forward）样本外消融对照',
          note:wfAb.note||'仅使用开仓前已完全平仓结案的历史样本滚动重训，零未来折信息。',
          rows:wfAb.rows
        });
      }
      const feats=Array.isArray(blk.featureImportance)?blk.featureImportance.slice().sort((a,b)=>(b.gainPct||0)-(a.gainPct||0)).slice(0,6):[];
      if(feats.length){
        extra+=`<div class="chips" style="margin:4px 0 6px"><span class="mut" style="font-size:11px">LightGBM 增益 Top6 特征（括号为 LR 标准化权重）：</span>`+
          feats.map(f=>`<span class="chip">${esc(f.label)} <b>${(f.gainPct||0).toFixed(1)}%</b> <small class="mut">(LR ${(f.lrCoefStd>=0?'+':'')+(f.lrCoefStd||0).toFixed(3)})</small></span>`).join('')+
        `</div>`;
      }
      return extra;
    };
    const abSection=renderAblationTbl('④',d.avwapVpAblation)+
      renderAblationTbl('⑤',d.microOrderflowAblation)+
      renderAblationTbl('⑥',d.metaLabelAblation)+
      renderMetaExtras(d.metaLabelAblation);

    const stamp=d.generatedAt?new Date(d.generatedAt).toISOString().slice(0,16).replace('T',' ')+' UTC':'';
    const sec2Title=d.scoreCalibration?.title||'独立 1h 历史多因子动量基准（共享线上权重函数 · 非日内 15/30/60m 实时采样校准）';
    return `<div class="chips" style="margin:2px 0 8px">`+
        `<span class="chip">引擎 <b>${esc(d.engine||'numpy')}</b></span>`+
        `<span class="chip">样本池 <b>Top${sc.universeCount||0}</b></span>`+
        `<span class="chip">日级观测 <b>${sc.totalDailyObs||0}</b></span>`+
        `<span class="chip">1h 连续观测 <b>${sc.totalHourlyObs||0}</b></span>`+
        (sc.totalHourlyGaps!=null?`<span class="chip">断档切段隔离 <b>${sc.totalHourlyGaps}</b></span>`:'')+
        `<span class="chip">双边成本扣减 <b>${sc.roundTripCostBps||10} bps</b></span>`+
        (sc.datasetSha256?`<span class="chip" title="输入数据集 SHA256: ${esc(sc.datasetSha256)}">摘要 <b>${esc(sc.datasetSha256.slice(0,10))}</b></span>`:'')+
        (sc.metaModelSha256?`<span class="chip" title="元标签模型产物 SHA256: ${esc(sc.metaModelSha256)}">${sc.modelPublication==='candidate-only'?'候选模型':'模型'} <b>${esc(sc.metaModelSha256.slice(0,10))}</b></span>`:'')+
        (sc.modelPublication==='candidate-only'?`<span class="chip">候选留档 · 未替换生产模型 <b>${esc(String(sc.productionModelSha256||'').slice(0,10))}</b></span>`:'')+
        (stamp?`<span class="chip">生成 <b>${stamp}</b></span>`:'')+
      `</div>`+
      `<div class="row" style="justify-content:space-between;margin:6px 0">`+
        `<b style="font-size:12px">① ΔOI × Δ价格 四象限次日条件收益（已扣双边成本）</b>`+
        `<div class="seg">`+
          ['1d','2d','3d'].map(w=>`<button type="button" data-v4-qw="${w}" class="${wKey===w?'on':''}">${w.replace('d','天窗口')}</button>`).join('')+
        `</div>`+
      `</div>`+
      `<div class="tblwrap" style="margin-bottom:10px"><table class="tbl"><thead><tr><th>象限分组 (|ΔOI|,|ΔP|≥5%)</th><th>观测数 n</th><th>次日毛均</th><th>扣费净均</th><th>净中位数</th><th>扣费正占比</th><th>t 统计量</th></tr></thead><tbody>${qRows}</tbody></table></div>`+
      `<b style="font-size:12px;display:block;margin:8px 0 5px">② ${esc(sec2Title)}</b>`+
      `<div class="tblwrap" style="margin-bottom:10px"><table class="tbl"><thead><tr><th>1h 多因子基准分档</th><th>样本数 n</th><th>+4h 毛均</th><th>+4h 扣费净均</th><th>扣费胜率</th><th>t 统计量</th></tr></thead><tbody>${bRows}</tbody></table></div>`+
      `<b style="font-size:12px;display:block;margin:8px 0 5px">③ 顺势回踩基准结构：TP1 分仓 × 时间止损向量化网格（保守同柱先止损）</b>`+
      `<div class="tblwrap"><table class="tbl"><thead><tr><th>出场参数组合</th><th>信号数 n</th><th>胜率</th><th>单笔均 R</th><th>PF</th><th>超时强平占比</th></tr></thead><tbody>${gRows}</tbody></table></div>`+
      abSection+
      `<ul class="mut" style="margin:7px 0 0 16px;font-size:11.5px;line-height:1.55">${(d.warnings||[]).map(w=>`<li>${esc(w)}</li>`).join('')}</ul>`;
  }

  function mountValidationCard(parentId,cardId,defaultOpen){
    if(typeof document==='undefined')return;
    const parent=document.getElementById(parentId);
    if(!parent)return;
    let card=document.getElementById(cardId);
    if(!card){
      card=document.createElement('details');
      card.id=cardId;
      card.className='card fold';
      if(defaultOpen)card.open=true;
      card.innerHTML='<summary><b>📊 离线大样本向量化实证校准（validation.json）</b><span>AVWAP筹码 · 5m订单流 · LightGBM vs LR 元标签</span></summary><div class="fold-body v4-val-body"></div>';
      parent.appendChild(card);
      card.ontoggle=()=>{if(card.open)paintValidationInto(card)};
    }
    if(card.open)paintValidationInto(card);
  }

  function paintValidationInto(card){
    const body=card.querySelector('.v4-val-body');
    if(!body)return;
    if(!ST.val){
      if(ST.valLoading){body.innerHTML='<p class="mut"><span class="spin"></span> 加载离线验证矩阵…</p>';return}
      if(ST.valErr){body.innerHTML=`<p class="mut">离线验证数据未就绪：${esc(ST.valErr)}</p>`;return}
      body.innerHTML='<p class="mut"><span class="spin"></span> 加载离线验证矩阵…</p>';
      ensureValidation(false).then(()=>paintValidationInto(card));
      return;
    }
    body.innerHTML=buildValidationHtml(ST.val);
    body.querySelectorAll('[data-v4-qw]').forEach(b=>b.onclick=()=>{
      ST.qWin=b.dataset.v4Qw;
      document.querySelectorAll('#v4ValEvidence,#v4ValSignal,#v4ValDecide,#v4ValOpportunity').forEach(c=>{if(c&&c.open)paintValidationInto(c)});
    });
  }

  function onNavigate(view){
    const curS=resolveStateS();
    if(view==='opportunity'){renderOpMultiOi();mountValidationCard('v-opportunity','v4ValOpportunity',false)}
    else if(view==='detail'&&curS?.dt?.sym)renderDetailMultiOi(curS.dt.sym);
    else if(view==='evidence')mountValidationCard('v-evidence','v4ValEvidence',true);
    else if(view==='signal')mountValidationCard('v-signal','v4ValSignal',false);
    else if(view==='decide')mountValidationCard('decideHost','v4ValDecide',false);
  }

  return Object.freeze({
    ensureMultiOi,ensureValidation,coinOfMultiOi,sortMultiCoins,moiFreshness,
    buildValidationHtml,renderDetailMultiOi,renderOpMultiOi,mountValidationCard,onNavigate,
    VENUE_META,VENUE_ORDER,MOI_SOURCE_MAX_AGE_MS,_state:ST
  });
});
