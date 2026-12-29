import type { IconSvgElement } from '@hugeicons/react'
import {
  BrowserIcon,
  Chatting01Icon,
  ComputerIcon,
  ComputerPhoneSyncIcon,
  ComputerTerminal01Icon,
  DashboardSquare02Icon,
  GitBranchIcon,
  ShapesIcon,
  StackStarIcon,
} from '@hugeicons/core-free-icons'
import { useMemo } from 'react'
import { useTranslation } from 'react-i18next'
import { useShallow } from 'zustand/react/shallow'
import { botWorkVisibility } from '@shared/bots'
import { isSummaryBotWorkReadOnly, useBotsStore } from '@renderer/stores/bots'
import { KIND_ICON } from '@renderer/features/artifacts/kinds'
import { FILES_ICON } from '@renderer/features/files/files-icon'
import { languageText } from '@renderer/features/plugin-views/plugin-text'
import { artifactKind } from '@renderer/features/artifacts/model'
import { threadArtifacts, type BoardArtifact } from '@renderer/features/board/board-model'
import { REQUESTS_ICON } from '@renderer/features/requests/icon'
import { readsModelRequests } from '@renderer/features/requests/support'
import { effectiveBrowserPanelEngine } from '@shared/browser'
import { countSwarmActivity } from '@shared/swarm'
import { SWARM_ICON } from '@renderer/features/swarm/swarm-icon'
import { useSwarmContext } from '@renderer/features/swarm/use-swarm'
import { useSwarmApprovals } from '@renderer/features/swarm/use-swarm-approvals'
import { hintArtifactHost, sessionHost } from '@renderer/lib/host'
import { hostOfPath } from '@renderer/lib/host-paths'
import { isWeb } from '@renderer/lib/platform'
import { useFormattedShortcut } from '@renderer/lib/shortcuts'
import { artifactStanding, useArtifactsStore } from '@renderer/stores/artifacts'
import { useBrowserStore } from '@renderer/stores/browser'
import { useDevicesStore } from '@renderer/stores/devices'
import { useTerminalAllowed } from '@renderer/stores/hosts'
import { usePluginSurfaces, type PluginSurface } from '@renderer/stores/plugin-surfaces'
import { hostOfSession, useSessionsStore } from '@renderer/stores/sessions'
import { hasSideChats } from '@renderer/stores/sides'
import {
  finishSurfaceRestore,
  replaceSurfaceKey,
  stageSurfaceKeys,
  surfaceKey,
} from '@renderer/stores/surface-tabs'
import { createTerminal } from '@renderer/stores/terminals'
import { useThreadsStore } from '@renderer/stores/threads'
import { openSideInPanel } from '@renderer/features/side-window/side-actions'
import {
  botOfPanel,
  isBoardFloatingNow,
  isNewSessionPanel,
  isTaskPanel,
  NEW_TAB_KEY,
  newSessionPanelHost,
  panelBrowserSession,
  panelSession,
  openArtifactTab,
  openPluginPane,
  pluginPaneId,
  toggleBoard,
  toggleSidePane,
  toggleTerminal,
  useViewStore,
  type SingleTab,
} from '@renderer/stores/view'
import { usePhoneWindow } from './narrow'

export type SurfaceRowId =
  | 'terminal'
  | 'browser'
  | 'side'
  | 'devices'
  | 'files'
  | 'git'
  | 'board'
  | 'swarm'
  | 'artifacts'
  | 'requests'
  | 'computer'

/** The icon of each kind, on its tab, in the list and on the bar. */
export const SURFACE_ICON: Record<SurfaceRowId | SingleTab, IconSvgElement> = {
  terminal: ComputerTerminal01Icon,
  browser: BrowserIcon,
  side: Chatting01Icon,
  devices: ComputerPhoneSyncIcon,
  files: FILES_ICON,
  git: GitBranchIcon,
  board: DashboardSquare02Icon,
  swarm: SWARM_ICON,
  artifacts: StackStarIcon,
  requests: REQUESTS_ICON,
  computer: ComputerIcon,
}

/**
 * The rows in the order the list shows them: the kinds a session opens several of, then the ones
 * it has one of.
 */
const ROWS: { id: SurfaceRowId; key: string | null; group: 0 | 1 }[] = [
  { id: 'terminal', key: 'T', group: 0 },
  { id: 'browser', key: 'P', group: 0 },
  { id: 'side', key: 'S', group: 0 },
  { id: 'devices', key: 'D', group: 0 },
  { id: 'files', key: 'F', group: 1 },
  { id: 'git', key: 'G', group: 1 },
  { id: 'board', key: 'B', group: 1 },
  { id: 'swarm', key: null, group: 1 },
  { id: 'artifacts', key: 'A', group: 1 },
  { id: 'requests', key: 'R', group: 1 },
  { id: 'computer', key: 'C', group: 1 },
]

/** How many of the session's artifacts the list offers; the board lists them all. */
const LISTED_ARTIFACTS = 6
const NO_ARTIFACTS: BoardArtifact[] = []

const OFF_TEXT = {
  terminal: 'surfaces.list.off.terminal',
  noProject: 'surfaces.list.off.noProject',
  firstMessage: 'surfaces.list.off.firstMessage',
  webBrowser: 'surfaces.list.off.webBrowser',
  webComputer: 'surfaces.list.off.webComputer',
  noDevices: 'surfaces.list.off.noDevices',
  otherHost: 'surfaces.list.off.otherHost',
  noRequests: 'surfaces.list.off.noRequests',
  computer: 'surfaces.list.off.computer',
} as const
type OffReason = keyof typeof OFF_TEXT

/** The same reasons in the few words a card has room for; the others are short as they are. */
const OFF_SHORT = {
  noProject: 'surfaces.cards.off.noProject',
  firstMessage: 'surfaces.cards.off.firstMessage',
  noDevices: 'surfaces.cards.off.noDevices',
  otherHost: 'surfaces.cards.off.otherHost',
} as const

const offShortKey = (reason: OffReason) =>
  reason in OFF_SHORT ? OFF_SHORT[reason as keyof typeof OFF_SHORT] : OFF_TEXT[reason]

export interface SurfaceRow {
  id: SurfaceRowId
  icon: IconSvgElement
  label: string
  /** The letter that picks the row while the list has focus; none for the side chat. */
  key: string | null
  /** What the row's end shows in the letter's place: the side chat's own shortcut. */
  shortcut: string | null
  group: 0 | 1
  /** A one-per-session tab the row already holds, which picking the row selects. */
  open: boolean
  /** Why the row does not apply now; it is dimmed and cannot be picked. */
  off: string | null
  /** The same in fewer words, for a card. */
  offShort: string | null
  /** An agent uses it at this moment. */
  live: boolean
}

/** What the side panel can show here, and what it cannot yet and why. */
export function useSurfaceRows(panel: string, projectPath: string | null): SurfaceRow[] {
  const { t } = useTranslation('shell')
  const sessionId = panelSession(panel)
  const browserSessionId = panelBrowserSession(panel)
  const hasProject = projectPath !== null
  const terminal = useTerminalAllowed(projectPath)
  const hostId =
    projectPath !== null
      ? hostOfPath(projectPath)
      : isNewSessionPanel(panel)
        ? newSessionPanelHost(panel)
        : null
  const remote = hostId !== null
  const { isLocalSummary, agentId, origin, botId, botVisibility, canSideChat } = useSessionsStore(
    useShallow((s) => {
      const summary = sessionId ? s.byId[sessionId] : undefined
      return {
        isLocalSummary: !!summary && hostOfSession(summary) === null,
        agentId: summary?.agentId,
        origin: summary?.origin,
        botId: summary?.bot?.botId,
        botVisibility: summary?.bot?.visibility,
        canSideChat: hasSideChats(summary),
      }
    }),
  )
  const hasComputer = useThreadsStore((s) =>
    Boolean(sessionId && s.replicas[sessionId]?.state?.session.computer),
  )
  const held = useDevicesStore(
    (s) => !!sessionId && s.devices.some((device) => device.sessionId === sessionId),
  )
  // Unknown until the host has looked for Xcode and the Android SDK.
  const noDevices = useDevicesStore((s) =>
    s.environment ? !s.environment.ios && !s.environment.android : false,
  )
  const computer = !isWeb && hasComputer && isLocalSummary
  const swarm = useSwarmContext(sessionId)
  const { approvals: swarmApprovals } = useSwarmApprovals(
    swarm.coordinatorSessionId,
    swarm.snapshot,
  )
  const swarmCounts = countSwarmActivity(swarm.snapshot, swarmApprovals, swarm.badge)
  const swarmActive = swarmCounts.workingCount > 0 || swarmCounts.needsYouCount > 0
  const tabs = useViewStore((s) => s.sideTabs[panel])
  const phone = usePhoneWindow()
  // A sub-agent's page shows its parent's work: it has no board and no side chat of its own.
  const subagent = origin === 'subagent'
  // Bot-private work sessions are read-only; project-visible ones allow normal collaboration.
  const botWorkShowInProjects = useBotsStore((s) =>
    origin === 'bot_work' && botId ? s.byId[botId]?.showWorkInProjects : undefined,
  )
  const botWork =
    origin === 'bot_work' &&
    botWorkVisibility(
      { origin, bot: botVisibility ? { visibility: botVisibility } : undefined },
      botWorkShowInProjects === undefined
        ? undefined
        : { showWorkInProjects: botWorkShowInProjects },
    ) === 'bot_private'
  const bot = botOfPanel(panel) !== null || origin === 'bot_main'
  const newSession = isNewSessionPanel(panel)
  const task = isTaskPanel(panel)
  const showSide = !bot && !subagent && !botWork && !task && (newSession || canSideChat)
  // Bot main chats always dock Board in the side panel.
  const boardFloating = useViewStore((s) => !bot && isBoardFloatingNow(s, panel, phone))

  const reasons: Record<SurfaceRowId, OffReason | null> = {
    terminal: !hasProject ? 'noProject' : terminal ? null : 'terminal',
    browser: isWeb ? 'webBrowser' : browserSessionId ? null : 'firstMessage',
    side: !sessionId ? 'firstMessage' : null,
    devices: !sessionId
      ? 'firstMessage'
      : remote
        ? 'otherHost'
        : noDevices && !held
          ? 'noDevices'
          : null,
    files: hasProject ? null : 'noProject',
    git: hasProject ? null : 'noProject',
    board: sessionId || hasProject ? null : 'noProject',
    swarm: null,
    artifacts: null,
    requests: !sessionId ? 'firstMessage' : readsModelRequests(agentId) ? null : 'noRequests',
    computer: computer ? null : isWeb ? 'webComputer' : 'computer',
  }
  const swarmShortcut = useFormattedShortcut('toggleSwarm')
  return ROWS.filter(
    (row) =>
      (row.id !== 'side' || showSide) &&
      (row.id !== 'swarm' || swarm.hasSwarm) &&
      (!subagent || row.id !== 'board') &&
      (!botWork || (row.id !== 'terminal' && row.id !== 'browser' && row.id !== 'devices')) &&
      !(boardFloating && row.id === 'board'),
  ).map((row) => ({
    ...row,
    icon: SURFACE_ICON[row.id],
    label: t(`surfaces.list.${row.id}`),
    shortcut: row.id === 'swarm' ? swarmShortcut : null,
    off: reasons[row.id] ? t(OFF_TEXT[reasons[row.id]!]) : null,
    offShort: reasons[row.id] ? t(offShortKey(reasons[row.id]!)) : null,
    live: (row.id === 'computer' && computer) || (row.id === 'swarm' && swarmActive),
    open: !!tabs?.some((tab) => tab === row.id),
  }))
}

/** An artifact the session wrote, as the list offers it. */
export interface ArtifactChoice {
  id: string
  title: string
  icon: IconSvgElement
}

/** The session's artifacts for the list: the newest first, the first few. */
export function useArtifactChoices(panel: string): ArtifactChoice[] {
  const sessionId = panelSession(panel)
  const written = useThreadsStore((s) => {
    const state = sessionId ? s.replicas[sessionId]?.state : undefined
    return state ? threadArtifacts(state) : NO_ARTIFACTS
  })
  const titles = useThreadsStore(
    useShallow((s) => {
      const byId = sessionId ? s.replicas[sessionId]?.state?.byId : undefined
      return written.map(({ entryId }) => {
        const entry = byId?.[entryId]
        return entry?.kind === 'artifact' ? entry.title : ''
      })
    }),
  )
  const sessionSummaryHost = useSessionsStore((s) => {
    const session = sessionId ? s.byId[sessionId] : undefined
    return session ? hostOfSession(session) : null
  })
  const sessionHostId = sessionId ? (sessionHost(sessionId) ?? sessionSummaryHost) : null
  if (sessionHostId !== null) {
    for (const artifact of written) hintArtifactHost(artifact.artifactId, sessionHostId)
  }
  const live = useArtifactsStore(
    useShallow((s) =>
      written.flatMap((artifact, index) => {
        if (artifactStanding(s, artifact.artifactId) !== 'live') return []
        const summary = s.list?.find((other) => other.id === artifact.artifactId)
        const kind = summary ? artifactKind(summary) : null
        return [`${index}\n${summary?.title ?? ''}\n${kind ?? ''}`]
      }),
    ),
  )
  return live.slice(0, LISTED_ARTIFACTS).map((line) => {
    const [index, title, kind] = line.split('\n')
    const artifact = written[Number(index)]!
    return {
      id: artifact.artifactId,
      title: title || titles[Number(index)] || '',
      icon: kind ? KIND_ICON[kind as keyof typeof KIND_ICON] : ShapesIcon,
    }
  })
}

/** A pane a plugin on the panel's host gives the side panel. */
export interface PluginPaneChoice {
  plugin: PluginSurface
  viewId: string
  label: string
  /** A tab of the panel already shows it, which picking the row selects. */
  open: boolean
}

/** Names a pane among all plugins' panes, as a theme's layout does. */
export const pluginPaneKey = (pane: PluginPaneChoice): string =>
  `${pane.plugin.pluginId}/${pane.viewId}`

/**
 * The panes of the plugins that are on, on the host the panel's session runs on: only the views a
 * plugin marks as panes, never the ones kept to its own page.
 */
export function usePluginPaneChoices(
  panel: string,
  projectPath: string | null,
): PluginPaneChoice[] {
  const { i18n } = useTranslation()
  const hostId =
    projectPath !== null
      ? hostOfPath(projectPath)
      : isNewSessionPanel(panel)
        ? newSessionPanelHost(panel)
        : null
  const { plugins } = usePluginSurfaces(hostId)
  const docs = useViewStore((s) => s.sideDocs[panel])
  return useMemo(
    () =>
      plugins.flatMap((plugin) =>
        plugin.panes.map((pane) => ({
          plugin,
          viewId: pane.id,
          label: languageText(pane.title, i18n.language) || pane.id,
          open: !!docs?.some((tab) => tab.id === pluginPaneId(plugin.pluginId, pane.id)),
        })),
      ),
    [plugins, docs, i18n.language],
  )
}

/** Shows a plugin's pane in a tab of the panel. */
export function startPluginPane(panel: string, choice: PluginPaneChoice): void {
  openPluginPane(panel, { pluginId: choice.plugin.pluginId, viewId: choice.viewId })
}

/** Shows one of the session's artifacts in the panel's preview tab. */
export function startArtifact(panel: string, id: string): void {
  openArtifactTab(panel, id, { preview: true })
}

/** Opens the row: a new terminal, page or side chat, devices, or the kind's one tab. */
export function startSurface(panel: string, projectPath: string | null, id: SurfaceRowId): void {
  const sessionId = panelSession(panel)
  const summary = sessionId ? useSessionsStore.getState().byId[sessionId] : undefined
  const botWork = isSummaryBotWorkReadOnly(summary)
  const botMain = botOfPanel(panel) !== null || summary?.origin === 'bot_main'
  const fromBlank = useViewStore.getState().sidePane[panel] === 'surfaces'
  if (id === 'terminal') {
    if (botWork || !projectPath) return
    const staged = fromBlank ? stageSurfaceKeys(panel, [NEW_TAB_KEY]) : []
    toggleTerminal(panel, true)
    void createTerminal(projectPath, panel).then((info) => {
      if (info && staged[0]) replaceSurfaceKey(panel, staged[0], surfaceKey('terminal', info.id))
      finishSurfaceRestore(panel, staged)
    })
  } else if (id === 'side') {
    if (!sessionId || !hasSideChats(summary)) return
    openSideInPanel(sessionId)
  } else if (id === 'files' || id === 'git') {
    if (!projectPath) return
    toggleSidePane(panel, id, true)
  } else if (id === 'browser') {
    const browserSessionId = panelBrowserSession(panel)
    if (!browserSessionId || botWork) return
    const browserStore = useBrowserStore.getState()
    const external = browserStore.externalBySession[browserSessionId]
    if (effectiveBrowserPanelEngine(external, botWork) !== 'builtin') {
      browserStore.setExternalTabOpen(browserSessionId, true)
      toggleSidePane(panel, 'browser', true)
      return
    }
    const staged = fromBlank ? stageSurfaceKeys(panel, [NEW_TAB_KEY]) : []
    toggleSidePane(panel, 'browser', true)
    void window.kettu.browser
      .newTab(browserSessionId)
      .then((tabId) => {
        if (tabId && staged[0]) replaceSurfaceKey(panel, staged[0], surfaceKey('browser', tabId))
      })
      .catch((error: unknown) => console.error('Could not open a tab', error))
      .finally(() => finishSurfaceRestore(panel, staged))
  } else if (id === 'devices' || id === 'requests' || id === 'computer' || id === 'swarm') {
    if (sessionId) toggleSidePane(panel, id, true)
  } else if (id === 'board') {
    if (!sessionId && !projectPath) return
    if (botMain) toggleBoard(panel, true, { allowFloating: false })
    else toggleBoard(panel, true)
  } else toggleSidePane(panel, id, true)
}

/** The list's rows that can be picked. */
export const MENU_ITEM = '[role="menuitem"]:not([aria-disabled="true"])'

/** Puts the keyboard's focus on the list's first row that can be picked. */
export function focusSurfaceList(panel: string): boolean {
  const list = document.querySelector<HTMLElement>(`[data-surface-list="${CSS.escape(panel)}"]`)
  const row = list?.querySelector<HTMLElement>(MENU_ITEM)
  row?.focus()
  return !!row
}

// The bar opens the panel before the list is drawn, so its request waits here for a moment.
let pendingFocus: { panel: string; at: number } | null = null
const PENDING_MS = 1000

/** Asks the list of this panel to take the keyboard's focus as soon as it shows. */
export function requestSurfaceListFocus(panel: string): void {
  if (!focusSurfaceList(panel)) pendingFocus = { panel, at: Date.now() }
}

/** Takes a waiting request to focus this panel's list, if it is still fresh. */
export function takePendingSurfaceListFocus(panel: string): void {
  if (pendingFocus?.panel !== panel || Date.now() - pendingFocus.at > PENDING_MS) return
  pendingFocus = null
  focusSurfaceList(panel)
}
