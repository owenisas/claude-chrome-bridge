// Behaviour of patch_session_group_reuse: the patched getOrCreateSessionTabContext is cut out of a real
// patched build and run against a fake chrome API.
//
//   node --test tools/test_session_group_reuse.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const STOCK = path.join(ROOT, 'extension-clean', 'manifest.json');
const skip = !fs.existsSync(STOCK) && 'needs the stock extension copy in extension-clean/';

function patchedMethod() {
  const out = fs.mkdtempSync(path.join(ROOT, 'tmp', 'group-reuse-'));
  fs.rmSync(out, { recursive: true });
  const built = spawnSync('python3', ['-I', path.join(ROOT, 'tools/apply-patches.py'), '--src', path.join(ROOT, 'extension-clean'), '--out', out,
    '--hermes-profile', 'mei', '--bridge-ws', 'wss://evo.local:8865', '--bridge-http', 'https://evo.local:8866'], { encoding: 'utf8' });
  assert.equal(built.status, 0, built.stdout + built.stderr);
  const bundle = fs.readFileSync(path.join(out, 'assets', 'mcpPermissions-BAI1woDG.js'), 'utf8');
  fs.rmSync(out, { recursive: true, force: true });
  const start = bundle.indexOf('async getOrCreateSessionTabContext(t,r){');
  assert.ok(start > 0, 'method present');
  let depth = 0;
  let end = bundle.indexOf('{', start);
  for (let i = end; i < bundle.length; i++) {
    if (bundle[i] === '{') depth++;
    else if (bundle[i] === '}' && --depth === 0) { end = i + 1; break; }
  }
  const body = bundle.slice(bundle.indexOf('{', start) + 1, end - 1);
  assert.ok(body.includes('ccbKeep'), 'the reuse code is inside the method');
  // `e` is the class in the bundle (for e.SESSION_GROUP_COLORS); `this` provides createGroup.
  // eslint-disable-next-line no-new-func
  return new Function('chrome', 'e', 't', 'r', `return (async function(){${body}}).call(this)`);
}

const COLORS = ['blue', 'cyan', 'green', 'orange', 'red', 'pink', 'purple', 'grey'];

// A small fake browser: windows, groups and tabs, plus a log of what the code changed.
function browser({ groups = [], tabs = [], focused = 1, failQuery = false, sessions = {} } = {}) {
  let nextTab = 1000;
  let nextGroup = 500;
  const log = [];
  const chrome = {
    storage: { session: { async get(key) { return key === 'mcpSessionTabGroups' ? { mcpSessionTabGroups: { ...sessions } } : {}; } } },
    tabGroups: {
      async query() { if (failQuery) throw new Error('boom'); return groups.map((g) => ({ ...g })); },
      async get(id) { const g = groups.find((x) => x.id === id); if (!g) throw new Error('no group'); return { ...g }; },
      async update(id, props) { log.push(['update', id, props]); Object.assign(groups.find((x) => x.id === id), props); },
    },
    tabs: {
      async query({ groupId }) { return tabs.filter((t) => t.groupId === groupId).map((t) => ({ ...t })); },
      async group({ groupId, tabIds }) {
        log.push(['group', groupId, tabIds]);
        const g = groups.find((x) => x.id === groupId);
        for (const id of tabIds) { const t = tabs.find((x) => x.id === id); t.groupId = groupId; t.windowId = g.windowId; }
      },
      async remove(ids) { log.push(['remove', ids]); for (const id of ids) tabs.splice(tabs.findIndex((t) => t.id === id), 1); },
      async create({ windowId, url }) { const t = { id: nextTab++, windowId, url, groupId: -1 }; tabs.push(t); log.push(['create', windowId]); return { ...t }; },
    },
    windows: {
      async getLastFocused() { return { id: focused }; },
      async create() { throw new Error('should not open a window'); },
    },
  };
  const self = {
    async createGroup(tabId) {
      const id = nextGroup++;
      const t = tabs.find((x) => x.id === tabId);
      groups.push({ id, windowId: t.windowId, title: '' });
      t.groupId = id;
      return { chromeGroupId: id };
    },
  };
  return { chrome, self, log, groups, tabs };
}

const run = async (method, world, tabGroupId, opts) =>
  method.call(world.self, world.chrome, { SESSION_GROUP_COLORS: COLORS }, tabGroupId, { displayName: 'Hermes - Mei', colorIndex: 0, ...opts });

test('a group the extension forgot is found again by its name; nothing new is opened', { skip }, async () => {
  const method = patchedMethod();
  const world = browser({
    groups: [{ id: 7, windowId: 1, title: 'Hermes - Mei' }, { id: 8, windowId: 1, title: 'Work' }],
    tabs: [{ id: 1, windowId: 1, groupId: 7, url: 'https://news.example/' }, { id: 2, windowId: 1, groupId: 8, url: 'https://mail.example/' }],
  });
  const ctx = await run(method, world, undefined, { createIfEmpty: true });
  assert.equal(ctx.tabGroupId, 7);
  assert.deepEqual(ctx.availableTabs.map((t) => t.id), [1]);
  assert.equal(world.log.filter(([kind]) => kind === 'create').length, 0);
});

test('also without createIfEmpty, and when the remembered group id is stale', { skip }, async () => {
  const method = patchedMethod();
  const world = browser({ groups: [{ id: 9, windowId: 1, title: 'Hermes - Mei' }], tabs: [{ id: 3, windowId: 1, groupId: 9, url: 'https://a.example/' }] });
  assert.equal((await run(method, world, undefined, { createIfEmpty: false })).tabGroupId, 9);
  assert.equal((await run(method, world, 4242, { createIfEmpty: false })).tabGroupId, 9, 'a stale id falls through to the search');
});

test('duplicates in the same window are folded into one group, and no tab is ever closed', { skip }, async () => {
  const method = patchedMethod();
  const world = browser({
    groups: [{ id: 10, windowId: 1, title: 'Hermes - Mei' }, { id: 11, windowId: 1, title: 'Hermes - Mei' }, { id: 12, windowId: 2, title: 'Hermes - Mei' }],
    tabs: [
      { id: 20, windowId: 1, groupId: 10, url: 'https://shop.example/cart' },
      { id: 21, windowId: 1, groupId: 10, url: 'https://docs.example/' },
      { id: 22, windowId: 1, groupId: 11, url: 'https://news.example/' },
      { id: 23, windowId: 1, groupId: 11, url: 'chrome://newtab/', status: 'complete' },
      { id: 24, windowId: 1, groupId: 11, url: 'chrome://newtab/', active: true },
      { id: 25, windowId: 2, groupId: 12, url: 'https://other-window.example/' },
    ],
  });
  const ctx = await run(method, world, undefined, { createIfEmpty: true });
  assert.equal(ctx.tabGroupId, 10, 'focused window first, then most tabs');
  assert.deepEqual(world.log.find(([kind]) => kind === 'group'), ['group', 10, [22, 23, 24]], 'every tab is moved, blank ones too');
  assert.equal(world.log.filter(([kind]) => kind === 'remove').length, 0, 'nothing is closed');
  assert.deepEqual(ctx.availableTabs.map((t) => t.id).sort(), [20, 21, 22, 23, 24]);
  assert.equal(world.tabs.find((t) => t.id === 25).groupId, 12, 'a group in another window is left alone');
});

test('the focused window wins over a bigger group elsewhere, and ties go to the group with the oldest tab', { skip }, async () => {
  const method = patchedMethod();
  const world = browser({
    focused: 2,
    groups: [{ id: 30, windowId: 1, title: 'Hermes - Mei' }, { id: 31, windowId: 2, title: 'Hermes - Mei' }, { id: 32, windowId: 2, title: 'Hermes - Mei' }],
    tabs: [
      { id: 40, windowId: 1, groupId: 30, url: 'https://a.example/' }, { id: 41, windowId: 1, groupId: 30, url: 'https://b.example/' },
      { id: 43, windowId: 2, groupId: 31, url: 'https://c.example/' }, { id: 42, windowId: 2, groupId: 32, url: 'https://d.example/' },
    ],
  });
  const ctx = await run(method, world, undefined, { createIfEmpty: true });
  assert.equal(ctx.tabGroupId, 32, 'tab 42 is older than tab 43');
  assert.deepEqual(world.log.find(([kind]) => kind === 'group'), ['group', 32, [43]]);
  assert.equal(world.tabs.find((t) => t.id === 40).groupId, 30, 'the other window is untouched');
});

test("another guest's group, or a group with a similar name, is never taken", { skip }, async () => {
  const method = patchedMethod();
  const world = browser({
    groups: [{ id: 50, windowId: 1, title: 'Hermes - Patrick' }, { id: 51, windowId: 1, title: 'hermes - mei' }, { id: 52, windowId: 1, title: 'Hermes - Mei (old)' }],
    tabs: [{ id: 60, windowId: 1, groupId: 50, url: 'https://p.example/' }, { id: 61, windowId: 1, groupId: 51, url: 'https://q.example/' }, { id: 62, windowId: 1, groupId: 52, url: 'https://r.example/' }],
  });
  const ctx = await run(method, world, undefined, { createIfEmpty: true });
  assert.ok(![50, 51, 52].includes(ctx.tabGroupId), 'a new group was made instead');
  assert.equal(world.log.filter(([kind]) => kind === 'create').length, 1);
  assert.equal(world.log.filter(([kind]) => kind === 'group' || kind === 'remove').length, 0);
});

test('nothing to find, or an error while looking: the stock behaviour, unchanged', { skip }, async () => {
  const method = patchedMethod();
  const empty = browser();
  assert.equal(await run(method, empty, undefined, { createIfEmpty: false }), undefined, 'no group and no createIfEmpty: nothing');
  const made = await run(method, empty, undefined, { createIfEmpty: true });
  assert.equal(made.tabCount, 1);
  assert.equal(empty.groups.find((g) => g.id === made.tabGroupId).title, 'Hermes - Mei');
  const broken = browser({ failQuery: true, groups: [{ id: 70, windowId: 1, title: 'Hermes - Mei' }], tabs: [{ id: 71, windowId: 1, groupId: 70, url: 'https://x.example/' }] });
  const fallback = await run(method, broken, undefined, { createIfEmpty: true });
  assert.notEqual(fallback.tabGroupId, 70, 'a failing lookup never breaks the call');
});

test('a group that is still remembered is used as before, with no search at all', { skip }, async () => {
  const method = patchedMethod();
  const world = browser({
    groups: [{ id: 80, windowId: 1, title: 'Hermes - Mei' }, { id: 81, windowId: 1, title: 'Hermes - Mei' }],
    tabs: [{ id: 90, windowId: 1, groupId: 80, url: 'https://a.example/' }, { id: 91, windowId: 1, groupId: 81, url: 'chrome://newtab/' }],
  });
  const ctx = await run(method, world, 80, { createIfEmpty: true });
  assert.equal(ctx.tabGroupId, 80);
  assert.equal(world.log.filter(([kind]) => kind === 'group' || kind === 'remove' || kind === 'create').length, 0);
});

test('a status mark the extension put on the title (⌛, 🔔, ✅) still matches, and the plain name is put back', { skip }, async () => {
  const method = patchedMethod();
  for (const mark of ['⌛', '🔔', '✅']) {
    const world = browser({ groups: [{ id: 100, windowId: 1, title: `${mark}Hermes - Mei` }], tabs: [{ id: 101, windowId: 1, groupId: 100, url: 'https://a.example/' }] });
    const ctx = await run(method, world, undefined, { createIfEmpty: true });
    assert.equal(ctx.tabGroupId, 100, mark);
    assert.equal(world.groups[0].title, 'Hermes - Mei', `${mark} removed`);
  }
});

test('a group another session already uses is never taken or folded', { skip }, async () => {
  const method = patchedMethod();
  const world = browser({
    sessions: { 'claude-chrome-bridge': 110 },
    groups: [{ id: 110, windowId: 1, title: 'Hermes - Mei' }, { id: 111, windowId: 1, title: '✅Hermes - Mei' }],
    tabs: [{ id: 120, windowId: 1, groupId: 110, url: 'https://theirs.example/' }, { id: 121, windowId: 1, groupId: 111, url: 'https://mine.example/' }],
  });
  const ctx = await run(method, world, undefined, { createIfEmpty: true });
  assert.equal(ctx.tabGroupId, 111);
  assert.equal(world.tabs.find((t) => t.id === 120).groupId, 110, 'the other session keeps its tab');
  assert.equal(world.log.filter(([kind]) => kind === 'group' || kind === 'remove').length, 0);
});

test('after a restart an agent tab looks like a new-tab page: folding moves it, never closes it', { skip }, async () => {
  // Chrome brings a grouped tab back as chrome://newtab/ with the real page one step back in its history.
  const method = patchedMethod();
  const world = browser({
    groups: [{ id: 130, windowId: 1, title: 'Hermes - Mei' }, { id: 131, windowId: 1, title: '✅Hermes - Mei' }],
    tabs: [
      { id: 140, windowId: 1, groupId: 130, url: 'https://a.example/', status: 'complete' },
      { id: 142, windowId: 1, groupId: 131, url: 'chrome://newtab/', status: 'complete' },
      { id: 143, windowId: 1, groupId: 131, url: 'chrome://newtab/', status: 'complete' },
    ],
  });
  const ctx = await run(method, world, undefined, { createIfEmpty: true });
  assert.equal(ctx.tabGroupId, 130);
  assert.deepEqual(world.log.find(([kind]) => kind === 'group'), ['group', 130, [142, 143]]);
  assert.equal(world.log.filter(([kind]) => kind === 'remove').length, 0);
  assert.equal(world.tabs.length, 3, 'every tab is still there');
});
