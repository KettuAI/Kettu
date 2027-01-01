import {
  Alert02Icon,
  AlertCircleIcon,
  Chatting01Icon,
  Clock01Icon,
} from '@hugeicons/core-free-icons'
import type { ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { isScheduledOnlyBackground } from '@shared/agent-host'
import type { KnownExpiry } from '@shared/prompt-cache'
import { BackgroundDots, TurnDots } from '@renderer/features/session/turn-dots'
import { Glyph } from '@renderer/features/shell/glyph'
import { resetDay, resetTime, scheduledTime } from '@renderer/lib/format'
import { useToday } from '@renderer/lib/use-now'
import { agentName, useAgentsStore } from '@renderer/stores/agents'
import { cn } from '@renderer/lib/utils'
import { CacheRing } from './cache-status'
import type { FolderStatus } from './folder-status'
import {
  backgroundText,
  hasNamedBackground,
  sideStatusLabel,
  type RowStatus,
  type SideStatusOrigin,
} from './row-status'

/**
 * One status per row, by priority: waiting for you, error, running (the turn's nine dots),
 * interrupted by restart, running on in the background, starting, prompt cache expiring, unread
 * (App Shell's blue dot). Its 16 px slot stays when there is none, so a status appearing never
 * moves the title.
 */
export function SessionIndicator({
  status,
  expiring,
  label,
  collapseEmpty = false,
  className,
}: {
  status: RowStatus
  /** The session's prompt cache, in its last minutes. */
  expiring: KnownExpiry | null
  /** Custom aria-label and hover title, used for aggregated folder status. */
  label?: string
  /** 为真且无状态图标时直接折叠占位槽，避免行尾远端胶囊或目录标签右侧出现 24px 错位留白。 */
  collapseEmpty?: boolean
  className?: string
}) {
  const { t } = useTranslation('sidebar')
  const today = useToday()
  const wait = status.limitWait
  const nextAgent = useAgentsStore(() =>
    wait?.continuesBy && wait.continuesBy !== wait.agentId
      ? agentName(wait.continuesBy, wait.hostId)
      : null,
  )

  let mark = null
  let shownKind: SideStatusOrigin | null = null
  const sideLabel =
    status.sideOrigin !== undefined
      ? (label ?? sideStatusLabel(t, status.sideOrigin, status.waiting))
      : undefined

  if (status.waiting > 0) {
    shownKind = 'waiting'
    const text =
      (status.sideOrigin === 'waiting' ? sideLabel : undefined) ??
      label ??
      t('indicator.waiting', { count: status.waiting })
    mark = (
      <span
        role="img"
        data-kettu-slot="status-dot"
        data-status="waiting"
        aria-label={text}
        title={status.sideOrigin === 'waiting' ? text : label}
        className="size-[calc(var(--status-dot-size)+2px)] rounded-(--status-dot-radius) bg-(--status-dot-waiting) shadow-[0_0_0_var(--status-dot-halo)_var(--attention-halo)]"
      />
    )
  } else if (status.failed) {
    const text = label ?? t('indicator.error')
    mark = (
      <span role="img" aria-label={text} title={label} className="grid text-danger">
        <Glyph icon={Alert02Icon} size={14} />
      </span>
    )
  } else if (status.running) {
    shownKind = 'running'
    const text =
      (status.sideOrigin === 'running' ? sideLabel : undefined) ?? label ?? t('indicator.running')
    mark = (
      <span
        role="img"
        aria-label={text}
        title={status.sideOrigin === 'running' ? text : label}
        className="grid"
      >
        <TurnDots phase="working" />
      </span>
    )
  } else if (status.interrupted) {
    const text = label ?? t('indicator.interrupted')
    mark = (
      <span role="img" aria-label={text} title={text} className="grid text-warning">
        <Glyph icon={AlertCircleIcon} size={14} />
      </span>
    )
  } else if (status.background) {
    if (isScheduledOnlyBackground(status.background)) {
      const work = backgroundText(t, status.background)
      const nextAt = status.background.nextScheduledAt
      const text =
        label ??
        (nextAt !== undefined
          ? t('indicator.scheduledNext', { work, time: scheduledTime(nextAt, today) })
          : t('indicator.scheduled', { work }))
      mark = (
        <span
          role="img"
          aria-label={text}
          title={text}
          data-status="scheduled"
          className="grid text-secondary"
        >
          <Glyph icon={Clock01Icon} size={13} />
        </span>
      )
    } else {
      const text =
        label ??
        (hasNamedBackground(status.background)
          ? t('indicator.background', { work: backgroundText(t, status.background) })
          : t('indicator.backgroundUnnamed'))
      mark = (
        <span role="img" aria-label={text} title={text} className="grid">
          <BackgroundDots />
        </span>
      )
    }
  } else if (status.starting) {
    shownKind = 'starting'
    const text =
      (status.sideOrigin === 'starting' ? sideLabel : undefined) ?? label ?? t('indicator.starting')
    mark = (
      <span
        role="img"
        aria-label={text}
        title={status.sideOrigin === 'starting' ? text : label}
        className="grid"
      >
        <TurnDots phase="thinking" />
      </span>
    )
  } else if (wait) {
    const { continuesAt } = wait
    const time = continuesAt !== null ? resetTime(continuesAt, today) : null
    const text =
      label ??
      (time
        ? nextAgent
          ? t('indicator.limitWaitBy', { time, agent: nextAgent })
          : t('indicator.limitWait', { time })
        : t('indicator.limitStopped'))
    return (
      <span
        data-status={time ? 'limit-wait' : 'limit-stopped'}
        aria-label={text}
        title={text}
        className={cn(
          'ml-auto shrink-0 text-[calc(11.5px*var(--type-scale-caption)*var(--ui-scale))] font-normal text-tertiary tabular transition-opacity duration-(--duration-fast)',
          className,
        )}
      >
        {continuesAt !== null ? resetDay(continuesAt, today) : t('indicator.limitStoppedShort')}
      </span>
    )
  } else if (expiring) {
    mark = <CacheRing cache={expiring} />
  } else if (status.unread) {
    shownKind = 'unread'
    const text =
      (status.sideOrigin === 'unread' ? sideLabel : undefined) ?? label ?? t('indicator.unread')
    mark = (
      <span
        role="img"
        data-kettu-slot="status-dot"
        data-status="unread"
        aria-label={text}
        title={status.sideOrigin === 'unread' ? text : label}
        className="size-(--status-dot-size) rounded-(--status-dot-radius) bg-(--status-dot-unread)"
      />
    )
  }

  if (mark === null && collapseEmpty) return null

  const showSideSource =
    mark !== null && status.sideOrigin !== undefined && status.sideOrigin === shownKind

  if (showSideSource && sideLabel) {
    return (
      <span
        data-side-status-origin={status.sideOrigin}
        title={sideLabel}
        className={cn(
          'ml-auto inline-flex shrink-0 items-center gap-0.5 transition-opacity duration-(--duration-fast)',
          className,
        )}
      >
        <span
          aria-hidden
          data-side-chat-source=""
          className="kettu-side-status-source grid size-3.5 shrink-0 place-items-center"
        >
          <Glyph icon={Chatting01Icon} size={11} />
        </span>
        <span className="grid size-4 shrink-0 place-items-center">{mark}</span>
      </span>
    )
  }

  return (
    <span
      data-empty={mark === null ? '' : undefined}
      className={cn(
        'ml-auto grid size-4 shrink-0 place-items-center transition-opacity duration-(--duration-fast)',
        className,
      )}
    >
      {mark}
    </span>
  )
}

/**
 * Aggregated trailing indicator for a collapsed project folder: prioritizes the nine-dot running
 * effect whenever any session, sub-agent, or workflow task inside is running, starting, or running
 * in the background, and renders the waiting-approval dot beside it when both are active.
 */
export function CollapsedFolderIndicator({
  folder,
  label,
  collapseEmpty = false,
  className,
}: {
  folder: FolderStatus
  label?: string
  collapseEmpty?: boolean
  className?: string
}) {
  const { t } = useTranslation('sidebar')

  if (folder.hasWaiting && folder.hasRunning) {
    const text = label ?? t('indicator.waiting', { count: folder.counts.waiting })
    const dots = folder.row.running ? (
      <TurnDots phase="working" />
    ) : folder.counts.starting > 0 ? (
      <TurnDots phase="thinking" />
    ) : (
      <BackgroundDots />
    )
    return (
      <span
        role="img"
        aria-label={text}
        title={label}
        className={cn(
          'ml-auto inline-flex shrink-0 items-center gap-1.5 transition-opacity duration-(--duration-fast)',
          className,
        )}
      >
        <span
          aria-hidden
          data-kettu-slot="status-dot"
          data-status="waiting"
          className="size-[calc(var(--status-dot-size)+2px)] rounded-(--status-dot-radius) bg-(--status-dot-waiting) shadow-[0_0_0_var(--status-dot-halo)_var(--attention-halo)]"
        />
        <span aria-hidden className="grid size-4 shrink-0 place-items-center">
          {dots}
        </span>
      </span>
    )
  }

  return (
    <SessionIndicator
      status={folder.row}
      expiring={null}
      label={label}
      collapseEmpty={collapseEmpty}
      className={className}
    />
  )
}

/**
 * What a row shows after its caret. On plain rows this fades out under the hover tools through a
 * static mask; on badged rows its end slot swaps on hover so badges clear the tools
 * (styles/affect.css).
 */
export function RowBody({ children, botLogo = false }: { children: ReactNode; botLogo?: boolean }) {
  return (
    <span
      data-bot-logo={botLogo ? '' : undefined}
      className="kettu-row-body flex min-w-0 flex-1 items-center gap-2 self-stretch"
    >
      {children}
    </span>
  )
}

/**
 * The end of a row: its host and status. A project's row keeps the room of its tools here, so they
 * show in its place without moving what comes before.
 */
export function RowEnd({ children, empty = false }: { children: ReactNode; empty?: boolean }) {
  return (
    <span
      data-empty={empty ? '' : undefined}
      className="kettu-row-end ml-auto flex shrink-0 items-center justify-end gap-1.5 transition-opacity duration-(--duration-fast)"
    >
      {children}
    </span>
  )
}
