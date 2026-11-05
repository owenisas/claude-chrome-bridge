// Dev harness only. Stands in for ../approvals.js (served at that URL by serve.mjs).
// Same API as CONTRACT.md: watchApprovals, allowSite, refuseSite.
import { world, sleep, approvalsSnapshot, emitApprovals } from '/chat-dev/fake-world.js';

// The words and the risk rule are the real ones (approvals.js is served under this alias).
export { wantsText, isRiskyTool, scopeText, waitingHosts } from '/chat-dev/approvals-real.js';

export function watchApprovals(callback) {
  world.approvals.subs.add(callback);
  callback(approvalsSnapshot());
  const timer = setInterval(() => callback(approvalsSnapshot()), 5000);
  return () => { clearInterval(timer); world.approvals.subs.delete(callback); };
}

function settle(host, allowed) {
  const keep = [];
  for (const p of world.approvals.pending) {
    if (p.host === host) p.resolve(allowed); else keep.push(p);
  }
  world.approvals.pending = keep;
}

async function maybeFail() {
  await sleep(250);
  if (world.approvals.failNext) {
    world.approvals.failNext = false;
    throw new Error('Your browser is not connected. Open the Browser tab and connect it, then try again.');
  }
}

export async function allowSite(host, options = {}) {
  world.approvals.calls.push(['allow', host, options]);
  await maybeFail();
  world.approvals.allowed.push({ host, until: options.minutes ? Date.now() + options.minutes * 60000 : null });
  settle(host, true);
  emitApprovals();
}

export async function refuseSite(host) {
  world.approvals.calls.push(['refuse', host]);
  await maybeFail();
  settle(host, false);
  emitApprovals();
}
