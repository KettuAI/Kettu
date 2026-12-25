import { useSyncExternalStore } from 'react'
import {
  isSessionMentionRef,
  SESSION_MENTION_LIMIT,
  type SessionMentionRef,
} from '@shared/bot-session-mentions'
import {
  browserAnnotationKey,
  isBrowserElementAnnotation,
  MAX_BROWSER_ANNOTATIONS,
  type BrowserElementAnnotation,
} from '@shared/browser'
import {
  isModelMentionRef,
  MODEL_MENTION_LIMIT,
  type ModelMentionRef,
} from '@shared/model-mentions'
import { isPendingSend, type PendingSend } from '@shared/pending-send'
import { PLUGIN_REF_LIMITS, type PluginMentionRef } from '@shared/plugin-refs'
import {
  isAttachedArtifact,
  isDelegateTarget,
  isDraftComment,
  isDraftFileComment,
  isDraftQuote,
  isPluginMentionRef,
  isSavedAttachment,
  type AttachedArtifact,
  type AttachedArtifactKind,
  type DelegateTarget,
  type DraftComment,
  type DraftFileComment,
  type DraftQuote,
  type SavedAttachment,
} from '@shared/prompt-stash'
import {
  BOT_DRAFT_PREFIX,
  createDebouncedDraftStore,
  isNewSessionDraft,
  NEW_SESSION_DRAFT,
  NEW_SESSION_DRAFT_PREFIX,
} from '@shared/sidebar-drafts'
import { normalizeLineBreaks } from './editor-selection'
import { noteDraftText } from './returned-text'

// Unsent composer text, attachments, attached artifact references, browser element references,
// passage comments, delegated agent recipient, and the items mentioned from plugins per session,
// in localStorage under `draft:<sessionId>` as JSON, written 300 ms after the last change.
// One stored as plain text, before drafts had attachments, reads as text alone, and older drafts
// default missing fields to empty/null. A draft that is too large or fails to save stays in memory.

export { BOT_DRAFT_PREFIX, isNewSessionDraft, NEW_SESSION_DRAFT, NEW_SESSION_DRAFT_PREFIX }

/** Target identity for scoping a New session screen's composer draft. */
export interface NewSessionDraftTarget {
  projectPath?: string | null
  noProject?: boolean
  /** The scratch folder a No project session starts in, when it is not a new one. */
  scratchFolder?: string | null
  hostId?: string | null
  parentId?: string | null
  botId?: string | null
}

/**
 * Draft key for a New session composer, scoped to its target so unsent drafts in one project,
 * scratch host, sub-session, or Bot target never leak into another. Falls back to
 * `NEW_SESSION_DRAFT` when no target is selected yet.
 */
export function newSessionDraftId(target?: NewSessionDraftTarget): string {
  if (!target) return NEW_SESSION_DRAFT
  if (target.parentId) return `${NEW_SESSION_DRAFT_PREFIX}sub:${target.parentId}`
  if (target.botId) return `${NEW_SESSION_DRAFT_PREFIX}bot:${target.botId}`
  if (target.noProject) {
    const key = `${NEW_SESSION_DRAFT_PREFIX}scratch:${target.hostId ?? 'local'}`
    return target.scratchFolder ? `${key}:${target.scratchFolder}` : key
  }
  if (target.projectPath) return `${NEW_SESSION_DRAFT_PREFIX}project:${target.projectPath}`
  return NEW_SESSION_DRAFT
}

/** Draft key for a Bot's empty composer before its first turn creates a main session. */
export function botDraftId(botId: string): string {
  return `${BOT_DRAFT_PREFIX}${botId}`
}

export {
  isAttachedArtifact,
  isDelegateTarget,
  isDraftComment,
  isDraftFileComment,
  isDraftQuote,
  isPluginMentionRef,
  isSavedAttachment,
  type AttachedArtifact,
  type AttachedArtifactKind,
  type DelegateTarget,
  type DraftComment,
  type DraftFileComment,
  type DraftQuote,
  type SavedAttachment,
}

interface Draft {
  text: string
  attachments: SavedAttachment[]
  comments: DraftComment[]
  mentions: PluginMentionRef[]
  quotes: DraftQuote[]
  sessionMentions: SessionMentionRef[]
  modelMentions: ModelMentionRef[]
  artifacts: AttachedArtifact[]
  browserAnnotations: BrowserElementAnnotation[]
  delegateTarget: DelegateTarget | null
  /** The send of this draft that got no answer; kept only as long as the draft holds something. */
  pendingSend: PendingSend | null
}

const WRITE_DELAY_MS = 300
const MAX_DRAFT_BYTES = 1024 * 1024
const PREFIX = 'draft:'
const EMPTY: Draft = {
  text: '',
  attachments: [],
  comments: [],
  mentions: [],
  quotes: [],
  sessionMentions: [],
  modelMentions: [],
  artifacts: [],
  browserAnnotations: [],
  delegateTarget: null,
  pendingSend: null,
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** A stored draft; one stored as plain text, or that is not a draft's JSON, is text alone. */
export function parseDraft(raw: string): Draft {
  if (raw.startsWith('{')) {
    try {
      const value: unknown = JSON.parse(raw)
      if (isRecord(value) && typeof value.text === 'string' && Array.isArray(value.attachments)) {
        const comments = Array.isArray(value.comments) ? value.comments.filter(isDraftComment) : []
        const mentions = Array.isArray(value.mentions)
          ? value.mentions.filter(isPluginMentionRef).slice(0, PLUGIN_REF_LIMITS.perMessage)
          : []
        const seenQuotes = new Set<string>()
        const quotes = Array.isArray(value.quotes)
          ? value.quotes.filter((item): item is DraftQuote => {
              if (!isDraftQuote(item) || seenQuotes.has(item.id)) return false
              seenQuotes.add(item.id)
              return true
            })
          : []
        const seenSessions = new Set<string>()
        const sessionMentions = Array.isArray(value.sessionMentions)
          ? value.sessionMentions
              .filter((item): item is SessionMentionRef => {
                if (!isSessionMentionRef(item) || seenSessions.has(item.id)) return false
                seenSessions.add(item.id)
                return true
              })
              .slice(0, SESSION_MENTION_LIMIT * 2)
          : []
        const seenModels = new Set<string>()
        const modelMentions = Array.isArray(value.modelMentions)
          ? value.modelMentions
              .filter((item): item is ModelMentionRef => {
                if (!isModelMentionRef(item) || seenModels.has(item.id)) return false
                seenModels.add(item.id)
                return true
              })
              .slice(0, MODEL_MENTION_LIMIT * 2)
          : []
        const seenArtifacts = new Set<string>()
        const artifacts = Array.isArray(value.artifacts)
          ? value.artifacts.filter((item): item is AttachedArtifact => {
              if (!isAttachedArtifact(item) || seenArtifacts.has(item.id)) return false
              seenArtifacts.add(item.id)
              return true
            })
          : []
        const seenAnnotations = new Set<string>()
        const browserAnnotations = Array.isArray(value.browserAnnotations)
          ? value.browserAnnotations
              .filter((item): item is BrowserElementAnnotation => {
                if (!isBrowserElementAnnotation(item)) return false
                const dedupeKey = browserAnnotationKey(item)
                if (seenAnnotations.has(dedupeKey)) return false
                seenAnnotations.add(dedupeKey)
                return true
              })
              .slice(0, MAX_BROWSER_ANNOTATIONS)
          : []
        const delegateTarget = isDelegateTarget(value.delegateTarget) ? value.delegateTarget : null
        return {
          text: normalizeLineBreaks(value.text),
          attachments: value.attachments.filter(isSavedAttachment),
          comments,
          mentions,
          quotes,
          sessionMentions,
          modelMentions,
          artifacts,
          browserAnnotations,
          delegateTarget,
          pendingSend: isPendingSend(value.pendingSend) ? value.pendingSend : null,
        }
      }
    } catch {
      // Text that only starts like JSON.
    }
  }
  return {
    text: normalizeLineBreaks(raw),
    attachments: [],
    comments: [],
    mentions: [],
    quotes: [],
    sessionMentions: [],
    modelMentions: [],
    artifacts: [],
    browserAnnotations: [],
    delegateTarget: null,
    pendingSend: null,
  }
}

const store = createDebouncedDraftStore<Draft>({
  empty: EMPTY,
  parse: parseDraft,
  isEmptyForPersistence: (draft) =>
    !draft.text &&
    draft.attachments.length === 0 &&
    draft.comments.length === 0 &&
    draft.artifacts.length === 0 &&
    draft.browserAnnotations.length === 0 &&
    draft.delegateTarget === null,
  prepareForPersistence: (draft) => {
    let persisted = draft
    if (persisted.quotes.length > 0) {
      persisted = {
        ...persisted,
        quotes: persisted.quotes.filter((quote) =>
          persisted.text.includes(`[[quote:${quote.id}]]`),
        ),
      }
    }
    if (persisted.sessionMentions.length > 0) {
      persisted = {
        ...persisted,
        sessionMentions: persisted.sessionMentions.filter((item) =>
          persisted.text.includes(`[[session:${item.id}]]`),
        ),
      }
    }
    if (persisted.modelMentions.length > 0) {
      persisted = {
        ...persisted,
        modelMentions: persisted.modelMentions.filter((item) =>
          persisted.text.includes(`[[model:${item.id}]]`),
        ),
      }
    }
    return persisted
  },
  prefix: PREFIX,
  writeDelayMs: WRITE_DELAY_MS,
  maxDraftBytes: MAX_DRAFT_BYTES,
  getStorage: () => (typeof localStorage !== 'undefined' ? localStorage : null),
  onWarn: (message, error) => {
    if (error !== undefined) console.warn(message, error)
    else console.warn(message)
  },
})

function flushAllDrafts(): void {
  for (const sessionId of store.draftIds()) store.flush(sessionId)
}

// A window that hides, closes, or reloads within the write delay would lose the last words typed.
if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  window.addEventListener('pagehide', flushAllDrafts)
  window.addEventListener('beforeunload', flushAllDrafts)
}
if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') flushAllDrafts()
  })
}

function read(sessionId: string): Draft {
  return store.read(sessionId)
}

export function readDraft(sessionId: string): string {
  return read(sessionId).text
}

export function readDraftAttachments(sessionId: string): SavedAttachment[] {
  return read(sessionId).attachments
}

export function readDraftComments(sessionId: string): DraftComment[] {
  return read(sessionId).comments
}

export function readDraftMentions(sessionId: string): PluginMentionRef[] {
  return read(sessionId).mentions
}

export function readDraftQuotes(sessionId: string): DraftQuote[] {
  return read(sessionId).quotes
}

export function readDraftSessionMentions(sessionId: string): SessionMentionRef[] {
  return read(sessionId).sessionMentions
}

export function readDraftModelMentions(sessionId: string): ModelMentionRef[] {
  return read(sessionId).modelMentions
}

export function readDraftArtifacts(sessionId: string): AttachedArtifact[] {
  return read(sessionId).artifacts
}

export function readDraftBrowserAnnotations(sessionId: string): BrowserElementAnnotation[] {
  return read(sessionId).browserAnnotations
}

export function readDraftDelegateTarget(sessionId: string): DelegateTarget | null {
  return read(sessionId).delegateTarget
}

export function readPendingSend(sessionId: string): PendingSend | null {
  return read(sessionId).pendingSend
}

/**
 * Whether a draft holds what Send takes: text other than white space, an attachment, an artifact,
 * or a browser element reference.
 */
export function hasMessage(
  text: string,
  attachments: readonly unknown[],
  artifacts: readonly unknown[] = [],
  browserAnnotations: readonly unknown[] = [],
): boolean {
  return (
    text.trim().length > 0 ||
    attachments.length > 0 ||
    artifacts.length > 0 ||
    browserAnnotations.length > 0
  )
}

function write(sessionId: string, draft: Draft): void {
  store.write(sessionId, draft)
}

export function writeDraft(sessionId: string, text: string): void {
  const next = normalizeLineBreaks(text)
  noteDraftText(sessionId, next)
  write(sessionId, { ...read(sessionId), text: next })
}

export function writeDraftAttachments(sessionId: string, attachments: SavedAttachment[]): void {
  write(sessionId, { ...read(sessionId), attachments })
}

export function writeDraftComments(sessionId: string, comments: DraftComment[]): void {
  write(sessionId, { ...read(sessionId), comments })
}

export function writeDraftMentions(sessionId: string, mentions: PluginMentionRef[]): void {
  write(sessionId, { ...read(sessionId), mentions })
}

export function writeDraftQuotes(sessionId: string, quotes: DraftQuote[]): void {
  write(sessionId, { ...read(sessionId), quotes })
}

export function writeDraftSessionMentions(
  sessionId: string,
  sessionMentions: SessionMentionRef[],
): void {
  write(sessionId, { ...read(sessionId), sessionMentions })
}

export function writeDraftModelMentions(sessionId: string, modelMentions: ModelMentionRef[]): void {
  write(sessionId, { ...read(sessionId), modelMentions })
}

export function writeDraftArtifacts(sessionId: string, artifacts: AttachedArtifact[]): void {
  write(sessionId, { ...read(sessionId), artifacts })
}

export function writeDraftBrowserAnnotations(
  sessionId: string,
  browserAnnotations: BrowserElementAnnotation[],
): void {
  write(sessionId, { ...read(sessionId), browserAnnotations })
}

export function writeDraftDelegateTarget(
  sessionId: string,
  delegateTarget: DelegateTarget | null,
): void {
  write(sessionId, { ...read(sessionId), delegateTarget })
}

export function writePendingSend(sessionId: string, pendingSend: PendingSend | null): void {
  write(sessionId, { ...read(sessionId), pendingSend })
}

/** Writes a pending draft now, for example when the composer unmounts. */
export function flushDraft(sessionId: string): void {
  store.flush(sessionId)
}

/** Every draft, saved or in memory, New session's included. */
export function draftIds(): string[] {
  return store.draftIds()
}

/**
 * The sessions whose draft, saved or in memory, holds text, an attachment, a comment, an artifact,
 * or a browser element reference.
 */
export function draftedSessions(): string[] {
  return store.draftedSessions()
}

export function clearDraft(sessionId: string): void {
  noteDraftText(sessionId, '')
  store.clear(sessionId)
}

/**
 * Reactive immutable snapshot of draft IDs currently holding unsent content — both real sessions
 * and New session targets (`new`, `new:project:<path>`, `new:scratch:<host|local>`,
 * `new:sub:<parentId>`), excluding `bot:*` — updated synchronously on `write()`, `clearDraft()`,
 * and `flushDraft()`, and synchronized across windows via storage events.
 */
export function draftedIds(): ReadonlySet<string> {
  return store.draftedIds()
}

let listeningStorage = false

function onStorageEvent(event: StorageEvent): void {
  store.handleStorageChange(event.key)
}

/** Subscribes to synchronous membership changes in `draftedIds()`, including cross-window storage updates. */
export function subscribeDraftedIds(listener: () => void): () => void {
  const unsubscribe = store.subscribeDraftedIds(listener)
  if (
    !listeningStorage &&
    typeof window !== 'undefined' &&
    typeof window.addEventListener === 'function'
  ) {
    window.addEventListener('storage', onStorageEvent)
    listeningStorage = true
  }
  return () => {
    unsubscribe()
    if (
      listeningStorage &&
      store.listenerCount() === 0 &&
      typeof window !== 'undefined' &&
      typeof window.removeEventListener === 'function'
    ) {
      window.removeEventListener('storage', onStorageEvent)
      listeningStorage = false
    }
  }
}

// The latest the marks hear of a change: a busy window has no idle time, a hidden one no frame.
const LATEST_MS = 100
const shownListeners = new Set<() => void>()
let stopListening: (() => void) | null = null
let telling: { frame: number; idle?: number; timer: ReturnType<typeof setTimeout> } | null = null

function tellShown(): void {
  if (telling) {
    cancelAnimationFrame(telling.frame)
    if (telling.idle !== undefined) cancelIdleCallback(telling.idle)
    clearTimeout(telling.timer)
    telling = null
  }
  for (const listener of [...shownListeners]) listener()
}

/**
 * Tells of a change in `draftedIds()` once a frame is drawn and nothing waits, for the marks that
 * show it: the character that starts a draft comes first.
 */
function subscribeShownDraftedIds(listener: () => void): () => void {
  shownListeners.add(listener)
  stopListening ??= subscribeDraftedIds(() => {
    telling ??= {
      // After the frame, once nothing waits, so the marks hold back no key typed right after.
      frame: requestAnimationFrame(() => {
        if (telling && typeof requestIdleCallback === 'function') {
          telling.idle = requestIdleCallback(tellShown)
        }
      }),
      timer: setTimeout(tellShown, LATEST_MS),
    }
  })
  return () => {
    shownListeners.delete(listener)
    if (shownListeners.size > 0) return
    stopListening?.()
    stopListening = null
  }
}

/** React hook returning the live `ReadonlySet<string>` of drafted session IDs. */
export function useDraftedIds(): ReadonlySet<string> {
  return useSyncExternalStore(subscribeShownDraftedIds, draftedIds, draftedIds)
}

/** Narrow React subscription deriving a stable primitive value from `draftedIds()`. */
export function useDraftedSelector<T>(selector: (ids: ReadonlySet<string>) => T, fallback: T): T {
  return useSyncExternalStore(
    subscribeShownDraftedIds,
    () => selector(draftedIds()),
    () => fallback,
  )
}

/** Narrow React hook reporting whether a single session currently holds an unsent composer draft. */
export function useHasSessionDraft(sessionId: string): boolean {
  return useDraftedSelector((ids) => ids.has(sessionId), false)
}
