// Tab shell for the side panel. Two views share one page: Chat (chat/chat.js) and
// Browser (remote-panel.js). Nothing here knows what either view contains.
//
// Contract with the views:
//   - #browser-badge: remote-panel.js sets its text (a count) and `hidden`.
//   - document event 'ccb:show-tab' with detail 'chat' | 'browser' switches tab.
//   - document event 'ccb:tab' (detail = the tab now showing) fires after every switch.
// remote-config.json `dashboard` is null when this build has no Hermes chat; the
// Chat tab is then hidden and the Browser view is the whole panel.
const tabs = { chat: document.getElementById('tab-chat'), browser: document.getElementById('tab-browser') };
const views = { chat: document.getElementById('view-chat'), browser: document.getElementById('view-browser') };

function show(name, focus = false) {
  for (const key of Object.keys(tabs)) {
    const on = key === name;
    tabs[key].setAttribute('aria-selected', String(on));
    tabs[key].tabIndex = on ? 0 : -1;
    views[key].hidden = !on;
  }
  if (focus) tabs[name].focus();
  document.dispatchEvent(new CustomEvent('ccb:tab', { detail: name }));
}

for (const [name, button] of Object.entries(tabs)) button.addEventListener('click', () => show(name));
// Arrow keys move to the next or previous tab (wrapping), Home to the first, End to the last,
// and the tab that gets focus is the one that shows.
document.querySelector('.tabs').addEventListener('keydown', (event) => {
  if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
  if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
  const names = Object.keys(tabs).filter((name) => !tabs[name].hidden);
  if (names.length < 2) return;
  event.preventDefault();
  const here = Math.max(0, names.findIndex((name) => tabs[name] === document.activeElement));
  const next = event.key === 'Home' ? 0
    : event.key === 'End' ? names.length - 1
      : (here + (event.key === 'ArrowRight' ? 1 : -1) + names.length) % names.length;
  show(names[next], true);
});
document.addEventListener('ccb:show-tab', (event) => { if (tabs[event.detail] && !tabs[event.detail].hidden) show(event.detail); });

async function start() {
  let dashboard = null;
  try { dashboard = (await (await fetch('./remote-config.json')).json()).dashboard || null; } catch { /* panel opened outside the extension */ }
  if (!dashboard) {
    tabs.chat.hidden = true;
    views.chat.hidden = true;
    document.querySelector('.tabs').hidden = true;
    show('browser');
    return;
  }
  show('chat');
}
start();
