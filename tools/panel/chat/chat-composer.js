// The message box: a growing text area, Send, and a Stop button while the agent works.

const MAX_HEIGHT = 168;   // px, about seven lines, then the box scrolls

function h(doc, tag, className, text) {
  const node = doc.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

/**
 * options:
 *   onSend(text) -> Promise   resolve when sent; reject and the words come back into the box
 *   onStop()     -> Promise
 */
export function createComposer(options) {
  const doc = options.document || document;
  const form = h(doc, 'form', 'composer');
  form.setAttribute('aria-label', 'Message your agent');
  form.setAttribute('novalidate', '');

  const busyRow = h(doc, 'div', 'busy-row');
  busyRow.hidden = true;
  const busyText = h(doc, 'p', 'busy-text', 'Your agent is working…');
  busyText.setAttribute('role', 'status');
  const stop = h(doc, 'button', 'btn', 'Stop');
  stop.setAttribute('type', 'button');
  stop.setAttribute('aria-label', 'Stop your agent');
  busyRow.append(busyText, stop);

  const row = h(doc, 'div', 'input-row');
  const input = h(doc, 'textarea', 'input');
  input.id = 'chat-input';
  input.setAttribute('rows', '1');
  input.setAttribute('aria-label', 'Message your agent');
  input.setAttribute('aria-describedby', 'chat-input-hint');
  input.setAttribute('autocomplete', 'off');
  input.setAttribute('enterkeyhint', 'send');
  const send = h(doc, 'button', 'btn btn-primary', 'Send');
  send.setAttribute('type', 'submit');
  row.append(input, send);

  const hint = h(doc, 'p', 'hint', 'Enter sends. Shift+Enter starts a new line.');
  hint.id = 'chat-input-hint';
  form.append(busyRow, row, hint);

  let canType = false;
  let canSend = false;
  let sending = false;

  function grow() {
    input.style.height = 'auto';
    const content = input.scrollHeight;
    if (!content) return;   // not on screen yet, so there is nothing to measure: keep the natural height
    const needed = content + (input.offsetHeight - input.clientHeight);   // the border is not in scrollHeight
    input.style.height = `${Math.min(needed, MAX_HEIGHT)}px`;
    input.style.overflowY = needed > MAX_HEIGHT ? 'auto' : 'hidden';
  }

  function sync() {
    input.disabled = !canType;
    send.disabled = !canSend || sending || !input.value.trim();
  }

  async function submit() {
    const text = input.value.trim();
    if (!text || !canSend || sending) return;
    sending = true;
    input.value = '';
    grow();
    sync();
    try {
      await options.onSend(text);
    } catch {
      if (!input.value) input.value = text;   // give the words back
      grow();
    } finally {
      sending = false;
      sync();
    }
  }

  form.addEventListener('submit', (event) => { event.preventDefault(); submit(); });
  input.addEventListener('input', () => { grow(); sync(); });
  input.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter' || event.isComposing || event.keyCode === 229) return;
    if (event.shiftKey) return;                       // Shift+Enter is a new line
    event.preventDefault();
    submit();
  });
  stop.addEventListener('click', async () => {
    stop.disabled = true;
    try { await options.onStop(); } catch { /* the thread shows the error */ } finally { stop.disabled = false; }
  });

  grow();
  sync();

  return {
    el: form,
    input,
    /**
     * canType: the box accepts typing. canSend: Send works. busy: show the Stop row.
     * placeholder: text shown while the box is empty.
     */
    setState({ canType: type, canSend: send_, busy, placeholder }) {
      canType = Boolean(type);
      canSend = Boolean(send_);
      busyRow.hidden = !busy;
      input.setAttribute('placeholder', placeholder || '');
      sync();
    },
    focus() { if (!input.disabled) input.focus(); },
    get value() { return input.value; },
    setValue(text) { input.value = text; grow(); sync(); },
    setInert(on) { if (on) form.setAttribute('inert', ''); else form.removeAttribute('inert'); },
  };
}
