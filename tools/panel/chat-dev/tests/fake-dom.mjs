// A tiny DOM, just enough for markdown.js. It records every attribute and child change so tests
// can assert exactly what was built. Dev only: never shipped in the extension.

class Base {
  constructor(doc) { this.ownerDocument = doc; this.parentNode = null; }
  get isConnected() { return Boolean(this.parentNode); }
}

class FakeText extends Base {
  constructor(doc, data) { super(doc); this.nodeType = 3; this.data = String(data); }
  get textContent() { return this.data; }
  set textContent(v) { this.data = String(v); }
}

class FakeElement extends Base {
  constructor(doc, tag) {
    super(doc);
    this.nodeType = 1;
    this.tagName = tag.toLowerCase();
    this.attributes = new Map();
    this.childNodes = [];
    this.listeners = new Map();
    this.style = {};   // the real code only ever sets properties on it (CSSOM)
  }
  get children() { return this.childNodes.filter((n) => n.nodeType === 1); }
  get firstChild() { return this.childNodes[0] || null; }
  setAttribute(name, value) { this.attributes.set(String(name).toLowerCase(), String(value)); }
  getAttribute(name) { return this.attributes.has(name) ? this.attributes.get(name) : null; }
  hasAttribute(name) { return this.attributes.has(name); }
  removeAttribute(name) { this.attributes.delete(name); }
  get className() { return this.attributes.get('class') || ''; }
  set className(v) { this.attributes.set('class', String(v)); }
  get id() { return this.attributes.get('id') || ''; }
  set id(v) { this.attributes.set('id', String(v)); }
  get hidden() { return this.attributes.has('hidden'); }
  set hidden(v) { if (v) this.attributes.set('hidden', ''); else this.attributes.delete('hidden'); }
  get classList() {
    const el = this;
    return {
      add: (c) => { const s = new Set(el.className.split(/\s+/).filter(Boolean)); s.add(c); el.className = [...s].join(' '); },
      remove: (c) => { el.className = el.className.split(/\s+/).filter((x) => x && x !== c).join(' '); },
      toggle: (c, force) => { const on = force === undefined ? !el.className.split(/\s+/).includes(c) : force; this.classList[on ? 'add' : 'remove'](c); },
      contains: (c) => el.className.split(/\s+/).includes(c),
    };
  }
  get textContent() { return this.childNodes.map((c) => c.textContent).join(''); }
  set textContent(v) {
    this.#detachAll();
    if (String(v) !== '') this.#attach(new FakeText(this.ownerDocument, v));
    this.ownerDocument.mutations++;
  }
  #detachAll() { for (const c of this.childNodes) c.parentNode = null; this.childNodes = []; }
  #attach(node) {
    if (node.parentNode) node.parentNode.removeChild(node);
    node.parentNode = this;
    this.childNodes.push(node);
  }
  #coerce(n) { return typeof n === 'string' ? new FakeText(this.ownerDocument, n) : n; }
  appendChild(node) { this.#attach(node); this.ownerDocument.mutations++; return node; }
  append(...nodes) { for (const n of nodes) this.#attach(this.#coerce(n)); this.ownerDocument.mutations++; }
  removeChild(node) {
    const at = this.childNodes.indexOf(node);
    if (at < 0) throw new Error('removeChild: not a child');
    this.childNodes.splice(at, 1);
    node.parentNode = null;
    this.ownerDocument.mutations++;
    return node;
  }
  replaceChild(next, old) {
    const at = this.childNodes.indexOf(old);
    if (at < 0) throw new Error('replaceChild: not a child');
    if (next.parentNode) next.parentNode.removeChild(next);
    this.childNodes.splice(this.childNodes.indexOf(old), 1, next);
    old.parentNode = null;
    next.parentNode = this;
    this.ownerDocument.mutations++;
    return old;
  }
  insertBefore(node, ref) {
    if (!ref) return this.appendChild(node);
    if (node.parentNode) node.parentNode.removeChild(node);
    this.childNodes.splice(this.childNodes.indexOf(ref), 0, node);
    node.parentNode = this;
    this.ownerDocument.mutations++;
    return node;
  }
  replaceChildren(...nodes) {
    this.#detachAll();
    for (const n of nodes) this.#attach(this.#coerce(n));
    this.ownerDocument.mutations++;
  }
  remove() { if (this.parentNode) this.parentNode.removeChild(this); }
  contains(node) { for (let n = node; n; n = n.parentNode) if (n === this) return true; return false; }
  addEventListener(type, fn) { if (!this.listeners.has(type)) this.listeners.set(type, []); this.listeners.get(type).push(fn); }
  /** Fire the click handlers. Returns the event, so a test can see whether preventDefault was called. */
  async click() {
    const event = { type: 'click', target: this, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
    for (const fn of this.listeners.get('click') || []) await fn(event);
    return event;
  }
  focus() { this.ownerDocument.activeElement = this; }
  select() {}
}

export function createFakeDocument() {
  const doc = {
    mutations: 0,
    activeElement: null,
    createElement(tag) { return new FakeElement(doc, tag); },
    createTextNode(text) { return new FakeText(doc, text); },
    body: null,
  };
  doc.body = new FakeElement(doc, 'body');
  return doc;
}

/** Visit every node under (and including) `node`. */
export function walk(node, visit) {
  visit(node);
  if (node.childNodes) for (const child of node.childNodes) walk(child, visit);
}

const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** A stable string of the whole tree. Text is escaped, so a script tag in the output would show as <script>. */
export function serialize(node) {
  if (node.nodeType === 3) return esc(node.data);
  const attrs = [...node.attributes.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => ` ${k}="${esc(v)}"`).join('');
  return `<${node.tagName}${attrs}>${node.childNodes.map(serialize).join('')}</${node.tagName}>`;
}

export function find(node, predicate) {
  const hits = [];
  walk(node, (n) => { if (predicate(n)) hits.push(n); });
  return hits;
}

export function depthOf(node) {
  let max = 0;
  const go = (n, d) => { max = Math.max(max, d); if (n.childNodes) for (const c of n.childNodes) go(c, d + 1); };
  go(node, 0);
  return max;
}
