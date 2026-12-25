// Shared strict regular-file verification, raw-byte line splitting, and cross-encoding slice
// helpers used by single-change revert and partial-file commit so both validate paths, versions,
// BOMs, CRLF/LF endings, and legacy encodings identically.

import { constants, type BigIntStats } from 'node:fs'
import { lstat, open, realpath, type FileHandle } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import type { TextEncoding } from '@shared/text-encoding'
import { HostError, invalidParams } from '../errors'
import { t } from '../i18n'
import { DIFF_SIDE_LIMIT, insideRoot, sha256Hex, withinRoot } from './details'

export const EMPTY_BYTES = Buffer.alloc(0)

export interface ChangeByteErrors {
  stale: (path: string) => HostError
  invalidPath: (path: string) => HostError
  symlink: (path: string) => HostError
  notRegularFile: (path: string) => HostError
  tooLarge: (path: string) => HostError
  binary: (path: string) => HostError
  encodingMismatch: (path: string) => HostError
}

export interface CheckedRegularFile {
  bytes: Buffer
  version: string
  info: BigIntStats
}

export interface RawByteLines {
  bom: Buffer
  lines: Buffer[]
}

export function assertRepoRelativePath(
  root: string,
  relPath: string,
  errors: Pick<ChangeByteErrors, 'invalidPath'>,
): string[] {
  insideRoot(root, relPath)
  const segments = relPath.split('/')
  if (segments.length === 0) throw errors.invalidPath(relPath)
  for (const seg of segments) {
    if (seg === '' || seg === '.' || seg === '..' || seg.toLowerCase() === '.git') {
      throw errors.invalidPath(relPath)
    }
  }
  return segments
}

async function hasNestedGitMarker(dir: string): Promise<boolean> {
  try {
    await lstat(join(dir, '.git'))
    return true
  } catch {
    return false
  }
}

/**
 * Verifies that `relPath` lies inside `root` without crossing or ending at any symbolic link,
 * and resolves to a regular file inside `realpath(root)` (never a submodule or nested repo).
 */
export async function resolveStrictRegularFile(
  root: string,
  relPath: string,
  errors: Pick<ChangeByteErrors, 'stale' | 'invalidPath' | 'symlink' | 'notRegularFile'>,
): Promise<{ realRoot: string; realFile: string }> {
  const segments = assertRepoRelativePath(root, relPath, errors)
  const realRoot = await realpath(root)
  let current = realRoot
  for (let i = 0; i < segments.length; i++) {
    current = join(current, segments[i]!)
    let info
    try {
      info = await lstat(current)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'ENOENT' || code === 'ENOTDIR') throw errors.stale(relPath)
      throw error
    }
    if (info.isSymbolicLink()) {
      throw errors.symlink(relPath)
    }
    if (i < segments.length - 1) {
      if (!info.isDirectory()) {
        throw errors.notRegularFile(relPath)
      }
      if (await hasNestedGitMarker(current)) {
        throw invalidParams(t('git.nestedRepository', { path: segments.slice(0, i + 1).join('/') }))
      }
    } else if (!info.isFile()) {
      if (info.isDirectory() && (await hasNestedGitMarker(current))) {
        throw invalidParams(t('git.nestedRepository', { path: relPath }))
      }
      throw errors.notRegularFile(relPath)
    }
  }
  const realFolder = await realpath(dirname(current))
  if (!withinRoot(realRoot, realFolder)) {
    throw errors.invalidPath(relPath)
  }
  return { realRoot, realFile: join(realFolder, basename(current)) }
}

export async function readAllFromHandle(handle: FileHandle, size: number): Promise<Buffer | null> {
  const buffer = Buffer.allocUnsafe(size)
  let offset = 0
  while (offset < size) {
    const { bytesRead } = await handle.read(buffer, offset, size - offset, offset)
    if (bytesRead === 0) return null
    offset += bytesRead
  }
  const probe = Buffer.allocUnsafe(1)
  const { bytesRead: extra } = await handle.read(probe, 0, 1, size)
  if (extra > 0) return null
  return buffer
}

export async function readCheckedRegularFile(
  realFile: string,
  relPath: string,
  errors: Pick<ChangeByteErrors, 'stale' | 'symlink' | 'notRegularFile' | 'tooLarge'>,
): Promise<CheckedRegularFile> {
  let handle: FileHandle
  try {
    handle = await open(realFile, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ELOOP') throw errors.symlink(relPath)
    if (code === 'ENOENT' || code === 'ENOTDIR') throw errors.stale(relPath)
    throw error
  }
  try {
    const info = await handle.stat({ bigint: true })
    if (!info.isFile()) {
      throw errors.notRegularFile(relPath)
    }
    const size = Number(info.size)
    if (size > DIFF_SIDE_LIMIT) {
      throw errors.tooLarge(relPath)
    }
    const bytes = await readAllFromHandle(handle, size)
    if (bytes === null) throw errors.stale(relPath)
    return { bytes, version: sha256Hex(bytes), info }
  } finally {
    await handle.close().catch(() => {})
  }
}

export const isUtf16 = (encoding: TextEncoding): boolean =>
  encoding === 'utf-16le' || encoding === 'utf-16be'

export function splitRawByteLines(bytes: Buffer, encoding: TextEncoding): RawByteLines {
  if (encoding === 'utf-16le' || encoding === 'utf-16be') {
    const hasBom =
      bytes.length >= 2 &&
      (encoding === 'utf-16le'
        ? bytes[0] === 0xff && bytes[1] === 0xfe
        : bytes[0] === 0xfe && bytes[1] === 0xff)
    const bom = hasBom ? bytes.subarray(0, 2) : EMPTY_BYTES
    const body = bytes.subarray(bom.length)
    const lines: Buffer[] = []
    let start = 0
    for (let i = 0; i + 1 < body.length; i += 2) {
      const isLf =
        encoding === 'utf-16le'
          ? body[i] === 0x0a && body[i + 1] === 0x00
          : body[i] === 0x00 && body[i + 1] === 0x0a
      if (isLf) {
        lines.push(body.subarray(start, i + 2))
        start = i + 2
      }
    }
    if (start < body.length) lines.push(body.subarray(start))
    return { bom, lines }
  }

  // decodeText uses ignoreBOM: true for UTF-8, so keeping any UTF-8 BOM attached to line 0
  // keeps raw byte lines 1-to-1 with decoded text lines across BOM additions/removals/edits.
  const lines: Buffer[] = []
  let start = 0
  while (start < bytes.length) {
    const nl = bytes.indexOf(0x0a, start)
    if (nl === -1) {
      lines.push(bytes.subarray(start))
      break
    }
    lines.push(bytes.subarray(start, nl + 1))
    start = nl + 1
  }
  return { bom: EMPTY_BYTES, lines }
}

export function isPureAscii(buffers: readonly Buffer[]): boolean {
  for (let i = 0; i < buffers.length; i++) {
    const buf = buffers[i]!
    for (let j = 0; j < buf.length; j++) {
      if (buf[j]! >= 0x80) return false
    }
  }
  return true
}

export function isPureAsciiStrings(lines: readonly string[]): boolean {
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    for (let j = 0; j < line.length; j++) {
      if (line.charCodeAt(j) >= 0x80) return false
    }
  }
  return true
}

export function encodeDecodedLines(
  lines: readonly string[],
  encoding: 'utf-8' | 'utf-16le' | 'utf-16be',
): Buffer[] {
  return lines.map((line) => {
    if (encoding === 'utf-8') return Buffer.from(line, 'utf8')
    const le = Buffer.from(line, 'utf16le')
    if (encoding === 'utf-16be') le.swap16()
    return le
  })
}

/**
 * Converts a raw byte line slice from `sourceEncoding` to `targetEncoding` when splicing lines
 * across sides that were decoded with different encodings, or throws `encodingMismatch`.
 */
export function spliceSliceToTargetEncoding(params: {
  sourceBytes: Buffer
  sourceEncoding: TextEncoding
  targetEncoding: TextEncoding
  sliceStart: number
  sliceRaw: Buffer[]
  sliceText: readonly string[]
  keptTargetRaw: readonly Buffer[]
  relPath: string
  errors: Pick<ChangeByteErrors, 'encodingMismatch'>
}): Buffer[] {
  const {
    sourceBytes,
    sourceEncoding,
    targetEncoding,
    sliceStart,
    sliceRaw,
    sliceText,
    keptTargetRaw,
    relPath,
    errors,
  } = params
  if (sourceEncoding === targetEncoding) return sliceRaw
  if (!isUtf16(sourceEncoding) && !isUtf16(targetEncoding)) {
    if (isPureAscii(sliceRaw) || isPureAscii(keptTargetRaw)) return sliceRaw
    if (targetEncoding === 'utf-8') return encodeDecodedLines(sliceText, 'utf-8')
    throw errors.encodingMismatch(relPath)
  }
  const sourceHasUtf8Bom =
    sourceEncoding === 'utf-8' &&
    sourceBytes.length >= 3 &&
    sourceBytes[0] === 0xef &&
    sourceBytes[1] === 0xbb &&
    sourceBytes[2] === 0xbf
  const cleanText = sliceText.map((line, idx) =>
    sliceStart === 0 &&
    idx === 0 &&
    sourceHasUtf8Bom &&
    isUtf16(targetEncoding) &&
    line.startsWith('\ufeff')
      ? line.slice(1)
      : line,
  )
  if (
    targetEncoding === 'utf-8' ||
    targetEncoding === 'utf-16le' ||
    targetEncoding === 'utf-16be'
  ) {
    return encodeDecodedLines(cleanText, targetEncoding)
  }
  if (isPureAsciiStrings(cleanText)) {
    return encodeDecodedLines(cleanText, 'utf-8')
  }
  throw errors.encodingMismatch(relPath)
}
