import { Command, MenuItem, Style, type Plugin } from "@opencode/plugin/gui"
import { BuiltinPanel } from "@opencode/plugin/gui/builtin"
import type CliBridge from "./index"
import { CliPanel } from "./panel"
import styles from "./style.css?inline"

const TAB = "main"

const setup: Plugin.Setup<typeof CliBridge> = (ctx) => {
  ctx.add(Style, styles)

  // The panel is transient, so its tab appears only once open: without this item the side region's + menu never offers
  // it and the only way in is the command, which a person who does not know it cannot find.
  ctx.add(
    MenuItem,
    () => {
      const session = ctx.sessions.current()

      if (!session) return undefined

      return {
        id: "sessions",
        menu: "session.panel" as const,
        title: ctx.t("tab.title"),
        icon: "terminal" as const,
        order: 60,
        opened: ctx.layout.state(`${ctx.id}:${TAB}`, session) !== "closed",
        run: () => ctx.layout.open(`${ctx.id}:${TAB}`, session),
      }
    },
  )

  ctx.add(
    Command,
    (): Command => ({
      id: "sessions",
      title: ctx.t("command.title"),
      description: ctx.t("command.description"),
      group: ctx.t("command.category.view"),
      section: "session",
      // The panel shows one session's mirror state and starts turns in that session's directory.
      enabled: ctx.sessions.current() !== undefined,
      run: () => {
        const session = ctx.sessions.current()

        if (!session) return

        ctx.layout.toggle(`${ctx.id}:${TAB}`, session)
      },
    }),
  )

  ctx.add(BuiltinPanel, {
    id: TAB,
    region: "side",
    transient: true,
    mobile: { title: ctx.t("tab.title"), order: 60, kind: "tab", icon: "terminal" },
    list: (input) =>
      input.open.includes(TAB)
        ? [
            {
              id: TAB,
              title: ctx.t("tab.title"),
              label: () => (
                <div class="flex min-w-0 items-center gap-1.5">
                  <ctx.ui.Icon name="terminal" class="shrink-0" />
                  <span class="truncate">{ctx.t("tab.title")}</span>
                </div>
              ),
            },
          ]
        : [],
    render: (props) => <CliPanel session={props.session} />,
  })
}

export default setup
