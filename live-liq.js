/* OI 雷达 · 币安 USDⓈ-M 全市场实时强平流（!forceOrder@arr）
   口径说明：币安官方流对同一合约每 1000ms 仅推送最大一笔强平单快照，
   因此窗口累计额属于「真实强平统计下限」，界面显式展示已监听覆盖时长，绝不伪造未监听时段数据。 */
(function(root,factory){
  'use strict';
  const api=factory(root);
  if(typeof module==='object'&&module.exports)module.exports=api;
  else root.LiveLiq=api;
})(typeof globalThis!=='undefined'?globalThis:this,function(root){
  'use strict';
  const WS_URL='wss://fstream.binance.com/ws/!forceOrder@arr';
  const RETENTION_MS=3600*1000;
  const MAX_EVENTS=6000;
  const fin=v=>typeof v==='number'&&Number.isFinite(v);

  function parseOne(raw,fallbackNow){
    if(!raw||typeof raw!=='object')return null;
    const o=raw.o&&typeof raw.o==='object'?raw.o:raw;
    const sym=String(o.s||'').trim().toUpperCase();
    if(!sym||!sym.endsWith('USDT'))return null;
    const sideRaw=String(o.S||'').toUpperCase();
    /* 币安强平单方向：SELL = 多头仓位被强平卖出；BUY = 空头仓位被强平买回 */
    const side=sideRaw==='SELL'?'long':(sideRaw==='BUY'?'short':null);
    if(!side)return null;
    const px=+(o.ap>0?o.ap:o.p),qty=+(o.z>0?o.z:o.q);
    if(!(fin(px)&&px>0&&fin(qty)&&qty>0))return null;
    const usd=px*qty;
    if(!(fin(usd)&&usd>0))return null;
    const rawT=+(o.T||raw.E||fallbackNow);
    const ts=(fin(rawT)&&rawT>0)?Math.floor(rawT):fallbackNow;
    const base=sym.slice(0,-4).replace(/^(1000000|10000|1000)/,'');
    return {sym,base:base||sym.slice(0,-4),side,px,qty,usd,ts};
  }

  function create(opts){
    opts=opts||{};
    const nowFn=opts.now||(()=>Date.now());
    const WS=opts.WebSocket||(typeof WebSocket!=='undefined'?WebSocket:null);
    const doc=opts.document||(typeof document!=='undefined'?document:null);
    const isDocHidden=()=>!opts.noVisibilityHook&&!!(doc&&doc.hidden);
    const url=opts.url||WS_URL;
    const maxEvents=opts.maxEvents||MAX_EVENTS;
    const retentionMs=opts.retentionMs||RETENTION_MS;

    let events=[],seq=0,sock=null,on=false,userPaused=false,connected=false;
    let startedAt=0,connSince=null,connSpans=[],lastEventAt=0,msgCount=0,retry=0,retryTimer=null,flushTimer=null,lastErr='';
    const subs=new Set();

    function closeActiveSpan(at){
      if(connSince!=null){
        const endT=fin(at)?at:nowFn();
        if(endT>connSince)connSpans.push({from:connSince,to:endT});
        connSince=null;
      }
    }

    function computeCoverage(winStart,winEnd){
      if(!(winEnd>winStart))return {coveredMs:0,gaps:0};
      let covered=0,gaps=0;
      for(const sp of connSpans){
        if(sp.to<=winStart||sp.from>=winEnd)continue;
        covered+=Math.max(0,Math.min(sp.to,winEnd)-Math.max(sp.from,winStart));
        if(sp.to>winStart&&sp.to<winEnd)gaps++;
      }
      if(connected&&connSince!=null&&connSince<winEnd){
        covered+=Math.max(0,winEnd-Math.max(connSince,winStart));
      }
      return {coveredMs:Math.min(winEnd-winStart,covered),gaps};
    }

    function notify(immediate){
      if(!subs.size)return;
      if(immediate){
        if(flushTimer){clearTimeout(flushTimer);flushTimer=null}
        subs.forEach(fn=>{try{fn()}catch(e){}});
        return;
      }
      if(flushTimer)return;
      flushTimer=setTimeout(()=>{
        flushTimer=null;
        subs.forEach(fn=>{try{fn()}catch(e){}});
      },750);
    }

    function prune(now){
      const cutoff=now-retentionMs;
      if(events.length&&events[0].ts<cutoff){
        let k=0;
        while(k<events.length&&events[k].ts<cutoff)k++;
        if(k>0)events=events.slice(k);
      }
      if(events.length>maxEvents)events=events.slice(events.length-maxEvents);
      const spanCut=now-Math.max(retentionMs*2,7200000);
      if(connSpans.length&&connSpans[0].to<spanCut){
        connSpans=connSpans.filter(s=>s.to>=spanCut);
      }
    }

    function ingest(payload,receivedAt){
      const now=fin(receivedAt)?receivedAt:nowFn();
      const list=Array.isArray(payload)?payload:[payload];
      let added=0,needsSort=false;
      let prevMaxTs=events.length?events[events.length-1].ts:-Infinity;
      for(const item of list){
        const ev=parseOne(item,now);
        if(!ev)continue;
        ev.id=++seq;
        if(ev.ts<prevMaxTs)needsSort=true;
        else prevMaxTs=ev.ts;
        events.push(ev);
        if(ev.ts>lastEventAt)lastEventAt=ev.ts;
        added++;
      }
      if(added){
        msgCount+=added;
        /* 对任意乱序批量帧执行全量稳定排序，杜绝中间夹杂旧时间戳导致窗口倒序扫描提前截断 */
        if(needsSort){
          events.sort((a,b)=>a.ts-b.ts||a.id-b.id);
        }
        prune(now);
        notify(false);
      }
      return added;
    }

    function connect(){
      if(!on||!WS||isDocHidden()){
        if(retryTimer){clearTimeout(retryTimer);retryTimer=null}
        return;
      }
      if(sock){
        const old=sock;sock=null;
        if(connected){connected=false;closeActiveSpan(nowFn())}
        try{old.close()}catch(e){}
      }
      try{
        const ws=new WS(url);
        sock=ws;
        ws.onopen=()=>{
          if(sock!==ws)return;
          const t=nowFn();
          connected=true;retry=0;lastErr='';
          if(!startedAt)startedAt=t;
          if(connSince==null)connSince=t;
          notify(true);
        };
        ws.onmessage=e=>{
          if(sock!==ws)return;
          try{ingest(typeof e.data==='string'?JSON.parse(e.data):e.data,nowFn())}catch(err){}
        };
        ws.onclose=()=>{
          /* 严格比对当前活动连接实例，防止已替换旧 socket 的延迟 onclose 篡改新连接状态 */
          if(sock!==ws)return;
          sock=null;
          connected=false;
          closeActiveSpan(nowFn());
          notify(true);
          if(on&&retry<6&&!isDocHidden()){
            retry++;
            clearTimeout(retryTimer);
            retryTimer=setTimeout(connect,Math.min(15000,1000*Math.pow(1.8,retry-1)));
          }
        };
        ws.onerror=()=>{if(sock!==ws)return;lastErr='连接中断';try{ws.close()}catch(e){}};
      }catch(e){
        connected=false;closeActiveSpan(nowFn());lastErr=String(e&&e.message||e);notify(true);
      }
    }

    function start(fromUser){
      if(fromUser)userPaused=false;
      if(on&&sock)return;
      on=true;
      /* startedAt 与监听覆盖区间仅在 ws.onopen 真实建连后起算，未连通前覆盖时长恒为 0 */
      clearTimeout(retryTimer);retryTimer=null;
      connect();
      notify(true);
    }

    function stop(fromUser){
      if(fromUser)userPaused=true;
      on=false;
      if(connected){connected=false;closeActiveSpan(nowFn())}
      else closeActiveSpan(nowFn());
      clearTimeout(retryTimer);retryTimer=null;
      if(flushTimer){clearTimeout(flushTimer);flushTimer=null}
      if(sock){const old=sock;sock=null;try{old.close()}catch(e){}}
      notify(true);
    }

    function ensureStarted(){
      if(!userPaused&&!on)start(false);
    }

    function matchSym(ev,filter){
      if(!filter)return true;
      const f=String(filter).trim().toUpperCase();
      if(!f)return true;
      const fBase=f.endsWith('USDT')?f.slice(0,-4).replace(/^(1000000|10000|1000)/,''):f.replace(/^(1000000|10000|1000)/,'');
      return ev.sym===f||ev.base===f||ev.base===fBase;
    }

    function summary(winMs,symOrBase,nowArg){
      const now=fin(nowArg)?nowArg:nowFn();
      const w=Math.max(60000,Number(winMs)||900000);
      prune(now);
      const cutoff=now-w;
      let count=0,longUsd=0,shortUsd=0,largest=null;
      for(let i=events.length-1;i>=0;i--){
        const ev=events[i];
        if(ev.ts<cutoff)break;
        if(!matchSym(ev,symOrBase))continue;
        count++;
        if(ev.side==='long')longUsd+=ev.usd;else shortUsd+=ev.usd;
        if(!largest||ev.usd>largest.usd)largest=ev;
      }
      const totalUsd=longUsd+shortUsd;
      const {coveredMs,gaps}=computeCoverage(cutoff,now);
      const coveragePct=w>0?Math.min(100,coveredMs/w*100):0;
      return {
        on,connected,userPaused,startedAt,lastEventAt,coveredMs,coveragePct,gaps,windowMs:w,
        count,totalUsd,longUsd,shortUsd,
        longPct:totalUsd>0?(longUsd/totalUsd*100):null,
        largest,err:lastErr
      };
    }

    function topCoins(winMs,limit,nowArg){
      const now=fin(nowArg)?nowArg:nowFn();
      const w=Math.max(60000,Number(winMs)||900000),lim=Math.max(1,Number(limit)||10);
      prune(now);
      const cutoff=now-w,map=new Map();
      for(let i=events.length-1;i>=0;i--){
        const ev=events[i];
        if(ev.ts<cutoff)break;
        let g=map.get(ev.sym);
        if(!g){g={sym:ev.sym,base:ev.base,totalUsd:0,longUsd:0,shortUsd:0,count:0,lastPx:ev.px,lastTs:ev.ts};map.set(ev.sym,g)}
        g.count++;g.totalUsd+=ev.usd;
        if(ev.side==='long')g.longUsd+=ev.usd;else g.shortUsd+=ev.usd;
        if(ev.ts>=g.lastTs){g.lastTs=ev.ts;g.lastPx=ev.px}
      }
      return [...map.values()].sort((a,b)=>b.totalUsd-a.totalUsd).slice(0,lim).map(g=>({
        ...g,longPct:g.totalUsd>0?(g.longUsd/g.totalUsd*100):null
      }));
    }

    function tape(q){
      q=q||{};
      const now=fin(q.now)?q.now:nowFn();
      prune(now);
      const lim=Math.max(1,Number(q.limit)||20),minUsd=Math.max(0,Number(q.minUsd)||0),sym=q.sym||'';
      const winCut=fin(q.winMs)&&q.winMs>0?(now-q.winMs):-Infinity;
      const out=[];
      for(let i=events.length-1;i>=0&&out.length<lim;i--){
        const ev=events[i];
        if(ev.ts<winCut)break;
        if(ev.usd<minUsd||!matchSym(ev,sym))continue;
        out.push(ev);
      }
      return out;
    }

    /* 将实时强平聚合到 K 线柱时间轴（供 Lightweight Charts 叠加爆仓气泡标记） */
    function barMarkers(sym,tfMs,bars,minUsd){
      prune(nowFn());
      if(!sym||!Array.isArray(bars)||!bars.length||!(tfMs>0))return [];
      const thr=fin(minUsd)?minUsd:10000;
      const firstT=bars[0].t,lastEnd=bars[bars.length-1].t+tfMs;
      const buckets=new Map();
      for(const ev of events){
        if(ev.ts<firstT||ev.ts>=lastEnd||!matchSym(ev,sym))continue;
        const bt=Math.floor(ev.ts/tfMs)*tfMs;
        let b=buckets.get(bt);
        if(!b){b={longUsd:0,shortUsd:0,count:0};buckets.set(bt,b)}
        b.count++;
        if(ev.side==='long')b.longUsd+=ev.usd;else b.shortUsd+=ev.usd;
      }
      if(!buckets.size)return [];
      const validBarSet=new Set(bars.map(b=>b.t));
      const fmtK=v=>v>=1e6?(v/1e6).toFixed(1)+'M':(v>=1e3?Math.round(v/1e3)+'K':Math.round(v));
      const markers=[];
      for(const [bt,b] of [...buckets.entries()].sort((a,c)=>a[0]-c[0])){
        if(!validBarSet.has(bt))continue;
        const tot=b.longUsd+b.shortUsd;
        if(tot<thr)continue;
        const time=Math.floor(bt/1000);
        if(b.longUsd>=b.shortUsd){
          markers.push({time,position:'belowBar',color:'#f6465d',shape:'circle',text:`多爆$${fmtK(b.longUsd)}`});
        }else{
          markers.push({time,position:'aboveBar',color:'#2ebd85',shape:'circle',text:`空爆$${fmtK(b.shortUsd)}`});
        }
      }
      return markers;
    }

    function clear(){events=[];seq=0;msgCount=0;lastEventAt=0;notify(true)}
    function subscribe(fn){if(typeof fn==='function')subs.add(fn);return ()=>subs.delete(fn)}
    function state(nowArg){return summary(900000,'',nowArg)}

    if(doc&&typeof doc.addEventListener==='function'&&!opts.noVisibilityHook){
      doc.addEventListener('visibilitychange',()=>{
        if(doc.hidden){
          if(retryTimer){clearTimeout(retryTimer);retryTimer=null}
          if(sock){
            const old=sock;sock=null;connected=false;
            closeActiveSpan(nowFn());
            try{old.close()}catch(e){}
            notify(true);
          }
        }else if(on&&!sock){
          if(retryTimer){clearTimeout(retryTimer);retryTimer=null}
          retry=0;connect();
        }
      });
    }

    return Object.freeze({
      start,stop,ensureStarted,toggle:()=>on?stop(true):start(true),
      isOn:()=>on,isConnected:()=>connected,isUserPaused:()=>userPaused,
      ingest,summary,topCoins,tape,barMarkers,clear,subscribe,state,parseOne
    });
  }

  /* 清算热力图因果近似模型（OI 增量 × 杠杆档位 [5/10/25/50/100]x 反推并按后续扫破衰减，显式标注近似口径） */
  function computeHeatmap(bars1h,oiHist,opts){
    opts=opts||{};
    const levs=Array.isArray(opts.levs)&&opts.levs.length?opts.levs:[5,10,25,50,100];
    const bins=Math.max(12,Math.min(72,Number(opts.bins)||32));
    const lookback=Math.max(12,Math.min(240,Number(opts.lookback)||144));
    const bandPct=fin(opts.bandPct)&&opts.bandPct>0?opts.bandPct:0.22;
    const decayOnSweep=opts.decayOnSweep!==false;
    const asOf=fin(opts.asOf)?opts.asOf:Infinity;
    const bars=(Array.isArray(bars1h)?bars1h:[])
      .filter(b=>b&&fin(b.t)&&fin(b.c)&&b.c>0&&(!fin(b.endT)||b.endT<=asOf)&&b.t<=asOf)
      .slice().sort((a,b)=>a.t-b.t).slice(-lookback);
    const ois=(Array.isArray(oiHist)?oiHist:[])
      .filter(o=>o&&fin(o.t)&&o.t<=asOf&&(fin(o.oiv)||fin(o.oi)))
      .slice().sort((a,b)=>a.t-b.t);
    if(bars.length<2||ois.length<2){
      return {ok:false,model:'oi_leverage_approx',disclaimer:'基于 OI 正向增量与杠杆档位近似推演，非交易所真实强平账本',asOf:Number.isFinite(asOf)?asOf:null,refPx:bars.at(-1)?.c||null,buckets:[],topAbove:[],topBelow:[],totalActiveLongUsd:0,totalActiveShortUsd:0};
    }
    const oiMap=new Map();
    for(const o of ois)oiMap.set(o.t,o);
    const findOiAt=t=>{
      if(oiMap.has(t))return oiMap.get(t);
      let best=null,bestD=3600001;
      for(const o of ois){const d=Math.abs(o.t-t);if(d<bestD){bestD=d;best=o}}
      return best;
    };
    const sumInv=levs.reduce((a,lv)=>a+(lv>0?1/lv:0),0)||1;
    const refPx=bars[bars.length-1].c;
    const lo=refPx*(1-bandPct),hi=refPx*(1+bandPct),step=(hi-lo)/bins;
    const bkts=Array.from({length:bins},(_,idx)=>({
      index:idx,price:lo+(idx+0.5)*step,low:lo+idx*step,high:lo+(idx+1)*step,
      longUsd:0,shortUsd:0,totalUsd:0,domLev:null,_levUsd:new Map()
    }));
    const addPocket=(px,side,usd,lv)=>{
      if(!(px>=lo&&px<=hi&&usd>0))return;
      const idx=Math.min(bins-1,Math.max(0,Math.floor((px-lo)/step)));
      const b=bkts[idx];
      if(side==='long')b.longUsd+=usd;else b.shortUsd+=usd;
      b.totalUsd+=usd;
      b._levUsd.set(lv,(b._levUsd.get(lv)||0)+usd);
    };
    for(let i=1;i<bars.length;i++){
      const oCur=findOiAt(bars[i].t),oPrev=findOiAt(bars[i-1].t);
      if(!oCur||!oPrev||oCur.t===oPrev.t)continue;
      const vCur=fin(oCur.oiv)&&oCur.oiv>0?oCur.oiv:(oCur.oi*bars[i].c);
      const vPrev=fin(oPrev.oiv)&&oPrev.oiv>0?oPrev.oiv:(oPrev.oi*bars[i-1].c);
      const dOi=vCur-vPrev;
      if(!(dOi>0))continue;
      const c=bars[i].c;
      for(const lv of levs){
        if(!(lv>1))continue;
        const shareUsd=dOi*((1/lv)/sumInv);
        const pxL=c*(1-1/lv),pxS=c*(1+1/lv);
        let sweptL=false,sweptS=false;
        if(decayOnSweep){
          for(let j=i+1;j<bars.length;j++){
            if(bars[j].l<=pxL)sweptL=true;
            if(bars[j].h>=pxS)sweptS=true;
            if(sweptL&&sweptS)break;
          }
        }
        if(!sweptL)addPocket(pxL,'long',shareUsd,lv);
        if(!sweptS)addPocket(pxS,'short',shareUsd,lv);
      }
    }
    let peakUsd=0,totalLong=0,totalShort=0;
    for(const b of bkts){
      totalLong+=b.longUsd;totalShort+=b.shortUsd;
      if(b.totalUsd>peakUsd)peakUsd=b.totalUsd;
      let topL=null,topV=-1;
      for(const [lv,u] of b._levUsd.entries())if(u>topV){topV=u;topL=lv}
      b.domLev=topL;
      delete b._levUsd;
    }
    const clean=bkts.filter(b=>b.totalUsd>0).map(b=>({...b,intensity:peakUsd>0?+(b.totalUsd/peakUsd).toFixed(4):0}));
    const topAbove=clean.filter(b=>b.price>refPx&&b.shortUsd>0).sort((a,b)=>b.shortUsd-a.shortUsd).slice(0,5);
    const topBelow=clean.filter(b=>b.price<refPx&&b.longUsd>0).sort((a,b)=>b.longUsd-a.longUsd).slice(0,5);
    return {
      ok:true,model:'oi_leverage_approx',
      disclaimer:'基于 OI 正向增量与杠杆档位近似推演并按已闭合扫盘极值衰减，非交易所真实强平账本',
      asOf:bars[bars.length-1].endT??bars[bars.length-1].t,refPx,peakUsd,
      totalActiveLongUsd:totalLong,totalActiveShortUsd:totalShort,
      buckets:clean,topAbove,topBelow
    };
  }

  const singleton=create();
  return Object.freeze({...singleton,create,parseOne,computeHeatmap,WS_URL});
});
