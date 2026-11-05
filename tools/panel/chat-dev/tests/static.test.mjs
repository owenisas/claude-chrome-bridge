// Scans the files the Chat view owns for things an extension page must never contain.
// (hermes-client.js and its helpers belong to the protocol agent and are not scanned here.)
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const chatDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../chat');
const OWNED = fs.readdirSync(chatDir).filter((f) => /^(chat(-[\w-]+)?|markdown)\.js$/.test(f));
const read = (f) => fs.readFileSync(path.join(chatDir, f), 'utf8');
const stripComments = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`\\])\/\/.*$/gm, '$1');

test('the files this view owns are the ones we expect', () => {
  for (const name of ['chat.js', 'chat-format.js', 'chat-model.js', 'chat-view.js', 'chat-composer.js', 'chat-sessions.js', 'markdown.js']) {
    assert.ok(OWNED.includes(name), `${name} missing`);
  }
});

test('no HTML string building, no code from strings, no inline script', () => {
  const banned = [
    [/\.innerHTML\b/, 'innerHTML'], [/\.outerHTML\b/, 'outerHTML'], [/insertAdjacentHTML/, 'insertAdjacentHTML'],
    [/document\.write/, 'document.write'], [/\beval\s*\(/, 'eval'], [/new\s+Function\b/, 'new Function'],
    [/setTimeout\s*\(\s*['"`]/, 'setTimeout with a string'], [/setInterval\s*\(\s*['"`]/, 'setInterval with a string'],
    [/<script/i, '<script'], [/\bon(click|load|error|mouse\w*)\s*=/i, 'inline handler'], [/createContextualFragment/, 'createContextualFragment'],
    [/DOMParser/, 'DOMParser'], [/srcdoc/, 'srcdoc'], [/\.setAttribute\(\s*['"]style['"]/, 'style attribute'],
  ];
  for (const file of OWNED) {
    const code = stripComments(read(file));
    for (const [pattern, name] of banned) assert.doesNotMatch(code, pattern, `${file} uses ${name}`);
  }
});

test('nothing here talks to the network except the config file, and imports stay inside the extension', () => {
  for (const file of OWNED) {
    const code = stripComments(read(file));
    assert.doesNotMatch(code, /\bXMLHttpRequest\b|\bnew\s+WebSocket\b|\bEventSource\b|\bsendBeacon\b/, `${file} opens its own connection`);
    const fetches = code.match(/\bfetch\s*\(([^)]*)\)/g) || [];
    for (const call of fetches) assert.match(call, /remote-config\.json/, `${file}: ${call}`);
    for (const m of code.matchAll(/\bimport\s*(?:[^'"()]*from\s*)?\(?\s*['"]([^'"]+)['"]/g)) {
      assert.match(m[1], /^\.{1,2}\//, `${file} imports ${m[1]}`);
    }
    assert.doesNotMatch(code, /['"`]https?:\/\/[a-z0-9]/i, `${file} hard-codes a web address`);
  }
});

test('the stylesheet loads nothing from outside', () => {
  const css = read('chat.css');
  assert.doesNotMatch(css, /@import|url\s*\(|@font-face/i);
  assert.doesNotMatch(css, /\b(box-shadow|text-shadow|filter\s*:\s*drop-shadow|backdrop-filter)\b/i, 'no shadows or blur');
  assert.doesNotMatch(css, /gradient\s*\(/i, 'no gradients');
  assert.doesNotMatch(css, /font-style\s*:\s*italic/i, 'no italic headers');
});

test('motion is switched off for people who ask for it', () => {
  assert.match(read('chat.css'), /prefers-reduced-motion:\s*reduce/);
});

test('shipped files contain no emoji and no em dashes', () => {
  for (const file of [...OWNED, 'chat.css']) {
    const text = read(file);
    assert.doesNotMatch(text, /\p{Extended_Pictographic}/u, `${file} has an emoji`);
    assert.doesNotMatch(text, /—/, `${file} has an em dash`);
  }
});
