// Toolbar badge and notification for site requests, for when the side panel is closed.
//
// Runs inside the extension's service worker (patched in by tools/apply-patches.py
// patch_notifier, as a static import from the worker's loader: a worker cannot use
// dynamic import()). Every few seconds it asks the bridge, through approvals.js and the
// pairing key already stored in this browser, which sites the agent is waiting on. It then
//   - shows how many on the toolbar icon,
//   - shows one notification per waiting site ("Hermes wants to open <site>") with Allow for 1 hour
//     and Not now buttons, and
//   - takes both away again when nothing is waiting, or the request was answered somewhere
//     else (the panel, another device, the timeout).
// A site is announced once per waiting spell: polling again, a second call for the same
// site, or the worker restarting never shows it twice. Not paired means it does nothing.
// Nothing here throws into the worker: a failed call is dropped and the next poll retries.
//
// Needs only permissions the extension already has: notifications, alarms, storage,
// and access to the bridge's address.
import * as shared from './approvals.js';

export const ALARM_NAME = 'ccb-approvals';
export const NOTE_PREFIX = 'ccb-ask:';
export const POLL_MS = 5000;
export const GIVE_UP_AFTER = 3;            // failed polls in a row before the display is cleared
const MARKS_KEY = 'ccb.notified';
const BADGE_COLOR = '#C2410C';
const BADGE_TEXT_COLOR = '#FFFFFF';

// Underscores are escaped too: the stock extension reads its own notification ids as
// "<kind>_<tab number>" and would take a host with an underscore for one of those.
export const noteId = (host) => NOTE_PREFIX + encodeURIComponent(host).replace(/_/g, '%5F');
export function hostOfNoteId(id) {
  if (typeof id !== 'string' || !id.startsWith(NOTE_PREFIX)) return '';
  try { return decodeURIComponent(id.slice(NOTE_PREFIX.length)); } catch { return ''; }
}

const safe = async (fn) => { try { return await fn(); } catch { return undefined; } };

export function createNotifier({ chrome, approvals, setInterval: every = (fn, ms) => setInterval(fn, ms) } = {}) {
  let marks = null;          // site -> request ids already announced (kept in session storage)
  let reconciled = false;    // have we looked at what an earlier run of the worker left behind?
  let failures = 0;
  let badgeOurs = false;
  let polling = null;
  let started = false;

  async function loadMarks() {
    if (marks) return marks;
    const saved = (await safe(() => chrome.storage.session.get(MARKS_KEY)))?.[MARKS_KEY];
    marks = {};
    if (saved && typeof saved === 'object') {
      for (const [host, ids] of Object.entries(saved)) if (Array.isArray(ids)) marks[host] = ids.filter((id) => typeof id === 'string');
    }
    return marks;
  }

  const saveMarks = () => safe(() => chrome.storage.session.set({ [MARKS_KEY]: marks }));

  // The title is the same for every request; the line under it says what the agent really
  // wants (the same words as the cards in the panel), so a toast never hides a script run.
  const options = (host, toolType) => ({
    type: 'basic',
    iconUrl: chrome.runtime.getURL('icon-128.png'),
    title: `Hermes wants to open ${host}`,
    message: shared.wantsText(toolType),
    buttons: [{ title: 'Allow for 1 hour' }, { title: 'Not now' }],
    requireInteraction: true,
    priority: 2,
  });

  async function showBadge(count) {
    if (count) {
      const text = count > 99 ? '99+' : String(count);
      const title = `${chrome.runtime.getManifest().name}: ${count} waiting for you`;
      // set every poll: the stock worker clears the badge once when it starts
      await safe(() => chrome.action.setBadgeBackgroundColor({ color: BADGE_COLOR }));
      await safe(() => chrome.action.setBadgeTextColor({ color: BADGE_TEXT_COLOR }));
      await safe(() => chrome.action.setBadgeText({ text }));
      await safe(() => chrome.action.setTitle({ title }));
      badgeOurs = true;
      return;
    }
    // Take back only a number. The stock worker uses "!" for its own purposes.
    const current = await safe(() => chrome.action.getBadgeText({}));
    if (typeof current === 'string' && /^\d+\+?$/.test(current)) {
      await safe(() => chrome.action.setBadgeText({ text: '' }));
      await safe(() => chrome.action.setTitle({ title: chrome.runtime.getManifest().action?.default_title ?? '' }));
    }
    badgeOurs = false;
  }

  // Make the toolbar and the notifications match `waiting` (one entry per site).
  async function apply(waiting) {
    const hosts = new Set(waiting.map((w) => w.host));
    const known = await loadMarks();
    // Nothing waiting and nothing of ours left to clear: do nothing at all.
    if (reconciled && !waiting.length && !Object.keys(known).length && !badgeOurs) return;
    reconciled = true;

    const shown = (await safe(() => chrome.notifications.getAll())) || {};
    for (const id of Object.keys(shown)) {
      if (!id.startsWith(NOTE_PREFIX)) continue;
      const host = hostOfNoteId(id);
      if (!host || !hosts.has(host)) await safe(() => chrome.notifications.clear(id));
    }

    let changed = false;
    // a site that is no longer waiting is forgotten, so its next request is announced again
    for (const host of Object.keys(known)) if (!hosts.has(host)) { delete known[host]; changed = true; }
    for (const w of waiting) {
      const seen = known[w.host];
      if (!seen) {
        known[w.host] = w.requestIds.slice();
        changed = true;
        // already on screen from before a worker restart: do not pop it up again
        if (!(noteId(w.host) in shown)) await safe(() => chrome.notifications.create(noteId(w.host), options(w.host, w.toolType)));
      } else {
        const fresh = w.requestIds.filter((id) => !seen.includes(id));
        if (fresh.length) { seen.push(...fresh); changed = true; }
      }
    }
    if (changed) await saveMarks();
    await showBadge(waiting.length);
  }

  function poll() {
    polling ||= (async () => {
      try {
        const state = await approvals.getApprovalState();
        if (state.connected) { failures = 0; await apply(shared.waitingHosts(state.pending)); }
        else if (state.reason === 'unpaired') { failures = 0; await apply([]); }
        // bridge out of reach: keep what is showing for a few polls, then clear it, so a
        // number from minutes ago does not stay on the icon
        else if (++failures >= GIVE_UP_AFTER) await apply([]);
      } catch { /* never throw into the worker */ }
      finally { polling = null; }
    })();
    return polling;
  }

  async function onButton(id, index) {
    const host = hostOfNoteId(id);
    if (!host || (index !== 0 && index !== 1)) return;
    try {
      // an hour, not for good: a toast cannot say what the agent wants to do, so it never grants more than that
      if (index === 0) await approvals.allowSite(host, { minutes: 60 });
      else await approvals.refuseSite(host);
    } catch {
      // leave it up so the person can try again, and say where else to answer
      await safe(() => chrome.notifications.update(id, { message: 'That did not work. Open the Hermes browser panel to answer.' }));
      return;
    }
    await safe(() => chrome.notifications.clear(id));
    await poll();
  }

  function start() {
    if (started) return;
    started = true;
    try { chrome.notifications.onButtonClicked.addListener((id, index) => { onButton(id, index).catch(() => {}); }); } catch { /* no notifications API */ }
    try { chrome.alarms.onAlarm.addListener((alarm) => { if (alarm?.name === ALARM_NAME) poll(); }); } catch { /* no alarms API */ }
    // the alarm wakes a sleeping worker; the interval is the quick path while it is awake
    safe(async () => { if (!(await chrome.alarms.get(ALARM_NAME))) await chrome.alarms.create(ALARM_NAME, { periodInMinutes: 0.5 }); });
    try { every(poll, POLL_MS); } catch { /* ignore */ }
    poll();
  }

  return { start, poll, onButton };
}

// Start by itself, but only inside the extension's service worker.
if (typeof ServiceWorkerGlobalScope !== 'undefined' && globalThis instanceof ServiceWorkerGlobalScope && globalThis.chrome?.runtime) {
  try { createNotifier({ chrome: globalThis.chrome, approvals: shared }).start(); } catch { /* never break the worker */ }
}
