// Entries as they are written to and read back from the thread store.

import { createHash } from 'node:crypto'
import {
  coalescePatches,
  harnessOf,
  stripLegacyBotContextFromEntry,
  stripToolOutputMeta,
  type Patch,
  type PatchBatch,
  type SessionView,
  type ThreadEntry,
  type ThreadState,
  type UserContent,
} from '@shared/thread'
import type { SessionRecord } from '../storage'
import { stripSuggestionMarker } from '../next-message-marker'
import type { StoredSideChat } from '../threads/side-chat'
import {
  INLINE_MEDIA_LIMIT,
  mapRefs,
  type PositionedEntry,
  type StoredBlob,
  type ThreadHead,
} from '../threads/model'

/** True while a session is mid-handoff waiting for its new agent's first native session. */
export function hasPendingTakeoverThread(record: SessionRecord): boolean {
  return record.acpSessionId === '' && record.carry !== undefined
}

export function hasReadableStoredThread(record: SessionRecord): boolean {
  return (
    Boolean(record.acpSessionId) ||
    hasPendingTakeoverThread(record) ||
    record.importInfo?.tier === 'replica'
  )
}

export function canCheckpointStoredThread(record: SessionRecord): boolean {
  return Boolean(record.acpSessionId) || hasPendingTakeoverThread(record)
}

/**
 * Whether a stored thread head belongs to `record`'s current conversation: exact match normally,
 * and while `record.carry` is pending also an already-parked empty head or one of the session's
 * `earlier` agents from before the first post-handoff checkpoint.
 */
export function isStoredHeadCurrent(record: SessionRecord, head: ThreadHead): boolean {
  if (head.agentId === record.agentId && head.acpSessionId === record.acpSessionId) return true
  if (record.carry === undefined) return false
  if (head.acpSessionId === '') return true
  return (
    record.earlier?.some(
      (item) =>
        item.agentId === head.agentId &&
        (item.acpSessionId === head.acpSessionId || item.acpSessionId === ''),
    ) ?? false
  )
}

/** Whether memory holds every entry of the thread, as replacing the stored one needs. */
export function holdsWholeLiveThread(live: {
  unloadedStored?: boolean
  thread: Pick<ThreadState, 'order'>
  positions: ReadonlyMap<string, number>
}): boolean {
  if (live.unloadedStored) return false
  const { order } = live.thread
  return live.positions.size === order.length && order.every((id) => live.positions.has(id))
}

/** The lowest position from which memory holds every entry of the thread. */
export function heldFromPosition(live: {
  thread: Pick<ThreadState, 'byId'>
  positions: ReadonlyMap<string, number>
}): number {
  let from = 0
  for (const [id, pos] of live.positions) {
    if (!(id in live.thread.byId)) from = Math.max(from, pos + 1)
  }
  return from
}

/** Marks the next checkpoint to drop and rewrite stored entries from `pos` onward. */
export function markRewriteFrom(
  live: {
    thread: Pick<ThreadState, 'byId'>
    positions: ReadonlyMap<string, number>
    cutAt: number | null
    dirty: Set<string>
  },
  pos: number,
): void {
  const from = Math.max(pos, heldFromPosition(live))
  const cut = Math.min(live.cutAt ?? from, from)
  live.cutAt = cut
  for (const [id, at] of live.positions) {
    if (at >= cut && id in live.thread.byId) live.dirty.add(id)
  }
}

/**
 * Drops positions and dirty marks of entries removed by `thread.truncate` and marks the next
 * checkpoint to cut from the truncated position so re-added entries never conflict with old rows.
 */
export function trackTruncate(
  live: {
    thread: Pick<ThreadState, 'byId'>
    positions: Map<string, number>
    cutAt: number | null
    dirty: Set<string>
  },
  entryId: string,
): void {
  const pos = live.positions.get(entryId)
  const at = pos ?? 0
  for (const [id, itemPos] of [...live.positions]) {
    if (itemPos < at || id in live.thread.byId) continue
    live.positions.delete(id)
    live.dirty.delete(id)
  }
  if (pos !== undefined) markRewriteFrom(live, pos)
}

/** Strips legacy `<kettu-bot-context>` preambles from user entries, keeping the input array when unchanged. */
/** Strips legacy `<kettu-bot-context>` preambles and any stray reply-tail suggestion markers. */
function sanitizeEntry(entry: ThreadEntry): ThreadEntry {
  const withoutBot = stripLegacyBotContextFromEntry(entry)
  if (withoutBot.kind !== 'agent' || !withoutBot.markdown.includes('<!--')) return withoutBot
  const stripped = stripSuggestionMarker(withoutBot.markdown)
  if (stripped.text === withoutBot.markdown) return withoutBot
  return { ...withoutBot, markdown: stripped.text }
}

export function sanitizeEntries(entries: ThreadEntry[]): ThreadEntry[] {
  let out: ThreadEntry[] | null = null
  entries.forEach((entry, index) => {
    const cleaned = sanitizeEntry(entry)
    if (cleaned !== entry) {
      out ??= entries.slice(0, index)
      out.push(cleaned)
    } else if (out) {
      out.push(entry)
    }
  })
  return out ?? entries
}

/** Strips legacy preambles and stray suggestion markers from positioned stored entries without extra copies. */
export function sanitizePositioned(entries: PositionedEntry[]): PositionedEntry[] {
  let out: PositionedEntry[] | null = null
  entries.forEach((item, index) => {
    const cleaned = sanitizeEntry(item.entry)
    if (cleaned !== item.entry) {
      out ??= entries.slice(0, index)
      out.push({ ...item, entry: cleaned })
    } else if (out) {
      out.push(item)
    }
  })
  return out ?? entries
}

/** The ids of the attachments a prompt's content names. */
export function attachmentIds(content: readonly UserContent[]): string[] {
  return content.flatMap((item) =>
    item.type === 'ref' && item.ref.kind === 'attachment' ? [item.ref.attachment.id] : [],
  )
}

/** A breakdown stored with the session as its context report, until a read replaces it. */
/** The stored side chat on a view that has one; its route follows the session's agent. */
export function storedSide(
  view: SessionView,
  stored: StoredSideChat | null,
): Pick<SessionView, 'sideChat'> {
  if (!view.sideChat || !stored) return {}
  return {
    sideChat: { ...view.sideChat, answerAgent: stored.answerAgent, entries: stored.entries },
  }
}

function isLifecycleOnlyEntry(entry: ThreadEntry): boolean {
  return entry.kind === 'turn_end'
}

function hasStoredThreadContent(entries: readonly ThreadEntry[]): boolean {
  return entries.some((entry) => !isLifecycleOnlyEntry(entry))
}

/**
 * Whether a stored thread with 0 entries (or only lifecycle markers on a lazily-loaded subagent)
 * should be treated as an empty cached replay and re-loaded from the agent instead of rendering a
 * permanently blank thread.
 */
export function isEmptyStoredThread(
  record: SessionRecord,
  entries: readonly ThreadEntry[],
  nextPos: number,
  older: number | null,
  setAsideCount = 0,
): boolean {
  if (older !== null || setAsideCount > 0) return false
  if (record.acpSessionId === '') return false
  // Metadata-only historical subagents (agy, Pi) may have 0 entries or only lifecycle markers
  // (e.g. `turn_end` written when a subagent completed before it was ever opened) until lazily
  // loaded.
  if (
    record.origin === 'subagent' &&
    (harnessOf(record.agentId) === 'antigravity' || harnessOf(record.agentId) === 'pi')
  ) {
    return !hasStoredThreadContent(entries)
  }
  if (entries.length > 0 || nextPos > 0) return false
  if (record.origin !== 'user') return false
  if (
    record.rewound ||
    record.carry ||
    record.queue?.length ||
    record.pendingInterSession?.length
  ) {
    return false
  }
  return (
    record.imported === true ||
    harnessOf(record.agentId) === 'antigravity' ||
    record.titleSource === 'agent' ||
    record.title !== null ||
    record.instructionsAhead === true
  )
}

/**
 * The record of the session whose page a browser call drives: a subagent's own record has no
 * page, so the call uses the top-level session it runs under, which does.
 */
export function sessionWithPage<T extends Pick<SessionRecord, 'id' | 'origin' | 'parentId'>>(
  record: T,
  find: (id: string) => T | undefined,
): T {
  let current = record
  const seen = new Set<string>()
  while (current.origin === 'subagent' && current.parentId !== null && !seen.has(current.id)) {
    seen.add(current.id)
    const parent = find(current.parentId)
    if (!parent) break
    current = parent
  }
  return current
}

/**
 * 1-based round number for `entryId` in `thread`: counts non-steered, non-approval, non-report
 * user turn starts from the beginning of the thread up to and including `entryId`. Returns
 * undefined if `entryId` is not present or no turn start precedes it.
 */
export function turnRoundOf(
  thread: Pick<ThreadState, 'order' | 'byId'>,
  entryId: string,
): number | undefined {
  let round = 0
  for (const id of thread.order) {
    const entry = thread.byId[id]
    if (entry?.kind === 'user' && !entry.steered && !entry.approval && !entry.from?.ended) {
      round++
    }
    if (id === entryId) return round > 0 ? round : undefined
  }
  return undefined
}

/** Whether a thread entry represents real conversation content (message or dispatch card). */
export function isConversationEntry(entry: ThreadEntry | undefined): boolean {
  return (
    entry !== undefined &&
    (entry.kind === 'user' ||
      entry.kind === 'agent' ||
      entry.kind === 'bot_dispatch' ||
      entry.kind === 'bot_receipt')
  )
}

const preparedImageRefCache = new WeakMap<object, { data: string; hash: string }>()

/**
 * Extracts inline images larger than `INLINE_MEDIA_LIMIT` before persisting entries, hashing each
 * payload to SHA-256 and replacing base64 data with a blob ref. Reuses hashes weakly per image
 * ref across checkpoint retries and shares a per-checkpoint `seenData` map across entries and
 * `setAside` without strongly retaining base64 strings.
 */
export function prepareEntryImagesForWrite(
  entries: readonly PositionedEntry[],
  blobs: StoredBlob[],
  options?: {
    seenData?: Map<string, string>
    decodeAndHash?: (base64: string) => { bytes: Buffer; hash: string }
    decode?: (base64: string) => Buffer
  },
): {
  entries: PositionedEntry[]
  downgrades: Map<string, Map<string, string>>
} {
  const existingHashes = new Set(blobs.map((b) => b.hash))
  const seenData = options?.seenData ?? new Map<string, string>()
  const decode = options?.decode ?? ((base64: string) => Buffer.from(base64, 'base64'))
  const decodeAndHash =
    options?.decodeAndHash ??
    ((base64: string) => {
      const bytes = decode(base64)
      return { bytes, hash: createHash('sha256').update(bytes).digest('hex') }
    })
  const downgrades = new Map<string, Map<string, string>>()
  let anyChanged = false
  const outEntries = entries.map((item) => {
    let entryDowngrades: Map<string, string> | null = null
    const mapped = mapRefs(item.entry as unknown as Record<string, unknown>, (ref) => {
      if (
        ref.kind !== 'image' ||
        typeof ref.data !== 'string' ||
        ref.data.length <= INLINE_MEDIA_LIMIT
      ) {
        return ref
      }
      const cachedRef = preparedImageRefCache.get(ref)
      let hash: string | undefined =
        cachedRef && cachedRef.data === ref.data ? cachedRef.hash : seenData.get(ref.data)
      if (hash !== undefined) {
        if (!cachedRef || cachedRef.data !== ref.data) {
          preparedImageRefCache.set(ref, { data: ref.data, hash })
        }
        seenData.set(ref.data, hash)
        if (!existingHashes.has(hash)) {
          existingHashes.add(hash)
          blobs.push({ hash, mime: String(ref.mimeType), data: decode(ref.data) })
        }
      } else {
        const computed = decodeAndHash(ref.data)
        hash = computed.hash
        preparedImageRefCache.set(ref, { data: ref.data, hash })
        seenData.set(ref.data, hash)
        if (!existingHashes.has(hash)) {
          existingHashes.add(hash)
          blobs.push({ hash, mime: String(ref.mimeType), data: computed.bytes })
        }
      }
      entryDowngrades ??= new Map()
      entryDowngrades.set(ref.data, hash)
      const moved: Record<string, unknown> = { ...ref, blob: hash }
      delete moved.data
      return moved
    }) as unknown as ThreadEntry
    if (mapped !== item.entry) {
      anyChanged = true
      if (entryDowngrades) downgrades.set(item.entry.id, entryDowngrades)
      return { pos: item.pos, entry: mapped }
    }
    return item
  })
  return { entries: anyChanged ? outEntries : [...entries], downgrades }
}

const isRecordObj = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

function mapRefList(
  list: unknown,
  wrapped: boolean,
  map: (ref: Record<string, unknown>) => Record<string, unknown>,
): unknown {
  if (!Array.isArray(list)) return list
  let changed = false
  const out = list.map((item: unknown) => {
    if (!isRecordObj(item)) return item
    if (wrapped) {
      if (item.type !== 'ref' || !isRecordObj(item.ref)) return item
      const next = map(item.ref)
      if (next === item.ref) return item
      changed = true
      return { ...item, ref: next }
    }
    const next = map(item)
    if (next === item) return item
    changed = true
    return next
  })
  return changed ? out : list
}

function mapFallbackImageList(
  list: unknown,
  map: (ref: Record<string, unknown>) => Record<string, unknown>,
): unknown {
  if (!Array.isArray(list)) return list
  let changed = false
  const out = list.map((item: unknown) => {
    if (!isRecordObj(item) || !isRecordObj(item.image)) return item
    const next = map(item.image)
    if (next === item.image) return item
    changed = true
    return { ...item, image: next }
  })
  return changed ? out : list
}

function mapPatchRefs(
  patch: Patch,
  map: (ref: Record<string, unknown>) => Record<string, unknown>,
): Patch {
  if (patch.op === 'entry.add') {
    const next = mapRefs(
      patch.entry as unknown as Record<string, unknown>,
      map,
    ) as unknown as ThreadEntry
    return next === patch.entry ? patch : { op: 'entry.add', entry: next }
  }
  if (patch.op === 'entry.update') {
    const changes = patch.changes as Record<string, unknown>
    const nextContent =
      'content' in changes ? mapRefList(changes.content, true, map) : changes.content
    const nextAttachments =
      'attachments' in changes ? mapRefList(changes.attachments, false, map) : changes.attachments
    const nextFallback =
      'fallbackImages' in changes
        ? mapFallbackImageList(changes.fallbackImages, map)
        : changes.fallbackImages
    if (
      nextContent === changes.content &&
      nextAttachments === changes.attachments &&
      nextFallback === changes.fallbackImages
    ) {
      return patch
    }
    return {
      ...patch,
      changes: {
        ...changes,
        ...(nextContent !== changes.content ? { content: nextContent } : {}),
        ...(nextAttachments !== changes.attachments ? { attachments: nextAttachments } : {}),
        ...(nextFallback !== changes.fallbackImages ? { fallbackImages: nextFallback } : {}),
      } as typeof patch.changes,
    }
  }
  return patch
}

/** Fast check for whether a patch batch contains any inline image larger than `INLINE_MEDIA_LIMIT`. */
export function batchHasLargeInlineImages(patches: readonly Patch[]): boolean {
  let found = false
  for (const patch of patches) {
    if (patch.op !== 'entry.add' && patch.op !== 'entry.update') continue
    mapPatchRefs(patch, (ref) => {
      if (
        !found &&
        ref.kind === 'image' &&
        typeof ref.data === 'string' &&
        ref.data.length > INLINE_MEDIA_LIMIT
      ) {
        found = true
      }
      return ref
    })
    if (found) return true
  }
  return false
}

/**
 * Extracts inline images larger than `INLINE_MEDIA_LIMIT` inside live `session.patches` into
 * SHA-256 blob refs, invoking `onBlob` before returning so the host stores bytes prior to emitting.
 */
export function extractPatchImages(
  patches: readonly Patch[],
  options: {
    hasBlob?: (hash: string) => boolean
    onBlob: (blob: StoredBlob) => void
    decodeAndHash?: (base64: string) => { bytes: Buffer; hash: string }
    decode?: (base64: string) => Buffer
  },
): { patches: Patch[]; changed: boolean } {
  const seenData = new Map<string, string>()
  const addedHashes = new Set<string>()
  const decode = options.decode ?? ((base64: string) => Buffer.from(base64, 'base64'))
  const decodeAndHash =
    options.decodeAndHash ??
    ((base64: string) => {
      const bytes = decode(base64)
      return { bytes, hash: createHash('sha256').update(bytes).digest('hex') }
    })
  const needsBlob = (hash: string): boolean =>
    !addedHashes.has(hash) && options.hasBlob?.(hash) !== true
  let changed = false
  const out = patches.map((patch) => {
    const next = mapPatchRefs(patch, (ref) => {
      if (
        ref.kind !== 'image' ||
        typeof ref.data !== 'string' ||
        ref.data.length <= INLINE_MEDIA_LIMIT
      ) {
        return ref
      }
      const cachedRef = preparedImageRefCache.get(ref)
      let hash: string | undefined =
        cachedRef && cachedRef.data === ref.data ? cachedRef.hash : seenData.get(ref.data)
      if (hash !== undefined) {
        if (!cachedRef || cachedRef.data !== ref.data) {
          preparedImageRefCache.set(ref, { data: ref.data, hash })
        }
        seenData.set(ref.data, hash)
        if (needsBlob(hash)) {
          addedHashes.add(hash)
          options.onBlob({ hash, mime: String(ref.mimeType), data: decode(ref.data) })
        }
      } else {
        const computed = decodeAndHash(ref.data)
        hash = computed.hash
        preparedImageRefCache.set(ref, { data: ref.data, hash })
        seenData.set(ref.data, hash)
        if (needsBlob(hash)) {
          addedHashes.add(hash)
          options.onBlob({ hash, mime: String(ref.mimeType), data: computed.bytes })
        }
      }
      const moved: Record<string, unknown> = { ...ref, blob: hash }
      delete moved.data
      return moved
    })
    if (next !== patch) changed = true
    return next
  })
  return { patches: changed ? out : [...patches], changed }
}

/** Looks up a live session's in-memory blob (queued for checkpoint or currently being written). */
export function lookupLiveBlob(
  blobs: ReadonlyMap<string, StoredBlob>,
  inFlightBlobs: ReadonlyMap<number, ReadonlyMap<string, StoredBlob>>,
  hash: string,
): StoredBlob | null {
  const pending = blobs.get(hash)
  if (pending) return pending
  for (const batch of inFlightBlobs.values()) {
    const inFlight = batch.get(hash)
    if (inFlight) return inFlight
  }
  return null
}

/** Extracts large inline images in `batch` into `blobs` prior to emitting, returning whether any blob was added. */
export function extractLiveBatchImageRefs(
  blobs: Map<string, StoredBlob>,
  inFlightBlobs: ReadonlyMap<number, ReadonlyMap<string, StoredBlob>>,
  batch: PatchBatch,
): { batch: PatchBatch; addedBlob: boolean } {
  let addedBlob = false
  const extracted = extractPatchImages(batch.patches, {
    hasBlob: (hash) => lookupLiveBlob(blobs, inFlightBlobs, hash) !== null,
    onBlob: (blob) => {
      blobs.set(blob.hash, blob)
      addedBlob = true
    },
  })
  return { batch: extracted.changed ? { ...batch, patches: extracted.patches } : batch, addedBlob }
}

/** Builds a lazy live-patch image-ref converter when `patches` contains inline images over the limit. */
export function livePatchImageRefs(
  live: {
    blobs: Map<string, StoredBlob>
    inFlightBlobs: ReadonlyMap<number, ReadonlyMap<string, StoredBlob>>
  },
  patches: readonly Patch[],
  onBlobAdded: () => void,
): ((source: PatchBatch) => PatchBatch) | undefined {
  if (!batchHasLargeInlineImages(patches)) return undefined
  return (source) => {
    const { batch, addedBlob } = extractLiveBatchImageRefs(live.blobs, live.inFlightBlobs, source)
    if (addedBlob) onBlobAdded()
    return batch
  }
}

/** Keeps blobs currently being written to SQLite readable via `sessions.blob` until the write settles. */
export function trackInFlightBlobs(
  inFlightBlobs: Map<number, ReadonlyMap<string, StoredBlob>>,
  write: number,
  blobs: readonly StoredBlob[],
): void {
  if (blobs.length > 0) {
    inFlightBlobs.set(write, new Map(blobs.map((blob) => [blob.hash, blob])))
  }
}

/** Downgrades `entry.appendOutput` patches to full `entry.update` patches for legacy peers. */
export function downgradeOutputPatches(
  byId: Readonly<Record<string, ThreadEntry>>,
  batch: PatchBatch,
): PatchBatch {
  const downgraded: Patch[] = []
  for (const patch of batch.patches) {
    if (patch.op !== 'entry.appendOutput') {
      downgraded.push(patch)
      continue
    }
    const entry = byId[patch.id]
    if (entry?.kind !== 'tool') continue
    downgraded.push({
      op: 'entry.update',
      id: patch.id,
      changes: { content: stripToolOutputMeta(entry.content) },
    })
  }
  return { ...batch, patches: coalescePatches(downgraded) }
}

/** 仅按精确匹配的字符串将单个条目内已落盘的大图片 base64 降级为 blob 引用。 */
function downgradeEntryImages(
  entry: ThreadEntry,
  savedDataToHash: ReadonlyMap<string, string>,
): ThreadEntry {
  return mapRefs(entry as unknown as Record<string, unknown>, (ref) => {
    if (ref.kind !== 'image' || typeof ref.data !== 'string') return ref
    const hash = savedDataToHash.get(ref.data)
    if (!hash) return ref
    const moved: Record<string, unknown> = { ...ref, blob: hash }
    delete moved.data
    return moved
  }) as unknown as ThreadEntry
}

/** SQLite 落盘成功后，原地降级 live.thread.byId 中对应条目的大图片引用以释放堆内存。 */
export function downgradeLiveEntryImages(
  byId: Record<string, ThreadEntry>,
  downgrades: ReadonlyMap<string, ReadonlyMap<string, string>>,
): void {
  for (const [entryId, savedDataToHash] of downgrades) {
    const current = byId[entryId]
    if (!current) continue
    const downgraded = downgradeEntryImages(current, savedDataToHash)
    if (downgraded !== current) byId[entryId] = downgraded
  }
}

/** SQLite 落盘成功后，同步降级 live.setAside 中对应条目的大图片引用。 */
export function downgradeSetAsideImages(
  setAside: PositionedEntry[],
  downgrades: ReadonlyMap<string, ReadonlyMap<string, string>>,
): void {
  for (let i = 0; i < setAside.length; i++) {
    const item = setAside[i]!
    const savedDataToHash = downgrades.get(item.entry.id)
    if (!savedDataToHash) continue
    const downgraded = downgradeEntryImages(item.entry, savedDataToHash)
    if (downgraded !== item.entry) setAside[i] = { pos: item.pos, entry: downgraded }
  }
}

/** Returns true when a thread has agent/tool/thought work not followed by a `turn_end` marker. */
export function hasUnendedThreadEntries(entries: readonly ThreadEntry[]): boolean {
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i]
    if (!entry) continue
    if (entry.kind === 'turn_end') return false
    if (entry.kind === 'tool' || entry.kind === 'agent' || entry.kind === 'thought') return true
  }
  return false
}
