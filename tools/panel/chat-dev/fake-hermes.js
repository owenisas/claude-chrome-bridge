// Dev harness only. Stands in for ./hermes-client.js (served at that URL by serve.mjs) and
// implements the client API in tools/panel/chat/CONTRACT.md against scripted scenarios.
// It follows the real client's shapes (CONTRACT.md "Additions made by the client"): one message id per turn,
// phrase-style tool summaries, the approval request with `detail`, `requestdone`, `resync`, replayed events
// and `running`/`partial` on resume. It proves the Chat view reacts correctly to the normalized events;
// it does not prove the real wire protocol.
import { world, sleep, requestSite } from '/chat-dev/fake-world.js';
import { SCENARIOS, SEEDS, OLDER_CHATS, SHORT_REPLY } from '/chat-dev/scenarios.js';

const scenario = SCENARIOS[world.scenario] || SCENARIOS.default;
const SERVER_KEY = `ccb-fake-server:${world.scenario}`;
const STORAGE_PREFIX = `ccb-fake:${world.scenario}:`;

class Aborted extends Error {}

function loadServer() {
  if (!world.params.get('fresh')) {
    try { const saved = JSON.parse(sessionStorage.getItem(SERVER_KEY)); if (saved) return saved; } catch { /* start fresh */ }
  }
  const sessions = {};
  const now = Date.now();
  OLDER_CHATS.forEach((c, i) => {
    sessions[`old-${i + 1}`] = {
      title: c.title, updatedAt: now - c.hours * 3600e3,
      messages: [{ role: 'user', text: c.preview }, { role: 'assistant', text: 'Sure. Here is what I found.' }],
    };
  });
  if (scenario.seed) {
    const seed = SEEDS[scenario.seed]();
    sessions['stored-seed'] = { title: seed.title, updatedAt: now - 60e3, messages: seed.messages };
    // "last opened chat": chrome.storage.local is shimmed onto sessionStorage by shim.js
    if (sessionStorage.getItem(`${STORAGE_PREFIX}ccb.chat.lastSession`) === null) {
      sessionStorage.setItem(`${STORAGE_PREFIX}ccb.chat.lastSession`, JSON.stringify('stored-seed'));
    }
  }
  return { next: 1, sessions };
}

const lastText = (s) => { for (let i = s.messages.length - 1; i >= 0; i--) if (s.messages[i].role === 'assistant' && s.messages[i].text) return s.messages[i].text; return ''; };
const clip = (s, n) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

class FakeHermes extends EventTarget {
  constructor({ dashboard }) {
    super();
    this.dashboard = dashboard;
    this.state = 'signed-out';
    this.error = '';
    this.signedIn = true;
    this.freeze = '';
    this.failConnects = 0;
    this.failSubmits = 0;
    this.failLists = 0;
    this.dropAfter = null;
    this.midturn = false;
    this.resyncAfter = 0;
    this.server = loadServer();
    this.live = new Map();
    this.liveCount = 0;
    this.pending = new Map();       // request id -> resolve
    this.openRequests = new Map();  // request id -> { detail, sessionId } (still waiting at the "gateway")
    this.lastLive = '';
    this.counter = 0;
    if (scenario.boot) scenario.boot(this);
    this.state = this.signedIn ? 'connecting' : 'signed-out';
    world.hermes = this;
  }

  #save() { try { sessionStorage.setItem(SERVER_KEY, JSON.stringify(this.server)); } catch { /* fine */ } }
  #set(state, error = '') {
    this.state = state;
    this.error = error;
    this.dispatchEvent(new CustomEvent('state', { detail: { state, error } }));
  }
  #chat(type, sessionId, rest = {}) { this.dispatchEvent(new CustomEvent('chat', { detail: { type, sessionId, ...rest } })); }
  #requestDone(id, reason) { this.dispatchEvent(new CustomEvent('requestdone', { detail: { id, reason } })); }

  // ---- contract: state and sign-in ------------------------------------------------------------

  async connect() {
    if (this.state === 'ready') return;
    if (!this.signedIn) { this.#set('signed-out'); return; }
    if (this.freeze) { this.#set(this.freeze); return; }
    this.#set('connecting');
    await sleep(700);
    if (this.failConnects > 0) {
      this.failConnects--;
      this.#set('error', "I can't reach your agent right now. Check that your laptop is on the home Wi-Fi. I'll keep trying.");
      throw new Error(this.error);
    }
    this.#set('ready');
    if (this.dropAfter) {
      const { at, for: ms } = this.dropAfter;
      this.dropAfter = null;
      setTimeout(() => this.drop(ms), at / world.speed);
    }
    if (this.resyncAfter) setTimeout(() => this.resync(), this.resyncAfter / world.speed);
  }

  async signIn() {
    this.#set('signing-in');
    await sleep(1800);
    this.signedIn = true;
    this.#set('connecting');
    await sleep(500);
    this.#set('ready');
  }

  async signOut() { this.signedIn = false; this.#set('signed-out'); }
  async disconnect() { this.#set('signed-out'); }
  dispose() {}

  /**
   * Console helper: the connection drops for `ms`, then comes back. Open questions are taken down (`lost`);
   * what the agent did meanwhile is replayed (flagged) before `ready`; a question still waiting is listed again.
   */
  drop(ms = 5000) {
    if (this.state !== 'ready') return;
    this.#set('reconnecting', 'The connection to your agent dropped. I am reconnecting.');
    for (const id of this.openRequests.keys()) this.#requestDone(id, 'lost');
    setTimeout(() => {
      const live = this.live.get(this.lastLive);
      const record = live && this.server.sessions[live.storedId];
      if (scenario.seed === 'reconnecting' && record && !record.messages.some((m) => m.text && m.text.startsWith('Welcome back'))) {
        const text = 'Welcome back. While the connection was down I finished checking the **last ferry time**: 10:30 pm.';
        record.messages.push({ role: 'assistant', text });
        this.#save();
        const messageId = `${this.lastLive}-m${++this.counter}`;
        this.#chat('message.start', this.lastLive, { messageId, replayed: true });
        this.#chat('message.delta', this.lastLive, { messageId, text, replayed: true });
        this.#chat('message.complete', this.lastLive, { messageId, text, replayed: true });
        this.#chat('status', this.lastLive, { busy: false, text: '', replayed: true });
      }
      for (const [id, info] of this.openRequests) this.dispatchEvent(new CustomEvent('request', { detail: { ...info.detail, replayed: true } }));
      this.#set('ready');
    }, ms / world.speed);
  }

  /** Console helper: the client could not catch up, so the view must redraw from resumeSession. */
  resync() {
    const live = this.live.get(this.lastLive);
    if (!live) return;
    const record = this.server.sessions[live.storedId];
    record.messages.push({ role: 'assistant', text: 'Update: the agent restarted and picked up where it left off. The **ferry timetable** is saved.' });
    this.#save();
    this.#chat('resync', this.lastLive);
  }

  // ---- contract: chats ------------------------------------------------------------------------

  async listSessions({ limit = 30 } = {}) {
    await sleep(350);
    if (this.failLists > 0) { this.failLists--; throw new Error("We couldn't load your chats. Check your connection and try again."); }
    return Object.entries(this.server.sessions)
      .map(([id, s]) => ({ id, title: s.title, updatedAt: s.updatedAt, preview: clip(lastText(s), 100) }))
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, limit);
  }

  async createSession() {
    await sleep(150);
    const storedId = `chat-${this.server.next++}`;
    this.server.sessions[storedId] = { title: '', updatedAt: Date.now(), messages: [] };
    this.#save();
    return { sessionId: this.#open(storedId), storedId };
  }

  #open(storedId) {
    const sessionId = `live-${++this.liveCount}`;
    this.live.set(sessionId, { storedId, ctl: { stopped: false }, busy: false, queue: [] });
    this.lastLive = sessionId;
    return sessionId;
  }

  async resumeSession(storedId) {
    await sleep(300);
    const record = this.server.sessions[storedId];
    if (!record) throw new Error('That chat is no longer available.');
    const sessionId = this.#open(storedId);
    const result = { sessionId, storedId, messages: record.messages.map((m) => ({ ...m })), running: false, partial: '' };
    if (this.midturn && storedId === 'stored-seed') {
      // the agent is mid-answer: the text so far comes back as `partial`, and the rest follows as a NEW message
      this.midturn = false;
      const last = record.messages.at(-1);
      result.running = true;
      result.partial = last.text;
      result.messages.pop();
      setTimeout(() => this.#continueMidturn(sessionId, last.text), 1200 / world.speed);
    }
    return result;
  }

  async #continueMidturn(sessionId, soFar) {
    const live = this.live.get(sessionId);
    if (!live) return;
    live.busy = true;
    const messageId = `${sessionId}-m${++this.counter}`;
    const rest = '\n- Afternoon: 29 C, sunny\n- Rain chance: about 10%\n\nTake light clothes and a bottle of water.';
    this.#chat('message.start', sessionId, { messageId });
    this.#chat('status', sessionId, { busy: true, text: '' });
    for (let i = 0; i < rest.length; i += 4) {
      await sleep(40);
      this.#chat('message.delta', sessionId, { messageId, text: rest.slice(i, i + 4) });
    }
    const record = this.server.sessions[live.storedId];
    record.messages.push({ role: 'assistant', text: `${soFar}${rest}` });
    this.#save();
    this.#chat('message.complete', sessionId, { messageId, text: `${soFar}${rest}` });   // the gateway sends the whole text
    this.#chat('status', sessionId, { busy: false, text: '' });
    live.busy = false;
  }

  // ---- contract: messages ---------------------------------------------------------------------

  async submit(sessionId, text) {
    await sleep(120);
    if (this.failSubmits > 0) { this.failSubmits--; throw new Error('Your message was not delivered. Your agent may be offline.'); }
    const live = this.live.get(sessionId);
    if (!live) throw new Error('This chat is not open any more. Start a new chat.');
    const record = this.server.sessions[live.storedId];
    record.messages.push({ role: 'user', text, at: Date.now() });
    if (!record.title) record.title = clip(text, 60);
    record.updatedAt = Date.now();
    this.#save();
    if (live.busy) { live.queue.push(text); return 'queued'; }
    this.#turn(sessionId, scenario.respond || (async (c) => { await c.say(SHORT_REPLY); }), text);
    return 'streaming';
  }

  async interrupt(sessionId) {
    const live = this.live.get(sessionId);
    if (!live) return;
    live.ctl.stopped = true;
    for (const [id, resolve] of this.pending) { this.pending.delete(id); this.openRequests.delete(id); this.#requestDone(id, 'cancelled'); resolve(null); }
    await sleep(100);
  }

  async answer(requestId, value) {
    await sleep(150);
    const resolve = this.pending.get(requestId);
    if (!resolve) throw new Error('That question is no longer waiting for an answer.');
    this.pending.delete(requestId);
    this.openRequests.delete(requestId);
    this.#requestDone(requestId, 'answered');
    resolve(value);
  }

  /** Console helper: run any script as the agent's next turn on the newest open chat. */
  run(script) { return this.#turn(this.lastLive, script, ''); }

  // ---- the agent's side -----------------------------------------------------------------------

  async #turn(sessionId, script, text) {
    const live = this.live.get(sessionId);
    if (!live) return;
    live.busy = true;
    live.ctl = { stopped: false };
    const turn = { messageId: '', last: '' };
    this.#chat('status', sessionId, { busy: true, text: '' });
    try {
      await script(this.#helpers(sessionId, live, turn), text);
    } catch (e) {
      if (!(e instanceof Aborted)) this.#chat('error', sessionId, { message: 'Something went wrong with your agent. Try again, and if it keeps happening, tell the person who set it up for you.' });
    }
    // one `message.complete` ends the turn: its text is the last piece the agent wrote
    if (turn.messageId) this.#chat('message.complete', sessionId, { messageId: turn.messageId, text: turn.last });
    live.busy = false;
    this.#chat('status', sessionId, { busy: false, text: '' });
    const next = live.queue.shift();
    if (next) this.#turn(sessionId, scenario.respond || (async (c) => { await c.say(SHORT_REPLY); }), next);
  }

  #helpers(sessionId, live, turn) {
    const ctl = live.ctl;
    const record = this.server.sessions[live.storedId];
    const nap = async (ms) => {
      const end = performance.now() + ms / world.speed;
      while (performance.now() < end) {
        if (ctl.stopped) throw new Aborted();
        await new Promise((r) => setTimeout(r, Math.max(1, Math.min(50, end - performance.now()))));
      }
      if (ctl.stopped) throw new Aborted();
    };
    const self = this;
    return {
      think: (ms) => nap(ms),
      /** Write text. Several `say` calls in one turn are one message with the same id, like the real client. */
      async say(text, { speed = 1 } = {}) {
        const again = Boolean(turn.messageId);
        if (!again) {
          turn.messageId = `${sessionId}-m${++self.counter}`;
          self.#chat('message.start', sessionId, { messageId: turn.messageId });
        }
        let shown = 0;
        turn.last = '';
        const out = again ? `\n\n${text}` : text;   // the client puts a blank line between pieces
        try {
          while (shown < out.length) {
            const step = 2 + ((shown * 7) % 5);
            const piece = out.slice(shown, shown + step);
            shown += step;
            turn.last += piece;
            self.#chat('message.delta', sessionId, { messageId: turn.messageId, text: piece });
            await nap(28 / speed);
          }
        } finally {
          turn.last = turn.last.trim();
          if (turn.last) { record.messages.push({ role: 'assistant', text: turn.last, at: Date.now() }); record.updatedAt = Date.now(); self.#save(); }
        }
      },
      /** A tool call. `verb` and `context` become the phrase the real client writes; `result` is a finish note. */
      async tool(name, verb, context, { ms = 1200, ok = true, result = '' } = {}) {
        const toolId = `t-${++self.counter}`;
        const start = context ? `${verb}: ${context}` : verb;
        self.#chat('tool.start', sessionId, { toolId, name, summary: start });
        await nap(ms);
        self.#chat('tool.complete', sessionId, { toolId, name, ok, summary: ok ? (result || `${verb} done`) : 'That step did not work.' });
        record.messages.push({ role: 'tool', toolName: name, text: start, at: Date.now() });
        self.#save();
      },
      /** Ask the person. Resolves with their answer, or throws if the turn was stopped. */
      async ask(request) {
        const id = request.id || `ask-${++self.counter}`;
        const detail = { id, sessionId, ...request };
        self.openRequests.set(id, { detail });
        self.dispatchEvent(new CustomEvent('request', { detail }));
        const value = await new Promise((resolve) => { self.pending.set(id, resolve); });
        if (value === null) throw new Aborted();
        return value;
      },
      /** The agent asks, then the question is taken away without an answer (answered elsewhere, or withdrawn). */
      async askThenWithdraw(request, reason, afterMs = 2500) {
        const id = `ask-${++self.counter}`;
        const detail = { id, sessionId, ...request };
        self.openRequests.set(id, { detail });
        self.dispatchEvent(new CustomEvent('request', { detail }));
        await nap(afterMs);
        self.openRequests.delete(id);
        self.#requestDone(id, reason);
      },
      async site(host, toolType = 'navigate') {
        const toolId = `t-${++self.counter}`;
        self.#chat('tool.start', sessionId, { toolId, name: toolType, summary: `Using the browser: ${host}` });
        const ok = await requestSite(host, toolType);
        self.#chat('tool.complete', sessionId, { toolId, name: toolType, ok, summary: ok ? 'Using the browser done' : 'That step did not work.' });
        return ok;
      },
    };
  }
}

export function createHermesClient({ dashboard } = {}) {
  return new FakeHermes({ dashboard });
}
