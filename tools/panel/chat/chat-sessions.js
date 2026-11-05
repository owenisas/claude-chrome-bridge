// The list of recent chats. It sits over the thread (not a pop-up) and hides it from the keyboard
// while it is open. Escape or "Back to chat" closes it.

import { startedLabel, sessionTitle, clip, plainText, friendlyError } from './chat-format.js';

function h(doc, tag, className, text) {
  const node = doc.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

/**
 * options:
 *   load()                 -> Promise<[{ id, title, updatedAt, preview }]>
 *   onOpen(storedId)       the person picked a chat
 *   onClose()              the panel closed (focus goes back to what opened it)
 *   currentId()            the stored id of the chat that is open now, or ''
 */
export function createSessionsPanel(options) {
  const doc = options.document || document;
  const el = h(doc, 'section', 'sessions');
  el.setAttribute('aria-labelledby', 'sessions-title');
  el.hidden = true;

  const head = h(doc, 'div', 'sessions-head');
  const title = h(doc, 'h2', 'sessions-title', 'Recent chats');
  title.id = 'sessions-title';
  title.setAttribute('tabindex', '-1');
  const back = h(doc, 'button', 'btn btn-quiet', 'Back to chat');
  back.setAttribute('type', 'button');
  head.append(title, back);

  const body = h(doc, 'div', 'sessions-body');
  el.append(head, body);

  let open = false;
  let token = 0;

  function message(text, { alert = false, retry = false } = {}) {
    const box = h(doc, 'div', 'sessions-msg');
    const p = h(doc, 'p', '', text);
    if (alert) p.setAttribute('role', 'alert'); else p.setAttribute('role', 'status');
    box.appendChild(p);
    if (retry) {
      const again = h(doc, 'button', 'btn', 'Try again');
      again.setAttribute('type', 'button');
      again.addEventListener('click', refresh);
      box.appendChild(again);
    }
    body.replaceChildren(box);
  }

  function renderList(sessions) {
    if (!sessions.length) { message('No earlier chats yet.'); return; }
    const now = Date.now();
    const current = options.currentId ? options.currentId() : '';
    const list = h(doc, 'ul', 'sessions-list');
    // Hermes gives the time a chat was started, not when it was last used. Newest start first.
    const ordered = [...sessions].sort((a, b) => (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0));
    for (const session of ordered) {
      const li = h(doc, 'li');
      const row = h(doc, 'button', 'session-row');
      row.setAttribute('type', 'button');
      const isCurrent = Boolean(current) && session.id === current;
      if (isCurrent) row.setAttribute('aria-current', 'true');
      const name = sessionTitle(session);
      const when = isCurrent ? 'Open now' : startedLabel(session.updatedAt, now);
      const preview = clip(plainText(session.preview), 90);
      row.setAttribute('aria-label', `${isCurrent ? 'Back to' : 'Open'} ${name}${when ? `, ${when}` : ''}`);
      const top = h(doc, 'span', 'session-top');
      top.append(h(doc, 'span', 'session-name', name), h(doc, 'span', 'session-when', when));
      row.appendChild(top);
      if (preview && preview !== name) row.appendChild(h(doc, 'span', 'session-preview', preview));
      row.addEventListener('click', () => options.onOpen(session.id));
      li.appendChild(row);
      list.appendChild(li);
    }
    body.replaceChildren(list);
  }

  async function refresh() {
    const mine = ++token;
    message('Loading your chats…');
    try {
      const sessions = await options.load();
      if (mine !== token) return;
      renderList(Array.isArray(sessions) ? sessions : []);
    } catch (e) {
      if (mine !== token) return;
      message(friendlyError(e, "Couldn't load your chats. Check your connection and try again."), { alert: true, retry: true });
    }
  }

  function close({ silent = false } = {}) {
    if (!open) return;
    open = false;
    token++;
    el.hidden = true;
    if (!silent) options.onClose();
  }

  back.addEventListener('click', () => close());
  el.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') { event.stopPropagation(); close(); }
  });

  return {
    el,
    get isOpen() { return open; },
    open() {
      if (open) return;
      open = true;
      el.hidden = false;
      refresh();
      title.focus({ preventScroll: true });
    },
    close,
    toggle() { if (open) close(); else this.open(); },
  };
}
