import { Cli } from "@opencode/schema/cli"
import { Icon } from "@opencode/ui/icon"
import { IconButton } from "@opencode/ui/icon-button"
import { SessionProgressIndicatorV2 } from "@opencode/session-ui/v2/session-progress-indicator-v2"
import { Key } from "@solid-primitives/keyed"
import { createEffect, createSignal, onCleanup, Show } from "solid-js"
import { useLanguage } from "@/runtime/i18n/language"
import { useServerSDK } from "@/runtime/server/client"
import { formatElapsed } from "./activity-chips"
import { runningCliRuns } from "./cli-runs"

export function CliRunBar(props: { sessionID: () => string | undefined; directory: () => string }) {
  const server = useServerSDK()
  const language = useLanguage()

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
          if (alive) setRuns(runningCliRuns(list, sessionID))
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

  return (
    <Show when={runs().length > 0}>
      <Key each={runs()} by="runId">
        {(run) => (
          <div
            data-composer-pill
            data-slot="cli-run-pill"
            aria-label={language.t("session.running.cli.turn", { cli: run().cli })}
          >
            <span data-composer-pill-icon class="flex size-4 shrink-0 items-center justify-center">
              <SessionProgressIndicatorV2 />
            </span>
            <bdi>{run().cli}</bdi>
            <span class="text-[11px] tabular-nums whitespace-nowrap text-v2-text-text-muted">
              {formatElapsed(now() - run().startedAt, language.t)}
            </span>
            <IconButton
              type="button"
              size="small"
              variant="ghost-muted"
              icon={<Icon name="close" />}
              aria-label={language.t("session.running.cli.stop", { cli: run().cli })}
              onClick={() => {
                server.api
                  .rpc(Cli.Definition)
                  .close({ runId: run().runId, kill: true })
                  .catch(() => undefined)
              }}
            />
          </div>
        )}
      </Key>
    </Show>
  )
}
