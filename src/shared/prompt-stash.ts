// Pure shared helpers for session-scoped Prompt Stash: storage constants, snapshot types and
// fault-tolerant v1 serialization, scope isolation with legacy unscoped backward compatibility,
// preview formatting (expanding quote and session tokens), mention counting, atomic swap/clear/
// delete transitions, and shortcut matching / focus isolation for `Alt+Shift+S`.

import { ATTACHMENT_LIMIT } from './attachments'
import {
  findSessionMentionTokens,
  isSessionMentionRef,
  referencedSessionMentions,
  SESSION_MENTION_LIMIT,
  type SessionMentionRef,
} from './bot-session-mentions'
import {
  browserAnnotationKey,
  isBrowserElementAnnotation,
  MAX_BROWSER_ANNOTATIONS,
  type BrowserElementAnnotation,
} from './browser'
import {
  findHostMentionTokens,
  isHostMentionRef,
  referencedHostMentions,
  type HostMentionRef,
} from './host-mentions'
import {
  findModelMentionTokens,
  formatModelMentionLabel,
  isModelMentionRef,
  referencedModelMentions,
  type ModelMentionRef,
} from './model-mentions'
import { PLUGIN_REF_LIMITS, type PluginMentionRef } from './plugin-refs'
import { matchesShortcutEvent, type ShortcutKeyEventLike } from './shortcuts'
import { BOT_DRAFT_PREFIX } from './sidebar-drafts'
import { isAgentId, isAttachment, type AgentId, type Attachment } from './thread'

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

/** Selected target agent for manually delegating the composer's task into a child session. */
export interface DelegateTarget {
  agentId: AgentId
  name: string
  /** Another host that owns the agent; omitted for this computer. */
  hostId?: string
}

/** The artifact kind badge shown on an attached artifact chip and reference block. */
export type AttachedArtifactKind = 'document' | 'slides' | 'web' | 'canvas' | 'sheet' | 'diagram'

/** A project artifact attached to a composer draft as a lightweight reference. */
export interface AttachedArtifact {
  id: string
  title: string
  kind: AttachedArtifactKind
  /** Another host that holds the artifact; omitted for this computer. */
  hostId?: string
}

/**
 * A draft's attachment as stored: the host's record of it, and what the tile shows about it;
 * `hostId` names another host that holds the record.
 */
export interface SavedAttachment {
  attachment: Attachment
  pixels: { width: number; height: number } | null
  scaled: { width: number; height: number } | null
  hostId?: string
}

/**
 * An inline passage quote held in a composer draft and rendered as a compact atomic chip inside
 * the editor, then serialized to standard Markdown blockquote semantics when sent.
 */
export interface DraftQuote {
  id: string
  text: string
  /** Source thread entry ID, when quoted from an agent message in the session thread. */
  entryId?: string
  /** Character start offset inside the source entry's text content, for jumping back to it. */
  start?: number
  /** Character end offset inside the source entry's text content, for jumping back to it. */
  end?: number
  /** 1-based conversation turn number of the source reply, when known. */
  turnNumber?: number
  /** The session `entryId` is in, when it is not the one the draft is for. */
  sessionId?: string
  /** Set on what was brought over from a side chat. */
  side?: SideQuote
}

/** What a quote brought over from a side chat is. */
export interface SideQuote {
  /** The side chat, and the name it had. */
  sessionId: string
  name: string
  what: 'passage' | 'answer' | 'summary' | 'whole'
  /** The summary of a whole one, or the whole of a summary: what the chip can be switched to. */
  other?: string
}

/** File location metadata when a composer comment comes from the Files pane's inline review. */
export interface DraftFileComment {
  projectPath: string
  /** Attached workspace root folder when the file lives outside `projectPath`. */
  root?: string
  path: string
  startLine: number
  endLine: number
  text: string
}

/**
 * A comment on a passage of an agent message or a code range of a file, waiting in the composer:
 * `start` and `end` are the passage's offsets in the text of the message `entryId`, which mark it
 * in the thread again; `file`, when present, identifies a file review comment instead.
 */
export interface DraftComment {
  id: string
  entryId: string
  passage: string
  start: number
  end: number
  comment: string
  file?: DraftFileComment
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
  sessionMentions: SessionMentionRef[]
  modelMentions?: ModelMentionRef[]
  hostMentions?: HostMentionRef[]
  artifacts: AttachedArtifact[]
  browserAnnotations: BrowserElementAnnotation[]
  comments?: DraftComment[]
  delegateTarget: DelegateTarget | null
}

/** Input payload written into Prompt Stash. */
export interface StashedPromptInput {
  /** Composer draft scope key for isolation; omitted/`null` creates a legacy unscoped entry. */
  scopeKey?: string | null
  text: string
  attachments: readonly SavedAttachment[]
  mentions: readonly PluginMentionRef[]
  quotes: readonly DraftQuote[]
  sessionMentions?: readonly SessionMentionRef[]
  modelMentions?: readonly ModelMentionRef[]
  hostMentions?: readonly HostMentionRef[]
  artifacts: readonly AttachedArtifact[]
  browserAnnotations: readonly BrowserElementAnnotation[]
  comments?: readonly DraftComment[]
  delegateTarget?: DelegateTarget | null
}

interface PersistedPromptStash {
  version: 1
  items: StashedPrompt[]
}

const TOKEN_ID_RE = /^[A-Za-z0-9_-]+$/
const QUOTE_TOKEN_RE = /\[\[quote:([A-Za-z0-9_-]+)\]\]/g
const SESSION_TOKEN_RE = /\[\[session:([A-Za-z0-9_-]+)\]\]/g
// Match standalone `@` mentions (excluding email addresses preceded by alphanumeric characters).
const INLINE_MENTION_RE =
  /(?:^|[\s([{"'\u201C\u2018\uFF0C\u3002\u3001\uFF1A\uFF1B\uFF01\uFF1F])[@\uFF20]([^\s@]+)/g

const ARTIFACT_KINDS: ReadonlySet<string> = new Set([
  'document',
  'slides',
  'web',
  'canvas',
  'sheet',
  'diagram',
])

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const isSize = (value: unknown): value is { width: number; height: number } | null =>
  value === null ||
  (isRecord(value) && typeof value.width === 'number' && typeof value.height === 'number')

function normalizeLineBreaks(text: string): string {
  return text.includes('\r') ? text.replace(/\r\n?/g, '\n') : text
}

export function isSavedAttachment(value: unknown): value is SavedAttachment {
  return (
    isRecord(value) &&
    isAttachment(value.attachment) &&
    isSize(value.pixels) &&
    isSize(value.scaled) &&
    (value.hostId === undefined || typeof value.hostId === 'string')
  )
}

export function isPluginMentionRef(value: unknown): value is PluginMentionRef {
  return (
    isRecord(value) &&
    typeof value.pluginId === 'string' &&
    typeof value.source === 'string' &&
    typeof value.item === 'string' &&
    typeof value.word === 'string' &&
    typeof value.name === 'string'
  )
}

const SIDE_QUOTES: ReadonlySet<unknown> = new Set(['passage', 'answer', 'summary', 'whole'])

function isSideQuote(value: unknown): value is SideQuote {
  return (
    isRecord(value) &&
    typeof value.sessionId === 'string' &&
    typeof value.name === 'string' &&
    SIDE_QUOTES.has(value.what) &&
    (value.other === undefined || typeof value.other === 'string')
  )
}

/** What a quote knows of where it comes from, without its id and its text. */
export function quoteSource(
  quote: Omit<DraftQuote, 'id' | 'text'>,
): Omit<DraftQuote, 'id' | 'text'> {
  const { entryId, start, end, turnNumber, sessionId, side } = quote
  return {
    ...(entryId !== undefined ? { entryId } : {}),
    ...(start !== undefined ? { start } : {}),
    ...(end !== undefined ? { end } : {}),
    ...(turnNumber !== undefined ? { turnNumber } : {}),
    ...(sessionId !== undefined ? { sessionId } : {}),
    ...(side !== undefined ? { side: { ...side } } : {}),
  }
}

/** Whether two quotes hold the same text of the same place. */
export function sameQuote(a: DraftQuote, b: DraftQuote): boolean {
  return (
    a.text === b.text &&
    a.entryId === b.entryId &&
    a.start === b.start &&
    a.end === b.end &&
    a.turnNumber === b.turnNumber &&
    a.sessionId === b.sessionId &&
    a.side?.sessionId === b.side?.sessionId &&
    a.side?.name === b.side?.name &&
    a.side?.what === b.side?.what
  )
}

export function isDraftQuote(value: unknown): value is DraftQuote {
  return (
    isRecord(value) &&
    typeof value.id === 'string' &&
    TOKEN_ID_RE.test(value.id) &&
    typeof value.text === 'string' &&
    value.text.trim().length > 0 &&
    (value.entryId === undefined || typeof value.entryId === 'string') &&
    (value.start === undefined ||
      (typeof value.start === 'number' && Number.isFinite(value.start))) &&
    (value.end === undefined || (typeof value.end === 'number' && Number.isFinite(value.end))) &&
    (value.turnNumber === undefined ||
      (typeof value.turnNumber === 'number' &&
        Number.isInteger(value.turnNumber) &&
        value.turnNumber >= 1)) &&
    (value.sessionId === undefined || typeof value.sessionId === 'string') &&
    (value.side === undefined || isSideQuote(value.side))
  )
}

export function isAttachedArtifact(value: unknown): value is AttachedArtifact {
  return (
    isRecord(value) &&
    typeof value.id === 'string' &&
    value.id.length > 0 &&
    typeof value.title === 'string' &&
    typeof value.kind === 'string' &&
    ARTIFACT_KINDS.has(value.kind) &&
    (value.hostId === undefined || typeof value.hostId === 'string')
  )
}

export function isDelegateTarget(value: unknown): value is DelegateTarget {
  return (
    isRecord(value) &&
    isAgentId(value.agentId) &&
    typeof value.name === 'string' &&
    value.name.trim().length > 0 &&
    (value.hostId === undefined || typeof value.hostId === 'string')
  )
}

export function isDraftFileComment(value: unknown): value is DraftFileComment {
  return (
    isRecord(value) &&
    typeof value.projectPath === 'string' &&
    (value.root === undefined || typeof value.root === 'string') &&
    typeof value.path === 'string' &&
    typeof value.startLine === 'number' &&
    Number.isFinite(value.startLine) &&
    typeof value.endLine === 'number' &&
    Number.isFinite(value.endLine) &&
    typeof value.text === 'string'
  )
}

export function isDraftComment(value: unknown): value is DraftComment {
  return (
    isRecord(value) &&
    typeof value.id === 'string' &&
    typeof value.entryId === 'string' &&
    typeof value.passage === 'string' &&
    typeof value.start === 'number' &&
    Number.isFinite(value.start) &&
    typeof value.end === 'number' &&
    Number.isFinite(value.end) &&
    typeof value.comment === 'string' &&
    (value.file === undefined || isDraftFileComment(value.file))
  )
}

function cloneDraftComment(item: DraftComment): DraftComment {
  return {
    id: item.id,
    entryId: item.entryId,
    passage: item.passage,
    start: item.start,
    end: item.end,
    comment: item.comment,
    ...(item.file !== undefined
      ? {
          file: {
            projectPath: item.file.projectPath,
            ...(item.file.root !== undefined ? { root: item.file.root } : {}),
            path: item.file.path,
            startLine: item.file.startLine,
            endLine: item.file.endLine,
            text: item.file.text,
          },
        }
      : {}),
  }
}

function dedupeComments(items: readonly DraftComment[]): DraftComment[] {
  const seen = new Set<string>()
  const out: DraftComment[] = []
  for (const item of items) {
    if (!isDraftComment(item) || seen.has(item.id)) continue
    seen.add(item.id)
    out.push(cloneDraftComment(item))
  }
  return out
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

/**
 * Deduplicated list of draft `DraftQuote` items referenced by `[[quote:<id>]]` tokens in `text`,
 * in order of appearance.
 */
export function referencedDraftQuotes(text: string, quotes: readonly DraftQuote[]): DraftQuote[] {
  if (quotes.length === 0 || !text.includes('[[quote:')) return []
  const byId = new Map<string, DraftQuote>()
  for (const quote of quotes) {
    if (!byId.has(quote.id)) byId.set(quote.id, quote)
  }
  const seen = new Set<string>()
  const out: DraftQuote[] = []
  QUOTE_TOKEN_RE.lastIndex = 0
  for (const match of text.matchAll(QUOTE_TOKEN_RE)) {
    const id = match[1]!
    if (seen.has(id)) continue
    const quote = byId.get(id)
    if (!quote) continue
    seen.add(id)
    out.push(quote)
  }
  return out
}

/**
 * Deduplicated list of draft `SessionMentionRef` items referenced by `[[session:<id>]]` tokens in
 * `text`, in order of appearance, preserving every distinct token id needed for chip resolution.
 */
export function referencedDraftSessionMentions(
  text: string,
  refs: readonly SessionMentionRef[],
): SessionMentionRef[] {
  if (refs.length === 0 || !text.includes('[[session:')) return []
  const byId = new Map<string, SessionMentionRef>()
  for (const ref of refs) {
    if (!byId.has(ref.id)) byId.set(ref.id, ref)
  }
  const seen = new Set<string>()
  const out: SessionMentionRef[] = []
  const maxRefs = SESSION_MENTION_LIMIT * 2
  SESSION_TOKEN_RE.lastIndex = 0
  for (const match of text.matchAll(SESSION_TOKEN_RE)) {
    const id = match[1]!
    if (seen.has(id)) continue
    const ref = byId.get(id)
    if (!ref) continue
    seen.add(id)
    out.push(ref)
    if (out.length >= maxRefs) break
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

/** Whether an input payload contains stashable content (non-empty text, attachments, artifacts, page annotations, or comments). */
export function hasStashableContent(
  input: Pick<
    StashedPromptInput,
    'text' | 'attachments' | 'artifacts' | 'browserAnnotations' | 'comments'
  >,
): boolean {
  return (
    input.text.trim().length > 0 ||
    input.attachments.length > 0 ||
    input.artifacts.length > 0 ||
    input.browserAnnotations.length > 0 ||
    (input.comments?.length ?? 0) > 0
  )
}

/** Normalizes and deduplicates a `StashedPromptInput` into a storable entry payload. */
export function normalizeStashedPromptInput(
  input: StashedPromptInput,
): Omit<StashedPrompt, 'id' | 'createdAt'> {
  const scopeKey = normalizePromptStashScopeKey(input.scopeKey)
  const text = normalizeLineBreaks(input.text)
  const attachments = dedupeAttachments(input.attachments)
  const mentions = dedupeMentions(input.mentions, text)
  const quotes = referencedDraftQuotes(text, input.quotes)
  const sessionMentions = referencedDraftSessionMentions(text, input.sessionMentions ?? [])
  const modelMentions = referencedModelMentions(text, input.modelMentions ?? [])
  const hostMentions = referencedHostMentions(text, input.hostMentions ?? [])
  const artifacts = dedupeArtifacts(input.artifacts)
  const browserAnnotations = dedupeBrowserAnnotations(input.browserAnnotations)
  const comments = dedupeComments(input.comments ?? [])
  const delegateTarget = isDelegateTarget(input.delegateTarget) ? input.delegateTarget : null
  return {
    scopeKey,
    text,
    attachments,
    mentions,
    quotes,
    sessionMentions,
    ...(modelMentions.length > 0 ? { modelMentions } : {}),
    ...(hostMentions.length > 0 ? { hostMentions } : {}),
    artifacts,
    browserAnnotations,
    ...(comments.length > 0 ? { comments } : {}),
    delegateTarget,
  }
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
  const rawSessionMentions = Array.isArray(value.sessionMentions)
    ? value.sessionMentions.filter(isSessionMentionRef)
    : []
  const sessionMentions = referencedDraftSessionMentions(text, rawSessionMentions)
  const rawModelMentions = Array.isArray(value.modelMentions)
    ? value.modelMentions.filter(isModelMentionRef)
    : []
  const modelMentions = referencedModelMentions(text, rawModelMentions)
  const rawHostMentions = Array.isArray(value.hostMentions)
    ? value.hostMentions.filter(isHostMentionRef)
    : []
  const hostMentions = referencedHostMentions(text, rawHostMentions)
  const artifacts = Array.isArray(value.artifacts)
    ? dedupeArtifacts(value.artifacts.filter(isAttachedArtifact))
    : []
  const browserAnnotations = Array.isArray(value.browserAnnotations)
    ? dedupeBrowserAnnotations(value.browserAnnotations.filter(isBrowserElementAnnotation))
    : []
  const comments = Array.isArray(value.comments)
    ? dedupeComments(value.comments.filter(isDraftComment))
    : []
  const delegateTarget = isDelegateTarget(value.delegateTarget) ? value.delegateTarget : null

  if (!hasStashableContent({ text, attachments, artifacts, browserAnnotations, comments })) {
    return null
  }

  return {
    id: value.id,
    createdAt: value.createdAt,
    scopeKey,
    text,
    attachments,
    mentions,
    quotes,
    sessionMentions,
    ...(modelMentions.length > 0 ? { modelMentions } : {}),
    ...(hostMentions.length > 0 ? { hostMentions } : {}),
    artifacts,
    browserAnnotations,
    ...(comments.length > 0 ? { comments } : {}),
    delegateTarget,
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

/**
 * Returns the entry's `delegateTarget` only when the stashed entry belongs to the exact same
 * composer scope; legacy unscoped entries (`scopeKey: null`) or mismatched scopes return `null`.
 */
export function resolveRestoredDelegateTarget(
  entry: Pick<StashedPrompt, 'scopeKey' | 'delegateTarget'>,
  targetScopeKey: string | null | undefined,
): DelegateTarget | null {
  if (!entry.delegateTarget) return null
  const entryScope = normalizePromptStashScopeKey(entry.scopeKey)
  const targetScope = normalizePromptStashScopeKey(targetScopeKey)
  if (entryScope === null || targetScope === null || entryScope !== targetScope) return null
  return entry.delegateTarget
}

/**
 * Returns cloned passage/file comments from a stashed entry only when it belongs to the exact same
 * composer scope; legacy unscoped or mismatched entries return an empty array so thread passage
 * offsets from one session never leak into another.
 */
export function resolveRestoredComments(
  entry: Pick<StashedPrompt, 'scopeKey' | 'comments'>,
  targetScopeKey: string | null | undefined,
): DraftComment[] {
  if (!entry.comments || entry.comments.length === 0) return []
  const entryScope = normalizePromptStashScopeKey(entry.scopeKey)
  const targetScope = normalizePromptStashScopeKey(targetScopeKey)
  if (entryScope === null || targetScope === null || entryScope !== targetScope) return []
  return dedupeComments(entry.comments)
}

/** Produces a single-line compact preview with inline quote, session, model, and computer tokens expanded. */
export function formatStashedPromptPreview(
  entry: Pick<StashedPrompt, 'text' | 'quotes'> & {
    sessionMentions?: readonly SessionMentionRef[]
    modelMentions?: readonly ModelMentionRef[]
    hostMentions?: readonly HostMentionRef[]
  },
): string {
  return formatStashedPromptFullText(entry).replace(/\s+/g, ' ').trim()
}

/** Produces multi-line readable preview text with inline quote, session, model, and computer tokens expanded. */
export function formatStashedPromptFullText(
  entry: Pick<StashedPrompt, 'text' | 'quotes'> & {
    sessionMentions?: readonly SessionMentionRef[]
    modelMentions?: readonly ModelMentionRef[]
    hostMentions?: readonly HostMentionRef[]
  },
): string {
  const raw = entry.text
  if (!raw.trim()) return ''

  const replacements: Array<{ from: number; to: number; replacement: string }> = []

  if (entry.quotes.length > 0 && raw.includes('[[quote:')) {
    const quotesById = new Map(entry.quotes.map((quote) => [quote.id, quote]))
    QUOTE_TOKEN_RE.lastIndex = 0
    for (const match of raw.matchAll(QUOTE_TOKEN_RE)) {
      const quote = quotesById.get(match[1]!)
      if (!quote) continue
      const label = quote.text.replace(/\s+/g, ' ').trim()
      replacements.push({
        from: match.index,
        to: match.index + match[0].length,
        replacement: `\u201C${label}\u201D`,
      })
    }
  }

  const sessionRefs = entry.sessionMentions ?? []
  if (sessionRefs.length > 0 && raw.includes('[[session:')) {
    const sessionsById = new Map(sessionRefs.map((ref) => [ref.id, ref]))
    for (const token of findSessionMentionTokens(raw, (id) => sessionsById.get(id) ?? null)) {
      replacements.push({
        from: token.from,
        to: token.to,
        replacement: `@${token.label}`,
      })
    }
  }

  const modelRefs = entry.modelMentions ?? []
  if (modelRefs.length > 0 && raw.includes('[[model:')) {
    const modelsById = new Map(modelRefs.map((ref) => [ref.id, ref]))
    for (const token of findModelMentionTokens(raw, (id) => modelsById.get(id) ?? null)) {
      replacements.push({
        from: token.from,
        to: token.to,
        replacement: `@${formatModelMentionLabel(token.model, { includeMode: false })}`,
      })
    }
  }

  const hostRefs = entry.hostMentions ?? []
  if (hostRefs.length > 0 && raw.includes('[[host:')) {
    const hostsById = new Map(hostRefs.map((ref) => [ref.id, ref]))
    for (const token of findHostMentionTokens(raw, (id) => hostsById.get(id) ?? null)) {
      replacements.push({
        from: token.from,
        to: token.to,
        replacement: `@${token.label}`,
      })
    }
  }

  if (replacements.length === 0) return raw
  replacements.sort((a, b) => a.from - b.from)

  const parts: string[] = []
  let cursor = 0
  for (const item of replacements) {
    if (item.from < cursor) continue
    parts.push(raw.slice(cursor, item.from))
    parts.push(item.replacement)
    cursor = item.to
  }
  parts.push(raw.slice(cursor))
  return parts.join('')
}

/** Counts deduplicated `@` mentions (inline file/context/bot mentions, plugin mentions, and referenced session mentions). */
export function countStashedMentions(
  entry: Pick<StashedPrompt, 'text' | 'mentions'> & {
    sessionMentions?: readonly SessionMentionRef[]
    modelMentions?: readonly ModelMentionRef[]
    hostMentions?: readonly HostMentionRef[]
  },
): number {
  const words = new Set<string>()
  INLINE_MENTION_RE.lastIndex = 0
  for (const match of entry.text.matchAll(INLINE_MENTION_RE)) {
    const word = match[1]?.trim()
    if (word) words.add(word)
  }
  for (const mention of entry.mentions) {
    if (mention.word) words.add(mention.word)
  }
  const sessions = referencedSessionMentions(entry.text, entry.sessionMentions ?? [])
  const models = referencedModelMentions(entry.text, entry.modelMentions ?? [])
  const hosts = referencedHostMentions(entry.text, entry.hostMentions ?? [])
  return words.size + sessions.length + models.length + hosts.length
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
 * Atomically rebinds every stashed entry strictly owned by `fromScope` to `toScope` (for example,
 * when an empty Bot composer sends its first message and transitions in-place to the new session).
 * Preserves ordering, other scopes, and legacy unscoped (`scopeKey: null`) entries untouched.
 */
export function migratePromptStashScope<T extends ScopedStashedPrompt>(
  items: readonly T[],
  fromScope: string | null | undefined,
  toScope: string | null | undefined,
): { items: T[]; migrated: number } {
  const from = normalizePromptStashScopeKey(fromScope)
  const to = normalizePromptStashScopeKey(toScope)
  if (from === null || to === null || from === to) {
    return { items: [...items], migrated: 0 }
  }
  let migrated = 0
  const next = items.map((item) => {
    if (normalizePromptStashScopeKey(item.scopeKey) !== from) return item
    migrated++
    return { ...item, scopeKey: to }
  })
  return { items: next, migrated }
}

export interface BotPromptStashChatSnapshot {
  readonly id: string
  readonly kind: string
  readonly sessionId: string | null
  readonly archived?: boolean
}

export interface BotPromptStashSnapshot {
  readonly id: string
  readonly mainSessionId: string | null
  readonly chats: readonly BotPromptStashChatSnapshot[]
}

/**
 * Builds the prompt stash scope key used by `BotEmptyComposer` before a Bot chat creates its first
 * session: `"bot:<botId>"` for the main chat, or `"bot:<botId>:<chatId>"` for a sub-chat.
 */
export function botEmptyPromptStashScopeKey(
  botId: string,
  chat?: { readonly id: string; readonly kind: string } | null,
): string {
  if (!chat || chat.kind === 'main') return `${BOT_DRAFT_PREFIX}${botId}`
  return `${BOT_DRAFT_PREFIX}${botId}:${chat.id}`
}

/**
 * Returns whether `scopeKey` is an empty-composer draft scope owned by `botId` (either its main
 * `"bot:<botId>"` scope or any sub-chat `"bot:<botId>:<chatId>"` scope), avoiding prefix
 * collisions between IDs like `"bot-1"` and `"bot-10"`.
 */
export function matchesBotEmptyPromptStashScope(
  scopeKey: string | null | undefined,
  botId: string,
): boolean {
  const normalizedScope = normalizePromptStashScopeKey(scopeKey)
  const normalizedBotId = normalizePromptStashScopeKey(botId)
  if (normalizedScope === null || normalizedBotId === null) return false
  const mainScope = `${BOT_DRAFT_PREFIX}${normalizedBotId}`
  return normalizedScope === mainScope || normalizedScope.startsWith(`${mainScope}:`)
}

/**
 * Resolves the renderer-scoped session ID for a Bot chat after its first message creates a
 * session, preferring the host-scoped `BotView` snapshot (`chat.sessionId` or `mainSessionId`)
 * that `<SessionView>` binds to over a raw RPC `sessionId` fallback.
 */
export function resolveBotChatSessionId(
  bot: Pick<BotPromptStashSnapshot, 'mainSessionId' | 'chats'>,
  chat: { readonly id: string; readonly kind: string },
  fallbackSessionId?: string | null,
): string | null {
  const matched = bot.chats.find((item) => item.id === chat.id)?.sessionId ?? null
  if (chat.kind === 'main') {
    return matched ?? bot.mainSessionId ?? fallbackSessionId ?? null
  }
  return matched ?? fallbackSessionId ?? null
}

/**
 * Removes all stashed entries owned by a deleted Bot's empty draft scopes (`bot:<botId>` and
 * `bot:<botId>:*`) as well as any explicitly listed Bot chat session IDs, leaving other Bots,
 * unrelated sessions, and legacy unscoped (`scopeKey: null`) entries untouched.
 */
export function partitionRemoveStashedPromptsForBot<
  T extends Pick<ScopedStashedPrompt, 'scopeKey'>,
>(
  items: readonly T[],
  botId: string,
  sessionIds?: readonly (string | null | undefined)[],
): { remaining: T[]; removed: T[] } {
  const normalizedBotId = normalizePromptStashScopeKey(botId)
  const sessionSet = new Set<string>()
  if (sessionIds) {
    for (const id of sessionIds) {
      const normalized = normalizePromptStashScopeKey(id)
      if (normalized !== null) sessionSet.add(normalized)
    }
  }
  if (normalizedBotId === null && sessionSet.size === 0) {
    return { remaining: [...items], removed: [] }
  }
  const remaining: T[] = []
  const removed: T[] = []
  for (const item of items) {
    const scope = normalizePromptStashScopeKey(item.scopeKey)
    const ownedByBot =
      normalizedBotId !== null && matchesBotEmptyPromptStashScope(scope, normalizedBotId)
    const ownedByChatSession = scope !== null && sessionSet.has(scope)
    if (ownedByBot || ownedByChatSession) removed.push(item)
    else remaining.push(item)
  }
  return { remaining, removed }
}

export interface BotPromptStashReconciliationPlan {
  readonly migrations: Array<{ readonly fromScope: string; readonly toScope: string }>
  readonly removeScopes: string[]
}

/**
 * Computes prompt-stash scope migrations and orphan cleanups when a Bot snapshot updates:
 * - Empty Bot chats that receive a brand-new `sessionId` migrate from their `bot:*` draft scope
 *   to that `sessionId` (never migrating into an already-existing chat's session promoted to main).
 * - Empty Bot chats that are removed/closed drop their orphaned `bot:*` draft scope.
 */
export function planBotPromptStashReconciliation(
  previous: BotPromptStashSnapshot,
  next: BotPromptStashSnapshot,
): BotPromptStashReconciliationPlan {
  const botId = normalizePromptStashScopeKey(previous.id)
  if (botId === null || botId !== normalizePromptStashScopeKey(next.id)) {
    return { migrations: [], removeScopes: [] }
  }
  const prevSessionIds = new Set<string>()
  const prevMain = normalizePromptStashScopeKey(previous.mainSessionId)
  if (prevMain !== null) prevSessionIds.add(prevMain)
  for (const chat of previous.chats) {
    const sid = normalizePromptStashScopeKey(chat.sessionId)
    if (sid !== null) prevSessionIds.add(sid)
  }

  const nextById = new Map(next.chats.map((chat) => [chat.id, chat]))
  const migrations: Array<{ readonly fromScope: string; readonly toScope: string }> = []
  const migratedFrom = new Set<string>()
  const removeScopes: string[] = []
  const removedSet = new Set<string>()

  // 1. Migrate empty chats that gained a brand-new sessionId in place.
  for (const prevChat of previous.chats) {
    if (prevChat.archived || prevChat.sessionId !== null) continue
    const nextChat = nextById.get(prevChat.id)
    const nextSessionId = normalizePromptStashScopeKey(nextChat?.sessionId)
    if (nextSessionId !== null && !prevSessionIds.has(nextSessionId)) {
      const fromScope = botEmptyPromptStashScopeKey(botId, prevChat)
      if (!migratedFrom.has(fromScope)) {
        migratedFrom.add(fromScope)
        migrations.push({ fromScope, toScope: nextSessionId })
      }
    }
  }

  // 2. Fallback for a synthetic empty main chat whose chat ID changed when its first session opened.
  const mainScope = botEmptyPromptStashScopeKey(botId)
  const nextMain = normalizePromptStashScopeKey(next.mainSessionId)
  if (
    !migratedFrom.has(mainScope) &&
    prevMain === null &&
    nextMain !== null &&
    !prevSessionIds.has(nextMain)
  ) {
    migratedFrom.add(mainScope)
    migrations.push({ fromScope: mainScope, toScope: nextMain })
  }

  // 3. Remove empty draft scopes for empty chats that were closed or deleted.
  const hasOpenEmptyMain = next.chats.some(
    (chat) => !chat.archived && chat.kind === 'main' && chat.sessionId === null,
  )
  for (const prevChat of previous.chats) {
    if (prevChat.archived || prevChat.sessionId !== null) continue
    if (nextById.has(prevChat.id)) continue
    const scope = botEmptyPromptStashScopeKey(botId, prevChat)
    if (migratedFrom.has(scope)) continue
    if (prevChat.kind === 'main' && hasOpenEmptyMain) continue
    if (!removedSet.has(scope)) {
      removedSet.add(scope)
      removeScopes.push(scope)
    }
  }

  return { migrations, removeScopes }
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
