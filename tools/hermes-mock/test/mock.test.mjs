// Sanity for the mock itself: it must stay faithful to what was verified against the Hermes source.
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import net from 'node:net';
import { startMock, assertLoopback, TEST_PASSWORD, TEST_USERNAME, GATEWAY_PROTOCOL, TICKET_PROTOCOL_PREFIX, SERVER_REQUEST_METHODS } from '../server.mjs';
import { waitFor } from './helpers.mjs';

const json = { 'content-type': 'application/json' };
const post = (body, headers = {}) => ({ method: 'POST', headers: { ...json, ...headers }, body: JSON.stringify(body) });
const b64url = (b) => Buffer.from(b).toString('base64url');

async function login(mock, extra = {}) {
  const r = await fetch(`${mock.url}/auth/password-login`, post({ provider: 'basic', username: TEST_USERNAME, password: TEST_PASSWORD, next: '', ...extra }));
  return { r, cookie: r.headers.getSetCookie().map((c) => c.split(';')[0]).join('; '), setCookie: r.headers.getSetCookie() };
}

function upgrade(mock, path, headers = {}) {
  return new Promise((resolve) => {
    const req = http.request(mock.url + path, { headers: { Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Version': '13', 'Sec-WebSocket-Key': crypto.randomBytes(16).toString('base64'), ...headers } });
    req.on('response', (res) => resolve({ status: res.statusCode }));
    req.on('upgrade', (res, socket) => { socket.destroy(); resolve({ status: res.statusCode, protocol: res.headers['sec-websocket-protocol'] }); });
    req.on('error', () => resolve({ status: 'error' }));
    req.end();
  });
}

async function ticket(mock, cookie) {
  return (await (await fetch(`${mock.url}/api/auth/ws-ticket`, { method: 'POST', headers: { cookie } })).json()).ticket;
}

function gatewayClient(mock, ticketValue) {
  const ws = new WebSocket(`${mock.url.replace('http', 'ws')}/api/ws`, [GATEWAY_PROTOCOL, TICKET_PROTOCOL_PREFIX + ticketValue]);
  const frames = [];
  const waiters = new Map();
  let id = 0;
  ws.onmessage = (e) => {
    const f = JSON.parse(e.data);
    frames.push(f);
    if (f.id !== undefined && waiters.has(f.id)) { waiters.get(f.id)(f); waiters.delete(f.id); }
  };
  const opened = new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = () => reject(new Error('socket error')); });
  const rpc = (method, params = {}) => new Promise((resolve) => { id += 1; waiters.set(id, resolve); ws.send(JSON.stringify({ jsonrpc: '2.0', id, method, params })); });
  const events = (type) => frames.filter((f) => f.method === 'event' && (!type || f.params.type === type)).map((f) => f.params);
  return { ws, frames, rpc, opened, events, close: () => ws.close() };
}

test('only ever binds loopback', async () => {
  for (const host of ['0.0.0.0', '::', '192.168.1.20', '', 'example.com', 'evo.local']) {
    assert.throws(() => assertLoopback(host), /only binds loopback/, host);
    await assert.rejects(startMock({ host }), /only binds loopback/, host);
  }
  const mock = await startMock({ host: 'localhost' });
  try {
    assert.equal(mock.host, '127.0.0.1');
    // a foreign Host header (DNS rebinding style) is refused
    const status = await new Promise((resolve) => {
      const req = http.request({ host: '127.0.0.1', port: mock.port, path: '/login', headers: { Host: 'evil.example' } }, (res) => { res.resume(); resolve(res.statusCode); });
      req.end();
    });
    assert.equal(status, 403);
    assert.equal((await fetch(`${mock.url}/login`)).status, 200);
  } finally { await mock.close(); }
});

test('login page, providers and password login set the same cookies the gateway does', async (t) => {
  const mock = await startMock();
  t.after(() => mock.close());
  const page = await (await fetch(`${mock.url}/login`)).text();
  assert.match(page, /provider-form/);
  assert.match(page, /\/auth\/password-login/);
  assert.deepEqual((await (await fetch(`${mock.url}/api/auth/providers`)).json()).providers[0], { name: 'basic', display_name: 'Username & Password', supports_password: true });
  const bad = await fetch(`${mock.url}/auth/password-login`, post({ provider: 'basic', username: TEST_USERNAME, password: 'wrong' }));
  assert.equal(bad.status, 401);
  assert.deepEqual(await bad.json(), { detail: 'Invalid credentials' });
  assert.equal((await fetch(`${mock.url}/auth/password-login`, post({ provider: 'nope', username: TEST_USERNAME, password: TEST_PASSWORD }))).status, 404);
  const { r, setCookie } = await login(mock);
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), { ok: true, next: '/' });
  const names = setCookie.map((c) => c.split('=')[0]).sort();
  assert.deepEqual(names, ['hermes_session_at', 'hermes_session_provider', 'hermes_session_rt']);
  for (const c of setCookie) assert.match(c, /HttpOnly/), assert.match(c, /SameSite=lax/i), assert.match(c, /Path=\//), assert.doesNotMatch(c, /Secure/);
  assert.match(setCookie.find((c) => c.startsWith('hermes_session_at')), /Max-Age=43200/);
  assert.match(setCookie.find((c) => c.startsWith('hermes_session_rt')), /Max-Age=2592000/);
});

test('password login is rate limited like the gateway (10 a minute)', async (t) => {
  const mock = await startMock();
  t.after(() => mock.close());
  let last;
  for (let i = 0; i < 11; i += 1) last = await fetch(`${mock.url}/auth/password-login`, post({ provider: 'basic', username: TEST_USERNAME, password: 'x' }));
  assert.equal(last.status, 429);
  mock.clock.advance(61000);
  assert.equal((await fetch(`${mock.url}/auth/password-login`, post({ provider: 'basic', username: TEST_USERNAME, password: 'x' }))).status, 401);
});

test('gate: cookies, bearer, transparent refresh, expiry, revocation', async (t) => {
  const mock = await startMock();
  t.after(() => mock.close());
  const anon = await fetch(`${mock.url}/api/auth/me`);
  assert.equal(anon.status, 401);
  assert.deepEqual(await anon.json(), { error: 'unauthenticated', detail: 'Unauthorized', reason: 'no_cookie', login_url: '/login' });
  const html = await fetch(`${mock.url}/`, { redirect: 'manual' });
  assert.equal(html.status, 302);
  assert.equal(html.headers.get('location'), '/login?next=%2F');
  const { cookie } = await login(mock);
  const me = await fetch(`${mock.url}/api/auth/me`, { headers: { cookie } });
  assert.equal(me.status, 200);
  assert.equal((await me.json()).provider, 'basic');
  // bad bearer is "session_expired" (the desktop refreshes on this)
  const badBearer = await fetch(`${mock.url}/api/auth/me`, { headers: { authorization: 'Bearer junk' } });
  assert.equal(badBearer.status, 401);
  assert.equal((await badBearer.json()).error, 'session_expired');
  // access cookie gone, refresh cookie alive: served, and rotated cookies come back
  const rtOnly = cookie.split('; ').filter((c) => c.startsWith('hermes_session_rt')).join('; ');
  const refreshed = await fetch(`${mock.url}/api/auth/me`, { headers: { cookie: rtOnly } });
  assert.equal(refreshed.status, 200);
  assert.ok(refreshed.headers.getSetCookie().some((c) => c.startsWith('hermes_session_at=')));
  // after 13 h the 12 h access token is dead and the cookie path refreshes
  mock.clock.advance(13 * 3600 * 1000);
  const later = await fetch(`${mock.url}/api/auth/me`, { headers: { cookie } });
  assert.equal(later.status, 200);
  assert.ok(later.headers.getSetCookie().some((c) => c.startsWith('hermes_session_at=')));
  // after 31 days nothing works and the cookies are cleared
  mock.clock.advance(31 * 24 * 3600 * 1000);
  const dead = await fetch(`${mock.url}/api/auth/me`, { headers: { cookie } });
  assert.equal(dead.status, 401);
  assert.equal((await dead.json()).error, 'session_expired');
  assert.ok(dead.headers.getSetCookie().some((c) => /^hermes_session_at=;.*Max-Age=0/.test(c)));
  // auth failure mode
  const fresh = await login(mock);
  mock.control.setFailAuth(true);
  assert.equal((await fetch(`${mock.url}/api/auth/me`, { headers: { cookie: fresh.cookie } })).status, 401);
});

test('tickets are 30 s and single use; the upgrade gate matches the gateway', async (t) => {
  const mock = await startMock();
  t.after(() => mock.close());
  assert.equal((await fetch(`${mock.url}/api/auth/ws-ticket`, { method: 'POST' })).status, 401);
  const { cookie } = await login(mock);
  const res = await (await fetch(`${mock.url}/api/auth/ws-ticket`, { method: 'POST', headers: { cookie } })).json();
  assert.equal(res.ttl_seconds, 30);
  assert.ok(res.ticket.length >= 43);
  const proto = `${GATEWAY_PROTOCOL}, ${TICKET_PROTOCOL_PREFIX}${res.ticket}`;
  const ok = await upgrade(mock, '/api/ws', { 'Sec-WebSocket-Protocol': proto, Origin: 'chrome-extension://abcdef' });
  assert.equal(ok.status, 101);
  assert.equal(ok.protocol, GATEWAY_PROTOCOL, 'only the public protocol is echoed, never the ticket');
  assert.equal((await upgrade(mock, '/api/ws', { 'Sec-WebSocket-Protocol': proto })).status, 403, 'single use');
  // refused upgrades are plain 403s, whatever the reason
  assert.equal((await upgrade(mock, '/api/ws')).status, 403, 'no credential');
  assert.equal((await upgrade(mock, '/api/ws', { 'Sec-WebSocket-Protocol': `${GATEWAY_PROTOCOL}, ${TICKET_PROTOCOL_PREFIX}nope` })).status, 403);
  assert.equal((await upgrade(mock, '/api/ws', { 'Sec-WebSocket-Protocol': `${TICKET_PROTOCOL_PREFIX}${await ticket(mock, cookie)}` })).status, 403, 'ticket protocol alone is invalid');
  assert.equal((await upgrade(mock, '/api/ws', { 'Sec-WebSocket-Protocol': `${GATEWAY_PROTOCOL}, ${TICKET_PROTOCOL_PREFIX}${await ticket(mock, cookie)}`, Origin: 'http://evil.example' })).status, 403, 'web origin must match host');
  // ?ticket= is accepted too, with no protocol echoed
  const viaQuery = await upgrade(mock, `/api/ws?ticket=${await ticket(mock, cookie)}`);
  assert.equal(viaQuery.status, 101);
  assert.equal(viaQuery.protocol, undefined);
  // expiry
  const stale = await ticket(mock, cookie);
  mock.clock.advance(31000);
  assert.equal((await upgrade(mock, '/api/ws', { 'Sec-WebSocket-Protocol': `${GATEWAY_PROTOCOL}, ${TICKET_PROTOCOL_PREFIX}${stale}` })).status, 403);
  // an access token as ?token= works, like a remote desktop connection
  const login2 = await (await fetch(`${mock.url}/auth/password-login`, post({ provider: 'basic', username: TEST_USERNAME, password: TEST_PASSWORD }))).headers.getSetCookie();
  const access = login2.find((c) => c.startsWith('hermes_session_at=')).split(';')[0].split('=').slice(1).join('=');
  assert.equal((await upgrade(mock, `/api/ws?token=${access}`)).status, 101);
  mock.control.setRefuseWs(true);
  assert.equal((await upgrade(mock, `/api/ws?ticket=${await ticket(mock, cookie)}`)).status, 503);
});

test('gateway: ready first, capabilities, ping, unknown methods, sessions, streaming with seq', async (t) => {
  const mock = await startMock({ streamDelayMs: 1 });
  t.after(() => mock.close());
  const { cookie } = await login(mock);
  const g = gatewayClient(mock, await ticket(mock, cookie));
  await g.opened;
  await waitFor(() => g.frames.length, { what: 'ready frame' });
  assert.equal(g.frames[0].method, 'event');
  assert.equal(g.frames[0].params.type, 'gateway.ready');
  assert.equal(g.frames[0].params.payload.heartbeat, true);
  assert.equal(typeof g.frames[0].params.payload.replay_epoch, 'string');
  assert.equal(g.frames[0].params.seq, undefined, 'session-less events are not sequenced');
  const caps = (await g.rpc('client.capabilities', { server_requests: true })).result;
  assert.deepEqual(caps.server_requests, SERVER_REQUEST_METHODS);
  assert.equal(caps.declines_not_shown, true);
  assert.deepEqual((await g.rpc('gateway.ping')).result, { ok: true });
  assert.equal((await g.rpc('nope')).error.code, -32601);
  assert.equal((await g.rpc('prompt.submit', { session_id: 'deadbeef', text: 'x' })).error.code, 4001);
  assert.equal((await g.rpc('session.resume', {})).error.code, 4006);
  assert.equal((await g.rpc('session.resume', { session_id: 'missing' })).error.code, 4007);
  const created = (await g.rpc('session.create', {})).result;
  assert.match(created.session_id, /^[0-9a-f]{8}$/);
  assert.equal(created.message_count, 0);
  assert.equal((await g.rpc('session.list')).result.sessions.length, 0, 'no stored row until the first prompt');
  assert.equal((await g.rpc('prompt.submit', { session_id: created.session_id, text: 'hi' })).result.status, 'streaming');
  await waitFor(() => g.events('message.complete').length, { what: 'message.complete' });
  const seqs = g.events().filter((e) => e.session_id === created.session_id).map((e) => e.seq);
  assert.deepEqual(seqs, seqs.map((_, i) => i + 1), 'per-session seq starts at 1 and has no gaps');
  const list = (await g.rpc('session.list', { limit: 10 })).result.sessions;
  assert.equal(list.length, 1);
  assert.deepEqual(Object.keys(list[0]).sort(), ['_lineage_root_id', 'id', 'message_count', 'preview', 'source', 'started_at', 'title']);
  const since = (await g.rpc('session.events.since', { session_id: created.session_id, last_seen: 2 })).result;
  assert.equal(since.events[0].seq, 3);
  assert.equal(since.truncated, false);
  assert.equal(since.latest_seq, seqs.length);
  assert.deepEqual(since.open_requests, []);
  g.close();
});

test('replay ring truncates and says so', async (t) => {
  const mock = await startMock({ streamDelayMs: 1, ringMax: 5 });
  t.after(() => mock.close());
  const { cookie } = await login(mock);
  const g = gatewayClient(mock, await ticket(mock, cookie));
  await g.opened;
  const created = (await g.rpc('session.create', {})).result;
  await g.rpc('prompt.submit', { session_id: created.session_id, text: 'slow words' });
  await waitFor(() => g.events('message.complete').length, { timeout: 6000, what: 'turn end' });
  const since = (await g.rpc('session.events.since', { session_id: created.session_id, last_seen: 1 })).result;
  assert.equal(since.truncated, true);
  assert.equal(since.events.length, 5);
  g.close();
});

test('server requests: id shape, answer, cancel on interrupt, reconnect lists them', async (t) => {
  const mock = await startMock({ streamDelayMs: 1 });
  t.after(() => mock.close());
  const { cookie } = await login(mock);
  const g = gatewayClient(mock, await ticket(mock, cookie));
  await g.opened;
  await g.rpc('client.capabilities', { server_requests: true });
  const created = (await g.rpc('session.create', {})).result;
  await g.rpc('prompt.submit', { session_id: created.session_id, text: 'approve this' });
  const req = await waitFor(() => g.frames.find((f) => f.method === 'approval'), { what: 'approval request' });
  assert.match(req.id, /^srq-[0-9a-f]{12}$/);
  assert.equal(req.params.session_id, created.session_id);
  assert.deepEqual(req.params.choices, ['once', 'session', 'always', 'deny']);
  const listed = (await g.rpc('session.events.since', { session_id: created.session_id, last_seen: 0 })).result.open_requests;
  assert.deepEqual(listed.map((r) => r.id), [req.id]);
  assert.equal(listed[0].method, 'approval');
  await g.rpc('session.interrupt', { session_id: created.session_id });
  const cancel = await waitFor(() => g.events('request.cancel')[0], { what: 'request.cancel' });
  assert.deepEqual(cancel.payload, { id: req.id, method: 'approval', reason: 'interrupt' });
  assert.equal(g.events('approval.cancelled')[0].payload.cancelled_count, 1);
  g.ws.send(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: { choice: 'once' } })); // too late: dropped, no crash
  await waitFor(() => g.events('message.complete').length, { what: 'turn end' });
  assert.equal(g.events('message.complete')[0].payload.status, 'interrupted');
  // a client that never advertised server requests is not asked at all
  const quiet = gatewayClient(mock, await ticket(mock, cookie));
  await quiet.opened;
  const created2 = (await quiet.rpc('session.create', {})).result;
  await quiet.rpc('prompt.submit', { session_id: created2.session_id, text: 'approve this' });
  await waitFor(() => quiet.events('message.complete').length, { what: 'unasked turn end' });
  assert.equal(quiet.frames.some((f) => f.method === 'approval'), false);
  g.close();
  quiet.close();
});

test('a dropped socket leaves the chat live for a while, then it is reaped', async (t) => {
  const mock = await startMock({ streamDelayMs: 1, orphanGraceMs: 150 });
  t.after(() => mock.close());
  const { cookie } = await login(mock);
  const g = gatewayClient(mock, await ticket(mock, cookie));
  await g.opened;
  const created = (await g.rpc('session.create', {})).result;
  await g.rpc('prompt.submit', { session_id: created.session_id, text: 'hello' });
  await waitFor(() => g.events('message.complete').length, { what: 'turn end' });
  mock.control.dropAll();
  await waitFor(() => mock.control.socketCount() === 0, { what: 'socket gone' });
  assert.equal(mock.control.liveSessions().length, 1, 'still live inside the grace window');
  await waitFor(() => mock.control.liveSessions().length === 0, { what: 'reaped after grace' });
  // resuming the stored id brings it back under a new runtime id
  const g2 = gatewayClient(mock, await ticket(mock, cookie));
  await g2.opened;
  const resumed = (await g2.rpc('session.resume', { session_id: created.stored_session_id })).result;
  assert.notEqual(resumed.session_id, created.session_id);
  assert.equal(resumed.session_key, created.stored_session_id);
  assert.deepEqual(resumed.messages.map((m) => m.role), ['user', 'assistant']);
  g2.close();
});

test('native flow: PKCE, loopback only, single use codes, refresh', async (t) => {
  const mock = await startMock();
  t.after(() => mock.close());
  const verifier = b64url(crypto.randomBytes(32));
  const challenge = b64url(crypto.createHash('sha256').update(verifier).digest());
  const q = (o) => `?${new URLSearchParams({ code_challenge: challenge, code_challenge_method: 'S256', redirect_uri: 'http://127.0.0.1:5123/cb', state: 'st', ...o })}`;
  const get = (o) => fetch(`${mock.url}/auth/native/authorize${q(o)}`, { redirect: 'manual' });
  assert.equal((await get({ code_challenge_method: 'plain' })).status, 400);
  assert.equal((await get({ redirect_uri: 'http://localhost:5123/cb' })).status, 400, 'IP literals only');
  assert.equal((await get({ redirect_uri: 'https://127.0.0.1:5123/cb' })).status, 400);
  assert.equal((await get({ redirect_uri: 'http://evil.example/cb' })).status, 400);
  const authorize = await get({});
  assert.equal(authorize.status, 302);
  assert.equal(authorize.headers.get('location'), '/login');
  const pkceCookie = authorize.headers.getSetCookie()[0].split(';')[0];
  assert.match(pkceCookie, /^hermes_session_pkce=/);
  const done = await fetch(`${mock.url}/auth/password-login`, post({ provider: 'basic', username: TEST_USERNAME, password: TEST_PASSWORD }, { cookie: pkceCookie }));
  const { next } = await done.json();
  assert.ok(!done.headers.getSetCookie().some((c) => c.startsWith('hermes_session_at=') && !/Max-Age=0/.test(c)), 'no session cookies on the native path');
  const url = new URL(next);
  assert.equal(url.origin, 'http://127.0.0.1:5123');
  assert.equal(url.searchParams.get('state'), 'st');
  const code = url.searchParams.get('code');
  assert.equal((await fetch(`${mock.url}/auth/native/token`, post({ code, code_verifier: 'wrong'.repeat(9) }))).status, 400);
  assert.equal((await fetch(`${mock.url}/auth/native/token`, post({ code, code_verifier: verifier }))).status, 400, 'a wrong verifier burns the code');
  const a2 = await get({ state: 's2' });
  const n2 = await (await fetch(`${mock.url}/auth/password-login`, post({ provider: 'basic', username: TEST_USERNAME, password: TEST_PASSWORD }, { cookie: a2.headers.getSetCookie()[0].split(';')[0] }))).json();
  const tokens = await (await fetch(`${mock.url}/auth/native/token`, post({ code: new URL(n2.next).searchParams.get('code'), code_verifier: verifier }))).json();
  assert.deepEqual(Object.keys(tokens).sort(), ['access_token', 'expires_at', 'provider', 'refresh_token', 'token_type', 'user_id']);
  assert.equal(tokens.token_type, 'Bearer');
  assert.equal((await fetch(`${mock.url}/api/auth/me`, { headers: { authorization: `Bearer ${tokens.access_token}` } })).status, 200);
  const rotated = await (await fetch(`${mock.url}/auth/native/refresh`, post({ refresh_token: tokens.refresh_token, provider: 'basic' }))).json();
  assert.ok(rotated.access_token);
  const bad = await fetch(`${mock.url}/auth/native/refresh`, post({ refresh_token: 'junk', provider: 'basic' }));
  assert.equal(bad.status, 401);
  assert.equal((await bad.json()).error, 'session_expired');
  assert.equal((await fetch(`${mock.url}/auth/native/refresh`, post({ refresh_token: '' }))).status, 400);
});

test('control hooks: silent, restart, advance, http', async (t) => {
  const mock = await startMock({ streamDelayMs: 1 });
  t.after(() => mock.close());
  const { cookie } = await login(mock);
  const g = gatewayClient(mock, await ticket(mock, cookie));
  await g.opened;
  mock.control.setSilent(true);
  const quiet = await Promise.race([g.rpc('gateway.ping').then(() => 'answered'), new Promise((r) => setTimeout(() => r('silent'), 150))]);
  assert.equal(quiet, 'silent');
  mock.control.setSilent(false);
  const epoch = mock.control.state.epoch;
  const created = (await g.rpc('session.create', {})).result;
  assert.ok(created);
  assert.equal((await (await fetch(`${mock.url}/__mock/state`)).json()).sockets, 1);
  mock.control.restartBackend();
  assert.notEqual(mock.control.state.epoch, epoch);
  await waitFor(() => mock.control.socketCount() === 0, { what: 'sockets dropped by restart' });
  assert.equal(mock.control.liveSessions().length, 0);
  const off = await startMock({ control: false });
  assert.equal((await fetch(`${off.url}/__mock/state`)).status, 404);
  await off.close();
});

test('the websocket layer handles fragments, big frames and pings', async (t) => {
  const mock = await startMock();
  t.after(() => mock.close());
  const { cookie } = await login(mock);
  const t1 = await ticket(mock, cookie);
  const socket = net.connect(mock.port, '127.0.0.1');
  const key = crypto.randomBytes(16).toString('base64');
  socket.write(`GET /api/ws?ticket=${t1} HTTP/1.1\r\nHost: 127.0.0.1:${mock.port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`);
  const chunks = [];
  socket.on('data', (c) => chunks.push(c));
  await waitFor(() => Buffer.concat(chunks).toString('latin1').includes('gateway.ready'), { what: 'handshake and ready frame' });
  const maskFrame = (opcode, fin, payload) => {
    const mask = crypto.randomBytes(4);
    const body = Buffer.from(payload);
    const masked = Buffer.from(body.map((b, i) => b ^ mask[i % 4]));
    let header;
    if (body.length < 126) header = Buffer.from([(fin ? 0x80 : 0) | opcode, 0x80 | body.length]);
    else { header = Buffer.alloc(4); header[0] = (fin ? 0x80 : 0) | opcode; header[1] = 0x80 | 126; header.writeUInt16BE(body.length, 2); }
    return Buffer.concat([header, mask, masked]);
  };
  const request = JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'gateway.ping', params: { pad: 'x'.repeat(300) } });
  // the same request split over two frames (text + continuation)
  socket.write(maskFrame(0x1, false, request.slice(0, 100)));
  socket.write(maskFrame(0x0, true, request.slice(100)));
  await waitFor(() => Buffer.concat(chunks).toString('latin1').includes('"id":7'), { what: 'reply to fragmented request' });
  socket.write(maskFrame(0x9, true, 'hi')); // ping -> pong
  await waitFor(() => Buffer.concat(chunks).includes(Buffer.from([0x8a, 0x02])), { what: 'pong' });
  socket.destroy();
});

test('a peer that never answers the server\'s protocol pings is dropped, like uvicorn does', async (t) => {
  const mock = await startMock({ wsPingIntervalMs: 30, wsPingTimeoutMs: 60 });
  t.after(() => mock.close());
  const { cookie } = await login(mock);
  const socket = net.connect(mock.port, '127.0.0.1');
  socket.write(`GET /api/ws?ticket=${await ticket(mock, cookie)} HTTP/1.1\r\nHost: 127.0.0.1:${mock.port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${crypto.randomBytes(16).toString('base64')}\r\nSec-WebSocket-Version: 13\r\n\r\n`);
  const chunks = [];
  socket.on('data', (c) => chunks.push(c));
  await waitFor(() => mock.control.socketCount() === 1, { what: 'connected' });
  await waitFor(() => Buffer.concat(chunks).includes(Buffer.from([0x89, 0x00])), { what: 'a ping frame' });
  await waitFor(() => mock.control.socketCount() === 0, { timeout: 2000, what: 'dropped for silence' });
  socket.destroy();
});
