// Groups non-blocking agentInbox messages, due reminders, and pending Bot deliveries into
// one row per sender (session, Bot, routine, or workflow task), newest first.
// Uses a single shared memoized projection across all subscribers (Activity Bar, Sidebar,
// Inbox list, Inbox page) so 300+ messages are computed once per store change without
// periodic `useNow` thrashing.

import { useEffect, useMemo, useState } from 'react'
import {
  agentInboxSenderKey,
  isArchivedInboxItem,
  sameAgentInboxSender,
  type AgentInboxItem,
  type AgentInboxSender,
} from '@shared/agent-inbox'
import { isBotDeliveryPendingDecision } from '@shared/bot-delivery'
import type { BotRequest, BotView } from '@shared/bots'
import { agentInboxHostKey, isAgentInboxDeferred } from '@shared/home-inbox'
import type { RoutineView } from '@shared/routines'
import { rawSessionId } from '@shared/session-keys'
import type { SessionReminder } from '@shared/session-reminders'
import type { AgentId } from '@shared/thread'
import type { TaskSummary } from '@shared/workflow'
import type { SessionSummary } from '@shared/agent-host'
import { basename } from '@renderer/lib/format'
import {
  botHost,
  botKey,
  rawBotId,
  rawRoutineId,
  routineKey,
  sessionHost,
  sessionKeyForHost,
} from '@renderer/lib/host'
import { hostOfPath, hostPath } from '@renderer/lib/host-paths'
import { useAgentInboxStore } from '@renderer/stores/agent-inbox'
import { useBotsStore } from '@renderer/stores/bots'
import { useRemindersStore } from '@renderer/stores/reminders'
import { useRoutinesStore } from '@renderer/stores/routines'
import { sessionTitle, useSessionsStore } from '@renderer/stores/sessions'
import { useTasksStore } from '@renderer/stores/tasks'

export interface InboxSenderRow {
  /** Stable key across hosts: `<hostKey>:<kind>:<rawId>`. */
  key: string
  hostId: string | null
  sender: AgentInboxSender
  /** Display name of the sender (session title, Bot name, routine name, or task title). */
  name: string
  /** Secondary context (project name, "routine", etc.) without computer name. */
  placeLabel: string | null
  /** Agent mark to draw when not a Bot. */
  agentId: AgentId | null
  /** Qualified Bot id in `useBotsStore` when `sender.kind === 'bot'`. */
  botKeyId: string | null
  /** Live Bot view when available. */
  bot: BotView | null
  /** Qualified session id for the latest message's session. */
  sessionId: string | null
  /** Live session summary for the latest message's session. */
  session: SessionSummary | null
  /** Routine view when `sender.kind === 'routine'`. */
  routine: RoutineView | null
  /** Task summary when `sender.kind === 'task'`. */
  task: TaskSummary | null
  /** Newest message from this sender (null only for a synthetic reminder or Bot delivery row). */
  latest: AgentInboxItem | null
  /** Older messages from this sender, newest first. */
  earlier: AgentInboxItem[]
  /** All message ids belonging to this sender (for mark read/unread or fallback remove). */
  itemIds: string[]
  /** Active due reminder attached to this sender's session, if any. */
  dueReminder: SessionReminder | null
  /** Pending Bot worktree deliveries waiting for decision on this Bot, if any. */
  pendingDeliveries: BotRequest[]
  /** Timestamp driving sort order and row clock. */
  latestAt: number
  /** Preview headline text (latest message title or reminder/delivery summary). */
  headline: string
  /** Unfinished hand-off (open hand_off, due reminder, or pending Bot worktree delivery). */
  hasHandOff: boolean
  /** Unread blue-dot state (suppressed when muted). */
  isUnread: boolean
  /** True when the latest message is an unread failure (renders preview line in danger ink). */
  isUnreadFailure: boolean
  /** Whether this sender is muted on its host. */
  isMuted: boolean
  /** Whether the host supports inbox v2 (mute & removeSender). */
  supportsSenderControls: boolean
}

export interface InboxBadgeState {
  /** Unfinished non-muted hand-offs (orange numeric badge). */
  handOffs: number
  /** Unread non-muted senders without a hand-off (blue dot when `handOffs === 0`). */
  unread: number
}

export interface InboxAnswerLabels {
  done: string
  approved: string
  declined: string
}

/**
 * Returns the user-authored reply summary for a settled inbox item, or `null` when the item
 * was archived or auto-settled (`answer === 'archive'`) rather than answered by the user.
 */
export function userReplyTextOfItem(
  item: AgentInboxItem | null | undefined,
  labels: InboxAnswerLabels,
): string | null {
  const done = item?.done
  if (!done) return null
  const answer = done.answer
  if (answer === 'archive') return null
  if (answer === 'approve') {
    return item.renderKind === 'approval' ? labels.approved : labels.done
  }
  if (answer === 'decline') {
    return labels.declined
  }
  if (typeof answer === 'object' && answer !== null) {
    const text = answer.text?.trim()
    if (text) return text
    const optionId = answer.option?.trim()
    if (optionId) {
      const matched = item.options?.find((opt) => opt.id === optionId)?.title?.trim()
      return matched || optionId
    }
  }
  return null
}

/** Host-scoped sender key for renderer-side Inbox state (`<hostKey>:<kind>:<rawId>`). */
export function inboxSenderHostKey(hostId: string | null, sender: AgentInboxSender): string {
  return `${agentInboxHostKey(hostId)}:${agentInboxSenderKey(sender)}`
}

/** Resolves the raw host-local sender identity of an `AgentInboxItem`. */
export function resolveItemSender(item: AgentInboxItem): AgentInboxSender {
  if (item.sender) return item.sender
  if (item.botId) return { kind: 'bot', id: rawBotId(item.botId) }
  if (item.routineId) return { kind: 'routine', id: rawRoutineId(item.routineId) }
  if (item.taskId) return { kind: 'task', id: item.taskId }
  return { kind: 'session', id: rawSessionId(item.sessionId) }
}

function isMutedSender(
  mutedByHost: Readonly<Record<string, AgentInboxSender[]>> | undefined,
  hostId: string | null,
  sender: AgentInboxSender,
): boolean {
  const list = mutedByHost?.[agentInboxHostKey(hostId)]
  if (!list || list.length === 0) return false
  return list.some((entry) => sameAgentInboxSender(entry, sender))
}

function isItemVisibleInInbox(
  item: AgentInboxItem,
  sessionsById: Readonly<Record<string, SessionSummary>>,
  tasksById: Readonly<Record<string, TaskSummary>>,
): boolean {
  // Only genuinely archived items stay hidden; "Handled in session" / "Superseded" remain visible.
  if (isArchivedInboxItem(item)) return false
  const session = sessionsById[item.sessionId]
  if (session?.archivedAt != null) return false
  const taskId = item.taskId ?? session?.task?.taskId
  if (taskId && tasksById[taskId]?.archivedAt != null) return false
  return true
}

function projectPlaceOf(
  projectPath: string | undefined,
  scratch: boolean | undefined,
): string | null {
  if (scratch || !projectPath) return null
  const name = basename(hostPath(projectPath))
  return name || null
}

export interface BuildInboxSendersInput {
  byId: Readonly<Record<string, AgentInboxItem>>
  hosts: Readonly<Record<string, string | null>>
  mutedByHost?: Readonly<Record<string, AgentInboxSender[]>>
  supportsV2ByHost?: Readonly<Record<string, boolean>>
  sessionsById: Readonly<Record<string, SessionSummary>>
  botsById: Readonly<Record<string, BotView>>
  botRequestsById: Readonly<Record<string, BotRequest>>
  routinesById: Readonly<Record<string, RoutineView>>
  tasksById: Readonly<Record<string, TaskSummary>>
  remindersById: Readonly<Record<string, SessionReminder>>
  now: number
}

/** Pure projection from stores to sorted sender rows + badge counts. */
export function buildInboxSenders(input: BuildInboxSendersInput): {
  senders: InboxSenderRow[]
  badge: InboxBadgeState
} {
  const {
    byId,
    hosts,
    mutedByHost,
    supportsV2ByHost,
    sessionsById,
    botsById,
    botRequestsById,
    routinesById,
    tasksById,
    remindersById,
    now,
  } = input

  // 1. Bucket all visible agentInbox messages by host-scoped sender key.
  const buckets = new Map<
    string,
    { hostId: string | null; sender: AgentInboxSender; items: AgentInboxItem[] }
  >()
  for (const item of Object.values(byId)) {
    if (!isItemVisibleInInbox(item, sessionsById, tasksById)) continue
    const hostId = hosts[item.id] ?? null
    const sender = resolveItemSender(item)
    const key = inboxSenderHostKey(hostId, sender)
    let bucket = buckets.get(key)
    if (!bucket) {
      bucket = { hostId, sender, items: [] }
      buckets.set(key, bucket)
    }
    bucket.items.push(item)
  }

  // 2. Collect due reminders (they count as hand-offs until replied/done/snoozed).
  const dueReminderBySenderKey = new Map<string, SessionReminder>()
  for (const reminder of Object.values(remindersById)) {
    if (reminder.status !== 'due') continue
    const session = sessionsById[reminder.sessionId]
    if (session?.archivedAt != null) continue
    const hostId = session ? hostOfPath(session.projectPath) : sessionHost(reminder.sessionId)
    const sender: AgentInboxSender = { kind: 'session', id: rawSessionId(reminder.sessionId) }
    const key = inboxSenderHostKey(hostId, sender)
    dueReminderBySenderKey.set(key, reminder)
    if (!buckets.has(key)) {
      buckets.set(key, { hostId, sender, items: [] })
    }
  }

  // 3. Collect pending Bot worktree deliveries (count as hand-offs on the Bot's sender row).
  const pendingDeliveriesByBotKey = new Map<string, BotRequest[]>()
  for (const req of Object.values(botRequestsById)) {
    if (req.archivedAt !== null || !isBotDeliveryPendingDecision(req.delivery)) continue
    const bot = botsById[req.botId]
    if (!bot) continue
    const hostId = botHost(req.botId) ?? req.targetHostId ?? null
    const sender: AgentInboxSender = { kind: 'bot', id: rawBotId(bot.id) }
    const key = inboxSenderHostKey(hostId, sender)
    const list = pendingDeliveriesByBotKey.get(key) ?? []
    list.push(req)
    pendingDeliveriesByBotKey.set(key, list)
    if (!buckets.has(key)) {
      buckets.set(key, { hostId, sender, items: [] })
    }
  }

  const senders: InboxSenderRow[] = []
  let handOffs = 0
  let unread = 0

  for (const [key, bucket] of buckets) {
    const { hostId, sender, items } = bucket
    items.sort(
      (a, b) => b.createdAt - a.createdAt || b.updatedAt - a.updatedAt || b.id.localeCompare(a.id),
    )
    const latest = items[0] ?? null
    const earlier = items.slice(1)
    const dueReminder = dueReminderBySenderKey.get(key) ?? null
    const pendingDeliveries = pendingDeliveriesByBotKey.get(key) ?? []

    const sessionId =
      latest?.sessionId ??
      dueReminder?.sessionId ??
      (sender.kind === 'session' ? sessionKeyForHost(sender.id, hostId) : null)
    const session = sessionId ? (sessionsById[sessionId] ?? null) : null
    const qualifiedBotId = hostId ? botKey(hostId, sender.id) : sender.id
    const botKeyId =
      sender.kind === 'bot'
        ? latest?.botId && botsById[latest.botId]
          ? latest.botId
          : qualifiedBotId
        : null
    const bot = botKeyId ? (botsById[botKeyId] ?? botsById[sender.id] ?? null) : null
    const routineKeyId = sender.kind === 'routine' ? routineKey(hostId, sender.id) : null
    const routine = routineKeyId
      ? (routinesById[routineKeyId] ?? routinesById[sender.id] ?? null)
      : null
    const task = sender.kind === 'task' ? (tasksById[sender.id] ?? null) : null

    const name =
      sender.kind === 'bot'
        ? (bot?.name ?? latest?.taskTitle ?? sender.id)
        : sender.kind === 'routine'
          ? (routine?.name ?? latest?.taskTitle ?? sender.id)
          : sender.kind === 'task'
            ? (task?.title ?? latest?.taskTitle ?? sender.id)
            : (session ? sessionTitle(session) : null) ||
              latest?.taskTitle ||
              dueReminder?.note ||
              sender.id

    const placeLabel =
      sender.kind === 'bot'
        ? null
        : sender.kind === 'routine'
          ? 'routine'
          : projectPlaceOf(
              latest?.projectPath ?? session?.projectPath ?? task?.projectPath,
              session?.scratch,
            )

    const agentId = latest?.agentId ?? session?.agentId ?? bot?.agentId ?? routine?.agentId ?? null

    const isMuted = isMutedSender(mutedByHost, hostId, sender)
    const hasOpenHandOffItem = items.some(
      (item) =>
        item.kind === 'hand_off' && item.status === 'open' && !isAgentInboxDeferred(item, now),
    )
    const hasHandOff = hasOpenHandOffItem || dueReminder !== null || pendingDeliveries.length > 0

    const hasUnreadItem = items.some((item) => item.unread)
    const isUnread = !isMuted && (hasUnreadItem || (sender.kind === 'bot' && Boolean(bot?.unread)))
    const isUnreadFailure = isUnread && latest?.kind === 'failed'

    const deliveryAt = pendingDeliveries.reduce((max, r) => Math.max(max, r.updatedAt), 0)
    const reminderAt = dueReminder ? (dueReminder.dueAt ?? dueReminder.at) : 0
    const latestAt = Math.max(latest?.createdAt ?? 0, reminderAt, deliveryAt)

    const reminderLeadsHeadline =
      dueReminder !== null &&
      (latest === null ||
        latest.status === 'done' ||
        (reminderAt > latest.createdAt && Boolean(dueReminder.note)))

    const headline =
      (reminderLeadsHeadline ? dueReminder.note : undefined) ??
      latest?.title ??
      dueReminder?.note ??
      pendingDeliveries[0]?.delivery?.summary ??
      pendingDeliveries[0]?.title ??
      name

    const hKey = agentInboxHostKey(hostId)
    const supportsSenderControls = supportsV2ByHost?.[hKey] === true

    // Muted senders stay in the list without lighting any dot or adding to badge counts.
    if (!isMuted) {
      if (hasHandOff) handOffs += 1
      else if (isUnread) unread += 1
    }

    senders.push({
      key,
      hostId,
      sender,
      name,
      placeLabel,
      agentId,
      botKeyId,
      bot,
      sessionId,
      session,
      routine,
      task,
      latest,
      earlier,
      itemIds: items.map((item) => item.id),
      dueReminder,
      pendingDeliveries,
      latestAt,
      headline,
      hasHandOff,
      isUnread,
      isUnreadFailure,
      isMuted,
      supportsSenderControls,
    })
  }

  senders.sort((a, b) => b.latestAt - a.latestAt || a.key.localeCompare(b.key))
  return { senders, badge: { handOffs, unread } }
}

// ---------- Shared memoized projection across all subscribers ----------

interface SharedInputs {
  byId: Readonly<Record<string, AgentInboxItem>>
  hosts: Readonly<Record<string, string | null>>
  mutedByHost: Readonly<Record<string, AgentInboxSender[]>> | undefined
  supportsV2ByHost: Readonly<Record<string, boolean>>
  sessionsById: Readonly<Record<string, SessionSummary>>
  botsById: Readonly<Record<string, BotView>>
  botRequestsById: Readonly<Record<string, BotRequest>>
  routinesById: Readonly<Record<string, RoutineView>>
  tasksById: Readonly<Record<string, TaskSummary>>
  remindersById: Readonly<Record<string, SessionReminder>>
  deferTick: number
}

interface SharedCache {
  inputs: SharedInputs
  senders: InboxSenderRow[]
  badge: InboxBadgeState
  nextDeferAt: number | null
}

let sharedCache: SharedCache | null = null
let deferTickCounter = 0
let deferTimer: ReturnType<typeof setTimeout> | null = null
const deferListeners = new Set<() => void>()

function scheduleDeferWake(nextDeferAt: number | null): void {
  if (deferTimer !== null) {
    clearTimeout(deferTimer)
    deferTimer = null
  }
  if (nextDeferAt === null || deferListeners.size === 0) return
  const delay = Math.max(50, Math.min(nextDeferAt - Date.now() + 25, 2_147_000_000))
  deferTimer = setTimeout(() => {
    deferTimer = null
    deferTickCounter += 1
    for (const listener of deferListeners) listener()
  }, delay)
}

function sameSharedInputs(a: SharedInputs, b: SharedInputs): boolean {
  return (
    a.byId === b.byId &&
    a.hosts === b.hosts &&
    a.mutedByHost === b.mutedByHost &&
    a.supportsV2ByHost === b.supportsV2ByHost &&
    a.sessionsById === b.sessionsById &&
    a.botsById === b.botsById &&
    a.botRequestsById === b.botRequestsById &&
    a.routinesById === b.routinesById &&
    a.tasksById === b.tasksById &&
    a.remindersById === b.remindersById &&
    a.deferTick === b.deferTick
  )
}

function computeSharedProjection(inputs: SharedInputs): SharedCache {
  if (sharedCache && sameSharedInputs(sharedCache.inputs, inputs)) {
    return sharedCache
  }
  const now = Date.now()
  const built = buildInboxSenders({
    byId: inputs.byId,
    hosts: inputs.hosts,
    mutedByHost: inputs.mutedByHost,
    supportsV2ByHost: inputs.supportsV2ByHost,
    sessionsById: inputs.sessionsById,
    botsById: inputs.botsById,
    botRequestsById: inputs.botRequestsById,
    routinesById: inputs.routinesById,
    tasksById: inputs.tasksById,
    remindersById: inputs.remindersById,
    now,
  })
  // Preserve stable badge reference when counts did not change.
  const badge =
    sharedCache &&
    sharedCache.badge.handOffs === built.badge.handOffs &&
    sharedCache.badge.unread === built.badge.unread
      ? sharedCache.badge
      : built.badge

  let nextDeferAt: number | null = null
  for (const item of Object.values(inputs.byId)) {
    if (item.kind === 'hand_off' && item.status === 'open' && item.laterAt && item.laterAt > now) {
      if (nextDeferAt === null || item.laterAt < nextDeferAt) nextDeferAt = item.laterAt
    }
  }
  const next: SharedCache = { inputs, senders: built.senders, badge, nextDeferAt }
  sharedCache = next
  scheduleDeferWake(nextDeferAt)
  return next
}

function useDeferTick(): number {
  const [tick, setTick] = useState(deferTickCounter)
  useEffect(() => {
    const onWake = () => setTick(deferTickCounter)
    deferListeners.add(onWake)
    if (sharedCache?.nextDeferAt != null) scheduleDeferWake(sharedCache.nextDeferAt)
    return () => {
      deferListeners.delete(onWake)
      if (deferListeners.size === 0 && deferTimer !== null) {
        clearTimeout(deferTimer)
        deferTimer = null
      }
    }
  }, [])
  return tick
}

/** Reactive hook returning all Inbox sender rows (newest first) and badge counts from one shared cache. */
export function useInboxSenders(): {
  senders: InboxSenderRow[]
  badge: InboxBadgeState
  loaded: boolean
} {
  const byId = useAgentInboxStore((s) => s.byId)
  const hosts = useAgentInboxStore((s) => s.hosts)
  const mutedByHost = useAgentInboxStore((s) => s.mutedByHost)
  const supportsV2ByHost = useAgentInboxStore((s) => s.supportsV2ByHost)
  const loaded = useAgentInboxStore((s) => s.loaded)
  const sessionsById = useSessionsStore((s) => s.byId)
  const botsById = useBotsStore((s) => s.byId)
  const botRequestsById = useBotsStore((s) => s.requestsById)
  const routinesById = useRoutinesStore((s) => s.byId)
  const tasksById = useTasksStore((s) => s.summaries)
  const remindersById = useRemindersStore((s) => s.byId)
  const deferTick = useDeferTick()

  const projected = computeSharedProjection({
    byId,
    hosts,
    mutedByHost,
    supportsV2ByHost,
    sessionsById,
    botsById,
    botRequestsById,
    routinesById,
    tasksById,
    remindersById,
    deferTick,
  })

  return { senders: projected.senders, badge: projected.badge, loaded }
}

/** Lightweight badge selector for sidebar nav and Activity bar Inbox button (shares one projection). */
export function useInboxBadge(): InboxBadgeState {
  const { badge } = useInboxSenders()
  return useMemo(
    () => ({ handOffs: badge.handOffs, unread: badge.unread }),
    [badge.handOffs, badge.unread],
  )
}
