#!/usr/bin/env node
/**
 * Self-test for wait_for (local-tools.mjs), with no bridge and no browser:
 * the probe it builds runs against a small fake page in a node:vm context,
 * and the fake extension answers javascript_tool the way the real one does.
 *
 *   node bridge/waitfor-selftest.mjs
 */
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { awaitBareAsyncIife, runBatch, runWaitFor } from './local-tools.mjs';

// ---- a fake page whose state the test changes over (virtual) time
function makePage() {
  const page = { href: 'https://allowed.test/start', body: 'Loading', nodes: [], shadow: [], hidden: new Set(), navigating: false };
  const el = (sel, hidden) => ({ sel, getClientRects: () => (hidden ? [] : [{}]) });
  const query = (list) => (sel) => list.filter((n) => n.sel === sel).map((n) => el(n.sel, page.hidden.has(n.sel)));
  const shadowRoot = {
    querySelectorAll: (sel) => (sel === '*' ? [] : query(page.shadow)(sel)),
    get textContent() { return page.shadow.map((n) => n.text || '').join(' '); },
  };
  const host = { shadowRoot };
  const document = {
    querySelectorAll: (sel) => (sel === '*' ? (page.shadow.length ? [host] : []) : query(page.nodes)(sel)),
    get body() { return { innerText: page.body }; },
  };
  const context = vm.createContext({
    document,
    location: { get href() { return page.href; } },
    getComputedStyle: () => ({ visibility: 'visible' }),
    String, Promise,
  });
  return { page, context };
}

// the extension's javascript_tool: evaluate, await, hand back text blocks
function fakeExtension({ page, context }, log) {
  return async (tool, args) => {
    log.push(tool);
    if (page.denied) return { content: [{ type: 'text', text: 'Permission denied for JavaScript execution on this domain' }], is_error: true, error_code: 'js_permission_denied' };
    if (tool === 'computer') return { content: [{ type: 'text', text: 'Clicked' }] };
    assert.equal(tool, 'javascript_tool');
    if (page.navigating) return { content: [{ type: 'text', text: 'Failed to execute JavaScript: the tab navigated or was closed mid-evaluation' }], is_error: true };
    // REPL mode as measured in Chrome: `await <expr>` yields the value, a bare
    // trailing promise comes back as {} (not awaited)
    const code = args.text.trim();
    const awaited = /^await\s/.test(code);
    let value;
    try {
      value = vm.runInContext(awaited ? code.replace(/^await\s+/, '') : code, context);
      if (awaited) value = await value;
      else if (value instanceof Promise || value?.constructor?.name === 'Promise') value = '{}';
    } catch (e) {
      return { content: [{ type: 'text', text: `JavaScript execution error: ${e.name}: ${e.message}` }], is_error: true, error_code: 'js_execution_error' };
    }
    return { content: [{ type: 'text', text: String(value) }, { type: 'text', text: '\n\nTab Context:\n- Executed on tabId: 1' }] };
  };
}

// virtual clock: sleep() runs the next scheduled page change instead of waiting
function clock(events) {
  let now = 0;
  const realNow = Date.now;
  Date.now = () => now;
  return {
    sleep: async (ms) => { now += ms; for (const e of events) if (!e.done && e.at <= now) { e.done = true; e.run(); } },
    restore: () => { Date.now = realNow; },
  };
}

async function check(name, fn) {
  try { await fn(); console.log(`ok   ${name}`); } catch (e) { console.log(`FAIL ${name}\n     ${e.message}`); process.exitCode = 1; }
}

const textOf = (r) => r.content.map((b) => b.text).join(' ');

await check('selector appears after 2 s; returns as soon as it is there', async () => {
  const fp = makePage(); const log = [];
  const c = clock([{ at: 2000, run: () => fp.page.nodes.push({ sel: '#done' }) }]);
  try {
    const r = await runWaitFor(fakeExtension(fp, log), { tabId: 1, selector: '#done', interval: 500 }, c.sleep);
    assert.ok(!r.is_error, textOf(r));
    assert.match(textOf(r), /^met after 2\.0s \(5 polls\): selector "#done"/);
  } finally { c.restore(); }
});

await check('text inside a shadow root counts', async () => {
  const fp = makePage(); const log = [];
  const c = clock([{ at: 600, run: () => fp.page.shadow.push({ sel: 'span', text: 'Upload complete' }) }]);
  try {
    const r = await runWaitFor(fakeExtension(fp, log), { tabId: 1, text: 'Upload complete' }, c.sleep);
    assert.ok(!r.is_error, textOf(r));
  } finally { c.restore(); }
});

await check('selector in a shadow root, visible:true skips a hidden match', async () => {
  const fp = makePage(); const log = [];
  fp.page.shadow.push({ sel: 'button.send' });
  fp.page.hidden.add('button.send');
  const c = clock([{ at: 900, run: () => fp.page.hidden.delete('button.send') }]);
  try {
    const r = await runWaitFor(fakeExtension(fp, log), { tabId: 1, selector: 'button.send', visible: true }, c.sleep);
    assert.ok(!r.is_error, textOf(r));
    assert.match(textOf(r), /met after 0\.9s/);
  } finally { c.restore(); }
});

await check('gone: waits for a spinner to disappear', async () => {
  const fp = makePage(); const log = [];
  fp.page.nodes.push({ sel: '.spinner' });
  const c = clock([{ at: 1200, run: () => { fp.page.nodes = []; } }]);
  try {
    const r = await runWaitFor(fakeExtension(fp, log), { tabId: 1, selector: '.spinner', gone: true }, c.sleep);
    assert.ok(!r.is_error, textOf(r));
    assert.match(textOf(r), /no selector/);
  } finally { c.restore(); }
});

await check('url + js together; a navigation in between is retried', async () => {
  const fp = makePage(); const log = [];
  fp.page.count = 0;
  fp.context.page = fp.page;
  const c = clock([
    { at: 300, run: () => { fp.page.navigating = true; } },
    { at: 900, run: () => { fp.page.navigating = false; fp.page.href = 'https://allowed.test/done'; } },
    { at: 1500, run: () => { fp.page.count = 3; } },
  ]);
  try {
    const r = await runWaitFor(fakeExtension(fp, log), { tabId: 1, url: '/done', js: 'page.count >= 3' }, c.sleep);
    assert.ok(!r.is_error, textOf(r));
    assert.match(textOf(r), /met after 1\.5s/);
  } finally { c.restore(); }
});

await check('js may be async (await is allowed)', async () => {
  const fp = makePage(); const log = [];
  const c = clock([]);
  try {
    const r = await runWaitFor(fakeExtension(fp, log), { tabId: 1, js: 'await Promise.resolve(42)' }, c.sleep);
    assert.ok(!r.is_error, textOf(r));
  } finally { c.restore(); }
});

await check('timeout fails with what was missing; optional continues', async () => {
  const fp = makePage(); const log = [];
  const c = clock([]);
  try {
    const r = await runWaitFor(fakeExtension(fp, log), { tabId: 1, text: 'Never', timeout: 2 }, c.sleep);
    assert.ok(r.is_error);
    assert.equal(r.error_code, 'wait_timeout');
    assert.match(textOf(r), /timed out after 2s waiting for text "Never" \(last: text not found\)/);
    const o = await runWaitFor(fakeExtension(fp, log), { tabId: 1, text: 'Never', timeout: 1, optional: true }, c.sleep);
    assert.ok(!o.is_error);
    assert.match(textOf(o), /optional, continuing/);
  } finally { c.restore(); }
});

await check('a denial stops at once (one poll)', async () => {
  const fp = makePage(); const log = [];
  fp.page.denied = true;
  const c = clock([]);
  try {
    const r = await runWaitFor(fakeExtension(fp, log), { tabId: 1, selector: '#x' }, c.sleep);
    assert.ok(r.is_error);
    assert.equal(log.length, 1);
  } finally { c.restore(); }
});

await check('a syntax error in js is reported, not polled for 15 s', async () => {
  const fp = makePage(); const log = [];
  const c = clock([]);
  try {
    const r = await runWaitFor(fakeExtension(fp, log), { tabId: 1, js: 'a ==== b' }, c.sleep);
    assert.equal(r.error_code, 'input_invalid');
    assert.equal(log.length, 1);
  } finally { c.restore(); }
});

await check('a bare async IIFE gets an await in front; other code is left alone', async () => {
  assert.equal(awaitBareAsyncIife('(async () => { return 1; })()'), 'await (async () => { return 1; })()');
  assert.equal(awaitBareAsyncIife('  (async()=>{ await x; return 2 })();\n'), 'await (async()=>{ await x; return 2 })()');
  for (const same of ['await (async () => 1)()', 'document.title', 'x = 1; (async () => 1)()', '(async () => 1)() + 1', '(() => 1)()']) {
    assert.equal(awaitBareAsyncIife(same), same);
  }
  // and the fake page shows why: without it the value is lost
  const fp = makePage(); const log = [];
  const ext = fakeExtension(fp, log);
  const bare = await ext('javascript_tool', { text: '(async () => "v")()' });
  assert.equal(bare.content[0].text, '{}');
  const fixed = await ext('javascript_tool', { text: awaitBareAsyncIife('(async () => "v")()') });
  assert.equal(fixed.content[0].text, 'v');
});

await check('no condition is rejected', async () => {
  const r = await runWaitFor(async () => assert.fail('no call expected'), { tabId: 1 });
  assert.equal(r.error_code, 'input_invalid');
});

await check('inside browser_batch: click, wait_for, read; a timeout stops the batch', async () => {
  const fp = makePage(); const log = [];
  fp.page.nodes.push({ sel: '#ready' });
  const ext = fakeExtension(fp, log);
  const call = (t, a) => (t === 'wait_for' ? runWaitFor(ext, a) : ext(t, a));
  const ok = await runBatch(call, [
    { name: 'computer', input: { tabId: 1, action: 'left_click', coordinate: [1, 1] } },
    { name: 'wait_for', input: { tabId: 1, selector: '#ready' } },
    { name: 'javascript_tool', input: { tabId: 1, action: 'javascript_exec', text: '"read"' } },
  ]);
  assert.ok(!ok.is_error, textOf(ok));
  assert.match(textOf(ok), /\[wait_for\] met after/);
  assert.match(textOf(ok), /\[javascript_tool\] read/);
  const bad = await runBatch(call, [
    { name: 'wait_for', input: { tabId: 1, selector: '#missing', timeout: 0.5, interval: 100 } },
    { name: 'javascript_tool', input: { tabId: 1, action: 'javascript_exec', text: '"should not run"' } },
  ]);
  assert.ok(bad.is_error);
  assert.match(textOf(bad), /actions\[0\] \(wait_for\) failed: wait_for timed out/);
  assert.doesNotMatch(textOf(bad), /should not run/);
});
