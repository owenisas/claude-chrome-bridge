// Edge cases around the client: refused sockets, unknown dialects, duplicate connects, requests we cannot show.
import test from 'node:test';
import assert from 'node:assert/strict';
import { startMock } from '../server.mjs';
import { createHermesClient } from '../../panel/chat/hermes-client.js';
import { MSG } from '../../panel/chat/hermes-text.js';
import { makeBrowser, record, sleep, waitFor } from './helpers.mjs';

async function rig(t, { mockOptions = {}, clientOptions = {}, signedIn = true } = {}) {
  const mock = await startMock({ streamDelayMs: 2, ...mockOptions });
  const browser = makeBrowser(mock);
  const client = createHermesClient({
    dashboard: mock.url, fetch: browser.extensionFetch, WebSocket: browser.WebSocket, tabs: browser.tabs, storage: browser.storage,
    now: () => mock.clock.now(), heartbeatIntervalMs: 40, heartbeatDeadlineMs: 160, backoffBaseMs: 20, backoffCapMs: 60,
    signInPollMs: 25, connectTimeoutMs: 2000, replayTimeoutMs: 2000, ...clientOptions,
  });
  const log = record(client);
  t.after(async () => { await client.dispose(); await mock.close(); });
  if (signedIn) { await client.signIn(); await waitFor(() => client.state === 'ready', { what: 'ready' }); }
  return { mock, browser, client, log };
}

test('dashboard must be a plain http(s) origin', () => {
  for (const bad of ['', 'evo.local:9121', 'ftp://evo.local', 'http://user:pw@evo.local:9121', undefined]) {
    assert.throws(() => createHermesClient({ dashboard: bad }), TypeError, String(bad));
  }
  const client = createHermesClient({ dashboard: 'http://evo.local:9121/some/path?q=1' });
  assert.equal(client.dashboard, 'http://evo.local:9121');
  assert.equal(client.state, 'signed-out');
  assert.equal(client.error, '');
});

test('a gateway of another dialect is refused in plain words and not retried', async (t) => {
  const { client, mock, log } = await rig(t, { mockOptions: { sessionAuthority: true }, signedIn: false });
  await client.signIn();
  await waitFor(() => client.state === 'error', { what: 'error state' });
  assert.equal(client.error, MSG.tooNew);
  const accepted = mock.control.counters.wsAccepted;
  await sleep(250);
  assert.equal(mock.control.counters.wsAccepted, accepted, 'no retry storm');
  assert.equal(log.state.at(-1).state, 'error');
  await assert.rejects(client.connect(), (e) => e.message === MSG.tooNew && e.kind === 'unsupported');
});

test('a refused upgrade while signed in is reported as a connection problem, then as refused, then recovers', async (t) => {
  const { client, mock, log } = await rig(t);
  mock.control.setRefuseWs(true);
  mock.control.dropAll();
  await waitFor(() => client.state === 'reconnecting' && client.error === MSG.network, { what: 'first refusals' });
  await waitFor(() => client.error === MSG.refused, { timeout: 6000, what: 'after three refusals' });
  assert.ok(!/ticket|socket|403|503/i.test(client.error));
  mock.control.setRefuseWs(false);
  await waitFor(() => client.state === 'ready', { timeout: 6000, what: 'recovered' });
  assert.equal(client.error, '');
  assert.ok(log.state.some((s) => s.state === 'reconnecting'));
});

test('connect() twice at once opens one socket; disconnect() stops the retrying', async (t) => {
  const { client, mock } = await rig(t, { signedIn: false });
  await client.signIn();
  await waitFor(() => client.state === 'ready', { what: 'ready' });
  const before = mock.control.counters.wsAccepted;
  await Promise.all([client.connect(), client.connect(), client.connect()]);
  assert.equal(mock.control.counters.wsAccepted, before, 'already connected: nothing new');
  mock.control.dropAll();
  await client.disconnect();
  assert.equal(client.state, 'signed-out');
  const accepted = mock.control.counters.wsAccepted;
  await sleep(250);
  assert.equal(mock.control.counters.wsAccepted, accepted, 'no reconnects after disconnect()');
});

test('requests only a desktop window can answer are declined at once, not left hanging', async (t) => {
  const { client, mock, log } = await rig(t);
  const { sessionId } = await client.createSession();
  await client.submit(sessionId, 'show me the preview');
  await waitFor(() => log.chat.some((e) => e.type === 'message.complete'), { what: 'turn complete' });
  assert.equal(log.request.length, 0, 'nothing to show the person');
  assert.equal(log.chat.find((e) => e.type === 'message.complete').text, 'Nobody could show that.');
  const answer = mock.control.state.seen.answers.find((a) => a.method === 'preview.read');
  assert.equal(answer.error.code, 4404);
});

test('listSessions maps rows, newest first, and titles fall back to the first words', async (t) => {
  const { client } = await rig(t);
  const first = await client.createSession();
  const second = await client.createSession();
  await client.submit(first.sessionId, 'older chat about gardens');
  await waitFor(async () => (await client.listSessions()).length === 1, { what: 'first stored' });
  await client.submit(second.sessionId, 'newer chat about boats');
  await waitFor(async () => (await client.listSessions()).length === 2, { what: 'second stored' });
  const rows = await client.listSessions({ limit: 30 });
  assert.deepEqual(rows.map((r) => r.title), ['newer chat about boats', 'older chat about gardens']);
  assert.equal((await client.listSessions({ limit: 1 })).length, 1);
  for (const row of rows) assert.deepEqual(Object.keys(row).sort(), ['id', 'preview', 'title', 'updatedAt']);
});

test('methods fail in plain words when there is no connection', async (t) => {
  const { client } = await rig(t, { signedIn: false });
  for (const call of [() => client.listSessions(), () => client.createSession(), () => client.resumeSession('x')]) {
    await assert.rejects(call(), (e) => e.message === MSG.notConnected && e.kind === 'not-connected');
  }
  await assert.rejects(client.submit('nope', 'hi'), (e) => e.message === MSG.sessionGone);
  await client.interrupt('nope'); // nothing to stop is not an error
});

test('a resumed chat that is still working reports running and the text so far', async (t) => {
  const { client, log } = await rig(t, { mockOptions: { streamDelayMs: 8 } });
  const { sessionId, storedId } = await client.createSession();
  await client.submit(sessionId, 'slow list');
  await waitFor(() => log.chat.filter((e) => e.type === 'message.delta').length >= 4, { what: 'streaming' });
  const resumed = await client.resumeSession(storedId);
  assert.equal(resumed.sessionId, sessionId);
  assert.equal(resumed.running, true);
  assert.ok(resumed.partial.startsWith('word0 word1'), resumed.partial.slice(0, 30));
  await client.interrupt(sessionId);
});

test('protocol level pings from the server are answered by the browser and never disturb the client', async (t) => {
  const { client, mock } = await rig(t, { mockOptions: { wsPingIntervalMs: 30, wsPingTimeoutMs: 60 } });
  await sleep(400);
  assert.equal(client.state, 'ready');
  assert.equal(mock.control.socketCount(), 1);
});
