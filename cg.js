/* 清算 — Coinglass 全币种快照（cg-snapshot.json，每小时）
   终端化结构（对齐《去信号化重构方案》L1–L7）：
   L1 币种头 / L2 核心 KPI 胶囊条 / L3 首屏工作区（K 线 + 关键价位·多周期快照）
   L4 合约博弈 2x2 / L5 资金流 / L6 全币种深度表 / L7 客观口径说明。
   全部为客观数值，不含自动归因文案、不含 6 宫格信号卡、不含主观引导条。 */
'use strict';
const CG={rows:null,snapT:null,levels:null,loading:false,err:null,q:'',sort:'liq',dir:-1,open:{},
  sym:null,lvTab:'levels',lvOpen:false,tf:'1h',layers:{lv:true,ma:true},unit:'usd',
  kline:{key:'',rows:null,err:'',loading:false},alerts:null,
  liveWin:900000,liveMinUsd:1000,liveOnlyCur:false,
  liveLevels:{},lvLoading:{},gexExp:'ALL',heatCache:{},heatLoading:{}};

function cgSnapUrl(){return 'cg-snapshot.json?v='+Math.floor(Date.now()/300000)}
function cgGet(url,ms){
  if(typeof url==='string'&&!/^(https?:)?\/\//i.test(url)&&typeof jget==='function')return jget(url,ms||20000);
  const ctl=typeof AbortController!=='undefined'?new AbortController():null;
  let timer=null;
  const deadline=new Promise((_,reject)=>{
    timer=setTimeout(()=>{
      if(ctl)try{ctl.abort()}catch(e){}
      const err=new Error('请求超时');err.name='TimeoutError';
      reject(err);
    },ms||20000);
  });
  const req=Promise.resolve().then(()=>fetch(url,ctl?{signal:ctl.signal}:undefined)).then(r=>{
    if(!r.ok){const e=new Error('HTTP '+r.status);e.status=r.status;throw e}
    return r.json();
  });
  return Promise.race([req,deadline]).finally(()=>{if(timer)clearTimeout(timer)});
}
function cgEsc(v){return String(v==null?'':v).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]))}
function cgPct(v,d=2){return v==null||!isFinite(v)?'—':(v>=0?'+':'')+v.toFixed(d)+'%'}
function cgCls(v){return v==null||!isFinite(v)?'muted':(v>0?'up':(v<0?'down':'muted'))}
function cgPx(v){if(v==null||!isFinite(v))return '—';const a=Math.abs(v);return fN(v,a>=10000?1:(a>=100?2:(a>=1?3:6)))}

/* ---- 计价单位 / 单一价格源 / 快照新鲜度 ---- */
function cgOiMcapPct(r){
  if(!r||typeof r.oi!=='number'||typeof r.mc!=='number'||
    !Number.isFinite(r.oi)||!Number.isFinite(r.mc)||r.oi<=0||r.mc<=0)return null;
  const p=r.oi/r.mc*100;
  return Number.isFinite(p)?p:null;
}
function cgOiMcapText(r){const p=cgOiMcapPct(r);return p==null?'—':p.toFixed(1)+'%'}
/* omp/ompRaw are upstream diagnostics only; calculations use the same row's OI and cap. */
function cgBtcPx(){
  const t=CG.snapT,now=Date.now();
  if(typeof t!=='number'||!Number.isFinite(t)||t<=0||t>now||now-t>2*60*60*1000)return null;
  const btc=(CG.rows||[]).filter(r=>cgKey(r)==='BTC');
  if(btc.length!==1)return null;
  const px=btc[0].px;
  return typeof px==='number'&&Number.isFinite(px)&&px>0?px:null;
}
function cgPxOf(){const r=cgCur();return r&&r.px!=null?r.px:null}
function cgDist(p){const px=cgPxOf();if(px==null||p==null||!isFinite(p))return null;return (p-px)/px*100}
function cgAmt(v){
  if(v==null||!isFinite(v))return '—';
  const a=Math.abs(v);
  if(CG.unit==='btc'){
    const px=cgBtcPx();if(px==null)return '—';
    const b=a/px;if(!Number.isFinite(b))return '—';
    return fN(b,b>=1000?0:(b>=1?2:5))+' ₿';
  }
  return '$'+fC(a);
}
function cgSigned(v){if(v==null||!isFinite(v))return '—';return (v>0?'+':(v<0?'-':''))+cgAmt(v)}
function cgAgeMin(){return CG.snapT?Math.max(0,Math.round((Date.now()-CG.snapT)/60000)):null}
function cgFreshHtml(){
  const m=cgAgeMin();
  if(m==null)return '<span class="cg-fresh" id="cgFresh">快照时间未知</span>';
  if(m>=90)return '<span class="cg-fresh warn" id="cgFresh">快照延迟 '+m+' 分钟</span>';
  return '<span class="cg-fresh ok" id="cgFresh">快照 '+m+' 分钟前</span>';
}
function cgSetUnit(u){
  CG.unit=(u==='btc'?'btc':'usd');
  try{localStorage.setItem('cgUnit',CG.unit)}catch(e){}
  cgRender();
}

function cgLoad(force){
  const host=$('#cgHost');if(!host)return;
  if(CG.loading)return;
  if(CG.rows&&!force)return cgRender();
  CG.loading=true;CG.err=null;
  host.innerHTML='<p class="muted hint">加载 Coinglass 快照…</p>';
  cgGet(cgSnapUrl(),20000).then(r=>{
    if(!r||!Array.isArray(r.coins)||!r.coins.length)throw new Error('快照为空');
    CG.rows=r.coins.slice();
    CG.snapT=r.generatedAt||null;
    CG.levels=r.levels||{};
    CG.levelsMeta=r.levelsMeta||null;
    CG.missing=r.missing||[];
    if(!CG.sym||!CG.rows.some(x=>cgKey(x)===CG.sym))CG.sym=cgSymList()[0]||cgKey(CG.rows[0]);
    CG.loading=false;cgRender();
  }).catch(e=>{
    CG.loading=false;CG.err='加载失败：'+(e&&e.message||e);cgRender();
  });
}

function cgKey(r){return String(r.bs||r.s||'').toUpperCase()}
function cgLiq(r){return (r.ll||0)+(r.ls||0)}
function cgLongPct(r){const t=cgLiq(r);return t>0?(r.ll||0)/t*100:null}

/* 币种顺序：有关键价位的（主流 8 币）在前，其余按市值/爆仓额排 */
function cgSymList(){
  const rows=CG.rows||[];
  const lv=CG.levels||{};
  const head=Object.keys(lv);
  const seen=new Set(head);
  const rest=rows.slice().sort((a,b)=>(b.mc||0)-(a.mc||0)).map(cgKey).filter(s=>s&&!seen.has(s));
  return head.concat(rest);
}
function cgCur(){
  const rows=CG.rows||[];if(!rows.length)return null;
  return rows.find(r=>cgKey(r)===CG.sym)||rows[0];
}
function cgRank(r){
  const sorted=(CG.rows||[]).slice().sort((a,b)=>(b.mc||0)-(a.mc||0));
  const i=sorted.findIndex(x=>cgKey(x)===cgKey(r));
  return i>=0?'#'+(i+1):'';
}

/* ---------------- 渲染主入口 ---------------- */
function cgRender(){
  const host=$('#cgHost');if(!host)return;
  if(CG.err){host.innerHTML='<p class="muted hint">'+cgEsc(CG.err)+' · <a href="javascript:void(0)" id="cgRetry">重试</a></p>';
    const b=$('#cgRetry');if(b)b.onclick=()=>cgLoad(true);return}
  const rows=CG.rows||[];
  if(!rows.length){host.innerHTML='<p class="muted hint">暂无快照</p>';return}
  /* 若 CG.rows 由决策页/共振池预热填入，确保默认初始化 CG.sym，避免异步回调比对 CG.sym 失配 */
  if(!CG.sym||!rows.some(x=>cgKey(x)===CG.sym))CG.sym=cgSymList()[0]||cgKey(rows[0]);
  const r=cgCur();
  const stamp=CG.snapT?new Date(CG.snapT):null;
    host.innerHTML=
    cgHeadHtml(r)+
    cgKpiHtml(r)+
    cgLiveLiqShellHtml()+
    cgWsHtml(r)+
    cgOptHeatHtml(r)+
    cgBentoHtml(r)+
    cgFlowHtml(r)+
    cgTableHtml(rows)+
    cgNotesHtml(stamp,rows.length);
  cgBind();
  cgLiveLiqPaint();
  cgChartTick();
  cgCheckAlerts();
}

/* L1 全局币种头 */
function cgHeadHtml(r){
  const syms=cgSymList();
  const lvSyms=Object.keys(CG.levels||{});
  const chips=syms.filter((s,i)=>lvSyms.includes(s)||i<18);
  const liq=cgLiq(r),px=cgPxOf();
  return '<div class="cg-head" id="cgTop">'+
    '<div class="cg-head-top">'+
      '<div class="cg-head-id"><b>'+cgEsc(cgKey(r))+'</b><span class="cg-rank">'+cgRank(r)+'</span>'+
        '<span class="muted" style="font-size:10.5px">'+cgEsc(r.n||'')+'</span>'+
        '<button type="button" class="btn mini pri" data-cg-cockpit="'+cgEsc(cgKey(r))+'" style="padding:3px 8px;font-size:11px">🎯 作战室</button></div>'+
      '<div class="cg-head-px"><b data-copy="'+(px!=null?px:'')+'" title="点击复制裸数值">'+cgPx(px)+'</b>'+
        '<span class="'+cgCls(r.c)+'">'+cgPct(r.c)+'</span>'+
        '<span class="cg-unit" id="cgUnit"><button data-unit="usd"'+(CG.unit==='usd'?' class="on"':'')+' title="U 本位（USD）">USD</button>'+
        '<button data-unit="btc"'+(CG.unit==='btc'?' class="on"':'')+' title="币本位（BTC）· 快捷键 U">BTC</button></span></div>'+
    '</div>'+
    '<div class="cg-head-sub"><span class="muted">24h 爆仓 <b class="'+cgCls(liq?1:0)+'">'+cgAmt(liq)+'</b></span>'+
      '<span class="muted">OI <b>'+cgAmt(r.oi)+'</b></span>'+
      '<span class="muted">费率(年化) <b class="'+cgCls(r.fa)+'">'+(r.fa!=null?cgPct(r.fa,1):'—')+'</b></span>'+
      cgFreshHtml()+'</div>'+
    '<div class="seg cg-chips" id="cgChips">'+chips.map(s=>'<button data-s="'+cgEsc(s)+'"'+(s===cgKey(r)?' class="on"':'')+'>'+cgEsc(s)+'</button>').join('')+'</div>'+
  '</div>';
}

/* L2 核心 KPI 胶囊条（横向滑动，点击锚点跳转） */
function cgKpiHtml(r){
  const liq=cgLiq(r),lp=cgLongPct(r);
  const u=CG.unit==='btc'?'币本位':null;
  const items=[
    ['总市值',cgAmt(r.mc),'流通市值','cgSecOi'],
    ['24h 合约成交',cgAmt(r.vt),'永续+交割','cgSecFund'],
    ['全网持仓 OI',cgAmt(r.oi),cgPct(r.oc)+' 24h','cgSecOi'],
    ['24h 爆仓',cgAmt(liq),lp!=null?'多单占 '+lp.toFixed(0)+'%':'—','cgSecLiq'],
    ['加权费率',r.fa!=null?cgPct(r.fa,2):'—',r.fr!=null?('每小时 '+cgPct(r.fr,4)):'年化','cgSecFund'],
    ['ETF 净流入',(r.ef!=null&&r.ef!==0)?cgSigned(r.ef):'—',r.ed?('截至 '+cgEsc(r.ed)):'无数据','cgSecFlow'],
    ['恐惧贪婪',r.fg!=null?String(r.fg):'—','0–100 指数','cgSecFlow'],
    ['主动买占比',r.tb!=null?r.tb.toFixed(1)+'%':'—','24h 主动成交','cgSecLs'],
  ];
  return '<div class="cg-kpibar" id="cgKpi">'+items.map(it=>
    '<button class="cg-kpi" data-go="'+it[3]+'">'+
      '<span class="k">'+it[0]+'</span>'+
      '<span class="v">'+it[1]+'</span>'+
      '<span class="s">'+(u?u+' · ':'')+it[2]+'</span>'+
    '</button>').join('')+'</div>';
}

/* V2 实时强平流终端块（币安 !forceOrder@arr，局部增量刷新，不重绘主图） */
function cgFmtSpan(ms){
  const s=Math.max(0,Math.floor((ms||0)/1000));
  if(s<60)return s+'s';
  const m=Math.floor(s/60),r=s%60;
  return m>=60?(Math.floor(m/60)+'h'+(m%60)+'m'):(m+'m'+(r<10?'0':'')+r+'s');
}
function cgLiveLiqShellHtml(){
  if(typeof LiveLiq==='undefined')return '';
  return '<section class="card cg-liveliq" id="cgLiveLiq"><div id="cgLiveLiqBody"></div></section>';
}
function cgLiveLiqPaint(){
  if(typeof LiveLiq==='undefined')return;
  const body=typeof document!=='undefined'?document.getElementById('cgLiveLiqBody'):null;
  if(!body)return;
  const cur=cgCur(),curSym=cur?cgKey(cur):'BTC';
  const win=CG.liveWin||900000,minUsd=CG.liveMinUsd||1000;
  const allS=LiveLiq.summary(win,''),coinS=LiveLiq.summary(win,curSym);
  const tops=LiveLiq.topCoins(win,8);
  const tape=LiveLiq.tape({limit:12,minUsd,sym:CG.liveOnlyCur?curSym:''});
  const winLbl=win===300000?'5m':(win===900000?'15m':'1h');
  const stBadge=allS.connected
    ?'<span class="lsLive"><i></i>实时连接 · 有效覆盖 '+cgFmtSpan(allS.coveredMs)+' ('+allS.coveragePct.toFixed(0)+'%)'+(allS.gaps>0?' · 断连'+allS.gaps+'次':'')+'</span>'
    :(allS.on?'<span class="muted" style="font-size:11px">连接币安实时流…（已监听 '+cgFmtSpan(allS.coveredMs)+'）</span>':'<span class="muted" style="font-size:11px">已暂停（窗口有效覆盖 '+cgFmtSpan(allS.coveredMs)+'）</span>');
  const wins=[[300000,'5m'],[900000,'15m'],[3600000,'1h']].map(([w,l])=>'<button type="button" data-ll-win="'+w+'"'+(win===w?' class="on"':'')+'>'+l+'</button>').join('');
  const mins=[[1000,'≥$1K'],[10000,'≥$10K'],[50000,'≥$50K']].map(([v,l])=>'<button type="button" data-ll-min="'+v+'"'+(minUsd===v?' class="on"':'')+'>'+l+'</button>').join('');
  const topHtml=tops.length?tops.map(t=>
    '<button type="button" class="cg-ll-chip" data-ll-sym="'+cgEsc(t.base)+'" title="切换至 '+cgEsc(t.base)+'">'+
      '<b>'+cgEsc(t.base)+'</b><span>$'+fC(t.totalUsd)+'</span>'+
      '<em class="'+((t.longPct||0)>=50?'down':'up')+'">'+(t.longPct!=null?('多'+t.longPct.toFixed(0)+'%'):'')+'</em>'+
    '</button>').join(''):'<span class="muted" style="font-size:11.5px">等待窗口内强平事件推送…</span>';
  const tapeHtml=tape.length?tape.map(ev=>{
    const tStr=new Date(ev.ts).toISOString().slice(11,19);
    return '<div class="cg-ll-row">'+
      '<span class="muted">'+tStr+'</span>'+
      '<b data-ll-sym="'+cgEsc(ev.base)+'" style="cursor:pointer">'+cgEsc(ev.base)+'</b>'+
      '<span class="'+(ev.side==='long'?'down':'up')+'">'+(ev.side==='long'?'多强平':'空强平')+'</span>'+
      '<span>'+cgPx(ev.px)+'</span>'+
      '<b>$'+fC(ev.usd)+'</b>'+
    '</div>';
  }).join(''):'<p class="muted hint" style="margin:6px 0">当前筛选（'+(CG.liveOnlyCur?curSym+' · ':'全市场 · ')+'≥$'+fC(minUsd)+'）暂无新强平单</p>';
  body.innerHTML=
    '<div class="row" style="justify-content:space-between;gap:6px;margin-bottom:8px">'+
      '<div class="row" style="gap:8px"><b>⚡ 币安秒级强平流（USDⓈ-M）</b>'+stBadge+'</div>'+
      '<div class="row" style="gap:5px">'+
        '<button type="button" class="btn mini'+(allS.on?' pri':'')+'" data-ll-toggle="1">'+(allS.on?'⏸ 暂停':'📡 开启')+'</button>'+
        '<div class="seg">'+wins+'</div>'+
        '<div class="seg">'+mins+'</div>'+
        '<button type="button" class="btn mini'+(CG.liveOnlyCur?' pri':'')+'" data-ll-scope="1">'+(CG.liveOnlyCur?('仅 '+cgEsc(curSym)):'全市场')+'</button>'+
      '</div>'+
    '</div>'+
    '<div class="cg-ll-kpis">'+
      '<div class="cg-ll-kpi"><span>全市场 '+winLbl+' 强平下限（'+allS.count+'笔）</span><b>$'+fC(allS.totalUsd)+'</b><small><em class="down">多 $'+fC(allS.longUsd)+'</em> · <em class="up">空 $'+fC(allS.shortUsd)+'</em>'+(allS.largest?(' · 最大 '+cgEsc(allS.largest.base)+' $'+fC(allS.largest.usd)):'')+'</small></div>'+
      '<div class="cg-ll-kpi"><span>'+cgEsc(curSym)+' '+winLbl+' 强平下限（'+coinS.count+'笔）</span><b>$'+fC(coinS.totalUsd)+'</b><small><em class="down">多 $'+fC(coinS.longUsd)+'</em> · <em class="up">空 $'+fC(coinS.shortUsd)+'</em></small></div>'+
    '</div>'+
    '<div class="cg-ll-grid">'+
      '<div><div class="muted" style="font-size:11px;margin-bottom:4px">窗口强平热点 Top8（点击切币）</div><div class="cg-ll-chips">'+topHtml+'</div></div>'+
      '<div><div class="muted" style="font-size:11px;margin-bottom:4px">最新逐笔强平（UTC）</div><div class="cg-ll-tape">'+tapeHtml+'</div></div>'+
    '</div>'+
    '<p class="muted hint" style="margin:6px 0 0">口径：币安 !forceOrder@arr 对每合约每 1000ms 仅推送最大一笔强平单，统计值为真实强平下限，仅统计开启后的监听时段（'+cgFmtSpan(allS.coveredMs)+'）。</p>';
}

/* L3 首屏工作区：主图 + 右栏（关键价位 / 多周期快照） */
function cgWsHtml(r){
  const tf=['15m','1h','4h','1D','1W'].map(t=>'<button data-tf="'+t+'"'+(CG.tf===t?' class="on"':'')+'>'+t+'</button>').join('');
  const lay=[['lv','关键价位线'],['ma','MA20']].map(([k,n])=>
    '<button data-lay="'+k+'"'+(CG.layers[k]?' class="on"':'')+'>'+n+'</button>').join('');
  const tab=(CG.lvTab==='levels'?'':' class="on"');
  return '<section class="cg-ws" id="cgSecWs">'+
    '<div class="cg-chartcard">'+
      '<div class="cg-chart-tools"><div class="seg">'+tf+'</div><div class="seg">'+lay+'</div></div>'+
      '<div class="cg-chartwrap"><canvas id="cgKline"></canvas><div class="cg-chart-msg" id="cgKlineMsg">加载 K 线…</div></div>'+
      '<p class="muted hint cg-chart-note" id="cgKlineNote">Binance Vision 现货 K 线 · 仅展示历史价格</p>'+
    '</div>'+
    '<div class="cg-panel">'+
      '<div class="seg cg-panelseg"><button data-lvt="levels"'+(CG.lvTab==='levels'?' class="on"':'')+'>关键价位</button>'+
        '<button data-lvt="snap"'+tab+'>多周期快照</button></div>'+
      (CG.lvTab==='levels'?cgLevelsPanel(r):cgSnapPanel(r))+
    '</div>'+
  '</section>';
}

function cgKlinesReady(){
  const r=cgCur();if(!r)return false;
  return CG.kline.key===((r.bs||r.s)+'|'+CG.tf)&&!!CG.kline.rows;
}

const CG_SNAP_LEVELS_TTL_MS=2*3600*1000;
const CG_LIVE_LEVELS_TTL_MS=120000;

function cgValidSourceTs(v,now){
  return typeof v==='number'&&Number.isFinite(v)&&v>0&&v<=now+60000?v:null;
}
function cgRowMeta(x){
  return (Array.isArray(x)&&x[7]&&typeof x[7]==='object')?x[7]:null;
}
function cgRowMetricUnit(x){
  const m=cgRowMeta(x);
  const tp=Array.isArray(x)?x[0]:'';
  if(tp==='option_max_pain')return (Array.isArray(x)&&typeof x[5]==='number'&&Number.isFinite(x[5])&&x[5]>0)?'option_oi_notional':'model_level';
  if(m&&m.metricUnit)return m.metricUnit;
  if(tp==='gex_call_wall'||tp==='gex_put_wall'||tp==='gex_hvl')return 'model_level';
  return (Array.isArray(x)&&typeof x[5]==='number'&&Number.isFinite(x[5])&&x[5]>0)?'usd_notional':'model_level';
}
function cgLevelSetAsOf(d,fallbackSnapT,now){
  if(!d||typeof d!=='object')return null;
  const candidates=[];
  const explicitTs=cgValidSourceTs(d.sourceAsOf,now)??cgValidSourceTs(d.t,now);
  if(explicitTs!=null)candidates.push(explicitTs);
  else if(d.sourceAsOf==null&&d.t==null){
    const fb=cgValidSourceTs(fallbackSnapT,now);
    if(fb!=null)candidates.push(fb);
  }
  if(Array.isArray(d.rows)){
    for(const r of d.rows){
      const rt=cgValidSourceTs(cgRowMeta(r)?.sourceAsOf,now);
      if(rt!=null)candidates.push(rt);
    }
  }
  return candidates.length?Math.min.apply(null,candidates):null;
}

/* 读取当前币种有效关键价位：按真实有效源时间戳选最新值（实时重算新结果优先于旧快照，超过 2h 的旧快照显式隔离不冒充当前盘口） */
function cgLevelsOf(sym){
  const k=String(sym||'').toUpperCase(),now=Date.now();
  const snap=(CG.levels||{})[k]||null;
  const live=(CG.liveLevels||{})[k]||null;
  const hasSnapRows=!!(snap&&Array.isArray(snap.rows)&&snap.rows.length);
  const hasLiveRows=!!(live&&Array.isArray(live.rows)&&live.rows.length);
  const snapAsOf=hasSnapRows?cgLevelSetAsOf(snap,CG.snapT,now):null;
  const snapFresh=hasSnapRows&&snapAsOf!=null&&(now-snapAsOf<=CG_SNAP_LEVELS_TTL_MS);
  const liveAsOf=hasLiveRows?cgLevelSetAsOf(live,null,now):null;
  const liveFresh=hasLiveRows&&liveAsOf!=null&&(now-liveAsOf<=CG_LIVE_LEVELS_TTL_MS);
  if(liveFresh&&snapFresh)return liveAsOf>=snapAsOf?live:snap;
  if(liveFresh)return live;
  if(snapFresh)return snap;
  return null;
}
function cgStaleSnapInfo(sym){
  const k=String(sym||'').toUpperCase(),now=Date.now();
  const snap=(CG.levels||{})[k]||null;
  if(!snap||!Array.isArray(snap.rows)||!snap.rows.length)return null;
  const asOf=cgLevelSetAsOf(snap,CG.snapT,now);
  if(asOf!=null&&now-asOf<=CG_SNAP_LEVELS_TTL_MS)return null;
  return {asOf,ageMin:asOf!=null?Math.max(0,Math.round((now-asOf)/60000)):null};
}

function cgClusterBookWalls(levelsRaw,mid,isAsk,bandPct,minDistPct,minSepPct,topN){
  const step=mid*bandPct;
  if(!(step>0)||!Array.isArray(levelsRaw))return [];
  const map=new Map();
  for(const it of levelsRaw){
    const px=+it[0],qty=+it[1];
    if(!(px>0&&qty>0))continue;
    const dist=(px-mid)/mid;
    if(isAsk?(dist<minDistPct||dist>0.12):(dist>-minDistPct||dist<-0.12))continue;
    const bi=Math.round(px/step),usd=px*qty;
    const cur=map.get(bi);
    if(!cur)map.set(bi,[usd,px*usd]);else{cur[0]+=usd;cur[1]+=px*usd}
  }
  const ranked=[...map.values()].sort((a,b)=>b[0]-a[0]);
  const out=[];
  for(const [totUsd,wPx] of ranked){
    const avgPx=wPx/totUsd;
    if(out.some(p=>Math.abs(avgPx-p[0])/mid<minSepPct))continue;
    out.push([avgPx,Math.round(totUsd)]);
    if(out.length>=topN)break;
  }
  return out;
}

function cgRefreshPanelDom(){
  if(typeof document==='undefined')return;
  const r=cgCur();if(!r)return;
  const panel=document.querySelector('#cgSecWs .cg-panel');
  if(panel&&CG.lvTab==='levels'){
    const tab=(CG.lvTab==='levels'?'':' class="on"');
    panel.innerHTML='<div class="seg cg-panelseg"><button data-lvt="levels" class="on">关键价位</button><button data-lvt="snap"'+tab+'>多周期快照</button></div>'+cgLevelsPanel(r);
    $$('#cgSecWs [data-lvt]').forEach(b=>b.onclick=()=>{CG.lvTab=b.dataset.lvt;cgRender()});
    const more=$('#cgLvMore');if(more)more.onclick=()=>{CG.lvOpen=!CG.lvOpen;cgRefreshPanelDom()};
    const rf=$('#cgLvRefresh');if(rf)rf.onclick=()=>cgEnsureLiveLevels(cgKey(r),true);
    $$('#cgSecWs .cg-bell').forEach(b=>b.onclick=e=>{e.stopPropagation();cgPopOpen(b,+b.dataset.bell)});
  }
  cgChartDraw();
}

function cgEnsureLiveLevels(sym,force){
  const k=String(sym||'').toUpperCase();
  if(!k)return Promise.resolve(null);
  if(!force&&cgLevelsOf(k))return Promise.resolve(cgLevelsOf(k));
  if(!force&&CG.lvLoading[k])return CG.lvLoading[k];
  const isMajor=/^(BTC|ETH|SOL|BNB|XRP|DOGE)$/.test(k);
  const spotLim=isMajor?5000:1000;
  const cands=[k+'USDT'].concat(/^1000/.test(k)?[]:['1000'+k+'USDT']);

  const tryDepth=async(baseUrl,lim)=>{
    for(const cs of cands){
      try{
        const d=await cgGet(baseUrl+'?symbol='+cs+'&limit='+lim,10000);
        const recvAt=Date.now();
        if(d&&Array.isArray(d.bids)&&d.bids.length&&Array.isArray(d.asks)&&d.asks.length){
          const rawTs=+(d.T||d.E);
          const sourceAsOf=cgValidSourceTs(rawTs,recvAt)??recvAt;
          const scale=(/^1000/.test(cs)&&!/^1000/.test(k))?1000:1;
          const bids=scale===1?d.bids:d.bids.map(x=>[+x[0]/scale,+x[1]*scale]);
          const asks=scale===1?d.asks:d.asks.map(x=>[+x[0]/scale,+x[1]*scale]);
          return {bids,asks,mid:(+bids[0][0]+ +asks[0][0])/2,sourceAsOf};
        }
      }catch(e){}
    }
    return null;
  };

  const job=Promise.resolve().then(async()=>{
    const [spBook,fuBook]=await Promise.all([
      tryDepth('https://data-api.binance.vision/api/v3/depth',spotLim),
      tryDepth('https://www.binance.com/fapi/v1/depth',1000),
      typeof whaleEnsureQuiet==='function'?whaleEnsureQuiet().catch(()=>null):Promise.resolve(null),
      (typeof GexState!=='undefined'&&typeof GexState.loadQuiet==='function')?GexState.loadQuiet(false).catch(()=>null):Promise.resolve(null)
    ]);
    const now=Date.now();
    const refPx=spBook?.mid||fuBook?.mid||cgPxOf();
    const rows=[];
    const sources={
      binance_spot_depth:{status:spBook?'ok':'missing',sourceAsOf:spBook?.sourceAsOf||null},
      binance_futures_depth:{status:fuBook?'ok':'missing',sourceAsOf:fuBook?.sourceAsOf||null},
      hyperliquid_whale_liq:{status:'missing',sourceAsOf:null},
      gex_options:{status:'missing',sourceAsOf:null}
    };
    if(spBook&&refPx>0){
      const spMeta={source:'binance_spot_depth',sourceAsOf:spBook.sourceAsOf,metricUnit:'usd_notional',gammaUsd1Pct:null};
      for(const [px,usd] of cgClusterBookWalls(spBook.asks,spBook.mid,true,0.0035,0.0025,0.004,2))
        rows.push(['spot_sell_wall','spot','Binance 现货',px,+(px/refPx-1)*100,usd,'现货盘口大额卖墙',{...spMeta}]);
      for(const [px,usd] of cgClusterBookWalls(spBook.bids,spBook.mid,false,0.0035,0.0025,0.004,2))
        rows.push(['spot_buy_wall','spot','Binance 现货',px,+(px/refPx-1)*100,usd,'现货盘口大额买墙',{...spMeta}]);
    }
    if(fuBook&&refPx>0){
      const fuMeta={source:'binance_futures_depth',sourceAsOf:fuBook.sourceAsOf,metricUnit:'usd_notional',gammaUsd1Pct:null};
      for(const [px,usd] of cgClusterBookWalls(fuBook.asks,fuBook.mid,true,0.0012,0.0008,0.0018,2))
        rows.push(['futures_sell_wall','futures','Binance 永续',px,+(px/refPx-1)*100,usd,'永续近端卖单墙',{...fuMeta}]);
      for(const [px,usd] of cgClusterBookWalls(fuBook.bids,fuBook.mid,false,0.0012,0.0008,0.0018,2))
        rows.push(['futures_buy_wall','futures','Binance 永续',px,+(px/refPx-1)*100,usd,'永续近端买单墙',{...fuMeta}]);
    }
    if(typeof WHALE!=='undefined'&&WHALE.data&&Array.isArray(WHALE.data.coins)&&refPx>0){
      const whTs=cgValidSourceTs(+(WHALE.data.updatedAt||WHALE.data.generatedAt),now);
      if(whTs!=null&&(now-whTs<=CG_SNAP_LEVELS_TTL_MS)){
        const wc=WHALE.data.coins.find(x=>String(x.coin||'').toUpperCase().replace(/-USD$/,'')===k);
        if(wc&&Array.isArray(wc.holders)){
          let whEmitted=false;
          for(const [sc,ltp,lbl] of [['S','liquidation_short','HL 巨鲸空单强平簇'],['L','liquidation_long','HL 巨鲸多单强平簇']]){
            const sub=wc.holders.filter(h=>h.s===sc&&h.lq>0&&h.v>0&&Math.abs(h.lq-refPx)/refPx<=0.12&&(sc==='S'?h.lq>refPx:h.lq<refPx));
            if(sub.length){
              const step=refPx*0.006,bm=new Map();
              for(const h of sub){const bi=Math.round(h.lq/step),b=bm.get(bi)||[0,0];b[0]+=h.v;b[1]+=h.lq*h.v;bm.set(bi,b)}
              const best=[...bm.values()].sort((a,b)=>b[0]-a[0])[0];
              const lpx=best[1]/best[0];
              rows.push([ltp,'futures','Hyperliquid',lpx,+(lpx/refPx-1)*100,Math.round(best[0]),lbl,{source:'hyperliquid_whale_liq',sourceAsOf:whTs,metricUnit:'usd_notional',gammaUsd1Pct:null}]);
              whEmitted=true;
            }
          }
          sources.hyperliquid_whale_liq={status:whEmitted?'ok':'no_near_cluster',sourceAsOf:whTs};
        }else{
          sources.hyperliquid_whale_liq={status:'symbol_absent',sourceAsOf:whTs};
        }
      }else{
        const rawWhTs=+(WHALE.data.updatedAt||WHALE.data.generatedAt);
        sources.hyperliquid_whale_liq={status:'stale_archived',sourceAsOf:Number.isFinite(rawWhTs)&&rawWhTs>0?rawWhTs:null};
      }
    }
    /* 严格通过 GexState.freshOf 门禁读取期权关键位，严禁回退过期 GexState.raw.map，且绝不将 Gamma 暴露伪造为订单金额 */
    if(typeof GexState!=='undefined'&&refPx>0){
      const gx=(typeof GexState.freshOf==='function')?GexState.freshOf(k+'USDT',CG_SNAP_LEVELS_TTL_MS,now):null;
      if(gx){
        const gxTs=cgValidSourceTs(+gx.updatedAt,now)??now;
        const hasGamma=typeof gx.netGex==='number'&&Number.isFinite(gx.netGex);
        const gammaUsd=hasGamma?Math.round(gx.netGex*1e6):null;
        let gxEmitted=false;
        [
          ['cw','gex_call_wall','期权 CallWall 压力墙',true],
          ['pw','gex_put_wall','期权 PutWall 支撑墙',true],
          ['hvl','gex_hvl','期权 HVL 零Gamma线',false],
          ['maxPosGex','gex_max_pos','期权 正Gamma磁吸极值(+Γ)',true],
          ['maxNegGex','gex_max_neg','期权 负Gamma加速极值(-Γ)',true]
        ].forEach(([gk,gtp,lbl,useG])=>{
          const p=+gx[gk];
          if((gk==='maxPosGex'||gk==='maxNegGex')&&(p===+gx.cw||p===+gx.pw))return;
          if(p>0&&Math.abs(p-refPx)/refPx<=0.15){
            const gv=useG?gammaUsd:null;
            rows.push([gtp,'options','Deribit 期权',p,+(p/refPx-1)*100,null,lbl,{
              source:'gex_options',sourceAsOf:gxTs,
              metricUnit:gv!=null?'usd_gamma_1pct':'model_level',
              gammaUsd1Pct:gv
            }]);
            gxEmitted=true;
          }
        });
        sources.gex_options={status:gxEmitted?'ok':'out_of_band',sourceAsOf:gxTs};
      }else{
        const rawGx=GexState.raw?.map?.get?.(k+'USDT')||null;
        const rawGt=+(rawGx&&rawGx.updatedAt);
        sources.gex_options={status:rawGx?'stale_archived':'missing',sourceAsOf:Number.isFinite(rawGt)&&rawGt>0?rawGt:null};
      }
    }
    const rowTsList=rows.map(r=>cgValidSourceTs(cgRowMeta(r)?.sourceAsOf,now)).filter(v=>v!=null);
    const effAsOf=rowTsList.length?Math.min.apply(null,rowTsList):now;
    const built={t:now,sourceAsOf:effAsOf,px:refPx,st:'live-multi',sources,rows,empty:!rows.length};
    CG.liveLevels[k]=built;
    return built;
  }).catch(()=>({t:Date.now(),sourceAsOf:Date.now(),rows:[],empty:true})).finally(()=>{
    delete CG.lvLoading[k];
    if(typeof document!=='undefined'){
      const curR=cgCur();
      if((CG.sym||curR&&cgKey(curR))===k)cgRefreshPanelDom();
    }
  });
  CG.lvLoading[k]=job;
  return job;
}

function cgFormatSourceDisclosure(d){
  const srcs=d&&d.sources;
  if(!srcs||typeof srcs!=='object')return '';
  const now=Date.now();
  const labels=[
    ['coinglass_key_levels','Coinglass'],
    ['binance_spot_depth','现货盘口'],
    ['binance_futures_depth','永续盘口'],
    ['hyperliquid_whale_liq','HL巨鲸'],
    ['gex_options','期权GEX']
  ];
  const parts=[];
  for(const [k,name] of labels){
    const s=srcs[k];if(!s)continue;
    const age=cgValidSourceTs(s.sourceAsOf,now)!=null?Math.max(0,Math.round((now-s.sourceAsOf)/60000))+'m前':(s.sourceAsOf?Math.round((now-s.sourceAsOf)/3600000)+'h前':'无');
    if(s.status==='ok')parts.push(name+'(有效·'+age+')');
    else if(s.status==='stale_archived')parts.push(name+'(超2h归档停用·'+age+')');
    else if(s.status==='no_near_cluster'||s.status==='out_of_band')parts.push(name+'(±12%无近端簇)');
    else if(s.status==='symbol_absent'||s.status==='missing')parts.push(name+'(缺失)');
  }
  return parts.length?'逐源状态：'+parts.join(' · '):'';
}

/* 关键价位：上阻 / 现价锚点 / 下撑，带强度条与本地预警铃 */
function cgLevelsPanel(r){
  const sym=cgKey(r),now=Date.now();
  const d=cgLevelsOf(sym);
  const staleSnap=cgStaleSnapInfo(sym);
  if(!d||!d.rows||!d.rows.length){
    const tried=CG.liveLevels[sym]&&CG.liveLevels[sym].empty&&(now-(CG.liveLevels[sym].t||0)<60000);
    if(!tried&&typeof document!=='undefined'&&!CG.lvLoading[sym])setTimeout(()=>cgEnsureLiveLevels(sym,false),0);
    const staleHint=staleSnap?'<span class="warn">（原快照关键位已滞后 '+(staleSnap.ageMin!=null?staleSnap.ageMin+' 分钟':'超时')+'，已隔离停用）</span>':'';
    if(CG.lvLoading[sym]||!tried)
      return '<p class="muted hint" style="margin:8px 2px"><span class="spin"></span> 正在聚合 '+cgEsc(sym)+' 实时盘口大单墙、巨鲸强平簇与期权关键位…'+staleHint+'</p>';
    return '<p class="muted hint" style="margin:8px 2px">该币暂无有效关键价位数据'+staleHint+' · <button type="button" class="btn mini" id="cgLvRefresh">重试</button></p>';
  }
  const rows=d.rows.filter(x=>{
    const rt=cgRowMeta(x)?.sourceAsOf;
    return rt==null||(cgValidSourceTs(rt,now)!=null&&now-rt<=CG_SNAP_LEVELS_TTL_MS);
  }).sort((a,b)=>(b[3]||0)-(a[3]||0));
  const notionalAmts=rows.filter(x=>cgRowMetricUnit(x)==='usd_notional'&&typeof x[5]==='number'&&isFinite(x[5])&&x[5]>0).map(x=>Math.abs(x[5]));
  const maxAmt=notionalAmts.length?Math.max.apply(null,notionalAmts):0;
  const livePx=cgLivePxOf(sym);
  const px=cgPxOf();
  const dAsOf=cgLevelSetAsOf(d,CG.snapT,now)||0;
  const cur=livePx!=null?livePx:(d.px&&dAsOf>(CG.snapT||0)?d.px:(px!=null?px:(d.px||(rows.find(x=>x[0]==='current_price')||[])[3]||r.px)));
  const up=[],dn=[];
  rows.forEach(x=>{
    if(x[0]==='current_price')return;
    const p=x[3];if(p==null)return;
    /* 严格物理方向校验：卖墙/空单强平只能在现价上方作阻力，买墙/多单强平只能在现价下方作支撑；已被现价击穿的旧挂单墙自动剔除 */
    const tp=x[0];
    if((tp==='spot_sell_wall'||tp==='futures_sell_wall'||tp==='liquidation_short')&&p<=cur)return;
    if((tp==='spot_buy_wall'||tp==='futures_buy_wall'||tp==='liquidation_long')&&p>=cur)return;
    (p>=cur?up:dn).push(x);
  });
  /* 若快照价位因行情大幅波动导致单侧被击穿殆尽，后台静默拉取最新实时盘口墙补齐 */
  if((!up.length||!dn.length)&&d.st!=='live-multi'&&typeof document!=='undefined'&&!CG.lvLoading[sym]){
    setTimeout(()=>cgEnsureLiveLevels(sym,true),0);
  }
  const distFromCur=p=>(cur>0&&p!=null&&isFinite(p))?((p-cur)/cur*100):cgDist(p);
  up.sort((a,b)=>Math.abs(distFromCur(a[3])||0)-Math.abs(distFromCur(b[3])||0));
  dn.sort((a,b)=>Math.abs(distFromCur(a[3])||0)-Math.abs(distFromCur(b[3])||0));
  let upList=up,dnList=dn;
  if(!CG.lvOpen){
    upList=up.slice(0,2);dnList=dn.slice(0,2);
    let need=4-upList.length-dnList.length;
    if(need>0){const e=up.slice(2,2+need);upList=upList.concat(e);need-=e.length}
    if(need>0){const e=dn.slice(2,2+need);dnList=dnList.concat(e)}
  }
  const rowHtml=x=>{
    const k=CG_LV_KIND[x[0]]||{c:'muted',tag:x[1]==='spot'?'现货':(x[1]==='futures'?'合约':'')};
    const mUnit=cgRowMetricUnit(x),meta=cgRowMeta(x);
    const isNotional=mUnit==='usd_notional'&&typeof x[5]==='number'&&isFinite(x[5])&&x[5]>0;
    const pct=(isNotional&&maxAmt>0)?Math.max(3,Math.round(Math.abs(x[5])/maxAmt*100)):0;
    let metricTxt='';
    if(isNotional)metricTxt=cgAmt(x[5]);
    else if(mUnit==='option_oi_notional'&&typeof x[5]==='number'&&isFinite(x[5])&&x[5]>0)
      metricTxt='期权持仓名义 '+cgAmt(x[5]);
    else if(mUnit==='usd_gamma_1pct'&&meta&&typeof meta.gammaUsd1Pct==='number'&&isFinite(meta.gammaUsd1Pct))
      metricTxt='净Gamma '+cgSigned(meta.gammaUsd1Pct)+'/1%波动';
    else metricTxt='模型点位 · 无挂单金额';
    const rAge=meta&&cgValidSourceTs(meta.sourceAsOf,now)!=null?Math.max(0,Math.round((now-meta.sourceAsOf)/60000))+'m前':'';
    const dist=distFromCur(x[3]);
    const on=cgHasAlert(sym,x[3]);
    return '<div class="cg-lvrow '+k.c+'" data-price="'+x[3]+'">'+
      (pct>0?'<i class="cg-lvi" style="width:'+pct+'%"></i>':'')+
      '<div class="cg-lvb"><b>'+cgEsc(x[6]||'')+'</b>'+(k.tag?'<em>'+cgEsc(k.tag)+'</em>':'')+
        '<span>'+cgEsc([x[2],metricTxt,rAge].filter(Boolean).join(' · '))+'</span></div>'+
      '<div class="cg-lvr"><b class="'+k.c+'" data-copy="'+x[3]+'" title="点击复制裸数值">'+cgPx(x[3])+'</b>'+
        '<span class="'+(dist>=0?'down':'up')+'">'+(dist!=null?cgPct(dist,2):'')+'</span></div>'+
      '<button class="cg-bell'+(on?' on':'')+'" data-bell="'+x[3]+'" title="'+(on?'已设预警':'设置价格预警')+'">'+(on?'◉':'○')+'</button>'+
    '</div>';
  };
  const total=up.length+dn.length;
  const cap=(cls,name,shown,all)=>'<span class="cg-lvcap '+cls+'">'+name+' · '+(CG.lvOpen?all+' 档':'显示 '+shown+'/'+all+' 档')+'</span>';
  let h='<div class="cg-lvpanel">';
  if(upList.length)h+='<div class="cg-lvsec">'+cap('down','上方阻力',upList.length,up.length)+upList.map(rowHtml).join('')+'</div>';
  h+='<div class="cg-lvanchor"><span>当前价格锚点</span><b data-copy="'+(cur!=null?cur:'')+'" title="点击复制裸数值">'+cgPx(cur)+'</b></div>';
  if(dnList.length)h+='<div class="cg-lvsec">'+cap('up','下方支撑',dnList.length,dn.length)+dnList.map(rowHtml).join('')+'</div>';
  h+='</div>';
  if(total>4)h+='<button class="btn mini cg-more" id="cgLvMore">'+(CG.lvOpen?'收起（仅看最近 4 档）':'展开全部 '+total+' 档')+'</button>';
  const srcTxt=d.st==='live-multi'||d.st==='public-depth-whale-gex'?'公开多源聚合（盘口名义挂单额与期权 Gamma 分轴呈现）':'Coinglass 关键位快照';
  const disc=cgFormatSourceDisclosure(d);
  h+='<p class="muted hint" style="margin:6px 2px 0">数据源：'+srcTxt+' <button type="button" class="btn mini" id="cgLvRefresh" style="padding:1px 6px;font-size:10.5px;margin-left:4px">↻ 实时重算</button>'+(disc?'<br>'+cgEsc(disc):'')+'<br>距离%按当前现价实时派生；强度条仅对齐盘口/强平美元名义额；铃档=本地预警。</p>';
  return h;
}

/* 多周期快照：只有客观数值矩阵 */
function cgSnapPanel(r){
  const p=r.p||{};
  const rows=[['1h',p.h1],['4h',p.h4],['24h',p.h24],['7d',p.d7],['30d',p.d30]];
  let h='<div class="tblwrap cg-snapwrap"><table class="tbl cg-snap"><thead><tr>'+
    '<th>周期</th><th>涨跌幅</th></tr></thead><tbody>';
  rows.forEach(([k,v])=>h+='<tr><td class="ta-l">'+k+'</td><td class="'+cgCls(v)+'">'+cgPct(v)+'</td></tr>');
  h+='</tbody></table></div>';
  const lp=cgLongPct(r),tb=r.tb;
  h+='<div class="cg-bars">';
  if(lp!=null)h+='<div class="cg-bar"><div class="cg-bar-l"><span class="up">多单爆仓 '+lp.toFixed(0)+'%</span><span class="down">空单 '+(100-lp).toFixed(0)+'%</span></div>'+
    '<div class="cg-bar-t"><i class="up" style="width:'+lp.toFixed(1)+'%"></i></div></div>';
  if(tb!=null)h+='<div class="cg-bar"><div class="cg-bar-l"><span class="up">主动买入 '+tb.toFixed(1)+'%</span><span class="down">主动卖出 '+(100-tb).toFixed(1)+'%</span></div>'+
    '<div class="cg-bar-t"><i class="up" style="width:'+tb.toFixed(1)+'%"></i></div></div>';
  h+='</div>';
  h+='<p class="muted hint" style="margin:6px 2px 0">多周期仅含价格涨跌与 24h 主动成交/爆仓结构；OI 变化率只有 24h 口径（见下方持仓结构）。</p>';
  return h;
}

/* L3.5 期权 GEX 多到期切面 & OI 杠杆清算热力图近似模型（零后端按需生成） */
function cgOptHeatHtml(r){
  if(typeof document==='undefined'&&typeof GexState==='undefined'&&typeof LiveLiq==='undefined')return '';
  const sym=cgKey(r);
  const exp=CG.gexExp||'ALL';
  const gx=(typeof GexState!=='undefined'&&typeof GexState.sliceOf==='function')
    ?GexState.sliceOf(sym+'USDT',exp,24*3600000)
    :((typeof GexState!=='undefined'&&typeof GexState.freshOf==='function')?GexState.freshOf(sym+'USDT',24*3600000):null);
  const exps=['ALL','0','1','w1','M1'].map(k=>`<button type="button" data-cg-gexp="${k}"${exp===k?' class="on"':''}>${k==='0'?'最近':(k==='1'?'次近':(k==='w1'?'≤7天':(k==='M1'?'≤30天':'ALL')))}</button>`).join('');
  let gexBody='';
  if(gx){
    gexBody=`<p class="mut">${exp==='ALL'?'全到期合计':'到期日 '+cgEsc(gx.expiryLabel||gx.mainExp)} · 周/月窗口取范围内最远一期</p><div style="display:grid;grid-template-columns:repeat(3,1fr);gap:6px;font-size:11px;margin-top:6px">`+
      `<div><span class="mut" style="display:block;font-size:10px">Call Wall 压力</span><b class="down">${cgPx(gx.cw)}</b></div>`+
      `<div><span class="mut" style="display:block;font-size:10px">Put Wall 支撑</span><b class="up">${cgPx(gx.pw)}</b></div>`+
      `<div><span class="mut" style="display:block;font-size:10px">HVL 零Γ翻转</span><b style="color:#fbbf24">${gx.hvl?cgPx(gx.hvl):'—'}</b></div>`+
      `<div><span class="mut" style="display:block;font-size:10px">正Γ磁吸极值</span><b style="color:#5e8ee6">${gx.maxPosGex?cgPx(gx.maxPosGex):'—'}</b></div>`+
      `<div><span class="mut" style="display:block;font-size:10px">负Γ加速极值</span><b style="color:#b28dcc">${gx.maxNegGex?cgPx(gx.maxNegGex):'—'}</b></div>`+
      `<div><span class="mut" style="display:block;font-size:10px">净GEX / PCR</span><b>${gx.netGex!=null?(gx.netGex>=0?'+':'')+gx.netGex.toFixed(1)+'M':'—'} · ${gx.pcr!=null?gx.pcr:'—'}</b></div>`+
    `</div>`;
  }else{
    gexBody=`<p class="mut hint" style="margin:6px 0 0">当前标的 (${cgEsc(sym)}) 所选期限缺少有效数据或已到期；BTC / ETH / SOL / XRP 可点击右侧实时 BS 重算。</p>`;
  }

  const heat=CG.heatCache?.[sym];
  const hLoad=!!CG.heatLoading?.[sym];
  let heatBody='';
  if(heat&&heat.ok&&heat.buckets.length){
    const topRows=[...(heat.topAbove||[]).slice(0,3).reverse(),...(heat.topBelow||[]).slice(0,3)];
    heatBody=`<div style="margin-top:6px;display:flex;flex-direction:column;gap:3px">`+
      topRows.map(b=>{
        const isShort=b.price>=heat.refPx;
        const pct=Math.max(4,Math.round((b.intensity||0)*100));
        return `<div style="display:flex;align-items:center;gap:6px;font-size:10.5px">`+
          `<span class="${isShort?'down':'up'}" style="width:74px;flex:none">${isShort?'空爆':'多爆'} ${b.domLev||''}x</span>`+
          `<b style="width:68px;flex:none">${cgPx(b.price)}</b>`+
          `<div style="flex:1;height:6px;background:rgba(255,255,255,.06);border-radius:3px;overflow:hidden"><i style="display:block;width:${pct}%;height:100%;background:${isShort?'var(--down)':'var(--up)'}"></i></div>`+
          `<span class="mut" style="width:64px;text-align:right;flex:none">${cgAmt(isShort?b.shortUsd:b.longUsd)}</span>`+
        `</div>`;
      }).join('')+
    `</div><p class="mut hint" style="margin:5px 0 0">${cgEsc(heat.disclaimer||'')}</p>`;
  }else if(hLoad){
    heatBody=`<p class="mut hint" style="margin:6px 0 0"><span class="spin"></span> 正在拉取 ${cgEsc(sym)} 近 6 天 1h 闭线与 OI 变化，近似推演强平密集区…</p>`;
  }else if(heat&&heat.err){
    heatBody=`<p class="mut hint" style="margin:6px 0 0">推演失败：${cgEsc(heat.err)}</p>`;
  }else{
    heatBody=`<p class="mut hint" style="margin:6px 0 0">点击右上「↻ OI清算热力图」：直接基于 Binance 1h OI 正增量与 [5x..100x] 杠杆档位因果推演并扣除已扫盘仓位（近似模型）。</p>`;
  }

  return `<section class="cg-bentos" style="grid-template-columns:repeat(auto-fit,minmax(290px,1fr));margin-bottom:9px">`+
    `<article class="cg-bento"><div class="row" style="justify-content:space-between;gap:6px;flex-wrap:wrap"><h4 style="margin:0">Deribit 期权 GEX 到期切面</h4><div class="row" style="gap:4px"><div class="seg">${exps}</div><button type="button" class="btn mini" data-cg-gex-live="1" style="padding:2px 6px;font-size:10.5px">↻ 实时BS</button></div></div>${gexBody}</article>`+
    `<article class="cg-bento"><div class="row" style="justify-content:space-between;gap:6px"><h4 style="margin:0">清算热力图（OI×杠杆近似）</h4><button type="button" class="btn mini" data-map-study="map">分杠杆地图</button><button type="button" class="btn mini" data-map-study="real">实际强平</button><button type="button" class="btn mini" data-cg-heat-go="${cgEsc(sym)}" style="padding:2px 7px;font-size:10.5px">↻ OI清算热力图</button></div>${heatBody}</article>`+
  `</section>`;
}

function cgLoadHeatmap(sym){
  const k=String(sym||'').toUpperCase();
  if(!k||typeof LiveLiq==='undefined'||typeof LiveLiq.computeHeatmap!=='function')return;
  if(CG.heatLoading[k])return;
  CG.heatLoading[k]=true;cgRender();
  const baseApi=typeof API==='string'?API:'https://fapi.binance.com';
  const psym=/^1000/.test(k)?k+'USDT':k+'USDT';
  Promise.all([
    cgGet(`${baseApi}/fapi/v1/klines?symbol=${encodeURIComponent(psym)}&interval=1h&limit=150`,12000),
    cgGet(`${baseApi}/futures/data/openInterestHist?symbol=${encodeURIComponent(psym)}&period=1h&limit=150`,12000)
  ]).then(([kRaw,oiRaw])=>{
    const bars=(Array.isArray(kRaw)?kRaw:[]).map(x=>({t:+x[0],endT:+x[6],o:+x[1],h:+x[2],l:+x[3],c:+x[4]}));
    const ois=(Array.isArray(oiRaw)?oiRaw:[]).map(r=>({t:+r.timestamp,oiv:+r.sumOpenInterestValue,oi:+r.sumOpenInterest}));
    CG.heatCache[k]=LiveLiq.computeHeatmap(bars,ois,{asOf:Date.now(),lookback:144,bins:28});
  }).catch(e=>{
    CG.heatCache[k]={ok:false,err:(e&&e.message)||String(e)};
  }).finally(()=>{
    delete CG.heatLoading[k];cgRender();
  });
}

/* L4 合约博弈 2x2 */
function cgBentoHtml(r){
  const liq=cgLiq(r),lp=cgLongPct(r);
  const totalLiq=(CG.rows||[]).reduce((a,x)=>a+cgLiq(x),0);
  const share=totalLiq>0&&liq>0?liq/totalLiq*100:null;
  const card=(id,title,body,go)=>'<article class="cg-bento" id="'+id+'"><h4>'+title+(go?'<a href="javascript:void(0)" data-go="'+go+'">详情 ›</a>':'')+'</h4>'+body+'</article>';
  const kv=(k,v,c)=>'<div class="cg-kvrow"><span>'+k+'</span><b'+(c?' class="'+c+'"':'')+'>'+v+'</b></div>';
  const c1=card('cgSecOi','持仓结构',
    kv('OI 名义',cgAmt(r.oi))+kv('OI 24h 变化',cgPct(r.oc),cgCls(r.oc))+
    kv('OI / 市值',cgOiMcapText(r))+kv('MA200 偏离',cgPct(r.m2),cgCls(r.m2)));
  const c2=card('cgSecFund','资金费率',
    kv('每小时费率',r.fr!=null?cgPct(r.fr,4):'—',cgCls(r.fr))+
    kv('年化费率',r.fa!=null?cgPct(r.fa,2):'—',cgCls(r.fa))+
    kv('合约成交额',cgAmt(r.vt))+
    kv('距 ATH',cgPct(r.athd),cgCls(r.athd)));
  const c3=card('cgSecLs','多空与主动成交',
    (r.tb!=null?'<div class="cg-mini-t"><span class="up">主动买 '+r.tb.toFixed(1)+'%</span><span class="down">卖 '+(100-r.tb).toFixed(1)+'%</span></div>'+
      '<div class="cg-bar-t" style="margin:5px 0 8px"><i class="up" style="width:'+r.tb.toFixed(1)+'%"></i></div>':'')+
    kv('现货净流入',cgSigned(r.sn),cgCls(r.sn))+
    kv('合约净流入',cgSigned(r.fn),cgCls(r.fn))+
    kv('ETF 净流入',(r.ef!=null&&r.ef!==0)?cgSigned(r.ef):'—',cgCls(r.ef)));
  const c4=card('cgSecLiq','全网爆仓统计',
    (lp!=null?'<div class="cg-mini-t"><span class="up">多单 '+lp.toFixed(0)+'%</span><span class="down">空单 '+(100-lp).toFixed(0)+'%</span></div>'+
      '<div class="cg-bar-t" style="margin:5px 0 8px"><i class="up" style="width:'+lp.toFixed(1)+'%"></i></div>':'')+
    kv('24h 合计',cgAmt(liq))+
    kv('多单 / 空单','<span class="up">'+cgAmt(r.ll||0)+'</span> / <span class="down">'+cgAmt(r.ls||0)+'</span>')+
    kv('占全市场',share!=null?share.toFixed(1)+'%':'—'));
  return '<section class="cg-bentos">'+c1+c2+c3+c4+'</section>';
}

/* L5 资金流 */
function cgFlowHtml(r){
  const items=[
    ['现货净流入',r.sn,'链上+交易所现货'],
    ['合约净流入',r.fn,'合约市场'],
    ['ETF 净流入',(r.ef==null?null:r.ef),r.ed?('美国现货 ETF · '+r.ed):'美国现货 ETF'],
  ];
  const max=Math.max.apply(null,items.map(i=>Math.abs(i[1]||0)).concat([1]));
  let h='<section class="card cg-flow" id="cgSecFlow"><h4>机构与资金流<a href="javascript:void(0)" data-go="cgSecTable">全市场 ›</a></h4>';
  items.forEach(([n,v,sub])=>{
    const w=v!=null&&max>0?Math.max(2,Math.round(Math.abs(v)/max*100)):0;
    h+='<div class="cg-flowrow"><div class="cg-flowtop"><span>'+n+'<em>'+sub+'</em></span>'+
      '<b class="'+cgCls(v)+'">'+cgSigned(v)+'</b></div>'+
      '<div class="cg-bar-t"><i class="'+(v>=0?'up':'down')+'" style="width:'+w+'%"></i></div></div>';
  });
  h+='<p class="muted hint" style="margin:6px 2px 0">净流入为 Coinglass 口径的当日/24h 净值；ETF 为 T+1 数据，非实时。当前计价：'+(CG.unit==='btc'?'币本位 BTC':'U 本位 USD')+'。</p></section>';
  return h;
}

/* L6 全币种表（首列冻结 + 排序 + 展开） */
function cgTableHtml(rows){
  const sorts=[['liq','爆仓额'],['lp','多单占比'],['oi','OI'],['oc','OI 24h'],['fr','费率'],['etf','ETF'],['omp','OI/市值'],['chg','涨跌幅']];
  let h='<div id="cgSecTable"><div class="cg-tblhead"><h4>全市场深度表<span class="muted">'+rows.length+' 个永续币种</span></h4>'+
    '<button class="btn mini" id="cgReload">刷新</button></div>';
  h+='<div class="seg cg-sorts" id="cgSort">'+sorts.map(s=>
    '<button data-k="'+s[0]+'"'+(CG.sort===s[0]?' class="on"':'')+'>'+s[1]+(CG.sort===s[0]?(CG.dir<0?' ↓':' ↑'):'')+'</button>').join('')+'</div>';
  h+='<input id="cgQ" class="cg-search" placeholder="搜索币种（快捷键 /）" value="'+cgEsc(CG.q)+'">';
  const key=r=>{
    if(CG.sort==='liq')return cgLiq(r);
    if(CG.sort==='lp'){const p=cgLongPct(r);return p==null?-1:p}
    if(CG.sort==='oi')return r.oi||0;
    if(CG.sort==='oc')return r.oc==null?-99:r.oc;
    if(CG.sort==='fr')return r.fa==null?-99:r.fa;
    if(CG.sort==='etf')return r.ef==null?-1e18:r.ef;
    if(CG.sort==='omp'){const p=cgOiMcapPct(r);return p==null?-1:p}
    if(CG.sort==='chg')return r.c==null?-99:r.c;
    return 0};
  const q=CG.q.trim().toUpperCase();
  let list=rows.filter(r=>!q||cgKey(r).includes(q)||(r.n||'').toUpperCase().includes(q));
  list=list.slice().sort((a,b)=>((key(a)-key(b))||cgKey(a).localeCompare(cgKey(b)))*CG.dir);
  const shown=list.slice(0,60);
  h+='<div class="tblwrap cg-tblwrap"><table class="tbl cg-tbl"><thead><tr>'+
    '<th class="ta-l">币</th><th>现价</th><th>24h</th><th>24h 爆仓</th><th>多单占</th><th>费率</th>'+
    '</tr></thead><tbody>';
  shown.forEach(r=>{
    const s=cgKey(r),lp=cgLongPct(r),liq=cgLiq(r);
    h+='<tr class="cg-row'+(s===CG.sym?' sel':'')+'" data-s="'+cgEsc(s)+'">'+
      '<td class="ta-l cg-sticky"><b>'+cgEsc(r.bs||r.s)+'</b><span class="muted">'+cgEsc((r.n||'').slice(0,10))+'</span></td>'+
      '<td data-copy="'+(r.px!=null?r.px:'')+'">'+(r.px!=null?cgPx(r.px):'—')+'</td>'+
      '<td class="'+cgCls(r.c)+'">'+cgPct(r.c)+'</td>'+
      '<td>'+(liq>0?cgAmt(liq):'<span class="muted">—</span>')+
        (liq>0?'<div class="cg-minibar"><i class="l" style="width:'+lp.toFixed(0)+'%"></i></div>':'')+'</td>'+
      '<td>'+(lp!=null?lp.toFixed(0)+'%':'—')+'</td>'+
      '<td class="'+cgCls(r.fa)+'">'+(r.fa!=null?cgPct(r.fa,1):'—')+'</td></tr>';
    if(CG.open[s])h+='<tr class="cg-det"><td colspan="6">'+cgRowDetail(r)+
      '<div class="row" style="gap:6px;margin-top:4px"><button class="btn mini" data-pick="'+cgEsc(s)+'">切换到 '+cgEsc(s)+' 终端 ↑</button>'+
      '<button class="btn mini pri" data-cg-cockpit="'+cgEsc(s)+'">🎯 单币作战室（SMC · 多空 · 算仓）</button></div></td></tr>';
  });
  h+='</tbody></table></div>';
  if(list.length>shown.length)h+='<p class="muted hint">显示前 '+shown.length+' / '+list.length+'，用搜索缩小范围。</p>';
  return h+'</div>';
}

function cgNotesHtml(stamp,count){
  const hh=stamp?String(stamp.getHours()).padStart(2,'0')+':'+String(stamp.getMinutes()).padStart(2,'0'):'—';
  return '<p class="muted hint cg-notes">数据来源 Coinglass 币种页服务端快照（'+hh+' 更新，覆盖 '+count+' 个永续币种）+ Binance Vision 现货 K 线。'+
    '爆仓为过去 24h 全交易所合计；多单占=多单爆仓/(多单+空单)。本页只呈现原始数值与口径，不做方向预测。</p>';
}

/* ---------------- 关键价位图标映射 / 单币详情折叠卡 ---------------- */
const CG_LV_KIND={
  spot_sell_wall:{c:'down',tag:'现货'},
  futures_sell_wall:{c:'down',tag:'合约'},
  spot_buy_wall:{c:'up',tag:'现货'},
  futures_buy_wall:{c:'up',tag:'合约'},
  liquidation_short:{c:'down',tag:'清算'},
  liquidation_long:{c:'up',tag:'清算'},
  gex_call_wall:{c:'lv-opt',tag:'Call墙'},
  gex_put_wall:{c:'lv-opt',tag:'Put墙'},
  gex_hvl:{c:'lv-opt',tag:'零Gamma'},
  gex_max_pos:{c:'lv-opt',tag:'+Γ磁吸'},
  gex_max_neg:{c:'lv-opt',tag:'-Γ加速'},
  option_max_pain:{c:'lv-opt',tag:'最大痛点'},
  current_price:{c:'lv-cur',tag:''},
};

function cgLvMoney(v){
  if(v==null||!isFinite(v))return '';
  if(v>=1e9)return '$'+(v/1e9).toFixed(2)+'B';
  if(v>=1e6)return '$'+(v/1e6).toFixed(1)+'M';
  if(v>=1e3)return '$'+(v/1e3).toFixed(0)+'K';
  return '$'+v.toFixed(0);
}

/* ---------------- 主图：Binance Vision 现货 K 线 + 价位线 ---------------- */
function cgChartTick(){
  const r=cgCur();if(!r)return;
  const key=(r.bs||r.s)+'|'+CG.tf;
  if(CG.kline.key===key)return cgChartDraw();
  cgChartLoad();
}

function cgChartLoad(){
  const r=cgCur();if(!r)return;
  const sym=String(r.bs||r.s||'').toUpperCase();
  const tf=CG.tf||'1h';
  const key=sym+'|'+tf;
  if(CG.kline.key===key)return cgChartDraw();
  CG.kline={key:key,rows:null,err:'',loading:true};
  cgChartDraw();
  const iv={'15m':'15m','1h':'1h','4h':'4h','1D':'1d','1W':'1w'}[tf]||'1h';
  const cands=[sym+'USDT'];
  if(!/^1000/.test(sym))cands.push('1000'+sym+'USDT');
  const tryNext=i=>{
    if(i>=cands.length){
      if(CG.kline.key!==key)return;
      CG.kline={key:key,rows:null,err:'无对应现货交易对，K 线不可用',loading:false};
      return cgChartDraw();
    }
    cgGet('https://data-api.binance.vision/api/v3/klines?symbol='+cands[i]+'&interval='+iv+'&limit=168',12000).then(a=>{
      if(CG.kline.key!==key)return;
      if(!Array.isArray(a)||!a.length)throw new Error('empty');
      CG.kline={key:key,rows:a.map(k=>({t:+k[0],o:+k[1],h:+k[2],l:+k[3],c:+k[4]})),err:'',loading:false};
      cgChartDraw();
    }).catch(()=>tryNext(i+1));
  };
  tryNext(0);
}

function cgChartDraw(){
  const cv=document.getElementById('cgKline');
  if(!cv)return;
  const msg=document.getElementById('cgKlineMsg');
  const note=document.getElementById('cgKlineNote');
  const wrap=cv.parentElement;
  /* V1：交互式现货 K 线（缩放/拖动/十字光标）；库未就绪或无数据时走下方 canvas 兜底 */
  if(typeof TacChart!=='undefined'){
    const st0=CG.kline||{},rows0=st0.rows||[],last0=rows0.length?rows0[rows0.length-1].c:0;
    const lvObj=cgLevelsOf(CG.sym);
    const isOptLv=tp=>tp==='option_max_pain'||tp==='gex_call_wall'||tp==='gex_put_wall'||tp==='gex_hvl'||tp==='gex_max_pos'||tp==='gex_max_neg';
    const levels=CG.layers.lv?((lvObj&&lvObj.rows)||[]).filter(x=>x[3]!=null&&x[0]!=='current_price')
      .map(x=>({price:+x[3],title:cgPx(+x[3]),color:isOptLv(x[0])?'#a78bfa':(+x[3]>=last0?'#f6465d':'#2ebd85')})):[];
    if(TacChart.renderCg({rows:rows0,ma:!!CG.layers.ma,levels,key:st0.key||'',fmtPx:cgPx},cgChartDraw)){
      if(msg)msg.style.display='none';
      const shown=levels.filter(l=>last0&&Math.abs(l.price-last0)/last0<=0.12).length;
      if(note)note.textContent='Binance Vision 现货 K 线 · '+rows0.length+' 根 '+CG.tf+(shown?(' · 叠加 '+shown+' 条价位线'):'')+' · 可缩放拖动';
      return;
    }
  }
  const w=wrap.clientWidth||330,h=wrap.clientHeight||300;
  const dpr=window.devicePixelRatio||1;
  cv.width=Math.round(w*dpr);cv.height=Math.round(h*dpr);
  cv.style.width=w+'px';cv.style.height=h+'px';
  const g=cv.getContext('2d');
  g.setTransform(dpr,0,0,dpr,0,0);g.clearRect(0,0,w,h);
  const st=CG.kline||{};
  if(!st.rows||!st.rows.length){
    if(msg){msg.style.display='flex';msg.textContent=st.err||'加载 K 线…'}
    if(note)note.textContent='Binance Vision 现货 K 线';
    return;
  }
  if(msg)msg.style.display='none';
  const rows=st.rows;
  const last=rows[rows.length-1].c;
  const padR=56,padL=3,padT=8,padB=16;
  const plotW=Math.max(30,w-padL-padR),plotH=Math.max(30,h-padT-padB);
  let lo=Infinity,hi=-Infinity;
  rows.forEach(k=>{if(k.l<lo)lo=k.l;if(k.h>hi)hi=k.h});
  const lvRows=(cgLevelsOf(CG.sym)||{}).rows||[];
  const lvShow=[];
  if(CG.layers.lv){
    lvRows.forEach(x=>{
      const p=x[3];
      if(p==null||x[0]==='current_price')return;
      if(Math.abs(p-last)/last>0.12)return;
      lvShow.push(x);if(p<lo)lo=p;if(p>hi)hi=p;
    });
  }
  const pad=(hi-lo)*0.06||1;lo-=pad;hi+=pad;
  const y=p=>padT+(hi-p)/(hi-lo)*plotH;
  const cw=plotW/rows.length;
  /* 横向网格 + 右侧价格刻度 */
  g.font='10px -apple-system,system-ui,sans-serif';g.textBaseline='middle';
  const usedY=[];
  const canLabel=yy=>usedY.every(u=>Math.abs(u-yy)>11.5);
  for(let i=0;i<=3;i++){
    const p=lo+(hi-lo)*i/3,yy=y(p);
    g.strokeStyle='rgba(35,44,63,.75)';g.lineWidth=1;
    g.beginPath();g.moveTo(padL,yy);g.lineTo(padL+plotW,yy);g.stroke();
    g.fillStyle='#5c6579';g.textAlign='left';g.fillText(cgPx(p),padL+plotW+6,yy);
    usedY.push(yy);
  }
  /* K 线 */
  const bw=Math.max(1,Math.min(9,cw*0.66));
  rows.forEach((k,i)=>{
    const x=padL+cw*(i+0.5);
    const up=k.c>=k.o;
    g.strokeStyle=up?'#2ebd85':'#f6465d';g.fillStyle=up?'#2ebd85':'#f6465d';
    g.beginPath();g.moveTo(x,y(k.h));g.lineTo(x,y(k.l));g.lineWidth=1;g.stroke();
    const yo=y(k.o),yc=y(k.c),top=Math.min(yo,yc),bh=Math.max(1,Math.abs(yc-yo));
    g.fillRect(x-bw/2,top,bw,bh);
  });
  /* MA20（统一使用 SmcCore.sma，预热期为 null） */
  if(CG.layers.ma&&rows.length>21){
    const ma20=(typeof SmcCore!=='undefined'&&SmcCore.sma)?SmcCore.sma(rows.map(k=>k.c),20):rows.map((k,i)=>{if(i<19)return null;let s=0;for(let j=i-19;j<=i;j++)s+=rows[j].c;return s/20});
    g.strokeStyle='#f0b90b';g.lineWidth=1.2;g.beginPath();
    let started=false;
    for(let i=19;i<rows.length;i++){
      const ma=ma20[i];if(ma==null)continue;
      const x=padL+cw*(i+0.5),yy=y(ma);
      if(!started){g.moveTo(x,yy);started=true}else g.lineTo(x,yy);
    }
    g.stroke();
  }
  /* 关键价位线 */
  lvShow.forEach(x=>{
    const p=x[3],yy=y(p),isUp=p>=last;
    const col=(x[0]==='option_max_pain'||x[0]==='gex_call_wall'||x[0]==='gex_put_wall'||x[0]==='gex_hvl'||x[0]==='gex_max_pos'||x[0]==='gex_max_neg')?'#a78bfa':(isUp?'#f6465d':'#2ebd85');
    g.save();g.setLineDash([4,3]);g.strokeStyle=col;g.globalAlpha=.85;g.lineWidth=1;
    g.beginPath();g.moveTo(padL,yy);g.lineTo(padL+plotW,yy);g.stroke();g.restore();
    if(canLabel(yy)){g.fillStyle=col;g.textAlign='left';g.fillText(cgPx(p),padL+plotW+6,yy);usedY.push(yy)}
  });
  /* 现价线 */
  const yl=y(last);
  g.save();g.setLineDash([2,3]);g.strokeStyle='rgba(233,237,245,.55)';
  g.beginPath();g.moveTo(padL,yl);g.lineTo(padL+plotW,yl);g.stroke();g.restore();
  /* 时间刻度 */
  const fmt=t=>{const d=new Date(t);return (d.getMonth()+1)+'/'+d.getDate()+' '+String(d.getHours()).padStart(2,'0')+':00'};
  g.fillStyle='#5c6579';g.textAlign='left';
  g.fillText(fmt(rows[0].t),padL,h-7);
  g.textAlign='right';g.fillText(fmt(rows[rows.length-1].t),padL+plotW,h-7);
  if(note)note.textContent='Binance Vision 现货 K 线 · '+rows.length+' 根 '+CG.tf+(lvShow.length?(' · 叠加 '+lvShow.length+' 条价位线'):'');
}

/* ---------------- 绑定 ---------------- */
function cgGo(id){
  const el=document.getElementById(id);
  if(!el)return;
  try{el.scrollIntoView({behavior:'smooth',block:'start'})}catch(e){el.scrollIntoView()}
}

/* ---- 价格预警（本地）：popover 设置 / 常驻标记 / 到价检查 ---- */
function cgAlerts(){let a=[];try{a=JSON.parse(localStorage.getItem('cgAlerts2')||'[]')||[]}catch(e){a=[]}return Array.isArray(a)?a:[]}
function cgAlertsSave(a){try{localStorage.setItem('cgAlerts2',JSON.stringify(a.slice(-120)))}catch(e){}}
function cgHasAlert(sym,price){
  return cgAlerts().some(x=>x.s===sym&&Math.abs((x.price||0)-(price||0))<Math.max(1e-9,Math.abs(price||0)*1e-6));
}
function cgSaveAlert(sym,price,dir,notify){
  const a=cgAlerts();
  const hit=a.find(x=>x.s===sym&&Math.abs((x.price||0)-(price||0))<Math.max(1e-9,Math.abs(price||0)*1e-6));
  if(hit){hit.dir=dir;hit.notify=!!notify;hit.on=true}
  else a.push({s:sym,price:+price,dir:dir||'up',notify:!!notify,on:true,ts:Date.now()});
  cgAlertsSave(a);
  return a.length;
}
function cgLivePxOf(sym){
  if(typeof S!=='undefined'&&S&&S.tick){
    const tk=S.tick[sym+'USDT']||S.tick['1000'+sym+'USDT'];
    if(tk&&typeof tk.px==='number'&&Number.isFinite(tk.px)&&tk.px>0)return tk.px;
  }
  const row=(CG.rows||[]).find(r=>cgKey(r)===sym);
  return (row&&typeof row.px==='number'&&Number.isFinite(row.px)&&row.px>0)?row.px:null;
}
function cgCheckAlerts(){
  const a=cgAlerts();if(!a.length)return;
  let changed=false;
  a.forEach(x=>{
    if(!x.on||x.fired||!x.s)return;
    const px=cgLivePxOf(String(x.s).toUpperCase());
    if(px==null)return;
    const hit=x.dir==='down'?px<=x.price:px>=x.price;
    if(!hit)return;
    x.fired=Date.now();changed=true;
    const msg='预警触发：'+x.s+' '+(x.dir==='down'?'下穿 ≤ ':'上穿 ≥ ')+cgPx(x.price)+'（现价 '+cgPx(px)+'）';
    if(typeof toast==='function')toast(msg);
    if(x.notify&&typeof Notification!=='undefined'&&Notification.permission==='granted'){
      try{new Notification('OI 雷达·价格预警',{body:msg})}catch(e){}
    }
  });
  if(changed)cgAlertsSave(a);
}
function cgPopClose(){const p=document.getElementById('cgAlertPop');if(p)p.hidden=true}
function cgPopOpen(anchor,price){
  let p=document.getElementById('cgAlertPop');
  if(!p){
    p=document.createElement('div');
    p.id='cgAlertPop';p.className='cg-pop';p.hidden=true;
    p.innerHTML='<div class="cg-pop-h">价格预警 <span id="cgPopSym"></span></div>'+
      '<div class="cg-pop-row"><span>触发价</span><input id="cgPopPrice" type="number" step="any" inputmode="decimal"></div>'+
      '<div class="cg-pop-row"><div class="seg cg-pop-dir" id="cgPopDir"><button data-d="up">上穿 ≥</button><button data-d="down">下穿 ≤</button></div></div>'+
      '<div class="cg-pop-row cg-pop-steps" id="cgPopSteps"><button data-s="-0.5">-0.5%</button><button data-s="-0.1">-0.1%</button><button data-s="0.1">+0.1%</button><button data-s="0.5">+0.5%</button></div>'+
      '<label class="cg-pop-note"><input type="checkbox" id="cgPopNotify"> 触发时发系统通知</label>'+
      '<div class="cg-pop-f"><button class="btn mini" id="cgPopCancel">取消</button><button class="btn mini pri" id="cgPopSave">保存</button></div>';
    document.body.appendChild(p);
    const inp=p.querySelector('#cgPopPrice');
    p.querySelector('#cgPopCancel').onclick=cgPopClose;
    p.querySelector('#cgPopSteps').onclick=e=>{
      const b=e.target.closest('button');if(!b)return;
      const v=parseFloat(inp.value||'0');if(!isFinite(v))return;
      inp.value=+(v*(1+parseFloat(b.dataset.s)/100)).toFixed(8);
    };
    p.querySelector('#cgPopDir').onclick=e=>{
      const b=e.target.closest('button');if(!b)return;
      [...p.querySelectorAll('#cgPopDir button')].forEach(x=>x.classList.toggle('on',x===b));
    };
    p.querySelector('#cgPopSave').onclick=()=>{
      const px=parseFloat(inp.value);
      if(!isFinite(px)||px<=0){toast('价格无效');return}
      const dir=p.querySelector('#cgPopDir button.on')?.dataset.d||'up';
      const notify=p.querySelector('#cgPopNotify').checked;
      if(notify&&typeof Notification!=='undefined'&&Notification.permission==='default'){
        Notification.requestPermission().catch(()=>{});
      }
      const n=cgSaveAlert(p.dataset.sym,px,dir,notify);
      cgPopClose();cgRender();
      toast('已保存预警：'+p.dataset.sym+' '+(dir==='down'?'≤':'≥')+' '+cgPx(px)+'（共 '+n+' 条）');
    };
    document.addEventListener('click',e=>{if(!p.hidden&&!p.contains(e.target)&&!e.target.closest('.cg-bell'))cgPopClose()},true);
  }
  const px=cgPxOf();
  p.dataset.sym=CG.sym||'';
  p.querySelector('#cgPopSym').textContent=CG.sym||'';
  p.querySelector('#cgPopPrice').value=price!=null?+price:'';
  const cur=px!=null?px:price;
  const dir=(price!=null&&cur!=null&&price<cur)?'down':'up';
  [...p.querySelectorAll('#cgPopDir button')].forEach(b=>b.classList.toggle('on',b.dataset.d===dir));
  p.querySelector('#cgPopNotify').checked=cgAlerts().some(x=>x.s===CG.sym&&Math.abs(x.price-price)<1e-6&&x.notify);
  p.hidden=false;
  const rect=anchor.getBoundingClientRect();
  const w=280,h=p.offsetHeight||190;
  let left=Math.min(Math.max(8,rect.right-w+8),window.innerWidth-w-8);
  let top=rect.bottom+6;
  if(top+h>window.innerHeight-8)top=rect.top-h-6;
  top=Math.min(Math.max(8,top),Math.max(8,window.innerHeight-h-8));
  p.style.left=left+'px';p.style.top=top+'px';
}
/* ---- 裸数值复制 ---- */
function cgCopyRaw(v,x,y){
  const raw=String(v==null?'':v);
  if(!raw||raw==='—')return;
  const tip=document.getElementById('cgTip')||(()=>{
    const t=document.createElement('div');t.id='cgTip';t.className='cg-tip';document.body.appendChild(t);return t;
  })();
  tip.textContent='已复制 '+raw;
  tip.style.left=Math.min(Math.max(8,(x||60)-30),window.innerWidth-120)+'px';
  tip.style.top=Math.max(8,((y||60)-34))+'px';
  tip.classList.add('on');
  clearTimeout(cgCopyRaw._t);
  cgCopyRaw._t=setTimeout(()=>tip.classList.remove('on'),1100);
  const done=()=>{};
  if(navigator.clipboard&&navigator.clipboard.writeText){
    navigator.clipboard.writeText(raw).then(done).catch(()=>cgCopyFallback(raw));
  }else cgCopyFallback(raw);
}
function cgCopyFallback(raw){
  try{
    const ta=document.createElement('textarea');
    ta.value=raw;ta.style.position='fixed';ta.style.left='-999px';
    document.body.appendChild(ta);ta.select();document.execCommand('copy');ta.remove();
  }catch(e){}
}

function cgBind(){
  const q=$('#cgQ');
  if(q)q.oninput=()=>{
    CG.q=q.value;
    clearTimeout(CG._qT);
    CG._qT=setTimeout(()=>{
      cgRender();
      const q2=$('#cgQ');if(q2){q2.focus();q2.setSelectionRange(q2.value.length,q2.value.length)}
    },120);
  };
  $$('#cgSort button').forEach(b=>b.onclick=()=>{
    const k=b.dataset.k;
    if(CG.sort===k)CG.dir*=-1;else{CG.sort=k;CG.dir=-1}
    cgRender()});
  $$('#cgChips button').forEach(b=>b.onclick=e=>{
    e.stopPropagation();CG.sym=b.dataset.s;CG.open={};CG.lvOpen=false;cgRender()});
  $$('#cgUnit button').forEach(b=>b.onclick=e=>{e.stopPropagation();cgSetUnit(b.dataset.unit)});
  $$('#cgSecWs [data-tf]').forEach(b=>b.onclick=()=>{
    CG.tf=b.dataset.tf;
    $$('#cgSecWs [data-tf]').forEach(x=>x.classList.toggle('on',x===b));
    cgChartLoad();
  });
  $$('#cgSecWs [data-lay]').forEach(b=>b.onclick=()=>{
    const k=b.dataset.lay;CG.layers[k]=!CG.layers[k];
    b.classList.toggle('on',CG.layers[k]);cgChartDraw()});
  $$('#cgSecWs [data-lvt]').forEach(b=>b.onclick=()=>{CG.lvTab=b.dataset.lvt;cgRender()});
  const more=$('#cgLvMore');if(more)more.onclick=()=>{CG.lvOpen=!CG.lvOpen;cgRender()};
  const lvRf=$('#cgLvRefresh');if(lvRf)lvRf.onclick=()=>{const cur=cgCur();if(cur)cgEnsureLiveLevels(cgKey(cur),true)};
  $$('#cgHost [data-go]').forEach(b=>b.onclick=e=>{e.preventDefault();cgGo(b.dataset.go)});
  $$('#cgHost .cg-bell').forEach(b=>b.onclick=e=>{
    e.stopPropagation();
    const price=+b.dataset.bell;
    cgPopOpen(b,price);
  });
  $$('#cgHost .cg-row').forEach(tr=>tr.onclick=()=>{
    const s=tr.dataset.s;CG.open[s]=!CG.open[s];cgRender()});
  $$('#cgHost [data-pick]').forEach(b=>b.onclick=e=>{
    e.stopPropagation();CG.sym=b.dataset.pick;CG.open={};CG.lvOpen=false;cgRender();cgGo('cgTop')});
  $$('#cgHost [data-cg-cockpit]').forEach(b=>b.onclick=e=>{
    e.stopPropagation();
    const base=b.dataset.cgCockpit;
    const cand=(typeof S!=='undefined'&&S.symSet&&!S.symSet.has(base+'USDT')&&S.symSet.has('1000'+base+'USDT'))?'1000'+base+'USDT':base+'USDT';
    if(typeof setJumpContext==='function'&&Array.isArray(CG.rows))setJumpContext(CG.rows.slice(0,60).map(x=>cgKey(x)+'USDT'),'清算深度表');
    if(typeof jumpSym==='function')jumpSym(cand);
  });
  const rb=$('#cgReload');if(rb)rb.onclick=()=>{CG.rows=null;cgLoad(true)};
  const rt=$('#cgRetry');if(rt)rt.onclick=()=>cgLoad(true);
}

function cgInit(){
  try{const u=localStorage.getItem('cgUnit');if(u==='btc'||u==='usd')CG.unit=u}catch(e){}
  /* 修复：cgInit 每次切到清算页都会调用，原先每次都新增一个 resize 监听（泄漏且无节流） */
  if(!CG._rzBound){
    CG._rzBound=true;let rzRaf=0;
    window.addEventListener('resize',()=>{cancelAnimationFrame(rzRaf);rzRaf=requestAnimationFrame(()=>{if(typeof Layout==='undefined'||Layout.current==='cg')cgChartDraw()})});
  }
  if(typeof LiveLiq!=='undefined'){
    LiveLiq.ensureStarted();
    if(!CG._liqSub)CG._liqSub=LiveLiq.subscribe(()=>{if(typeof Layout==='undefined'||Layout.current==='cg')cgLiveLiqPaint()});
  }
  const host=$('#cgHost');
  if(host&&!host._cgBound){
    host._cgBound=true;
    host.addEventListener('click',e=>{
      const gExp=e.target.closest('[data-cg-gexp]');
      if(gExp){CG.gexExp=gExp.dataset.cgGexp||'ALL';cgRender();return}
      const gLive=e.target.closest('[data-cg-gex-live]');
      if(gLive&&typeof GexState!=='undefined'&&typeof GexState.refreshCryptoLive==='function'){GexState.refreshCryptoLive(false);return}
      const study=e.target.closest('[data-map-study]');
      if(study){openStudies();document.querySelector('#mbStudies [data-study="'+study.dataset.mapStudy+'"]')?.click();return}
      const hGo=e.target.closest('[data-cg-heat-go]');
      if(hGo){cgLoadHeatmap(hGo.dataset.cgHeatGo);return}
      const llToggle=e.target.closest('[data-ll-toggle]');
      if(llToggle&&typeof LiveLiq!=='undefined'){LiveLiq.toggle();cgLiveLiqPaint();return}
      const llWin=e.target.closest('[data-ll-win]');
      if(llWin){CG.liveWin=+llWin.dataset.llWin;cgLiveLiqPaint();return}
      const llMin=e.target.closest('[data-ll-min]');
      if(llMin){CG.liveMinUsd=+llMin.dataset.llMin;cgLiveLiqPaint();return}
      const llScope=e.target.closest('[data-ll-scope]');
      if(llScope){CG.liveOnlyCur=!CG.liveOnlyCur;cgLiveLiqPaint();return}
      const llSym=e.target.closest('[data-ll-sym]');
      if(llSym){
        const s=llSym.dataset.llSym;
        if((CG.rows||[]).some(r=>cgKey(r)===s)){CG.sym=s;CG.open={};CG.lvOpen=false;cgRender()}
        else if(typeof jumpSym==='function')jumpSym(s+'USDT');
        return;
      }
      const t=e.target.closest('[data-copy]');
      if(!t)return;
      e.stopPropagation();
      cgCopyRaw(t.dataset.copy,e.clientX,e.clientY);
    });
  }
  if(!document._cgKeys){
    document._cgKeys=true;
    document.addEventListener('keydown',e=>{
      const view=document.getElementById('v-cg');
      if(!view||!view.classList.contains('on'))return;
      const ae=document.activeElement;
      const typing=ae&&(/^(INPUT|TEXTAREA|SELECT)$/.test(ae.tagName)||ae.isContentEditable);
      if(e.key==='Escape'){
        cgPopClose();
        if(typing){ae.value='';ae.blur();CG.q='';cgRender()}
        return;
      }
      if(typing||e.ctrlKey||e.metaKey||e.altKey)return;
      if(e.key==='u'||e.key==='U'){cgSetUnit(CG.unit==='usd'?'btc':'usd');return}
      if(e.key==='/'){e.preventDefault();const s=$('#cgQ');if(s){s.focus();s.select()}return}
      if(/^[1-5]$/.test(e.key)){
        const tfs=['15m','1h','4h','1D','1W'];
        CG.tf=tfs[+e.key-1];cgRender();cgChartLoad();
      }
    });
  }
  const main=$('#main');
  if(main&&!main._cgScroll){
    main._cgScroll=true;
    main.addEventListener('scroll',()=>{const p=document.getElementById('cgAlertPop');if(p&&!p.hidden)cgPopClose()},{passive:true});
  }
  if(!CG._watch){
    /* 每 5s 定时推进强平窗口滑出裁剪与有效覆盖时长，即使零新成交推送也不停滞在旧数字 */
    CG._liqTick=setInterval(()=>{
      if(typeof document!=='undefined'&&!document.hidden&&document.getElementById('cgLiveLiqBody'))cgLiveLiqPaint();
    },5000);
    CG._watch=setInterval(()=>{
      const el=document.getElementById('cgFresh');
      if(el){const tmp=document.createElement('div');tmp.innerHTML=cgFreshHtml();el.replaceWith(tmp.firstChild)}
      cgCheckAlerts();
    },30000);
    document.addEventListener('visibilitychange',()=>{
      if(document.visibilityState!=='visible')return;
      const m=cgAgeMin();
      if(m==null||m<12)return;
      cgSilentResync();
    });
  }
  cgLoad(false);
}
/* 静默重取：只在新快照更旧/缺失或浏览器回前台时对齐，不闪加载态 */
function cgSilentResync(){
  if(CG._syncing)return;
  CG._syncing=true;
  cgGet(cgSnapUrl()+'&r='+Date.now(),20000).then(r=>{
    CG._syncing=false;
    if(!r||!Array.isArray(r.coins)||!r.coins.length)return;
    const fresh=r.generatedAt||0;
    if(CG.snapT&&fresh<=CG.snapT)return;
    CG.rows=r.coins.slice();CG.snapT=fresh;CG.levels=r.levels||CG.levels;
    cgRender();
    toast('已同步快照（'+(r.coins.length)+' 币）');
  }).catch(()=>{CG._syncing=false});
}

/* ---------- 单币详情页折叠卡（v-detail） ---------- */
function cgBase(sym){return String(sym||'').toUpperCase().replace(/USDT$/,'').replace(/^(1000000|10000|1000)/,'')}

function cgMount(){
  const card=document.querySelector('#v-detail .card');
  if(!card||document.getElementById('dtCgFold'))return;
  const el=document.createElement('details');
  el.id='dtCgFold';el.className='fold';
  el.innerHTML='<summary>Coinglass 快照 <span>24h 爆仓 · ETF · 情绪</span></summary>'+
    '<div class="fold-body" id="dtCgBody"><p class="muted hint">加载中…</p></div>';
  const anchor=document.getElementById('dtEvidence');
  if(anchor&&anchor.parentElement===card)card.insertBefore(el,anchor);else card.appendChild(el);
}

/* 单币详情：只保留现价上下最近的几条 */
function cgLevelsMini(sym){
  const d=cgLevelsOf(sym);
  if(!d||!d.rows||!d.rows.length)return '';
  const rows=d.rows.filter(r=>r[0]!=='current_price'&&r[3]!=null).slice();
  rows.sort((a,b)=>Math.abs(a[4]||0)-Math.abs(b[4]||0));
  const pick=rows.slice(0,4);
  let h='<div style="margin-top:8px"><div class="muted" style="font-size:10.5px;margin-bottom:2px">关键价位（最近的 '+pick.length+' 条）</div><div class="cg-lv-list">';
  for(const r of pick){
    const k=CG_LV_KIND[r[0]]||{c:'',tag:r[1]==='spot'?'现货':(r[1]==='futures'?'合约':'')};
    h+='<div class="cg-lv"><span class="cg-lv-d '+k.c+'">'+(r[4]!=null?(r[4]>=0?'+':'')+r[4].toFixed(2)+'%':'')+'</span>'+
      '<i class="cg-lv-dot '+k.c+'"></i>'+
      '<div class="cg-lv-m"><b class="'+k.c+'">'+cgEsc(r[6]||'')+'</b>'+(k.tag?'<em>'+cgEsc(k.tag)+'</em>':'')+
      '<span>'+cgEsc([r[2],cgLvMoney(r[5])].filter(Boolean).join(' · '))+'</span></div>'+
      '<span class="cg-lv-p">'+cgPx(r[3])+'</span></div>';
  }
  return h+'</div></div>';
}

function cgDetail(sym){
  cgMount();
  const host=document.getElementById('dtCgBody');
  if(!host)return;
  const base=cgBase(sym);
  const paint=rows=>{
    const lvHtml=cgLevelsMini(base);
    const r=(rows||[]).find(x=>cgBase(x.bs||x.s)===base||x.s===base);
    if(!r){host.innerHTML='<p class="muted hint">Coinglass 无 '+cgEsc(base)+' 快照（未收录或非永续合约）</p>';return}
    const lp=cgLongPct(r),liq=cgLiq(r);
    let h='<div class="cg-detgrid">'+
      '<div><span>现价</span><b>'+cgPx(r.px)+'</b></div>'+
      '<div><span>24h</span><b class="'+cgCls(r.c)+'">'+cgPct(r.c)+'</b></div>'+
      '<div><span>24h 爆仓</span><b>'+(liq>0?'$'+fC(liq):'—')+'</b></div>'+
      '<div><span>多/空</span><b>'+(lp!=null?lp.toFixed(0)+'% / '+(100-lp).toFixed(0)+'%':'—')+'</b></div>'+
      '<div><span>OI</span><b>'+(r.oi?'$'+fC(r.oi):'—')+'</b></div>'+
      '<div><span>OI 24h</span><b class="'+cgCls(r.oc)+'">'+cgPct(r.oc)+'</b></div>'+
      '<div><span>费率(小时)</span><b class="'+cgCls(r.fr)+'">'+(r.fr!=null?cgPct(r.fr,4):'—')+'</b></div>'+
      '<div><span>费率年化</span><b class="'+cgCls(r.fa)+'">'+(r.fa!=null?cgPct(r.fa,2):'—')+'</b></div>'+
      '<div><span>OI/市值</span><b>'+(cgOiMcapText(r))+'</b></div>'+
      '<div><span>ETF 净流入</span><b class="'+cgCls(r.ef)+'">'+(r.ef!=null&&r.ef!==0?((r.ef>0?'+':'-')+'$'+fC(Math.abs(r.ef))):'—')+'</b></div>'+
      '<div><span>恐贪指数</span><b>'+(r.fg!=null?r.fg:'—')+'</b></div>'+
      '<div><span>距 ATH</span><b class="'+cgCls(r.athd)+'">'+cgPct(r.athd)+'</b></div>'+
    '</div>';
    const p=r.p||{};
    h+='<div class="cg-detgrid">'+[['1h',p.h1],['4h',p.h4],['24h',p.h24],['7d',p.d7],['30d',p.d30],['90d',p.d90],['今年',p.ytd],['1年',p.y1]]
      .map(([k,v])=>'<div><span>'+k+'</span><b class="'+cgCls(v)+'">'+cgPct(v)+'</b></div>').join('')+'</div>';
    h+=lvHtml;
    if(r.ed)h+='<p class="muted hint" style="margin-top:2px">ETF 数据日期 '+cgEsc(r.ed)+' · 快照 '+(CG.snapT?new Date(CG.snapT).toLocaleString('zh-CN',{hour12:false}):'—')+'</p>';
    host.innerHTML=h;
  };
  if(CG.rows&&CG.rows.length)return paint(CG.rows);
  host.innerHTML='<p class="muted hint">加载 Coinglass 快照…</p>';
  cgGet(cgSnapUrl(),20000).then(r=>{
    CG.rows=(r&&r.coins)||[];CG.snapT=r&&r.generatedAt||null;CG.levels=(r&&r.levels)||{};paint(CG.rows);
  }).catch(e=>{host.innerHTML='<p class="muted hint">加载失败：'+cgEsc(e&&e.message||e)+'</p>'});
}

function cgRowDetail(r){
  const p=r.p||{};
  const cells=[['1h',p.h1],['4h',p.h4],['24h',p.h24],['7d',p.d7],['30d',p.d30],['90d',p.d90],['今年',p.ytd],['1年',p.y1]];
  let h='<div class="cg-detgrid">';
  cells.forEach(([k,v])=>{
    h+='<div><span>'+k+'</span><b class="'+cgCls(v)+'">'+cgPct(v)+'</b></div>';
  });
  h+='</div><div class="cg-detgrid">'+
    '<div><span>现价</span><b>'+cgPx(r.px)+'</b></div>'+
    '<div><span>OI 名义</span><b>'+(r.oi?'$'+fC(r.oi):'—')+'</b></div>'+
    '<div><span>OI 24h</span><b class="'+cgCls(r.oc)+'">'+cgPct(r.oc)+'</b></div>'+
    '<div><span>费率(小时)</span><b class="'+cgCls(r.fr)+'">'+(r.fr!=null?cgPct(r.fr,4):'—')+'</b></div>'+
    '<div><span>市值</span><b>'+(r.mc?'$'+fC(r.mc):'—')+'</b></div>'+
    '<div><span>OI/市值</span><b>'+(cgOiMcapText(r))+'</b></div>'+
    '<div><span>MA200 偏离</span><b class="'+cgCls(r.m2)+'">'+cgPct(r.m2)+'</b></div>'+
    '<div><span>距 ATH</span><b class="'+cgCls(r.athd)+'">'+cgPct(r.athd)+'</b></div>'+
    '<div><span>现货净流入</span><b class="'+cgCls(r.sn)+'">'+(r.sn!=null?((r.sn>0?'+':'-')+'$'+fC(Math.abs(r.sn))):'—')+'</b></div>'+
    '<div><span>合约净流入</span><b class="'+cgCls(r.fn)+'">'+(r.fn!=null?((r.fn>0?'+':'-')+'$'+fC(Math.abs(r.fn))):'—')+'</b></div>'+
    '<div><span>主动买占比</span><b>'+(r.tb!=null?r.tb.toFixed(1)+'%':'—')+'</b></div>'+
    '<div><span>合约成交额</span><b>'+(r.vt?'$'+fC(r.vt):'—')+'</b></div>'+
    '<div><span>ETF 净流入</span><b class="'+cgCls(r.ef)+'">'+(r.ef!=null&&r.ef!==0?((r.ef>0?'+':'-')+'$'+fC(Math.abs(r.ef))):'—')+'</b></div>'+
    '</div>';
  if(r.ed)h+='<p class="muted hint" style="margin-top:4px">ETF 数据日期 '+cgEsc(r.ed)+'（美国现货 ETF 合计净流入）</p>';
  return h;
}
