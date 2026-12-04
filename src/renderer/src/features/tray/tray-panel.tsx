import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react'
import Alert02Icon from '@hugeicons/core-free-icons/Alert02Icon'
import AlignBoxTopCenterIcon from '@hugeicons/core-free-icons/AlignBoxTopCenterIcon'
import ComputerIcon from '@hugeicons/core-free-icons/ComputerIcon'
import ComputerPhoneSyncIcon from '@hugeicons/core-free-icons/ComputerPhoneSyncIcon'
import PencilEdit02Icon from '@hugeicons/core-free-icons/PencilEdit02Icon'
import PieChartIcon from '@hugeicons/core-free-icons/PieChartIcon'
import StackStarIcon from '@hugeicons/core-free-icons/StackStarIcon'
import Store01Icon from '@hugeicons/core-free-icons/Store01Icon'
import TimeScheduleIcon from '@hugeicons/core-free-icons/TimeScheduleIcon'
import type { IconSvgElement } from '@hugeicons/react'
import type { TrayPage, TrayPanelApi, TraySwitch, TrayTarget } from '@shared/tray'
import { PlanRings } from '@renderer/components/plan-rings'
import { windowPace } from '@renderer/features/usage/plan-cards'
import { Glyph } from '@renderer/features/shell/glyph'
import { shownPercent, type LimitView } from '@renderer/lib/plan-limit'
import { useNow } from '@renderer/lib/use-now'
import { agoText, amountText, clockTime, untilText, windowLabel } from './format'
import { t } from './i18n'
import { Mark } from './mark'
import {
  islandAction,
  islandTile,
  limitsView,
  LIMITS_FADE_MS,
  remoteAction,
  remoteTile,
  routineMark,
  trayPages,
  type IslandTile,
  type LimitCell,
  type RemoteTile,
  type RoutineMark as RoutineMarkSignal,
} from './model'
import { useTrayStore, type TrayController } from './store'

const cx = (...parts: (string | false | null | undefined)[]): string =>
  parts.filter(Boolean).join(' ')

// The modules' look: a platter on the panel's ground, solid with a hairline when the system
// reduces transparency; a pressed one sinks a little unless motion is reduced.
const PLATTER =
  'rounded-[12px] bg-(--tray-platter) shadow-(--tray-platter-shadow) reduce-transparency:bg-(--tray-platter-solid) reduce-transparency:shadow-(--tray-platter-solid-ring)'
const PRESSABLE =
  'outline-offset-2 transition-[background-color,scale] duration-150 hover:bg-(--tray-platter-hover) active:scale-[0.97] active:bg-(--tray-platter-press) motion-reduce:active:scale-100 reduce-transparency:hover:bg-hover reduce-transparency:active:bg-selected'
const CELL =
  'rounded-[8px] transition-[background-color,scale] duration-150 hover:bg-(--tray-cell-hover) active:bg-(--tray-cell-hover)'

const PAGE_ICON: Record<TrayPage, IconSvgElement> = {
  usage: PieChartIcon,
  routines: TimeScheduleIcon,
  artifacts: StackStarIcon,
  marketplace: Store01Icon,
}

/** How long the pointer rests on something before its tooltip shows. */
const TIP_DELAY_MS = 400

const PanelApi = createContext<TrayPanelApi | null>(null)
const Controller = createContext<TrayController | null>(null)

function useApi(): TrayPanelApi {
  return useContext(PanelApi)!
}

/** The panel's page: nothing until its settings and language are read. */
export function TrayRoot({ api, controller }: { api: TrayPanelApi; controller: TrayController }) {
  const ready = useTrayStore((s) => s.settings !== null)
  const language = useTrayStore((s) => s.language)
  if (!ready || !language) return null
  return (
    <PanelApi.Provider value={api}>
      <Controller.Provider value={controller}>
        <TrayPanel key={language} />
      </Controller.Provider>
    </PanelApi.Provider>
  )
}

interface TipState {
  key: string
  anchor: DOMRect
  content: ReactNode
}

const TipContext = createContext<{
  show(key: string, element: HTMLElement, content: ReactNode): void
  hide(key: string): void
} | null>(null)

/** Shows `content` above the element the pointer rests on, or that the keyboard reached. */
function useTip(key: string, content: () => ReactNode) {
  const tips = useContext(TipContext)!
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const cancel = useCallback(() => {
    if (timer.current) clearTimeout(timer.current)
    timer.current = null
  }, [])
  useEffect(() => cancel, [cancel])
  const start = (element: HTMLElement) => {
    cancel()
    timer.current = setTimeout(() => tips.show(key, element, content()), TIP_DELAY_MS)
  }
  const stop = () => {
    cancel()
    tips.hide(key)
  }
  return {
    onPointerEnter: (event: React.PointerEvent<HTMLElement>) => start(event.currentTarget),
    onPointerLeave: stop,
    onFocus: (event: React.FocusEvent<HTMLElement>) => {
      if (event.currentTarget.matches(':focus-visible')) start(event.currentTarget)
    },
    onBlur: stop,
  }
}

function TrayPanel() {
  const api = useApi()
  const shown = useTrayStore((s) => s.shown)
  const content = useRef<HTMLDivElement>(null)
  const root = useRef<HTMLDivElement>(null)
  const [tip, setTip] = useState<TipState | null>(null)

  // The window takes the content's height; main shows it only once told, at every opening.
  useLayoutEffect(() => {
    if (!shown) return
    const element = content.current
    if (!element) return
    const report = () => api.tray.resize(Math.ceil(element.offsetHeight))
    const observer = new ResizeObserver(report)
    observer.observe(element)
    report()
    return () => observer.disconnect()
  }, [api, shown])

  useEffect(() => {
    if (!shown) return
    const onKey = (event: KeyboardEvent) => {
      if (event.isComposing) return
      if (event.key === 'Escape') {
        event.preventDefault()
        api.tray.hide()
        return
      }
      if (!event.metaKey || event.altKey || event.ctrlKey || event.shiftKey) return
      const target: TrayTarget | 'quit' | null =
        event.key === 'n'
          ? { kind: 'new-session' }
          : event.key === 'o'
            ? { kind: 'app' }
            : event.key === ','
              ? { kind: 'settings' }
              : event.key === 'q'
                ? 'quit'
                : null
      if (!target) return
      event.preventDefault()
      if (target === 'quit') api.tray.quit()
      else api.tray.open(target)
    }
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('keydown', onKey)
      setTip(null)
    }
  }, [api, shown])

  const tips = {
    show: (key: string, element: HTMLElement, node: ReactNode) =>
      setTip({ key, anchor: element.getBoundingClientRect(), content: node }),
    hide: (key: string) => setTip((current) => (current?.key === key ? null : current)),
  }

  return (
    <div ref={root} className="relative h-screen overflow-y-auto">
      <TipContext.Provider value={tips}>
        <main
          ref={content}
          aria-label={t('label')}
          className="flex min-h-full flex-col gap-2 rounded-[20px] bg-(--tray-ground) p-2 shadow-(--tray-ground-edge) reduce-transparency:bg-(--tray-ground-solid)"
        >
          <HostDown />
          <div className="grid grid-cols-2 gap-2">
            <ActionTile
              icon={PencilEdit02Icon}
              title={t('newSession')}
              keys="⌘N"
              onClick={() => api.tray.open({ kind: 'new-session' })}
            />
            <ActionTile
              icon={ComputerIcon}
              title={t('openKettu')}
              keys="⌘O"
              onClick={() => api.tray.open({ kind: 'app' })}
            />
            <RemoteSwitch />
            <IslandSwitch />
          </div>
          <Pages />
          <Limits />
          <Footer />
        </main>
      </TipContext.Provider>
      {tip && <Tip tip={tip} root={root} />}
    </div>
  )
}

/** A tooltip above its anchor, or under it without room above, kept inside the panel's edge. */
function Tip({ tip, root }: { tip: TipState; root: React.RefObject<HTMLDivElement | null> }) {
  const box = useRef<HTMLDivElement>(null)
  const [place, setPlace] = useState<{ left: number; top: number } | null>(null)
  useLayoutEffect(() => {
    const element = box.current
    const frame = root.current
    if (!element || !frame) return
    const edge = 8
    const width = element.offsetWidth
    const height = element.offsetHeight
    const { anchor } = tip
    const left = Math.min(
      Math.max(anchor.left + anchor.width / 2 - width / 2, edge),
      frame.clientWidth - edge - width,
    )
    const above = anchor.top - 6 - height
    const top = above >= edge ? above : anchor.bottom + 6
    setPlace({ left, top: top + frame.scrollTop })
  }, [tip, root])
  return (
    <div
      ref={box}
      role="tooltip"
      style={place ?? { left: 0, top: 0, visibility: 'hidden' }}
      className="pointer-events-none absolute z-10 w-60 rounded-tile bg-primary px-2.5 py-2 text-caption text-background shadow-(--tray-tip-shadow)"
    >
      {tip.content}
    </div>
  )
}

function Platter({ className, children }: { className?: string; children: ReactNode }) {
  return <div className={cx(PLATTER, className)}>{children}</div>
}

/** Kettu's background process stopped: said first, since nothing else in the panel is live. */
function HostDown() {
  const api = useApi()
  const down = useTrayStore((s) => s.connection === 'failed')
  if (!down) return null
  return (
    <Platter className="flex items-center gap-2.5 px-2.75 py-2.5">
      <span className="grid size-7.5 shrink-0 place-items-center rounded-full bg-danger-tint text-danger">
        <Glyph icon={Alert02Icon} size={16} />
      </span>
      <span className="min-w-0 flex-1">
        <span className="block truncate text-control/[1.25] font-medium text-primary">
          {t('hostDown.title')}
        </span>
        <span className="block truncate text-caption/[1.3] text-tertiary">
          {t('hostDown.body')}
        </span>
      </span>
      <button
        type="button"
        onClick={() =>
          void api.agents
            .restart()
            .catch((error: unknown) => console.warn('Could not restart the agent host', error))
        }
        className="flex h-6.5 shrink-0 items-center rounded-[8px] bg-(--tray-disc) px-2.5 text-small font-medium text-primary transition-colors duration-150 hover:bg-(--tray-cell-hover)"
      >
        {t('hostDown.restart')}
      </button>
    </Platter>
  )
}

type Tone = 'neutral' | 'on' | 'dim'
type Badge = 'warn' | 'error'
type NoteTone = 'muted' | 'warn' | 'error'

/** A tile's round icon: neutral for an action, the accent while a switch is on. */
function Disc({ icon, tone, badge }: { icon: IconSvgElement; tone: Tone; badge?: Badge }) {
  return (
    <span className="relative shrink-0">
      <span
        className={cx(
          'grid size-7.5 place-items-center rounded-full transition-[background-color,opacity] duration-150',
          tone === 'neutral'
            ? 'bg-(--tray-disc) text-primary shadow-(--tray-disc-ring)'
            : 'bg-(image:--tray-disc-on) text-(--tray-disc-on-ink) shadow-(--tray-disc-on-ring)',
          tone === 'dim' && 'opacity-50',
        )}
      >
        <Glyph icon={icon} size={16} />
      </span>
      {badge && (
        <span
          aria-hidden
          className={cx(
            'absolute -right-0.75 -bottom-0.75 grid size-3.5 place-items-center rounded-full text-(--tray-disc-on-ink) shadow-[0_0_0_1.5px_var(--tray-badge-ring)]',
            badge === 'warn' ? 'bg-warning' : 'bg-danger',
          )}
        >
          <span className="text-[9.5px] leading-none font-bold">!</span>
        </span>
      )}
    </span>
  )
}

function TileText({ title, note, tone }: { title: string; note: string; tone: NoteTone }) {
  return (
    <span className="min-w-0 text-left">
      <span className="block truncate text-control/[1.25] font-medium text-primary">{title}</span>
      <span
        className={cx(
          'block truncate text-caption/[1.3]',
          tone === 'muted' && 'text-tertiary',
          tone === 'warn' && 'text-warning',
          tone === 'error' && 'text-danger',
        )}
      >
        {note}
      </span>
    </span>
  )
}

function ActionTile({
  icon,
  title,
  keys,
  onClick,
}: {
  icon: IconSvgElement
  title: string
  keys: string
  onClick(): void
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={cx(PLATTER, PRESSABLE, 'flex h-13 items-center gap-2.5 px-2.75')}
    >
      <Disc icon={icon} tone="neutral" />
      <TileText title={title} note={keys} tone="muted" />
    </button>
  )
}

interface SwitchView {
  tone: Tone
  note: string
  noteTone: NoteTone
  badge?: Badge
  hint: string | null
  /** What the round button does, and its name; null while it cannot be pressed. */
  action: { run(): void; label: string } | null
}

/**
 * A switch's tile: its round button turns it on or off, or starts it again, and keeps the panel
 * open to show how that went; its words open the switch's row in Settings.
 */
function SwitchTile({
  which,
  icon,
  title,
  view,
}: {
  which: TraySwitch
  icon: IconSvgElement
  title: string
  view: SwitchView
}) {
  const api = useApi()
  const tip = useTip(which, () => view.hint)
  return (
    <div className={cx(PLATTER, 'flex h-13 items-center')}>
      <button
        type="button"
        disabled={!view.action}
        aria-label={view.action?.label ?? title}
        onClick={() => view.action?.run()}
        className="grid h-full shrink-0 place-items-center rounded-l-[12px] pr-1 pl-2.75 outline-offset-[-2px] transition-[scale] duration-150 active:scale-[0.97] motion-reduce:active:scale-100 disabled:active:scale-100"
      >
        <Disc icon={icon} tone={view.tone} badge={view.badge} />
      </button>
      <button
        type="button"
        onClick={() => api.tray.open({ kind: 'setting', row: which })}
        aria-description={t(`${which}.openSettings`)}
        {...(view.hint ? tip : {})}
        className="flex h-full min-w-0 flex-1 items-center rounded-r-[12px] pr-2.75 pl-1.5 outline-offset-[-2px] transition-colors duration-150 hover:bg-(--tray-cell-hover)"
      >
        <TileText title={title} note={view.note} tone={view.noteTone} />
      </button>
    </div>
  )
}

function remoteView(tile: RemoteTile, retrying: boolean): Omit<SwitchView, 'action'> {
  if (retrying) return { tone: 'dim', note: t('remote.starting'), noteTone: 'muted', hint: null }
  switch (tile.kind) {
    case 'off':
      return {
        tone: 'neutral',
        note: t('remote.off'),
        noteTone: 'muted',
        hint: t('remote.hint.off'),
      }
    case 'starting':
      return {
        tone: 'dim',
        note: t('remote.starting'),
        noteTone: 'muted',
        hint: t('remote.hint.starting'),
      }
    case 'on':
      return {
        tone: 'on',
        note:
          tile.online === 0 ? t('remote.noDevices') : t('remote.devices', { count: tile.online }),
        noteTone: 'muted',
        hint:
          tile.devices === 0
            ? t('remote.hint.noDevices')
            : tile.online === 0
              ? t('remote.hint.noneOnline')
              : t('remote.hint.online', { count: tile.online }),
      }
    case 'connecting':
      return {
        tone: 'on',
        note: t('remote.connecting'),
        noteTone: 'muted',
        hint: t('remote.hint.connecting'),
      }
    case 'relay-failed':
      return {
        tone: 'on',
        note: t('remote.relayFailed'),
        noteTone: 'warn',
        badge: 'warn',
        hint: t('remote.hint.relayFailed'),
      }
    case 'conflict':
      return {
        tone: 'on',
        note: t('remote.conflict'),
        noteTone: 'warn',
        badge: 'warn',
        hint: t('remote.hint.conflict'),
      }
    case 'failed':
      return {
        tone: 'neutral',
        note: t('remote.failed'),
        noteTone: 'error',
        badge: 'error',
        hint: t('remote.hint.failed'),
      }
  }
}

const ACTION_LABEL = {
  remote: { on: 'remote.turnOn', off: 'remote.turnOff', retry: 'remote.retry' },
  island: { on: 'island.turnOn', off: 'island.turnOff', retry: 'island.retry' },
} as const

function RemoteSwitch() {
  const controller = useContext(Controller)!
  const status = useTrayStore((s) => s.remote)
  const enabled = useTrayStore((s) => s.settings!.remote.enabled)
  const cloudOff = useTrayStore((s) => !s.settings!.cloud.enabled)
  const retrying = useTrayStore((s) => s.remoteRetrying)
  const tile = remoteTile(status, enabled, cloudOff)
  const action = retrying ? null : remoteAction(tile)
  return (
    <SwitchTile
      which="remote"
      icon={ComputerPhoneSyncIcon}
      title={t('remote.title')}
      view={{
        ...remoteView(tile, retrying),
        action: action && {
          run: () => controller.toggle('remote', action),
          label: t(ACTION_LABEL.remote[action]),
        },
      }}
    />
  )
}

function islandView(tile: IslandTile): Omit<SwitchView, 'action'> {
  if (tile.kind === 'failed') {
    return {
      tone: 'neutral',
      note: t('island.failed'),
      noteTone: 'error',
      badge: 'error',
      hint: t(`island.hint.${tile.reason}`),
    }
  }
  return tile.kind === 'on'
    ? { tone: 'on', note: t('island.on'), noteTone: 'muted', hint: null }
    : { tone: 'neutral', note: t('island.off'), noteTone: 'muted', hint: null }
}

function IslandSwitch() {
  const controller = useContext(Controller)!
  const state = useTrayStore((s) => s.island)
  const enabled = useTrayStore((s) => s.settings!.notifications.island)
  const tile = islandTile(state, enabled)
  const action = islandAction(tile)
  return (
    <SwitchTile
      which="island"
      icon={AlignBoxTopCenterIcon}
      title={t('island.title')}
      view={{
        ...islandView(tile),
        action: {
          run: () => controller.toggle('island', action),
          label: t(ACTION_LABEL.island[action]),
        },
      }}
    />
  )
}

const COLUMNS = ['', 'grid-cols-1', 'grid-cols-2', 'grid-cols-3', 'grid-cols-4']

function Pages() {
  const api = useApi()
  const order = useTrayStore((s) => s.settings!.appearance.sidebarOrder)
  const hidden = useTrayStore((s) => s.settings!.appearance.sidebarHidden)
  const routines = useTrayStore((s) => s.routines)
  const down = useTrayStore((s) => s.connection === 'failed')
  const pages = trayPages(order, hidden)
  if (pages.length === 0) return null
  const mark = down ? null : routineMark(Object.values(routines))
  return (
    <nav
      aria-label={t('pages.label')}
      className={cx(PLATTER, 'grid gap-0.5 p-1', COLUMNS[pages.length])}
    >
      {pages.map((page) => (
        <button
          key={page}
          type="button"
          aria-label={page === 'routines' && mark ? routineMarkLabel(mark) : t(`pages.${page}`)}
          onClick={() => api.tray.open({ kind: 'page', page })}
          className={cx(
            CELL,
            'flex h-14.5 flex-col items-center justify-center gap-1.5 active:scale-[0.95] motion-reduce:active:scale-100',
          )}
        >
          <span className="relative text-primary">
            <Glyph icon={PAGE_ICON[page]} size={19} />
            {page === 'routines' && mark && <RoutineMark mark={mark} />}
          </span>
          <span className="text-[11px] leading-none text-secondary">{t(`pages.${page}`)}</span>
        </button>
      ))}
    </nav>
  )
}

function routineMarkLabel(mark: RoutineMarkSignal): string {
  if (mark.kind === 'waiting') return t('routineSignal.waiting', { count: mark.count })
  return t(mark.kind === 'failed' ? 'routineSignal.failed' : 'routineSignal.unread')
}

/** The Routines row's own mark from the sidebar, on the icon's corner. */
function RoutineMark({ mark }: { mark: RoutineMarkSignal }) {
  if (mark.kind === 'waiting') {
    return (
      <span
        aria-hidden
        className="absolute -top-1.5 -right-2.75 inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-attention px-1 text-[10.5px] leading-none font-semibold text-attention-foreground tabular"
      >
        {mark.count}
      </span>
    )
  }
  return (
    <span aria-hidden className="absolute -top-1.5 -right-2.75 grid size-4 place-items-center">
      {mark.kind === 'failed' ? (
        <Glyph icon={Alert02Icon} size={13} className="text-danger" />
      ) : (
        <span className="size-1.75 rounded-full bg-(--shell-accent)" />
      )}
    </span>
  )
}

const PERCENT_TONE = { ok: 'text-primary', warn: 'text-warning', bad: 'text-danger' } as const

function percentText(percent: number, view: LimitView): string {
  const shown = shownPercent(percent, view)
  return view === 'left'
    ? t('limits.left', { percent: shown })
    : t('limits.used', { percent: shown })
}

function Limits() {
  const api = useApi()
  const agents = useTrayStore((s) => s.agents)
  const hostAgents = useTrayStore((s) => s.hostAgents)
  const view = useTrayStore((s) => s.settings!.usage.limits)
  const down = useTrayStore((s) => s.connection === 'failed')
  const now = useNow()
  const { cells, more, readAt } = limitsView(agents, hostAgents, now)
  if (cells.length === 0) return null
  const faded = down || (readAt !== null && now - readAt > LIMITS_FADE_MS)
  const openUsage = () => api.tray.open({ kind: 'page', page: 'usage' })
  return (
    <section aria-label={t('limits.title')} className={cx(PLATTER, 'px-1.5 pt-0.5 pb-1.5')}>
      <div className="flex h-7 items-center px-1.5 text-caption">
        <span className="font-semibold text-secondary">{t('limits.title')}</span>
        {faded && readAt !== null && (
          <span className="ml-auto text-tertiary">
            {t('limits.updated', { ago: agoText(readAt, now) })}
          </span>
        )}
      </div>
      <div className={cx('grid grid-cols-2 gap-x-1 gap-y-0.5', faded && 'opacity-55')}>
        {cells.map((cell) => (
          <AccountCell key={cell.key} cell={cell} view={view} now={now} onClick={openUsage} />
        ))}
        {more > 0 && (
          <button
            type="button"
            onClick={openUsage}
            className={cx(CELL, 'flex h-11 min-w-0 items-center gap-2.25 px-1.5 text-left')}
          >
            <span className="grid size-8.5 shrink-0 place-items-center rounded-full text-caption font-semibold text-secondary tabular shadow-[inset_0_0_0_3px_var(--bg-selected)]">
              +{more}
            </span>
            <span className="min-w-0">
              <span className="block truncate text-caption/[1.3] text-secondary">
                {t('limits.more', { count: more })}
              </span>
              <span className="block truncate text-small/[1.35] text-primary">
                {t('limits.seeUsage')}
              </span>
            </span>
          </button>
        )}
      </div>
    </section>
  )
}

function AccountRings({ cell, view, now }: { cell: LimitCell; view: LimitView; now: number }) {
  const many = cell.rings.length > 2
  if (cell.rings.length === 0) {
    return (
      <span className="grid size-8.5 shrink-0 place-items-center rounded-full shadow-[inset_0_0_0_3px_var(--bg-selected)]">
        <Mark agent={cell.agentId} dot={cell.dot} size={13} />
      </span>
    )
  }
  return (
    <span className="relative grid shrink-0 place-items-center">
      <PlanRings
        size={34}
        stroke={cell.rings.length > 3 ? 2 : many ? 2.5 : 3}
        gap={cell.rings.length > 3 ? 1 : many ? 1.25 : 1.5}
        rings={[...cell.rings].reverse().map((ring) => ({
          id: ring.limit.window,
          percent: shownPercent(ring.percent, view),
          level: ring.level,
          passed: view === 'used' ? windowPace(ring.limit, now)?.passed : null,
        }))}
      />
      <span className="absolute">
        <Mark agent={cell.agentId} dot={cell.dot} size={many ? 11 : 13} />
      </span>
    </span>
  )
}

function AccountCell({
  cell,
  view,
  now,
  onClick,
}: {
  cell: LimitCell
  view: LimitView
  now: number
  onClick(): void
}) {
  const tip = useTip(cell.key, () => <LimitTip cell={cell} view={view} now={now} />)
  const top = cell.headline
  return (
    <button
      type="button"
      onClick={onClick}
      {...tip}
      className={cx(CELL, 'flex h-11 min-w-0 items-center gap-2.25 px-1.5 text-left')}
    >
      <AccountRings cell={cell} view={view} now={now} />
      <span className="min-w-0">
        <span className="block truncate text-caption/[1.3] text-secondary">{cell.name}</span>
        {!top ? (
          <span className="block truncate text-small/[1.35] font-semibold text-primary tabular">
            {cell.balance ? amountText(cell.balance.amount, cell.balance.currency) : null}
          </span>
        ) : top.reached && top.limit.resetsAt !== null ? (
          <span className="block truncate text-small/[1.35] font-medium text-danger">
            {t('limits.resets', { time: clockTime(top.limit.resetsAt, now) })}
          </span>
        ) : (
          <span className="block truncate text-small/[1.35]">
            <span className={cx('font-semibold tabular', PERCENT_TONE[top.level])}>
              {percentText(top.percent, view)}
            </span>
            <span className="ml-1 text-tertiary">{windowLabel(top.limit)}</span>
          </span>
        )}
      </span>
    </button>
  )
}

/** Every window of an account, with how much is used and when it starts again. */
function LimitTip({ cell, view, now }: { cell: LimitCell; view: LimitView; now: number }) {
  return (
    <>
      <div className="mb-1 flex items-baseline gap-1.5">
        <span className="truncate font-semibold">{cell.name}</span>
        {cell.plan && <span className="shrink-0 opacity-60">{cell.plan}</span>}
      </div>
      {cell.rings.map((ring) => {
        const at = ring.limit.resetsAt
        return (
          <div key={ring.limit.window} className="flex h-5 items-center gap-2">
            <span className="min-w-0 flex-1 truncate opacity-80">{windowLabel(ring.limit)}</span>
            <span className="font-semibold tabular">
              {ring.reached ? t('limits.usedUp') : percentText(ring.percent, view)}
            </span>
            <span className="w-26 truncate text-right opacity-60">
              {at === null
                ? null
                : ring.reached
                  ? t('limits.resetsAt', { time: clockTime(at, now) })
                  : untilText(at, now)}
            </span>
          </div>
        )
      })}
      {cell.balance && (
        <div className="flex h-5 items-center gap-2">
          <span className="font-semibold tabular">
            {amountText(cell.balance.amount, cell.balance.currency)}
          </span>
        </div>
      )}
      <div className="mt-1 border-t border-current/15 pt-1 opacity-60">{t('limits.openUsage')}</div>
    </>
  )
}

function Footer() {
  const api = useApi()
  const item = (label: string, keys: string, onClick: () => void) => (
    <button
      type="button"
      onClick={onClick}
      className="flex h-7 items-center gap-1.5 rounded-[7px] px-2 text-small text-secondary transition-colors duration-150 hover:bg-(--tray-cell-hover) hover:text-primary"
    >
      {label}
      <span className="text-tertiary">{keys}</span>
    </button>
  )
  return (
    <div className="flex items-center justify-between px-0.5">
      {item(t('settings'), '⌘,', () => api.tray.open({ kind: 'settings' }))}
      {item(t('quit'), '⌘Q', () => api.tray.quit())}
    </div>
  )
}
