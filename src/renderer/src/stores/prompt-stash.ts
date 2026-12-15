// Session-scoped Prompt Stash state and local persistence:
// Preserves full draft snapshots (text with `@` mentions, plugin mentions, ready attachments,
// inline quote chips, attached artifacts, and browser element annotations) under the backward-
// compatible `kettu.prompt-stash.v1` key. Entries are isolated per composer `scopeKey` while
// remaining compatible with legacy unscoped (`scopeKey: null`) items. Never auto-sends.

import { create } from 'zustand'
import { ATTACHMENT_LIMIT } from '@shared/attachments'
import {
  browserAnnotationKey,
  isBrowserElementAnnotation,
  MAX_BROWSER_ANNOTATIONS,
  type BrowserElementAnnotation,
} from '@shared/browser'
import { PLUGIN_REF_LIMITS, type PluginMentionRef } from '@shared/plugin-refs'
import {
  applyRestoreRemovedStashedPrompts,
  applySwapStashedPrompt,
  filterStashedPromptsForScope,
  matchesPromptStashScope,
  MAX_STASH_BYTES,
  MAX_STASHED_PROMPTS,
  normalizePromptStashScopeKey,
  partitionClearStashedPromptsForScope,
  partitionRemoveStashedPromptsByScope,
  PROMPT_STASH_SHORTCUT,
  PROMPT_STASH_STORAGE_KEY,
} from '@shared/prompt-stash'
import { readJson, removeKey, writeRaw } from '@renderer/lib/storage'
import {
  hasMessage,
  isAttachedArtifact,
  isDraftQuote,
  isPluginMentionRef,
  isSavedAttachment,
  type AttachedArtifact,
  type DraftQuote,
  type SavedAttachment,
} from '@renderer/features/session/composer/drafts'
import {
  findQuoteTokens,
  referencedDraftQuotes,
} from '@renderer/features/session/composer/draft-quotes'
import { normalizeLineBreaks } from '@renderer/features/session/composer/editor-selection'

export {
  filterStashedPromptsForScope,
  matchesPromptStashScope,
  MAX_STASH_BYTES,
  MAX_STASHED_PROMPTS,
  PROMPT_STASH_SHORTCUT,
  PROMPT_STASH_STORAGE_KEY,
}

/** Snapshot of a single stashed prompt entry. */
export interface StashedPrompt {
  id: string
  createdAt: number
  /** Composer draft scope key (`sessionId`, `new:*`, `bot:*`); `null` for legacy unscoped items. */
  scopeKey?: string | null
  text: string
  attachments: SavedAttachment[]
  mentions: PluginMentionRef[]
  quotes: DraftQuote[]
  artifacts: AttachedArtifact[]
  browserAnnotations: BrowserElementAnnotation[]
}

/** Input payload written into Prompt Stash. */
export interface StashedPromptInput {
  /** Composer draft scope key for isolation; omitted/`null` creates a legacy unscoped entry. */
  scopeKey?: string | null
  text: string
  attachments: readonly SavedAttachment[]
  mentions: readonly PluginMentionRef[]
  quotes: readonly DraftQuote[]
  artifacts: readonly AttachedArtifact[]
  browserAnnotations: readonly BrowserElementAnnotation[]
}

interface PersistedPromptStash {
  version: 1
  items: StashedPrompt[]
}

interface PromptStashStore {
  /** All stashed prompt entries in reverse chronological order (newest first). */
  items: readonly StashedPrompt[]
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

// Match standalone `@` mentions (excluding email addresses preceded by alphanumeric characters).
const INLINE_MENTION_RE = /(?:^|[\s([{"'“‘，。、：；！？])[@\uFF20]([^\s@]+)/g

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

function dedupeAttachments(items: readonly SavedAttachment[]): SavedAttachment[] {
  const seen = new Set<string>()
  const out: SavedAttachment[] = []
  for (const item of items) {
    if (seen.has(item.attachment.id)) continue
    seen.add(item.attachment.id)
    out.push(item)
    if (out.length >= ATTACHMENT_LIMIT) break
  }
  return out
}

function dedupeMentions(items: readonly PluginMentionRef[], text: string): PluginMentionRef[] {
  const seen = new Set<string>()
  const out: PluginMentionRef[] = []
  for (const item of items) {
    if (!text.includes(`@${item.word}`) && !text.includes(`\uFF20${item.word}`)) continue
    if (seen.has(item.word)) continue
    seen.add(item.word)
    out.push(item)
    if (out.length >= PLUGIN_REF_LIMITS.perMessage) break
  }
  return out
}

function dedupeArtifacts(items: readonly AttachedArtifact[]): AttachedArtifact[] {
  const seen = new Set<string>()
  const out: AttachedArtifact[] = []
  for (const item of items) {
    if (seen.has(item.id)) continue
    seen.add(item.id)
    out.push(item)
  }
  return out
}

function dedupeBrowserAnnotations(
  items: readonly BrowserElementAnnotation[],
): BrowserElementAnnotation[] {
  const seen = new Set<string>()
  const out: BrowserElementAnnotation[] = []
  for (const item of items) {
    const key = browserAnnotationKey(item)
    if (seen.has(key)) continue
    seen.add(key)
    out.push(item)
    if (out.length >= MAX_BROWSER_ANNOTATIONS) break
  }
  return out
}

function normalizeInput(input: StashedPromptInput): Omit<StashedPrompt, 'id' | 'createdAt'> {
  const scopeKey = normalizePromptStashScopeKey(input.scopeKey)
  const text = normalizeLineBreaks(input.text)
  const attachments = dedupeAttachments(input.attachments)
  const mentions = dedupeMentions(input.mentions, text)
  const quotes = referencedDraftQuotes(text, input.quotes)
  const artifacts = dedupeArtifacts(input.artifacts)
  const browserAnnotations = dedupeBrowserAnnotations(input.browserAnnotations)
  return {
    scopeKey,
    text,
    attachments,
    mentions,
    quotes,
    artifacts,
    browserAnnotations,
  }
}

/** Whether an input payload contains stashable content (non-empty text, attachments, artifacts, or page annotations). */
export function hasStashableContent(
  input: Pick<StashedPromptInput, 'text' | 'attachments' | 'artifacts' | 'browserAnnotations'>,
): boolean {
  return hasMessage(input.text, input.attachments, input.artifacts, input.browserAnnotations)
}

function parseEntry(value: unknown): StashedPrompt | null {
  if (
    !isRecord(value) ||
    typeof value.id !== 'string' ||
    value.id.trim().length === 0 ||
    typeof value.createdAt !== 'number' ||
    !Number.isFinite(value.createdAt) ||
    typeof value.text !== 'string'
  ) {
    return null
  }
  const scopeKey = normalizePromptStashScopeKey(value.scopeKey)
  const text = normalizeLineBreaks(value.text)
  const attachments = Array.isArray(value.attachments)
    ? dedupeAttachments(value.attachments.filter(isSavedAttachment))
    : []
  const mentions = Array.isArray(value.mentions)
    ? dedupeMentions(value.mentions.filter(isPluginMentionRef), text)
    : []
  const seenQuotes = new Set<string>()
  const rawQuotes = Array.isArray(value.quotes)
    ? value.quotes.filter((item): item is DraftQuote => {
        if (!isDraftQuote(item) || seenQuotes.has(item.id)) return false
        seenQuotes.add(item.id)
        return true
      })
    : []
  const quotes = referencedDraftQuotes(text, rawQuotes)
  const artifacts = Array.isArray(value.artifacts)
    ? dedupeArtifacts(value.artifacts.filter(isAttachedArtifact))
    : []
  const browserAnnotations = Array.isArray(value.browserAnnotations)
    ? dedupeBrowserAnnotations(value.browserAnnotations.filter(isBrowserElementAnnotation))
    : []

  if (!hasMessage(text, attachments, artifacts, browserAnnotations)) return null

  return {
    id: value.id,
    createdAt: value.createdAt,
    scopeKey,
    text,
    attachments,
    mentions,
    quotes,
    artifacts,
    browserAnnotations,
  }
}

/** Fault-tolerant JSON parser for persisted stashed prompts: skips corrupt items, dedupes, and bounds count. */
export function parseStashedPrompts(raw: unknown): StashedPrompt[] {
  const list = Array.isArray(raw)
    ? raw
    : isRecord(raw) && Array.isArray(raw.items)
      ? raw.items
      : null
  if (!list) return []
  const seen = new Set<string>()
  const out: StashedPrompt[] = []
  for (const item of list) {
    const parsed = parseEntry(item)
    if (!parsed || seen.has(parsed.id)) continue
    seen.add(parsed.id)
    out.push(parsed)
    if (out.length >= MAX_STASHED_PROMPTS) break
  }
  return out
}

/** Serializes stashed prompts, evicting oldest entries when over the storage byte budget (keeping at least 1). */
export function serializeStashedPrompts(
  items: readonly StashedPrompt[],
  maxBytes = MAX_STASH_BYTES,
): { raw: string; kept: StashedPrompt[]; evicted: StashedPrompt[] } {
  const kept = [...items]
  const evicted: StashedPrompt[] = []
  let raw = JSON.stringify({ version: 1, items: kept } satisfies PersistedPromptStash)
  while (raw.length * 2 > maxBytes && kept.length > 1) {
    const oldest = kept.pop()
    if (oldest) evicted.push(oldest)
    raw = JSON.stringify({ version: 1, items: kept } satisfies PersistedPromptStash)
  }
  return { raw, kept, evicted }
}

/** Partitions attachments into host-compatible ones and cross-host ones that cannot be restored directly. */
export function partitionAttachmentsForHost(
  attachments: readonly SavedAttachment[],
  targetHostId: string | null,
): { compatible: SavedAttachment[]; otherHost: SavedAttachment[] } {
  const compatible: SavedAttachment[] = []
  const otherHost: SavedAttachment[] = []
  for (const item of attachments) {
    const itemHostId = item.hostId ?? null
    if (itemHostId === targetHostId) compatible.push(item)
    else otherHost.push(item)
  }
  return { compatible, otherHost }
}

/** Produces a single-line compact preview with inline quote tokens expanded into readable excerpts. */
export function formatStashedPromptPreview(entry: Pick<StashedPrompt, 'text' | 'quotes'>): string {
  return formatStashedPromptFullText(entry).replace(/\s+/g, ' ').trim()
}

/** Produces multi-line readable preview text with inline quote tokens expanded. */
export function formatStashedPromptFullText(entry: Pick<StashedPrompt, 'text' | 'quotes'>): string {
  const raw = entry.text
  if (!raw.trim()) return ''
  const byId = new Map(entry.quotes.map((quote) => [quote.id, quote]))
  const tokens = findQuoteTokens(raw, (id) => byId.get(id) ?? null)
  if (tokens.length === 0) return raw
  const parts: string[] = []
  let cursor = 0
  for (const token of tokens) {
    parts.push(raw.slice(cursor, token.from))
    parts.push(`“${token.label}”`)
    cursor = token.to
  }
  parts.push(raw.slice(cursor))
  return parts.join('')
}

/** Counts deduplicated `@` mentions (inline file/context/bot mentions + plugin mentions). */
export function countStashedMentions(entry: Pick<StashedPrompt, 'text' | 'mentions'>): number {
  const words = new Set<string>()
  INLINE_MENTION_RE.lastIndex = 0
  for (const match of entry.text.matchAll(INLINE_MENTION_RE)) {
    const word = match[1]?.trim()
    if (word) words.add(word)
  }
  for (const mention of entry.mentions) {
    if (mention.word) words.add(mention.word)
  }
  return words.size
}

function loadFromStorage(): StashedPrompt[] {
  return parseStashedPrompts(readJson<unknown>(PROMPT_STASH_STORAGE_KEY, null))
}

function persistItems(items: readonly StashedPrompt[]): {
  kept: StashedPrompt[]
  evicted: StashedPrompt[]
  persisted: boolean
} {
  if (items.length === 0) {
    removeKey(PROMPT_STASH_STORAGE_KEY)
    return { kept: [], evicted: [], persisted: true }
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

export interface StashPromptResult {
  entry: StashedPrompt | null
  evicted: StashedPrompt[]
  persisted: boolean
}

/** Pushes a prompt snapshot onto the top of the stash and persists it; ignores empty payloads. */
export function stashPrompt(input: StashedPromptInput, now = Date.now()): StashPromptResult {
  const normalized = normalizeInput(input)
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
  usePromptStashStore.setState({ items: kept })
  return { entry, evicted: [...overflow, ...evicted], persisted }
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
  const { kept, persisted } = persistItems(remaining)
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
 * onto the top of the stash under `currentInput.scopeKey`. Enforces scope isolation and preserves
 * every other session's stashed items.
 */
export function swapStashedPrompt(
  id: string,
  currentInput: StashedPromptInput,
  now = Date.now(),
): SwapStashResult {
  const current = usePromptStashStore.getState().items
  const normalized = normalizeInput(currentInput)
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
  const { kept, evicted, persisted } = persistItems(result.kept)
  usePromptStashStore.setState({ items: kept })
  return {
    restored: result.restored,
    stashed: result.stashed,
    evicted: [...result.overflow, ...evicted],
    persisted,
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
  const { kept, persisted } = persistItems(remaining)
  usePromptStashStore.setState({ items: kept })
  return { removed, persisted }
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
  return { evicted: [...overflow, ...evicted], persisted }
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
  const { kept, persisted } = persistItems(remaining)
  usePromptStashStore.setState({ items: kept })
  return { removed, persisted }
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
  const { kept, persisted } = persistItems(remaining)
  usePromptStashStore.setState({ items: kept })
  return { removed, persisted }
}
