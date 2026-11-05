#!/usr/bin/env node
/**
 * Regression test for the remote (guest) bridge: controller vs browser keys,
 * cross-guest isolation, TLS listeners, startup guards and the MCP adapter's
 * controller key. Uses fake extension peers only: no real browser, no /chat on
 * a local profile (no inference), no live bridge, no network beyond loopback.
 *
 *   node bridge/remote-selftest.mjs
 *
 * Every file it writes lives in a fresh <repo>/tmp/ccb-remote-selftest-* dir
 * that it removes at the end. "Non-loopback" listeners bind ::ffff:127.0.0.1:
 * the bridge classifies that as non-loopback, yet it only accepts loopback
 * connections. Child HOME points into the scratch dir, so profile lookups never
 * read the real Chrome folders.
 */
import { spawn, execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.join(HERE, 'server.mjs');
const MCP = path.join(HERE, 'mcp.mjs');
const REPO_TMP = path.resolve(HERE, '..', 'tmp');
const DEADLINE_MS = 55000;
const REMOTE_HOST = '::ffff:127.0.0.1';   // loopback socket, "non-loopback" to the guard

fs.mkdirSync(REPO_TMP, { recursive: true });
const TMP = fs.mkdtempSync(path.join(REPO_TMP, 'ccb-remote-selftest-'));
const HOME = path.join(TMP, 'home');
const WORK = path.join(TMP, 'work');
const KEYS = path.join(TMP, 'keys');
for (const d of [HOME, WORK, KEYS]) fs.mkdirSync(d, { mode: 0o700 });

// ---------------------------------------------------------------- bookkeeping
let passed = 0;
let failures = 0;
function check(name, cond, detail) {
  if (cond) { passed++; console.log(`  ok    ${name}`); return true; }
  failures++;
  const d = detail === undefined ? '' : `\n        ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`.slice(0, 600);
  console.log(`  FAIL  ${name}${d}`);
  return false;
}
const section = (t) => console.log(`\n${t}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, ms = 4000, step = 20) {
  const end = Date.now() + ms;
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() > end) return null;
    await sleep(step);
  }
}

const children = new Set();   // only processes this test spawned
const sockets = new Set();    // only sockets this test opened
const servers = new Set();    // only servers this test started

let cleaned = false;
async function cleanup() {
  if (cleaned) return;
  cleaned = true;
  for (const ws of sockets) { try { ws.terminate(); } catch {} }
  for (const s of servers) { try { s.close(); s.closeAllConnections?.(); } catch {} }
  await Promise.all([...children].map(async (rec) => {
    if (rec.exited) return;
    try { rec.child.kill('SIGTERM'); } catch {}
    const done = await Promise.race([rec.exitPromise.then(() => true), sleep(2000).then(() => false)]);
    if (!done) { try { rec.child.kill('SIGKILL'); } catch {} await Promise.race([rec.exitPromise, sleep(1000)]); }
  }));
  // remove only the directory this run created
  if (TMP.startsWith(REPO_TMP + path.sep) && path.basename(TMP).startsWith('ccb-remote-selftest-')) {
    fs.rmSync(TMP, { recursive: true, force: true });
  }
}

const watchdog = setTimeout(async () => {
  console.log(`\n  FAIL  whole test exceeded ${DEADLINE_MS}ms`);
  failures++;
  await cleanup();
  console.log(`\n${passed} passed, ${failures} failed`);
  process.exit(1);
}, DEADLINE_MS);

// ---------------------------------------------------------------- fixtures
function secret() { return crypto.randomBytes(32).toString('base64url'); }   // 43 chars
function keyFile(name, value, mode = 0o600) {
  const f = path.join(KEYS, name);
  fs.writeFileSync(f, value + '\n', { mode });
  fs.chmodSync(f, mode);   // umask-proof
  return f;
}

const S = { meiCtl: secret(), meiBrowser: secret(), patCtl: secret(), patBrowser: secret() };
const SECRETS = Object.values(S);
const F = {
  meiCtl: keyFile('mei-controller', S.meiCtl),
  meiBrowser: keyFile('mei-browser', S.meiBrowser),
  patCtl: keyFile('pat-controller', S.patCtl),
  patBrowser: keyFile('pat-browser', S.patBrowser),
  loose: keyFile('loose-controller', secret(), 0o644),
  short: keyFile('short-controller', 'x'.repeat(31)),
  sameAsMeiCtl: keyFile('same-as-mei-controller', S.meiCtl),
};

const CERT_FILE = path.join(KEYS, 'cert.pem');
const KEY_FILE = path.join(KEYS, 'key.pem');
execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes',
  '-keyout', KEY_FILE, '-out', CERT_FILE, '-days', '1', '-subj', '/CN=ccb-selftest',
  '-addext', 'subjectAltName=IP:127.0.0.1,DNS:localhost'], { stdio: 'ignore', timeout: 10000 });
fs.chmodSync(KEY_FILE, 0o600);
const CERT = fs.readFileSync(CERT_FILE);

async function freePorts(n) {
  const list = [];
  for (let i = 0; i < n; i++) {
    const s = net.createServer();
    await new Promise((resolve, reject) => { s.once('error', reject); s.listen(0, '127.0.0.1', resolve); });
    list.push(s);
  }
  const ports = list.map((s) => s.address().port);
  await Promise.all(list.map((s) => new Promise((r) => s.close(r))));
  return ports;
}

function childEnv(extra) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (k.startsWith('CCB_') || ['NODE_TLS_REJECT_UNAUTHORIZED', 'NODE_EXTRA_CA_CERTS', 'NODE_OPTIONS'].includes(k)) continue;
    env[k] = v;
  }
  return { ...env, HOME, ...extra };
}

function startChild(name, script, env, { stdin = false } = {}) {
  const child = spawn(process.execPath, [script], { cwd: WORK, env: childEnv(env), stdio: [stdin ? 'pipe' : 'ignore', 'pipe', 'pipe'] });
  const rec = { name, child, out: '', err: '', exited: null };
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (d) => { rec.out += d; });
  child.stderr.on('data', (d) => { rec.err += d; });
  rec.exitPromise = new Promise((resolve) => child.on('exit', (code, signal) => { rec.exited = { code, signal }; resolve(rec.exited); }));
  children.add(rec);
  return rec;
}

// A bridge instance. Readiness = this child's own stdout announcing both
// listeners on the allocated ports with the expected scheme, its own log file
// in its own state dir, and an authenticated /status answering with its profile.
async function startBridge(name, { profile, ctl, browser, tls = false, host = '127.0.0.1', insecure = false, extra = {} }) {
  const [wsPort, httpPort] = await freePorts(2);
  const stateDir = path.join(TMP, name, 'state');   // created by the bridge itself
  fs.mkdirSync(path.dirname(stateDir), { mode: 0o700 });
  const env = {
    CCB_STATE_DIR: stateDir, CCB_WS_PORT: String(wsPort), CCB_HTTP_PORT: String(httpPort),
    CCB_WS_HOST: host, CCB_HTTP_HOST: host,
    ...(profile && { CCB_PROFILE: profile }),
    ...(ctl && { CCB_TOKEN_FILE: ctl }),
    ...(browser && { CCB_BROWSER_TOKEN_FILE: browser }),
    ...(tls && { CCB_TLS_CERT: CERT_FILE, CCB_TLS_KEY: KEY_FILE }),
    ...(insecure && { CCB_INSECURE_LAN: '1' }),
    ...extra,
  };
  const rec = startChild(name, SERVER, env);
  const inst = { name, rec, wsPort, httpPort, stateDir, tls, profile: profile || 'local' };
  return inst;
}

async function bridgeReady(inst, token) {
  const ws = `bridge listening ${inst.tls ? 'wss' : 'ws'}://`;
  const api = `api listening ${inst.tls ? 'https' : 'http'}://`;
  const ok = await waitFor(() => inst.rec.exited
    || (inst.rec.out.split('\n').some((l) => l.includes(ws) && l.endsWith(`:${inst.wsPort}`))
      && inst.rec.out.split('\n').some((l) => l.includes(api) && l.endsWith(`:${inst.httpPort}`))), 8000);
  if (!ok || inst.rec.exited) throw new Error(`${inst.name} did not start: ${JSON.stringify(inst.rec.exited)} ${inst.rec.err.slice(-400)}`);
  const logText = fs.readFileSync(path.join(inst.stateDir, 'bridge.log'), 'utf8');
  if (!logText.includes(`:${inst.httpPort}`)) throw new Error(`${inst.name}: own log lacks its port`);
  const st = await request(inst, 'GET', '/status', { token });
  if (st.status !== 200 || st.json?.profile !== inst.profile) throw new Error(`${inst.name}: /status ${st.status} ${st.text.slice(0, 200)}`);
  return true;
}

function request(inst, method, p, { token, headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const h = { ...headers };
    if (token) h.authorization = `Bearer ${token}`;
    let data;
    if (body !== undefined) {
      data = typeof body === 'string' ? body : JSON.stringify(body);
      if (!('content-type' in h)) h['content-type'] = 'application/json';
      h['content-length'] = Buffer.byteLength(data);
    }
    for (const k of Object.keys(h)) if (h[k] === null) delete h[k];
    const mod = inst.tls ? https : http;
    const req = mod.request({
      host: '127.0.0.1', port: inst.httpPort, method, path: p, headers: h, timeout: 8000,
      ...(inst.tls && { ca: CERT, servername: undefined }),
    }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { text += c; });
      res.on('end', () => { let json = null; try { json = JSON.parse(text); } catch {} resolve({ status: res.statusCode, text, json }); });
    });
    req.on('timeout', () => req.destroy(new Error('request timeout')));
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

function openWs(inst, { urlPath = '/chrome/dev_user_local', origin, noCa = false } = {}) {
  const url = `${inst.tls ? 'wss' : 'ws'}://127.0.0.1:${inst.wsPort}${urlPath}`;
  const ws = new WebSocket(url, { ...(inst.tls && !noCa && { ca: CERT }), ...(origin && { origin }), handshakeTimeout: 5000 });
  sockets.add(ws);
  const rec = { ws, frames: [], closed: null, error: null, onCall: null };
  rec.opened = new Promise((resolve) => {
    ws.once('open', () => resolve(true));
    ws.once('close', () => resolve(false));
    ws.once('error', () => resolve(false));
  });
  ws.on('message', (raw) => {
    let m;
    try { m = JSON.parse(raw); } catch { m = { raw: String(raw) }; }
    rec.frames.push(m);
    if (m.type === 'tool_call' && rec.onCall) rec.onCall(m);
  });
  ws.on('close', (code, reason) => { rec.closed = { code, reason: String(reason) }; });
  ws.on('error', (e) => { rec.error = e; });
  rec.send = (obj) => ws.send(typeof obj === 'string' ? obj : JSON.stringify(obj));
  rec.reply = (m, text, extra = {}) => rec.send({ type: 'tool_result', tool_use_id: m.tool_use_id, content: [{ type: 'text', text }], ...extra });
  return rec;
}

const connectFrame = (deviceId, token) => ({
  type: 'connect', device_id: deviceId, client_type: 'chrome-extension', dev_user_id: 'dev_user_local',
  extension_version: '1.0.0', os_platform: 'macOS', ...(token !== undefined && { auth_token: token }),
});

async function pairPeer(inst, deviceId, token) {
  const rec = openWs(inst);
  if (!(await rec.opened)) throw new Error(`peer ${deviceId}: socket did not open (${rec.error?.message})`);
  rec.send(connectFrame(deviceId, token));
  await waitFor(() => rec.frames.some((f) => f.type === 'paired') || rec.closed, 4000);
  return rec;
}

async function rejectedPairing(inst, deviceId, token) {
  const rec = openWs(inst);
  if (!(await rec.opened)) return { opened: false, rec };
  rec.send(connectFrame(deviceId, token));
  await waitFor(() => rec.closed, 3000);
  return { opened: true, rec, paired: rec.frames.some((f) => f.type === 'paired'), code: rec.closed?.code };
}

async function portClosed(port) {
  return new Promise((resolve) => {
    const s = net.connect({ host: '127.0.0.1', port });
    s.once('connect', () => { s.destroy(); resolve(false); });
    s.once('error', () => resolve(true));
    s.setTimeout(1500, () => { s.destroy(); resolve(true); });
  });
}

function mcpClient(env) {
  const rec = startChild('mcp', MCP, env, { stdin: true });
  const waiting = new Map();
  rec.stray = [];
  let buf = '';
  let nextId = 1;
  rec.child.stdout.on('data', (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      if (!line.trim()) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { rec.stray.push(line); continue; }
      waiting.get(msg.id)?.(msg);
      waiting.delete(msg.id);
    }
  });
  rec.call = (method, params) => new Promise((resolve) => {
    const id = nextId++;
    const t = setTimeout(() => { waiting.delete(id); resolve({ timeout: true }); }, 10000);
    waiting.set(id, (m) => { clearTimeout(t); resolve(m); });
    rec.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
  rec.notify = (method, params) => rec.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');
  rec.end = async () => { rec.child.stdin.end(); await Promise.race([rec.exitPromise, sleep(3000)]); };
  return rec;
}
const mcpText = (r) => (r?.result?.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('\n');

const readJson = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } };
const modeOf = (f) => fs.statSync(f).mode & 0o777;

// ---------------------------------------------------------------- the test
const instances = [];
try {
  // ------------------------------------------------------------ startup guard
  section('startup guard (each child must refuse before listening)');
  const keyed = { ctl: F.meiCtl, browser: F.meiBrowser };
  const guards = [
    ['non-loopback with keys but no TLS', { host: REMOTE_HOST, ...keyed }, /require TLS/],
    ['non-loopback, CCB_INSECURE_LAN=true is not the explicit "1"', { host: REMOTE_HOST, ...keyed, extra: { CCB_INSECURE_LAN: 'true' } }, /require TLS/],
    ['non-loopback with TLS but no keys', { host: REMOTE_HOST, tls: true }, /separate controller and browser keys/],
    ['non-loopback with TLS and only the controller key', { host: REMOTE_HOST, tls: true, ctl: F.meiCtl }, /CCB_BROWSER_TOKEN_FILE/],
    ['guest profile on loopback without keys', { profile: 'mei' }, /separate controller and browser keys/],
    ['controller key file mode 0644', { host: REMOTE_HOST, tls: true, ctl: F.loose, browser: F.meiBrowser }, /0600/],
    ['controller key shorter than 32 chars', { host: REMOTE_HOST, tls: true, ctl: F.short, browser: F.meiBrowser }, /at least 32/],
    ['controller and browser keys identical', { host: REMOTE_HOST, tls: true, ctl: F.sameAsMeiCtl, browser: F.meiCtl }, /must differ/],
    ['TLS cert without key', { host: REMOTE_HOST, ...keyed, extra: { CCB_TLS_CERT: CERT_FILE } }, /both CCB_TLS_CERT and CCB_TLS_KEY/],
  ];
  const guardRuns = await Promise.all(guards.map(async ([label, opts, re], i) => {
    const inst = await startBridge(`guard${i}`, opts);
    const exit = await Promise.race([inst.rec.exitPromise, sleep(6000).then(() => null)]);
    return { label, inst, exit, re };
  }));
  for (const { label, inst, exit, re } of guardRuns) {
    const refused = exit && exit.code !== 0;
    check(`refuses: ${label}`, refused && re.test(inst.rec.err), { exit, err: inst.rec.err.slice(-300) });
    check(`  never listened: ${label}`, !/listening/.test(inst.rec.out) && await portClosed(inst.wsPort) && await portClosed(inst.httpPort), inst.rec.out.slice(-200));
  }

  // explicit insecure opt-in starts (on a loopback-only socket) and still needs a key
  const insecure = await startBridge('insecure', { host: REMOTE_HOST, ...keyed, insecure: true, profile: 'mei' });
  let insecureUp = false;
  try { insecureUp = await bridgeReady(insecure, S.meiCtl); } catch (e) { check('CCB_INSECURE_LAN=1 starts plain ws/http on non-loopback', false, e.message); }
  if (insecureUp) {
    check('CCB_INSECURE_LAN=1 starts plain ws/http on non-loopback', true);
    check('  and still rejects an unauthenticated call', (await request(insecure, 'GET', '/status')).status === 401);
    insecure.rec.child.kill('SIGTERM');
    await Promise.race([insecure.rec.exitPromise, sleep(2000)]);
  }

  // ------------------------------------------------------------ two guests, TLS
  section('two guest bridges (mei, patrick) on TLS, non-loopback config');
  const A = await startBridge('mei', { profile: 'mei', host: REMOTE_HOST, tls: true, ctl: F.meiCtl, browser: F.meiBrowser });
  const B = await startBridge('patrick', { profile: 'patrick', host: REMOTE_HOST, tls: true, ctl: F.patCtl, browser: F.patBrowser });
  const C = await startBridge('local', { host: '127.0.0.1' });   // keyless loopback, for the Host guard only
  instances.push(A, B, C);
  for (const [inst, tok] of [[A, S.meiCtl], [B, S.patCtl], [C, undefined]]) {
    let up = false;
    try { up = await bridgeReady(inst, tok); } catch (e) { check(`${inst.name} child ready`, false, e.message); }
    if (up) check(`${inst.name} child ready on its own ports (${inst.tls ? 'https/wss' : 'http/ws'})`, true);
  }
  if (A.rec.exited || B.rec.exited || C.rec.exited) throw new Error('a bridge under test exited; stopping');

  // a silent socket must be closed by the pairing timeout; checked near the end
  const silent = openWs(A);
  await silent.opened;
  const silentOpenedAt = Date.now();

  // ------------------------------------------------------------ HTTP auth
  section('HTTP keys and routes');
  const st = (inst, opts) => request(inst, 'GET', '/status', opts);
  check('no Authorization -> 401', (await st(A)).status === 401);
  check('wrong bearer -> 401', (await st(A, { token: secret() })).status === 401);
  check('patrick controller key on mei -> 401', (await st(A, { token: S.patCtl })).status === 401);
  check('patrick browser key on mei -> 401', (await st(A, { token: S.patBrowser })).status === 401);
  check('mei controller key on patrick -> 401', (await st(B, { token: S.meiCtl })).status === 401);
  check('Basic scheme with the right key -> 401', (await st(A, { headers: { authorization: `Basic ${S.meiCtl}` } })).status === 401);
  check('key in the query string is not a credential -> 401', (await request(A, 'GET', `/status?token=${S.meiCtl}&auth_token=${S.meiCtl}`)).status === 401);
  const ctlStatus = await st(A, { token: S.meiCtl });
  check('mei controller key -> 200, profile mei', ctlStatus.status === 200 && ctlStatus.json.profile === 'mei');
  const patStatus = await st(B, { token: S.patCtl });
  check('patrick controller key -> 200, profile patrick', patStatus.status === 200 && patStatus.json.profile === 'patrick');

  const asBrowser = { token: S.meiBrowser };
  const route = async (method, p, opts = asBrowser) => (await request(A, method, p, { ...opts, ...(method === 'POST' && { body: opts.body ?? {} }) })).status;
  check('browser key GET /status -> 200', await route('GET', '/status') === 200);
  check('browser key GET /approvals -> 200', await route('GET', '/approvals') === 200);
  check('browser key POST /tool -> 403', await route('POST', '/tool', { ...asBrowser, body: { tool: 'tabs_context_mcp' } }) === 403);
  check('browser key POST /chat -> 403', await route('POST', '/chat', { ...asBrowser, body: { message: 'hi' } }) === 403);
  check('browser key GET /tool -> 403', await route('GET', '/tool') === 403);
  check('browser key POST /status -> 403', await route('POST', '/status') === 403);
  check('browser key GET /allow -> 403', await route('GET', '/allow') === 403);
  const chatCtl = await request(A, 'POST', '/chat', { token: S.meiCtl, body: { message: 'hi' } });
  check('controller POST /chat on guest profile -> 409 (no agent started)', chatCtl.status === 409, chatCtl.text);
  const noPeer = await request(A, 'POST', '/tool', { token: S.meiCtl, body: { tool: 'tabs_context_mcp' } });
  check('controller POST /tool with no browser -> ok:false, extension not connected', noPeer.status === 200 && noPeer.json.ok === false && /not connected/.test(noPeer.json.error), noPeer.text);

  section('HTTP content type, Origin and Host guards');
  const allowFileA = path.join(A.stateDir, 'allow.json');
  const ctPlain = await request(A, 'POST', '/allow', { token: S.meiCtl, headers: { 'content-type': 'text/plain' }, body: JSON.stringify({ domain: 'csrf.test' }) });
  check('POST text/plain -> 415', ctPlain.status === 415, ctPlain.text);
  const ctForm = await request(A, 'POST', '/allow', { token: S.meiCtl, headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'domain=csrf.test' });
  check('POST form-urlencoded -> 415', ctForm.status === 415);
  const ctNone = await request(A, 'POST', '/allow', { token: S.meiCtl, headers: { 'content-type': null }, body: JSON.stringify({ domain: 'csrf.test' }) });
  check('POST without content-type -> 415', ctNone.status === 415);
  for (const domain of ['example.test\nFORGED', 'https://example.test', '*.example.test', 'example.test/path']) {
    for (const route of ['/allow', '/deny']) {
      const invalid = await request(A, 'POST', route, { token: S.meiBrowser, body: { domain } });
      check(`${route} rejects malformed domain ${JSON.stringify(domain)} -> 400`, invalid.status === 400);
    }
  }
  check('  rejected bodies left the allowlist untouched', !JSON.stringify(readJson(allowFileA) || {}).includes('csrf.test'));
  check('web Origin with the controller key -> 401', (await st(A, { token: S.meiCtl, headers: { origin: 'https://evil.example' } })).status === 401);
  check('Origin "null" with the controller key -> 401', (await st(A, { token: S.meiCtl, headers: { origin: 'null' } })).status === 401);
  check('web Origin POST /allow with the browser key -> 401', (await request(A, 'POST', '/allow', { token: S.meiBrowser, headers: { origin: 'http://localhost:3000' }, body: { domain: 'csrf.test' } })).status === 401);
  check('extension Origin with the controller key -> 200', (await st(A, { token: S.meiCtl, headers: { origin: 'chrome-extension://abcdefghijklmnop' } })).status === 200);
  check('keyless local bridge: loopback Host -> 200', (await st(C)).status === 200);
  check('keyless local bridge: foreign Host -> 401', (await st(C, { headers: { host: 'evil.example' } })).status === 401);
  check('keyless local bridge: rebinding Host 127.0.0.1.evil.example -> 401', (await st(C, { headers: { host: `127.0.0.1.evil.example:${C.httpPort}` } })).status === 401);
  check('keyless local bridge: web Origin -> 401', (await st(C, { headers: { origin: 'https://evil.example' } })).status === 401);

  // ------------------------------------------------------------ WS handshake + pairing
  section('WebSocket handshake and pairing keys');
  const noCa = openWs(A, { noCa: true });
  check('WSS refuses an untrusted cert (client verification is on)', !(await noCa.opened) && /certificate/i.test(noCa.error?.message || ''), noCa.error?.message);
  const wrongPath = openWs(A, { urlPath: '/chrome/someone_else' });
  check('upgrade on another path -> 403', !(await wrongPath.opened) && /403/.test(wrongPath.error?.message || ''), wrongPath.error?.message);
  const keyInUrl = openWs(A, { urlPath: `/chrome/dev_user_local?auth_token=${S.meiBrowser}` });
  check('upgrade carrying the key in the URL -> 403', !(await keyInUrl.opened) && /403/.test(keyInUrl.error?.message || ''), keyInUrl.error?.message);
  const webOrigin = openWs(A, { origin: 'https://evil.example' });
  check('upgrade from a web Origin -> 403', !(await webOrigin.opened) && /403/.test(webOrigin.error?.message || ''), webOrigin.error?.message);

  const pairings = [
    ['missing auth_token', undefined],
    ['wrong auth_token', secret()],
    ['controller key used as pairing key', S.meiCtl],
    ['patrick browser key on mei', S.patBrowser],
    ['non-string auth_token', 12345],
  ];
  for (const [label, tok] of pairings) {
    const r = await rejectedPairing(A, `bad-${label.replace(/\W+/g, '-')}`, tok);
    check(`pairing refused: ${label} (1008, never paired)`, r.opened && !r.paired && r.code === 1008, { code: r.code, paired: r.paired });
  }
  const crossB = await rejectedPairing(B, 'bad-mei-on-patrick', S.meiBrowser);
  check('pairing refused: mei browser key on patrick', crossB.opened && !crossB.paired && crossB.code === 1008);

  section('no frames before pairing');
  const preFrames = [
    ['ping', { type: 'ping' }],
    ['permission_request', { type: 'permission_request', request_id: 'r-pre', url: 'https://pre.test/' }],
    ['tool_result', { type: 'tool_result', tool_use_id: 'x', content: [] }],
    ['non-JSON', 'not json'],
    ['JSON array', '[1,2]'],
  ];
  for (const [label, frame] of preFrames) {
    const r = openWs(A);
    await r.opened;
    r.send(frame);
    await waitFor(() => r.closed, 3000);
    check(`unpaired ${label} -> closed 1008, no reply`, r.closed?.code === 1008 && r.frames.length === 0, { closed: r.closed, frames: r.frames });
  }
  const aStatusAfterBad = await st(A, { token: S.meiCtl });
  check('no peer registered by any refused socket', aStatusAfterBad.json.extensions.length === 0, aStatusAfterBad.json.extensions);
  check('no approval recorded from an unpaired socket', aStatusAfterBad.json.approvals.length === 0);

  // ------------------------------------------------------------ valid control roundtrip
  section('valid pairing and tool roundtrip');
  const P1 = await pairPeer(A, 'mei-dev-1', S.meiBrowser);
  check('mei browser key pairs (paired + peer_connected)', P1.frames.some((f) => f.type === 'paired') && await waitFor(() => P1.frames.some((f) => f.type === 'peer_connected'), 2000));
  P1.send({ type: 'ping' });
  check('paired ping -> pong', !!(await waitFor(() => P1.frames.some((f) => f.type === 'pong'), 2000)));
  P1.onCall = (m) => P1.reply(m, `peer:mei-dev-1 session:${m.session_scope?.sessionId ?? 'none'}`);
  const rt = await request(A, 'POST', '/tool', { token: S.meiCtl, body: { tool: 'tabs_context_mcp', args: { createIfEmpty: true }, device_id: 'mei-dev-1', timeout_ms: 5000 } });
  const sent = P1.frames.find((f) => f.type === 'tool_call');
  check('controller /tool reaches the paired peer and returns its result', rt.json?.ok === true && /peer:mei-dev-1/.test(JSON.stringify(rt.json.result)), rt.text);
  check('  tool_call frame carries tool, args and a session scope', sent?.tool === 'tabs_context_mcp' && sent.args?.createIfEmpty === true && typeof sent.session_scope?.sessionId === 'string');
  check('  tool_call frame carries no key', !SECRETS.some((s) => JSON.stringify(sent || {}).includes(s)));
  const Q1 = await pairPeer(B, 'pat-dev-1', S.patBrowser);
  check('patrick browser key pairs on patrick', Q1.frames.some((f) => f.type === 'paired'));
  const aPeers = (await st(A, { token: S.meiCtl })).json.extensions.map((e) => e.device_id);
  const bPeers = (await st(B, { token: S.patCtl })).json.extensions.map((e) => e.device_id);
  check('each bridge lists only its own browser', JSON.stringify(aPeers) === '["mei-dev-1"]' && JSON.stringify(bPeers) === '["pat-dev-1"]', { aPeers, bPeers });

  section('a peer cannot resolve another peer\'s pending call');
  const P2 = await pairPeer(A, 'mei-dev-2', S.meiBrowser);
  check('second mei browser pairs', P2.frames.some((f) => f.type === 'paired'));
  P1.onCall = null;   // hold the next call
  const callsBefore = P1.frames.filter((f) => f.type === 'tool_call').length;
  const held = request(A, 'POST', '/tool', { token: S.meiCtl, body: { tool: 'get_page_text', args: { tabId: 1 }, device_id: 'mei-dev-1', timeout_ms: 8000 } });
  const heldCall = await waitFor(() => P1.frames.filter((f) => f.type === 'tool_call')[callsBefore], 4000);
  check('held call reached mei-dev-1 only', !!heldCall && !P2.frames.some((f) => f.type === 'tool_call'));
  if (heldCall) {
    P2.reply(heldCall, 'FORGED-BY-SIBLING');
    Q1.reply(heldCall, 'FORGED-BY-OTHER-GUEST');
    const unpaired = openWs(A);
    await unpaired.opened;
    unpaired.reply(heldCall, 'FORGED-UNPAIRED');
    await waitFor(() => unpaired.closed, 3000);
    check('unpaired socket sending the id is closed 1008', unpaired.closed?.code === 1008);
    await sleep(300);
    const mid = await st(A, { token: S.meiCtl });
    check('call still pending after forged results', mid.json.pending_tool_calls === 1, mid.json.pending_tool_calls);
    check('sibling still connected (only its frame was ignored)', P2.ws.readyState === WebSocket.OPEN);
    P1.reply(heldCall, 'GENUINE');
    const res = await held;
    const body = JSON.stringify(res.json?.result || {});
    check('controller gets the genuine result only', res.json?.ok === true && body.includes('GENUINE') && !body.includes('FORGED'), res.text);
    check('bridge logged the wrong-peer result', /tool_result from wrong peer/.test(A.rec.out));
  } else {
    await held.catch(() => {});
  }
  P1.onCall = (m) => P1.reply(m, `peer:mei-dev-1 session:${m.session_scope?.sessionId ?? 'none'}`);

  // ------------------------------------------------------------ approvals per instance
  section('browser approve/revoke touches only its own bridge');
  const allowFileB = path.join(B.stateDir, 'allow.json');
  const askPerm = async (peer, url) => {
    const id = crypto.randomUUID();
    peer.send({ type: 'permission_request', request_id: id, tool_use_id: `tu-${id}`, tool_type: 'navigate', url });
    return waitFor(() => peer.frames.find((f) => f.type === 'permission_response' && f.request_id === id), 3000);
  };
  const before = await askPerm(P1, 'https://mei-only.test/page');
  check('host denied before approval', before?.allowed === false);
  const appr = await request(A, 'GET', '/approvals', { token: S.meiBrowser });
  check('denial listed for mei browser key with its device', appr.json?.approvals?.some((a) => a.host === 'mei-only.test' && a.device_id === 'mei-dev-1'));
  check('denial not listed on patrick', !JSON.stringify((await request(B, 'GET', '/approvals', { token: S.patCtl })).json).includes('mei-only.test'));
  const allowRes = await request(A, 'POST', '/allow', { token: S.meiBrowser, body: { domain: 'mei-only.test' } });
  check('mei browser key approves a host on mei', allowRes.status === 200 && readJson(allowFileA)?.domains?.includes('mei-only.test'), allowRes.text);
  check('  allow.json is owner-only', fs.existsSync(allowFileA) && (modeOf(allowFileA) & 0o077) === 0, fs.existsSync(allowFileA) && modeOf(allowFileA).toString(8));
  check('  patrick allowlist untouched', !JSON.stringify(readJson(allowFileB) || {}).includes('mei-only.test'));
  check('mei browser key cannot approve on patrick -> 401', (await request(B, 'POST', '/allow', { token: S.meiBrowser, body: { domain: 'mei-only.test' } })).status === 401);
  check('patrick browser key cannot approve on mei -> 401', (await request(A, 'POST', '/allow', { token: S.patBrowser, body: { domain: 'pat-sneak.test' } })).status === 401);
  check('  mei allowlist unchanged by the refused call', !JSON.stringify(readJson(allowFileA)).includes('pat-sneak.test'));
  check('mei browser now allowed on that host', (await askPerm(P1, 'https://mei-only.test/page'))?.allowed === true);
  check('patrick browser still denied on that host', (await askPerm(Q1, 'https://mei-only.test/page'))?.allowed === false);
  check('mei browser key cannot revoke on patrick -> 401', (await request(B, 'POST', '/deny', { token: S.meiBrowser, body: { domain: 'x.test' } })).status === 401);
  const denyRes = await request(A, 'POST', '/deny', { token: S.meiBrowser, body: { domain: 'mei-only.test' } });
  check('mei browser key revokes on mei', denyRes.status === 200 && !readJson(allowFileA)?.domains?.includes('mei-only.test'));
  check('mei browser denied again after revoke', (await askPerm(P1, 'https://mei-only.test/page'))?.allowed === false);

  // ------------------------------------------------------------ MCP adapter
  section('MCP adapter with CCB_TOKEN_FILE');
  const SESSION = `selftest-session-${crypto.randomBytes(4).toString('hex')}`;
  const mcpEnvBase = { CCB_API: `https://127.0.0.1:${A.httpPort}`, CCB_SESSION_ID: SESSION, CCB_DEVICE: 'mei-dev-1', NODE_EXTRA_CA_CERTS: CERT_FILE };
  const m1 = mcpClient({ ...mcpEnvBase, CCB_TOKEN_FILE: F.meiCtl });
  const init = await m1.call('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'selftest', version: '0' } });
  check('initialize', init.result?.serverInfo?.name === 'claude-chrome-bridge' && init.result.protocolVersion === '2025-06-18', init);
  m1.notify('notifications/initialized');
  const list = await m1.call('tools/list');
  const names = (list.result?.tools || []).map((t) => t.name);
  check('tools/list has the browser tools and no allow/deny', names.includes('tabs_context_mcp') && names.includes('navigate') && !names.some((n) => /^(allow|deny)$/.test(n)), names);
  const p1CallsBefore = P1.frames.filter((f) => f.type === 'tool_call').length;
  const c1 = await m1.call('tools/call', { name: 'tabs_context_mcp', arguments: { createIfEmpty: true } });
  const c2 = await m1.call('tools/call', { name: 'tabs_context_mcp', arguments: {} });
  const viaMcp = P1.frames.filter((f) => f.type === 'tool_call').slice(p1CallsBefore);
  check('tools/call reaches the authenticated fake peer', !c1.result?.isError && mcpText(c1).includes('peer:mei-dev-1') && !c2.result?.isError, { c1, c2 });
  check('both forwarded frames carry the stable CCB_SESSION_ID', viaMcp.length === 2 && viaMcp.every((f) => f.session_scope?.sessionId === SESSION), viaMcp.map((f) => f.session_scope));
  check('  and the peer echoed it back', mcpText(c1).includes(`session:${SESSION}`) && mcpText(c2).includes(`session:${SESSION}`));
  check('MCP stdout carried only JSON-RPC', m1.stray.length === 0, m1.stray);
  await m1.end();

  const m2 = mcpClient({ ...mcpEnvBase, CCB_TOKEN_FILE: F.meiBrowser });
  await m2.call('initialize', { protocolVersion: '2025-06-18', capabilities: {} });
  const before2 = P1.frames.filter((f) => f.type === 'tool_call').length;
  const b1 = await m2.call('tools/call', { name: 'tabs_context_mcp', arguments: {} });
  check('MCP with the browser key cannot drive tools', b1.result?.isError === true && P1.frames.filter((f) => f.type === 'tool_call').length === before2, b1);
  await m2.end();

  const m3 = mcpClient({ ...mcpEnvBase, CCB_TOKEN_FILE: F.patCtl });
  await m3.call('initialize', { protocolVersion: '2025-06-18', capabilities: {} });
  const x1 = await m3.call('tools/call', { name: 'tabs_context_mcp', arguments: {} });
  check('MCP with another guest\'s controller key is refused', x1.result?.isError === true && /Authentication required/.test(mcpText(x1)), x1);
  await m3.end();

  const m4 = mcpClient({ CCB_API: mcpEnvBase.CCB_API, CCB_SESSION_ID: SESSION, CCB_DEVICE: 'mei-dev-1', NODE_EXTRA_CA_CERTS: CERT_FILE });
  await m4.call('initialize', { protocolVersion: '2025-06-18', capabilities: {} });
  const n1 = await m4.call('tools/call', { name: 'tabs_context_mcp', arguments: {} });
  check('MCP without a key is refused', n1.result?.isError === true && /Authentication required/.test(mcpText(n1)), n1);
  await m4.end();

  const m5 = mcpClient({ ...mcpEnvBase, CCB_TOKEN_FILE: F.loose });
  await m5.call('initialize', { protocolVersion: '2025-06-18', capabilities: {} });
  const l1 = await m5.call('tools/call', { name: 'tabs_context_mcp', arguments: {} });
  check('MCP refuses a group/world-readable key file', l1.result?.isError === true, l1);
  await m5.end();

  // the adapter's wire format, seen by a capture server this test owns
  const [capPort] = await freePorts(1);
  const captured = [];
  const cap = http.createServer((req, res) => {
    let b = '';
    req.on('data', (c) => { b += c; });
    req.on('end', () => {
      captured.push({ method: req.method, url: req.url, auth: req.headers.authorization, ctype: req.headers['content-type'], body: b });
      const out = req.url === '/status' ? { extensions: [{ device_id: 'cap-dev' }] } : { ok: true, result: { content: [{ type: 'text', text: 'captured' }] } };
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(out));
    });
  });
  servers.add(cap);
  await new Promise((r) => cap.listen(capPort, '127.0.0.1', r));
  const m6 = mcpClient({ CCB_API: `http://127.0.0.1:${capPort}`, CCB_TOKEN_FILE: F.meiCtl, CCB_SESSION_ID: SESSION, CCB_DEVICE: 'cap-dev' });
  await m6.call('initialize', { protocolVersion: '2025-06-18', capabilities: {} });
  await m6.call('tools/call', { name: 'tabs_context_mcp', arguments: {} });
  await m6.end();
  cap.close();
  check('adapter sent requests', captured.some((c) => c.url === '/tool'), captured.map((c) => c.url));
  check('adapter puts the key only in the Authorization header', captured.length > 0
    && captured.every((c) => c.auth === `Bearer ${S.meiCtl}` && !SECRETS.some((s) => c.url.includes(s) || c.body.includes(s))), captured.map((c) => c.url));
  check('adapter POSTs application/json with the stable session id', captured.filter((c) => c.method === 'POST').every((c) => c.ctype === 'application/json' && JSON.parse(c.body).session_scope?.sessionId === SESSION));

  // ------------------------------------------------------------ pairing timeout
  section('pairing timeout');
  await waitFor(() => silent.closed, Math.max(0, 7000 - (Date.now() - silentOpenedAt)), 50);
  check('silent socket closed 1008 by the pairing timeout', silent.closed?.code === 1008 && silent.frames.length === 0, silent.closed);

  // ------------------------------------------------------------ secrets and files
  section('no secrets in status, logs or output; owner-only state');
  const statuses = [
    await st(A, { token: S.meiCtl }), await st(A, { token: S.meiBrowser }), await st(B, { token: S.patCtl }),
    await request(A, 'GET', '/approvals', { token: S.meiCtl }),
  ];
  check('status/approvals bodies hold no key', statuses.every((r) => r.status === 200 && !SECRETS.some((s) => r.text.includes(s))));
  check('status exposes no auth_token field', statuses.every((r) => !/auth_token|oauth_token/.test(r.text)));
  for (const inst of [A, B, C]) {
    const logFile = path.join(inst.stateDir, 'bridge.log');
    const logText = fs.readFileSync(logFile, 'utf8');
    check(`${inst.name}: bridge.log holds no key`, !SECRETS.some((s) => logText.includes(s)));
    check(`${inst.name}: bridge.log mode 0600, state dir 0700`, (modeOf(logFile) & 0o077) === 0 && (modeOf(inst.stateDir) & 0o077) === 0, [modeOf(logFile).toString(8), modeOf(inst.stateDir).toString(8)]);
  }
  const leaks = [...children].filter((r) => SECRETS.some((s) => r.out.includes(s) || r.err.includes(s))).map((r) => r.name);
  check('no child stdout/stderr (bridges, guards, MCP) holds a key', leaks.length === 0, leaks);
  for (const inst of [A, B, C]) check(`${inst.name} child still alive at the end`, !inst.rec.exited, inst.rec.exited);
} catch (err) {
  failures++;
  console.log(`\n  FAIL  aborted: ${err.stack || err.message}`);
  for (const inst of instances) if (inst.rec.err) console.log(`  [${inst.name} stderr] ${inst.rec.err.slice(-500)}`);
} finally {
  clearTimeout(watchdog);
  await cleanup();
  console.log(`\n${passed} passed, ${failures} failed`);
  process.exitCode = failures ? 1 : 0;
}
