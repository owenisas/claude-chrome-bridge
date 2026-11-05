#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import https from 'node:https';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import WebSocket from 'ws';

const user = process.argv[2];
assert(['mei', 'patrick'].includes(user), 'Specify mei or patrick');
assert.equal(process.getuid(), user === 'mei' ? 1001 : 1002, 'Run as the target guest');
const root = '/opt/claude-chrome-bridge';
const privateDir = `/home/${user}/.config/claude-chrome-bridge`;
const controllerKey = fs.readFileSync(`${privateDir}/controller.key`, 'utf8').trim();
const browserKey = fs.readFileSync(`${privateDir}/browser.key`, 'utf8').trim();
const ca = fs.readFileSync(`${privateDir}/tls/ca.pem`);
const apiPort = user === 'mei' ? 8866 : 8876;
const wsPort = apiPort - 1;
const other = user === 'mei' ? 'patrick' : 'mei';
const otherPort = user === 'mei' ? 8876 : 8866;
let checks = 0;
let socket;
let child;
let stderr = '';
const timeout = setTimeout(() => {
  socket?.terminate(); child?.kill('SIGTERM');
  console.error('Deployment verification timed out'); process.exit(1);
}, 20000);
function check(value, label) { assert.ok(value, label); checks++; }
function request(port, path = '/status', key, method = 'GET', body, authority = ca) {
  return new Promise((resolve, reject) => {
    const req = https.request({ hostname: '127.0.0.1', port, path, ca: authority, method, timeout: 5000,
      headers: { ...(key ? { authorization: `Bearer ${key}` } : {}), 'content-type': 'application/json' } }, (res) => {
      let raw = '';
      res.on('data', (d) => { raw += d; });
      res.on('end', () => { let data; try { data = JSON.parse(raw); } catch {} resolve({ status: res.statusCode, data }); });
    });
    req.on('timeout', () => req.destroy(new Error('HTTPS timeout')));
    req.on('error', reject);
    req.end(body === undefined ? undefined : JSON.stringify(body));
  });
}
const id = `deployment-probe-${user}-${crypto.randomUUID()}`;
try {
  const before = await request(apiPort, '/status', controllerKey);
  check(before.status === 200 && before.data.profile === user, 'Own authenticated TLS identity');
  check(!before.data.allow.allowAll, 'Site access is not allow-everything');
  const allowedBefore = JSON.stringify(before.data.allow.domains);
  const realBrowsers = before.data.extensions.length;   // a person's real browser may be attached; it is never targeted
  check((await request(apiPort)).status === 401, 'No key rejected');
  check((await request(apiPort, '/status', crypto.randomBytes(32).toString('hex'))).status === 401, 'Wrong key rejected');
  check((await request(apiPort, '/tool', browserKey, 'POST', { tool: 'tabs_context_mcp' })).status === 403, 'Browser key cannot drive tools');
  let wrongAuthorityRejected = false;
  try { await request(otherPort); }
  catch (e) { wrongAuthorityRejected = /CERT|VERIFY|SELF_SIGNED/.test(e.code || ''); }
  check(wrongAuthorityRejected, 'Own CA rejects the other guest TLS certificate before sending credentials');
  const otherCa = fs.readFileSync(`${root}/deploy/profiles/${other}/ca.pem`);
  check((await request(otherPort, '/status', controllerKey, 'GET', undefined, otherCa)).status === 401, 'Other profile rejects this controller key even with explicit TLS trust');
  check((await request(otherPort, '/status', browserKey, 'GET', undefined, otherCa)).status === 401, 'Other profile rejects this browser key even with explicit TLS trust');
  let canReadOther = true;
  try { fs.accessSync(`/home/${other}/.config/claude-chrome-bridge/controller.key`, fs.constants.R_OK); }
  catch { canReadOther = false; }
  check(!canReadOther, 'Guest cannot read the other profile controller key');

  let forwardedScope;
  const probeCalls = new Map();
  socket = new WebSocket(`wss://127.0.0.1:${wsPort}/chrome/dev_user_local`, { ca });
  await new Promise((resolve, reject) => {
    socket.on('error', reject);
    socket.on('open', () => socket.send(JSON.stringify({ type: 'connect', client_type: 'chrome-extension',
      device_id: id, dev_user_id: 'dev_user_local', extension_version: 'deployment-probe',
      os_platform: 'Linux', auth_token: browserKey })));
    socket.on('message', (raw) => {
      const message = JSON.parse(raw.toString());
      if (message.type === 'paired') resolve();
      if (message.type === 'tool_call' && message.tool === 'navigate') {
        // behave like the extension: ask permission for the page, then report the outcome
        const requestId = `probe-${crypto.randomUUID()}`;
        probeCalls.set(requestId, message.tool_use_id);
        socket.send(JSON.stringify({ type: 'permission_request', request_id: requestId,
          tool_use_id: message.tool_use_id, tool_type: 'navigate', url: message.args.url }));
      } else if (message.type === 'tool_call') {
        forwardedScope = message.session_scope;
        socket.send(JSON.stringify({ type: 'tool_result', tool_use_id: message.tool_use_id,
          content: [{ type: 'text', text: `deployment-proof:${user}` }] }));
      }
      if (message.type === 'permission_response' && probeCalls.has(message.request_id)) {
        socket.send(JSON.stringify(message.allowed
          ? { type: 'tool_result', tool_use_id: probeCalls.get(message.request_id), content: [{ type: 'text', text: 'probe navigated' }] }
          : { type: 'tool_result', tool_use_id: probeCalls.get(message.request_id), content: 'Permission denied by user',
            is_error: true, error_code: 'permission_denied_user' }));
      }
    });
  });
  check((await request(apiPort, '/status', controllerKey)).data.extensions.some((e) => e.device_id === id), 'Own WSS pairing registered');
  const entry = JSON.parse(fs.readFileSync(`${root}/deploy/profiles/${user}/mcp-entry.json`, 'utf8'))['claude-browser'];
  const env = Object.fromEntries(['HOME', 'USER', 'LOGNAME', 'PATH', 'LANG'].filter((k) => process.env[k]).map((k) => [k, process.env[k]]));
  child = spawn(entry.command, entry.args, { cwd: entry.cwd, env: { ...env, ...entry.env, CCB_DEVICE: id }, stdio: ['pipe', 'pipe', 'pipe'] });
  child.stderr.on('data', (d) => { stderr += d; });
  let buffer = '';
  let sequence = 0;
  const waiting = new Map();
  child.stdout.on('data', (d) => {
    buffer += d;
    let newline;
    while ((newline = buffer.indexOf('\n')) !== -1) {
      const raw = buffer.slice(0, newline); buffer = buffer.slice(newline + 1);
      const message = JSON.parse(raw);
      waiting.get(message.id)?.(message); waiting.delete(message.id);
    }
  });
  const rpc = (method, params) => new Promise((resolve) => {
    const id = ++sequence; waiting.set(id, resolve);
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
  check(Boolean((await rpc('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'deployment-verification', version: '1' } })).result), 'Actual adapter initializes');
  const tools = (await rpc('tools/list', {})).result.tools;
  check(tools.some((t) => t.name === 'tabs_context_mcp') && !tools.some((t) => ['allow', 'deny'].includes(t.name)), 'Browser tools available without grant tools');
  const result = (await rpc('tools/call', { name: 'tabs_context_mcp', arguments: { createIfEmpty: false } })).result;
  check(!result.isError && result.content.some((c) => c.text === `deployment-proof:${user}`), 'Live MCP to HTTPS to WSS round trip');
  check(forwardedScope?.sessionId === `hermes:${user}`, 'Correct stable profile tab-group scope');
  check(!stderr.includes(controllerKey) && !stderr.includes(browserKey), 'No keys in adapter diagnostics');

  // live approval: an unapproved site is held for the person instead of failing the call
  const probeHost = 'approval-probe.invalid';
  const held = request(apiPort, '/tool', controllerKey, 'POST', { tool: 'navigate', args: { url: `https://${probeHost}/`, tabId: 1 }, device_id: id });
  let heldProbe;
  for (let attempt = 0; attempt < 40 && !heldProbe; attempt++) {
    heldProbe = (await request(apiPort, '/status', controllerKey)).data.pending_approvals?.find((p) => p.host === probeHost);
    if (!heldProbe) await new Promise((resolve) => setTimeout(resolve, 100));
  }
  check(Boolean(heldProbe) && heldProbe.expires_in_ms > 0, 'Unapproved site waits for the person instead of failing');
  const refusal = await request(apiPort, '/refuse', browserKey, 'POST', { domain: probeHost });
  check(refusal.status === 200, 'Browser key can answer a waiting request');
  const outcome = (await held).data;
  check(outcome.ok === false && outcome.result?.error_code === 'permission_denied_user', 'Declining ends the waiting call with a clear denial');
  const afterRefuse = (await request(apiPort, '/status', controllerKey)).data;
  check(!afterRefuse.pending_approvals?.some((p) => p.host === probeHost)
    && !afterRefuse.approvals.some((a) => a.host === probeHost), 'Declined probe leaves nothing for the person to see');

  await new Promise((resolve) => { socket.once('close', resolve); socket.close(); });
  const after = (await request(apiPort, '/status', controllerKey)).data;
  check(after.extensions.length === realBrowsers && !after.extensions.some((e) => e.device_id === id), 'Probe removed; real browsers untouched');
  check(JSON.stringify(after.allow.domains) === allowedBefore && !after.allow.allowAll, 'No site grants changed');
  console.log(JSON.stringify({ profile: user, passed: checks, failed: 0, synthetic_browser_probe: true,
    real_browsers_attached: realBrowsers, real_laptop_verified: false, allowlist_changed: false }));
} finally {
  clearTimeout(timeout);
  socket?.terminate();
  if (child && child.exitCode === null) {
    const done = new Promise((resolve) => child.once('close', resolve));
    child.kill('SIGTERM');
    await Promise.race([done, new Promise((resolve) => setTimeout(resolve, 2000))]);
    if (child.exitCode === null) child.kill('SIGKILL');
  }
}
