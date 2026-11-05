import test from 'node:test';
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { createFakeDocument, serialize, walk, find, depthOf } from './fake-dom.mjs';
import { renderMarkdown, createMarkdownView, safeHttpUrl, parseMarkdown } from '../../chat/markdown.js';

const TAGS = new Set(['p', 'br', 'strong', 'em', 'del', 'code', 'pre', 'a', 'ul', 'ol', 'li', 'blockquote', 'h2', 'hr',
  'table', 'thead', 'tbody', 'tr', 'th', 'td', 'div', 'span', 'button']);
const ATTRS = new Set(['class', 'href', 'target', 'rel', 'type', 'aria-label', 'role', 'tabindex', 'start', 'data-align']);

function render(text, options = {}) {
  const document = createFakeDocument();
  return { document, root: renderMarkdown(text, { document, ...options }) };
}

/** Every rule markdown.js promises about its output, checked on a real tree. */
function audit(root) {
  walk(root, (node) => {
    if (node.nodeType !== 1) return;
    assert.ok(TAGS.has(node.tagName), `unexpected element <${node.tagName}>`);
    for (const [name, value] of node.attributes) {
      assert.ok(ATTRS.has(name), `unexpected attribute ${name}`);
      assert.ok(!name.startsWith('on'), `event handler attribute ${name}`);
      assert.notEqual(name, 'style');
      if (name === 'href') {
        assert.equal(node.tagName, 'a');
        assert.match(value, /^https?:\/\//, `unsafe href ${value}`);
        const url = new URL(value);
        assert.equal(url.username + url.password, '');
        assert.equal(node.getAttribute('target'), '_blank');
        assert.match(node.getAttribute('rel'), /noopener/);
        assert.match(node.getAttribute('rel'), /noreferrer/);
      }
    }
  });
}

const text = (root) => root.textContent;
const tags = (root, tag) => find(root, (n) => n.nodeType === 1 && n.tagName === tag);

// ---- what it renders ----------------------------------------------------------------------

test('paragraphs, line breaks, bold, italic, strike and inline code', () => {
  const { root } = render('Hello **bold** and *soft* and ~~gone~~ and `code`.\nNext line.\n\nSecond paragraph.');
  audit(root);
  assert.equal(tags(root, 'p').length, 2);
  assert.equal(tags(root, 'strong')[0].textContent, 'bold');
  assert.equal(tags(root, 'em')[0].textContent, 'soft');
  assert.equal(tags(root, 'del')[0].textContent, 'gone');
  assert.equal(tags(root, 'code')[0].textContent, 'code');
  assert.equal(tags(root, 'br').length, 1);
});

test('snake_case and stray markers stay plain text', () => {
  const { root } = render('use my_variable_name and 2 * 3 * 4 and **unclosed');
  audit(root);
  assert.equal(tags(root, 'em').length, 0);
  assert.equal(tags(root, 'strong').length, 0);
  assert.equal(text(root), 'use my_variable_name and 2 * 3 * 4 and **unclosed');
});

test('backslash escapes keep a marker literal', () => {
  const { root } = render('\\*not italic\\* and \\[not a link\\](https://example.com)');
  audit(root);
  assert.equal(tags(root, 'em').length, 0);
  assert.ok(text(root).startsWith('*not italic* and [not a link]('));
  assert.equal(tags(root, 'a').length, 1, 'only the bare address in the parentheses becomes a link');
});

test('headings render small, all as h2 so no level is skipped under the header h1', () => {
  const { root } = render('# One\n## Two\n###### Six\n####### seven');
  audit(root);
  assert.equal(tags(root, 'h2').length, 3);
  assert.equal(tags(root, 'h1').length + tags(root, 'h3').length + tags(root, 'h4').length, 0);
  assert.match(text(root), /####### seven/);
});

test('lists: bullets, numbers with a start, and nesting', () => {
  const { root } = render('- one\n- two\n  - inner a\n  - inner b\n- three\n\n3. third\n4. fourth');
  audit(root);
  assert.equal(tags(root, 'ul').length, 2);
  assert.equal(tags(root, 'ol').length, 1);
  assert.equal(tags(root, 'ol')[0].getAttribute('start'), '3');
  assert.equal(tags(root, 'li').length, 7);
  const [outer, inner] = tags(root, 'ul');
  assert.ok(outer.contains(inner), 'the second bullet list sits inside the first');
  assert.equal(tags(inner, 'li').length, 2);
});

test('numbered list straight after a sentence, as models write it', () => {
  const { root } = render('Steps:\n1. Open it\n2. Close it');
  assert.equal(tags(root, 'ol').length, 1);
  assert.equal(tags(root, 'li').length, 2);
});

test('blockquote and rule', () => {
  const { root } = render('> quoted **text**\n> more\n\n---\n\nafter');
  audit(root);
  assert.equal(tags(root, 'blockquote').length, 1);
  assert.equal(tags(tags(root, 'blockquote')[0], 'strong').length, 1);
  assert.equal(tags(root, 'hr').length, 1);
});

test('tables with alignment, escaped pipes and ragged rows', () => {
  const md = '| Name | Qty | Note |\n|:--|--:|:-:|\n| a \\| b | 2 | ok |\n| short |\n| x | 9 | y | extra |';
  const { root } = render(md);
  audit(root);
  const rows = tags(root, 'tr');
  assert.equal(rows.length, 4);
  assert.equal(tags(root, 'th').length, 3);
  assert.equal(tags(root, 'th')[1].getAttribute('data-align'), 'right');
  assert.equal(tags(root, 'th')[2].getAttribute('data-align'), 'center');
  assert.equal(tags(rows[1], 'td')[0].textContent, 'a | b');
  assert.equal(tags(rows[2], 'td').length, 3);   // short row padded
  assert.equal(tags(rows[3], 'td').length, 3);   // long row trimmed
});

test('a table can follow a sentence with no blank line', () => {
  const { root } = render('Here it is:\n| a | b |\n|---|---|\n| 1 | 2 |');
  assert.equal(tags(root, 'table').length, 1);
  assert.equal(tags(root, 'p').length, 1);
});

test('fenced code keeps its text exactly and has a Copy button', async () => {
  const copied = [];
  const { root } = render('Run:\n\n```bash\nls -la\n  echo "<b>hi</b>"\n```\n\nDone.', { copyText: async (t) => { copied.push(t); } });
  audit(root);
  const code = tags(root, 'code')[0];
  assert.equal(code.textContent, 'ls -la\n  echo "<b>hi</b>"');
  assert.equal(find(root, (n) => n.className === 'md-lang')[0].textContent, 'bash');
  const button = tags(root, 'button')[0];
  assert.equal(button.getAttribute('aria-label'), 'Copy code');
  assert.equal(button.getAttribute('type'), 'button');
  await button.click();
  assert.deepEqual(copied, ['ls -la\n  echo "<b>hi</b>"']);
  assert.equal(button.textContent, 'Copied');
  assert.equal(find(root, (n) => n.className === 'md-sr')[0].textContent, 'Copied to clipboard');
});

test('Copy reports a failure instead of pretending', async () => {
  const { root } = render('```\nx\n```', { copyText: async () => { throw new Error('no'); } });
  const button = tags(root, 'button')[0];
  await button.click();
  assert.equal(button.textContent, "Couldn't copy");
});

// ---- links -------------------------------------------------------------------------------

test('links open in a new tab, safely, and show where they go', () => {
  const { root } = render('See [the docs](https://docs.example.com/guide?x=1) now.');
  audit(root);
  const a = tags(root, 'a')[0];
  assert.equal(a.getAttribute('href'), 'https://docs.example.com/guide?x=1');
  assert.equal(a.getAttribute('target'), '_blank');
  assert.equal(a.getAttribute('rel'), 'noopener noreferrer');
  assert.equal(a.textContent, 'the docs (docs.example.com)');
});

test('a link whose text names a different site shows the real host', () => {
  const { root } = render('[paypal.com](https://evil.example.net/login)');
  assert.equal(tags(root, 'a')[0].textContent, 'paypal.com (evil.example.net)');
});

test('a link whose text is its own address gets no duplicate host', () => {
  const { root } = render('[example.com](https://example.com/) and https://example.com/a/b.');
  const links = tags(root, 'a');
  assert.equal(links[0].textContent, 'example.com');
  assert.equal(links[1].textContent, 'https://example.com/a/b');
  assert.match(text(root), /b\.$/);   // the sentence's full stop stays outside the link
});

test('bare links inside brackets and parentheses', () => {
  const { root } = render('(see https://example.com/a_(b)) and <https://example.org>');
  const links = tags(root, 'a');
  assert.equal(links[0].getAttribute('href'), 'https://example.com/a_(b)');
  audit(root);
});

test('images are never loaded: they become a plain link', () => {
  const { root } = render('![a cat](https://example.com/cat.png)');
  audit(root);
  assert.equal(find(root, (n) => n.nodeType === 1 && n.tagName === 'img').length, 0);
  assert.equal(tags(root, 'a')[0].textContent, 'a cat (example.com)');
});

test('safeHttpUrl accepts http(s) only, without credentials', () => {
  assert.ok(safeHttpUrl('https://example.com'));
  assert.ok(safeHttpUrl('  http://example.com/a  '));
  for (const bad of ['javascript:alert(1)', 'JaVaScRiPt:alert(1)', 'data:text/html,hi', 'vbscript:x', 'file:///etc/passwd',
    '//evil.com', '/relative', 'ftp://example.com', 'https://user:pw@example.com', 'https://user@example.com',
    'https://exa mple.com', 'https://example.com\n.evil', 'https://‮example.com', 'https:/example.com', 'mailto:a@b.c', '', null, 42]) {
    assert.equal(safeHttpUrl(bad), null, `should reject ${JSON.stringify(bad)}`);
  }
});

// ---- hostile input -----------------------------------------------------------------------

const HOSTILE = [
  '<script>alert(1)</script>',
  '<img src=x onerror=alert(1)>',
  '<a href="javascript:alert(1)" onclick="alert(2)">x</a>',
  '<iframe src="https://evil.example"></iframe>',
  '<svg onload=alert(1)>',
  '<style>*{display:none}</style>',
  '[x](javascript:alert(1))',
  '[x](JaVaScRiPt:alert(1))',
  '[x](  javascript:alert(1))',
  '[x](java\nscript:alert(1))',
  '[x](data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==)',
  '[x](vbscript:msgbox(1))',
  '[x](&#106;avascript:alert(1))',
  '[x](//evil.example/path)',
  '[x](/relative/path)',
  '[x](file:///etc/passwd)',
  '[x](https://paypal.com@evil.example/)',
  '[x](http://user:pass@evil.example/)',
  '[" onmouseover="alert(1)](https://ok.example)',
  '[x](https://ok.example/" onmouseover="alert(1))',
  '![x](javascript:alert(1))',
  '![x](https://evil.example/pixel.gif)',
  '![x" onerror="alert(1)](https://ok.example/a.png)',
  '`<script>alert(1)</script>`',
  '```html\n<script>alert(1)</script>\n```',
  '| <script> | b |\n|---|---|\n| <img onerror=x> | [x](javascript:1) |',
  '> <script>alert(1)</script>',
  '# <script>alert(1)</script>',
  '- <script>alert(1)</script>',
  '**<script>**</script>',
  'javascript:alert(1)',
  'https://exa​mple.com',
  '\u0000\u0001\u0002 [x](https://ok.example\u0000)',
];

test('hostile input never produces an unsafe element, attribute or link', () => {
  for (const input of HOSTILE) {
    const { root } = render(input);
    audit(root);
    const html = serialize(root);
    assert.ok(!/<script|<img|<iframe|<svg|<style/i.test(html.replace(/&lt;/g, '')), `tag leaked for ${JSON.stringify(input)}`);
  }
});

test('raw HTML is shown as text', () => {
  const { root } = render('<script>alert(1)</script>');
  assert.equal(text(root), '<script>alert(1)</script>');
  const { root: img } = render('<img src=x onerror=alert(1)>');
  assert.equal(text(img), '<img src=x onerror=alert(1)>');
  assert.equal(tags(img, 'img').length, 0);
});

test('a rejected link is shown as the original text', () => {
  const { root } = render('[click me](javascript:alert(1))');
  assert.equal(tags(root, 'a').length, 0);
  assert.equal(text(root), '[click me](javascript:alert(1))');
});

test('a spoofed address is not trusted', () => {
  const { root } = render('[safe](https://paypal.com@evil.example/)');
  assert.equal(tags(root, 'a').length, 0);
});

test('huge nesting is capped, fast, and cannot overflow the stack', () => {
  const t0 = performance.now();
  const cases = {
    quotes: `${'> '.repeat(20000)}deep`,
    quoteLines: Array.from({ length: 5000 }, (_, i) => `${'>'.repeat(i % 50 + 1)} x`).join('\n'),
    lists: Array.from({ length: 300 }, (_, i) => `${' '.repeat(i * 2)}- item ${i}`).join('\n'),
    orderedLists: Array.from({ length: 300 }, (_, i) => `${' '.repeat(i * 3)}1. item ${i}`).join('\n'),
    emphasis: `${'*a '.repeat(6000)}`,
    bold: `${'**a '.repeat(6000)}`,
    mixed: `${'_*~'.repeat(5000)}x${'~*_'.repeat(5000)}`,
    brackets: '['.repeat(40000),
    links: '[a](b'.repeat(8000),
    ticks: Array.from({ length: 3000 }, (_, i) => '`'.repeat(i % 7 + 1)).join(' '),
    parens: `[a](${'('.repeat(30000)}`,
    stars: '*'.repeat(60000),
    underscores: '_'.repeat(60000),
    fences: '```\n'.repeat(5000),
    tableRows: `| a | b |\n|---|---|\n${'| 1 | 2 |\n'.repeat(5000)}`,
  };
  for (const [name, input] of Object.entries(cases)) {
    const start = performance.now();
    const { root } = render(input);
    audit(root);
    const took = performance.now() - start;
    assert.ok(took < 2500, `${name} took ${Math.round(took)} ms`);
    assert.ok(depthOf(root) < 40, `${name} nested ${depthOf(root)} deep`);
  }
  assert.ok(performance.now() - t0 < 12000, 'whole hostile set stayed fast');
});

test('very long messages fall back to plain paragraphs, and enormous ones are cut', () => {
  const long = `${'word '.repeat(60000)}\n\n**not bold at this size**`;
  const { root } = render(long);
  audit(root);
  assert.equal(tags(root, 'strong').length, 0);
  assert.ok(text(root).includes('**not bold at this size**'));
  const huge = 'x'.repeat(1_200_000);
  const { root: cut } = render(huge);
  assert.ok(text(cut).includes('not shown'));
});

test('unterminated fences and half-typed markers never throw', () => {
  for (const input of ['```js\nconst a = 1;', '```', '``', '`', '~~~\ntext', '```\n```\n```', '**', '*', '[', '[a', '[a](', '[a](http', '[a](https://x.example',
    '| a | b', '| a | b |\n|---', '> ', '- ', '1.', '#', '!', '![', '![a](', 'https://', 'http://x', '\\', 'a\\']) {
    const { root } = render(input);
    audit(root);
  }
  const { root } = render('```js\nconst a = 1;');
  assert.equal(tags(root, 'code')[0].textContent, 'const a = 1;');
  assert.equal(tags(root, 'button').length, 1);
});

test('a 4-backtick fence can hold a 3-backtick line', () => {
  const { root } = render('````\n```\ninner\n```\n````');
  assert.equal(tags(root, 'code')[0].textContent, '```\ninner\n```');
});

// ---- streaming ---------------------------------------------------------------------------

const SAMPLE = [
  '# Plan', '',
  'Here is **the plan**, with `code` and a [link](https://example.com/x).', '',
  '- first', '- second', '  - nested', '',
  '```js', 'const a = 1;', 'const b = 2;', '```', '',
  '| a | b |', '|---|---|', '| 1 | 2 |', '',
  '> note', '',
  'Last paragraph with *emphasis*.',
].join('\n');

test('streaming one character at a time ends the same as a single render', () => {
  const document = createFakeDocument();
  const box = document.createElement('div');
  const view = createMarkdownView(box, { document });
  for (let i = 1; i <= SAMPLE.length; i++) view.update(SAMPLE.slice(0, i));
  audit(box);
  const { root } = render(SAMPLE);
  assert.equal(serialize(box), serialize(root).replace('class="md"', '').replace('<div >', '<div>'));
});

test('streaming keeps the DOM nodes of earlier blocks and only touches the tail', () => {
  const document = createFakeDocument();
  const box = document.createElement('div');
  const view = createMarkdownView(box, { document });
  view.update('First paragraph.\n\nSecond start');
  const [first, second] = box.children;
  view.update('First paragraph.\n\nSecond start continues');
  assert.equal(box.children[0], first);
  assert.equal(box.children[1], second, 'the growing paragraph is patched in place');
  view.update('First paragraph.\n\nSecond start continues\n\n```js\nx');
  assert.equal(box.children[0], first);
  assert.equal(box.children[1], second);
  const fence = box.children[2];
  const copy = find(fence, (n) => n.tagName === 'button')[0];
  view.update('First paragraph.\n\nSecond start continues\n\n```js\nx = 1');
  assert.equal(box.children[2], fence, 'an open code block is updated, not rebuilt');
  assert.equal(find(fence, (n) => n.tagName === 'button')[0], copy, 'the Copy button keeps its identity');
  assert.equal(find(fence, (n) => n.tagName === 'code')[0].textContent, 'x = 1');
});

test('updating with identical text does no DOM work', () => {
  const document = createFakeDocument();
  const box = document.createElement('div');
  const view = createMarkdownView(box, { document });
  view.update(SAMPLE);
  const before = document.mutations;
  view.update(SAMPLE);
  assert.equal(document.mutations, before);
});

test('streaming a long reply does a small, bounded amount of DOM work per update', () => {
  const document = createFakeDocument();
  const box = document.createElement('div');
  const view = createMarkdownView(box, { document });
  const paragraphs = Array.from({ length: 40 }, (_, i) => `Paragraph ${i} with **bold** words and some more text to read.`);
  let text = '';
  let worst = 0;
  for (const p of paragraphs) {
    for (const word of `${p}\n\n`.split(' ')) {
      text += `${word} `;
      const before = document.mutations;
      view.update(text);
      worst = Math.max(worst, document.mutations - before);
    }
  }
  assert.ok(worst < 30, `worst update changed ${worst} nodes`);
  assert.equal(box.children.length, 40);
});

test('text that shrinks or changes shape is replaced cleanly', () => {
  const document = createFakeDocument();
  const box = document.createElement('div');
  const view = createMarkdownView(box, { document });
  view.update('# Title\n\n- a\n- b\n\ntail');
  view.update('plain now');
  assert.equal(box.children.length, 1);
  assert.equal(box.textContent, 'plain now');
  view.update('');
  assert.equal(box.children.length, 0);
});

test('parseMarkdown splits top-level blocks with stable source text', () => {
  const blocks = parseMarkdown('a\n\nb\n\n```\nc\n```');
  assert.deepEqual(blocks.map((b) => b.kind), ['paragraph', 'paragraph', 'code']);
  assert.equal(blocks[2].closed, true);
});
