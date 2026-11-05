// Regression tests for the design and accessibility audit of the Chat tab (nine items).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createFakeDocument, find, walk } from './fake-dom.mjs';
import { createThreadModel } from '../../chat/chat-model.js';
import { createThreadView } from '../../chat/chat-view.js';
import { createComposer } from '../../chat/chat-composer.js';
import { createSessionsPanel } from '../../chat/chat-sessions.js';
import { renderMarkdown } from '../../chat/markdown.js';
import { placeholderFor, errorBody, CALM_UNREACHABLE } from '../../chat/chat-format.js';
import * as approvalsModule from '../../approvals.js';
import { wantsText, isRiskyTool, scopeText, waitingHosts } from '../../approvals.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const read = (file) => fs.readFileSync(path.join(here, file), 'utf8');
const css = read('../../chat/chat.css');
const rule = (selector) => {
  const at = css.indexOf(`${selector} {`);
  assert.ok(at > -1, `no rule for ${selector}`);
  return css.slice(at, css.indexOf('}', at));
};

const byClass = (root, name) => find(root, (n) => n.nodeType === 1 && n.className.split(/\s+/).includes(name));
const buttons = (root) => find(root, (n) => n.nodeType === 1 && n.tagName === 'button');

function setup(options = {}) {
  const document = createFakeDocument();
  const model = createThreadModel();
  model.setSession('live-1');
  const approvals = [];
  const view = createThreadView({
    document, model, settleMs: 0,
    approvalInfo: (toolType) => ({ wants: wantsText(toolType), scope: scopeText(toolType), risky: isRiskyTool(toolType) }),
    onAnswer: async () => {},
    onApproval: async (action, host) => { approvals.push([action, host]); },
    ...options,
  });
  return { document, model, view, approvals };
}
const site = (host, toolType = 'navigate') => ({ host, toolType });

// ================================================================================================
// 1. The site-request card
// ================================================================================================

test('1. approvals.js exports the helpers the card uses', () => {
  for (const name of ['wantsText', 'isRiskyTool', 'scopeText', 'waitingHosts']) assert.equal(typeof approvalsModule[name], 'function', name);
  assert.equal(isRiskyTool('read_page_content'), true);
  assert.equal(isRiskyTool('navigate'), false);
});

test('1. the choices are Not now, Allow for 1 hour, Always allow, in that order in the page and in the tab order', () => {
  const { view } = setup();
  view.setApprovals([site('example.com')]);
  const card = byClass(view.el, 'chat-card')[0];
  const all = buttons(card);
  assert.deepEqual(all.map((b) => b.textContent), ['Not now', 'Allow for 1 hour', 'Always allow']);
  // none has a positive tabindex, so the DOM order is the tab order
  assert.ok(all.every((b) => !b.hasAttribute('tabindex')));
  assert.match(all[0].className, /\bbtn-quiet\b/, 'Not now is the plain text-style button');
  assert.doesNotMatch(all[0].className, /primary/);
  assert.match(all[1].className, /\bbtn-primary\b/, 'Allow for 1 hour is the solid primary button');
  assert.equal(all[2].className, 'btn', 'Always allow is the quiet grey button: no primary, no quiet');
});

test('1. no button label carries the site name; each has an aria-label that does', () => {
  const { view } = setup();
  const longHost = `${'a'.repeat(70)}.example.com`;
  view.setApprovals([site('example.com'), site(longHost)]);
  const cards = byClass(view.el, 'chat-card');
  for (const [i, host] of ['example.com', longHost].entries()) {
    const all = buttons(cards[i]);
    assert.deepEqual(all.map((b) => b.textContent), ['Not now', 'Allow for 1 hour', 'Always allow'], 'the words never change, so nothing is truncated');
    assert.deepEqual(all.map((b) => b.getAttribute('aria-label')), [`Not now, ${host}`, `Allow for 1 hour, ${host}`, `Always allow, ${host}`]);
    for (const b of all) assert.ok(b.getAttribute('aria-label').startsWith(b.textContent), 'the visible words are the start of the spoken name');
  }
});

test('1. the card says what the agent can see, and keeps the subdomain line', () => {
  const { view } = setup();
  view.setApprovals([site('example.com')]);
  const card = byClass(view.el, 'chat-card')[0];
  assert.ok(card.textContent.includes("Your agent can read this site, including pages you're signed in to."));
  assert.ok(card.textContent.includes('Allowing a site also allows its subdomains.'));
  assert.equal(byClass(card, 'card-title')[0].textContent, 'Your agent wants to open example.com.');
});

test('1. a risky kind of request offers no "Always allow", and its plain explanation comes first', () => {
  for (const toolType of ['execute_javascript', 'read_page_content', 'read_network_requests', 'read_console_messages']) {
    const { view } = setup();
    view.setApprovals([site('bank.example.com', toolType)]);
    const card = byClass(view.el, 'chat-card')[0];
    assert.deepEqual(buttons(card).map((b) => b.textContent), ['Not now', 'Allow for 1 hour'], toolType);
    assert.equal(byClass(card, 'card-title')[0].textContent, wantsText(toolType), 'the explanation is the first line');
    assert.equal(card.children[0], byClass(card, 'card-title')[0]);
    assert.equal(byClass(card, 'chat-host')[0].textContent, 'bank.example.com', 'then the site');
    assert.ok(card.textContent.includes('You can only allow this for 1 hour.'));
    assert.ok(!card.textContent.includes('Always allow'));
  }
});

test('1. the ordinary kinds of request still offer "Always allow"', () => {
  for (const toolType of ['navigate', 'click', 'type', 'upload_image', 'domain_transition', 'remote_mcp', 'something-new', '']) {
    const { view } = setup();
    view.setApprovals([site('example.com', toolType)]);
    const labels = buttons(byClass(view.el, 'chat-card')[0]).map((b) => b.textContent);
    assert.equal(labels.includes('Always allow'), !isRiskyTool(toolType), toolType);
  }
});

test('1. with no word from approvals.js a site counts as risky: no "Always allow"', () => {
  const { view } = setup({ approvalInfo: undefined });
  view.setApprovals([site('example.com')]);
  assert.deepEqual(buttons(byClass(view.el, 'chat-card')[0]).map((b) => b.textContent), ['Not now', 'Allow for 1 hour']);
});

test('1. a risky request arriving behind a harmless one replaces the card, so "Always allow" cannot outlive it', async () => {
  const { view, approvals } = setup();
  view.setApprovals([site('example.com', 'navigate')]);
  const first = byClass(view.el, 'chat-card')[0];
  assert.ok(first.textContent.includes('Always allow'));
  view.setApprovals([site('example.com', 'read_page_content')]);
  const cards = byClass(view.el, 'chat-card');
  assert.equal(cards.length, 1);
  assert.notEqual(cards[0], first);
  assert.ok(!cards[0].textContent.includes('Always allow'));
  await buttons(cards[0])[1].click();
  assert.deepEqual(approvals, [['hour', 'example.com']]);
});

test('1. the answers map to the right actions', async () => {
  const { view, approvals } = setup();
  view.setApprovals([site('a.example'), site('b.example'), site('c.example')]);
  const cards = byClass(view.el, 'chat-card');
  await buttons(cards[0])[0].click();
  await buttons(cards[1])[1].click();
  await buttons(cards[2])[2].click();
  assert.deepEqual(approvals, [['refuse', 'a.example'], ['hour', 'b.example'], ['always', 'c.example']]);
});

test('1. waitingHosts keeps the riskiest request per site, which is what the panel hands the card', () => {
  const pending = [{ host: 'x.example', toolType: 'navigate', expiresInMs: 1000, requestId: '1' }, { host: 'x.example', toolType: 'execute_javascript', expiresInMs: 2000, requestId: '2' }];
  const [only] = waitingHosts(pending);
  assert.equal(only.toolType, 'execute_javascript');
  assert.equal(only.risky, true);
  const src = read('../../chat/chat.js');
  assert.ok(src.includes('approvals.waitingHosts') && src.includes('isRiskyTool') && src.includes('wantsText') && src.includes('scopeText'));
});

// ================================================================================================
// 2. Nothing moves when the box loses focus
// ================================================================================================

test('2. the composer hint is hidden with visibility, never display, so the composer keeps its height', () => {
  const hidden = rule('#view-chat .composer:not(:focus-within) .hint');
  assert.match(hidden, /visibility:\s*hidden/);
  assert.doesNotMatch(hidden, /display\s*:/);
  const everywhere = css.split('\n').filter((line) => /\.hint\b/.test(line));
  for (const line of everywhere) assert.doesNotMatch(line, /display:\s*none/, line);
});

test('2. the hint is still in the page for screen readers, and described by the box', () => {
  const doc = createFakeDocument();
  const composer = createComposer({ document: doc, onSend: async () => {}, onStop: async () => {} });
  const hint = byClass(composer.el, 'hint')[0];
  assert.equal(composer.input.getAttribute('aria-describedby'), hint.id);
  assert.equal(hint.hasAttribute('hidden'), false, 'not removed from the layout');
});

// ================================================================================================
// 3. One product with the Browser tab: shared tokens
// ================================================================================================

test('3. cards, header and gutters take their values from the shared tokens', () => {
  assert.match(rule('#view-chat .chat-card'), /padding:\s*var\(--ccb-card-pad\)/);
  assert.match(rule('#view-chat .chat-card'), /border-radius:\s*var\(--ccb-card-radius\)/);
  assert.match(rule('#view-chat .chat-card'), /var\(--c-edge\)/);
  assert.match(rule('#view-chat .who-name'), /font-size:\s*var\(--ccb-title-size\)/);
  for (const selector of ['#view-chat .thread', '#view-chat .composer', '#view-chat .stage']) assert.match(rule(selector), /var\(--ccb-gutter\)/, selector);
  assert.match(css, /--c-edge:\s*var\(--ccb-edge\)/);
});

test('3. the shared tokens are a documented block at the very top, on :root', () => {
  const top = css.slice(0, css.indexOf('#view-chat {'));
  assert.match(top, /SHARED TOKENS/);
  assert.match(top, /Browser tab adopts these same values/);
  for (const name of ['gutter', 'title-size', 'card-radius', 'card-pad', 'edge', 'surface', 'press']) assert.match(top, new RegExp(`--ccb-${name}:`), name);
});

test('3. "Not now" is a plain text-style button: no fill, no border, no underline, and it has a pressed state', () => {
  const quiet = rule('#view-chat .btn.btn-quiet');
  assert.match(quiet, /background:\s*transparent/);
  assert.match(quiet, /text-decoration:\s*none/);
  assert.match(rule('#view-chat .btn'), /border:\s*1px solid transparent/, 'the border is invisible');
  assert.match(rule('#view-chat .btn.btn-quiet:active'), /var\(--c-press\)/);
});

test('3. every pressed state uses the one dedicated pressed colour', () => {
  assert.match(rule('#view-chat .btn:active'), /background:\s*var\(--c-press\)/);
  for (const selector of ['#view-chat .jump:active', '#view-chat .md-copy:active', '#view-chat .session-row:active', '#view-chat button.tool-head:active']) {
    assert.match(rule(selector), /var\(--c-press\)/, selector);
  }
});

// ================================================================================================
// 4. The reconnecting placeholder fits at 320 px
// ================================================================================================

test('4. the reconnecting placeholder is short enough for one line', () => {
  assert.equal(placeholderFor('reconnecting'), 'Reconnecting… keep typing');
  for (const state of ['ready', 'reconnecting', 'signed-out', 'signing-in', 'connecting', 'error']) {
    assert.ok(placeholderFor(state).length <= 28, `${state}: ${placeholderFor(state)}`);
  }
});

// ================================================================================================
// 5. The error screen
// ================================================================================================

test('5. the error body is calm, second person, and does not repeat the title', () => {
  assert.equal(CALM_UNREACHABLE, "Check that you're on your home Wi-Fi and that no VPN is on. Then try again.");
  assert.equal(errorBody("I can't reach your agent right now. Check that your laptop is on the home Wi-Fi. I'll keep trying."), CALM_UNREACHABLE);
  assert.equal(errorBody("I'm trying to reconnect."), CALM_UNREACHABLE);
  assert.equal(errorBody(''), CALM_UNREACHABLE);
  assert.equal(errorBody(undefined), CALM_UNREACHABLE);
  assert.doesNotMatch(CALM_UNREACHABLE, /\bI\b|can't reach/i);
});

test('5. a message that is already addressed to the person is kept', () => {
  const tooNew = "Your agent was updated and this panel can't talk to it yet. Please ask the person who set it up for you.";
  assert.equal(errorBody(tooNew), tooNew);
  assert.equal(errorBody('It is Item 4 of the list.'), 'It is Item 4 of the list.', 'a word that only starts with I is not first person');
});

test('5. the error screen is built from the title and that one line', () => {
  const src = read('../../chat/chat.js');
  assert.ok(src.includes('errorBody(problem)'));
  assert.ok(src.includes('"Can\'t reach your agent."'));
  assert.ok(!/stage-error', problem \|\| /.test(src), 'no raw client sentence under the title');
});

// ================================================================================================
// 6. Heading levels
// ================================================================================================

test('6. no heading level is skipped: h1 is the header, everything else is h2', () => {
  const { model, view } = setup();
  model.addRequest({ id: 'q', kind: 'clarify', title: 'A question', body: '', choices: [{ value: 'x', label: 'X' }] });
  model.applyChat({ sessionId: 'live-1', type: 'message.delta', messageId: 'm', text: '# A heading\n\ntext\n\n###### Small heading' });
  return new Promise((resolve) => setTimeout(() => {
    const levels = [];
    walk(view.el, (n) => { if (n.nodeType === 1 && /^h[1-6]$/.test(n.tagName)) levels.push(n.tagName); });
    assert.deepEqual([...new Set(levels)], ['h2']);
    assert.equal(levels.length, 3);
    view.destroy();
    resolve();
  }, 120));
});

test('6. markdown headings are h2, and the chats list heading is h2 too', () => {
  const root = renderMarkdown('# One\n## Two\n### Three\n#### Four', { document: createFakeDocument() });
  assert.deepEqual(find(root, (n) => /^h\d$/.test(n.tagName || '')).map((n) => n.tagName), ['h2', 'h2', 'h2', 'h2']);
  const panel = createSessionsPanel({ document: createFakeDocument(), load: async () => [], onOpen() {}, onClose() {} });
  assert.equal(find(panel.el, (n) => n.nodeType === 1 && n.className === 'sessions-title')[0].tagName, 'h2');
  const src = read('../../chat/chat.js');
  assert.match(src, /h\(doc, 'h1', 'who-name'/, 'the header name is the one h1');
});

// ================================================================================================
// 7. The composer looks disabled while the chat list is open
// ================================================================================================

test('7. an inert composer has the inert attribute and a visible disabled look', () => {
  const composer = createComposer({ document: createFakeDocument(), onSend: async () => {}, onStop: async () => {} });
  composer.setInert(true);
  assert.equal(composer.el.hasAttribute('inert'), true);
  composer.setInert(false);
  assert.equal(composer.el.hasAttribute('inert'), false);
  assert.match(rule('#view-chat .composer[inert]'), /opacity:\s*\.\d+/);
  assert.match(rule('#view-chat .composer[inert] .input'), /cursor:\s*not-allowed/);
});

// ================================================================================================
// 8. The connection indicator is a dot and words
// ================================================================================================

test('8. the connection indicator has no capsule: no border, no radius, no padding', () => {
  const conn = rule('#view-chat .conn');
  assert.doesNotMatch(conn, /border/);
  assert.doesNotMatch(conn, /padding/);
  assert.match(conn, /display:\s*inline-flex/);
  assert.match(rule('#view-chat .dot'), /border-radius:\s*50%/, 'the dot itself stays round');
});

// ================================================================================================
// 9. The harness tells the truth about the real client
// ================================================================================================

test('9. harness approval data matches the real client: no "always", and "Don\'t allow" is not styled as risky', () => {
  const scenarios = read('../scenarios.js');
  assert.doesNotMatch(scenarios, /danger:\s*true/);
  assert.doesNotMatch(scenarios, /value:\s*'always'/);
  assert.doesNotMatch(scenarios, /label:\s*'Always allow'/);
  const fakeApprovals = read('../fake-approvals.js');
  assert.match(fakeApprovals, /export \{[^}]*wantsText[^}]*isRiskyTool[^}]*scopeText[^}]*waitingHosts[^}]*\} from '\/chat-dev\/approvals-real\.js'/);
  assert.match(read('../serve.mjs'), /'\/chat-dev\/approvals-real\.js': '\/approvals\.js'/);
});

test('9. the harness has a scenario for a risky site request', () => {
  const scenarios = read('../scenarios.js');
  assert.match(scenarios, /'approval-risky'/);
  assert.match(scenarios, /read_page_content/);
});

// ================================================================================================
// 10. Controls that used to inherit `white-space: nowrap` from the old global button rule
// ================================================================================================

test('10. "Jump to latest" and the other controls that lost the inherited nowrap now set it themselves', () => {
  for (const selector of ['#view-chat .jump', '#view-chat .md-copy', '#view-chat .tool-label', '#view-chat .session-when']) {
    assert.match(rule(selector), /white-space:\s*nowrap/, selector);
  }
  assert.match(css, /#view-chat \.head-actions \.btn, #view-chat \.input-row \.btn, #view-chat \.busy-row \.btn, #view-chat \.sessions-head \.btn \{ white-space: nowrap; \}/);
});

test('10. choice labels written by an agent may still wrap, so a long one is never cut off', () => {
  assert.match(rule('#view-chat .btn'), /white-space:\s*normal/);
});

test('10. the chat does not depend on any global button rule from remote-panel.css', () => {
  const browser = fs.readFileSync(path.join(here, '../../remote-panel.css'), 'utf8');
  const globalButton = browser.split('\n').filter((line) => /^button\b[^{]*\{[^}]*white-space/.test(line));
  assert.deepEqual(globalButton, [], 'a global button rule that sets white-space would leak into the chat again');
});
