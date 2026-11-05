// Sign-in for the Hermes dashboard from an extension page. See CONTRACT.md "Wire notes" for why.
//
// Two methods, one interface:
//   cookie  (preferred) The person signs in on the dashboard's own login page in a tab. This extension never
//           sees the password or any token: dashboard fetches use credentials: 'include' and the browser
//           supplies the HttpOnly session cookies. A single-use ticket is minted over that session for the socket.
//   native  (fallback, used only when the browser does not send the cookies from an extension page)
//           RFC 8252 + PKCE: /auth/native/authorize in a tab with a loopback redirect we catch, then
//           /auth/native/token. Tokens live ONLY in storage.session (never storage.local), refreshed before
//           they expire.
// Nothing in here logs a credential, writes one to storage.local, or puts one in a URL.
import { HermesError, MSG } from './hermes-text.js';

export const TOKENS_KEY = 'ccb.hermes.tokens'; // storage.session only
export const MODE_KEY = 'ccb.hermes.authMode'; // storage.session: 'cookie' | 'native' (not a credential). Session-only so a one-off
// downgrade forced by a bad network never sticks: after the browser restarts the cookie sign-in is tried first again.
const REFRESH_MARGIN_MS = 120000;

const b64url = (bytes) => {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};

/** Wrap `chrome.tabs` / `chrome.webNavigation` in the small interface the client uses. */
export function chromeTabsAdapter(chromeApi = globalThis.chrome) {
  if (!chromeApi?.tabs) return null;
  const listeners = new Set();
  const fire = (tabId, url) => { for (const l of [...listeners]) l(tabId, url); };
  let hooked = false;
  const hook = () => {
    if (hooked) return;
    hooked = true;
    chromeApi.tabs.onUpdated?.addListener((tabId, changeInfo, tab) => { const url = changeInfo?.url || tab?.pendingUrl; if (url) fire(tabId, url); });
    chromeApi.webNavigation?.onBeforeNavigate?.addListener((d) => { if (d.frameId === 0) fire(d.tabId, d.url); });
  };
  return {
    create: (options) => chromeApi.tabs.create(options),
    remove: (id) => chromeApi.tabs.remove(id),
    onRemoved: chromeApi.tabs.onRemoved,
    onNavigate: {
      addListener(l) { hook(); listeners.add(l); },
      removeListener(l) { listeners.delete(l); },
    },
  };
}

function areaOf(storage, name) {
  const area = storage?.[name];
  return area && typeof area.get === 'function' ? area : null;
}

/**
 * @param {object} o
 * @param {string} o.dashboard  origin like https://host:9131 (the HTTPS front) or http://host:9121. Cookie sign-in is
 *   scheme-agnostic; only the native flow's own redirect is http, by design: RFC 8252 loopback http://127.0.0.1:<port>/…
 * @param {Function} o.fetch
 * @param {object} o.tabs        { create, remove, onRemoved, onNavigate }
 * @param {object} o.storage     { local, session } with promise based get/set/remove
 * @param {() => number} o.now
 * @param {{setTimeout: Function, clearTimeout: Function}} o.timers
 */
export function createAuth({ dashboard, fetch, tabs, storage, now, timers, crypto: cryptoApi = globalThis.crypto, signInTimeoutMs = 600000, pollMs = 1500, fetchTimeoutMs = 10000, cookieGraceMs = 8000, log = () => {} }) {
  const local = areaOf(storage, 'local');
  const session = areaOf(storage, 'session');
  let memoryTokens = null; // when storage.session does not exist; still never storage.local
  let refreshing = null;
  const target = (path) => `${dashboard}${path}`;

  async function getMode() {
    try { return (await (session ?? local)?.get(MODE_KEY))?.[MODE_KEY] === 'native' ? 'native' : 'cookie'; } catch { return 'cookie'; }
  }
  async function setMode(mode) { try { await (session ?? local)?.set({ [MODE_KEY]: mode }); } catch { /* not worth failing for */ } }

  async function readTokens() {
    if (!session) return memoryTokens;
    try { return (await session.get(TOKENS_KEY))?.[TOKENS_KEY] ?? null; } catch { return memoryTokens; }
  }
  async function writeTokens(tokens) {
    memoryTokens = tokens;
    if (!session) return;
    if (tokens) await session.set({ [TOKENS_KEY]: tokens }); else await session.remove(TOKENS_KEY);
  }

  async function timedFetch(url, init = {}) {
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = timers.setTimeout(() => controller?.abort(), fetchTimeoutMs);
    try {
      return await fetch(url, { ...init, ...(controller ? { signal: controller.signal } : {}) });
    } catch (cause) {
      throw new HermesError(MSG.networkOnce, { kind: 'network', detail: String(cause?.message ?? cause).slice(0, 200) });
    } finally {
      timers.clearTimeout(timer);
    }
  }

  async function readJson(response) {
    try { return await response.json(); } catch { return {}; }
  }

  // ------------------------------------------------------------------ native tokens
  async function refreshTokens(tokens) {
    const response = await timedFetch(target('/auth/native/refresh'), {
      method: 'POST', credentials: 'omit', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ refresh_token: tokens.refresh, provider: tokens.provider || '' }),
    });
    if (response.status === 401 || response.status === 400) {
      await writeTokens(null);
      throw new HermesError(MSG.signInExpired, { kind: 'signed-out-expired' });
    }
    if (!response.ok) throw new HermesError(MSG.networkOnce, { kind: 'network', detail: `refresh ${response.status}` });
    const body = await readJson(response);
    const next = toTokens(body, tokens);
    await writeTokens(next);
    return next;
  }

  function toTokens(body, previous = {}) {
    return {
      access: body.access_token, refresh: body.refresh_token || previous.refresh, expiresAt: Number(body.expires_at) || 0,
      provider: body.provider || previous.provider || '',
    };
  }

  /** A usable access token, refreshed first when it is about to run out. Single flight. */
  async function freshTokens() {
    const tokens = await readTokens();
    if (!tokens?.access) throw new HermesError(MSG.signedOut, { kind: 'signed-out' });
    if (tokens.expiresAt * 1000 - now() > REFRESH_MARGIN_MS) return tokens;
    if (!tokens.refresh) { await writeTokens(null); throw new HermesError(MSG.signInExpired, { kind: 'signed-out-expired' }); }
    refreshing ??= refreshTokens(tokens).finally(() => { refreshing = null; });
    return refreshing;
  }

  // ------------------------------------------------------------------ REST under the current method
  async function rest(path, { method = 'GET', body } = {}) {
    const mode = await getMode();
    const init = { method, headers: {} };
    if (body !== undefined) { init.headers['content-type'] = 'application/json'; init.body = JSON.stringify(body); }
    if (mode === 'native') {
      const tokens = await freshTokens();
      init.credentials = 'omit';
      init.headers.authorization = `Bearer ${tokens.access}`;
    } else {
      init.credentials = 'include';
    }
    return timedFetch(target(path), init);
  }

  /** What a 401 from the dashboard means for the person. */
  async function unauthorizedError(response) {
    const body = await readJson(response);
    const expired = body?.error === 'session_expired';
    return new HermesError(expired ? MSG.signInExpired : MSG.signedOut, { kind: expired ? 'signed-out-expired' : 'signed-out' });
  }

  /** 'signed-in' | 'signed-out'. Throws a network HermesError when the dashboard cannot be reached. */
  async function probe() {
    const response = await rest('/api/auth/me');
    if (response.ok) return 'signed-in';
    if (response.status === 401) return 'signed-out';
    throw new HermesError(MSG.networkOnce, { kind: 'network', detail: `status ${response.status}` });
  }

  async function mintTicket() {
    const response = await rest('/api/auth/ws-ticket', { method: 'POST' });
    if (response.status === 401) throw await unauthorizedError(response);
    if (!response.ok) throw new HermesError(MSG.networkOnce, { kind: 'network', detail: `ticket ${response.status}` });
    const body = await readJson(response);
    if (typeof body.ticket !== 'string' || !body.ticket) throw new HermesError(MSG.generic, { kind: 'generic', detail: 'no ticket' });
    return body.ticket;
  }

  // ------------------------------------------------------------------ sign-in tabs
  /**
   * Open `url` in a tab and wait until `isDone(tabId, url)` resolves a value, the tab is closed, or time runs out.
   * Resolves `{ value, tabId }`; the caller closes the tab.
   */
  function withTab(url, { onTick, onNavigate }) {
    if (!tabs) return Promise.reject(new HermesError(MSG.signInNoTabs, { kind: 'generic', detail: 'no tabs api' }));
    return new Promise((resolve, reject) => {
      let tabId = null;
      let settled = false;
      let tick = null;
      let deadline = null;
      const finish = (fn, arg) => {
        if (settled) return;
        settled = true;
        timers.clearTimeout(tick);
        timers.clearTimeout(deadline);
        tabs.onRemoved?.removeListener(removed);
        tabs.onNavigate?.removeListener(navigated);
        fn(arg);
      };
      const removed = (id) => { if (id === tabId) finish(reject, new HermesError(MSG.signInClosed, { kind: 'cancelled' })); };
      const navigated = (id, navUrl) => {
        if (tabId === null || id !== tabId) return;
        Promise.resolve(onNavigate?.(navUrl)).then((v) => { if (v !== undefined) finish(resolve, { value: v, tabId }); }, (e) => finish(reject, e));
      };
      const schedule = () => {
        if (settled || !onTick) return;
        tick = timers.setTimeout(async () => {
          try {
            const v = await onTick();
            if (v !== undefined) finish(resolve, { value: v, tabId });
            else schedule();
          } catch (e) { finish(reject, e); }
        }, pollMs);
      };
      tabs.onRemoved?.addListener(removed);
      tabs.onNavigate?.addListener(navigated);
      deadline = timers.setTimeout(() => { closeTab(tabId); finish(reject, new HermesError(MSG.signInTimeout, { kind: 'timeout' })); }, signInTimeoutMs);
      Promise.resolve(tabs.create({ url, active: true })).then((tab) => { tabId = tab?.id ?? null; if (tabId === null) finish(reject, new HermesError(MSG.signInNoTabs, { kind: 'generic' })); else schedule(); },
        () => finish(reject, new HermesError(MSG.signInNoTabs, { kind: 'generic' })));
    });
  }
  const closeTab = (id) => { if (id !== null && id !== undefined) Promise.resolve(tabs.remove(id)).catch(() => {}); };

  /** Resolves 'ok' once the dashboard accepts our cookies, or 'no-cookies' when the person finished signing
   * in on the page but this browser still does not send the session from an extension page. */
  async function signInCookie() {
    const dashboardOrigin = new URL(dashboard).origin;
    let leftLoginAt = 0;
    let failuresAfterLogin = 0;
    const { value, tabId } = await withTab(target('/login'), {
      onNavigate: (url) => {
        try {
          const u = new URL(url);
          if (u.origin === dashboardOrigin && !u.pathname.startsWith('/login') && !u.pathname.startsWith('/auth/')) leftLoginAt ||= now();
        } catch { /* not a URL we care about */ }
        return undefined;
      },
      onTick: async () => {
        let result;
        try { result = await probe(); } catch { return undefined; } // offline for a moment: keep waiting
        if (result === 'signed-in') return 'ok';
        if (leftLoginAt) {
          failuresAfterLogin += 1;
          if (failuresAfterLogin >= 3 && now() - leftLoginAt >= cookieGraceMs) return 'no-cookies';
        }
        return undefined;
      },
    });
    closeTab(tabId);
    return value;
  }

  async function signInNative() {
    const verifier = b64url(cryptoApi.getRandomValues(new Uint8Array(32)));
    const challenge = b64url(new Uint8Array(await cryptoApi.subtle.digest('SHA-256', new TextEncoder().encode(verifier))));
    const state = b64url(cryptoApi.getRandomValues(new Uint8Array(16)));
    const port = 20000 + (cryptoApi.getRandomValues(new Uint32Array(1))[0] % 40000);
    const redirect = `http://127.0.0.1:${port}/hermes-signed-in`;
    const query = new URLSearchParams({ code_challenge: challenge, code_challenge_method: 'S256', redirect_uri: redirect, state });
    const { value, tabId } = await withTab(target(`/auth/native/authorize?${query}`), {
      onNavigate: (url) => {
        if (!url.startsWith(`${redirect}?`) && url !== redirect) return undefined;
        const u = new URL(url);
        return { code: u.searchParams.get('code') || '', state: u.searchParams.get('state') || '' };
      },
    });
    closeTab(tabId); // the code is single use and already in our hands; do not leave the error page open
    if (!value.code || value.state !== state) throw new HermesError(MSG.signInMismatch, { kind: 'generic', detail: 'state mismatch' });
    const response = await timedFetch(target('/auth/native/token'), {
      method: 'POST', credentials: 'omit', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: value.code, code_verifier: verifier }),
    });
    if (!response.ok) throw new HermesError(MSG.signInMismatch, { kind: 'generic', detail: `token ${response.status}` });
    const body = await readJson(response);
    if (!body.access_token) throw new HermesError(MSG.generic, { kind: 'generic', detail: 'no access token' });
    await writeTokens(toTokens(body));
    await setMode('native');
    return true;
  }

  /** Sign the person in. Resolves with the method used once they are signed in. */
  async function signIn() {
    if ((await getMode()) === 'cookie') {
      try { if ((await probe()) === 'signed-in') return 'cookie'; } catch { /* unreachable: the tab will say so */ }
      if ((await signInCookie()) === 'ok') return 'cookie';
      log('this browser does not send the session from an extension page; using the token sign-in instead');
    } else {
      try { await freshTokens(); return 'native'; } catch { /* needs a new sign-in */ }
    }
    await signInNative();
    return 'native';
  }

  async function signOut() {
    const mode = await getMode();
    if (mode === 'cookie') {
      try { await timedFetch(target('/auth/logout'), { method: 'POST', credentials: 'include', redirect: 'manual' }); } catch { /* best effort */ }
    }
    await writeTokens(null);
  }

  return { signIn, signOut, probe, mintTicket, getMode, hasTokens: async () => Boolean((await readTokens())?.access), signInCookie, signInNative };
}
