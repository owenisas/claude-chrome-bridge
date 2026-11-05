import test from 'node:test';
import assert from 'node:assert/strict';
import {
  profileTitle, connectionLabel, isLive, placeholderFor, noteForSubmit, friendlyError,
  toolLabel, toolStatusWords, toolParts, startedLabel, clip, plainText, sessionTitle,
} from '../../chat/chat-format.js';

test('the header names the person, with a plain fallback', () => {
  assert.equal(profileTitle('mei'), "Mei's agent");
  assert.equal(profileTitle('patrick'), "Patrick's agent");
  assert.equal(profileTitle(''), 'Your agent');
  assert.equal(profileTitle(undefined), 'Your agent');
});

test('every connection state has a plain label and only two states show the chat', () => {
  for (const state of ['signed-out', 'signing-in', 'connecting', 'ready', 'reconnecting', 'error']) {
    assert.ok(connectionLabel(state));
    assert.ok(placeholderFor(state));
  }
  assert.equal(connectionLabel('something-new'), 'Not connected');
  assert.deepEqual(['signed-out', 'signing-in', 'connecting', 'ready', 'reconnecting', 'error'].filter(isLive), ['ready', 'reconnecting']);
});

test('visible words avoid jargon', () => {
  const words = [
    ...['signed-out', 'signing-in', 'connecting', 'ready', 'reconnecting', 'error'].flatMap((s) => [connectionLabel(s), placeholderFor(s)]),
    ...['queued', 'steered', 'redirected'].map(noteForSubmit),
  ].join(' ');
  assert.doesNotMatch(words, /token|websocket|rpc|session id|model/i);
});

test('notes for messages sent while the agent is busy', () => {
  assert.equal(noteForSubmit('streaming'), '');
  assert.ok(noteForSubmit('queued'));
  assert.ok(noteForSubmit('steered'));
  assert.ok(noteForSubmit('redirected'));
});

test('friendlyError keeps plain sentences and hides raw errors', () => {
  assert.equal(friendlyError(new Error('Your agent is offline.')), 'Your agent is offline.');
  assert.equal(friendlyError(new TypeError('Failed to fetch'), 'Try again.'), 'Try again.');
  assert.equal(friendlyError(null, 'Fallback.'), 'Fallback.');
  assert.equal(friendlyError(new Error('  ')), 'Something went wrong. Try again.');
});

test('tool names become plain labels', () => {
  assert.equal(toolLabel('web_search'), 'Searching');
  assert.equal(toolLabel('browser_navigate'), 'Using your browser');
  assert.equal(toolLabel('mcp_claude_browser_read_page'), 'Using your browser');
  assert.equal(toolLabel('terminal'), 'Running a command');
  assert.equal(toolLabel('write_file'), 'Editing a file');
  assert.equal(toolLabel('read_file'), 'Reading files');
  assert.equal(toolLabel('weather_lookup'), 'Weather lookup');
  assert.equal(toolLabel(''), 'Working');
  assert.equal(toolStatusWords('running'), 'working');
  assert.equal(toolStatusWords('failed'), "didn't work");
  assert.equal(toolStatusWords('done'), 'done');
});

test('chats are labelled with when they were started, not when they were last used', () => {
  const now = Date.UTC(2026, 10, 5, 12, 0, 0);
  const at = (d, h, m) => Date.UTC(2026, 10, d, h, m);
  const opt = { locale: 'en-US', timeZone: 'UTC' };
  assert.equal(startedLabel(at(5, 6, 40), now, opt), 'Started 6:40 AM');
  assert.equal(startedLabel(at(5, 14, 5), at(5, 15, 0), opt), 'Started 2:05 PM');
  assert.equal(startedLabel(at(4, 23, 50), now, opt), 'Started yesterday');
  assert.equal(startedLabel(at(3, 9, 0), now, { locale: 'en-GB', timeZone: 'UTC' }), 'Started 3 Nov');
  assert.equal(startedLabel(Date.UTC(2026, 9, 27, 9, 0), now, { locale: 'en-GB', timeZone: 'UTC' }), 'Started 27 Oct');
  assert.equal(startedLabel(0, now), '');
  assert.equal(startedLabel('x', now), '');
});

test('tool lines use the phrase the client wrote and only open when there is more to read', () => {
  assert.deepEqual(toolParts({ summary: 'Searching the web: cat videos', done: 'Searching the web done', status: 'done', name: 'web_search' }),
    { label: 'Searching the web', detail: 'cat videos', more: '' });
  const withResult = toolParts({ summary: 'Searching the web: cat videos', done: '6 results', status: 'done', name: 'web_search' });
  assert.equal(withResult.more, 'Searching the web: cat videos\n6 results');
  const failed = toolParts({ summary: 'Reading a file: notes/trip.txt', done: 'That step did not work.', status: 'failed', name: 'read_file' });
  assert.equal(failed.detail, 'That step did not work.');
  assert.ok(failed.more.includes('notes/trip.txt'));
  const long = toolParts({ summary: `Using the browser: ${'x'.repeat(60)}`, done: 'Using the browser done', status: 'done', name: 'x' });
  assert.ok(long.more.length > 60, 'a long detail can be opened to be read in full');
  assert.deepEqual(toolParts({ summary: '', done: '', status: 'running', name: 'terminal' }), { label: 'Running a command', detail: '', more: '' });
  assert.deepEqual(toolParts({ summary: 'Using the browser', done: 'Using the browser done', status: 'done', name: 'b' }), { label: 'Using the browser', detail: '', more: '' });
  assert.equal(toolParts(null).label, 'Working');
});

test('clip cuts at a word and adds an ellipsis', () => {
  assert.equal(clip('short', 20), 'short');
  assert.equal(clip('one two three four five six', 14), 'one two three…');
  assert.equal(clip('a'.repeat(50), 10), `${'a'.repeat(10)}…`);
  assert.equal(clip(null, 5), '');
});

test('plainText takes the marks out for announcements and previews', () => {
  assert.equal(plainText('# Title\n\n- **bold** and `code` and [a link](https://x.example)'), 'Title bold and code and a link');
  assert.equal(plainText('```js\nlet a = 1;\n```'), 'js let a = 1;'.replace('js ', ''));
});

test('a chat in the list always has a readable title', () => {
  assert.equal(sessionTitle({ title: 'Flights to Tokyo' }), 'Flights to Tokyo');
  assert.equal(sessionTitle({ title: '', preview: '**Hello** there' }), 'Hello there');
  assert.equal(sessionTitle({}), 'Untitled chat');
  assert.equal(sessionTitle(null), 'Untitled chat');
});
