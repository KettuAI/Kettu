import {
  useLayoutEffect,
  useRef,
  useState,
  type ComponentProps,
  type ReactNode,
  type RefObject,
} from 'react'
import type { IconSvgElement } from '@hugeicons/react'
import {
  ArrowDown01Icon,
  Cancel01Icon,
  Chatting01Icon,
  MoreHorizontalIcon,
  PictureInPictureExitIcon,
  SidebarRightIcon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { countSwarmActivity } from '@shared/swarm'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuTrigger,
} from '@renderer/components/ui/dropdown-menu'
import { putBack } from '@renderer/app/session-window'
import { GlideHighlight } from '@renderer/components/glide-highlight'
import { useGlideRows } from '@renderer/components/glide-rows'
import type { SessionWorkspaceModel } from '@renderer/features/session/session-header-hooks'
import { drawnKey } from '@renderer/features/theme-components/hooks'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { summaryParts } from '@renderer/features/board/board-model'
import { useBoardActivity, useBoardNews } from '@renderer/features/board/use-board-activity'
import { useSwarmContext } from '@renderer/features/swarm/use-swarm'
import { useSwarmApprovals } from '@renderer/features/swarm/use-swarm-approvals'
import { toggleAllFloats } from '@renderer/features/side-window/side-actions'
import {
  SideHeaderButton,
  type SideToolState,
} from '@renderer/features/side-window/side-header-menu'
import { useSideTool } from '@renderer/features/side-window/use-sides'
import { TurnDots } from '@renderer/features/session/turn-dots'
import { useSessionView } from '@renderer/features/session/use-thread'
import { usePane } from '@renderer/features/split/pane-context'
import { PartBoundary } from '@renderer/components/part-boundary'
import {
  DeleteSessionDialog,
  SessionMenuHeader,
  SessionMenuItems,
} from '@renderer/features/sidebar/session-menu-lazy'
import { runSessionMenuAccelerator } from '@renderer/features/sidebar/session-menu-model'
import { hostOfPath } from '@renderer/lib/host-paths'
import { isMac } from '@renderer/lib/platform'
import { useFormattedShortcut } from '@renderer/lib/shortcuts'
import { ownSession } from '@renderer/lib/window-role'
import { cn } from '@renderer/lib/utils'
import { useDevicesStore } from '@renderer/stores/devices'
import { useBrowserStore } from '@renderer/stores/browser'
import { useTerminalAllowed } from '@renderer/stores/hosts'
import { useProjectsStore } from '@renderer/stores/projects'
import type { SteadySummary } from '@renderer/stores/session-nodes'
import { sessionTitle, useSessionsStore } from '@renderer/stores/sessions'
import { useAwayKeys } from '@renderer/stores/tab-windows'
import {
  botOfPanel,
  closeSplitPane,
  focusPane,
  isBoardFloatingNow,
  isFloatingBoardOpen,
  isNewSessionPanel,
  newSessionPanelHost,
  panelBrowserSession,
  panelSession,
  shownPanel,
  toggleBoard,
  toggleSidePane,
  useViewStore,
  visibleSidePane,
  type SidePane,
} from '@renderer/stores/view'
import { usePhoneWindow } from './narrow'
import { reopenSidePanel } from './open-surfaces'
import type { PartName } from './parts'
import { requestSurfaceListFocus, SURFACE_ICON } from './surface-icons'
import { AwayCorner, PaneIcon } from './panel-button'
import { BarGroup } from './top-bar'
import {
  computeTopBarToolSlots,
  subscribeTopBarOuterMetrics,
  type TopBarOuterMetrics,
} from './top-bar-layout'
import { useWindowAction } from './window-actions'

function useShownVisiblePane(panel: string, projectPath: string | null): SidePane | undefined {
  const sessionId = panelSession(panel)
  const projects = useProjectsStore((s) => s.projects)
  const phone = usePhoneWindow()
  const remote =
    projectPath !== null
      ? hostOfPath(projectPath) !== null
      : isNewSessionPanel(panel) && newSessionPanelHost(panel) !== null
  const terminalAllowed = useTerminalAllowed(projectPath)
  const isBotMain = useSessionsStore(
    (s) =>
      botOfPanel(panel) !== null || (sessionId ? s.byId[sessionId]?.origin === 'bot_main' : false),
  )
  return useViewStore((s) =>
    shownPanel(s, projects) === panel
      ? visibleSidePane(s, panel, { remote, terminalAllowed, phone, botMain: isBotMain })
      : undefined,
  )
}

/**
 * 会话顶栏右侧工具区：常驻看板和文件快捷按钮，分屏时显示关闭窗格按钮，
 * 面板收起时最右为侧边面板开关（展开后该开关移至面板标签行最右以保持同坐标）。
 */
export function HeaderTools({
  projectPath,
  panel,
  summary,
  onRename,
  onNewSubSession,
  menu,
}: {
  projectPath: string | null
  /** 当前会话对应的侧边面板标识，或新建会话时的面板标识。 */
  panel: string
  /** 所属会话摘要；传入 `onRename` 时额外渲染会话更多菜单。 */
  summary?: SteadySummary
  onRename?: () => void
  onNewSubSession?: () => void
  /** 关闭会话菜单后的焦点移交配置。 */
  menu?: { finalFocus: () => boolean; onOpenChangeComplete: (open: boolean) => void }
}) {
  const sessionId = panelSession(panel)
  const pane = usePane()
  const shownPane = useShownVisiblePane(panel, projectPath)
  const panelOpen = shownPane !== undefined
  // Main sessions and New session views with a selected project expose Board; sub-agents show their parent's work.
  const board = useSessionsStore((s) => {
    if (!sessionId) return projectPath !== null
    const origin = s.byId[sessionId]?.origin
    return origin !== undefined && origin !== 'subagent'
  })
  const ref = useRef<HTMLDivElement>(null)
  const own = ownSession()
  const fixedSlots = (pane?.split || own ? 1 : 0) + (panelOpen ? 0 : 1)
  const slots = useToolSlots(ref, fixedSlots)
  const tools = useBarTools({
    panel,
    sessionId,
    board,
    files: sessionId !== null || projectPath !== null,
    shownPane,
  })
  // The side chat is opened from nowhere else in view, so it is the last one to go.
  const last = tools.at(-1)
  const buttons =
    slots > 0 && slots < tools.length && last?.id === 'side'
      ? [...tools.slice(0, slots - 1), last]
      : tools.slice(0, slots)
  const hidden = tools.filter((tool) => !buttons.includes(tool))
  useGlideRows(ref, '.kp-tool')
  return (
    <BarGroup ref={ref} className="kp-bar-tools ks-glide-zone">
      <GlideHighlight className="rounded-lg bg-hover" />
      {summary && onRename && onNewSubSession && (
        <SessionMoreMenu
          summary={summary}
          onRename={onRename}
          onNewSubSession={onNewSubSession}
          menu={menu}
        />
      )}
      {buttons.map((tool) =>
        tool.id === 'side' && sessionId && tool.sideState ? (
          <SideHeaderButton
            key={tool.id}
            sessionId={sessionId}
            side={tool.sideState}
            shortcut={tool.shortcut}
            onFocusPane={() => {
              if (pane && !pane.focused) focusPane(pane.paneId)
            }}
          />
        ) : (
          <BarButton
            key={tool.id}
            id={tool.id}
            label={tool.label}
            icon={tool.icon}
            mark={tool.dot}
            shortcut={tool.shortcut}
            running={tool.running}
            pressed={tool.open}
            away={tool.away}
            part={tool.open ? undefined : `pane:${tool.id}`}
            onClick={tool.onSelect}
          >
            {tool.dot && <span aria-hidden data-tool={tool.id} className={dotClass(tool.dot)} />}
          </BarButton>
        ),
      )}
      <ClosePaneButton />
      {own && <PutBackButton sessionId={own.sessionId} />}
      <SidePanelButton panel={panel} projectPath={projectPath} hiddenTools={hidden} />
    </BarGroup>
  )
}

/** 顶栏快捷按钮定义，对应侧边面板中的常用标签。 */
interface Tool {
  id: 'swarm' | 'board' | 'files' | 'side'
  /** 悬停提示文案，必要时附带运行与待处理摘要。 */
  label: string
  icon: IconSvgElement
  /** 对应标签当前正在侧边面板展示。 */
  open: boolean
  dot?: 'news' | 'needs'
  shortcut?: string
  /** Draws running dots in place of its icon. */
  running?: boolean
  /** It shows in a window of its own, which a click brings forward. */
  away?: boolean
  /** Extra state carried for the side chat header menu button. */
  sideState?: SideToolState
  onSelect: () => void
}

/** 计算顶栏在保证标题可读的前提下最多可容纳的快捷按钮数量（基于不受 `compactBar` 内边距影响的外层容器宽度）。 */
function useToolSlots(ref: RefObject<HTMLElement | null>, fixedSlots: number): number {
  const [slots, setSlots] = useState(Number.POSITIVE_INFINITY)
  const metricsRef = useRef<TopBarOuterMetrics | null>(null)
  const fixedSlotsRef = useRef(fixedSlots)

  useLayoutEffect(() => {
    fixedSlotsRef.current = fixedSlots
    const metrics = metricsRef.current
    if (!metrics || metrics.outerWidth <= 0) return
    const next = computeTopBarToolSlots(metrics, fixedSlots)
    setSlots((prev) => (prev === next ? prev : next))
  }, [fixedSlots])

  useLayoutEffect(() => {
    const bar = ref.current?.closest('header')
    if (!bar) return
    return subscribeTopBarOuterMetrics(bar, (metrics) => {
      metricsRef.current = metrics
      if (metrics.outerWidth <= 0) return
      const next = computeTopBarToolSlots(metrics, fixedSlotsRef.current)
      setSlots((prev) => (prev === next ? prev : next))
    })
  }, [ref])
  return slots
}

/** 顶栏快捷按钮列表：依次为看板、文件和侧聊。 */
function useBarTools({
  panel,
  sessionId,
  board,
  files,
  shownPane,
}: {
  panel: string
  sessionId: string | null
  board: boolean
  files: boolean
  shownPane: SidePane | undefined
}): Tool[] {
  const { t } = useTranslation('shell')
  const { t: tb } = useTranslation('board')
  const context = usePane()
  const phone = usePhoneWindow()
  const isBotMain = useSessionsStore((s) =>
    sessionId ? s.byId[sessionId]?.origin === 'bot_main' : false,
  )
  const boardFloating = useViewStore((s) => !isBotMain && isBoardFloatingNow(s, panel, phone))
  const floatingBoardOpen = useViewStore((s) => !isBotMain && isFloatingBoardOpen(s, panel, phone))
  const activity = useBoardActivity(sessionId ?? '')
  const boardNews = useBoardNews(sessionId)
  const swarm = useSwarmContext(sessionId)
  const { approvals: swarmApprovals } = useSwarmApprovals(
    swarm.coordinatorSessionId,
    swarm.snapshot,
  )
  // 选中标签并打开面板；非焦点分屏点击时先聚焦该分屏。
  const select = (id: Exclude<Tool['id'], 'side'>) => () => {
    if (context && !context.focused) focusPane(context.paneId)
    if (id === 'board' && boardFloating) {
      toggleBoard(panel)
      return
    }
    if (id === 'swarm') {
      toggleSidePane(panel, 'swarm')
      return
    }
    toggleSidePane(panel, id, true)
  }
  const swarmShortcut = useFormattedShortcut('toggleSwarm')
  const side = useSideTool(sessionId)
  const sideShortcut = useFormattedShortcut('sideChat')
  const awayKeys = useAwayKeys(panel)
  const away = (id: SidePane): { open: false; away: true } | undefined =>
    awayKeys.has(`${id}:`) ? { open: false, away: true } : undefined
  const tools: Tool[] = []
  if (swarm.hasSwarm && sessionId) {
    const { workingCount: activeCount, needsYouCount: waitingApproval } = countSwarmActivity(
      swarm.snapshot,
      swarmApprovals,
      swarm.badge,
    )
    const swarmDot: Tool['dot'] =
      waitingApproval > 0 ? 'needs' : activeCount > 0 && shownPane !== 'swarm' ? 'news' : undefined
    tools.push({
      id: 'swarm',
      label: [
        t('headerTools.swarm'),
        activeCount > 0 ? t('surfaces.swarmLive', { count: activeCount }) : null,
        swarmShortcut,
      ]
        .filter(Boolean)
        .join(' \u00b7 '),
      icon: SURFACE_ICON.swarm,
      open: shownPane === 'swarm',
      dot: swarmDot,
      ...away('swarm'),
      onSelect: select('swarm'),
    })
  }
  if (board) {
    const parts = summaryParts(tb, activity)
    tools.push({
      id: 'board',
      label: [t('headerTools.board'), parts.running, parts.needs].filter(Boolean).join(' \u00b7 '),
      icon: SURFACE_ICON.board,
      open: boardFloating ? floatingBoardOpen : shownPane === 'board',
      dot: boardNews,
      ...away('board'),
      onSelect: select('board'),
    })
  }
  if (files) {
    tools.push({
      id: 'files',
      label: t('headerTools.files'),
      icon: SURFACE_ICON.files,
      open: shownPane === 'files',
      ...away('files'),
      onSelect: select('files'),
    })
  }
  if (side && sessionId) {
    tools.push({
      id: 'side',
      icon: Chatting01Icon,
      ...side,
      sideState: side,
      shortcut: sideShortcut,
      onSelect: () => {
        if (context && !context.focused) focusPane(context.paneId)
        toggleAllFloats(sessionId)
      },
    })
  }
  return tools
}

function dotClass(dot: 'news' | 'needs'): string {
  return dot === 'needs' ? 'kp-bar-dot kp-bar-dot--needs' : 'kp-bar-dot'
}

/** 分屏关闭按钮：仅在多窗格分屏时显示，单窗格不显示 ×。 */
export function ClosePaneButton() {
  const { t } = useTranslation('shell')
  const pane = usePane()
  if (!pane?.split) return null
  return (
    <BarButton
      id="close"
      label={t('headerTools.closePane')}
      icon={Cancel01Icon}
      onClick={() => closeSplitPane(pane.paneId, pane.focused)}
    />
  )
}

/** Puts a session's own window back in the main window. */
function PutBackButton({ sessionId }: { sessionId: string }) {
  const { t } = useTranslation('sidebar')
  return (
    <BarButton
      id="put-back"
      label={t('row.putBack')}
      icon={PictureInPictureExitIcon}
      onClick={() => void putBack(sessionId)}
    />
  )
}

/** 顶栏 28px 图标按钮，悬停展示提示。 */
function BarButton({
  id,
  label,
  icon,
  mark,
  shortcut,
  notices,
  running = false,
  pressed,
  away = false,
  part,
  onClick,
  children,
}: {
  id: string
  label: string
  icon: IconSvgElement
  mark?: 'news' | 'needs'
  shortcut?: string
  notices?: readonly string[]
  running?: boolean
  pressed?: boolean
  away?: boolean
  /** What `onClick` needs the code of. */
  part?: PartName
  onClick: () => void
  children?: ReactNode
}) {
  const { t } = useTranslation('shell')
  const draw = useWindowAction()
  const hasNotices = !!notices && notices.length > 0
  const { button } = draw(
    <button
      type="button"
      aria-label={away ? t('tabWindow.mark', { name: label }) : label}
      aria-pressed={pressed}
      data-away={away || undefined}
      data-opens={part}
      onClick={onClick}
      className="kp-tool"
    />,
    { id, place: 'page', label, pressed, mark },
    (size = 16) => <PaneIcon icon={icon} size={size} />,
  )
  return (
    <Tooltip key={drawnKey(button)}>
      <TooltipTrigger render={button}>
        {running ? (
          <TurnDots phase="working" className="size-3.5 text-(--control-on)" />
        ) : (
          <PaneIcon icon={icon} size={16} />
        )}
        {away && <AwayCorner />}
        {children}
      </TooltipTrigger>
      <TooltipContent className={cn((hasNotices || away) && 'flex-col items-start gap-0.5')}>
        <span>
          {label}
          {shortcut && (
            <>
              {' '}
              <span className="opacity-60">{shortcut}</span>
            </>
          )}
        </span>
        {away && <span className="opacity-60">{t('tabWindow.away')}</span>}
        {notices?.map((notice) => (
          <span key={notice} className="opacity-60">
            {notice}
          </span>
        ))}
      </TooltipContent>
    </Tooltip>
  )
}

/**
 * 面板收起时位于顶栏最右的侧边面板开关：打开上次标签或空面板列表，
 * 并聚合面板内不可见的提醒（Agent 新开页/设备、窄窗格折起的快捷按钮提醒）。
 */
export function SidePanelButton({
  panel,
  projectPath,
  hiddenTools = [],
}: {
  panel: string
  projectPath: string | null
  hiddenTools?: readonly Tool[]
}) {
  const { t } = useTranslation(['common', 'shell'])
  const context = usePane()
  const sessionId = panelSession(panel)
  const browserSessionId = panelBrowserSession(panel)
  const shown = useShownVisiblePane(panel, projectPath) !== undefined
  const last = useViewStore((s) => s.sideLast[panel])
  const pageNews = useBrowserStore((s) => (browserSessionId ? !!s.unseen[browserSessionId] : false))
  const deviceNews = useDevicesStore((s) => (sessionId ? !!s.unseen[sessionId] : false))
  const sidePanelShortcut = useFormattedShortcut('toggleSidePanel')
  if (shown) return null
  const hiddenDot = hiddenTools.some((tool) => tool.dot === 'needs')
    ? 'needs'
    : hiddenTools.some((tool) => tool.dot)
      ? 'news'
      : undefined
  const mark: 'news' | 'needs' | undefined =
    hiddenDot === 'needs' ? 'needs' : hiddenDot || pageNews || deviceNews ? 'news' : undefined
  const notices: string[] = []
  for (const tool of hiddenTools) {
    if (tool.dot) notices.push(tool.label)
  }
  if (pageNews || deviceNews) notices.push(t('shell:surfaces.news'))
  return (
    <BarButton
      id="panel"
      label={t('common:pane.open')}
      icon={SidebarRightIcon}
      mark={mark}
      shortcut={sidePanelShortcut}
      notices={notices}
      part={last && `pane:${last}`}
      onClick={() => {
        if (context && !context.focused) focusPane(context.paneId)
        if (reopenSidePanel(panel, projectPath)) requestSurfaceListFocus(panel)
      }}
    >
      {mark && <span aria-hidden className={dotClass(mark)} />}
    </BarButton>
  )
}

/**
 * The session's More menu: who runs it, then what can be done with it from here, as the sidebar
 * row's menu does with what a row needs.
 */
export function SessionMoreMenu({
  summary,
  onRename,
  onNewSubSession,
  menu,
  trigger = 'tool',
  scripts,
}: {
  summary: SteadySummary
  onRename: () => void
  onNewSubSession: () => void
  menu?: { finalFocus: () => boolean; onOpenChangeComplete: (open: boolean) => void }
  /** A pane button, or the chevron right after the session's title. */
  trigger?: 'tool' | 'title'
  scripts?: { model: SessionWorkspaceModel; onManage: () => void }
}) {
  const { t } = useTranslation('sidebar')
  const [deleting, setDeleting] = useState(false)
  const [open, setOpen] = useState(false)
  const draw = useWindowAction()
  const own = (
    <button
      type="button"
      aria-label={t('row.more')}
      className={trigger === 'title' ? 'ks-title-more' : 'kp-tool'}
    />
  )
  const button =
    trigger === 'title'
      ? own
      : draw(own, { id: 'session', place: 'page', label: t('row.more') }, (size = 16) => (
          <PaneIcon icon={MoreHorizontalIcon} size={size} />
        )).button
  return (
    <>
      <DropdownMenu
        open={open}
        onOpenChange={setOpen}
        onOpenChangeComplete={menu?.onOpenChangeComplete}
      >
        <Tooltip key={drawnKey(button)}>
          <TooltipTrigger render={<DropdownMenuTrigger render={button} />}>
            {trigger === 'title' ? (
              <PaneIcon icon={ArrowDown01Icon} size={12} />
            ) : (
              <PaneIcon icon={MoreHorizontalIcon} size={16} />
            )}
          </TooltipTrigger>
          <TooltipContent>{t('row.more')}</TooltipContent>
        </Tooltip>
        <DropdownMenuContent
          align="start"
          className={summary.task ? 'min-w-68' : 'w-68'}
          finalFocus={menu?.finalFocus}
          onKeyDown={(event) => runSessionMenuAccelerator(event, isMac)}
        >
          <PartBoundary>
            <MoreMenuContent
              sessionId={summary.id}
              onRename={onRename}
              onNewSubSession={onNewSubSession}
              onDelete={() => setDeleting(true)}
              onClose={() => setOpen(false)}
              scripts={scripts}
            />
          </PartBoundary>
        </DropdownMenuContent>
      </DropdownMenu>
      {deleting && (
        <PartBoundary>
          <DeleteSessionDialog
            sessionId={summary.id}
            title={sessionTitle(summary)}
            open={deleting}
            onOpenChange={setDeleting}
          />
        </PartBoundary>
      )}
    </>
  )
}

/** What the open More menu holds. It follows the session, which the button for it does not. */
function MoreMenuContent({
  sessionId,
  ...items
}: { sessionId: string } & Omit<ComponentProps<typeof SessionMenuItems>, 'summary' | 'place'>) {
  const summary = useSessionsStore((s) => s.byId[sessionId])
  const session = useSessionView(sessionId)
  if (!summary) return null
  return (
    <>
      <SessionMenuHeader summary={summary} session={session} />
      <SessionMenuItems summary={summary} place="more" {...items} />
    </>
  )
}
