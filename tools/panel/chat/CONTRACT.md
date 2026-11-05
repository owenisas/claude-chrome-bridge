# Chat view contract

The side panel has two views (see `../panel-tabs.js`). The **Chat** view talks to the guest's own
Hermes dashboard (`remote-config.json` → `dashboard`, e.g. `http://owenisas-NucBox-EVO-X2.local:9121`).
Three modules cooperate. Each side codes to this file, so change it additively and say so in your report.

| Module | Owner | Role |
|---|---|---|
| `hermes-client.js` (+ helpers beside it) | protocol agent | Sign-in, WebSocket, JSON-RPC. Knows the Hermes wire protocol. Exposes only the API below. |
| `chat.js`, `chat.css`, `chat-*.js`, `markdown.js` | UI agent | Renders the thread. Never touches the wire protocol. |
| `../approvals.js` | approvals agent | Talks to the bridge (not Hermes) about site approvals. Used by both the Browser view and an inline card in the Chat view. |

Everything under `tools/panel/chat/` is copied into the extension by `apply-patches.py`. It must be
plain browser ES modules: no bundler, no npm packages, no inline scripts, no `eval`, no remote code.
Dev-only files live elsewhere (`tools/panel/chat-dev/`).

## `hermes-client.js`

```js
import { createHermesClient } from './hermes-client.js';
const hermes = createHermesClient({ dashboard, /* optional test doubles: */ fetch, WebSocket, tabs, storage, now });
```

`hermes` is an `EventTarget`.

### State

`hermes.state` is one of `signed-out`, `signing-in`, `connecting`, `ready`, `reconnecting`, `error`.
`hermes.error` is a plain sentence for a non-technical person, or `''`.

### Events (`addEventListener(name, (e) => e.detail)`)

* `state` → `{ state, error }` on every change.
* `chat` → a **normalized** event. The client maps the real gateway events onto these:
  * `{ type: 'message.start',    sessionId, messageId }`
  * `{ type: 'message.delta',    sessionId, messageId, text }`  (text to append)
  * `{ type: 'message.complete', sessionId, messageId, text }`  (final full text)
  * `{ type: 'tool.start',       sessionId, toolId, name, summary }`
  * `{ type: 'tool.complete',    sessionId, toolId, name, ok, summary }`
  * `{ type: 'status',           sessionId, busy, text }`  (`busy` false when the turn is over)
  * `{ type: 'error',            sessionId, message }`
* `request` → `{ id, kind, title, body, choices }` — the agent is asking the person something
  (`kind`: `approval` | `clarify` | `secret` | `sudo`). `choices` is `[{ value, label, danger? }]`, or
  `[]` for free text. The UI must answer with `hermes.answer(id, value)`. The client answers a
  request nobody answered with a refusal when the turn ends or the socket drops.

### Methods (all async; failures reject with an `Error` whose `message` is plain language)

* `signIn()` — sends the person to the real Hermes login page in a browser tab and resolves when
  they are signed in. The extension never sees or stores the password. Rejects if they close the tab.
* `signOut()`, `connect()`, `disconnect()`, `dispose()`.
* `listSessions({ limit = 30 })` → `[{ id, title, updatedAt /* ms */, preview }]`, newest first. `id` is the stored id.
* `createSession()` → `{ sessionId, storedId }`.
* `resumeSession(storedId)` → `{ sessionId, storedId, messages }` where each message is
  `{ role: 'user' | 'assistant' | 'tool', text, toolName?, at? }`, oldest first.
* `submit(sessionId, text)` → `'streaming' | 'queued' | 'steered' | 'redirected'`.
* `interrupt(sessionId)`.
* `answer(requestId, value)`.

The client reconnects by itself (backoff, then `reconnecting`), replays missed events after a drop,
and refreshes credentials before they expire. After a reconnect the UI should call
`resumeSession` again only if it sees `state` return to `ready` after `reconnecting`.

### Additions made by the client (all additive, added by the protocol agent)

Nothing above was renamed or removed. What the client actually does, and extras the UI may use or ignore:

* **Construction.** `createHermesClient({ dashboard, fetch, WebSocket, tabs, storage, now, timers, random, log, ...tuning })`.
  `dashboard` must be an `http(s)` origin (a path is dropped, credentials in it throw a `TypeError`); `hermes.dashboard` returns it.
  Doubles: `fetch`; `WebSocket` (constructor `(url, protocols)`); `tabs` = `{ create({url, active}) → {id}, remove(id),
  onRemoved, onNavigate }` where both events have `addListener/removeListener` and `onNavigate` calls `(tabId, url)`;
  `storage` = `{ local, session }` with promise based `get/set/remove` (defaults come from `chrome.*`;
  `chromeTabsAdapter()` in `hermes-auth.js` builds `tabs` from `chrome.tabs` + `chrome.webNavigation`). Tuning
  (all optional, ms): `heartbeatIntervalMs` 15000, `heartbeatDeadlineMs` 45000, `connectTimeoutMs` 15000,
  `requestTimeoutMs` 120000, `replayTimeoutMs` 10000, `backoffBaseMs` 300, `backoffCapMs` 15000, `signInTimeoutMs` 600000.
  The client never calls `console.*`; `log(message)` receives short, credential-free strings.
* **States in practice.** `signed-out` with `error: ''` means "show a Sign in button" (also what `disconnect()` and
  `signOut()` leave behind). `signed-out` with an error means the sign-in ran out or was cancelled. `error` is
  "cannot reach your agent" (never connected yet): the client keeps retrying quietly and goes to `ready` by itself.
  `reconnecting` is the same after a working connection dropped. `error` with the "can't talk to it yet" sentence
  is permanent (the dashboard speaks a newer dialect, see Wire notes 1) and is not retried. `signIn()` resolves as
  soon as the person is signed in and then connects by itself (`connect()` stays idempotent), so the UI may call
  either. `signIn()` while already signed in resolves at once without opening a tab.
* **One id per chat.** `sessionId` is the first runtime id the gateway gave this chat in this client's lifetime and
  stays the same afterwards, even if the gateway let go of the live chat and the client resumed it under a new
  runtime id. `createSession()` and `resumeSession()` of the same `storedId` give the same `sessionId`.
* **Message ids** are made up by the client (`<runtimeId>-m<n>`, one per turn): the gateway sends none.
* **Extra fields.** `request` also carries `sessionId`, `detail` (for approvals the exact command, for the "Details"
  fold), `masked: true` (sudo/secret: use a password field, never echo, never store) and `replayed: true` when the
  gateway listed it again after a reconnect. A `clarify` with several questions arrives as one `request` per
  question (ids `srq-…#q1`, `srq-…#q2`); the answers go back together once every question has been answered.
  `error` chat events may carry `detail` (support text, not for display by default). Any `chat` event that came
  out of the replay after a drop carries `replayed: true`.
* **`requestdone`** → `{ id, reason }`. Take the card down. `reason`: `answered`, `cancelled` (the agent or an
  interrupt withdrew it, or the turn ended), `refused` (the client answered "no" for you while closing),
  `lost` (the connection dropped; nothing can be answered over a dead socket; if the gateway still waits it lists
  the question again after reconnecting and a fresh `request` with the same `id` and `replayed: true` follows).
* **`chat` → `{ type: 'resync', sessionId }`.** The client could not fully catch up (the gateway restarted, let go
  of the live chat, or its replay buffer overflowed). Call `resumeSession(storedId)` and re-render from it.
* **`resumeSession`** also returns `running` (a turn is still going) and `partial` (assistant text so far when it is).
  After a plain drop the client has already replayed the missed events before `state` returns to `ready`
  (flagged `replayed: true`), so `resumeSession` after `reconnecting` is an optional refresh, required only after `resync`.
* **Answers.** `answer(id, value)`: for `approval` the value must be one of the offered `choices[].value`; anything
  else is treated as `deny` (never as a yes). Answering twice, or after `requestdone`, rejects with a plain sentence.
  On `signOut()`, `disconnect()` and `dispose()` every question still open is answered with a refusal first
  (`deny`; for clarify "skip all"; empty value for sudo/secret). Requests the panel cannot show (window-owned
  `preview.*`, `terminal.read`, `window.read`, `tour`, and the setup/theme/vault kinds) are never shown: the client
  declines or refuses them on the wire at once so the agent is not left waiting.
* **Failures** are `HermesError` (exported) with a plain `message`, a `kind` (`network`, `signed-out`,
  `signed-out-expired`, `cancelled`, `timeout`, `not-connected`, `gone`, `rpc`, `unsupported`, `disposed`, `generic`),
  and for support only `code` (gateway error code) and `detail`. A `submit` on a chat the gateway let go of is
  resumed and retried inside the client; the UI sees nothing.
* **Credentials.** In the default (cookie) method the extension holds none; in the fallback (token) method they
  live only in `storage.session`. `storage.local` only ever receives the non-secret `ccb.hermes.authMode`.

## `../approvals.js` (bridge, not Hermes)

```js
import { watchApprovals, allowSite, refuseSite } from '../approvals.js';
const stop = watchApprovals(({ connected, pending, allowed }) => { ... });
await allowSite('example.com');                 // allow for good
await allowSite('example.com', { minutes: 60 });// allow for an hour
await refuseSite('example.com');                // "Not now"
```

`pending` is `[{ host, toolType, expiresInMs, requestId }]` (the agent's call is waiting on the person).
`allowed` is `[{ host, until /* ms epoch, or null for permanent */ }]`. `connected` is false when the
bridge cannot be reached or the browser is not paired. The callback fires at least every 5 s while
watching and straight after `allowSite` / `refuseSite`.

## Copy and tone

The person is non-technical. Short plain sentences. Say "your agent", not "the model". No jargon:
no "token", "WebSocket", "RPC", "session id" in anything visible. Errors say what happened and what
to do next.

## Wire notes

Last updated: 2026-11-05. Facts about the Hermes dashboard's chat protocol, each with a pointer into the Hermes source
(MIT licence, Nous Research; read-only from EVO's `/home/mei/.hermes/hermes-agent`, release 2026.9.24, commit `bf0203a794`).
Paths are relative to the checkout root; `ws.py` is `tui_gateway/ws.py`, `routes.py` is `hermes_cli/dashboard_auth/routes.py`,
`ts/` is `apps/shared/src/`. No secrets here. A copy of the files read is in `tmp/protocol/src/` (scratch).

### 1. Which dialect the guests' dashboards speak

* EVO runs each guest's dashboard as a standalone process: `hermes dashboard --host 0.0.0.0 --port 9121 --no-open --skip-build`
  (Mei; Patrick 9122), separate from `gateway run --replace` (seen with `ps`, argument lists only). A non-loopback bind
  turns the auth gate on: `hermes_cli/web_server_boundary.py:106-113`.
* The gateway has two dialects. A standalone dashboard has no `session_authority` and serves the **legacy** one through
  `tui_gateway/server.py::dispatch` (`hermes_cli/web_routers/chat_ws.py:716-724`, `gateway/run_api.py:70` sets the authority
  only for the gateway-hosted listener). The canonical dialect (`x-canonical-methods` in `ts/gateway-contract.openrpc.json`)
  differs: `session.interrupt` needs an `execution_generation`, approvals arrive as `approval.request` events. It announces
  itself as `session_authority: true` in `gateway.ready` (`ws.py:548-554`). **This client speaks the legacy dialect only and
  refuses the canonical one in plain words.** Everything below is the legacy dialect.
* The contract for every method, server request and event is `ts/gateway-contract.openrpc.json` (generated from
  `tui_gateway/contracts`, `ts/gateway-contract.generated.ts`). Methods: `methods`; server requests: `x-server-requests`;
  events: `x-notifications`.

### 2. Login and credentials

* `POST /auth/password-login` `{provider, username, password, next}` → `{ok, next}` + cookies; wrong credentials 401,
  unknown provider 404, 10 tries a minute per IP then 429 (`routes.py:386-387, 447-493`). Provider id is `basic`
  (`plugins/dashboard_auth/basic/__init__.py:117`); the login page is `GET /login` (`routes.py:195-200`) and its form
  script posts that JSON and then navigates to `next` (`hermes_cli/dashboard_auth/login_page.py:401-446`).
* Cookies `hermes_session_at` (access), `hermes_session_rt` (refresh), `hermes_session_provider`: **HttpOnly,
  `SameSite=Lax`, `Path=/`, `Secure` only when the request was https**, bare names over plain http (`__Host-`/`__Secure-`
  prefixes over https): `dashboard_auth/cookies.py:27-31, 47-63`. Access token 12 h, refresh token 30 days
  (`basic/__init__.py:30-33`, `cookies.py:38`). Tokens are HMAC-signed and stateless; a dashboard restart without a
  configured secret invalidates them (`basic/__init__.py:191-210`).
* Non-public routes accept `Authorization: Bearer <access token>` (`dashboard_auth/middleware.py:171-184`) or the cookies;
  with only the refresh cookie the gate refreshes and re-sets the cookies on the same response (`middleware.py:186-211`).
  A 401 on `/api/*` is JSON `{error: 'unauthenticated' | 'session_expired', detail, reason, login_url}`
  (`middleware.py:72-87`): `session_expired` means "was signed in, ran out".
* `GET /api/auth/me` returns the session (`routes.py:524-553`): the cheap "am I signed in" probe.
* Native flow (RFC 8252): `GET /auth/native/authorize?code_challenge&code_challenge_method=S256&redirect_uri&state` (S256
  only; `redirect_uri` must be `http://127.0.0.1:<port>/…` or `[::1]`, `localhost`, https and userinfo refused;
  `routes.py:242-276, 289-335`) → 302 `/login` with a `hermes_session_pkce` cookie → after the password login the JSON
  `next` is `redirect_uri?code=…&state=…` and **no session cookies are set** (`routes.py:119-133, 486-493`). Then
  `POST /auth/native/token {code, code_verifier}` → `{access_token, refresh_token, token_type, expires_at, provider, user_id}`;
  the code is single use, burns on a wrong verifier, lives 120 s (`routes.py:574-586`, `native_flow.py:28-33, 145-158`).
  `POST /auth/native/refresh {refresh_token, provider}` rotates; 401 `{error: 'session_expired'}` when dead
  (`routes.py:594-617`).

### 3. The ticket and the handshake

* `POST /api/auth/ws-ticket` (needs a session) → `{ticket, ttl_seconds: 30}`; single use, 30 s
  (`routes.py:556-564`, `dashboard_auth/ws_tickets.py:20-64`).
* `/api/ws` credential, gated mode (`hermes_cli/web_server_chat.py:200-340`): the ticket in the `Sec-WebSocket-Protocol`
  list as `hermes-gateway-v1, hermes-gateway-ticket.<ticket>` (exactly one ticket entry and the stable protocol both
  present; `web_server_boundary.py:151-166`), or `?ticket=`, or `?token=<access token>`. **Cookies are never read on the
  upgrade.** The server selects only `hermes-gateway-v1` and never echoes the ticket (`web_server_chat.py:277-282`).
  The client puts the ticket only in the subprotocol list, never in the URL.
* Origin: an `Origin` that is not http(s) is trusted, so `chrome-extension://…` passes; an http(s) origin must match the
  bound host (`web_server_boundary.py:192-218`). With `--host 0.0.0.0` any `Host` is accepted (`:79-103`).
* A refused upgrade (no/bad/used/expired ticket, bad origin) closes before `accept` (`chat_ws.py:161-173, 702-704`), which
  Starlette turns into a plain **HTTP 403**. A page cannot tell that from a network failure, so the client asks
  `GET /api/auth/me`: 401 means sign-in, anything else means connection. (Same 403 seen from the real auth code and the mock.)
* The server (uvicorn, non-loopback bind) also sends protocol-level pings every 20 s and drops a peer silent 20 s more
  (`hermes_cli/web_server_lifecycle.py:550-592`); browsers answer those themselves.

### 4. Frames, ready, capabilities, heartbeat

* Text frames, JSON-RPC 2.0; surrounding whitespace/newlines are stripped (`ws.py:588-593`); bad JSON → `-32700`
  (`ws.py:597`); unknown method → `-32601` (`tui_gateway/rpc_dispatch.py:23`). Client requests use any id; the server's own
  requests use string ids `srq-<12 hex>` (`tui_gateway/server_requests.py:69-91`).
* First frame after accept: `{"method":"event","params":{"type":"gateway.ready","payload":{skin, change_events: true,
  heartbeat: true, replay_epoch}}}` (`ws.py:548-554`). `replay_epoch` changes when the backend restarts
  (`tui_gateway/event_replay.py:23-26`).
* `client.capabilities {server_requests: true}` must be sent once per connection, or the gateway fails every approval/question
  for that socket at once (`server_requests.py:30-34, 136-161`); result `{server_requests: [16 method names], declines_not_shown: true}`
  (`tui_gateway/methods_voice.py:521-539`).
* **The client pings, the server only answers**: `gateway.ping` → `{ok: true}` answered inline even mid-turn (`ws.py:600-604`).
  The shared TypeScript client pings every 15 s and drops a socket silent for 45 s (`ts/json-rpc-channel.ts:170-171, 550-601`);
  this client does the same, judging silence from the last ping actually sent.
* Per-token `message.delta` frames are coalesced to ~30 per second (`ws.py:117-123`).

### 5. Methods used (legacy shapes)

* `session.create {source, cols, messages?, title?, close_on_disconnect?, …}` → `{session_id, stored_session_id, message_count,
  messages, info: {lazy: true, …}}` (`tui_gateway/methods_session.py:330-481`). `session_id` is an 8-hex **runtime id**
  (`:65-67`); `stored_session_id` is the durable id. No database row exists until the first prompt (`:445-469`), so an
  untouched new chat is not listed. Seeded `messages` persist at once. This client sends `source: 'gui'`.
* `session.list {limit}` → `{sessions: [{id, title, preview, started_at (unix s, float), message_count, source,
  _lineage_root_id}]}`, most recent first, `kanban`/`tool`/`oneshot` sources hidden (`methods_session.py:110-122, 541-565`;
  `hermes_state_sessions.py:239`). There is **no last-active field**: `updatedAt` is `started_at × 1000`.
* `session.resume {session_id: <stored id>, omit_messages?}` → `{session_id (runtime), resumed, session_key, message_count,
  messages, info, running, status, started_at, inflight?, queued?, pending_approval?, open_requests?}`
  (`methods_session.py:1049-1082, 894-910`; live-chat payload `tui_gateway/session_registry.py:790-830`). Reuses the live chat when
  there is one (same runtime id, **and attaches this socket to it**), otherwise rebuilds (new runtime id). Errors:
  `4006` no id, `4007` not found (`methods_session.py:798-820, 1051-1052`), `4130` transcript too large.
  `inflight` is `{assistant, streaming, user, …}`: the text so far of a turn still running.
* **Stored history rows** (`tui_gateway/session_history.py:285-362`): `{role: 'user'|'assistant'|'tool'|'system', text,
  timestamp? (unix s), row_id?, display_kind?, …}`; tool rows are `{role: 'tool', name, context (80-char argument preview),
  tool_call_id?, timestamp?, args?, labels?}` with **no `text`**. `system` rows and hidden/scaffolding rows are already
  filtered; the client drops `system`.
* `prompt.submit {session_id: <runtime id>, text}` → `{status: 'streaming'}` and the turn runs in a thread
  (`tui_gateway/methods_prompt.py:816-966`). While a turn runs it answers `queued` (default busy mode interrupts and queues),
  `steered` or `redirected` instead of refusing (`tui_gateway/session_auto_continue.py:400-454`). Unknown/forgotten runtime
  id → `4001 "session not found"` (`session_registry.py:304-320`), the cue to `session.resume` the stored id.
* `session.interrupt {session_id}` → `{status: 'interrupted'}`; also denies every pending approval and withdraws pending
  questions (`tui_gateway/methods_session_interrupt.py:63-67, 70-105`). The turn then ends with `message.complete`
  `status: 'interrupted'`.
* `session.events.since {session_id, last_seen}` → `{events: [<event params with seq>], latest_seq, truncated, count, epoch,
  open_requests}` (`methods_session.py:2309-2323`). Ring: 512 events / 4 MiB per chat, 64 chats (`event_replay.py:28-36`);
  `truncated` means refetch (`:163-167`). **It does not attach the socket**: events reach only attached sockets
  (`session_lifecycle.py:914-932`), so a reconnecting client must `session.resume` first, then ask for the gap, parking live
  frames until the gap is applied (what `ts/json-rpc-gateway.ts:547-657` does). This client does exactly that, with
  `omit_messages: true`, and dedupes by `seq`.

### 6. Events

* Envelope `{"method":"event","params":{type, session_id (runtime id), payload?, seq}}`; `seq` is per chat, from 1, gap free,
  absent on session-less events (`event_replay.py:72-86`, `ts/gateway-events.ts:57-83`).
* `message.start` (no payload; `prompt_turn.py:427, 1135`) → `message.delta {text}` (`text: null` is a segment boundary;
  `:728-770`) → `message.complete {text, status: complete|error|interrupted, error?, warning?, usage, partial?}` (`:930-975`).
  On `status: 'error'` the `text` is already a plain account of the failure (`prompt_turn.py:310-329`). There is no message id.
  `message.interim {text, already_streamed}` is commentary between tool calls.
* `tool.start {tool_id, name, context, labels?, args?}` and `tool.complete {tool_id, name, args, duration_s, result, summary?,
  result_text?}` (`tui_gateway/tool_progress.py:282-308, 330-369`). **Summaries are thin**: `context` is an ≤80-char argument preview
  (`server.py:1649-1655`), `summary` exists only for `web_search`/`web_extract` counts and fallback warnings (`tool_progress.py:99-113`),
  `result_text` only in verbose mode. A failed call is `result.success === false`, `ok === false`, a non-empty `error`, or a non-zero
  `exit_code` (`:214-232`). The client builds "Searching the web: <context>" from the tool name and `labels`.
* `status.update {kind, text}` (`server.py:871-882`; kinds: status, lifecycle, compacting, goal, loop, heartbeat, process…),
  `error {message}` (a session-level failure; technical text, shown to the person only as a plain sentence),
  `request.cancel {id, method, reason}`, `approval.cancelled {request_ids, …}`, `session.reclaimed`, `session.title`
  (its `session_id` is the stored id).

### 7. Questions from the agent (server requests)

* A frame with a string `id` and a `method` other than `event`; params always include `session_id` (runtime id)
  (`server_requests.py:89-91`). The answer is a plain response frame `{jsonrpc, id, result}` (or `error`, which the agent
  treats as unanswered); a response for an id no longer open is dropped (`:281-316`). The gateway withdraws a request with the
  event `request.cancel` (timeout, interrupt, close; `:164-165`) and lists open ones in `open_requests` of `session.resume`
  and `session.events.since` (`:365-369`, `server.py:797-810`).
* `approval` (`server.py:781-868`): params `{request_id, command (redacted), description?, choices: [once|session|always|deny],
  allow_permanent?, allow_session?, smart_denied?, tool_name?}`; result `{choice, all?}`. Default wait is the approvals timeout
  (300 s in the shared client's comment, `ts/json-rpc-gateway.ts:42-49`).
* `clarify` (`server.py:1112-1121`): params `{questions: [{qid, question, choices: [string]|null, multi_select}]}`; result
  `{answers: {qid: string|null}, outcome: submitted|timed_out|cancelled}`; `{}` cancels all (`tools/clarify_batch.py:22-37`).
* `sudo` params `{command?}` and `secret` params `{env_var, prompt, metadata?}`; both answer `{value: string}` (`server.py:1092-1098`).
* Window-owned kinds (`preview.read|act`, `terminal.read`, `window.read`, `tour`): a client with no such window answers an
  error with code `4404`, which the gateway counts as "nobody here shows this chat" (`server_requests.py:117-121, 254-278`).
  Other kinds (`theme.*`, `setup_beat`, `vault.*`, `display.install.sudo`): error `-32601`.

### 8. What happens to a chat when the socket drops

* On disconnect the live chats are detached and, after a grace period, reaped (default 20 s, `HERMES_TUI_WS_ORPHAN_REAP_GRACE_S`;
  a running turn whose agent was active in the last 600 s is not interrupted yet): `ws.py:608-660`, `server.py:143-162`,
  `session_lifecycle.py:962-1076`. A turn keeps running and its events keep landing in the ring. Open questions stay open
  until their own timeout or until an interrupt/reap denies them (`methods_session_interrupt.py:63-67`).
* So: reconnecting inside the grace window reuses the same runtime id and can replay the gap; after it, `session.resume` of
  the stored id returns a new runtime id (the client remaps silently and sends `resync`). A never-prompted chat whose runtime
  was reaped is re-materialized empty from its server-minted id (`methods_session.py:817-820`).
* A client cannot answer on a dead socket, so "refuse on drop" is implemented as: take the card down (`requestdone`
  `lost`), and re-show it if the gateway still lists it after reconnecting.

### 9. Sign-in method: decided by a real browser test

Cookie method wins. Test, 2026-11-05, real Google Chrome 156.0.8078.80 on macOS, headless, throwaway `--user-data-dir`,
the patcher's extension loaded over CDP (`Extensions.loadUnpacked`), the real client running in an extension page:

| Check | Result |
|---|---|
| Cookies Chrome stored after the dashboard login form | `hermes_session_at/rt/provider`, `httpOnly: true`, `sameSite: Lax`, `secure: false`, `path: /` |
| Extension page `fetch(url, {credentials: 'include'})` to `/api/auth/me` | **200, cookies sent** (`omit` → 401; `same-origin` sent them too, presumably because the `<all_urls>` host permission makes the request same-origin; not investigated further) |
| Ticket minted over that session, `new WebSocket(…, ['hermes-gateway-v1', 'hermes-gateway-ticket.<t>'])` from the extension page | opened, `protocol === 'hermes-gateway-v1'`, first frame `gateway.ready`; server saw `Origin: chrome-extension://<id>` |
| `createHermesClient().signIn()` through a real `chrome.tabs` tab, person typing on the real login page | `signing-in → connecting → ready`, tab closed by the client, `storage.local` and `storage.session` empty |
| Same with the browser set to block third-party cookies (preference written into the profile; the preference being honoured was not independently confirmed) | identical |
| Fallback: authMode `native`, real tab, loopback redirect caught by `webNavigation`/`tabs.onUpdated`, `/auth/native/token`, bearer for the ticket | `ready`; tokens only in `storage.session`; `storage.local` holds only `ccb.hermes.authMode`; tab closed |

The same run against the real Hermes auth code (`hermes_cli/dashboard_auth`, the Basic provider, `web_server_boundary`) copied from EVO into
a minimal FastAPI app on loopback gave the same results, and a request-by-request comparison of the mock with that code
(35 behaviours: login, cookies, gate, ticket, native flow, WebSocket upgrade gate) found no difference. Why cookies: the extension
never holds a password or token, there is no expiry logic to get wrong (the dashboard refreshes the cookies itself when a request
arrives after the 12 h access token ended), and a second login is not needed. The token method is kept as an automatic fallback:
if the person finishes the login page yet `/api/auth/me` still answers 401 three times over 8 s, the client switches (and remembers it).
**Not verified:** Microsoft Edge, Windows, an `.local` (mDNS) host name, Windows Chrome's private-network rules for a LAN address, and the
full dashboard (only its auth layer was run for real; the gateway was read, not run).

### 10. Test tools

`tools/hermes-mock/server.mjs` (zero dependency, loopback only, fake credentials, `/__mock/` hooks) implements all of the above;
`node --test tools/hermes-mock/test/*.test.mjs` runs the client against it.

