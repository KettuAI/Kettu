// Unpacks a program's archive into a new, empty folder of its own. Its hash was checked, which
// says who made it and not that it is harmless to unpack: every name has to stay in the folder,
// links are made last and only to what is inside, and what comes out is counted as it is written.

import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { mkdir, open, realpath, symlink, type FileHandle } from 'node:fs/promises'
import path from 'node:path'
import { Readable, type Transform } from 'node:stream'
import { crc32, createGunzip, createInflateRaw } from 'node:zlib'
import { archiveSegmentIssue } from '@shared/file-name'
import { LocalizedError } from '../localized-error'
import type { ProgramArchive } from './native-manifest'
import type { ProgramFile } from './program-files'

export interface UnpackLimits {
  bytes: number
  entries: number
}

export const UNPACK_LIMITS: UnpackLimits = { bytes: 1024 * 1024 * 1024, entries: 50_000 }

const MAX_NAME = 1_024
const MAX_LINK = 1_024
const TYPE_BITS = 0o170000
const TYPE_LINK = 0o120000
const TYPE_FILE = 0o100000
const TYPE_FOLDER = 0o040000

function bad(name: string): LocalizedError {
  return new LocalizedError({
    key: 'plugins.program.unsafePath',
    params: { path: name.slice(0, 200) },
  })
}

function broken(): LocalizedError {
  return new LocalizedError({ key: 'plugins.program.notArchive' })
}

/** The entry's path inside the folder, or null for the folder itself; throws when it leads out. */
function inside(name: string): string | null {
  const plain = name.replace(/^(?:\.\/)+/, '').replace(/\/+$/, '')
  if (plain === '' || plain === '.') return null
  if (plain.length > MAX_NAME || /[\\:]/.test(plain) || /\p{Cc}/u.test(plain)) throw bad(name)
  for (const part of plain.split('/')) {
    if (part === '' || part === '.' || part === '..') throw bad(name)
    if (archiveSegmentIssue(part, process.platform) !== null) {
      throw bad(name)
    }
  }
  return plain
}

/** macOS puts a file's extended attributes beside it; they are no part of the program. */
function isAttributes(name: string): boolean {
  return name.split('/')[0] === '__MACOSX' || (name.split('/').at(-1) ?? '').startsWith('._')
}

const keyOf = (name: string): string => name.normalize('NFC').toLowerCase()

/** Writes the entries of one archive, whatever its kind, by the same rules. */
class Folder {
  private readonly files: ProgramFile[] = []
  private readonly links: { path: string; target: string }[] = []
  /** Every path that is taken, by how a file system that ignores case sees it. */
  private readonly taken = new Map<string, 'file' | 'folder' | 'link'>()
  private entries = 0
  private bytes = 0

  constructor(
    private readonly root: string,
    private readonly limits: UnpackLimits,
  ) {}

  /** Counts an entry; its path, or null for one that is passed over. */
  private enter(name: string): string | null {
    if (++this.entries > this.limits.entries) throw this.tooLarge()
    const at = inside(name)
    return at === null || isAttributes(at) ? null : at
  }

  /** Takes the path and its folders, none of which may be a file or a link. */
  private take(at: string, as: 'file' | 'folder' | 'link'): void {
    const parts = at.split('/')
    for (let depth = 1; depth < parts.length; depth++) {
      const key = keyOf(parts.slice(0, depth).join('/'))
      if ((this.taken.get(key) ?? 'folder') !== 'folder') throw bad(at)
      this.taken.set(key, 'folder')
    }
    const key = keyOf(at)
    const before = this.taken.get(key)
    if (before !== undefined && !(before === 'folder' && as === 'folder')) throw bad(at)
    this.taken.set(key, as)
  }

  async folder(name: string): Promise<void> {
    const at = this.enter(name)
    if (at === null) return
    this.take(at, 'folder')
    await mkdir(this.full(at), { recursive: true, mode: 0o755 })
  }

  /** Writes a file from `content`; throws when more comes than is left, or not what `crc` says. */
  async file(
    name: string,
    mode: number,
    content: AsyncIterable<Buffer>,
    expected: { size: number; crc?: number },
  ): Promise<void> {
    const at = this.enter(name)
    if (at === null) {
      for await (const chunk of content) this.count(chunk.length)
      return
    }
    this.take(at, 'file')
    const full = this.full(at)
    await mkdir(path.dirname(full), { recursive: true, mode: 0o755 })
    // Nothing but the run bit of the archive's modes comes along.
    const runs = (mode & 0o111) !== 0
    const handle = await open(full, 'wx', runs ? 0o755 : 0o644)
    const hash = createHash('sha256')
    let size = 0
    let crc = 0
    try {
      for await (const chunk of content) {
        this.count(chunk.length)
        size += chunk.length
        if (expected.crc !== undefined) crc = crc32(chunk, crc)
        hash.update(chunk)
        await handle.writeFile(chunk)
      }
      if (runs) await handle.chmod(0o755)
    } finally {
      await handle.close()
    }
    if (size !== expected.size) throw broken()
    if (expected.crc !== undefined && crc >>> 0 !== expected.crc >>> 0) throw broken()
    this.files.push({
      path: at,
      sha256: hash.digest('hex'),
      size,
      runs: process.platform !== 'win32' && runs,
    })
  }

  link(name: string, target: string): void {
    const at = this.enter(name)
    if (at === null) return
    // `..` only at the start: after a name it would lead out through a link in between.
    const parts = target.split('/')
    const up = parts.findIndex((part) => part !== '..')
    const down = up === -1 ? [] : parts.slice(up)
    if (
      target.length === 0 ||
      target.length > MAX_LINK ||
      /[\\:]/.test(target) ||
      /\p{Cc}/u.test(target) ||
      down.some(
        (part) =>
          part === '' ||
          part === '.' ||
          part === '..' ||
          archiveSegmentIssue(part, process.platform) !== null,
      ) ||
      (up === -1 ? parts.length : up) > at.split('/').length - 1
    ) {
      throw bad(`${name} -> ${target}`)
    }
    this.take(at, 'link')
    this.links.push({ path: at, target })
  }

  /** Makes the links once nothing more is written, so nothing is ever written through one. */
  async finish(): Promise<ProgramFile[]> {
    const root = await realpath(this.root)
    for (const { path: at, target } of this.links) {
      const full = this.full(at)
      await mkdir(path.dirname(full), { recursive: true, mode: 0o755 })
      await symlink(target, full)
    }
    for (const { path: at, target } of this.links) {
      const to = await realpath(this.full(at)).catch(() => null)
      if (to === null || (to !== root && !to.startsWith(root + path.sep))) {
        throw bad(`${at} -> ${target}`)
      }
      this.files.push({ path: at, link: target })
    }
    return this.files
  }

  private full(at: string): string {
    return path.join(this.root, ...at.split('/'))
  }

  private count(bytes: number): void {
    this.bytes += bytes
    if (this.bytes > this.limits.bytes) throw this.tooLarge()
  }

  private tooLarge(): LocalizedError {
    return new LocalizedError({
      key: 'plugins.program.tooLarge',
      params: { mb: Math.round(this.limits.bytes / (1024 * 1024)) },
    })
  }
}

/** Unpacks `archive` into `root`, an empty folder, and says what it wrote there. */
export async function unpackProgram(
  archive: string,
  kind: ProgramArchive,
  root: string,
  limits: UnpackLimits = UNPACK_LIMITS,
): Promise<ProgramFile[]> {
  const folder = new Folder(root, limits)
  try {
    await (kind === 'zip' ? unzip(archive, folder) : untar(archive, folder))
    return await folder.finish()
  } catch (error) {
    if (error instanceof LocalizedError) throw error
    const { code } = error as NodeJS.ErrnoException
    // The disk's own errors stay what they are; zlib's say that the archive is damaged.
    if (typeof code === 'string' && !code.startsWith('Z_') && !code.startsWith('ERR_')) throw error
    throw broken()
  }
}

// --- zip

const ZIP_END = 0x06054b50
const ZIP_ENTRY = 0x02014b50
const ZIP_LOCAL = 0x04034b50
const END_BYTES = 22
/** The largest list of entries that is read: names, and what an archiver adds to each. */
const DIRECTORY_BYTES = 64 * 1024 * 1024

async function read(handle: FileHandle, at: number, length: number): Promise<Buffer> {
  const buffer = Buffer.alloc(length)
  const { bytesRead } = await handle.read(buffer, 0, length, at)
  if (bytesRead !== length) throw broken()
  return buffer
}

async function unzip(archive: string, folder: Folder): Promise<void> {
  const handle = await open(archive, 'r')
  try {
    const { size } = await handle.stat()
    if (size < END_BYTES) throw broken()
    const tailAt = Math.max(0, size - END_BYTES - 0xffff)
    const tail = await read(handle, tailAt, size - tailAt)
    let end = -1
    for (let at = tail.length - END_BYTES; at >= 0 && end === -1; at--) {
      if (
        tail.readUInt32LE(at) === ZIP_END &&
        at + END_BYTES + tail.readUInt16LE(at + 20) === tail.length
      ) {
        end = at
      }
    }
    if (end === -1) throw broken()
    const count = tail.readUInt16LE(end + 10)
    const length = tail.readUInt32LE(end + 12)
    const from = tail.readUInt32LE(end + 16)
    // Several disks and zip64 have no use in a file of this size.
    if (tail.readUInt16LE(end + 4) !== 0 || tail.readUInt16LE(end + 8) !== count) throw broken()
    if (length > DIRECTORY_BYTES || from + length > tailAt + end) throw broken()
    const directory = await read(handle, from, length)
    let at = 0
    for (let index = 0; index < count; index++) {
      if (at + 46 > directory.length || directory.readUInt32LE(at) !== ZIP_ENTRY) throw broken()
      const madeBy = directory[at + 5]!
      const flags = directory.readUInt16LE(at + 8)
      const method = directory.readUInt16LE(at + 10)
      const crc = directory.readUInt32LE(at + 16)
      const packed = directory.readUInt32LE(at + 20)
      const unpacked = directory.readUInt32LE(at + 24)
      const nameLength = directory.readUInt16LE(at + 28)
      const next =
        at + 46 + nameLength + directory.readUInt16LE(at + 30) + directory.readUInt16LE(at + 32)
      const mode = directory.readUInt32LE(at + 38) >>> 16
      const local = directory.readUInt32LE(at + 42)
      if (next > directory.length) throw broken()
      const name = directory.toString('utf8', at + 46, at + 46 + nameLength)
      at = next
      // Encrypted, or packed in a way no archiver of a release uses.
      if ((flags & 1) !== 0 || (method !== 0 && method !== 8)) throw broken()
      // Only a zip made on macOS or Linux says what an entry is and whether it runs.
      const unix = madeBy === 3 || madeBy === 19
      const type = unix ? mode & TYPE_BITS : 0
      if (name.endsWith('/') || type === TYPE_FOLDER) {
        await folder.folder(name)
        continue
      }
      if (type !== 0 && type !== TYPE_FILE && type !== TYPE_LINK) throw bad(name)
      const head = await read(handle, local, 30)
      if (head.readUInt32LE(0) !== ZIP_LOCAL) throw broken()
      const start = local + 30 + head.readUInt16LE(26) + head.readUInt16LE(28)
      if (start + packed > from) throw broken()
      const content = entryOf(archive, start, packed, method === 8)
      if (type === TYPE_LINK) {
        if (unpacked > MAX_LINK * 4) throw bad(name)
        folder.link(name, await textOf(content, MAX_LINK * 4))
      } else {
        await folder.file(name, unix ? mode : 0, content, { size: unpacked, crc })
      }
    }
  } finally {
    await handle.close()
  }
}

/** One entry's bytes, read from its own place in the file and inflated on the way. */
async function* entryOf(
  archive: string,
  start: number,
  packed: number,
  deflated: boolean,
): AsyncIterable<Buffer> {
  if (packed === 0) return
  const raw = createReadStream(archive, { start, end: start + packed - 1 })
  yield* deflated ? through(raw, createInflateRaw()) : (raw as AsyncIterable<Buffer>)
}

/** What `transform` makes of `from`; an error of either ends it, and so does leaving it early. */
async function* through(from: Readable, transform: Transform): AsyncIterable<Buffer> {
  from.on('error', (error) => transform.destroy(error))
  from.pipe(transform)
  try {
    yield* transform as AsyncIterable<Buffer>
  } finally {
    from.destroy()
    transform.destroy()
  }
}

async function textOf(content: AsyncIterable<Buffer>, max: number): Promise<string> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of content) {
    size += chunk.length
    if (size > max) throw broken()
    chunks.push(chunk)
  }
  return Buffer.concat(chunks).toString('utf8')
}

// --- tar.gz

const BLOCK = 512
/** A long name or its attributes, which tar writes as the content of an entry of their own. */
const MAX_META = 1024 * 1024

/** Reads a stream in the pieces tar is made of. */
class Blocks {
  private readonly source: AsyncIterator<Buffer>
  private rest: Buffer = Buffer.alloc(0)

  constructor(source: AsyncIterable<Buffer>) {
    this.source = source[Symbol.asyncIterator]()
  }

  private async more(): Promise<boolean> {
    const { done, value } = await this.source.next()
    if (done) return false
    this.rest = this.rest.length === 0 ? value : Buffer.concat([this.rest, value])
    return true
  }

  /** The next `length` bytes; null at the end of the stream. */
  async take(length: number): Promise<Buffer | null> {
    while (this.rest.length < length) {
      if (!(await this.more())) {
        if (this.rest.length === 0) return null
        throw broken()
      }
    }
    const out = this.rest.subarray(0, length)
    this.rest = this.rest.subarray(length)
    return out
  }

  /** The next `length` bytes in pieces, and past the padding after them. */
  async *content(length: number): AsyncIterable<Buffer> {
    let left = length
    while (left > 0) {
      if (this.rest.length === 0 && !(await this.more())) throw broken()
      const piece = this.rest.subarray(0, left)
      this.rest = this.rest.subarray(piece.length)
      left -= piece.length
      yield piece
    }
    const padding = (BLOCK - (length % BLOCK)) % BLOCK
    if (padding > 0 && (await this.take(padding)) === null) throw broken()
  }

  async close(): Promise<void> {
    await this.source.return?.()
  }
}

function tarText(block: Buffer, from: number, length: number): string {
  const field = block.subarray(from, from + length)
  const end = field.indexOf(0)
  return field.toString('utf8', 0, end === -1 ? length : end)
}

function tarNumber(block: Buffer, from: number, length: number): number {
  // The top bit marks a number too large for octal, which no file here needs.
  if ((block[from]! & 0x80) !== 0) throw broken()
  const text = tarText(block, from, length).trim()
  if (text === '') return 0
  if (!/^[0-7]+$/.test(text)) throw broken()
  return Number.parseInt(text, 8)
}

function tarSumFits(block: Buffer): boolean {
  let sum = 0
  for (let at = 0; at < BLOCK; at++) sum += at >= 148 && at < 156 ? 0x20 : block[at]!
  return sum === tarNumber(block, 148, 8)
}

/** The attributes of a pax header: `<length> <name>=<value>\n`, the length counting itself. */
function paxFields(data: Buffer): Map<string, string> {
  const out = new Map<string, string>()
  let at = 0
  while (at < data.length) {
    const space = data.indexOf(0x20, at)
    const length = space === -1 ? 0 : Number(data.toString('latin1', at, space))
    if (!Number.isInteger(length) || length < 5 || at + length > data.length) throw broken()
    const line = data.toString('utf8', space + 1, at + length - 1)
    const equals = line.indexOf('=')
    if (equals < 1) throw broken()
    out.set(line.slice(0, equals), line.slice(equals + 1))
    at += length
  }
  return out
}

async function untar(archive: string, folder: Folder): Promise<void> {
  const blocks = new Blocks(through(createReadStream(archive), createGunzip()))
  try {
    let longName: string | null = null
    let longLink: string | null = null
    let pax = new Map<string, string>()
    let any = false
    for (;;) {
      const block = await blocks.take(BLOCK)
      if (block === null || block.every((byte) => byte === 0)) break
      if (!tarSumFits(block)) throw broken()
      any = true
      const type = String.fromCharCode(block[156]!)
      const ustar = tarText(block, 257, 6).startsWith('ustar')
      const prefix = ustar && block[263] === 0x30 ? tarText(block, 345, 155) : ''
      const own = tarText(block, 0, 100)
      let size = tarNumber(block, 124, 12)
      if (type === 'x' || type === 'g' || type === 'L' || type === 'K') {
        if (size > MAX_META) throw broken()
        const chunks: Buffer[] = []
        for await (const chunk of blocks.content(size)) chunks.push(Buffer.from(chunk))
        const data = Buffer.concat(chunks)
        if (type === 'x') pax = paxFields(data)
        // What `g` says holds for every entry, and none of it names one.
        else if (type === 'L') longName = data.toString('utf8').replace(/\0+$/, '')
        else if (type === 'K') longLink = data.toString('utf8').replace(/\0+$/, '')
        continue
      }
      const name = pax.get('path') ?? longName ?? (prefix === '' ? own : `${prefix}/${own}`)
      const target = pax.get('linkpath') ?? longLink ?? tarText(block, 157, 100)
      const paxSize = pax.get('size')
      if (paxSize !== undefined) {
        size = Number(paxSize)
        if (!Number.isSafeInteger(size) || size < 0) throw broken()
      }
      longName = null
      longLink = null
      pax = new Map()
      if (type === '5' || ((type === '0' || type === '\0') && name.endsWith('/'))) {
        for await (const chunk of blocks.content(size)) void chunk
        await folder.folder(name)
      } else if (type === '0' || type === '\0' || type === '7') {
        await folder.file(name, tarNumber(block, 100, 8), blocks.content(size), { size })
      } else if (type === '2') {
        folder.link(name, target)
      } else {
        // A second name of one file, a device or a pipe.
        throw bad(name)
      }
    }
    if (!any) throw broken()
  } finally {
    await blocks.close()
  }
}
