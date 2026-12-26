'use strict';
const test=require('node:test'),a=require('node:assert/strict');
const flow=require('./orderflow.js'),chart=require('./tac-chart.js'),mb=require('./mb-studies.js');
const T=Date.UTC(2025,0,1);
const partial={T,bids:[[99.9,1],[99.5,2],[99,1e7]],asks:[[100.1,30],[100.5,2]]};
const full={T,bids:[['99.9','1'],['97.5','1'],['96','99999']],asks:[['100.1','1'],['102.5','1']]};
const wide={T,bids:[[96,4]],asks:[[104,1]]};
const calc=flow.computeOrderbookPressure;

test('按簿中价与较窄侧统计；深侧大单不能反转方向，模型带不越界',()=>{
  const bp=calc(partial,92);
  a.equal(bp.mid,100);a.equal(bp.targetBandPct,.025);a.equal(bp.actualBandPct,.005);
  a.equal(bp.bidReachPct,.01);a.equal(bp.askReachPct,.005);
  a.equal(bp.partial,true);a.equal(bp.fullCoverage,false);
  a.equal(bp.bidQuote,298.9);a.equal(bp.askQuote,3204);
  a.equal(bp.side,'ask');a.equal(bp.tier,3);a.ok(bp.lower<bp.upper&&bp.upper<=100.5);
  a.equal(flow.bookCoverageLabel(bp),'±0.5%（部分覆盖）');
  const mirror=calc({T,bids:[[99.9,40],[99.5,2]],asks:[[100.1,1],[100.5,2],[101,1e7]]});
  a.equal(mirror.askQuote,301.1);a.equal(mirror.side,'bid');a.ok(mirror.lower>=99.5);
});

test('上限 2.5%，含边界；更小目标生效，临界部分覆盖不进位',()=>{
  const bp=calc(full,100,{bandPct:.5});
  a.equal(bp.fullCoverage,true);a.equal(bp.actualBandPct,.025);
  a.equal(bp.bidQuote,197.4);a.equal(bp.askQuote,202.6);
  a.equal(flow.bookCoverageLabel(bp),'±2.5%（完整覆盖）');
  a.equal(calc(full,null,{bandPct:.001}).askQuote,100.1);
  const near=calc({...full,asks:[[100.1,1],[102.499999,1]]});
  a.equal(near.partial,true);a.equal(near.bidQuote,99.9);
  a.doesNotMatch(flow.bookCoverageLabel(near),/±2\.5%/);
  a.equal(calc({T,bids:[[.0999,1],[.0975,2]],asks:[[.1001,2],[.1025,3]]}).fullCoverage,true);
});

test('缺边、坏档、锁盘、交叉、标的不符和过宽价差均缺测，真实平衡另列',()=>{
  for(const depth of [null,{},wide,{...full,asks:[]},{...full,s:'ETHUSDT'},
    ...[null,[98,0],[98,-2],[98,true],[98,'NaN'],[98,Infinity],[98],['',3],[99.9,3],[101,1]].map(row=>({...full,bids:[[99.9,1],row,[97,9]]})),
    {...full,asks:[[99.9,1]]},{...full,asks:[[99,2]]},{...full,asks:[[100.1,1],[102,2],[101,3]]}]){
    const bp=calc(depth,null,{symbol:'BTCUSDT'});
    a.equal(bp.state,'hidden');a.equal(bp.ratio,null);a.equal(bp.fullCoverage,false);
    a.equal(bp.actualBandPct,null);a.equal(bp.bidQuote,null);a.equal(bp.askQuote,null);
    a.match(flow.bookPressureLabel(bp),/缺测/);a.doesNotMatch(flow.bookPressureLabel(bp),/平衡|中性|完整覆盖/);
  }
  a.match(flow.bookPressureLabel(calc({T,bids:[[99,101]],asks:[[101,99]]})),/部分覆盖.*平衡/);
});

function bars(step,n){
  return Array.from({length:n},(_,i)=>{
    const t=T-(n-i)*step;
    return {t,endT:t+step-1,o:100,h:101,l:99,c:100,v:10,q:1000,tbq:900,trades:25};
  });
}

test('实测 HUD 与 K 线推断并列，历史色带不跨缺口，末根缺样不回填旧信号',()=>{
  const ks=bars(900000,7);ks.splice(3,1);ks.at(-1).tbq=null;
  const model=bp=>chart.tacticalModel({bars:ks,tf:'15m',layers:{pressure:true},ofPlus:{bookPressure:bp}});
  const m=model(calc(partial));
  a.match(m.hud[0].text,/盘口±0\.5%.*部分覆盖.*卖压/);
  a.match(m.hud[1].text,/K线主动成交推断.*最新缺测/);
  a.equal(m.bands.length,2);a.ok(m.bands.every(x=>x.source==='kline'));
  ks.at(-1).tbq=900;
  for(const bp of [null,calc(wide),{state:'band',side:'bid',tier:1,ratio:.4}]){
    const hud=model(bp).hud;
    a.match(hud[0].text,/盘口缺测/);a.match(hud[1].text,/K线主动成交推断.*主买/);
  }
});

test('作战室使用快照中价而非逐笔价；缺测不显示中性或固定半径',async()=>{
  const sym='DETAILUSDT';
  const jget=async url=>url.includes('/depth?')?partial:url.includes('/aggTrades?')?[{p:88,q:1,T,m:false}]:[];
  const plus=await flow.fetchSymbolOrderFlowPlus(sym,{now:T,jget});
  a.equal(plus.bookPressure.mid,100);a.equal(plus.trades[0].px,88);
  const closed=step=>flow.parseClosedMicroKlines(bars(step,60),step,T);
  const bundle={closed1m:closed(60000),closed5m:closed(300000),fetchedAt:T};
  const html=bookPressure=>flow.buildDetailHtml(sym,bundle,'long',{...plus,bookPressure}).split('id="ofPlusHost"')[1];
  a.match(html(plus.bookPressure),/盘口±0\.5%.*部分覆盖/);
  a.match(html(calc(wide)),/盘口缺测/);a.doesNotMatch(html(calc(wide)),/中性|平衡|±2\.5%/);
});

test('流动性按每行实测范围标注，仅相邻同范围连线，榜单仍按整份快照排序',()=>{
  const sample=(d,i,key='depth')=>mb.book({...d,T:T+i},'HISTUSDT',key);
  const r=sample(partial,0);
  a.equal(r.stats[0][1],'298.9');a.match(r.ratioStamp,/±0\.5%.*部分/);
  a.equal(sample(partial,1).lines[0][1].length,2);
  const changed=sample(full,2);
  a.deepEqual(changed.lines[0][1],[197.4]);a.equal(changed.rows.length,3);
  a.match(changed.rows[0].at(-1),/完整覆盖/);a.match(changed.rows[1].at(-1),/部分覆盖/);
  a.throws(()=>sample({...full,asks:[[90,2]]},3),/缺测/);
  const empty=sample(wide,4);
  a.deepEqual(empty.lines,[]);a.equal(empty.stats[2][1],'—');a.equal(empty.rows.length,4);
  a.match(mb.render(empty),/统计范围：缺测/);
  const ranking=sample(partial,5,'orders');
  a.equal(ranking.rows[0][1],'99');a.match(ranking.note,/不限统计范围/);
  a.equal(sample(partial,5).lines[0][1].length,1);
});
