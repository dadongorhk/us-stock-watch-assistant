# Longbridge OpenAPI (direct)

- `custom.longbridge-openapi` connects Muse to the Longbridge OpenAPI over plain HTTPS with an OAuth 2.0 Bearer token. It is the direct sibling of `custom.longbridge`, which reaches the same account through the official MCP server instead.

- The granted scopes are basic market data plus `watchlist` only. Account and trade scopes were deliberately not granted, and a trade read returns error 403308 as proof.

- The helper is `~/workspace/custom-connectors/custom.longbridge-openapi/bin/client.py`. It performs GET reads only and attaches the credential through the dynamic credential surrogate.

## Connect

- The connection was registered with `credentials.request_api_access` and these details. Reuse them to reconnect:

```json
{
  "provider": "longbridge-openapi",
  "auth_scheme": "oauth2_code",
  "issuer_domain": "longbridge.com",
  "authorization_url": "https://openapi.longbridge.com/oauth2/authorize",
  "token_url": "https://openapi.longbridge.com/oauth2/token",
  "token_endpoint_auth_method": "none",
  "scopes": "watchlist",
  "resource": "https://openapi.longbridge.com",
  "revoke_url": "https://openapi.longbridge.com/oauth2/revoke",
  "registration_url": "https://openapi.longbridge.com/oauth2/register",
  "api_hosts": ["openapi.longbridge.com", "openapi.longbridge.cn", "openapi-quote.longbridge.com", "openapi-quote.longbridge.cn"]
}
```

- The hosted connect sheet asks the user for a client number. A client is registered by POSTing to the registration URL with the redirect URI `https://agent.meta.ai/api/hatch/oauth/callback`, grant types authorization_code and refresh_token, and token endpoint auth method none. Longbridge accepts that hosted redirect URI and returns the client_id to enter. Never record the registration access token in this doc.

- Before the first change in a conversation, prove access with a harmless read:

```text
python3 ~/workspace/custom-connectors/custom.longbridge-openapi/bin/client.py get /v1/watchlist/groups
```

## Credentials

- The registered connection holds the credential. Helpers import `/opt/muse/skills/custom-connector-setup/bin/dynamic_credentials.py`, which returns an `hsurr:` surrogate and places it where the provider reads the key. Muse swaps in the real credential only on an approved request to a registered host.

- Never put a key, token, password or cookie in this doc, a helper, a command argument, an environment variable or a log. Never ask the user to paste one in chat.

- Keep redirects disabled on authenticated requests.

- On a 401 or 403, check the request first. Confirm that the helper attached the credential, that the host is registered and that the placement and scopes match.

- Only when a request that carried the credential is still rejected, call `credentials.request_api_access` with the details above and `"reconnect": true`.

## Read watchlist groups

- Read the user's watchlist groups with their member securities in group order. This reads data and changes nothing.

```text
python3 ~/workspace/custom-connectors/custom.longbridge-openapi/bin/client.py get /v1/watchlist/groups
```

- The response data holds `groups`, each with `id`, `name` and `securities`. Each security holds `symbol`, `market`, `name`, `watched_price`, `watched_at` and `is_pinned`. Verified live on 2026-11-27 against the user's real groups.

## Read the security list

- Read the listed securities for one market, for example US. This reads data and changes nothing.

```text
python3 ~/workspace/custom-connectors/custom.longbridge-openapi/bin/client.py get /v1/quote/get_security_list --params "market=US"
```

- The response data holds `list` entries with `symbol`, `name_cn`, `name_hk` and `name_en`. Verified live on 2026-11-27.

## Recover from errors

- Error 403308 means the target API's scope is not in the token's authorized scopes. Treat it as proof the scope is absent, not as a failure to repair by reconnecting with more scope.

- Error 404000 with message api not found means the path does not exist on the HTTP API. Quote, candlestick and intraday pulls have no HTTP paths on this API and return it.

- After a failed or timed-out change, check the current state with a read before trying again, because the first request may have completed.

## Limits

- Quote, candlestick and intraday data are not available over plain HTTP on this API. The official SDKs carry them over a binary WebSocket protocol to the quote hosts, authenticated by a one-time password from GET /v1/socket/token. A WebSocket client for this connector is untested and not yet built.

- The helper performs GET reads only. It cannot place, replace or cancel orders, and the token's scopes exclude account and trade access.

- The legacy App Key, App Secret and Access Token scheme signs requests with HMAC and carries full trading permission. Do not use it.

## Space migration notes

- The Longbridge chart space is being switched from the MCP channel to this direct connection. Its watchlist sync rules are fixed by the user. Only the main and watch groups sync, the main group mirrors Longbridge including order, the watch group only grows, both group labels always stay, and no stored market data is ever deleted.

- The watchlist order returned by this HTTP API differs from the order the MCP watchlist returns and from the Longbridge app display. The HTTP API listed PLTR before QQQ for the main group on 2026-11-27, while the app and MCP order starts with QQQ. Verify the display order against the app before trusting the HTTP order.

- The user requires rate discipline and a circuit breaker on any direct fetching. Keep request rates well under the documented quote limits of 10 calls per second and 5 concurrent, back off on errors, and fall back to the MCP channel for that refresh or sync after repeated failures instead of failing hard.

## Related skills

- Use `muse.skill_search` to find other skills and `muse.connector_search` to find other connectors.
