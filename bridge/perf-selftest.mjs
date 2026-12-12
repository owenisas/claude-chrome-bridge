#!/usr/bin/env node
/**
 * Measures what the extension costs: RSS and CPU of its own process, and the service worker's JS heap,
 * idle and under a tool-call workload. In Chrome for Testing with a temp profile, the extension is the
 * only extension, so its renderer process is unambiguous. Informational: prints a table, no pass/fail.
 *
 * Env: CCB_APPLY_SCRIPT, CCB_EXT_SRC pick the build (as in stealth-selftest.mjs).
 *      CCB_PERF_CALLS   tool-call iterations (default 40; each is navigate+read_page+get_page_text+click+screenshot)
 *      CCB_PERF_LABEL   label for the output line
 */
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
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
// ps cputime "m:ss.hh" or "h:mm:ss" -> seconds
const cpuSec = (s) => s.trim().split(':').reduce((a, x) => a * 60 + parseFloat(x), 0);
function procs() {
  const out = execFileSync('ps', ['-axo', 'pid=,ppid=,rss=,cputime=,command='], { encoding: 'utf8', maxBuffer: 512 << 20 });
  return out.split('\n').map((l) => l.trim()).filter(Boolean).map((l) => {
    const m = /^(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/.exec(l);
    return m && { pid: +m[1], ppid: +m[2], rssMb: +m[3] / 1024, cpu: cpuSec(m[4]), cmd: m[5].slice(0, 600) };
  }).filter(Boolean);
}
const children = (all, root) => {
  const set = new Set([root]);
  for (let grew = true; grew;) { grew = false; for (const p of all) if (set.has(p.ppid) && !set.has(p.pid)) { set.add(p.pid); grew = true; } }
  return all.filter((p) => set.has(p.pid));
};

const label = process.env.CCB_PERF_LABEL || 'build';
const applyScript = process.env.CCB_APPLY_SCRIPT || path.join(ROOT, 'tools/apply-patches.py');
const extSrc = process.env.CCB_EXT_SRC || path.join(ROOT, 'extension-clean');
const calls = Number(process.env.CCB_PERF_CALLS || 40);
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ccb-perf-'));
let bridgeProc = null, browser = null;

try {
  const [wsPort, httpPort, pagePort] = await Promise.all([freePort(), freePort(), freePort()]);
  const api = `http://127.0.0.1:${httpPort}`;
  const stateDir = path.join(tmpDir, 'state');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(path.join(stateDir, 'allow.json'), JSON.stringify({ domains: ['127.0.0.1'] }));
  const ext = path.join(tmpDir, 'ext');
  execFileSync('python3', ['-I', applyScript, '--src', extSrc, '--out', ext, '--fork-id', ...(process.env.CCB_APPLY_EXTRA ? process.env.CCB_APPLY_EXTRA.split(' ') : []),
    '--bridge-ws', `ws://127.0.0.1:${wsPort}`, '--bridge-http', `http://127.0.0.1:${httpPort}`], { stdio: 'pipe' });
  const version = JSON.parse(fs.readFileSync(path.join(ext, 'manifest.json'), 'utf8')).version;

  const page = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end('<!doctype html><title>perf</title><h1>perf ' + req.url + '</h1><button id="b" style="width:200px;height:60px">go</button>'
      + '<ul>' + Array.from({ length: 300 }, (_, i) => `<li><a href="/n${i}">item ${i}</a> <input value="v${i}"></li>`).join('') + '</ul>');
  });
  await new Promise((r) => page.listen(pagePort, '127.0.0.1', r));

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
  const browserPid = browser.process().pid;
  const cdp = await browser.target().createCDPSession();
  await cdp.send('Extensions.loadUnpacked', { path: ext });
  const status = async () => { try { return (await (await fetch(`${api}/status`)).json()).extension ?? null; } catch { return null; } };
  for (let i = 0; i < 40 && !(await status())?.connected; i++) await sleep(300);

  async function swHeap() {
    const { targetInfos } = await cdp.send('Target.getTargets');
    const sw = targetInfos.find((t) => t.type === 'service_worker' && t.url.includes('service-worker-loader'));
    if (!sw) return null;
    const { sessionId } = await cdp.send('Target.attachToTarget', { targetId: sw.targetId, flatten: true });
    try {
      const s = cdp.connection().session(sessionId);
      const h = await s.send('Runtime.getHeapUsage');
      return h.usedSize / 1048576;
    } finally { await cdp.send('Target.detachFromTarget', { sessionId }).catch(() => {}); }
  }
  const extProc = () => children(procs(), browserPid).filter((p) => /--extension-process/.test(p.cmd));
  const treeTotal = () => children(procs(), browserPid).reduce((a, p) => a + p.rssMb, 0);
  async function tool(name, args) {
    const res = await fetch(`${api}/tool`, { method: 'POST', headers: { 'content-type': 'application/json' }, signal: AbortSignal.timeout(30000),
      body: JSON.stringify({ tool: name, args, timeout_ms: 25000, session_scope: { sessionId: 'perf', displayName: 'CC perf 0001' } }) });
    const j = await res.json();
    const c = j.result?.content ?? j.result?.error?.content;
    return { ok: j.ok, text: Array.isArray(c) ? c.map((b) => b.text || '').join('\n') : '' };
  }

  const rows = [];
  async function sample(name, windowMs) {
    // average CPU of the extension process over a window = delta of cumulative cpu time / wall time
    const a = extProc();
    const t0 = Date.now();
    await sleep(windowMs);
    const b = extProc();
    const wall = (Date.now() - t0) / 1000;
    const cpuDelta = b.reduce((s, p) => s + p.cpu, 0) - a.filter((p) => b.some((q) => q.pid === p.pid)).reduce((s, p) => s + p.cpu, 0);
    rows.push({ name, procs: b.length, rss: b.reduce((s, p) => s + p.rssMb, 0), heap: await swHeap(), cpu: 100 * cpuDelta / wall, tree: treeTotal() });
  }

  await sleep(8000);
  await sample('idle, just started', 30000);

  const ctx = await tool('tabs_context_mcp', { createIfEmpty: true });
  const tabId = JSON.parse(ctx.text.split('\n')[0]).availableTabs[0].tabId;
  const t0 = Date.now();
  let ok = 0;
  const work = async (n) => {
    for (let i = 0; i < n; i++) {
      const r = [
        await tool('navigate', { url: `http://127.0.0.1:${pagePort}/p${i}`, tabId }),
        await tool('read_page', { tabId, filter: 'interactive' }),
        await tool('get_page_text', { tabId }),
        await tool('computer', { action: 'left_click', coordinate: [100, 80], tabId }),
        await tool('computer', { action: 'screenshot', tabId }),
      ];
      ok += r.filter((x) => x.ok).length;
    }
  };
  // CPU during the workload: sample the extension process around it
  const wa = extProc();
  await work(calls);
  const wb = extProc();
  const wall = (Date.now() - t0) / 1000;
  const wcpu = wb.reduce((s, p) => s + p.cpu, 0) - wa.filter((p) => wb.some((q) => q.pid === p.pid)).reduce((s, p) => s + p.cpu, 0);
  rows.push({ name: `under load (${calls * 5} calls in ${wall.toFixed(0)}s, ${ok} ok)`, procs: wb.length, rss: wb.reduce((s, p) => s + p.rssMb, 0), heap: await swHeap(), cpu: 100 * wcpu / wall, tree: treeTotal() });

  await sleep(25000);                       // idle-detach timers fire (20 s)
  await sample('idle after load', 30000);
  await work(calls);                        // second round: does it keep growing?
  await sleep(25000);
  await sample('idle after 2nd load', 30000);

  console.log(`\nPERF ${label} (extension ${version}), headless Chrome for Testing, extension process only`);
  console.log('  phase                                              procs   RSS MB  SW heap MB   CPU %   browser tree MB');
  for (const r of rows) console.log(`  ${r.name.padEnd(50)} ${String(r.procs).padStart(5)} ${r.rss.toFixed(0).padStart(8)} ${(r.heap ?? NaN).toFixed(1).padStart(11)} ${r.cpu.toFixed(2).padStart(7)} ${r.tree.toFixed(0).padStart(11)}`);
} finally {
  const bProc = browser?.process();
  if (bProc && bProc.exitCode === null) { try { bProc.kill('SIGKILL'); } catch {} await sleep(1500); }
  if (bridgeProc && bridgeProc.exitCode === null) { try { bridgeProc.kill('SIGKILL'); } catch {} await sleep(500); }
  try { fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch {}
}
