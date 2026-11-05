// The real chat client (tools/panel/chat/hermes-client.js + hermes-auth.js) against the Hermes mock, through the
// HTTPS front (bridge/dashboard-tls.mjs), over https and wss. Run by https.test.mjs in a child process: Node's own
// fetch and WebSocket can only trust a private CA through NODE_EXTRA_CA_CERTS, which must be set before start.
// Not a *.test.mjs file on purpose: `node --test tools/hermes-mock/test/*.test.mjs` runs https.test.mjs, which runs this.
//
// Prints one JSON line per step: {"step", "ok", "detail"}. Exit status is 1 when any step failed.
import assert from 'node:assert/strict';
import { startProxy } from '../../../bridge/dashboard-tls.mjs';
import { createHermesClient } from '../../panel/chat/hermes-client.js';
import { MSG } from '../../panel/chat/hermes-text.js';
import { startMock, TEST_PASSWORD, TEST_USERNAME } from '../server.mjs';
import { anyHostFront } from '../../../bridge/dashboard-tls-testkit.mjs';
import { makeBrowser, record, sleep, waitFor } from './helpers.mjs';

const CERT = process.env.HDT_TEST_CERT;
const KEY = process.env.HDT_TEST_KEY;
if (!CERT || !KEY || !process.env.NODE_EXTRA_CA_CERTS) throw new Error('run through https.test.mjs');

const cleanups = [];
async function rig({ browserOptions = {}, clientOptions = {}, signedIn = true, upstreamPort, listenPort = 0 } = {}) {
  const mock = await startMock({ streamDelayMs: 2 });
  // The mock only knows bare cookie names and loopback Hosts. The real dashboard sets __Host-hermes_session_* over https and
  // accepts any Host when bound to 0.0.0.0; this stand-in does both, so the front is exercised with the cookies it will really see.
  const dashboardPort = await anyHostFront(mock.port, { hermesCookies: true });
  const logs = [];
  const proxyConfig = (port) => ({
    listenHosts: ['127.0.0.1'], listenPort: port, upstreamHost: '127.0.0.1', upstreamPort: upstreamPort ?? dashboardPort.port,
    tls: { certFile: CERT, keyFile: KEY }, log: (line) => logs.push(line),
  });
  const front = { proxy: await startProxy(proxyConfig(listenPort)), restart: null };
  const dashboard = () => `https://127.0.0.1:${front.proxy.port}`;
  // the browser behaves like one on EVO's .local name: a Secure cookie is never sent over plain http
  const browser = makeBrowser(mock, { dashboard: dashboard(), secureCookiesNeedHttps: true, ...browserOptions });
  const client = createHermesClient({
    dashboard: dashboard(), fetch: browser.extensionFetch, WebSocket: browser.WebSocket, tabs: browser.tabs, storage: browser.storage,
    now: () => mock.clock.now(), heartbeatIntervalMs: 40, heartbeatDeadlineMs: 160, backoffBaseMs: 20, backoffCapMs: 80, signInPollMs: 25,
    cookieGraceMs: 150, connectTimeoutMs: 2000, replayTimeoutMs: 2000, fetchTimeoutMs: 1500, ...clientOptions,
  });
  const log = record(client);
  front.restart = async () => { const port = front.proxy.port; await front.proxy.close(); front.proxy = await startProxy(proxyConfig(port)); return front.proxy; };
  const done = async () => { await client.dispose(); await front.proxy.close(); await dashboardPort.close(); await mock.close(); };
  cleanups.push(done);
  if (signedIn) {
    await client.signIn();
    await waitFor(() => client.state === 'ready', { what: 'ready after sign-in' });
  }
  const plainUrl = `http://127.0.0.1:${dashboardPort.port}`; // the dashboard's own plain port, as Hermes Desktop uses it
  return { mock, browser, client, log, logs, front, dashboard, plainUrl, done };
}

const lastOf = (log, type, sessionId) => [...log.chat].reverse().find((e) => e.type === type && (!sessionId || e.sessionId === sessionId));
const turnDone = (log, sessionId, count = 1) => () => log.chat.filter((e) => e.type === 'message.complete' && e.sessionId === sessionId).length >= count;

let failed = 0;
async function step(name, fn) {
  let result;
  try { await fn(); result = { step: name, ok: true }; } catch (error) { failed += 1; result = { step: name, ok: false, detail: String(error?.stack || error).slice(0, 1500) }; }
  console.log(JSON.stringify(result));
}
const secure = (r, name) => r.browser.attributes.get(name);

await step('cookie sign-in through the HTTPS front reaches ready over wss, every session cookie Secure and HttpOnly exactly once', async () => {
  const r = await rig();
  assert.equal(r.client.state, 'ready');
  assert.deepEqual(r.log.state.map((s) => s.state), ['signing-in', 'connecting', 'ready']);
  assert.equal(r.browser.tabs.opened[0].url, `${r.dashboard()}/login`);
  // over https the dashboard names its session cookies __Host-...; they are Secure already, and the front must not add a second Secure
  for (const name of ['__Host-hermes_session_at', '__Host-hermes_session_rt', '__Host-hermes_session_provider']) {
    const a = secure(r, name);
    assert.ok(a, `${name} was stored`);
    assert.deepEqual([a.secure, a.httpOnly, a.sameSite, a.path, a.count], [true, true, 'lax', '/', 1], name);
  }
  assert.ok(![...r.browser.attributes.keys()].some((n) => n.startsWith('hermes_session')), 'no bare session cookie was ever set through the front');
  assert.equal(r.browser.seen.wsUrls[0], `wss://127.0.0.1:${r.front.proxy.port}/api/ws`, 'https dashboard gives a wss socket URL');
  assert.equal(r.browser.seen.protocols[0][0], 'hermes-gateway-v1');
  assert.match(r.browser.seen.protocols[0][1], /^hermes-gateway-ticket\./);
  assert.equal(r.browser.storage.session.data.size + r.browser.storage.local.data.size, 0, 'cookie mode keeps nothing in storage');
  assert.ok(r.logs.includes('POST /auth/password-login 200') && r.logs.includes('POST /api/auth/ws-ticket 200') && r.logs.includes('GET /api/ws 101'), r.logs.join('\n'));
  const secrets = [...r.browser.seen.secrets, ...r.browser.jar.values()];
  assert.ok(secrets.length >= 4);
  for (const secret of secrets) assert.ok(!r.logs.join('\n').includes(secret), 'a credential reached the front\'s log');
  await r.done();
});

await step('chat over wss through the front: stream, list, resume, tools, approval card', async () => {
  const r = await rig();
  const { sessionId, storedId } = await r.client.createSession();
  assert.equal(await r.client.submit(sessionId, 'hello over tls'), 'streaming');
  await waitFor(turnDone(r.log, sessionId), { what: 'turn' });
  assert.equal(lastOf(r.log, 'message.complete', sessionId).text, 'You said: hello over tls');
  const rows = await r.client.listSessions();
  assert.equal(rows.length, 1);
  const resumed = await r.client.resumeSession(storedId);
  assert.deepEqual(resumed.messages.map((m) => m.role), ['user', 'assistant']);
  await r.client.submit(sessionId, 'search the web');
  await waitFor(turnDone(r.log, sessionId, 2), { what: 'tool turn' });
  assert.ok(r.log.chat.some((e) => e.type === 'tool.start') && r.log.chat.some((e) => e.type === 'tool.complete'));
  await r.client.submit(sessionId, 'approve it');
  const request = await waitFor(() => r.log.request[0], { what: 'approval request over wss' });
  await r.client.answer(request.id, 'once');
  await waitFor(turnDone(r.log, sessionId, 3), { what: 'turn after approval' });
  assert.equal(lastOf(r.log, 'message.complete', sessionId).text, 'Done. I ran it (once).');
  await r.done();
});

await step('the 15 s heartbeat (scaled to 40 ms) and a long streamed answer keep one socket for a second', async () => {
  const r = await rig();
  const { sessionId } = await r.client.createSession();
  await r.client.submit(sessionId, 'slow please');
  await waitFor(turnDone(r.log, sessionId), { timeout: 8000, what: 'long turn' });
  await sleep(600);
  assert.ok(!r.log.state.some((s) => s.state === 'reconnecting'), 'no reconnect while pings crossed the front');
  assert.equal(r.client.state, 'ready');
  assert.equal(r.browser.seen.wsUrls.length, 1, 'a single socket the whole time');
  assert.equal(lastOf(r.log, 'message.complete', sessionId).text.split(' ').length, 120);
  await r.done();
});

await step('the Secure session cookies are held back from the plain port, and sent to the front', async () => {
  const r = await rig();
  const viaFront = await r.browser.pageFetch(`${r.dashboard()}/api/auth/me`);
  assert.equal(viaFront.status, 200);
  const plain = await r.browser.pageFetch(`${r.mock.url}/api/auth/me`);
  assert.equal(plain.status, 401, 'the plain-http port never receives the cookie');
  assert.equal((await plain.json()).error, 'unauthenticated');
  const last = r.mock.control.state.seen.apiCookieHeaders.at(-1);
  assert.deepEqual([last.path, last.hasCookie], ['/api/auth/me', false]);
  await r.done();
});

await step('a dropped connection reconnects through the front and the answer still arrives', async () => {
  const r = await rig();
  const { sessionId } = await r.client.createSession();
  await r.client.submit(sessionId, 'slow please');
  await waitFor(() => r.log.chat.some((e) => e.type === 'message.delta'), { what: 'first delta' });
  r.mock.control.dropAll();
  await waitFor(() => r.log.state.some((s) => s.state === 'reconnecting'), { what: 'reconnecting' });
  await waitFor(() => r.client.state === 'ready', { timeout: 6000, what: 'ready again' });
  await waitFor(turnDone(r.log, sessionId), { timeout: 8000, what: 'turn finished after the reconnect' });
  assert.equal(r.browser.seen.wsUrls.length, 2);
  assert.ok(r.browser.seen.wsUrls.every((u) => u.startsWith('wss://')));
  await r.done();
});

await step('restarting the front (a renewed certificate) is only another reconnect; the cookies still work', async () => {
  const r = await rig();
  const { sessionId } = await r.client.createSession();
  await r.client.submit(sessionId, 'before the restart');
  await waitFor(turnDone(r.log, sessionId), { what: 'first turn' });
  const port = r.front.proxy.port;
  await r.front.proxy.close();
  await waitFor(() => r.client.state === 'reconnecting', { timeout: 4000, what: 'noticed the front is gone' });
  await r.front.restart();
  assert.equal(r.front.proxy.port, port);
  await waitFor(() => r.client.state === 'ready', { timeout: 8000, what: 'ready through the new front' });
  await r.client.submit(sessionId, 'after the restart');
  await waitFor(turnDone(r.log, sessionId, 2), { what: 'second turn' });
  assert.equal(lastOf(r.log, 'message.complete', sessionId).text, 'You said: after the restart');
  await r.done();
});

await step('a dashboard that is down is network trouble in plain words, not a 502 or a stack', async () => {
  const dead = await rig({ signedIn: false, upstreamPort: 9 });
  await assert.rejects(dead.client.connect(), (e) => e.message === MSG.networkOnce && !/502|bad gateway|ECONN|fetch/i.test(e.message));
  assert.equal(dead.client.state, 'error');
  assert.equal(dead.client.error, MSG.network);
  assert.ok(dead.logs.some((l) => /^[A-Z]+ \/\S* 502$/.test(l)), dead.logs.join('\n'));
  await dead.done();
});

await step('token sign-in (browser withholds cookies from extension pages) works through the front, PKCE cookie and all', async () => {
  const r = await rig({ browserOptions: { cookiesFromExtension: false }, signedIn: false });
  await r.client.signIn();
  await waitFor(() => r.client.state === 'ready', { timeout: 8000, what: 'ready via token sign-in' });
  assert.match(r.browser.tabs.opened[1].url, new RegExp(`^https://127\\.0\\.0\\.1:${r.front.proxy.port}/auth/native/authorize\\?`));
  assert.ok(r.logs.includes('GET /auth/native/authorize 302') && r.logs.includes('POST /auth/native/token 200'), r.logs.join('\n'));
  const tokens = r.browser.storage.session.data.get('ccb.hermes.tokens');
  assert.ok(tokens.access && tokens.refresh);
  assert.ok(!JSON.stringify([...r.browser.storage.local.data]).includes(tokens.access));
  const { sessionId } = await r.client.createSession();
  await r.client.submit(sessionId, 'over tokens');
  await waitFor(turnDone(r.log, sessionId), { what: 'turn' });
  assert.ok(r.browser.seen.wsUrls.every((u) => u.startsWith('wss://')));
  await r.done();
});

await step('sign-out through the front: the dashboard\'s cookie-clearing lines (also made Secure) still clear them', async () => {
  const r = await rig();
  assert.ok(r.browser.jar.has('__Host-hermes_session_at'));
  await r.client.signOut();
  assert.equal(r.client.state, 'signed-out');
  assert.equal(r.browser.jar.has('__Host-hermes_session_at'), false);
  assert.equal(r.mock.control.socketCount(), 0);
  assert.ok(r.logs.includes('POST /auth/logout 302'), r.logs.join('\n'));
  await assert.rejects(r.client.connect(), (e) => e.message === MSG.signedOut);
  await r.done();
});

await step('a session sniffed from the plain port, or planted there, authenticates nothing through the front', async () => {
  const r = await rig({ signedIn: false });
  // the person (or an attacker who sniffed Desktop's sign-in) holds the plain port's bare cookies
  const login = await r.browser.pageFetch(`${r.plainUrl}/auth/password-login`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ provider: 'basic', username: TEST_USERNAME, password: TEST_PASSWORD, next: '' }),
  });
  assert.equal(login.status, 200);
  assert.ok(r.browser.jar.has('hermes_session_at') && r.browser.jar.has('hermes_session_rt'), 'the plain port set bare cookies');
  assert.deepEqual([r.browser.attributes.get('hermes_session_at').secure, r.browser.attributes.get('hermes_session_at').count], [false, 0], 'and they are not Secure');
  assert.equal((await r.browser.pageFetch(`${r.plainUrl}/api/auth/me`)).status, 200, 'valid on the plain port');
  const viaFront = await r.browser.pageFetch(`${r.dashboard()}/api/auth/me`);
  assert.equal(viaFront.status, 401, 'the front removed the bare cookies: not signed in there');
  assert.equal((await viaFront.json()).error, 'unauthenticated');
  // signing in through the front still works, the bare cookies sitting in the jar notwithstanding
  await r.client.signIn();
  await waitFor(() => r.client.state === 'ready', { what: 'ready after signing in through the front' });
  assert.equal((await r.browser.pageFetch(`${r.dashboard()}/api/auth/me`)).status, 200);
  assert.ok(r.browser.jar.has('__Host-hermes_session_at') && r.browser.jar.has('hermes_session_at'), 'both kinds sit in the jar; only the __Host- one counts at the front');
  await r.done();
});

await step('a state-changing request from another site is refused at the front (403) and never reaches the dashboard; the extension and the front\'s own pages pass', async () => {
  const r = await rig({ signedIn: false });
  const body = JSON.stringify({ provider: 'basic', username: TEST_USERNAME, password: TEST_PASSWORD, next: '' });
  const attempt = (origin) => r.browser.pageFetch(`${r.dashboard()}/auth/password-login`, { method: 'POST', headers: { 'content-type': 'application/json', ...(origin ? { origin } : {}) }, body });
  const before = r.mock.control.counters.logins;
  assert.equal((await attempt('https://evil.example')).status, 403);
  assert.equal((await attempt('http://127.0.0.1:1')).status, 403);
  assert.equal(r.mock.control.counters.logins, before, 'the dashboard never saw them');
  assert.ok(r.logs.includes('POST /auth/password-login 403 refused'), r.logs.join('\n'));
  assert.equal((await attempt('chrome-extension://ioohpagdjalmcbkcmmbnbdjfokmjaodl')).status, 200, 'the fork\'s extension');
  assert.equal((await attempt(r.dashboard())).status, 200, 'the front\'s own pages (Origin = https://<Host>)');
  assert.equal((await attempt(undefined)).status, 200, 'no Origin at all (not a browser page)');
  await r.done();
});

for (const done of cleanups) { try { await done(); } catch { /* already closed */ } }
process.exit(failed ? 1 : 0);
