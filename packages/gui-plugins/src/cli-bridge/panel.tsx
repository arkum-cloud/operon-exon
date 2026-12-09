import { createEffect, createMemo, createSignal, ErrorBoundary, For, on, onCleanup, Show } from "solid-js"
import { usePlugin, type MountedSession } from "@opencode/plugin/gui"
import { Cli } from "@opencode/schema/cli"
import {
  ago,
  compactPath,
  elapsed,
  errorMessage,
  filterRows,
  formatCost,
  RPC_TIMEOUT_MS,
  shortId,
  statusColor,
  statusKey,
  withTimeout,
} from "./helpers"

/** How often the approvals are read: the broker cannot emit `changed` when a request arrives. */
const APPROVAL_POLL_MS = 1_500

/** How often an in-flight run is read while the pane shows its turn. */
const RUN_POLL_MS = 800

/** How long a transcript read may take; it reads the whole stored history of the conversation. */
const TRANSCRIPT_TIMEOUT_MS = 8_000

type View = { readonly kind: "list" } | { readonly kind: "pane"; readonly row: Cli.Conversation }

/**
 * The CLI bridge panel: the conversations the CLIs recorded, and one conversation's transcript with its composer,
 * its approvals and the grants that skip them. The server's `opencode.cli` RPC owns every fact here.
 */
export function CliPanel(props: { readonly session: MountedSession }) {
  const ctx = usePlugin()
  const rpc = () => props.session.server.client.rpc(Cli.Definition)
  const location = () => ({ directory: props.session.directory })

  const [conversations, setConversations] = createSignal<readonly Cli.Conversation[]>([])
  const [listState, setListState] = createSignal<"loading" | "ready" | "error">("loading")
  const [listError, setListError] = createSignal<string | undefined>()
  const [loading, setLoading] = createSignal(false)
  const [filter, setFilter] = createSignal("")
  const [copiedId, setCopiedId] = createSignal<string | undefined>()
  const [view, setView] = createSignal<View>({ kind: "list" })

  const [turns, setTurns] = createSignal<readonly Cli.Turn[]>([])
  const [transcriptState, setTranscriptState] = createSignal<"loading" | "ready" | "error">("loading")
  const [compose, setCompose] = createSignal("")
  const [runId, setRunId] = createSignal<string | undefined>()
  const [running, setRunning] = createSignal(false)
  const [runError, setRunError] = createSignal<string | undefined>()
  const [tail, setTail] = createSignal("")
  const [elapsedSec, setElapsedSec] = createSignal(0)
  const [approvals, setApprovals] = createSignal<readonly Cli.Approval[]>([])
  const [grants, setGrants] = createSignal<readonly Cli.AllowEntry[]>([])

  let generation = 0
  let inflight: AbortController | undefined
  let copiedTimer: ReturnType<typeof setTimeout> | undefined
  let runTimer: ReturnType<typeof setTimeout> | undefined
  let elapsedTimer: ReturnType<typeof setInterval> | undefined
  let runStart = 0
  let transcriptEl: HTMLDivElement | undefined

  const toast = (variant: "success" | "error", title: string, description?: string) =>
    ctx.toast.show({ variant, title, ...(description !== undefined ? { description } : {}), duration: 2_500 })

  // ---------------------------------------------------------------- conversations

  const refreshConversations = async () => {
    inflight?.abort()
    const controller = new AbortController()
    inflight = controller
    const mine = ++generation

    setLoading(true)
    setListError(undefined)

    try {
      const rows = await withTimeout(
        (signal) => rpc().conversations({}, { location: location(), signal }),
        RPC_TIMEOUT_MS,
        "cli conversations",
        controller.signal,
      )

      if (mine !== generation) return

      setConversations(rows)
      setListState("ready")
    } catch (error) {
      if (mine !== generation || controller.signal.aborted) return

      const message = errorMessage(error)

      setListError(message)
      if (conversations().length === 0) setListState("error")
      else toast("error", ctx.t("toast.refreshFailed"), message)
    } finally {
      if (mine === generation) setLoading(false)
    }
  }

  // ---------------------------------------------------------------- transcript

  const loadTranscript = async (conversationId: string) => {
    setTranscriptState("loading")

    try {
      const result = await withTimeout(
        (signal) => rpc().transcript({ conversationId, limit: 200 }, { location: location(), signal }),
        TRANSCRIPT_TIMEOUT_MS,
        "cli transcript",
      )

      setTurns(result.turns)
      setTranscriptState("ready")
      requestAnimationFrame(() => {
        if (transcriptEl) transcriptEl.scrollTop = transcriptEl.scrollHeight
      })
    } catch {
      setTranscriptState("error")
    }
  }

  // ---------------------------------------------------------------- approvals

  const refreshApprovals = async () => {
    try {
      const [pending, allow] = await Promise.all([
        withTimeout((signal) => rpc().approvals({}, { location: location(), signal }), RPC_TIMEOUT_MS, "cli approvals"),
        withTimeout((signal) => rpc().allowlist({}, { location: location(), signal }), RPC_TIMEOUT_MS, "cli allowlist"),
      ])

      setApprovals(pending)
      setGrants(allow)
    } catch {
      // A server that does not answer keeps the strip as it is; the next poll reads it again.
    }
  }

  const decide = async (approvalId: string, decision: "allow" | "always" | "deny") => {
    try {
      const result = await withTimeout(
        (signal) => rpc().decide({ approvalId, decision }, { location: location(), signal }),
        RPC_TIMEOUT_MS,
        "cli decide",
      )

      if (!result.ok) toast("error", ctx.t("toast.decideExpired"), ctx.t("toast.decideExpiredHint"))
    } catch (error) {
      toast("error", ctx.t("toast.decideFailed"), errorMessage(error))
    }

    await refreshApprovals()
  }

  const revoke = async (key: string) => {
    try {
      await withTimeout(
        (signal) => rpc().revokeAllow({ key }, { location: location(), signal }),
        RPC_TIMEOUT_MS,
        "cli revoke",
      )

      toast("success", ctx.t("toast.revoked"), key)
    } catch (error) {
      toast("error", ctx.t("toast.revokeFailed"), errorMessage(error))
    }

    await refreshApprovals()
  }

  // ---------------------------------------------------------------- the running turn

  const stopPolling = () => {
    clearTimeout(runTimer)
    clearInterval(elapsedTimer)
    runTimer = undefined
    elapsedTimer = undefined
  }

  const settle = (error?: string) => {
    stopPolling()
    setRunning(false)
    setElapsedSec(0)
    setTail("")
    setRunId(undefined)

    if (error !== undefined) setRunError(error)

    const current = view()

    if (current.kind === "pane") void loadTranscript(current.row.conversationId)

    void refreshConversations()
  }

  const poll = async (id: string) => {
    try {
      const runs = await withTimeout(
        (signal) => rpc().runs({}, { location: location(), signal }),
        RPC_TIMEOUT_MS,
        "cli runs",
      )
      const snapshot = runs.find((run) => run.runId === id)

      if (!snapshot) {
        settle(ctx.t("composer.failed"))
        return
      }

      setTail(snapshot.textTail)

      if (snapshot.state === "running") {
        runTimer = setTimeout(() => void poll(id), RUN_POLL_MS)
        return
      }

      settle(snapshot.state === "completed" ? undefined : (snapshot.error ?? undefined))
    } catch {
      runTimer = setTimeout(() => void poll(id), RUN_POLL_MS)
    }
  }

  const startPolling = (id: string) => {
    stopPolling()
    runStart = Date.now()
    setElapsedSec(0)
    elapsedTimer = setInterval(() => setElapsedSec(Math.floor((Date.now() - runStart) / 1000)), 500)
    void poll(id)
  }

  const send = async () => {
    const prompt = compose().trim()
    const current = view()

    if (prompt.length === 0 || current.kind !== "pane" || running()) return

    setCompose("")
    setRunError(undefined)
    setRunning(true)
    setTail("")

    try {
      const result = await withTimeout(
        (signal) =>
          rpc().send(
            { conversationId: current.row.conversationId, prompt, permission: "edits" },
            { location: location(), signal },
          ),
        RPC_TIMEOUT_MS,
        "cli send",
      )

      setRunId(result.runId)
      startPolling(result.runId)
    } catch (error) {
      setRunError(errorMessage(error))
      setRunning(false)
    }
  }

  const stop = async () => {
    const id = runId()

    if (id === undefined) return

    try {
      await withTimeout(
        (signal) => rpc().close({ runId: id, kill: true }, { location: location(), signal }),
        RPC_TIMEOUT_MS,
        "cli close",
      )
    } catch (error) {
      setRunError(errorMessage(error))
    }
  }

  // ---------------------------------------------------------------- navigation

  const openPane = (row: Cli.Conversation) => {
    stopPolling()
    setRunning(false)
    setRunError(undefined)
    setCompose("")
    setTail("")
    setTurns([])
    setView({ kind: "pane", row })
    void loadTranscript(row.conversationId)
  }

  const closePane = () => {
    stopPolling()
    setRunning(false)
    setView({ kind: "list" })
  }

  const openMirror = (sessionID: string) =>
    ctx.tabs.open({ server: props.session.server.id, id: sessionID }, { focus: true })

  const copy = async (text: string, done: () => void) => {
    try {
      await ctx.system.copy(text)
      done()
    } catch (error) {
      toast("error", ctx.t("toast.copyFailed"), errorMessage(error))
    }
  }

  const copyResume = (row: Cli.Conversation) =>
    void copy(Cli.resumeCommand(row.cli, row.cwd, row.conversationId), () => {
      toast("success", ctx.t("toast.resume.copied"), Cli.resumeCommand(row.cli, row.cwd, row.conversationId))
      setCopiedId(row.conversationId)
      clearTimeout(copiedTimer)
      copiedTimer = setTimeout(() => {
        if (copiedId() === row.conversationId) setCopiedId(undefined)
      }, 1_600)
    })

  const copyConversationId = (id: string) => void copy(id, () => toast("success", ctx.t("toast.id.copied"), id))

  // ---------------------------------------------------------------- lifecycle

  // The RPC instance is per location, and so are the events: reading another server's conversations needs its
  // subscription. A session that moves directory keeps the same server, so the subscription stays.
  createEffect(
    on(
      () => props.session.server.id,
      () => {
        void refreshConversations()
        void refreshApprovals()

        const unsubscribe = rpc().events.on("changed", () => {
          void refreshConversations()
          void refreshApprovals()

          const current = view()

          if (current.kind === "pane" && !running()) void loadTranscript(current.row.conversationId)
        })

        const timer = setInterval(() => void refreshApprovals(), APPROVAL_POLL_MS)

        onCleanup(() => {
          unsubscribe()
          clearInterval(timer)
        })
      },
    ),
  )

  onCleanup(() => {
    inflight?.abort()
    clearTimeout(copiedTimer)
    stopPolling()
  })

  const visible = createMemo(() => filterRows(conversations(), filter()))
  const row = createMemo(() => {
    const current = view()

    if (current.kind !== "pane") return undefined

    return conversations().find((entry) => entry.conversationId === current.row.conversationId) ?? current.row
  })
  const paneApprovals = createMemo(() => {
    const current = row()

    if (!current) return []

    return approvals().filter(
      (approval) => approval.conversationId === undefined || approval.conversationId === current.conversationId,
    )
  })

  const onComposerKeyDown = (event: KeyboardEvent) => {
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault()
      void send()
    }
  }

  return (
    <ErrorBoundary
      fallback={(error) => (
        <div class="cb-note" role="alert">
          {ctx.t("render.error", { message: errorMessage(error) })}
        </div>
      )}
    >
      <Show
        when={row()}
        fallback={
          <div class="cb-root">
            <div class="cb-bar">
              <input
                class="cb-filter"
                type="search"
                value={filter()}
                placeholder={ctx.t("filter.placeholder")}
                aria-label={ctx.t("filter.label")}
                onInput={(event) => setFilter(event.currentTarget.value)}
              />
              <Show when={conversations().length > 0}>
                <span class="cb-count">
                  {visible().length === conversations().length
                    ? `${conversations().length}`
                    : `${visible().length}/${conversations().length}`}
                </span>
              </Show>
              <ctx.ui.IconButton
                icon="refresh"
                label={ctx.t("refresh")}
                disabled={loading()}
                onClick={() => void refreshConversations()}
              />
            </div>

            <Show when={approvals().length > 0}>
              <div class="cb-approval-badge" role="status">
                {ctx.plural("approvals.pending", approvals().length)}
              </div>
            </Show>

            <Show
              when={listState() !== "error"}
              fallback={
                <div class="cb-note" role="alert">
                  <span>{listError() ?? ctx.t("list.error")}</span>
                  <button type="button" class="cb-btn" onClick={() => void refreshConversations()}>
                    {ctx.t("refresh")}
                  </button>
                </div>
              }
            >
              <Show
                when={listState() !== "loading" || conversations().length > 0}
                fallback={
                  <div class="cb-note">
                    <ctx.ui.Loader size="large" />
                  </div>
                }
              >
                <Show when={conversations().length > 0} fallback={<p class="cb-note">{ctx.t("list.empty")}</p>}>
                  <Show when={visible().length > 0} fallback={<p class="cb-note">{ctx.t("list.noResults")}</p>}>
                    <div class="cb-scroll">
                      <table class="cb-table">
                        <thead>
                          <tr>
                            <th>{ctx.t("column.cli")}</th>
                            <th>{ctx.t("column.model")}</th>
                            <th>{ctx.t("column.conversation")}</th>
                            <th>{ctx.t("column.lastTurn")}</th>
                            <th>{ctx.t("column.actions")}</th>
                          </tr>
                        </thead>
                        <tbody>
                          <For each={visible()}>
                            {(entry) => {
                              const cost = () => formatCost(entry.lastCostUsd)
                              const current = () =>
                                entry.sessionID !== undefined && entry.sessionID === props.session.id
                              const copied = () => copiedId() === entry.conversationId

                              return (
                                <tr
                                  class="cb-tr"
                                  data-current={current() ? "true" : undefined}
                                  onClick={() => openPane(entry)}
                                >
                                  <td class="cb-td">
                                    <span class="cb-cli">{entry.cli}</span>
                                  </td>
                                  <td class="cb-td">
                                    <div class="cb-model" title={entry.model}>
                                      {entry.model ?? "—"}
                                    </div>
                                  </td>
                                  <td class="cb-td cb-cwd-cell">
                                    <span class="cb-title" title={entry.title ?? entry.cwd}>
                                      {entry.title ?? compactPath(entry.cwd)}
                                    </span>
                                    <span class="cb-cwd" title={entry.cwd}>
                                      {compactPath(entry.cwd)}
                                    </span>
                                    <button
                                      type="button"
                                      class="cb-id"
                                      title={entry.conversationId}
                                      aria-label={ctx.t("action.open.label", { id: entry.conversationId })}
                                      onClick={(event) => {
                                        event.stopPropagation()
                                        openPane(entry)
                                      }}
                                    >
                                      {shortId(entry.conversationId)}
                                    </button>
                                  </td>
                                  <td class="cb-td">
                                    <div class="cb-turn">
                                      <div class="cb-turn-top">
                                        <span
                                          class="cb-ago"
                                          title={new Date(entry.updatedAt).toLocaleString(ctx.locale.locale())}
                                        >
                                          {ago(entry.updatedAt, ctx.locale.locale())}
                                        </span>
                                        <Show when={entry.lastStatus}>
                                          {(status) => (
                                            <span
                                              class="cb-status"
                                              style={{ color: statusColor(status()) }}
                                              title={entry.lastError ?? ctx.t(statusKey(status()))}
                                            >
                                              {ctx.t(statusKey(status()))}
                                            </span>
                                          )}
                                        </Show>
                                        <Show when={cost()}>
                                          {(formatted) => <span class="cb-cost">{formatted()}</span>}
                                        </Show>
                                      </div>
                                      <Show when={entry.lastError}>
                                        {(error) => (
                                          <span class="cb-err" title={error()}>
                                            {error()}
                                          </span>
                                        )}
                                      </Show>
                                    </div>
                                  </td>
                                  <td class="cb-td" onClick={(event) => event.stopPropagation()}>
                                    <div class="cb-actions">
                                      <Show when={entry.sessionID}>
                                        {(sessionID) => (
                                          <button
                                            type="button"
                                            class="cb-btn"
                                            aria-current={current() ? "true" : undefined}
                                            title={ctx.t("action.session.title", { session: sessionID() })}
                                            onClick={() => openMirror(sessionID())}
                                          >
                                            <ctx.ui.Icon name="square-arrow-top-right" size="small" />
                                            <span>{ctx.t("action.session")}</span>
                                          </button>
                                        )}
                                      </Show>
                                      <button
                                        type="button"
                                        class="cb-btn"
                                        title={Cli.resumeCommand(entry.cli, entry.cwd, entry.conversationId)}
                                        onClick={() => copyResume(entry)}
                                      >
                                        <ctx.ui.Icon name={copied() ? "check" : "copy"} size="small" />
                                        <span>{copied() ? ctx.t("action.resume.copied") : ctx.t("action.resume")}</span>
                                      </button>
                                    </div>
                                  </td>
                                </tr>
                              )
                            }}
                          </For>
                        </tbody>
                      </table>
                    </div>
                  </Show>
                </Show>
              </Show>
            </Show>
          </div>
        }
      >
        {(entry) => (
          <div class="cb-pane">
            <div class="cb-pane-head">
              <Show when={entry().title}>
                {(title) => <div class="cb-pane-name" title={title()}>{title()}</div>}
              </Show>
              <div class="cb-pane-top">
                <button type="button" class="cb-pane-back" aria-label={ctx.t("pane.back.label")} onClick={closePane}>
                  <ctx.ui.Icon name="arrow-left" size="small" />
                  <span>{ctx.t("pane.back")}</span>
                </button>
                <div class="cb-pane-title">
                  <span class="cb-cli">{entry().cli}</span>
                  <span class="cb-pane-cwd" title={entry().cwd}>
                    {compactPath(entry().cwd)}
                  </span>
                  <Show when={entry().model}>
                    {(model) => (
                      <span class="cb-pane-cwd" title={model()}>
                        {model()}
                      </span>
                    )}
                  </Show>
                </div>
              </div>
              <div class="cb-pane-idrow">
                <button
                  type="button"
                  class="cb-pane-id"
                  title={ctx.t("pane.id.copyTitle", { id: entry().conversationId })}
                  aria-label={ctx.t("pane.id.copy", { id: entry().conversationId })}
                  onClick={() => copyConversationId(entry().conversationId)}
                >
                  {entry().conversationId}
                </button>
                <Show when={entry().lastStatus}>
                  {(status) => (
                    <span class="cb-pane-status" style={{ color: statusColor(status()) }}>
                      {ctx.t(statusKey(status()))}
                    </span>
                  )}
                </Show>
                <Show when={formatCost(entry().lastCostUsd)}>
                  {(cost) => <span class="cb-pane-cost">{cost()}</span>}
                </Show>
              </div>
            </div>

            <div class="cb-transcript" ref={transcriptEl} aria-live="polite" aria-label={ctx.t("transcript.label")}>
              <Show
                when={transcriptState() !== "loading"}
                fallback={
                  <div class="cb-note">
                    <ctx.ui.Loader size="large" />
                  </div>
                }
              >
                <Show when={transcriptState() === "error"}>
                  <div class="cb-note" role="alert">
                    {ctx.t("transcript.error")}
                  </div>
                </Show>
                <Show when={transcriptState() === "ready" && turns().length === 0}>
                  <div class="cb-unavail">{ctx.t("transcript.empty")}</div>
                </Show>
                <For each={turns()}>
                  {(turn) => (
                    <>
                      <div class="cb-msg">
                        <div class="cb-msg-role">{ctx.t("role.you")}</div>
                        <pre class="cb-msg-text">{turn.prompt}</pre>
                      </div>
                      <Show when={turn.answer.length > 0}>
                        <div class="cb-msg">
                          <div class="cb-msg-role">{entry().cli}</div>
                          <pre class="cb-msg-text">{turn.answer}</pre>
                        </div>
                      </Show>
                    </>
                  )}
                </For>
                <Show when={running() && tail().length > 0}>
                  <div class="cb-msg">
                    <div class="cb-msg-role">{entry().cli}</div>
                    <pre class="cb-msg-text">{tail()}</pre>
                  </div>
                </Show>
              </Show>
            </div>

            <Show when={paneApprovals().length > 0}>
              <div class="cb-approvals" aria-label={ctx.t("approval.section")}>
                <For each={paneApprovals()}>
                  {(approval) => (
                    <div class="cb-approval" role="group" aria-label={ctx.t("approval.label", { tool: approval.tool })}>
                      <div class="cb-approval-head">
                        <span class="cb-approval-tool">{approval.tool}</span>
                        <span class="cb-approval-title">{approval.summary}</span>
                      </div>
                      <code class="cb-approval-preview">
                        {approval.summary.length > 0 ? approval.summary : ctx.t("approval.none")}
                      </code>
                      <div class="cb-approval-actions">
                        <button type="button" class="cb-btn" onClick={() => void decide(approval.id, "allow")}>
                          {ctx.t("approval.allow")}
                        </button>
                        <button
                          type="button"
                          class="cb-btn"
                          title={ctx.t("approval.always.title")}
                          onClick={() => void decide(approval.id, "always")}
                        >
                          {ctx.t("approval.always")}
                        </button>
                        <button type="button" class="cb-btn" onClick={() => void decide(approval.id, "deny")}>
                          {ctx.t("approval.deny")}
                        </button>
                      </div>
                    </div>
                  )}
                </For>
              </div>
            </Show>

            <Show when={grants().length > 0}>
              <details class="cb-allowlist">
                <summary>{ctx.t("allowlist.summary", { count: grants().length })}</summary>
                <For each={grants()}>
                  {(grant) => (
                    <div class="cb-allow-row">
                      <code title={grant.key}>{grant.key}</code>
                      <button type="button" class="cb-btn" onClick={() => void revoke(grant.key)}>
                        {ctx.t("allowlist.revoke")}
                      </button>
                    </div>
                  )}
                </For>
              </details>
            </Show>

            <div class="cb-composer">
              <Show when={runError()}>
                {(error) => (
                  <div class="cb-inline-err" role="alert">
                    {error()}
                  </div>
                )}
              </Show>
              <div class="cb-composer-row">
                <textarea
                  class="cb-textarea"
                  placeholder={ctx.t("composer.placeholder")}
                  aria-label={ctx.t("composer.label")}
                  disabled={running()}
                  value={compose()}
                  onInput={(event) => setCompose(event.currentTarget.value)}
                  onKeyDown={onComposerKeyDown}
                />
                <Show
                  when={running()}
                  fallback={
                    <button
                      type="button"
                      class="cb-send-btn"
                      disabled={compose().trim().length === 0}
                      onClick={() => void send()}
                    >
                      {ctx.t("composer.send")}
                    </button>
                  }
                >
                  <button
                    type="button"
                    class="cb-send-btn"
                    title={ctx.t("composer.stop.title")}
                    onClick={() => void stop()}
                  >
                    {ctx.t("composer.stop")}
                  </button>
                </Show>
              </div>
              <Show when={running()}>
                <span class="cb-elapsed" aria-live="polite">
                  {ctx.t("composer.running", { elapsed: elapsed(elapsedSec()) })}
                </span>
              </Show>
            </div>
          </div>
        )}
      </Show>
    </ErrorBoundary>
  )
}
