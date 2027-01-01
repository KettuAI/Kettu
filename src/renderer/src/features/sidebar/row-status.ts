import type { TFunction } from 'i18next'
import {
  isActivelyRunning,
  isWaitingBackground,
  showsFailure,
  type SessionSummary,
  type StillRunning,
} from '@shared/agent-host'
import { isQuotaLimitLastTurn } from '@shared/at-limit'
import type { AgentId } from '@shared/thread'
import type { BotOpenWork } from '@shared/bot-open-work'
import type { KnownExpiry } from '@shared/prompt-cache'
import { useClock } from '@renderer/lib/use-now'
import { hostOfSession, type SessionNode } from '@renderer/stores/sessions'

/** What runs on after a turn: background commands, monitors, workflows, schedules, sub-agents, or unnamed tasks. */
export type Background = Pick<
  StillRunning,
  'commands' | 'subagents' | 'monitors' | 'workflows' | 'scheduled' | 'nextScheduledAt' | 'unnamed'
>

/** Whether `background` has named commands, monitors, schedules, or sub-agents to enumerate. */
export function hasNamedBackground(background: Background): boolean {
  return (
    background.commands +
      background.subagents +
      (background.monitors ?? 0) +
      (background.workflows ?? 0) +
      (background.scheduled ?? 0) >
    0
  )
}

/** Which displayed status originated from a side chat of the session. */
export type SideStatusOrigin = 'waiting' | 'running' | 'starting' | 'unread'

/** What a row's status slot can show. */
export interface RowStatus {
  /** Permission requests waiting for an answer, and a folder's question as one. */
  waiting: number
  failed: boolean
  running: boolean
  /** True when the session (or a rolled-up child) was interrupted while running by a restart/crash. */
  interrupted: boolean
  /** What runs on after the turn ended, null when nothing does. */
  background: Background | null
  /** Quota-exhausted wait/stop state on an idle session. */
  limitWait?: {
    continuesAt: number | null
    continuesBy?: AgentId
    agentId: AgentId
    hostId: string | null
  } | null
  starting: boolean
  unread: boolean
  /** Present when the highest-priority displayed indicator originates from a side chat. */
  sideOrigin?: SideStatusOrigin
}

/** When the quota is back whose end stopped the session; null when none did, or none tells. */
function quotaBackAt({ lastTurn }: SessionSummary): number | null {
  if (!isQuotaLimitLastTurn(lastTurn)) return null
  return lastTurn.limit?.resetsAt ?? lastTurn.retryAt ?? null
}

/** Draws a row again once a quota that its status tells of is back, which only the time says. */
export function useQuotaBack(node: SessionNode | undefined): void {
  useClock((now) => {
    const nodes = node ? [node, ...node.children] : []
    return nodes.filter(({ summary }) => (quotaBackAt(summary) ?? Infinity) <= now).length
  })
}

function limitWaitOf(summary: SessionSummary): NonNullable<RowStatus['limitWait']> | null {
  if (summary.status !== 'ready' && summary.status !== 'closed') return null
  const turn = summary.lastTurn
  if (!isQuotaLimitLastTurn(turn)) return null
  if (turn.continuesAt === undefined) return null
  const continuesAt =
    typeof turn.continuesAt === 'number' && Number.isFinite(turn.continuesAt)
      ? turn.continuesAt
      : null
  // A session that stays stopped is told apart only while its quota is still used up.
  if (continuesAt === null && (quotaBackAt(summary) ?? Infinity) <= Date.now()) return null
  return {
    continuesAt,
    ...(turn.continuesBy ? { continuesBy: turn.continuesBy } : {}),
    agentId: summary.agentId,
    hostId: hostOfSession(summary),
  }
}

const failed = (node: SessionNode): boolean => showsFailure(node.summary)

const interrupted = (node: SessionNode): boolean => Boolean(node.summary.interrupted)

/** What these run on together, null when nothing. */
export function joinBackground(
  items: readonly (Background | null | undefined)[],
): Background | null {
  let commands = 0
  let subagents = 0
  let monitors = 0
  let workflows = 0
  let scheduled = 0
  let nextScheduledAt: number | undefined
  let unnamed = false
  for (const item of items) {
    commands += item?.commands ?? 0
    subagents += item?.subagents ?? 0
    monitors += item?.monitors ?? 0
    workflows += item?.workflows ?? 0
    scheduled += item?.scheduled ?? 0
    if (
      typeof item?.nextScheduledAt === 'number' &&
      Number.isFinite(item.nextScheduledAt) &&
      (nextScheduledAt === undefined || item.nextScheduledAt < nextScheduledAt)
    ) {
      nextScheduledAt = item.nextScheduledAt
    }
    if (item?.unnamed) unnamed = true
  }
  if (commands + subagents + monitors + workflows + scheduled > 0) {
    return {
      commands,
      subagents,
      ...(monitors > 0 ? { monitors } : {}),
      ...(workflows > 0 ? { workflows } : {}),
      ...(scheduled > 0 ? { scheduled } : {}),
      ...(scheduled > 0 && nextScheduledAt !== undefined ? { nextScheduledAt } : {}),
    }
  }
  return unnamed ? { commands: 0, subagents: 0, unnamed: true } : null
}

const sumBackground = (nodes: readonly SessionNode[]): Background | null =>
  joinBackground(nodes.map((node) => node.summary.stillRunning))

interface SideStatusStats {
  waiting: number
  running: boolean
  starting: boolean
  unread: boolean
}

function sideWaitingCount(side: SessionSummary): number {
  if (side.permissionCount > 0) return side.permissionCount
  return side.status === 'awaiting_permission' ||
    side.attention === 'permission' ||
    Boolean(side.folderAsk)
    ? 1
    : 0
}

function collectSideStats(node: SessionNode, rolledUp: boolean): SideStatusStats {
  let waiting = 0
  let running = false
  let starting = false
  let unread = false

  const visit = (sides: readonly SessionSummary[] | undefined) => {
    if (!sides || sides.length === 0) return
    for (const side of sides) {
      if (side.archivedAt != null) continue
      waiting += sideWaitingCount(side)
      if (isActivelyRunning(side)) running = true
      if (side.status === 'starting') starting = true
      if (side.attention === 'unread' && !showsFailure(side)) unread = true
    }
  }

  visit(node.sides)
  if (rolledUp) {
    for (const child of node.children) {
      if (child.summary.archivedAt != null) continue
      visit(child.sides)
    }
  }
  return { waiting, running, starting, unread }
}

function mergeSideStatus(base: RowStatus, side: SideStatusStats): RowStatus {
  if (side.waiting === 0 && !side.running && !side.starting && !side.unread) return base
  const waiting = base.waiting + side.waiting
  const running = base.running || side.running
  const starting = base.starting || side.starting
  const unread = base.unread || side.unread

  let sideOrigin: SideStatusOrigin | undefined
  if (waiting > 0) {
    if (side.waiting > 0) sideOrigin = 'waiting'
  } else if (base.failed) {
    sideOrigin = undefined
  } else if (running) {
    if (!base.running && side.running) sideOrigin = 'running'
  } else if (base.interrupted || base.background !== null) {
    sideOrigin = undefined
  } else if (starting) {
    if (!base.starting && side.starting) sideOrigin = 'starting'
  } else if (base.limitWait) {
    sideOrigin = undefined
  } else if (unread && !base.unread && side.unread) {
    sideOrigin = 'unread'
  }

  return {
    ...base,
    waiting,
    running,
    starting,
    unread,
    ...(sideOrigin ? { sideOrigin } : {}),
  }
}

/**
 * A row's status: its own, with its sub-agents' waits and runs; with `rolledUp`, as a collapsed
 * parent shows it, the loudest of it and its sub-sessions. Also merges active/waiting/unread
 * status from the session's side chats, noting `sideOrigin` when the displayed status comes from
 * a side chat.
 */
export function rowStatus(node: SessionNode, rolledUp: boolean): RowStatus {
  const own: RowStatus = {
    waiting: node.own.permissionCount || (node.summary.folderAsk ? 1 : 0),
    failed: failed(node),
    running: node.own.running,
    interrupted: interrupted(node),
    background: sumBackground([node]),
    limitWait: limitWaitOf(node.summary),
    starting: node.summary.status === 'starting',
    unread: node.summary.attention === 'unread',
  }
  const base: RowStatus =
    !rolledUp || node.children.length === 0
      ? own
      : {
          waiting:
            node.permissionCount ||
            own.waiting ||
            (node.children.some((c) => c.summary.folderAsk) ? 1 : 0),
          failed: own.failed || node.children.some(failed),
          running: node.running,
          interrupted: own.interrupted || node.children.some(interrupted),
          background: sumBackground([node, ...node.children]),
          limitWait:
            own.limitWait ??
            node.children
              .map((child) => limitWaitOf(child.summary))
              .find((wait) => wait !== null) ??
            null,
          starting: own.starting,
          unread: own.unread || node.children.some((child) => child.summary.attention === 'unread'),
        }
  return mergeSideStatus(base, collectSideStats(node, rolledUp))
}

/** Localized tooltip/aria label describing a status originating from a side chat. */
export function sideStatusLabel(
  t: TFunction<'sidebar'>,
  origin: SideStatusOrigin,
  waitingCount: number,
): string {
  switch (origin) {
    case 'waiting':
      return t('indicator.sideWaiting', { count: Math.max(1, waitingCount) })
    case 'running':
      return t('indicator.sideRunning')
    case 'starting':
      return t('indicator.sideStarting')
    case 'unread':
      return t('indicator.sideUnread')
  }
}

/** What a Bot's session runs on with between turns, the work and reports owed to it included. */
export function pendingBackground(summary: SessionSummary | undefined): Background | null {
  if (!summary) return null
  const owed =
    summary.workPending === true ||
    (summary.stillRunning === undefined && isWaitingBackground(summary))
  return joinBackground([
    summary.stillRunning,
    owed ? { commands: 0, subagents: 0, unnamed: true } : null,
  ])
}

/** The status of a Bot's chat, by the same marks as a session's; none while its computer is away. */
export function botChatStatus(
  summary: SessionSummary | undefined,
  chat: {
    waiting: boolean
    /** Requests of its sub-agents, which wait on this row too. */
    agentsWaiting: number
    working: boolean
    unread: boolean
    away: boolean
  },
): RowStatus {
  const live = chat.away ? undefined : summary
  const own = chat.waiting ? Math.max(1, live?.permissionCount ?? 0) : 0
  return {
    waiting: chat.away ? 0 : own + chat.agentsWaiting,
    failed: live !== undefined && showsFailure(live),
    running: !chat.away && (chat.working || (live !== undefined && isActivelyRunning(live))),
    interrupted: Boolean(live?.interrupted),
    background: pendingBackground(live),
    starting: live?.status === 'starting',
    unread: chat.unread,
  }
}

/** The status of a Bot's work session in the Bot's own list. */
export function botWorkStatus({ summary, state }: BotOpenWork): RowStatus {
  return {
    waiting: state === 'waiting' ? Math.max(1, summary.directPermissionCount ?? 0) : 0,
    failed: showsFailure(summary),
    running: state === 'running' && !summary.interrupted,
    interrupted: Boolean(summary.interrupted),
    background:
      state === 'background'
        ? (pendingBackground(summary) ?? { commands: 0, subagents: 0, unnamed: true })
        : null,
    starting: false,
    unread: false,
  }
}

/** Whether `SessionIndicator` renders a visible status mark for this row state. */
export function hasSessionIndicator(status: RowStatus, expiring: KnownExpiry | null): boolean {
  return (
    status.waiting > 0 ||
    status.failed ||
    status.running ||
    status.interrupted ||
    Boolean(status.background) ||
    Boolean(status.limitWait) ||
    status.starting ||
    Boolean(expiring) ||
    status.unread
  )
}

/** What runs on, in words: "2 sub-agents, 1 command". */
export function backgroundText(
  t: TFunction<'sidebar'>,
  { commands, subagents, monitors = 0, workflows = 0, scheduled = 0 }: Background,
) {
  if (monitors === 0 && workflows === 0 && scheduled === 0) {
    const agents = t('stillRunning.subagents', { count: subagents })
    const shell = t('stillRunning.commands', { count: commands })
    if (commands === 0) return agents
    if (subagents === 0) return shell
    return t('stillRunning.both', { subagents: agents, commands: shell })
  }
  const parts: string[] = []
  if (subagents > 0) parts.push(t('stillRunning.subagents', { count: subagents }))
  if (commands > 0) parts.push(t('stillRunning.commands', { count: commands }))
  if (workflows > 0) parts.push(t('stillRunning.workflows', { count: workflows }))
  if (monitors > 0) parts.push(t('stillRunning.monitors', { count: monitors }))
  if (scheduled > 0) parts.push(t('stillRunning.scheduled', { count: scheduled }))
  return parts.join(t('stillRunning.listSeparator'))
}
