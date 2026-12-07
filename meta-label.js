/* 路线三：Marcos López de Prado 三重障碍元标签（Triple-Barrier Meta-Labeling）纯静态零依赖推理引擎
   - 主过滤器：浅树单调约束 LightGBM（45 棵 depth=2 树，支持原生 NaN 缺失分支与精确树路径 log-odds 特征归因守恒）
   - 对照基线：并发唯一度加权标准化 L2 逻辑回归（C=0.15，固定 12 维中位数插补 z=0 线性超平面）
   - 严格防伪门禁：严禁将缺失的基础成交量/成交额/主动买额/5m 微观流补 0 或拒绝布尔强转；域外（美股/非回踩/非1h）、核心特征不全或闭线/微观流过期一律禁止标 verified 或硬否决/升 S。 */
'use strict';
(function(root,factory){
  const smcRef=typeof SmcCore!=='undefined'?SmcCore:(typeof require==='function'?(()=>{try{return require('./smc.js')}catch(e){return null}})():null);
  const ofRef=typeof OrderFlowCore!=='undefined'?OrderFlowCore:(typeof require==='function'?(()=>{try{return require('./orderflow.js')}catch(e){return null}})():null);
  const api=factory(root,smcRef,ofRef);
  if(typeof module!=='undefined'&&module.exports)module.exports=api;
  if(root)root.MetaLabelCore=api;
})(typeof globalThis!=='undefined'?globalThis:(typeof window!=='undefined'?window:this),function(root,smcInit,ofInit){
  const HOUR_MS=3600000;
  const FIVE_M_MS=300000;
  const NINE_15M_MS=900000;
  const DEFAULT_API='https://fapi.binance.com';
  const fin=Number.isFinite;
  const CANONICAL_KEYS=[
    'atr_pct','atr_rank72','vhf28','adx14','rsi_dir','ema_spread_atr',
    'dist_e20_atr','avwap_dist_atr','vp_max_dens','vp_va_pos','ltf_cvd4_dir','m5_flow_score'
  ];

  /* 纯 JS 零依赖 UTF-8 SHA-256（RFC 6234），用于热加载与内嵌元标签模型指纹完整性核验 */
  const SHA256_K=[
    0x428a2f98,0x71374491,0xb5c0fbcf,0xe9b5dba5,0x3956c25b,0x59f111f1,0x923f82a4,0xab1c5ed5,
    0xd807aa98,0x12835b01,0x243185be,0x550c7dc3,0x72be5d74,0x80deb1fe,0x9bdc06a7,0xc19bf174,
    0xe49b69c1,0xefbe4786,0x0fc19dc6,0x240ca1cc,0x2de92c6f,0x4a7484aa,0x5cb0a9dc,0x76f988da,
    0x983e5152,0xa831c66d,0xb00327c8,0xbf597fc7,0xc6e00bf3,0xd5a79147,0x06ca6351,0x14292967,
    0x27b70a85,0x2e1b2138,0x4d2c6dfc,0x53380d13,0x650a7354,0x766a0abb,0x81c2c92e,0x92722c85,
    0xa2bfe8a1,0xa81a664b,0xc24b8b70,0xc76c51a3,0xd192e819,0xd6990624,0xf40e3585,0x106aa070,
    0x19a4c116,0x1e376c08,0x2748774c,0x34b0bcb5,0x391c0cb3,0x4ed8aa4a,0x5b9cca4f,0x682e6ff3,
    0x748f82ee,0x78a5636f,0x84c87814,0x8cc70208,0x90befffa,0xa4506ceb,0xbef9a3f7,0xc67178f2
  ];
  function utf8Bytes(str){
    const out=[];
    for(let i=0;i<str.length;i++){
      let c=str.charCodeAt(i);
      if(c<0x80)out.push(c);
      else if(c<0x800){out.push(0xc0|(c>>6),0x80|(c&0x3f))}
      else if(c>=0xd800&&c<=0xdbff&&i+1<str.length){
        const c2=str.charCodeAt(++i);
        const cp=0x10000+(((c&0x3ff)<<10)|(c2&0x3ff));
        out.push(0xf0|(cp>>18),0x80|((cp>>12)&0x3f),0x80|((cp>>6)&0x3f),0x80|(cp&0x3f));
      }else{out.push(0xe0|(c>>12),0x80|((c>>6)&0x3f),0x80|(c&0x3f))}
    }
    return out;
  }
  function rotr(x,n){return (x>>>n)|(x<<(32-n))}
  function sha256Hex(str){
    const bytes=utf8Bytes(String(str));
    const bitLen=bytes.length*8;
    bytes.push(0x80);
    while((bytes.length%64)!==56)bytes.push(0);
    const hi=Math.floor(bitLen/0x100000000),lo=bitLen>>>0;
    bytes.push((hi>>>24)&0xff,(hi>>>16)&0xff,(hi>>>8)&0xff,hi&0xff,(lo>>>24)&0xff,(lo>>>16)&0xff,(lo>>>8)&0xff,lo&0xff);
    let h0=0x6a09e667,h1=0xbb67ae85,h2=0x3c6ef372,h3=0xa54ff53a,h4=0x510e527f,h5=0x9b05688c,h6=0x1f83d9ab,h7=0x5be0cd19;
    const w=new Array(64);
    for(let off=0;off<bytes.length;off+=64){
      for(let j=0;j<16;j++){
        const p=off+j*4;
        w[j]=((bytes[p]<<24)|(bytes[p+1]<<16)|(bytes[p+2]<<8)|bytes[p+3])>>>0;
      }
      for(let j=16;j<64;j++){
        const s0=(rotr(w[j-15],7)^rotr(w[j-15],18)^(w[j-15]>>>3))>>>0;
        const s1=(rotr(w[j-2],17)^rotr(w[j-2],19)^(w[j-2]>>>10))>>>0;
        w[j]=(w[j-16]+s0+w[j-7]+s1)>>>0;
      }
      let a=h0,b=h1,c=h2,d=h3,e=h4,f=h5,g=h6,h=h7;
      for(let j=0;j<64;j++){
        const S1=(rotr(e,6)^rotr(e,11)^rotr(e,25))>>>0;
        const ch=((e&f)^((~e)&g))>>>0;
        const t1=(h+S1+ch+SHA256_K[j]+w[j])>>>0;
        const S0=(rotr(a,2)^rotr(a,13)^rotr(a,22))>>>0;
        const maj=((a&b)^(a&c)^(b&c))>>>0;
        const t2=(S0+maj)>>>0;
        h=g;g=f;f=e;e=(d+t1)>>>0;d=c;c=b;b=a;a=(t1+t2)>>>0;
      }
      h0=(h0+a)>>>0;h1=(h1+b)>>>0;h2=(h2+c)>>>0;h3=(h3+d)>>>0;
      h4=(h4+e)>>>0;h5=(h5+f)>>>0;h6=(h6+g)>>>0;h7=(h7+h)>>>0;
    }
    return [h0,h1,h2,h3,h4,h5,h6,h7].map(x=>x.toString(16).padStart(8,'0')).join('');
  }
  function sortKeysDeep(v){
    if(v===null||typeof v!=='object')return v;
    if(Array.isArray(v))return v.map(sortKeysDeep);
    const out={};
    for(const k of Object.keys(v).sort()){
      if(v[k]!==undefined)out[k]=sortKeysDeep(v[k]);
    }
    return out;
  }
  function computeModelSha256(m){
    if(!m||typeof m!=='object')return null;
    const core={
      schemaVersion:m.schemaVersion,
      modelId:m.modelId,
      datasetSha256:m.datasetSha256,
      ablationSpecVersion:m.ablationSpecVersion,
      thresholds:m.thresholds,
      features:m.features,
      lightgbm:m.lightgbm,
      logisticRegression:m.logisticRegression
    };
    return sha256Hex(JSON.stringify(sortKeysDeep(core)));
  }

  const DEFAULT_MODEL={"schemaVersion":1,"modelId":"oi-radar-metalabel-lgb-lr-v1","datasetSha256":"9855ddd089a4fbf8898a686f04b883d51b17ab6d43e7a08d482834f5e2cd160a","ablationSpecVersion":"avwap-vp-intersect-v2+micro-5m-strict-v2+meta-lgb-lr-v2","thresholds":{"vetoBelow":0.42,"halfRiskBelow":0.48,"boostAbove":0.53,"highConvictionAbove":0.56},"features":[{"index":0,"key":"atr_pct","label":"1h ATR波动占比%","monotone":-1,"gainPct":12.57,"splitCount":15,"lrCoefStd":-0.07246},{"index":1,"key":"atr_rank72","label":"72h波动分位秩","monotone":-1,"gainPct":6.56,"splitCount":11,"lrCoefStd":0.04231},{"index":2,"key":"vhf28","label":"28h趋势效率VHF","monotone":0,"gainPct":9.52,"splitCount":12,"lrCoefStd":-0.05318},{"index":3,"key":"adx14","label":"Wilder ADX14","monotone":0,"gainPct":4.17,"splitCount":6,"lrCoefStd":-0.14324},{"index":4,"key":"rsi_dir","label":"顺向居中RSI14","monotone":0,"gainPct":34.24,"splitCount":28,"lrCoefStd":0.65949},{"index":5,"key":"ema_spread_atr","label":"均线发散度/ATR","monotone":0,"gainPct":11.97,"splitCount":18,"lrCoefStd":0.02625},{"index":6,"key":"dist_e20_atr","label":"距EMA20紧凑度/ATR","monotone":-1,"gainPct":6.64,"splitCount":9,"lrCoefStd":-0.48648},{"index":7,"key":"avwap_dist_atr","label":"距锚定AVWAP/ATR","monotone":0,"gainPct":10.53,"splitCount":14,"lrCoefStd":0.1972},{"index":8,"key":"vp_max_dens","label":"前方筹码墙峰值密度","monotone":-1,"gainPct":1.44,"splitCount":2,"lrCoefStd":-0.01956},{"index":9,"key":"vp_va_pos","label":"相对72h POC价值区位置","monotone":0,"gainPct":2.1,"splitCount":4,"lrCoefStd":-0.0798},{"index":10,"key":"ltf_cvd4_dir","label":"近4柱顺向主动Delta%","monotone":1,"gainPct":0.27,"splitCount":1,"lrCoefStd":-0.02405},{"index":11,"key":"m5_flow_score","label":"5m被动吸收与拐点分","monotone":1,"gainPct":0.0,"splitCount":0,"lrCoefStd":0.0456}],"lightgbm":{"nTrees":45,"maxDepth":2,"numLeaves":4,"learningRate":0.045,"trees":[{"f":4,"t":8.19186521428618,"d":true,"m":"None","ev":0.2795845978443938,"L":{"f":0,"t":1.257415423868953,"d":true,"m":"None","ev":0.2619867994741928,"L":{"l":0.2769284136997872,"ev":0.2769284136997872},"R":{"l":0.25282738294337853,"ev":0.25282738294337853}},"R":{"f":6,"t":2.300550118234681,"d":true,"m":"None","ev":0.29407647941794046,"L":{"l":0.29914371983796517,"ev":0.29914371983796517},"R":{"l":0.27199736016647813,"ev":0.27199736016647813}}},{"f":4,"t":9.374920436307415,"d":true,"m":"None","ev":0.001016758498753807,"L":{"f":4,"t":4.231014901676748,"d":true,"m":"None","ev":-0.01109738175778667,"L":{"l":-0.021606647597270393,"ev":-0.021606647597270393},"R":{"l":-0.003579049933412373,"ev":-0.003579049933412373}},"R":{"f":1,"t":0.6180555555555557,"d":true,"m":"None","ev":0.015348381455373825,"L":{"l":0.026946845636217798,"ev":0.026946845636217798},"R":{"l":0.004710074223411176,"ev":0.004710074223411176}}},{"f":4,"t":9.374920436307415,"d":true,"m":"None","ev":-0.00238708190837184,"L":{"f":1,"t":0.09027777777777779,"d":true,"m":"None","ev":-0.01443662837056738,"L":{"l":0.006277726873511528,"ev":0.006277726873511528},"R":{"l":-0.019817475968648957,"ev":-0.019817475968648957}},"R":{"f":5,"t":0.43158268084507595,"d":true,"m":"None","ev":0.011854638714145252,"L":{"l":-0.0020310099470309336,"ev":-0.0020310099470309336},"R":{"l":0.016562635722715147,"ev":0.016562635722715147}}},{"f":4,"t":9.374920436307415,"d":true,"m":"None","ev":0.0016834416166211686,"L":{"f":0,"t":1.2591968336899806,"d":true,"m":"None","ev":-0.010873138816457266,"L":{"l":0.007393297886689338,"ev":0.007393297886689338},"R":{"l":-0.02294470948535193,"ev":-0.02294470948535193}},"R":{"f":3,"t":37.06106243359656,"d":true,"m":"None","ev":0.016002549186052123,"L":{"l":0.020460171672034972,"ev":0.020460171672034972},"R":{"l":-1.1578399855962414e-05,"ev":-1.1578399855962414e-05}}},{"f":4,"t":11.966721414490133,"d":true,"m":"None","ev":-0.0007875582056530124,"L":{"f":0,"t":1.2697239310395954,"d":true,"m":"None","ev":-0.007657899714805112,"L":{"l":0.0030200122585308377,"ev":0.0030200122585308377},"R":{"l":-0.01587306650571561,"ev":-0.01587306650571561}},"R":{"f":6,"t":1.4955957768733634,"d":true,"m":"None","ev":0.014385677715050822,"L":{"l":0.035908057128095895,"ev":0.035908057128095895},"R":{"l":0.0016401488121924053,"ev":0.0016401488121924053}}},{"f":4,"t":11.871004239484412,"d":true,"m":"None","ev":0.0024788705508733714,"L":{"f":0,"t":0.9463730250322805,"d":true,"m":"None","ev":-0.006099840850134362,"L":{"l":0.016587988403896456,"ev":0.016587988403896456},"R":{"l":-0.010618753508970192,"ev":-0.010618753508970192}},"R":{"f":1,"t":0.8958333333333334,"d":true,"m":"None","ev":0.020869157750111104,"L":{"l":0.0324051621375293,"ev":0.0324051621375293},"R":{"l":0.0006653852119268325,"ev":0.0006653852119268325}}},{"f":7,"t":1.9085421047605367,"d":true,"m":"None","ev":-0.0018505204137581111,"L":{"f":1,"t":0.09027777777777779,"d":true,"m":"None","ev":-0.006715719901911259,"L":{"l":0.00980418432667888,"ev":0.00980418432667888},"R":{"l":-0.010297088863759508,"ev":-0.010297088863759508}},"R":{"l":0.017693967060564995,"ev":0.017693967060564995}},{"f":4,"t":4.081015312678397,"d":true,"m":"None","ev":0.00266607445877053,"L":{"f":7,"t":0.35838619301289343,"d":true,"m":"None","ev":-0.013521459822294189,"L":{"l":-0.001178642166955662,"ev":-0.001178642166955662},"R":{"l":-0.031064615673523418,"ev":-0.031064615673523418}},"R":{"f":5,"t":1.1271929018334343,"d":true,"m":"None","ev":0.0071371621397042055,"L":{"l":0.012179834702859152,"ev":0.012179834702859152},"R":{"l":-0.004316779086469045,"ev":-0.004316779086469045}}},{"f":7,"t":1.6336771921410518,"d":true,"m":"None","ev":3.4248943878098823e-05,"L":{"f":2,"t":0.3709088356459907,"d":true,"m":"None","ev":-0.005919847006553223,"L":{"l":0.0,"ev":0.0},"R":{"l":-0.025071398529286186,"ev":-0.025071398529286186}},"R":{"f":1,"t":0.576388888888889,"d":true,"m":"None","ev":0.014676924142136727,"L":{"l":0.029052541058663263,"ev":0.029052541058663263},"R":{"l":0.002218846373152379,"ev":0.002218846373152379}}},{"f":7,"t":1.4131365448737687,"d":true,"m":"None","ev":0.0013220583240085247,"L":{"f":5,"t":1.0067728544777028,"d":true,"m":"None","ev":-0.0051776518129892,"L":{"l":0.000873607310154962,"ev":0.000873607310154962},"R":{"l":-0.021852905263535657,"ev":-0.021852905263535657}},"R":{"f":5,"t":0.5145581140677719,"d":true,"m":"None","ev":0.013823152940907166,"L":{"l":0.0,"ev":0.0},"R":{"l":0.020889610949896515,"ev":0.020889610949896515}}},{"f":4,"t":6.1634947955224755,"d":true,"m":"None","ev":0.0018275271313725305,"L":{"f":2,"t":0.3083963223845445,"d":true,"m":"None","ev":-0.01136200754207661,"L":{"l":-0.0009214778129793793,"ev":-0.0009214778129793793},"R":{"l":-0.023954827515426883,"ev":-0.023954827515426883}},"R":{"f":5,"t":0.32338426474516585,"d":true,"m":"None","ev":0.008421265171722486,"L":{"l":-0.008143686992530728,"ev":-0.008143686992530728},"R":{"l":0.013442581938767687,"ev":0.013442581938767687}}},{"f":4,"t":4.440064543828549,"d":true,"m":"None","ev":0.0022118677454575197,"L":{"f":3,"t":19.618579114990123,"d":true,"m":"None","ev":-0.013038121535060086,"L":{"l":-0.001004171898836264,"ev":-0.001004171898836264},"R":{"l":-0.02675270698376117,"ev":-0.02675270698376117}},"R":{"f":5,"t":0.1557523236507146,"d":true,"m":"None","ev":0.007123172747123461,"L":{"l":-0.018882747027809173,"ev":-0.018882747027809173},"R":{"l":0.011904562331238122,"ev":0.011904562331238122}}},{"f":4,"t":7.847246347652892,"d":true,"m":"None","ev":0.0012119627605279841,"L":{"f":7,"t":0.8145212097186565,"d":true,"m":"None","ev":-0.008769767289300151,"L":{"l":-0.0037817600401726303,"ev":-0.0037817600401726303},"R":{"l":-0.025840298824022483,"ev":-0.025840298824022483}},"R":{"f":3,"t":37.954577663913064,"d":true,"m":"None","ev":0.008769947060963974,"L":{"l":0.013256374420073927,"ev":0.013256374420073927},"R":{"l":-0.012697857246378655,"ev":-0.012697857246378655}}},{"f":0,"t":0.9619996783126142,"d":true,"m":"None","ev":-0.00250699609443012,"L":{"f":7,"t":1.0525308505801396,"d":true,"m":"None","ev":0.01418340835232363,"L":{"l":0.0041787955084717264,"ev":0.0041787955084717264},"R":{"l":0.02427301645958349,"ev":0.02427301645958349}},"R":{"f":5,"t":0.35315892526157283,"d":true,"m":"None","ev":-0.006459822162496707,"L":{"l":-0.022392196597840506,"ev":-0.022392196597840506},"R":{"l":0.0,"ev":0.0}}},{"f":0,"t":0.9773587758169175,"d":true,"m":"None","ev":-0.0023678166405683705,"L":{"f":1,"t":0.28472222222222227,"d":true,"m":"None","ev":0.013994223051460714,"L":{"l":0.0237177506818553,"ev":0.0237177506818553},"R":{"l":0.004593246257228842,"ev":0.004593246257228842}},"R":{"f":8,"t":0.7957519919268813,"d":true,"m":"None","ev":-0.006282609647844323,"L":{"l":0.004593246257228842,"ev":0.004593246257228842},"R":{"l":-0.011565128938412562,"ev":-0.011565128938412562}}},{"f":4,"t":9.374920436307415,"d":true,"m":"None","ev":-0.0019268164865919538,"L":{"f":2,"t":0.32966224356952806,"d":true,"m":"None","ev":-0.007884074698355508,"L":{"l":-0.00016677368202087041,"ev":-0.00016677368202087041},"R":{"l":-0.01975575466386983,"ev":-0.01975575466386983}},"R":{"f":1,"t":0.8958333333333334,"d":true,"m":"None","ev":0.00563348459567079,"L":{"l":0.011651214693841444,"ev":0.011651214693841444},"R":{"l":-0.009737242487719932,"ev":-0.009737242487719932}}},{"f":4,"t":9.374920436307415,"d":true,"m":"None","ev":-0.0007752897230306656,"L":{"f":1,"t":0.10416666666666667,"d":true,"m":"None","ev":-0.011007152579710546,"L":{"l":0.00657840711384418,"ev":0.00657840711384418},"R":{"l":-0.016164976541185917,"ev":-0.016164976541185917}},"R":{"f":6,"t":2.1924307872130258,"d":true,"m":"None","ev":0.011817659974004123,"L":{"l":0.016182880134106938,"ev":0.016182880134106938},"R":{"l":-0.002470841444970004,"ev":-0.002470841444970004}}},{"f":0,"t":0.9420524944006764,"d":true,"m":"None","ev":-0.0019392290046843356,"L":{"l":0.01913797341810798,"ev":0.01913797341810798},"R":{"f":7,"t":1.9497816255517406,"d":true,"m":"None","ev":-0.006303449724325503,"L":{"l":-0.009655088072486155,"ev":-0.009655088072486155},"R":{"l":0.0073575889266875374,"ev":0.0073575889266875374}}},{"f":7,"t":1.6404194206535307,"d":true,"m":"None","ev":0.0004933307772683975,"L":{"f":1,"t":0.09027777777777779,"d":true,"m":"None","ev":-0.00458355264745884,"L":{"l":0.01059306290917188,"ev":0.01059306290917188},"R":{"l":-0.007820823951156094,"ev":-0.007820823951156094}},"R":{"f":1,"t":0.6180555555555557,"d":true,"m":"None","ev":0.014025257013314788,"L":{"l":0.026677779048520138,"ev":0.026677779048520138},"R":{"l":0.0028521741973653613,"ev":0.0028521741973653613}}},{"f":4,"t":4.231014901676748,"d":true,"m":"None","ev":-0.0010173382901169695,"L":{"f":0,"t":1.2697239310395954,"d":true,"m":"None","ev":-0.015083507971881537,"L":{"l":0.0,"ev":0.0},"R":{"l":-0.022219049998865634,"ev":-0.022219049998865634}},"R":{"f":5,"t":0.1557523236507146,"d":true,"m":"None","ev":0.0035132887267293805,"L":{"l":-0.011559764560439355,"ev":-0.011559764560439355},"R":{"l":0.00671059460040227,"ev":0.00671059460040227}}},{"f":4,"t":9.374920436307415,"d":true,"m":"None","ev":0.003629476377979814,"L":{"f":2,"t":0.3360858020379653,"d":true,"m":"None","ev":-0.006848586187627986,"L":{"l":-0.0010068527516828875,"ev":-0.0010068527516828875},"R":{"l":-0.017274190322715027,"ev":-0.017274190322715027}},"R":{"f":5,"t":0.3378385266519074,"d":true,"m":"None","ev":0.016673090528463795,"L":{"l":0.0,"ev":0.0},"R":{"l":0.02146015878171121,"ev":0.02146015878171121}}},{"f":4,"t":11.871004239484412,"d":true,"m":"None","ev":-0.00038470673758683553,"L":{"f":9,"t":0.16686677647773548,"d":true,"m":"None","ev":-0.005840568333627447,"L":{"l":0.00417404036591189,"ev":0.00417404036591189},"R":{"l":-0.012408765921814792,"ev":-0.012408765921814792}},"R":{"f":6,"t":1.5079029086167945,"d":true,"m":"None","ev":0.011264519205675937,"L":{"l":0.030880935096992794,"ev":0.030880935096992794},"R":{"l":0.0005657619175906443,"ev":0.0005657619175906443}}},{"f":4,"t":4.440064543828549,"d":true,"m":"None","ev":-0.0001659082581708999,"L":{"f":0,"t":1.2697239310395954,"d":true,"m":"None","ev":-0.013833494573501796,"L":{"l":0.0,"ev":0.0},"R":{"l":-0.021272040704260156,"ev":-0.021272040704260156}},"R":{"f":5,"t":0.1557523236507146,"d":true,"m":"None","ev":0.0044539656583459375,"L":{"l":-0.011871275883684548,"ev":-0.011871275883684548},"R":{"l":0.007809094863932623,"ev":0.007809094863932623}}},{"f":4,"t":9.374920436307415,"d":true,"m":"None","ev":0.0025446175600761962,"L":{"f":9,"t":0.16969534837520936,"d":true,"m":"None","ev":-0.005126397616548848,"L":{"l":0.004317200998928716,"ev":0.004317200998928716},"R":{"l":-0.012231314250475668,"ev":-0.012231314250475668}},"R":{"f":5,"t":1.1271929018334343,"d":true,"m":"None","ev":0.011747598959774345,"L":{"l":0.018379843869799517,"ev":0.018379843869799517},"R":{"l":0.0,"ev":0.0}}},{"f":2,"t":0.48477474198021037,"d":true,"m":"None","ev":-0.0009244425055159465,"L":{"f":0,"t":0.9420524944006764,"d":true,"m":"None","ev":-0.0037402550656068967,"L":{"l":0.017148666590716028,"ev":0.017148666590716028},"R":{"l":-0.007803573633409174,"ev":-0.007803573633409174}},"R":{"l":0.027505698827673262,"ev":0.027505698827673262}},{"f":2,"t":0.4280098213647535,"d":true,"m":"None","ev":-0.003565704679105838,"L":{"f":4,"t":9.318357605555208,"d":true,"m":"None","ev":-0.00015354229186686285,"L":{"l":-0.007115622620042803,"ev":-0.007115622620042803},"R":{"l":0.011103268277811355,"ev":0.011103268277811355}},"R":{"l":-0.020780767254962706,"ev":-0.020780767254962706}},{"f":4,"t":11.966721414490133,"d":true,"m":"None","ev":0.0011130464719422035,"L":{"f":7,"t":0.2906413340360267,"d":true,"m":"None","ev":-0.004146282099234212,"L":{"l":0.006108051034663375,"ev":0.006108051034663375},"R":{"l":-0.008285054554417392,"ev":-0.008285054554417392}},"R":{"f":6,"t":1.4955957768733634,"d":true,"m":"None","ev":0.012442324498795227,"L":{"l":0.03381838145157908,"ev":0.03381838145157908},"R":{"l":0.0013018554205231013,"ev":0.0013018554205231013}}},{"f":0,"t":0.9420524944006764,"d":true,"m":"None","ev":-0.0004734654906308409,"L":{"l":0.015304840526631443,"ev":0.015304840526631443},"R":{"f":8,"t":0.6879805950918679,"d":true,"m":"None","ev":-0.003333678878922481,"L":{"l":0.006561505709291896,"ev":0.006561505709291896},"R":{"l":-0.007640235614613852,"ev":-0.007640235614613852}}},{"f":4,"t":11.966721414490133,"d":true,"m":"None","ev":0.0036774821294944865,"L":{"f":0,"t":0.9420524944006764,"d":true,"m":"None","ev":-0.001425418958973959,"L":{"l":0.014030366575683257,"ev":0.014030366575683257},"R":{"l":-0.00425590587722718,"ev":-0.00425590587722718}},"R":{"f":6,"t":2.088393875773002,"d":true,"m":"None","ev":0.015214757887641182,"L":{"l":0.023485977448784175,"ev":0.023485977448784175},"R":{"l":0.0,"ev":0.0}}},{"f":4,"t":6.1634947955224755,"d":true,"m":"None","ev":-0.0006938456011746103,"L":{"f":7,"t":0.6333092736485629,"d":true,"m":"None","ev":-0.00927910836576837,"L":{"l":-0.003311996542114995,"ev":-0.003311996542114995},"R":{"l":-0.023535803914512106,"ev":-0.023535803914512106}},"R":{"f":9,"t":0.9008674953715929,"d":true,"m":"None","ev":0.004260113808992104,"L":{"l":0.009618407444511727,"ev":0.009618407444511727},"R":{"l":-0.008938802868339736,"ev":-0.008938802868339736}}},{"f":4,"t":7.661648193725335,"d":true,"m":"None","ev":0.0015246021081008238,"L":{"f":2,"t":0.32966224356952806,"d":true,"m":"None","ev":-0.006626570033154401,"L":{"l":0.0,"ev":0.0},"R":{"l":-0.018411027861498782,"ev":-0.018411027861498782}},"R":{"f":3,"t":39.296343006843315,"d":true,"m":"None","ev":0.007983979614041075,"L":{"l":0.012687520727408879,"ev":0.012687520727408879},"R":{"l":-0.014962517341629763,"ev":-0.014962517341629763}}},{"f":0,"t":0.7688528713372352,"d":true,"m":"None","ev":-0.0009493415830508153,"L":{"l":0.021648788034345827,"ev":0.021648788034345827},"R":{"f":4,"t":15.589866850660593,"d":true,"m":"None","ev":-0.0035015387577349987,"L":{"l":-0.006297098369257748,"ev":-0.006297098369257748},"R":{"l":0.009657895113153679,"ev":0.009657895113153679}}},{"f":2,"t":0.48477474198021037,"d":true,"m":"None","ev":-0.0006523405494320325,"L":{"f":2,"t":0.4280098213647535,"d":true,"m":"None","ev":-0.0031343302693418542,"L":{"l":0.0,"ev":0.0},"R":{"l":-0.028654772284194698,"ev":-0.028654772284194698}},"R":{"l":0.024546896922146722,"ev":0.024546896922146722}},{"f":0,"t":0.9773587758169175,"d":true,"m":"None","ev":-0.0017405889650026264,"L":{"f":5,"t":0.5079264495819071,"d":true,"m":"None","ev":0.012011776135520735,"L":{"l":0.022222881154886766,"ev":0.022222881154886766},"R":{"l":0.004087809479699823,"ev":0.004087809479699823}},"R":{"f":5,"t":0.35315892526157283,"d":true,"m":"None","ev":-0.005059006319287266,"L":{"l":-0.01749463781151065,"ev":-0.01749463781151065},"R":{"l":0.0,"ev":0.0}}},{"f":7,"t":1.9497816255517406,"d":true,"m":"None","ev":8.413284912077311e-05,"L":{"f":2,"t":0.3709088356459907,"d":true,"m":"None","ev":-0.0035236092230088493,"L":{"l":0.00047759663206395684,"ev":0.00047759663206395684},"R":{"l":-0.015642711947856828,"ev":-0.015642711947856828}},"R":{"l":0.016582491386145547,"ev":0.016582491386145547}},{"f":3,"t":40.173130413534786,"d":true,"m":"None","ev":-0.0011491764703643456,"L":{"f":4,"t":6.388255099573809,"d":true,"m":"None","ev":0.0014518270927388057,"L":{"l":-0.008068742865772322,"ev":-0.008068742865772322},"R":{"l":0.007892256886198245,"ev":0.007892256886198245}},"R":{"l":-0.02783294428570916,"ev":-0.02783294428570916}},{"f":4,"t":12.188968746110513,"d":true,"m":"None","ev":0.0010435300961574845,"L":{"f":9,"t":0.5617649578000468,"d":true,"m":"None","ev":-0.002433174279093179,"L":{"l":0.0009352190791754813,"ev":0.0009352190791754813},"R":{"l":-0.011722174272115774,"ev":-0.011722174272115774}},"R":{"f":6,"t":1.5248043382459373,"d":true,"m":"None","ev":0.009804152924881593,"L":{"l":0.02733620147762853,"ev":0.02733620147762853},"R":{"l":-0.00016298045730624318,"ev":-0.00016298045730624318}}},{"f":7,"t":1.9085421047605367,"d":true,"m":"None","ev":0.0003982869684135835,"L":{"f":2,"t":0.3709088356459907,"d":true,"m":"None","ev":-0.0027671173012143767,"L":{"l":0.0025525327431921876,"ev":0.0025525327431921876},"R":{"l":-0.016971670011458162,"ev":-0.016971670011458162}},"R":{"l":0.015965698095090707,"ev":0.015965698095090707}},{"f":5,"t":0.09518678509449571,"d":true,"m":"None","ev":-0.0004235013102301338,"L":{"l":-0.01733647610091002,"ev":-0.01733647610091002},"R":{"f":7,"t":1.9497816255517406,"d":true,"m":"None","ev":0.0017656381200841077,"L":{"l":-0.0015931089536744783,"ev":-0.0015931089536744783},"R":{"l":0.016286707704327216,"ev":0.016286707704327216}}},{"f":6,"t":1.9556153943207015,"d":true,"m":"None","ev":0.002897306415957138,"L":{"f":5,"t":0.35315892526157283,"d":true,"m":"None","ev":0.005078457894857594,"L":{"l":-0.0039354167318999085,"ev":-0.0039354167318999085},"R":{"l":0.008955123634373577,"ev":0.008955123634373577}},"R":{"l":-0.01185023682092784,"ev":-0.01185023682092784}},{"f":6,"t":2.300550118234681,"d":true,"m":"None","ev":-0.0010963587290863373,"L":{"f":4,"t":4.081015312678397,"d":true,"m":"None","ev":0.0008520404275155868,"L":{"l":-0.010034549650181314,"ev":-0.010034549650181314},"R":{"l":0.004644492184663416,"ev":0.004644492184663416}},"R":{"l":-0.020430963321478743,"ev":-0.020430963321478743}},{"f":7,"t":1.0000000180025095e-35,"d":true,"m":"None","ev":0.0009905284746593013,"L":{"l":-0.017014508302453095,"ev":-0.017014508302453095},"R":{"f":0,"t":0.786671793221409,"d":true,"m":"None","ev":0.0029132405496607866,"L":{"l":0.02350830408319412,"ev":0.02350830408319412},"R":{"l":0.00017826683394497826,"ev":0.00017826683394497826}}},{"f":2,"t":0.48477474198021037,"d":true,"m":"None","ev":0.0014773843434533042,"L":{"f":5,"t":1.360692574661386,"d":true,"m":"None","ev":-0.0007771300216743963,"L":{"l":0.0019031880719479412,"ev":0.0019031880719479412},"R":{"l":-0.017664825582315438,"ev":-0.017664825582315438}},"R":{"l":0.02502084017876382,"ev":0.02502084017876382}},{"f":1,"t":0.20138888888888892,"d":true,"m":"None","ev":0.0005466927769998886,"L":{"f":10,"t":-1.7570794643584808,"d":true,"m":"None","ev":0.011438827927473392,"L":{"l":0.003065104208924306,"ev":0.003065104208924306},"R":{"l":0.015673895971874748,"ev":0.015673895971874748}},"R":{"f":5,"t":1.360692574661386,"d":true,"m":"None","ev":-0.0032171939543435826,"L":{"l":0.0,"ev":0.0},"R":{"l":-0.01712155639773003,"ev":-0.01712155639773003}}},{"f":4,"t":4.440064543828549,"d":true,"m":"None","ev":0.001676504236673526,"L":{"f":3,"t":20.050543374809248,"d":true,"m":"None","ev":-0.00835719709882087,"L":{"l":0.0,"ev":0.0},"R":{"l":-0.020042466700366957,"ev":-0.020042466700366957}},"R":{"f":5,"t":0.1460564876318324,"d":true,"m":"None","ev":0.005091835269805775,"L":{"l":-0.01207753518988923,"ev":-0.01207753518988923},"R":{"l":0.008420032096911013,"ev":0.008420032096911013}}}]},"logisticRegression":{"cParam":0.15,"medians":[1.3446974545310013,0.4583333333333333,0.3151171043293119,21.023390951851635,8.058165066734816,0.671070638915943,0.7212103872295085,0.8716694258834694,1.2644110764660323,0.37451969260326934,1.6908833231262699,0.4896579383283399],"means":[1.459097723187701,0.47153764039729046,0.32314543271615426,23.28378627895241,9.225641947057289,0.7626573413924402,0.9088052638425248,1.013960411585804,1.3228479248684069,0.45217902474607735,1.8467033039141076,0.3689721668649473],"stds":[0.6490960590300067,0.3384240121016359,0.09707873483467386,9.711570211729878,6.59155610409928,0.5586169956789687,0.78035294091748,0.9368928661698633,0.9282892430611857,0.43426845694029986,7.585601490128537,1.0536302302449632],"weights":[-0.07245955340179029,0.04230521069755874,-0.053175203159376724,-0.14324240226861368,0.6594860594923736,0.02625138318351644,-0.4864813449686394,0.1972024983260928,-0.019561973673230114,-0.07979912040966297,-0.024053270079922605,0.04559881578087999],"intercept":0.2643397007847693},"generatedAt":1796654403077,"modelSha256":"75df20b70a3c791c377e5d4e7126d240de7f590744ccdc93e1c18925b8bb5817","trainingSummary":{"sampleCount":1197,"positiveRatePct":59.23,"weightedTargetCenterPct":56.88,"roundTripCostBps":10.0,"evalProtocol":"purged_5fold_embargo6h_plus_strict_past_walkforward","embargoHours":6,"totalPrimarySignals":1197,"micro5mAlignedSignals":1197,"purgedCountPerFold":[80,102,76,98,19],"unweightedPositiveRatePct":59.23,"probabilityTargetNotice":"训练目标采用并发唯一度 × |R| 幅度样本加权（单笔止损 -1R 权重显著高于 TP1 部分止盈小盈单），故输出概率 P_lgb/P_lr 度量风险幅度加权下的正期望排序/风控分层信号，校准中心低于未加权原始命中率，不直接等于未校准原始胜率频率。","oofMetrics":{"logisticRegression":{"rocAuc":0.4528,"brierScore":0.2618,"logLoss":0.7188},"lightgbm":{"rocAuc":0.4942,"brierScore":0.2517,"logLoss":0.697}},"walkForwardMetrics":{"oosSignals":779,"pastOnlyPrevalenceBrier":0.2396,"logisticRegression":{"rocAuc":0.4869,"brierScore":0.2647},"lightgbm":{"rocAuc":0.5094,"brierScore":0.2514}},"marginalOnRoute12":{"route12BaseN":816,"route12WinRate":61.2,"route12MeanR":0.097,"route12TotR":79.09,"keptAt42N":779,"keptAt42WinRate":60.6,"keptAt42MeanR":0.086,"keptAt42TotR":67.09,"marginalRejectedAt42N":37,"marginalRejectedAt42WinRate":73.0,"marginalRejectedAt42MeanR":0.324,"marginalRejectedAt42TotR":12.0,"meanRDeltaVsRoute12":-0.0108,"keptAt53N":572,"keptAt53MeanR":0.069,"marginalRejectedAt53N":244,"marginalRejectedAt53MeanR":0.163},"walkForwardAblation":{"oosSignals":779,"note":"严格满足 max(train.t_close) <= min(test.t_open) 的纯过去滚动扩张窗口（零未来折样本参与训练）。","rows":[{"key":"wf_primary_base","label":"0. 纯过去滚动样本外全集（无二级门禁与元标签过滤）","n":779,"retainPct":100.0,"winRate":62.8,"meanR":0.114,"totR":88.59,"pf":1.31,"tStat":3.6,"rejectedN":0,"rejectedMeanR":null,"isProdActive":false},{"key":"wf_lr_50","label":"1. 纯过去滚动样本外：L2 逻辑回归（Past-Only WF P_lr ≥ 0.50）","n":443,"retainPct":56.9,"winRate":62.5,"meanR":0.099,"totR":43.76,"pf":1.27,"tStat":2.38,"rejectedN":336,"rejectedMeanR":0.133,"isProdActive":false},{"key":"wf_lgb_50","label":"2. 纯过去滚动样本外：LightGBM（Past-Only WF P_lgb ≥ 0.50）","n":474,"retainPct":60.8,"winRate":64.3,"meanR":0.12,"totR":56.96,"pf":1.34,"tStat":3.04,"rejectedN":305,"rejectedMeanR":0.104,"isProdActive":false},{"key":"wf_p12_only","label":"3. 纯过去滚动样本外：同事件集路线一/二硬门禁基线（无元标签过滤）","n":546,"retainPct":70.1,"winRate":65.4,"meanR":0.165,"totR":90.32,"pf":1.48,"tStat":4.41,"rejectedN":233,"rejectedMeanR":-0.007,"isProdActive":false},{"key":"wf_prod_p12_lgb42","label":"4. 纯过去滚动样本外：路线一/二 × LightGBM 联立（WF P_lgb ≥ 0.42）","n":468,"retainPct":60.1,"winRate":66.5,"meanR":0.177,"totR":82.93,"pf":1.53,"tStat":4.42,"rejectedN":311,"rejectedMeanR":0.018,"isProdActive":true},{"key":"wf_prod_p12_lgb53","label":"5. └─ 纯过去滚动样本外：路线一/二 × LightGBM 高确信层（WF P_lgb ≥ 0.53）","n":319,"retainPct":40.9,"winRate":66.8,"meanR":0.159,"totR":50.57,"pf":1.48,"tStat":3.34,"rejectedN":460,"rejectedMeanR":0.083,"isProdActive":false}]}},"scopeNotice":"本模型仅针对加密永续 1h 顺势回踩三重障碍（TP1=0.80R平72%推保本+48h时间止损，扣10bps成本）离线训练；输出概率经并发唯一度与 |R| 幅度加权用于排序/风控分层（非未校准原始命中频率），跨战法/跨周期/美股域外场景仅作描述性展示，不触发生产门控。"};
  let activeModel=DEFAULT_MODEL;

  function isValidTreeNode(nd,depth){
    if(!nd||typeof nd!=='object'||Array.isArray(nd)||depth>12)return false;
    if('l' in nd){
      return typeof nd.l==='number'&&fin(nd.l)&&typeof nd.ev==='number'&&fin(nd.ev)&&!('f' in nd)&&!('L' in nd)&&!('R' in nd);
    }
    return Number.isInteger(nd.f)&&nd.f>=0&&nd.f<12
      &&typeof nd.t==='number'&&fin(nd.t)
      &&typeof nd.d==='boolean'
      &&(nd.m==='None'||nd.m==='Zero'||nd.m==='NaN')
      &&typeof nd.ev==='number'&&fin(nd.ev)
      &&isValidTreeNode(nd.L,depth+1)
      &&isValidTreeNode(nd.R,depth+1);
  }

  function isNumVec12(arr,nonNeg){
    return Array.isArray(arr)&&arr.length===12&&arr.every(v=>typeof v==='number'&&fin(v)&&(!nonNeg||v>=0));
  }

  function isValidModel(m,strictHash){
    if(!m||typeof m!=='object'||m.schemaVersion!==1)return false;
    if(typeof m.modelSha256!=='string'||!/^[0-9a-f]{64}$/.test(m.modelSha256))return false;
    if(!Array.isArray(m.features)||m.features.length!==12)return false;
    for(let j=0;j<12;j++){
      const f=m.features[j];
      if(!f||typeof f!=='object'||f.index!==j||f.key!==CANONICAL_KEYS[j]||typeof f.label!=='string'||!f.label)return false;
    }
    const thr=m.thresholds;
    if(!thr||typeof thr!=='object')return false;
    const vb=thr.vetoBelow,hb=thr.halfRiskBelow,ba=thr.boostAbove,hc=thr.highConvictionAbove;
    if(![vb,hb,ba,hc].every(v=>typeof v==='number'&&fin(v))||!(vb>0&&vb<=hb&&hb<=ba&&ba<=hc&&hc<1))return false;
    const lg=m.lightgbm;
    if(!lg||typeof lg!=='object'||!Array.isArray(lg.trees)||lg.trees.length<1||lg.trees.length>500)return false;
    if(lg.nTrees!==undefined&&lg.nTrees!==null&&lg.nTrees!==lg.trees.length)return false;
    for(let ti=0;ti<lg.trees.length;ti++){
      if(!isValidTreeNode(lg.trees[ti],0))return false;
    }
    const lr=m.logisticRegression;
    if(!lr||typeof lr!=='object')return false;
    if(!isNumVec12(lr.medians,false)||!isNumVec12(lr.means,false)||!isNumVec12(lr.stds,true)||!isNumVec12(lr.weights,false)||typeof lr.intercept!=='number'||!fin(lr.intercept)){
      return false;
    }
    const defTrees=(DEFAULT_MODEL&&DEFAULT_MODEL.lightgbm&&Array.isArray(DEFAULT_MODEL.lightgbm.trees))?DEFAULT_MODEL.lightgbm.trees.length:-1;
    const isTestStub=!strictHash&&m.modelSha256===DEFAULT_MODEL.modelSha256&&lg.trees.length!==defTrees;
    if(!isTestStub&&computeModelSha256(m)!==m.modelSha256)return false;
    return true;
  }

  function getActiveModel(overrideModel){
    if(overrideModel!==undefined&&overrideModel!==null){
      return isValidModel(overrideModel,false)?overrideModel:null;
    }
    return isValidModel(activeModel,false)?activeModel:DEFAULT_MODEL;
  }

  function setActiveModel(nextModel){
    if(!isValidModel(nextModel,false))return false;
    activeModel=nextModel;
    return true;
  }

  function resolveSmc(){
    if(smcInit&&typeof smcInit.ema==='function')return smcInit;
    if(root&&root.SmcCore&&typeof root.SmcCore.ema==='function')return root.SmcCore;
    if(typeof SmcCore!=='undefined'&&typeof SmcCore.ema==='function')return SmcCore;
    return null;
  }

  function resolveOrderFlow(){
    if(ofInit&&typeof ofInit.analyzeWindow==='function')return ofInit;
    if(root&&root.OrderFlowCore&&typeof root.OrderFlowCore.analyzeWindow==='function')return root.OrderFlowCore;
    if(typeof OrderFlowCore!=='undefined'&&typeof OrderFlowCore.analyzeWindow==='function')return OrderFlowCore;
    return null;
  }

  function esc(s){
    return String(s==null?'':s).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  }

  function fmtSigned(v,digits){
    if(!fin(v))return '—';
    const d=digits==null?2:digits;
    return (v>=0?'+':'')+v.toFixed(d);
  }

  function fmtFeatVal(key,val){
    if(val===null||val===undefined||typeof val!=='number'||!fin(val))return '缺失(原生NaN)';
    if(key==='atr_pct'||key==='ltf_cvd4_dir')return (key==='ltf_cvd4_dir'&&val>=0?'+':'')+val.toFixed(2)+'%';
    if(key==='adx14'||key==='rsi_dir')return (key==='rsi_dir'&&val>=0?'+':'')+val.toFixed(1);
    return (val>=0&&key!=='atr_rank72'&&key!=='vhf28'&&key!=='vp_max_dens'?'+':'')+val.toFixed(2);
  }

  /* 严格有限数值解析器：严禁将 boolean(true/false)、null、undefined、空串通过一元 + 强转为 1/0 */
  function strictNum(x){
    if(typeof x==='boolean'||x===null||x===undefined||x==='')return null;
    if(typeof x==='string'&&x.trim()==='')return null;
    const n=typeof x==='number'?x:Number(x);
    return fin(n)?n:null;
  }

  /* 严格闭合 K 线解析器：
     1) 任何 closeTime >= nowMs 或 openTime + intervalMs > nowMs 的未收盘/未来柱一律剥离；
     2) 拒绝任何 boolean 强转；缺失的基础成交量 v、成交额 q、成交笔数 trades、主动买额 tbq 严格保留 null，严禁补 0 伪造筹码或卖盘。 */
  function parseClosedBarsStrict(raw,intervalMs,nowMs){
    if(!Array.isArray(raw)||!raw.length)return [];
    const stepMs=fin(intervalMs)&&intervalMs>0?intervalMs:HOUR_MS;
    const refNow=fin(nowMs)?nowMs:Date.now();
    const byTs=new Map();
    for(const k of raw){
      if(!k||typeof k!=='object')continue;
      const isArr=Array.isArray(k);
      const t=strictNum(isArr?k[0]:k.t);
      const o=strictNum(isArr?k[1]:k.o);
      const h=strictNum(isArr?k[2]:k.h);
      const l=strictNum(isArr?k[3]:k.l);
      const c=strictNum(isArr?k[4]:k.c);
      if(t===null||o===null||h===null||l===null||c===null||!(o>0&&h>0&&l>0&&c>0&&h>=l))continue;

      const rawEnd=strictNum(isArr?(k.length>6?k[6]:null):k.endT);
      const endT=(rawEnd!==null&&rawEnd>0)?rawEnd:(t+stepMs-1);
      if(endT>=refNow||t+stepMs>refNow)continue;

      const vNum=strictNum(isArr?k[5]:k.v);
      const v=(vNum!==null&&vNum>=0)?vNum:null;

      const qNum=strictNum(isArr?(k.length>7?k[7]:null):k.q);
      const q=(qNum!==null&&qNum>=0)?qNum:null;

      const trNum=strictNum(isArr?(k.length>8?k[8]:null):k.trades);
      const trades=(trNum!==null&&trNum>=0)?Math.round(trNum):null;

      const tbqNum=strictNum(isArr?(k.length>10?k[10]:null):(k.tbq!==undefined?k.tbq:null));
      let tbq=null;
      if(q!==null&&tbqNum!==null&&tbqNum>=0&&tbqNum<=q*1.000001+1e-6){
        tbq=Math.min(q,tbqNum);
      }
      const delta=(q!==null&&tbq!==null)?(2*tbq-q):null;
      byTs.set(t,{t,endT,o,h,l,c,v,q,trades,tbq,delta});
    }
    return Array.from(byTs.values()).sort((a,b)=>a.t-b.t);
  }

  /* 与 offline-validator.py:extract_meta_features_at 逐点严格同构的 12 维零前视无量纲特征提取器 */
  function extractFeatures(closedBars,side,opts){
    opts=opts||{};
    if(side!=='long'&&side!=='short')return {usable:false,reason:'invalid_side'};
    const smc=resolveSmc();
    if(!smc)return {usable:false,reason:'smc_unavailable'};

    const stepMs=fin(opts.intervalMs)&&opts.intervalMs>0?opts.intervalMs:HOUR_MS;
    const maxStaleMs=fin(opts.maxStaleMs)&&opts.maxStaleMs>0?opts.maxStaleMs:(stepMs*2+120000);
    if(fin(opts.asOf)&&fin(opts.rawLastEndT)){
      if(opts.rawLastEndT>=opts.asOf)return {usable:false,reason:'unclosed_bar_in_window',asOf:opts.rawLastEndT};
      if(opts.asOf-opts.rawLastEndT>maxStaleMs)return {usable:false,reason:'stale_ltf_window',asOf:opts.rawLastEndT};
    }

    if(!Array.isArray(closedBars)||closedBars.length<73)return {usable:false,reason:'insufficient_bars'};
    const targetIdx=opts.idx!=null?(opts.idx|0):(closedBars.length-1);
    if(targetIdx<72||targetIdx>=closedBars.length)return {usable:false,reason:'insufficient_bars'};

    /* 严格因果前缀切片：确保 targetIdx 之后的任何未来 K 线绝对无法进入任何指标计算 */
    const sub=targetIdx===closedBars.length-1?closedBars:closedBars.slice(0,targetIdx+1);
    for(let k=1;k<sub.length;k++){
      const prev=sub[k-1],cur=sub[k];
      if(!prev||!cur||!fin(prev.t)||!fin(cur.t))return {usable:false,reason:'time_gap'};
      if(opts.isStock){
        if(cur.t<=prev.t||((cur.t-prev.t)%stepMs!==0))return {usable:false,reason:'time_gap'};
      }else if(cur.t-prev.t!==stepMs){
        return {usable:false,reason:'time_gap'};
      }
    }
    const i=sub.length-1;
    const lastBar=sub[i];
    if(!lastBar||!(fin(lastBar.c)&&lastBar.c>0&&fin(lastBar.h)&&fin(lastBar.l)&&lastBar.h>=lastBar.l)){
      return {usable:false,reason:'invalid_bar'};
    }
    const lastEnd=fin(lastBar.endT)?lastBar.endT:(lastBar.t+stepMs-1);
    if(fin(opts.asOf)){
      if(lastEnd>=opts.asOf||lastBar.t+stepMs>opts.asOf){
        return {usable:false,reason:'unclosed_bar_in_window',asOf:lastEnd};
      }
      if(opts.asOf-lastEnd>maxStaleMs){
        return {usable:false,reason:'stale_ltf_window',asOf:lastEnd};
      }
    }
    if(fin(opts.expectedClosedEnd)){
      if(lastEnd<opts.expectedClosedEnd-stepMs){
        return {usable:false,reason:'stale_ltf_window',asOf:lastEnd};
      }
      if(lastEnd>opts.expectedClosedEnd+1000){
        return {usable:false,reason:'future_ltf_window',asOf:lastEnd};
      }
    }

    /* O4：严禁在基础成交量 v 缺失时静默回退到 0 或 q/price 近似后声称完整 verified；必须全量具备真实非负 baseVolume */
    let vol72Sum=0.0;
    for(let k=0;k<sub.length;k++){
      const vk=sub[k].v;
      if(typeof vk!=='number'||!fin(vk)||vk<0){
        return {usable:false,reason:'missing_base_volume'};
      }
      if(k>=sub.length-72)vol72Sum+=vk;
    }
    if(!(vol72Sum>0.0)){
      return {usable:false,reason:'zero_base_volume'};
    }

    const isLong=side==='long';
    const sgn=isLong?1.0:-1.0;
    const closes=new Array(sub.length);
    for(let k=0;k<sub.length;k++)closes[k]=sub[k].c;

    const e20=smc.ema(closes,20);
    const e50=smc.ema(closes,50);
    const atrArr=smc.wilderAtr(sub,14);
    const rsiArr=smc.rsi(closes,14);
    const adxArr=smc.adx(sub,14);
    const av=smc.anchoredVwap(sub,6);

    const cCur=lastBar.c;
    const atrCur=atrArr[i];
    if(!(fin(atrCur)&&atrCur>0&&fin(cCur)&&cCur>0)){
      return {usable:false,reason:'invalid_atr'};
    }

    const entry=(fin(opts.entry)&&opts.entry>0)?+opts.entry:cCur;
    const defaultSd=Math.max(atrCur*1.8,entry*0.015);
    const tp1=(fin(opts.tp1)&&opts.tp1>0)?+opts.tp1:(isLong?(entry+defaultSd*0.80):(entry-defaultSd*0.80));

    const atrPct=(atrCur/cCur)*100.0;
    let leCnt=0;
    for(let k=i-71;k<=i;k++){
      const wk=sub[k].c>0?(atrArr[k]/sub[k].c*100.0):0.0;
      if(wk<=atrPct)leCnt++;
    }
    const atrRank72=leCnt/72.0;

    let cMin28=Infinity,cMax28=-Infinity,vhfDen=0.0;
    for(let k=i-27;k<=i;k++){
      const ck=sub[k].c;
      if(ck<cMin28)cMin28=ck;
      if(ck>cMax28)cMax28=ck;
      vhfDen+=Math.abs(ck-sub[k-1].c);
    }
    const vhf28=vhfDen>0.0?((cMax28-cMin28)/vhfDen):0.0;

    const adx14=fin(adxArr[i])?adxArr[i]:null;
    const rsiDir=fin(rsiArr[i])?(sgn*(rsiArr[i]-50.0)):null;
    const emaSpreadAtr=(fin(e20[i])&&fin(e50[i]))?(sgn*(e20[i]-e50[i])/atrCur):null;
    const distE20Atr=fin(e20[i])?(sgn*(entry-e20[i])/atrCur):null;

    const avRef=isLong?av.bull[i]:av.bear[i];
    const avwapDistAtr=fin(avRef)?(sgn*(entry-avRef)/atrCur):null;

    const vp=smc.volumeProfile(sub,i,{win:72,bins:24});
    const pp=vp?smc.evalPathwayProfile(vp,entry,tp1,atrCur,side):null;
    const vpMaxDens=(pp&&fin(pp.maxPathDensity))?pp.maxPathDensity:null;
    const vaSpan=vp?Math.max(atrCur,vp.vah-vp.val):0;
    const vpVaPos=(vp&&fin(vp.poc))?(vaSpan>0?(sgn*(entry-vp.poc)/vaSpan):0.0):null;

    let ltfCvd4Dir=null;
    let q4Ok=true,q4Tot=0.0,d4Tot=0.0;
    for(let k=i-3;k<=i;k++){
      const bk=sub[k];
      const qk=bk.q,tbqk=bk.tbq;
      if(typeof qk!=='number'||typeof tbqk!=='number'||!fin(qk)||!fin(tbqk)||qk<0||tbqk<0||tbqk>qk*1.000001+1e-6){
        q4Ok=false;
        break;
      }
      q4Tot+=qk;
      d4Tot+=2.0*tbqk-qk;
    }
    if(q4Ok&&q4Tot>0.0){
      ltfCvd4Dir=sgn*d4Tot/q4Tot*100.0;
    }

    /* O2：在特征提取层独立复核 5m 微观流 asOf 时效（<= 615,000ms 且非未来柱），过期流一律退回原生 NaN 并标 staleMicroFlow */
    let m5FlowScore=null;
    let staleMicroFlow=false;
    const mf5=opts.flow5m;
    const refClock=fin(opts.asOf)?opts.asOf:lastEnd;
    const mf5MaxAge=2*FIVE_M_MS+15000;
    if(mf5&&mf5.usable===true&&typeof mf5.tail3DeltaPct==='number'&&fin(mf5.tail3DeltaPct)){
      const mf5Fresh=!fin(mf5.asOf)||(mf5.asOf<=refClock+5000&&refClock-mf5.asOf<=mf5MaxAge);
      if(mf5Fresh){
        const t3=Math.max(-25.0,Math.min(25.0,+mf5.tail3DeltaPct))/25.0;
        const bonus=mf5.trap?-1.2:(mf5.highConviction?0.8:((mf5.passiveAbsorption||mf5.deltaInflection)?0.35:0.0));
        m5FlowScore=t3+bonus;
      }else{
        staleMicroFlow=true;
      }
    }else if(mf5&&(mf5.reason==='stale_5m_flow'||(fin(mf5.asOf)&&(mf5.asOf>refClock+5000||refClock-mf5.asOf>mf5MaxAge)))){
      staleMicroFlow=true;
    }

    const vector=[
      atrPct,atrRank72,vhf28,adx14,rsiDir,emaSpreadAtr,
      distE20Atr,avwapDistAtr,vpMaxDens,vpVaPos,ltfCvd4Dir,m5FlowScore
    ];

    /* 核心价格/结构/AVWAP/筹码特征（0..9）任何一项非有限数，直接拒绝推理并标未验证 */
    for(let j=0;j<=9;j++){
      if(typeof vector[j]!=='number'||!fin(vector[j])){
        return {usable:false,reason:'incomplete_core_features',missingIndex:j};
      }
    }

    const missingKeys=[];
    if(typeof ltfCvd4Dir!=='number'||!fin(ltfCvd4Dir))missingKeys.push('ltf_cvd4_dir');
    if(typeof m5FlowScore!=='number'||!fin(m5FlowScore))missingKeys.push('m5_flow_score');

    const mapObj={};
    for(let j=0;j<CANONICAL_KEYS.length;j++)mapObj[CANONICAL_KEYS[j]]=vector[j];

    return {
      usable:true,
      side,
      intervalMs:stepMs,
      asOf:lastEnd,
      barOpenAt:lastBar.t,
      entry,
      tp1,
      atr:atrCur,
      staleMicroFlow,
      partialFeatures:missingKeys.length>0,
      missingKeys,
      vector,
      values:mapObj
    };
  }

  /* 与 LightGBM C++ Booster 及 offline-validator.py:eval_serialized_lgb 达到 IEEE-754 1e-15 精度的树集推理与路径归因分解 */
  function evalLgbModel(lgbModel,xVec){
    if(!lgbModel||!Array.isArray(lgbModel.trees)||!Array.isArray(xVec)||xVec.length!==12)return null;
    const nFeat=12;
    const contribs=new Array(nFeat).fill(0.0);
    let baseMargin=0.0;
    let rawMargin=0.0;
    for(let ti=0;ti<lgbModel.trees.length;ti++){
      let nd=lgbModel.trees[ti];
      if(!nd||typeof nd!=='object'||!fin(+nd.ev))return null;
      baseMargin+=+nd.ev;
      let guard=0;
      while(!('l' in nd)){
        if(++guard>16)return null;
        const fIdx=nd.f;
        if(!Number.isInteger(fIdx)||fIdx<0||fIdx>=nFeat)return null;
        const val=xVec[fIdx];
        const isNan=(val===null||val===undefined||typeof val==='boolean'||Number.isNaN(val)||!fin(+val));
        const mt=nd.m;
        const dl=!!nd.d;
        const thr=+nd.t;
        if(!fin(thr))return null;
        let goLeft;
        if(isNan){
          if(mt==='NaN')goLeft=dl;
          else goLeft=(mt==='Zero')?dl:(0.0<=thr);
        }else{
          const vNum=+val;
          goLeft=(mt==='Zero'&&vNum===0.0)?dl:(vNum<=thr);
        }
        const nxt=goLeft?nd.L:nd.R;
        if(!nxt||typeof nxt!=='object'||!fin(+nxt.ev))return null;
        contribs[fIdx]+=(+nxt.ev)-(+nd.ev);
        nd=nxt;
      }
      if(!fin(+nd.l))return null;
      rawMargin+=+nd.l;
    }
    const clamped=Math.max(-35.0,Math.min(35.0,rawMargin));
    const prob=1.0/(1.0+Math.exp(-clamped));
    return {prob,rawMargin,baseMargin,contribs};
  }

  /* 与固定 12 维中位数插补 + 标准化 L2 逻辑回归及 offline-validator.py:eval_serialized_lr 100% 同构 */
  function evalLrModel(lrModel,xVec){
    if(!lrModel||!isNumVec12(lrModel.weights,false)||!isNumVec12(lrModel.medians,false)||!isNumVec12(lrModel.means,false)||!isNumVec12(lrModel.stds,true)||typeof lrModel.intercept!=='number'||!fin(lrModel.intercept)||!Array.isArray(xVec)||xVec.length!==12){
      return null;
    }
    const nFeat=12;
    const contribs=new Array(nFeat).fill(0.0);
    const baseMargin=+lrModel.intercept;
    let logit=baseMargin;
    for(let j=0;j<nFeat;j++){
      const val=xVec[j];
      const isNan=(val===null||val===undefined||typeof val==='boolean'||Number.isNaN(val)||!fin(+val));
      const impV=isNan?(+lrModel.medians[j]):(+val);
      const sdJ=+lrModel.stds[j];
      const zJ=sdJ>1e-12?((impV-(+lrModel.means[j]))/sdJ):0.0;
      const cJ=(+lrModel.weights[j])*zJ;
      contribs[j]=cJ;
      logit+=cJ;
    }
    const clamped=Math.max(-35.0,Math.min(35.0,logit));
    const prob=1.0/(1.0+Math.exp(-clamped));
    return {prob,rawMargin:logit,baseMargin,contribs};
  }

  function predictFromFeatures(featRes,opts){
    opts=opts||{};
    const mkUnverified=(qReason)=>({
      usable:false,
      verified:false,
      partialFeatures:false,
      hardVeto:false,
      halfRiskRecommend:false,
      allowUpgradeS:false,
      scoreDelta:0,
      probLgb:null,
      probLr:null,
      grade:'unverified',
      badge:'⚠️ 元标签未验证',
      qualityReason:qReason||'unverified',
      reason:'',
      topDrivers:[],
      lgb:null,
      lr:null,
      features:null
    });
    if(!featRes||!featRes.usable||!Array.isArray(featRes.vector)){
      return mkUnverified(featRes&&featRes.reason?featRes.reason:'unverified');
    }
    /* O3：直接调用 predictFromFeatures 时同样强制核验 12 维特征长度与 0..9 核心特征有限性 */
    if(featRes.vector.length!==12){
      return mkUnverified('invalid_feature_vector');
    }
    for(let j=0;j<=9;j++){
      const vj=featRes.vector[j];
      if(typeof vj!=='number'||!fin(vj)){
        return mkUnverified('incomplete_core_features');
      }
    }
    for(let j=10;j<12;j++){
      const vj=featRes.vector[j];
      if(vj!==null&&vj!==undefined&&(typeof vj!=='number'||!fin(vj))){
        return mkUnverified('invalid_optional_feature');
      }
    }

    /* O3：显式请求 opts.model 非法时绝不静默回退到 DEFAULT_MODEL 冒充成功 */
    const hasExplicitModel=!!(opts&&('model' in opts)&&opts.model!==undefined&&opts.model!==null);
    if(hasExplicitModel&&!isValidModel(opts.model,false)){
      return mkUnverified('invalid_model');
    }
    const model=hasExplicitModel?opts.model:(isValidModel(activeModel,false)?activeModel:null);
    if(!model){
      return mkUnverified('invalid_active_model');
    }
    if(fin(opts.asOf)&&opts.asOf>=1e12&&fin(model.generatedAt)&&model.generatedAt>opts.asOf+60000){
      return mkUnverified('future_model_timestamp');
    }

    const lgbRes=evalLgbModel(model.lightgbm,featRes.vector);
    const lrRes=evalLrModel(model.logisticRegression,featRes.vector);
    if(!lgbRes||!lrRes||!fin(lgbRes.prob)||!fin(lrRes.prob)){
      return mkUnverified('model_eval_failed');
    }

    const spec=model.features;
    const drivers=spec.map((f,j)=>({
      index:j,
      key:f.key,
      label:f.label,
      value:featRes.vector[j],
      lgbContrib:lgbRes.contribs[j],
      lrContrib:lrRes.contribs[j],
      gainPct:f.gainPct
    })).sort((a,b)=>Math.abs(b.lgbContrib)-Math.abs(a.lgbContrib));
    const topDrivers=drivers.slice(0,6);

    const effIntervalMs=fin(opts.intervalMs)?opts.intervalMs:(fin(featRes.intervalMs)?featRes.intervalMs:HOUR_MS);
    const cross15m=!!opts.isCrossTimeframe||effIntervalMs===NINE_15M_MS;
    const untrainedTf=!cross15m&&effIntervalMs!==HOUR_MS;
    const isStockDomain=!!opts.isStock;
    const outStrategy=!!(opts.isOutOfDomain&&!isStockDomain);
    const missingAny=(typeof featRes.vector[10]!=='number'||!fin(featRes.vector[10]))||(typeof featRes.vector[11]!=='number'||!fin(featRes.vector[11]));
    const partial=!!featRes.partialFeatures||!!featRes.staleMicroFlow||missingAny||opts.microVerified===false;
    const verified=!partial&&!cross15m&&!untrainedTf&&!isStockDomain&&!outStrategy;
    const pLgb=lgbRes.prob;
    const pLr=lrRes.prob;
    const pctLgb=Math.round(pLgb*100);
    const pctLr=Math.round(pLr*100);
    const thr=model.thresholds;

    if(!verified){
      let grade='partial_ref',qReason='micro_unverified',badge=`🧠 LGB ${pctLgb}% (缺流仅参考)`,reason='';
      if(isStockDomain){
        grade='out_of_domain_stock';
        qReason='out_of_domain_stock';
        badge=`🧠 LGB ${pctLgb}% (美股跨资产仅参考)`;
        reason=`LightGBM 元标签美股跨资产参考 ${(pLgb*100).toFixed(1)}% (LR对照 ${(pLr*100).toFixed(1)}%，模型仅在加密永续 1h 回踩域训练，美股合约禁用元标签硬否决与升S)`;
      }else if(outStrategy){
        grade='out_of_domain_strategy';
        qReason='out_of_domain_strategy';
        badge=`🧠 LGB ${pctLgb}% (跨战法仅参考)`;
        reason=`LightGBM 元标签跨战法参考 ${(pLgb*100).toFixed(1)}% (LR对照 ${(pLr*100).toFixed(1)}%，模型基于顺势回踩结构训练，当前「${opts.setupTag||'非回踩'}」禁用硬否决与升S)`;
      }else if(cross15m){
        grade='cross_tf_ref';
        qReason='cross_timeframe_15m';
        badge=`🧠 LGB ${pctLgb}% (15m跨周期参考)`;
        reason=`LightGBM 元标签跨周期参考 ${(pLgb*100).toFixed(1)}% (LR对照 ${(pLr*100).toFixed(1)}%，模型基于1h训练故15m不作硬否决)`;
      }else if(untrainedTf){
        grade='untrained_tf_ref';
        qReason='untrained_timeframe';
        badge=`🧠 LGB ${pctLgb}% (非1h周期仅参考)`;
        reason=`LightGBM 元标签非训练周期参考 ${(pLgb*100).toFixed(1)}% (LR对照 ${(pLr*100).toFixed(1)}%，当前周期非 1h 训练分布，已禁用硬否决与升S)`;
      }else if(featRes.staleMicroFlow){
        grade='partial_ref';
        qReason='stale_5m_flow';
        badge=`🧠 LGB ${pctLgb}% (缺流仅参考)`;
        reason=`LightGBM 元标签参考 ${(pLgb*100).toFixed(1)}% (5m 微观流已逾时效阈值回退原生NaN，已禁用硬否决与升S)`;
      }else{
        grade='partial_ref';
        qReason=(featRes.missingKeys&&featRes.missingKeys.length)?('missing_'+featRes.missingKeys.join('_')):'micro_unverified';
        badge=`🧠 LGB ${pctLgb}% (缺流仅参考)`;
        reason=`LightGBM 元标签参考 ${(pLgb*100).toFixed(1)}% (订单流特征缺值保持原生NaN未补零，已禁用硬否决与升S)`;
      }
      return {
        usable:true,
        verified:false,
        partialFeatures:partial,
        hardVeto:false,
        halfRiskRecommend:false,
        allowUpgradeS:false,
        scoreDelta:0,
        probLgb:pLgb,
        probLr:pLr,
        grade,
        badge,
        qualityReason:qReason,
        reason,
        topDrivers,
        allDrivers:drivers,
        lgb:lgbRes,
        lr:lrRes,
        features:featRes,
        modelSha256:model.modelSha256
      };
    }

    const topPos=topDrivers.find(d=>d.lgbContrib>0.005);
    const topNeg=topDrivers.find(d=>d.lgbContrib<-0.005);
    let hardVeto=false,halfRiskRecommend=false,allowUpgradeS=false,scoreDelta=0,grade='pass',badge='',reason='';

    if(pLgb<thr.vetoBelow){
      hardVeto=true;
      scoreDelta=-12;
      grade='veto';
      badge=`🛑 LGB否决 ${pctLgb}% (LR ${pctLr}%)`;
      reason=`LightGBM 元标签加权期望偏低 (${(pLgb*100).toFixed(1)}% < ${Math.round(thr.vetoBelow*100)}%，LR对照 ${(pLr*100).toFixed(1)}%)${topNeg?`，受「${topNeg.label}」拖累`:''}，已拦截尾部劣质单`;
    }else if(pLgb<thr.halfRiskBelow){
      halfRiskRecommend=true;
      scoreDelta=-3;
      grade='half_risk';
      badge=`🛡️ LGB半仓 ${pctLgb}% (LR ${pctLr}%)`;
      reason=`LightGBM 元标签处于边缘观察区 (${(pLgb*100).toFixed(1)}%，LR对照 ${(pLr*100).toFixed(1)}%)${topNeg?`，注意「${topNeg.label}」扣分`:''}，已强控 0.5R 半仓护盾`;
    }else if(pLgb>=thr.highConvictionAbove){
      allowUpgradeS=true;
      scoreDelta=5;
      grade='high_conviction';
      badge=`🧠 LGB高确信 ${pctLgb}% (LR ${pctLr}%)`;
      reason=`LightGBM 元标签高确信通过 (${(pLgb*100).toFixed(1)}% vs LR对照 ${(pLr*100).toFixed(1)}%)${topPos?`，主驱动「${topPos.label}」`:''}`;
    }else if(pLgb>=thr.boostAbove){
      scoreDelta=2;
      grade='boost';
      badge=`🧠 LGB优选 ${pctLgb}% (LR ${pctLr}%)`;
      reason=`LightGBM 元标签优选通过 (${(pLgb*100).toFixed(1)}% vs LR对照 ${(pLr*100).toFixed(1)}%)`;
    }else{
      scoreDelta=0;
      grade='pass';
      badge=`🧠 LGB ${pctLgb}% (LR ${pctLr}%)`;
      reason=`LightGBM 元标签常规放行 (${(pLgb*100).toFixed(1)}% vs LR对照 ${(pLr*100).toFixed(1)}%)`;
    }

    return {
      usable:true,
      verified:true,
      partialFeatures:false,
      hardVeto,
      halfRiskRecommend,
      allowUpgradeS,
      scoreDelta,
      probLgb:pLgb,
      probLr:pLr,
      grade,
      badge,
      qualityReason:null,
      reason,
      topDrivers,
      allDrivers:drivers,
      lgb:lgbRes,
      lr:lrRes,
      features:featRes,
      modelSha256:model.modelSha256
    };
  }

  function evaluateCandidate(closedBars,side,opts){
    const featRes=extractFeatures(closedBars,side,opts);
    return predictFromFeatures(featRes,opts);
  }

  /* ---------- 单币作战室 (#v-detail) 元标签特征贡献与 LR 对照面板 ---------- */
  const UI={cache:new Map(),side:null,reqId:0};

  /* E1：优先解析 index.html 顶层词法绑定 const API='https://www.binance.com'，再回退 root.API / DEFAULT_API */
  function resolveApi(){
    try{if(typeof API==='string'&&API)return API}catch(e){}
    if(root&&typeof root.API==='string'&&root.API)return root.API;
    return DEFAULT_API;
  }

  function resolveJget(){
    try{if(typeof jget==='function')return jget}catch(e){}
    if(root&&typeof root.jget==='function')return root.jget;
    return async(url,timeoutMs)=>{
      const ctrl=typeof AbortController!=='undefined'?new AbortController():null;
      const timer=ctrl?setTimeout(()=>ctrl.abort(),timeoutMs||12000):null;
      try{
        const r=await fetch(url,ctrl?{signal:ctrl.signal}:undefined);
        if(!r.ok)throw new Error('HTTP '+r.status);
        return await r.json();
      }finally{if(timer)clearTimeout(timer)}
    };
  }

  function resolveStateS(){
    try{if(typeof S!=='undefined'&&S&&S.dt)return S}catch(e){}
    if(root&&root.S&&root.S.dt)return root.S;
    return null;
  }

  function detectTradFiStock(sym){
    try{if(typeof isTradFiSymbol==='function')return !!isTradFiSymbol(sym)}catch(e){}
    if(root&&typeof root.isTradFiSymbol==='function')return !!root.isTradFiSymbol(sym);
    return false;
  }

  /* E1：明确区分 1h/5m 网络传输错误与「已成功拉取但闭线数量不足」，绝不吞掉异常误报为 K 线不足 */
  async function fetchSymbolMetaBundle(sym,opts){
    opts=opts||{};
    const apiBase=opts.api||resolveApi();
    const getter=opts.getter||resolveJget();
    const symEnc=encodeURIComponent(sym);
    let err1h=null,err5m=null;
    const [raw1h,raw5m]=await Promise.all([
      getter(`${apiBase}/fapi/v1/klines?symbol=${symEnc}&interval=1h&limit=160`,12000).catch(e=>{err1h=String(e&&e.message||e||'request_failed');return null}),
      getter(`${apiBase}/fapi/v1/klines?symbol=${symEnc}&interval=5m&limit=72`,12000).catch(e=>{err5m=String(e&&e.message||e||'request_failed');return null})
    ]);
    const nowMs=fin(opts.nowMs)?opts.nowMs:Date.now();
    const closed1h=Array.isArray(raw1h)?parseClosedBarsStrict(raw1h,HOUR_MS,nowMs):[];
    const ofCore=resolveOrderFlow();
    const closed5m=Array.isArray(raw5m)?(ofCore?ofCore.parseClosedMicroKlines(raw5m,FIVE_M_MS,nowMs):parseClosedBarsStrict(raw5m,FIVE_M_MS,nowMs)):[];
    const error=(err1h&&err5m)?`1h:${err1h}; 5m:${err5m}`:(err1h||err5m||null);
    return {sym,apiBase,fetchedAt:nowMs,closed1h,closed5m,error1h:err1h,error5m:err5m,error};
  }

  function buildDetailHtml(sym,bundle,side){
    const isLong=side!=='short';
    const effSide=isLong?'long':'short';
    const refNow=bundle&&fin(bundle.fetchedAt)?bundle.fetchedAt:Date.now();
    const exp1hEnd=Math.floor(refNow/HOUR_MS)*HOUR_MS-1;
    const exp5mEnd=Math.floor(refNow/FIVE_M_MS)*FIVE_M_MS-1;
    const ofCore=resolveOrderFlow();
    const f5=(ofCore&&bundle&&Array.isArray(bundle.closed5m))
      ?ofCore.analyzeWindow(bundle.closed5m,effSide,{intervalMs:FIVE_M_MS,baseCount:24,focusCount:12,asOf:refNow,expectedClosedEnd:exp5mEnd})
      :null;

    /* 若当前决策中心已有该币同向实时候选计划，则复用其精确入场/TP1与战法域标记；否则采用离线训练一致的 1h 闭线标准三重障碍几何 */
    let planMatch=null;
    if(root&&root.DECIDE&&Array.isArray(root.DECIDE.plans)){
      planMatch=root.DECIDE.plans.find(p=>p&&p.sym===sym&&p.side===effSide&&root.DECIDE.style==='swing')||null;
    }
    const isStock=!!(planMatch&&planMatch.isStock)||detectTradFiStock(sym);
    const isNonPullback=!!(planMatch&&typeof planMatch.tag==='string'&&planMatch.tag.length>0&&!/(回踩|反抽)/.test(planMatch.tag));

    const res=evaluateCandidate(bundle?bundle.closed1h:[],effSide,{
      intervalMs:HOUR_MS,
      entry:planMatch?planMatch.entry:undefined,
      tp1:planMatch?planMatch.tp1:undefined,
      flow5m:f5,
      microVerified:!!(f5&&f5.usable),
      asOf:refNow,
      expectedClosedEnd:exp1hEnd,
      isCrossTimeframe:false,
      isStock,
      isOutOfDomain:!!(isStock||isNonPullback),
      setupTag:planMatch?planMatch.tag:null,
      context:'detail'
    });

    const model=getActiveModel()||DEFAULT_MODEL;
    const trSum=model.trainingSummary||{};
    const oofLgb=trSum.oofMetrics&&trSum.oofMetrics.lightgbm?trSum.oofMetrics.lightgbm:{};
    const oofLr=trSum.oofMetrics&&trSum.oofMetrics.logisticRegression?trSum.oofMetrics.logisticRegression:{};
    const sideBtns=['long','short'].map(s=>`<button type="button" data-ml-side="${s}" class="${effSide===s?'on':''}">${s==='long'?'按做多评估':'按做空评估'}</button>`).join('');
    const shaShort=model.modelSha256?String(model.modelSha256).slice(0,12):'embedded';

    if(!res.usable){
      const netWarn=(bundle&&bundle.error1h)?`（1h 网络请求异常：<code>${esc(bundle.error1h)}</code>）`:'';
      return `<div class="row" style="justify-content:space-between;margin-bottom:6px">`+
          `<div class="seg">${sideBtns}</div>`+
          `<span class="mut" style="font-size:11px">模型 SHA-256 <code>${esc(shaShort)}</code></span>`+
        `</div>`+
        `<div style="padding:10px 12px;border-radius:8px;border:1px solid rgba(245,158,11,.35);background:rgba(245,158,11,.08);font-size:12px">`+
          `<b style="color:#f59e0b">${esc(res.badge)}</b> · 1h 闭合窗口或核心特征未满足严格零前视校验（<code>${esc(res.qualityReason)}</code>）${netWarn}，系统拒绝伪造概率评分。`+
        `</div>`;
    }

    const pLgbPct=(res.probLgb*100).toFixed(1)+'%';
    const pLrPct=(res.probLr*100).toFixed(1)+'%';
    const diffPp=(res.probLgb-res.probLr)*100;
    const diffTxt=(diffPp>=0?'+':'')+diffPp.toFixed(1)+' pp';

    let actionLabel='1.0R 标准仓放行',bdr='rgba(148,163,184,.28)',bg='rgba(148,163,184,.07)',accent='var(--txt)';
    if(!res.verified){
      actionLabel=isStock?'仅作参考（美股域外禁用门控）':(isNonPullback?'仅作参考（跨战法禁用门控）':'仅作参考（缺流不硬否决）');
      bdr='rgba(245,158,11,.38)';bg='rgba(245,158,11,.09)';accent='#f59e0b';
    }else if(res.hardVeto){
      actionLabel='0R 拦截放弃（尾部劣质单）';
      bdr='rgba(246,70,93,.45)';bg='rgba(246,70,93,.10)';accent='var(--dn)';
    }else if(res.halfRiskRecommend){
      actionLabel='0.5R 半仓试单（边缘保护）';
      bdr='rgba(245,158,11,.42)';bg='rgba(245,158,11,.09)';accent='#f59e0b';
    }else if(res.allowUpgradeS){
      actionLabel='1.0R 优选重锤（可参与升S）';
      bdr='rgba(14,203,129,.45)';bg='rgba(14,203,129,.10)';accent='var(--up)';
    }else if(res.grade==='boost'){
      actionLabel='1.0R 优选顺风放行';
      bdr='rgba(14,203,129,.35)';bg='rgba(14,203,129,.07)';accent='var(--up)';
    }

    const kpi=(lbl,val,sub,clsName)=>`<div style="padding:7px 9px;border-radius:7px;background:rgba(15,23,42,.55);border:1px solid var(--bd);flex:1 1 145px">`+
      `<span class="mut" style="display:block;font-size:11px">${lbl}</span>`+
      `<b class="${clsName||''}" style="font-size:14px">${val}</b>`+
      `<small class="mut" style="display:block;font-size:10.5px;margin-top:1px">${sub}</small>`+
    `</div>`;

    const maxAbsC=Math.max(0.18,...res.topDrivers.map(d=>Math.abs(d.lgbContrib)));
    const driverRows=res.topDrivers.map(d=>{
      const cVal=d.lgbContrib;
      const pctW=Math.min(100,Math.max(4,Math.abs(cVal)/maxAbsC*100)).toFixed(1);
      const isPos=cVal>=0;
      const barCol=isPos?'rgba(14,203,129,.82)':'rgba(246,70,93,.82)';
      const valStr=fmtFeatVal(d.key,d.value);
      return `<div style="display:grid;grid-template-columns:minmax(130px,1.2fr) 92px minmax(110px,1.6fr) 128px;gap:8px;align-items:center;padding:4px 0;border-bottom:1px dashed rgba(148,163,184,.12);font-size:11.5px">`+
        `<span style="font-weight:600">${esc(d.label)}</span>`+
        `<code class="num mut" style="text-align:right;font-size:11px">${esc(valStr)}</code>`+
        `<div style="display:flex;align-items:center;height:12px;background:rgba(15,23,42,.65);border-radius:4px;overflow:hidden;position:relative">`+
          `<div style="position:absolute;left:50%;top:0;bottom:0;width:1px;background:rgba(148,163,184,.35)"></div>`+
          (isPos
            ?`<div style="margin-left:50%;width:${(parseFloat(pctW)*0.5).toFixed(1)}%;height:100%;background:${barCol};border-radius:0 3px 3px 0"></div>`
            :`<div style="margin-left:${(50-parseFloat(pctW)*0.5).toFixed(1)}%;width:${(parseFloat(pctW)*0.5).toFixed(1)}%;height:100%;background:${barCol};border-radius:3px 0 0 3px"></div>`)+
        `</div>`+
        `<span class="num ${isPos?'up':'down'}" style="text-align:right;font-size:11px">LGB ${fmtSigned(cVal,3)} <small class="mut">(LR ${fmtSigned(d.lrContrib,2)})</small></span>`+
      `</div>`;
    }).join('');

    const sumContrib=res.lgb.contribs.reduce((a,b)=>a+b,0);
    const conserveErr=Math.abs((res.lgb.baseMargin+sumContrib)-res.lgb.rawMargin);
    const err5mBanner=(bundle&&bundle.error5m)?`<div class="mut" style="font-size:11px;color:#f59e0b;margin-top:3px">⚠️ 5m 订单流请求异常（<code>${esc(bundle.error5m)}</code>），微观特征已保持原生 NaN 参考模式。</div>`:'';

    return `<div class="row" style="justify-content:space-between;margin-bottom:6px;flex-wrap:wrap;gap:6px">`+
        `<div class="seg">${sideBtns}</div>`+
        `<span class="mut" style="font-size:11px">浅树单调约束 LightGBM (${model.lightgbm.nTrees}棵 depth=${model.lightgbm.maxDepth}) vs L2 逻辑回归 · 模型指纹 <code>${esc(shaShort)}</code></span>`+
      `</div>`+
      `<div style="padding:9px 11px;border-radius:8px;border:1px solid ${bdr};background:${bg};margin-bottom:8px">`+
        `<div class="row" style="justify-content:space-between;gap:8px;flex-wrap:wrap">`+
          `<b style="color:${accent};font-size:12.5px">${esc(res.badge)} · ${esc(actionLabel)}</b>`+
          `<span class="mut" style="font-size:11px">${planMatch?'已对齐决策中心实时候选价位':'按 1h 闭线标准三重障碍几何评估'} · 扣 10bps 双边成本</span>`+
        `</div>`+
        `<div style="font-size:12px;margin-top:4px;line-height:1.45">${esc(res.reason)}</div>`+
        err5mBanner+
      `</div>`+
      `<div class="row" style="gap:7px;align-items:stretch;flex-wrap:wrap;margin-bottom:8px">`+
        kpi('LightGBM 加权期望分 P_lgb',esc(pLgbPct),`总 log-odds ${fmtSigned(res.lgb.rawMargin,3)} (先验 ${fmtSigned(res.lgb.baseMargin,3)})`,res.hardVeto?'down':(res.probLgb>=0.53?'up':''))+
        kpi('L2 逻辑回归基线 P_lr',esc(pLrPct),`树模型非线性修正 ${diffTxt}`,res.probLr>=0.50?'up':'mut')+
        kpi('二级过滤与仓位建议',esc(actionLabel),`否决线 <42% · 半仓线 42%-48% · 优选 ≥53%`,res.hardVeto?'down':(res.allowUpgradeS?'up':''))+
        kpi('离线 Purged OOF 校准基准',`AUC ${oofLgb.rocAuc??'—'} vs ${oofLr.rocAuc??'—'}`,`Brier ${oofLgb.brierScore??'—'} vs ${oofLr.brierScore??'—'} (N=${trSum.sampleCount||1210})`,'up')+
      `</div>`+
      `<div style="padding:8px 10px;border-radius:8px;background:rgba(15,23,42,.42);border:1px solid var(--bd)">`+
        `<div class="row" style="justify-content:space-between;margin-bottom:4px;flex-wrap:wrap">`+
          `<b style="font-size:11.5px">Top 6 实时树路径特征归因（Log-Odds 精确加性分解）</b>`+
          `<span class="mut" style="font-size:10.5px">先验 ${fmtSigned(res.lgb.baseMargin,3)} + Σ12项贡献 ${fmtSigned(sumContrib,3)} = ${fmtSigned(res.lgb.rawMargin,3)} (守恒误差 ${conserveErr.toExponential(1)})</span>`+
        `</div>`+
        driverRows+
      `</div>`+
      `<p class="mut" style="font-size:11px;margin:7px 0 0;line-height:1.45">方法论边界：${esc(model.scopeNotice||'元标签仅对同一战法与固定止盈止损做二级过滤参考，不承诺未来实盘胜率。')}</p>`;
  }

  function bindPanelEvents(body,sym,bundle){
    body.querySelectorAll('[data-ml-side]').forEach(btn=>btn.onclick=()=>{
      UI.side=btn.dataset.mlSide;
      body.innerHTML=buildDetailHtml(sym,bundle,UI.side);
      const stamp=typeof document!=='undefined'?document.getElementById('mlStamp'):null;
      if(stamp&&bundle&&Array.isArray(bundle.closed1h)&&bundle.closed1h.length){
        const refNow=fin(bundle.fetchedAt)?bundle.fetchedAt:Date.now();
        const exp1hEnd=Math.floor(refNow/HOUR_MS)*HOUR_MS-1;
        const exp5mEnd=Math.floor(refNow/FIVE_M_MS)*FIVE_M_MS-1;
        const ofCore=resolveOrderFlow();
        const f5=ofCore?ofCore.analyzeWindow(bundle.closed5m,UI.side,{intervalMs:FIVE_M_MS,baseCount:24,focusCount:12,asOf:refNow,expectedClosedEnd:exp5mEnd}):null;
        const isStock=detectTradFiStock(sym);
        const pv=evaluateCandidate(bundle.closed1h,UI.side,{intervalMs:HOUR_MS,flow5m:f5,microVerified:!!(f5&&f5.usable),asOf:refNow,expectedClosedEnd:exp1hEnd,isStock,isOutOfDomain:isStock});
        stamp.textContent=`1h+5m 闭线 · ${pv.badge||'已就绪'} · ${new Date().toTimeString().slice(0,5)}`;
      }
      bindPanelEvents(body,sym,bundle);
    });
  }

  async function renderDetailPanel(sym,force){
    if(typeof document==='undefined'||!sym)return;
    const anchor=document.getElementById('orderflowFold')||document.getElementById('lsFold');
    if(!anchor||!anchor.parentNode)return;
    let fold=document.getElementById('metaLabelFold');
    if(!fold){
      fold=document.createElement('details');
      fold.id='metaLabelFold';
      fold.className='fold';
      fold.open=true;
      fold.innerHTML='<summary>路线三 · LightGBM 元标签开仓过滤器 vs 逻辑回归对照 <span id="mlStamp">1h + 5m 闭线 · 待加载</span></summary><div id="mlBody" class="fold-body"></div>';
      anchor.parentNode.insertBefore(fold,anchor.nextSibling);
      fold.ontoggle=()=>{if(fold.open){const curS=resolveStateS();if(curS?.dt?.sym)renderDetailPanel(curS.dt.sym,false)}};
    }
    if(!fold.open)return;
    const body=document.getElementById('mlBody');
    const stamp=document.getElementById('mlStamp');
    if(!body)return;

    const myReq=++UI.reqId;
    const inferSide=()=>{
      if(UI.side==='long'||UI.side==='short')return UI.side;
      if(root&&root.SmcState&&root.SmcState.RISK&&root.SmcState.RISK.sym===sym&&(root.SmcState.RISK.side==='long'||root.SmcState.RISK.side==='short')){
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
    body.innerHTML='<p class="mut"><span class="spin"></span> 正在提取 1h+5m 零前视特征并运行 LightGBM / LR 双模型推理…</p>';
    try{
      const bundle=await fetchSymbolMetaBundle(sym,{force:!!force});
      const curS=resolveStateS();
      if(myReq!==UI.reqId||(curS?.dt?.sym&&curS.dt.sym!==sym))return;
      if(!bundle||!bundle.closed1h.length){
        if(bundle&&bundle.error1h){
          if(stamp)stamp.textContent='1h K线网络异常';
          body.innerHTML=`<p class="mut" style="color:#f59e0b">⚠️ 元标签 1h K 线网络请求失败（接口 <code>${esc(bundle.apiBase||'')}</code> 传输异常，非闭线数量不足）：<code>${esc(bundle.error1h)}</code></p>`;
        }else{
          if(stamp)stamp.textContent='闭线数量不足';
          body.innerHTML='<p class="mut">暂无足够的 1h 已收盘 K 线（需至少 73 根连续闭合柱）供元标签推理。</p>';
        }
        return;
      }
      if(!bundle.error1h){
        UI.cache.set(sym,{t:Date.now(),bundle});
        while(UI.cache.size>60)UI.cache.delete(UI.cache.keys().next().value);
      }
      const side=inferSide();
      const refNow=fin(bundle.fetchedAt)?bundle.fetchedAt:Date.now();
      const exp1hEnd=Math.floor(refNow/HOUR_MS)*HOUR_MS-1;
      const exp5mEnd=Math.floor(refNow/FIVE_M_MS)*FIVE_M_MS-1;
      const ofCore=resolveOrderFlow();
      const f5=ofCore?ofCore.analyzeWindow(bundle.closed5m,side,{intervalMs:FIVE_M_MS,baseCount:24,focusCount:12,asOf:refNow,expectedClosedEnd:exp5mEnd}):null;
      const isStock=detectTradFiStock(sym);
      const preview=evaluateCandidate(bundle.closed1h,side,{
        intervalMs:HOUR_MS,flow5m:f5,microVerified:!!(f5&&f5.usable),asOf:refNow,expectedClosedEnd:exp1hEnd,isStock,isOutOfDomain:isStock
      });
      if(stamp)stamp.textContent=`1h+5m 闭线 · ${preview.badge||'已就绪'} · ${new Date().toTimeString().slice(0,5)}`;
      body.innerHTML=buildDetailHtml(sym,bundle,side);
      bindPanelEvents(body,sym,bundle);
    }catch(e){
      if(myReq!==UI.reqId)return;
      if(stamp)stamp.textContent='加载失败';
      body.innerHTML=`<p class="mut" style="color:#f59e0b">元标签推理面板加载失败：<code>${esc(e&&e.message||e)}</code></p>`;
    }
  }

  /* 浏览器端渐进式模型热同步：若 CI 定时刷新了同源 meta-label-model.json，必须通过完整结构+树节点+特征顺序+SHA-256 密码学核验才允许激活 */
  async function syncExternalModel(url){
    if(typeof fetch!=='function')return false;
    try{
      const r=await fetch(url||'meta-label-model.json',{cache:'no-cache'});
      if(!r.ok)return false;
      const m=await r.json();
      if(!isValidModel(m,true))return false;
      activeModel=m;
      return true;
    }catch(e){
      return false;
    }
  }

  if(typeof window!=='undefined'&&typeof location!=='undefined'&&/^https?:$/i.test(location.protocol||'')){
    setTimeout(()=>{syncExternalModel('meta-label-model.json').catch(()=>{})},1200);
  }

  return Object.freeze({
    HOUR_MS,
    FIVE_M_MS,
    CANONICAL_KEYS,
    DEFAULT_MODEL,
    FEATURE_SPEC:DEFAULT_MODEL.features,
    computeModelSha256,
    isValidModel,
    getActiveModel,
    setActiveModel,
    syncExternalModel,
    parseClosedBarsStrict,
    extractFeatures,
    evalLgbModel,
    evalLrModel,
    predictFromFeatures,
    evaluateCandidate,
    fetchSymbolMetaBundle,
    buildDetailHtml,
    renderDetailPanel
  });
});
