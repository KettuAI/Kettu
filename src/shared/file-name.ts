// Shared cross-platform filename validation, case folding, and safe-name truncation primitives.
// Runs in every runtime (shared, main, agent-host, renderer, web) without Node-only APIs.

import type { Platform } from './platform'

/** Per-segment filename limit (255 UTF-8 bytes on Linux; 255 UTF-16 code units on Windows/macOS). */
export const MAX_SEGMENT_LENGTH = 255

/**
 * Default UTF-8 byte budget for `safeName`, leaving headroom out of 255 bytes for caller
 * date/extension/collision suffixes (e.g. ` 2026-12-26 at 03.24.08 1000.webm` = 33 bytes)
 * while staying within the 200 UTF-16 unit export name cap.
 */
export const MAX_SAFE_NAME_BYTES = 180

const DEFAULT_FALLBACK = 'file'
const UTF8 = new TextEncoder()

export const WINDOWS_FORBIDDEN_CHARS = /[<>:"|?*]/

const WINDOWS_RESERVED_NAME =
  /^(?:con|prn|aux|nul|conin\$|conout\$|clock\$|com[1-9\u00b9\u00b2\u00b3]|lpt[1-9\u00b9\u00b2\u00b3])[ ]*(?:\.|$)/i

const COMPOUND_EXTENSION_RE = /\.tar\.(?:gz|bz2|xz|zst)$/i
const SIMPLE_EXTENSION_RE = /^\.[A-Za-z0-9][A-Za-z0-9_-]{0,15}$/

export type ArchiveSegmentIssue =
  'colon' | 'tooLong' | 'windowsTrailing' | 'windowsChars' | 'windowsReserved'

/** UTF-8 byte length of `value`. */
export function utf8ByteLength(value: string): number {
  return UTF8.encode(value).byteLength
}

/**
 * Whether a single path segment exceeds the target platform's length limit:
 * Linux ext4 caps segments at 255 UTF-8 bytes; Windows NTFS and macOS APFS (empirically verified
 * on APFS where 255 CJK / 765 bytes succeed and 256 CJK / 128 emoji fail) cap at 255 UTF-16 units.
 * When `platform` is omitted, enforces the stricter 255 UTF-8 byte limit for cross-platform safety.
 */
export function isSegmentTooLong(segment: string, platform?: Platform): boolean {
  if (platform === 'win32' || platform === 'darwin') {
    return segment.length > MAX_SEGMENT_LENGTH
  }
  return utf8ByteLength(segment) > MAX_SEGMENT_LENGTH
}

/** Whether `value` contains an ASCII control character (0x00-0x1F, plus 0x7F when `includeDel`). */
export function hasAsciiControlChar(value: string, includeDel = true): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i)
    if (code < 0x20 || (includeDel && code === 0x7f)) return true
  }
  return false
}

/** Whether `segment` ends with a dot or space, which Windows silently strips. */
export function hasWindowsTrailingDotOrSpace(segment: string): boolean {
  return segment.endsWith('.') || segment.endsWith(' ')
}

/** Whether `name` is a Windows reserved device name (including with trailing spaces or an extension). */
export function isWindowsReservedName(name: string): boolean {
  return WINDOWS_RESERVED_NAME.test(name)
}

/**
 * Validates one archive entry or symlink target segment across platforms:
 * rejects colons everywhere (NTFS ADS / macOS portability), rejects segments over 255 UTF-8 bytes
 * everywhere, and enforces Windows trailing dot/space, forbidden character, and reserved device
 * name checks on `win32`.
 */
export function archiveSegmentIssue(
  segment: string,
  platform: Platform,
): ArchiveSegmentIssue | null {
  if (segment.includes(':')) return 'colon'
  if (utf8ByteLength(segment) > MAX_SEGMENT_LENGTH) return 'tooLong'
  if (platform === 'win32') {
    if (hasWindowsTrailingDotOrSpace(segment)) return 'windowsTrailing'
    if (WINDOWS_FORBIDDEN_CHARS.test(segment)) return 'windowsChars'
    if (isWindowsReservedName(segment)) return 'windowsReserved'
  }
  return null
}

function isAscii(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    if (value.charCodeAt(i) > 0x7f) return false
  }
  return true
}

function singleCodePoint(value: string): boolean {
  const first = value.codePointAt(0)
  return first !== undefined && value.length === (first > 0xffff ? 2 : 1)
}

/**
 * Full Unicode case folding plus NFC normalization. Matches macOS APFS case-insensitive comparison
 * (empirically verified: APFS collides sharp s / ss, capital sharp s / sharp s, ligatures / ASCII,
 * long s / s, final sigma / sigma, Kelvin / k, micro / mu, U+0130 / i+dot, and NFC / NFD while keeping
 * dotless i distinct).
 */
export function foldCaseFull(value: string): string {
  if (isAscii(value)) return value.toLowerCase()
  let out = ''
  for (const ch of value.normalize('NFC').toLowerCase()) {
    out += ch === '\u0131' ? ch : ch.toUpperCase().toLowerCase()
  }
  return out.normalize('NFC')
}

/**
 * Simple 1-to-1 Unicode case folding plus NFC normalization. Leaves multi-character expansions
 * (such as sharp s -> ss, ff ligature -> ff, U+0130 -> i+dot) distinct to align with Windows NTFS
 * 1-to-1 `$UpCase` comparison while still folding 1-to-1 case pairs and NFC/NFD equivalents.
 */
export function foldCaseSimple(value: string): string {
  if (isAscii(value)) return value.toLowerCase()
  let out = ''
  for (const ch of value.normalize('NFC')) {
    if (ch === '\u0131') {
      out += ch
      continue
    }
    const upper = ch.toUpperCase()
    const u = singleCodePoint(upper) ? upper : ch
    const lower = u.toLowerCase()
    out += singleCodePoint(lower) ? lower : u
  }
  return out.normalize('NFC')
}

/** Canonical path comparison key for `relPath` under the target platform's filesystem semantics. */
export function canonicalPathKey(relPath: string, platform: Platform): string {
  if (platform === 'darwin') return foldCaseFull(relPath)
  if (platform === 'win32') return foldCaseSimple(relPath)
  return relPath
}

/**
 * Canonical collision key for archive entries on `platform`:
 * normalizes NFC and strips trailing dots/spaces per segment on every platform, applies full case
 * folding on `darwin` and simple 1-to-1 case folding on `win32`, and preserves case on `linux` so
 * legitimate distinct-case Linux archive entries are not falsely rejected.
 */
export function archiveCollisionKey(relPath: string, platform: Platform): string {
  return relPath
    .split('/')
    .map((segment) => {
      const nfc = segment.normalize('NFC')
      const stripped = nfc.replace(/[. ]+$/, '') || nfc
      if (platform === 'darwin') return foldCaseFull(stripped)
      if (platform === 'win32') return foldCaseSimple(stripped)
      return stripped
    })
    .join('/')
}

let graphemeSegmenter: Intl.Segmenter | null | undefined

function getGraphemeSegmenter(): Intl.Segmenter | null {
  if (graphemeSegmenter !== undefined) return graphemeSegmenter
  graphemeSegmenter =
    typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function'
      ? new Intl.Segmenter(undefined, { granularity: 'grapheme' })
      : null
  return graphemeSegmenter
}

function* graphemeClusters(value: string): IterableIterator<string> {
  const segmenter = getGraphemeSegmenter()
  if (segmenter) {
    for (const { segment } of segmenter.segment(value)) {
      yield segment
    }
    return
  }
  // Fallback when Intl.Segmenter is unavailable: keep combining marks, variation selectors,
  // skin-tone modifiers, and ZWJ sequences attached to the preceding base code point.
  let current = ''
  let joinNext = false
  for (const ch of value) {
    const cp = ch.codePointAt(0)!
    const extendsCluster =
      joinNext ||
      /\p{M}/u.test(ch) ||
      (cp >= 0xfe00 && cp <= 0xfe0f) ||
      (cp >= 0x1f3fb && cp <= 0x1f3ff) ||
      cp === 0x200d
    if (current !== '' && extendsCluster) {
      current += ch
      joinNext = cp === 0x200d
    } else {
      if (current !== '') yield current
      current = ch
      joinNext = false
    }
  }
  if (current !== '') yield current
}

function truncateGraphemesByBytes(value: string, maxBytes: number): string {
  if (maxBytes <= 0) return ''
  if (utf8ByteLength(value) <= maxBytes) return value
  let out = ''
  let used = 0
  for (const cluster of graphemeClusters(value)) {
    const bytes = utf8ByteLength(cluster)
    if (used + bytes > maxBytes) break
    out += cluster
    used += bytes
  }
  return out
}

function splitPreservedExtension(
  value: string,
  maxBytes: number,
): { stem: string; ext: string } | null {
  const compound = COMPOUND_EXTENSION_RE.exec(value)
  if (compound && compound.index > 0) {
    const ext = compound[0]
    if (utf8ByteLength(ext) < maxBytes) {
      return { stem: value.slice(0, compound.index), ext }
    }
  }
  const lastDot = value.lastIndexOf('.')
  if (lastDot <= 0) return null
  const ext = value.slice(lastDot)
  if (!SIMPLE_EXTENSION_RE.test(ext)) return null
  if (utf8ByteLength(ext) >= maxBytes) return null
  return { stem: value.slice(0, lastDot), ext }
}

// Strip bidirectional formatting controls, zero-width space, word joiner, and BOM.
// Keep U+200C (ZWNJ) and U+200D (ZWJ) for scripts like Persian/Hindi and emoji ZWJ sequences.
const INVISIBLE_FORMAT_CHARS = /[\u061c\u200b\u200e\u200f\u202a-\u202e\u2060\u2066-\u2069\ufeff]/g

function sanitizeName(value: string, maxBytes: number): string {
  const cleaned = value
    .toWellFormed()
    .replace(INVISIBLE_FORMAT_CHARS, '')
    .replace(/[<>:"/\\|?*\p{Cc}]/gu, '-')
  const trimmed = cleaned.replace(/^[. ]+|[. ]+$/g, '')
  if (trimmed === '') return ''
  let candidate: string
  if (utf8ByteLength(trimmed) <= maxBytes) {
    candidate = trimmed
  } else {
    const split = splitPreservedExtension(trimmed, maxBytes)
    if (split) {
      const stemBudget = maxBytes - utf8ByteLength(split.ext)
      const stem = truncateGraphemesByBytes(split.stem, stemBudget).replace(/[. ]+$/, '')
      candidate = stem === '' ? '' : `${stem}${split.ext}`
    } else {
      candidate = truncateGraphemesByBytes(trimmed, maxBytes).replace(/[. ]+$/, '')
    }
  }
  return candidate === '' || isWindowsReservedName(candidate) ? '' : candidate
}

/** A file name from a title: nothing a file system on any platform refuses, never empty. */
export function safeName(
  title: string,
  fallback: string,
  maxBytes: number = MAX_SAFE_NAME_BYTES,
): string {
  const limit = Number.isFinite(maxBytes) ? Math.max(1, Math.floor(maxBytes)) : MAX_SAFE_NAME_BYTES
  return (
    sanitizeName(title, limit) ||
    sanitizeName(fallback, limit) ||
    sanitizeName(DEFAULT_FALLBACK, limit) ||
    'f'
  )
}
