// Settings values, title collapsing, and active-toast controller for in-window attention notices.
// Kept renderer-free so duration mapping, collapsing, dismiss-all, and auto-dismiss on open are
// verified directly under fake timers without a DOM.

import { attentionNoticeKey, type AttentionNotice } from './attention'

/** Presets for how long an in-window attention notice stays on screen. */
export const IN_APP_TOAST_DURATIONS = ['6s', '15s', '30s', 'manual'] as const
export type InAppToastDuration = (typeof IN_APP_TOAST_DURATIONS)[number]

/** Default in-window attention notice duration (matches the original 6-second timeout). */
export const DEFAULT_IN_APP_TOAST_DURATION: InAppToastDuration = '6s'

/** Default timeout for non-attention `eventToast` calls such as background import feedback. */
export const DEFAULT_EVENT_TOAST_DURATION_MS = 6_000

const DURATION_MS: Readonly<Record<InAppToastDuration, number>> = {
  '6s': 6_000,
  '15s': 15_000,
  '30s': 30_000,
  manual: Infinity,
}

/** Type guard for persisted or synced `notifications.toastDuration` values. */
export function isInAppToastDuration(value: unknown): value is InAppToastDuration {
  return typeof value === 'string' && (IN_APP_TOAST_DURATIONS as readonly string[]).includes(value)
}

/** Resolves a `notifications.toastDuration` setting to milliseconds (`Infinity` for `manual`). */
export function inAppToastDurationMs(duration: InAppToastDuration): number {
  return DURATION_MS[duration]
}

/** Maximum number of session titles named explicitly when several notices merge into one toast. */
export const MAX_MERGED_TITLES = 3

/**
 * Maximum visual width (narrow character = 1, wide CJK/fullwidth/emoji character = 2) kept per
 * session title inside a merged list so one long title cannot push the rest past the line clamp.
 */
export const MAX_MERGED_TITLE_WIDTH = 32

function charWidth(codePoint: number): number {
  return (codePoint >= 0x1100 && codePoint <= 0x115f) ||
    (codePoint >= 0x2e80 && codePoint <= 0xa4cf) ||
    (codePoint >= 0xac00 && codePoint <= 0xd7a3) ||
    (codePoint >= 0xf900 && codePoint <= 0xfaff) ||
    (codePoint >= 0xfe10 && codePoint <= 0xfe6f) ||
    (codePoint >= 0xff00 && codePoint <= 0xff60) ||
    (codePoint >= 0xffe0 && codePoint <= 0xffe6) ||
    (codePoint >= 0x1f300 && codePoint <= 0x1faff) ||
    (codePoint >= 0x20000 && codePoint <= 0x3ffff)
    ? 2
    : 1
}

/** Collapses whitespace and clips a session title for compact display in a merged toast list. */
export function clipMergedTitle(raw: string, maxWidth = MAX_MERGED_TITLE_WIDTH): string {
  const normalized = raw.replace(/\s+/g, ' ').trim()
  if (normalized.length === 0) return ''
  let total = 0
  for (const ch of normalized) total += charWidth(ch.codePointAt(0)!)
  if (total <= maxWidth) return normalized
  const budget = Math.max(1, maxWidth - 1)
  let used = 0
  let out = ''
  for (const ch of normalized) {
    const width = charWidth(ch.codePointAt(0)!)
    if (used + width > budget) break
    out += ch
    used += width
  }
  return `${out.trimEnd()}…`
}

/** Splits merged titles into the named prefix (up to `MAX_MERGED_TITLES`) and overflow count. */
export function collapseMergedTitles(
  titles: readonly string[],
  maxTitles = MAX_MERGED_TITLES,
  maxWidth = MAX_MERGED_TITLE_WIDTH,
): { visible: string[]; overflowCount: number } {
  const clipped = titles.map((title) => clipMergedTitle(title, maxWidth)).filter(Boolean)
  const visible = clipped.slice(0, maxTitles)
  return {
    visible,
    overflowCount: Math.max(0, titles.length - visible.length),
  }
}

export type AttentionToastId = string | number

/** Payload passed to the UI toaster when rendering or updating the collapsed attention toast. */
export interface AttentionToastRenderPayload {
  id?: AttentionToastId
  notices: readonly AttentionNotice[]
  latest: AttentionNotice
  hasMultiple: boolean
  durationMs: number
}

export interface AttentionToastControllerDeps {
  getDuration: () => InAppToastDuration
  isVisible: (notice: AttentionNotice) => boolean
  show: (payload: AttentionToastRenderPayload, onClosed: () => void) => AttentionToastId
  dismiss: (id: AttentionToastId) => void
}

export interface AttentionToastController {
  /** Adds or updates a notice in the active toast; returns false when suppressed as already visible. */
  push: (notice: AttentionNotice) => boolean
  /** Removes any tracked notices whose session or task is now visible, updating or dismissing the toast. */
  pruneVisible: () => boolean
  /** Removes one tracked notice by key, updating or dismissing the toast. */
  removeKey: (key: string) => boolean
  /** Dismisses the active attention toast and clears all merged notices at once. */
  dismissAll: () => boolean
  /** Snapshot of the currently active attention toast, or null when none is shown. */
  activeState: () => { id: AttentionToastId; keys: string[]; durationMs: number } | null
}

/**
 * Coordinates the single merged in-window attention toast:
 * - maps the configured `toastDuration` to ms (`Infinity` for `manual`),
 * - collapses multiple notices into one toast id so notices never fill the window,
 * - removes notices automatically once their session or task opens,
 * - supports dismissing all merged notices at once,
 * - applies setting changes to subsequent notices while leaving an already-open toast untouched.
 */
export function createAttentionToastController(
  deps: AttentionToastControllerDeps,
): AttentionToastController {
  let shown: {
    id: AttentionToastId
    notices: Map<string, AttentionNotice>
    durationMs: number
  } | null = null

  const render = (notices: Map<string, AttentionNotice>, durationMs: number): void => {
    const list = [...notices.values()]
    const latest = list[list.length - 1]
    if (!latest) {
      if (shown) {
        const prevId = shown.id
        shown = null
        deps.dismiss(prevId)
      }
      return
    }
    const existingId = shown?.id
    const id = deps.show(
      {
        ...(existingId !== undefined && { id: existingId }),
        notices: list,
        latest,
        hasMultiple: list.length > 1,
        durationMs,
      },
      () => {
        if (shown?.id === id) shown = null
      },
    )
    shown = { id, notices, durationMs }
  }

  const push = (notice: AttentionNotice): boolean => {
    if (deps.isVisible(notice)) return false
    const notices = shown?.notices ?? new Map<string, AttentionNotice>()
    const key = attentionNoticeKey(notice)
    // A newer notice for the same session or workflow task replaces its older one and moves last.
    notices.delete(key)
    notices.set(key, notice)
    const durationMs = inAppToastDurationMs(deps.getDuration())
    render(notices, durationMs)
    return true
  }

  const pruneVisible = (): boolean => {
    if (!shown) return false
    let removed = false
    for (const [key, notice] of [...shown.notices.entries()]) {
      if (deps.isVisible(notice)) {
        shown.notices.delete(key)
        removed = true
      }
    }
    if (!removed) return false
    render(shown.notices, shown.durationMs)
    return true
  }

  const removeKey = (key: string): boolean => {
    if (!shown || !shown.notices.has(key)) return false
    shown.notices.delete(key)
    render(shown.notices, shown.durationMs)
    return true
  }

  const dismissAll = (): boolean => {
    if (!shown) return false
    const prevId = shown.id
    shown = null
    deps.dismiss(prevId)
    return true
  }

  const activeState = () =>
    shown ? { id: shown.id, keys: [...shown.notices.keys()], durationMs: shown.durationMs } : null

  return { push, pruneVisible, removeKey, dismissAll, activeState }
}
