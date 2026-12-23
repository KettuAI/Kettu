// Notification channels of plugins, format 1. A plugin declares a channel in its manifest, the user
// picks which kinds of Kettu's notices go to it (none by default), and Kettu tells the plugin's
// script of each one as an event. A plugin with the `requests.answer` permission may relay the
// user's answer to a permission request that a notice told it of.

import { ATTENTION_SETTING } from './attention'
import type { PluginTexts } from './plugins'
import type { SettingsFile } from './settings'
import type { ToolKind } from './thread'

/**
 * The kinds the user picks from, which are the switches of Settings > Notifications. Kettu's own
 * update notice comes from the app rather than the host, so it is not among them.
 */
export const PLUGIN_NOTICE_KINDS = [
  'permission',
  'turnEnded',
  'error',
  'routines',
  'planLimits',
] as const
export type PluginNoticeKind = (typeof PLUGIN_NOTICE_KINDS)[number]

export function isPluginNoticeKind(value: unknown): value is PluginNoticeKind {
  return (PLUGIN_NOTICE_KINDS as readonly unknown[]).includes(value)
}

/** The kind a notice of the host counts as. */
export function noticeKindOf(attention: keyof typeof ATTENTION_SETTING): PluginNoticeKind {
  return ATTENTION_SETTING[attention]
}

/** The Settings > Notifications switches corresponding to plugin notice kinds. */
export type SystemNoticeSwitches = Pick<SettingsFile['notifications'], PluginNoticeKind>

/** The plugin notice kinds currently turned on in Settings > Notifications, in canonical order. */
export function systemEnabledNoticeKinds(switches: SystemNoticeSwitches): PluginNoticeKind[] {
  return PLUGIN_NOTICE_KINDS.filter((kind) => switches[kind])
}

/** Deduplicates notice kinds and orders them canonically. */
export function normalizePluginNoticeKinds(kinds: readonly PluginNoticeKind[]): PluginNoticeKind[] {
  const picked = new Set(kinds)
  return PLUGIN_NOTICE_KINDS.filter((kind) => picked.has(kind))
}

/** Applies a single switch toggle against the latest live selection, returning canonical order. */
export function togglePluginNoticeKind(
  current: readonly PluginNoticeKind[],
  kind: PluginNoticeKind,
  on: boolean,
): PluginNoticeKind[] {
  const picked = new Set(current)
  if (on) picked.add(kind)
  else picked.delete(kind)
  return PLUGIN_NOTICE_KINDS.filter((item) => picked.has(item))
}

/** Whether two notice-kind lists represent the same selection regardless of order or duplicates. */
export function samePluginNoticeKinds(
  a: readonly PluginNoticeKind[],
  b: readonly PluginNoticeKind[],
): boolean {
  const left = normalizePluginNoticeKinds(a)
  const right = normalizePluginNoticeKinds(b)
  return left.length === right.length && left.every((kind, idx) => kind === right[idx])
}

export interface PluginChannelKindsQueueState {
  /** Live desired selection while a save is in flight; null when idle. */
  pending: readonly PluginNoticeKind[] | null
  /** True while a serialized save loop is running. */
  saving: boolean
  /** Error message from the most recent failed save; cleared on next mutation or success. */
  error: string | null
}

export interface PluginChannelKindsQueue {
  getState(): PluginChannelKindsQueueState
  /** Effective kinds to display: live pending target when saving, else authoritative stored list. */
  effectiveKinds(stored: readonly PluginNoticeKind[]): readonly PluginNoticeKind[]
  /** Toggles one notice kind against the latest live target and persists changes serially. */
  toggle(
    stored: readonly PluginNoticeKind[],
    kind: PluginNoticeKind,
    on: boolean,
  ): Promise<string | null>
  /** Replaces the entire channel selection and persists serially after any in-flight save. */
  replace(
    stored: readonly PluginNoticeKind[],
    kinds: readonly PluginNoticeKind[],
  ): Promise<string | null>
  subscribe(listener: () => void): () => void
  isIdle(): boolean
}

export interface PluginChannelKindsQueueOptions<T> {
  save: (kinds: PluginNoticeKind[]) => Promise<T>
  onSaved?: (result: T, kinds: PluginNoticeKind[]) => void
  formatError?: (error: unknown) => string
  onIdle?: () => void
}

const defaultFormatError = (error: unknown): string =>
  error instanceof Error ? error.message : String(error)

/**
 * Serializes `plugins.setChannelKinds` updates for one plugin channel and merges rapid toggles
 * functionally against the latest target so a second click before the first save returns never
 * overwrites the first choice.
 */
export function createPluginChannelKindsQueue<T = void>(
  options: PluginChannelKindsQueueOptions<T>,
): PluginChannelKindsQueue {
  const formatError = options.formatError ?? defaultFormatError
  let pending: PluginNoticeKind[] | null = null
  let confirmed: PluginNoticeKind[] | null = null
  let dirty = false
  let running = false
  let inFlight: Promise<string | null> | null = null
  let lastError: string | null = null
  const listeners = new Set<() => void>()
  let snapshot: PluginChannelKindsQueueState = {
    pending: null,
    saving: false,
    error: null,
  }

  const emit = (): void => {
    if (
      snapshot.pending === pending &&
      snapshot.saving === running &&
      snapshot.error === lastError
    ) {
      return
    }
    snapshot = { pending, saving: running, error: lastError }
    for (const listener of listeners) listener()
  }

  const checkIdle = (): void => {
    if (!running && listeners.size === 0) {
      options.onIdle?.()
    }
  }

  const flush = async (): Promise<string | null> => {
    let failure: string | null = null
    while (pending !== null && dirty) {
      if (confirmed !== null && samePluginNoticeKinds(pending, confirmed)) {
        dirty = false
        failure = null
        break
      }
      const target = [...pending]
      dirty = false
      try {
        const result = await options.save(target)
        confirmed = target
        failure = null
        options.onSaved?.(result, target)
      } catch (error) {
        failure = formatError(error)
      }
    }
    pending = null
    confirmed = null
    dirty = false
    running = false
    inFlight = null
    lastError = failure
    emit()
    checkIdle()
    return failure
  }

  const enqueue = (
    stored: readonly PluginNoticeKind[],
    next: PluginNoticeKind[],
  ): Promise<string | null> => {
    if (!running) {
      const baseline = normalizePluginNoticeKinds(stored)
      if (samePluginNoticeKinds(baseline, next)) {
        if (lastError !== null) {
          lastError = null
          emit()
        }
        return Promise.resolve(null)
      }
      confirmed = baseline
    }
    pending = next
    dirty = true
    lastError = null
    if (!running) {
      running = true
      emit()
      inFlight = flush()
    } else {
      emit()
    }
    return inFlight!
  }

  return {
    getState: () => snapshot,
    effectiveKinds: (stored) => pending ?? stored,
    toggle: (stored, kind, on) => {
      const current = pending ?? stored
      return enqueue(stored, togglePluginNoticeKind(current, kind, on))
    },
    replace: (stored, kinds) => enqueue(stored, normalizePluginNoticeKinds(kinds)),
    subscribe: (listener) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
        checkIdle()
      }
    },
    isIdle: () => !running && listeners.size === 0,
  }
}

export interface PluginChannelKindsPool<T = void> {
  get(key: string, save: (kinds: PluginNoticeKind[]) => Promise<T>): PluginChannelKindsQueue
  size(): number
}

/** Pool of per-channel queues that auto-prune once their saves complete and no listeners remain. */
export function createPluginChannelKindsPool<T = void>(options?: {
  onSaved?: (result: T, kinds: PluginNoticeKind[]) => void
  formatError?: (error: unknown) => string
}): PluginChannelKindsPool<T> {
  const queues = new Map<string, PluginChannelKindsQueue>()
  return {
    get(key, save) {
      const existing = queues.get(key)
      if (existing) return existing
      const queue = createPluginChannelKindsQueue<T>({
        save,
        onSaved: options?.onSaved,
        formatError: options?.formatError,
        onIdle: () => {
          if (queues.get(key) === queue) queues.delete(key)
        },
      })
      queues.set(key, queue)
      return queue
    },
    size: () => queues.size,
  }
}

/**
 * Plugin channel notice kinds that are still enabled on the channel while turned off in
 * Settings > Notifications, returned in canonical order without duplicates.
 */
export function channelKindsDisabledInSystem(
  channelKinds: readonly PluginNoticeKind[],
  switches: SystemNoticeSwitches,
): PluginNoticeKind[] {
  const picked = new Set(channelKinds)
  return PLUGIN_NOTICE_KINDS.filter((kind) => picked.has(kind) && !switches[kind])
}

/** Whether a plugin channel's selected kinds match Settings > Notifications exactly. */
export function channelKindsMatchSystem(
  channelKinds: readonly PluginNoticeKind[],
  switches: SystemNoticeSwitches,
): boolean {
  const picked = new Set(channelKinds)
  return PLUGIN_NOTICE_KINDS.every((kind) => picked.has(kind) === Boolean(switches[kind]))
}

/** A channel's id in a manifest, which also names what wakes the plugin for its notices. */
export const PLUGIN_CHANNEL_ID = /^[a-z][a-z0-9-]{0,39}$/
/** What a script is told of the channel that wakes it: `channel:` and its id. */
export const PLUGIN_CHANNEL_TRIGGER = 'channel:'
/** The event a channel's notices are delivered as. */
export const PLUGIN_CHANNEL_EVENT = 'channel.notice'

export function channelTrigger(channelId: string): string {
  return `${PLUGIN_CHANNEL_TRIGGER}${channelId}`
}

export const PLUGIN_CHANNEL_LIMITS = {
  /** Channels one plugin declares. */
  channels: 8,
  title: 80,
  description: 300,
  /** The notice's title and text as a script gets them. */
  noticeTitle: 200,
  noticeText: 500,
  /** The words a relayed answer names where the user gave it. */
  from: 60,
} as const

/** What a manifest declares of a channel; the script gets its notices as an event. */
export interface PluginChannelDecl {
  id: string
  /** By language tag, such as `en` and `zh-CN`; at least one. */
  title: PluginTexts
  description?: PluginTexts
}

/**
 * What a script is told of a notice. The text is conversation content, such as a reply's summary,
 * so it comes only with `sessions.content`; a notice that tells nothing of a conversation always
 * has it. A plugin that may relay answers is also told what a permission request asks for, in the
 * shape of the `session.permissionRequested` hook, and the session's title, since an answer is
 * not worth relaying without it.
 */
export interface PluginChannelNotice {
  channel: string
  kind: PluginNoticeKind
  title: string
  text?: string
  /**
   * All of what a finished Routine run said, or its whole error, up to 64 KB; the text beside it is
   * its first line. Comes wherever that text does.
   */
  fullText?: string
  /** For a permission request that may be answered from here: what the answer names it by. */
  request?: {
    id: string
    tool: string
    kind: ToolKind
    command: string | null
    paths: string[]
  }
}

/** The answers a relay may give: allow once, or deny; never always allow. */
export const PLUGIN_RELAY_DECISIONS = ['allow_once', 'deny'] as const
export type PluginRelayDecision = (typeof PLUGIN_RELAY_DECISIONS)[number]

export function isPluginRelayDecision(value: unknown): value is PluginRelayDecision {
  return (PLUGIN_RELAY_DECISIONS as readonly unknown[]).includes(value)
}

/** Where an answer was relayed from, as a permission result keeps it. */
export interface PermissionRelay {
  pluginId: string
  /** The plugin's title. */
  plugin: string
  /** Where the user gave the answer, in the plugin's words; null when it said none. */
  from: string | null
}
