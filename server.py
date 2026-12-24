"""Local HTTP server matching Vercel API routes for Global TV Web App."""

from __future__ import annotations

import mimetypes
import os
import socket
import sys
import urllib.error
import urllib.parse
import urllib.request
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

ROOT_DIR = Path(__file__).resolve().parent
PUBLIC_DIR = ROOT_DIR / "public"
sys.path.insert(0, str(ROOT_DIR / "api"))

from _services import (  # noqa: E402
    fetch_weather,
    load_xtream_series_episodes,
    read_json_body,
    resolve_playlist_request,
    rewrite_hls_manifest,
    send_json,
)


def get_lan_ip() -> str:
    """Best-effort local Wi-Fi/LAN IP so phones on the same network can open the web app."""
    try:
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
            s.connect(("8.8.8.8", 80))
            return s.getsockname()[0]
    except Exception:
        return "127.0.0.1"


class LocalGlobalTVHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, format: str, *args: Any) -> None:
        return

    def do_OPTIONS(self) -> None:
        send_json(self, {}, HTTPStatus.NO_CONTENT)

    def do_GET(self) -> None:
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path
        params = urllib.parse.parse_qs(parsed.query)

        if path == "/api/info":
            send_json(self, {"lanURL": f"http://{get_lan_ip()}:{self.server.server_port}"})
            return

        if path == "/api/weather":
            city = (params.get("city") or ["Phnom Penh"])[0]
            send_json(self, fetch_weather(city))
            return

        if path == "/api/stream":
            self._handle_stream_proxy(parsed.query)
            return

        self._serve_static(path)

    def do_POST(self) -> None:
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path

        try:
            body = read_json_body(self)
        except Exception:
            send_json(self, {"error": "Invalid JSON body"}, HTTPStatus.BAD_REQUEST)
            return

        if path == "/api/playlist":
            try:
                profile = body.get("profile") if isinstance(body.get("profile"), dict) else body
                result = resolve_playlist_request(
                    profile,
                    device_mac=str(body.get("deviceMAC") or ""),
                    device_key=str(body.get("deviceKey") or ""),
                )
                send_json(self, result)
            except ValueError as exc:
                send_json(self, {"error": str(exc)}, HTTPStatus.BAD_REQUEST)
            except Exception as exc:
                send_json(self, {"error": str(exc)}, HTTPStatus.BAD_GATEWAY)
            return

        if path == "/api/series":
            try:
                series_id = body.get("seriesID")
                if series_id is None or not str(series_id).isdigit():
                    send_json(self, {"error": "Invalid seriesID"}, HTTPStatus.BAD_REQUEST)
                    return
                episodes = load_xtream_series_episodes(
                    str(body.get("serverURL") or ""),
                    str(body.get("username") or ""),
                    str(body.get("password") or ""),
                    int(series_id),
                )
                send_json(self, {"episodes": episodes})
            except Exception as exc:
                send_json(self, {"error": str(exc)}, HTTPStatus.BAD_GATEWAY)
            return

        send_json(self, {"error": "Not found"}, HTTPStatus.NOT_FOUND)

    def _handle_stream_proxy(self, query_string: str) -> None:
        params = urllib.parse.parse_qs(query_string)
        target_url = (params.get("url") or [""])[0]
        if not target_url.startswith(("http://", "https://")):
            self.send_error(HTTPStatus.BAD_REQUEST, "Only HTTP/HTTPS stream URLs are allowed.")
            return

        req_headers = {"User-Agent": "GlobalTV/1.0 (Web)"}
        if "Range" in self.headers:
            req_headers["Range"] = self.headers["Range"]

        req = urllib.request.Request(target_url, headers=req_headers, method="GET")
        try:
            with urllib.request.urlopen(req, timeout=20) as upstream:
                content_type = upstream.headers.get("Content-Type", "application/octet-stream")
                final_url = upstream.geturl()
                is_hls = (
                    "mpegurl" in content_type.lower()
                    or final_url.lower().split("?")[0].endswith(".m3u8")
                )

                if is_hls:
                    manifest_bytes = upstream.read()
                    rewritten = rewrite_hls_manifest(
                        manifest_bytes.decode("utf-8", errors="replace"),
                        base_url=final_url,
                    ).encode("utf-8")
                    self.send_response(HTTPStatus.OK)
                    self.send_header("Content-Type", "application/vnd.apple.mpegurl")
                    self.send_header("Content-Length", str(len(rewritten)))
                    self.send_header("Access-Control-Allow-Origin", "*")
                    self.end_headers()
                    self.wfile.write(rewritten)
                    return

                self.send_response(upstream.status)
                self.send_header("Content-Type", content_type)
                for h in ("Content-Length", "Content-Range", "Accept-Ranges"):
                    if h in upstream.headers:
                        self.send_header(h, upstream.headers[h])
                self.send_header("Access-Control-Allow-Origin", "*")
                self.end_headers()

                while True:
                    chunk = upstream.read(64 * 1024)
                    if not chunk:
                        break
                    self.wfile.write(chunk)
        except (BrokenPipeError, ConnectionResetError):
            return
        except urllib.error.HTTPError as exc:
            self.send_error(exc.code, exc.reason)
        except Exception as exc:
            self.send_error(HTTPStatus.BAD_GATEWAY, str(exc))

    def _serve_static(self, req_path: str) -> None:
        rel = "index.html" if req_path in ("", "/") else req_path.lstrip("/")
        file_path = (PUBLIC_DIR / rel).resolve()
        if not str(file_path).startswith(str(PUBLIC_DIR.resolve())) or not file_path.is_file():
            self.send_error(HTTPStatus.NOT_FOUND, "File not found")
            return

        content = file_path.read_bytes()
        mime, _ = mimetypes.guess_type(str(file_path))
        if file_path.suffix == ".webmanifest":
            mime = "application/manifest+json"
        self.send_response(HTTPStatus.OK)
        self.send_header("Content-Type", mime or "application/octet-stream")
        self.send_header("Content-Length", str(len(content)))
        self.end_headers()
        self.wfile.write(content)


def run_server(host: str = "0.0.0.0", port: int | None = None) -> None:
    resolved_port = port or int(os.environ.get("PORT", "8090"))
    server = ThreadingHTTPServer((host, resolved_port), LocalGlobalTVHandler)
    lan_ip = get_lan_ip()
    print("Global TV Web App running at:")
    print(f"  Local:   http://localhost:{resolved_port}")
    print(f"  iPhone/LAN (same Wi-Fi): http://{lan_ip}:{resolved_port}")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


if __name__ == "__main__":
    run_server()
