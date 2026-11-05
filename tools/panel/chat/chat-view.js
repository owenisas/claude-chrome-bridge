// The thread: messages, tool lines, questions from the agent and site requests.
// Plain DOM built with createElement / textContent. Reads the model, never the wire protocol.

import { createMarkdownView } from './markdown.js';
import { friendlyError, plainText, clip, toolParts, toolStatusWords } from './chat-format.js';
import { boundedText, cleanText, revealHidden, revealCommand } from './chat-text.js';

const FLUSH_MS = 40;          // streaming text is drawn at most this often
const STICK_PX = 48;          // closer than this to the bottom counts as "at the bottom"
const SETTLE_MS = 500;        // a card's buttons ignore clicks this long after it appears or moves

const DEFAULT_SCOPE = "Your agent can read this site, including pages you're signed in to.";

// Words under every field where the person types an answer. A question is written by the agent, so a
// field with no warning could be used to collect a password.
const FIELD_WARNING = 'Only type this if you started this request. Never type a website password here.';

function h(doc, tag, className, text) {
  const node = doc.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

let uid = 0;
const nextId = (prefix) => `${prefix}-${++uid}`;

/** Text from an agent for display: bounded, then cleaned of bidi, zero-width and control characters. */
function shown(value, max) {
  const text = String(value == null ? '' : value);
  return text.length > max ? `${cleanText(boundedText(text, max))}\u2026` : cleanText(text);
}

/**
 * options:
 *   model            the thread model
 *   settleMs         how long card buttons ignore clicks after the card appears or moves (default 500)
 *   document         defaults to the page
 *   copyText(text)   optional, used by the Copy button on code blocks
 *   announce(text)   says something politely to screen readers
 *   onAnswer(item, value, label) -> Promise   the person answered a question from the agent
 *   onApproval(action, host)    -> Promise   action is 'always' | 'hour' | 'refuse'
 *   approvalInfo(toolType) -> { wants, scope, risky }   words and rules from approvals.js (wantsText, scopeText,
 *                    isRiskyTool). With no answer a site is treated as risky: no "Always allow".
 *   focusComposer()  where focus goes when the card that held it disappears
 */
export function createThreadView(options) {
  const doc = options.document || document;
  const { model } = options;
  const announce = options.announce || (() => {});
  const settleMs = options.settleMs === undefined ? SETTLE_MS : options.settleMs;

  // Click guard. When a card is added or taken away, the cards around it move, so a click aimed at one
  // button can land on another. A guarded card ignores clicks for `settleMs` after it appears or moves,
  // and shows its buttons as not ready (aria-disabled, same size, nothing shifts).
  const guards = new Set();
  function makeGuard(kind) {
    const guard = {
      kind, until: 0, sending: false, buttons: [], timer: 0,
      blocked() { return guard.sending || Date.now() < guard.until; },
      refresh() { for (const b of guard.buttons) b.setAttribute('aria-disabled', String(guard.blocked())); },
      rearm() {
        if (!settleMs) return;
        guard.until = Date.now() + settleMs;
        clearTimeout(guard.timer);
        guard.refresh();
        guard.timer = setTimeout(guard.refresh, settleMs);
      },
      dispose() { clearTimeout(guard.timer); guards.delete(guard); },
    };
    guards.add(guard);
    return guard;
  }
  const rearm = (kind) => { for (const g of guards) if (!kind || g.kind === kind) g.rearm(); };

  const wrap = h(doc, 'div', 'thread-wrap');
  const thread = h(doc, 'div', 'thread');
  thread.setAttribute('role', 'log');
  thread.setAttribute('aria-label', 'Conversation');
  thread.setAttribute('aria-live', 'off');
  thread.setAttribute('tabindex', '0');
  const inner = h(doc, 'div', 'thread-inner');
  const empty = h(doc, 'div', 'thread-empty');
  const emptyTitle = h(doc, 'p', 'empty-title');
  const emptySub = h(doc, 'p', 'empty-sub');
  empty.append(emptyTitle, emptySub);
  const approvals = h(doc, 'div', 'approvals');
  inner.append(empty, approvals);
  thread.appendChild(inner);
  const jump = h(doc, 'button', 'jump', 'Jump to latest');
  jump.setAttribute('type', 'button');
  jump.hidden = true;
  wrap.append(thread, jump);

  const entries = new Map();   // item.key -> { el, update(item) }
  const dirty = new Set();
  let flushTimer = 0;
  let stick = true;
  let lastSet = 0;
  let loadingText = '';

  // ---- scrolling ------------------------------------------------------------------------------

  const gap = () => thread.scrollHeight - thread.scrollTop - thread.clientHeight;
  const reduceMotion = () => Boolean(globalThis.matchMedia && globalThis.matchMedia('(prefers-reduced-motion: reduce)').matches);

  function syncJump() {
    const overflowing = thread.scrollHeight > thread.clientHeight + STICK_PX;
    jump.hidden = stick || !overflowing;
  }

  function toBottom() {
    thread.scrollTop = thread.scrollHeight;
    lastSet = thread.scrollTop;
    stick = true;
    syncJump();
  }

  function follow() {
    // Content growing never changes scrollTop. If it moved since we last set it, the person did it,
    // so decide from where it is now instead of snapping back (scroll events arrive a frame late).
    if (stick && Math.abs(thread.scrollTop - lastSet) >= 1) stick = gap() < STICK_PX;
    if (stick) { thread.scrollTop = thread.scrollHeight; lastSet = thread.scrollTop; }
    syncJump();
  }

  thread.addEventListener('scroll', () => {
    if (Math.abs(thread.scrollTop - lastSet) < 1) return;   // we moved it ourselves
    stick = gap() < STICK_PX;
    syncJump();
  }, { passive: true });
  // Intent that arrives before the scroll position changes: stop following at once.
  thread.addEventListener('wheel', (event) => { if (event.deltaY < 0) { stick = false; syncJump(); } }, { passive: true });
  thread.addEventListener('keydown', (event) => {
    if (event.key === 'ArrowUp' || event.key === 'PageUp' || event.key === 'Home') { stick = false; syncJump(); }
  });

  jump.addEventListener('click', () => {
    stick = true;
    if (reduceMotion() || !thread.scrollTo) toBottom();
    else {
      thread.scrollTo({ top: thread.scrollHeight, behavior: 'smooth' });
      // let the smooth scroll finish before we trust scroll events again
      setTimeout(toBottom, 400);
    }
    jump.hidden = true;
    thread.focus({ preventScroll: true });
  });

  let observer = null;
  if (globalThis.ResizeObserver) {
    observer = new globalThis.ResizeObserver(() => follow());
    observer.observe(inner);
    observer.observe(thread);
  }

  // ---- empty / loading ------------------------------------------------------------------------

  function syncEmpty() {
    const none = !model.items.length;
    if (loadingText) {
      emptyTitle.textContent = loadingText;
      emptySub.textContent = '';
      empty.setAttribute('role', 'status');
    } else {
      emptyTitle.textContent = 'What would you like to do?';
      emptySub.textContent = 'Your agent can use your browser once you allow a site.';
      empty.removeAttribute('role');
    }
    empty.hidden = !none;
  }

  // ---- item builders --------------------------------------------------------------------------

  function buildUser() {
    const el = h(doc, 'div', 'msg msg-user');
    const text = h(doc, 'p', 'msg-text');
    const note = h(doc, 'p', 'msg-note');
    el.append(h(doc, 'span', 'sr-only', 'You said: '), text, note);
    return {
      el,
      update(item) {
        const clean = cleanText(item.text);
        if (text.textContent !== clean) text.textContent = clean;
        note.textContent = cleanText(item.note);
        note.hidden = !item.note;
      },
    };
  }

  function buildAgent() {
    const el = h(doc, 'div', 'msg msg-agent');
    const body = h(doc, 'div', 'md');
    el.append(h(doc, 'span', 'sr-only', 'Your agent said: '), body);
    const md = createMarkdownView(body, { document: doc, copyText: options.copyText });
    return {
      el,
      update(item) {
        md.update(item.text);
        el.hidden = !item.text;
        el.setAttribute('aria-busy', item.streaming ? 'true' : 'false');
      },
    };
  }

  function buildTool() {
    const el = h(doc, 'div', 'tool');
    const mark = h(doc, 'span', 'tool-mark');
    mark.setAttribute('aria-hidden', 'true');
    const label = h(doc, 'span', 'tool-label');
    const said = h(doc, 'span', 'sr-only');
    const sum = h(doc, 'span', 'tool-sum');
    const detail = h(doc, 'div', 'tool-detail');
    detail.id = nextId('tool-detail');
    detail.hidden = true;
    let head = null;
    let expanded = false;
    let interactive = null;

    function mount(wantsDetail) {
      if (head && interactive === wantsDetail) return;
      interactive = wantsDetail;
      let next;
      if (wantsDetail) {
        next = h(doc, 'button', 'tool-head');
        next.setAttribute('type', 'button');
        next.setAttribute('aria-expanded', String(expanded));
        next.setAttribute('aria-controls', detail.id);
        next.addEventListener('click', () => {
          expanded = !expanded;
          next.setAttribute('aria-expanded', String(expanded));
          detail.hidden = !expanded;
          el.classList.toggle('is-open', expanded);
        });
      } else {
        next = h(doc, 'div', 'tool-head');
      }
      next.append(mark, label, said, sum);
      if (head) el.replaceChild(next, head);
      else el.insertBefore(next, el.firstChild);
      head = next;
    }

    el.appendChild(detail);
    return {
      el,
      update(item) {
        const parts = toolParts(item);
        mount(Boolean(parts.more));
        el.setAttribute('data-status', item.status);
        mark.setAttribute('data-status', item.status);
        label.textContent = parts.label;
        said.textContent = ` (${toolStatusWords(item.status)})`;
        sum.textContent = clip(parts.detail, 140);
        detail.textContent = parts.more;   // toolParts already bounded and cleaned it
        if (!parts.more) { expanded = false; detail.hidden = true; el.classList.remove('is-open'); }
      },
    };
  }

  function buildError() {
    const el = h(doc, 'div', 'msg-error');
    el.setAttribute('role', 'alert');
    return { el, update(item) { el.textContent = shown(item.text, 2000); } };
  }

  function buildNote() {
    const el = h(doc, 'p', 'thread-note');
    return { el, update(item) { el.textContent = shown(item.text, 2000); } };
  }

  function buildRequest(item) {
    const el = h(doc, 'section', 'chat-card ask');
    el.setAttribute('role', 'group');
    const titleId = nextId('ask-title');
    el.setAttribute('aria-labelledby', titleId);
    const guard = makeGuard('ask');
    let built = '';

    function renderOpen() {
      el.className = 'chat-card ask';
      guard.buttons = [];
      guard.sending = false;
      const title = h(doc, 'h2', 'card-title', shown(item.title, 300) || 'Your agent has a question');   // h1 is the header; cards are its sections
      title.id = titleId;
      const kids = [title];
      if (item.body) kids.push(h(doc, 'p', 'card-body', shown(item.body, 2000)));
      let denyOnly = false;
      if (item.detail) {
        // The exact command, with nothing hidden and nothing cut: every newline, tab and run of blanks is
        // marked, and every bidi, zero-width or control character is shown as a token. It sits above the
        // buttons, wraps, shows about twelve lines and scrolls (so the keyboard can reach it).
        const command = revealCommand(item.detail);
        const label = h(doc, 'p', 'card-label', 'Your agent wants to run:');
        label.id = nextId('ask-label');
        const box = h(doc, 'pre', 'card-command', command.text);
        box.setAttribute('tabindex', '0');
        box.setAttribute('aria-labelledby', label.id);
        kids.push(label, box);
        if (command.tooLong) {
          // too long to judge at a glance: the only choice left is to say no
          denyOnly = true;
          kids.push(h(doc, 'p', 'card-warn', 'This is very long. Check all of it.'));
        } else if (command.text.length > 400 || command.text.split('\n').length > 12) {
          kids.push(h(doc, 'p', 'card-hint', 'Scroll to read all of it.'));
        }
      }
      const error = h(doc, 'p', 'card-error');
      error.setAttribute('role', 'alert');
      error.hidden = true;
      let input = null;
      // aria-disabled, not disabled: a disabled button that has focus drops it to the page
      const setBusy = (on) => {
        guard.sending = on;
        guard.refresh();
        if (input) input.readOnly = on;
      };
      const submit = async (value, label) => {
        if (guard.blocked()) return;
        setBusy(true);
        error.hidden = true;
        try { await options.onAnswer(item, value, label); } catch (e) {
          setBusy(false);
          error.textContent = shown(friendlyError(e, "That didn't go through. Try again."), 500);
          error.hidden = false;
        }
      };

      // Render only the choices the client gives. An approval never offers "always": drop it if one slips in.
      // A command too long to check offers "Don't allow" and nothing else.
      let choices = item.rkind === 'approval' ? item.choices.filter((c) => c.value !== 'always') : item.choices;
      if (denyOnly) {
        choices = choices.filter((c) => c.value === 'deny');
        if (!choices.length) choices = [{ value: 'deny', label: "Don't allow", danger: false }];
      }
      if (choices.length) {
        const actions = h(doc, 'div', 'card-actions');
        for (const choice of choices) {
          const b = h(doc, 'button', choice.danger ? 'btn btn-danger' : 'btn', shown(choice.label, 100));
          b.setAttribute('type', 'button');
          if (choice.danger) b.appendChild(h(doc, 'span', 'sr-only', ' (risky choice)'));
          b.addEventListener('click', () => submit(choice.value, shown(choice.label, 100)));
          guard.buttons.push(b);
          actions.appendChild(b);
        }
        kids.push(actions);
      } else {
        const secret = item.masked || item.rkind === 'secret' || item.rkind === 'sudo';
        const form = h(doc, 'form', 'card-form');
        input = h(doc, 'input', 'field');
        input.setAttribute('type', secret ? 'password' : 'text');
        input.setAttribute('aria-labelledby', titleId);
        input.setAttribute('autocomplete', 'off');
        input.setAttribute('spellcheck', 'false');
        input.setAttribute('autocapitalize', 'off');
        form.appendChild(input);
        // Title and body are shown as the client wrote them (cleaned of hidden characters). Nothing here may
        // look like a website sign-in form, and this fixed line sits under EVERY answer field.
        form.appendChild(h(doc, 'p', 'card-hint', FIELD_WARNING));
        const actions = h(doc, 'div', 'card-actions');
        const send = h(doc, 'button', 'btn btn-primary', 'Send');
        send.setAttribute('type', 'submit');
        send.addEventListener('click', (event) => { if (guard.blocked()) event.preventDefault(); });   // no implicit submit
        guard.buttons.push(send);
        actions.appendChild(send);
        if (secret) {
          const skip = h(doc, 'button', 'btn btn-quiet', 'Skip');
          skip.setAttribute('type', 'button');
          skip.addEventListener('click', () => submit('', null));   // an empty value is how the agent hears "no"
          guard.buttons.push(skip);
          actions.appendChild(skip);
        }
        form.appendChild(actions);
        form.addEventListener('submit', (event) => {
          event.preventDefault();
          const value = input.value;
          if (!value.trim()) { input.focus(); return; }
          if (guard.blocked()) return;
          submit(value, secret ? '' : shown(value, 500));
        });
        kids.push(form);
      }
      kids.push(error);
      el.replaceChildren(...kids);
      guard.rearm();   // new on screen: not ready for a moment
    }

    function doneText() {
      if (item.status === 'answered') {
        if (item.by === 'elsewhere') return 'This was answered somewhere else.';
        if (item.skipped) return 'You skipped this.';
        const lead = item.choices.length ? 'You chose' : 'You answered';
        return item.answer ? `${lead}: ${shown(item.answer, 500)}` : 'You answered.';   // a private answer is never shown
      }
      if (item.reason === 'refused') return 'Your agent was told no.';
      if (item.reason === 'lost') return 'The connection dropped before you answered. If your agent still needs this, it will ask again.';
      return 'Your agent no longer needs an answer.';
    }

    function renderDone() {
      const hadFocus = el.contains(doc.activeElement);
      el.className = `chat-card ask is-done is-${item.status}`;
      const line = h(doc, 'p', 'card-done');
      line.setAttribute('tabindex', '-1');
      line.id = titleId;
      line.textContent = doneText();
      guard.buttons = [];
      el.replaceChildren(line);
      if (hadFocus) line.focus({ preventScroll: true });
    }

    return {
      el,
      dispose() { guard.dispose(); },
      update(current) {
        item = current;
        const state = current.status === 'open' ? 'open' : `${current.status}:${current.reason || ''}:${current.by || ''}`;
        if (state === built) return;
        built = state;
        if (state === 'open') renderOpen(); else renderDone();
      },
    };
  }

  const BUILDERS = { user: buildUser, agent: buildAgent, tool: buildTool, error: buildError, note: buildNote, request: buildRequest };

  // ---- reconcile with the model ---------------------------------------------------------------

  function addEntry(item) {
    const build = BUILDERS[item.kind];
    if (!build) return;
    const entry = build(item);
    entry.update(item);
    entries.set(item.key, entry);
    inner.insertBefore(entry.el, approvals);
  }

  function rebuild() {
    for (const entry of entries.values()) { entry.el.remove(); if (entry.dispose) entry.dispose(); }
    entries.clear();
    dirty.clear();
    for (const item of model.items) addEntry(item);
    syncEmpty();
    toBottom();
  }

  function flush() {
    flushTimer = 0;
    for (const key of dirty) {
      const entry = entries.get(key);
      const item = model.items.find((i) => i.key === key);
      if (entry && item) entry.update(item);
    }
    dirty.clear();
    follow();
  }

  function scheduleFlush() {
    if (!flushTimer) flushTimer = setTimeout(flush, FLUSH_MS);
  }

  const stopListening = model.on((event) => {
    switch (event.op) {
      case 'reset': rebuild(); break;
      case 'add':
        flushNow();
        addEntry(event.item);
        rearm('site');   // site cards sit below the thread, so a new item pushes them down
        syncEmpty();
        follow();
        if (event.item.kind === 'request') announce(`Your agent is asking you something. ${shown(event.item.title, 120)}`.trim());
        break;
      case 'update':
        dirty.add(event.item.key);
        scheduleFlush();
        if (event.item.kind === 'request') {
          flushNow();   // a question should change at once
          if (event.item.status !== 'open') rearm();   // a closed card shrinks, so everything below moves up
        }
        break;
      case 'remove': {
        const entry = entries.get(event.item.key);
        if (entry) { entry.el.remove(); if (entry.dispose) entry.dispose(); entries.delete(event.item.key); }
        dirty.delete(event.item.key);
        rearm();   // everything below moved up
        syncEmpty();
        follow();
        break;
      }
      case 'agent-done':
        flushNow();
        if (!event.replayed) announce(`Your agent replied. ${clip(plainText(event.item.text), 280)}`);
        break;
      default: break;
    }
  });

  function flushNow() {
    if (flushTimer) { clearTimeout(flushTimer); flush(); }
  }

  // ---- site requests (inline approvals) -------------------------------------------------------

  const siteCards = new Map();   // host -> { el, guard, key }

  /** What one waiting site needs on its card. Without word from approvals.js a site counts as risky. */
  function siteInfo(site) {
    const info = (options.approvalInfo && options.approvalInfo(site.toolType)) || {};
    return { wants: info.wants || '', scope: info.scope || DEFAULT_SCOPE, risky: info.risky !== false };
  }

  // Order is Not now, Allow for 1 hour, Always allow: the careful choices come first, in the page and
  // in the tab order. No button carries the site name (it is on the card, and a long one hid the part that
  // matters); each has an aria-label that names the site for a screen reader.
  function buildSiteCard(site) {
    const host = site.host;
    const hostShown = revealHidden(boundedText(host, 300));   // a hidden character is shown, so what is read is what is allowed
    const info = siteInfo(site);
    const el = h(doc, 'section', 'chat-card site');
    el.setAttribute('role', 'group');
    const titleId = nextId('site-title');
    el.setAttribute('aria-labelledby', titleId);
    const kids = [];
    const title = h(doc, 'p', 'card-title');
    title.id = titleId;
    if (info.risky && info.wants) {
      // a request that can reach more than a page's look gets its plain explanation first, then the site
      title.textContent = shown(info.wants, 300);
      kids.push(title, h(doc, 'p', 'card-site'));
      kids[1].appendChild(h(doc, 'strong', 'chat-host', hostShown));
    } else {
      title.append('Your agent wants to open ');
      title.appendChild(h(doc, 'strong', 'chat-host', hostShown));
      title.append('.');
      kids.push(title);
    }
    kids.push(h(doc, 'p', 'card-body', shown(info.scope, 400)));
    kids.push(h(doc, 'p', 'card-hint', 'Allowing a site also allows its subdomains.'));
    const error = h(doc, 'p', 'card-error');
    error.setAttribute('role', 'alert');
    error.hidden = true;
    const actions = h(doc, 'div', 'card-actions');
    const guard = makeGuard('site');
    const make = (label, className, action) => {
      const b = h(doc, 'button', className, label);
      b.setAttribute('type', 'button');
      b.setAttribute('aria-label', `${label}, ${hostShown}`);
      b.addEventListener('click', async () => {
        if (guard.blocked()) return;
        guard.sending = true;
        guard.refresh();
        error.hidden = true;
        try { await options.onApproval(action, host); } catch (e) {
          guard.sending = false;
          guard.refresh();
          error.textContent = shown(friendlyError(e, "That didn't go through. Try again."), 500);
          error.hidden = false;
        }
      });
      guard.buttons.push(b);
      return b;
    };
    actions.appendChild(make('Not now', 'btn btn-quiet', 'refuse'));
    actions.appendChild(make('Allow for 1 hour', 'btn btn-primary', 'hour'));
    if (!info.risky) actions.appendChild(make('Always allow', 'btn', 'always'));
    kids.push(actions, error);
    el.append(...kids);
    guard.rearm();   // new on screen: not ready for a moment
    return { el, guard, key: `${site.toolType || ''}|${info.risky}` };
  }

  /**
   * Show one card per site the agent is waiting on. `sites` is [{ host, toolType }] (a plain host string
   * works too). Cards for sites no longer waiting go away; a site whose kind of request changed (a risky one
   * arrived behind a harmless one) gets a fresh card, so "Always allow" never outlives a risky request.
   */
  function setApprovals(sites) {
    const wanted = new Map();
    for (const entry of sites) {
      const site = typeof entry === 'string' ? { host: entry, toolType: '' } : entry;
      if (site && site.host && !wanted.has(site.host)) wanted.set(site.host, site);
    }
    let added = false;
    for (const [host, card] of siteCards) {
      const site = wanted.get(host);
      if (site && card.key === `${site.toolType || ''}|${siteInfo(site).risky}`) continue;
      const hadFocus = card.el.contains(doc.activeElement);
      card.el.remove();
      card.guard.dispose();
      siteCards.delete(host);
      rearm();   // the cards that are left moved up
      if (hadFocus && options.focusComposer) options.focusComposer();
    }
    for (const [host, site] of wanted) {
      if (siteCards.has(host)) continue;
      const card = buildSiteCard(site);
      siteCards.set(host, card);
      approvals.appendChild(card.el);
      added = true;
      rearm('site');
      announce(`${siteInfo(site).wants || 'Your agent wants to open a page.'} ${revealHidden(boundedText(host, 300))}. You can allow it or choose not now.`);
    }
    if (added) follow();
    else syncJump();
  }

  syncEmpty();

  return {
    el: wrap,
    thread,
    setApprovals,
    /** Show a short "loading" line in the empty slot, or pass '' to clear it. */
    setLoading(text) { loadingText = text || ''; syncEmpty(); },
    scrollToBottom: toBottom,
    get stuckToBottom() { return stick; },
    focus() { thread.focus({ preventScroll: true }); },
    /** Hide the thread from the keyboard and screen readers while something sits over it. */
    setInert(on) { if (on) wrap.setAttribute('inert', ''); else wrap.removeAttribute('inert'); },
    destroy() {
      for (const g of [...guards]) g.dispose();
      stopListening();
      if (observer) observer.disconnect();
      clearTimeout(flushTimer);
    },
  };
}
