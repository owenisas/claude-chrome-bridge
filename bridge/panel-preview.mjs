#!/usr/bin/env node
// Fixture only: serves the real side panel (tools/panel) against a fake bridge, with a
// fake `chrome` for storage, reload and the active tab. No extension, no EVO, no real tabs.
// Launch config: claude-browser-panel-fixture (port 8898).
//
//   open http://127.0.0.1:8898/?paired=1      already paired (the fixture's own key)
//   open http://127.0.0.1:8898/               shows the pairing form first
//
// Drive it from the page:  __fixture.setTab('https://news.example.test/x')  navigate the active tab
//                          __fixture.setTab('chrome://settings/')            a page the agent cannot use
// Or from outside, POST /__fixture/control with any of:
//   { waiting: [{ host, tool }] }       the agent is waiting on these sites (90 s each)
//   { earlier: [{ host }] }             requests that went unanswered
//   { grantHour: 'host' }               a temporary grant that ends in 60 minutes
//   { clear: true }                     forget every site, grant and request
//   { chatTab: true }                   show the Chat tab too (so the Browser badge is visible)
//   { newDenial: true, failActions, delayStatus, clockSkewMinutes }
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../tools/panel');
const key = 'fixture-browser-key-'.repeat(4);   // a labelled fixture key, not a real one
const PORT = Number(process.env.PANEL_PREVIEW_PORT || 8898);
const WAIT_MS = 90_000;
const TYPES = { '.js': 'text/javascript', '.css': 'text/css', '.html': 'text/html' };

const fx = {
  domains: [],
  temporary: [],        // [{ domain, until }]
  pending: [],          // [{ request_id, host, tool_type, deadline }]
  approvals: [],        // [{ request_id, host, tool_type, state, at }]
  denial: 1,
  failActions: false,
  delayStatus: 0,
  clockSkewMs: 0,
  chatTab: false,
  counts: { allowed: 0, hour: 0, refused: 0, revoked: 0 },
  calls: [],
};
const hostMatches = (host, d) => host === d || host.endsWith('.' + d);

function addRequest(host, tool = 'navigate', waiting = true) {
  const id = `fixture-${fx.denial++}`;
  const record = { request_id: id, host, tool_type: tool, state: waiting ? 'waiting' : 'not approved', at: new Date().toISOString() };
  fx.approvals.push(record);
  if (waiting) fx.pending.push({ request_id: id, host, tool_type: tool, deadline: Date.now() + WAIT_MS });
}

function live() {
  const now = Date.now();
  fx.temporary = fx.temporary.filter((t) => t.until > now);
  fx.pending = fx.pending.filter((p) => {
    if (p.deadline > now) return true;
    const record = fx.approvals.find((a) => a.request_id === p.request_id);
    if (record) record.state = 'not approved';
    return false;
  });
}

// What the panel sees as `chrome`. Tabs: the fixture owns one fake active tab.
const shim = `(() => {
  const KEY = ${JSON.stringify(key)};
  const store = sessionStorage;
  if (location.search.includes('paired')) store.setItem('ccb.browserToken', KEY);
  const on = { activated: [], updated: [], focus: [] };
  const url = () => (store.getItem('fixture.tab') ?? 'https://news.example.test/article');
  globalThis.chrome = {
    storage: { local: {
      get: async (k) => ({ [k]: store.getItem(k) }),
      set: async (o) => Object.entries(o).forEach(([k, v]) => store.setItem(k, v)),
      remove: async (k) => store.removeItem(k),
    } },
    runtime: { reload: () => location.reload() },
    tabs: {
      query: async () => (url() ? [{ id: 1, active: true, url: url() }] : []),
      onActivated: { addListener: (fn) => on.activated.push(fn) },
      onUpdated: { addListener: (fn) => on.updated.push(fn) },
    },
    windows: { onFocusChanged: { addListener: (fn) => on.focus.push(fn) } },
  };
  globalThis.__fixture = {
    setTab(next) { store.setItem('fixture.tab', next); on.updated.forEach((fn) => fn(1, { url: next }, { id: 1, active: true, url: next })); },
    switchTab(next) { store.setItem('fixture.tab', next); on.activated.forEach((fn) => fn({ tabId: 1, windowId: 1 })); },
    control: (body) => fetch('/__fixture/control', { method: 'POST', body: JSON.stringify(body) }).then((r) => r.json()),
    state: () => fetch('/__fixture/status').then((r) => r.json()),
  };
})();`;

function serveStatic(pathname, res) {
  const target = path.normalize(path.join(root, decodeURIComponent(pathname)));
  const ext = path.extname(target);
  const inside = target.startsWith(root + path.sep) && !target.split(path.sep).some((part) => part.startsWith('.'));
  if (!inside || !TYPES[ext] || target.endsWith('.test.mjs') || !fs.existsSync(target) || !fs.statSync(target).isFile()) return false;
  res.writeHead(200, { 'content-type': TYPES[ext] });
  res.end(fs.readFileSync(target));
  return true;
}

http.createServer(async (req, res) => {
  const origin = `http://${req.headers.host}`;
  const url = new URL(req.url, origin);
  const json = (code, value) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(value)); };
  const readBody = async () => { let raw = ''; for await (const chunk of req) raw += chunk; return raw ? JSON.parse(raw) : {}; };

  if (url.pathname === '/') {
    const html = fs.readFileSync(path.join(root, 'remote-panel.html'), 'utf8')
      .replace('<!--CCB_STYLES-->', '<script src="/preview-shim.js"></script>')
      .replace(/<main id="view-browser"[^>]*>/, (open) => `${open}<p class="quiet" id="fixture-note">Preview fixture. Not connected to a real agent or real tabs.</p>`);
    res.writeHead(200, { 'content-type': 'text/html' });
    return res.end(html);
  }
  if (url.pathname === '/preview-shim.js') { res.writeHead(200, { 'content-type': 'text/javascript' }); return res.end(shim); }
  if (url.pathname === '/remote-config.json') return json(200, { api: origin, profile: 'mei', dashboard: fx.chatTab ? origin : null });
  if (url.pathname === '/__fixture/status') {
    live();
    return json(200, { ...fx.counts, domains: fx.domains, temporary: fx.temporary, pending: fx.pending.map((p) => p.host), denial: fx.denial, calls: fx.calls });
  }
  if (url.pathname === '/__fixture/control' && req.method === 'POST') {
    const change = await readBody();
    if (change.clear) Object.assign(fx, { domains: [], temporary: [], pending: [], approvals: [], calls: [], counts: { allowed: 0, hour: 0, refused: 0, revoked: 0 } });
    if (change.newDenial) addRequest('example.test', 'navigate', false);
    for (const w of change.waiting || []) addRequest(w.host, w.tool, true);
    for (const e of change.earlier || []) addRequest(e.host, e.tool, false);
    if (typeof change.grantHour === 'string') fx.temporary.push({ domain: change.grantHour, until: Date.now() + 60 * 60000 });
    if (Array.isArray(change.domains)) fx.domains = change.domains;
    if (typeof change.failActions === 'boolean') fx.failActions = change.failActions;
    if (typeof change.chatTab === 'boolean') fx.chatTab = change.chatTab;
    if (typeof change.delayStatus === 'number') fx.delayStatus = Math.min(2000, Math.max(0, change.delayStatus));
    if (typeof change.clockSkewMinutes === 'number') fx.clockSkewMs = change.clockSkewMinutes * 60000;
    return json(200, { ok: true });
  }
  if (url.pathname === '/favicon.ico') { res.writeHead(204); return res.end(); }
  if (req.method === 'GET' && !url.pathname.startsWith('/__') && serveStatic(url.pathname, res)) return;

  if (req.method === 'GET' && url.pathname !== '/status') return json(404, { error: 'not found' });
  if (req.headers.authorization !== `Bearer ${key}`) return json(401, { error: 'fixture key rejected' });
  if (url.pathname === '/status') {
    const reply = () => {
      live();
      json(200, {
        profile: 'mei', extensions: [{ device_id: 'fixture-browser' }], server_time: Date.now() + fx.clockSkewMs,
        allow: { domains: fx.domains, allowAll: false, temporary: fx.temporary },
        approvals: fx.approvals.slice(-20),
        pending_approvals: fx.pending.map((p) => ({
          request_id: p.request_id, host: p.host, tool_type: p.tool_type, device_id: 'fixture-browser', expires_in_ms: Math.max(0, p.deadline - Date.now()),
        })),
      });
    };
    if (fx.delayStatus) setTimeout(reply, fx.delayStatus);
    else reply();
    return;
  }
  if (req.method === 'POST' && ['/allow', '/deny', '/refuse'].includes(url.pathname)) {
    if (fx.failActions) return json(500, { error: 'Fixture action failed. Try again.' });
    const { domain, minutes } = await readBody();
    fx.calls.push({ route: url.pathname, domain, ...(minutes === undefined ? {} : { minutes }) });
    if (url.pathname === '/allow') {
      if (minutes !== undefined && (!Number.isInteger(minutes) || minutes < 1 || minutes > 1440)) return json(400, { error: 'minutes must be a whole number from 1 to 1440' });
      if (minutes === undefined) { fx.domains = [...new Set([...fx.domains, domain])]; fx.temporary = fx.temporary.filter((t) => !hostMatches(t.domain, domain)); fx.counts.allowed++; }
      else { fx.temporary = [...fx.temporary.filter((t) => t.domain !== domain), { domain, until: Date.now() + minutes * 60000 }]; fx.counts.hour++; }
      fx.pending = fx.pending.filter((p) => !hostMatches(p.host, domain));
      for (const a of fx.approvals) if (hostMatches(a.host, domain)) a.state = 'approved';
    } else if (url.pathname === '/refuse') {
      fx.pending = fx.pending.filter((p) => !hostMatches(p.host, domain));
      fx.approvals = fx.approvals.filter((a) => !hostMatches(a.host, domain));
      fx.counts.refused++;
    } else {
      fx.domains = fx.domains.filter((d) => d !== domain);
      fx.temporary = fx.temporary.filter((t) => t.domain !== domain);
      fx.counts.revoked++;
    }
    return json(200, { ok: true });
  }
  json(404, { error: 'not found' });
}).listen(PORT, '127.0.0.1', () => console.log(`Browser panel fixture: http://127.0.0.1:${PORT}/?paired=1 (no live gateway)`));
