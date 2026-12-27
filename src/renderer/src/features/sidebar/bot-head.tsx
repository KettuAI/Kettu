// A Bot section heading's parts: its More menu, the folded row of avatars, and the Bots a folded
// computer heading shows.

import {
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
} from 'react'
import {
  InboxDownloadIcon,
  MoreHorizontalIcon,
  RoboticIcon,
  ViewOffSlashIcon,
} from '@hugeicons/core-free-icons'
import { motion, useIsPresent, type Variants } from 'motion/react'
import { useTranslation } from 'react-i18next'
import type { BotView } from '@shared/bots'
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@renderer/components/ui/dropdown-menu'
import { BotAvatar, type BotAvatarSize } from '@renderer/features/bots/bot-avatar'
import { useFilteredBotEntries } from '@renderer/features/bots/use-paused-bot-filter'
import { TurnDots } from '@renderer/features/session/turn-dots'
import { Glyph, MenuGlyph } from '@renderer/features/shell/glyph'
import { useBotGroupsStore } from '@renderer/stores/bot-groups'
import { openImportBotDialog } from '@renderer/stores/import-bot'
import { hostGroup } from '@renderer/stores/sessions'
import { uiScale } from '@renderer/lib/ui-scale'
import { openBot, setHidePausedBots, useViewStore } from '@renderer/stores/view'
import {
  BOT_FOLD_ORDER,
  foldStateRank,
  isBotInTopPinned,
  useBotFoldStates,
  useHostBots,
  useInGroupOrder,
  useNewBotGroupHost,
  type BotFoldState,
} from './bot-group-hooks'
import { openNewBotGroup } from './bot-group-actions'
import { NewBotGroupItem } from './bot-group-menu'
import { useOpenWorkMark } from './open-work-mark'
import type { RowStatus } from './row-status'
import { SessionIndicator } from './session-indicator'

interface FoldEntry {
  bot: BotView
  away: boolean
  /** The computer the Bot lives on, which the sidebar's hover layer names. */
  hostId?: string | null
}

/** Room between two folded avatars; each avatar's hover box overhangs it by 2 px a side. */
const FOLD_GAP = 4

/** The most Bots a folded computer heading shows before the rest become +N. */
const HOST_FOLD_MAX = 4

/** The avatars rise out of the list that folds, one after another, and sink back at once. */
const FOLD_ROW: Variants = {
  away: {},
  shown: { transition: { delayChildren: 0.04, staggerChildren: 0.025 } },
}
const FOLD_AVATAR: Variants = {
  away: { opacity: 0, scale: 0.7, y: 8, transition: { duration: 0.12, ease: 'easeOut' } },
  shown: {
    opacity: 1,
    scale: 1,
    y: 0,
    transition: { type: 'spring', duration: 0.34, bounce: 0.15 },
  },
}

/** Opens the Bot last open among `botIds`, or the first of them. */
function openBotPage(botIds: readonly string[]): void {
  const last = useViewStore.getState().lastViewedSession
  const id = last?.kind === 'bot' && botIds.includes(last.botId) ? last.botId : botIds[0]
  if (id) openBot(id)
}

/** A Bot heading's More menu, which its context menu is too. */
export function BotHeadMenuItems({
  importHost,
  botIds,
  hosts,
  merged,
}: {
  /** Where an imported Bot goes; undefined hides Import Bot… while no computer is online. */
  importHost: string | null | undefined
  botIds: readonly string[]
  /** The computers whose Bots are under the heading, in one list with `merged`. */
  hosts: readonly (string | null)[]
  merged: boolean
}) {
  const { t } = useTranslation('bots')
  const groupHost = useNewBotGroupHost(hosts)
  const hidePausedBots = useViewStore((s) => s.hidePausedBots)
  return (
    <DropdownMenuGroup>
      {groupHost !== undefined && (
        <>
          <NewBotGroupItem
            supported={groupHost !== null}
            onClick={() =>
              openNewBotGroup({ hostId: groupHost?.hostId ?? null, bot: null, merged })
            }
          />
          <DropdownMenuSeparator />
        </>
      )}
      <DropdownMenuCheckboxItem
        checked={hidePausedBots}
        onCheckedChange={(checked) => setHidePausedBots(Boolean(checked))}
      >
        <MenuGlyph icon={ViewOffSlashIcon} />
        {t('sidebar.menu.hidePaused')}
      </DropdownMenuCheckboxItem>
      <DropdownMenuSeparator />
      {importHost !== undefined && (
        <DropdownMenuItem onClick={() => openImportBotDialog(importHost)}>
          <MenuGlyph icon={InboxDownloadIcon} />
          {t('sidebar.menu.importBot')}
        </DropdownMenuItem>
      )}
      <DropdownMenuItem disabled={botIds.length === 0} onClick={() => openBotPage(botIds)}>
        <MenuGlyph icon={RoboticIcon} />
        {t('sidebar.menu.openBotPage')}
      </DropdownMenuItem>
    </DropdownMenuGroup>
  )
}

/** A Bot heading's More button, opening `items`. */
export function BotHeadMoreButton({
  items,
  className,
  align = 'start',
  onOpenChange,
}: {
  items: ReactNode
  className: string
  align?: 'start' | 'end'
  onOpenChange?: (open: boolean) => void
}) {
  const { t } = useTranslation('bots')
  const [open, setOpen] = useState(false)
  const [mounted, setMounted] = useState(false)
  const label = t('sidebar.headMenu')
  return (
    <DropdownMenu
      open={open}
      onOpenChange={(next) => {
        setOpen(next)
        if (next) setMounted(true)
        onOpenChange?.(next)
      }}
      onOpenChangeComplete={(next) => {
        if (!next) setMounted(false)
      }}
    >
      <DropdownMenuTrigger
        render={
          <button
            type="button"
            tabIndex={-1}
            aria-label={label}
            title={label}
            className={className}
          />
        }
      >
        <Glyph icon={MoreHorizontalIcon} size={15} />
      </DropdownMenuTrigger>
      {mounted && <DropdownMenuContent align={align}>{items}</DropdownMenuContent>}
    </DropdownMenu>
  )
}

function FoldBadge({ state }: { state: BotFoldState | null }) {
  if (!state) return null
  if (state === 'running') {
    return (
      <i className="kettu-bot-fold__badge" data-tone="running">
        <TurnDots phase="working" />
      </i>
    )
  }
  return <i className="kettu-bot-fold__badge" data-tone={state} />
}

function sameFoldEntries(a: readonly FoldEntry[], b: readonly FoldEntry[]): boolean {
  if (a === b) return true
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    if (a[i]!.bot !== b[i]!.bot || a[i]!.away !== b[i]!.away || a[i]!.hostId !== b[i]!.hostId) {
      return false
    }
  }
  return true
}

/**
 * A row of small avatars in Bot order, each with its state in the corner and the current Bot
 * ringed. Interactive ones open their Bot and turn the last that does not fit into +N, which
 * calls `onMore`; inert ones sit inside another control and only show.
 */
export function BotFoldAvatars({
  entries,
  size,
  interactive = false,
  max,
  fit = max === undefined,
  onMore,
}: {
  entries: readonly FoldEntry[]
  size: BotAvatarSize
  interactive?: boolean
  /** The most to show. */
  max?: number
  /** Shows only what fits the room the row has; off by default with a `max`. */
  fit?: boolean
  onMore?: () => void
}) {
  const { t } = useTranslation('bots')
  const isPresent = useIsPresent()
  const ref = useRef<HTMLSpanElement>(null)
  const [room, setRoom] = useState<number | null>(null)
  const liveLimit = Math.min(max ?? entries.length, (fit ? room : null) ?? entries.length)
  const liveShownCount = entries.length > liveLimit ? Math.max(0, liveLimit - 1) : entries.length
  const liveMore = entries.length - liveShownCount
  // Freeze the rendered items once AnimatePresence starts exiting so shrinking width or store
  // changes mid-exit never mount a fresh +N chip that keeps the exit from finishing (#11433).
  const [presentSnapshot, setPresentSnapshot] = useState<{
    entries: readonly FoldEntry[]
    shownCount: number
    more: number
  }>(() => ({ entries, shownCount: liveShownCount, more: liveMore }))
  if (
    isPresent &&
    (!sameFoldEntries(presentSnapshot.entries, entries) ||
      presentSnapshot.shownCount !== liveShownCount ||
      presentSnapshot.more !== liveMore)
  ) {
    setPresentSnapshot({ entries, shownCount: liveShownCount, more: liveMore })
  }
  const activeEntries = isPresent ? entries : presentSnapshot.entries
  const shownCount = isPresent ? liveShownCount : presentSnapshot.shownCount
  const more = isPresent ? liveMore : presentSnapshot.more
  const states = useBotFoldStates(activeEntries)
  const current = useViewStore((s) =>
    !s.settings.open && (s.main.kind === 'bot' || s.main.kind === 'bot-edit') ? s.main.botId : null,
  )
  const viewingWork = useOpenWorkMark((s) => s.botId)
  const shown = activeEntries.length > 0

  useLayoutEffect(() => {
    const el = ref.current
    if (!el || !shown || !fit || !isPresent || typeof ResizeObserver === 'undefined') return
    const measure = () =>
      setRoom(Math.max(1, Math.floor((el.clientWidth + FOLD_GAP) / (size * uiScale() + FOLD_GAP))))
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    return () => observer.disconnect()
  }, [fit, isPresent, size, shown])

  useLayoutEffect(() => {
    const parent = ref.current?.parentElement
    if (!parent) return
    if (shown) {
      parent.setAttribute('data-has-bot-fold', '')
      return () => {
        parent.removeAttribute('data-has-bot-fold')
      }
    }
    parent.removeAttribute('data-has-bot-fold')
    return undefined
  }, [shown])

  if (!shown) return null

  const stateLabel = (state: BotFoldState | null) => {
    switch (state) {
      case 'waiting':
        return t('sidebar.line.needsYou')
      case 'failed':
        return t('sidebar.line.failed')
      case 'running':
        return t('sidebar.line.working')
      case 'unread':
        return t('sidebar.fold.unread')
      default:
        return null
    }
  }
  const press = (event: MouseEvent | KeyboardEvent, action: () => void) => {
    event.stopPropagation()
    event.preventDefault()
    action()
  }
  const keyPress = (event: KeyboardEvent, action: () => void) => {
    if (event.key === 'Enter' || event.key === ' ') press(event, action)
  }
  const moreLabel = t('sidebar.fold.more', { count: more })

  return (
    <motion.span
      ref={ref}
      variants={FOLD_ROW}
      initial="away"
      animate="shown"
      exit="away"
      className="kettu-bot-fold"
      data-fit={fit ? '' : undefined}
      aria-hidden={interactive ? undefined : true}
      style={{ '--bot-fold-size': `calc(${size}px * var(--ui-scale))` } as CSSProperties}
    >
      {activeEntries.slice(0, shownCount).map(({ bot, away, hostId }, index) => {
        const state = states[index] ?? null
        const label = [bot.name, stateLabel(state)].filter(Boolean).join(' · ')
        return (
          <motion.span
            key={bot.id}
            variants={FOLD_AVATAR}
            role={interactive ? 'button' : undefined}
            tabIndex={interactive ? -1 : undefined}
            aria-label={interactive ? label : undefined}
            data-bot-id={interactive ? bot.id : undefined}
            data-fold-host={interactive && hostId !== undefined ? hostGroup(hostId) : undefined}
            data-current={current === bot.id ? '' : undefined}
            data-viewing-work={viewingWork === bot.id ? '' : undefined}
            data-off={away || undefined}
            onPointerDown={interactive ? (event) => event.stopPropagation() : undefined}
            onClick={interactive ? (event) => press(event, () => openBot(bot.id)) : undefined}
            onKeyDown={interactive ? (event) => keyPress(event, () => openBot(bot.id)) : undefined}
            className="kettu-bot-fold__av"
          >
            <BotAvatar
              avatar={bot.avatar}
              name={bot.name}
              botId={bot.id}
              size={size}
              surface="sidebar"
              className="kettu-bot-card__avatar"
            />
            <FoldBadge state={state} />
          </motion.span>
        )
      })}
      {more > 0 && (
        <motion.span
          variants={FOLD_AVATAR}
          role={interactive && onMore ? 'button' : undefined}
          tabIndex={interactive && onMore ? -1 : undefined}
          aria-label={interactive ? moreLabel : undefined}
          title={interactive ? moreLabel : undefined}
          onPointerDown={interactive ? (event) => event.stopPropagation() : undefined}
          onClick={interactive && onMore ? (event) => press(event, onMore) : undefined}
          onKeyDown={interactive && onMore ? (event) => keyPress(event, onMore) : undefined}
          className="kettu-bot-fold__more"
        >
          +{more}
        </motion.span>
      )}
    </motion.span>
  )
}

const QUIET_STATUS: RowStatus = {
  waiting: 0,
  failed: false,
  running: false,
  interrupted: false,
  background: null,
  starting: false,
  unread: false,
}

/** The strongest of `states` drawn the way a row's end draws it. */
function BotStrongestState({ state }: { state: BotFoldState }) {
  const status: RowStatus = {
    ...QUIET_STATUS,
    waiting: state === 'waiting' ? 1 : 0,
    failed: state === 'failed',
    running: state === 'running',
    unread: state === 'unread',
  }
  return <SessionIndicator status={status} expiring={null} />
}

function useHostFoldEntries(hostId: string | null, away: boolean): readonly FoldEntry[] {
  const bots = useHostBots(hostId, away)
  const botGroupsByHost = useBotGroupsStore((s) => s.byHost)
  const hosts = useMemo(() => [hostId], [hostId])
  const entries = useMemo(
    () =>
      bots
        .filter((bot) => !isBotInTopPinned(botGroupsByHost, hostId, bot.id, true))
        .map((bot) => ({ bot, away, hostId })),
    [bots, botGroupsByHost, away, hostId],
  )
  const ordered = useInGroupOrder(entries, hosts, false)
  return useFilteredBotEntries(ordered).visible
}

/** A folded computer heading's Bots: small avatars that open their Bot, in the room its name leaves. */
export function HostFoldAvatars({ hostId, away }: { hostId: string | null; away: boolean }) {
  const entries = useHostFoldEntries(hostId, away)
  return <BotFoldAvatars entries={entries} size={18} max={HOST_FOLD_MAX} fit interactive />
}

/** The one state of a folded group of Bots, nothing when none of them has any. */
export function BotsFoldState({
  entries,
}: {
  entries: readonly { bot: BotView; away: boolean }[]
}) {
  const states = useBotFoldStates(entries)
  const strongest = BOT_FOLD_ORDER.find((state) => states.includes(state))
  return strongest ? <BotStrongestState state={strongest} /> : null
}

/**
 * One state for a whole folded computer: its sessions' `indicator` or its Bots' strongest,
 * whichever is stronger.
 */
export function HostFoldState({
  hostId,
  away,
  indicator = null,
  indicatorRank = BOT_FOLD_ORDER.length,
}: {
  hostId: string | null
  away: boolean
  /** The sessions' own state, drawn when it is at least as strong as the Bots'. */
  indicator?: ReactNode
  /** Where `indicator` stands by `foldStateRank`. */
  indicatorRank?: number
}) {
  const entries = useHostFoldEntries(hostId, away)
  const states = useBotFoldStates(entries)
  const strongest = BOT_FOLD_ORDER.find((state) => states.includes(state)) ?? null
  if (strongest && foldStateRank(strongest) < indicatorRank) {
    return <BotStrongestState state={strongest} />
  }
  return <>{indicator}</>
}
