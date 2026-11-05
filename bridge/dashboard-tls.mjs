#!/usr/bin/env node
/**
 * HTTPS front for one Hermes dashboard: a TLS-terminating reverse proxy with no dependencies.
 *
 * Why it exists. A Hermes dashboard listens on plain HTTP on the LAN, and a dashboard login is
 * operator-level for that person. This proxy sits in front of it on another port, with the
 * per-guest private-CA certificate the guest already trusts, so that
 *   - the session cookies are never on the wire in clear text,
 *   - a device that answers for the .local name cannot serve a fake login (it has no key the CA
 *     vouches for), and
 *   - every Set-Cookie carries `Secure`, so a plain-HTTP server on another port of the same host
 *     (cookies are not scoped by port) never receives the cookie.
 * The dashboard itself is untouched and keeps its plain port for Hermes Desktop.
 *
 * What it does to traffic, and nothing else:
 *   - Every method, request and response bodies streamed (never buffered), WebSocket upgrades
 *     (/api/ws JSON-RPC, /api/pty) as a raw byte pipe after one validated handshake.
 *   - Requests are re-serialised from Node's parsed headers: hop-by-hop headers (and everything
 *     named in `Connection`) are dropped, framing headers are rebuilt by Node, a request that
 *     is ambiguous (two Content-Length, Content-Length with Transfer-Encoding, an unknown
 *     transfer coding, a folded or control-character header, an Upgrade with a body, a second
 *     request hidden behind an Upgrade) is refused and never reaches the dashboard.
 *   - Forwarding headers from the client are deleted; X-Forwarded-For (the real peer) and
 *     X-Forwarded-Proto: https are added. uvicorn trusts them from 127.0.0.1. Host is kept as sent.
 *   - `Secure` is added to every Set-Cookie exactly once; an http:// Location that points at the
 *     same host (this front's port or the dashboard's own port) becomes https:// on the front.
 *   - The BARE session cookies (hermes_session_at, hermes_session_rt) are removed from requests, so only the
 *     __Host- ones Hermes sets over https reach it. A session sniffed from the plain port, or planted by a
 *     plain-HTTP server on the same host name, authenticates nothing here. Every other cookie is untouched.
 *   - WebSocket upgrades and state-changing requests (anything but GET, HEAD, OPTIONS) need an allowed Origin:
 *     none, https://<the Host header>, or one of HDT_ALLOWED_ORIGINS. Anything else is a 403.
 *   - One request in flight per client connection (pipelined ones wait; more than 16 waiting drops the
 *     connection), a cap on sockets to the dashboard (503 when full), and a plain 502 when it is down.
 *   - Fails closed when the dashboard has no login. At start and every 30 s (and on demand while it is closed or
 *     down) it asks the dashboard for "/" without a session. A gated Hermes redirects to /login; one with its
 *     login off (bound to loopback) answers 200 and puts the session token in the page. While that is so
 *     nothing is forwarded: a plain 503 for everyone.
 * It logs method, path without the query, and status. Never a cookie, header, query or body.
 *
 * Config (environment, like the bridge). Anything wrong exits with status 78 (EX_CONFIG) and the
 * unit does not restart on it:
 *   HDT_LISTEN_HOST      comma list of IP literals to bind (default 127.0.0.1); wildcard needs HDT_ALLOW_WILDCARD=1
 *   HDT_LISTEN_PORT      port of the HTTPS front
 *   HDT_UPSTREAM_HOST    must be loopback: 127.0.0.0/8, ::1 or "localhost" (default 127.0.0.1)
 *   HDT_UPSTREAM_PORT    the dashboard's plain port
 *   HDT_TLS_CERT / HDT_TLS_KEY   PEM files; refuses to start without both
 *   HDT_MAX_CONNECTIONS (256), HDT_MAX_CONNECTIONS_PER_CLIENT (64), HDT_MAX_UPSTREAM (200 sockets to the dashboard)
 *   HDT_ALLOWED_ORIGINS  comma list of origins allowed besides none and https://<Host>
 *                        (default chrome-extension://ioohpagdjalmcbkcmmbnbdjfokmjaodl, the fork's id)
 *   HDT_LOGIN_CHECK_MS (30000)   how often to re-check that the dashboard asks for a login; 0 = at start and on demand only
 *   HDT_IDLE_MS (300000)        no byte either way on a plain request for this long: 504 or drop; 0 = off
 *   HDT_WS_IDLE_MS (3600000)     same for an upgraded socket; 0 = off. Hermes' own pings (every 20 s while the
 *                                dashboard binds a non-loopback address) and the client's 15 s heartbeat keep it alive
 *   HDT_UPGRADE_TIMEOUT_MS (30000), HDT_HEADER_TIMEOUT_MS (15000), HDT_REQUEST_TIMEOUT_MS (600000),
 *   HDT_HANDSHAKE_TIMEOUT_MS (10000), HDT_MAX_HEADER_BYTES (16384)
 */
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';
import { pipeline } from 'node:stream';
import { pathToFileURL } from 'node:url';

export const EX_CONFIG = 78;

/** A problem with the operator's settings or files: the unit must not restart on it. */
export class ConfigError extends Error {}

const HOP_BY_HOP = new Set([
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'proxy-connection',
  'te', 'trailer', 'transfer-encoding', 'upgrade',
]);
// Headers a client could use to lie to the dashboard about who or where it is.
const FORWARDING = new Set(['forwarded', 'x-real-ip', 'x-client-ip', 'true-client-ip', 'front-end-https', 'x-url-scheme']);
const HOST_RE = /^(?:[a-z0-9_][a-z0-9_.-]*|\[[0-9a-f:.]+\])(?::\d{1,5})?$/i;
const TARGET_RE = /^\/[\x21-\x7e]*$/;
const CONTROL_RE = /[\x00-\x08\x0a-\x1f\x7f]/;
const WS_KEY_RE = /^[A-Za-z0-9+/]{22}==$/;
const MAX_HEADERS = 100;
const MAX_PIPELINED = 16; // requests waiting behind the one in flight on a single connection
const STATUS_TEXT = http.STATUS_CODES;
const DOWN_PAGE = 'The Hermes dashboard is not answering right now.\nTry again in a minute.\n';
const OPEN_PAGE = 'Sign-in is turned off on this dashboard, so this address is closed.\n';
const BUSY_PAGE = 'The Hermes dashboard is busy right now.\nTry again in a moment.\n';
const TOKEN_MARKER = '__HERMES_SESSION_TOKEN__'; // what a login-less Hermes dashboard writes into its page
const PROBE_AGENT = 'dashboard-tls-login-check';
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
// Hermes (dashboard_auth/cookies.py) reads __Host-<name> first and falls back to the bare name. Over https it sets only __Host-.
const BARE_SESSION_COOKIES = new Set(['hermes_session_at', 'hermes_session_rt']);
export const DEFAULT_ALLOWED_ORIGINS = ['chrome-extension://ioohpagdjalmcbkcmmbnbdjfokmjaodl'];
const ORIGIN_RE = /^[a-z][a-z0-9+.-]*:\/\/[^\s/?#@]+$/i;

// ------------------------------------------------------------------------------------------ config
function number(env, name, fallback, min = 0, max = 2 ** 31 - 1) {
  const raw = env[name];
  if (raw === undefined || raw === '') return fallback;
  if (!/^\d+$/.test(String(raw).trim())) throw new ConfigError(`${name} must be a whole number`);
  const value = Number(raw);
  if (value < min || value > max) throw new ConfigError(`${name} must be between ${min} and ${max}`);
  return value;
}

function port(env, name) {
  const raw = env[name];
  if (raw === undefined || raw === '') throw new ConfigError(`${name} is required`);
  return number(env, name, 0, 1, 65535);
}

export function isLoopbackAddress(host) {
  if (net.isIPv4(host)) return host.startsWith('127.');
  return host === '::1';
}

/** Throws unless `host` is a loopback IP literal; "localhost" becomes 127.0.0.1 so no lookup can redirect it. */
export function loopbackUpstream(host) {
  const text = String(host ?? '').trim().replace(/^\[(.*)\]$/, '$1').toLowerCase();
  if (text === 'localhost') return '127.0.0.1';
  if (!isLoopbackAddress(text)) {
    throw new ConfigError(`upstream host ${JSON.stringify(String(host))} is not loopback; this proxy only fronts a dashboard on 127.0.0.0/8 or ::1`);
  }
  return text;
}

export function configFromEnv(env = process.env) {
  const listenHosts = String(env.HDT_LISTEN_HOST ?? '127.0.0.1').split(',').map((s) => s.trim().replace(/^\[(.*)\]$/, '$1')).filter(Boolean);
  if (!listenHosts.length) throw new ConfigError('HDT_LISTEN_HOST must not be empty');
  for (const host of listenHosts) {
    if (!net.isIP(host)) throw new ConfigError(`HDT_LISTEN_HOST entries must be IP addresses, not ${JSON.stringify(host)}`);
    if ((host === '0.0.0.0' || host === '::') && env.HDT_ALLOW_WILDCARD !== '1') {
      throw new ConfigError('HDT_LISTEN_HOST must name specific addresses; a wildcard needs HDT_ALLOW_WILDCARD=1');
    }
  }
  const listenPort = port(env, 'HDT_LISTEN_PORT');
  const upstreamPort = port(env, 'HDT_UPSTREAM_PORT');
  const upstreamHost = loopbackUpstream(env.HDT_UPSTREAM_HOST ?? '127.0.0.1');
  if (upstreamPort === listenPort) throw new ConfigError('HDT_UPSTREAM_PORT must differ from HDT_LISTEN_PORT');
  if (!env.HDT_TLS_CERT || !env.HDT_TLS_KEY) throw new ConfigError('HDT_TLS_CERT and HDT_TLS_KEY are both required; this proxy never serves plain HTTP');
  const allowedOrigins = env.HDT_ALLOWED_ORIGINS === undefined ? [...DEFAULT_ALLOWED_ORIGINS]
    : String(env.HDT_ALLOWED_ORIGINS).split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  for (const origin of allowedOrigins) {
    if (!ORIGIN_RE.test(origin)) throw new ConfigError(`HDT_ALLOWED_ORIGINS entries must be origins like chrome-extension://<id> or https://host:port, not ${JSON.stringify(origin)}`);
  }
  const config = {
    listenHosts, listenPort, upstreamHost, upstreamPort, allowedOrigins,
    tls: { certFile: env.HDT_TLS_CERT, keyFile: env.HDT_TLS_KEY },
    maxConnections: number(env, 'HDT_MAX_CONNECTIONS', 256, 1),
    maxPerClient: number(env, 'HDT_MAX_CONNECTIONS_PER_CLIENT', 64, 1),
    maxUpstream: number(env, 'HDT_MAX_UPSTREAM', 200, 1),
    loginCheckMs: number(env, 'HDT_LOGIN_CHECK_MS', 30000),
    idleMs: number(env, 'HDT_IDLE_MS', 300000),
    wsIdleMs: number(env, 'HDT_WS_IDLE_MS', 3600000),
    upgradeTimeoutMs: number(env, 'HDT_UPGRADE_TIMEOUT_MS', 30000, 1),
    headerTimeoutMs: number(env, 'HDT_HEADER_TIMEOUT_MS', 15000, 1),
    requestTimeoutMs: number(env, 'HDT_REQUEST_TIMEOUT_MS', 600000, 1),
    handshakeTimeoutMs: number(env, 'HDT_HANDSHAKE_TIMEOUT_MS', 10000, 1),
    maxHeaderBytes: number(env, 'HDT_MAX_HEADER_BYTES', 16384, 1024, 1 << 20),
  };
  return config;
}

function loadTls(spec, handshakeTimeoutMs) {
  let cert;
  let key;
  try {
    cert = typeof spec.cert === 'string' || Buffer.isBuffer(spec.cert) ? spec.cert : fs.readFileSync(spec.certFile);
    key = typeof spec.key === 'string' || Buffer.isBuffer(spec.key) ? spec.key : fs.readFileSync(spec.keyFile);
  } catch (error) {
    throw new ConfigError(`cannot read the TLS certificate or key (${error.code || error.message})`);
  }
  try { tls.createSecureContext({ cert, key }); } // a bad PEM or a key that is not the certificate's fails here, not at the first visitor
  catch (error) { throw new ConfigError(`the TLS certificate and key do not load together (${String(error.message).split('\n')[0]})`); }
  return { cert, key, minVersion: 'TLSv1.2', handshakeTimeout: handshakeTimeoutMs };
}

// ------------------------------------------------------------------------------------------ helpers
const noop = () => {};

function normalizeAddress(address) {
  const text = String(address ?? '').replace(/%.*$/, '');
  return text.startsWith('::ffff:') && net.isIPv4(text.slice(7)) ? text.slice(7) : text;
}

function connectionTokens(value) {
  return new Set(String(value ?? '').toLowerCase().split(',').map((s) => s.trim()).filter(Boolean));
}

/** Add `Secure` to one Set-Cookie line, exactly once; HttpOnly, SameSite and the rest are untouched. */
export function secureCookie(line) {
  const parts = String(line).split(';');
  const attributes = parts.slice(1);
  let secure = 0;
  let bare = 0;
  const others = [];
  for (const attribute of attributes) {
    const name = attribute.split('=')[0].trim().toLowerCase();
    if (name === 'secure') { secure += 1; if (attribute.trim().toLowerCase() === 'secure') bare += 1; } else others.push(attribute);
  }
  if (secure === 1 && bare === 1) return String(line);
  return `${[parts[0], ...others].join(';')}; Secure`;
}

function splitHost(hostHeader) {
  const text = String(hostHeader).trim().toLowerCase();
  const bracket = /^(\[[^\]]+\])(?::(\d+))?$/.exec(text);
  if (bracket) return { hostname: bracket[1], port: bracket[2] === undefined ? null : Number(bracket[2]) };
  const colon = text.lastIndexOf(':');
  if (colon === -1) return { hostname: text, port: null };
  return { hostname: text.slice(0, colon), port: Number(text.slice(colon + 1)) };
}

/**
 * An absolute http:// Location that names the same host as the request (on the port the client used, or
 * on the dashboard's own port) becomes https:// on the address the client used. Anything else is left alone.
 */
export function rewriteLocation(location, requestHost, upstreamPort) {
  if (typeof location !== 'string' || !/^http:\/\//i.test(location) || !HOST_RE.test(String(requestHost ?? ''))) return location;
  const rest = location.slice(7);
  const end = rest.search(/[/?#]/);
  const authority = end === -1 ? rest : rest.slice(0, end);
  const remainder = end === -1 ? '' : rest.slice(end);
  if (!authority || /[@\\\s]/.test(authority) || !HOST_RE.test(authority)) return location;
  const there = splitHost(authority);
  const here = splitHost(requestHost);
  if (there.hostname !== here.hostname) return location;
  const samePort = (there.port === null && here.port === null) || (there.port !== null && there.port === here.port);
  const dashboardPort = there.port === upstreamPort;
  if (!samePort && !dashboardPort) return location;
  return `https://${requestHost}${remainder}`;
}

function safePath(url) {
  const text = String(url ?? '');
  if (!text.startsWith('/')) return '(not an origin-form target)'; // an absolute URL could carry user:password@
  return text.split(/[?#]/)[0].slice(0, 200).replace(/[^\x20-\x7e]/g, '?');
}

/** Response headers for the client: hop-by-hop and Connection-named headers gone, cookies and Location fixed. */
function responseHeaders(proxyRes, requestHost, upstreamPort) {
  const named = connectionTokens(proxyRes.headers.connection);
  const out = {};
  for (const [name, value] of Object.entries(proxyRes.headers)) {
    if (HOP_BY_HOP.has(name) || named.has(name)) continue;
    if (name === 'set-cookie') out[name] = value.map(secureCookie);
    else if (name === 'location') out[name] = rewriteLocation(value, requestHost, upstreamPort);
    else out[name] = value;
  }
  return out;
}

function cleanMessage(code, message) {
  return typeof message === 'string' && /^[\t\x20-\x7e]+$/.test(message) ? message : (STATUS_TEXT[code] || 'Status');
}

const statusMessage = (proxyRes) => cleanMessage(proxyRes.statusCode, proxyRes.statusMessage);
const statusLine = (code, message) => `HTTP/1.1 ${code} ${cleanMessage(code, message)}\r\n`;

function serializeHeaders(headers) {
  let text = '';
  for (const [name, value] of Object.entries(headers)) {
    for (const one of Array.isArray(value) ? value : [value]) text += `${name}: ${one}\r\n`;
  }
  return text;
}

/**
 * The proxy's own refusal of a request (status, 0 = fine). Node's HTTP parser already rejects most of what is in here;
 * this is the second line for whatever it lets through (and the only line for transfer codings, header counts, WebSocket
 * handshake shape and the request target). `req` needs only method, url, headers and rawHeaders, so it can be tested on its own.
 */
export function requestRefusal(req, { upgrade = false } = {}) {
  const raw = req.rawHeaders;
  const seen = { host: 0, 'content-length': 0, 'transfer-encoding': 0 };
  for (let i = 0; i < raw.length; i += 2) {
    const name = raw[i];
    if (CONTROL_RE.test(raw[i + 1]) || CONTROL_RE.test(name) || /\s/.test(name)) return 400; // folded, NUL, bare CR...
    const lower = name.toLowerCase();
    if (lower in seen) seen[lower] += 1;
  }
  // Node silently drops header pairs past maxHeadersCount. A dropped Content-Length would turn the body into a second request.
  if (raw.length >= 2 * MAX_HEADERS) return 431;
  if (seen.host !== 1 || seen['content-length'] > 1 || seen['transfer-encoding'] > 1) return 400;
  if (!HOST_RE.test(req.headers.host)) return 400;
  if (seen['content-length'] && seen['transfer-encoding']) return 400;
  if (seen['content-length'] && !/^\d{1,15}$/.test(req.headers['content-length'])) return 400;
  if (seen['transfer-encoding'] && req.headers['transfer-encoding'].trim().toLowerCase() !== 'chunked') return 501;
  if (!TARGET_RE.test(req.url)) return 400;
  if (upgrade) {
    const { headers } = req;
    if (req.method !== 'GET') return 400;
    if (String(headers.upgrade ?? '').trim().toLowerCase() !== 'websocket' || !connectionTokens(headers.connection).has('upgrade')) return 400;
    if (!WS_KEY_RE.test(String(headers['sec-websocket-key'] ?? '')) || headers['sec-websocket-version'] !== '13') return 400;
    if (seen['transfer-encoding'] || (seen['content-length'] && headers['content-length'] !== '0')) return 400;
  }
  return 0;
}

/** None, https://<this Host>, or one of `allowed` (lower-case origins). A page on another site, `null`, file:// and plain http all fail. */
export function originAllowed(origin, host, allowed) {
  if (origin === undefined) return true;
  const text = String(origin).toLowerCase();
  return text === `https://${String(host ?? '').toLowerCase()}` || allowed.includes(text);
}

/** 403 unless the request may come from this Origin. Reads are not checked; upgrades and writes are. */
export function originRefusal(req, allowed, { upgrade = false } = {}) {
  if (!upgrade && SAFE_METHODS.has(req.method)) return 0;
  return originAllowed(req.headers.origin, req.headers.host, allowed) ? 0 : 403;
}

/** A Cookie header without the bare Hermes session cookies; '' when nothing is left; the original text when nothing was removed. */
export function stripBareSessionCookies(header) {
  const pairs = String(header).split(';');
  const kept = pairs.filter((pair) => !BARE_SESSION_COOKIES.has(pair.split('=')[0].trim()));
  if (kept.length === pairs.length) return String(header);
  return kept.map((pair) => pair.trim()).filter(Boolean).join('; ');
}

/** A Hermes dashboard with its login off answers an anonymous GET / with 200 and writes the session token into the page. */
export function dashboardLoginIsOff(status, body) {
  return status === 200 || String(body ?? '').includes(TOKEN_MARKER);
}

// Activity is "bytes moved on either socket". Polling counters keeps this correct while a slow reader
// pauses one side, which a plain socket timeout would misread as silence.
function watchIdle(getSockets, idleMs, onIdle) {
  if (!idleMs) return noop;
  const total = () => getSockets().reduce((sum, s) => sum + (s ? (s.bytesRead || 0) + (s.bytesWritten || 0) : 0), 0);
  let last = total();
  let since = Date.now();
  const timer = setInterval(() => {
    const now = total();
    if (now !== last) { last = now; since = Date.now(); } else if (Date.now() - since >= idleMs) { clearInterval(timer); onIdle(); }
  }, Math.max(20, Math.min(Math.floor(idleMs / 4), 5000)));
  timer.unref();
  return () => clearInterval(timer);
}

// ------------------------------------------------------------------------------------------ the proxy
/**
 * Start the proxy. `config` is what configFromEnv returns, except that `tls` may carry `cert`/`key`
 * (PEM text) and `log` is a function taking one line. Resolves once every listener is bound.
 */
export async function startProxy(config) {
  const { listenHosts, upstreamPort } = config;
  const maxConnections = config.maxConnections ?? 256;
  const maxPerClient = config.maxPerClient ?? 64;
  const maxUpstream = config.maxUpstream ?? 200;
  const maxPipelined = config.maxPipelined ?? MAX_PIPELINED;
  const loginCheck = config.loginCheck !== false;
  const loginCheckMs = config.loginCheckMs ?? 30000;
  const parserLogMs = config.parserLogMs ?? 1000; // at most one "refused by the HTTP parser" line per this many ms
  const allowedOrigins = (config.allowedOrigins ?? DEFAULT_ALLOWED_ORIGINS).map((o) => String(o).toLowerCase());
  const upstreamHost = loopbackUpstream(config.upstreamHost ?? '127.0.0.1');
  const hostLiteral = upstreamHost.includes(':') ? `[${upstreamHost}]` : upstreamHost;
  if (!config.tls) throw new ConfigError('TLS is required');
  const tlsOptions = loadTls(config.tls, config.handshakeTimeoutMs ?? 10000);
  const idleMs = config.idleMs ?? 300000;
  const wsIdleMs = config.wsIdleMs ?? 3600000;
  const upgradeTimeoutMs = config.upgradeTimeoutMs ?? 30000;
  const headerTimeoutMs = config.headerTimeoutMs ?? 15000;
  const requestTimeoutMs = Math.max(config.requestTimeoutMs ?? 600000, headerTimeoutMs);
  const maxHeaderBytes = config.maxHeaderBytes ?? 16384;
  const log = config.log ?? ((line) => process.stdout.write(`${line}\n`));
  const clients = new Set();
  const upstreams = new Set();
  const perClient = new Map();
  const stoppers = new Set();
  let upstreamSlots = 0; // sockets to the dashboard, open or being opened
  const stats = {
    clientOpen: 0, upstreamOpen: 0, requests: 0, upgrades: 0, refused: 0, pipelineDrops: 0, upstreamRefused: 0,
    get watchers() { return stoppers.size; },
    get upstreamSlots() { return upstreamSlots; },
  };
  let refusedLogged = 0;
  let parserLogged = 0;
  let closing = false;

  const track = (set, socket, counter) => {
    set.add(socket);
    stats[counter] += 1;
    socket.once('close', () => { set.delete(socket); stats[counter] -= 1; });
  };
  const watch = (getSockets, ms, onIdle) => {
    const stop = watchIdle(getSockets, ms, () => { stoppers.delete(stop); onIdle(); });
    stoppers.add(stop);
    return () => { stoppers.delete(stop); stop(); };
  };

  // ---- the dashboard's login: fail closed when it has none
  // A Hermes dashboard bound to loopback turns its login off and writes the session token into GET /. Behind this front
  // that would hand the token to anyone on the LAN, so nothing is forwarded while the dashboard answers like that.
  const gate = { state: loginCheck ? 'unknown' : 'gated', checkedAt: 0, probing: null, request: null, timer: null };

  function probeOnce() {
    return new Promise((resolve) => {
      let settled = false;
      const finish = (value) => { if (!settled) { settled = true; clearTimeout(timer); gate.request = null; resolve(value); } };
      const req = http.request({
        host: upstreamHost, port: upstreamPort, method: 'GET', path: '/', agent: false,
        headers: { host: `${hostLiteral}:${upstreamPort}`, 'x-forwarded-for': '192.0.2.1', 'x-forwarded-proto': 'https', 'user-agent': PROBE_AGENT, accept: 'text/html', connection: 'close' },
      });
      const timer = setTimeout(() => req.destroy(), 3000);
      gate.request = req;
      req.on('response', (res) => {
        const chunks = [];
        let size = 0;
        res.on('data', (chunk) => { if (size < 65536) { chunks.push(chunk); size += chunk.length; } });
        res.on('end', () => finish({ status: res.statusCode, body: Buffer.concat(chunks).toString('latin1') }));
        res.on('error', () => finish({ unreachable: true }));
        res.on('close', () => finish({ unreachable: true })); // only wins if 'end' never came
      });
      req.on('error', () => finish({ unreachable: true }));
      req.end();
    });
  }

  function applyProbe(result) {
    gate.checkedAt = Date.now();
    if (result.unreachable) { gate.state = 'down'; return; }
    if (dashboardLoginIsOff(result.status, result.body)) {
      if (gate.state !== 'open') log('sign-in is turned off on the dashboard: this address answers 503 until it is back on');
      gate.state = 'open';
    } else {
      if (gate.state === 'open') log('sign-in is back on: serving again');
      gate.state = 'gated';
    }
  }

  const probeLogin = () => {
    if (!gate.probing) gate.probing = probeOnce().then(applyProbe).finally(() => { gate.probing = null; });
    return gate.probing;
  };

  /** null: go ahead. Otherwise the refusal to send. A closed or unreachable dashboard is looked at again on demand. */
  async function admit() {
    if (gate.state === 'gated') return null;
    if (gate.state !== 'open' || Date.now() - gate.checkedAt > 2000) await probeLogin();
    if (gate.state === 'gated') return null;
    return gate.state === 'open' ? { status: 503, text: OPEN_PAGE } : { status: 502, text: DOWN_PAGE };
  }

  /** What the dashboard receives: parsed headers only, framing and forwarding rebuilt. */
  function upstreamHeaders(req, { websocket = false } = {}) {
    const named = connectionTokens(req.headers.connection);
    const out = {};
    for (const [name, value] of Object.entries(req.headers)) {
      if (HOP_BY_HOP.has(name) || named.has(name) || name === 'expect') continue;
      if (name.startsWith('x-forwarded-') || FORWARDING.has(name)) continue;
      if (name === 'cookie') { const kept = stripBareSessionCookies(value); if (kept) out.cookie = kept; continue; }
      out[name] = value;
    }
    out['x-forwarded-for'] = normalizeAddress(req.socket.remoteAddress);
    out['x-forwarded-proto'] = 'https';
    if (websocket) { out.connection = 'Upgrade'; out.upgrade = 'websocket'; delete out['content-length']; }
    else {
      // Not "close": a dashboard told to close right after answering (an early 401 to a big upload) resets the connection
      // while the proxy is still writing, and the answer can be lost to the reset. The proxy closes the socket itself when done.
      out.connection = 'keep-alive';
      if (req.headers['transfer-encoding']) { delete out['content-length']; out['transfer-encoding'] = 'chunked'; }
    }
    return out;
  }

  /** A request to the dashboard, or null when too many sockets to it are open or being opened. */
  function openUpstream(req, headers) {
    if (upstreamSlots >= maxUpstream) { stats.upstreamRefused += 1; return null; }
    upstreamSlots += 1;
    let released = false;
    let hadSocket = false;
    const release = () => { if (!released) { released = true; upstreamSlots -= 1; } };
    stats.requests += 1;
    const proxyReq = http.request({
      host: upstreamHost, port: upstreamPort, method: req.method, path: req.url, headers, agent: false, noDelay: true,
    });
    proxyReq.on('socket', (socket) => { hadSocket = true; track(upstreams, socket, 'upstreamOpen'); socket.once('close', release); });
    proxyReq.once('close', () => { if (!hadSocket) release(); });
    return proxyReq;
  }

  // ---- plain HTTP
  // A refused (malformed) request closes the connection: the byte stream after it cannot be trusted. A 502 or 504 does not,
  // because the request itself was fine; its unread body is drained and the connection can carry the next request.
  function plainReply(res, status, text, { close = false, headers = {} } = {}) {
    if (res.headersSent) { res.destroy(); return; }
    res.writeHead(status, {
      'content-type': 'text/plain; charset=utf-8', 'content-length': Buffer.byteLength(text), 'cache-control': 'no-store', ...headers, ...(close ? { connection: 'close' } : {}),
    });
    res.end(text);
  }

  // One request in flight per client connection. Node parses pipelined requests all at once; without this each one would
  // open its own socket to the dashboard and a single connection could exhaust the descriptors. The rest wait their turn;
  // a connection with more than maxPipelined waiting is abusive and dropped. Browsers never pipeline.
  const perSocket = new WeakMap();
  function onRequest(req, res) {
    req.on('error', noop);
    res.on('error', noop);
    const socket = req.socket;
    if (socket.destroyed) return; // the rest of a pipelined burst on a connection already dropped
    let state = perSocket.get(socket);
    if (!state) { state = { busy: false, queue: [] }; perSocket.set(socket, state); socket.once('close', () => { state.queue.length = 0; }); }
    if (state.busy) {
      if (state.queue.length >= maxPipelined) {
        stats.pipelineDrops += 1;
        log('connection dropped: too many pipelined requests');
        socket.destroy();
        return;
      }
      state.queue.push([req, res]);
      return;
    }
    start(state, req, res);
  }

  function start(state, req, res) {
    state.busy = true;
    let released = false;
    res.once('close', () => {
      if (released) return;
      released = true;
      state.busy = false;
      const next = state.queue.shift();
      if (next && !req.socket.destroyed) start(state, next[0], next[1]);
    });
    handle(req, res).catch(() => { if (!res.headersSent) plainReply(res, 502, DOWN_PAGE); else res.destroy(); });
  }

  async function handle(req, res) {
    const refuse = (status, text = `${STATUS_TEXT[status]}\n`) => {
      log(`${req.method} ${safePath(req.url)} ${status} refused`);
      plainReply(res, status, text, { close: true });
      req.resume();
    };
    const reason = requestRefusal(req) || originRefusal(req, allowedOrigins);
    if (reason) { refuse(reason); return; }
    const verdict = await admit();
    if (res.destroyed || res.writableEnded) return;
    if (verdict) {
      log(`${req.method} ${safePath(req.url)} ${verdict.status}`);
      plainReply(res, verdict.status, verdict.text);
      req.resume();
      return;
    }
    const requestHost = req.headers.host;
    const proxyReq = openUpstream(req, upstreamHeaders(req));
    if (!proxyReq) {
      log(`${req.method} ${safePath(req.url)} 503`);
      plainReply(res, 503, BUSY_PAGE, { headers: { 'retry-after': '2' } });
      req.resume();
      return;
    }
    // a client that leaves before the dashboard has answered must not leave its request hanging there
    res.once('close', () => { if (!res.writableFinished) proxyReq.destroy(); });
    const stopIdle = watch(() => [req.socket, proxyReq.socket], idleMs, () => {
      log(`${req.method} ${safePath(req.url)} 504`);
      if (!res.headersSent) plainReply(res, 504, 'The Hermes dashboard took too long to answer.\n');
      else res.destroy();
      proxyReq.destroy();
    });
    res.once('close', stopIdle);
    let answered = false;
    const fail = () => {
      if (answered) return;
      answered = true;
      if (res.destroyed) return; // the client left first: not the dashboard's fault, nothing to answer, nothing to log
      if (gate.state === 'gated' && loginCheck) gate.state = 'down'; // look at the dashboard again before the next request: it may have restarted differently
      log(`${req.method} ${safePath(req.url)} 502`);
      plainReply(res, 502, DOWN_PAGE);
      req.unpipe(proxyReq);
      req.resume();
    };
    // Once the dashboard is done with us, whatever the client still uploads is read and thrown away so the
    // answer reaches it and the connection does not stall on a full buffer.
    const drain = () => { if (!req.complete) { req.unpipe(proxyReq); req.resume(); } };
    proxyReq.on('error', fail);
    proxyReq.on('close', () => { if (!answered && !proxyReq.res) fail(); else drain(); });
    proxyReq.on('response', (proxyRes) => {
      if (answered || res.destroyed) { proxyRes.destroy(); return; }
      answered = true;
      log(`${req.method} ${safePath(req.url)} ${proxyRes.statusCode}`);
      try {
        res.writeHead(proxyRes.statusCode, statusMessage(proxyRes), responseHeaders(proxyRes, requestHost, upstreamPort));
      } catch { proxyRes.destroy(); res.destroy(); return; }
      // pipeline destroys both ends when either dies, so a dashboard that vanishes mid-body truncates the
      // response (the client sees an error, not a clean end) and a client that vanishes drops the upstream.
      pipeline(proxyRes, res, noop);
    });
    // The request body is piped by hand, not with pipeline(): a dashboard that answers early (401, 413) must not
    // get the client's half-sent upload torn down together with the answer that is still on its way back.
    req.pipe(proxyReq);
    req.on('error', () => proxyReq.destroy());
    req.on('close', () => { if (!req.complete) proxyReq.destroy(); }); // the client vanished mid-upload
  }

  // ---- WebSocket
  function rawReply(socket, status, text) {
    if (socket.destroyed) return;
    const body = text ?? `${STATUS_TEXT[status]}\n`;
    socket.end(`${statusLine(status)}content-type: text/plain; charset=utf-8\r\ncontent-length: ${Buffer.byteLength(body)}\r\nconnection: close\r\n\r\n${body}`);
    setTimeout(() => socket.destroy(), 1000).unref();
  }

  function bridge(client, upstream) {
    for (const socket of [client, upstream]) { socket.setTimeout(0); socket.setNoDelay(true); socket.setKeepAlive(true, 30000); }
    let done = false;
    let grace = null;
    const stop = watch(() => [client, upstream], wsIdleMs, () => finish());
    function finish() {
      if (done) return;
      done = true;
      clearTimeout(grace);
      stop();
      client.destroy();
      upstream.destroy();
    }
    const settle = () => { if (!grace) { grace = setTimeout(finish, 3000); grace.unref(); } };
    for (const [from, to] of [[client, upstream], [upstream, client]]) {
      from.on('error', finish);
      from.on('end', settle);
      from.on('close', () => { if (to.destroyed) finish(); else { to.end(); settle(); } });
    }
    client.pipe(upstream);
    upstream.pipe(client);
  }

  function onUpgrade(req, socket, head) {
    socket.on('error', noop);
    // A WebSocket handshake is the first thing on its connection: nothing pipelined behind it, nothing waiting before it.
    const state = perSocket.get(socket);
    const reason = requestRefusal(req, { upgrade: true }) || originRefusal(req, allowedOrigins, { upgrade: true })
      || (head.length || (state && (state.busy || state.queue.length)) ? 400 : 0);
    if (reason) {
      log(`${req.method} ${safePath(req.url)} ${reason} refused`);
      rawReply(socket, reason);
      return;
    }
    admit().then((verdict) => {
      if (socket.destroyed) return;
      if (verdict) { log(`GET ${safePath(req.url)} ${verdict.status}`); rawReply(socket, verdict.status, verdict.text); return; }
      connectUpgrade(req, socket);
    }, () => rawReply(socket, 502, DOWN_PAGE));
  }

  function connectUpgrade(req, socket) {
    const requestHost = req.headers.host;
    let proxyReq;
    try { proxyReq = openUpstream(req, upstreamHeaders(req, { websocket: true })); } catch { rawReply(socket, 400); return; }
    if (!proxyReq) { log(`GET ${safePath(req.url)} 503`); rawReply(socket, 503, BUSY_PAGE); return; }
    stats.upgrades += 1;
    let answered = false;
    const timer = setTimeout(() => {
      if (answered) return;
      answered = true;
      log(`GET ${safePath(req.url)} 504`);
      rawReply(socket, 504, 'The Hermes dashboard took too long to answer.\n');
      proxyReq.destroy();
    }, upgradeTimeoutMs);
    timer.unref();
    const finishWait = () => clearTimeout(timer);
    const fail = () => {
      if (answered) return;
      answered = true;
      finishWait();
      if (gate.state === 'gated' && loginCheck) gate.state = 'down';
      log(`GET ${safePath(req.url)} 502`);
      rawReply(socket, 502, DOWN_PAGE);
    };
    proxyReq.on('error', fail);
    proxyReq.on('close', () => { if (!answered) fail(); });
    socket.once('close', () => { if (!answered) { answered = true; finishWait(); } proxyReq.destroy(); });
    proxyReq.on('upgrade', (proxyRes, upstreamSocket, upstreamHead) => {
      if (answered || socket.destroyed) { upstreamSocket.destroy(); return; }
      answered = true;
      finishWait();
      upstreamSocket.on('error', noop);
      log(`GET ${safePath(req.url)} 101`);
      const headers = {};
      for (let i = 0; i < proxyRes.rawHeaders.length; i += 2) {
        const name = proxyRes.rawHeaders[i].toLowerCase();
        const value = name === 'set-cookie' ? secureCookie(proxyRes.rawHeaders[i + 1]) : proxyRes.rawHeaders[i + 1];
        headers[name] = name in headers ? [].concat(headers[name], value) : value;
      }
      socket.write(`${statusLine(101, proxyRes.statusMessage)}${serializeHeaders(headers)}\r\n`);
      if (upstreamHead.length) socket.write(upstreamHead);
      bridge(socket, upstreamSocket);
    });
    proxyReq.on('response', (proxyRes) => {
      // The dashboard refused the upgrade (bad ticket: a plain 403). Relay that, close-delimited.
      if (answered || socket.destroyed) { proxyRes.destroy(); return; }
      answered = true;
      finishWait();
      log(`GET ${safePath(req.url)} ${proxyRes.statusCode}`);
      const headers = responseHeaders(proxyRes, requestHost, upstreamPort);
      headers.connection = 'close';
      socket.write(`${statusLine(proxyRes.statusCode, proxyRes.statusMessage)}${serializeHeaders(headers)}\r\n`);
      socket.setTimeout(0);
      pipeline(proxyRes, socket, noop);
    });
    proxyReq.end();
  }

  // ---- servers
  const servers = listenHosts.map(() => https.createServer({
    ...tlsOptions, maxHeaderSize: maxHeaderBytes, headersTimeout: headerTimeoutMs, requestTimeout: requestTimeoutMs,
    keepAliveTimeout: 15000, connectionsCheckingInterval: Math.max(250, Math.min(5000, Math.floor(headerTimeoutMs / 2))),
  }, onRequest));

  for (const server of servers) {
    server.maxHeadersCount = MAX_HEADERS;
    server.timeout = 0;
    // First listener: count before the TLS handshake, so a flood of half-open handshakes is capped as well.
    server.prependListener('connection', (socket) => {
      const key = normalizeAddress(socket.remoteAddress);
      const mine = perClient.get(key) ?? 0;
      if (closing || !key || stats.clientOpen >= maxConnections || mine >= maxPerClient) {
        stats.refused += 1;
        if (Date.now() - refusedLogged > 10000) { refusedLogged = Date.now(); log('connection refused: too many open connections'); }
        socket.destroy();
        return;
      }
      perClient.set(key, mine + 1);
      track(clients, socket, 'clientOpen');
      socket.once('close', () => { const left = (perClient.get(key) ?? 1) - 1; if (left > 0) perClient.set(key, left); else perClient.delete(key); });
    });
    server.on('secureConnection', (socket) => { socket.setNoDelay(true); socket.setKeepAlive(true, 30000); socket.on('error', noop); });
    server.on('tlsClientError', (_error, socket) => socket.destroy());
    server.on('clientError', (error, socket) => {
      if (socket.destroyed || !socket.writable) return;
      const status = error.code === 'HPE_HEADER_OVERFLOW' ? 431 : error.code === 'ERR_HTTP_REQUEST_TIMEOUT' ? 408 : 400;
      // Node's own parser refused it before the proxy saw a request; one line a second at most, so a hostile device cannot fill the log
      if (Date.now() - parserLogged > parserLogMs) { parserLogged = Date.now(); log(`request refused by the HTTP parser ${status} (${String(error.code || 'error').replace(/[^A-Z0-9_]/g, '?')})`); }
      rawReply(socket, status);
    });
    server.on('upgrade', onUpgrade);
    // No 'connect' listener: Node closes a CONNECT attempt. Absolute-form and "*" targets fail TARGET_RE.
  }

  // Know whether the dashboard asks for a login before the first visitor can reach it.
  if (loginCheck) {
    await probeLogin();
    if (loginCheckMs > 0) { gate.timer = setInterval(() => { probeLogin(); }, loginCheckMs); gate.timer.unref(); }
  }

  await Promise.all(servers.map((server, i) => new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(config.listenPort, listenHosts[i], () => { server.off('error', reject); resolve(); });
  })));
  // After startup a listener error (descriptors exhausted while accepting) is logged, not fatal: the next connection may work.
  for (const server of servers) server.on('error', (error) => log(`listener error ${error.code || error.name}`));
  const addresses = servers.map((server) => { const a = server.address(); return { host: a.address, port: a.port }; });
  for (const a of addresses) log(`dashboard-tls listening https://${a.host.includes(':') ? `[${a.host}]` : a.host}:${a.port} -> http://${upstreamHost.includes(':') ? `[${upstreamHost}]` : upstreamHost}:${upstreamPort}`);

  return {
    servers, addresses, port: addresses[0].port, stats, upstreamHost, upstreamPort,
    /** 'gated' (forwarding), 'open' (login is off: 503 for everyone), 'down' (unreachable: 502) or 'unknown'. */
    get loginState() { return gate.state; },
    async close() {
      closing = true;
      clearInterval(gate.timer);
      gate.request?.destroy();
      for (const stop of [...stoppers]) stop();
      const closed = servers.map((server) => new Promise((resolve) => server.close(resolve)));
      for (const socket of [...clients, ...upstreams]) socket.destroy();
      await Promise.all(closed);
    },
  };
}

// ------------------------------------------------------------------------------------------ CLI
async function main() {
  let config;
  try { config = configFromEnv(process.env); } catch (error) {
    process.stderr.write(`dashboard-tls: ${error.message}\n`);
    process.exit(EX_CONFIG);
  }
  let proxy;
  try {
    proxy = await startProxy(config);
  } catch (error) {
    const bad = error instanceof ConfigError;
    process.stderr.write(`dashboard-tls: ${bad ? error.message : `cannot listen (${error.code || error.message})`}\n`);
    process.exit(bad ? EX_CONFIG : 1); // an address not up yet or a busy port is worth a restart; a wrong setting is not
  }
  const stop = async () => { await proxy.close(); process.exit(0); };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
  process.on('uncaughtException', (error) => { process.stderr.write(`dashboard-tls: fatal ${error.code || error.name}\n`); process.exit(1); });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
