// Small pure helpers for the Chat view: wording, names and times. No DOM here.
// Everything the person reads is written for someone who is not technical.
//
// Anything that comes from an agent or the server is bounded in size FIRST and cleaned of bidi,
// zero-width and control characters (chat-text.js), and nothing here uses a pattern that can backtrack.

import { boundedText, cleanText } from './chat-text.js';

/** "mei" -> "Mei's agent". Falls back to "Your agent". */
export function profileTitle(profile) {
  const name = String(profile || '').trim();
  if (!name) return 'Your agent';
  const shown = name.charAt(0).toUpperCase() + name.slice(1);
  return `${shown}'s agent`;
}

const CONNECTION = {
  'signed-out': 'Signed out',
  'signing-in': 'Signing in…',
  connecting: 'Connecting…',
  ready: 'Connected',
  reconnecting: 'Reconnecting…',
  error: 'Not connected',
};

/** Text for the connection indicator. The indicator also differs in shape, not only colour. */
export function connectionLabel(state) {
  return CONNECTION[state] || CONNECTION.error;
}

/** True when the chat itself (thread + composer) can be shown. */
export function isLive(state) {
  return state === 'ready' || state === 'reconnecting';
}

/** What to tell the person when the agent cannot be reached. */
export const CALM_UNREACHABLE = "Check that you're on your home Wi-Fi and that no VPN is on. Then try again.";

/**
 * The line under "Can't reach your agent." The client writes as "I" ("I can't reach your agent right now"),
 * which repeats the title and speaks in the first person. The panel speaks to the person, calmly, so a
 * first-person or empty message becomes the calm line. Anything else (for example "ask the person who set
 * it up for you") is already addressed to the person and is kept.
 */
export function errorBody(message) {
  const text = cleanText(boundedText(message, 400)).trim();
  return !text || /^i\b/i.test(text) ? CALM_UNREACHABLE : text;
}

/** Placeholder text inside the message box for each state. */
export function placeholderFor(state) {
  switch (state) {
    case 'ready': return 'Message your agent';
    case 'reconnecting': return 'Reconnecting\u2026 keep typing';   // short enough for one line at 320 px
    case 'signed-out': return 'Sign in to start chatting';
    case 'signing-in': return 'Waiting for you to sign in…';
    case 'connecting': return 'Connecting to your agent…';
    default: return 'Not connected';
  }
}

/** A short note under a message that was sent while the agent was busy. */
export function noteForSubmit(mode) {
  switch (mode) {
    case 'queued': return 'Your agent will read this when it finishes.';
    case 'steered': return 'Sent. Your agent will take it into account.';
    case 'redirected': return 'Your agent switched to this.';
    default: return '';
  }
}

/** Plain sentence for something that failed. Never shows a raw error name. */
export function friendlyError(error, fallback = 'Something went wrong. Try again.') {
  const message = error && typeof error.message === 'string' ? error.message.trim() : '';
  if (!message || /^(TypeError|NetworkError|Failed to fetch|Load failed)/i.test(message)) return fallback;
  return message;
}

// ---- tool names -------------------------------------------------------------------------------

const TOOL_RULES = [
  [/search/i, 'Searching'],
  [/(browser|navigate|click|screenshot|tab|page|computer)/i, 'Using your browser'],
  [/(terminal|shell|bash|exec|command|process)/i, 'Running a command'],
  [/(write|edit|patch|create_file|save)/i, 'Editing a file'],
  [/(read|file|cat|list_dir|glob|grep)/i, 'Reading files'],
  [/(image|vision|photo|picture)/i, 'Looking at an image'],
  [/(memory|remember|recall)/i, 'Using memory'],
  [/(skill)/i, 'Using a skill'],
  [/(fetch|extract|scrape|http|url|web)/i, 'Reading a web page'],
  [/(todo|plan|task)/i, 'Planning'],
];

const NAME_LIMIT = 200;
const SUMMARY_LIMIT = 4000;

/** A plain label for a tool. Unknown tools get their own name, tidied up. */
export function toolLabel(name) {
  const raw = cleanText(boundedText(name, NAME_LIMIT)).trim();
  if (!raw) return 'Working';
  for (const [pattern, label] of TOOL_RULES) if (pattern.test(raw)) return label;
  const tidy = raw.replace(/^mcp[_-]+/i, '').replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').trim();
  return tidy ? tidy.charAt(0).toUpperCase() + tidy.slice(1) : 'Working';
}

/** "... done" says nothing new (a word boundary before the last four letters). */
function endsWithDone(text) {
  const lower = text.toLowerCase();
  if (!lower.endsWith('done')) return false;
  return lower.length === 4 || !/[a-z0-9_]/.test(lower[lower.length - 5]);
}

/**
 * What to show for one tool line. The client already writes a plain phrase such as
 * "Searching the web: cat videos" (start) and "Searching the web done" or "That step did not work."
 * (finish); old chats give only the first. Summaries are thin, so nothing here needs rich text.
 *   label   the verb ("Searching the web"), from the phrase or from the tool's name
 *   detail  what it is working on, or why it failed
 *   more    extra text worth opening the line for ('' when the line already says it all)
 */
export function toolParts(item) {
  const start = cleanText(boundedText(item && item.summary, SUMMARY_LIMIT)).trim();
  const done = cleanText(boundedText(item && item.done, SUMMARY_LIMIT)).trim();
  const colon = start.indexOf(': ');
  const label = (colon > 0 ? start.slice(0, colon) : start) || toolLabel(item && item.name);
  const context = colon > 0 ? start.slice(colon + 2) : '';
  const finish = done && !endsWithDone(done) ? done : '';
  const failed = Boolean(item) && item.status === 'failed';
  const detail = failed ? (finish || context) : (context || finish);
  const lines = [start, finish].filter(Boolean);
  const more = finish || context.length > 40 ? lines.join('\n') : '';
  return { label, detail, more };
}

/** Words a screen reader hears after a tool line. */
export function toolStatusWords(status) {
  if (status === 'running') return 'working';
  if (status === 'failed') return "didn't work";
  return 'done';
}

// ---- time and text ----------------------------------------------------------------------------

const DAY = 24 * 60 * 60e3;

const sameDay = (a, b, timeZone) => {
  const key = (t) => new Date(t).toLocaleDateString('en-CA', { timeZone });
  return key(a) === key(b);
};

/**
 * "Started 2:40 pm", "Started yesterday", "Started 27 Oct". Hermes lists when a chat was started, not
 * when it was last used, so the label says so instead of implying recent activity.
 */
export function startedLabel(at, now = Date.now(), { locale, timeZone } = {}) {
  const time = Number(at);
  if (!Number.isFinite(time) || time <= 0) return '';
  try {
    if (sameDay(time, now, timeZone)) {
      return `Started ${new Date(time).toLocaleTimeString(locale, { hour: 'numeric', minute: '2-digit', timeZone })}`;
    }
    if (sameDay(time, now - DAY, timeZone)) return 'Started yesterday';
    return `Started ${new Date(time).toLocaleDateString(locale, { day: 'numeric', month: 'short', timeZone })}`;
  } catch { return ''; }
}

const TRAILING_PUNCTUATION = ' \t\n.,;:!?-';

/** Cut long text at a word-ish boundary and add an ellipsis. Bounded and cleaned first. */
export function clip(text, max) {
  const s = cleanText(boundedText(text, max * 8 + 64)).replace(/\s+/g, ' ').trim();
  if (s.length <= max) return s;
  const cut = s.slice(0, max);
  const space = cut.lastIndexOf(' ');
  let end = space > max * 0.6 ? space : cut.length;
  while (end > 0 && TRAILING_PUNCTUATION.includes(cut[end - 1])) end -= 1;
  return `${cut.slice(0, end)}\u2026`;
}

// ---- Markdown with the marks taken out ---------------------------------------------------------------
// For screen reader announcements and the list of chats. Only the first PLAIN_LIMIT characters are ever
// looked at, and every step below is one pass over what is left, so a hostile reply cannot slow it down.

export const PLAIN_LIMIT = 2000;

/** A line made only of | : - and blanks (a table separator or a rule), at least three characters long. */
function isRuleLine(line) {
  if (line.length < 3) return false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c !== '|' && c !== ':' && c !== '-' && c !== ' ' && c !== '\t') return false;
  }
  return true;
}

/** Remove a leading "# ", "> ", "- ", "* ", "+ " or "1. " / "1) " (up to three blanks first). */
function stripLineMarker(line) {
  let i = 0;
  while (i < 3 && (line[i] === ' ' || line[i] === '\t')) i++;
  let j = i;
  const c = line[j];
  if (c === '#') { while (j < line.length && j - i < 6 && line[j] === '#') j++; } else if (c === '>' || c === '-' || c === '*' || c === '+') j++;
  else if (c >= '0' && c <= '9') {
    while (j < line.length && line[j] >= '0' && line[j] <= '9') j++;
    if (line[j] === '.' || line[j] === ')') j++; else return line;
  } else return line;
  if (line[j] !== ' ' && line[j] !== '\t') return line;
  while (line[j] === ' ' || line[j] === '\t') j++;
  return line.slice(j);
}

/** [label](url) and ![alt](url) become label / alt, in a single pass (each ")" is looked up once, in order). */
function stripLinks(s) {
  const closes = [];
  for (let i = 0; i < s.length; i++) if (s.charCodeAt(i) === 41) closes.push(i);
  let next = 0;
  let last = 0;
  let open = -1;
  const out = [];
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c === 91) open = i;
    else if (c === 93) {
      if (open >= 0 && s.charCodeAt(i + 1) === 40) {
        while (next < closes.length && closes[next] < i + 2) next++;
        if (next < closes.length) {
          const end = closes[next];
          const start = open > 0 && s.charCodeAt(open - 1) === 33 ? open - 1 : open;
          if (start >= last) {
            out.push(s.slice(last, start), s.slice(open + 1, i));
            last = end + 1;
            i = end;
          }
        }
      }
      open = -1;
    }
  }
  out.push(s.slice(last));
  return out.join('');
}

/** Markdown with the marks taken out, for announcements and list previews. */
export function plainText(markdown) {
  const text = cleanText(boundedText(markdown, PLAIN_LIMIT));
  const lines = [];
  for (const raw of text.split('\n')) {
    if (isRuleLine(raw)) continue;
    const fence = raw.indexOf('```');
    lines.push(stripLineMarker(fence >= 0 ? raw.slice(0, fence) : raw));
  }
  return stripLinks(lines.join(' '))
    .replace(/[*_`~|]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/** One line for a chat in the list: its title, or a plain stand-in. */
export function sessionTitle(session) {
  const title = clip(session && session.title, 80);
  if (title) return title;
  const preview = clip(plainText(session && session.preview), 60);
  return preview || 'Untitled chat';
}
