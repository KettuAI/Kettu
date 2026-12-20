// Shared blur-commit draft controller and field commit resolvers for settings inputs.
// Tracks Escape cancellation and active drafts synchronously so blur triggered by Escape never
// commits stale React state, and Enter/blur commits a changed value at most once.

import { AUTOFIX_FAILURES_MAX, AUTOFIX_FAILURES_MIN } from '@shared/autofix'
import { parsePort } from '@shared/remote/address'
import { DEVICE_NAME_CHARS, normalizeDeviceName } from '@shared/remote/device'
import { normalizeHostDisplayName } from '@shared/remote/hosts'
import { normalizeSessionTitleConstraints } from '@shared/settings'
import { isStartedLimit } from '@shared/started-sessions'

export const BOT_CONCURRENT_MIN = 1
export const BOT_CONCURRENT_MAX = 50

export type DraftCommitOutcome = 'clear' | 'keep'

export interface BlurCommitKeyEventLike {
  key: string
  isComposing?: boolean
  keyCode?: number
  stopPropagation: () => void
  blur: () => void
}

export interface BlurCommitDraftController {
  /** Current active draft, or null when displaying the committed value. */
  getDraft(): string | null
  /** True while an Escape cancel is awaiting consumption by its blur event. */
  isCancelled(): boolean
  /** Enters editing mode, preserving any retained non-null draft (such as invalid input). */
  focus(initialValue: string): string
  /** Updates the active draft synchronously as the user types. */
  change(nextValue: string): string
  /** Handles Enter (blur to commit once) and Escape (cancel, revert, and blur without saving). */
  keyDown(event: BlurCommitKeyEventLike): 'ignored' | 'enter' | 'escape'
  /** Consumes a pending Escape cancel or commits the current draft at most once. */
  blur(
    onCommit: (draft: string) => DraftCommitOutcome | void,
  ): 'cancelled' | 'idle' | 'committed' | 'kept'
  /** Clears any active draft and pending cancel flag (e.g. after a confirmation dialog settles). */
  clear(): void
}

/**
 * Creates a synchronous draft controller for inline settings inputs that commit on Enter/blur and
 * revert on Escape. Keeping `draft` and `cancelled` in synchronous mutable state prevents a blur
 * dispatched inside `keyDown('Escape')` from reading a pre-cancel React state closure.
 */
export function createBlurCommitDraftController(
  onDraftChange?: (draft: string | null) => void,
): BlurCommitDraftController {
  let draft: string | null = null
  let cancelled = false
  let committing = false

  const setDraft = (next: string | null): void => {
    if (draft === next) return
    draft = next
    onDraftChange?.(next)
  }

  return {
    getDraft: () => draft,
    isCancelled: () => cancelled,

    focus(initialValue: string): string {
      cancelled = false
      if (draft === null) setDraft(initialValue)
      return draft!
    },

    change(nextValue: string): string {
      cancelled = false
      setDraft(nextValue)
      return nextValue
    },

    keyDown(event: BlurCommitKeyEventLike): 'ignored' | 'enter' | 'escape' {
      if (event.isComposing || event.keyCode === 229) return 'ignored'
      if (event.key === 'Enter') {
        cancelled = false
        event.blur()
        return 'enter'
      }
      if (event.key === 'Escape') {
        event.stopPropagation()
        cancelled = true
        setDraft(null)
        event.blur()
        return 'escape'
      }
      return 'ignored'
    },

    blur(
      onCommit: (draft: string) => DraftCommitOutcome | void,
    ): 'cancelled' | 'idle' | 'committed' | 'kept' {
      if (cancelled) {
        cancelled = false
        setDraft(null)
        return 'cancelled'
      }
      if (committing || draft === null) return 'idle'
      const current = draft
      committing = true
      let outcome: DraftCommitOutcome | void
      try {
        outcome = onCommit(current)
      } finally {
        committing = false
      }
      if (outcome === 'keep') return 'kept'
      if (draft === current) setDraft(null)
      return 'committed'
    },

    clear(): void {
      cancelled = false
      setDraft(null)
    },
  }
}

export type FieldCommitResolution<T> =
  { outcome: 'clear'; changed: true; value: T } | { outcome: DraftCommitOutcome; changed: false }

export function parseStartedLimit(text: string): number | null {
  const trimmed = text.trim()
  if (!/^\d+$/.test(trimmed)) return null
  const value = Number(trimmed)
  return isStartedLimit(value) ? value : null
}

export function resolveStartedLimitCommit(
  draft: string,
  current: number | null,
): FieldCommitResolution<number | null> {
  const trimmed = draft.trim()
  if (trimmed === '') {
    return current !== null
      ? { outcome: 'clear', changed: true, value: null }
      : { outcome: 'clear', changed: false }
  }
  const next = parseStartedLimit(trimmed)
  if (next === null) return { outcome: 'keep', changed: false }
  return next !== current
    ? { outcome: 'clear', changed: true, value: next }
    : { outcome: 'clear', changed: false }
}

export function parseBotMaxConcurrent(text: string): number | null {
  const trimmed = text.trim()
  if (!/^\d+$/.test(trimmed)) return null
  const value = Number(trimmed)
  return Number.isInteger(value) && value >= BOT_CONCURRENT_MIN && value <= BOT_CONCURRENT_MAX
    ? value
    : null
}

export function resolveBotMaxConcurrentCommit(
  draft: string,
  current: number | null,
): FieldCommitResolution<number | null> {
  const trimmed = draft.trim()
  if (trimmed === '') {
    return current !== null
      ? { outcome: 'clear', changed: true, value: null }
      : { outcome: 'clear', changed: false }
  }
  const next = parseBotMaxConcurrent(trimmed)
  if (next === null) return { outcome: 'keep', changed: false }
  return next !== current
    ? { outcome: 'clear', changed: true, value: next }
    : { outcome: 'clear', changed: false }
}

export function parseAutoFixMaxFailures(text: string): number | null {
  const trimmed = text.trim()
  if (!/^\d+$/.test(trimmed)) return null
  const value = Number(trimmed)
  return Number.isInteger(value) && value >= AUTOFIX_FAILURES_MIN && value <= AUTOFIX_FAILURES_MAX
    ? value
    : null
}

export function resolveAutoFixMaxFailuresCommit(
  draft: string,
  current: number,
): FieldCommitResolution<number> {
  const next = parseAutoFixMaxFailures(draft)
  if (draft.trim() !== '' && next === null) return { outcome: 'keep', changed: false }
  if (next !== null && next !== current) {
    return { outcome: 'clear', changed: true, value: next }
  }
  return { outcome: 'clear', changed: false }
}

export function resolveSessionTitleConstraintsCommit(
  draft: string,
  stored: string,
): FieldCommitResolution<string> {
  const next = normalizeSessionTitleConstraints(draft)
  return next !== stored
    ? { outcome: 'clear', changed: true, value: next }
    : { outcome: 'clear', changed: false }
}

export function resolveLocalHostNameCommit(
  currentCustomName: string | null,
  systemName: string,
  draft: string,
): { outcome: 'clear'; changed: boolean; value: string | null } {
  const normalized = normalizeHostDisplayName(draft)
  const value = normalized === null || normalized === systemName ? null : normalized
  return { outcome: 'clear', changed: value !== currentCustomName, value }
}

export function resolveBrowserNameCommit(
  draft: string,
  current: string,
): FieldCommitResolution<string> {
  const next = normalizeDeviceName(draft)
  if (!next || next === current) return { outcome: 'clear', changed: false }
  return { outcome: 'clear', changed: true, value: next }
}

export function resolveDeviceNameCommit(
  draft: string,
  current: string,
): FieldCommitResolution<string> {
  const next = draft.trim()
  if (next === '' || next === current || [...next].length > DEVICE_NAME_CHARS) {
    return { outcome: 'clear', changed: false }
  }
  return { outcome: 'clear', changed: true, value: next }
}

export function resolveDirectPortCommit(
  draft: string,
  currentPort: number | null,
): { outcome: DraftCommitOutcome; askPort: number | null } {
  const next = parsePort(draft)
  if (draft.trim() === '' || next === currentPort) {
    return { outcome: 'clear', askPort: null }
  }
  if (next !== null) return { outcome: 'keep', askPort: next }
  return { outcome: 'keep', askPort: null }
}
