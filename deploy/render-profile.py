#!/usr/bin/env python3
"""Render non-secret EVO rollout files. Does not connect to or modify EVO."""
import argparse
import json
import re
from pathlib import Path


LAN = "192.168.128.125"
HOST = "owenisas-NucBox-EVO-X2.local"
# profile -> (the dashboard's own plain port, the HTTPS front's port). 9130 is the setup share.
DASHBOARD_PORTS = {"mei": (9121, 9131), "patrick": (9122, 9132)}
# The front reads root-owned copies of the guest's leaf certificate and key (the installer makes them), never files in the guest's home.
FRONT_TLS = "/etc/claude-chrome-bridge-tls"


def render(profile, cert, key, ca, output):
    if profile not in ("mei", "patrick"):
        raise ValueError("Profile must be mei or patrick")
    for value in (cert, key, ca):
        if not re.fullmatch(r"/[A-Za-z0-9_./-]+", value):
            raise ValueError("TLS paths must be absolute, without spaces or shell syntax")
    ws, api = (8865, 8866) if profile == "mei" else (8875, 8876)
    dashboard, front = DASHBOARD_PORTS[profile]
    home = f"/home/{profile}"
    private = f"{home}/.config/claude-chrome-bridge"
    # The HTTPS front for this guest's Hermes dashboard (bridge/dashboard-tls.mjs). The dashboard stays on its plain port
    # for Hermes Desktop; the front is a second door with Secure cookies. Upstream must be loopback: the proxy refuses anything else.
    dashboard_tls = {
        "HDT_LISTEN_HOST": f"{LAN},127.0.0.1",
        "HDT_LISTEN_PORT": str(front),
        "HDT_UPSTREAM_HOST": "127.0.0.1",
        "HDT_UPSTREAM_PORT": str(dashboard),
        "HDT_TLS_CERT": f"{FRONT_TLS}/{profile}/fullchain.pem", "HDT_TLS_KEY": f"{FRONT_TLS}/{profile}/key.pem",
    }
    values = {
        "CCB_PROFILE": profile,
        "CCB_STATE_DIR": f"{home}/.local/state/claude-chrome-bridge",
        "CCB_WS_HOST": f"{LAN},127.0.0.1",
        "CCB_HTTP_HOST": f"{LAN},127.0.0.1",
        "CCB_WS_PORT": str(ws), "CCB_HTTP_PORT": str(api),
        "CCB_TOKEN_FILE": f"{private}/controller.key",
        "CCB_BROWSER_TOKEN_FILE": f"{private}/browser.key",
        "CCB_TLS_CERT": cert, "CCB_TLS_KEY": key,
        "NODE_EXTRA_CA_CERTS": ca,
        # hold a request for an unapproved site this long while the person clicks Allow
        "CCB_APPROVAL_WAIT_MS": "90000",
    }
    mcp = {"claude-browser": {
        "enabled": True, "command": "/opt/node/bin/node",
        "args": ["/opt/claude-chrome-bridge/bridge/mcp.mjs"],
        "cwd": home,
        "env": {
            "CCB_API": f"https://127.0.0.1:{api}",
            "CCB_TOKEN_FILE": f"{private}/controller.key",
            "CCB_SESSION_ID": f"hermes:{profile}",
            "CCB_SESSION_NAME": f"Hermes - {profile.title()}",
            "NODE_EXTRA_CA_CERTS": ca,
        },
        "connect_timeout": 30, "timeout": 300,
    }}
    output.mkdir(parents=True, exist_ok=False)
    (output / "bridge.env").write_text("".join(f"{k}={v}\n" for k, v in values.items()))
    (output / "dashboard-tls.env").write_text("".join(f"{k}={v}\n" for k, v in dashboard_tls.items()))
    # JSON is valid YAML; merge this mapping under the existing mcp_servers key.
    (output / "mcp-entry.json").write_text(json.dumps(mcp, indent=2) + "\n")
    (output / "profile.json").write_text(json.dumps({
        "profile": profile, "ws_port": ws, "api_port": api, "tls_required": True,
        "dashboard_port": dashboard, "dashboard_https_port": front, "dashboard_https": f"https://{HOST}:{front}",
    }, indent=2) + "\n")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--profile", required=True, choices=["mei", "patrick"])
    parser.add_argument("--tls-cert", required=True)
    parser.add_argument("--tls-key", required=True)
    parser.add_argument("--tls-ca", required=True)
    parser.add_argument("--out", required=True, type=Path)
    args = parser.parse_args()
    render(args.profile, args.tls_cert, args.tls_key, args.tls_ca, args.out)
    print(f"Rendered non-secret {args.profile} rollout files at {args.out}; nothing deployed")


if __name__ == "__main__":
    main()
