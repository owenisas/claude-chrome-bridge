// Dev harness only. Types the scenario's first message for you, through the real message box and
// Send button, once the chat is ready and empty. Add ?autoplay=0 to turn it off.
import { world } from '/chat-dev/fake-world.js';
import { SCENARIOS } from '/chat-dev/scenarios.js';

const message = (SCENARIOS[world.scenario] || {}).firstMessage;
if (message && world.params.get('autoplay') !== '0') {
  const timer = setInterval(() => {
    const input = document.getElementById('chat-input');
    if (!input || input.disabled || !input.form) return;
    clearInterval(timer);
    setTimeout(() => {
      if (document.querySelector('#view-chat .msg, #view-chat .tool')) return;   // an older chat was reopened
      input.value = message;
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.form.requestSubmit();
    }, 1600);
  }, 150);
}
