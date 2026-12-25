// Entries as they are written to and read back from the thread store.

import { createHash } from 'node:crypto'
import {
  harnessOf,
  stripLegacyBotContextFromEntry,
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
