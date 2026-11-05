// Runs the real thread view (chat-view.js) on the fake DOM: what a person actually sees on the cards.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createFakeDocument, find, walk } from './fake-dom.mjs';
import { createThreadModel } from '../../chat/chat-model.js';
import { createThreadView } from '../../chat/chat-view.js';
import { wantsText, isRiskyTool, scopeText } from '../../approvals.js';

const S = 'live-1';

function setup(overrides = {}) {
  const document = createFakeDocument();
  const model = createThreadModel();
  model.setSession(S);
  const answers = [];
  const approvals = [];
  const spoken = [];
  const view = createThreadView({
    document, model, settleMs: 0,   // these tests click straight away; security.test.mjs covers the settle delay
    approvalInfo: (toolType) => ({ wants: wantsText(toolType), scope: scopeText(toolType), risky: isRiskyTool(toolType) }),   // the real helpers, so a rename in approvals.js breaks these tests
    announce: (t) => spoken.push(t),
    onAnswer: async (item, value, label) => { answers.push({ id: item.requestId, value, label }); model.answerRequest(item.requestId, label); },
    onApproval: async (action, host) => { approvals.push([action, host]); },
    ...overrides,
  });
  return { document, model, view, answers, approvals, spoken };
}

const byClass = (root, name) => find(root, (n) => n.nodeType === 1 && n.className.split(/\s+/).includes(name));
const buttons = (root) => find(root, (n) => n.nodeType === 1 && n.tagName === 'button');
const labels = (root) => buttons(root).map((b) => b.textContent.replace(/ \(risky choice\)$/, ''));
const cardButtons = (view) => byClass(view.el, 'chat-card').flatMap((c) => buttons(c));   // not the Jump to latest control

const APPROVAL = {
  id: 'srq-1', kind: 'approval', title: 'Your agent wants to do something', body: 'It wants to run a command on its own computer.',
  detail: 'find ~/Downloads/old-tmp -type f -mtime +90 -delete',
  choices: [
    { value: 'once', label: 'Allow once' }, { value: 'session', label: 'Allow for this chat' },
    { value: 'always', label: 'Always allow' }, { value: 'deny', label: "Don't allow" },
  ],
};

test('an approval shows the exact command, always visible and above the buttons', () => {
  const { model, view } = setup();
  model.addRequest(APPROVAL);
  const card = byClass(view.el, 'chat-card')[0];
  const kids = card.children;
  const labelAt = kids.findIndex((k) => k.className === 'card-label');
  const commandAt = kids.findIndex((k) => k.className === 'card-command');
  const actionsAt = kids.findIndex((k) => k.className === 'card-actions');
  assert.equal(kids[labelAt].textContent, 'Your agent wants to run:');
  assert.equal(kids[commandAt].tagName, 'pre');
  assert.equal(kids[commandAt].textContent, APPROVAL.detail);
  assert.ok(labelAt < commandAt && commandAt < actionsAt, 'label, then command, then buttons');
  assert.equal(kids[commandAt].hasAttribute('hidden'), false, 'never behind a disclosure');
  assert.equal(kids[commandAt].getAttribute('tabindex'), '0', 'it can scroll, so the keyboard reaches it');
  assert.equal(kids[commandAt].getAttribute('aria-labelledby'), kids[labelAt].id);
  assert.equal(find(card, (n) => n.nodeType === 1 && n.getAttribute('aria-expanded') !== null).length, 0, 'no Details fold');
  assert.ok(!card.textContent.includes('Details'));
});

test('an approval offers only the choices the client gives, and never "always"', () => {
  const { model, view } = setup();
  model.addRequest(APPROVAL);
  assert.deepEqual(labels(byClass(view.el, 'chat-card')[0]), ['Allow once', 'Allow for this chat', "Don't allow"]);
  const deny = cardButtons(view).find((b) => b.textContent.startsWith("Don't allow"));
  assert.ok(!deny.className.includes('btn-danger'), "the real client does not style \"Don't allow\" as risky, so neither do we");
});

test('a choice the client does flag as risky is still styled and announced that way', () => {
  const { model, view } = setup();
  model.addRequest({ id: 'x', kind: 'clarify', title: 'Q', body: '', choices: [{ value: 'a', label: 'Fine' }, { value: 'b', label: 'Delete it', danger: true }] });
  const risky = cardButtons(view).find((b) => b.textContent.startsWith('Delete it'));
  assert.ok(risky.className.includes('btn-danger'));
  assert.ok(risky.textContent.includes('(risky choice)'), 'said to a screen reader too');
});

test('a card with no command shows just its words', () => {
  const { model, view } = setup();
  model.addRequest({ id: 'r', kind: 'approval', title: 'OK?', body: 'It needs your OK before it goes on.', choices: [{ value: 'once', label: 'Allow once' }] });
  assert.equal(byClass(view.el, 'card-command').length, 0);
  assert.equal(byClass(view.el, 'card-label').length, 0);
});

test('a command is plain text even when it looks like markup', () => {
  const { model, view } = setup();
  model.addRequest({ ...APPROVAL, id: 'x', title: '<img src=x onerror=alert(1)>', body: '<script>alert(1)</script>', detail: 'echo "<b>hi</b>" | sh' });
  const tags = new Set();
  walk(view.el, (n) => { if (n.nodeType === 1) tags.add(n.tagName); });
  for (const bad of ['img', 'script', 'b', 'iframe', 'svg']) assert.ok(!tags.has(bad), `<${bad}> created`);
  assert.equal(byClass(view.el, 'card-command')[0].textContent, 'echo "<b>hi</b>" | sh');
});

test('a private question shows its words as given, a masked field and the fixed warning under it', () => {
  const { model, view } = setup();
  model.addRequest({ id: 's', kind: 'secret', title: 'Your agent needs a secret key', body: 'It is asking for a private value.', choices: [], masked: true });
  const card = byClass(view.el, 'chat-card')[0];
  assert.equal(byClass(card, 'card-title')[0].textContent, 'Your agent needs a secret key');
  assert.equal(byClass(card, 'card-body')[0].textContent, 'It is asking for a private value.');
  const input = find(card, (n) => n.nodeType === 1 && n.tagName === 'input')[0];
  assert.equal(input.getAttribute('type'), 'password');
  assert.equal(input.getAttribute('autocomplete'), 'off');
  const form = byClass(card, 'card-form')[0];
  const kids = form.children;
  const hintAt = kids.findIndex((k) => k.className === 'card-hint');
  assert.equal(kids[hintAt].textContent, 'Only type this if you started this request. Never type a website password here.');
  assert.equal(kids[0], input, 'the warning is right under the field');
  assert.equal(hintAt, 1);
  assert.deepEqual(labels(card), ['Send', 'Skip']);
});

test('a plain typed question is a normal text box, with the same fixed warning under it', () => {
  const { model, view } = setup();
  model.addRequest({ id: 'c', kind: 'clarify', title: 'Your agent has a question', body: 'What name?', choices: [] });
  const input = find(view.el, (n) => n.nodeType === 1 && n.tagName === 'input')[0];
  assert.equal(input.getAttribute('type'), 'text');
  assert.equal(byClass(view.el, 'card-hint').length, 1);
  assert.equal(byClass(view.el, 'card-hint')[0].textContent, 'Only type this if you started this request. Never type a website password here.');
  assert.deepEqual(labels(byClass(view.el, 'chat-card')[0]), ['Send']);
});

test('an answer is passed on, and a private answer is never shown afterwards', async () => {
  const { model, view, answers } = setup();
  model.addRequest({ id: 's', kind: 'secret', title: 'Key', body: '', choices: [], masked: true });
  const card = byClass(view.el, 'chat-card')[0];
  const input = find(card, (n) => n.tagName === 'input')[0];
  input.value = 'hunter2';
  const form = byClass(card, 'card-form')[0];
  for (const fn of form.listeners.get('submit')) fn({ preventDefault() {} });
  await new Promise((r) => setTimeout(r, 5));
  assert.deepEqual(answers, [{ id: 's', value: 'hunter2', label: '' }]);
  const done = byClass(view.el, 'card-done')[0];
  assert.equal(done.textContent, 'You answered.');
  assert.ok(!view.el.textContent.includes('hunter2'));
});

test('skipping a private question answers with an empty value, and says so', async () => {
  const { model, view, answers } = setup();
  model.addRequest({ id: 's', kind: 'secret', title: 'Key', body: '', choices: [], masked: true });
  const skip = cardButtons(view).find((b) => b.textContent === 'Skip');
  await skip.click();
  assert.deepEqual(answers, [{ id: 's', value: '', label: null }]);
  assert.equal(byClass(view.el, 'card-done')[0].textContent, 'You skipped this.');
});

test('an empty typed answer is not sent', async () => {
  const { model, view, answers } = setup();
  model.addRequest({ id: 'c', kind: 'clarify', title: 'Q', body: '', choices: [] });
  const form = byClass(view.el, 'card-form')[0];
  find(form, (n) => n.tagName === 'input')[0].value = '   ';
  for (const fn of form.listeners.get('submit')) fn({ preventDefault() {} });
  await new Promise((r) => setTimeout(r, 5));
  assert.deepEqual(answers, []);
});

test('each way a card can be taken down has its own plain sentence', () => {
  const { model, view } = setup();
  const make = (id) => model.addRequest({ id, kind: 'approval', title: id, body: '', choices: [{ value: 'once', label: 'Allow once' }] });
  for (const id of ['a', 'b', 'c', 'd']) make(id);
  model.closeRequest('a', 'answered');
  model.closeRequest('b', 'cancelled');
  model.closeRequest('c', 'refused');
  model.closeRequest('d', 'lost');
  const lines = byClass(view.el, 'card-done').map((n) => n.textContent);
  assert.deepEqual(lines, [
    'This was answered somewhere else.',
    'Your agent no longer needs an answer.',
    'Your agent was told no.',
    'The connection dropped before you answered. If your agent still needs this, it will ask again.',
  ]);
  assert.equal(cardButtons(view).length, 0, 'no live buttons are left on a closed card');
});

test('a card lost with the connection comes back in place when listed again', () => {
  const { model, view } = setup();
  model.addRequest(APPROVAL);
  model.closeRequest('srq-1', 'lost');
  assert.equal(byClass(view.el, 'card-command').length, 0);
  model.addRequest({ ...APPROVAL, replayed: true });
  assert.equal(byClass(view.el, 'chat-card').length, 1);
  assert.equal(byClass(view.el, 'card-command')[0].textContent, APPROVAL.detail);
});

test('the thread keeps the order things happened, even with one message id for the whole turn', () => {
  const { model, view } = setup();
  const ev = (type, extra) => model.applyChat({ type, sessionId: S, ...extra });
  model.addUser('Find the ferry times.');
  ev('message.start', { messageId: 'm1' });
  ev('message.delta', { messageId: 'm1', text: 'Let me look.' });
  ev('tool.start', { toolId: 't1', name: 'web_search', summary: 'Searching the web: ferry times' });
  ev('tool.complete', { toolId: 't1', name: 'web_search', ok: true, summary: '6 results' });
  ev('message.delta', { messageId: 'm1', text: '\n\nThe ferry runs every 10 minutes.' });
  ev('message.complete', { messageId: 'm1', text: 'The ferry runs every 10 minutes.' });
  // the view draws streaming text a moment later
  return new Promise((resolve) => setTimeout(() => {
    const order = view.el.children[0].children[0].children.filter((n) => /\b(msg|tool)\b/.test(n.className)).map((n) => n.className.split(' ')[0] + ':' + n.className.split(' ')[1]);
    assert.deepEqual(order.map((o) => o.split(':')[0] + (o.includes('msg-user') ? ':user' : o.includes('msg-agent') ? ':agent' : '')), ['msg:user', 'msg:agent', 'tool', 'msg:agent']);
    const agents = byClass(view.el, 'msg-agent').map((n) => n.textContent.replace('Your agent said: ', ''));
    assert.deepEqual(agents, ['Let me look.', 'The ferry runs every 10 minutes.']);
    resolve();
  }, 120));
});

test('a tool line opens only when there is more to read', () => {
  const { model, view } = setup();
  const ev = (type, extra) => model.applyChat({ type, sessionId: S, ...extra });
  ev('tool.start', { toolId: 'a', name: 'web_search', summary: 'Searching the web: cats' });
  ev('tool.complete', { toolId: 'a', name: 'web_search', ok: true, summary: 'Searching the web done' });
  ev('tool.start', { toolId: 'b', name: 'web_search', summary: 'Searching the web: dogs' });
  ev('tool.complete', { toolId: 'b', name: 'web_search', ok: true, summary: '6 results' });
  return new Promise((resolve) => setTimeout(() => {
    const heads = byClass(view.el, 'tool-head');
    assert.equal(heads[0].tagName, 'div', 'nothing more to say: not a control');
    assert.equal(heads[1].tagName, 'button');
    assert.equal(heads[1].getAttribute('aria-expanded'), 'false');
    resolve();
  }, 120));
});

test('site cards offer Not now, Allow for 1 hour and Always allow, and pass the choice on', async () => {
  const { view, approvals } = setup();
  view.setApprovals(['example.com', 'example.com', 'maps.example.org', 'third.example']);
  const cards = byClass(view.el, 'chat-card');
  assert.equal(cards.length, 3, 'one card per site');
  assert.deepEqual(labels(cards[0]), ['Not now', 'Allow for 1 hour', 'Always allow']);
  assert.equal(byClass(cards[0], 'chat-host')[0].textContent, 'example.com');
  await buttons(cards[0])[1].click();
  await buttons(cards[1])[0].click();
  await buttons(cards[2])[2].click();
  assert.deepEqual(approvals, [['hour', 'example.com'], ['refuse', 'maps.example.org'], ['always', 'third.example']]);
  view.setApprovals(['maps.example.org']);
  assert.equal(byClass(view.el, 'chat-card').length, 1, 'answered anywhere: the card goes');
  view.setApprovals([]);
  assert.equal(byClass(view.el, 'chat-card').length, 0);
});

test('a site name is plain text even if it looks like markup', () => {
  const { view } = setup();
  view.setApprovals(['<img src=x onerror=alert(1)>.example']);
  assert.equal(find(view.el, (n) => n.nodeType === 1 && n.tagName === 'img').length, 0);
  assert.equal(byClass(view.el, 'chat-host')[0].textContent, '<img src=x onerror=alert(1)>.example');
});
