#!/usr/bin/env node
/**
 * Self-contained test of bridge/dashboard-tls.mjs, the HTTPS front for a Hermes dashboard.
 *
 *   node bridge/dashboard-tls-selftest.mjs
 *
 * It makes a throwaway CA and leaf with openssl, starts a fake dashboard (plain HTTP: cookies, absolute
 * http:// redirects, chunked and endless bodies, WebSocket echo built on the `ws` package) and the proxy
 * in front of it, then attacks and exercises the proxy: every rule in the file header of dashboard-tls.mjs.
 * Nothing leaves loopback. All files live in a fresh <repo>/tmp/proxy/selftest-* directory removed at the end.
 */
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import tls from 'node:tls';
import { fileURLToPath } from 'node:url';
import WebSocket, { WebSocketServer } from 'ws';
import {
  DEFAULT_ALLOWED_ORIGINS, ConfigError, configFromEnv, dashboardLoginIsOff, loopbackUpstream, originAllowed, requestRefusal, rewriteLocation, secureCookie, startProxy,
  stripBareSessionCookies,
} from './dashboard-tls.mjs';
import { HOST_NAME, freePort, makePki, raw, request, sleep, waitFor } from './dashboard-tls-testkit.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PROXY_FILE = path.join(HERE, 'dashboard-tls.mjs');
const REPO_TMP = path.resolve(HERE, '..', 'tmp', 'proxy');
fs.mkdirSync(REPO_TMP, { recursive: true });
const TMP = fs.mkdtempSync(path.join(REPO_TMP, 'selftest-'));

let passed = 0;
let failures = 0;
function check(name, cond, detail) {
  if (cond) { passed += 1; console.log(`  ok    ${name}`); return true; }
  failures += 1;
  const text = detail === undefined ? '' : `\n        ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`.slice(0, 700);
  console.log(`  FAIL  ${name}${text}`);
  return false;
}
const section = (title) => console.log(`\n${title}`);
const info = (text) => console.log(`  info  ${text}`);
const sha = (buffer) => crypto.createHash('sha256').update(buffer).digest('hex');
const noop = () => {};

const cleanups = [];
let cleaned = false;
async function cleanup() {
  if (cleaned) return;
  cleaned = true;
  for (const fn of cleanups.reverse()) { try { await fn(); } catch { /* best effort */ } }
  if (TMP.startsWith(REPO_TMP + path.sep) && path.basename(TMP).startsWith('selftest-')) fs.rmSync(TMP, { recursive: true, force: true });
}
const deadline = setTimeout(() => { console.error('selftest deadline (170 s) exceeded'); cleanup().finally(() => process.exit(2)); }, 170000);
deadline.unref();
process.on('SIGINT', () => cleanup().finally(() => process.exit(130)));

// ------------------------------------------------------------------------------------ the fake dashboard
const pattern = (size) => { const b = Buffer.alloc(size); for (let i = 0; i < size; i += 1) b[i] = (i * 31 + 7) & 0xff; return b; };

async function startUpstream(port = 0) {
  const state = {
    requests: [], upgrades: [], events: [], sockets: new Set(), wsOpen: new Set(), wsClosed: [], pongs: [], lastWrite: 0, held: [],
    probes: [], rootMode: 'gated', peakSockets: 0, inFlight: 0, peakInFlight: 0,
  };
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://upstream');
    const probe = req.headers['user-agent'] === 'dashboard-tls-login-check'; // the proxy's own look at "/": not a visitor's request
    if (probe) state.probes.push({ url: req.url, headers: req.headers });
    else state.requests.push({ method: req.method, url: req.url, headers: req.headers, rawHeaders: req.rawHeaders });
    state.inFlight += 1; state.peakInFlight = Math.max(state.peakInFlight, state.inFlight);
    res.on('close', () => { state.inFlight -= 1; });
    const finish = (status, body, headers = {}) => { res.writeHead(status, { 'content-type': 'text/plain', ...headers }); res.end(body); };
    if (url.pathname.startsWith('/api/')) { finish(401, '{"error":"unauthenticated"}', { 'content-type': 'application/json' }); return; }
    switch (url.pathname) {
      case '/': // what a gated Hermes does, and what one with its login off does (page with the session token in it)
        if (state.rootMode === 'open') finish(200, '<html><script>window.__HERMES_SESSION_TOKEN__="fake-token";</script></html>', { 'content-type': 'text/html' });
        else if (state.rootMode === 'open-plain') finish(200, '<html>dashboard</html>', { 'content-type': 'text/html' });
        else if (state.rootMode === 'marker-404') finish(404, 'x __HERMES_SESSION_TOKEN__ x');
        else finish(302, '', { location: '/login' });
        break;
      case '/slow': setTimeout(() => finish(200, 'slow'), 120); break;
      case '/echo': {
        const hash = crypto.createHash('sha256');
        let length = 0;
        req.on('data', (chunk) => { hash.update(chunk); length += chunk.length; });
        req.on('end', () => finish(200, JSON.stringify({
          method: req.method, url: req.url, httpVersion: req.httpVersion, headers: req.headers, rawHeaders: req.rawHeaders, length, sha: hash.digest('hex'),
        }), { 'content-type': 'application/json' }));
        break;
      }
      case '/cookies':
        finish(200, 'cookies', { 'set-cookie': [
          's1=a; Path=/; HttpOnly; SameSite=Lax',
          's2=b; Path=/; HttpOnly; Secure; SameSite=Lax',
          '__Host-s3=c; Path=/; HttpOnly; secure; SameSite=Strict',
          's4=Secure; Path=/',
          's5=e',
          's6=f; Secure; Secure',
          's7=g; Path=/; Secure=true; HttpOnly',
          's8=; Max-Age=0; Path=/; HttpOnly; SameSite=lax',
        ] });
        break;
      case '/cookie-status': finish(Number(url.searchParams.get('code')), 'x', { 'set-cookie': ['sess=1; Path=/; HttpOnly; SameSite=Lax'], location: '/login' }); break;
      case '/redirect': finish(302, '', { location: url.searchParams.get('to') }); break;
      case '/hop': finish(200, 'hop', { 'keep-alive': 'timeout=5', 'proxy-authenticate': 'Basic realm=x', connection: 'close, x-secret', 'x-secret': 'hidden', 'x-keep': 'visible' }); break;
      case '/head': res.writeHead(200, { 'content-length': 1234, 'content-type': 'text/plain' }); res.end(); break;
      case '/status': finish(Number(url.searchParams.get('code')), ''); break;
      case '/stream': {
        res.writeHead(200, { 'content-type': 'text/plain' });
        let i = 0;
        const timer = setInterval(() => {
          res.write(`chunk${i}\n`); state.lastWrite = Date.now(); i += 1;
          if (i === 5) { clearInterval(timer); res.end(); }
        }, 120);
        res.on('close', () => clearInterval(timer));
        break;
      }
      case '/die-mid': res.writeHead(200); res.write('first\n'); setTimeout(() => req.socket.destroy(), 100); break;
      case '/hang': res.writeHead(200); res.write('first\n'); res.on('close', () => state.events.push('hang-closed')); break;
      case '/hold': state.held.push(res); res.on('close', () => state.events.push('hold-closed')); break;
      case '/big': {
        res.writeHead(200, { 'content-type': 'application/octet-stream' });
        const data = pattern(6 * 1024 * 1024);
        let offset = 0;
        const pump = () => {
          while (offset < data.length) {
            const ok = res.write(data.subarray(offset, offset + 65536));
            offset += 65536;
            if (!ok) { res.once('drain', pump); return; }
          }
          res.end();
        };
        pump();
        res.on('close', () => state.events.push('big-closed'));
        break;
      }
      case '/upload-hang':
        req.on('data', () => {});
        req.on('close', () => state.events.push(`upload-closed complete=${req.complete}`));
        break;
      case '/early': req.resume(); finish(401, 'no', { 'set-cookie': ['e=1; Path=/'] }); break;
      default: finish(404, 'not found');
    }
  });
  const wss = new WebSocketServer({ noServer: true, perMessageDeflate: true, maxPayload: 64 << 20, handleProtocols: (protocols) => [...protocols][0] ?? false });
  server.on('connection', (socket) => { state.sockets.add(socket); state.peakSockets = Math.max(state.peakSockets, state.sockets.size); socket.on('close', () => state.sockets.delete(socket)); });
  server.on('upgrade', (req, socket, head) => {
    state.upgrades.push({ url: req.url, headers: req.headers });
    const pathname = new URL(req.url, 'http://upstream').pathname;
    if (pathname === '/ws-deny') {
      socket.end('HTTP/1.1 403 Forbidden\r\nSet-Cookie: w=1; Path=/; HttpOnly\r\nContent-Length: 7\r\nConnection: close\r\n\r\ndenied\n');
      return;
    }
    if (pathname === '/ws-slow') { state.held.push(socket); return; }
    if (pathname !== '/ws') { socket.destroy(); return; }
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
  });
  wss.on('connection', (ws, req) => {
    state.wsOpen.add(ws);
    ws.on('error', noop);
    ws.on('pong', (data) => state.pongs.push(data.toString()));
    ws.on('message', (data, isBinary) => {
      if (isBinary) { ws.send(data, { binary: true }); return; }
      const text = data.toString();
      if (text === 'INFO') ws.send(JSON.stringify({ headers: req.headers, protocol: ws.protocol, extensions: ws.extensions }));
      else if (text.startsWith('BURST:')) for (let i = 0; i < Number(text.slice(6)); i += 1) ws.send(`b${i}`);
      else if (text.startsWith('BIG:')) ws.send(pattern(Number(text.slice(4))), { binary: true });
      else if (text.startsWith('CLOSE:')) { const [, code, reason] = text.split(':'); ws.close(Number(code), reason); }
      else if (text.startsWith('PING:')) ws.ping(text.slice(5));
      else if (text === 'DIE') ws._socket.destroy();
      else ws.send(text);
    });
    ws.on('close', (code, reason) => { state.wsOpen.delete(ws); state.wsClosed.push({ code, reason: reason.toString() }); });
  });
  await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));
  const close = async () => {
    for (const ws of state.wsOpen) ws.terminate();
    for (const socket of state.sockets) socket.destroy();
    for (const held of state.held) held.destroy?.();
    await new Promise((resolve) => server.close(resolve));
  };
  cleanups.push(close);
  return { server, state, port: server.address().port, close };
}

// ------------------------------------------------------------------------------------ rigs
const pki = makePki(path.join(TMP, 'pki'));
const otherPki = makePki(path.join(TMP, 'other-pki'));
const ca = pki.ca;

async function rig({ upstream, ...overrides } = {}) {
  const up = upstream ?? await startUpstream();
  const logs = [];
  const proxy = await startProxy({
    listenHosts: ['127.0.0.1'], listenPort: 0, upstreamHost: '127.0.0.1', upstreamPort: up.port,
    tls: { certFile: pki.certFile, keyFile: pki.keyFile }, log: (line) => logs.push(line), ...overrides,
  });
  cleanups.push(() => proxy.close());
  return { up, proxy, logs, port: proxy.port, get: (p, o = {}) => request(proxy.port, { path: p, ca, ...o }) };
}

const settled = (proxy, up, ms = 3000) => waitFor(() => proxy.stats.clientOpen === 0 && proxy.stats.upstreamOpen === 0 && proxy.stats.watchers === 0
  && (!up || up.state.sockets.size === 0), { timeout: ms });

function openWs(port, pathname = '/ws', { protocols, headers, options } = {}) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`wss://127.0.0.1:${port}${pathname}`, protocols, { ca, headers, ...options });
    ws.received = [];
    ws.on('message', (data, isBinary) => ws.received.push(isBinary ? data : data.toString()));
    ws.once('open', () => resolve(ws));
    ws.once('error', reject);
    ws.once('unexpected-response', (_req, res) => { const chunks = []; res.on('data', (c) => chunks.push(c)); res.on('end', () => reject(Object.assign(new Error(`unexpected ${res.statusCode}`), { status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString() }))); });
  });
}
const nextMessage = (ws, count = 1, timeout = 5000) => waitFor(() => ws.received.length >= count, { timeout }).then(() => ws.received.slice(0, count));
const closed = (ws, timeout = 4000) => new Promise((resolve) => {
  if (ws.readyState === WebSocket.CLOSED) { resolve({ code: 'already' }); return; }
  const timer = setTimeout(() => resolve({ code: 'timeout' }), timeout);
  ws.once('close', (code, reason) => { clearTimeout(timer); resolve({ code, reason: reason.toString() }); });
});

function runCli(env, { wait = 4000, until, afterStart } = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [PROXY_FILE], { env: { PATH: process.env.PATH, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    let started = false;
    let sent = false;
    const timer = setTimeout(() => child.kill('SIGKILL'), wait);
    child.stdout.on('data', (d) => {
      out += d;
      if (until && !started && until.test(out)) { started = true; Promise.resolve(afterStart?.()).finally(() => { sent = true; child.kill('SIGTERM'); }); }
    });
    child.stderr.on('data', (d) => { err += d; });
    child.on('close', (code, signal) => { clearTimeout(timer); resolve({ code, signal, out, err, sent }); });
  });
}

// ====================================================================================== run
async function main() {
  const A = await rig();
  const { up, proxy, port } = A;
  const bodyOf = (r) => JSON.parse(r.body.toString());

  // ---------------------------------------------------------------------------------- configuration
  section('startup: configuration is refused rather than guessed');
  const base = {
    HDT_LISTEN_HOST: '127.0.0.1', HDT_LISTEN_PORT: String(await freePort()), HDT_UPSTREAM_PORT: String(up.port),
    HDT_TLS_CERT: pki.certFile, HDT_TLS_KEY: pki.keyFile,
  };
  for (const host of ['192.168.1.5', '0.0.0.0', 'example.com', '10.0.0.1', '::2', '127.1', '::ffff:127.0.0.1', '8.8.8.8']) {
    const r = await runCli({ ...base, HDT_UPSTREAM_HOST: host });
    check(`upstream ${host} is refused`, r.code === 78 && /not loopback/.test(r.err) && !/listening/.test(r.out), r);
  }
  for (const host of ['127.0.0.1', '127.0.0.2', '::1', 'localhost', '[::1]']) {
    try { const text = loopbackUpstream(host); check(`upstream ${host} is accepted as ${text}`, net.isIP(text) !== 0); }
    catch (error) { check(`upstream ${host} is accepted`, false, error.message); }
  }
  check('"localhost" is pinned to the IPv4 literal, so no resolver can redirect it', loopbackUpstream('localhost') === '127.0.0.1');
  const mismatched = { ...base, HDT_TLS_KEY: otherPki.keyFile };
  const garbage = path.join(TMP, 'garbage.pem');
  fs.writeFileSync(garbage, 'not a certificate');
  for (const [label, env, pattern] of [
    ['no certificate', { ...base, HDT_TLS_CERT: '' }, /required/],
    ['no key', { ...base, HDT_TLS_KEY: '' }, /required/],
    ['neither', { ...base, HDT_TLS_CERT: '', HDT_TLS_KEY: '' }, /never serves plain HTTP/],
    ['certificate path missing', { ...base, HDT_TLS_CERT: path.join(TMP, 'nope.pem') }, /cannot read/],
    ['certificate is not PEM', { ...base, HDT_TLS_CERT: garbage }, /do not load/],
    ['key is not the certificate\'s', mismatched, /do not load/],
    ['upstream port equals listen port', { ...base, HDT_UPSTREAM_PORT: base.HDT_LISTEN_PORT }, /must differ/],
    ['no listen port', { ...base, HDT_LISTEN_PORT: '' }, /HDT_LISTEN_PORT is required/],
    ['listen port out of range', { ...base, HDT_LISTEN_PORT: '70000' }, /between/],
    ['listen port not a number', { ...base, HDT_LISTEN_PORT: '91x' }, /whole number/],
    ['wildcard listen address', { ...base, HDT_LISTEN_HOST: '0.0.0.0' }, /specific addresses/],
    ['listen host is a name', { ...base, HDT_LISTEN_HOST: 'evo.local' }, /IP addresses/],
  ]) {
    const r = await runCli(env);
    check(`refuses to start: ${label}`, r.code === 78 && pattern.test(r.err) && !/listening/.test(r.out), r);
  }
  const taken = net.createServer();
  await new Promise((resolve) => taken.listen(0, '127.0.0.1', resolve));
  const busy = await runCli({ ...base, HDT_LISTEN_PORT: String(taken.address().port) });
  taken.close();
  check('a busy port exits 1 (worth a restart), not 78', busy.code === 1 && /cannot listen/.test(busy.err), busy);
  check('wildcard is possible only with the explicit opt-in', configFromEnv({ ...base, HDT_LISTEN_HOST: '0.0.0.0', HDT_ALLOW_WILDCARD: '1' }).listenHosts[0] === '0.0.0.0');
  check('defaults: 256 connections, 64 per client, idle 5 min / 1 h', (() => { const c = configFromEnv(base); return c.maxConnections === 256 && c.maxPerClient === 64 && c.idleMs === 300000 && c.wsIdleMs === 3600000; })());

  // ---------------------------------------------------------------------------------- the real process
  section('the real process: starts, serves, logs nothing secret, stops on SIGTERM');
  {
    const listenPort = await freePort();
    const secrets = ['SECRETCOOKIEVALUE', 'SECRETBEARERTOKEN', 'SECRETQUERYVALUE', 'SECRETBODYTEXT', 'SECRETTICKETVALUE'];
    let seen;
    const r = await runCli({ ...base, HDT_LISTEN_PORT: String(listenPort) }, {
      until: /listening/, wait: 8000,
      afterStart: async () => {
        seen = await request(listenPort, { method: 'POST', path: `/echo?ticket=${secrets[2]}`, ca, body: secrets[3],
          headers: { cookie: `session=${secrets[0]}`, authorization: `Bearer ${secrets[1]}` } });
        try { const ws = await openWs(listenPort, '/ws', { protocols: ['hermes-gateway-v1', `hermes-gateway-ticket.${secrets[4]}`] }); ws.close(); await closed(ws); } catch { /* checked below */ }
        await request(listenPort, { path: '/nothing-here?token=' + secrets[2], ca });
      },
    });
    check('the process listened, answered through TLS, and was stopped by SIGTERM with status 0', r.sent && r.code === 0 && seen?.status === 200, { code: r.code, out: r.out, err: r.err });
    check('stdout says where it listens and logs method, path and status only', /listening https:\/\/127\.0\.0\.1:\d+ -> http:\/\/127\.0\.0\.1:\d+/.test(r.out)
      && /^POST \/echo 200$/m.test(r.out) && /^GET \/nothing-here 404$/m.test(r.out) && /^GET \/ws 101$/m.test(r.out), r.out);
    check('no cookie, token, query, subprotocol ticket or body appears in the process output', secrets.every((s) => !r.out.includes(s) && !r.err.includes(s)), r.out + r.err);
    check('request lines are exactly METHOD /path STATUS', r.out.split('\n').filter((l) => l && !/listening/.test(l)).every((l) => /^[A-Z]+ \/[^\s?#]* \d{3}( refused)?$/.test(l)), r.out);
    check('the child process is gone', r.signal === null);
  }

  // ---------------------------------------------------------------------------------- TLS
  section('TLS front');
  {
    const info = await new Promise((resolve) => {
      const s = tls.connect({ host: '127.0.0.1', port, ca }, () => { const out = { protocol: s.getProtocol(), authorized: s.authorized, alpn: s.alpnProtocol }; s.destroy(); resolve(out); });
      s.on('error', (e) => resolve({ error: e.code }));
    });
    check('a client trusting the CA connects with TLS 1.2 or 1.3', ['TLSv1.2', 'TLSv1.3'].includes(info.protocol) && info.authorized, info);
    const old = await new Promise((resolve) => {
      const s = tls.connect({ host: '127.0.0.1', port, ca, minVersion: 'TLSv1', maxVersion: 'TLSv1.1', ciphers: 'ALL:@SECLEVEL=0' }, () => { s.destroy(); resolve('connected'); });
      s.on('error', (e) => resolve(e.code || e.message));
    });
    check('TLS 1.1 and below are refused (or cannot even be offered)', old !== 'connected', old);
    const wrongCa = await new Promise((resolve) => {
      const s = tls.connect({ host: '127.0.0.1', port, ca: otherPki.ca }, () => { s.destroy(); resolve('connected'); });
      s.on('error', (e) => resolve(e.code));
    });
    check('a client that trusts another CA does not trust this front', wrongCa !== 'connected', wrongCa);
    const plain = await new Promise((resolve) => {
      const s = net.connect(port, '127.0.0.1', () => s.write('GET / HTTP/1.1\r\nHost: a\r\n\r\n'));
      let text = '';
      s.on('data', (d) => { text += d.toString('latin1'); });
      s.on('close', () => resolve(text));
      s.on('error', () => resolve(text));
      setTimeout(() => { s.destroy(); resolve(text); }, 1500);
    });
    check('plain HTTP on the TLS port gets no HTTP answer', !/^HTTP\/1/.test(plain), plain.slice(0, 80));
    const r = await A.get('/echo');
    check('no Strict-Transport-Security is added', !('strict-transport-security' in r.headers), r.headers);
  }

  // ---------------------------------------------------------------------------------- methods and bodies
  section('every method, bodies streamed unbuffered');
  for (const method of ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS', 'PROPFIND']) {
    const hasBody = !['GET', 'OPTIONS'].includes(method);
    const r = await A.get('/echo?m=1', { method, body: hasBody ? 'payload-' + method : undefined });
    const echo = r.status === 200 ? bodyOf(r) : {};
    check(`${method} arrives with its method, path+query and body`, echo.method === method && echo.url === '/echo?m=1' && echo.length === (hasBody ? ('payload-' + method).length : 0), { status: r.status, echo });
  }
  {
    const r = await A.get('/head', { method: 'HEAD' });
    check('HEAD keeps the dashboard\'s Content-Length and has no body', r.status === 200 && r.headers['content-length'] === '1234' && r.body.length === 0, r.headers);
    for (const code of [204, 304, 404, 500, 503]) {
      const s = await A.get(`/status?code=${code}`);
      check(`status ${code} passes through unchanged`, s.status === code, s.status);
    }
  }
  {
    const big = crypto.randomBytes(3 * 1024 * 1024);
    const withLength = await A.get('/echo', { method: 'POST', body: big, headers: { 'content-length': String(big.length) } });
    const echo1 = bodyOf(withLength);
    check('3 MiB upload with Content-Length arrives intact with the same Content-Length', echo1.length === big.length && echo1.sha === sha(big) && echo1.headers['content-length'] === String(big.length), { length: echo1.length });
    const chunked = await new Promise((resolve, reject) => {
      const req = (async () => {
        const mod = await import('node:https');
        const r = mod.request({ host: '127.0.0.1', port, method: 'POST', path: '/echo', ca, agent: false, headers: { 'transfer-encoding': 'chunked' } }, (res) => {
          const chunks = []; res.on('data', (c) => chunks.push(c)); res.on('end', () => resolve(JSON.parse(Buffer.concat(chunks).toString())));
        });
        r.on('error', reject);
        for (let i = 0; i < 30; i += 1) r.write(big.subarray(i * 100000, (i + 1) * 100000));
        r.end();
      })();
      req.catch(reject);
    });
    check('a chunked upload stays chunked: no Content-Length invented, body intact', chunked.length === 3000000 && chunked.sha === sha(big.subarray(0, 3000000)) && chunked.headers['transfer-encoding'] === 'chunked' && !('content-length' in chunked.headers), chunked.headers);
    const expect = await A.get('/echo', { method: 'POST', body: 'expect-me', headers: { expect: '100-continue' } });
    check('Expect: 100-continue completes and is not forwarded', expect.status === 200 && !('expect' in bodyOf(expect).headers), expect.status);
  }
  {
    const times = [];
    const started = Date.now();
    await new Promise((resolve, reject) => {
      const req = (async () => {
        const mod = await import('node:https');
        mod.get({ host: '127.0.0.1', port, path: '/stream', ca, agent: false }, (res) => {
          res.on('data', (c) => times.push([Date.now(), c.toString().trim()]));
          res.on('end', resolve);
          res.on('error', reject);
        }).on('error', reject);
      })();
      req.catch(reject);
    });
    const firstAt = times[0]?.[0] ?? Infinity;
    check('a chunked response is relayed as it is produced, not buffered', times.length >= 5 && firstAt < up.state.lastWrite - 250 && firstAt - started < 400, { times: times.length, firstAfter: firstAt - started, gap: up.state.lastWrite - firstAt });
    const big = await A.get('/big');
    check('a 6 MiB download is intact', big.status === 200 && big.body.length === 6 * 1024 * 1024 && sha(big.body) === sha(pattern(6 * 1024 * 1024)));
  }
  {
    const agent = new (await import('node:https')).Agent({ keepAlive: true, maxSockets: 1 });
    const r1 = await A.get('/echo?1', { agent });
    const r2 = await A.get('/echo?2', { agent });
    check('two requests on one keep-alive client connection both work', r1.status === 200 && r2.status === 200);
    agent.destroy();
    const many = await Promise.all(Array.from({ length: 40 }, (_, i) => A.get(`/echo?i=${i}`, { method: 'POST', body: `body-${i}` })));
    check('40 concurrent requests all succeed with their own bodies', many.every((r, i) => r.status === 200 && bodyOf(r).url === `/echo?i=${i}` && bodyOf(r).length === `body-${i}`.length));
  }

  // ---------------------------------------------------------------------------------- headers
  section('headers: hop-by-hop, forwarding, Host');
  {
    const r = await A.get('/echo', { headers: {
      connection: 'keep-alive, x-private, te', 'keep-alive': 'timeout=99', te: 'trailers', 'x-private': 'must-not-arrive', 'proxy-authorization': 'Basic abc',
      'proxy-connection': 'keep-alive', upgrade: 'h2c', 'x-app': 'arrives', cookie: 'a=1; b=2', authorization: 'Bearer abc', origin: 'chrome-extension://abc', 'user-agent': 'selftest/1',
    } });
    const h = bodyOf(r).headers;
    check('Connection, Keep-Alive, TE, Proxy-*, Trailer, Upgrade and the headers Connection names are not forwarded',
      !['keep-alive', 'te', 'x-private', 'proxy-authorization', 'proxy-connection', 'trailer', 'upgrade'].some((n) => n in h) && h.connection === 'keep-alive', h); // the one Connection header is the proxy's own
    check('ordinary end-to-end headers arrive untouched', h['x-app'] === 'arrives' && h.cookie === 'a=1; b=2' && h.authorization === 'Bearer abc' && h.origin === 'chrome-extension://abc' && h['user-agent'] === 'selftest/1', h);
  }
  {
    const spoof = { 'x-forwarded-for': '6.6.6.6, 7.7.7.7', 'x-forwarded-host': 'evil.example', 'x-forwarded-proto': 'http', 'x-forwarded-port': '80', 'x-forwarded-prefix': '/evil',
      'x-forwarded-server': 'evil', 'x-forwarded-ssl': 'off', forwarded: 'for=6.6.6.6;proto=http;host=evil.example', 'x-real-ip': '6.6.6.6', 'x-client-ip': '6.6.6.6', 'true-client-ip': '6.6.6.6',
      'front-end-https': 'off', 'x-url-scheme': 'http' };
    const h = bodyOf(await A.get('/echo', { headers: spoof })).headers;
    const leaked = Object.keys(spoof).filter((n) => !['x-forwarded-for', 'x-forwarded-proto'].includes(n) && n in h);
    check('a spoofed X-Forwarded-For is dropped and replaced by the real peer', h['x-forwarded-for'] === '127.0.0.1', h['x-forwarded-for']);
    check('X-Forwarded-Proto is https whatever the client said', h['x-forwarded-proto'] === 'https', h['x-forwarded-proto']);
    check('Forwarded, X-Real-IP, X-Forwarded-Host/Port/Prefix/Server and the other forwarding headers never arrive', leaked.length === 0, leaked);
    const h2 = bodyOf(await A.get('/echo')).headers;
    check('without any spoofing the dashboard still gets exactly one X-Forwarded-For and Proto', h2['x-forwarded-for'] === '127.0.0.1' && h2['x-forwarded-proto'] === 'https');
  }
  {
    const hostSent = `${HOST_NAME}:9131`;
    const r = await A.get('/echo', { headers: { host: hostSent } });
    check('Host is kept exactly as the client sent it', bodyOf(r).headers.host === hostSent, bodyOf(r).headers.host);
    const own = bodyOf(await A.get('/echo')).headers.host;
    check('and is the front\'s own host:port when that is what the client used', own === `127.0.0.1:${port}`, own);
    for (const bad of ['evil.com@x', 'a b', 'x/y', 'host:99999999', '']) {
      const before = up.state.requests.length;
      const s = await raw(port, `GET / HTTP/1.1\r\nHost: ${bad}\r\nConnection: close\r\n\r\n`, { ca });
      check(`Host ${JSON.stringify(bad)} is refused with 400 and never forwarded`, /^HTTP\/1.1 400/.test(s.text) && up.state.requests.length === before, s.text.slice(0, 40));
    }
  }
  {
    const r = await A.get('/hop');
    check('hop-by-hop headers from the dashboard (Keep-Alive, Proxy-Authenticate, the ones Connection names) are not relayed', !['proxy-authenticate', 'x-secret'].includes(Object.keys(r.headers).find((n) => ['proxy-authenticate', 'x-secret'].includes(n))) && r.headers['x-keep'] === 'visible' && !('keep-alive' in r.headers), r.headers);
  }

  // ---------------------------------------------------------------------------------- cookies, Location
  section('cookies get Secure exactly once; same-host http:// redirects become https://');
  {
    const r = await A.get('/cookies');
    const lines = r.res.headers['set-cookie'];
    const attrs = (l) => l.split(';').slice(1).map((a) => a.trim());
    const secureCount = (l) => attrs(l).filter((a) => a.split('=')[0].toLowerCase() === 'secure').length;
    check('eight Set-Cookie headers come out as eight (not merged)', lines.length === 8, lines);
    check('every one carries Secure exactly once, as a bare attribute', lines.every((l) => secureCount(l) === 1 && attrs(l).some((a) => a.toLowerCase() === 'secure')), lines);
    check('a cookie that had no Secure gets it appended, HttpOnly/SameSite/Path kept', lines[0] === 's1=a; Path=/; HttpOnly; SameSite=Lax; Secure', lines[0]);
    check('one that already had Secure is byte-for-byte unchanged', lines[1] === 's2=b; Path=/; HttpOnly; Secure; SameSite=Lax' && lines[2] === '__Host-s3=c; Path=/; HttpOnly; secure; SameSite=Strict', lines.slice(1, 3));
    check('a value that merely reads "Secure" does not count as the attribute', lines[3] === 's4=Secure; Path=/; Secure', lines[3]);
    check('a bare cookie, a doubled Secure and Secure=true are normalised to one', lines[4] === 's5=e; Secure' && secureCount(lines[5]) === 1 && lines[5].startsWith('s6=f') && secureCount(lines[6]) === 1 && /HttpOnly/.test(lines[6]) && /Path=\//.test(lines[6]), lines.slice(4, 7));
    check('a clearing cookie keeps Max-Age=0 and gets Secure', lines[7] === 's8=; Max-Age=0; Path=/; HttpOnly; SameSite=lax; Secure', lines[7]);
    check('secureCookie is idempotent', lines.every((l) => secureCookie(l) === l));
    for (const code of [302, 401, 500]) {
      const s = await A.get(`/cookie-status?code=${code}`);
      check(`Set-Cookie on a ${code} is made Secure too`, s.status === code && s.res.headers['set-cookie']?.[0] === 'sess=1; Path=/; HttpOnly; SameSite=Lax; Secure', s.res.headers['set-cookie']);
    }
  }
  {
    const own = `127.0.0.1:${port}`;
    const cases = [
      [`http://${own}/next?x=1#f`, `https://${own}/next?x=1#f`, 'same host and port'],
      [`HTTP://${own}/Case`, `https://${own}/Case`, 'upper-case scheme'],
      [`http://${own}`, `https://${own}`, 'no path'],
      [`http://127.0.0.1:${up.port}/login`, `https://${own}/login`, 'the dashboard\'s own port maps onto the front'],
      ['http://127.0.0.1:1/other', 'http://127.0.0.1:1/other', 'another port is another service'],
      ['http://other.example/', 'http://other.example/', 'another host'],
      [`http://127.0.0.1.evil.example:${port}/`, `http://127.0.0.1.evil.example:${port}/`, 'host with the same prefix'],
      [`http://${own}@evil.example/`, `http://${own}@evil.example/`, 'user-info trick'],
      [`https://${own}/x`, `https://${own}/x`, 'already https'],
      ['/relative?a=b', '/relative?a=b', 'relative'],
      [`//${own}/x`, `//${own}/x`, 'protocol-relative'],
    ];
    for (const [from, to, label] of cases) {
      const r = await A.get(`/redirect?to=${encodeURIComponent(from)}`);
      check(`Location, ${label}`, r.status === 302 && r.headers.location === to, { from, got: r.headers.location });
    }
    const named = `${HOST_NAME}:9131`;
    const r1 = await A.get(`/redirect?to=${encodeURIComponent(`http://${HOST_NAME.toLowerCase()}:9131/a`)}`, { headers: { host: named } });
    const r2 = await A.get(`/redirect?to=${encodeURIComponent(`http://${HOST_NAME}:${up.port}/a`)}`, { headers: { host: named } });
    check('with the real host name, Location is rewritten case-insensitively and uses the Host as sent', r1.headers.location === `https://${named}/a`, r1.headers.location);
    check('and the dashboard\'s own port maps onto the port the client used', r2.headers.location === `https://${named}/a`, r2.headers.location);
    check('rewriteLocation leaves non-strings and bad hosts alone', rewriteLocation(undefined, own, 1) === undefined && rewriteLocation('http://a/', 'bad host', 1) === 'http://a/');
  }

  // ---------------------------------------------------------------------------------- failures
  section('dashboard down, dashboard dying, client vanishing: nothing leaks');
  {
    const deadPort = await freePort();
    const D = await rig({ upstream: { port: deadPort, state: { sockets: new Set() } } });
    const r = await D.get('/anything');
    const text = r.body.toString();
    check('a dashboard that is down gives a short plain 502', r.status === 502 && /^text\/plain/.test(r.headers['content-type']) && text.length < 120 && !/ECONN|127\.0\.0\.1|Error|at /.test(text), { status: r.status, text });
    const p = await D.get('/anything', { method: 'POST', body: 'x'.repeat(100000) });
    check('also for a POST with a body', p.status === 502, p.status);
    const w = await openWs(D.port).catch((e) => e);
    check('also for a WebSocket upgrade (client sees HTTP 502)', w?.status === 502, w?.message);
    const revived = await startUpstream(deadPort);
    const again = await D.get('/echo');
    check('and the proxy recovers the moment the dashboard is back', again.status === 200, again.status);
    await revived.close();
    check('no sockets left after the failures', await settled(D.proxy, null));
  }
  {
    const r = await A.get('/die-mid').then((x) => ({ ok: true, x }), (error) => ({ ok: false, error }));
    check('a dashboard that dies mid-body truncates the response: the client sees an error, never a clean end', !r.ok || r.x.complete === false, r.ok ? { complete: r.x.complete } : r.error.code);
    check('the proxy cleans up on its own sockets and the dashboard\'s', await settled(proxy, up), { stats: { ...proxy.stats }, upstreamSockets: up.state.sockets.size });
  }
  {
    up.state.events.length = 0;
    // a client that reads the first chunk and then walks away
    await new Promise(async (resolve) => {
      const mod = await import('node:https');
      const req = mod.get({ host: '127.0.0.1', port, path: '/hang', ca, agent: false }, (res) => { res.once('data', () => { req.destroy(); resolve(); }); });
      req.on('error', noop);
    });
    const gone = await waitFor(() => up.state.events.includes('hang-closed'), { timeout: 3000 });
    check('a client that vanishes mid-download closes the dashboard\'s connection', Boolean(gone), up.state.events);
    check('and nothing is left open', await settled(proxy, up), { stats: { ...proxy.stats } });
    up.state.events.length = 0;
    await new Promise(async (resolve) => {
      const mod = await import('node:https');
      const req = mod.request({ host: '127.0.0.1', port, method: 'POST', path: '/upload-hang', ca, agent: false, headers: { 'content-length': '5000000' } });
      req.on('error', noop);
      req.write(Buffer.alloc(200000));
      setTimeout(() => { req.destroy(); resolve(); }, 150);
    });
    const upClosed = await waitFor(() => up.state.events.some((e) => e.startsWith('upload-closed')), { timeout: 3000 });
    check('a client that vanishes mid-upload leaves the dashboard an aborted request, not a hung one', Boolean(upClosed) && up.state.events.some((e) => e === 'upload-closed complete=false'), up.state.events);
    check('and nothing is left open (upload)', await settled(proxy, up));
    const keep = new (await import('node:https')).Agent({ keepAlive: true, maxSockets: 1 });
    const early = await A.get('/early', { method: 'POST', body: Buffer.alloc(3 * 1024 * 1024), agent: keep });
    const next = await A.get('/echo', { agent: keep });
    keep.destroy();
    check('a dashboard that answers before the upload ends still gets its answer to the client; the rest of the upload is drained', early.status === 401 && early.res.headers['set-cookie']?.[0] === 'e=1; Path=/; Secure', { status: early.status, log: A.logs.slice(-8), state: proxy.loginState });
    check('and the client connection carries the next request', next.status === 200);
    check('and nothing is left open (early answer)', await settled(proxy, up));
  }
  {
    const H = await rig({ idleMs: 400 });
    const r = await H.get('/hold');
    check('a dashboard that never answers is cut off by the idle timer with 504', r.status === 504 && r.body.length < 100, { status: r.status });
    check('and its connection is closed', await waitFor(() => H.up.state.events.includes('hold-closed'), { timeout: 2000 }) && await settled(H.proxy, H.up));
    const busy = await H.get('/stream');
    check('traffic that keeps flowing (a stream with gaps shorter than the idle time) is not cut', busy.status === 200 && busy.body.toString().includes('chunk4'), busy.status);
  }

  // ---------------------------------------------------------------------------------- WebSocket
  section('WebSocket: handshake, frames both ways, closes, idle');
  {
    const ticket = 'hermes-gateway-ticket.abcDEF123';
    const ws = await openWs(port, '/ws?ticket=zzz', { protocols: ['hermes-gateway-v1', ticket], headers: { cookie: 'k=v', origin: 'chrome-extension://ioohpagdjalmcbkcmmbnbdjfokmjaodl', 'x-forwarded-for': '6.6.6.6', 'x-real-ip': '6.6.6.6', forwarded: 'for=6.6.6.6', 'x-forwarded-host': 'evil.example' } });
    check('the subprotocol the dashboard chose reaches the client', ws.protocol === 'hermes-gateway-v1', ws.protocol);
    ws.send('INFO');
    const [infoText] = await nextMessage(ws);
    const info = JSON.parse(infoText);
    const h = info.headers;
    check('the dashboard saw the subprotocol list, cookie and Origin as sent', h['sec-websocket-protocol'].split(',').map((s) => s.trim()).join('|') === `hermes-gateway-v1|${ticket}` && h.cookie === 'k=v' && h.origin === 'chrome-extension://ioohpagdjalmcbkcmmbnbdjfokmjaodl', h);
    check('upgrade request: spoofed forwarding headers dropped, real peer and https added', h['x-forwarded-for'] === '127.0.0.1' && h['x-forwarded-proto'] === 'https' && !('x-real-ip' in h) && !('forwarded' in h) && !('x-forwarded-host' in h), h);
    check('upgrade request: Host as sent, Upgrade and Connection set once', h.host === `127.0.0.1:${port}` && h.upgrade === 'websocket' && /upgrade/i.test(h.connection), h);
    check('permessage-deflate negotiated end to end', /permessage-deflate/.test(info.extensions), info.extensions);
    ws.received.length = 0;
    ws.send('hello');
    ws.send(Buffer.from([1, 2, 3, 0, 255]), { binary: true });
    const [text, bin] = await nextMessage(ws, 2);
    check('text and binary frames round-trip', text === 'hello' && Buffer.isBuffer(bin) && bin.equals(Buffer.from([1, 2, 3, 0, 255])), { text });
    ws.received.length = 0;
    const large = crypto.randomBytes(8 * 1024 * 1024);
    ws.send(large, { binary: true });
    const [echoLarge] = await nextMessage(ws, 1, 15000);
    check('an 8 MiB binary frame round-trips intact', Buffer.isBuffer(echoLarge) && echoLarge.length === large.length && sha(echoLarge) === sha(large));
    ws.received.length = 0;
    const text4 = 'compressible '.repeat(300000);
    ws.send(text4);
    const [echoText] = await nextMessage(ws, 1, 15000);
    check('a 3.9 MB compressible text frame round-trips (deflated)', echoText === text4);
    ws.received.length = 0;
    ws.send('BIG:5000000');
    const [pushed] = await nextMessage(ws, 1, 15000);
    check('a 5 MB frame the dashboard pushes arrives intact', Buffer.isBuffer(pushed) && sha(pushed) === sha(pattern(5000000)));
    ws.received.length = 0;
    for (let i = 0; i < 3000; i += 1) ws.send(`m${i}`);
    const echoes = await nextMessage(ws, 3000, 15000);
    check('3000 small frames sent back to back come back complete and in order', echoes && echoes.every((m, i) => m === `m${i}`), echoes?.slice(0, 3));
    ws.received.length = 0;
    ws.send('BURST:3000');
    const burst = await nextMessage(ws, 3000, 15000);
    check('3000 small frames pushed by the dashboard arrive complete and in order', burst && burst.every((m, i) => m === `b${i}`));
    const pong = new Promise((resolve) => ws.once('pong', (d) => resolve(d.toString())));
    ws.ping('from-client');
    check('a client ping is answered (pong passes back through)', (await Promise.race([pong, sleep(3000).then(() => 'timeout')])) === 'from-client');
    up.state.pongs.length = 0;
    ws.send('PING:from-dashboard');
    check('a dashboard ping reaches the client, whose pong reaches the dashboard', await waitFor(() => up.state.pongs.includes('from-dashboard'), { timeout: 3000 }));
    up.state.wsClosed.length = 0;
    ws.close(4001, 'bye');
    const c = await closed(ws);
    check('a close from the client reaches the dashboard with its code and reason', c.code === 4001 && await waitFor(() => up.state.wsClosed.some((x) => x.code === 4001 && x.reason === 'bye')), { c, closed: up.state.wsClosed });
    const ws2 = await openWs(port);
    ws2.send('CLOSE:4002:later');
    const c2 = await closed(ws2);
    check('a close from the dashboard reaches the client with its code and reason', c2.code === 4002 && c2.reason === 'later', c2);
    check('closed sockets are all released', await settled(proxy, up), { stats: { ...proxy.stats }, upstreamSockets: up.state.sockets.size });
  }
  {
    const results = await Promise.all(Array.from({ length: 20 }, async (_, i) => { const ws = await openWs(port); ws.send(`id${i}`); const [m] = await nextMessage(ws); ws.close(); return m === `id${i}`; }));
    check('20 concurrent WebSockets each get their own echo', results.every(Boolean));
    check('and release their sockets', await settled(proxy, up));
  }
  {
    const denied = await openWs(port, '/ws-deny').catch((e) => e);
    check('a refused upgrade is relayed as the dashboard\'s plain 403 (body and all), cookie made Secure', denied.status === 403 && denied.body === 'denied\n' && denied.headers['set-cookie']?.[0] === 'w=1; Path=/; HttpOnly; Secure', { status: denied.status, headers: denied.headers });
    const lost = await openWs(port, '/nowhere').catch((e) => e);
    check('an upgrade the dashboard simply drops gives the client a 502, not a hang', lost.status === 502 || /socket hang up|ECONNRESET|502/.test(String(lost.message)), lost.message);
    const S = await rig({ upgradeTimeoutMs: 400 });
    const slow = await openWs(S.port, '/ws-slow').catch((e) => e);
    check('an upgrade the dashboard never answers is cut off with 504', slow.status === 504, slow.message);
    check('and releases everything', await settled(S.proxy, null));
  }
  {
    up.state.wsClosed.length = 0;
    const ws = await openWs(port);
    ws.send('DIE');
    const c = await closed(ws);
    check('a dashboard that vanishes mid-session closes the client\'s WebSocket (1006)', c.code === 1006, c);
    check('and the proxy releases both sockets', await settled(proxy, up));
    const ws2 = await openWs(port);
    ws2.send('x');
    await nextMessage(ws2);
    ws2.terminate();
    check('a client that vanishes (reset, no close frame) closes the dashboard\'s side', await waitFor(() => up.state.wsClosed.some((x) => x.code === 1006), { timeout: 3000 }), up.state.wsClosed);
    check('and nothing is left open', await settled(proxy, up));
    const ws3 = await openWs(port);
    await nextMessage(ws3, 1, 100).catch(noop);
    ws3._socket.end(); // a half close: FIN, no close frame
    check('a client that just closes its end is also cleaned up', await settled(proxy, up, 5000));
  }
  {
    const W = await rig({ wsIdleMs: 600 });
    const live = await openWs(W.port);
    const dead = await openWs(W.port);
    const beat = setInterval(() => { try { live.send('beat'); } catch { /* closed */ } }, 150);
    const deadClose = await closed(dead, 4000);
    await sleep(500);
    clearInterval(beat);
    check('a silent WebSocket is closed by the idle timer', typeof deadClose.code === 'number', deadClose);
    check('a WebSocket with traffic more often than the idle time lives on', live.readyState === WebSocket.OPEN, live.readyState);
    live.close();
    check('and the idle watchers are released', await settled(W.proxy, W.up));
  }
  {
    const T = await rig({ headerTimeoutMs: 400, requestTimeoutMs: 400, idleMs: 300 });
    const ws = await openWs(T.port);
    for (let i = 0; i < 12; i += 1) { ws.send(`t${i}`); await sleep(150); }
    check('a WebSocket outlives the header, request and idle timeouts that protect plain requests', ws.readyState === WebSocket.OPEN && ws.received.length === 12, { state: ws.readyState, got: ws.received.length });
    ws.close();
  }

  // ---------------------------------------------------------------------------------- smuggling
  section('request smuggling and malformed requests never reach the dashboard (and who refuses them)');
  {
    // who: 'node' = Node's HTTP parser refuses it before the proxy sees a request (the proxy logs "request refused by the HTTP
    // parser"); 'proxy' = it parses fine and the proxy's own requestRefusal() refuses it (the proxy logs "<METHOD> <path> <status> refused").
    // The 'node' cases are defended by Node alone at the wire; the table of requestRefusal() calls below shows the proxy would
    // refuse most of them too if the parser let them through.
    const S = await rig({ parserLogMs: 0 });
    const key = 'dGhlIHNhbXBsZSBub25jZQ==';
    const upgrade = (extra = '', path = '/ws') => `GET ${path} HTTP/1.1\r\nHost: a\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n${extra}\r\n`;
    const cases = [
      ['CL.TE', 'POST /echo HTTP/1.1\r\nHost: a\r\nContent-Length: 4\r\nTransfer-Encoding: chunked\r\n\r\n1\r\nZ\r\n0\r\n\r\nGET /smuggled HTTP/1.1\r\nHost: a\r\n\r\n', 'node', 400],
      ['TE.CL', 'POST /echo HTTP/1.1\r\nHost: a\r\nTransfer-Encoding: chunked\r\nContent-Length: 4\r\n\r\n5c\r\nGET /smuggled HTTP/1.1\r\nHost: a\r\n\r\n0\r\n\r\n', 'node', 400],
      ['two Content-Length (different)', 'POST /echo HTTP/1.1\r\nHost: a\r\nContent-Length: 4\r\nContent-Length: 40\r\n\r\nabcd', 'node', 400],
      ['two Content-Length (same)', 'POST /echo HTTP/1.1\r\nHost: a\r\nContent-Length: 4\r\nContent-Length: 4\r\n\r\nabcd', 'node', 400],
      ['Content-Length with a sign', 'POST /echo HTTP/1.1\r\nHost: a\r\nContent-Length: +4\r\n\r\nabcd', 'node', 400],
      ['Content-Length with a comma list', 'POST /echo HTTP/1.1\r\nHost: a\r\nContent-Length: 4, 4\r\n\r\nabcd', 'node', 400],
      ['space before the colon', 'POST /echo HTTP/1.1\r\nHost: a\r\nTransfer-Encoding : chunked\r\n\r\n0\r\n\r\n', 'node', 400],
      ['Transfer-Encoding listed twice', 'POST /echo HTTP/1.1\r\nHost: a\r\nTransfer-Encoding: chunked\r\nTransfer-Encoding: identity\r\n\r\n0\r\n\r\n', 'node', 400],
      ['Transfer-Encoding: xchunked', 'POST /echo HTTP/1.1\r\nHost: a\r\nTransfer-Encoding: xchunked\r\n\r\n0\r\n\r\n', 'proxy', 501],
      ['Transfer-Encoding: gzip, chunked', 'POST /echo HTTP/1.1\r\nHost: a\r\nTransfer-Encoding: gzip, chunked\r\n\r\n0\r\n\r\n', 'proxy', 501],
      ['Transfer-Encoding: identity', 'POST /echo HTTP/1.1\r\nHost: a\r\nTransfer-Encoding: identity\r\n\r\n', 'proxy', 501],
      ['vertical tab before chunked', 'POST /echo HTTP/1.1\r\nHost: a\r\nTransfer-Encoding:\x0bchunked\r\n\r\n0\r\n\r\n', 'node', 400],
      ['folded header (obs-fold)', 'GET /echo HTTP/1.1\r\nHost: a\r\nX-Folded: one\r\n two\r\n\r\n', 'node', 400],
      ['folded Content-Length', 'POST /echo HTTP/1.1\r\nHost: a\r\nContent-Length:\r\n 4\r\n\r\nabcd', 'node', 400],
      ['NUL in a value', 'GET /echo HTTP/1.1\r\nHost: a\r\nX-A: b\u0000c\r\n\r\n', 'node', 400],
      ['bare CR in a value', 'GET /echo HTTP/1.1\r\nHost: a\r\nX-A: b\rX-B: c\r\n\r\n', 'node', 400],
      ['bare LF line endings', 'GET /echo HTTP/1.1\nHost: a\nX-A: b\n\n', 'node', 400],
      ['header name with a space', 'GET /echo HTTP/1.1\r\nHost: a\r\nX A: b\r\n\r\n', 'node', 400],
      ['two Host headers', 'GET /echo HTTP/1.1\r\nHost: a\r\nHost: b\r\n\r\n', 'proxy', 400],
      ['no Host', 'GET /echo HTTP/1.1\r\n\r\n', 'node-server', 400],
      ['absolute-form target', 'GET http://evil.example/echo HTTP/1.1\r\nHost: a\r\n\r\n', 'proxy', 400],
      ['asterisk target', 'OPTIONS * HTTP/1.1\r\nHost: a\r\n\r\n', 'proxy', 400],
      ['space in the target', 'GET /a b HTTP/1.1\r\nHost: a\r\n\r\n', 'node', 400],
      ['CONNECT', 'CONNECT 127.0.0.1:22 HTTP/1.1\r\nHost: a\r\n\r\n', 'node-server', 'closed'],
      ['absurdly long header value', `GET /echo HTTP/1.1\r\nHost: a\r\nX-Long: ${'a'.repeat(70000)}\r\n\r\n`, 'node', 431],
      ['absurdly long target', `GET /${'a'.repeat(30000)} HTTP/1.1\r\nHost: a\r\n\r\n`, 'node', 431],
      ['400 headers', `GET /echo HTTP/1.1\r\nHost: a\r\n${Array.from({ length: 400 }, (_, i) => `X-${i}: v\r\n`).join('')}\r\n`, 'proxy', 431],
      ['garbage', '\x16\x03\x01\x02\x00garbage garbage\r\n\r\n', 'node', 400],
      ['Upgrade with a body (Content-Length)', upgrade('Content-Length: 5\r\n') + 'hello', 'proxy', 400],
      ['Upgrade with a chunked body', upgrade('Transfer-Encoding: chunked\r\n') + '0\r\n\r\n', 'proxy', 400],
      ['a second request pipelined behind the Upgrade', upgrade() + 'GET /smuggled HTTP/1.1\r\nHost: a\r\n\r\n', 'proxy', 400],
      ['Upgrade with a POST', upgrade().replace('GET', 'POST'), 'proxy', 400],
      ['Upgrade to h2c', upgrade().replace('websocket', 'h2c'), 'proxy', 400],
      ['a WebSocket key that is not a key', upgrade().replace(key, 'short'), 'proxy', 400],
      ['WebSocket version 8', upgrade().replace('Version: 13', 'Version: 8'), 'proxy', 400],
      ['an Upgrade with an obscured Content-Length', upgrade('Content-Length : 5\r\n') + 'hello', 'node', 400],
    ];
    const onlyNode = [];
    for (const [label, bytes, who, expected] of cases) {
      S.logs.length = 0;
      const before = S.up.state.requests.length + S.up.state.upgrades.length;
      const r = await raw(S.port, bytes, { ca, wait: 1200 });
      const status = /^HTTP\/1\.[01] (\d{3})/.exec(r.text)?.[1] ?? 'closed';
      const proxyLine = S.logs.find((l) => / \d{3} refused$/.test(l));
      const parserLine = S.logs.find((l) => /^request refused by the HTTP parser/.test(l));
      const reached = S.up.state.requests.length + S.up.state.upgrades.length - before;
      // 'proxy': a request parsed and the proxy's log line says it refused it (Node may then also complain about leftover bytes of the
      // same connection, which it never delivers). 'node': the parser refused before any request existed. 'node-server': Node's server
      // answered by itself (a missing Host). 'none': the connection was just closed.
      const why = who === 'proxy' ? Boolean(proxyLine?.endsWith(` ${expected} refused`))
        : who === 'node' ? Boolean(parserLine?.includes(` ${expected} `)) && !proxyLine : !proxyLine && !parserLine;
      if (who !== 'proxy') onlyNode.push(label);
      check(`${label}: ${status}, refused by ${who === 'proxy' ? 'the proxy\'s own check' : who === 'node' ? 'Node\'s parser' : 'Node\'s server'}, nothing reached the dashboard`,
        reached === 0 && String(status) === String(expected) && why, { status, reached, proxyLine, parserLine });
    }
    info(`defended at the wire by Node's parser alone (no proxy log line): ${onlyNode.join('; ')}`);
    const sane = await S.get('/echo');
    check('the proxy still serves normal requests after all of that', sane.status === 200);

    // The same defences, called directly: what requestRefusal() says about requests Node would have to let through.
    const fake = ({ method = 'GET', url = '/echo', headers = [['Host', 'a']] } = {}) => {
      const map = {};
      for (const [k, v] of headers) { const key2 = k.toLowerCase(); if (!(key2 in map) || key2 === 'cookie') map[key2] = key2 in map ? `${map[key2]}; ${v}` : v; else if (key2 !== 'host') map[key2] = `${map[key2]}, ${v}`; }
      return { method, url, headers: map, rawHeaders: headers.flat() };
    };
    const H = (...more) => [['Host', 'a'], ...more];
    const direct = [
      ['two Content-Length', fake({ method: 'POST', headers: H(['Content-Length', '4'], ['Content-Length', '40']) }), 400],
      ['two Content-Length (same)', fake({ method: 'POST', headers: H(['Content-Length', '4'], ['Content-Length', '4']) }), 400],
      ['Content-Length with Transfer-Encoding', fake({ method: 'POST', headers: H(['Content-Length', '4'], ['Transfer-Encoding', 'chunked']) }), 400],
      ['Content-Length +4', fake({ method: 'POST', headers: H(['Content-Length', '+4']) }), 400],
      ['Content-Length 4, 4', fake({ method: 'POST', headers: H(['Content-Length', '4, 4']) }), 400],
      ['Content-Length 0x10', fake({ method: 'POST', headers: H(['Content-Length', '0x10']) }), 400],
      ['Transfer-Encoding twice', fake({ method: 'POST', headers: H(['Transfer-Encoding', 'chunked'], ['Transfer-Encoding', 'identity']) }), 400],
      ['Transfer-Encoding: xchunked', fake({ method: 'POST', headers: H(['Transfer-Encoding', 'xchunked']) }), 501],
      ['Transfer-Encoding: chunked, identity', fake({ method: 'POST', headers: H(['Transfer-Encoding', 'chunked, identity']) }), 501],
      ['Transfer-Encoding with a vertical tab', fake({ method: 'POST', headers: H(['Transfer-Encoding', '\x0bchunked']) }), 400],
      ['folded value (CRLF inside)', fake({ headers: H(['X-Folded', 'one\r\n two']) }), 400],
      ['NUL in a value', fake({ headers: H(['X-A', 'b\u0000c']) }), 400],
      ['bare CR in a value', fake({ headers: H(['X-A', 'b\rX-B: c']) }), 400],
      ['header name with a space', fake({ headers: H(['X A', 'b']) }), 400],
      ['header name with a trailing space', fake({ method: 'POST', headers: H(['Transfer-Encoding ', 'chunked']) }), 400],
      ['two Host headers', fake({ headers: [['Host', 'a'], ['Host', 'b']] }), 400],
      ['no Host', fake({ headers: [] }), 400],
      ['Host with user-info', fake({ headers: [['Host', 'evil.com@x']] }), 400],
      ['absolute-form target', fake({ url: 'http://evil.example/echo' }), 400],
      ['asterisk target', fake({ method: 'OPTIONS', url: '*' }), 400],
      ['space in the target', fake({ url: '/a b' }), 400],
      ['non-ASCII target', fake({ url: '/café' }), 400],
      ['100 headers (Node would have dropped some)', fake({ headers: H(...Array.from({ length: 99 }, (_, i) => [`X-${i}`, 'v'])) }), 431],
      ['99 headers is fine', fake({ headers: H(...Array.from({ length: 98 }, (_, i) => [`X-${i}`, 'v'])) }), 0],
      ['an ordinary GET', fake(), 0],
      ['an ordinary POST with Content-Length', fake({ method: 'POST', headers: H(['Content-Length', '4']) }), 0],
      ['an ordinary chunked POST', fake({ method: 'POST', headers: H(['Transfer-Encoding', 'Chunked']) }), 0],
    ];
    for (const [label, req, expected] of direct) check(`requestRefusal on its own: ${label} -> ${expected || 'allowed'}`, requestRefusal(req) === expected, requestRefusal(req));
    const ws = (headers, method = 'GET') => fake({ method, url: '/ws', headers: H(['Upgrade', 'websocket'], ['Connection', 'Upgrade'], ['Sec-WebSocket-Key', key], ['Sec-WebSocket-Version', '13'], ...headers) });
    const wsDirect = [
      ['a valid handshake', ws([]), 0], ['with Content-Length: 0', ws([['Content-Length', '0']]), 0],
      ['with a body', ws([['Content-Length', '5']]), 400], ['with a chunked body', ws([['Transfer-Encoding', 'chunked']]), 400],
      ['a POST', ws([], 'POST'), 400],
      ['Upgrade: h2c', fake({ url: '/ws', headers: H(['Upgrade', 'h2c'], ['Connection', 'Upgrade'], ['Sec-WebSocket-Key', key], ['Sec-WebSocket-Version', '13']) }), 400],
      ['no Connection: Upgrade', fake({ url: '/ws', headers: H(['Upgrade', 'websocket'], ['Sec-WebSocket-Key', key], ['Sec-WebSocket-Version', '13']) }), 400],
      ['a short key', fake({ url: '/ws', headers: H(['Upgrade', 'websocket'], ['Connection', 'Upgrade'], ['Sec-WebSocket-Key', 'short'], ['Sec-WebSocket-Version', '13']) }), 400],
      ['version 8', fake({ url: '/ws', headers: H(['Upgrade', 'websocket'], ['Connection', 'Upgrade'], ['Sec-WebSocket-Key', key], ['Sec-WebSocket-Version', '8']) }), 400],
    ];
    for (const [label, req, expected] of wsDirect) check(`requestRefusal (upgrade) on its own: ${label} -> ${expected || 'allowed'}`, requestRefusal(req, { upgrade: true }) === expected, requestRefusal(req, { upgrade: true }));
  }
  {
    const before = up.state.requests.length;
    const body = 'GET /smuggled HTTP/1.1\r\nHost: a\r\n\r\n';
    const r = await raw(port, `POST /echo HTTP/1.1\r\nHost: a\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n${body}`, { ca });
    const seen = up.state.requests.slice(before);
    check('a request hidden inside a body stays a body: the dashboard sees one POST', seen.length === 1 && seen[0].method === 'POST' && /^HTTP\/1.1 200/.test(r.text), seen.map((x) => `${x.method} ${x.url}`));
    const pipelined = await raw(port, 'GET /echo?one HTTP/1.1\r\nHost: a\r\n\r\nGET /echo?two HTTP/1.1\r\nHost: a\r\nConnection: close\r\n\r\n', { ca });
    const answers = (pipelined.text.match(/^HTTP\/1\.1 200/gm) || []).length;
    check('honestly pipelined requests are each re-serialised and answered in order', answers === 2, pipelined.text.slice(0, 200));
    const noConnection = await raw(port, `GET /ws HTTP/1.1\r\nHost: ${HOST_NAME}\r\nUpgrade: websocket\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\nConnection: close\r\n\r\n`, { ca, wait: 800 });
    const plain = up.state.requests.slice(before + 3);
    check('an Upgrade header without Connection: Upgrade is no upgrade: a plain GET, the Upgrade header dropped', /^HTTP\/1\.1 404/.test(noConnection.text) && plain.length === 1 && !('upgrade' in plain[0].headers), { text: noConnection.text.slice(0, 40), plain: plain.map((x) => x.headers) });
    const ok = await raw(port, `GET /ws HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\nContent-Length: 0\r\n\r\n`, { ca, wait: 800 });
    check('a well-formed upgrade still gets its 101 (Content-Length: 0 is harmless)', /^HTTP\/1\.1 101/.test(ok.text), ok.text.slice(0, 60));
    check('and nothing is left open', await settled(proxy, up));
  }

  // ---------------------------------------------------------------------------------- caps
  section('connection caps: per client and overall');
  {
    const C = await rig({ maxPerClient: 3, maxConnections: 100 });
    const open = async () => new Promise((resolve) => {
      const s = tls.connect({ host: '127.0.0.1', port: C.port, ca }, () => resolve(s));
      s.on('error', () => resolve(null));
      s.on('close', () => resolve(null));
    });
    const held = [await open(), await open(), await open()];
    check('three connections from one client are served', held.every(Boolean));
    const fourth = await open();
    check('the fourth from the same client is dropped before the handshake completes', fourth === null && C.proxy.stats.refused >= 1, { refused: C.proxy.stats.refused });
    held[0].destroy();
    await waitFor(() => C.proxy.stats.clientOpen === 2, { timeout: 2000 });
    const again = await open();
    check('closing one frees a slot', again !== null);
    const r = await C.get('/echo').catch((e) => e);
    check('a request over a fourth connection is refused while all slots are taken', r instanceof Error);
    for (const s of [...held.slice(1), again]) s?.destroy();
    check('slots are released as connections close', await settled(C.proxy, C.up));
    const ws1 = await openWs(C.port); const ws2 = await openWs(C.port); const ws3 = await openWs(C.port);
    const ws4 = await openWs(C.port).catch((e) => e);
    check('open WebSockets hold their slots', ws4 instanceof Error);
    ws1.close(); await closed(ws1);
    await waitFor(() => C.proxy.stats.clientOpen === 2, { timeout: 2000 });
    const ws5 = await openWs(C.port).catch((e) => e);
    check('and give them back when they close', !(ws5 instanceof Error));
    for (const ws of [ws2, ws3, ws5]) ws.terminate?.();
    await settled(C.proxy, C.up);
  }
  {
    const G = await rig({ maxConnections: 4, maxPerClient: 100 });
    const open = () => new Promise((resolve) => {
      const s = tls.connect({ host: '127.0.0.1', port: G.port, ca }, () => resolve(s));
      s.on('error', () => resolve(null));
      s.on('close', () => resolve(null));
    });
    const held = await Promise.all([open(), open(), open(), open()]);
    const extra = await open();
    check('the overall cap refuses connection number five', held.every(Boolean) && extra === null);
    for (const s of held) s?.destroy();
    check('and recovers when they go', await settled(G.proxy, G.up) && (await G.get('/echo')).status === 200);
  }
  {
    const F = await rig({ handshakeTimeoutMs: 400, headerTimeoutMs: 400, requestTimeoutMs: 800, maxPerClient: 1000, maxConnections: 1000 });
    const idle = Array.from({ length: 40 }, () => { const s = net.connect(F.port, '127.0.0.1'); s.on('error', noop); return s; });
    const slow = tls.connect({ host: '127.0.0.1', port: F.port, ca }, () => slow.write('GET /echo HTTP/1.1\r\nHost: a\r\nX-Slow: '));
    slow.on('error', noop);
    const slowClosed = new Promise((resolve) => { let text = ''; slow.on('data', (d) => { text += d; }); slow.on('close', () => resolve(text)); });
    check('half-open TCP connections and a stalled TLS handshake do not hold slots for ever', await waitFor(() => F.proxy.stats.clientOpen <= 1, { timeout: 4000 }), { open: F.proxy.stats.clientOpen });
    const text = await Promise.race([slowClosed, sleep(4000).then(() => 'still open')]);
    check('a slow-loris client that never finishes its headers is closed (408)', text !== 'still open', text.slice(0, 60));
    for (const s of idle) s.destroy();
    check('everything is released', await settled(F.proxy, F.up));
  }

  // ---------------------------------------------------------------------------------- login check
  section('fails closed when the dashboard has no login (Hermes bound to loopback puts the session token in GET /)');
  {
    check('what counts as "login is off": 200, or the token marker in any answer', dashboardLoginIsOff(200, '') && dashboardLoginIsOff(404, 'x __HERMES_SESSION_TOKEN__') && dashboardLoginIsOff(302, '__HERMES_SESSION_TOKEN__')
      && !dashboardLoginIsOff(302, '') && !dashboardLoginIsOff(401, 'unauthenticated') && !dashboardLoginIsOff(404, '') && !dashboardLoginIsOff(500, ''));
    const upO = await startUpstream();
    upO.state.rootMode = 'open';
    const O = await rig({ upstream: upO, loginCheckMs: 150 });
    check('started against a dashboard with no login: the front knows before the first visitor', O.proxy.loginState === 'open', O.proxy.loginState);
    const page = await O.get('/');
    check('GET / (which would carry the session token) is a plain 503 with the agreed words, and no token', page.status === 503 && page.body.toString() === 'Sign-in is turned off on this dashboard, so this address is closed.\n'
      && /^text\/plain/.test(page.headers['content-type']) && !page.body.toString().includes('fake-token'), { status: page.status, body: page.body.toString() });
    const post = await O.get('/api/anything', { method: 'POST', body: 'x', headers: { cookie: 'hermes_session_at=abc' } });
    check('every other request is refused the same way, cookie or not', post.status === 503 && (await O.get('/echo')).status === 503);
    const ws = await openWs(O.port).catch((e) => e);
    check('a WebSocket upgrade is refused the same way', ws.status === 503 && ws.body === 'Sign-in is turned off on this dashboard, so this address is closed.\n', ws.message);
    await sleep(500); // several periodic checks
    check('the dashboard saw nothing but the front\'s own anonymous look at "/": no visitor request, no cookie, no credential', upO.state.requests.length === 0 && upO.state.upgrades.length === 0
      && upO.state.probes.length >= 3 && upO.state.probes.every((p) => p.url === '/' && !p.headers.cookie && !p.headers.authorization && p.headers.host === `127.0.0.1:${upO.port}`), { visitors: upO.state.requests.length, probes: upO.state.probes.length });
    check('it logs the closure once, however many requests and checks follow', O.logs.filter((l) => /sign-in is turned off/.test(l)).length === 1, O.logs);
    upO.state.rootMode = 'open-plain'; // 200 without the marker is still "no login"
    await sleep(400);
    check('a 200 without the marker is closed too', O.proxy.loginState === 'open' && (await O.get('/echo')).status === 503);
    upO.state.rootMode = 'gated';
    check('the moment the dashboard asks for a login again (302), the next check reopens the front', Boolean(await waitFor(() => O.proxy.loginState === 'gated', { timeout: 2000 })) && (await O.get('/echo')).status === 200);
    check('and it says so once', O.logs.filter((l) => /sign-in is back on/.test(l)).length === 1, O.logs);
    upO.state.rootMode = 'marker-404';
    check('the token marker in an answer that is not even a 200 closes it again', Boolean(await waitFor(() => O.proxy.loginState === 'open', { timeout: 2000 })) && (await O.get('/echo')).status === 503);
    check('a closed front leaves no socket open', await settled(O.proxy, upO));

    const upD = await startUpstream();
    upD.state.rootMode = 'open';
    const D = await rig({ upstream: upD, loginCheckMs: 0 });
    upD.state.rootMode = 'gated';
    await sleep(2300);
    check('with no periodic check, a closed front looks again on demand (at most every 2 s) and reopens', (await D.get('/echo')).status === 200 && D.proxy.loginState === 'gated');
    const deadPort = await freePort();
    const U = await rig({ upstream: { port: deadPort, state: { sockets: new Set() } } });
    check('an unreachable dashboard stays a 502, not the 503 "sign-in is off"', (await U.get('/')).status === 502 && U.proxy.loginState === 'down');
    const revived = await startUpstream(deadPort);
    revived.state.rootMode = 'open';
    const closedAgain = await U.get('/echo');
    check('and when it comes back with no login the very next request already finds it closed', closedAgain.status === 503, closedAgain.status);
    const upG = await startUpstream();
    const G = await rig({ upstream: upG, loginCheckMs: 0 });
    check('a gated dashboard that dies and returns without a login is caught on the next request after the 502', (await G.get('/echo')).status === 200);
    await upG.close();
    check('(it dies: 502)', (await G.get('/echo')).status === 502);
    const upG2 = await startUpstream(upG.port);
    upG2.state.rootMode = 'open';
    check('(it returns with its login off: 503, not forwarded)', (await G.get('/echo')).status === 503);
    await upG2.close();
  }

  // ---------------------------------------------------------------------------------- pipelining, descriptors
  section('pipelining: one request in flight per connection, and a real low ulimit -n survives a flood');
  {
    const P = await rig({ parserLogMs: 0 });
    const t0 = Date.now();
    const five = await raw(P.port, Array.from({ length: 5 }, (_, i) => `GET /slow?${i} HTTP/1.1\r\nHost: a\r\n${i === 4 ? 'Connection: close\r\n' : ''}\r\n`).join(''), { ca, wait: 5000 });
    check('five pipelined requests are all answered, in order', (five.text.match(/^HTTP\/1\.1 200/gm) || []).length === 5, five.text.slice(0, 200));
    check('the dashboard never had more than one of them at a time', P.up.state.peakInFlight === 1 && Date.now() - t0 >= 5 * 110, { peak: P.up.state.peakInFlight, ms: Date.now() - t0 });
    P.logs.length = 0;
    const forty = await raw(P.port, 'GET /slow HTTP/1.1\r\nHost: a\r\n\r\n'.repeat(40), { ca, wait: 3000 });
    check('more than 16 waiting behind one request: the connection is dropped, and the dashboard saw at most one', forty.why === 'closed' && P.proxy.stats.pipelineDrops === 1 && P.up.state.peakInFlight === 1
      && P.logs.includes('connection dropped: too many pipelined requests'), { why: forty.why, drops: P.proxy.stats.pipelineDrops, peak: P.up.state.peakInFlight });
    const behind = await raw(P.port, `GET /slow HTTP/1.1\r\nHost: a\r\n\r\nGET /ws HTTP/1.1\r\nHost: a\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n`, { ca, wait: 1500 });
    check('a WebSocket handshake behind a pipelined request is refused (400) and never reaches the dashboard', /^HTTP\/1\.1 400/m.test(behind.text) && P.up.state.upgrades.length === 0, behind.text.slice(0, 120));
    check('and everything is released', await settled(P.proxy, P.up));
  }
  {
    const lim = await new Promise((resolve) => { const c = spawn('sh', ['-c', 'ulimit -n 160 && ulimit -n'], { stdio: ['ignore', 'pipe', 'ignore'] }); let t = ''; c.stdout.on('data', (d) => { t += d; }); c.on('close', () => resolve(t.trim())); });
    const U = await startUpstream();
    const listenPort = await freePort();
    const env = { PATH: process.env.PATH, ...base, HDT_LISTEN_PORT: String(listenPort), HDT_UPSTREAM_PORT: String(U.port), HDT_MAX_UPSTREAM: '1000', HDT_MAX_CONNECTIONS_PER_CLIENT: '200', HDT_LOGIN_CHECK_MS: '0' };
    const child = spawn('sh', ['-c', `ulimit -n 160 && exec "${process.execPath}" "${PROXY_FILE}"`], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    cleanups.push(() => child.kill('SIGKILL'));
    check('the proxy runs under ulimit -n 160 (a real limit, not the 2048 of the unit)', lim === '160' && await waitFor(() => /listening/.test(out), { timeout: 5000 }), { lim, out });
    const request1 = `GET /hold HTTP/1.1\r\nHost: 127.0.0.1:${listenPort}\r\n\r\n`;
    const single = await raw(listenPort, request1.repeat(4000), { ca, wait: 4000 });
    check('4000 pipelined requests on ONE connection: it is dropped and the dashboard saw at most a couple of sockets', ['closed', 'error'].includes(single.why) && U.state.peakSockets <= 3 && !/EMFILE/.test(out), { why: single.why, peak: U.state.peakSockets, out });
    const flooders = Array.from({ length: 40 }, () => { const s = tls.connect({ host: '127.0.0.1', port: listenPort, ca }, () => s.write(request1.repeat(8))); s.on('error', noop); return s; });
    await waitFor(() => U.state.held.length >= 40, { timeout: 5000 });
    const during = await request(listenPort, { path: '/echo', ca, timeout: 5000 }).catch((e) => e);
    check('while 40 connections each hold 8 pipelined requests, a second client is still served', during.status === 200, during.message);
    check('the dashboard saw one socket per flooding connection, never more (peak <= 45 of the 320 requests sent)', U.state.peakSockets <= 45 && U.state.peakSockets >= 40, { peak: U.state.peakSockets, held: U.state.held.length });
    check('no descriptor exhaustion (no EMFILE), and the proxy is still the same process', !/EMFILE|listener error/.test(out) && child.exitCode === null, out);
    for (const s of flooders) s.destroy();
    check('when the flooders leave, every socket to the dashboard closes', Boolean(await waitFor(() => U.state.sockets.size === 0, { timeout: 4000 })), U.state.sockets.size);
    child.kill('SIGTERM');
  }
  {
    const C = await rig({ maxUpstream: 3 });
    const open = () => new Promise((resolve) => {
      const s = tls.connect({ host: '127.0.0.1', port: C.port, ca }, () => s.write('GET /hold HTTP/1.1\r\nHost: a\r\n\r\n'));
      let text = '';
      s.on('data', (d) => { text += d.toString('latin1'); });
      s.on('error', noop);
      resolve({ s, text: () => text });
    });
    const five = [await open(), await open(), await open(), await open(), await open()];
    await waitFor(() => C.proxy.stats.upstreamRefused >= 2, { timeout: 3000 });
    await sleep(100);
    check('a global cap of 3 sockets to the dashboard: three requests go through, the other two get 503 at once (Retry-After set)', C.up.state.held.length === 3 && five.filter((f) => /^HTTP\/1\.1 503/.test(f.text())).length === 2
      && /retry-after: 2/i.test(five.find((f) => f.text()).text()), { held: C.up.state.held.length, texts: five.map((f) => f.text().slice(0, 15)) });
    check('the refusal opened no socket (the dashboard saw exactly three) and was counted', C.up.state.peakSockets <= 4 && C.proxy.stats.upstreamRefused === 2, { peak: C.up.state.peakSockets });
    for (const f of five) f.s.destroy();
    check('slots come back when clients leave', Boolean(await waitFor(() => C.proxy.stats.upstreamSlots === 0, { timeout: 3000 })) && (await C.get('/echo')).status === 200);
    const W = await rig({ maxUpstream: 1 });
    const w1 = await openWs(W.port);
    const w2 = await openWs(W.port).catch((e) => e);
    check('an open WebSocket holds its socket to the dashboard; a second upgrade over the cap gets 503', w2.status === 503, w2.message);
    w1.close(); await closed(w1);
    await waitFor(() => W.proxy.stats.upstreamSlots === 0, { timeout: 3000 });
    const w3 = await openWs(W.port).catch((e) => e);
    check('and the slot is back once it closes', !(w3 instanceof Error));
    w3.terminate?.();
  }

  // ---------------------------------------------------------------------------------- bare session cookies
  section('bare session cookies are stripped; the __Host- ones and everything else pass');
  {
    const seen = async (cookie) => bodyOf(await A.get('/echo', { headers: cookie === undefined ? {} : { cookie } })).headers.cookie;
    check('hermes_session_at and hermes_session_rt alone: no Cookie header arrives at all', (await seen('hermes_session_at=A; hermes_session_rt=R')) === undefined);
    check('a __Host- session beside a bare one: only the __Host- one (and the rest) arrive', (await seen('__Host-hermes_session_at=B; hermes_session_at=A; theme=dark')) === '__Host-hermes_session_at=B; theme=dark');
    check('a header with no session cookie is forwarded byte for byte', (await seen('a=1;b=2')) === 'a=1;b=2');
    const others = 'x=1; hermes_session_provider=p; hermes_session_pkce=k; hermes_sso_attempt=1; __Secure-hermes_session_rt=S; __Host-hermes_session_rt=T';
    check('the provider, PKCE and SSO cookies and every prefixed variant are untouched', (await seen(others)) === others);
    const lookalikes = 'xhermes_session_at=1; hermes_session_at2=2; Hermes_Session_At=3; hermes_session_atx=4';
    check('names that merely resemble them are untouched (exact, case-sensitive match)', (await seen(lookalikes)) === lookalikes);
    check('odd spacing and a value containing "=" are handled', (await seen('  hermes_session_at=A=B ;  k=v ;hermes_session_rt=')) === 'k=v');
    check('stripBareSessionCookies on its own', stripBareSessionCookies('hermes_session_at=A') === '' && stripBareSessionCookies('k=v') === 'k=v' && stripBareSessionCookies('hermes_session_rt=R; k=v') === 'k=v');
    const ws = await openWs(port, '/ws', { headers: { cookie: 'hermes_session_at=A; __Host-hermes_session_at=B; k=v' } });
    ws.send('INFO');
    const [info1] = await nextMessage(ws);
    check('the same on a WebSocket upgrade', JSON.parse(info1).headers.cookie === '__Host-hermes_session_at=B; k=v', JSON.parse(info1).headers.cookie);
    ws.close();
  }

  // ---------------------------------------------------------------------------------- Origin
  section('Origin: WebSocket upgrades and state-changing requests need none, https://<Host>, or an allowed origin');
  {
    const ext = 'chrome-extension://ioohpagdjalmcbkcmmbnbdjfokmjaodl';
    const own = `https://127.0.0.1:${port}`;
    const verdicts = [
      [undefined, true], [own, true], [own.toUpperCase().replace('HTTPS', 'https'), true], [ext, true], ['https://owenisas-nucbox-evo-x2.local:9131', false], ['chrome-extension://otherextensionid', false],
      ['https://evil.example', false], [`http://127.0.0.1:${port}`, false], ['null', false], ['file://', false], [`${own}.evil.example`, false], [`https://evil.example@127.0.0.1:${port}`, false],
      [`${own} https://evil.example`, false], [`${own}/`, false],
    ];
    for (const [origin, allowed] of verdicts) {
      const label = origin === undefined ? '(no Origin)' : origin;
      const before = up.state.requests.length;
      const r = await A.get('/echo', { method: 'POST', body: 'x', headers: origin === undefined ? {} : { origin } });
      check(`POST with Origin ${label}: ${allowed ? 'allowed' : '403, never forwarded'}`, allowed ? r.status === 200 : r.status === 403 && up.state.requests.length === before, r.status);
    }
    const empty = await raw(port, `POST /echo HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nOrigin: \r\nContent-Length: 0\r\nConnection: close\r\n\r\n`, { ca });
    check('an empty Origin header is not "no Origin": 403', /^HTTP\/1\.1 403/.test(empty.text), empty.text.slice(0, 30));
    for (const method of ['PUT', 'PATCH', 'DELETE']) {
      const before = up.state.requests.length;
      const r = await A.get('/echo', { method, body: 'x', headers: { origin: 'https://evil.example' } });
      check(`${method} from another site: 403`, r.status === 403 && up.state.requests.length === before);
    }
    for (const method of ['GET', 'HEAD', 'OPTIONS']) {
      const r = await A.get('/echo', { method, headers: { origin: 'https://evil.example' } });
      check(`${method} is a read: its Origin is not checked (the dashboard decides)`, r.status === 200);
    }
    for (const [origin, allowed] of [[undefined, true], [own, true], [ext, true], ['https://evil.example', false], ['chrome-extension://otherextensionid', false], [`http://127.0.0.1:${port}`, false], ['null', false]]) {
      const before = up.state.upgrades.length;
      const result = await openWs(port, '/ws', { options: origin === undefined ? {} : { origin } }).catch((e) => e);
      check(`WebSocket upgrade with Origin ${origin ?? '(none)'}: ${allowed ? 'opens' : '403, never forwarded'}`,
        allowed ? !(result instanceof Error) : result.status === 403 && up.state.upgrades.length === before, result.message);
      if (!(result instanceof Error)) result.terminate();
    }
    check('refusals are logged as "refused" with the status, nothing else', A.logs.some((l) => l === 'POST /echo 403 refused') && A.logs.some((l) => l === 'GET /ws 403 refused'));
    const O = await rig({ allowedOrigins: ['https://dash.example', 'chrome-extension://abc'] });
    const okOrigin = await O.get('/echo', { method: 'POST', body: 'x', headers: { origin: 'https://dash.example' } });
    const defaultGone = await O.get('/echo', { method: 'POST', body: 'x', headers: { origin: ext } });
    check('HDT_ALLOWED_ORIGINS replaces the default list: the listed origins pass, the extension id no longer does', okOrigin.status === 200 && defaultGone.status === 403, [okOrigin.status, defaultGone.status]);
    check('configFromEnv: default is exactly the fork\'s extension id; an override replaces it; empty means none; junk is refused',
      JSON.stringify(configFromEnv(base).allowedOrigins) === JSON.stringify(DEFAULT_ALLOWED_ORIGINS) && DEFAULT_ALLOWED_ORIGINS.join() === ext
      && configFromEnv({ ...base, HDT_ALLOWED_ORIGINS: 'https://a.example:9131, chrome-extension://X' }).allowedOrigins.join() === 'https://a.example:9131,chrome-extension://x'
      && configFromEnv({ ...base, HDT_ALLOWED_ORIGINS: '' }).allowedOrigins.length === 0
      && (() => { try { configFromEnv({ ...base, HDT_ALLOWED_ORIGINS: '*' }); return false; } catch (e) { return e instanceof ConfigError; } })()
      && (() => { try { configFromEnv({ ...base, HDT_ALLOWED_ORIGINS: 'https://a.example/path' }); return false; } catch (e) { return e instanceof ConfigError; } })());
    check('originAllowed on its own', originAllowed(undefined, 'h', []) && originAllowed('https://H', 'h', []) && !originAllowed('http://h', 'h', []) && !originAllowed('null', 'h', []) && originAllowed('x://y', 'h', ['x://y']));
    const c = configFromEnv(base);
    check('new settings and their defaults: 200 upstream sockets, login re-check every 30 s', c.maxUpstream === 200 && c.loginCheckMs === 30000 && configFromEnv({ ...base, HDT_MAX_UPSTREAM: '5', HDT_LOGIN_CHECK_MS: '0' }).maxUpstream === 5);
  }

  // ---------------------------------------------------------------------------------- logging
  section('logging: method, path without query, status only');
  {
    const L = await rig();
    const secrets = ['SEKRETCOOKIE', 'SEKRETBEARER', 'SEKRETQUERY', 'SEKRETBODY', 'SEKRETTICKET'];
    await L.get(`/echo?token=${secrets[2]}&password=${secrets[2]}`, { method: 'POST', body: secrets[3], headers: { cookie: `s=${secrets[0]}`, authorization: `Bearer ${secrets[1]}` } });
    await L.get(`/cookie-status?code=401&x=${secrets[2]}`);
    await raw(L.port, `GET /echo?x=${secrets[2]} HTTP/1.1\r\nHost: a\r\nX-A: b\rc\r\n\r\n`, { ca });
    await raw(L.port, `GET http://user:${secrets[4]}@evil.example/p?q=${secrets[2]} HTTP/1.1\r\nHost: a\r\n\r\n`, { ca });
    const ws = await openWs(L.port, `/ws?ticket=${secrets[4]}`, { protocols: ['hermes-gateway-v1', `hermes-gateway-ticket.${secrets[4]}`], headers: { cookie: `s=${secrets[0]}` } });
    ws.close(); await closed(ws);
    const everything = L.logs.join('\n');
    check('no cookie, authorization, query, ticket or body in any log line', secrets.every((s) => !everything.includes(s)), L.logs);
    check('request lines are METHOD /path STATUS (optionally "refused")', L.logs.filter((l) => !/listening/.test(l)).every((l) => /^[A-Z]+ (\/[^\s?#]*|\(not an origin-form target\)) \d{3}( refused)?$/.test(l) || /^request refused by the HTTP parser \d{3} \([A-Z0-9_?]+\)$/.test(l)), L.logs);
    check('the log has the lines it should', L.logs.includes('POST /echo 200') && L.logs.includes('GET /cookie-status 401') && L.logs.includes('GET /ws 101'), L.logs);
  }

  // ---------------------------------------------------------------------------------- final accounting
  section('accounting');
  check('the main proxy has no open client or dashboard sockets and no watchers left', await settled(proxy, up, 5000), { ...proxy.stats });
  await proxy.close();
  check('close() leaves nothing listening', await new Promise((resolve) => { const s = tls.connect({ host: '127.0.0.1', port, ca }, () => { s.destroy(); resolve(false); }); s.on('error', () => resolve(true)); }));
}

try {
  await main();
} catch (error) {
  failures += 1;
  console.log(`  FAIL  selftest crashed: ${error.stack}`);
} finally {
  await cleanup();
  console.log(`\n${failures ? 'FAILED' : 'PASSED'}: ${passed} passed, ${failures} failed`);
  process.exit(failures ? 1 : 0);
}
