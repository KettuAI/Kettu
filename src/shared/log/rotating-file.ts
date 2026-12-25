// A log file that rotates by size: `name.log`, then `name.1.log` up to `name.<files-1>.log`.
// Writes are buffered and appended in order off the caller's thread; flushSync is for exit.

import fs from 'node:fs'
import path from 'node:path'
import { DEBUG_PORTS_FILE } from '../debug'
import {
  ensurePrivateFolder,
  ensurePrivateFolderSync,
  PRIVATE_DIR_MODE,
  PRIVATE_FILE_MODE,
  tightenFile,
} from './make-folder'

const FLUSH_DELAY_MS = 500
// A buffer this large is written at once instead of waiting for the delay.
const FLUSH_BYTES = 64 * 1024
// How long a file that failed to write waits before it tries again.
const RETRY_MS = 30_000
// What a failing file holds for its next try; later lines are dropped.
const MAX_HELD_BYTES = 1024 * 1024
// Matches rotated archives (`name.1.log`, `name.2.log`, ...) rather than active base files.
const ROTATED_LOG_RE = /\.[1-9]\d*\.log$/

// Reference-counted paths of active `RotatingFile` writers in this process so `pruneLogFolder()`
// never unlinks a log file that is currently held open.
const activeFiles = new Map<string, number>()

function pathKey(filePath: string): string {
  const resolved = path.resolve(filePath)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

function addActiveKey(key: string): void {
  activeFiles.set(key, (activeFiles.get(key) ?? 0) + 1)
}

function removeActiveKey(key: string): void {
  const count = activeFiles.get(key) ?? 0
  if (count <= 1) activeFiles.delete(key)
  else activeFiles.set(key, count - 1)
}

export interface RotatingFileOptions {
  dir: string
  name: string
  maxBytes: number
  files: number
  /** After each rotation, as when the folder may need pruning. */
  onRotate?: () => void
  /** For tests: the wait after a failed write. */
  retryMs?: number
}

export class RotatingFile {
  private handle: fs.promises.FileHandle | null = null
  private dev: number | null = null
  private ino: number | null = null
  private activeKeys: string[] = []
  private size = 0
  private pending: string[] = []
  private pendingBytes = 0
  private timer: NodeJS.Timeout | null = null
  private chain: Promise<void> = Promise.resolve()
  private closed = false
  /** While a write that failed waits to be tried again: when it may be. */
  private retryAt = 0

  constructor(private readonly options: RotatingFileOptions) {}

  get path(): string {
    return this.fileAt(0)
  }

  write(text: string, urgent = false): void {
    if (this.closed) return
    if (this.retryAt > 0 && this.pendingBytes + text.length > MAX_HELD_BYTES) return
    this.pending.push(text)
    this.pendingBytes += text.length
    if (this.retryAt > 0) return
    if (urgent || this.pendingBytes >= FLUSH_BYTES) {
      void this.flush()
    } else if (!this.timer) {
      this.timer = setTimeout(() => void this.flush(), FLUSH_DELAY_MS)
      this.timer.unref?.()
    }
  }

  flush(): Promise<void> {
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
    this.chain = this.chain.then(() => this.drain())
    return this.chain
  }

  /** Writes what is buffered before the process ends; only for exit and fatal errors. */
  flushSync(): void {
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
    if (this.pending.length === 0) return
    const data = this.take()
    try {
      let useHandle = false
      if (this.handle) {
        const current = fs.statSync(this.path, { throwIfNoEntry: false })
        useHandle =
          current !== undefined &&
          (this.ino === null ||
            this.dev === null ||
            (current.ino === this.ino && current.dev === this.dev))
      }
      if (useHandle) {
        fs.writeSync(this.handle!.fd, data)
        this.size += Buffer.byteLength(data)
      } else {
        ensurePrivateFolderSync(this.options.dir)
        if (process.platform === 'win32') {
          fs.appendFileSync(this.path, data)
        } else {
          const fd = fs.openSync(this.path, 'a', PRIVATE_FILE_MODE)
          try {
            const info = fs.fstatSync(fd)
            if ((info.mode & 0o777) !== PRIVATE_FILE_MODE) {
              const link = fs.lstatSync(this.path, { throwIfNoEntry: false })
              if (
                link &&
                !link.isSymbolicLink() &&
                link.isFile() &&
                link.dev === info.dev &&
                link.ino === info.ino
              ) {
                try {
                  fs.fchmodSync(fd, PRIVATE_FILE_MODE)
                } catch {
                  // Ignore filesystems that reject fchmod.
                }
              }
            }
            fs.writeSync(fd, data)
          } finally {
            fs.closeSync(fd)
          }
        }
      }
    } catch {
      // Nothing is left to report it to.
    }
  }

  async close(): Promise<void> {
    await this.flush()
    this.closed = true
    await this.closeHandle()
  }

  private take(): string {
    const data = this.pending.join('')
    this.pending = []
    this.pendingBytes = 0
    return data
  }

  private async drain(): Promise<void> {
    if (this.pending.length === 0 || Date.now() < this.retryAt) return
    const data = this.take()
    try {
      // On POSIX (Linux/macOS), another process or external cleanup can unlink or replace the
      // pathname while our handle stays open; reopen before writing so writes are not lost to an
      // unlinked inode.
      if (this.handle && !(await this.handleMatchesPath())) {
        await this.closeHandle(true)
      }
      if (!this.handle) await this.open()
      const bytes = Buffer.byteLength(data)
      if (this.size > 0 && this.size + bytes > this.options.maxBytes) await this.rotate()
      await this.handle!.write(data)
      this.size += bytes
      this.retryAt = 0
    } catch {
      // A folder that cannot be written, as on a full disk, pauses this file; it holds what it
      // has for the next try, and the app runs on meanwhile.
      this.pending.unshift(data)
      this.pendingBytes += data.length
      await this.closeHandle()
      const wait = this.options.retryMs ?? RETRY_MS
      this.retryAt = Date.now() + wait
      if (!this.timer && !this.closed) {
        this.timer = setTimeout(() => void this.flush(), wait)
        this.timer.unref?.()
      }
    }
  }

  private registerActive(realDir?: string | null): void {
    const candidates = [pathKey(this.path)]
    if (realDir) candidates.push(pathKey(path.join(realDir, `${this.options.name}.log`)))
    for (const key of candidates) {
      if (this.activeKeys.includes(key)) continue
      addActiveKey(key)
      this.activeKeys.push(key)
    }
  }

  private unregisterActive(): void {
    for (const key of this.activeKeys.splice(0)) removeActiveKey(key)
  }

  private async closeHandle(keepActive = false): Promise<void> {
    const handle = this.handle
    this.handle = null
    this.dev = null
    this.ino = null
    this.size = 0
    if (!keepActive) this.unregisterActive()
    await handle?.close().catch(() => undefined)
  }

  private async handleMatchesPath(): Promise<boolean> {
    if (!this.handle) return false
    const current = await fs.promises.stat(this.path).catch(() => null)
    if (!current) return false
    if (this.ino !== null && this.dev !== null) {
      return current.ino === this.ino && current.dev === this.dev
    }
    return true
  }

  private async open(): Promise<void> {
    this.registerActive()
    await ensurePrivateFolder(this.options.dir)
    const realDir = await fs.promises.realpath(this.options.dir).catch(() => null)
    this.registerActive(realDir)
    const fileMode = process.platform === 'win32' ? undefined : PRIVATE_FILE_MODE
    const handle = await fs.promises.open(this.path, 'a', fileMode)
    try {
      const info = await handle.stat()
      if (process.platform !== 'win32' && (info.mode & 0o777) !== PRIVATE_FILE_MODE) {
        const link = await fs.promises.lstat(this.path).catch(() => null)
        if (
          link &&
          !link.isSymbolicLink() &&
          link.isFile() &&
          link.dev === info.dev &&
          link.ino === info.ino
        ) {
          await handle.chmod(PRIVATE_FILE_MODE).catch(() => undefined)
        }
      }
      this.handle = handle
      this.size = info.size
      this.dev = info.ino > 0 ? info.dev : null
      this.ino = info.ino > 0 ? info.ino : null
    } catch (error) {
      await handle.close().catch(() => undefined)
      throw error
    }
  }

  private async rotate(): Promise<void> {
    await this.closeHandle(true)
    const last = this.options.files - 1
    await fs.promises.rm(this.fileAt(last), { force: true })
    for (let index = last - 1; index >= 0; index--) {
      const target = this.fileAt(index + 1)
      const moved = await fs.promises.rename(this.fileAt(index), target).then(
        () => true,
        () => false,
      )
      if (moved) await tightenFile(target)
    }
    await this.open()
    this.options.onRotate?.()
  }

  private fileAt(index: number): string {
    const suffix = index === 0 ? '' : `.${index}`
    return path.join(this.options.dir, `${this.options.name}${suffix}.log`)
  }
}

export interface PruneOptions {
  now: number
  maxAgeMs: number
  /** Files whose name starts with this prefix, the detailed records, get `verboseAgeMs`. */
  verbosePrefix: string
  verboseAgeMs: number
  maxFolderBytes: number
  /** Extra active log file paths that pruning must not unlink. */
  exclude?: ReadonlySet<string>
}

function isProtectedPath(
  file: string,
  realDir: string | null,
  name: string,
  excluded: ReadonlySet<string>,
): boolean {
  const key = pathKey(file)
  if (activeFiles.has(key) || excluded.has(key)) return true
  if (realDir) {
    const realKey = pathKey(path.join(realDir, name))
    if (activeFiles.has(realKey) || excluded.has(realKey)) return true
  }
  return false
}

/**
 * Tightens Kettu's own log directory to 0700 and its regular log files (`*.log` and
 * `debug-ports.json`) to 0600 on POSIX, without modifying parent folders or following symlinks.
 */
export async function tightenLogFolder(dir: string): Promise<void> {
  if (process.platform === 'win32') return
  const info = await fs.promises.lstat(dir).catch(() => null)
  if (!info || info.isSymbolicLink() || !info.isDirectory()) return
  if ((info.mode & 0o777) !== PRIVATE_DIR_MODE) {
    await fs.promises.chmod(dir, PRIVATE_DIR_MODE).catch(() => undefined)
  }
  const names = await fs.promises.readdir(dir).catch(() => [] as string[])
  for (const name of names) {
    if (!name.endsWith('.log') && name !== DEBUG_PORTS_FILE) continue
    await tightenFile(path.join(dir, name))
  }
}

/** Removes log files past their age, then the oldest until the folder is within its size. */
export async function pruneLogFolder(dir: string, options: PruneOptions): Promise<void> {
  let names: string[]
  try {
    names = await fs.promises.readdir(dir)
  } catch {
    return
  }
  const realDir = await fs.promises.realpath(dir).catch(() => null)
  const excluded = new Set<string>()
  if (options.exclude) {
    for (const candidate of options.exclude) {
      excluded.add(pathKey(candidate))
      const real = await fs.promises.realpath(candidate).catch(() => null)
      if (real) excluded.add(pathKey(real))
    }
  }
  let total = 0
  const files: { file: string; name: string; mtime: number; size: number; rotated: boolean }[] = []
  for (const name of names) {
    if (!name.endsWith('.log')) continue
    const file = path.join(dir, name)
    const stat = await fs.promises.stat(file).catch(() => null)
    if (!stat?.isFile()) continue
    if (isProtectedPath(file, realDir, name, excluded)) {
      total += stat.size
      continue
    }
    const maxAge = name.startsWith(options.verbosePrefix) ? options.verboseAgeMs : options.maxAgeMs
    if (options.now - stat.mtimeMs > maxAge) {
      await fs.promises.rm(file, { force: true }).catch(() => undefined)
    } else {
      total += stat.size
      files.push({
        file,
        name,
        mtime: stat.mtimeMs,
        size: stat.size,
        rotated: ROTATED_LOG_RE.test(name),
      })
    }
  }
  // Prune rotated archives (`*.1.log`, ...) before non-rotated base logs that another process may
  // still have open, oldest mtime first within each tier.
  files.sort((a, b) => {
    if (a.rotated !== b.rotated) return a.rotated ? -1 : 1
    return a.mtime - b.mtime
  })
  for (const entry of files) {
    if (total <= options.maxFolderBytes) break
    if (isProtectedPath(entry.file, realDir, entry.name, excluded)) continue
    // A file another process holds open may refuse on Windows; the next pass tries again.
    const removed = await fs.promises.rm(entry.file, { force: true }).then(
      () => true,
      () => false,
    )
    if (removed) total -= entry.size
  }
}
