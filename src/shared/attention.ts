// What a host says needs the user, as a notification shows it: which setting allows it, what it
// replaces, what a click opens, and its text held to what a notification shows. The desktop app's
// notifications and the web client's both follow it.

import type { HostToMain } from './host-control'
import type { AppCommand } from './ipc'
import { isNotificationSoundScenario, type NotificationSoundScenario } from './notification-sounds'
import type { PlanLimitNoticeLevel } from './plan-limits'
import type { HostAttention } from './remote/host-admin'
import type { SettingsFile } from './settings'

/** Boolean notification toggle keys on `SettingsFile['notifications']`. */
export type NotificationToggleKey = Exclude<
  keyof SettingsFile['notifications'],
  'soundTiming' | 'sounds' | 'islandStyle' | 'pluginKinds'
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

const MAX_TITLE = 120
const MAX_BODY = 400

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text
}

function isId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 200
}

const PLAN_LIMIT_LEVELS: readonly PlanLimitNoticeLevel[] = ['near', 'reached', 'reset']

/**
 * What a well-formed attention message stands for, which a newer one of the same replaces, and
 * what a click opens: its session, the Routines page for a pause, a workflow task, or the Usage
 * page for a plan limit that names no session. Null for a malformed one.
 */
export function attentionTarget(
  message: HostAttention,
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
            key: message.sessionId,
            command: { kind: 'open-session', sessionId: message.sessionId },
          }
        : null
    }
    return { key: `limit:${message.key}`, command: { kind: 'open-usage' } }
  }
  if (message.kind === 'routine-paused') {
    return isId(message.agentId)
      ? { key: `routines:${message.agentId}`, command: { kind: 'open-routines' } }
      : null
  }
  if (message.kind === 'task-needs-you' || message.kind === 'task-ended') {
    return isId(message.taskId)
      ? { key: `task:${message.taskId}`, command: { kind: 'open-task', taskId: message.taskId } }
      : null
  }
  return 'sessionId' in message && isId(message.sessionId)
    ? { key: message.sessionId, command: { kind: 'open-session', sessionId: message.sessionId } }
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
      kind: 'permission' | 'turn-ended' | 'error' | 'routine-ended'
      title: string
      body: string
    }
  | {
      taskId: string
      sessionId?: string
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
  return isTaskAttentionNotice(notice) ? `task:${notice.taskId}` : notice.sessionId
}

/** Navigation command triggered when clicking an in-window attention toast action. */
export function attentionNoticeCommand(
  notice: AttentionNotice,
): Extract<AppCommand, { kind: 'open-session' | 'open-task' }> {
  return isTaskAttentionNotice(notice)
    ? { kind: 'open-task', taskId: notice.taskId }
    : { kind: 'open-session', sessionId: notice.sessionId }
}

/**
 * What a window in front shows of a well-formed attention message in place of a notification,
 * titled `title` when another host's names it; null for kinds that do not show an in-window toast.
 */
export function attentionNotice(
  message: HostAttention,
  title: string = message.title,
): AttentionNotice | null {
  if (!attentionTarget(message)) return null
  switch (message.kind) {
    case 'permission':
    case 'turn-ended':
    case 'error':
    case 'routine-ended':
      return isId(message.sessionId)
        ? {
            sessionId: message.sessionId,
            kind: message.kind,
            ...attentionText({ ...message, title }),
          }
        : null
    case 'task-needs-you':
    case 'task-ended':
      return isId(message.taskId)
        ? {
            taskId: message.taskId,
            ...(isId(message.sessionId) ? { sessionId: message.sessionId } : {}),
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
