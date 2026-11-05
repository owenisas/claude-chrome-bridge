// The Hermes chat client for the side panel: sign-in, the /api/ws gateway, normalized events.
// Interface: CONTRACT.md. Wire protocol notes (with file:line evidence): CONTRACT.md "Wire notes".
//
// Plain browser ES module. No bundler, no packages, no eval. Everything environmental is injectable
// (fetch, WebSocket, tabs, storage, now, timers) so the tests can run it against tools/hermes-mock.
// It never logs, stores or displays a credential, and every message it shows is plain language.
import { chromeTabsAdapter, createAuth } from './hermes-auth.js';
import { buildAnswer, createTurnState, describeServerRequest, normalizeEvent, normalizeHistory, refusalResult } from './hermes-events.js';
import { HermesError, MSG, plainRpcError } from './hermes-text.js';
import { createRpc, RpcError } from './jsonrpc.js';

export { HermesError } from './hermes-text.js';

export const GATEWAY_PROTOCOL = 'hermes-gateway-v1';
export const TICKET_PROTOCOL_PREFIX = 'hermes-gateway-ticket.';

const WS_OPEN = 1;
const defaultTimers = {
  setTimeout: (...a) => globalThis.setTimeout(...a),
  clearTimeout: (...a) => globalThis.clearTimeout(...a),
  setInterval: (...a) => globalThis.setInterval(...a),
  clearInterval: (...a) => globalThis.clearInterval(...a),
};

function normalizeDashboard(value) {
  let url;
  try { url = new URL(value); } catch { throw new TypeError('createHermesClient: dashboard must be an http(s) origin like https://host:9131 (the HTTPS front) or http://host:9121'); }
  if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.username || url.password) {
    throw new TypeError('createHermesClient: dashboard must be an http(s) origin without credentials');
  }
  return url.origin;
}

class HermesClient extends EventTarget {
  #o;
  #auth;
  #dashboard;
  #wsBase;
  #state = 'signed-out';
  #error = '';
  #socket = null;
  #rpc = null;
  #disposed = false;
  #wantConnected = false;
  #connectPromise = null;
  #signInPromise = null;
  #retryTimer = null;
  #attempt = 0;
  #readyAt = 0;
  #everReady = false;
  #refused = 0;
  #epoch = '';
  #declines = false;
  #hbTimer = null;
  #lastInbound = 0;
  #lastPingAt = 0;
  #sessions = new Map(); // handle -> rec
  #byRuntime = new Map(); // runtime id -> rec
  #byStored = new Map(); // stored id -> rec
  #requests = new Map(); // server request id -> record
  #entries = new Map(); // request event id -> record
  #holds = new Map(); // runtime id -> parked live events during a replay

  constructor(options = {}) {
    super();
    this.#dashboard = normalizeDashboard(options.dashboard);
    this.#wsBase = this.#dashboard.replace(/^http/, 'ws'); // http -> ws, https -> wss (a TLS dashboard must never get a plain ws socket)
    const timers = { ...defaultTimers, ...(options.timers ?? {}) };
    this.#o = {
      fetch: options.fetch ?? ((...a) => globalThis.fetch(...a)),
      WebSocket: options.WebSocket ?? globalThis.WebSocket,
      now: options.now ?? (() => Date.now()),
      timers,
      random: options.random ?? Math.random,
      log: options.log ?? (() => {}),
      heartbeatIntervalMs: options.heartbeatIntervalMs ?? 15000,
      heartbeatDeadlineMs: options.heartbeatDeadlineMs ?? 45000,
      connectTimeoutMs: options.connectTimeoutMs ?? 15000,
      requestTimeoutMs: options.requestTimeoutMs ?? 120000,
      replayTimeoutMs: options.replayTimeoutMs ?? 10000,
      backoffBaseMs: options.backoffBaseMs ?? 300,
      backoffCapMs: options.backoffCapMs ?? 15000,
      stableOpenMs: options.stableOpenMs ?? 5000,
    };
    this.#auth = createAuth({
      dashboard: this.#dashboard, fetch: this.#o.fetch, now: this.#o.now, timers, log: this.#o.log,
      tabs: options.tabs ?? chromeTabsAdapter(),
      storage: options.storage ?? globalThis.chrome?.storage,
      signInTimeoutMs: options.signInTimeoutMs, pollMs: options.signInPollMs, cookieGraceMs: options.cookieGraceMs,
      fetchTimeoutMs: options.fetchTimeoutMs,
    });
  }

  get state() { return this.#state; }
  get error() { return this.#error; }
  get dashboard() { return this.#dashboard; }

  // ------------------------------------------------------------------ state + events
  #set(state, error = '') {
    if (this.#disposed || (this.#state === state && this.#error === error)) return;
    this.#state = state;
    this.#error = error;
    this.dispatchEvent(new CustomEvent('state', { detail: { state, error } }));
  }

  #emit(name, detail) {
    if (!this.#disposed) this.dispatchEvent(new CustomEvent(name, { detail }));
  }

  #emitChat(event, replayed) {
    this.#emit('chat', replayed ? { ...event, replayed: true } : event);
  }

  // ------------------------------------------------------------------ public: sign-in and connection
  async signIn() {
    this.#assertAlive();
    if (this.#signInPromise) return this.#signInPromise;
    this.#signInPromise = (async () => {
      this.#clearRetry();
      this.#set('signing-in', '');
      try {
        await this.#auth.signIn();
      } catch (cause) {
        const error = this.#plain(cause);
        this.#set('signed-out', error.message);
        throw error;
      }
      this.#wantConnected = true;
      this.connect().catch(() => {}); // progress and failures show up through `state`
    })().finally(() => { this.#signInPromise = null; });
    return this.#signInPromise;
  }

  async connect() {
    this.#assertAlive();
    this.#wantConnected = true;
    if (this.#signInPromise) await this.#signInPromise.catch(() => {});
    if (this.#state === 'ready' && this.#socket?.readyState === WS_OPEN) return;
    if (this.#connectPromise) return this.#connectPromise;
    this.#clearRetry();
    this.#set('connecting', '');
    return this.#startAttempt(true);
  }

  async disconnect() {
    this.#wantConnected = false;
    this.#clearRetry();
    this.#refuseAll();
    this.#closeSocket(1000);
    this.#set('signed-out', '');
  }

  async signOut() {
    await this.disconnect();
    this.#sessions.clear(); this.#byRuntime.clear(); this.#byStored.clear();
    await this.#auth.signOut();
    this.#set('signed-out', '');
  }

  async dispose() {
    if (this.#disposed) return;
    this.#wantConnected = false;
    this.#clearRetry();
    this.#refuseAll();
    this.#closeSocket(1000);
    this.#disposed = true;
    this.#sessions.clear(); this.#byRuntime.clear(); this.#byStored.clear(); this.#requests.clear(); this.#entries.clear(); this.#holds.clear();
  }

  // ------------------------------------------------------------------ public: sessions
  async listSessions({ limit = 30 } = {}) {
    const result = await this.#call('session.list', { limit }, 30000);
    return (Array.isArray(result?.sessions) ? result.sessions : []).slice(0, limit).map((row) => {
      const preview = typeof row.preview === 'string' ? row.preview.replace(/\s+/g, ' ').trim() : '';
      const title = typeof row.title === 'string' && row.title.trim() ? row.title.trim() : preview.slice(0, 60) || 'New chat';
      return {
        id: String(row.id), title, preview,
        updatedAt: Math.round(Number(row.last_active ?? row.started_at ?? 0) * 1000), // the gateway lists started_at only
      };
    });
  }

  async createSession() {
    const result = await this.#call('session.create', { source: 'gui', cols: 80 }, 60000);
    const rec = this.#track(String(result.stored_session_id), String(result.session_id));
    return { sessionId: rec.handle, storedId: rec.storedId };
  }

  async resumeSession(storedId) {
    const result = await this.#call('session.resume', { session_id: storedId }, 60000);
    const rec = this.#track(String(result.session_key || result.resumed || storedId), String(result.session_id));
    for (const entry of result.open_requests ?? []) this.#onServerRequest(entry.id, entry.method, entry.params ?? {}, true);
    return {
      sessionId: rec.handle, storedId: rec.storedId, messages: normalizeHistory(result.messages),
      running: result.running === true, partial: typeof result.inflight?.assistant === 'string' ? result.inflight.assistant : '',
    };
  }

  async submit(sessionId, text) {
    const rec = this.#sessions.get(sessionId);
    if (!rec) throw new HermesError(MSG.sessionGone, { kind: 'gone' });
    const send = () => this.#call('prompt.submit', { session_id: rec.runtimeId, text }, 60000);
    let result;
    try {
      result = await send();
    } catch (error) {
      if (error.code !== 4001) throw error;
      await this.#recover(rec); // the gateway let go of that live chat (idle too long, restart): pick it back up
      result = await send();
    }
    const status = result?.status;
    return status === 'queued' || status === 'steered' || status === 'redirected' ? status : 'streaming';
  }

  async interrupt(sessionId) {
    const rec = this.#sessions.get(sessionId);
    if (!rec) return;
    try { await this.#call('session.interrupt', { session_id: rec.runtimeId }, 15000); }
    catch (error) { if (error.code !== 4001) throw error; } // already gone: nothing left to stop
    for (const r of [...this.#requests.values()]) if (r.runtimeId === rec.runtimeId) this.#dropRequest(r.id, 'cancelled');
  }

  async answer(requestId, value) {
    const record = this.#entries.get(requestId);
    if (!record) throw new HermesError(MSG.requestGone, { kind: 'gone' });
    if (!this.#rpc || this.#socket?.readyState !== WS_OPEN) throw new HermesError(MSG.requestLost, { kind: 'not-connected' });
    if (record.method === 'clarify') {
      record.answers.set(requestId, typeof value === 'string' ? value : String(value ?? ''));
      this.#finishEntry(record, requestId, 'answered');
      if (record.open.size > 0) return;
    }
    try { this.#rpc.respond(record.id, buildAnswer(record, value)); }
    catch { throw new HermesError(MSG.requestLost, { kind: 'not-connected' }); }
    this.#dropRequest(record.id, 'answered');
  }

  // ------------------------------------------------------------------ sessions: bookkeeping
  #assertAlive() {
    if (this.#disposed) throw new HermesError(MSG.disposed, { kind: 'disposed' });
  }

  #track(storedId, runtimeId) {
    let rec = this.#byStored.get(storedId);
    if (!rec) {
      rec = { handle: runtimeId, storedId, runtimeId, lastSeq: 0, turn: createTurnState(runtimeId) };
      this.#sessions.set(rec.handle, rec);
      this.#byStored.set(storedId, rec);
    } else if (rec.runtimeId !== runtimeId) {
      this.#rebind(rec, runtimeId);
    }
    this.#byRuntime.set(runtimeId, rec);
    return rec;
  }

  #rebind(rec, runtimeId) {
    this.#byRuntime.delete(rec.runtimeId);
    rec.runtimeId = runtimeId;
    rec.lastSeq = 0;
    rec.turn.open = false;
    this.#byRuntime.set(runtimeId, rec);
  }

  async #recover(rec) {
    let result;
    try { result = await this.#call('session.resume', { session_id: rec.storedId, omit_messages: true }, 60000); }
    catch (error) { throw error.code === 4007 ? new HermesError(MSG.sessionGone, { kind: 'gone', code: 4007 }) : error; }
    this.#rebind(rec, String(result.session_id));
  }

  // ------------------------------------------------------------------ errors
  #plain(cause) {
    if (cause instanceof HermesError) return cause;
    if (cause instanceof RpcError) {
      if (cause.code === 'timeout') return new HermesError(MSG.generic, { kind: 'timeout', code: cause.code, detail: cause.message });
      return new HermesError(plainRpcError(cause.code), { kind: 'rpc', code: cause.code, detail: String(cause.message).slice(0, 300) });
    }
    return new HermesError(MSG.generic, { kind: 'generic', detail: String(cause?.message ?? cause).slice(0, 200) });
  }

  async #call(method, params, timeoutMs = this.#o.requestTimeoutMs) {
    this.#assertAlive();
    if (!this.#rpc || this.#socket?.readyState !== WS_OPEN) throw new HermesError(MSG.notConnected, { kind: 'not-connected' });
    try { return await this.#rpc.request(method, params, timeoutMs); }
    catch (cause) { throw this.#plain(cause); }
  }

  // ------------------------------------------------------------------ connecting
  #startAttempt(userInitiated) {
    const promise = this.#attemptConnect(userInitiated).finally(() => { if (this.#connectPromise === promise) this.#connectPromise = null; });
    this.#connectPromise = promise;
    if (!userInitiated) promise.catch(() => {});
    return promise;
  }

  async #attemptConnect() {
    try {
      const ticket = await this.#auth.mintTicket();
      const { socket, ready } = await this.#openSocket(ticket);
      if (this.#disposed || !this.#wantConnected) { try { socket.close(1000); } catch { /* gone */ } return; }
      this.#adopt(socket, ready);
      await this.#afterOpen(socket, ready);
      if (this.#socket !== socket) throw new HermesError(MSG.lostConnection, { kind: 'network' });
      this.#everReady = true;
      this.#refused = 0;
      this.#readyAt = this.#o.now();
      this.#set('ready', '');
    } catch (cause) {
      await this.#connectFailed(cause);
    }
  }

  async #connectFailed(cause) {
    if (this.#disposed) return;
    let error = this.#plain(cause);
    if (error.kind === 'handshake') {
      // A refused upgrade looks the same as a dead network from a page. Ask the dashboard which it was.
      try {
        const verdict = await this.#auth.probe();
        if (verdict === 'signed-out') error = new HermesError(MSG.signInExpired, { kind: 'signed-out-expired' });
        else { this.#refused += 1; error = new HermesError(this.#refused >= 3 ? MSG.refused : MSG.network, { kind: this.#refused >= 3 ? 'refused' : 'network' }); }
      } catch (probeError) { error = this.#plain(probeError); }
    }
    this.#closeSocket(1000);
    if (error.kind === 'signed-out' || error.kind === 'signed-out-expired') {
      this.#wantConnected = false;
      this.#set('signed-out', error.kind === 'signed-out-expired' ? MSG.signInExpired : '');
      throw error;
    }
    if (error.kind === 'unsupported') { // retrying cannot fix a protocol this panel does not speak
      this.#wantConnected = false;
      this.#set('error', error.message);
      throw error;
    }
    if (!this.#wantConnected) throw error;
    const text = error.kind === 'network' ? MSG.network : error.message;
    this.#set(this.#everReady ? 'reconnecting' : 'error', text);
    this.#scheduleRetry();
    throw error;
  }

  #scheduleRetry() {
    if (this.#retryTimer || this.#disposed || !this.#wantConnected) return;
    const ceiling = Math.min(this.#o.backoffCapMs, this.#o.backoffBaseMs * 2 ** Math.min(this.#attempt, 16));
    const delay = Math.max(50, this.#o.random() * ceiling);
    this.#attempt += 1;
    this.#retryTimer = this.#o.timers.setTimeout(() => {
      this.#retryTimer = null;
      if (this.#disposed || !this.#wantConnected || this.#connectPromise) return;
      this.#startAttempt(false);
    }, delay);
  }

  #clearRetry() {
    this.#o.timers.clearTimeout(this.#retryTimer);
    this.#retryTimer = null;
  }

  #openSocket(ticket) {
    const WebSocketImpl = this.#o.WebSocket;
    return new Promise((resolve, reject) => {
      let socket;
      let settled = false;
      let timer = null;
      const settle = (fn, value) => {
        if (settled) return;
        settled = true;
        this.#o.timers.clearTimeout(timer);
        fn(value);
      };
      const failHandshake = (detail) => {
        try { socket?.close(); } catch { /* already gone */ }
        settle(reject, new HermesError(MSG.network, { kind: 'handshake', detail }));
      };
      try {
        // The ticket rides in the subprotocol list, never in the URL, so it cannot end up in a log or history.
        socket = new WebSocketImpl(`${this.#wsBase}/api/ws`, [GATEWAY_PROTOCOL, `${TICKET_PROTOCOL_PREFIX}${ticket}`]);
      } catch (cause) { reject(new HermesError(MSG.network, { kind: 'handshake', detail: String(cause?.message ?? cause).slice(0, 120) })); return; }
      timer = this.#o.timers.setTimeout(() => failHandshake('connect timeout'), this.#o.connectTimeoutMs);
      socket.addEventListener('message', (event) => {
        if (settled) return;
        const text = typeof event.data === 'string' ? event.data : null;
        let frame = null;
        try { frame = text ? JSON.parse(text) : null; } catch { /* not ours */ }
        if (frame?.method === 'event' && frame.params?.type === 'gateway.ready') settle(resolve, { socket, ready: frame.params.payload ?? {} });
      });
      socket.addEventListener('close', () => failHandshake('closed before ready'));
      socket.addEventListener('error', () => { /* a close always follows */ });
    });
  }

  #adopt(socket, ready) {
    this.#socket = socket;
    this.#rpc = createRpc({
      send: (frame) => {
        if (socket.readyState !== WS_OPEN) throw new Error('socket closed');
        socket.send(JSON.stringify(frame));
      },
      timers: this.#o.timers,
      requestTimeoutMs: this.#o.requestTimeoutMs,
      onEvent: (params) => this.#onEvent(params, false),
      onServerRequest: (id, method, params) => this.#onServerRequest(id, method, params, false),
    });
    this.#lastInbound = this.#o.now();
    socket.addEventListener('message', (event) => {
      if (this.#socket !== socket) return;
      this.#lastInbound = this.#o.now();
      let text = event.data;
      if (typeof text !== 'string') { try { text = new TextDecoder().decode(event.data); } catch { return; } }
      this.#rpc.handleText(text);
    });
    socket.addEventListener('close', () => this.#socketLost(socket));
    if (ready.heartbeat !== false) this.#startHeartbeat(socket);
  }

  #startHeartbeat(socket) {
    this.#stopHeartbeat();
    this.#lastPingAt = 0;
    this.#hbTimer = this.#o.timers.setInterval(() => {
      if (this.#socket !== socket) return;
      const t = this.#o.now();
      // Silence is judged from the last ping we actually sent (a throttled page can space ticks far apart).
      if (this.#lastPingAt > this.#lastInbound && t - this.#lastInbound >= this.#o.heartbeatDeadlineMs) {
        this.#o.log('connection went quiet; dropping it');
        try { socket.close(); } catch { /* already gone */ }
        this.#socketLost(socket);
        return;
      }
      this.#lastPingAt = t;
      this.#rpc?.request('gateway.ping', {}, this.#o.heartbeatDeadlineMs).catch(() => {});
    }, this.#o.heartbeatIntervalMs);
  }

  #stopHeartbeat() {
    this.#o.timers.clearInterval(this.#hbTimer);
    this.#hbTimer = null;
  }

  async #afterOpen(socket, ready) {
    // A gateway-hosted dashboard speaks the "canonical" dialect (generation-fenced interrupt, approvals as events).
    // The EVO dashboards are standalone and do not. Say so plainly rather than half work.
    if (ready.session_authority === true) throw new HermesError(MSG.tooNew, { kind: 'unsupported', detail: 'gateway.ready session_authority' });
    const epoch = typeof ready.replay_epoch === 'string' ? ready.replay_epoch : '';
    const restarted = Boolean(this.#epoch && epoch && epoch !== this.#epoch);
    if (epoch) this.#epoch = epoch;
    // Without this the gateway would fail every approval/question for us instead of waiting for the person.
    const caps = await this.#rpc.request('client.capabilities', { server_requests: true }, 10000).catch(() => null);
    this.#declines = caps?.declines_not_shown === true;
    await this.#reattachAll(socket, restarted);
  }

  #socketLost(socket) {
    if (this.#socket !== socket) return;
    const stable = this.#o.now() - this.#readyAt >= this.#o.stableOpenMs;
    this.#socket = null;
    this.#stopHeartbeat();
    this.#rpc?.rejectAll(new HermesError(MSG.lostConnection, { kind: 'network' }));
    this.#rpc = null;
    this.#holds.clear();
    // Nothing can be answered over a dead socket. The gateway keeps the question open and lists it again
    // when we reattach, so take the cards down now and show them again then.
    for (const r of [...this.#requests.values()]) this.#dropRequest(r.id, 'lost');
    if (!this.#wantConnected || this.#disposed) return;
    if (stable) this.#attempt = 0;
    this.#set(this.#everReady ? 'reconnecting' : 'error', this.#everReady ? MSG.lostConnection : MSG.network);
    this.#scheduleRetry();
  }

  #closeSocket(code) {
    const socket = this.#socket;
    this.#stopHeartbeat();
    this.#socket = null;
    if (this.#rpc) this.#rpc.rejectAll(new HermesError(MSG.lostConnection, { kind: 'network' }));
    this.#rpc = null;
    for (const r of [...this.#requests.values()]) this.#dropRequest(r.id, 'lost');
    try { socket?.close(code); } catch { /* already gone */ }
  }

  // ------------------------------------------------------------------ replay after a drop
  async #reattachAll(socket, restarted) {
    const recs = [...this.#sessions.values()];
    for (const rec of recs) this.#holds.set(rec.runtimeId, []);
    await Promise.all(recs.map((rec) => this.#reattach(socket, rec, restarted).catch(() => this.#markLost(rec))));
  }

  #markLost(rec) {
    this.#releaseHold(rec);
    this.#emitChat({ type: 'resync', sessionId: rec.handle }, true);
  }

  async #reattach(socket, rec, restarted) {
    const timeout = this.#o.replayTimeoutMs;
    const previous = rec.runtimeId;
    // Resuming is what attaches this new socket to the chat; events are only pushed to attached sockets.
    const resumed = await this.#rpc.request('session.resume', { session_id: rec.storedId, omit_messages: true }, timeout);
    const runtimeId = String(resumed.session_id);
    const wasOpen = rec.turn.open;
    if (runtimeId !== previous) {
      // The gateway let go of the old live chat (idle too long, or it restarted): its stream is gone.
      this.#holds.delete(previous);
      this.#rebind(rec, runtimeId);
      this.#releaseHold(rec);
      this.#emitChat({ type: 'resync', sessionId: rec.handle }, true);
      if (wasOpen) this.#emitChat({ type: 'status', sessionId: rec.handle, busy: false, text: '' }, true);
    } else if (restarted) {
      rec.lastSeq = 0;
      this.#releaseHold(rec);
      this.#emitChat({ type: 'resync', sessionId: rec.handle }, true);
    } else {
      const gap = await this.#rpc.request('session.events.since', { session_id: runtimeId, last_seen: rec.lastSeq }, timeout);
      if (gap.truncated === true) {
        rec.lastSeq = Math.max(rec.lastSeq, Number(gap.latest_seq) || 0);
        this.#emitChat({ type: 'resync', sessionId: rec.handle }, true);
      } else {
        for (const event of [...(gap.events ?? [])].sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0))) this.#onEvent(event, true);
      }
      this.#releaseHold(rec);
      for (const entry of gap.open_requests ?? []) this.#onServerRequest(entry.id, entry.method, entry.params ?? {}, true);
    }
    for (const entry of resumed.open_requests ?? []) this.#onServerRequest(entry.id, entry.method, entry.params ?? {}, true);
    if (resumed.running === false && rec.turn.open) { rec.turn.open = false; this.#emitChat({ type: 'status', sessionId: rec.handle, busy: false, text: '' }, true); }
  }

  #releaseHold(rec) {
    const parked = this.#holds.get(rec.runtimeId);
    this.#holds.delete(rec.runtimeId);
    for (const event of parked ?? []) this.#onEvent(event, false);
  }

  // ------------------------------------------------------------------ gateway events
  #onEvent(event, replayed) {
    const sessionKey = event.session_id;
    const rec = sessionKey ? this.#byRuntime.get(sessionKey) : null;
    if (!rec) return; // another surface's chat, or a global notice
    if (!replayed && this.#holds.has(sessionKey) && typeof event.seq === 'number') { this.#holds.get(sessionKey).push(event); return; }
    if (typeof event.seq === 'number') {
      if (event.seq <= rec.lastSeq) return; // already shown (live frame racing its own replay)
      rec.lastSeq = event.seq;
    }
    if (event.type === 'request.cancel' && event.payload?.id) { this.#dropRequest(String(event.payload.id), 'cancelled'); return; }
    if (event.type === 'approval.cancelled') { for (const id of event.payload?.request_ids ?? []) this.#dropRequest(String(id), 'cancelled'); return; }
    if (event.type === 'session.reclaimed') { this.#emitChat({ type: 'resync', sessionId: rec.handle }, replayed); return; }
    for (const out of normalizeEvent(rec.turn, event, rec.handle)) this.#emitChat(out, replayed);
    if (event.type === 'message.complete') {
      // A turn that ended cannot still be waiting on anybody: the gateway already withdrew its questions.
      for (const r of [...this.#requests.values()]) if (r.runtimeId === rec.runtimeId) this.#dropRequest(r.id, 'cancelled');
    }
  }

  // ------------------------------------------------------------------ questions from the agent
  #onServerRequest(id, method, params, replayed) {
    if (this.#requests.has(id)) return; // listed again on reattach while its card is still up
    const described = describeServerRequest(id, method, params);
    if (described.unsupported) {
      try {
        if (described.unsupported === 'refuse') this.#rpc?.respond(id, refusalResult(method));
        else if (described.unsupported === 'decline' && this.#declines) this.#rpc?.fail(id, 4404, 'No window here shows this chat.');
        else this.#rpc?.fail(id, -32601, `no handler for server request: ${method}`);
      } catch { /* the socket went away: the gateway withdraws the request itself */ }
      return;
    }
    const rec = this.#byRuntime.get(params.session_id);
    const record = {
      id, method, runtimeId: params.session_id, kind: described.kind, entries: described.entries,
      answers: new Map(), open: new Set(described.entries.map((e) => e.id)),
    };
    this.#requests.set(id, record);
    for (const entry of described.entries) {
      this.#entries.set(entry.id, record);
      const { qid, ...visible } = entry;
      this.#emit('request', { ...visible, sessionId: rec?.handle ?? params.session_id, ...(replayed ? { replayed: true } : {}) });
    }
  }

  #finishEntry(record, entryId, reason) {
    if (!record.open.delete(entryId)) return;
    this.#entries.delete(entryId);
    this.#emit('requestdone', { id: entryId, reason });
  }

  #dropRequest(id, reason) {
    const record = this.#requests.get(id) ?? this.#entries.get(id);
    if (!record) return;
    this.#requests.delete(record.id);
    for (const entryId of [...record.open]) this.#finishEntry(record, entryId, reason);
  }

  /** Answer every open question with a refusal while the socket still works (sign-out, close, dispose). */
  #refuseAll() {
    if (!this.#rpc || this.#socket?.readyState !== WS_OPEN) return;
    for (const record of [...this.#requests.values()]) {
      try { this.#rpc.respond(record.id, refusalResult(record.method)); } catch { /* socket went away */ }
      this.#dropRequest(record.id, 'refused');
    }
  }
}

export function createHermesClient(options) {
  return new HermesClient(options);
}
