// Dev harness only. The scenario launcher page.
import { SCENARIOS } from '/chat-dev/scenarios.js';

const frame = document.getElementById('panel');
const note = document.getElementById('note');
const params = new URLSearchParams(location.search);
let current = params.get('scenario') || 'streaming';
let width = Number(params.get('width')) || 360;

const real = params.get('real');   // ?real=1: the real client against tools/hermes-mock (serve.mjs --mock)
if (real) document.getElementById('scenarios').hidden = true;

function load(fresh = false) {
  if (real) {
    frame.src = 'real.html';
    note.textContent = 'The real hermes-client.js talking to tools/hermes-mock. Sign in as test-user / test-password. Try: "search", "approve", "clarify", "secret", "slow", "fail".';
    return;
  }
  const query = new URLSearchParams({ scenario: current });
  if (fresh) query.set('fresh', '1');
  frame.src = `panel.html?${query}`;
  note.textContent = SCENARIOS[current].note || '';
  for (const link of document.querySelectorAll('#scenarios a')) link.setAttribute('aria-current', String(link.dataset.name === current));
}

function resize() {
  frame.style.width = `${width}px`;
  for (const b of document.querySelectorAll('#widths button')) b.setAttribute('aria-pressed', String(Number(b.dataset.width) === width));
}

for (const [name, scenario] of Object.entries(SCENARIOS)) {
  const link = document.createElement('a');
  link.href = `?scenario=${name}`;
  link.dataset.name = name;
  link.textContent = scenario.title;
  link.addEventListener('click', (event) => { event.preventDefault(); current = name; load(); });
  document.getElementById('scenarios').appendChild(link);
}
for (const w of [320, 360, 480]) {
  const b = document.createElement('button');
  b.type = 'button';
  b.dataset.width = String(w);
  b.textContent = `${w} px`;
  b.addEventListener('click', () => { width = w; resize(); });
  document.getElementById('widths').appendChild(b);
}
document.getElementById('replay').addEventListener('click', () => load());
document.getElementById('fresh').addEventListener('click', () => load(true));
resize();
load();
