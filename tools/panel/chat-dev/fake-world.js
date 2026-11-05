// Dev harness only. State shared by the fake Hermes client and the fake approvals module, and the
// handle you can use from the browser console or the preview tools: window.__fake.

const params = new URLSearchParams(globalThis.location ? globalThis.location.search : '');

export const world = {
  params,
  scenario: params.get('scenario') || 'default',
  speed: Number(params.get('speed')) > 0 ? Number(params.get('speed')) : 1,
  hermes: null,
  approvals: { connected: true, pending: [], allowed: [], subs: new Set(), failNext: false, calls: [] },
};
globalThis.__fake = world;

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms / world.speed));

export function approvalsSnapshot() {
  return {
    connected: world.approvals.connected,
    pending: world.approvals.pending.map((p) => ({ ...p })),
    allowed: world.approvals.allowed.map((a) => ({ ...a })),
  };
}

export function emitApprovals() {
  const snap = approvalsSnapshot();
  for (const fn of [...world.approvals.subs]) fn(snap);
}

/** Make the agent wait on a site. Resolves true when the person allows it, false on "Not now". */
export function requestSite(host, toolType = 'navigate') {
  return new Promise((resolve) => {
    world.approvals.pending.push({ host, toolType, expiresInMs: 90000, requestId: `req-${host}`, resolve });
    emitApprovals();
  });
}
