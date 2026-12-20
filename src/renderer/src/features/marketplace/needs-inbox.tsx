// Marketplace Needs you page-head button (with 5 visual states and hover summary card) and
// right-side sliding inbox drawer (By thing / By computer, type filter chips, single-computer
// filter chip, Later snooze menu, Snoozed and Handled · last 7 days sections, and fixing panels).

import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import {
  Alert02Icon,
  ArrowDown01Icon,
  ArrowRight01Icon,
  Cancel01Icon,
  CheckmarkCircle02Icon,
  Clock01Icon,
  ComputerTerminal01Icon,
  InboxIcon,
  InformationCircleIcon,
  PaintBoardIcon,
  RefreshIcon,
  Sun01Icon,
} from '@hugeicons/core-free-icons'
import { AnimatePresence, motion } from 'motion/react'
import { useTranslation } from 'react-i18next'
import {
  combinePluginInstallRetries,
  type ComputerFacts,
  type PluginInstallRetryParams,
} from '@shared/marketplace-computers'
import type {
  InboxCategory,
  InboxOccurrence,
  InboxThing,
  SnoozeEntry,
  SnoozeMode,
} from '@shared/marketplace-inbox'
import type { MarketServer } from '@shared/marketplace'
import type { McpTerminalRow } from '@shared/mcp-terminal'
import { platformName } from '@shared/platform'
import type { InstalledKettuPlugin } from '@shared/plugins'
import { Icon } from '@renderer/components/affect/app-shell'
import { Button } from '@renderer/components/affect/button'
import { Popover, PopoverContent, PopoverTrigger } from '@renderer/components/ui/popover'
import { toast } from '@renderer/components/ui/toast'
import { HostIcon } from '@renderer/features/settings/remote-parts'
import { mediumAgo } from '@renderer/lib/format'
import { errorMessage } from '@renderer/lib/host'
import { currentLocale } from '@renderer/lib/i18n'
import { HostScopeContext, scopeOfHost } from '@renderer/stores/host-scope'
import { useOverlayPresence } from '@renderer/stores/overlays'
import { prefersReducedMotion } from '@renderer/stores/settings'
import { setMarketplaceSubtab } from '@renderer/stores/view'
import { useWorkflowsStore, workflowsKey } from '@renderer/stores/workflows'
import { describeAttention } from './computer-attention'
import { failureId, retryInstallFailure } from './computer-failures'
import { useRouteText } from './computer-text'
import type { ThingRead } from './computer-things'
import { HostTile } from './host-tile'
import type { MarketplaceT } from './installed-common'
import { DriftDialog } from './mcp-terminal'
import { McpToolChangesDialog } from './mcp-tool-changes'
import { useMarketInboxData, type InboxLookups } from './needs-inbox-data'
import { InboxStepThroughDialog, type StepThroughRequest } from './needs-inbox-step-through'
import { closeMarketInbox, toggleMarketInbox, useMarketInboxStore } from './needs-inbox-store'
import { PluginUpdateDialog } from './plugin-install'
import { ThingTile } from './thing-parts'
import { WorkflowUpdateReviewDialog } from './update-dialogs'
import { inspectCommunityWorkflowUpdate, type InspectedWorkflowUpdate } from './workflow-actions'
import { awaitsApproval } from './workflow-model'

const WAITING_INITIAL_VISIBLE = 4
const COMPUTERS_INITIAL_EXPANDED = 3
const COMPUTERS_INITIAL_LISTED = 6

type ActiveModal =
  | { kind: 'step-through'; request: StepThroughRequest }
  | { kind: 'mcp-tools'; hostId: string | null; server: MarketServer }
  | { kind: 'plugin-update'; hostId: string | null; plugin: InstalledKettuPlugin }
  | { kind: 'workflow-review'; hostId: string | null; inspected: InspectedWorkflowUpdate }
  | { kind: 'terminal-drift'; hostId: string | null; row: McpTerminalRow }

const FILTER_CATEGORIES: readonly InboxCategory[] = ['sign-in', 'not-installed', 'review', 'setup']

function formatNamePreview(names: readonly string[], locale: string): string {
  const shown = names.slice(0, 3)
  const sep = locale.startsWith('zh') ? '、' : ', '
  return shown.join(sep)
}

function formatHostNames(
  occurrences: readonly InboxOccurrence[],
  locale: string,
  t: MarketplaceT,
): string {
  const names = occurrences.map((occ) => occ.hostName).filter(Boolean)
  if (names.length <= 3) return formatNamePreview(names, locale)
  return t('marketplace:inbox.hostsAndMore', {
    hosts: formatNamePreview(names, locale),
    count: names.length - 3,
  })
}

function formatSnoozeDue(entry: SnoozeEntry, now: number, t: MarketplaceT, locale: string): string {
  if (entry.mode === 'next-check') return t('marketplace:inbox.snooze.untilNextCheck')
  if (entry.dueAt === null) return t('marketplace:inbox.snooze.untilNextCheck')
  const remainingMs = Math.max(0, entry.dueAt - Math.max(now, entry.snoozedAt))
  if (entry.mode === 'tomorrow') {
    const time = new Intl.DateTimeFormat(locale, {
      hour: 'numeric',
      minute: '2-digit',
    }).format(new Date(entry.dueAt))
    return t('marketplace:inbox.snooze.untilTomorrow', { time })
  }
  const minutes = Math.max(1, Math.ceil(remainingMs / 60_000))
  return t('marketplace:inbox.snooze.inMinutes', { count: minutes })
}

function describeOccurrence(
  t: MarketplaceT,
  occ: InboxOccurrence,
  read: ThingRead | null,
  lookups: InboxLookups,
): { marker: string; note: string } {
  if (occ.thingKey.startsWith('terminal-drift:')) {
    const row = lookups.terminalDriftByKey.get(`${occ.hostId ?? ''}|${occ.thingKey}`)
    return {
      marker: t('marketplace:mcpTerminal.changed', { count: row?.changed ?? 1 }),
      note: t('marketplace:redesign.installed.terminalDriftNote'),
    }
  }
  if (occ.kind === 'themes') {
    return {
      marker: t('marketplace:themes.loadFailedMarker'),
      note: t('marketplace:themes.loadFailedAttentionNote'),
    }
  }
  const computer = lookups.computerById.get(occ.hostId)
  if (!computer) {
    return {
      marker: t('marketplace:redesign.installed.needsSetup'),
      note: occ.reason ?? '',
    }
  }
  const failure = lookups.failures[failureId(occ.hostId, occ.thingKey)]
  const info = describeAttention(
    t,
    { why: occ.why, notInstalled: occ.notInstalled, reason: occ.reason },
    read,
    computer,
    failure,
  )
  return { marker: info.marker, note: info.note }
}

function tileForOccurrence(occ: InboxOccurrence, read: ThingRead | null): ReactNode {
  if (occ.thingKey.startsWith('terminal-drift:')) {
    return (
      <span className="mk-ib-fallback-tile" aria-hidden="true">
        <Icon icon={ComputerTerminal01Icon} size={15} />
      </span>
    )
  }
  if (occ.kind === 'themes') {
    return (
      <span className="mk-ib-fallback-tile" aria-hidden="true">
        <Icon icon={PaintBoardIcon} size={15} />
      </span>
    )
  }
  return <ThingTile read={read} />
}

function actionLabelForThing(t: MarketplaceT, thing: InboxThing, read: ThingRead | null): string {
  const multi = thing.occurrences.length > 1
  if (thing.category === 'sign-in') {
    return multi ? t('marketplace:inbox.action.signInEach') : t('marketplace:mcp.signIn')
  }
  if (thing.category === 'not-installed') {
    if (thing.notInstalled) return t('marketplace:mcp.retry')
    if (read?.source.kind === 'native') return t('marketplace:nativePlugins.restart')
    if (read?.source.kind === 'mcp') return t('marketplace:mcp.retry')
    return t('marketplace:mcp.review')
  }
  if (thing.category === 'setup') {
    return t('marketplace:plugin.row.setUp')
  }
  return t('marketplace:mcp.review')
}

function actionLabelForOccurrence(
  t: MarketplaceT,
  occ: InboxOccurrence,
  read: ThingRead | null,
): string {
  if (occ.category === 'sign-in') return t('marketplace:mcp.signIn')
  if (occ.category === 'not-installed') {
    if (occ.notInstalled) return t('marketplace:mcp.retry')
    if (read?.source.kind === 'native') return t('marketplace:nativePlugins.restart')
    if (read?.source.kind === 'mcp') return t('marketplace:mcp.retry')
    return t('marketplace:mcp.review')
  }
  if (occ.category === 'setup') return t('marketplace:plugin.row.setUp')
  return t('marketplace:mcp.review')
}

/**
 * Single page-head entry button in every Installed tab:
 * 1. Empty: icon + label only
 * 2. Decisions waiting only: grey count pill
 * 3. Blocking agents: orange button + solid fox-orange count pill
 * 4. Just went up: 2 s pulse ring around the count pill (honors reduce-motion)
 * 5. Open: pressed state
 * Hover / focus reveals a non-truncating summary card.
 */
export function NeedsYouHeadButton() {
  const { t } = useTranslation(['marketplace', 'common'])
  const locale = currentLocale()
  const { activeCount, blockingCount, waitingCount, blockingThings, waitingThings } =
    useMarketInboxData()
  const open = useMarketInboxStore((s) => s.open)
  const pulsing = useMarketInboxStore((s) => s.pulsing)
  const pulseSeq = useMarketInboxStore((s) => s.pulseSeq)

  const [hovered, setHovered] = useState(false)
  const [focused, setFocused] = useState(false)
  const hoverTimer = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(
    () => () => {
      if (hoverTimer.current) clearTimeout(hoverTimer.current)
    },
    [],
  )

  const showTip = !open && (hovered || focused)
  const hasBlocking = blockingCount > 0
  const hasItems = activeCount > 0

  const handleMouseEnter = () => {
    if (hoverTimer.current) clearTimeout(hoverTimer.current)
    hoverTimer.current = setTimeout(() => setHovered(true), 140)
  }

  const handleMouseLeave = () => {
    if (hoverTimer.current) {
      clearTimeout(hoverTimer.current)
      hoverTimer.current = null
    }
    setHovered(false)
  }

  const blockingNames = blockingThings.map((item) => item.name)
  const waitingNames = waitingThings.map((item) => item.name)
  const blockingRest = Math.max(0, blockingNames.length - 3)
  const waitingRest = Math.max(0, waitingNames.length - 3)

  return (
    <span className="mk-ib-btnwrap" onMouseEnter={handleMouseEnter} onMouseLeave={handleMouseLeave}>
      <button
        type="button"
        className="mk-ib-btn app-region-no-drag"
        data-tone={hasBlocking ? 'attention' : undefined}
        data-open={open ? '' : undefined}
        data-pulse={pulsing && hasItems ? String(pulseSeq) : undefined}
        aria-expanded={open}
        aria-haspopup="dialog"
        aria-label={
          hasItems ? `${t('marketplace:inbox.title')} ${activeCount}` : t('marketplace:inbox.title')
        }
        onFocus={() => setFocused(true)}
        onBlur={() => setFocused(false)}
        onClick={() => {
          setHovered(false)
          setFocused(false)
          toggleMarketInbox()
        }}
      >
        <Icon icon={InboxIcon} size={16} />
        <span className="mk-ib-btn__label">{t('marketplace:inbox.title')}</span>
        {hasItems && (
          <span
            key={pulsing ? `p-${pulseSeq}` : 'idle'}
            className="mk4-badge mk-ib-btn__badge"
            data-tone={hasBlocking ? 'attention' : 'muted'}
          >
            {activeCount}
          </span>
        )}
      </button>

      {showTip && (
        <div className="mk-ib-tip" role="tooltip">
          <div className="mk-ib-tip__head">
            <b>
              {t('marketplace:inbox.title')}
              {hasItems ? ` ${activeCount}` : ''}
            </b>
          </div>
          {!hasItems ? (
            <div className="mk-ib-tip__line">{t('marketplace:inbox.emptyTitle')}</div>
          ) : (
            <>
              {blockingCount > 0 && (
                <div className="mk-ib-tip__line">
                  <span className="mk-ib-tip__warn">
                    {t('marketplace:inbox.hover.blocking', { count: blockingCount })}
                  </span>{' '}
                  <span>{formatNamePreview(blockingNames, locale)}</span>
                  {blockingRest > 0 && (
                    <span> {t('marketplace:inbox.hover.more', { count: blockingRest })}</span>
                  )}
                </div>
              )}
              {waitingCount > 0 && (
                <div className="mk-ib-tip__line">
                  <span>{t('marketplace:inbox.hover.waiting', { count: waitingCount })}</span>{' '}
                  <span>{formatNamePreview(waitingNames, locale)}</span>
                  {waitingRest > 0 && (
                    <span> {t('marketplace:inbox.hover.more', { count: waitingRest })}</span>
                  )}
                </div>
              )}
            </>
          )}
          <div className="mk-ib-tip__foot">{t('marketplace:inbox.hover.clickToSeeAll')}</div>
        </div>
      )}
    </span>
  )
}

/** Hover clock icon button opening the "Later" snooze menu (1h, tomorrow morning, next check). */
function LaterMenuButton({
  thingId,
  thingName,
  onSnooze,
  onMenuOpenChange,
}: {
  thingId: string
  thingName: string
  onSnooze: (issueId: string, mode: SnoozeMode) => void
  onMenuOpenChange?: (open: boolean) => void
}) {
  const { t } = useTranslation('marketplace')
  const [open, setOpen] = useState(false)

  const handleOpenChange = (next: boolean) => {
    setOpen(next)
    onMenuOpenChange?.(next)
  }

  const pick = (mode: SnoozeMode) => {
    handleOpenChange(false)
    onSnooze(thingId, mode)
  }

  return (
    <Popover open={open} onOpenChange={handleOpenChange}>
      <PopoverTrigger
        render={
          <button
            type="button"
            className="mk-ib-snz"
            data-open={open ? '' : undefined}
            title={t('inbox.later.button')}
            aria-label={t('inbox.later.buttonNamed', { name: thingName })}
            aria-expanded={open}
            onClick={(event) => event.stopPropagation()}
          />
        }
      >
        <Icon icon={Clock01Icon} size={15} />
      </PopoverTrigger>
      <PopoverContent side="bottom" align="end" sideOffset={6} className="mx-menu mk-ib-later-menu">
        <div role="menu" aria-label={t('inbox.later.title', { name: thingName })}>
          <div className="mk-ib-later-menu__label">
            {t('inbox.later.title', { name: thingName })}
          </div>
          <button type="button" role="menuitem" className="mx-mi" onClick={() => pick('1h')}>
            <Icon icon={Clock01Icon} size={15} />
            <span>{t('inbox.later.inOneHour')}</span>
          </button>
          <button type="button" role="menuitem" className="mx-mi" onClick={() => pick('tomorrow')}>
            <Icon icon={Sun01Icon} size={15} />
            <span>{t('inbox.later.tomorrowMorning')}</span>
          </button>
          <button
            type="button"
            role="menuitem"
            className="mx-mi"
            onClick={() => pick('next-check')}
          >
            <Icon icon={RefreshIcon} size={15} />
            <span>{t('inbox.later.nextCheck')}</span>
          </button>
        </div>
      </PopoverContent>
    </Popover>
  )
}

/**
 * Right-side sliding Needs you inbox panel. Mounted once inside `MarketplaceShell`.
 * Slides in over the page (220 ms ease-out, disabled when reduce-motion is enabled), dims the
 * underlying page by 14% without shifting it, and closes via ×, Esc, or scrim click.
 */
export function NeedsInboxDrawer() {
  const open = useMarketInboxStore((s) => s.open)
  useOverlayPresence(open, { dismissible: true })

  if (typeof document === 'undefined') return null

  return createPortal(
    <AnimatePresence>{open && <NeedsInboxDrawerPanel key="needs-inbox" />}</AnimatePresence>,
    document.body,
  )
}

function NeedsInboxDrawerPanel() {
  const { t } = useTranslation(['marketplace', 'common'])
  const locale = currentLocale()
  const routeText = useRouteText()
  const open = useMarketInboxStore((s) => s.open)
  const mode = useMarketInboxStore((s) => s.mode)
  const category = useMarketInboxStore((s) => s.category)
  const onlyHostId = useMarketInboxStore((s) => s.onlyHostId)
  const focusId = useMarketInboxStore((s) => s.focusId)
  const focusSeq = useMarketInboxStore((s) => s.focusSeq)
  const source = useMarketInboxStore((s) => s.source)
  const justNowIds = useMarketInboxStore((s) => s.justNowIds)
  const fadingThings = useMarketInboxStore((s) => s.fadingThings)
  const handled = useMarketInboxStore((s) => s.handled)
  const setMode = useMarketInboxStore((s) => s.setMode)
  const setCategory = useMarketInboxStore((s) => s.setCategory)
  const setOnlyHostId = useMarketInboxStore((s) => s.setOnlyHostId)
  const snoozeItem = useMarketInboxStore((s) => s.snoozeItem)
  const unsnoozeItem = useMarketInboxStore((s) => s.unsnoozeItem)

  const data = useMarketInboxData(true)

  const [activeModal, setActiveModal] = useState<ActiveModal | null>(null)
  const [retryingIds, setRetryingIds] = useState<Record<string, true>>({})
  const [expiredHighlightKey, setExpiredHighlightKey] = useState<string | null>(null)
  const [waitingExpanded, setWaitingExpanded] = useState(false)
  const [expandedComputers, setExpandedComputers] = useState<Record<string, boolean>>({})
  const [showAllComputers, setShowAllComputers] = useState(false)
  const [snoozedOpen, setSnoozedOpen] = useState(false)
  const [handledOpen, setHandledOpen] = useState(false)
  const [openMenuRowId, setOpenMenuRowId] = useState<string | null>(null)

  const rowRefs = useRef<Record<string, HTMLDivElement | null>>({})

  const currentHighlightKey = focusId ? `${focusId}:${focusSeq}` : null
  const highlightedId =
    currentHighlightKey !== null && expiredHighlightKey !== currentHighlightKey ? focusId : null

  const activeCategoryCounts =
    mode === 'computer' ? data.occurrenceCategoryCounts : data.categoryCounts

  // Auto-reset type filter when the selected category drops to 0.
  useEffect(() => {
    if (!open || category === 'all') return
    if (activeCategoryCounts[category] === 0) {
      setCategory('all')
    }
  }, [open, category, activeCategoryCounts, setCategory])

  // Scroll to and tint the focused row for 2 s when opened from toast "Go to it".
  useEffect(() => {
    if (!open || !focusId) return
    const key = `${focusId}:${focusSeq}`
    const frame = requestAnimationFrame(() => {
      const node = rowRefs.current[focusId]
      if (node) {
        node.scrollIntoView({
          behavior: prefersReducedMotion() ? 'auto' : 'smooth',
          block: 'nearest',
        })
      }
    })
    const timer = window.setTimeout(() => {
      setExpiredHighlightKey(key)
    }, 2000)
    return () => {
      cancelAnimationFrame(frame)
      window.clearTimeout(timer)
    }
  }, [open, focusId, focusSeq])

  // Close with Esc unless a modal dialog or popover is currently open above the drawer.
  useEffect(() => {
    if (!open) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return
      if (activeModal !== null || openMenuRowId !== null) return
      if (document.querySelector('[data-slot="dialog-content"], [data-slot="popover-content"]')) {
        return
      }
      event.preventDefault()
      event.stopPropagation()
      closeMarketInbox()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [open, activeModal, openMenuRowId])

  const activeOccurrenceIds = useMemo(() => {
    const set = new Set<string>()
    for (const thing of data.allThings) {
      for (const occ of thing.occurrences) {
        set.add(`${occ.hostId ?? ''}|${occ.thingKey}`)
      }
    }
    return set
  }, [data.allThings])

  const setBusy = (id: string, busy: boolean) => {
    setRetryingIds((prev) => {
      if (busy) return { ...prev, [id]: true }
      if (!(id in prev)) return prev
      const next = { ...prev }
      delete next[id]
      return next
    })
  }

  const readOfOccurrence = (occ: InboxOccurrence): ThingRead | null =>
    data.lookups.reads.get(occ.hostId)?.find((r) => r.thing.key === occ.thingKey) ??
    data.lookups.refs.get(occ.thingKey) ??
    null

  const handleOccurrenceAction = async (occ: InboxOccurrence, busyKeyId: string) => {
    const read = readOfOccurrence(occ)
    const scope = scopeOfHost(occ.hostId)

    if (occ.notInstalled) {
      const failure = data.lookups.failures[failureId(occ.hostId, occ.thingKey)]
      if (failure) {
        setBusy(busyKeyId, true)
        void retryInstallFailure(failure)
        window.setTimeout(() => setBusy(busyKeyId, false), 800)
      }
      return
    }

    if (occ.thingKey.startsWith('terminal-drift:')) {
      const row = data.lookups.terminalDriftByKey.get(`${occ.hostId ?? ''}|${occ.thingKey}`)
      if (row) setActiveModal({ kind: 'terminal-drift', hostId: occ.hostId, row })
      return
    }

    if (occ.kind === 'themes') {
      closeMarketInbox()
      setMarketplaceSubtab('themes')
      return
    }

    if (read?.source.kind === 'mcp') {
      if (occ.category === 'sign-in') {
        setActiveModal({
          kind: 'step-through',
          request: {
            title: occ.name,
            subtitle: occ.hostName,
            items: [occ],
          },
        })
        return
      }
      if (occ.category === 'review') {
        setActiveModal({ kind: 'mcp-tools', hostId: occ.hostId, server: read.source.server })
        return
      }
      // Connection error -> retry check directly.
      setBusy(busyKeyId, true)
      try {
        await scope.request('market.checkMcp', { serverId: read.source.server.id })
      } catch {
        toast(t('marketplace:mcp.checkFailed'), undefined, { tone: 'warning' })
      } finally {
        setBusy(busyKeyId, false)
      }
      return
    }

    if (read?.source.kind === 'plugin') {
      if (occ.category === 'review' && read.source.plugin.held) {
        setActiveModal({ kind: 'plugin-update', hostId: occ.hostId, plugin: read.source.plugin })
        return
      }
      setActiveModal({
        kind: 'step-through',
        request: {
          title: occ.name,
          subtitle: occ.hostName,
          items: [occ],
        },
      })
      return
    }

    if (read?.source.kind === 'native') {
      setBusy(busyKeyId, true)
      try {
        await window.kettu.nativePlugins.restart(read.source.id)
        toast(t('marketplace:nativePlugins.toast.restarted', { name: occ.name }), undefined, {
          tone: 'success',
        })
      } catch (err) {
        toast(
          t('marketplace:nativePlugins.toast.failed', { error: errorMessage(err) }),
          undefined,
          { tone: 'warning' },
        )
      } finally {
        setBusy(busyKeyId, false)
      }
      return
    }

    if (read?.source.kind === 'workflow') {
      const workflowEntryId = read.source.entryId
      const entry = useWorkflowsStore
        .getState()
        .byHost[workflowsKey(occ.hostId)]?.entries.find((e) => e.id === workflowEntryId)
      if (
        entry &&
        !awaitsApproval(entry) &&
        entry.problems.length === 0 &&
        scope.useMarketplaceStore.getState().workflowUpdateRisks[entry.id] === 'review'
      ) {
        setBusy(busyKeyId, true)
        try {
          const inspected = await inspectCommunityWorkflowUpdate(scope, entry)
          if ('error' in inspected) {
            toast(
              t('marketplace:toast.updateFailed', { name: occ.name, error: inspected.error }),
              undefined,
              { tone: 'warning' },
            )
          } else {
            setActiveModal({ kind: 'workflow-review', hostId: occ.hostId, inspected })
          }
        } finally {
          setBusy(busyKeyId, false)
        }
        return
      }
    }

    setActiveModal({
      kind: 'step-through',
      request: {
        title: occ.name,
        subtitle: occ.hostName,
        items: [occ],
      },
    })
  }

  const handleThingAction = async (thing: InboxThing) => {
    if (thing.occurrences.length === 1) {
      await handleOccurrenceAction(thing.occurrences[0]!, thing.id)
      return
    }

    // Multi-computer retry for failed installs or MCP connection checks runs across all hosts.
    if (thing.category === 'not-installed') {
      const allRetryable = thing.occurrences.every((occ) => {
        if (occ.notInstalled)
          return Boolean(data.lookups.failures[failureId(occ.hostId, occ.thingKey)])
        const read = readOfOccurrence(occ)
        return read?.source.kind === 'mcp' || read?.source.kind === 'native'
      })
      if (allRetryable) {
        setBusy(thing.id, true)
        try {
          const pluginRetries: PluginInstallRetryParams[] = []
          const tasks: Promise<unknown>[] = []
          for (const occ of thing.occurrences) {
            if (occ.notInstalled) {
              const failure = data.lookups.failures[failureId(occ.hostId, occ.thingKey)]
              if (!failure) continue
              if (typeof failure.retry !== 'function') {
                pluginRetries.push(failure.retry)
              } else {
                tasks.push(retryInstallFailure(failure))
              }
              continue
            }
            const read = readOfOccurrence(occ)
            if (read?.source.kind === 'mcp') {
              tasks.push(
                scopeOfHost(occ.hostId).request('market.checkMcp', {
                  serverId: read.source.server.id,
                }),
              )
            } else if (read?.source.kind === 'native') {
              tasks.push(window.kettu.nativePlugins.restart(read.source.id))
            }
          }
          const combinedPluginRetry = combinePluginInstallRetries(pluginRetries)
          if (combinedPluginRetry) {
            tasks.push(retryInstallFailure({ retry: combinedPluginRetry }))
          }
          await Promise.allSettled(tasks)
        } finally {
          setBusy(thing.id, false)
        }
        return
      }
    }

    // Multi-computer sign-in / review / setup steps through each computer in one panel.
    setActiveModal({
      kind: 'step-through',
      request: {
        title:
          thing.category === 'sign-in'
            ? t('marketplace:inbox.step.signInEachTitle', { name: thing.name })
            : thing.name,
        items: thing.occurrences,
      },
    })
  }

  // Merge active things with briefly fading resolved rows so resolved items fade cleanly.
  const displayedThings = useMemo(() => {
    const activeIds = new Set(data.activeThings.map((item) => item.id))
    const fading = Object.values(fadingThings).filter((item) => !activeIds.has(item.id))
    const combined = [...data.activeThings, ...fading]
    return category === 'all' ? combined : combined.filter((item) => item.category === category)
  }, [data.activeThings, fadingThings, category])

  const displayedBlocking = useMemo(
    () => displayedThings.filter((item) => item.severity === 'blocking'),
    [displayedThings],
  )
  const displayedWaiting = useMemo(
    () => displayedThings.filter((item) => item.severity === 'waiting'),
    [displayedThings],
  )

  const visibleWaiting =
    waitingExpanded || Boolean(focusId) || category !== 'all'
      ? displayedWaiting
      : displayedWaiting.slice(0, WAITING_INITIAL_VISIBLE)
  const hiddenWaitingCount = Math.max(0, displayedWaiting.length - visibleWaiting.length)

  const allComputerGroups = useMemo(() => data.computerGroups({ category }), [data, category])
  const scopedComputerGroups = useMemo(
    () => (onlyHostId !== undefined ? data.computerGroups({ onlyHostId }) : allComputerGroups),
    [data, onlyHostId, allComputerGroups],
  )

  const otherComputersThingCount = useMemo(() => {
    if (onlyHostId === undefined) return 0
    return data.activeThings.filter(
      (item) => !item.occurrences.some((occ) => occ.hostId === onlyHostId),
    ).length
  }, [data.activeThings, onlyHostId])

  const onlyComputer: ComputerFacts | null =
    onlyHostId !== undefined ? (data.lookups.computerById.get(onlyHostId) ?? null) : null

  const isEmpty = data.activeCount === 0 && Object.keys(fadingThings).length === 0
  const multiComputer = data.computers.length > 1

  const subtitle = (() => {
    if (isEmpty) return null
    if (source === 'toast' && focusId) {
      return t('marketplace:inbox.sub.fromToast')
    }
    if (onlyHostId !== undefined && onlyComputer) {
      return t('marketplace:inbox.sub.onlyComputer', { host: onlyComputer.name })
    }
    if (mode === 'computer') {
      return t('marketplace:inbox.sub.byComputer', {
        items: t('marketplace:inbox.itemsCount', { count: data.activeCount }),
        computers: t('marketplace:inbox.computersCount', { count: allComputerGroups.length }),
      })
    }
    return multiComputer
      ? t('marketplace:inbox.sub.byThingMany', { computers: data.computers.length })
      : t('marketplace:inbox.sub.byThingOne')
  })()

  const footerText = (() => {
    if (isEmpty) return null
    if (onlyHostId !== undefined) return t('marketplace:inbox.foot.onlyComputer')
    if (mode === 'computer') return t('marketplace:inbox.foot.byComputer')
    return multiComputer
      ? t('marketplace:inbox.foot.byThingMany')
      : t('marketplace:inbox.foot.byThingOne')
  })()

  const computerSubtitle = (facts: ComputerFacts): string => {
    if (facts.desktop === false) {
      return t('marketplace:computers.sub.server', { system: platformName(facts.platform) })
    }
    return routeText(facts)
  }

  const reduced = prefersReducedMotion()
  const visibleComputerGroups =
    onlyHostId !== undefined || showAllComputers
      ? scopedComputerGroups
      : scopedComputerGroups.slice(0, COMPUTERS_INITIAL_LISTED)
  const hiddenComputerGroups = Math.max(
    0,
    scopedComputerGroups.length - visibleComputerGroups.length,
  )

  return (
    <div className="mk-ib-layer" data-overlay-layer="">
      <motion.div
        className="mk-ib-scrim app-region-no-drag"
        aria-hidden="true"
        initial={reduced ? { opacity: 1 } : { opacity: 0 }}
        animate={{ opacity: 1 }}
        exit={reduced ? { opacity: 0 } : { opacity: 0 }}
        transition={{ duration: reduced ? 0 : 0.22, ease: [0, 0, 0.2, 1] }}
        onClick={closeMarketInbox}
      />
      <motion.aside
        className="mk-ib-drawer app-region-no-drag"
        role="dialog"
        aria-modal="false"
        aria-label={t('marketplace:inbox.title')}
        initial={reduced ? { x: 0 } : { x: 496 }}
        animate={{ x: 0 }}
        exit={reduced ? { x: 0, opacity: 0 } : { x: 496 }}
        transition={{ duration: reduced ? 0 : 0.22, ease: [0, 0, 0.2, 1] }}
      >
        <div className="mk-ib-head">
          <Icon icon={InboxIcon} size={17} />
          <h2>{t('marketplace:inbox.title')}</h2>
          {data.activeCount > 0 && <span className="mk-ib-head__n">{data.activeCount}</span>}
          <span className="mk-ib-sp" />
          <button
            type="button"
            className="ui-as-icon-btn mk-ib-close"
            title={t('common:actions.close')}
            aria-label={t('common:actions.close')}
            onClick={closeMarketInbox}
          >
            <Icon icon={Cancel01Icon} size={15} />
          </button>
        </div>

        {subtitle && <p className="mk-ib-sub">{subtitle}</p>}

        {!isEmpty && (
          <div className="mk-ib-bar">
            <span className="mk-ib-seg" role="group" aria-label={t('marketplace:inbox.viewLabel')}>
              <button
                type="button"
                aria-pressed={mode === 'thing'}
                onClick={() => {
                  if (onlyHostId !== undefined) setOnlyHostId(undefined)
                  setMode('thing')
                }}
              >
                {t('marketplace:inbox.mode.byThing')}
              </button>
              <button
                type="button"
                aria-pressed={mode === 'computer'}
                onClick={() => setMode('computer')}
              >
                {t('marketplace:inbox.mode.byComputer')}
              </button>
            </span>

            {onlyHostId !== undefined && onlyComputer ? (
              <button
                type="button"
                className="mx-fchip mk-ib-chip"
                aria-pressed="true"
                onClick={() => setOnlyHostId(undefined)}
              >
                <HostIcon platform={onlyComputer.platform} className="size-[13px]" />
                <span>{t('marketplace:inbox.onlyHost', { host: onlyComputer.name })}</span>
                <Icon icon={Cancel01Icon} size={11} />
              </button>
            ) : (
              <>
                <button
                  type="button"
                  className="mx-fchip mk-ib-chip"
                  aria-pressed={category === 'all'}
                  onClick={() => setCategory('all')}
                >
                  <span>{t('marketplace:inbox.filter.all')}</span>
                  <small>{activeCategoryCounts.all}</small>
                </button>
                {FILTER_CATEGORIES.map((cat) => {
                  const count = activeCategoryCounts[cat]
                  if (count === 0) return null
                  return (
                    <button
                      key={cat}
                      type="button"
                      className="mx-fchip mk-ib-chip"
                      aria-pressed={category === cat}
                      onClick={() => setCategory(cat)}
                    >
                      <span>{t(`marketplace:inbox.filter.${cat}`)}</span>
                      <small>{count}</small>
                    </button>
                  )
                })}
              </>
            )}
          </div>
        )}

        <div className="mk-ib-body">
          {isEmpty ? (
            <div className="mk-ib-empty">
              <span className="mk-ib-empty__ic" aria-hidden="true">
                <Icon icon={CheckmarkCircle02Icon} size={24} />
              </span>
              <b>{t('marketplace:inbox.emptyTitle')}</b>
              <p>
                {multiComputer
                  ? t('marketplace:inbox.emptyBodyMany', { count: data.computers.length })
                  : t('marketplace:inbox.emptyBodyOne')}
              </p>
            </div>
          ) : mode === 'thing' ? (
            <>
              {displayedBlocking.length > 0 && (
                <>
                  <div className="mk-ib-gh" data-tone="attention">
                    <Icon icon={Alert02Icon} size={13} />
                    <span>{t('marketplace:inbox.group.blocking')}</span>
                    <span className="mk-ib-gh__n">{displayedBlocking.length}</span>
                  </div>
                  {displayedBlocking.map((thing) => {
                    const leadOcc = thing.occurrences[0]!
                    const leadRead = readOfOccurrence(leadOcc)
                    const { marker, note } = describeOccurrence(t, leadOcc, leadRead, data.lookups)
                    const isFading =
                      thing.id in fadingThings && !data.activeThings.some((a) => a.id === thing.id)
                    const isMulti = thing.occurrences.length > 1
                    const hostLabel = isMulti
                      ? t('marketplace:inbox.computersCount', {
                          count: thing.occurrences.length,
                        })
                      : multiComputer
                        ? leadOcc.hostName
                        : null
                    const detailParts: string[] = []
                    if (isMulti) {
                      detailParts.push(formatHostNames(thing.occurrences, locale, t))
                    }
                    if (thing.notInstalled && thing.reason) {
                      detailParts.push(thing.reason)
                    } else if (!isMulti && note) {
                      detailParts.push(note)
                    }

                    return (
                      <div
                        key={thing.id}
                        ref={(el) => {
                          rowRefs.current[thing.id] = el
                        }}
                        className="mk-ib-row"
                        data-focus={highlightedId === thing.id ? '' : undefined}
                        data-menu-open={openMenuRowId === thing.id ? '' : undefined}
                        data-fading={isFading ? '' : undefined}
                      >
                        {tileForOccurrence(leadOcc, leadRead)}
                        <div className="mk-ib-row__main">
                          <div className="mk-ib-row__t">
                            <span>{thing.name}</span>
                            {hostLabel && <small> · {hostLabel}</small>}
                            {justNowIds[thing.id] && (
                              <span className="mk-ib-new">{t('marketplace:inbox.justNow')}</span>
                            )}
                          </div>
                          <div className="mk-ib-row__s">
                            <span className="mk-ib-warn">{marker}</span>
                            {detailParts.length > 0 && <span> · {detailParts.join(' · ')}</span>}
                          </div>
                        </div>
                        <div className="mk-ib-row__e">
                          {!isFading && (
                            <LaterMenuButton
                              thingId={thing.id}
                              thingName={thing.name}
                              onSnooze={snoozeItem}
                              onMenuOpenChange={(menuOpen) =>
                                setOpenMenuRowId(menuOpen ? thing.id : null)
                              }
                            />
                          )}
                          <Button
                            size="sm"
                            variant="primary"
                            loading={Boolean(retryingIds[thing.id])}
                            disabled={isFading || Boolean(retryingIds[thing.id])}
                            onClick={() => void handleThingAction(thing)}
                          >
                            {actionLabelForThing(t, thing, leadRead)}
                          </Button>
                        </div>
                      </div>
                    )
                  })}
                </>
              )}

              {displayedWaiting.length > 0 && (
                <>
                  <div className="mk-ib-gh">
                    <span>{t('marketplace:inbox.group.waiting')}</span>
                    <span className="mk-ib-gh__n">{displayedWaiting.length}</span>
                    {displayedWaiting.length > 1 && (
                      <span className="mk-ib-gh__end">
                        <Button
                          size="sm"
                          variant="ghost"
                          onClick={() =>
                            setActiveModal({
                              kind: 'step-through',
                              request: {
                                title: t('marketplace:inbox.group.waiting'),
                                items: displayedWaiting.flatMap((item) => item.occurrences),
                              },
                            })
                          }
                        >
                          {t('marketplace:inbox.action.reviewAll')}
                        </Button>
                      </span>
                    )}
                  </div>
                  {visibleWaiting.map((thing) => {
                    const leadOcc = thing.occurrences[0]!
                    const leadRead = readOfOccurrence(leadOcc)
                    const { marker, note } = describeOccurrence(t, leadOcc, leadRead, data.lookups)
                    const isFading =
                      thing.id in fadingThings && !data.activeThings.some((a) => a.id === thing.id)
                    const isMulti = thing.occurrences.length > 1
                    const hostLabel = isMulti
                      ? t('marketplace:inbox.computersCount', {
                          count: thing.occurrences.length,
                        })
                      : multiComputer
                        ? leadOcc.hostName
                        : null
                    const lineText = note || marker

                    return (
                      <div
                        key={thing.id}
                        ref={(el) => {
                          rowRefs.current[thing.id] = el
                        }}
                        className="mk-ib-row"
                        data-focus={highlightedId === thing.id ? '' : undefined}
                        data-menu-open={openMenuRowId === thing.id ? '' : undefined}
                        data-fading={isFading ? '' : undefined}
                      >
                        {tileForOccurrence(leadOcc, leadRead)}
                        <div className="mk-ib-row__main">
                          <div className="mk-ib-row__t">
                            <span>{thing.name}</span>
                            {hostLabel && <small> · {hostLabel}</small>}
                            {justNowIds[thing.id] && (
                              <span className="mk-ib-new">{t('marketplace:inbox.justNow')}</span>
                            )}
                          </div>
                          <div className="mk-ib-row__s">
                            <span>{lineText}</span>
                          </div>
                        </div>
                        <div className="mk-ib-row__e">
                          {!isFading && (
                            <LaterMenuButton
                              thingId={thing.id}
                              thingName={thing.name}
                              onSnooze={snoozeItem}
                              onMenuOpenChange={(menuOpen) =>
                                setOpenMenuRowId(menuOpen ? thing.id : null)
                              }
                            />
                          )}
                          <Button
                            size="sm"
                            variant="secondary"
                            loading={Boolean(retryingIds[thing.id])}
                            disabled={isFading || Boolean(retryingIds[thing.id])}
                            onClick={() => void handleThingAction(thing)}
                          >
                            {actionLabelForThing(t, thing, leadRead)}
                          </Button>
                        </div>
                      </div>
                    )
                  })}
                  {hiddenWaitingCount > 0 && (
                    <button
                      type="button"
                      className="mk-ib-more"
                      onClick={() => setWaitingExpanded(true)}
                    >
                      <span>{t('marketplace:inbox.showMore', { count: hiddenWaitingCount })}</span>
                      <Icon icon={ArrowDown01Icon} size={14} />
                    </button>
                  )}
                </>
              )}
            </>
          ) : (
            <>
              {scopedComputerGroups.length === 0 && onlyHostId !== undefined && onlyComputer && (
                <div className="mk-ib-empty mk-ib-empty--compact">
                  <span className="mk-ib-empty__ic" aria-hidden="true">
                    <Icon icon={CheckmarkCircle02Icon} size={22} />
                  </span>
                  <b>{t('marketplace:inbox.emptyHostTitle', { host: onlyComputer.name })}</b>
                </div>
              )}
              {visibleComputerGroups.map((group, groupIndex) => {
                const comp = data.lookups.computerById.get(group.hostId)
                const groupKey = group.hostId ?? 'local'
                const defaultExpanded =
                  onlyHostId !== undefined || groupIndex < COMPUTERS_INITIAL_EXPANDED
                const expanded = expandedComputers[groupKey] ?? defaultExpanded

                return (
                  <div key={groupKey} className="mk-ib-pcg" data-fold={!expanded ? '' : undefined}>
                    <div className="mk-ib-pcg__h">
                      {comp ? (
                        <HostTile facts={comp} size="xs" />
                      ) : (
                        <span className="mk-ib-fallback-tile" aria-hidden="true" />
                      )}
                      <button
                        type="button"
                        className="mk-ib-pcg__toggle"
                        aria-expanded={expanded}
                        onClick={() =>
                          setExpandedComputers((prev) => ({
                            ...prev,
                            [groupKey]: !expanded,
                          }))
                        }
                      >
                        <b>
                          {group.hostName}
                          <small>
                            {t('marketplace:inbox.itemsCount', {
                              count: group.occurrences.length,
                            })}
                            {comp ? ` · ${computerSubtitle(comp)}` : ''}
                          </small>
                        </b>
                      </button>
                      {expanded ? (
                        <Button
                          size="sm"
                          variant="secondary"
                          onClick={() =>
                            setActiveModal({
                              kind: 'step-through',
                              request: {
                                title: group.hostName,
                                items: group.occurrences,
                              },
                            })
                          }
                        >
                          {t('marketplace:inbox.action.goThrough')}
                        </Button>
                      ) : (
                        <button
                          type="button"
                          className="mk-ib-pcg__chev"
                          aria-label={group.hostName}
                          onClick={() =>
                            setExpandedComputers((prev) => ({ ...prev, [groupKey]: true }))
                          }
                        >
                          <Icon icon={ArrowRight01Icon} size={14} />
                        </button>
                      )}
                    </div>

                    {expanded &&
                      group.occurrences.map((occ) => {
                        const read = readOfOccurrence(occ)
                        const { marker, note } = describeOccurrence(t, occ, read, data.lookups)
                        const occBusyId = `${occ.hostId ?? ''}|${occ.thingKey}`
                        const thingId =
                          data.activeThings.find((item) => item.thingKey === occ.thingKey)?.id ??
                          `${occ.thingKey}|${occ.category}`
                        const isBlocking =
                          occ.category === 'sign-in' || occ.category === 'not-installed'

                        return (
                          <div
                            key={occBusyId}
                            className="mk-ib-pcrow"
                            data-menu-open={openMenuRowId === occBusyId ? '' : undefined}
                          >
                            {tileForOccurrence(occ, read)}
                            <span className="mk-ib-pcrow__t">
                              <span>{occ.name}</span>
                              <small className={isBlocking ? 'mk-ib-warn' : undefined}>
                                {' '}
                                · {isBlocking ? marker : note || marker}
                              </small>
                            </span>
                            <span className="mk-ib-pcrow__e">
                              <LaterMenuButton
                                thingId={thingId}
                                thingName={occ.name}
                                onSnooze={snoozeItem}
                                onMenuOpenChange={(menuOpen) =>
                                  setOpenMenuRowId(menuOpen ? occBusyId : null)
                                }
                              />
                              <Button
                                size="sm"
                                variant="ghost"
                                loading={Boolean(retryingIds[occBusyId])}
                                disabled={Boolean(retryingIds[occBusyId])}
                                onClick={() => void handleOccurrenceAction(occ, occBusyId)}
                              >
                                {actionLabelForOccurrence(t, occ, read)}
                              </Button>
                            </span>
                          </div>
                        )
                      })}
                  </div>
                )
              })}

              {onlyHostId !== undefined && otherComputersThingCount > 0 && (
                <button
                  type="button"
                  className="mk-ib-more"
                  onClick={() => setOnlyHostId(undefined)}
                >
                  <span>
                    {t('marketplace:inbox.moreOnOthers', {
                      count: otherComputersThingCount,
                    })}
                  </span>
                  <Icon icon={ArrowRight01Icon} size={14} />
                </button>
              )}

              {onlyHostId === undefined && hiddenComputerGroups > 0 && (
                <button
                  type="button"
                  className="mk-ib-more"
                  onClick={() => setShowAllComputers(true)}
                >
                  <span>
                    {t('marketplace:inbox.moreComputers', { count: hiddenComputerGroups })}
                  </span>
                  <Icon icon={ArrowDown01Icon} size={14} />
                </button>
              )}
            </>
          )}

          {data.snoozedItems.length > 0 && (
            <div className="mk-ib-fold">
              <button
                type="button"
                className="mk-ib-dwrow"
                aria-expanded={snoozedOpen}
                onClick={() => setSnoozedOpen((prev) => !prev)}
              >
                <Icon icon={Clock01Icon} size={15} />
                <span>{t('marketplace:inbox.snoozed.heading')}</span>
                <span className="mk-ib-dwrow__n">{data.snoozedItems.length}</span>
                <span className="mk-ib-sp" />
                <span className="mk-ib-dwrow__chev" data-open={snoozedOpen ? '' : undefined}>
                  <Icon icon={ArrowRight01Icon} size={14} />
                </span>
              </button>
              {snoozedOpen && (
                <div className="mk-ib-fold__list">
                  {data.snoozedItems.map(({ thing, entry }) => {
                    const leadOcc = thing.occurrences[0]!
                    const leadRead = readOfOccurrence(leadOcc)
                    return (
                      <div key={thing.id} className="mk-ib-subrow">
                        {tileForOccurrence(leadOcc, leadRead)}
                        <div className="mk-ib-subrow__main">
                          <div className="mk-ib-subrow__t">{thing.name}</div>
                          <div className="mk-ib-subrow__s">
                            {formatSnoozeDue(entry, data.now, t, locale)}
                          </div>
                        </div>
                        <Button size="sm" variant="ghost" onClick={() => unsnoozeItem(thing.id)}>
                          {t('marketplace:inbox.snoozed.bringBack')}
                        </Button>
                      </div>
                    )
                  })}
                </div>
              )}
            </div>
          )}

          {handled.length > 0 && (
            <div className="mk-ib-fold">
              <button
                type="button"
                className="mk-ib-dwrow"
                aria-expanded={handledOpen}
                onClick={() => setHandledOpen((prev) => !prev)}
              >
                <Icon icon={CheckmarkCircle02Icon} size={15} />
                <span>{t('marketplace:inbox.handled.heading')}</span>
                <span className="mk-ib-dwrow__n">{handled.length}</span>
                <span className="mk-ib-sp" />
                <span className="mk-ib-dwrow__chev" data-open={handledOpen ? '' : undefined}>
                  <Icon icon={ArrowRight01Icon} size={14} />
                </span>
              </button>
              {handledOpen && (
                <div className="mk-ib-fold__list">
                  {handled.map((entry) => (
                    <div key={`${entry.id}|${entry.handledAt}`} className="mk-ib-subrow">
                      <span className="mk-ib-handled-ic" aria-hidden="true">
                        <Icon icon={CheckmarkCircle02Icon} size={15} />
                      </span>
                      <div className="mk-ib-subrow__main">
                        <div className="mk-ib-subrow__t">
                          {entry.name}
                          {entry.hostCount > 1 ? (
                            <small>
                              {' '}
                              ·{' '}
                              {t('marketplace:inbox.computersCount', {
                                count: entry.hostCount,
                              })}
                            </small>
                          ) : entry.hostName && multiComputer ? (
                            <small> · {entry.hostName}</small>
                          ) : null}
                        </div>
                        <div className="mk-ib-subrow__s">
                          {t(`marketplace:inbox.filter.${entry.category}`)} ·{' '}
                          {mediumAgo(entry.handledAt)}
                        </div>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>

        {footerText && (
          <div className="mk-ib-foot">
            <Icon icon={InformationCircleIcon} size={14} />
            <span>{footerText}</span>
          </div>
        )}
      </motion.aside>

      {/* Fixing modals open over the inbox drawer via Kettu's Top Layer dialogs. */}
      <InboxStepThroughDialog
        request={open && activeModal?.kind === 'step-through' ? activeModal.request : null}
        activeOccurrenceIds={activeOccurrenceIds}
        lookups={data.lookups}
        onClose={() => setActiveModal(null)}
      />

      {open && activeModal?.kind === 'mcp-tools' && (
        <HostScopeContext.Provider value={scopeOfHost(activeModal.hostId)}>
          <McpToolChangesDialog
            server={activeModal.server}
            changes={
              scopeOfHost(activeModal.hostId).useMarketplaceStore.getState().mcpToolChanges[
                activeModal.server.id
              ] ?? null
            }
            open
            onOpenChange={(nextOpen) => {
              if (!nextOpen) setActiveModal(null)
            }}
          />
        </HostScopeContext.Provider>
      )}

      {open && activeModal?.kind === 'plugin-update' && (
        <HostScopeContext.Provider value={scopeOfHost(activeModal.hostId)}>
          <PluginUpdateDialog
            plugin={activeModal.plugin}
            open
            onOpenChange={(nextOpen) => {
              if (!nextOpen) setActiveModal(null)
            }}
          />
        </HostScopeContext.Provider>
      )}

      {open && activeModal?.kind === 'workflow-review' && (
        <HostScopeContext.Provider value={scopeOfHost(activeModal.hostId)}>
          <WorkflowUpdateReviewDialog
            inspected={activeModal.inspected}
            open
            onOpenChange={(nextOpen) => {
              if (!nextOpen) setActiveModal(null)
            }}
          />
        </HostScopeContext.Provider>
      )}

      {open && activeModal?.kind === 'terminal-drift' && (
        <HostScopeContext.Provider value={scopeOfHost(activeModal.hostId)}>
          <DriftDialog row={activeModal.row} close={() => setActiveModal(null)} />
        </HostScopeContext.Provider>
      )}
    </div>
  )
}
