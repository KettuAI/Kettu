// Groups non-blocking agentInbox messages, due reminders, and pending Bot deliveries into
// one row per sender (session, Bot, routine, or workflow task), organized into four groups:
// todo, news, later, and seen.
// Uses a single shared memoized projection across all subscribers (Activity Bar, Sidebar,
// Inbox list, Inbox page) so messages are computed once per store change without periodic
// `useNow` thrashing.

import { useEffect, useState, useSyncExternalStore } from 'react'
import {
  agentInboxSenderKey,
  isArchivedInboxItem,
  sameAgentInboxSender,
  type AgentInboxItem,
  type AgentInboxSender,
} from '@shared/agent-inbox'
import type { BotRequest, BotView } from '@shared/bots'
import { agentInboxHostKey, isPendingBotWorktreeDelivery } from '@shared/home-inbox'
import {
  resolveSenderDisplayState,
  type InboxGroupId,
  type InboxVisualKind,
} from '@shared/inbox-groups'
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
import { useInboxUiStore, type OptimisticInboxCommit } from './inbox-store'

export interface InboxSenderRow {
  /** Stable key across hosts: `<hostKey>:<kind>:<rawId>`. */
  key: string
  hostId: string | null
  sender: AgentInboxSender
  /** Display name of the sender (session title, Bot name, routine name, or task title). */
  name: string
  /** Secondary context (project name, "routine", etc.) without computer name. */
  placeLabel: string | null
  /** Associated project path for filtering (null for scratch / project-less items). */
  projectPath: string | null
  /** Agent mark to draw when not a Bot. */
  agentId: AgentId | null
  /** Qualified Bot id in `useBotsStore` when `sender.kind === 'bot'`. */
  botKeyId: string | null
  /** Live Bot view when available. */
  bot: BotView | null
  /** Qualified session id for the featured message's session. */
  sessionId: string | null
  /** Live session summary for the featured message's session. */
  session: SessionSummary | null
  /** Routine view when `sender.kind === 'routine'`. */
  routine: RoutineView | null
  /** Task summary when `sender.kind === 'task'`. */
  task: TaskSummary | null
  /** Featured message from this sender (newest unhandled todo if any, else newest message). */
  latest: AgentInboxItem | null
  /** Other messages from this sender (excluding `latest`), newest first. */
  earlier: AgentInboxItem[]
  /** All message ids belonging to this sender (for mark read/unread or fallback remove). */
  itemIds: string[]
  /** Active due reminder attached to this sender's session, if any. */
  dueReminder: SessionReminder | null
  /** Pending Bot worktree deliveries waiting for decision on this Bot, if any. */
  pendingDeliveries: BotRequest[]
  /** Timestamp driving sort order and row clock. */
  latestAt: number
  /** Snooze target timestamp when in the `later` group, else null. */
  laterAt: number | null
  /** Preview headline text (featured message title or reminder/delivery summary). */
  headline: string
  /** Base list group before applying the currently-viewed `news` hold. */
  baseGroup: InboxGroupId
  /** Row left-slot visual kind (Bot avatar, items, fail, hand, chosen, report, reminder). */
  visualKind: InboxVisualKind
  /** True when the row represents a completed todo now in `seen`. */
  isSettledTodo: boolean
  /** Count of unhandled todo items on this sender (excludes reminders & deliveries). */
  activeTodoCount: number
  /** Unfinished todo (open hand_off, open failed, multi-item, due reminder, or pending delivery). */
  hasHandOff: boolean
  /** Unread blue-dot state (suppressed when muted). */
  isUnread: boolean
  /** True when the featured message is an unread failure. */
  isUnreadFailure: boolean
  /** Whether this sender is muted on its host. */
  isMuted: boolean
  /** Whether the host supports inbox v2 (mute & removeSender). */
  supportsSenderControls: boolean
}

export interface InboxBadgeState {
  /** Unfinished non-muted todos (orange numeric badge). */
  handOffs: number
  /** Unread non-muted senders without an active todo (blue dot when `handOffs === 0`). */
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
    if (answer.items && answer.items.length > 0) {
      const lines = answer.items.map((entry, idx) => {
        const sub = item.items?.find((s) => s.id === entry.itemId)
        const picked =
          entry.choiceId !== undefined
            ? sub?.choices.find((c) => c.id === entry.choiceId)?.title
            : undefined
        const value = picked || entry.text?.trim() || entry.choiceId || ''
        return `${idx + 1}. ${value}`
      })
      const note = answer.text?.trim()
      if (note) lines.push(note)
      return lines.join('\n')
    }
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

/**
 * Effective archived state of an Inbox item's linked session: live `SessionSummary.archivedAt`
 * wins whenever present locally; falls back to the item's `sessionArchived` snapshot for lazy
 * archived hosts.
 */
export function isInboxItemSessionArchived(
  session: SessionSummary | null | undefined,
  item: Pick<AgentInboxItem, 'sessionArchived'> | null | undefined,
): boolean {
  if (session) return session.archivedAt != null
  return item?.sessionArchived === true
}

function isItemVisibleInInbox(
  item: AgentInboxItem,
  sessionsById: Readonly<Record<string, SessionSummary>>,
  tasksById: Readonly<Record<string, TaskSummary>>,
): boolean {
  // Only genuinely archived items stay hidden; "Handled in session" / "Superseded" remain visible.
  if (isArchivedInboxItem(item)) return false
  const session = sessionsById[item.sessionId]
  if (session?.archivedAt != null && item.autoArchiveSummary !== true) return false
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

/** Applies active 6-second pending/in-flight optimistic commits onto store snapshots without mutation. */
function applyOptimisticCommits(
  byId: Readonly<Record<string, AgentInboxItem>>,
  remindersById: Readonly<Record<string, SessionReminder>>,
  commits: readonly OptimisticInboxCommit[],
): {
  byId: Readonly<Record<string, AgentInboxItem>>
  remindersById: Readonly<Record<string, SessionReminder>>
  snoozedReminderBySender: ReadonlyMap<string, { reminder: SessionReminder; until: number }>
} {
  if (commits.length === 0) {
    return { byId, remindersById, snoozedReminderBySender: new Map() }
  }
  const nextById: Record<string, AgentInboxItem> = { ...byId }
  const nextReminders: Record<string, SessionReminder> = { ...remindersById }
  const snoozedReminderBySender = new Map<string, { reminder: SessionReminder; until: number }>()

  for (const commit of commits) {
    const ov = commit.overlay
    if (ov.kind === 'done') {
      const existing = nextById[ov.itemId]
      if (!existing) continue
      const nextItems =
        typeof ov.answer === 'object' && ov.answer.items && existing.items
          ? existing.items.map((sub) => {
              const found = (
                ov.answer as { items?: Array<{ itemId: string; choiceId?: string; text?: string }> }
              ).items?.find((e) => e.itemId === sub.id)
              if (!found) return sub
              const pickedTitle = found.choiceId
                ? sub.choices.find((c) => c.id === found.choiceId)?.title
                : undefined
              return {
                ...sub,
                answered: {
                  ...(found.choiceId !== undefined ? { choiceId: found.choiceId } : {}),
                  ...(found.text ? { text: found.text } : {}),
                  label: pickedTitle || found.text || found.choiceId || '',
                  at: ov.at,
                },
              }
            })
          : existing.items
      nextById[ov.itemId] = {
        ...existing,
        ...(nextItems ? { items: nextItems } : {}),
        status: 'done',
        unread: false,
        laterAt: undefined,
        updatedAt: ov.at,
        done: {
          answer: ov.answer,
          at: ov.at,
          label: ov.label,
          ...(existing.artifacts && existing.artifacts.length > 0
            ? { artifacts: existing.artifacts }
            : {}),
        },
      }
    } else if (ov.kind === 'later') {
      const existing = nextById[ov.itemId]
      if (!existing) continue
      nextById[ov.itemId] = {
        ...existing,
        laterAt: ov.until,
        unread: false,
      }
    } else if (ov.kind === 'partial') {
      const existing = nextById[ov.itemId]
      if (!existing || !existing.items) continue
      nextById[ov.itemId] = {
        ...existing,
        unread: false,
        laterAt: undefined,
        updatedAt: ov.at,
        items: existing.items.map((sub) => {
          const ans = ov.answered[sub.id]
          return ans ? { ...sub, answered: ans } : sub
        }),
      }
    } else if (ov.kind === 'reminder_done') {
      const rem = nextReminders[ov.reminderId]
      if (rem) {
        nextReminders[ov.reminderId] = { ...rem, status: 'done' }
      }
    } else if (ov.kind === 'reminder_later') {
      const rem = nextReminders[ov.reminderId]
      if (rem) {
        nextReminders[ov.reminderId] = { ...rem, status: 'pending', at: ov.until }
        snoozedReminderBySender.set(commit.senderKey, { reminder: rem, until: ov.until })
      }
    }
  }

  return { byId: nextById, remindersById: nextReminders, snoozedReminderBySender }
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
  optimisticCommits?: readonly OptimisticInboxCommit[]
  now: number
}

/** Pure projection from stores to sorted sender rows + badge counts. */
export function buildInboxSenders(input: BuildInboxSendersInput): {
  senders: InboxSenderRow[]
  badge: InboxBadgeState
} {
  const {
    hosts,
    mutedByHost,
    supportsV2ByHost,
    sessionsById,
    botsById,
    botRequestsById,
    routinesById,
    tasksById,
    now,
  } = input

  const overlaid = applyOptimisticCommits(
    input.byId,
    input.remindersById,
    input.optimisticCommits ?? [],
  )
  const { byId, remindersById, snoozedReminderBySender } = overlaid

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

  // 2. Collect due reminders (and optimistically snoozed reminders during 6s undo).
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
  for (const [key, entry] of snoozedReminderBySender) {
    if (!buckets.has(key)) {
      const session = sessionsById[entry.reminder.sessionId]
      const hostId = session
        ? hostOfPath(session.projectPath)
        : sessionHost(entry.reminder.sessionId)
      buckets.set(key, {
        hostId,
        sender: { kind: 'session', id: rawSessionId(entry.reminder.sessionId) },
        items: [],
      })
    }
  }

  // 3. Collect pending Bot worktree deliveries (count as todos on the Bot's sender row).
  const pendingDeliveriesByBotKey = new Map<string, BotRequest[]>()
  for (const req of Object.values(botRequestsById)) {
    if (!isPendingBotWorktreeDelivery(req)) continue
    const bot = botsById[req.botId]
    if (!bot) continue
    const hostId = botHost(req.botId)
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

    const dueReminder = dueReminderBySenderKey.get(key) ?? null
    const snoozedRem = snoozedReminderBySender.get(key) ?? null
    const pendingDeliveries = pendingDeliveriesByBotKey.get(key) ?? []

    const qualifiedBotId = hostId ? botKey(hostId, sender.id) : sender.id
    const explicitItemBotId =
      sender.kind === 'bot'
        ? items[0]?.botId && botsById[items[0].botId]
          ? items[0].botId
          : qualifiedBotId
        : (items.find((item) => item.botId)?.botId ?? null)
    const botKeyId =
      sender.kind === 'bot'
        ? explicitItemBotId
        : explicitItemBotId
          ? botsById[explicitItemBotId]
            ? explicitItemBotId
            : hostId && botsById[botKey(hostId, rawBotId(explicitItemBotId))]
              ? botKey(hostId, rawBotId(explicitItemBotId))
              : botsById[rawBotId(explicitItemBotId)]
                ? rawBotId(explicitItemBotId)
                : (Object.values(botsById).find(
                    (b) => rawBotId(b.id) === rawBotId(explicitItemBotId),
                  )?.id ?? null)
          : null
    const bot = botKeyId ? (botsById[botKeyId] ?? botsById[sender.id] ?? null) : null
    const routineKeyId = sender.kind === 'routine' ? routineKey(hostId, sender.id) : null
    const routine = routineKeyId
      ? (routinesById[routineKeyId] ?? routinesById[sender.id] ?? null)
      : null
    const task = sender.kind === 'task' ? (tasksById[sender.id] ?? null) : null

    const isMuted = isMutedSender(mutedByHost, hostId, sender)
    const reminderAt = dueReminder ? (dueReminder.dueAt ?? dueReminder.at) : 0

    const display = resolveSenderDisplayState({
      senderKind: sender.kind,
      items,
      hasDueReminder: dueReminder !== null,
      dueReminderAt: reminderAt,
      hasPendingDelivery: pendingDeliveries.length > 0,
      isMuted,
      botUnread: Boolean(bot?.unread),
      now,
    })

    const latest = display.primary
    const earlier = display.earlier
    const baseGroup: InboxGroupId =
      !display.hasTodo && !display.isUnread && display.laterAt === null && snoozedRem
        ? 'later'
        : display.baseGroup
    const laterAt = display.laterAt ?? (baseGroup === 'later' ? (snoozedRem?.until ?? null) : null)

    const sessionId =
      latest?.sessionId ??
      dueReminder?.sessionId ??
      snoozedRem?.reminder.sessionId ??
      (sender.kind === 'session' ? sessionKeyForHost(sender.id, hostId) : null)
    const session = sessionId ? (sessionsById[sessionId] ?? null) : null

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
              snoozedRem?.reminder.note ||
              sender.id

    const rawProjectPath =
      session?.scratch === true
        ? null
        : (latest?.projectPath ??
          session?.projectPath ??
          task?.projectPath ??
          routine?.projectPath ??
          null)
    const placeLabel =
      sender.kind === 'bot'
        ? null
        : sender.kind === 'routine'
          ? 'routine'
          : projectPlaceOf(rawProjectPath ?? undefined, session?.scratch)

    const agentId = latest?.agentId ?? session?.agentId ?? bot?.agentId ?? routine?.agentId ?? null

    const hasHandOff = display.hasTodo
    const isUnread = display.isUnread
    const isUnreadFailure = isUnread && latest?.kind === 'failed'

    const deliveryAt = pendingDeliveries.reduce((max, r) => Math.max(max, r.updatedAt), 0)
    const latestAt = Math.max(
      latest?.createdAt ?? 0,
      reminderAt,
      snoozedRem?.reminder.at ?? 0,
      deliveryAt,
    )

    const reminderLeadsHeadline =
      dueReminder !== null &&
      (latest === null ||
        latest.status === 'done' ||
        (reminderAt > latest.createdAt && Boolean(dueReminder.note)))

    const headline =
      (reminderLeadsHeadline ? dueReminder.note : undefined) ??
      latest?.title ??
      dueReminder?.note ??
      snoozedRem?.reminder.note ??
      pendingDeliveries[0]?.delivery?.summary ??
      pendingDeliveries[0]?.title ??
      name

    const hKey = agentInboxHostKey(hostId)
    const supportsSenderControls = supportsV2ByHost?.[hKey] === true

    // Muted senders stay in the list without lighting any dot or adding to badge counts.
    if (!isMuted) {
      if (hasHandOff) handOffs += 1
      else if (baseGroup === 'news') unread += 1
    }

    senders.push({
      key,
      hostId,
      sender,
      name,
      placeLabel,
      projectPath: rawProjectPath,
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
      laterAt,
      headline,
      baseGroup,
      visualKind: display.visualKind,
      isSettledTodo: display.isSettledTodo,
      activeTodoCount: display.activeTodos.length,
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
  optimisticCommits: readonly OptimisticInboxCommit[]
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
    a.optimisticCommits === b.optimisticCommits &&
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
    optimisticCommits: inputs.optimisticCommits,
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
    if (item.status === 'open' && item.laterAt && item.laterAt > now) {
      if (nextDeferAt === null || item.laterAt < nextDeferAt) nextDeferAt = item.laterAt
    }
  }
  // A snooze the host has not answered yet is only a mark over its message.
  for (const { overlay } of inputs.optimisticCommits) {
    if (overlay.kind === 'later' && overlay.until > now) {
      if (nextDeferAt === null || overlay.until < nextDeferAt) nextDeferAt = overlay.until
    }
  }
  const next: SharedCache = { inputs, senders: built.senders, badge, nextDeferAt }
  sharedCache = next
  scheduleDeferWake(nextDeferAt)
  return next
}

/** Calls back when a snoozed message falls due, which `inboxDeferTick` counts. */
export function subscribeInboxDefer(listener: () => void): () => void {
  deferListeners.add(listener)
  if (sharedCache?.nextDeferAt != null) scheduleDeferWake(sharedCache.nextDeferAt)
  return () => {
    deferListeners.delete(listener)
    if (deferListeners.size === 0 && deferTimer !== null) {
      clearTimeout(deferTimer)
      deferTimer = null
    }
  }
}

export const inboxDeferTick = (): number => deferTickCounter

function useDeferTick(): number {
  const [tick, setTick] = useState(deferTickCounter)
  useEffect(() => subscribeInboxDefer(() => setTick(deferTickCounter)), [])
  return tick
}

/** The rows `useInboxSenders` gives, as the stores are now, for readers outside React. */
export function inboxSendersNow(): InboxSenderRow[] {
  const inbox = useAgentInboxStore.getState()
  const bots = useBotsStore.getState()
  return computeSharedProjection({
    byId: inbox.byId,
    hosts: inbox.hosts,
    mutedByHost: inbox.mutedByHost,
    supportsV2ByHost: inbox.supportsV2ByHost,
    sessionsById: useSessionsStore.getState().byId,
    botsById: bots.byId,
    botRequestsById: bots.requestsById,
    routinesById: useRoutinesStore.getState().byId,
    tasksById: useTasksStore.getState().summaries,
    remindersById: useRemindersStore.getState().byId,
    optimisticCommits: useInboxUiStore.getState().optimisticCommits,
    deferTick: deferTickCounter,
  }).senders
}

/** Reactive hook returning all Inbox sender rows and badge counts from one shared cache. */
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
  const optimisticCommits = useInboxUiStore((s) => s.optimisticCommits)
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
    optimisticCommits,
    deferTick,
  })

  return { senders: projected.senders, badge: projected.badge, loaded }
}

/**
 * Lightweight badge projection for sidebar nav and Activity bar Inbox button.
 * Subscribes directly to the underlying stores and skips recomputation whenever unrelated
 * sessions, tasks, bots, or routines change so streaming turns never re-render the sidebar.
 */
interface WatchedSessionFields {
  archived: boolean
  taskId: string | undefined
  hostId: string | null
}

interface WatchedBotFields {
  exists: boolean
  unread: boolean
}

export interface ComputedInboxBadge {
  badge: InboxBadgeState
  nextDeferAt: number | null
  watchedSessions: Map<string, WatchedSessionFields>
  watchedTasks: Map<string, boolean>
  watchedBots: Map<string, WatchedBotFields>
}

export interface ComputeInboxBadgeInput {
  byId: Readonly<Record<string, AgentInboxItem>>
  hosts: Readonly<Record<string, string | null>>
  mutedByHost?: Readonly<Record<string, AgentInboxSender[]>>
  sessionsById: Readonly<Record<string, SessionSummary>>
  botsById: Readonly<Record<string, BotView>>
  botRequestsById: Readonly<Record<string, BotRequest>>
  tasksById: Readonly<Record<string, TaskSummary>>
  remindersById: Readonly<Record<string, SessionReminder>>
  optimisticCommits?: readonly OptimisticInboxCommit[]
  now: number
}

/** Pure badge-only projection matching `buildInboxSenders().badge` without building sender rows. */
export function computeInboxBadge(input: ComputeInboxBadgeInput): ComputedInboxBadge {
  const { hosts, mutedByHost, sessionsById, botsById, botRequestsById, tasksById, now } = input

  const overlaid = applyOptimisticCommits(
    input.byId,
    input.remindersById,
    input.optimisticCommits ?? [],
  )
  const { byId, remindersById } = overlaid

  const watchedSessions = new Map<string, WatchedSessionFields>()
  const watchedTasks = new Map<string, boolean>()
  const watchedBots = new Map<string, WatchedBotFields>()

  const watchSession = (sessionId: string): SessionSummary | undefined => {
    const session = sessionsById[sessionId]
    if (!watchedSessions.has(sessionId)) {
      watchedSessions.set(sessionId, {
        archived: session?.archivedAt != null,
        taskId: session?.task?.taskId,
        hostId: session ? hostOfPath(session.projectPath) : null,
      })
    }
    return session
  }

  const watchTask = (taskId: string): boolean => {
    const archived = tasksById[taskId]?.archivedAt != null
    if (!watchedTasks.has(taskId)) watchedTasks.set(taskId, archived)
    return archived
  }

  const watchBot = (botId: string): BotView | undefined => {
    const bot = botsById[botId]
    if (!watchedBots.has(botId)) {
      watchedBots.set(botId, { exists: bot !== undefined, unread: Boolean(bot?.unread) })
    }
    return bot
  }

  interface BadgeBucket {
    hostId: string | null
    sender: AgentInboxSender
    items: AgentInboxItem[]
    hasDueReminder: boolean
    dueReminderAt: number
    hasPendingDelivery: boolean
  }

  const buckets = new Map<string, BadgeBucket>()
  let nextDeferAt: number | null = null

  const getBucket = (hostId: string | null, sender: AgentInboxSender): BadgeBucket => {
    const key = inboxSenderHostKey(hostId, sender)
    let bucket = buckets.get(key)
    if (!bucket) {
      bucket = {
        hostId,
        sender,
        items: [],
        hasDueReminder: false,
        dueReminderAt: 0,
        hasPendingDelivery: false,
      }
      buckets.set(key, bucket)
    }
    return bucket
  }

  for (const item of Object.values(byId)) {
    if (
      item.status === 'open' &&
      item.laterAt &&
      item.laterAt > now &&
      (nextDeferAt === null || item.laterAt < nextDeferAt)
    ) {
      nextDeferAt = item.laterAt
    }
    if (isArchivedInboxItem(item)) continue
    const session = watchSession(item.sessionId)
    if (session?.archivedAt != null && item.autoArchiveSummary !== true) continue
    const taskId = item.taskId ?? session?.task?.taskId
    if (taskId && watchTask(taskId)) continue

    const hostId = hosts[item.id] ?? null
    const sender = resolveItemSender(item)
    getBucket(hostId, sender).items.push(item)
  }

  for (const reminder of Object.values(remindersById)) {
    if (reminder.status !== 'due') continue
    const session = watchSession(reminder.sessionId)
    if (session?.archivedAt != null) continue
    const hostId = session ? hostOfPath(session.projectPath) : sessionHost(reminder.sessionId)
    const sender: AgentInboxSender = { kind: 'session', id: rawSessionId(reminder.sessionId) }
    const bucket = getBucket(hostId, sender)
    bucket.hasDueReminder = true
    bucket.dueReminderAt = reminder.dueAt ?? reminder.at
  }

  for (const req of Object.values(botRequestsById)) {
    if (!isPendingBotWorktreeDelivery(req)) continue
    const bot = watchBot(req.botId)
    if (!bot) continue
    const hostId = botHost(req.botId)
    const sender: AgentInboxSender = { kind: 'bot', id: rawBotId(bot.id) }
    getBucket(hostId, sender).hasPendingDelivery = true
  }

  let handOffs = 0
  let unread = 0

  for (const bucket of buckets.values()) {
    const { hostId, sender, items } = bucket
    if (isMutedSender(mutedByHost, hostId, sender)) continue
    if (items.length > 1) {
      items.sort(
        (a, b) =>
          b.createdAt - a.createdAt || b.updatedAt - a.updatedAt || b.id.localeCompare(a.id),
      )
    }

    let botUnread = false
    if (sender.kind === 'bot') {
      const qualifiedBotId = hostId ? botKey(hostId, sender.id) : sender.id
      const firstBotId = items[0]?.botId
      const firstBot = firstBotId ? watchBot(firstBotId) : undefined
      const botKeyId = firstBot ? firstBotId! : qualifiedBotId
      const bot = watchBot(botKeyId) ?? watchBot(sender.id)
      botUnread = Boolean(bot?.unread)
    }

    const display = resolveSenderDisplayState({
      senderKind: sender.kind,
      items,
      hasDueReminder: bucket.hasDueReminder,
      dueReminderAt: bucket.dueReminderAt,
      hasPendingDelivery: bucket.hasPendingDelivery,
      isMuted: false,
      botUnread,
      now,
    })

    if (display.hasTodo) handOffs += 1
    else if (display.baseGroup === 'news') unread += 1
  }

  return {
    badge: { handOffs, unread },
    nextDeferAt,
    watchedSessions,
    watchedTasks,
    watchedBots,
  }
}

interface BadgeStoreState {
  badge: InboxBadgeState
  nextDeferAt: number | null
  watchedSessions: Map<string, WatchedSessionFields>
  watchedTasks: Map<string, boolean>
  watchedBots: Map<string, WatchedBotFields>
  inboxById: Readonly<Record<string, AgentInboxItem>>
  inboxHosts: Readonly<Record<string, string | null>>
  inboxMuted: Readonly<Record<string, AgentInboxSender[]>> | undefined
  remindersById: Readonly<Record<string, SessionReminder>>
  botRequestsById: Readonly<Record<string, BotRequest>>
  optimisticCommits: readonly OptimisticInboxCommit[]
}

const EMPTY_BADGE: InboxBadgeState = { handOffs: 0, unread: 0 }
let badgeState: BadgeStoreState | null = null
let badgeDeferTimer: ReturnType<typeof setTimeout> | null = null
let badgeUnsubscribes: (() => void)[] | null = null
let badgeComputeCount = 0
const badgeListeners = new Set<() => void>()

function scheduleBadgeDeferWake(nextDeferAt: number | null): void {
  if (badgeDeferTimer !== null) {
    clearTimeout(badgeDeferTimer)
    badgeDeferTimer = null
  }
  if (nextDeferAt === null || badgeListeners.size === 0) return
  const delay = Math.max(50, Math.min(nextDeferAt - Date.now() + 25, 2_147_000_000))
  badgeDeferTimer = setTimeout(() => {
    badgeDeferTimer = null
    recomputeBadgeState(true)
  }, delay)
}

function recomputeBadgeState(notify: boolean): InboxBadgeState {
  badgeComputeCount += 1
  const inbox = useAgentInboxStore.getState()
  const sessions = useSessionsStore.getState()
  const bots = useBotsStore.getState()
  const tasks = useTasksStore.getState()
  const reminders = useRemindersStore.getState()
  const optimisticCommits = useInboxUiStore.getState().optimisticCommits

  const computed = computeInboxBadge({
    byId: inbox.byId,
    hosts: inbox.hosts,
    mutedByHost: inbox.mutedByHost,
    sessionsById: sessions.byId,
    botsById: bots.byId,
    botRequestsById: bots.requestsById,
    tasksById: tasks.summaries,
    remindersById: reminders.byId,
    optimisticCommits,
    now: Date.now(),
  })

  const prev = badgeState?.badge ?? EMPTY_BADGE
  const unchanged =
    prev.handOffs === computed.badge.handOffs && prev.unread === computed.badge.unread
  const stableBadge = unchanged ? prev : computed.badge

  badgeState = {
    badge: stableBadge,
    nextDeferAt: computed.nextDeferAt,
    watchedSessions: computed.watchedSessions,
    watchedTasks: computed.watchedTasks,
    watchedBots: computed.watchedBots,
    inboxById: inbox.byId,
    inboxHosts: inbox.hosts,
    inboxMuted: inbox.mutedByHost,
    remindersById: reminders.byId,
    botRequestsById: bots.requestsById,
    optimisticCommits,
  }
  scheduleBadgeDeferWake(computed.nextDeferAt)

  if (notify && !unchanged) {
    for (const listener of badgeListeners) listener()
  }
  return stableBadge
}

function watchedSessionsChanged(
  watched: ReadonlyMap<string, WatchedSessionFields>,
  sessionsById: Readonly<Record<string, SessionSummary>>,
): boolean {
  for (const [id, prev] of watched) {
    const session = sessionsById[id]
    if (Boolean(session?.archivedAt != null) !== prev.archived) return true
    if (session?.task?.taskId !== prev.taskId) return true
    const hostId = session ? hostOfPath(session.projectPath) : null
    if (hostId !== prev.hostId) return true
  }
  return false
}

function watchedTasksChanged(
  watched: ReadonlyMap<string, boolean>,
  tasksById: Readonly<Record<string, TaskSummary>>,
): boolean {
  for (const [id, prevArchived] of watched) {
    if (Boolean(tasksById[id]?.archivedAt != null) !== prevArchived) return true
  }
  return false
}

function watchedBotsChanged(
  watched: ReadonlyMap<string, WatchedBotFields>,
  botsById: Readonly<Record<string, BotView>>,
): boolean {
  for (const [id, prev] of watched) {
    const bot = botsById[id]
    if ((bot !== undefined) !== prev.exists) return true
    if (Boolean(bot?.unread) !== prev.unread) return true
  }
  return false
}

function attachBadgeSubscriptions(): void {
  if (badgeUnsubscribes !== null) return
  badgeUnsubscribes = [
    useAgentInboxStore.subscribe((state) => {
      if (
        badgeState &&
        state.byId === badgeState.inboxById &&
        state.hosts === badgeState.inboxHosts &&
        state.mutedByHost === badgeState.inboxMuted
      ) {
        return
      }
      recomputeBadgeState(true)
    }),
    useRemindersStore.subscribe((state) => {
      if (badgeState && state.byId === badgeState.remindersById) return
      recomputeBadgeState(true)
    }),
    useBotsStore.subscribe((state) => {
      if (
        badgeState &&
        state.requestsById === badgeState.botRequestsById &&
        !watchedBotsChanged(badgeState.watchedBots, state.byId)
      ) {
        return
      }
      recomputeBadgeState(true)
    }),
    useSessionsStore.subscribe((state) => {
      if (badgeState && !watchedSessionsChanged(badgeState.watchedSessions, state.byId)) {
        return
      }
      recomputeBadgeState(true)
    }),
    useTasksStore.subscribe((state) => {
      if (badgeState && !watchedTasksChanged(badgeState.watchedTasks, state.summaries)) {
        return
      }
      recomputeBadgeState(true)
    }),
    useInboxUiStore.subscribe((state) => {
      if (badgeState && state.optimisticCommits === badgeState.optimisticCommits) return
      recomputeBadgeState(true)
    }),
  ]
}

function detachBadgeSubscriptions(): void {
  if (badgeUnsubscribes !== null) {
    for (const unsub of badgeUnsubscribes) unsub()
    badgeUnsubscribes = null
  }
  if (badgeDeferTimer !== null) {
    clearTimeout(badgeDeferTimer)
    badgeDeferTimer = null
  }
  badgeState = null
}

function subscribeInboxBadge(listener: () => void): () => void {
  const first = badgeListeners.size === 0
  badgeListeners.add(listener)
  if (first) {
    attachBadgeSubscriptions()
    recomputeBadgeState(false)
  }
  return () => {
    badgeListeners.delete(listener)
    if (badgeListeners.size === 0) detachBadgeSubscriptions()
  }
}

function getInboxBadgeSnapshot(): InboxBadgeState {
  if (badgeUnsubscribes !== null && badgeState !== null) {
    return badgeState.badge
  }
  return recomputeBadgeState(false)
}

/** Exposes badge recomputation count for narrow-subscription regression tests. */
export function _getInboxBadgeComputeCountForTests(): number {
  return badgeComputeCount
}

/** Narrowly-subscribed badge hook for sidebar nav and Activity bar Inbox button. */
export function useInboxBadge(): InboxBadgeState {
  return useSyncExternalStore(subscribeInboxBadge, getInboxBadgeSnapshot, getInboxBadgeSnapshot)
}

/** Whether Inbox has at least one visible message, due reminder, or pending Bot delivery. */
export function useHasInboxMessages(): boolean {
  const { senders } = useInboxSenders()
  return senders.length > 0
}
