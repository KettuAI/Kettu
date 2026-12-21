// Host-wide filesystem service (`fs.*`) for paired owner devices and local windows:
// browses, reads, edits, creates, renames, and deletes files anywhere on the host outside
// project roots, matching the user's trust model for paired devices.

import { createHash } from 'node:crypto'
import { constants as fsConstants, type Stats } from 'node:fs'
import {
  access,
  link,
  lstat,
  mkdir,
  open,
  readdir,
  realpath,
  rename,
  rm,
  stat,
  unlink,
  writeFile,
} from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {
  fileReadLimit,
  type DeviceFileContent,
  type FileContent,
  type FileWritten,
  type HostFsEntry,
  type HostFsListDirResult,
  type HostFsRoot,
  type HostFsRootsResult,
  type HostFsStatResult,
} from '@shared/files'
import type { MediaFile, MediaGrant } from '@shared/media'
import type { Platform } from '@shared/platform'
import { HostError, invalidParams, notFound } from './errors'
import { isAbsolutePath, pathKey } from './paths'

const LINK_RENAME_FALLBACK: ReadonlySet<string> = new Set([
  'EXDEV',
  'EPERM',
  'EACCES',
  'ENOTSUP',
  'EOPNOTSUPP',
  'EINVAL',
  'EMLINK',
  'ENOSYS',
])

class KeyLock {
  private readonly tails = new Map<string, Promise<void>>()

  async run<T>(keys: readonly string[], fn: () => Promise<T>): Promise<T> {
    const ordered = [...new Set(keys)].sort()
    return this.acquire(ordered, 0, fn)
  }

  private async acquire<T>(
    keys: readonly string[],
    index: number,
    fn: () => Promise<T>,
  ): Promise<T> {
    if (index >= keys.length) return fn()
    const key = keys[index]!
    const prev = this.tails.get(key) ?? Promise.resolve()
    let release!: () => void
    const next = new Promise<void>((resolve) => {
      release = resolve
    })
    this.tails.set(key, next)
    await prev
    try {
      return await this.acquire(keys, index + 1, fn)
    } finally {
      release()
      if (this.tails.get(key) === next) this.tails.delete(key)
    }
  }
}

const MAX_LIST_LIMIT = 5_000
const DEFAULT_LIST_LIMIT = 2_000
const BINARY_PROBE_BYTES = 8_000

export interface HostFsServiceDeps {
  platform: Platform
  media(real: string, info: Stats): Promise<MediaGrant | null>
  describeMedia(real: string, info: Stats): Promise<Omit<MediaFile, 'path'> | null>
  trash(paths: string[]): Promise<void>
  homeDir?: () => string
}

function isBinary(bytes: Uint8Array): boolean {
  const end = Math.min(bytes.length, BINARY_PROBE_BYTES)
  for (let i = 0; i < end; i++) {
    if (bytes[i] === 0) return true
  }
  return false
}

const utf8Fatal = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
const utf8Lossy = new TextDecoder('utf-8', { fatal: false, ignoreBOM: true })

function decodeUtf8(bytes: Uint8Array): { text: string; editable: boolean } {
  try {
    return { text: utf8Fatal.decode(bytes), editable: true }
  } catch {
    return { text: utf8Lossy.decode(bytes), editable: false }
  }
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

function expandHome(
  raw: string,
  home: string,
  sep: '/' | '\\',
  platformPaths: path.PlatformPath,
): string {
  if (raw === '~') return home
  if (raw.startsWith('~/') || raw.startsWith('~\\')) {
    return platformPaths.join(home, raw.slice(2).replace(/[\\/]+/g, sep))
  }
  return raw
}

async function checkAccess(target: string, mode: number): Promise<boolean> {
  try {
    await access(target, mode)
    return true
  } catch {
    return false
  }
}

function toHostError(error: unknown, targetPath: string): HostError {
  if (error instanceof HostError) return error
  const code = (error as NodeJS.ErrnoException | undefined)?.code
  if (code === 'ENOENT' || code === 'ENOTDIR') {
    return notFound(`Path does not exist: ${targetPath}`)
  }
  if (code === 'EACCES' || code === 'EPERM') {
    return new HostError('forbidden', `Permission denied: ${targetPath}`)
  }
  if (code === 'EEXIST') {
    return new HostError('conflict', `Path already exists: ${targetPath}`)
  }
  if (code === 'EISDIR') {
    return new HostError('invalid_params', `Path is a directory: ${targetPath}`, {
      reason: 'is_directory',
    })
  }
  return new HostError(
    'internal',
    error instanceof Error ? error.message : `Filesystem error for ${targetPath}`,
  )
}

export class HostFsService {
  private readonly paths: path.PlatformPath
  private readonly sep: '/' | '\\'
  private readonly homeDir: () => string
  private readonly locks = new KeyLock()

  constructor(private readonly deps: HostFsServiceDeps) {
    this.paths = deps.platform === 'win32' ? path.win32 : path.posix
    this.sep = deps.platform === 'win32' ? '\\' : '/'
    this.homeDir = deps.homeDir ?? (() => os.homedir())
  }

  private lockKey(fullPath: string): string {
    const key = pathKey(fullPath, this.deps.platform)
    return this.deps.platform === 'darwin' ? key.toLowerCase() : key
  }

  private async entryLockKey(target: string): Promise<string> {
    const parent = this.paths.dirname(target)
    const name = this.paths.basename(target)
    const realParent = await realpath(parent).catch(() => parent)
    const full = name ? this.paths.join(realParent, name) : realParent
    return this.lockKey(full)
  }

  private async writeLockKey(target: string): Promise<string> {
    const real = await realpath(target).catch(() => null)
    return real !== null ? this.lockKey(real) : this.entryLockKey(target)
  }

  private resolveTarget(rawPath: string): string {
    if (!rawPath || rawPath.trim().length === 0 || rawPath.includes('\0')) {
      throw invalidParams('Path must be a non-empty string without NUL bytes')
    }
    const expanded = expandHome(rawPath, this.homeDir(), this.sep, this.paths)
    if (!isAbsolutePath(expanded, this.deps.platform)) {
      throw invalidParams(`Path must be absolute: ${rawPath}`)
    }
    return this.paths.normalize(expanded)
  }

  async roots(): Promise<HostFsRootsResult> {
    const home = this.homeDir()
    const candidates: Array<{ label: string; path: string; kind: HostFsRoot['kind'] }> = [
      { label: 'Home', path: home, kind: 'home' },
      { label: 'Desktop', path: this.paths.join(home, 'Desktop'), kind: 'desktop' },
      { label: 'Downloads', path: this.paths.join(home, 'Downloads'), kind: 'downloads' },
      { label: 'Documents', path: this.paths.join(home, 'Documents'), kind: 'documents' },
    ]
    const roots: HostFsRoot[] = []
    for (const item of candidates) {
      const info = await stat(item.path).catch(() => null)
      if (info?.isDirectory()) {
        roots.push(item)
      }
    }
    if (this.deps.platform === 'win32') {
      for (let code = 65; code <= 90; code++) {
        const drive = `${String.fromCharCode(code)}:\\`
        const info = await stat(drive).catch(() => null)
        if (info?.isDirectory()) {
          roots.push({ label: `${String.fromCharCode(code)}:`, path: drive, kind: 'drive' })
        }
      }
    } else {
      roots.push({ label: '/', path: '/', kind: 'root' })
    }
    return { home, sep: this.sep, roots }
  }

  private async buildEntry(fullPath: string, name: string): Promise<HostFsEntry | null> {
    const linkInfo = await lstat(fullPath).catch(() => null)
    if (!linkInfo) return null
    let kind: HostFsEntry['kind'] = 'file'
    let targetKind: HostFsEntry['targetKind']
    let size = linkInfo.size
    let mtimeMs = linkInfo.mtimeMs

    if (linkInfo.isSymbolicLink()) {
      kind = 'symlink'
      const targetInfo = await stat(fullPath).catch(() => null)
      if (!targetInfo) {
        targetKind = 'broken'
      } else if (targetInfo.isDirectory()) {
        targetKind = 'dir'
        size = targetInfo.size
        mtimeMs = targetInfo.mtimeMs
      } else {
        targetKind = 'file'
        size = targetInfo.size
        mtimeMs = targetInfo.mtimeMs
      }
    } else if (linkInfo.isDirectory()) {
      kind = 'dir'
    }

    const [readable, writable] = await Promise.all([
      checkAccess(fullPath, fsConstants.R_OK),
      checkAccess(fullPath, fsConstants.W_OK),
    ])

    return {
      name,
      path: fullPath,
      kind,
      ...(targetKind !== undefined ? { targetKind } : {}),
      size,
      mtimeMs,
      hidden: name.startsWith('.'),
      readable,
      writable,
    }
  }

  async listDir(params: {
    path: string
    includeHidden?: boolean
    limit?: number
  }): Promise<HostFsListDirResult> {
    const target = this.resolveTarget(params.path)
    const includeHidden = params.includeHidden ?? false
    const limit = Math.max(1, Math.min(MAX_LIST_LIMIT, params.limit ?? DEFAULT_LIST_LIMIT))

    let info: Stats
    try {
      info = await stat(target)
    } catch (error) {
      throw toHostError(error, target)
    }
    if (!info.isDirectory()) {
      throw invalidParams(`Path is not a directory: ${target}`)
    }

    let names: string[]
    try {
      names = await readdir(target)
    } catch (error) {
      throw toHostError(error, target)
    }

    const filtered = includeHidden ? names : names.filter((name) => !name.startsWith('.'))
    const entries: HostFsEntry[] = []
    for (const name of filtered) {
      const entry = await this.buildEntry(this.paths.join(target, name), name)
      if (entry) entries.push(entry)
    }

    entries.sort((a, b) => {
      const aDir = a.kind === 'dir' || a.targetKind === 'dir'
      const bDir = b.kind === 'dir' || b.targetKind === 'dir'
      if (aDir !== bDir) return aDir ? -1 : 1
      return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' })
    })

    const truncated = entries.length > limit
    const sliced = truncated ? entries.slice(0, limit) : entries
    const parentCandidate = this.paths.dirname(target)
    const parent = parentCandidate !== target ? parentCandidate : null

    return {
      path: target,
      parent,
      entries: sliced,
      truncated,
    }
  }

  async stat(rawPath: string): Promise<HostFsStatResult> {
    const target = this.resolveTarget(rawPath)
    const name = this.paths.basename(target) || target
    const entry = await this.buildEntry(target, name)
    if (!entry) throw notFound(`Path does not exist: ${target}`)
    let mimeType: string | undefined
    let isText: boolean | undefined
    if (entry.kind === 'file' || entry.targetKind === 'file') {
      const realInfo = await stat(target).catch(() => null)
      if (realInfo?.isFile()) {
        const media = await this.deps.describeMedia(target, realInfo).catch(() => null)
        if (media) {
          mimeType = media.mimeType
          isText = false
        } else {
          const probe = await this.readPrefix(target, BINARY_PROBE_BYTES).catch(() => null)
          if (probe !== null) isText = !isBinary(probe)
        }
      }
    }
    return {
      ...entry,
      ...(mimeType !== undefined ? { mimeType } : {}),
      ...(isText !== undefined ? { isText } : {}),
    }
  }

  private async readPrefix(target: string, maxBytes: number): Promise<Uint8Array> {
    const handle = await open(target, 'r')
    try {
      const buf = Buffer.allocUnsafe(maxBytes)
      const { bytesRead } = await handle.read(buf, 0, maxBytes, 0)
      return buf.subarray(0, bytesRead)
    } finally {
      await handle.close()
    }
  }

  private async readBounded(target: string, size: number): Promise<Uint8Array> {
    const handle = await open(target, 'r')
    try {
      const buf = Buffer.allocUnsafe(size)
      let filled = 0
      while (filled < size) {
        const { bytesRead } = await handle.read(buf, filled, size - filled, filled)
        if (bytesRead === 0) break
        filled += bytesRead
      }
      return buf.subarray(0, filled)
    } finally {
      await handle.close()
    }
  }

  async read(
    rawPath: string,
    asText = false,
    forDevice = false,
  ): Promise<FileContent | DeviceFileContent> {
    const target = this.resolveTarget(rawPath)
    let info: Stats
    try {
      info = await stat(target)
    } catch (error) {
      throw toHostError(error, target)
    }
    if (info.isDirectory()) {
      throw new HostError('invalid_params', `Path is a directory: ${target}`, {
        reason: 'is_directory',
      })
    }
    if (!info.isFile()) {
      throw invalidParams(`Not a regular file: ${target}`)
    }

    if (!asText) {
      if (forDevice) {
        const media = await this.deps.describeMedia(target, info)
        if (media) return { kind: 'media', path: target, media }
      } else {
        const grant = await this.deps.media(target, info)
        if (grant) return { kind: 'media', path: target, grant }
      }
    }

    const limit = fileReadLimit(target)
    if (info.size > limit) {
      return { kind: 'too-large', path: target, size: info.size, limit }
    }
    const bytes = await this.readBounded(target, info.size)
    if (isBinary(bytes)) {
      return { kind: 'binary', path: target, size: info.size }
    }
    return {
      kind: 'text',
      path: target,
      size: bytes.length,
      ...decodeUtf8(bytes),
      version: sha256Hex(bytes),
    }
  }

  async write(rawPath: string, text: string, expectedVersion: string | null): Promise<FileWritten> {
    const target = this.resolveTarget(rawPath)
    const limit = fileReadLimit(target)
    const bytes = Buffer.from(text, 'utf8')
    if (bytes.length > limit) {
      throw invalidParams(`Text exceeds ${limit} byte write limit`)
    }
    const key = await this.writeLockKey(target)
    return this.locks.run([key], async () => {
      let info: Stats | null
      try {
        info = await stat(target)
      } catch (error) {
        const code = (error as NodeJS.ErrnoException | undefined)?.code
        if (code === 'ENOENT' || code === 'ENOTDIR') {
          info = null
        } else {
          throw toHostError(error, target)
        }
      }
      if (info?.isDirectory()) {
        throw invalidParams(`Path is a directory: ${target}`)
      }
      if (expectedVersion !== null) {
        if (info === null) {
          throw notFound(`Path does not exist: ${target}`)
        }
        if (!info.isFile()) {
          throw invalidParams(`Not a regular file: ${target}`)
        }
        const current = info.size > limit ? null : await this.readBounded(target, info.size)
        if (current === null || sha256Hex(current) !== expectedVersion) {
          throw new HostError('conflict', `File changed since read: ${target}`)
        }
      }
      try {
        await writeFile(target, bytes)
      } catch (error) {
        throw toHostError(error, target)
      }
      return { version: sha256Hex(bytes), size: bytes.length }
    })
  }

  async mkdir(rawPath: string): Promise<void> {
    const target = this.resolveTarget(rawPath)
    try {
      await mkdir(target, { recursive: true })
    } catch (error) {
      throw toHostError(error, target)
    }
  }

  async rename(fromRaw: string, toRaw: string): Promise<void> {
    const from = this.resolveTarget(fromRaw)
    const to = this.resolveTarget(toRaw)
    if (from === to) return
    const [fromKey, toKey] = await Promise.all([this.entryLockKey(from), this.entryLockKey(to)])
    await this.locks.run([fromKey, toKey], async () => {
      let info: Stats
      try {
        info = await lstat(from)
      } catch (error) {
        throw toHostError(error, from)
      }

      const fromName = this.paths.basename(from)
      const toName = this.paths.basename(to)
      let fromParent: string
      try {
        fromParent = await realpath(this.paths.dirname(from))
      } catch (error) {
        throw toHostError(error, from)
      }
      let toParent: string
      try {
        toParent = await realpath(this.paths.dirname(to))
      } catch (error) {
        throw toHostError(error, to)
      }
      const sameParent =
        pathKey(fromParent, this.deps.platform) === pathKey(toParent, this.deps.platform)
      if (sameParent && fromName === toName) return

      let there: Stats | null
      try {
        there = await lstat(to)
      } catch (error) {
        const code = (error as NodeJS.ErrnoException | undefined)?.code
        if (code === 'ENOENT' || code === 'ENOTDIR') there = null
        else throw toHostError(error, to)
      }

      // Allow case-only rename of the same directory entry on case-insensitive filesystems,
      // while rejecting any distinct existing file, directory, symlink, or hard-link alias.
      const caseOnlySelf =
        there !== null &&
        sameParent &&
        fromName.toLowerCase() === toName.toLowerCase() &&
        (info.ino !== 0
          ? there.ino === info.ino && there.dev === info.dev
          : this.deps.platform === 'win32')

      if (there !== null && !caseOnlySelf) {
        throw new HostError('conflict', `Path already exists: ${to}`)
      }

      // Prefer atomic non-overwriting link+unlink for regular files to avoid TOCTOU replacement.
      if (!caseOnlySelf && info.isFile() && !info.isSymbolicLink()) {
        try {
          await link(from, to)
        } catch (error) {
          const code = (error as NodeJS.ErrnoException | undefined)?.code ?? ''
          if (code === 'EEXIST') throw toHostError(error, to)
          if (!LINK_RENAME_FALLBACK.has(code)) throw toHostError(error, to)
          try {
            await rename(from, to)
          } catch (renameError) {
            throw toHostError(renameError, to)
          }
          return
        }
        try {
          await unlink(from)
        } catch (error) {
          await unlink(to).catch(() => {})
          throw toHostError(error, from)
        }
        return
      }

      try {
        await rename(from, to)
      } catch (error) {
        throw toHostError(error, to)
      }
    })
  }

  async delete(rawPaths: readonly string[], permanently = false): Promise<void> {
    if (rawPaths.length === 0) return
    const targets = rawPaths.map((p) => this.resolveTarget(p))
    if (!permanently) {
      await this.deps.trash(targets)
      return
    }
    for (const target of targets) {
      try {
        await rm(target, { recursive: true, force: true })
      } catch (error) {
        throw toHostError(error, target)
      }
    }
  }
}
