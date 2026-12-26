/* Independent read-only snapshot view. No access to rankings, plans or ledger writes. */
(function(root){
'use strict';
const symbols=['BTCUSDT','ETHUSDT'];
const names={spot:'现货',perp:'永续'};
const num=Number.isFinite;
const pct=(v,n=1)=>num(v)?(100*v).toFixed(n)+'%':'—';
const usd=v=>!num(v)?'—':(v<0?'−':'')+(Math.abs(v)>=10000?(Math.abs(v)/10000).toFixed(2)+'万':Math.abs(v).toFixed(0));
const time=t=>new Date(t).toLocaleTimeString('zh-CN',{hour12:false});
const tags={aligned:'同向',spot_buy:'现货净买 · 永续净卖',perp_buy:'现货净卖 · 永续净买',flat:'至少一边持平'};
function check(d,sym,now){
  if(!symbols.includes(sym)||d?.schema!=='oi-liquidity-v1'||!num(d.asOf)||d.asOf>now+1000||now-d.asOf>8000||
     !num(d.flowEnd)||d.asOf-d.flowEnd<2000||d.asOf-d.flowEnd>=3000||!num(d.target)||d.target<=0)return null;
  const x=d.symbols?.[sym], vs=d.venues;
  if(!Array.isArray(vs)||vs.length<2||new Set(vs).size!==vs.length||!Array.isArray(x?.legs)||x.legs.length!==2*vs.length||
     !Array.isArray(x.active)||!Array.isArray(x.recent)||!x.depth||!x.flows)return null;
  for(const v of vs)for(const m in names){
    const l=x.legs.find(l=>l?.market===m&&l.venue===v);
    if(!l)return null;
    if(l.mid!=null&&(!(l.mid>0)||!num(l.bookAt)||d.asOf<l.bookAt||d.asOf-l.bookAt>5000||!(l.visible>0)))return null;
    if(x.radius!=null&&(!num(x.radius)||x.radius<=0||x.radius>d.target||!l.mid||x.radius>l.visible+1e-12))return null;
  }
  for(const s of [60,300]){
    const f=x.flows[s];if(!f)return null;
    for(const m in names)if(f[m]!=null){
      if(!num(f[m].cvd)||!num(f[m].imbalance)||Math.abs(f[m].imbalance)>1||
         x.legs.some(l=>l.market===m&&(!l.mid||!(l.observedSec>=s)||!num(l.tradeAt)||l.tradeAt>d.asOf||d.asOf-l.tradeAt>30000)))return null;
    }
    if(f.divergence&&(!f.spot||!f.perp||!num(f.divergence.gapPp)))return null;
  }
  return x;
}
function render(body,d,sym,now){
  const x=check(d,sym,now);
  if(!x)throw Error('invalid or expired snapshot');
  const doc=body.ownerDocument, out=doc.createDocumentFragment();
  function row(text,cls='',parent=out){const el=doc.createElement('div');el.className=cls;el.style.cssText='padding:4px 0;line-height:1.55;overflow-wrap:anywhere;font-size:12px';el.textContent=text;parent.append(el);return el;}
  row(`${sym} · ${time(d.asOf)} · ${d.venues.join(' + ')} · USDT`,'mut');
  row(x.radius==null?'盘口缺测或不同步 · 不做跨所比较':`四路共同半径 ±${pct(x.radius,4)} · ${x.radius<d.target?'部分覆盖':'达到目标'}（目标 ±${pct(d.target,2)}）`);
  for(const m in names){const z=x.radius&&x.depth[m];row(`${names[m]}　买 ${usd(z?.bid)} / 卖 ${usd(z?.ask)}　失衡 ${pct(z?.obi)}`);}
  row('主动净流 ΔCVD · 截至 '+time(d.flowEnd),'mut');
  for(const s of [60,300]){
    const f=x.flows[s], g=f.divergence;
    row(`${s/60} 分　现货 ${usd(f.spot?.cvd)}　永续 ${usd(f.perp?.cvd)}`);
    row(g?`${tags[g.label]||'—'}　净流占比差 ${g.gapPp.toFixed(1)} 个百分点`:'未满窗或断流 · 不比较','mut');
  }
  for(const l of x.legs){
    row(`${l.venue} ${names[l.market]} · `+(l.mid?`可见 ±${pct(l.visible,4)} · 已观测 ${l.observedSec}s · 重连 ${l.resets}`:'深度缺测'),'mut');
  }
  row(`大单追踪 · 单档 ≥ ${usd(x.minUsd)} · 仅计连续观测期`);
  for(const [title,items] of [['在挂',x.active],['最近离开',x.recent]]){
    const group=doc.createElement('details'),head=doc.createElement('summary');
    group.open=Array.from(body.querySelectorAll('details[open]')).some(e=>e.dataset.section===title);
    group.dataset.section=title;head.textContent=title+' · '+items.length+' 条（最多 16）';group.append(head);out.append(group);
    for(const w of items.slice(0,16)){
      row(`${w.venue} ${names[w.market]} ${w.side==='bid'?'买':'卖'} ${w.price} · ${w.state} · 余 ${usd(w.remainingUsd)}`,'',group);
      row(`${time(w.ts)} · ${Math.floor(w.wallAge)}s · 近价 ${w.touchCount} 次 · 耗 ${pct(w.filledRatio)} / 撤 ${pct(w.cancelRatio)} / 补 ${pct(w.replenishRatio)} · 后撤 ${w.retreatCount} 次`+(w.retreatFrom!=null?' ← '+w.retreatFrom:'')+(w.retreatTo!=null?' → '+w.retreatTo:''),'mut',group);
    }
  }
  row('净流占比差＝现货减永续，各自按成交额归一。墙为价档推断，非订单身份；耗、撤、补均按初始量加累计补量计算。仅观察，不影响开单。','mut');
  body.replaceChildren(out);
}
function mount(doc){
  const panel=doc.getElementById('liqP0'), body=doc.getElementById('liqBody'), status=doc.getElementById('liqStatus');
  if(!panel||!body||!status)return;
  // Configure in the page before this file, or expose the read-only URL on the same host.
  const endpoint=new URL(root.OI_LIQUIDITY_URL||'/v1/liquidity',root.location.href);
  if(endpoint.protocol!=='https:'&&!(endpoint.protocol==='http:'&&endpoint.origin===root.location.origin))return;
  let last='',pending=null,next=0,expiry=0,active=false;
  const symbol=()=>typeof S!=='undefined'?S.dt?.sym:doc.getElementById('dtSym')?.value;
  const clear=msg=>{expiry=0;body.textContent=msg;status.textContent=msg;};
  function tick(){
    const sym=symbol(), enabled=symbols.includes(sym), now=Date.now();
    panel.hidden=!enabled;
    const visible=enabled&&panel.open&&!doc.hidden&&!!panel.getClientRects().length;
    if(last!==sym||visible!==active){
      pending?.abort();pending=null;
      const changed=last!==sym;
      last=sym;active=visible;next=0;
      if(visible)clear('正在核对数据…');
      else if(changed)clear('按需加载 · 只读');
    }
    if(!visible)return;
    if(expiry&&now>expiry)clear('快照过期 · 等待恢复');
    if(pending||now<next)return;
    const job=pending=new AbortController(),timer=setTimeout(()=>job.abort(),5000);
    next=now+3000;
    fetch(endpoint.href,{cache:'no-store',credentials:'omit',referrerPolicy:'no-referrer',signal:job.signal})
      .then(r=>{if(!r.ok)throw Error('unavailable');return r.json();})
      .then(d=>{
        if(pending!==job||sym!==symbol()||job.signal.aborted||doc.hidden||!panel.open)return;
        render(body,d,sym,Date.now());expiry=d.asOf+8000;
        const ready=d.symbols[sym].legs.filter(l=>l.mid).length;
        status.textContent=`${ready}/${d.symbols[sym].legs.length} 路 · 仅观察`;
      }).catch(()=>{if(pending===job){clear('服务未接入、断流或快照过期 · 不参与决策');next=Date.now()+12000;}})
      .finally(()=>{clearTimeout(timer);if(pending===job)pending=null;});
  }
  panel.addEventListener('toggle',tick);doc.addEventListener('visibilitychange',tick);
  doc.addEventListener('click',()=>setTimeout(tick,0));setInterval(tick,500);tick();
}
if(typeof module==='object'&&module.exports)module.exports={check,render,mount};
else if(root.document)mount(root.document);
})(globalThis);
