// Managed temporary staging directories for publishing GitHub repository snapshots and `.zip`
// archives. Enforces strict path confinement, symlink rejection, size/file limits, TTL expiry,
// and safe disposal so `discardPublishStaging` can never touch paths outside staging.

import { randomUUID } from 'node:crypto'
import { lstat, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { isReadmeFile, LISTING_FILE } from '@shared/listing-manifest'
import { COMPONENTS_DIR } from '@shared/theme-components/files'
import { THEME_PACKAGE_MAX_BYTES, THEME_PACKAGE_MAX_FILES } from '@shared/themes'
import { HostError } from '../errors'
import { safePackagePath } from '../plugins/package'
import type { GithubItem } from './github-fields'
import { readSafeZipFiles } from './inspect'
import { folderFiles, type FolderLimits, type Tarball } from './tarball'

const DEFAULT_TTL_MS = 30 * 60 * 1000
const DEFAULT_LIMITS: FolderLimits = {
  files: THEME_PACKAGE_MAX_FILES,
  bytes: THEME_PACKAGE_MAX_BYTES,
}

interface StagedEntry {
  dir: string
  /** What the repository its files came from says of them. */
  github?: GithubItem
  createdAt: number
  expiresAt: number
}

export interface PublishStagingOptions {
  baseDir?: string
  ttlMs?: number
  now?: () => number
}

export interface StagedFile {
  path: string
  data: Buffer
  mode?: number
}

function inside(root: string, candidate: string): boolean {
  const resolvedRoot = path.resolve(root)
  const resolvedCandidate = path.resolve(candidate)
  return (
    resolvedCandidate === resolvedRoot || resolvedCandidate.startsWith(`${resolvedRoot}${path.sep}`)
  )
}

export class PublishStaging {
  private readonly baseDir: string
  private readonly ttlMs: number
  private readonly now: () => number
  private readonly entries = new Map<string, StagedEntry>()

  constructor(options: PublishStagingOptions = {}) {
    this.baseDir = path.resolve(options.baseDir ?? path.join(os.tmpdir(), 'kettu-publish-staging'))
    this.ttlMs = options.ttlMs ?? DEFAULT_TTL_MS
    this.now = options.now ?? (() => Date.now())
  }

  /** Whether `targetPath` lies inside a currently tracked managed staging directory. */
  isStagedPath(targetPath: string): boolean {
    return this.findEntry(targetPath) !== null
  }

  /** What the repository a staged folder came from says of it; null for any other. */
  githubOf(targetPath: string): GithubItem | null {
    return this.findEntry(targetPath)?.github ?? null
  }

  /** Keeps what a repository says of a staged folder for as long as the folder is. */
  keepGithub(targetPath: string, item: GithubItem): void {
    const entry = this.findEntry(targetPath)
    if (entry) entry.github = item
  }

  private findEntry(targetPath: string): StagedEntry | null {
    const resolved = path.resolve(targetPath)
    if (!inside(this.baseDir, resolved) || resolved === this.baseDir) return null
    for (const entry of this.entries.values()) {
      if (inside(entry.dir, resolved)) return entry
    }
    return null
  }

  /** Creates a new unique staging directory and sweeps expired ones. */
  private async allocate(): Promise<string> {
    await this.sweepExpired()
    const dir = path.join(this.baseDir, randomUUID())
    await mkdir(dir, { recursive: true, mode: 0o700 })
    const createdAt = this.now()
    this.entries.set(dir, { dir, createdAt, expiresAt: createdAt + this.ttlMs })
    return dir
  }

  /** Writes validated relative files strictly inside a fresh staging directory. */
  private async writeFiles(files: readonly StagedFile[]): Promise<string> {
    const dir = await this.allocate()
    try {
      for (const file of files) {
        if (!safePackagePath(file.path)) {
          throw new HostError('invalid_params', `Unsafe package file path: ${file.path}`)
        }
        const dest = path.resolve(dir, ...file.path.split('/'))
        if (!dest.startsWith(`${dir}${path.sep}`)) {
          throw new HostError('invalid_params', `Path escapes staging root: ${file.path}`)
        }
        await mkdir(path.dirname(dest), { recursive: true })
        await writeFile(
          dest,
          file.data,
          file.mode === undefined ? undefined : { mode: file.mode & 0o777 },
        )
      }
      return dir
    } catch (error) {
      await this.discard(dir)
      throw error
    }
  }

  /** Writes validated relative package files into a fresh managed staging directory. */
  async stageFiles(files: readonly StagedFile[]): Promise<string> {
    return this.writeFiles(files)
  }

  /** Extracts one folder of a GitHub tarball into managed staging, rejecting symlinks and traversal. */
  async stageTarballFolder(
    tarball: Tarball,
    subpath: string,
    limits: FolderLimits = DEFAULT_LIMITS,
    options?: { themeOnly?: boolean },
  ): Promise<string> {
    const normalized = subpath.replace(/^\/+|\/+$/g, '')
    if (normalized !== '' && !safePackagePath(normalized)) {
      throw new HostError('invalid_params', `Unsafe repository subpath: ${subpath}`)
    }
    const extracted = folderFiles(tarball, normalized, limits)
    const filtered = options?.themeOnly
      ? extracted.filter(
          (file) =>
            file.path === 'theme.json' ||
            file.path === 'theme.css' ||
            file.path.startsWith('assets/') ||
            file.path.startsWith(COMPONENTS_DIR) ||
            file.path === LISTING_FILE ||
            isReadmeFile(file.path),
        )
      : extracted
    return this.writeFiles(filtered.map((file) => ({ path: file.path, data: file.data })))
  }

  /** Stages a single file (e.g. a standalone GitHub workflow YAML or single-file JSON theme). */
  async stageSingleFile(fileName: string, data: Buffer): Promise<string> {
    if (!safePackagePath(fileName) || fileName.includes('/')) {
      throw new HostError('invalid_params', `Unsafe staged file name: ${fileName}`)
    }
    if (data.byteLength > THEME_PACKAGE_MAX_BYTES) {
      throw new HostError('invalid_params', 'File exceeds the 25 MB limit.')
    }
    return this.writeFiles([{ path: fileName, data }])
  }

  /** Safely unpacks a `.zip` archive buffer into managed staging. */
  async stageZipBuffer(
    data: Buffer,
    limits: { maxBytes?: number; maxFiles?: number } = {},
  ): Promise<string> {
    const files = await readSafeZipFiles(data, {
      maxBytes: limits.maxBytes ?? THEME_PACKAGE_MAX_BYTES,
      maxFiles: limits.maxFiles ?? THEME_PACKAGE_MAX_FILES,
    })
    return this.writeFiles(files)
  }

  /** Safely unpacks a local `.zip` file on disk into managed staging (rejecting symlinks). */
  async stageLocalZipFile(
    filePath: string,
    limits: { maxBytes?: number; maxFiles?: number } = {},
  ): Promise<string> {
    let info
    try {
      info = await lstat(filePath)
    } catch {
      throw new HostError('not_found', `Archive not found: ${filePath}`)
    }
    if (info.isSymbolicLink() || !info.isFile()) {
      throw new HostError('invalid_params', 'Select a regular .zip archive file.')
    }
    const maxBytes = limits.maxBytes ?? THEME_PACKAGE_MAX_BYTES
    if (info.size > maxBytes) {
      throw new HostError(
        'invalid_params',
        `Archive exceeds the ${Math.round(maxBytes / (1024 * 1024))} MB limit.`,
      )
    }
    return this.stageZipBuffer(await readFile(filePath), limits)
  }

  /** Deletes the managed staging root containing `targetPath`. Ignores any non-staging path. */
  async discard(targetPath: string): Promise<boolean> {
    const entry = this.findEntry(targetPath)
    if (!entry) return false
    this.entries.delete(entry.dir)
    await rm(entry.dir, { recursive: true, force: true }).catch(() => {})
    return true
  }

  /** Removes any expired staging directories. */
  async sweepExpired(): Promise<void> {
    const now = this.now()
    const expired: StagedEntry[] = []
    for (const entry of this.entries.values()) {
      if (entry.expiresAt <= now) expired.push(entry)
    }
    for (const entry of expired) {
      this.entries.delete(entry.dir)
      await rm(entry.dir, { recursive: true, force: true }).catch(() => {})
    }
  }

  /** Removes every tracked staging directory (called on host shutdown). */
  async disposeAll(): Promise<void> {
    const all = [...this.entries.values()]
    this.entries.clear()
    await Promise.all(
      all.map((entry) => rm(entry.dir, { recursive: true, force: true }).catch(() => {})),
    )
  }
}
