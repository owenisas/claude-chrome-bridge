#!/usr/bin/env node
// Unit tests for the tab-group janitor's decision logic (tools/janitor/ccb-janitor.js, planSweep).
// No browser needed. The browser-level behaviour is covered by janitor-browser-selftest.mjs.
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { planSweep, isOurs, markOf, stripMark, isBlankUrl, DEFAULTS } =
  await import(path.join(ROOT, 'tools/janitor/ccb-janitor.js'));

let passed = 0, failed = 0;
const check = (name, fn) => {
  try { fn(); passed++; console.log(`  ok    ${name}`); }
  catch (e) { failed++; console.error(`  FAIL  ${name}\n        ${e.message}`); }
};

const MIN = 60 * 1000, HOUR = 60 * MIN;
const NOW = 1_000_000_000_000;
const tab = (o = {}) => ({ id: 1, url: 'https://gemini.google.com/app/x', pinned: false, audible: false, active: false, lastAccessed: NOW - 5 * HOUR, ...o });
const group = (title, tabs = [tab()], o = {}) => ({ id: 10, title, windowId: 1, tabs, ...o });
const plan = (groups, o = {}) => planSweep(groups, { now: NOW, cfg: DEFAULTS, ...o });
const one = (g, o) => plan([g], o)[0];

console.log('identification');
check('recognises the bridge names, with and without a status mark', () => {
  for (const t of ['Claude (local bridge)', '✅ Claude (local bridge)', '⌛Claude (local bridge)', '🔔 cli', 'CC Automation-agents 3f9a', '✅ CC proj 0001'])
    assert.ok(isOurs(t), t);
});
check('ignores the stock Claude group and anything else', () => {
  for (const t of ['Claude', '✅ Claude', 'Research', 'My tabs', '', 'CCX thing', 'Claude (local bridge) copy'])
    assert.ok(!isOurs(t), JSON.stringify(t));
});
check('mark parsing', () => {
  assert.equal(markOf('✅ x'), 'done'); assert.equal(markOf('⌛x'), 'working'); assert.equal(markOf('🔔 x'), 'waiting'); assert.equal(markOf('x'), null);
  assert.equal(stripMark('✅ Claude (local bridge)'), 'Claude (local bridge)');
});
check('blank url detection, including the bridge error page', () => {
  for (const u of ['', 'chrome://newtab/', 'about:blank', 'chrome-error://chromewebdata/', 'https://chrome//extensions/?id=x'])
    assert.ok(isBlankUrl(u), u);
  assert.ok(!isBlankUrl('https://example.com/'));
});
check('foreign groups are not even listed', () => {
  assert.equal(plan([group('Research'), group('Claude')]).length, 0);
});

console.log('keep rules');
check('waiting groups are always kept, however old', () => {
  assert.equal(one(group('🔔 Claude (local bridge)', [tab({ lastAccessed: 1 })])).reason, 'waiting for the person');
});
check('working groups are kept, unless idle past the 6 h safety limit (stuck mark)', () => {
  assert.equal(one(group('⌛ Claude (local bridge)', [tab({ lastAccessed: NOW - 5 * HOUR })])).reason, 'working');
  const r = one(group('⌛ Claude (local bridge)', [tab({ lastAccessed: NOW - 7 * HOUR })]));
  assert.equal(r.action, 'close'); assert.match(r.reason, /stuck working/);
  // the usual protections still apply to a stuck group
  assert.equal(one(group('⌛ Claude (local bridge)', [tab({ lastAccessed: NOW - 7 * HOUR, pinned: true })])).action, 'keep');
  // no activity data at all: keep
  assert.equal(one(group('⌛ Claude (local bridge)', [tab({ lastAccessed: 0 })])).action, 'keep');
});
check('pinned, audible and in-view groups are kept', () => {
  const old = { lastAccessed: NOW - 9 * HOUR };
  assert.equal(one(group('Claude (local bridge)', [tab({ ...old, pinned: true })])).action, 'keep');
  assert.equal(one(group('Claude (local bridge)', [tab({ ...old, audible: true })])).action, 'keep');
  assert.equal(one(group('Claude (local bridge)', [tab({ ...old, active: true })]), { visibleWindowIds: [1] }).action, 'keep');
});
check('an active tab protects the group whether or not Chrome is the focused app', () => {
  // visibleWindowIds is every window that is not minimized; focus is not required
  assert.equal(one(group('Claude (local bridge)', [tab({ active: true })]), { visibleWindowIds: [1] }).action, 'keep');
});
check('an active tab in a minimized (not visible) window does not protect the group', () => {
  assert.equal(one(group('Claude (local bridge)', [tab({ active: true })]), { visibleWindowIds: [2] }).action, 'close');
});
check('no activity data at all keeps the group', () => {
  assert.equal(one(group('Claude (local bridge)', [tab({ lastAccessed: 0 })])).reason, 'no activity data');
});
check('an empty group is kept (nothing to close)', () => {
  assert.equal(one(group('Claude (local bridge)', [])).action, 'keep');
});

console.log('timing');
check('done groups close after 30 minutes, not before', () => {
  assert.equal(one(group('✅ Claude (local bridge)', [tab({ lastAccessed: NOW - 29 * MIN })])).action, 'keep');
  assert.equal(one(group('✅ Claude (local bridge)', [tab({ lastAccessed: NOW - 31 * MIN })])).action, 'close');
});
check('blank-only groups close after 30 minutes', () => {
  assert.equal(one(group('Claude (local bridge)', [tab({ url: 'chrome://newtab/', lastAccessed: NOW - 31 * MIN })])).action, 'close');
});
check('other groups wait 3 hours', () => {
  assert.equal(one(group('Claude (local bridge)', [tab({ lastAccessed: NOW - 2 * HOUR })])).action, 'keep');
  assert.equal(one(group('Claude (local bridge)', [tab({ lastAccessed: NOW - 3.1 * HOUR })])).action, 'close');
});
check('a recent tool call into the group resets the clock', () => {
  const g = group('✅ Claude (local bridge)', [tab({ lastAccessed: NOW - 5 * HOUR })]);
  assert.equal(one(g, { use: { 10: NOW - 2 * MIN } }).action, 'keep');
  assert.equal(one(g, { use: { 10: NOW - 40 * MIN } }).action, 'close');
});
check('the freshest tab decides for a multi-tab group', () => {
  const g = group('✅ Claude (local bridge)', [tab({ id: 1, lastAccessed: NOW - 5 * HOUR }), tab({ id: 2, lastAccessed: NOW - 10 * MIN })]);
  assert.equal(one(g).action, 'keep');
});
check('custom limits apply', () => {
  const cfg = { ...DEFAULTS, finishedTtlMs: 1000, idleTtlMs: 2000 };
  assert.equal(one(group('Claude (local bridge)', [tab({ lastAccessed: NOW - 3000 })]), { cfg }).action, 'close');
});

console.log('output');
check('close rows carry every tab id, the mark and a reason', () => {
  const r = one(group('✅ CC proj 1', [tab({ id: 7 }), tab({ id: 8 })]));
  assert.deepEqual(r.tabIds, [7, 8]); assert.equal(r.mark, 'done'); assert.match(r.reason, /done for/);
});

console.log('runtime (mocked chrome)');
const { createJanitor } = await import(path.join(ROOT, 'tools/janitor/ccb-janitor.js'));
function fakeChrome({ groups, tabs, windows }) {
  const calls = [];
  const store = {};
  const c = {
    calls,
    tabGroups: { query: async () => groups },
    tabs: {
      query: async () => tabs.filter((t) => !t._gone),
      create: async (o) => { calls.push(['create', o]); const t = { id: 900 + calls.length, windowId: o.windowId, groupId: -1, url: 'chrome://newtab/' }; tabs.push(t); return t; },
      remove: async (ids) => { calls.push(['remove', [].concat(ids)]); for (const t of tabs) if ([].concat(ids).includes(t.id)) t._gone = true; },
      get: async (id) => tabs.find((t) => t.id === id),
    },
    windows: { getAll: async () => windows },
    storage: { local: { get: async (k) => ({ [k]: store[k] }), set: async (o) => { Object.assign(store, o); } } },
    alarms: { create: () => {}, onAlarm: { addListener: () => {} } },
  };
  return c;
}
const mkTab = (id, windowId, groupId, o = {}) => ({ id, windowId, groupId, url: 'https://x.test/', pinned: false, audible: false, active: false, lastAccessed: 1, ...o });
const T0 = 1_000_000_000_000;

await (async () => {
  // group 5 is every tab in window 1, which is not focused
  const chrome = fakeChrome({
    groups: [{ id: 5, title: '✅ Claude (local bridge)', windowId: 1 }],
    tabs: [mkTab(1, 1, 5), mkTab(2, 1, 5)],
    windows: [{ id: 1, focused: false }],
  });
  const j = createJanitor(chrome, { now: () => T0 });
  const r = await j.sweep({ apply: true });
  try {
    assert.equal(r.closed.length, 1);
    const kinds = chrome.calls.map((c) => c[0]);
    assert.deepEqual(kinds, ['create', 'remove'], 'a blank tab is opened before the group is closed');
    assert.equal(chrome.calls[0][1].windowId, 1);
    assert.equal(chrome.calls[0][1].active, false);
    passed++; console.log('  ok    a group that is every tab in its window leaves a blank tab behind');
  } catch (e) { failed++; console.error('  FAIL  a group that is every tab in its window leaves a blank tab behind\n        ' + e.message); }
})();

await (async () => {
  // group 5 shares its window with an ordinary tab: no blank tab is added
  const chrome = fakeChrome({
    groups: [{ id: 5, title: '✅ Claude (local bridge)', windowId: 1 }],
    tabs: [mkTab(1, 1, 5), mkTab(2, 1, -1)],
    windows: [{ id: 1, focused: false }],
  });
  const j = createJanitor(chrome, { now: () => T0 });
  await j.sweep({ apply: true });
  try {
    assert.deepEqual(chrome.calls.map((c) => c[0]), ['remove']);
    assert.deepEqual(chrome.calls[0][1], [1]);
    passed++; console.log('  ok    a group that shares its window just closes (the other tab is untouched)');
  } catch (e) { failed++; console.error('  FAIL  a group that shares its window just closes\n        ' + e.message); }
})();

await (async () => {
  // management calls are not activity; ordinary calls are
  const chrome = fakeChrome({
    groups: [{ id: 5, title: '✅ CC proj abcd', windowId: 1 }],
    tabs: [mkTab(1, 1, 5), mkTab(2, 1, -1)],
    windows: [{ id: 1, focused: false }],
  });
  let t = T0;
  const j = createJanitor(chrome, { now: () => t });
  await j.noteCall('ccb_tab_groups', {}, { displayName: 'CC proj abcd' });
  t = T0 + 5 * 3600 * 1000;
  let r = await j.sweep({});
  try {
    assert.equal(r.wouldClose.length, 1, 'a ccb_tab_groups call did not count as use');
    await j.noteCall('navigate', { tabId: 1 }, { displayName: 'CC proj abcd' });
    r = await j.sweep({});
    assert.equal(r.wouldClose.length, 0, 'a navigate call into the group did count');
    passed++; console.log('  ok    tool calls reset the idle clock; ccb_tab_groups calls do not');
  } catch (e) { failed++; console.error('  FAIL  call recording\n        ' + e.message); }
})();

await (async () => {
  // close refuses groups that are not ours
  const chrome = fakeChrome({
    groups: [{ id: 5, title: 'Research', windowId: 1 }],
    tabs: [mkTab(1, 1, 5)], windows: [{ id: 1, focused: false }],
  });
  const j = createJanitor(chrome, { now: () => T0 });
  try {
    await assert.rejects(() => j.tool({ action: 'close', groupId: 5 }), /not one of the bridge/);
    assert.equal(chrome.calls.length, 0);
    passed++; console.log('  ok    close refuses a foreign group and touches nothing');
  } catch (e) { failed++; console.error('  FAIL  close refuses a foreign group\n        ' + e.message); }
})();

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
