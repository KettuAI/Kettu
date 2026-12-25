import { useEffect } from 'react'
import { create } from 'zustand'
import { SIDE_IMAGE_LIMIT, SIDE_QUOTE_CHARS } from '@shared/attachments'
import type { AgentId, SideChatImage, SideChatQueuedItem, SideChatView } from '@shared/thread'
import type { SideChatAskResult, SideChatImageInput } from '@shared/agent-host'
import { prepareImage } from '@renderer/features/session/composer/image-work'
import { leaveThread, sideChatPlace } from '@renderer/features/session/reading-position'
import { errorMessage, host, sessionHost } from '@renderer/lib/host'
import { ensureSessionStorageMigrated } from '@renderer/lib/session-storage-migration'
import { sendOnce } from '@renderer/lib/send-once'
import { i18n } from '@renderer/lib/i18n'
import { useThreadsStore } from '@renderer/stores/threads'
import { closeSidePanel, toggleSideChat, useViewStore } from '@renderer/stores/view'

/** An image staged in a session's side-chat input before it is sent. */
export interface SideDraftImage {
  key: string
  name: string
  status: 'adding' | 'ready' | 'failed'
  mimeType: string | null
  size: number | null
  thumb: string | null
  pixels: { width: number; height: number } | null
  scaled: { width: number; height: number } | null
  /** Base64 bytes ready to upload on send; null while adding/failed or when referencing `blob`. */
  data: string | null
  /** Existing session blob hash when restored from a queued item or retried entry. */
  blob: string | null
  error: string | null
}

/** What is being written in a session's side chat: the question, quote, and attached images. */
export interface SideDraft {
  text: string
  quote: string | null
  images: SideDraftImage[]
}

/** Monotonic per-field edit versions for a session's side-chat draft. */
export interface SideDraftVersion {
  text: number
  quote: number
}

/** Snapshot captured on submit so resolution only clears the draft content that was actually sent. */
export interface SubmittedSideDraft {
  text: string
  textVersion: number
  quote: string | null
  quoteVersion: number
  imageKeys: readonly string[]
}

/** Per-session overrides for side-chat questions; null fields follow the current session. */
export interface SideConfigOverride {
  agentId: AgentId | null
  model: string | null
  effort: string | null
  fast: boolean | null
}

/** Optional per-request overrides sent to `sessions.sideAsk`. */
export interface SideAskOverrides {
  model?: string
  effort?: string
  fast?: boolean
}

export const FOLLOW_SESSION_OVERRIDE: SideConfigOverride = {
  agentId: null,
  model: null,
  effort: null,
  fast: null,
}

interface SideChatStore {
  /** By session id. */
  drafts: Record<string, SideDraft>
  /** By session id: monotonic per-field draft edit versions for in-flight send guards. */
  draftVersions: Record<string, SideDraftVersion>
  /** By session id: true when ready draft images could not be persisted to storage. */
  draftImagesNotSaved: Record<string, boolean>
  /** By session id: token for a user-initiated side question awaiting its new entry to scroll into view. */
  pendingScroll: Record<string, number>
  /** By session id: side-chat agent/model/effort/fast overrides (all null = follow current session). */
  overrides: Record<string, SideConfigOverride>
  /** Asks for the focus in a session's side chat input once it shows; gone when it was taken. */
  focus: Record<string, number>
  /** By session id: when the newest answer the side chat has shown ended. */
  seen: Record<string, number>
  clearSession(sessionId: string): void
}

const EMPTY: SideDraft = { text: '', quote: null, images: [] }
const INITIAL_DRAFT_VERSION: SideDraftVersion = { text: 0, quote: 0 }
const IMAGE_NAME_RE = /\.(png|jpe?g|gif|webp|bmp|avif|heic|heif|tiff?)$/i
const GENERIC_PASTE_NAME_RE = /^image\.[a-z0-9]+$/i
const SIDE_DRAFT_PREFIX = 'side-draft:'
const SIDE_DRAFT_WRITE_DELAY_MS = 300
const MAX_SIDE_DRAFT_BYTES = 512 * 1024

interface PersistedSideDraftImage {
  name: string
  mimeType: string
  size: number | null
  thumb: string | null
  pixels: { width: number; height: number } | null
  scaled: { width: number; height: number } | null
  data: string | null
  blob: string | null
}

interface PersistedSideDraft {
  text: string
  quote: string | null
  images?: PersistedSideDraftImage[]
}

/** By session id: draft image slots held for queued questions being taken back for editing. */
const reservedSideImages = new Map<string, number>()
const sideEditsInFlight = new Set<string>()
const sideDraftTimers = new Map<string, ReturnType<typeof setTimeout>>()
const dirtySideDrafts = new Set<string>()
/** Sessions whose local in-memory draft is not fully represented on disk (oversized, quota error, or adding/failed images). */
const unpersistedSideDrafts = new Set<string>()
/** Last raw localStorage value read or written per session for cross-tab invalidation checks. */
const lastPersistedSideRaw = new Map<string, string>()

let nextSideImageKey = 1
let nextSideDraftVersion = 1
let nextSideSendToken = 1
let syncingSideFromStorage = false

function hasLocalSideEdits(sessionId: string): boolean {
  return dirtySideDrafts.has(sessionId) || unpersistedSideDrafts.has(sessionId)
}

function sideDraftStorage(): Storage | null {
  try {
    ensureSessionStorageMigrated()
    return typeof localStorage !== 'undefined' ? localStorage : null
  } catch {
    return null
  }
}

function isDimensions(value: unknown): value is { width: number; height: number } {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { width?: unknown }).width === 'number' &&
    Number.isFinite((value as { width: number }).width) &&
    typeof (value as { height?: unknown }).height === 'number' &&
    Number.isFinite((value as { height: number }).height)
  )
}

function parsePersistedSideDraft(raw: string): SideDraft | null {
  try {
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null
    const rec = parsed as Record<string, unknown>
    const text = typeof rec.text === 'string' ? rec.text : ''
    const quote = typeof rec.quote === 'string' ? rec.quote : null
    const images: SideDraftImage[] = []
    if (Array.isArray(rec.images)) {
      for (const item of rec.images) {
        if (images.length >= SIDE_IMAGE_LIMIT) break
        if (typeof item !== 'object' || item === null || Array.isArray(item)) continue
        const img = item as Record<string, unknown>
        if (typeof img.name !== 'string' || typeof img.mimeType !== 'string') continue
        const data = typeof img.data === 'string' ? img.data : null
        const blob = typeof img.blob === 'string' ? img.blob : null
        if (data === null && blob === null) continue
        const rawThumb =
          typeof img.thumb === 'string' && !img.thumb.startsWith('blob:') ? img.thumb : null
        const thumb = rawThumb ?? (data !== null ? `data:${img.mimeType};base64,${data}` : null)
        images.push({
          key: `si${nextSideImageKey++}`,
          name: img.name,
          status: 'ready',
          mimeType: img.mimeType,
          size: typeof img.size === 'number' && Number.isFinite(img.size) ? img.size : null,
          thumb,
          pixels: isDimensions(img.pixels) ? img.pixels : null,
          scaled: isDimensions(img.scaled) ? img.scaled : null,
          data,
          blob,
          error: null,
        })
      }
    }
    if (text === '' && quote === null && images.length === 0) return null
    return { text, quote, images }
  } catch {
    return null
  }
}

function loadPersistedSideDrafts(): Record<string, SideDraft> {
  const storage = sideDraftStorage()
  if (!storage) return {}
  const drafts: Record<string, SideDraft> = {}
  try {
    for (let i = 0; i < storage.length; i++) {
      const storageKey = storage.key(i)
      if (!storageKey || !storageKey.startsWith(SIDE_DRAFT_PREFIX)) continue
      const sessionId = storageKey.slice(SIDE_DRAFT_PREFIX.length)
      if (!sessionId) continue
      const raw = storage.getItem(storageKey)
      if (!raw) continue
      const parsed = parsePersistedSideDraft(raw)
      if (parsed) {
        drafts[sessionId] = parsed
        lastPersistedSideRaw.set(sessionId, raw)
      }
    }
  } catch {
    // Ignore storage read errors and start with empty in-memory side-chat drafts.
  }
  return drafts
}

function isSameSourceThumb(thumb: string | null, mimeType: string, data: string | null): boolean {
  if (!thumb || data === null) return false
  if (thumb === `data:${mimeType};base64,${data}`) return true
  const marker = ';base64,'
  const idx = thumb.indexOf(marker)
  return thumb.startsWith('data:') && idx > 5 && thumb.slice(idx + marker.length) === data
}

interface SerializedSideDraft {
  json: string | null
  imagesDropped: boolean
  hasReadyImages: boolean
  hasPendingOrFailedImages: boolean
  textOnlyJson: string | null
}

function serializeSideDraft(draft: SideDraft): SerializedSideDraft {
  let hasPendingOrFailedImages = false
  const readyImages: PersistedSideDraftImage[] = draft.images.flatMap((img) => {
    if (img.status !== 'ready') {
      hasPendingOrFailedImages = true
      return []
    }
    if (!img.mimeType || (img.data === null && img.blob === null)) {
      return []
    }
    const thumb =
      img.thumb &&
      !img.thumb.startsWith('blob:') &&
      !isSameSourceThumb(img.thumb, img.mimeType, img.data)
        ? img.thumb
        : null
    return [
      {
        name: img.name,
        mimeType: img.mimeType,
        size: img.size,
        thumb,
        pixels: img.pixels,
        scaled: img.scaled,
        data: img.data,
        blob: img.blob,
      },
    ]
  })
  const hasReadyImages = readyImages.length > 0
  const hasTextOrQuote = draft.text !== '' || draft.quote !== null
  const rawTextOnlyJson = hasTextOrQuote
    ? JSON.stringify({ text: draft.text, quote: draft.quote })
    : null
  const textOnlyJson =
    rawTextOnlyJson !== null && rawTextOnlyJson.length * 2 <= MAX_SIDE_DRAFT_BYTES
      ? rawTextOnlyJson
      : null
  if (!hasTextOrQuote && !hasReadyImages) {
    return {
      json: null,
      imagesDropped: false,
      hasReadyImages: false,
      hasPendingOrFailedImages,
      textOnlyJson: null,
    }
  }
  const full: PersistedSideDraft = {
    text: draft.text,
    quote: draft.quote,
    ...(hasReadyImages ? { images: readyImages } : {}),
  }
  const fullJson = JSON.stringify(full)
  if (fullJson.length * 2 <= MAX_SIDE_DRAFT_BYTES) {
    return {
      json: fullJson,
      imagesDropped: false,
      hasReadyImages,
      hasPendingOrFailedImages,
      textOnlyJson,
    }
  }
  if (hasReadyImages && readyImages.some((img) => img.thumb !== null)) {
    const withoutThumbs: PersistedSideDraft = {
      text: draft.text,
      quote: draft.quote,
      images: readyImages.map((img) => ({ ...img, thumb: null })),
    }
    const withoutThumbsJson = JSON.stringify(withoutThumbs)
    if (withoutThumbsJson.length * 2 <= MAX_SIDE_DRAFT_BYTES) {
      return {
        json: withoutThumbsJson,
        imagesDropped: false,
        hasReadyImages,
        hasPendingOrFailedImages,
        textOnlyJson,
      }
    }
  }
  return {
    json: textOnlyJson,
    imagesDropped: hasReadyImages,
    hasReadyImages,
    hasPendingOrFailedImages,
    textOnlyJson,
  }
}

function setDraftImagesNotSavedFlag(sessionId: string, notSaved: boolean): void {
  const current = useSideChatStore.getState().draftImagesNotSaved[sessionId] === true
  if (current === notSaved) return
  useSideChatStore.setState((s) => {
    if (notSaved) {
      return { draftImagesNotSaved: { ...s.draftImagesNotSaved, [sessionId]: true } }
    }
    if (!(sessionId in s.draftImagesNotSaved)) return s
    const draftImagesNotSaved = { ...s.draftImagesNotSaved }
    delete draftImagesNotSaved[sessionId]
    return { draftImagesNotSaved }
  })
}

function writePersistedSideDraft(sessionId: string): void {
  const timer = sideDraftTimers.get(sessionId)
  if (timer) {
    clearTimeout(timer)
    sideDraftTimers.delete(sessionId)
  }
  dirtySideDrafts.delete(sessionId)
  const storage = sideDraftStorage()
  const draft = useSideChatStore.getState().drafts[sessionId]
  if (!storage) {
    if (draft) unpersistedSideDrafts.add(sessionId)
    else unpersistedSideDrafts.delete(sessionId)
    return
  }
  const storageKey = `${SIDE_DRAFT_PREFIX}${sessionId}`
  if (!draft) {
    unpersistedSideDrafts.delete(sessionId)
    lastPersistedSideRaw.delete(sessionId)
    setDraftImagesNotSavedFlag(sessionId, false)
    try {
      storage.removeItem(storageKey)
    } catch {
      // Ignore storage removal errors.
    }
    return
  }
  const serialized = serializeSideDraft(draft)
  let imagesDropped = serialized.imagesDropped
  let writeFailed = false
  let writtenRaw: string | null = null
  try {
    if (serialized.json === null) {
      storage.removeItem(storageKey)
      writtenRaw = null
    } else {
      storage.setItem(storageKey, serialized.json)
      writtenRaw = serialized.json
    }
  } catch {
    writeFailed = true
    if (serialized.hasReadyImages) imagesDropped = true
    // If saving with images hit browser storage quota, still try preserving text and quote.
    if (serialized.textOnlyJson !== null && serialized.json !== serialized.textOnlyJson) {
      try {
        storage.setItem(storageKey, serialized.textOnlyJson)
        writtenRaw = serialized.textOnlyJson
      } catch {
        // Keep the full draft in memory when storage is completely full.
      }
    }
  }
  const nonEmpty = draft.text !== '' || draft.quote !== null || draft.images.length > 0
  const fullyPersisted =
    !writeFailed &&
    !imagesDropped &&
    !serialized.hasPendingOrFailedImages &&
    !(serialized.json === null && nonEmpty)
  if (fullyPersisted) {
    unpersistedSideDrafts.delete(sessionId)
  } else {
    unpersistedSideDrafts.add(sessionId)
  }
  if (!writeFailed || writtenRaw !== null) {
    if (writtenRaw === null) lastPersistedSideRaw.delete(sessionId)
    else lastPersistedSideRaw.set(sessionId, writtenRaw)
  }
  setDraftImagesNotSavedFlag(sessionId, imagesDropped)
}

function scheduleSideDraftWrite(sessionId: string): void {
  dirtySideDrafts.add(sessionId)
  const prev = sideDraftTimers.get(sessionId)
  if (prev) clearTimeout(prev)
  sideDraftTimers.set(
    sessionId,
    setTimeout(() => writePersistedSideDraft(sessionId), SIDE_DRAFT_WRITE_DELAY_MS),
  )
}

/** Flushes all pending debounced side-chat drafts to localStorage immediately. */
export function flushSideDrafts(): void {
  for (const sessionId of [...dirtySideDrafts]) writePersistedSideDraft(sessionId)
}

function syncCleanSideDraft(sessionId: string): void {
  if (!sessionId || hasLocalSideEdits(sessionId)) return
  const storage = sideDraftStorage()
  if (!storage) return
  let raw: string | null
  try {
    raw = storage.getItem(`${SIDE_DRAFT_PREFIX}${sessionId}`)
  } catch {
    return
  }
  const previousRaw = lastPersistedSideRaw.get(sessionId) ?? null
  if (raw === previousRaw) return
  const parsed = raw !== null ? parsePersistedSideDraft(raw) : null
  if (raw !== null) lastPersistedSideRaw.set(sessionId, raw)
  else lastPersistedSideRaw.delete(sessionId)
  const toRevoke = new Set<string>()
  syncingSideFromStorage = true
  try {
    useSideChatStore.setState((s) => {
      const prev = s.drafts[sessionId]
      if (prev) {
        for (const img of prev.images) {
          if (img.thumb) toRevoke.add(img.thumb)
        }
      }
      const next: Partial<SideChatStore> = {}
      if (sessionId in s.draftImagesNotSaved) {
        const draftImagesNotSaved = { ...s.draftImagesNotSaved }
        delete draftImagesNotSaved[sessionId]
        next.draftImagesNotSaved = draftImagesNotSaved
      }
      if (parsed === null) {
        if (!prev) return Object.keys(next).length > 0 ? next : s
        const drafts = { ...s.drafts }
        delete drafts[sessionId]
        next.drafts = drafts
      } else {
        next.drafts = { ...s.drafts, [sessionId]: parsed }
      }
      const prevDraft = prev ?? EMPTY
      const nextDraft = parsed ?? EMPTY
      const textChanged = nextDraft.text !== prevDraft.text
      const quoteChanged = nextDraft.quote !== prevDraft.quote
      if (textChanged || quoteChanged) {
        const prevVersion = s.draftVersions[sessionId] ?? INITIAL_DRAFT_VERSION
        next.draftVersions = {
          ...s.draftVersions,
          [sessionId]: {
            text: textChanged ? nextSideDraftVersion++ : prevVersion.text,
            quote: quoteChanged ? nextSideDraftVersion++ : prevVersion.quote,
          },
        }
      }
      return next
    })
  } finally {
    syncingSideFromStorage = false
  }
  for (const url of toRevoke) revokeObjectUrlIfBlob(url)
}

/**
 * Reconciles clean cached side-chat drafts from current storage on cross-tab `storage` events
 * without clobbering active unsaved edits in this tab.
 */
export function handleSideDraftStorageChange(eventKey: string | null): void {
  if (eventKey === null) {
    const ids = new Set<string>([
      ...Object.keys(useSideChatStore.getState().drafts),
      ...lastPersistedSideRaw.keys(),
    ])
    const storage = sideDraftStorage()
    if (storage) {
      try {
        for (let i = 0; i < storage.length; i++) {
          const storageKey = storage.key(i)
          if (storageKey?.startsWith(SIDE_DRAFT_PREFIX)) {
            const sessionId = storageKey.slice(SIDE_DRAFT_PREFIX.length)
            if (sessionId) ids.add(sessionId)
          }
        }
      } catch {
        // Ignore storage enumeration errors.
      }
    }
    for (const sessionId of ids) syncCleanSideDraft(sessionId)
    return
  }
  if (!eventKey.startsWith(SIDE_DRAFT_PREFIX)) return
  syncCleanSideDraft(eventKey.slice(SIDE_DRAFT_PREFIX.length))
}

function onSideDraftStorageEvent(event: StorageEvent): void {
  const storage = sideDraftStorage()
  if (event.storageArea && storage && event.storageArea !== storage) return
  handleSideDraftStorageChange(event.key)
}

export const useSideChatStore = create<SideChatStore>(() => ({
  drafts: loadPersistedSideDrafts(),
  draftVersions: {},
  draftImagesNotSaved: {},
  pendingScroll: {},
  overrides: {},
  focus: {},
  seen: {},
  clearSession(sessionId) {
    clearSideChatSession(sessionId)
  },
}))

useSideChatStore.subscribe((state, previous) => {
  if (syncingSideFromStorage || state.drafts === previous.drafts) return
  const ids = new Set([...Object.keys(previous.drafts), ...Object.keys(state.drafts)])
  for (const sessionId of ids) {
    if (state.drafts[sessionId] === previous.drafts[sessionId]) continue
    if (!(sessionId in state.drafts)) {
      writePersistedSideDraft(sessionId)
    } else {
      scheduleSideDraftWrite(sessionId)
    }
  }
})

if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  window.addEventListener('pagehide', flushSideDrafts)
  window.addEventListener('beforeunload', flushSideDrafts)
  window.addEventListener('storage', onSideDraftStorageEvent)
}
if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') flushSideDrafts()
  })
}

function revokeObjectUrlIfBlob(url: string | null | undefined): void {
  if (
    url &&
    url.startsWith('blob:') &&
    typeof URL !== 'undefined' &&
    typeof URL.revokeObjectURL === 'function'
  ) {
    URL.revokeObjectURL(url)
  }
}

function hasSideDraftImage(sessionId: string, key: string): boolean {
  const draft = useSideChatStore.getState().drafts[sessionId]
  return draft !== undefined && draft.images.some((img) => img.key === key)
}

/** How many more images a session's side-chat draft takes, apart from the slots held for edits. */
function sideImageRoom(sessionId: string): number {
  const held = reservedSideImages.get(sessionId) ?? 0
  return Math.max(0, SIDE_IMAGE_LIMIT - sideDraft(sessionId).images.length - held)
}

export function sideDraft(sessionId: string): SideDraft {
  return useSideChatStore.getState().drafts[sessionId] ?? EMPTY
}

export function setSideDraft(sessionId: string, changes: Partial<SideDraft>): void {
  syncCleanSideDraft(sessionId)
  const toRevoke = new Set<string>()
  useSideChatStore.setState((s) => {
    const prev = s.drafts[sessionId]
    const prevDraft = prev ?? EMPTY
    const next: SideDraft = { ...prevDraft, ...changes }
    const textChanged = changes.text !== undefined && changes.text !== prevDraft.text
    const quoteChanged = changes.quote !== undefined && changes.quote !== prevDraft.quote
    const imagesProvided = changes.images !== undefined
    if (!textChanged && !quoteChanged && !imagesProvided) return s
    if (prev && imagesProvided) {
      const kept = new Set(next.images.map((img) => img.thumb).filter(Boolean))
      for (const img of prev.images) {
        if (img.thumb && !kept.has(img.thumb)) toRevoke.add(img.thumb)
      }
    }
    const prevVersion = s.draftVersions[sessionId] ?? INITIAL_DRAFT_VERSION
    const nextVersion =
      textChanged || quoteChanged
        ? {
            text: textChanged ? nextSideDraftVersion++ : prevVersion.text,
            quote: quoteChanged ? nextSideDraftVersion++ : prevVersion.quote,
          }
        : null
    const versionPatch = nextVersion
      ? { draftVersions: { ...s.draftVersions, [sessionId]: nextVersion } }
      : {}
    const clearNotSaved =
      next.images.length === 0 && sessionId in s.draftImagesNotSaved
        ? (() => {
            const draftImagesNotSaved = { ...s.draftImagesNotSaved }
            delete draftImagesNotSaved[sessionId]
            return { draftImagesNotSaved }
          })()
        : {}
    const isEmpty = next.text === '' && next.quote === null && next.images.length === 0
    if (isEmpty) {
      if (!prev) return nextVersion ? { ...versionPatch, ...clearNotSaved } : s
      const drafts = { ...s.drafts }
      delete drafts[sessionId]
      return { drafts, ...versionPatch, ...clearNotSaved }
    }
    return { drafts: { ...s.drafts, [sessionId]: next }, ...versionPatch, ...clearNotSaved }
  })
  for (const url of toRevoke) revokeObjectUrlIfBlob(url)
}

/** Captures a session's current draft, wire image inputs, and version snapshot before sending. */
export function captureSideDraft(sessionId: string): {
  draft: SideDraft
  images: SideChatImageInput[]
  submitted: SubmittedSideDraft
} {
  const state = useSideChatStore.getState()
  const draft = state.drafts[sessionId] ?? EMPTY
  const version = state.draftVersions[sessionId] ?? INITIAL_DRAFT_VERSION
  const images: SideChatImageInput[] = []
  const imageKeys: string[] = []
  for (const img of draft.images) {
    if (img.status !== 'ready' || !img.mimeType) continue
    if (img.data !== null) {
      images.push({
        mimeType: img.mimeType,
        data: img.data,
        name: img.name,
        thumb: img.thumb,
      })
      imageKeys.push(img.key)
    } else if (img.blob !== null) {
      images.push({
        blob: img.blob,
        mimeType: img.mimeType,
        name: img.name,
        thumb: img.thumb,
      })
      imageKeys.push(img.key)
    }
  }
  return {
    draft,
    images,
    submitted: {
      text: draft.text,
      textVersion: version.text,
      quote: draft.quote,
      quoteVersion: version.quote,
      imageKeys,
    },
  }
}

/**
 * Clears only the parts of a session's side-chat draft that still match `submitted`, preserving
 * any newer text, quote, or images edited while the request was in flight.
 */
export function clearSubmittedSideDraft(sessionId: string, submitted: SubmittedSideDraft): void {
  const toRevoke = new Set<string>()
  const submittedImageKeys = submitted.imageKeys.length > 0 ? new Set(submitted.imageKeys) : null
  useSideChatStore.setState((s) => {
    const prev = s.drafts[sessionId]
    if (!prev) return s
    const currentVersion = s.draftVersions[sessionId] ?? INITIAL_DRAFT_VERSION
    const clearText = currentVersion.text === submitted.textVersion && prev.text === submitted.text
    const clearQuote =
      currentVersion.quote === submitted.quoteVersion && prev.quote === submitted.quote
    const nextText = clearText ? '' : prev.text
    const nextQuote = clearQuote ? null : prev.quote
    const nextImages = submittedImageKeys
      ? prev.images.filter((img) => !submittedImageKeys.has(img.key))
      : prev.images
    const textCleared = nextText !== prev.text
    const quoteCleared = nextQuote !== prev.quote
    const imagesCleared = nextImages.length !== prev.images.length
    if (!textCleared && !quoteCleared && !imagesCleared) return s
    if (imagesCleared) {
      const kept = new Set(nextImages.map((img) => img.thumb).filter(Boolean))
      for (const img of prev.images) {
        if (img.thumb && !kept.has(img.thumb)) toRevoke.add(img.thumb)
      }
    }
    const nextVersion =
      textCleared || quoteCleared
        ? {
            text: textCleared ? nextSideDraftVersion++ : currentVersion.text,
            quote: quoteCleared ? nextSideDraftVersion++ : currentVersion.quote,
          }
        : null
    const versionPatch = nextVersion
      ? { draftVersions: { ...s.draftVersions, [sessionId]: nextVersion } }
      : {}
    const clearNotSaved =
      nextImages.length === 0 && sessionId in s.draftImagesNotSaved
        ? (() => {
            const draftImagesNotSaved = { ...s.draftImagesNotSaved }
            delete draftImagesNotSaved[sessionId]
            return { draftImagesNotSaved }
          })()
        : {}
    const isEmpty = nextText === '' && nextQuote === null && nextImages.length === 0
    if (isEmpty) {
      const drafts = { ...s.drafts }
      delete drafts[sessionId]
      return { drafts, ...versionPatch, ...clearNotSaved }
    }
    return {
      drafts: {
        ...s.drafts,
        [sessionId]: { text: nextText, quote: nextQuote, images: nextImages },
      },
      ...versionPatch,
      ...clearNotSaved,
    }
  })
  for (const url of toRevoke) revokeObjectUrlIfBlob(url)
}

/** Drops all side-chat draft, override, focus, and seen state for a removed or archived session. */
export function clearSideChatSession(sessionId: string): void {
  const timer = sideDraftTimers.get(sessionId)
  if (timer) {
    clearTimeout(timer)
    sideDraftTimers.delete(sessionId)
  }
  dirtySideDrafts.delete(sessionId)
  unpersistedSideDrafts.delete(sessionId)
  lastPersistedSideRaw.delete(sessionId)
  try {
    sideDraftStorage()?.removeItem(`${SIDE_DRAFT_PREFIX}${sessionId}`)
  } catch {
    // Ignore storage removal errors.
  }
  const toRevoke = new Set<string>()
  useSideChatStore.setState((s) => {
    const prevDraft = s.drafts[sessionId]
    const hasDraft = prevDraft !== undefined
    const hasDraftVersion = sessionId in s.draftVersions
    const hasNotSaved = sessionId in s.draftImagesNotSaved
    const hasPendingScroll = sessionId in s.pendingScroll
    const hasOverride = sessionId in s.overrides
    const hasFocus = sessionId in s.focus
    const hasSeen = sessionId in s.seen
    if (
      !hasDraft &&
      !hasDraftVersion &&
      !hasNotSaved &&
      !hasPendingScroll &&
      !hasOverride &&
      !hasFocus &&
      !hasSeen
    ) {
      return s
    }
    if (prevDraft) {
      for (const img of prevDraft.images) {
        if (img.thumb) toRevoke.add(img.thumb)
      }
    }
    const next: Partial<SideChatStore> = {}
    if (hasDraft) {
      const drafts = { ...s.drafts }
      delete drafts[sessionId]
      next.drafts = drafts
    }
    if (hasDraftVersion) {
      const draftVersions = { ...s.draftVersions }
      delete draftVersions[sessionId]
      next.draftVersions = draftVersions
    }
    if (hasNotSaved) {
      const draftImagesNotSaved = { ...s.draftImagesNotSaved }
      delete draftImagesNotSaved[sessionId]
      next.draftImagesNotSaved = draftImagesNotSaved
    }
    if (hasPendingScroll) {
      const pendingScroll = { ...s.pendingScroll }
      delete pendingScroll[sessionId]
      next.pendingScroll = pendingScroll
    }
    if (hasOverride) {
      const overrides = { ...s.overrides }
      delete overrides[sessionId]
      next.overrides = overrides
    }
    if (hasFocus) {
      const focus = { ...s.focus }
      delete focus[sessionId]
      next.focus = focus
    }
    if (hasSeen) {
      const seen = { ...s.seen }
      delete seen[sessionId]
      next.seen = seen
    }
    return next
  })
  for (const url of toRevoke) revokeObjectUrlIfBlob(url)
}

export function sideOverride(sessionId: string): SideConfigOverride {
  return useSideChatStore.getState().overrides[sessionId] ?? FOLLOW_SESSION_OVERRIDE
}

export function setSideOverride(sessionId: string, changes: Partial<SideConfigOverride>): void {
  useSideChatStore.setState((s) => {
    const next: SideConfigOverride = {
      ...(s.overrides[sessionId] ?? FOLLOW_SESSION_OVERRIDE),
      ...changes,
    }
    const isEmpty =
      next.agentId === null && next.model === null && next.effort === null && next.fast === null
    if (isEmpty) {
      if (!(sessionId in s.overrides)) return s
      const overrides = { ...s.overrides }
      delete overrides[sessionId]
      return { overrides }
    }
    return { overrides: { ...s.overrides, [sessionId]: next } }
  })
}

export function resetSideOverride(sessionId: string): void {
  useSideChatStore.setState((s) => {
    if (!(sessionId in s.overrides)) return s
    const overrides = { ...s.overrides }
    delete overrides[sessionId]
    return { overrides }
  })
}

function patchSideDraftImage(
  sessionId: string,
  key: string,
  changes: Partial<SideDraftImage>,
): void {
  useSideChatStore.setState((s) => {
    const draft = s.drafts[sessionId]
    if (!draft || !draft.images.some((img) => img.key === key)) return s
    return {
      drafts: {
        ...s.drafts,
        [sessionId]: {
          ...draft,
          images: draft.images.map((img) => (img.key === key ? { ...img, ...changes } : img)),
        },
      },
    }
  })
}

function bytesToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer)
  let binary = ''
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  }
  return btoa(binary)
}

function isImageFile(file: File): boolean {
  if (file.type === 'image/svg+xml') return false
  return file.type.startsWith('image/') || IMAGE_NAME_RE.test(file.name)
}

function nextSideImageNumber(items: readonly SideDraftImage[]): number {
  const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const [before = '', after = ''] = i18n
    .t('composer:attachments.imageName', { number: '\u0000' })
    .split('\u0000')
  const pattern = new RegExp(`^${escape(before)}(\\d+)${escape(after)}$`)
  let highest = 0
  for (const item of items) {
    const match = pattern.exec(item.name)
    if (match) highest = Math.max(highest, Number(match[1]))
  }
  return highest + 1
}

/**
 * Adds pasted, dropped, or picked image files to a session's side-chat draft, reusing the main
 * composer's image worker for scaling and WebP thumbnail generation.
 */
export function attachSideImages(
  sessionId: string,
  files: readonly File[],
  options?: { pasted?: boolean },
): { added: number; skippedNonImages: number; overflow: number } {
  syncCleanSideDraft(sessionId)
  const imageFiles = files.filter(isImageFile)
  const skippedNonImages = files.length - imageFiles.length
  if (imageFiles.length === 0) {
    return { added: 0, skippedNonImages, overflow: 0 }
  }
  const current = sideDraft(sessionId).images
  const taken = imageFiles.slice(0, sideImageRoom(sessionId))
  const overflow = imageFiles.length - taken.length
  if (taken.length === 0) {
    return { added: 0, skippedNonImages, overflow }
  }
  let number = nextSideImageNumber(current)
  const added: SideDraftImage[] = taken.map((file) => {
    const useNumbered =
      options?.pasted === true || file.name === '' || GENERIC_PASTE_NAME_RE.test(file.name)
    return {
      key: `si${nextSideImageKey++}`,
      name: useNumbered
        ? i18n.t('composer:attachments.imageName', { number: number++ })
        : file.name,
      status: 'adding',
      mimeType: file.type || null,
      size: file.size,
      thumb: null,
      pixels: null,
      scaled: null,
      data: null,
      blob: null,
      error: null,
    }
  })
  setSideDraft(sessionId, { images: [...current, ...added] })
  added.forEach((item, index) => prepareSideImage(sessionId, item.key, taken[index]!))
  return { added: added.length, skippedNonImages, overflow }
}

function prepareSideImage(sessionId: string, key: string, file: File): void {
  void prepareImage(file, { preserveAnimated: false }).then(
    (prepared) => {
      if (!hasSideDraftImage(sessionId, key)) {
        revokeObjectUrlIfBlob(prepared.thumb)
        return
      }
      patchSideDraftImage(sessionId, key, {
        status: 'ready',
        mimeType: prepared.mimeType,
        size: prepared.bytes.byteLength,
        thumb: prepared.thumb,
        pixels: { width: prepared.width, height: prepared.height },
        scaled: prepared.scaled,
        data: bytesToBase64(prepared.bytes),
        error: null,
      })
    },
    (reason: unknown) => {
      if (!hasSideDraftImage(sessionId, key)) return
      patchSideDraftImage(sessionId, key, {
        status: 'failed',
        error: errorMessage(reason),
      })
    },
  )
}

/**
 * Adds a picture of a message to a session's side-chat draft; its slot is held while `read` brings
 * the file. Returns false when the draft is full. Throws when it cannot be read, leaving none.
 */
export async function attachSidePicture(
  sessionId: string,
  picture: { name: string | null; thumb?: string | null },
  read: () => Promise<File>,
): Promise<boolean> {
  syncCleanSideDraft(sessionId)
  if (sideImageRoom(sessionId) <= 0) return false
  const current = sideDraft(sessionId).images
  const key = `si${nextSideImageKey++}`
  const name =
    picture.name ??
    i18n.t('composer:attachments.imageName', { number: nextSideImageNumber(current) })
  const item: SideDraftImage = {
    key,
    name,
    status: 'adding',
    mimeType: null,
    size: null,
    thumb: picture.thumb ?? null,
    pixels: null,
    scaled: null,
    data: null,
    blob: null,
    error: null,
  }
  setSideDraft(sessionId, { images: [...current, item] })
  try {
    const file = await read()
    if (file.type === 'image/svg+xml') {
      throw new Error(i18n.t('session:media.unsupportedShort'))
    }
    prepareSideImage(sessionId, key, file)
    return true
  } catch (error) {
    removeSideImage(sessionId, key)
    throw error
  }
}

/** Removes one staged image from a session's side-chat draft. */
export function removeSideImage(sessionId: string, key: string): void {
  const draft = sideDraft(sessionId)
  if (!draft.images.some((img) => img.key === key)) return
  setSideDraft(sessionId, { images: draft.images.filter((img) => img.key !== key) })
}

/** The queued question's quote ahead of the draft's, a blank line between; equal ones once. */
function joinSideQuotes(queued: string | null, draft: string | null): string | null {
  if (!queued || !draft || queued === draft) return queued || draft
  return `${queued}\n\n${draft}`
}

/** Why a queued question does not fit the draft as it is now; null when it does. */
export function queuedSideBlock(
  sessionId: string,
  item: SideChatQueuedItem,
): 'full' | 'quoteTooLong' | null {
  if ((item.images?.length ?? 0) > sideImageRoom(sessionId)) return 'full'
  const { quote } = sideDraft(sessionId)
  const joined = joinSideQuotes(item.quote, quote)
  // A quote left as it was is not this restore's to refuse.
  if (joined !== quote && joined !== item.quote && joined!.length > SIDE_QUOTE_CHARS) {
    return 'quoteTooLong'
  }
  return null
}

/**
 * Puts a question taken off the side queue back into the draft, ahead of what is written there.
 * Leaves the draft untouched and returns false when its images or the joined quotes do not fit.
 */
export function restoreQueuedSide(sessionId: string, item: SideChatQueuedItem): boolean {
  syncCleanSideDraft(sessionId)
  if (queuedSideBlock(sessionId, item) !== null) return false
  const images = item.images ?? []
  const current = sideDraft(sessionId)
  const restored: SideDraftImage[] = images.map((img) => ({
    key: `si${nextSideImageKey++}`,
    name: img.name,
    status: 'ready',
    mimeType: img.mimeType,
    size: img.size,
    thumb: img.thumb,
    pixels: null,
    scaled: null,
    data: null,
    blob: img.blob,
    error: null,
  }))
  setSideDraft(sessionId, {
    text:
      item.question && current.text.trim()
        ? `${item.question}\n${current.text}`
        : item.question || current.text,
    quote: joinSideQuotes(item.quote, current.quote),
    ...(restored.length > 0 ? { images: [...current.images, ...restored] } : {}),
  })
  return true
}

/**
 * Takes a queued question back into the draft for editing. Its images' slots and the joined quotes'
 * length are checked before it leaves the queue, so it stays queued when the draft has no room. The
 * slots are held meanwhile; a passage quoted meanwhile can still leave no room, and then `displaced`
 * tells the caller to offer the question back, since it is in neither place.
 */
export async function editQueuedSide(
  sessionId: string,
  item: SideChatQueuedItem,
): Promise<'restored' | 'full' | 'quoteTooLong' | 'displaced' | 'gone'> {
  const editKey = `${sessionId}\0${item.id}`
  if (sideEditsInFlight.has(editKey)) return 'gone'
  const count = item.images?.length ?? 0
  const blocked = queuedSideBlock(sessionId, item)
  if (blocked !== null) return blocked
  sideEditsInFlight.add(editKey)
  reservedSideImages.set(sessionId, (reservedSideImages.get(sessionId) ?? 0) + count)
  let removed: boolean
  try {
    removed = (await unqueueSide(sessionId, item.id)).removed
  } finally {
    sideEditsInFlight.delete(editKey)
    const held = (reservedSideImages.get(sessionId) ?? 0) - count
    if (held > 0) reservedSideImages.set(sessionId, held)
    else reservedSideImages.delete(sessionId)
  }
  if (!removed) return 'gone'
  return restoreQueuedSide(sessionId, item) ? 'restored' : 'displaced'
}

/** Converts ready draft images into wire `SideChatImageInput` payloads. */
export function sideImageInputs(images: readonly SideDraftImage[]): SideChatImageInput[] {
  const out: SideChatImageInput[] = []
  for (const img of images) {
    if (img.status !== 'ready' || !img.mimeType) continue
    if (img.data !== null) {
      out.push({
        mimeType: img.mimeType,
        data: img.data,
        name: img.name,
        thumb: img.thumb,
      })
    } else if (img.blob !== null) {
      out.push({
        blob: img.blob,
        mimeType: img.mimeType,
        name: img.name,
        thumb: img.thumb,
      })
    }
  }
  return out
}

/** Converts stored `SideChatImage` references into wire `SideChatImageInput` payloads for retry/undo. */
export function storedImageInputs(
  images: readonly SideChatImage[] | undefined,
): SideChatImageInput[] | undefined {
  if (!images || images.length === 0) return undefined
  return images.map((img) => ({
    blob: img.blob,
    mimeType: img.mimeType,
    name: img.name,
    thumb: img.thumb,
  }))
}

/** Selects a session's side chat tab with the focus in its input, a passage quoted when given. */
export function openSideChat(sessionId: string, quote?: string): void {
  toggleSideChat(sessionId, true)
  syncCleanSideDraft(sessionId)
  useSideChatStore.setState((s) => {
    const focus = { ...s.focus, [sessionId]: (s.focus[sessionId] ?? 0) + 1 }
    if (quote === undefined) return { focus }
    const prevVersion = s.draftVersions[sessionId] ?? INITIAL_DRAFT_VERSION
    return {
      drafts: {
        ...s.drafts,
        [sessionId]: { ...(s.drafts[sessionId] ?? EMPTY), quote },
      },
      draftVersions: {
        ...s.draftVersions,
        [sessionId]: { ...prevVersion, quote: nextSideDraftVersion++ },
      },
      focus,
    }
  })
}

function clearPendingSideScroll(sessionId: string, token?: number): void {
  const current = useSideChatStore.getState().pendingScroll[sessionId]
  if (current === undefined) return
  if (token !== undefined && current !== token) return
  useSideChatStore.setState((s) => {
    const now = s.pendingScroll[sessionId]
    if (now === undefined || (token !== undefined && now !== token)) return s
    const pendingScroll = { ...s.pendingScroll }
    delete pendingScroll[sessionId]
    return { pendingScroll }
  })
}

/** Consumes the pending user-send scroll marker for `sessionId`, returning whether one was set. */
export function consumeSideChatScroll(sessionId: string): boolean {
  if (!(sessionId in useSideChatStore.getState().pendingScroll)) return false
  clearPendingSideScroll(sessionId)
  return true
}

/**
 * Whether the focus was asked for in a session's side chat, which holds once: a request kept would
 * take the focus each time the session is shown again.
 */
export function takeSideChatFocus(sessionId: string): boolean {
  if (!(sessionId in useSideChatStore.getState().focus)) return false
  useSideChatStore.setState((s) => {
    const focus = { ...s.focus }
    delete focus[sessionId]
    return { focus }
  })
  return true
}

/**
 * Mod+J: selects the side chat's tab and moves the focus into it, and folds the side panel away
 * when the focus is already in it.
 */
export function toggleSideChatFocus(sessionId: string, focused: boolean): void {
  const open = useViewStore.getState().sidePane[sessionId] === 'sideChat'
  if (open && focused) closeSidePanel(sessionId)
  else openSideChat(sessionId)
}

/** When the newest answered or failed side question ended; 0 for none. */
function latestAnswerEnd(side: SideChatView | null | undefined): number {
  let latest = 0
  for (const entry of side?.entries ?? []) {
    if (entry.status === 'answered' || entry.status === 'failed') {
      latest = Math.max(latest, entry.answeredAt ?? 0)
    }
  }
  return latest
}

/**
 * Whether a side question ended while the side chat was not shown, for the dot on its tab. What is
 * there when the mark first shows, and everything while the chat shows, counts as seen.
 */
export function useSideChatNews(sessionId: string | null): boolean {
  const key = sessionId ?? ''
  const latest = useThreadsStore((s) => latestAnswerEnd(s.replicas[key]?.state?.session.sideChat))
  const seen = useSideChatStore((s) => s.seen[key])
  const open = useViewStore((s) => s.sidePane[key] === 'sideChat')
  useEffect(() => {
    if (key !== '' && (open || seen === undefined) && seen !== latest) {
      useSideChatStore.setState((s) => ({ seen: { ...s.seen, [key]: latest } }))
    }
  }, [key, open, seen, latest])
  return !open && seen !== undefined && latest > seen
}

/**
 * Asks a side question; while answering, queues or steers according to `mode`. `onArrived` hears
 * of one that failed for want of an answer and had been asked all the same.
 */
export function askSide(
  sessionId: string,
  question: string,
  quote: string | null,
  agentId?: AgentId,
  mode?: 'queue' | 'steer',
  images?: readonly SideChatImageInput[],
  overrides?: SideAskOverrides,
  onArrived?: () => void,
): Promise<SideChatAskResult> {
  // What is answered by now counts as seen, so an answer that ends while the chat is closed or
  // the session is elsewhere shows on the button.
  const latest = latestAnswerEnd(
    useThreadsStore.getState().replicas[sessionId]?.state?.session.sideChat,
  )
  const sendToken = nextSideSendToken++
  useSideChatStore.setState((s) => ({
    seen: { ...s.seen, [sessionId]: latest },
    pendingScroll: { ...s.pendingScroll, [sessionId]: sendToken },
  }))
  // Asked while the pane is closed, the question shows once it opens rather than the old place.
  leaveThread(sideChatPlace(sessionId), null)
  const params = {
    sessionId,
    question,
    ...(quote ? { quote } : {}),
    ...(agentId ? { agentId } : {}),
    ...(overrides?.model ? { model: overrides.model } : {}),
    ...(overrides?.effort ? { effort: overrides.effort } : {}),
    ...(overrides?.fast !== undefined ? { fast: overrides.fast } : {}),
    ...(images && images.length > 0 ? { images: [...images] } : {}),
  }
  const promise = sendOnce({
    place: 'side-chat',
    hostId: sessionHost(sessionId),
    scope: sessionId,
    // Not the mode: whether an answer still runs may have changed by the time it is sent again.
    sent: params,
    send: (requestId) =>
      host('sessions.sideAsk', { ...params, ...(mode ? { mode } : {}), requestId }),
    onArrived,
  })
  void promise.then(
    (result) => {
      if (result.outcome !== 'started') clearPendingSideScroll(sessionId, sendToken)
    },
    () => {
      clearPendingSideScroll(sessionId, sendToken)
    },
  )
  return promise
}

/** Removes one pending question from the session's side-chat queue. */
export function unqueueSide(sessionId: string, itemId: string): Promise<{ removed: boolean }> {
  return host('sessions.sideUnqueue', { sessionId, itemId })
}

/** Steers a queued side question into the running Codex side-chat turn, or keeps it queued. */
export function steerSide(
  sessionId: string,
  itemId: string,
): Promise<{ outcome: 'steered' | 'queued' }> {
  return host('sessions.sideSteer', { sessionId, itemId })
}

/** The question a composer text that starts with `/btw` asks; null for any other text. */
export function sideQuestionOf(text: string): string | null {
  const match = /^\/btw(?:\s+([\s\S]*))?$/.exec(text.trim())
  return match ? (match[1] ?? '').trim() : null
}
