// Privileged host handlers for the chart terminal.
//
// The two crypto symbols (BTCUSD.HAS.US / ETHUSD.HAS.US) have no Longbridge
// market data, so their refreshes fetch the Coinbase Exchange public API
// directly from the host (no key required) and return a normalized bundle
// that the calling action writes through the same save path as the
// Longbridge ingest. Everything here is deterministic code — paging,
// week aggregation and VWAP are computed here, not by a background agent.
//
// Coinbase shapes (verified live 2026-11-27):
//   GET /products/{P}/ticker -> {price, volume, time(ISO), ...} (strings)
//   GET /products/{P}/candles?granularity=86400|60&start&end ->
//     [[ts, low, high, open, close, volume], ...] unix seconds, UTC buckets,
//     max 300 buckets per request (page with start/end).

import {
definePrivilegedContracts,
definePrivilegedHandlers,
z,
} from "@hatch/space-sdk";
import { execFile } from "node:child_process";
import { gunzipSync } from "node:zlib";

export const Privileged = definePrivilegedContracts({
  fetchCoinbaseBundle: {
    request: z.object({
      product: z.string().min(3).max(20),
      // "intraday": quote + the current cycle's minute points only (no
      // candles) — the lightweight per-round fetch behind the watchlist
      // sparkline thumbnails.
      mode: z.enum(["quote", "chart", "intraday"]),
      period: z.enum(["day", "week"]).optional(),
      lastCandleTs: z.number().int().nullable().optional(),
      // Backfill range mode (chart mode, user 2026-11-28: 拉取近5年数据）:
      // when backfillStartTs is set, fetch the candles in
      // [backfillStartTs, firstCandleTs) — the history OLDER than the
      // earliest cached candle — instead of the incremental/full pull.
      // firstCandleTs null means the cache is empty and the range runs
      // up to now (a fresh symbol's full ~5-year pull).
      firstCandleTs: z.number().int().nullable().optional(),
      backfillStartTs: z.number().int().optional(),
    }),
    response: z.object({
      quote: z.object({
        lastDone: z.number(),
        prevClose: z.number().nullable(),
        open: z.number(),
        high: z.number(),
        low: z.number(),
        volume: z.number(),
        quoteTs: z.number().int(),
      }),
      candles: z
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
        .max(2000)
        .optional(),
      intraday: z
        .object({
          sessionDate: z.string(),
          points: z
            .array(
              z.object({
                ts: z.number().int(),
                price: z.number(),
                avgPrice: z.number().nullable(),
                volume: z.number(),
                turnover: z.number(),
              }),
            )
            .max(1500),
        })
        .optional(),
    }),
    timeoutMs: 120000,
  },

  // Longbridge DIRECT channel (custom.longbridge-openapi, OAuth Bearer,
  // scopes: basic market data + watchlist only). Quotes / candlesticks /
  // intraday have no HTTP paths on this API (verified 404), so this
  // handler speaks the official binary WebSocket protocol to
  // openapi-quote.longbridge.com: it first obtains a one-time socket
  // password (OTP) through the connector helper (GET /v1/socket/token —
  // the helper holds the OAuth credential; this code never sees a token),
  // then auths the socket with the OTP (metadata need_over_night_quote=
  // true so US intraday includes the overnight session), and issues
  // request/response packets (protobuf bodies) for quote (cmd 11),
  // static_info (cmd 10), candlesticks (cmd 19), history candlesticks by
  // date (cmd 27) and intraday (cmd 18). Packet framing and protobuf
  // field numbers follow the official docs (open.longbridge.com) and the
  // official longbridge-wscli codec; the whole flow was verified live
  // against the user's account on 2026-11-27 and matched the MCP
  // channel's values exactly (quote, day candles, 564-point all-session
  // intraday). Rate discipline (the user's requirement): requests on one
  // connection are strictly sequential with a >=120ms gap (documented
  // limit is 10 calls/sec, 5 concurrent), and a failed bundle is retried
  // once on a fresh connection after a backoff (3s when the failure was
  // a rate-limit error, else 1.5s); a second failure throws and the
  // calling action falls back to the MCP channel / opens the breaker.
  fetchLongbridgeBundle: {
    request: z.object({
      mode: z.enum(["quotes", "chart", "intradayAll"]),
      // mode "quotes": batch quote + static info for these symbols.
      symbols: z.array(z.string().min(1).max(20)).max(100).optional(),
      // mode "chart": one symbol's quote + candles (+ intraday for day).
      symbol: z.string().min(1).max(20).optional(),
      period: z.enum(["day", "week"]).optional(),
      lastCandleTs: z.number().int().nullable().optional(),
      // Backfill range mode (chart mode, user 2026-11-28: 拉取近5年数据）:
      // when backfillStartTs is set, page history-by-date over
      // [backfillStartTs, firstCandleTs) — the history OLDER than the
      // earliest cached candle — and return only those candles (no
      // quote, no intraday). firstCandleTs null = empty cache, range
      // runs up to now.
      firstCandleTs: z.number().int().nullable().optional(),
      backfillStartTs: z.number().int().optional(),
    }),
    response: z.object({
      quotes: z
        .array(
          z.object({
            symbol: z.string(),
            lastDone: z.number().nullable(),
            prevClose: z.number().nullable(),
            open: z.number().nullable(),
            high: z.number().nullable(),
            low: z.number().nullable(),
            volume: z.number().nullable(),
            turnover: z.number().nullable(),
            tradeStatus: z.string().nullable(),
            quoteTs: z.number().int().nullable(),
            // US extended-hours sub-quotes (pre_market_quote field 11 /
            // post_market_quote field 12 of the quote message — wire
            // numbers dumped and verified live 2026-11-27): latest
            // price + exchange timestamp (unix seconds). Null when the
            // response carries no such sub-quote (non-US symbols).
            preMarket: z
              .object({
                lastDone: z.number().nullable(),
                ts: z.number().int().nullable(),
              })
              .nullable(),
            postMarket: z
              .object({
                lastDone: z.number().nullable(),
                ts: z.number().int().nullable(),
              })
              .nullable(),
            overnight: z
              .object({
                lastDone: z.number().nullable(),
                ts: z.number().int().nullable(),
              })
              .nullable(),
          }),
        )
        .max(100),
      statics: z
        .array(
          z.object({
            symbol: z.string(),
            nameCn: z.string().nullable(),
            nameEn: z.string().nullable(),
            exchange: z.string().nullable(),
            currency: z.string().nullable(),
            lotSize: z.number().int().nullable(),
            epsTtm: z.number().nullable(),
            bps: z.number().nullable(),
            dividendYield: z.number().nullable(),
            totalShares: z.number().nullable(),
          }),
        )
        .max(100)
        .optional(),
      candles: z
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
        .max(1600)
        .optional(),
      intraday: z
        .object({
          sessionDate: z.string(),
          points: z
            .array(
              z.object({
                ts: z.number().int(),
                price: z.number(),
                avgPrice: z.number().nullable(),
                volume: z.number(),
                turnover: z.number(),
              }),
            )
            .max(1500),
        })
        .optional(),
      // mode "intradayAll": one intraday series per requested symbol
      // (symbols that fail individually are simply absent).
      intradays: z
        .array(
          z.object({
            symbol: z.string(),
            sessionDate: z.string(),
            points: z
              .array(
                z.object({
                  ts: z.number().int(),
                  price: z.number(),
                  avgPrice: z.number().nullable(),
                  volume: z.number(),
                  turnover: z.number(),
                }),
              )
              .max(1500),
          }),
        )
        .max(100)
        .optional(),
    }),
    timeoutMs: 120000,
  },

  // The watchlist groups themselves DO have an HTTP path on the direct
  // API: GET /v1/watchlist/groups via the connector helper (the helper
  // attaches the OAuth credential; only its JSON output crosses into
  // here). Returns every group in API order with member symbols verbatim
  // (crypto symbols arrive as BTCUSD.HAS without the .US suffix — the
  // calling action normalizes); filtering to the two synced groups and
  // all write rules live in the action layer, same as before.
  fetchLongbridgeGroups: {
    request: z.object({}),
    response: z.object({
      groups: z
        .array(
          z.object({
            name: z.string(),
            symbols: z.array(z.string().max(24)).max(200),
          }),
        )
        .max(50),
    }),
    timeoutMs: 60000,
  },
});

const BASE = "https://api.exchange.coinbase.com";
const ET = "America/New_York";

async function getJson(path: string): Promise<unknown> {
  const res = await fetch(`${BASE}${path}`, {
    headers: { "User-Agent": "Mozilla/5.0", Accept: "application/json" },
    signal: AbortSignal.timeout(30000),
  });
  if (!res.ok) throw new Error(`Coinbase 请求失败（HTTP ${res.status}）：${path}`);
  return res.json();
}

interface RawCandle {
  ts: number;
  low: number;
  high: number;
  open: number;
  close: number;
  volume: number;
}

function parseCandles(raw: unknown): RawCandle[] {
  if (!Array.isArray(raw)) return [];
  const out: RawCandle[] = [];
  for (const row of raw) {
    if (!Array.isArray(row) || row.length < 6) continue;
    const [ts, low, high, open, close, volume] = row.map((v) => Number(v));
    if (
      ts == null || low == null || high == null || open == null ||
      close == null || volume == null ||
      !Number.isFinite(ts) || !Number.isFinite(close)
    ) {
      continue;
    }
    out.push({ ts, low, high, open, close, volume });
  }
  out.sort((a, b) => a.ts - b.ts);
  return out;
}

const iso = (sec: number) => new Date(sec * 1000).toISOString();

/** All candles of one granularity in [startSec, endSec), paged 300 at a time. */
async function candlesRange(
  product: string,
  granularity: number,
  startSec: number,
  endSec: number,
): Promise<RawCandle[]> {
  const byTs = new Map<number, RawCandle>();
  const step = 300 * granularity;
  for (let s = startSec; s < endSec; s += step) {
    const e = Math.min(s + step, endSec);
    const raw = await getJson(
      `/products/${product}/candles?granularity=${granularity}&start=${iso(s)}&end=${iso(e)}`,
    );
    for (const c of parseCandles(raw)) byTs.set(c.ts, c);
  }
  return [...byTs.values()].sort((a, b) => a.ts - b.ts);
}

function tzOffsetSeconds(tz: string, unixSec: number): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(new Date(unixSec * 1000));
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value ?? 0);
  const asUtc =
    Date.UTC(get("year"), get("month") - 1, get("day"), get("hour"), get("minute"), get("second")) / 1000;
  return asUtc - unixSec;
}

/** Unix seconds for a wall-clock time in tz (two passes settle DST days). */
function zonedToUtc(
  tz: string,
  y: number,
  mo: number,
  d: number,
  h: number,
  mi: number,
): number {
  const wall = Date.UTC(y, mo - 1, d, h, mi) / 1000;
  const first = wall - tzOffsetSeconds(tz, wall);
  return wall - tzOffsetSeconds(tz, first);
}

function etDateOf(unixSec: number): string {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: ET,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date(unixSec * 1000));
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "00";
  return `${get("year")}-${get("month")}-${get("day")}`;
}

/** Start of the current 24h cycle: the most recent 20:00 ET at or before now. */
function etCycleStart(nowSec: number): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: ET,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date(nowSec * 1000));
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value ?? 0);
  let candidate = zonedToUtc(ET, get("year"), get("month"), get("day"), 20, 0);
  if (candidate > nowSec) {
    const prev = new Date(Date.UTC(get("year"), get("month") - 1, get("day") - 1));
    candidate = zonedToUtc(
      ET,
      prev.getUTCFullYear(),
      prev.getUTCMonth() + 1,
      prev.getUTCDate(),
      20,
      0,
    );
  }
  return candidate;
}

type Bundle = {
  quote: {
    lastDone: number;
    prevClose: number | null;
    open: number;
    high: number;
    low: number;
    volume: number;
    quoteTs: number;
  };
  candles?: {
    ts: number;
    open: number;
    high: number;
    low: number;
    close: number;
    volume: number;
    turnover: number;
  }[];
  intraday?: {
    sessionDate: string;
    points: {
      ts: number;
      price: number;
      avgPrice: number | null;
      volume: number;
      turnover: number;
    }[];
  };
};

const toPoint = (c: RawCandle) => ({
  ts: c.ts,
  open: c.open,
  high: c.high,
  low: c.low,
  close: c.close,
  volume: c.volume,
  turnover: c.close * c.volume, // Coinbase has no turnover field; close × volume approximation
});

/** Minute points for the current 24h cycle (20:00 ET start), avgPrice = cumulative VWAP. */
async function coinbaseIntradayPoints(
  product: string,
  now: number,
): Promise<NonNullable<Bundle["intraday"]>["points"]> {
  const start = etCycleStart(now);
  const mins = await candlesRange(product, 60, start, now + 60);
  let cumVol = 0;
  let cumTurn = 0;
  return mins.map((c) => {
    cumVol += c.volume;
    cumTurn += c.close * c.volume;
    return {
      ts: c.ts,
      price: c.close,
      avgPrice: cumVol > 0 ? cumTurn / cumVol : c.close,
      volume: c.volume,
      turnover: c.close * c.volume,
    };
  });
}

async function fetchCoinbaseBundle(args: {
  product: string;
  mode: "quote" | "chart" | "intraday";
  period?: "day" | "week";
  lastCandleTs?: number | null;
  firstCandleTs?: number | null;
  backfillStartTs?: number;
}): Promise<Bundle> {
  const now = Math.floor(Date.now() / 1000);
  const tickerRaw = (await getJson(`/products/${args.product}/ticker`)) as {
    price?: string;
    volume?: string;
    time?: string;
  };
  const daily = parseCandles(
    await getJson(`/products/${args.product}/candles?granularity=86400`),
  );
  const cur = daily[daily.length - 1];
  if (!cur) throw new Error("Coinbase 未返回日 K 数据");
  const prev = daily[daily.length - 2];
  const quote: Bundle["quote"] = {
    lastDone: Number(tickerRaw.price ?? cur.close),
    prevClose: prev ? prev.close : null,
    open: cur.open,
    high: cur.high,
    low: cur.low,
    volume: Number(tickerRaw.volume ?? cur.volume),
    quoteTs: tickerRaw.time
      ? Math.floor(Date.parse(tickerRaw.time) / 1000)
      : now,
  };
  const bundle: Bundle = { quote };
  if (args.mode === "intraday") {
    // Sparkline fetch: the current cycle's minute points ride along with
    // the quote; no candle paging. Best-effort — a failed minute fetch
    // still returns the quote, and the caller keeps the stored points.
    try {
      const points = await coinbaseIntradayPoints(args.product, now);
      const lastPoint = points[points.length - 1];
      if (lastPoint) {
        bundle.intraday = {
          sessionDate: etDateOf(lastPoint.ts + 4 * 3600),
          points,
        };
      }
    } catch {
      // quote-only bundle this round
    }
    return bundle;
  }
  if (args.mode !== "chart" || !args.period) return bundle;

  if (args.period === "day") {
    const lastTs = args.lastCandleTs ?? null;
    if (args.backfillStartTs != null) {
      // Backfill range mode: every daily bucket from the ~5-year target
      // start up to the earliest cached candle (or now when the cache
      // is empty). No intraday — the stored current session is not part
      // of a history backfill and stays untouched.
      const endTs = args.firstCandleTs ?? now + 3600;
      const days = (
        await candlesRange(args.product, 86400, args.backfillStartTs, endTs)
      ).filter((c) => c.ts < endTs);
      bundle.candles = days.map(toPoint);
      return bundle;
    }
    const days = lastTs
      ? (await candlesRange(args.product, 86400, lastTs - 86400, now + 3600)).filter(
          (c) => c.ts >= lastTs,
        )
      : await candlesRange(args.product, 86400, now - 1830 * 86400, now + 3600);
    bundle.candles = days.map(toPoint);
    // Intraday: minute candles for the current 24h cycle (20:00 ET start),
    // unelapsed minutes simply absent; avgPrice is the cumulative VWAP.
    const points = await coinbaseIntradayPoints(args.product, now);
    const lastPoint = points[points.length - 1];
    if (lastPoint) {
      bundle.intraday = {
        sessionDate: etDateOf(lastPoint.ts + 4 * 3600),
        points,
      };
    }
    return bundle;
  }

  // week: aggregate daily buckets by ISO week (Monday 00:00 UTC).
  const lastTs = args.lastCandleTs ?? null;
  let from = lastTs ? lastTs - 7 * 86400 : now - 1830 * 86400;
  // Backfill range mode: aggregate only the weeks older than the
  // earliest cached week candle, starting from that first week's
  // Monday so its bar is complete; `cutoff` drops the week the cache
  // already starts with (and anything newer).
  let cutoff: number | null = null;
  if (args.backfillStartTs != null) {
    const dow = new Date(args.backfillStartTs * 1000).getUTCDay();
    from = args.backfillStartTs - ((dow + 6) % 7) * 86400;
    cutoff = args.firstCandleTs ?? now + 3600;
  }
  const days = await candlesRange(
    args.product,
    86400,
    from,
    cutoff ?? now + 3600,
  );
  const weeks = new Map<number, ReturnType<typeof toPoint>>();
  for (const c of days) {
    const dow = new Date(c.ts * 1000).getUTCDay();
    const monday = c.ts - ((dow + 6) % 7) * 86400;
    const w = weeks.get(monday);
    if (!w) {
      weeks.set(monday, { ...toPoint(c), ts: monday });
    } else {
      w.high = Math.max(w.high, c.high);
      w.low = Math.min(w.low, c.low);
      w.close = c.close;
      w.volume += c.volume;
      w.turnover += c.close * c.volume;
    }
  }
  let arr = [...weeks.values()].sort((a, b) => a.ts - b.ts);
  if (cutoff != null) arr = arr.filter((w) => w.ts < cutoff);
  else if (lastTs) arr = arr.filter((w) => w.ts >= lastTs);
  bundle.candles = arr;
  return bundle;
}

export const PrivilegedHandlers = definePrivilegedHandlers(Privileged, {
  fetchCoinbaseBundle: fetchCoinbaseBundle,
  fetchLongbridgeBundle: fetchLongbridgeBundle,
  fetchLongbridgeGroups: fetchLongbridgeGroups,
});

// ---------------------------------------------------------------------------
// Longbridge direct channel implementation (see the contract comments
// above). Everything below is deterministic code: the connector helper is
// spawned only for the two HTTP reads (socket OTP, watchlist groups); all
// market data flows over one short-lived authenticated WebSocket per
// bundle, requests strictly sequential with >=120ms pacing.
// ---------------------------------------------------------------------------

const LB_HELPER_PATH = `${process.env.HOME ?? "/home/hatch"}/workspace/custom-connectors/custom.longbridge-openapi/bin/client.py`;
const LB_WS_URL = "wss://openapi-quote.longbridge.com/v2?version=1&codec=1&platform=9";
const LB_CMD = {
  AUTH: 2,
  STATIC_INFO: 10,
  QUOTE: 11,
  INTRADAY: 18,
  CANDLESTICKS: 19,
  HISTORY_CANDLESTICKS: 27,
} as const;
const LB_PERIOD: Record<string, number> = { day: 1000, week: 2000 };
// TradeStatus enum (docs) -> the string form the MCP channel stored.
const LB_TRADE_STATUS = [
  "Normal",
  "Halted",
  "Delisted",
  "Fuse",
  "PrepareList",
  "CodeMoved",
  "ToBeOpened",
  "SplitStockHalts",
  "Expired",
  "WarrantPrepareList",
  "Suspend",
];

/** Run the direct connector helper for one GET; resolves the API envelope. */
function lbHelperGet(path: string): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    execFile(
      "python3",
      [LB_HELPER_PATH, "get", path],
      { timeout: 30000, maxBuffer: 16 * 1024 * 1024 },
      (err, stdout) => {
        if (err) {
          reject(new Error(`直连助手调用失败（${path}）：${err.message}`));
          return;
        }
        try {
          const parsed = JSON.parse(stdout) as {
            ok?: boolean;
            data?: Record<string, unknown>;
            error?: string;
          };
          if (!parsed.ok || !parsed.data) {
            reject(new Error(`直连助手返回失败（${path}）：${parsed.error ?? stdout.slice(0, 200)}`));
            return;
          }
          resolve(parsed.data);
        } catch {
          reject(new Error(`直连助手输出无法解析（${path}）`));
        }
      },
    );
  });
}

/** One-time socket password for the quote WebSocket (never the OAuth token). */
async function lbSocketOtp(): Promise<string> {
  const envelope = await lbHelperGet("/v1/socket/token");
  const data = envelope.data as { otp?: unknown } | undefined;
  if (!data || typeof data.otp !== "string" || data.otp.length === 0) {
    throw new Error("长桥直连未返回 WebSocket 入场令牌（OTP）");
  }
  return data.otp;
}

async function fetchLongbridgeGroups(): Promise<{
  groups: { name: string; symbols: string[] }[];
}> {
  const envelope = await lbHelperGet("/v1/watchlist/groups");
  const data = envelope.data as
    | { groups?: { name?: unknown; securities?: { symbol?: unknown }[] }[] }
    | undefined;
  const groups = (data?.groups ?? []).map((g) => ({
    name: typeof g.name === "string" ? g.name : "",
    symbols: (g.securities ?? [])
      .map((sec) => sec.symbol)
      .filter((sym): sym is string => typeof sym === "string"),
  }));
  return { groups: groups.filter((g) => g.name.length > 0) };
}

// ---------- minimal protobuf codec (only what the quote protocol needs) --

function pbVarint(v: number | bigint): number[] {
  let x = BigInt(v);
  const out: number[] = [];
  do {
    let b = Number(x & 0x7fn);
    x >>= 7n;
    if (x !== 0n) b |= 0x80;
    out.push(b);
  } while (x !== 0n);
  return out;
}
function pbTag(field: number, wire: number): number[] {
  return pbVarint((field << 3) | wire);
}
function pbString(field: number, value: string): number[] {
  const bytes = new TextEncoder().encode(value);
  return [...pbTag(field, 2), ...pbVarint(bytes.length), ...bytes];
}
function pbInt(field: number, value: number): number[] {
  return [...pbTag(field, 0), ...pbVarint(value)];
}
function pbMsg(field: number, body: number[]): number[] {
  return [...pbTag(field, 2), ...pbVarint(body.length), ...body];
}

interface PbField {
  wire: number;
  varint?: bigint;
  bytes?: Uint8Array;
}
function pbDecode(buf: Uint8Array): Map<number, PbField[]> {
  const map = new Map<number, PbField[]>();
  let pos = 0;
  const readVarint = (): bigint => {
    let result = 0n;
    let shift = 0n;
    while (pos < buf.length) {
      const b = buf[pos++]!;
      result |= BigInt(b & 0x7f) << shift;
      if ((b & 0x80) === 0) break;
      shift += 7n;
      if (shift > 70n) throw new Error("protobuf varint 过长");
    }
    return result;
  };
  while (pos < buf.length) {
    const t = readVarint();
    const field = Number(t >> 3n);
    const wire = Number(t & 7n);
    const f: PbField = { wire };
    if (wire === 0) {
      f.varint = readVarint();
    } else if (wire === 2) {
      const len = Number(readVarint());
      f.bytes = buf.slice(pos, pos + len);
      pos += len;
    } else if (wire === 1) {
      pos += 8;
    } else if (wire === 5) {
      pos += 4;
    } else {
      throw new Error(`protobuf wire type 不支持：${wire}`);
    }
    const arr = map.get(field) ?? [];
    arr.push(f);
    map.set(field, arr);
  }
  return map;
}
const pbStr = (f?: PbField): string =>
  f?.bytes ? new TextDecoder().decode(f.bytes) : "";
const pbNum = (f?: PbField): number => (f?.varint != null ? Number(f.varint) : 0);
/** Decimal-as-string field -> number|null (empty string means "no value"). */
const pbPrice = (f?: PbField): number | null => {
  const v = pbStr(f);
  if (v === "") return null;
  const parsed = Number(v);
  return Number.isFinite(parsed) ? parsed : null;
};

// ---------- packet codec (official longbridge-wscli framing) -------------

function lbEncodeRequest(
  cmd: number,
  requestId: number,
  timeoutMs: number,
  body: Uint8Array,
): Uint8Array {
  const out = new Uint8Array(11 + body.length);
  const dv = new DataView(out.buffer);
  out[0] = 1; // packet type: request (no signature, no gzip)
  out[1] = cmd;
  dv.setUint32(2, requestId, false);
  dv.setUint16(6, Math.min(timeoutMs, 60000), false);
  out[8] = (body.length >> 16) & 0xff;
  out[9] = (body.length >> 8) & 0xff;
  out[10] = body.length & 0xff;
  out.set(body, 11);
  return out;
}

interface LbPacket {
  type: number; // 2 = response, 3 = push
  cmd: number;
  requestId: number;
  status: number;
  body: Uint8Array;
}

function lbDecodePacket(data: Uint8Array): LbPacket {
  if (data.length < 2) throw new Error("长桥行情报文过短");
  const header = data[0]!;
  const type = header & 0x0f;
  const gzipped = (header & 0x20) !== 0;
  const cmd = data[1]!;
  const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
  if (type === 2) {
    const requestId = dv.getUint32(2, false);
    const status = data[6]!;
    const len = (data[7]! << 16) | (data[8]! << 8) | data[9]!;
    let body = data.slice(10, 10 + len);
    if (gzipped) body = new Uint8Array(gunzipSync(body));
    return { type, cmd, requestId, status, body };
  }
  if (type === 3) {
    const len = (data[2]! << 16) | (data[3]! << 8) | data[4]!;
    let body = data.slice(5, 5 + len);
    if (gzipped) body = new Uint8Array(gunzipSync(body));
    return { type, cmd, requestId: 0, status: 0, body };
  }
  throw new Error(`长桥行情报文类型异常：${type}`);
}

class LbError extends Error {
  rateLimited: boolean;
  constructor(message: string, rateLimited = false) {
    super(message);
    this.rateLimited = rateLimited;
  }
}

interface WsLike {
  binaryType: string;
  send(data: Uint8Array): void;
  close(): void;
  addEventListener(
    type: string,
    listener: (ev: { data?: unknown }) => void,
  ): void;
}

/**
 * One short-lived authenticated quote connection. Requests are issued
 * strictly one at a time with >=120ms between sends (documented limit:
 * 10 calls/sec, 5 concurrent — a bundle needs only a handful of calls).
 */
class LbSession {
  private ws: WsLike;
  private nextId = 0;
  private lastSendAt = 0;
  private pending = new Map<
    number,
    { resolve: (p: LbPacket) => void; reject: (e: Error) => void }
  >();

  static async open(otp: string): Promise<LbSession> {
    const ctor = (
      globalThis as {
        WebSocket?: new (
          url: string,
          opts?: { proxy?: string },
        ) => WsLike;
      }
    ).WebSocket;
    if (!ctor) throw new LbError("当前运行环境没有 WebSocket 客户端");
    const proxy =
      process.env.HTTPS_PROXY ??
      process.env.https_proxy ??
      process.env.ALL_PROXY ??
      process.env.all_proxy;
    const ws = new ctor(LB_WS_URL, proxy ? { proxy } : undefined);
    ws.binaryType = "arraybuffer";
    const session = new LbSession(ws);
    await new Promise<void>((resolve, reject) => {
      const to = setTimeout(
        () => reject(new LbError("长桥行情 WebSocket 连接超时")),
        15000,
      );
      ws.addEventListener("open", () => {
        clearTimeout(to);
        resolve();
      });
      ws.addEventListener("error", () => {
        clearTimeout(to);
        reject(new LbError("长桥行情 WebSocket 连接失败"));
      });
    });
    // Auth is the first packet; metadata need_over_night_quote=true turns
    // on the US overnight session for pull and push alike (docs Q6).
    const metaEntry = [
      ...pbString(1, "need_over_night_quote"),
      ...pbString(2, "true"),
    ];
    const authBody = [...pbString(1, otp), ...pbMsg(2, metaEntry)];
    const resp = await session.request(LB_CMD.AUTH, authBody, 8000);
    if (resp.status !== 0) {
      session.close();
      throw new LbError(`长桥行情 WebSocket 鉴权失败（status ${resp.status}）`);
    }
    return session;
  }

  private constructor(ws: WsLike) {
    this.ws = ws;
    ws.addEventListener("message", (ev) => {
      if (!(ev.data instanceof ArrayBuffer)) return;
      let pkt: LbPacket;
      try {
        pkt = lbDecodePacket(new Uint8Array(ev.data));
      } catch {
        return; // undecodable frame — not a response to any request
      }
      if (pkt.type === 2) {
        const waiter = this.pending.get(pkt.requestId);
        if (waiter) {
          this.pending.delete(pkt.requestId);
          waiter.resolve(pkt);
        }
      }
      // Push packets (quotes we never subscribed to, server close notices)
      // need no handling for one-shot pulls.
    });
    ws.addEventListener("close", () => {
      for (const waiter of this.pending.values()) {
        waiter.reject(new LbError("长桥行情 WebSocket 连接已断开"));
      }
      this.pending.clear();
    });
  }

  async request(cmd: number, body: number[], timeoutMs = 20000): Promise<LbPacket> {
    const since = Date.now() - this.lastSendAt;
    if (since < 120) {
      await new Promise((r) => setTimeout(r, 120 - since));
    }
    const id = ++this.nextId;
    const pkt = lbEncodeRequest(cmd, id, timeoutMs, new Uint8Array(body));
    const promise = new Promise<LbPacket>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      setTimeout(() => {
        if (this.pending.delete(id)) {
          reject(new LbError(`长桥行情请求超时（cmd ${cmd}）`));
        }
      }, timeoutMs + 3000);
    });
    this.lastSendAt = Date.now();
    this.ws.send(pkt);
    return promise;
  }

  /** Request that must succeed: a non-zero status becomes an LbError. */
  async call(cmd: number, body: number[], timeoutMs?: number): Promise<Uint8Array> {
    const resp = await this.request(cmd, body, timeoutMs);
    if (resp.status !== 0) {
      let code = 0;
      let msg = "";
      try {
        const err = pbDecode(resp.body);
        code = pbNum(err.get(1)?.[0]);
        msg = pbStr(err.get(2)?.[0]);
      } catch {
        // keep the generic message below
      }
      throw new LbError(
        `长桥行情接口错误（cmd ${cmd}，业务码 ${code || resp.status}）${msg ? `：${msg}` : ""}`,
        code === 301606,
      );
    }
    return resp.body;
  }

  close() {
    try {
      this.ws.close();
    } catch {
      // already closed
    }
  }
}

/**
 * Run `fn` on an authenticated session; on any failure, wait out a
 * backoff and retry the whole unit once on a fresh OTP + connection
 * (the documented rate-limit error 301606 gets the longer backoff).
 */
async function lbWithSession<T>(fn: (s: LbSession) => Promise<T>): Promise<T> {
  let lastError: unknown = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    if (attempt > 0) {
      const backoff =
        lastError instanceof LbError && lastError.rateLimited ? 3000 : 1500;
      await new Promise((r) => setTimeout(r, backoff));
    }
    let session: LbSession | null = null;
    try {
      const otp = await lbSocketOtp();
      session = await LbSession.open(otp);
      return await fn(session);
    } catch (e) {
      lastError = e;
    } finally {
      session?.close();
    }
  }
  throw lastError instanceof Error
    ? lastError
    : new LbError("长桥直连行情拉取失败");
}

// ---------- response decoders (field numbers per the official docs) ------

type LbQuote = {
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
};
type LbStatic = {
  symbol: string;
  nameCn: string | null;
  nameEn: string | null;
  exchange: string | null;
  currency: string | null;
  lotSize: number | null;
  epsTtm: number | null;
  bps: number | null;
  dividendYield: number | null;
  totalShares: number | null;
};
type LbCandle = {
  ts: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  turnover: number;
};

const emptyToNull = (v: string): string | null => (v === "" ? null : v);

/** PrePostQuote sub-message: last_done=1 (price string), timestamp=2. */
function decodePrePost(
  f?: PbField,
): { lastDone: number | null; ts: number | null } | null {
  if (!f?.bytes) return null;
  const sub = pbDecode(f.bytes);
  const lastDone = pbPrice(sub.get(1)?.[0]);
  const ts =
    sub.get(2)?.[0]?.varint != null ? pbNum(sub.get(2)?.[0]) : null;
  if (lastDone == null && ts == null) return null;
  return { lastDone, ts };
}

function decodeQuotes(body: Uint8Array): LbQuote[] {
  const msg = pbDecode(body);
  const out: LbQuote[] = [];
  for (const item of msg.get(1) ?? []) {
    if (!item.bytes) continue;
    const q = pbDecode(item.bytes);
    const status = pbNum(q.get(10)?.[0]);
    out.push({
      symbol: pbStr(q.get(1)?.[0]),
      lastDone: pbPrice(q.get(2)?.[0]),
      prevClose: pbPrice(q.get(3)?.[0]),
      open: pbPrice(q.get(4)?.[0]),
      high: pbPrice(q.get(5)?.[0]),
      low: pbPrice(q.get(6)?.[0]),
      volume: q.get(8)?.[0]?.varint != null ? pbNum(q.get(8)?.[0]) : null,
      turnover: pbPrice(q.get(9)?.[0]),
      tradeStatus: LB_TRADE_STATUS[status] ?? "Normal",
      quoteTs: q.get(7)?.[0]?.varint != null ? pbNum(q.get(7)?.[0]) : null,
      // SecurityQuote extended-hours sub-quotes — field numbers dumped
      // from the raw wire and cross-checked against the MCP channel's
      // quote JSON on 2026-11-27 (during pre-market): field 11 is the
      // PRE-market quote (QQQ 647.16 @ 07:14 ET, live), field 12 the
      // POST-market quote (636.65 @ 2026-11-25 19:59:57 ET, to the
      // second), field 13 the overnight quote (651.98 @ 04:00 ET) —
      // the doc listing that puts trade_session at 11 does not match
      // what pull responses actually carry.
      preMarket: decodePrePost(q.get(11)?.[0]),
      postMarket: decodePrePost(q.get(12)?.[0]),
      overnight: decodePrePost(q.get(13)?.[0]),
    });
  }
  return out;
}

function decodeStatics(body: Uint8Array): LbStatic[] {
  const msg = pbDecode(body);
  const out: LbStatic[] = [];
  for (const item of msg.get(1) ?? []) {
    if (!item.bytes) continue;
    const st = pbDecode(item.bytes);
    out.push({
      symbol: pbStr(st.get(1)?.[0]),
      nameCn: emptyToNull(pbStr(st.get(2)?.[0])),
      nameEn: emptyToNull(pbStr(st.get(3)?.[0])),
      exchange: emptyToNull(pbStr(st.get(6)?.[0])),
      currency: emptyToNull(pbStr(st.get(7)?.[0])),
      lotSize: st.get(8)?.[0]?.varint != null ? pbNum(st.get(8)?.[0]) : null,
      epsTtm: pbPrice(st.get(13)?.[0]),
      bps: pbPrice(st.get(14)?.[0]),
      dividendYield: pbPrice(st.get(15)?.[0]),
      totalShares:
        st.get(9)?.[0]?.varint != null ? pbNum(st.get(9)?.[0]) : null,
    });
  }
  return out;
}

function decodeCandles(body: Uint8Array): LbCandle[] {
  const msg = pbDecode(body);
  const out: LbCandle[] = [];
  for (const item of msg.get(2) ?? []) {
    if (!item.bytes) continue;
    const c = pbDecode(item.bytes);
    // Candlestick: close=1, open=2, low=3, high=4, volume=5, turnover=6,
    // timestamp=7 (docs; verified against MCP values 2026-11-27).
    const close = pbPrice(c.get(1)?.[0]);
    const open = pbPrice(c.get(2)?.[0]);
    const low = pbPrice(c.get(3)?.[0]);
    const high = pbPrice(c.get(4)?.[0]);
    if (close == null || open == null || low == null || high == null) continue;
    out.push({
      ts: pbNum(c.get(7)?.[0]),
      open,
      high,
      low,
      close,
      volume: pbNum(c.get(5)?.[0]),
      turnover: pbPrice(c.get(6)?.[0]) ?? 0,
    });
  }
  out.sort((a, b) => a.ts - b.ts);
  return out;
}

function decodeIntraday(body: Uint8Array): {
  ts: number;
  price: number;
  avgPrice: number | null;
  volume: number;
  turnover: number;
}[] {
  const msg = pbDecode(body);
  const out: {
    ts: number;
    price: number;
    avgPrice: number | null;
    volume: number;
    turnover: number;
  }[] = [];
  for (const item of msg.get(2) ?? []) {
    if (!item.bytes) continue;
    const l = pbDecode(item.bytes);
    // Line: price=1, timestamp=2, volume=3, turnover=4, avg_price=5.
    const price = pbPrice(l.get(1)?.[0]);
    if (price == null) continue;
    out.push({
      ts: pbNum(l.get(2)?.[0]),
      price,
      avgPrice: pbPrice(l.get(5)?.[0]),
      volume: pbNum(l.get(3)?.[0]),
      turnover: pbPrice(l.get(4)?.[0]) ?? 0,
    });
  }
  out.sort((a, b) => a.ts - b.ts);
  return out;
}

function multiSymbolBody(symbols: string[]): number[] {
  return symbols.flatMap((sym) => pbString(1, sym));
}

/**
 * One batched request, with a per-symbol fallback when the batch itself
 * errors (a single symbol without quotes must not poison the rest of
 * the watchlist). Returns every decoded item across the responses.
 */
async function lbBatchOrSingles<T>(
  session: LbSession,
  cmd: number,
  symbols: string[],
  decode: (body: Uint8Array) => T[],
): Promise<T[]> {
  try {
    const body = await session.call(cmd, multiSymbolBody(symbols));
    return decode(body);
  } catch (batchError) {
    if (symbols.length <= 1) throw batchError;
    const out: T[] = [];
    let failures = 0;
    for (const symbol of symbols) {
      try {
        const body = await session.call(cmd, multiSymbolBody([symbol]));
        out.push(...decode(body));
      } catch {
        failures++;
      }
    }
    if (failures === symbols.length) throw batchError;
    return out;
  }
}

const yyyymmdd = (sec: number): string => {
  const d = new Date(sec * 1000);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, "0");
  const day = String(d.getUTCDate()).padStart(2, "0");
  return `${y}${m}${day}`;
};

/** Calendar date (YYYY-MM-DD) of an instant in a market timezone. */
function marketDateOf(unixSec: number, tz: string): string {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date(unixSec * 1000));
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "00";
  return `${get("year")}-${get("month")}-${get("day")}`;
}

function marketTzOf(symbol: string): string {
  if (symbol.endsWith(".HK")) return "Asia/Hong_Kong";
  if (symbol.endsWith(".SH") || symbol.endsWith(".SZ")) return "Asia/Shanghai";
  if (symbol.endsWith(".SG")) return "Asia/Singapore";
  return "America/New_York";
}

type LbBundle = {
  quotes: LbQuote[];
  statics?: LbStatic[];
  candles?: LbCandle[];
  intraday?: {
    sessionDate: string;
    points: {
      ts: number;
      price: number;
      avgPrice: number | null;
      volume: number;
      turnover: number;
    }[];
  };
  intradays?: {
    symbol: string;
    sessionDate: string;
    points: {
      ts: number;
      price: number;
      avgPrice: number | null;
      volume: number;
      turnover: number;
    }[];
  }[];
};

/**
 * Paged history-by-date pull over [startSec, endTs): ~1-year chunks
 * (about 250 day bars each, safely under any per-request cap), merged
 * and deduped by ts on the one throttled session. Only candles
 * starting before endTs are kept, so the caller picks the exact seam:
 * for a backfill endTs is the earliest cached candle (excluded — the
 * cache already holds it), for a fresh pull it is tomorrow.
 */
async function lbHistoryRange(
  session: LbSession,
  symbol: string,
  periodCode: number,
  startSec: number,
  endTs: number,
): Promise<LbCandle[]> {
  const byTs = new Map<number, LbCandle>();
  const CHUNK = 365 * 24 * 3600;
  for (let s = startSec; s < endTs; s += CHUNK) {
    // +1 day on the end date so the exchange day containing endTs is
    // fully covered; the ts filter below trims it back to the seam.
    const e = Math.min(s + CHUNK, endTs + 24 * 3600);
    const dateQuery = [
      ...pbString(1, yyyymmdd(s)),
      ...pbString(2, yyyymmdd(e)),
    ];
    const body = await session.call(LB_CMD.HISTORY_CANDLESTICKS, [
      ...pbString(1, symbol),
      ...pbInt(2, periodCode),
      ...pbInt(3, 0), // adjust_type: no adjust (same as the MCP channel)
      ...pbInt(4, 2), // query_type: by date
      ...pbMsg(6, dateQuery),
    ]);
    for (const c of decodeCandles(body)) {
      if (c.ts < endTs) byTs.set(c.ts, c);
    }
  }
  return [...byTs.values()].sort((a, b) => a.ts - b.ts);
}

async function fetchLongbridgeBundle(args: {
  mode: "quotes" | "chart" | "intradayAll";
  symbols?: string[];
  symbol?: string;
  period?: "day" | "week";
  lastCandleTs?: number | null;
  firstCandleTs?: number | null;
  backfillStartTs?: number;
}): Promise<LbBundle> {
  if (args.mode === "intradayAll") {
    // Watchlist sparklines: today's intraday for EVERY watchlist symbol,
    // fetched on ONE session with the same strictly-sequential pacing as
    // every other direct request. Per-symbol best effort — one symbol
    // without data (halted, brand new) must not take down the rest; the
    // caller keeps the stored points for any symbol absent here. Only a
    // total wipeout (session failure, or every symbol failing) throws,
    // so the action layer can count it as a channel failure.
    const symbols = args.symbols ?? [];
    if (symbols.length === 0) return { quotes: [], intradays: [] };
    return lbWithSession(async (session) => {
      const intradays: NonNullable<LbBundle["intradays"]> = [];
      let failures = 0;
      for (const symbol of symbols) {
        try {
          const req = symbol.endsWith(".US")
            ? [...pbString(1, symbol), ...pbInt(2, 100)]
            : pbString(1, symbol);
          const body = await session.call(LB_CMD.INTRADAY, req);
          const points = decodeIntraday(body);
          const first = points[0];
          if (first) {
            intradays.push({
              symbol,
              sessionDate: marketDateOf(first.ts, marketTzOf(symbol)),
              points,
            });
          } else {
            failures++;
          }
        } catch {
          failures++;
        }
      }
      if (intradays.length === 0 && failures === symbols.length) {
        throw new LbError("长桥直连未返回任何分时数据");
      }
      return { quotes: [], intradays };
    });
  }

  if (args.mode === "quotes") {
    const symbols = args.symbols ?? [];
    if (symbols.length === 0) return { quotes: [] };
    return lbWithSession(async (session) => {
      const quotes = await lbBatchOrSingles(
        session,
        LB_CMD.QUOTE,
        symbols,
        decodeQuotes,
      );
      const statics = await lbBatchOrSingles(
        session,
        LB_CMD.STATIC_INFO,
        symbols,
        decodeStatics,
      );
      if (quotes.length === 0 && statics.length === 0) {
        throw new LbError("长桥直连未返回任何报价数据");
      }
      return { quotes, statics };
    });
  }

  const symbol = args.symbol;
  const period = args.period ?? "day";
  if (!symbol) throw new LbError("直连图表拉取缺少股票代码");
  const periodCode = LB_PERIOD[period] ?? 1000;
  const lastCandleTs = args.lastCandleTs ?? null;
  return lbWithSession(async (session) => {
    if (args.backfillStartTs != null) {
      // Backfill range mode (2026-11-28, 近5年回补）: only the candles
      // older than the earliest cached one — no quote, no intraday, so
      // a history backfill never disturbs the live data.
      const endTs =
        args.firstCandleTs ?? Math.floor(Date.now() / 1000) + 24 * 3600;
      const candles = await lbHistoryRange(
        session,
        symbol,
        periodCode,
        args.backfillStartTs,
        endTs,
      );
      return { quotes: [], candles };
    }
    let quote: LbQuote | null = null;
    try {
      const body = await session.call(LB_CMD.QUOTE, multiSymbolBody([symbol]));
      quote = decodeQuotes(body)[0] ?? null;
    } catch {
      quote = null; // candles may still succeed (e.g. a halted symbol)
    }

    let candles: LbCandle[];
    if (lastCandleTs != null) {
      // Incremental: history-by-date from just before the last cached
      // candle to tomorrow, then keep ts >= lastCandleTs (the forming
      // last bar is re-fetched and corrected by the upsert, as before).
      const nowSec = Math.floor(Date.now() / 1000);
      const dateQuery = [
        ...pbString(1, yyyymmdd(lastCandleTs - 24 * 3600)),
        ...pbString(2, yyyymmdd(nowSec + 24 * 3600)),
      ];
      const body = await session.call(LB_CMD.HISTORY_CANDLESTICKS, [
        ...pbString(1, symbol),
        ...pbInt(2, periodCode),
        ...pbInt(3, 0), // adjust_type: no adjust (same as the MCP channel)
        ...pbInt(4, 2), // query_type: by date
        ...pbMsg(6, dateQuery),
      ]);
      candles = decodeCandles(body).filter((c) => c.ts >= lastCandleTs);
    } else if (period === "day") {
      // Fresh symbol: pull the full ~5 years by date. The plain
      // candlesticks command caps at 500 bars — that cap is what kept
      // every symbol's history at ~2 years until the 2026-11-28
      // backfill widened the fetch range.
      const nowSec = Math.floor(Date.now() / 1000);
      candles = await lbHistoryRange(
        session,
        symbol,
        periodCode,
        nowSec - 1827 * 24 * 3600,
        nowSec + 24 * 3600,
      );
    } else {
      // Week: 260 bars already span ~5 years.
      const body = await session.call(LB_CMD.CANDLESTICKS, [
        ...pbString(1, symbol),
        ...pbInt(2, periodCode),
        ...pbInt(3, 260),
        ...pbInt(4, 0),
      ]);
      candles = decodeCandles(body);
    }
    if (!quote && candles.length === 0) {
      throw new LbError(`长桥直连未返回 ${symbol} 的行情数据`);
    }

    const bundle: LbBundle = { quotes: quote ? [quote] : [], candles };
    if (period === "day") {
      try {
        // US symbols: trade_session 100 = all sessions (overnight, pre,
        // regular, post) for the embedded 24-hour intraday panel.
        const req =
          symbol.endsWith(".US")
            ? [...pbString(1, symbol), ...pbInt(2, 100)]
            : pbString(1, symbol);
        const body = await session.call(LB_CMD.INTRADAY, req);
        const points = decodeIntraday(body);
        const first = points[0];
        if (first) {
          bundle.intraday = {
            sessionDate: marketDateOf(first.ts, marketTzOf(symbol)),
            points,
          };
        }
      } catch {
        // Intraday is best-effort: the candles + quote already landed,
        // and the stored session stays until a later refresh fills it.
      }
    }
    return bundle;
  });
}
