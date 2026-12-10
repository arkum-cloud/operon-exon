# CLI bridge: `claude` and `agy` turns inside exon

Status: native in exon. The server plugin, the RPC contract and the GUI panel are covered by unit tests
(`packages/core/src/cli-bridge`, `packages/core/src/plugin/cli.test.ts`, `packages/schema/test/cli.test.ts`,
`packages/gui-plugins/src/cli-bridge/helpers.test.ts`). The built binary `2.4.6-exon.1` (installed at
`~/.opencode/bin/exon`) was then verified live: it exposes the six `cli_*` tools in a session's tool definitions,
answers `opencode.cli` (`conversations`, `runs`, `approvals`, `allowlist`), serves a web bundle that contains the
panel, and recorded a real `claude` turn (5.4 s, `$0.160167`) as a conversation and transcript in the KV store. The
panel was opened from the command palette inside a session whose directory is the turn's `cwd` and listed that
conversation (CLI, folder, id, relative time, `Terminé`, cost, `Reprendre`). **Not verified:** the approval broker and
the panel composer need a CLI that actually asks for a tool call, and the copied resume command was not executed.

That first build shipped a broken approval shim: `ensureMcpConfig` wrote the running binary as the MCP server
`command`, and in a compiled build that is `exon`, which reads the shim path as a working directory. Every
non-`full` `claude` turn died on its first tool call (see the failure table). The runtime is now resolved
explicitly; the rebuilt `2.4.6-exon.1` writes the resolved `node` into the config (checked in an isolated
`XDG_STATE_HOME`). **Not verified:** a live approval turn needs the server restarted on the new binary, then a
`claude` turn in `edits` mode that actually asks for a tool.

The bridge lets a session run _headless turns_ in the external `claude` (Claude Code) and `agy` (Antigravity) CLIs
that the user already signed in to, so real work goes through a subscription instead of a per-token API. It is a
Core plugin plus a built-in GUI panel; the external `cli-bridge` plugin is no longer needed and must stay out of
`~/.config/opencode` (see the troubleshooting note under Failure modes).

## Code paths

| What                                               | Where                                                                              |
| -------------------------------------------------- | ---------------------------------------------------------------------------------- |
| Contract: `Cli.Definition`, `Conversation`, …      | `packages/schema/src/cli.ts`                                                       |
| Resume command shared by the adapter and the panel | `packages/schema/src/cli.ts` (`ResumeSpec`, `shellQuote`, `resumeCommand`)         |
| Server plugin (tools, RPC, mirror, notify)         | `packages/core/src/plugin/cli.ts`                                                  |
| Registration in the Core plugin list               | `packages/core/src/plugin/internal.ts` (`pre`, after `GoalPlugin`)                 |
| Turn launcher per CLI                              | `packages/core/src/cli-bridge/adapters.ts`                                         |
| Run registry, settle hook                          | `packages/core/src/cli-bridge/registry.ts`                                         |
| Conversations, transcripts, grants                 | `packages/core/src/cli-bridge/store.ts`                                            |
| Approval broker and shim                           | `packages/core/src/cli-bridge/permissions.ts`, `permission-mcp.ts`                 |
| Mirror and notice text                             | `packages/core/src/cli-bridge/mirror.ts`, `notify.ts`                              |
| GUI panel                                          | `packages/gui-plugins/src/cli-bridge/` (`panel.tsx`, `renderer.tsx`, `helpers.ts`) |
| Built-in registration                              | `packages/gui-plugins/src/renderer.ts`, `packages/gui-plugins/src/main.ts`         |

## Build and install

The bridge is compiled into the binary: the server plugin into the Bun bundle, the panel into the web app archive
that `build.ts` embeds through `buildAppArchive`. A local build must pin the release-like version, or the script
derives a preview channel from the current branch:

```bash
cd packages/cli
OPENCODE_CLI_NAME=exon OPENCODE_VERSION=2.4.6-exon.1 bun run script/build.ts --single
```

Without `OPENCODE_VERSION` the binary reports `v0.0.0-<branch>-<timestamp>` and takes the preview channel, which the
fork's release workflow never ships (`operon-exon-release.yml` always sets `OPENCODE_VERSION`). The output is
`dist/cli-linux-x64/bin/exon`, alongside `opencode` and `operon-exon`, which `build.ts` writes as copies of the same
bytes.

Installing is replacing the single file `~/.opencode/bin/exon`; `~/.opencode/bin/opencode` and `~/.local/bin/exon`
are symlinks to it. Keep the previous binary beside it (for example `exon.backup-<timestamp>`) to roll back a bad
build. The server keeps the old inode until it restarts, so the swap is safe while it runs, and the in-memory runs of
the old process die with it. The approval shim is regenerated at startup, so the new runtime resolution only takes
effect after that restart.

## What exists

Server side:

- Tools `cli_list`, `cli_start`, `cli_send`, `cli_status`, `cli_logs`, `cli_close`, namespace `cli`, outside Code
  Mode (`codemode: false`) because a turn outlives one script call.
- RPC `opencode.cli` with `runs`, `conversations`, `approvals`, `decide`, `revokeAllow`, `transcript`, `send`,
  `allowlist`, `close`, and the `changed` event.
- A turn started with `cli_start` / `cli_send` mirrors itself into an OpenCode session (when `mirror` is not false)
  and notifies `parentSessionID` when it does not block.
- **The mirror is a top-level session, not a subagent.** It is created without `parentID` and keeps the caller in
  `metadata.cliBridge.originSessionID`. Why: the app resolves every session that has a parent to its root
  (`route-sync.ts`, `deep-links/session.ts`), so a nested mirror could never be opened — the URL was accepted and the
  root conversation rendered instead. Without the parent, the mirror opens on its own page and the shell's normal
  `sessionHref` link works.

GUI side:

- Built-in panel `cli-bridge:main`, side region, transient, mobile tab `terminal`, command "Sessions CLI" (palette,
  View category) that toggles the tab. One tab for the session's side region.
- The panel is transient, so its tab appears in the panel list only once that tab is already open. A
  `session.panel` `MenuItem` (terminal icon, order 60, `opened` read from the layout) therefore fills the side
  region's `+` menu, which is the only way to reach it without knowing the command. It contributes nothing while no
  session is routed, because the panel needs that session's directory. The entry is labelled with the language's tab
  title — `CLI sessions` in English, `Sessions CLI` in French — so the menu and the tab never disagree.
- The list shows one row per recorded conversation: CLI, model, the conversation's title with its folder and id
  beneath, last turn (relative time, status, cost, error), and the actions _Session_ (the mirror session, when the
  conversation has one) and _Resume_ (copies `Cli.resumeCommand`).
- **The model is the one the CLI reported.** Each adapter reads it from the CLI's own init event (`model` for claude,
  which also falls back to the first key of the result's `modelUsage`) and the result carries it to the stored entry,
  where it wins over the requested model. A row stored before this had no model, so the RPC falls back to the
  adapter's `defaultModel`: truthful for `claude`, whose default is passed as `--model`, and left out for `agy`,
  which picks its own model and never reports it.
- Opening a row shows the transcript, the approvals of that conversation, the permanent grants, and a composer that
  starts a new turn. `Arrêter` / `Stop` kills the running turn with `close({ kill: true })`.
- **The answer is appended once.** `claude` needs `--include-partial-messages` for its prose to arrive as
  `stream_event` / `content_block_delta` text, and it then repeats the whole message in trailing `assistant` events —
  **one per content block**, so a message yields a `thinking` event and then a `text` event with the same
  `message.id`. `Accumulator.currentMessageID` remembers the message a text delta belongs to and
  `streamedMessageID` marks the one that already streamed; the `assistant` branch appends only for an unmarked id and
  keeps the mark for the whole message. Clearing it on the first repeat re-added the full answer: a 500-word turn was
  stored as 6 732 characters, the opening sentence twice.

## Live text

- **A 250 ms ticker, in the run's scope.** When `StartOptions.onText` is set, `makeLayer` forks a scoped fiber that
  samples `record.acc.answer` every `LIVE_INTERVAL_MS`, hands the new suffix and the full answer to the callback, and
  stops once `record.settled`. The decision is the pure `liveChunk(answer, previous)`, tested without spawning a
  process (`registry.test.ts`). A callback that fails or dies is logged at debug level and never fails the run: live
  text is a convenience layered on the child process, like the mirror and the approvals.
- **Three surfaces, one source.** The callback is wired on both `runs.start` calls in `launch`: the composer pill's
  popover reads the newest line of `textTail` (`cliRunTail`), a `wait: true` tool row shows it as its subtitle through
  the `progress` metadata (`metadata.liveTail`, capped at 160 chars, by `lastLine` in `cli.ts`), and the mirror session
  receives `Step.Started` / `Text.Started` / `Text.Delta` / `Text.Ended` / `Step.Ended` so the answer streams as a
  normal assistant turn. All three read the same accumulator; nothing re-parses the CLI's output.
- **The mirror turn is display-only.** It publishes no execution events and never sets the session busy, so the mirror
  stays idle and no model runs. `agent` and `model` are copied from the caller session; when that session has no model
  the turn is not opened at all and the mirror keeps the footer-only behaviour. Cost and tokens on `Step.Ended` are the
  CLI's own report (`Money.USD.make(result.costUsd ?? 0)`, `input`/`output`/`cache.read`/`cache.write` mapped from
  `result.usage`), not a computation of ours.
- **Deltas are ephemeral, the overlay is not.** `Text.Delta` is applied only by a client that saw `Text.Started` (the
  store keeps a per-part streaming set), and nothing persists the text before the turn ends. The mirror turn therefore
  writes the streamed answer into `LiveText` (`session/runner/live-text.ts`) exactly like the session runner does:
  `set(id, "")` when the turn opens, `set(id, answer)` on every delta, `clear(id)` after `Text.Ended`. Message reads
  overlay that map, so a client that opens the mirror mid-run sees the answer grow instead of an empty part; without
  it the mirror stayed blank until `Text.Ended` rewrote the full text. That is also why `Text.Ended` carries
  `result.text` (or the joined notes when the answer is empty) instead of being a no-op.
- **The client follows a part it did not see start.** `packages/client/src/solid/data.ts` used to drop text deltas
  when it had no streaming key for the part and the loaded text was empty, and waited for `Text.Ended`. That is
  upstream's rule (opencode#68097) for a server that reads open parts back empty; with the overlay a read returns
  the text so far, so the deltas that follow continue exactly where it stopped and the part adopts them. The reducer
  test `a mirror read mid-turn continues with the deltas until the ended text replaces it` pins it. Reasoning deltas
  keep the old rule: there is no reasoning overlay, so their tail alone would be wrong.
- **The footer stays a footer.** `turnFooter(result)` returns only the italicised status line (duration, exit, usage,
  cost, conversation, error) and never the answer, because the answer now lives in its own turn. `turnCloseText` is
  gone; a test asserts the answer never appears in the footer.
- **`changed` fires ~4×/s while a run produces text.** The pill and the panel re-read the `runs` list on every tick
  that produced a delta, not on every tick: a run that is thinking without emitting text publishes nothing.

## Invariants

- **Runs are in memory, conversations are stored.** A run snapshot, its answer tail and its logs disappear when the
  server restarts; the conversation, its last status/cost/error and its transcript survive. Why: a run holds live
  child processes and file handles that cannot be serialized, while the resume id is what matters after a restart.
- **A turn started from the panel writes no mirror message and sends no notice.** The RPC `send` builds its turn with
  `notify: false` and no mirror session, so only the transcript and the conversation change. Why: a person watching
  the panel does not need a second session per turn. Turns started through `cli_start` / `cli_send` keep the mirror
  and the notice.
- **Approvals are polled, conversations follow events.** The panel re-reads approvals and grants every 1.5 s and
  everything else on the RPC's `changed`. Why: the broker answers the CLI's loopback requests from a shim and has no
  handle on the RPC events, so the arrival of a request cannot publish `changed`; `decide` and `revokeAllow` do
  publish it after they run.
- **`full` bypasses the broker.** A turn with `permission: "full"` never gets an approval config, and without a
  usable shim (`ensurePermissionMcp` / `ensureMcpConfig` throws) a non-`full` turn also runs with the plain
  permission mode. Why: approvals are a convenience layered on the CLI's own modes; losing them must not fail a turn.
  The panel sends `permission: "edits"`, so a `claude` turn asks before a shell command when the shim is in place.
- **The shim runs under a JS runtime, never under the compiled binary.** The MCP `command` is `node` or `bun` from
  `PATH` whenever `process.execPath` is not itself a runtime (`resolvePermissionRuntime`). Why: a compiled build
  passes the shim path as an argument to itself, so `exon` treats it as a working directory and the MCP server never
  connects — the CLI then fails each tool call instead of asking. `node` is preferred because a plain install has it,
  while `bun` may live off `PATH`.
- **The completion notice is a steered synthetic session message.** `notifyLaunch` posts a synthetic with
  `description: "cli-bridge"` and the default `delivery: "steer"`; `resume` defaults to `true`, which is what wakes the
  caller. Delivery is a steer on purpose: the inbox promotes steers at the next boundary whatever the position, while a
  `queue` prompt is promoted only at an idle (`reach === "input"`) boundary with no steer ahead of it — in practice a
  queued notice admitted while the session was working stayed in `session_inbox` for a whole working turn and appeared
  only once the session went idle. The cost of steering is that a notice can land inside a running turn, which is the
  same trade-off `goal.ts` already makes for its continuations. A non-empty `description` makes the timeline render it
  as a notice instead of a user bubble, so it needs no composer special case and no metadata tag. A killed run sends no
  notice, because the caller aborted it and already knows; the transcript and the mirror message are still written.
  `say()` appends the mirror messages by publishing `SessionEvent.Synthetic`, not through the inbox: a mirror session
  never runs a turn of its own, so an inbox item with `resume: false` was never promoted and the mirror page stayed
  empty while its text sat in `session_inbox` (`delivery: "queue"`). The event writes the row straight into the
  transcript, so the prompt and the result are readable as soon as the mirror session is opened, and nothing wakes.
  The composer and the transcript still
  understand the older `metadata.cliBridge.notice` prompt, for messages stored before this change, but nothing produces
  it anymore. Verified live on the rebuilt binary: a `wait: false` turn admitted its notice as a `steer` row at
  `enqueued_seq` 7290 while the session was mid-turn, and the row became a `synthetic` `session_message` two steps
  later with the inbox drained — where the earlier `queue` notice (enqueued 12:55:24) had stayed undelivered until the
  session went idle.
- **Live run pill in the calling session's composer.** A non-blocking turn records `mirror.originID` (the calling
  session) as `originSessionID` and `mirror.sessionID` (the mirror session) as `mirrorSessionID` in
  `RunRecord` and `RunSnapshot` — both passed to both `runs.start` calls in `launch`. The web app's `CliRunBar`
  component reads the `opencode.cli` RPC `runs` list, filters to running runs whose `originSessionID` matches and
  sorts them oldest-first, and subscribes to the `changed` event. It renders **one pill** (not one per run): the
  indicator + first run's cli name + a `+N` badge when several run at once + the oldest run's elapsed time. Clicking
  the pill opens a popover listing every run: each row shows the title the run gave its mirror (`mirrorTitle`, set
  when the run created the session and echoed in `RunSnapshot`), else the mirror session's title from
  `data.session.get`, else the cli name; then the cli, its own elapsed time, and a Stop button. Clicking a row that has a `mirrorSessionID`
  navigates to that mirror session using the shell's normal `sessionHref` / `useNavigate` path; a run without a
  mirror session is listed but its row is disabled. Stop calls `close({ runId, kill: true })` and keeps the popover
  open so the list updates through `changed`. A run started from the panel through `send` has no origin session and
  shows nothing. `mirrorTitle` comes first because a session created during the run is still absent from the app's
  `data.session` cache, so the cached-title lookup returned nothing and the row read only `claude`. Verified live on the
  rebuilt binary: while a 1 500-word essay turn ran, `[data-slot=cli-run-pill]` read `claude` / `2s` and its popover
  (`[data-slot=cli-run-panel]`) read `claude · Write a 1500-word essay about the history of optical lenses.` / `3s` —
  the run's own title, before any session refetch. Clicking that row navigated to
  `/server/…/session/ses_da2f9360bffe…`, titled `claude · Write a 1500-word essay about the history of optical lenses.`,
  as a tab beside the caller. The pill reads
  memory only: it disappears on server restart and renders nothing when the `runs` call fails, so a missing plugin does
  not break the composer.
  **Verified live on the rebuilt binary.** `POST /api/rpc/opencode.cli/runs` at the session's location answered a real
  `wait: false` turn with `{ runId, state: "running", startedAt, originSessionID: "ses_…", mirrorSessionID: "ses_…" }`,
  exactly what `runningCliRuns` keeps; a second run of the same session was recorded alongside the first. In the
  headless browser, on the session's page, the composer showed the pill (`1 cli turn running`, `claude`, a ticking
  `10s`); clicking it opened the popover dialog `1 cli turn running` with one row, `Open the claude mirror session`,
  reading `claude · Write a 2000-word essay about the history of cartography, p…` and its own `16s`, plus a
  `Stop the claude turn` button. The `+` menu of the side region (`More panels`) listed `Terminal`, `Open file` and
  `CLI sessions`; choosing the last opened the panel as a tab of the right-hand `Review and files` region with its
  filter box and its conversation table. `close({ runId, kill: true })` against a live run answered `state: "killed"`
  with error `killed on request` and posted no notice. **Not verified in the UI:** the Stop button itself was never
  clicked inside the popover, only the same `close` RPC it calls; the popover's close-on-navigate and the `+N` badge
  for several simultaneous runs were not exercised. One browser caveat: the web bundle ships inside the binary, so a
  tab opened before a rebuild keeps running the old JS; reload it after installing.
  **The row could not open the mirror while it was nested.** Following the navigation outside the composer showed the
  app's own rule: `route-sync.ts` (`rootSession`) and `deep-links/session.ts` (`resolveRootSessionID`) both walk a
  session's `parentID` chain and open the root, so a URL for a child rendered the caller's conversation and the mirror
  page never appeared. A manual `/session/<id>` (without the `/server/<base64 key>/` prefix) is not a route at all and
  raises `Unrecognised route!`. Verified against a live mirror: `/server/…/session/ses_da48dbeadffe…` loaded the
  caller's tab. After the top-level mirror change (see above), the row's normal `sessionHref` points at a root session;
  verified live on the rebuilt binary: `/server/<base64 key>/session/ses_da3a0c5b5ffe…` loaded as its own tab, titled
  `claude · Write the numbers 1 to 40, one per line, with a short sente…`, with a second tab for the caller beside it.
  **Known limit of that page:** the ask and the footer are `synthetic` notices, and the default timeline preset
  (`detailed`) places notices in a collapsed **Updates** group, so the prompt and the footer are hidden until that group
  is clicked; the answer itself is now a streamed `assistant` turn and shows on its own (see "Live text"). Nothing
  supported promotes a synthetic row into a `user` or `assistant` message: those come from
  `SessionEvent.InboxDelivered`, which needs a turn to promote the inbox, and a mirror never runs one.
- **One resume source.** The flag that resumes a conversation (`--resume` for `claude`, `--conversation` for `agy`)
  is declared once in `Cli.ResumeSpec` and used both by `adapters.ts` to launch and by the panel to copy a command.
  Why: a copied command that drifts from the launcher is a silent lie.
- **The panel reads the location's RPC instance.** Every call passes
  `{ location: { directory: props.session.directory } }` because the plugin instance is per location; without it the
  call reaches whichever instance the client defaults to.

## Bounds

`store.ts` keeps at most 200 conversations and 200 turns per conversation, clips a stored prompt or answer to 64 KiB
and a stored error to 300 characters. Above 200 conversations the oldest by `updatedAt` are evicted with their
transcript.

## Failure modes

| Symptom                                                                                                 | Cause                                                                                                                                              |
| ------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `unknown conversation: <id>`                                                                            | RPC `send` on an id the store never recorded or already evicted.                                                                                   |
| `run not found: <id>`                                                                                   | `cli_status`, `cli_logs`, `cli_close` or RPC `close` after a restart.                                                                              |
| `cwd is not a directory: <path>`                                                                        | `cli_start` / `cli_send` with a `cwd` that does not exist.                                                                                         |
| `prompt must be a non-empty string`                                                                     | An empty prompt reaches `buildTurnRequest`.                                                                                                        |
| `permission must be safe, edits or full`                                                                | A `permission` value outside `Cli.Permission`.                                                                                                     |
| `unknown cli: <name>; known: claude, agy`                                                               | `cli` outside `Cli.CliName`.                                                                                                                       |
| `unknown conversationId; pass cli to continue a conversation this plugin did not record`                | `cli_send` on an unknown conversation without `cli`.                                                                                               |
| `the turn settled without a result`                                                                     | The child exited without producing a result (rare; read `cli_logs`).                                                                               |
| `<what> timed out after <n> s` (panel)                                                                  | The server did not answer a panel call in time; `<what>` names the call.                                                                           |
| `No directory or command named "…/permission-mcp.cjs"` in the CLI's MCP log, then every tool call fails | The generated MCP config used the compiled binary as `command` (fixed in `resolvePermissionRuntime`); reinstall the binary and restart the server. |
| A copied resume command fails in the terminal                                                           | The CLI stores conversations in its own home, not per project.                                                                                     |

### An empty panel while `cli_list` still counts conversations

An old external cli-bridge plugin left in `~/.config/opencode/opencode.json` registers the same `cli_*` tool names and
shadows the native ones: `cli_list` then reports that plugin's `~/.cache/opencode/cli-bridge/conversations.json` (a
different store), while the panel calls the native RPC in the session's location and renders "Aucune session CLI".
Remove the `{ "package": "…/plugins/cli-bridge" }` entry from `plugins` and `POST /api/location/reload`; the native
tool must then count only what its own KV store holds.

## Known limits

- **Runs are lost on restart.** The panel's `changed` subscription and approval poll recover, but a turn that was
  running at restart leaves `composer.failed` / "Impossible de démarrer le tour" in the pane until the next send.
- **Approval latency up to 1.5 s.** A request can take a second to appear; a request that expires before the poll
  reads it answers `{ ok: false }`, which the panel reports as "Décision non appliquée".
- **No approval for `agy`.** The broker is wired for the `claude` MCP shim only; an `agy` turn uses its own
  permission mode and never appears in the approvals list.
- **One tab per session.** The panel is not a per-conversation tab; the open conversation is window state and is lost
  when the panel closes.
- **The transcript is per conversation, not per session.** A conversation started outside exon (no stored entry)
  appears only after a turn the bridge ran, because conversations are recorded on settle.
