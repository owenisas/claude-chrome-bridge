// The real chat client through the HTTPS front (bridge/dashboard-tls.mjs) over https and wss, against the Hermes mock.
// Run: node --test tools/hermes-mock/test/*.test.mjs
//
// The scenario itself is https-scenario.mjs, run in a child process because Node's fetch and WebSocket can only trust a
// throwaway CA through NODE_EXTRA_CA_CERTS, which has to be set before the process starts. Each step it prints becomes
// one subtest here. Needs openssl; skipped (not failed) without it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { makePki } from '../../../bridge/dashboard-tls-testkit.mjs';
import { createHermesClient } from '../../panel/chat/hermes-client.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_TMP = path.resolve(HERE, '..', '..', '..', 'tmp', 'proxy');

function haveOpenssl() {
  try { execFileSync('openssl', ['version'], { stdio: 'ignore' }); return true; } catch { return false; }
}

test('an https dashboard is kept as an https origin and its socket is wss', async () => {
  assert.equal(createHermesClient({ dashboard: 'https://evo.local:9131/some/path?q=1#x' }).dashboard, 'https://evo.local:9131');
  assert.equal(createHermesClient({ dashboard: 'https://evo.local' }).dashboard, 'https://evo.local');
  assert.equal(createHermesClient({ dashboard: 'https://evo.local:443' }).dashboard, 'https://evo.local');
  assert.throws(() => createHermesClient({ dashboard: 'https://user:pw@evo.local:9131' }), TypeError);
  assert.throws(() => createHermesClient({ dashboard: 'wss://evo.local:9131' }), TypeError);
  // the socket URL: a recording WebSocket and a signed-in fake dashboard are enough to see what it dials
  const dialled = [];
  class Recording {
    constructor(url, protocols) { dialled.push({ url: String(url), protocols }); this.readyState = 0; queueMicrotask(() => this.dispatch('close')); }
    addEventListener(name, fn) { (this.handlers ??= {})[name] = fn; }
    dispatch(name) { this.handlers?.[name]?.({}); }
    close() {}
  }
  const fetch = async (url) => new Response(JSON.stringify({ ticket: 't-1', user_id: 'u' }), { status: 200, headers: { 'content-type': 'application/json' } });
  const client = createHermesClient({ dashboard: 'https://evo.local:9131', fetch, WebSocket: Recording, storage: { local: { get: async () => ({}), set: async () => {}, remove: async () => {} } }, backoffBaseMs: 10000, tabs: null });
  await client.connect().catch(() => {});
  await client.dispose();
  assert.equal(dialled[0]?.url, 'wss://evo.local:9131/api/ws');
  assert.deepEqual(dialled[0]?.protocols, ['hermes-gateway-v1', 'hermes-gateway-ticket.t-1']);
});

test('the real client signs in and chats through the HTTPS front', { skip: haveOpenssl() ? false : 'openssl not found', timeout: 120000 }, async (t) => {
  fs.mkdirSync(REPO_TMP, { recursive: true });
  const dir = fs.mkdtempSync(path.join(REPO_TMP, 'https-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const pki = makePki(dir);
  // Not under `node --test`'s own context: the child is a plain script.
  const env = { ...process.env, NODE_EXTRA_CA_CERTS: pki.caFile, HDT_TEST_CERT: pki.certFile, HDT_TEST_KEY: pki.keyFile };
  delete env.NODE_TEST_CONTEXT;
  const child = spawn(process.execPath, [path.join(HERE, 'https-scenario.mjs')], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  let err = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { err += d; });
  const code = await new Promise((resolve) => child.on('close', resolve));
  const steps = out.split('\n').filter((line) => line.startsWith('{')).map((line) => JSON.parse(line));
  assert.ok(steps.length >= 11, `the scenario ran its steps (got ${steps.length})\n${out}\n${err}`);
  for (const result of steps) {
    await t.test(result.step, () => assert.ok(result.ok, result.detail));
  }
  assert.equal(code, 0, `scenario exit status\n${err}`);
});
