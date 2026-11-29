/* 持仓市值安静数据底座：为「决策总台 / 共振池 / 单币证据」提供 cap-snapshot.json 复用缓存（独立市值Tab已下线）。 */
'use strict';
const CAP={rows:null,snapT:0,loading:null};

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
    if(v&&Date.now()-v.t<30*60*1000&&Array.isArray(v.rows)){
      return v.rows.map(a=>capSanitizeRow({s:a[0],p:a[1],c:a[2],v:a[3],oi:a[4],mc:a[5],nm:a[6]}));
    }
  }catch(e){}
  return null;
}

async function capEnsureQuiet(){
  if(CAP.rows&&CAP.rows.length)return CAP.rows;
  if(CAP.loading)return CAP.loading;
  const cached=capRowsCache();
  if(cached&&cached.length){CAP.rows=cached;return CAP.rows}
  CAP.loading=(async()=>{
    try{
      const r=await jget('cap-snapshot.json',15000);
      if(r&&Array.isArray(r.coins)&&r.coins.length){
        CAP.rows=r.coins.map(capSanitizeRow);
        CAP.snapT=r.generatedAt||0;
        try{localStorage.setItem('oif_cap_rows_v2',JSON.stringify({t:Date.now(),rows:CAP.rows.map(x=>[x.sym,x.px,x.chg,x.vol,x.oi,x.mcap,x.cgname])}))}catch(e){}
        return CAP.rows;
      }
    }catch(e){}
    finally{CAP.loading=null}
    return null;
  })();
  return CAP.loading;
}

globalThis.capEnsureQuiet=capEnsureQuiet;
