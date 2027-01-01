import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from 'react'
import { AlertDialog as AlertDialogPrimitive } from '@base-ui/react/alert-dialog'
import { DragDropProvider, type DragEndEvent } from '@dnd-kit/react'
import { isSortable, useSortable } from '@dnd-kit/react/sortable'
import {
  AddSquareIcon,
  ArrowDown01Icon,
  ArrowExpand01Icon,
  ArrowRight01Icon,
  ArrowShrink01Icon,
  Cancel01Icon,
  CancelCircleIcon,
  Chatting01Icon,
  GitCompareIcon,
  GitPullRequestIcon,
  Layout2ColumnIcon,
  LayoutBottomIcon,
  MessageAdd01Icon,
  PencilEdit02Icon,
  PictureInPictureOnIcon,
  PinIcon,
  PlusSignIcon,
  RadioButtonIcon,
  ShapesIcon,
  SidebarRightIcon,
  Tick02Icon,
  UnavailableIcon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { Trans } from '@renderer/components/trans'
import { useShallow } from 'zustand/react/shallow'
import { useSessionBotWorkReadOnly } from '@renderer/stores/bots'
import {
  effectiveBrowserPanelEngine,
  EXTERNAL_BROWSER_TAB_ID,
  resolveBrowserSurfaceStripMode,
  shouldFoldBrowserSurface,
} from '@shared/browser'
import type { SurfaceControl } from '@shared/control'
import { countSwarmActivity } from '@shared/swarm'
import { terminalTabTooltip } from '@shared/terminal-tab-tooltip'
import type { AgentId } from '@shared/thread'
import { emitAppEvent, onAppEvent } from '@renderer/app/events'
import { newSessionDraftId } from '@renderer/features/session/composer/drafts'
import { surfaceMention } from '@renderer/features/session/composer/chips'
import { useThreadsStore } from '@renderer/stores/threads'
import { host } from '@renderer/lib/host'
import { tabSensors } from '@renderer/components/tab-sensors'
import { AlertDialog } from '@renderer/components/ui/alert-dialog'
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from '@renderer/components/ui/context-menu'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@renderer/components/ui/dropdown-menu'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { useThemeComponent } from '@renderer/features/theme-components/hooks'
import { ThemedControl } from '@renderer/features/theme-components/themed-control'
import { KIND_ICON } from '@renderer/features/artifacts/kinds'
import { artifactKind } from '@renderer/features/artifacts/model'
import { guardArtifactLeave } from '@renderer/features/artifacts/unsaved'
import { PluginTile } from '@renderer/features/plugin-views/plugin-tile'
import { languageText, surfaceTitle } from '@renderer/features/plugin-views/plugin-text'
import { useGonePluginPanes } from '@renderer/features/plugin-views/use-gone-panes'
import { folderOf, nameOf } from '@renderer/features/files/paths'
import { UnsavedPrompt } from '@renderer/features/files/unsaved-prompt'
import { useBoardActivity, useBoardNews } from '@renderer/features/board/use-board-activity'
import { addressText } from '@renderer/features/browser/address'
import { BrowserMark } from '@renderer/features/browser/sign-in-parts'
import { browserMarkId, shortBrowserName } from '@renderer/features/browser/sign-in-text'
import { SiteMark } from '@renderer/features/browser/site-mark'
import { markOf, statusOf } from '@renderer/features/devices/device-marks'
import { markSwarmAutoOpenDismissed } from '@renderer/features/swarm/swarm-store'
import { useSwarmContext } from '@renderer/features/swarm/use-swarm'
import { useSwarmApprovals } from '@renderer/features/swarm/use-swarm-approvals'
import { requestCloseAllTerminals } from '@renderer/features/terminal/close-all-terminals-model'
import { toast } from '@renderer/components/ui/toast'
import { hostOfPath } from '@renderer/lib/host-paths'
import { i18n } from '@renderer/lib/i18n'
import { isWeb } from '@renderer/lib/platform'
import { useFormattedShortcut } from '@renderer/lib/shortcuts'
import { resolveInlineRenameValue } from '@shared/inline-rename'
import { useRenameSelection } from '@renderer/lib/rename-selection'
import { cn } from '@renderer/lib/utils'
import { agentName } from '@renderer/stores/agents'
import { useArtifactsStore } from '@renderer/stores/artifacts'
import {
  markTakenOverBrowserTabClosing,
  restorePages,
  useBrowserStore,
} from '@renderer/stores/browser'
import { closeDevice, devicesOf, selectDevice, useDevicesStore } from '@renderer/stores/devices'
import {
  asksBeforeClose,
  closeFileDoc,
  closeFileTab,
  notePanel,
  requestCloseFileTab,
} from '@renderer/stores/files'
import { useTerminalAllowed } from '@renderer/stores/hosts'
import { usePluginSurfaces } from '@renderer/stores/plugin-surfaces'
import { hostOfSession, useSessionsStore } from '@renderer/stores/sessions'
import { sideAsked, useSideWindow } from '@renderer/stores/sides'
import { TurnDots } from '@renderer/features/session/turn-dots'
import {
  closeCannotAsk,
  nameSide,
  popSideToFloat,
  sideName,
} from '@renderer/features/side-window/side-actions'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import {
  arrangeSurfaceKeys,
  foldSurface,
  isSurfaceKind,
  moveSurfaceTab,
  nextAfterClose,
  recordSurfaceOrder,
  surfaceKey,
  type TabKind,
} from '@renderer/stores/surface-tabs'
import {
  forgetTerminal,
  isRunningTerminal,
  killTerminal,
  renameTerminal,
  showTerminal,
  terminalsOf,
  toggleSplit,
  useTerminalsStore,
  type TerminalState,
} from '@renderer/stores/terminals'
import {
  closeDoc,
  closeNewTab,
  closeSidePanel,
  docKey,
  isDocKind,
  isNewSessionNoProjectPanel,
  isNewSessionPanel,
  keepDoc,
  leaveEmptySidePanel,
  NEW_TAB_KEY,
  newSessionPanelHost,
  newSessionPanelPath,
  noteSelectedTab,
  openNewTab,
  openSideNotice,
  panelBrowserSession,
  panelSession,
  isBoardFloatingNow,
  removeSideTab,
  selectDoc,
  shownDoc,
  shownFileTab,
  SIDE_NOTICE_KEY,
  toggleSidePane,
  useViewStore,
  type DocTab,
} from '@renderer/stores/view'
import { useNewTabStore } from '@renderer/stores/view-side-tabs'
import {
  referenceHostOf,
  releaseReferenceThread,
  shownThreadOf,
  threadKeyOf,
  useReferenceThreadsStore,
} from '@renderer/stores/reference-threads'
import type { ReferenceThread } from '@shared/git-thread'
import { githubReferenceOf } from '@shared/git'
import { RepositoryReferenceIcon } from '@renderer/features/git/gh-reference'
import { forgetReferenceReading } from '@renderer/features/git/ref-pane/use-reference-reading'
import { currentComposerTarget } from '@renderer/features/files/mention-lines'
import { useCaptioned, useCornered } from './corner'
import { useNarrowWindow, usePhoneWindow } from './narrow'
import { moveTerminalPlacement } from './open-surfaces'
import { focusSurfaceList, requestSurfaceListFocus, SURFACE_ICON } from './surface-icons'
import { PaneIcon, PaneSpinner, PanelButton } from './panel-button'
import { TabMark } from './tab-mark'
import { useTabRowFit } from './tab-row-fit'
import { SHEET_HEAD, sheetHeadRef } from './sheet'
import { BarRoom, CaptionSpace, CornerControlsSpace } from './top-bar'

// The row of tabs at the top of a session's side panel: every terminal, page, device and pane the
// session has open there.

type Tone = 'fox' | 'blue' | 'live' | 'info' | 'warning' | 'neutral' | 'danger'

/** One tab of the row, whatever its kind. */
interface SurfaceItem {
  key: string
  kind: TabKind
  id: string
  name: string
  /** What tells two tabs of one name apart: the folder of a file. */
  note: string
  /** The preview tab, in italics, which the next single click in a list replaces. */
  preview: boolean
  /** What a file, diff or artifact tab shows. */
  doc: DocTab | null
  /** The tooltip: the name, then what the tab is doing or who uses it. */
  title: string
  selected: boolean
  /** Who uses it in the turn that runs, drawn on the whole tab. */
  control: Exclude<SurfaceControl['kind'], 'idle'> | null
  icon: ReactNode
  /** A mark after the name: new output, a password prompt, a run, a device's state. */
  dot: { tone: Tone; label: string } | null
  /** Writing agent's own colored mark shown on a background artifact tab. */
  agentMark?: { agentId: AgentId; hostId: string | null; label: string } | null
  /** A terminal's exit code once its shell exited. */
  code: number | null
  /** How many of the board's sub-agents wait for the user. */
  needs: number
  /** A browser tab released to save memory. */
  dim: boolean
  terminal: TerminalState | null
  /** The session's agent, which a terminal or tab the user opened can be shared with. */
  agent: string
  /** A terminal or tab the user opened that the agent may use, which the menu can take back. */
  shared: boolean
}

// How far back from the thread's end a card asking for a tab is looked for: it waits at the end.
const ASKING_LOOKBACK = 60

/** The browser tabs a card in the thread asks the user to let the agent use, by id. */
function askedTabs(sessionId: string | null): string {
  if (!sessionId) return ''
  const state = useThreadsStore.getState().replicas[sessionId]?.state
  if (!state) return ''
  const ids: string[] = []
  for (const id of state.order.slice(-ASKING_LOOKBACK)) {
    const entry = state.byId[id]
    if (
      entry?.kind === 'surface_access' &&
      entry.surface === 'browser' &&
      !entry.browserTarget &&
      !entry.browserUpload &&
      entry.decision === null
    ) {
      ids.push(entry.targetId)
    }
  }
  return ids.join('\n')
}

const MENTION_OF = { terminal: 'terminal', browser: 'page', devices: 'device' } as const

/** Which kinds the session can open in the row. */
interface SurfaceKinds {
  terminal: boolean
  browser: boolean
  devices: boolean
}

/** Where an issue or pull request tab's address points. */
function referenceTabPlace(url: string): { owner: string; repo: string; number: number } | null {
  const ref = githubReferenceOf(url)
  return ref && ref.kind !== 'stack' ? ref : null
}

function panelHostId(panel: string, projectPath: string | null): string | null {
  return projectPath !== null
    ? hostOfPath(projectPath)
    : isNewSessionPanel(panel)
      ? newSessionPanelHost(panel)
      : null
}

function useSurfaceKinds(panel: string, projectPath: string | null): SurfaceKinds {
  const sessionId = panelSession(panel)
  const browserSessionId = panelBrowserSession(panel)
  const terminal = useTerminalAllowed(projectPath)
  const remote = panelHostId(panel, projectPath) !== null
  const devices = useDevicesStore(
    (s) =>
      !!sessionId &&
      (!s.environment ||
        s.environment.ios ||
        s.environment.android ||
        s.devices.some((device) => device.sessionId === sessionId)),
  )
  // The browser runs in the desktop app, for another host's agents too; a web page has none.
  return { terminal, browser: !isWeb && !!browserSessionId, devices: devices && !remote }
}

function controlOf(control: SurfaceControl | undefined): SurfaceItem['control'] {
  return control && control.kind !== 'idle' ? control.kind : null
}

const TONE_OF = {
  neutral: 'neutral',
  info: 'info',
  warning: 'warning',
  error: 'danger',
} as const

const NOT_A_DOC = { note: '', preview: false, doc: null } as const
const NO_DOCS: DocTab[] = []

/** The panel's diff, artifact, plugin and side chat tabs; file tabs live inside Files. */
function useDocItems(panel: string, hostId: string | null): SurfaceItem[] {
  const { t, i18n } = useTranslation(['shell', 'artifacts', 'session'])
  const surfaces = usePluginSurfaces(hostId)
  const docs = useViewStore((s) => s.sideDocs[panel] ?? NO_DOCS)
  const shown = useViewStore((s) => (isDocKind(s.sidePane[panel]) ? s.sideDoc[panel] : undefined))
  const artifacts = useArtifactsStore((s) => s.list)
  const sessionId = panelSession(panel)
  const sessionAgent = useSessionsStore((s) => (sessionId ? s.byId[sessionId]?.agentId : null))
  const sideSessions = useSessionsStore(
    useShallow((s) => {
      const out: Record<string, (typeof s.byId)[string] | undefined> = {}
      for (const tab of docs) {
        if (tab.kind === 'side') out[tab.id] = s.byId[tab.id]
      }
      return out
    }),
  )
  // The host the pane reads with, so a tab never shows what another account can see.
  const refHost = hostId ?? referenceHostOf(panel, null)
  const refThreads = useReferenceThreadsStore(
    useShallow((s) => {
      const out: Record<string, ReferenceThread | null> = {}
      for (const tab of docs) {
        if (tab.kind === 'ref') out[tab.id] = shownThreadOf(s, refHost, tab.id)
      }
      return out
    }),
  )
  const editingSessions = useSessionsStore(
    useShallow((s) => {
      const out: Record<string, (typeof s.byId)[string] | undefined> = {}
      if (!artifacts) return out
      for (const tab of docs) {
        if (tab.kind !== 'artifact') continue
        const art = artifacts.find((other) => other.id === tab.id)
        const firstSid = art?.editing[0]
        if (!firstSid) continue
        const sess = s.byId[firstSid]
        if (sess) out[firstSid] = sess
      }
      return out
    }),
  )

  return useMemo(() => {
    const agent = sessionAgent ? agentName(sessionAgent, hostId) : ''
    // File tabs live inside the unified Files workspace rather than on the top surface strip.
    const surfaceDocs = docs.filter((tab) => tab.kind !== 'file')
    // Two tabs of one kind and one name tell themselves apart by their folder.
    const names = new Map<string, number>()
    for (const tab of surfaceDocs) {
      const name =
        tab.kind === 'diff'
          ? `diff:${nameOf(tab.path)}`
          : tab.kind === 'ref'
            ? `ref:${(refThreads[tab.id] ?? referenceTabPlace(tab.id))?.number ?? tab.id}`
            : null
      if (name) names.set(name, (names.get(name) ?? 0) + 1)
    }
    return surfaceDocs.map((tab): SurfaceItem => {
      const key = docKey(tab)
      const item = {
        key,
        kind: tab.kind,
        id: tab.id,
        preview: tab.preview,
        doc: tab,
        selected: shown === key,
        control: null,
        code: null,
        needs: 0,
        dim: false,
        terminal: null,
        agent,
        shared: false,
      }
      if (tab.kind === 'artifact') {
        const artifact = artifacts?.find((other) => other.id === tab.id)
        const kind = artifact ? artifactKind(artifact) : null
        const name = artifact?.title || t('shell:surfaces.list.artifact')
        const writingSid = !item.selected ? (artifact?.editing[0] ?? null) : null
        const writerSess = writingSid ? (editingSessions[writingSid] ?? null) : null
        const writerHost = writerSess ? hostOfSession(writerSess) : null
        const writerName = writerSess ? agentName(writerSess.agentId, writerHost) : null
        return {
          ...item,
          name,
          note: '',
          title: writerName
            ? `${name} · ${t('artifacts:presence.tabWriting', { agent: writerName })}`
            : name,
          icon: <PaneIcon icon={kind ? KIND_ICON[kind] : ShapesIcon} size={14} />,
          dot: null,
          agentMark:
            writerSess && writerName
              ? {
                  agentId: writerSess.agentId,
                  hostId: writerHost,
                  label: t('artifacts:presence.tabWriting', { agent: writerName }),
                }
              : null,
        }
      }
      if (tab.kind === 'plugin') {
        // A plugin that is gone has no name to give, so the tab goes by its view's id.
        const surface = surfaces.plugins.find((plugin) => plugin.pluginId === tab.pluginId)
        const view = surface?.views.find((item) => item.id === tab.viewId)
        const name = (view && languageText(view.title, i18n.language)) || tab.viewId
        return {
          ...item,
          name,
          note: '',
          title: surface ? `${name} \u00b7 ${surfaceTitle(surface, i18n.language)}` : name,
          icon: (
            <PluginTile
              name={surface?.name ?? tab.pluginId}
              icon={surface?.icon ?? null}
              size={14}
            />
          ),
          dot: null,
        }
      }
      if (tab.kind === 'side') {
        const side = sideSessions[tab.id]
        const asked = side !== undefined && sideAsked(side)
        const name = asked ? sideName(side) : t('session:side.new')
        const running = side?.status === 'running' || side?.status === 'starting'
        const waiting = side?.status === 'awaiting_permission'
        const unread = !item.selected && side?.attention === 'unread'
        const dot: SurfaceItem['dot'] = waiting
          ? { tone: 'fox', label: t('session:side.waiting') }
          : unread
            ? { tone: 'blue', label: t('session:side.answered', { name }) }
            : null
        return {
          ...item,
          name,
          note: '',
          title: [name, running ? t('session:side.replying') : dot?.label]
            .filter(Boolean)
            .join(' \u00b7 '),
          icon: running ? (
            <TurnDots phase="working" className="size-3.5 text-(--control-on)" />
          ) : (
            <PaneIcon icon={Chatting01Icon} size={14} />
          ),
          dot,
        }
      }
      if (tab.kind === 'ref') {
        const thread = refThreads[tab.id] ?? null
        const place = thread ?? referenceTabPlace(tab.id)
        const name = place ? `#${place.number}` : tab.id
        const repo = place ? `${place.owner}/${place.repo}` : ''
        const state = thread
          ? thread.kind === 'pull'
            ? thread.pullState && { kind: 'pull' as const, state: thread.pullState }
            : thread.issueState && { kind: 'issue' as const, state: thread.issueState }
          : null
        return {
          ...item,
          name,
          note: names.get(`ref:${place?.number ?? tab.id}`)! > 1 ? repo : '',
          title: [`${repo} ${name}`.trim(), thread?.title].filter(Boolean).join(' \u00b7 '),
          icon: state ? (
            <RepositoryReferenceIcon item={state} size={14} />
          ) : (
            <PaneIcon
              icon={tab.id.includes('/pull/') ? GitPullRequestIcon : RadioButtonIcon}
              size={14}
            />
          ),
          dot: null,
        }
      }
      const path = tab.path
      const name = nameOf(path)
      const note = names.get(`diff:${name}`)! > 1 ? nameOf(folderOf(path)) : ''
      return {
        ...item,
        name,
        note,
        title: [
          tab.oldPath ? `${tab.oldPath} \u2192 ${path}` : path,
          tab.ref ? tab.ref.slice(0, 7) : t('shell:surfaces.uncommitted'),
        ].join(' \u00b7 '),
        icon: <PaneIcon icon={GitCompareIcon} size={14} />,
        dot: null,
      }
    })
  }, [
    t,
    i18n.language,
    docs,
    shown,
    artifacts,
    surfaces.plugins,
    sessionAgent,
    hostId,
    sideSessions,
    editingSessions,
    refThreads,
  ])
}

/** The tabs of the kinds a session has one of, in the order they opened. */
function useSingleItems(
  panel: string,
  hostId: string | null,
  includeBoard: boolean,
): SurfaceItem[] {
  const { t } = useTranslation(['shell', 'board', 'browser'])
  const { t: tb } = useTranslation('browser')
  const sessionId = panelSession(panel)
  const shown = useViewStore((s) => s.sidePane[panel])
  const tabs = useViewStore((s) => s.sideTabs[panel])
  const activity = useBoardActivity(sessionId ?? '')
  const boardNews = useBoardNews(sessionId)
  const swarm = useSwarmContext(sessionId)
  const { approvals: swarmApprovals } = useSwarmApprovals(
    swarm.coordinatorSessionId,
    swarm.snapshot,
  )
  const { workingCount: swarmActiveCount, needsYouCount: swarmNeeds } = countSwarmActivity(
    swarm.snapshot,
    swarmApprovals,
    swarm.badge,
  )
  const computerControlKind = useThreadsStore((s): SurfaceItem['control'] => {
    const computerView = sessionId ? s.replicas[sessionId]?.state?.session.computer : undefined
    if (!computerView) return null
    return computerView.ask ? 'asks' : computerView.control === 'you' ? 'you' : 'agent'
  })
  const sessionAgent = useSessionsStore((s) =>
    sessionId ? (s.byId[sessionId]?.agentId ?? null) : null,
  )

  return useMemo(() => {
    const agent = sessionAgent ? agentName(sessionAgent, hostId) : ''
    return (tabs ?? [])
      .filter((kind) => (includeBoard || kind !== 'board') && (swarm.hasSwarm || kind !== 'swarm'))
      .map((kind): SurfaceItem => {
        const selected = shown === kind
        const name = t(`shell:surfaces.list.${kind}`)
        const dot: SurfaceItem['dot'] =
          kind === 'board' && boardNews === 'news' && activity.needs === 0
            ? { tone: 'fox', label: t('shell:surfaces.news') }
            : kind === 'swarm' && swarmActiveCount > 0 && swarmNeeds === 0
              ? {
                  tone: 'live',
                  label: t('shell:surfaces.swarmLive', { count: swarmActiveCount }),
                }
              : null
        const control: SurfaceItem['control'] = kind === 'computer' ? computerControlKind : null
        const needs =
          kind === 'board' && !selected
            ? activity.needs
            : kind === 'swarm' && !selected
              ? swarmNeeds
              : 0
        return {
          key: surfaceKey(kind),
          kind,
          id: '',
          name,
          ...NOT_A_DOC,
          title: [
            name,
            control ? tb(CONTROL_NOTE[control], { agent }) : dot?.label,
            needs > 0 ? t('board:summary.needs', { count: needs }) : null,
          ]
            .filter(Boolean)
            .join(' \u00b7 '),
          selected,
          control,
          icon: <PaneIcon icon={SURFACE_ICON[kind]} size={14} />,
          dot,
          code: null,
          needs,
          dim: false,
          terminal: null,
          agent,
          shared: false,
        }
      })
  }, [
    t,
    tb,
    tabs,
    includeBoard,
    swarm.hasSwarm,
    swarmActiveCount,
    swarmNeeds,
    shown,
    activity.needs,
    boardNews,
    computerControlKind,
    sessionAgent,
    hostId,
  ])
}

/** The panel's tabs in the row's order, with what each shows and who uses it. */
function useSurfaceItems(
  panel: string,
  projectPath: string | null,
  kinds: SurfaceKinds,
  includeTerminals: boolean,
  includeBoard: boolean,
  readOnly: boolean,
): SurfaceItem[] {
  const { t } = useTranslation(['terminal', 'browser', 'devices', 'shell'])
  const { t: td } = useTranslation('devices')
  const { t: tb } = useTranslation('browser')
  const sessionId = panelSession(panel)
  const browserSessionId = panelBrowserSession(panel)
  const hostId = panelHostId(panel, projectPath)
  const shown = useViewStore((s) => s.sidePane[panel])
  const terminals = useTerminalsStore(
    useShallow((s) =>
      includeTerminals && kinds.terminal ? terminalsOf(s.byId, panel, s.order[panel]) : [],
    ),
  )
  const activeId = useTerminalsStore((s) => s.active[panel])
  const rightId = useTerminalsStore((s) => s.split[panel] ?? null)
  const controls = useTerminalsStore((s) => s.controls)
  const browser = useBrowserStore((s) =>
    kinds.browser && browserSessionId ? s.bySession[browserSessionId] : undefined,
  )
  const externalBrowser = useBrowserStore((s) =>
    kinds.browser && browserSessionId ? s.externalBySession[browserSessionId] : undefined,
  )
  const externalTabOpen = useBrowserStore((s) =>
    kinds.browser && browserSessionId ? s.externalTabOpen[browserSessionId] === true : false,
  )
  const devices = useDevicesStore((s) => s.devices)
  const deviceId = useDevicesStore((s) => (sessionId ? s.selected[sessionId] : undefined))
  const opening = useDevicesStore((s) => (sessionId ? s.opening[sessionId] : undefined))
  const streams = useDevicesStore((s) => s.streams)
  const recording = useDevicesStore((s) => s.recording?.deviceId ?? null)
  const sessionAgent = useSessionsStore((s) => (sessionId ? s.byId[sessionId]?.agentId : null))
  // Read on each thread change from the end only, where a card that waits sits.
  const askingTabs = useThreadsStore(() => askedTabs(sessionId))
  const order = useViewStore((s) => s.sideOrder[panel])
  const selectedSideDoc = useViewStore((s) => shownDoc(s, panel)?.kind === 'side')
  const cannotAskInPanel = useSideWindow(
    sessionId ?? '',
    (window) => window.cannotAskHome === 'panel',
  )
  const blankTabOpen = useNewTabStore((s) => s.byPanel[panel] === true)
  const singles = useSingleItems(panel, hostId, includeBoard)
  const docs = useDocItems(panel, hostId)

  const items = useMemo(() => {
    const agent = (id: AgentId | null | undefined) => (id ? agentName(id, hostId) : '')
    const note = (control: NonNullable<SurfaceItem['control']>, name: string) =>
      tb(CONTROL_NOTE[control], { agent: name })
    const list: SurfaceItem[] = []
    // A split shows two terminals; alone, the left one is the active one or the newest.
    const right = terminals.find((terminal) => terminal.id === rightId) ?? null
    const active =
      terminals.find((terminal) => terminal.id === activeId) ??
      terminals.filter((terminal) => terminal.id !== right?.id).at(-1)
    for (const terminal of terminals) {
      const selected =
        shown === 'terminal' &&
        (terminal.id === active?.id || (!!right && terminal.id === right.id))
      const exited = terminal.exitCode !== null
      const dot: SurfaceItem['dot'] =
        terminal.waiting === 'password' && !terminal.stale
          ? { tone: 'fox', label: t('terminal:tab.password') }
          : terminal.activity && !selected
            ? { tone: 'fox', label: t('terminal:tab.newOutput') }
            : terminal.busy && !exited
              ? { tone: 'live', label: t('terminal:tab.running') }
              : null
      // While a card asks whether the agent may use it, the tab breathes as for a step it asks.
      const control = controlOf(controls[terminal.id]) ?? (terminal.agentAsks ? 'asks' : null)
      const automatic = terminal.title || terminal.shell
      const name = terminal.name ?? automatic
      const owner = terminal.owner ? agent(terminal.owner.agentId) : null
      const shared =
        !terminal.owner && terminal.agentAllowed
          ? t('shell:surfaces.shared', { agent: agent(sessionAgent) })
          : null
      list.push({
        key: surfaceKey('terminal', terminal.id),
        kind: 'terminal',
        id: terminal.id,
        name,
        ...NOT_A_DOC,
        title: terminalTabTooltip({
          name: terminal.name,
          automatic,
          controlNote: control ? note(control, owner ?? agent(sessionAgent)) : null,
          owner,
          shared,
          dotLabel: dot?.label,
        }),
        selected,
        control,
        icon: <PaneIcon icon={SURFACE_ICON.terminal} size={14} />,
        dot,
        code: exited ? terminal.exitCode : null,
        needs: 0,
        dim: false,
        terminal,
        agent: agent(sessionAgent),
        shared: !terminal.owner && terminal.agentAllowed,
      })
    }
    const asking = new Set(askingTabs.split('\n'))
    const browserEngine = effectiveBrowserPanelEngine(externalBrowser, readOnly)
    const browserStripMode = resolveBrowserSurfaceStripMode({
      engine: browserEngine,
      shown,
      externalTabOpen,
    })
    if (browserStripMode === 'external-tab' && externalBrowser) {
      const extName = externalBrowser.browserName
        ? shortBrowserName(externalBrowser.browserName)
        : externalBrowser.engine === 'extension'
          ? t('browser:external.engineExtension')
          : t('browser:external.engineChrome')
      const extControl = controlOf(externalBrowser.control)
      list.push({
        key: surfaceKey('browser', EXTERNAL_BROWSER_TAB_ID),
        kind: 'browser',
        id: EXTERNAL_BROWSER_TAB_ID,
        name: extName,
        ...NOT_A_DOC,
        title: [
          externalBrowser.profileName ? `${extName} · ${externalBrowser.profileName}` : extName,
          extControl ? note(extControl, agent(sessionAgent)) : null,
        ]
          .filter(Boolean)
          .join(' · '),
        selected: shown === 'browser',
        control: extControl,
        icon: <BrowserMark browser={browserMarkId(externalBrowser.browserName)} size={14} />,
        dot: null,
        code: null,
        needs: 0,
        dim: false,
        terminal: null,
        agent: agent(sessionAgent),
        shared: false,
      })
    } else if (browserStripMode === 'builtin') {
      for (const tab of browser?.tabs ?? []) {
        const control =
          tab.id === browser?.agentTab
            ? controlOf(browser.control)
            : asking.has(tab.id)
              ? ('asks' as const)
              : null
        const shared = tab.by === 'user' && tab.allowed
        const name =
          tab.title || (tab.url ? (addressText(tab.url) ?? tab.url) : t('browser:tabs.blank'))
        list.push({
          key: surfaceKey('browser', tab.id),
          kind: 'browser',
          id: tab.id,
          name,
          ...NOT_A_DOC,
          title: [
            name,
            control
              ? note(control, agent(sessionAgent))
              : tab.released
                ? t('browser:tabs.releasedNote')
                : tab.url,
            shared ? t('shell:surfaces.shared', { agent: agent(sessionAgent) }) : null,
          ]
            .filter(Boolean)
            .join(' · '),
          selected: shown === 'browser' && tab.id === browser?.selected,
          control,
          icon: tab.loading ? <PaneSpinner /> : <SiteMark url={tab.url} />,
          dot: null,
          code: null,
          needs: 0,
          dim: tab.released,
          terminal: null,
          agent: agent(sessionAgent),
          shared,
        })
      }
    }
    if (kinds.devices) {
      const held = devicesOf(devices, sessionId)
      const chosen = held.find((device) => device.id === deviceId) ?? held[0] ?? null
      for (const device of held) {
        const selected = shown === 'devices' && device.id === chosen?.id
        const status = statusOf(
          td,
          device,
          device.id === chosen?.id ? streams[device.id] : undefined,
          device.id === opening,
        )
        const control = controlOf(device.operator?.control)
        const dot: SurfaceItem['dot'] =
          recording === device.id
            ? { tone: 'danger', label: t('shell:surfaces.recording') }
            : status
              ? { tone: TONE_OF[status.variant], label: status.label }
              : null
        list.push({
          key: surfaceKey('devices', device.id),
          kind: 'devices',
          id: device.id,
          name: device.name,
          ...NOT_A_DOC,
          title: [device.name, control ? note(control, agent(sessionAgent)) : dot?.label]
            .filter(Boolean)
            .join(' · '),
          selected,
          control,
          icon: <PaneIcon icon={markOf(device)} size={14} />,
          dot,
          code: null,
          needs: 0,
          dim: false,
          terminal: null,
          agent: agent(sessionAgent),
          shared: false,
        })
      }
    }
    list.push(...singles, ...docs)
    if (cannotAskInPanel) {
      const name = t('shell:surfaces.list.side')
      list.push({
        key: SIDE_NOTICE_KEY,
        kind: 'side',
        id: '',
        name,
        ...NOT_A_DOC,
        title: name,
        selected: shown === 'side' && !selectedSideDoc,
        control: null,
        icon: <PaneIcon icon={Chatting01Icon} size={14} />,
        dot: null,
        code: null,
        needs: 0,
        dim: false,
        terminal: null,
        agent: '',
        shared: false,
      })
    }
    if (shown === 'surfaces' || blankTabOpen) {
      const name = t('shell:surfaces.newTab')
      list.push({
        key: NEW_TAB_KEY,
        kind: 'surfaces',
        id: '',
        name,
        ...NOT_A_DOC,
        title: name,
        selected: shown === 'surfaces',
        control: null,
        icon: <PaneIcon icon={AddSquareIcon} size={14} />,
        dot: null,
        code: null,
        needs: 0,
        dim: false,
        terminal: null,
        agent: '',
        shared: false,
      })
    }
    const byKey = new Map(list.map((item) => [item.key, item]))
    return arrangeSurfaceKeys(
      order,
      list.map((item) => item.key),
    ).map((key) => byKey.get(key)!)
  }, [
    t,
    td,
    tb,
    hostId,
    sessionId,
    sessionAgent,
    shown,
    selectedSideDoc,
    cannotAskInPanel,
    blankTabOpen,
    terminals,
    activeId,
    rightId,
    controls,
    browser,
    externalBrowser,
    externalTabOpen,
    readOnly,
    kinds.devices,
    devices,
    deviceId,
    opening,
    streams,
    recording,
    order,
    askingTabs,
    singles,
    docs,
  ])

  // The row remembers where each tab is, so the next one opens after them all.
  const keys = items.map((item) => item.key).join('\n')
  useEffect(() => {
    recordSurfaceOrder(panel, keys ? keys.split('\n') : [])
  }, [panel, keys])

  // A tab opened from a list in the panel goes right after the selected one.
  const selected = items.find((item) => item.selected)?.key ?? null
  useEffect(() => {
    noteSelectedTab(panel, selected)
  }, [panel, selected])

  return items
}

/** What a tab's tooltip says about who uses it. */
const CONTROL_NOTE = {
  agent: 'tabs.agentUsing',
  you: 'tabs.agentWaiting',
  asks: 'tabs.agentAsks',
} as const

/** Shows a tab: its kind in the panel, and the tab within a kind of several. */
function selectSurface(panel: string, item: Pick<SurfaceItem, 'kind' | 'id' | 'key'>): void {
  const sessionId = panelSession(panel)
  const browserSessionId = panelBrowserSession(panel)
  if (item.key === SIDE_NOTICE_KEY) return openSideNotice(panel)
  if (isDocKind(item.kind)) return selectDoc(panel, item.key, { keepNewTab: true })
  toggleSidePane(panel, item.kind, true, { keepNewTab: true })
  if (item.kind === 'surfaces') {
    requestSurfaceListFocus(panel)
  } else if (item.kind === 'terminal') showTerminal(panel, item.id)
  else if (item.kind === 'browser') {
    if (browserSessionId && item.id === EXTERNAL_BROWSER_TAB_ID) {
      useBrowserStore.getState().setExternalTabOpen(browserSessionId, true)
    } else if (browserSessionId) {
      void window.kettu.browser.selectTab(browserSessionId, item.id)
    }
  } else if (item.kind === 'devices' && sessionId) selectDevice(sessionId, item.id)
}

/** Whether closing the tab ends something that runs, which asks first. */
function endsRun(item: SurfaceItem): boolean {
  return !!item.terminal && isRunningTerminal(item.terminal)
}

/**
 * The side panel's head: the row of every tab the session has open, then **+**, and at its right
 * end the count that lists them all while only icons fit, Maximize and the side panel's button.
 * It lies in the title row beside the session's top bar.
 */
export function SurfaceTabs({
  panel,
  projectPath,
  maximized,
}: {
  panel: string
  projectPath: string | null
  maximized: boolean
}) {
  const { t } = useTranslation(['shell', 'terminal', 'browser', 'devices', 'common'])
  const sessionId = panelSession(panel)
  const browserSessionId = panelBrowserSession(panel)
  const readOnly = useSessionBotWorkReadOnly(sessionId)
  const narrow = useNarrowWindow()
  const phone = usePhoneWindow()
  const sidePanelShortcut = useFormattedShortcut('toggleSidePanel')
  const corneredArea = useCornered()
  const captioned = useCaptioned()
  const terminalPlacement = useViewStore((s) => s.terminalPlacement)
  const terminalInBottom = terminalPlacement === 'bottom' && !phone
  const isBotMain = useSessionsStore((s) =>
    sessionId ? s.byId[sessionId]?.origin === 'bot_main' : false,
  )
  // Bot main chats always keep Board docked in the side panel tab strip.
  const boardFloating = useViewStore((s) => !isBotMain && isBoardFloatingNow(s, panel, phone))
  const kinds = useSurfaceKinds(panel, projectPath)
  const items = useSurfaceItems(
    panel,
    projectPath,
    kinds,
    !terminalInBottom,
    !boardFloating,
    readOnly,
  )
  useGonePluginPanes(panel, panelHostId(panel, projectPath))
  const browserTabs = useBrowserStore((s) =>
    browserSessionId ? s.bySession[browserSessionId]?.tabs.length : 0,
  )
  const externalBrowser = useBrowserStore((s) =>
    browserSessionId ? s.externalBySession[browserSessionId] : undefined,
  )
  const browserEngine = effectiveBrowserPanelEngine(externalBrowser, readOnly)
  // Tabs whose close waits for the user's answer, the first one asked about.
  const [closing, setClosing] = useState<SurfaceItem[]>([])
  const sheetRef = useRef<HTMLElement | null>(null)
  const signature = items
    .map(
      (item) =>
        `${item.key}|${item.name}|${item.note}|${item.preview}|${item.selected}|${item.control}|${item.dot?.tone}|${item.code}|${item.needs}`,
    )
    .join('\n')
  const { stripRef, tight } = useTabRowFit(signature)
  const shown = useViewStore((s) => s.sidePane[panel])
  const builtinPages = items.filter(
    (item) => item.kind === 'browser' && item.id !== EXTERNAL_BROWSER_TAB_ID,
  ).length
  const devices = items.filter((item) => item.kind === 'devices').length
  const before = useRef({ panel, engine: browserEngine, builtinPages, devices })
  // On macOS, maximized with the sidebar collapsed or in a narrow drawer shell, the head sits in
  // the window's top left corner and leaves room for the traffic lights and corner controls.
  const cornered = corneredArea && maximized

  // Files are read and kept by project; the row says which project its panel's tabs are of.
  useEffect(() => {
    if (projectPath) notePanel(panel, projectPath)
  }, [panel, projectPath])

  // The pages an earlier run left open come back once their row shows.
  useEffect(() => {
    if (sessionId && kinds.browser) void restorePages(sessionId)
  }, [sessionId, kinds.browser])

  // Keep the synthetic external browser tab open in the strip once shown on an external engine.
  useEffect(() => {
    if (browserSessionId && browserEngine !== 'builtin' && shown === 'browser') {
      useBrowserStore.getState().setExternalTabOpen(browserSessionId, true)
    }
  }, [browserSessionId, browserEngine, shown])

  // A page or device kind that loses its last tab some other way, such as the agent closing the
  // page or the device leaving, gives way to the row's other tabs. The terminals' store does this
  // for its own; a kind still opening its first tab has had none, so it stays.
  useEffect(() => {
    const was = before.current
    before.current = { panel, engine: browserEngine, builtinPages, devices }
    if (
      shouldFoldBrowserSurface(
        { panel: was.panel, engine: was.engine, builtinPages: was.builtinPages },
        { panel, engine: browserEngine, builtinPages, shown },
      )
    ) {
      foldSurface(panel, 'browser')
    }
    if (shown === 'devices' && was.panel === panel && was.devices > 0 && devices === 0) {
      foldSurface(panel, 'devices')
    }
  }, [shown, panel, browserEngine, builtinPages, devices])

  // Ends what the tab holds, or for a kind of one only takes its tab off the row.
  const drop = useCallback(
    (item: SurfaceItem, pagesLeft: number) => {
      if (item.kind === 'terminal') {
        if (!item.terminal) return
        if (item.terminal.stale) forgetTerminal(item.id)
        else void killTerminal(item.id)
      } else if (item.kind === 'browser') {
        if (!browserSessionId) return
        if (item.id === EXTERNAL_BROWSER_TAB_ID) {
          useBrowserStore.getState().setExternalTabOpen(browserSessionId, false)
          return
        }
        const state = useBrowserStore.getState().bySession[browserSessionId]
        const closingTab = state?.tabs.find((tab) => tab.id === item.id)
        const endsTakeover =
          item.control === 'you' &&
          (pagesLeft <= 1 || (state?.agentTab === item.id && !closingTab?.opener))
        if (endsTakeover) {
          markTakenOverBrowserTabClosing(browserSessionId)
          toast(i18n.t('control:note.closed.browserTab'), undefined, { tone: 'info' })
        }
        // The last tab closes the page with it.
        if (pagesLeft > 1) void window.kettu.browser.closeTab(browserSessionId, item.id)
        else void window.kettu.browser.close(browserSessionId)
      } else if (item.kind === 'devices') {
        if (sessionId) void closeDevice(sessionId, item.id)
      } else if (item.kind === 'surfaces') {
        closeNewTab(panel)
      } else if (item.key === SIDE_NOTICE_KEY) {
        if (sessionId) closeCannotAsk(sessionId, false)
      } else if (
        item.doc?.kind === 'artifact' ||
        item.doc?.kind === 'plugin' ||
        item.doc?.kind === 'side' ||
        item.doc?.kind === 'ref'
      ) {
        closeDoc(panel, item.key)
        if (item.doc.kind === 'ref') {
          forgetReferenceReading(panel, item.doc.id)
          // Another panel's tab of the same conversation keeps it, at either of its addresses
          // (`/issues/12` and `/pull/12` are one) and whatever host that panel reads with:
          // keeping one read too many costs less than dropping one still shown.
          const shown = threadKeyOf(null, item.doc.id)
          releaseReferenceThread(referenceHostOf(panel, projectPath), item.doc.id, () =>
            Object.values(useViewStore.getState().sideDocs).some((tabs) =>
              tabs.some((tab) => tab.kind === 'ref' && threadKeyOf(null, tab.id) === shown),
            ),
          )
        }
      } else if (item.doc) {
        if (projectPath) closeFileDoc(panel, projectPath, item.doc)
        else closeDoc(panel, item.key)
      } else if (!isDocKind(item.kind)) {
        if (item.kind === 'swarm' && sessionId) markSwarmAutoOpenDismissed(sessionId)
        removeSideTab(panel, item.kind)
      }
    },
    [panel, projectPath, sessionId, browserSessionId],
  )

  // The selected tab hands the panel to its neighbour, of any kind; closing the last one either
  // collapses the side panel or shows the pane list, according to the user's setting.
  const close = useCallback(
    (item: SurfaceItem) => {
      const next = nextAfterClose(items, item)
      if (
        next === 'empty' &&
        item.kind === 'browser' &&
        item.control === 'you' &&
        browserSessionId
      ) {
        markTakenOverBrowserTabClosing(browserSessionId)
      }
      if (next === 'empty') leaveEmptySidePanel(panel)
      else if (next !== 'keep') selectSurface(panel, next.select)
      drop(item, browserTabs ?? 0)
    },
    [items, panel, browserSessionId, browserTabs, drop],
  )

  const itemsRef = useRef(items)
  const closeRef = useRef(close)
  const dropRef = useRef(drop)
  const browserTabsRef = useRef(browserTabs)
  const readOnlyRef = useRef(readOnly)
  useLayoutEffect(() => {
    itemsRef.current = items
    closeRef.current = close
    dropRef.current = drop
    browserTabsRef.current = browserTabs
    readOnlyRef.current = readOnly
  }, [items, close, drop, browserTabs, readOnly])

  // A shell still running asks first, as do a file with unsaved edits and an artifact with
  // unsaved changes.
  const requestClose = useCallback(
    (item: SurfaceItem) => {
      if (item.kind === 'surfaces' && itemsRef.current.length <= 1) return
      if (readOnly && isSurfaceKind(item.kind)) return
      if (endsRun(item)) setClosing((waiting) => [...waiting, item])
      else if (item.kind === 'file' && projectPath && asksBeforeClose(panel, projectPath, item.id))
        return
      else if (item.kind !== 'artifact') close(item)
      else {
        const targetKey = item.key
        guardArtifactLeave(item.id, () => {
          const current = itemsRef.current.find((candidate) => candidate.key === targetKey)
          if (current) closeRef.current(current)
        })
      }
    },
    [close, panel, projectPath, readOnly],
  )

  // Close others and Close to the right: `keep` takes the panel when the selected tab goes.
  const closeMany = useCallback(
    (targets: SurfaceItem[], keep: SurfaceItem) => {
      // Files with unsaved edits stay; each is closed on its own, which asks about it.
      const eligible = targets.filter((item) => {
        if (readOnly && isSurfaceKind(item.kind)) return false
        return !(item.kind === 'file' && item.dot)
      })
      if (eligible.length === 0) return
      const targetKeys = new Set(eligible.map((item) => item.key))
      const keepKey = keep.key
      const artifactIds = eligible.filter((item) => item.kind === 'artifact').map((item) => item.id)

      const finish = () => {
        const liveItems = itemsRef.current
        const liveReadOnly = readOnlyRef.current
        const going = liveItems.filter((item) => {
          if (!targetKeys.has(item.key)) return false
          if (liveReadOnly && isSurfaceKind(item.kind)) return false
          return !(item.kind === 'file' && item.dot)
        })
        if (going.length === 0) return
        const liveKeep = liveItems.find((item) => item.key === keepKey)
        if (going.some((item) => item.selected) && liveKeep) selectSurface(panel, liveKeep)
        let pagesLeft = browserTabsRef.current ?? 0
        for (const item of going.filter((other) => !endsRun(other))) {
          dropRef.current(item, pagesLeft)
          if (item.kind === 'browser' && item.id !== EXTERNAL_BROWSER_TAB_ID) pagesLeft -= 1
        }
        const running = going.filter(endsRun)
        if (running.length > 0) setClosing((waiting) => [...waiting, ...running])
      }

      if (artifactIds.length === 0) {
        finish()
        return
      }
      guardArtifactLeave(artifactIds, finish)
    },
    [panel, readOnly],
  )

  // Mod+W closes the selected tab; in Files it closes the active file tab first, and in a split
  // terminal the focused side's terminal goes.
  useEffect(
    () =>
      onAppEvent((event) => {
        if (event.kind !== 'close-side-tab') return
        const view = useViewStore.getState()
        if (view.sidePane[panel] === 'files' || view.sidePane[panel] === 'file') {
          const activeFile = shownFileTab(view, panel)
          if (activeFile && projectPath) {
            requestCloseFileTab(panel, projectPath, activeFile.id)
            return
          }
        }
        const terminals = useTerminalsStore.getState()
        const right = terminals.split[panel] ?? null
        const focused = terminals.focusedSide[panel] === 'right' && right ? right : null
        const target = items.find(
          (item) =>
            item.selected &&
            (item.kind !== 'terminal' || (focused ? item.id === focused : item.id !== right)),
        )
        if (target && !(readOnly && isSurfaceKind(target.kind))) requestClose(target)
        else if (!target) leaveEmptySidePanel(panel)
      }),
    [items, readOnly, requestClose, panel, projectPath],
  )

  const dragEnded = (event: DragEndEvent) => {
    if (event.canceled) return
    const source = event.operation.source ?? null
    if (!isSortable(source)) return
    const key = String(source.id)
    if (source.index !== source.initialIndex) {
      // Dragging the preview tab keeps it.
      keepDoc(panel, key)
      moveSurfaceTab(
        panel,
        items.map((item) => item.key),
        key,
        source.index,
      )
      return
    }
    // The sensor reads a press held for 200 ms as a drag and drops the click, so select here.
    const item = items.find((other) => other.key === key)
    if (item && event.nativeEvent?.type.startsWith('pointer')) selectSurface(panel, item)
  }

  const asked = closing[0] ?? null
  return (
    <div
      ref={sheetHeadRef}
      data-corner-head={maximized ? '' : undefined}
      className={cn(
        'kp-head kp-head--tabs app-region-drag',
        SHEET_HEAD,
        cornered && 'kp-head--cornered',
      )}
    >
      {cornered && <CornerControlsSpace className="mr-1" />}
      <div className="kp-head__main">
        <DragDropProvider sensors={tabSensors} onDragEnd={dragEnded}>
          <div
            ref={(element) => {
              stripRef.current = element
              sheetRef.current = element?.closest<HTMLElement>('.kp-pane') ?? null
            }}
            role="tablist"
            data-kettu-slot="tabs"
            aria-label={t('shell:surfaces.tabs')}
            className="kp-stabs"
            data-tight={tight || undefined}
          >
            {items.map((item, index) => (
              <SurfaceTab
                key={item.key}
                panel={panel}
                projectPath={projectPath}
                item={item}
                index={index}
                readOnly={readOnly}
                soleBlank={items.length === 1 && item.kind === 'surfaces'}
                onSelect={() => selectSurface(panel, item)}
                onClose={() => requestClose(item)}
                onCloseOthers={
                  items.some(
                    (other) => other.key !== item.key && !(readOnly && isSurfaceKind(other.kind)),
                  )
                    ? () =>
                        closeMany(
                          items.filter((other) => other.key !== item.key),
                          item,
                        )
                    : null
                }
                onCloseRight={
                  items.slice(index + 1).some((other) => !(readOnly && isSurfaceKind(other.kind)))
                    ? () => closeMany(items.slice(index + 1), item)
                    : null
                }
                onCloseAllTerminals={
                  !readOnly && item.kind === 'terminal'
                    ? () => void requestCloseAllTerminals(panel)
                    : null
                }
                onMoveTerminalToBottom={
                  item.kind === 'terminal' && !phone
                    ? () => moveTerminalPlacement('bottom', panel)
                    : null
                }
              />
            ))}
          </div>
        </DragDropProvider>
        <NewTabButton panel={panel} listShown={shown === 'surfaces'} />
        {/* The tools' own padding after it is the rest of the room. */}
        <BarRoom fixed className="-mr-2.5" />
      </div>
      <div className="kp-head__tools">
        {tight && <CountMenu items={items} onSelect={(item) => selectSurface(panel, item)} />}
        {!phone && !terminalInBottom && shown === 'terminal' && (
          <PanelButton
            label={t('terminal:panel.moveToBottom')}
            onClick={() => moveTerminalPlacement('bottom', panel)}
          >
            <PaneIcon icon={LayoutBottomIcon} size={16} />
          </PanelButton>
        )}
        {!phone && !narrow && (
          <PanelButton
            label={maximized ? t('common:pane.restore') : t('common:pane.maximize')}
            onClick={() => useViewStore.setState({ sidePaneMaximized: !maximized })}
          >
            <PaneIcon icon={maximized ? ArrowShrink01Icon : ArrowExpand01Icon} />
          </PanelButton>
        )}
        <PanelButton
          label={t('common:pane.collapse')}
          shortcut={sidePanelShortcut}
          pressed
          className="kp-head__toggle"
          onClick={() => {
            if (shown === 'swarm' && sessionId) markSwarmAutoOpenDismissed(sessionId)
            closeSidePanel(panel)
          }}
        >
          <PaneIcon icon={SidebarRightIcon} size={16} />
        </PanelButton>
      </div>
      {captioned && <CaptionSpace />}
      <UnsavedPrompt
        panel={panel}
        onClose={(path) => {
          const item = items.find((other) => other.kind === 'file' && other.id === path)
          if (item) close(item)
          else if (projectPath) closeFileTab(panel, projectPath, path)
        }}
      />
      <EndTerminal
        container={sheetRef}
        closing={asked}
        onCancel={() => setClosing((waiting) => waiting.slice(1))}
        onConfirm={() => {
          // Its place in the row as it is now: a tab closed meanwhile leaves nothing to end.
          const item = asked && items.find((other) => other.key === asked.key)
          if (item) close(item)
          setClosing((waiting) => waiting.slice(1))
        }}
      />
    </div>
  )
}

/**
 * One tab: its kind's icon on the left, the name, a status mark or exit code, a hover-revealed
 * close button on the right, and who uses it drawn on the whole tab. A terminal's is renamed in
 * place.
 */
function SurfaceTab({
  panel,
  projectPath,
  item,
  index,
  readOnly,
  soleBlank,
  onSelect,
  onClose,
  onCloseOthers,
  onCloseRight,
  onCloseAllTerminals,
  onMoveTerminalToBottom,
}: {
  panel: string
  projectPath: string | null
  item: SurfaceItem
  index: number
  readOnly: boolean
  /** True when this is the blank tab and the only tab in the row, so it has no close button. */
  soleBlank: boolean
  onSelect: () => void
  onClose: () => void
  /** Null where the row has no other tab, or none after this one. */
  onCloseOthers: (() => void) | null
  onCloseRight: (() => void) | null
  /** Present on terminal tabs to close every terminal belonging to this panel. */
  onCloseAllTerminals: (() => void) | null
  /** Present on terminal tabs on non-phone viewports to move terminals to the bottom dock. */
  onMoveTerminalToBottom: (() => void) | null
}) {
  const { t } = useTranslation(['terminal', 'browser', 'devices', 'common', 'shell', 'session'])
  const [editing, setEditing] = useState(false)
  const button = useRef<HTMLButtonElement | null>(null)
  const refocus = useRef(false)
  const renameAfterMenu = useRef(false)
  const themed = useThemeComponent('panel.tab')
  const { ref, handleRef, isDragging } = useSortable({ id: item.key, index, disabled: editing })
  // The tab's button is the drag handle, so a press on the close button never starts a drag.
  const setButton = useCallback(
    (element: HTMLButtonElement | null) => {
      button.current = element
      handleRef(element)
    },
    [handleRef],
  )
  const terminal = item.terminal
  const realSide = item.kind === 'side' && Boolean(item.doc)
  const sideSessionId = realSide ? panelSession(panel) : null
  const split = useTerminalsStore((s) => (terminal ? !!s.split[panel] : false))

  // A full row scrolls; a tab selected out of sight, such as one an agent opens, comes into view.
  useEffect(() => {
    if (item.selected) button.current?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }, [item.selected])

  useEffect(() => {
    if (editing || !refocus.current) return
    refocus.current = false
    button.current?.focus()
  }, [editing])

  const startRename = () => setEditing(true)

  useEffect(() => {
    if (!realSide || readOnly) return
    return onAppEvent((event) => {
      if (event.kind === 'rename-side-tab' && event.panel === panel && event.sideId === item.id) {
        requestAnimationFrame(startRename)
      }
    })
  }, [realSide, item.id, panel, readOnly])

  const finishRename = (value: string | null, restoreFocus: boolean) => {
    if (value !== null) {
      if (terminal) void renameTerminal(terminal.id, value)
      else if (realSide) nameSide(item.id, value)
    }
    refocus.current = restoreFocus
    setEditing(false)
  }

  const closeLabel =
    item.kind === 'devices'
      ? t('devices:actions.disconnect', { name: item.name })
      : t('browser:actions.closeTab', { name: item.name })
  const surfaceLocked = (readOnly && isSurfaceKind(item.kind)) || soleBlank
  const mention = !readOnly && isSurfaceKind(item.kind) ? MENTION_OF[item.kind] : null
  const hasTopMenuActions =
    (terminal && (!readOnly || !!onMoveTerminalToBottom)) ||
    realSide ||
    !!mention ||
    (!readOnly && item.shared) ||
    item.preview
  const hasCloseMenuActions =
    !surfaceLocked || !!onCloseOthers || !!onCloseRight || !!onCloseAllTerminals

  const tab = (
    <button
      ref={setButton}
      type="button"
      role="tab"
      aria-selected={item.selected}
      title={item.title}
      aria-label={item.doc?.kind === 'ref' ? item.title : undefined}
      data-opens={item.selected ? undefined : `pane:${item.kind}`}
      onClick={onSelect}
      onDoubleClick={() => {
        if (terminal || realSide) {
          if (!readOnly) startRename()
        } else if (item.doc) {
          keepDoc(panel, item.key)
        }
      }}
      onAuxClick={(event) => !surfaceLocked && event.button === 1 && onClose()}
      className="kp-stab__btn"
      style={editing ? { visibility: 'hidden' } : undefined}
    >
      <span className="kp-stab__icon">
        <TabMark icon={item.icon} control={item.control} />
        {(item.dot || item.needs > 0) && (
          <span aria-hidden className="kp-stab__badge" data-tone={item.dot?.tone ?? 'fox'} />
        )}
      </span>
      <span className="kp-stab__name">
        {item.name}
        {item.note && <span className="kp-stab__note"> {item.note}</span>}
      </span>
      {item.code !== null && (
        <span className="kp-stab__code" data-failed={item.code !== 0 || undefined}>
          {item.code}
        </span>
      )}
      {item.needs > 0 && <span className="kp-stab__needs">{item.needs}</span>}
      {item.agentMark && (
        <span
          role="img"
          aria-label={item.agentMark.label}
          title={item.agentMark.label}
          className="kp-stab__agent"
        >
          <AgentMark agent={item.agentMark.agentId} size={14} hostId={item.agentMark.hostId} />
        </span>
      )}
      {item.dot && (
        <span
          role="img"
          aria-label={item.dot.label}
          data-kettu-slot="status-dot"
          data-status={item.dot.tone === 'live' ? 'live' : 'active'}
          className="kp-stab__dot"
          data-tone={item.dot.tone}
        />
      )}
    </button>
  )

  return (
    <ContextMenu
      disabled={editing || (!hasTopMenuActions && !hasCloseMenuActions)}
      // The input waits for the menu to close: an open context menu holds the focus.
      onOpenChangeComplete={(open) => {
        if (open || !renameAfterMenu.current) return
        renameAfterMenu.current = false
        startRename()
      }}
    >
      <ContextMenuTrigger
        ref={ref}
        data-kettu-slot="tab"
        className={themed ? 'kp-stab-place' : 'kp-stab'}
        data-kind={item.kind}
        data-selected={item.selected || undefined}
        data-control={item.control ?? undefined}
        data-dragging={isDragging || undefined}
        data-editing={editing || undefined}
        data-dim={item.dim || undefined}
        data-preview={item.preview || undefined}
        data-closable={!editing && !surfaceLocked && !themed ? '' : undefined}
        data-has-dot={item.dot ? '' : undefined}
      >
        {/* Stays mounted while renaming, hidden under the input, so the tab keeps its width. */}
        {themed ? (
          <ThemedControl
            of={themed}
            control={tab}
            holds
            roving
            data={{
              kind: item.kind,
              name: item.name,
              note: item.note || undefined,
              selected: item.selected,
              preview: item.preview,
              dim: item.dim,
              dragging: isDragging,
              control: item.control ?? undefined,
              code: item.code === null ? undefined : String(item.code),
              failed: item.code !== null && item.code !== 0,
              needs: item.needs > 0 ? String(item.needs) : undefined,
              tone: item.dot?.tone,
              mark: item.dot?.label,
              canClose: !surfaceLocked && !editing,
              closeLabel,
            }}
            actions={{ close: surfaceLocked ? null : onClose }}
            parts={{ icon: <TabMark icon={item.icon} control={item.control} /> }}
          />
        ) : (
          tab
        )}
        {editing ? (
          <TabNameInput
            initial={item.name}
            label={realSide ? t('session:side.name') : t('terminal:tab.nameLabel')}
            onFinish={finishRename}
          />
        ) : !surfaceLocked && !themed ? (
          <button
            type="button"
            aria-label={closeLabel}
            title={closeLabel}
            onClick={(event) => {
              event.stopPropagation()
              onClose()
            }}
            onAuxClick={(event) => {
              if (event.button === 1) {
                event.stopPropagation()
                onClose()
              }
            }}
            className="kp-stab__x"
          >
            <PaneIcon icon={Cancel01Icon} size={11} />
          </button>
        ) : null}
      </ContextMenuTrigger>
      <ContextMenuContent>
        {realSide && (
          <>
            {!readOnly && (
              <ContextMenuItem
                onClick={() => {
                  renameAfterMenu.current = true
                }}
              >
                <PaneIcon icon={PencilEdit02Icon} size={16} />
                {t('session:side.rename')}
              </ContextMenuItem>
            )}
            {sideSessionId && (
              <ContextMenuItem onClick={() => popSideToFloat(sideSessionId, item.id)}>
                <PaneIcon icon={PictureInPictureOnIcon} size={16} />
                {t('session:side.popToFloat')}
              </ContextMenuItem>
            )}
          </>
        )}
        {terminal && (
          <>
            {!readOnly && (
              <>
                <ContextMenuItem
                  onClick={() => {
                    renameAfterMenu.current = true
                  }}
                >
                  <PaneIcon icon={PencilEdit02Icon} size={16} />
                  {t('terminal:tab.rename')}
                </ContextMenuItem>
                <ContextMenuItem
                  onClick={() => {
                    if (!projectPath) return
                    // Splitting sets a new terminal beside this one; unsplitting starts nothing.
                    if (!split) onSelect()
                    void toggleSplit(projectPath, panel)
                  }}
                >
                  <PaneIcon icon={Layout2ColumnIcon} size={16} />
                  {split ? t('terminal:panel.unsplit') : t('terminal:panel.split')}
                </ContextMenuItem>
              </>
            )}
            {onMoveTerminalToBottom && (
              <ContextMenuItem onClick={onMoveTerminalToBottom}>
                <PaneIcon icon={LayoutBottomIcon} size={16} />
                {t('terminal:panel.moveToBottom')}
              </ContextMenuItem>
            )}
          </>
        )}
        {mention && (
          <ContextMenuItem
            onClick={() =>
              emitAppEvent({
                kind: 'mention-into-composer',
                draft:
                  currentComposerTarget(panel)?.draft ??
                  panelSession(panel) ??
                  newSessionDraftId({
                    projectPath: newSessionPanelPath(panel),
                    noProject: isNewSessionNoProjectPanel(panel),
                    hostId: newSessionPanelHost(panel),
                  }),
                mention: surfaceMention(mention, item.id),
              })
            }
          >
            <PaneIcon icon={MessageAdd01Icon} size={16} />
            {t('shell:surfaces.reference')}
          </ContextMenuItem>
        )}
        {!readOnly && item.shared && (
          <ContextMenuItem
            onClick={() => {
              const sessionId = terminal?.sessionId ?? panelSession(panel)
              if (!sessionId) return
              if (terminal) {
                void host('terminals.revokeAccess', { sessionId, terminalId: terminal.id })
              } else if (item.kind === 'browser') {
                void window.kettu.browser.revokeTab(sessionId, item.id)
              }
            }}
          >
            <PaneIcon icon={UnavailableIcon} size={16} />
            {t('shell:surfaces.stopSharing', { agent: item.agent })}
          </ContextMenuItem>
        )}
        {item.preview && (
          <ContextMenuItem onClick={() => keepDoc(panel, item.key)}>
            <PaneIcon icon={PinIcon} size={16} />
            {t('shell:surfaces.keep')}
          </ContextMenuItem>
        )}
        {hasTopMenuActions && hasCloseMenuActions && <ContextMenuSeparator />}
        {!surfaceLocked && (
          <ContextMenuItem onClick={onClose}>
            <PaneIcon icon={Cancel01Icon} size={16} />
            {item.kind === 'devices' ? closeLabel : t('common:actions.close')}
          </ContextMenuItem>
        )}
        {(onCloseOthers || !surfaceLocked) && (
          <ContextMenuItem disabled={!onCloseOthers} onClick={() => onCloseOthers?.()}>
            <PaneIcon icon={CancelCircleIcon} size={16} />
            {t('shell:surfaces.closeOthers')}
          </ContextMenuItem>
        )}
        {(onCloseRight || !surfaceLocked) && (
          <ContextMenuItem disabled={!onCloseRight} onClick={() => onCloseRight?.()}>
            <PaneIcon icon={ArrowRight01Icon} size={16} />
            {t('shell:surfaces.closeRight')}
          </ContextMenuItem>
        )}
        {onCloseAllTerminals && (
          <ContextMenuItem onClick={onCloseAllTerminals}>
            <PaneIcon icon={CancelCircleIcon} size={16} />
            {t('terminal:tab.closeAll')}
          </ContextMenuItem>
        )}
      </ContextMenuContent>
    </ContextMenu>
  )
}

/** A terminal tab's label as a text field over the tab. Enter or a blur accepts; Esc cancels. */
function TabNameInput({
  initial,
  label,
  onFinish,
}: {
  initial: string
  label: string
  onFinish: (value: string | null, restoreFocus: boolean) => void
}) {
  // Enter unmounts the input, which blurs it in some engines; only the first outcome counts.
  const [openedWith] = useState(initial)
  const finished = useRef(false)
  const field = useRef<HTMLInputElement>(null)
  useRenameSelection(field)
  const finish = (value: string | null, restoreFocus: boolean) => {
    if (finished.current) return
    finished.current = true
    const resolved = resolveInlineRenameValue({
      value,
      openedWith,
      current: initial,
      allowEmpty: true,
    })
    onFinish(resolved.commit ? resolved.value : null, restoreFocus)
  }
  return (
    <div className="kp-stab__rename">
      <input
        ref={field}
        autoFocus
        aria-label={label}
        defaultValue={openedWith}
        autoComplete="off"
        spellCheck={false}
        onBlur={(e) => finish(e.currentTarget.value, false)}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing || e.keyCode === 229) return
          if (e.key === 'Enter') {
            e.preventDefault()
            finish(e.currentTarget.value, true)
          } else if (e.key === 'Escape') {
            e.preventDefault()
            finish(null, true)
          }
        }}
      />
    </div>
  )
}

/** **+**: opens or selects the panel's blank tab, never a dropdown menu. */
function NewTabButton({ panel, listShown }: { panel: string; listShown: boolean }) {
  const { t } = useTranslation('shell')
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <button
            type="button"
            aria-label={t('surfaces.newTab')}
            className="kp-tool kp-tool--sm app-region-no-drag"
            onClick={() => {
              if (listShown) {
                focusSurfaceList(panel)
              } else {
                openNewTab(panel)
                requestSurfaceListFocus(panel)
              }
            }}
          />
        }
      >
        <PaneIcon icon={PlusSignIcon} size={14} />
      </TooltipTrigger>
      <TooltipContent>{t('surfaces.newTab')}</TooltipContent>
    </Tooltip>
  )
}

const KIND_ORDER = ['terminal', 'browser', 'devices', 'side', 'panes'] as const

/** The count at the row's end while only icons fit: every tab by kind, the shown one checked. */
function CountMenu({
  items,
  onSelect,
}: {
  items: SurfaceItem[]
  onSelect: (item: SurfaceItem) => void
}) {
  const { t } = useTranslation(['shell', 'browser'])
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <button
            type="button"
            aria-label={t('browser:tabs.all')}
            title={t('browser:tabs.all')}
            className="kp-tool kp-tabcount app-region-no-drag"
          />
        }
      >
        <span>{items.length}</span>
        <PaneIcon icon={ArrowDown01Icon} size={12} />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="kp-tablist">
        <DropdownMenuGroup>
          <DropdownMenuLabel>{t('browser:tabs.count', { count: items.length })}</DropdownMenuLabel>
        </DropdownMenuGroup>
        {KIND_ORDER.map((kind) => {
          const own = items.filter((item) =>
            kind === 'panes'
              ? !isSurfaceKind(item.kind) && item.kind !== 'side'
              : item.kind === kind,
          )
          if (own.length === 0) return null
          return (
            <DropdownMenuGroup key={kind}>
              <DropdownMenuSeparator />
              <DropdownMenuLabel>{t(`shell:surfaces.kinds.${kind}`)}</DropdownMenuLabel>
              {own.map((item) => (
                <DropdownMenuItem
                  key={item.key}
                  data-opens={`pane:${item.kind}`}
                  onClick={() => onSelect(item)}
                >
                  <span className="kp-tablist__mark">{item.icon}</span>
                  <span className="kp-tablist__text">
                    <span className="kp-tablist__name">{item.name}</span>
                  </span>
                  {item.selected && (
                    <PaneIcon icon={Tick02Icon} size={14} className="kp-tablist__check" />
                  )}
                </DropdownMenuItem>
              ))}
            </DropdownMenuGroup>
          )
        })}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

/** "End this terminal?", asked over the panel before a running terminal's tab closes. */
function EndTerminal({
  container,
  closing,
  onCancel,
  onConfirm,
}: {
  container: RefObject<HTMLElement | null>
  closing: SurfaceItem | null
  onCancel: () => void
  onConfirm: () => void
}) {
  const { t } = useTranslation(['terminal', 'common'])
  return (
    <AlertDialog open={!!closing} onOpenChange={(open) => !open && onCancel()}>
      <AlertDialogPrimitive.Portal container={container}>
        <AlertDialogPrimitive.Backdrop className="kp-confirm app-region-no-drag" />
        <AlertDialogPrimitive.Popup className="kp-confirm__card" data-overlay-layer="">
          <AlertDialogPrimitive.Title>{t('closeDialog.title')}</AlertDialogPrimitive.Title>
          <AlertDialogPrimitive.Description>
            <Trans
              t={t}
              i18nKey="closeDialog.body"
              components={{
                title: <span className="kp-mono text-primary">{closing?.terminal?.title}</span>,
              }}
            />
          </AlertDialogPrimitive.Description>
          <span className="kp-confirm__acts">
            <AlertDialogPrimitive.Close className="kp-btn">
              {t('common:actions.cancel')}
            </AlertDialogPrimitive.Close>
            <button type="button" className="kp-btn kp-btn--danger" onClick={onConfirm}>
              {t('closeDialog.confirm')}
            </button>
          </span>
        </AlertDialogPrimitive.Popup>
      </AlertDialogPrimitive.Portal>
    </AlertDialog>
  )
}
