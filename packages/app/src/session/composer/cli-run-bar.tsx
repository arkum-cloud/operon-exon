import { Popover } from "@kobalte/core/popover"
import { Cli } from "@opencode/schema/cli"
import { Icon } from "@opencode/ui/icon"
import { IconButton } from "@opencode/ui/icon-button"
import { MenuScroll } from "@opencode/ui/menu-scroll"
import { createOverlayFocus } from "@opencode/ui/context/overlay-focus"
import { SessionProgressIndicatorV2 } from "@opencode/session-ui/v2/session-progress-indicator-v2"
import { Key } from "@solid-primitives/keyed"
import { createEffect, createMemo, createSignal, onCleanup, Show } from "solid-js"
import { createStore } from "solid-js/store"
import { useNavigate } from "@solidjs/router"
import { useLanguage } from "@/runtime/i18n/language"
import { useData, useServer } from "@/runtime/server/current"
import { useServerSDK } from "@/runtime/server/client"
import { sessionHref } from "@/shell/routes/session"
import { composerLanePlacement, useComposerLaneAlignment } from "./composer-lane"
import { formatElapsed } from "./activity-chips"
import { cliRunName, cliRunSummary, cliRunTail, composerCliRuns } from "./cli-runs"

export function CliRunBar(props: { sessionID: () => string | undefined; directory: () => string }) {
  const server = useServerSDK()
  const serverCtx = useServer()
  const data = useData()
  const language = useLanguage()
  const navigate = useNavigate()
  const alignment = useComposerLaneAlignment()
  const overlayFocus = createOverlayFocus()
  const [state, setState] = createStore({ open: false })

  let trigger: HTMLButtonElement | undefined

  const [runs, setRuns] = createSignal<Cli.RunSnapshot[]>([])
  const [now, setNow] = createSignal(Date.now())

  createEffect(() => {
    const sessionID = props.sessionID()

    if (!sessionID) {
      setRuns([])

      return
    }

    let alive = true
    const rpc = server.api.rpc(Cli.Definition)
    const location = { directory: props.directory() }

    const refresh = () => {
      rpc
        .runs({}, { location })
        .then((list) => {
          if (alive) setRuns(composerCliRuns(list, sessionID))
        })
        .catch(() => undefined)
    }

    refresh()
    const unsub = rpc.events.on("changed", refresh)

    onCleanup(() => {
      alive = false
      unsub()
      setRuns([])
    })
  })

  createEffect(() => {
    if (runs().length === 0) return
    setNow(Date.now())
    const timer = setInterval(() => setNow(Date.now()), 1000)
    onCleanup(() => clearInterval(timer))
  })

  const summary = createMemo(() => cliRunSummary(runs()))

  return (
    <Show when={summary()}>
      {(sum) => (
        <div data-component="cli-run-bar" class="flex min-w-0 shrink items-center">
          <Popover
            open={state.open}
            onOpenChange={(open) => {
              overlayFocus.openChanged(open)
              setState("open", open)
            }}
            placement={composerLanePlacement(alignment())}
            gutter={8}
          >
            <Popover.Trigger
              ref={trigger}
              as="button"
              type="button"
              data-composer-pill
              data-slot="cli-run-pill"
              aria-haspopup="dialog"
              aria-label={language.plural("session.running.cli.open", runs().length)}
            >
              <span data-composer-pill-icon class="flex size-4 shrink-0 items-center justify-center">
                <SessionProgressIndicatorV2 />
              </span>
              <bdi>{sum().cli}</bdi>
              <Show when={sum().extra > 0}>
                <span class="text-v2-text-text-muted">+{sum().extra}</span>
              </Show>
              <span class="text-[11px] tabular-nums whitespace-nowrap text-v2-text-text-muted">
                {formatElapsed(now() - sum().startedAt, language.t)}
              </span>
            </Popover.Trigger>
            <Popover.Portal>
              <Popover.Content
                data-slot="cli-run-panel"
                data-composer-pill-panel
                aria-label={language.plural("session.running.cli.open", runs().length)}
                onCloseAutoFocus={(event) => overlayFocus.restore(event, trigger)}
              >
                <MenuScroll viewportClass="p-1">
                  <Key each={runs()} by="runId">
                    {(run) => {
                      const name = () => cliRunName(run(), (id) => data.session.get(id)?.title)

                      const canNavigate = () => run().mirrorSessionID !== undefined

                      return (
                        <div class="flex items-center gap-1 rounded-[4px]">
                          <button
                            type="button"
                            disabled={!canNavigate()}
                            aria-label={
                              canNavigate()
                                ? language.t("session.running.cli.row", { cli: run().cli })
                                : language.t("session.running.cli.noSession", { cli: run().cli })
                            }
                            class="flex min-w-0 flex-1 items-center gap-2 rounded-[4px] px-1.5 py-1 text-left disabled:opacity-50"
                            onClick={() => {
                              const mirrorID = run().mirrorSessionID

                              if (!mirrorID) return
                              navigate(sessionHref(serverCtx.key, mirrorID))
                              setState("open", false)
                            }}
                          >
                            <span class="flex min-w-0 flex-1 flex-col gap-0.5">
                              <span class="flex min-w-0 items-center gap-2">
                                <span class="min-w-0 flex-1 truncate text-[13px] leading-[var(--line-height-base)] tracking-[-0.04px]">
                                  <bdi>{name()}</bdi>
                                </span>
                                <span
                                  dir="ltr"
                                  class="shrink-0 text-[11px] tabular-nums whitespace-nowrap text-v2-text-text-muted"
                                >
                                  {formatElapsed(now() - run().startedAt, language.t)}
                                </span>
                              </span>
                              <Show when={cliRunTail(run())}>
                                {(tail) => (
                                  <span
                                    dir="auto"
                                    class="block truncate text-[11px] leading-[var(--line-height-base)] text-v2-text-text-muted"
                                  >
                                    {tail()}
                                  </span>
                                )}
                              </Show>
                            </span>
                          </button>
                          <IconButton
                            type="button"
                            size="small"
                            variant="ghost-muted"
                            icon={<Icon name="close" />}
                            aria-label={language.t("session.running.cli.stop", { cli: run().cli })}
                            onClick={(event) => {
                              event.stopPropagation()
                              server.api
                                .rpc(Cli.Definition)
                                .close({ runId: run().runId, kill: true })
                                .catch(() => undefined)
                            }}
                          />
                        </div>
                      )
                    }}
                  </Key>
                </MenuScroll>
              </Popover.Content>
            </Popover.Portal>
          </Popover>
        </div>
      )}
    </Show>
  )
}
