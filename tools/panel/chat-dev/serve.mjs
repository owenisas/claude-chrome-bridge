#!/usr/bin/env node
// Dev only: serves the Chat view against a fake Hermes, or against the real client and the Hermes
// mock. Zero dependencies. Never shipped.
//
//   node tools/panel/chat-dev/serve.mjs [port]                       fake client (default 8899, 127.0.0.1 only)
//   node tools/panel/chat-dev/serve.mjs 8897 --mock http://127.0.0.1:9199
//                                                                    the REAL hermes-client.js against tools/hermes-mock
//
//   /               scenario launcher
//   /panel.html     the panel page, laid out like remote-panel.html (open this at 320 to 480 px)
//   /chat/*         the real shipped Chat files, byte for byte
//   /chat/hermes-client.js and /approvals.js are answered by the fakes in chat-dev/, so chat.js
//   runs unchanged. Everything else is refused: only an allow-list of paths is served.
//
// With --mock, /chat/hermes-client.js is the real file and this server also fronts the mock on its own
// origin (/api, /auth, /login, /__mock and the /api/ws upgrade), so the page needs no CORS and the login
// cookies are same-origin. The extension reaches the dashboard with host permissions; this stands in for that.
// The upgrade's Origin is rewritten to a chrome-extension:// origin, which the dashboard trusts, as it does
// the extension's own. Use /real.html (or /?real=1).
import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');   // tools/panel
const args = process.argv.slice(2);
const flag = (name) => { const at = args.indexOf(`--${name}`); return at >= 0 ? args[at + 1] : undefined; };
const port = Number(args.find((a) => /^\d+$/.test(a)) || process.env.PORT || 8899);
const mockOrigin = flag('mock');
const mock = mockOrigin ? new URL(mockOrigin) : null;
if (mock && !['127.0.0.1', 'localhost', '[::1]'].includes(mock.hostname)) { console.error('--mock must be a loopback address'); process.exit(1); }

const REWRITE = {
  '/': '/chat-dev/index.html',
  '/index.html': '/chat-dev/index.html',
  '/panel.html': '/chat-dev/panel.html',
  '/real.html': '/chat-dev/real.html',
  '/approvals.js': '/chat-dev/fake-approvals.js',
  // the real file's pure helpers (wantsText, isRiskyTool, scopeText, waitingHosts), so the fake cannot drift from them
  '/chat-dev/approvals-real.js': '/approvals.js',
  ...(mock ? {} : { '/chat/hermes-client.js': '/chat-dev/fake-hermes.js' }),
};
const FILES = new Set(['/remote-panel.css', '/panel-tabs.js']);
const DIRS = ['/chat/', '/chat-dev/'];
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json' };
const PROXIED = [/^\/api\//, /^\/auth\//, /^\/login/, /^\/__mock\//];

// Stricter than the extension's own policy (no inline styles at all), so anything that would break
// in the extension breaks here first.
const CSP = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'self' ws://127.0.0.1:* ws://localhost:*; frame-src 'self'; base-uri 'none'; form-action 'none'";

function send(res, code, type, body, extra = {}) {
  res.writeHead(code, { 'content-type': type, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'content-security-policy': CSP, ...extra });
  res.end(body);
}

function proxy(req, res, url) {
  const headers = { ...req.headers, host: mock.host };
  delete headers.origin;
  delete headers.referer;
  const upstream = http.request({ host: mock.hostname === 'localhost' ? '127.0.0.1' : mock.hostname.replace(/^\[|\]$/g, ''), port: mock.port, path: url.pathname + url.search, method: req.method, headers }, (reply) => {
    res.writeHead(reply.statusCode, reply.headers);   // the mock's own headers, including its login page's policy
    reply.pipe(res);
  });
  upstream.on('error', () => send(res, 502, 'text/plain', 'the mock is not running'));
  req.pipe(upstream);
}

const server = http.createServer((req, res) => {
  let url;
  try { url = new URL(req.url, `http://${req.headers.host || 'localhost'}`); } catch { return send(res, 400, 'text/plain', 'bad url'); }
  let pathname;
  try { pathname = decodeURIComponent(url.pathname); } catch { return send(res, 400, 'text/plain', 'bad url'); }

  if (mock && PROXIED.some((p) => p.test(pathname))) return proxy(req, res, url);
  if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, 'text/plain', 'GET only');

  if (pathname === '/remote-config.json') {
    // The page's own address says which profile and dashboard to pretend to be.
    let query = new URLSearchParams();
    try { query = new URL(req.headers.referer || 'http://x/').searchParams; } catch { /* defaults */ }
    const own = `http://${req.headers.host}`;
    const dashboard = query.get('dashboard') === 'none' ? null : (mock ? own : 'http://evo-x2.invalid:9121');
    return send(res, 200, 'application/json', JSON.stringify({ api: 'https://evo-x2.invalid:8866', profile: query.get('profile') || 'mei', dashboard }));
  }
  if (pathname === '/favicon.ico') return send(res, 204, 'text/plain', '');

  const target = REWRITE[pathname] || (FILES.has(pathname) || (DIRS.some((d) => pathname.startsWith(d)) && !pathname.startsWith('/chat-dev/tests/') && pathname !== '/chat-dev/serve.mjs') ? pathname : null);
  if (!target) return send(res, 404, 'text/plain', 'not found');
  const file = path.resolve(root, `.${target}`);
  if (file !== root && !file.startsWith(root + path.sep)) return send(res, 403, 'text/plain', 'forbidden');
  const type = TYPES[path.extname(file)];
  if (!type) return send(res, 404, 'text/plain', 'not found');
  fs.readFile(file, (error, data) => {
    if (error) return send(res, 404, 'text/plain', 'not found');
    send(res, 200, type, req.method === 'HEAD' ? '' : data);
  });
});

// The WebSocket upgrade, passed straight through to the mock with the Origin an extension page would send.
if (mock) {
  server.on('upgrade', (req, socket, head) => {
    if (!/^\/api\/ws(\?|$)/.test(req.url)) { socket.destroy(); return; }
    const upstream = net.connect({ host: mock.hostname === 'localhost' ? '127.0.0.1' : mock.hostname.replace(/^\[|\]$/g, ''), port: Number(mock.port) }, () => {
      const lines = [`${req.method} ${req.url} HTTP/1.1`];
      for (let i = 0; i < req.rawHeaders.length; i += 2) {
        const name = req.rawHeaders[i];
        const lower = name.toLowerCase();
        if (lower === 'host') lines.push(`Host: ${mock.host}`);
        else if (lower === 'origin') lines.push('Origin: chrome-extension://chat-dev-harness');
        else lines.push(`${name}: ${req.rawHeaders[i + 1]}`);
      }
      upstream.write(`${lines.join('\r\n')}\r\n\r\n`);
      if (head && head.length) upstream.write(head);
      socket.pipe(upstream);
      upstream.pipe(socket);
    });
    const close = () => { socket.destroy(); upstream.destroy(); };
    upstream.on('error', close);
    socket.on('error', close);
    socket.on('close', close);
  });
}

server.listen(port, '127.0.0.1', () => {
  console.log(`chat harness on http://127.0.0.1:${port}/  ${mock ? `(real client against the mock at ${mock.origin}: /real.html)` : '(panel: /panel.html?scenario=streaming)'}`);
});
