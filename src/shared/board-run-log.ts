// Contiguous range merging, ANSI cross-segment search highlighting, and pagination error state
// for the Board Command Run Logs viewer.

import type { TaskLogResult } from '@shared/agent-host'
import type { AnsiRun, AnsiTone } from '@shared/shell-output'

export const LOG_PAGE_BYTES = 64 * 1024
export const MAX_LOG_SLICE_BYTES = 512 * 1024
export const MAX_GAP_BACKFILL_ATTEMPTS = 4

const MIN_LOG_SLICE_BYTES = 1024

const textEncoder = new TextEncoder()
const textDecoder = new TextDecoder('utf-8', { fatal: false })

export interface LogChunk {
  readonly startOffset: number
  readonly endOffset: number
  readonly text: string
}

export interface RemoteLogState {
  readonly key: string | null
  /** Bumped when the source is cleared, truncated or replaced: offsets do not carry across it. */
  readonly generation: number
  /** Strictly contiguous, ordered chunks covering `[startOffset, endOffset)`. */
  readonly chunks: readonly LogChunk[]
  /** Byte offset of the start of the contiguous displayed range (`0` when empty). */
  readonly startOffset: number
  /** Byte offset of the end of the contiguous displayed range (`0` when empty). */
  readonly endOffset: number
  /** Total byte length reported by the host log source. */
  readonly totalBytes: number
  /** True when earlier bytes precede `startOffset` or the source buffer has a truncated prefix. */
  readonly hasEarlier: boolean
  /** True once at least one earlier history page has been merged for the current key. */
  readonly hasLoadedEarlier: boolean
  /** Display path of the underlying log file, if available. */
  readonly logPath: string | null
  /** True while an earlier-page load (including gap backfill) is in flight. */
  readonly loadingEarlier: boolean
  /** Latest error from initial/tail reads. */
  readonly error: string | null
  /** Latest error from "Load earlier lines", kept independent of live tail polling. */
  readonly earlierError: string | null
}

export const EMPTY_REMOTE_LOG: RemoteLogState = {
  key: null,
  generation: 0,
  chunks: [],
  startOffset: 0,
  endOffset: 0,
  totalBytes: 0,
  hasEarlier: false,
  hasLoadedEarlier: false,
  logPath: null,
  loadingEarlier: false,
  error: null,
  earlierError: null,
}

export interface LogBackfillRequest {
  readonly beforeOffset: number
  readonly maxBytes: number
}

export interface MergeTailOutcome {
  readonly state: RemoteLogState
  readonly backfillRequest: LogBackfillRequest | null
}

export type EarlierMergePlan =
  | { readonly kind: 'merge' }
  | {
      readonly kind: 'gap'
      readonly discardDisconnected: boolean
      readonly beforeOffset: number
      readonly maxBytes: number
    }

export type MergeEarlierOutcome =
  | { readonly kind: 'merged'; readonly state: RemoteLogState }
  | { readonly kind: 'gap'; readonly gapStart: number; readonly gapEnd: number }
  | { readonly kind: 'mismatch' }

export interface PausedLogPosition {
  readonly endOffset: number
  readonly generation: number
}

export interface LogMatchRange {
  readonly start: number
  readonly end: number
}

export interface LogRunFragment {
  readonly text: string
  readonly matchIndex: number | null
}

export interface HighlightedAnsiRun {
  readonly tone: AnsiTone
  readonly fragments: readonly LogRunFragment[]
}

export interface EarlierBarViewModel {
  readonly visible: boolean
  readonly canLoadEarlier: boolean
  readonly loading: boolean
  readonly error: string | null
  readonly buttonAction: 'loading' | 'retry' | 'load'
}

export function utf8ByteLength(text: string): number {
  return textEncoder.encode(text).length
}

export function clampLogSliceBytes(maxBytes: number): number {
  if (!Number.isFinite(maxBytes) || maxBytes <= 0) return LOG_PAGE_BYTES
  return Math.min(MAX_LOG_SLICE_BYTES, Math.max(MIN_LOG_SLICE_BYTES, Math.floor(maxBytes)))
}

export function joinLogChunks(chunks: readonly LogChunk[]): string {
  if (chunks.length === 0) return ''
  if (chunks.length === 1) return chunks[0]!.text
  return chunks.map((chunk) => chunk.text).join('')
}

/**
 * The last `pages` pages of an output held whole, from a line's start where there is one, so a very
 * long one is not drawn at once.
 */
export function lastLogPages(text: string, pages: number): string {
  const from = text.length - LOG_PAGE_BYTES * pages
  if (from <= 0) return text
  const lineEnd = text.indexOf('\n', from - 1)
  if (lineEnd >= 0 && lineEnd < text.length - 1) return text.slice(lineEnd + 1)
  // Never between the two halves of a character.
  const code = text.charCodeAt(from)
  return text.slice(code >= 0xdc00 && code <= 0xdfff ? from + 1 : from)
}

/** Contiguous byte count currently loaded and displayed. */
export function shownLogBytes(
  state: Pick<RemoteLogState, 'chunks' | 'startOffset' | 'endOffset'>,
): number {
  if (state.chunks.length === 0) return 0
  return Math.max(0, state.endOffset - state.startOffset)
}

/**
 * Counts the lines written after the position where live tail was paused, whatever history was
 * loaded or dropped in front of it. Returns `null` when there is new output whose line count cannot
 * be determined.
 */
export function countLinesSincePause(
  log: LogChunk & { readonly generation: number },
  paused: PausedLogPosition,
): number | null {
  if (log.generation !== paused.generation) return log.text === '' ? 0 : null
  if (log.endOffset <= paused.endOffset) return 0
  if (paused.endOffset < log.startOffset) return null
  const appended = splitChunkAtByteOffset(log, paused.endOffset)?.right
  if (!appended) return null
  const lines = appended.split('\n').length
  return appended.endsWith('\n') ? lines - 1 : lines
}

/**
 * Splits a chunk at a raw byte offset when the chunk's UTF-8 (or uniform CRLF-normalized) byte
 * length matches its raw `[startOffset, endOffset)` span. Returns `null` for mixed LF/CRLF spans
 * or mid-codepoint offsets so callers can fall back to verified line-boundary matching.
 */
export function splitChunkAtByteOffset(
  chunk: LogChunk,
  targetOffset: number,
): { left: string; right: string } | null {
  if (targetOffset <= chunk.startOffset) return { left: '', right: chunk.text }
  if (targetOffset >= chunk.endOffset) return { left: chunk.text, right: '' }

  const relativeBytes = targetOffset - chunk.startOffset
  const chunkSpan = chunk.endOffset - chunk.startOffset
  const encoded = textEncoder.encode(chunk.text)

  if (encoded.length === chunkSpan) {
    // Reject splits inside a multi-byte UTF-8 character (continuation byte 10xxxxxx).
    if ((encoded[relativeBytes]! & 0xc0) === 0x80) return null
    return {
      left: textDecoder.decode(encoded.subarray(0, relativeBytes)),
      right: textDecoder.decode(encoded.subarray(relativeBytes)),
    }
  }

  // Uniform CRLF normalization drops exactly one byte per `\n`.
  let nlCount = 0
  for (let i = 0; i < encoded.length; i++) {
    if (encoded[i] === 0x0a) nlCount++
  }
  if (encoded.length + nlCount === chunkSpan) {
    let raw = 0
    for (let i = 0; i < encoded.length; i++) {
      if (raw === relativeBytes) {
        if ((encoded[i]! & 0xc0) === 0x80) return null
        return {
          left: textDecoder.decode(encoded.subarray(0, i)),
          right: textDecoder.decode(encoded.subarray(i)),
        }
      }
      raw += encoded[i] === 0x0a ? 2 : 1
      if (raw > relativeBytes) return null
    }
  }

  return null
}

/**
 * Finds a line-start split inside `chunk.text` for mixed LF/CRLF logs whose raw byte offset can
 * fall anywhere inside `[utf8Bytes, utf8Bytes + nlCount]`, verified by `predicate`.
 */
function findMixedEolLineSplit(
  chunk: LogChunk,
  targetOffset: number,
  predicate: (left: string, right: string) => boolean,
): { left: string; right: string } | null {
  const relativeRaw = targetOffset - chunk.startOffset
  const text = chunk.text
  let utf8SoFar = 0
  let nlSoFar = 0
  let best: { left: string; right: string; dist: number } | null = null

  let pos = 0
  while (pos < text.length) {
    const nl = text.indexOf('\n', pos)
    if (nl === -1) break
    const segment = text.slice(pos, nl + 1)
    utf8SoFar += utf8ByteLength(segment)
    nlSoFar += 1
    const splitPos = nl + 1
    if (utf8SoFar <= relativeRaw && relativeRaw <= utf8SoFar + nlSoFar) {
      const left = text.slice(0, splitPos)
      const right = text.slice(splitPos)
      if (predicate(left, right)) {
        const midpoint = utf8SoFar + nlSoFar / 2
        const dist = Math.abs(relativeRaw - midpoint)
        if (!best || dist < best.dist) {
          best = { left, right, dist }
        }
      }
    }
    if (utf8SoFar > relativeRaw) break
    pos = splitPos
  }

  return best ? { left: best.left, right: best.right } : null
}

function verifyTailOverlap(
  chunks: readonly LogChunk[],
  cutOffset: number,
  tailText: string,
  requireExactMatch: boolean,
): { matched: true; overlapLength: number } | { matched: false } {
  let idx = -1
  for (let i = 0; i < chunks.length; i++) {
    const chunk = chunks[i]!
    if (chunk.startOffset <= cutOffset && cutOffset < chunk.endOffset) {
      idx = i
      break
    }
  }
  if (idx === -1) return { matched: false }

  const target = chunks[idx]!
  const laterText = joinLogChunks(chunks.slice(idx + 1))

  const matches = (overlapText: string) =>
    requireExactMatch ? tailText === overlapText : tailText.startsWith(overlapText)

  if (cutOffset === target.startOffset) {
    const overlapText = target.text + laterText
    return matches(overlapText)
      ? { matched: true, overlapLength: overlapText.length }
      : { matched: false }
  }

  const split = splitChunkAtByteOffset(target, cutOffset)
  if (split !== null) {
    const overlapText = split.right + laterText
    return matches(overlapText)
      ? { matched: true, overlapLength: overlapText.length }
      : { matched: false }
  }

  const mixed = findMixedEolLineSplit(target, cutOffset, (_left, right) =>
    matches(right + laterText),
  )
  if (mixed !== null) {
    const overlapText = mixed.right + laterText
    return { matched: true, overlapLength: overlapText.length }
  }

  return { matched: false }
}

function replaceWithTail(
  cur: RemoteLogState,
  activeKey: string,
  res: TaskLogResult,
  preserveHasLoadedEarlier: boolean,
  sourceReplaced = false,
): RemoteLogState {
  const same = cur.key === activeKey
  const hasChunk = res.endOffset > res.startOffset || res.output !== ''
  const nextChunks: LogChunk[] = hasChunk
    ? [{ startOffset: res.startOffset, endOffset: res.endOffset, text: res.output }]
    : []
  const nextStart = hasChunk ? res.startOffset : 0
  const nextEnd = hasChunk ? res.endOffset : 0
  const nextLogPath = res.logPath ?? (same ? cur.logPath : null)
  const nextLoadingEarlier = same && !sourceReplaced ? cur.loadingEarlier : false
  const nextHasLoadedEarlier = same && preserveHasLoadedEarlier ? cur.hasLoadedEarlier : false
  const nextEarlierError = same && !sourceReplaced && res.hasEarlier ? cur.earlierError : null

  if (
    same &&
    !sourceReplaced &&
    cur.error === null &&
    cur.chunks.length === nextChunks.length &&
    (nextChunks.length === 0 ||
      (cur.chunks[0]!.startOffset === nextChunks[0]!.startOffset &&
        cur.chunks[0]!.endOffset === nextChunks[0]!.endOffset &&
        cur.chunks[0]!.text === nextChunks[0]!.text)) &&
    cur.startOffset === nextStart &&
    cur.endOffset === nextEnd &&
    cur.totalBytes === res.totalBytes &&
    cur.hasEarlier === res.hasEarlier &&
    cur.hasLoadedEarlier === nextHasLoadedEarlier &&
    cur.logPath === nextLogPath &&
    cur.loadingEarlier === nextLoadingEarlier &&
    cur.earlierError === nextEarlierError
  ) {
    return cur
  }

  return {
    key: activeKey,
    generation: sourceReplaced ? cur.generation + 1 : cur.generation,
    chunks: nextChunks,
    startOffset: nextStart,
    endOffset: nextEnd,
    totalBytes: res.totalBytes,
    hasEarlier: res.hasEarlier,
    hasLoadedEarlier: nextHasLoadedEarlier,
    logPath: nextLogPath,
    loadingEarlier: nextLoadingEarlier,
    error: null,
    earlierError: nextEarlierError,
  }
}

/**
 * Merges a live tail slice into the current contiguous log state.
 *
 * When earlier history is loaded (or currently being loaded), preserves the loaded prefix across
 * paused polling and incremental growth by deduplicating overlaps and requesting a bounded gap
 * bridge on bursts larger than one page. Falls back to replacing with the new tail if the log was
 * truncated or rolled over in place.
 */
export function mergeTailSlice(
  cur: RemoteLogState,
  activeKey: string,
  res: TaskLogResult,
  options: { allowBackfill?: boolean } = {},
): MergeTailOutcome {
  const allowBackfill = options.allowBackfill !== false

  if (cur.key !== activeKey || cur.chunks.length === 0) {
    return { state: replaceWithTail(cur, activeKey, res, false), backfillRequest: null }
  }

  // Host log cleared, truncated, or replaced with a smaller log.
  if (res.totalBytes === 0 || res.totalBytes < cur.endOffset || res.endOffset < cur.startOffset) {
    return { state: replaceWithTail(cur, activeKey, res, false, true), backfillRequest: null }
  }

  // Degenerate empty slice while the log still exists: keep loaded content intact.
  if (res.endOffset <= res.startOffset && res.output === '') {
    const nextTotal = Math.max(cur.totalBytes, res.totalBytes)
    const nextLogPath = res.logPath ?? cur.logPath
    if (cur.error === null && cur.totalBytes === nextTotal && cur.logPath === nextLogPath) {
      return { state: cur, backfillRequest: null }
    }
    return {
      state: { ...cur, totalBytes: nextTotal, logPath: nextLogPath, error: null },
      backfillRequest: null,
    }
  }

  // Same start but different bytes: the log was replaced by one at least as long. A trailing U+FFFD
  // is a character the previous read cut in half.
  if (
    res.startOffset === cur.startOffset &&
    res.endOffset >= cur.endOffset &&
    !res.output.startsWith(joinLogChunks(cur.chunks).replace(/\uFFFD+$/, ''))
  ) {
    return { state: replaceWithTail(cur, activeKey, res, false, true), backfillRequest: null }
  }

  const preserveHistory = cur.hasLoadedEarlier || cur.loadingEarlier || cur.chunks.length > 1
  if (!preserveHistory) {
    return { state: replaceWithTail(cur, activeKey, res, false), backfillRequest: null }
  }

  // New tail covers our entire loaded range (and possibly more on either end).
  if (res.startOffset <= cur.startOffset && res.endOffset >= cur.endOffset) {
    return { state: replaceWithTail(cur, activeKey, res, true), backfillRequest: null }
  }

  // Exact abutment at cur.endOffset.
  if (res.startOffset === cur.endOffset) {
    const nextTotal = Math.max(cur.totalBytes, res.totalBytes)
    const nextLogPath = res.logPath ?? cur.logPath
    if (res.endOffset === cur.endOffset) {
      if (cur.error === null && cur.totalBytes === nextTotal && cur.logPath === nextLogPath) {
        return { state: cur, backfillRequest: null }
      }
      return {
        state: { ...cur, totalBytes: nextTotal, logPath: nextLogPath, error: null },
        backfillRequest: null,
      }
    }
    const last = cur.chunks[cur.chunks.length - 1]!
    const nextChunks: LogChunk[] = [
      ...cur.chunks.slice(0, -1),
      { startOffset: last.startOffset, endOffset: res.endOffset, text: last.text + res.output },
    ]
    return {
      state: {
        ...cur,
        chunks: nextChunks,
        endOffset: res.endOffset,
        totalBytes: nextTotal,
        logPath: nextLogPath,
        error: null,
      },
      backfillRequest: null,
    }
  }

  // Overlap with [res.startOffset, cur.endOffset).
  if (
    res.startOffset > cur.startOffset &&
    res.startOffset < cur.endOffset &&
    res.endOffset >= cur.endOffset
  ) {
    const unchangedEnd = res.endOffset === cur.endOffset
    const overlap = verifyTailOverlap(cur.chunks, res.startOffset, res.output, unchangedEnd)
    if (!overlap.matched) {
      // Content at the same offsets changed (e.g. rolling ring buffer shifted): reset safely.
      return { state: replaceWithTail(cur, activeKey, res, false, true), backfillRequest: null }
    }

    const nextTotal = Math.max(cur.totalBytes, res.totalBytes)
    const nextLogPath = res.logPath ?? cur.logPath
    if (unchangedEnd) {
      if (cur.error === null && cur.totalBytes === nextTotal && cur.logPath === nextLogPath) {
        return { state: cur, backfillRequest: null }
      }
      return {
        state: { ...cur, totalBytes: nextTotal, logPath: nextLogPath, error: null },
        backfillRequest: null,
      }
    }

    const appendedText = res.output.slice(overlap.overlapLength)
    const last = cur.chunks[cur.chunks.length - 1]!
    const nextChunks: LogChunk[] = [
      ...cur.chunks.slice(0, -1),
      { startOffset: last.startOffset, endOffset: res.endOffset, text: last.text + appendedText },
    ]
    return {
      state: {
        ...cur,
        chunks: nextChunks,
        endOffset: res.endOffset,
        totalBytes: nextTotal,
        logPath: nextLogPath,
        error: null,
      },
      backfillRequest: null,
    }
  }

  // Gap [cur.endOffset, res.startOffset): request a bounded backfill when possible so loaded
  // history stays contiguous; otherwise reset to the contiguous new tail.
  if (res.startOffset > cur.endOffset) {
    const gap = res.startOffset - cur.endOffset
    if (allowBackfill && gap <= MAX_LOG_SLICE_BYTES - LOG_PAGE_BYTES) {
      return {
        state: cur,
        backfillRequest: {
          beforeOffset: res.startOffset,
          maxBytes: clampLogSliceBytes(Math.max(LOG_PAGE_BYTES, gap + LOG_PAGE_BYTES)),
        },
      }
    }
    return { state: replaceWithTail(cur, activeKey, res, false), backfillRequest: null }
  }

  // Slice ended before cur.endOffset while totalBytes >= cur.endOffset (stale response): ignore.
  return { state: cur, backfillRequest: null }
}

/**
 * Decides whether an incoming earlier page can be merged directly or needs a gap backfill first.
 */
export function planEarlierMerge(
  cur: RemoteLogState,
  activeKey: string,
  res: TaskLogResult,
): EarlierMergePlan {
  if (cur.key !== activeKey || cur.chunks.length === 0) {
    return { kind: 'merge' }
  }
  if (res.endOffset >= cur.startOffset) {
    return { kind: 'merge' }
  }
  const gap = cur.startOffset - res.endOffset
  if (gap > MAX_LOG_SLICE_BYTES - LOG_PAGE_BYTES) {
    return {
      kind: 'gap',
      discardDisconnected: true,
      beforeOffset: cur.startOffset,
      maxBytes: LOG_PAGE_BYTES,
    }
  }
  return {
    kind: 'gap',
    discardDisconnected: false,
    beforeOffset: cur.startOffset,
    maxBytes: clampLogSliceBytes(Math.max(LOG_PAGE_BYTES, gap + LOG_PAGE_BYTES)),
  }
}

/**
 * Merges an earlier history slice onto the front of the current contiguous log state.
 *
 * Refuses to concatenate across a byte gap (returning `{ kind: 'gap' }`), deduplicates overlapping
 * boundaries with content verification, and returns `{ kind: 'mismatch' }` if overlap bytes no
 * longer match the current content.
 */
export function mergeEarlierSlice(
  cur: RemoteLogState,
  activeKey: string,
  res: TaskLogResult,
  options: { keepLoadingEarlier?: boolean } = {},
): MergeEarlierOutcome {
  const keepLoadingEarlier = options.keepLoadingEarlier === true

  if (cur.key !== activeKey) {
    return { kind: 'mismatch' }
  }

  // Pages are only requested in front of loaded content, so an empty log was cleared meanwhile.
  if (cur.chunks.length === 0) {
    return { kind: 'mismatch' }
  }

  // Gap between the fetched history page and the current displayed start.
  if (res.endOffset < cur.startOffset) {
    return { kind: 'gap', gapStart: res.endOffset, gapEnd: cur.startOffset }
  }

  // Nothing earlier than what is already displayed.
  if (res.startOffset >= cur.startOffset) {
    return {
      kind: 'merged',
      state: {
        ...cur,
        hasEarlier: res.startOffset === cur.startOffset ? res.hasEarlier : cur.hasEarlier,
        totalBytes: Math.max(cur.totalBytes, res.totalBytes),
        logPath: res.logPath ?? cur.logPath,
        loadingEarlier: keepLoadingEarlier,
        earlierError: null,
      },
    }
  }

  // Exact abutment: res.endOffset === cur.startOffset.
  if (res.endOffset === cur.startOffset) {
    const prepended: LogChunk = {
      startOffset: res.startOffset,
      endOffset: res.endOffset,
      text: res.output,
    }
    return {
      kind: 'merged',
      state: {
        ...cur,
        chunks: [prepended, ...cur.chunks],
        startOffset: res.startOffset,
        hasEarlier: res.hasEarlier,
        hasLoadedEarlier: true,
        totalBytes: Math.max(cur.totalBytes, res.totalBytes),
        logPath: res.logPath ?? cur.logPath,
        loadingEarlier: keepLoadingEarlier,
        earlierError: null,
      },
    }
  }

  // Overlap: res.startOffset < cur.startOffset < res.endOffset. Trim [cur.startOffset, res.endOffset)
  // after verifying the overlapping bytes match the start of `cur`.
  const resChunk: LogChunk = {
    startOffset: res.startOffset,
    endOffset: res.endOffset,
    text: res.output,
  }
  const curText = joinLogChunks(cur.chunks)
  const verifyOverlap = (right: string) =>
    res.endOffset <= cur.endOffset ? curText.startsWith(right) : right.startsWith(curText)

  let prefixText: string | null = null
  const split = splitChunkAtByteOffset(resChunk, cur.startOffset)
  if (split !== null) {
    if (verifyOverlap(split.right)) {
      prefixText = split.left
    }
  } else {
    const mixed = findMixedEolLineSplit(resChunk, cur.startOffset, (_left, right) =>
      verifyOverlap(right),
    )
    if (mixed !== null) {
      prefixText = mixed.left
    }
  }

  if (prefixText === null) {
    return { kind: 'mismatch' }
  }

  const prepended: LogChunk = {
    startOffset: res.startOffset,
    endOffset: cur.startOffset,
    text: prefixText,
  }
  return {
    kind: 'merged',
    state: {
      ...cur,
      chunks: [prepended, ...cur.chunks],
      startOffset: res.startOffset,
      hasEarlier: res.hasEarlier,
      hasLoadedEarlier: true,
      totalBytes: Math.max(cur.totalBytes, res.totalBytes),
      logPath: res.logPath ?? cur.logPath,
      loadingEarlier: keepLoadingEarlier,
      earlierError: null,
    },
  }
}

/**
 * Finds all non-overlapping case-insensitive match ranges in a line's concatenated plain text.
 * Used as the single source of truth for both match counting and ANSI cross-segment highlighting.
 */
export function findLineMatchRanges(
  plain: string,
  plainLower: string,
  lowerQuery: string,
): LogMatchRange[] {
  if (!lowerQuery || !plainLower) return []
  const qLen = lowerQuery.length
  const ranges: LogMatchRange[] = []

  if (plain.length === plainLower.length) {
    let pos = plainLower.indexOf(lowerQuery, 0)
    while (pos !== -1) {
      ranges.push({ start: pos, end: pos + qLen })
      pos = plainLower.indexOf(lowerQuery, pos + qLen)
    }
    return ranges
  }

  // Fallback when Unicode case folding changes UTF-16 length (e.g. U+0130 -> "i\u0307").
  const lowerToOrigStart: number[] = []
  const lowerToOrigEnd: number[] = []
  let origIdx = 0
  while (origIdx < plain.length) {
    const codePoint = plain.codePointAt(origIdx)!
    const charLen = codePoint > 0xffff ? 2 : 1
    const lowered = plain.slice(origIdx, origIdx + charLen).toLowerCase()
    for (let j = 0; j < lowered.length; j++) {
      lowerToOrigStart.push(origIdx)
      lowerToOrigEnd.push(origIdx + charLen)
    }
    origIdx += charLen
  }

  let pos = plainLower.indexOf(lowerQuery, 0)
  while (pos !== -1) {
    const start = lowerToOrigStart[pos]
    const end = lowerToOrigEnd[pos + qLen - 1]
    if (
      start !== undefined &&
      end !== undefined &&
      end > start &&
      (ranges.length === 0 || start >= ranges[ranges.length - 1]!.end)
    ) {
      ranges.push({ start, end })
    }
    pos = plainLower.indexOf(lowerQuery, pos + qLen)
  }
  return ranges
}

/**
 * Projects whole-line match ranges onto styled ANSI runs so matches spanning color boundaries
 * highlight every covered fragment under the same global `matchIndex`.
 */
export function projectMatchesToRuns(
  runs: readonly AnsiRun[],
  ranges: readonly LogMatchRange[],
  matchStartIndex: number,
): HighlightedAnsiRun[] {
  if (runs.length === 0) return []
  if (ranges.length === 0) {
    return runs.map((run) => ({
      tone: run.tone,
      fragments: [{ text: run.text, matchIndex: null }],
    }))
  }

  const result: HighlightedAnsiRun[] = []
  let runStart = 0
  let rangeIdx = 0

  for (const run of runs) {
    const runEnd = runStart + run.text.length
    while (rangeIdx < ranges.length && ranges[rangeIdx]!.end <= runStart) {
      rangeIdx++
    }

    const fragments: LogRunFragment[] = []
    let localPos = 0

    while (rangeIdx < ranges.length && ranges[rangeIdx]!.start < runEnd) {
      const range = ranges[rangeIdx]!
      const ovStart = Math.max(runStart, range.start)
      const ovEnd = Math.min(runEnd, range.end)
      const localStart = ovStart - runStart
      const localEnd = ovEnd - runStart

      if (localStart > localPos) {
        fragments.push({ text: run.text.slice(localPos, localStart), matchIndex: null })
      }
      if (localEnd > localStart) {
        fragments.push({
          text: run.text.slice(localStart, localEnd),
          matchIndex: matchStartIndex + rangeIdx,
        })
      }
      localPos = localEnd

      if (range.end <= runEnd) {
        rangeIdx++
      } else {
        // Match continues into the next ANSI run; preserve the same match index.
        break
      }
    }

    if (localPos < run.text.length) {
      fragments.push({ text: run.text.slice(localPos), matchIndex: null })
    }

    result.push({ tone: run.tone, fragments })
    runStart = runEnd
  }

  return result
}

/** Derives the visibility, error alert, and retry action state for the earlier-log bar. */
export function deriveEarlierBarState(log: {
  hasEarlier: boolean
  startOffset: number
  loadingEarlier: boolean
  earlierError: string | null
}): EarlierBarViewModel {
  const visible = log.hasEarlier || log.earlierError !== null
  const canLoadEarlier = log.startOffset > 0
  const buttonAction = log.loadingEarlier ? 'loading' : log.earlierError !== null ? 'retry' : 'load'
  return {
    visible,
    canLoadEarlier,
    loading: log.loadingEarlier,
    error: log.earlierError,
    buttonAction,
  }
}
