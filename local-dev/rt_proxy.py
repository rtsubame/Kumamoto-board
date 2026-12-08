#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
ローカル開発用 GTFS-RT プロキシ（Cloudflare Worker の代替）。
Worker と同じ応答形式（base64化したJSON）で /api/rt を返し、
13秒の共有キャッシュで上流への取得を一本化する。

使い方: python3 rt_proxy.py [port=8787]
フロントは http://localhost:8000/?rt=http://localhost:8787/api/rt のように開く。
"""
import base64
import json
import sys
import time
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

OPS = ["sankobus", "dentetsu", "kumabus", "toshibus"]
KINDS = ["trip_update", "vpos_update", "alrt_update"]
CACHE_TTL = 13
_cache = {"at": 0, "body": None}


def build_body():
    feeds = {}
    for op in OPS:
        feeds[op] = {}
        for kind in KINDS:
            url = f"https://km.bus-vision.jp/realtime/{op}_{kind}.bin"
            try:
                req = urllib.request.Request(url, headers={"User-Agent": "kumamoto-board-local-proxy/1.0"})
                data = urllib.request.urlopen(req, timeout=30).read()
                feeds[op][kind] = base64.b64encode(data).decode("ascii")
            except Exception as e:
                print(f"fetch failed {op}_{kind}: {e}", file=sys.stderr)
                feeds[op][kind] = None
    return json.dumps({"generatedAt": int(time.time()), "feeds": feeds}).encode("utf-8")


class Handler(BaseHTTPRequestHandler):
    def do_GET(self):
        if self.path != "/api/rt":
            self.send_response(404)
            self.end_headers()
            return
        now = time.time()
        if _cache["body"] is None or now - _cache["at"] > CACHE_TTL:
            _cache["body"] = build_body()
            _cache["at"] = now
        body = _cache["body"]
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Access-Control-Allow-Origin", "*")  # ローカル開発専用
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, fmt, *args):
        pass


if __name__ == "__main__":
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 8787
    print(f"RT proxy on http://localhost:{port}/api/rt")
    ThreadingHTTPServer(("127.0.0.1", port), Handler).serve_forever()
