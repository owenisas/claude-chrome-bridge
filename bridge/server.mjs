#!/usr/bin/env node
/**
 * Claude Chrome Bridge — local replacement for Anthropic's hosted relay.
 *
 * The patched Claude in Chrome extension (localBridge mode) connects to
 * ws://127.0.0.1:8765/chrome/dev_user_local instead of
 * wss://bridge.claudeusercontent.com. This server answers the same protocol
 * the relay does (paired / peer_connected / tool_call / tool_result) and
 * exposes a loopback HTTP API for local callers (CLI, OpenCode).
 *
 * Remote builds use --bridge-ws / --bridge-http. Non-loopback listeners require
 * separate controller and browser keys, plus TLS (or an explicit insecure-LAN
 * opt-in). Browser keys are entered in the extension, never baked into builds.
 *
 * Permission boundary: the account login is replaced by a local allowlist at
 * ~/.claude-chrome-bridge/allow.json. The extension forwards per-site
 * permission prompts here (permission_request) and this server answers them:
 * allow when the page host matches the allowlist, deny otherwise. Denials are
 * recorded and surfaced via GET /approvals so the operator can decide. A site can
 * also be allowed for a limited time (POST /allow with `minutes`); those grants sit
 * under `temporary` in allow.json and are checked against the clock on every decision.
 *
 * Loopback by default. No Anthropic servers involved.
 */
import { securityConfig, equalSecret, httpRole, safeOrigin, makeServer } from './auth.mjs';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { WebSocketServer } from 'ws';
import { awaitBareAsyncIife, loadFindConfig, runBatch, runFind, runWaitFor } from './local-tools.mjs';
import { chat } from './chat.mjs';
import { profileFor, profileLabel, profileMatches } from './profiles.mjs';
import { fileURLToPath, domainToASCII } from 'node:url';
import { isIP } from 'node:net';

// The panel's agent turns attach this bridge's own MCP server.
const CHAT_MCP = path.join(path.dirname(fileURLToPath(import.meta.url)), 'mcp.mjs');

const STATE_DIR = process.env.CCB_STATE_DIR || path.join(os.homedir(), '.claude-chrome-bridge');
const ALLOW_FILE = path.join(STATE_DIR, 'allow.json');
const LOG_FILE = path.join(STATE_DIR, 'bridge.log');
const WS_PORT = Number(process.env.CCB_WS_PORT || 8765);
const HTTP_PORT = Number(process.env.CCB_HTTP_PORT || 8766);
const WS_HOSTS = (process.env.CCB_WS_HOST || '127.0.0.1,::1').split(',').map((s) => s.trim()).filter(Boolean);
const HTTP_HOSTS = (process.env.CCB_HTTP_HOST || '127.0.0.1').split(',').map((s) => s.trim()).filter(Boolean);
if (!WS_HOSTS.length || !HTTP_HOSTS.length) throw new Error('Listener hosts must not be empty');
const SECURITY = securityConfig(process.env, [...WS_HOSTS, ...HTTP_HOSTS]);
const PROFILE = process.env.CCB_PROFILE || 'local';
const TOOL_TIMEOUT_MS = 120000;
const DEFAULT_SESSION = { sessionId: 'claude-chrome-bridge', displayName: 'Claude (local bridge)' };

fs.mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 });

function log(...args) {
  const line = `[${new Date().toISOString()}] ${args.join(' ')}`;
  console.log(line);
  try { fs.appendFileSync(LOG_FILE, line + '\n', { mode: 0o600 }); } catch {}
}

// allow.json keeps `domains` (the permanent sites) and `allowAll` exactly as older
// builds wrote them, so older bridges, deploy/evo-install.py and verify-deployment
// still read it. Time-limited grants live beside them under `temporary`:
// [{domain, until}], `until` in ms since the epoch. An older bridge ignores that key,
// so a temporary grant is simply not honoured there (it fails closed). The key is left
// out when empty, which keeps the file byte-for-byte the old shape.
const MAX_GRANT_MINUTES = 1440;
// How long one "minute" of a temporary grant lasts. Tests may shorten it so expiry can
// be exercised in seconds; the clamp means it can never make a grant last longer.
const MINUTE_MS = Math.min(60000, Math.max(1, Number(process.env.CCB_TEST_MINUTE_MS) || 60000));

function cleanTemporary(list) {
  if (!Array.isArray(list)) return [];
  const byDomain = new Map();
  for (const item of list) {
    const domain = validDomain(item?.domain);
    const until = item?.until;
    if (!domain || typeof until !== 'number' || !Number.isFinite(until) || until <= 0) continue;
    if (!byDomain.has(domain) || byDomain.get(domain) < until) byDomain.set(domain, until);
  }
  return [...byDomain].map(([domain, until]) => ({ domain, until }));
}

function loadAllow() {
  try {
    const cfg = JSON.parse(fs.readFileSync(ALLOW_FILE, 'utf8'));
    return {
      domains: Array.isArray(cfg.domains) ? cfg.domains : [],
      allowAll: cfg.allowAll === true,
      temporary: cleanTemporary(cfg.temporary),
    };
  } catch {
    return { domains: [], allowAll: false, temporary: [] };
  }
}

// Write to a temporary file and rename, so a crash cannot leave a half-written
// allow.json (which would read back as "nothing allowed" and lose every grant).
function saveAllow(cfg) {
  const out = { domains: cfg.domains, allowAll: cfg.allowAll === true };
  if (cfg.temporary?.length) out.temporary = cfg.temporary;
  const tmp = `${ALLOW_FILE}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(out, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, ALLOW_FILE);
}

// The allowlist as of right now. Called for every permission decision and every
// /status, so expiry never depends on a timer: a grant that ended a moment ago is
// gone here and is dropped from the file.
function currentAllow() {
  const cfg = loadAllow();
  const now = Date.now();
  const live = cfg.temporary.filter((t) => t.until > now);
  if (live.length !== cfg.temporary.length) {
    for (const t of cfg.temporary) if (t.until <= now) log('allowlist expire', t.domain);
    cfg.temporary = live;
    try { saveAllow(cfg); } catch (err) { log('allowlist prune failed', err.code || 'error'); }
  }
  return cfg;
}

function hostOf(url) {
  try { return new URL(url).hostname; } catch { return ''; }
}

function validDomain(value) {
  if (typeof value !== 'string') return '';
  const input = value.trim().toLowerCase();
  if (/^\[[0-9a-f:]+\]$/.test(input) && isIP(input.slice(1, -1)) === 6) return input;
  if (!input || /[\s/:@\\\\]/.test(input)) return '';
  const domain = domainToASCII(input);
  if (!domain || domain.length > 253) return '';
  return domain.split('.').every((label) => label.length <= 63 && /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label)) ? domain : '';
}

// A grant also covers every subdomain, so a bare top-level name ("com") or a public suffix / hosting
// platform ("co.uk", "github.io") would hand over thousands of unrelated sites on one click. Refuse those;
// the person allows the specific site ("someone.github.io") instead.
const SHARED_SUFFIXES = new Set([
  'co.uk', 'org.uk', 'ac.uk', 'gov.uk', 'me.uk', 'com.au', 'net.au', 'org.au', 'co.jp', 'ne.jp', 'or.jp', 'co.nz', 'co.in',
  'co.kr', 'co.za', 'com.br', 'com.cn', 'com.hk', 'com.sg', 'com.tw', 'com.mx', 'com.tr', 'com.ar',
  'github.io', 'gitlab.io', 'vercel.app', 'netlify.app', 'pages.dev', 'workers.dev', 'herokuapp.com', 'appspot.com',
  'web.app', 'firebaseapp.com', 'azurewebsites.net', 'cloudfront.net', 'amazonaws.com', 'onrender.com', 'fly.dev',
  'repl.co', 'glitch.me', 'myshopify.com', 'webflow.io', 'wixsite.com', 'blogspot.com', 'weebly.com',
]);
function tooBroad(domain) {
  if (!domain || domain.startsWith('[') || isIP(domain)) return false;
  if (!domain.includes('.')) return domain !== 'localhost';
  return SHARED_SUFFIXES.has(domain);
}
const TOO_BROAD = 'That address covers many unrelated websites. Allow the specific site instead.';

function hostMatches(host, domain) {
  return host === domain || host.endsWith('.' + domain);
}

// Browser pages that hold no site data: the new-tab page and a blank tab. The
// extension asks for permission on them like any site, which only gets in the way.
function isInternalPage(url) {
  try {
    const u = new URL(url);
    if (u.protocol === 'about:') return u.href === 'about:blank';
    return ['chrome:', 'edge:'].includes(u.protocol)
      && ['newtab', 'new-tab-page'].includes(u.hostname)
      && (u.pathname === '/' || u.pathname === '');
  } catch { return false; }
}

function isAllowed(url) {
  if (isInternalPage(url)) return true;
  const cfg = currentAllow();
  if (cfg.allowAll) return true;
  const host = hostOf(url);
  if (!host) return false;
  return cfg.domains.some((d) => hostMatches(host, d))
    || cfg.temporary.some((t) => hostMatches(host, t.domain));
}

// ---------------------------------------------------------------- state
// Several extensions can be connected at once (the forked build in a daily
// profile plus the launch.mjs browser). Each socket is its own peer; every
// reply goes back on the socket that asked, and tool calls name their target.
const peers = new Map();     // ws -> {info, connectedAt}
const pending = new Map();   // tool_use_id -> {resolve, reject, timer, tool, args, ws}
const approvals = [];        // denied permission requests (recent, capped)
const APPROVALS_MAX = 100;

// The extension waits for a permission_response with no timeout of its own, so a
// request for an unapproved site can be held while the user clicks Allow in the
// panel; the agent's call then continues without a retry. 0 turns holding off
// (immediate denial, the original behaviour).
const APPROVAL_WAIT_MS = Math.max(0, Number(process.env.CCB_APPROVAL_WAIT_MS) || 0);
const HELD_MAX = 20;
const held = new Map();      // request_id -> {ws, host, tool, device, record, timer, deadline}

function settleHeld(id, allowed, why) {
  const h = held.get(id);
  if (!h) return false;
  held.delete(id);
  clearTimeout(h.timer);
  h.record.state = allowed ? 'approved' : 'not approved';
  send(h.ws, { type: 'permission_response', request_id: id, allowed });
  log(`permission ${allowed ? 'ALLOW' : 'DENY'}`, h.tool || '?', h.host, h.device || '?', why);
  return true;
}

function settleHeldForHost(domain, allowed, why) {
  for (const [id, h] of [...held]) if (hostMatches(h.host, domain)) settleHeld(id, allowed, why);
}

function holdPermission(ws, msg, record, device) {
  const id = msg.request_id;
  const timer = setTimeout(() => settleHeld(id, false, 'no answer in time'), APPROVAL_WAIT_MS);
  held.set(id, { ws, host: record.host, tool: msg.tool_type, device, record, timer, deadline: Date.now() + APPROVAL_WAIT_MS });
  record.state = 'waiting';
  // the tool call that asked is now waiting for a person, so give it that long extra
  const call = pending.get(msg.tool_use_id);
  if (call && call.ws === ws && (call.extensions = (call.extensions || 0) + 1) <= 3) {
    clearTimeout(call.timer);
    call.timeoutMs += APPROVAL_WAIT_MS;
    call.timer = setTimeout(() => {
      pending.delete(msg.tool_use_id);
      call.reject(new Error(`tool timeout after ${call.timeoutMs}ms`));
    }, call.timeoutMs);
  }
  log('permission HOLD', msg.tool_type || '?', record.host, device || '?');
}

function send(ws, obj) {
  if (ws && ws.readyState === 1) {
    ws.send(JSON.stringify(obj));
    return true;
  }
  return false;
}

function rejectPendingFor(ws, reason) {
  for (const [id, p] of pending) {
    if (p.ws !== ws) continue;
    clearTimeout(p.timer);
    p.reject(new Error(reason));
    pending.delete(id);
  }
}

function peerInfo(p) {
  const profile = profileFor(p.info.device_id);
  return {
    device_id: p.info.device_id,
    display_name: p.info.display_name,
    profile,
    label: p.info.display_name || profileLabel(profile) || null,
    dev_user_id: p.info.dev_user_id,
    extension_version: p.info.extension_version,
    os_platform: p.info.os_platform,
    connected_at: new Date(p.connectedAt).toISOString(),
  };
}

// oldest first, so the last entry is the most recent connection
function peerList() {
  return [...peers.values()].sort((a, b) => a.connectedAt - b.connectedAt).map(peerInfo);
}

// Never guess between browsers: with more than one connected, the caller must
// say which, or an agent could end up acting in someone's daily profile. A
// browser is named by device_id (or a prefix of it) or by its profile:
// "parafield.ai", "Profile 32" or "Chrome/parafield.ai".
function pickPeer(device) {
  const all = [...peers.entries()];
  if (!all.length) throw new Error('extension not connected');
  if (device) {
    const exact = all.filter(([, p]) => p.info.device_id === device);
    const byPrefix = all.filter(([, p]) => String(p.info.device_id).startsWith(device));
    const byProfile = all.filter(([, p]) => profileMatches(profileFor(p.info.device_id), device));
    const hits = exact.length ? exact : byPrefix.length ? byPrefix : byProfile;
    if (hits.length === 1) return hits[0][0];
    throw new Error(hits.length
      ? `"${device}" matches ${hits.length} browsers; use more of a device_id`
      : `no connected browser with device_id or profile "${device}"`);
  }
  if (all.length === 1) return all[0][0];
  const ids = all.map(([, p]) => `${p.info.device_id} (${p.info.display_name || profileLabel(profileFor(p.info.device_id)) || 'unknown profile'})`).join(', ');
  throw new Error(`${all.length} browsers connected: ${ids}. Pick one with device_id or a profile name`);
}

// ---------------------------------------------------------------- extension protocol
function handleExtMessage(ws, raw) {
  let msg;
  try { msg = JSON.parse(raw.toString()); } catch { return; }
  switch (msg.type) {
    case 'connect': {
      if (SECURITY.browserToken && !equalSecret(msg.auth_token, SECURITY.browserToken)) {
        ws.close(1008, 'Invalid browser pairing key');
        return;
      }
      if (typeof msg.device_id !== 'string' || !msg.device_id || msg.device_id.length > 256) {
        ws.close(1008, 'Invalid device id');
        return;
      }
      // a reconnect can arrive before the old socket's close; drop the stale one
      for (const [other, p] of peers) {
        if (other !== ws && p.info.device_id === msg.device_id) other.terminate();
      }
      const { auth_token, oauth_token, ...info } = msg;
      peers.set(ws, { info, connectedAt: Date.now() });
      log('extension connect', JSON.stringify({
        client_type: msg.client_type,
        profile: profileLabel(profileFor(msg.device_id)),
        device_id: msg.device_id,
        dev_user_id: msg.dev_user_id,
        extension_version: msg.extension_version,
        os_platform: msg.os_platform,
        display_name: msg.display_name,
      }));
      send(ws, { type: 'paired', scoped_peer_disconnect: true });
      send(ws, { type: 'peer_connected' });
      break;
    }
    case 'ping':
      send(ws, { type: 'pong' });
      break;
    case 'pong':
      break;
    case 'waiting':
      log('extension waiting (no peer)');
      break;
    case 'peer_disconnected':
      log('peer_disconnected from extension', JSON.stringify({ connection_id: msg.connection_id, mcp_peer_count: msg.mcp_peer_count }));
      break;
    case 'tool_result': {
      const p = pending.get(msg.tool_use_id);
      if (!p || p.ws !== ws) { log('tool_result from wrong peer or unknown id'); break; }
      pending.delete(msg.tool_use_id);
      clearTimeout(p.timer);
      p.resolve(msg);
      break;
    }
    case 'permission_request': {
      const device = peers.get(ws)?.info.device_id;
      const host = hostOf(msg.url);
      if (isAllowed(msg.url)) {
        send(ws, { type: 'permission_response', request_id: msg.request_id, allowed: true });
        log('permission ALLOW', msg.tool_type || '?', host || msg.url || '?', device || '?');
        break;
      }
      if (tooBroad(host)) {
        // never put a one-click grant for a whole suffix in front of the person
        send(ws, { type: 'permission_response', request_id: msg.request_id, allowed: false });
        log('permission DENY (too broad)', msg.tool_type || '?', host, device || '?');
        break;
      }
      const record = {
        at: new Date().toISOString(),
        device_id: device,
        request_id: msg.request_id,
        tool_use_id: msg.tool_use_id,
        tool_type: msg.tool_type,
        url: msg.url,
        host,
        action_data: msg.action_data,
      };
      approvals.push(record);
      if (approvals.length > APPROVALS_MAX) approvals.shift();
      if (APPROVAL_WAIT_MS > 0 && host && typeof msg.request_id === 'string' && !held.has(msg.request_id) && held.size < HELD_MAX) {
        holdPermission(ws, msg, record, device);
      } else {
        send(ws, { type: 'permission_response', request_id: msg.request_id, allowed: false });
        log('permission DENY', msg.tool_type || '?', host || msg.url || '?', device || '?');
      }
      break;
    }
    case 'error':
      log('extension error frame', JSON.stringify(msg));
      break;
    default:
      log('unhandled extension frame', msg.type);
  }
}

function listen(host) {
  const server = makeServer(SECURITY, (_req, res) => { res.writeHead(426); res.end(); });
  const wss = new WebSocketServer({ noServer: true, maxPayload: 24 << 20 });
  server.on('upgrade', (req, socket, head) => {
    if (!safeOrigin(req) || req.url !== '/chrome/dev_user_local') {
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws));
  });
  wss.on('connection', (ws) => {
    const authTimeout = setTimeout(() => ws.close(1008, 'Pairing timed out'), 5000);
    ws.on('message', (data) => {
      let message;
      try { message = JSON.parse(data.toString()); } catch { ws.close(1008, 'Invalid frame'); return; }
      if (!message || typeof message !== 'object' || Array.isArray(message)) {
        ws.close(1008, 'Invalid frame'); return;
      }
      if (!peers.has(ws) && message.type !== 'connect') {
        ws.close(1008, 'Pair before sending messages'); return;
      }
      handleExtMessage(ws, data);
      if (peers.has(ws)) clearTimeout(authTimeout);
    });
    ws.on('close', (code) => {
      clearTimeout(authTimeout);
      const p = peers.get(ws);
      for (const [id, h] of [...held]) {
        if (h.ws === ws) { clearTimeout(h.timer); held.delete(id); h.record.state = 'not approved'; }
      }
      if (p) {
        peers.delete(ws);
        log('extension disconnected', p.info.device_id, code);
        rejectPendingFor(ws, 'extension disconnected');
      }
    });
    ws.on('error', () => log('ws transport error'));
  });
  server.on('error', (err) => {
    if (host === '::1' && ['EAFNOSUPPORT', 'EADDRNOTAVAIL'].includes(err.code)) {
      log('IPv6 loopback unavailable');
    } else { log('ws listener failed', err.code); process.exit(1); }
  });
  server.listen(WS_PORT, host, () => log(`bridge listening ${SECURITY.tls ? 'wss' : 'ws'}://${host}:${WS_PORT}`));
  return wss;
}
for (const host of WS_HOSTS) listen(host);

// ---------------------------------------------------------------- tool calls
// sessionScope ({sessionId, displayName}) puts the call in a per-session tab
// group: the extension adds an inactive tab to the last-focused window instead
// of opening a focused window, so it works in the background.
function runTool(tool, args = {}, timeoutMs = TOOL_TIMEOUT_MS, device, sessionScope) {
  let ws;
  try { ws = pickPeer(device); } catch (err) { return Promise.reject(err); }
  const id = crypto.randomUUID();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`tool timeout after ${timeoutMs}ms`));
    }, timeoutMs);
    pending.set(id, { resolve, reject, timer, tool, args, ws, timeoutMs });
    const ok = send(ws, {
      type: 'tool_call',
      tool_use_id: id,
      tool,
      args,
      client_type: 'desktop',
      handle_permission_prompts: true,
      supports_tool_result_notices: true,
      supports_tool_result_error_code: true,
      ...(sessionScope && { session_scope: sessionScope }),
    });
    if (!ok) {
      clearTimeout(timer);
      pending.delete(id);
      reject(new Error('extension socket not open'));
    }
  });
}

// find and browser_batch can't work inside the extension in local mode (no
// inference client; an empty grant store), so the bridge runs them itself on
// top of the other tools. wait_for is the bridge's own: it polls the page with
// javascript_tool. Everything else goes straight to the extension.
function dispatch(tool, args, timeoutMs, device, sessionScope) {
  const extension = (t, a) => runTool(t, a, timeoutMs, device, sessionScope);
  if (tool === 'find') return runFind(extension, args, loadFindConfig(STATE_DIR), log);
  if (tool === 'wait_for') return runWaitFor(extension, args);
  if (tool === 'javascript_tool' && typeof args.text === 'string') args = { ...args, text: awaitBareAsyncIife(args.text) };
  if (tool === 'browser_batch') {
    log('browser_batch', `${Array.isArray(args.actions) ? args.actions.length : 0} actions, run by the bridge`);
    return runBatch((t, a) => dispatch(t, a, timeoutMs, device, sessionScope), args.actions);
  }
  return extension(tool, args);
}

// ---------------------------------------------------------------- HTTP API
function readBody(req, limit = 1 << 20) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(new Error('body too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function json(res, code, obj) {
  const body = JSON.stringify(obj, null, 2);
  res.writeHead(code, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) });
  res.end(body);
}

async function handleHttp(req, res) {
  try {
    const url = new URL(req.url, `http://127.0.0.1:${HTTP_PORT}`);
    const role = httpRole(req, SECURITY);
    if (!role) return json(res, 401, { error: 'Authentication required' });
    const browserRoutes = new Set(['GET /status', 'GET /approvals', 'POST /allow', 'POST /deny', 'POST /refuse']);
    if (role === 'browser' && !browserRoutes.has(`${req.method} ${url.pathname}`)) {
      return json(res, 403, { error: 'Use your Hermes chat; browser pairing keys cannot drive tools or start agents' });
    }
    // Every caller sends JSON; rejecting anything else closes the no-preflight
    // text/plain POST a visited web page could aim at this API (CSRF).
    if (req.method === 'POST' && (req.headers['content-type'] || '').split(';')[0].trim().toLowerCase() !== 'application/json') {
      return json(res, 415, { error: 'content-type must be application/json' });
    }
    if (req.method === 'GET' && url.pathname === '/status') {
      const list = peerList();
      return json(res, 200, {
        // `extension` is the most recent connection, kept for older callers;
        // `extensions` is every connected browser
        extension: list.length ? { connected: true, ...list[list.length - 1] } : { connected: false },
        extensions: list,
        profile: PROFILE,
        pending_tool_calls: pending.size,
        approvals: approvals.slice(-20),
        pending_approvals: [...held.values()].map((h) => ({
          request_id: h.record.request_id,
          host: h.host,
          tool_type: h.tool,
          device_id: h.device,
          expires_in_ms: Math.max(0, h.deadline - Date.now()),
        })),
        // `domains` is the permanent list, as before; `temporary` is the grants that
        // have not run out yet. `server_time` lets the panel show "until 17:42" on the
        // person's own clock even if the two computers' clocks differ.
        allow: currentAllow(),
        server_time: Date.now(),
      });
    }
    if (req.method === 'GET' && url.pathname === '/approvals') {
      return json(res, 200, { approvals });
    }
    if (req.method === 'POST' && url.pathname === '/allow') {
      const body = JSON.parse(await readBody(req) || '{}');
      const domain = validDomain(body.domain);
      if (!domain) return json(res, 400, { error: 'valid domain required' });
      if (tooBroad(domain)) return json(res, 400, { error: TOO_BROAD });
      // `minutes` is optional: left out means for good, a whole number from 1 to 1440
      // means that long. Anything else is refused rather than guessed at.
      const timed = body.minutes !== undefined;
      if (timed && (!Number.isInteger(body.minutes) || body.minutes < 1 || body.minutes > MAX_GRANT_MINUTES)) {
        return json(res, 400, { error: `minutes must be a whole number from 1 to ${MAX_GRANT_MINUTES}` });
      }
      const cfg = currentAllow();
      if (!timed) {
        if (!cfg.domains.includes(domain)) cfg.domains.push(domain);
        // a permanent allow supersedes any time-limited one it covers
        cfg.temporary = cfg.temporary.filter((t) => !hostMatches(t.domain, domain));
        log('allowlist add', domain, `via ${role}`);
      } else if (cfg.domains.some((d) => hostMatches(domain, d))) {
        // already allowed for good: a one-hour grant must not shadow or shorten that
        log('allowlist add (kept permanent)', domain, `via ${role}`);
      } else {
        const until = Date.now() + body.minutes * MINUTE_MS;
        cfg.temporary = [...cfg.temporary.filter((t) => t.domain !== domain), { domain, until }];
        log('allowlist add (temporary)', domain, `${body.minutes} min`, `via ${role}`);
      }
      saveAllow(cfg);
      settleHeldForHost(domain, true, timed ? 'approved by user for a while' : 'approved by user');
      return json(res, 200, { ok: true, allow: currentAllow() });
    }
    if (req.method === 'POST' && url.pathname === '/refuse') {
      // "Not now": answer the waiting requests for this host with no, without
      // touching the allowlist
      const body = JSON.parse(await readBody(req) || '{}');
      const domain = validDomain(body.domain);
      if (!domain) return json(res, 400, { error: 'valid domain required' });
      settleHeldForHost(domain, false, 'declined by user');
      // a request the person turned down should not keep showing up in their list
      for (let i = approvals.length - 1; i >= 0; i--) if (hostMatches(approvals[i].host, domain)) approvals.splice(i, 1);
      return json(res, 200, { ok: true });
    }
    if (req.method === 'POST' && url.pathname === '/deny') {
      const body = JSON.parse(await readBody(req) || '{}');
      const domain = validDomain(body.domain);
      if (!domain) return json(res, 400, { error: 'valid domain required' });
      const cfg = currentAllow();
      cfg.domains = cfg.domains.filter((d) => d !== domain);
      cfg.temporary = cfg.temporary.filter((t) => t.domain !== domain);
      saveAllow(cfg);
      log('allowlist remove', domain, `via ${role}`);
      return json(res, 200, { ok: true, allow: cfg });
    }
    if (req.method === 'POST' && url.pathname === '/tool') {
      // file_upload carries base64 file bodies (up to 10 MB of files)
      const body = JSON.parse(await readBody(req, 24 << 20) || '{}');
      if (!body.tool) return json(res, 400, { error: 'tool required' });
      // Without a session the extension opens a new focused window per tab
      // group, and Chrome keeps a saved "Claude (MCP)" chip for every group it
      // ever made. So a call that names no session gets the bridge's default
      // one; `session_scope: false` asks for the old window behaviour.
      const scope = body.session_scope === undefined ? DEFAULT_SESSION : body.session_scope;
      if (scope !== false && (typeof scope?.sessionId !== 'string' || !scope.sessionId)) {
        return json(res, 400, { error: 'session_scope needs a string sessionId (or false for a new window)' });
      }
      const sessionScope = scope && { sessionId: scope.sessionId, displayName: String(scope.displayName || 'Claude (local bridge)') };
      try {
        const result = await dispatch(body.tool, body.args || {}, body.timeout_ms || TOOL_TIMEOUT_MS, body.device_id, sessionScope);
        return json(res, 200, { ok: !result.is_error && !result.error, result });
      } catch (err) {
        return json(res, 200, { ok: false, error: err.message });
      }
    }
    if (req.method === 'POST' && url.pathname === '/chat') {
      if (PROFILE !== 'local') return json(res, 409, { error: 'This browser is linked to Hermes. Chat in Hermes, not a separate Claude agent.' });
      // One headless agent turn for the local side panel. See bridge/chat.mjs —
      // the model gets this bridge's browser tools and nothing else, and every
      // tool call still has to pass the allowlist.
      const body = JSON.parse(await readBody(req) || '{}');
      if (typeof body.message !== 'string' || !body.message.trim()) {
        return json(res, 400, { error: 'message required' });
      }
      const turn = await chat(CHAT_MCP, STATE_DIR, {
        message: body.message,
        session_id: body.session_id,
        model: body.model,
        device_id: body.device_id,
      });
      log('chat turn', `${body.session_id ? 'resume' : 'new'} ${turn.ms}ms`, `${turn.tools.length} tool call(s)`, body.device_id ? `device ${String(body.device_id).slice(0, 8)}` : 'no device', turn.error ? `ERROR ${turn.error}` : 'ok');
      return json(res, 200, { ok: !turn.error, ...turn });
    }
    json(res, 404, { error: 'not found' });
  } catch (err) {
    json(res, 500, { error: err.message });
  }
}
for (const host of HTTP_HOSTS) {
  const server = makeServer(SECURITY, handleHttp);
  server.on('error', (err) => { log('http listener failed', err.code); process.exit(1); });
  server.listen(HTTP_PORT, host, () => log(`api listening ${SECURITY.tls ? 'https' : 'http'}://${host}:${HTTP_PORT}`));
}

process.on('SIGINT', () => { log('shutting down'); process.exit(0); });
process.on('SIGTERM', () => { log('shutting down'); process.exit(0); });
