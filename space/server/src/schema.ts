// Drizzle schema for the Longbridge chart terminal.
//
// watch_items: the user's watchlist in this space (seeded once with the two
//   Longbridge holdings named in the build request, then user-managed and
//   optionally merged with the Longbridge app watchlist on sync).
// quotes: latest quote snapshot per symbol, cached from the Longbridge MCP
//   connector (written only by ingestMarketData).
// statics: per-symbol static info (names, exchange, currency) from the
//   connector.
// candles: cached candlesticks per (symbol, period, ts); ts is unix seconds
//   at the candle's exchange-local start.
// intraday_points: cached minute-by-minute intraday line per symbol for the
//   latest fetched session date.
// meta: small key/value store (seed flag, last ingest note/time).

import { integer, real, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";

export const watchItems = sqliteTable("watch_items", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  symbol: text("symbol").notNull().unique(),
  source: text("source", { enum: ["holding", "longbridge", "manual"] })
    .notNull()
    .default("manual"),
  groupName: text("group_name"),
  sortOrder: integer("sort_order").notNull().default(0),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export const quotes = sqliteTable("quotes", {
  symbol: text("symbol").primaryKey(),
  lastDone: real("last_done"),
  prevClose: real("prev_close"),
  open: real("open"),
  high: real("high"),
  low: real("low"),
  volume: real("volume"),
  turnover: real("turnover"),
  tradeStatus: text("trade_status"),
  quoteTs: integer("quote_ts"), // unix seconds, exchange timestamp of the quote
  // US pre-market / post-market sub-quotes (Longbridge pre_market_quote /
  // post_market_quote): latest extended-hours price and its exchange
  // timestamp (unix seconds). Null for non-US symbols and crypto.
  preLastDone: real("pre_last_done"),
  preTs: integer("pre_ts"),
  postLastDone: real("post_last_done"),
  postTs: integer("post_ts"),
  // US overnight-session sub-quote (Longbridge overnight_quote, wire
  // field 13): latest overnight price + exchange timestamp (unix
  // seconds). Null for non-US symbols and crypto.
  nightLastDone: real("night_last_done"),
  nightTs: integer("night_ts"),
  fetchedAt: integer("fetched_at", { mode: "timestamp_ms" }).notNull(),
});

export const statics = sqliteTable("statics", {
  symbol: text("symbol").primaryKey(),
  nameCn: text("name_cn"),
  nameEn: text("name_en"),
  exchange: text("exchange"),
  currency: text("currency"),
  lotSize: integer("lot_size"),
  epsTtm: real("eps_ttm"),
  bps: real("bps"),
  dividendYield: real("dividend_yield"),
  totalShares: real("total_shares"),
  fetchedAt: integer("fetched_at", { mode: "timestamp_ms" }).notNull(),
});

export const candles = sqliteTable(
  "candles",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    symbol: text("symbol").notNull(),
    period: text("period").notNull(),
    ts: integer("ts").notNull(), // unix seconds
    open: real("open").notNull(),
    high: real("high").notNull(),
    low: real("low").notNull(),
    close: real("close").notNull(),
    volume: real("volume").notNull().default(0),
    turnover: real("turnover").notNull().default(0),
  },
  (t) => [uniqueIndex("candles_symbol_period_ts").on(t.symbol, t.period, t.ts)],
);

export const intradayPoints = sqliteTable(
  "intraday_points",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    symbol: text("symbol").notNull(),
    sessionDate: text("session_date").notNull(), // YYYY-MM-DD in market tz
    ts: integer("ts").notNull(), // unix seconds
    price: real("price").notNull(),
    avgPrice: real("avg_price"),
    volume: real("volume").notNull().default(0),
    turnover: real("turnover").notNull().default(0),
  },
  (t) => [uniqueIndex("intraday_symbol_ts").on(t.symbol, t.ts)],
);

// Group memberships: a symbol can belong to several synced Longbridge
// groups at once (BTC/ETH sit in both 主要持仓 and 观察持仓 in the app).
// watch_items.groupName stays the primary (first) group used for row
// ordering; this table records every synced-group membership so the
// client can render a tab per group with its full member list.
export const watchItemGroups = sqliteTable(
  "watch_item_groups",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    symbol: text("symbol").notNull(),
    groupName: text("group_name").notNull(),
    sortOrder: integer("sort_order").notNull().default(0),
  },
  (t) => [uniqueIndex("watch_item_groups_symbol_group").on(t.symbol, t.groupName)],
);

export const meta = sqliteTable("meta", {
  key: text("key").primaryKey(),
  value: text("value").notNull(),
});
