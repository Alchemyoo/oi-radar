/* 股票与传统金融合约终端（Binance TRADIFI_PERPETUAL）
 * 覆盖美股科技/半导体、杠杆与指数ETF、Pre-IPO独角兽、港韩亚太股、大宗商品与外汇永续合约。
 * 严格遵循客观数据口径：实时行情与费率基差来自 Binance fapi，持仓来自快照与实时接口，不做黑盒预测。 */
'use strict';
(function(root){
  /* 已知 245 个 Binance TRADIFI_PERPETUAL 合约集合（exchangeInfo 加载前即可秒级准确识别并隔离 CoinGecko 同名币碰撞） */
  const TRADFI_KNOWN=new Set([
    'AAOIUSDT','AAPLUSDT','ABBVUSDT','ACNUSDT','ADBEUSDT','AGPUUSDT','AKAMUSDT','ALABUSDT','AMCUSDT','AMDLUSDT',
    'AMDUSDT','AMGNUSDT','AMATUSDT','AMZNUSDT','ANETUSDT','ANTUSDT','APLDUSDT','APPUSDT','ARMUSDT','ARTYUSDT',
    'ASEUSDT','ASMLUSDT','ASTSUSDT','AVGOUSDT','AXTIUSDT','BABAUSDT','BACUSDT','BBXUSDT','BEUSDT','BITOUSDT','BMNRUSDT',
    'BNCUSDT','BOTUSDT','BRKBUSDT','BSPUSDT','BWETUSDT','BXUSDT','BYDUSDT','BZUSDT','CATUSDT','CBRSUSDT',
    'CCJUSDT','CEGUSDT','CIENUSDT','CLUSDT','COHRUSDT','COINUSDT','COPPERUSDT','COSTUSDT','CRCLUSDT','CRDOUSDT',
    'CRMLUSDT','CRMUSDT','CRWDUSDT','CRWVUSDT','CSCOUSDT','CSOPSAMSUNG2LUSDT','CSOPSKHYNIX2LUSDT','CVNAUSDT','CXMTUSDT','CYPHUSDT',
    'DDOGUSDT','DELLUSDT','DISUSDT','DJTUSDT','DKNGUSDT','DRAMUSDT','EBAYUSDT','EIDOUSDT','EQTUSDT','ETNUSDT',
    'EWJUSDT','EWTUSDT','EWYUSDT','EWZUSDT','EWZSUSDT','FLEXUSDT','FLNCUSDT','FOXCONNUSDT','FRHCUSDT','FWDIUSDT','GDXUSDT',
    'GEVUSDT','GIGADEVUSDT','GLWUSDT','GMEUSDT','GOOGLUSDT','GPROUSDT','GSUSDT','GTLBUSDT','HANMIUSDT','HDUSDT',
    'HIMSUSDT','HK0625USDT','HK0700USDT','HK0992USDT','HK1810USDT','HK1888USDT','HOODUSDT','HPEUSDT','HUTUSDT','HYUNDAIUSDT','IBITUSDT',
    'IBKRUSDT','IBMUSDT','IGVUSDT','INTCUSDT','INTWUSDT','IONQUSDT','IRENUSDT','IWMUSDT','JNJUSDT','JPMUSDT',
    'KLACUSDT','KODEX200USDT','KORUUSDT','KOUSDT','KSTRUSDT','KUAISHOUUSDT','LGELECTRONICSUSDT','LITEUSDT','LLYUSDT','LRCXUSDT',
    'LYTEUSDT','MARAUSDT','MCDUSDT','MDBUSDT','MDTUSDT','MEDIATEKUSDT','MEITUANUSDT','MELIUSDT','METAUSDT','MINIMAXUSDT','MOONSHOTUSDT',
    'MPUSDT','MRKUSDT','MRNAUSDT','MRVLUSDT','MSFTUSDT','MSTRUSDT','MSTUUSDT','MUUSDT','MUUUSDT','MVLLUSDT',
    'NATGASUSDT','NAVERUSDT','NBISUSDT','NETUSDT','NFLXUSDT','NIOUSDT','NKEUSDT','NOKUSDT','NOWUSDT','NUUSDT',
    'NVDAUSDT','NVDLUSDT','NVOUSDT','OKLOUSDT','ONDSUSDT','OPENAIUSDT','ORCLUSDT','OURAUSDT','OXYUSDT','PANWUSDT',
    'PATHUSDT','PAYPUSDT','PDDUSDT','PENGUSDT','PFEUSDT','PLTRUSDT','POPMARTUSDT','PREDICTUSDT','PYPLUSDT','QCOMUSDT','QNTXUSDT',
    'QQQUSDT','RAMUSDT','RDDTUSDT','RDWUSDT','RIVNUSDT','RKLBUSDT','RUMUSDT','SAMSUNGEMUSDT','SAMSUNGUSDT','SECZUSDT',
    'SHAZUSDT','SHOPUSDT','SKDDUSDT','SKHYNIXUSDT','SKHYUSDT','SKUUUSDT','SMCIUSDT','SMHUSDT','SMRUSDT','SNDKUSDT',
    'SNOWUSDT','SNPSUSDT','SNXXUSDT','SOFIUSDT','SONYUSDT','SOXLUSDT','SOXSUSDT','SOXXUSDT','SPCXUSDT','SPYUSDT',
    'SQQQUSDT','STMUSDT','STRCUSDT','STXXUSDT','TBTUSDT','TEAMUSDT','TEMUSDT','TENCENTUSDT','TERUSDT','TMFUSDT',
    'TQQQUSDT','TSLAUSDT','TSLLUSDT','TSMUSDT','TTWOUSDT','TWSTUSDT','TXNUSDT','TZAUSDT','UBERUSDT','UNHUSDT',
    'UNITREEUSDT','URNMUSDT','USARUSDT','USDBRLUSDT','USDEXUSDT','UVXYUSDT','VKTXUSDT','VRTUSDT','VSTUSDT','VUSDT',
    'WDCUSDT','WENUSDT','WMTUSDT','XAGUSDT','XAUUSDT','XBIUSDT','XIAOMIUSDT','XLEUSDT','XOMUSDT','XPDUSDT','XPTUSDT',
    'ZCSHUSDT','ZHIPUUSDT','ZHONGJIUSDT','ZMUSDT','ZSUSDT'
  ]);

  /* 标的中文简称与细分板块字典 */
  const META={
    NVDA:{n:'英伟达 NVIDIA',s:'semi',tv:'NASDAQ:NVDA'},AMD:{n:'超威半导体 AMD',s:'semi',tv:'NASDAQ:AMD'},
    TSM:{n:'台积电 TSMC',s:'semi',tv:'NYSE:TSM'},AVGO:{n:'博通 Broadcom',s:'semi',tv:'NASDAQ:AVGO'},
    MU:{n:'美光科技 Micron',s:'semi',tv:'NASDAQ:MU'},SNDK:{n:'闪迪 SanDisk',s:'semi',tv:'NASDAQ:SNDK'},
    SKHYNIX:{n:'SK海力士',s:'semi'},SKHY:{n:'SK海力士(BP)',s:'semi'},DRAM:{n:'存储芯片指数',s:'semi'},
    ASML:{n:'阿斯麦 ASML',s:'semi',tv:'NASDAQ:ASML'},ARM:{n:'ARM 控股',s:'semi',tv:'NASDAQ:ARM'},
    MRVL:{n:'迈威尔 Marvell',s:'semi',tv:'NASDAQ:MRVL'},SMCI:{n:'超微电脑 SMCI',s:'semi',tv:'NASDAQ:SMCI'},
    INTC:{n:'英特尔 Intel',s:'semi',tv:'NASDAQ:INTC'},QCOM:{n:'高通 Qualcomm',s:'semi',tv:'NASDAQ:QCOM'},
    AMAT:{n:'应用材料',s:'semi',tv:'NASDAQ:AMAT'},LRCX:{n:'泛林集团 Lam',s:'semi',tv:'NASDAQ:LRCX'},
    KLAC:{n:'科磊 KLA',s:'semi',tv:'NASDAQ:KLAC'},VRT:{n:'维谛技术 Vertiv',s:'semi',tv:'NYSE:VRT'},
    ANET:{n:'Arista 网络',s:'semi',tv:'NYSE:ANET'},CRWV:{n:'CoreWeave AI算力',s:'semi',tv:'NASDAQ:CRWV'},
    NBIS:{n:'Nebius AI云',s:'semi',tv:'NASDAQ:NBIS'},DELL:{n:'戴尔科技 Dell',s:'semi',tv:'NYSE:DELL'},
    WDC:{n:'西部数据 WDC',s:'semi',tv:'NASDAQ:WDC'},LITE:{n:'Lumentum 光通信',s:'semi',tv:'NASDAQ:LITE'},
    COHR:{n:'Coherent 光模块',s:'semi',tv:'NYSE:COHR'},AAOI:{n:'应用光电 AAOI',s:'semi',tv:'NASDAQ:AAOI'},
    ALAB:{n:'Astera Labs',s:'semi',tv:'NASDAQ:ALAB'},CRDO:{n:'Credo 高速互联',s:'semi',tv:'NASDAQ:CRDO'},
    SNPS:{n:'新思科技 Synopsys',s:'semi',tv:'NASDAQ:SNPS'},TER:{n:'泰瑞达 Teradyne',s:'semi',tv:'NASDAQ:TER'},
    TXN:{n:'德州仪器 TI',s:'semi',tv:'NASDAQ:TXN'},STM:{n:'意法半导体',s:'semi',tv:'NYSE:STM'},
    ASE:{n:'日月光投控 ASE',s:'semi'},MEDIATEK:{n:'联发科 MediaTek',s:'semi'},

    AAPL:{n:'苹果 Apple',s:'mag7',tv:'NASDAQ:AAPL'},MSFT:{n:'微软 Microsoft',s:'mag7',tv:'NASDAQ:MSFT'},
    GOOGL:{n:'谷歌 Alphabet',s:'mag7',tv:'NASDAQ:GOOGL'},AMZN:{n:'亚马逊 Amazon',s:'mag7',tv:'NASDAQ:AMZN'},
    META:{n:'Meta Platforms',s:'mag7',tv:'NASDAQ:META'},TSLA:{n:'特斯拉 Tesla',s:'mag7',tv:'NASDAQ:TSLA'},
    NFLX:{n:'奈飞 Netflix',s:'mag7',tv:'NASDAQ:NFLX'},ORCL:{n:'甲骨文 Oracle',s:'mag7',tv:'NYSE:ORCL'},
    PLTR:{n:'Palantir AI',s:'mag7',tv:'NASDAQ:PLTR'},CRM:{n:'Salesforce',s:'mag7',tv:'NYSE:CRM'},
    APP:{n:'AppLovin',s:'mag7',tv:'NASDAQ:APP'},PANW:{n:'Palo Alto 网安',s:'mag7',tv:'NASDAQ:PANW'},
    CRWD:{n:'CrowdStrike',s:'mag7',tv:'NASDAQ:CRWD'},SNOW:{n:'Snowflake',s:'mag7',tv:'NYSE:SNOW'},
    NOW:{n:'ServiceNow',s:'mag7',tv:'NYSE:NOW'},SHOP:{n:'Shopify',s:'mag7',tv:'NYSE:SHOP'},
    UBER:{n:'优步 Uber',s:'mag7',tv:'NYSE:UBER'},ADBE:{n:'Adobe',s:'mag7',tv:'NASDAQ:ADBE'},
    NET:{n:'Cloudflare',s:'mag7',tv:'NYSE:NET'},DDOG:{n:'Datadog',s:'mag7',tv:'NASDAQ:DDOG'},

    SPCX:{n:'SpaceX (未上市估值)',s:'preipo'},OPENAI:{n:'OpenAI (未上市估值)',s:'preipo'},
    UNITREE:{n:'宇树科技 Unitree',s:'preipo'},ZHIPU:{n:'智谱 AI',s:'preipo'},
    MINIMAX:{n:'MiniMax 稀宇科技',s:'preipo'},
    MOONSHOT:{n:'月之暗面 Kimi',s:'preipo'},CXMT:{n:'长鑫存储 CXMT',s:'preipo'},
    OURA:{n:'Oura 智能指环',s:'preipo'},KSTR:{n:'Kstar 独角兽',s:'preipo'},PREDICT:{n:'预测市场合约 Predict',s:'preipo'},

    SPY:{n:'标普500 ETF',s:'etf',tv:'AMEX:SPY'},QQQ:{n:'纳指100 ETF',s:'etf',tv:'NASDAQ:QQQ'},
    IWM:{n:'罗素2000 ETF',s:'etf',tv:'AMEX:IWM'},SOXL:{n:'3倍做多半导体 ETF',s:'etf',tv:'AMEX:SOXL'},
    SOXS:{n:'3倍做空半导体 ETF',s:'etf',tv:'AMEX:SOXS'},TQQQ:{n:'3倍做多纳指 ETF',s:'etf',tv:'NASDAQ:TQQQ'},
    SQQQ:{n:'3倍做空纳指 ETF',s:'etf',tv:'NASDAQ:SQQQ'},SMH:{n:'VanEck 半导体 ETF',s:'etf',tv:'NASDAQ:SMH'},
    SOXX:{n:'iShares 半导体 ETF',s:'etf',tv:'NASDAQ:SOXX'},NVDL:{n:'2倍做多英伟达 ETF',s:'etf',tv:'NASDAQ:NVDL'},
    TSLL:{n:'2倍做多特斯拉 ETF',s:'etf',tv:'NASDAQ:TSLL'},MSTU:{n:'2倍做多MSTR ETF',s:'etf'},
    AMDL:{n:'2倍做多AMD ETF',s:'etf'},MUU:{n:'2倍做多美光 ETF',s:'etf'},MVLL:{n:'2倍做多MRVL ETF',s:'etf'},
    SNXX:{n:'杠杆存储芯片 ETF',s:'etf'},KORU:{n:'3倍做多韩国 ETF',s:'etf',tv:'AMEX:KORU'},
    EWY:{n:'韩国 MSCI ETF',s:'etf',tv:'AMEX:EWY'},EWJ:{n:'日本 MSCI ETF',s:'etf',tv:'AMEX:EWJ'},
    EWZ:{n:'巴西 MSCI ETF',s:'etf',tv:'AMEX:EWZ'},UVXY:{n:'1.5倍恐慌指数 VIX',s:'etf',tv:'AMEX:UVXY'},
    TMF:{n:'3倍做多20年美债',s:'etf',tv:'AMEX:TMF'},TBT:{n:'2倍做空20年美债',s:'etf',tv:'AMEX:TBT'},
    GDX:{n:'黄金矿业 ETF',s:'etf',tv:'AMEX:GDX'},XLE:{n:'美股能源 ETF',s:'etf',tv:'AMEX:XLE'},
    XBI:{n:'生物科技 ETF',s:'etf',tv:'AMEX:XBI'},URNM:{n:'铀矿核能 ETF',s:'etf',tv:'AMEX:URNM'},
    IGV:{n:'北美软件 ETF',s:'etf',tv:'AMEX:IGV'},TZA:{n:'3倍做空小盘股',s:'etf',tv:'AMEX:TZA'},
    CSOPSKHYNIX2L:{n:'南方2倍做多海力士',s:'etf'},CSOPSAMSUNG2L:{n:'南方2倍做多三星',s:'etf'},
    KODEX200:{n:'韩国 KOSPI200 ETF',s:'etf'},

    MSTR:{n:'Strategy (微策略)',s:'crypto_eq',tv:'NASDAQ:MSTR'},COIN:{n:'Coinbase 交易所',s:'crypto_eq',tv:'NASDAQ:COIN'},
    CRCL:{n:'Circle (USDC发行方)',s:'crypto_eq',tv:'NYSE:CRCL'},HOOD:{n:'Robinhood 券商',s:'crypto_eq',tv:'NASDAQ:HOOD'},
    MARA:{n:'MARA 比特币矿企',s:'crypto_eq',tv:'NASDAQ:MARA'},IREN:{n:'IREN 算力矿企',s:'crypto_eq',tv:'NASDAQ:IREN'},
    HUT:{n:'Hut 8 矿企',s:'crypto_eq',tv:'NASDAQ:HUT'},IBIT:{n:'贝莱德比特币 ETF',s:'crypto_eq',tv:'NASDAQ:IBIT'},
    BITO:{n:'ProShares 比特币ETF',s:'crypto_eq',tv:'AMEX:BITO'},BMNR:{n:'Bitmine Immersion',s:'crypto_eq'},
    APLD:{n:'Applied Digital',s:'crypto_eq',tv:'NASDAQ:APLD'},

    BABA:{n:'阿里巴巴',s:'asia',tv:'NYSE:BABA'},PDD:{n:'拼多多 Temu',s:'asia',tv:'NASDAQ:PDD'},
    NIO:{n:'蔚来汽车',s:'asia',tv:'NYSE:NIO'},BYD:{n:'比亚迪股份',s:'asia'},
    HK0700:{n:'腾讯控股 (港)',s:'asia',tv:'HKEX:700'},TENCENT:{n:'腾讯 ADR',s:'asia'},
    HK1810:{n:'小米集团 (港)',s:'asia',tv:'HKEX:1810'},XIAOMI:{n:'小米集团 Xiaomi',s:'asia'},
    HK1888:{n:'建滔积层板 (港)',s:'asia',tv:'HKEX:1888'},HK0992:{n:'联想集团 (港)',s:'asia',tv:'HKEX:992'},
    FOXCONN:{n:'鸿海精密/富士康',s:'asia'},
    MEITUAN:{n:'美团 (港)',s:'asia'},KUAISHOU:{n:'快手 (港)',s:'asia'},POPMART:{n:'泡泡玛特',s:'asia'},
    ZHONGJI:{n:'中际旭创 (光模块)',s:'asia'},GIGADEV:{n:'兆易创新 (存储)',s:'asia'},
    SAMSUNG:{n:'三星电子',s:'asia'},SAMSUNGEM:{n:'三星电机',s:'asia'},HYUNDAI:{n:'现代汽车',s:'asia'},
    LGELECTRONICS:{n:'LG 电子',s:'asia'},NAVER:{n:'NAVER (韩)',s:'asia'},SONY:{n:'索尼集团 Sony',s:'asia',tv:'NYSE:SONY'},
    HANMI:{n:'韩美半导体',s:'asia'},

    XAU:{n:'现货黄金 Gold',s:'macro',tv:'OANDA:XAUUSD'},XAG:{n:'现货白银 Silver',s:'macro',tv:'OANDA:XAGUSD'},
    XPT:{n:'现货铂金 Platinum',s:'macro'},XPD:{n:'现货钯金 Palladium',s:'macro'},
    COPPER:{n:'高级铜 Copper',s:'macro'},CL:{n:'WTI 美原油',s:'macro',tv:'NYMEX:CL1!'},
    BZ:{n:'布伦特原油 Brent',s:'macro'},NATGAS:{n:'美国天然气',s:'macro'},
    USDBRL:{n:'美元/巴西雷亚尔',s:'macro'},USDEX:{n:'美元指数合约',s:'macro'},

    COST:{n:'好市多 Costco',s:'us_other',tv:'NASDAQ:COST'},LLY:{n:'礼来制药 Eli Lilly',s:'us_other',tv:'NYSE:LLY'},
    ANT:{n:'Anthropic (AI 正股)',s:'us_other',tv:'NASDAQ:ANT'},
    BRKB:{n:'伯克希尔哈撒韦 B',s:'us_other',tv:'NYSE:BRK.B'},JPM:{n:'摩根大通 JPMorgan',s:'us_other',tv:'NYSE:JPM'},
    GS:{n:'高盛集团 Goldman',s:'us_other',tv:'NYSE:GS'},V:{n:'Visa 维萨',s:'us_other',tv:'NYSE:V'},
    WMT:{n:'沃尔玛 Walmart',s:'us_other',tv:'NYSE:WMT'},UNH:{n:'联合健康 UNH',s:'us_other',tv:'NYSE:UNH'},
    CAT:{n:'卡特彼勒 Caterpillar',s:'us_other',tv:'NYSE:CAT'},GEV:{n:'GE Vernova 电力',s:'us_other',tv:'NYSE:GEV'},
    CEG:{n:'Constellation 核电',s:'us_other',tv:'NASDAQ:CEG'},VST:{n:'Vistra 电力',s:'us_other',tv:'NYSE:VST'},
    OKLO:{n:'Oklo 小型核反应堆',s:'us_other',tv:'NYSE:OKLO'},RKLB:{n:'Rocket Lab 火箭实验室',s:'us_other',tv:'NASDAQ:RKLB'},
    ASTS:{n:'AST 太空移动通信',s:'us_other',tv:'NASDAQ:ASTS'},IONQ:{n:'IonQ 量子计算',s:'us_other',tv:'NYSE:IONQ'},
    GME:{n:'游戏驿站 GameStop',s:'us_other',tv:'NYSE:GME'},AMC:{n:'AMC 院线',s:'us_other',tv:'NYSE:AMC'},
    DJT:{n:'特朗普媒体科技',s:'us_other',tv:'NASDAQ:DJT'},RDDT:{n:'Reddit 社区',s:'us_other',tv:'NYSE:RDDT'},
    HIMS:{n:'Hims & Hers 医疗',s:'us_other',tv:'NYSE:HIMS'},MRNA:{n:'Moderna 生物',s:'us_other',tv:'NASDAQ:MRNA'},
    NKE:{n:'耐克 Nike',s:'us_other',tv:'NYSE:NKE'},DIS:{n:'迪士尼 Disney',s:'us_other',tv:'NYSE:DIS'},
    MCD:{n:'麦当劳 McDonald',s:'us_other',tv:'NYSE:MCD'},KO:{n:'可口可乐 Coca-Cola',s:'us_other',tv:'NYSE:KO'},
    BAC:{n:'美国银行 BofA',s:'us_other',tv:'NYSE:BAC'},IBKR:{n:'盈透证券 IBKR',s:'us_other',tv:'NASDAQ:IBKR'},
    XOM:{n:'埃克森美孚',s:'us_other',tv:'NYSE:XOM'},OXY:{n:'西方石油 Occidental',s:'us_other',tv:'NYSE:OXY'},
    ETN:{n:'伊顿电气 Eaton',s:'us_other',tv:'NYSE:ETN'},TTWO:{n:'Take-Two (GTA6)',s:'us_other',tv:'NASDAQ:TTWO'}
  };

  const SECTORS=[
    ['all','全部标的'],
    ['semi','🔥 AI与半导体'],
    ['mag7','🏛 科技巨头'],
    ['etf','📊 指数与杠杆ETF'],
    ['preipo','🦄 Pre-IPO独角兽'],
    ['crypto_eq','🪙 加密概念股'],
    ['asia','🌏 港韩中概亚太'],
    ['macro','🛢 商品黄金外汇'],
    ['us_other','🇺🇸 美股精选']
  ];
  const SECTOR_LABEL=Object.fromEntries(SECTORS);

  const STOCK={
    rows:[],loading:false,err:null,q:'',sector:'all',preset:'all',
    sort:'vol',dir:-1,bench:'SPYUSDT',snapT:0,liveAt:0,timer:null,dynamicSet:new Set(),
    gexSym:'NVDAUSDT',gexOpen:true,userPickedGex:false
  };

  /* ---------- 全局期权 GEX / CallWall / PutWall / HVL 状态中心（股票+加密共用，支持 Deribit 浏览器直连刷新） ---------- */
  const GEX={map:new Map(),list:[],updatedAt:0,fetchedAt:0,lastAutoLiveAt:0,source:'',loading:null,liveBusy:false};
  const GEX_ALIAS={NVDLUSDT:'NVDAUSDT',TSLLUSDT:'TSLAUSDT',MUUUSDT:'MUUSDT',AMDLUSDT:'AMDUSDT',MSTUUSDT:'MSTRUSDT',MVLLUSDT:'MRVLUSDT'};

  async function gexLoadQuiet(force){
    if(!force&&GEX.list.length&&Date.now()-GEX.fetchedAt<1800000)return GEX;
    if(GEX.loading)return GEX.loading;
    GEX.loading=(async()=>{
      try{
        const d=await jget('gex-snapshot.json?t='+Math.floor(Date.now()/300000),10000);
        if(d&&Array.isArray(d.symbols)){
          GEX.map.clear();
          const sourceTime=Number.isFinite(+d.updatedAt)&&+d.updatedAt>0?+d.updatedAt:0;
          for(const s of d.symbols){
            if(s?.sym){
              const symTime=(s.updatedAt!==undefined&&s.updatedAt!==null&&Number.isFinite(+s.updatedAt)&&+s.updatedAt>=0)?+s.updatedAt:sourceTime;
              GEX.map.set(s.sym,{...s,updatedAt:symTime});
            }
          }
          GEX.list=[...GEX.map.values()];
          GEX.updatedAt=sourceTime;
          GEX.source=d.source||'';
          GEX.fetchedAt=Date.now();
        }
      }catch(e){}
      finally{GEX.loading=null}
      return GEX;
    })();
    return GEX.loading;
  }

  function gexOf(sym){
    const s=String(sym||'').toUpperCase();
    const direct=GEX.map.get(s);
    if(direct)return direct;
    const al=GEX_ALIAS[s];
    if(al&&GEX.map.get(al))return {...GEX.map.get(al),aliasOf:al};
    return null;
  }

  const GEX_EXPIRY_ENUM=Object.freeze(['0','1','w1','M1','ALL']);
  const GEX_GROUP_ENUM=Object.freeze(['p','c','oi','gex','dex']);
  const NAS100_QQQ_SCALE=41.13;

  function computeGexScale(opts){
    opts=opts||{};
    const isCurated=opts.match==='curated'||opts.curated===true;
    const underlying=String(opts.underlying||'').toUpperCase();
    const uwSym=String(opts.uwSymbol||opts.uw_symbol||'').toUpperCase();
    if(isCurated&&(!(opts.scopeSpot>0)||!(opts.gexSpot>0)))return {supported:false,scale:1,reason:'无法获取标的现价，暂不绘制关键位'};
    if(isCurated&&underlying==='NAS100'&&uwSym==='QQQ')return {supported:true,scale:NAS100_QQQ_SCALE};
    if(opts.scopeSpot>0&&opts.gexSpot>0)return {supported:true,scale:opts.scopeSpot/opts.gexSpot};
    return {supported:true,scale:1};
  }

  function scaleGexMetrics(row,scale){
    const sc=(typeof scale==='number'&&Number.isFinite(scale)&&scale>0)?scale:1;
    const gexNum=v=>(typeof v==='number'&&Number.isFinite(v))?(v*sc*sc*0.01):null;
    const dexNum=v=>(typeof v==='number'&&Number.isFinite(v))?(v*sc):null;
    const oiNum=v=>(typeof v==='number'&&Number.isFinite(v))?v:null;
    return {
      net_gex:gexNum(row?.net_gex??row?.netGex),
      abs_gex:gexNum(row?.abs_gex??row?.absGex),
      net_dex:dexNum(row?.net_dex??row?.netDex),
      net_oi:oiNum(row?.net_oi??row?.netOi),
      call_oi:oiNum(row?.call_oi??row?.callOi),
      put_oi:oiNum(row?.put_oi??row?.putOi)
    };
  }

  function gexMainExpUtcMs(row){
    const exp=String(row?.mainExp||'');
    const m=/^(\d{4})-(\d{2})-(\d{2})$/.exec(exp);
    if(!m)return null;
    const y=+m[1],mo=+m[2]-1,d=+m[3];
    const isCrypto=String(row?.src||'').includes('Deribit')||/^(BTC|ETH|SOL|XRP|BNB|DOGE)USDT$/i.test(String(row?.sym||''));
    /* G2：Deribit 加密期权固定 08:00 UTC 交割到期；美股/ETF 期权按 21:00 UTC 截断 */
    return Date.UTC(y,mo,d,isCrypto?8:21,0,0);
  }

  function gexFreshOf(sym,maxAgeMs=6*3600000,now=Date.now()){
    const row=gexOf(sym);
    const time=Number(row?.updatedAt);
    if(!(row&&!row.aliasOf&&Number.isFinite(time)&&time>0&&time<=now+60000&&now-time<=maxAgeMs))return null;
    const expMs=gexMainExpUtcMs(row);
    if(expMs!==null&&expMs<=now)return null;
    return row;
  }

  function gexSliceOf(sym,expiry='ALL',maxAgeMs=6*3600000,now=Date.now()){
    const row=gexFreshOf(sym,maxAgeMs,now);
    if(!row)return null;
    if(!GEX_EXPIRY_ENUM.includes(expiry))return null;
    const slice=row.byExpiry?.[expiry];
    if(!slice)return expiry==='ALL'?{...row,expiry:'ALL'}:null;
    if(expiry!=='ALL'){
      const end=gexMainExpUtcMs({...row,mainExp:slice.expiryLabel||slice.mainExp});
      if(end===null||end<=now)return null;
    }
    return {...row,...slice,expiry};
  }

  /* 浏览器直连 Deribit CORS 实时刷新 BTC/ETH/SOL/XRP 期权 GEX（含 5 主位、多到期切片与次级梯队） */
  function _bsGammaDelta(spot,k,tYrs,iv,isCall){
    if(!(spot>0&&k>0&&tYrs>0&&iv>0))return [0,0];
    const ivc=Math.max(0.05,Math.min(4.0,iv)),tEff=Math.max(1/365,tYrs),sq=Math.sqrt(tEff);
    const d1=(Math.log(spot/k)+(0.042+0.5*ivc*ivc)*tEff)/(ivc*sq);
    const pdf=Math.exp(-0.5*d1*d1)/Math.sqrt(2*Math.PI);
    const a=Math.abs(d1),t=1/(1+0.2316419*a);
    const cdf1=1-pdf*t*(0.31938153+t*(-0.356563782+t*(1.781477937+t*(-1.821255978+t*1.330274429))));
    const cdf=d1>=0?cdf1:(1-cdf1);
    return [pdf/(spot*ivc*sq),isCall?cdf:(cdf-1)];
  }

  function selectGexExpiryContracts(contracts,expiry='ALL',nowMs=Date.now()){
    const empty={picked:[],expiryLabel:null};
    if(!Array.isArray(contracts)||!GEX_EXPIRY_ENUM.includes(expiry))return empty;
    const valid=contracts.filter(c=>Date.parse(c.exp+'T08:00:00Z')>nowMs);
    const exps=[...new Set(valid.map(c=>c.exp))].sort();
    if(expiry==='ALL')return {picked:valid,expiryLabel:'ALL'};
    let target=exps[expiry==='1'?1:0];
    // 单一到期日：取窗口内最远的一档。稀疏链明确显示实际日期。
    if(expiry==='w1'||expiry==='M1'){
      const end=nowMs+(expiry==='w1'?7:30)*86400000;
      target=exps.filter(e=>Date.parse(e+'T08:00:00Z')<=end).at(-1);
    }
    return target?{picked:valid.filter(c=>c.exp===target),expiryLabel:target}:empty;
  }

  /* 计算各到期日 ATM IV（%）及近/远端期限结构斜率（<0 为近端倒挂，>0 为正常升水） */
  function calcTermStructureIv(contracts,spot){
    const empty={atmIv:null,nearExp:null,nearIv:null,farExp:null,farIv:null,termSlopePct:null,termIv:[]};
    if(!Array.isArray(contracts)||!contracts.length||!(spot>0))return empty;
    const byExp=new Map();
    for(const c of contracts){
      if(!c||!c.exp||!(c.iv>0.03&&c.iv<=5.0)||!(c.k>0))continue;
      if(c.k<spot*0.80||c.k>spot*1.25)continue;
      let arr=byExp.get(c.exp);
      if(!arr){arr=[];byExp.set(c.exp,arr)}
      arr.push(c);
    }
    const termIv=[];
    for(const exp of [...byExp.keys()].sort()){
      const list=byExp.get(exp);
      let minDist=Infinity;
      for(const c of list){const d=Math.abs(c.k-spot);if(d<minDist)minDist=d}
      const atms=list.filter(c=>Math.abs(c.k-spot)<=minDist+1e-9);
      if(!atms.length)continue;
      const avgIv=atms.reduce((a,c)=>a+c.iv,0)/atms.length;
      const dte=Number.isFinite(atms[0].dte)?atms[0].dte:(Number.isFinite(atms[0].tYrs)?atms[0].tYrs*365:0);
      termIv.push({exp,dte:+Math.max(0,dte).toFixed(1),atmIv:+(avgIv*100).toFixed(1)});
    }
    if(!termIv.length)return empty;
    const atmNode=termIv.find(x=>x.dte>=0.5)||termIv[0];
    const nearNode=termIv[0];
    const farCands=termIv.filter(x=>x.dte>=nearNode.dte+5);
    let farNode=null;
    if(farCands.length){
      const midRange=farCands.filter(x=>x.dte>=14&&x.dte<=90);
      const pool=midRange.length?midRange:farCands;
      farNode=pool.reduce((a,b)=>Math.abs(b.dte-30)<Math.abs(a.dte-30)?b:a);
    }else{
      const alt=termIv.filter(x=>x.dte>nearNode.dte+1.5);
      if(alt.length)farNode=alt[alt.length-1];
    }
    const termSlopePct=(nearNode&&farNode&&nearNode.atmIv>0)?+((farNode.atmIv/nearNode.atmIv-1)*100).toFixed(1):null;
    return {
      atmIv:atmNode.atmIv,
      nearExp:nearNode.exp,
      nearIv:nearNode.atmIv,
      farExp:farNode?farNode.exp:null,
      farIv:farNode?farNode.atmIv:null,
      termSlopePct,
      termIv:termIv.slice(0,8)
    };
  }

  function aggregateGexSlice(contracts,spot,sym,expiryKey,expiryLabel,nowMs,termRef){
    if(!contracts.length||!(spot>0))return null;
    /* sMap row: [callOi, putOi, netGex$, callGex$, putGex$, absGex$, netDex$] */
    const sMap=new Map(),eMap=new Map();
    for(const c of contracts){
      const k=c.k,oi=c.oi,gex=oi*c.gam*spot*spot*0.01,sg=c.isCall?gex:-gex;
      const dex=oi*c.delta*spot*(c.isCall?1:-1);
      const cur=sMap.get(k)||[0,0,0,0,0,0,0];
      cur[5]+=gex;cur[6]+=dex;
      if(c.isCall){cur[0]+=oi;cur[2]+=sg;cur[3]+=gex}else{cur[1]+=oi;cur[2]+=sg;cur[4]+=gex}
      sMap.set(k,cur);
      let em=eMap.get(c.exp);
      if(!em){em={c:0,p:0,koi:new Map(),kcg:new Map(),kpg:new Map()};eMap.set(c.exp,em)}
      const kp=em.koi.get(k)||[0,0];
      if(c.isCall){em.c+=oi;kp[0]+=oi;em.kcg.set(k,(em.kcg.get(k)||0)+gex)}
      else{em.p+=oi;kp[1]+=oi;em.kpg.set(k,(em.kpg.get(k)||0)+gex)}
      em.koi.set(k,kp);
    }
    const allKs=[...sMap.keys()].filter(k=>k>=spot*0.55&&k<=spot*1.65);
    if(!allKs.length)return null;
    const cwKs=allKs.filter(k=>k>=spot*0.98),pwKs=allKs.filter(k=>k<=spot*1.02);
    const cw=(cwKs.length?cwKs:allKs).reduce((a,b)=>(sMap.get(b)[3]*1e-6+sMap.get(b)[0]*1e-3)>(sMap.get(a)[3]*1e-6+sMap.get(a)[0]*1e-3)?b:a);
    const pw=(pwKs.length?pwKs:allKs).reduce((a,b)=>(sMap.get(b)[4]*1e-6+sMap.get(b)[1]*1e-3)>(sMap.get(a)[4]*1e-6+sMap.get(a)[1]*1e-3)?b:a);
    const maxPosGex=allKs.reduce((a,b)=>sMap.get(b)[2]>sMap.get(a)[2]?b:a);
    const maxNegGex=allKs.reduce((a,b)=>sMap.get(b)[2]<sMap.get(a)[2]?b:a);
    let netGex=0,totC=0,totP=0;for(const v of sMap.values()){totC+=v[0];totP+=v[1];netGex+=v[2]}

    const act=contracts.slice().sort((a,b)=>b.oi-a.oi).slice(0,320);
    const gv=[];for(let gi=0;gi<31;gi++){const st=spot*0.65+(spot*0.70)*gi/30;let gs=0;for(const c of act){const [g]=_bsGammaDelta(st,c.k,c.tYrs,c.iv,c.isCall);gs+=(c.isCall?1:-1)*c.oi*g*st*st*0.01}gv.push([st,gs])}
    let hvl=null,bd=1e18;for(let gi=0;gi<gv.length-1;gi++){const [s1,g1]=gv[gi],[s2,g2]=gv[gi+1];if((g1<=0&&g2>=0)||(g1>=0&&g2<=0)){const dn=Math.abs(g1)+Math.abs(g2);const sx=dn>0?s1+(s2-s1)*Math.abs(g1)/dn:(s1+s2)/2;if(Math.abs(sx-spot)<bd){bd=Math.abs(sx-spot);hvl=sx}}}

    const calcMp=(koiMap)=>{
      const allK=[...koiMap.keys()].sort((a,b)=>a-b);
      if(!allK.length)return null;
      let bestK=allK[0],bestLoss=Infinity;
      for(const ps of allK){
        let loss=0;
        for(const [kk,[co,po]] of koiMap.entries()){if(ps>kk)loss+=(ps-kk)*co;else if(ps<kk)loss+=(kk-ps)*po}
        if(loss<bestLoss){bestLoss=loss;bestK=ps}
      }
      return bestK;
    };
    const sortedExps=[...eMap.keys()].sort();
    const todayStr=new Date(nowMs).toISOString().slice(0,10);
    const nearExp=sortedExps.find(e=>e>todayStr)||sortedExps[0]||null;
    let c25=null,p25=null;
    if(nearExp){
      for(const c of contracts){
        if(c.exp!==nearExp||c.iv<=0.03)continue;
        if(c.isCall&&c.delta>=0.15&&c.delta<=0.38){const d=Math.abs(c.delta-0.25);if(!c25||d<c25[0])c25=[d,c.k,c.iv]}
        else if(!c.isCall&&c.delta>=-0.38&&c.delta<=-0.15){const d=Math.abs(Math.abs(c.delta)-0.25);if(!p25||d<p25[0])p25=[d,c.k,c.iv]}
      }
    }
    const rr25=(c25&&p25)?+((c25[2]-p25[2])*100).toFixed(1):null;
    const expsOut=[];
    for(const expS of sortedExps.slice(0,6)){
      const em=eMap.get(expS),totE=em.c+em.p;
      if(!(totE>0))continue;
      const eKeys=[...em.koi.keys()];
      expsOut.push([expS,+totE.toFixed(1),+em.c.toFixed(1),+em.p.toFixed(1),+(em.p/Math.max(1,em.c)).toFixed(2),calcMp(em.koi),
        eKeys.reduce((a,b)=>((em.kcg.get(b)||0)*1e-6+em.koi.get(b)[0]*1e-3)>((em.kcg.get(a)||0)*1e-6+em.koi.get(a)[0]*1e-3)?b:a),
        eKeys.reduce((a,b)=>((em.kpg.get(b)||0)*1e-6+em.koi.get(b)[1]*1e-3)>((em.kpg.get(a)||0)*1e-6+em.koi.get(a)[1]*1e-3)?b:a)
      ]);
    }
    const mainExpRow=expsOut.length?expsOut.reduce((a,b)=>b[1]>a[1]?b:a):null;
    const sks=[...sMap.keys()].filter(k=>k>=spot*0.55&&k<=spot*1.55).sort((a,b)=>Math.abs(a-spot)-Math.abs(b-spot)).slice(0,34).sort((a,b)=>a-b);

    /* 构建 Megaboard secondary 次级梯队 (gex/c/p/oi/dex) */
    const secRows=allKs.map(k=>{
      const v=sMap.get(k);
      return {strike:k,net_gex:v[2],abs_gex:v[5],net_dex:v[6],net_oi:(v[0]+v[1])*spot,call_oi:v[0],put_oi:v[1]};
    });
    const byAbs=secRows.slice().sort((a,b)=>Math.abs(b.net_gex)-Math.abs(a.net_gex));
    const byOi=secRows.slice().sort((a,b)=>b.net_oi-a.net_oi);
    const byDex=secRows.slice().sort((a,b)=>Math.abs(b.net_dex)-Math.abs(a.net_dex));
    const peakAbs=Math.abs(byAbs[0]?.net_gex)||1;
    const secondary=[],seenSec=new Set();
    const pushSec=(r,group,criterion)=>{
      if(!r)return;
      const key=`${group}|${r.strike}`;if(seenSec.has(key))return;seenSec.add(key);
      secondary.push({
        key,group,strike:r.strike,name:`${group.toUpperCase()} ${r.strike}`,criterion,
        weight:+Math.max(0,Math.min(100,Math.abs(r.net_gex)/peakAbs*100)).toFixed(2),
        net_gex:r.net_gex,abs_gex:r.abs_gex,net_dex:r.net_dex,net_oi:r.net_oi,call_oi:r.call_oi,put_oi:r.put_oi
      });
    };
    byAbs.slice(0,6).forEach(r=>pushSec(r,'gex','abs_net_gex_rank'));
    byAbs.filter(r=>r.net_gex>0).slice(1,7).forEach(r=>pushSec(r,'c','net_gex_positive_rank'));
    byAbs.filter(r=>r.net_gex<0).slice(1,7).forEach(r=>pushSec(r,'p','net_gex_negative_rank'));
    byOi.slice(0,4).forEach(r=>pushSec(r,'oi','net_oi_rank'));
    byDex.slice(0,4).forEach(r=>pushSec(r,'dex','abs_net_dex_rank'));

    const ivSlice=calcTermStructureIv(contracts,spot);
    const ivTerm=termRef||ivSlice;

    return {
      expiry:expiryKey,expiryLabel,
      spot:+spot.toFixed(4),netGex:+(netGex/1e6).toFixed(2),
      cw,pw,maxPosGex,maxNegGex,hvl:hvl?+hvl.toFixed(4):null,
      pcr:+(totP/Math.max(1,totC)).toFixed(2),
      rr25,buy25:p25?+p25[1].toFixed(4):null,sell25:c25?+c25[1].toFixed(4):null,
      atmIv:ivSlice.atmIv??ivTerm.atmIv??null,
      nearExp:ivTerm.nearExp||null,
      nearIv:ivTerm.nearIv??null,
      farExp:ivTerm.farExp||null,
      farIv:ivTerm.farIv??null,
      termSlopePct:ivTerm.termSlopePct??null,
      termIv:ivTerm.termIv||[],
      maxPain:mainExpRow?mainExpRow[5]:null,mainExp:mainExpRow?mainExpRow[0]:null,
      strikes:sks.map(k=>[k,+sMap.get(k)[0].toFixed(1),+sMap.get(k)[1].toFixed(1),+(sMap.get(k)[2]/1e6).toFixed(3)]),
      exps:expsOut,
      secondary
    };
  }

  function buildCryptoGexPackage(arr,pfx,sym,nowMs=Date.now()){
    if(!Array.isArray(arr))return null;
    const rows=arr.filter(x=>x.instrument_name?.startsWith(pfx+'-')&&x.open_interest>0);
    if(!rows.length)return null;
    const spot=+(rows[0].underlying_price||0);
    if(!(spot>0))return null;
    const mons={JAN:0,FEB:1,MAR:2,APR:3,MAY:4,JUN:5,JUL:6,AUG:7,SEP:8,OCT:9,NOV:10,DEC:11};
    const cs=[];
    for(const r of rows){
      const ps=r.instrument_name.split('-');if(ps.length<4)continue;
      const er=ps[ps.length-3],k=+String(ps[ps.length-2]).replace('d','.'),cp=ps[ps.length-1];
      const day=parseInt(er.slice(0,-5),10),mon=mons[er.slice(-5,-2).toUpperCase()],yr=2000+parseInt(er.slice(-2),10);
      if(!isFinite(k)||mon==null)continue;
      const expMs=Date.UTC(yr,mon,day,8,0,0);
      if(!Number.isFinite(expMs)||expMs<=nowMs)continue;
      const dteDays=(expMs-nowMs)/86400000;
      const tYrs=Math.max(0.25,dteDays)/365;
      if(tYrs>0.35)continue;
      const exp=new Date(expMs).toISOString().slice(0,10);
      const oi=+r.open_interest,iv=(+r.mark_iv||55)/100,isCall=(cp==='C');
      const [gam,delta]=_bsGammaDelta(spot,k,tYrs,iv,isCall);
      cs.push({exp,dte:dteDays,tYrs,k,isCall,oi,iv,gam,delta});
    }
    if(!cs.length)return null;
    const allTerm=calcTermStructureIv(cs,spot);
    const allSlice=aggregateGexSlice(cs,spot,sym,'ALL','ALL',nowMs,allTerm);
    if(!allSlice)return null;
    const byExpiry={ALL:allSlice};
    for(const expKey of ['0','1','w1','M1']){
      const {picked,expiryLabel}=selectGexExpiryContracts(cs,expKey,nowMs);
      const sl=aggregateGexSlice(picked,spot,sym,expKey,expiryLabel,nowMs,allTerm);
      if(sl)byExpiry[expKey]=sl;
    }
    return {
      sym,updatedAt:nowMs,src:'Deribit实时',contract:'gex-levels/v2',
      ...allSlice,
      byExpiry
    };
  }

  async function gexRefreshCryptoLive(silent){
    if(GEX.liveBusy)return;
    GEX.liveBusy=true;
    try{
      await gexLoadQuiet(false);
      const nowMs=Date.now();
      const [bR,eR,uR]=await Promise.all([
        jget('https://www.deribit.com/api/v2/public/get_book_summary_by_currency?currency=BTC&kind=option',12000).catch(()=>null),
        jget('https://www.deribit.com/api/v2/public/get_book_summary_by_currency?currency=ETH&kind=option',12000).catch(()=>null),
        jget('https://www.deribit.com/api/v2/public/get_book_summary_by_currency?currency=USDC&kind=option',12000).catch(()=>null)
      ]);
      const specs=[
        [bR?.result,'BTC','BTCUSDT'],
        [eR?.result,'ETH','ETHUSDT'],
        [uR?.result,'SOL_USDC','SOLUSDT'],
        [uR?.result,'XRP_USDC','XRPUSDT']
      ];
      let upd=0;
      for(const [arr,pfx,sym] of specs){
        const nextObj=buildCryptoGexPackage(arr,pfx,sym,nowMs);
        if(!nextObj)continue;
        GEX.map.set(sym,nextObj);upd++;
      }
      GEX.lastAutoLiveAt=nowMs;
      GEX.list=[...GEX.map.values()].sort((a,b)=>Math.abs(b.netGex)-Math.abs(a.netGex));
      if(upd>0){GEX.updatedAt=nowMs;if(!silent)toast(`已实时刷新 ${upd} 个加密期权 GEX / HVL 墙数据 (Deribit)`)}
    }catch(e){}
    finally{GEX.liveBusy=false;stockRender();if(typeof dtTacticalDraw==='function')dtTacticalDraw()}
  }

  /* 期权行权价走廊侧栏 HTML 生成器（单币作战室与期权看板共用，支持 GEX / OI 视图切换与 ATM IV/期限倒挂展示） */
  function renderCorridorHtml(gx,opts){
    opts=opts||{};
    const mode=opts.mode==='oi'?'oi':'gex';
    const isCrypto=!!(gx&&(String(gx.src||'').includes('Deribit')||/^(BTC|ETH|SOL|XRP)USDT$/i.test(String(gx.sym||''))));
    const fp=v=>typeof fPrice==='function'?fPrice(v):(Number.isFinite(v)?String(+v.toFixed(v>=100?2:4)):'—');
    const fc=v=>typeof fC==='function'?fC(v):String(Math.round(v||0));
    if(!gx||!Array.isArray(gx.strikes)||!gx.strikes.length){
      return `<div class="gex-corridor-empty mut">${esc(opts.emptyMsg||'当前标的暂无有效未到期期权链（美股/ETF 走定时快照，BTC/ETH/SOL/XRP 支持 Deribit 实时直连）')}</div>`;
    }
    const spot=gx.spot;
    const isPosG=gx.netGex>=0;
    const ivTxt=Number.isFinite(gx.atmIv)?gx.atmIv.toFixed(1)+'%':'—';
    const slope=Number.isFinite(gx.termSlopePct)?gx.termSlopePct:null;
    const slopeTxt=slope==null?'—':(slope<0?`近端倒挂 ${slope.toFixed(1)}%`:`正常升水 +${slope.toFixed(1)}%`);
    const slopeCls=slope==null?'mut':(slope<0?'down':'up');
    const slopeTip=(gx.nearExp&&gx.farExp&&Number.isFinite(gx.nearIv)&&Number.isFinite(gx.farIv))
      ?`近端 ${gx.nearExp} IV ${gx.nearIv.toFixed(1)}% vs 远端 ${gx.farExp} IV ${gx.farIv.toFixed(1)}%`
      :'近远期 ATM IV 期限斜率';
    const rrTxt=Number.isFinite(gx.rr25)?`${gx.rr25>=0?'+':''}${gx.rr25.toFixed(1)}%`:'—';

    /* 识别 C2 / P2 次级核心墙位 */
    const posStrikes=gx.strikes.filter(r=>r[3]>0&&r[0]!==gx.cw).sort((a,b)=>b[3]-a[3]);
    const negStrikes=gx.strikes.filter(r=>r[3]<0&&r[0]!==gx.pw).sort((a,b)=>a[3]-b[3]);
    const c2Strike=posStrikes[0]?posStrikes[0][0]:null;
    const p2Strike=negStrikes[0]?negStrikes[0][0]:null;

    /* 聚焦现价周围 16 档核心行权价，确保关键位必在列内 */
    const keySet=new Set([gx.cw,gx.pw,gx.hvl,gx.maxPain,gx.sell25,gx.buy25,c2Strike,p2Strike].filter(x=>Number.isFinite(x)&&x>0));
    const nearRows=gx.strikes.slice().sort((a,b)=>Math.abs(a[0]-spot)-Math.abs(b[0]-spot));
    const picked=[];
    const pickedKs=new Set();
    for(const r of gx.strikes){if(keySet.has(r[0])&&!pickedKs.has(r[0])){picked.push(r);pickedKs.add(r[0])}}
    for(const r of nearRows){if(picked.length>=16)break;if(!pickedKs.has(r[0])){picked.push(r);pickedKs.add(r[0])}}
    picked.sort((a,b)=>b[0]-a[0]);

    const maxGex=Math.max(...picked.map(r=>Math.abs(r[3])),0.01);
    const maxOi=Math.max(...picked.map(r=>r[1]+r[2]),1);
    const eq=(a,b)=>Number.isFinite(a)&&Number.isFinite(b)&&Math.abs(a-b)<=Math.max(1e-9,Math.abs(b)*1e-4);

    let insertedSpot=false;
    const spotLine=`<div class="gx-cor-spot"><span>◆ 现价基准 <b>${fp(spot)}</b></span><span class="${slopeCls}" title="${esc(slopeTip)}">${esc(slopeTxt)}</span></div>`;
    const rowsHtml=[];
    for(const r of picked){
      const [k,cOi,pOi,ng]=r;
      if(!insertedSpot&&k<spot){rowsHtml.push(spotLine);insertedSpot=true}
      const dist=(k/spot-1)*100;
      const distStr=`${dist>=0?'+':''}${dist.toFixed(1)}%`;
      const tags=[];
      if(eq(k,gx.cw))tags.push('<em class="gx-b cw">Call墙</em>');
      else if(eq(k,c2Strike))tags.push('<em class="gx-b c2">C2</em>');
      if(eq(k,gx.pw))tags.push('<em class="gx-b pw">Put墙</em>');
      else if(eq(k,p2Strike))tags.push('<em class="gx-b p2">P2</em>');
      if(eq(k,gx.hvl))tags.push('<em class="gx-b hvl">Zero Γ</em>');
      if(eq(k,gx.maxPain))tags.push('<em class="gx-b mp">MaxPain</em>');
      if(eq(k,gx.sell25))tags.push('<em class="gx-b d25">25D↑</em>');
      if(eq(k,gx.buy25))tags.push('<em class="gx-b d25">25D↓</em>');
      let barHtml='',valHtml='';
      if(mode==='gex'){
        const w=Math.min(100,Math.abs(ng)/maxGex*100);
        const cls=ng>=0?'pos':'neg';
        barHtml=`<span class="gx-bar"><i class="${cls}" style="width:${w.toFixed(1)}%"></i></span>`;
        valHtml=`<span class="gx-val ${ng>=0?'up':'down'}">${ng>=0?'+':''}${ng.toFixed(2)}M</span>`;
      }else{
        const tot=cOi+pOi;
        const wc=Math.min(100,cOi/maxOi*100),wp=Math.min(100,pOi/maxOi*100);
        barHtml=`<span class="gx-bar oi"><i class="pos" style="width:${wc.toFixed(1)}%"></i><i class="neg" style="width:${wp.toFixed(1)}%"></i></span>`;
        valHtml=`<span class="gx-val mut">${fc(tot)}</span>`;
      }
      rowsHtml.push(
        `<div class="gx-cor-row">`+
          `<span class="gx-dist">${distStr}</span>`+
          `<span class="gx-k">${fp(k)}${tags.join('')}</span>`+
          barHtml+valHtml+
        `</div>`
      );
    }
    if(!insertedSpot)rowsHtml.push(spotLine);

    const termStrip=(Array.isArray(gx.termIv)&&gx.termIv.length>=2)
      ?`<div class="gx-term-strip">`+gx.termIv.slice(0,5).map(t=>`<span>${esc(t.exp.slice(5))} (${t.dte}d) <b>${t.atmIv.toFixed(1)}%</b></span>`).join('')+`</div>`
      :'';

    return `<div class="gx-cor-wrap">`+
      `<div class="gx-cor-head">`+
        `<b>${esc((gx.sym||'').replace(/USDT$/,''))} 期权走廊 <small class="mut">${esc(gx.expiryLabel||gx.expiry||'ALL')}</small></b>`+
        `<div class="row" style="gap:4px">`+
          `<div class="seg gx-cor-mode"><button type="button" data-gxm="gex" class="${mode==='gex'?'on':''}">GEX</button><button type="button" data-gxm="oi" class="${mode==='oi'?'on':''}">OI</button></div>`+
          (isCrypto?`<button type="button" class="btn mini" data-gx-live="1" title="直连 Deribit 刷新实时期权链">↻</button>`:'')+
        `</div>`+
      `</div>`+
      `<div class="gx-cor-kpis">`+
        `<div><span>Net GEX</span><b class="${isPosG?'up':'down'}">${gx.netGex>=0?'+':''}${gx.netGex}M</b></div>`+
        `<div title="${esc(slopeTip)}"><span>ATM IV</span><b>${ivTxt}</b><small class="${slopeCls}">${esc(slopeTxt)}</small></div>`+
        `<div><span>25D RR</span><b class="${gx.rr25>0?'up':(gx.rr25<0?'down':'')}">${rrTxt}</b><small class="mut">P/C ${gx.pcr??'—'}</small></div>`+
      `</div>`+
      `<div class="gx-cor-list">${rowsHtml.join('')}</div>`+
      termStrip+
    `</div>`;
  }

  root.GexState={
    get raw(){return GEX},
    EXPIRY_ENUM:GEX_EXPIRY_ENUM,
    GROUP_ENUM:GEX_GROUP_ENUM,
    NAS100_QQQ_SCALE,
    loadQuiet:gexLoadQuiet,of:gexOf,freshOf:gexFreshOf,sliceOf:gexSliceOf,
    refreshCryptoLive:gexRefreshCryptoLive,
    computeGexScale,scaleGexMetrics,selectGexExpiryContracts,buildCryptoGexPackage,
    calcTermStructureIv,renderCorridorHtml
  };

  function isTradFiSymbol(sym){
    const s=String(sym||'').toUpperCase();
    if(TRADFI_KNOWN.has(s)||STOCK.dynamicSet.has(s))return true;
    if(typeof S!=='undefined'&&S.stockSet&&S.stockSet.has(s))return true;
    return false;
  }

  function registerTradFiSymbols(list){
    for(const s of (list||[]))if(s)STOCK.dynamicSet.add(String(s).toUpperCase());
  }

  function stockMetaOf(sym){
    const base=String(sym||'').toUpperCase().replace(/USDT$/,'');
    if(META[base])return {base,...META[base],sectorName:SECTOR_LABEL[META[base].s]||'美股精选'};
    let s='us_other';
    if(/^HK\d+/.test(base)||/SAMSUNG|HYUNDAI|KODEX|CSOP/.test(base))s='asia';
    else if(/^(XAU|XAG|XPT|XPD|CL|BZ|NATGAS|USD)/.test(base))s='macro';
    else if(/(2L|3L|ETF|QQQ|SPY|EW[A-Z]|SOX)/.test(base))s='etf';
    return {base,n:base,s,sectorName:SECTOR_LABEL[s]||'美股精选'};
  }

  /* NYSE / Nasdaq 法定休市日与 13:00 ET 提前半日收市规则（支持任意公历年份，含复活节耶稣受难日、感恩节及黑五半日市） */
  function _easterMonthDay(yr){
    const a=yr%19,b=Math.floor(yr/100),c=yr%100;
    const d=Math.floor(b/4),e=b%4,f=Math.floor((b+8)/25),g=Math.floor((b-f+1)/3);
    const h=(19*a+b-d-g+15)%30,i=Math.floor(c/4),k=c%4;
    const l=(32+2*e+2*i-h-k)%7,m=Math.floor((a+11*h+22*l)/451);
    const mon=Math.floor((h+l-7*m+114)/31),day=((h+l-7*m+114)%31)+1;
    return [mon,day];
  }
  function _nthWeekdayOfMonth(yr,mon,targetDow,nth){
    const firstDow=new Date(Date.UTC(yr,mon-1,1)).getUTCDay();
    const delta=(targetDow-firstDow+7)%7;
    return 1+delta+(nth-1)*7;
  }
  function _lastMondayOfMay(yr){
    const lastDow=new Date(Date.UTC(yr,4,31)).getUTCDay();
    return 31-((lastDow-1+7)%7);
  }
  function _observedFixedHoliday(yr,mon,day,allowPrevFri=true){
    const dt=new Date(Date.UTC(yr,mon-1,day));
    const dow=dt.getUTCDay();
    if(dow===6){
      if(!allowPrevFri)return null;
      const p=new Date(Date.UTC(yr,mon-1,day-1));
      return [p.getUTCMonth()+1,p.getUTCDate()];
    }
    if(dow===0){
      const n=new Date(Date.UTC(yr,mon-1,day+1));
      return [n.getUTCMonth()+1,n.getUTCDate()];
    }
    return [mon,day];
  }
  function usMarketCalendarStatus(yr,mon,day){
    const same=(md,m,d)=>!!md&&md[0]===m&&md[1]===d;
    /* 1. 固定节日补休规则（NYSE Rule 7.2：元旦落周六不在前一年 12/31 补休） */
    if(same(_observedFixedHoliday(yr,1,1,false),mon,day))return {holiday:'元旦休市'};
    if(mon===1&&day===_nthWeekdayOfMonth(yr,1,1,3))return {holiday:'马丁·路德·金纪念日'};
    if(mon===2&&day===_nthWeekdayOfMonth(yr,2,1,3))return {holiday:'华盛顿诞辰(总统日)'};
    const [em,ed]=_easterMonthDay(yr);
    const gf=new Date(Date.UTC(yr,em-1,ed-2));
    if(gf.getUTCMonth()+1===mon&&gf.getUTCDate()===day)return {holiday:'耶稣受难日'};
    if(mon===5&&day===_lastMondayOfMay(yr))return {holiday:'阵亡将士纪念日'};
    if(yr>=2022&&same(_observedFixedHoliday(yr,6,19,true),mon,day))return {holiday:'六月节'};
    if(same(_observedFixedHoliday(yr,7,4,true),mon,day))return {holiday:'美国独立日'};
    if(mon===9&&day===_nthWeekdayOfMonth(yr,9,1,1))return {holiday:'美国劳动节'};
    const thxDay=_nthWeekdayOfMonth(yr,11,4,4);
    if(mon===11&&day===thxDay)return {holiday:'感恩节'};
    if(same(_observedFixedHoliday(yr,12,25,true),mon,day))return {holiday:'圣诞节'};

    /* 2. 13:00 ET (780 mins) 官方提前半日收市：感恩节次日黑五、独立日前工作日(7/3)、平安夜工作日(12/24) */
    if(mon===11&&day===thxDay+1)return {earlyCloseMins:780,earlyLabel:'黑五提前收市(13:00 ET)'};
    const jul4Dow=new Date(Date.UTC(yr,6,4)).getUTCDay();
    if(mon===7&&day===3&&jul4Dow>=2&&jul4Dow<=5)return {earlyCloseMins:780,earlyLabel:'独立日前夕半日市(13:00 ET)'};
    const dec25Dow=new Date(Date.UTC(yr,11,25)).getUTCDay();
    if(mon===12&&day===24&&dec25Dow>=2&&dec25Dow<=5)return {earlyCloseMins:780,earlyLabel:'平安夜半日市(13:00 ET)'};
    return null;
  }

  /* 纽约美东时间（自动适配夏令时 EDT / 冬令时 EST + NYSE 节假日与提前收市日历）状态计算 */
  function stockMarketSession(nowMs){
    nowMs=nowMs||Date.now();
    try{
      const parts=new Intl.DateTimeFormat('en-US',{
        timeZone:'America/New_York',year:'numeric',month:'2-digit',day:'2-digit',weekday:'short',hour:'2-digit',minute:'2-digit',hour12:false
      }).formatToParts(new Date(nowMs));
      const get=t=>(parts.find(p=>p.type===t)||{}).value||'';
      const yr=parseInt(get('year'),10),mon=parseInt(get('month'),10),day=parseInt(get('day'),10);
      const wd=get('weekday');
      const hh=parseInt(get('hour'),10)%24,mm=parseInt(get('minute'),10);
      const mins=hh*60+mm;
      const clock=`${String(hh).padStart(2,'0')}:${String(mm).padStart(2,'0')} ET`;
      const isWeekend=(wd==='Sat'||wd==='Sun');
      if(isWeekend){
        return {code:'weekend',cls:'warn',shortBadge:`🟣 美股周末休市 (${clock})`,badge:'🟣 美股周末休市 · 币安 24/7 合约独市定价',clock,
          tip:'底层美股现货周末停盘，币安合约连续交易；重点关注「标记基差%」偏离与周一美股盘前跳空收敛机会。'};
      }
      const cal=(yr>0&&mon>0&&day>0)?usMarketCalendarStatus(yr,mon,day):null;
      if(cal&&cal.holiday){
        return {code:'holiday',cls:'warn',shortBadge:`🟣 美股节假日休市 (${cal.holiday} · ${clock})`,badge:`🟣 美股节假日休市 (${cal.holiday} · ${clock}) · 币安 24/7 合约独市定价`,clock,
          tip:`今日为纽交所/纳斯达克法定休市日（${cal.holiday}），现货与美股期权停盘，注意合约流动性变薄与基差偏离。`};
      }
      const regClose=cal?.earlyCloseMins||960;
      const afterClose=cal?.earlyCloseMins?(cal.earlyCloseMins+240):1200;
      if(mins>=570&&mins<regClose){
        const left=regClose-mins;
        const earlyTag=cal?.earlyLabel?` · ${cal.earlyLabel}`:'';
        return {code:'regular',cls:'ok',shortBadge:`🟢 美股盘中 (${clock}${cal?.earlyCloseMins?' · 13:00收':''})`,badge:`🟢 美股盘中交易 (${clock}${earlyTag} · 距收盘 ${Math.floor(left/60)}h${left%60}m)`,clock,
          tip:'纳斯达克/纽交所现货连续撮合中，套利做市活跃，合约标记基差通常最窄。'};
      }
      if(mins>=240&&mins<570){
        const left=570-mins;
        return {code:'pre',cls:'warn',shortBadge:`🟡 美股盘前 (${clock})`,badge:`🟡 美股盘前时段 (${clock} · 距开盘 ${Math.floor(left/60)}h${left%60}m)`,clock,
          tip:'盘前宏观数据与财报发布窗口，21:30/22:30(北京时间)开盘首 15m 波动率与成交量显著放大。'};
      }
      if(mins>=regClose&&mins<afterClose){
        const left=afterClose-mins;
        if(cal?.earlyCloseMins){
          return {code:'early_after',cls:'warn',shortBadge:`🟡 半日市盘后 (${clock} · 13:00已收市)`,badge:`🟡 美股半日市已提前收盘 (${clock} · ${cal.earlyLabel} · 盘后余 ${Math.floor(left/60)}h${left%60}m)`,clock,
            tip:`今日为 ${cal.earlyLabel}，美股正股常规盘已于 13:00 ET 结束，当前处于低流动性盘后时段。`};
        }
        return {code:'after',cls:'warn',shortBadge:`🟡 美股盘后 (${clock})`,badge:`🟡 美股盘后时段 (${clock} · 距夜盘 ${Math.floor(left/60)}h${left%60}m)`,clock,
          tip:'巨头财报常在盘后前 30 分钟发布，注意流动性变薄时的插针与 OI 突变。'};
      }
      const toPre=mins<240?(240-mins):(1440-mins+240);
      return {code:'overnight',cls:'warn',shortBadge:`🌙 美股夜盘 (${clock})`,badge:`🌙 美股夜盘休市 (${clock} · 距盘前 ${Math.floor(toPre/60)}h${toPre%60}m)`,clock,
        tip:'亚欧时段由币安 24/7 合约资金与亚太芯片股(三星/海力士/港股)联动定价，可观察基差溢价方向。'};
    }catch(e){
      return {code:'unknown',cls:'',badge:'币安 24/7 股票合约连续市场',clock:'',tip:''};
    }
  }

  const esc=v=>String(v??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  const pct=(v,d=2)=>(v==null||!isFinite(v))?'—':(v>=0?'+':'')+v.toFixed(d)+'%';

  async function stockLoad(force){
    if(STOCK.loading)return;
    if(STOCK.rows.length&&!force&&Date.now()-STOCK.liveAt<30000){stockRender();return}
    STOCK.loading=true;
    if(!STOCK.rows.length)stockRender();
    try{
      /* 1. 先读 cap-snapshot.json 与 gex-snapshot.json 获取全部标的 OI 与期权 GEX 基准，同时并发拉实时 24h 行情与标记价/费率/基差 */
      const [snapRes,tickArr,premArr]=await Promise.all([
        (typeof jget==='function'?jget('cap-snapshot.json',10000):fetch('cap-snapshot.json').then(r=>r.ok?r.json():null)).catch(()=>null),
        /* 复用全局 reusePublic 缓存：与决策页/总览同时段内只发一次（ticker/24hr 权重 40，premiumIndex 权重 10） */
        (typeof reusePublic==='function'?reusePublic('tickers',5000,()=>jget(API+'/fapi/v1/ticker/24hr',25000)):jget(API+'/fapi/v1/ticker/24hr',25000)).catch(()=>null),
        (typeof reusePublic==='function'?reusePublic('premiumIndex',5000,()=>jget(API+'/fapi/v1/premiumIndex',25000)):jget(API+'/fapi/v1/premiumIndex',25000)).catch(()=>null),
        gexLoadQuiet(false)
      ]);
      /* 浏览器实盘自愈：若静态 gex-snapshot.json 中加密期权已过 6h 时效，自动静默直连 Deribit 刷新 BTC/ETH/SOL/XRP 实时期权链 */
      if(typeof window!=='undefined'&&typeof location!=='undefined'&&/^https?:$/i.test(location.protocol||'')
        &&typeof API==='string'&&/^https:\/\/fapi\.binance\.com/i.test(API)
        &&!gexFreshOf('BTCUSDT')&&!GEX.liveBusy&&(Date.now()-(GEX.lastAutoLiveAt||0)>300000)){
        gexRefreshCryptoLive(true).catch(()=>{});
      }
      const snapMap=new Map();
      if(snapRes&&Array.isArray(snapRes.coins)){
        STOCK.snapT=snapRes.generatedAt||0;
        for(const c of snapRes.coins){
          if(c.ct==='TRADIFI_PERPETUAL'||isTradFiSymbol(c.s))snapMap.set(c.s,c);
        }
      }
      const tickMap=new Map();
      if(Array.isArray(tickArr)){
        for(const t of tickArr){
          if(isTradFiSymbol(t.symbol))tickMap.set(t.symbol,{px:+t.lastPrice,chg:+t.priceChangePercent,vol:+t.quoteVolume});
        }
      }
      const premMap=new Map();
      if(Array.isArray(premArr)){
        for(const p of premArr){
          if(isTradFiSymbol(p.symbol)){
            const mk=+p.markPrice,ix=+p.indexPrice;
            premMap.set(p.symbol,{
              mark:mk>0?mk:null,index:ix>0?ix:null,
              fr:isFinite(+p.lastFundingRate)?+p.lastFundingRate:null,
              basis:(mk>0&&ix>0)?(mk/ix-1)*100:null,
              next:+p.nextFundingTime||null
            });
          }
        }
      }
      const allSyms=new Set([...TRADFI_KNOWN,...STOCK.dynamicSet,...snapMap.keys(),...tickMap.keys()]);
      const rows=[];
      for(const sym of allSyms){
        const sn=snapMap.get(sym),tk=tickMap.get(sym),pr=premMap.get(sym);
        const px=pr?.mark??tk?.px??sn?.p??null;
        const chg=tk?.chg??sn?.c??null;
        const vol=tk?.vol??sn?.v??null;
        if(!(px>0)&&!(vol>0))continue;
        const oi=(typeof S!=='undefined'&&S.oi&&S.oi.has(sym))?S.oi.get(sym):(sn?.oi??null);
        const oiv=(oi!=null&&px>0)?oi*px:null;
        const turnRatio=(oiv!=null&&vol>0)?(oiv/vol*100):null;
        const m=stockMetaOf(sym);
        rows.push({
          sym,base:m.base,name:m.n,sector:m.s,sectorName:m.sectorName,tv:m.tv||null,
          px,chg,vol,oi,oiv,turnRatio,
          fr:pr?.fr??null,basis:pr?.basis??null,index:pr?.index??null,next:pr?.next??null
        });
      }
      if(!rows.length)throw new Error('未获取到股票合约行情');
      STOCK.rows=rows;STOCK.err=null;STOCK.liveAt=Date.now();
    }catch(e){
      STOCK.err='股票行情加载失败：'+(e.message||e);
    }finally{
      STOCK.loading=false;
      stockRender();
    }
  }

  /* 按需刷新前 40 大活跃股票的实时 OI（不阻塞首屏） */
  async function stockRefreshLiveOi(){
    if(!STOCK.rows.length||STOCK.oiRefreshing)return;
    STOCK.oiRefreshing=true;
    const btn=$('#skOiRefresh');if(btn){btn.disabled=true;btn.textContent='刷新实时OI…'}
    try{
      const top=[...STOCK.rows].sort((a,b)=>(b.vol||0)-(a.vol||0)).slice(0,40);
      await pool(top,8,async r=>{
        try{
          const v=await loadOiOne(r.sym);
          if(v>0){
            if(typeof S!=='undefined'&&S.oi)S.oi.set(r.sym,v);
            r.oi=v;if(r.px>0)r.oiv=v*r.px;
            if(r.oiv!=null&&r.vol>0)r.turnRatio=r.oiv/r.vol*100;
          }
        }catch(e){}
      });
      toast('已更新前 40 大成交股票合约的实时持仓量');
    }finally{
      STOCK.oiRefreshing=false;
      stockRender();
    }
  }

  function stockBenchRow(sym){
    return STOCK.rows.find(r=>r.sym===sym)||null;
  }

  function stockFilterList(){
    const q=STOCK.q.trim().toUpperCase();
    const spyChg=stockBenchRow('SPYUSDT')?.chg??0;
    const qqqChg=stockBenchRow('QQQUSDT')?.chg??0;
    const benchMax=Math.max(spyChg,qqqChg);
    const benchCur=stockBenchRow(STOCK.bench)?.chg??0;
    return STOCK.rows.filter(r=>{
      if(STOCK.sector!=='all'&&r.sector!==STOCK.sector)return false;
      if(q&&!r.sym.includes(q)&&!r.name.toUpperCase().includes(q))return false;
      if(STOCK.preset==='alpha')return r.chg!=null&&r.chg>benchMax&&(r.vol||0)>=5e6;
      if(STOCK.preset==='arb')return (r.basis!=null&&Math.abs(r.basis)>=0.12)||(r.fr!=null&&Math.abs(r.fr)>=0.0002);
      if(STOCK.preset==='heavy')return (r.oiv||0)>=5e6&&(r.turnRatio||0)>=20;
      return true;
    }).map(r=>({...r,excess:r.chg!=null?r.chg-benchCur:null}));
  }

  function stockRender(){
    const host=$('#stockHost');if(!host)return;
    if(STOCK.loading&&!STOCK.rows.length){
      host.innerHTML='<p class="muted hint"><span class="spin"></span> 正在加载币安股票、ETF、独角兽与商品永续合约…</p>';
      return;
    }
    if(STOCK.err&&!STOCK.rows.length){
      host.innerHTML='<p class="muted hint">'+esc(STOCK.err)+' · <a href="javascript:void(0)" id="skRetry">重试</a></p>';
      const rt=$('#skRetry');if(rt)rt.onclick=()=>stockLoad(true);
      return;
    }
    const sess=stockMarketSession();
    const totalVol=STOCK.rows.reduce((a,r)=>a+(r.vol||0),0);
    const totalOi=STOCK.rows.reduce((a,r)=>a+(r.oiv||0),0);

    /* 宏观基准锚点条 */
    const benches=[
      ['SPYUSDT','标普500 SPY'],['QQQUSDT','纳指100 QQQ'],['SOXLUSDT','3x半导体 SOXL'],
      ['NVDAUSDT','英伟达 NVDA'],['SPCXUSDT','SpaceX(未上市)'],['XAUUSDT','现货黄金 XAU']
    ];
    const benchHtml=benches.map(([sym,lbl])=>{
      const b=stockBenchRow(sym);
      const isBench=(sym==='SPYUSDT'||sym==='QQQUSDT')&&STOCK.bench===sym;
      return `<div class="sk-bench${isBench?' on':''}" data-sk-b="${sym}">`+
        `<div class="row" style="justify-content:space-between;gap:4px"><span class="k">${lbl}</span>`+
        `<button type="button" class="sk-go" data-sk-jump="${sym}" title="打开作战室">作战 ›</button></div>`+
        `<b>${b?.px!=null?fPrice(b.px):'—'} <em class="${clsP(b?.chg)}">${b?.chg!=null?pct(b.chg):''}</em></b>`+
        `<small>成交 ${b?.vol!=null?'$'+fC(b.vol):'—'} · OI ${b?.oiv!=null?'$'+fC(b.oiv):'—'}</small></div>`;
    }).join('');

    /* 板块热力切换胶囊 */
    const secHtml=SECTORS.map(([k,lbl])=>{
      const sub=k==='all'?STOCK.rows:STOCK.rows.filter(r=>r.sector===k);
      const active=sub.filter(r=>r.chg!=null&&(r.vol||0)>=1e6);
      const avg=active.length?active.reduce((a,r)=>a+r.chg,0)/active.length:null;
      return `<button type="button" class="${STOCK.sector===k?'on':''}" data-sk-sec="${k}">${lbl} <em class="${clsP(avg)}" style="font-style:normal;font-size:10.5px">${k==='all'?sub.length:(avg!=null?pct(avg,1):sub.length)}</em></button>`;
    }).join('');

    /* 四大股票实战筛选预设 */
    const spyChg=stockBenchRow('SPYUSDT')?.chg??0,qqqChg=stockBenchRow('QQQUSDT')?.chg??0,bMax=Math.max(spyChg,qqqChg);
    const cntAlpha=STOCK.rows.filter(r=>r.chg!=null&&r.chg>bMax&&(r.vol||0)>=5e6).length;
    const cntArb=STOCK.rows.filter(r=>(r.basis!=null&&Math.abs(r.basis)>=0.12)||(r.fr!=null&&Math.abs(r.fr)>=0.0002)).length;
    const cntHeavy=STOCK.rows.filter(r=>(r.oiv||0)>=5e6&&(r.turnRatio||0)>=20).length;
    const presets=[
      ['all','全部合约',STOCK.rows.length,'全市场股票/ETF/独角兽/商品'],
      ['alpha','🚀 强于美股大盘',cntAlpha,'24h% 跑赢 SPY与QQQ · 成交≥5M'],
      ['arb','⚖️ 休市基差/资费偏离',cntArb,'|标记基差|≥0.12% 或 |费率|≥0.02%'],
      ['heavy','🐋 高持仓隔夜沉淀',cntHeavy,'OI名义≥5M 且 OI/24h成交≥20%']
    ];
    const presetHtml=presets.map(([k,t,n,d])=>
      `<button type="button" class="res-card${STOCK.preset===k?' on':''}" data-sk-pre="${k}"><b>${t}<em>${n}</em></b><span>${d}</span></button>`
    ).join('');

    const list=stockFilterList();
    const sk=STOCK.sort,sd=STOCK.dir;
    const valOf=r=>{
      if(sk==='px')return r.px;if(sk==='chg')return r.chg;if(sk==='excess')return r.excess;
      if(sk==='oiv')return r.oiv;if(sk==='vol')return r.vol;if(sk==='turn')return r.turnRatio;
      if(sk==='basis')return r.basis!=null?Math.abs(r.basis):null;if(sk==='fr')return r.fr;
      return r.vol;
    };
    list.sort((a,b)=>{
      if(sk==='sym')return sd*a.sym.localeCompare(b.sym);
      const va=valOf(a),vb=valOf(b);
      if(va==null&&vb==null)return 0;if(va==null)return 1;if(vb==null)return -1;
      return sd*(va-vb);
    });
    const shown=list.slice(0,120);
    const benchName=STOCK.bench==='QQQUSDT'?'QQQ':'SPY';

    const sortTh=(k,lbl)=>`<th data-sk-sort="${k}" class="${sk===k?(sd<0?'sd':'sa'):''}">${lbl}</th>`;
    const rowsHtml=shown.map((r,i)=>{
      const basisCls=r.basis==null?'':(Math.abs(r.basis)>=0.15?(r.basis>0?'up':'down'):'mut');
      const frCls=r.fr==null?'':(r.fr>=0.0002?'up':(r.fr<=-0.0001?'down':''));
      const gx=gexFreshOf(r.sym);
      const pwCell=gx?.pw!=null?`<button type="button" class="btn mini" data-sk-gx="${esc(gx.sym)}" style="padding:1px 6px;font-size:11px;color:#f6465d;border-color:rgba(246,70,93,.32)">${fPrice(gx.pw)}</button>`:'<span class="mut">—</span>';
      const cwCell=gx?.cw!=null?`<button type="button" class="btn mini" data-sk-gx="${esc(gx.sym)}" style="padding:1px 6px;font-size:11px;color:#2ebd85;border-color:rgba(46,189,133,.32)">${fPrice(gx.cw)}</button>`:'<span class="mut">—</span>';
      const hvlCell=gx
        ?`<span class="${gx.netGex>=0?'up':'down'}" style="font-size:11px" title="净GEX ${gx.netGex>=0?'+':''}${gx.netGex}M · ${gx.netGex>=0?'正Gamma控盘':'负Gamma加速'}">${gx.hvl?fPrice(gx.hvl):'—'} <small>${gx.netGex>=0?'+Γ':'-Γ'}</small></span>`
        :'<span class="mut">—</span>';
      return `<tr>`+
        `<td class="muted">${i+1}</td>`+
        `<td class="ta-l sk-sticky"><a href="javascript:void(0)" data-sk-sym="${esc(r.sym)}"><b>${esc(r.base)}</b></a>`+
          `<span class="sk-sub">${esc(r.name)} · <i>${esc(r.sectorName.replace(/^[^\s]+\s/,''))}</i></span></td>`+
        `<td>${fPrice(r.px)}</td>`+
        `<td class="${clsP(r.chg)}">${pct(r.chg)}</td>`+
        `<td class="${clsP(r.excess)}">${pct(r.excess)}</td>`+
        `<td>${pwCell}</td><td>${cwCell}</td><td>${hvlCell}</td>`+
        `<td>${r.oiv!=null?'$'+fC(r.oiv):'—'}</td>`+
        `<td>${r.vol!=null?'$'+fC(r.vol):'—'}</td>`+
        `<td class="${(r.turnRatio||0)>=25?'up':'mut'}">${r.turnRatio!=null?r.turnRatio.toFixed(1)+'%':'—'}</td>`+
        `<td class="${basisCls}">${r.basis!=null?pct(r.basis,3):'—'}</td>`+
        `<td class="${frCls}">${r.fr!=null?(r.fr*100).toFixed(4)+'%':'—'}</td>`+
      `</tr>`;
    }).join('')||`<tr><td colspan="13" style="text-align:center;color:var(--dim);padding:20px">当前板块/预设下无匹配标的</td></tr>`;

    /* 期权 GEX 微观结构看板 HTML（与表格行统一受 gexFreshOf 新鲜度及主交割日未过期双重门控） */
    let gexHtml='';
    if(GEX.list.length){
      const nowRender=Date.now();
      const isGexRowUsable=(row)=>{
        if(!row||!gexFreshOf(row.sym,6*3600000,nowRender))return false;
        const xe=(row.mainExp&&/^\d{4}-\d{2}-\d{2}$/.test(row.mainExp))?Date.parse(row.mainExp+'T21:00:00Z'):null;
        return !(xe!=null&&nowRender>xe);
      };
      const firstFresh=GEX.list.find(x=>isGexRowUsable(x));
      let curGx=gexOf(STOCK.gexSym);
      if((!curGx||!isGexRowUsable(curGx))&&!STOCK.userPickedGex&&firstFresh){
        curGx=firstFresh;
      }
      curGx=curGx||firstFresh||GEX.list[0];
      if(curGx)STOCK.gexSym=curGx.sym;
      const freshCur=curGx?gexFreshOf(curGx.sym,6*3600000,nowRender):null;
      const expEndMs=(curGx?.mainExp&&/^\d{4}-\d{2}-\d{2}$/.test(curGx.mainExp))?Date.parse(curGx.mainExp+'T21:00:00Z'):null;
      const expPassed=expEndMs!=null&&nowRender>expEndMs;
      const gexUsable=!!freshCur&&!expPassed;
      const updUtc=(curGx?.updatedAt>0)?new Date(curGx.updatedAt).toISOString().slice(0,16).replace('T',' ')+' UTC':'时间未知';
      const gOpts=GEX.list.map(x=>{
        const xFresh=!!gexFreshOf(x.sym,6*3600000,nowRender);
        const xExpEnd=(x?.mainExp&&/^\d{4}-\d{2}-\d{2}$/.test(x.mainExp))?Date.parse(x.mainExp+'T21:00:00Z'):null;
        const xOk=xFresh&&!(xExpEnd!=null&&nowRender>xExpEnd);
        return `<option value="${esc(x.sym)}"${x.sym===curGx.sym?' selected':''}>${esc(x.sym.replace(/USDT$/,''))} · ${xOk?`净Γ ${x.netGex>=0?'+':''}${x.netGex}M (${esc(x.src)})`:`[已过期归档] (${esc(x.src)})`}</option>`;
      }).join('');
      const isPosG=curGx.netGex>=0;
      const hvlSide=(curGx.hvl&&curGx.spot)?(curGx.spot>=curGx.hvl?'HVL上方 · 正Γ控盘':'HVL下方 · 负Γ加速'):(isPosG?'正Γ控盘':'负Γ波动');
      const expRows=gexUsable?((curGx.exps||[]).map(e=>`<tr>`+
        `<td>${esc(e[0])}</td>`+
        `<td>${fC(e[1])}</td>`+
        `<td class="${e[4]>=1.2?'down':(e[4]<=0.7?'up':'')}">${e[4].toFixed(2)}</td>`+
        `<td><b>${e[5]!=null?fPrice(e[5]):'—'}</b></td>`+
        `<td class="up">${e[6]!=null?fPrice(e[6]):'—'}</td>`+
        `<td class="down">${e[7]!=null?fPrice(e[7]):'—'}</td>`+
      `</tr>`).join('')||'<tr><td colspan="6" class="mut">暂无到期日明细</td></tr>')
      :`<tr><td colspan="6" class="mut" style="text-align:center;padding:12px">期权快照已过时效（采集于 ${esc(updUtc)}${expPassed?` · 主交割日 ${esc(curGx.mainExp)} 已到期`:''}），已屏蔽过期交割明细</td></tr>`;

      const kpiBody=gexUsable?(
        `<div class="sk-gex-kpis">`+
          `<div class="sk-gex-kpi"><span>期权锚定现价 (${esc(curGx.src)})</span><b style="color:var(--txt)">$${fPrice(curGx.spot)}</b><small>更新 ${esc(updUtc)} · P/C ${curGx.pcr}</small></div>`+
          `<div class="sk-gex-kpi"><span>Call Wall 期权阻力墙</span><b class="up">$${fPrice(curGx.cw)}</b><small>基于当前有效未到期期权链</small></div>`+
          `<div class="sk-gex-kpi"><span>Put Support 期权支撑墙</span><b class="down">$${fPrice(curGx.pw)}</b><small>基于当前有效未到期期权链</small></div>`+
          `<div class="sk-gex-kpi"><span>HVL 零 Gamma 翻转点</span><b style="color:${isPosG?'#ffd666':'#fb7185'}">${curGx.hvl?'$'+fPrice(curGx.hvl):'—'} | ${isPosG?'正Γ':'负Γ'} ${curGx.netGex>=0?'+':''}${curGx.netGex}M</b><small>${hvlSide}</small></div>`+
          `<div class="sk-gex-kpi"><span>25Δ 买卖区 & RR 偏度</span><b style="font-size:14px">${curGx.buy25?'买'+fPrice(curGx.buy25):'—'} / ${curGx.sell25?'卖'+fPrice(curGx.sell25):'—'}</b><small>25Δ RR: ${curGx.rr25!=null?(curGx.rr25>=0?'+':'')+curGx.rr25.toFixed(1)+'%':'—'}</small></div>`+
          `<div class="sk-gex-kpi"><span>ATM IV & 期限结构</span><b style="color:${curGx.termSlopePct<0?'var(--down)':'var(--txt)'}">${curGx.atmIv!=null?curGx.atmIv.toFixed(1)+'%':'—'}</b><small>${curGx.termSlopePct!=null?(curGx.termSlopePct<0?`近端倒挂 ${curGx.termSlopePct.toFixed(1)}%`:`正常升水 +${curGx.termSlopePct.toFixed(1)}%`):`主交割 ${esc(curGx.mainExp||'近期汇总')} · MP ${curGx.maxPain?'$'+fPrice(curGx.maxPain):'—'}`}</small></div>`+
          `<div class="sk-gex-kpi"><span>主力交割日 & Max Pain</span><b style="color:var(--blue)">${curGx.maxPain?'$'+fPrice(curGx.maxPain):'—'}</b><small>主交割 ${esc(curGx.mainExp||'近期汇总')}</small></div>`+
        `</div>`
      ):(
        `<div class="banner on warn" style="margin:8px 0">⚠️ 期权快照已过期（采集于 <b>${esc(updUtc)}</b>${expPassed?`，且主力交割日 <b>${esc(curGx.mainExp)}</b> 已到期交割`:'，超过 6 小时新鲜度阈值'}）。为防旧锚定现价（历史 $${fPrice(curGx.spot)}）误导当前合约交易，已自动停用该标的 GEX 墙位与止盈/支撑参考；可切换至 BTC/ETH/SOL/XRP 点击右上「↻ 实时加密GEX」直连 Deribit 获取实时期权链。</div>`
      );
      gexHtml=`<details class="card sk-gex-box" id="skGexFold" ${STOCK.gexOpen?'open':''}>`+
        `<summary class="sk-gex-sum">`+
          `<span class="row" style="gap:8px;align-items:center;min-width:0">`+
            `<b>🎯 期权 GEX 墙 & HVL 零 Gamma 看板</b>`+
            `<select id="skGexSel" class="sk-gex-sel" onclick="event.stopPropagation()">${gOpts}</select>`+
            `<button type="button" class="btn mini" id="skGexGoBtn" onclick="event.stopPropagation()">📊 K线叠墙 ›</button>`+
          `</span>`+
          `<span class="row" style="gap:6px;align-items:center">`+
            `<small class="mut">${esc(curGx.src)} · ${esc(updUtc)}${gexUsable?' · 有效':' · 已过期'}</small>`+
            `<button type="button" class="btn mini" id="skGexLiveBtn" onclick="event.stopPropagation()" ${GEX.liveBusy?'disabled':''}>↻ 实时加密GEX</button>`+
          `</span>`+
        `</summary>`+
        kpiBody+
        `<div class="sk-gex-grid">`+
          `<div class="sk-gex-panel"><h4><span>各 Strike 多空 OI 分布 (绿=Call / 红=Put)</span><small class="mut">${gexUsable?'竖线：现价 / PutWall / HVL / CallWall':'快照过期不绘制历史墙位'}</small></h4><canvas id="skGexStrikeCv"></canvas></div>`+
          `<div class="sk-gex-panel"><h4><span>行权价走廊 (GEX / OI) & 到期明细</span><small class="mut">自动标示 Call/Put 墙 · Zero Γ · MaxPain</small></h4>`+
            (gexUsable?renderCorridorHtml(curGx,{mode:STOCK.gexCorMode||'gex'}):'')+
            `<div class="tblwrap" style="margin-top:8px"><table class="tbl" style="font-size:11.5px"><thead><tr><th>到期日</th><th>总OI</th><th>P/C比</th><th>MaxPain</th><th>CallWall</th><th>PutWall</th></tr></thead><tbody>${expRows}</tbody></table></div>`+
          `</div>`+
        `</div>`+
      `</details>`;
    }

    host.innerHTML=
      `<div class="sk-session ${sess.cls}">`+
        `<div class="row" style="justify-content:space-between;gap:8px"><b>${sess.badge}</b>`+
        `<span class="mut">全市场 ${STOCK.rows.length} 标的 · 24h总成交 <b style="color:var(--txt)">$${fC(totalVol)}</b> · 总OI <b style="color:var(--txt)">$${fC(totalOi)}</b></span></div>`+
        `<p>${sess.tip}</p>`+
      `</div>`+
      gexHtml+
      `<div class="sk-benches">${benchHtml}</div>`+
      `<div class="res-presets">${presetHtml}</div>`+
      `<div class="seg sk-sectors" style="margin-bottom:8px">${secHtml}</div>`+
      `<div class="row" style="margin-bottom:8px;gap:6px">`+
        `<input id="skSearch" placeholder="搜索代码或中文名，如 NVDA / 英伟达 / SpaceX / 黄金" value="${esc(STOCK.q)}" style="flex:1 1 200px;background:var(--card2);border:1px solid var(--line);border-radius:10px;padding:8px 12px;font-size:14px;color:var(--txt);outline:none">`+
        `<div class="seg"><button type="button" data-sk-bm="SPYUSDT" class="${STOCK.bench==='SPYUSDT'?'on':''}">基准 SPY</button><button type="button" data-sk-bm="QQQUSDT" class="${STOCK.bench==='QQQUSDT'?'on':''}">基准 QQQ</button></div>`+
        `<button type="button" class="btn mini" id="skOiRefresh">↻ 实时OI(Top40)</button>`+
        `<button type="button" class="btn mini pri" id="skReload">↻ 刷新行情</button>`+
      `</div>`+
      `<div class="tblwrap"><table class="tbl sk-tbl"><thead><tr>`+
        `<th>#</th>${sortTh('sym','代码 / 标的')}${sortTh('px','标记价')}${sortTh('chg','24h%')}${sortTh('excess','较'+benchName+'超额')}`+
        `<th>GEX支撑</th><th>GEX压力</th><th>HVL / Γ态</th>`+
        `${sortTh('oiv','OI 名义')}${sortTh('vol','24h 成交额')}${sortTh('turn','OI/成交比')}${sortTh('basis','标记基差%')}${sortTh('fr','实时费率')}`+
      `</tr></thead><tbody>${rowsHtml}</tbody></table></div>`+
      `<p class="muted hint" style="margin-top:6px">口径说明：合约行情来自 Binance TRADIFI_PERPETUAL；期权 GEX 墙 / HVL / Max Pain 来自 gex-snapshot（Yahoo 美股期权 + Deribit 加密期权，支持加密浏览器实时直连刷新）。点击表格中 GEX 墙价位可切换上方 Strike 分布图，点击标的名直达作战室看 K 线叠墙图。</p>`;

    /* 绘制 Strike 多空 OI 柱状图（仅新鲜未过期时绘制行权价墙，过期时显式绘制归档停用提示） */
    if(GEX.list.length)drawGexStrikeChart(gexOf(STOCK.gexSym)||GEX.list[0]);

    /* 绑定事件 */
    const gFold=$('#skGexFold');if(gFold)gFold.ontoggle=()=>{STOCK.gexOpen=gFold.open;if(gFold.open&&GEX.list.length)drawGexStrikeChart(gexOf(STOCK.gexSym)||GEX.list[0])};
    const gSel=$('#skGexSel');if(gSel)gSel.onchange=()=>{STOCK.gexSym=gSel.value;STOCK.userPickedGex=true;stockRender()};
    const gGo=$('#skGexGoBtn');if(gGo)gGo.onclick=()=>{if(typeof jumpSym==='function')jumpSym(STOCK.gexSym)};
    const gLive=$('#skGexLiveBtn');if(gLive)gLive.onclick=()=>gexRefreshCryptoLive();
    host.querySelectorAll('#skGexFold [data-gxm]').forEach(b=>b.onclick=()=>{STOCK.gexCorMode=b.dataset.gxm;stockRender()});
    host.querySelectorAll('#skGexFold [data-gx-live]').forEach(b=>b.onclick=()=>gexRefreshCryptoLive());
    host.querySelectorAll('[data-sk-gx]').forEach(b=>b.onclick=()=>{STOCK.gexSym=b.dataset.skGx;STOCK.userPickedGex=true;STOCK.gexOpen=true;stockRender()});
    const sq=$('#skSearch');
    if(sq)sq.oninput=()=>{
      STOCK.q=sq.value;stockRender();
      const sq2=$('#skSearch');if(sq2){sq2.focus();sq2.setSelectionRange(sq2.value.length,sq2.value.length)}
    };
    host.querySelectorAll('[data-sk-sec]').forEach(b=>b.onclick=()=>{STOCK.sector=b.dataset.skSec;stockRender()});
    host.querySelectorAll('[data-sk-pre]').forEach(b=>b.onclick=()=>{STOCK.preset=b.dataset.skPre;stockRender()});
    host.querySelectorAll('[data-sk-bm]').forEach(b=>b.onclick=()=>{STOCK.bench=b.dataset.skBm;stockRender()});
    host.querySelectorAll('[data-sk-b]').forEach(d=>d.onclick=e=>{
      if(e.target.closest('[data-sk-jump]'))return;
      const s=d.dataset.skB;
      if(s==='SPYUSDT'||s==='QQQUSDT'){STOCK.bench=s;stockRender()}
      else{if(gexOf(s))STOCK.gexSym=gexOf(s).sym;setJumpContext(shown.map(x=>x.sym),'股票合约榜');jumpSym(s)}
    });
    host.querySelectorAll('[data-sk-jump]').forEach(b=>b.onclick=e=>{
      e.stopPropagation();
      setJumpContext(shown.map(x=>x.sym),'股票核心标的');
      jumpSym(b.dataset.skJump);
    });
    host.querySelectorAll('th[data-sk-sort]').forEach(th=>th.onclick=()=>{
      const k=th.dataset.skSort;
      if(STOCK.sort===k)STOCK.dir*=-1;else{STOCK.sort=k;STOCK.dir=-1}
      stockRender();
    });
    host.querySelectorAll('[data-sk-sym]').forEach(a=>a.onclick=e=>{
      e.preventDefault();
      if(typeof setJumpContext==='function')setJumpContext(shown.map(x=>x.sym),'股票合约榜');
      if(typeof jumpSym==='function')jumpSym(a.dataset.skSym);
    });
    const rl=$('#skReload');if(rl)rl.onclick=()=>stockLoad(true);
    const orf=$('#skOiRefresh');if(orf)orf.onclick=()=>stockRefreshLiveOi();
  }

  function drawGexStrikeChart(gx){
    const cv=$('#skGexStrikeCv');if(!cv||!gx)return;
    const W=Math.max(200,(cv.parentElement?.clientWidth||340)-20),H=220,dpr=window.devicePixelRatio||1;
    cv.width=Math.round(W*dpr);cv.height=Math.round(H*dpr);
    const g=cv.getContext('2d');g.setTransform(dpr,0,0,dpr,0,0);g.clearRect(0,0,W,H);
    const nowDraw=Date.now();
    const fresh=!!gexFreshOf(gx.sym,6*3600000,nowDraw);
    const expEnd=(gx.mainExp&&/^\d{4}-\d{2}-\d{2}$/.test(gx.mainExp))?Date.parse(gx.mainExp+'T21:00:00Z'):null;
    if(!fresh||(expEnd!=null&&nowDraw>expEnd)||!Array.isArray(gx.strikes)||!gx.strikes.length){
      g.fillStyle='#94a3b8';g.font='12px -apple-system,sans-serif';g.textAlign='center';g.textBaseline='middle';
      const upd=gx.updatedAt>0?new Date(gx.updatedAt).toISOString().slice(0,16).replace('T',' ')+' UTC':'时间未知';
      g.fillText(`期权快照已过期 (${upd})`,W/2,H/2-10);
      g.fillStyle='#64748b';g.font='11px -apple-system,sans-serif';
      g.fillText('不绘制失效行权价墙 · 加密标的请点右上实时刷新',W/2,H/2+12);
      return;
    }
    const rows=gx.strikes;
    const padL=38,padR=10,padT=18,padB=22,pw=Math.max(40,W-padL-padR),ph=H-padT-padB;
    const midY=padT+ph*0.5;
    let maxOi=1;for(const r of rows)maxOi=Math.max(maxOi,r[1],r[2]);
    g.strokeStyle='rgba(148,163,184,.35)';g.lineWidth=1;
    g.beginPath();g.moveTo(padL,midY);g.lineTo(padL+pw,midY);g.stroke();
    const bw=pw/rows.length,barW=Math.max(2,Math.min(18,bw*0.72));
    g.font='9.5px -apple-system,sans-serif';g.textBaseline='middle';
    g.fillStyle='#64748b';g.textAlign='right';
    g.fillText('C '+fC(maxOi),padL-4,padT+6);
    g.fillText('0',padL-4,midY);
    g.fillText('P '+fC(maxOi),padL-4,padT+ph-6);

    const stepLbl=Math.max(1,Math.ceil(rows.length/9));
    rows.forEach((r,idx)=>{
      const [k,co,po]=r,x=padL+bw*(idx+0.5);
      const hc=(co/maxOi)*(ph*0.46),hp=(po/maxOi)*(ph*0.46);
      if(hc>0){g.fillStyle=k===gx.cw?'#34d399':'rgba(46,189,133,.72)';g.fillRect(x-barW/2,midY-hc,barW,hc)}
      if(hp>0){g.fillStyle=k===gx.pw?'#fb7185':'rgba(246,70,93,.72)';g.fillRect(x-barW/2,midY,barW,hp)}
      if(idx%stepLbl===0){
        g.fillStyle='#8b94a9';g.textAlign='center';
        g.fillText(fPrice(k),x,H-9);
      }
    });
    const xOfPx=p=>{
      if(!(p>0))return null;
      let bi=0;for(let i=0;i<rows.length;i++)if(Math.abs(rows[i][0]-p)<Math.abs(rows[bi][0]-p))bi=i;
      return padL+bw*(bi+0.5);
    };
    [['现价',gx.spot,'#cbd5e1',[3,2]],['PutWall',gx.pw,'#f6465d',[4,3]],['HVL',gx.hvl,'#fbbf24',[4,3]],['CallWall',gx.cw,'#2ebd85',[4,3]],['+Γ极值',gx.maxPosGex,'#5e8ee6',[2,3]],['-Γ极值',gx.maxNegGex,'#b28dcc',[2,3]]].forEach(([lbl,p,col,dash],idx)=>{
      const xx=xOfPx(p);if(xx==null)return;
      g.save();g.strokeStyle=col;g.lineWidth=1.2;g.setLineDash(dash);
      g.beginPath();g.moveTo(xx,padT);g.lineTo(xx,padT+ph);g.stroke();
      g.fillStyle=col;g.textAlign='center';g.fillText(lbl,xx,8+(idx%2)*8);g.restore();
    });
  }

  function stockInit(){
    stockLoad(false);
    if(!STOCK.resizeBound&&typeof window!=='undefined'&&typeof window.addEventListener==='function'){
      STOCK.resizeBound=true;
      window.addEventListener('resize',()=>{if(STOCK.gexOpen&&GEX.list.length)drawGexStrikeChart(gexOf(STOCK.gexSym)||GEX.list[0])});
    }
    if(!STOCK.timer){
      STOCK.timer=setInterval(()=>{
        if(typeof Layout!=='undefined'&&Layout.current==='stock'&&!document.hidden)stockLoad(true);
      },30000);
    }
  }

  root.STOCK=STOCK;
  root.isTradFiSymbol=isTradFiSymbol;
  root.registerTradFiSymbols=registerTradFiSymbols;
  root.stockMetaOf=stockMetaOf;
  root.stockMarketSession=stockMarketSession;
  root.stockInit=stockInit;
  root.stockLoad=stockLoad;
})(typeof globalThis!=='undefined'?globalThis:this);
