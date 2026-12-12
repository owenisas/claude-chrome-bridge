#!/usr/bin/env node
/**
 * Measures the errors the extension logs on chrome://extensions ("Unchecked runtime.lastError: ...")
 * while tabs the debugger is attached to are closed in the ways that happen in real use: by the agent
 * (tabs_close_mcp), by the person or the browser (chrome.tabs.remove), by the janitor (sweep / close),
 * and by navigation. Reads the extension's own error list through chrome.developerPrivate, so it sees
 * exactly what the person sees. Isolated bridge and profile, like the other selftests.
 *
 * Env: CCB_APPLY_SCRIPT, CCB_EXT_SRC as in stealth-selftest.mjs.
 *      CCB_ERRORS_SHOW=1 prints every error message.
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
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ccb-errors-'));
let bridgeProc = null, browser = null;

try {
  const [wsPort, httpPort, pagePort] = await Promise.all([freePort(), freePort(), freePort()]);
  const api = `http://127.0.0.1:${httpPort}`;
  const stateDir = path.join(tmpDir, 'state');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(path.join(stateDir, 'allow.json'), JSON.stringify({ domains: ['127.0.0.1'] }));
  const ext = path.join(tmpDir, 'ext');
  execFileSync('python3', ['-I', applyScript, '--src', extSrc, '--out', ext, '--fork-id',
    '--bridge-ws', `ws://127.0.0.1:${wsPort}`, '--bridge-http', `http://127.0.0.1:${httpPort}`], { stdio: 'pipe' });

  if (process.env.CCB_ERRORS_UNPATCH) {   // sensitivity check: take the detach fix back out
    const dir = path.join(ext, 'assets');
    for (const f of fs.readdirSync(dir).filter((n) => n.startsWith('ShortcutExecutionService-'))) {
      const t = fs.readFileSync(path.join(dir, f), 'utf8');
      const u = t.replace(/(chrome\.debugger\.detach\(\{tabId:\w+\},\(\)=>\{)chrome\.runtime\.lastError;/, '$1');
      console.log(`  info  detach fix removed: ${u !== t}`);
      fs.writeFileSync(path.join(dir, f), u);
    }
  }

  const http = await import('node:http');
  const page = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end('<!doctype html><title>t</title><button id="b" style="width:200px;height:60px">go</button><p>page ' + req.url + '</p>');
  });
  await new Promise((r) => page.listen(pagePort, '127.0.0.1', r));
  const pageUrl = (n) => `http://127.0.0.1:${pagePort}/${n}`;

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
  const { id: extId } = await cdp.send('Extensions.loadUnpacked', { path: ext });
  const status = async () => { try { return (await (await fetch(`${api}/status`)).json()).extension ?? null; } catch { return null; } };
  for (let i = 0; i < 40 && !(await status())?.connected; i++) await sleep(300);
  check('extension connects', !!(await status())?.connected);

  async function swEval(expr) {
    const { targetInfos } = await cdp.send('Target.getTargets');
    const sw = targetInfos.find((t) => t.type === 'service_worker' && t.url.includes('service-worker-loader'));
    const { sessionId } = await cdp.send('Target.attachToTarget', { targetId: sw.targetId, flatten: true });
    try {
      const r = await cdp.connection().session(sessionId).send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
      if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails.exception?.description));
      return r.result?.value;
    } finally { await cdp.send('Target.detachFromTarget', { sessionId }).catch(() => {}); }
  }
  async function tool(name, args, scope = { sessionId: 'err-test', displayName: 'CC errors-test 0001' }) {
    const res = await fetch(`${api}/tool`, { method: 'POST', headers: { 'content-type': 'application/json' }, signal: AbortSignal.timeout(30000),
      body: JSON.stringify({ tool: name, args, timeout_ms: 25000, session_scope: scope }) });
    const json = await res.json();
    const c = json.result?.content ?? json.result?.error?.content;
    const txt = Array.isArray(c) ? c.map((b) => b.text || '').join('\n') : JSON.stringify(json);
    return { ok: json.ok, text: txt };
  }
  // the extension's own error list, as chrome://extensions shows it
  async function errorList() {
    const { targetId } = await cdp.send('Target.createTarget', { url: 'chrome://extensions' });
    const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
    const s = cdp.connection().session(sessionId);
    try {
      for (let i = 0; i < 20; i++) {
        const r = await s.send('Runtime.evaluate', { expression: `typeof chrome!=='undefined'&&!!chrome.developerPrivate`, returnByValue: true });
        if (r.result?.value) break;
        await sleep(250);
      }
      // errors are only collected for unpacked extensions while Developer mode is on (it is in the real profiles)
      await s.send('Runtime.evaluate', { expression: `chrome.developerPrivate.updateProfileConfiguration({inDeveloperMode:true}).then(()=>1)`, awaitPromise: true, returnByValue: true });
      const r = await s.send('Runtime.evaluate', {
        expression: `chrome.developerPrivate.getExtensionInfo(${JSON.stringify(extId)}).then(i=>JSON.stringify((i.runtimeErrors||[]).map(e=>e.message)))`,
        awaitPromise: true, returnByValue: true });
      return JSON.parse(r.result?.value || '[]');
    } finally { await cdp.send('Target.closeTarget', { targetId }).catch(() => {}); }
  }
  const tabsIn = async () => JSON.parse(await swEval(`chrome.tabs.query({}).then(t=>JSON.stringify(t.map(x=>({id:x.id,g:x.groupId,url:x.url}))))`));
  const sessionTab = async () => JSON.parse((await tool('tabs_context_mcp', { createIfEmpty: true })).text.split('\n')[0]).availableTabs[0].tabId;
  const clickIn = async (tabId) => {
    await tool('navigate', { url: pageUrl('x' + tabId), tabId });
    const r = await tool('computer', { action: 'left_click', coordinate: [100, 80], tabId });   // attaches the debugger
    return r.ok;
  };
  const attached = async (tabId) => swEval(`new Promise(r=>chrome.debugger.getTargets(l=>r(!!l.find(t=>t.tabId===${tabId})?.attached)))`);

  const baseline = await errorList();
  console.log(`  info  errors before the workload: ${baseline.length}`);

  // 1. the agent closes a tab the debugger is attached to
  let t1 = await sessionTab();
  check('a click attaches the debugger', (await clickIn(t1)) && (await attached(t1)));
  const t1b = Number(/Tab ID: (\d+)/.exec((await tool('tabs_create_mcp', {})).text)?.[1]) || undefined;
  await tool('tabs_close_mcp', { tabId: t1 });
  await sleep(1200);

  // 2. the person (or Chrome) closes an attached tab behind the extension's back
  const t2 = t1b ?? (await sessionTab());
  await clickIn(t2);
  await swEval(`chrome.tabs.remove(${t2}).then(()=>1)`);
  await sleep(1200);

  // 3. navigation and a quick close in a row
  const t3 = await sessionTab();
  await clickIn(t3);
  await tool('navigate', { url: pageUrl('after'), tabId: t3 });
  await swEval(`chrome.tabs.remove(${t3}).then(()=>1)`);
  await sleep(1200);

  // 4. the janitor closes a whole group whose tab has the debugger attached
  const t4 = await sessionTab();
  await clickIn(t4);
  const l4 = JSON.parse((await tool('ccb_tab_groups', { action: 'list' })).text);
  const g4 = l4.groups.find((g) => /CC errors-test/.test(g.title));
  const c4 = g4 && (await tool('ccb_tab_groups', { action: 'close', groupId: g4.groupId }));
  check('the janitor closed the session group (debugger attached)', !!c4?.ok && !(await tabsIn()).some((t) => t.id === t4), (c4?.text || '').replace(/\s+/g, ' ').slice(0, 120));
  await sleep(2500);

  // 5. closing a group on request
  const t5 = await sessionTab();
  await clickIn(t5);
  await swEval(`chrome.tabs.get(${t5}).then(t=>chrome.tabs.remove(t.id)).then(()=>1)`);
  await sleep(2500);

  // the extension detaches the debugger 20 s after a tab's last call; wait for those timers to fire on the closed tabs
  await sleep(32000);
  const after = await errorList();
  const fresh = after.filter((m) => !baseline.includes(m));
  if (process.env.CCB_ERRORS_SHOW) for (const m of after) console.log('  err   ' + m);
  check('the extension logged no new errors under the workload', fresh.length === 0, `${after.length} total; ${fresh.length} new${fresh.length ? ': ' + [...new Set(fresh.map((m) => m.replace(/\d{5,}/g, 'N')))].slice(0, 5).join(' | ') : ''}`);

  // sanity: the reader does see an unchecked lastError (otherwise "no errors" above would mean nothing)
  await swEval(`chrome.tabs.get(2147483000, () => {}); 1`);
  await sleep(500);
  const probe = await errorList();
  check('the error reader sees a deliberately unchecked lastError', probe.length === after.length + 1, `${after.length} -> ${probe.length}`);
} finally {
  const bProc = browser?.process();
  if (bProc && bProc.exitCode === null) { try { bProc.kill('SIGKILL'); } catch {} await sleep(1500); }
  if (bridgeProc && bridgeProc.exitCode === null) { try { bridgeProc.kill('SIGKILL'); } catch {} await sleep(500); }
  try { fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch {}
}
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
