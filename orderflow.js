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

  /* ---------------- 单币作战室：5m + 1m 细粒度已成交订单流诊断卡 ---------------- */
  const UI={cache:new Map(),reqId:0,side:'auto'};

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

  function buildDetailHtml(sym,bundle,side){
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
      (f1.usable?buildMiniDeltaStrip(f1.bars,'近 15 分钟（15 × 1m 闭合柱）临盘执行微观流'):'');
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
      fold.open=true;
      fold.innerHTML='<summary>微观已成交订单流 · 被动吸收与 Delta 拐点 <span id="ofStamp">5m + 1m 闭线 · 待加载</span></summary><div id="ofBody" class="fold-body"></div>';
      anchor.parentNode.insertBefore(fold,anchor.nextSibling);
      fold.ontoggle=()=>{if(fold.open){const curS=resolveStateS();if(curS?.dt?.sym)renderDetailPanel(curS.dt.sym,false)}};
    }
    if(!fold.open)return;
    const body=document.getElementById('ofBody');
    const stamp=document.getElementById('ofStamp');
    if(!body)return;

    const myReq=++UI.reqId;
    const inferSide=()=>{
      if(UI.side==='long'||UI.side==='short')return UI.side;
      if(root.SmcState&&root.SmcState.RISK&&root.SmcState.RISK.sym===sym&&(root.SmcState.RISK.side==='long'||root.SmcState.RISK.side==='short')){
        return root.SmcState.RISK.side;
      }
      return 'long';
    };
    const hit=UI.cache.get(sym);
    if(hit&&!force&&Date.now()-hit.t<20000){
      const side=inferSide();
      body.innerHTML=buildDetailHtml(sym,hit.bundle,side);
      bindPanelEvents(body,sym,hit.bundle);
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
      body.innerHTML=buildDetailHtml(sym,bundle,side);
      bindPanelEvents(body,sym,bundle);
    }catch(e){
      if(myReq!==UI.reqId)return;
      body.innerHTML=`<p class="mut">微观订单流加载失败：${esc(e&&e.message||e)}</p>`;
    }
  }

  function bindPanelEvents(body,sym,bundle){
    body.querySelectorAll('[data-of-side]').forEach(btn=>btn.onclick=()=>{
      UI.side=btn.dataset.ofSide;
      body.innerHTML=buildDetailHtml(sym,bundle,UI.side);
      bindPanelEvents(body,sym,bundle);
    });
  }

  return Object.freeze({
    FIVE_M_MS,ONE_M_MS,
    parseClosedMicroKlines,
    analyzeWindow,
    combineMultiScale,
    fetchSymbolMicroFlow,
    buildDetailHtml,
    renderDetailPanel
  });
});
