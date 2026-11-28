# Longbridge Market Chart Space

A TradingView-style market chart terminal for a Longbridge watchlist, built as a
Muse Space (full-stack web artifact). Dark theme, phone-first layout.

## Features

- **Session-aware quotes, latest wins**: for US stocks the header and watchlist
  rows compare the regular / pre-market / post-market / overnight sub-quotes by
  timestamp and display whichever is newest, labelled 盘中 / 盘前 / 盘后 / 夜盘.
  Extended-hours changes are computed against the regular-session close.
- **Daily & weekly candlesticks** (red up / green down) with MA5/30/120/225,
  a 24-hour Beijing-time intraday view for US stocks and crypto, and per-row
  intraday sparkline thumbnails.
- **Thermometer indicator**: a Pine Script composite (RSI, WPR, CMO,
  stochastic, TSI and an ADX direction component, EMA-smoothed) ported to the
  client, drawn as its own pane sharing the time axis, with configurable
  high/low threshold lines and optional candle colouring.
- **Watchlist sync**: two Longbridge custom groups are mirrored — one group
  mirrors membership and order exactly, the other is union-only (sync never
  removes locally added symbols).

## Data flow

- Watchlist sync runs through the Longbridge **MCP** connector
  (`connectors/custom.longbridge`), because only the MCP channel returns the
  watchlist in the app's display order.
- Quotes, candlesticks and intraday data refresh through a direct
  **Longbridge OpenAPI** connection (`connectors/custom.longbridge-openapi`):
  OAuth 2.0 bearer auth, HTTP for watchlist groups, and the binary WebSocket
  quote protocol for market data. No trading scopes are requested.
- BTC/ETH symbols (which Longbridge carries no market data for) are fetched
  from the public Coinbase Exchange API instead.

## Repository layout

- `space/` — the Space itself: `client/` (React front end), `server/`
  (actions, schema, privileged Longbridge client), `drizzle/` (SQL migrations).
- `connectors/` — the two Longbridge connector definitions (docs + API
  clients) the Space talks to.

## Running it

This code runs on the Muse artifact runtime and talks to Longbridge through
Muse connectors; it is **not** a standalone deployable app. To adapt it you
need your own Longbridge OpenAPI OAuth application (register it with
Longbridge, then connect it in Muse) — no credentials of any kind are
included in this repository. The two synced watchlist group names are the
`PRIMARY_SYNC_GROUP` / `WATCH_SYNC_GROUP` constants in
`space/server/src/actions.ts`; change them to your own group names.

All market data in this repository is schema and example data only; the
author's watchlist composition, account identifiers and credentials have been
removed (see the sanitisation notes in the release history).

## License

MIT
