import { For, Show, createEffect, createMemo, createRenderEffect, createSignal, onCleanup, type Accessor, type JSX } from "solid-js"
import { createStore } from "solid-js/store"
import { createMediaQuery } from "@solid-primitives/media"
import { createEventListener } from "@solid-primitives/event-listener"
import { createResizeObserver } from "@solid-primitives/resize-observer"
import { Tabs } from "@opencode/ui/tabs"
import { IconButton } from "@opencode/ui/icon-button"
import { Icon } from "@opencode/ui/icon"
import { ResizeHandle } from "@opencode/ui/resize-handle"
import { Mark } from "@opencode/ui/logo"
import { Keybind } from "@opencode/ui/keybind"
import { Tooltip } from "@opencode/ui/tooltip"
import { Menu } from "@opencode/ui/menu"
import {
  type MountedSession,
  type SessionScreen,
  type PanelSidebar,
  type SessionPanelMenuItem,
} from "@opencode/plugin/gui"
import { useCommand } from "@/shell/commands/command"
import { guardClosingFocus } from "@/shell/panel-motion"
import { useLanguage } from "@/runtime/i18n/language"
import { same } from "@/runtime/persistence/equality"
import { useLayout } from "@/shell/state/layout"
import { useSessionLayout } from "@/session/session-layout"
import type { SessionPane } from "@/shell/state/session-tabs"
import { paneGeometry, type Box, type PaneDivider } from "./pane-geometry"
import type { Sizing } from "@/session/helpers"
import { PanelTrigger } from "./panel-trigger"
import { createSessionPanelMenuEntries, type SessionPanelMenuEntry } from "./panel-menu"
import { RegionContent, type Region, type RegionPane } from "./panels"
import { PluginSlot } from "./render"
import { createTabStripScroll } from "./tab-strip-scroll"
import { createTabStripWidths } from "./tab-strip-widths"
import { closedTabsModifier, type ClosedSideTab } from "./closed-tabs"
import { ClosedTabsSection, createDeferredMenu, NewTabButton } from "./closed-tabs-view"
import { selectDeferredMenuOpen } from "./deferred-menu-machine"
import type { PaneDrag } from "./pane-drag"

const PANE_HEIGHT_MIN = 120
const PANE_WIDTH_MIN = 200

/** The side region: its tree of panes, and the inner sidebar. */
export function SideRegion(props: {
  view: MountedSession
  screen: SessionScreen
  region: Region
  sidebar: PanelSidebar
  present?: boolean
  size: Sizing
  /**
   * The width the contents keep, the side region's open width, which a close keeps as the far end of its travel. Set
   * on the content box alone: an inherited custom property on an ancestor restyled every element in the region, the
   * review's diffs included, on every frame of a resize drag.
   */
  contentWidth: Accessor<string>
  drag: PaneDrag
  /** The session's review toggle, at the end of the first pane's strip. */
  toggle?: JSX.Element
}) {
  const layout = useLayout()
  const language = useLanguage()
  const { view, params } = useSessionLayout()

  const isDesktop = createMediaQuery("(min-width: 768px)")
  const tabsOpen = createMemo(() => isDesktop() && view().side.opened())
  const tabsVisible = createMemo(() => tabsOpen() || !!props.present)
  // Once shown, the contents stay mounted while the region is hidden, so reopening doesn't rebuild them mid-flight.
  const contentMounted = createMemo<boolean>((mounted) => mounted || tabsVisible(), false)
  const panelWidth = createMemo(() => (tabsVisible() ? "auto" : "0px"))

  // Opening the side region with no tabs shows a new tab view, once per opening and session (`new-tab-machine.ts`).
  createRenderEffect(() => props.region.syncSideOpen(tabsOpen() && layout.ready()))
  onCleanup(() => props.region.syncSideOpen(false))

  const [root, setRoot] = createSignal<HTMLElement>()

  // The pane that carries the plugins' strip actions and the empty state: the first one holding a tab, since an empty
  // pane is not drawn.
  const primary = createMemo(
    () => props.region.panes().find((id) => props.region.pane(id).entries().length > 0) ?? props.region.panes()[0],
  )

  guardClosingFocus({
    root,
    closing: () => !tabsOpen() && tabsVisible(),
    target: () => document.querySelector<HTMLElement>('[data-slot="session-panel-launcher"] button') ?? undefined,
  })

  return (
    <Show when={isDesktop() && !!params.id}>
      <aside
        ref={setRoot}
        id="review-panel"
        data-focus-scope
        tabIndex={-1}
        aria-label={language.t("session.panel.reviewAndFiles")}
        aria-hidden={!tabsOpen()}
        data-focused={props.region.focus.focused() || undefined}
        class="relative h-full shrink-0 min-w-0 flex overflow-hidden bg-v2-background-bg-base rounded-[10px] shadow-[var(--v2-elevation-raised)] outline-none"
        classList={{ "flex-1": tabsVisible() }}
        style={{ width: panelWidth() }}
      >
        {/* Takes the pointer while the panel closes. Inherited pointer-events or inert would restyle every element in
            the panel when they flip; once closed, the screen skips the region with content-visibility instead. */}
        <div class="absolute inset-0 z-50" classList={{ hidden: tabsOpen() || !tabsVisible() }} />
        <Show when={contentMounted()}>
          <div
            data-slot="session-review-content"
            class="h-full flex shrink-0 contain-strict"
            style={{ width: `var(--panel-hold-width, ${props.contentWidth()})` }}
          >
            <PaneArea
              region={props.region}
              view={props.view}
              screen={props.screen}
              sidebar={props.sidebar}
              shown={tabsOpen}
              present={tabsVisible}
              animate={() => !props.size.active()}
              drag={props.drag}
              size={props.size}
              primary={primary}
              toggle={props.toggle}
            />
          </div>
        </Show>
      </aside>
    </Show>
  )
}

/** One pane: its tab strip with the "+" menu, the new tab view, and the tab it shows. */
export function PaneTabs(props: {
  pane: RegionPane
  region: Region
  view: MountedSession
  screen: SessionScreen
  sidebar: PanelSidebar
  /** The pane is on screen. */
  shown: Accessor<boolean>
  /** The pane stays rendered, e.g. while it animates closed. */
  present: Accessor<boolean>
  animate: Accessor<boolean>
  drag: PaneDrag
  /** Shows the empty state while the pane selects nothing. */
  placeholder?: boolean
  /** Renders the plugins' strip actions and keeps room for the session's review toggle. */
  actions?: boolean
  /** Controls after the strip, e.g. the bottom pane's hide button. */
  end?: JSX.Element
  toggle?: JSX.Element
}) {
  const language = useLanguage()
  const { tabs } = useSessionLayout()
  const menu = createSessionPanelMenuEntries()
  const primary = createMemo(() => menu().find((entry) => entry.item.primary))
  const launchers = createMemo(() => menu().filter((entry) => !entry.item.primary && !entry.item.opened))

  // The next tab of the chosen entry's plugin lands in this pane. Menu entries and tabs are both keyed `${plugin}:…`.
  const target = (key: string) => tabs().target(props.pane.id, key.slice(0, key.indexOf(":")))

  const closed = {
    get entries() {
      return props.region.recent()
    },
    onReopen: (key: string) => props.region.reopen(key, props.pane.id),
  }

  const modifier = closedTabsModifier()

  // The tab a right click opened the tab menu on, and where. One menu serves the strip: a menu around each trigger
  // would register the tab in the menu's item collection instead of the strip's.
  const [tabMenu, setTabMenu] = createStore({ open: false, key: "", x: 0, y: 0 })

  const closable = createMemo(() =>
    props.pane.keys().filter((key) => {
      const tab = props.region.entry(key)?.tab

      return !!tab && !tab.pinned && tab.closable !== false
    }),
  )

  // A tab splits off only while its pane has another, or the pane would close; the bottom pane never splits.
  const splittable = createMemo(() => props.pane.id !== "bottom" && props.pane.keys().length > 1)

  // Without a new tab item, "+" opens a host-owned new tab view listing the launchers, as ⌘T does inside the region.
  const current = createMemo(() => props.region.shownNewTab(props.pane.id))

  // The control a plugin draws in the New tab view to take the keyboard, such as the browser's address field.
  const [newTabField, setNewTabField] = createSignal<{ focus(): void }>()

  // A New tab the person asked for gives the keyboard to that control once it renders and the region stops moving: a
  // region that slides open takes no focus until it lands. Without such a control, focus stays.
  createEffect(() => {
    const field = newTabField()

    if (!field || current() === undefined || !props.region.newTabFocus(props.pane.id)) return
    props.region.settled(() => {
      if (newTabField() !== field || !props.region.newTabFocus(props.pane.id)) return
      field.focus()
      props.region.newTabFocused()
    })
  })

  // What the New tab view's plugin slots get: a tab a plugin opens from there lands in this pane.
  const newTab = {
    get session() {
      return props.view
    },
    get screen() {
      return props.screen
    },
    target: (plugin: string) => tabs().target(props.pane.id, plugin),
    autofocus(control: { focus(): void }) {
      setNewTabField(() => control)

      return () => setNewTabField((field) => (field === control ? undefined : field))
    },
  }

  const add = () => props.region.openNewTab(props.pane.id)

  const closePane = () => {
    props.region.newTabs(props.pane.id).forEach((entry) => props.region.dismissNewTab(entry))
    closable().forEach((key) => props.region.close(key))
    // A pane closes by itself once its last tab does; one that never held a tab, or keeps a tab it cannot close, needs this.
    tabs().closePane(props.pane.id)
  }

  let selectionEvent: Event | undefined

  return (
    <Tabs
      data-pane-content={props.pane.id}
      value={current() ?? props.pane.active() ?? "empty"}
      onChange={(value) => {
        // Kobalte selects the first tab while triggers register, including while the "+" click is still dispatching.
        // Only input on a tab selects one; the region owns fallback selection.
        if (
          !selectionEvent ||
          selectionEvent.eventPhase === Event.NONE ||
          !(selectionEvent.target instanceof Element) ||
          !selectionEvent.target.closest('[role="tab"]')
        )
          return

        if (props.region.newTabs(props.pane.id).includes(value)) return props.region.selectNewTab(props.pane.id, value)
        props.region.select(value)
      }}
    >
      <div class="session-review-v2-tabs-bar sticky top-0 shrink-0 flex items-center">
        <Tabs.List
          data-pane-strip={props.pane.id}
          ref={(el: HTMLDivElement) => {
            createEventListener(el, ["pointerdown", "click", "keydown"], (event) => (selectionEvent = event), {
              capture: true,
            })
            // Kobalte moves Tab to the strip's last tabbable, which skips "+"; the browser's own order is right.
            createEventListener(el, "keydown", (event) => event.key === "Tab" && event.stopPropagation(), {
              capture: true,
            })
            onCleanup(createTabStripScroll({ el, lead: props.pane.lead }))
            onCleanup(createTabStripWidths(el))
          }}
          onContextMenu={(event: MouseEvent) => {
            const key =
              event.target instanceof Element
                ? event.target.closest<HTMLElement>("[data-pane-tab]")?.dataset.paneTab
                : undefined

            // A label's own context menu, such as a terminal's, handles the click first.
            if (!key || event.defaultPrevented) return
            event.preventDefault()
            setTabMenu({ open: true, key, x: event.clientX, y: event.clientY })
          }}
        >
          <For each={props.pane.keys()}>
            {(key) => (
              <Show when={props.region.entry(key)}>
                {(entry) => (
                  <PanelTrigger
                    value={key}
                    plugin={entry().plugin}
                    tab={entry().tab}
                    session={props.view}
                    active={props.pane.active() === key}
                    preview={tabs().preview() === key}
                    dragging={props.drag.dragging() === key}
                    onDragStart={(event) => props.drag.start(event, key, entry().tab.title)}
                    onClose={props.region.close}
                    onPromote={(value) => void tabs().open(value)}
                  />
                )}
              </Show>
            )}
          </For>
          <For each={props.region.newTabs(props.pane.id)}>
            {(id) => (
              <Tabs.Trigger
                value={id}
                class="group"
                onMiddleClick={() => props.region.dismissNewTab(id)}
                closeButton={
                  <IconButton
                    size="small"
                    variant="ghost-muted"
                    onPointerDown={(event) => {
                      event.preventDefault()
                      event.stopPropagation()
                    }}
                    onClick={(event) => {
                      event.preventDefault()
                      event.stopPropagation()
                      props.region.dismissNewTab(id)
                    }}
                    icon={<Icon name="close" />}
                    aria-label={language.t("common.closeTab")}
                  />
                }
                hideCloseButton
              >
                {language.t("session.tab.new")}
              </Tabs.Trigger>
            )}
          </For>
          <div class="h-full shrink-0 sticky end-0 z-10 flex items-center justify-center bg-v2-background-bg-base">
            <Show
              when={primary() ?? (launchers().length === 0 && menu().length === 1 ? menu()[0] : undefined)}
              fallback={
                <Show
                  when={launchers().length > 0}
                  fallback={
                    <Show when={menu().length > 1}>
                      <AddMenu items={menu()} onChoose={target} />
                    </Show>
                  }
                >
                  <Show
                    when={modifier}
                    fallback={
                      <Tooltip value={language.t("session.tab.add")} placement="bottom" class="flex items-center">
                        <IconButton
                          icon={<Icon name="plus" />}
                          variant="ghost-muted"
                          size="large"
                          onClick={add}
                          aria-label={language.t("session.tab.add")}
                        />
                      </Tooltip>
                    }
                  >
                    {(key) => (
                      <NewTabButton
                        modifier={key()}
                        entries={closed.entries}
                        onReopen={closed.onReopen}
                        onNewTab={add}
                      />
                    )}
                  </Show>
                </Show>
              }
            >
              {(entry) => <AddButton item={entry().item} onChoose={() => target(entry().key)} />}
            </Show>
          </div>
        </Tabs.List>
        <Menu
          open={tabMenu.open}
          onOpenChange={(open) => setTabMenu("open", open)}
          modal={false}
          placement="bottom-start"
          gutter={0}
          getAnchorRect={() => ({ x: tabMenu.x, y: tabMenu.y, width: 0, height: 0 })}
        >
          <Menu.Portal>
            <Menu.Content>
              <Menu.Item disabled={!closable().includes(tabMenu.key)} onSelect={() => props.region.close(tabMenu.key)}>
                {language.t("common.closeTab")}
              </Menu.Item>
              <Menu.Item
                disabled={!closable().some((key) => key !== tabMenu.key)}
                onSelect={() => {
                  const keep = tabMenu.key

                  closable().forEach((key) => key !== keep && props.region.close(key))
                }}
              >
                {language.t("session.tab.closeOthers")}
              </Menu.Item>
              <Menu.Item disabled={!splittable()} onSelect={() => tabs().split(tabMenu.key, props.pane.id, "row")}>
                {language.t("session.tab.splitRight")}
              </Menu.Item>
              <Menu.Item disabled={!splittable()} onSelect={() => tabs().split(tabMenu.key, props.pane.id, "column")}>
                {language.t("session.tab.splitDown")}
              </Menu.Item>
            </Menu.Content>
          </Menu.Portal>
        </Menu>
        <div
          data-slot="session-side-panel-actions"
          class="session-review-v2-open-in-app-slot h-[var(--tabs-bar-height)] shrink-0 flex items-center gap-2 pe-[var(--session-header-inset-end,12px)]"
          onPointerDown={(event) => event.stopPropagation()}
          onClick={(event) => event.stopPropagation()}
        >
          <Show when={props.actions}>
            <PluginSlot
              at="session.panel.end"
              input={{
                get session() {
                  return props.view
                },
                get screen() {
                  return props.screen
                },
              }}
            />
          </Show>
          {props.end}
          <Show
            when={props.pane.id !== "bottom"}
            fallback={
              <Show when={props.actions && props.present()}>
                <div class="size-7 shrink-0">{props.toggle}</div>
              </Show>
            }
          >
            <ClosePaneButton onClose={closePane} />
            <Show when={props.actions && props.present()}>
              <div class="size-7 shrink-0">{props.toggle}</div>
            </Show>
          </Show>
        </div>
      </div>

      <Show when={current()}>
        {(id) => (
          <Tabs.Content value={id()} class="flex flex-col h-full overflow-hidden contain-strict">
            <Launchers
              items={launchers()}
              onChoose={target}
              closed={closed}
              top={<PluginSlot at="session.panel.new" input={newTab} />}
              list={<PluginSlot at="session.panel.new.list" input={newTab} />}
            />
          </Tabs.Content>
        )}
      </Show>
      <Show when={props.placeholder && !current() && props.pane.active() === undefined}>
        <Tabs.Content value="empty" class="flex flex-col h-full overflow-hidden contain-strict">
          {/* After + runs a primary item, its tab owns the empty pane until it arrives. The launchers list only in a
              New tab, not in a pane with no tabs. */}
          <Show when={!primary()}>
            <div class="relative pt-2 flex-1 min-h-0 overflow-hidden">
              <div class="h-full px-6 pb-42 -mt-4 flex flex-col items-center justify-center text-center gap-6">
                <Mark class="w-14 opacity-10" />
                <div class="text-14-regular text-text-weak max-w-56">{language.t("session.files.selectToOpen")}</div>
              </div>
            </div>
          </Show>
        </Tabs.Content>
      </Show>
      {/* Kept mounted under the new tab view, so terminals and editors keep their state. */}
      <div class="contents" classList={{ hidden: !!current() }} inert={!!current() || undefined}>
        <RegionContent
          pane={props.pane}
          view={props.view}
          screen={props.screen}
          frame={{
            shown: () => props.shown() && !current(),
            present: props.present,
            placement: () => "side",
            reserve: () => false,
            animate: props.animate,
            sidebar: props.sidebar,
          }}
        />
      </div>
    </Tabs>
  )
}

function ClosePaneButton(props: { onClose: () => void }): JSX.Element {
  const language = useLanguage()

  return (
    <Tooltip value={language.t("session.pane.close")} placement="bottom" class="flex items-center">
      <IconButton
        icon={<Icon name="close" />}
        variant="ghost-muted"
        size="large"
        onClick={props.onClose}
        aria-label={language.t("session.pane.close")}
      />
    </Tooltip>
  )
}

function AddButton(props: { item: SessionPanelMenuItem; onChoose: () => void }): JSX.Element {
  const command = useCommand()
  const keybind = createMemo(() => (props.item.keybind ? command.keybindParts(props.item.keybind) : []))

  return (
    <Tooltip
      value={
        <>
          {props.item.title}
          <Show when={keybind().length > 0}>
            <Keybind keys={keybind()} variant="neutral" />
          </Show>
        </>
      }
      placement="bottom"
      class="flex items-center"
    >
      <IconButton
        icon={<Icon name="plus" />}
        variant="ghost-muted"
        size="large"
        onClick={() => {
          props.onChoose()
          props.item.run()
        }}
        aria-label={props.item.title}
      />
    </Tooltip>
  )
}

function AddMenu(props: { items: readonly SessionPanelMenuEntry[]; onChoose: (key: string) => void }): JSX.Element {
  const language = useLanguage()
  const command = useCommand()
  const keys = createMemo(() => props.items.map((entry) => entry.key), [], { equals: same })
  const byKey = createMemo(() => new Map(props.items.map((entry) => [entry.key, entry.item])))

  const menu = createDeferredMenu<SessionPanelMenuEntry>({
    onChoose: (entry) => {
      props.onChoose(entry.key)
      entry.item.run()    },
  })

  return (
    <Tooltip value={language.t("session.tab.add")} placement="bottom" class="flex items-center">
      <Menu
        appearance="standard"
        modal={false}
        placement="bottom-start"
        gutter={4}
        open={selectDeferredMenuOpen(menu.state())}
        onOpenChange={(open) => menu.dispatch({ type: "open.change", open, available: true, defaultIntent: "menu" })}
      >
        <Menu.Trigger
          as={IconButton}
          icon={<Icon name="plus" />}
          variant="ghost-muted"
          size="large"
          aria-label={language.t("session.tab.add")}
          // The tablist redirects focus entering it to the selected
          // tab, which counts as focus-outside and closes the menu.
          onPointerDown={(event: PointerEvent) => event.preventDefault()}
        />
        <Menu.Portal>
          <Menu.Content onCloseAutoFocus={() => menu.dispatch({ type: "close.autofocus" })}>
            <For each={keys()}>
              {(key) => (
                <Show when={byKey().get(key)}>
                  {(item) => {
                    const keybind = createMemo(() => {
                      const bind = item().keybind

                      return bind ? command.keybindParts(bind) : []
                    })

                    return (
                      <Menu.Item
                        class="!gap-6"
                        onSelect={() => menu.dispatch({ type: "select", choice: { key, item: item() } })}
                        shortcut={
                          <Show when={keybind().length > 0}>
                            <Keybind keys={keybind()} variant="neutral" />
                          </Show>
                        }
                      >
                        <div class="flex items-center gap-2">
                          <Show when={item().icon}>{(icon) => <Icon name={icon()} />}</Show>
                          <span>{item().title}</span>
                        </div>
                      </Menu.Item>
                    )
                  }}
                </Show>
              )}
            </For>
          </Menu.Content>
        </Menu.Portal>
      </Menu>
    </Tooltip>
  )
}

/**
 * The new tab view: what plugins draw across its top, the + menu items as rows, what plugins list under them, then the
 * session's recently closed tabs.
 */
function Launchers(props: {
  items: readonly SessionPanelMenuEntry[]
  onChoose: (key: string) => void
  closed: { entries: readonly ClosedSideTab[]; onReopen: (key: string) => void }
  top: JSX.Element
  list: JSX.Element
}): JSX.Element {
  const keys = createMemo(() => props.items.map((entry) => entry.key), [], { equals: same })
  const byKey = createMemo(() => new Map(props.items.map((entry) => [entry.key, entry.item])))

  return (
    <>
      {props.top}
      <div data-scrollable class="flex-1 min-h-0 overflow-y-auto px-6">
        <div class="mx-auto flex max-w-[560px] flex-col gap-3 pt-12 pb-10">
          <For each={keys()}>
            {(key) => (
              <Show when={byKey().get(key)}>
                {(item) => <LauncherRow item={item()} onChoose={() => props.onChoose(key)} />}
              </Show>
            )}
          </For>
          {props.list}
          <ClosedTabsSection entries={props.closed.entries} onReopen={props.closed.onReopen} />
        </div>
      </div>
    </>
  )
}

function LauncherRow(props: { item: SessionPanelMenuItem; onChoose: () => void }): JSX.Element {
  const command = useCommand()
  const keybind = createMemo(() => (props.item.keybind ? command.keybindParts(props.item.keybind) : []))

  return (
    <button
      type="button"
      class="flex h-[41px] w-full items-center justify-between gap-4 rounded-[8px] border-[0.5px] border-v2-border-border-base bg-v2-background-bg-layer-01 px-3.5 text-start hover:bg-v2-background-bg-layer-02"
      // The new tab view stays until the tab the item opens selects itself, so nothing shows in between.
      onClick={() => {
        props.onChoose()
        props.item.run()
      }}
    >
      <span class="flex min-w-0 items-center gap-2 text-[13px] font-[440] leading-[var(--line-height-compact)] tracking-[-0.04px]">
        <Show when={props.item.icon}>
          {(icon) => <Icon name={icon()} class="text-v2-icon-icon-muted" />}
        </Show>
        <span class="shrink-0 text-v2-text-text-base">{props.item.title}</span>
        <Show when={props.item.description}>
          {(description) => <span class="truncate text-v2-text-text-muted">{description()}</span>}
        </Show>
      </span>
      <Show when={keybind().length > 0}>
        <Keybind keys={keybind()} variant="neutral" />
      </Show>
    </button>
  )
}
type AreaProps = {
  region: Region
  view: MountedSession
  screen: SessionScreen
  sidebar: PanelSidebar
  shown: Accessor<boolean>
  present: Accessor<boolean>
  animate: Accessor<boolean>
  drag: PaneDrag
  size: Sizing
  primary: Accessor<SessionPane | undefined>
  /** The review toggle, shown in the primary pane's strip once the panel settles open. */
  toggle?: JSX.Element
}

const percent = (value: number) => `${value * 100}%`

/**
 * The side region's panes. Each pane is placed by its box instead of nested in the tree, and listed by id, so a pane
 * keeps its DOM, and the terminals and editors mounted in it, when a split or a close reshapes the tree around it.
 */
function PaneArea(props: AreaProps) {
  const [area, setArea] = createStore({ width: 0, height: 0 })
  let element: HTMLDivElement | undefined

  createResizeObserver(
    () => element,
    ({ width, height }) => setArea({ width, height }),
  )

  // An empty pane takes no room, unless it shows a New tab view.
  const geometry = createMemo(() =>
    paneGeometry(props.region.layout(), (id) => props.region.pane(id).entries().length > 0 || props.region.newTab(id)),
  )

  const panes = createMemo(() => geometry().panes.map((pane) => pane.id), [], { equals: same })
  const dividers = createMemo(() => geometry().dividers.map((divider) => divider.id), [], { equals: same })

  return (
    <div
      ref={(el) => (element = el)}
      class="relative min-w-0 h-full flex-1 overflow-hidden bg-v2-background-bg-base"
    >
      <For each={panes()}>
        {(id) => <PaneLeaf {...props} id={id} box={() => geometry().panes.find((pane) => pane.id === id)?.box} />}
      </For>
      <For each={dividers()}>
        {(id) => (
          <PaneDividerView
            divider={() => geometry().dividers.find((divider) => divider.id === id)}
            area={area}
            region={props.region}
            size={props.size}
          />
        )}
      </For>
    </div>
  )
}

function PaneLeaf(props: AreaProps & { id: SessionPane; box: Accessor<Box | undefined> }) {
  const style = () => {
    const box = props.box()

    return box
      ? { left: percent(box.x), top: percent(box.y), width: percent(box.w), height: percent(box.h) }
      : { display: "none" }
  }

  return (
    <div
      data-slot="session-side-pane"
      data-pane={props.id}
      class="absolute min-w-0 min-h-0 bg-v2-background-bg-base"
      style={style()}
    >
      <PaneTabs
        pane={props.region.pane(props.id)}
        region={props.region}
        view={props.view}
        screen={props.screen}
        sidebar={props.sidebar}
        shown={props.shown}
        present={props.present}
        animate={props.animate}
        placeholder={props.primary() === props.id}
        actions={props.primary() === props.id}
        toggle={props.primary() === props.id ? props.toggle : undefined}
        drag={props.drag}
      />
    </div>
  )
}

const RATIO_STEP = 0.02

const RATIO_STEP_LARGE = 0.1

function PaneDividerView(props: {
  divider: Accessor<PaneDivider | undefined>
  area: { width: number; height: number }
  region: Region
  size: Sizing
}) {
  const language = useLanguage()
  const row = () => props.divider()?.direction === "row"

  const total = () => {
    const divider = props.divider()

    if (!divider) return 0

    return divider.direction === "row" ? props.area.width * divider.split.w : props.area.height * divider.split.h
  }

  const second = () => Math.round(total() * (1 - (props.divider()?.ratio ?? 0.5)))
  const min = () => (row() ? PANE_WIDTH_MIN : PANE_HEIGHT_MIN)
  const max = () => Math.max(min(), total() - min())

  const style = () => {
    const divider = props.divider()

    if (!divider) return { display: "none" }
    const line = divider.line

    return divider.direction === "row"
      ? { left: `calc(${percent(line.x)} - 0.5px)`, top: percent(line.y), height: percent(line.h), width: "1px" }
      : { left: percent(line.x), top: `calc(${percent(line.y)} - 0.5px)`, width: percent(line.w), height: "1px" }
  }

  // Arrow keys move the divider along its axis, a tenth of the region with Shift. A mirrored row reads them mirrored.
  const nudge = (event: KeyboardEvent) => {
    const divider = props.divider()

    if (!divider) return
    const forward = row() ? "ArrowRight" : "ArrowDown"
    const backward = row() ? "ArrowLeft" : "ArrowUp"
    const direction = event.key === forward ? 1 : event.key === backward ? -1 : 0

    if (direction === 0) return
    const mirrored =
      row() && event.currentTarget instanceof Element && getComputedStyle(event.currentTarget).direction === "rtl"

    event.preventDefault()
    props.region.resize(
      divider.id,
      divider.ratio + (mirrored ? -direction : direction) * (event.shiftKey ? RATIO_STEP_LARGE : RATIO_STEP),
    )
  }

  return (
    <div
      data-slot="pane-divider"
      role="separator"
      tabIndex={0}
      aria-orientation={row() ? "vertical" : "horizontal"}
      aria-label={language.t("session.panes.resize")}
      aria-valuemin={5}
      aria-valuemax={95}
      aria-valuenow={Math.round((props.divider()?.ratio ?? 0.5) * 100)}
      class="absolute z-10 bg-v2-border-border-base outline-none focus-visible:bg-v2-icon-icon-accent"
      style={style()}
      onPointerDown={(event) => props.size.start(event)}
      onKeyDown={nudge}
    >
      <ResizeHandle
        direction={row() ? "horizontal" : "vertical"}
        edge="start"
        size={second()}
        min={min()}
        max={max()}
        onResize={(value) => {
          props.size.touch()
          const divider = props.divider()

          if (divider && total() > 0) props.region.resize(divider.id, 1 - value / total())
        }}
      />
    </div>
  )
}
