// Site approvals, shared by the Browser view, the approval card in the Chat view and the
// toolbar notifier in the extension's service worker. It talks to the bridge (not to
// Hermes) with the browser pairing key the person entered in this browser.
//
//   import { watchApprovals, allowSite, refuseSite } from './approvals.js';
//   const stop = watchApprovals(({ connected, pending, allowed }) => { ... });
//   await allowSite('example.com');                  // for good
//   await allowSite('example.com', { minutes: 60 }); // for an hour
//   await refuseSite('example.com');                 // "Not now"
//
// State handed to watchers (the first three fields are the contract in chat/CONTRACT.md,
// the rest is additive):
//   connected  false when the bridge cannot be reached or this browser is not paired
//   pending    [{ host, toolType, expiresInMs, requestId }]  the agent is waiting on the person
//   allowed    [{ host, until }]  until = ms epoch on THIS computer's clock, null for good
//   earlier    [{ host, toolType, requestId, at }]  asked before and turned down or not answered in time
//   paired, reason ('', 'unpaired', 'rejected', 'wrong-profile', 'unreachable', 'setup',
//   'server'), message (a plain sentence), profile, browsers (how many are online)
//
// Words and rules every request card shares (Browser tab, Chat tab, notification):
//   wantsText(toolType)  -> 'Your agent wants to open a page.'  what the agent is trying to do
//   isRiskyTool(toolType) -> boolean  true when it runs a script on the page or reads its
//                           contents, network traffic or console: such a request may only be
//                           allowed for an hour, never "Always allow"
//   scopeText(toolType)  -> the one-line warning under a request (longer for a risky one)
// waitingHosts() keeps the riskiest tool of a site's waiting calls, so a card never offers
// "Always allow" while one of the calls behind it is risky.
//
// Plain ES module: no bundler, no packages. The key is read from chrome.storage.local on
// every request, sent only as an Authorization header to the configured bridge, and never
// logged or put into an error message. Everything that touches the outside world can be
// injected (fetch, storage, loadConfig, now, setInterval) so Node can test it.

export const KEY_NAME = 'ccb.browserToken';
export const POLL_MS = 5000;
const REQUEST_TIMEOUT_MS = 8000;
export const MAX_MINUTES = 1440;

export const MESSAGES = {
  unpaired: 'This browser is not paired yet. Type the key you were given in the Browser tab.',
  rejected: 'That key was not accepted. Use the key you were given, or ask for a new one.',
  wrongProfile: 'This key belongs to a different person. Ask for yours.',
  unreachable: "Cannot reach your agent's computer. Check that you are on your home Wi-Fi, then try again.",
  setup: 'Open this panel from the installed extension.',
  refused: 'That did not work. Check the site and try again.',
  forbidden: 'This pairing key cannot do that.',
  minutes: 'Choose a time from 1 minute to 24 hours.',
  noSite: 'Pick a site first.',
};

export class ApprovalError extends Error {
  constructor(message, code) {
    super(message);
    this.name = 'ApprovalError';
    this.code = code;
    // the panel shows the pairing form again for these
    this.needsPairing = code === 'rejected' || code === 'wrong-profile' || code === 'unpaired';
  }
}

// ------------------------------------------------------------------ pure helpers

export function hostMatches(host, domain) {
  return host === domain || host.endsWith('.' + domain);
}

// The site of a page address, or '' for anything the agent cannot be given: only
// http and https pages count (not chrome:, edge:, about:, file:, an extension's own pages).
export function hostOfUrl(url) {
  try {
    const u = new URL(url);
    return (u.protocol === 'http:' || u.protocol === 'https:') ? u.hostname.toLowerCase() : '';
  } catch { return ''; }
}

export function isHostAllowed(host, allowed) {
  return Boolean(host) && allowed.some((a) => hostMatches(host, a.host));
}

// What the extension can ask permission for (its `tool_type` values) and what each means.
// Reading a page's contents, its network traffic or its console, and running a script on
// it, can reach everything the person is signed in to, so those are never a permanent grant.
const WANTS = {
  navigate: 'Your agent wants to open a page.',
  read_page_content: 'Your agent wants to read what is on a page.',
  read_console_messages: 'Your agent wants to read the technical messages a page keeps.',
  read_network_requests: 'Your agent wants to see what a page sends and receives.',
  execute_javascript: 'Your agent wants to run a script on a page.',
  click: 'Your agent wants to click on a page.',
  type: 'Your agent wants to type on a page.',
  upload_image: 'Your agent wants to upload an image to a page.',
  domain_transition: 'Your agent wants to go on to this site from another one.',
  plan_approval: 'Your agent wants to check a plan with you.',
  remote_mcp: 'Your agent wants to use a connected service.',
};
const RISKY = new Set(['execute_javascript', 'read_page_content', 'read_network_requests', 'read_console_messages']);

export function wantsText(toolType) {
  return Object.hasOwn(WANTS, toolType) ? WANTS[toolType] : 'Your agent wants to use a page.';
}

export function isRiskyTool(toolType) {
  return typeof toolType === 'string' && RISKY.has(toolType);
}

export function scopeText(toolType) {
  const line = "Your agent can read this site, including pages you're signed in to.";
  // a no-break space keeps "1 hour" together when the line wraps
  return isRiskyTool(toolType) ? `${line} You can only allow this for 1\u00a0hour.` : line;
}

// One entry per waiting site. The person answers per site, so rows, the toolbar count and
// notifications all count sites, not the agent's individual calls. `toolType` is a risky
// one when any call for the site is risky; `risky` says so.
export function waitingHosts(pending) {
  const byHost = new Map();
  for (const p of pending) {
    const have = byHost.get(p.host);
    if (!have) byHost.set(p.host, { host: p.host, toolType: p.toolType, risky: isRiskyTool(p.toolType), expiresInMs: p.expiresInMs, requestIds: [p.requestId] });
    else {
      have.requestIds.push(p.requestId);
      have.expiresInMs = Math.max(have.expiresInMs, p.expiresInMs);
      if (!have.risky && isRiskyTool(p.toolType)) { have.toolType = p.toolType; have.risky = true; }
    }
  }
  return [...byHost.values()];
}

// "17:42" for a grant that ends today, "Thu 17:42" for a later day. 24-hour clock on
// purpose: it reads the same everywhere.
export function formatUntil(until, { now = Date.now(), locale, timeZone } = {}) {
  const time = new Intl.DateTimeFormat(locale, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone }).format(until);
  const day = (ms) => new Intl.DateTimeFormat('en-CA', { timeZone }).format(ms);
  if (day(until) === day(now)) return time;
  return `${new Intl.DateTimeFormat(locale, { weekday: 'short', timeZone }).format(until)} ${time}`;
}

function cleanHost(host) {
  const value = typeof host === 'string' ? host.trim().toLowerCase() : '';
  if (!value || value.length > 253 || /[\s/\\@]/.test(value)) throw new ApprovalError(MESSAGES.noSite, 'input');
  return value;
}

function cleanMinutes(minutes) {
  if (minutes === undefined) return undefined;
  if (!Number.isInteger(minutes) || minutes < 1 || minutes > MAX_MINUTES) throw new ApprovalError(MESSAGES.minutes, 'input');
  return minutes;
}

// ------------------------------------------------------------------ the module

async function defaultLoadConfig() {
  const response = await fetch(new URL('remote-config.json', import.meta.url));
  return response.json();
}

const defaultStorage = {
  get: async (key) => (globalThis.chrome?.storage?.local ? globalThis.chrome.storage.local.get(key) : {}),
};

export function createApprovals(env = {}) {
  const doFetch = env.fetch || ((...args) => globalThis.fetch(...args));
  const storage = env.storage || defaultStorage;
  const loadConfig = env.loadConfig || defaultLoadConfig;
  const now = env.now || Date.now;
  const every = env.setInterval || ((fn, ms) => setInterval(fn, ms));
  const stopEvery = env.clearInterval || ((id) => clearInterval(id));

  let configPromise;
  function getConfig() {
    configPromise ||= Promise.resolve().then(loadConfig).then((cfg) => {
      const u = new URL(cfg?.api);
      if (!['http:', 'https:'].includes(u.protocol) || typeof cfg.profile !== 'string' || !cfg.profile) throw new Error('bad config');
      return { api: cfg.api.replace(/\/+$/, ''), profile: cfg.profile };
    }).catch(() => {
      configPromise = undefined;
      throw new ApprovalError(MESSAGES.setup, 'setup');
    });
    return configPromise;
  }

  async function readKey() {
    try {
      const saved = await storage.get(KEY_NAME);
      const key = saved?.[KEY_NAME];
      return typeof key === 'string' ? key : '';
    } catch { return ''; }
  }

  async function call(route, { method = 'GET', body, key } = {}) {
    const cfg = await getConfig();
    const token = key ?? await readKey();
    if (!token) throw new ApprovalError(MESSAGES.unpaired, 'unpaired');
    let response;
    try {
      response = await doFetch(cfg.api + route, {
        method,
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch {
      // never pass the underlying error on: it can name the address and, in some
      // browsers, echo request details
      throw new ApprovalError(MESSAGES.unreachable, 'unreachable');
    }
    let data = {};
    try { data = await response.json(); } catch { /* an error page, not JSON */ }
    if (!response.ok) {
      if (response.status === 401) throw new ApprovalError(MESSAGES.rejected, 'rejected');
      if (response.status === 403) throw new ApprovalError(MESSAGES.forbidden, 'server');
      if (response.status === 400) throw new ApprovalError(MESSAGES.refused, 'server');
      throw new ApprovalError(`Your agent's computer had a problem (${response.status}). Try again.`, 'server');
    }
    return data;
  }

  const emptyState = (extra) => ({
    connected: false, paired: false, reason: '', message: '', profile: '', browsers: 0,
    pending: [], allowed: [], earlier: [], fetchedAt: now(), ...extra,
  });

  async function fetchState(key) {
    const started = now();
    const data = await call('/status', { key });
    const finished = now();
    const cfg = await getConfig();
    if (data.profile !== cfg.profile) throw new ApprovalError(MESSAGES.wrongProfile, 'wrong-profile');
    // the bridge's clock may differ from this computer's; show times on this one
    const skew = typeof data.server_time === 'number' ? (started + finished) / 2 - data.server_time : 0;
    const pending = (Array.isArray(data.pending_approvals) ? data.pending_approvals : [])
      .filter((p) => p && typeof p.host === 'string' && p.host)
      .map((p) => ({ host: p.host, toolType: p.tool_type || '', expiresInMs: Number(p.expires_in_ms) || 0, requestId: p.request_id || '' }));
    const allow = data.allow || {};
    const allowed = [
      ...(Array.isArray(allow.domains) ? allow.domains : []).filter((d) => typeof d === 'string').map((host) => ({ host, until: null })),
      ...(Array.isArray(allow.temporary) ? allow.temporary : [])
        .filter((t) => t && typeof t.domain === 'string' && Number.isFinite(t.until))
        .map((t) => ({ host: t.domain, until: t.until + skew })),
    ];
    // Requests turned down or not answered in time. A request still waiting appears in
    // `pending`; an approved one is not a request any more. Newest per site.
    const waitingIds = new Set(pending.map((p) => p.requestId));
    const latest = new Map();
    for (const a of Array.isArray(data.approvals) ? data.approvals : []) {
      if (!a || typeof a.host !== 'string' || !a.host || a.state === 'approved' || waitingIds.has(a.request_id)) continue;
      latest.set(a.host, { host: a.host, toolType: a.tool_type || '', requestId: a.request_id || '', at: a.at || '' });
    }
    return emptyState({
      connected: true, paired: true, profile: data.profile, fetchedAt: finished,
      browsers: Array.isArray(data.extensions) ? data.extensions.length : 0,
      pending, allowed, earlier: [...latest.values()],
    });
  }

  async function getState() {
    const key = await readKey();
    if (!key) return emptyState({ reason: 'unpaired', message: MESSAGES.unpaired });
    try { return await fetchState(key); } catch (e) {
      return emptyState({
        paired: true,
        reason: e instanceof ApprovalError ? e.code : 'unreachable',
        message: e instanceof ApprovalError ? e.message : MESSAGES.unreachable,
      });
    }
  }

  // ---- watching: one shared poll for every watcher in this page
  const watchers = new Set();
  let last = null;
  let timer = null;
  let inflight = null;
  let queued = null;

  function publish(state) {
    last = state;
    for (const watcher of [...watchers]) {
      try { watcher(state); } catch { /* one bad watcher must not stop the others */ }
    }
  }

  // Always starts a request that begins after this call, so an answer given a moment ago
  // is in what comes back. Calls made while one is running share a single follow-up.
  function refresh() {
    if (!inflight) {
      inflight = getState().then(publish).finally(() => { inflight = null; });
      return inflight;
    }
    queued ||= inflight.then(() => { queued = null; return refresh(); });
    return queued;
  }

  function watchApprovals(callback, { intervalMs = POLL_MS } = {}) {
    if (typeof callback !== 'function') throw new TypeError('watchApprovals needs a function');
    watchers.add(callback);
    if (last) Promise.resolve().then(() => { if (watchers.has(callback)) { try { callback(last); } catch { /* ignore */ } } });
    if (timer === null) {
      refresh();
      timer = every(() => { if (!inflight) refresh(); }, intervalMs);
    }
    return function stop() {
      watchers.delete(callback);
      if (!watchers.size && timer !== null) { stopEvery(timer); timer = null; last = null; }
    };
  }

  async function answer(route, host, extra) {
    await call(route, { method: 'POST', body: { domain: cleanHost(host), ...extra } });
    if (watchers.size) await refresh();
  }

  return {
    getConfig,
    getApprovalState: getState,
    // Check a pairing key the person has just typed, before it is saved.
    verifyKey: (candidate) => fetchState(candidate),
    watchApprovals,
    // async, so a bad host or time rejects instead of throwing
    allowSite: async (host, { minutes } = {}) => answer('/allow', host, minutes === undefined ? {} : { minutes: cleanMinutes(minutes) }),
    refuseSite: async (host) => answer('/refuse', host, {}),
    revokeSite: async (host) => answer('/deny', host, {}),
  };
}

const shared = createApprovals();
export const { getConfig, getApprovalState, verifyKey, watchApprovals, allowSite, refuseSite, revokeSite } = shared;
