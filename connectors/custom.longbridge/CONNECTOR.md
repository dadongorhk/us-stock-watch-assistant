# Longbridge

- `custom.longbridge` connects Muse to the Longbridge official MCP server, which exposes 193 tools for market data, account reads and trading.

- It authenticates with the registered `oauth2_code` credential. The granted scopes are `4` (watchlist) and `6` (account.read) only, so the connection can read quotes, candlesticks, watchlists and account assets, and it cannot read orders or place trades.

- The only helper is `~/workspace/custom-connectors/custom.longbridge/bin/client.py`, an MCP client that talks to `https://mcp.longbridge.cn`. The matching `.com` endpoint works too but answered slowly from this network.

## Connect

- The connection was registered with `credentials.request_api_access` and these details. Reuse them to reconnect:

```json
{
  "provider": "longbridge",
  "auth_scheme": "oauth2_code",
  "issuer_domain": "longbridge.com",
  "authorization_url": "https://mcp.longbridge.com/oauth2/authorize",
  "token_url": "https://mcp.longbridge.com/oauth2/token",
  "token_endpoint_auth_method": "none",
  "scopes": "4 6",
  "resource": "https://mcp.longbridge.com",
  "revoke_url": "https://mcp.longbridge.com/oauth2/revoke",
  "registration_url": "https://openapi.longbridge.com/oauth2/register",
  "api_hosts": ["mcp.longbridge.com", "mcp.longbridge.cn", "openapi.longbridge.com", "openapi.longbridge.cn"]
}
```

- Before the first change in a conversation, prove access with a harmless read:

```text
python3 ~/workspace/custom-connectors/custom.longbridge/bin/client.py list-tools
```

## Credentials

- The registered connection holds the credential. Helpers import `/opt/muse/skills/custom-connector-setup/bin/dynamic_credentials.py`, which returns an `hsurr:` surrogate and places it where the provider reads the key. Muse swaps in the real credential only on an approved request to a registered host.

- Never put a key, token, password or cookie in this doc, a helper, a command argument, an environment variable or a log. Never ask the user to paste one in chat.

- Keep redirects disabled on authenticated requests.

- On a 401 or 403, check the request first. Confirm that the helper attached the credential, that the host is registered and that the placement and scopes match.

- Only when a request that carried the credential is still rejected, call `credentials.request_api_access` with the details above and `"reconnect": true`.

## Allowed operations

- `client.py` refuses every tool that is not in its `ALLOWED_TOOLS` list. The list holds only the ten read operations verified below.

- The server also offers write and trade tools such as `submit_order`, `cancel_order` and watchlist group editing. They stay blocked. Add one only after the user authorizes it, then update this doc.

- Write each call's arguments as one JSON object in a file under `~/workspace/custom-connectors/custom.longbridge/calls/`, then run:

```text
python3 ~/workspace/custom-connectors/custom.longbridge/bin/client.py call-tool --name <tool> --arguments-file <path-to-json>
```

- Results come back as JSON text inside `content[0].text`. Parse that text as JSON to read the records.

- Symbols use the canonical `ticker.region` form such as `00700.HK` or `TSLA.US`. A zero padded code such as `00700.HK` returns an empty record instead of an error, so strip leading zeros first.

## Get realtime quotes

- `quote` reads the latest quote snapshot for one or more symbols. It returns last price, previous close, open, high, low, volume, turnover and trade status with a live timestamp.

```text
python3 ~/workspace/custom-connectors/custom.longbridge/bin/client.py call-tool --name quote --arguments-file ~/workspace/custom-connectors/custom.longbridge/calls/quote_holdings.json
```

- The arguments file holds `{"symbols": ["00700.HK", "09888.HK"]}`. Verified live on 2026-11-27 during the Hong Kong morning session.

## Get candlesticks

- `candlesticks` reads the latest candlesticks for one symbol. It returns open, high, low, close, volume, turnover and timestamp per candle.

```text
python3 ~/workspace/custom-connectors/custom.longbridge/bin/client.py call-tool --name candlesticks --arguments-file ~/workspace/custom-connectors/custom.longbridge/calls/candles_example.json
```

- The arguments file holds `{"symbol": "00700.HK", "period": "day", "count": 5}`. The period accepts `1m`, `5m`, `15m`, `30m`, `60m`, `day`, `week`, `month` or `year`. The count caps at 1000. `forward_adjust` defaults to false and `trade_sessions` defaults to `all`.

- `history_candlesticks_by_offset` takes the same fields plus `forward` and a reference `time`. `history_candlesticks_by_date` takes `start` and `end` dates instead of `count`. Both are allowed and share the response shape, and neither has been run yet.

- A `candlesticks` call with a large `count` such as 500 can come back truncated by the client. Page through it with the `_jq` argument instead, slicing about 120 records per call, then merge and dedupe by timestamp. This produced a clean 500 candle set on 2026-11-27.

## Get static info and watchlist

- `static_info` reads names in three languages, exchange, currency, lot size and per share figures for one or more symbols. The arguments file holds `{"symbols": ["00700.HK", "09888.HK", "TSLA.US"]}`. Verified on 2026-11-27.

- `watchlist` reads the user's Longbridge watchlist groups and their securities with watched prices. It takes no arguments beyond an optional filter. Verified on 2026-11-27.

- `intraday` reads the minute by minute intraday line for one symbol. `security_list` pages securities by market with `market`, `page` and `count`. `market_status` and `trading_session` read market open state. All four are allowed and untested.

## Recover from errors

- A `missing access_token surrogate` error right after a reconnect is transient while the fresh token settles. Wait a few seconds and run the same read once more. This happened once on 2026-11-27 and cleared on retry.

- Error `403308` from the API means the token lacks the scope an operation needs. Reauthorize with that scope added instead of retrying.

- The plain HTTP quote paths under `openapi.longbridge.com/v1/quote/` return 404 for quotes and candlesticks. Longbridge serves those through the MCP server and its SDKs, so do not debug the HTTP paths again. A raw HTTP `get_security_list` call did succeed during setup, but the MCP `security_list` tool covers the same need.

- After a failed or timed-out change, check the current state with a read before trying again, because the first request may have completed.

## Limits

- The quote API allows at most 10 calls in a one second interval and at most 5 concurrent requests per account. Batch symbols into one `quote` call instead of looping.

- Historical candlestick access has a monthly quota of unique symbols, from 100 to 3000 depending on account tier, and it resets each calendar month.

- Realtime quotes for Singapore securities are not available through the API. Use the Longbridge app for those.

- The legacy App Key and Access Token from the developer console use HMAC signing with full trading permission. This connector does not use them and nothing here should ask for them.

## Related skills

- Use `muse.skill_search` to find other skills and `muse.connector_search` to find other connectors.
