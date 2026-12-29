'use strict';
/* 2026-12-25 四项零付费数据源增强回归测试：
 * 1) 主图叠加 Max Pain、25D 上/下行、Hyperliquid 多/空加权均价线
 * 2) 主图正下方联动 CVD / 主动净量副图（缺失 tbq 留白防伪）
 * 3) Deribit & Yahoo 期权 ATM IV、近远端期限结构倒挂/升水与行权价走廊侧栏
 * 4) HL 24h 滚动历史快照、零价格漂移伪造的 1h/4h/24h 大户调仓榜与分价位足迹 */
const test=require('node:test');
const a=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const vm=require('node:vm');
const {execFileSync}=require('node:child_process');

const ROOT=__dirname;
const SmcCore=require('./smc.js');
globalThis.SmcCore=SmcCore;
const TacChart=require('./tac-chart.js');

function findPython(){
  for(const cmd of ['python','python3']){
    try{execFileSync(cmd,['--version'],{stdio:'ignore'});return cmd}catch(e){}
  }
  throw new Error('未找到可用 Python 解释器');
}

function makeBars(n=80,stepMs=900000){
  return Array.from({length:n},(_,i)=>{
    const c=100+i*0.1;
    const q=100000+i*1000;
    const tbq=i===5?null:(i%3===0?q*0.35:q*0.65);
    return {t:i*stepMs,endT:(i+1)*stepMs-1,o:c-0.1,h:c+0.5,l:c-0.5,c,v:q/c,q,tbq};
  });
}

test('升级 1 & 2：主图叠加 Max Pain / 25D 上下行 / HL 多空均价线，以及联动 CVD 副图零伪造留白',()=>{
  const bars=makeBars(60);
  const last=bars.at(-1).c;
  const gx={
    sym:'BTCUSDT',expiry:'ALL',expiryLabel:'ALL',spot:last,netGex:18.5,
    pw:last*0.95,cw:last*1.05,hvl:last*0.99,maxPain:last*0.97,
    buy25:last*0.93,sell25:last*1.08,atmIv:72.4,termSlopePct:-18.2
  };
  const wh={
    avgLongPx:last*0.96,avgShortPx:last*1.04,
    nearLongPx:last*0.92,nearShortPx:last*1.09,
    rebalance:{'4h':{netDelta:2500000}}
  };
  const m=TacChart.tacticalModel({
    bars,tf:'15m',sym:'BTCUSDT',
    layers:{gex:true,wh:true,cvd:true},
    gx,gxReady:true,wh
  });
  const titles=m.priceLines.map(p=>p.title);
  a.ok(titles.includes('Max Pain'),'主图须叠加 Max Pain 线');
  a.ok(titles.includes('25D上行'),'主图须叠加 25D 上行线');
  a.ok(titles.includes('25D下行'),'主图须叠加 25D 下行线');
  a.ok(titles.includes('HL多均价'),'主图须叠加 Hyperliquid 多头加权均价线');
  a.ok(titles.includes('HL空均价'),'主图须叠加 Hyperliquid 空头加权均价线');
  a.ok(m.hud.some(h=>h.text.includes('IV 72.4%')&&h.text.includes('倒挂-18.2%')),'GEX HUD 须展示 ATM IV 与期限倒挂');
  a.ok(m.hud.some(h=>h.text.includes('HL巨鲸')&&h.text.includes('4h净调仓')),'HL 巨鲸 HUD 须展示均价与净调仓');

  /* CVD 副图：第 5 根 tbq=null 必须留白不补 0 伪造卖盘 */
  a.equal(m.cvd.hasData,true);
  a.equal(m.cvd.validCount,59);
  a.equal('value' in m.cvd.line[5],false,'缺失 tbq 的 K 线在 CVD 副图必须输出 whitespace');
  a.equal('value' in m.cvd.delta[5],false,'缺失 tbq 的 K 线在 Delta 柱必须输出 whitespace');
  const d0=2*bars[0].tbq-bars[0].q;
  a.ok(Math.abs(m.cvd.delta[0].value-d0)<1e-6);
  a.ok(Math.abs(m.cvd.line[0].value-d0)<1e-6);

  /* 关闭 wh / cvd 图层后不渲染对应数据 */
  const mOff=TacChart.tacticalModel({bars,tf:'15m',sym:'BTCUSDT',layers:{wh:false,cvd:false},wh});
  a.equal(mOff.cvd,null);
  a.equal(mOff.priceLines.some(p=>p.title.startsWith('HL')),false);

  /* P1-1 深色主题保护：传入 layout.panes 时绝不浅覆盖抹除深色背景与文字色 */
  const opts=TacChart.baseOptions({CrosshairMode:{Normal:0}},{layout:{panes:{separatorColor:'rgba(35,44,63,.95)',enableResize:true}}});
  a.equal(opts.layout.background.type,'solid');
  a.equal(opts.layout.background.color,'#0d121c','传入 panes 配置时必须保留深色背景，严禁退化为白底');
  a.equal(opts.layout.textColor,'#8b94a9');
  a.equal(opts.layout.panes.enableResize,true);

  /* P2-1 移动端窄屏价签去堆叠：超过 6 条参考线时仅核心价位显示右轴标签，次要参考线保持虚线不遮挡画布 */
  const manyDefs=[
    {price:100,color:'#f0b90b',title:'入场'},
    {price:98,color:'#f6465d',title:'止损'},
    {price:103,color:'#2ebd85',title:'TP1'},
    {price:101,color:'#fbbf24',title:'HVL零Γ'},
    {price:105,color:'#60a5fa',title:'Max Pain'},
    {price:108,color:'#38bdf8',title:'25D上行'},
    {price:93,color:'#a78bfa',title:'25D下行'},
    {price:92,color:'#a78bfa',title:'HL多强平'}
  ];
  const desktopLines=TacChart.mapPriceLineDefs(manyDefs,false);
  a.equal(desktopLines.filter(x=>x.axisLabelVisible).length,8);
  const compactLines=TacChart.mapPriceLineDefs(manyDefs,true);
  a.equal(compactLines.length,8,'所有参考线仍须保留绘制');
  a.deepEqual(compactLines.filter(x=>x.axisLabelVisible).map(x=>x.title),['入场','止损','TP1','HVL零Γ']);
  a.equal(compactLines.find(x=>x.price===105).axisLabelVisible,false);
  a.equal(compactLines.find(x=>x.price===105).title,'');
});

test('升级 3：Deribit 与 Python 期权均正确计算 ATM IV、近远端期限倒挂，并输出行权价走廊 HTML',()=>{
  const ctx=vm.createContext({
    console,Date,Map,Set,Math,Number,Object,Array,String,JSON,isFinite,parseInt,parseFloat,
    $:()=>null,$$:()=>[],fC:v=>String(Math.round(v)),fPrice:v=>Number(v).toFixed(2),clsP:()=>'',toast:()=>{},
    jget:async()=>null,pool:async()=>[]
  });
  vm.runInContext(fs.readFileSync(path.join(ROOT,'stock.js'),'utf8'),ctx);
  const now=Date.UTC(2026,11,25,12,0,0);
  /* 构造近端 2 天 (27DEC26, ATM IV 80%) vs 远端 30 天 (24JAN27, ATM IV 50%) -> 倒挂 (50/80 - 1) = -37.5% */
  const deribitRows=[
    {instrument_name:'BTC-27DEC26-90000-C',underlying_price:95000,open_interest:120,mark_iv:82},
    {instrument_name:'BTC-27DEC26-95000-C',underlying_price:95000,open_interest:300,mark_iv:80},
    {instrument_name:'BTC-27DEC26-95000-P',underlying_price:95000,open_interest:280,mark_iv:80},
    {instrument_name:'BTC-27DEC26-100000-C',underlying_price:95000,open_interest:500,mark_iv:78},
    {instrument_name:'BTC-27DEC26-90000-P',underlying_price:95000,open_interest:450,mark_iv:84},
    {instrument_name:'BTC-24JAN27-95000-C',underlying_price:95000,open_interest:400,mark_iv:50},
    {instrument_name:'BTC-24JAN27-95000-P',underlying_price:95000,open_interest:350,mark_iv:50},
    {instrument_name:'BTC-24JAN27-105000-C',underlying_price:95000,open_interest:600,mark_iv:52},
    {instrument_name:'BTC-24JAN27-85000-P',underlying_price:95000,open_interest:550,mark_iv:54}
  ];
  const pkg=ctx.GexState.buildCryptoGexPackage(deribitRows,'BTC','BTCUSDT',now);
  a.equal(pkg.atmIv,80);
  a.equal(pkg.nearIv,80);
  a.equal(pkg.farIv,50);
  a.equal(pkg.termSlopePct,-37.5,'近端 80% vs 远端 50% 必须算得近端倒挂 -37.5%');
  a.equal(pkg.byExpiry['0'].atmIv,80);
  a.equal(pkg.byExpiry['0'].termSlopePct,-37.5,'单到期切片保留整体期限倒挂信息');

  const htmlGex=ctx.GexState.renderCorridorHtml(pkg,{mode:'gex'});
  a.match(htmlGex,/ATM IV/);
  a.match(htmlGex,/80\.0%/);
  a.match(htmlGex,/近端倒挂 -37\.5%/);
  a.match(htmlGex,/现价基准/);
  a.match(htmlGex,/Call墙|Put墙/);
  const htmlOi=ctx.GexState.renderCorridorHtml(pkg,{mode:'oi'});
  a.match(htmlOi,/gx-bar oi/);

  /* Python gex-snapshot-collector.py 同构验证 */
  const py=findPython();
  const pyCheck=`
import importlib.util, json, sys
from pathlib import Path
spec = importlib.util.spec_from_file_location('gex_col', str(Path(sys.argv[1]) / 'gex-snapshot-collector.py'))
mod = importlib.util.module_from_spec(spec); spec.loader.exec_module(mod)
contracts = [
  {'exp':'2026-12-27','t_yrs':2/365,'strike':85000,'is_call':False,'oi':180,'iv':0.85},
  {'exp':'2026-12-27','t_yrs':2/365,'strike':90000,'is_call':True,'oi':120,'iv':0.82},
  {'exp':'2026-12-27','t_yrs':2/365,'strike':95000,'is_call':True,'oi':300,'iv':0.80},
  {'exp':'2026-12-27','t_yrs':2/365,'strike':95000,'is_call':False,'oi':280,'iv':0.80},
  {'exp':'2026-12-27','t_yrs':2/365,'strike':100000,'is_call':True,'oi':500,'iv':0.78},
  {'exp':'2026-12-27','t_yrs':2/365,'strike':90000,'is_call':False,'oi':450,'iv':0.84},
  {'exp':'2026-12-27','t_yrs':2/365,'strike':105000,'is_call':True,'oi':200,'iv':0.79},
  {'exp':'2027-01-24','t_yrs':30/365,'strike':95000,'is_call':True,'oi':400,'iv':0.50},
  {'exp':'2027-01-24','t_yrs':30/365,'strike':95000,'is_call':False,'oi':350,'iv':0.50},
]
m = mod.compute_metrics('BTCUSDT', 'Deribit', 95000.0, contracts, mult=1.0)
print(json.dumps({'atmIv':m['atmIv'],'nearIv':m['nearIv'],'farIv':m['farIv'],'termSlopePct':m['termSlopePct']}))
`;
  const pyOut=JSON.parse(execFileSync(py,['-c',pyCheck,ROOT],{encoding:'utf8'}).trim());
  a.deepEqual(pyOut,{atmIv:80,nearIv:80,farIv:50,termSlopePct:-37.5});
});

test('升级 4：HL 24h 滚动历史快照零价格漂移伪造、1h/4h 大户增仓榜与分价位足迹及 whale.js 渲染',()=>{
  const py=findPython();
  const pyWhaleCheck=`
import importlib.util, json, sys, tempfile
from pathlib import Path
spec = importlib.util.spec_from_file_location('hl_col', str(Path(sys.argv[1]) / 'hl-whale-collector.py'))
mod = importlib.util.module_from_spec(spec); spec.loader.exec_module(mod)
H = 3600 * 1000
T = 1798200000000

# 1) 纯价格漂移测试：持仓币量 sz 不变、BTC 涨 +10% 绝不得伪造任何加仓
f_base = mod.build_history_frame(T - 4*H, {'BTC': 100000.0}, {'BTC': [{'a':'0x1','s':'L','sz':10.0,'v':1000000,'e':98000.0}]})
f_same = mod.build_history_frame(T, {'BTC': 110000.0}, {'BTC': [{'a':'0x1','s':'L','sz':10.0,'v':1100000,'e':98000.0}]})
top_drift, coin_drift = mod.compute_rebalance_deltas(f_same, [f_base, f_same], {'BTC': {'0x1': 1}})
assert coin_drift['BTC']['4h']['netDelta'] == 0, coin_drift
assert coin_drift['BTC']['4h']['lAdd'] == 0
assert coin_drift['BTC']['4h']['whalesChanged'] == 0

# 2) 真实加多 + 新开空 + 24h 裁剪 + 10分钟去重
f_old = {'ts': T - 30*H, 'marks': {'BTC': 90000.0}, 'pos': {'BTC': {'0x1': [5.0, 90000.0]}}}
f_1h  = mod.build_history_frame(T - 1*H, {'BTC': 100000.0, 'ETH': 3000.0}, {
  'BTC': [{'a':'0x1','s':'L','sz':10.0,'v':1000000,'e':98000.0}],
  'ETH': [{'a':'0x3','s':'S','sz':-100.0,'v':300000,'e':3050.0}]
})
f_cur = mod.build_history_frame(T, {'BTC': 100000.0, 'ETH': 3000.0}, {
  'BTC': [
    {'a':'0x1','s':'L','sz':15.0,'v':1500000,'e':98600.0},  # +5 BTC long @ mark 100k = +$500K
    {'a':'0x2','s':'S','sz':-2.0,'v':200000,'e':101000.0}   # new 2 BTC short @ entry 101k = $202K
  ],
  'ETH': [{'a':'0x3','s':'S','sz':-200.0,'v':600000,'e':3025.0}]  # +100 ETH short @ mark 3k = $300K
})
frames = mod.update_history_frames([f_old, f_base, f_1h], f_cur)
assert len(frames) == 3, len(frames)  # f_old (>28h) pruned
top_rb, coin_rb = mod.compute_rebalance_deltas(f_cur, frames, {'BTC': {'0x1': 1, '0x2': 2}, 'ETH': {'0x3': 1}})
assert top_rb['windows']['1h']['available'] is True
assert top_rb['windows']['4h']['available'] is True
assert top_rb['windows']['24h']['available'] is False
btc1 = coin_rb['BTC']['1h']
assert btc1['lAdd'] == 500000 and btc1['sAdd'] == 202000 and btc1['netDelta'] == 298000, btc1
assert btc1['whalesChanged'] == 2
assert len(btc1['bands']) >= 2
assert top_rb['windows']['1h']['topInflow'][0]['coin'] == 'BTC'
assert top_rb['windows']['1h']['topOutflow'][0]['coin'] == 'ETH'
print(json.dumps({'top': top_rb, 'btc1': btc1, 'avgL': mod.weighted_avg_entry([{'s':'L','sz':2,'e':100},{'s':'L','sz':6,'e':104}], 'L')}))
`;
  const rbRes=JSON.parse(execFileSync(py,['-c',pyWhaleCheck,ROOT],{encoding:'utf8'}).trim());
  a.equal(rbRes.avgL,103,'加权入场均价须按持仓币量严格加权 (2×100+6×104)/8=103');

  /* whale.js 前端汇总与调仓足迹视图渲染测试 */
  const hostEl={innerHTML:'',querySelectorAll:()=>[]};
  const now=Date.now();
  const mockData={
    generatedAt:now-60000,source:'hyperliquid',usersScanned:1500,accountsHit:1480,lagNote:'hourly',
    rebalance:rbRes.top,
    coins:[{
      coin:'BTC',mark:100000,oi:500000000,fund:0.0001,
      wl:{n:2,l:1,s:1,vL:1500000,vS:200000,avgLongPx:98600,avgShortPx:101000},
      rebalance:{'1h':rbRes.btc1,'4h':rbRes.btc1},
      holders:[
        {a:'0x111111',s:'L',sz:15,v:1500000,e:98600,lv:10,lt:'c',up:21000,roe:0.14,lq:91000},
        {a:'0x222222',s:'S',sz:-2,v:200000,e:101000,lv:5,lt:'i',up:2000,roe:0.05,lq:118000}
      ]
    }]
  };
  const wCtx=vm.createContext({
    console,Date,Map,Set,Math,Number,Object,Array,String,JSON,isFinite,encodeURIComponent,
    setTimeout,clearTimeout,setInterval:()=>1,clearInterval:()=>{},
    document:{hidden:false,querySelector:()=>null},
    $:sel=>sel==='#whaleHost'?hostEl:null,$$:()=>[],
    fC:v=>String(Math.round(v)),fN:(v,d=2)=>Number(v).toFixed(d),
    jget:async()=>mockData
  });
  vm.runInContext(fs.readFileSync(path.join(ROOT,'whale.js'),'utf8'),wCtx);
  vm.runInContext('WHALE.data = '+JSON.stringify(mockData)+'; WHALE.loadTs = Date.now(); WHALE.tab = "rebalance"; WHALE.rbWin = "1h"; whaleRender();',wCtx);
  const sum=wCtx.whaleGetCoinSummary('BTCUSDT');
  a.equal(sum.avgLongPx,98600);
  a.equal(sum.avgShortPx,101000);
  a.equal(sum.rebalance['1h'].netDelta,298000);
  const board=wCtx.whaleGetRebalanceBoard('1h');
  a.equal(board.data.topInflow[0].coin,'BTC');
  a.match(hostEl.innerHTML,/大户增仓榜/);
  a.match(hostEl.innerHTML,/调仓足迹/);
  a.match(hostEl.innerHTML,/多加最多/);
  a.match(hostEl.innerHTML,/#1/);

  /* Tokyo 脚本已接入 --history-file 与独立作业锁 */
  const hlSh=fs.readFileSync(path.join(ROOT,'tools/tokyo/hl-whale.sh'),'utf8');
  a.match(hlSh,/--history-file/);
  a.match(hlSh,/oi-radar-hl-whale\.lock/);
});
