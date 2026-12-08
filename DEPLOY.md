# OI 雷达（加密永续 + 币安股票 + 多周期交易决策终端）部署与交接说明

## 1. 架构说明

本项目为**纯静态前端 Web 应用（支持移动端/桌面端自适应及 PWA 主屏幕安装）**，搭配可选的离线 JSON 快照采集脚本：

- **前端核心文件**：
  - `index.html` / `layout.js` / `layout.css` / `tac-chart.js`：主框架、单币战术作战室（TradingView Lightweight Charts 交互式 K 线 + 24h VWAP + SMC OB/FVG + 实时爆仓气泡 + 入场/止损/止盈画线 + 以损定量仓位计算器）
  - `decision.js` / `orderflow.js` / `meta-label.js` / `meta-label-model.json` / `ledger-replay.js` / `ledger-audit.js` / `market-state.js` / `market-state-ui.js`：默认首页 **「🎯 决策」** 多周期（`1h+15m` / `4h+1h`）闭线决策引擎、二阶段 `5m+1m` 细粒度已成交订单流过滤、三阶段浅树单调约束 **LightGBM 元标签开仓过滤器 vs L2 逻辑回归基线对照**（纯前端零依赖树路径特征归因推理）、K 线收盘智能缓存、带 `48h/11h` 时间止损的因果影子账本与反事实纸面队列
  - `live-liq.js`：币安 USDⓈ-M `!forceOrder@arr` 全市场秒级实时强平流引擎（清算页实时统计 + 作战室 K 线爆仓气泡叠加）
  - `validation-view.js` / `multi-oi-collector.py` / `offline-validator.py`：五所永续 OI 与 8h 等效费率差聚合视图（Binance / Bybit / Hyperliquid / Bitget / OKX）及 NumPy 向量化大样本离线实证校准面板（`validation.json`）
  - `stock.js`：**「📈 股票」** 币安 TradFi 美股/ETF/独角兽/大宗商品永续合约终端（含美东盘前/盘中/盘后/夜盘状态雷达与板块热度）
  - `smc.js`：SMC 市场结构（BOS / CHoCH / OB / FVG / 未扫流动性池）、零前视波段锚定 AVWAP、72 柱成交量分布（POC / VAH-VAL / LVN 低阻通道）与风险收益速算模块
  - `rolling-scan.js` / `rolling-oi.js` / `radar.js` / `strong.js` / `ls-ratio.js` / `coin-evidence.js`：OI 异动扫描（含 `data.binance.vision` 浏览器直连扫描）、强势榜、大户多空比与证据面板
  - `whale.js` / `alpha.js` / `capview.js` / `cg.js`：Hyperliquid 巨鲸、币安 Alpha、OI/市值高控盘筛选（已隔离股票与同名山寨币碰撞）、CoinGlass 清算终端
  - `manifest.webmanifest` / `icon-180.png` / `icon-1024.png`：桌面/手机图标（`sw.js` 已下线，页面启动时会自动注销旧 Service Worker）

> **零后端即刻可用**：核心行情、K线、资金费率、多空比与交易决策全部由访客浏览器直连币安官方公开接口（`fapi.binance.com`、`fstream.binance.com`、`data.binance.vision`），无需任何后端服务器即可上线运行。

---

## 2. 快速上线部署（3 种任选）

### 方案 A：Cloudflare Pages / Netlify / Vercel（最省心，自带全球 CDN 与免费 HTTPS）
1. 将整个项目目录推入 Git 仓库（或直接打包上传静态目录）。
2. 构建设置：
   - **Build command（构建命令）**：留空（无需编译）
   - **Publish / Output directory（发布目录）**：`.`（项目根目录）
3. 发布完成后即可获得 `https://` 域名；也可绑定自定义域名。

### 方案 B：GitHub Pages（含覆盖更新 `alchemyoo/oi-radar` 说明）
1. 将全部前端代码（`index.html`、`decision.js`、`stock.js`、`smc.js`、`layout.js`、`layout.css`、`rolling-scan.js`、`whale.js`、`alpha.js`、`capview.js`、`cg.js`、`strong.js`、`coin-evidence.js`、`ls-ratio.js`、`cap-snapshot-collector.py`、`release.test.js` 等）提交至 GitHub 仓库 `main` 分支根目录。
2. **注意（针对已有定时采集机器人的仓库）**：若目标仓库（如 `alchemyoo/oi-radar`）后台有服务器每几分钟向 `main` 自动推送 `*.json` 快照，直接 `git push` 可能提示 `non-fast-forward` 冲突。推送前请先执行：
   ```bash
   git pull --rebase origin main
   git push origin main
   ```
   （合并时无需覆盖线上刚刷新的 `hl-whale-cache.json` / `cg-snapshot.json` 等实时缓存文件；若采集机上同时跑 `cap-snapshot-collector.py`，请同步更新采集机上的 `cap-snapshot-collector.py` 以隔离股票合约同名碰撞。）
3. 推送成功后，GitHub Pages 通常在 **1～2 分钟**内自动完成构建生效，届时强刷页面（`Ctrl + F5` 或无痕窗口）即可看到全新的 7 栏 **「🎯 决策」+「📈 股票」** 界面。

### 方案 C：自有云服务器（Nginx 静态托管）
将项目解压至例如 `/var/www/oi-radar`，参考 Nginx 配置（建议开启 HTTPS 以支持 PWA 与浏览器通知）：

```nginx
server {
    listen 443 ssl http2;
    server_name your-domain.com;

    # ssl_certificate /path/to/fullchain.pem;
    # ssl_certificate_key /path/to/privkey.pem;

    root /var/www/oi-radar;
    index index.html;

    location ~* \.json$ {
        add_header Cache-Control "no-cache, must-revalidate";
    }

    location / {
        try_files $uri $uri/ /index.html;
    }
}
```

### 2.4 静态部署包 `oi-radar-deploy.zip`、独立 `data` 快照分支与 `main` 源码分支边界

- **`main` 源码分支（纯代码与静态基线）**：仅保留前端与采集源码、回归测试、CI 门禁配置及一份离线兜底基线 JSON；**不再追踪二进制 `oi-radar-deploy.zip`，也不再接收后台每小时自动提交**，彻底避免 GitHub Desktop 推送冲突与 `.git` 仓库膨胀。
- **`data` 动态快照分支（自动高频采集专用）**：GitHub Actions 与 `tools/tokyo/*.sh` 通过 `tools/push_data_branch.sh` 将所有动态 JSON 快照原子推送至独立 `data` 分支；线上 GitHub Pages 访问时自动优先从 `data` 分支读取最新快照，暂不可达时透明回退同源基线文件。
- **`oi-radar-deploy.zip`（按需构建产物）**：已移出 Git 追踪（加入 `.gitignore`）。CI 每次在 `ci-quality-gate.yml` 自动构建校验并上传为可下载 Artifact；本地也可随时运行 `python3 tools/build_deploy_zip.py` 按需生成离线部署包。

---

## 3. 可选：定时快照更新任务（Python 3.10+）

项目根目录已内置一份完整的快照 JSON 文件，直接静态部署即可正常浏览全部页面（当静态快照超过 2 小时新鲜度窗口时，前端会自动将其降级标注为「历史归档快照」而绝不伪造实时状态）。若希望持续定时更新辅助板块快照，可按需配置以下脚本：

| 脚本文件 | 产出 JSON | 用途说明 |
| :--- | :--- | :--- |
| `oi-cache-collector.py` | `oi-radar-live.json` | 币安主流合约多周期 OI 服务端缓存（前端亦有 `⚡ 直连扫描` 兜底） |
| `cap-snapshot-collector.py` | `cap-snapshot.json` | CoinGecko 市值与 FDV 快照（已自动剔除 `TRADIFI_PERPETUAL` 股票合约防同名碰撞） |
| `hl-whale-collector.py` | `hl-whale-cache.json` | Hyperliquid 头部巨鲸多空持仓快照 |
| `alpha-card-collector.py` | `alpha-card-cache.json` | 币安 Alpha 代币列表与价格快照 |
| `cg-snapshot-collector.py` | `cg-snapshot.json` | 清算关键价位与多交易所聚合指标快照（逐行标注来源与新鲜度，严禁回退过期期权/巨鲸缓存） |
| `multi-oi-collector.py` | `multi-oi-snapshot.json` | 五所永续合约 OI 与 8h 等效资金费率极差快照（支持零依赖直连或 `--use-ccxt`） |
| `offline-validator.py` | `validation.json` / `meta-label-model.json` | NumPy 向量化历史四象限、评分校准、出场网格、AVWAP×筹码分布、5m 细粒度订单流与 Purged OOF LightGBM vs LR 元标签消融实证及模型产物 |

- **GitHub Actions 方式**：仓库已包含 `.github/workflows/oi-radar-cache.yml`、`.github/workflows/hl-whale-cache.yml`、`.github/workflows/offline-validation.yml` 与 `.github/workflows/ci-quality-gate.yml`，可在 Actions 页面手动触发或按需开启 `schedule` cron。
- **海外 Linux 服务器 `systemd` 方式**：参考 `tools/tokyo/` 目录下的 `.service`、`.timer` 与 `.sh` 模板（部署在可正常访问币安 API 的海外节点，如东京/新加坡区域）。

---

## 4. 本地预览与自动化测试

```bash
# 安装锁定的离线验证与多所采集 Python 依赖（可选）
python3 -m pip install -r requirements.txt

# 本地启动静态预览服务器
python3 -m http.server 8767

# 运行全量回归测试套件与部署包逐字节校验（需 Node.js 18+ 与 Python 3.10+）
node --test *.test.js
python3 tools/build_deploy_zip.py --verify-only
```
