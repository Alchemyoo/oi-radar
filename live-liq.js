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
    const url=opts.url||WS_URL;
    const maxEvents=opts.maxEvents||MAX_EVENTS;
    const retentionMs=opts.retentionMs||RETENTION_MS;

    let events=[],seq=0,sock=null,on=false,userPaused=false,connected=false;
    let startedAt=0,lastEventAt=0,msgCount=0,retry=0,retryTimer=null,flushTimer=null,lastErr='';
    const subs=new Set();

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
    }

    function ingest(payload,receivedAt){
      const now=fin(receivedAt)?receivedAt:nowFn();
      const list=Array.isArray(payload)?payload:[payload];
      let added=0;
      for(const item of list){
        const ev=parseOne(item,now);
        if(!ev)continue;
        ev.id=++seq;
        events.push(ev);
        if(ev.ts>lastEventAt)lastEventAt=ev.ts;
        added++;
      }
      if(added){
        msgCount+=added;
        /* 保持按时间非降序，便于窗口二分/线性裁剪 */
        if(events.length>=2&&events[events.length-1].ts<events[events.length-2].ts){
          events.sort((a,b)=>a.ts-b.ts||a.id-b.id);
        }
        prune(now);
        notify(false);
      }
      return added;
    }

    function connect(){
      if(!on||!WS)return;
      if(sock){try{sock.close()}catch(e){}sock=null}
      try{
        const ws=new WS(url);
        sock=ws;
        ws.onopen=()=>{
          if(sock!==ws)return;
          connected=true;retry=0;lastErr='';
          if(!startedAt)startedAt=nowFn();
          notify(true);
        };
        ws.onmessage=e=>{
          if(sock!==ws)return;
          try{ingest(typeof e.data==='string'?JSON.parse(e.data):e.data,nowFn())}catch(err){}
        };
        ws.onclose=()=>{
          if(sock===ws)sock=null;
          connected=false;
          notify(true);
          if(on&&retry<6&&!(typeof document!=='undefined'&&document.hidden)){
            retry++;
            clearTimeout(retryTimer);
            retryTimer=setTimeout(connect,Math.min(15000,1000*Math.pow(1.8,retry-1)));
          }
        };
        ws.onerror=()=>{lastErr='连接中断';try{ws.close()}catch(e){}};
      }catch(e){
        connected=false;lastErr=String(e&&e.message||e);notify(true);
      }
    }

    function start(fromUser){
      if(fromUser)userPaused=false;
      if(on&&sock)return;
      on=true;
      if(!startedAt)startedAt=nowFn();
      clearTimeout(retryTimer);retryTimer=null;
      connect();
      notify(true);
    }

    function stop(fromUser){
      if(fromUser)userPaused=true;
      on=false;connected=false;
      clearTimeout(retryTimer);retryTimer=null;
      if(flushTimer){clearTimeout(flushTimer);flushTimer=null}
      if(sock){try{sock.close()}catch(e){}sock=null}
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
      const coveredMs=startedAt>0?Math.max(0,Math.min(w,now-startedAt)):0;
      return {
        on,connected,userPaused,startedAt,lastEventAt,coveredMs,windowMs:w,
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
      const lim=Math.max(1,Number(q.limit)||20),minUsd=Math.max(0,Number(q.minUsd)||0),sym=q.sym||'';
      const out=[];
      for(let i=events.length-1;i>=0&&out.length<lim;i--){
        const ev=events[i];
        if(ev.usd<minUsd||!matchSym(ev,sym))continue;
        out.push(ev);
      }
      return out;
    }

    /* 将实时强平聚合到 K 线柱时间轴（供 Lightweight Charts 叠加爆仓气泡标记） */
    function barMarkers(sym,tfMs,bars,minUsd){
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

    if(typeof document!=='undefined'&&typeof document.addEventListener==='function'&&!opts.noVisibilityHook){
      document.addEventListener('visibilitychange',()=>{
        if(document.hidden){if(sock){try{sock.close()}catch(e){}sock=null;connected=false}}
        else if(on&&!sock){retry=0;connect()}
      });
    }

    return Object.freeze({
      start,stop,ensureStarted,toggle:()=>on?stop(true):start(true),
      isOn:()=>on,isConnected:()=>connected,isUserPaused:()=>userPaused,
      ingest,summary,topCoins,tape,barMarkers,clear,subscribe,state,parseOne
    });
  }

  const singleton=create();
  return Object.freeze({...singleton,create,parseOne,WS_URL});
});
