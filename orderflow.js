/* OI 雷达 · 路线二：近端 1m/5m 细粒度已成交订单流（Executed Order Flow）核心与作战室微观面板
 * 严格因果纪律：
 * 1. 仅消费已完整闭合的 5m / 1m K 线（endT < nowMs 且 t + intervalMs <= nowMs），绝不读取未收盘跳动柱；
 * 2. 强制校验微观窗口内时间戳严格连续无断档（adjacent bar Δt === intervalMs），存在缺口时诚实返回 usable:false；
 * 3. 基于不可撤单伪造的真实成交额 quoteVolume、主动买入成交额 takerBuyQuoteVolume 与成交笔数 trades，
 *    识别极值区被动限价吸收（Passive Absorption）、微观 Delta 拐点（Delta Inflection）及三类假承接陷阱。
 */
(function(root,factory){
  'use strict';
  const api=factory(root);
  if(typeof module==='object'&&module.exports)module.exports=api;
  root.OrderFlowCore=api;
})(typeof globalThis!=='undefined'?globalThis:this,function(root){
  'use strict';

  const FIVE_M_MS=300000;
  const ONE_M_MS=60000;
  const MAX_CROSS_SCALE_SKEW_MS=FIVE_M_MS+ONE_M_MS;
  const fin=v=>typeof v==='number'&&Number.isFinite(v);
  const numOrNull=v=>(v===null||v===undefined||v===''||typeof v==='boolean')?null:(Number.isFinite(+v)?+v:null);
  const esc=v=>String(v??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));

  function resolveJget(){return typeof jget==='function'?jget:(root&&typeof root.jget==='function'?root.jget:null)}
  function resolveReuse(){return typeof reusePublic==='function'?reusePublic:(root&&typeof root.reusePublic==='function'?root.reusePublic:null)}
  function resolveApi(){return typeof API==='string'?API:(root&&typeof root.API==='string'?root.API:'https://fapi.binance.com')}
  function resolveStateS(){return (typeof S!=='undefined'&&S)?S:(root&&root.S?root.S:null)}

  function fmtUsd(v){
    if(!fin(v))return '—';
    const a=Math.abs(v),s=v<0?'-':'';
    if(a>=1e9)return s+'$'+(a/1e9).toFixed(2)+'B';
    if(a>=1e6)return s+'$'+(a/1e6).toFixed(2)+'M';
    if(a>=1e3)return s+'$'+(a/1e3).toFixed(1)+'K';
    return s+'$'+a.toFixed(0);
  }
  function fmtPx(v){
    if(!fin(v)||v<=0)return '—';
    if(v>=1000)return v.toLocaleString('en-US',{maximumFractionDigits:2});
    if(v>=10)return v.toFixed(3);
    if(v>=1)return v.toFixed(4);
    return (+v.toPrecision(4)).toString();
  }
  function fmtSignedPct(v,d=1){
    return !fin(v)?'—':(v>=0?'+':'')+v.toFixed(d)+'%';
  }

  /**
   * 解析 Binance K 线并严格剥离未收盘柱，保留缺失成交字段状态（绝不将未知主动买额补 0 或未知笔数补 1）。
   * 支持原始数组行 [t, o, h, l, c, v, endT, q, trades, tbBase, tbQuote] 或已归一化对象。
   */
  function parseClosedMicroKlines(raw,intervalMs,nowMs){
    if(!Array.isArray(raw)||!(intervalMs>0))return [];
    const now=fin(nowMs)?nowMs:Date.now();
    const byT=new Map();
    for(const k of raw){
      if(!k)continue;
      let b;
      if(Array.isArray(k)){
        const t=numOrNull(k[0]),o=numOrNull(k[1]),h=numOrNull(k[2]),l=numOrNull(k[3]),c=numOrNull(k[4]);
        const vRaw=numOrNull(k[5]),endRaw=numOrNull(k[6]);
        const endT=(endRaw!==null&&endRaw>0)?endRaw:(t!==null?t+intervalMs-1:NaN);
        const qRaw=numOrNull(k[7]),trRaw=numOrNull(k[8]),tbqRaw=numOrNull(k[10]);
        const hasQ=qRaw!==null&&qRaw>=0;
        const hasFlow=hasQ&&tbqRaw!==null&&tbqRaw>=0&&tbqRaw<=qRaw*1.000001+1e-6;
        const tbq=hasFlow?Math.min(qRaw,tbqRaw):null;
        const delta=hasFlow?(2*tbq-qRaw):null;
        const hasTrades=trRaw!==null&&trRaw>=0&&(!hasQ||qRaw===0||trRaw>=1);
        const trades=hasTrades?Math.floor(trRaw):null;
        b={t,endT,o,h,l,c,v:vRaw!==null&&vRaw>=0?vRaw:0,q:hasQ?qRaw:null,trades,tbq,delta,hasQ,hasFlow,hasTrades};
      }else if(typeof k==='object'){
        const t=numOrNull(k.t),o=numOrNull(k.o),h=numOrNull(k.h),l=numOrNull(k.l),c=numOrNull(k.c);
        const vRaw=numOrNull(k.v),endRaw=numOrNull(k.endT);
        const endT=(endRaw!==null&&endRaw>0)?endRaw:(t!==null?t+intervalMs-1:NaN);
        const qRaw=numOrNull(k.q),trRaw=numOrNull(k.trades),tbqRaw=numOrNull(k.tbq),dRaw=numOrNull(k.delta);
        const hasQ=qRaw!==null&&qRaw>=0;
        let tbq=null,delta=null,hasFlow=false;
        if(hasQ&&tbqRaw!==null&&tbqRaw>=0&&tbqRaw<=qRaw*1.000001+1e-6){
          tbq=Math.min(qRaw,tbqRaw);
          delta=(dRaw!==null&&Math.abs(dRaw)<=qRaw*1.000001+1e-6)?dRaw:(2*tbq-qRaw);
          hasFlow=true;
        }else if(hasQ&&dRaw!==null&&Math.abs(dRaw)<=qRaw*1.000001+1e-6){
          delta=dRaw;
          tbq=(qRaw+dRaw)/2;
          hasFlow=true;
        }
        const hasTrades=trRaw!==null&&trRaw>=0&&(!hasQ||qRaw===0||trRaw>=1);
        const trades=hasTrades?Math.floor(trRaw):null;
        b={t,endT,o,h,l,c,v:vRaw!==null&&vRaw>=0?vRaw:0,q:hasQ?qRaw:null,trades,tbq,delta,hasQ,hasFlow,hasTrades};
      }else continue;
      if(!(fin(b.t)&&fin(b.o)&&fin(b.h)&&fin(b.l)&&fin(b.c)&&b.c>0&&b.h>=b.l))continue;
      /* 硬性闭线门禁：未到达收盘时刻 endT 的在途 K 线一律丢弃，严禁混入实时跳动未定型 Delta */
      if(b.endT>=now||b.t+intervalMs>now)continue;
      byT.set(b.t,b);
    }
    return [...byT.values()].sort((a,b)=>a.t-b.t);
  }

  /**
   * 零前视细粒度已成交订单流窗口评估（与 offline-validator.py analyze_micro_5m_window 逐项严格同构）。
   * 默认 5m 模式：取最后 36 根连续闭合柱（前 24 根=2h 基准 + 后 12 根=1h 触发焦点窗）。
   * 1m 模式：传入 {intervalMs: 60000, baseCount: 45, focusCount: 15}（前 45m 基准 + 近 15m 即时执行窗）。
   */
  function analyzeWindow(closedBars,side,opts){
    opts=opts||{};
    const isLong=side!=='short';
    const sgn=isLong?1:-1;
    const iv=opts.intervalMs||FIVE_M_MS;
    const baseCount=opts.baseCount||24;
    const focusCount=opts.focusCount||12;
    const totalNeed=baseCount+focusCount;
    if(!Array.isArray(closedBars)||closedBars.length<totalNeed){
      return {usable:false,reason:'insufficient_bars',needed:totalNeed,have:Array.isArray(closedBars)?closedBars.length:0};
    }
    const sub=closedBars.slice(closedBars.length-totalNeed);
    for(let i=1;i<sub.length;i++){
      if(sub[i].t-sub[i-1].t!==iv){
        return {usable:false,reason:'time_gap',gapAt:sub[i].t};
      }
    }
    const lastSub=sub[totalNeed-1];
    const lastEndT=fin(lastSub.endT)?lastSub.endT:(lastSub.t+iv-1);
    if(fin(opts.expectedClosedEnd)){
      if(lastEndT<opts.expectedClosedEnd-iv||lastEndT>opts.expectedClosedEnd+iv){
        return {usable:false,reason:lastEndT>opts.expectedClosedEnd+iv?'future_window':'stale_window',asOf:lastEndT,expectedClosedEnd:opts.expectedClosedEnd};
      }
    }
    if(fin(opts.asOf)){
      const maxAgeMs=fin(opts.maxAgeMs)?opts.maxAgeMs:(iv*2+15000);
      const ageMs=opts.asOf-lastEndT;
      if(ageMs>maxAgeMs||ageMs<-5000){
        return {usable:false,reason:ageMs<-5000?'future_window':'stale_window',asOf:lastEndT,ageMs};
      }
    }

    /* 成交数据真实性门禁：任何一柱缺失成交额 q 或主动买额/净 Delta 超出合法范围，一律标为 missing_executed_flow，严禁补 0 制造 -100% 假卖流 */
    let baseQSum=0,focusQSum=0,baseClipSum=0,tradesComplete=true;
    const clips=new Array(totalNeed);
    for(let i=0;i<totalNeed;i++){
      const bi=sub[i];
      const qVal=bi.hasQ===false?null:numOrNull(bi.q);
      const tbqVal=numOrNull(bi.tbq);
      const dVal=numOrNull(bi.delta);
      const validQ=qVal!==null&&qVal>=0;
      const validFlow=bi.hasFlow!==false&&validQ&&(
        (tbqVal!==null&&tbqVal>=0&&tbqVal<=qVal*1.000001+1e-6)||
        (dVal!==null&&Math.abs(dVal)<=qVal*1.000001+1e-6)
      );
      if(!validFlow){
        return {usable:false,reason:'missing_executed_flow',asOf:lastEndT,missingAt:bi.t};
      }
      if(i<baseCount)baseQSum+=qVal;
      else focusQSum+=qVal;

      const trVal=bi.hasTrades===false?null:numOrNull(bi.trades);
      if(qVal>0&&(trVal===null||trVal<1)){
        tradesComplete=false;
        clips[i]=null;
      }else{
        clips[i]=qVal>0?(qVal/Math.floor(trVal)):0;
        if(i<baseCount)baseClipSum+=clips[i];
      }
    }
    /* 无真实成交量窗口（如全 0 成交死水柱）不得伪补基准均值 1 冒充“微观流中性” */
    if(!(baseQSum>0&&focusQSum>0)){
      return {usable:false,reason:'no_executed_volume',asOf:lastEndT,baseQuoteAvg:0};
    }
    const baseQ=baseQSum/baseCount;
    const baseClip=(tradesComplete&&baseClipSum>0)?(baseClipSum/baseCount):null;

    const focus=sub.slice(baseCount);
    const fn=focus.length;
    const halfIdx=Math.floor(fn/2);
    let pv=0,vv=0,qTot=0,rawDTot=0;
    for(let k=0;k<fn;k++){
      const b=focus[k],tp=(b.h+b.l+b.c)/3;
      const vk=b.v>0?b.v:(b.q>0&&tp>0?b.q/tp:0);
      pv+=tp*vk;vv+=vk;
      qTot+=Math.max(0,b.q||0);
      rawDTot+=(b.delta||0);
    }
    const lastB=focus[fn-1];
    const microVwap=vv>0?(pv/vv):lastB.c;
    const mvwapOk=isLong?(lastB.c>=microVwap):(lastB.c<=microVwap);
    const mvwapRelaxOk=isLong?(lastB.c>=microVwap*0.999):(lastB.c<=microVwap*1.001);

    const sumDirDeltaPct=(arr)=>{
      let dq=0,qq=0;
      for(const x of arr){dq+=sgn*(x.delta||0);qq+=Math.max(0,x.q||0)}
      return qq>0?(dq/qq*100):0;
    };
    const h1DeltaPct=sumDirDeltaPct(focus.slice(0,halfIdx));
    const h2DeltaPct=sumDirDeltaPct(focus.slice(halfIdx));
    const tail3=focus.slice(Math.max(0,fn-3));
    const tail2=focus.slice(Math.max(0,fn-2));
    const tail3DeltaPct=sumDirDeltaPct(tail3);
    const tail2DeltaPct=sumDirDeltaPct(tail2);
    const lastDeltaPct=(lastB.q||0)>0?(sgn*(lastB.delta||0)/lastB.q*100):0;
    const rawTail3DeltaPct=sgn*tail3DeltaPct;
    const rawTotalDeltaPct=qTot>0?(rawDTot/qTot*100):0;

    const tail2MeanQ=tail2.reduce((a,x)=>a+Math.max(0,x.q||0),0)/Math.max(1,tail2.length);
    const tail2VolRatio=tail2MeanQ/baseQ;
    const tail3Clip=(tradesComplete&&baseClip!==null&&baseClip>0)
      ?((clips.slice(totalNeed-3).reduce((a,x)=>a+(x||0),0)/3)/baseClip)
      :null;

    /* 1. 假承接陷阱 A：分支1=尾盘3柱主动逆向倾泻且失守微观VWAP；分支2=尾盘2柱放量逆向吞没收反线 */
    const bleed3=tail3DeltaPct<=-9.0&&!mvwapOk;
    const bleed2=tail2DeltaPct<=-12.0&&tail2VolRatio>=1.10&&sgn*(lastB.c-lastB.o)<0;
    const bleedTrap=bleed3||bleed2;

    /* 2. 假承接陷阱 B：高位反向限价墙被动吸收（后半段巨量 >=1.5x 顺向市价猛扫却留 >=45% 反向长影线滞涨，且尾棒翻空回落） */
    let opposingWallTrap=false;
    for(let k=halfIdx;k<fn-1;k++){
      const bk=focus[k],rk=Math.max(1e-9,bk.h-bk.l);
      const wickAgainst=isLong?((bk.h-Math.max(bk.o,bk.c))/rk):((Math.min(bk.o,bk.c)-bk.l)/rk);
      const dirDkPct=(bk.q||0)>0?(sgn*(bk.delta||0)/bk.q):0;
      if((bk.q||0)>=baseQ*1.5&&dirDkPct>=0.10&&wickAgainst>=0.45&&sgn*(lastB.delta||0)<0&&sgn*(lastB.c-bk.c)<0){
        opposingWallTrap=true;break;
      }
    }

    /* 3. 假承接陷阱 C：下半场 CVD 深度量价背离（下半场价格勉强微抬，但主动净 Delta 深度恶化 <=-8% 且较上半场骤降 >=10pp） */
    const px2ndUp=isLong?(lastB.c>focus[halfIdx-1].c):(lastB.c<focus[halfIdx-1].c);
    const cvdDivergenceTrap=px2ndUp&&h2DeltaPct<=-8.0&&(h2DeltaPct-h1DeltaPct)<=-10.0;

    const trap=bleedTrap||opposingWallTrap||cvdDivergenceTrap;
    const trapReasons=[];
    if(bleed3)trapReasons.push(`尾盘3柱微观主动${isLong?'卖盘失血':'买盘逼空'} (${fmtSignedPct(rawTail3DeltaPct)} 且${isLong?'跌破':'升破'}微观VWAP)`);
    else if(bleed2)trapReasons.push(`尾盘2柱放量(${tail2VolRatio.toFixed(2)}x)主动${isLong?'砸盘收阴':'逼空收阳'} (Delta ${fmtSignedPct(sgn*tail2DeltaPct)})`);
    if(opposingWallTrap)trapReasons.push(`${isLong?'上方卖墙':'下方买墙'}放量被动吸收阻击（巨量市价扫单滞涨留长影线后翻${isLong?'空':'多'}）`);
    if(cvdDivergenceTrap)trapReasons.push(`微观 CVD 量价背离（后半程价${isLong?'升':'跌'}但顺向Delta恶化至 ${fmtSignedPct(h2DeltaPct)}）`);

    /* 4. 极值区被动限价吸收 -> 主动接力确认对 (Passive Absorption -> Active Follow-through) */
    let loAll=Infinity,hiAll=-Infinity;
    for(const b of sub){if(b.l<loAll)loAll=b.l;if(b.h>hiAll)hiAll=b.h}
    const spanAll=Math.max(1e-9,hiAll-loAll);
    const scanStart=Math.max(0,Math.floor(totalNeed*0.22));
    let passiveAbsorption=false,absorptionAt=null,absorptionPx=null;
    for(let k=scanStart;k<totalNeed-2;k++){
      const bk=sub[k];
      const inExtreme=isLong?(bk.l<=loAll+spanAll*0.35):(bk.h>=hiAll-spanAll*0.35);
      if(!inExtreme)continue;
      const rk=Math.max(1e-9,bk.h-bk.l);
      const clvk=isLong?((bk.c-bk.l)/rk):((bk.h-bk.c)/rk);
      const bodyRatio=Math.abs(bk.c-bk.o)/rk;
      const dirDk=sgn*(bk.delta||0);
      if(dirDk<0&&(bk.q||0)>=baseQ*0.90&&(clvk>=0.50||bodyRatio<=0.30)){
        const limM=Math.min(totalNeed,k+4);
        for(let m=k+1;m<limM;m++){
          if(sgn*(sub[m].delta||0)>0&&sgn*(sub[m].c-bk.c)>0){
            passiveAbsorption=true;
            absorptionAt=bk.t;
            absorptionPx=isLong?bk.l:bk.h;
            break;
          }
        }
        if(passiveAbsorption)break;
      }
    }

    /* 5. 微观 Delta 正向拐点（后半程净主动流改善且尾盘站稳微观 VWAP，或笔数完整前提下尾盘大单强劲主动扫盘） */
    const deltaInflection=!trap&&(
      (h2DeltaPct>h1DeltaPct&&tail3DeltaPct>=1.5&&mvwapRelaxOk)||
      (tradesComplete&&fin(tail3Clip)&&tail3DeltaPct>=5.0&&tail3Clip>=1.05)
    );
    const highConviction=!trap&&passiveAbsorption&&deltaInflection;
    const grade=trap?'trap':(highConviction?'absorption_inflect':(passiveAbsorption?'absorbed':(deltaInflection?'inflect':'neutral')));

    /* 输出最近 12 根焦点子柱轻量摘要供作战室渲染微观条形图 */
    const maxFocusQ=Math.max(1,...focus.map(x=>x.q||0));
    const barsCompact=focus.map(b=>({
      t:b.t,o:b.o,h:b.h,l:b.l,c:b.c,q:b.q||0,delta:b.delta||0,
      deltaPct:(b.q||0)>0?(b.delta/b.q*100):0,
      qShare:(b.q||0)/maxFocusQ,
      isAbsorbBar:absorptionAt===b.t
    }));

    return {
      usable:true,intervalMs:iv,side:isLong?'long':'short',
      asOf:lastEndT,lastClose:lastB.c,microVwap,aboveMicroVwap:mvwapOk,
      baseQuoteAvg:baseQ,baseClipUsd:baseClip,tradesComplete,
      h1DeltaPct,h2DeltaPct,tail3DeltaPct,tail2DeltaPct,lastDeltaPct,
      rawTail3DeltaPct,rawTotalDeltaPct,
      tail2VolRatio,clipRatio:tail3Clip,
      bleedTrap,opposingWallTrap,cvdDivergenceTrap,trap,trapReasons,
      passiveAbsorption,absorptionAt,absorptionPx,
      deltaInflection,highConviction,grade,
      bars:barsCompact
    };
  }

  /**
   * 融合 5m（3h 结构微观订单流）与 1m（60m 临盘执行订单流），校验时效与双周期对齐，输出门禁、时机建议与忠实解释。
   */
  function combineMultiScale(flow5m,flow1m,side,opts){
    opts=opts||{};
    const isLong=side!=='short';
    let f5=(flow5m&&flow5m.usable)?flow5m:null;
    let f1=(flow1m&&flow1m.usable)?flow1m:null;
    let stale5m=false,stale1m=false;

    if(fin(opts.asOf)){
      if(f5&&(!fin(f5.asOf)||opts.asOf-f5.asOf<-5000||opts.asOf-f5.asOf>(f5.intervalMs||FIVE_M_MS)*2+15000)){
        stale5m=true;f5=null;
      }
      if(f1&&(!fin(f1.asOf)||opts.asOf-f1.asOf<-5000||opts.asOf-f1.asOf>(f1.intervalMs||ONE_M_MS)*2+15000)){
        stale1m=true;f1=null;
      }
    }
    /* 双周期时间轴对齐硬门禁：隔日/过期 5m 绝不可与当前 1m 拼接为“双周期共振”或跨日否决当前候选 */
    if(f5&&f1&&fin(f5.asOf)&&fin(f1.asOf)&&Math.abs(f5.asOf-f1.asOf)>MAX_CROSS_SCALE_SKEW_MS){
      if(f5.asOf<f1.asOf){stale5m=true;f5=null}
      else{stale1m=true;f1=null}
    }

    if(!f5&&!f1){
      const qualityReason=(stale5m||stale1m)?'stale_window':((flow5m&&flow5m.reason)||(flow1m&&flow1m.reason)||'unavailable');
      return {
        usable:false,verified:false,hardVeto:false,delayMarketToLimit:false,scoreDelta:0,highConviction:false,
        grade:'unverified',badge:'⚠️ 微观未验证',qualityReason,
        reason:'近端已成交订单流字段缺失、无成交或时效超限，微观层未验证（不作剔除或升档依据）'
      };
    }
    /* 1. 5m 结构级假承接陷阱：现价追单（market）硬性一票否决（离线实证现价入场子集均 R = -0.071R）；
       但若原方案本身即为远端回踩/反抽限价挂单（context==='plan' && execMode==='limit'），价格向挂单价回归途中出现 5m 短线逆向流属于挂单触发前的正常回撤过程，严禁自相矛盾将未成交挂单误杀。 */
    if(f5&&f5.trap){
      const isPlanLimit=opts.context==='plan'&&opts.execMode==='limit';
      if(isPlanLimit){
        return {
          usable:true,verified:true,hardVeto:false,delayMarketToLimit:false,scoreDelta:-3,highConviction:false,
          grade:'watch_5m_limit',
          badge:'⏳ 5m回撤·维持挂单',
          reason:`5m短线逆向波动进行中（${f5.trapReasons.join('；')}），维持原回踩限价挂单等待到位承接（忌提前追市价）`,
          flow5m:f5,flow1m:f1
        };
      }
      return {
        usable:true,verified:true,hardVeto:true,delayMarketToLimit:false,scoreDelta:-15,highConviction:false,
        grade:'trap_5m',
        badge:'🛑 5m假承接拦截',
        reason:`5m已成交订单流识别假承接：${f5.trapReasons.join('；')}`,
        flow5m:f5,flow1m:f1
      };
    }
    /* 2. 近 15m 的 1m 闭合流出现即时逆向倾泻/被动墙阻击：忠实区分 5m 是否可用及当前上下文（诊断建议 vs 原限价 vs 市价转挂单） */
    if(f1&&f1.trap){
      const pfx=f5?'5m结构未见微观陷阱，但':'5m微观未验证，仅观测到';
      const isPlanCtx=opts.context==='plan';
      const alreadyLimit=isPlanCtx&&opts.execMode==='limit';
      const actionTxt=alreadyLimit
        ?'维持原回踩限价挂单（忌提前追市价）'
        :(isPlanCtx?'建议将市价候选转为回踩限价挂单':'临盘忌现价追单，宜等待回踩限价承接');
      return {
        usable:true,verified:!!f5,hardVeto:false,delayMarketToLimit:!alreadyLimit,scoreDelta:-4,highConviction:false,
        grade:'delay_1m',
        badge:alreadyLimit?'⏱️ 1m逆流·维持挂单':(isPlanCtx?'⏱️ 1m逆流·转挂单':'⏱️ 1m临盘逆流'),
        reason:`${pfx}近15分钟1m订单流${isLong?'卖压未净':'买盘顶撞'} (${fmtSignedPct(f1.rawTail3DeltaPct)})，${actionTxt}`,
        flow5m:f5,flow1m:f1
      };
    }
    /* 3. 双周期共振确认：5m 被动吸收 + Delta 拐点（26币实证胜率 72.1% / PF 1.98）叠加新鲜对齐的 1m 顺向接力 */
    const f1Confirm=!!(f1&&(f1.deltaInflection||f1.passiveAbsorption));
    if(f5&&f5.highConviction){
      const dual=f1Confirm;
      const clipTxt=fin(f5.clipRatio)?` · 笔均单量 ${f5.clipRatio.toFixed(2)}x`:'';
      return {
        usable:true,verified:true,hardVeto:false,delayMarketToLimit:false,
        scoreDelta:dual?9:7,
        highConviction:true,
        grade:dual?'dual_s_confirm':'s_confirm_5m',
        badge:dual?'🛡️ 5m+1m吸收拐点':'🛡️ 5m被动吸收+拐点',
        reason:`${dual?'5m+1m双周期':'5m细粒度'}已成交订单流确认：极值区${isLong?'限价买盘被动吸收卖压':'限价卖盘被动吸收买压'}后微观Delta翻${isLong?'正':'负'} (尾盘 ${fmtSignedPct(f5.rawTail3DeltaPct)}${clipTxt})`,
        flow5m:f5,flow1m:f1
      };
    }
    if((f5&&(f5.passiveAbsorption||f5.deltaInflection))||f1Confirm){
      const parts=[];
      if(!f5)parts.push('5m微观未验证');
      if(f5?.passiveAbsorption)parts.push('5m极值被动吸收');
      if(f5?.deltaInflection)parts.push(`5m尾盘Delta顺向(${fmtSignedPct(f5.rawTail3DeltaPct)})`);
      if(f1Confirm)parts.push(`1m临盘拐点确认(${fmtSignedPct(f1.rawTail3DeltaPct)})`);
      return {
        usable:true,verified:!!f5,hardVeto:false,delayMarketToLimit:false,
        scoreDelta:f5?4:2,highConviction:false,
        grade:'partial_confirm',
        badge:f5?'⚡ 微观流顺向':'⚡ 仅1m顺向(5m未验)',
        reason:`细粒度已成交订单流同向：${parts.join(' + ')}`,
        flow5m:f5,flow1m:f1
      };
    }
    return {
      usable:true,verified:!!f5,hardVeto:false,delayMarketToLimit:false,
      scoreDelta:0,highConviction:false,
      grade:'neutral',
      badge:f5?'微观流中性':'1m中性(5m未验)',
      reason:f5?`5m微观订单流中性（尾盘Delta ${fmtSignedPct(f5.rawTail3DeltaPct)} · 微观VWAP ${fmtPx(f5.microVwap)}）`:'5m微观未验证，1m临盘订单流中性',
      flow5m:f5,flow1m:f1
    };
  }

  /* =========================================================================
   * Megaboard 纯前端订单流套件：盘口压力 / 大单聚合 / 完全吸收 L() / 足迹图 / 六周期关键位
   * 数据源全部走 Binance 公开永续接口（零会员账号、零后端代理），严格保持时间戳因果性。
   * ========================================================================= */

  const PRESSURE_DEFAULTS=Object.freeze({
    innerPct:1.0,outerPct:2.5,activation:0.0,
    bull:[0.35,0.50,0.68],bear:[0.30,0.45,0.66]
  });
  const PRESSURE_COLORS=Object.freeze({
    bid:['#14532d','#22c55e','#22d3ee'],
    ask:['#991b1b','#d946ef','#22d3ee']
  });

  /** 从已闭合 Binance K 线直接提取盘口/主动买卖额压力样本（零额外网络请求）。 */
  function pressureSamplesFromKlines(bars,nowMs){
    if(!Array.isArray(bars)||!bars.length)return [];
    const hasNow=fin(nowMs);
    const out=[];
    for(const b of bars){
      if(!b||!(fin(b.t)&&fin(b.c)&&b.c>0))continue;
      if(hasNow&&fin(b.endT)&&b.endT>=nowMs)continue;
      const q=fin(b.q)?b.q:null;
      const tbq=fin(b.tbq)?b.tbq:null;
      const complete=!!(q!==null&&q>0&&tbq!==null&&tbq>=0&&tbq<=q*1.000001+1e-6);
      out.push({
        ts:Math.floor(b.t/1000),
        close:b.c,
        bidQuote:complete?Math.min(q,tbq):0,
        askQuote:complete?Math.max(0,q-Math.min(q,tbq)):0,
        complete
      });
    }
    return out;
  }

  /** 逐行移植 Megaboard te() 盘口/主动压力计算：含翻转抑制与三档阈值分段。 */
  function computePressure(samples,periodSec,cfg){
    if(!Array.isArray(samples)||!samples.length)return [];
    const d=PRESSURE_DEFAULTS;
    const c={
      innerPct:fin(cfg?.innerPct)?cfg.innerPct:d.innerPct,
      outerPct:fin(cfg?.outerPct)?cfg.outerPct:d.outerPct,
      activation:fin(cfg?.activation)?cfg.activation:d.activation,
      bull:Array.isArray(cfg?.bull)&&cfg.bull.length>=3?cfg.bull:d.bull,
      bear:Array.isArray(cfg?.bear)&&cfg.bear.length>=3?cfg.bear:d.bear
    };
    const pSec=fin(periodSec)&&periodSec>0?periodSec:0;
    const out=[];
    let prev=null;
    for(const s of samples){
      const ts=s?.ts;
      if(s?.complete===false){
        prev=null;out.push({ts,ratio:null,state:'hidden',reason:'missing'});continue;
      }
      const cl=s?.close,bq=s?.bidQuote,aq=s?.askQuote;
      if(!(fin(cl)&&cl>0&&fin(bq)&&bq>=0&&fin(aq)&&aq>=0)){
        prev=null;out.push({ts,ratio:null,state:'hidden',reason:'invalid'});continue;
      }
      const m=Math.max(bq,aq);
      if(m===0){
        prev=null;out.push({ts,ratio:null,state:'hidden',reason:'empty'});continue;
      }
      const bn=bq/m,an=aq/m;
      const r=(bn-an)/(bn+an);
      const flipped=!!(prev&&pSec>0&&(ts-prev.ts===pSec)&&((prev.ratio>0&&r<0)||(prev.ratio<0&&r>0)));
      prev={ts,ratio:r};
      if(r===0){out.push({ts,ratio:r,state:'hidden',reason:'balanced'});continue}
      if(flipped){out.push({ts,ratio:r,state:'hidden',reason:'flip'});continue}
      const side=r>0?'bid':'ask';
      const th=side==='bid'?c.bull:c.bear;
      const mag=Math.abs(r);
      if(mag<c.activation||mag<th[0]){
        out.push({ts,ratio:r,state:'hidden',reason:'below_threshold'});continue;
      }
      const tier=mag>=th[2]?3:(mag>=th[1]?2:1);
      const ip=c.innerPct/100,op=c.outerPct/100;
      const lower=side==='bid'?cl*(1-op):cl*(1+ip);
      const upper=side==='bid'?cl*(1-ip):cl*(1+op);
      out.push({ts,ratio:r,state:'band',side,tier,color:PRESSURE_COLORS[side][tier-1],lower,upper,close:cl});
    }
    return out;
  }

  // Binance 快照按价格严格有序，允许跳价（空价位），不能跳过坏档再用更远档证明覆盖。
  function validBookSide(rows,dir){
    const number=v=>typeof v==='number'||(typeof v==='string'&&/^\d+(?:\.\d+)?(?:e[+-]?\d+)?$/i.test(v.trim()))?Number(v):NaN;
    let prev;
    for(const row of rows){
      if(!Array.isArray(row))return false;
      const p=number(row[0]),q=number(row[1]);
      if(!(fin(p)&&p>0&&fin(q)&&q>0&&fin(p*q)&&p*q>0))return false;
      if(prev!==undefined&&(p-prev)*dir<=0)return false;
      prev=p;
    }
    return true;
  }

  /** 按同一快照买一/卖一中价测量双边共同半径。*BandPct、*ReachPct 沿用 bandPct 的小数口径。 */
  function computeOrderbookPressure(depth,_legacyMidPx,cfg){
    const cap=PRESSURE_DEFAULTS.outerPct/100;
    const targetBandPct=fin(cfg?.bandPct)&&cfg.bandPct>0?Math.min(cap,cfg.bandPct):cap;
    const time=numOrNull(depth?.T||depth?.E);
    const base={source:'orderbook',ts:time>0?Math.floor(time/1000):null,targetBandPct};
    const missing=(reason,mid=null)=>({...base,state:'hidden',reason,mid,usable:false,ratio:null,
      actualBandPct:null,fullCoverage:false,partial:false,bidQuote:null,askQuote:null});
    const bids=depth?.bids,asks=depth?.asks;
    if(!Array.isArray(bids)||!bids.length||!Array.isArray(asks)||!asks.length)return missing('missing');
    if(cfg?.symbol&&[depth.symbol,depth.s].some(s=>s!=null&&s!==cfg.symbol))return missing('wrong_symbol');
    if(!validBookSide(bids,-1)||!validBookSide(asks,1))return missing('invalid');
    const b0=+bids[0][0],a0=+asks[0][0];
    if(b0>=a0)return missing('crossed');
    // 不能拿异步的最新成交价当中价，否则一侧档位会被错误纳入或排除。
    const mid=b0+(a0-b0)/2;
    if(!(b0<mid&&mid<a0))return missing('invalid');
    const bidReachPct=(mid-bids.at(-1)[0])/mid,askReachPct=(asks.at(-1)[0]-mid)/mid;
    const reach=Math.min(bidReachPct,askReachPct);
    // 只容忍价格相减造成的浮点误差，确保刚好落在边界的档位双边都计入。
    const eps=4*Number.EPSILON;
    const fullCoverage=reach+eps>=targetBandPct;
    const actualBandPct=fullCoverage?targetBandPct:reach;
    function notional(rows){
      let total=0;
      for(const [p,q] of rows){
        if(Math.abs(p-mid)/mid>actualBandPct+eps)break;
        total+=p*q;
      }
      return total;
    }
    const bidQuote=notional(bids),askQuote=notional(asks);
    if(!(bidQuote>0&&askQuote>0))return missing('outside_band',mid);
    if(!fin(bidQuote)||!fin(askQuote))return missing('invalid');
    // 仅收窄瞬时盘口的可视带；不改 K 线压力公式、分档或交易规则。
    const outerPct=Math.min(actualBandPct*100,fin(cfg?.outerPct)&&cfg.outerPct>0?cfg.outerPct:PRESSURE_DEFAULTS.outerPct);
    const innerPct=fin(cfg?.innerPct)&&cfg.innerPct>=0?cfg.innerPct:PRESSURE_DEFAULTS.innerPct;
    const style={...cfg,outerPct,innerPct:innerPct<outerPct?innerPct:outerPct*PRESSURE_DEFAULTS.innerPct/PRESSURE_DEFAULTS.outerPct};
    const [pressure]=computePressure([{ts:base.ts,close:mid,bidQuote,askQuote}],60,style);
    return {...base,...pressure,mid,bidQuote,askQuote,bidReachPct,askReachPct,actualBandPct,
      usable:true,fullCoverage,partial:!fullCoverage};
  }

  function bookCoverageLabel(bp){
    if(!bp?.usable||!(fin(bp.actualBandPct)&&bp.actualBandPct>0)||!fin(bp.ratio))return '缺测';
    // 向下显示至百分数小数点后四位，避免把临界部分覆盖四舍五入成目标值。
    const pct=Math.floor((bp.actualBandPct+4*Number.EPSILON)*1e6)/1e4;
    return `±${pct||'<0.0001'}%（${bp.fullCoverage?'完整':'部分'}覆盖）`;
  }

  function bookPressureLabel(bp){
    const label=bookCoverageLabel(bp);
    if(label==='缺测'){
      const why={outside_band:'范围内无双边挂单',wrong_symbol:'标的不符',crossed:'买卖交叉或锁盘',invalid:'档位异常'};
      return `盘口缺测（${why[bp?.reason]||'无有效双边快照'}）`;
    }
    const desc=bp.state==='band'?`${bp.side==='bid'?'买':'卖'}压${bp.tier}档`:(bp.reason==='balanced'?'平衡':'未达阈值');
    return `盘口${label} ${desc} r=${bp.ratio>=0?'+':''}${bp.ratio.toFixed(2)}`;
  }

  /** 将 Binance /fapi/v1/aggTrades 或标准逐笔结构规整为升序去重列表。 */
  function normalizeAggTrades(raw,asOfMs){
    if(!Array.isArray(raw)||!raw.length)return [];
    const cap=fin(asOfMs)?asOfMs:Infinity;
    const list=[];
    for(const r of raw){
      if(!r)continue;
      let ts,px,sz,side,id;
      if('p' in r&&'q' in r){
        px=+r.p;sz=+r.q;ts=+(r.T??r.t);id=r.a??r.id??null;
        side=r.m===true?'sell':(r.m===false?'buy':String(r.side||''));
      }else{
        px=+r.px;sz=+r.sz;ts=+r.ts;id=r.id??r.tradeId??null;
        side=String(r.side||'');
      }
      if(!(fin(ts)&&ts>0&&ts<=cap&&fin(px)&&px>0&&fin(sz)&&sz>0))continue;
      if(side!=='buy'&&side!=='sell')continue;
      list.push({ts,px,sz,side,id});
    }
    list.sort((a,b)=>(a.ts-b.ts)||(Number(a.id||0)-Number(b.id||0)));
    const seen=new Set(),ded=[];
    for(const t of list){
      const k=t.id!=null?`${t.ts}|${t.id}`:`${t.ts}|${t.px}|${t.sz}|${t.side}`;
      if(seen.has(k))continue;
      seen.add(k);ded.push(t);
    }
    return ded;
  }

  function inferTickSize(items){
    let best=1,decMax=0;
    for(const x of items||[]){
      const p=x?.px??x?.c;
      if(!(fin(p)&&p>0))continue;
      const s=p.toString();
      const dot=s.indexOf('.');
      if(dot>=0&&!s.includes('e'))decMax=Math.max(decMax,Math.min(8,s.length-dot-1));
    }
    if(decMax>0)best=Math.pow(10,-decMax);
    return best;
  }

  /** 订单流大单聚合：同方向、时间间隔 <=gapMs 且满足 ±0.25% vwaps 容差或 ±tick 邻近归为一体。 */
  function aggregateBigTrades(trades,opts){
    opts=opts||{};
    const minUsd=fin(opts.minUsd)&&opts.minUsd>0?opts.minUsd:100000;
    const gapMs=fin(opts.gapMs)&&opts.gapMs>=0?opts.gapMs:1000;
    const tick=fin(opts.tick)&&opts.tick>0?opts.tick:inferTickSize(trades);
    const tol=fin(opts.tol)?opts.tol:0.0025;
    const topN=fin(opts.topN)&&opts.topN>0?Math.floor(opts.topN):25;
    const maxBandBars=fin(opts.maxBandBars)&&opts.maxBandBars>0?Math.floor(opts.maxBandBars):120;
    const bars=Array.isArray(opts.bars)?opts.bars:null;
    const out=[];
    for(const t of trades||[]){
      const usd=t.px*t.sz;
      if(!(usd>=minUsd))continue;
      const side=t.side==='buy'?1:2;
      const prev=out.length?out[out.length-1]:null;
      const priceMatch=prev&&(Math.abs(t.px-prev.vwap)/prev.vwap<tol||(t.px>=prev.pxLo-tick&&t.px<=prev.pxHi+tick));
      if(prev&&prev.side===side&&t.ts-prev.toMs<=gapMs&&priceMatch){
        const nextQty=prev._qty+t.sz;
        prev.pxHi=Math.max(prev.pxHi,t.px);
        prev.pxLo=Math.min(prev.pxLo,t.px);
        prev.toMs=t.ts;
        prev.notional+=usd;
        prev.vwap=(prev.vwap*prev._qty+t.px*t.sz)/nextQty;
        prev._qty=nextQty;
        prev.events.push({ts:t.ts,px:t.px,sz:t.sz,usd});
      }else{
        out.push({side,notional:usd,pxLo:t.px,pxHi:t.px,vwap:t.px,fromMs:t.ts,toMs:t.ts,_qty:t.sz,events:[{ts:t.ts,px:t.px,sz:t.sz,usd}]});
      }
    }
    for(const b of out){
      delete b._qty;
      if(bars&&bars.length){
        const si=bars.findIndex(k=>(k.endT??k.t)>=b.fromMs);
        if(si>=0){
          const isBuy=b.side===1;
          const buf=Math.max(b.vwap*0.001,2*tick);
          const endIdx=Math.min(bars.length-1,si+maxBandBars);
          let resolvedMs=bars[endIdx].t;
          for(let k=si+1;k<=endIdx;k++){
            if(isBuy?bars[k].c>b.pxHi+buf:bars[k].c<b.pxLo-buf){resolvedMs=bars[k].t;break}
          }
          b.resolvedMs=resolvedMs;
        }
      }
    }
    return out.sort((a,b)=>b.notional-a.notional||a.fromMs-b.fromMs).slice(0,topN).sort((a,b)=>a.fromMs-b.fromMs);
  }

  /* ---- Megaboard 模块 14669 完全吸收（L() / T() / A() / D() / G() / U()）逐行移植 ---- */
  const ABS_SIDE_SELL=0;
  const ABS_SIDE_BUY=1;
  const ABSORPTION_TIERS=Object.freeze([
    {id:'l1',notional:500000},
    {id:'l2',notional:2000000},
    {id:'l3',notional:10000000}
  ]);
  const ABS_DENSITY_PRESETS=Object.freeze({
    wide:{max_efficiency:0.75,min_reclaim_bps:0.0,min_reversal_bps:0.0,min_opp_multiple:0.5,min_opp_ratio:0.40},
    medium:{max_efficiency:0.50,min_reclaim_bps:1.0,min_reversal_bps:5.0,min_opp_multiple:1.0,min_opp_ratio:0.50},
    strict:{max_efficiency:0.30,min_reclaim_bps:3.0,min_reversal_bps:10.0,min_opp_multiple:2.0,min_opp_ratio:0.65}
  });
  const ABS_ZONE_DEFAULTS=Object.freeze({zone_break_buffer_bps:10.0,zone_max_bars:120});

  const _absGuard=(v,fb)=>(fin(v)&&v>=0)?v:fb;
  function resolveAbsorptionParams(density,custom,presets){
    const pr=presets||ABS_DENSITY_PRESETS;
    if(density!=='custom')return {...(pr[density]||pr.medium)};
    const base={...(pr.medium||ABS_DENSITY_PRESETS.medium)},c=custom||{};
    base.max_efficiency=_absGuard(c.maxEfficiency,base.max_efficiency);
    base.min_reclaim_bps=_absGuard(c.minReclaimBps,base.min_reclaim_bps);
    base.min_reversal_bps=_absGuard(c.minReversalBps,base.min_reversal_bps);
    base.min_opp_multiple=_absGuard(c.minOppMultiple,base.min_opp_multiple);
    const pct=c.minOppRatioPercent;
    const val=fin(pct)?(pct<0?-1:pct/100):NaN;
    base.min_opp_ratio=_absGuard(val,base.min_opp_ratio);
    if(c.require_closed_beyond!=null)base.require_closed_beyond=!!c.require_closed_beyond;
    return base;
  }
  function resolveAbsorptionTier(tier,customNotional,tiers){
    if(tier==='custom')return (fin(customNotional)&&customNotional>0)?customNotional:0;
    const ts=tiers||ABSORPTION_TIERS;
    const hit=ts.find(x=>x.id===tier);
    if(hit)return hit.notional;
    const mid=ts[Math.floor((ts.length-1)/2)];
    return mid?mid.notional:0;
  }
  const closedBeyond=sig=>(sig.side===ABS_SIDE_BUY?sig.last_px<=sig.px_lo:sig.last_px>=sig.px_hi);
  const absSideMatch=(sideFilter,side)=>sideFilter==='all'||(sideFilter==='buy'?side===ABS_SIDE_BUY:side===ABS_SIDE_SELL);
  function passesAbsorptionL(sig,threshold,sideFilter,p){
    return sig.notional>=threshold
      &&absSideMatch(sideFilter||'all',sig.side)
      &&sig.efficiency<=p.max_efficiency
      &&sig.reclaim_bps>=p.min_reclaim_bps
      &&sig.reversal_bps>=p.min_reversal_bps
      &&(!p.require_closed_beyond||closedBeyond(sig))
      &&sig.opp_notional>=p.min_opp_multiple*sig.notional
      &&sig.opp_ratio>=p.min_opp_ratio;
  }
  function absorptionBand(sig){
    const isLong=sig.side===ABS_SIDE_SELL;
    return {isLong,low:isLong?Math.min(sig.px_lo,sig.win_lo):sig.px_lo,high:isLong?sig.px_hi:Math.max(sig.px_hi,sig.win_hi)};
  }
  function resolveAbsorptionEnd(sig,bars,tick,zoneCfg){
    const z=zoneCfg||ABS_ZONE_DEFAULTS;
    const r=Math.max(sig.resolved_ms||0,sig.ts_end_ms||0);
    if(!Array.isArray(bars)||!bars.length)return r;
    const idx=bars.findIndex(b=>(b.endT??b.t)>=sig.ts_ms);
    if(idx<0)return r;
    const {high,isLong,low}=absorptionBand(sig);
    const edge=isLong?low:high;
    const buf=Math.max(Math.abs(edge)*(z.zone_break_buffer_bps/1e4),2*(tick>0?tick:0.01));
    const u=Math.min(idx+z.zone_max_bars,bars.length-1);
    for(let k=idx+1;k<=u;k++){
      const bar=bars[k];
      if(bar&&(isLong?bar.c<low-buf:bar.c>high+buf))return Math.max(bar.t,r);
    }
    return Math.max(bars[u]?bars[u].t:r,r);
  }
  function clusterAbsorptionSeeds(trades,minUsd,tol=0.0025,gapMs=1500){
    const out=[];
    for(const t of trades||[]){
      const usd=t.px*t.sz;
      if(!(usd>=minUsd))continue;
      const side=t.side==='buy'?ABS_SIDE_BUY:ABS_SIDE_SELL;
      const b=out.length?out[out.length-1]:null;
      if(b&&b.side===side&&t.ts-b.ts_end_ms<=gapMs&&Math.abs(t.px-b.vwap)/b.vwap<tol){
        const nq=b._qty+t.sz;
        b.notional+=usd;
        b.vwap=(b.vwap*b._qty+t.px*t.sz)/nq;
        b._qty=nq;
        b.px_lo=Math.min(b.px_lo,t.px);b.px_hi=Math.max(b.px_hi,t.px);
        b.ts_end_ms=t.ts;
        continue;
      }
      out.push({side,notional:usd,vwap:t.px,_qty:t.sz,px_lo:t.px,px_hi:t.px,ts_ms:t.ts,ts_end_ms:t.ts});
    }
    for(const b of out)delete b._qty;
    return out;
  }
  function measureAbsorption(seed,trades,candles,opts){
    opts=opts||{};
    const windowMs=fin(opts.windowMs)?opts.windowMs:5000;
    const lookahead=fin(opts.lookahead)?Math.max(1,opts.lookahead):2;
    const tick=fin(opts.tick)&&opts.tick>0?opts.tick:0.1;
    const asOfMs=fin(opts.asOfMs)?opts.asOfMs:Infinity;
    const t0=seed.ts_ms,t1=seed.ts_end_ms,absorbEnd=t1+windowMs;
    if(absorbEnd>asOfMs)return null;
    const win=(trades||[]).filter(t=>t.ts>=t0&&t.ts<=absorbEnd&&t.ts<=asOfMs);
    if(win.length<3)return null;
    let ownUsd=0,oppUsd=0,winLo=Infinity,winHi=-Infinity;
    for(const t of win){
      const usd=t.px*t.sz;
      if((t.side==='buy')===(seed.side===ABS_SIDE_BUY))ownUsd+=usd;else oppUsd+=usd;
      if(t.px<winLo)winLo=t.px;if(t.px>winHi)winHi=t.px;
    }
    if(!(ownUsd>0))return null;
    const startPx=win[0].px,lastPx=win[win.length-1].px;
    const span=winHi-winLo;
    const efficiency=span>0?Math.abs(lastPx-startPx)/span:1.0;
    const isLong=seed.side===ABS_SIDE_SELL;
    const reclaim_bps=isLong?(winLo>0?(lastPx-winLo)/winLo*1e4:0):(winHi>0?(winHi-lastPx)/winHi*1e4:0);
    const closedCandles=(candles||[]).filter(c=>(c.endT??c.t)<=asOfMs);
    const after=closedCandles.filter(c=>c.t>=absorbEnd).slice(0,lookahead);
    let reversal_bps=0;
    if(isLong){
      const ext=after.length?Math.max(...after.map(c=>c.h)):winHi;
      reversal_bps=winLo>0?(ext-winLo)/winLo*1e4:0;
    }else{
      const ext=after.length?Math.min(...after.map(c=>c.l)):winLo;
      reversal_bps=winHi>0?(winHi-ext)/winHi*1e4:0;
    }
    const sigBase={
      side:seed.side,notional:seed.notional,window_own:ownUsd,vwap:seed.vwap,
      px_lo:seed.px_lo,px_hi:seed.px_hi,win_lo:winLo,win_hi:winHi,
      ts_ms:t0,ts_end_ms:t1,absorb_end_ms:absorbEnd,
      start_px:startPx,last_px:lastPx,efficiency,reclaim_bps,reversal_bps,
      opp_notional:oppUsd,opp_ratio:(ownUsd+oppUsd)>0?oppUsd/(ownUsd+oppUsd):0,
      isLong
    };
    const resolved_ms=resolveAbsorptionEnd({...sigBase,resolved_ms:Math.max(t0,t1)},closedCandles,tick,opts.zone);
    return {...sigBase,resolved_ms,...absorptionBand(sigBase)};
  }
  function filterAbsorptionSignals(signals,threshold,sideFilter,p,maxSignals=50){
    if(!(threshold>0))return [];
    return (signals||[]).filter(s=>passesAbsorptionL(s,threshold,sideFilter,p))
      .sort((a,b)=>(b.notional-a.notional)||(a.ts_ms-b.ts_ms))
      .slice(0,maxSignals)
      .sort((a,b)=>a.ts_ms-b.ts_ms);
  }
  function analyzeAbsorption(trades,candles,opts){
    opts=opts||{};
    const tick=fin(opts.tick)&&opts.tick>0?opts.tick:inferTickSize(trades);
    const seedFloor=fin(opts.seedMinUsd)&&opts.seedMinUsd>0?opts.seedMinUsd:50000;
    const seeds=clusterAbsorptionSeeds(trades,seedFloor);
    let threshold=opts.tier==='auto'
      ?(seeds.length?Math.max(50000,Math.min(500000,seeds.map(s=>s.notional).sort((a,b)=>a-b)[Math.floor(seeds.length*0.85)]||50000)):500000)
      :resolveAbsorptionTier(opts.tier||'l1',opts.notional);
    const params=resolveAbsorptionParams(opts.density||'medium',opts.custom);
    const signals=[];
    for(const s of seeds){
      const m=measureAbsorption(s,trades,candles,{windowMs:opts.windowMs||5000,lookahead:opts.lookahead||2,tick,asOfMs:opts.asOfMs});
      if(!m)continue;
      const dupIdx=signals.findIndex(o=>o.side===m.side&&Math.abs(o.ts_ms-m.ts_ms)<3000);
      if(dupIdx>=0){if(m.notional>signals[dupIdx].notional)signals[dupIdx]=m;continue}
      signals.push(m);
    }
    signals.sort((a,b)=>a.ts_ms-b.ts_ms);
    const kept=filterAbsorptionSignals(signals,threshold,opts.side||'all',params,opts.maxSignals||50);
    const why={};
    if(!kept.length){
      for(const s of signals){
        if(s.notional<threshold)why['① 金额不足']=(why['① 金额不足']||0)+1;
        else if(!absSideMatch(opts.side||'all',s.side))why['② 方向不符']=(why['② 方向不符']||0)+1;
        else if(s.efficiency>params.max_efficiency)why['③ 效率超限']=(why['③ 效率超限']||0)+1;
        else if(s.reclaim_bps<params.min_reclaim_bps)why['④ 收回不足']=(why['④ 收回不足']||0)+1;
        else if(s.reversal_bps<params.min_reversal_bps)why['⑤ 反转不足']=(why['⑤ 反转不足']||0)+1;
        else if(params.require_closed_beyond&&!closedBeyond(s))why['⑥ 未收反向侧']=(why['⑥ 未收反向侧']||0)+1;
        else if(s.opp_notional<params.min_opp_multiple*s.notional)why['⑦ 对手倍数不足']=(why['⑦ 对手倍数不足']||0)+1;
        else if(s.opp_ratio<params.min_opp_ratio)why['⑧ 对手占比不足']=(why['⑧ 对手占比不足']||0)+1;
      }
    }
    return {seedCount:seeds.length,candidateCount:signals.length,threshold,params,kept,whyHistogram:why};
  }

  /* ---- Megaboard 模块 72301/48388/8750 订单流足迹图（Footprint）引擎逐行移植 ---- */
  const FOOTPRINT_TARGET_CELLS=12;
  const FOOTPRINT_GRID_LADDER=Object.freeze([1,2,3,4,5,6,8,10,12,15,20,25,30,40,50,60,80,100,120,150,200,250,300,400,500,600,800,1000,1200,1500,2000,2500,3000,4000,5000]);
  const FOOTPRINT_MIN_OPACITY=0.15;
  const FOOTPRINT_COLORS=Object.freeze({buy:'#3fb950',sell:'#f85149',volume:'#58a6ff',poc:'#39c5cf',text:'#e6edf3'});

  /** 72301 hX() 自适应网格步长（含 1.5× 滞回窗口防缩放抖动）。 */
  function pickFootprintGridStep(pricePerPx,currentStep,targetCells=FOOTPRINT_TARGET_CELLS,lastTier=0){
    if(!(fin(pricePerPx)&&pricePerPx>0&&fin(currentStep)&&currentStep>0&&fin(targetCells)&&targetCells>0))return 1;
    const a=targetCells*pricePerPx/currentStep;
    const r=a>1?(FOOTPRINT_GRID_LADDER.find(x=>x>=a)??FOOTPRINT_GRID_LADDER[FOOTPRINT_GRID_LADDER.length-1]??1):1;
    if(!(fin(lastTier)&&lastTier>0))return r;
    const l=FOOTPRINT_GRID_LADDER.indexOf(lastTier);
    if(l<0||lastTier<r)return r;
    if(lastTier===r||(targetCells*lastTier/a)<1.5*targetCells)return lastTier;
    return Math.max(r,FOOTPRINT_GRID_LADDER[l-1]??r);
  }

  /** 将逐笔成交编码为 i0 + delta[] 压缩足迹柱格式（支持按时间聚合到 1m/5m/15m）。 */
  function encodeFootprintBars(trades,barSec,tick){
    if(!Array.isArray(trades)||!trades.length||!(barSec>0))return [];
    const tk=fin(tick)&&tick>0?tick:inferTickSize(trades);
    const barMs=barSec*1000,barMap=new Map();
    for(const t of trades){
      const ts=Math.floor(t.ts/barMs)*barMs;
      const idx=Math.round(t.px/tk);
      if(!Number.isSafeInteger(idx))continue;
      let pm=barMap.get(ts);
      if(!pm){pm={cells:new Map(),o:t.px,h:t.px,l:t.px,c:t.px,firstTs:t.ts,lastTs:t.ts};barMap.set(ts,pm)}
      if(t.ts<pm.firstTs){pm.o=t.px;pm.firstTs=t.ts}
      if(t.ts>=pm.lastTs){pm.c=t.px;pm.lastTs=t.ts}
      if(t.px>pm.h)pm.h=t.px;if(t.px<pm.l)pm.l=t.px;
      let cell=pm.cells.get(idx);
      if(!cell){cell={buy:0,sell:0};pm.cells.set(idx,cell)}
      if(t.side==='buy')cell.buy+=t.sz;else cell.sell+=t.sz;
    }
    const out=[];
    for(const ts of [...barMap.keys()].sort((a,b)=>a-b)){
      const pm=barMap.get(ts),idxs=[...pm.cells.keys()].sort((a,b)=>a-b);
      if(!idxs.length)continue;
      const i0=idxs[0],d=[],b=[],s=[];
      let prev=0,vol=0;
      for(const idx of idxs){
        const delta=idx-i0-prev;
        d.push(delta);prev+=delta;
        const c=pm.cells.get(idx);
        b.push(c.buy);s.push(c.sell);
        vol+=c.buy+c.sell;
      }
      out.push({ts,i0,d,b,s,o:pm.o,h:pm.h,l:pm.l,c:pm.c,volume:vol,reconciled:true,tick:tk});
    }
    return out;
  }

  /** 72301 BJ() 价位分桶聚合：累加 delta 编码并按 step 向上整桶。 */
  function aggregateFootprintCells(bar,step,tick){
    if(!bar||!Array.isArray(bar.d)||!Array.isArray(bar.b)||!Array.isArray(bar.s))return [];
    const n=Number.isInteger(step)&&step>0?step:1;
    const tk=fin(tick)&&tick>0?tick:(fin(bar.tick)&&bar.tick>0?bar.tick:1);
    const m=Math.min(bar.d.length,bar.b.length,bar.s.length);
    const buckets=new Map();
    let acc=0;
    for(let k=0;k<m;k++){
      const dk=bar.d[k];
      if(!Number.isFinite(dk))continue;
      acc+=dk;
      const idx=bar.i0+acc;
      if(!Number.isSafeInteger(idx))continue;
      const bkt=Math.floor(idx/n);
      let cell=buckets.get(bkt);
      if(!cell){cell={buy:0,sell:0};buckets.set(bkt,cell)}
      cell.buy+=bar.b[k]??0;
      cell.sell+=bar.s[k]??0;
    }
    return [...buckets.entries()].sort((a,b)=>a[0]-b[0]).map(([k,v])=>({index:k,price:k*n*tk,buy:v.buy,sell:v.sell}));
  }

  /** 72301 Ik() POC 判定：总量最大者，并列取价格较低者。 */
  function findFootprintPoc(cells){
    let best=null;
    for(const c of cells||[]){
      const v=c.buy+c.sell,bv=best?(best.buy+best.sell):-Infinity;
      if(!best||v>bv||(v===bv&&c.price<best.price))best=c;
    }
    return best;
  }
  function footprintCellPeak(cells,mode){
    let pk=0;
    for(const c of cells||[]){
      const v=mode==='bidAsk'?Math.max(c.buy,c.sell):(mode==='delta'?Math.abs(c.buy-c.sell):(c.buy+c.sell));
      if(v>pk)pk=v;
    }
    return pk;
  }
  function footprintCellOpacity(val,peak,maxOpacity=0.85){
    const ratio=peak>0?Math.max(0,val)/peak:0;
    return Math.min(1,FOOTPRINT_MIN_OPACITY+(maxOpacity-FOOTPRINT_MIN_OPACITY)*ratio);
  }

  /* ---- 六周期关键位（当日/前日/本周/前周/本月/前月 OHLC）与今日 70% Value Area ---- */
  function computeValueArea(items,opts){
    opts=opts||{};
    if(!Array.isArray(items)||!items.length)return null;
    const pct=fin(opts.pct)&&opts.pct>0&&opts.pct<=1?opts.pct:0.70;
    let lo=Infinity,hi=-Infinity;
    const isTrade=('px' in items[0]);
    for(const it of items){
      if(isTrade){if(it.px<lo)lo=it.px;if(it.px>hi)hi=it.px}
      else{if(it.l<lo)lo=it.l;if(it.h>hi)hi=it.h}
    }
    if(!(lo>0&&hi>=lo))return null;
    const bucket=(fin(opts.bucket)&&opts.bucket>0)?opts.bucket:Math.max((hi-lo)/120,lo*1e-5,1e-9);
    const prof=new Map();
    for(const it of items){
      if(isTrade){
        const usd=it.px*it.sz;if(!(usd>0))continue;
        const b=Math.round(it.px/bucket)*bucket;
        prof.set(b,(prof.get(b)||0)+usd);
      }else{
        const usd=fin(it.q)&&it.q>0?it.q:(fin(it.v)&&it.v>0?it.v*it.c:0);
        if(!(usd>0))continue;
        const b0=Math.round(it.l/bucket),b1=Math.max(b0,Math.round(it.h/bucket));
        const share=usd/(b1-b0+1);
        for(let bi=b0;bi<=b1;bi++){
          const bp=bi*bucket;prof.set(bp,(prof.get(bp)||0)+share);
        }
      }
    }
    let total=0;for(const v of prof.values())total+=v;
    if(!(total>0))return null;
    const keys=[...prof.keys()].sort((a,b)=>a-b);
    let poc=keys[0],pocVal=-1;
    for(const k of keys){const v=prof.get(k);if(v>pocVal){pocVal=v;poc=k}}
    let loI=keys.indexOf(poc),hiI=loI,acc=pocVal;
    while(acc<total*pct&&(loI>0||hiI<keys.length-1)){
      const dn=loI>0?prof.get(keys[loI-1]):-1;
      const up=hiI<keys.length-1?prof.get(keys[hiI+1]):-1;
      if(up>=dn){hiI++;acc+=prof.get(keys[hiI])}else{loI--;acc+=prof.get(keys[loI])}
    }
    return {poc,vah:keys[hiI],val:keys[loI],coverage:acc/total,bucket};
  }

  function computeMultiPeriodKeyLevels(dayBars,intradayBars,nowMs){
    const dBars=Array.isArray(dayBars)?dayBars.slice().sort((a,b)=>a.t-b.t):[];
    const iBars=Array.isArray(intradayBars)?intradayBars.slice().sort((a,b)=>a.t-b.t):[];
    const refMs=fin(nowMs)?nowMs:(dBars.length?dBars[dBars.length-1].t:(iBars.length?iBars[iBars.length-1].t:Date.now()));
    const dt=new Date(refMs);
    const curD=Date.UTC(dt.getUTCFullYear(),dt.getUTCMonth(),dt.getUTCDate());
    const dow=(dt.getUTCDay()+6)%7;
    const curW=curD-dow*86400000;
    const prevW=curW-7*86400000;
    const curM=Date.UTC(dt.getUTCFullYear(),dt.getUTCMonth(),1);
    const prevM=Date.UTC(dt.getUTCFullYear(),dt.getUTCMonth()-1,1);
    const aggOhlc=arr=>{
      if(!arr.length)return null;
      let h=-Infinity,l=Infinity;
      for(const b of arr){if(b.h>h)h=b.h;if(b.l<l)l=b.l}
      return {open:arr[0].o,high:h,low:l,close:arr[arr.length-1].c};
    };
    const todayIntraday=iBars.filter(b=>b.t>=curD&&b.t<curD+86400000);
    const todayDay=dBars.filter(b=>b.t>=curD&&b.t<curD+86400000);
    const periods=[
      {plotId:'today',label:'当日 开/高/低',color:'#d29922',visible:true,ohlc:aggOhlc(todayIntraday.length?todayIntraday:todayDay)},
      {plotId:'prevDay',label:'前日 OHLC',color:'#8b949e',visible:true,ohlc:aggOhlc(dBars.filter(b=>b.t>=curD-86400000&&b.t<curD))},
      {plotId:'thisWeek',label:'本周 开/高/低',color:'#58a6ff',visible:false,ohlc:aggOhlc(dBars.filter(b=>b.t>=curW&&b.t<curW+7*86400000))},
      {plotId:'prevWeek',label:'前周 OHLC',color:'#1f6feb',visible:false,ohlc:aggOhlc(dBars.filter(b=>b.t>=prevW&&b.t<curW))},
      {plotId:'thisMonth',label:'本月 开/高/低',color:'#bc8cff',visible:false,ohlc:aggOhlc(dBars.filter(b=>b.t>=curM&&b.t<curD+86400000))},
      {plotId:'prevMonth',label:'前月 OHLC',color:'#8957e5',visible:false,ohlc:aggOhlc(dBars.filter(b=>b.t>=prevM&&b.t<curM))}
    ];
    const vaSource=todayIntraday.length?todayIntraday:todayDay;
    return {dayStartTs:Math.floor(curD/1000),periods,valueArea:computeValueArea(vaSource,{pct:0.70})};
  }
  const UI={
    cache:new Map(),plusCache:new Map(),reqId:0,plusReqId:0,side:'auto',
    subTab:'absorb',absTier:'auto',absDensity:'medium',fpMode:'bidAsk',fpTf:'5m'
  };

  async function resolveSymbolTickSize(sym,jg,apiBase,ru){
    const s=resolveStateS();
    if(s?.tickInfo&&fin(s.tickInfo[sym])&&s.tickInfo[sym]>0)return s.tickInfo[sym];
    if(jg){
      try{
        const info=await (ru?ru('symbols',15*60*1000,()=>jg(`${apiBase}/fapi/v1/exchangeInfo`,25000)):jg(`${apiBase}/fapi/v1/exchangeInfo`,25000));
        const rec=Array.isArray(info?.symbols)?info.symbols.find(x=>x.symbol===sym):null;
        const pf=rec?.filters?.find?.(f=>f.filterType==='PRICE_FILTER');
        const tk=+(pf?.tickSize);
        if(fin(tk)&&tk>0){
          if(s){s.tickInfo=s.tickInfo||{};s.tickInfo[sym]=tk}
          return tk;
        }
      }catch(e){}
    }
    return null;
  }

  /**
   * 仅在单币作战室懒加载当前标的逐笔/盘口/六周期数据（绝不在全市场扫描中扇出调用）。
   * 最多抓取 2 页 aggTrades（2000 笔）+ depth(100) + 1d(70) + 今日 5m，严格带 AbortController 与 reusePublic 缓存。
   */
  async function fetchSymbolOrderFlowPlus(sym,opts){
    opts=opts||{};
    const jg=opts.jget||resolveJget();
    if(!jg||!sym)return null;
    const apiBase=opts.api||resolveApi();
    const ru=opts.reusePublic||resolveReuse();
    const now=fin(opts.now)?opts.now:Date.now();
    const hit=UI.plusCache.get(sym);
    if(hit&&!opts.force&&now-hit.fetchedAt<25000)return hit;
    const symEnc=encodeURIComponent(sym);
    const dt=new Date(now);
    const day0=Date.UTC(dt.getUTCFullYear(),dt.getUTCMonth(),dt.getUTCDate());
    const pull=(key,url,ttl)=>ru?ru(key,ttl,()=>jg(url,12000),!!opts.force):jg(url,12000);
    const toObjs=(raw,iv)=>Array.isArray(raw)?raw.map(k=>({t:+k[0],endT:+k[6]||(+(k[0])+iv-1),o:+k[1],h:+k[2],l:+k[3],c:+k[4],v:+k[5],q:+k[7]||0,tbq:+k[10]||0})).filter(b=>fin(b.t)&&fin(b.c)&&b.c>0):[];

    const [agg1,depth,raw1d,rawToday5m,tickResolved]=await Promise.all([
      pull('agg1_'+sym,`${apiBase}/fapi/v1/aggTrades?symbol=${symEnc}&limit=1000`,25000).catch(()=>null),
      pull('depth_'+sym,`${apiBase}/fapi/v1/depth?symbol=${symEnc}&limit=100`,15000).catch(()=>null),
      pull('kl1d_'+sym,`${apiBase}/fapi/v1/klines?symbol=${symEnc}&interval=1d&limit=70`,180000).catch(()=>null),
      pull('kl5m0_'+sym,`${apiBase}/fapi/v1/klines?symbol=${symEnc}&interval=5m&startTime=${day0}&limit=288`,45000).catch(()=>null),
      resolveSymbolTickSize(sym,jg,apiBase,ru)
    ]);
    let allAgg=Array.isArray(agg1)?agg1.slice():[];
    /* 再向前回溯 1 页（最多 2000 笔，覆盖更完整 1m/5m 逐笔足迹与吸收簇，不触发限频） */
    if(Array.isArray(agg1)&&agg1.length>=950&&Number.isFinite(+agg1[0]?.a)&&+agg1[0].a>1000){
      const prevFrom=Math.max(0,+agg1[0].a-1000);
      const agg0=await pull('agg0_'+sym+'_'+prevFrom,`${apiBase}/fapi/v1/aggTrades?symbol=${symEnc}&fromId=${prevFrom}&limit=1000`,25000).catch(()=>null);
      if(Array.isArray(agg0)&&agg0.length)allAgg=[...agg0,...allAgg];
    }
    const trades=normalizeAggTrades(allAgg,now);
    const dayBars=toObjs(raw1d,86400000);
    const today5m=toObjs(rawToday5m,FIVE_M_MS);
    const tick=tickResolved||inferTickSize(trades.length?trades:today5m);
    const keyLevels=computeMultiPeriodKeyLevels(dayBars,today5m,now);
    const bookPressure=computeOrderbookPressure(depth,null,{symbol:sym});
    const data={sym,fetchedAt:now,tick,trades,depth,bookPressure,dayBars,today5m,keyLevels};
    UI.plusCache.set(sym,data);
    while(UI.plusCache.size>24)UI.plusCache.delete(UI.plusCache.keys().next().value);
    return data;
  }

  function getCachedPlus(sym){
    const d=UI.plusCache.get(sym);
    if(!d||Date.now()-d.fetchedAt>120000)return null;
    return d;
  }

  async function fetchSymbolMicroFlow(sym,opts){
    opts=opts||{};
    const jg=opts.jget||resolveJget();
    if(!jg||!sym)return null;
    const apiBase=opts.api||resolveApi();
    const ru=opts.reusePublic||resolveReuse();
    const now=fin(opts.now)?opts.now:Date.now();
    const u5=`${apiBase}/fapi/v1/klines?symbol=${encodeURIComponent(sym)}&interval=5m&limit=72`;
    const u1=`${apiBase}/fapi/v1/klines?symbol=${encodeURIComponent(sym)}&interval=1m&limit=90`;
    const pull=(key,url,ttl)=>ru?ru(key,ttl,()=>jg(url,12000),!!opts.force):jg(url,12000);
    const [raw5,raw1]=await Promise.all([
      pull('of5m_'+sym,u5,25000).catch(()=>null),
      pull('of1m_'+sym,u1,15000).catch(()=>null)
    ]);
    const c5=parseClosedMicroKlines(raw5,FIVE_M_MS,now);
    const c1=parseClosedMicroKlines(raw1,ONE_M_MS,now);
    return {closed5m:c5,closed1m:c1,fetchedAt:now};
  }

  function buildMiniDeltaStrip(bars,label){
    if(!Array.isArray(bars)||!bars.length)return '';
    const cells=bars.map(b=>{
      const dp=b.deltaPct||0;
      const col=dp>=2?'var(--up)':(dp<=-2?'var(--down)':'rgba(148,163,184,.45)');
      const hPct=Math.max(18,Math.min(100,Math.round((b.qShare||0.2)*100)));
      const tStr=new Date(b.t).toISOString().slice(11,16);
      const mark=b.isAbsorbBar?'🛡️':'';
      return `<div style="flex:1;display:flex;flex-direction:column;align-items:center;gap:2px" title="${tStr} UTC · 成交 ${fmtUsd(b.q)} · 主动净Delta ${fmtSignedPct(dp)} (${fmtUsd(b.delta)})${b.isAbsorbBar?' · 极值被动吸收柱':''}">`+
        `<div style="height:30px;width:100%;display:flex;align-items:flex-end;justify-content:center;background:rgba(15,23,42,.55);border-radius:3px;padding:2px 1px">`+
          `<i style="display:block;width:78%;height:${hPct}%;background:${col};border-radius:2px"></i>`+
        `</div>`+
        `<span style="font-size:9px;line-height:1;color:var(--dim)">${mark||tStr.slice(3)}</span>`+
      `</div>`;
    }).join('');
    return `<div style="margin-top:6px">`+
      `<div class="row" style="justify-content:space-between;margin-bottom:3px"><span class="mut" style="font-size:11px">${esc(label)}（柱高=成交额，绿/红=主动净买/卖占比，🛡️=极值被动吸收）</span></div>`+
      `<div style="display:flex;gap:3px;align-items:flex-end">${cells}</div>`+
    `</div>`;
  }

  function buildPlusSectionHtml(sym,bundle,side,plus){
    if(!plus)return `<div id="ofPlusHost" style="margin-top:10px;padding-top:8px;border-top:1px dashed var(--line)"><p class="mut" style="font-size:11px"><span class="spin"></span> 正在加载逐笔完全吸收 L()、大单扩展带、盘口压力、Footprint 足迹图与六周期关键位…</p></div>`;
    const trades=plus.trades||[];
    const bars1m=(bundle?.closed1m&&bundle.closed1m.length)?bundle.closed1m:(plus.today5m||[]);
    const bars5m=(bundle?.closed5m&&bundle.closed5m.length)?bundle.closed5m:(plus.today5m||[]);
    const barsForAbs=bars1m.length?bars1m:bars5m;
    const tick=plus.tick||inferTickSize(trades);
    const absRes=analyzeAbsorption(trades,barsForAbs,{tier:UI.absTier,density:UI.absDensity,tick,asOfMs:plus.fetchedAt});
    const bigFloor=Math.max(50000,Math.round((absRes.threshold||100000)*0.35));
    const bigTrades=aggregateBigTrades(trades,{minUsd:bigFloor,tick,bars:barsForAbs,topN:12});
    const spanMin=trades.length>=2?Math.max(0.1,(trades[trades.length-1].ts-trades[0].ts)/60000):0;

    const tabs=[['absorb','完全吸收 / 大单 / 压力'],['footprint','足迹图 Footprint'],['klevels','六周期关键位 & 价值区']].map(([k,n])=>
      `<button type="button" data-of-sub="${k}" class="${UI.subTab===k?'on':''}">${n}</button>`).join('');
    let subHtml='';
    if(UI.subTab==='absorb'){
      const bp=plus.bookPressure;
      const bpTxt=bookPressureLabel(bp)+(bp?.usable&&bp.state==='band'?` · 模型带 ${fmtPx(bp.lower)}–${fmtPx(bp.upper)}`:'');
      const tierBtns=[['auto','自适应'],['l1','500K'],['l2','2M'],['l3','10M']].map(([k,n])=>`<button type="button" data-abs-tier="${k}" class="${UI.absTier===k?'on':''}">${n}</button>`).join('');
      const denBtns=[['wide','宽松'],['medium','中等'],['strict','严格']].map(([k,n])=>`<button type="button" data-abs-den="${k}" class="${UI.absDensity===k?'on':''}">${n}</button>`).join('');
      let sigHtml='';
      if(absRes.kept.length){
        sigHtml='<div class="tblwrap" style="margin-top:6px"><table class="tbl" style="font-size:11px;min-width:0"><thead><tr><th>时间</th><th>判定</th><th>成交额</th><th>效率</th><th>收回bp</th><th>对手x/占比</th><th>吸收带</th></tr></thead><tbody>'+
          absRes.kept.slice(-8).reverse().map(s=>{
            const tStr=new Date(s.ts_ms).toISOString().slice(11,19);
            const cl=s.isLong?'up':'down';
            return `<tr><td>${tStr}</td><td class="${cl}"><b>${s.isLong?'吸收做多':'吸收做空'}</b></td><td>${fmtUsd(s.notional)}</td><td>${s.efficiency.toFixed(2)}</td><td>${s.reclaim_bps.toFixed(1)}</td><td>${(s.opp_notional/Math.max(1,s.notional)).toFixed(2)}x (${(s.opp_ratio*100).toFixed(0)}%)</td><td>${fmtPx(s.low)}–${fmtPx(s.high)}</td></tr>`;
          }).join('')+'</tbody></table></div>';
      }else{
        const wh=Object.entries(absRes.whyHistogram||{}).sort((a,b)=>b[1]-a[1]).map(([k,v])=>`${k}:${v}`).join(' · ');
        sigHtml=`<p class="mut" style="font-size:11px;margin-top:5px">近 ${trades.length} 笔成交 (${spanMin.toFixed(1)}m) 触发簇 ${absRes.seedCount} → 候选 ${absRes.candidateCount} → 当前门槛 (${fmtUsd(absRes.threshold)}) 命中 0 条${wh?' · 拦截分布：'+esc(wh):''}</p>`;
      }
      const bigHtml=bigTrades.length?('<div style="margin-top:7px"><div class="mut" style="font-size:11px;margin-bottom:3px">逐笔大单延展带（近 '+bigTrades.length+' 条，阈值 '+fmtUsd(bigFloor)+'）</div><div style="display:flex;gap:5px;flex-wrap:wrap">'+
        bigTrades.slice(-6).reverse().map(b=>`<span style="font-size:10.5px;padding:2px 7px;border-radius:6px;border:1px solid var(--line);background:var(--card2)"><b class="${b.side===1?'up':'down'}">${b.side===1?'主买':'主卖'} ${fmtUsd(b.notional)}</b> @ ${fmtPx(b.vwap)}</span>`).join('')+'</div></div>'):'';
      subHtml=`<div class="row" style="gap:6px;flex-wrap:wrap;justify-content:space-between;margin-top:6px">`+
        `<div class="row" style="gap:5px"><span class="mut" style="font-size:11px">规模:</span><div class="seg">${tierBtns}</div><span class="mut" style="font-size:11px">密度:</span><div class="seg">${denBtns}</div></div>`+
        `<span class="mut" style="font-size:11px">买卖各最多100档 · <b class="${bp?.usable?(bp.side==='bid'?'up':(bp.side==='ask'?'down':'')):''}">${esc(bpTxt)}</b></span>`+
      `</div>`+sigHtml+bigHtml;
    }else if(UI.subTab==='footprint'){
      const modeBtns=[['bidAsk','买卖对照'],['delta','净量 Delta'],['volume','总量']].map(([k,n])=>`<button type="button" data-fp-mode="${k}" class="${UI.fpMode===k?'on':''}">${n}</button>`).join('');
      const tfBtns=[['1m','1m'],['5m','5m'],['15m','15m']].map(([k,n])=>`<button type="button" data-fp-tf="${k}" class="${UI.fpTf===k?'on':''}">${n}</button>`).join('');
      subHtml=`<div class="row" style="justify-content:space-between;gap:6px;margin-top:6px;flex-wrap:wrap">`+
        `<div class="row" style="gap:6px"><div class="seg">${tfBtns}</div><div class="seg">${modeBtns}</div></div>`+
        `<span class="mut" style="font-size:10.5px">基于近 ${trades.length} 笔真实逐笔 (${spanMin.toFixed(1)}m) · 35档自适应网格 (Target 12格) · 青框=POC</span>`+
      `</div>`+
      `<div style="margin-top:6px;border:1px solid var(--line);border-radius:10px;background:#0d121c;overflow:hidden"><canvas id="ofFootprintCanvas" style="width:100%;height:260px;display:block"></canvas></div>`;
    }else{
      const kl=plus.keyLevels;
      const va=kl?.valueArea;
      const rowsHtml=(kl?.periods||[]).map(p=>{
        const o=p.ohlc;
        return `<tr><td class="ta-l"><span style="display:inline-block;width:7px;height:7px;border-radius:50%;background:${p.color};margin-right:5px"></span><b>${esc(p.label)}</b></td>`+
          `<td>${o?fmtPx(o.open):'—'}</td><td class="up">${o?fmtPx(o.high):'—'}</td><td class="down">${o?fmtPx(o.low):'—'}</td><td>${o?fmtPx(o.close):'—'}</td></tr>`;
      }).join('');
      subHtml=`<div class="row" style="justify-content:space-between;margin:6px 0;gap:6px;flex-wrap:wrap">`+
        `<span style="font-size:11.5px"><b>今日盘中 70% 价值区：</b>POC <b class="up">${va?fmtPx(va.poc):'—'}</b> · VAH <b class="down">${va?fmtPx(va.vah):'—'}</b> · VAL <b class="up">${va?fmtPx(va.val):'—'}</b>${va?` (${(va.coverage*100).toFixed(0)}%)`:''}</span>`+
        `<span class="mut" style="font-size:10.5px">UTC 日切 00:00 · 取近 70 日+今日 5m 闭合数据</span>`+
      `</div>`+
      `<div class="tblwrap"><table class="tbl" style="font-size:11px;min-width:0"><thead><tr><th class="ta-l">周期</th><th>开盘 O</th><th>最高 H</th><th>最低 L</th><th>收盘/现价 C</th></tr></thead><tbody>${rowsHtml}</tbody></table></div>`;
    }

    return `<div id="ofPlusHost" style="margin-top:10px;padding-top:9px;border-top:1px dashed var(--line)">`+
      `<div class="row" style="justify-content:space-between;gap:6px;flex-wrap:wrap">`+
        `<b style="font-size:12px">⚡ 深度订单流 · Megaboard 算法矩阵 <span class="mut" style="font-weight:400;font-size:11px">(${trades.length} 笔逐笔 · 覆盖 ${spanMin.toFixed(1)}m · tick ${tick})</span></b>`+
        `<div class="seg">${tabs}</div>`+
      `</div>`+subHtml+`</div>`;
  }

  function paintFootprintCanvas(sym,plus){
    if(typeof document==='undefined'||UI.subTab!=='footprint'||!plus)return;
    const cv=document.getElementById('ofFootprintCanvas');
    if(!cv)return;
    const barSec=UI.fpTf==='1m'?60:(UI.fpTf==='15m'?900:300);
    const trades=plus.trades||[],tick=plus.tick||inferTickSize(trades);
    const bars=encodeFootprintBars(trades,barSec,tick).slice(-8);
    const W=cv.parentElement?.clientWidth||340,H=260,dpr=window.devicePixelRatio||1;
    cv.width=Math.round(W*dpr);cv.height=Math.round(H*dpr);cv.style.height=H+'px';
    const g=cv.getContext('2d');if(!g)return;
    g.setTransform(dpr,0,0,dpr,0,0);g.clearRect(0,0,W,H);
    if(!bars.length){
      g.fillStyle='#8b94a9';g.font='12px -apple-system,sans-serif';g.textAlign='center';
      g.fillText('逐笔样本不足以生成该周期足迹柱',W/2,H/2);return;
    }
    let hi=-Infinity,lo=Infinity;
    for(const b of bars){if(b.h>hi)hi=b.h;if(b.l<lo)lo=b.l}
    if(!(hi>lo)){hi=lo+tick*4;lo-=tick*4}
    const padL=6,padR=62,padT=14,padB=20,pw=Math.max(40,W-padL-padR),ph=Math.max(40,H-padT-padB);
    const step=pickFootprintGridStep((hi-lo)/ph,tick,FOOTPRINT_TARGET_CELLS,0);
    const bucketH=step*tick;
    const minBkt=Math.floor(lo/bucketH),maxBkt=Math.ceil(hi/bucketH)+1;
    const yOfPx=p=>padT+(maxBkt*bucketH-p)/Math.max(1e-9,(maxBkt-minBkt)*bucketH)*ph;
    const cellPxH=Math.max(10,ph/Math.max(1,maxBkt-minBkt));
    const colW=pw/bars.length;
    const fmtQ=v=>{const a=Math.abs(v);return a>=1e6?(v/1e6).toFixed(1)+'M':(a>=1e3?(v/1e3).toFixed(1)+'K':(a>=10?v.toFixed(0):v.toFixed(2)))};
    const dec=tick<1?Math.min(8,Math.max(0,Math.round(-Math.log10(tick)))):1;

    g.font='9.5px -apple-system,sans-serif';g.textBaseline='middle';
    for(let bi=minBkt;bi<=maxBkt;bi+=Math.max(1,Math.ceil((maxBkt-minBkt)/6))){
      const py=yOfPx(bi*bucketH);
      g.strokeStyle='rgba(35,44,63,.55)';g.lineWidth=1;g.beginPath();g.moveTo(padL,py);g.lineTo(padL+pw,py);g.stroke();
      g.fillStyle='#8b94a9';g.textAlign='left';g.fillText((bi*bucketH).toFixed(dec),padL+pw+4,py);
    }
    bars.forEach((bar,idx)=>{
      const cells=aggregateFootprintCells(bar,step,tick);
      const poc=findFootprintPoc(cells);
      const peak=footprintCellPeak(cells,UI.fpMode);
      const x0=padL+idx*colW,cellW=Math.max(24,colW-6);
      const bodyW=6;
      const yo=yOfPx(bar.o),yc=yOfPx(bar.c),up=bar.c>=bar.o;
      g.fillStyle=up?'rgba(46,189,133,.5)':'rgba(246,70,93,.5)';
      g.fillRect(x0+2,Math.min(yo,yc),bodyW,Math.max(2,Math.abs(yc-yo)));
      const cx0=x0+bodyW+4;
      for(const c of cells){
        const yBot=yOfPx(c.price),yTop=yBot-cellPxH;
        const val=UI.fpMode==='bidAsk'?Math.max(c.buy,c.sell):(UI.fpMode==='delta'?Math.abs(c.buy-c.sell):(c.buy+c.sell));
        const op=footprintCellOpacity(val,peak,0.85);
        if(UI.fpMode==='bidAsk'){
          const half=Math.max(10,(cellW-bodyW-4)/2);
          g.fillStyle=`rgba(248,81,73,${footprintCellOpacity(c.sell,peak,0.85).toFixed(2)})`;
          g.fillRect(cx0,yTop+0.5,half-0.5,Math.max(4,cellPxH-1));
          g.fillStyle=`rgba(63,185,80,${footprintCellOpacity(c.buy,peak,0.85).toFixed(2)})`;
          g.fillRect(cx0+half+0.5,yTop+0.5,half-0.5,Math.max(4,cellPxH-1));
          if(cellW>=54&&cellPxH>=12){
            g.fillStyle='#e6edf3';g.textAlign='center';
            g.fillText(`${fmtQ(c.sell)}|${fmtQ(c.buy)}`,cx0+half,yTop+cellPxH/2);
          }
        }else if(UI.fpMode==='delta'){
          const dv=c.buy-c.sell;
          g.fillStyle=dv>=0?`rgba(63,185,80,${op.toFixed(2)})`:`rgba(248,81,73,${op.toFixed(2)})`;
          g.fillRect(cx0,yTop+0.5,Math.max(8,cellW-bodyW-4),Math.max(4,cellPxH-1));
          if(cellW>=44&&cellPxH>=12){
            g.fillStyle='#e6edf3';g.textAlign='center';
            g.fillText((dv>=0?'+':'')+fmtQ(dv),cx0+(cellW-bodyW-4)/2,yTop+cellPxH/2);
          }
        }else{
          const tv=c.buy+c.sell;
          g.fillStyle=`rgba(88,166,255,${op.toFixed(2)})`;
          g.fillRect(cx0,yTop+0.5,Math.max(8,cellW-bodyW-4),Math.max(4,cellPxH-1));
          if(cellW>=44&&cellPxH>=12){
            g.fillStyle='#e6edf3';g.textAlign='center';
            g.fillText(fmtQ(tv),cx0+(cellW-bodyW-4)/2,yTop+cellPxH/2);
          }
        }
        if(poc&&c.index===poc.index){
          g.strokeStyle=FOOTPRINT_COLORS.poc;g.lineWidth=1.2;
          g.strokeRect(cx0,yTop+0.5,Math.max(8,cellW-bodyW-4),Math.max(4,cellPxH-1));
        }
      }
      g.fillStyle='#8b94a9';g.textAlign='center';
      g.fillText(new Date(bar.ts).toISOString().slice(11,16),x0+colW/2,H-8);
    });
  }

  function buildDetailHtml(sym,bundle,side,plus){
    const refNow=fin(bundle&&bundle.fetchedAt)?bundle.fetchedAt:undefined;
    const f5=analyzeWindow(bundle.closed5m,side,{intervalMs:FIVE_M_MS,baseCount:24,focusCount:12,asOf:refNow});
    const f1=analyzeWindow(bundle.closed1m,side,{intervalMs:ONE_M_MS,baseCount:45,focusCount:15,asOf:refNow});
    const comb=combineMultiScale(f5,f1,side,{asOf:refNow,context:'detail'});
    if(!comb.usable){
      return `<p class="mut">当前合约闭合子周期订单流未通过质量/时效门禁（${esc(comb.qualityReason||'数据不足或休市停牌')}），暂不评估微观订单流。</p>`;
    }
    const isLong=side!=='short';
    const stCls=comb.hardVeto?'err':(comb.delayMarketToLimit?'warn':(comb.highConviction?'ok':''));
    const bannerHtml=comb.reason
      ?`<div class="banner on ${stCls||'ok'}" style="margin:4px 0 8px;padding:6px 10px;font-size:12px"><b>${esc(comb.badge||'微观诊断')}</b>：${esc(comb.reason)}</div>`
      :'';

    const kpi=(title,val,sub,clsName)=>`<div style="background:var(--card2);border:1px solid var(--line);border-radius:9px;padding:7px 9px;flex:1 1 135px">`+
      `<span class="mut" style="font-size:11px;display:block">${esc(title)}</span>`+
      `<b class="${clsName||''}" style="font-size:13.5px">${val}</b>`+
      `<small class="mut" style="display:block;font-size:10.5px;margin-top:1px">${sub}</small>`+
    `</div>`;

    const absTxt=f5.usable
      ?(f5.passiveAbsorption?`✓ 已捕获 (${fmtPx(f5.absorptionPx)})`:'未显著触发')
      :'—';
    const absCls=f5.usable&&f5.passiveAbsorption?'up':'mut';
    const infTxt=f5.usable
      ?`${fmtSignedPct(f5.rawTail3DeltaPct)} (${f5.deltaInflection?'拐点成立':'未确认'})`
      :'—';
    const infCls=f5.usable?(f5.rawTail3DeltaPct>1.5?'up':(f5.rawTail3DeltaPct<-1.5?'down':'')):'mut';
    const f1Txt=f1.usable
      ?`${fmtSignedPct(f1.rawTail3DeltaPct)}${fin(f1.clipRatio)?` · 单笔${f1.clipRatio.toFixed(2)}x`:' · 笔数缺失'}`
      :'未验证';
    const f1Cls=f1.usable?(f1.trap?'down':(f1.rawTail3DeltaPct>1.5?'up':(f1.rawTail3DeltaPct<-1.5?'down':''))):'mut';
    const vwTxt=f5.usable
      ?`${fmtPx(f5.microVwap)} (${f5.aboveMicroVwap?(isLong?'站稳上方':'压制下方'):(isLong?'跌破均价':'突破均价')})`
      :'未验证';

    const sideBtns=['long','short'].map(s=>`<button type="button" data-of-side="${s}" class="${side===s?'on':''}">${s==='long'?'按做多评估':'按做空评估'}</button>`).join('');

    return `<div class="row" style="justify-content:space-between;margin-bottom:6px">`+
        `<div class="seg">${sideBtns}</div>`+
        `<span class="mut" style="font-size:11px">严格基于已收盘 5m(36根) + 1m(60根) 真实成交拆分 · 零盘口挂单噪音</span>`+
      `</div>`+
      bannerHtml+
      `<div class="row" style="gap:7px;align-items:stretch;flex-wrap:wrap">`+
        kpi(isLong?'3h底部被动限价吸收':'3h顶部被动限价吸收',esc(absTxt),f5.usable?`极值区逆向市价单被吸收后翻${isLong?'多':'空'}`:'—',absCls)+
        kpi('5m尾盘15m主动Delta',esc(infTxt),f5.usable?`前半30m ${fmtSignedPct(isLong?f5.h1DeltaPct:-f5.h1DeltaPct)} → 后半30m ${fmtSignedPct(isLong?f5.h2DeltaPct:-f5.h2DeltaPct)}`:'—',infCls)+
        kpi('1m临盘流 & 笔均强度',esc(f1Txt),f1.usable?(f1.trap?'⚠️ 临盘逆向冲击，忌追市价':'近3分钟真实成交单量比'):'—',f1Cls)+
        kpi('1h内微观5m VWAP',esc(vwTxt),f5.usable?(fin(f5.baseClipUsd)&&fin(f5.clipRatio)?`5m笔均单额 ${fmtUsd(f5.baseClipUsd*f5.clipRatio)} (${f5.clipRatio.toFixed(2)}x)`:'成交笔数字段缺失'):'—',f5.usable&&f5.aboveMicroVwap?'up':'mut')+
      `</div>`+
      (f5.usable?buildMiniDeltaStrip(f5.bars,'近 1 小时（12 × 5m 闭合柱）主动买卖净 Delta 轨迹'):'')+
      (f1.usable?buildMiniDeltaStrip(f1.bars,'近 15 分钟（15 × 1m 闭合柱）临盘执行微观流'):'')+
      (plus!==undefined?buildPlusSectionHtml(sym,bundle,side,plus):'');
  }

  async function renderDetailPanel(sym,force){
    if(typeof document==='undefined'||!sym)return;
    const anchor=document.getElementById('lsFold');
    if(!anchor||!anchor.parentNode)return;
    let fold=document.getElementById('orderflowFold');
    if(!fold){
      fold=document.createElement('details');
      fold.id='orderflowFold';
      fold.className='fold';
      fold.open=false;
      fold.innerHTML='<summary>订单流 · 吸收与足迹 <span id="ofStamp">5m + 1m 闭线 · 待加载</span></summary><div id="ofBody" class="fold-body"></div>';
      anchor.parentNode.insertBefore(fold,anchor.nextSibling);
      fold.ontoggle=()=>{if(fold.open){const curS=resolveStateS();if(curS?.dt?.sym)renderDetailPanel(curS.dt.sym,false)}};
    }
    if(!fold.open){
      const tag=fold.querySelector('summary span');if(tag)tag.textContent=sym+' · 展开加载';
      return;
    }
    const body=document.getElementById('ofBody');
    const stamp=document.getElementById('ofStamp');
    if(!body)return;

    const myReq=++UI.reqId;
    const myPlus=++UI.plusReqId;
    const inferSide=()=>{
      if(UI.side==='long'||UI.side==='short')return UI.side;
      if(root.SmcState&&root.SmcState.RISK&&root.SmcState.RISK.sym===sym&&(root.SmcState.RISK.side==='long'||root.SmcState.RISK.side==='short')){
        return root.SmcState.RISK.side;
      }
      return 'long';
    };
    const repaintAll=(bundle,plus)=>{
      const side=inferSide();
      body.innerHTML=buildDetailHtml(sym,bundle,side,plus);
      bindPanelEvents(body,sym,bundle,plus);
      paintFootprintCanvas(sym,plus);
    };
    const triggerPlus=(bundle)=>{
      const curPlus=getCachedPlus(sym);
      if(curPlus&&!force){paintFootprintCanvas(sym,curPlus);return}
      fetchSymbolOrderFlowPlus(sym,{force:!!force}).then(plus=>{
        const curS=resolveStateS();
        if(!plus||myPlus!==UI.plusReqId||(curS?.dt?.sym&&curS.dt.sym!==sym))return;
        const latestHit=UI.cache.get(sym);
        if(latestHit)repaintAll(latestHit.bundle,plus);
        if(typeof root.dtTacticalDraw==='function'&&curS?.tac?.sym===sym)root.dtTacticalDraw();
      }).catch(()=>{});
    };

    const hit=UI.cache.get(sym);
    if(hit&&!force&&Date.now()-hit.t<20000){
      const curPlus=getCachedPlus(sym);
      repaintAll(hit.bundle,curPlus||null);
      triggerPlus(hit.bundle);
      return;
    }
    body.innerHTML='<p class="mut"><span class="spin"></span> 正在拉取近端 5m + 1m 已闭合真实成交订单流…</p>';
    try{
      const bundle=await fetchSymbolMicroFlow(sym,{force:!!force});
      const curS=resolveStateS();
      if(myReq!==UI.reqId||(curS?.dt?.sym&&curS.dt.sym!==sym))return;
      if(!bundle||(!bundle.closed5m.length&&!bundle.closed1m.length)){
        body.innerHTML='<p class="mut">暂无可用细粒度闭合订单流数据。</p>';
        return;
      }
      UI.cache.set(sym,{t:Date.now(),bundle});
      while(UI.cache.size>60)UI.cache.delete(UI.cache.keys().next().value);
      const side=inferSide();
      const refNow=fin(bundle.fetchedAt)?bundle.fetchedAt:Date.now();
      const comb=combineMultiScale(
        analyzeWindow(bundle.closed5m,side,{intervalMs:FIVE_M_MS,baseCount:24,focusCount:12,asOf:refNow}),
        analyzeWindow(bundle.closed1m,side,{intervalMs:ONE_M_MS,baseCount:45,focusCount:15,asOf:refNow}),
        side,
        {asOf:refNow,context:'detail'}
      );
      if(stamp)stamp.textContent=`5m+1m 闭线 · ${comb.badge||'已就绪'} · ${new Date().toTimeString().slice(0,5)}`;
      repaintAll(bundle,getCachedPlus(sym)||null);
      triggerPlus(bundle);
    }catch(e){
      if(myReq!==UI.reqId)return;
      body.innerHTML=`<p class="mut">微观订单流加载失败：${esc(e&&e.message||e)}</p>`;
    }
  }

  function bindPanelEvents(body,sym,bundle,plus){
    const redraw=()=>{
      const side=(UI.side==='long'||UI.side==='short')?UI.side:((root.SmcState?.RISK?.sym===sym&&root.SmcState.RISK.side)||'long');
      body.innerHTML=buildDetailHtml(sym,bundle,side,plus);
      bindPanelEvents(body,sym,bundle,plus);
      paintFootprintCanvas(sym,plus);
    };
    body.querySelectorAll('[data-of-side]').forEach(btn=>btn.onclick=()=>{UI.side=btn.dataset.ofSide;redraw()});
    body.querySelectorAll('[data-of-sub]').forEach(btn=>btn.onclick=()=>{UI.subTab=btn.dataset.ofSub;redraw()});
    body.querySelectorAll('[data-abs-tier]').forEach(btn=>btn.onclick=()=>{UI.absTier=btn.dataset.absTier;redraw()});
    body.querySelectorAll('[data-abs-den]').forEach(btn=>btn.onclick=()=>{UI.absDensity=btn.dataset.absDen;redraw()});
    body.querySelectorAll('[data-fp-mode]').forEach(btn=>btn.onclick=()=>{UI.fpMode=btn.dataset.fpMode;redraw()});
    body.querySelectorAll('[data-fp-tf]').forEach(btn=>btn.onclick=()=>{UI.fpTf=btn.dataset.fpTf;redraw()});
  }

  return Object.freeze({
    FIVE_M_MS,ONE_M_MS,
    PRESSURE_DEFAULTS,PRESSURE_COLORS,ABSORPTION_TIERS,ABS_DENSITY_PRESETS,
    FOOTPRINT_TARGET_CELLS,FOOTPRINT_GRID_LADDER,FOOTPRINT_MIN_OPACITY,FOOTPRINT_COLORS,
    parseClosedMicroKlines,
    analyzeWindow,
    combineMultiScale,
    pressureSamplesFromKlines,
    computePressure,
    computeOrderbookPressure,
    bookCoverageLabel,
    bookPressureLabel,
    normalizeAggTrades,
    inferTickSize,
    aggregateBigTrades,
    resolveAbsorptionParams,
    resolveAbsorptionTier,
    passesAbsorptionL,
    closedBeyond,
    clusterAbsorptionSeeds,
    measureAbsorption,
    filterAbsorptionSignals,
    absorptionBand,
    resolveAbsorptionEnd,
    analyzeAbsorption,
    pickFootprintGridStep,
    encodeFootprintBars,
    aggregateFootprintCells,
    findFootprintPoc,
    footprintCellPeak,
    footprintCellOpacity,
    computeValueArea,
    computeMultiPeriodKeyLevels,
    fetchSymbolMicroFlow,
    fetchSymbolOrderFlowPlus,
    getCachedPlus,
    buildDetailHtml,
    renderDetailPanel
  });
});
