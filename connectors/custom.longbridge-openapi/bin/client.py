#!/usr/bin/env python3
"""Longbridge OpenAPI direct client (OAuth Bearer via Muse dynamic credentials).

Usage:
  client.py get <path> [--host openapi.longbridge.com] [--params k=v,k=v]

Only GET reads are supported. The OAuth credential is supplied by the
registered connection custom.longbridge-openapi through a surrogate that
authd swaps for the real token on requests to the registered hosts.
"""
import argparse
import json
import sys
import urllib.parse
import urllib.request

sys.path.insert(0, "/opt/muse/skills/custom-connector-setup/bin")
from dynamic_credentials import add_surrogate_to_request, read_json_response

PROVIDER = "custom.longbridge-openapi"
ALLOWED_HOSTS = [
    "openapi.longbridge.com",
    "openapi.longbridge.cn",
    "openapi-quote.longbridge.com",
    "openapi-quote.longbridge.cn",
]


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        raise RuntimeError("redirect refused, verify the endpoint")


def get(host: str, path: str, params: dict) -> dict:
    url = f"https://{host}{path}"
    if params:
        url += "?" + urllib.parse.urlencode(params, doseq=True)
    request = urllib.request.Request(url, method="GET")
    request.add_header("Accept", "application/json")
    add_surrogate_to_request(request, PROVIDER, allowed_hosts=ALLOWED_HOSTS)
    with urllib.request.build_opener(NoRedirect()).open(request, timeout=30) as response:
        return read_json_response(response)


def main() -> int:
    parser = argparse.ArgumentParser()
    sub = parser.add_subparsers(dest="cmd", required=True)
    p_get = sub.add_parser("get")
    p_get.add_argument("path")
    p_get.add_argument("--host", default="openapi.longbridge.com")
    p_get.add_argument("--params", default="")
    args = parser.parse_args()

    params: dict = {}
    if args.params:
        for pair in args.params.split(","):
            key, _, value = pair.partition("=")
            params.setdefault(key, []).append(value)
        params = {k: v[0] if len(v) == 1 else v for k, v in params.items()}

    try:
        result = get(args.host, args.path, params)
    except Exception as exc:  # surface HTTP status/body for diagnosis
        detail = ""
        if hasattr(exc, "read"):
            try:
                detail = exc.read().decode("utf-8", "replace")[:500]
            except Exception:
                pass
        print(json.dumps({"ok": False, "error": str(exc), "detail": detail}, ensure_ascii=False))
        return 1
    print(json.dumps({"ok": True, "data": result}, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
