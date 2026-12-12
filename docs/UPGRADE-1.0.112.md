# Upgrading the patched build from 1.0.102 to 1.0.112

**Last updated:** 2026-12-12. Status: built and tested in a sandbox. Not rolled out to any real profile.

## State

- Store version: 1.0.112 (checked 2026-12-12 against the Chrome Web Store update endpoint). The installed fork was 1.0.102.
- The new CRX is at `tmp/crx-1.0.112/claude-chrome.crx` (SHA-256 `65116c39…0720`, matches the store's reported hash). `tmp/` is gitignored.
- `tools/apply-patches-1.0.112.py` builds it. `tools/apply-patches.py` still builds 1.0.102 and was left alone, because it holds another session's uncommitted stealth edits.
- Result: `tmp/ext-1.0.112/` (fork id `ioohpagdjalmcbkcmmbnbdjfokmjaodl`, same as the installed fork, so a reload keeps the profile's extension identity).
- `bridge/stealth-selftest.mjs` on the 1.0.112 build: **22 of 22 pass** (same 22 as the 1.0.102 baseline). It takes `CCB_APPLY_SCRIPT` and `CCB_EXT_SRC` to build something other than 1.0.102.

## What changed upstream

| 1.0.102 | 1.0.112 |
|---|---|
| `mcpPermissions-*.js` held tools, URL-safety, debugger code | folded into `ShortcutExecutionService-*` (tools, debugger), `SavedPromptsService-*` (URL-safety lookup), and `service-worker.ts-*` (dispatcher) |
| `localBridge:!1` in `SavedPromptsService` | in `earlyRequests-*` |
| side panel styled by `--bg-100` style HSL tokens | cds design system (`.cds-root`, `--cds-*`) |
| dispatcher attached the debugger in the tools bundle | dispatcher `Rc` is in `service-worker.ts` |

The script now finds each bundle by a signature string instead of its hashed filename (`resolve_bundles`).

## Patches, by outcome

- **Re-anchored, same intent:** CSP, `localBridge`, URL-safety (the no-token lookup now returns "no category"), boot hook (dial function name is discovered), uninstall URL, install sign-in tab, side-panel redirect, `detachDebugger` lastError, manifest WAR, silent indicator, dial URL (including the remote-guest auth edits).
- **Re-derived:** navigate lazy attach, dispatcher lazy attach, click approach/dwell, typing, ref coordinates, `form_input` setter plus `InputEvent`, `upload_image` event.
- **Dropped:** the "change then input" reorder (upstream already fires input then change).
- **Side panel:** `local-panel.html` is mapped onto cds tokens at build time (`CDS_LEGACY_MAP`). Not looked at in a real browser yet.
- **Silent indicator:** also acknowledges `SAY_PAGE_LINE` and `UPDATE_PHANTOM_CURSOR_STEP`. Other new message types (`SHOW_TAB_ASK`, page tag, tab icon) are left unanswered on purpose; their senders swallow the error.

## Not done

- **Guest builds (`--hermes-profile`) on 1.0.112:** the session tab-group reuse patch is not ported (the script prints a warning). Keep guests on 1.0.102 until it is, or accept stock group behaviour. The guest build was built once to confirm the script runs; the remote-bridge selftests were not run against it.
- **Reload in a real profile:** deploying puts the new files in `extension-patched/`, but a profile whose extension runs a build without the self-update hook keeps running the old build until it is reloaded once by hand on `chrome://extensions`. Verified here only in the sandbox and in one real profile.
- **Live page behaviour:** only the fixture selftest and the repo's bridge selftest were run. No real sites.

## Self-update (added 2026-12-12)

Builds from `apply-patches-1.0.112.py` carry a hook in the service worker: every 30 s it reads `ccb-build-id.txt` from its own folder and calls `chrome.runtime.reload()` when the id differs from the one baked into the build (at most once per 2 minutes; reloading drops the bridge socket and the boot hook redials). `--no-self-update` leaves it out.

- Deploy with `python3 tools/deploy-extension.py <build>` (dry run), then `--apply`. It backs up the destination to `tmp/`, copies all files, and writes the id file last and atomically. Old files are kept so a running worker can still import them; `--prune` removes them later.
- All eight profiles share `extension-patched/`, so one deploy reaches every profile that runs a build with the hook, within about a minute.
- A profile still running a build without the hook (1.0.102, or the 1.0.112 files deployed before the hook existed) needs one manual reload on `chrome://extensions`. After that, deploys apply themselves.
- Tested by `bridge/selfupdate-selftest.mjs` (6 checks: no reload when unchanged, deployed version picked up, no reload loop).
- Risk: a reload in the middle of a tool call drops that call. Deploy when no automation run is in flight.

## Tab-group janitor (added 2026-12-12)

Why: every Claude Code session got its own tab group named "Claude (local bridge)" (one adapter process per session, random session id, same title) and nothing ever closed them.

- **Names:** `bridge/mcp.mjs` now titles a session's group `CC <project> <4 chars of the session id>`. `CCB_SESSION_NAME` still overrides. Only new adapter processes get this; running sessions keep the old name until they restart.
- **Janitor** (`tools/janitor/ccb-janitor.js`, copied into the build and imported by the worker loader; `--no-janitor` leaves it out). An alarm sweeps every 5 minutes in every profile that runs the build. It only touches groups titled `Claude (local bridge)`, `cli`, or starting `CC `; never the stock "Claude" group or anyone else's.
  - Kept: waiting (bell) groups; working (hourglass) groups unless idle past `workingTtlMs` (6 h, because a session that dies mid-call leaves the mark stuck); groups with a pinned or audible tab; groups whose active tab is in a window that is on screen (any non-minimized window, focused or not).
  - Idle clock = later of the last tool call into the group and Chrome's per-tab `lastAccessed`. Management calls (`ccb_tab_groups`) do not count.
  - Closed: done (check mark) or blank-only groups after 30 min; all other groups after 3 h. If a group is every tab in its window, a blank tab is opened first.
  - Recoverable: closed tabs sit in Chrome's recently closed list; the last 50 closures are logged with their URLs (`tabgroups log`).
- **Tool:** `tab_groups` in the MCP adapter, `node bridge/cli.mjs tabgroups [list|sweep|close|config|log]` in the CLI. `sweep` is a dry run unless `apply`; `allBrowsers` / `--all-browsers` runs on every connected browser; `config` changes the limits or sets `enabled:false`.
- **Tests:** `bridge/janitor-selftest.mjs` (23 checks, decision logic and a mocked chrome), `bridge/janitor-browser-selftest.mjs` (21 checks in Chrome for Testing: list, dry run, apply, refusal of foreign groups, call recording, the alarm, `enabled:false`). Headless Chrome cannot make an unfocused second window, so the "group fills its window" case is only covered with the mock.
- **Live check:** deployed to one real profile that already had the self-update hook; its first sweep closed three stale groups (15 h, 6 h and 38 min old) and kept the one in view. Profiles still running an older build have no janitor until reloaded once.

## "Unchecked runtime.lastError" errors on chrome://extensions

Symptom (seen 2026-12-12 in a profile still on 1.0.102): dozens of `Unchecked runtime.lastError: Debugger is not attached to the tab with id: N` and `No tab with given id N`. Cause: the extension detaches the debugger 20 s after a tab's last call; if the tab was closed in the meantime, the detach callback sets `lastError` and nothing reads it. The 1.0.112 build reads it (`patch_detach_last_error`).

`bridge/errors-selftest.mjs` proves it in a browser: with Developer mode on it runs a workload (agent closes an attached tab, the person closes one, navigation then close, the janitor closes a group whose tab has the debugger attached), waits 32 s for the idle-detach timers, and reads the extension's own error list through `chrome.developerPrivate`. Patched build: 0 errors. With the fix stripped (`CCB_ERRORS_UNPATCH=1`): 8 errors, exactly the two messages above. A deliberately unchecked `lastError` confirms the reader sees errors at all. Errors already in a profile's list go away when the extension is reloaded or with "Clear all".

## Roll out

1. `python3 tools/deploy-extension.py tmp/ext-1.0.112` (dry run), then `--apply`. Done 2026-12-12.
2. Each profile that still runs a build without the self-update hook: `chrome://extensions` > "Claude (local bridge)" > reload. One time only.
3. `node bridge/cli.mjs status` must show `extension_version: 1.0.112` and `connected: true`; then run one `navigate` and one `read_page` on an allowlisted host.
4. Roll back: `rsync -a --delete tmp/extension-patched-1.0.102/ extension-patched/` (needs a reload in profiles that already run 1.0.112, unless they carry a hook that sees the older id file, which the 1.0.102 backup does not have).
