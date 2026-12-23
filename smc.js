/* SMC 结构分析（移植自 Pine v6 smart-money-concepts，纯函数、无依赖）
   提供：摆动结构 BOS/CHoCH、订单块 OB、FVG、等高等低流动性与未扫前高前低(BSL/SSL)、溢价/折价、共振评分，
   以及单币作战室近端过滤、实战 K 线结构图层数据与「以损定量」风控仓位速算器。 */
'use strict';
const SmcCore=(function(){
  function atr(bars,n){
    n=n||14;const out=new Array(bars.length).fill(null);const trs=[];
    for(let i=0;i<bars.length;i++){
      const b=bars[i],pc=i?bars[i-1].c:b.c;
      trs.push(Math.max(b.h-b.l,Math.abs(b.h-pc),Math.abs(b.l-pc)));
      if(i>=n-1){let s=0;for(let k=i-n+1;k<=i;k++)s+=trs[k];out[i]=s/n}
    }
    return out;
  }
  function pivots(bars,L,kind){
    const res=[];
    for(let i=L;i<bars.length-L;i++){
      let ok=true,gt=false;
      for(let k=1;k<=L;k++){
        const a=kind==='h'?bars[i].h:bars[i].l;
        const l=kind==='h'?bars[i-k].h:bars[i-k].l;
        const r=kind==='h'?bars[i+k].h:bars[i+k].l;
        if(kind==='h'?(a<l||a<r):(a>l||a>r)){ok=false;break}
        if(kind==='h'?(a>l||a>r):(a<l||a<r))gt=true;
      }
      if(ok&&gt)res.push({i,price:kind==='h'?bars[i].h:bars[i].l,confirmAt:i+L});
    }
    return res;
  }
  function analyze(bars,opts){
    opts=opts||{};
    const sLen=opts.sLen||10,obLookback=opts.obLookback||20;
    const fvgMinAtr=opts.fvgMinAtr!=null?opts.fvgMinAtr:0.15,eqTol=opts.eqTol!=null?opts.eqTol:0.15;
    const n=bars.length;
    if(n<sLen*3+5)return null;
    const A=atr(bars,14);
    const ph=pivots(bars,sLen,'h'),pl=pivots(bars,sLen,'l');
    const events={bos:0,bearBos:0,choch:0,bearChoch:0,sweepBuy:0,sweepSell:0};
    let swingHigh=null,swingLow=null,sDir=0,hiBroken=false,loBroken=false;
    const obs=[],fvgs=[],eq=[],swingsH=[],swingsL=[];
    let lastSweepBuyBar=-1e9,lastSweepSellBar=-1e9,lastEvent=null;
    let pi=0,pli=0;
    const findOB=(i,bull)=>{
      for(let k=1;k<=Math.min(obLookback,i);k++){
        const c=bars[i-k];
        if(bull?c.c<c.o:c.c>c.o)return{dir:bull?1:-1,top:c.h,bottom:c.l,bar:i-k,state:0};
      }
      return null;
    };
    for(let i=1;i<n;i++){
      while(pi<ph.length&&ph[pi].confirmAt<=i){
        const p=ph[pi++];
        if(swingHigh!=null&&A[i]&&Math.abs(p.price-swingHigh)<=A[i]*eqTol)eq.push({type:'EQH',price:Math.max(p.price,swingHigh),bar:p.i,swept:false});
        swingsH.push({price:p.price,bar:p.i,swept:false});
        swingHigh=p.price;hiBroken=false;
      }
      while(pli<pl.length&&pl[pli].confirmAt<=i){
        const p=pl[pli++];
        if(swingLow!=null&&A[i]&&Math.abs(p.price-swingLow)<=A[i]*eqTol)eq.push({type:'EQL',price:Math.min(p.price,swingLow),bar:p.i,swept:false});
        swingsL.push({price:p.price,bar:p.i,swept:false});
        swingLow=p.price;loBroken=false;
      }
      const b=bars[i];
      /* 持续更新所有历史 EQH/EQL 与摆动高低点的扫除/突破状态，杜绝价格已越过仍标挂单 */
      for(const e of eq){
        if(!e.swept){
          if(e.type==='EQH'&&b.h>e.price)e.swept=true;
          else if(e.type==='EQL'&&b.l<e.price)e.swept=true;
        }
      }
      for(const sh of swingsH){if(!sh.swept&&b.h>sh.price)sh.swept=true}
      for(const sl of swingsL){if(!sl.swept&&b.l<sl.price)sl.swept=true}
      if(swingHigh!=null&&!hiBroken&&b.c>swingHigh){
        const isCh=sDir===-1;
        if(isCh){events.choch++;lastEvent={type:'CHoCH↑',bar:i,price:swingHigh}}else{events.bos++;lastEvent={type:'BOS↑',bar:i,price:swingHigh}}
        const ob=findOB(i,true);if(ob)obs.push(ob);
        sDir=1;hiBroken=true;
      }
      if(swingLow!=null&&!loBroken&&b.c<swingLow){
        const isCh=sDir===1;
        if(isCh){events.bearChoch++;lastEvent={type:'CHoCH↓',bar:i,price:swingLow}}else{events.bearBos++;lastEvent={type:'BOS↓',bar:i,price:swingLow}}
        const ob=findOB(i,false);if(ob)obs.push(ob);
        sDir=-1;loBroken=true;
      }
      if(swingHigh!=null&&!hiBroken&&b.h>swingHigh&&b.c<swingHigh){events.sweepBuy++;lastSweepBuyBar=i;hiBroken=true}
      if(swingLow!=null&&!loBroken&&b.l<swingLow&&b.c>swingLow){events.sweepSell++;lastSweepSellBar=i;loBroken=true}
      if(i>=2&&A[i]){
        const gapUp=b.l-bars[i-2].h,gapDn=bars[i-2].l-b.h;
        if(gapUp>0&&gapUp>=A[i]*fvgMinAtr)fvgs.push({dir:1,top:b.l,bottom:bars[i-2].h,bar:i,state:0});
        if(gapDn>0&&gapDn>=A[i]*fvgMinAtr)fvgs.push({dir:-1,top:bars[i-2].l,bottom:b.h,bar:i,state:0});
      }
      for(const o of obs){
        if(o.state===2)continue;
        if(o.dir===1){ if(b.c<o.bottom)o.state=2; else if(o.state===0&&b.l<=o.top)o.state=1 }
        else { if(b.c>o.top)o.state=2; else if(o.state===0&&b.h>=o.bottom)o.state=1 }
      }
      for(const f of fvgs){
        if(f.state===2)continue;
        if(f.state===0&&f.dir===1&&b.c<f.bottom){f.state=1;f.dir=-1}
        else if(f.state===0&&f.dir===-1&&b.c>f.top){f.state=1;f.dir=1}
        else if(f.state===1&&((f.dir===-1&&b.c>f.top)||(f.dir===1&&b.c<f.bottom)))f.state=2;
      }
    }
    const last=n-1,close=bars[last].c,atrNow=A[last]||0;
    const pdPos=(swingHigh!=null&&swingLow!=null&&swingHigh>swingLow)?(close-swingLow)/(swingHigh-swingLow):null;
    /* V3 修复：已跌破/涨破失效的 OB (state===2) 绝不回退混入 liveObs，杜绝失效订单块虚增 +20 分 */
    const liveObs=obs.filter(o=>o.state!==2).slice(-8);
    const liveFvgs=fvgs.filter(f=>f.state!==2).slice(-8);
    const nearOB=liveObs.filter(o=>o.state!==2&&atrNow&&(o.dir===1?o.top>=close-atrNow*4:o.bottom<=close+atrNow*4));
    const unsweptBsl=swingsH.filter(x=>!x.swept&&x.price>close).sort((a,b)=>a.price-b.price);
    const unsweptSsl=swingsL.filter(x=>!x.swept&&x.price<close).sort((a,b)=>b.price-a.price);
    let score=0;const parts=[];
    if(sDir!==0&&pdPos!=null){
      if((sDir===1&&pdPos<0.5)||(sDir===-1&&pdPos>0.5)){score+=25;parts.push('折价区 25')}
      score+=25;parts.push('结构 25');
      if(nearOB.some(o=>o.dir===sDir)){score+=20;parts.push('邻近OB 20')}
      if(liveFvgs.some(f=>f.dir===sDir)){score+=15;parts.push('FVG 15')}
      if(sDir===1?(last-lastSweepSellBar<=30):(last-lastSweepBuyBar<=30)){score+=15;parts.push('扫单 15')}
    }
    const av=calcAnchoredVwap(bars,6);
    const vp=calcVolumeProfile(bars,last,{win:Math.min(72,n),bins:24});
    return {dir:sDir,lastEvent,swingHigh,swingLow,pdPos,atr:atrNow,obs:liveObs,fvgs:liveFvgs,eq:eq.slice(-8),
      bsl:unsweptBsl.slice(0,3),ssl:unsweptSsl.slice(0,3),
      avwap:{bull:av.bull[last],bear:av.bear[last],bullAnchor:av.bullAnchor[last],bearAnchor:av.bearAnchor[last]},
      vp:vp?{poc:vp.poc,vah:vp.vah,val:vp.val,pocShare:vp.pocShare}:null,
      score:Math.min(100,score),scoreParts:parts,events,barCount:n,lastClose:close,lastBar:last,bars};
  }

  /* 公共指标算子（供 calcRegimeSwitch 与 decision.js 共用，消除重复实现） */
  /* 简单移动平均：预热期（不足 n 根）为 null，不以 0 补齐 */
  function calcSma(vals,n){
    const len=Array.isArray(vals)?vals.length:0,out=new Array(len).fill(null);
    if(!(n>0))return out;
    let s=0;
    for(let i=0;i<len;i++){
      s+=vals[i];if(i>=n)s-=vals[i-n];
      if(i>=n-1)out[i]=s/n;
    }
    return out;
  }
  /* 滚动 VWAP：近 win 根典型价 (H+L+C)/3 按成交量加权；前 minBars 根与零成交量窗口为 null */
  function calcRollingVwap(bars,win,minBars=4){
    const len=Array.isArray(bars)?bars.length:0,out=new Array(len).fill(null);
    let pv=0,vv=0;
    for(let i=0;i<len;i++){
      const b=bars[i],v=b.v>0?b.v:0;
      pv+=(b.h+b.l+b.c)/3*v;vv+=v;
      if(i>=win){const o=bars[i-win],ov=o.v>0?o.v:0;pv-=(o.h+o.l+o.c)/3*ov;vv-=ov}
      if(i>=minBars&&vv>0)out[i]=pv/vv;
    }
    return out;
  }
  function calcEma(vals,span){
    const n=vals.length,out=new Array(n).fill(0);
    if(!n)return out;
    const k=2/(span+1);out[0]=vals[0];
    for(let i=1;i<n;i++)out[i]=vals[i]*k+out[i-1]*(1-k);
    return out;
  }
  function calcWilderAtr(bars,period=14){
    const n=bars.length,out=new Array(n).fill(0);
    for(let i=0;i<n;i++){
      if(i===0){out[i]=bars[0].h-bars[0].l;continue}
      const pc=bars[i-1].c;
      const tr=Math.max(bars[i].h-bars[i].l,Math.abs(bars[i].h-pc),Math.abs(bars[i].l-pc));
      out[i]=(out[i-1]*(period-1)+tr)/period;
    }
    return out;
  }
  function calcRsi(closes,period=14){
    const n=closes.length,out=new Array(n).fill(50);
    if(n<=period)return out;
    let ag=0,al=0;
    for(let i=1;i<=period;i++){const d=closes[i]-closes[i-1];ag+=Math.max(0,d);al+=Math.max(0,-d)}
    ag/=period;al/=period;out[period]=al===0?100:100-100/(1+ag/al);
    for(let i=period+1;i<n;i++){
      const d=closes[i]-closes[i-1];
      ag=(ag*(period-1)+Math.max(0,d))/period;al=(al*(period-1)+Math.max(0,-d))/period;
      out[i]=al===0?100:100-100/(1+ag/al);
    }
    return out;
  }
  function calcAdx(bars,period=14){
    const n=Array.isArray(bars)?bars.length:0,out=new Array(n).fill(null);
    /* 严格因果且前缀不变：热身完成前 (i < 2*period - 1) 恒为 null，绝不随总长度 n 跳变历史索引值 */
    if(n<period*2)return out;
    let trS=0,pdmS=0,ndmS=0;const dxs=[];
    for(let i=1;i<n;i++){
      const up=bars[i].h-bars[i-1].h,dn=bars[i-1].l-bars[i].l;
      const pdm=(up>dn&&up>0)?up:0,ndm=(dn>up&&dn>0)?dn:0,pc=bars[i-1].c;
      const tr=Math.max(bars[i].h-bars[i].l,Math.abs(bars[i].h-pc),Math.abs(bars[i].l-pc));
      if(i<=period){
        trS+=tr;pdmS+=pdm;ndmS+=ndm;
        if(i===period){const pdi=trS>0?100*pdmS/trS:0,ndi=trS>0?100*ndmS/trS:0;dxs.push([i,(pdi+ndi)>0?100*Math.abs(pdi-ndi)/(pdi+ndi):0])}
      }else{
        trS=trS-trS/period+tr;pdmS=pdmS-pdmS/period+pdm;ndmS=ndmS-ndmS/period+ndm;
        const pdi=trS>0?100*pdmS/trS:0,ndi=trS>0?100*ndmS/trS:0;
        dxs.push([i,(pdi+ndi)>0?100*Math.abs(pdi-ndi)/(pdi+ndi):0]);
      }
    }
    if(dxs.length>=period){
      let cur=0;for(let k=0;k<period;k++)cur+=dxs[k][1];cur/=period;out[dxs[period-1][0]]=cur;
      for(let k=period;k<dxs.length;k++){cur=(cur*(period-1)+dxs[k][1])/period;out[dxs[k][0]]=cur}
    }
    return out;
  }

  /* RegimeSwitch 双态数学核心：EMA200 ± 1σ/2σ/3σ 波动轨 + 吊灯通道(22,3.0) + 前一根4H成交重心POC */
  function calcRegimeSwitch(bars,pocBars){
    const n=Array.isArray(bars)?bars.length:0;
    if(n<40)return null;
    const closes=bars.map(b=>b.c);
    const e200=calcEma(closes,200);

    /* 滚动残差标准差 σ（窗口100根） */
    const sigma=new Array(n).fill(0);
    for(let i=0;i<n;i++){
      const s=Math.max(0,i-99),cnt=i-s+1;
      if(cnt<20)continue;
      let sum=0;for(let k=s;k<=i;k++)sum+=(closes[k]-e200[k]);
      const mean=sum/cnt;
      let vSum=0;for(let k=s;k<=i;k++){const d=(closes[k]-e200[k])-mean;vSum+=d*d}
      sigma[i]=Math.sqrt(vSum/cnt);
    }

    const atr22=calcWilderAtr(bars,22);
    const chanLo=new Array(n).fill(0),chanHi=new Array(n).fill(0),chanDir=new Array(n).fill(1);
    for(let i=0;i<n;i++){
      const s=Math.max(0,i-21);
      let hh=-1e18,ll=1e18;
      for(let k=s;k<=i;k++){if(bars[k].c>hh)hh=bars[k].c;if(bars[k].c<ll)ll=bars[k].c}
      const ls=hh-atr22[i]*3.0,ss=ll+atr22[i]*3.0;
      if(i===0){chanLo[i]=ls;chanHi[i]=ss;chanDir[i]=1}
      else{
        const pls=chanLo[i-1],pss=chanHi[i-1];
        chanLo[i]=bars[i-1].c>pls?Math.max(ls,pls):ls;
        chanHi[i]=bars[i-1].c<pss?Math.min(ss,pss):ss;
        if(bars[i].c>pss)chanDir[i]=1;
        else if(bars[i].c<pls)chanDir[i]=-1;
        else chanDir[i]=chanDir[i-1];
      }
    }
    const adx=calcAdx(bars,14);

    /* 前一根已闭合 4H K 线成交分布重心 POC（由子周期棒近似构建 12 分箱分布，零额外网络请求） */
    const srcPoc=Array.isArray(pocBars)&&pocBars.length?pocBars:bars;
    const buckets=new Map();
    for(const b of srcPoc){
      const b4t=Math.floor(b.t/14400000)*14400000;
      let arr=buckets.get(b4t);
      if(!arr){arr=[];buckets.set(b4t,arr)}
      arr.push(b);
    }
    const bucketPoc=new Map();
    for(const [b4t,subs] of buckets.entries()){
      let lo=1e18,hi=-1e18;
      for(const x of subs){if(x.l<lo)lo=x.l;if(x.h>hi)hi=x.h}
      if(!(hi>lo)){bucketPoc.set(b4t,subs[subs.length-1].c);continue}
      const bins=new Array(12).fill(0),step=(hi-lo)/12;
      for(const x of subs){
        const vol=(x.q>0?x.q:(x.v>0?x.v*x.c:1));
        const typ=(x.h+x.l+x.c)/3;
        const pts=[[x.l+(x.h-x.l)*0.25,0.2],[typ,0.6],[x.l+(x.h-x.l)*0.75,0.2]];
        for(const [px,wt] of pts){
          const bi=Math.min(11,Math.max(0,Math.floor((px-lo)/step)));
          bins[bi]+=vol*wt;
        }
      }
      let best=0;for(let bi=1;bi<12;bi++)if(bins[bi]>bins[best])best=bi;
      bucketPoc.set(b4t,lo+(best+0.5)*step);
    }
    const poc4h=bars.map(b=>{
      const prev4t=Math.floor(b.t/14400000)*14400000-14400000;
      return bucketPoc.get(prev4t)??null;
    });

    const last=n-1,cNow=closes[last],mNow=e200[last],sNow=sigma[last];
    const zNow=sNow>0?(cNow-mNow)/sNow:0;
    const pocNow=poc4h[last];
    const pocZ=(pocNow!=null&&sNow>0)?(pocNow-mNow)/sNow:null;
    let avgV20=0,vNow=bars[last].q||bars[last].v*cNow||1;
    const vs=Math.max(0,last-20);
    for(let k=vs;k<last;k++)avgV20+=(bars[k].q||bars[k].v*bars[k].c||0);
    avgV20=last>vs?avgV20/(last-vs):vNow;
    let volRatio=avgV20>0?vNow/avgV20:1;
    /* 当前实时K线刚开盘时成交量不足前20根均量的40%，回退采用最新已收盘K线评估量能，避免误报0.05x */
    if(last>=22&&volRatio<0.4){
      const vClosed=bars[last-1].q||bars[last-1].v*bars[last-1].c||0;
      const vsClosed=Math.max(0,last-21);
      let avgClosed=0;
      for(let k=vsClosed;k<last-1;k++)avgClosed+=(bars[k].q||bars[k].v*bars[k].c||0);
      avgClosed=(last-1)>vsClosed?avgClosed/(last-1-vsClosed):vClosed;
      if(avgClosed>0)volRatio=vClosed/avgClosed;
    }
    const bws=[];for(let k=Math.max(20,last-100);k<=last;k++)if(sigma[k]>0&&closes[k]>0)bws.push(sigma[k]/closes[k]);
    bws.sort((a,b)=>a-b);
    const medBw=bws.length?bws[Math.floor(bws.length/2)]:(sNow/Math.max(1e-9,cNow));
    const bwRatio=medBw>0?(sNow/Math.max(1e-9,cNow))/medBw:1;
    const slopeDir=e200[last]<e200[Math.max(0,last-10)]?-1:1;

    return {
      e200,sigma,chanLo,chanHi,chanDir,adx,poc4h,
      last,cNow,mNow,sNow,zNow,pocNow,pocZ,volRatio,bwRatio,slopeDir,
      state:(adx[last]??20)<28?'chop':'trend',
      chanDirNow:chanDir[last],
      chanStopNow:chanDir[last]===1?chanLo[last]:chanHi[last]
    };
  }
  /* 统一跨页面动态杠杆（1x~20x，默认 10x）仓位、保证金、逐仓强平参考与杠杆封顶核算函数（支持 fixed_margin 等额本金×杠杆 与 risk_budget 以损定仓双模式） */
  function calcPositionSizing(opts){
    opts=opts||{};
    const sizingMode=opts.sizingMode==='fixed_margin'?'fixed_margin':'risk_budget';
    const acct=Math.max(10,parseFloat(opts.accountUsd)||500);
    const leverage=(Number.isFinite(+opts.leverage)&&+opts.leverage>=1)?+opts.leverage:10;
    const en=parseFloat(opts.entry),sl=parseFloat(opts.sl);
    if(!(en>0&&sl>0)||en===sl)return null;
    const stopPct=(Number.isFinite(+opts.stopPct)&&+opts.stopPct>0)?+opts.stopPct:Math.abs(en-sl)/en;
    const costFrac=Math.max(0,(opts.costPct!=null&&Number.isFinite(+opts.costPct)?+opts.costPct:0.08))/100;
    const unitLoss=stopPct+costFrac;
    if(!(unitLoss>0))return null;
    const liqDistPct=Math.max(0.01,(1/leverage)-0.008); /* 10x 逐仓预估强平距离 ≈ 9.2%（扣 ~0.8% MMR + 手续费缓冲） */
    const isLong=(opts.side==='long'||(opts.side!=='short'&&sl<en));
    const liqPrice=isLong?Math.max(0,en*(1-liqDistPct)):en*(1+liqDistPct);
    const stopRoePct=stopPct*leverage*100;
    const unitLossRoePct=unitLoss*leverage*100;

    if(sizingMode==='fixed_margin'){
      const marginUsd=Math.max(10,parseFloat(opts.marginUsd)||acct);
      const notional=marginUsd*leverage;
      const effectiveRiskUsd=notional*unitLoss;
      const effectiveAccountScale=effectiveRiskUsd/marginUsd; /* 以单笔本金 marginUsd 为 1 个本金单位，totR === totUsd / marginUsd */
      const qty=notional/en;
      return {
        sizingMode,acct:marginUsd,marginUsd,baseRiskUsd:marginUsd,riskUsd:effectiveRiskUsd,scale:1.0,
        effectiveRiskUsd,effectiveAccountScale,stopPct,costFrac,unitLoss,
        notional,rawNotional:notional,capped:false,leverage,maxLev:leverage,realLev:leverage,qty,
        margin10x:marginUsd,marginPctOfAcct:100,liqDistPct,liqPrice,stopRoePct,unitLossRoePct,margin5x:notional/5
      };
    }

    const riskAcct=Math.max(100,parseFloat(opts.accountUsd)||5000);
    const baseRiskUsd=Math.max(1,parseFloat(opts.baseRiskUsd)||100);
    const scale=(Number.isFinite(+opts.riskScale)&&+opts.riskScale>0)?+opts.riskScale:1.0;
    const plannedRiskUsd=Math.max(0.5,baseRiskUsd*scale);
    const rawNotional=plannedRiskUsd/unitLoss;
    const baseMaxLev=opts.isStock?(parseFloat(opts.maxLevStock)||leverage):(parseFloat(opts.maxLevCrypto)||leverage);
    const maxLev=baseMaxLev*scale;
    const capNotional=riskAcct*maxLev;
    const applyCap=opts.applyCap!==false;
    const capped=applyCap&&rawNotional>capNotional;
    const notional=capped?capNotional:rawNotional;
    const effectiveRiskUsd=notional*unitLoss;
    const effectiveAccountScale=effectiveRiskUsd/baseRiskUsd;
    const qty=notional/en;
    const realLev=notional/riskAcct;
    const margin10x=notional/leverage;
    const marginPctOfAcct=margin10x/riskAcct*100;
    return {
      sizingMode,acct:riskAcct,marginUsd:margin10x,baseRiskUsd,riskUsd:plannedRiskUsd,scale,effectiveRiskUsd,effectiveAccountScale,
      stopPct,costFrac,unitLoss,notional,rawNotional,capped,leverage,maxLev,realLev,qty,
      margin10x,marginPctOfAcct,liqDistPct,liqPrice,stopRoePct,unitLossRoePct,margin5x:notional/5
    };
  }
  /* 结构优先·按计划最大损失反推允许杠杆：L_allowed = maxLossUsd / [marginUsd * (stopPct + costFrac)]
     优先保留完整结构失效位不缩窗/不强移 SL；仅计算计划风险（不含跳价/资金费/风险档保证）。 */
  function calcRiskAllowedLeverage(opts){
    opts=opts||{};
    const marginUsd=Math.max(10,parseFloat(opts.marginUsd)||500);
    const maxLossUsd=Math.max(5,parseFloat(opts.maxLossUsd)||100);
    const stopPct=parseFloat(opts.stopPct);
    const costFrac=Math.max(0,parseFloat(opts.costFrac)||0);
    const maxExchangeLev=Math.max(1,Math.min(125,Math.round(parseFloat(opts.maxExchangeLev)||20)));
    if(!(Number.isFinite(stopPct)&&stopPct>0))return null;
    const unitRiskPct=stopPct+costFrac;
    if(!(unitRiskPct>0))return null;
    const allowedLev=maxLossUsd/(marginUsd*unitRiskPct);
    const liqSafeLev=1/(stopPct+0.022);
    const effectiveAllowedLev=Math.min(allowedLev,maxExchangeLev,liqSafeLev);
    const ladder=Array.isArray(opts.ladder)&&opts.ladder.length
      ?opts.ladder.map(v=>Math.round(+v)).filter(v=>Number.isFinite(v)&&v>=1&&v<=maxExchangeLev).sort((a,b)=>a-b)
      :[3,5,10];
    const allowCustom=opts.allowCustom===true;
    let chosenLev=null;
    if(allowCustom){
      const fl=Math.floor(effectiveAllowedLev+1e-9);
      if(fl>=1)chosenLev=Math.min(maxExchangeLev,fl);
    }else{
      for(const lv of ladder){if(lv<=effectiveAllowedLev+1e-9)chosenLev=lv;}
    }
    if(chosenLev===null){
      const suggestedMarginAt1x=Math.floor((maxLossUsd/unitRiskPct)*100)/100;
      return {
        ok:false,reason:'below_1x_budget',marginUsd,maxLossUsd,stopPct,costFrac,unitRiskPct,
        allowedLev,liqSafeLev,effectiveAllowedLev,chosenLev:null,
        notional:0,plannedRiskUsd:marginUsd*unitRiskPct,suggestedMarginAt1x
      };
    }
    const notional=marginUsd*chosenLev;
    const plannedRiskUsd=notional*unitRiskPct;
    return {
      ok:true,reason:'ok',marginUsd,maxLossUsd,stopPct,costFrac,unitRiskPct,
      allowedLev,liqSafeLev,effectiveAllowedLev,chosenLev,
      notional,plannedRiskUsd,suggestedMarginAt1x:null
    };
  }
  /* 零前视波段锚定 AVWAP：严格仅在摆动高低点完全确认后 (i >= cand + sLen) 才切换锚点，保证任意前缀截断 100% 恒等 */
  function calcAnchoredVwap(bars,sLen=6){
    const len=Array.isArray(bars)?bars.length:0;
    const bull=new Array(len).fill(null),bear=new Array(len).fill(null);
    const bullAnchor=new Array(len).fill(0),bearAnchor=new Array(len).fill(0);
    if(!len)return {bull,bear,bullAnchor,bearAnchor};
    const L=Math.max(2,sLen|0);
    const typ=new Array(len),vol=new Array(len);
    for(let i=0;i<len;i++){
      const b=bars[i],tp=(b.h+b.l+b.c)/3;
      typ[i]=tp;
      vol[i]=b.v>0?b.v:(b.q>0&&tp>0?b.q/tp:0);
    }
    let loIdx=0,hiIdx=0;
    for(let i=0;i<len;i++){
      const cand=i-L;
      if(cand>=L){
        let isLo=true,gtLo=false,isHi=true,gtHi=false;
        const cl=bars[cand].l,ch=bars[cand].h;
        for(let k=1;k<=L;k++){
          const l1=bars[cand-k].l,l2=bars[cand+k].l;
          if(cl>l1||cl>l2)isLo=false;
          if(cl<l1||cl<l2)gtLo=true;
          const h1=bars[cand-k].h,h2=bars[cand+k].h;
          if(ch<h1||ch<h2)isHi=false;
          if(ch>h1||ch>h2)gtHi=true;
        }
        if(isLo&&gtLo)loIdx=cand;
        if(isHi&&gtHi)hiIdx=cand;
      }
      bullAnchor[i]=loIdx;
      bearAnchor[i]=hiIdx;
      if(i>=2){
        let pvL=0,vvL=0;
        for(let k=loIdx;k<=i;k++){pvL+=typ[k]*vol[k];vvL+=vol[k]}
        if(vvL>0)bull[i]=pvL/vvL;
        let pvH=0,vvH=0;
        for(let k=hiIdx;k<=i;k++){pvH+=typ[k]*vol[k];vvH+=vol[k]}
        if(vvH>0)bear[i]=pvH/vvH;
      }
    }
    return {bull,bear,bullAnchor,bearAnchor};
  }

  /* 因果区间成交量分布 Volume Profile：仅消费 [max(0,endIdx-win+1)..endIdx] 历史柱，输出 POC / 70% 价值区 VAH-VAL / HVN-LVN */
  function calcVolumeProfile(bars,endIdx,opts){
    if(!Array.isArray(bars)||!bars.length)return null;
    const eIdx=endIdx==null?bars.length-1:Math.min(bars.length-1,Math.max(0,endIdx|0));
    const win=Math.max(10,(opts&&opts.win)||72);
    const nBins=Math.max(8,(opts&&opts.bins)||24);
    const sIdx=Math.max(0,eIdx-win+1);
    let lo=Infinity,hi=-Infinity;
    for(let k=sIdx;k<=eIdx;k++){
      const b=bars[k];
      if(b.l<lo)lo=b.l;
      if(b.h>hi)hi=b.h;
    }
    if(!(hi>lo&&Number.isFinite(lo)&&Number.isFinite(hi))){
      const px=bars[eIdx].c;
      return {poc:px,vah:px,val:px,pocShare:1,lo:px,hi:px,step:0,tot:0,hist:[],hvns:[],lvns:[]};
    }
    const step=(hi-lo)/nBins;
    const hist=new Array(nBins).fill(0);
    for(let k=sIdx;k<=eIdx;k++){
      const b=bars[k],tp=(b.h+b.l+b.c)/3;
      const vk=b.v>0?b.v:(b.q>0&&tp>0?b.q/tp:0);
      if(!(vk>0))continue;
      const b0=Math.min(nBins-1,Math.max(0,Math.floor((b.l-lo)/step)));
      const b1=Math.min(nBins-1,Math.max(0,Math.floor((b.h-lo)/step)));
      const wRange=(vk*0.5)/(b1-b0+1);
      for(let bi=b0;bi<=b1;bi++)hist[bi]+=wRange;
      const bt=Math.min(nBins-1,Math.max(0,Math.floor((tp-lo)/step)));
      hist[bt]+=vk*0.5;
    }
    let tot=0,pocBin=0;
    for(let bi=0;bi<nBins;bi++){
      tot+=hist[bi];
      if(hist[bi]>hist[pocBin])pocBin=bi;
    }
    if(!(tot>0)){
      const px=bars[eIdx].c;
      return {poc:px,vah:hi,val:lo,pocShare:0,lo,hi,step,tot:0,hist,hvns:[],lvns:[]};
    }
    let vaLo=pocBin,vaHi=pocBin,acc=hist[pocBin];
    const target=tot*0.70;
    while(acc<target&&(vaLo>0||vaHi<nBins-1)){
      const upV=vaHi+1<nBins?hist[vaHi+1]:-1;
      const dnV=vaLo-1>=0?hist[vaLo-1]:-1;
      if(upV>=dnV){vaHi++;acc+=Math.max(0,upV)}
      else{vaLo--;acc+=Math.max(0,dnV)}
    }
    const meanBin=tot/nBins;
    const hvns=[],lvns=[];
    for(let bi=0;bi<nBins;bi++){
      const center=lo+(bi+0.5)*step,dens=hist[bi]/meanBin;
      if(dens>=1.35)hvns.push({price:center,density:dens});
      else if(dens<=0.60&&bi>=vaLo&&bi<=vaHi)lvns.push({price:center,density:dens});
    }
    return {
      poc:lo+(pocBin+0.5)*step,
      val:lo+vaLo*step,
      vah:lo+(vaHi+1)*step,
      pocShare:hist[pocBin]/tot,
      lo,hi,step,tot,hist,hvns,lvns
    };
  }

  /* 评估从入场价到 TP1 路径上的筹码阻力墙峰值密度与低量真空通道均值密度（严格计算路径与历史区间交集，禁止越界钳制边缘箱） */
  function evalPathwayProfile(vp,entry,targetPx,atr,side){
    if(!vp||!(vp.tot>0)||!(vp.step>0)||!Array.isArray(vp.hist)||!vp.hist.length){
      return {poc:vp?.poc??null,vah:vp?.vah??null,val:vp?.val??null,maxPathDensity:0,meanPathDensity:0,pathCoverage:0,outOfProfile:true,heavyWall:false,extremeWall:false,lvnCorridor:false,inValueSupport:true};
    }
    const nBins=vp.hist.length,meanBin=vp.tot/nBins;
    const vpHi=typeof vp.hi==='number'&&Number.isFinite(vp.hi)?vp.hi:(vp.lo+nBins*vp.step);
    const pMin=Math.min(entry,targetPx),pMax=Math.max(entry,targetPx),span=pMax-pMin;
    const z0=pMin+span*0.15,z1=pMin+span*0.85;
    const a=atr>0?atr:0;
    const inValueSupport=side==='long'?(entry>=vp.val-a*0.25):(entry<=vp.vah+a*0.25);
    const ov0=Math.max(z0,vp.lo),ov1=Math.min(z1,vpHi);
    const pathSpan=Math.max(1e-9,z1-z0);
    const overlapSpan=Math.max(0,ov1-ov0);
    /* 路径完全落在历史 72 柱价格分布区间之外（突破真空区）：严禁把身后边缘分箱钳制投射为前方阻力墙 */
    if(!(overlapSpan>0)){
      return {
        poc:vp.poc,vah:vp.vah,val:vp.val,pocShare:vp.pocShare,
        maxPathDensity:0,meanPathDensity:0,pathCoverage:0,outOfProfile:true,
        heavyWall:false,extremeWall:false,lvnCorridor:false,inValueSupport
      };
    }
    const pathCoverage=Math.min(1,overlapSpan/pathSpan);
    const b0=Math.min(nBins-1,Math.max(0,Math.floor((ov0-vp.lo)/vp.step)));
    const b1=Math.min(nBins-1,Math.max(b0,Math.floor((Math.max(ov0,ov1-1e-12)-vp.lo)/vp.step)));
    let maxV=0,sumV=0,cnt=0;
    for(let bi=b0;bi<=b1;bi++){
      const v=vp.hist[bi];
      if(v>maxV)maxV=v;
      sumV+=v;cnt++;
    }
    const maxPathDensity=cnt>0&&meanBin>0?(maxV/meanBin):0;
    const meanPathDensity=cnt>0&&meanBin>0?(((sumV/cnt)/meanBin)*pathCoverage):0;
    const heavyWall=maxPathDensity>2.10;
    const extremeWall=maxPathDensity>2.25&&meanPathDensity>1.35;
    const lvnCorridor=pathCoverage>=0.5&&!heavyWall&&meanPathDensity<=1.15;
    return {
      poc:vp.poc,vah:vp.vah,val:vp.val,pocShare:vp.pocShare,
      maxPathDensity,meanPathDensity,pathCoverage,outOfProfile:false,
      heavyWall,extremeWall,lvnCorridor,inValueSupport
    };
  }

  return {analyze,calcRegimeSwitch,calcPositionSizing,calcRiskAllowedLeverage,ema:calcEma,wilderAtr:calcWilderAtr,rsi:calcRsi,adx:calcAdx,
    anchoredVwap:calcAnchoredVwap,volumeProfile:calcVolumeProfile,evalPathwayProfile,
    /* V1 统一指标库：图表/清算页/作战室共用，口径显式命名（smaAtr=SMC 结构用简单均值 ATR，wilderAtr=RegimeSwitch/决策用 Wilder ATR） */
    smaAtr:atr,sma:calcSma,rollingVwap:calcRollingVwap};
})();

/* ---------- 详情页面板 + 以损定量风控速算 ---------- */
const clampRiskLev=v=>{const n=Math.round(parseFloat(v));return (Number.isFinite(n)&&n>=1)?Math.min(20,n):10;};
const SMCUI={cache:new Map(),loading:false,sym:null,showFar:false,tf:'15m',reqId:0};
const RISK={sym:null,side:'long',entry:'',sl:'',tp:'',tp2:'',accountUsd:500,maxLossUsd:100,leverage:10,riskUsd:100,feePct:0.08,riskScale:1,planCtx:null,note:''};
try{
  const savedRisk=JSON.parse(localStorage.getItem('oif_risk_cfg')||'null');
  if(savedRisk){
    if(savedRisk.sizingMode==='fixed_margin'||savedRisk.sizingMode==='risk_budget')RISK.sizingMode=savedRisk.sizingMode;
    const minAcct=RISK.sizingMode==='fixed_margin'?10:100;
    if(Number.isFinite(+savedRisk.accountUsd)&&+savedRisk.accountUsd>=minAcct)RISK.accountUsd=+savedRisk.accountUsd;
    if(Number.isFinite(+savedRisk.maxLossUsd)&&+savedRisk.maxLossUsd>=5)RISK.maxLossUsd=+savedRisk.maxLossUsd;
    if(Number.isFinite(+savedRisk.orderLev)&&+savedRisk.orderLev>=1)RISK.leverage=clampRiskLev(savedRisk.orderLev);
    if(Number.isFinite(+savedRisk.riskUsd)&&+savedRisk.riskUsd>0)RISK.riskUsd=+savedRisk.riskUsd;
    if(Number.isFinite(+savedRisk.feePct)&&+savedRisk.feePct>=0)RISK.feePct=+savedRisk.feePct;
  }
}catch(e){}

function smcFmtPx(v){
  if(v==null||!isFinite(v))return '—';
  const a=Math.abs(v);
  if(a>=1000)return (+v).toFixed(1);
  if(a>=10)return (+v).toFixed(3);
  return (+(+v).toPrecision(4)).toString();
}
function smcRawPx(v){
  if(v==null||!isFinite(v)||v<=0)return '';
  const a=Math.abs(v);
  return a>=1000?(+v).toFixed(2):a>=1?(+v).toFixed(4):(+v).toPrecision(5);
}

function smcMount(){
  const host=$('#lsFold');
  if(!host)return;
  if(!$('#smcFold')){
    const d=document.createElement('details');
    d.id='smcFold';d.className='fold';d.open=false;
    d.innerHTML='<summary>SMC 结构与近端关键位 <span id="smcStamp">15m · 待加载</span></summary><div id="smcBody" class="fold-body"></div>';
    host.parentNode.insertBefore(d,host.nextSibling);
    d.ontoggle=()=>{if(d.open)smcRender()};
  }
  if(!$('#riskFold')){
    const r=document.createElement('details');
    r.id='riskFold';r.className='fold';r.open=true;
    r.innerHTML='<summary>计划风险与仓位 <span id="riskStamp">按结构失效位测算仓位</span></summary><div id="riskBody" class="fold-body"></div><p class="mut riskNote">仅作计划测算。跳价、滑点和资金费可能使实际损失超过预算。</p>';
    const smcEl=$('#smcFold')||host;
    smcEl.parentNode.insertBefore(r,smcEl.nextSibling);
    riskRender();
  }
}

async function smcEnsureData(sym,tf,preloadedBars){
  tf=tf||SMCUI.tf||'15m';
  const key=sym+'|'+tf;
  const hit=SMCUI.cache.get(key);
  if(hit&&Date.now()-hit.t<3*60*1000&&!Array.isArray(preloadedBars))return hit.res;
  /* 若调用方（如 dtTacticalLoad）已拉取同周期 K 线，直接复用，消除重复网络请求 */
  if(Array.isArray(preloadedBars)&&preloadedBars.length>=35){
    const res=SmcCore.analyze(preloadedBars,{sLen:10});
    if(res){
      SMCUI.cache.set(key,{t:Date.now(),res});
      while(SMCUI.cache.size>120)SMCUI.cache.delete(SMCUI.cache.keys().next().value);
      return res;
    }
  }
  /* 同一 sym|tf 的在途请求去重：切周期时 dtTacticalLoad 与 smcRender 会同时调用，原先最多发 3 个相同请求 */
  const pend=(SMCUI.pending||(SMCUI.pending=new Map()));
  if(pend.has(key))return pend.get(key);
  const job=(async()=>{
  const ks=await jget(`${API}/fapi/v1/klines?symbol=${encodeURIComponent(sym)}&interval=${tf}&limit=320`,20000);
  const bars=ks.map(k=>({t:k[0],o:+k[1],h:+k[2],l:+k[3],c:+k[4],v:+k[5]}));
  const res=SmcCore.analyze(bars,{sLen:10});
  if(!res)throw new Error('K线不足');
  SMCUI.cache.set(key,{t:Date.now(),res});
  /* 缓存上限 120 条（按插入顺序淘汰最旧；决策页每轮会写入约 46 条），避免长时间扫榜无限增长 */
  while(SMCUI.cache.size>120)SMCUI.cache.delete(SMCUI.cache.keys().next().value);
  return res;
  })().finally(()=>pend.delete(key));
  pend.set(key,job);
  return job;
}

async function smcRender(){
  const body=$('#smcBody');if(!body)return;
  const sym=(typeof S!=='undefined'&&S.dt&&S.dt.sym)||null;
  const reqId=SMCUI.reqId=(SMCUI.reqId||0)+1;
  if(!sym){body.innerHTML='<p class="muted hint">先选择币种</p>';return}
  SMCUI.sym=sym;
  const reqTf=SMCUI.tf||'15m';
  const isCurrent=()=>reqId===SMCUI.reqId&&(typeof S==='undefined'||!S.dt||S.dt.sym===sym)&&(SMCUI.tf||'15m')===reqTf;
  const key=sym+'|'+reqTf;
  const hit=SMCUI.cache.get(key);
  if(hit&&Date.now()-hit.t<3*60*1000){
    smcPaint(hit.res);
    riskAutoSeed(sym,hit.res);
    if(typeof dtTacticalDraw==='function')dtTacticalDraw();
    return;
  }
  body.innerHTML='<p class="muted hint"><span class="spin"></span> 计算 '+reqTf+' 结构与关键流动性位…</p>';
  try{
    const res=await smcEnsureData(sym,reqTf);
    /* 修复竞态：同时校验请求代次、币种与周期，避免晚返回的成功或失败结果覆盖当前面板 */
    if(!isCurrent())return;
    smcPaint(res);
    riskAutoSeed(sym,res);
    if(typeof dtTacticalDraw==='function')dtTacticalDraw();
  }catch(e){
    if(!isCurrent())return;
    body.innerHTML='<p class="muted hint"></p>';
    if(body.firstChild)body.firstChild.textContent='计算失败：'+e.message;
  }
}

function smcBuildRows(r){
  const rows=[];
  for(const o of r.obs){
    if(o.state===2)continue;
    rows.push({k:o.dir===1?'需求 OB':'供给 OB',cls:o.dir===1?'up':'down',top:o.top,bottom:o.bottom,state:o.state===0?'新鲜':'已测试',dir:o.dir,kind:'ob'});
  }
  for(const f of r.fvgs){
    if(f.state===2)continue;
    rows.push({k:(f.dir===1?'看涨 FVG':'看跌 FVG'),cls:f.dir===1?'up':'down',top:f.top,bottom:f.bottom,state:f.state===0?'未回补':'失衡翻转',dir:f.dir,kind:'fvg'});
  }
  for(const e of r.eq){
    if(e.swept)continue;
    const isUp=e.price>=r.lastClose;
    rows.push({k:e.type+(isUp?' (上方BSL)':' (下方SSL)'),cls:isUp?'down':'up',top:e.price,bottom:e.price,state:'未扫挂单',dir:0,kind:'liq'});
  }
  for(const b of (r.bsl||[]).slice(0,2)){
    if(!rows.some(x=>x.kind==='liq'&&Math.abs(x.top-b.price)/r.lastClose<0.002))
      rows.push({k:'前高流动性 (BSL)',cls:'down',top:b.price,bottom:b.price,state:'未扫前高',dir:0,kind:'liq'});
  }
  for(const s of (r.ssl||[]).slice(0,2)){
    if(!rows.some(x=>x.kind==='liq'&&Math.abs(x.top-s.price)/r.lastClose<0.002))
      rows.push({k:'前低流动性 (SSL)',cls:'up',top:s.price,bottom:s.price,state:'未扫前低',dir:0,kind:'liq'});
  }
  if(r.avwap){
    if(r.avwap.bull>0)rows.push({k:'多头锚定 AVWAP',cls:'up',top:r.avwap.bull,bottom:r.avwap.bull,state:r.lastClose>=r.avwap.bull?'成本支撑上方':'跌破波段均价',dir:1,kind:'avwap'});
    if(r.avwap.bear>0)rows.push({k:'空头锚定 AVWAP',cls:'down',top:r.avwap.bear,bottom:r.avwap.bear,state:r.lastClose<=r.avwap.bear?'空头成本压制':'收复空头均价',dir:-1,kind:'avwap'});
  }
  if(r.vp&&r.vp.poc>0){
    rows.push({k:'筹码峰 (72柱 POC)',cls:'mut',top:r.vp.poc,bottom:r.vp.poc,state:'最大成交密集位',dir:r.lastClose>=r.vp.poc?1:-1,kind:'vp'});
    if(r.vp.val>0&&r.vp.vah>r.vp.val){
      rows.push({k:'价值区下沿 (VAL)',cls:'up',top:r.vp.val,bottom:r.vp.val,state:'70%筹码下界',dir:1,kind:'vp'});
      rows.push({k:'价值区上沿 (VAH)',cls:'down',top:r.vp.vah,bottom:r.vp.vah,state:'70%筹码上界',dir:-1,kind:'vp'});
    }
  }
  rows.sort((a,b)=>Math.abs((a.top+a.bottom)/2-r.lastClose)-Math.abs((b.top+b.bottom)/2-r.lastClose));
  return rows;
}

function smcPaint(r){
  const body=$('#smcBody');if(!body)return;
  const stamp=$('#smcStamp');
  if(stamp)stamp.textContent=SMCUI.tf+' · 评分 '+r.score+' · '+new Date().toTimeString().slice(0,5);
  const px=smcFmtPx;
  const dirTxt=r.dir===1?'<span class="up">上升结构</span>':(r.dir===-1?'<span class="down">下降结构</span>':'<span class="muted">未定</span>');
  const ev=r.lastEvent?(r.lastEvent.type+' @ '+px(r.lastEvent.price)):'—';
  const pd=r.pdPos==null?null:Math.max(0,Math.min(1,r.pdPos));
  const sc=r.score,cls=sc>=70?'up':(sc<45?'down':'');
  const tfBtns=['15m','1h','4h'].map(t=>'<button type="button" data-smc-tf="'+t+'"'+(SMCUI.tf===t?' class="on"':'')+'>'+t+'</button>').join('');
  let h='<div class="row" style="margin-bottom:6px"><div class="seg">'+tfBtns+'</div>'+dirTxt+
    '<span class="muted" style="font-size:11px">最近 '+ev+'</span>'+
    '<span class="r '+cls+'" style="margin-left:auto;font-weight:700">共振 '+sc+'/100</span></div>';
  h+='<div class="smc-bar"><i style="width:'+sc+'%"></i></div>';
  h+='<p class="muted hint" style="margin:4px 0 6px;font-size:10.5px">'+(r.scoreParts.length?r.scoreParts.join(' · '):'结构等待明确方向')+' · ATR '+px(r.atr)+' ('+(r.lastClose>0?(r.atr/r.lastClose*100).toFixed(2):'—')+'%)</p>';
  if(pd!=null){
    h+='<div class="smc-pd"><span class="smc-pd-fill" style="left:'+(pd*100).toFixed(1)+'%"></span>'+
      '<span class="smc-pd-l">折价区 (&lt;50%)</span><span class="smc-pd-m">平衡</span><span class="smc-pd-r">溢价区 (&gt;50%)</span></div>';
    h+='<p class="muted hint" style="font-size:10.5px">当前位置 '+(pd*100).toFixed(0)+'% · 摆动区间 '+px(r.swingLow)+'–'+px(r.swingHigh)+'</p>';
  }
  const allRows=smcBuildRows(r);
  const maxDist=Math.max(r.atr*4,r.lastClose*0.08);
  const nearRows=allRows.filter(x=>Math.abs((x.top+x.bottom)/2-r.lastClose)<=maxDist);
  const shown=(SMCUI.showFar?allRows:nearRows).slice(0,10);
  const hiddenCount=Math.max(0,allRows.length-nearRows.length);
  h+='<div class="row" style="margin:6px 0 4px;justify-content:space-between"><span class="mut">关键结构位（点按钮一键填入下方风控算仓）</span>'+
    (hiddenCount>0?'<button type="button" class="btn mini" id="smcToggleFar">'+(SMCUI.showFar?'仅看近端实战位 (±8%/4ATR)':'展开远端结构 (+'+hiddenCount+'条)')+'</button>':'')+'</div>';
  h+='<div class="tblwrap"><table class="tbl"><thead><tr><th>类型</th><th>价格区间</th><th>状态</th><th>距现价</th><th>快捷算仓</th></tr></thead><tbody>';
  if(!shown.length)h+='<tr><td colspan="5" class="muted" style="text-align:center;padding:10px">'+(allRows.length?'现价 ±8% 内无近端结构，可点右上展开远端结构':'暂无有效结构区域')+'</td></tr>';
  for(const x of shown){
    const mid=(x.top+x.bottom)/2,d=(mid/r.lastClose-1)*100;
    const slRef=x.dir===1?Math.max(0,x.bottom-r.atr*0.15):(x.dir===-1?x.top+r.atr*0.15:mid);
    const rng=Math.abs(x.top-x.bottom)<1e-9?px(x.top):(px(x.bottom)+'–'+px(x.top));
    h+='<tr><td class="'+x.cls+'">'+x.k+'</td><td>'+rng+'</td><td class="muted">'+x.state+'</td>'+
      '<td class="'+(d>=0?'up':'down')+'">'+(d>=0?'+':'')+d.toFixed(2)+'%</td>'+
      '<td><div class="smc-act">'+
        (x.kind!=='liq'?'<button type="button" data-rk-en="'+smcRawPx(mid)+'" title="将区间中轴填入入场价">入场</button>':'')+
        '<button type="button" data-rk-sl="'+smcRawPx(slRef)+'" title="将该结构外沿填入止损价">止损</button>'+
        '<button type="button" data-rk-tp="'+smcRawPx(mid)+'" title="将该流动性/区间填入目标价">目标</button>'+
      '</div></td></tr>';
  }
  h+='</tbody></table></div>';
  h+='<p class="muted hint" style="margin-top:6px">口径：合约 '+SMCUI.tf+' K线 320 根 · 摆动长度 10 · 已突破/已扫过的历史 EQH/EQL 自动剔除，默认仅展示 ±8%（或 4×ATR）内的近端可挂单区域。</p>';
  body.innerHTML=h;
  body.querySelectorAll('[data-smc-tf]').forEach(b=>b.onclick=()=>{
    SMCUI.tf=b.dataset.smcTf;
    if(typeof dtTacticalLoad==='function'&&typeof S!=='undefined'&&S.dt&&S.dt.sym&&S.tac&&S.tac.tf!==SMCUI.tf){
      dtTacticalLoad(S.dt.sym,SMCUI.tf);
    }
    smcRender();
  });
  const tfBtn=body.querySelector('#smcToggleFar');
  if(tfBtn)tfBtn.onclick=()=>{SMCUI.showFar=!SMCUI.showFar;smcPaint(r)};
  body.querySelectorAll('[data-rk-en],[data-rk-sl],[data-rk-tp]').forEach(b=>b.onclick=()=>{
    RISK.planCtx=null;RISK.riskScale=1;
    if(b.dataset.rkEn)RISK.entry=b.dataset.rkEn;
    if(b.dataset.rkSl)RISK.sl=b.dataset.rkSl;
    if(b.dataset.rkTp)RISK.tp=b.dataset.rkTp;
    const en=+RISK.entry,sl=+RISK.sl;
    if(en>0&&sl>0)RISK.side=sl<en?'long':'short';
    RISK.note='已从 SMC 表格填入点位';
    riskRender();
    if(typeof dtTacticalDraw==='function')dtTacticalDraw();
  });
}

/* ---------- 以损定量风控与仓位速算器 ---------- */
function riskAutoSeed(sym,r,force){
  if(!sym||!r||!(r.lastClose>0))return;
  if(!force&&RISK.sym===sym&&RISK.entry&&RISK.sl){riskRender();return}
  RISK.planCtx=null;RISK.riskScale=1;
  const side=force&&RISK.sym===sym?RISK.side:(r.dir===-1?'short':'long');
  const px=r.lastClose,atr=r.atr||px*0.015;
  const sMode=RISK.sizingMode||(typeof DECIDE!=='undefined'&&DECIDE?.sizingMode)||'risk_budget';
  const isFixed=sMode==='fixed_margin';
  const acctNow=(Number.isFinite(+RISK.accountUsd)&&+RISK.accountUsd>=10)?+RISK.accountUsd:((typeof DECIDE!=='undefined'&&Number.isFinite(+DECIDE.accountUsd)&&+DECIDE.accountUsd>=10)?+DECIDE.accountUsd:500);
  const maxLossNow=(Number.isFinite(+RISK.maxLossUsd)&&+RISK.maxLossUsd>=5)?+RISK.maxLossUsd:((typeof DECIDE!=='undefined'&&Number.isFinite(+DECIDE.maxLossUsd)&&+DECIDE.maxLossUsd>=5)?+DECIDE.maxLossUsd:100);
  const levNow=clampRiskLev(RISK.leverage||(typeof DECIDE!=='undefined'&&DECIDE?.orderLev)||10);
  const liqSafeCap=Math.max(0.015,(1/levNow)-0.022);
  const feeFracNow=(Number.isFinite(+RISK.feePct)?+RISK.feePct:0.08)/100+0.0002;
  const fixedMaxStopPct=isFixed?Math.max(0.004,Math.min(Math.min(0.070,liqSafeCap),maxLossNow/(acctNow*levNow)-feeFracNow-0.0001)):Math.min(0.08,liqSafeCap);
  let sl,tp,noteParts=[];
  if(side==='long'){
    const bullOb=r.obs.filter(o=>o.dir===1&&o.state!==2&&o.bottom<px&&px-o.bottom<=Math.min(Math.max(atr*4,px*0.08),px*fixedMaxStopPct)).sort((a,b)=>b.top-a.top)[0];
    if(bullOb){sl=bullOb.bottom-atr*0.15;noteParts.push('止损取近端需求OB下沿-0.15ATR')}
    else if(isFixed){const sd=Math.min(atr*1.15,px*fixedMaxStopPct*0.92);sl=px-sd;noteParts.push('精准结构止损（严控'+levNow+'x计划风险≤$'+Math.round(maxLossNow)+'）')}
    else{sl=px-atr*1.5;noteParts.push('止损取现价-1.5ATR参考')}
    const bsl=(r.bsl&&r.bsl[0]?.price)||(r.eq.find(e=>!e.swept&&e.price>px)?.price);
    const whaleS=typeof whaleGetCoinSummary==='function'?whaleGetCoinSummary(sym)?.nearShortPx:null;
    if(bsl&&bsl>px){tp=bsl;noteParts.push('目标取上方未扫BSL前高')}
    else if(whaleS&&whaleS>px){tp=whaleS;noteParts.push('目标取HL空单强平簇')}
    else{tp=px+(px-sl)*2;noteParts.push('目标取2R参考')}
  }else{
    const bearOb=r.obs.filter(o=>o.dir===-1&&o.state!==2&&o.top>px&&o.top-px<=Math.min(Math.max(atr*4,px*0.08),px*fixedMaxStopPct)).sort((a,b)=>a.bottom-b.bottom)[0];
    if(bearOb){sl=bearOb.top+atr*0.15;noteParts.push('止损取近端供给OB上沿+0.15ATR')}
    else if(isFixed){const sd=Math.min(atr*1.15,px*fixedMaxStopPct*0.92);sl=px+sd;noteParts.push('精准结构止损（严控'+levNow+'x计划风险≤$'+Math.round(maxLossNow)+'）')}
    else{sl=px+atr*1.5;noteParts.push('止损取现价+1.5ATR参考')}
    const ssl=(r.ssl&&r.ssl[0]?.price)||(r.eq.find(e=>!e.swept&&e.price<px)?.price);
    const whaleL=typeof whaleGetCoinSummary==='function'?whaleGetCoinSummary(sym)?.nearLongPx:null;
    if(ssl&&ssl<px){tp=ssl;noteParts.push('目标取下方未扫SSL前低')}
    else if(whaleL&&whaleL<px){tp=whaleL;noteParts.push('目标取HL多单强平簇')}
    else{tp=Math.max(px*0.1,px-(sl-px)*2);noteParts.push('目标取2R参考')}
  }
  RISK.sym=sym;RISK.side=side;
  RISK.entry=smcRawPx(px);RISK.sl=smcRawPx(sl);RISK.tp=smcRawPx(tp);RISK.tp2='';
  RISK.note=noteParts.join(' · ');
  riskRender();
}

function riskSaveCfg(opts){
  opts=opts||{};
  try{
    const prev=JSON.parse(localStorage.getItem('oif_risk_cfg')||'{}')||{};
    const sMode=RISK.sizingMode||(typeof DECIDE!=='undefined'&&DECIDE?.sizingMode)||'risk_budget';
    const minAcct=sMode==='fixed_margin'?10:100;
    const acct=(sMode==='fixed_margin'&&Number.isFinite(+RISK.accountUsd)&&+RISK.accountUsd>=minAcct)
      ?+RISK.accountUsd
      :((typeof DECIDE!=='undefined'&&Number.isFinite(+DECIDE.accountUsd)&&+DECIDE.accountUsd>=minAcct)?+DECIDE.accountUsd:((Number.isFinite(+prev.accountUsd)&&+prev.accountUsd>=minAcct)?+prev.accountUsd:(Math.max(minAcct,+RISK.accountUsd||500))));
    RISK.accountUsd=acct;
    const maxLossVal=(Number.isFinite(+RISK.maxLossUsd)&&+RISK.maxLossUsd>=5)?+RISK.maxLossUsd:((typeof DECIDE!=='undefined'&&Number.isFinite(+DECIDE.maxLossUsd)&&+DECIDE.maxLossUsd>=5)?+DECIDE.maxLossUsd:100);
    RISK.maxLossUsd=maxLossVal;
    /* 全局杠杆上限仅在用户显式点选/输入杠杆时才写回；从 C1 卡片带入的单笔推荐杠杆(RISK.leverage)只用于作战室试算，
       修改本金/止损上限/费率等其它字段时严禁把它回写成全局 orderLev（否则政策指纹被切碎） */
    const globalLev=clampRiskLev((typeof DECIDE!=='undefined'&&DECIDE?.orderLev)||prev.orderLev||RISK.leverage||10);
    const levVal=opts.levExplicit?clampRiskLev(RISK.leverage||globalLev):globalLev;
    if(opts.levExplicit)RISK.leverage=levVal;
    /* 保证金与以损定仓预算彻底隔离：非定损字段（如费率、模式切换、杠杆、本金）绝不得改写全局 riskUsd */
    const prevRisk=(typeof DECIDE!=='undefined'&&Number.isFinite(+DECIDE.riskUsd)&&+DECIDE.riskUsd>0)
      ?+DECIDE.riskUsd
      :((Number.isFinite(+prev.riskUsd)&&+prev.riskUsd>0)?+prev.riskUsd:100);
    const allowRiskWrite=!opts.field||opts.field==='riskUsd';
    const baseRisk=(allowRiskWrite&&Number.isFinite(+RISK.riskUsd)&&+RISK.riskUsd>0)?+RISK.riskUsd:prevRisk;
    RISK.riskUsd=baseRisk;
    const next={...prev,accountUsd:acct,maxLossUsd:maxLossVal,orderLev:levVal,riskUsd:baseRisk,feePct:+RISK.feePct,sizingMode:sMode};
    localStorage.setItem('oif_risk_cfg',JSON.stringify(next));
    if(typeof DECIDE!=='undefined'&&DECIDE){
      const nextFee=(Number.isFinite(+RISK.feePct)&&+RISK.feePct>=0)?+RISK.feePct:DECIDE.feePct;
      const policyChanged=(
        DECIDE.accountUsd!==acct||
        (sMode==='fixed_margin'&&DECIDE.maxLossUsd!==maxLossVal)||
        (sMode==='risk_budget'&&allowRiskWrite&&Number.isFinite(baseRisk)&&baseRisk>0&&DECIDE.riskUsd!==baseRisk)||
        DECIDE.orderLev!==levVal||
        DECIDE.sizingMode!==sMode||
        DECIDE.feePct!==nextFee
      );
      if(allowRiskWrite&&Number.isFinite(baseRisk)&&baseRisk>0)DECIDE.riskUsd=baseRisk;
      if(Number.isFinite(+RISK.feePct)&&+RISK.feePct>=0)DECIDE.feePct=+RISK.feePct;
      DECIDE.accountUsd=acct;
      DECIDE.maxLossUsd=maxLossVal;
      DECIDE.orderLev=levVal;
      DECIDE.maxLevCrypto=levVal;
      DECIDE.maxLevStock=levVal;
      DECIDE.sizingMode=sMode;
      if(policyChanged&&typeof DECIDE.onPolicyChanged==='function')DECIDE.onPolicyChanged('smc_risk_cfg');
    }
  }catch(e){}
}

function riskCalc(){
  const pCtx=(RISK.planCtx&&(!RISK.sym||RISK.planCtx.sym===RISK.sym))?RISK.planCtx:null;
  const sMode=pCtx?.sizingMode||RISK.sizingMode||(typeof DECIDE!=='undefined'&&DECIDE?.sizingMode)||'risk_budget';
  const en=pCtx?pCtx.entryNum:parseFloat(RISK.entry);
  const sl=pCtx?pCtx.slNum:parseFloat(RISK.sl);
  const tp=pCtx?pCtx.tpNum:parseFloat(RISK.tp);
  const baseRisk=pCtx?pCtx.baseRiskUsd:parseFloat(RISK.riskUsd);
  const costPctVal=pCtx?pCtx.costPct:Math.max(0,parseFloat(RISK.feePct)||0);
  if(!(en>0&&sl>0)||en===sl)return null;
  if(sMode!=='fixed_margin'&&!(baseRisk>0))return null;
  const isLong=RISK.side==='long';
  const validSide=isLong?sl<en:sl>en;
  const sym=RISK.sym||((typeof S!=='undefined'&&S.dt&&S.dt.sym)||'BTCUSDT');
  const isSk=pCtx?!!pCtx.isStock:(typeof isTradFiSymbol==='function'&&isTradFiSymbol(sym));
  const minAcct=sMode==='fixed_margin'?10:100;
  const acct=pCtx?pCtx.accountUsd:((Number.isFinite(+RISK.accountUsd)&&+RISK.accountUsd>=minAcct)?+RISK.accountUsd:((typeof DECIDE!=='undefined'&&Number.isFinite(+DECIDE.accountUsd)&&+DECIDE.accountUsd>=minAcct)?+DECIDE.accountUsd:500));
  const scale=pCtx?pCtx.riskScale:(+RISK.riskScale>0?+RISK.riskScale:1);
  const levNow=clampRiskLev(pCtx?.leverage||RISK.leverage||(typeof DECIDE!=='undefined'&&DECIDE?.orderLev)||10);
  const sz=SmcCore.calcPositionSizing({
    sizingMode:sMode,marginUsd:acct,accountUsd:acct,baseRiskUsd:baseRisk,riskScale:scale,side:RISK.side,
    entry:en,sl,stopPct:pCtx?pCtx.stopPct:null,costPct:costPctVal,leverage:levNow,
    isStock:isSk,maxLevCrypto:pCtx?.maxLevCrypto||levNow,maxLevStock:pCtx?.maxLevStock||levNow,applyCap:true
  });
  if(!sz)return null;
  const stopDistPct=sz.stopPct;
  const feePct=sz.costFrac;
  const tpDistPct=(tp>0&&((isLong&&tp>en)||(!isLong&&tp<en)))?Math.abs(tp-en)/en:null;
  const grossRR=tpDistPct!=null?tpDistPct/stopDistPct:null;
  const unitLossPct=sz.unitLoss;
  const netGainPct=tpDistPct!=null?Math.max(0,tpDistPct-feePct):null;
  const netRR=netGainPct!=null&&unitLossPct>0?netGainPct/unitLossPct:null;
  const tpRoePct=tpDistPct!=null?tpDistPct*sz.leverage*100:null;
  const tpNetUsd=netGainPct!=null?sz.notional*netGainPct:null;
  return {
    sizingMode:sMode,en,sl,tp,accountUsd:sz.acct,marginUsd:sz.marginUsd,baseRiskUsd:sz.baseRiskUsd,riskScale:sz.scale,
    plannedRiskUsd:sz.riskUsd,riskUsd:sz.effectiveRiskUsd,feePct,
    validSide,stopDistPct,tpDistPct,grossRR,netRR,leverage:sz.leverage,liqDistPct:sz.liqDistPct,
    notional:sz.notional,rawNotional:sz.rawNotional,capped:sz.capped,maxLev:sz.maxLev,realLev:sz.realLev,qty:sz.qty,
    margin10x:sz.margin10x,marginPctOfAcct:sz.marginPctOfAcct,liqPrice:sz.liqPrice,stopRoePct:sz.stopRoePct,unitLossRoePct:sz.unitLossRoePct,tpRoePct,tpNetUsd
  };
}

function riskRender(){
  const host=$('#riskBody');if(!host)return;
  const sym=(typeof S!=='undefined'&&S.dt&&S.dt.sym)||RISK.sym||'BTCUSDT';
  const escHtml=v=>String(v==null?'':v).replace(/[&<>"']/g,ch=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[ch]));
  const c=riskCalc();
  const sMode=(c&&c.sizingMode)||RISK.planCtx?.sizingMode||RISK.sizingMode||(typeof DECIDE!=='undefined'&&DECIDE?.sizingMode)||'risk_budget';
  const isFixed=sMode==='fixed_margin';
  const baseRiskShown=RISK.planCtx?RISK.planCtx.baseRiskUsd:RISK.riskUsd;
  const acctNow=c?c.accountUsd:((Number.isFinite(+RISK.accountUsd)&&+RISK.accountUsd>=10)?+RISK.accountUsd:((typeof DECIDE!=='undefined'&&Number.isFinite(+DECIDE.accountUsd)&&+DECIDE.accountUsd>=10)?+DECIDE.accountUsd:500));
  const maxLossNow=(RISK.planCtx&&Number.isFinite(+RISK.planCtx.maxLossUsd))?+RISK.planCtx.maxLossUsd:((Number.isFinite(+RISK.maxLossUsd)&&+RISK.maxLossUsd>=5)?+RISK.maxLossUsd:((typeof DECIDE!=='undefined'&&Number.isFinite(+DECIDE.maxLossUsd)&&+DECIDE.maxLossUsd>=5)?+DECIDE.maxLossUsd:100));
  const levNow=c?c.leverage:clampRiskLev(RISK.planCtx?.leverage||RISK.leverage||(typeof DECIDE!=='undefined'&&DECIDE?.orderLev)||10);
  const riskPct=(c?c.riskUsd:(+baseRiskShown||0))/Math.max(100,acctNow)*100;
  const presetList=isFixed?[200,500,1000,2000]:[25,50,100,200];
  const presetVal=isFixed?+acctNow:+baseRiskShown;
  const presets=presetList.map(u=>'<button type="button" class="btn mini'+(presetVal===u?' pri':'')+'" data-rk-u="'+u+'">'+u+'U</button>').join('');
  const levPresets=[3,5,10].map(lv=>'<button type="button" class="btn mini'+(levNow===lv?' pri':'')+'" data-rk-lv="'+lv+'">'+lv+'x</button>').join('');
  let resHtml='<p class="muted hint" style="margin-top:6px">填入入场价与结构止损价后，自动计算扣费净盈亏比与 '+levNow+'x 杠杆仓位。</p>';
  if(c){
    if(!c.validSide){
      resHtml='<div class="banner on err">止损方向与当前做多/做空矛盾（做多止损须低于入场价，做空止损须高于入场价）。</div>';
    }else{
      const rrCls=c.netRR==null?'':(c.netRR>=2?'up':(c.netRR<1.5?'down':''));
      const pctWarn=(!isFixed&&riskPct>=5)
        ?'<div class="banner on err" style="margin:6px 0;font-weight:600">🚨 高风险定损警告：当前单笔实担风险 $'+c.riskUsd.toFixed(0)+' 占本金 ($'+Math.round(acctNow)+') 高达 <b>'+riskPct.toFixed(1)+'%</b>！建议降至 1%～2%。</div>'
        :((!isFixed&&riskPct>2.5)?'<div class="banner on warn" style="margin:6px 0">⚠️ 风险占比偏高：当前单笔实担风险占本金 <b>'+riskPct.toFixed(1)+'%</b>（建议 1%～2%）。</div>':'');
      const liqDistRef=c.liqDistPct||Math.max(0.01,(1/c.leverage)-0.008);
      const liqWarnPct=Math.max(0.02,liqDistRef*0.80);
      const safeCapUi=(Math.min(0.070,Math.max(0.015,(1/c.leverage)-0.022))*100).toFixed(1);
      const liqWarn=c.stopDistPct>=liqWarnPct?'<div class="banner on err" style="margin:6px 0;font-weight:600">🚨 '+c.leverage+'x 逐仓强平预警：当前止损距离 <b>-'+(c.stopDistPct*100).toFixed(2)+'%</b>（'+c.leverage+'x回撤 -'+c.stopRoePct.toFixed(0)+'%）已逼近/超过 '+c.leverage+'x 逐仓强平线（约 '+(liqDistRef*100).toFixed(1)+'%），极易先爆仓后止损！请将止损收窄至 '+safeCapUi+'% 以内或调低杠杆。</div>':'';
      const maxPriceStopAllowed=Math.max(0.0025,maxLossNow/Math.max(100,c.notional)-c.feePct);
      const maxLossWarn=(isFixed&&c.riskUsd>maxLossNow+0.5)?'<div class="banner on err" style="margin:6px 0;font-weight:600">🚨 超出单笔止损上限：当前 '+c.leverage+'x 含费计划风险 <b>$'+Math.round(c.riskUsd)+'</b> 已超过设定的 <b>$'+Math.round(maxLossNow)+'</b> 硬限（仅作试算参考，禁止入账主影子账本）！请将止损距离收窄至 <b>≤'+(maxPriceStopAllowed*100).toFixed(2)+'%</b>、调低杠杆（如 5x / 3x）或改用结构位挂单优化入场价。</div>':'';
      const warn=c.netRR!=null&&c.netRR<1.5?'<div class="banner on warn" style="margin:6px 0">提示：扣除双边手续费后净盈亏比仅 <b>'+c.netRR.toFixed(2)+'R</b>（&lt;1.5R），直接追单性价比偏低，可考虑点选上方 OB/FVG 中轴挂回踩限价单优化入场价。</div>':'';
      const capWarn=(!isFixed&&(c.capped||c.riskScale<1))?'<div class="banner on warn" style="margin:6px 0">风控约束已生效：'+(c.riskScale<1?'仓位系数 <b>'+c.riskScale+'R</b> · ':'')+(c.capped?'触发账户 <b>'+c.maxLev+'x</b> 杠杆上限（本金 $'+Math.round(c.accountUsd)+'）· ':'')+'实际承担风险 <b>$'+c.riskUsd.toFixed(2)+'</b>。</div>':'';
      const liqStr=c.liqPrice>0?fN(c.liqPrice,c.en>=100?2:(c.en>=1?4:6)):'—';
      resHtml=liqWarn+maxLossWarn+pctWarn+capWarn+warn+
        '<div class="rk-grid">'+
          '<div class="rk-kpi"><span>止损距离 ('+c.leverage+'x计划风险)</span><b class="down">-'+(c.stopDistPct*100).toFixed(2)+'% · -$'+Math.round(c.riskUsd)+'</b><small>'+c.leverage+'x回撤 -'+c.unitLossRoePct.toFixed(0)+'%（含费 '+(c.feePct*100).toFixed(2)+'%）</small></div>'+
          '<div class="rk-kpi"><span>目标空间 ('+c.leverage+'x预期净利)</span><b class="'+rrCls+'">'+(c.tpNetUsd!=null?'+$'+Math.round(c.tpNetUsd)+' (+'+c.tpRoePct.toFixed(0)+'%)':'—')+' · '+(c.netRR!=null?c.netRR.toFixed(2)+'R':'—')+'</b><small>标的 '+(c.tpDistPct!=null?'+'+(c.tpDistPct*100).toFixed(2)+'%':'—')+' · 毛 '+(c.grossRR!=null?c.grossRR.toFixed(2)+'R':'—')+'</small></div>'+
          '<div class="rk-kpi"><span>'+c.leverage+'x 名义开仓</span><b style="color:var(--acc)">$'+fC(c.notional)+'</b><small>约 '+fN(c.qty,c.qty>=10?1:4)+' '+sym.replace(/USDT$/,'')+' · 实担止损 $'+Math.round(c.riskUsd)+'</small></div>'+
          '<div class="rk-kpi"><span>'+(isFixed?'固定每笔本金 × '+c.leverage+'x / 强平':c.leverage+'x 所需保证金 / 预估强平')+'</span><b style="color:var(--acc)">$'+fC(c.margin10x)+(isFixed?' × '+c.leverage+'x':' ('+c.marginPctOfAcct.toFixed(1)+'%)')+'</b><small>'+(isFixed?'等额同杠杆对照':'总敞口 '+c.realLev.toFixed(2)+'x')+' · '+c.leverage+'x强平≈'+liqStr+'</small></div>'+
        '</div>';
    }
  }
  const stamp=$('#riskStamp');
  if(stamp)stamp.textContent='请检查入场与止损方向';
  if(stamp&&c&&c.validSide)stamp.textContent=(RISK.side==='long'?'做多':'做空')+' · '+(isFixed?'$'+Math.round(c.margin10x)+'×'+c.leverage+'x · ':'')+'计划风险 -$'+(Math.round(c.riskUsd))+' · '+(c.netRR!=null?'净 '+c.netRR.toFixed(2)+'R · ':'')+'仓位 $'+fC(c.notional);
  const scaleTag=(!isFixed&&c&&c.riskScale<1)?' · '+c.riskScale+'R半仓':'';
  host.innerHTML=
    '<div class="row" style="margin-bottom:8px;justify-content:space-between;flex-wrap:wrap;gap:6px">'+
      '<div class="seg" id="rkSide"><button type="button" data-s="long"'+(RISK.side==='long'?' class="on"':'')+'>做多</button><button type="button" data-s="short"'+(RISK.side==='short'?' class="on"':'')+'>做空</button></div>'+
      '<div class="seg" id="rkMode"><button type="button" data-m="fixed_margin"'+(isFixed?' class="on"':'')+'>等额×'+levNow+'x</button><button type="button" data-m="risk_budget"'+(!isFixed?' class="on"':'')+'>以损定仓</button></div>'+
      '<div class="row" style="gap:4px"><button type="button" class="btn mini" id="rkAuto">重取点位</button><button type="button" class="btn mini" id="rkCopy">复制计划</button></div>'+
    '</div>'+
    '<div class="rk-inputs">'+
      '<label><span>入场价 Entry</span><input id="rkEntry" type="number" step="any" value="'+RISK.entry+'"></label>'+
      '<label><span>失效止损 SL</span><input id="rkSl" type="number" step="any" value="'+RISK.sl+'"></label>'+
      '<label><span>第一目标 TP1</span><input id="rkTp" type="number" step="any" value="'+RISK.tp+'"></label>'+
      (isFixed
        ?'<label><span>每笔本金 (USDT · 固定×'+levNow+'x)</span><input id="rkMargin" type="number" step="50" min="10" value="'+(Math.round((+acctNow||500)*100)/100)+'"></label>'
        :'<label><span>基准定损 (USDT · '+riskPct.toFixed(1)+'%本金'+scaleTag+')</span><input id="rkUsd" type="number" step="10" min="1" value="'+(Math.round((+baseRiskShown||100)*100)/100)+'"></label>')+
    '</div>'+
    '<details id="rkSettings"'+($('#rkSettings')?.open?' open':'')+'><summary>杠杆与费率 · '+levNow+'x</summary><div class="row" style="margin-top:6px;gap:6px;flex-wrap:wrap"><span class="mut">'+(isFixed?'快捷本金':'快捷定损')+'</span>'+presets+
      '<span class="mut" style="margin-left:4px">杠杆</span>'+levPresets+
      '<input id="rkLev" type="number" step="1" min="1" max="20" value="'+levNow+'" style="width:48px;padding:4px 5px;font-size:12px;text-align:center" title="自定义杠杆倍数 (1x~20x)"><span class="mut">x</span>'+
      (isFixed?'<span class="mut" style="margin-left:4px">计划预算U</span><input id="rkMaxLoss" type="number" step="10" min="5" value="'+Math.round(maxLossNow)+'" style="width:62px;padding:4px 6px;font-size:12px">':'')+
      '<span class="mut" style="margin-left:auto">双边费率%</span><input id="rkFee" type="number" step="0.01" min="0" max="1" value="'+(RISK.planCtx&&Number.isFinite(+RISK.planCtx.baseFeePct)?RISK.planCtx.baseFeePct:RISK.feePct)+'" style="width:62px;padding:4px 6px;font-size:12px" title="基础双边手续费率（不含单币瞬时点差）">'+(RISK.planCtx&&Number.isFinite(+RISK.planCtx.baseFeePct)&&Number.isFinite(+RISK.planCtx.costPct)&&(RISK.planCtx.costPct-RISK.planCtx.baseFeePct)>0.0005?'<span class="mut" style="font-size:10.5px" title="当前预览单已叠加该币瞬时盘口点差，绝不覆写全局基础费率">(+'+(RISK.planCtx.costPct-RISK.planCtx.baseFeePct).toFixed(3)+'%点差)</span>':'')+
    '</div></details>'+
    (RISK.note?'<p class="muted hint" style="margin-top:4px;font-size:10.5px">点位来源：'+escHtml(RISK.note)+'</p>':'')+
    resHtml;

  host.querySelectorAll('#rkSide button').forEach(b=>b.onclick=()=>{
    RISK.planCtx=null;RISK.riskScale=1;
    RISK.side=b.dataset.s;
    const hit=SMCUI.cache.get(sym+'|'+SMCUI.tf);
    if(hit)riskAutoSeed(sym,hit.res,true);else riskRender();
    if(typeof dtTacticalDraw==='function')dtTacticalDraw();
  });
  host.querySelectorAll('#rkMode button').forEach(b=>b.onclick=()=>{
    const nextMode=b.dataset.m;
    RISK.sizingMode=nextMode;
    const budgetUsd=(Number.isFinite(+RISK.riskUsd)&&+RISK.riskUsd>0)
      ?+RISK.riskUsd
      :((typeof DECIDE!=='undefined'&&Number.isFinite(+DECIDE.riskUsd)&&+DECIDE.riskUsd>0)?+DECIDE.riskUsd:100);
    if(RISK.planCtx){
      RISK.planCtx={
        ...RISK.planCtx,
        sizingMode:nextMode,
        budgetRiskUsd:budgetUsd,
        baseRiskUsd:nextMode==='risk_budget'?budgetUsd:(Number.isFinite(+RISK.planCtx.budgetRiskUsd)?+RISK.planCtx.budgetRiskUsd:budgetUsd)
      };
    }
    riskSaveCfg({field:'sizingMode'});riskRender();
  });
  const applyRiskLev=rawLev=>{
    const lv=clampRiskLev(rawLev);
    RISK.leverage=lv;
    if(RISK.planCtx)RISK.planCtx={...RISK.planCtx,leverage:lv,maxLevCrypto:lv,maxLevStock:lv};
    riskSaveCfg({levExplicit:true,field:'leverage'});
    riskRender();
    if(typeof dtTacticalDraw==='function')dtTacticalDraw();
  };
  host.querySelectorAll('[data-rk-lv]').forEach(b=>b.onclick=()=>applyRiskLev(b.dataset.rkLv));
  const rkLevEl=host.querySelector('#rkLev');
  if(rkLevEl)rkLevEl.onchange=()=>applyRiskLev(rkLevEl.value);
  const bindInp=(id,key,save,resetScale)=>{
    const el=host.querySelector(id);if(!el)return;
    el.onchange=()=>{
      const prevScale=RISK.planCtx?RISK.planCtx.riskScale:(+RISK.riskScale>0?+RISK.riskScale:1);
      if(RISK.planCtx){
        /* 仅同步基础双边费率，严禁把单币瞬时盘口点差(planCtx.costPct)或固定保证金(marginUsd)回写污染全局费率与定损预算 */
        if(key!=='feePct'&&Number.isFinite(+RISK.planCtx.baseFeePct))RISK.feePct=+RISK.planCtx.baseFeePct;
        const ctxBudget=Number.isFinite(+RISK.planCtx.budgetRiskUsd)&&+RISK.planCtx.budgetRiskUsd>0
          ?+RISK.planCtx.budgetRiskUsd
          :(RISK.planCtx.sizingMode!=='fixed_margin'&&Number.isFinite(+RISK.planCtx.baseRiskUsd)&&+RISK.planCtx.baseRiskUsd>0?+RISK.planCtx.baseRiskUsd:null);
        if(key!=='riskUsd'&&ctxBudget!=null)RISK.riskUsd=ctxBudget;
        if(key!=='accountUsd'&&Number.isFinite(+RISK.planCtx.accountUsd))RISK.accountUsd=RISK.planCtx.accountUsd;
        if(key!=='leverage'&&Number.isFinite(+RISK.planCtx.leverage))RISK.leverage=clampRiskLev(RISK.planCtx.leverage);
      }
      RISK.planCtx=null;
      RISK.riskScale=resetScale?1:prevScale;
      RISK[key]=el.value;
      if(save)riskSaveCfg({field:key});
      if(resetScale&&!isFixed&&prevScale<1&&typeof toast==='function')toast('已手动修改定损，仓位系数恢复为 1.0R');
      riskRender();
      if(typeof dtTacticalDraw==='function')dtTacticalDraw();
    };
  };
  bindInp('#rkEntry','entry',false,false);bindInp('#rkSl','sl',false,false);bindInp('#rkTp','tp',false,false);
  bindInp('#rkMargin','accountUsd',true,false);bindInp('#rkMaxLoss','maxLossUsd',true,false);
  bindInp('#rkUsd','riskUsd',true,true);bindInp('#rkFee','feePct',true,false);
  host.querySelectorAll('[data-rk-u]').forEach(b=>b.onclick=()=>{
    const prevScale=RISK.planCtx?RISK.planCtx.riskScale:(+RISK.riskScale>0?+RISK.riskScale:1);
    RISK.planCtx=null;
    if(isFixed){
      RISK.accountUsd=+b.dataset.rkU;riskSaveCfg({field:'accountUsd'});
    }else{
      RISK.riskScale=1;RISK.riskUsd=+b.dataset.rkU;riskSaveCfg({field:'riskUsd'});
      if(prevScale<1&&typeof toast==='function')toast('已选择快捷定损，仓位系数恢复为 1.0R');
    }
    riskRender();
  });
  const autoBtn=host.querySelector('#rkAuto');
  if(autoBtn)autoBtn.onclick=()=>{
    const hit=SMCUI.cache.get(sym+'|'+SMCUI.tf);
    if(hit){riskAutoSeed(sym,hit.res,true);if(typeof dtTacticalDraw==='function')dtTacticalDraw()}
    else smcRender();
  };
  const copyBtn=host.querySelector('#rkCopy');
  if(copyBtn)copyBtn.onclick=()=>{
    const k=riskCalc();
    if(!k||!k.validSide){toast('请先确认有效入场与止损价');return}
    const liqStr=k.liqPrice>0?fN(k.liqPrice,k.en>=100?2:(k.en>=1?4:6)):'—';
    const txt=`[${sym} ${RISK.side==='long'?'做多':'做空'} · ${k.leverage}x杠杆计划] 入场 ${k.en} | 止损 ${k.sl} (-${(k.stopDistPct*100).toFixed(2)}% / ${k.leverage}x -${k.stopRoePct.toFixed(0)}%) | 目标 ${k.tp||'—'} (${k.netRR!=null?'净'+k.netRR.toFixed(2)+'R':'—'}) | ${k.leverage}x保证金 $${Math.round(k.margin10x)} → ${k.leverage}x名义仓位 $${Math.round(k.notional)} (${k.qty.toPrecision(4)} 币 · 实担风险 $${Math.round(k.riskUsd)} · ${k.leverage}x强平参考 ${liqStr})`;
    if(navigator.clipboard?.writeText)navigator.clipboard.writeText(txt).then(()=>toast('已复制交易计划')).catch(()=>toast(txt));
    else toast(txt);
  };
}

function smcInit(){
  smcMount();
  if($('#smcFold')&&$('#smcFold').open)smcRender();
}

function smcRefresh(){
  smcMount();
  const f=$('#smcFold');
  if(f&&f.open)smcRender();
  else riskRender();
}

globalThis.SmcCore=SmcCore;
globalThis.SmcState={SMCUI,RISK,smcEnsureData,smcBuildRows,riskCalc,riskRender};
if(typeof module!=='undefined'&&module.exports)module.exports=SmcCore;
