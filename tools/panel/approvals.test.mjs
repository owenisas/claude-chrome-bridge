// node --test tools/panel/approvals.test.mjs
// approvals.js against a fake bridge: no browser, no network, no timers that really wait.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ApprovalError, MESSAGES, createApprovals, formatUntil, hostMatches, hostOfUrl, isHostAllowed, isRiskyTool, scopeText, waitingHosts, wantsText,
} from './approvals.js';

const KEY = 'unit-test-browser-key-'.repeat(3);
const CONFIG = { api: 'https://evo.test:8866/', profile: 'mei' };

// A stand-in for the bridge's HTTP API, with the same shapes server.mjs sends.
function fakeBridge({ serverClock = () => Date.now(), key = KEY } = {}) {
  const bridge = {
    calls: [],
    state: { domains: [], temporary: [], pending: [], approvals: [], extensions: [{ device_id: 'd' }], profile: 'mei' },
    down: false,
    status: 0,
  };
  bridge.fetch = async (url, init = {}) => {
    const route = new URL(url).pathname;
    const headers = init.headers || {};
    bridge.calls.push({ route, method: init.method || 'GET', body: init.body ? JSON.parse(init.body) : undefined, auth: headers.authorization, type: headers['content-type'] });
    if (bridge.down) throw new TypeError(`fetch failed for ${url} with ${headers.authorization}`);
    const reply = (code, value) => ({ ok: code < 400, status: code, json: async () => value });
    if (bridge.status) return reply(bridge.status, { error: 'secret detail' });
    if (headers.authorization !== `Bearer ${key}`) return reply(401, { error: 'Authentication required' });
    const s = bridge.state;
    if (route === '/status') {
      return reply(200, {
        profile: s.profile, extensions: s.extensions, approvals: s.approvals, server_time: serverClock(),
        pending_approvals: s.pending, allow: { domains: s.domains, allowAll: false, temporary: s.temporary },
      });
    }
    const body = JSON.parse(init.body);
    if (route === '/allow') {
      if (body.minutes === undefined) s.domains.push(body.domain);
      else s.temporary.push({ domain: body.domain, until: Date.now() + body.minutes * 60000 });
      s.pending = s.pending.filter((p) => p.host !== body.domain);
      return reply(200, { ok: true });
    }
    if (route === '/refuse') { s.pending = s.pending.filter((p) => p.host !== body.domain); return reply(200, { ok: true }); }
    if (route === '/deny') {
      s.domains = s.domains.filter((d) => d !== body.domain);
      s.temporary = s.temporary.filter((t) => t.domain !== body.domain);
      return reply(200, { ok: true });
    }
    return reply(404, {});
  };
  return bridge;
}

function setup({ bridge = fakeBridge(), stored = { 'ccb.browserToken': KEY }, config = CONFIG, now } = {}) {
  const timers = { fns: new Map(), next: 1, cleared: 0 };
  const api = createApprovals({
    fetch: bridge.fetch,
    storage: { get: async (k) => (k in stored ? { [k]: stored[k] } : {}) },
    loadConfig: async () => config,
    setInterval: (fn) => { const id = timers.next++; timers.fns.set(id, fn); return id; },
    clearInterval: (id) => { timers.fns.delete(id); timers.cleared++; },
    ...(now ? { now } : {}),
  });
  const tick = () => [...timers.fns.values()].forEach((fn) => fn());
  return { bridge, api, timers, tick, stored };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 5));

test('reads the bridge state into pending, allowed and earlier', async () => {
  const bridge = fakeBridge();
  bridge.state.domains = ['kept.test'];
  bridge.state.temporary = [{ domain: 'hour.test', until: Date.now() + 3600_000 }];
  bridge.state.pending = [{ request_id: 'r1', host: 'wait.test', tool_type: 'navigate', device_id: 'd', expires_in_ms: 60000 }];
  bridge.state.approvals = [
    { request_id: 'r1', host: 'wait.test', state: 'waiting', at: 't1' },
    { request_id: 'r0', host: 'old.test', state: 'not approved', at: 't0' },
    { request_id: 'r0b', host: 'old.test', state: 'not approved', at: 't0b' },
    { request_id: 'r9', host: 'done.test', state: 'approved', at: 't9' },
    { request_id: 'r8', host: 'plain.test', at: 't8' },
  ];
  const { api } = setup({ bridge });
  const s = await api.getApprovalState();
  assert.equal(s.connected, true);
  assert.equal(s.profile, 'mei');
  assert.equal(s.browsers, 1);
  assert.deepEqual(s.pending, [{ host: 'wait.test', toolType: 'navigate', expiresInMs: 60000, requestId: 'r1' }]);
  assert.deepEqual(s.allowed.map((a) => [a.host, a.until === null]), [['kept.test', true], ['hour.test', false]]);
  assert.deepEqual(s.earlier.map((e) => [e.host, e.requestId]).sort(), [['old.test', 'r0b'], ['plain.test', 'r8']]);
  assert.equal(bridge.calls[0].auth, `Bearer ${KEY}`);
  assert.equal(bridge.calls[0].route, '/status');
  assert.equal(bridge.calls[0].type, 'application/json');
});

test('times are moved onto this computer\'s clock when the clocks differ', async () => {
  const local = 1_800_000_000_000;
  const bridge = fakeBridge({ serverClock: () => local - 7 * 60_000 }); // the bridge runs 7 minutes behind
  bridge.state.temporary = [{ domain: 'hour.test', until: local - 7 * 60_000 + 3600_000 }];
  const { api } = setup({ bridge, now: () => local });
  const s = await api.getApprovalState();
  assert.equal(s.allowed[0].until, local + 3600_000);
});

test('not paired: not connected, and nothing is sent anywhere', async () => {
  const { api, bridge } = setup({ stored: {} });
  const s = await api.getApprovalState();
  assert.equal(s.connected, false);
  assert.equal(s.paired, false);
  assert.equal(s.reason, 'unpaired');
  assert.equal(s.message, MESSAGES.unpaired);
  assert.deepEqual(s.pending, []);
  assert.equal(bridge.calls.length, 0);
  await assert.rejects(api.allowSite('a.test'), (e) => e.code === 'unpaired' && e.needsPairing);
  assert.equal(bridge.calls.length, 0);
});

test('a wrong key, another profile and a dead bridge each say what is wrong', async () => {
  const wrongKey = setup({ stored: { 'ccb.browserToken': 'some-other-key-'.repeat(3) } });
  const a = await wrongKey.api.getApprovalState();
  assert.deepEqual([a.connected, a.paired, a.reason], [false, true, 'rejected']);
  assert.equal(a.message, MESSAGES.rejected);

  const otherProfile = fakeBridge();
  otherProfile.state.profile = 'patrick';
  const b = await setup({ bridge: otherProfile }).api.getApprovalState();
  assert.deepEqual([b.connected, b.reason, b.message], [false, 'wrong-profile', MESSAGES.wrongProfile]);

  const down = fakeBridge();
  down.down = true;
  const c = await setup({ bridge: down }).api.getApprovalState();
  assert.deepEqual([c.connected, c.reason, c.message], [false, 'unreachable', MESSAGES.unreachable]);

  const broken = fakeBridge();
  broken.status = 500;
  const d = await setup({ bridge: broken }).api.getApprovalState();
  assert.equal(d.reason, 'server');
  assert.ok(!d.message.includes('secret detail'), d.message);
});

test('a missing or broken config is reported, not thrown at the caller', async () => {
  for (const config of [null, {}, { api: 'ftp://x', profile: 'mei' }, { api: 'https://x.test', profile: '' }]) {
    const s = await setup({ config }).api.getApprovalState();
    assert.deepEqual([s.connected, s.reason, s.message], [false, 'setup', MESSAGES.setup], JSON.stringify(config));
  }
});

test('allowSite sends the right request, for good or for a while', async () => {
  const { api, bridge } = setup();
  await api.allowSite('Example.com ');
  await api.allowSite('hour.test', { minutes: 60 });
  const posts = bridge.calls.filter((c) => c.method === 'POST');
  assert.deepEqual(posts.map((p) => [p.route, p.body]), [['/allow', { domain: 'example.com' }], ['/allow', { domain: 'hour.test', minutes: 60 }]]);
  assert.ok(posts.every((p) => p.auth === `Bearer ${KEY}` && p.type === 'application/json'));
  assert.equal(bridge.calls[0].route, '/allow', 'the trailing slash in config.api must not double up');
});

test('allowSite refuses a bad time or site before sending anything', async () => {
  const { api, bridge } = setup();
  for (const minutes of [0, -5, 1441, 1.5, '60', null, NaN, true]) {
    await assert.rejects(api.allowSite('a.test', { minutes }), (e) => e instanceof ApprovalError && e.message === MESSAGES.minutes, String(minutes));
  }
  for (const host of ['', '   ', undefined, 5, 'a b.test', 'x.test/path', 'u@x.test']) {
    await assert.rejects(api.allowSite(host), (e) => e.message === MESSAGES.noSite, String(host));
  }
  await api.allowSite('a.test', { minutes: 1 });
  await api.allowSite('b.test', { minutes: 1440 });
  assert.equal(bridge.calls.length, 2);
});

test('refuseSite and revokeSite call /refuse and /deny', async () => {
  const { api, bridge } = setup();
  await api.refuseSite('no.test');
  await api.revokeSite('gone.test');
  assert.deepEqual(bridge.calls.map((c) => [c.route, c.body]), [['/refuse', { domain: 'no.test' }], ['/deny', { domain: 'gone.test' }]]);
});

test('the bridge refusing a request becomes a plain sentence', async () => {
  const bridge = fakeBridge();
  const { api } = setup({ bridge });
  bridge.status = 400;
  await assert.rejects(api.allowSite('a.test'), (e) => e.message === MESSAGES.refused);
  bridge.status = 403;
  await assert.rejects(api.allowSite('a.test'), (e) => e.message === MESSAGES.forbidden);
  bridge.status = 502;
  await assert.rejects(api.allowSite('a.test'), (e) => /problem \(502\)/.test(e.message) && !/secret detail/.test(e.message));
  bridge.status = 0;
  bridge.down = true;
  await assert.rejects(api.refuseSite('a.test'), (e) => e.code === 'unreachable');
});

test('verifyKey checks a key before it is saved, using that key', async () => {
  const { api, bridge } = setup({ stored: {} });
  const ok = await api.verifyKey(KEY);
  assert.equal(ok.connected, true);
  assert.equal(bridge.calls[0].auth, `Bearer ${KEY}`);
  await assert.rejects(api.verifyKey('x'.repeat(40)), (e) => e.code === 'rejected');
});

test('watchApprovals: first state at once, then every poll, and straight after an answer', async () => {
  const { api, bridge, tick } = setup();
  bridge.state.pending = [{ request_id: 'r1', host: 'wait.test', tool_type: 'navigate', expires_in_ms: 5000 }];
  const seen = [];
  const stop = api.watchApprovals((s) => seen.push(s));
  await settle();
  assert.equal(seen.length, 1);
  assert.deepEqual(seen[0].pending.map((p) => p.host), ['wait.test']);

  bridge.state.pending = [];
  tick();
  await settle();
  assert.equal(seen.length, 2);
  assert.deepEqual(seen[1].pending, []);

  await api.allowSite('wait.test', { minutes: 60 }); // no extra tick
  assert.equal(seen.length, 3, 'a watcher is told straight after allowSite');
  assert.deepEqual(seen[2].allowed.map((a) => a.host), ['wait.test']);
  assert.ok(seen[2].allowed[0].until > Date.now());

  bridge.state.pending = [{ request_id: 'r2', host: 'again.test', tool_type: 'click', expires_in_ms: 1 }];
  await api.refuseSite('other.test');
  assert.equal(seen.length, 4, 'and straight after refuseSite');
  stop();
});

test('watchers share one poll, a late watcher gets the last state, and the last stop ends polling', async () => {
  const { api, bridge, timers, tick } = setup();
  const a = [];
  const b = [];
  const stopA = api.watchApprovals((s) => a.push(s));
  await settle();
  const fetchesAfterFirst = bridge.calls.length;
  const stopB = api.watchApprovals((s) => b.push(s));
  await settle();
  assert.equal(bridge.calls.length, fetchesAfterFirst, 'a second watcher does not start another poll');
  assert.equal(b.length, 1, 'but it is told the current state');
  assert.equal(timers.fns.size, 1);
  tick();
  await settle();
  assert.equal(bridge.calls.length, fetchesAfterFirst + 1);
  assert.deepEqual([a.length, b.length], [2, 2]);
  stopA();
  assert.equal(timers.fns.size, 1, 'still polling for the other watcher');
  stopB();
  assert.equal(timers.fns.size, 0);
  tick();
  await settle();
  assert.equal(bridge.calls.length, fetchesAfterFirst + 1, 'no more requests once nobody watches');
});

test('a watcher that throws does not stop the others', async () => {
  const { api } = setup();
  const seen = [];
  const stopBad = api.watchApprovals(() => { throw new Error('boom'); });
  const stopGood = api.watchApprovals((s) => seen.push(s));
  await settle();
  assert.equal(seen.length, 1);
  stopBad(); stopGood();
});

test('an answer given while a poll is running is not lost behind that poll', async () => {
  const bridge = fakeBridge();
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const realFetch = bridge.fetch;
  let statusCalls = 0;
  bridge.fetch = async (url, init) => {
    if (new URL(url).pathname === '/status' && ++statusCalls === 1) await gate; // the first poll is slow
    return realFetch(url, init);
  };
  const { api } = setup({ bridge });
  const seen = [];
  const stop = api.watchApprovals((s) => seen.push(s.allowed.map((a) => a.host)));
  await settle();
  const answered = api.allowSite('fresh.test'); // POST goes through while the poll waits
  await settle();
  release();
  await answered;
  assert.deepEqual(seen.at(-1), ['fresh.test'], 'the last thing watchers saw includes the answer');
  stop();
});

test('the key never reaches the console or an error message', async () => {
  const lines = [];
  const original = {};
  for (const level of ['log', 'info', 'warn', 'error', 'debug']) {
    original[level] = console[level];
    console[level] = (...args) => lines.push(args.map(String).join(' '));
  }
  const messages = [];
  try {
    const down = fakeBridge();
    down.down = true; // the fake throws an error that contains the Authorization header
    const a = setup({ bridge: down });
    messages.push((await a.api.getApprovalState()).message);
    await a.api.allowSite('x.test').catch((e) => messages.push(e.message, String(e), e.stack));
    const wrong = setup({ stored: { 'ccb.browserToken': KEY + 'x' } });
    messages.push((await wrong.api.getApprovalState()).message);
    const good = setup();
    await good.api.getApprovalState();
    const stop = good.api.watchApprovals(() => {});
    await settle();
    await good.api.allowSite('y.test', { minutes: 5 });
    stop();
  } finally {
    Object.assign(console, original);
  }
  assert.deepEqual(lines, [], 'nothing is logged');
  for (const text of messages) assert.ok(!text.includes(KEY) && !text.includes('Bearer'), text);
});

test('hostOfUrl keeps http and https pages only', () => {
  assert.equal(hostOfUrl('https://Mail.Example.com/inbox?x=1#y'), 'mail.example.com');
  assert.equal(hostOfUrl('http://localhost:3000/'), 'localhost');
  assert.equal(hostOfUrl('https://xn--bcher-kva.example/'), 'xn--bcher-kva.example');
  assert.equal(hostOfUrl('http://[::1]:8080/'), '[::1]');
  for (const url of ['chrome://settings/', 'edge://newtab/', 'about:blank', 'chrome-extension://abc/panel.html', 'file:///etc/hosts',
    'data:text/html,hi', 'javascript:alert(1)', 'view-source:https://a.test/', 'ftp://a.test/', '', undefined, null, 'not a url']) {
    assert.equal(hostOfUrl(url), '', String(url));
  }
});

test('isHostAllowed and hostMatches follow the bridge: the site and its subdomains', () => {
  assert.equal(hostMatches('a.b.test', 'b.test'), true);
  assert.equal(hostMatches('b.test', 'b.test'), true);
  assert.equal(hostMatches('xb.test', 'b.test'), false);
  const allowed = [{ host: 'b.test', until: null }, { host: 'c.test', until: 5 }];
  assert.equal(isHostAllowed('www.c.test', allowed), true);
  assert.equal(isHostAllowed('d.test', allowed), false);
  assert.equal(isHostAllowed('', allowed), false);
});

test('waitingHosts counts sites, not calls', () => {
  const rows = waitingHosts([
    { host: 'a.test', toolType: 'navigate', expiresInMs: 100, requestId: '1' },
    { host: 'b.test', toolType: 'click', expiresInMs: 50, requestId: '2' },
    { host: 'a.test', toolType: 'click', expiresInMs: 900, requestId: '3' },
  ]);
  assert.deepEqual(rows.map((r) => [r.host, r.requestIds, r.expiresInMs]), [['a.test', ['1', '3'], 900], ['b.test', ['2'], 50]]);
  assert.deepEqual(waitingHosts([]), []);
});

test('formatUntil: HH:MM today, with the day when it is later', () => {
  const at = Date.UTC(2026, 10, 5, 17, 42);
  const opts = { locale: 'en-GB', timeZone: 'UTC' };
  assert.equal(formatUntil(at, { ...opts, now: Date.UTC(2026, 10, 5, 16, 42) }), '17:42');
  assert.equal(formatUntil(at, { ...opts, now: Date.UTC(2026, 10, 4, 16, 42) }), 'Thu 17:42');
  assert.equal(formatUntil(Date.UTC(2026, 10, 5, 9, 5), { ...opts, now: Date.UTC(2026, 10, 5, 1, 0) }), '09:05');
  assert.equal(formatUntil(Date.UTC(2026, 10, 5, 0, 5), { locale: 'en-US', timeZone: 'UTC', now: Date.UTC(2026, 10, 5, 0, 1) }), '00:05');
});

// Every tool_type the extension can put in a permission request (Pu enum in its bundle).
const TOOL_TYPES = ['navigate', 'read_page_content', 'read_console_messages', 'read_network_requests', 'click', 'type',
  'upload_image', 'domain_transition', 'plan_approval', 'execute_javascript', 'remote_mcp'];

test('wantsText: a plain sentence for every kind of request, and a safe one for anything else', () => {
  const seen = new Set();
  for (const type of TOOL_TYPES) {
    const text = wantsText(type);
    assert.match(text, /^Your agent wants to [a-z]/, type);
    assert.match(text, /\.$/, type);
    assert.ok(!/javascript|network request|console|tool|token|api|dom\b/i.test(text.replace('run a script', '')), `jargon in: ${text}`);
    assert.ok(!seen.has(text), `two kinds share one sentence: ${text}`);
    seen.add(text);
  }
  assert.equal(wantsText('navigate'), 'Your agent wants to open a page.');
  assert.equal(wantsText('execute_javascript'), 'Your agent wants to run a script on a page.');
  for (const odd of ['', undefined, null, 5, 'toString', '__proto__', 'something_new']) assert.equal(wantsText(odd), 'Your agent wants to use a page.', String(odd));
});

test('isRiskyTool: scripts and reading a page, its network or its console may only be allowed for an hour', () => {
  const risky = TOOL_TYPES.filter(isRiskyTool);
  assert.deepEqual(risky.sort(), ['execute_javascript', 'read_console_messages', 'read_network_requests', 'read_page_content']);
  for (const odd of ['', undefined, null, 5, {}, 'toString', 'Execute_JavaScript']) assert.equal(isRiskyTool(odd), false, String(odd));
});

test('scopeText: the one-line warning, longer when the request is risky', () => {
  assert.equal(scopeText('navigate'), "Your agent can read this site, including pages you're signed in to.");
  assert.equal(scopeText(''), scopeText('navigate'));
  assert.equal(scopeText('execute_javascript'), "Your agent can read this site, including pages you're signed in to. You can only allow this for 1\u00a0hour.");
});

test('waitingHosts: a site with any risky call waiting is treated as risky, and says which', () => {
  const rows = waitingHosts([
    { host: 'a.test', toolType: 'navigate', expiresInMs: 1, requestId: '1' },
    { host: 'a.test', toolType: 'execute_javascript', expiresInMs: 2, requestId: '2' },
    { host: 'a.test', toolType: 'click', expiresInMs: 3, requestId: '3' },
    { host: 'b.test', toolType: 'navigate', expiresInMs: 1, requestId: '4' },
    { host: 'c.test', toolType: 'read_page_content', expiresInMs: 1, requestId: '5' },
  ]);
  assert.deepEqual(rows.map((r) => [r.host, r.toolType, r.risky]), [['a.test', 'execute_javascript', true], ['b.test', 'navigate', false], ['c.test', 'read_page_content', true]]);
});

test('earlier requests keep the kind of request, so their card can follow the same rules', async () => {
  const bridge = fakeBridge();
  bridge.state.approvals = [{ request_id: 'r1', host: 'old.test', tool_type: 'execute_javascript', state: 'not approved', at: 't' }, { request_id: 'r2', host: 'plain.test', at: 't' }];
  const s = await setup({ bridge }).api.getApprovalState();
  assert.deepEqual(s.earlier.map((e) => [e.host, e.toolType]).sort(), [['old.test', 'execute_javascript'], ['plain.test', '']]);
});

test('the messages a person reads are calm and say where the key came from', () => {
  assert.match(MESSAGES.rejected, /key you were given/);
  assert.equal(MESSAGES.wrongProfile, 'This key belongs to a different person. Ask for yours.');
  assert.match(MESSAGES.unpaired, /key you were given/);
  for (const text of Object.values(MESSAGES)) assert.ok(!/hermes profile|gateway|do not connect|token|websocket/i.test(text), text);
});
