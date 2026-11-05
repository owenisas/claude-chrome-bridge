// Browser view of the side panel: pairing, "This tab", waiting site requests, allowed
// sites. Everything that talks to the bridge goes through approvals.js (shared with the
// Chat view and the toolbar notifier); this file only draws and handles clicks.
import {
  ApprovalError, KEY_NAME, allowSite, formatUntil, getConfig, hostOfUrl, isHostAllowed, isRiskyTool, refuseSite,
  revokeSite, scopeText, verifyKey, waitingHosts, wantsText, watchApprovals,
} from './approvals.js';

const $ = (id) => document.getElementById(id);
let state = null;            // latest state from approvals.js
let tabHost = '';            // site of the tab the person is looking at, '' when there is none
let shownHost = '';          // the site the This tab card was last drawn for: what a click grants
let shownAt = 0;
let requestSignature;
let allowedSignature;
let acting = 0;              // clicks being handled right now
const dismissed = new Map(); // site -> the old request that was cleared when its Stop allowing was clicked
const errors = { action: '', connection: '' };

function text(id, message) {
  const node = $(id);
  if (node && node.textContent !== message) node.textContent = message;
}

function error(message = '', source = 'action') {
  errors[source] = message;
  const visible = errors.action || errors.connection;
  text('error', visible);
  $('error').hidden = !visible;
}

const friendly = (e) => (e instanceof ApprovalError ? e.message : 'Something went wrong. Try again.');

// "mei" -> "Mei", the same as the Chat tab's "Mei's agent"
const properName = (profile) => String(profile).toLowerCase().replace(/(^|[^a-z])([a-z])/g, (_, before, letter) => before + letter.toUpperCase());

function placeholder(id, message) {
  if ($(id).textContent === message && !$(id).querySelector('ul')) return;
  const p = document.createElement('p');
  p.textContent = message;
  $(id).replaceChildren(p);
}

// ---- focus: never leave a keyboard user on a button that has just disappeared
const listButtons = () => [...document.querySelectorAll('#requests button, #allowed button')];
const focusable = (el) => el && el !== document.body && el.isConnected && !el.closest('[hidden]');

function focusAfter(host, act) {
  if (focusable(document.activeElement)) return;
  const next = (act === 'always' || act === 'hour')
    ? listButtons().find((b) => b.dataset.host === host && b.dataset.act === 'revoke')
    : null;
  const fallback = $(act === 'refuse' ? 'requests-title' : 'allowed-title');
  (next || fallback).focus();
}

// Run `draw`, which may replace rows, and keep focus on the same control afterwards.
function keepingFocus(draw) {
  const active = document.activeElement;
  const was = active?.closest?.('#requests, #allowed') ? { host: active.dataset.host, act: active.dataset.act } : null;
  draw();
  if (was && !active.isConnected && document.activeElement === document.body) {
    const mine = listButtons().filter((b) => b.dataset.host === was.host);
    // a risky request has no Always allow: land on the nearest choice that is still there
    (mine.find((b) => b.dataset.act === was.act) || mine[0] || $('requests-title')).focus();
  }
}

// ---- buttons
// `site` is a host name, or a function that gives it at click time (the This tab card
// follows whichever tab is showing). `run(host)` does the work; `done(host)` is what a
// screen reader is told afterwards.
function bindAction(button, site, act, run, done) {
  button.dataset.act = act;
  if (typeof site === 'string') button.dataset.host = site;
  button.addEventListener('click', async () => {
    // busy or not ready, not disabled: a disabled button drops keyboard focus
    if (button.getAttribute('aria-busy') === 'true' || button.getAttribute('aria-disabled') === 'true') return;
    const host = typeof site === 'function' ? site() : site;
    if (!host) return;
    const hadFocus = document.activeElement === button;
    button.setAttribute('aria-busy', 'true');
    acting++;
    error();
    try { await run(host); text('announce', done(host)); }
    catch (e) { error(friendly(e)); }
    finally {
      acting--;
      button.removeAttribute('aria-busy');
      // when the button is still there (the action failed) focus has not moved
      if (hadFocus) focusAfter(host, act);
    }
  });
  return button;
}

function makeButton(label, className, aria) {
  const button = document.createElement('button');
  button.type = 'button';
  button.textContent = label;
  if (className) button.className = className;
  if (aria) button.setAttribute('aria-label', aria);
  return button;
}

const doAlways = (host) => allowSite(host);
const doHour = (host) => allowSite(host, { minutes: 60 });
const toldAlways = (host) => `Always allowing ${host}.`;
const toldHour = (host) => `Allowed ${host} for 1 hour.`;

function line(message) {
  const p = document.createElement('p');
  p.className = 'quiet';
  p.textContent = message;
  return p;
}

// A request card. Order is the tab order: Not now, then the solid "Allow for 1 hour", then
// the quiet "Always allow". A risky request (a script, or reading a page's contents,
// network or console) is never offered "Always allow".
function requestCard(host, toolType, { earlier = false } = {}) {
  const risky = isRiskyTool(toolType);
  const item = document.createElement('li');
  item.className = 'item card';
  const name = document.createElement('p');
  name.className = 'host';
  name.textContent = host;
  item.append(name);
  // what it wants comes first; for an old, unanswered request it is only said when it matters
  if (!earlier || risky) item.append(line(wantsText(toolType)));
  if (earlier) item.append(line('Asked earlier. Allow it, then ask your agent to try again.'));
  item.append(line(scopeText(toolType)));
  const actions = document.createElement('div');
  actions.className = 'actions';
  actions.append(
    bindAction(makeButton('Not now', 'plain', `Not now, ${host}`), host, 'refuse', refuseSite, (h) => `Said not now to ${h}.`),
    bindAction(makeButton('Allow for 1 hour', 'primary', `Allow for 1 hour, ${host}`), host, 'hour', doHour, toldHour),
  );
  if (!risky) actions.append(bindAction(makeButton('Always allow', '', `Always allow ${host}`), host, 'always', doAlways, toldAlways));
  item.append(actions);
  return item;
}

function allowedRow(entry, until) {
  const item = document.createElement('li');
  item.className = 'item split';
  const label = document.createElement('div');
  const name = document.createElement('p');
  name.className = 'host';
  name.textContent = entry.host;
  label.append(name, line(until ? `Allowed until ${until}` : 'Always allowed'));
  const revoke = bindAction(makeButton('Stop allowing', '', `Stop allowing ${entry.host}`), entry.host, 'revoke', async (host) => {
    const old = state?.earlier.find((e) => e.host === host);
    await revokeSite(host);
    if (old) dismissed.set(host, old.requestId || old.at);
  }, (host) => `No longer allowing ${host}.`);
  item.append(label, revoke);
  return item;
}

const list = (items) => {
  const ul = document.createElement('ul');
  ul.className = 'items';
  ul.append(...items);
  return ul;
};

// ---- drawing
function drawBadge(count) {
  const badge = $('browser-badge');
  if (badge) {
    text('browser-badge', count ? String(count) : '');
    badge.hidden = !count;
  }
  const tab = $('tab-browser');
  if (tab) {
    if (count) tab.setAttribute('aria-label', `Browser, ${count} waiting for you`);
    else tab.removeAttribute('aria-label');
  }
}

// A click grants the site the card shows, never a newer one: a page that navigates, or a tab switch, between
// the press and the release must not turn "Always allow a.test" into an allow for b.test. Right after the card
// changes a click is ignored, and the buttons look not-ready (dimmed, aria-disabled) for that time so it is
// never a silent no-op: the label is not yet something the person has read.
const CLICK_GRACE_MS = 400;
const cardSite = () => (shownHost && Date.now() - shownAt >= CLICK_GRACE_MS ? shownHost : '');
const cardButtons = () => [$('this-tab-hour'), $('this-tab-always')];
let graceTimer;
function armCard() {
  clearTimeout(graceTimer);
  const left = CLICK_GRACE_MS - (Date.now() - shownAt);
  if (shownHost && left > 0) graceTimer = setTimeout(armCard, left);
  for (const b of cardButtons()) {
    if (shownHost && left > 0) b.setAttribute('aria-disabled', 'true');
    else b.removeAttribute('aria-disabled');
  }
}

function drawThisTab() {
  const card = $('this-tab');
  const show = Boolean(state?.connected && tabHost && !isHostAllowed(tabHost, state.allowed));
  const hadFocus = card.contains(document.activeElement);
  const now = show ? tabHost : '';
  if (now !== shownHost) { shownHost = now; shownAt = Date.now(); armCard(); }
  if (show) {
    text('this-tab-site', tabHost);
    $('this-tab-hour').setAttribute('aria-label', `Allow for 1 hour, ${tabHost}`);
    $('this-tab-always').setAttribute('aria-label', `Always allow ${tabHost}`);
  }
  card.hidden = !show;
  // the tab changed under the person: do not leave focus on a hidden button
  if (!show && hadFocus && !acting) $('title').focus();
}

function draw(next) {
  state = next;
  $('pair-form').hidden = state.connected || (state.paired && !['rejected', 'wrong-profile'].includes(state.reason));
  $('disconnect').hidden = !state.paired;

  if (state.connected) {
    error('', 'connection');
    const n = state.browsers;
    text('status', n === 0 ? 'Waiting for this browser to connect…' : n === 1 ? 'Connected. Your agent can use this browser.' : `Connected. ${n} of your browsers are online.`);
  } else if (state.reason === 'unpaired') {
    error('', 'connection');
    text('status', 'Not connected yet. Type the key you were given below.');
  } else {
    text('status', 'Not connected to your agent.');
    error(state.message, 'connection');
  }

  const waiting = waitingHosts(state.pending);
  drawBadge(state.connected ? waiting.length : 0);

  keepingFocus(() => {
    if (!state.connected) {
      requestSignature = allowedSignature = undefined;
      const unpaired = state.reason === 'unpaired';
      placeholder('requests', unpaired ? 'Type your pairing key above to see requests.' : 'Requests unavailable while disconnected.');
      placeholder('allowed', unpaired ? 'Type your pairing key above to see allowed sites.' : 'Allowed sites unavailable while disconnected.');
      return;
    }
    const waitingSet = new Set(waiting.map((w) => w.host));
    const earlier = state.earlier.filter((e) => !waitingSet.has(e.host)
      && !isHostAllowed(e.host, state.allowed)
      && !(dismissed.has(e.host) && dismissed.get(e.host) === (e.requestId || e.at)));
    const requestsNow = JSON.stringify([waiting.map((w) => [w.host, w.toolType]), earlier.map((e) => [e.host, e.toolType])]);
    if (requestSignature !== requestsNow) {
      requestSignature = requestsNow;
      if (!waiting.length && !earlier.length) placeholder('requests', 'No pending requests.');
      else {
        $('requests').replaceChildren(list([
          ...waiting.map((w) => requestCard(w.host, w.toolType)),
          ...earlier.map((e) => requestCard(e.host, e.toolType, { earlier: true })),
        ]));
      }
    }
    // "until 17:42" is part of the signature, not the raw time, so a poll that only
    // nudges the time by a few milliseconds does not rebuild the rows under the cursor
    const rows = state.allowed.map((a) => ({ entry: a, until: a.until === null ? '' : formatUntil(a.until) }));
    const allowedNow = JSON.stringify(rows.map((r) => [r.entry.host, r.until]));
    if (allowedSignature !== allowedNow) {
      allowedSignature = allowedNow;
      if (!rows.length) placeholder('allowed', 'No sites allowed.');
      else $('allowed').replaceChildren(list(rows.map((r) => allowedRow(r.entry, r.until))));
    }
  });
  drawThisTab();
}

// ---- This tab
let tabTimer;
async function readActiveTab() {
  try {
    const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    tabHost = hostOfUrl(tab?.url);
  } catch { tabHost = ''; }
  drawThisTab();
}
const readSoon = () => { clearTimeout(tabTimer); tabTimer = setTimeout(readActiveTab, 40); };

function watchTabs() {
  if (!globalThis.chrome?.tabs?.query) return;
  chrome.tabs.onActivated?.addListener(readSoon);
  chrome.tabs.onUpdated?.addListener((_id, change, tab) => {
    if (tab?.active && (change.url !== undefined || change.status !== undefined)) readSoon();
  });
  chrome.windows?.onFocusChanged?.addListener(readSoon);
  document.addEventListener('ccb:tab', (event) => { if (event.detail === 'browser') readSoon(); });
  readActiveTab();
}

text('this-tab-scope', scopeText(''));
bindAction($('this-tab-hour'), cardSite, 'hour', doHour, toldHour);
bindAction($('this-tab-always'), cardSite, 'always', doAlways, toldAlways);

// ---- pairing
$('pair-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const candidate = $('pair-key').value.trim();
  if (candidate.length < 32) { error('That key looks too short. Type the whole key you were given.'); return; }
  $('connect').disabled = true;
  text('connect', 'Connecting…');
  error();
  try {
    await verifyKey(candidate);
    await chrome.storage.local.set({ [KEY_NAME]: candidate });
    $('pair-key').value = '';
    $('pair-form').hidden = true;
    $('disconnect').hidden = false;
    text('status', 'Key saved. Reconnecting this browser…');
    chrome.runtime.reload();
  } catch (e) { error(friendly(e)); }
  finally { $('connect').disabled = false; text('connect', 'Connect browser'); }
});

$('disconnect').addEventListener('click', async () => {
  $('disconnect').disabled = true;
  error();
  try {
    await chrome.storage.local.remove(KEY_NAME);
    chrome.runtime.reload();
  } catch { error('Could not disconnect. Try again.'); }
  finally { $('disconnect').disabled = false; }
});

async function start() {
  const config = await getConfig();
  text('title', `${properName(config.profile)}'s browser`);
  // the bridge names the agent's group "Hermes - <Name>" (CCB_SESSION_NAME); its colour can change, the name does not
  text('group-note', `Your agent can only use tabs in its own tab group, named “Hermes - ${properName(config.profile)}”.`);
  const saved = await chrome.storage.local.get(KEY_NAME);
  const paired = Boolean(saved[KEY_NAME]);
  $('pair-form').hidden = paired;
  $('disconnect').hidden = !paired;
  if (!paired) text('status', 'Not connected yet. Type the key you were given below.');
  watchApprovals(draw);
  watchTabs();
}
start().catch(() => { text('status', 'Setup unavailable.'); error('Open this panel from the installed extension.'); });
