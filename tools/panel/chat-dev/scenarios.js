// Dev harness only. Scenario scripts for FakeHermes. Never shipped in the extension.
//
// A scenario can set: title, note, boot(hermes, world), firstMessage (typed for you by autoplay.js),
// respond(c) (what the agent does when a message arrives), seed (a saved chat opened on load).
// `c` helpers: say(text), think(ms), tool(name, verb, context, {ms, ok, result}), ask(request),
// askThenWithdraw(request, reason, ms), site(host). Request and tool shapes follow the real client.

export const LONG_REPLY = `## Hong Kong this weekend

Here is a short plan for **Saturday and Sunday**. I checked the forecast, the ferry times and two places you might like. Everything below is a *suggestion*, so change what you want.

### The forecast

| Day | Morning | Afternoon | Rain chance | Note |
|:--|:--|:--|--:|:--|
| Saturday | 26 C, cloudy | 29 C, sunny | 10% | Good for the Peak |
| Sunday | 27 C, humid | 31 C, showers | 60% | Take an umbrella |
| Monday | 25 C, clear | 28 C, clear | 20% | Back to work |

### Getting there

1. Take the **Star Ferry** from Central to Tsim Sha Tsui.
2. Walk along the promenade, then take the MTR one stop.
   - The ride is about 3 minutes.
   - Tap your Octopus card at the gate.
3. Have lunch near [Temple Street](https://www.discoverhongkong.com/eng/explore/see-and-do/temple-street.html) and see the market at night.

> Tip: the ferry costs less than the MTR and has the better view.

If you want to keep the route, here is a small script that prints it:

\`\`\`js
const stops = ['Central Pier 7', 'Tsim Sha Tsui', 'Temple Street'];
for (const [i, stop] of stops.entries()) {
  console.log(\`\${i + 1}. \${stop}\`);
}
// A very long line, to show that code scrolls sideways instead of wrapping: 0123456789 0123456789 0123456789 0123456789
\`\`\`

---

A link whose words name one site but go to another shows where it really goes: [bank.example.com](https://login.example.net/verify). The text \`<script>alert(1)</script>\` is only shown as text, and so is <b>this tag</b>.

Tell me if you would like a different plan. I can also open the booking page for you.`;

const SHORT_REPLY = `Tomorrow in Hong Kong looks **warm and mostly dry**.

- Morning: 26 C, cloudy
- Afternoon: 29 C, sunny
- Rain chance: about 10%

Take light clothes and a bottle of water. Want me to check the ferry times too?`;

const HISTORY_TOPICS = [
  ['Where can I get a good noodle lunch near Central?', 'There are three good options near Central:\n\n1. **Mak\'s Noodle** on Wellington Street.\n2. **Tsim Chai Kee**, known for fish balls.\n3. **Kau Kee** for beef brisket.\n\nAll three are open at lunch. Expect a short queue after 12:30.'],
  ['Remind me what time the ferry leaves.', 'The Star Ferry from Central Pier 7 runs every 8 to 12 minutes. The first one leaves at 6:30 and the last at 10:30.'],
  ['Can you summarise this page for me?', 'Here is a short summary:\n\n- The page explains how to renew a visitor permit.\n- You need your passport and a recent photo.\n- Processing takes about **5 working days**.'],
  ['Find a gift for my sister under 300 HKD.', 'I found a few ideas:\n\n| Item | Shop | Price |\n|:--|:--|--:|\n| Tea set | Mido Cafe gifts | 220 HKD |\n| Silk scarf | Shanghai Tang outlet | 280 HKD |\n| Notebook | Page One | 150 HKD |'],
  ['Thanks, that helps.', 'You are welcome. Tell me if you want me to book anything.'],
];

export function longHistory(count = 84) {
  const messages = [];
  let at = Date.now() - 3 * 86400e3;
  for (let i = 0; i < count; i++) {
    const [q, a] = HISTORY_TOPICS[i % HISTORY_TOPICS.length];
    at += 3.7 * 60e3;
    messages.push({ role: 'user', text: `${q} (${i + 1})`, at });
    if (i % 3 === 1) messages.push({ role: 'tool', toolName: 'web_search', text: `Searching the web: ${q.slice(0, 40)}`, at: at + 1000 });
    messages.push({ role: 'assistant', text: a, at: at + 4000 });
  }
  return messages;
}

const HOSTILE_HISTORY = [
  { role: 'user', text: 'Show me odd formatting.' },
  { role: 'assistant', text: [
    '<script>alert("script ran")</script>',
    '<img src=x onerror="alert(1)">',
    '[click me](javascript:alert(1)) and [data](data:text/html;base64,PHNjcmlwdD4=)',
    '[paypal.com](https://paypal.com@evil.example/login) and [safe](https://example.com/page)',
    '![pixel](https://evil.example/pixel.gif)',
    '```html\n<script>alert(2)</script>\n```',
    '**bold <iframe src="https://evil.example"></iframe>** and `code <b>`',
  ].join('\n\n') },
];

export const SCENARIOS = {
  default: {
    title: 'Ready, empty',
    note: 'Ready with a few older chats. Type a message and the agent streams a reply.',
    respond: async (c) => { await c.think(500); await c.say(SHORT_REPLY); },
  },
  'signed-out': {
    title: 'Signed out',
    note: 'Press Sign in to Hermes. It takes about two seconds, then connects.',
    boot: (h) => { h.signedIn = false; },
    respond: async (c) => { await c.say(SHORT_REPLY); },
  },
  'signing-in': { title: 'Signing in', note: 'Stays on the signing-in screen.', boot: (h) => { h.freeze = 'signing-in'; } },
  connecting: { title: 'Connecting', note: 'Stays on the connecting screen.', boot: (h) => { h.freeze = 'connecting'; } },
  streaming: {
    title: 'Streaming reply',
    note: 'A message is typed for you. The reply streams in word by word.',
    firstMessage: "What's the weather in Hong Kong tomorrow?",
    respond: async (c) => { await c.think(900); await c.say(SHORT_REPLY); },
  },
  'long-reply': {
    title: 'Long reply, code and table',
    note: 'A long answer with a table, a numbered list, code and a quote. Scroll up while it streams.',
    firstMessage: 'Plan my weekend in Hong Kong.',
    respond: async (c) => { await c.think(600); await c.say(LONG_REPLY, { speed: 2 }); },
  },
  tools: {
    title: 'Tool activity',
    note: 'One reply with text on both sides of the steps, as the real client sends it. Open a line to read more.',
    firstMessage: 'Find me the ferry times and check the weather.',
    respond: async (c) => {
      await c.say("I'll look that up now.");
      await c.tool('web_search', 'Searching the web', 'Star Ferry Central to Tsim Sha Tsui timetable 2026', { ms: 1400, result: '6 results' });
      await c.tool('browser_navigate', 'Using the browser', 'https://www.starferry.com.hk/en/timetable', { ms: 1700 });
      await c.tool('read_page', 'Using the browser', 'Reading the timetable table on the page, including the first and last sailing for each weekday, public holiday and Sunday service', { ms: 1200, result: 'Read 3 tables' });
      await c.tool('read_file', 'Reading a file', 'notes/trip.txt', { ms: 900, ok: false });
      await c.tool('terminal', 'Running a command', '', { ms: 1000 });
      await c.say(SHORT_REPLY);
    },
  },
  request: {
    title: 'Agent asks (choices)',
    note: 'An approval like the real one: plain words, the exact command under Details, four choices. Then a question with choices.',
    firstMessage: 'Clean up my old downloads folder.',
    respond: async (c) => {
      await c.say('I found about 4 GB of old files in your Downloads folder.');
      const choice = await c.ask({
        kind: 'approval', title: 'Your agent wants to do something',
        body: 'It wants to run a command on its own computer.',
        detail: 'find ~/Downloads/old-tmp -type f -mtime +90 -print -delete\n# 212 files, about 4 GB',
        choices: [
          // exactly what the real client offers: never "always", and "Don't allow" is not styled as risky
          { value: 'once', label: 'Allow once' }, { value: 'session', label: 'Allow for this chat' }, { value: 'deny', label: "Don't allow" },
        ],
      });
      if (choice === 'deny') { await c.say('Okay, I left everything as it was.'); return; }
      await c.tool('terminal', 'Running a command', 'find ~/Downloads/old-tmp -type f -mtime +90 -delete', { ms: 1300 });
      const keep = await c.ask({
        kind: 'clarify', title: 'Your agent has a question', body: 'Do you want me to keep a list of what I deleted?',
        choices: [{ value: 'Yes', label: 'Yes' }, { value: 'No', label: 'No' }],
      });
      await c.say(keep === 'Yes' ? 'Done. I saved the list in your notes.' : 'Done. I did not keep a list.');
    },
  },
  'request-gone': {
    title: 'Question taken down',
    note: 'The first question is answered somewhere else, the second is withdrawn by the agent. Both cards close with their own words.',
    firstMessage: 'Order me a new phone charger.',
    respond: async (c) => {
      await c.say('Let me check the shops.');
      await c.askThenWithdraw({ kind: 'approval', title: 'Your agent wants to do something', body: 'It wants to open a shopping site for you.', choices: [{ value: 'once', label: 'Allow once' }, { value: 'deny', label: "Don't allow" }] }, 'answered');
      await c.askThenWithdraw({ kind: 'clarify', title: 'Your agent has a question', body: 'Which colour do you want?', choices: [{ value: 'Black', label: 'Black' }, { value: 'White', label: 'White' }] }, 'cancelled');
      await c.say('I will go with black.');
    },
  },
  'request-text': {
    title: 'Agent asks (typed answer)',
    note: 'A typed answer, then a private one and a password (masked, may be left blank for the password).',
    firstMessage: 'Book a table for dinner.',
    respond: async (c) => {
      await c.say('Happy to help.');
      const name = await c.ask({ kind: 'clarify', title: 'Your agent has a question', body: 'What name should the booking be under?', choices: [] });
      await c.say(`Booking under **${name}**.`);
      await c.ask({ kind: 'secret', title: 'Your agent needs a secret key', body: 'The restaurant sent a 6 digit code to your phone.', choices: [], masked: true });
      await c.ask({ kind: 'sudo', title: 'Your agent needs a password', body: 'It is asking for the password of the computer it runs on. If you do not know it, leave this blank.', choices: [], masked: true });
      await c.say('Thanks. Your table is booked for 7:30.');
    },
  },
  approval: {
    title: 'Site approval card',
    note: 'The agent tries to open a site and waits. Use the card in the thread: Allow, Allow for 1 hour or Not now.',
    firstMessage: 'Open the BBC news page.',
    respond: async (c) => {
      await c.say("I'll open that page for you.");
      const ok = await c.site('www.bbc.com', 'navigate');
      if (ok) await c.say('The page is open. The top story is about the weather.');
      else await c.say("Understood. I won't open that page.");
    },
  },
  'approval-risky': {
    title: 'Site approval (risky)',
    note: 'A request that reads page contents: its plain explanation comes first and there is no "Always allow". A second site asks to open a page normally.',
    firstMessage: 'Read my bank page for me.',
    respond: async (c) => {
      await c.say("I'll read that page.");
      const risky = await c.site('bank.example.com', 'read_page_content');
      const plain = risky ? await c.site('news.example.org', 'navigate') : false;
      await c.say(risky ? (plain ? 'Done. I read both pages.' : 'I read the first page.') : "Understood. I won't read that page.");
    },
  },
  error: {
    title: 'Cannot connect',
    note: 'The first connection fails. Try again works.',
    boot: (h) => { h.failConnects = 1; },
    respond: async (c) => { await c.say(SHORT_REPLY); },
  },
  reconnecting: {
    title: 'Reconnecting',
    note: 'The connection drops after 4 seconds and comes back 7 seconds later. The thread stays on screen and what happened meanwhile arrives by itself (replayed).',
    seed: 'reconnecting',
    boot: (h) => { h.dropAfter = { at: 4000, for: 7000 }; },
    respond: async (c) => { await c.say(SHORT_REPLY); },
  },
  resync: {
    title: 'Resync',
    note: 'After 4 seconds the client says it could not catch up. The view reopens the chat and redraws it.',
    seed: 'reconnecting',
    boot: (h) => { h.resyncAfter = 4000; },
    respond: async (c) => { await c.say(SHORT_REPLY); },
  },
  history: {
    title: 'Long history',
    note: 'Opens the last chat: about 130 messages and tool lines.',
    seed: 'history',
  },
  midturn: {
    title: 'Resume mid-turn',
    note: 'The last chat is reopened while the agent is still answering (running and partial come back). The reply carries on in the same bubble.',
    seed: 'midturn',
    boot: (h) => { h.midturn = true; },
    respond: async (c) => { await c.say(SHORT_REPLY); },
  },
  'send-fail': {
    title: 'Message fails to send',
    note: 'The first send fails. Your words come back into the box.',
    boot: (h) => { h.failSubmits = 1; },
    respond: async (c) => { await c.say(SHORT_REPLY); },
  },
  'sessions-error': {
    title: 'Chat list fails',
    note: 'Open Chats: the first load fails, Try again works.',
    boot: (h) => { h.failLists = 1; },
    respond: async (c) => { await c.say(SHORT_REPLY); },
  },
  hostile: {
    title: 'Hostile Markdown',
    note: 'A saved chat full of script tags and bad links. Nothing may run or link out.',
    seed: 'hostile',
  },
};

export const SEEDS = {
  history: () => ({ title: 'Weekend in Hong Kong', messages: longHistory() }),
  hostile: () => ({ title: 'Odd formatting', messages: HOSTILE_HISTORY }),
  reconnecting: () => ({
    title: 'Ferry times',
    messages: [
      { role: 'user', text: 'When does the ferry leave?' },
      { role: 'tool', toolName: 'web_search', text: 'Searching the web: Star Ferry timetable' },
      { role: 'assistant', text: 'The Star Ferry leaves **every 8 to 12 minutes** from Central Pier 7.' },
    ],
  }),
  midturn: () => ({
    title: 'Weather question',
    messages: [
      { role: 'user', text: "What's the weather in Hong Kong tomorrow?" },
      { role: 'tool', toolName: 'web_search', text: 'Searching the web: weather Hong Kong tomorrow' },
      { role: 'assistant', text: 'Tomorrow in Hong Kong looks **warm and mostly dry**.\n\n- Morning: 26 C, cloudy' },
    ],
  }),
};

export const OLDER_CHATS = [
  { title: 'Flights to Tokyo in March', hours: 5, preview: 'The cheapest direct flight is on Tuesday...' },
  { title: 'Gift ideas for my sister', hours: 29, preview: 'I found a few ideas: a tea set, a silk scarf...' },
  { title: '', hours: 24 * 9, preview: 'Can you summarise this page for me?' },
  { title: 'Renewing a visitor permit', hours: 24 * 30, preview: 'You need your passport and a recent photo.' },
];

export { SHORT_REPLY };
