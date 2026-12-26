/* MegaBoard v1.1 public-data studies. No trading state or membership credentials. */
(function(root){
'use strict';
const periods={'1m':60000,'5m':300000,'15m':900000,'1h':3600000,'4h':14400000};
const windows={'1d':['15m',96],'7d':['1h',168],'30d':['4h',180]},levs=[5,10,25,50,100];
const titles={premium:'Coinbase 溢价',tide:'期权潮汐',whales:'巨鲸持仓',map:'清算地图',real:'实际强平',future:'合约 CVD',spot:'现货 CVD',oi:'持仓 K 线',depth:'流动性',orders:'大额挂单'};
const num=x=>typeof x==='number'||typeof x==='string'&&x.trim()?Number(x):NaN;
const positive=x=>Number.isFinite(num(x))&&num(x)>0;
const check=(ok,msg='有效样本不足，请稍后刷新')=>{if(!ok)throw Error(msg)};
const fmt=(x,d=2)=>Number.isFinite(x)?x.toLocaleString('en-US',{maximumFractionDigits:d}):'—';
const px=x=>fmt(x,x>100?2:x>1?5:9);
const short=x=>Math.abs(x)>=1e9?fmt(x/1e9)+'B':Math.abs(x)>=1e6?fmt(x/1e6)+'M':Math.abs(x)>=1e3?fmt(x/1e3)+'K':fmt(x,4);
const stamp=t=>new Date(t).toISOString().slice(5,16).replace('T',' ');
const ny=new Intl.DateTimeFormat('en-US',{timeZone:'America/New_York',dateStyle:'short'});
const sum=a=>a.reduce((s,v)=>s+v,0);
const closed=(a,step,now)=>a.filter(x=>positive(x[0])&&positive(x[4])&&num(x[6])===+x[0]+step-1&&+x[6]<now).sort((x,y)=>x[0]-y[0]);
function premium(cb,bn,step,now){
  const prices=new Map(cb.filter(x=>positive(x[4])).map(x=>[+x[0]*1000,+x[4]]));
  const data=closed(bn,step,now).filter(k=>prices.has(+k[0])).map(k=>{
    const c=prices.get(+k[0]),r=+k[4],delta=c-r;
    return {t:+k[0],c,r,delta,rate:delta/r*100};
  });
  check(data.length,'两所没有时间对齐的已收盘 K 线');const x=data.at(-1);
  return {ts:x.t+step-1,stats:[['价差',px(x.delta)],['溢价率',fmt(x.rate,4)+'%'],['对齐样本',data.length]],lines:[['溢价率 %',data.map(d=>d.rate)]],headers:['开始 UTC','Coinbase USD','Binance USDT','价差','溢价率'],rows:data.reverse().map(d=>[stamp(d.t),px(d.c),px(d.r),px(d.delta),fmt(d.rate,4)+'%']),note:'Coinbase 与 Binance 现货同周期收盘价之差，除以 Binance 价格。包含 USD／USDT 汇率影响。'};
}
function tide(trades,step,coin,now){
  const seen=new Set(),bins=new Map();let start=Infinity,last=0;
  for(const x of trades){
    const t=num(x.timestamp),name=String(x.instrument_name),id=x.trade_id;
    if(!name.startsWith(coin+'-')||!/-[CP]$/.test(name)||!positive(t)||t>now||t<now-86400000||!['buy','sell'].includes(x.direction)||![x.price,x.index_price,x.amount].every(positive)||id==null||seen.has(id))continue;
    seen.add(id);start=Math.min(start,t);last=Math.max(last,t);
    const key=Math.floor(t/step)*step,b=bins.get(key)||{t:key,c:0,p:0};
    b[name.endsWith('-C')?'c':'p']+=x.price*x.index_price*x.amount*(x.direction==='buy'?1:-1);bins.set(key,b);
  }
  const rows=[...bins.values()].sort((a,b)=>a.t-b.t);check(rows.length,'近 24h 未取得有效的期权成交');
  let day,c=0,p=0;
  for(const b of rows){const d=ny.format(b.t);if(day!==d){day=d;c=p=0}b.call=c+=b.c;b.put=p+=b.p}
  return {ts:last,stats:[['Call 累计 $',short(c)],['Put 累计 $',short(p)],['净差 $',short(c-p)]],lines:[['Call',rows.map(x=>x.call)],['Put',rows.map(x=>x.put)],['净差',rows.map(x=>x.call-x.put)]],headers:['开始 UTC','Call Δ','Put Δ','累计 Call','累计 Put','净差'],rows:rows.reverse().map(x=>[stamp(x.t),...[x.c,x.p,x.call,x.put,x.call-x.put].map(short)]),note:`Deribit 近 24h 样本 ${seen.size} 笔，始于 ${stamp(start)} UTC。权利金按成交价 × 指数 × 数量折美元，主动买正卖负。按纽约日归零，首日和最新柱可能不完整。`};
}
function cvd(raw,step,now){
  const a=closed(raw,step,now);check(a.length);let total=0;
  const rows=a.map((k,i)=>{
    const q=num(k[7]),b=num(k[10]);check(Number.isFinite(q)&&b>=0&&b<=q,'买卖额缺失，累计已停止');
    check(!i||k[0]-a[i-1][0]===step,'时间序列有缺口，累计已停止');
    const delta=2*b-q;total+=delta;return [stamp(+k[0]),short(b),short(q-b),short(delta),total];
  });
  return {ts:+a.at(-1)[6],stats:[['累计净额',short(total)],['最新 Δ',rows.at(-1)[3]],['闭线',a.length]],lines:[['CVD · USDT',rows.map(x=>x[4])]],headers:['开始 UTC','主动买','主动卖','Δ','累计'],rows:rows.reverse().map(x=>[...x.slice(0,4),short(x[4])]),note:'Binance 单市场，窗口起点归零。按已收盘 K 线累计主动买额减主动卖额，单位 USDT。'};
}
function candles(metrics,step,now){
  const groups=new Map();for(const r of metrics){const t=Math.floor(r.t/step)*step;if(!groups.has(t))groups.set(t,[]);groups.get(t).push(r)}
  const a=[];for(const [t,g] of groups){
    if(t+step>now||g.length!==step/300000||!g.every((r,i)=>r.t===t+i*300000&&positive(r.oi)))continue;
    const v=g.map(r=>r.oi);a.push({t,o:v[0],h:Math.max(...v),l:Math.min(...v),c:v.at(-1)});
  }
  check(a.length,'没有完整的 5m 持仓采样周期');const tail=a.slice(-72),x=tail.at(-1);
  return {ts:x.t+step-300000,stats:[['收盘 OI',short(x.c)],['柱内变化',short(x.c-x.o)],['完整周期',tail.length]],candles:tail,headers:['开始 UTC','开','高','低','收'],rows:tail.slice().reverse().map(k=>[stamp(k.t),...[k.o,k.h,k.l,k.c].map(short)]),note:'Binance 5m 持仓币量快照聚合 OHLC。跳过缺样和未结束的周期，极值限于已采样时点。'};
}
function liquidation(ks,metrics,step,model,now){
  const byTime=new Map(metrics.map(r=>[r.t,r]));
  const a=closed(ks,step,now).filter(k=>positive(byTime.get(+k[0])?.oiv)&&positive(k[3])&&+k[2]>=+k[3]);
  check(a.length>=3,'持仓与 K 线重叠不足');const ref=+a.at(-1)[4],lo=ref*.75,w=ref*.5/140;
  const grid=Array.from({length:140},(_,i)=>({price:lo+(i+.5)*w,amounts:levs.map(()=>0)}));
  let matched=0,fallback=0;
  for(let i=1;i<a.length;i++){
    const k=a[i],prev=a[i-1],cur=byTime.get(+k[0]);if(k[0]-prev[0]!==step)continue;
    matched++;const change=cur.oiv-byTime.get(+prev[0]).oiv;if(!(change>0))continue;
    const valid=cur.share>=0&&cur.share<=1&&Number.isFinite(cur.share);
    if(model!=='v1'&&!valid)fallback++;
    const share=model==='v1'?(+k[4]>=+prev[4]?.65:.35):valid?Math.min(.95,Math.max(.05,cur.share)):.5;
    levs.forEach((lv,j)=>{
      for(const sign of [-1,1]){
        const factor=1+sign*(1/lv-(model==='v3'?.005:0));
        const left=Math.max(0,Math.floor((k[3]*factor-lo)/w)),right=Math.min(139,Math.floor((k[2]*factor-lo)/w));
        if(right<left)continue;
        const part=change*(sign<0?share:1-share)/(right-left+1);
        for(let b=left;b<=right;b++)grid[b].amounts[j]+=part;
      }
    });
  }
  check(matched,'缺少相邻周期的持仓量');let upper=0,lower=0;
  for(let i=0;i<70;i++){
    const l=grid[69-i],u=grid[70+i];l.total=lower+=sum(l.amounts);u.total=upper-=sum(u.amounts);
  }
  const peak=Math.max(...grid.flatMap(x=>x.amounts));
  return {ts:+a.at(-1)[6],grid,stats:[['基准价',px(ref)],['有效变化',matched+' 组'],['单档峰值',short(peak)]],headers:['估计价格',...levs.map(l=>l+'×'),'情景累计'],rows:grid.slice().reverse().filter(x=>sum(x.amounts)>0).map(x=>[px(x.price),...x.amounts.map(v=>({text:v?short(v):'·',weight:v/(peak||1),up:x.price<ref})),short(x.total)]),note:`Binance 名义 OI 正增量，按每根 K 线高低区间分摊至 ±25% 的 140 档。${model==='v1'?'按涨跌以 65/35 拆分':`按大户持仓拆分，缺比率时均分（${fallback} 根）${model==='v3'?'，维持保证金率假设 0.5%':''}`}。五种杠杆分别假设同一批仓位，累计值会重复计入，仅比较强度。实际强平另列。`};
}
function whales(d,base,ratios){
  const c=d?.coins?.find(x=>x.coin===base||x.coin===base+'-USD');check(c?.holders?.length,'暂无该币种两小时内的 Hyperliquid 快照');
  const rows=['L','S'].map(side=>{
    const a=c.holders.filter(h=>h.s===side&&positive(Math.abs(num(h.sz)))&&positive(h.e)&&positive(h.v));
    const q=sum(a.map(h=>Math.abs(h.sz)));
    return [side==='L'?'多头':'空头',a.length,short(sum(a.map(h=>+h.v))),short(q),px(sum(a.map(h=>Math.abs(h.sz)*h.e))/q)];
  });
  return {ts:+d.generatedAt,stats:[['HL 扫描账户',d.usersScanned],['持仓多空比',ratios[0]],['账户多空比',ratios[1]]],headers:['方向','样本数','价值 $','数量','加权入场价'],rows,note:`Hyperliquid 榜单快照，仅统计已公开的 ${c.holders.length} 个持仓样本。两项多空比来自 Binance 大户统计，缺失显示 —。`};
}
function real(data,inst){
  check(data.code==='0','OKX 暂未提供强平记录');
  const rows=data.data.filter(x=>x.instId===inst).flatMap(x=>x.details||[]).filter(x=>positive(x.ts)&&positive(x.bkPx)&&positive(x.sz)).sort((x,y)=>y.ts-x.ts);
  check(rows.length,'OKX 当前窗口没有该合约的已成交强平记录');
  return {ts:+rows[0].ts,stats:[['明细',rows.length],['多仓',rows.filter(x=>x.posSide==='long').length],['空仓',rows.filter(x=>x.posSide==='short').length]],headers:['UTC','仓位','破产价','张数'],rows:rows.map(x=>[new Date(+x.ts).toISOString().slice(5,19).replace('T',' '),({long:'多仓',short:'空仓'})[x.posSide]||'—',px(+x.bkPx),short(+x.sz)]),note:`OKX ${inst} 已成交强平样本。数量以合约张数展示，破产价并非成交均价。`};
}
const history=new Map();
function book(d,sym,key){
  const t=num(d?.T||d?.E);
  check(Number.isSafeInteger(t)&&t>0&&t<=8640000000000000,'深度快照时间缺失或异常');
  const core=root.OrderFlowCore||(typeof require==='function'?require('./orderflow.js'):null);
  check(core?.bookCoverageLabel,'深度口径不可用，请刷新页面');
  const bp=core.computeOrderbookPressure(d,null,{symbol:sym});
  // 价差过宽时范围内缺测；保留原始大额挂单榜，不拿榜外或范围外档位填补统计。
  check(bp.usable||bp.reason==='outside_band','盘口缺测：深度快照不完整、档位异常或标的不符');
  if(!history.has(sym)){if(history.size>=20)history.delete(history.keys().next().value);history.set(sym,[])}
  const h=history.get(sym);
  check(!h.length||t>=h.at(-1).t,'深度快照时间倒退');
  if(!h.length||t>h.at(-1).t)h.push({t,bp});
  if(h.length>120)h.shift();
  const values=x=>x.usable?[short(x.bidQuote),short(x.askQuote),fmt(x.ratio*100)+'%']:['—','—','—'];
  const latest=key==='depth'?h.at(-1).bp:bp;
  const [b,a,r]=values(latest),label=core.bookCoverageLabel(latest);
  const stats=[['买盘 U',b],['卖盘 U',a],['深度失衡',r]];
  const note=`Binance 永续 · 各最多 500 档。统计取中间价双边共同范围（上限 ±2.5%），范围内无双边挂单时缺测。`;
  const ratioStamp=`统计范围：${label}`;
  if(key==='depth'){
    // 比较原始半径而非四舍五入后的标签，半径变化或缺测即断开。
    let start=h.length;
    while(start&&latest.usable&&h[start-1].bp.actualBandPct===latest.actualBandPct)start--;
    const same=h.slice(start);
    return {ts:t,stats,ratioStamp,lines:same.length?[['买盘',same.map(x=>x.bp.bidQuote)],['卖盘',same.map(x=>x.bp.askQuote)]]:[],
      headers:['UTC','买盘','卖盘','失衡率','统计范围'],rows:h.slice().reverse().map(x=>[new Date(x.t).toISOString().slice(11,19),...values(x.bp),core.bookCoverageLabel(x.bp)]),
      note:note+'本页最多保留 120 次。图仅显示最近连续同半径样本，不同范围的表格行不可直接比较。'};
  }
  const mid=bp.mid;
  const top=[d.bids,d.asks].flatMap((side,i)=>side.map(([p,q])=>({p:+p,v:p*q,i}))).sort((x,y)=>y.v-x.v).slice(0,30);
  return {ts:t,stats,ratioStamp,headers:['盘口','价格','距中间价','挂单 U'],rows:top.map(x=>[x.i?'卖':'买',px(x.p),fmt((x.p/mid-1)*100,4)+'%',{text:short(x.v),weight:x.v/top[0].v,up:!x.i}]),note:note+'下表另按快照全部价位的挂单名义额取前 30，不限统计范围。挂单可撤，无法识别单个账户。'};
}
async function load(sym,key,opts,signal){
  const now=Date.now(),base=sym.replace(/USDT$/,''),pair=encodeURIComponent(sym),step=periods[opts.period];
  const get=url=>root.jget(url,11000,{signal,cache:'no-store'});
  const api=path=>get('https://www.binance.com/fapi/v1/'+path);
  const stats=(path,p,n)=>get(`https://fapi.binance.com/futures/data/${path}?symbol=${pair}&period=${p}&limit=${n}`);
  const spot=()=>get(`https://data-api.binance.vision/api/v3/klines?symbol=${pair}&interval=${opts.period}&limit=100`);
  check(/^[A-Z0-9]+USDT$/.test(sym),'请选择 USDT 交易对');
  if(key==='premium'){
    const [cb,bn]=await Promise.all([get(`https://api.exchange.coinbase.com/products/${base}-USD/candles?granularity=${step/1000}`),spot()]);return premium(cb,bn,step,now);
  }
  if(key==='spot'||key==='future')return cvd(await (key==='spot'?spot():api(`klines?symbol=${pair}&interval=${opts.period}&limit=100`)),step,now);
  if(key==='tide'){
    check(['BTC','ETH'].includes(base),'Deribit 币本位期权潮汐支持 BTC、ETH，请切换币种');
    let end=now,partial=false;const all=[];
    for(let i=0;i<20;i++){
      const path=`https://www.deribit.com/api/v2/public/get_last_trades_by_currency_and_time?currency=${base}&kind=option&start_timestamp=${now-86400000}&end_timestamp=${end}&count=1000&sorting=desc`;
      const page=await get(path).catch(e=>{if(!all.length||signal.aborted)throw e;return null});
      if(!page?.result?.trades){partial=true;break}
      const {trades,has_more}=page.result;all.push(...trades);partial=!!has_more;
      if(!has_more||!trades.length)break;
      const cursor=Math.min(...trades.map(x=>+x.timestamp));if(!(cursor<end))break;
      end=cursor;
    }
    const r=tide(all,step,base,now);if(partial)r.note='取样不完整，按已收到的成交累计。'+r.note;return r;
  }
  if(key==='real')return real(await get(`https://www.okx.com/api/v5/public/liquidation-orders?instType=SWAP&uly=${base}-USDT&state=filled&limit=100`),base+'-USDT-SWAP');
  if(key==='whales'){
    const snapshot=async()=>{
      const local=await root.whaleEnsureQuiet();if(local)return local;
      const latest=await get('https://raw.githubusercontent.com/Alchemyoo/oi-radar/data/hl-whale-cache.json');
      const age=Date.now()-num(latest.generatedAt);return age>=0&&age<=7200000?latest:null;
    };
    const [d,pos,acc]=await Promise.all([snapshot(),...['topLongShortPositionRatio','topLongShortAccountRatio'].map(p=>stats(p,'1h',1).then(a=>a.at(-1)).catch(()=>null))]);
    let pairData=null;
    if(positive(pos?.timestamp)&&+pos.timestamp===num(acc?.timestamp)&&now>=pos.timestamp&&now-pos.timestamp<7200000&&positive(pos.longShortRatio)&&positive(acc.longShortRatio)){
      pairData={label:'1h',t:+pos.timestamp,values:[+pos.longShortRatio,+acc.longShortRatio]};
    }else if(typeof fetchDay==='function'){
      for(let i=1;i<=3&&!signal.aborted;i++){
        const rows=await fetchDay(sym,new Date(now-i*86400000).toISOString().slice(0,10)).catch(()=>[]);
        const x=rows.slice().reverse().find(r=>positive(r.pos)&&positive(r.top)&&r.t<=now&&now-r.t<3*86400000);
        if(x){pairData={label:'归档 5m',t:x.t,values:[+x.pos,+x.top]};break}
      }
    }
    const r=whales(d,base,pairData?pairData.values.map(x=>fmt(x,4)):['—','—']);
    if(pairData)r.ratioStamp=`Binance 大户双比率 · ${pairData.label} · ${stamp(pairData.t)} UTC`;
    return r;
  }
  if(key==='orders'||key==='depth')return book(await api(`depth?symbol=${pair}&limit=500`),sym,key);
  const map=key==='map',[p,n]=map?windows[opts.range]:['5m',500],ms=periods[p];
  let metrics,archive=false;
  try{
    const [oi,ratios]=await Promise.all([stats('openInterestHist',p,n),map&&opts.model!=='v1'?stats('topLongShortPositionRatio',p,n).catch(()=>[]):[]]);
    const shares=new Map(ratios.map(x=>[+x.timestamp,num(x.longAccount)]));
    metrics=oi.map(x=>({t:num(x.timestamp),oi:num(x.sumOpenInterest),oiv:num(x.sumOpenInterestValue),share:shares.get(+x.timestamp)})).filter(x=>positive(x.t)&&x.t<=now).sort((a,b)=>a.t-b.t);
    check(metrics.length>=3&&now-metrics.at(-1).t<ms*3);
  }catch(e){
    if(signal.aborted)throw e;
    archive=true;const days=Math.ceil(n*ms/86400000);let rows=[];
    // Use the most recent published UTC days, independent of the detail date picker.
    if(typeof fetchDay==='function'){
      for(let i=1;i<=days+2&&!signal.aborted;){
        const count=Math.min(3,days+3-i,days-Math.floor(rows.length/288));
        const chunk=await Promise.all(Array.from({length:count},(_,j)=>fetchDay(sym,new Date(now-(i+j)*86400000).toISOString().slice(0,10)).catch(()=>[])));
        i+=count;rows.push(...chunk.flat());if(rows.length>=days*288)break;
      }
    }
    metrics=rows.filter(x=>x.t%ms===0&&x.t<=now).sort((a,b)=>a.t-b.t).slice(-n).map(x=>({...x,share:positive(x.pos)?x.pos/(1+x.pos):NaN}));
    check(metrics.length>=3,'币安持仓接口和归档均未返回足够数据');
  }
  let r;
  if(map){
    const end=Math.min(now,metrics.at(-1).t+ms-1);
    const kl=await api(`klines?symbol=${pair}&interval=${p}&limit=${n}&endTime=${end}`);
    r=liquidation(kl,metrics,ms,opts.model,now);
  }else r=candles(metrics,step,now);
  r.archive=archive;
  r.note=`${archive?'历史归档':'公开接口'} · ${stamp(metrics[0].t)} 至 ${stamp(metrics.at(-1).t)} UTC。`+r.note;
  return r;
}
const esc=x=>String(x??'—').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
function chart(r){
  const colors=['#60c7ff','#ff8877','#e2bb52','#c69bfa','#54d4a1'];
  const series=r.grid?levs.map((l,i)=>[l+'×',r.grid.map(x=>x.amounts[i])]):r.lines||[];
  if(!series.length&&!r.candles)return '';
  const values=r.candles?r.candles.flatMap(x=>[x.l,x.h]):series.flatMap(x=>x[1]);
  const lo=Math.min(...values),hi=Math.max(...values),y=v=>hi===lo?85:155-140*(v-lo)/(hi-lo);
  let s=[15,85,155].map(v=>`<path d="M0 ${v}H600" stroke="#29364d"/>`).join('');
  if(lo<0&&hi>0)s+=`<path d="M0 ${y(0)}H600" stroke="#758198" stroke-dasharray="4 4"/>`;
  if(r.grid)s+='<path d="M300 0V170" stroke="#c8d4ed" stroke-dasharray="3 4"/>';
  if(r.candles){const w=600/r.candles.length;r.candles.forEach((b,i)=>{
    const x=(i+.5)*w,c=b.c>=b.o?'#2ebd85':'#f6465d';s+=`<path stroke="${c}" d="M${x} ${y(b.h)}V${y(b.l)}"/><rect x="${x-w*.32}" width="${w*.64}" y="${Math.min(y(b.c),y(b.o))}" height="${Math.max(1,Math.abs(y(b.c)-y(b.o)))}" fill="${c}"/>`;
  })}else series.forEach(([,a],j)=>{const points=a.map((v,i)=>`${a.length===1?300:600*i/(a.length-1)},${y(v)}`);s+=`<polyline fill="none" stroke="${colors[j]}" stroke-width="2" points="${points.join(' ')}"/><circle cx="${a.length===1?300:598}" cy="${y(a.at(-1))}" r="3" fill="${colors[j]}"/>`});
  return `<div class="mbLegend">${series.map(([n],i)=>`<span style="color:${colors[i]}">${esc(n)}</span>`).join('')}<span>${short(lo)} – ${short(hi)}</span></div><svg role="img" aria-label="${r.grid?'分档清算强度':r.candles?'持仓量 K 线':'指标走势'}" viewBox="0 0 600 170" preserveAspectRatio="none">${s}</svg><div class="mbLegend">${r.grid?`${px(r.grid[0].price)}　·　虚线为基准价　·　${px(r.grid.at(-1).price)}`:'早 → 晚 · 按有数据的采样点排列'}</div>`;
}
function render(r){
  const td=x=>typeof x==='object'&&x?`<td style="background:rgba(${x.up?'46,189,133':'246,70,93'},${.6*x.weight})">${esc(x.text)}</td>`:`<td>${esc(x)}</td>`;
  return `${r.ratioStamp?`<p style="color:var(--acc)">${esc(r.ratioStamp)}</p>`:''}<div class="mbStats">${r.stats.map(([k,v])=>`<div>${esc(k)}<b>${esc(v)}</b></div>`).join('')}</div>${chart(r)}<p class="mut">${esc(r.note)}</p><div class="tblwrap"><table class="tbl"><thead><tr>${r.headers.map(v=>`<th>${esc(v)}</th>`).join('')}</tr></thead><tbody>${r.rows.map(a=>`<tr>${a.map(td).join('')}</tr>`).join('')}</tbody></table>${r.rows.length?'':'<p>窗口内暂无符合条件的样本</p>'}</div>`;
}
function mount(){
  const panel=document.getElementById('mbStudies');if(!panel)return;
  const el=s=>panel.querySelector(s),status=el('summary span'),body=el('.fold-body');
  let ctrl,timer,sym='',key='future';
  body.innerHTML=`<div class="mbTabs">${Object.entries(titles).map(([k,n])=>`<button type="button" data-study="${k}">${n}</button>`).join('')}</div>
    <div class="row" style="flex-wrap:wrap;gap:6px"><select aria-label="周期" id="mbPeriod"><option>1m</option><option>5m</option><option selected>15m</option><option>1h</option><option>4h</option></select>
    <select aria-label="回溯" id="mbRange"><option>1d</option><option>7d</option><option>30d</option></select>
    <select aria-label="清算模型" id="mbModel"><option value="v1">V1 涨跌</option><option value="v2">V2 大户</option><option value="v3">V3 维持保证金</option></select>
    <button type="button" class="btn mini" id="mbRefresh">刷新</button><span class="mut" id="mbDate"></span></div><div id="mbResult" aria-live="polite"></div>`;
  const period=el('#mbPeriod'),range=el('#mbRange'),model=el('#mbModel'),out=el('#mbResult'),date=el('#mbDate');
  function stop(){clearTimeout(timer);ctrl?.abort()}
  async function update(auto=false){
    stop();if(!panel.open||!sym||document.hidden||!panel.closest('.view.on'))return;
    const polling=['orders','depth'].includes(key);
    const ac=ctrl=new AbortController();const current=()=>ctrl===ac&&!ac.signal.aborted;
    for(const b of panel.querySelectorAll('[data-study]'))b.setAttribute('aria-pressed',b.dataset.study===key);
    period.hidden=!['spot','future','premium','tide','oi'].includes(key);
    for(const o of period.options)o.disabled=(key==='oi'&&['1m','5m'].includes(o.value))||(['premium','tide'].includes(key)&&o.value==='4h');
    if(period.selectedOptions[0].disabled)period.value='15m';
    range.hidden=model.hidden=key!=='map';status.textContent=sym+' · '+titles[key];
    if(!auto){out.textContent='正在获取公开数据…';date.textContent=''}
    try{
      const result=await load(sym,key,{period:period.value,range:range.value,model:model.value},ac.signal);
      if(!current())return;
      date.textContent=(result.archive?'归档 · ':'')+stamp(result.ts)+' UTC'+(polling?' · 每 15 秒刷新':'');
      date.style.color=result.archive?'var(--acc)':'';out.innerHTML=render(result);
      if(polling)timer=setTimeout(()=>update(true),15000);
    }catch(e){if(current()){date.textContent='';out.textContent='暂无数据 · '+(e.status===429?'接口限频，请稍后刷新':e.message)+'。'}}
  }
  function sync(s){if(sym===s)return;stop();sym=s;out.textContent=date.textContent='';status.textContent=sym+' · 展开查看';update()}
  panel.addEventListener('click',e=>{const b=e.target.closest('[data-study]');if(b){key=b.dataset.study;update()}});
  el('#mbRefresh').onclick=()=>update();body.onchange=()=>update();panel.ontoggle=()=>update();
  document.addEventListener('visibilitychange',()=>update());
  new MutationObserver(()=>update()).observe(panel.closest('.view'),{attributes:true,attributeFilter:['class']});
  root.MbStudies={sync};sync(document.getElementById('dtSym').value);
  if(location.hash==='#mb'&&typeof jumpSym==='function'){
    jumpSym('BTCUSDT');panel.open=true;requestAnimationFrame(()=>panel.scrollIntoView({block:'start'}));
  }
}
if(typeof module==='object'&&module.exports)module.exports={premium,tide,cvd,candles,liquidation,whales,real,book,load,render};
else if(typeof document!=='undefined')mount();
})(globalThis);
