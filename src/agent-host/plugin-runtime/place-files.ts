// The files of a plugin's calls, once `places.ts` found where they are: read and written in parts,
// a change by someone else never overwritten when the plugin says what it read.

import { constants, type BigIntStats } from 'node:fs'
import { link, lstat, open, rename, unlink, type FileHandle } from 'node:fs/promises'
import { FILE_READ_LIMIT } from '@shared/files'
import {
  atomicWriteTempPathFor,
  oversizeVersionFromHandle,
  readBytesAt,
  versionOf,
  writeHandleInPlace,
  type FilesService,
} from '../files'
import { textBytes } from './agent-texts'
import { FileError, fileError, shownPath, type PlacePaths } from './place-paths'
import type { Spot } from './places'

/** The most characters of JSON one answer's content takes, well inside what crosses at once. */
export const CONTENT_JSON_CHARS = 960_000

export type ContentKind = 'text' | 'base64'

export interface FilePart {
  path: string
  /** The file's whole size in bytes. */
  size: number
  /** Where this part starts, in bytes. */
  offset: number
  /** Where the next part starts; null when this one ends the file. */
  nextOffset: number | null
  /** Changes with the file; `files.write` takes it to write only over what was read. */
  version: string
  text?: string
  base64?: string
}

export interface WrittenFile {
  path: string
  size: number
  version: string
}

export type WriteMode = 'replace' | 'create' | 'append'

type Writer = Pick<FilesService, 'exclusive' | 'replaceAllowed'>

/** A disk or drive without hard links. */
const LINK_REFUSED: ReadonlySet<string> = new Set([
  'EPERM',
  'EACCES',
  'ENOTSUP',
  'EOPNOTSUPP',
  'ENOSYS',
  'EINVAL',
  'EMLINK',
  'EXDEV',
  'EISDIR',
  'UNKNOWN',
])

export class PlaceFiles {
  constructor(
    private readonly paths: PlacePaths,
    private readonly files: () => Writer,
  ) {}

  async read(
    spot: Spot,
    options: { as: ContentKind; offset: number; length: number },
  ): Promise<FilePart> {
    const real = await this.paths.existing(spot)
    const { handle, info } = await this.paths.open(spot, real, constants.O_RDONLY)
    try {
      const size = Number(info.size)
      const { as, offset, length } = options
      let bytes: Buffer
      let version: string
      if (size <= FILE_READ_LIMIT) {
        const whole = await readBytesAt(handle, 0, size)
        version = versionOf(whole)
        bytes = whole.subarray(offset, offset + length)
      } else {
        version = await oversizeVersionFromHandle(handle, info)
        bytes = offset >= size ? Buffer.alloc(0) : await readBytesAt(handle, offset, length)
      }
      const part = cut(bytes, as, offset + bytes.length >= size, spot.shown)
      if (part.length === 0 && bytes.length > 0) {
        throw new FileError(
          'length is too short for the character at offset: pass 4 or more, the most bytes one takes',
        )
      }
      const end = offset + part.length
      return {
        path: spot.shown,
        size,
        offset,
        nextOffset: end < size && part.length > 0 ? end : null,
        version,
        ...(as === 'text' ? { text: part.content } : { base64: part.content }),
      }
    } catch (error) {
      throw fileError(error, spot.shown)
    } finally {
      await handle.close().catch(() => {})
    }
  }

  /**
   * Writes `bytes` at `spot`, making the folders above it. `expected` is the version the file must
   * still have.
   */
  async write(
    spot: Spot,
    bytes: Buffer,
    mode: WriteMode,
    expected: string | undefined,
  ): Promise<WrittenFile> {
    for (let attempt = 0; attempt < 3; attempt++) {
      const walked = await this.paths.walk(spot)
      const wanted = this.paths.p.join(walked.real, ...walked.missing)
      await this.paths.allowChange(spot, wanted)
      let made: string[] = []
      let target = walked.real
      if (walked.missing.length > 0) {
        if (expected !== undefined) throw gone(spot)
        const folder = await this.paths.makeFolders(spot, walked.real, walked.missing.slice(0, -1))
        made = folder.made
        target = this.paths.p.join(folder.real, walked.missing.at(-1)!)
      }
      try {
        const written = await this.files().exclusive(spot.root, [target], async () => {
          // Another call may have made, moved or removed it while this one waited.
          const now = await this.paths.walk(spot)
          if (now.missing.length > 1) return null
          const there = now.missing.length === 0
          if (this.paths.p.join(now.real, ...now.missing) !== target) return null
          if (there && mode === 'create') {
            throw new FileError(`There is already something at ${shownPath(spot.shown)}`)
          }
          if (!there) {
            if (expected !== undefined) throw gone(spot)
            return this.make(spot, target, bytes)
          }
          return mode === 'append'
            ? this.append(spot, target, bytes, expected)
            : this.replace(spot, target, bytes, expected)
        })
        if (written) return { path: spot.shown, ...written }
      } catch (error) {
        await this.paths.removeMade(made)
        throw fileError(error, spot.shown)
      }
    }
    throw this.paths.changed(spot)
  }

  /** A new file, which appears whole and never takes the place of one that came meanwhile. */
  private async make(
    spot: Spot,
    target: string,
    bytes: Buffer,
  ): Promise<{ size: number; version: string }> {
    await this.paths.allowText(spot, target, () => bytes)
    const temp = atomicWriteTempPathFor(target, this.paths.platform)
    await this.paths.between(target)
    const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL
    const handle = await open(temp, flags | (constants.O_NOFOLLOW ?? 0), 0o666)
    let info: BigIntStats
    try {
      await this.paths.verify(spot, handle, temp)
      await handle.writeFile(bytes)
      await handle.sync()
      info = await handle.stat({ bigint: true })
    } catch (error) {
      await handle.close().catch(() => {})
      await unlink(temp).catch(() => {})
      throw error
    }
    await handle.close()
    try {
      if (!(await this.paths.stays(temp, info))) throw this.paths.changed(spot)
      try {
        // Fails when something is there, which a rename would replace.
        await link(temp, target)
      } catch (error) {
        if (!LINK_REFUSED.has((error as NodeJS.ErrnoException).code ?? '')) throw error
        if (await lstat(target).catch(() => null)) {
          throw new FileError(`There is already something at ${shownPath(spot.shown)}`)
        }
        await rename(temp, target)
      }
    } finally {
      await unlink(temp).catch(() => {})
    }
    return { size: bytes.length, version: versionOf(bytes) }
  }

  private async replace(
    spot: Spot,
    real: string,
    bytes: Buffer,
    expected: string | undefined,
  ): Promise<{ size: number; version: string }> {
    await this.paths.allowText(spot, real, () => bytes)
    const before = await this.paths.open(spot, real, constants.O_RDONLY)
    const { info } = before
    try {
      if (expected !== undefined && (await versionAt(before.handle, info)) !== expected) {
        throw conflict(spot)
      }
    } finally {
      await before.handle.close().catch(() => {})
    }
    if (info.nlink > 1n) {
      // A rename would leave the file's other names with what it held before.
      const { handle, info: now } = await this.paths.open(spot, real, constants.O_RDWR)
      try {
        if (expected !== undefined && !unchanged(now, info)) throw conflict(spot)
        return await writeHandleInPlace(handle, bytes, FILE_READ_LIMIT)
      } finally {
        await handle.close().catch(() => {})
      }
    }
    return this.files().replaceAllowed(real, bytes, Number(info.mode), async () => {
      await this.paths.between(real)
      if (!(await this.paths.steady(real))) throw this.paths.changed(spot)
      if (expected === undefined) return
      const now = await lstat(real, { bigint: true }).catch(() => null)
      if (!now || !unchanged(now, info)) throw conflict(spot)
    })
  }

  private async append(
    spot: Spot,
    real: string,
    bytes: Buffer,
    expected: string | undefined,
  ): Promise<{ size: number; version: string }> {
    const flags = constants.O_RDWR | constants.O_APPEND
    const { handle, info } = await this.paths.open(spot, real, flags)
    try {
      if (expected !== undefined && (await versionAt(handle, info)) !== expected) {
        throw conflict(spot)
      }
      await this.paths.allowText(spot, real, async () =>
        Buffer.concat([await textBytes(handle), bytes]),
      )
      try {
        for (let at = 0; at < bytes.length;) {
          const { bytesWritten } = await handle.write(bytes, at, bytes.length - at, null)
          if (bytesWritten <= 0) throw new Error('The write made no progress')
          at += bytesWritten
        }
        await handle.sync()
      } catch (error) {
        await handle.truncate(Number(info.size)).catch(() => {})
        throw error
      }
      const now = await handle.stat({ bigint: true })
      return { size: Number(now.size), version: await versionAt(handle, now) }
    } finally {
      await handle.close().catch(() => {})
    }
  }
}

function gone(spot: Spot): FileError {
  return new FileError(
    `${shownPath(spot.shown)} is not there any more, so it does not have the version you gave`,
  )
}

function conflict(spot: Spot): FileError {
  return new FileError(
    `${shownPath(spot.shown)} changed since it was read: read it again, and write with its new version`,
  )
}

function unchanged(now: BigIntStats, before: BigIntStats): boolean {
  return (
    now.dev === before.dev &&
    now.ino === before.ino &&
    now.size === before.size &&
    now.mtimeNs === before.mtimeNs
  )
}

async function versionAt(handle: FileHandle, info: BigIntStats): Promise<string> {
  const size = Number(info.size)
  return size <= FILE_READ_LIMIT
    ? versionOf(await readBytesAt(handle, 0, size))
    : oversizeVersionFromHandle(handle, info)
}

/** As much of `bytes` as one answer holds, in whole characters. */
function cut(
  bytes: Buffer,
  as: ContentKind,
  last: boolean,
  shown: string,
): { content: string; length: number } {
  if (as === 'base64') return { content: bytes.toString('base64'), length: bytes.length }
  if (bytes.length > 0 && isContinuation(bytes[0]!)) {
    throw new FileError(
      'offset is in the middle of a character: pass 0, or the nextOffset of the part before',
    )
  }
  let end = last ? bytes.length : wholeCharacters(bytes)
  for (;;) {
    const content = decode(bytes.subarray(0, end), shown)
    if (JSON.stringify(content).length <= CONTENT_JSON_CHARS) return { content, length: end }
    end = wholeCharacters(bytes.subarray(0, Math.floor(end / 2)))
  }
}

function decode(bytes: Buffer, shown: string): string {
  try {
    // A mark of the byte order stays, so that writing the text back changes nothing.
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
  } catch {
    throw new FileError(`${shownPath(shown)} is not UTF-8 text: read it with as: 'base64'`)
  }
}

const isContinuation = (byte: number): boolean => (byte & 0xc0) === 0x80

/** The length of `bytes` without a character that is cut off at its end. */
function wholeCharacters(bytes: Buffer): number {
  for (let back = 1; back <= Math.min(4, bytes.length); back++) {
    const byte = bytes[bytes.length - back]!
    if (isContinuation(byte)) continue
    const needs = byte >= 0xf0 ? 4 : byte >= 0xe0 ? 3 : byte >= 0xc0 ? 2 : 1
    return needs > back ? bytes.length - back : bytes.length
  }
  return bytes.length
}
