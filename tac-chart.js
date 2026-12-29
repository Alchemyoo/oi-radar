/* OI 雷达 · 交互式图表层（TradingView Lightweight Charts v5，Apache-2.0）
   - 懒加载：仅在首次需要画图时注入 vendor/lightweight-charts.standalone.production.js（约 60KB gzip）
   - 加载失败/离线时 render* 返回 false，调用方继续走原有手绘 canvas，功能不降级
   - 纯数据建模函数（tacticalModel / oiModel / cgModel）无 DOM 依赖，可在 node 中单测 */
(function(root,factory){
  'use strict';
  const api=factory(root);
  if(typeof module==='object'&&module.exports)module.exports=api;
  else root.TacChart=api;
})(typeof globalThis!=='undefined'?globalThis:this,function(root){
  'use strict';
  const LIB='vendor/lightweight-charts.standalone.production.js?v=5.3.0';
  const COL={up:'#2ebd85',down:'#f6465d',bg:'#0d121c',grid:'rgba(35,44,63,.55)',axis:'rgba(35,44,63,.9)',txt:'#8b94a9'};
  const DAY_VIS=135;

  /* ---------------- 纯函数：格式与建模 ---------------- */
  const fin=v=>typeof v==='number'&&Number.isFinite(v);
  const toSec=ms=>Math.floor(ms/1000);
  function pxPrecision(p){
    if(!(p>0))return 2;
    if(p>=1000)return 2;
    if(p>=1)return 4;
    return Math.min(10,Math.ceil(-Math.log10(p))+3);
  }
  function defaultFmt(v){
    if(!fin(v))return '—';
    if(Math.abs(v)>=1000)return v.toLocaleString('en-US',{maximumFractionDigits:2});
    if(Math.abs(v)>=1)return v.toFixed(3);
    return String(+v.toPrecision(4));
  }
  /* 指标数组 → 折线数据：无效值输出 whitespace（只有 time），保持与 K 线时间轴对齐 */
  function lineData(times,vals){
    const out=new Array(times.length);
    for(let i=0;i<times.length;i++){const v=vals[i];out[i]=(fin(v)&&v>0)?{time:times[i],value:v}:{time:times[i]}}
    return out;
  }
  function resolveCore(){
    return (typeof SmcCore!=='undefined'&&SmcCore)?SmcCore:(root&&root.SmcCore?root.SmcCore:null);
  }
  function rollingVwap(bars,win){
    const core=resolveCore();
    if(core&&typeof core.rollingVwap==='function')return core.rollingVwap(bars,win);
    const out=new Array(bars.length).fill(null);let pv=0,vv=0;
    for(let i=0;i<bars.length;i++){
      const b=bars[i],v=b.v>0?b.v:0;pv+=(b.h+b.l+b.c)/3*v;vv+=v;
      if(i>=win){const o=bars[i-win],ov=o.v>0?o.v:0;pv-=(o.h+o.l+o.c)/3*ov;vv-=ov}
      if(i>=4&&vv>0)out[i]=pv/vv;
    }
    return out;
  }
  function sma(vals,n){
    const core=resolveCore();
    if(core&&typeof core.sma==='function')return core.sma(vals,n);
    const out=new Array(vals.length).fill(null);let s=0;
    for(let i=0;i<vals.length;i++){s+=vals[i];if(i>=n)s-=vals[i-n];if(i>=n-1)out[i]=s/n}
    return out;
  }

  function resolveOrderFlow(){
    return (typeof OrderFlowCore!=='undefined'&&OrderFlowCore)?OrderFlowCore:(root&&root.OrderFlowCore?root.OrderFlowCore:null);
  }
  function hexAlpha(hex,alpha){
    const h=String(hex||'').replace('#','');
    if(h.length!==6)return hex;
    const r=parseInt(h.slice(0,2),16),g=parseInt(h.slice(2,4),16),b=parseInt(h.slice(4,6),16);
    return `rgba(${r},${g},${b},${alpha})`;
  }

  function fmtShortUsd(v){
    if(!fin(v))return '—';
    const sign=v<0?'-':(v>0?'+':''),a=Math.abs(v);
    if(a>=1e9)return sign+'$'+(a/1e9).toFixed(2)+'B';
    if(a>=1e6)return sign+'$'+(a/1e6).toFixed(2)+'M';
    if(a>=1e3)return sign+'$'+(a/1e3).toFixed(1)+'K';
    return sign+'$'+a.toFixed(0);
  }

  /* 实战 K 线建模：与原 canvas 版保持同一口径（近端 ±12% 过滤、OB/FVG 取最近 4 个、VWAP 窗口按周期） */
  function tacticalModel(st){
    const bars=Array.isArray(st&&st.bars)?st.bars:[];
    const n=bars.length;
    if(n<5)return null;
    const layers=st.layers||{},fmt=st.fmtPx||defaultFmt;
    const last=bars[n-1].c,nearLim=last*0.12,lo=last-nearLim,hi=last+nearLim;
    const near=p=>fin(p)&&p>0&&Math.abs(p-last)<=nearLim;
    const times=bars.map(b=>toSec(b.t));
    const candles=bars.map((b,i)=>({time:times[i],open:b.o,high:b.h,low:b.l,close:b.c}));
    const volume=bars.map((b,i)=>({time:times[i],value:b.v>0?b.v:0,color:b.c>=b.o?'rgba(46,189,133,.32)':'rgba(246,70,93,.32)'}));
    const lines={},cloud=[],bands=[],timeZones=[],markers=[],zones=[],priceLines=[],levels=[],hud=[],pins=[];
    const rs=st.rs;
    if(layers.rs&&rs&&Array.isArray(rs.e200)&&rs.e200.length===n){
      const band=k=>rs.e200.map((m,i)=>rs.sigma[i]>0?m+k*rs.sigma[i]:null);
      lines.e200=lineData(times,rs.e200);
      lines.s1u=lineData(times,band(1));lines.s1d=lineData(times,band(-1));
      lines.s2u=lineData(times,band(2));lines.s2d=lineData(times,band(-2));
      lines.poc=lineData(times,rs.poc4h);
      lines.chan=bars.map((b,i)=>{
        const up=rs.chanDir[i]===1,v=up?rs.chanLo[i]:rs.chanHi[i];
        return (fin(v)&&v>0)?{time:times[i],value:v,color:up?'rgba(34,211,238,.85)':'rgba(244,63,94,.85)'}:{time:times[i]};
      });
      /* 吊灯变色云带：同方向连续区间 → 收盘价与止损线之间填充 */
      let seg=null;
      for(let i=0;i<n;i++){
        const dir=rs.chanDir[i],stop=dir===1?rs.chanLo[i]:rs.chanHi[i];
        if(!seg||seg.dir!==dir){if(seg&&seg.pts.length>=2)cloud.push(seg);seg={dir,pts:[]}}
        if(fin(stop)&&stop>0)seg.pts.push({time:times[i],c:bars[i].c,stop});
        if(i>0&&rs.chanDir[i]!==rs.chanDir[i-1]){
          const flUp=rs.chanDir[i]===1;
          markers.push({time:times[i],position:flUp?'belowBar':'aboveBar',color:flUp?'#22d3ee':'#fb7185',shape:flUp?'arrowUp':'arrowDown',text:flUp?'多':'空'});
        }
      }
      if(seg&&seg.pts.length>=2)cloud.push(seg);
      const isChop=rs.state==='chop';
      hud.push({text:`震荡趋势切换 · ${isChop?'震荡(靠波动轨)':('趋势(吊灯'+(rs.chanDirNow===1?'多':'空')+')')}`,color:isChop?'#fbbf24':(rs.chanDirNow===1?'#22d3ee':'#fb7185'),bold:true});
      if(fin(rs.zNow)&&fin(rs.mNow))hud.push({text:`现价 ${rs.zNow>=0?'+':''}${rs.zNow.toFixed(2)}σ · EMA200 ${fmt(rs.mNow)}${fin(rs.volRatio)?' · 量'+rs.volRatio.toFixed(2)+'x':''}`,color:'#cbd5e1'});
      hud.push({text:`上4H POC ${rs.pocNow?fmt(rs.pocNow)+(fin(rs.pocZ)?' ('+(rs.pocZ>=0?'+':'')+rs.pocZ.toFixed(2)+'σ)':''):'—'}`,color:'#cbd5e1'});
      hud.push({text:isChop?(rs.slopeDir<0?'中继震荡：仅做空 (-1σ→-2σ)':'中继震荡：仅做多 (+1σ→+2σ)'):(rs.chanDirNow===1?'吊灯多头：0.80R平72%推保本':'吊灯空头：0.80R平72%推保本'),color:rs.slopeDir<0?'#fca5a5':'#86efac'});
    }
    if(layers.vwap&&n>=10){
      const win=st.tf==='15m'?96:(st.tf==='1h'?24:12);
      lines.vwap=lineData(times,rollingVwap(bars,win));
      const core=resolveCore();
      if(core&&typeof core.anchoredVwap==='function'){
        const av=core.anchoredVwap(bars,6);
        lines.avwapBull=lineData(times,av.bull);
        lines.avwapBear=lineData(times,av.bear);
        const bNow=av.bull[n-1],sNow=av.bear[n-1];
        if(core.volumeProfile&&n>=24){
          const vp=core.volumeProfile(bars,n-1,{win:Math.min(72,n),bins:24});
          if(vp&&vp.poc>0){
            if(near(vp.poc)){priceLines.push({price:vp.poc,color:'#f59e0b',title:'72柱POC',style:2,width:1});levels.push(vp.poc)}
            if(near(vp.vah)){priceLines.push({price:vp.vah,color:'rgba(246,70,93,.72)',title:'VAH',style:1,width:1});levels.push(vp.vah)}
            if(near(vp.val)){priceLines.push({price:vp.val,color:'rgba(46,189,133,.72)',title:'VAL',style:1,width:1});levels.push(vp.val)}
            hud.push({text:`锚定AVWAP 多${fin(bNow)?fmt(bNow):'—'} / 空${fin(sNow)?fmt(sNow):'—'} · 72柱POC ${fmt(vp.poc)}`,color:'#6ee7b7'});
          }
        }
      }
    }
    const smc=st.smcRes;
    if(layers.smc&&smc){
      const zs=[...(smc.obs||[]).filter(o=>o.state!==2).slice(-4).map(o=>({...o,kind:'OB'})),
                ...(smc.fvgs||[]).filter(f=>f.state===0).slice(-4).map(f=>({...f,kind:'FVG'}))];
      for(const z of zs){
        if(!fin(z.top)||!fin(z.bottom)||!near((z.top+z.bottom)/2))continue;
        const a=z.kind==='OB'?.16:.09;
        zones.push({top:Math.max(z.top,z.bottom),bottom:Math.min(z.top,z.bottom),kind:z.kind,dir:z.dir,color:z.dir===1?`rgba(46,189,133,${a})`:`rgba(246,70,93,${a})`});
      }
      const b0=(smc.bsl||[])[0],s0=(smc.ssl||[])[0];
      if(b0&&near(b0.price))priceLines.push({price:b0.price,color:'#f6465d',title:'BSL',style:2,width:1});
      if(s0&&near(s0.price))priceLines.push({price:s0.price,color:'#2ebd85',title:'SSL',style:2,width:1});
    }
    const gx=st.gx;
    if(layers.gex){
      if(gx){
        const expTag=gx.expiry&&gx.expiry!=='ALL'?`(${gx.expiry})`:'';
        const seenGxPx=[];
        const samePx=(a,b)=>fin(a)&&fin(b)&&Math.abs(a-b)<=Math.max(1e-9,Math.abs(b)*1e-4);
        [['GEX支撑','支撑',gx.pw,'#f6465d',2],['HVL零Γ','HVL',gx.hvl,'#fbbf24',2],['GEX压力','压力',gx.cw,'#2ebd85',2],
         ['Max Pain','MP',gx.maxPain,'#60a5fa',2],['25D上行','25D↑',gx.sell25,'#38bdf8',1],['25D下行','25D↓',gx.buy25,'#a78bfa',1],
         ['正Γ磁吸','+Γ',gx.maxPosGex,'#5e8ee6',2],['负Γ加速','-Γ',gx.maxNegGex,'#b28dcc',2]].forEach(([title,short,p,color,style])=>{
          if(!(fin(p)&&p>0))return;
          if(seenGxPx.some(x=>samePx(x,p)))return;
          seenGxPx.push(p);
          if(near(p)){priceLines.push({price:p,color,title,style,width:1});levels.push(p)}
          else pins.push({text:`${p>last?'▲':'▼'} ${short} $${fmt(p)}`,color});
        });
        const ivPart=fin(gx.atmIv)?` · IV ${gx.atmIv.toFixed(1)}%`:'';
        const slopePart=fin(gx.termSlopePct)?(gx.termSlopePct<0?` · 倒挂${gx.termSlopePct.toFixed(1)}%`:` · 升水+${gx.termSlopePct.toFixed(1)}%`):'';
        if(fin(gx.netGex))hud.push({text:`期权GEX${expTag}:${gx.netGex>=0?'+Γ':'-Γ'}${gx.netGex.toFixed(1)}M · 撑${fmt(gx.pw)} · 压${fmt(gx.cw)}${gx.hvl?' · HVL'+fmt(gx.hvl):''}${gx.maxPain?' · MP'+fmt(gx.maxPain):''}${ivPart}${slopePart}`,color:gx.netGex>=0?'#65e4b0':'#fda4af'});
      }else if(!st.gxReady)hud.push({text:'期权GEX：正在读取期权快照…',color:'#94a3b8'});
      else hud.push({text:`期权GEX：${st.isPreIpo?'未上市 Pre-IPO 无公开期权链':'该合约暂无公开上市期权链'}`,color:'#fbbf24'});
    }
    /* 历史色带只按 K 线主动成交推断；盘口仅是一张快照，单独显示。 */
    const ofCore=resolveOrderFlow();
    if(layers.pressure&&ofCore&&typeof ofCore.computePressure==='function'){
      const pSec=st.tf==='4h'?14400:(st.tf==='1h'?3600:(st.tf==='5m'?300:900));
      const samples=ofCore.pressureSamplesFromKlines(bars,Date.now());
      const pRes=ofCore.computePressure(samples,pSec);
      let curBand=null;
      for(let i=0;i<pRes.length;i++){
        const pr=pRes[i];
        if(!pr||pr.state!=='band'||!fin(pr.lower)||!fin(pr.upper)){
          if(curBand&&curBand.pts.length>=2)bands.push(curBand);
          curBand=null;continue;
        }
        const key=`${pr.side}|${pr.tier}`;
        if(!curBand||curBand.key!==key||pr.ts-curBand.pts.at(-1).time!==pSec){
          if(curBand&&curBand.pts.length>=2)bands.push(curBand);
          curBand={key,source:'kline',side:pr.side,tier:pr.tier,color:hexAlpha(pr.color,0.11+pr.tier*0.04),pts:[]};
        }
        curBand.pts.push({time:pr.ts,lower:pr.lower,upper:pr.upper});
      }
      if(curBand&&curBand.pts.length>=2)bands.push(curBand);
      const bp=st.ofPlus?.sym&&st.sym&&st.ofPlus.sym!==st.sym?null:st.ofPlus?.bookPressure;
      const pressureColor=x=>x?.side==='bid'?'#86efac':x?.side==='ask'?'#f0abfc':'#94a3b8';
      hud.push({text:ofCore.bookPressureLabel?.(bp)||'盘口缺测',color:pressureColor(bp?.usable?bp:null)});
      // 最新闭线未达阈值或缺测时，不把较早一次命中当作当前信号。
      const lastP=pRes.at(-1);
      const signal=lastP?.state==='band'?`${lastP.side==='bid'?'主买':'主卖'}${lastP.tier}档 r=${lastP.ratio.toFixed(2)}`:
        (fin(lastP?.ratio)?'无压力带':'缺测');
      hud.push({text:`色带：K线主动成交推断 · 最新${signal}`,color:pressureColor(lastP)});
    }
    /* Megaboard 逐笔完全吸收 L() 带 / 大单延展带 / 六周期关键位 */
    if(layers.oflow&&ofCore&&st.ofPlus){
      const op=st.ofPlus,tFirst=times[0],tLast=times[n-1];
      const kl=op.keyLevels;
      if(kl){
        const va=kl.valueArea;
        if(va){
          if(near(va.poc)){priceLines.push({price:va.poc,color:'#39c5cf',title:'今日POC',style:2,width:1});levels.push(va.poc)}
          if(near(va.vah)){priceLines.push({price:va.vah,color:'rgba(57,197,207,.65)',title:'今日VAH',style:1,width:1});levels.push(va.vah)}
          if(near(va.val)){priceLines.push({price:va.val,color:'rgba(57,197,207,.65)',title:'今日VAL',style:1,width:1});levels.push(va.val)}
        }
        const td=(kl.periods||[]).find(p=>p.plotId==='today')?.ohlc;
        const pd=(kl.periods||[]).find(p=>p.plotId==='prevDay')?.ohlc;
        if(td&&near(td.open))priceLines.push({price:td.open,color:'#d29922',title:'今日开盘',style:2,width:1});
        if(pd){
          if(near(pd.high))priceLines.push({price:pd.high,color:'#8b949e',title:'前高',style:1,width:1});
          if(near(pd.low))priceLines.push({price:pd.low,color:'#8b949e',title:'前低',style:1,width:1});
        }
      }
      if(Array.isArray(op.trades)&&op.trades.length){
        const absRes=ofCore.analyzeAbsorption(op.trades,bars,{tier:'auto',density:'medium',tick:op.tick,asOfMs:op.fetchedAt});
        for(const s of (absRes.kept||[]).slice(-6)){
          const t0=Math.max(tFirst,toSec(s.ts_ms)),t1=Math.min(tLast,toSec(s.resolved_ms||s.ts_end_ms));
          timeZones.push({fromTime:t0,toTime:Math.max(t0,t1),top:s.high,bottom:s.low,color:s.isLong?'rgba(88,166,255,.22)':'rgba(240,136,62,.22)'});
          if(t0>=tFirst&&t0<=tLast){
            markers.push({time:t0,position:s.isLong?'belowBar':'aboveBar',color:s.isLong?'#58a6ff':'#f0883e',shape:s.isLong?'arrowUp':'arrowDown',text:s.isLong?'吸收多':'吸收空'});
          }
        }
        const bigs=ofCore.aggregateBigTrades(op.trades,{minUsd:Math.max(50000,Math.round((absRes.threshold||100000)*0.35)),tick:op.tick,bars,topN:6});
        for(const bt of bigs){
          const t0=Math.max(tFirst,toSec(bt.fromMs)),t1=Math.min(tLast,toSec(bt.resolvedMs||bt.toMs));
          timeZones.push({fromTime:t0,toTime:Math.max(t0,t1),top:bt.pxHi,bottom:bt.pxLo,color:bt.side===1?'rgba(38,198,218,.18)':'rgba(255,152,0,.18)'});
        }
      }
    }
    const wh=st.wh;
    if(wh&&layers.wh!==false){
      [['HL多均价','HL多均',wh.avgLongPx,'#2ebd85',2],['HL空均价','HL空均',wh.avgShortPx,'#f6465d',2],
       ['HL多强平','HL多爆',wh.nearLongPx,'#a78bfa',1],['HL空强平','HL空爆',wh.nearShortPx,'#c084fc',1]].forEach(([title,short,p,color,style])=>{
        if(!(fin(p)&&p>0))return;
        if(near(p)){priceLines.push({price:p,color,title,style,width:1});if(title.includes('均价'))levels.push(p)}
        else if(title.includes('均价'))pins.push({text:`${p>last?'▲':'▼'} ${short} $${fmt(p)}`,color});
      });
      if(layers.wh===true&&(fin(wh.avgLongPx)||fin(wh.avgShortPx))){
        const rb4=wh.rebalance?.['4h']||wh.rebalance?.['1h'];
        const rbTxt=rb4&&fin(rb4.netDelta)?` · ${wh.rebalance?.['4h']?'4h':'1h'}净调仓${fmtShortUsd(rb4.netDelta)}`:'';
        hud.push({text:`HL巨鲸：多均${fin(wh.avgLongPx)?fmt(wh.avgLongPx):'—'} / 空均${fin(wh.avgShortPx)?fmt(wh.avgShortPx):'—'}${rbTxt}`,color:'#c4b5fd'});
      }
    }
    /* 联动 CVD / 主动净量副图数据：严格按真实 tbq 计（缺失留白绝不补 0 伪造卖盘） */
    let cvd=null;
    if(layers.cvd){
      const cvdLine=new Array(n),deltaHist=new Array(n);
      let cum=0,validCount=0,lastDelta=null,lastCvd=null;
      for(let i=0;i<n;i++){
        const b=bars[i];
        const ok=fin(b.tbq)&&fin(b.q)&&b.q>0&&b.tbq>=0&&b.tbq<=b.q;
        if(ok){
          const d=2*b.tbq-b.q;
          cum+=d;validCount++;lastDelta=d;lastCvd=cum;
          cvdLine[i]={time:times[i],value:cum};
          deltaHist[i]={time:times[i],value:d,color:d>=0?'rgba(46,189,133,.50)':'rgba(246,70,93,.50)'};
        }else{
          cvdLine[i]={time:times[i]};
          deltaHist[i]={time:times[i]};
        }
      }
      cvd={hasData:validCount>=3,line:cvdLine,delta:deltaHist,lastCvd,lastDelta,validCount};
    }
    const rk=st.rk;
    if(layers.rk&&rk&&rk.validSide&&st.riskSym===st.sym){
      [['入场',rk.en,'#f0b90b'],['止损',rk.sl,'#f6465d'],['TP1',rk.tp,'#2ebd85'],['TP2',+st.tp2||0,'#34d399']].forEach(([title,p,color])=>{
        if(!(fin(p)&&p>0))return;
        priceLines.push({price:p,color,title,style:2,width:1});
        if(near(p))levels.push(p);
      });
    }
    /* V2：叠加币安 !forceOrder@arr 实时强平气泡标记，按时间升序合并 */
    if(layers.liq&&Array.isArray(st.liqMarkers)&&st.liqMarkers.length){
      for(const lm of st.liqMarkers)if(lm&&fin(lm.time))markers.push(lm);
    }
    if(markers.length)markers.sort((a,b)=>a.time-b.time);
    return {n,last,lo,hi,precision:pxPrecision(last),candles,volume,lines,cloud,bands,timeZones,markers,zones,priceLines,levels,hud,pins,cvd};
  }

  /* OI × 价格双轴：day 用 'YYYY-MM-DD' 业务日，5m 用秒级时间戳 */
  function oiModel(st){
    const data=Array.isArray(st&&st.data)?st.data:[];
    if(data.length<2)return null;
    const oi=[],px=[];
    for(const d of data){
      const time=st.res==='day'?d.d:toSec(d.t);
      const v=d[st.oiKey],p=st.priceOf?st.priceOf(d):null;
      oi.push(fin(v)?{time,value:v}:{time});
      px.push(fin(p)&&p>0?{time,value:p}:{time});
    }
    if(!oi.some(x=>'value' in x)||!px.some(x=>'value' in x))return null;
    const lastPx=[...px].reverse().find(x=>'value' in x)?.value;
    /* 柱体基线设在最小 OI 下方，避免从 0 起算时变化被压扁（与原 canvas 版相对坐标一致） */
    const ov=oi.filter(x=>'value' in x).map(x=>x.value),mn=Math.min(...ov),mx=Math.max(...ov);
    const base=Math.max(0,mn-(mx-mn||mn*0.05)*0.15);
    return {oi,px,base,precision:pxPrecision(lastPx)};
  }

  /* 清算页现货 K 线：MA20 + Coinglass 关键价位线（与原版同口径：±12% 内） */
  function cgModel(st){
    const rows=Array.isArray(st&&st.rows)?st.rows:[];
    if(!rows.length)return null;
    const times=rows.map(r=>toSec(r.t)),last=rows[rows.length-1].c;
    const candles=rows.map((r,i)=>({time:times[i],open:r.o,high:r.h,low:r.l,close:r.c}));
    const ma=st.ma&&rows.length>21?lineData(times,sma(rows.map(r=>r.c),20)):null;
    const priceLines=[],levels=[];
    for(const lv of (st.levels||[])){
      const p=lv.price;
      if(!(fin(p)&&p>0)||Math.abs(p-last)/last>0.12)continue;
      priceLines.push({price:p,color:lv.color||(p>=last?COL.down:COL.up),title:lv.title||'',style:2,width:1});
      levels.push(p);
    }
    return {candles,ma,priceLines,levels,last,precision:pxPrecision(last)};
  }

  /* ---------------- 懒加载（支持瞬时网络失败后自动重置并按需重试） ---------------- */
  let loadState='idle',loadPromise=null,lastFailAt=0;const waiters=new Set();
  function ensure(){
    if(root.LightweightCharts){loadState='ready';return Promise.resolve(root.LightweightCharts)}
    if(loadPromise)return loadPromise;
    if(typeof document==='undefined')return Promise.reject(Error('no document'));
    loadState='loading';
    const p=new Promise((resolve,reject)=>{
      const s=document.createElement('script');s.src=LIB;s.async=true;
      s.onload=()=>{
        if(root.LightweightCharts){loadState='ready';loadPromise=null;resolve(root.LightweightCharts)}
        else{loadState='idle';loadPromise=null;lastFailAt=Date.now();if(typeof s.remove==='function')try{s.remove()}catch(e){}reject(Error('图表库缺失'))}
      };
      s.onerror=()=>{
        loadState='idle';loadPromise=null;lastFailAt=Date.now();
        if(typeof s.remove==='function')try{s.remove()}catch(e){}
        reject(Error('图表库加载失败'));
      };
      document.head.appendChild(s);
    }).then(L=>{const fns=[...waiters];waiters.clear();fns.forEach(f=>{try{f()}catch(e){}});return L},e=>{waiters.clear();throw e});
    loadPromise=p;
    return p;
  }
  /* 未就绪时登记重绘回调并返回 false，调用方本轮走 canvas 兜底；失败后冷却 5s 允许自动重试 */
  function lib(redraw){
    if(root.LightweightCharts)return root.LightweightCharts;
    if(!lastFailAt||Date.now()-lastFailAt>=5000){if(typeof redraw==='function')waiters.add(redraw);ensure().catch(()=>{})}
    return null;
  }

  /* ---------------- 渲染工具 ---------------- */
  function el(tag,cls,css){const e=document.createElement(tag);if(cls)e.className=cls;if(css)e.style.cssText=css;return e}
  function baseOptions(L,extra){
    const ex=extra||{};
    const baseLayout={background:{type:'solid',color:COL.bg},textColor:COL.txt,fontSize:10,fontFamily:'-apple-system,BlinkMacSystemFont,"PingFang SC","Segoe UI",sans-serif'};
    return Object.assign({
      autoSize:true,
      grid:{vertLines:{color:COL.grid},horzLines:{color:COL.grid}},
      rightPriceScale:{borderColor:COL.axis},
      timeScale:{borderColor:COL.axis,timeVisible:true,secondsVisible:false,rightOffset:3},
      crosshair:{mode:L.CrosshairMode?L.CrosshairMode.Normal:0},
      /* 移动端：竖向拖动交给页面滚动，横向拖动/双指缩放交给图表 */
      handleScroll:{vertTouchDrag:false},
      localization:{locale:'zh-CN'}
    },ex,{layout:Object.assign(baseLayout,ex.layout||{})});
  }
  function lineOpts(color,width,style,extra){
    return Object.assign({color,lineWidth:width||1,lineStyle:style||0,priceLineVisible:false,lastValueVisible:false,crosshairMarkerVisible:false},extra||{});
  }
  const COMPACT_PRIORITY_LINES=new Set(['入场','止损','TP1','TP2','HVL零Γ','GEX压力','GEX支撑','72柱POC']);
  function mapPriceLineDefs(defs,compact){
    if(!Array.isArray(defs))return [];
    const thin=!!(compact&&defs.length>6);
    return defs.map(d=>{
      const keepLabel=!thin||COMPACT_PRIORITY_LINES.has(d.title||'');
      return {price:d.price,color:d.color,lineWidth:d.width||1,lineStyle:d.style??2,axisLabelVisible:keepLabel,title:keepLabel?(d.title||''):''};
    });
  }
  function setPriceLines(series,store,defs,compact){
    for(const h of store.splice(0))try{series.removePriceLine(h)}catch(e){}
    for(const opts of mapPriceLineDefs(defs,compact))store.push(series.createPriceLine(opts));
  }
  function priceFmt(precision,fmt){
    const minMove=Math.pow(10,-precision);
    return fmt?{type:'custom',minMove,formatter:fmt}:{type:'price',precision,minMove};
  }

  /* 叠加层原语：OB/FVG 横向区块、时间带（吸收/大单）、压力带与吊灯云带填充，并把近端价位纳入自动缩放 */
  function makeOverlay(){
    const prim={data:{zones:[],cloud:[],bands:[],timeZones:[],levels:[]},series:null,chart:null,req:null};
    const renderer={draw(target){
      const s=prim.series,c=prim.chart;if(!s||!c)return;
      target.useMediaCoordinateSpace(({context:g,mediaSize})=>{
        const W=mediaSize.width,ts=c.timeScale();
        for(const z of (prim.data.zones||[])){
          const y1=s.priceToCoordinate(z.top),y2=s.priceToCoordinate(z.bottom);
          if(y1==null||y2==null)continue;
          g.fillStyle=z.color;g.fillRect(0,Math.min(y1,y2),W,Math.max(2,Math.abs(y2-y1)));
        }
        for(const b of (prim.data.bands||[])){
          const pts=[];
          for(const p of b.pts){
            const x=ts.timeToCoordinate(p.time),yHi=s.priceToCoordinate(p.upper),yLo=s.priceToCoordinate(p.lower);
            if(x==null||yHi==null||yLo==null)continue;
            pts.push([x,yHi,yLo]);
          }
          if(pts.length<2)continue;
          g.beginPath();
          pts.forEach(([x,yHi],i)=>i?g.lineTo(x,yHi):g.moveTo(x,yHi));
          for(let i=pts.length-1;i>=0;i--)g.lineTo(pts[i][0],pts[i][2]);
          g.closePath();g.fillStyle=b.color;g.fill();
        }
        for(const tz of (prim.data.timeZones||[])){
          const x0=ts.timeToCoordinate(tz.fromTime),x1=ts.timeToCoordinate(tz.toTime);
          const y1=s.priceToCoordinate(tz.top),y2=s.priceToCoordinate(tz.bottom);
          if(x0==null||x1==null||y1==null||y2==null)continue;
          const xx=Math.min(x0,x1),ww=Math.max(4,Math.abs(x1-x0)),yy=Math.min(y1,y2),hh=Math.max(3,Math.abs(y2-y1));
          g.fillStyle=tz.color;g.fillRect(xx,yy,ww,hh);
        }
        for(const seg of (prim.data.cloud||[])){
          const up=seg.dir===1,pts=[];
          for(const p of seg.pts){
            const x=ts.timeToCoordinate(p.time),yc=s.priceToCoordinate(p.c),ys=s.priceToCoordinate(p.stop);
            if(x==null||yc==null||ys==null)continue;
            pts.push([x,yc,ys]);
          }
          if(pts.length<2)continue;
          g.beginPath();
          pts.forEach(([x,yc],i)=>i?g.lineTo(x,yc):g.moveTo(x,yc));
          for(let i=pts.length-1;i>=0;i--)g.lineTo(pts[i][0],pts[i][2]);
          g.closePath();g.fillStyle=up?'rgba(34,211,238,.10)':'rgba(244,63,94,.11)';g.fill();
        }
      });
    }};
    const view={zOrder:()=>'bottom',renderer:()=>renderer},views=[view];
    prim.api={
      attached(p){prim.series=p.series;prim.chart=p.chart;prim.req=p.requestUpdate},
      detached(){prim.series=null;prim.chart=null;prim.req=null},
      paneViews(){return views},
      updateAllViews(){},
      autoscaleInfo(){const lv=prim.data.levels;if(!lv.length)return null;return {priceRange:{minValue:Math.min(...lv),maxValue:Math.max(...lv)}}}
    };
    prim.set=d=>{prim.data=d;if(prim.req)prim.req()};
    return prim;
  }

  /* 宿主容器：在原 canvas 的父容器里插入图表层，canvas 保留作兜底 */
  function mount(wrap,canvas,key){
    let host=wrap.querySelector(':scope > .lwc-host[data-k="'+key+'"]');
    if(!host){
      host=el('div','lwc-host','position:absolute;inset:0;');host.dataset.k=key;
      if(getComputedStyle(wrap).position==='static')wrap.style.position='relative';
      wrap.appendChild(host);
    }
    if(canvas)canvas.style.visibility='hidden';
    host.style.display='';
    return host;
  }
  function unmount(wrap,canvas,key){
    const host=wrap&&wrap.querySelector(':scope > .lwc-host[data-k="'+key+'"]');
    if(host)host.style.display='none';
    if(canvas)canvas.style.visibility='';
  }
  function setOverlayText(box,cls,items,css,wrapText){
    let d=box.querySelector(':scope > .'+cls);
    if(!items||!items.length){if(d)d.remove();return}
    if(!d){d=el('div',cls,css);box.appendChild(d)}
    else if(css)d.style.cssText=css;
    const itemCss=wrapText?'white-space:normal;word-break:break-word;':'white-space:nowrap;overflow:hidden;text-overflow:ellipsis;';
    d.replaceChildren(...items.map(it=>{const s=el('div','',`color:${it.color||COL.txt};${it.bold?'font-weight:700;':''}${itemCss}`);s.textContent=it.text;return s}));
  }
  function setExternalHudBar(wrap,items){
    const parent=wrap&&wrap.parentElement;
    if(!parent)return;
    let bar=parent.querySelector(':scope > .lwc-hud-bar');
    if(!items||!items.length){if(bar)bar.remove();return}
    if(!bar){
      bar=el('div','lwc-hud-bar','font-size:10.5px;line-height:1.45;padding:5px 8px;margin-bottom:6px;border-radius:6px;background:rgba(11,15,24,.78);border:1px solid rgba(148,163,184,.28)');
      parent.insertBefore(bar,wrap);
    }
    bar.replaceChildren(...items.map(it=>{const s=el('div','',`color:${it.color||COL.txt};${it.bold?'font-weight:700;':''}white-space:normal;word-break:break-word`);s.textContent=it.text;return s}));
  }

  /* ---------------- 实战 K 线 ---------------- */
  const TAC={inst:null};
  function syncCvdPane(I,L,show){
    if(show&&!I.cvdBase){
      try{
        I.cvdDelta=I.chart.addSeries(L.HistogramSeries,{priceScaleId:'cvdDelta',priceLineVisible:false,lastValueVisible:false,priceFormat:{type:'custom',minMove:1,formatter:fmtShortUsd}},1);
        I.cvdBase=I.chart.addSeries(L.BaselineSeries,{
          baseValue:{type:'price',price:0},
          topLineColor:'#2ebd85',topFillColor1:'rgba(46,189,133,.34)',topFillColor2:'rgba(46,189,133,.04)',
          bottomLineColor:'#f6465d',bottomFillColor1:'rgba(246,70,93,.04)',bottomFillColor2:'rgba(246,70,93,.36)',
          lineWidth:1.5,priceLineVisible:false,lastValueVisible:true,
          priceFormat:{type:'custom',minMove:1,formatter:fmtShortUsd}
        },1);
        const ps=I.chart.panes?I.chart.panes():[];
        if(ps.length>=2){
          if(typeof ps[0].setStretchFactor==='function')ps[0].setStretchFactor(3.1);
          if(typeof ps[1].setStretchFactor==='function')ps[1].setStretchFactor(1.0);
        }
        try{I.chart.priceScale('cvdDelta',1).applyOptions({scaleMargins:{top:.14,bottom:.14},visible:false})}catch(e){}
      }catch(e){I.cvdBase=null;I.cvdDelta=null}
    }else if(!show&&I.cvdBase){
      try{if(I.cvdBase)I.chart.removeSeries(I.cvdBase)}catch(e){}
      try{if(I.cvdDelta)I.chart.removeSeries(I.cvdDelta)}catch(e){}
      try{if(I.chart.panes&&I.chart.panes().length>1&&typeof I.chart.removePane==='function')I.chart.removePane(1)}catch(e){}
      I.cvdBase=null;I.cvdDelta=null;
    }
  }
  function renderTactical(st,redraw){
    const cv=typeof document!=='undefined'?document.getElementById('dtTacCanvas'):null;
    if(!cv)return false;
    const L=lib(redraw);if(!L)return false;
    const wrap=cv.parentElement,host=mount(wrap,cv,'tac');
    let I=TAC.inst;
    if(!I||I.host!==host){
      if(I)try{I.chart.remove()}catch(e){}
      const chart=L.createChart(host,baseOptions(L,{layout:{panes:{separatorColor:'rgba(35,44,63,.95)',separatorHoverColor:'rgba(79,156,249,.65)',enableResize:true}}}));
      const candle=chart.addSeries(L.CandlestickSeries,{upColor:COL.up,downColor:COL.down,borderVisible:false,wickUpColor:COL.up,wickDownColor:COL.down});
      const vol=chart.addSeries(L.HistogramSeries,{priceScaleId:'vol',priceLineVisible:false,lastValueVisible:false,priceFormat:{type:'volume'}});
      chart.priceScale('vol').applyOptions({scaleMargins:{top:.82,bottom:0},visible:false});
      I={host,chart,candle,vol,cvdBase:null,cvdDelta:null,lines:{},priceLines:[],key:'',lo:0,hi:0};
      /* 叠加指标线不得把价格轴拉出 ±12% 近端范围（与原 canvas 版一致） */
      const clamp=orig=>{const r=orig();if(!r||!r.priceRange)return null;const mn=Math.max(r.priceRange.minValue,I.lo),mx=Math.min(r.priceRange.maxValue,I.hi);return mn<=mx?{priceRange:{minValue:mn,maxValue:mx}}:null};
      const mk=(id,o)=>{I.lines[id]=chart.addSeries(L.LineSeries,lineOpts(o.color,o.w,o.s,{autoscaleInfoProvider:clamp,lineType:o.step?1:0}))};
      mk('e200',{color:'#f472b6',w:2});
      mk('s1u',{color:'rgba(245,158,11,.72)',s:2});mk('s1d',{color:'rgba(245,158,11,.72)',s:2});
      mk('s2u',{color:'rgba(96,165,250,.52)',s:1});mk('s2d',{color:'rgba(96,165,250,.52)',s:1});
      mk('poc',{color:'#fbbf24',s:2,step:true});
      mk('chan',{color:'#22d3ee',w:1});
      mk('vwap',{color:'#4f9cf9',w:1});
      mk('avwapBull',{color:'#10b981',w:2});
      mk('avwapBear',{color:'#f97316',w:2});
      I.overlay=makeOverlay();candle.attachPrimitive(I.overlay.api);
      I.markers=L.createSeriesMarkers?L.createSeriesMarkers(candle,[]):null;
      /* 十字光标 OHLC + CVD 图例 */
      const legend=el('div','lwc-legend','position:absolute;left:6px;top:4px;z-index:3;font-size:10.5px;color:#cbd5e1;pointer-events:none;white-space:nowrap;max-width:calc(100% - 82px);overflow:hidden;text-overflow:ellipsis');
      host.appendChild(legend);I.legend=legend;
      chart.subscribeCrosshairMove(p=>{
        const d=p&&p.seriesData?p.seriesData.get(candle):null;
        if(!d){legend.textContent=I.legendDefault||'';return}
        const f=I.fmt||defaultFmt,chg=d.open?((d.close/d.open-1)*100):0;
        const cvdPt=I.cvdBase&&p.seriesData?p.seriesData.get(I.cvdBase):null;
        const dltPt=I.cvdDelta&&p.seriesData?p.seriesData.get(I.cvdDelta):null;
        const flowTxt=(cvdPt&&fin(cvdPt.value))?`  ·  Δ ${dltPt&&fin(dltPt.value)?fmtShortUsd(dltPt.value):'—'}  CVD ${fmtShortUsd(cvdPt.value)}`:'';
        legend.textContent=`O ${f(d.open)}  H ${f(d.high)}  L ${f(d.low)}  C ${f(d.close)}  ${chg>=0?'+':''}${chg.toFixed(2)}%${flowTxt}`;
      });
      TAC.inst=I;
    }
    const model=tacticalModel(st);
    const msg=!model?(st.loading?'加载实时合约 K 线…':(st.err||'暂无 K 线数据')):'';
    setOverlayText(host,'lwc-msg',msg?[{text:msg}]:null,'position:absolute;inset:0;display:flex;align-items:center;justify-content:center;z-index:4;font-size:12px;color:#8b94a9;background:rgba(13,18,28,.82);pointer-events:none');
    if(!model){
      I.candle.setData([]);I.vol.setData([]);for(const s of Object.values(I.lines))s.setData([]);
      syncCvdPane(I,L,false);
      wrap.classList.remove('has-cvd');
      I.overlay.set({zones:[],cloud:[],bands:[],timeZones:[],levels:[]});if(I.markers)I.markers.setMarkers([]);setPriceLines(I.candle,I.priceLines,[]);
      setOverlayText(host,'lwc-hud',null);setExternalHudBar(wrap,null);setOverlayText(host,'lwc-pins',null);setOverlayText(host,'lwc-cvd-tag',null);I.key='';
      return true;
    }
    const showCvd=!!(model.cvd&&model.cvd.hasData);
    wrap.classList.toggle('has-cvd',showCvd);
    syncCvdPane(I,L,showCvd);
    const chartW=(host.clientWidth||wrap.clientWidth||0);
    const compact=chartW>0&&chartW<520;
    I.lo=model.lo;I.hi=model.hi;I.fmt=st.fmtPx||defaultFmt;
    I.candle.applyOptions({priceFormat:priceFmt(model.precision,st.fmtPx)});
    I.candle.setData(model.candles);I.vol.setData(model.volume);
    if(showCvd&&I.cvdBase&&I.cvdDelta){
      I.cvdDelta.setData(model.cvd.delta);
      I.cvdBase.setData(model.cvd.line);
    }
    for(const [id,s] of Object.entries(I.lines))s.setData(model.lines[id]||[]);
    I.overlay.set({zones:model.zones,cloud:model.cloud,bands:model.bands,timeZones:model.timeZones,levels:model.levels});
    if(I.markers)I.markers.setMarkers(model.markers);
    setPriceLines(I.candle,I.priceLines,model.priceLines,compact);
    const cvdDef=showCvd?` · CVD ${fmtShortUsd(model.cvd.lastCvd)} (Δ ${fmtShortUsd(model.cvd.lastDelta)})`:'';
    I.legendDefault=`${st.sym||''} · ${st.tf||''}${cvdDef}${compact?'':' · 滚轮/双指缩放'}`;
    I.legend.textContent=I.legendDefault;
    if(compact){
      setOverlayText(host,'lwc-hud',null);
      setExternalHudBar(wrap,model.hud);
    }else{
      setExternalHudBar(wrap,null);
      setOverlayText(host,'lwc-hud',model.hud,'position:absolute;right:68px;top:22px;z-index:3;font-size:10px;line-height:1.45;padding:5px 7px;border-radius:6px;background:rgba(11,15,24,.84);border:1px solid rgba(148,163,184,.3);pointer-events:none;max-width:66%;overflow:hidden');
    }
    setOverlayText(host,'lwc-pins',model.pins.length?[{text:model.pins.map(p=>p.text).join('   '),color:model.pins[0].color}]:null,`position:absolute;left:6px;bottom:${showCvd?'116px':'30px'};z-index:3;font-size:10px;pointer-events:none`);
    setOverlayText(host,'lwc-cvd-tag',showCvd?[{text:`CVD 累计主动净流 (${st.tf||''}) · 当前 ${fmtShortUsd(model.cvd.lastCvd)} · Δ ${fmtShortUsd(model.cvd.lastDelta)}`,color:model.cvd.lastCvd>=0?'#65e4b0':'#fda4af'}]:null,'position:absolute;left:6px;bottom:84px;z-index:3;font-size:9.5px;padding:1px 5px;border-radius:4px;background:rgba(11,15,24,.78);pointer-events:none');
    /* 换币/换周期时定位到最近 135 根；同币刷新保持用户当前缩放位置 */
    const key=(st.sym||'')+'|'+(st.tf||'');
    if(I.key!==key){I.chart.timeScale().setVisibleLogicalRange({from:Math.max(0,model.n-DAY_VIS),to:model.n+3});I.key=key}
    return true;
  }
  function hideTactical(){const cv=document.getElementById('dtTacCanvas');if(cv){setExternalHudBar(cv.parentElement,null);unmount(cv.parentElement,cv,'tac')}}

  /* ---------------- 详情页 OI × 价格 ---------------- */
  const OI={inst:null};
  function renderOi(st,redraw){
    const cv=typeof document!=='undefined'?document.getElementById('dtChart'):null;
    if(!cv)return false;
    const L=lib(redraw);if(!L)return false;
    const model=oiModel(st);
    let wrap=cv.parentElement.querySelector(':scope > .lwc-oi-wrap');
    if(!wrap){
      wrap=el('div','lwc-oi-wrap','position:relative;width:100%;height:220px;border:1px solid var(--line);border-radius:10px;overflow:hidden');
      cv.insertAdjacentElement('afterend',wrap);
    }
    if(!model){wrap.style.display='none';cv.style.display='';OI.inst&&(OI.inst.key='');return false}
    wrap.style.display='';cv.style.display='none';
    let I=OI.inst;
    if(!I||I.wrap!==wrap){
      if(I)try{I.chart.remove()}catch(e){}
      const chart=L.createChart(wrap,baseOptions(L,{leftPriceScale:{visible:true,borderColor:COL.axis},rightPriceScale:{visible:true,borderColor:COL.axis}}));
      const oi=chart.addSeries(L.HistogramSeries,{priceScaleId:'left',color:'rgba(167,139,250,.55)',priceLineVisible:false,lastValueVisible:true});
      const px=chart.addSeries(L.LineSeries,{priceScaleId:'right',color:'#f0b90b',lineWidth:2,priceLineVisible:false});
      I={wrap,chart,oi,px,key:''};OI.inst=I;
    }
    I.oi.applyOptions({base:model.base,priceFormat:{type:'custom',minMove:1,formatter:st.fmtOi||defaultFmt}});
    I.px.applyOptions({priceFormat:priceFmt(model.precision,st.fmtPx)});
    I.chart.applyOptions({timeScale:{timeVisible:st.res!=='day'}});
    I.oi.setData(model.oi);I.px.setData(model.px);
    const key=st.key||'';
    if(I.key!==key){I.chart.timeScale().fitContent();I.key=key}
    return true;
  }

  /* ---------------- 清算页现货 K 线 ---------------- */
  const CGI={inst:null};
  function renderCg(st,redraw){
    const cv=typeof document!=='undefined'?document.getElementById('cgKline'):null;
    if(!cv)return false;
    const L=lib(redraw);if(!L)return false;
    const wrap=cv.parentElement,model=cgModel(st);
    if(!model){unmount(wrap,cv,'cg');return false}
    const host=mount(wrap,cv,'cg');
    let I=CGI.inst;
    /* cgRender 会整段重建 innerHTML：宿主失联即销毁重建，避免泄漏 */
    if(!I||I.host!==host||!host.isConnected){
      if(I)try{I.chart.remove()}catch(e){}
      const chart=L.createChart(host,baseOptions(L));
      const candle=chart.addSeries(L.CandlestickSeries,{upColor:COL.up,downColor:COL.down,borderVisible:false,wickUpColor:COL.up,wickDownColor:COL.down,priceLineStyle:1,priceLineColor:'rgba(233,237,245,.55)'});
      const ma=chart.addSeries(L.LineSeries,lineOpts('#f0b90b',1,0));
      const overlay=makeOverlay();candle.attachPrimitive(overlay.api);
      I={host,chart,candle,ma,overlay,priceLines:[],key:''};CGI.inst=I;
    }
    I.candle.applyOptions({priceFormat:priceFmt(model.precision,st.fmtPx)});
    I.candle.setData(model.candles);I.ma.setData(model.ma||[]);
    I.overlay.set({zones:[],cloud:[],levels:model.levels});
    setPriceLines(I.candle,I.priceLines,model.priceLines);
    const key=st.key||'';
    if(I.key!==key){I.chart.timeScale().fitContent();I.key=key}
    return true;
  }

  return Object.freeze({ensure,ready:()=>!!root.LightweightCharts,state:()=>loadState,
    renderTactical,hideTactical,renderOi,renderCg,
    tacticalModel,oiModel,cgModel,pxPrecision,lineData,fmtShortUsd,baseOptions,mapPriceLineDefs});
});
