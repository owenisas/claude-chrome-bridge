// node --test tools/panel/sw-notifier.test.mjs
// The toolbar notifier against a fake `chrome` and a fake bridge. This is not a real
// browser: see the real-Chrome smoke test described in the approvals report.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createApprovals } from './approvals.js';
import { ALARM_NAME, NOTE_PREFIX, createNotifier, hostOfNoteId, noteId } from './sw-notifier.js';

const KEY = 'notifier-test-key-'.repeat(4);

function fakeBridge() {
  const b = { pending: [], down: false, calls: [], domains: [], nextId: 1 };
  b.wait = (host, tool = 'navigate') => { const id = `r${b.nextId++}`; b.pending.push({ request_id: id, host, tool_type: tool, expires_in_ms: 60000 }); return id; };
  b.answer = (host) => { b.pending = b.pending.filter((p) => p.host !== host); };
  b.fetch = async (url, init = {}) => {
    const route = new URL(url).pathname;
    b.calls.push({ route, method: init.method || 'GET', body: init.body ? JSON.parse(init.body) : undefined });
    if (b.down) throw new TypeError('network down');
    const reply = (value, code = 200) => ({ ok: code < 400, status: code, json: async () => value });
    if (init.headers.authorization !== `Bearer ${KEY}`) return reply({}, 401);
    if (route === '/status') return reply({ profile: 'mei', extensions: [{}], approvals: [], allow: { domains: b.domains, temporary: [] }, pending_approvals: b.pending, server_time: Date.now() });
    const { domain } = JSON.parse(init.body);
    if (b.failPost) return reply({}, 500);
    if (route === '/allow') b.domains.push(domain);
    b.answer(domain);
    return reply({ ok: true });
  };
  return b;
}

function fakeChrome({ badge = '', title = 'Open Claude' } = {}) {
  const c = {
    notes: new Map(), created: [], cleared: [], updated: [], session: {}, alarms: new Map(),
    badge: { text: badge, color: null, textColor: null, title }, fail: {}, button: [], alarm: [], apiCalls: 0,
  };
  const gate = (name) => { c.apiCalls++; if (c.fail[name]) throw new Error(`${name} failed`); };
  c.chrome = {
    runtime: { getURL: (p) => `chrome-extension://abc/${p}`, getManifest: () => ({ name: 'Hermes browser (Mei)', action: { default_title: 'Open Claude' } }) },
    action: {
      setBadgeText: async ({ text }) => { gate('badge'); c.badge.text = text; },
      getBadgeText: async () => { gate('badge'); return c.badge.text; },
      setBadgeBackgroundColor: async ({ color }) => { c.badge.color = color; },
      setBadgeTextColor: async ({ color }) => { c.badge.textColor = color; },
      setTitle: async ({ title: t }) => { c.badge.title = t; },
    },
    notifications: {
      create: async (id, options) => { gate('create'); c.notes.set(id, options); c.created.push(id); return id; },
      clear: async (id) => { gate('clear'); c.cleared.push(id); return c.notes.delete(id); },
      getAll: async () => { gate('getAll'); return Object.fromEntries([...c.notes.keys()].map((id) => [id, true])); },
      update: async (id, options) => { c.updated.push([id, options]); Object.assign(c.notes.get(id) || {}, options); return true; },
      onButtonClicked: { addListener: (fn) => c.button.push(fn) },
    },
    alarms: {
      get: async (name) => c.alarms.get(name),
      create: async (name, info) => { c.alarms.set(name, info); },
      onAlarm: { addListener: (fn) => c.alarm.push(fn) },
    },
    storage: { session: {
      get: async (key) => ({ [key]: structuredClone(c.session[key]) }),
      set: async (values) => { Object.assign(c.session, structuredClone(values)); },
    } },
  };
  return c;
}

function setup({ bridge = fakeBridge(), chrome = fakeChrome(), stored = { 'ccb.browserToken': KEY } } = {}) {
  const approvals = createApprovals({
    fetch: bridge.fetch,
    storage: { get: async (k) => (k in stored ? { [k]: stored[k] } : {}) },
    loadConfig: async () => ({ api: 'https://evo.test:8866', profile: 'mei' }),
    setInterval: () => 0, clearInterval: () => {},
  });
  let timer;
  const notifier = createNotifier({ chrome: chrome.chrome, approvals, setInterval: (fn) => { timer = fn; return 1; } });
  return { bridge, chrome, notifier, tick: () => timer(), approvals };
}

const noteTitles = (c) => [...c.notes.values()].map((n) => n.title);

test('a waiting site shows the count and one notification with Allow and Not now', async () => {
  const { bridge, chrome, notifier } = setup();
  bridge.wait('mail.example.test');
  await notifier.poll();
  assert.equal(chrome.badge.text, '1');
  assert.equal(chrome.badge.color, '#C2410C');
  assert.match(chrome.badge.title, /1 waiting for you/);
  assert.deepEqual(noteTitles(chrome), ['Hermes wants to open mail.example.test']);
  const note = chrome.notes.get(noteId('mail.example.test'));
  assert.deepEqual(note.buttons.map((b) => b.title), ['Allow for 1 hour', 'Not now']);
  assert.equal(note.type, 'basic');
  assert.equal(note.requireInteraction, true);
  assert.equal(note.iconUrl, 'chrome-extension://abc/icon-128.png');
});

test('polling again, or a second call for the same site, never notifies twice', async () => {
  const { bridge, chrome, notifier } = setup();
  bridge.wait('mail.example.test');
  await notifier.poll();
  await notifier.poll();
  bridge.wait('mail.example.test', 'click');       // the agent's next call, same site
  await notifier.poll();
  await notifier.poll();
  assert.equal(chrome.created.length, 1);
  assert.equal(chrome.badge.text, '1', 'the count is sites, not calls');
  bridge.wait('shop.example.test');
  await notifier.poll();
  assert.equal(chrome.created.length, 2);
  assert.equal(chrome.badge.text, '2');
  assert.deepEqual(noteTitles(chrome).sort(), ['Hermes wants to open mail.example.test', 'Hermes wants to open shop.example.test']);
});

test('answered elsewhere: the notification and the count go away, only for that site', async () => {
  const { bridge, chrome, notifier } = setup();
  bridge.wait('a.test'); bridge.wait('b.test');
  await notifier.poll();
  assert.equal(chrome.badge.text, '2');
  bridge.answer('a.test');
  await notifier.poll();
  assert.equal(chrome.badge.text, '1');
  assert.deepEqual([...chrome.notes.keys()], [noteId('b.test')]);
  bridge.answer('b.test');
  await notifier.poll();
  assert.equal(chrome.badge.text, '');
  assert.equal(chrome.badge.title, 'Open Claude', 'the toolbar title is restored');
  assert.equal(chrome.notes.size, 0);
});

test('after a request is gone, the same site asking again is announced again', async () => {
  const { bridge, chrome, notifier } = setup();
  bridge.wait('a.test');
  await notifier.poll();
  bridge.answer('a.test');
  await notifier.poll();
  bridge.wait('a.test');
  await notifier.poll();
  assert.equal(chrome.created.length, 2);
  assert.equal(chrome.notes.size, 1);
});

test('the extension\'s own "!" badge is left alone', async () => {
  const { chrome, notifier } = setup({ chrome: fakeChrome({ badge: '!', title: 'Claude: sign in needed' }) });
  await notifier.poll();
  await notifier.poll();
  assert.equal(chrome.badge.text, '!');
  assert.equal(chrome.badge.title, 'Claude: sign in needed');
});

test('a stale number left by an earlier run of the worker is cleared', async () => {
  const { chrome, notifier } = setup({ chrome: fakeChrome({ badge: '3' }) });
  await notifier.poll();
  assert.equal(chrome.badge.text, '');
});

test('not paired: no request to the bridge and nothing shown', async () => {
  const { bridge, chrome, notifier } = setup({ stored: {} });
  bridge.wait('a.test');
  await notifier.poll();
  assert.equal(bridge.calls.length, 0);
  assert.equal(chrome.created.length, 0);
  assert.equal(chrome.badge.text, '');
  const before = chrome.apiCalls;
  await notifier.poll();
  await notifier.poll();
  assert.equal(chrome.apiCalls, before, 'after the first look it makes no browser calls either');
});

test('a wrong key behaves like not paired for the display and shows nothing', async () => {
  const { bridge, chrome, notifier } = setup({ stored: { 'ccb.browserToken': 'wrong-' + KEY } });
  bridge.wait('a.test');
  for (let i = 0; i < 4; i++) await notifier.poll();
  assert.equal(chrome.created.length, 0);
  assert.equal(chrome.badge.text, '');
});

test('the Allow button allows the site for one hour, never for good, and takes the notification away', async () => {
  const { bridge, chrome, notifier } = setup();
  bridge.wait('mail.example.test');
  await notifier.poll();
  await notifier.onButton(noteId('mail.example.test'), 0);
  const posts = bridge.calls.filter((c) => c.method === 'POST');
  assert.deepEqual(posts.map((p) => [p.route, p.body]), [['/allow', { domain: 'mail.example.test', minutes: 60 }]]);
  assert.equal(chrome.notes.size, 0);
  assert.equal(chrome.badge.text, '', 'the count is refreshed straight away');
});

test('the Not now button refuses and takes the notification away', async () => {
  const { bridge, chrome, notifier } = setup();
  bridge.wait('mail.example.test');
  await notifier.poll();
  await notifier.onButton(noteId('mail.example.test'), 1);
  assert.deepEqual(bridge.calls.filter((c) => c.method === 'POST').map((p) => [p.route, p.body]), [['/refuse', { domain: 'mail.example.test' }]]);
  assert.equal(chrome.notes.size, 0);
  assert.equal(chrome.badge.text, '');
});

test('a failed answer keeps the notification, says where else to answer, and does not throw', async () => {
  const { bridge, chrome, notifier } = setup();
  bridge.wait('mail.example.test');
  await notifier.poll();
  bridge.failPost = true;
  await notifier.onButton(noteId('mail.example.test'), 0);
  assert.equal(chrome.notes.size, 1);
  assert.match(chrome.updated.at(-1)[1].message, /Open the Hermes browser panel/);
  assert.equal(chrome.badge.text, '1');
});

test('other buttons and other notifications are ignored', async () => {
  const { bridge, chrome, notifier } = setup();
  await notifier.onButton('some-other-note', 0);
  await notifier.onButton(noteId('a.test'), 2);
  await notifier.onButton(undefined, 0);
  assert.equal(bridge.calls.length, 0);
  assert.equal(chrome.updated.length, 0);
});

test('a worker restart does not announce again: not while it is up, and not after it was dismissed', async () => {
  const bridge = fakeBridge();
  const chrome = fakeChrome();
  bridge.wait('mail.example.test');
  await setup({ bridge, chrome }).notifier.poll();
  assert.equal(chrome.created.length, 1);

  const restarted = setup({ bridge, chrome });       // new worker, same browser state
  await restarted.notifier.poll();
  assert.equal(chrome.created.length, 1, 'still on screen: not created again');

  chrome.notes.clear();                               // the person dismissed it
  const again = setup({ bridge, chrome });
  await again.notifier.poll();
  assert.equal(chrome.created.length, 1, 'dismissed: not announced again for the same wait');
  assert.equal(chrome.badge.text, '1', 'the toolbar count stays');
});

test('a restart with the notification still up but no memory of it does not pop it up again', async () => {
  const bridge = fakeBridge();
  const chrome = fakeChrome();
  bridge.wait('mail.example.test');
  await setup({ bridge, chrome }).notifier.poll();
  chrome.session = {};                                // session storage lost
  await setup({ bridge, chrome }).notifier.poll();
  assert.equal(chrome.created.length, 1);
});

test('bridge out of reach: the display is kept for a few polls, then cleared', async () => {
  const { bridge, chrome, notifier } = setup();
  bridge.wait('a.test');
  await notifier.poll();
  bridge.down = true;
  for (const failed of [1, 2]) {
    await notifier.poll();
    assert.equal(chrome.badge.text, '1', `still showing after ${failed} failed poll(s)`);
  }
  await notifier.poll();                               // the third failure in a row
  assert.equal(chrome.badge.text, '');
  assert.equal(chrome.notes.size, 0);
  bridge.down = false;
  await notifier.poll();
  assert.equal(chrome.badge.text, '1', 'and it comes back when the bridge does');
});

test('nothing throws when the browser calls fail', async () => {
  const { bridge, chrome, notifier } = setup();
  chrome.fail = { badge: true, create: true, getAll: true, clear: true };
  bridge.wait('a.test');
  await notifier.poll();
  await notifier.poll();
  bridge.answer('a.test');
  await notifier.poll();
  await notifier.onButton(noteId('a.test'), 0);
  chrome.chrome.storage.session.set = async () => { throw new Error('no storage'); };
  bridge.wait('b.test');
  await notifier.poll();
});

test('overlapping polls share one request', async () => {
  const { bridge, notifier } = setup();
  await Promise.all([notifier.poll(), notifier.poll(), notifier.poll()]);
  assert.equal(bridge.calls.filter((c) => c.route === '/status').length, 1);
  await notifier.poll();
  assert.equal(bridge.calls.filter((c) => c.route === '/status').length, 2);
});

test('start: polls now, every interval, and on the fallback alarm; creates the alarm once', async () => {
  const { bridge, chrome, notifier, tick } = setup();
  notifier.start();
  notifier.start();                                    // idempotent
  assert.equal(chrome.button.length, 1);
  assert.equal(chrome.alarm.length, 1);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(bridge.calls.filter((c) => c.route === '/status').length, 1, 'polled at start');
  assert.deepEqual(chrome.alarms.get(ALARM_NAME), { periodInMinutes: 0.5 });
  bridge.wait('a.test');
  tick();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(chrome.badge.text, '1', 'the interval polls');
  bridge.wait('b.test');
  chrome.alarm[0]({ name: 'some-other-alarm' });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(chrome.badge.text, '1', 'an unrelated alarm does nothing');
  chrome.alarm[0]({ name: ALARM_NAME });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(chrome.badge.text, '2', 'the fallback alarm polls');
  // a button click arriving through the real listener
  chrome.button[0](noteId('a.test'), 1);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.ok(bridge.calls.some((c) => c.route === '/refuse' && c.body.domain === 'a.test'));
});

test('start survives a missing API', async () => {
  const chrome = fakeChrome();
  delete chrome.chrome.alarms;
  delete chrome.chrome.notifications.onButtonClicked;
  const { notifier } = setup({ chrome });
  assert.doesNotThrow(() => notifier.start());
  await new Promise((resolve) => setTimeout(resolve, 20));
});

test('notification ids carry the host safely, underscores included', () => {
  for (const host of ['mail.example.test', 'a_b.example.test', 'xn--bcher-kva.test', '[::1]', 'x.test:8080']) {
    const id = noteId(host);
    assert.ok(id.startsWith(NOTE_PREFIX));
    assert.ok(!id.includes('_'), id);       // the stock handler splits ids on "_"
    assert.equal(hostOfNoteId(id), host);
  }
  assert.equal(hostOfNoteId('other'), '');
  assert.equal(hostOfNoteId(NOTE_PREFIX + '%E0%A4%A'), '');
});

test('the count is capped for the toolbar', async () => {
  const { bridge, chrome, notifier } = setup();
  for (let i = 0; i < 101; i++) bridge.wait(`h${i}.test`);
  await notifier.poll();
  assert.equal(chrome.badge.text, '99+');
});

test('the notification says what the agent really wants, the same words as the panel', async () => {
  const { bridge, chrome, notifier } = setup();
  bridge.wait('plain.test', 'navigate');
  bridge.wait('script.test', 'execute_javascript');
  bridge.wait('mixed.test', 'navigate');
  bridge.wait('mixed.test', 'read_network_requests');
  await notifier.poll();
  assert.equal(chrome.notes.get(noteId('plain.test')).message, 'Your agent wants to open a page.');
  assert.equal(chrome.notes.get(noteId('script.test')).message, 'Your agent wants to run a script on a page.');
  assert.equal(chrome.notes.get(noteId('mixed.test')).message, 'Your agent wants to see what a page sends and receives.');
  assert.equal(chrome.notes.get(noteId('script.test')).title, 'Hermes wants to open script.test');
  assert.deepEqual(chrome.notes.get(noteId('script.test')).buttons.map((b) => b.title), ['Allow for 1 hour', 'Not now']);
});
