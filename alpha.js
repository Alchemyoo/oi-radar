/* Alpha 判断卡片 — hourly snapshot cache (alpha-card-collector.py) + 合约作战室联动。 */
'use strict';
const ALPHA={data:null,loading:false,pending:null,err:null,sym:null,loadTs:0};
const ALPHA_REVALIDATE_MS=15*60*1000,ALPHA_MAX_AGE_MS=2*60*60*1000;
function alphaEsc(v){return String(v??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]))}
function alphaFresh(){const t=Number(ALPHA.data?.generatedAt),age=Date.now()-t;return !!(ALPHA.data&&t>0&&age>=-60000&&age<=ALPHA_MAX_AGE_MS)}
function alphaStampText(ms){
  if(!Number.isFinite(+ms)||+ms<=0)return '时间未知';
  const d=new Date(+ms);
  return d.toISOString().slice(0,16).replace('T',' ')+' UTC';
}
async function alphaFetchJson(url){
  if(typeof jget==='function')return jget(url,12000,{cache:'no-store'});
  const ctl=typeof AbortController!=='undefined'?new AbortController():null;
  const t=ctl?setTimeout(()=>ctl.abort(),12000):null;
  try{
    const r=await fetch(url,{cache:'no-store',...(ctl?{signal:ctl.signal}:{})});
    if(!r.ok)throw new Error('HTTP '+r.status);
    return await r.json();
  }finally{if(t)clearTimeout(t)}
}

async function alphaEnsureQuiet(force){
  if(ALPHA.pending)return ALPHA.pending;
  const age=Date.now()-ALPHA.loadTs;
  if(!force&&ALPHA.data&&ALPHA.loadTs>0&&age>=0&&age<ALPHA_REVALIDATE_MS)return alphaFresh()?ALPHA.data:null;
  ALPHA.loading=true;
  ALPHA.pending=Promise.resolve().then(async()=>{
    try{
      const d=await alphaFetchJson('alpha-card-cache.json?v='+Math.floor(Date.now()/300000));
      if(!d||!Array.isArray(d.coins))throw new Error('快照格式异常');
      ALPHA.data=d;ALPHA.loadTs=Date.now();ALPHA.err=null;
    }catch(e){ALPHA.err='快照加载失败：'+e.message}
    return alphaFresh()?ALPHA.data:null;
  }).finally(()=>{ALPHA.pending=null;ALPHA.loading=false});
  return ALPHA.pending;
}

function alphaOpen(force){
  if(!ALPHA.data)alphaRenderLoading('加载 Alpha 快照…');
  alphaEnsureQuiet(!!force).finally(()=>alphaRender());
}
function alphaRenderLoading(msg){const h=$('#alphaHost');if(h)h.innerHTML='<p class="muted hint">'+alphaEsc(msg)+'</p>'}

function alphaLabelCls(l){return l==='偏多'?'up':(l==='偏空'?'down':'dim')}
function alphaTag(t){return '<span class="alpha-tag">'+alphaEsc(t)+'</span>'}
function alphaShort(c){return (c.ca||'').slice(0,6)+'…'+(c.ca||'').slice(-4)}
function alphaExplorer(c){
  const ch=String(c.chain||'');
  if(ch==='56')return 'https://bscscan.com/token/'+c.ca;
  if(ch==='8453')return 'https://basescan.org/token/'+c.ca;
  return 'https://solscan.io/token/'+c.ca;
}
function alphaPerpSym(raw){
  const s=String(raw||'').toUpperCase();
  return s.endsWith('USDT')?s:s+'USDT';
}

function alphaRender(){
  const host=$('#alphaHost');if(!host)return;
  if(ALPHA.loading&&!ALPHA.data)return;
  if(!ALPHA.data){host.innerHTML='<p class="muted hint">'+alphaEsc(ALPHA.err||'暂无快照数据')+'</p>';return}
  const d=ALPHA.data,coins=d.coins||[];
  if(!coins.length){host.innerHTML='<p class="muted hint">快照里没有符合口径的币</p>';return}
  const c=ALPHA.sym?coins.find(x=>x.sym===ALPHA.sym):null;
  const stampUtc=alphaStampText(d.generatedAt);
  if(!c)return alphaList(d,coins,stampUtc);
  return alphaDetail(d,c,stampUtc);
}

function alphaList(d,coins,stampUtc){
  const fresh=alphaFresh();
  const oiMissingCnt=coins.filter(c=>c.oi==null||c.dOi1hPct==null).length;
  let html=(!fresh?'<div class="banner on warn" style="margin-bottom:8px">⚠️ 历史快照已过期（采集于 '+alphaEsc(stampUtc)+'，超过 2 小时新鲜度阈值），仅供回溯参考，不作当前盘中判断。</div>':'')+
    (oiMissingCnt>0?'<div class="banner on warn" style="margin-bottom:8px">口径降级提示：当前快照中 <b>'+oiMissingCnt+'/'+coins.length+'</b> 个币种缺少 1h 永续 OI 序列，相关行已显式降级为「仅价/量参考分」，绝不冒充完整价/OI/量三维共振。</div>':'')+
    '<p class="muted hint" style="margin-bottom:8px">口径：Binance Alpha 代币 ∩ Binance USDT 永续（按 Alpha 24h 量取前 '+coins.length+'）· 采集于 <b>'+alphaEsc(stampUtc)+'</b> · <button type="button" class="btn mini" id="alphaReload">↻ 刷新</button></p>';
  html+='<div class="tblwrap"><table class="tbl alpha-tbl"><thead><tr><th>币</th><th>现价</th><th>24h</th><th>判断</th><th>组合/完整性</th><th>异动</th><th>合约</th></tr></thead><tbody>';
  for(const c of coins){
    const oiOk=c.oi!=null&&c.dOi1hPct!=null&&c.scoreMode!=='degraded_price_vol_only';
    const sc=c.score==null?'—':'<span class="'+alphaLabelCls(c.label)+'">'+alphaEsc(c.label)+' '+c.score+'</span>'+(oiOk?'':' <small class="muted" title="缺少1h OI历史，仅按价格与成交量计算降级参考分">(缺OI降级)</small>');
    const quadTxt=oiOk?alphaEsc(c.quad||'—'):'<span class="muted" title="'+alphaEsc(c.oiMissingReason||'OI未覆盖')+'">缺OI · 仅价量</span>';
    html+='<tr data-sym="'+alphaEsc(c.sym)+'" class="alpha-row"><td class="ta-l"><b>'+alphaEsc(c.sym)+'</b></td>'+
      '<td>'+(c.price!=null?fN(c.price,c.price>=100?2:5):'—')+'</td>'+
      '<td class="'+whaleUp(c.pct24h)+'">'+(c.pct24h!=null?(c.pct24h>=0?'+':'')+c.pct24h+'%':'—')+'</td>'+
      '<td>'+sc+'</td><td class="muted">'+quadTxt+'</td>'+
      '<td class="muted" style="font-size:10px">'+(c.tags||[]).map(alphaTag).join('')+'</td>'+
      '<td><button type="button" class="btn mini" data-alpha-jump="'+alphaEsc(alphaPerpSym(c.sym))+'">作战 ›</button></td></tr>';
  }
  html+='</tbody></table></div>';
  html+='<p class="muted hint" style="margin-top:6px">判断分数为自建公开数据公式（50 为中性，非原卡片私有算法）；当永续 OI 历史缺失时显式标记「缺OI降级」。聪明钱持仓与 Gate 借币利率无公开接口，恒为「—」。</p>';
  const host=$('#alphaHost');host.innerHTML=html;
  const rl=$('#alphaReload');if(rl)rl.onclick=()=>alphaOpen(true);
  $$('#alphaHost [data-alpha-jump]').forEach(btn=>btn.onclick=e=>{
    e.stopPropagation();
    if(typeof setJumpContext==='function')setJumpContext(coins.map(x=>alphaPerpSym(x.sym)),'Alpha榜');
    if(typeof jumpSym==='function')jumpSym(btn.dataset.alphaJump);
  });
  $$('#alphaHost .alpha-row').forEach(tr=>tr.onclick=()=>{ALPHA.sym=tr.dataset.sym;alphaRender();$('#main').scrollTop=0});
}

function alphaDetail(d,c,stampUtc){
  const perpSym=alphaPerpSym(c.sym);
  const oiOk=c.oi!=null&&c.dOi1hPct!=null&&c.scoreMode!=='degraded_price_vol_only';
  let html=(!alphaFresh()?'<div class="banner on warn" style="margin-bottom:8px">⚠️ 历史快照已过期（采集于 '+alphaEsc(stampUtc)+'），不作当前盘中判断。</div>':'')+
    '<div class="row" style="margin-bottom:6px"><button class="btn mini" id="alphaBack">‹ 列表</button>'+
    '<b style="font-size:15px">'+alphaEsc(c.sym)+'</b><span>'+fN(c.price,c.price>=100?3:6)+'</span>'+
    '<span class="'+whaleUp(c.pct24h)+'">'+(c.pct24h!=null?(c.pct24h>=0?'+':'')+c.pct24h+'%':'')+' 24h</span>'+
    '<button type="button" class="btn mini pri" id="alphaToCockpit" style="margin-left:auto">🎯 合约作战室</button>'+
    '<span class="muted" style="font-size:11px">采集 '+alphaEsc(stampUtc)+'</span></div>';
  html+='<p class="muted hint" style="margin-bottom:4px">Alpha 市值 $'+fC(c.mcap)+' · 24h 量 $'+fC(c.vol24h)+' · 持有人 '+(c.holders!=null?fN(c.holders,0):'—')+
    ' · 永续 OI '+(c.oi!=null?'$'+fC(c.oi):'—（'+alphaEsc(c.oiMissingReason||'未覆盖')+'）')+'</p>';
  html+='<p style="margin:6px 0">'+((c.tags&&c.tags.length)?c.tags.map(alphaTag).join(' '):'<span class="muted">无异动标签</span>')+'</p>';
  const sc=c.score==null?'—':'<span class="'+alphaLabelCls(c.label)+'" style="font-size:17px;font-weight:700">'+alphaEsc(c.label)+' '+c.score+'</span>'+(oiOk?'':' <small class="muted">(仅价/量降级分 · 缺OI)</small>');
  html+='<p style="margin:8px 0">'+sc+' <span class="muted">· '+alphaEsc(oiOk?(c.quad||'—'):'缺OI（未计入OI因子）')+'</span></p>';
  html+='<p class="muted hint" style="font-size:11px">1h 价 '+(c.dP1h!=null?(c.dP1h>=0?'+':'')+c.dP1h+'%':'—')+' · 4h 价 '+(c.dP4h!=null?(c.dP4h>=0?'+':'')+c.dP4h+'%':'—')+
    ' · 1h OI '+(c.dOi1hPct!=null?(c.dOi1hPct>=0?'+':'')+c.dOi1hPct+'%':'—')+(c.dOi1hUsd!=null?' ($'+fC(c.dOi1hUsd)+')':'')+
    ' · 4h OI '+(c.dOi4hPct!=null?(c.dOi4hPct>=0?'+':'')+c.dOi4hPct+'%':'—')+
    ' · 4h 量比 '+(c.volX!=null?c.volX+'x':'—')+
    ' · OKX 借币 '+(c.okxRate!=null?(c.okxRate>=0?'+':'')+c.okxRate+'%/h':'—')+
    (c.gateRate!=null?' · Gate '+fN(c.gateRate,4):'')+'</p>';
  const hist=(c.hist||[]).slice().reverse();
  html+='<h3 class="card-title" style="margin:10px 0 4px">判断历史 <span class="muted">近 '+hist.length+' 次变化</span></h3>';
  if(hist.length){
    html+='<div class="tblwrap"><table class="tbl"><thead><tr><th>时间</th><th>判断</th><th>组合</th></tr></thead><tbody>';
    for(const h of hist){
      html+='<tr><td class="muted">'+alphaEsc(alphaStampText(h.t))+'</td>'+
        '<td class="'+alphaLabelCls(h.l)+'">'+alphaEsc(h.l)+' '+h.s+'</td><td class="muted">'+alphaEsc(h.q||'—')+'</td></tr>';
    }
    html+='</tbody></table></div>';
  }else html+='<p class="muted hint">暂无历史（每小时快照累加，最多保留 48 条）</p>';
  html+='<p class="muted hint" style="margin-top:6px">合约 <a href="'+alphaExplorer(c)+'" target="_blank" rel="noopener">'+alphaShort(c)+'</a> · 链 '+c.chain+' · 每小时快照含 OKX 全币种借币利率（estRate，小时%）；聪明钱持仓与 Gate 借币利率无公开接口，恒为「—」。</p>';
  const host=$('#alphaHost');host.innerHTML=html;
  $('#alphaBack').onclick=()=>{ALPHA.sym=null;alphaRender()};
  const ck=$('#alphaToCockpit');
  if(ck)ck.onclick=()=>{
    if(typeof setJumpContext==='function')setJumpContext((d.coins||[]).map(x=>alphaPerpSym(x.sym)),'Alpha榜');
    if(typeof jumpSym==='function')jumpSym(perpSym);
  };
}

function alphaInit(){
  const host=$('#alphaHost');if(!host)return;
  alphaOpen();
}
globalThis.alphaEnsureQuiet=alphaEnsureQuiet;
