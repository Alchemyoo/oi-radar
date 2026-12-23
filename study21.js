/* Frozen 2.1 shadow study. No trading, storage or order sizing here. */
(function(root,make){
  if(typeof module==='object'&&module.exports)module.exports=make();
  else root.Study21=make();
})(globalThis,function(){
  'use strict';
  const V='focus-21.1',M=60000,H=60*M,finite=Number.isFinite;
  const active=t=>t&&['pending','open'].includes(t.status);
  const fresh=(ts,now,ms)=>Number.isSafeInteger(ts)&&ts>0&&ts<=now&&now-ts<=ms;
  const lastEnd=(now,iv)=>Math.floor(now/iv)*iv-1;
  const confidence=n=>n<10?'研究':n<30?'低':n<60?'常规':n<100?'较高':'可检验';
  function estimate(p){
    const w=p.wf||{},lim=p.execMode==='limit';
    const [count,wr,avg,tp,fill]=lim?[w.limN,w.limWr,w.limAvgR,w.limTp1Rate,w.limFillRate]:[w.n,w.wr,w.avgR,w.tp1Rate,1];
    const rate=x=>finite(x)&&x>=0&&x<=100;
    const n=Number.isSafeInteger(count)&&count>0&&rate(wr)&&finite(avg)?count:0;
    // Beta(5,5) prior for win and first-target probabilities, zero-R prior for mean.
    const win=n?(n*wr+500)/(n+10):null;
    let ev=null;
    if(n&&rate(tp)&&finite(fill)&&fill>0&&fill<=1&&finite(p.netRR1)&&finite(p.netRR2)){
      const p1=(n*tp/100+5)/(n+10),p2=p1*0.32;
      const net=p1*.72*Math.min(1.4,p.netRR1)+.28*(p2*Math.min(2.8,p.netRR2)+(p1-p2)*.03)-(1-p1);
      ev=Math.min(n*avg/(n+3),net)*fill;
      if(p.microFlow?.delayedFromMarket){
        if(finite(p.preDelayR))ev=Math.min(ev,p.preDelayR);
        if(ev>0)ev*=.92;
      }
    }
    // 波段 30 天(720根1h)单币滚动样本集中在 10~20 笔；以 n>=10 配合 Beta(5,5) 收缩胜率 >=58% 与期望 >=0.05R 兼顾防过拟合与可触发性
    return {n,win,ev,confidence:confidence(n),strong:n>=10&&win>=58&&ev>=.05};
  }
  function structure(bars,now,side){
    // Two consecutive 15m closes from six 5m bars, aligned to UTC quarters.
    const end=lastEnd(now,15*M);
    const rows=bars.filter(b=>b.endT<=end).slice(-6);
    if(rows.length!==6||rows.some((b,i)=>b.endT!==end-(5-i)*5*M||b.t!==b.endT-5*M+1||!finite(b.c)||b.c<=0))return null;
    const d=side==='long'?1:-1;
    return {at:end,ok:(rows[5].c-rows[2].c)*d>0&&(rows[5].c-rows[3].o)*d>0};
  }
  function oiChange(rows,sym,now){
    if(!Array.isArray(rows))return null;
    const [a,b]=rows.slice(-2),num=x=>['string','number'].includes(typeof x)&&finite(+x)&&+x>0;
    if(![a,b].every(r=>r?.symbol===sym&&num(r.sumOpenInterest)&&Number.isSafeInteger(r.timestamp)&&r.timestamp%(5*M)===0))return null;
    if(b.timestamp-a.timestamp!==5*M||!fresh(b.timestamp,now,10*M))return null;
    const pct=(+b.sumOpenInterest/+a.sumOpenInterest-1)*100;
    return finite(pct)?{at:b.timestamp,pct}:null;
  }
  function classify(p,now){
    const e=estimate(p),m=p.microFlow||{},s=p.marketState||{},l=s.ltf,h=s.htf;
    const d=p.side==='long'?1:-1,dir=d===1?'bull':'bear';
    const closed=(b,iv)=>b?.quality==='ok'&&b.intervalMs===iv&&b.closeTime===lastEnd(now,iv);
    const valid=closed(l,H)&&closed(h,4*H)&&fresh(s.observedAt,now,H)&&p.signalAt===l.closeTime+1;
    const reversal=/扫损|震荡|承接V反|力竭|假突破/.test(p.tag);
    const range=l?.efficiency==='range',aligned=h?.direction===dir;
    // 允许 mid/trend 及未触及 high/trend 门控的 mid/range、high/range（趋势/回踩类在震荡回撤态要求 4h+1h 均线方向一致，仍拦截 mixed 与 low/*）
    const volOk=l?.volatility==='mid'||(l?.volatility==='high'&&range);
    const match=valid&&volOk&&
      (range?(reversal?(aligned||h.direction==='mixed'):(aligned&&l.direction===dir)):l.efficiency==='trend'&&!reversal&&aligned&&l.direction===dir);
    const f5At=m.asOf5m??m._flow5m?.asOf??p.metaLabel?.flow5mAsOf;
    const flow=m.verified===true&&m.usable===true&&fresh(f5At,now,10*M);
    const absorb=flow&&m.passiveAbsorption===true,turn=flow&&m.deltaInflection===true;
    // 5m 被动吸收或 Delta 拐点任一成立即满足微观确认，双成立仍享满分加成
    const flowOk=absorb||turn;
    const fifteen=p.structure21?.at===lastEnd(now,15*M)&&p.structure21.ok===true;
    const q=fresh(p.quoteSourceAt,now,15000)&&p._quoteInvalid!==true;
    const dist=finite(p.atr)&&p.atr>0&&finite(p.anchor21)?Math.abs(p.entry-p.anchor21)/p.atr:Infinity;
    const oi=fresh(p.oi21?.at,now,10*M)&&finite(p.oi21.pct)?p.oi21:null;
    const flowPts=absorb&&turn?25:(absorb?18:(turn?17:0));
    const parts=[match?(aligned?20:15):0,(fifteen?15:0)+(dist<=.55?10:0),
      flowPts,(oi?.pct>0?7:0)+(finite(p.cvd4Pct)&&p.cvd4Pct*d>0?8:0),
      (p.netRR1>=.68?7:0)+(p.netRR2>=1.5?8:0)];
    const score=parts.reduce((a,b)=>a+b,0);
    let grade=score>=90?'S+':score>=82?'S':score>=72?'A':score>=60?'B':'C';
    if(!e.strong&&score>=82)grade='A';
    const selected=e.strong&&match&&flowOk&&fifteen&&q&&dist<=.55&&p.netRR1>=.68&&grade[0]==='S';
    const ready=selected?null:!valid||!flow||!q?'行情未齐':!e.strong?'样本不足':!match?'环境不符':!flowOk?'等5m吸收':!fifteen?'等15m结构':dist>.55?'偏离入场':p.netRR1<.68?'净盈亏比不足':'评分未达S';
    const behavior=!oi||!finite(p.cvd4Pct)?'数据不足':p.cvd4Pct*d>0?(oi.pct>0?'顺向增仓':'回补减仓'):(oi.pct>0&&absorb?'逆流增仓吸收':'反向资金');
    return {version:V,estimate:e,match,absorb,turn,fifteen,oiPct:oi?oi.pct:null,behavior,score,parts,grade,selected,state:selected?'精选有效':ready};
  }
  function createRows(p,now,style,policy,sizing){
    if(style!=='swing'||p.isStock||!p.sym)return [];
    const c=p.study21||classify(p,now),base=p.execMode==='limit'||fresh(p.quoteSourceAt,now,15000);
    if(!base||!p.inputHash)return [];
    const sz=sizing&&typeof sizing==='object'?sizing:null;
    const frozenRisk=(sz&&finite(sz.effectiveRiskUsd)&&sz.effectiveRiskUsd>0)?sz.effectiveRiskUsd:null;
    const frozenEpoch=(sz&&finite(sz.freezeEpoch)&&sz.freezeEpoch>0)?sz.freezeEpoch:(finite(p.freezeEpoch)&&p.freezeEpoch>0?p.freezeEpoch:null);
    const make=(arm,tp1Weight,maxHoldMs)=>({
      id:`s21_${arm}_${p.sym}_${p.signalAt}_${p.inputHash.slice(0,8)}`,
      arm,version:V,sym:p.sym,base:p.base||p.sym,tag:p.tag||'',side:p.side,execMode:p.execMode,
      style:'swing',replayVersion:1,tp1Weight,maxHoldMs,auditComplete:false,
      entry:p.entry,sl:p.sl,tp1:p.tp1,tp2:p.tp2,costPct:p.costPct,policySha256:policy||p.policySha256||null,
      freezeEpoch:frozenEpoch,
      sizingMode:sz?.sizingMode||null,
      marginUsd:sz&&finite(sz.marginUsd)?sz.marginUsd:null,
      leverage:sz&&finite(sz.leverage)?sz.leverage:null,
      unitRiskAtFill:frozenRisk,
      riskUsd:frozenRisk,
      pnlUsd:null,
      signalAt:p.signalAt,quoteSourceAt:p.quoteSourceAt??null,openedAt:now,filledAt:p.execMode==='market'?now:null,
      status:p.execMode==='market'?'open':'pending',hitTp1:false,floatR:0,realizedR:null,
      regime:p.marketState?.ltf?.key||'unknown',grade:c.grade,score:c.score,estEv:c.estimate.ev,sampleN:c.estimate.n
    });
    const out=[make('base72',.72,48*H),make('base50',.5,24*H)];
    if(c.selected)out.push(make('sel72',.72,48*H),make('sel50',.5,24*H));
    return out;
  }
  function pairGroupOf(arm){
    if(arm==='base72'||arm==='base50')return 'base';
    if(arm==='sel72'||arm==='sel50')return 'sel';
    return String(arm||'');
  }
  function append(list,rows){
    /* 成对入组门禁：同一对照对（base72/base50 或 sel72/sel50）同币只要任一臂在途，本轮整对跳过，避免单臂入组破坏配对对照 */
    const seen=new Set(list.map(t=>t.id));
    const openArm=new Set(list.filter(active).map(t=>`${t.arm}|${t.sym}`));
    const openPair=new Set(list.filter(active).map(t=>`${pairGroupOf(t.arm)}|${t.sym}`));
    const add=rows.filter(r=>r&&!seen.has(r.id)&&!openArm.has(`${r.arm}|${r.sym}`)&&!openPair.has(`${pairGroupOf(r.arm)}|${r.sym}`));
    return {next:[...add,...list],added:add.length};
  }
  const closed=t=>t&&['tp2_win','be_win','sl_loss','time_exit'].includes(t.status)&&t.replayVersion===1&&t.auditComplete===true&&!t.auditError&&finite(t.realizedR);
  function stats(rows){
    const c=rows.filter(closed).sort((a,b)=>(a.closedAt||a.openedAt)-(b.closedAt||b.openedAt));
    const n=c.length;if(!n)return {n:0,win:null,ev:null,pf:null,pfInfinite:false,dd:0,streak:0};
    let eq=0,peak=0,dd=0,s=0,streak=0,gw=0,gl=0,wins=0;
    for(const t of c){
      const r=t.realizedR;eq+=r;if(eq>peak)peak=eq;if(peak-eq>dd)dd=peak-eq;
      if(r>0){wins++;gw+=r;s=0}else{gl+=Math.abs(r);s++;if(s>streak)streak=s}
    }
    const pfInfinite=gl===0&&gw>0;
    return {n,win:wins/n*100,ev:eq/n,pf:gl>0?gw/gl:(pfInfinite?Infinity:0),pfInfinite,dd,streak};
  }
  function pairedComparison(rows,armA,armB){
    const sigKey=(t,arm)=>{
      if(typeof t.id==='string'&&t.id.includes(`_${arm}_`))return t.id.replace(`_${arm}_`,'_');
      return `${t.sym||''}_${t.signalAt||t.openedAt||''}`;
    };
    const mapA=new Map(),mapB=new Map();
    for(const t of rows){
      if(!closed(t))continue;
      if(t.arm===armA)mapA.set(sigKey(t,armA),t);
      else if(t.arm===armB)mapB.set(sigKey(t,armB),t);
    }
    const matchedA=[],matchedB=[];
    for(const [k,aRow] of mapA.entries()){
      const bRow=mapB.get(k);
      if(bRow){matchedA.push(aRow);matchedB.push(bRow)}
    }
    const n=matchedA.length;
    const meanDeltaR=n?matchedB.reduce((acc,bRow,i)=>acc+(bRow.realizedR-matchedA[i].realizedR),0)/n:null;
    return {
      n,
      unmatchedA:mapA.size-n,
      unmatchedB:mapB.size-n,
      [armA]:stats(matchedA),
      [armB]:stats(matchedB),
      meanDeltaR,
      jointFactors:'TP1分仓(72% vs 50%)与最大持仓(48h vs 24h)同时变化，不可单独归因于分仓比例'
    };
  }
  function summarize(list,now,policy,freezeEpoch){
    const own=(list||[]).filter(t=>{
      if(!t||t.version!==V)return false;
      if(policy&&t.policySha256!==policy)return false;
      if(finite(freezeEpoch)&&freezeEpoch>0){
        if(finite(t.freezeEpoch)&&t.freezeEpoch>0&&t.freezeEpoch!==freezeEpoch)return false;
        if(!finite(t.openedAt)||t.openedAt<freezeEpoch)return false;
      }
      return true;
    });
    const arms={};for(const a of ['base72','base50','sel72','sel50'])arms[a]=stats(own.filter(t=>t.arm===a));
    const paired={
      base:pairedComparison(own,'base72','base50'),
      sel:pairedComparison(own,'sel72','sel50')
    };
    const byTag=new Map();
    for(const t of own.filter(t=>t.arm==='base72'))(byTag.get(t.tag)||byTag.set(t.tag,[]).get(t.tag)).push(t);
    const health=[...byTag.entries()].map(([tag,rows])=>{
      const all=stats(rows),d30=stats(rows.filter(t=>now-(t.closedAt||t.openedAt)<=30*24*H));
      const regimes={};for(const t of rows)(regimes[t.regime]??=[]).push(t);
      const reg=Object.fromEntries(Object.entries(regimes).map(([k,v])=>[k,stats(v)]));
      const status=all.n<30?'研究观察':all.ev>=.12&&all.pf>=1.4&&all.win>=62?'优先验证':all.ev>=0&&all.pf>=1?'保留':all.n>=60&&all.ev<0&&all.pf<1?'淘汰候选':'暂停评估';
      return {tag,all,d30,regimes:reg,status};
    }).sort((a,b)=>b.all.n-a.all.n||(b.all.ev??-9)-(a.all.ev??-9));
    return {
      version:V,total:own.length,active:own.filter(active).length,arms,paired,health,
      riskUnitDisclosure:'Study21 核心统计以策略 R 为准；仅入组冻结 unitRiskAtFill 的新记录输出模拟美元，无风险基数的旧记录不按当前配置折算美元'
    };
  }
  return Object.freeze({VERSION:V,estimate,structure,oiChange,classify,createRows,append,summarize});
});
