#!/usr/bin/env python3
"""Serve an explicit, hash-verified set of public setup artifacts; no directories."""
import argparse
import hashlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import ipaddress
import json
import os
from pathlib import Path
import re
import stat
import threading
from urllib.parse import urlsplit


class SetupServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True

    def __init__(self, address, artifacts, allowed_network="192.168.128.0/24"):
        self.artifacts = artifacts
        self.allowed_network = ipaddress.ip_network(allowed_network)
        self.slots = threading.BoundedSemaphore(8)
        super().__init__(address, SetupHandler)

    def process_request(self, request, client_address):
        if not self.slots.acquire(blocking=False):
            request.close()
            return
        try:
            super().process_request(request, client_address)
        except BaseException:
            self.slots.release()
            raise

    def process_request_thread(self, request, client_address):
        try:
            super().process_request_thread(request, client_address)
        finally:
            self.slots.release()


class SetupHandler(BaseHTTPRequestHandler):
    server_version = "HermesSetup"
    sys_version = ""

    def setup(self):
        super().setup()
        self.connection.settimeout(20)

    def log_message(self, *_args):
        pass

    def reply(self, include_body):
        address = ipaddress.ip_address(self.client_address[0])
        if address not in self.server.allowed_network:
            self.send_error(403)
            return
        url = urlsplit(self.path)
        artifact = self.server.artifacts.get(url.path)
        if not artifact or url.query or url.fragment:
            self.send_error(404)
            return
        body, content_type = artifact
        self.send_response(200)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.end_headers()
        if include_body:
            self.wfile.write(body)
        print(json.dumps({"download": url.path, "status": 200, "bytes": len(body)}), flush=True)

    def do_GET(self):
        self.reply(True)

    def do_HEAD(self):
        self.reply(False)

    def do_POST(self):
        self.send_error(405)


SAFE_ROUTE = re.compile(r"^/[A-Za-z0-9][A-Za-z0-9._-]{0,63}$")


def load_artifacts(directory):
    manifest = json.loads((directory / "manifest.json").read_text())
    # Exactly two explicit routes: one installer script and one package, each named like its file.
    routes = sorted(manifest, key=lambda route: route.rsplit(".", 1)[-1])
    if len(routes) != 2 or not all(SAFE_ROUTE.match(route) for route in routes):
        raise ValueError("Only two explicit public setup routes are allowed")
    if [route.rsplit(".", 1)[-1] for route in routes] != ["ps1", "zip"]:
        raise ValueError("Only one installer script (.ps1) and one package (.zip) are allowed")
    artifacts = {}
    for route, item in manifest.items():
        name = item["file"]
        if Path(name).name != name or name != route.lstrip("/"):
            raise ValueError("Invalid public artifact filename")
        fd = os.open(directory / name, os.O_RDONLY | os.O_NOFOLLOW)
        with os.fdopen(fd, "rb") as handle:
            info = os.fstat(handle.fileno())
            if not stat.S_ISREG(info.st_mode) or info.st_mode & 0o022 or info.st_size > 16777216:
                raise ValueError("Unsafe artifact permissions or size")
            body = handle.read(16777217)
        if hashlib.sha256(body).hexdigest() != item["sha256"]:
            raise ValueError("Public artifact hash mismatch")
        artifacts[route] = (body, "text/plain; charset=utf-8" if route.endswith(".ps1") else "application/zip")
    return artifacts


def parse_args(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", type=Path, required=True)
    parser.add_argument("--bind", default="192.168.128.125")
    parser.add_argument("--port", type=int, default=9130)
    parser.add_argument("--allow-network", default="192.168.128.0/24", help="only clients in this network are served (use 127.0.0.0/8 for local tests)")
    return parser.parse_args(argv)


def main():
    args = parse_args()
    artifacts = load_artifacts(args.root)
    with SetupServer((args.bind, args.port), artifacts, args.allow_network) as server:
        print(json.dumps({"ready": True, "bind": args.bind, "port": args.port, "routes": sorted(artifacts), "private_keys_served": False}), flush=True)
        server.serve_forever()


if __name__ == "__main__":
    main()
