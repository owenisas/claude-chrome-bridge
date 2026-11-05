#!/usr/bin/env node
/**
 * The HTTPS front in a real Chrome: what the cookies look like, who receives them, and whether the extension's chat
 * client works through it. Throwaway profile, throwaway CA, loopback only; it never touches your Chrome profiles
 * and closes only the browser it started.
 *
 *   node bridge/dashboard-tls-browser-check.mjs [--chrome /path/to/chrome] [--keep] [--headed]
 *
 * Chrome: --chrome, $CCB_CHROME, tmp/browsers (Chrome for Testing), then /Applications/Google Chrome.app.
 * The dashboard name resolves to 127.0.0.1 only inside this browser (--host-resolver-rules), so Chrome sees a host that
 * is not loopback, as it will on the EVO ("owenisas-NucBox-EVO-X2.local"). Chrome treats localhost and 127.0.0.1 as
 * trustworthy even over http, which would hide the thing being tested; that case is run last and only reported.
 *
 * What it shows:
 *   1. Without the front (the plain port): the sign-in cookies have no Secure flag and a plain-HTTP server on ANOTHER
 *      port of the same host receives them (cookies are not scoped by port). This reproduces the review finding.
 *   2. Through the front: the same sign-in gives Secure + HttpOnly cookies, the rogue plain-HTTP server receives
 *      nothing (top-level navigation and fetch with credentials), an extension page's fetch(credentials: 'include')
 *      to the https address sends them, and the ticket + wss WebSocket works from the extension page.
 *   3. The real chat client (hermes-client.js) signs in through a real chrome.tabs tab and chats over wss.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import puppeteer from 'puppeteer-core';
import { fileURLToPath } from 'node:url';
import { startProxy } from './dashboard-tls.mjs';
import { HOST_NAME, anyHostFront, freePort, makePki, sleep, waitFor } from './dashboard-tls-testkit.mjs';
import { startMock, TEST_PASSWORD, TEST_USERNAME } from '../tools/hermes-mock/server.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..');
const SCRATCH_ROOT = path.join(REPO, 'tmp', 'proxy');
const args = process.argv.slice(2);
const flag = (name) => args.includes(`--${name}`);
const option = (name) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : undefined; };

function findChrome() {
  const explicit = option('chrome') || process.env.CCB_CHROME;
  if (explicit) return explicit;
  const stack = [path.join(REPO, 'tmp', 'browsers', 'chrome')];
  while (stack.length) {
    const dir = stack.pop();
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { /* not there */ }
    for (const entry of entries) {
      const p = path.join(dir, entry.name);
      if (entry.isDirectory()) stack.push(p);
      else if (entry.name === 'Google Chrome for Testing' && p.includes('MacOS')) return p;
    }
  }
  const installed = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
  if (fs.existsSync(installed)) return installed;
  throw new Error('No Chrome found: pass --chrome or set CCB_CHROME');
}

let failures = 0;
const check = (name, ok, detail) => {
  if (!ok) failures += 1;
  console.log(`  ${ok ? 'ok  ' : 'FAIL'}  ${name}${ok || detail === undefined ? '' : `\n        ${JSON.stringify(detail).slice(0, 600)}`}`);
  return ok;
};
const info = (name, value) => console.log(`  info  ${name}: ${JSON.stringify(value)}`);
const section = (title) => console.log(`\n${title}`);

fs.mkdirSync(SCRATCH_ROOT, { recursive: true });
const dir = fs.mkdtempSync(path.join(SCRATCH_ROOT, 'browser-check-'));
const closers = [];
let browser;
async function cleanup() {
  for (const fn of closers.reverse()) { try { await fn(); } catch { /* best effort */ } }
  if (browser) { try { await browser.close(); } catch { /* gone */ } }
  if (!flag('keep') && dir.startsWith(SCRATCH_ROOT + path.sep)) fs.rmSync(dir, { recursive: true, force: true });
}
process.on('SIGINT', () => cleanup().finally(() => process.exit(130)));
setTimeout(() => { console.error('browser check deadline (150 s)'); cleanup().finally(() => process.exit(2)); }, 150000).unref();

async function main() {
  const chrome = findChrome();
  const pki = makePki(path.join(dir, 'pki'));
  const mock = await startMock({ streamDelayMs: 5 });
  closers.push(() => mock.close());
  // The dashboard's own plain port, as Hermes Desktop uses it. Like the real dashboard it accepts any Host and names its session
  // cookies __Host-hermes_session_* (Secure) when the front tells it the request was https, bare names over plain http.
  const plain = await anyHostFront(mock.port, { hermesCookies: true });
  closers.push(() => plain.close());
  const frontPort = await freePort();
  const logs = [];
  const proxy = await startProxy({
    listenHosts: ['127.0.0.1'], listenPort: frontPort, upstreamHost: '127.0.0.1', upstreamPort: plain.port,
    tls: { certFile: pki.certFile, keyFile: pki.keyFile }, log: (line) => logs.push(line),
  });
  closers.push(() => proxy.close());
  // a plain-HTTP server another guest's agent might start on another port of the same host
  const rogueSeen = [];
  const rogue = http.createServer((req, res) => {
    rogueSeen.push({ path: req.url, cookieNames: (req.headers.cookie || '').split(';').map((c) => c.split('=')[0].trim()).filter(Boolean) });
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end('<!doctype html><title>rogue</title><p>plain http, another port</p>');
  });
  await new Promise((resolve) => rogue.listen(0, '127.0.0.1', resolve));
  closers.push(() => new Promise((resolve) => { rogue.closeAllConnections?.(); rogue.close(resolve); }));
  const roguePort = rogue.address().port;

  const dashboard = `https://${HOST_NAME}:${frontPort}`;
  const ext = path.join(dir, 'ext');
  const built = spawnSync('python3', ['-I', path.join(REPO, 'tools/apply-patches.py'), '--src', path.join(REPO, 'extension-clean'), '--out', ext, '--fork-id',
    '--hermes-profile', 'mei', '--bridge-ws', 'ws://127.0.0.1:18865', '--bridge-http', 'http://127.0.0.1:18866', '--hermes-dashboard', dashboard], { encoding: 'utf8' });
  if (built.status !== 0) throw new Error(`extension build failed: ${built.stdout}${built.stderr}`);
  // the literal-loopback variant at the end needs its origin in the scratch copy's CSP too
  const manifestPath = path.join(ext, 'manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  manifest.content_security_policy.extension_pages = manifest.content_security_policy.extension_pages.replace('connect-src', `connect-src https://127.0.0.1:${frontPort} wss://127.0.0.1:${frontPort}`);
  fs.writeFileSync(manifestPath, JSON.stringify(manifest));
  fs.writeFileSync(path.join(ext, 'proxy-check.html'), '<!doctype html><meta charset="utf-8"><title>proxy check</title>');

  browser = await puppeteer.launch({
    executablePath: chrome, userDataDir: path.join(dir, 'profile'), enableExtensions: true, pipe: true, headless: !flag('headed'), defaultViewport: null,
    args: ['--enable-unsafe-extension-debugging', '--no-first-run', '--no-default-browser-check', '--disable-component-update',
      '--disable-features=DialMediaRouteProvider,HttpsUpgrades,HttpsFirstBalancedModeAutoEnable',
      `--host-resolver-rules=MAP ${HOST_NAME.toLowerCase()} 127.0.0.1`,
      `--ignore-certificate-errors-spki-list=${pki.caPin},${pki.leafPin}`],
  });
  section('Chrome');
  info('browser', await browser.version());
  const cdp = await browser.target().createCDPSession();
  const { id } = await cdp.send('Extensions.loadUnpacked', { path: ext });
  info('extension id', id);
  const clearCookies = async () => { const p = await browser.newPage(); const s = await p.createCDPSession(); await s.send('Network.clearBrowserCookies'); await p.close(); };

  // Type like a person, but empty the fields first: Chrome's password manager can pre-fill them from an earlier sign-in.
  async function typeCredentials(page) {
    await page.waitForSelector('input[name=username]', { timeout: 8000 });
    await page.$eval('input[name=username]', (el) => { el.value = ''; });
    await page.$eval('input[name=password]', (el) => { el.value = ''; });
    await page.type('input[name=username]', TEST_USERNAME);
    await page.type('input[name=password]', TEST_PASSWORD);
    // an autofill that lands between the clearing and the typing would leave "test-usertest-user": verify, and set the value if so
    for (const [selector, value] of [['input[name=username]', TEST_USERNAME], ['input[name=password]', TEST_PASSWORD]]) {
      if ((await page.$eval(selector, (el) => el.value)) !== value) await page.$eval(selector, (el, v) => { el.value = v; }, value);
    }
  }
  async function signInOnPage(origin, page) {
    await page.goto(`${origin}/login`, { waitUntil: 'load' });
    await typeCredentials(page);
    const done = page.waitForResponse((r) => r.url().endsWith('/auth/password-login'), { timeout: 8000 });
    await page.evaluate(() => document.querySelector('form').requestSubmit());
    const response = await done;
    await waitFor(async () => (await page.cookies(origin)).some((c) => /^(__Host-)?hermes_session_at$/.test(c.name)), { timeout: 5000 });
    await page.waitForFunction(() => location.pathname === '/', { timeout: 8000 }).catch(() => {}); // the login page then navigates to `next`
    await sleep(200);
    return response.status();
  }
  const cookieView = async (page, origin) => (await page.cookies(origin)).filter((c) => /^(__Host-)?hermes_session/.test(c.name)).map((c) => ({ name: c.name, secure: c.secure, httpOnly: c.httpOnly, sameSite: c.sameSite, path: c.path }));
  const rogueUrl = `http://${HOST_NAME}:${roguePort}`;
  const visitRogue = async (page, base = rogueUrl) => {
    const before = rogueSeen.length;
    await page.goto(`${base}/`, { waitUntil: 'load' });
    const viaFetch = await page.evaluate(async () => { const r = await fetch('/probe', { credentials: 'include' }); return r.status; });
    return { requests: rogueSeen.slice(before), fetchStatus: viaFetch };
  };

  // ---------------------------------------------------------------------------------- 1. without the front
  section('1. Without the front (the plain port): the cookies leak to a plain-HTTP server on another port');
  const page = await browser.newPage();
  const plainOrigin = `http://${HOST_NAME}:${plain.port}`;
  check('sign-in on the plain port works', (await signInOnPage(plainOrigin, page)) === 200);
  const plainCookies = await cookieView(page, plainOrigin);
  info('cookies on the plain port', plainCookies);
  check('those cookies have no Secure flag', plainCookies.length === 3 && plainCookies.every((c) => c.secure === false && c.httpOnly));
  const leak = await visitRogue(page);
  info('what the rogue plain-HTTP server (another port, same host) received', leak.requests);
  check('REPRODUCED: the rogue server on another port received the session cookies', leak.requests.some((r) => r.cookieNames.includes('hermes_session_at') && r.cookieNames.includes('hermes_session_rt')), leak.requests);
  // ...and what that sniffed or planted session is worth at the front: nothing, because the front removes the bare cookies
  const ep = await browser.newPage();
  await ep.goto(`chrome-extension://${id}/proxy-check.html`);
  const withBare = await ep.evaluate(async (origin) => (await fetch(`${origin}/api/auth/me`, { credentials: 'include' })).status, dashboard);
  check('the plain port\'s bare session cookies, sent by Chrome to the front (same host, any port), authenticate nothing there (401)', withBare === 401, withBare);
  await clearCookies();

  // ---------------------------------------------------------------------------------- 2. through the front
  section('2. Through the front (https, Secure cookies)');
  const frontStatus = await signInOnPage(dashboard, page);
  check('sign-in through the front works (login page over https, TLS verified by SPKI pin of the test CA)', frontStatus === 200, { frontStatus, url: page.url(), cookies: await page.cookies(dashboard), log: logs.slice(-6) });
  const secureCookies = await cookieView(page, dashboard);
  info('cookies through the front', secureCookies);
  check('every session cookie is __Host- prefixed, Secure, HttpOnly, SameSite=Lax (as the real dashboard sets them over https)', secureCookies.length === 3
    && secureCookies.every((c) => c.name.startsWith('__Host-') && c.secure && c.httpOnly && c.sameSite === 'Lax' && c.path === '/'), secureCookies);
  check('and document.cookie cannot see them (HttpOnly)', !(await page.evaluate(() => document.cookie)).includes('hermes_session'));
  const safe = await visitRogue(page);
  info('what the rogue plain-HTTP server received now', safe.requests);
  check('the rogue plain-HTTP server on another port receives NO cookie (navigation and fetch with credentials)', safe.requests.length >= 2 && safe.requests.every((r) => r.cookieNames.length === 0), safe.requests);

  // a page on another origin (the rogue plain-HTTP site) cannot make state-changing requests or open a WebSocket on the front
  const logsBefore = logs.length;
  const rogueTry = await page.evaluate(async (target) => {
    await fetch(`${target}/auth/password-login`, { method: 'POST', mode: 'no-cors', credentials: 'include', headers: { 'content-type': 'text/plain' }, body: '{}' }).catch(() => {});
    return new Promise((resolve) => {
      const socket = new WebSocket(`${target.replace('https', 'wss')}/api/ws`);
      socket.onopen = () => { socket.close(); resolve('opened'); };
      socket.onerror = () => resolve('refused');
      setTimeout(() => resolve('timeout'), 4000);
    });
  }, dashboard).catch((e) => String(e));
  await page.goto(`${rogueUrl}/`, { waitUntil: 'load' });
  const rogueTry2 = await page.evaluate(async (target) => {
    await fetch(`${target}/auth/password-login`, { method: 'POST', mode: 'no-cors', credentials: 'include', headers: { 'content-type': 'text/plain' }, body: '{}' }).catch(() => {});
    return new Promise((resolve) => {
      const socket = new WebSocket(`${target.replace('https', 'wss')}/api/ws`);
      socket.onopen = () => { socket.close(); resolve('opened'); };
      socket.onerror = () => resolve('refused');
      setTimeout(() => resolve('timeout'), 4000);
    });
  }, dashboard);
  void rogueTry;
  const refused = logs.slice(logsBefore);
  check('from the rogue http page: a cross-origin POST and a WebSocket to the front are both refused (403) at the front', rogueTry2 === 'refused' && refused.includes('POST /auth/password-login 403 refused') && refused.includes('GET /api/ws 403 refused'), { rogueTry2, refused });

  const me = await ep.evaluate(async (origin) => {
    const included = await fetch(`${origin}/api/auth/me`, { credentials: 'include' });
    const omitted = await fetch(`${origin}/api/auth/me`, { credentials: 'omit' });
    return { included: included.status, user: included.ok ? (await included.json()).user_id : null, omitted: omitted.status };
  }, dashboard);
  check('extension page: fetch(credentials: "include") to the https address sends the cookies (200, signed in)', me.included === 200 && me.user === TEST_USERNAME, me);
  check('and with credentials: "omit" it is a 401, so the cookies are what authenticated it', me.omitted === 401, me);
  const ws = await ep.evaluate((origin) => new Promise(async (resolve) => {
    try {
      const t = await (await fetch(`${origin}/api/auth/ws-ticket`, { method: 'POST', credentials: 'include' })).json();
      const socket = new WebSocket(`${origin.replace(/^https/, 'wss')}/api/ws`, ['hermes-gateway-v1', `hermes-gateway-ticket.${t.ticket}`]);
      const timer = setTimeout(() => resolve({ error: 'timeout' }), 6000);
      socket.onmessage = (e) => { clearTimeout(timer); const frame = JSON.parse(e.data); const out = { protocol: socket.protocol, first: frame.params?.type, url: socket.url }; socket.close(); resolve(out); };
      socket.onerror = () => { clearTimeout(timer); resolve({ error: 'socket error' }); };
    } catch (error) { resolve({ error: String(error) }); }
  }), dashboard);
  check('extension page: ticket over the cookie session + wss WebSocket opens, protocol chosen, first frame gateway.ready', ws.protocol === 'hermes-gateway-v1' && ws.first === 'gateway.ready' && ws.url.startsWith('wss://'), ws);
  info('Origin the dashboard saw on that WebSocket', mock.control.state.seen.wsOrigins.at(-1));

  // ---------------------------------------------------------------------------------- 3. the real client
  section('3. The real chat client (hermes-client.js) in the extension page, real chrome.tabs sign-in tab');
  await ep.evaluate(async (origin) => {
    const { createHermesClient } = await import(chrome.runtime.getURL('chat/hermes-client.js'));
    window.states = []; window.events = [];
    window.client = createHermesClient({ dashboard: origin });
    window.client.addEventListener('state', (e) => window.states.push(e.detail.state));
    window.client.addEventListener('chat', (e) => window.events.push(e.detail.type));
  }, dashboard);
  await ep.evaluate(() => window.client.signIn());
  await waitFor(() => ep.evaluate(() => window.client.state === 'ready'), { timeout: 8000 });
  const first = await ep.evaluate(async () => {
    const { sessionId } = await window.client.createSession();
    await window.client.submit(sessionId, 'hello from real chrome over wss');
    return sessionId;
  });
  await waitFor(() => ep.evaluate(() => window.events.includes('message.complete')), { timeout: 8000 });
  check('already signed in: ready over wss with no sign-in tab, a chat streams and completes', (await ep.evaluate(() => window.states)).join(',') === 'signing-in,connecting,ready' && first.length > 0);
  await ep.evaluate(() => window.client.dispose());
  await clearCookies();
  await ep.evaluate(async (origin) => {
    const { createHermesClient } = await import(chrome.runtime.getURL('chat/hermes-client.js'));
    window.states = []; window.events = [];
    window.client = createHermesClient({ dashboard: origin });
    window.client.addEventListener('state', (e) => window.states.push(e.detail.state));
    window.client.addEventListener('chat', (e) => window.events.push(e.detail.type));
    window.signIn = window.client.signIn();
  }, dashboard);
  const person = await waitFor(async () => (await browser.pages()).find((p) => p.url().toLowerCase().startsWith(`${dashboard.toLowerCase()}/login`)), { timeout: 8000 });
  check('signed out: the client opened the dashboard login page (https) in a real tab', Boolean(person));
  if (person) {
    await typeCredentials(person);
    await person.evaluate(() => document.querySelector('form').requestSubmit());
    await ep.evaluate(() => window.signIn);
    await waitFor(() => ep.evaluate(() => window.client.state === 'ready'), { timeout: 10000 });
    const states = await ep.evaluate(() => window.states);
    check('after the person signs in on that page the client reaches ready over wss', states.at(-1) === 'ready', states);
    check('and the client closed the sign-in tab it opened', await waitFor(async () => !(await browser.pages()).includes(person), { timeout: 5000 }));
    check('the cookies that sign-in made are Secure too', (await cookieView(page, dashboard)).every((c) => c.secure && c.httpOnly), await cookieView(page, dashboard));
  }
  await ep.evaluate(() => window.client.dispose());

  // ---------------------------------------------------------------------------------- 4. the loopback caveat
  section('4. Only reported: the same on 127.0.0.1 (Chrome treats loopback as trustworthy even over http)');
  await clearCookies();
  const loopOrigin = `https://127.0.0.1:${frontPort}`;
  check('sign-in on https://127.0.0.1 through the front works', (await signInOnPage(loopOrigin, page)) === 200);
  const loopMe = await ep.evaluate(async (origin) => (await fetch(`${origin}/api/auth/me`, { credentials: 'include' })).status, loopOrigin);
  check('extension page: fetch(credentials: "include") to https://127.0.0.1:<front> sends them', loopMe === 200, loopMe);
  const loopLeak = await visitRogue(page, `http://127.0.0.1:${roguePort}`);
  info('Secure cookies received by a plain http://127.0.0.1:<other port> server', loopLeak.requests.map((r) => r.cookieNames));
  console.log('  info  (on the EVO the host is owenisas-NucBox-EVO-X2.local, not loopback, so section 2 is the case that applies)');

  section('The front');
  info('front log (method, path, status only)', [...new Set(logs)].slice(0, 40));
  check('the front logged no cookie value', !logs.some((l) => /hermes_session|%3D|=/.test(l)));
}

try {
  await main();
} catch (error) {
  failures += 1;
  console.log(`  FAIL  browser check crashed: ${error.stack}`);
} finally {
  await cleanup();
  console.log(`\n${failures ? 'FAILED' : 'PASSED'}: ${failures} failure(s)`);
  process.exit(failures ? 1 : 0);
}
