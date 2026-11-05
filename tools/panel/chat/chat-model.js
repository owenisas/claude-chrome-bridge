// The conversation as plain data. No DOM here, so it can be tested on its own.
//
// The model turns the client's normalized `chat` events (see CONTRACT.md) into a list of items and
// tells the view what changed. It never touches the wire protocol.
//
// Items (every item has `key` and `kind`):
//   user     { text, note }
//   agent    { text, streaming, messageId }
//   tool     { toolId, name, summary, done, status: 'running' | 'done' | 'failed' }
//   request  { requestId, rkind, title, body, detail, masked, choices, status: 'open' | 'answered' | 'closed',
//              answer, by: 'you' | 'elsewhere', reason }
//   error    { text }
//   note     { text }
//
// The client sends ONE message id per turn, and text on either side of a tool call arrives under that same id.
// So an agent message is a list of segments: a delta that arrives after something else was added (a tool line,
// a question) starts a new agent item below it, keeping the thread in the order things happened.
//
// Change events: { op: 'reset' } | { op: 'add'|'update'|'remove', item } | { op: 'busy', busy }
//                | { op: 'agent-done', item, replayed }  (a reply finished arriving; the view announces it)

export const HISTORY_LIMIT = 300;

export function createThreadModel() {
  /** @type {Array<any>} */
  let items = [];
  /** messageId -> { segments: [agent item, ...] } */
  const byMessage = new Map();
  const byTool = new Map();
  const listeners = new Set();
  let seq = 0;
  let sessionId = null;
  let busy = false;
  // After opening a chat whose turn is still running, `partial` is the text so far. The first message the
  // client sends afterwards carries on from it instead of starting a second bubble.
  let carryOn = null;

  const emit = (event) => { for (const fn of [...listeners]) fn(event); };
  const make = (kind, fields) => ({ key: `${kind}-${++seq}`, kind, rev: 0, ...fields });
  const touch = (item) => { item.rev++; emit({ op: 'update', item }); };
  const add = (item) => { items.push(item); emit({ op: 'add', item }); return item; };
  const remove = (item) => {
    const at = items.indexOf(item);
    if (at < 0) return;
    items.splice(at, 1);
    if (item.toolId) byTool.delete(item.toolId);
    for (const record of byMessage.values()) record.segments = record.segments.filter((s) => s !== item);
    if (carryOn === item) carryOn = null;
    emit({ op: 'remove', item });
  };
  const clearMaps = () => { byMessage.clear(); byTool.clear(); carryOn = null; };

  function setBusy(value) {
    value = Boolean(value);
    if (value === busy) return;
    busy = value;
    if (!busy) finishTurn();
    emit({ op: 'busy', busy });
  }

  /** The turn is over: nothing is still running, and any open question is closed. */
  function finishTurn() {
    for (const item of items) {
      if (item.kind === 'tool' && item.status === 'running') { item.status = 'done'; touch(item); }
      if (item.kind === 'agent' && item.streaming) { item.streaming = false; touch(item); }
    }
    closeAll('cancelled');
  }

  function closeAll(reason) {
    for (const item of items) if (item.kind === 'request' && item.status === 'open') closeItem(item, reason, 'elsewhere');
  }

  function closeItem(item, reason, by) {
    if (item.status !== 'open') return;
    item.status = reason === 'answered' ? 'answered' : 'closed';
    item.reason = reason;
    item.by = by;
    touch(item);
  }

  /** The record for a message id, and its newest agent item (made on demand). */
  function segmentFor(messageId, { start }) {
    let record = messageId ? byMessage.get(messageId) : null;
    if (!record) {
      record = { segments: [] };
      if (messageId) byMessage.set(messageId, record);
      if (carryOn) { record.segments.push(carryOn); record.carried = carryOn.text; carryOn.messageId = messageId || ''; carryOn = null; }
    }
    let last = record.segments[record.segments.length - 1];
    // Something was added after the last piece of this message: the next words belong below it.
    if (!last || (!start && items[items.length - 1] !== last)) {
      last = add(make('agent', { text: '', streaming: false, messageId: messageId || '' }));
      record.segments.push(last);
    }
    return { record, last };
  }

  const model = {
    get items() { return items; },
    get busy() { return busy; },
    get sessionId() { return sessionId; },
    get hasOpenRequest() { return items.some((i) => i.kind === 'request' && i.status === 'open'); },

    on(fn) { listeners.add(fn); return () => listeners.delete(fn); },

    /** Which live chat the model listens to. Events for any other chat are ignored. */
    setSession(id) { sessionId = id || null; },

    reset() {
      items = [];
      clearMaps();
      busy = false;
      emit({ op: 'reset' });
      emit({ op: 'busy', busy });
    },

    /**
     * Replace everything with a saved chat. `messages` is what resumeSession returns. `running` says a turn is
     * still going; `partial` is the agent's text so far, which later words carry on from.
     */
    loadHistory(messages, { running = false, partial = '' } = {}) {
      // The client lists questions that are still waiting while it resumes a chat, i.e. before this runs.
      // They are still open, so they must outlive the redraw.
      const waiting = items.filter((i) => i.kind === 'request' && i.status === 'open');
      items = [];
      clearMaps();
      const list = Array.isArray(messages) ? messages : [];
      const shown = list.length > HISTORY_LIMIT ? list.slice(-HISTORY_LIMIT) : list;
      if (shown.length < list.length) items.push(make('note', { text: 'Earlier messages are not shown.' }));
      for (const m of shown) {
        const text = typeof m.text === 'string' ? m.text : '';
        if (m.role === 'user') {
          if (text.trim()) items.push(make('user', { text, note: '' }));
        } else if (m.role === 'tool') {
          items.push(make('tool', { toolId: '', name: m.toolName || '', summary: text, done: '', status: 'done' }));
        } else if (text.trim()) {
          items.push(make('agent', { text, streaming: false, messageId: '' }));
        }
      }
      if (typeof partial === 'string' && partial.trim()) {
        carryOn = make('agent', { text: partial, streaming: true, messageId: '' });
        items.push(carryOn);
      }
      items.push(...waiting);
      busy = Boolean(running);
      emit({ op: 'reset' });
      emit({ op: 'busy', busy });
    },

    addUser(text) {
      carryOn = null;
      return add(make('user', { text, note: '' }));
    },
    setUserNote(item, note) { item.note = note || ''; touch(item); },
    removeItem(item) { remove(item); },

    addError(text) {
      const last = items[items.length - 1];
      if (last && last.kind === 'error' && last.text === text) return last;
      return add(make('error', { text }));
    },

    /**
     * A question from the agent. A replayed one (listed again after a reconnect) with the same id as a card
     * that was closed because the connection dropped opens that card again.
     */
    addRequest(request) {
      if (!request || request.id == null) return null;
      const fields = {
        rkind: request.kind || 'clarify',
        title: String(request.title || ''),
        body: String(request.body || ''),
        detail: typeof request.detail === 'string' ? request.detail : '',
        masked: Boolean(request.masked) || request.kind === 'secret' || request.kind === 'sudo',
        choices: Array.isArray(request.choices) ? request.choices.map((c) => ({ value: c.value, label: String(c.label == null ? c.value : c.label), danger: Boolean(c.danger) })) : [],
      };
      const existing = items.find((i) => i.kind === 'request' && i.requestId === request.id);
      if (existing) {
        if (existing.status === 'closed' && existing.reason === 'lost') {
          Object.assign(existing, fields, { status: 'open', answer: '', by: '', reason: '' });
          touch(existing);
        }
        return existing;
      }
      carryOn = null;
      return add(make('request', { requestId: request.id, ...fields, status: 'open', answer: '', by: '', reason: '' }));
    },
    answerRequest(requestId, answerLabel) {
      const item = items.find((i) => i.kind === 'request' && i.requestId === requestId);
      if (!item || item.status !== 'open') return;
      item.status = 'answered';
      item.answer = answerLabel || '';
      item.skipped = answerLabel === null;   // the person chose to skip a private question
      item.by = 'you';
      item.reason = 'answered';
      touch(item);
    },
    /** The client took a card down: answered elsewhere, withdrawn, refused for you, or the connection dropped. */
    closeRequest(requestId, reason) {
      const item = items.find((i) => i.kind === 'request' && i.requestId === requestId);
      if (item) closeItem(item, reason || 'cancelled', 'elsewhere');
    },
    /** Fallback for when the client's own `requestdone` has not arrived. */
    expireRequests() { closeAll('cancelled'); },

    setBusy,

    /** Feed one normalized `chat` event. Returns true when it belonged to this chat. */
    applyChat(event) {
      if (!event || !sessionId || event.sessionId !== sessionId) return false;
      switch (event.type) {
        case 'message.start': {
          const { last } = segmentFor(event.messageId, { start: true });
          last.streaming = true;
          touch(last);
          setBusy(true);
          break;
        }
        case 'message.delta': {
          const { record, last } = segmentFor(event.messageId, { start: false });
          let text = typeof event.text === 'string' ? event.text : '';
          if (!last.text) text = text.trimStart();   // the first words of a segment start flush left
          last.text += text;
          last.streaming = true;
          for (const s of record.segments) if (s !== last && s.streaming) { s.streaming = false; touch(s); }
          touch(last);
          setBusy(true);
          break;
        }
        case 'message.complete': {
          const found = segmentFor(event.messageId, { start: true });
          const { record } = found;
          let last = found.last;
          const finalText = typeof event.text === 'string' ? event.text : '';
          if (finalText.trim() && !last.text.trim() && items[items.length - 1] !== last) {
            // the words only arrive now, after tool lines were added: they belong at the end, not above them
            remove(last);
            last = add(make('agent', { text: '', streaming: false, messageId: event.messageId || '' }));
            record.segments.push(last);
          }
          // One piece: the final text is the truth. Several pieces: what streamed is what was shown between the
          // tool lines, so keep it and only fill the last piece if it is somehow empty.
          // After a resume the final text may hold only the words that came after it (the client builds it from
          // what it streamed). Never let that wipe the text that was already there.
          const keepsTheStart = !record.carried || finalText.trim().startsWith(record.carried.trim().slice(0, 40));
          if (typeof event.text === 'string' && keepsTheStart && (record.segments.length === 1 || !last.text.trim())) last.text = event.text;
          for (const s of record.segments) { s.streaming = false; }
          for (const s of [...record.segments]) if (!s.text.trim()) remove(s);
          for (const s of record.segments) touch(s);
          const shown = record.segments[record.segments.length - 1];
          if (shown) emit({ op: 'agent-done', item: shown, replayed: Boolean(event.replayed) });
          break;
        }
        case 'tool.start': {
          carryOn = null;
          let item = event.toolId ? byTool.get(event.toolId) : null;
          if (!item) {
            item = add(make('tool', { toolId: event.toolId || '', name: event.name || '', summary: event.summary || '', done: '', status: 'running' }));
            if (event.toolId) byTool.set(event.toolId, item);
          }
          setBusy(true);
          break;
        }
        case 'tool.complete': {
          let item = event.toolId ? byTool.get(event.toolId) : null;
          if (!item) {
            item = add(make('tool', { toolId: event.toolId || '', name: event.name || '', summary: '', done: '', status: 'running' }));
            if (event.toolId) byTool.set(event.toolId, item);
          }
          if (event.name) item.name = event.name;
          if (typeof event.summary === 'string') item.done = event.summary;
          item.status = event.ok === false ? 'failed' : 'done';
          touch(item);
          break;
        }
        case 'status':
          setBusy(Boolean(event.busy));
          break;
        case 'error':
          for (const item of items) if (item.kind === 'agent' && item.streaming) { item.streaming = false; touch(item); }
          model.addError(typeof event.message === 'string' && event.message ? event.message : 'Something went wrong.');
          setBusy(false);
          break;
        default:
          return false;
      }
      return true;
    },
  };
  return model;
}
