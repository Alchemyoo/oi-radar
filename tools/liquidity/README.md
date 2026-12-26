# OI Radar · P0 流动性（只读）

适用 ec226e5 基线。单币作战室 BTCUSDT / ETHUSDT →「流动性验证」。不改交易规则、单据、权重、仓位或旧历史；服务端独立留样，不等于 P1 随单研究账本。公开市场数据，不需要密钥。前端可独立使用原有覆盖范围修复。

## 本机复现（仓库根目录，Python 3.12、Node 22）

```sh
python3 -m venv /tmp/oi-p0-venv
. /tmp/oi-p0-venv/bin/activate
python -m pip install -r tools/liquidity/requirements.txt
python -m unittest discover -s tools/liquidity
node --test --test-concurrency=3 *.test.js
python tools/build_deploy_zip.py --output /tmp/oi-p0-web.zip
python tools/liquidity/collector.py --db /tmp/oi-p0.db --preview-zip /tmp/oi-p0-web.zip
```

同一台机器打开 http://127.0.0.1:8766/ 。选择 BTC 或 ETH，展开流动性验证。另一个窗口 `curl -fsS http://127.0.0.1:8766/v1/liquidity`。Ctrl+C 停止。--preview-zip 只为可信构建包的本地联调；不要把该模式放到公网。`python tools/liquidity/test_feeds.py --live 65` 是可选联网验收。门槛可改 `--btc 250000 --eth 100000`（USDT）。

## 已部署环境（2026-12-26，东京机）

- 服务：`/opt/oi-radar-liquidity/`（代码 + 独立 `.venv`），systemd 单元 `oi-radar-liquidity.service`（DynamicUser，SQLite 位于 StateDirectory `/var/lib/oi-radar-liquidity/history.db`，监听 `127.0.0.1:8766`）。
- 公网入口：`https://wb.shen123lan.us.ci/v1/liquidity`（现有 Cloudflare 代理域名 `wb.shen123lan.us.ci` 的 nginx 精确 location，仅 GET/HEAD，仅放行本机隧道回环与 Cloudflare 网段，代理到 127.0.0.1:8766）。`index.html` 在引入 `liquidity.js` 前设置 `window.OI_LIQUIDITY_URL` 为该地址。
- 检查：`systemctl status oi-radar-liquidity`、`curl -fsS http://127.0.0.1:8766/v1/liquidity`、`curl -fsS https://wb.shen123lan.us.ci/v1/liquidity`。
- 回滚：还原 `index.html`/`liquidity.js` 与 `orderflow.js`/`tac-chart.js`/`mb-studies.js`，删除 `/etc/nginx/sites-available/wb2api` 中 `location = /v1/liquidity` 后 reload，`systemctl disable --now oi-radar-liquidity`。

## 上线准备（原计划，留档）

1. Ubuntu 24.04，创建独立 `/opt/oi-radar-liquidity/`，复制 `tools/liquidity/` 下的 Python 和 requirements.txt，创建该目录 `.venv` 并安装依赖；服务配置示例见同目录 `oi-radar-liquidity.service`，用 DynamicUser 运行，SQLite 写入 StateDirectory，不接触主交易项目。检查 8766 未占用、系统时钟同步、Binance 9443 和各所 HTTPS/WSS 出站可达。常驻服务不随手机后台切换。服务启动后应先观察 5 分钟以上。
2. GitHub Pages 不提供动态 API。将**仅** GET/HEAD `/v1/liquidity` 通过已有 HTTPS 站点反向代理到 127.0.0.1:8766，禁止缓存、配置限速；勿映射数据库或源码目录。响应允许 `https://alchemyoo.github.io`，仅公开行情，CORS 不是身份验证。不同来源应显式改 `ORIGIN`。在 `index.html` 引入 liquidity.js 之前指定 `window.OI_LIQUIDITY_URL` 为该完整 HTTPS 地址（未配置时默认同源 `/v1/liquidity`）；其他协议及静态文件直接打开不支持远端模式。重新构建并验收。
3. 验收 BTC、ETH 各四路，60 和 300 秒完整后检查两市主动流，切币、后台、断开一个市场观察缺测；再发布静态端。回滚：还原原版静态资源与入口、撤下 API 路由、停止独立服务，保留数据库。不要用旧数据库回填本次断流。

## 数据字典和边界

- 原有单所 100 / 500 档使用本簿中价，最大 ±2.5% 是统计上限，按两侧较短半径截断。图上基于闭线的主动成交推断不是历史订单簿。新增面板是独立近端口径：按相对各自中间价取每币两所×两市场共同范围，目标 **±0.25%**；任一盘口超过 5s 或各路相差超过 2s，停止跨所深度合计。按同一半径求每个市场的 `(买额−卖额)/(买额+卖额)`，不把两个市场简单相加。不同时间的半径可能不同。
- 8 个逻辑通道，12 个 WS。Binance 现货 trade、U 本位永续 aggTrade，REST 1000 档桥接增量，检查序列与快照边界。Bybit V5 spot / linear 1000 档 + publicTrade，按委托更新号与成交 ID 检查；Bybit 成交无全局连续编号，不保证能发现所有丢包。数量为 BTC / ETH，价格和名义金额均以 USDT 计。count 为成交消息记录数，不等于撮合笔数。
- `schema=oi-liquidity-v1`，时间皆毫秒。`asOf` 生成时刻，`flowEnd` 扣除 2 秒延迟后取整秒，窗口 `[flowEnd−W,flowEnd)`。ΔCVD=主动买额−主动卖额（窗口值，不是全历史累计）；gapPp=100×(现货 ΔCVD/总额−永续 ΔCVD/总额)。正负相反才标分歧，不设交易阈值。每市场两所完整才汇总。初次成交后需重新观测满 60/300s；无成交超过 30s 则保守停止比较并重新预热，安静行情也可能缺测。连接或序列异常重连，历史绝不补零。页面仅展开且可见时请求，每 3 秒，数据过期 8 秒失效。
