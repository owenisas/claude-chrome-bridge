// Test doubles for the client: a "browser" with a cookie jar, tabs with a scripted person, storage areas.
import { TEST_PASSWORD, TEST_USERNAME } from '../server.mjs';

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export async function waitFor(check, { timeout = 4000, step = 10, what = 'condition' } = {}) {
  const end = Date.now() + timeout;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(step);
  }
}

class Listeners {
  constructor() { this.set = new Set(); }
  addListener(l) { this.set.add(l); }
  removeListener(l) { this.set.delete(l); }
  fire(...args) { for (const l of [...this.set]) l(...args); }
}

export function makeStorage() {
  const areas = {};
  for (const name of ['local', 'session']) {
    const data = new Map();
    const writes = [];
    areas[name] = {
      data, writes,
      async get(key) { return key === undefined ? Object.fromEntries(data) : { [key]: data.get(key) }; },
      async set(obj) { for (const [k, v] of Object.entries(obj)) { data.set(k, JSON.parse(JSON.stringify(v))); writes.push([k, JSON.stringify(v)]); } },
      async remove(key) { data.delete(key); },
    };
  }
  return areas;
}

/**
 * A browser profile talking to one mock dashboard.
 *   extensionFetch: what the client gets. `cookiesFromExtension: false` models a browser that withholds the
 *     session cookies from extension pages (the case the native sign-in exists for).
 *   tabs: opening a tab runs `person` (a scripted human) against the real mock login page, using tab cookies.
 *   dashboard: the origin the client talks to when it is not the mock itself (the HTTPS front in https.test.mjs).
 *   secureCookiesNeedHttps: model a browser that never sends a `Secure` cookie over plain http (a host name that is not
 *     loopback, like the EVO's .local name). Off by default, so the http tests are unchanged.
 */
export function makeBrowser(mock, { cookiesFromExtension = true, person = 'signs-in', username = TEST_USERNAME, password = TEST_PASSWORD, dashboard = mock.url, secureCookiesNeedHttps = false } = {}) {
  const jar = new Map();
  const attributes = new Map(); // cookie name -> { secure, httpOnly, sameSite, path } as the server set them
  const seen = { secrets: new Set(), wsUrls: [], protocols: [], requests: [] };
  const dashboardOrigin = new URL(dashboard).origin;

  function cookieHeader(url) {
    const plain = new URL(url).protocol === 'http:';
    return [...jar].filter(([k]) => !(secureCookiesNeedHttps && plain && attributes.get(k)?.secure)).map(([k, v]) => `${k}=${v}`).join('; ');
  }
  function store(response) {
    for (const line of response.headers.getSetCookie?.() ?? []) {
      const [pair, ...attrs] = line.split(';').map((s) => s.trim());
      const i = pair.indexOf('=');
      const name = pair.slice(0, i);
      const value = pair.slice(i + 1);
      const maxAge = attrs.find((a) => /^max-age=/i.test(a));
      if (maxAge && Number(maxAge.split('=')[1]) <= 0) { jar.delete(name); attributes.delete(name); continue; }
      jar.set(name, value);
      attributes.set(name, {
        secure: attrs.some((a) => a.toLowerCase() === 'secure'), httpOnly: attrs.some((a) => a.toLowerCase() === 'httponly'),
        sameSite: (attrs.find((a) => /^samesite=/i.test(a)) ?? '').split('=')[1]?.toLowerCase() ?? '', path: (attrs.find((a) => /^path=/i.test(a)) ?? '').split('=')[1] ?? '',
        count: line.split(';').filter((a) => a.trim().toLowerCase() === 'secure').length,
      });
    }
  }
  function sniff(body) {
    for (const key of ['ticket', 'access_token', 'refresh_token']) if (body && typeof body[key] === 'string') seen.secrets.add(body[key]);
  }

  async function rawFetch(url, init = {}, { withCookies }) {
    const headers = { ...(init.headers ?? {}) };
    const cookies = withCookies && jar.size ? cookieHeader(url) : '';
    if (cookies) headers.cookie = cookies;
    seen.requests.push(`${init.method ?? 'GET'} ${new URL(url).pathname}`);
    const response = await fetch(url, { ...init, headers, redirect: init.redirect ?? 'manual' });
    store(response); // a browser stores Set-Cookie either way; only SENDING from an extension page differs
    const clone = response.clone();
    clone.json().then(sniff).catch(() => {});
    return response;
  }

  const extensionFetch = (url, init = {}) => {
    const include = init.credentials === 'include';
    return rawFetch(url, init, { withCookies: include && cookiesFromExtension });
  };
  const pageFetch = (url, init = {}) => rawFetch(url, init, { withCookies: true });

  async function pageGoto(url) {
    let current = url;
    for (let hops = 0; hops < 6; hops += 1) {
      const response = await pageFetch(current);
      if (response.status === 302 || response.status === 301) { current = new URL(response.headers.get('location'), current).toString(); continue; }
      return { response, url: current };
    }
    throw new Error('too many redirects');
  }

  const onRemoved = new Listeners();
  const onNavigate = new Listeners();
  const opened = [];
  let nextTab = 100;
  const tabs = {
    onRemoved, onNavigate, opened, removed: [],
    async create({ url }) {
      const id = nextTab++;
      opened.push({ id, url });
      queueMicrotask(() => runPerson(id, url).catch((e) => { tabs.personError = e; }));
      return { id };
    },
    async remove(id) { tabs.removed.push(id); },
    closeByUser(id) { onRemoved.fire(id); },
  };

  async function runPerson(tabId, url) {
    if (person === 'ignores') return;
    if (person === 'closes') { await sleep(30); onRemoved.fire(tabId); return; }
    const { response, url: landed } = await pageGoto(url);
    if (!(await response.text()).includes('provider-form')) return;
    await sleep(20);
    const login = await pageFetch(new URL('/auth/password-login', landed), {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ provider: 'basic', username, password, next: '' }),
    });
    if (!login.ok) return;
    const { next } = await login.json();
    const nextUrl = new URL(next, landed);
    if (nextUrl.origin !== dashboardOrigin) { onNavigate.fire(tabId, nextUrl.toString()); return; } // loopback redirect: nothing listens
    onNavigate.fire(tabId, nextUrl.toString());
    await pageFetch(nextUrl);
  }

  class SniffingWebSocket extends WebSocket {
    constructor(url, protocols) {
      super(url, protocols);
      seen.wsUrls.push(String(url));
      seen.protocols.push([].concat(protocols ?? []));
    }
  }

  return { jar, attributes, seen, extensionFetch, pageFetch, tabs, WebSocket: SniffingWebSocket, storage: makeStorage() };
}

/** Collect client events for assertions. */
export function record(client) {
  const log = { state: [], chat: [], request: [], requestdone: [] };
  for (const name of Object.keys(log)) client.addEventListener(name, (e) => log[name].push(e.detail));
  return log;
}

export const chatTypes = (log, sessionId) => log.chat.filter((e) => !sessionId || e.sessionId === sessionId).map((e) => e.type);
