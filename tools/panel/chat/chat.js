// Chat view entry. Loaded by remote-panel.html as a module. Renders into <div id="view-chat">.
//
// It codes to CONTRACT.md only: createHermesClient({ dashboard }) from ./hermes-client.js and the
// site-approval helpers from ../approvals.js. It does nothing when remote-config.json has no
// dashboard.

import { createHermesClient } from './hermes-client.js';
import { createThreadModel } from './chat-model.js';
import { createThreadView } from './chat-view.js';
import { createComposer } from './chat-composer.js';
import { createSessionsPanel } from './chat-sessions.js';
import { profileTitle, connectionLabel, isLive, placeholderFor, noteForSubmit, friendlyError, errorBody } from './chat-format.js';

const LAST_SESSION_KEY = 'ccb.chat.lastSession';
const STOP_GRACE_MS = 6000;   // if the agent has not confirmed a Stop by then, stop showing "working"

function h(doc, tag, className, text) {
  const node = doc.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function chromeStorage() {
  const area = globalThis.chrome && globalThis.chrome.storage && globalThis.chrome.storage.local;
  if (!area) return null;
  return {
    async get(key) { return (await area.get(key))[key]; },
    async set(key, value) { await area.set({ [key]: value }); },
    async remove(key) { await area.remove(key); },
  };
}

async function loadConfig() {
  try {
    const response = await fetch('./remote-config.json');
    return await response.json();
  } catch { return null; }
}

/**
 * deps (all optional, for the dev harness and tests):
 *   root, config, createClient, approvals, storage, document
 */
export async function startChat(deps = {}) {
  const doc = deps.document || document;
  const root = deps.root || doc.getElementById('view-chat');
  if (!root) return null;
  const config = deps.config || await loadConfig();
  if (!config || !config.dashboard) return null;   // no Hermes chat in this build

  const hermes = (deps.createClient || createHermesClient)({ dashboard: config.dashboard });
  const storage = deps.storage === undefined ? chromeStorage() : deps.storage;
  const store = {
    async get(key) { try { return storage ? await storage.get(key) : undefined; } catch { return undefined; } },
    async set(key, value) { try { if (storage) await storage.set(key, value); } catch { /* remembering is a nicety */ } },
    async remove(key) { try { if (storage) await storage.remove(key); } catch { /* same */ } },
  };

  const model = createThreadModel();
  let current = null;          // { sessionId, storedId }
  let loading = false;
  let loadToken = 0;
  let lastState = '';
  let started = false;         // the first ready state has been handled
  let signInError = '';
  let stopTimer = 0;
  let latestSites = [];
  const answering = new Map();   // request id -> the label of an answer we are sending right now
  let approvals = deps.approvals || null;
  let stopWatching = () => {};

  // ---- page skeleton --------------------------------------------------------------------------

  const live = h(doc, 'div', 'sr-only');
  live.setAttribute('role', 'status');
  live.setAttribute('aria-live', 'polite');
  live.setAttribute('aria-atomic', 'true');
  let liveTimer = 0;
  const announce = (text) => {
    live.textContent = '';
    clearTimeout(liveTimer);
    liveTimer = setTimeout(() => { live.textContent = text; }, 60);
  };

  const title = h(doc, 'h1', 'who-name', profileTitle(config.profile));
  const dot = h(doc, 'span', 'dot');
  dot.setAttribute('aria-hidden', 'true');
  const connText = h(doc, 'span', 'conn-text');
  const conn = h(doc, 'p', 'conn');
  conn.setAttribute('role', 'status');
  conn.append(dot, connText);
  const who = h(doc, 'div', 'who');
  who.append(title, conn);

  const chatsButton = h(doc, 'button', 'btn btn-quiet', 'Chats');
  chatsButton.setAttribute('type', 'button');
  chatsButton.setAttribute('aria-expanded', 'false');
  chatsButton.setAttribute('aria-controls', 'sessions-panel');
  const newButton = h(doc, 'button', 'btn btn-quiet', 'New chat');
  newButton.setAttribute('type', 'button');
  const actions = h(doc, 'div', 'head-actions');
  actions.append(chatsButton, newButton);
  const head = h(doc, 'header', 'chat-head');
  head.append(who, actions);

  const stage = h(doc, 'div', 'stage');
  stage.setAttribute('tabindex', '-1');

  const view = createThreadView({
    document: doc,
    model,
    announce,
    onAnswer: async (item, value, label) => {
      // The client reports `requestdone: answered` before answer() resolves. Remember that this answer is
      // ours, so the card says "You chose" and not "answered somewhere else".
      answering.set(item.requestId, label);
      try { await hermes.answer(item.requestId, value); } catch (e) { answering.delete(item.requestId); throw e; }
      model.answerRequest(item.requestId, label);
      answering.delete(item.requestId);
    },
    onApproval: async (action, host) => {
      if (!approvals) throw new Error("Site approvals aren't available right now.");
      if (action === 'always') await approvals.allowSite(host);
      else if (action === 'hour') await approvals.allowSite(host, { minutes: 60 });
      else await approvals.refuseSite(host);
    },
    // The words and the risk rule come from approvals.js, so both tabs say and do the same. If the helpers
    // are missing the site counts as risky: no "Always allow".
    approvalInfo: (toolType) => ({
      wants: approvals && approvals.wantsText ? approvals.wantsText(toolType) : '',
      scope: approvals && approvals.scopeText ? approvals.scopeText(toolType) : '',
      risky: approvals && approvals.isRiskyTool ? approvals.isRiskyTool(toolType) : true,
    }),
    focusComposer: () => composer.focus(),
  });

  const sessions = createSessionsPanel({
    document: doc,
    load: () => hermes.listSessions({ limit: 30 }),
    currentId: () => (current ? current.storedId : ''),
    onOpen: (storedId) => {
      if (current && storedId === current.storedId) { sessions.close(); return; }
      sessions.close({ silent: true });
      sessionsOpened(false);
      openSession(storedId, { quiet: false });
      composer.focus();
    },
    onClose: () => { sessionsOpened(false); chatsButton.focus(); },
  });
  sessions.el.id = 'sessions-panel';

  const composer = createComposer({
    document: doc,
    onSend: send,
    onStop: stop,
  });

  const main = h(doc, 'div', 'chat-main');
  main.append(stage, view.el, sessions.el);
  root.replaceChildren(head, main, composer.el, live);

  // The panel is exactly as tall as the window minus the tab strip above it.
  const tabs = doc.querySelector('.tabs');
  const sizeToTabs = () => root.style.setProperty('--tabs-h', `${tabs ? tabs.offsetHeight : 0}px`);
  sizeToTabs();
  if (tabs && globalThis.ResizeObserver) new globalThis.ResizeObserver(sizeToTabs).observe(tabs);

  // ---- painting -------------------------------------------------------------------------------

  function sessionsOpened(open) {
    chatsButton.setAttribute('aria-expanded', String(open));
    view.setInert(open);
    composer.setInert(open);
  }

  function paintConnection() {
    const state = hermes.state;
    conn.setAttribute('data-state', state);
    connText.textContent = connectionLabel(state);
    actions.hidden = !isLive(state);
    chatsButton.disabled = state !== 'ready';
  }

  function paintComposer() {
    const state = hermes.state;
    composer.setState({
      canType: isLive(state),
      canSend: state === 'ready' && !loading,
      busy: state === 'ready' && model.busy,
      placeholder: placeholderFor(state),
    });
  }

  let stageKey = '';
  function paintStage() {
    const state = hermes.state;
    const showing = !isLive(state);
    stage.hidden = !showing;
    view.el.hidden = showing;
    if (!showing) { stageKey = ''; return; }
    const problem = signInError || hermes.error || '';
    const key = `${state}|${problem}`;
    if (key === stageKey) return;
    stageKey = key;
    const hadFocus = stage.contains(doc.activeElement);
    const kids = [];
    const add = (tag, className, text) => { const n = h(doc, tag, className, text); kids.push(n); return n; };
    const button = (label, className, onClick) => {
      const b = h(doc, 'button', className, label);
      b.setAttribute('type', 'button');
      b.addEventListener('click', onClick);
      kids.push(b);
      return b;
    };
    if (state === 'signed-out') {
      add('p', 'stage-title', 'Sign in to chat with your agent.');
      if (problem) add('p', 'stage-error', problem).setAttribute('role', 'alert');
      add('p', 'stage-note', 'This opens the normal Hermes login page in a new tab. This extension never sees your password.');
      button('Sign in to Hermes', 'btn btn-primary', signIn);
    } else if (state === 'signing-in') {
      add('p', 'stage-title', 'Finish signing in on the Hermes page.').setAttribute('role', 'status');
      add('p', 'stage-note', 'A new tab opened. Come back here when you are done.');
    } else if (state === 'connecting') {
      add('p', 'stage-title', 'Connecting to your agent…').setAttribute('role', 'status');
    } else {
      // title and one calm line, announced together; the body never repeats the title or says "I"
      const message = h(doc, 'div', 'stage-message');
      message.setAttribute('role', 'alert');
      message.append(h(doc, 'p', 'stage-title', "Can't reach your agent."), h(doc, 'p', 'stage-note', errorBody(problem)));
      kids.push(message);
      button('Try again', 'btn btn-primary', () => connect());
    }
    stage.replaceChildren(...kids);
    if (hadFocus) stage.focus({ preventScroll: true });
  }

  function paintApprovals() {
    view.setApprovals(isLive(hermes.state) ? latestSites : []);
  }

  function paintAll() {
    paintConnection();
    paintStage();
    paintComposer();
    paintApprovals();
  }

  // ---- actions --------------------------------------------------------------------------------

  async function connect() {
    try { await hermes.connect(); } catch { /* the state event and hermes.error tell the story */ }
  }

  async function signIn() {
    signInError = '';
    try { await hermes.signIn(); } catch (e) {
      signInError = friendlyError(e, "Sign-in didn't finish. Try again.");
      stageKey = '';
      paintStage();
    }
  }

  async function ensureSession() {
    if (current) return current;
    const created = await hermes.createSession();
    current = { sessionId: created.sessionId, storedId: created.storedId };
    model.setSession(current.sessionId);
    store.set(LAST_SESSION_KEY, current.storedId);
    return current;
  }

  async function send(text) {
    if (hermes.state !== 'ready') throw new Error('Not connected');
    const item = model.addUser(text);
    view.scrollToBottom();
    model.setBusy(true);
    try {
      const session = await ensureSession();
      const mode = await hermes.submit(session.sessionId, text);
      const note = noteForSubmit(mode);
      if (note) model.setUserNote(item, note);
    } catch (e) {
      model.removeItem(item);
      model.setBusy(false);
      const reason = friendlyError(e, 'Try again.');
      model.addError(/not (sent|delivered)/i.test(reason) ? reason : `Your message was not sent. ${reason}`);
      throw e;
    }
  }

  async function stop() {
    if (!current) return;
    try {
      await hermes.interrupt(current.sessionId);
    } catch (e) {
      model.addError(`Could not stop your agent. ${friendlyError(e, 'Try again.')}`);
      return;
    }
    clearTimeout(stopTimer);
    stopTimer = setTimeout(() => { if (model.busy) model.setBusy(false); }, STOP_GRACE_MS);
  }

  async function openSession(storedId, { quiet }) {
    const mine = ++loadToken;
    loading = true;
    model.reset();
    model.setSession(null);
    view.setLoading('Opening your chat…');
    paintComposer();
    try {
      const result = await hermes.resumeSession(storedId);
      if (mine !== loadToken) return;
      current = { sessionId: result.sessionId, storedId: result.storedId || storedId };
      model.setSession(current.sessionId);
      model.loadHistory(result.messages, { running: result.running, partial: result.partial });
      store.set(LAST_SESSION_KEY, current.storedId);
    } catch (e) {
      if (mine !== loadToken) return;
      current = null;
      model.setSession(null);
      if (quiet) store.remove(LAST_SESSION_KEY);
      else model.addError(`Could not open that chat. ${friendlyError(e, 'Try another one.')}`);
    } finally {
      if (mine === loadToken) {
        loading = false;
        view.setLoading('');
        paintComposer();
      }
    }
  }

  /** Same chat, fresh from the server. Only after a `resync`: a plain reconnect replays what was missed by itself. */
  async function refreshCurrent() {
    if (!current) return;
    const mine = ++loadToken;
    const storedId = current.storedId;
    try {
      const result = await hermes.resumeSession(storedId);
      if (mine !== loadToken) return;
      current = { sessionId: result.sessionId, storedId: result.storedId || storedId };
      model.setSession(current.sessionId);
      model.loadHistory(result.messages, { running: result.running, partial: result.partial });
    } catch { /* keep what is on screen; the connection indicator already says what is wrong */ }
  }

  function newChat() {
    loadToken++;
    loading = false;
    current = null;
    model.setSession(null);
    model.reset();
    view.setLoading('');
    store.remove(LAST_SESSION_KEY);
    sessions.close({ silent: true });
    sessionsOpened(false);
    paintComposer();
    composer.focus();
  }

  async function onState() {
    const state = hermes.state;
    const previous = lastState;
    lastState = state;
    if (state !== 'signed-out') signInError = '';
    if (!isLive(state)) { sessions.close({ silent: true }); sessionsOpened(false); }
    paintAll();
    if (state !== 'ready' || previous === 'ready') return;
    const wasSigningIn = previous === 'signing-in' || previous === 'connecting';
    if (!started) {
      started = true;
      const stored = await store.get(LAST_SESSION_KEY);
      if (stored && hermes.state === 'ready') await openSession(stored, { quiet: true });
    }
    if (wasSigningIn) composer.focus();
  }

  // ---- wiring ---------------------------------------------------------------------------------

  hermes.addEventListener('state', onState);
  hermes.addEventListener('chat', (event) => {
    const detail = event.detail;
    if (detail && detail.type === 'resync') {
      // The client could not fully catch up (the agent restarted, or too much happened while away).
      if (current && detail.sessionId === current.sessionId) refreshCurrent();
      return;
    }
    model.applyChat(detail);
  });
  hermes.addEventListener('request', (event) => { model.addRequest(event.detail); });
  // Answered somewhere else, withdrawn, refused for you, or the connection dropped: take the card down.
  hermes.addEventListener('requestdone', (event) => {
    const done = event.detail;
    if (!done) return;
    if (done.reason === 'answered' && answering.has(done.id)) model.answerRequest(done.id, answering.get(done.id));
    else model.closeRequest(done.id, done.reason);
  });
  model.on((event) => {
    if (event.op !== 'busy') return;
    if (!model.busy) clearTimeout(stopTimer);
    paintComposer();   // the "working" row is a status region, so it is announced once by itself
  });

  chatsButton.addEventListener('click', () => {
    if (hermes.state !== 'ready') return;
    sessions.toggle();
    sessionsOpened(sessions.isOpen);
  });
  newButton.addEventListener('click', newChat);
  doc.addEventListener('ccb:tab', (event) => { if (event.detail === 'chat') view.scrollToBottom(); });

  try {
    if (!approvals) approvals = await import('../approvals.js');
  } catch { approvals = null; }   // no site cards, the Browser tab still handles approvals
  if (approvals && approvals.watchApprovals) {
    stopWatching = approvals.watchApprovals((status) => {
      const pending = status && status.connected && Array.isArray(status.pending) ? status.pending.filter((p) => p && p.host) : [];
      // one entry per site, keeping the riskiest kind of request waiting behind it
      latestSites = approvals.waitingHosts
        ? approvals.waitingHosts(pending).map(({ host, toolType }) => ({ host, toolType }))
        : [...new Map(pending.map((p) => [p.host, { host: p.host, toolType: p.toolType }])).values()];
      paintApprovals();
    }) || (() => {});
  }

  onState();   // paints, and restores the last chat if the client is already connected
  connect();

  return {
    hermes,
    model,
    view,
    dispose() {
      stopWatching();
      view.destroy();
      clearTimeout(stopTimer);
      clearTimeout(liveTimer);
      if (hermes.dispose) hermes.dispose();
    },
  };
}

// The real entry: run when the panel page loads. Tests and the dev harness call startChat() themselves.
if (typeof document !== 'undefined' && document.getElementById('view-chat') && !globalThis.__CCB_CHAT_MANUAL_START) {
  startChat().catch(() => {
    const root = document.getElementById('view-chat');
    if (root) root.textContent = 'The chat could not start. Close this panel and open it again.';
  });
}
