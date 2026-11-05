// Every sentence the Hermes client shows to a person lives here, so it stays short, plain and jargon free.
// (Technical detail is kept on `error.detail` for support, never in these messages.)

export const MSG = {
  network: "I can't reach your agent right now. Check that your laptop is on the home Wi-Fi. I'll keep trying.",
  networkOnce: "I can't reach your agent right now. Check that your laptop is on the home Wi-Fi and try again.",
  lostConnection: 'The connection to your agent dropped. I am reconnecting.',
  notConnected: "Your agent isn't connected right now. I'm trying to reconnect.",
  signedOut: 'Please sign in to chat with your agent.',
  signInExpired: 'Your sign-in ran out. Please sign in again.',
  signInClosed: "You closed the sign-in window before finishing. Try again when you're ready.",
  signInTimeout: 'Sign-in took too long, so I stopped waiting. Please try again.',
  signInMismatch: "That sign-in didn't match what I was waiting for. Please try again.",
  signInNoTabs: "I couldn't open the sign-in page. Please try again.",
  refused: 'Your agent turned the connection down. Try signing in again.',
  tooNew: "Your agent was updated and this panel can't talk to it yet. Please ask the person who set it up for you.",
  generic: 'Something went wrong talking to your agent. Please try again.',
  agentProblem: 'Something went wrong with your agent. Try again, and if it keeps happening, tell the person who set it up for you.',
  noModel: "Your agent doesn't have a model set up yet. Please ask the person who set it up for you.",
  busy: 'Your agent is busy with something else. Try again in a moment.',
  restarting: 'Your agent is restarting. Try again in a moment.',
  unsupported: "This version of your agent can't do that yet.",
  sessionGone: 'That chat is no longer available.',
  requestGone: 'That question is no longer waiting for an answer.',
  requestLost: "I lost the connection before your answer got through. I'll ask again if your agent is still waiting.",
  turnFailed: 'That step did not work.',
  disposed: 'The chat was closed.',
};

/** An Error whose `message` is plain language. `kind` lets callers branch; `detail` is for support only. */
export class HermesError extends Error {
  constructor(message, { kind = 'generic', code, detail } = {}) {
    super(message);
    this.name = 'HermesError';
    this.kind = kind;
    if (code !== undefined) this.code = code;
    if (detail !== undefined) this.detail = detail;
  }
}

const VERBS = [
  [/^web_search$/, 'Searching the web'],
  [/^web_extract$/, 'Reading a web page'],
  [/^(terminal|shell|process)$/, 'Running a command'],
  [/^execute_code$/, 'Running a small program'],
  [/^read_file$/, 'Reading a file'],
  [/^write_file$/, 'Writing a file'],
  [/^(patch|edit_file)$/, 'Editing a file'],
  [/^search_files$/, 'Looking through files'],
  [/^vision_analyze$/, 'Looking at an image'],
  [/^image_generate$/, 'Making an image'],
  [/^text_to_speech$/, 'Speaking'],
  [/^delegate_task$/, 'Asking a helper'],
  [/^(todo|todo_write)$/, 'Updating the to-do list'],
  [/^memory$/, 'Updating its notes'],
  [/^skill/, 'Using a skill'],
  [/^clarify$/, 'Asking you a question'],
  [/^(cronjob|cron)/, 'Setting up a reminder'],
  [/^send_message$/, 'Sending a message'],
  [/browser|computer|navigate|tabs_|screenshot|read_page|find$/, 'Using the browser'],
];

export function toolVerb(name = '') {
  const clean = String(name).toLowerCase();
  for (const [pattern, verb] of VERBS) if (pattern.test(clean)) return verb;
  const readable = clean.replace(/^mcp[_-]/, '').replace(/[_-]+/g, ' ').trim();
  return readable ? `Using ${readable.slice(0, 40)}` : 'Working on it';
}

const clip = (text, max) => {
  const t = String(text ?? '').replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
};

/** "Searching the web: cat videos". Prefers a gateway label (tool-search bridge) when there is one. */
export function toolSummary(name, context, labels) {
  const label = Array.isArray(labels) && labels.find((l) => l && typeof l.text === 'string' && l.text.trim());
  if (label) return clip(label.text, 120);
  const verb = toolVerb(name);
  const detail = clip(context, 80);
  return detail ? `${verb}: ${detail}` : verb;
}

/** Did the tool succeed? Mirrors the gateway's own "a failed call the user still has to see" rule. */
export function toolSucceeded(result) {
  let data = result;
  if (typeof data === 'string') { try { data = JSON.parse(data); } catch { return true; } }
  if (!data || typeof data !== 'object') return true;
  if (data.success === false || data.ok === false) return false;
  if (typeof data.error === 'string' && data.error.trim()) return false;
  if (Number.isInteger(data.exit_code) && data.exit_code !== 0) return false;
  return true;
}

export function toolDoneSummary(name, ok, serverSummary) {
  if (ok) return clip(serverSummary, 120) || `${toolVerb(name)} done`;
  return MSG.turnFailed;
}

/** Map a gateway session-level `error` payload to something a person can act on. */
export function plainAgentError(payload) {
  const raw = typeof payload === 'string' ? payload : String(payload?.message ?? '');
  if (payload && payload.code === 'provider_not_configured' || /provider.{0,20}not configured|no (api )?key|not configured/i.test(raw)) return MSG.noModel;
  return MSG.agentProblem;
}

/** Map a JSON-RPC error code from the gateway to a plain sentence. */
export function plainRpcError(code) {
  if (code === 4009 || code === 4091) return MSG.busy;
  if (code === 5035) return MSG.restarting;
  if (code === -32601 || code === 4010) return MSG.unsupported;
  if (code === 4001 || code === 4007) return MSG.sessionGone;
  return MSG.generic;
}

export { clip };
