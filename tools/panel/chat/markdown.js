// A small, safe Markdown renderer for chat text.
//
// Safety rules (the tests in tools/panel/chat-dev/tests/markdown.test.mjs enforce them):
//   * Output is built with createElement / createTextNode / setAttribute only. This file never
//     parses HTML, so raw HTML in the text is simply shown as text.
//   * Elements: p br strong em del code pre a ul ol li blockquote h2 hr table thead tbody tr th td
//     div span button. Attributes: class href target rel type aria-label role tabindex start
//     data-align hidden. Nothing else, and never style or an on* handler.
//   * A link must be http or https with no user name or password. Anything else is shown as the
//     original text. Images are never loaded: they become a plain link.
//   * Work is bounded: input size, nesting depth, table size and an inline scan budget, so a
//     hostile message cannot freeze the panel.
//
//   * Agent text is cleaned of bidi, zero-width and control characters first (chat-text.js), and a link label
//     sits in its own isolated span, so nothing in it can reorder the host note that follows.
//   * Nothing here can backtrack: no pattern runs over text that is not already one line, every scan has a
//     budget, and the number of blocks, links and elements is capped (see the limits below).
//
// API
//   createMarkdownView(container, { document, copyText }) -> { update(text), text() }
//       Streaming friendly. update() re-parses and patches only what changed, keeping the DOM
//       nodes of earlier blocks, so a growing reply does not flicker or lose a text selection.
//   renderMarkdown(text, options) -> HTMLElement   (one shot)
//   safeHttpUrl(raw) -> URL | null

import { cleanText, revealHidden, boundedText } from './chat-text.js';

const MAX_RENDER = 1_000_000;   // characters shown at all
const MAX_RICH = 100_000;       // above this, plain paragraphs only
const BLOCK_BUDGET = 5000;      // blocks, list items and table rows in one message
const MAX_LIST_ITEMS = 300;     // in one list; the rest starts a new list and spends the block budget
const MAX_ELEMENTS = 20_000;    // emphasis, code and link elements in one message
const MAX_LINKS = 300;          // link attempts in one message; more stay plain text
const MAX_BLOCK_DEPTH = 6;      // lists and quotes inside lists and quotes
const MAX_INLINE_DEPTH = 8;     // emphasis inside emphasis
const MAX_TABLE_ROWS = 300;
const MAX_TABLE_COLS = 16;
const MAX_URL = 2048;
const MAX_BLOCKS = 4000;

// ---- block parser -----------------------------------------------------------------------------

const FENCE = /^ {0,3}(`{3,}|~{3,})[ \t]*(.*)$/;
const CLOSE_FENCE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/;
const HEADING = /^ {0,3}(#{1,6})(?=[ \t]|$)[ \t]*(.*)$/;
const QUOTE = /^ {0,3}>[ ]?/;
const ITEM = /^( *)([-*+]|\d{1,9}[.)])(?:[ \t]+(.*))?$/;

function isBlank(line) {
  for (let i = 0; i < line.length; i++) if (line[i] !== ' ' && line[i] !== '\t') return false;
  return true;
}
function indentOf(line) {
  let i = 0;
  while (line[i] === ' ') i++;
  return i;
}
const isOrdered = (marker) => /\d/.test(marker);

/** Three or more of - * or _ (blanks between are fine), and nothing else. One pass. */
function isHr(line) {
  let i = 0;
  while (i < 3 && line[i] === ' ') i++;
  const marker = line[i];
  if (marker !== '-' && marker !== '*' && marker !== '_') return false;
  let count = 0;
  for (; i < line.length; i++) {
    const c = line[i];
    if (c === marker) count++; else if (c !== ' ' && c !== '\t') return false;
  }
  return count >= 3;
}

/** "Title ###" -> "Title"; a heading made only of hashes becomes empty. One pass from the end. */
function stripClosingHashes(text) {
  let end = text.length;
  while (end > 0 && (text[end - 1] === ' ' || text[end - 1] === '\t')) end--;
  let k = end;
  while (k > 0 && text[k - 1] === '#') k--;
  if (k < end && (k === 0 || text[k - 1] === ' ' || text[k - 1] === '\t')) {
    end = k;
    while (end > 0 && (text[end - 1] === ' ' || text[end - 1] === '\t')) end--;
  }
  return text.slice(0, end);
}

let blockBudget = BLOCK_BUDGET;   // reset by parseMarkdown; parsing is synchronous

function isTableSeparator(line) {
  if (!line || line.indexOf('-') < 0) return false;
  const cells = splitRow(line);
  return cells.length >= 1 && cells.length <= MAX_TABLE_COLS + 4 && cells.every((c) => /^:?-+:?$/.test(c.trim()));
}

function splitRow(line) {
  let s = line.trim();
  if (s.startsWith('|')) s = s.slice(1);
  const cells = [];
  let cell = '';
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === '\\' && s[i + 1] === '|') { cell += '|'; i++; } else if (ch === '|') { cells.push(cell); cell = ''; } else cell += ch;
  }
  if (cell.trim() !== '' || cells.length === 0) cells.push(cell);
  return cells.map((c) => c.trim());
}

function startsBlock(line, next) {
  if (FENCE.test(line) || isHr(line) || HEADING.test(line) || QUOTE.test(line)) return true;
  const item = ITEM.exec(line);
  if (item && (!isOrdered(item[2]) || /^0*1[.)]$/.test(item[2]))) return true;
  return Boolean(next !== undefined && line.indexOf('|') >= 0 && isTableSeparator(next));
}

function parseBlocks(lines, depth) {
  const blocks = [];
  const nested = depth < MAX_BLOCK_DEPTH;
  let i = 0;
  while (i < lines.length) {
    if (blocks.length >= MAX_BLOCKS || --blockBudget < 0) {
      blocks.push(paragraph(lines.slice(i), true));
      break;
    }
    const line = lines[i];
    if (isBlank(line)) { i++; continue; }
    const start = i;
    let m;

    if ((m = FENCE.exec(line)) && !(m[1][0] === '`' && m[2].includes('`'))) {
      const fence = m[1];
      const lang = (boundedText(m[2], 200).trim().split(/\s+/)[0] || '').replace(/[^\w.+#-]/g, '').slice(0, 24);
      const body = [];
      let closed = false;
      i++;
      while (i < lines.length) {
        const close = CLOSE_FENCE.exec(lines[i]);
        if (close && close[1][0] === fence[0] && close[1].length >= fence.length) { closed = true; i++; break; }
        body.push(lines[i]);
        i++;
      }
      blocks.push({ kind: 'code', lang, text: body.join('\n'), closed, src: lines.slice(start, i).join('\n') });
      continue;
    }

    if (nested && isHr(line)) { blocks.push({ kind: 'hr', src: line }); i++; continue; }

    if (nested && (m = HEADING.exec(line))) {
      const text = stripClosingHashes(m[2]);
      blocks.push({ kind: 'heading', level: m[1].length, text, src: line });
      i++;
      continue;
    }

    if (nested && QUOTE.test(line)) {
      const inner = [];
      while (i < lines.length && QUOTE.test(lines[i])) { inner.push(lines[i].replace(QUOTE, '')); i++; }
      blocks.push({ kind: 'quote', blocks: parseBlocks(inner, depth + 1), src: lines.slice(start, i).join('\n') });
      continue;
    }

    if (nested && ITEM.test(line)) {
      const [block, next] = parseList(lines, i, depth);
      blocks.push(block);
      i = next;
      continue;
    }

    if (nested && line.indexOf('|') >= 0 && i + 1 < lines.length && isTableSeparator(lines[i + 1])) {
      const head = splitRow(line);
      const aligns = splitRow(lines[i + 1]).map((c) => {
        const left = c.startsWith(':');
        const right = c.endsWith(':');
        return left && right ? 'center' : right ? 'right' : left ? 'left' : '';
      });
      const cols = Math.min(head.length, MAX_TABLE_COLS);
      const rows = [];
      i += 2;
      while (i < lines.length && !isBlank(lines[i]) && lines[i].indexOf('|') >= 0 && rows.length < MAX_TABLE_ROWS && blockBudget-- > 0) {
        rows.push(splitRow(lines[i]).slice(0, cols));
        i++;
      }
      blocks.push({ kind: 'table', head: head.slice(0, cols), aligns: aligns.slice(0, cols), rows, src: lines.slice(start, i).join('\n') });
      continue;
    }

    // paragraph: runs until a blank line or the start of another block
    const para = [line];
    i++;
    while (i < lines.length && !isBlank(lines[i]) && !(nested && startsBlock(lines[i], lines[i + 1])) && !(!nested && FENCE.test(lines[i]))) {
      para.push(lines[i]);
      i++;
    }
    blocks.push(paragraph(para, false));
  }
  return blocks;
}

/** Leading spaces and tabs. */
function indentWidth(line) {
  let i = 0;
  while (line[i] === ' ' || line[i] === '\t') i++;
  return i;
}

function paragraph(lines, plain) {
  const text = lines.map((l) => l.slice(indentWidth(l))).join('\n');
  return { kind: 'paragraph', text, plain, src: lines.join('\n') };
}

function parseList(lines, i, depth) {
  const first = ITEM.exec(lines[i]);
  const base = first[1].length;
  const ordered = isOrdered(first[2]);
  const start = ordered ? parseInt(first[2], 10) : 1;
  const from = i;
  const items = [];
  let cur = null;
  while (i < lines.length) {
    const line = lines[i];
    if (isBlank(line)) {
      let j = i + 1;
      while (j < lines.length && isBlank(lines[j])) j++;
      if (j >= lines.length || !cur) break;
      const ind = indentOf(lines[j]);
      const next = ITEM.exec(lines[j]);
      if (ind >= base + 2 || (next && ind === base && isOrdered(next[2]) === ordered)) {
        cur.lines.push('');
        i = j;
        continue;
      }
      break;
    }
    const ind = indentOf(line);
    const mi = ITEM.exec(line);
    if (mi && ind < base + 2) {
      if (ind < base || isOrdered(mi[2]) !== ordered || items.length >= MAX_LIST_ITEMS) break;
      cur = { lines: [mi[3] === undefined ? '' : mi[3]] };
      items.push(cur);
      i++;
      continue;
    }
    if (ind >= base + 2 && cur) {
      cur.lines.push(line.slice(Math.min(ind, base + 2)));
      i++;
      continue;
    }
    const prev = cur && cur.lines[cur.lines.length - 1];
    if (cur && prev !== undefined && !isBlank(prev) && !startsBlock(line)) {
      cur.lines.push(line.trim());
      i++;
      continue;
    }
    break;
  }
  return [{
    kind: ordered ? 'ol' : 'ul',
    start: ordered && start !== 1 ? Math.min(start, 999999) : 1,
    items: items.map((item) => parseBlocks(item.lines, depth + 1)),
    src: lines.slice(from, i).join('\n'),
  }, i];
}

/** Split text into top-level blocks. Exported for tests. */
export function parseMarkdown(text) {
  blockBudget = BLOCK_BUDGET;
  let s = cleanText(boundedText(text, MAX_RENDER)).replace(/\r\n?/g, '\n');
  if (String(text == null ? '' : text).length > MAX_RENDER) s = `${s}\n\n(The rest of this message is not shown.)`;
  if (s.length > MAX_RICH) {
    return s.split(/\n{2,}/).filter((p) => p.trim()).slice(0, MAX_BLOCKS).map((p) => ({ kind: 'paragraph', text: p, plain: true, src: p }));
  }
  return parseBlocks(s.split('\n'), 0);
}

// ---- links ------------------------------------------------------------------------------------

/** Parse a link target. Only plain http(s) with no credentials passes; otherwise null. */
export function safeHttpUrl(raw) {
  if (typeof raw !== 'string') return null;
  const s = raw.trim();
  if (!s || s.length > MAX_URL) return null;
  // control characters, spaces, zero-width and bidirectional marks never belong in a link
  if (/[\u0000-\u0020\u007f-\u009f]/.test(s) || revealHidden(s) !== s) return null;
  if (!/^https?:\/\//i.test(s)) return null;
  let url;
  try { url = new URL(s); } catch { return null; }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  if (url.username || url.password || !url.hostname) return null;
  return url;
}

function normaliseLabel(value) {
  let s = boundedText(value, MAX_URL + 8).trim().toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '');
  let end = s.length;
  while (end > 0 && s[end - 1] === '/') end--;
  return s.slice(0, end);
}

function labelShowsDestination(label, url) {
  const l = normaliseLabel(label);
  return l === normaliseLabel(url.host) || l === normaliseLabel(url.host + url.pathname + url.search + url.hash)
    || l === normaliseLabel(url.href);
}

// ---- inline parser ----------------------------------------------------------------------------

const SPECIAL = /[\\`*_~[!\nhH]/g;
const PUNCT = /[!-\/:-@[-`{-~]/;
const isSpace = (c) => c === undefined || c === ' ' || c === '\t' || c === '\n';
const isWordChar = (c) => c !== undefined && /[\p{L}\p{N}]/u.test(c);

function skipCode(text, j, ctx) {
  let k = 1;
  while (text[j + k] === '`') k++;
  const close = findBackticks(text, j + k, k, ctx);
  return close < 0 ? j + k : close + k;
}

/** Index of the next run of exactly `k` backticks at or after `from`, or -1. */
function findBackticks(text, from, k, ctx) {
  let p = from;
  while (p < text.length) {
    const at = text.indexOf('`', p);
    if (at < 0) return -1;
    ctx.left -= at - p + 1;
    if (ctx.left < 0) return -1;
    let run = 1;
    while (text[at + run] === '`') run++;
    if (run === k) return at;
    p = at + run;
  }
  return -1;
}

function findCloser(text, from, delim, ctx) {
  const c = delim[0];
  const len = delim.length;
  let j = from;
  while (j < text.length) {
    if (--ctx.left < 0) return -1;
    const ch = text[j];
    if (ch === '\\') { j += 2; continue; }
    if (ch === '`') { j = skipCode(text, j, ctx); continue; }
    if (ch === c && text.startsWith(delim, j)) {
      if (j > from && !isSpace(text[j - 1])) {
        if (len === 1 && text[j + 1] === c) { j += 2; continue; }  // a nested ** pair
        if (c !== '_' || !isWordChar(text[j + len])) return j;
      }
      j += len;
      continue;
    }
    j++;
  }
  return -1;
}

function makeLink(ctx, url, labelNodes, labelText, extraClass) {
  const doc = ctx.doc;
  const a = doc.createElement('a');
  a.className = extraClass ? `md-link ${extraClass}` : 'md-link';
  a.setAttribute('href', url.href);
  a.setAttribute('target', '_blank');
  a.setAttribute('rel', 'noopener noreferrer');
  const label = doc.createElement('span');   // its own bidi island: nothing in it can reach the host note
  label.className = 'md-label';
  for (const node of labelNodes) label.appendChild(node);
  a.appendChild(label);
  if (!labelShowsDestination(labelText, url)) {
    const host = doc.createElement('span');
    host.className = 'md-host';
    host.textContent = ` (${url.host})`;
    a.appendChild(host);
  }
  return a;
}

function tryCode(text, i, ctx) {
  let k = 1;
  while (text[i + k] === '`') k++;
  const close = findBackticks(text, i + k, k, ctx);
  if (close < 0) return { literal: text.slice(i, i + k), end: i + k };
  let body = text.slice(i + k, close).replace(/\n/g, ' ');
  if (body.length > 2 && body.startsWith(' ') && body.endsWith(' ') && body.trim()) body = body.slice(1, -1);
  const code = ctx.doc.createElement('code');
  code.className = 'md-code-inline';
  code.textContent = body;
  return { node: code, end: close + k };
}

function tryEmphasis(text, i, ctx, depth) {
  const c = text[i];
  let run = 1;
  while (text[i + run] === c && run < 3) run++;
  for (let len = run; len >= 1; len--) {
    if (c === '~' && len !== 2) continue;
    if (isSpace(text[i + len])) continue;
    if (c === '_' && isWordChar(text[i - 1])) continue;
    const delim = c.repeat(len);
    const close = findCloser(text, i + len, delim, ctx);
    if (close < 0) continue;
    const inner = depth + 1 > MAX_INLINE_DEPTH
      ? [ctx.doc.createTextNode(text.slice(i + len, close))]
      : parseInline(text.slice(i + len, close), ctx, depth + 1);
    const wrap = (tag, kids) => {
      const el = ctx.doc.createElement(tag);
      for (const kid of kids) el.appendChild(kid);
      return el;
    };
    let node;
    if (c === '~') node = wrap('del', inner);
    else if (len === 3) node = wrap('strong', [wrap('em', inner)]);
    else node = wrap(len === 2 ? 'strong' : 'em', inner);
    return { node, end: close + len };
  }
  return null;
}

function tryLink(text, i, ctx, depth, image) {
  if (ctx.inLink || ctx.links <= 0) return null;
  const open = image ? i + 1 : i;
  const n = text.length;
  let j = open + 1;
  let nest = 1;
  while (j < n) {
    if (--ctx.left < 0) return null;
    const ch = text[j];
    if (ch === '\\') { j += 2; continue; }
    if (ch === '`') { j = skipCode(text, j, ctx); continue; }
    if (ch === '[') nest++;
    else if (ch === ']' && --nest === 0) break;
    j++;
  }
  if (j >= n || text[j + 1] !== '(') return null;

  let k = j + 2;
  while (text[k] === ' ' || text[k] === '\t') k++;
  let dest;
  if (text[k] === '<') {
    const close = text.slice(k + 1, k + MAX_URL + 2).indexOf('>');   // looks at most MAX_URL characters ahead
    ctx.left -= close < 0 ? MAX_URL : close;
    if (close < 0 || ctx.left < 0) return null;
    dest = text.slice(k + 1, k + 1 + close);
    k = k + 1 + close + 1;
  } else {
    const s = k;
    let parens = 0;
    while (k < n) {
      if (--ctx.left < 0) return null;   // every scanned character is paid for
      const ch = text[k];
      if (ch === '(') parens++;
      else if (ch === ')') { if (parens === 0) break; parens--; } else if (ch === ' ' || ch === '\t' || ch === '\n') break;
      k++;
      if (k - s > MAX_URL) return null;
    }
    dest = text.slice(s, k);
  }
  while (text[k] === ' ' || text[k] === '\t' || text[k] === '\n') k++;
  if (text[k] === '"' || text[k] === "'") {
    const found = text.slice(k + 1, k + 402).indexOf(text[k]);   // a title is at most 400 characters
    ctx.left -= found < 0 ? 400 : found;
    if (found < 0 || ctx.left < 0) return null;
    k = k + 1 + found + 1;
    while (text[k] === ' ' || text[k] === '\t') k++;
  }
  if (text[k] !== ')') return null;
  const end = k + 1;

  const label = text.slice(open + 1, j);
  ctx.links--;
  const url = safeHttpUrl(dest);
  if (!url) return { literal: text.slice(i, end), end };
  const labelNodes = image
    ? [ctx.doc.createTextNode(label.trim() || 'image')]
    : (() => {
      ctx.inLink = true;
      try { return depth + 1 > MAX_INLINE_DEPTH ? [ctx.doc.createTextNode(label)] : parseInline(label, ctx, depth + 1); } finally { ctx.inLink = false; }
    })();
  return { node: makeLink(ctx, url, labelNodes, label, image ? 'md-image' : ''), end };
}

function tryAutolink(text, i, ctx) {
  if (ctx.inLink || ctx.links <= 0) return null;
  const head = text.slice(i, i + 8).toLowerCase();
  if (!head.startsWith('http://') && !head.startsWith('https://')) return null;
  if (i > 0 && isWordChar(text[i - 1])) return null;
  ctx.links--;   // every attempt costs one, so a wall of "http://" cannot make us parse a thousand addresses
  let j = i;
  while (j < text.length && j - i < MAX_URL && !/[\s<>]/.test(text[j])) j++;
  ctx.left -= j - i;
  let url = text.slice(i, j);
  // trim trailing punctuation and unbalanced closers, counting each bracket once
  const count = { '(': 0, ')': 0, '[': 0, ']': 0, '{': 0, '}': 0 };
  for (let k = 0; k < url.length; k++) if (url[k] in count) count[url[k]]++;
  for (;;) {
    const last = url[url.length - 1];
    if (last && '.,;:!?\'"*_~'.includes(last)) url = url.slice(0, -1);
    else if (last === ')' && count['('] < count[')']) { count[')']--; url = url.slice(0, -1); }
    else if (last === ']' && count['['] === 0) { count[']']--; url = url.slice(0, -1); }
    else if (last === '}' && count['{'] === 0) { count['}']--; url = url.slice(0, -1); }
    else break;
  }
  const parsed = safeHttpUrl(url);
  if (!parsed) return null;
  return { node: makeLink(ctx, parsed, [ctx.doc.createTextNode(url)], url, ''), end: i + url.length };
}

function parseInline(text, ctx, depth) {
  const out = [];
  let buf = '';
  const flush = () => { if (buf) { out.push(ctx.doc.createTextNode(buf)); buf = ''; } };
  const n = text.length;
  let i = 0;
  while (i < n) {
    SPECIAL.lastIndex = i;
    const m = SPECIAL.exec(text);
    if (!m) { buf += text.slice(i); break; }
    if (m.index > i) { buf += text.slice(i, m.index); i = m.index; }
    const c = text[i];
    let hit = null;

    if (c === '\\') {
      const next = text[i + 1];
      if (next === '\n') { flush(); out.push(ctx.doc.createElement('br')); i += 2; continue; }
      if (next !== undefined && PUNCT.test(next)) { buf += next; i += 2; continue; }
    } else if (c === '\n') {
      let end = buf.length;   // trailing blanks before a line break: one pass from the end
      while (end > 0 && (buf[end - 1] === ' ' || buf[end - 1] === '\t')) end--;
      if (end < buf.length) buf = buf.slice(0, end);
      flush();
      out.push(ctx.doc.createElement('br'));
      i++;
      while (text[i] === ' ' || text[i] === '\t') i++;
      continue;
    } else if (c === '`') {
      hit = ctx.left > 0 && ctx.elements > 0 ? tryCode(text, i, ctx) : null;
    } else if (c === '*' || c === '_' || c === '~') {
      hit = ctx.left > 0 && ctx.elements > 0 ? tryEmphasis(text, i, ctx, depth) : null;
      if (!hit) { let run = 1; while (text[i + run] === c) run++; buf += text.slice(i, i + run); i += run; continue; }
    } else if (c === '[') {
      hit = ctx.left > 0 && ctx.elements > 0 ? tryLink(text, i, ctx, depth, false) : null;
    } else if (c === '!') {
      if (text[i + 1] === '[') hit = ctx.left > 0 && ctx.elements > 0 ? tryLink(text, i, ctx, depth, true) : null;
    } else if (c === 'h' || c === 'H') {
      hit = ctx.left > 0 && ctx.elements > 0 ? tryAutolink(text, i, ctx) : null;
    }

    if (hit) {
      if (hit.literal !== undefined) buf += hit.literal;
      else { flush(); out.push(hit.node); ctx.elements--; }
      i = hit.end;
    } else {
      buf += c;
      i++;
    }
  }
  flush();
  return out;
}

// ---- DOM building -----------------------------------------------------------------------------

const codeState = new WeakMap();

function el(ctx, tag, className) {
  const node = ctx.doc.createElement(tag);
  if (className) node.className = className;
  return node;
}

function inlineInto(node, text, ctx) {
  const kids = ctx.plain ? [ctx.doc.createTextNode(text)] : parseInline(text, ctx, 0);
  node.replaceChildren(...kids);
}

async function defaultCopy(text, doc) {
  const clipboard = globalThis.navigator && globalThis.navigator.clipboard;
  if (clipboard && clipboard.writeText) {
    try { await clipboard.writeText(text); return; } catch { /* the page may not have focus: try the older way */ }
  }
  const area = doc.createElement('textarea');
  area.value = text;
  area.setAttribute('readonly', '');
  area.className = 'md-offscreen';
  doc.body.appendChild(area);
  area.select();
  const ok = doc.execCommand('copy');
  area.parentNode.removeChild(area);
  if (!ok) throw new Error('copy failed');
}

function buildCode(block, ctx) {
  const wrap = el(ctx, 'div', 'md-code');
  const head = el(ctx, 'div', 'md-code-head');
  const lang = el(ctx, 'span', 'md-lang');
  const button = el(ctx, 'button', 'md-copy');
  button.setAttribute('type', 'button');
  button.setAttribute('aria-label', 'Copy code');
  button.textContent = 'Copy';
  const said = el(ctx, 'span', 'md-sr');
  said.setAttribute('role', 'status');
  head.append(lang, button, said);
  const pre = el(ctx, 'pre');
  pre.setAttribute('tabindex', '0');
  const code = el(ctx, 'code');
  pre.appendChild(code);
  wrap.append(head, pre);
  const state = { text: '', timer: 0, code, lang, button, said };
  codeState.set(wrap, state);
  button.addEventListener('click', async () => {
    let ok = true;
    try { await (ctx.copyText || ((t) => defaultCopy(t, ctx.doc)))(state.text); } catch { ok = false; }
    button.textContent = ok ? 'Copied' : "Couldn't copy";
    said.textContent = ok ? 'Copied to clipboard' : "Couldn't copy";
    clearTimeout(state.timer);
    state.timer = setTimeout(() => { button.textContent = 'Copy'; said.textContent = ''; }, 1800);
    if (state.timer && state.timer.unref) state.timer.unref();
  });
  fillCode(wrap, block);
  return wrap;
}

function fillCode(wrap, block) {
  const state = codeState.get(wrap);
  state.text = block.text;
  if (state.code.textContent !== block.text) state.code.textContent = block.text;
  state.lang.textContent = block.lang;
}

function buildList(block, ctx) {
  const list = el(ctx, block.kind, 'md-list');
  if (block.kind === 'ol' && block.start !== 1) list.setAttribute('start', String(block.start));
  for (const blocks of block.items) {
    const li = el(ctx, 'li');
    for (const child of blocks) li.appendChild(buildBlock(child, ctx));
    list.appendChild(li);
  }
  return list;
}

function buildTable(block, ctx) {
  const wrap = el(ctx, 'div', 'md-table');
  wrap.setAttribute('role', 'region');
  wrap.setAttribute('aria-label', 'Table');
  wrap.setAttribute('tabindex', '0');
  const table = el(ctx, 'table');
  const thead = el(ctx, 'thead');
  const headRow = el(ctx, 'tr');
  const cell = (tag, text, i) => {
    const td = el(ctx, tag);
    if (block.aligns[i]) td.setAttribute('data-align', block.aligns[i]);
    inlineInto(td, text, ctx);
    return td;
  };
  block.head.forEach((text, i) => headRow.appendChild(cell('th', text, i)));
  thead.appendChild(headRow);
  const tbody = el(ctx, 'tbody');
  for (const row of block.rows) {
    const tr = el(ctx, 'tr');
    for (let i = 0; i < block.head.length; i++) tr.appendChild(cell('td', row[i] || '', i));
    tbody.appendChild(tr);
  }
  table.append(thead, tbody);
  wrap.appendChild(table);
  return wrap;
}

function buildBlock(block, ctx) {
  switch (block.kind) {
    case 'heading': {
      const h = el(ctx, 'h2', 'md-h');   // every heading under the header's h1 is an h2: no level is skipped
      inlineInto(h, block.text, ctx);
      return h;
    }
    case 'code': return buildCode(block, ctx);
    case 'ul': case 'ol': return buildList(block, ctx);
    case 'quote': {
      const q = el(ctx, 'blockquote', 'md-quote');
      for (const child of block.blocks) q.appendChild(buildBlock(child, ctx));
      return q;
    }
    case 'table': return buildTable(block, ctx);
    case 'hr': return el(ctx, 'hr', 'md-hr');
    default: {
      const p = el(ctx, 'p', block.plain ? 'md-p md-plain' : 'md-p');
      inlineInto(p, block.text, { ...ctx, plain: block.plain || ctx.plain });
      return p;
    }
  }
}

/** Patch a node in place when the block kind has not changed (paragraph, heading, code). */
function patchBlock(node, block, ctx) {
  if (block.kind === 'code') fillCode(node, block);
  else if (block.kind === 'heading') inlineInto(node, block.text, ctx);
  else inlineInto(node, block.text, { ...ctx, plain: block.plain || ctx.plain });
}

const PATCHABLE = new Set(['paragraph', 'heading', 'code']);

function newContext(doc, options, textLength) {
  return {
    doc,
    copyText: options.copyText,
    left: 40 * textLength + 10000,
    elements: MAX_ELEMENTS,
    links: MAX_LINKS,
    inLink: false,
    plain: false,
  };
}

/**
 * Render into `container` and keep it up to date as text grows.
 * Earlier blocks keep their DOM nodes, so a streaming reply does not flicker.
 */
export function createMarkdownView(container, options = {}) {
  const doc = options.document || container.ownerDocument || globalThis.document;
  let previous = [];   // [{ src, kind, node }]
  let current = '';
  return {
    update(text) {
      const value = String(text == null ? '' : text);
      if (value === current && previous.length) return;
      current = value;
      const blocks = parseMarkdown(value);
      const ctx = newContext(doc, options, value.length);
      const next = [];
      for (let i = 0; i < blocks.length; i++) {
        const block = blocks[i];
        const old = previous[i];
        if (old && old.src === block.src && old.kind === block.kind) { next.push(old); continue; }
        if (old && old.kind === block.kind && PATCHABLE.has(block.kind)) {
          patchBlock(old.node, block, ctx);
          next.push({ src: block.src, kind: block.kind, node: old.node });
          continue;
        }
        next.push({ src: block.src, kind: block.kind, node: buildBlock(block, ctx) });
      }
      // Nodes before `keep` are untouched. The common streaming case only patches the last block
      // in place, so nothing below runs and the DOM does not move at all.
      let keep = 0;
      while (keep < next.length && keep < previous.length && next[keep].node === previous[keep].node) keep++;
      for (let j = keep; j < previous.length; j++) {
        if (previous[j].node.parentNode === container) container.removeChild(previous[j].node);
      }
      for (let j = keep; j < next.length; j++) container.appendChild(next[j].node);
      previous = next;
    },
    text() { return current; },
  };
}

/** One-shot render. Returns a div holding the result. */
export function renderMarkdown(text, options = {}) {
  const doc = options.document || globalThis.document;
  const box = doc.createElement('div');
  box.className = 'md';
  createMarkdownView(box, { ...options, document: doc }).update(text);
  return box;
}
