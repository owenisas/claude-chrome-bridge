#!/usr/bin/env node
/**
 * Regression test for live approval: a request for an unapproved site is held
 * while the person clicks Allow, the agent's call then continues without a retry.
 * Also covers "allow for a while" (temporary grants, their expiry, and the old
 * allow.json shape). Fake extension peer, loopback bridge on spare ports, throwaway
 * state under <repo>/tmp. No real browser, no network beyond loopback.
 *
 * The bridge is started with CCB_TEST_MINUTE_MS=1500, so "1 minute" lasts 1.5 seconds.
 * That variable can only shorten a grant; a second bridge proves it cannot lengthen one.
 *
 *   node bridge/approval-selftest.mjs
 */
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_TMP = path.resolve(HERE, '..', 'tmp');
const WS_PORT = Number(process.env.APPROVAL_WS_PORT || 18975);
const HTTP_PORT = Number(process.env.APPROVAL_HTTP_PORT || 18976);
const API = `http://127.0.0.1:${HTTP_PORT}`;
const WAIT_MS = 1500;
const MINUTE_MS = 1500;           // CCB_TEST_MINUTE_MS for the main bridge: "1 minute" lasts 1.5 s
fs.mkdirSync(REPO_TMP, { recursive: true });
const TMP = fs.mkdtempSync(path.join(REPO_TMP, 'ccb-approval-selftest-'));
const STATE = path.join(TMP, 'state');
fs.mkdirSync(STATE);
// an allow.json written by an older build: no `temporary` key at all
const ALLOW_FILE = path.join(STATE, 'allow.json');
fs.writeFileSync(ALLOW_FILE, JSON.stringify({ domains: ['legacy.test'] }, null, 2) + '\n');

let passed = 0;
let failures = 0;
function check(name, cond, detail) {
  if (cond) { passed++; console.log(`  ok    ${name}`); return; }
  failures++;
  console.log(`  FAIL  ${name}${detail === undefined ? '' : `\n        ${typeof detail === 'string' ? detail : JSON.stringify(detail).slice(0, 400)}`}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, ms = 4000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) return null;
    await sleep(25);
  }
}
const api = async (p, opts = {}) => (await fetch(API + p, { ...opts, headers: { 'content-type': 'application/json' } })).json();
const post = (p, body) => api(p, { method: 'POST', body: JSON.stringify(body) });
const navigate = (url, extra = {}, args = {}) => post('/tool', { tool: 'navigate', args: { url, tabId: 1, ...args }, ...extra });
const pendingHosts = async () => (await api('/status')).pending_approvals.map((p) => p.host);
// like post(), but keeps the HTTP status so refusals can be checked
const raw = async (p, body) => {
  const r = await fetch(API + p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return { status: r.status, body: await r.json() };
};
const allowNow = async () => (await api('/status')).allow;
const tempHosts = async () => (await allowNow()).temporary.map((t) => t.domain);
const readAllowFile = () => JSON.parse(fs.readFileSync(ALLOW_FILE, 'utf8'));

function fakePeer(deviceId) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${WS_PORT}/chrome/dev_user_local`);
    const peer = { ws, responses: [], waiters: new Map() };
    ws.on('error', reject);
    ws.on('open', () => ws.send(JSON.stringify({
      type: 'connect', client_type: 'chrome-extension', device_id: deviceId, dev_user_id: 'dev_user_local',
      extension_version: 'selftest', os_platform: 'test',
    })));
    ws.on('message', (raw) => {
      const m = JSON.parse(raw);
      if (m.type === 'paired') resolve(peer);
      if (m.type === 'permission_response') {
        peer.responses.push(m);
        peer.waiters.get(m.request_id)?.(m);
      }
      if (m.type !== 'tool_call') return;
      if (m.tool !== 'navigate') {
        ws.send(JSON.stringify({ type: 'tool_result', tool_use_id: m.tool_use_id, content: `unhandled ${m.tool}`, is_error: true }));
        return;
      }
      const requestId = crypto.randomUUID();
      new Promise((answer) => {
        peer.waiters.set(requestId, answer);
        ws.send(JSON.stringify({ type: 'permission_request', request_id: requestId, tool_use_id: m.tool_use_id, tool_type: 'navigate', url: m.args.url }));
      }).then(async (r) => {
        // afterMs: the page keeps working after permission was given (a call that is mid-flight)
        if (r.allowed && m.args.afterMs) await new Promise((done) => setTimeout(done, m.args.afterMs));
        ws.send(JSON.stringify(r.allowed
          ? { type: 'tool_result', tool_use_id: m.tool_use_id, content: [{ type: 'text', text: `Navigated to ${m.args.url}` }] }
          : { type: 'tool_result', tool_use_id: m.tool_use_id, content: 'Permission denied by user', is_error: true, error_code: 'permission_denied_user' }));
      });
    });
  });
}

function mcpCall(env, url) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(HERE, 'mcp.mjs')], {
      cwd: TMP, env: { PATH: process.env.PATH, HOME: TMP, CCB_API: API, ...env }, stdio: ['pipe', 'pipe', 'ignore'],
    });
    let buffer = '';
    const waiting = new Map();
    child.stdout.on('data', (d) => {
      buffer += d;
      let i;
      while ((i = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, i); buffer = buffer.slice(i + 1);
        try { const m = JSON.parse(line); waiting.get(m.id)?.(m); } catch { /* not a frame */ }
      }
    });
    const rpc = (id, method, params) => new Promise((r) => { waiting.set(id, r); child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n'); });
    (async () => {
      await rpc(1, 'initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'approval-selftest', version: '1' } });
      const reply = await rpc(2, 'tools/call', { name: 'navigate', arguments: { url, tabId: 1 } });
      child.kill('SIGTERM');
      resolve((reply.result?.content || []).map((c) => c.text || '').join('\n'));
    })();
  });
}

const server = spawn(process.execPath, [path.join(HERE, 'server.mjs')], {
  env: {
    PATH: process.env.PATH, HOME: TMP, CCB_STATE_DIR: STATE, CCB_WS_PORT: String(WS_PORT), CCB_HTTP_PORT: String(HTTP_PORT),
    CCB_APPROVAL_WAIT_MS: String(WAIT_MS), CCB_TEST_MINUTE_MS: String(MINUTE_MS),
  },
  stdio: ['ignore', 'ignore', 'inherit'],
});
let peer;
let second;
try {
  for (let i = 0; i < 50; i++) { try { await api('/status'); break; } catch { await sleep(100); } }
  peer = await fakePeer('approval-test-device');

  console.log('allow.json written by an older build');
  const legacy = await allowNow();
  check('the old file is read: sites kept, no time-limited grants', legacy.domains.includes('legacy.test') && legacy.allowAll === false && Array.isArray(legacy.temporary) && legacy.temporary.length === 0, legacy);
  const legacyNav = await navigate('https://legacy.test/page');
  check('a site from the old file is allowed at once', legacyNav.ok && (await pendingHosts()).length === 0, legacyNav);
  const clockSeen = (await api('/status')).server_time;
  check('status carries the bridge clock', typeof clockSeen === 'number' && Math.abs(clockSeen - Date.now()) < 5000, clockSeen);

  console.log('held request, approved in the panel');
  let started = Date.now();
  const answeredBefore = peer.responses.length;
  const approved = navigate('https://held.test/page');
  check('request waits for the user', await waitFor(async () => (await pendingHosts()).includes('held.test')) !== null);
  check('extension has not been answered while waiting', peer.responses.length === answeredBefore, peer.responses);
  const live = (await api('/status')).pending_approvals[0];
  check('pending item names host, tool and a countdown', live.host === 'held.test' && live.tool_type === 'navigate' && live.expires_in_ms > 0 && live.expires_in_ms <= WAIT_MS, live);
  await sleep(200);
  await post('/allow', { domain: 'held.test' });
  const done = await approved;
  check('the same call continues after Allow, with no retry', done.ok && /held\.test/.test(JSON.stringify(done.result)), done);
  check('answered quickly, well before the wait ran out', Date.now() - started < WAIT_MS, `${Date.now() - started} ms`);
  check('nothing pending afterwards', (await pendingHosts()).length === 0);
  check('the site is on the allowlist', (await api('/status')).allow.domains.includes('held.test'));

  console.log('held request, declined');
  const declined = navigate('https://declined.test/');
  await waitFor(async () => (await pendingHosts()).includes('declined.test'));
  await post('/refuse', { domain: 'declined.test' });
  const refused = await declined;
  check('Not now denies the waiting call', !refused.ok && refused.result?.error_code === 'permission_denied_user', refused);
  check('Not now leaves the allowlist unchanged', !(await api('/status')).allow.domains.includes('declined.test'));
  check('Not now clears the request from the person\'s list', !(await api('/approvals')).approvals.some((a) => a.host === 'declined.test'));

  console.log('held request, nobody answers');
  started = Date.now();
  const silent = await navigate('https://silent.test/');
  const waited = Date.now() - started;
  check('denied after the wait', !silent.ok && silent.result?.error_code === 'permission_denied_user', silent);
  check('it really waited about the configured time', waited >= WAIT_MS - 150 && waited < WAIT_MS + 1500, `${waited} ms`);
  check('nothing pending afterwards', (await pendingHosts()).length === 0);

  console.log('call timeout and disconnect');
  const slow = navigate('https://slow.test/', { timeout_ms: 800 });
  await waitFor(async () => (await pendingHosts()).includes('slow.test'));
  await sleep(1000);
  await post('/allow', { domain: 'slow.test' });
  const slowDone = await slow;
  check('a waiting call outlives its own short timeout', slowDone.ok, slowDone);

  const gone = navigate('https://gone.test/');
  await waitFor(async () => (await pendingHosts()).includes('gone.test'));
  peer.ws.close();
  const goneDone = await gone;
  check('closing the browser fails the call', !goneDone.ok, goneDone);
  check('closing the browser clears held requests', await waitFor(async () => (await pendingHosts()).length === 0) !== null);
  peer = await fakePeer('approval-test-device');

  console.log('browser-internal pages');
  const before = peer.responses.length;
  for (const url of ['chrome://newtab/', 'edge://newtab/', 'about:blank']) {
    const r = await navigate(url);
    check(`${url} needs no approval`, r.ok, r);
  }
  check('answered at once, nothing held', peer.responses.length === before + 3 && (await pendingHosts()).length === 0);
  const settings = await navigate('chrome://settings/');
  check('other internal pages are refused at once, never put to the person', !settings.ok && settings.result?.error_code === 'permission_denied_user' && !(await pendingHosts()).includes('settings'), settings);

  console.log('what the agent is told');
  const guest = await mcpCall({ CCB_APPROVAL_UI: 'panel' }, 'https://told.test/');
  check('guest wording points to the extension panel', /approves sites in the browser extension panel/.test(guest) && /Allow for 1 hour/.test(guest) && /Not now/.test(guest) && !/cli\.mjs/.test(guest), guest);
  const operator = await mcpCall({}, 'https://told-operator.test/');
  check('operator wording is unchanged for the local bridge', /local allowlist/.test(operator) && /cli\.mjs/.test(operator), operator);

  // ------------------------------------------------------------ allow for a while
  console.log('minutes: what is accepted');
  const refusedMinutes = [0, -1, 1441, 1.5, '60', null, true, [60], {}, 'abc', 1e9];
  for (const bad of refusedMinutes) {
    const r = await raw('/allow', { domain: 'bad-minutes.test', minutes: bad });
    check(`minutes ${JSON.stringify(bad)} is refused with 400`, r.status === 400, r);
  }
  const badAfter = await allowNow();
  check('refused requests changed nothing', !badAfter.domains.includes('bad-minutes.test') && !badAfter.temporary.some((t) => t.domain === 'bad-minutes.test'));
  check('a bad domain is still refused when minutes are fine', (await raw('/allow', { domain: 'not a host', minutes: 5 })).status === 400);
  const edgeLow = await raw('/allow', { domain: 'edge-low.test', minutes: 1 });
  const edgeHigh = await raw('/allow', { domain: 'edge-high.test', minutes: 1440 });
  check('1 and 1440 are accepted', edgeLow.status === 200 && edgeHigh.status === 200, [edgeLow, edgeHigh]);
  const high = (await allowNow()).temporary.find((t) => t.domain === 'edge-high.test');
  check('1440 minutes lasts 1440 test-minutes', high && Math.abs(high.until - (Date.now() + 1440 * MINUTE_MS)) < 3000, high);

  console.log('allow for a while, then it ends');
  const domainsBefore = JSON.stringify((await allowNow()).domains);
  const grantedAt = Date.now();
  const granted = await raw('/allow', { domain: 'temp.test', minutes: 1 });
  check('the answer lists the grant', granted.status === 200 && granted.body.allow.temporary.some((t) => t.domain === 'temp.test'), granted);
  const grant = (await allowNow()).temporary.find((t) => t.domain === 'temp.test');
  check('status shows when it ends (one test-minute from now)', grant && grant.until > grantedAt && grant.until <= Date.now() + MINUTE_MS, grant);
  check('the permanent list is unchanged', JSON.stringify((await allowNow()).domains) === domainsBefore);
  const written = readAllowFile();
  check('allow.json keeps domains as before and adds a separate record', JSON.stringify(written.domains) === domainsBefore && written.temporary?.some((t) => t.domain === 'temp.test' && typeof t.until === 'number'), written);
  const inTime = await navigate('https://temp.test/in-time');
  check('allowed while it lasts, with no waiting', inTime.ok && (await pendingHosts()).length === 0, inTime);
  check('its subdomains are covered too', (await navigate('https://sub.temp.test/')).ok);
  await sleep(Math.max(0, grant.until - Date.now()) + 60);
  // the very next decision, before anything has looked at /status
  const tooLate = navigate('https://temp.test/too-late');
  check('once it ends, the same site asks the person again', await waitFor(async () => (await pendingHosts()).includes('temp.test')) !== null);
  await post('/refuse', { domain: 'temp.test' });
  const lateDone = await tooLate;
  check('and the call is turned down when they say Not now', !lateDone.ok && lateDone.result?.error_code === 'permission_denied_user', lateDone);
  check('status no longer lists the ended grant', !(await tempHosts()).includes('temp.test'));
  check('allow.json no longer holds it either', !(readAllowFile().temporary || []).some((t) => t.domain === 'temp.test'));
  check('the ended grant never became permanent', !(await allowNow()).domains.includes('temp.test'));

  console.log('a grant that ends while a call is mid-flight');
  await raw('/allow', { domain: 'midflight.test', minutes: 1 });
  const midflight = navigate('https://midflight.test/', { timeout_ms: 10000 }, { afterMs: MINUTE_MS + 500 });
  await sleep(MINUTE_MS + 200);
  check('the grant has ended while the call is still working', !(await tempHosts()).includes('midflight.test'));
  const midDone = await midflight;
  check('the call that already had permission finishes normally', midDone.ok && /midflight\.test/.test(JSON.stringify(midDone.result)), midDone);
  check('nothing is left waiting and the browser is still connected', (await pendingHosts()).length === 0 && (await api('/status')).extensions.length === 1);
  const midAgain = navigate('https://midflight.test/again');
  check('the next call asks again', await waitFor(async () => (await pendingHosts()).includes('midflight.test')) !== null);
  await post('/refuse', { domain: 'midflight.test' });
  await midAgain;

  console.log('Allow for 1 hour while a request is waiting');
  const hourWait = navigate('https://waiting-hour.test/');
  await waitFor(async () => (await pendingHosts()).includes('waiting-hour.test'));
  const hourAt = Date.now();
  const hourAllow = await raw('/allow', { domain: 'waiting-hour.test', minutes: 60 });
  const hourDone = await hourWait;
  check('the waiting call continues, with no retry', hourAllow.status === 200 && hourDone.ok, [hourAllow, hourDone]);
  const hourGrant = (await allowNow()).temporary.find((t) => t.domain === 'waiting-hour.test');
  check('it is time-limited (60 test-minutes), not permanent', hourGrant && Math.abs(hourGrant.until - (hourAt + 60 * MINUTE_MS)) < 3000 && !(await allowNow()).domains.includes('waiting-hour.test'), hourGrant);
  check('nothing is left waiting', (await pendingHosts()).length === 0);

  console.log('permanent beats time-limited');
  await raw('/allow', { domain: 'super.test', minutes: 1 });
  await raw('/allow', { domain: 'sub.super2.test', minutes: 1440 });
  check('both time-limited grants exist', (await tempHosts()).includes('super.test') && (await tempHosts()).includes('sub.super2.test'));
  await raw('/allow', { domain: 'super.test' });
  await raw('/allow', { domain: 'super2.test' });
  const supers = await allowNow();
  check('a permanent allow replaces the time-limited grant for the same site', supers.domains.includes('super.test') && !supers.temporary.some((t) => t.domain === 'super.test'), supers);
  check('and one for a subdomain it covers', supers.domains.includes('super2.test') && !supers.temporary.some((t) => t.domain === 'sub.super2.test'), supers);
  await sleep(MINUTE_MS + 100);
  check('the site is still allowed after the time-limited time would have ended', (await navigate('https://super.test/')).ok);
  await raw('/allow', { domain: 'super.test', minutes: 1 });
  await raw('/allow', { domain: 'www.super.test', minutes: 1 });
  check('a time-limited grant never shadows a permanent one', !(await tempHosts()).some((d) => /super\.test$/.test(d)), await tempHosts());
  await raw('/allow', { domain: 'regrant.test', minutes: 1 });
  await raw('/allow', { domain: 'regrant.test', minutes: 60 });
  const regrants = (await allowNow()).temporary.filter((t) => t.domain === 'regrant.test');
  check('asking again replaces the grant (one record, the later end)', regrants.length === 1 && regrants[0].until > Date.now() + 30 * MINUTE_MS, regrants);

  console.log('Revoke removes either kind');
  await raw('/deny', { domain: 'regrant.test' });
  check('a time-limited grant is revoked', !(await tempHosts()).includes('regrant.test'));
  const revoked = navigate('https://regrant.test/');
  check('and the site asks again', await waitFor(async () => (await pendingHosts()).includes('regrant.test')) !== null);
  await post('/refuse', { domain: 'regrant.test' });
  await revoked;
  await raw('/deny', { domain: 'super.test' });
  check('a permanent site is revoked as before', !(await allowNow()).domains.includes('super.test'));
  const afterDeny = navigate('https://super.test/');
  check('and it asks again', await waitFor(async () => (await pendingHosts()).includes('super.test')) !== null);
  await post('/refuse', { domain: 'super.test' });
  await afterDeny;

  console.log('a grant never covers a whole suffix');
  for (const broad of ['com', 'co.uk', 'github.io', 'vercel.app', 'internet']) {
    const refused = await raw('/allow', { domain: broad });
    check(`"${broad}" cannot be allowed`, refused.status === 400 && /many unrelated websites/.test(refused.body.error) && !(await allowNow()).domains.includes(broad), refused);
    const hostile = await navigate(`https://${broad}/`);
    check(`a page on "${broad}" is turned away at once, nothing waits for a click`, !hostile.ok && hostile.result?.error_code === 'permission_denied_user' && !(await pendingHosts()).includes(broad), hostile);
    check(`and it is not listed for the person to allow`, !(await api('/approvals')).approvals.some((a) => a.host === broad));
  }
  check('one specific site on a shared platform is fine', (await raw('/allow', { domain: 'someone.github.io' })).body.ok === true);
  check('localhost is fine', (await raw('/allow', { domain: 'localhost' })).body.ok === true);
  await raw('/deny', { domain: 'someone.github.io' });
  await raw('/deny', { domain: 'localhost' });

  console.log('the allow.json that is left behind');
  for (const t of (await allowNow()).temporary) await raw('/deny', { domain: t.domain });
  const tidy = readAllowFile();
  check('with no time-limited grants the file is exactly the old shape', !('temporary' in tidy) && Object.keys(tidy).sort().join() === 'allowAll,domains', tidy);
  check('the site from the old file is still there', tidy.domains.includes('legacy.test'), tidy);
  check('the file is private and no half-written copy is left', (fs.statSync(ALLOW_FILE).mode & 0o777) === 0o600 && !fs.readdirSync(STATE).some((f) => f.endsWith('.tmp')), fs.readdirSync(STATE));

  console.log('the test-only clock variable can only shorten a grant');
  const STATE2 = path.join(TMP, 'state2');
  fs.mkdirSync(STATE2);
  const later = Date.now() + 3600_000;
  fs.writeFileSync(path.join(STATE2, 'allow.json'), JSON.stringify({
    domains: ['kept.test'],
    temporary: [{ domain: 'bad host!', until: later }, { domain: 'str.test', until: 'soon' }, { domain: 'neg.test', until: -5 },
      { domain: 'ok2.test', until: later }, 'junk', null, { domain: 'past.test', until: 1000 }],
  }));
  const API2 = `http://127.0.0.1:${HTTP_PORT + 10}`;
  second = spawn(process.execPath, [path.join(HERE, 'server.mjs')], {
    env: { PATH: process.env.PATH, HOME: TMP, CCB_STATE_DIR: STATE2, CCB_WS_PORT: String(WS_PORT + 10), CCB_HTTP_PORT: String(HTTP_PORT + 10), CCB_TEST_MINUTE_MS: '999999999' },
    stdio: ['ignore', 'ignore', 'inherit'],
  });
  let status2;
  for (let i = 0; i < 50 && !status2; i++) { try { status2 = await (await fetch(`${API2}/status`)).json(); } catch { await sleep(100); } }
  check('malformed and already-ended entries in the file are ignored', status2 && status2.allow.domains.join() === 'kept.test' && status2.allow.temporary.map((t) => t.domain).join() === 'ok2.test', status2?.allow);
  check('the ended and malformed entries were dropped from the file', JSON.parse(fs.readFileSync(path.join(STATE2, 'allow.json'), 'utf8')).temporary.length === 1);
  const clamp = await (await fetch(`${API2}/allow`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ domain: 'clamp.test', minutes: 1 }) })).json();
  const clampGrant = clamp.allow.temporary.find((t) => t.domain === 'clamp.test');
  check('a huge CCB_TEST_MINUTE_MS still gives a real minute, not longer', clampGrant && Math.abs(clampGrant.until - (Date.now() + 60000)) < 3000, clampGrant);
} finally {
  try { peer?.ws.terminate(); } catch { /* already closed */ }
  second?.kill('SIGTERM');
  server.kill('SIGTERM');
  await sleep(200);
  if (TMP.startsWith(REPO_TMP + path.sep) && path.basename(TMP).startsWith('ccb-approval-selftest-')) fs.rmSync(TMP, { recursive: true, force: true });
}
console.log(`\n${passed} passed, ${failures} failed`);
process.exit(failures ? 1 : 0);
