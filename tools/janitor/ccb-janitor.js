// Tab-group janitor for the patched extension. Runs in the extension's service worker.
//
// Every Claude Code session that drives the browser through the bridge gets its own tab group, and
// nothing ever retires them. This module closes the stale ones and lets the operator list and clean
// groups by hand. It only ever touches groups it recognises as the bridge's (see isOurs); the stock
// "Claude" group, the user's own groups and ungrouped tabs are never touched.
//
// Policy (all values overridable with the `config` action; stored in chrome.storage.local):
//   - A group marked with the bell (waiting for the person) is kept. One marked with the hourglass
//     (working) is kept too, unless it has had no activity for workingTtlMs (default 6 h): a session
//     that died mid-call leaves the mark stuck, and without a limit that group would live forever.
//   - A group with a pinned tab, an audible tab, or the active tab of a window that is on screen
//     (not minimized, focused or not: Chrome is rarely the focused app) is kept.
//   - Idle time is the later of the last tool call into the group and Chrome's per-tab lastAccessed.
//   - Groups marked done (check mark) or holding only blank / error pages close after finishedTtlMs
//     (default 30 min); every other group of ours closes after idleTtlMs (default 3 h).
//   - If closing a group would empty its window, a blank tab is opened first so the window stays.
//   - Closed tabs stay in Chrome's recently-closed list, and a 50-entry log (title, URLs) is kept.
//
// Tool: ccb_tab_groups, reached through the bridge as `tab_groups`.
//   {action:"list", all?}                 our groups with idle time and what a sweep would do
//   {action:"sweep", apply?}              dry run unless apply is true
//   {action:"close", groupId}             close one of our groups now
//   {action:"config", set?}               show or change the policy
//   {action:"log", limit?}                what the janitor closed
// A sweep also runs by itself every intervalMin minutes unless config.enabled is false.

export const MARK_RE = /^(?:⌛|🔔|✅)\s*/u;
export const DEFAULTS = Object.freeze({
  enabled: true,
  finishedTtlMs: 30 * 60 * 1000,
  idleTtlMs: 3 * 60 * 60 * 1000,
  workingTtlMs: 6 * 60 * 60 * 1000,
  intervalMin: 5,
  names: ['Claude (local bridge)', 'cli'],
  prefixes: ['CC '],
});

export const markOf = (title) => {
  const t = String(title || '');
  if (t.startsWith('⌛')) return 'working';
  if (t.startsWith('🔔')) return 'waiting';
  if (t.startsWith('✅')) return 'done';
  return null;
};
export const stripMark = (title) => String(title || '').replace(MARK_RE, '').trim();

export function isOurs(title, cfg = DEFAULTS) {
  const name = stripMark(title);
  if (!name) return false;
  return cfg.names.includes(name) || cfg.prefixes.some((p) => name.startsWith(p));
}

export const isBlankUrl = (url) => {
  const u = String(url || '');
  return u === '' || /^(chrome|edge):\/\/newtab\/?$/.test(u) || u === 'about:blank'
    || u.startsWith('chrome-error://') || /^https?:\/\/chrome\/\//.test(u);
};

export const fmtAge = (ms) => {
  if (!Number.isFinite(ms) || ms < 0) return '?';
  const m = Math.round(ms / 60000);
  return m < 90 ? `${m}m` : `${(m / 60).toFixed(1)}h`;
};

/**
 * Decide what a sweep does. Pure: no chrome.* calls.
 * groups: [{id, title, windowId, tabs:[{id, url, pinned, audible, active, lastAccessed}]}]
 * ctx:    {now, use:{[groupId]: ms}, cfg, visibleWindowIds:[...]}
 * Returns [{groupId, title, windowId, tabIds, mark, idleMs, ttlMs, action:'close'|'keep', reason}]
 * for the groups that are ours, in the order given.
 */
export function planSweep(groups, { now, use = {}, cfg = DEFAULTS, visibleWindowIds = [] } = {}) {
  const out = [];
  for (const g of groups) {
    if (!isOurs(g.title, cfg)) continue;
    const mark = markOf(g.title);
    const tabIds = g.tabs.map((t) => t.id).filter((id) => id !== undefined);
    const row = { groupId: g.id, title: g.title, windowId: g.windowId, tabIds, mark, idleMs: null, ttlMs: null };
    const keep = (reason) => out.push({ ...row, action: 'keep', reason });
    if (!tabIds.length) { keep('no tabs'); continue; }
    if (mark === 'waiting') { keep('waiting for the person'); continue; }
    const last = Math.max(use[g.id] || 0, ...g.tabs.map((t) => t.lastAccessed || 0));
    row.idleMs = last ? Math.max(0, now - last) : null;
    if (mark === 'working' && !(row.idleMs !== null && row.idleMs >= cfg.workingTtlMs)) { keep('working'); continue; }
    if (g.tabs.some((t) => t.pinned)) { keep('has a pinned tab'); continue; }
    if (g.tabs.some((t) => t.audible)) { keep('has an audible tab'); continue; }
    if (g.tabs.some((t) => t.active) && visibleWindowIds.includes(g.windowId)) { keep('in view (active tab of a window on screen)'); continue; }
    if (!last) { keep('no activity data'); continue; }
    const blankOnly = g.tabs.every((t) => isBlankUrl(t.url));
    row.ttlMs = mark === 'working' ? cfg.workingTtlMs : mark === 'done' || blankOnly ? cfg.finishedTtlMs : cfg.idleTtlMs;
    if (row.idleMs >= row.ttlMs) {
      out.push({ ...row, action: 'close', reason: `${mark === 'working' ? 'stuck working' : mark === 'done' ? 'done' : blankOnly ? 'blank' : 'idle'} for ${fmtAge(row.idleMs)} (limit ${fmtAge(row.ttlMs)})` });
    } else {
      keep(`idle ${fmtAge(row.idleMs)} < ${fmtAge(row.ttlMs)}`);
    }
  }
  return out;
}

// ------------------------------------------------------------------ runtime (service worker only)
const CFG_KEY = 'ccb.janitor.cfg';
const USE_KEY = 'ccb.janitor.use';
const LOG_KEY = 'ccb.janitor.log';
const LOG_MAX = 50;
const ALARM = 'ccb-janitor';

export function createJanitor(chrome, { now = () => Date.now() } = {}) {
  let use = null;            // groupId -> last tool call (ms)
  let useDirty = false;
  let flushTimer = null;
  let busy = false;

  const store = {
    get: async (k) => (await chrome.storage.local.get(k))[k],
    set: (k, v) => chrome.storage.local.set({ [k]: v }),
  };

  async function config() {
    const saved = (await store.get(CFG_KEY)) || {};
    return { ...DEFAULTS, ...saved, names: saved.names || DEFAULTS.names, prefixes: saved.prefixes || DEFAULTS.prefixes };
  }

  async function loadUse() {
    if (use) return use;
    use = (await store.get(USE_KEY)) || {};
    return use;
  }
  function flushSoon() {
    useDirty = true;
    if (flushTimer) return;
    flushTimer = setTimeout(async () => {
      flushTimer = null;
      if (useDirty) { useDirty = false; try { await store.set(USE_KEY, use); } catch {} }
    }, 5000);
  }

  async function snapshot() {
    const [groups, tabs, windows] = await Promise.all([
      chrome.tabGroups.query({}), chrome.tabs.query({}), chrome.windows.getAll({}),
    ]);
    const byGroup = new Map();
    for (const t of tabs) {
      if (t.groupId === undefined || t.groupId < 0) continue;
      if (!byGroup.has(t.groupId)) byGroup.set(t.groupId, []);
      byGroup.get(t.groupId).push({
        id: t.id, url: t.url || t.pendingUrl || '', title: t.title || '', pinned: !!t.pinned, audible: !!t.audible,
        active: !!t.active, lastAccessed: t.lastAccessed || 0, windowId: t.windowId,
      });
    }
    return {
      groups: groups.map((g) => ({ id: g.id, title: g.title || '', windowId: g.windowId, tabs: byGroup.get(g.id) || [] })),
      visibleWindowIds: windows.filter((w) => w.state !== 'minimized').map((w) => w.id),
      tabsByWindow: tabs.reduce((m, t) => m.set(t.windowId, (m.get(t.windowId) || 0) + 1), new Map()),
    };
  }

  async function plan() {
    const [cfg, u, snap] = await Promise.all([config(), loadUse(), snapshot()]);
    // forget use records of groups that no longer exist
    const live = new Set(snap.groups.map((g) => String(g.id)));
    for (const k of Object.keys(u)) if (!live.has(k)) { delete u[k]; flushSoon(); }
    const rows = planSweep(snap.groups, { now: now(), use: u, cfg, visibleWindowIds: snap.visibleWindowIds });
    return { rows, snap, cfg };
  }

  async function closeRows(rows, snap, why) {
    const closed = [];
    const log = (await store.get(LOG_KEY)) || [];
    for (const r of rows) {
      const g = snap.groups.find((x) => x.id === r.groupId);
      if (!g) continue;
      // keep the window alive if the group is everything in it
      const inWindow = snap.tabsByWindow.get(g.windowId) || 0;
      if (inWindow > 0 && inWindow <= r.tabIds.length) {
        try { await chrome.tabs.create({ windowId: g.windowId, active: false }); } catch {}
      }
      try { await chrome.tabs.remove(r.tabIds); } catch { continue; }
      closed.push({ groupId: r.groupId, title: r.title, tabs: r.tabIds.length, reason: r.reason });
      log.unshift({ at: new Date(now()).toISOString(), why, title: r.title, reason: r.reason, urls: g.tabs.map((t) => t.url).slice(0, 8) });
    }
    if (closed.length) await store.set(LOG_KEY, log.slice(0, LOG_MAX));
    return closed;
  }

  async function sweep({ apply = false } = {}) {
    if (busy) return { busy: true };
    busy = true;
    try {
      const { rows, snap } = await plan();
      const toClose = rows.filter((r) => r.action === 'close');
      const closed = apply ? await closeRows(toClose, snap, 'sweep') : [];
      return { applied: !!apply, wouldClose: apply ? undefined : toClose.map(brief), closed: apply ? closed : undefined, kept: rows.filter((r) => r.action === 'keep').map(brief) };
    } finally { busy = false; }
  }

  const brief = (r) => ({ groupId: r.groupId, title: r.title, tabs: r.tabIds.length, idle: r.idleMs === null ? null : fmtAge(r.idleMs), reason: r.reason });

  async function tool(args = {}) {
    const action = args.action || 'list';
    if (action === 'list') {
      const { rows, snap } = await plan();
      const out = { groups: rows.map((r) => ({ ...brief(r), action: r.action })) };
      if (args.all) out.otherGroups = snap.groups.filter((g) => !isOurs(g.title, DEFAULTS)).map((g) => ({ groupId: g.id, title: g.title, tabs: g.tabs.length }));
      return out;
    }
    if (action === 'sweep') return sweep({ apply: args.apply === true });
    if (action === 'close') {
      if (typeof args.groupId !== 'number') throw new Error('close needs a numeric groupId (see list)');
      const { rows, snap } = await plan();
      const r = rows.find((x) => x.groupId === args.groupId);
      if (!r) throw new Error(`group ${args.groupId} is not one of the bridge's groups (or no longer exists); the janitor does not touch other groups`);
      return { closed: await closeRows([{ ...r, reason: 'closed by request' }], snap, 'manual') };
    }
    if (action === 'config') {
      if (args.set && typeof args.set === 'object') {
        const cur = (await store.get(CFG_KEY)) || {};
        const next = { ...cur };
        for (const k of ['enabled']) if (typeof args.set[k] === 'boolean') next[k] = args.set[k];
        for (const k of ['finishedTtlMs', 'idleTtlMs', 'workingTtlMs', 'intervalMin']) if (Number.isFinite(args.set[k]) && args.set[k] > 0) next[k] = args.set[k];
        for (const k of ['names', 'prefixes']) if (Array.isArray(args.set[k]) && args.set[k].every((x) => typeof x === 'string')) next[k] = args.set[k];
        await store.set(CFG_KEY, next);
        schedule(await config());
      }
      return { config: await config() };
    }
    if (action === 'log') return { log: ((await store.get(LOG_KEY)) || []).slice(0, Math.min(Number(args.limit) || 20, LOG_MAX)) };
    throw new Error(`unknown action ${JSON.stringify(action)}: use list, sweep, close, config or log`);
  }

  // Called for every tool call the bridge sends: remember which group it used.
  async function noteCall(toolName, args = {}, scope) {
    if (toolName === 'ccb_tab_groups') return;   // managing groups is not using them
    try {
      const u = await loadUse();
      const ids = new Set();
      const tabIds = [args.tabId, ...(Array.isArray(args.actions) ? args.actions.map((a) => a?.input?.tabId) : [])].filter((x) => typeof x === 'number');
      for (const id of tabIds) {
        try { const t = await chrome.tabs.get(id); if (t.groupId >= 0) ids.add(t.groupId); } catch {}
      }
      if (scope?.displayName) {
        for (const g of await chrome.tabGroups.query({})) if (stripMark(g.title) === scope.displayName) ids.add(g.id);
      }
      if (!ids.size) return;
      const t = now();
      for (const id of ids) u[id] = t;
      flushSoon();
    } catch {}
  }

  function schedule(cfg) {
    try {
      chrome.alarms.create(ALARM, { periodInMinutes: Math.max(1, cfg.intervalMin) });
    } catch {}
  }

  async function install() {
    schedule(await config());
    chrome.alarms.onAlarm.addListener(async (a) => {
      if (a.name !== ALARM) return;
      try { if ((await config()).enabled) await sweep({ apply: true }); } catch {}
    });
  }

  return { tool, noteCall, sweep, plan, config, install };
}

if (typeof chrome !== 'undefined' && chrome.tabGroups && chrome.alarms && typeof globalThis.ccbJanitor === 'undefined') {
  const janitor = createJanitor(chrome);
  globalThis.ccbJanitor = janitor;
  janitor.install().catch(() => {});
}
