/* 路线三：Marcos López de Prado 三重障碍元标签（Triple-Barrier Meta-Labeling）纯静态零依赖推理引擎
   - 主过滤器：浅树单调约束 LightGBM（45 棵 depth=2 树，支持原生 NaN 缺失分支与精确树路径 log-odds 特征归因守恒）
   - 对照基线：并发唯一度加权标准化 L2 逻辑回归（C=0.15，中位数插补 z=0 线性超平面）
   - 严格防伪门禁：严禁将缺失的主动买量/成交额/5m 微观流补 0；核心特征不全或闭线过期一律标「⚠️ 元标签未验证」，缺流或 15m 跨周期禁用硬否决与升 S。 */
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
  const DEFAULT_API='https://www.binance.com';
  const fin=Number.isFinite;
  const FLOAT_KEYS=new Set(['gainPct','lrCoefStd','vetoBelow','halfRiskBelow','boostAbove','highConvictionAbove','learningRate','t','ev','l','cParam','intercept']);
  const FLOAT_ARR_KEYS=new Set(['medians','means','stds','weights']);
  const FEATURE_SCHEMA_VERSION=1;
  /* 固定 12 维特征语义契约（与 offline-validator.py:META_FEATURE_SPEC 逐项严格一致，严禁仅靠重算 modelSha256 绕过 key/单位错位） */
  const CANONICAL_FEATURE_SCHEMA=Object.freeze([
    Object.freeze({index:0,key:'atr_pct',unit:'pct',allowMissing:false,version:1}),
    Object.freeze({index:1,key:'atr_rank72',unit:'rank',allowMissing:false,version:1}),
    Object.freeze({index:2,key:'vhf28',unit:'ratio',allowMissing:false,version:1}),
    Object.freeze({index:3,key:'adx14',unit:'score',allowMissing:false,version:1}),
    Object.freeze({index:4,key:'rsi_dir',unit:'score',allowMissing:false,version:1}),
    Object.freeze({index:5,key:'ema_spread_atr',unit:'atr',allowMissing:false,version:1}),
    Object.freeze({index:6,key:'dist_e20_atr',unit:'atr',allowMissing:false,version:1}),
    Object.freeze({index:7,key:'avwap_dist_atr',unit:'atr',allowMissing:false,version:1}),
    Object.freeze({index:8,key:'vp_max_dens',unit:'ratio',allowMissing:false,version:1}),
    Object.freeze({index:9,key:'vp_va_pos',unit:'ratio',allowMissing:false,version:1}),
    Object.freeze({index:10,key:'ltf_cvd4_dir',unit:'pct',allowMissing:true,version:1}),
    Object.freeze({index:11,key:'m5_flow_score',unit:'score',allowMissing:true,version:1})
  ]);

  /* 零依赖同步 SHA-256（与 FIPS 180-4 / hashlib.sha256 / WebCrypto 逐字节一致），用于同步计算 featureSchemaSha 与 policySha256 */
  const SHA256_K=new Uint32Array([
    0x428a2f98,0x71374491,0xb5c0fbcf,0xe9b5dba5,0x3956c25b,0x59f111f1,0x923f82a4,0xab1c5ed5,
    0xd807aa98,0x12835b01,0x243185be,0x550c7dc3,0x72be5d74,0x80deb1fe,0x9bdc06a7,0xc19bf174,
    0xe49b69c1,0xefbe4786,0x0fc19dc6,0x240ca1cc,0x2de92c6f,0x4a7484aa,0x5cb0a9dc,0x76f988da,
    0x983e5152,0xa831c66d,0xb00327c8,0xbf597fc7,0xc6e00bf3,0xd5a79147,0x06ca6351,0x14292967,
    0x27b70a85,0x2e1b2138,0x4d2c6dfc,0x53380d13,0x650a7354,0x766a0abb,0x81c2c92e,0x92722c85,
    0xa2bfe8a1,0xa81a664b,0xc24b8b70,0xc76c51a3,0xd192e819,0xd6990624,0xf40e3585,0x106aa070,
    0x19a4c116,0x1e376c08,0x2748774c,0x34b0bcb5,0x391c0cb3,0x4ed8aa4a,0x5b9cca4f,0x682e6ff3,
    0x748f82ee,0x78a5636f,0x84c87814,0x8cc70208,0x90befffa,0xa4506ceb,0xbef9a3f7,0xc67178f2
  ]);
  function sha256HexSync(str){
    const s=String(str==null?'':str);
    let bytes;
    if(typeof TextEncoder!=='undefined'){
      bytes=new TextEncoder().encode(s);
    }else{
      const arr=[];
      for(let i=0;i<s.length;i++){
        let cp=s.charCodeAt(i);
        if(cp>=0xd800&&cp<=0xdbff&&i+1<s.length){
          const lo=s.charCodeAt(++i);
          cp=((cp-0xd800)<<10)+(lo-0xdc00)+0x10000;
        }
        if(cp<0x80)arr.push(cp);
        else if(cp<0x800)arr.push(0xc0|(cp>>6),0x80|(cp&0x3f));
        else if(cp<0x10000)arr.push(0xe0|(cp>>12),0x80|((cp>>6)&0x3f),0x80|(cp&0x3f));
        else arr.push(0xf0|(cp>>18),0x80|((cp>>12)&0x3f),0x80|((cp>>6)&0x3f),0x80|(cp&0x3f));
      }
      bytes=new Uint8Array(arr);
    }
    const bitLenHi=Math.floor(bytes.length/0x20000000);
    const bitLenLo=(bytes.length<<3)>>>0;
    const padLen=((bytes.length+9+63)&~63);
    const buf=new Uint8Array(padLen);
    buf.set(bytes);
    buf[bytes.length]=0x80;
    const dv=new DataView(buf.buffer);
    dv.setUint32(padLen-8,bitLenHi,false);
    dv.setUint32(padLen-4,bitLenLo,false);
    let h0=0x6a09e667,h1=0xbb67ae85,h2=0x3c6ef372,h3=0xa54ff53a;
    let h4=0x510e527f,h5=0x9b05688c,h6=0x1f83d9ab,h7=0x5be0cd19;
    const w=new Uint32Array(64);
    for(let off=0;off<padLen;off+=64){
      for(let i=0;i<16;i++)w[i]=dv.getUint32(off+i*4,false);
      for(let i=16;i<64;i++){
        const x=w[i-15],y=w[i-2];
        const s0=((x>>>7)|(x<<25))^((x>>>18)|(x<<14))^(x>>>3);
        const s1=((y>>>17)|(y<<15))^((y>>>19)|(y<<13))^(y>>>10);
        w[i]=(w[i-16]+s0+w[i-7]+s1)>>>0;
      }
      let a=h0,b=h1,c=h2,d=h3,e=h4,f=h5,g=h6,h=h7;
      for(let i=0;i<64;i++){
        const S1=((e>>>6)|(e<<26))^((e>>>11)|(e<<21))^((e>>>25)|(e<<7));
        const ch=(e&f)^((~e)&g);
        const t1=(h+S1+ch+SHA256_K[i]+w[i])>>>0;
        const S0=((a>>>2)|(a<<30))^((a>>>13)|(a<<19))^((a>>>22)|(a<<10));
        const maj=(a&b)^(a&c)^(b&c);
        const t2=(S0+maj)>>>0;
        h=g;g=f;f=e;e=(d+t1)>>>0;d=c;c=b;b=a;a=(t1+t2)>>>0;
      }
      h0=(h0+a)>>>0;h1=(h1+b)>>>0;h2=(h2+c)>>>0;h3=(h3+d)>>>0;
      h4=(h4+e)>>>0;h5=(h5+f)>>>0;h6=(h6+g)>>>0;h7=(h7+h)>>>0;
    }
    return [h0,h1,h2,h3,h4,h5,h6,h7].map(v=>v.toString(16).padStart(8,'0')).join('');
  }

  function parseStrictNum(val){
    if(typeof val==='number')return fin(val)?val:null;
    if(typeof val==='string'){
      const s=val.trim();
      if(!s)return null;
      const n=Number(s);
      return fin(n)?n:null;
    }
    return null;
  }

  function isValidTreeNode(nd,depth){
    if(!nd||typeof nd!=='object'||Array.isArray(nd)||depth>16)return false;
    if('l' in nd){
      return typeof nd.l==='number'&&fin(nd.l)&&typeof nd.ev==='number'&&fin(nd.ev);
    }
    if(!(Number.isInteger(nd.f)&&nd.f>=0&&nd.f<12))return false;
    if(!(typeof nd.t==='number'&&fin(nd.t)&&typeof nd.ev==='number'&&fin(nd.ev)))return false;
    if(typeof nd.d!=='boolean')return false;
    if(nd.m!=='None'&&nd.m!=='Zero'&&nd.m!=='NaN')return false;
    return isValidTreeNode(nd.L,depth+1)&&isValidTreeNode(nd.R,depth+1);
  }

  function _pyFloat(v){
    if(v===0)return Object.is(v,-0)?'-0.0':'0.0';
    const av=Math.abs(v);
    if(av<1e-4||av>=1e16)return v.toExponential().replace(/e([+-])(\d)$/,'e$10$2');
    if(Number.isInteger(v))return v.toFixed(1);
    return String(v);
  }
  function _pyStr(s){
    let out='"';
    for(const ch of String(s)){
      const cp=ch.codePointAt(0);
      if(ch==='"'||ch==='\\')out+='\\'+ch;
      else if(cp<0x20||cp>0x7e){
        if(cp<=0xffff)out+='\\u'+cp.toString(16).padStart(4,'0');
        else out+=JSON.stringify(ch).slice(1,-1);
      }else out+=ch;
    }
    return out+'"';
  }
  function _pyCanonicalJson(val,key){
    if(val===null)return 'null';
    if(typeof val==='boolean')return val?'true':'false';
    if(typeof val==='string')return _pyStr(val);
    if(typeof val==='number')return FLOAT_KEYS.has(key)?_pyFloat(val):String(val);
    if(Array.isArray(val)){
      const isFA=FLOAT_ARR_KEYS.has(key);
      return '['+val.map(x=>isFA?_pyFloat(x):_pyCanonicalJson(x,'')).join(',')+']';
    }
    const keys=Object.keys(val).sort();
    return '{'+keys.map(k=>_pyStr(k)+':'+_pyCanonicalJson(val[k],k)).join(',')+'}';
  }
  const FEATURE_SCHEMA_SHA=sha256HexSync(_pyCanonicalJson({
    schemaVersion:FEATURE_SCHEMA_VERSION,
    features:CANONICAL_FEATURE_SCHEMA
  },''));

  async function computeModelSha256(m){
    const core={
      schemaVersion:m.schemaVersion,modelId:m.modelId,datasetSha256:m.datasetSha256,
      ablationSpecVersion:m.ablationSpecVersion,thresholds:m.thresholds,
      features:m.features,lightgbm:m.lightgbm,logisticRegression:m.logisticRegression
    };
    if('featureSchemaSha' in m)core.featureSchemaSha=m.featureSchemaSha;
    if('featureSchemaVersion' in m)core.featureSchemaVersion=m.featureSchemaVersion;
    const canonical=_pyCanonicalJson(core,'');
    if(typeof crypto!=='undefined'&&crypto&&crypto.subtle&&typeof TextEncoder!=='undefined'){
      const buf=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(canonical));
      return Array.from(new Uint8Array(buf)).map(b=>b.toString(16).padStart(2,'0')).join('');
    }
    if(typeof require==='function'){
      const nodeCrypto=require('node:crypto');
      return nodeCrypto.createHash('sha256').update(canonical,'utf8').digest('hex');
    }
    return sha256HexSync(canonical);
  }
  async function verifyModelSha256(m){
    if(!isValidModel(m))return false;
    if(typeof m.modelSha256!=='string'||!/^[0-9a-f]{64}$/i.test(m.modelSha256))return false;
    try{
      const digest=await computeModelSha256(m);
      return !!digest&&digest.toLowerCase()===m.modelSha256.toLowerCase();
    }catch(e){
      return false;
    }
  }

  const DEFAULT_MODEL={"schemaVersion":1,"modelId":"oi-radar-metalabel-lgb-lr-v1","datasetSha256":"5736838063697e1bb83fcd2c27e7fc2535c5ec8a993349a0f9edef00b9d0b9ae","ablationSpecVersion":"avwap-vp-intersect-v2+micro-5m-strict-v2+meta-lgb-lr-v1","thresholds":{"vetoBelow":0.42,"halfRiskBelow":0.48,"boostAbove":0.53,"highConvictionAbove":0.56},"features":[{"index":0,"key":"atr_pct","label":"1h ATR波动占比%","monotone":-1,"gainPct":16.69,"splitCount":20,"lrCoefStd":-0.04744},{"index":1,"key":"atr_rank72","label":"72h波动分位秩","monotone":-1,"gainPct":2.89,"splitCount":5,"lrCoefStd":0.02923},{"index":2,"key":"vhf28","label":"28h趋势效率VHF","monotone":0,"gainPct":14.62,"splitCount":17,"lrCoefStd":-0.03044},{"index":3,"key":"adx14","label":"Wilder ADX14","monotone":0,"gainPct":1.81,"splitCount":3,"lrCoefStd":-0.14654},{"index":4,"key":"rsi_dir","label":"顺向居中RSI14","monotone":0,"gainPct":35.84,"splitCount":27,"lrCoefStd":0.65267},{"index":5,"key":"ema_spread_atr","label":"均线发散度/ATR","monotone":0,"gainPct":12.05,"splitCount":17,"lrCoefStd":0.07946},{"index":6,"key":"dist_e20_atr","label":"距EMA20紧凑度/ATR","monotone":-1,"gainPct":2.47,"splitCount":5,"lrCoefStd":-0.41294},{"index":7,"key":"avwap_dist_atr","label":"距锚定AVWAP/ATR","monotone":0,"gainPct":8.1,"splitCount":11,"lrCoefStd":0.2192},{"index":8,"key":"vp_max_dens","label":"前方筹码墙峰值密度","monotone":-1,"gainPct":0.0,"splitCount":0,"lrCoefStd":0.00464},{"index":9,"key":"vp_va_pos","label":"相对72h POC价值区位置","monotone":0,"gainPct":0.66,"splitCount":2,"lrCoefStd":-0.12771},{"index":10,"key":"ltf_cvd4_dir","label":"近4柱顺向主动Delta%","monotone":1,"gainPct":0.36,"splitCount":1,"lrCoefStd":0.00249},{"index":11,"key":"m5_flow_score","label":"5m被动吸收与拐点分","monotone":1,"gainPct":4.5,"splitCount":8,"lrCoefStd":0.09946}],"lightgbm":{"nTrees":45,"maxDepth":2,"numLeaves":4,"learningRate":0.045,"trees":[{"f":4,"t":7.563939622096712,"d":true,"m":"None","ev":0.26994697558173947,"L":{"f":0,"t":1.2584935408095241,"d":true,"m":"None","ev":0.2520674251773723,"L":{"l":0.26861414082397767,"ev":0.26861414082397767},"R":{"l":0.239879195635699,"ev":0.239879195635699}},"R":{"f":5,"t":0.33326369281573204,"d":true,"m":"None","ev":0.2833059315802719,"L":{"l":0.2619138051836437,"ev":0.2619138051836437},"R":{"l":0.29003083397753643,"ev":0.29003083397753643}}},{"f":4,"t":7.563939622096712,"d":true,"m":"None","ev":0.004725500300533361,"L":{"f":1,"t":0.07638888888888891,"d":true,"m":"None","ev":-0.014015576287650029,"L":{"l":0.007997662057304681,"ev":0.007997662057304681},"R":{"l":-0.019013020148474183,"ev":-0.019013020148474183}},"R":{"f":2,"t":0.4660926182537703,"d":true,"m":"None","ev":0.018388937226081446,"L":{"l":0.014350330301505891,"ev":0.014350330301505891},"R":{"l":0.036429889329071485,"ev":0.036429889329071485}}},{"f":4,"t":12.163850033792345,"d":true,"m":"None","ev":-0.0027152122547602657,"L":{"f":0,"t":0.976221061126821,"d":true,"m":"None","ev":-0.01166910907893453,"L":{"l":0.009269295771266124,"ev":0.009269295771266124},"R":{"l":-0.01777043198034305,"ev":-0.01777043198034305}},"R":{"f":9,"t":0.925721931789894,"d":true,"m":"None","ev":0.018015911570503744,"L":{"l":0.02531612336148076,"ev":0.02531612336148076},"R":{"l":0.00802772098063175,"ev":0.00802772098063175}}},{"f":0,"t":0.976221061126821,"d":true,"m":"None","ev":-0.0011239658512714995,"L":{"f":1,"t":0.22916666666666669,"d":true,"m":"None","ev":0.0174124319205245,"L":{"l":0.027259649624465008,"ev":0.027259649624465008},"R":{"l":0.008070977064337608,"ev":0.008070977064337608}},"R":{"f":4,"t":6.3882552532443855,"d":true,"m":"None","ev":-0.006401618783446574,"L":{"l":-0.02117431852742923,"ev":-0.02117431852742923},"R":{"l":0.0033004429999736076,"ev":0.0033004429999736076}}},{"f":4,"t":9.554826328018725,"d":true,"m":"None","ev":0.0010900334478100861,"L":{"f":0,"t":1.268152036553196,"d":true,"m":"None","ev":-0.0124851414129601,"L":{"l":0.004748672566378395,"ev":0.004748672566378395},"R":{"l":-0.02640233855540326,"ev":-0.02640233855540326}},"R":{"f":5,"t":0.39089118316408095,"d":true,"m":"None","ev":0.01792536793196378,"L":{"l":-0.0012731086608406387,"ev":-0.0012731086608406387},"R":{"l":0.024277839198487236,"ev":0.024277839198487236}}},{"f":4,"t":6.432849138827977,"d":true,"m":"None","ev":0.0010261057552811996,"L":{"f":2,"t":0.35663841068674434,"d":true,"m":"None","ev":-0.014827312528833674,"L":{"l":-0.003558952643517993,"ev":-0.003558952643517993},"R":{"l":-0.040974143549799086,"ev":-0.040974143549799086}},"R":{"f":5,"t":0.33326369281573204,"d":true,"m":"None","ev":0.01105249838382732,"L":{"l":-0.010948488426960164,"ev":-0.010948488426960164},"R":{"l":0.01782378055538999,"ev":0.01782378055538999}}},{"f":2,"t":0.48525394902981384,"d":true,"m":"None","ev":-0.0008221690396823781,"L":{"f":1,"t":0.11805555555555557,"d":true,"m":"None","ev":-0.004849002880557834,"L":{"l":0.010181738490220058,"ev":0.010181738490220058},"R":{"l":-0.008316149258005811,"ev":-0.008316149258005811}},"R":{"l":0.037837778138984764,"ev":0.037837778138984764}},{"f":4,"t":11.951605226760483,"d":true,"m":"None","ev":-0.0018362020112348226,"L":{"f":1,"t":0.09027777777777779,"d":true,"m":"None","ev":-0.00982358819130574,"L":{"l":0.012803621149540128,"ev":0.012803621149540128},"R":{"l":-0.015306053628897255,"ev":-0.015306053628897255}},"R":{"f":1,"t":0.576388888888889,"d":true,"m":"None","ev":0.015620654911645495,"L":{"l":0.029977717277692627,"ev":0.029977717277692627},"R":{"l":0.004796506589685892,"ev":0.004796506589685892}}},{"f":2,"t":0.4904414456671614,"d":true,"m":"None","ev":-0.0017867536486028137,"L":{"f":0,"t":0.976221061126821,"d":true,"m":"None","ev":-0.004987815747493083,"L":{"l":0.014397607748258979,"ev":0.014397607748258979},"R":{"l":-0.010152195903577478,"ev":-0.010152195903577478}},"R":{"l":0.0294325532418854,"ev":0.0294325532418854}},{"f":0,"t":0.976221061126821,"d":true,"m":"None","ev":-0.003433077260547858,"L":{"f":0,"t":0.7674226676044585,"d":true,"m":"None","ev":0.013359959748035591,"L":{"l":0.022981361905656892,"ev":0.022981361905656892},"R":{"l":0.005123261544514636,"ev":0.005123261544514636}},"R":{"f":11,"t":1.1958178832842334,"d":true,"m":"None","ev":-0.007795872456237309,"L":{"l":-0.01256062536301731,"ev":-0.01256062536301731},"R":{"l":0.0047215610984779515,"ev":0.0047215610984779515}}},{"f":4,"t":5.163525212425079,"d":true,"m":"None","ev":0.0012820100902528342,"L":{"f":2,"t":0.329122788355849,"d":true,"m":"None","ev":-0.012405104765281966,"L":{"l":-0.0014890266533981766,"ev":-0.0014890266533981766},"R":{"l":-0.032893563821671794,"ev":-0.032893563821671794}},"R":{"f":11,"t":1.2592018975435348,"d":true,"m":"None","ev":0.006826270232210313,"L":{"l":0.0014157220591449829,"ev":0.0014157220591449829},"R":{"l":0.024101637496447538,"ev":0.024101637496447538}}},{"f":4,"t":11.871004239483844,"d":true,"m":"None","ev":-0.000595409784566448,"L":{"f":9,"t":0.05448227485880277,"d":true,"m":"None","ev":-0.007004186591151893,"L":{"l":0.00804267427164998,"ev":0.00804267427164998},"R":{"l":-0.011373711061062162,"ev":-0.011373711061062162}},"R":{"f":6,"t":1.4971933247036529,"d":true,"m":"None","ev":0.013225032685328353,"L":{"l":0.031217338001723,"ev":0.031217338001723},"R":{"l":0.003941918465092832,"ev":0.003941918465092832}}},{"f":4,"t":4.440077856019848,"d":true,"m":"None","ev":-1.591051268479606e-05,"L":{"f":3,"t":22.29354551127023,"d":true,"m":"None","ev":-0.014172245425642683,"L":{"l":0.0,"ev":0.0},"R":{"l":-0.039819770835165864,"ev":-0.039819770835165864}},"R":{"f":5,"t":0.15671464472020685,"d":true,"m":"None","ev":0.00472023604764981,"L":{"l":-0.01629219930984335,"ev":-0.01629219930984335},"R":{"l":0.008656124154930207,"ev":0.008656124154930207}}},{"f":4,"t":9.554826328018725,"d":true,"m":"None","ev":0.0007682958006360699,"L":{"f":0,"t":1.268152036553196,"d":true,"m":"None","ev":-0.008930613018015746,"L":{"l":0.004008699712410232,"ev":0.004008699712410232},"R":{"l":-0.019175023161040496,"ev":-0.019175023161040496}},"R":{"f":5,"t":0.5190482526161547,"d":true,"m":"None","ev":0.013674287624361698,"L":{"l":-0.005513655810464771,"ev":-0.005513655810464771},"R":{"l":0.022183345184311712,"ev":0.022183345184311712}}},{"f":4,"t":11.951605226760483,"d":true,"m":"None","ev":-0.00038195216208511455,"L":{"f":0,"t":1.1300619353641859,"d":true,"m":"None","ev":-0.007090740912414123,"L":{"l":0.0069767074508337995,"ev":0.0069767074508337995},"R":{"l":-0.014132844893277865,"ev":-0.014132844893277865}},"R":{"f":11,"t":0.3365110410595415,"d":true,"m":"None","ev":0.01640348782374453,"L":{"l":0.0,"ev":0.0},"R":{"l":0.026496618541965434,"ev":0.026496618541965434}}},{"f":4,"t":7.009941275036561,"d":true,"m":"None","ev":-0.002741176800453757,"L":{"f":0,"t":1.273186168620976,"d":true,"m":"None","ev":-0.0131461778739561,"L":{"l":0.005820183940188976,"ev":0.005820183940188976},"R":{"l":-0.026781015997590994,"ev":-0.026781015997590994}},"R":{"f":5,"t":1.3621639285152993,"d":true,"m":"None","ev":0.004755940444264159,"L":{"l":0.009484500235767045,"ev":0.009484500235767045},"R":{"l":-0.012282379063653606,"ev":-0.012282379063653606}}},{"f":4,"t":5.163525212425079,"d":true,"m":"None","ev":-0.0030832459823037233,"L":{"f":0,"t":1.273186168620976,"d":true,"m":"None","ev":-0.0193372767006804,"L":{"l":0.0,"ev":0.0},"R":{"l":-0.03190896527366013,"ev":-0.03190896527366013}},"R":{"f":2,"t":0.48199494033408585,"d":true,"m":"None","ev":0.003539920873480281,"L":{"l":0.0001619175170568601,"ev":0.0001619175170568601},"R":{"l":0.024826457534078458,"ev":0.024826457534078458}}},{"f":2,"t":0.4904414456671614,"d":true,"m":"None","ev":0.0002906220419046322,"L":{"f":0,"t":1.1300619353641859,"d":true,"m":"None","ev":-0.002265242306508006,"L":{"l":0.008148156822482974,"ev":0.008148156822482974},"R":{"l":-0.007602267331499924,"ev":-0.007602267331499924}},"R":{"l":0.025160572512429293,"ev":0.025160572512429293}},{"f":4,"t":11.951605226760483,"d":true,"m":"None","ev":0.0007336680149894804,"L":{"f":4,"t":4.359442631478385,"d":true,"m":"None","ev":-0.005457337758017988,"L":{"l":-0.015499160669111521,"ev":-0.015499160669111521},"R":{"l":0.0,"ev":0.0}},"R":{"f":6,"t":1.4971933247036529,"d":true,"m":"None","ev":0.014369465689340727,"L":{"l":0.03395111690514526,"ev":0.03395111690514526},"R":{"l":0.004080348652020956,"ev":0.004080348652020956}}},{"f":7,"t":1.9824301464810647,"d":true,"m":"None","ev":0.0004160335117864092,"L":{"f":2,"t":0.35663841068674434,"d":true,"m":"None","ev":-0.003994985765284505,"L":{"l":0.0019916156060008744,"ev":0.0019916156060008744},"R":{"l":-0.01714377765003133,"ev":-0.01714377765003133}},"R":{"l":0.02101199119303748,"ev":0.02101199119303748}},{"f":4,"t":8.202743608380386,"d":true,"m":"None","ev":0.0027337116034142723,"L":{"f":2,"t":0.37922036361261435,"d":true,"m":"None","ev":-0.007784076742555643,"L":{"l":-0.0027887367195711713,"ev":-0.0027887367195711713},"R":{"l":-0.02677834646578286,"ev":-0.02677834646578286}},"R":{"f":5,"t":0.39089118316408095,"d":true,"m":"None","ev":0.012590349757164268,"L":{"l":-0.0049234966529942,"ev":-0.0049234966529942},"R":{"l":0.018003639222029036,"ev":0.018003639222029036}}},{"f":4,"t":5.163525212425079,"d":true,"m":"None","ev":2.383760984685399e-05,"L":{"f":3,"t":19.717429653955627,"d":true,"m":"None","ev":-0.014021768956955165,"L":{"l":-0.003576722336802133,"ev":-0.003576722336802133},"R":{"l":-0.026428688739406285,"ev":-0.026428688739406285}},"R":{"f":11,"t":0.22870279381344624,"d":true,"m":"None","ev":0.0054030028519905324,"L":{"l":-0.003863239261697678,"ev":-0.003863239261697678},"R":{"l":0.011062913641795206,"ev":0.011062913641795206}}},{"f":4,"t":6.841138596500145,"d":true,"m":"None","ev":0.0011084378356619917,"L":{"f":0,"t":1.2584935408095241,"d":true,"m":"None","ev":-0.011551721995935417,"L":{"l":0.0005702030097271361,"ev":0.0005702030097271361},"R":{"l":-0.019638117066089505,"ev":-0.019638117066089505}},"R":{"f":5,"t":0.33326369281573204,"d":true,"m":"None","ev":0.009643503130277483,"L":{"l":-0.008134744583680312,"ev":-0.008134744583680312},"R":{"l":0.015265054392863025,"ev":0.015265054392863025}}},{"f":4,"t":7.8498750342687,"d":true,"m":"None","ev":-0.00046736758034659413,"L":{"f":0,"t":1.2584935408095241,"d":true,"m":"None","ev":-0.013473958725525658,"L":{"l":0.000517486592808707,"ev":0.000517486592808707},"R":{"l":-0.022986746769137728,"ev":-0.022986746769137728}},"R":{"f":5,"t":0.33792374569316624,"d":true,"m":"None","ev":0.010292765745336791,"L":{"l":-0.0031939002307671068,"ev":-0.0031939002307671068},"R":{"l":0.014353910030508324,"ev":0.014353910030508324}}},{"f":7,"t":1.9824301464810647,"d":true,"m":"None","ev":-0.0011799989104773342,"L":{"f":2,"t":0.35663841068674434,"d":true,"m":"None","ev":-0.005100046909438739,"L":{"l":0.0031336677551703175,"ev":0.0031336677551703175},"R":{"l":-0.02338442784707374,"ev":-0.02338442784707374}},"R":{"l":0.016637310025335292,"ev":0.016637310025335292}},{"f":4,"t":6.3882552532443855,"d":true,"m":"None","ev":0.0021722284521567777,"L":{"f":6,"t":0.12847724700315785,"d":true,"m":"None","ev":-0.009750586334471584,"L":{"l":0.0035566013008953954,"ev":0.0035566013008953954},"R":{"l":-0.013619427165688184,"ev":-0.013619427165688184}},"R":{"f":3,"t":37.08188358015348,"d":true,"m":"None","ev":0.009742684377071589,"L":{"l":0.013220536045238363,"ev":0.013220536045238363},"R":{"l":-0.007511437538057606,"ev":-0.007511437538057606}}},{"f":7,"t":1.9824301464810647,"d":true,"m":"None","ev":0.00040803979195324166,"L":{"f":2,"t":0.35663841068674434,"d":true,"m":"None","ev":-0.0032480954110836314,"L":{"l":0.0023389265826808292,"ev":0.0023389265826808292},"R":{"l":-0.014897987913874302,"ev":-0.014897987913874302}},"R":{"l":0.017360854703973038,"ev":0.017360854703973038}},{"f":11,"t":1.1735612896755272,"d":true,"m":"None","ev":-0.0002793471813224013,"L":{"f":0,"t":0.976221061126821,"d":true,"m":"None","ev":-0.005541042022407266,"L":{"l":0.004321950621465804,"ev":0.004321950621465804},"R":{"l":-0.007989434832396123,"ev":-0.007989434832396123}},"R":{"f":7,"t":0.8520610423871121,"d":true,"m":"None","ev":0.013324043036867924,"L":{"l":0.004321950621465804,"ev":0.004321950621465804},"R":{"l":0.022690193329467263,"ev":0.022690193329467263}}},{"f":7,"t":1.9824301464810647,"d":true,"m":"None","ev":-0.0006405509832799425,"L":{"f":0,"t":0.976221061126821,"d":true,"m":"None","ev":-0.0041674084163637265,"L":{"l":0.009745286644774172,"ev":0.009745286644774172},"R":{"l":-0.00796326475452463,"ev":-0.00796326475452463}},"R":{"l":0.015751936418652537,"ev":0.015751936418652537}},{"f":0,"t":0.7541005497066954,"d":true,"m":"None","ev":-0.0018227627062509888,"L":{"l":0.017847894727207696,"ev":0.017847894727207696},"R":{"f":11,"t":1.304419795151887,"d":true,"m":"None","ev":-0.004121003985852833,"L":{"l":-0.007289080789074049,"ev":-0.007289080789074049},"R":{"l":0.007276898343258344,"ev":0.007276898343258344}}},{"f":4,"t":11.951605226760483,"d":true,"m":"None","ev":0.0009181765449744541,"L":{"f":5,"t":1.3621639285152993,"d":true,"m":"None","ev":-0.0031482136788677415,"L":{"l":0.0,"ev":0.0},"R":{"l":-0.023652378316389402,"ev":-0.023652378316389402}},"R":{"f":6,"t":1.4971933247036529,"d":true,"m":"None","ev":0.010113431875219235,"L":{"l":0.02578743544882181,"ev":0.02578743544882181},"R":{"l":0.0017009427183974496,"ev":0.0017009427183974496}}},{"f":5,"t":1.3621639285152993,"d":true,"m":"None","ev":8.426464796612916e-05,"L":{"f":4,"t":15.58990089497082,"d":true,"m":"None","ev":0.003450491040106183,"L":{"l":0.0,"ev":0.0},"R":{"l":0.02028911684922022,"ev":0.02028911684922022}},"R":{"l":-0.016622341289369395,"ev":-0.016622341289369395}},{"f":2,"t":0.4973568097275611,"d":true,"m":"None","ev":-0.0019391731694495807,"L":{"f":0,"t":0.962308791079873,"d":true,"m":"None","ev":-0.004914276636766941,"L":{"l":0.012549170406851398,"ev":0.012549170406851398},"R":{"l":-0.009806072220488281,"ev":-0.009806072220488281}},"R":{"l":0.02876364606186111,"ev":0.02876364606186111}},{"f":0,"t":0.7861431614661091,"d":true,"m":"None","ev":-0.0015495484032792273,"L":{"l":0.016203616305405354,"ev":0.016203616305405354},"R":{"f":11,"t":1.0570044071892701,"d":true,"m":"None","ev":-0.003826133242219612,"L":{"l":-0.00856563982386717,"ev":-0.00856563982386717},"R":{"l":0.006371925206640264,"ev":0.006371925206640264}}},{"f":7,"t":1.6351915488407702,"d":true,"m":"None","ev":-0.0009531108107767148,"L":{"f":2,"t":0.37064196974291647,"d":true,"m":"None","ev":-0.005271988869864863,"L":{"l":0.0,"ev":0.0},"R":{"l":-0.022010746134499805,"ev":-0.022010746134499805}},"R":{"f":5,"t":0.7978313564628868,"d":true,"m":"None","ev":0.010572598218521098,"L":{"l":0.0,"ev":0.0},"R":{"l":0.018439875352131485,"ev":0.018439875352131485}}},{"f":0,"t":0.7674226676044585,"d":true,"m":"None","ev":-0.0010058196745929666,"L":{"l":0.020672874293102085,"ev":0.020672874293102085},"R":{"f":5,"t":0.09420251782442278,"d":true,"m":"None","ev":-0.003463735706884894,"L":{"l":-0.029237871331197502,"ev":-0.029237871331197502},"R":{"l":-0.0005730083782097204,"ev":-0.0005730083782097204}}},{"f":4,"t":4.051582026000372,"d":true,"m":"None","ev":-0.00032567116332777386,"L":{"f":7,"t":0.36524244054560356,"d":true,"m":"None","ev":-0.010011261767202143,"L":{"l":0.0033735291783043688,"ev":0.0033735291783043688},"R":{"l":-0.03126051274528819,"ev":-0.03126051274528819}},"R":{"f":5,"t":1.4230584068189434,"d":true,"m":"None","ev":0.0026099406651870064,"L":{"l":0.005728864128975904,"ev":0.005728864128975904},"R":{"l":-0.012908128554487006,"ev":-0.012908128554487006}}},{"f":7,"t":1.9824301464810647,"d":true,"m":"None","ev":0.0018096987452712926,"L":{"f":2,"t":0.35663841068674434,"d":true,"m":"None","ev":-0.0009112545423164334,"L":{"l":0.00351525144604265,"ev":0.00351525144604265},"R":{"l":-0.010882875976245163,"ev":-0.010882875976245163}},"R":{"l":0.015347794730227965,"ev":0.015347794730227965}},{"f":7,"t":1.9824301464810647,"d":true,"m":"None","ev":0.0008238563880526792,"L":{"f":5,"t":1.3621639285152993,"d":true,"m":"None","ev":-0.0024429155261203586,"L":{"l":0.0011493484331005666,"ev":0.0011493484331005666},"R":{"l":-0.0220946466893076,"ev":-0.0220946466893076}},"R":{"l":0.018121110520605874,"ev":0.018121110520605874}},{"f":5,"t":0.09420251782442278,"d":true,"m":"None","ev":0.0005447144793373895,"L":{"l":-0.020164516354056465,"ev":-0.020164516354056465},"R":{"f":7,"t":1.9824301464810647,"d":true,"m":"None","ev":0.003370758626367445,"L":{"l":0.0,"ev":0.0},"R":{"l":0.019980336415812403,"ev":0.019980336415812403}}},{"f":5,"t":0.09420251782442278,"d":true,"m":"None","ev":0.002750069436197001,"L":{"l":-0.018647657569380766,"ev":-0.018647657569380766},"R":{"f":4,"t":5.247076214955617,"d":true,"m":"None","ev":0.005560608151851249,"L":{"l":-0.00566219034028296,"ev":-0.00566219034028296},"R":{"l":0.010404290631562273,"ev":0.010404290631562273}}},{"f":6,"t":2.293319340671491,"d":true,"m":"None","ev":0.001031312814004472,"L":{"f":4,"t":15.510647060015446,"d":true,"m":"None","ev":0.003137523424328843,"L":{"l":0.0,"ev":0.0},"R":{"l":0.030186272997868573,"ev":0.030186272997868573}},"R":{"l":-0.019432397517578824,"ev":-0.019432397517578824}},{"f":2,"t":0.48525394902981384,"d":true,"m":"None","ev":-0.0003747698233499537,"L":{"f":2,"t":0.35663841068674434,"d":true,"m":"None","ev":-0.0027799367149871686,"L":{"l":0.0015176510995508076,"ev":0.0015176510995508076},"R":{"l":-0.011049607438919624,"ev":-0.011049607438919624}},"R":{"l":0.024484790448875155,"ev":0.024484790448875155}},{"f":2,"t":0.48525394902981384,"d":true,"m":"None","ev":0.0028767470484633425,"L":{"f":10,"t":-1.2791970156687982,"d":true,"m":"None","ev":0.0006664670804745626,"L":{"l":-0.007841148062773647,"ev":-0.007841148062773647},"R":{"l":0.004658837317794449,"ev":0.004658837317794449}},"R":{"l":0.026083257778574752,"ev":0.026083257778574752}},{"f":4,"t":5.163525212425079,"d":true,"m":"None","ev":0.000665121858224259,"L":{"f":7,"t":0.4006999573493094,"d":true,"m":"None","ev":-0.01305545136163521,"L":{"l":0.00012027305505923612,"ev":0.00012027305505923612},"R":{"l":-0.032782277866205384,"ev":-0.032782277866205384}},"R":{"f":11,"t":0.1213300306793139,"d":true,"m":"None","ev":0.006491402361969696,"L":{"l":-0.004055727156499248,"ev":-0.004055727156499248},"R":{"l":0.011546933964787872,"ev":0.011546933964787872}}}]},"logisticRegression":{"cParam":0.15,"medians":[1.2791913638933043,0.4583333333333333,0.3118376749955696,21.111969637041646,7.922974580779144,0.6584843397781617,0.7135781443302898,0.8530231781640063,1.2682193926407148,0.3740383515758783,1.7047916517263042,0.47696547850470494],"means":[1.4271708857160785,0.4708103764921955,0.32214921208562325,23.291521613834814,9.170624957622195,0.7540423450434063,0.9051487849054934,0.9947083557630224,1.3212685359907994,0.45434410473881914,1.8629081200005506,0.36806808905062105],"stds":[0.6427385954232163,0.33741486867228226,0.09795367780179305,9.765659173814097,6.684474727724371,0.5597083462621281,0.7915051894772518,0.926675678281775,0.9242685551837477,0.4370537148892782,7.0546649540015265,1.0441108624531397],"weights":[-0.047435499063645234,0.029230030504071906,-0.03043731288558528,-0.14654274619032928,0.6526714743559021,0.07945702669856908,-0.41293890477460254,0.2191964116380423,0.004643554022859902,-0.12771310334252814,0.002492852063045486,0.0994596379886197],"intercept":0.24627918129226595},"generatedAt":1796645833640,"modelSha256":"b728cac3d2702cce35905192873c36c8cebb704d1506ac277c6e336687ce26b6","trainingSummary":{"sampleCount":1210,"positiveRatePct":58.84,"roundTripCostBps":10.0,"evalProtocol":"purged_5fold_embargo6h_plus_strict_past_walkforward","embargoHours":6,"totalPrimarySignals":1210,"micro5mAlignedSignals":1210,"purgedCountPerFold":[82,104,80,106,19],"oofMetrics":{"logisticRegression":{"rocAuc":0.4803,"brierScore":0.2604,"logLoss":0.7164},"lightgbm":{"rocAuc":0.5409,"brierScore":0.246,"logLoss":0.6853}},"walkForwardMetrics":{"oosSignals":787,"logisticRegression":{"rocAuc":0.5101,"brierScore":0.265},"lightgbm":{"rocAuc":0.5146,"brierScore":0.2512}}},"scopeNotice":"本模型针对 1h 顺势回踩三重障碍（TP1=0.80R平72%推保本+48h时间止损，扣10bps成本）离线训练，仅作二级开仓概率过滤与仓位参考，不替代前向影子账本核验或承诺实盘胜率。"};
  let activeModel=DEFAULT_MODEL;

  function isValidModel(m){
    if(!m||typeof m!=='object'||m.schemaVersion!==1)return false;
    if('featureSchemaVersion' in m&&m.featureSchemaVersion!==FEATURE_SCHEMA_VERSION)return false;
    if('featureSchemaSha' in m){
      if(typeof m.featureSchemaSha!=='string'||m.featureSchemaSha.toLowerCase()!==FEATURE_SCHEMA_SHA)return false;
    }
    if(!Array.isArray(m.features)||m.features.length!==CANONICAL_FEATURE_SCHEMA.length)return false;
    const seenKeys=new Set();
    for(let i=0;i<CANONICAL_FEATURE_SCHEMA.length;i++){
      const f=m.features[i];
      const exp=CANONICAL_FEATURE_SCHEMA[i];
      if(!f||typeof f!=='object'||f.index!==i||typeof f.key!=='string'||!f.key||typeof f.label!=='string')return false;
      /* 强语义校验：12 维特征顺序、key 名称、去重及可选单位/缺失规则必须与 CANONICAL_FEATURE_SCHEMA 逐项一致 */
      if(seenKeys.has(f.key)||f.key!==exp.key)return false;
      if('unit' in f&&f.unit!==exp.unit)return false;
      if('allowMissing' in f&&f.allowMissing!==exp.allowMissing)return false;
      if('version' in f&&f.version!==exp.version)return false;
      seenKeys.add(f.key);
    }
    const thr=m.thresholds;
    if(!thr||typeof thr!=='object')return false;
    if(!(fin(thr.vetoBelow)&&fin(thr.halfRiskBelow)&&fin(thr.boostAbove)&&fin(thr.highConvictionAbove)))return false;
    if(!(thr.vetoBelow>0&&thr.vetoBelow<=thr.halfRiskBelow&&thr.halfRiskBelow<=thr.boostAbove&&thr.boostAbove<=thr.highConvictionAbove&&thr.highConvictionAbove<1))return false;
    if(!m.lightgbm||!Array.isArray(m.lightgbm.trees)||m.lightgbm.trees.length===0||m.lightgbm.trees.length>512)return false;
    for(let i=0;i<m.lightgbm.trees.length;i++){
      if(!isValidTreeNode(m.lightgbm.trees[i],0))return false;
    }
    const lr=m.logisticRegression;
    if(!lr||typeof lr!=='object'||typeof lr.intercept!=='number'||!fin(lr.intercept))return false;
    for(const k of ['medians','means','stds','weights']){
      if(!Array.isArray(lr[k])||lr[k].length!==12)return false;
      for(let j=0;j<12;j++){
        if(typeof lr[k][j]!=='number'||!fin(lr[k][j]))return false;
        if(k==='stds'&&lr[k][j]<0)return false;
      }
    }
    return true;
  }

  function getActiveModel(overrideModel){
    if(overrideModel!==undefined)return isValidModel(overrideModel)?overrideModel:null;
    return isValidModel(activeModel)?activeModel:DEFAULT_MODEL;
  }

  function setActiveModel(nextModel){
    if(!isValidModel(nextModel))return false;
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
    if(val===null||val===undefined||!fin(val))return '缺失(原生NaN)';
    if(key==='atr_pct'||key==='ltf_cvd4_dir')return (key==='ltf_cvd4_dir'&&val>=0?'+':'')+val.toFixed(2)+'%';
    if(key==='adx14'||key==='rsi_dir')return (key==='rsi_dir'&&val>=0?'+':'')+val.toFixed(1);
    return (val>=0&&key!=='atr_rank72'&&key!=='vhf28'&&key!=='vp_max_dens'?'+':'')+val.toFixed(2);
  }

  /* 严格闭合 K 线解析器：
     1) 任何 closeTime >= nowMs 或 openTime + intervalMs > nowMs 的未收盘/未来柱一律剥离；
     2) 缺失或越界的成交额 q、成交笔数 trades、主动买额 tbq 严格保留 null，严禁补 0 伪造卖盘倾泻。 */
  function parseClosedBarsStrict(raw,intervalMs,nowMs){
    if(!Array.isArray(raw)||!raw.length)return [];
    const stepMs=fin(intervalMs)&&intervalMs>0?intervalMs:HOUR_MS;
    const refNow=fin(nowMs)?nowMs:Date.now();
    const byTs=new Map();
    for(const k of raw){
      if(!k)continue;
      const isArr=Array.isArray(k);
      const t=parseStrictNum(isArr?k[0]:k.t);
      const o=parseStrictNum(isArr?k[1]:k.o);
      const h=parseStrictNum(isArr?k[2]:k.h);
      const l=parseStrictNum(isArr?k[3]:k.l);
      const c=parseStrictNum(isArr?k[4]:k.c);
      const vParsed=parseStrictNum(isArr?k[5]:k.v);
      const v=(vParsed!==null&&vParsed>=0)?vParsed:null;
      if(!(t!==null&&o!==null&&h!==null&&l!==null&&c!==null&&o>0&&h>0&&l>0&&c>0&&h>=l))continue;
      const rawEnd=parseStrictNum(isArr?(k.length>6?k[6]:null):k.endT);
      const endT=(rawEnd!==null&&rawEnd>0)?rawEnd:(t+stepMs-1);
      if(endT>=refNow||t+stepMs>refNow)continue;

      const qParsed=parseStrictNum(isArr?(k.length>7?k[7]:null):k.q);
      const q=(qParsed!==null&&qParsed>=0)?qParsed:null;

      const trParsed=parseStrictNum(isArr?(k.length>8?k[8]:null):k.trades);
      const trades=(trParsed!==null&&trParsed>=0)?Math.round(trParsed):null;

      const tbqParsed=parseStrictNum(isArr?(k.length>10?k[10]:null):(k.tbq!==undefined?k.tbq:null));
      let tbq=null;
      if(q!==null&&tbqParsed!==null&&tbqParsed>=0&&tbqParsed<=q*1.000001+1e-6){
        tbq=Math.min(q,tbqParsed);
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
    if(!Array.isArray(closedBars)||closedBars.length<73)return {usable:false,reason:'insufficient_bars'};

    const stepMs=fin(opts.intervalMs)&&opts.intervalMs>0?opts.intervalMs:HOUR_MS;
    const targetIdx=opts.idx!=null?(opts.idx|0):(closedBars.length-1);
    if(targetIdx<72||targetIdx>=closedBars.length)return {usable:false,reason:'insufficient_bars'};

    /* 严格因果前缀切片：确保 targetIdx 之后的任何未来 K 线绝对无法进入任何指标计算 */
    const sub=targetIdx===closedBars.length-1?closedBars:closedBars.slice(0,targetIdx+1);
    for(let k=1;k<sub.length;k++){
      const prev=sub[k-1],cur=sub[k];
      if(!prev||!cur||!fin(prev.t)||!fin(cur.t)||cur.t-prev.t!==stepMs){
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
      const maxStaleMs=fin(opts.maxStaleMs)&&opts.maxStaleMs>0?opts.maxStaleMs:(stepMs*2+120000);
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

    /* O4：与离线训练合同严格一致——基础成交量 v 缺失时严禁经 q/price 近似回退，直接拒判并标未验证 */
    for(let k=0;k<sub.length;k++){
      const vk=sub[k].v;
      if(typeof vk!=='number'||!fin(vk)||vk<0){
        return {usable:false,reason:'missing_base_volume',missingBarAt:sub[k].t};
      }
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
      if(qk===null||qk===undefined||tbqk===null||tbqk===undefined||!fin(qk)||!fin(tbqk)||qk<0||tbqk<0||tbqk>qk*1.000001+1e-6){
        q4Ok=false;
        break;
      }
      q4Tot+=qk;
      d4Tot+=2.0*tbqk-qk;
    }
    if(q4Ok&&q4Tot>0.0){
      ltfCvd4Dir=sgn*d4Tot/q4Tot*100.0;
    }

    let m5FlowScore=null;
    let flow5mAsOf=null;
    const mf5=opts.flow5m;
    if(mf5&&mf5.usable===true&&fin(mf5.tail3DeltaPct)){
      let mf5Fresh=true;
      if(fin(opts.asOf)){
        if('asOf' in mf5){
          if(!fin(mf5.asOf)){
            mf5Fresh=false;
          }else{
            const mf5Lag=opts.asOf-mf5.asOf;
            const mf5MaxLag=(fin(mf5.intervalMs)&&mf5.intervalMs>0?mf5.intervalMs:FIVE_M_MS)*2+15000;
            if(mf5Lag<-5000||mf5Lag>mf5MaxLag)mf5Fresh=false;
          }
        }
      }
      if(mf5Fresh){
        const t3=Math.max(-25.0,Math.min(25.0,+mf5.tail3DeltaPct))/25.0;
        const bonus=mf5.trap?-1.2:(mf5.highConviction?0.8:((mf5.passiveAbsorption||mf5.deltaInflection)?0.35:0.0));
        m5FlowScore=t3+bonus;
        if(fin(mf5.asOf))flow5mAsOf=mf5.asOf;
      }
    }

    const vector=[
      atrPct,atrRank72,vhf28,adx14,rsiDir,emaSpreadAtr,
      distE20Atr,avwapDistAtr,vpMaxDens,vpVaPos,ltfCvd4Dir,m5FlowScore
    ];

    /* 核心价格/结构/AVWAP/筹码特征（0..9）任何一项非有限数，直接拒绝推理并标未验证 */
    for(let j=0;j<=9;j++){
      if(vector[j]===null||vector[j]===undefined||!fin(vector[j])){
        return {usable:false,reason:'incomplete_core_features',missingIndex:j};
      }
    }

    const missingKeys=[];
    if(!fin(ltfCvd4Dir))missingKeys.push('ltf_cvd4_dir');
    if(!fin(m5FlowScore))missingKeys.push('m5_flow_score');

    const mapObj={};
    for(let j=0;j<CANONICAL_FEATURE_SCHEMA.length;j++)mapObj[CANONICAL_FEATURE_SCHEMA[j].key]=vector[j];

    return {
      usable:true,
      side,
      asOf:lastEnd,
      barOpenAt:lastBar.t,
      flow5mAsOf,
      entry,
      tp1,
      atr:atrCur,
      featureSchemaSha:FEATURE_SCHEMA_SHA,
      partialFeatures:missingKeys.length>0,
      missingKeys,
      vector,
      values:mapObj
    };
  }

  /* 与 LightGBM C++ Booster 及 offline-validator.py:eval_serialized_lgb 达到 IEEE-754 1e-15 精度的树集推理与路径归因分解 */
  function evalLgbModel(lgbModel,xVec){
    if(!lgbModel||!Array.isArray(lgbModel.trees)||!Array.isArray(xVec))return null;
    const nFeat=xVec.length;
    const contribs=new Array(nFeat).fill(0.0);
    let baseMargin=0.0;
    let rawMargin=0.0;
    for(let ti=0;ti<lgbModel.trees.length;ti++){
      let nd=lgbModel.trees[ti];
      baseMargin+=+nd.ev;
      while(!('l' in nd)){
        const fIdx=nd.f;
        const val=xVec[fIdx];
        const isNan=(val===null||val===undefined||Number.isNaN(val)||!fin(val));
        const mt=nd.m;
        const dl=!!nd.d;
        const thr=+nd.t;
        let goLeft;
        if(isNan){
          if(mt==='NaN')goLeft=dl;
          else goLeft=(mt==='Zero')?dl:(0.0<=thr);
        }else{
          const vNum=+val;
          goLeft=(mt==='Zero'&&vNum===0.0)?dl:(vNum<=thr);
        }
        const nxt=goLeft?nd.L:nd.R;
        contribs[fIdx]+=(+nxt.ev)-(+nd.ev);
        nd=nxt;
      }
      rawMargin+=+nd.l;
    }
    const clamped=Math.max(-35.0,Math.min(35.0,rawMargin));
    const prob=1.0/(1.0+Math.exp(-clamped));
    return {prob,rawMargin,baseMargin,contribs};
  }

  /* 与 scikit-learn SimpleImputer(median)+StandardScaler+LogisticRegression 及 offline-validator.py:eval_serialized_lr 100% 同构 */
  function evalLrModel(lrModel,xVec){
    if(!lrModel||!Array.isArray(lrModel.weights)||!Array.isArray(xVec))return null;
    const nFeat=lrModel.weights.length;
    const contribs=new Array(nFeat).fill(0.0);
    const baseMargin=+lrModel.intercept;
    let logit=baseMargin;
    for(let j=0;j<nFeat;j++){
      const val=xVec[j];
      const isNan=(val===null||val===undefined||Number.isNaN(val)||!fin(val));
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
    const model=getActiveModel(opts.model);
    if(!model){
      return mkUnverified('invalid_model');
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

    const partial=!!featRes.partialFeatures||opts.microVerified===false;
    const crossTf=!!opts.isCrossTimeframe;
    const verified=!partial&&!crossTf;
    const pLgb=lgbRes.prob;
    const pLr=lrRes.prob;
    const pctLgb=Math.round(pLgb*100);
    const pctLr=Math.round(pLr*100);
    const thr=model.thresholds||{vetoBelow:0.42,halfRiskBelow:0.48,boostAbove:0.53,highConvictionAbove:0.56};

    if(!verified){
      const qReason=crossTf
        ?'cross_timeframe_15m'
        :(featRes.missingKeys&&featRes.missingKeys.length?('missing_'+featRes.missingKeys.join('_')):'micro_unverified');
      const badge=crossTf
        ?`🧠 LGB ${pctLgb}% (15m跨周期参考)`
        :`🧠 LGB ${pctLgb}% (缺流仅参考)`;
      const reason=crossTf
        ?`LightGBM 元标签跨周期参考 ${(pLgb*100).toFixed(1)}% (LR对照 ${(pLr*100).toFixed(1)}%，模型基于1h训练故15m不作硬否决)`
        :`LightGBM 元标签参考 ${(pLgb*100).toFixed(1)}% (订单流特征缺值保持原生NaN未补零，已禁用硬否决与升S)`;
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
        grade:crossTf?'cross_tf_ref':'partial_ref',
        badge,
        qualityReason:qReason,
        reason,
        topDrivers,
        allDrivers:drivers,
        lgb:lgbRes,
        lr:lrRes,
        features:featRes,
        evaluatedEntry:featRes.entry,
        evaluatedTp1:featRes.tp1,
        featureAsOf:featRes.asOf,
        flow5mAsOf:featRes.flow5mAsOf??null,
        modelSha256:model.modelSha256,
        featureSchemaSha:FEATURE_SCHEMA_SHA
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
      reason=`LightGBM 元标签胜算偏低 (${(pLgb*100).toFixed(1)}% < ${Math.round(thr.vetoBelow*100)}%，LR对照 ${(pLr*100).toFixed(1)}%)${topNeg?`，受「${topNeg.label}」拖累`:''}，已拦截尾部劣质单`;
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
      evaluatedEntry:featRes.entry,
      evaluatedTp1:featRes.tp1,
      featureAsOf:featRes.asOf,
      flow5mAsOf:featRes.flow5mAsOf??null,
      modelSha256:model.modelSha256,
      featureSchemaSha:FEATURE_SCHEMA_SHA
    };
  }

  function evaluateCandidate(closedBars,side,opts){
    const featRes=extractFeatures(closedBars,side,opts);
    return predictFromFeatures(featRes,opts);
  }

  /* ---------- 单币作战室 (#v-detail) 元标签特征贡献与 LR 对照面板 ---------- */
  const UI={cache:new Map(),side:null,reqId:0};

  function resolveApi(){
    if(root&&typeof root.API==='string'&&root.API)return root.API;
    try{if(typeof API==='string'&&API)return API}catch(e){}
    return DEFAULT_API;
  }

  function resolveJget(){
    if(root&&typeof root.jget==='function')return root.jget;
    if(typeof jget==='function')return jget;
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
    if(root&&root.S&&root.S.dt)return root.S;
    try{if(typeof S!=='undefined'&&S&&S.dt)return S}catch(e){}
    return null;
  }

  async function fetchSymbolMetaBundle(sym,opts){
    opts=opts||{};
    const apiBase=opts.api||resolveApi();
    const getter=opts.getter||resolveJget();
    const symEnc=encodeURIComponent(sym);
    let fetchErr=null,fetchErr5m=null;
    const [raw1h,raw5m]=await Promise.all([
      getter(`${apiBase}/fapi/v1/klines?symbol=${symEnc}&interval=1h&limit=160`,12000).catch(e=>{
        fetchErr=(e&&e.message)?String(e.message):String(e||'fetch_1h_failed');
        return null;
      }),
      getter(`${apiBase}/fapi/v1/klines?symbol=${symEnc}&interval=5m&limit=72`,12000).catch(e=>{
        fetchErr5m=(e&&e.message)?String(e.message):String(e||'fetch_5m_failed');
        return null;
      })
    ]);
    const nowMs=fin(opts.nowMs)?opts.nowMs:Date.now();
    const closed1h=parseClosedBarsStrict(raw1h,HOUR_MS,nowMs);
    const ofCore=resolveOrderFlow();
    const closed5m=ofCore?ofCore.parseClosedMicroKlines(raw5m,FIVE_M_MS,nowMs):parseClosedBarsStrict(raw5m,FIVE_M_MS,nowMs);
    return {sym,fetchedAt:nowMs,closed1h,closed5m,fetchErr,fetchErr5m,apiUsed:apiBase};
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

    /* 若当前决策中心已有该币同向实时候选计划，则复用其精确入场/TP1；否则采用离线训练一致的 1h 闭线标准三重障碍几何 */
    let planMatch=null;
    if(root&&root.DECIDE&&Array.isArray(root.DECIDE.plans)){
      planMatch=root.DECIDE.plans.find(p=>p&&p.sym===sym&&p.side===effSide&&root.DECIDE.style==='swing')||null;
    }

    const res=evaluateCandidate(bundle?bundle.closed1h:[],effSide,{
      intervalMs:HOUR_MS,
      entry:planMatch?planMatch.entry:undefined,
      tp1:planMatch?planMatch.tp1:undefined,
      flow5m:f5,
      microVerified:!!(f5&&f5.usable),
      asOf:refNow,
      expectedClosedEnd:exp1hEnd,
      isCrossTimeframe:false,
      context:'detail'
    });

    const model=getActiveModel();
    const trSum=model.trainingSummary||{};
    const oofLgb=trSum.oofMetrics&&trSum.oofMetrics.lightgbm?trSum.oofMetrics.lightgbm:{};
    const oofLr=trSum.oofMetrics&&trSum.oofMetrics.logisticRegression?trSum.oofMetrics.logisticRegression:{};
    const sideBtns=['long','short'].map(s=>`<button type="button" data-ml-side="${s}" class="${effSide===s?'on':''}">${s==='long'?'按做多评估':'按做空评估'}</button>`).join('');
    const shaShort=model.modelSha256?String(model.modelSha256).slice(0,12):'embedded';

    if(!res.usable){
      const errDetail=(bundle&&bundle.fetchErr&&(!bundle.closed1h||!bundle.closed1h.length))
        ?`1h K 线网络请求失败（<code>${esc(bundle.fetchErr)}</code>），并非标的 K 线不足；系统拒绝伪造概率评分。`
        :`1h 闭合窗口或核心特征未满足严格零前视校验（<code>${esc(res.qualityReason)}</code>），系统拒绝伪造概率评分。`;
      return `<div class="row" style="justify-content:space-between;margin-bottom:6px">`+
          `<div class="seg">${sideBtns}</div>`+
          `<span class="mut" style="font-size:11px">模型 SHA-256 <code>${esc(shaShort)}</code></span>`+
        `</div>`+
        `<div style="padding:10px 12px;border-radius:8px;border:1px solid rgba(245,158,11,.35);background:rgba(245,158,11,.08);font-size:12px">`+
          `<b style="color:#f59e0b">${esc(res.badge)}</b> · ${errDetail}`+
        `</div>`;
    }

    const pLgbPct=(res.probLgb*100).toFixed(1)+'%';
    const pLrPct=(res.probLr*100).toFixed(1)+'%';
    const diffPp=(res.probLgb-res.probLr)*100;
    const diffTxt=(diffPp>=0?'+':'')+diffPp.toFixed(1)+' pp';

    let actionLabel='1.0R 标准仓放行',bdr='rgba(148,163,184,.28)',bg='rgba(148,163,184,.07)',accent='var(--txt)';
    if(!res.verified){
      actionLabel='仅作参考（缺流不硬否决）';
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
      `</div>`+
      `<div class="row" style="gap:7px;align-items:stretch;flex-wrap:wrap;margin-bottom:8px">`+
        kpi('LightGBM 元标签胜算 P_lgb',esc(pLgbPct),`总 log-odds ${fmtSigned(res.lgb.rawMargin,3)} (先验 ${fmtSigned(res.lgb.baseMargin,3)})`,res.hardVeto?'down':(res.probLgb>=0.53?'up':''))+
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
        const pv=evaluateCandidate(bundle.closed1h,UI.side,{intervalMs:HOUR_MS,flow5m:f5,microVerified:!!(f5&&f5.usable),asOf:refNow,expectedClosedEnd:exp1hEnd});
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
      fold.open=false;
      fold.innerHTML='<summary>模型研究 · LGB 与 LR <span id="mlStamp">1h + 5m 闭线 · 待加载</span></summary><div id="mlBody" class="fold-body"></div>';
      anchor.parentNode.insertBefore(fold,anchor.nextSibling);
      fold.ontoggle=()=>{if(fold.open){const curS=resolveStateS();if(curS?.dt?.sym)renderDetailPanel(curS.dt.sym,false)}};
    }
    if(!fold.open){
      const tag=fold.querySelector('summary span');if(tag)tag.textContent=sym+' · 展开加载';
      return;
    }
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
        if(bundle&&bundle.fetchErr){
          if(stamp)stamp.textContent='1h 拉取失败';
          body.innerHTML=`<p class="mut">元标签 1h K线拉取失败（${esc(bundle.fetchErr)}），并非 K 线不足；请检查网络后刷新重试。</p>`;
        }else{
          body.innerHTML='<p class="mut">暂无足够的 1h 已收盘 K 线供元标签推理。</p>';
        }
        return;
      }
      UI.cache.set(sym,{t:Date.now(),bundle});
      while(UI.cache.size>60)UI.cache.delete(UI.cache.keys().next().value);
      const side=inferSide();
      const refNow=fin(bundle.fetchedAt)?bundle.fetchedAt:Date.now();
      const exp1hEnd=Math.floor(refNow/HOUR_MS)*HOUR_MS-1;
      const exp5mEnd=Math.floor(refNow/FIVE_M_MS)*FIVE_M_MS-1;
      const ofCore=resolveOrderFlow();
      const f5=ofCore?ofCore.analyzeWindow(bundle.closed5m,side,{intervalMs:FIVE_M_MS,baseCount:24,focusCount:12,asOf:refNow,expectedClosedEnd:exp5mEnd}):null;
      const preview=evaluateCandidate(bundle.closed1h,side,{
        intervalMs:HOUR_MS,flow5m:f5,microVerified:!!(f5&&f5.usable),asOf:refNow,expectedClosedEnd:exp1hEnd
      });
      if(stamp)stamp.textContent=`1h+5m 闭线 · ${preview.badge||'已就绪'} · ${new Date().toTimeString().slice(0,5)}`;
      body.innerHTML=buildDetailHtml(sym,bundle,side);
      bindPanelEvents(body,sym,bundle);
    }catch(e){
      if(myReq!==UI.reqId)return;
      body.innerHTML=`<p class="mut">元标签推理面板加载失败：${esc(e&&e.message||e)}</p>`;
    }
  }

  /* 浏览器端渐进式模型热同步：优先经统一 jget 拉取 data 分支（或同源）最新 meta-label-model.json，先验结构与 SHA-256 指纹再激活 */
  async function syncExternalModel(url){
    const targetUrl=url||'meta-label-model.json';
    try{
      let m=null;
      const getter=(root&&typeof root.jget==='function')?root.jget:(typeof jget==='function'?jget:null);
      if(getter){
        m=await getter(targetUrl,10000,{cache:'no-cache'});
      }else{
        if(typeof fetch!=='function')return false;
        const r=await fetch(targetUrl,{cache:'no-cache'});
        if(!r.ok)return false;
        m=await r.json();
      }
      if(!isValidModel(m))return false;
      if(!(await verifyModelSha256(m)))return false;
      return setActiveModel(m);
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
    FEATURE_SCHEMA_VERSION,
    CANONICAL_FEATURE_SCHEMA,
    FEATURE_SCHEMA_SHA,
    DEFAULT_MODEL,
    FEATURE_SPEC:DEFAULT_MODEL.features,
    sha256HexSync,
    computeModelSha256,
    isValidModel,
    verifyModelSha256,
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
