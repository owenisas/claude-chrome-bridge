// One place for the hygiene of every string an agent (or the server) can put on screen.
// No DOM, no backtracking regexes: every function here is a single linear pass.
//
//   boundedText(s, max)   cut to a small size BEFORE any pattern work, never splitting a character
//   cleanText(s)          strip bidi, zero-width, invisible and control characters
//   revealHidden(s)       show those characters as visible tokens like <U+202E> instead (for names that must match)
//   revealCommand(s)      a command the person is asked to approve: nothing is hidden, nothing is cut
//
// Why: a right-to-left override can reorder what a person reads, a zero-width character can hide
// text, and a run of spaces can push the real command out of sight.

// Characters with no visible shape (or that reorder text). Tab and line feed are ordinary and stay.
// 200C and 200D (joiners) are hidden here but cleanText keeps one when it sits between two visible
// characters, because emoji sequences and some scripts need it.
const HIDDEN = [
  [0x00, 0x08], [0x0b, 0x1f], [0x7f, 0x9f], [0xad, 0xad], [0x34f, 0x34f], [0x61c, 0x61c],
  [0x115f, 0x1160], [0x17b4, 0x17b5], [0x180b, 0x180f], [0x200b, 0x200f], [0x2028, 0x202e],
  [0x2060, 0x206f], [0x3164, 0x3164], [0xfe00, 0xfe0d], [0xfeff, 0xfeff], [0xffa0, 0xffa0],
  [0xfff9, 0xfffc], [0x1bca0, 0x1bca3], [0x13430, 0x1343f], [0xd800, 0xdfff], [0xe0000, 0xe007f],
  [0xe0100, 0xe01ef],
];

// Spaces that look like nothing or like a normal space.
const ODD_SPACES = [[0xa0, 0xa0], [0x1680, 0x1680], [0x2000, 0x200a], [0x202f, 0x202f], [0x205f, 0x205f], [0x3000, 0x3000]];

const inRanges = (cp, ranges) => {
  for (const [lo, hi] of ranges) if (cp >= lo && cp <= hi) return true;
  return false;
};

export const isHiddenCp = (cp) => inRanges(cp, HIDDEN);
const isOddSpaceCp = (cp) => inRanges(cp, ODD_SPACES);
const isJoinerCp = (cp) => cp === 0x200c || cp === 0x200d;

// A quick yes/no for the common case (plain text): one character class, one linear scan. It also
// matches surrogate halves, so astral characters take the careful path below; that is only slower.
const MAYBE_HIDDEN = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u2028-\u202e\u2060-\u206f\u3164\ufe00-\ufe0d\ufeff\uffa0\ufff9-\ufffc\ud800-\udfff]/;

const asString = (value) => (typeof value === 'string' ? value : String(value == null ? '' : value));
const lengthOf = (cp) => (cp > 0xffff ? 2 : 1);
const hex = (cp) => cp.toString(16).toUpperCase().padStart(4, '0');
export const token = (cp) => `\u27e8U+${hex(cp)}\u27e9`;

/** Cut to `max` UTF-16 units without leaving half of a surrogate pair. */
export function boundedText(value, max) {
  const s = asString(value);
  if (s.length <= max) return s;
  let end = max;
  const last = s.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return s.slice(0, end);
}

const isVisibleCp = (cp) => cp !== undefined && !isHiddenCp(cp) && !/\s/u.test(String.fromCodePoint(cp));

/** Strip bidi, zero-width, invisible and control characters. Line breaks and tabs stay. */
export function cleanText(value) {
  const s = asString(value);
  if (!MAYBE_HIDDEN.test(s)) return s;
  const out = [];
  let keptVisible = false;   // the last kept character was a visible one
  for (let i = 0; i < s.length;) {
    const cp = s.codePointAt(i);
    const len = lengthOf(cp);
    if (cp === 0x2028 || cp === 0x2029) { out.push('\n'); keptVisible = false; i += len; continue; }
    if (isJoinerCp(cp)) {
      const next = i + len < s.length ? s.codePointAt(i + len) : undefined;
      if (keptVisible && isVisibleCp(next)) out.push(String.fromCodePoint(cp));
      i += len;
      continue;
    }
    if (isHiddenCp(cp)) { i += len; continue; }
    out.push(s.slice(i, i + len));
    keptVisible = !/\s/u.test(s.slice(i, i + len));
    i += len;
  }
  return out.join('');
}

/** Like cleanText, but every hidden character becomes a visible token. For names that must match what is acted on. */
export function revealHidden(value) {
  const s = asString(value);
  if (!MAYBE_HIDDEN.test(s)) return s;
  const out = [];
  for (let i = 0; i < s.length;) {
    const cp = s.codePointAt(i);
    const len = lengthOf(cp);
    out.push(isHiddenCp(cp) ? token(cp) : s.slice(i, i + len));
    i += len;
  }
  return out.join('');
}

export const COMMAND_LIMIT = 2000;     // longer than this (counting every blank as a mark): only "Don't allow"
const RUN_COMPACT = 16;                // a blank run longer than this is shown as one counted token
const COMMAND_SHOWN = 100000;          // the box never holds more than this; beyond it only "Don't allow" exists

/**
 * Show a command exactly as it is, with nothing hidden:
 *   - every newline is a visible arrow-down-left mark (and still breaks the line), every tab a "<tab mark>";
 *   - every blank in a run of two or more is a "<dot>" (a long run is one counted token, so the text after it
 *     stays in view: "<1200 spaces>");
 *   - every control, bidi, zero-width or odd-space character is a token like "<U+202E>".
 * Returns { text, expandedLength, tooLong, capped }. `expandedLength` counts each blank as its own mark,
 * so padding cannot make a command look shorter. `tooLong` means the person must not be offered "Allow".
 */
export function revealCommand(value, { limit = COMMAND_LIMIT } = {}) {
  const s = asString(value);
  const out = [];
  let shown = 0;              // characters already in `out`; past COMMAND_SHOWN nothing more is built, only counted
  const put = (piece) => { if (shown <= COMMAND_SHOWN) { out.push(piece); shown += piece.length; } };
  let expanded = 0;
  for (let i = 0; i < s.length;) {
    const c = s.charCodeAt(i);
    if (c === 0x20 || c === 0x09 || c === 0x0a) {
      let j = i;
      let spaces = 0;
      let tabs = 0;
      let lines = 0;
      while (j < s.length) {
        const d = s.charCodeAt(j);
        if (d === 0x20) spaces++; else if (d === 0x09) tabs++; else if (d === 0x0a) lines++; else break;
        j++;
      }
      const total = j - i;
      expanded += spaces + tabs + 2 * lines;
      if (total === 1 && c === 0x20) put(' ');
      else if (total <= RUN_COMPACT) {
        for (let k = i; k < j; k++) {
          const d = s.charCodeAt(k);
          put(d === 0x20 ? '\u00b7' : d === 0x09 ? '\u2192' : '\u21b5\n');
        }
      } else if (tabs === 0 && lines === 0) put(`\u27e8${total} spaces\u27e9`);
      else if (spaces === 0 && tabs === 0) put(`\u27e8${total} newlines\u27e9\n`);
      else put(`\u27e8${total} blank characters\u27e9`);
      i = j;
      continue;
    }
    const cp = s.codePointAt(i);
    const len = lengthOf(cp);
    if (isHiddenCp(cp) || isOddSpaceCp(cp)) { const t = token(cp); put(t); expanded += t.length; } else { put(s.slice(i, i + len)); expanded += len; }
    i += len;
  }
  let text = out.join('');
  const capped = text.length > COMMAND_SHOWN;
  if (capped) text = `${text.slice(0, COMMAND_SHOWN)}\n\u2026and more that is not shown.`;
  return { text, expandedLength: expanded, tooLong: expanded > limit || capped, capped };
}
