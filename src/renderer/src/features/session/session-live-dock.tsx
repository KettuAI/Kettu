import {
  Fragment,
  memo,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useState,
  type ReactNode,
} from 'react'
import {
  ArrowDown01Icon,
  ArrowRight01Icon,
  ArrowTurnBackwardIcon,
  ArrowUp01Icon,
  ComputerIcon,
  ComputerTerminal01Icon,
  Cursor02Icon,
  DashboardSquare01Icon,
  Globe02Icon,
  Key01Icon,
  KeyboardIcon,
  Layers01Icon,
  LockPasswordIcon,
  SmartPhone01Icon,
  StopCircleIcon,
} from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'
import { Trans, useTranslation } from 'react-i18next'
import { useShallow } from 'zustand/react/shallow'
import { activeBrowserControl } from '@shared/browser'
import { stopShortcutText } from '@shared/computer-use'
import type { ControlAgent, ControlAsk } from '@shared/control'
import type { AgentId, ComputerUseView } from '@shared/thread'
import { useControlAgent } from '@renderer/components/control/use-control-agent'
import { Spinner } from '@renderer/components/ui/spinner'
import { usePane } from '@renderer/features/split/pane-context'
import { SWARM_ICON } from '@renderer/features/swarm/swarm-icon'
import { useSwarmContext } from '@renderer/features/swarm/use-swarm'
import '@renderer/features/swarm/swarm.css'
import { errorMessage, host } from '@renderer/lib/host'
import { isWeb, platform } from '@renderer/lib/platform'
import { useFormattedShortcut } from '@renderer/lib/shortcuts'
import { useSeconds } from '@renderer/lib/use-now'
import { cn } from '@renderer/lib/utils'
import { openBotBrowser } from '@renderer/stores/bot-panel'
import { useBrowserStore } from '@renderer/stores/browser'
import { controlDevice, useDevicesStore } from '@renderer/stores/devices'
import { useProjectsStore } from '@renderer/stores/projects'
import { useSessionsStore } from '@renderer/stores/sessions'
import { useSettingsStore } from '@renderer/stores/settings'
import {
  handBackTerminal,
  orderTerminals,
  revealTerminal,
  takeOverTerminal,
  useTerminalsStore,
} from '@renderer/stores/terminals'
import { useThreadsStore } from '@renderer/stores/threads'
import {
  focusPane,
  isBotBoardPanel,
  shownPanel,
  toggleBoard,
  toggleSidePane,
  useViewStore,
} from '@renderer/stores/view'
import { useAppIcon } from './app-icon'
import {
  buildDockEntries,
  formatBackgroundDisplay,
  formatGroupPreview,
  isDockGroupEntry,
  reconcilePopoverState,
  selectScheduleHint,
  type BackgroundWork,
  type DockEntry,
  type DockGroupEntry,
  type DockGroupItem,
  type DockGroupKind,
  type DockPopoverMode,
  type DockSwarmInput,
  type ScheduleHint,
} from './live-dock-model'
import { TurnDots } from './turn-dots'

/** How far back from the thread's end a waiting computer app card is looked for. */
const WAITING_LOOKBACK = 40

/** The app's own icon as the system draws it, or a fallback window/computer glyph. */
function AppMark({ icon, app }: { icon: string | null; app: string | null }) {
  return (
    <span className="ctl-app-icon">
      {icon ? (
        <img src={icon} alt="" draggable={false} />
      ) : (
        <HugeiconsIcon
          icon={app ? DashboardSquare01Icon : ComputerIcon}
          strokeWidth={1.9}
          aria-hidden
          className="size-3.75"
        />
      )}
    </span>
  )
}

/** The name of the app a computer_app card in this session waits on the user to allow. */
function useWaitingApp(sessionId: string, enabled: boolean): string | null {
  return useThreadsStore((s) => {
    if (!enabled) return null
    const state = s.replicas[sessionId]?.state
    if (!state) return null
    const { order, byId } = state
    for (let i = order.length - 1; i >= Math.max(0, order.length - WAITING_LOOKBACK); i--) {
      const entry = byId[order[i]!]
      if (entry?.kind === 'computer_app' && entry.decision === null) return entry.appName
    }
    return null
  })
}

/**
 * Isolated second ticker mounted only while a single background timer needs live countdown updates,
 * keeping the rest of the dock free from per-second re-renders.
 */
function BackgroundCountdownRow({
  work,
  hint,
  onOpenBoard,
  item,
}: {
  work: BackgroundWork
  hint: ScheduleHint
  onOpenBoard?: () => void
  item?: boolean
}) {
  const { t } = useTranslation('session')
  const now = useSeconds()
  const display = formatBackgroundDisplay(t, work, hint, now)
  return (
    <BackgroundRowView
      headline={display.headline}
      hint={display.hint}
      openBoardLabel={t('stillRunning.openBoard')}
      onOpenBoard={onOpenBoard}
      item={item}
    />
  )
}

function BackgroundRowView({
  headline,
  hint,
  openBoardLabel,
  onOpenBoard,
  item,
}: {
  headline: string
  hint: string | null
  openBoardLabel: string
  onOpenBoard?: () => void
  item?: boolean
}) {
  const fullTitle = hint ? `${headline} · ${hint}` : headline
  return (
    <div
      className="ks-row"
      data-entry-key="background"
      data-priority="5"
      data-tone="neutral"
      data-item={item ? '' : undefined}
    >
      <span className="ks-row__mark" aria-hidden>
        <TurnDots phase="working" slower={1.5} className="ks-row__dots" />
      </span>
      <span className="ks-row__text" role="status" title={fullTitle}>
        <b>{headline}</b>
        {hint && (
          <>
            <i aria-hidden>·</i>
            <span className="ks-row__sub">{hint}</span>
          </>
        )}
      </span>
      {onOpenBoard && (
        <div className="ks-row__end">
          <button type="button" className="ks-tray-btn ks-tray-btn--quiet" onClick={onOpenBoard}>
            {openBoardLabel}
            <HugeiconsIcon icon={ArrowRight01Icon} strokeWidth={2} className="size-3" aria-hidden />
          </button>
        </div>
      )}
    </div>
  )
}

function AskText({
  ask,
  agentName,
  fallback,
}: {
  ask: ControlAsk
  agentName: string
  fallback: string
}) {
  const { t } = useTranslation('control')
  return (
    <Trans
      t={t}
      i18nKey={ask.target ? `label.asks.${ask.step}` : `label.asksHere.${ask.step}`}
      values={{ agent: agentName, target: ask.target ?? fallback }}
      components={{ b: <b dir="auto" /> }}
    />
  )
}

interface DockHandlers {
  agent: ControlAgent | null
  computerIcon: string | null
  stopTitle: string
  scheduleHint: ScheduleHint
  onComputerTakeOver: () => void
  onComputerHandBack: () => void
  onComputerStop: () => void
  onBrowserTakeOver: () => void
  onBrowserHandBack: () => void
  onBrowserDone: () => void
  onOpenBrowser?: () => void
  onDeviceTakeOver: (id: string) => void
  onDeviceHandBack: (id: string) => void
  onTerminalTakeOver: (id: string) => void
  onTerminalHandBack: (id: string) => void
  onTerminalPassword: (id: string) => void
  onOpenBoard?: () => void
  onOpenSwarm: () => void
}

function GroupSubList({ entry, handlers }: { entry: DockGroupEntry; handlers: DockHandlers }) {
  const { t } = useTranslation('control')
  const isTerminal = entry.groupKind === 'terminals'
  const takeOver = (item: DockGroupItem) => {
    if (item.surface === 'terminal') handlers.onTerminalTakeOver(item.id)
    else handlers.onDeviceTakeOver(item.id)
  }

  return (
    <div className="ks-sublist" data-group-list={entry.groupKind} role="list">
      {entry.items.map((item) => (
        <div
          key={item.id}
          role="listitem"
          className="ks-subitem"
          data-item-id={item.id}
          data-acting={item.acting ? '' : undefined}
        >
          <span className="ks-subitem__dot" aria-hidden />
          <span
            className={cn('ks-subitem__name', isTerminal && 'font-mono')}
            title={item.name}
            dir="auto"
          >
            {item.name}
          </span>
          <button
            type="button"
            className="ks-tray-btn ks-tray-btn--quiet"
            onClick={() => takeOver(item)}
          >
            <HugeiconsIcon icon={Cursor02Icon} strokeWidth={1.9} className="size-3.5" aria-hidden />
            {t('actions.takeOver')}
          </button>
        </div>
      ))}
    </div>
  )
}

function DockEntryRow({
  entry,
  handlers,
  more,
  error,
  item,
  groupExpanded,
  onToggleGroup,
}: {
  entry: DockEntry
  handlers: DockHandlers
  /** The control that opens the rest, at rest only. */
  more?: ReactNode
  /** Why this row's last action failed, in place of its text. */
  error?: string | null
  /** A row of the open list rather than the one at rest. */
  item?: boolean
  groupExpanded?: boolean
  onToggleGroup?: () => void
}) {
  const { t: tControl } = useTranslation('control')
  const { t: tSession } = useTranslation('session')
  const { t: tTerminal } = useTranslation('terminal')
  const { t: tBots } = useTranslation('bots')
  const swarmShortcut = useFormattedShortcut('toggleSwarm')
  const textId = useId()
  const agentName = handlers.agent?.name ?? tControl('agent')
  const b = <b dir="auto" />

  if (entry.kind === 'background') {
    const needsCountdown = entry.work.scheduled === 1 && handlers.scheduleHint.fireAt !== null
    if (needsCountdown) {
      return (
        <BackgroundCountdownRow
          work={entry.work}
          hint={handlers.scheduleHint}
          onOpenBoard={handlers.onOpenBoard}
          item={item}
        />
      )
    }
    const display = formatBackgroundDisplay(tSession, entry.work, handlers.scheduleHint)
    return (
      <BackgroundRowView
        headline={display.headline}
        hint={display.hint}
        openBoardLabel={tSession('stillRunning.openBoard')}
        onOpenBoard={handlers.onOpenBoard}
        item={item}
      />
    )
  }

  if (isDockGroupEntry(entry)) {
    const preview = formatGroupPreview(tControl, entry.items)
    const isTerminals = entry.groupKind === 'terminals'
    const count = entry.items.length
    const titleKey = isTerminals ? 'dock.groupTerminals' : 'dock.groupDevices'
    const icon = isTerminals ? ComputerTerminal01Icon : SmartPhone01Icon
    const inner = (
      <>
        <span className="ks-row__mark" aria-hidden>
          <HugeiconsIcon icon={icon} strokeWidth={1.9} className="size-3.75" />
        </span>
        {error ? (
          <span role="alert" className="ks-row__text ks-row__error" title={error}>
            {error}
          </span>
        ) : (
          <span className="ks-row__text" title={preview}>
            <Trans t={tControl} i18nKey={titleKey} values={{ count }} components={{ b }} />
            <i aria-hidden>·</i>
            <span className={cn('ks-row__sub', isTerminals && 'font-mono')}>{preview}</span>
          </span>
        )}
      </>
    )
    if (more) {
      return (
        <div
          className="ks-row"
          data-entry-key={entry.key}
          data-priority={entry.priority}
          data-tone={entry.tone}
          data-group={entry.groupKind}
        >
          {inner}
          <div className="ks-row__end">{more}</div>
        </div>
      )
    }
    return (
      <button
        type="button"
        className="ks-row"
        data-entry-key={entry.key}
        data-priority={entry.priority}
        data-tone={entry.tone}
        data-group={entry.groupKind}
        data-item={item ? '' : undefined}
        aria-expanded={groupExpanded === true}
        onClick={onToggleGroup}
      >
        {inner}
        <span className="ks-row__end" aria-hidden>
          <span className="ks-row__count">{count}</span>
          <HugeiconsIcon
            icon={ArrowDown01Icon}
            strokeWidth={2}
            className="ks-row__chev size-3.5"
            data-open={groupExpanded ? '' : undefined}
          />
        </span>
      </button>
    )
  }

  let mark: ReactNode
  let text: ReactNode
  let title: string
  let actions: ReactNode = null

  switch (entry.kind) {
    case 'computer-waiting':
      mark = <HugeiconsIcon icon={DashboardSquare01Icon} strokeWidth={1.9} className="size-3.75" />
      title = entry.app
      text = (
        <Trans
          t={tSession}
          i18nKey="computerBar.waiting"
          values={{ app: entry.app }}
          components={{ app: b }}
        />
      )
      break

    case 'terminal-password':
      mark = <HugeiconsIcon icon={LockPasswordIcon} strokeWidth={1.9} className="size-3.5" />
      title = entry.name
      text = (
        <Trans
          t={tTerminal}
          i18nKey="password.label"
          values={{ agent: agentName, terminal: entry.name }}
          components={{ b }}
        />
      )
      actions = (
        <button
          type="button"
          className="ks-tray-btn ks-tray-btn--amber"
          aria-describedby={textId}
          onClick={() => handlers.onTerminalPassword(entry.id)}
        >
          <HugeiconsIcon icon={KeyboardIcon} strokeWidth={1.9} className="size-3.5" aria-hidden />
          {tTerminal('password.go')}
        </button>
      )
      break

    case 'browser-asks':
      mark = <HugeiconsIcon icon={Key01Icon} strokeWidth={1.9} className="size-3.5" />
      title = entry.ask.target ?? tControl('target.browser')
      text = <AskText ask={entry.ask} agentName={agentName} fallback={tControl('target.browser')} />
      actions = (
        <>
          {handlers.onOpenBrowser && (
            <button
              type="button"
              className="ks-tray-btn ks-tray-btn--quiet"
              aria-describedby={textId}
              onClick={handlers.onOpenBrowser}
            >
              <HugeiconsIcon
                icon={Globe02Icon}
                strokeWidth={1.9}
                className="size-3.5"
                aria-hidden
              />
              {tBots('browser.open')}
            </button>
          )}
          <button
            type="button"
            className="ks-tray-btn ks-tray-btn--amber"
            aria-describedby={textId}
            onClick={handlers.onBrowserDone}
          >
            {tControl('actions.done')}
          </button>
        </>
      )
      break

    case 'device-asks':
      mark = <HugeiconsIcon icon={Key01Icon} strokeWidth={1.9} className="size-3.5" />
      title = entry.ask.target ?? entry.name
      text = <AskText ask={entry.ask} agentName={agentName} fallback={entry.name} />
      actions = (
        <button
          type="button"
          className="ks-tray-btn ks-tray-btn--amber"
          aria-describedby={textId}
          onClick={() => handlers.onDeviceHandBack(entry.id)}
        >
          {tControl('actions.done')}
        </button>
      )
      break

    case 'terminal-asks':
      mark = <HugeiconsIcon icon={Key01Icon} strokeWidth={1.9} className="size-3.5" />
      title = entry.ask.target ?? entry.name
      text = <AskText ask={entry.ask} agentName={agentName} fallback={entry.name} />
      actions = (
        <button
          type="button"
          className="ks-tray-btn ks-tray-btn--amber"
          aria-describedby={textId}
          onClick={() => handlers.onTerminalHandBack(entry.id)}
        >
          {tControl('actions.done')}
        </button>
      )
      break

    case 'computer-stopping':
      mark = <Spinner className="size-3.5" />
      title = tSession('computerBar.stopping')
      text = tSession('computerBar.stopping')
      break

    case 'computer-agent': {
      const target = entry.app ?? tControl('target.computer')
      mark = <AppMark icon={handlers.computerIcon} app={entry.app} />
      title = target
      text = (
        <Trans
          t={tControl}
          i18nKey={entry.looking ? 'label.computer.looking' : 'label.computer.agent'}
          values={{ agent: agentName, target }}
          components={{ b }}
        />
      )
      actions = (
        <>
          <button
            type="button"
            className="ks-tray-btn ks-tray-btn--on-fox"
            aria-describedby={textId}
            onClick={handlers.onComputerTakeOver}
          >
            <HugeiconsIcon icon={Cursor02Icon} strokeWidth={1.9} className="size-3.5" aria-hidden />
            {tControl('actions.takeOver')}
          </button>
          <button
            type="button"
            className="ks-tray-btn ks-tray-btn--on-fox-white"
            title={handlers.stopTitle}
            aria-describedby={textId}
            onClick={handlers.onComputerStop}
          >
            <HugeiconsIcon
              icon={StopCircleIcon}
              strokeWidth={1.9}
              className="size-3.5"
              aria-hidden
            />
            {tControl('actions.stop')}
          </button>
        </>
      )
      break
    }

    case 'computer-you': {
      const held = entry.app ?? tControl('held.computer')
      mark = <HugeiconsIcon icon={Cursor02Icon} strokeWidth={1.9} className="size-3.5" />
      title = held
      text = (
        <Trans
          t={tControl}
          i18nKey="label.computer.you"
          values={{ agent: agentName, held }}
          components={{ b, i: <i aria-hidden /> }}
        />
      )
      actions = (
        <button
          type="button"
          className="ks-tray-btn ks-tray-btn--ink"
          aria-describedby={textId}
          onClick={handlers.onComputerHandBack}
        >
          <HugeiconsIcon
            icon={ArrowTurnBackwardIcon}
            strokeWidth={1.9}
            className="size-3.5"
            aria-hidden
          />
          {tControl('actions.handBack')}
        </button>
      )
      break
    }

    case 'browser-you': {
      const held = tControl('held.tab')
      mark = <HugeiconsIcon icon={Cursor02Icon} strokeWidth={1.9} className="size-3.5" />
      title = held
      text = (
        <Trans
          t={tControl}
          i18nKey="label.you"
          values={{ agent: agentName, held }}
          components={{ b, i: <i aria-hidden /> }}
        />
      )
      actions = (
        <button
          type="button"
          className="ks-tray-btn ks-tray-btn--ink"
          aria-describedby={textId}
          onClick={handlers.onBrowserHandBack}
        >
          <HugeiconsIcon
            icon={ArrowTurnBackwardIcon}
            strokeWidth={1.9}
            className="size-3.5"
            aria-hidden
          />
          {tControl('actions.handBack')}
        </button>
      )
      break
    }

    case 'device-you':
      mark = <HugeiconsIcon icon={Cursor02Icon} strokeWidth={1.9} className="size-3.5" />
      title = entry.name
      text = (
        <Trans
          t={tControl}
          i18nKey="label.you"
          values={{ agent: agentName, held: entry.name }}
          components={{ b, i: <i aria-hidden /> }}
        />
      )
      actions = (
        <button
          type="button"
          className="ks-tray-btn ks-tray-btn--ink"
          aria-describedby={textId}
          onClick={() => handlers.onDeviceHandBack(entry.id)}
        >
          <HugeiconsIcon
            icon={ArrowTurnBackwardIcon}
            strokeWidth={1.9}
            className="size-3.5"
            aria-hidden
          />
          {tControl('actions.handBack')}
        </button>
      )
      break

    case 'terminal-you':
      mark = <HugeiconsIcon icon={Cursor02Icon} strokeWidth={1.9} className="size-3.5" />
      title = entry.name
      text = (
        <Trans
          t={tControl}
          i18nKey="label.you"
          values={{ agent: agentName, held: entry.name }}
          components={{ b, i: <i aria-hidden /> }}
        />
      )
      actions = (
        <button
          type="button"
          className="ks-tray-btn ks-tray-btn--ink"
          aria-describedby={textId}
          onClick={() => handlers.onTerminalHandBack(entry.id)}
        >
          <HugeiconsIcon
            icon={ArrowTurnBackwardIcon}
            strokeWidth={1.9}
            className="size-3.5"
            aria-hidden
          />
          {tControl('actions.handBack')}
        </button>
      )
      break

    case 'browser-agent': {
      const target = tControl('target.browser')
      mark = <HugeiconsIcon icon={Globe02Icon} strokeWidth={1.9} className="size-3.5" />
      title = target
      text = (
        <Trans
          t={tControl}
          i18nKey="label.agent"
          values={{ agent: agentName, target }}
          components={{ b }}
        />
      )
      actions = (
        <button
          type="button"
          className="ks-tray-btn ks-tray-btn--quiet"
          aria-describedby={textId}
          onClick={handlers.onBrowserTakeOver}
        >
          <HugeiconsIcon icon={Cursor02Icon} strokeWidth={1.9} className="size-3.5" aria-hidden />
          {tControl('actions.takeOver')}
        </button>
      )
      break
    }

    case 'device-agent':
      mark = <HugeiconsIcon icon={SmartPhone01Icon} strokeWidth={1.9} className="size-3.5" />
      title = entry.name
      text = (
        <Trans
          t={tControl}
          i18nKey="label.agent"
          values={{ agent: agentName, target: entry.name }}
          components={{ b }}
        />
      )
      actions = (
        <button
          type="button"
          className="ks-tray-btn ks-tray-btn--quiet"
          aria-describedby={textId}
          onClick={() => handlers.onDeviceTakeOver(entry.id)}
        >
          <HugeiconsIcon icon={Cursor02Icon} strokeWidth={1.9} className="size-3.5" aria-hidden />
          {tControl('actions.takeOver')}
        </button>
      )
      break

    case 'terminal-agent':
      mark = <HugeiconsIcon icon={ComputerTerminal01Icon} strokeWidth={1.9} className="size-3.5" />
      title = entry.name
      text = (
        <Trans
          t={tControl}
          i18nKey="label.agent"
          values={{ agent: agentName, target: entry.name }}
          components={{ b }}
        />
      )
      actions = (
        <button
          type="button"
          className="ks-tray-btn ks-tray-btn--quiet"
          aria-describedby={textId}
          onClick={() => handlers.onTerminalTakeOver(entry.id)}
        >
          <HugeiconsIcon icon={Cursor02Icon} strokeWidth={1.9} className="size-3.5" aria-hidden />
          {tControl('actions.takeOver')}
        </button>
      )
      break

    case 'swarm': {
      const info = entry.swarm
      const statusText =
        info.waitingApprovalCount > 0
          ? tSession('swarm.dock.waitingApproval', { count: info.waitingApprovalCount })
          : info.activeCount > 0
            ? tSession('swarm.dock.active', { active: info.activeCount, total: info.totalCount })
            : tSession('swarm.dock.idle', { total: info.totalCount })
      const preview = info.latestPost
        ? `#${info.latestPost.seq} @${info.latestPost.agent}: ${info.latestPost.preview}`
        : tSession('swarm.dock.postCount', { count: info.postCount })
      mark = <HugeiconsIcon icon={SWARM_ICON} strokeWidth={1.9} className="size-3.5" />
      title = `${info.title} · ${statusText} · ${preview}`
      text = (
        <>
          <b dir="auto">{tSession('swarm.dock.title', { title: info.title })}</b>
          <i aria-hidden>·</i>
          <span className="ks-row__sub">{statusText}</span>
          <i aria-hidden>·</i>
          <span className="ks-row__sub" dir="auto">
            {preview}
          </span>
        </>
      )
      actions = (
        <>
          <kbd className="ksw-dock-kbd">{swarmShortcut}</kbd>
          <button
            type="button"
            className="ks-tray-btn ks-tray-btn--quiet"
            aria-describedby={textId}
            onClick={handlers.onOpenSwarm}
          >
            {tSession('swarm.dock.open')}
            <HugeiconsIcon icon={ArrowRight01Icon} strokeWidth={2} className="size-3" aria-hidden />
          </button>
        </>
      )
      break
    }
  }

  const you = entry.kind.endsWith('-you')
  return (
    <div
      className="ks-row"
      data-entry-key={entry.key}
      data-priority={entry.priority}
      data-tone={entry.tone}
      data-you={you ? '' : undefined}
      data-item={item ? '' : undefined}
    >
      <span className="ks-row__mark" aria-hidden>
        {mark}
      </span>
      {error ? (
        <span id={textId} role="alert" className="ks-row__text ks-row__error" title={error}>
          {error}
        </span>
      ) : (
        <span id={textId} role="status" className="ks-row__text" title={title}>
          {text}
        </span>
      )}
      {(more || actions) && (
        <div className="ks-row__end">
          {more}
          {actions}
        </div>
      )}
    </div>
  )
}

/**
 * Who is operating the session's surfaces and the background work after a turn, as one row of the
 * composer tray: the most urgent at rest with "N more", the whole list in priority order when open.
 */
export const SessionLiveDock = memo(function SessionLiveDock({
  sessionId,
  agentId,
  hostId,
  computerView,
  showSurfaces,
  showBackground,
  open,
  onOpenChange,
  error,
  onError,
}: {
  sessionId: string
  agentId: AgentId
  hostId: string | null
  /** Active computer use view when computer controls may render; null otherwise. */
  computerView: ComputerUseView | null
  /** Whether browser, device and terminal controls may render (user session, online, unarchived). */
  showSurfaces: boolean
  /** Whether active background work may render (hidden when the floating board is already open). */
  showBackground: boolean
  /** Whether the tray shows this kind opened; the tray opens one kind at a time. */
  open: boolean
  onOpenChange: (open: boolean) => void
  /** The latest action's error, shown in its row. */
  error: string | null
  onError: (message: string | null) => void
}) {
  const { t: tControl } = useTranslation('control')
  const { t: tSession } = useTranslation('session')
  const pane = usePane()

  const [stopping, setStopping] = useState(false)
  const [groups, setGroups] = useState<ReadonlySet<DockGroupKind>>(() => new Set())

  // Reset computer stopping indicator once the computer hold ends.
  if (!computerView && stopping) setStopping(false)
  // Groups opened in the list fold again once it closes.
  if (!open && groups.size > 0) setGroups(new Set())

  const agent = useControlAgent(agentId, hostId)
  const computerIcon = useAppIcon(computerView?.appPath ?? null)
  const waitingApp = useWaitingApp(sessionId, !!computerView)
  const stopShortcut = useSettingsStore((s) => s.settings.computerUse.stopShortcut)
  const projects = useProjectsStore((s) => s.projects)
  const swarm = useSwarmContext(sessionId)
  const sidePanelAvailable = useViewStore(
    (s) => s.main.kind !== 'bot' && !isBotBoardPanel(s, sessionId),
  )
  const browserOpen = useViewStore((s) => s.sidePane[sessionId] === 'browser')
  const swarmPaneOpen = useViewStore(
    (s) => shownPanel(s, projects) === sessionId && s.sidePane[sessionId] === 'swarm',
  )

  const browser = useBrowserStore((s) =>
    showSurfaces ? activeBrowserControl(s.bySession[sessionId]) : null,
  )
  const rawDevices = useDevicesStore(
    useShallow((s) =>
      showSurfaces && sidePanelAvailable
        ? s.devices.filter((device) => device.sessionId === sessionId && device.operator !== null)
        : [],
    ),
  )
  const rawTerminals = useTerminalsStore(
    useShallow((s) => {
      if (!showSurfaces) return []
      const active = Object.values(s.byId).filter(
        (terminal) =>
          !terminal.stale &&
          (terminal.owner?.sessionId ?? terminal.sessionId) === sessionId &&
          (terminal.control.kind !== 'idle' || terminal.waiting === 'password'),
      )
      return orderTerminals(active, s.order[sessionId])
    }),
  )
  const background = useSessionsStore(
    useShallow((s): BackgroundWork | null => {
      if (!showBackground) return null
      const still = s.byId[sessionId]?.stillRunning
      return still
        ? {
            commands: still.commands,
            subagents: still.subagents,
            monitors: still.monitors ?? 0,
            scheduled: still.scheduled ?? 0,
            reportsBack: still.reportsBack,
            unnamed: still.unnamed === true,
          }
        : null
    }),
  )
  const scheduleHint = useThreadsStore(
    useShallow((s) =>
      showBackground
        ? selectScheduleHint(s.replicas[sessionId]?.state?.session.background)
        : { fireAt: null, cron: null },
    ),
  )

  const devices = useMemo(
    () =>
      rawDevices.flatMap((device) =>
        device.operator
          ? [{ id: device.id, name: device.name, control: device.operator.control }]
          : [],
      ),
    [rawDevices],
  )
  const terminals = useMemo(
    () =>
      rawTerminals.map((terminal) => ({
        id: terminal.id,
        name: terminal.name ?? (terminal.title || terminal.shell),
        control: terminal.control,
        waiting: terminal.waiting,
      })),
    [rawTerminals],
  )

  const dockSwarm = useMemo<DockSwarmInput | null>(() => {
    if (!sidePanelAvailable || !swarm.hasSwarm || swarmPaneOpen) return null
    const snapshot = swarm.snapshot
    const badge = swarm.badge
    const latest = snapshot?.posts.at(-1)
    const firstLine = latest
      ? (latest.text
          .split(/\r?\n/)
          .find((line) => line.trim().length > 0)
          ?.trim() ?? '')
      : ''
    const activeCount = snapshot
      ? snapshot.members.filter((m) => m.state === 'working').length
      : (badge?.activeCount ?? 0)
    const totalCount = snapshot
      ? snapshot.members.filter((m) => m.state !== 'killed').length
      : (badge?.totalCount ?? 0)
    return {
      title: snapshot?.title || badge?.title || tSession('swarm.untitled'),
      activeCount,
      totalCount,
      postCount: snapshot?.posts.length ?? badge?.postCount ?? 0,
      waitingApprovalCount: badge?.waitingApprovalCount ?? 0,
      latestPost: latest
        ? {
            seq: latest.seq,
            agent: latest.agent,
            preview: firstLine.length > 72 ? `${firstLine.slice(0, 71)}…` : firstLine,
          }
        : null,
    }
  }, [sidePanelAvailable, swarm.hasSwarm, swarm.snapshot, swarm.badge, swarmPaneOpen, tSession])

  const entries = useMemo(
    () =>
      buildDockEntries({
        computer: computerView,
        computerWaitingApp: waitingApp,
        computerStopping: stopping,
        browser,
        devices,
        terminals,
        background,
        hasAgent: agent !== null,
        swarm: dockSwarm,
      }),
    [computerView, waitingApp, stopping, browser, devices, terminals, background, agent, dockSwarm],
  )

  const primary = entries[0] ?? null
  const rest = entries.slice(1)
  // Opening shows the rest, or a lone group's members; with neither there is nothing to open.
  const requested: DockPopoverMode = !open
    ? null
    : rest.length > 0
      ? 'rest'
      : isDockGroupEntry(primary)
        ? 'primary-group'
        : null
  const mode = reconcilePopoverState(requested, groups, entries).mode
  const shownOpen = mode !== null

  useEffect(() => {
    if (open && !shownOpen) onOpenChange(false)
  }, [open, shownOpen, onOpenChange])

  const close = useCallback(() => onOpenChange(false), [onOpenChange])

  const openBoard = useCallback(() => {
    close()
    if (pane && !pane.focused) focusPane(pane.paneId)
    const isBotMain = useSessionsStore.getState().byId[sessionId]?.origin === 'bot_main'
    // Bot 主对话禁用悬浮看板，点击后台运行提示时直接在右侧边面板打开可关闭的看板标签。
    if (isBotMain) toggleBoard(sessionId, true, { allowFloating: false })
    else toggleBoard(sessionId, true)
  }, [close, pane, sessionId])

  const openSwarm = useCallback(() => {
    close()
    if (pane && !pane.focused) focusPane(pane.paneId)
    toggleSidePane(sessionId, 'swarm', true)
  }, [close, pane, sessionId])

  const stopTitle =
    hostId === null
      ? `${tSession('computerBar.stopLabel')}  ${stopShortcutText(stopShortcut, platform)}`
      : tSession('computerBar.stopLabel')

  const browserFailed = useCallback(
    (caught: unknown) => {
      console.error('Could not reach the page', caught)
      onError(errorMessage(caught))
    },
    [onError],
  )

  const onComputerStop = useCallback(async () => {
    setStopping(true)
    onError(null)
    try {
      await host('computer.stop', { sessionId })
    } catch (caught) {
      onError(errorMessage(caught))
      setStopping(false)
    }
  }, [onError, sessionId])

  const onComputerControl = useCallback(
    (method: 'computer.takeOver' | 'computer.handBack') => {
      onError(null)
      host(method, { sessionId }).catch((caught: unknown) => onError(errorMessage(caught)))
    },
    [onError, sessionId],
  )

  const handlers: DockHandlers = useMemo(
    () => ({
      agent,
      computerIcon,
      stopTitle,
      scheduleHint,
      onComputerTakeOver: () => onComputerControl('computer.takeOver'),
      onComputerHandBack: () => onComputerControl('computer.handBack'),
      onComputerStop: () => void onComputerStop(),
      onBrowserTakeOver: () => {
        onError(null)
        if (!isWeb && !sidePanelAvailable) openBotBrowser(sessionId)
        window.kettu.browser.takeOver(sessionId).catch(browserFailed)
      },
      onBrowserHandBack: () => {
        onError(null)
        window.kettu.browser.handBack(sessionId).catch(browserFailed)
      },
      onBrowserDone: () => {
        onError(null)
        window.kettu.browser.answerAsk(sessionId, 'done').catch(browserFailed)
      },
      ...(!isWeb && !sidePanelAvailable && !browserOpen
        ? {
            onOpenBrowser: () => {
              close()
              openBotBrowser(sessionId)
            },
          }
        : {}),
      onDeviceTakeOver: (id) => controlDevice('devices.takeOver', id, sessionId),
      onDeviceHandBack: (id) => controlDevice('devices.handBack', id, sessionId),
      onTerminalTakeOver: (id) => takeOverTerminal(id),
      onTerminalHandBack: (id) => handBackTerminal(id),
      onTerminalPassword: (id) => {
        close()
        revealTerminal(id)
      },
      ...(sidePanelAvailable ? { onOpenBoard: openBoard } : {}),
      onOpenSwarm: openSwarm,
    }),
    [
      agent,
      browserFailed,
      browserOpen,
      close,
      computerIcon,
      onComputerControl,
      onComputerStop,
      onError,
      openBoard,
      openSwarm,
      scheduleHint,
      sessionId,
      sidePanelAvailable,
      stopTitle,
    ],
  )

  if (!primary) return null

  if (!shownOpen) {
    const canOpen = rest.length > 0 || isDockGroupEntry(primary)
    const more = canOpen ? (
      <button
        type="button"
        className="ks-more"
        aria-expanded={false}
        onClick={() => onOpenChange(true)}
      >
        {rest.length > 0 ? tControl('dock.more', { count: rest.length }) : tControl('dock.showAll')}
        <HugeiconsIcon icon={ArrowUp01Icon} strokeWidth={2} className="size-3" aria-hidden />
      </button>
    ) : undefined
    return (
      <div className="ks-tray__section" data-section="live">
        <DockEntryRow entry={primary} handlers={handlers} more={more} error={error} />
      </div>
    )
  }

  const count = entries.reduce(
    (sum, entry) => sum + (isDockGroupEntry(entry) ? entry.items.length : 1),
    0,
  )
  const toggleGroup = (kind: DockGroupKind) =>
    setGroups((prev) => {
      const next = new Set(prev)
      if (next.has(kind)) next.delete(kind)
      else next.add(kind)
      return next
    })

  return (
    <div
      className="ks-tray__section"
      data-section="live"
      role="group"
      aria-label={tControl('dock.popoverLabel')}
    >
      <div className="ks-row ks-row--head">
        <span className="ks-row__mark" aria-hidden>
          <HugeiconsIcon icon={Layers01Icon} strokeWidth={1.9} className="size-3.75" />
        </span>
        <span className="ks-row__text">
          <b>{tControl('dock.openTitle', { count })}</b>
          <i aria-hidden>·</i>
          {error ? (
            <span role="alert" className="ks-row__error">
              {error}
            </span>
          ) : (
            <span className="ks-row__sub">{tControl('dock.openNote')}</span>
          )}
        </span>
        <div className="ks-row__end">
          <button
            type="button"
            className="ks-more"
            aria-expanded
            data-tray-collapse=""
            onClick={() => onOpenChange(false)}
          >
            {tControl('dock.hide')}
            <HugeiconsIcon icon={ArrowDown01Icon} strokeWidth={2} className="size-3" aria-hidden />
          </button>
        </div>
      </div>
      {entries.map((entry) => {
        if (!isDockGroupEntry(entry)) {
          return <DockEntryRow key={entry.key} entry={entry} handlers={handlers} item />
        }
        const expanded = mode === 'primary-group' || groups.has(entry.groupKind)
        return (
          <Fragment key={entry.key}>
            <DockEntryRow
              entry={entry}
              handlers={handlers}
              item
              groupExpanded={expanded}
              onToggleGroup={
                mode === 'primary-group'
                  ? () => onOpenChange(false)
                  : () => toggleGroup(entry.groupKind)
              }
            />
            {expanded && <GroupSubList entry={entry} handlers={handlers} />}
          </Fragment>
        )
      })}
    </div>
  )
})
