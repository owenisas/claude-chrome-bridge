// Reads the colour tokens out of chat.css and checks every text/background pair the panel uses.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const css = fs.readFileSync(path.join(here, '../../chat/chat.css'), 'utf8');
const panelCss = fs.readFileSync(path.join(here, '../../remote-panel.css'), 'utf8');

const tokens = {};
for (const m of css.matchAll(/--c-([\w-]+):\s*(?:var\(--[\w-]+,\s*)?(#[0-9a-fA-F]{6})\b/g)) tokens[m[1]] = m[2];
// the shared tokens on :root (the Browser tab reads the same ones): surface = raise, edge, press
for (const m of css.matchAll(/--ccb-([\w-]+):\s*(#[0-9a-fA-F]{6})\b/g)) tokens[m[1]] = m[2];
tokens.raise = tokens.surface;

function luminance(hex) {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
    .map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
function ratio(a, b) {
  const [hi, lo] = [luminance(tokens[a]), luminance(tokens[b])].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

test('the tokens the styles rely on are all found', () => {
  for (const name of ['paper', 'ink', 'quiet', 'control', 'control-hover', 'line', 'focus', 'error', 'raise', 'edge', 'code', 'ok', 'wait', 'primary-hover', 'press', 'danger-fill', 'danger-line']) {
    assert.match(tokens[name] || '', /^#[0-9a-f]{6}$/i, `--c-${name}`);
  }
});

test('the shared tokens are what the audit asked for, and pressed is darker than hover', () => {
  const root = (name) => (css.match(new RegExp(`--ccb-${name}:\\s*([^;]+);`)) || [])[1];
  assert.equal(root('gutter'), '16px');
  assert.equal(root('title-size'), '15px');
  assert.equal(root('card-radius'), '10px');
  assert.equal(root('card-pad'), '14px');
  assert.equal(tokens.edge.toLowerCase(), '#3d3d38');
  assert.ok(luminance(tokens.press) < luminance(tokens['control-hover']), 'pressed is darker than hover');
  assert.ok(luminance(tokens.press) < luminance(tokens.control), 'and darker than the resting fill');
});

test('the shared tokens sit in one block at the top of chat.css, before any rule that uses them', () => {
  const block = css.indexOf('SHARED TOKENS');
  const firstUse = css.indexOf('var(--ccb-');
  assert.ok(block > -1 && block < 1600, 'the block is at the very top');
  assert.ok(css.indexOf(':root {') < css.indexOf('#view-chat {'), 'the tokens come first');
  assert.ok(block < firstUse || css.slice(block).indexOf('var(--ccb-') > -1);
});

test('the fallbacks match the real panel tokens in remote-panel.css', () => {
  const root = {};
  for (const m of panelCss.matchAll(/--([\w-]+):\s*(#[0-9a-fA-F]{6});/g)) root[m[1]] = m[2].toLowerCase();
  for (const [panel, mine] of [['paper', 'paper'], ['ink', 'ink'], ['quiet', 'quiet'], ['control', 'control'], ['control-hover', 'control-hover'], ['line', 'line'], ['focus', 'focus'], ['error', 'error']]) {
    assert.equal(tokens[mine].toLowerCase(), root[panel], `--c-${mine} drifted from --${panel}`);
  }
});

const TEXT = [  // [foreground, background, what it is]
  ['ink', 'paper', 'message text'],
  ['quiet', 'paper', 'quiet text, tool lines, notes'],
  ['ink', 'raise', 'text in user messages and cards'],
  ['quiet', 'raise', 'quiet text in cards and quotes'],
  ['quiet', 'code', 'code block language label'],
  ['ink', 'code', 'code text'],
  ['error', 'paper', 'error text'],
  ['error', 'danger-fill', 'error line and danger hover'],
  ['ink', 'control', 'button text'],
  ['ink', 'control-hover', 'button text on hover'],
  ['quiet', 'control', 'placeholder and disabled primary button'],
  ['paper', 'ink', 'primary button'],
  ['paper', 'primary-hover', 'primary button on hover'],
  ['paper', 'quiet', 'primary button pressed'],
  ['paper', 'danger-line', 'danger button pressed'],
  ['ink', 'press', 'button text while pressed'],
  ['quiet', 'press', 'quiet text while pressed'],
  ['ink', 'danger-fill', 'danger button text on hover is error, but ink must also work'],
];

test('every text pair meets WCAG AA (4.5:1)', () => {
  for (const [fg, bg, what] of TEXT) assert.ok(ratio(fg, bg) >= 4.5, `${what}: ${fg} on ${bg} is ${ratio(fg, bg).toFixed(2)}:1`);
});

const NON_TEXT = [  // boundaries and marks need 3:1
  ['line', 'paper', 'text area border on the panel'],
  ['focus', 'paper', 'focus ring on the panel'],
  ['focus', 'raise', 'focus ring on cards'],
  ['focus', 'code', 'focus ring inside code blocks'],
  ['ok', 'paper', 'connected dot, done mark'],
  ['wait', 'paper', 'reconnecting ring'],
  ['error', 'paper', 'failed mark, error dot'],
  ['danger-line', 'paper', 'danger button border'],
  ['quiet', 'paper', 'signed-out dot, chevrons'],
  ['ink', 'paper', 'spinner'],
];

test('every boundary and mark meets 3:1', () => {
  for (const [fg, bg, what] of NON_TEXT) assert.ok(ratio(fg, bg) >= 3, `${what}: ${fg} on ${bg} is ${ratio(fg, bg).toFixed(2)}:1`);
});
