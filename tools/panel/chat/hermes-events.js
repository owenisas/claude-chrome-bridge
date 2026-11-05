// Pure mapping from Hermes gateway events and server requests onto the client's normalized shapes
// (CONTRACT.md). No I/O, no timers: easy to test and safe to share.
import { MSG, plainAgentError, toolDoneSummary, toolSucceeded, toolSummary } from './hermes-text.js';

/** Per-session streaming state: one message id per turn, tool names by id, paragraph breaks between segments. */
export function createTurnState(sessionKey) {
  return { sessionKey, turns: 0, open: false, messageId: '', text: '', pendingBreak: false, tools: new Map() };
}

const nonEmpty = (v) => typeof v === 'string' && v.length > 0;

/**
 * Map one gateway event (`params` of an `event` frame) to zero or more normalized chat events.
 * `turn` is mutated. `sessionId` is the id the UI knows the session by.
 */
export function normalizeEvent(turn, event, sessionId) {
  const payload = event.payload && typeof event.payload === 'object' ? event.payload : {};
  const out = [];
  switch (event.type) {
    case 'message.start': {
      turn.turns += 1;
      turn.open = true;
      turn.text = '';
      turn.pendingBreak = false;
      turn.messageId = `${turn.sessionKey}-m${turn.turns}`;
      out.push({ type: 'message.start', sessionId, messageId: turn.messageId });
      out.push({ type: 'status', sessionId, busy: true, text: '' });
      break;
    }
    case 'message.delta': {
      if (!turn.open) { // a delta without a start (replay window began mid-turn): open the message first
        turn.turns += 1; turn.open = true; turn.text = ''; turn.messageId = `${turn.sessionKey}-m${turn.turns}`;
        out.push({ type: 'message.start', sessionId, messageId: turn.messageId });
      }
      if (payload.text === null) { turn.pendingBreak = turn.text.length > 0; break; } // segment boundary
      if (!nonEmpty(payload.text)) break;
      let text = payload.text;
      if (turn.pendingBreak && turn.text && !/\s$/.test(turn.text) && !/^\s/.test(text)) text = `\n\n${text}`;
      turn.pendingBreak = false;
      turn.text += text;
      out.push({ type: 'message.delta', sessionId, messageId: turn.messageId, text });
      break;
    }
    case 'message.interim': {
      // Commentary sealed between tool calls. Streamed copies already arrived as deltas.
      if (payload.already_streamed === true || !nonEmpty(payload.text)) break;
      return normalizeEvent(turn, { type: 'message.delta', payload: { text: payload.text } }, sessionId);
    }
    case 'message.complete': {
      const wasOpen = turn.open;
      if (!wasOpen) { turn.turns += 1; turn.messageId = `${turn.sessionKey}-m${turn.turns}`; }
      const text = typeof payload.text === 'string' ? payload.text : turn.text;
      const failed = payload.status === 'error';
      out.push({ type: 'message.complete', sessionId, messageId: turn.messageId, text });
      if (failed && !text.trim()) {
        out.push({ type: 'error', sessionId, message: MSG.agentProblem, detail: payload.error ? String(payload.error).slice(0, 300) : undefined });
      } else if (payload.warning && typeof payload.warning === 'string') {
        out.push({ type: 'status', sessionId, busy: true, text: payload.warning });
      }
      out.push({ type: 'status', sessionId, busy: false, text: '' });
      turn.open = false;
      turn.text = '';
      turn.pendingBreak = false;
      turn.tools.clear();
      break;
    }
    case 'tool.start': {
      const toolId = String(payload.tool_id ?? '');
      turn.tools.set(toolId, payload.name);
      out.push({ type: 'tool.start', sessionId, toolId, name: String(payload.name ?? ''), summary: toolSummary(payload.name, payload.context, payload.labels) });
      break;
    }
    case 'tool.complete': {
      const toolId = String(payload.tool_id ?? '');
      const name = String(payload.name ?? turn.tools.get(toolId) ?? '');
      turn.tools.delete(toolId);
      const ok = toolSucceeded(payload.result);
      out.push({ type: 'tool.complete', sessionId, toolId, name, ok, summary: toolDoneSummary(name, ok, payload.summary) });
      break;
    }
    case 'status.update': {
      const kind = String(payload.kind ?? 'status');
      if (kind === 'heartbeat' || kind === 'process' || !nonEmpty(payload.text)) break;
      const text = kind === 'compacting' ? 'Tidying up the conversation…' : payload.text.replace(/\s+/g, ' ').trim().slice(0, 160);
      out.push({ type: 'status', sessionId, busy: true, text });
      break;
    }
    case 'error': {
      out.push({ type: 'error', sessionId, message: plainAgentError(payload), detail: nonEmpty(payload.message) ? payload.message.slice(0, 300) : undefined });
      break;
    }
    default:
      break;
  }
  return out;
}

/** Stored history rows (session.resume `messages`) -> `{ role, text, toolName?, at? }`, oldest first. */
export function normalizeHistory(rows) {
  const out = [];
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row || typeof row !== 'object') continue;
    const at = typeof row.timestamp === 'number' && row.timestamp > 0 ? Math.round(row.timestamp * 1000) : undefined;
    if (row.role === 'tool') {
      out.push({ role: 'tool', text: toolSummary(row.name, row.context, row.labels), toolName: String(row.name ?? ''), ...(at ? { at } : {}) });
      continue;
    }
    if (row.role !== 'user' && row.role !== 'assistant') continue; // system rows are model scaffolding
    const text = typeof row.text === 'string' ? row.text : '';
    if (!text.trim()) continue;
    out.push({ role: row.role, text, ...(at ? { at } : {}) });
  }
  return out;
}

const APPROVAL_LABELS = {
  once: { label: 'Allow once' },
  session: { label: 'Allow for this chat' },
  deny: { label: "Don't allow" },
};

// Requests another window owns. Declined with 4404 ("no window here shows this chat") because the gateway
// said `declines_not_shown: true`; the agent then hears "nobody could help" at once instead of waiting.
const WINDOW_OWNED = new Set(['preview.act', 'preview.read', 'terminal.read', 'window.read', 'tour']);

/**
 * Describe a server request for the UI. Returns `{ unsupported: 'decline' | 'unknown' }` for requests this
 * client cannot show, otherwise `{ kind, entries: [...] }` where each entry becomes one `request` event.
 */
export function describeServerRequest(id, method, params) {
  if (WINDOW_OWNED.has(method)) return { unsupported: 'decline' };
  if (method === 'approval') {
    // No "always": it switches Hermes's safety check off for good, and this person cannot judge that.
    const wanted = Array.isArray(params.choices) && params.choices.length ? params.choices : ['once', 'session', 'deny'];
    const values = wanted.filter((c) => APPROVAL_LABELS[c]);
    if (!values.includes('deny')) values.push('deny');
    const description = typeof params.description === 'string' ? params.description.trim() : '';
    const command = typeof params.command === 'string' ? params.command.trim() : '';
    return {
      kind: 'approval',
      entries: [{
        id, kind: 'approval', title: 'Your agent wants to do something',
        body: description || (command ? 'It wants to run a command on its own computer.' : 'It needs your OK before it goes on.'),
        detail: command || undefined,
        choices: values.map((value) => ({ value, ...APPROVAL_LABELS[value] })),
      }],
    };
  }
  if (method === 'clarify') {
    const questions = Array.isArray(params.questions) ? params.questions.filter((q) => q && typeof q.qid === 'string') : [];
    if (!questions.length) return { unsupported: 'unknown' };
    return {
      kind: 'clarify',
      entries: questions.map((q) => ({
        id: questions.length === 1 ? id : `${id}#${q.qid}`, kind: 'clarify', title: 'Your agent has a question',
        body: String(q.question ?? ''),
        choices: Array.isArray(q.choices) ? q.choices.map((c) => ({ value: String(c), label: String(c) })) : [],
        qid: q.qid,
      })),
    };
  }
  // The guests have no administrator rights, and a box asking for "the computer's password" invites a laptop
  // password. Never shown: answered with an empty value, which the agent treats as a refusal.
  if (method === 'sudo') return { unsupported: 'refuse' };
  if (method === 'secret') {
    // Fixed wording. Only a plain variable name from the agent is repeated, never free text that could pose as a sign-in.
    const name = typeof params.env_var === 'string' && /^[A-Z][A-Z0-9_]{1,63}$/.test(params.env_var) ? params.env_var : '';
    return {
      kind: 'secret',
      entries: [{
        id, kind: 'secret', title: 'Your agent is asking for a secret key',
        body: name ? `It asks for: ${name}.` : 'It is asking for a private value.',
        choices: [], masked: true,
      }],
    };
  }
  return { unsupported: 'unknown' };
}

/** The answer frame `result` for a request, given the person's value. `entry` is the registry record. */
export function buildAnswer(entry, value) {
  if (entry.method === 'approval') {
    const allowed = new Set((entry.entries[0].choices ?? []).map((c) => c.value));
    return { choice: allowed.has(value) ? value : 'deny' };
  }
  if (entry.method === 'clarify') {
    const answers = {};
    for (const e of entry.entries) answers[e.qid] = entry.answers.get(e.id) ?? null;
    return { answers, outcome: 'submitted' };
  }
  return { value: typeof value === 'string' ? value : '' }; // sudo, secret
}

/** What to answer when nobody did: never an approval. */
export function refusalResult(method) {
  if (method === 'approval') return { choice: 'deny' };
  if (method === 'clarify') return {}; // cancel-all
  return { value: '' };
}
