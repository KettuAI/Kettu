// Pure shared helpers for the Prompt Stash floating panel, search filtering, keyboard shortcut
// gating, badge formatting, and active composer target selection.

import { foldBulk, queryWords } from './search-fold'
import { matchesShortcutEvent, type ShortcutKeyEventLike } from './shortcuts'

/** LocalStorage key shared across desktop and web (kept v1 for 100% backward compatibility). */
export const PROMPT_STASH_STORAGE_KEY = 'kettu.prompt-stash.v1'

/** Primary shortcut to slide open or collapse the right-side Prompt Stash drawer (⌘⇧S / Ctrl+Shift+S). */
export const PROMPT_STASH_PANEL_SHORTCUT = 'Mod+Shift+S'

/** Quick shortcut to stash the focused composer's current prompt (avoids Swarm Alt+S and Save Mod+S). */
export const PROMPT_STASH_SHORTCUT = 'Alt+Shift+S'

/** Maximum number of stashed prompt entries retained before oldest entries are evicted. */
export const MAX_STASHED_PROMPTS = 50

/** Maximum UTF-16 byte budget for localStorage persistence of stashed prompts. */
export const MAX_STASH_BYTES = 2 * 1024 * 1024

/** Character length above which a stashed prompt card offers an expand/collapse preview toggle. */
export const STASH_PREVIEW_EXPAND_CHAR_THRESHOLD = 140

/** Line count at or above which a stashed prompt card offers an expand/collapse preview toggle. */
export const STASH_PREVIEW_EXPAND_LINE_THRESHOLD = 3

/** Searchable fields extracted from a stashed prompt entry. */
export interface PromptStashSearchable {
  readonly text: string
  readonly preview?: string
  readonly attachmentNames?: readonly string[]
  readonly artifactTitles?: readonly string[]
  readonly browserLabels?: readonly string[]
}

/** Returns whether every folded query word appears across the entry's text and metadata. */
export function matchesStashedPromptQuery(
  entry: PromptStashSearchable,
  words: readonly string[],
): boolean {
  if (words.length === 0) return true
  const haystackParts: string[] = [entry.text]
  if (entry.preview && entry.preview !== entry.text) haystackParts.push(entry.preview)
  if (entry.attachmentNames?.length) haystackParts.push(...entry.attachmentNames)
  if (entry.artifactTitles?.length) haystackParts.push(...entry.artifactTitles)
  if (entry.browserLabels?.length) haystackParts.push(...entry.browserLabels)
  const haystack = foldBulk(haystackParts.join('\n'))
  return words.every((word) => haystack.includes(word))
}

/** Filters stashed prompts by multi-term case- and accent-insensitive substring matching. */
export function filterStashedPrompts<T>(
  items: readonly T[],
  query: string,
  describe: (item: T) => PromptStashSearchable,
): T[] {
  const words = queryWords(query)
  if (words.length === 0) return [...items]
  return items.filter((item) => matchesStashedPromptQuery(describe(item), words))
}

/** Whether a stashed prompt's text is long enough to warrant an expand/collapse preview toggle. */
export function isLongStashedPrompt(text: string): boolean {
  const trimmed = text.trim()
  if (!trimmed) return false
  if (trimmed.length > STASH_PREVIEW_EXPAND_CHAR_THRESHOLD) return true
  const lineCount = trimmed.split(/\r?\n/).length
  return lineCount >= STASH_PREVIEW_EXPAND_LINE_THRESHOLD
}

/** Formats the subtle count badge on the collapsed right-edge floating ear (`null` when empty). */
export function formatPromptStashBadgeCount(count: number): string | null {
  if (!Number.isFinite(count) || count <= 0) return null
  const whole = Math.floor(count)
  if (whole <= 0) return null
  return whole > 99 ? '99+' : String(whole)
}

/** Validates whether an edited or newly created prompt entry has saveable content. */
export function canSaveStashedPromptText(
  text: string,
  extras?: {
    readonly attachmentCount?: number
    readonly artifactCount?: number
    readonly browserAnnotationCount?: number
  },
): boolean {
  if (text.trim().length > 0) return true
  return (
    (extras?.attachmentCount ?? 0) > 0 ||
    (extras?.artifactCount ?? 0) > 0 ||
    (extras?.browserAnnotationCount ?? 0) > 0
  )
}

/** Checks whether a keyboard event matches the Prompt Stash drawer toggle shortcut (Mod+Shift+S). */
export function isPromptStashPanelShortcutEvent(
  event: ShortcutKeyEventLike & { repeat?: boolean },
  platform: string,
): boolean {
  if (event.isComposing || event.keyCode === 229 || event.repeat) return false
  return matchesShortcutEvent(event, PROMPT_STASH_PANEL_SHORTCUT, platform)
}

export interface PromptStashPanelShortcutContext {
  readonly drawerOpen: boolean
  readonly inTerminal: boolean
  readonly inCodeEditor: boolean
  readonly inTextInput: boolean
  readonly inStashDrawer: boolean
  readonly settingsOpen: boolean
  readonly layerOpen: boolean
  readonly composerVisible: boolean
}

/**
 * Determines whether `Mod+Shift+S` should toggle the floating Prompt Stash drawer:
 * - Always blocked in terminals, code editors, Settings, or when a modal/menu layer is open.
 * - While the drawer is already open, allows closing even if focus is inside the drawer's own
 *   search input or edit textarea.
 * - While closed, requires a conversation/composer view and blocks unrelated form inputs.
 */
export function canTriggerPromptStashPanelShortcut(
  context: PromptStashPanelShortcutContext,
): boolean {
  if (context.inTerminal || context.inCodeEditor || context.settingsOpen || context.layerOpen) {
    return false
  }
  if (context.drawerOpen) {
    return !context.inTextInput || context.inStashDrawer
  }
  return !context.inTextInput && context.composerVisible
}

export type PromptStashEscapeAction =
  'none' | 'cancel-create' | 'cancel-edit' | 'clear-confirm' | 'close'

/** Resolves layered Escape key behavior inside the open Prompt Stash drawer. */
export function resolvePromptStashEscapeAction(state: {
  readonly open: boolean
  readonly creating: boolean
  readonly editingId: string | null
  readonly confirmClear: boolean
}): PromptStashEscapeAction {
  if (!state.open) return 'none'
  if (state.creating) return 'cancel-create'
  if (state.editingId !== null) return 'cancel-edit'
  if (state.confirmClear) return 'clear-confirm'
  return 'close'
}

export interface RegisteredPromptStashTarget<T> {
  readonly target: T
  readonly focused: boolean
  readonly order: number
}

/** Picks the currently focused composer bridge target (newest registration wins ties). */
export function selectActivePromptStashTarget<T>(
  entries: readonly RegisteredPromptStashTarget<T>[],
): T | null {
  let winner: RegisteredPromptStashTarget<T> | null = null
  for (const entry of entries) {
    if (!entry.focused) continue
    if (winner === null || entry.order >= winner.order) {
      winner = entry
    }
  }
  return winner ? winner.target : null
}
