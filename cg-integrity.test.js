'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const vm=require('node:vm');
const {execFileSync}=require('node:child_process');
const NOW=Date.UTC(2026,11,5,23,30);
function frontend(){
  class Clock extends Date {static now(){return NOW}}
  const ctx=vm.createContext({Date:Clock,console,
    localStorage:{getItem:()=>null,setItem:()=>{}},
    fN:(v,d=2)=>Number(v).toFixed(d),fC:v=>String(v),$:()=>null,$$:()=>[],
    fetch:()=>{throw Error('Network forbidden in integrity tests')}});
  vm.runInContext(fs.readFileSync(path.join(__dirname,'cg.js'),'utf8'),ctx,{filename:'cg.js'});
  return {ctx,cg:vm.runInContext('CG',ctx)};
}
const btc={s:'BTC',px:100000,oi:35019768677,mc:878379749434,omp:98};
const eth={s:'ETH',px:2000,oi:17613788289,mc:163607714263,omp:30};
test('BTC 98% upstream ratio becomes 3.9869% from the same row',()=>{
  const {ctx}=frontend();
  assert.equal(ctx.cgOiMcapPct(btc).toFixed(4),'3.9869');
  assert.ok(Math.abs(ctx.cgOiMcapPct(btc)-btc.oi/btc.mc*100)<1e-12);
  assert.equal(btc.omp,98,'diagnostic input must remain untouched');
  assert.equal(ctx.cgOiMcapPct({...btc,ompRaw:999,omp:-99}),ctx.cgOiMcapPct(btc));
});
test('missing, zero, negative and nonfinite OI or cap do not fabricate a ratio',()=>{
  const {ctx}=frontend();
  for(const bad of [undefined,null,0,-1,NaN,Infinity,-Infinity,'',true,'100']){
    for(const field of ['oi','mc']){
      const row={oi:100,mc:1000,omp:98,[field]:bad};
      assert.equal(ctx.cgOiMcapPct(row),null,field+'='+String(bad));
      assert.equal(ctx.cgOiMcapText(row),'—');
    }
  }
  assert.equal(ctx.cgOiMcapPct(null),null);
  assert.equal(ctx.cgOiMcapPct({oi:1e308,mc:1e-308}),null,'overflow remains unknown');
});
test('main and detail renderers use derived ratios, not raw omp',()=>{
  const {ctx}=frontend();
  for(const html of [ctx.cgBentoHtml(btc),ctx.cgRowDetail(btc)]){
    assert.ok(html.includes('4.0%'));
    assert.ok(!html.includes('98.0%'));
  }
  assert.ok(ctx.cgRowDetail({s:'BTC',omp:98}).includes('<span>OI/市值</span><b>—</b>'));
});
test('OI/cap sorting uses derived values even when raw ordering is opposite',()=>{
  const {ctx,cg}=frontend();cg.sort='omp';cg.dir=-1;cg.rows=[btc,eth];
  const html=ctx.cgTableHtml(cg.rows);
  assert.ok(html.indexOf('data-s="ETH"')<html.indexOf('data-s="BTC"'));
});
function priced(){const f=frontend();Object.assign(f.cg,{rows:[btc,eth],sym:'ETH',unit:'btc',snapT:NOW});return f}
test('ETH selected: $1M is 10 BTC, never 500 selected coins',()=>{
  const {ctx,cg}=priced();
  assert.equal(ctx.cgAmt(1000000),'10.00 ₿');
  assert.equal(ctx.cgBtcPx(),100000);
  cg.sym='BTC';assert.equal(ctx.cgAmt(1000000),'10.00 ₿');
  cg.sym='SOL';assert.equal(ctx.cgAmt(1000000),'10.00 ₿');
});
test('BTC conversion rejects unknown, future, invalid or over-two-hour source time',()=>{
  const {ctx,cg}=priced();
  for(const t of [undefined,null,0,NaN,Infinity,String(NOW),NOW+1,NOW-7200001]){
    cg.snapT=t;assert.equal(ctx.cgAmt(1000000),'—','timestamp '+String(t));
  }
  cg.snapT=NOW-7200000;assert.equal(ctx.cgAmt(1000000),'10.00 ₿','exactly two hours remains within limit');
});
test('missing or invalid BTC price never falls back to ETH or another row',()=>{
  const {ctx,cg}=priced();
  cg.rows=[eth];assert.equal(ctx.cgAmt(1000000),'—');
  for(const px of [undefined,null,0,-1,NaN,Infinity,true,'100000']){
    cg.rows=[{...btc,px},eth];assert.equal(ctx.cgAmt(1000000),'—');
  }
  cg.rows=[btc,{...btc},eth];assert.equal(ctx.cgAmt(1000000),'—','ambiguous BTC rows');
  cg.unit='usd';cg.snapT=null;assert.equal(ctx.cgAmt(1000000),'$1000000');
});
function resolvePythonCmd(){
  for(const cmd of ['python3','python']){
    try{execFileSync(cmd,['--version'],{stdio:'ignore'});return cmd}catch(e){}
  }
  return 'python3';
}
function collectorRows(){
  const script=`import importlib.util,json,sys\nspec=importlib.util.spec_from_file_location('cg_collector',sys.argv[1])\nm=importlib.util.module_from_spec(spec);spec.loader.exec_module(m)\nbase={'symbol':'BTC','openInterest':35019768677,'marketCap':878379749434,'oiMcapPct':98}\nrows=[m.compact(base)]\nfor field in ('openInterest','marketCap'):\n for bad in (None,0,-1,float('nan'),float('inf'),True):\n  s=dict(base);s[field]=bad;rows.append(m.compact(s))\nrows.append(m.compact({'symbol':'BTC'}))\nrows.append(m.compact(dict(base,oiMcapPct=0)))\nprint(json.dumps(rows,allow_nan=False))`;
  return JSON.parse(execFileSync(resolvePythonCmd(),['-B','-c',script,path.join(__dirname,'cg-snapshot-collector.py')],{encoding:'utf8'}));
}
test('collector persists raw diagnostic and recomputes omp from emitted OI/cap',()=>{
  const [r]=collectorRows();assert.equal(r.ompRaw,98);
  assert.equal(r.omp.toFixed(4),'3.9869');
  assert.ok(Math.abs(r.omp-r.oi/r.mc*100)<0.000001);
});
test('collector missing/invalid ratio is explicit null, never default zero',()=>{
  const rows=collectorRows();
  for(const r of rows.slice(1,-1)){
    assert.ok(Object.hasOwn(r,'omp'));
    assert.equal(r.omp,null);
  }
  const missing=rows[rows.length-2];assert.equal(missing.ompRaw,null);
  assert.ok(Object.hasOwn(missing,'ompRaw'));
  assert.equal(rows.at(-1).ompRaw,0,'actual diagnostic zero is preserved');
});
