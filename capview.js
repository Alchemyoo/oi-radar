/* 持仓市值安静数据底座：为「决策总台 / 共振池 / 单币证据」提供 cap-snapshot.json 复用缓存（独立市值Tab已下线）。 */
'use strict';
const CAP={rows:null,snapT:0,fetchedAt:0,loading:null,restored:false};
const CAP_REVALIDATE=30*60*1000,CAP_SOURCE_MAX=2*60*60*1000;
function capFresh(){const age=Date.now()-CAP.snapT;return !!(CAP.rows?.length&&CAP.snapT>0&&age>=0&&age<=CAP_SOURCE_MAX)}

function capSanitizeRow(c){
  const sym=c.s||c.sym,isStock=typeof isTradFiSymbol==='function'&&isTradFiSymbol(sym);
  const px=c.p??c.px,chg=c.c??c.chg,vol=c.v??c.vol,oi=c.oi;
  const mc=isStock?null:(c.mc??c.mcap??null);
  const nm=isStock?(typeof stockMetaOf==='function'?stockMetaOf(sym).n:'传统金融合约'):(c.nm??c.cgname??'');
  return {sym,base:sym.slice(0,-4),px,chg,vol,oi,oiv:oi*px,mcap:mc>0?mc:null,cgname:nm,ratio:(mc>0)?oi*px/mc:null,isStock};
}

function capRowsCache(){
  try{
    const v=JSON.parse(localStorage.getItem('oif_cap_rows_v2')||'null');
    if(v&&Array.isArray(v.rows))return {
      rows:v.rows.map(a=>capSanitizeRow({s:a[0],p:a[1],c:a[2],v:a[3],oi:a[4],mc:a[5],nm:a[6]})),
      snapT:Number(v.generatedAt)||0,fetchedAt:Number(v.t)||0
    };
  }catch(e){}
  return null;
}

function capEnsureQuiet(){
  if(CAP.loading)return CAP.loading;
  if(!CAP.restored){
    CAP.restored=true;
    const cached=capRowsCache();
    if(cached){CAP.rows=cached.rows;CAP.snapT=cached.snapT;CAP.fetchedAt=cached.snapT>0?cached.fetchedAt:0}
  }
  const age=Date.now()-CAP.fetchedAt;
  if(CAP.fetchedAt>0&&age>=0&&age<CAP_REVALIDATE)return Promise.resolve(capFresh()?CAP.rows:null);
  CAP.loading=Promise.resolve().then(async()=>{
    try{
      const r=await jget('cap-snapshot.json',10000,{cache:'no-store'});
      if(!r||!Array.isArray(r.coins)||!r.coins.length)throw new Error('市值快照格式无效');
      const rows=r.coins.map(capSanitizeRow);
      CAP.rows=rows;CAP.snapT=Number(r.generatedAt)||0;CAP.fetchedAt=Date.now();
      try{localStorage.setItem('oif_cap_rows_v2',JSON.stringify({t:CAP.fetchedAt,generatedAt:CAP.snapT,rows:rows.map(x=>[x.sym,x.px,x.chg,x.vol,x.oi,x.mcap,x.cgname])}))}catch(e){}
    }catch(e){}
    return capFresh()?CAP.rows:null;
  }).finally(()=>{CAP.loading=null});
  return CAP.loading;
}

globalThis.capEnsureQuiet=capEnsureQuiet;
