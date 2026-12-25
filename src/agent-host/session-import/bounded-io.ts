// Strictly read-only bounded file I/O helpers for lightweight session metadata scanning
// and on-demand preview extraction. Large transcripts are never loaded in full during listing.

import { constants, type Stats } from 'node:fs'
import { open, type FileHandle } from 'node:fs/promises'
import { cutText } from '@shared/whole-text'

const READ_NONBLOCK_FLAGS = constants.O_RDONLY | (constants.O_NONBLOCK ?? 0)
/** Upper bound for plausible session timestamps (year 2200), keeping ISO output 4-digit and safe. */
const MAX_TIMESTAMP_MS = Date.UTC(2200, 0, 1)
const MAX_TIMESTAMP_MS_BIGINT = BigInt(MAX_TIMESTAMP_MS)

export interface RegularFileHandle {
  handle: FileHandle
  stat: Stats
}

/**
 * Opens a path read-only without blocking on FIFOs or device nodes, returning the handle and its
 * `fstat` only when the opened descriptor refers to a regular file.
 */
export async function openRegularFileReadOnly(file: string): Promise<RegularFileHandle | null> {
  let handle: FileHandle | undefined
  try {
    handle = await open(file, READ_NONBLOCK_FLAGS)
    const info = await handle.stat()
    if (!info.isFile()) {
      await handle.close().catch(() => {})
      return null
    }
    return { handle, stat: info }
  } catch {
    await handle?.close().catch(() => {})
    return null
  }
}

/** Default bounded head read size (64 KiB) for lightweight session listing. */
export const DEFAULT_HEAD_BYTES = 64 * 1024
/** Default bounded tail read size (64 KiB) for lightweight session listing. */
export const DEFAULT_TAIL_BYTES = 64 * 1024
/** Default bounded head/tail size for on-demand preview extraction (256 KiB). */
export const PREVIEW_SLICE_BYTES = 256 * 1024
/** Default upper bound for JSON index files (8 MiB). */
export const MAX_INDEX_JSON_BYTES = 8 * 1024 * 1024
/** Default upper bound for full Tier C transcript extraction (16 MiB). */
export const MAX_REPLICA_FILE_BYTES = 16 * 1024 * 1024
/** Maximum characters kept for a single-line snippet in listing metadata. */
export const LISTING_SNIPPET_CHARS = 240
/** Maximum characters kept for a preview prompt or reply snippet. */
export const PREVIEW_TEXT_CHARS = 2_000
/** Maximum characters kept per title. */
export const MAX_TITLE_CHARS = 200

export interface HeadTailSlice {
  size: number
  mtimeMs: number
  birthtimeMs: number
  head: string
  tail: string
  /** True when the entire file fit inside `head` without truncation. */
  whole: boolean
}

/** Reads at most `headBytes` from the start and `tailBytes` from the end of `file` using one read-only handle. */
export async function readBoundedHeadTail(
  file: string,
  headBytes = DEFAULT_HEAD_BYTES,
  tailBytes = DEFAULT_TAIL_BYTES,
): Promise<HeadTailSlice | null> {
  const opened = await openRegularFileReadOnly(file)
  if (!opened) return null
  const { handle, stat: info } = opened
  try {
    const size = info.size
    const mtimeMs = info.mtimeMs
    const birthtimeMs = info.birthtimeMs > 0 ? info.birthtimeMs : mtimeMs
    if (size === 0) {
      return { size: 0, mtimeMs, birthtimeMs, head: '', tail: '', whole: true }
    }
    const readHeadLen = Math.min(size, Math.max(0, headBytes))
    const headBuf = Buffer.allocUnsafe(readHeadLen)
    const { bytesRead: headRead } = await handle.read(headBuf, 0, readHeadLen, 0)
    const head = headBuf.subarray(0, headRead).toString('utf8')
    if (size <= readHeadLen) {
      return { size, mtimeMs, birthtimeMs, head, tail: head, whole: true }
    }
    const readTailLen = Math.min(size, Math.max(0, tailBytes))
    const tailOffset = Math.max(0, size - readTailLen)
    const tailBuf = Buffer.allocUnsafe(readTailLen)
    const { bytesRead: tailRead } = await handle.read(tailBuf, 0, readTailLen, tailOffset)
    const tail = tailBuf.subarray(0, tailRead).toString('utf8')
    return { size, mtimeMs, birthtimeMs, head, tail, whole: false }
  } catch {
    return null
  } finally {
    await handle.close().catch(() => {})
  }
}

/** Splits a bounded head slice into complete lines, dropping any partial trailing line when truncated. */
export function headLines(slice: HeadTailSlice): string[] {
  if (!slice.head) return []
  const raw = slice.head.split(/\r?\n/)
  if (!slice.whole && raw.length > 1) raw.pop()
  return raw.filter((line) => line.trim().length > 0)
}

/** Splits a bounded tail slice into complete lines, dropping any partial leading line when truncated. */
export function tailLines(slice: HeadTailSlice): string[] {
  if (!slice.tail) return []
  const raw = slice.tail.split(/\r?\n/)
  if (!slice.whole && raw.length > 1) raw.shift()
  return raw.filter((line) => line.trim().length > 0)
}

/** Reads and parses a JSON file strictly read-only, refusing files larger than `maxBytes`. */
export async function readJsonBounded(
  file: string,
  maxBytes = MAX_INDEX_JSON_BYTES,
): Promise<{ data: unknown; mtimeMs: number; birthtimeMs: number } | null> {
  const opened = await openRegularFileReadOnly(file)
  if (!opened) return null
  const { handle, stat: info } = opened
  try {
    if (info.size === 0 || info.size > maxBytes) return null
    const buf = Buffer.allocUnsafe(info.size)
    let offset = 0
    while (offset < info.size) {
      const { bytesRead } = await handle.read(buf, offset, info.size - offset, offset)
      if (bytesRead === 0) break
      offset += bytesRead
    }
    const raw = buf.subarray(0, offset).toString('utf8')
    const data = JSON.parse(raw.replace(/^\uFEFF/, '')) as unknown
    return {
      data,
      mtimeMs: info.mtimeMs,
      birthtimeMs: info.birthtimeMs > 0 ? info.birthtimeMs : info.mtimeMs,
    }
  } catch {
    return null
  } finally {
    await handle.close().catch(() => {})
  }
}

/** Collapses whitespace and truncates a string cleanly for single-line metadata display. */
export function sanitizeSnippet(
  raw: string | null | undefined,
  maxChars = LISTING_SNIPPET_CHARS,
): string | null {
  if (!raw) return null
  const cleaned = raw
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, ' ')
    .replace(/<kettu-guide>[\s\S]*?<\/kettu-guide>/gi, ' ')
    .replace(/<diagram-note>[\s\S]*?<\/diagram-note>/gi, ' ')
    .replace(/<kettu-memory>[\s\S]*?<\/kettu-memory>/gi, ' ')
    .replace(/<mode_notice>[\s\S]*?<\/mode_notice>/gi, ' ')
    .replace(/<\/?user_input[^>]*>/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (!cleaned) return null
  return cleaned.length > maxChars ? `${cutText(cleaned, maxChars - 1)}…` : cleaned
}

/** Trims and bounds preview text while preserving paragraph line breaks. */
export function sanitizePreviewText(
  raw: string | null | undefined,
  maxChars = PREVIEW_TEXT_CHARS,
): string | null {
  if (!raw) return null
  const cleaned = raw
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, '')
    .replace(/<kettu-guide>[\s\S]*?<\/kettu-guide>/gi, '')
    .replace(/<diagram-note>[\s\S]*?<\/diagram-note>/gi, '')
    .replace(/<kettu-memory>[\s\S]*?<\/kettu-memory>/gi, '')
    .replace(/<mode_notice>[\s\S]*?<\/mode_notice>/gi, '')
    .replace(/<\/?user_input[^>]*>/gi, '')
    .trim()
  if (!cleaned) return null
  return cleaned.length > maxChars ? `${cutText(cleaned, maxChars - 1)}…` : cleaned
}

function clampEpochMs(ms: number): number | null {
  if (!Number.isFinite(ms) || ms <= 0 || ms > MAX_TIMESTAMP_MS) return null
  return Math.trunc(ms)
}

function normalizeEpochNumber(n: number): number | null {
  if (!Number.isFinite(n) || n <= 0) return null
  if (n < 1e12) return clampEpochMs(n * 1_000)
  if (n < 1e14) return clampEpochMs(n)
  if (n < 1e17) return clampEpochMs(n / 1_000)
  if (n < 1e20) return clampEpochMs(n / 1_000_000)
  return null
}

function normalizeEpochBigInt(n: bigint): number | null {
  if (n <= 0n) return null
  let ms: bigint
  if (n < 1_000_000_000_000n) ms = n * 1_000n
  else if (n < 100_000_000_000_000n) ms = n
  else if (n < 100_000_000_000_000_000n) ms = n / 1_000n
  else if (n < 100_000_000_000_000_000_000n) ms = n / 1_000_000n
  else return null
  if (ms <= 0n || ms > MAX_TIMESTAMP_MS_BIGINT) return null
  return Number(ms)
}

/** Parses an epoch s/ms/us/ns number, numeric string, or ISO date string into epoch milliseconds. */
export function parseTimestampMs(value: unknown): number | null {
  if (typeof value === 'number') return normalizeEpochNumber(value)
  if (typeof value === 'bigint') return normalizeEpochBigInt(value)
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (!trimmed) return null
    if (/^\d+$/.test(trimmed)) {
      if (trimmed.length > 20) return null
      return normalizeEpochBigInt(BigInt(trimmed))
    }
    if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
      return normalizeEpochNumber(Number(trimmed))
    }
    return clampEpochMs(Date.parse(trimmed))
  }
  return null
}

/** Formats epoch milliseconds into an ISO-8601 timestamp string, or null when invalid. */
export function toIsoTimestamp(ms: number | null | undefined): string | null {
  if (typeof ms !== 'number') return null
  const clamped = clampEpochMs(ms)
  if (clamped === null) return null
  const date = new Date(clamped)
  return Number.isNaN(date.getTime()) ? null : date.toISOString()
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function nonEmptyString(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

/** Extracts readable text from a string or Anthropic/OpenAI-style content block array. */
export function extractBlockText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const item of content) {
    if (typeof item === 'string') {
      if (item.trim()) parts.push(item)
      continue
    }
    if (!isRecord(item)) continue
    if (item.type === 'tool_result' || item.type === 'tool_use' || item.type === 'thinking') {
      continue
    }
    const text =
      nonEmptyString(item.text) ??
      nonEmptyString(item.input_text) ??
      nonEmptyString(item.output_text)
    if (text) parts.push(text)
  }
  return parts.join('\n').trim()
}
