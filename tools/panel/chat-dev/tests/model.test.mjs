import test from 'node:test';
import assert from 'node:assert/strict';
import { createThreadModel, HISTORY_LIMIT } from '../../chat/chat-model.js';

const S = 'live-1';
function fresh() {
  const model = createThreadModel();
  model.setSession(S);
  const log = [];
  model.on((e) => log.push(e));
  return { model, log };
}
const ev = (type, extra = {}) => ({ type, sessionId: S, ...extra });
const kinds = (model) => model.items.map((i) => i.kind);
const texts = (model) => model.items.filter((i) => i.kind === 'agent').map((i) => i.text);

test('a streamed reply becomes one agent item and finishes once', () => {
  const { model, log } = fresh();
  model.applyChat(ev('message.start', { messageId: 'm1' }));
  model.applyChat(ev('message.delta', { messageId: 'm1', text: 'Hel' }));
  model.applyChat(ev('message.delta', { messageId: 'm1', text: 'lo' }));
  assert.equal(model.items.length, 1);
  assert.equal(model.items[0].text, 'Hello');
  assert.equal(model.items[0].streaming, true);
  assert.equal(model.busy, true);
  model.applyChat(ev('message.complete', { messageId: 'm1', text: 'Hello there' }));
  assert.equal(model.items[0].text, 'Hello there');
  assert.equal(model.items[0].streaming, false);
  assert.equal(log.filter((e) => e.op === 'agent-done').length, 1);
  model.applyChat(ev('status', { busy: false }));
  assert.equal(model.busy, false);
});

test('events for another chat, or when no chat is open, are ignored', () => {
  const { model } = fresh();
  assert.equal(model.applyChat({ type: 'message.delta', sessionId: 'other', messageId: 'm', text: 'x' }), false);
  assert.equal(model.items.length, 0);
  const idle = createThreadModel();
  assert.equal(idle.applyChat({ type: 'message.delta', sessionId: S, messageId: 'm', text: 'x' }), false);
});

test('resync is not a thread event: the caller redraws from resumeSession', () => {
  const { model } = fresh();
  assert.equal(model.applyChat(ev('resync')), false);
  assert.equal(model.items.length, 0);
});

test('a delta with no start still shows', () => {
  const { model } = fresh();
  model.applyChat(ev('message.delta', { messageId: 'late', text: 'abc' }));
  assert.equal(model.items[0].text, 'abc');
});

// ---- one message id per turn: text on both sides of a tool keeps its order -------------------

test('text after a tool line starts a new bubble below it, under the same message id', () => {
  const { model } = fresh();
  model.applyChat(ev('message.start', { messageId: 'm1' }));
  model.applyChat(ev('message.delta', { messageId: 'm1', text: 'Let me check.' }));
  model.applyChat(ev('tool.start', { toolId: 't1', name: 'web_search', summary: 'Searching the web: weather' }));
  model.applyChat(ev('tool.complete', { toolId: 't1', name: 'web_search', ok: true, summary: 'Searching the web done' }));
  model.applyChat(ev('message.delta', { messageId: 'm1', text: '\n\nHere is the answer.' }));
  model.applyChat(ev('message.complete', { messageId: 'm1', text: 'Here is the answer.' }));
  assert.deepEqual(kinds(model), ['agent', 'tool', 'agent']);
  assert.deepEqual(texts(model), ['Let me check.', 'Here is the answer.']);
  assert.equal(model.items.every((i) => i.kind !== 'agent' || i.streaming === false), true);
});

test('an empty opening bubble is not reused above later tool lines', () => {
  const { model } = fresh();
  model.applyChat(ev('message.start', { messageId: 'm1' }));
  model.applyChat(ev('tool.start', { toolId: 't1', name: 'terminal', summary: 'Running a command' }));
  model.applyChat(ev('message.delta', { messageId: 'm1', text: 'Done.' }));
  model.applyChat(ev('message.complete', { messageId: 'm1', text: 'Done.' }));
  assert.deepEqual(kinds(model), ['tool', 'agent']);
});

test('a reply that only arrives in message.complete lands below the tool lines', () => {
  const { model } = fresh();
  model.applyChat(ev('message.start', { messageId: 'm1' }));
  model.applyChat(ev('tool.start', { toolId: 't1', name: 'terminal', summary: 'Running a command' }));
  model.applyChat(ev('tool.complete', { toolId: 't1', name: 'terminal', ok: true, summary: 'Running a command done' }));
  model.applyChat(ev('message.complete', { messageId: 'm1', text: 'Final answer.' }));
  assert.deepEqual(kinds(model), ['tool', 'agent']);
  assert.equal(model.items[1].text, 'Final answer.');
});

test('with several pieces, what streamed is kept and the final text does not duplicate it', () => {
  const { model } = fresh();
  model.applyChat(ev('message.start', { messageId: 'm1' }));
  model.applyChat(ev('message.delta', { messageId: 'm1', text: 'First part.' }));
  model.applyChat(ev('tool.start', { toolId: 't', name: 'x', summary: 'x' }));
  model.applyChat(ev('message.delta', { messageId: 'm1', text: '\n\nSecond part.' }));
  model.applyChat(ev('message.complete', { messageId: 'm1', text: 'First part.\n\nSecond part.' }));
  assert.deepEqual(texts(model), ['First part.', 'Second part.']);
});

test('the first words of a new piece start flush left', () => {
  const { model } = fresh();
  model.applyChat(ev('message.delta', { messageId: 'm1', text: '\n\n  Hello' }));
  assert.equal(model.items[0].text, 'Hello');
});

// ---- tools ----------------------------------------------------------------------------------

test('tool lines pair start and complete by id, in arrival order', () => {
  const { model } = fresh();
  model.applyChat(ev('message.delta', { messageId: 'm1', text: 'Let me check.' }));
  model.applyChat(ev('tool.start', { toolId: 't1', name: 'web_search', summary: 'Searching the web: weather in Hong Kong' }));
  model.applyChat(ev('tool.start', { toolId: 't2', name: 'read_file', summary: 'Reading a file: notes.txt' }));
  assert.deepEqual(kinds(model), ['agent', 'tool', 'tool']);
  assert.equal(model.items[1].status, 'running');
  model.applyChat(ev('tool.complete', { toolId: 't2', name: 'read_file', ok: false, summary: 'That step did not work.' }));
  model.applyChat(ev('tool.complete', { toolId: 't1', name: 'web_search', ok: true, summary: '5 results' }));
  assert.equal(model.items[1].status, 'done');
  assert.equal(model.items[1].summary, 'Searching the web: weather in Hong Kong', 'the start phrase is kept');
  assert.equal(model.items[1].done, '5 results');
  assert.equal(model.items[2].status, 'failed');
  assert.equal(model.items.length, 3);
});

test('a tool.complete with no start still makes a line', () => {
  const { model } = fresh();
  model.applyChat(ev('tool.complete', { toolId: 'x', name: 'terminal', ok: true, summary: 'Running a command done' }));
  assert.equal(model.items.length, 1);
  assert.equal(model.items[0].status, 'done');
});

// ---- the end of a turn ----------------------------------------------------------------------

test('when the turn ends nothing is left running and open questions close', () => {
  const { model } = fresh();
  model.applyChat(ev('tool.start', { toolId: 't1', name: 'browser_navigate', summary: 'Using the browser: example.com' }));
  model.addRequest({ id: 'r1', kind: 'approval', title: 'Run it?', body: '', choices: [{ value: 'y', label: 'Yes' }] });
  model.applyChat(ev('message.delta', { messageId: 'm', text: 'x' }));
  model.applyChat(ev('status', { busy: false }));
  assert.equal(model.items.find((i) => i.kind === 'tool').status, 'done');
  const request = model.items.find((i) => i.kind === 'request');
  assert.equal(request.status, 'closed');
  assert.equal(request.reason, 'cancelled');
  assert.equal(model.items.find((i) => i.kind === 'agent').streaming, false);
});

test('an empty reply leaves nothing behind', () => {
  const { model } = fresh();
  model.applyChat(ev('message.start', { messageId: 'e' }));
  model.applyChat(ev('message.complete', { messageId: 'e', text: '' }));
  assert.equal(model.items.length, 0);
});

test('an error ends the turn, adds one line, and does not repeat it', () => {
  const { model } = fresh();
  model.applyChat(ev('message.delta', { messageId: 'm', text: 'x' }));
  model.applyChat(ev('error', { message: 'Something went wrong with your agent.' }));
  model.applyChat(ev('error', { message: 'Something went wrong with your agent.' }));
  assert.equal(model.busy, false);
  assert.equal(model.items.filter((i) => i.kind === 'error').length, 1);
  assert.equal(model.items.find((i) => i.kind === 'agent').streaming, false);
});

test('a replayed reply is flagged, so the view does not read it out again', () => {
  const { model, log } = fresh();
  model.applyChat(ev('message.start', { messageId: 'm1', replayed: true }));
  model.applyChat(ev('message.delta', { messageId: 'm1', text: 'While you were away.', replayed: true }));
  model.applyChat(ev('message.complete', { messageId: 'm1', text: 'While you were away.', replayed: true }));
  assert.equal(log.find((e) => e.op === 'agent-done').replayed, true);
});

// ---- questions -------------------------------------------------------------------------------

test('a question stays in order, can be answered once, and is not duplicated', () => {
  const { model } = fresh();
  model.applyChat(ev('message.delta', { messageId: 'm', text: 'Before.' }));
  const first = model.addRequest({ id: 'r1', kind: 'clarify', title: 'Which one?', body: 'Pick.', choices: [{ value: 'a', label: 'A' }, { value: 'b', label: 'B', danger: true }] });
  assert.equal(model.addRequest({ id: 'r1', kind: 'clarify', title: 'again', choices: [] }), first);
  model.applyChat(ev('tool.start', { toolId: 't', name: 'x', summary: 's' }));
  assert.deepEqual(kinds(model), ['agent', 'request', 'tool']);
  assert.equal(first.choices[1].danger, true);
  assert.equal(model.hasOpenRequest, true);
  model.answerRequest('r1', 'A');
  assert.equal(first.status, 'answered');
  assert.equal(first.answer, 'A');
  assert.equal(first.by, 'you');
  model.answerRequest('r1', 'B');
  assert.equal(first.answer, 'A', 'a second answer changes nothing');
  assert.equal(model.hasOpenRequest, false);
});

test('private questions are masked, and the exact command is kept for the Details fold', () => {
  const { model } = fresh();
  const secret = model.addRequest({ id: 'r2', kind: 'secret', title: 'Key?', body: '', choices: [], masked: true });
  const sudo = model.addRequest({ id: 'r3', kind: 'sudo', title: 'Password?', body: '', choices: [] });
  const approval = model.addRequest({ id: 'r4', kind: 'approval', title: 'OK?', body: 'It wants to run a command.', detail: 'rm -rf /tmp/x', choices: [{ value: 'once', label: 'Allow once' }] });
  assert.equal(secret.masked, true);
  assert.equal(sudo.masked, true, 'sudo is masked even if the client forgot the flag');
  assert.equal(approval.masked, false);
  assert.equal(approval.detail, 'rm -rf /tmp/x');
  assert.deepEqual(secret.choices, []);
});

test('requestdone takes a card down with the right reason', () => {
  const { model } = fresh();
  const a = model.addRequest({ id: 'a', kind: 'approval', title: 'A', choices: [{ value: 'y', label: 'Y' }] });
  const b = model.addRequest({ id: 'b', kind: 'clarify', title: 'B', choices: [] });
  const c = model.addRequest({ id: 'c', kind: 'approval', title: 'C', choices: [{ value: 'y', label: 'Y' }] });
  model.closeRequest('a', 'answered');
  model.closeRequest('b', 'cancelled');
  model.closeRequest('c', 'refused');
  assert.deepEqual([a.status, a.by], ['answered', 'elsewhere']);
  assert.deepEqual([b.status, b.reason], ['closed', 'cancelled']);
  assert.deepEqual([c.status, c.reason], ['closed', 'refused']);
  model.closeRequest('missing', 'answered');   // no card, no problem
});

test('a card the person answered is not changed by the client confirming it', () => {
  const { model } = fresh();
  const a = model.addRequest({ id: 'a', kind: 'approval', title: 'A', choices: [{ value: 'y', label: 'Yes' }] });
  model.answerRequest('a', 'Yes');
  model.closeRequest('a', 'answered');
  assert.equal(a.by, 'you');
  assert.equal(a.answer, 'Yes');
});

test('a question lost with the connection reopens when the gateway lists it again', () => {
  const { model } = fresh();
  const request = { id: 'srq-1', kind: 'approval', title: 'OK?', body: '', choices: [{ value: 'once', label: 'Allow once' }] };
  const card = model.addRequest(request);
  model.closeRequest('srq-1', 'lost');
  assert.equal(card.status, 'closed');
  const again = model.addRequest({ ...request, replayed: true });
  assert.equal(again, card, 'the same card, in the same place');
  assert.equal(card.status, 'open');
  assert.equal(model.items.filter((i) => i.kind === 'request').length, 1);
});

test('a question that was withdrawn does not come back by itself', () => {
  const { model } = fresh();
  const card = model.addRequest({ id: 'x', kind: 'clarify', title: 'Q', choices: [] });
  model.closeRequest('x', 'cancelled');
  model.addRequest({ id: 'x', kind: 'clarify', title: 'Q', choices: [] });
  assert.equal(card.status, 'closed');
});

// ---- history and resuming --------------------------------------------------------------------

test('loading history maps roles, skips empty text and starts a clean thread', () => {
  const { model, log } = fresh();
  model.addUser('stale');
  model.loadHistory([
    { role: 'user', text: 'Hi' },
    { role: 'assistant', text: 'Hello!' },
    { role: 'tool', text: 'Running a command: ls', toolName: 'terminal' },
    { role: 'assistant', text: '   ' },
    { role: 'user', text: '' },
  ]);
  assert.deepEqual(kinds(model), ['user', 'agent', 'tool']);
  assert.equal(model.items[2].name, 'terminal');
  assert.equal(model.items[2].summary, 'Running a command: ls');
  assert.equal(model.items[2].status, 'done');
  assert.equal(log.at(-2).op, 'reset');
  assert.equal(model.busy, false);
});

test('a very long history keeps the latest messages and says so', () => {
  const { model } = fresh();
  const messages = Array.from({ length: HISTORY_LIMIT + 50 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', text: `m${i}` }));
  model.loadHistory(messages);
  assert.equal(model.items[0].kind, 'note');
  assert.equal(model.items.length, HISTORY_LIMIT + 1);
  assert.equal(model.items.at(-1).text, `m${HISTORY_LIMIT + 49}`);
});

test('opening a chat that is mid-turn shows the text so far, marks it busy and carries on in the same bubble', () => {
  const { model } = fresh();
  model.loadHistory([{ role: 'user', text: 'Tell me' }], { running: true, partial: 'The first half of' });
  assert.equal(model.busy, true);
  assert.deepEqual(kinds(model), ['user', 'agent']);
  assert.equal(model.items[1].streaming, true);
  // after a resume the client opens a fresh message id and sends only the new words
  model.applyChat(ev('message.start', { messageId: 'live-1-m1' }));
  model.applyChat(ev('message.delta', { messageId: 'live-1-m1', text: ' the answer' }));
  assert.equal(model.items.length, 2);
  assert.equal(model.items[1].text, 'The first half of the answer');
  model.applyChat(ev('message.complete', { messageId: 'live-1-m1', text: 'The first half of the answer, complete.' }));
  assert.equal(model.items.length, 2);
  assert.equal(model.items[1].text, 'The first half of the answer, complete.');
  model.applyChat(ev('status', { busy: false }));
  assert.equal(model.busy, false);
});

test('after a resume, a final text that holds only the new words does not wipe the text so far', () => {
  const { model } = fresh();
  model.loadHistory([{ role: 'user', text: 'Tell me' }], { running: true, partial: 'The first half of' });
  model.applyChat(ev('message.start', { messageId: 'm1' }));
  model.applyChat(ev('message.delta', { messageId: 'm1', text: ' the answer' }));
  model.applyChat(ev('message.complete', { messageId: 'm1', text: ' the answer' }));   // only what streamed after the resume
  assert.equal(model.items.length, 2);
  assert.equal(model.items[1].text, 'The first half of the answer');
});

test('running with no text yet shows busy and starts a new bubble when words arrive', () => {
  const { model } = fresh();
  model.loadHistory([{ role: 'user', text: 'Hi' }, { role: 'assistant', text: 'Old reply.' }], { running: true, partial: '' });
  assert.equal(model.busy, true);
  model.applyChat(ev('message.start', { messageId: 'n1' }));
  model.applyChat(ev('message.delta', { messageId: 'n1', text: 'New.' }));
  assert.deepEqual(texts(model), ['Old reply.', 'New.']);
});

test('a finished chat is never glued to by later text', () => {
  const { model } = fresh();
  model.loadHistory([{ role: 'assistant', text: 'Old reply.' }]);
  model.applyChat(ev('message.start', { messageId: 'n1' }));
  model.applyChat(ev('message.delta', { messageId: 'n1', text: 'New.' }));
  assert.deepEqual(texts(model), ['Old reply.', 'New.']);
});

test('once the person has sent something, the carried-on text is dropped', () => {
  const { model } = fresh();
  model.loadHistory([], { running: true, partial: 'Half' });
  model.addUser('next question');
  model.applyChat(ev('message.start', { messageId: 'n1' }));
  model.applyChat(ev('message.delta', { messageId: 'n1', text: 'Answer.' }));
  assert.deepEqual(texts(model), ['Half', 'Answer.']);
});

test('questions that are still waiting survive opening the chat (the client lists them during resume)', () => {
  const { model } = fresh();
  const card = model.addRequest({ id: 'r1', kind: 'secret', title: 'Key?', body: '', choices: [], masked: true, replayed: true });
  const closed = model.addRequest({ id: 'r0', kind: 'clarify', title: 'Old', body: '', choices: [] });
  model.closeRequest('r0', 'cancelled');
  model.loadHistory([{ role: 'user', text: 'Hi' }, { role: 'assistant', text: 'Hello' }], { running: true });
  assert.deepEqual(kinds(model), ['user', 'agent', 'request']);
  assert.equal(model.items[2], card);
  assert.equal(card.status, 'open');
  assert.equal(model.items.includes(closed), false, 'a closed one is history, not carried over');
});

test('a message the person sent can be noted, then removed if sending failed', () => {
  const { model, log } = fresh();
  const item = model.addUser('hello');
  model.setUserNote(item, 'Your agent will read this when it finishes.');
  assert.equal(item.note, 'Your agent will read this when it finishes.');
  model.removeItem(item);
  assert.equal(model.items.length, 0);
  assert.equal(log.at(-1).op, 'remove');
});

test('reset clears the thread and the busy state', () => {
  const { model, log } = fresh();
  model.applyChat(ev('tool.start', { toolId: 't', name: 'x', summary: '' }));
  assert.equal(model.busy, true);
  model.reset();
  assert.equal(model.items.length, 0);
  assert.equal(model.busy, false);
  assert.equal(log.some((e) => e.op === 'reset'), true);
});
