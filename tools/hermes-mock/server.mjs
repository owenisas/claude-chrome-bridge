#!/usr/bin/env node
// A faithful, zero-dependency mock of a Hermes dashboard (auth gate + /api/ws gateway).
//
// What it copies, and from where (Hermes 2026.9.24, see tools/panel/chat/CONTRACT.md "Wire notes"):
//   - login page + POST /auth/password-login, cookies hermes_session_at/rt (HttpOnly, SameSite=Lax),
//     native RFC 8252 flow (/auth/native/authorize|token|refresh), GET /api/auth/me,
//     POST /api/auth/ws-ticket (30 s single use), Bearer access tokens, transparent cookie refresh.
//   - /api/ws: ticket via Sec-WebSocket-Protocol "hermes-gateway-v1, hermes-gateway-ticket.<t>" or ?ticket=,
//     a refused upgrade is a plain HTTP 403, first frame gateway.ready, JSON-RPC 2.0 text frames,
//     gateway.ping, client.capabilities, session.* / prompt.submit / session.interrupt /
//     session.events.since, per-session seq + replay ring, server requests (srq-N) with request.cancel.
//
// It only ever binds loopback and only knows the fake credentials below. Never point a real
// password at it. Test hooks live under /__mock/ (loopback only, can be switched off).
import http from 'node:http';
import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { acceptUpgrade, rejectUpgrade } from './ws-lite.mjs';

export const TEST_USERNAME = 'test-user';
export const TEST_PASSWORD = 'test-password';
export const GATEWAY_PROTOCOL = 'hermes-gateway-v1';
export const TICKET_PROTOCOL_PREFIX = 'hermes-gateway-ticket.';
export const SERVER_REQUEST_METHODS = [
  'approval', 'clarify', 'display.install.sudo', 'preview.act', 'preview.read', 'secret', 'setup_beat',
  'sudo', 'terminal.read', 'theme.apply', 'theme.pick', 'tour', 'vault.code', 'vault.save_login',
  'vault.unlock_prompt', 'window.read',
];

const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1', 'localhost']);
const LOOPBACK_PEERS = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const GATE_PUBLIC_PREFIXES = [
  '/auth/login', '/auth/callback', '/auth/native/authorize', '/auth/native/token', '/auth/native/refresh',
  '/auth/password-login', '/auth/logout', '/login', '/api/auth/providers', '/assets/', '/favicon.ico',
];
const PUBLIC_API_PATHS = new Set(['/api/status']);

export function assertLoopback(host) {
  if (!LOOPBACK_HOSTS.has(host)) {
    throw new Error(`The Hermes mock only binds loopback (127.0.0.1, ::1 or localhost), not ${JSON.stringify(host)}.`);
  }
}

const b64url = (buffer) => Buffer.from(buffer).toString('base64url');
const randomHex = (bytes) => crypto.randomBytes(bytes).toString('hex');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function hostHeaderName(value = '') {
  const v = String(value).trim().toLowerCase();
  if (!v || /["'<> \n\r\t/?#@]/.test(v)) return '';
  if (v.startsWith('[')) { const close = v.indexOf(']'); return close === -1 ? '' : v.slice(1, close); }
  if ((v.match(/:/g) || []).length > 1) return '';
  return v.includes(':') ? v.slice(0, v.lastIndexOf(':')) : v;
}

function parseCookies(header = '') {
  const jar = {};
  for (const part of String(header).split(';')) {
    const i = part.indexOf('=');
    if (i > 0) jar[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return jar;
}

const cookieLine = (name, value, maxAge) => `${name}=${value}; Max-Age=${maxAge}; Path=/; HttpOnly; SameSite=lax`;
const clearLine = (name) => `${name}=; Max-Age=0; Path=/; HttpOnly; SameSite=lax`;
// The real gateway clears every name variant (cookies.py _clear_cookie_variants): the prefixed ones carry Secure.
const clearVariants = (name, httpsSameSite = 'lax') => [
  `__Host-${name}=; Max-Age=0; Path=/; HttpOnly; Secure; SameSite=${httpsSameSite}`,
  `__Secure-${name}=; Max-Age=0; Path=/; HttpOnly; Secure; SameSite=${httpsSameSite}`,
  clearLine(name),
];

const LOGIN_HTML = `<!doctype html>
<html><head><meta charset="utf-8"><title>Hermes mock sign-in</title></head>
<body><main>
<h1>Sign in (mock)</h1>
<form class="provider-form" data-provider="basic">
  <label>Username <input name="username" autocomplete="username"></label>
  <label>Password <input name="password" type="password" autocomplete="current-password"></label>
  <input name="next" type="hidden" value="">
  <p class="form-error" hidden></p>
  <button type="submit">Sign in</button>
</form>
</main>
<script>
document.querySelector('form.provider-form').addEventListener('submit', function (ev) {
  ev.preventDefault();
  var form = ev.target, err = form.querySelector('.form-error');
  fetch('/auth/password-login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, credentials: 'same-origin',
    body: JSON.stringify({ provider: form.getAttribute('data-provider'), username: form.querySelector('input[name=username]').value,
      password: form.querySelector('input[name=password]').value, next: form.querySelector('input[name=next]').value }) })
    .then(function (resp) {
      if (resp.ok) return resp.json().then(function (data) { window.location.assign((data && data.next) || '/'); });
      err.textContent = resp.status === 401 ? 'Invalid username or password.' : 'Sign-in failed.'; err.hidden = false;
    });
});
</script></body></html>`;

/**
 * Start the mock. Options: host, port, now (ms clock), accessTtlSeconds, refreshTtlSeconds, ticketTtlSeconds,
 * streamDelayMs, orphanGraceMs, approvalTimeoutMs, ringMax, control (default true), log (function).
 */
export async function startMock(options = {}) {
  const host = options.host ?? '127.0.0.1';
  assertLoopback(host);
  const listenHost = host === 'localhost' ? '127.0.0.1' : host;
  const cfg = {
    accessTtlSeconds: options.accessTtlSeconds ?? 12 * 3600,
    refreshTtlSeconds: options.refreshTtlSeconds ?? 30 * 24 * 3600,
    ticketTtlSeconds: options.ticketTtlSeconds ?? 30,
    streamDelayMs: options.streamDelayMs ?? 4,
    orphanGraceMs: options.orphanGraceMs ?? 20000,
    approvalTimeoutMs: options.approvalTimeoutMs ?? 300000,
    ringMax: options.ringMax ?? 512,
    // uvicorn on a non-loopback bind sends protocol level pings every 20 s and drops a peer silent for 20 s more
    // (hermes_cli/web_server_lifecycle.py:550-592). Off by default so tests stay quick; browsers pong by themselves.
    wsPingIntervalMs: options.wsPingIntervalMs ?? 0,
    wsPingTimeoutMs: options.wsPingTimeoutMs ?? 20000,
    control: options.control !== false,
    log: options.log ?? (() => {}),
  };
  const baseNow = options.now ?? (() => Date.now());
  const clock = { offset: 0, now: () => baseNow() + clock.offset, advance(ms) { clock.offset += ms; } };
  const nowSeconds = () => Math.floor(clock.now() / 1000);

  const secret = crypto.randomBytes(32);
  const state = {
    failAuth: false, silent: false, refuseWs: false, epoch: randomHex(16),
    sockets: new Set(), passwordAttempts: new Map(), pending: new Map(), codes: new Map(), tickets: new Map(),
    counters: { logins: 0, tickets: 0, refreshes: 0, wsAccepted: 0, wsRefused: 0, loginPageLoads: 0 },
    seen: { wsOrigins: [], apiCookieHeaders: [], answers: [] },
  };

  // ---------------------------------------------------------------- tokens (stateless, HMAC like Basic provider)
  function sign(payload) {
    const raw = Buffer.from(JSON.stringify(payload));
    const sig = crypto.createHmac('sha256', secret).update(raw).digest();
    return Buffer.concat([raw, sig]).toString('base64url');
  }
  function unsign(token, kind) {
    try {
      const blob = Buffer.from(String(token), 'base64url');
      if (blob.length <= 32) return null;
      const raw = blob.subarray(0, -32);
      const sig = blob.subarray(-32);
      const expected = crypto.createHmac('sha256', secret).update(raw).digest();
      if (!crypto.timingSafeEqual(sig, expected)) return null;
      const payload = JSON.parse(raw.toString());
      if (payload.kind !== kind || payload.exp <= nowSeconds()) return null;
      return payload;
    } catch { return null; }
  }
  function mintSession(user) {
    const now = nowSeconds();
    const exp = now + cfg.accessTtlSeconds;
    return {
      userId: user, expiresAt: exp, provider: 'basic',
      accessToken: sign({ sub: user, kind: 'access', exp }),
      refreshToken: sign({ sub: user, kind: 'refresh', exp: now + cfg.refreshTtlSeconds }),
    };
  }
  const bearerPayload = (s) => ({
    access_token: s.accessToken, refresh_token: s.refreshToken, token_type: 'Bearer',
    expires_at: s.expiresAt, provider: s.provider, user_id: s.userId,
  });
  const sessionCookies = (s) => [
    cookieLine('hermes_session_at', s.accessToken, Math.max(1, s.expiresAt - nowSeconds())),
    cookieLine('hermes_session_rt', s.refreshToken, cfg.refreshTtlSeconds),
    cookieLine('hermes_session_provider', s.provider, cfg.refreshTtlSeconds),
  ];
  const clearSessionCookies = () => ['hermes_session_at', 'hermes_session_rt', 'hermes_session_provider'].flatMap((n) => clearVariants(n));
  const clearPkceCookies = () => clearVariants('hermes_session_pkce', 'none');

  function authenticate(req) {
    if (state.failAuth) return { error: 'session_expired', reason: 'invalid_or_expired_session', clear: true };
    const bearer = /^Bearer (.+)$/i.exec(req.headers.authorization || '')?.[1];
    if (bearer) {
      const p = unsign(bearer, 'access');
      return p ? { ok: true, user: p.sub, exp: p.exp } : { error: 'session_expired', reason: 'invalid_or_expired_session' };
    }
    const cookies = parseCookies(req.headers.cookie);
    const at = cookies.hermes_session_at;
    const rt = cookies.hermes_session_rt;
    if (!at && !rt) return { error: 'unauthenticated', reason: 'no_cookie' };
    if (at) {
      const p = unsign(at, 'access');
      if (p) return { ok: true, user: p.sub, exp: p.exp };
    }
    if (rt) {
      const r = unsign(rt, 'refresh');
      if (r) { state.counters.refreshes += 1; const rotated = mintSession(r.sub); return { ok: true, user: r.sub, exp: rotated.expiresAt, rotated }; }
    }
    return { error: 'session_expired', reason: 'invalid_or_expired_session', clear: true };
  }

  // ---------------------------------------------------------------- tickets, native flow
  function gcTickets() {
    const t = nowSeconds();
    for (const [k, v] of state.tickets) if (v.exp < t) state.tickets.delete(k);
    for (const [k, v] of state.pending) if (v.exp < t) state.pending.delete(k);
    for (const [k, v] of state.codes) if (v.exp < t) state.codes.delete(k);
  }
  function mintTicket(user) {
    gcTickets();
    const ticket = crypto.randomBytes(32).toString('base64url');
    state.tickets.set(ticket, { exp: nowSeconds() + cfg.ticketTtlSeconds, user });
    state.counters.tickets += 1;
    return ticket;
  }
  function consumeTicket(ticket) {
    gcTickets();
    const entry = state.tickets.get(ticket);
    state.tickets.delete(ticket);
    return entry ? { user: entry.user } : null;
  }

  const s256 = (verifier) => b64url(crypto.createHash('sha256').update(String(verifier), 'ascii').digest());

  function validateLoopbackRedirect(raw) {
    if (!raw) return { error: 'redirect_uri required' };
    if (!/^[\x21-\x7e]+$/.test(raw) || raw.includes('\\')) return { error: 'native redirect_uri must use a canonical loopback URL' };
    let u;
    try { u = new URL(raw); } catch { return { error: 'native redirect_uri must use a canonical loopback URL' }; }
    if (u.protocol !== 'http:') return { error: 'native redirect_uri must be http:// on the loopback interface' };
    if (raw.includes('#')) return { error: 'native redirect_uri must not contain a fragment' };
    if (u.username || u.password) return { error: 'native redirect_uri must not contain userinfo' };
    if (u.hostname !== '127.0.0.1' && u.hostname !== '[::1]') return { error: 'native redirect_uri host must be a loopback IP literal (127.0.0.1 / ::1)' };
    return { uri: u.toString() };
  }

  // ---------------------------------------------------------------- HTTP helpers
  const clientIp = (req) => req.socket.remoteAddress || '';
  function send(res, status, body, headers = {}) {
    const isJson = typeof body === 'object' && body !== null && !Buffer.isBuffer(body);
    const payload = isJson ? JSON.stringify(body) : (body ?? '');
    const h = { 'Cache-Control': 'no-store', ...headers };
    if (isJson) h['Content-Type'] = 'application/json';
    else if (!h['Content-Type']) h['Content-Type'] = 'text/html; charset=utf-8';
    res.writeHead(status, h);
    res.end(payload);
  }
  const httpError = (res, status, detail, headers) => send(res, status, { detail }, headers);
  function readJson(req, res) {
    return new Promise((resolve) => {
      const chunks = [];
      let size = 0;
      req.on('data', (c) => {
        size += c.length;
        if (size > 65536) { httpError(res, 413, 'Request body too large'); req.destroy(); resolve(undefined); return; }
        chunks.push(c);
      });
      req.on('end', () => {
        try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); }
        catch { httpError(res, 422, 'Invalid JSON body'); resolve(undefined); }
      });
    });
  }
  function unauthorized(req, res, outcome) {
    const url = new URL(req.url, 'http://mock');
    // /api/* paths are never kept as a post-login target (is_safe_next_path), so the API's login_url is bare
    const loginUrl = url.pathname.startsWith('/api/') ? '/login' : `/login?next=${encodeURIComponent(url.pathname)}`;
    const headers = outcome.clear ? { 'Set-Cookie': clearSessionCookies() } : {};
    if (url.pathname.startsWith('/api/')) {
      send(res, 401, { error: outcome.error, detail: 'Unauthorized', reason: outcome.reason, login_url: loginUrl }, headers);
    } else {
      send(res, 302, '', { ...headers, Location: loginUrl });
    }
  }

  // ---------------------------------------------------------------- gateway state
  const live = new Map(); // runtime sid -> session
  const stored = new Map(); // stored id -> row
  let storedCounter = 0;

  function newStoredId() {
    storedCounter += 1;
    const d = new Date(clock.now());
    const stamp = d.toISOString().replace(/[-:T]/g, '').slice(0, 14);
    return `${stamp.slice(0, 8)}_${stamp.slice(8)}_${randomHex(3)}${storedCounter}`;
  }

  function sendFrame(conn, frame) {
    if (!conn || conn.closed || state.silent) return false;
    return conn.sendText(JSON.stringify(frame));
  }

  function stamp(s, params) {
    s.seq += 1;
    params.seq = s.seq;
    s.ring.push({ seq: s.seq, params: JSON.parse(JSON.stringify(params)) });
    while (s.ring.length > cfg.ringMax) { const old = s.ring.shift(); s.evictedThrough = Math.max(s.evictedThrough, old.seq); }
  }

  function emit(s, type, payload) {
    const params = { type, session_id: s.sid };
    if (payload !== undefined) params.payload = payload;
    stamp(s, params);
    sendFrame(s.conn, { jsonrpc: '2.0', method: 'event', params });
  }

  function openRequest(s, method, params) {
    const conn = s.conn;
    if (!conn || conn.closed || !conn.answers) return null; // "unanswerable": nobody to ask
    const id = `srq-${randomHex(6)}`;
    const entry = { id, method, params: { session_id: s.sid, ...params }, settled: false };
    entry.promise = new Promise((resolve) => { entry.resolve = (value) => { if (!entry.settled) { entry.settled = true; resolve(value); } }; });
    entry.timer = setTimeout(() => cancelRequest(s, entry, 'timeout'), cfg.approvalTimeoutMs);
    entry.timer.unref?.();
    s.requests.set(id, entry);
    sendFrame(conn, { jsonrpc: '2.0', id, method, params: entry.params });
    return entry;
  }

  function cancelRequest(s, entry, reason) {
    if (entry.settled) return;
    clearTimeout(entry.timer);
    s.requests.delete(entry.id);
    entry.resolve(null);
    emit(s, 'request.cancel', { id: entry.id, method: entry.method, reason });
  }

  function cancelAllRequests(s, reason) {
    const entries = [...s.requests.values()];
    if (!entries.length) return;
    emit(s, 'approval.cancelled', {
      session_id: s.sid, stored_session_id: s.key, reason, cancelled_count: entries.length, request_ids: entries.map((e) => e.id),
    });
    for (const entry of entries) cancelRequest(s, entry, reason);
  }

  function openRequestsOf(s) {
    return [...s.requests.values()].map((e) => ({ id: e.id, method: e.method, params: e.params }));
  }

  function displayMessages(row) {
    return row ? row.messages.map((m) => ({ ...m })) : [];
  }

  function createLive(key, { source = 'gui' } = {}) {
    const sid = randomHex(4);
    const s = {
      sid, key, source, seq: 0, ring: [], evictedThrough: 0, running: false, cancel: false, inflight: null, queue: [],
      conn: null, detachedTimer: null, requests: new Map(), createdAt: clock.now() / 1000,
    };
    live.set(sid, s);
    return s;
  }

  function attach(s, conn) {
    s.conn = conn;
    clearTimeout(s.detachedTimer);
    s.detachedTimer = null;
    conn.sessions.add(s);
  }

  function reap(s, reason) {
    clearTimeout(s.detachedTimer);
    cancelAllRequests(s, reason);
    s.cancel = true;
    s.evictedThrough = Math.max(s.evictedThrough, s.seq);
    s.ring = [];
    live.delete(s.sid);
  }

  function scheduleOrphanReap(s) {
    clearTimeout(s.detachedTimer);
    s.detachedTimer = setTimeout(() => {
      if (s.conn && !s.conn.closed) return;
      if (s.running && !s.requests.size) { scheduleOrphanReap(s); return; } // healthy detached work keeps going
      reap(s, 'ws_orphan_reap');
    }, cfg.orphanGraceMs);
    s.detachedTimer.unref?.();
  }

  // ---------------------------------------------------------------- scripted turns
  async function runTurn(s, text) {
    s.running = true;
    s.cancel = false;
    s.inflight = { assistant: '', streaming: true, user: text };
    const row = stored.get(s.key) ?? createRow(s, text);
    const ts = clock.now() / 1000;
    row.messages.push({ role: 'user', text, timestamp: ts });
    row.lastActive = ts;
    emit(s, 'message.start');
    let reply = `You said: ${text}`;
    let status = 'complete';
    let errorText = null;
    try {
      const lower = text.toLowerCase();
      if (lower.includes('search') || lower.includes('tool')) {
        const toolId = `call_${randomHex(4)}`;
        const query = text.slice(0, 40);
        emit(s, 'tool.start', { tool_id: toolId, name: 'web_search', context: query, args: { query } });
        await sleep(cfg.streamDelayMs * 4);
        if (!s.cancel) {
          emit(s, 'tool.complete', {
            tool_id: toolId, name: 'web_search', args: { query }, duration_s: 0.2,
            result: { success: true, data: { web: [{ title: 'Result' }] } }, summary: 'Did 1 search in 0.2s',
          });
          row.messages.push({ role: 'tool', name: 'web_search', context: query, tool_call_id: toolId, timestamp: clock.now() / 1000 });
        }
      }
      if (lower.includes('badtool')) {
        const toolId = `call_${randomHex(4)}`;
        emit(s, 'tool.start', { tool_id: toolId, name: 'terminal', context: 'ls /nope', args: { command: 'ls /nope' } });
        await sleep(cfg.streamDelayMs * 2);
        emit(s, 'tool.complete', { tool_id: toolId, name: 'terminal', args: { command: 'ls /nope' }, duration_s: 0.1, result: { output: '', exit_code: 2, error: null } });
      }
      if (lower.includes('approve')) {
        const request = openRequest(s, 'approval', {
          request_id: `apr-${randomHex(3)}`, command: 'rm -rf /tmp/demo-folder', description: 'Delete the demo folder',
          choices: ['once', 'session', 'always', 'deny'],
        });
        s.lastApprovalRequest = request;
        const result = request ? await request.promise : null;
        reply = result && result.choice && result.choice !== 'deny' ? `Done. I ran it (${result.choice}).` : 'I did not run it.';
      } else if (lower.includes('clarify')) {
        const request = openRequest(s, 'clarify', {
          questions: [
            { qid: 'q1', question: 'Which folder?', choices: ['Documents', 'Downloads'], multi_select: false },
            { qid: 'q2', question: 'Any note?', choices: null, multi_select: false },
          ],
        });
        const result = request ? await request.promise : null;
        reply = result?.answers ? `Got it: ${JSON.stringify(result.answers)}` : 'No answer, skipping.';
      } else if (lower.includes('sudo') || lower.includes('secret')) {
        const method = lower.includes('sudo') ? 'sudo' : 'secret';
        const request = openRequest(s, method, method === 'sudo' ? { command: 'apt update' } : { env_var: 'DEMO_KEY', prompt: 'Enter DEMO_KEY' });
        const result = request ? await request.promise : null;
        reply = result && typeof result.value === 'string' && result.value ? 'Thanks, I have it.' : 'No value given.';
      } else if (lower.includes('preview')) { // a request only a desktop window could answer
        const request = openRequest(s, 'preview.read', { selector: 'body' });
        const result = request ? await request.promise : null;
        reply = result ? 'A window answered.' : 'Nobody could show that.';
      } else if (lower.includes('fail')) {
        status = 'error';
        errorText = 'Your agent could not reach its model provider.';
        reply = errorText;
      } else if (lower.includes('slow')) {
        reply = Array.from({ length: 120 }, (_, i) => `word${i}`).join(' ');
      }
      if (!s.cancel) {
        // a null delta is a segment boundary; send one first like the real gateway does after tools
        const words = reply.split(' ');
        for (let i = 0; i < words.length && !s.cancel; i += 1) {
          const chunk = i === 0 ? words[i] : ` ${words[i]}`;
          s.inflight.assistant += chunk;
          emit(s, 'message.delta', { text: chunk });
          await sleep(lower.includes('slow') ? cfg.streamDelayMs * 3 : cfg.streamDelayMs);
        }
      }
      if (s.cancel) status = 'interrupted';
    } finally {
      const finalText = status === 'interrupted' ? s.inflight.assistant : reply;
      emit(s, 'message.complete', {
        text: finalText, status,
        usage: { model: 'mock-model', input: 10, output: 20, total: 30, calls: 1 },
        ...(status === 'error' ? { error: errorText, recoverable: true } : {}),
      });
      if (finalText) row.messages.push({ role: 'assistant', text: finalText, timestamp: clock.now() / 1000 });
      s.running = false;
      s.inflight = null;
      const next = s.queue.shift();
      if (next !== undefined && !s.cancelledForReap) setTimeout(() => runTurn(s, next), 0);
    }
  }

  function createRow(s, firstText) {
    const row = {
      id: s.key, title: '', preview: firstText.slice(0, 80), source: s.source, startedAt: clock.now() / 1000,
      lastActive: clock.now() / 1000, messages: [],
    };
    stored.set(s.key, row);
    return row;
  }

  // ---------------------------------------------------------------- JSON-RPC methods
  const ok = (id, result) => ({ jsonrpc: '2.0', id, result });
  const err = (id, code, message, data) => ({ jsonrpc: '2.0', id, error: { code, message, ...(data === undefined ? {} : { data }) } });

  function liveInfo(extra = {}) {
    return { model: 'mock-model', provider: 'mock', lazy: true, desktop_contract: 1, cwd: '/home/mock', tools: {}, skills: {}, ...extra };
  }

  function sessionPayload(s, row) {
    const messages = displayMessages(row);
    return {
      session_id: s.sid, resumed: s.key, message_count: messages.length, messages, messages_omitted: false,
      info: liveInfo({ running: s.running, lazy: false }), inflight: s.inflight ? { ...s.inflight } : null,
      running: s.running, session_key: s.key, started_at: s.createdAt, status: s.running ? 'streaming' : 'idle',
      ...(s.requests.size ? { open_requests: openRequestsOf(s) } : {}),
    };
  }

  const methods = {
    'client.capabilities'(id, params, conn) {
      if ('server_requests' in params) conn.answers = Boolean(params.server_requests);
      return ok(id, { server_requests: [...SERVER_REQUEST_METHODS], declines_not_shown: true });
    },
    'gateway.capabilities'(id) { return ok(id, { per_session_exclusive_submit: false }); },
    ping(id) { return ok(id, { pong: true }); },
    'session.create'(id, params, conn) {
      const key = newStoredId();
      const s = createLive(key, { source: params.source || 'gui' });
      attach(s, conn);
      let messages = [];
      if (Array.isArray(params.messages) && params.messages.length) {
        const row = {
          id: key, title: String(params.title || ''), preview: String(params.messages.find((m) => m.role === 'user')?.text || ''),
          source: s.source, startedAt: clock.now() / 1000, lastActive: clock.now() / 1000,
          messages: params.messages
            .filter((m) => ['user', 'assistant', 'system'].includes(m?.role) && typeof (m.text ?? m.content) === 'string')
            .map((m) => ({ role: m.role, text: m.text ?? m.content, timestamp: clock.now() / 1000 })),
        };
        stored.set(key, row);
        messages = displayMessages(row);
      }
      return ok(id, {
        session_id: s.sid, stored_session_id: key, message_count: messages.length, messages,
        info: liveInfo({ lazy: true }),
      });
    },
    'session.list'(id, params) {
      const limit = Math.max(1, Number(params.limit) || 200);
      const rows = [...stored.values()].sort((a, b) => b.lastActive - a.lastActive).slice(0, limit).map((r) => ({
        id: r.id, title: r.title, preview: r.preview, started_at: r.startedAt, message_count: r.messages.length,
        source: r.source, _lineage_root_id: null,
      }));
      return ok(id, { sessions: rows });
    },
    'session.resume'(id, params, conn) {
      const target = params.session_id;
      if (!target) return err(id, 4006, 'session_id required');
      let s = [...live.values()].find((x) => x.key === target);
      const row = stored.get(target);
      if (!s) {
        if (!row) {
          if (/^\d{8}_\d{6}_/.test(String(target))) { stored.set(target, { id: target, title: '', preview: '', source: 'gui', startedAt: clock.now() / 1000, lastActive: clock.now() / 1000, messages: [] }); }
          else return err(id, 4007, 'session not found');
        }
        s = createLive(target);
      }
      attach(s, conn);
      return ok(id, sessionPayload(s, stored.get(target)));
    },
    'prompt.submit'(id, params, conn) {
      const s = live.get(params.session_id ?? '');
      if (!s) return err(id, 4001, 'session not found');
      if (typeof params.text !== 'string' || !params.text.trim()) return err(id, 4002, 'text is required');
      attach(s, conn);
      if (s.running) {
        if (params.queued) { s.queue.push(params.text); return ok(id, { status: 'queued' }); }
        s.queue.push(params.text);
        s.cancel = true; // default busy mode "interrupt": stop the live turn, run the new one next
        return ok(id, { status: 'queued' });
      }
      setTimeout(() => runTurn(s, params.text), 0);
      return ok(id, { status: 'streaming' });
    },
    'session.interrupt'(id, params) {
      const s = live.get(params.session_id ?? '');
      if (!s) return err(id, 4001, 'session not found');
      s.cancel = true;
      cancelAllRequests(s, 'interrupt');
      return ok(id, { status: 'interrupted' });
    },
    'session.events.since'(id, params) {
      const sid = String(params.session_id ?? '');
      const lastSeen = Number(params.last_seen ?? 0);
      if (!Number.isFinite(lastSeen)) return err(id, -32602, 'invalid params: last_seen must be an integer');
      const s = live.get(sid);
      const events = s ? s.ring.filter((e) => e.seq > lastSeen).map((e) => e.params) : [];
      return ok(id, {
        events, latest_seq: s ? s.seq : 0, truncated: s ? lastSeen < s.evictedThrough : false, count: events.length,
        epoch: state.epoch, open_requests: s ? openRequestsOf(s) : [],
      });
    },
    'session.close'(id, params) {
      const s = live.get(params.session_id ?? '');
      if (!s) return ok(id, { closed: false });
      reap(s, 'session_close');
      return ok(id, { closed: true });
    },
    'approval.respond'(id, params) {
      const s = live.get(params.session_id ?? '');
      let resolved = 0;
      for (const entry of s ? s.requests.values() : []) {
        if (entry.method === 'approval' && (!params.request_id || entry.params.request_id === params.request_id)) {
          s.requests.delete(entry.id); clearTimeout(entry.timer); entry.resolve({ choice: params.choice || 'deny', all: params.all ?? null }); resolved += 1;
        }
      }
      return ok(id, { resolved });
    },
  };

  function onFrame(conn, text) {
    if (state.silent) return;
    let frame;
    try { frame = JSON.parse(text); } catch { sendFrame(conn, err(null, -32700, 'parse error')); return; }
    if (!frame || typeof frame !== 'object') { sendFrame(conn, err(null, -32600, 'invalid request: expected an object')); return; }
    // a response to one of our server requests
    if (!('method' in frame) && 'id' in frame && ('result' in frame || 'error' in frame)) {
      for (const s of live.values()) {
        const entry = s.requests.get(frame.id);
        if (!entry) continue;
        s.requests.delete(frame.id);
        clearTimeout(entry.timer);
        state.seen.answers.push({ method: entry.method, result: frame.result, error: frame.error });
        entry.resolve('error' in frame ? null : (frame.result && typeof frame.result === 'object' ? frame.result : {}));
        return;
      }
      return; // answered too late / unknown id: dropped like the real gateway
    }
    if (frame.method === 'gateway.ping') { sendFrame(conn, ok(frame.id, { ok: true })); return; }
    if (typeof frame.method !== 'string' || !frame.method) { sendFrame(conn, err(frame.id ?? null, -32600, 'invalid request: method must be a non-empty string')); return; }
    const handler = methods[frame.method];
    if (!handler) {
      sendFrame(conn, err(frame.id ?? null, -32601, `unknown method: ${frame.method} — the client and the Hermes backend are out of sync`));
      return;
    }
    let response;
    try { response = handler(frame.id ?? null, frame.params && typeof frame.params === 'object' ? frame.params : {}, conn); }
    catch (e) { cfg.log(`handler crash ${frame.method}: ${e.message}`); response = err(frame.id ?? null, -32603, 'internal error'); }
    if (response) sendFrame(conn, response);
  }

  function onSocket(conn) {
    conn.sessions = new Set();
    conn.answers = false;
    state.sockets.add(conn);
    state.counters.wsAccepted += 1;
    conn.on('message', (text) => onFrame(conn, text));
    if (cfg.wsPingIntervalMs > 0) {
      let lastPong = clock.now();
      conn.on('pong', () => { lastPong = clock.now(); });
      const timer = setInterval(() => {
        if (conn.closed) { clearInterval(timer); return; }
        if (clock.now() - lastPong > cfg.wsPingIntervalMs + cfg.wsPingTimeoutMs) { clearInterval(timer); conn.terminate(); return; }
        conn.ping();
      }, cfg.wsPingIntervalMs);
      timer.unref?.();
      conn.on('close', () => clearInterval(timer));
    }
    conn.on('close', () => {
      state.sockets.delete(conn);
      for (const s of conn.sessions) {
        if (s.conn === conn) { s.conn = null; scheduleOrphanReap(s); }
      }
    });
    sendFrame(conn, {
      jsonrpc: '2.0', method: 'event',
      params: { type: 'gateway.ready', payload: { skin: { name: 'default' }, change_events: true, heartbeat: true, replay_epoch: state.epoch, ...(options.sessionAuthority ? { session_authority: true } : {}) } },
    });
  }

  // ---------------------------------------------------------------- upgrade (credential + origin gates)
  function wsCredential(req, url) {
    const raw = String(req.headers['sec-websocket-protocol'] || '');
    const protocols = raw.split(',').map((p) => p.trim()).filter(Boolean);
    const ticketProtocols = protocols.filter((p) => p.startsWith(TICKET_PROTOCOL_PREFIX));
    if (ticketProtocols.length) {
      if (!protocols.includes(GATEWAY_PROTOCOL) || ticketProtocols.length !== 1) return { reason: 'ticket_invalid' };
      const ticket = ticketProtocols[0].slice(TICKET_PROTOCOL_PREFIX.length);
      if (!ticket) return { reason: 'ticket_invalid' };
      return consumeTicket(ticket) ? { ok: true, protocol: GATEWAY_PROTOCOL } : { reason: 'ticket_invalid' };
    }
    const ticket = url.searchParams.get('ticket');
    if (ticket) return consumeTicket(ticket) ? { ok: true, protocol: null } : { reason: 'ticket_invalid' };
    const token = url.searchParams.get('token');
    if (token) return unsign(token, 'access') && !state.failAuth ? { ok: true, protocol: null } : { reason: 'token_invalid' };
    return { reason: 'no_credential' };
  }

  function originAllowed(req) {
    const origin = req.headers.origin;
    if (!origin) return true;
    let parsed;
    try { parsed = new URL(origin); } catch { return false; }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return true; // chrome-extension://, file://, null
    return LOOPBACK_HOSTS.has(hostHeaderName(parsed.host)) || LOOPBACK_HOSTS.has(parsed.hostname);
  }

  const server = http.createServer(async (req, res) => {
    try { await handleHttp(req, res); }
    catch (e) { cfg.log(`http crash: ${e.stack}`); if (!res.headersSent) httpError(res, 500, 'internal error'); else res.end(); }
  });

  server.on('upgrade', (req, socket) => {
    const url = new URL(req.url, 'http://mock');
    const peerOk = LOOPBACK_PEERS.has(req.socket.remoteAddress || '');
    if (url.pathname !== '/api/ws' || !peerOk || !LOOPBACK_HOSTS.has(hostHeaderName(req.headers.host))) { state.counters.wsRefused += 1; rejectUpgrade(socket, 403); return; }
    if (state.refuseWs) { state.counters.wsRefused += 1; rejectUpgrade(socket, 503, 'Service Unavailable'); return; }
    const credential = wsCredential(req, url);
    state.seen.wsOrigins.push(req.headers.origin ?? null);
    if (!credential.ok || state.failAuth || !originAllowed(req)) { state.counters.wsRefused += 1; rejectUpgrade(socket, 403); return; }
    const conn = acceptUpgrade(req, socket, credential.protocol);
    if (conn) onSocket(conn);
  });

  // ---------------------------------------------------------------- HTTP routes
  async function handleHttp(req, res) {
    const url = new URL(req.url, 'http://mock');
    const path = url.pathname;
    if (!LOOPBACK_PEERS.has(req.socket.remoteAddress || '') || !LOOPBACK_HOSTS.has(hostHeaderName(req.headers.host))) {
      send(res, 403, { detail: 'Invalid Host header' });
      return;
    }
    if (path.startsWith('/__mock/')) {
      if (!cfg.control) { send(res, 404, { detail: 'Not Found' }); return; }
      send(res, 200, control.http(path.slice('/__mock/'.length), url.searchParams));
      return;
    }
    // public routes
    if (path === '/login' && req.method === 'GET') { state.counters.loginPageLoads += 1; send(res, 200, LOGIN_HTML); return; }
    if (path === '/api/auth/providers' && req.method === 'GET') {
      send(res, 200, { providers: [{ name: 'basic', display_name: 'Username & Password', supports_password: true }] });
      return;
    }
    if (path === '/api/status' && req.method === 'GET') { send(res, 200, { version: 'mock-2026.9.24', gateway_running: false }); return; }
    if (path === '/auth/password-login' && req.method === 'POST') { await passwordLogin(req, res); return; }
    if (path === '/auth/native/authorize' && req.method === 'GET') { nativeAuthorize(req, res, url); return; }
    if (path === '/auth/native/token' && req.method === 'POST') { await nativeToken(req, res); return; }
    if (path === '/auth/native/refresh' && req.method === 'POST') { await nativeRefresh(req, res); return; }
    if (path === '/auth/logout' && req.method === 'POST') {
      send(res, 302, '', { Location: '/login', 'Set-Cookie': [...clearSessionCookies(), ...clearPkceCookies()] });
      return;
    }
    const isPublic = PUBLIC_API_PATHS.has(path) || GATE_PUBLIC_PREFIXES.some((p) => path === p || path.startsWith(p));
    if (isPublic) { httpError(res, 404, 'Not Found'); return; }

    // gated routes
    state.seen.apiCookieHeaders.push({ path, origin: req.headers.origin ?? null, hasCookie: Boolean(req.headers.cookie), hasBearer: Boolean(req.headers.authorization) });
    const outcome = authenticate(req);
    if (!outcome.ok) { unauthorized(req, res, outcome); return; }
    const extraHeaders = outcome.rotated ? { 'Set-Cookie': sessionCookies(outcome.rotated) } : {};
    if (path === '/api/auth/me' && req.method === 'GET') {
      send(res, 200, { user_id: outcome.user, email: '', display_name: outcome.user, org_id: '', provider: 'basic', expires_at: outcome.exp }, extraHeaders);
      return;
    }
    if (path === '/api/auth/ws-ticket' && req.method === 'POST') {
      send(res, 200, { ticket: mintTicket(outcome.user), ttl_seconds: cfg.ticketTtlSeconds }, extraHeaders);
      return;
    }
    if (path === '/' && req.method === 'GET') { send(res, 200, '<!doctype html><title>Hermes mock</title><h1>Hermes dashboard (mock)</h1>', extraHeaders); return; }
    httpError(res, 404, 'Not Found', extraHeaders);
  }

  function passwordRateLimited(ip) {
    const now = clock.now() / 1000;
    const bucket = (state.passwordAttempts.get(ip) ?? []).filter((t) => t > now - 60);
    if (bucket.length >= 10) { state.passwordAttempts.set(ip, bucket); return true; }
    bucket.push(now);
    state.passwordAttempts.set(ip, bucket);
    return false;
  }

  function readPkceCookie(req) {
    const raw = parseCookies(req.headers.cookie).hermes_session_pkce;
    if (!raw) return {};
    try { return JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')); } catch { return {}; }
  }

  async function passwordLogin(req, res) {
    const body = await readJson(req, res);
    if (body === undefined) return;
    const bad = ['provider', 'username', 'password'].filter((f) => typeof body[f] !== 'string');
    if (bad.length) { // FastAPI/pydantic validation error shape
      send(res, 422, { detail: bad.map((f) => ({ type: f in body ? 'string_type' : 'missing', loc: ['body', f], msg: f in body ? 'Input should be a valid string' : 'Field required', input: f in body ? body[f] : body })) });
      return;
    }
    if (passwordRateLimited(clientIp(req))) { httpError(res, 429, 'Too many login attempts. Try again shortly.'); return; }
    if (body.provider !== 'basic') { httpError(res, 404, 'Unknown provider'); return; }
    const pkce = readPkceCookie(req);
    const brokerState = pkce.broker || '';
    if (brokerState && pkce.provider !== body.provider) {
      httpError(res, 400, 'This native sign-in was started for a different provider; use that provider\'s form or restart sign-in.');
      return;
    }
    const userOk = body.username === TEST_USERNAME;
    const passOk = body.password === TEST_PASSWORD;
    if (!(userOk && passOk) || state.failAuth) { httpError(res, 401, 'Invalid credentials'); return; }
    state.counters.logins += 1;
    const session = mintSession(TEST_USERNAME);
    if (brokerState) {
      gcTickets();
      const pending = state.pending.get(brokerState);
      if (!pending) { httpError(res, 400, 'Native login expired or unknown; restart sign-in.'); return; }
      state.pending.delete(brokerState);
      const code = crypto.randomBytes(32).toString('base64url');
      state.codes.set(code, { exp: nowSeconds() + 120, challenge: pending.challenge, session });
      const sep = pending.redirectUri.includes('?') ? '&' : '?';
      const next = `${pending.redirectUri}${sep}${new URLSearchParams({ code, state: pending.clientState })}`;
      send(res, 200, { ok: true, next }, { 'Set-Cookie': clearPkceCookies() });
      return;
    }
    const next = typeof body.next === 'string' && body.next.startsWith('/') && !body.next.startsWith('//') ? body.next : '/';
    send(res, 200, { ok: true, next }, { 'Set-Cookie': sessionCookies(session) });
  }

  function nativeAuthorize(req, res, url) {
    const q = url.searchParams;
    if ((q.get('code_challenge_method') || '').toUpperCase() !== 'S256') { httpError(res, 400, 'code_challenge_method must be S256'); return; }
    if (!q.get('code_challenge')) { httpError(res, 400, 'code_challenge required'); return; }
    const redirect = validateLoopbackRedirect(q.get('redirect_uri') || '');
    if (redirect.error) { httpError(res, 400, redirect.error); return; }
    gcTickets();
    const ip = clientIp(req);
    const mine = [...state.pending.values()].filter((p) => p.ip === ip).length;
    if (mine >= 8) { httpError(res, 503, 'too many pending native authorizations from this address'); return; }
    const broker = crypto.randomBytes(32).toString('base64url');
    state.pending.set(broker, {
      challenge: q.get('code_challenge'), redirectUri: redirect.uri, clientState: q.get('state') || '', ip, exp: nowSeconds() + 600,
    });
    const payload = b64url(JSON.stringify({ broker, provider: 'basic' }));
    send(res, 302, '', { Location: '/login', 'Set-Cookie': [cookieLine('hermes_session_pkce', payload, 600)] });
  }

  async function nativeToken(req, res) {
    const body = await readJson(req, res);
    if (body === undefined) return;
    if (typeof body.code !== 'string' || typeof body.code_verifier !== 'string') { send(res, 422, { detail: 'code and code_verifier are required' }); return; }
    gcTickets();
    const issued = state.codes.get(body.code);
    state.codes.delete(body.code); // consumed on every path: no verifier oracle, no replay
    if (!issued || state.failAuth || issued.challenge !== s256(body.code_verifier)) { httpError(res, 400, 'Invalid or expired authorization code.'); return; }
    send(res, 200, bearerPayload(issued.session));
  }

  async function nativeRefresh(req, res) {
    const body = await readJson(req, res);
    if (body === undefined) return;
    if (!body.refresh_token) { httpError(res, 400, 'refresh_token required'); return; }
    const payload = state.failAuth ? null : unsign(body.refresh_token, 'refresh');
    if (!payload) {
      send(res, 401, { error: 'session_expired', detail: 'Refresh token expired or invalid; start a new sign-in.' });
      return;
    }
    state.counters.refreshes += 1;
    send(res, 200, bearerPayload(mintSession(payload.sub)));
  }

  // ---------------------------------------------------------------- test hooks
  const control = {
    clock,
    state,
    counters: state.counters,
    advance(ms) { clock.advance(ms); },
    setFailAuth(on = true) { state.failAuth = Boolean(on); },
    setSilent(on = true) { state.silent = Boolean(on); },
    setRefuseWs(on = true) { state.refuseWs = Boolean(on); },
    /** Cable pulled: every open socket dies without a close frame. */
    dropAll() { for (const c of [...state.sockets]) c.terminate(); },
    closeAll(code = 1011, reason = 'server restart') { for (const c of [...state.sockets]) c.close(code, reason); },
    /** Backend restart: new replay epoch, every live session gone, stored sessions survive. */
    restartBackend() {
      state.epoch = randomHex(16);
      for (const s of [...live.values()]) reap(s, 'backend_restart');
      control.dropAll();
    },
    /** The gateway lets go of every live chat (reaper, idle limit) while sockets stay up. */
    reapAll() { for (const s of [...live.values()]) reap(s, 'test_reap'); },
    socketCount: () => state.sockets.size,
    liveSessions: () => [...live.values()].map((s) => ({ sid: s.sid, key: s.key, running: s.running, attached: Boolean(s.conn && !s.conn.closed), seq: s.seq, requests: s.requests.size })),
    storedSessions: () => [...stored.keys()],
    storedMessages: (key) => (stored.get(key)?.messages ?? []).map((m) => ({ ...m })),
    /** Answer the newest pending approval as if another device did. */
    http(name, params) {
      switch (name) {
        case 'state': return { sockets: state.sockets.size, live: control.liveSessions(), stored: stored.size, counters: state.counters, epoch: state.epoch, failAuth: state.failAuth, silent: state.silent };
        case 'drop': control.dropAll(); return { ok: true };
        case 'close': control.closeAll(Number(params.get('code') || 1011)); return { ok: true };
        case 'advance': control.advance(Number(params.get('ms') || 0)); return { ok: true, now: clock.now() };
        case 'fail-auth': control.setFailAuth(params.get('on') !== '0'); return { ok: true };
        case 'silent': control.setSilent(params.get('on') !== '0'); return { ok: true };
        case 'refuse-ws': control.setRefuseWs(params.get('on') !== '0'); return { ok: true };
        case 'restart': control.restartBackend(); return { ok: true };
        default: return { error: `unknown control ${name}` };
      }
    },
  };

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port ?? 0, listenHost, resolve);
  });
  const address = server.address();
  if (typeof address !== 'object' || !address || !LOOPBACK_PEERS.has(address.address) && address.address !== '::1') {
    server.close();
    throw new Error(`The Hermes mock bound a non-loopback address (${address && address.address}). Refusing to run.`);
  }
  const urlHost = address.address === '::1' ? '[::1]' : address.address;
  const origin = `http://${urlHost}:${address.port}`;

  return {
    url: origin,
    host: address.address,
    port: address.port,
    control,
    clock,
    async close() {
      for (const s of live.values()) { clearTimeout(s.detachedTimer); for (const e of s.requests.values()) clearTimeout(e.timer); s.cancel = true; }
      for (const c of [...state.sockets]) c.terminate();
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

// CLI: node server.mjs [--port N] [--host 127.0.0.1] [--access-ttl SECONDS]
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  const arg = (name, fallback) => { const i = args.indexOf(`--${name}`); return i >= 0 && args[i + 1] ? args[i + 1] : fallback; };
  try {
    const mock = await startMock({
      host: arg('host', '127.0.0.1'), port: Number(arg('port', 0)),
      accessTtlSeconds: arg('access-ttl') ? Number(arg('access-ttl')) : undefined,
      log: (m) => console.error(`[mock] ${m}`),
    });
    console.log(`Hermes mock listening on ${mock.url}`);
    console.log(`Fake sign-in: ${TEST_USERNAME} / ${TEST_PASSWORD} (loopback only)`);
    const stop = async () => { await mock.close(); process.exit(0); };
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
  } catch (e) {
    console.error(e.message);
    process.exit(1);
  }
}
