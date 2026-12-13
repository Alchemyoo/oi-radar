const test=require('node:test'),a=require('node:assert/strict'),m=require('./mb-studies.js');
const t=Date.UTC(2026,11,12),step=900000;
const bar=i=>[t+i*step,100,101,99,100,1,t+(i+1)*step-1,100,5,1,65];
test('Coinbase joins by exact closed time and rejects unmatched or open prices',()=>{
  const r=m.premium([[t/1000,0,0,0,102],[(t+step)/1000,0,0,0,104]],[bar(0),bar(1)],step,t+step);
  a.equal(r.rows.length,1);a.equal(r.lines[0][1][0],2);
});
test('Tide signs USD premiums, deduplicates pages and resets at New York midnight in DST',()=>{
  const midnight=Date.UTC(2026,6,2,4),x=(id,time,cp='C')=>({trade_id:id,timestamp:time,price:.1,index_price:100,amount:2,instrument_name:'BTC-A-100-'+cp,direction:cp==='C'?'buy':'sell'});
  const r=m.tide([x(1,midnight-1),x(2,midnight),x(2,midnight),x(3,midnight,'P')],step,'BTC',midnight+10);
  a.deepEqual(r.lines[0][1],[20,20]);a.deepEqual(r.lines[2][1],[20,40]);
});
test('CVD rejects missing / boolean active volumes and time gaps',()=>{
  a.equal(m.cvd([bar(0),bar(1)],step,t+2*step).lines[0][1][1],60);
  const bad=bar(0);bad[10]=false;a.throws(()=>m.cvd([bad],step,t+step));a.throws(()=>m.cvd([bar(0),bar(2)],step,t+4*step));
});
test('OI aggregates complete intervals only',()=>{
  const rows=[3,9,2,5].map((oi,i)=>({oi,t:t+i*300000}));
  a.deepEqual(m.candles(rows,step,t+step*2).candles,[{t,o:3,h:9,l:2,c:2}]);
});
test('Liquidation scenarios conserve OI in each leverage and apply ratio and MMR',()=>{
  const rows=[100,200,190].map((oiv,i)=>({t:t+i*step,oiv,share:.8}));
  const calc=model=>m.liquidation([0,1,2].map(bar),rows,step,model,t+4*step).grid;
  const g=calc('v1');a.equal(g.length,140);
  for(let i=0;i<5;i++)a.ok(Math.abs(g.reduce((s,r)=>s+r.amounts[i],0)-100)<1e-8);
  a.notDeepEqual(g,calc('v2'));a.notDeepEqual(calc('v2'),calc('v3'));
});
test('Whales weight entries by size and separate short positions',()=>{
  const holders=[{s:'L',v:10,e:10,sz:1},{s:'L',v:60,e:20,sz:3},{s:'S',v:30,e:30,sz:1}];
  const r=m.whales({coins:[{coin:'BTC',holders}]},'BTC',[]);a.equal(r.rows[0][4],'17.5');a.equal(r.rows[1][4],'30');
});
test('OKX keeps matching contract only, in contract units',()=>{
  const details=[{ts:t,bkPx:10,sz:15,posSide:'long'}];
  const r=m.real({code:'0',data:['BTC','ETH'].map(instId=>({details,instId}))},'BTC');a.equal(r.rows.length,1);a.equal(r.rows[0][3],'15');
});
test('Depth samples isolated by instrument and duplicate source times ignored',()=>{
  const d={T:t,bids:[[10,2]],asks:[[11,1]]};m.book(d,'BTCUSDT','depth');a.equal(m.book(d,'BTCUSDT','depth').rows.length,1);
  a.equal(m.book({...d,T:t+1},'ETHUSDT','depth').rows.length,1);a.equal(m.book(d,'BTCUSDT','orders').rows[0][3].text,'20');
});
