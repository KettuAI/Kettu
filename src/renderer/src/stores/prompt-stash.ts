// Session-scoped Prompt Stash state and local persistence:
// Preserves full draft snapshots (text with `@` mentions, plugin mentions, ready attachments,
// inline quote chips, inline project session mentions, attached artifacts, browser element
// annotations, and session-scoped delegate targets) under the backward-compatible
// `kettu.prompt-stash.v1` key. Entries are isolated per composer `scopeKey` while remaining
// compatible with legacy unscoped (`scopeKey: null`) items. Never auto-sends.

import { create } from 'zustand'
import {
  applyRestoreRemovedStashedPrompts,
  applySwapStashedPrompt,
  botEmptyPromptStashScopeKey,
  countStashedMentions,
  filterStashedPromptsForScope,
  formatStashedPromptFullText,
  formatStashedPromptPreview,
  hasStashableContent,
  isDraftComment,
  isDraftFileComment,
  matchesPromptStashScope,
  MAX_STASH_BYTES,
  MAX_STASHED_PROMPTS,
  migratePromptStashScope as applyMigratePromptStashScope,
  normalizePromptStashScopeKey,
  normalizeStashedPromptInput,
  parseStashedPrompts,
  partitionAttachmentsForHost,
  partitionClearStashedPromptsForScope,
  partitionRemoveStashedPromptsByScope,
  partitionRemoveStashedPromptsForBot,
  PROMPT_STASH_SHORTCUT,
  PROMPT_STASH_STORAGE_KEY,
  resolveBotChatSessionId,
  resolveRestoredComments,
  resolveRestoredDelegateTarget,
  serializeStashedPrompts,
  type DraftComment,
  type DraftFileComment,
  type StashedPrompt,
  type StashedPromptInput,
} from '@shared/prompt-stash'
import { readJson, removeKey, writeRaw } from '@renderer/lib/storage'

export {
  botEmptyPromptStashScopeKey,
  countStashedMentions,
  filterStashedPromptsForScope,
  formatStashedPromptFullText,
  formatStashedPromptPreview,
  hasStashableContent,
  isDraftComment,
  isDraftFileComment,
  matchesPromptStashScope,
  MAX_STASH_BYTES,
  MAX_STASHED_PROMPTS,
  parseStashedPrompts,
  partitionAttachmentsForHost,
  PROMPT_STASH_SHORTCUT,
  PROMPT_STASH_STORAGE_KEY,
  resolveBotChatSessionId,
  resolveRestoredComments,
  resolveRestoredDelegateTarget,
  serializeStashedPrompts,
  type DraftComment,
  type DraftFileComment,
  type StashedPrompt,
  type StashedPromptInput,
}

interface PersistedPromptStash {
  version: 1
  items: StashedPrompt[]
}

interface PromptStashStore {
  /** All stashed prompt entries in reverse chronological order (newest first). */
  items: readonly StashedPrompt[]
}

function nextStashId(used: ReadonlySet<string>): string {
  for (let attempt = 0; attempt < 8; attempt++) {
    const random =
      typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID().replace(/-/g, '').slice(0, 12)
        : Math.random().toString(36).slice(2, 14)
    const id = `stash_${random}`
    if (!used.has(id)) return id
  }
  let index = 1
  while (used.has(`stash_${index}`)) index++
  return `stash_${index}`
}

function loadFromStorage(): StashedPrompt[] {
  return parseStashedPrompts(readJson<unknown>(PROMPT_STASH_STORAGE_KEY, null))
}

function persistItems(
  items: readonly StashedPrompt[],
  options?: { allowEviction?: boolean },
): {
  kept: StashedPrompt[]
  evicted: StashedPrompt[]
  persisted: boolean
} {
  if (items.length === 0) {
    return { kept: [], evicted: [], persisted: removeKey(PROMPT_STASH_STORAGE_KEY) }
  }
  if (options?.allowEviction === false) {
    const raw = JSON.stringify({ version: 1, items: [...items] } satisfies PersistedPromptStash)
    const persisted = raw.length * 2 <= MAX_STASH_BYTES && writeRaw(PROMPT_STASH_STORAGE_KEY, raw)
    return { kept: [...items], evicted: [], persisted }
  }
  const { raw, kept, evicted } = serializeStashedPrompts(items)
  if (raw.length * 2 <= MAX_STASH_BYTES && writeRaw(PROMPT_STASH_STORAGE_KEY, raw)) {
    return { kept, evicted, persisted: true }
  }
  // Retry trimming older items if localStorage quota is tight so the newest stash survives.
  const trimmed = [...kept]
  const extraEvicted: StashedPrompt[] = []
  while (trimmed.length > 1) {
    const oldest = trimmed.pop()
    if (oldest) extraEvicted.push(oldest)
    const retry = JSON.stringify({ version: 1, items: trimmed } satisfies PersistedPromptStash)
    if (retry.length * 2 <= MAX_STASH_BYTES && writeRaw(PROMPT_STASH_STORAGE_KEY, retry)) {
      return { kept: trimmed, evicted: [...evicted, ...extraEvicted], persisted: true }
    }
  }
  return { kept, evicted, persisted: false }
}

export const usePromptStashStore = create<PromptStashStore>()(() => ({
  items: loadFromStorage(),
}))

/** Reads all stashed entries across all scopes (newest first). */
export function stashedPrompts(): readonly StashedPrompt[] {
  return usePromptStashStore.getState().items
}

/** Reads stashed entries visible to `scopeKey` (own scope + legacy unscoped `scopeKey: null` items). */
export function stashedPromptsForScope(scopeKey: string | null | undefined): StashedPrompt[] {
  return filterStashedPromptsForScope(usePromptStashStore.getState().items, scopeKey)
}

/** Collects all attachment IDs retained by stashed prompts grouped by hostId for startup TTL renewal. */
export function stashedAttachmentIdsByHost(): Map<string | null, string[]> {
  const byHost = new Map<string | null, string[]>()
  for (const entry of stashedPrompts()) {
    for (const { attachment, hostId } of entry.attachments) {
      const target = hostId ?? null
      const ids = byHost.get(target) ?? []
      if (!ids.includes(attachment.id)) ids.push(attachment.id)
      byHost.set(target, ids)
    }
  }
  return byHost
}

/** Reloads stashed prompts from localStorage (used for cross-tab storage synchronization). */
export function reloadStashedPrompts(): readonly StashedPrompt[] {
  const next = loadFromStorage()
  usePromptStashStore.setState({ items: next })
  return next
}

export interface StashPromptOptions {
  /**
   * When true, leave the stash untouched and report failure if localStorage persistence fails,
   * preventing callers that clear a persisted draft from downgrading it to volatile memory.
   */
  requirePersist?: boolean
}

export interface StashPromptResult {
  entry: StashedPrompt | null
  evicted: StashedPrompt[]
  persisted: boolean
}

/** Pushes a prompt snapshot onto the top of the stash and persists it; ignores empty payloads. */
export function stashPrompt(
  input: StashedPromptInput,
  now = Date.now(),
  options?: StashPromptOptions,
): StashPromptResult {
  const normalized = normalizeStashedPromptInput(input)
  if (!hasStashableContent(normalized)) {
    return { entry: null, evicted: [], persisted: true }
  }
  const current = usePromptStashStore.getState().items
  const usedIds = new Set(current.map((item) => item.id))
  const entry: StashedPrompt = {
    id: nextStashId(usedIds),
    createdAt: now,
    ...normalized,
  }
  const combined = [entry, ...current]
  const overflow = combined.slice(MAX_STASHED_PROMPTS)
  const bounded = combined.slice(0, MAX_STASHED_PROMPTS)
  const { kept, evicted, persisted } = persistItems(bounded)
  if (!persisted && options?.requirePersist) {
    return { entry: null, evicted: [], persisted: false }
  }
  usePromptStashStore.setState({ items: kept })
  return {
    entry,
    evicted: persisted ? [...overflow, ...evicted] : [],
    persisted,
  }
}

export interface TakeStashResult {
  entry: StashedPrompt | null
  persisted: boolean
}

/** Extracts and removes a stashed entry by ID (enforcing scope compatibility when `scopeKey` is supplied). */
export function takeStashedPrompt(id: string, scopeKey?: string | null): TakeStashResult {
  const current = usePromptStashStore.getState().items
  const target = current.find((item) => item.id === id) ?? null
  if (!target) return { entry: null, persisted: true }
  const normalizedScope = normalizePromptStashScopeKey(scopeKey)
  if (normalizedScope !== null && !matchesPromptStashScope(target, normalizedScope)) {
    return { entry: null, persisted: true }
  }
  const remaining = current.filter((item) => item.id !== id)
  const { kept, persisted } = persistItems(remaining, { allowEviction: false })
  usePromptStashStore.setState({ items: kept })
  return { entry: target, persisted }
}

export interface SwapStashResult {
  restored: StashedPrompt | null
  stashed: StashedPrompt | null
  evicted: StashedPrompt[]
  persisted: boolean
}

/**
 * Atomic swap: takes `id` to restore into the composer while pushing the composer's current draft
 * onto the top of the stash under `currentInput.scopeKey`. Enforces scope isolation, preserves
 * every other session's stashed items, and rolls back without mutating the stash if persistence
 * fails so callers never overwrite an already-persisted draft.
 */
export function swapStashedPrompt(
  id: string,
  currentInput: StashedPromptInput,
  now = Date.now(),
): SwapStashResult {
  const current = usePromptStashStore.getState().items
  const normalized = normalizeStashedPromptInput(currentInput)
  const replacement: StashedPrompt | null = hasStashableContent(normalized)
    ? {
        id: nextStashId(new Set(current.map((item) => item.id))),
        createdAt: now,
        ...normalized,
      }
    : null
  const result = applySwapStashedPrompt(current, id, replacement, normalized.scopeKey)
  if (!result.restored) {
    return { restored: null, stashed: null, evicted: [], persisted: true }
  }
  const { kept, evicted, persisted } = persistItems(result.kept, {
    allowEviction: replacement !== null,
  })
  if (!persisted) {
    return { restored: null, stashed: null, evicted: [], persisted: false }
  }
  usePromptStashStore.setState({ items: kept })
  return {
    restored: result.restored,
    stashed: result.stashed,
    evicted: [...result.overflow, ...evicted],
    persisted: true,
  }
}

export interface RemoveStashResult {
  removed: StashedPrompt | null
  persisted: boolean
}

/** Removes a single stashed entry by ID and returns it so callers can clean up orphan attachments. */
export function removeStashedPrompt(id: string): RemoveStashResult {
  const current = usePromptStashStore.getState().items
  const removed = current.find((item) => item.id === id) ?? null
  if (!removed) return { removed: null, persisted: true }
  const remaining = current.filter((item) => item.id !== id)
  const { kept, persisted } = persistItems(remaining, { allowEviction: false })
  if (!persisted) return { removed: null, persisted: false }
  usePromptStashStore.setState({ items: kept })
  return { removed, persisted: true }
}

/** Re-inserts previously removed entries (used by Undo toasts) while preserving chronological order. */
export function restoreRemovedStashedPrompts(entries: readonly StashedPrompt[]): {
  evicted: StashedPrompt[]
  persisted: boolean
} {
  if (entries.length === 0) return { evicted: [], persisted: true }
  const current = usePromptStashStore.getState().items
  const { kept: merged, overflow } = applyRestoreRemovedStashedPrompts(current, entries)
  const { kept, evicted, persisted } = persistItems(merged)
  usePromptStashStore.setState({ items: kept })
  return { evicted: persisted ? [...overflow, ...evicted] : [], persisted }
}

/**
 * Clears all stashed entries visible in `scopeKey`'s tray (items bound to `scopeKey` plus legacy
 * unscoped entries) without affecting other sessions.
 */
export function clearStashedPromptsForScope(scopeKey: string): {
  removed: StashedPrompt[]
  persisted: boolean
} {
  const current = usePromptStashStore.getState().items
  const { remaining, removed } = partitionClearStashedPromptsForScope(current, scopeKey)
  if (removed.length === 0) return { removed: [], persisted: true }
  const { kept, persisted } = persistItems(remaining, { allowEviction: false })
  if (!persisted) return { removed: [], persisted: false }
  usePromptStashStore.setState({ items: kept })
  return { removed, persisted: true }
}

/**
 * Removes ONLY entries strictly owned by `scopeKey` (called when deleting a session), preserving
 * other sessions' entries and legacy unscoped entries.
 */
export function removeStashedPromptsByScope(scopeKey: string): {
  removed: StashedPrompt[]
  persisted: boolean
} {
  const current = usePromptStashStore.getState().items
  const { remaining, removed } = partitionRemoveStashedPromptsByScope(current, scopeKey)
  if (removed.length === 0) return { removed: [], persisted: true }
  const { kept, persisted } = persistItems(remaining, { allowEviction: false })
  usePromptStashStore.setState({ items: kept })
  return { removed, persisted }
}

/**
 * Atomically migrates all stashed entries strictly owned by `fromScope` to `toScope` (for example,
 * when an empty Bot composer creates its first session), keeping other scopes and legacy unscoped
 * entries untouched.
 */
export function migratePromptStashScope(
  fromScope: string,
  toScope: string,
): {
  migrated: number
  evicted: StashedPrompt[]
  persisted: boolean
} {
  const current = usePromptStashStore.getState().items
  const { items, migrated } = applyMigratePromptStashScope(current, fromScope, toScope)
  if (migrated === 0) return { migrated: 0, evicted: [], persisted: true }
  const { kept, evicted, persisted } = persistItems(items)
  usePromptStashStore.setState({ items: kept })
  return { migrated, evicted: persisted ? evicted : [], persisted }
}

/**
 * Removes all stashed entries owned by a deleted Bot's empty draft scopes (`bot:<botId>` and
 * `bot:<botId>:*`) and any listed Bot chat session scopes, preserving other Bots, unrelated
 * sessions, and legacy unscoped entries.
 */
export function removeStashedPromptsForBot(
  botId: string,
  sessionIds?: readonly (string | null | undefined)[],
): {
  removed: StashedPrompt[]
  persisted: boolean
} {
  const current = usePromptStashStore.getState().items
  const { remaining, removed } = partitionRemoveStashedPromptsForBot(current, botId, sessionIds)
  if (removed.length === 0) return { removed: [], persisted: true }
  const { kept, persisted } = persistItems(remaining, { allowEviction: false })
  usePromptStashStore.setState({ items: kept })
  return { removed, persisted }
}
