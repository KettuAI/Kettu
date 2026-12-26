// Groups the transcripts that hold one Claude Code conversation. Rewinding, retrying or forking
// copies the messages so far into a new file, which keeps their `uuid` and `timestamp`.

import type { FileHandle } from 'node:fs/promises'
import path from 'node:path'
import { mapLimit } from '../map-limit'
import { isRecord, nonEmptyString, openRegularFileReadOnly, parseTimestampMs } from './bounded-io'

const PROBE_BYTES = 64 * 1024
/** How far one probe reads on for the end of a line, which a pasted image makes long. */
const MAX_LINE_BYTES = 8 * 1024 * 1024
const SCAN_BYTES = 512 * 1024
const TRACE_CONCURRENCY = 4
const CACHE_LIMIT = 4_000

/**
 * The compaction a transcript begins with. Its earlier messages are only in an older file, where
 * `parentUuid` (the line's `logicalParentUuid`) is the last one before the compaction.
 */
export interface CompactStart {
  uuid: string
  parentUuid: string
  at: number
}

/** What the listing learned about one transcript from the start and end it reads anyway. */
export interface ClaudeTranscript {
  file: string
  size: number
  mtimeMs: number
  createdAtMs: number
  updatedAtMs: number
  /** Message ids at the start, in order. */
  headUuids: string[]
  /** Message ids at the end; empty when the start was the whole file. */
  tailUuids: string[]
  compactStart: CompactStart | null
}

interface CachedFile {
  mtimeMs: number
  size: number
  firstUuid?: string | null
  /** Whether the file holds the messages of a compaction, by the compaction's id. */
  holds: Map<string, boolean>
}

/** What needed more than the listing's own reads, for as long as the file does not change. */
const cache = new Map<string, CachedFile>()

function cachedFile(transcript: ClaudeTranscript): CachedFile {
  const { file, mtimeMs, size } = transcript
  const known = cache.get(file)
  if (known && known.mtimeMs === mtimeMs && known.size === size) return known
  const fresh: CachedFile = { mtimeMs, size, holds: new Map() }
  cache.delete(file)
  cache.set(file, fresh)
  if (cache.size > CACHE_LIMIT) {
    const oldest = cache.keys().next().value
    if (oldest !== undefined) cache.delete(oldest)
  }
  return fresh
}

async function readAt(handle: FileHandle, from: number, length: number): Promise<Buffer> {
  const buffer = Buffer.allocUnsafe(length)
  const { bytesRead } = await handle.read(buffer, 0, length, from)
  return buffer.subarray(0, bytesRead)
}

/** The first message on a line that begins after `from`, or at it when `from` is 0. */
async function messageAfter(
  handle: FileHandle,
  from: number,
): Promise<{ uuid: string; at: number | null } | null> {
  let pending: Buffer[] = []
  let inLine = from === 0
  for (let read = 0; read < MAX_LINE_BYTES; read += PROBE_BYTES) {
    const chunk = await readAt(handle, from + read, PROBE_BYTES)
    if (chunk.length === 0) return null
    let start = 0
    for (;;) {
      const end = chunk.indexOf(0x0a, start)
      if (end < 0) break
      if (inLine) {
        const line = Buffer.concat([...pending, chunk.subarray(start, end)]).toString('utf8')
        try {
          const rec: unknown = JSON.parse(line)
          const uuid = isRecord(rec) ? nonEmptyString(rec.uuid) : null
          if (isRecord(rec) && uuid) return { uuid, at: parseTimestampMs(rec.timestamp) }
        } catch {
          // Not a message; the next line may be one.
        }
      }
      pending = []
      inLine = true
      start = end + 1
    }
    if (inLine) pending.push(chunk.subarray(start))
  }
  return null
}

/**
 * Whether `file` has the compaction's line or the message before it. Lines are in order of time,
 * so a binary search finds the place and only that part of a large file is read.
 */
async function holdsCompaction(
  file: string,
  size: number,
  { uuid, parentUuid, at }: CompactStart,
): Promise<boolean> {
  const opened = await openRegularFileReadOnly(file)
  if (!opened) return false
  const { handle } = opened
  try {
    let low = 0
    let high = size
    while (high - low > PROBE_BYTES) {
      const middle = Math.floor((low + high) / 2)
      const message = await messageAfter(handle, middle)
      if (message?.at != null && message.at < at) low = middle
      else high = middle
    }
    const from = Math.max(0, low - SCAN_BYTES)
    const around = await readAt(handle, from, Math.min(size, high + SCAN_BYTES) - from)
    return around.includes(`"uuid":"${uuid}"`) || around.includes(`"uuid":"${parentUuid}"`)
  } catch {
    return false
  } finally {
    await handle.close().catch(() => undefined)
  }
}

/** The first message's id of a transcript whose first line is longer than the listing reads. */
async function longFirstUuid(transcript: ClaudeTranscript): Promise<string | null> {
  const known = cachedFile(transcript)
  if (known.firstUuid !== undefined) return known.firstUuid
  const opened = await openRegularFileReadOnly(transcript.file)
  if (!opened) {
    known.firstUuid = null
    return null
  }
  const { handle } = opened
  try {
    known.firstUuid = (await messageAfter(handle, 0))?.uuid ?? null
  } catch {
    known.firstUuid = null
  } finally {
    await handle.close().catch(() => undefined)
  }
  return known.firstUuid
}

/** The group of each transcript that shares messages with another one, by file. */
export async function groupClaudeTranscripts(
  transcripts: readonly ClaudeTranscript[],
): Promise<Map<string, string>> {
  const parents = transcripts.map((_, index) => index)
  const rootOf = (index: number): number => {
    let root = index
    while (parents[root] !== root) root = parents[root]!
    parents[index] = root
    return root
  }
  const join = (a: number, b: number): void => {
    parents[rootOf(a)] = rootOf(b)
  }

  const firstUuids = await mapLimit([...transcripts], TRACE_CONCURRENCY, async (transcript) =>
    transcript.headUuids.length > 0 || transcript.size <= PROBE_BYTES
      ? (transcript.headUuids[0] ?? null)
      : longFirstUuid(transcript),
  )
  const holderOf = new Map<string, number>()
  transcripts.forEach((transcript, index) => {
    const first = firstUuids[index]
    for (const uuid of first ? [first, ...transcript.headUuids] : []) {
      const holder = holderOf.get(uuid)
      if (holder === undefined) holderOf.set(uuid, index)
      else join(index, holder)
    }
  })

  // The copies made after one compaction share its line, so one search serves them all.
  const compactions = new Map<string, number>()
  transcripts.forEach(({ compactStart }, index) => {
    if (compactStart && !compactions.has(compactStart.uuid)) {
      compactions.set(compactStart.uuid, index)
    }
  })
  await mapLimit([...compactions.values()], TRACE_CONCURRENCY, async (index) => {
    const { file, compactStart } = transcripts[index]!
    if (!compactStart) return
    const { uuid, parentUuid, at } = compactStart
    const folder = path.dirname(file)
    const older = transcripts.flatMap((candidate, other) =>
      candidate.compactStart?.uuid !== uuid &&
      candidate.createdAtMs <= at &&
      path.dirname(candidate.file) === folder
        ? [{ candidate, other }]
        : [],
    )
    const near = older.find(({ candidate }) =>
      [...candidate.headUuids, ...candidate.tailUuids].some(
        (id) => id === uuid || id === parentUuid,
      ),
    )
    if (near) return join(index, near.other)
    for (const { candidate, other } of older) {
      // The start was the whole file, or it ended before the compaction: seen above.
      if (candidate.size <= PROBE_BYTES || candidate.updatedAtMs < at) continue
      const { holds } = cachedFile(candidate)
      let held = holds.get(uuid)
      if (held === undefined) {
        held = await holdsCompaction(candidate.file, candidate.size, compactStart)
        holds.set(uuid, held)
      }
      if (held) return join(index, other)
    }
  })

  const members = new Map<number, number[]>()
  transcripts.forEach((_, index) => {
    const root = rootOf(index)
    members.set(root, [...(members.get(root) ?? []), index])
  })
  const groups = new Map<string, string>()
  for (const indexes of members.values()) {
    if (indexes.length < 2) continue
    // Named by the oldest message, which a later copy does not change.
    const oldest = indexes.reduce((a, b) =>
      transcripts[b]!.createdAtMs < transcripts[a]!.createdAtMs ? b : a,
    )
    const name = firstUuids[oldest] ?? transcripts[oldest]!.file
    for (const index of indexes) groups.set(transcripts[index]!.file, name)
  }
  return groups
}
