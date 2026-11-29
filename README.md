# 美股盯盘助手 · US Stock Watch Assistant

[中文](#中文) | [English](#english)

一个 TradingView 风格的美股行情终端：长桥自选股同步、时段感知报价、日/周 K 线、全天分时，以及一个从 Pine Script 移植的「温度计」综合指标。深色界面、手机优先，作为 Muse 空间（全栈 Web 应用）运行。

A TradingView-style US stock watch terminal: Longbridge watchlist sync, session-aware quotes, daily/weekly candlesticks, a 24-hour intraday view, and a "thermometer" composite indicator ported from Pine Script. Dark theme, phone-first, built as a Muse Space (full-stack web artifact).

## 界面截图 · Screenshot

<!--
  上传截图后启用下一行：把界面截图命名为 screenshot.jpg，
  在仓库网页端进入 docs/ 目录用「Add file → Upload files」上传，然后删掉本注释块外层的 <!-- -->。
  To enable: upload a UI screenshot named screenshot.jpg into the docs/ folder
  (repo web UI → docs/ → Add file → Upload files), then uncomment the line below.
-->
<!-- ![界面截图 · UI screenshot](docs/screenshot.jpg) -->

*截图即将上传 · Screenshot coming soon.*

---

## 中文

### 功能

- **时段感知报价，最新者胜**：美股的报价头与自选行会对正盘 / 盘前 / 盘后 / 夜盘四路子报价按时间戳比较，显示最新的一路并标注「盘中 / 盘前 / 盘后 / 夜盘」；盘前、盘后、夜盘的涨跌幅相对正盘收盘价计算。价格按长桥口径显示 3 位小数。
- **K 线与分时**：日 K、周 K（红涨绿跌），均线 MA5/30/120/225；美股与加密为 24 小时北京时间全天分时（夜盘、盘前、正盘、盘后连成一整天），纵轴为相对昨收的收益率；自选行带分时走势缩略图。
- **温度计指标**：把 TradingView 上的 Pine Script 综合指标如实移植——RSI、WPR、CMO、随机指标、TSI 与 ADX 方向分量加权合成后经 EMA 平滑，以百分比显示（整数刻度 + 两位小数最新值），独立窗格与 K 线共用时间轴并双向同步十字光标；高温/低温门槛线、牛熊低温背景带、K 线温度染色、长均线（SMA）均可在设置面板调整，并提供一键恢复默认参数。移植已做过截断实测验证：只用截断日及以前的数据重算，历史温度逐根与全量结果一致——没有未来函数。
- **自选同步**：两个长桥自定义分组参与同步——一个分组的成员与顺序与 App 完全镜像，另一个只增不减（同步永不删除空间内手动添加的股票）。
- **增量刷新与历史**：报价、K 线、分时均为严格增量拉取（只取本地最后一根之后的新数据），新股自动回补约 5 年日 K；已存行情只增不删。
- **手机端一屏布局**：整页固定一屏不滚动，图表与自选上下排布，自动刷新默认开启（15 秒一轮）。

### 数据流

- **自选同步**走长桥 **MCP** 连接器（`connectors/custom.longbridge`），因为只有 MCP 通道能返回 App 内的自选显示顺序。
- **行情刷新**走长桥 **OpenAPI 直连**（`connectors/custom.longbridge-openapi`）：OAuth 2.0 Bearer 鉴权（无签名），分组走 HTTP，报价/K 线/分时走二进制 WebSocket 行情协议；只申请行情与自选范围，**不含任何交易权限**。
- BTC/ETH 长桥无行情，改走 Coinbase 公开接口（免 key）。

### 仓库结构

- `space/` — 空间本体：`client/`（React 前端）、`server/`（服务端动作、数据表结构、长桥直连客户端）、`drizzle/`（SQL 迁移）。
- `connectors/` — 空间调用的两个长桥连接器定义（文档 + API 客户端）。

### 运行说明

本代码按 **Muse 空间的运行方式**编写，依赖 Muse 的连接器与保险库机制，**不是**可独立部署的应用；搬到普通服务器需要少量适配。要跑起来你需要：

1. 一个长桥（Longbridge）账号，并注册你自己的 OpenAPI OAuth 应用；
2. 在 Muse 里通过保险库连接流程完成授权——凭证只存在 Muse 保险库中，**本仓库不包含任何凭证**（`.env.example` 只是变量名示意）；
3. 把 `space/server/src/actions.ts` 里的 `PRIMARY_SYNC_GROUP` / `WATCH_SYNC_GROUP` 两个常量改成你自己的分组名。默认种子自选为 QQQ.US、SPY.US、PLTR.US，可自行更换。

本仓库**不包含任何行情数据库**——只有代码、表结构与虚构的示例数据；行情在你自己的环境里从零拉取。作者的账户标识与凭证已全部移除。

---

## English

### Features

- **Session-aware quotes, latest wins**: for US stocks, the quote header and watchlist rows compare the regular / pre-market / post-market / overnight sub-quotes by timestamp and display whichever is newest, labelled 盘中 / 盘前 / 盘后 / 夜盘 (regular / pre / post / overnight). Extended-hours changes are computed against the regular-session close; prices are shown with 3 decimals, matching Longbridge.
- **Candlesticks & intraday**: daily and weekly candles (red up / green down) with MA5/30/120/225; a 24-hour Beijing-time intraday view for US stocks and crypto (overnight, pre-market, regular and post-market joined into one day) plotted as return vs. the previous close; per-row intraday sparkline thumbnails.
- **Thermometer indicator**: a faithful port of a Pine Script composite — RSI, WPR, CMO, stochastic, TSI and an ADX direction component, weighted and EMA-smoothed — displayed as a percentage (integer axis ticks, two-decimal latest value) in its own pane, sharing the time axis with the candle chart and with bidirectional crosshair sync. High/low threshold lines, bull/bear low-temperature background zones, optional candle colouring and a long SMA are all configurable in a settings panel with a one-click reset to defaults. The port was verified with a truncation test: recomputing from history cut off at past dates reproduces the full-history values bar for bar — no look-ahead.
- **Watchlist sync**: two Longbridge custom groups are synced — one mirrors membership and order from the app exactly, the other is union-only (sync never removes symbols added locally).
- **Incremental refresh & history**: quotes, candles and intraday data are strictly incremental (only data after the last local bar is fetched); newly added symbols are backfilled with ~5 years of daily candles; stored market data is append-only.
- **Phone-first one-screen layout**: the page fits a single screen without scrolling, charts above the watchlist, auto-refresh on by default (15-second cycle).

### Data flow

- **Watchlist sync** runs through the Longbridge **MCP** connector (`connectors/custom.longbridge`), because only the MCP channel returns the watchlist in the app's display order.
- **Market data refresh** runs through a direct **Longbridge OpenAPI** connection (`connectors/custom.longbridge-openapi`): OAuth 2.0 bearer auth (no signing), HTTP for watchlist groups, and the binary WebSocket quote protocol for quotes, candlesticks and intraday data. Only market-data and watchlist scopes are requested — **no trading permissions**.
- BTC/ETH symbols (which Longbridge carries no market data for) are fetched from the public Coinbase Exchange API instead (no key required).

### Repository layout

- `space/` — the Space itself: `client/` (React front end), `server/` (actions, schema, privileged Longbridge client), `drizzle/` (SQL migrations).
- `connectors/` — the two Longbridge connector definitions (docs + API clients) the Space talks to.

### Running it

This code is written for the **Muse Space runtime** and talks to Longbridge through Muse connectors and its secure vault; it is **not** a standalone deployable app, and moving it to a plain server takes some adaptation. To run it you need:

1. Your own Longbridge account, and your own OpenAPI OAuth application registered with Longbridge;
2. To connect it in Muse through the secure vault flow — credentials live only in the vault, and **no credentials of any kind are included in this repository** (`.env.example` only shows variable names);
3. To change the `PRIMARY_SYNC_GROUP` / `WATCH_SYNC_GROUP` constants in `space/server/src/actions.ts` to your own group names. The default seed symbols are QQQ.US, SPY.US and PLTR.US; change them as you like.

No market-data database is included in this repository — code, schema and fictional example payloads only; market data is fetched from scratch in your own environment. The author's account identifiers and credentials have been removed.

---

## 许可 · License

MIT
