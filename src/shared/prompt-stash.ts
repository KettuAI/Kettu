// Pure shared helpers for session-scoped Prompt Stash: storage constants, scope isolation with
// legacy unscoped backward compatibility, atomic swap/clear/delete transitions, and shortcut
// matching / focus isolation for the single dual-purpose `Alt+Shift+S` shortcut.

import { matchesShortcutEvent, type ShortcutKeyEventLike } from './shortcuts'

/** LocalStorage key shared across desktop and web (kept v1 for 100% backward compatibility). */
export const PROMPT_STASH_STORAGE_KEY = 'kettu.prompt-stash.v1'

/** Dual-purpose shortcut: stash active draft when non-empty, or toggle this composer's stash tray when empty. */
export const PROMPT_STASH_SHORTCUT = 'Alt+Shift+S'

/** Maximum number of stashed prompt entries retained before oldest entries are evicted. */
export const MAX_STASHED_PROMPTS = 50

/** Maximum UTF-16 byte budget for localStorage persistence of stashed prompts. */
export const MAX_STASH_BYTES = 2 * 1024 * 1024

/** Character length above which a stashed prompt item offers an expand/collapse preview toggle. */
export const STASH_PREVIEW_EXPAND_CHAR_THRESHOLD = 140

/** Line count at or above which a stashed prompt item offers an expand/collapse preview toggle. */
export const STASH_PREVIEW_EXPAND_LINE_THRESHOLD = 3

/** Minimal shape required by pure scope-isolation and list-transition helpers. */
export interface ScopedStashedPrompt {
  readonly id: string
  readonly createdAt: number
  readonly scopeKey?: string | null
}

/**
 * Normalizes a persisted or caller-supplied scope key: non-empty strings stay exact (preserving
 * path characters in draft keys), while missing, non-string, or whitespace-only values map to
 * `null` (legacy global/unscoped entry).
 */
export function normalizePromptStashScopeKey(scopeKey: unknown): string | null {
  if (typeof scopeKey !== 'string') return null
  return scopeKey.trim().length > 0 ? scopeKey : null
}

/**
 * Returns whether an entry belongs to `scopeKey` or is a legacy unscoped entry (`scopeKey: null`)
 * that remains visible across composers until restored or deleted.
 */
export function matchesPromptStashScope(
  entry: Pick<ScopedStashedPrompt, 'scopeKey'>,
  scopeKey: string | null | undefined,
): boolean {
  const itemScope = normalizePromptStashScopeKey(entry.scopeKey)
  if (itemScope === null) return true
  const targetScope = normalizePromptStashScopeKey(scopeKey)
  return targetScope !== null && itemScope === targetScope
}

/** Filters stashed prompts visible in a given composer scope (own scope + legacy unscoped items). */
export function filterStashedPromptsForScope<T extends Pick<ScopedStashedPrompt, 'scopeKey'>>(
  items: readonly T[],
  scopeKey: string | null | undefined,
): T[] {
  return items.filter((item) => matchesPromptStashScope(item, scopeKey))
}

/**
 * Clears all entries currently visible in `scopeKey`'s tray (items bound to `scopeKey` plus any
 * legacy unscoped `scopeKey: null` items), while keeping every other session's scoped items intact.
 */
export function partitionClearStashedPromptsForScope<
  T extends Pick<ScopedStashedPrompt, 'scopeKey'>,
>(items: readonly T[], scopeKey: string): { remaining: T[]; removed: T[] } {
  const targetScope = normalizePromptStashScopeKey(scopeKey)
  if (targetScope === null) {
    return { remaining: [...items], removed: [] }
  }
  const remaining: T[] = []
  const removed: T[] = []
  for (const item of items) {
    if (matchesPromptStashScope(item, targetScope)) removed.push(item)
    else remaining.push(item)
  }
  return { remaining, removed }
}

/**
 * Removes ONLY entries strictly owned by `scopeKey` (used when deleting a session), leaving both
 * other sessions' entries and legacy unscoped (`scopeKey: null`) entries untouched.
 */
export function partitionRemoveStashedPromptsByScope<
  T extends Pick<ScopedStashedPrompt, 'scopeKey'>,
>(items: readonly T[], scopeKey: string): { remaining: T[]; removed: T[] } {
  const targetScope = normalizePromptStashScopeKey(scopeKey)
  if (targetScope === null) {
    return { remaining: [...items], removed: [] }
  }
  const remaining: T[] = []
  const removed: T[] = []
  for (const item of items) {
    if (normalizePromptStashScopeKey(item.scopeKey) === targetScope) removed.push(item)
    else remaining.push(item)
  }
  return { remaining, removed }
}

/**
 * Pure atomic swap: extracts `id` (enforcing scope compatibility when `scopeKey` is provided) and
 * optionally pushes `replacement` onto the top of the list without disturbing other sessions'
 * entries.
 */
export function applySwapStashedPrompt<T extends ScopedStashedPrompt>(
  items: readonly T[],
  id: string,
  replacement: T | null,
  scopeKey?: string | null,
  maxEntries = MAX_STASHED_PROMPTS,
): { restored: T | null; stashed: T | null; kept: T[]; overflow: T[] } {
  const restored = items.find((item) => item.id === id) ?? null
  if (!restored) {
    return { restored: null, stashed: null, kept: [...items], overflow: [] }
  }
  const targetScope = normalizePromptStashScopeKey(scopeKey)
  if (targetScope !== null && !matchesPromptStashScope(restored, targetScope)) {
    return { restored: null, stashed: null, kept: [...items], overflow: [] }
  }
  const remaining = items.filter((item) => item.id !== id)
  if (!replacement) {
    return { restored, stashed: null, kept: remaining, overflow: [] }
  }
  const combined = [replacement, ...remaining]
  return {
    restored,
    stashed: replacement,
    kept: combined.slice(0, maxEntries),
    overflow: combined.slice(maxEntries),
  }
}

/**
 * Re-inserts removed entries (for Undo after single delete or scoped clear), skipping duplicates
 * and preserving newest-first `createdAt` ordering within the entry cap.
 */
export function applyRestoreRemovedStashedPrompts<T extends ScopedStashedPrompt>(
  items: readonly T[],
  restoredEntries: readonly T[],
  maxEntries = MAX_STASHED_PROMPTS,
): { kept: T[]; overflow: T[] } {
  if (restoredEntries.length === 0) {
    return { kept: [...items], overflow: [] }
  }
  const existingIds = new Set(items.map((item) => item.id))
  const toRestore = restoredEntries.filter((entry) => !existingIds.has(entry.id))
  if (toRestore.length === 0) {
    return { kept: [...items], overflow: [] }
  }
  const merged = [...toRestore, ...items].sort((a, b) => b.createdAt - a.createdAt)
  return {
    kept: merged.slice(0, maxEntries),
    overflow: merged.slice(maxEntries),
  }
}

/** Whether a stashed prompt's text is long enough to warrant an expand/collapse preview toggle. */
export function isLongStashedPrompt(text: string): boolean {
  const trimmed = text.trim()
  if (!trimmed) return false
  if (trimmed.length > STASH_PREVIEW_EXPAND_CHAR_THRESHOLD) return true
  const lineCount = trimmed.split(/\r?\n/).length
  return lineCount >= STASH_PREVIEW_EXPAND_LINE_THRESHOLD
}

/** Checks whether a keyboard event matches the Prompt Stash shortcut (`Alt+Shift+S`). */
export function isPromptStashShortcutEvent(
  event: ShortcutKeyEventLike & { repeat?: boolean },
  platform: string,
): boolean {
  if (event.isComposing || event.keyCode === 229 || event.repeat) return false
  return matchesShortcutEvent(event, PROMPT_STASH_SHORTCUT, platform)
}

export interface PromptStashShortcutContext {
  readonly inTerminal: boolean
  readonly inCodeEditor: boolean
  readonly inTextInput?: boolean
  readonly settingsOpen: boolean
  readonly layerOpen: boolean
  readonly composerVisible: boolean
}

/**
 * Determines whether `Alt+Shift+S` may trigger prompt stash / tray toggle: strictly isolated from
 * terminals, code editors, unrelated form inputs, Settings, and open top-layer dialogs/menus.
 */
export function canTriggerPromptStashShortcut(context: PromptStashShortcutContext): boolean {
  return (
    !context.inTerminal &&
    !context.inCodeEditor &&
    !context.inTextInput &&
    !context.settingsOpen &&
    !context.layerOpen &&
    context.composerVisible
  )
}

export type PromptStashEscapeAction = 'none' | 'clear-confirm' | 'close'

/** Resolves layered Escape key behavior inside the open Prompt Stash tray. */
export function resolvePromptStashEscapeAction(state: {
  readonly open: boolean
  readonly confirmClear: boolean
}): PromptStashEscapeAction {
  if (!state.open) return 'none'
  if (state.confirmClear) return 'clear-confirm'
  return 'close'
}
