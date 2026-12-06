'use strict';
// V4 离线验证与多所永续 OI 聚合回归测试：快照 Schema 不变量、扣费数学一致性与前端渲染模块
const test=require('node:test'),a=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const ValidationView=require('./validation-view.js');

test('validation.json：大样本实证数据结构完整、扣费净均值与小样本标记严格自洽',()=>{
  const v=JSON.parse(fs.readFileSync(path.join(__dirname,'validation.json'),'utf8'));
  a.equal(v.schemaVersion,1);
  a.equal(v.version,'offline-validation-v1');
  a.ok(v.scope.universeCount>=10);
  a.ok(v.scope.totalDailyObs>=200);
  a.ok(v.scope.totalHourlyObs>=2000);
  const costPct=v.scope.roundTripCostBps/100;

  for(const win of ['1d','2d','3d']){
    const w=v.quadrantValidation[win];
    a.ok(w&&w.quadrants,win);
    for(const q of ['squeeze','trend','flush','cover']){
      const row=w.quadrants[q];
      a.ok(row,`${win}.${q}`);
      a.equal(row.smallSample,row.n<30,`${win}.${q} smallSample`);
      if(row.n>0){
        a.ok(Math.abs((row.grossMeanPct-costPct)-row.netMeanPct)<=0.002,`${win}.${q} 净均值须等于毛均减双边成本`);
      }else{
        a.equal(row.netMeanPct,null);
      }
    }
  }

  const buckets=v.scoreCalibration.buckets;
  a.equal(buckets.length,4);
  for(const b of buckets){
    a.equal(b.smallSample,b.n<30);
    if(b.n>0)a.ok(Math.abs((b.grossMeanPct-costPct)-b.netMeanPct)<=0.002);
  }

  const grid=v.exitGridValidation.rows;
  a.equal(grid.length,9);
  const prod=grid.filter(r=>r.isProdActive);
  a.equal(prod.length,1);
  a.equal(prod[0].tp1WeightPct,72);
  a.equal(prod[0].maxHoldHours,48);
});

test('multi-oi-snapshot.json：多所持仓加总、占比归一与 8h 等效费率极差数学自洽',()=>{
  const m=JSON.parse(fs.readFileSync(path.join(__dirname,'multi-oi-snapshot.json'),'utf8'));
  a.equal(m.schemaVersion,1);
  a.ok(Array.isArray(m.activeVenues)&&m.activeVenues.length>=2);
  a.ok(Array.isArray(m.coins)&&m.coins.length>=30);
  a.ok(m.totals.totalOiUsd>1e9);

  for(const c of m.coins.slice(0,30)){
    const vs=Object.values(c.venues);
    a.equal(vs.length,c.venueCount);
    const sumOi=vs.reduce((s,x)=>s+x.oi,0);
    a.ok(Math.abs(sumOi-c.totalOiUsd)<=1.0,`${c.base} 分所 OI 加总对齐`);
    const sumShare=vs.reduce((s,x)=>s+x.share,0);
    a.ok(Math.abs(sumShare-100)<=0.25,`${c.base} 分所占比和约为 100%`);
    const bnOi=c.venues.binance?.oi||0;
    a.ok(Math.abs(bnOi/c.totalOiUsd*100-c.binanceSharePct)<=0.05,`${c.base} 币安占比准确`);
    const frs=vs.map(x=>x.fr8h).filter(x=>typeof x==='number');
    if(frs.length>=2){
      const sp=(Math.max(...frs)-Math.min(...frs))*10000;
      a.ok(Math.abs(sp-c.frSpreadBps)<=0.05,`${c.base} 8h 费率极差准确`);
    }
  }
});

test('ValidationView：币种映射（含 1000 前缀）、三向排序与离线面板 HTML 转义',()=>{
  const m=JSON.parse(fs.readFileSync(path.join(__dirname,'multi-oi-snapshot.json'),'utf8'));
  const v=JSON.parse(fs.readFileSync(path.join(__dirname,'validation.json'),'utf8'));

  const btc=ValidationView.coinOfMultiOi('BTCUSDT',m);
  a.ok(btc&&btc.base==='BTC');
  const pepe=ValidationView.coinOfMultiOi('1000PEPEUSDT',{coins:[{base:'PEPE',sym:'1000PEPEUSDT',totalOiUsd:100}]});
  a.ok(pepe&&pepe.base==='PEPE');

  const byOff=ValidationView.sortMultiCoins(m.coins,'offbn','');
  a.ok(byOff[0].binanceSharePct<=byOff[byOff.length-1].binanceSharePct);

  const bySpread=ValidationView.sortMultiCoins(m.coins,'spread','');
  a.ok((bySpread[0].frSpreadBps??-1)>=(bySpread[1].frSpreadBps??-1));

  const html=ValidationView.buildValidationHtml({...v,engine:'numpy<script>alert(1)</script>'});
  a.ok(html.includes('numpy&lt;script&gt;'));
  a.ok(!html.includes('<script>alert'));
  a.ok(html.includes('★ 现行'));
});

test('离线验证工作流与服务端定时配置齐全',()=>{
  const wf=fs.readFileSync(path.join(__dirname,'.github/workflows/offline-validation.yml'),'utf8');
  a.match(wf,/multi-oi-collector\.py/);
  a.match(wf,/offline-validator\.py/);
  a.match(wf,/v4-offline\.test\.js/);
  a.ok(fs.existsSync(path.join(__dirname,'tools/tokyo/multi-oi.service')));
  a.ok(fs.existsSync(path.join(__dirname,'tools/tokyo/multi-oi.timer')));
  a.ok(fs.existsSync(path.join(__dirname,'tools/tokyo/multi-oi.sh')));
});
