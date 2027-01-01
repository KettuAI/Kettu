// What a host says needs the user, as a notification shows it: which setting allows it, what it
// replaces, what a click opens, and its text held to what a notification shows. The desktop app's
// notifications and the web client's both follow it.

import type { HostToMain } from './host-control'
import type { AppCommand } from './ipc'
import { isNotificationSoundScenario, type NotificationSoundScenario } from './notification-sounds'
import type { PlanLimitNoticeLevel } from './plan-limits'
import type { HostAttention } from './remote/host-admin'
import type { SettingsFile } from './settings'
import { cutText } from './whole-text'

/** Boolean notification toggle keys on `SettingsFile['notifications']`. */
export type NotificationToggleKey = Exclude<
  keyof SettingsFile['notifications'],
  'soundTiming' | 'sounds' | 'toastDuration' | 'islandStyle' | 'islandDisplay' | 'pluginKinds'
>

/** The Settings > Notifications switch for each kind. */
export const ATTENTION_SETTING = {
  permission: 'permission',
  'turn-ended': 'turnEnded',
  error: 'error',
  'routine-ended': 'routines',
  'routine-paused': 'routines',
  'plan-limit': 'planLimits',
  'task-needs-you': 'permission',
  'task-ended': 'turnEnded',
} as const satisfies Record<HostAttention['kind'], NotificationToggleKey>

/** The reminder a notice is about, with the note its user left. */
export interface AttentionReminder {
  id: string
  note?: string
}

/** Session-targeted navigation and reminder commands emitted by notifications, tray, and island. */
export type SessionAttentionCommand =
  | {
      kind: 'open-session'
      sessionId: string
      /** Side chat to open beside `sessionId` when the notification originated from a side chat. */
      sideSessionId?: string
      entryId?: string
      pendingFolder?: true
      hostId?: string
      fromDeepLink?: boolean
      /** The reminder this handles, whose notice was opened. */
      reminderId?: string
      /** An artifact to open beside the thread. */
      artifactId?: string
    }
  | {
      kind: 'snooze-reminder'
      sessionId: string
      hostId?: string
      reminder: AttentionReminder
      title: string
    }
  | {
      kind: 'open-overview-request'
      sessionId: string
      hostId?: string
      entryId: string
      enlarge?: boolean
    }
  | {
      kind: 'open-inbox-item'
      itemId: string
      sessionId?: string
      hostId?: string
    }

/** The well-formed reminder of an attention message, or null. */
export function attentionReminder(message: HostAttention): AttentionReminder | null {
  if (message.kind !== 'turn-ended') return null
  const reminder: unknown = message.reminder
  if (typeof reminder !== 'object' || reminder === null) return null
  const { id, note } = reminder as Record<string, unknown>
  if (!isId(id)) return null
  return { id, ...(typeof note === 'string' && note ? { note: clip(note, MAX_BODY) } : {}) }
}

/** The switch of a message: a reminder waits for the user as a request does. */
export function attentionSetting(message: HostAttention): NotificationToggleKey {
  return attentionReminder(message) ? 'permission' : ATTENTION_SETTING[message.kind]
}

/** The longest title a notification shows; a longer one is cut. */
export const MAX_TITLE = 120
/** The longest body a notification shows; a longer one is cut. */
export const MAX_BODY = 400

function clip(text: string, max: number): string {
  return text.length > max ? `${cutText(text, max - 1)}…` : text
}

function isId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 200
}

const PLAN_LIMIT_LEVELS: readonly PlanLimitNoticeLevel[] = ['near', 'reached', 'reset']

function scopeAttentionKey(key: string, hostId?: string | null): string {
  return hostId ? `${hostId}:${key}` : key
}

function openSessionCommand(
  sessionId: string,
  hostId?: string | null,
  reminderId?: string,
  sideSessionId?: string,
): Extract<AppCommand, { kind: 'open-session' }> {
  return {
    kind: 'open-session',
    sessionId,
    ...(sideSessionId ? { sideSessionId } : {}),
    ...(hostId ? { hostId } : {}),
    ...(reminderId ? { reminderId } : {}),
  }
}

/**
 * What a well-formed attention message stands for, which a newer one of the same replaces, and
 * what a click opens: its session, the Routines page for a pause, a workflow task, or the Usage
 * page for a plan limit that names no session. Null for a malformed one.
 * Pass `hostId` for paired remote hosts so duplicate session IDs stay scoped to their host.
 */
export function attentionTarget(
  message: HostAttention,
  hostId?: string | null,
): { key: string; command: AppCommand } | null {
  if (typeof message.kind !== 'string' || !Object.hasOwn(ATTENTION_SETTING, message.kind)) {
    return null
  }
  if (typeof message.title !== 'string' || typeof message.body !== 'string') return null
  if (message.kind === 'plan-limit') {
    if (!isId(message.agentId) || !isId(message.key)) return null
    if (!PLAN_LIMIT_LEVELS.includes(message.level)) return null
    if (message.sessionId !== undefined) {
      return isId(message.sessionId)
        ? {
            key: scopeAttentionKey(message.sessionId, hostId),
            command: openSessionCommand(message.sessionId, hostId),
          }
        : null
    }
    return {
      key: scopeAttentionKey(`limit:${message.key}`, hostId),
      command: { kind: 'open-usage' },
    }
  }
  if (message.kind === 'routine-paused') {
    return isId(message.agentId)
      ? {
          key: scopeAttentionKey(`routines:${message.agentId}`, hostId),
          command: { kind: 'open-routines' },
        }
      : null
  }
  if (message.kind === 'task-needs-you' || message.kind === 'task-ended') {
    return isId(message.taskId)
      ? {
          key: scopeAttentionKey(`task:${message.taskId}`, hostId),
          command: { kind: 'open-task', taskId: message.taskId },
        }
      : null
  }
  const reminder = attentionReminder(message)
  if (reminder && 'sessionId' in message && isId(message.sessionId)) {
    return {
      key: scopeAttentionKey(`reminder:${message.sessionId}`, hostId),
      command: openSessionCommand(message.sessionId, hostId, reminder.id),
    }
  }
  if (
    message.kind === 'turn-ended' &&
    'inboxItemId' in message &&
    isId(message.inboxItemId) &&
    isId(message.sessionId)
  ) {
    return {
      key: scopeAttentionKey(message.sessionId, hostId),
      command: {
        kind: 'open-inbox-item',
        itemId: message.inboxItemId,
        sessionId: message.sessionId,
        ...(hostId ? { hostId } : {}),
      },
    }
  }
  const sideSessionId =
    'sideSessionId' in message && isId(message.sideSessionId) ? message.sideSessionId : undefined
  return 'sessionId' in message && isId(message.sessionId)
    ? {
        key: scopeAttentionKey(sideSessionId ?? message.sessionId, hostId),
        command: openSessionCommand(message.sessionId, hostId, undefined, sideSessionId),
      }
    : null
}

type AttentionMessage = Extract<HostToMain, { type: 'host:attention' }>

/**
 * What devices are pushed for an attention message: sessions, routines and plan-limit alerts go
 * straight through (plan-limit is filtered per device by its `planLimits` switch); a workflow
 * task goes as its step's session, which is what devices open, and not at all when no step has one.
 */
export function pushedAttention(message: AttentionMessage): AttentionMessage | null {
  if (message.kind === 'plan-limit') return message
  if (!('taskId' in message)) return message
  if (message.sessionId === undefined) return null
  return {
    type: 'host:attention',
    kind: message.kind === 'task-needs-you' ? 'permission' : 'turn-ended',
    sessionId: message.sessionId,
    title: message.title,
    body: message.body,
    ...(message.front ? { front: message.front } : {}),
  }
}

/**
 * A session turn or workflow task event that ended, failed or waits for the user, as a window in
 * front shows it in an in-window toast.
 */
export type AttentionNotice =
  | {
      sessionId: string
      sideSessionId?: string
      hostId?: string
      kind: 'permission' | 'turn-ended' | 'error' | 'routine-ended'
      reminder?: AttentionReminder
      inboxItemId?: string
      title: string
      body: string
    }
  | {
      taskId: string
      sessionId?: string
      hostId?: string
      kind: 'task-needs-you' | 'task-ended'
      title: string
      body: string
    }

/** Type guard narrowing an `AttentionNotice` to a workflow task notice. */
export function isTaskAttentionNotice(
  notice: AttentionNotice,
): notice is Extract<AttentionNotice, { kind: 'task-needs-you' | 'task-ended' }> {
  return notice.kind === 'task-needs-you' || notice.kind === 'task-ended'
}

/** Stable deduplication key for an in-window attention notice, matching `attentionTarget().key`. */
export function attentionNoticeKey(notice: AttentionNotice): string {
  const base = isTaskAttentionNotice(notice)
    ? `task:${notice.taskId}`
    : (notice.sideSessionId ?? notice.sessionId)
  return scopeAttentionKey(base, notice.hostId)
}

/** Navigation command triggered when clicking an in-window attention toast action. */
export function attentionNoticeCommand(
  notice: AttentionNotice,
): Extract<AppCommand, { kind: 'open-session' | 'open-task' | 'open-inbox-item' }> {
  if (isTaskAttentionNotice(notice)) return { kind: 'open-task', taskId: notice.taskId }
  if (notice.inboxItemId) {
    return {
      kind: 'open-inbox-item',
      itemId: notice.inboxItemId,
      sessionId: notice.sessionId,
      ...(notice.hostId ? { hostId: notice.hostId } : {}),
    }
  }
  return openSessionCommand(notice.sessionId, notice.hostId, undefined, notice.sideSessionId)
}

/**
 * What a window in front shows of a well-formed attention message in place of a notification,
 * titled `title` when another host's names it; null for kinds that do not show an in-window toast.
 */
export function attentionNotice(
  message: HostAttention,
  title: string = message.title,
  hostId?: string | null,
): AttentionNotice | null {
  if (!attentionTarget(message, hostId)) return null
  const reminder = attentionReminder(message)
  const hostField = hostId ? { hostId } : {}
  const sideSessionId =
    'sideSessionId' in message && isId(message.sideSessionId) ? message.sideSessionId : undefined
  switch (message.kind) {
    case 'permission':
    case 'turn-ended':
    case 'error':
    case 'routine-ended': {
      const inboxItemId =
        message.kind === 'turn-ended' && 'inboxItemId' in message && isId(message.inboxItemId)
          ? message.inboxItemId
          : undefined
      return isId(message.sessionId)
        ? {
            sessionId: message.sessionId,
            ...(sideSessionId ? { sideSessionId } : {}),
            ...hostField,
            kind: message.kind,
            ...(reminder ? { reminder } : {}),
            ...(inboxItemId ? { inboxItemId } : {}),
            ...attentionText({ ...message, title }),
          }
        : null
    }
    case 'task-needs-you':
    case 'task-ended':
      return isId(message.taskId)
        ? {
            taskId: message.taskId,
            ...(isId(message.sessionId) ? { sessionId: message.sessionId } : {}),
            ...hostField,
            kind: message.kind,
            ...attentionText({ ...message, title }),
          }
        : null
    default:
      return null
  }
}

/** The title and body as a notification shows them. */
export function attentionText(message: HostAttention): { title: string; body: string } {
  return { title: clip(message.title, MAX_TITLE), body: clip(message.body, MAX_BODY) }
}

/** How many background tasks still run after the turn a message reports; 0 when none or malformed. */
export function attentionBackgroundTasks(message: HostAttention): number {
  if (message.kind !== 'turn-ended') return 0
  const count = message.backgroundTasks
  return typeof count === 'number' && Number.isInteger(count) && count > 0 ? count : 0
}

/** Resolves which notification sound scenario an attention event belongs to. */
export function attentionSoundScenario(message: HostAttention): NotificationSoundScenario {
  if ('soundScenario' in message && isNotificationSoundScenario(message.soundScenario)) {
    return message.soundScenario
  }
  switch (message.kind) {
    case 'permission':
    case 'task-needs-you':
      return 'approval'
    case 'error':
    case 'routine-paused':
      return 'error'
    case 'routine-ended':
      return 'subtask'
    case 'plan-limit':
      return message.level === 'reached' ? 'error' : 'turnEnded'
    case 'turn-ended':
    case 'task-ended':
      return 'turnEnded'
  }
}
