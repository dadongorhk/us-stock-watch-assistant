// Actions for the Longbridge chart terminal.
//
// Market data comes from the user's authorized Longbridge connection.
// Since 2026-11-27 the primary channel is the DIRECT connection
// (custom.longbridge-openapi, OAuth Bearer with basic-market-data +
// watchlist scopes only — trade scopes were refused at authorize time
// and verified absent): refresh actions call the privileged handlers in
// server/src/privileged.ts, which fetch quotes / candlesticks /
// intraday over the official quote WebSocket (OTP-authenticated, no
// agent task, no model quota) and the watchlist groups over HTTP, then
// write through the same saveBundle path as before. The OAuth credential
// stays inside the connector's secure flow — actions never see a token
// (the privileged code only receives a one-time socket password from
// the connector helper). The previous MCP channel (custom.longbridge,
// via a spawned agent task + ingestMarketData) remains as the fallback:
// when the direct channel fails repeatedly, a circuit breaker (meta
// lb_direct_*) routes refreshes to the MCP task channel for 10 minutes
// instead of failing hard. The crypto symbols BTC/ETH keep their
// Coinbase direct path throughout. The client only ever reads cached
// rows from the DB.

import { defineAction, z, type ActionsModule, type Ctx } from "@hatch/space-sdk";
import { Privileged } from "@space/privileged";
import { asc, desc, eq, and, inArray, sql } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import * as schema from "./schema";

const PERIODS = ["1m", "5m", "15m", "30m", "60m", "day", "week", "month", "year"] as const;
// The user currently only wants day / week charts: the standalone intraday
// view was retired — today's intraday line now lives inside the day view
// (getChart for "day" also returns the latest session's intraday points and
// a day refresh also pulls intraday). getChart and refreshChart accept just
// these two periods, so no other period is displayed or fetched. PERIODS
// above still governs the ingest write path so previously cached rows of
// other periods remain storable/valid.
const CHART_PERIODS = ["day", "week"] as const;
type ChartPeriod = (typeof CHART_PERIODS)[number];

function candleCount(period: string): number {
  switch (period) {
    case "day":
      return 500;
    case "week":
      return 260;
    case "month":
      return 240;
    case "year":
      return 30;
    default:
      return 500; // minute periods
  }
}

/** Approximate seconds covered by one candle of the period (calendar time). */
function periodStepSeconds(period: string): number {
  switch (period) {
    case "1m":
      return 60;
    case "5m":
      return 5 * 60;
    case "15m":
      return 15 * 60;
    case "30m":
      return 30 * 60;
    case "60m":
      return 3600;
    case "week":
      return 7 * 24 * 3600;
    case "month":
      return 30 * 24 * 3600;
    case "year":
      return 365 * 24 * 3600;
    default:
      return 24 * 3600; // day
  }
}

/**
 * Fallback size for an incremental pull via the plain `candlesticks` tool:
 * enough bars to cover the gap since the last cached candle, plus overlap
 * so the still-forming last bar is re-fetched and corrected. Calendar-based,
 * so it overestimates across weekends/holidays — harmless, ingest dedupes
 * by timestamp.
 */
function incrementalCount(period: string, lastTs: number, nowSec: number): number {
  const elapsed = Math.max(0, nowSec - lastTs);
  const est = Math.ceil(elapsed / periodStepSeconds(period)) + 5;
  return Math.min(500, Math.max(10, est));
}

/**
 * Timestamps are stored as unix seconds. A refresh task occasionally hands
 * back milliseconds instead — normalize anything past the year-5138-in-seconds
 * mark down to seconds so the two units never mix in the cache again.
 */
function unixSeconds(v: number): number {
  return v > 100_000_000_000 ? Math.floor(v / 1000) : v;
}

/** Calendar date (YYYY-MM-DD) of an instant in America/New_York. */
function etDateOf(unixSec: number): string {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date(unixSec * 1000));
  const get = (type: string) =>
    parts.find((p) => p.type === type)?.value ?? "00";
  return `${get("year")}-${get("month")}-${get("day")}`;
}

interface CandleCacheInfo {
  count: number;
  lastTs: number;
}

/** Latest cached candle for a symbol/period, or null when nothing is stored. */
async function candleCacheInfo(
  ctx: Ctx,
  symbol: string,
  period: string,
): Promise<CandleCacheInfo | null> {
  const db = ctx.db<typeof schema>();
  const rows = await db
    .select({
      count: sql<number>`count(*)`,
      lastTs: sql<number | null>`max(${schema.candles.ts})`,
    })
    .from(schema.candles)
    .where(
      and(eq(schema.candles.symbol, symbol), eq(schema.candles.period, period)),
    );
  const row = rows[0];
  if (!row || row.count === 0 || row.lastTs == null) return null;
  return { count: row.count, lastTs: row.lastTs };
}

interface CandleCacheRange {
  count: number;
  firstTs: number;
  lastTs: number;
}

/** Full stored range (count + earliest/latest ts) for a symbol/period. */
async function candleCacheRange(
  ctx: Ctx,
  symbol: string,
  period: string,
): Promise<CandleCacheRange | null> {
  const db = ctx.db<typeof schema>();
  const rows = await db
    .select({
      count: sql<number>`count(*)`,
      firstTs: sql<number | null>`min(${schema.candles.ts})`,
      lastTs: sql<number | null>`max(${schema.candles.ts})`,
    })
    .from(schema.candles)
    .where(
      and(eq(schema.candles.symbol, symbol), eq(schema.candles.period, period)),
    );
  const row = rows[0];
  if (!row || row.count === 0 || row.firstTs == null || row.lastTs == null) {
    return null;
  }
  return { count: row.count, firstTs: row.firstTs, lastTs: row.lastTs };
}

/** UTC calendar date (YYYY-MM-DD) of a unix-second timestamp. */
function isoDateOfTs(ts: number): string {
  return new Date(ts * 1000).toISOString().slice(0, 10);
}

/** Normalize a user-typed symbol to canonical ticker.region form. */
function normalizeSymbol(raw: string): string | null {
  const s = raw.trim().toUpperCase().replace(/\s+/g, "");
  if (!s) return null;
  const stripZeros = (digits: string) => digits.replace(/^0+(?=\d)/, "");
  const withSuffix = s.match(/^([0-9A-Z][0-9A-Z.\-]*)\.(HK|US|SH|SZ|SG)$/);
  if (withSuffix) {
    const code = withSuffix[1] ?? "";
    const suffix = withSuffix[2] ?? "";
    const normalized = /^\d+$/.test(code) ? stripZeros(code) : code;
    return `${normalized}.${suffix}`;
  }
  if (/^\d+$/.test(s)) {
    if (s.length <= 5) return `${stripZeros(s)}.HK`;
    if (s.length === 6) {
      if (s.startsWith("6")) return `${s}.SH`;
      if (s.startsWith("0") || s.startsWith("3")) return `${s}.SZ`;
    }
    return null;
  }
  if (/^[A-Z][A-Z0-9.\-]*$/.test(s)) return `${s}.US`;
  return null;
}

// Longbridge returns built-in groups (all / us / hk / funds / va /
// holdings) alongside the user's own custom groups （常常看 / 债基 / IBKR …).
// Only custom groups become display sections in the watchlist; a symbol
// that belongs to no custom group is stored with groupName null and shown
// as ungrouped.
const SYSTEM_WATCHLIST_GROUPS = new Set([
  "all",
  "us",
  "hk",
  "funds",
  "va",
  "holdings",
]);

// The user only wants these two Longbridge custom groups synced into this
// space: every other group — the system "all" group included — is ignored
// on sync, and rows an earlier sync brought in from outside these two
// groups are removed from the watchlist. The two group names are set by the PRIMARY_SYNC_GROUP and
// WATCH_SYNC_GROUP constants below — change them to your own
// Longbridge watchlist group names. Membership is whatever the app's
// watchlist returns at sync time, so syncs must pass each group's
// member list verbatim, never a remembered layout. Matching is by
// group name.
//
// The two groups sync under different rules (user, 2026-11-27):
// - 主要持仓 is authoritative on MEMBERSHIP: a sync replaces its
//   membership with the Longbridge list exactly; a synced row that
//   drops out of both groups leaves the watchlist.
// - 观察持仓 is union-only （只增不减）: a sync only ADDS the Longbridge
//   members to the stored membership — it never removes one, so stocks
//   the user added inside this space (which default into 观察持仓）
//   survive every sync.
// - ORDER mirrors the payload exactly (final mechanism, user
//   2026-11-27 18:48): syncs only ever arrive through the MCP sync
//   task (custom.longbridge connector), whose watchlist order IS
//   the Longbridge app's display order — so 主要持仓's stored order
//   is replaced by the payload order verbatim, existing members
//   re-ordered included; 观察持仓's order is the payload members
//   first (payload order), then members that exist only in the
//   space (manual adds) in their stored relative order. The direct
//   HTTP watchlist must never feed a sync: its array order differs
//   from the app's display order (PLTR first vs QQQ first) and its
//   payload carries no field that reproduces the app order
//   (verified by a full field-by-field dump — see DATA-PLAN), which
//   is why the direct sync path (syncDirect) is disabled and
//   syncWatchlist always spawns the MCP task. Quotes/candlestick
//   refreshes are unaffected: they stay on the direct channel.
//   A group missing from a sync payload leaves that group's stored
//   membership untouched, so a partial payload can never empty a
//   group — and both group tabs render even at zero members.
const PRIMARY_SYNC_GROUP = "主要持仓";
const WATCH_SYNC_GROUP = "观察持仓";
const SYNCED_WATCHLIST_GROUPS = new Set([PRIMARY_SYNC_GROUP, WATCH_SYNC_GROUP]);

// The default tab ranking while the group sort UI is hidden (user,
// 2026-11-27): 主要持仓 first, 观察持仓 second. These two keys always lead
// the ranking; any saved user ranking and then first-appearance order
// decide the rest.
const DEFAULT_GROUP_ORDER = ["g:主要持仓", "g:观察持仓"];

// Longbridge provides no market data for the two crypto symbols
// BTCUSD.HAS.US / ETHUSD.HAS.US (verified 2026-11-27: its
// quote/candlesticks return nothing for them), so every refresh for these
// symbols goes to the Coinbase Exchange public API instead (no key
// required; ticker / stats / candles verified live 2026-11-27). Kraken /
// OKX public APIs are reachable fallbacks; Binance is region-blocked and
// must not be used. Routing is by symbol only, never by watchlist group,
// so the symbols keep using Coinbase whichever synced group they sit in
// alongside Longbridge-fed US stocks. The stored symbols keep their
// Longbridge watchlist form; the map gives the Coinbase product id and
// the display names (Coinbase has no static-info endpoint and Longbridge
// returns none for these symbols either).
const CRYPTO_PRODUCTS: Record<
  string,
  { product: string; nameCn: string; nameEn: string }
> = {
  "BTCUSD.HAS.US": { product: "BTC-USD", nameCn: "比特币", nameEn: "Bitcoin" },
  "ETHUSD.HAS.US": { product: "ETH-USD", nameCn: "以太坊", nameEn: "Ethereum" },
};

function isCryptoSymbol(symbol: string): boolean {
  return symbol in CRYPTO_PRODUCTS;
}

/**
 * Stable key for the watchlist section (tab) a row belongs to: "holding"
 * for the pinned holdings section, "g:<name>" for a Longbridge custom
 * group, "ungrouped" for everything else. The client uses the same keys
 * for its group tabs and the moveGroupUp action.
 */
function groupKeyOf(item: { source: string; groupName: string | null }): string {
  if (item.source === "holding") return "holding";
  if (item.groupName && !SYSTEM_WATCHLIST_GROUPS.has(item.groupName)) {
    return `g:${item.groupName}`;
  }
  return "ungrouped";
}

/**
 * Ranking of the group tabs. While the sort UI is hidden the built-in
 * default leads （主要持仓 first, 观察持仓 second), then the user's own
 * saved ranking (meta `group_order`, written by moveGroupUp), then groups
 * missing from both rank in the order they first appear in the
 * sortOrder-sorted rows — so a fresh sync that introduces a new group
 * appends it at the end instead of reshuffling the rest. A Longbridge
 * sync never touches the `group_order` key.
 */
async function groupRankMap(
  ctx: Ctx,
  items: { source: string; groupName: string | null }[],
): Promise<Map<string, number>> {
  const db = ctx.db<typeof schema>();
  const row = (
    await db
      .select()
      .from(schema.meta)
      .where(eq(schema.meta.key, "group_order"))
      .limit(1)
  )[0];
  let stored: string[] = [];
  if (row) {
    try {
      const parsed: unknown = JSON.parse(row.value);
      if (Array.isArray(parsed)) {
        stored = parsed.filter((x): x is string => typeof x === "string");
      }
    } catch {
      stored = [];
    }
  }
  const rank = new Map<string, number>();
  for (const key of DEFAULT_GROUP_ORDER) {
    if (!rank.has(key)) rank.set(key, rank.size);
  }
  for (const key of stored) {
    if (!rank.has(key)) rank.set(key, rank.size);
  }
  for (const item of items) {
    const key = groupKeyOf(item);
    if (!rank.has(key)) rank.set(key, rank.size);
  }
  return rank;
}

const CONNECTOR_HOWTO = [
  "行情数据只能通过已授权的只读连接器获取，命令格式：",
  "python3 ~/workspace/custom-connectors/custom.longbridge/bin/client.py call-tool --name <工具名> --arguments-file <参数文件路径>",
  "先把参数 JSON 写到 ~/workspace/custom-connectors/custom.longbridge/calls/ 目录下的一个新文件里，再运行命令。",
  "命令 stdout 是一个 JSON 对象，真实数据在 content[0].text 里（它本身是一个 JSON 字符串，需要再解析一次）。",
  "接口返回的数字都是字符串，写入前转成 number；ISO 时间字符串转成 unix 秒（整数）。",
  "只允许调用 quote、candlesticks、history_candlesticks_by_date、history_candlesticks_by_offset、intraday、static_info、watchlist 这几个只读工具。禁止调用任何交易、订单、资产类工具，禁止下单。",
  "全部数据整理好后，只调用一次本空间的 ingestMarketData 动作写入，不要分多次调用。",
].join("\n");

// How a refresh task fetches the crypto symbols (BTC/ETH) from Coinbase.
// Coinbase daily candles are UTC-day buckets [ts, low, high, open, close,
// volume] in descending order, max 300 buckets per candles request — page
// with start/end (ISO 8601) when more are needed.
const COINBASE_HOWTO = [
  "BTC/ETH 的行情改走 Coinbase Exchange 公开接口（免 key，长桥不提供这两个代码的行情）：",
  "基础地址 https://api.exchange.coinbase.com，用 curl 或 python3 (urllib) 直接请求即可，不要用长桥连接器查这两个代码，也不要用 Binance（地区限制不可用）。",
  "代码对应：BTCUSD.HAS.US → 产品 BTC-USD（比特币 / Bitcoin），ETHUSD.HAS.US → 产品 ETH-USD（以太坊 / Ethereum）。",
  "GET /products/{产品}/ticker 返回 {price, volume(24h), time(ISO)}；GET /products/{产品}/stats 返回 24h 的 open/high/low/last/volume（都是字符串）。",
  "GET /products/{产品}/candles?granularity=86400 返回日 K 数组 [ts, low, high, open, close, volume]（UTC 日界、倒序排列，ts 是 unix 秒）；granularity=60 是分钟 K，格式相同。单个 candles 请求最多返回 300 根，需要更多时用 start / end 参数（ISO 8601）分段多次取再合并去重。",
  "数字都是字符串 / 数字混合，写入前统一转成 number；ISO 时间转 unix 秒（整数）。",
].join("\n");

/**
 * Task instructions for building one crypto symbol's quote + static entry
 * from Coinbase. The quote's OHLC comes from the current UTC-day candle so
 * it agrees with the stored day candles (and with the day view's live
 * candle synthesis); prevClose is the previous UTC day's close, which is
 * what the change % is measured against for a 24/7 market.
 */
function cryptoQuoteSteps(symbol: string): string[] {
  const info = CRYPTO_PRODUCTS[symbol];
  if (!info) return [];
  return [
    `· ${symbol}（Coinbase 产品 ${info.product}）：请求 /products/${info.product}/ticker 和 /products/${info.product}/candles?granularity=86400（取回的数组倒序，第一根是当前 UTC 日未走完的日 K，第二根是上一个完整 UTC 日）。quote 填：lastDone=ticker 的 price，open/high/low=第一根日 K 的 open/high/low，prevClose=第二根日 K 的 close，volume=ticker 的 volume，turnover=null，tradeStatus="Normal"，quoteTs=ticker 的 time 转 unix 秒。static 填：{"symbol":"${symbol}","nameCn":"${info.nameCn}","nameEn":"${info.nameEn}","exchange":"Coinbase","currency":"USD","lotSize":null,"epsTtm":null,"bps":null,"dividendYield":null,"totalShares":null}。`,
  ];
}

async function spawnTask(
  ctx: Ctx,
  message: string,
  dedupeKey: string,
): Promise<string | null> {
  const result = await ctx.agent.spawnTask(message, {
    expectsAction: "ingestMarketData",
    dedupeKey,
  });
  if (!result.ok) return null;
  // Dedupe can hand back a task that has ALREADY finished (proven in the
  // build sandbox, 2026-11-27: after a sync task completed, repeated
  // syncWatchlist calls kept returning that same completed task id, so
  // no new sync ever ran — while the client polled the old task, saw
  // "completed" instantly and flashed 同步完成 with nothing changed;
  // this is the user's 一下子说更新完成 report). A genuinely fresh task
  // cannot already be completed/failed — these agent tasks take
  // minutes — so when the returned task is finished, force a real fresh
  // spawn under a one-off dedupe key. A still-running task is returned
  // as-is, so double-clicks keep deduping onto the in-flight task.
  try {
    const s = await ctx.agent.status(result.taskId);
    if (s.status === "completed" || s.status === "failed") {
      const retry = await ctx.agent.spawnTask(message, {
        expectsAction: "ingestMarketData",
        dedupeKey: `${dedupeKey}:${Date.now()}`,
      });
      if (retry.ok) return retry.taskId;
    }
  } catch {
    // Status unavailable — keep the spawned task id.
  }
  return result.taskId;
}

function quotesTaskMessage(symbols: string[]): string {
  const lbSymbols = symbols.filter((s) => !isCryptoSymbol(s));
  const cryptoSymbols = symbols.filter((s) => isCryptoSymbol(s));
  const lines = [
    "任务：刷新以下股票的最新报价和静态信息，写入长桥行情图表空间。",
    `股票代码（共 ${symbols.length} 只）：${symbols.join(", ")}`,
    "",
  ];
  if (lbSymbols.length > 0) {
    lines.push(
      CONNECTOR_HOWTO,
      "",
      "具体步骤：",
      `1. 调用 quote 工具，参数 {"symbols": ${JSON.stringify(lbSymbols)}}（一次调用全部代码，不要逐个调用）。`,
      `2. 调用 static_info 工具，参数 {"symbols": ${JSON.stringify(lbSymbols)}}。`,
    );
  }
  if (cryptoSymbols.length > 0) {
    lines.push(
      ...(lbSymbols.length > 0 ? [""] : []),
      COINBASE_HOWTO,
      "",
      lbSymbols.length > 0
        ? "以下币圈代码不要走长桥（长桥无行情），按 Coinbase 接口取数，与上面的 quotes/statics 合并到同一次 ingestMarketData 调用里："
        : "具体步骤（全部代码都是币圈代码，只走 Coinbase）：",
      ...cryptoSymbols.flatMap((s) => cryptoQuoteSteps(s)),
    );
  }
  lines.push(
    `${lbSymbols.length > 0 ? "3" : "最后"}. 调用 ingestMarketData，参数格式：`,
    '{"quotes":[{"symbol":"AAPL.US","lastDone":230.5,"prevClose":228.1,"open":229,"high":231.2,"low":228.4,"volume":1000000,"turnover":230000000,"tradeStatus":"Normal","quoteTs":1700000000,"preLastDone":230.8,"preTs":1699990000,"postLastDone":230.4,"postTs":1700010000}],"statics":[{"symbol":"AAPL.US","nameCn":"苹果","nameEn":"Apple Inc.","exchange":"NASDAQ","currency":"USD","lotSize":1,"epsTtm":6.1,"bps":3.5,"dividendYield":0.005,"totalShares":15000000000}],"note":"报价刷新"}',
    "字段对应：quote 的 last_done→lastDone、prev_close→prevClose、trade_status→tradeStatus、timestamp→quoteTs（unix 秒）；美股 quote 还带 pre_market / post_market 子对象（盘前/盘后报价）：pre_market.last_done→preLastDone、pre_market.timestamp→preTs（unix 秒）、post_market.last_done→postLastDone、post_market.timestamp→postTs（unix 秒）；若 quote 还带夜盘子对象（字段名可能是 over_night_quote / over_night / overnight，以接口实际返回为准），同样映射：其 last_done→nightLastDone、timestamp→nightTs（unix 秒）。子对象缺失或为空时对应字段填 null；static_info 的 name_cn→nameCn、name_en→nameEn、lot_size→lotSize、eps_ttm→epsTtm、dividend_yield→dividendYield（空字符串转 null）、total_shares→totalShares。",
  );
  return lines.join("\n");
}

function chartTaskMessage(
  symbol: string,
  period: ChartPeriod,
  cache: CandleCacheInfo | null,
): string {
  // The day view embeds today's intraday line, so a day refresh also pulls
  // the intraday points and ingests them in the same call.
  const withIntraday = period === "day";
  // US symbols: the embedded panel shows the full 24-hour trading cycle, so
  // the intraday pull must include the overnight, pre-market and post-market
  // sessions (trade_sessions "all" — verified live 2026-11-27: SPY.US
  // returned points starting 20:00 ET, the overnight open). The session
  // date is the ET trading date: the overnight leg (20:00–04:00 ET) belongs
  // to the trading day it ends in, which is the ET date of (last point
  // + 4h). ingestMarketData re-derives the same date server-side, so a
  // slip here cannot misgroup the points.
  const isUS = symbol.endsWith(".US");
  const intradayStep = isUS
    ? `调用 intraday 工具，参数 {"symbol": "${symbol}", "trade_sessions": "all"}，取当前交易日的全部分时点：夜盘（美东前一日 20:00 开始）、盘前、盘中、盘后都要包含（日 K 视图内嵌分时图按全天 24 小时展示要用）。返回点数较多（最多约 1440 个），如果一次返回被截断，用 _jq 分片（每次约 400 个点）多取几次再按 timestamp 合并去重。`
    : `调用 intraday 工具，参数 {"symbol": "${symbol}"}，取今天全部分时点（日 K 视图内嵌今日分时图要用）。`;
  const intradayNote = isUS
    ? "intraday 的 timestamp→ts（unix 秒），avg_price→avgPrice；sessionDate 取美东交易日：把最后一个分时点的 timestamp 加 4 小时，再按美东时间取其日期部分（夜盘 20:00 到次日 04:00 的点归属其结束当天的交易日）。分时点为空时省略 intraday 字段。"
    : "intraday 的 timestamp→ts（unix 秒），avg_price→avgPrice；sessionDate 取第一个分时点 timestamp 的日期部分（前 10 个字符）。分时点为空时省略 intraday 字段。";
  const lines = [
    `任务：刷新 ${symbol} 的图表数据（周期：${period}）${withIntraday ? "、今日分时" : ""}和最新报价，写入长桥行情图表空间。`,
    "",
    CONNECTOR_HOWTO,
    "",
    "具体步骤：",
    `1. 调用 quote 工具，参数 {"symbols": ["${symbol}"]}。`,
  ];
  if (cache) {
    // Incremental pull: history is already stored locally, so only fetch the
    // window from the last cached candle forward. Include that last candle
    // itself — it may still be forming and needs its final values.
    const nowSec = Math.floor(Date.now() / 1000);
    const lastIso = new Date(cache.lastTs * 1000).toISOString();
    const startDate = new Date((cache.lastTs - 24 * 3600) * 1000)
      .toISOString()
      .slice(0, 10);
    const endDate = new Date((nowSec + 24 * 3600) * 1000)
      .toISOString()
      .slice(0, 10);
    const fallbackCount = incrementalCount(period, cache.lastTs, nowSec);
    lines.push(
      `本地数据库已存有该股 ${cache.count} 根 ${period} K 线，最后一根的时间戳是 ${cache.lastTs}（${lastIso}）。历史数据不要重复拉取，只拉最后一根之后的新数据：`,
      `2. 优先调用 history_candlesticks_by_date 工具，参数 {"symbol": "${symbol}", "period": "${period}", "start": "${startDate}", "end": "${endDate}"}，只取这个日期区间内的 K 线。`,
      `   如果该工具报错或返回空数组，改用 candlesticks 工具兜底，参数 {"symbol": "${symbol}", "period": "${period}", "count": ${fallbackCount}}（只取最近 ${fallbackCount} 根）。`,
      `3. 把拿到的 K 线按 timestamp 转成 unix 秒后，只保留 ts >= ${cache.lastTs} 的（包含最后一根，它可能还没走完，需要用最新值覆盖），按时间升序排列。`,
      ...(withIntraday ? [`4. 再${intradayStep}`] : []),
      `${withIntraday ? "5" : "4"}. 调用 ingestMarketData，参数格式：`,
      `{"quotes":[<同报价刷新里的 quotes 元素格式>],"candles":{"symbol":"${symbol}","period":"${period}","points":[{"ts":1795400000,"open":34.9,"high":35.24,"low":34.62,"close":34.9,"volume":136362387,"turnover":4764422039}]}${withIntraday ? `,"intraday":{"symbol":"${symbol}","sessionDate":"2026-11-27","points":[{"ts":1795740600,"price":26.56,"avgPrice":26.39,"volume":3717091,"turnover":98094680.56}]}` : ""},"note":"增量刷新 ${symbol} ${period}"}`,
      "candlesticks / history_candlesticks_by_date 的 timestamp→ts（unix 秒），其余字段同名对应。写入是按时间戳增量合并：新时间戳追加、同时间戳覆盖，历史不会重复也不会丢失。",
      ...(withIntraday ? [intradayNote] : []),
      `如果过滤后一根新 K 线都没有（例如休市），仍然调用一次 ingestMarketData${withIntraday ? "（带 quotes 和 intraday）" : "，只带 quotes"}，note 写 "增量刷新 ${symbol} ${period}：无新K线"。`,
    );
  } else {
    lines.push(
      `本地数据库还没有该股的 ${period} K 线，这次全量拉取并存入本地，之后刷新只拉增量：`,
      `2. 调用 candlesticks 工具，参数 {"symbol": "${symbol}", "period": "${period}", "count": ${candleCount(period)}}。`,
      ...(withIntraday ? [`3. 再${intradayStep}`] : []),
      `${withIntraday ? "4" : "3"}. 调用 ingestMarketData，参数格式：`,
      `{"quotes":[<同报价刷新里的 quotes 元素格式>],"candles":{"symbol":"${symbol}","period":"${period}","points":[{"ts":1795400000,"open":34.9,"high":35.24,"low":34.62,"close":34.9,"volume":136362387,"turnover":4764422039}]}${withIntraday ? `,"intraday":{"symbol":"${symbol}","sessionDate":"2026-11-27","points":[{"ts":1795740600,"price":26.56,"avgPrice":26.39,"volume":3717091,"turnover":98094680.56}]}` : ""},"note":"K线刷新 ${symbol} ${period}"}`,
      "candlesticks 的 timestamp→ts（unix 秒），其余字段同名对应。K 线按时间升序传入。",
      ...(withIntraday ? [intradayNote] : []),
    );
  }
  return lines.join("\n");
}

function syncTaskMessage(): string {
  return [
    "任务：只同步用户在长桥 App 里「主要持仓」和「观察持仓」这两个自选分组的股票，并刷新它们的报价和静态信息，写入长桥行情图表空间。",
    "请按分组名识别这两个分组。分组里具体有哪些股票以 watchlist 接口这次返回的为准，不要按记忆假设成员：成员以后可能再变，哪组返回什么就原样同步什么。",
    "",
    CONNECTOR_HOWTO,
    "",
    "具体步骤：",
    "1. 调用 watchlist 工具，参数 {}。返回是分组数组，每组有 id、name 和 securities（每只含 symbol）。",
    "2. 只取 name 恰好是「主要持仓」或「观察持仓」的两个分组（保持接口返回的先后顺序，主要持仓在前）。其余任何分组——包括 all（全部股票）、us、hk、funds、va、holdings 等系统分组，以及其他自定义分组——一律忽略，不要把它们的股票带进来。如果这两个分组一个都找不到，不要调用 ingestMarketData，直接结束并在结果里说明没找到这两个分组。",
    "3. 汇总这两个分组的 symbol（去重，最多取前 60 只）。注意：这个去重汇总列表只用于下面的报价/静态信息调用，绝不能拿它的顺序当分组顺序写进 watchlistGroups——分组顺序只认每组 securities 数组本身的原始顺序。",
    '4. 调用 quote 工具，参数 {"symbols": [<这两个分组的全部 symbol，但不含 BTCUSD.HAS.US 和 ETHUSD.HAS.US>]}（一次调用）。',
    '5. 调用 static_info 工具，参数 {"symbols": [<同上，不含 BTCUSD.HAS.US 和 ETHUSD.HAS.US>]}（一次调用）。',
    "5b. 如果分组里包含 BTCUSD.HAS.US 或 ETHUSD.HAS.US（实测现在在观察持仓组里）：这两个代码长桥没有行情，不要放进第 4、5 步的长桥调用里，改走 Coinbase 取报价和静态信息（见下方 Coinbase 说明），与长桥的结果合并到同一次 ingestMarketData 调用里。它们与美股的数据来源不同、互不影响。注意 watchlist 返回的币圈代码形如 BTCUSD.HAS（不带 .US 后缀），写入 watchlistGroups 时要用空间里存的 BTCUSD.HAS.US / ETHUSD.HAS.US。",
    "",
    COINBASE_HOWTO,
    ...cryptoQuoteSteps("BTCUSD.HAS.US"),
    ...cryptoQuoteSteps("ETHUSD.HAS.US"),
    "",
    "6. 调用 ingestMarketData，参数格式：",
    '{"watchlistGroups":[{"name":"主要持仓","symbols":["QQQ.US","PLTR.US"]},{"name":"观察持仓","symbols":["BTCUSD.HAS.US","ETHUSD.HAS.US"]}],"quotes":[...],"statics":[...],"note":"自选同步（仅主要持仓/观察持仓）"}',
    "quotes/statics 的字段格式与报价刷新任务相同（last_done→lastDone 等映射照旧；美股 quote 的 pre_market/post_market 子对象也要带上：pre_market.last_done→preLastDone、pre_market.timestamp→preTs、post_market.last_done→postLastDone、post_market.timestamp→postTs，均为 unix 秒，子对象缺失时填 null；若 quote 带夜盘子对象（over_night_quote / over_night / overnight），其 last_done→nightLastDone、timestamp→nightTs 一并带上）。watchlistGroups 只传「主要持仓」和「观察持仓」这两组，分组名一个字都不要改。每组的 symbols 必须逐字复制该组 securities 数组的原始顺序和完整成员：不许按代码字母排序、不许按行情顺序重排、不许把新加入的股票挪到最前面——服务端按全镜像存顺序：主要持仓的存储顺序会被你传的顺序整体替换（包括已在空间里的老成员重排），观察持仓则把你传的成员按你的顺序排在前面、空间里手动添加的股票保留在后面。MCP 通道返回的顺序与长桥 App 显示顺序一致，所以必须逐字复制原始顺序，传错顺序空间里的顺序就是错的。调用 ingestMarketData 之前，对照原始 watchlist 输出复核一遍每组的第一只和最后一只是否一致（举例：2026-11-27 15:54 实测主要持仓顺序为 QQQ.US、PLTR.US、CRCL.US、TSLA.US、RKLB.US、NVDA.US、GOOGL.US、NOK.US、MRAAY.US，村田制作所 MRAAY.US 在最后第 9 位；成员与顺序都以这次接口返回为准，这个例子只用来帮你发现顺序被改动的情况——如果你的列表里 MRAAY.US 跑到了第一位，就是顺序被改动了，必须按 securities 原始顺序重排后再写入）。同一只股票同时在两组里时，两组都要带上它，不要因为它已在前一组出现就从后一组删掉。两个分组都要完整传：少传一组，服务端会保留那组现有的成员不动（主要持仓以长桥为准、整体替换；观察持仓只增不减——服务端会把长桥的成员并入空间里已有的观察持仓，空间里手动添加的股票不会被同步删掉），但报价就刷新不到缺失的那组了。",
    "7. 无论你判断两个分组的成员和之前相比有没有变化，都必须调用第 6 步的 ingestMarketData 把这次读到的两个分组完整写入——界面和服务端靠这次写入确认同步真正生效（写入时间会被记录并与本次同步的开始时间比对）；只读不写、或中途放弃不写，都会被如实判定为同步失败，用户会看到红色的同步失败提示。如果 watchlist 调用报错、返回为空、或两个分组都找不到，先原样重试一次 watchlist 调用；重试后仍失败就直接结束，不要编造分组数据写入，也不要假装同步成功。",
  ].join("\n");
}

async function ensureSeeded(ctx: Ctx) {
  const db = ctx.db<typeof schema>();
  const flag = await db
    .select()
    .from(schema.meta)
    .where(eq(schema.meta.key, "seeded"))
    .limit(1);
  if (flag.length > 0) return;
  const seeds = ["QQQ.US", "SPY.US", "PLTR.US"];
  for (let i = 0; i < seeds.length; i++) {
    const symbol = seeds[i];
    if (!symbol) continue;
    await db
      .insert(schema.watchItems)
      .values({ symbol, source: "holding", sortOrder: i })
      .onConflictDoNothing();
  }
  await db
    .insert(schema.meta)
    .values({ key: "seeded", value: "1" })
    .onConflictDoNothing();
}

async function watchSymbols(ctx: Ctx): Promise<string[]> {
  const db = ctx.db<typeof schema>();
  const rows = await db
    .select({ symbol: schema.watchItems.symbol })
    .from(schema.watchItems)
    .orderBy(asc(schema.watchItems.sortOrder), asc(schema.watchItems.id));
  return rows.map((r) => r.symbol);
}

const quoteOut = z.object({
  lastDone: z.number().nullable(),
  prevClose: z.number().nullable(),
  open: z.number().nullable(),
  high: z.number().nullable(),
  low: z.number().nullable(),
  volume: z.number().nullable(),
  turnover: z.number().nullable(),
  tradeStatus: z.string().nullable(),
  quoteTs: z.number().nullable(),
  preLastDone: z.number().nullable(),
  preTs: z.number().nullable(),
  postLastDone: z.number().nullable(),
  postTs: z.number().nullable(),
  nightLastDone: z.number().nullable(),
  nightTs: z.number().nullable(),
  fetchedAt: z.string().nullable(),
});

const okResponse = z.object({
  ok: z.literal(true),
  taskId: z.string().nullable(),
});

// Per-symbol report of the backfillHistory action (hoisted + annotated
// so the handler's `ok: true` keeps its literal type).
const backfillResponse = z.object({
  ok: z.literal(true),
  targetStart: z.string(),
  results: z.array(
    z.object({
      symbol: z.string(),
      dayFirst: z.string().nullable(),
      dayCount: z.number(),
      dayAdded: z.number(),
      weekFirst: z.string().nullable(),
      weekCount: z.number(),
      weekAdded: z.number(),
      error: z.string().nullable(),
    }),
  ),
});

const ingestRequest = z.object({
      quotes: z
        .array(
          z.object({
            symbol: z.string().min(1).max(20),
            lastDone: z.number().nullable().optional(),
            prevClose: z.number().nullable().optional(),
            open: z.number().nullable().optional(),
            high: z.number().nullable().optional(),
            low: z.number().nullable().optional(),
            volume: z.number().nullable().optional(),
            turnover: z.number().nullable().optional(),
            tradeStatus: z.string().nullable().optional(),
            quoteTs: z.number().int().nullable().optional(),
            preLastDone: z.number().nullable().optional(),
            preTs: z.number().int().nullable().optional(),
            postLastDone: z.number().nullable().optional(),
            postTs: z.number().int().nullable().optional(),
            nightLastDone: z.number().nullable().optional(),
            nightTs: z.number().int().nullable().optional(),
          }),
        )
        .max(100)
        .optional(),
      statics: z
        .array(
          z.object({
            symbol: z.string().min(1).max(20),
            nameCn: z.string().nullable().optional(),
            nameEn: z.string().nullable().optional(),
            exchange: z.string().nullable().optional(),
            currency: z.string().nullable().optional(),
            lotSize: z.number().int().nullable().optional(),
            epsTtm: z.number().nullable().optional(),
            bps: z.number().nullable().optional(),
            dividendYield: z.number().nullable().optional(),
            totalShares: z.number().nullable().optional(),
          }),
        )
        .max(100)
        .optional(),
      candles: z
        .object({
          symbol: z.string().min(1).max(20),
          period: z.enum(PERIODS),
          points: z
            .array(
              z.object({
                ts: z.number().int(),
                open: z.number(),
                high: z.number(),
                low: z.number(),
                close: z.number(),
                volume: z.number(),
                turnover: z.number(),
              }),
            )
            .max(1100),
        })
        .optional(),
      intraday: z
        .object({
          symbol: z.string().min(1).max(20),
          sessionDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
          points: z
            .array(
              z.object({
                ts: z.number().int(),
                price: z.number(),
                avgPrice: z.number().nullable().optional(),
                volume: z.number(),
                turnover: z.number(),
              }),
            )
            .max(1500),
        })
        .optional(),
      watchlistGroups: z
        .array(
          z.object({
            name: z.string().max(100),
            symbols: z.array(z.string().min(1).max(20)).max(200),
          }),
        )
        .max(20)
        .optional(),
      note: z.string().max(200).optional(),
});

type IngestArgs = z.infer<typeof ingestRequest>;

const ingestResponse = z.object({
  ok: z.literal(true),
  quotesSaved: z.number(),
  staticsSaved: z.number(),
  candlesSaved: z.number(),
  intradaySaved: z.number(),
  watchItemsAdded: z.number(),
});

/**
 * The one write path for all market data: Longbridge refresh tasks call
 * it through the ingestMarketData action, and the Coinbase crypto path
 * calls it directly after its privileged fetch. Upserts quotes, statics,
 * candles, intraday points and watchlist groups.
 */
async function saveBundle(
  ctx: Ctx,
  args: IngestArgs,
): Promise<z.infer<typeof ingestResponse>> {
      const db = ctx.db<typeof schema>();
      const now = new Date();
      let quotesSaved = 0;
      let staticsSaved = 0;
      let candlesSaved = 0;
      let intradaySaved = 0;
      let watchItemsAdded = 0;
      // Set when this payload actually applied at least one synced
      // watchlist group; recorded in meta as last_watchlist_sync_at so
      // getSyncStatus can prove to the client that a sync landed (the
      // sync agent task can end "completed" without ever ingesting —
      // when that happened the capsule still flashed 同步完成 while
      // 主要持仓 stayed unchanged, user report 2026-11-27).
      let watchlistSyncApplied = false;

      const runChunks = async (stmts: BatchItem<"sqlite">[]) => {
        for (let i = 0; i < stmts.length; i += 200) {
          const chunk = stmts.slice(i, i + 200);
          const [first, ...rest] = chunk;
          if (first) await db.batch([first, ...rest]);
        }
      };

      if (args.quotes && args.quotes.length > 0) {
        // Extended-hours (pre/post) fields merge instead of overwrite:
        // a payload that carries no pre/post data for a symbol (Coinbase
        // crypto bundles, an MCP task that found none) must not erase
        // the stored values — the client gates display on the stored
        // timestamps, so keeping the last known values is safe and no
        // stored market data is ever deleted by a refresh.
        const existingQuotes = await db
          .select()
          .from(schema.quotes)
          .where(
            inArray(
              schema.quotes.symbol,
              args.quotes.map((q) => q.symbol),
            ),
          );
        const existingBySymbol = new Map(
          existingQuotes.map((r) => [r.symbol, r]),
        );
        const stmts: BatchItem<"sqlite">[] = args.quotes.map((q) => {
          const prev = existingBySymbol.get(q.symbol);
          const merged = {
            symbol: q.symbol,
            lastDone: q.lastDone ?? null,
            prevClose: q.prevClose ?? null,
            open: q.open ?? null,
            high: q.high ?? null,
            low: q.low ?? null,
            volume: q.volume ?? null,
            turnover: q.turnover ?? null,
            tradeStatus: q.tradeStatus ?? null,
            quoteTs: q.quoteTs != null ? unixSeconds(q.quoteTs) : null,
            preLastDone: q.preLastDone ?? prev?.preLastDone ?? null,
            preTs:
              (q.preTs != null ? unixSeconds(q.preTs) : null) ??
              prev?.preTs ??
              null,
            postLastDone: q.postLastDone ?? prev?.postLastDone ?? null,
            postTs:
              (q.postTs != null ? unixSeconds(q.postTs) : null) ??
              prev?.postTs ??
              null,
            nightLastDone: q.nightLastDone ?? prev?.nightLastDone ?? null,
            nightTs:
              (q.nightTs != null ? unixSeconds(q.nightTs) : null) ??
              prev?.nightTs ??
              null,
            fetchedAt: now,
          };
          return db
            .insert(schema.quotes)
            .values(merged)
            .onConflictDoUpdate({
              target: schema.quotes.symbol,
              set: {
                lastDone: merged.lastDone,
                prevClose: merged.prevClose,
                open: merged.open,
                high: merged.high,
                low: merged.low,
                volume: merged.volume,
                turnover: merged.turnover,
                tradeStatus: merged.tradeStatus,
                quoteTs: merged.quoteTs,
                preLastDone: merged.preLastDone,
                preTs: merged.preTs,
                postLastDone: merged.postLastDone,
                postTs: merged.postTs,
                nightLastDone: merged.nightLastDone,
                nightTs: merged.nightTs,
                fetchedAt: now,
              },
            });
        });
        await runChunks(stmts);
        quotesSaved = args.quotes.length;
      }

      if (args.statics && args.statics.length > 0) {
        const stmts: BatchItem<"sqlite">[] = args.statics.map((s) =>
          db
            .insert(schema.statics)
            .values({
              symbol: s.symbol,
              nameCn: s.nameCn ?? null,
              nameEn: s.nameEn ?? null,
              exchange: s.exchange ?? null,
              currency: s.currency ?? null,
              lotSize: s.lotSize ?? null,
              epsTtm: s.epsTtm ?? null,
              bps: s.bps ?? null,
              dividendYield: s.dividendYield ?? null,
              totalShares: s.totalShares ?? null,
              fetchedAt: now,
            })
            .onConflictDoUpdate({
              target: schema.statics.symbol,
              set: {
                nameCn: s.nameCn ?? null,
                nameEn: s.nameEn ?? null,
                exchange: s.exchange ?? null,
                currency: s.currency ?? null,
                lotSize: s.lotSize ?? null,
                epsTtm: s.epsTtm ?? null,
                bps: s.bps ?? null,
                dividendYield: s.dividendYield ?? null,
                totalShares: s.totalShares ?? null,
                fetchedAt: now,
              },
            }),
        );
        await runChunks(stmts);
        staticsSaved = args.statics.length;
      }

      if (args.candles && args.candles.points.length > 0) {
        const { symbol, period, points } = args.candles;
        const stmts: BatchItem<"sqlite">[] = points.map((p) =>
          db
            .insert(schema.candles)
            .values({
              symbol,
              period,
              ts: unixSeconds(p.ts),
              open: p.open,
              high: p.high,
              low: p.low,
              close: p.close,
              volume: p.volume,
              turnover: p.turnover,
            })
            .onConflictDoUpdate({
              target: [schema.candles.symbol, schema.candles.period, schema.candles.ts],
              set: {
                open: p.open,
                high: p.high,
                low: p.low,
                close: p.close,
                volume: p.volume,
                turnover: p.turnover,
              },
            }),
        );
        await runChunks(stmts);
        candlesSaved = points.length;
        await db
          .insert(schema.meta)
          .values({
            key: `candles_fetched:${symbol}:${period}`,
            value: now.toISOString(),
          })
          .onConflictDoUpdate({
            target: schema.meta.key,
            set: { value: now.toISOString() },
          });
        // Prune minute candles older than 10 days to bound DB growth.
        if (["1m", "5m", "15m", "30m", "60m"].includes(period)) {
          const cutoff = Math.floor(now.getTime() / 1000) - 10 * 24 * 3600;
          await db
            .delete(schema.candles)
            .where(
              and(
                eq(schema.candles.symbol, symbol),
                eq(schema.candles.period, period),
                sql`${schema.candles.ts} < ${cutoff}`,
              ),
            );
        }
      }

      if (args.intraday && args.intraday.points.length > 0) {
        const { symbol, points } = args.intraday;
        let { sessionDate } = args.intraday;
        if (symbol.endsWith(".US")) {
          // US points are fetched with trade_sessions=all, so they start
          // with the overnight session at 20:00 ET on the previous calendar
          // day. The trading date is the ET date of (last point + 4h) —
          // overnight points before midnight ET belong to the session that
          // ends that morning. Re-derive it here so the stored grouping
          // never depends on the refresh task getting the rule right.
          const maxTs = Math.max(...points.map((p) => unixSeconds(p.ts)));
          sessionDate = etDateOf(maxTs + 4 * 3600);
        }
        // Replace the symbol's intraday cache with the latest session only.
        await db
          .delete(schema.intradayPoints)
          .where(eq(schema.intradayPoints.symbol, symbol));
        const stmts: BatchItem<"sqlite">[] = points.map((p) =>
          db.insert(schema.intradayPoints).values({
            symbol,
            sessionDate,
            ts: unixSeconds(p.ts),
            price: p.price,
            avgPrice: p.avgPrice ?? null,
            volume: p.volume,
            turnover: p.turnover,
          }),
        );
        await runChunks(stmts);
        intradaySaved = points.length;
        await db
          .insert(schema.meta)
          .values({
            key: `candles_fetched:${symbol}:intraday`,
            value: now.toISOString(),
          })
          .onConflictDoUpdate({
            target: schema.meta.key,
            set: { value: now.toISOString() },
          });
      }

      if (args.watchlistGroups && args.watchlistGroups.length > 0) {
        // Only the user's two chosen Longbridge groups sync into this
        // space （主要持仓 / 观察持仓）: every other group in the payload —
        // system groups like "all" included — is ignored entirely, so
        // nothing outside those two groups is ever added by a sync.
        const syncedGroups = args.watchlistGroups.filter((g) =>
          SYNCED_WATCHLIST_GROUPS.has(g.name),
        );
        if (syncedGroups.length > 0) watchlistSyncApplied = true;
        // Effective membership per group after this sync (see the rules
        // at SYNCED_WATCHLIST_GROUPS): 主要持仓's membership is the
        // payload list when the payload carries it; 观察持仓's is the
        // union of the stored membership and the payload list. A group
        // absent from the payload keeps its stored membership, so a
        // partial payload can never empty a group or delete its local
        // members. (Membership and ORDER are computed together below:
        // the payload order is mirrored — see mergeOrder's callers.)
        const normalizeList = (symbols: string[]): string[] => {
          const out: string[] = [];
          const seen = new Set<string>();
          for (const raw of symbols) {
            const symbol = normalizeSymbol(raw) ?? raw;
            if (seen.has(symbol)) continue;
            seen.add(symbol);
            out.push(symbol);
          }
          return out;
        };
        const payloadByGroup = new Map<string, string[]>();
        for (const group of syncedGroups) {
          if (!payloadByGroup.has(group.name)) {
            payloadByGroup.set(group.name, normalizeList(group.symbols));
          }
        }
        const storedMemberRows =
          syncedGroups.length > 0
            ? await db
                .select()
                .from(schema.watchItemGroups)
                .where(
                  sql`${schema.watchItemGroups.groupName} in (${sql.join(
                    [...SYNCED_WATCHLIST_GROUPS].map((n) => sql`${n}`),
                    sql`, `,
                  )})`,
                )
                .orderBy(
                  asc(schema.watchItemGroups.sortOrder),
                  asc(schema.watchItemGroups.id),
                )
            : [];
        const storedByGroup = new Map<string, string[]>();
        for (const row of storedMemberRows) {
          const list = storedByGroup.get(row.groupName) ?? [];
          if (!list.includes(row.symbol)) list.push(row.symbol);
          storedByGroup.set(row.groupName, list);
        }
        // Effective ORDER per group (full mirror of the payload —
        // see the rules at SYNCED_WATCHLIST_GROUPS): sync payloads
        // only ever come from the MCP sync task, whose order is the
        // Longbridge app's display order, so the payload order is
        // authoritative and re-orders existing members too.
        const effectiveByGroup = new Map<string, string[]>();
        // 主要持仓： membership AND order = the payload list verbatim
        // when the payload carries the group (full mirror: adds,
        // removals and re-orders of existing members all follow it).
        const primaryPayload = payloadByGroup.get(PRIMARY_SYNC_GROUP);
        effectiveByGroup.set(
          PRIMARY_SYNC_GROUP,
          primaryPayload
            ? [...primaryPayload]
            : (storedByGroup.get(PRIMARY_SYNC_GROUP) ?? []),
        );
        // 观察持仓 (union-only): membership = stored ∪ payload;
        // order = payload members first, in payload order, then
        // members that exist only in the space (manual adds) in
        // their stored relative order. Nothing is ever removed.
        const watchPayload = payloadByGroup.get(WATCH_SYNC_GROUP);
        const watchStored = storedByGroup.get(WATCH_SYNC_GROUP) ?? [];
        const watchPayloadSet = new Set(watchPayload ?? []);
        effectiveByGroup.set(WATCH_SYNC_GROUP, [
          ...(watchPayload ?? []),
          ...watchStored.filter((s) => !watchPayloadSet.has(s)),
        ]);

        // Placement list for the synced rows' positions and
        // primary-group labels: 主要持仓's effective list first,
        // then 观察持仓's (a symbol in both takes its primary
        // groupName from 主要持仓； the membership rows written
        // below still record it in every group it belongs to).
        // Existing synced rows DO take their position from this
        // list — see the ordered construction below.
        const desired: { symbol: string; groupName: string | null }[] = [];
        const placed = new Set<string>();
        const place = (symbol: string, groupName: string | null) => {
          if (placed.has(symbol)) return;
          placed.add(symbol);
          desired.push({ symbol, groupName });
        };
        for (const name of [PRIMARY_SYNC_GROUP, WATCH_SYNC_GROUP]) {
          for (const symbol of effectiveByGroup.get(name) ?? []) {
            place(symbol, name);
          }
        }
        const inSync = new Set(desired.map((d) => d.symbol));

        const allRows = await db
          .select()
          .from(schema.watchItems)
          .orderBy(asc(schema.watchItems.sortOrder), asc(schema.watchItems.id));

        // Rows an earlier sync brought in (source "longbridge") that are
        // no longer inside either group's EFFECTIVE membership leave the
        // watchlist — that is what "don't sync the rest" means for rows
        // already here. Because 观察持仓's effective membership is a
        // union, a row that sits in 观察持仓 (locally added stocks
        // included) is never deleted by a sync; a row dropped from
        // 主要持仓 and absent from 观察持仓 is. Holdings and manual adds
        // are not sync products and are never deleted. The deletion only
        // runs when the payload actually contained at least one of the
        // two groups: a payload with neither (the task could not read
        // them) must not wipe the list.
        let existingRows = allRows;
        if (syncedGroups.length > 0) {
          const stale = allRows.filter(
            (r) => r.source === "longbridge" && !inSync.has(r.symbol),
          );
          if (stale.length > 0) {
            await runChunks(
              stale.map((r) =>
                db
                  .delete(schema.watchItems)
                  .where(eq(schema.watchItems.id, r.id)),
              ),
            );
            const staleIds = new Set(stale.map((r) => r.id));
            existingRows = allRows.filter((r) => !staleIds.has(r.id));
          }
        }
        const existingBySymbol = new Map(
          existingRows.map((r) => [r.symbol, r]),
        );

        // Final order (full mirror of the payload): holdings stay
        // pinned on top in their current order (they are not in any
        // Longbridge group); then every row inside a synced group's
        // EFFECTIVE membership takes the position of the placement
        // list (desired) — 主要持仓's block in exact payload order,
        // then 观察持仓's block (payload members in payload order,
        // space-only members after, in stored order) — so existing
        // members are re-ordered by a sync exactly as the app shows
        // them; rows outside both groups (manual adds not in
        // 观察持仓， ungrouped rows) keep their stored relative order
        // after the synced blocks. A sync never touches a holding's
        // group.
        const ordered: { symbol: string; groupName: string | null }[] = [];
        const queued = new Set<string>();
        for (const row of existingRows) {
          if (row.source !== "holding") continue;
          queued.add(row.symbol);
          ordered.push({ symbol: row.symbol, groupName: row.groupName ?? null });
        }
        for (const d of desired) {
          if (queued.has(d.symbol)) continue;
          queued.add(d.symbol);
          ordered.push(d);
        }
        for (const row of existingRows) {
          if (queued.has(row.symbol)) continue;
          queued.add(row.symbol);
          // A kept row that is in neither group's effective membership
          // but still carries a synced group as its primary label has
          // left that group in Longbridge （主要持仓 mirrors the app's
          // membership). Rows the sync may not delete (source "manual")
          // otherwise kept that stale label forever — e.g. GOOGL.US,
          // added by hand before it joined 主要持仓， would have stayed
          // labelled 主要持仓 after Longbridge dropped it. Clear the
          // label so the row falls back to 未分组 instead of pretending
          // the synced group still holds it.
          ordered.push({
            symbol: row.symbol,
            groupName:
              row.groupName != null &&
              SYNCED_WATCHLIST_GROUPS.has(row.groupName)
                ? null
                : (row.groupName ?? null),
          });
        }

        const stmts: BatchItem<"sqlite">[] = [];
        ordered.forEach((entry, idx) => {
          const existing = existingBySymbol.get(entry.symbol);
          if (!existing) {
            stmts.push(
              db.insert(schema.watchItems).values({
                symbol: entry.symbol,
                source: "longbridge",
                groupName: entry.groupName,
                sortOrder: idx,
              }),
            );
            watchItemsAdded++;
          } else if (
            existing.sortOrder !== idx ||
            (existing.groupName ?? null) !== entry.groupName
          ) {
            stmts.push(
              db
                .update(schema.watchItems)
                .set({ sortOrder: idx, groupName: entry.groupName })
                .where(eq(schema.watchItems.id, existing.id)),
            );
          }
        });
        await runChunks(stmts);

        // Memberships: a symbol can sit in both synced groups at once in
        // the Longbridge app, but watch_items.groupName above only
        // records the first group. When the payload carried at least one
        // synced group, replace the membership rows for both synced
        // names with the EFFECTIVE lists computed above — 主要持仓
        // mirrors Longbridge's membership and order verbatim,
        // 观察持仓 is the stored ∪ payload union with the payload
        // members first in payload order, so
        // this write can add 观察持仓 members but never removes one, and
        // both groups keep a (possibly empty) membership set the client
        // renders as permanent tabs. A payload with neither group (read
        // failure) leaves memberships untouched, like the rows above.
        if (syncedGroups.length > 0) {
          const memberStmts: BatchItem<"sqlite">[] = [
            db
              .delete(schema.watchItemGroups)
              .where(
                sql`${schema.watchItemGroups.groupName} in (${sql.join(
                  [...SYNCED_WATCHLIST_GROUPS].map((n) => sql`${n}`),
                  sql`, `,
                )})`,
              ),
          ];
          for (const name of [PRIMARY_SYNC_GROUP, WATCH_SYNC_GROUP]) {
            (effectiveByGroup.get(name) ?? []).forEach((symbol, idx) => {
              memberStmts.push(
                db
                  .insert(schema.watchItemGroups)
                  .values({ symbol, groupName: name, sortOrder: idx })
                  .onConflictDoNothing(),
              );
            });
          }
          await runChunks(memberStmts);
        }
      }

      await db
        .insert(schema.meta)
        .values({ key: "last_ingest_at", value: now.toISOString() })
        .onConflictDoUpdate({
          target: schema.meta.key,
          set: { value: now.toISOString() },
        });
      if (watchlistSyncApplied) {
        await db
          .insert(schema.meta)
          .values({ key: "last_watchlist_sync_at", value: now.toISOString() })
          .onConflictDoUpdate({
            target: schema.meta.key,
            set: { value: now.toISOString() },
          });
      }
      if (args.note) {
        await db
          .insert(schema.meta)
          .values({ key: "last_ingest_note", value: args.note })
          .onConflictDoUpdate({
            target: schema.meta.key,
            set: { value: args.note },
          });
      }

      ctx.invalidateQueries();
      return {
        ok: true as const,
        quotesSaved,
        staticsSaved,
        candlesSaved,
        intradaySaved,
        watchItemsAdded,
      };
}

/**
 * Deterministic Coinbase refresh for one crypto symbol: the privileged
 * handler fetches and normalizes the bundle host-side, then the bundle is
 * written through the same saveBundle path as Longbridge ingests. No
 * background agent is involved, so a crypto refresh completes inside the
 * action call (the client sees taskId null and refetches on the server's
 * invalidateQueries). Mode "intraday" also brings the current cycle's
 * minute points, so the watchlist sparkline thumbnails advance on the
 * same per-round cadence as the quotes.
 */
async function refreshCryptoQuote(ctx: Ctx, symbol: string): Promise<void> {
  const info = CRYPTO_PRODUCTS[symbol];
  if (!info) return;
  const bundle = await ctx.executePrivileged(Privileged.fetchCoinbaseBundle, {
    product: info.product,
    mode: "intraday",
  });
  await saveBundle(ctx, {
    quotes: [
      {
        symbol,
        lastDone: bundle.quote.lastDone,
        prevClose: bundle.quote.prevClose,
        open: bundle.quote.open,
        high: bundle.quote.high,
        low: bundle.quote.low,
        volume: bundle.quote.volume,
        turnover: null,
        tradeStatus: "Normal",
        quoteTs: bundle.quote.quoteTs,
      },
    ],
    statics: [
      {
        symbol,
        nameCn: info.nameCn,
        nameEn: info.nameEn,
        exchange: "Coinbase",
        currency: "USD",
        lotSize: null,
        epsTtm: null,
        bps: null,
        dividendYield: null,
        totalShares: null,
      },
    ],
    intraday: bundle.intraday
      ? {
          symbol,
          sessionDate: bundle.intraday.sessionDate,
          points: bundle.intraday.points,
        }
      : undefined,
    note: `Coinbase 刷新 ${symbol}`,
  });
}

async function refreshCryptoChart(
  ctx: Ctx,
  symbol: string,
  period: ChartPeriod,
): Promise<void> {
  const info = CRYPTO_PRODUCTS[symbol];
  if (!info) return;
  const cache = await candleCacheInfo(ctx, symbol, period);
  const bundle = await ctx.executePrivileged(Privileged.fetchCoinbaseBundle, {
    product: info.product,
    mode: "chart",
    period,
    lastCandleTs: cache?.lastTs ?? null,
  });
  await saveBundle(ctx, {
    quotes: [
      {
        symbol,
        lastDone: bundle.quote.lastDone,
        prevClose: bundle.quote.prevClose,
        open: bundle.quote.open,
        high: bundle.quote.high,
        low: bundle.quote.low,
        volume: bundle.quote.volume,
        turnover: null,
        tradeStatus: "Normal",
        quoteTs: bundle.quote.quoteTs,
      },
    ],
    statics: [
      {
        symbol,
        nameCn: info.nameCn,
        nameEn: info.nameEn,
        exchange: "Coinbase",
        currency: "USD",
        lotSize: null,
        epsTtm: null,
        bps: null,
        dividendYield: null,
        totalShares: null,
      },
    ],
    candles:
      bundle.candles && bundle.candles.length > 0
        ? { symbol, period, points: bundle.candles }
        : undefined,
    intraday: bundle.intraday
      ? {
          symbol,
          sessionDate: bundle.intraday.sessionDate,
          points: bundle.intraday.points,
        }
      : undefined,
    note: `Coinbase 刷新 ${symbol} ${period}`,
  });
}

// ---------------------------------------------------------------------------
// Longbridge DIRECT channel (custom.longbridge-openapi) — the primary
// refresh path for quotes/candlesticks since 2026-11-27. The privileged
// handlers do the actual fetching (WebSocket for market data); these
// helpers shape the results into saveBundle calls, and the circuit
// breaker below decides when a refresh skips the direct attempt and
// goes straight to the MCP fallback task. Watchlist SYNC deliberately
// does NOT use this channel (user, 2026-11-27 18:48): the direct HTTP
// watchlist's in-group order is not the app's display order and cannot
// be corrected from any payload field, so syncWatchlist always spawns
// the MCP sync task — the only channel whose order matches the app.
// The "direct:<epochMs>" id handling below stays so taskStatus /
// getSyncStatus can still resolve ids recorded by the brief direct-
// sync experiment earlier that day.
// ---------------------------------------------------------------------------

const DIRECT_TASK_PREFIX = "direct:";

function isDirectTaskId(id: string | null): boolean {
  return id != null && id.startsWith(DIRECT_TASK_PREFIX);
}

async function getMetaValue(ctx: Ctx, key: string): Promise<string | null> {
  const db = ctx.db<typeof schema>();
  const row = (
    await db
      .select()
      .from(schema.meta)
      .where(eq(schema.meta.key, key))
      .limit(1)
  )[0];
  return row?.value ?? null;
}

async function setMetaValue(ctx: Ctx, key: string, value: string) {
  const db = ctx.db<typeof schema>();
  await db
    .insert(schema.meta)
    .values({ key, value })
    .onConflictDoUpdate({
      target: schema.meta.key,
      set: { value },
    });
}

/** Circuit breaker: 3 consecutive direct failures open it for 10 minutes. */
async function directBreakerOpen(ctx: Ctx): Promise<boolean> {
  const until = Number((await getMetaValue(ctx, "lb_direct_breaker_until")) ?? 0);
  return Number.isFinite(until) && until > Date.now();
}

async function recordDirectSuccess(ctx: Ctx) {
  await setMetaValue(ctx, "lb_direct_fail_streak", "0");
  await setMetaValue(ctx, "lb_direct_breaker_until", "0");
}

async function recordDirectFailure(ctx: Ctx) {
  const streak =
    Number((await getMetaValue(ctx, "lb_direct_fail_streak")) ?? 0) + 1;
  await setMetaValue(ctx, "lb_direct_fail_streak", String(streak));
  if (streak >= 3) {
    await setMetaValue(
      ctx,
      "lb_direct_breaker_until",
      String(Date.now() + 10 * 60_000),
    );
  }
}

/** Direct-channel quote shape -> the flat ingest quote shape. */
interface DirectQuote {
  symbol: string;
  lastDone: number | null;
  prevClose: number | null;
  open: number | null;
  high: number | null;
  low: number | null;
  volume: number | null;
  turnover: number | null;
  tradeStatus: string | null;
  quoteTs: number | null;
  preMarket: { lastDone: number | null; ts: number | null } | null;
  postMarket: { lastDone: number | null; ts: number | null } | null;
  overnight: { lastDone: number | null; ts: number | null } | null;
}

function flattenDirectQuote(q: DirectQuote) {
  return {
    symbol: q.symbol,
    lastDone: q.lastDone,
    prevClose: q.prevClose,
    open: q.open,
    high: q.high,
    low: q.low,
    volume: q.volume,
    turnover: q.turnover,
    tradeStatus: q.tradeStatus,
    quoteTs: q.quoteTs,
    preLastDone: q.preMarket?.lastDone ?? null,
    preTs: q.preMarket?.ts ?? null,
    postLastDone: q.postMarket?.lastDone ?? null,
    postTs: q.postMarket?.ts ?? null,
    nightLastDone: q.overnight?.lastDone ?? null,
    nightTs: q.overnight?.ts ?? null,
  };
}

/** Direct batch refresh of quotes + statics for Longbridge symbols. */
async function fetchDirectQuotes(
  ctx: Ctx,
  symbols: string[],
  note: string,
): Promise<void> {
  const bundle = await ctx.executePrivileged(Privileged.fetchLongbridgeBundle, {
    mode: "quotes",
    symbols,
  });
  await saveBundle(ctx, {
    quotes: bundle.quotes.map(flattenDirectQuote),
    statics: bundle.statics,
    note,
  });
}

/**
 * Direct batch refresh of today's intraday for every Longbridge watchlist
 * symbol (the data behind the watchlist sparkline thumbnails). One
 * privileged call — the handler walks the symbols sequentially on a
 * single throttled session — then each returned series lands through the
 * shared saveBundle path. Symbols the channel returns nothing for keep
 * their stored points: saveBundle only replaces a symbol's intraday when
 * a payload carries that symbol, so a partial or failed round never
 * blanks a thumbnail.
 */
async function fetchDirectIntradayAll(
  ctx: Ctx,
  symbols: string[],
): Promise<void> {
  const bundle = await ctx.executePrivileged(Privileged.fetchLongbridgeBundle, {
    mode: "intradayAll",
    symbols,
  });
  for (const series of bundle.intradays ?? []) {
    if (series.points.length === 0) continue;
    await saveBundle(ctx, {
      intraday: {
        symbol: series.symbol,
        sessionDate: series.sessionDate,
        points: series.points,
      },
      note: "分时刷新（直连）",
    });
  }
}

/** Direct chart refresh for one Longbridge symbol (quote + candles [+ intraday]). */
async function fetchDirectChart(
  ctx: Ctx,
  symbol: string,
  period: ChartPeriod,
  cache: CandleCacheInfo | null,
): Promise<void> {
  const bundle = await ctx.executePrivileged(Privileged.fetchLongbridgeBundle, {
    mode: "chart",
    symbol,
    period,
    lastCandleTs: cache?.lastTs ?? null,
  });
  await saveBundle(ctx, {
    quotes: bundle.quotes.map(flattenDirectQuote),
    candles:
      bundle.candles && bundle.candles.length > 0
        ? { symbol, period, points: bundle.candles }
        : undefined,
    intraday: bundle.intraday
      ? { symbol, sessionDate: bundle.intraday.sessionDate, points: bundle.intraday.points }
      : undefined,
    note: `直连刷新 ${symbol} ${period}`,
  });
}

const SPARK_MAX_POINTS = 60;

/**
 * Downsample one symbol's stored intraday points into the sparkline
 * series getOverview ships per watchlist row: each point carries its
 * unix-second timestamp alongside the return in percent vs the prev
 * close (the same basis as the big intraday panel — 0 is the prev
 * close), evenly strided to at most SPARK_MAX_POINTS points with the
 * first and last points always kept, values rounded to 3 decimals so
 * the list payload stays light. The timestamps let the client map
 * every row onto ONE shared day window (the big panel's 24-hour
 * Beijing-time cycle) instead of stretching each row's own data range
 * across the box — rows whose data starts late or ends early leave
 * the corresponding part of the box blank, so the same moment lands
 * on the same x in every row. No prev close (or no points) yields an
 * empty series, which the client renders as a blank placeholder.
 */
function sparkSeries(
  points: { ts: number; price: number }[],
  prevClose: number | null,
): { ts: number; v: number }[] {
  if (!prevClose || prevClose === 0 || points.length === 0) return [];
  const toPoint = (p: { ts: number; price: number }) => ({
    ts: p.ts,
    v: Math.round((((p.price - prevClose) / prevClose) * 100) * 1000) / 1000,
  });
  if (points.length <= SPARK_MAX_POINTS) return points.map(toPoint);
  const step = (points.length - 1) / (SPARK_MAX_POINTS - 1);
  const out: { ts: number; v: number }[] = [];
  for (let i = 0; i < SPARK_MAX_POINTS; i++) {
    const p = points[Math.round(i * step)];
    if (p) out.push(toPoint(p));
  }
  return out;
}

// ---------------------------------------------------------------------------
// 温度计指标 (thermometer indicator), ported bar-for-bar from the user's
// TradingView Pine script (2026-11-28, code version as pasted — defaults
// len=14, long=120, cool1=25, cool2=15, threshold1=80 hidden, threshold2=25
// shown). Six momentum components are normalized to 0–100 and combined
// with the code's raw (untransformed) values — the script computes
// non-linear transforms (rsiValue, wrValue, …) but never uses them in the
// composite, and the user confirmed building it as written:
//
//   index_raw = RSI(14)·0.1 + (WPR(14)+100)·0.2 + ((CMO(14)+100)/2)·0.05
//             + Stoch(14)·0.2 + ((TSI(7,14)+1)/2·100)·0.25
//             + ((RSI(ADX(14,18),14)·sign(close−open)+100)/2)·0.15
//   index     = EMA(index_raw, 3)
//
// All smoothing follows Pine semantics: RMA is Wilder smoothing seeded
// with the SMA of the first `len` values, EMA is seeded the same way with
// alpha 2/(len+1); series stay null until every input exists (Pine's na),
// so the early stretch of a 500-bar history simply has no temperature.
// The settings are user-adjustable in the space (a panel mirroring the
// TV inputs dialog) and persist in the meta table under
// `thermo_settings`; every read path recomputes from the stored candles
// with the current settings — no new external data is ever fetched.
// Calibration anchor from the user's TV screenshot: QQQ daily
// 2026-11-27 close 650.99 → temperature 42.85, SMA120 709.92.
// ---------------------------------------------------------------------------

const thermoSettingsZ = z.object({
  len: z.number().int().min(2).max(200),
  bg: z.boolean(),
  bg2: z.boolean(),
  cool1: z.number().int().min(0).max(100),
  cool2: z.number().int().min(0).max(100),
  longplot: z.boolean(),
  long: z.number().int().min(2).max(500),
  showThreshold1: z.boolean(),
  threshold1: z.number().int().min(0).max(100),
  showThreshold2: z.boolean(),
  threshold2: z.number().int().min(0).max(100),
});
type ThermoSettings = z.infer<typeof thermoSettingsZ>;

// Defaults strictly from the pasted code's input defaults (NOT the
// 70/60 the user currently runs in TV — he chose the code version and
// will adjust in the panel himself).
const THERMO_DEFAULTS: ThermoSettings = {
  len: 14,
  bg: true,
  bg2: true,
  cool1: 25,
  cool2: 15,
  longplot: false,
  long: 120,
  showThreshold1: false,
  threshold1: 80,
  showThreshold2: true,
  threshold2: 25,
};

async function loadThermoSettings(ctx: Ctx): Promise<ThermoSettings> {
  const db = ctx.db<typeof schema>();
  const row = (
    await db
      .select()
      .from(schema.meta)
      .where(eq(schema.meta.key, "thermo_settings"))
      .limit(1)
  )[0];
  if (!row) return THERMO_DEFAULTS;
  try {
    const parsed = thermoSettingsZ.safeParse({
      ...THERMO_DEFAULTS,
      ...(JSON.parse(row.value) as Record<string, unknown>),
    });
    return parsed.success ? parsed.data : THERMO_DEFAULTS;
  } catch {
    return THERMO_DEFAULTS;
  }
}

type NumSeries = (number | null)[];

/**
 * EMA with Pine seeding: the first value is the SMA of the first `len`
 * non-null inputs, then alpha = 2/(len+1) recursion. Null inputs are
 * skipped (state carries, output stays null) — sources here only have
 * leading nulls, matching Pine's warm-up.
 */
function emaSeries(src: NumSeries, len: number): NumSeries {
  const out: NumSeries = new Array<number | null>(src.length).fill(null);
  const alpha = 2 / (len + 1);
  let ema: number | null = null;
  let seedSum = 0;
  let seedCount = 0;
  for (let i = 0; i < src.length; i++) {
    const v = src[i];
    if (v == null) continue;
    if (ema == null) {
      seedSum += v;
      seedCount++;
      if (seedCount === len) {
        ema = seedSum / len;
        out[i] = ema;
      }
    } else {
      ema = alpha * v + (1 - alpha) * ema;
      out[i] = ema;
    }
  }
  return out;
}

/** Wilder smoothing (Pine ta.rma): SMA seed, then alpha = 1/len. */
function rmaSeries(src: NumSeries, len: number): NumSeries {
  const out: NumSeries = new Array<number | null>(src.length).fill(null);
  const alpha = 1 / len;
  let rma: number | null = null;
  let seedSum = 0;
  let seedCount = 0;
  for (let i = 0; i < src.length; i++) {
    const v = src[i];
    if (v == null) continue;
    if (rma == null) {
      seedSum += v;
      seedCount++;
      if (seedCount === len) {
        rma = seedSum / len;
        out[i] = rma;
      }
    } else {
      rma = alpha * v + (1 - alpha) * rma;
      out[i] = rma;
    }
  }
  return out;
}

/** Pine ta.rsi over any source series (close, or ADX for the directional leg). */
function rsiSeries(src: NumSeries, len: number): NumSeries {
  const n = src.length;
  const up: NumSeries = new Array<number | null>(n).fill(null);
  const down: NumSeries = new Array<number | null>(n).fill(null);
  for (let i = 1; i < n; i++) {
    const a = src[i];
    const b = src[i - 1];
    if (a == null || b == null) continue;
    const ch = a - b;
    up[i] = Math.max(ch, 0);
    down[i] = Math.max(-ch, 0);
  }
  const rmaUp = rmaSeries(up, len);
  const rmaDown = rmaSeries(down, len);
  return src.map((_, i) => {
    const u = rmaUp[i];
    const d = rmaDown[i];
    if (u == null || d == null) return null;
    if (d === 0) return u > 0 ? 100 : null;
    return 100 - 100 / (1 + u / d);
  });
}

/** Pine ta.cmo: raw (unsmoothed) sums of up/down changes over `len` bars. */
function cmoSeries(close: number[], len: number): NumSeries {
  const n = close.length;
  const out: NumSeries = new Array<number | null>(n).fill(null);
  // Prefix sums of positive / negative change magnitudes (change at
  // index i is close[i] − close[i−1], defined from i = 1).
  const pos = new Array<number>(n).fill(0);
  const neg = new Array<number>(n).fill(0);
  for (let i = 1; i < n; i++) {
    const ch = (close[i] ?? 0) - (close[i - 1] ?? 0);
    pos[i] = (pos[i - 1] ?? 0) + Math.max(ch, 0);
    neg[i] = (neg[i - 1] ?? 0) + Math.max(-ch, 0);
  }
  for (let i = len; i < n; i++) {
    // Window of the last `len` changes: indices i−len+1 … i.
    const upSum = (pos[i] ?? 0) - (pos[i - len] ?? 0);
    const downSum = (neg[i] ?? 0) - (neg[i - len] ?? 0);
    const total = upSum + downSum;
    out[i] = total === 0 ? null : (100 * (upSum - downSum)) / total;
  }
  return out;
}

/** Pine ta.tsi: momentum double-EMA smoothed (long first, then short), −1…1. */
function tsiSeries(close: number[], short: number, long: number): NumSeries {
  const n = close.length;
  const mom: NumSeries = new Array<number | null>(n).fill(null);
  const absMom: NumSeries = new Array<number | null>(n).fill(null);
  for (let i = 1; i < n; i++) {
    const ch = (close[i] ?? 0) - (close[i - 1] ?? 0);
    mom[i] = ch;
    absMom[i] = Math.abs(ch);
  }
  const ds = emaSeries(emaSeries(mom, long), short);
  const da = emaSeries(emaSeries(absMom, long), short);
  return close.map((_, i) => {
    const num = ds[i];
    const den = da[i];
    if (num == null || den == null || den === 0) return null;
    return num / den;
  });
}

/**
 * Pine ta.dmi(diLength, adxSmoothing) — returns only the ADX series.
 * DI values are RMA-smoothed with fixnan carry-forward, exactly as the
 * ta library does; ADX is the RMA of the DX ratio.
 */
function dmiAdxSeries(
  candles: { open: number; high: number; low: number; close: number }[],
  diLength: number,
  adxSmoothing: number,
): NumSeries {
  const n = candles.length;
  const tr: NumSeries = new Array<number | null>(n).fill(null);
  const plusDM: NumSeries = new Array<number | null>(n).fill(null);
  const minusDM: NumSeries = new Array<number | null>(n).fill(null);
  for (let i = 1; i < n; i++) {
    const c = candles[i];
    const p = candles[i - 1];
    if (!c || !p) continue;
    const up = c.high - p.high;
    const down = p.low - c.low;
    plusDM[i] = up > down && up > 0 ? up : 0;
    minusDM[i] = down > up && down > 0 ? down : 0;
    tr[i] = Math.max(
      c.high - c.low,
      Math.abs(c.high - p.close),
      Math.abs(c.low - p.close),
    );
  }
  const trur = rmaSeries(tr, diLength);
  const rmaPlus = rmaSeries(plusDM, diLength);
  const rmaMinus = rmaSeries(minusDM, diLength);
  const plus: NumSeries = new Array<number | null>(n).fill(null);
  const minus: NumSeries = new Array<number | null>(n).fill(null);
  let lastPlus: number | null = null;
  let lastMinus: number | null = null;
  for (let i = 0; i < n; i++) {
    const t = trur[i];
    const rp = rmaPlus[i];
    const rm = rmaMinus[i];
    if (t != null && t !== 0 && rp != null) lastPlus = (100 * rp) / t;
    if (t != null && t !== 0 && rm != null) lastMinus = (100 * rm) / t;
    plus[i] = lastPlus;
    minus[i] = lastMinus;
  }
  const dx: NumSeries = plus.map((p, i) => {
    const m = minus[i];
    if (p == null || m == null) return null;
    const sum = p + m;
    return Math.abs(p - m) / (sum === 0 ? 1 : sum);
  });
  return rmaSeries(dx, adxSmoothing).map((v) => (v == null ? null : v * 100));
}

interface ThermoBar {
  /** Composite temperature 0–100 (EMA3-smoothed), null during warm-up. */
  value: number | null;
  /** SMA(close, settings.long) for the same bar, null during warm-up. */
  sma: number | null;
}

/**
 * The full thermometer over one candle series (the chart's own period —
 * day candles in the day view, week candles in the week view, exactly
 * like TV computing the indicator on the chart's timeframe).
 */
function computeThermometer(
  candles: { open: number; high: number; low: number; close: number }[],
  s: ThermoSettings,
): ThermoBar[] {
  const n = candles.length;
  const close = candles.map((c) => c.close);
  const len = s.len;

  const rsi = rsiSeries(close, len);

  // WPR and stochastic share the same rolling highest-high / lowest-low.
  const wr: NumSeries = new Array<number | null>(n).fill(null);
  const kd: NumSeries = new Array<number | null>(n).fill(null);
  for (let i = len - 1; i < n; i++) {
    let hh = -Infinity;
    let ll = Infinity;
    for (let j = i - len + 1; j <= i; j++) {
      const c = candles[j];
      if (!c) continue;
      if (c.high > hh) hh = c.high;
      if (c.low < ll) ll = c.low;
    }
    const range = hh - ll;
    const cl = close[i];
    if (range !== 0 && cl != null) {
      wr[i] = ((hh - cl) / range) * -100 + 100;
      kd[i] = (100 * (cl - ll)) / range;
    }
  }

  const cmo = cmoSeries(close, len).map((v) =>
    v == null ? null : (v + 100) / 2,
  );
  const tsi = tsiSeries(close, Math.round(len / 2), len).map((v) =>
    v == null ? null : ((v + 1) / 2) * 100,
  );
  const adx = dmiAdxSeries(candles, len, len + 4);
  const adxRsi = rsiSeries(adx, 14);

  const raw: NumSeries = new Array<number | null>(n).fill(null);
  for (let i = 0; i < n; i++) {
    const r = rsi[i];
    const w = wr[i];
    const cm = cmo[i];
    const k = kd[i];
    const t = tsi[i];
    const ar = adxRsi[i];
    const c = candles[i];
    if (r == null || w == null || cm == null || k == null || t == null || ar == null || !c) {
      continue;
    }
    const directional = (ar * Math.sign(c.close - c.open) + 100) / 2;
    raw[i] = r * 0.1 + w * 0.2 + cm * 0.05 + k * 0.2 + t * 0.25 + directional * 0.15;
  }
  const index = emaSeries(raw, 3);

  // SMA(close, long): plain rolling mean, first value at index long−1.
  const sma: NumSeries = new Array<number | null>(n).fill(null);
  let sum = 0;
  for (let i = 0; i < n; i++) {
    sum += close[i] ?? 0;
    if (i >= s.long) sum -= close[i - s.long] ?? 0;
    if (i >= s.long - 1) sma[i] = sum / s.long;
  }

  return candles.map((_, i) => ({ value: index[i] ?? null, sma: sma[i] ?? null }));
}

function round2(v: number | null): number | null {
  return v == null ? null : Math.round(v * 100) / 100;
}

// ---------------------------------------------------------------------------
// 截断实测 (truncation test) response for verifyThermoNoLookahead —
// the hard numeric proof that the thermometer has no lookahead /
// future function (user, 2026-11-29: 做截断实测：逐根比对验证无未来
// 函数）. The action recomputes the thermometer over the stored day
// candles truncated at several historical cutoffs and compares EVERY
// bar at or before each cutoff against the full-history computation:
// a causal indicator reproduces bit-identical values from a prefix,
// any use of future data would shift the truncated values.
// ---------------------------------------------------------------------------

const thermoVerifyResponse = z.object({
  symbol: z.string(),
  totalBars: z.number(),
  firstDate: z.string().nullable(),
  lastDate: z.string().nullable(),
  settingsLen: z.number(),
  settingsLong: z.number(),
  passed: z.boolean(),
  totalCompared: z.number(),
  totalDefined: z.number(),
  totalMismatches: z.number(),
  maxAbsDiff: z.number(),
  maxAbsDiffSma: z.number(),
  cutoffs: z.array(
    z.object({
      cutoffDate: z.string(),
      barsUsed: z.number(),
      comparedBars: z.number(),
      definedBars: z.number(),
      mismatches: z.number(),
      maxAbsDiff: z.number(),
      maxAbsDiffSma: z.number(),
      cutoffFullValue: z.number().nullable(),
      cutoffTruncValue: z.number().nullable(),
      cutoffDiff: z.number().nullable(),
      cutoffFullSma: z.number().nullable(),
      cutoffTruncSma: z.number().nullable(),
    }),
  ),
  anchor: z.object({
    found: z.boolean(),
    date: z.string(),
    fullValue: z.number().nullable(),
    truncValue: z.number().nullable(),
    diff: z.number().nullable(),
    fullSma: z.number().nullable(),
    truncSma: z.number().nullable(),
    expectedValue: z.number(),
    expectedSma: z.number(),
    diffToExpected: z.number().nullable(),
    smaDiffToExpected: z.number().nullable(),
  }),
  detailLabel: z.string(),
  detail: z.array(
    z.object({
      date: z.string(),
      fullValue: z.number().nullable(),
      truncValue: z.number().nullable(),
      diff: z.number().nullable(),
    }),
  ),
  testedAt: z.string(),
});

// NOTE: there is intentionally no direct-channel watchlist sync.
// The direct HTTP watchlist's in-group array order is NOT the
// Longbridge app's display order (verified live 2026-11-27 by dumping
// the raw /v1/watchlist/groups response: the API lists PLTR before
// QQQ in 主要持仓 while the app starts with QQQ, and the payload
// carries no per-security field that reproduces the app order), so a
// direct sync can never mirror the app's order. The user settled the
// final mechanism on 2026-11-27 18:48: syncWatchlist always spawns
// the MCP sync task (the only channel whose order matches the app),
// and saveBundle full-mirrors that payload's order. Do not re-add a
// direct sync path here.

// ---------------------------------------------------------------------------
// ~5-year history backfill (user, 2026-11-28: 帮我拉取近5年的数据）.
// BACKFILL_SPAN_SEC is the target history depth: a symbol's stored day
// candles should reach back this far (≈ late Nov 2021 at the time of
// the original backfill; the window slides forward with time and
// anything already stored is never removed — refreshes only append).
// ---------------------------------------------------------------------------

const BACKFILL_SPAN_SEC = 1827 * 24 * 3600;

/**
 * Extend one symbol/period's stored candles back to startTs when they
 * do not already reach it (3 days of slack for the first bar's
 * time-of-day / weekend alignment); returns how many bars the fetch
 * produced. Merges through saveBundle's timestamp upsert, so existing
 * rows are kept exactly as they are. Routes by symbol like every other
 * refresh: Coinbase for the crypto symbols, the Longbridge direct
 * channel for the rest — both handlers fetch the range
 * [startTs, earliest cached candle) in their range mode.
 */
async function backfillSymbolPeriod(
  ctx: Ctx,
  symbol: string,
  period: ChartPeriod,
  startTs: number,
): Promise<number> {
  const range = await candleCacheRange(ctx, symbol, period);
  if (range && range.firstTs <= startTs + 3 * 24 * 3600) return 0;
  let points:
    | {
        ts: number;
        open: number;
        high: number;
        low: number;
        close: number;
        volume: number;
        turnover: number;
      }[]
    | undefined;
  if (isCryptoSymbol(symbol)) {
    const info = CRYPTO_PRODUCTS[symbol];
    if (!info) return 0;
    const bundle = await ctx.executePrivileged(Privileged.fetchCoinbaseBundle, {
      product: info.product,
      mode: "chart",
      period,
      lastCandleTs: null,
      firstCandleTs: range?.firstTs ?? null,
      backfillStartTs: startTs,
    });
    points = bundle.candles;
  } else {
    const bundle = await ctx.executePrivileged(
      Privileged.fetchLongbridgeBundle,
      {
        mode: "chart",
        symbol,
        period,
        lastCandleTs: null,
        firstCandleTs: range?.firstTs ?? null,
        backfillStartTs: startTs,
      },
    );
    points = bundle.candles;
  }
  if (points && points.length > 0) {
    await saveBundle(ctx, {
      candles: { symbol, period, points },
      note: `近5年历史回补 ${symbol} ${period}`,
    });
    return points.length;
  }
  return 0;
}

/**
 * Best-effort history completion behind a normal chart refresh: if the
 * symbol's stored candles do not yet reach the ~5-year target (the
 * one-time backfill was interrupted, or the symbol predates it), extend
 * them now. Once the history reaches the target this is a single range
 * query per refresh. A failure is swallowed — the refresh itself has
 * already succeeded, and the next chart open retries the extension.
 */
async function selfHealHistory(
  ctx: Ctx,
  symbol: string,
  period: ChartPeriod,
): Promise<void> {
  try {
    await backfillSymbolPeriod(
      ctx,
      symbol,
      period,
      Math.floor(Date.now() / 1000) - BACKFILL_SPAN_SEC,
    );
  } catch {
    // opportunistic — never fail a refresh over history completion
  }
}

export const Actions = {
  getOverview: defineAction({
    description:
      "Returns the watchlist with each symbol's cached quote, static name info, and the last ingest note/time.",
    request: z.object({}),
    response: z.object({
      items: z.array(
        z.object({
          id: z.number(),
          symbol: z.string(),
          source: z.string(),
          groupName: z.string().nullable(),
          nameCn: z.string().nullable(),
          nameEn: z.string().nullable(),
          currency: z.string().nullable(),
          lastDone: z.number().nullable(),
          prevClose: z.number().nullable(),
          changePct: z.number().nullable(),
          tradeStatus: z.string().nullable(),
          quoteTs: z.number().nullable(),
          preLastDone: z.number().nullable(),
          preTs: z.number().nullable(),
          postLastDone: z.number().nullable(),
          postTs: z.number().nullable(),
          nightLastDone: z.number().nullable(),
          nightTs: z.number().nullable(),
          // Downsampled intraday sparkline for the row's thumbnail:
          // the latest session's points as {ts, v} — ts is the point's
          // unix-second timestamp, v its return in percent vs the prev
          // close (0 = prev close) — at most 60 points, oldest first.
          // The client maps ts onto the shared 24-hour day window so
          // every row's thumbnail uses the same horizontal axis. Empty
          // when the symbol has no stored intraday points yet or no
          // prev close to measure against — the client renders a
          // same-size blank placeholder for it.
          spark: z
            .array(z.object({ ts: z.number(), v: z.number() }))
            .max(60),
          // Latest day-K temperature (温度计指标） under the current
          // saved settings, recomputed from the stored day candles —
          // null when the symbol's history is still in the warm-up
          // stretch. The client colors it with the Pine gradient.
          temp: z.number().nullable(),
        }),
      ),
      // The saved thermometer settings (panel defaults come from the
      // user's Pine code); the client mirrors them in its settings
      // panel and the chart response carries the same object.
      settings: thermoSettingsZ,
      // Every synced-group membership (a symbol may belong to several
      // groups at once), sorted by the group ranking then in-group order.
      memberships: z.array(
        z.object({
          symbol: z.string(),
          groupName: z.string(),
          sortOrder: z.number(),
        }),
      ),
      lastIngestAt: z.string().nullable(),
      lastIngestNote: z.string().nullable(),
    }),
    async handler(ctx) {
      await ensureSeeded(ctx);
      const db = ctx.db<typeof schema>();
      const items = await db
        .select()
        .from(schema.watchItems)
        .orderBy(asc(schema.watchItems.sortOrder), asc(schema.watchItems.id));
      const membershipRows = await db
        .select()
        .from(schema.watchItemGroups)
        .orderBy(asc(schema.watchItemGroups.sortOrder), asc(schema.watchItemGroups.id));
      const quoteRows = await db.select().from(schema.quotes);
      const staticRows = await db.select().from(schema.statics);
      // Stored intraday points (one latest session per symbol — the
      // save path replaces them wholesale) feed the row sparklines.
      const intraRows = await db
        .select()
        .from(schema.intradayPoints)
        .orderBy(asc(schema.intradayPoints.ts));
      const intraBySymbol = new Map<string, { ts: number; price: number }[]>();
      for (const r of intraRows) {
        const list = intraBySymbol.get(r.symbol) ?? [];
        list.push(r);
        intraBySymbol.set(r.symbol, list);
      }
      const quoteBySymbol = new Map(quoteRows.map((q) => [q.symbol, q]));
      const staticBySymbol = new Map(staticRows.map((s) => [s.symbol, s]));
      // Per-row temperature: recompute the thermometer over each
      // symbol's stored day candles with the current settings and keep
      // the latest defined value (the forming last bar included — the
      // stored day rows are what a refresh maintains).
      const thermoSettings = await loadThermoSettings(ctx);
      const dayCandleRows = await db
        .select()
        .from(schema.candles)
        .where(eq(schema.candles.period, "day"))
        .orderBy(asc(schema.candles.ts));
      const dayBySymbol = new Map<
        string,
        { ts: number; open: number; high: number; low: number; close: number }[]
      >();
      for (const r of dayCandleRows) {
        const list = dayBySymbol.get(r.symbol) ?? [];
        list.push(r);
        dayBySymbol.set(r.symbol, list);
      }
      const tempBySymbol = new Map<string, number | null>();
      for (const [sym, rows] of dayBySymbol) {
        // Apply the same live-candle synthesis getChart performs, so
        // the row temperature and the chart's temperature are computed
        // over the identical final bar: when a usable quote exists for
        // the current session, its OHLC replaces (or appends) the last
        // stored day bar before the thermometer runs.
        let effective = rows;
        const q = quoteBySymbol.get(sym);
        const lastStored = rows[rows.length - 1];
        if (
          q &&
          lastStored &&
          q.lastDone != null &&
          q.open != null &&
          q.high != null &&
          q.low != null &&
          q.quoteTs != null
        ) {
          const tod = ((lastStored.ts % 86400) + 86400) % 86400;
          const dayIndex = (ts: number) => Math.floor((ts - tod) / 86400);
          const steps = dayIndex(q.quoteTs) - dayIndex(lastStored.ts);
          if (steps >= 0) {
            const todayTs = lastStored.ts + steps * 86400;
            if (q.quoteTs >= todayTs - 3600 && q.quoteTs < todayTs + 86400 + 3600) {
              const live = {
                open: q.open,
                high: q.high,
                low: q.low,
                close: q.lastDone,
              };
              effective =
                steps === 0
                  ? [...rows.slice(0, -1), { ...lastStored, ...live }]
                  : [...rows, { ...lastStored, ...live, ts: todayTs }];
            }
          }
        }
        const bars = computeThermometer(effective, thermoSettings);
        let latest: number | null = null;
        for (let i = bars.length - 1; i >= 0; i--) {
          const v = bars[i]?.value;
          if (v != null) {
            latest = v;
            break;
          }
        }
        tempBySymbol.set(sym, round2(latest));
      }
      const metaRows = await db.select().from(schema.meta);
      const metaByKey = new Map(metaRows.map((m) => [m.key, m.value]));
      // Group tabs follow the user's saved ranking (meta group_order);
      // rows inside a group keep their stored order.
      const rank = await groupRankMap(ctx, [
        ...items,
        ...membershipRows.map((m) => ({
          source: "longbridge",
          groupName: m.groupName,
        })),
      ]);
      const memberships = [...membershipRows].sort((a, b) => {
        const ra = rank.get(`g:${a.groupName}`) ?? 0;
        const rb = rank.get(`g:${b.groupName}`) ?? 0;
        if (ra !== rb) return ra - rb;
        return a.sortOrder - b.sortOrder || a.id - b.id;
      });
      const orderedItems = [...items].sort((a, b) => {
        const ra = rank.get(groupKeyOf(a)) ?? 0;
        const rb = rank.get(groupKeyOf(b)) ?? 0;
        if (ra !== rb) return ra - rb;
        return a.sortOrder - b.sortOrder || a.id - b.id;
      });
      return {
        items: orderedItems.map((item) => {
          const q = quoteBySymbol.get(item.symbol);
          const s = staticBySymbol.get(item.symbol);
          const changePct =
            q?.lastDone != null && q?.prevClose != null && q.prevClose !== 0
              ? ((q.lastDone - q.prevClose) / q.prevClose) * 100
              : null;
          return {
            id: item.id,
            symbol: item.symbol,
            source: item.source,
            groupName: item.groupName ?? null,
            nameCn: s?.nameCn ?? null,
            nameEn: s?.nameEn ?? null,
            currency: s?.currency ?? null,
            lastDone: q?.lastDone ?? null,
            prevClose: q?.prevClose ?? null,
            changePct,
            tradeStatus: q?.tradeStatus ?? null,
            quoteTs: q?.quoteTs ?? null,
            preLastDone: q?.preLastDone ?? null,
            preTs: q?.preTs ?? null,
            postLastDone: q?.postLastDone ?? null,
            postTs: q?.postTs ?? null,
            nightLastDone: q?.nightLastDone ?? null,
            nightTs: q?.nightTs ?? null,
            spark: sparkSeries(
              intraBySymbol.get(item.symbol) ?? [],
              q?.prevClose ?? null,
            ),
            temp: tempBySymbol.get(item.symbol) ?? null,
          };
        }),
        settings: thermoSettings,
        memberships: memberships.map((m) => ({
          symbol: m.symbol,
          groupName: m.groupName,
          sortOrder: m.sortOrder,
        })),
        lastIngestAt: metaByKey.get("last_ingest_at") ?? null,
        lastIngestNote: metaByKey.get("last_ingest_note") ?? null,
      };
    },
  }),

  getChart: defineAction({
    description:
      "Returns cached candlesticks plus quote and static info for one symbol and period; the day period also returns the latest session's intraday points for the embedded intraday panel.",
    request: z.object({
      symbol: z.string().min(1).max(20),
      period: z.enum(CHART_PERIODS),
    }),
    response: z.object({
      symbol: z.string(),
      period: z.string(),
      quote: quoteOut.nullable(),
      static: z
        .object({
          nameCn: z.string().nullable(),
          nameEn: z.string().nullable(),
          exchange: z.string().nullable(),
          currency: z.string().nullable(),
          lotSize: z.number().nullable(),
          epsTtm: z.number().nullable(),
          bps: z.number().nullable(),
          dividendYield: z.number().nullable(),
        })
        .nullable(),
      candles: z.array(
        z.object({
          time: z.number(),
          open: z.number(),
          high: z.number(),
          low: z.number(),
          close: z.number(),
          volume: z.number(),
          turnover: z.number(),
        }),
      ),
      intraday: z.array(
        z.object({
          time: z.number(),
          price: z.number(),
          avgPrice: z.number().nullable(),
          volume: z.number(),
        }),
      ),
      intradayDate: z.string().nullable(),
      // 温度计指标 computed server-side over the returned candles (the
      // live candle included) with the saved settings: one entry per
      // candle, value/sma null during the Pine warm-up stretch. The
      // client draws the sub-chart, the cool-zone background bands and
      // the optional SMA(long) line from these.
      thermo: z.array(
        z.object({
          time: z.number(),
          value: z.number().nullable(),
          sma: z.number().nullable(),
        }),
      ),
      settings: thermoSettingsZ,
      candlesFetchedAt: z.string().nullable(),
      liveCandle: z.boolean(),
      cacheCount: z.number(),
      cacheFirstTs: z.number().nullable(),
      cacheLastTs: z.number().nullable(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const quoteRow = (
        await db
          .select()
          .from(schema.quotes)
          .where(eq(schema.quotes.symbol, args.symbol))
          .limit(1)
      )[0];
      const staticRow = (
        await db
          .select()
          .from(schema.statics)
          .where(eq(schema.statics.symbol, args.symbol))
          .limit(1)
      )[0];
      let candleRows: (typeof schema.candles.$inferSelect)[] = [];
      let intradayRows: (typeof schema.intradayPoints.$inferSelect)[] = [];
      candleRows = await db
        .select()
        .from(schema.candles)
        .where(
          and(
            eq(schema.candles.symbol, args.symbol),
            eq(schema.candles.period, args.period),
          ),
        )
        .orderBy(asc(schema.candles.ts));
      if (args.period === "day") {
        // The day view embeds today's intraday line under the candles, so
        // the latest session's intraday points ride along with the day
        // response.
        intradayRows = await db
          .select()
          .from(schema.intradayPoints)
          .where(eq(schema.intradayPoints.symbol, args.symbol))
          .orderBy(desc(schema.intradayPoints.ts))
          // A full US 24-hour cycle (overnight + pre + regular + post) is
          // up to ~1440 minute points; the cap must not cut the overnight
          // leg off the front.
          .limit(1500);
        intradayRows.reverse();
        // Keep only the latest session's points.
        const latestDate = intradayRows[intradayRows.length - 1]?.sessionDate;
        if (latestDate) {
          intradayRows = intradayRows.filter((r) => r.sessionDate === latestDate);
        }
      }
      const fetchedRow = (
        await db
          .select()
          .from(schema.meta)
          .where(
            eq(schema.meta.key, `candles_fetched:${args.symbol}:${args.period}`),
          )
          .limit(1)
      )[0];

      const candlesOut = candleRows.map((c) => ({
        time: c.ts,
        open: c.open,
        high: c.high,
        low: c.low,
        close: c.close,
        volume: c.volume,
        turnover: c.turnover,
      }));

      // Day view: also show today's still-forming candle (the one the
      // embedded intraday panel is drawing), synthesized at read time from the cached live
      // quote — falling back to the cached intraday points — so the daily
      // chart never stops at yesterday while the market is open. The stored
      // rows are untouched; the next candle ingest overwrites/appends the
      // official bar as usual.
      let liveCandle = false;
      if (args.period === "day" && candlesOut.length > 0) {
        const lastStored = candlesOut[candlesOut.length - 1];
        if (lastStored) {
          // intradayRows already holds the latest session's points (loaded
          // above for the embedded intraday panel).
          const liveIntra = intradayRows;
          const anchor = Math.max(
            quoteRow?.quoteTs ?? 0,
            liveIntra[liveIntra.length - 1]?.ts ?? 0,
          );
          if (anchor > 0) {
            // Day candles share one time-of-day; count whole day steps from
            // the last stored bar to the anchor instant (floor, not round:
            // an anchor late in the session still belongs to that session's
            // bar, not the next day's).
            const tod = ((lastStored.time % 86400) + 86400) % 86400;
            const dayIndex = (ts: number) => Math.floor((ts - tod) / 86400);
            const steps = dayIndex(anchor) - dayIndex(lastStored.time);
            if (steps >= 0) {
              const todayTs = lastStored.time + steps * 86400;
              let live: (typeof candlesOut)[number] | null = null;
              const q = quoteRow;
              if (
                q &&
                q.lastDone != null &&
                q.open != null &&
                q.high != null &&
                q.low != null &&
                (q.quoteTs == null ||
                  (q.quoteTs >= todayTs - 3600 &&
                    q.quoteTs < todayTs + 86400 + 3600))
              ) {
                live = {
                  time: todayTs,
                  open: q.open,
                  high: q.high,
                  low: q.low,
                  close: q.lastDone,
                  volume: q.volume ?? 0,
                  turnover: q.turnover ?? 0,
                };
              } else {
                const firstPoint = liveIntra[0];
                const lastPoint = liveIntra[liveIntra.length - 1];
                if (
                  firstPoint &&
                  lastPoint &&
                  // All-session US points start with the overnight leg on
                  // the previous ET evening, up to a day before the bar's
                  // own timestamp; the stored rows are a single session,
                  // so widening the gate cannot pull in another day.
                  firstPoint.ts >= todayTs - 86400 &&
                  firstPoint.ts < todayTs + 86400
                ) {
                  let hi = -Infinity;
                  let lo = Infinity;
                  let vol = 0;
                  let to = 0;
                  for (const p of liveIntra) {
                    if (p.price > hi) hi = p.price;
                    if (p.price < lo) lo = p.price;
                    vol += p.volume;
                    to += p.turnover;
                  }
                  live = {
                    time: todayTs,
                    open: firstPoint.price,
                    high: hi,
                    low: lo,
                    close: lastPoint.price,
                    volume: vol,
                    turnover: to,
                  };
                }
              }
              if (live) {
                if (steps === 0) {
                  candlesOut[candlesOut.length - 1] = live;
                } else {
                  candlesOut.push(live);
                }
                liveCandle = true;
              }
            }
          }
        }
      }

      // Thermometer over the final candle list (live candle included),
      // on this chart's own period — day view from day candles, week
      // view recomputed from week candles, like TV.
      const thermoSettings = await loadThermoSettings(ctx);
      const thermoBars = computeThermometer(candlesOut, thermoSettings);

      return {
        symbol: args.symbol,
        period: args.period,
        quote: quoteRow
          ? {
              lastDone: quoteRow.lastDone ?? null,
              prevClose: quoteRow.prevClose ?? null,
              open: quoteRow.open ?? null,
              high: quoteRow.high ?? null,
              low: quoteRow.low ?? null,
              volume: quoteRow.volume ?? null,
              turnover: quoteRow.turnover ?? null,
              tradeStatus: quoteRow.tradeStatus ?? null,
              quoteTs: quoteRow.quoteTs ?? null,
              preLastDone: quoteRow.preLastDone ?? null,
              preTs: quoteRow.preTs ?? null,
              postLastDone: quoteRow.postLastDone ?? null,
              postTs: quoteRow.postTs ?? null,
              nightLastDone: quoteRow.nightLastDone ?? null,
              nightTs: quoteRow.nightTs ?? null,
              fetchedAt: quoteRow.fetchedAt.toISOString(),
            }
          : null,
        static: staticRow
          ? {
              nameCn: staticRow.nameCn ?? null,
              nameEn: staticRow.nameEn ?? null,
              exchange: staticRow.exchange ?? null,
              currency: staticRow.currency ?? null,
              lotSize: staticRow.lotSize ?? null,
              epsTtm: staticRow.epsTtm ?? null,
              bps: staticRow.bps ?? null,
              dividendYield: staticRow.dividendYield ?? null,
            }
          : null,
        candles: candlesOut,
        intraday: intradayRows.map((p) => ({
          time: p.ts,
          price: p.price,
          avgPrice: p.avgPrice ?? null,
          volume: p.volume,
        })),
        intradayDate: intradayRows[0]?.sessionDate ?? null,
        thermo: candlesOut.map((c, i) => ({
          time: c.time,
          value: round2(thermoBars[i]?.value ?? null),
          sma: round2(thermoBars[i]?.sma ?? null),
        })),
        settings: thermoSettings,
        candlesFetchedAt: fetchedRow?.value ?? null,
        liveCandle,
        cacheCount: candleRows.length,
        cacheFirstTs: candleRows[0]?.ts ?? null,
        cacheLastTs: candleRows[candleRows.length - 1]?.ts ?? null,
      };
    },
  }),

  getThermoSettings: defineAction({
    description:
      "Returns the saved 温度计指标 (thermometer) settings; defaults come from the user's Pine code (len 14, long 120, cool 25/15, thresholds 80 hidden / 25 shown).",
    request: z.object({}),
    response: z.object({ settings: thermoSettingsZ }),
    async handler(ctx) {
      return { settings: await loadThermoSettings(ctx) };
    },
  }),

  saveThermoSettings: defineAction({
    description:
      "Saves the 温度计指标 (thermometer) settings server-side so they survive reloads; the chart, background bands, long MA, threshold lines and watchlist temperatures all recompute from them on the next read.",
    request: z.object({ settings: thermoSettingsZ }),
    response: z.object({
      ok: z.literal(true),
      settings: thermoSettingsZ,
    }),
    async handler(
      ctx,
      args,
    ): Promise<{ ok: true; settings: ThermoSettings }> {
      const db = ctx.db<typeof schema>();
      await db
        .insert(schema.meta)
        .values({
          key: "thermo_settings",
          value: JSON.stringify(args.settings),
        })
        .onConflictDoUpdate({
          target: schema.meta.key,
          set: { value: JSON.stringify(args.settings) },
        });
      return { ok: true, settings: args.settings };
    },
  }),

  verifyThermoNoLookahead: defineAction({
    description:
      "Truncation test proving the 温度计 thermometer has no lookahead (future function): recomputes it from the stored day candles truncated at several historical dates and compares every bar at or before each cutoff, bar by bar, against the full-history values, plus the 2026-11-27 TV calibration anchor (42.85 / SMA120 709.92). Read-only; fetches no new data.",
    request: z.object({
      symbol: z.string().trim().min(1).max(20).default("QQQ.US"),
    }),
    response: thermoVerifyResponse,
    async handler(
      ctx,
      args,
    ): Promise<z.infer<typeof thermoVerifyResponse>> {
      const db = ctx.db<typeof schema>();
      const symbol = args.symbol;
      const rows = await db
        .select()
        .from(schema.candles)
        .where(
          and(
            eq(schema.candles.symbol, symbol),
            eq(schema.candles.period, "day"),
          ),
        )
        .orderBy(asc(schema.candles.ts));
      if (rows.length < 50) {
        throw new Error(
          `${symbol} 本地日 K 只有 ${rows.length} 根，不足以做截断实测（至少需要 50 根）。先打开它的日 K 图拉取数据后再试。`,
        );
      }
      const settings = await loadThermoSettings(ctx);
      const candles = rows.map((r) => ({
        ts: r.ts,
        open: r.open,
        high: r.high,
        low: r.low,
        close: r.close,
      }));
      const n = candles.length;
      const full = computeThermometer(candles, settings);

      const ANCHOR_DATE = "2026-11-27";
      const anchorIdx = candles.findIndex(
        (c) => etDateOf(c.ts) === ANCHOR_DATE,
      );

      // Cutoffs: spread over the history, the anchor date, and the
      // second-to-last bar. The last bar itself is excluded (truncating
      // there is the full series by definition — no test value).
      const idxSet = new Set<number>();
      for (const f of [0.35, 0.5, 0.65, 0.8, 0.92]) {
        const idx = Math.floor(n * f);
        if (idx >= 50 && idx < n - 1) idxSet.add(idx);
      }
      if (anchorIdx >= 50 && anchorIdx < n - 1) idxSet.add(anchorIdx);
      if (n >= 52) idxSet.add(n - 2);
      const cutoffIdxs = [...idxSet].sort((a, b) => a - b);
      if (cutoffIdxs.length === 0) cutoffIdxs.push(n - 2);

      const EPS = 1e-9;
      const cutoffs: z.infer<typeof thermoVerifyResponse>["cutoffs"] = [];
      let totalCompared = 0;
      let totalDefined = 0;
      let totalMismatches = 0;
      let globalMaxDiff = 0;
      let globalMaxDiffSma = 0;

      // Detail excerpt: the bars ending at the anchor cutoff when the
      // anchor is one of the cutoffs, else at the last cutoff.
      const detailIdx =
        anchorIdx >= 0 && idxSet.has(anchorIdx)
          ? anchorIdx
          : (cutoffIdxs[cutoffIdxs.length - 1] ?? n - 2);
      let detail: z.infer<typeof thermoVerifyResponse>["detail"] = [];
      let anchorTruncValue: number | null = null;
      let anchorTruncSma: number | null = null;

      for (const idx of cutoffIdxs) {
        const trunc = computeThermometer(
          candles.slice(0, idx + 1),
          settings,
        );
        let compared = 0;
        let defined = 0;
        let mismatches = 0;
        let maxDiff = 0;
        let maxDiffSma = 0;
        for (let i = 0; i <= idx; i++) {
          compared++;
          const fv = full[i]?.value ?? null;
          const tv = trunc[i]?.value ?? null;
          const fs = full[i]?.sma ?? null;
          const tsma = trunc[i]?.sma ?? null;
          if (fv != null && tv != null) defined++;
          let bad = false;
          if ((fv == null) !== (tv == null)) bad = true;
          if (fv != null && tv != null) {
            const d = Math.abs(fv - tv);
            if (d > maxDiff) maxDiff = d;
            if (d > EPS) bad = true;
          }
          if ((fs == null) !== (tsma == null)) bad = true;
          if (fs != null && tsma != null) {
            const d = Math.abs(fs - tsma);
            if (d > maxDiffSma) maxDiffSma = d;
            if (d > EPS) bad = true;
          }
          if (bad) mismatches++;
        }
        totalCompared += compared;
        totalDefined += defined;
        totalMismatches += mismatches;
        if (maxDiff > globalMaxDiff) globalMaxDiff = maxDiff;
        if (maxDiffSma > globalMaxDiffSma) globalMaxDiffSma = maxDiffSma;

        const cFull = full[idx]?.value ?? null;
        const cTrunc = trunc[idx]?.value ?? null;
        const cFullSma = full[idx]?.sma ?? null;
        const cTruncSma = trunc[idx]?.sma ?? null;
        cutoffs.push({
          cutoffDate: etDateOf(candles[idx]?.ts ?? 0),
          barsUsed: idx + 1,
          comparedBars: compared,
          definedBars: defined,
          mismatches,
          maxAbsDiff: maxDiff,
          maxAbsDiffSma: maxDiffSma,
          cutoffFullValue: round2(cFull),
          cutoffTruncValue: round2(cTrunc),
          cutoffDiff:
            cFull != null && cTrunc != null
              ? Math.abs(cFull - cTrunc)
              : null,
          cutoffFullSma: round2(cFullSma),
          cutoffTruncSma: round2(cTruncSma),
        });

        if (idx === anchorIdx) {
          anchorTruncValue = cTrunc;
          anchorTruncSma = cTruncSma;
        }
        if (idx === detailIdx) {
          detail = [];
          for (let i = Math.max(0, idx - 7); i <= idx; i++) {
            const fv = full[i]?.value ?? null;
            const tv = trunc[i]?.value ?? null;
            detail.push({
              date: etDateOf(candles[i]?.ts ?? 0),
              fullValue: round2(fv),
              truncValue: round2(tv),
              diff:
                fv != null && tv != null ? Math.abs(fv - tv) : null,
            });
          }
        }
      }

      const anchorFull = anchorIdx >= 0 ? (full[anchorIdx]?.value ?? null) : null;
      const anchorFullSma =
        anchorIdx >= 0 ? (full[anchorIdx]?.sma ?? null) : null;
      // If the anchor was not itself a cutoff (e.g. it is the last
      // bar), still compute its truncated value directly.
      if (anchorIdx >= 0 && anchorTruncValue == null && anchorFull != null) {
        const trunc = computeThermometer(
          candles.slice(0, anchorIdx + 1),
          settings,
        );
        anchorTruncValue = trunc[anchorIdx]?.value ?? null;
        anchorTruncSma = trunc[anchorIdx]?.sma ?? null;
      }

      return {
        symbol,
        totalBars: n,
        firstDate: etDateOf(candles[0]?.ts ?? 0),
        lastDate: etDateOf(candles[n - 1]?.ts ?? 0),
        settingsLen: settings.len,
        settingsLong: settings.long,
        passed: totalMismatches === 0 && globalMaxDiff <= EPS && globalMaxDiffSma <= EPS,
        totalCompared,
        totalDefined,
        totalMismatches,
        maxAbsDiff: globalMaxDiff,
        maxAbsDiffSma: globalMaxDiffSma,
        cutoffs,
        anchor: {
          found: anchorIdx >= 0,
          date: ANCHOR_DATE,
          fullValue: round2(anchorFull),
          truncValue: round2(anchorTruncValue),
          diff:
            anchorFull != null && anchorTruncValue != null
              ? Math.abs(anchorFull - anchorTruncValue)
              : null,
          fullSma: round2(anchorFullSma),
          truncSma: round2(anchorTruncSma),
          expectedValue: 42.85,
          expectedSma: 709.92,
          diffToExpected:
            anchorFull != null ? Math.abs(anchorFull - 42.85) : null,
          smaDiffToExpected:
            anchorFullSma != null
              ? Math.abs(anchorFullSma - 709.92)
              : null,
        },
        detailLabel: etDateOf(candles[detailIdx]?.ts ?? 0),
        detail,
        testedAt: new Date().toISOString(),
      };
    },
  }),

  addWatchItem: defineAction({
    description:
      "Adds a symbol to the watchlist (accepts forms like 1810.HK, 00700.HK, TSLA, 600519) and starts a data refresh for it. New stocks land in the 观察持仓 group by default (the user's rule): the row's primary group is 观察持仓 and a 观察持仓 membership is recorded, which Longbridge syncs never remove (that group syncs union-only). Adding a symbol that is already on the list just makes sure it is also a member of 观察持仓.",
    request: z.object({ symbol: z.string().trim().min(1).max(20) }),
    response: z.object({
      ok: z.literal(true),
      id: z.number(),
      symbol: z.string(),
      taskId: z.string().nullable(),
    }),
    privileged: [Privileged.fetchCoinbaseBundle, Privileged.fetchLongbridgeBundle],
    async handler(ctx, args): Promise<z.infer<typeof okResponse> & { id: number; symbol: string }> {
      const symbol = normalizeSymbol(args.symbol);
      if (!symbol) {
        throw new Error("代码格式无法识别，请用 1810.HK、TSLA.US、600519.SH 这样的格式");
      }
      const db = ctx.db<typeof schema>();
      const maxRow = await db
        .select({ max: sql<number | null>`max(${schema.watchItems.sortOrder})` })
        .from(schema.watchItems);
      const nextOrder = (maxRow[0]?.max ?? 0) + 1;
      const inserted = await db
        .insert(schema.watchItems)
        .values({
          symbol,
          source: "manual",
          groupName: WATCH_SYNC_GROUP,
          sortOrder: nextOrder,
        })
        .onConflictDoNothing()
        .returning({ id: schema.watchItems.id });
      let id = inserted[0]?.id;
      if (id == null) {
        const existing = await db
          .select({ id: schema.watchItems.id })
          .from(schema.watchItems)
          .where(eq(schema.watchItems.symbol, symbol))
          .limit(1);
        id = existing[0]?.id ?? 0;
      }
      // Stocks added inside this space belong to 观察持仓 (user rule):
      // record the membership too — the client renders group tabs from
      // memberships, and the union-only sync of 观察持仓 never drops it.
      const memberMax = await db
        .select({
          max: sql<number | null>`max(${schema.watchItemGroups.sortOrder})`,
        })
        .from(schema.watchItemGroups)
        .where(eq(schema.watchItemGroups.groupName, WATCH_SYNC_GROUP));
      await db
        .insert(schema.watchItemGroups)
        .values({
          symbol,
          groupName: WATCH_SYNC_GROUP,
          sortOrder: (memberMax[0]?.max ?? -1) + 1,
        })
        .onConflictDoNothing();
      if (isCryptoSymbol(symbol)) {
        // Best effort: the row is added even if Coinbase is unreachable;
        // the chart view's staleness check retries the refresh on open.
        try {
          await refreshCryptoChart(ctx, symbol, "day");
        } catch {
          // Keep the row; data lands on the next refresh.
        }
        return { ok: true, id, symbol, taskId: null };
      }
      const cache = await candleCacheInfo(ctx, symbol, "day");
      if (!(await directBreakerOpen(ctx))) {
        try {
          await fetchDirectChart(ctx, symbol, "day", cache);
          await recordDirectSuccess(ctx);
          return { ok: true, id, symbol, taskId: null };
        } catch {
          await recordDirectFailure(ctx);
        }
      }
      const taskId = await spawnTask(
        ctx,
        chartTaskMessage(symbol, "day", cache),
        `chart:${symbol}:day`,
      );
      return { ok: true, id, symbol, taskId };
    },
  }),

  removeWatchItem: defineAction({
    description: "Removes one symbol from the watchlist by id.",
    request: z.object({ id: z.number().int().positive() }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const row = (
        await db
          .select()
          .from(schema.watchItems)
          .where(eq(schema.watchItems.id, args.id))
          .limit(1)
      )[0];
      await db
        .delete(schema.watchItems)
        .where(eq(schema.watchItems.id, args.id));
      if (row) {
        await db
          .delete(schema.watchItemGroups)
          .where(eq(schema.watchItemGroups.symbol, row.symbol));
      }
      ctx.invalidateQueries();
      return { ok: true as const };
    },
  }),

  moveGroupUp: defineAction({
    description:
      "Moves one watchlist group tab one step up in the user's saved group ranking (persisted in meta; the first-ranked tab is the default). A no-op when the group is already first or unknown.",
    request: z.object({ groupKey: z.string().min(1).max(120) }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      await ensureSeeded(ctx);
      const items = await db
        .select()
        .from(schema.watchItems)
        .orderBy(asc(schema.watchItems.sortOrder), asc(schema.watchItems.id));
      // Current full ranking: the saved order first, then any groups it
      // doesn't mention yet, in first-appearance order.
      const rank = await groupRankMap(ctx, items);
      const order = [...rank.entries()]
        .sort((a, b) => a[1] - b[1])
        .map(([key]) => key);
      const idx = order.indexOf(args.groupKey);
      if (idx > 0) {
        const above = order[idx - 1];
        const selfKey = order[idx];
        if (above != null && selfKey != null) {
          order[idx - 1] = selfKey;
          order[idx] = above;
          await db
            .insert(schema.meta)
            .values({ key: "group_order", value: JSON.stringify(order) })
            .onConflictDoUpdate({
              target: schema.meta.key,
              set: { value: JSON.stringify(order) },
            });
        }
      }
      ctx.invalidateQueries();
      return { ok: true as const };
    },
  }),

  rewritePrimaryGroupOrder: defineAction({
    description:
      "One-time data correction (2026-11-27): rewrites the stored display order of the 主要持仓 group to the given symbol order — the Longbridge APP's display order (QQQ, PLTR, CRCL, TSLA, RKLB, NVDA, GOOGL, NOK, MRAAY) — after a full-mirror sync wrote the direct HTTP API's different array order (PLTR first) into the stored data. Sets the group's membership sortOrder to 0..n-1 in the given order and re-seats the matching watch_items rows into the same relative order inside the sortOrder slots they already occupy, so no other row moves. Membership itself, the 观察持仓 group, and all market data are untouched; symbols in the list that are not members are ignored, and members missing from the list keep their relative order after the listed ones. Idempotent.",
    request: z.object({
      symbols: z.array(z.string().min(1).max(32)).min(1).max(60),
    }),
    response: z.object({
      ok: z.literal(true),
      order: z.array(z.string()),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      await ensureSeeded(ctx);
      const wanted: string[] = [];
      for (const raw of args.symbols) {
        const symbol = normalizeSymbol(raw) ?? raw;
        if (!wanted.includes(symbol)) wanted.push(symbol);
      }
      const memberRows = await db
        .select()
        .from(schema.watchItemGroups)
        .where(eq(schema.watchItemGroups.groupName, PRIMARY_SYNC_GROUP))
        .orderBy(
          asc(schema.watchItemGroups.sortOrder),
          asc(schema.watchItemGroups.id),
        );
      const memberSet = new Set(memberRows.map((r) => r.symbol));
      // Target order: the given list restricted to actual members,
      // then any members it omits in their stored relative order.
      const target = [
        ...wanted.filter((s) => memberSet.has(s)),
        ...memberRows.map((r) => r.symbol).filter((s) => !wanted.includes(s)),
      ];
      for (let idx = 0; idx < target.length; idx++) {
        const symbol = target[idx];
        if (!symbol) continue;
        const row = memberRows.find((r) => r.symbol === symbol);
        if (row && row.sortOrder !== idx) {
          await db
            .update(schema.watchItemGroups)
            .set({ sortOrder: idx })
            .where(eq(schema.watchItemGroups.id, row.id));
        }
      }
      // Re-seat the watch_items rows whose primary group is 主要持仓
      // into the same relative order, reusing exactly the sortOrder
      // slots they occupy now — every other row keeps its slot.
      const itemRows = await db
        .select()
        .from(schema.watchItems)
        .where(eq(schema.watchItems.groupName, PRIMARY_SYNC_GROUP))
        .orderBy(asc(schema.watchItems.sortOrder), asc(schema.watchItems.id));
      const slots = itemRows.map((r) => r.sortOrder);
      const itemTarget = [
        ...wanted.filter((s) => itemRows.some((r) => r.symbol === s)),
        ...itemRows.map((r) => r.symbol).filter((s) => !wanted.includes(s)),
      ];
      for (let i = 0; i < itemTarget.length; i++) {
        const symbol = itemTarget[i];
        const slot = slots[i];
        if (!symbol || slot == null) continue;
        const row = itemRows.find((r) => r.symbol === symbol);
        if (row && row.sortOrder !== slot) {
          await db
            .update(schema.watchItems)
            .set({ sortOrder: slot })
            .where(eq(schema.watchItems.id, row.id));
        }
      }
      ctx.invalidateQueries();
      return { ok: true as const, order: target };
    },
  }),

  refreshQuotes: defineAction({
    description:
      "Refreshes quotes and static info for every watchlist symbol, and — in the same round — every symbol's intraday points for the watchlist sparkline thumbnails. Longbridge symbols go through the DIRECT connection (custom.longbridge-openapi WebSocket, synchronous inside the call, taskId null); the crypto symbols BTCUSD.HAS.US / ETHUSD.HAS.US are fetched from the Coinbase public API (Longbridge returns no data for them). The intraday leg is best-effort: a failed round keeps the stored points. If the direct channel fails (or its circuit breaker is open), quotes fall back to a background MCP-connector task and that taskId is returned.",
    request: z.object({}),
    response: okResponse,
    privileged: [Privileged.fetchCoinbaseBundle, Privileged.fetchLongbridgeBundle],
    async handler(ctx): Promise<z.infer<typeof okResponse>> {
      await ensureSeeded(ctx);
      const symbols = await watchSymbols(ctx);
      if (symbols.length === 0) return { ok: true, taskId: null };
      // Crypto quotes are fetched synchronously from Coinbase (best effort
      // per symbol: one failing must not block the Longbridge refresh).
      for (const symbol of symbols.filter(isCryptoSymbol)) {
        try {
          await refreshCryptoQuote(ctx, symbol);
        } catch {
          // Keep going; the symbol keeps its previous cached quote.
        }
      }
      const lbSymbols = symbols.filter((s) => !isCryptoSymbol(s));
      if (lbSymbols.length === 0) return { ok: true, taskId: null };
      if (!(await directBreakerOpen(ctx))) {
        try {
          await fetchDirectQuotes(ctx, lbSymbols, "报价刷新（直连）");
          await recordDirectSuccess(ctx);
          // Sparklines ride the same round: pull today's intraday for
          // every watchlist symbol through the same direct channel and
          // store it, so each row's thumbnail advances with the quotes.
          // Best-effort and separate from the quote result — a failed
          // intraday round keeps every stored series (and thumbnail)
          // exactly as it was, and never trips the breaker on its own.
          try {
            await fetchDirectIntradayAll(ctx, lbSymbols);
          } catch {
            // Stored intraday points stay; the next round retries.
          }
          return { ok: true, taskId: null };
        } catch {
          await recordDirectFailure(ctx);
        }
      }
      const taskId = await spawnTask(ctx, quotesTaskMessage(lbSymbols), "quotes");
      return { ok: true, taskId };
    },
  }),

  refreshChart: defineAction({
    description:
      "Refreshes candlesticks/intraday plus the quote for one symbol and period. Longbridge symbols go through the DIRECT connection (custom.longbridge-openapi WebSocket, synchronous inside the call, taskId null, incremental from the last cached candle); crypto symbols (BTCUSD.HAS.US / ETHUSD.HAS.US) are refreshed from the Coinbase public API. If the direct channel fails (or its circuit breaker is open), it falls back to a background MCP-connector task and returns that taskId.",
    request: z.object({
      symbol: z.string().min(1).max(20),
      period: z.enum(CHART_PERIODS),
    }),
    response: okResponse,
    privileged: [Privileged.fetchCoinbaseBundle, Privileged.fetchLongbridgeBundle],
    async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
      if (isCryptoSymbol(args.symbol)) {
        // Crypto refreshes run synchronously against Coinbase; a failure
        // surfaces as a readable error instead of a silently empty chart.
        try {
          await refreshCryptoChart(ctx, args.symbol, args.period);
        } catch {
          throw new Error("Coinbase 行情拉取失败，请稍后再试");
        }
        await selfHealHistory(ctx, args.symbol, args.period);
        return { ok: true, taskId: null };
      }
      const cache = await candleCacheInfo(ctx, args.symbol, args.period);
      if (!(await directBreakerOpen(ctx))) {
        try {
          await fetchDirectChart(ctx, args.symbol, args.period, cache);
          await recordDirectSuccess(ctx);
          await selfHealHistory(ctx, args.symbol, args.period);
          return { ok: true, taskId: null };
        } catch {
          await recordDirectFailure(ctx);
        }
      }
      const taskId = await spawnTask(
        ctx,
        chartTaskMessage(args.symbol, args.period, cache),
        `chart:${args.symbol}:${args.period}`,
      );
      return { ok: true, taskId };
    },
  }),

  syncWatchlist: defineAction({
    description:
      "Syncs only the 主要持仓 and 观察持仓 groups from the user's Longbridge app watchlist into this space with fresh quotes; other groups (including 全部/all) are never synced. Membership mirrors Longbridge: 主要持仓 takes the Longbridge list exactly (adds and removals); 观察持仓 is union-only — sync adds Longbridge members but never removes stocks the user added inside this space. ORDER is a full mirror of the payload (final mechanism, user 2026-11-27 18:48): 主要持仓's stored order is replaced by the payload order verbatim, existing members re-ordered included; 观察持仓 puts the payload members first in payload order and keeps space-only members after them. The sync ALWAYS runs as a background task through the MCP connector (custom.longbridge) — the only channel whose watchlist order matches the Longbridge app's display order; the direct HTTP watchlist's order differs (PLTR before QQQ) and carries no field that reproduces the app order, so the direct sync path is disabled and never writes members or order. The returned taskId is the real agent task id; taskStatus/getSyncStatus track it as before, and getSyncStatus still verifies the ingest actually landed. Quotes for the crypto symbols BTCUSD.HAS.US / ETHUSD.HAS.US come from the Coinbase public API (Longbridge has no data for them); routing is by symbol, so they coexist with the Longbridge-fed US stocks. Quote/candlestick refreshes are unaffected and stay on the direct channel.",
    request: z.object({}),
    response: okResponse,
    async handler(ctx): Promise<z.infer<typeof okResponse>> {
      await ensureSeeded(ctx);
      // Remember the sync (meta key/value, no schema change) so the
      // client can restore the capsule progress indicator after a page
      // refresh / re-entry via getSyncStatus instead of falling back to
      // a static button with no feedback. spawnTask dedupes on the
      // "sync" key: a repeat call while one sync is already running
      // returns that same task, so keep its original start time.
      const recordSync = async (taskId: string) => {
        const db = ctx.db<typeof schema>();
        const existing = (
          await db
            .select()
            .from(schema.meta)
            .where(eq(schema.meta.key, "sync_task_id"))
            .limit(1)
        )[0];
        if (existing?.value !== taskId) {
          const nowIso = new Date().toISOString();
          await db
            .insert(schema.meta)
            .values({ key: "sync_task_id", value: taskId })
            .onConflictDoUpdate({
              target: schema.meta.key,
              set: { value: taskId },
            });
          await db
            .insert(schema.meta)
            .values({ key: "sync_task_started_at", value: nowIso })
            .onConflictDoUpdate({
              target: schema.meta.key,
              set: { value: nowIso },
            });
        }
      };
      const taskId = await spawnTask(ctx, syncTaskMessage(), "sync");
      if (taskId) await recordSync(taskId);
      return { ok: true, taskId };
    },
  }),

  getSyncStatus: defineAction({
    description:
      "Reports the most recently started Longbridge watchlist sync task (recorded by syncWatchlist in meta), so the client can show its capsule progress state — including after a page refresh while the sync is still running. active is true only while the task is neither completed nor failed. applied is true only when a watchlist-group ingest actually landed at or after this sync's start (last_watchlist_sync_at, written by ingestMarketData) — a sync task can end 'completed' without ever writing, and the client must not flash 同步完成 for such a no-op run.",
    request: z.object({}),
    response: z.object({
      taskId: z.string().nullable(),
      status: z.string().nullable(),
      done: z.boolean(),
      failed: z.boolean(),
      active: z.boolean(),
      startedAt: z.string().nullable(),
      applied: z.boolean(),
      lastWatchlistSyncAt: z.string().nullable(),
    }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.meta)
        .where(
          sql`${schema.meta.key} in ('sync_task_id', 'sync_task_started_at', 'last_watchlist_sync_at')`,
        );
      const byKey = new Map(rows.map((r) => [r.key, r.value]));
      const taskId = byKey.get("sync_task_id") ?? null;
      const startedAt = byKey.get("sync_task_started_at") ?? null;
      const lastWatchlistSyncAt =
        byKey.get("last_watchlist_sync_at") ?? null;
      const applied =
        startedAt != null &&
        lastWatchlistSyncAt != null &&
        Date.parse(lastWatchlistSyncAt) >= Date.parse(startedAt);
      if (!taskId) {
        return {
          taskId: null,
          status: null,
          done: false,
          failed: false,
          active: false,
          startedAt: null,
          applied: false,
          lastWatchlistSyncAt,
        };
      }
      if (isDirectTaskId(taskId)) {
        // Legacy id recorded by the brief direct-sync experiment
        // (syncWatchlist no longer creates these — syncs are real MCP
        // tasks now). That sync finished inside its action call, so
        // there is no agent task to poll; completion is real only
        // when the ingest landed, which `applied` reports as usual.
        return {
          taskId,
          status: "completed",
          done: true,
          failed: false,
          active: false,
          startedAt,
          applied,
          lastWatchlistSyncAt,
        };
      }
      const s = await ctx.agent.status(taskId);
      const done = s.status === "completed";
      const failed = s.status === "failed" || s.status === "not_found";
      return {
        taskId,
        status: s.status,
        done,
        failed,
        active: !done && !failed,
        startedAt,
        applied,
        lastWatchlistSyncAt,
      };
    },
  }),

  taskStatus: defineAction({
    description: "Reports the lifecycle status of a background refresh task.",
    request: z.object({ taskId: z.string().min(1) }),
    response: z.object({
      status: z.string(),
      done: z.boolean(),
      failed: z.boolean(),
    }),
    async handler(ctx, args) {
      if (isDirectTaskId(args.taskId)) {
        // Legacy synthetic id of a synchronous direct sync (no longer
        // created; syncs are real MCP tasks now): it completed inside
        // the syncWatchlist call itself.
        return { status: "completed", done: true, failed: false };
      }
      const s = await ctx.agent.status(args.taskId);
      return {
        status: s.status,
        done: s.status === "completed",
        failed: s.status === "failed" || s.status === "not_found",
      };
    },
  }),

  ingestMarketData: defineAction({
    description:
      "Save action for refresh tasks: upserts quotes, static info, candlesticks, intraday points and watchlist groups fetched through the Longbridge connector or the Coinbase public API.",
    request: ingestRequest,
    response: ingestResponse,
    handler: async (ctx, args) => saveBundle(ctx, args),
  }),

  backfillHistory: defineAction({
    description:
      "One-time ~5-year history backfill (user, 2026-11-28: 帮我拉取近5年的数据）: for every watchlist symbol, extends the stored day candles back to late November 2021 (US stocks ≈1260 trading days, BTC/ETH ≈1830 calendar days) and the week candles over the same span, merging by timestamp through the shared save path — existing rows are never deleted, overlaps upsert identical values. US stocks fetch through the Longbridge direct channel's history-by-date endpoint; BTC/ETH (and any Coinbase-routed symbol) through Coinbase. A symbol whose stored history already reaches the target start is skipped, so re-running is a no-op report. Intraday points are untouched. Returns a per-symbol report: earliest stored day/week candle date and total counts after the backfill, plus how many bars this run added.",
    request: z.object({}),
    response: backfillResponse,
    privileged: [Privileged.fetchCoinbaseBundle, Privileged.fetchLongbridgeBundle],
    async handler(ctx): Promise<z.infer<typeof backfillResponse>> {
      await ensureSeeded(ctx);
      const nowSec = Math.floor(Date.now() / 1000);
      // ~5 years back from today (2026-11-28) lands at 2021-11-27; the
      // first trading day on/after it is what each source returns.
      const startTs = nowSec - BACKFILL_SPAN_SEC;
      const symbols = await watchSymbols(ctx);
      const results: z.infer<typeof backfillResponse>["results"] = [];
      for (const symbol of symbols) {
        const r: z.infer<typeof backfillResponse>["results"][number] = {
          symbol,
          dayFirst: null,
          dayCount: 0,
          dayAdded: 0,
          weekFirst: null,
          weekCount: 0,
          weekAdded: 0,
          error: null,
        };
        try {
          for (const period of ["day", "week"] as const) {
            const added = await backfillSymbolPeriod(ctx, symbol, period, startTs);
            if (period === "day") r.dayAdded = added;
            else r.weekAdded = added;
            const range = await candleCacheRange(ctx, symbol, period);
            if (range) {
              if (period === "day") {
                r.dayCount = range.count;
                r.dayFirst = isoDateOfTs(range.firstTs);
              } else {
                r.weekCount = range.count;
                r.weekFirst = isoDateOfTs(range.firstTs);
              }
            }
          }
        } catch (e) {
          r.error =
            e instanceof Error ? e.message.slice(0, 200) : "回补失败";
          // Still report whatever is stored (an earlier period of this
          // same symbol may have landed before the failure).
          try {
            const dayRange = await candleCacheRange(ctx, symbol, "day");
            if (dayRange) {
              r.dayCount = dayRange.count;
              r.dayFirst = isoDateOfTs(dayRange.firstTs);
            }
            const weekRange = await candleCacheRange(ctx, symbol, "week");
            if (weekRange) {
              r.weekCount = weekRange.count;
              r.weekFirst = isoDateOfTs(weekRange.firstTs);
            }
          } catch {
            // keep the partial report as-is
          }
        }
        results.push(r);
      }
      return { ok: true as const, targetStart: isoDateOfTs(startTs), results };
    },
  }),
} satisfies ActionsModule;
