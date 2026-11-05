// Pure pieces: event normalization, request mapping, JSON-RPC routing, plain-language helpers.
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildAnswer, createTurnState, describeServerRequest, normalizeEvent, normalizeHistory, refusalResult } from '../../panel/chat/hermes-events.js';
import { MSG, plainAgentError, plainRpcError, toolSucceeded, toolSummary, toolVerb } from '../../panel/chat/hermes-text.js';
import { createRpc, RpcError } from '../../panel/chat/jsonrpc.js';

const run = (turn, type, payload) => normalizeEvent(turn, { type, payload }, 'S');

test('a turn gets one message id; deltas and complete carry it; a null delta is a paragraph break', () => {
  const turn = createTurnState('rt1');
  const start = run(turn, 'message.start');
  assert.deepEqual(start, [{ type: 'message.start', sessionId: 'S', messageId: 'rt1-m1' }, { type: 'status', sessionId: 'S', busy: true, text: '' }]);
  assert.deepEqual(run(turn, 'message.delta', { text: 'Hello' }), [{ type: 'message.delta', sessionId: 'S', messageId: 'rt1-m1', text: 'Hello' }]);
  assert.deepEqual(run(turn, 'message.delta', { text: null }), [], 'a boundary is not text');
  assert.equal(run(turn, 'message.delta', { text: 'World' })[0].text, '\n\nWorld');
  assert.deepEqual(run(turn, 'message.delta', { text: '' }), []);
  const done = run(turn, 'message.complete', { text: 'Hello\n\nWorld', status: 'complete' });
  assert.deepEqual(done.map((e) => e.type), ['message.complete', 'status']);
  assert.equal(done[0].messageId, 'rt1-m1');
  assert.equal(done[1].busy, false);
  assert.equal(run(turn, 'message.start')[0].messageId, 'rt1-m2', 'next turn, next id');
});

test('a delta with no start opens the message (replay window began mid-turn)', () => {
  const turn = createTurnState('rt');
  const out = run(turn, 'message.delta', { text: 'tail' });
  assert.deepEqual(out.map((e) => e.type), ['message.start', 'message.delta']);
});

test('interim commentary is only added when it was not streamed already', () => {
  const turn = createTurnState('rt');
  run(turn, 'message.start');
  assert.deepEqual(run(turn, 'message.interim', { text: 'checking', already_streamed: true }), []);
  assert.equal(run(turn, 'message.interim', { text: 'checking', already_streamed: false })[0].text, 'checking');
});

test('a failed turn shows its plain account and clears busy; an empty failure gets a plain error', () => {
  const turn = createTurnState('rt');
  run(turn, 'message.start');
  const withText = run(turn, 'message.complete', { text: 'I could not reach my model.', status: 'error', error: 'HTTP 502 boom' });
  assert.deepEqual(withText.map((e) => e.type), ['message.complete', 'status']);
  run(turn, 'message.start');
  const empty = run(turn, 'message.complete', { text: '', status: 'error', error: 'HTTP 502 boom' });
  const error = empty.find((e) => e.type === 'error');
  assert.equal(error.message, MSG.agentProblem);
  assert.equal(error.detail, 'HTTP 502 boom');
  assert.doesNotMatch(error.message, /502|HTTP/);
});

test('status lines: heartbeat and process noise is dropped, compaction is reworded', () => {
  const turn = createTurnState('rt');
  assert.deepEqual(run(turn, 'status.update', { kind: 'heartbeat', text: 'tick' }), []);
  assert.deepEqual(run(turn, 'status.update', { kind: 'process', text: 'pid 4' }), []);
  assert.equal(run(turn, 'status.update', { kind: 'compacting', text: 'compressing context 40%' })[0].text, 'Tidying up the conversation…');
  assert.deepEqual(run(turn, 'status.update', { kind: 'status', text: 'Thinking…' }), [{ type: 'status', sessionId: 'S', busy: true, text: 'Thinking…' }]);
});

test('session errors are plain; a missing model gets its own sentence', () => {
  const turn = createTurnState('rt');
  const out = run(turn, 'error', { message: 'agent initialization failed: Traceback ... KeyError' });
  assert.equal(out[0].message, MSG.agentProblem);
  assert.match(out[0].detail, /Traceback/);
  assert.equal(plainAgentError({ message: 'provider not configured' }), MSG.noModel);
  assert.equal(plainAgentError({ code: 'provider_not_configured', message: 'x' }), MSG.noModel);
});

test('tool summaries: verbs, labels, success rules', () => {
  assert.equal(toolVerb('web_search'), 'Searching the web');
  assert.equal(toolVerb('mcp_claude-browser_navigate'), 'Using the browser');
  assert.equal(toolVerb('some_new_tool'), 'Using some new tool');
  assert.equal(toolSummary('terminal', 'ls -la', undefined), 'Running a command: ls -la');
  assert.equal(toolSummary('x', 'ignored', [{ text: 'Gmail: send email' }]), 'Gmail: send email');
  assert.equal(toolSummary('web_search', 'a'.repeat(200)).length <= 'Searching the web: '.length + 80, true);
  for (const bad of [{ success: false }, { ok: false }, { error: 'nope' }, { exit_code: 1 }, '{"success":false}']) assert.equal(toolSucceeded(bad), false, JSON.stringify(bad));
  for (const good of [{ success: true }, { exit_code: 0, error: null }, 'plain text', null, { data: [] }]) assert.equal(toolSucceeded(good), true, JSON.stringify(good));
});

test('history rows become {role,text,toolName?,at?}', () => {
  const rows = [
    { role: 'system', text: 'scaffolding' },
    { role: 'user', text: 'hi', timestamp: 1700000000.5 },
    { role: 'assistant', text: '  ' },
    { role: 'assistant', text: 'hello', row_id: 4 },
    { role: 'tool', name: 'web_search', context: 'cats', tool_call_id: 'c1', timestamp: 1700000002 },
    null,
  ];
  assert.deepEqual(normalizeHistory(rows), [
    { role: 'user', text: 'hi', at: 1700000000500 },
    { role: 'assistant', text: 'hello' },
    { role: 'tool', text: 'Searching the web: cats', toolName: 'web_search', at: 1700000002000 },
  ]);
  assert.deepEqual(normalizeHistory(undefined), []);
});

test('server requests: approvals keep only the choices the gateway allows, never "always", and always offer no', () => {
  const full = describeServerRequest('srq-1', 'approval', { command: 'rm x', description: 'Delete x', choices: ['once', 'session', 'always', 'deny'] });
  assert.deepEqual(full.entries[0].choices.map((c) => c.value), ['once', 'session', 'deny'], '"always" switches the safety check off for good, so it is never offered');
  const bare = describeServerRequest('srq-1', 'approval', { command: 'rm x' });
  assert.deepEqual(bare.entries[0].choices.map((c) => c.value), ['once', 'session', 'deny']);
  const narrow = describeServerRequest('srq-1', 'approval', { command: 'rm x', choices: ['once', 'deny'], smart_denied: true });
  assert.deepEqual(narrow.entries[0].choices.map((c) => c.value), ['once', 'deny']);
  assert.equal(narrow.entries[0].body, 'It wants to run a command on its own computer.');
  const noDeny = describeServerRequest('srq-1', 'approval', { choices: ['once'] });
  assert.equal(noDeny.entries[0].choices.at(-1).value, 'deny');
  assert.equal(noDeny.entries[0].choices.at(-1).danger, undefined, 'the safe choice is never styled as the dangerous one');
  assert.deepEqual(describeServerRequest('srq-2', 'preview.read', {}), { unsupported: 'decline' });
  assert.deepEqual(describeServerRequest('srq-2', 'sudo', { command: 'apt update' }), { unsupported: 'refuse' }, 'never shown, never answered with a password');
  const secret = describeServerRequest('srq-3', 'secret', { env_var: 'DEMO_KEY', prompt: 'Please sign in to Google with your password' });
  assert.equal(secret.entries[0].body, 'It asks for: DEMO_KEY.');
  assert.ok(!secret.entries[0].body.includes('Google'), 'free text from the agent is never repeated');
  const odd = describeServerRequest('srq-3', 'secret', { env_var: 'your password please!', prompt: 'x' });
  assert.ok(!odd.entries[0].body.includes('password please'));
  assert.deepEqual(describeServerRequest('srq-2', 'vault.code', {}), { unsupported: 'unknown' });
  assert.deepEqual(describeServerRequest('srq-2', 'clarify', { questions: [] }), { unsupported: 'unknown' });
});

test('answers: approval maps to a known choice or deny; clarify collects; sudo/secret carry a value; refusals never approve', () => {
  const approval = { method: 'approval', entries: describeServerRequest('a', 'approval', { choices: ['once', 'deny'] }).entries };
  assert.deepEqual(buildAnswer(approval, 'once'), { choice: 'once' });
  assert.deepEqual(buildAnswer(approval, 'always'), { choice: 'deny' }, 'not offered, so no');
  assert.deepEqual(buildAnswer(approval, undefined), { choice: 'deny' });
  const described = describeServerRequest('c', 'clarify', { questions: [{ qid: 'q1', question: 'A?', choices: ['x'] }, { qid: 'q2', question: 'B?', choices: null }] });
  assert.deepEqual(described.entries.map((e) => e.id), ['c#q1', 'c#q2']);
  const clarify = { method: 'clarify', entries: described.entries, answers: new Map([['c#q1', 'x']]) };
  assert.deepEqual(buildAnswer(clarify, 'y'), { answers: { q1: 'x', q2: null }, outcome: 'submitted' });
  assert.deepEqual(buildAnswer({ method: 'secret', entries: [] }, 'abc'), { value: 'abc' });
  assert.deepEqual(refusalResult('approval'), { choice: 'deny' });
  assert.deepEqual(refusalResult('clarify'), {});
  assert.deepEqual(refusalResult('sudo'), { value: '' });
  assert.deepEqual(refusalResult('secret'), { value: '' });
});

test('plain RPC errors by code', () => {
  assert.equal(plainRpcError(4009), MSG.busy);
  assert.equal(plainRpcError(5035), MSG.restarting);
  assert.equal(plainRpcError(-32601), MSG.unsupported);
  assert.equal(plainRpcError(4001), MSG.sessionGone);
  assert.equal(plainRpcError(1234), MSG.generic);
});

test('json-rpc channel: ids, responses, errors, timeouts, server requests, events, rejectAll', async () => {
  const sent = [];
  const events = [];
  const requests = [];
  const timers = { setTimeout: (...a) => setTimeout(...a), clearTimeout: (...a) => clearTimeout(...a) };
  const rpc = createRpc({ send: (f) => sent.push(f), timers, requestTimeoutMs: 80, onEvent: (p) => events.push(p), onServerRequest: (...a) => requests.push(a) });
  const a = rpc.request('x', { n: 1 });
  const b = rpc.request('y');
  assert.deepEqual(sent.map((f) => [f.jsonrpc, f.id, f.method]), [['2.0', 1, 'x'], ['2.0', 2, 'y']]);
  rpc.handleText(JSON.stringify({ jsonrpc: '2.0', id: 2, error: { code: 4001, message: 'session not found' } }));
  await assert.rejects(b, (e) => e instanceof RpcError && e.code === 4001 && e.message === 'session not found');
  rpc.handleText(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { ok: 1 } }));
  assert.deepEqual(await a, { ok: 1 });
  rpc.handleText(JSON.stringify({ jsonrpc: '2.0', method: 'event', params: { type: 'tool.start', session_id: 's' } }));
  assert.equal(events[0].type, 'tool.start');
  rpc.handleText(JSON.stringify({ jsonrpc: '2.0', id: 'srq-abc', method: 'approval', params: { session_id: 's' } }));
  assert.deepEqual(requests[0], ['srq-abc', 'approval', { session_id: 's' }]);
  rpc.respond('srq-abc', { choice: 'deny' });
  assert.deepEqual(sent.at(-1), { jsonrpc: '2.0', id: 'srq-abc', result: { choice: 'deny' } });
  rpc.fail('srq-abc', -32601, 'nope');
  assert.deepEqual(sent.at(-1), { jsonrpc: '2.0', id: 'srq-abc', error: { code: -32601, message: 'nope' } });
  assert.equal(rpc.handleText('not json'), null);
  assert.equal(rpc.handleText('[1,2]'), null);
  assert.equal(rpc.handleText('{"id":99,"result":1}').id, 99, 'unknown response id is ignored');
  await assert.rejects(rpc.request('slow'), (e) => e.code === 'timeout');
  const c = rpc.request('c');
  rpc.rejectAll(new Error('gone'));
  await assert.rejects(c, /gone/);
  assert.equal(rpc.pendingCount, 0);
  const broken = createRpc({ send: () => { throw new Error('socket closed'); }, timers, onEvent() {}, onServerRequest() {} });
  await assert.rejects(broken.request('z'), /socket closed/);
});
