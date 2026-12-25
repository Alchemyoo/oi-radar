/* Workspaces & navigation; move existing nodes so IDs, data and bound events survive. */
'use strict';
const Layout={current:'market',op:'strong',returnTo:null,lastPrimary:'decide',scroll:{},lists:{market:{q:'',page:1,sort:'vol',dir:-1}}};
function layoutNode(tag,id,html){const e=document.createElement(tag);e.id=id;if(html)e.innerHTML=html;return e}
function layoutSaveList(){
  if(Layout.current!=='market')return;
  const k=Layout.current;
  for(const key of ['q','page','sort','dir'])Layout.lists[k][key]=S.ov[key];
}
function layoutList(k){
  const host=$('#marketListHost');
  host.append($('#v-overview'));
  Object.assign(S.ov,Layout.lists[k]);
  $('#ovSearch').value=S.ov.q;
  $('#ovTitle').firstChild.textContent=S.ov.favOnly?'收藏行情 ':'USDT 永续市场 ';
  $('#ovFavBtn').textContent=S.ov.favOnly?'★ 收藏中 · 显示全部':'☆ 只看收藏';
  ovMeta();ovRender();
}
function layoutSyncWatchBtn(){
  const btn=$('#hdrWatchBtn');if(!btn)return;
  const n=S.fav?S.fav.size:0;
  const live=!!(S.rt&&S.rt.on);
  btn.classList.toggle('on',Layout.current==='market');
  btn.classList.toggle('live',live);
  btn.innerHTML=(live?'📡 ':'⭐ ')+'自选'+(n?`(${n})`:'');
}
function layoutOp(k){
  if(!['strong','scan'].includes(k))k='strong';
  Layout.op=k;
  for(const id of ['strong','scan'])$('#v-'+id).hidden=id!==k;
  $$('#opTabs button').forEach(b=>{const on=b.dataset.op===k;b.classList.toggle('on',on);b.setAttribute('aria-selected',String(on))});
  $('#opHelp').textContent={strong:'先找跑赢 BTC 的币（支持 ⚡极速扫主流），再点币种进入单币作战室。',scan:'寻找持仓变化异常、价格尚未明显跟随的币（支持 ⚡直连扫描兜底）。',signal:'结合价格与持仓验证方向；日内监测默认关闭。'}[k];
  if(k==='strong'&&typeof stRender==='function')stRender();
}
const workspaces={
  market:{market:'行情与自选',opportunity:'强势与异动',signal:'OI 榜单',stock:'股票'},
  cg:{cg:'清算与期权',whale:'巨鲸持仓',studies:'单币资金流'},
  review:{review:'模拟账本',evidence:'历史象限',model:'模型对照'}
};
function workspaceFor(v){return Object.keys(workspaces).find(k=>Object.hasOwn(workspaces[k],v))||'decide'}
function openStudies(){
  const base=Layout.current==='cg'&&typeof CG!=='undefined'&&CG.sym;
  jumpSym(base?base.replace(/USDT$/,'')+'USDT':S.dt.sym||'BTCUSDT');
  const box=$('#mbStudies');box.open=true;
  requestAnimationFrame(()=>box.scrollIntoView({block:'start'}));
}
function openResearch(){
  jumpSym(S.dt.sym||'BTCUSDT');
  const box=$('#metaLabelFold');if(!box)return;
  box.open=true;requestAnimationFrame(()=>box.scrollIntoView({block:'start'}));
}
function layoutNavigate(v,restore=false){
  if(v==='overview')v='market';
  if(v==='watch'){S.ov.favOnly=true;v='market'}
  if(['strong','scan'].includes(v)){layoutOp(v);v='opportunity'}
  if(v==='fund'||v==='heat'){
    layoutNavigate('market');
    $('#marketTools').open=true;
    const box=$(v==='fund'?'#toolFund':'#toolHeat');box.open=true;return;
  }
  if(!['market','decide','opportunity','stock','signal','evidence','whale','cg','detail','review'].includes(v))return;
  layoutSaveList();Layout.scroll[Layout.current]=$('#main').scrollTop;
  if(['decide','opportunity','stock','cg','whale'].includes(v))Layout.lastPrimary=v;
  if(v==='detail'&&Layout.current!=='detail')Layout.returnTo={view:Layout.current,op:Layout.op,scroll:$('#main').scrollTop};
  Layout.current=v;
  for(const id of ['market','decide','opportunity','stock','signal','evidence','whale','cg','detail','review'])$('#v-'+id).classList.toggle('on',id===v);
  const parent=v==='detail'?(Layout.returnTo?.view||'market'):v;
  const active=workspaceFor(parent);
  $$('#tabbar button').forEach(b=>{const on=b.dataset.v===active;b.classList.toggle('on',on);b.setAttribute('aria-current',on?'page':'false')});
  $('#hdr h1').textContent={detail:'单币作战室',decide:'OI Radar 2.1',market:'市场',cg:'资金',review:'复盘'}[v]||{market:'市场',cg:'资金',review:'复盘'}[active];
  const strip=$('#workspaceSwitch');
  strip.hidden=v==='detail'||!workspaces[active];
  strip.replaceChildren();
  if(!strip.hidden){
    for(const [key,label] of Object.entries(workspaces[active])){
      const b=document.createElement('button');b.type='button';b.textContent=label;b.dataset.route=key;
      b.setAttribute('aria-pressed',String(key===v));
      b.onclick=()=>{
        if(key==='studies')return openStudies();
        if(key==='model')return openResearch();
        layoutNavigate(key);
      };
      strip.append(b);
    }
  }
  $('#detailBack').hidden=v!=='detail';
  layoutSyncWatchBtn();
  $('#main').scrollTop=restore?(Layout.scroll[v]||0):0;
  if(v==='market')layoutList(v);
  if(v==='decide'&&typeof decideInit==='function')decideInit();
  if(v==='opportunity'){layoutOp(Layout.op);if(typeof resScreenerInit==='function')resScreenerInit()}
  if(v==='stock'&&typeof stockInit==='function')stockInit();
  if(v==='whale'&&typeof whaleInit==='function')whaleInit();
  if(v==='cg'&&typeof cgInit==='function')cgInit();
  if(v==='detail'){if($('#lsFold').open&&typeof lsRender==='function')lsRender();setTimeout(dtChartRender,60);if(typeof dtTacticalDraw==='function')setTimeout(dtTacticalDraw,60)}
  if(typeof ValidationView!=='undefined')ValidationView.onNavigate(v);
}
function layoutBack(){
  const r=Layout.returnTo||{view:'market',op:'strong',scroll:0};
  layoutOp(r.op);layoutNavigate(r.view,true);$('#main').scrollTop=r.scroll;
}
function layoutFavoritesChanged(render=true){
  if(Layout.current==='market'){$('#ovFavBtn').textContent=S.ov.favOnly?'★ 收藏中 · 显示全部':'☆ 只看收藏'}
  // Keep existing samples; remove deleted symbols and enroll new favourites.
  S.rt.ctl?.abort();S.rt.loading=false;S.rt.job=null;
  S.rt.generation=(S.rt.generation||0)+1;
  for(const sym of [...S.rt.last.keys()])if(!S.fav.has(sym)){S.rt.last.delete(sym);S.rt.hist.delete(sym)}
  for(const sym of S.fav)if(!S.rt.last.has(sym))S.rt.last.set(sym,S.oi.get(sym)||0);
  layoutSyncWatchBtn();
  rtBuild();if(render){ovMeta();ovRender();if(S.fd.rows)fdRender()}
}
function layoutInit(){
  const main=$('#main');
  const strip=layoutNode('div','workspaceSwitch');main.before(strip);
  const review=layoutNode('section','v-review','<div id="reviewBook"></div><div id="reviewStudy"></div>');
  review.className='view';main.append(review);
  const market=layoutNode('section','v-market','<div class="workspace-heading"><h2>自选雷达与全市场费率</h2><p>60秒高频自选OI盯盘 · 全市场资金费率与基差极值</p></div><div class="row" style="margin-bottom:10px;gap:6px"><button type="button" class="btn mini pri" id="mkQuickWatch">📡 展开60s自选雷达</button><button type="button" class="btn mini" id="mkQuickFund">💰 展开全市场资金费率榜</button><button type="button" class="btn mini" id="mkBackPrimary" style="margin-left:auto">返回决策</button></div><div id="marketListHost"></div><details id="marketTools" class="fold" open><summary>辅助数据 <span>自选雷达 · 资金费率 · 热度</span></summary><div class="fold-body"><details id="toolFund" class="fold"><summary>资金费率 <span>看多空持仓成本与结算倒计时</span></summary></details><details id="toolHeat" class="fold"><summary>热度 / 清算 <span>MegaGlass · 外部数据</span></summary></details></div></details>');
  market.className='view';main.prepend(market);
  const decide=layoutNode('section','v-decide','<div class="workspace-heading"><h2>交易决策</h2><p>按闭线数据筛选 · 仅模拟跟踪</p></div><div id="decideHost"></div>');
  decide.className='view';main.append(decide);
  const op=layoutNode('section','v-opportunity','<div class="workspace-heading"><h2>机会</h2><p>跨源客观共振战法池 → 强势选币 → 滚动持仓异动</p></div><details id="opResFold" class="fold" open><summary>多维客观共振战法池 <span>秒级联查：OI/市值 × 实时费率 × 24h爆仓 × 强弱</span></summary><div id="opResHost" class="fold-body"></div></details><div class="workspace-tabs seg" id="opTabs" role="tablist" aria-label="机会分析方式"><button class="on" data-op="strong" role="tab">强势选币</button><button data-op="scan" role="tab">持仓异动</button></div><p class="workspace-help" id="opHelp"></p>');
  op.className='view';main.append(op);
  const watch=layoutNode('details','marketWatch','<summary>收藏 OI 雷达 <span>手动开启 · 仅收藏币种 · 支持声音提醒</span></summary>');watch.className='fold';watch.open=true;$('#marketTools .fold-body').prepend(watch);
  $('#v-overview').className='market-panel';
  watch.append($('#rtCard'));rtShowCard();
  $('#v-overview h3').id='ovTitle';
  $('#rtLoadFav').textContent='重置采样';
  const hint=layoutNode('p','rtHint','只监测自选币种；手动开启，每 60 秒采样，切页后继续，暂停即停止。');hint.className='workspace-help';$('#rtCard').append(hint);
  for(const id of ['strong','scan']){const el=$('#v-'+id);el.className='op-panel';op.append(el)}
  const signal=$('#v-signal');signal.className='view';signal.hidden=false;main.append(signal);
  signal.prepend(layoutNode('div','signalHeading','<div class="workspace-heading"><h2>信号</h2><p>OI榜单与操作建议 · 日内观察</p></div>'),layoutNode('div','oiMarketCapRadar',''));
  /* 拆分：信号页保留OI榜单+日内执行；历史象限证据整体迁出为独立页面 */
  const card=$('#v-signal .card'),execution=$('#idToggle').parentElement.parentElement;
  const execCard=layoutNode('div','signalExecPanel','');execCard.className='card';execCard.append(execution);
  signal.append(execCard);
  /* 历史象限证据独立页面：迁出全部象限内容与统计表 */
  const evidenceView=layoutNode('section','v-evidence','');evidenceView.className='view';
  evidenceView.innerHTML='<div class="workspace-heading"><h2>历史象限证据</h2><p>条件统计，非胜率</p></div>';
  card.id='signalQuadPanel';evidenceView.append(card);main.append(evidenceView);
  /* 股票与传统金融合约独立工作区（Binance TRADIFI_PERPETUAL） */
  const stock=layoutNode('section','v-stock','<div class="workspace-heading"><h2>股票与传统金融合约</h2><p>币安 24/7 美股 · AI半导体 · 杠杆ETF · 独角兽 · 商品永续</p></div>');
  stock.className='view';main.append(stock);
  stock.append(layoutNode('div','stockHost',''));
  /* 巨鲸持仓独立页面：Hyperliquid 大户快照（hl-whale-collector.py 每小时产出） */
  const whale=layoutNode('section','v-whale','<div class="workspace-heading"><h2>巨鲸持仓</h2><p>Hyperliquid 大户 · 每小时快照</p></div>');
  whale.className='view';main.append(whale);
  whale.append(layoutNode('div','whaleHost',''));
  /* 清算：Coinglass 全币种快照（爆仓 · ETF · 情绪 · 费率） */
  const cg=layoutNode('section','v-cg','<div class="workspace-heading"><h2>清算与资金</h2><p>Coinglass · 24h 爆仓 · ETF · 情绪</p></div>');
  cg.className='view';main.append(cg);
  cg.append(layoutNode('div','cgHost',''));
  execution.style.borderTop='none';execution.style.marginTop='0';execution.style.paddingTop='0';
  for(const [id,host,loader] of [['fund','toolFund',fdLoad],['heat','toolHeat',mgLoad]]){
    const el=$('#v-'+id);el.className='tool-panel';$('#'+host).append(el);
    $('#'+host).ontoggle=()=>{if($('#'+host).open)loader()};
  }
  $('#rtTbl').addEventListener('click',e=>{const a=e.target.closest('a[data-sym]');if(a)jumpSym(a.dataset.sym)});

  $$('#opTabs button').forEach(b=>b.onclick=()=>{layoutOp(b.dataset.op);$('#main').scrollTop=0});
  const back=layoutNode('button','detailBack','‹ 返回');back.className='btn mini';back.hidden=true;back.onclick=layoutBack;$('#hdr').insertBefore(back,$('#hdr .logo'));
  const wbtn=layoutNode('button','hdrWatchBtn','⭐ 自选/费率');wbtn.className='hdr-watch-btn';
  wbtn.onclick=()=>{
    if(Layout.current==='market'){S.ov.favOnly=!S.ov.favOnly;S.ov.page=1;layoutFavoritesChanged();$('#main').scrollTop=0}
    else{
      S.ov.favOnly=S.fav.size>0;
      layoutNavigate('market');
      $('#marketTools').open=true;$('#marketWatch').open=true;
    }
  };
  $('#hdr').insertBefore(wbtn,$('#netDot'));
  $('#mkQuickWatch').onclick=()=>{$('#marketTools').open=true;$('#marketWatch').open=true;$('#marketWatch').scrollIntoView({behavior:'smooth'})};
  $('#mkQuickFund').onclick=()=>{$('#marketTools').open=true;$('#toolFund').open=true;fdLoad();$('#toolFund').scrollIntoView({behavior:'smooth'})};
  $('#mkBackPrimary').onclick=()=>layoutNavigate('decide',true);
  $('#fdStat').insertAdjacentHTML('afterend','<div class="banner" id="fdBan"></div>');
  if(typeof smcMount==='function')smcMount();
  $('#dtTacBox').after($('#riskFold'),$('#smcFold'));
  $('#dtHistory').ontoggle=()=>{
    if(!$('#dtHistory').open)return;
    if(S.dt.dataSym!==S.dt.sym&&!S.dt.loading)dtLoad();
    else dtChartRender();
  };
  $('#lsFold').ontoggle=()=>lsRender();
  $('#dtPreset').onchange=applyChartPreset;
  layoutOp('strong');layoutFavoritesChanged(false);layoutList('market');layoutNavigate('decide');
  if(['#review','#market','#cg'].includes(location.hash))layoutNavigate(location.hash.slice(1));
}

function applyChartPreset(){
  const presets={structure:['smc','vwap','cvd','wh','rk'],flow:['pressure','oflow','cvd','wh','liq','rk'],trend:['rs','vwap','cvd','wh','rk'],options:['gex','vwap','cvd','wh','rk']};
  const active=presets[$('#dtPreset').value];if(!active)return;
  for(const b of $$('#dtTacLayers button')){
    const k=b.dataset.ly;S.tac.layers[k]=active.includes(k);b.classList.toggle('on',S.tac.layers[k]);
  }
  S.tac.layers.cvd=active.includes('cvd');
  const cvdBtn=$('#dtCvdBtn');if(cvdBtn)cvdBtn.classList.toggle('on',!!S.tac.layers.cvd);
  S.tac.gexCorridorOpen=active.includes('gex');
  if(S.tac.layers.oflow&&$('#orderflowFold'))$('#orderflowFold').open=true;
  if(S.tac.layers.gex)$('#dtOptions').open=true;
  dtTacticalDraw();
}

// Display-only. Indicators share the same symbol and selected timeframe.
function focusMetrics(bars,tf,now){
  const step=({'15m':900000,'1h':3600000,'4h':14400000})[tf];
  const closed=(bars||[]).filter(x=>x.endT<now),last=closed.at(-1);
  if(!step||!last||now-last.endT>step+60000)return null;
  const span=closed.slice(-12);
  const valid=xs=>xs.every((x,i)=>!i||x.endT-xs[i-1].endT===step);
  const validFlow=x=>Number.isFinite(x.tbq)&&x.q>0&&x.tbq>=0&&x.tbq<=x.q;
  const delta=x=>2*x.tbq-x.q;
  const cvd=span.length===12&&valid(span)&&span.every(validFlow)?span.reduce((a,x)=>a+delta(x),0):null;
  let ema=null;
  if(closed.length>=200&&valid(closed)&&closed.every(x=>x.c>0)){
    ema=closed.slice(0,200).reduce((a,x)=>a+x.c,0)/200;
    for(const x of closed.slice(200))ema+=(x.c-ema)*2/201;
  }
  return {ema,cvd,delta:validFlow(last)?delta(last):null,last};
}
function drawOverview(t){
  const host=$('#dtFocus');if(!host)return;
  const data=focusMetrics(t.bars,t.tf,Date.now());
  if(!data){host.textContent=t.loading?'读取闭线数据…':'暂无有效闭线数据';return}
  const {ema,cvd,delta,last}=data;
  const px=last.c,sm=typeof SmcState==='undefined'?null:SmcState.SMCUI.cache.get(t.sym+'|'+t.tf);
  const rows=sm&&Date.now()-sm.t<180000?SmcState.smcBuildRows(sm.res):[];
  const near=rows.filter(x=>Math.abs((x.top+x.bottom)/2-px)<=Math.max(sm.res.atr*4,px*.08));
  const low=Math.max(...near.filter(x=>x.top<px&&x.dir!==-1).map(x=>x.top));
  const high=Math.min(...near.filter(x=>x.bottom>px&&x.dir!==1).map(x=>x.bottom));
  const price=x=>Number.isFinite(x)?fPrice(x):'—';
  const money=x=>x==null?'—':(x<0?'−':x>0?'+':'')+'$'+fC(Math.abs(x));
  const close=new Date(last.endT+1).toISOString().slice(11,16);
  const html=[['趋势 · '+t.tf,ema==null?'—':px===ema?'贴近 EMA200':px>ema?'EMA200 上方':'EMA200 下方'],['下方 / 上方关键位',price(low)+' / '+price(high)],['合约 CVD · 12 根',money(cvd)],['上根 Delta · '+close+' UTC',money(delta)]].map(([k,v])=>`<div><small>${k}</small><b>${v}</b></div>`).join('');
  if(host._last!==html||!host.firstElementChild){host.innerHTML=html;host._last=html}
}
