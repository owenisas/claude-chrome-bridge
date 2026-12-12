#!/usr/bin/env node
/**
 * Verifies the worker's self-update: a build is loaded into Chrome for Testing, a newer build is
 * deployed over its folder with tools/deploy-extension.py, and the running extension must reload
 * itself to the new version without anyone touching chrome://extensions. Also checks that an
 * unchanged folder does not cause reloads.
 *
 * Isolated: own bridge on ephemeral ports, temp profile, temp folders. The operator's bridge and
 * browsers are untouched.
 *
 * Env: CCB_APPLY_SCRIPT (default tools/apply-patches.py) and CCB_EXT_SRC (unpacked stock extension)
 * pick what gets built, as in stealth-selftest.mjs.
 */
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer-core';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = () => new Promise((resolve, reject) => {
  const srv = net.createServer();
  srv.listen(0, '127.0.0.1', () => { const { port } = srv.address(); srv.close((e) => (e ? reject(e) : resolve(port))); });
  srv.on('error', reject);
});

function findChrome() {
  const roots = [path.join(ROOT, 'tmp/browsers/chrome'), path.join(os.homedir(), '.cache/puppeteer/chrome')];
  for (const root of roots) {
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
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ccb-selfupdate-'));
let bridgeProc = null, browser = null;

try {
  const [wsPort, httpPort] = await Promise.all([freePort(), freePort()]);
  const api = `http://127.0.0.1:${httpPort}`;
  const stateDir = path.join(tmpDir, 'state');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(path.join(stateDir, 'allow.json'), JSON.stringify({ domains: ['127.0.0.1'] }));

  // build B from a copy of the source with a bumped version, build A from the source as is
  const srcB = path.join(tmpDir, 'src-b');
  fs.cpSync(extSrc, srcB, { recursive: true });
  const mf = JSON.parse(fs.readFileSync(path.join(srcB, 'manifest.json'), 'utf8'));
  const versionA = mf.version;
  const versionB = `${versionA}.1`;
  mf.version = versionB;
  fs.writeFileSync(path.join(srcB, 'manifest.json'), JSON.stringify(mf));
  const extA = path.join(tmpDir, 'ext-a');
  const extB = path.join(tmpDir, 'ext-b');
  for (const [src, out] of [[extSrc, extA], [srcB, extB]]) {
    execFileSync('python3', ['-I', applyScript, '--src', src, '--out', out, '--fork-id',
      '--bridge-ws', `ws://127.0.0.1:${wsPort}`, '--bridge-http', `http://127.0.0.1:${httpPort}`], { stdio: 'pipe' });
  }
  const idA = fs.readFileSync(path.join(extA, 'ccb-build-id.txt'), 'utf8').trim();
  const idB = fs.readFileSync(path.join(extB, 'ccb-build-id.txt'), 'utf8').trim();
  check('builds A and B have different 16-hex build ids', /^[0-9a-f]{16}$/.test(idA) && /^[0-9a-f]{16}$/.test(idB) && idA !== idB, `${idA} / ${idB}`);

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
  });
  const cdp = await browser.target().createCDPSession();
  await cdp.send('Extensions.loadUnpacked', { path: extA });

  const status = async () => { try { return (await (await fetch(`${api}/status`)).json()).extension ?? null; } catch { return null; } };
  const until = async (pred, ms) => { const end = Date.now() + ms; for (;;) { const s = await status(); if (pred(s)) return s; if (Date.now() > end) return null; await sleep(500); } };

  const first = await until((s) => s?.connected, 20000);
  check('build A connects to the bridge', !!first && first.extension_version === versionA, `version ${first?.extension_version}`);

  // 1. nothing changes on disk: no reload for a while (alarm period is 30 s)
  const t0 = first?.connected_at;
  await sleep(40000);
  const idle = await status();
  check('an unchanged folder does not reload the extension (40 s)', idle?.connected_at === t0, `connected_at ${idle?.connected_at}`);

  // 2. deploy B over A's folder; the worker must pick it up by itself
  const out = execFileSync('python3', ['-I', path.join(ROOT, 'tools/deploy-extension.py'), extB, '--dest', extA, '--apply', '--no-backup'], { encoding: 'utf8' });
  check('deploy helper wrote the id file last', /written last/.test(out));
  const updated = await until((s) => s?.connected && s.extension_version === versionB, 90000);
  check('running extension reloads itself to the deployed version', !!updated, `now ${updated?.extension_version ?? 'still old'}`);

  // 3. after the reload it matches the disk id and stays put
  const t1 = updated?.connected_at;
  await sleep(40000);
  const after = await status();
  check('after updating it settles (no reload loop, 40 s)', after?.connected_at === t1 && after?.extension_version === versionB);
} finally {
  const bProc = browser?.process();
  if (bProc && bProc.exitCode === null) { try { bProc.kill('SIGKILL'); } catch {} await sleep(1500); }
  if (bridgeProc && bridgeProc.exitCode === null) { try { bridgeProc.kill('SIGKILL'); } catch {} await sleep(500); }
  try { fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch {}
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
