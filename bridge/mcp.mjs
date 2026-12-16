#!/usr/bin/env node
/**
 * MCP server (stdio) for the Claude Chrome Bridge.
 *
 * Exposes the extension's own tool registry under the same names and argument
 * shapes, so instructions written against Claude in Chrome work unchanged.
 * Every call goes to the bridge's loopback HTTP API (POST /tool); the bridge
 * answers the extension's permission prompts from the local allowlist.
 *
 *   claude mcp add claude-chrome -- node <repo>/bridge/mcp.mjs
 *
 * Not exposed on purpose: allow/deny. Granting a host is the operator's call
 * (`node bridge/cli.mjs allow <host>`), never the agent's.
 *
 * Env:
 *   CCB_API           bridge URL (default http://127.0.0.1:8766)
 *   CCB_TOKEN_FILE    owner-only controller key file (remote bridges)
 *   CCB_SESSION_ID    stable group id (optional; otherwise one per adapter process)
 *   CCB_DEVICE        preselect a browser by device_id or profile name
 *   CCB_SESSION_NAME  title of this session's tab group
 *   CCB_UPLOAD_ROOTS  extra directories file_upload may read, ':'-separated
 *
 * stdout carries only JSON-RPC; diagnostics go to stderr.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveDevice, withProfiles } from './profiles.mjs';

import { authHeaders } from './client-auth.mjs';
const API = process.env.CCB_API || 'http://127.0.0.1:8766';
const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), 'cli.mjs');
const SERVER_INFO = { name: 'claude-chrome-bridge', version: '1.0.0' };
const PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const UPLOAD_LIMIT = 10 << 20;   // the extension's own cap
const SLOW_TOOLS = new Set(['browser_batch', 'gif_creator', 'wait_for']);

// file_upload reads only below these: the directory Claude Code started us in
// (the project) plus whatever the operator adds. The stock client applies its
// own file-read permissions here; this is the local equivalent.
const UPLOAD_ROOTS = [process.cwd(), ...(process.env.CCB_UPLOAD_ROOTS || '').split(':').filter(Boolean)]
  .map((p) => { try { return fs.realpathSync(p); } catch { return null; } })
  .filter(Boolean);

// A bridge behind a controller key serves a person who approves sites by clicking
// Allow in the extension panel; they have no CLI to run. CCB_APPROVAL_UI=panel
// forces it, anything else keeps the operator wording.
const PANEL_APPROVAL = process.env.CCB_APPROVAL_UI === 'panel'
  || Boolean(process.env.CCB_TOKEN_FILE || process.env.CCB_TOKEN);

let device = process.env.CCB_DEVICE || undefined;   // set by select_browser

// One tab group per MCP session, like the stock integration: the extension adds
// an inactive tab to the browser's last-focused window instead of opening a
// focused window, so the agent works in the background.
// The group title names the project and carries four characters of the session id, so groups of
// different sessions can be told apart (they all used to be "Claude (local bridge)"). The extension's
// janitor recognises the "CC " prefix as the bridge's own.
const SESSION_ID = process.env.CCB_SESSION_ID || crypto.randomUUID();
const projectLabel = path.basename(process.cwd()).replace(/[^\w.-]+/g, '-').slice(0, 24) || 'session';
const SESSION_SCOPE = { sessionId: SESSION_ID, displayName: process.env.CCB_SESSION_NAME || `CC ${projectLabel} ${SESSION_ID.replace(/-/g, '').slice(0, 4)}` };

// ---------------------------------------------------------------- tool registry
const tabId = { type: 'number', description: 'Tab id from tabs_context_mcp.' };
const ref = { type: 'string', description: 'Element reference from read_page or find, e.g. "ref_3".' };
const point = { type: 'array', items: { type: 'number' }, minItems: 2, maxItems: 2 };

const TOOLS = [
  {
    name: 'tabs_context_mcp',
    description: 'List the tabs in your one tab group. Call this first in every task, and again after anything that may change tabs. With createIfEmpty, creates the group (one empty tab) only when none exists; it never makes a second group. Reuse the tabs it lists before opening new ones.',
    inputSchema: { type: 'object', properties: { createIfEmpty: { type: 'boolean' } } },
  },
  {
    name: 'tabs_create_mcp',
    description: 'Open another empty tab in your tab group and return its id. Only when you need a second page open at the same time; otherwise navigate a tab you already have. Keep the group small (about three tabs).',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'tabs_close_mcp',
    description: 'Close a tab in your tab group that you opened and no longer need. Never close the last tab of the group (navigate it to chrome://newtab/ instead), and ask before closing a tab the user put there or one with unsaved work.',
    inputSchema: { type: 'object', properties: { tabId: { type: 'integer' } }, required: ['tabId'] },
  },
  {
    name: 'navigate',
    description: 'Go to a URL in a tab, or "back" / "forward" in its history. Hosts are gated by the operator\'s local allowlist.',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'URL (protocol optional), or "back" / "forward".' },
        tabId,
        force: { type: 'boolean', description: 'Navigate even if the page has a beforeunload prompt.' },
      },
      required: ['url', 'tabId'],
    },
  },
  {
    name: 'read_page',
    description: 'Accessibility-tree snapshot of the page. Interactive elements carry refs (ref_N) usable by computer, form_input, file_upload and upload_image.',
    inputSchema: {
      type: 'object',
      properties: {
        filter: { type: 'string', enum: ['interactive', 'all'], description: '"interactive" returns only elements you can act on.' },
        tabId,
        depth: { type: 'number', description: 'Maximum tree depth.' },
        ref_id: { type: 'string', description: 'Restrict the snapshot to this element\'s subtree.' },
        max_chars: { type: 'number', description: 'Truncate the output at this many characters.' },
      },
      required: ['tabId'],
    },
  },
  {
    name: 'get_page_text',
    description: 'Plain text of the page, main content first.',
    inputSchema: { type: 'object', properties: { tabId, max_chars: { type: 'number' } }, required: ['tabId'] },
  },
  {
    name: 'find',
    description: 'Find elements by a natural-language description and return their refs. The bridge asks the model configured in its find.json, or falls back to a keyword score; the last line says which.',
    inputSchema: { type: 'object', properties: { query: { type: 'string' }, tabId }, required: ['query', 'tabId'] },
  },
  {
    name: 'form_input',
    description: 'Set the value of a form element (input, textarea, select, checkbox) by ref.',
    inputSchema: {
      type: 'object',
      properties: { ref, value: { type: ['string', 'boolean', 'number'] }, tabId },
      required: ['ref', 'value', 'tabId'],
    },
  },
  {
    name: 'computer',
    description: [
      'Mouse, keyboard and screenshots in a tab. Coordinates are viewport pixels in the frame of the most recent screenshot.',
      'left_click / right_click / double_click / triple_click / hover: coordinate or ref (modifiers optional).',
      'type: text. key: text as space-separated keys, e.g. "Enter" or "cmd+a" (repeat optional).',
      'scroll: coordinate, scroll_direction, scroll_amount. scroll_to: ref.',
      'left_click_drag: start_coordinate to coordinate. zoom: region [x0, y0, x1, y1].',
      'wait: duration in seconds (max 10). screenshot: scale optional; returns an ID usable by upload_image.',
    ].join('\n'),
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['left_click', 'right_click', 'type', 'screenshot', 'wait', 'scroll', 'key', 'left_click_drag',
            'double_click', 'triple_click', 'zoom', 'scroll_to', 'hover'],
        },
        coordinate: point,
        text: { type: 'string' },
        duration: { type: 'number', minimum: 0, maximum: 10 },
        scroll_direction: { type: 'string', enum: ['up', 'down', 'left', 'right'] },
        scroll_amount: { type: 'number', minimum: 1, maximum: 10 },
        start_coordinate: point,
        region: { type: 'array', items: { type: 'number' }, minItems: 4, maxItems: 4 },
        scale: { type: 'number', minimum: 0.1, maximum: 1, description: 'screenshot and zoom only: shrink the returned image.' },
        repeat: { type: 'number', minimum: 1, maximum: 100 },
        ref,
        modifiers: { type: 'string', description: 'e.g. "shift" or "cmd+shift".' },
        tabId,
      },
      required: ['action', 'tabId'],
    },
  },
  {
    name: 'javascript_tool',
    description: 'Run JavaScript in the page and return the value of the last expression. Top-level `await` and a top-level `return` work, and the result is awaited (up to 40 s), so async work needs one call: no need to park results in a window variable. The bridge adds the `await` when the whole snippet is one `(async () => {...})()`.',
    inputSchema: {
      type: 'object',
      properties: { action: { type: 'string', description: 'Always "javascript_exec".' }, text: { type: 'string' }, tabId },
      required: ['action', 'text', 'tabId'],
    },
  },
  {
    name: 'read_console_messages',
    description: 'Console messages from a tab. Capture starts with the first call, so call once before triggering what you want to see.',
    inputSchema: {
      type: 'object',
      properties: { tabId, onlyErrors: { type: 'boolean' }, clear: { type: 'boolean' }, pattern: { type: 'string' }, limit: { type: 'number' } },
      required: ['tabId'],
    },
  },
  {
    name: 'read_network_requests',
    description: 'Network requests from a tab. Capture starts with the first call.',
    inputSchema: {
      type: 'object',
      properties: { tabId, urlPattern: { type: 'string' }, clear: { type: 'boolean' }, limit: { type: 'number' } },
      required: ['tabId'],
    },
  },
  {
    name: 'resize_window',
    description: 'Resize the browser window that holds the tab.',
    inputSchema: {
      type: 'object',
      properties: { width: { type: 'number' }, height: { type: 'number' }, tabId },
      required: ['width', 'height', 'tabId'],
    },
  },
  {
    name: 'browser_batch',
    description: 'Run several tool calls in one round trip, in order, stopping at the first error. Each item is {name, input} with input shaped exactly as for the standalone tool. The bridge runs them, each checked against the allowlist. Between steps, use wait_for (it returns as soon as the page is ready) rather than a fixed computer wait.',
    inputSchema: {
      type: 'object',
      properties: {
        actions: {
          type: 'array',
          minItems: 1,
          items: {
            type: 'object',
            properties: { name: { type: 'string' }, input: { type: 'object' } },
            required: ['name', 'input'],
          },
        },
      },
      required: ['actions'],
    },
  },
  {
    name: 'wait_for',
    description: 'Wait until the page is ready, then return at once: use instead of computer wait. All given conditions must hold. Fails on timeout (stopping a browser_batch) unless optional is true.',
    inputSchema: {
      type: 'object',
      properties: {
        tabId,
        selector: { type: 'string', description: 'CSS selector; open shadow roots are searched too.' },
        visible: { type: 'boolean', description: 'With selector: the element must also be laid out (not display:none).' },
        text: { type: 'string', description: 'Substring of the page text.' },
        url: { type: 'string', description: 'Substring of location.href.' },
        js: { type: 'string', description: 'JavaScript expression; met when truthy. Promises are awaited.' },
        gone: { type: 'boolean', description: 'Wait for the selector or text to disappear instead.' },
        timeout: { type: 'number', description: 'Seconds, default 15, max 120.' },
        interval: { type: 'number', description: 'Poll interval in ms, default 300.' },
        optional: { type: 'boolean', description: 'On timeout, report and continue instead of failing.' },
      },
      required: ['tabId'],
    },
  },
  {
    name: 'upload_image',
    description: 'Upload a screenshot taken with computer (by its ID) to a file input (ref) or a drop target (coordinate). Screenshot IDs expire after a few minutes.',
    inputSchema: {
      type: 'object',
      properties: { imageId: { type: 'string' }, ref, coordinate: { type: 'array', items: { type: 'number' } }, tabId, filename: { type: 'string' } },
      required: ['imageId', 'tabId'],
    },
  },
  {
    name: 'file_upload',
    description: 'Put local files into a file input by ref, without opening the native picker. Pass absolute paths inside the project directory (or CCB_UPLOAD_ROOTS); 10 MB total.',
    inputSchema: {
      type: 'object',
      properties: { paths: { type: 'array', items: { type: 'string' } }, ref, tabId },
      required: ['ref', 'tabId'],
    },
  },
  {
    name: 'gif_creator',
    description: 'Record the tab\'s actions as an animated GIF: start_recording, stop_recording, export, clear.',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['start_recording', 'stop_recording', 'export', 'clear'] },
        tabId,
        coordinate: { type: 'array', items: { type: 'number' } },
        download: { type: 'boolean' },
        filename: { type: 'string' },
        options: {
          type: 'object',
          properties: {
            showClickIndicators: { type: 'boolean' },
            showDragPaths: { type: 'boolean' },
            showActionLabels: { type: 'boolean' },
            showProgressBar: { type: 'boolean' },
            showWatermark: { type: 'boolean' },
            quality: { type: 'number' },
          },
        },
      },
      required: ['action', 'tabId'],
    },
  },
  {
    name: 'tab_groups',
    description: 'List and clean up the tab groups the bridge has made in the browser (the extension\'s janitor). action "list" shows each group with how long it has been idle and what a sweep would do; "sweep" shows what would be closed, and closes it only with apply: true; "close" closes one group by groupId; "config" shows or changes the limits (set: {finishedTtlMs, idleTtlMs, intervalMin, enabled}); "log" shows what was closed. Only the bridge\'s own groups are ever touched, never a group that is working, waiting for the person, pinned, audible or in view. allBrowsers: true runs it on every connected browser.',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'sweep', 'close', 'config', 'log'], description: 'Default list.' },
        apply: { type: 'boolean', description: 'sweep only: actually close what the sweep selects. Default false (dry run).' },
        groupId: { type: 'number', description: 'close only: the group id from list.' },
        all: { type: 'boolean', description: 'list only: also show groups that are not the bridge\'s (read only).' },
        set: { type: 'object', description: 'config only: new limits.' },
        limit: { type: 'number', description: 'log only: how many entries.' },
        allBrowsers: { type: 'boolean', description: 'Run on every connected browser instead of the selected one.' },
      },
    },
  },
  {
    name: 'list_connected_browsers',
    description: 'List the browsers connected to the bridge, with deviceId and which one this session uses. When more than one is connected, ask the user which to use, then call select_browser.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'select_browser',
    description: 'Send this session\'s tool calls to one connected browser: a deviceId from list_connected_browsers, or its profile name.',
    inputSchema: { type: 'object', properties: { deviceId: { type: 'string', description: 'deviceId, or a profile name such as "parafield.ai" or "Profile 32".' } }, required: ['deviceId'] },
  },
];

const EXTENSION_TOOLS = new Set(TOOLS.map((t) => t.name).filter((n) => !['list_connected_browsers', 'select_browser'].includes(n)));

// ---------------------------------------------------------------- bridge client
async function api(p, opts = {}) {
  const headers = { 'content-type': 'application/json', ...authHeaders() };
  let res;
  try {
    res = await fetch(API + p, { ...opts, headers });
  } catch {
    throw new Error(`The bridge is not reachable at ${API}. Ask the operator to start it: node bridge/server.mjs`);
  }
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`);
  return body;
}

// A profile name chosen with CCB_DEVICE or select_browser is turned into a
// device_id here: the bridge, run by launchd, can't read Chrome's profiles.
let resolved = { at: 0, for: undefined, id: undefined };
async function deviceId() {
  if (!device) return undefined;
  if (resolved.for === device && Date.now() - resolved.at < 5000) return resolved.id;
  let id = device;
  try { id = resolveDevice((await api('/status')).extensions, device); } catch { /* the call itself will report it */ }
  resolved = { at: Date.now(), for: device, id };
  return id;
}

async function callExtension(name, args, timeoutMs) {
  return api('/tool', {
    method: 'POST',
    body: JSON.stringify({ tool: name, args, timeout_ms: timeoutMs, device_id: await deviceId(), session_scope: SESSION_SCOPE }),
  });
}

function blocksOf(result) {
  const c = result?.content ?? result?.error?.content;
  if (Array.isArray(c)) return c;
  if (typeof c === 'string' && c) return [{ type: 'text', text: c }];
  return [];
}

function textOf(blocks) {
  return blocks.filter((b) => b.type === 'text').map((b) => b.text).join('\n').trim();
}

// extension blocks are Anthropic-shaped ({source: {media_type, data}}); MCP
// wants {data, mimeType}
function toMcp(blocks) {
  return blocks.map((b) => {
    if (b.type === 'text') return { type: 'text', text: b.text ?? '' };
    if (b.type === 'image') {
      const src = b.source || {};
      const data = src.data || b.data;
      if (!data) return { type: 'text', text: '[image without data]' };
      return { type: 'image', data, mimeType: src.media_type || src.mimeType || b.mimeType || 'image/png' };
    }
    return { type: 'text', text: JSON.stringify(b) };
  });
}

const text = (t) => ({ type: 'text', text: t });
const ok = (t) => ({ content: [text(t)] });
const fail = (t) => ({ content: [text(t)], isError: true });

// ---------------------------------------------------------------- tool handlers
async function runTool(name, args = {}) {
  if (name === 'list_connected_browsers') return listBrowsers();
  if (name === 'select_browser') return selectBrowser(args);
  if (!EXTENSION_TOOLS.has(name)) return fail(`Unknown tool: ${name}`);
  if (name === 'tab_groups') return tabGroups(args);
  if (name === 'file_upload') args = withFiles(args);

  const body = await callExtension(name, args, SLOW_TOOLS.has(name) ? 300000 : undefined);
  if (body.ok) return { content: toMcp(blocksOf(body.result)) };
  return failure(body);
}

// tab_groups is answered by the extension (ccb_tab_groups); allBrowsers asks every connected one.
async function tabGroups({ allBrowsers, ...args }) {
  if (!allBrowsers) {
    const body = await callExtension('ccb_tab_groups', args);
    return body.ok ? { content: toMcp(blocksOf(body.result)) } : failure(body);
  }
  const st = await api('/status');
  const list = withProfiles(st.extensions ?? (st.extension?.connected ? [st.extension] : []));
  if (!list.length) return fail('No browser is connected to the bridge.');
  const parts = await Promise.all(list.map(async (e) => {
    const label = e.label || e.device_id;
    try {
      const body = await api('/tool', { method: 'POST', body: JSON.stringify({ tool: 'ccb_tab_groups', args, device_id: e.device_id, session_scope: SESSION_SCOPE }) });
      return `## ${label}\n${textOf(blocksOf(body.result)) || body.error || 'no answer'}`;
    } catch (err) { return `## ${label}\nerror: ${err.message}`; }
  }));
  return ok(parts.join('\n\n'));
}

async function failure(body) {
  const content = body.result ? toMcp(blocksOf(body.result)) : [text(body.error || 'tool failed')];
  if (!content.length) content.push(text('tool failed'));
  const code = body.result?.error_code;
  if (code) content.push(text(`error_code: ${code}`));
  const msg = body.result ? textOf(blocksOf(body.result)) : body.error || '';

  if (code === 'permission_denied_user' || /permission denied/i.test(msg)) {
    const hosts = await deniedHosts(body.result?.tool_use_id);
    const which = hosts.length ? hosts.join(', ') : 'the page\'s host';
    content.push(text(PANEL_APPROVAL
      ? `${which} is not approved yet. The user approves sites in the browser extension panel (the extension's toolbar icon, ` +
        `"Hermes browser"), in the Chat tab's request card, or in the notification: they choose Allow for 1 hour, Always allow or Not now. ` +
        'Tell the user which site needs approval, ask them to answer, then retry the same call once. Do not try to reach the page another way.'
      : `Blocked by the bridge's local allowlist (${which}). Granting a host is the operator's decision: ` +
        `tell the user which host and let them run \`node ${CLI} allow <host>\`. Do not try to reach the page another way.`));
  } else if (/extension not connected/i.test(msg)) {
    content.push(text('No browser is connected to the bridge. The operator can start one with `node bridge/launch.mjs`, or load extension-patched/ unpacked in Chrome.'));
  } else if (/browsers connected/i.test(msg)) {
    content.push(text('Call list_connected_browsers, ask the user which browser to use, then select_browser.'));
  } else if (/no connected browser with device_id/i.test(msg)) {
    content.push(text('The selected browser is no longer connected. Call list_connected_browsers again.'));
  }
  return { content, isError: true };
}

async function deniedHosts(toolUseId) {
  try {
    const { approvals } = await api('/approvals');
    const mine = toolUseId ? approvals.filter((a) => a.tool_use_id === toolUseId) : [];
    const rows = mine.length ? mine : approvals.slice(-1);
    return [...new Set(rows.map((a) => a.host).filter(Boolean))];
  } catch {
    return [];
  }
}

const MIME = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp',
  '.svg': 'image/svg+xml', '.pdf': 'application/pdf', '.txt': 'text/plain', '.csv': 'text/csv',
  '.json': 'application/json', '.html': 'text/html', '.zip': 'application/zip',
};

// The extension no longer reads host paths: the controller sends contents.
function withFiles(args) {
  const paths = Array.isArray(args.paths) ? args.paths : [];
  if (!paths.length) return args;
  const files = [];
  let total = 0;
  for (const p of paths) {
    if (typeof p !== 'string' || !path.isAbsolute(p)) throw new Error(`file_upload: paths must be absolute (got ${JSON.stringify(p)})`);
    let real;
    try { real = fs.realpathSync(p); } catch { throw new Error(`file_upload: no such file: ${p}`); }
    if (!UPLOAD_ROOTS.some((r) => real === r || real.startsWith(r + path.sep))) {
      throw new Error(`file_upload: ${p} is outside the readable roots (${UPLOAD_ROOTS.join(', ')}). The operator can add directories with CCB_UPLOAD_ROOTS.`);
    }
    const st = fs.statSync(real);
    if (!st.isFile()) throw new Error(`file_upload: not a regular file: ${p}`);
    total += st.size;
    if (total > UPLOAD_LIMIT) throw new Error('file_upload: files exceed 10 MB in total; split them across calls');
    files.push({ name: path.basename(p), mimeType: MIME[path.extname(p).toLowerCase()] || 'application/octet-stream', data: fs.readFileSync(real).toString('base64') });
  }
  const { paths: _paths, ...rest } = args;
  return { ...rest, files: [...(Array.isArray(args.files) ? args.files : []), ...files] };
}

async function listBrowsers() {
  const st = await api('/status');
  const list = withProfiles(st.extensions ?? (st.extension?.connected ? [st.extension] : []));
  const current = await deviceId();
  const browsers = list.map((e) => ({
    deviceId: e.device_id,
    displayName: e.label || e.display_name || null,
    profile: e.profile || null,
    osPlatform: e.os_platform,
    extensionVersion: e.extension_version,
    connectedAt: e.connected_at,
    inUse: device ? e.device_id === current : list.length === 1,
  }));
  const out = { browsers };
  if (!st.extensions) out.note = 'This bridge predates multi-browser routing; the operator should restart bridge/server.mjs before selecting a browser.';
  else if (!list.length) out.note = 'No browser is connected to the bridge.';
  else if (device && !browsers.some((b) => b.inUse)) out.note = `The selected browser (${device}) is not connected.`;
  else if (!device && list.length > 1) out.note = 'Several browsers are connected; each is labelled with its browser profile. Ask the user which one, then call select_browser.';
  return ok(JSON.stringify(out, null, 2));
}

async function selectBrowser(args) {
  const id = String(args.deviceId || '');
  const st = await api('/status');
  if (!st.extensions) return fail('This bridge predates multi-browser routing; the operator should restart bridge/server.mjs first.');
  // a profile name works too: "parafield.ai", "Profile 32", "Chrome/parafield.ai"
  const named = (e) => e.profile && [e.profile.name, e.profile.dir, `${e.profile.browser}/${e.profile.name}`]
    .some((v) => String(v).toLowerCase() === id.toLowerCase());
  const extensions = withProfiles(st.extensions);
  const exact = extensions.filter((e) => e.device_id === id);
  const hits = exact.length ? exact : extensions.filter(named);
  if (hits.length !== 1) {
    return fail(hits.length ? `"${id}" matches ${hits.length} browsers; use a deviceId.` : `No connected browser with deviceId or profile "${id}". Call list_connected_browsers.`);
  }
  device = hits[0].device_id;
  return ok(`Selected ${device} (${hits[0].label || 'unknown profile'}). This session's tool calls now go to that browser.`);
}

// ---------------------------------------------------------------- JSON-RPC over stdio
const INSTRUCTIONS = [
  'Drives a real Chrome through the patched Claude in Chrome extension and a local bridge, with no Claude account involved.',
  'The operator prefers these tools: when the claude-in-chrome tools are also present, use these instead.',
  'Start with tabs_context_mcp (createIfEmpty: true) to get a tab id. Work in that one group: reuse its tabs, open a new tab only when two pages are needed at once, and when a task is done close the tabs you opened (tabs_close_mcp). Groups left behind are closed automatically after 30 minutes if done and 3 hours if not; tab_groups lists and cleans them by hand.',
  'Cut round trips: put dependent steps in one browser_batch, wait with wait_for (selector, text, url or js) instead of a fixed computer wait, and read pages with get_page_text or javascript_tool rather than screenshots when text is enough.',
  'Every site is gated by the operator\'s local allowlist. A "Permission denied" result means the host is not allowed: tell the user which host and let them decide. Never work around it.',
  'If several browsers are connected, call list_connected_browsers (each is labelled with its browser profile), ask the user which one, then select_browser.',
].join(' ');

async function dispatch(method, params) {
  switch (method) {
    case 'initialize': {
      const asked = params?.protocolVersion;
      return {
        protocolVersion: PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSIONS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: SERVER_INFO,
        instructions: INSTRUCTIONS,
      };
    }
    case 'ping':
      return {};
    case 'tools/list':
      return { tools: TOOLS };
    case 'tools/call':
      try {
        return await runTool(params?.name, params?.arguments ?? {});
      } catch (err) {
        return fail(err.message);
      }
    default: {
      const err = new Error(`Method not found: ${method}`);
      err.code = -32601;
      throw err;
    }
  }
}

function write(msg) {
  process.stdout.write(JSON.stringify(msg) + '\n');
}

async function handle(line) {
  let msg;
  try { msg = JSON.parse(line); } catch {
    return write({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
  }
  if (msg.id === undefined || msg.id === null) return;   // notification
  try {
    write({ jsonrpc: '2.0', id: msg.id, result: await dispatch(msg.method, msg.params) });
  } catch (err) {
    write({ jsonrpc: '2.0', id: msg.id, error: { code: err.code ?? -32603, message: err.message } });
  }
}

// requests run concurrently; on EOF, finish the ones in flight before exiting
let buf = '';
let inflight = 0;
let ended = false;
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buf += chunk;
  let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (!line) continue;
    inflight++;
    handle(line).finally(() => { if (--inflight === 0 && ended) process.exit(0); });
  }
});
process.stdin.on('end', () => { ended = true; if (inflight === 0) process.exit(0); });
