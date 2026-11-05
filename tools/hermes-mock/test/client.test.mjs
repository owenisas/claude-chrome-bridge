// The client against the mock: sign-in, streaming, approvals, drops, replay, refresh, failures.
// Run: node --test tools/hermes-mock/test/*.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { startMock, TEST_PASSWORD } from '../server.mjs';
import { createHermesClient } from '../../panel/chat/hermes-client.js';
import { MSG } from '../../panel/chat/hermes-text.js';
import { chatTypes, makeBrowser, record, sleep, waitFor } from './helpers.mjs';

async function rig(t, { mockOptions = {}, browserOptions = {}, clientOptions = {}, signedIn = true } = {}) {
  const mock = await startMock({ streamDelayMs: 2, ...mockOptions });
  const browser = makeBrowser(mock, browserOptions);
  const logLines = [];
  const client = createHermesClient({
    dashboard: mock.url, fetch: browser.extensionFetch, WebSocket: browser.WebSocket, tabs: browser.tabs, storage: browser.storage,
    now: () => mock.clock.now(), log: (m) => logLines.push(String(m)),
    heartbeatIntervalMs: 40, heartbeatDeadlineMs: 160, backoffBaseMs: 20, backoffCapMs: 80, signInPollMs: 25, cookieGraceMs: 150,
    connectTimeoutMs: 2000, replayTimeoutMs: 2000, ...clientOptions,
  });
  const log = record(client);
  t.after(async () => { await client.dispose(); await mock.close(); });
  if (signedIn) {
    await client.signIn();
    await waitFor(() => client.state === 'ready', { what: 'ready after sign-in' });
  }
  return { mock, browser, client, log, logLines };
}

const lastOf = (log, type, sessionId) => [...log.chat].reverse().find((e) => e.type === type && (!sessionId || e.sessionId === sessionId));
const turnDone = (log, sessionId, count = 1) => () => log.chat.filter((e) => e.type === 'message.complete' && e.sessionId === sessionId).length >= count;

test('cookie sign-in: the extension never holds a token, and the panel reaches ready', async (t) => {
  const { client, browser, log } = await rig(t);
  assert.equal(client.state, 'ready');
  assert.equal(client.error, '');
  assert.deepEqual(log.state.map((s) => s.state), ['signing-in', 'connecting', 'ready']);
  assert.equal(browser.tabs.opened.length, 1);
  assert.match(browser.tabs.opened[0].url, /\/login$/);
  assert.deepEqual(browser.tabs.removed, [browser.tabs.opened[0].id], 'closes only the tab it opened');
  assert.equal(browser.storage.session.data.size, 0, 'cookie mode keeps nothing in storage.session');
  assert.equal(browser.storage.local.data.size, 0, 'cookie mode keeps nothing in storage.local');
});

test('signIn when already signed in does not open a tab', async (t) => {
  const { client, browser } = await rig(t);
  await client.disconnect();
  assert.equal(client.state, 'signed-out');
  const before = browser.tabs.opened.length;
  await client.signIn();
  await waitFor(() => client.state === 'ready', { what: 'ready again' });
  assert.equal(browser.tabs.opened.length, before);
});

test('connect with no sign-in stays signed out with no scary message', async (t) => {
  const { client, log } = await rig(t, { signedIn: false });
  await assert.rejects(client.connect(), (e) => e.message === MSG.signedOut);
  assert.equal(client.state, 'signed-out');
  assert.equal(client.error, '');
  assert.ok(log.state.at(-1).state === 'signed-out');
});

test('create, stream, list, resume: normalized events and history', async (t) => {
  const { client, log } = await rig(t);
  const { sessionId, storedId } = await client.createSession();
  assert.match(storedId, /^\d{8}_\d{6}_/);
  assert.deepEqual(await client.listSessions(), [], 'a chat with no message yet is not stored');
  assert.equal(await client.submit(sessionId, 'hello there'), 'streaming');
  await waitFor(turnDone(log, sessionId), { what: 'turn complete' });
  const types = chatTypes(log, sessionId);
  assert.equal(types[0], 'message.start');
  assert.ok(types.includes('message.delta'));
  assert.equal(types.at(-1), 'status');
  assert.equal(log.chat.at(-1).busy, false);
  const start = lastOf(log, 'message.start', sessionId);
  const deltas = log.chat.filter((e) => e.type === 'message.delta' && e.sessionId === sessionId);
  const complete = lastOf(log, 'message.complete', sessionId);
  assert.ok(deltas.every((d) => d.messageId === start.messageId));
  assert.equal(complete.messageId, start.messageId);
  assert.equal(deltas.map((d) => d.text).join(''), 'You said: hello there');
  assert.equal(complete.text, 'You said: hello there');

  const rows = await client.listSessions({ limit: 5 });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].id, storedId);
  assert.equal(rows[0].preview, 'hello there');
  assert.equal(rows[0].title, 'hello there');
  assert.ok(rows[0].updatedAt > 1e12, 'updatedAt is in milliseconds');

  const resumed = await client.resumeSession(storedId);
  assert.equal(resumed.sessionId, sessionId, 'one stable id per chat');
  assert.equal(resumed.storedId, storedId);
  assert.deepEqual(resumed.messages.map((m) => [m.role, m.text]), [['user', 'hello there'], ['assistant', 'You said: hello there']]);
  assert.ok(resumed.messages.every((m) => typeof m.at === 'number'));
  assert.equal(resumed.running, false);
});

test('tool events carry a plain summary and whether they worked', async (t) => {
  const { client, log } = await rig(t);
  const { sessionId } = await client.createSession();
  await client.submit(sessionId, 'please search for cats then badtool');
  await waitFor(turnDone(log, sessionId), { what: 'turn complete' });
  const starts = log.chat.filter((e) => e.type === 'tool.start');
  const ends = log.chat.filter((e) => e.type === 'tool.complete');
  assert.equal(starts[0].summary, 'Searching the web: please search for cats then badtool');
  assert.equal(starts[0].name, 'web_search');
  assert.equal(ends[0].ok, true);
  assert.equal(ends[0].summary, 'Did 1 search in 0.2s');
  assert.equal(starts[1].summary, 'Running a command: ls /nope');
  assert.equal(ends[1].ok, false, 'a non-zero exit is a failure');
  assert.equal(ends[1].summary, MSG.turnFailed);
  assert.equal(ends[0].toolId, starts[0].toolId);
  const { messages } = await client.resumeSession((await client.listSessions())[0].id);
  const tool = messages.find((m) => m.role === 'tool');
  assert.equal(tool.toolName, 'web_search');
  assert.match(tool.text, /^Searching the web/);
});

test('interrupt stops a running turn and clears busy', async (t) => {
  const { client, log } = await rig(t);
  const { sessionId } = await client.createSession();
  await client.submit(sessionId, 'slow please');
  await waitFor(() => log.chat.some((e) => e.type === 'message.delta'), { what: 'first delta' });
  await client.interrupt(sessionId);
  await waitFor(turnDone(log, sessionId), { what: 'interrupted turn complete' });
  assert.equal(log.chat.at(-1).type, 'status');
  assert.equal(log.chat.at(-1).busy, false);
  const complete = lastOf(log, 'message.complete', sessionId);
  assert.ok(complete.text.length < 'word0 word1'.length * 120, 'cut short');
  await client.interrupt(sessionId); // idle: harmless
});

test('submit while busy reports queued', async (t) => {
  const { client, log } = await rig(t);
  const { sessionId } = await client.createSession();
  await client.submit(sessionId, 'slow one');
  await waitFor(() => log.chat.some((e) => e.type === 'message.delta'), { what: 'streaming' });
  assert.equal(await client.submit(sessionId, 'second'), 'queued');
  await waitFor(turnDone(log, sessionId, 2), { timeout: 8000, what: 'both turns' });
  assert.equal(lastOf(log, 'message.complete', sessionId).text, 'You said: second');
});

test('approval: request shape, answer, and the agent carries on', async (t) => {
  const { client, log, mock } = await rig(t);
  const { sessionId, storedId } = await client.createSession();
  await client.submit(sessionId, 'approve it');
  const request = await waitFor(() => log.request[0], { what: 'approval request' });
  assert.equal(request.kind, 'approval');
  assert.equal(request.sessionId, sessionId);
  assert.match(request.id, /^srq-/);
  assert.equal(request.body, 'Delete the demo folder');
  assert.equal(request.detail, 'rm -rf /tmp/demo-folder');
  assert.deepEqual(request.choices.map((c) => c.value), ['once', 'session', 'deny']);
  assert.equal(request.choices.find((c) => c.value === 'deny').danger, undefined);
  for (const c of request.choices) assert.ok(c.label && !/\b(token|api|rpc)\b/i.test(c.label));
  await client.answer(request.id, 'once');
  assert.deepEqual(log.requestdone, [{ id: request.id, reason: 'answered' }]);
  await waitFor(turnDone(log, sessionId), { what: 'turn complete' });
  assert.equal(lastOf(log, 'message.complete', sessionId).text, 'Done. I ran it (once).');
  await assert.rejects(client.answer(request.id, 'once'), (e) => e.message === MSG.requestGone);
  assert.ok(mock.control.storedMessages(storedId).length >= 2);
});

test('approval: an unknown answer never counts as a yes', async (t) => {
  const { client, log } = await rig(t);
  const { sessionId } = await client.createSession();
  await client.submit(sessionId, 'approve it');
  const request = await waitFor(() => log.request[0], { what: 'approval request' });
  await client.answer(request.id, 'sure, why not');
  await waitFor(turnDone(log, sessionId), { what: 'turn complete' });
  assert.equal(lastOf(log, 'message.complete', sessionId).text, 'I did not run it.');
});

test('interrupting withdraws a waiting approval card', async (t) => {
  const { client, log } = await rig(t);
  const { sessionId } = await client.createSession();
  await client.submit(sessionId, 'approve it');
  const request = await waitFor(() => log.request[0], { what: 'approval request' });
  await client.interrupt(sessionId);
  await waitFor(() => log.requestdone.length >= 1, { what: 'card taken down' });
  assert.equal(log.requestdone[0].id, request.id);
  assert.equal(log.requestdone[0].reason, 'cancelled');
  await waitFor(turnDone(log, sessionId), { what: 'turn end' });
  await assert.rejects(client.answer(request.id, 'once'), (e) => e.message === MSG.requestGone);
});

test('clarify: one card per question, answered together', async (t) => {
  const { client, log } = await rig(t);
  const { sessionId } = await client.createSession();
  await client.submit(sessionId, 'please clarify');
  await waitFor(() => log.request.length >= 2, { what: 'two question cards' });
  const [first, second] = log.request;
  assert.equal(first.kind, 'clarify');
  assert.equal(first.body, 'Which folder?');
  assert.deepEqual(first.choices.map((c) => c.value), ['Documents', 'Downloads']);
  assert.deepEqual(second.choices, [], 'free text');
  await client.answer(first.id, 'Downloads');
  assert.equal(lastOf(log, 'message.complete', sessionId), undefined, 'waits for the second answer');
  await client.answer(second.id, 'thanks');
  await waitFor(turnDone(log, sessionId), { what: 'turn complete' });
  assert.match(lastOf(log, 'message.complete', sessionId).text, /Got it: .*Downloads.*thanks/);
});

test('sudo is refused without asking, and secret requests are masked with fixed wording', async (t) => {
  const { client, log } = await rig(t);
  const { sessionId } = await client.createSession();
  await client.submit(sessionId, 'sudo needed');
  await waitFor(turnDone(log, sessionId), { what: 'turn complete after the automatic refusal' });
  assert.equal(log.request.length, 0, 'no card is ever shown for a computer password');
  await client.submit(sessionId, 'secret needed');
  const request = await waitFor(() => log.request[0], { what: 'secret request' });
  assert.equal(request.kind, 'secret');
  assert.equal(request.masked, true);
  assert.deepEqual(request.choices, []);
  assert.equal(request.body, 'It asks for: DEMO_KEY.');
  await client.answer(request.id, 'hunter2');
  await waitFor(() => lastOf(log, 'message.complete', sessionId)?.text === 'Thanks, I have it.', { what: 'secret accepted' });
});

test('a drop mid-answer reconnects and replays what was missed', async (t) => {
  const { client, log, mock } = await rig(t, { mockOptions: { streamDelayMs: 6 } });
  const { sessionId } = await client.createSession();
  await client.submit(sessionId, 'slow story');
  await waitFor(() => log.chat.filter((e) => e.type === 'message.delta').length >= 6, { what: 'streaming' });
  mock.control.dropAll();
  await waitFor(() => client.state === 'reconnecting' || client.state === 'ready', { what: 'noticed the drop' });
  await waitFor(turnDone(log, sessionId), { timeout: 10000, what: 'turn complete after reconnect' });
  await waitFor(() => client.state === 'ready', { what: 'ready again' });
  const deltas = log.chat.filter((e) => e.type === 'message.delta' && e.sessionId === sessionId).map((e) => e.text).join('');
  const complete = lastOf(log, 'message.complete', sessionId);
  assert.equal(deltas, complete.text, 'no delta lost and none repeated');
  assert.equal(complete.text.split(' ').length, 120, 'the whole 120 word answer arrived');
  assert.ok(complete.text.startsWith('word0 word1 '));
  assert.ok(log.state.some((s) => s.state === 'reconnecting'));
  assert.ok(log.chat.some((e) => e.replayed), 'some events came from the replay');
  assert.equal(log.chat.filter((e) => e.type === 'resync').length, 0);
});

test('an open approval card comes back after a drop, and can still be answered', async (t) => {
  const { client, log, mock } = await rig(t);
  const { sessionId } = await client.createSession();
  await client.submit(sessionId, 'approve it');
  const first = await waitFor(() => log.request[0], { what: 'approval request' });
  mock.control.dropAll();
  await waitFor(() => log.requestdone.some((d) => d.reason === 'lost'), { what: 'card taken down while offline' });
  const again = await waitFor(() => log.request[1], { what: 'card shown again' });
  assert.equal(again.id, first.id);
  assert.equal(again.replayed, true);
  await waitFor(() => client.state === 'ready', { what: 'ready' });
  await client.answer(again.id, 'once');
  await waitFor(turnDone(log, sessionId), { what: 'turn complete' });
  assert.equal(lastOf(log, 'message.complete', sessionId).text, 'Done. I ran it (once).');
});

test('after a backend restart the chat is picked back up and the UI is told to refresh', async (t) => {
  const { client, log, mock } = await rig(t);
  const { sessionId } = await client.createSession();
  await client.submit(sessionId, 'first');
  await waitFor(turnDone(log, sessionId), { what: 'first turn' });
  mock.control.restartBackend();
  await waitFor(() => log.chat.some((e) => e.type === 'resync'), { timeout: 6000, what: 'resync' });
  await waitFor(() => client.state === 'ready', { what: 'ready again' });
  await client.submit(sessionId, 'after restart');
  await waitFor(turnDone(log, sessionId, 2), { what: 'second turn' });
  assert.equal(lastOf(log, 'message.complete', sessionId).text, 'You said: after restart');
});

test('a chat the gateway let go of is resumed transparently on submit', async (t) => {
  const { client, log, mock } = await rig(t);
  const { sessionId } = await client.createSession();
  await client.submit(sessionId, 'one');
  await waitFor(turnDone(log, sessionId), { what: 'first turn' });
  mock.control.reapAll(); // the gateway forgets the live chat while the socket stays up
  assert.equal(mock.control.liveSessions().length, 0);
  assert.equal(await client.submit(sessionId, 'two'), 'streaming');
  await waitFor(turnDone(log, sessionId, 2), { what: 'second turn' });
  assert.equal(lastOf(log, 'message.complete', sessionId).text, 'You said: two');
  assert.equal(lastOf(log, 'message.start', sessionId).sessionId, sessionId, 'the UI keeps its id');
});

test('expired cookie session is refreshed transparently on reconnect', async (t) => {
  const { client, log, mock } = await rig(t);
  const { sessionId } = await client.createSession();
  mock.clock.advance(13 * 3600 * 1000); // the 12 h access cookie is gone, the 30 d refresh cookie is not
  const before = mock.control.counters.refreshes;
  mock.control.dropAll();
  await waitFor(() => mock.control.counters.refreshes > before && client.state === 'ready', { timeout: 6000, what: 'reconnected through a refresh' });
  await client.submit(sessionId, 'still me');
  await waitFor(turnDone(log, sessionId), { what: 'turn complete' });
});

test('sign-in that has really run out: signed out, plain words, no retry storm', async (t) => {
  const { client, log, mock } = await rig(t);
  const before = mock.control.counters.tickets;
  mock.control.setFailAuth(true);
  mock.control.dropAll();
  await waitFor(() => client.state === 'signed-out', { what: 'signed out' });
  assert.equal(client.error, MSG.signInExpired);
  await sleep(300);
  assert.equal(mock.control.counters.tickets, before, 'stopped trying');
  assert.equal(client.state, 'signed-out');
  assert.ok(log.state.some((s) => s.state === 'reconnecting' || s.state === 'signed-out'));
  mock.control.setFailAuth(false);
});

test('closing the sign-in tab rejects with plain words', async (t) => {
  const { client, log } = await rig(t, { signedIn: false, browserOptions: { person: 'closes' } });
  await assert.rejects(client.signIn(), (e) => e.message === MSG.signInClosed && e.kind === 'cancelled');
  assert.equal(client.state, 'signed-out');
  assert.equal(client.error, MSG.signInClosed);
  assert.equal(log.state.map((s) => s.state).join(), 'signing-in,signed-out');
});

test('sign-in that nobody finishes times out', async (t) => {
  const { client } = await rig(t, { signedIn: false, browserOptions: { person: 'ignores' }, clientOptions: { signInTimeoutMs: 150 } });
  await assert.rejects(client.signIn(), (e) => e.message === MSG.signInTimeout);
  assert.equal(client.state, 'signed-out');
});

test('wrong password on the login page never signs in', async (t) => {
  const { client, browser } = await rig(t, { signedIn: false, browserOptions: { password: 'not-the-password' }, clientOptions: { signInTimeoutMs: 300 } });
  await assert.rejects(client.signIn(), (e) => e.message === MSG.signInTimeout);
  assert.equal(browser.jar.size, 0);
});

test('an unreachable dashboard gives an error state, plain words, and keeps trying', async (t) => {
  const mock = await startMock();
  const url = mock.url;
  await mock.close();
  const browser = makeBrowser(mock);
  const client = createHermesClient({ dashboard: url, fetch: browser.extensionFetch, WebSocket: browser.WebSocket, tabs: browser.tabs, storage: browser.storage, backoffBaseMs: 20, backoffCapMs: 40, fetchTimeoutMs: 500 });
  t.after(() => client.dispose());
  await assert.rejects(client.connect(), (e) => e.message === MSG.networkOnce && !/fetch|ECONN|refused/i.test(e.message));
  assert.equal(client.state, 'error');
  assert.equal(client.error, MSG.network);
});

test('silence from the gateway is noticed by the heartbeat and the client reconnects', async (t) => {
  const { client, log, mock } = await rig(t);
  mock.control.setSilent(true);
  await waitFor(() => client.state === 'reconnecting', { timeout: 5000, what: 'heartbeat deadline' });
  mock.control.setSilent(false);
  mock.control.dropAll();
  await waitFor(() => client.state === 'ready', { timeout: 6000, what: 'ready again' });
  assert.ok(log.state.some((s) => s.state === 'reconnecting'));
});

test('native sign-in is used when the browser withholds cookies, and tokens stay out of storage.local', async (t) => {
  const { client, browser, mock, log } = await rig(t, { browserOptions: { cookiesFromExtension: false }, signedIn: false });
  await client.signIn();
  await waitFor(() => client.state === 'ready', { timeout: 8000, what: 'ready via native sign-in' });
  assert.equal(browser.tabs.opened.length, 2, 'cookie attempt, then the token flow');
  assert.match(browser.tabs.opened[1].url, /\/auth\/native\/authorize\?/);
  const url = new URL(browser.tabs.opened[1].url);
  assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
  assert.match(url.searchParams.get('redirect_uri'), /^http:\/\/127\.0\.0\.1:\d+\//);
  assert.ok(url.searchParams.get('state'));
  const tokens = browser.storage.session.data.get('ccb.hermes.tokens');
  assert.ok(tokens.access && tokens.refresh && tokens.expiresAt);
  const localDump = JSON.stringify([...browser.storage.local.data]);
  assert.ok(!localDump.includes(tokens.access) && !localDump.includes(tokens.refresh));
  assert.equal(browser.storage.session.data.get('ccb.hermes.authMode'), 'native', 'a downgrade lasts for this browser session only');
  assert.equal(browser.storage.local.data.get('ccb.hermes.authMode'), undefined, 'and is never persisted, so the cookie sign-in is tried again next time');
  assert.deepEqual(browser.tabs.removed.length, 2);
  // the token flow keeps working: expire the access token, drop the socket, expect a refresh
  const { sessionId } = await client.createSession();
  const before = mock.control.counters.refreshes;
  mock.clock.advance(13 * 3600 * 1000);
  mock.control.dropAll();
  await waitFor(() => mock.control.counters.refreshes > before && client.state === 'ready', { timeout: 8000, what: 'refreshed and reconnected' });
  const rotated = browser.storage.session.data.get('ccb.hermes.tokens');
  assert.notEqual(rotated.access, tokens.access);
  await client.submit(sessionId, 'after refresh');
  await waitFor(turnDone(log, sessionId), { what: 'turn' });
});

test('native refresh token revoked: signed out with plain words', async (t) => {
  const { client, browser, mock } = await rig(t, { browserOptions: { cookiesFromExtension: false }, signedIn: false });
  await client.signIn();
  await waitFor(() => client.state === 'ready', { timeout: 8000, what: 'ready' });
  mock.control.setFailAuth(true);
  mock.clock.advance(13 * 3600 * 1000);
  mock.control.dropAll();
  await waitFor(() => client.state === 'signed-out', { timeout: 6000, what: 'signed out' });
  assert.equal(client.error, MSG.signInExpired);
  assert.equal(browser.storage.session.data.get('ccb.hermes.tokens'), undefined, 'dead tokens are dropped');
});

test('signOut ends the browser session and clears local state', async (t) => {
  const { client, browser, mock } = await rig(t);
  await client.signOut();
  assert.equal(client.state, 'signed-out');
  assert.equal(mock.control.socketCount(), 0);
  assert.equal(browser.jar.has('hermes_session_at'), false, 'server cleared the cookies');
  await assert.rejects(client.connect(), (e) => e.message === MSG.signedOut);
});

test('dispose refuses open approvals and goes quiet', async (t) => {
  const { client, log, mock } = await rig(t);
  const { sessionId, storedId } = await client.createSession();
  await client.submit(sessionId, 'approve it');
  const request = await waitFor(() => log.request[0], { what: 'approval request' });
  const seen = log.chat.length;
  await client.dispose();
  assert.deepEqual(log.requestdone.at(-1), { id: request.id, reason: 'refused' });
  await waitFor(() => mock.control.storedMessages(storedId).some((m) => m.role === 'assistant' && m.text === 'I did not run it.'), { what: 'agent heard a no' });
  await sleep(50);
  assert.equal(log.chat.length, seen, 'no events after dispose');
  await assert.rejects(client.connect(), (e) => e.message === MSG.disposed);
});

test('no credential is ever stored in storage.local, shown, put in a URL, or logged', async (t) => {
  const { client, browser, logLines, log, mock } = await rig(t, { browserOptions: { cookiesFromExtension: false }, signedIn: false });
  await client.signIn();
  await waitFor(() => client.state === 'ready', { timeout: 8000, what: 'ready' });
  const { sessionId } = await client.createSession();
  await client.submit(sessionId, 'approve it');
  await waitFor(() => log.request[0], { what: 'request' });
  mock.control.dropAll();
  await waitFor(() => client.state === 'ready' && log.request.length >= 2, { timeout: 8000, what: 'reconnect' });
  const secrets = [...browser.seen.secrets, TEST_PASSWORD];
  assert.ok(secrets.length >= 4, 'collected tickets and tokens to look for');
  const everything = JSON.stringify({
    local: [...browser.storage.local.data], localWrites: browser.storage.local.writes, logs: logLines, states: log.state,
    chat: log.chat, requests: log.request, wsUrls: browser.seen.wsUrls, error: client.error,
  });
  for (const secret of secrets) assert.ok(!everything.includes(secret), 'a credential leaked');
  // the ticket travels only as a subprotocol, which is where the mock reads it
  for (const protocols of browser.seen.protocols) assert.equal(protocols[0], 'hermes-gateway-v1');
  assert.ok(browser.seen.wsUrls.every((u) => !/ticket|token/i.test(u)));
});

test('every sentence the client can show is plain language', () => {
  const jargon = /\b(token|websocket|socket|rpc|json|http|https|cookie|api|server|session id|jsonrpc|oauth|pkce|gateway|handshake|ticket|bearer)\b/i;
  for (const [key, text] of Object.entries(MSG)) assert.ok(!jargon.test(text), `${key}: ${text}`);
});
