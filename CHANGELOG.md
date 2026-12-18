# Changelog

## 2.1.1 (2026-12-18)

- **Every model a local server offers is listed, not only those named in
  config.** Choosing a provider showed the model list the gateway already
  held for it — for a provider backed by a live endpoint (LM Studio, Ollama,
  a llama.cpp server) that list can be missing, leaving only the few models
  declared in config. After a provider is picked, the plugin now asks for a
  fresh listing of every provider and offers what comes back for that
  provider. If the request fails or returns no models, the list from the
  first fetch is used unchanged (the failure is written to the log). Covered
  by a client test against the mock server that asserts the refresh request
  and the enlarged list; the picker path that swaps in the refreshed list is
  not covered by an automated test.
- **A refreshed model can have its own context window.** Picking a model
  that only the refresh listing surfaced now asks for its context window
  when none is configured — not in `vsh.hermes.modelContextLengths`, not on
  the active endpoint profile, not via an explicit `vsh.hermes.contextLength`.
  A value entered is stored per server URL, provider and model and used to
  budget the history sent with every run for that model. Left empty or
  dismissed, the model keeps the 128K default assumption and the session
  states the assumed window and the budget actually sent. Models already in
  the first listing, and endpoints/lengths already configured, behave as
  before: the 128K default still applies when nothing is configured. Covered
  by unit tests for the key, resolution precedence, budget and input
  validation; the prompt itself is not covered by an automated test.

## 2.1.0 (2026-12-14)

- **A run survives a window reload.** Reloading VS Code while a turn was
  working used to drop the run from the panel — the reply arrived in the
  session but nothing showed it. Each submission now carries an
  `Idempotency-Key` and is recorded (key, session, run id) before it leaves,
  so reopening that session asks the gateway whether the run is still live and
  attaches to it: the transcript comes back, streaming continues, and a pending
  approval card is rebuilt from the same prompt id and generation the answer
  path uses. The key has a second effect — a repeated send can no longer start
  a second turn, because Hermes replays the original run for an identical
  retry. A record older than 30 minutes, or a run that already finished, is
  dropped and the transcript refresh shows the result instead. The panel also
  reopens the session that was open before the reload — it used to come back
  empty ("No session yet"), which left a still-running turn with no surface to
  attach to. Depends on Hermes's `runs_idempotency` support; older servers
  simply keep the previous behaviour.
- **A reattached run continues from live, never re-rendered.** The transcript
  fetched at open is the record of everything before the reload, so the
  reattach deliberately asks for the live tail only (`Last-Event-ID` past any
  real sequence) instead of replaying the run's buffer on top of it. Replaying
  duplicated finished turns and re-showed approval cards that were already
  answered — clicking one could only fail with `400 invalid_params`. An
  approval that is still live is rebuilt from the run projection, which is the
  only source that knows it is still pending; a click on one the gateway no
  longer lists now says so plainly instead of sending a request it must refuse.
- **The reload record is a file, not Memento.** `context.globalState` is written
  to the server's `state.vscdb`, which on this install is a 0-byte file with no
  tables — nothing has ever been stored in it, so a record written through it
  would vanish without a trace and the feature would look implemented while
  never working. The record now lives in `vsh-state.json` under
  `globalStorageUri`, which is a real directory, checkable by eye and by test.
- **A gateway restart now reads as a restart, not a mystery.** Hermes 1.0.x
  reports a turn cut short by shutdown as `status: interrupted` (and a run still
  draining carries `shutdown_requested_at`), and it sends `run.interrupted` on
  the stream. All three were ignored, so the user got "the connection to the
  gateway was lost" whether the turn had failed, finished unseen, or been
  restarted out from under it. Each verdict now gets one true sentence: an
  interruption says so, a run that finished while the stream was down refreshes
  the transcript and shows the answer, a draining gateway warns before it cuts
  out, and only an unreadable status falls back to the connection error.
- **A turn whose outcome was lost now offers a way out.** If the gateway
  restarts mid-turn, the run reports `status: unknown` — explicitly not
  terminal, and it holds later turns in that session until acknowledged. The
  plugin used to say nothing and leave it there; it now offers a single
  "Acknowledge" button, then reports what the gateway recorded (completed /
  interrupted) and reloads the transcript. The same offer appears when a
  reload finds such a run, instead of quietly forgetting it. Only shown where
  the server advertises `run_unknown_resolution`.
- **"Still working…" no longer outlives the run.** The stall note is a live
  status, but a copy of it was written into the transcript when the stream
  ended, so a finished turn could carry "Still working…" underneath it
  forever. It is now dropped the moment the run settles — on a terminal event
  or at stream end — and only ever lives while the run does. A dropped
  connection still shows the error note that explains it.
- **A record that cannot be saved says so, and there is a diagnostics command.**
  If the storage directory refuses a write, the panel says which path failed
  and what that costs (no session restore after a reload) instead of going
  quiet. `VSHermes: Copy Diagnostics` puts the gateway, capabilities, session,
  live run, record file, record contents and the log tail on the clipboard.
- **Reload behaviour is covered by an executed test, not by hand-testing.**
  `npm run test:reload` runs the extension's own code against a live gateway
  with only the VS Code edges faked (`test/harness/`), then drops the
  activation and starts another over the same state store — a real reload. It
  asserts the session is restored, the run is reattached, no event the first
  window rendered comes back, a still-pending approval card is rebuilt and the
  click works, and a stale click never reaches the gateway.
- **Read-only sessions are marked instead of failing on send.** Only a session
  started through the API (`source: api_server`) accepts a run: the gateway
  refuses any other stored source — a terminal (`local`) or scheduler (`cron`)
  session — with `409 permission_denied` before it commits the turn. History
  showed every session with no distinction, so opening one and typing produced
  the raw pair "Stream ended with an error: permission_denied" / "Hermes API
  error (409): permission_denied". Rows owned by another surface now carry
  `read-only` and a lock icon; opening one shows a neutral note explaining that
  the transcript is readable but new turns need a session this door owns, and
  the send is blocked locally without a request (fork it to continue it here).
  A 409 from that route, if one ever races the guard, is answered with the same
  single note rather than a raw API error.
- **Approval cards resolve again on Hermes 1.0.x.** A 1.0.2 gateway runs a
  session authority and routes `POST /v1/runs/{id}/approval` through it, and
  that handler accepts only the exact body `{request_id, execution_generation,
  choice}` — a body of `{choice}` alone is refused with `400 invalid_params`,
  whatever the choice. The plugin was sending the bare form, so every click on
  an approval card failed with a red error, the approval stayed pending, and
  the turn ended with no reply. The plugin now reads `GET /v1/runs/{id}` for
  `pending_controls[].prompt_id` and `execution_generation` before posting and
  sends the triple, falling back to `{choice}` on gateways whose projection has
  no `pending_controls` (older servers, or an approval that already resolved) —
  so both generations of the route work and no capability flag is needed. All
  client-side: nothing changes on the server.
- **Compatibility check updated for Hermes 1.0.2.** A 1.0.2 server advertises
  one more capability flag than the check previously recognised, which made the
  Compatibility Check report "advertises extra capabilities VSHermes does not
  use: run_unknown_resolution". The flag marks POST
  `/v1/runs/{id}/resolve-unknown`, the acknowledgement path for an admitted run
  whose execution outcome was lost; it requires an admission id and execution
  generation that this plugin never sends, and Hermes advertises it only when
  the runner has a session authority — so it is listed as known-optional and the
  check reports OK. Display-only: no change to how chats run, how thinking is
  shown, or which Hermes versions are supported (the floor remains 0.20.0).

## 2.0.14 (2026-10-12)

- **Compatibility check updated for Hermes 0.21.7.** A 0.21.7 server advertises
  one more capability flag than the check previously recognised, which made the
  Compatibility Check report "advertises extra capabilities VSHermes does not
  use". The flag is now listed as known-optional, so the check reports OK.
  Display-only: no change to how chats run, how thinking is shown, or which
  Hermes versions are supported (the floor remains 0.20.0).

## 2.0.13 (2026-08-29)

- **Double-click any image to view it full-size.** Pasted or attached images
  open in a large overlay — click the ✕, press Esc, or click the backdrop to
  close; clicking the enlarged image itself does not close it.
- **A fresh chat shows the default model.** Right after New Chat (`/new`), the
  chat header and status bar now show the server's configured default
  provider · model instead of just the host — so it is clear what a new
  session will run on before the first message. The same applies when opening
  an unlocked session from history.

## 2.0.12 (2026-08-24)

- **Provider and model are visible everywhere.** The chat header now reads
  "● Hermes (host:port) · provider · model" and the status bar shows the same
  pair, so it is always obvious which model the session is actually on. Model
  switches leave a persistent "⇄ Model → …" row in the chat itself, so the
  timeline shows when the model changed.
- **Long sessions keep their context.** Every message now carries the
  conversation's history with it. Previously each message ran against the
  server as a fresh turn, so an immediate follow-up ("Yes") could be answered
  with "this is a new session" — the model had no idea what you were replying
  to. History is budgeted to the model's window via the new `contextLength`
  setting (default 128K; set 1048576 for 1M-window models like deepseek
  v4-flash, or the model's num_ctx for local models).
- **Complete transcripts.** Sessions longer than 500 messages now load in
  full. Previously only the oldest 500 messages were fetched, so the most
  recent turns of a long session could be missing from the view.
- **Server-side compaction is visible and synced.** When the server compacts
  a long session mid-conversation, the plugin follows the continuation,
  reloads the transcript to match what the server holds, and shows a neutral
  note ("Session compacted by the server — transcript reloaded.") instead of
  silently diverging.
- **The model picker shows the real current provider.** The provider dropdown
  previously marked the gateway's global default as "current" even when the
  session was locked to a different provider (e.g. deepseek shown as current
  while the session ran on ollama). It now marks — and pre-selects — the
  session's actual provider and model, falling back to the default only when
  no session lock exists.
- **Model locks carry the provider.** Locking a model from the picker now records
  the provider alongside it, so the next message in the session actually runs on
  the provider you picked — previously a lock without a provider could silently
  fall back to the default and the follow-up chat failed with a provider-mismatch
  error.
- **Stall notes survive the stream end.** A "Still working…" note is
  no longer wiped when the stream finishes — it stays in place as a neutral,
  copyable row, so the text is still there to read or select.
- **Neutral stall wording.** The 45-second "Still working" note no longer
  speculates about the gateway's health — it now reads just "Still working…":
  a status, not a verdict.
- **The connection note is gone.** The "No data from the gateway for a while"
  note no longer appears. It could fire while a response was still actively
  streaming in — a busy run could be declared dead mid-stream — and a
  genuinely dropped gateway is already surfaced when the stream ends. The
  neutral "Still working…" silence-breaker remains.
- **Picked models actually run.** Switching to a provider like LM Studio from
  the model picker now sends the next prompt to the provider you picked.
  Previously the selection was stored on the session, but the next message
  could still run on the previously selected provider. The picked
  model+provider is now remembered per session — including across window
  reloads — and sent explicitly with every run.

## 2.0.11 (2026-08-22)

- **Gateway stalls are visible, not silent.** When the gateway cannot reach
  its model providers, it grinds through retries and the fallback chain
  while the API connection stays open — previously the webview showed
  nothing, so a query looked ignored. The extension now watches the SSE
  stream: keepalives flowing but no events for 45s shows a "Still working…"
  info note; no bytes at all for 120s (connection dead / gateway hung)
  shows a red connection note. The note clears automatically when real progress
  resumes or the stream ends.
- **Dropped streams reconcile against the run status.** A stream that
  closes without the server's terminal `done` event (gateway restart,
  network cut mid-grind) now surfaces an explicit "connection lost" note
  instead of ending silently, and — when a run_id was captured — polls
  `GET /v1/runs/{id}` to report the run's actual outcome (failed + error,
  still running, or completed).
- **Failure notes anchor to the message that failed.** Error notes were
  appended at the transcript bottom, so two failed queries produced two
  identical notes with no way to tell which message each belonged to.
  Notes now render directly under the user message that triggered the
  failed run, and stay anchored across transcript refreshes.
- **SSE keepalive detection.** The parser now recognizes the gateway's
  `: keepalive` comment frames (previously dropped silently), which is
  what lets the host distinguish "connection alive, gateway grinding" from
  "connection dead".
- **Run steering — `/steer` is real.** `/steer <note>` injects guidance
  into the running agent via `POST /v1/runs/{id}/steer` (Hermes 0.20.4+),
  and a ✎ Steer button appears beside Send while a run is streaming.
  Accepted steers are recorded in the chat as persistent
  "✎ steer: <note> — accepted" rows that flip to "delivered" when the run
  completes. On older servers `/steer` degrades to a blocked, TUI-only
  notice — it is never sent as text.
- **Chat runs on the runs API.** Messages now start via `POST /v1/runs`
  and stream from `GET /v1/runs/{id}/events` — the same approval-capable
  surface the TUI uses. Tool approvals arrive as dialogs with once /
  this session / always / deny choices, resolved through the API, and an
  approval that already timed out or was resolved (409) is explained
  instead of leaving you waiting on nothing.

## 2.0.10 (2026-08-21)

- **Run failures are never silent again.** Server-side run failures arrive
  as well-formed events inside a 200 stream (`error`, `run.failed`,
  `tool.failed`, `run.cancelled`), so the transport never errors and the
  old code dropped them — a failed run rendered as "no response" with no
  explanation. All four now render visibly: red notes for `error` /
  `run.failed`, a red failed state with the error detail on the offending
  tool card for `tool.failed`, a neutral note for cancellations — and the
  Stop button reverts to Send in every case.
- **Failed-before-delivery turns surface as a red note.** The API server
  reports some client errors (bad or delisted model ids, stale configs,
  provider 400s) as a normal-looking completed turn: the error text
  arrives in `assistant.completed` with zero streamed deltas and no
  `error` event. The webview detects that signature and shows a persistent
  red note with the server's message instead of an empty, silent bubble.
- **Failure notes survive transcript refreshes.** The host re-fetches the
  session transcript after every run, and failed turns are never persisted
  server-side — so the refresh used to erase the only trace of a failure
  moments after it appeared. Failure notes are now re-attached across
  rebuilds and cleared on session switch.
- **Tool cards show icons and run durations.** Each tool card carries a
  per-tool icon, and completed tools show their wall-clock duration
  (" · 0.4s"), preserved across transcript rebuilds.

## 2.0.9 (2026-08-18)

- **Slash commands are honest: working actions only.** The picker
  previously offered TUI-only commands (`/compact` `/compress` `/steer`
  `/goal` `/learn` `/retry` `/save` `/personality` `/queue`) that were
  "sent as text". Verified against a live Hermes server, that never
  executed anything — the model burned a full turn explaining what the TUI
  command would have done (a bare `/compress` probe consumed ~633k input
  tokens and produced an explanation, not a compaction). Those entries are
  gone from the picker, and typed invocations are now blocked locally with
  a "only available in the Hermes TUI — nothing was sent" note: zero
  tokens reach the model.
- **`/compress` and `/compact` removed.** The REST API has no compress
  endpoint and no message write-back (fork copies the full transcript;
  PATCH is metadata-only), so in-place compression cannot work from a
  client. The honest alternatives remain: `/new` for a fresh session, and
  Copy as Markdown for a manual handoff.
- **Fixed: Enter swallowed by an empty slash popup.** Typing a removed
  command like `/compress` left the filtered popup empty and Enter died in
  the popup handler instead of reaching the send path — the guard now
  catches it and shows the note.

## 2.0.8 (2026-08-17)

- **Switch Model no longer crashes on real Hermes servers** — the model
  picker read each provider's `models`/`featured_models` as objects
  (`{ id, name? }`) and mapped `m.id`, but Hermes returns them as plain
  string IDs (e.g. `anthropic/claude-opus-5`), so the QuickPick received
  an array of `undefined` and died with "Cannot read properties of
  undefined (reading 'kind')" the moment a provider was chosen. The picker
  now tolerates both shapes; the API types are widened to match, the mock
  server mirrors the real payload, and a regression test covers the
  string-ID shape.

## 2.0.7 (2026-08-15)

- **Per-turn usage meter in chat** — when the gateway reports usage on a
  completed turn, a small badge appears under the last message bubble:
  "↑1.2k in · ↓56 out · 1.3k total", with the raw input/output/cache/
  reasoning breakdown on hover. Sessions with no recorded usage show
  nothing. (Fixed: the line was previously erased a moment after it
  appeared — the post-run transcript refresh rebuilt the message list
  from stored history and dropped the client-rendered line. It now
  survives the rebuild, and renders as a bordered chip so it reads as
  intentional UI rather than faint gray text.)
- **Lineage notices for compressed / forked sessions** — opening a session
  that continues from an earlier one now pins a one-line notice above the
  transcript explaining that the visible chat is a continuation (a
  compression carried the conversation into a new session, or a fork
  branched from a parent). Clears when you switch sessions; most sessions
  never show it.
- **Token totals and cost in History** — each session row now reads e.g.
  "· 152k tok · $0.05" with a hover tooltip carrying the full
  input/output/cache/reasoning/cost breakdown. Data-driven, so older
  sessions show it too — provided the server recorded usage for them.
- **Distinct sidebar tab icons for Chat / History / Endpoints** — the three
  views previously inherited the VSHermes app icon, so the collapsed tabs
  were indistinguishable at a glance. Each tab now carries its own codicon:
  `$(comment-discussion)` (speech bubble) for Chat, `$(history)` (clock) for
  History, and `$(server)` for Endpoints — the same glyph as the chat
  title-bar Endpoints button.
- **Chat header: Refresh History → Show History** — the chat tab's title bar
  now carries a clock "Show History" icon that opens the History tab (same
  pattern as the Endpoints icon); the refresh action moved to the History
  tab's own title bar, where it belongs. Both commands stay in the palette.
- **Pasted-image thumbnails survive transcript reloads** — a pasted image
  showed a thumbnail at send time, but the next post-run refresh rebuilt the
  message from stored history and replaced the thumbnail with raw markdown
  image text (`![Image](…)`). User messages now render file-mode image
  references and inline base64 data URLs as thumbnails and keep them out of
  the bubble text (Copy copies the clean text); image-only messages render
  as a thumbnail with no empty bubble.
- **Approval dialogs no longer go stale** — the approval prompt closes with
  a note when the run ends (timeout, stop, session switch) instead of
  lingering until clicked; only `approval.request` opens it (a response
  event can no longer re-show it with the raw payload); and clicking an
  approval that already timed out or was resolved elsewhere shows a plain
  "no longer active" note instead of a raw API error.

## 2.0.6 (2026-08-14)

- **No-server windows get the real error instead of a credential lecture** —
  when no API key resolves and the target is a loopback address, VSHermes now
  probes the server *before* blaming the missing key. If nothing is listening,
  you get the honest diagnosis — "Cannot reach Hermes at … — is the gateway
  running? Try: hermes gateway run" — instead of "No API key configured…",
  which suggested a key would fix a server that isn't there. A reachable
  loopback server connects keyless (loopback permits it); if it actually
  demands API_SERVER_KEY, the first API call 401s and "VSHermes: Set API Key"
  resolves it. Keyless clients also stop sending an empty Authorization header.
- **"Set API Key" no longer prompts against a dead local server** — with a
  loopback target, the command probes /health first; if no instance is
  listening it says exactly that ("No Hermes instance detected at … — start
  the gateway first: hermes gateway run") and skips the key prompt — a key
  was never the fix for a missing server. Clearing an existing key still
  works with no server running.
- **Endpoints panel connection status stays honest** — the panel's
  "connected to …" line is now refreshed on every connection transition
  (connect, failed connect, gateway died, gateway returned). Previously only
  the chat view received transitions, so the panel could keep claiming
  "● connected to …" while the gateway was dead — or stay "○ disconnected"
  after a successful endpoint switch.
- **Local-row badges stop wearing success green** — "LOCAL — ATTACH ENABLED"
  and "LEGACY KEY" were rendered in the teal "ok" color, so a dead gateway
  still read as healthy; they are mode labels (capability / key resolution),
  not verdicts, and now render neutral. Green stays reserved for real
  verdicts: key ✓ on profiles, passing Test results, the compatibility
  banner. The active row's blue border + "active" wording remain selection
  state — active ≠ reachable.
- **Compatibility Check toolbar icon → shield-check** — the header icon
  was `$(sync)`, left over from the pre-rename "Check Sync" era and
  visually indistinguishable from Refresh History (`$(refresh)`); it's
  now `$(verified)` — the verify-this-server glyph, matching what the
  check actually does.
- **Export Session toolbar icon → Markdown logo** — the generic
  `$(export)` box-arrow is now the `$(markdown)` M-glyph: the header
  button names the output format instead of leaving the tooltip to do
  all the work, and stays visually distinct from Copy Conversation
  (`$(copy)`, clipboard) beside it.

## 2.0.5 (2026-08-13)

- **Chat tab shows the connected server** — the view title is now
  "Chat (profile name)" (endpoint profile), "Chat (Local)" for the
  legacy loopback connection, or "Chat (hostname)" for a profile-less
  remote URL; the header badge shows host:port when connected
  (previously just "● Hermes"), and the status-bar tooltip carries the
  full base URL. The title follows the server, not the connection state
  — it changes only on endpoint switches.
- **Chat header model badge removed** — the "⚙ hermes-agent" pill in the
  chat header duplicated the toolbar Switch Model cog (action) and the
  status bar (current-model display), and its label showed the server's
  default-model alias, not a pickable model. Switching stays on the
  toolbar cog + palette; the status bar still shows the active model.
- **Empty-chat hint merged with the /help tip** — the one-time
  "Connected to Hermes X. Type /help for commands" welcome note is gone
  (the header badge + status bar already confirm the connection); the
  hint is now "No session yet — type a message below to start one. Type
  /help for commands."
- **Slash catalog reworked after a TUI-only audit** — every "TUI-only"
  entry was checked against the live API surface: /toolsets (GET
  /v1/toolsets) and /doctor (GET /health/detailed — readiness checks,
  gateway state, disk) are now WORKING actions; /version and /reload are
  client-side actions (versions + env re-resolve/reconnect); /goal and
  /learn reclassified as informational (sent as text — the agent can act
  on them); the /export summary corrected (it exports a profile archive,
  not the conversation); /paste and /image now point at the native paste
  handler / paperclip; /quit dropped as meaningless in a plugin. The
  rest stay honestly TUI-only (undo, rollback, snapshot, mcp, cron,
  usage, …).
- **Endpoints → collapsible sidebar form tab** — the endpoint editor is
  now a WebviewView in the VSHermes sidebar section (next to Chat/History)
  instead of an editor-area panel: the original inline-form experience
  (per-profile name/url fields, key field, Activate/Test/Save/Remove,
  inline test results, Add row) now lives in a collapsible tab. The
  `$(server)` chat title-bar codicon is back and reveals the tab. (A
  native TreeView iteration was tried and reverted — the inline form is
  the UX that works.)
- **"Check Sync" renamed → "Compatibility Check"** — the check never
  synchronized anything; it diffs the Hermes server's version and
  capability surface against the plugin's pinned manifest. The command id
  `vsh.hermes.checkSync` and the `vsh.hermes.checkSyncOnStartup` setting
  are unchanged.
- **Compatibility presentation reframed — no more "incompatible"** — the
  binary "in sync / out of sync" framing is gone. The report is now
  feature coverage with three visual states: green (all VSHermes features
  available — covers aligned servers, servers with extra unknown
  capabilities, and servers just below the verified minimum), amber (only
  when a required feature/endpoint is actually missing: a count, a short
  described list — inline when ≤3 — and an upgrade recommendation), and
  gray (server unreachable). "Not compatible", "VSHermes incompatible"
  and "a newer VSHermes may surface them" wording deleted.
- **Banner shows both versions** — "✓ VSHermes 2.0.1 · Hermes 0.20.0"
  (the plugin version was previously invisible in the UI; it's also in
  the status-bar tooltip now). The "checked <time>" suffix is gone, and
  the green state no longer claims "all features available" — the
  versions alone say everything is fine; explanatory text appears only
  in the non-green states.
- **Honest failure state** — a failed re-check no longer leaves the old
  report on screen; the banner flips to "? Could not reach the Hermes API
  server to check compatibility."
- **Dead "Check details" button removed** from the out-of-date toast (it
  had no handler); the banner already carries the detail.

## 2.0.4 (2026-08-13)

- **Display name → VSHermes** — the "(Beta)" suffix is gone from the
  extension name (marketplace listing, Extensions view).
- **BETA status dropped** — the README status banner, the description
  prefix and the marketplace "(BETA build)" note are gone; the extension
  is GA (stable 2.x release line).
- **Approval dialog pinned to the panel** — the dialog overlay was
  anchored to the input row (`position: absolute` inside the relative
  input area), so the box spilled below the panel edge and the
  Allow/Deny buttons were rendered but unreachable. It now covers the
  whole panel viewport (`position: fixed`) and the box caps at 85vh with
  internal scrolling for long command payloads.
- **Approval choices actually approve** — the approval POST sent the
  decision under `decision`, but the API server reads `choice` (values
  `once`/`session`/`always`/`deny`), so every click failed with
  `400 Invalid approval choice`. The payload now uses `choice`.
- **Live transcript refresh** — the open session's messages are re-fetched
  every 10s while idle (no active stream), so a session being written by
  the TUI or another window updates in place: new turns and tool cards
  appear without reopening the session. Change-detected (no re-render when
  nothing changed) and scroll-preserving (the reading position stays put).
- **Endpoints panel key UX** — each profile shows its key status
  ("key set" / "no key") instead of a silently cleared field; Save key
  confirms with a note. **Test now validates the key**: after the
  (unauthenticated) `/health` probe it calls an authenticated endpoint, so
  a missing or wrong key reports "Reachable, but the API key is missing or
  wrong" instead of a false green "OK".
- **Saving a key reconnects immediately** — the chat used a connection
  cached from connect time, so a freshly saved key was never picked up:
  Test validated it while chat kept 401ing. Saving a key for the active
  endpoint now rebuilds the connection. Keys are also shared across
  profiles pointing at the same server URL (one credential, not one per
  duplicate profile).
- **Remote connections require a key** — a non-loopback endpoint without
  an API key is refused at connect with a clear message; the panel badge
  shows `key required`, and Test reports the missing key instead of a
  false "OK". Keyless connections are only possible to loopback servers.
  **Activating a keyless remote endpoint is refused too** — the endpoint
  never becomes active (panel Activate and auto-switch on session open
  both fail with a clear note; a key in the env chain still satisfies the
  requirement).

## 2.0.2 (2026-08-13)

- **Attach files** — `@file <path>` is now an ATTACH: on send the file is
  copied into `$HERMES_HOME/attachments/` (deterministic
  `name__<hash>.ext` — re-sends never duplicate) and the token is rewritten
  to point at the copy. The message stays a path per file and the LLM
  decides when to load the content; no size limits. Entry points: paperclip
  button in the input row, drag & drop anywhere on the panel, the palette
  command, or the `@file ` picker form. Plain `@<path>` (picker or
  Browse…) stays a reference — never copied, works for folders too.
- **Drag & drop** — works from the OS file manager (local windows) and
  from the Explorer/tree views (`text/uri-list`). In devcontainers/remote
  workspaces VS Code does not deliver host-filesystem (Finder) drops to
  webviews — correct VS Code behavior (microsoft/vscode#193558 / #158150),
  not a VSHermes bug — so the paperclip is the attach path there.
- **Endpoint profiles + Endpoints panel** — named profiles (URL + per-profile
  SecretStorage key) toggled by the gear codicon; Test/Activate per profile;
  legacy baseUrl resolution unchanged when no profiles exist. Non-loopback
  ("remote") endpoints disable file attach as a hard restriction (no upload
  channel to the gateway) while `@path` references stay allowed; pasted
  images are forced inline (works over HTTP with a vision-capable model).
- **Connection badge stays honest** — a successful (re)connect now pushes
  `connected` state to the chat webview; switching endpoints no longer
  leaves the header stuck on "offline" until the next health poll.
- **Local connection row** — the panel always shows a built-in Local
  connection (legacy resolution, no remote constraints); Activate returns
  to it from any profile. Switching endpoints resets the current session
  (server-scoped ids) with a note.
- **History grouped per server** — sessions are cached per endpoint
  (persisted in globalState) and the tree renders one section per server
  with an attach-enabled/disabled badge. **Opening a session
  auto-switches to its server**, reconnects, then loads it; fork/delete
  auto-switch too, and an unreachable server aborts with a clear error.
- **No duplicate sessions or welcome spam** — session listings are cached
  under the canonical server URL **captured when the fetch starts**, so a
  background fetch that outlives an endpoint switch can never store the
  old server's sessions under the new server's key (the "Docker — remote"
  section full of local sessions bug); reconnects are deduped per server
  (a switch never reuses an in-flight connection to a different server)
  and the "/help" welcome posts once per activation instead of per switch.

## 2.0.1 (2026-08-13)

- **`@file` mentions** — `@` anywhere in the message opens a workspace file
  picker (files whose path contains the query, live as you type); selecting
  one inserts `@file <absolute path>` as a filename reference. No content
  inlining — Hermes reads the file itself via its own tools when it needs
  it. (Earlier draft inlined file contents; dropped by design to keep the
  prompt lean and let sub-agents read on demand.)
- **Input auto-grows to fit its content** — picking a file inserts a long
  absolute path; the textarea now grows so the full path is visible (long
  paths wrap instead of scrolling) and shrinks back to one line after
  send. Previously the auto-grow only ran while typing, so programmatic
  changes (file picker insert, clear after send) left the input at the
  wrong height and clipped the content.

- **Chat window resets on session change** — `/new`, `/clear` and deleting
  the current session now clear the message list (webview rule: a `state`
  message with a different session id resets the view). Previously the old
  session's messages stayed on screen under the new session id.
- **Stop button fixed** — the send button doubles as Stop while streaming
  (■), but was disabled exactly while streaming, so clicks died; `/stop`
  still worked. The button is now always clickable and routes to stop.
- **No more fake stream errors on intentional abort** — Stop, `/new` and
  session switches mid-stream ended with a "Stream ended with an error:
  This operation was aborted" toast. `AbortError` is now treated as a clean
  stop (client-side).
- **Gateway health polling** — `/health` every 30s: gateway restarts flip
  the status bar/connection state automatically; reconnect refreshes
  capabilities, sync state and history. (Also surfaced a Hermes-side bug:
  a client disconnect mid-SSE-stream crashed the gateway process; fixed in
  the api_server stream handler by swallowing `ConnectionResetError`.)
- **Export Session as Markdown** — chat header icon + palette command;
  writes title, session metadata, messages, thinking (blockquotes) and tool
  calls to a `.md` file via save dialog.
- **Copy Conversation as Markdown** — chat header icon + palette command;
  same serialization, straight to the clipboard.
- **Copy buttons everywhere** — hover copy on message bubbles, thinking
  blocks, code blocks and tool outputs (webview-native clipboard with
  fallback). Code-block/tool-output buttons survive streaming updates.
- **Search History** — palette command filters the history tree by title,
  id, model or source (pure, unit-tested filter module).
- **Image thumbnails in history** — file-mode pasted images render as
  thumbnails when a session is re-opened or refreshed (stored path
  references mapped to webview URIs; attachments dir added to webview
  resource roots).
- **Publisher → synapticity** — extension id is now `synapticity.vsh-hermes`
  (marketplace listing + GitHub Release v2.0.0).
- **Packaging hygiene** — `.github/**` excluded from the vsix; test suite
  grown to 94 tests (session-switch clearing, stop-while-streaming, copy
  buttons, export markdown, session filter, image refs).

## 2.0.0 (2026-08-12)

- **Versioning reset.** The product is one release line, now at 2.0.0.
  Incremental 0.1.x builds were the same product at increasing build
  numbers; this marks the current build as 2.0.0 (BETA) as published in
  README + package.json. No functional change in this bump itself — see
  0.1.1–0.1.6 below for what the build contains.
- **Marketplace prep.** Added `repository` / `bugs` / `homepage` fields,
  128×128 marketplace icon (`media/icon-marketplace.png`), MIT `LICENSE`,
  and BETA branding in the listing metadata. README rewritten to describe
  current functionality and design decisions.

## 0.1.6 (2026-08-12)

- **`/title` is now a working slash command** — it was missing from the
  catalog entirely, so the picker couldn't show it. Picker → `/title ` →
  type the name → Enter → `PATCH /api/sessions/{id}` sets the session title
  (empty args opens an InputBox prompt instead). History + chat refresh.
- **`/status` added** — shows current session info in chat (id, title,
  model, message count, source, started) via GET /api/sessions/{id}.
- **Slash catalog synced with the Hermes reference** — `/branch` (fork
  alias) as an action; `/save`, `/compress`, `/queue`, `/steer` marked
  informational (sent as text, no API equivalent); TUI-only commands now
  listed honestly as unsupported (`/rollback`, `/diff`, `/snapshot`,
  `/goal`, `/fast`, `/reasoning`, `/voice`, `/approvals`, `/tools`,
  `/toolsets`, `/browser`, `/bundles`, `/learn`, `/init`, `/cron`,
  `/reload`, `/version`, `/whoami`, `/usage`, `/update`, `/paste`,
  `/image`, `/quit`). `/prompt`'s wrong summary fixed (it composes in
  $EDITOR — TUI-only, reclassified unsupported).

## 0.1.5 (2026-08-12)

- **Input helper text removed** — the "Enter to send · Shift+Enter newline ·
  / commands · paste or drop images" hint line under the input is gone
  (it wrapped on narrow sidebars), and the textarea placeholder is just
  "Message Hermes…" (dropped the "(/ for commands, paste images)" part).

## 0.1.4 (2026-08-12)

- **Home tab removed.** Webview-based views have an enforced minimum size in
  VS Code — a 40px dock still occupied ~150px of sidebar with blank space,
  and the border couldn't be dragged smaller. The four frequent actions are
  now icons in the Chat view's title bar (`+` New Chat, `⟳` Check Sync,
  `⚙` Switch Model, `↻` Refresh History — codicons with hover tooltips);
  Set API Key stays command-palette only. Container is now Chat + History.
  All actions remain in the palette (VSHermes: …). The home webview, its
  bundle, and its tests were deleted.

## 0.1.3 (2026-08-12)

- **Home tab slimmed to just the icon dock** — the connection status line
  (redundant with the status-bar item) and the "New actions will appear
  here" note are gone. The tab is now a single ~40px row of icon buttons.
  All actions remain available from the command palette (VSHermes: New
  Chat / Check Hermes Sync / Switch Model / Set API Key / Refresh History).

## 0.1.2 (2026-08-12)

- **Home tab compacted to icon buttons** — the six full-width text buttons
  (3 rows, ~130px) are now a single row of 28px icon buttons with hover
  tooltips. Labels moved into the tooltip (`title` + `aria-label`).
  Distinct glyphs: `+` New Chat, `⟳` Check Sync, `⚙` Switch Model,
  `🔑` Set API Key, `↻` Refresh History.
- **History button removed from Home** — History is already a sidebar tab in
  the same container (Home / Chat / History), and the button's focus-only
  behavior (no toggle) made a second click a no-op. The tab is the one door;
  the command palette entry (`VSHermes: Open History`) remains for keyboard
  users. Refresh History (`↻`) stays — it reloads the session list.

## 0.1.1 (2026-08-12)

- **Activity-bar icon fixed — root cause: client-side cache keyed to the
  extension install path.** The white square was NOT the icon file: six
  different files (badge, silhouette, PNG, official SVG, simplified redraw)
  all rendered identically because the VS Code client caches the container
  icon against the extension path (`vsh.vsh-hermes-0.1.0`), which never
  changed. The diagnostic chain: pixel-decoded user screenshots → identified
  every activity-bar item by shape (Claude, Cline, ACP all rendering fine) →
  the white square occupied the only slot matching none of the shipped
  icons → confirmed the file was never the variable. Bumping to 0.1.1
  creates a new install path and forces a fresh icon load. Confirmed fixed.
  **Lesson: for VS Code activity-bar container icons, a version bump is
  required for ANY icon change to reach the running UI.**

## 0.1.0 (2026-08-12)

Initial release.

- Chat panel over the Hermes API Server (Surface A): streaming session chat, markdown rendering, tool activity cards, thinking blocks
- Multiline input (Enter send / Shift+Enter newline)
- Image paste + drag-drop → data-URL image parts (downscaled over 8MB/4096px)
- Slash command picker with client-side catalog; TUI-only commands marked unsupported
- Session history tree (open / continue / fork / delete)
- Approval dialog + run stop (interrupt)
- Per-session model lock + model picker
- Sync engine: manifest diff against /health + /v1/capabilities with status bar + banner flagging
- Contract verified against Hermes 0.20.0 (see README diagnosis table)

## Fixed (0.1.0, second install)

- **Webview script died on load** — the DOM helper passed `#id` to
  `getElementById`, returning null on every element and crashing the module
  at the approval wiring. Enter, the send button, slash picker and sync
  banner were all dead. Fixed + covered by a jsdom test that runs the
  shipped bundle (`test/webview.test.ts`).
- **Check Sync gave no feedback when aligned** — now shows a toast with the
  verdict and logs every check to the new VSHermes Output channel.
- **Silent webview failures eliminated** — the webview reports script errors
  to the host (Output channel + error toast).
- CSP hardened (script-src includes the webview resource origin).
- **Image paste works with text-only main models** — pasted images are saved
  to $HERMES_HOME/attachments/ and referenced by path (vision_analyze →
  documented OMLX fallback) instead of being sent as image_url parts, which
  text-only models (deepseek-v4-flash) reject with 400. Configurable via
  `vsh.hermes.imageTransfer` (auto/inline/file; auto = inline only when the
  model advertises vision).
- **Check Sync is now visibly responsive on every path** — all triggers
  (command, banner button, welcome button) toast the verdict, and the banner
  shows the result for every status, including a green "✓ In sync" bar.
- **Home tab added** — action buttons (New Chat, Check Sync, Switch Model,
  History, Set API Key, Refresh) moved out of the Chat/History tab headers
  into a dedicated Home tab above Chat; future actions slot into it.
- **Activity-bar icon: root cause found and fixed** — the white square was
  NOT a rendering failure: VS Code tints activity-bar icons with the theme
  foreground, and the official Hermes Agent logo is too dense to read at
  24px (54% solid pixel coverage, 1px gaps — it renders as a solid white
  mass). The user-supplied `hermesagent.svg` was installed and rendering
  correctly all along; it *is* the white square. Verified by rendering the
  SVG at 24px and matching the pixel geometry of the user's screenshot.
  Fixed with a simplified redraw of the same logo (head circle, wings, two
  pillars, base — 19% coverage, real negative space), which reads clearly
  at 24px. Lesson: activity-bar icons need strong negative space at 24px;
  dense logos (however official) render as solid blocks.
- **Welcome screen removed from the Chat tab** — the centered New chat /
  Check sync buttons it carried confused the layout (those actions live in
  the Home tab now); replaced with a slim inline hint when no session exists.
- **History button focus hardened** — falls back to focusing the VSHermes
  container if the generated view-focus command is unavailable.

