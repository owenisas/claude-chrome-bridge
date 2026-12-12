#!/usr/bin/env node
/**
 * Browser-level test of the tab-group janitor: builds the extension, loads it into Chrome for Testing
 * with an isolated bridge, makes tab groups with different names and status marks, and checks that
 * list / sweep / close / config / log behave, that only the bridge's own groups are ever touched, that
 * a window is never emptied, that tool calls reset a group's idle clock, and that the alarm sweeps by
 * itself. Operator bridge and browsers are untouched (ephemeral ports, temp profile).
 *
 * Env: CCB_APPLY_SCRIPT, CCB_EXT_SRC as in stealth-selftest.mjs.
 */
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer-core';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = () => new Promise((resolve, reject) => {
  const srv = net.createServer();
  srv.listen(0, '127.0.0.1', () => { const { port } = srv.address(); srv.close((e) => (e ? reject(e) : resolve(port))); });
  srv.on('error', reject);
});
function findChrome() {
  for (const root of [path.join(ROOT, 'tmp/browsers/chrome'), path.join(os.homedir(), '.cache/puppeteer/chrome')]) {
    if (!fs.existsSync(root)) continue;
    const stack = [root];
    while (stack.length) {
      const dir = stack.pop();
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) stack.push(p);
        else if (e.name === 'Google Chrome for Testing' && p.includes('MacOS')) return p;
      }
    }
  }
  throw new Error('Chrome for Testing not found');
}
let passed = 0, failed = 0;
const check = (name, cond, detail = '') => {
  if (cond) { passed++; console.log(`  ok    ${name}${detail ? ` (${detail})` : ''}`); }
  else { failed++; console.error(`  FAIL  ${name}${detail ? ` — ${detail}` : ''}`); }
};

const applyScript = process.env.CCB_APPLY_SCRIPT || path.join(ROOT, 'tools/apply-patches.py');
const extSrc = process.env.CCB_EXT_SRC || path.join(ROOT, 'extension-clean');
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ccb-janitor-'));
let bridgeProc = null, browser = null;

try {
  const [wsPort, httpPort] = await Promise.all([freePort(), freePort()]);
  const api = `http://127.0.0.1:${httpPort}`;
  const stateDir = path.join(tmpDir, 'state');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(path.join(stateDir, 'allow.json'), JSON.stringify({ domains: ['127.0.0.1'] }));
  const ext = path.join(tmpDir, 'ext');
  execFileSync('python3', ['-I', applyScript, '--src', extSrc, '--out', ext, '--fork-id',
    '--bridge-ws', `ws://127.0.0.1:${wsPort}`, '--bridge-http', `http://127.0.0.1:${httpPort}`], { stdio: 'pipe' });
  check('build includes the janitor and imports it from the loader',
    fs.existsSync(path.join(ext, 'ccb-janitor.js')) && /ccb-janitor\.js/.test(fs.readFileSync(path.join(ext, 'service-worker-loader.js'), 'utf8')));

  bridgeProc = spawn('node', [path.join(ROOT, 'bridge/server.mjs')], {
    env: { ...process.env, NO_PROXY: '127.0.0.1,localhost', no_proxy: '127.0.0.1,localhost', CCB_STATE_DIR: stateDir,
      CCB_WS_PORT: String(wsPort), CCB_HTTP_PORT: String(httpPort), CCB_WS_HOST: '127.0.0.1', CCB_HTTP_HOST: '127.0.0.1' },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  bridgeProc.stderr.on('data', (d) => process.stderr.write(`[bridge] ${d}`));
  browser = await puppeteer.launch({
    executablePath: findChrome(), userDataDir: path.join(tmpDir, 'profile'), enableExtensions: true,
    ignoreDefaultArgs: ['--enable-automation'], targetFilter: (t) => t.type() === 'browser', waitForInitialPage: false,
    pipe: true, headless: true,
    args: ['--enable-unsafe-extension-debugging', '--no-first-run', '--no-default-browser-check', '--disable-component-update',
      '--proxy-bypass-list=127.0.0.1;localhost'],
    defaultViewport: { width: 1000, height: 700 },
  });
  const cdp = await browser.target().createCDPSession();
  await cdp.send('Extensions.loadUnpacked', { path: ext });

  const status = async () => { try { return (await (await fetch(`${api}/status`)).json()).extension ?? null; } catch { return null; } };
  for (let i = 0; i < 40 && !(await status())?.connected; i++) await sleep(300);
  check('extension connects to the bridge', !!(await status())?.connected);

  async function swEval(expr) {
    const { targetInfos } = await cdp.send('Target.getTargets');
    const sw = targetInfos.find((t) => t.type === 'service_worker' && t.url.includes('service-worker-loader'));
    if (!sw) throw new Error('service worker not found');
    const { sessionId } = await cdp.send('Target.attachToTarget', { targetId: sw.targetId, flatten: true });
    try {
      const r = await cdp.connection().session(sessionId).send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
      if (r.exceptionDetails) throw new Error(r.exceptionDetails.text + ' ' + JSON.stringify(r.exceptionDetails.exception?.description));
      return r.result?.value;
    } finally { await cdp.send('Target.detachFromTarget', { sessionId }).catch(() => {}); }
  }
  async function tool(name, args) {
    const res = await fetch(`${api}/tool`, { method: 'POST', headers: { 'content-type': 'application/json' }, signal: AbortSignal.timeout(20000),
      body: JSON.stringify({ tool: name, args, timeout_ms: 15000, session_scope: { sessionId: 'janitor-test', displayName: 'CC janitor-test 0001' } }) });
    const json = await res.json();
    const c = json.result?.content ?? json.result?.error?.content;
    const txt = Array.isArray(c) ? c.map((b) => b.text || '').join('\n') : JSON.stringify(json);
    return { ok: json.ok, text: txt, json: (() => { try { return JSON.parse(txt); } catch { return null; } })() };
  }
  const groups = async () => JSON.parse(await swEval(`(async()=>{const g=await chrome.tabGroups.query({});const t=await chrome.tabs.query({});return JSON.stringify(g.map(x=>({id:x.id,title:x.title,windowId:x.windowId,tabs:t.filter(y=>y.groupId===x.id).map(y=>y.id)})))})()`));
  const mk = async (title, windowId) => JSON.parse(await swEval(`(async()=>{const t=await chrome.tabs.create({url:'${api}/status',active:false${windowId ? `,windowId:${windowId}` : ''}});const gid=await chrome.tabs.group({tabIds:[t.id]});await chrome.tabGroups.update(gid,{title:${JSON.stringify(title)}});return JSON.stringify({tabId:t.id,gid})})()`));

  const A = await mk('✅ Claude (local bridge)');   // ours, done
  const B = await mk('CC proj abcd');                // ours, other
  const C = await mk('⌛ Claude (local bridge)');   // ours, working
  const D = await mk('Research');                    // not ours
  const E = await mk('Claude');                      // the stock group, not ours
  await sleep(600);

  let r = await tool('ccb_tab_groups', { action: 'list', all: true });
  const ours = (r.json?.groups || []).map((g) => g.groupId).sort();
  check('list shows exactly the bridge\'s groups', JSON.stringify(ours) === JSON.stringify([A.gid, B.gid, C.gid].sort()), r.text.slice(0, 200));
  check('list --all shows the others read-only', (r.json?.otherGroups || []).map((g) => g.groupId).sort().join() === [D.gid, E.gid].sort().join());

  // short limit for done groups, long for others
  r = await tool('ccb_tab_groups', { action: 'config', set: { finishedTtlMs: 1500, idleTtlMs: 3600000 } });
  check('config changes the limits', r.json?.config?.finishedTtlMs === 1500 && r.json?.config?.idleTtlMs === 3600000);
  r = await tool('ccb_tab_groups', { action: 'config', set: { finishedTtlMs: -5, idleTtlMs: 'x' } });
  check('config ignores invalid values', r.json?.config?.finishedTtlMs === 1500);

  await sleep(2500);

  r = await tool('ccb_tab_groups', { action: 'sweep' });
  const would = (r.json?.wouldClose || []).map((g) => g.groupId).sort();
  check('dry-run sweep would close only the idle done group', JSON.stringify(would) === JSON.stringify([A.gid]), JSON.stringify(would));
  check('dry-run closed nothing', (await groups()).length === 5);
  check('working group is kept with its reason', (r.json?.kept || []).some((g) => g.groupId === C.gid && g.reason === 'working'));

  r = await tool('ccb_tab_groups', { action: 'sweep', apply: true });
  check('apply closes the selected group', (r.json?.closed || []).length === 1 && r.json.closed[0].groupId === A.gid, r.text.slice(0, 200));
  const left = (await groups()).map((g) => g.id).sort();
  check('everything else is still there', JSON.stringify(left) === JSON.stringify([B.gid, C.gid, D.gid, E.gid].sort()), left.join());

  r = await tool('ccb_tab_groups', { action: 'close', groupId: D.gid });
  check('close refuses a group that is not the bridge\'s', !r.ok && /not one of the bridge/.test(r.text), r.text.slice(0, 120));
  r = await tool('ccb_tab_groups', { action: 'close', groupId: B.gid });
  check('close closes one of the bridge\'s groups on request', (r.json?.closed || []).length === 1 && r.json.closed[0].groupId === B.gid);
  r = await tool('ccb_tab_groups', { action: 'log' });
  check('the log records what was closed, with URLs', (r.json?.log || []).length >= 2 && (r.json.log[0].urls || []).length >= 1, r.text.slice(0, 160));
  r = await tool('ccb_tab_groups', { action: 'nonsense' });
  check('an unknown action is an error, not a crash', !r.ok && /unknown action/.test(r.text));

  // a tool call into a group resets its idle clock: use the test session's own group
  const ctx = await tool('tabs_context_mcp', { createIfEmpty: true });
  const sessionTab = JSON.parse(ctx.text.split('\n')[0]).availableTabs[0].tabId;
  await tool('ccb_tab_groups', { action: 'config', set: { finishedTtlMs: 1500 } });
  await sleep(2600);
  r = await tool('ccb_tab_groups', { action: 'sweep' });
  const sess = (r.json?.wouldClose || []).find((g) => /^CC janitor-test/.test(g.title));
  check('the session\'s own idle blank group is a sweep candidate', !!sess, JSON.stringify(r.json?.wouldClose));
  const nav = await tool('navigate', { url: `${api}/status`, tabId: sessionTab });
  check('a tool call into the session group works', nav.ok, nav.text.slice(0, 80));
  r = await tool('ccb_tab_groups', { action: 'sweep' });
  check('...and resets its idle clock (no longer a candidate)', !(r.json?.wouldClose || []).some((g) => /^CC janitor-test/.test(g.title)), JSON.stringify(r.json?.kept?.find((g) => /^CC janitor/.test(g.title))));

  // the alarm sweeps by itself
  const G = await mk('✅ Claude (local bridge)');
  await tool('ccb_tab_groups', { action: 'config', set: { intervalMin: 1 } });
  let auto = false;
  for (let i = 0; i < 40 && !auto; i++) { await sleep(3000); auto = !(await groups()).some((g) => g.id === G.gid); }
  check('the alarm closes a stale done group by itself', auto);
  const kept = (await groups()).map((g) => g.id);
  check('...and still leaves the working group and the foreign groups', [C.gid, D.gid, E.gid].every((id) => kept.includes(id)));

  r = await tool('ccb_tab_groups', { action: 'config', set: { enabled: false } });
  const H = await mk('✅ Claude (local bridge)');
  await sleep(75000);
  check('with enabled: false the alarm leaves groups alone', (await groups()).some((g) => g.id === H.gid));

  // (the 'group fills its window' case needs an unfocused window, which headless cannot make; it is
  // covered with a mocked chrome in janitor-selftest.mjs)
} finally {
  const bProc = browser?.process();
  if (bProc && bProc.exitCode === null) { try { bProc.kill('SIGKILL'); } catch {} await sleep(1500); }
  if (bridgeProc && bridgeProc.exitCode === null) { try { bridgeProc.kill('SIGKILL'); } catch {} await sleep(500); }
  try { fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch {}
}
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
