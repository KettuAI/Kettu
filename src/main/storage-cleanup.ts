// Lossless host storage scanner and safe cleaner shared by Electron main and headless daemon.
// Never imports Electron so it stays reusable across runtimes and directly unit-testable.
// Security and data-safety invariants:
// 1. threads.db (and its WAL/SHM journals) is strictly read-only and never modified or deleted.
// 2. Every filesystem walk and deletion checks lstat() and canonical root containment; symlinks
//    are never followed and out-of-tree targets are never read, counted, or removed.
// 3. Stale update cleanup never removes an active download or a staged installer newer than the
//    currently running version.

import type { Stats } from 'node:fs'
import { lstat, readdir, readFile, realpath, rmdir, unlink } from 'node:fs/promises'
import path from 'node:path'
import type { Platform } from '@shared/platform'
import {
  CLEANABLE_STORAGE_CATEGORIES,
  parseArchivedBotWorkRetentionDays,
  parseCleanableCategories,
  type ArchivedBotWorkPruneOptions,
  type ArchivedBotWorkPruneResult,
  type ArchivedBotWorkPruneSummary,
  type CleanableStorageCategoryId,
  type StorageCategoryStats,
  type StorageCleanItemResult,
  type StorageCleanResult,
  type StorageScanResult,
} from '@shared/storage-cleanup'
import type { AdminStorage } from './host-admin'
import type { Logger } from './log'
import { RELEASE_NOTES_CACHE_FILE } from './release-notes-cache'
import { RELEASE_HIGHLIGHT_CACHE_DIR } from './release-notes-highlight'
import { updaterCacheDir as defaultUpdaterCacheDir } from './update-cache'
import { compareVersions } from './update-state'

/** Must match INDEX_FORMAT in src/agent-host/search/index.ts. */
export const SEARCH_INDEX_FORMAT = 4

const THREADS_DB_FILES = ['threads.db', 'threads.db-wal', 'threads.db-shm'] as const

const CHROMIUM_CACHE_DIRS = [
  'Cache',
  'Code Cache',
  'GPUCache',
  'DawnGraphiteCache',
  'DawnWebGPUCache',
  'GrShaderCache',
  'GraphiteDawnCache',
  'ShaderCache',
] as const

// Matches RotatingFile historical archives (e.g. main.1.log, agent-host.2.log, verbose-claude.1.log).
// Active files (main.log, agent-host.log, daemon.log, service-output.log) never match.
const ROTATED_LOG_RE = /^.+\.[1-9]\d*\.log(?:\.gz)?$/

// Matches search-1.db, search-2.db-wal, search-3.db-shm, etc.
const SEARCH_INDEX_FILE_RE = /^search-([1-9]\d*)\.db(?:-wal|-shm)?$/

// Matches versioned desktop update packages (aligned with src/main/update-cache.ts).
const VERSION_IN_FILENAME_RE = /Kettu-(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)-/
const UPDATE_INSTALLER_EXT_RE = /\.(?:dmg|zip|exe|AppImage|nupkg|blockmap)$/i
const PARTIAL_EXT_RE = /\.(?:part|tmp)$/i

const DAEMON_TEMP_PREFIXES = ['kettu-daemon-stage-', 'kettu-daemon-update-'] as const
const DEFAULT_DAEMON_STALE_AGE_MS = 60 * 60 * 1000
const MAX_WALK_DEPTH = 16

export interface StorageCleanupFs {
  lstat: (target: string) => Promise<Stats>
  readdir: (target: string) => Promise<string[]>
  readFile: (target: string, encoding: 'utf8') => Promise<string>
  realpath: (target: string) => Promise<string>
  rmdir: (target: string) => Promise<void>
  unlink: (target: string) => Promise<void>
}

export interface StorageCleanupOptions {
  userDataPath: string
  /** Returns the active process logs folder, or null if unavailable. */
  logsDir: () => string | null
  platform: Platform
  currentVersion: string
  /** Desktop electron-updater cache directory; pass null on headless daemon. */
  updaterCacheDir?: string | null
  /** Desktop macOS Link-mode DMG download folder (<userData>/updates); null when unused. */
  dmgFolder?: string | null
  /** Daemon temp root holding kettu-daemon-stage-* / kettu-daemon-update-* directories. */
  daemonTmpDir?: string | null
  /** Daemon installed versions folder holding leftover .install.* directories. */
  daemonVersionsDir?: string | null
  /** Age threshold before daemon temp update directories are considered stale. */
  daemonStaleAgeMs?: number
  /** True while an update is actively downloading, staged for install, or restarting. */
  isUpdateBusy?: () => boolean
  /** Clears live Electron HTTP/runtime caches before cleaning residual cache files. */
  clearRuntimeCaches?: () => Promise<void>
  /** Coordinates online search.db rebuild through agent-host's thread workers. */
  rebuildSearchIndex?: () => Promise<void>
  /** Coordinates safe retention pruning of expired archived `bot_work` sessions via agent-host. */
  pruneArchivedBotWork?: (
    options?: ArchivedBotWorkPruneOptions,
  ) => Promise<ArchivedBotWorkPruneSummary>
  /** Offline-only fallback for standalone tests when no live thread worker holds search.db. */
  allowOfflineSearchDelete?: boolean
  /** Overrides node:fs/promises calls for tests that inject filesystem errors or races. */
  fs?: Partial<StorageCleanupFs>
  now?: () => number
  log?: Logger
}

type LstatOutcome =
  | { kind: 'ok'; stats: Stats }
  | { kind: 'missing' }
  | { kind: 'error'; code: string | null; message: string }

type RealpathOutcome =
  | { kind: 'ok'; path: string }
  | { kind: 'missing' }
  | { kind: 'error'; code: string | null; message: string }

type ResolveDirOutcome =
  | { kind: 'ok'; path: string }
  | { kind: 'missing' }
  | { kind: 'unsafe'; reason: string }
  | { kind: 'error'; reason: string }

type RemoveFileOutcome =
  { kind: 'removed' } | { kind: 'missing' } | { kind: 'failed'; reason: string }

interface RemovalFailures {
  count: number
  reasons: Set<string>
}

interface CleanDirOutcome {
  removedFiles: number
  skippedEntries: boolean
  failures: RemovalFailures
}

function fsErrorCode(error: unknown): string | null {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const code = (error as NodeJS.ErrnoException).code
    if (typeof code === 'string' && code.length > 0) return code
  }
  return null
}

function formatError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function createRemovalFailures(): RemovalFailures {
  return { count: 0, reasons: new Set() }
}

function recordRemovalFailure(failures: RemovalFailures, reason: string, count = 1): void {
  if (count <= 0) return
  failures.count += count
  if (reason) failures.reasons.add(reason)
}

function mergeRemovalFailures(target: RemovalFailures, source: RemovalFailures): void {
  target.count += source.count
  for (const reason of source.reasons) target.reasons.add(reason)
}

function formatRemovalFailureMessage(failures: RemovalFailures): string {
  const unit = failures.count === 1 ? 'entry' : 'entries'
  const base = `${failures.count} ${unit} could not be removed`
  if (failures.reasons.size === 0) return base
  const reasons = [...failures.reasons].slice(0, 3).join(', ')
  return `${base} (${reasons})`
}

function buildCleanItemResult(
  id: CleanableStorageCategoryId,
  beforeBytes: number,
  afterBytes: number,
  removedFiles: number,
  failures: RemovalFailures,
  fatalError?: string,
): StorageCleanItemResult {
  const parts: string[] = []
  if (fatalError) parts.push(fatalError)
  if (failures.count > 0) parts.push(formatRemovalFailureMessage(failures))
  return {
    id,
    beforeBytes,
    afterBytes,
    freedBytes: Math.max(0, beforeBytes - afterBytes),
    removedFiles,
    ...(failures.count > 0 ? { failedEntries: failures.count } : {}),
    ok: parts.length === 0,
    ...(parts.length > 0 ? { error: parts.join('; ') } : {}),
  }
}

async function lstatOutcome(target: string, fsOps: StorageCleanupFs): Promise<LstatOutcome> {
  try {
    return { kind: 'ok', stats: await fsOps.lstat(target) }
  } catch (error) {
    if (fsErrorCode(error) === 'ENOENT') return { kind: 'missing' }
    return { kind: 'error', code: fsErrorCode(error), message: formatError(error) }
  }
}

async function realpathOutcome(target: string, fsOps: StorageCleanupFs): Promise<RealpathOutcome> {
  try {
    return { kind: 'ok', path: await fsOps.realpath(target) }
  } catch (error) {
    if (fsErrorCode(error) === 'ENOENT') return { kind: 'missing' }
    return { kind: 'error', code: fsErrorCode(error), message: formatError(error) }
  }
}

async function safeLstat(target: string, fsOps: StorageCleanupFs): Promise<Stats | null> {
  const result = await lstatOutcome(target, fsOps)
  return result.kind === 'ok' ? result.stats : null
}

async function readDirEntries(
  dir: string,
  fsOps: StorageCleanupFs,
  failures?: RemovalFailures,
): Promise<string[]> {
  try {
    return await fsOps.readdir(dir)
  } catch (error) {
    if (fsErrorCode(error) !== 'ENOENT' && failures) {
      recordRemovalFailure(failures, fsErrorCode(error) ?? formatError(error))
    }
    return []
  }
}

function normalizeForCompare(p: string, platform: Platform): string {
  const resolved = path.resolve(p)
  return platform === 'win32' ? resolved.toLowerCase() : resolved
}

/** True when `candidate` equals or lies strictly inside `root` after canonical normalization. */
function isWithinCanonicalRoot(
  candidate: string,
  canonicalRoot: string,
  platform: Platform,
  allowSame = false,
): boolean {
  const root = normalizeForCompare(canonicalRoot, platform)
  const target = normalizeForCompare(candidate, platform)
  const rel = path.relative(root, target)
  if (rel === '') return allowSame
  return rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)
}

/**
 * Resolves a configured root directory, distinguishing missing (`ENOENT`), unsafe non-directory
 * or symlink roots, and filesystem access errors.
 */
async function resolveSafeRootDirOutcome(
  rootDir: string,
  fsOps: StorageCleanupFs,
): Promise<ResolveDirOutcome> {
  const st = await lstatOutcome(rootDir, fsOps)
  if (st.kind === 'missing') return { kind: 'missing' }
  if (st.kind === 'error') return { kind: 'error', reason: st.code ?? st.message }
  if (st.stats.isSymbolicLink()) return { kind: 'unsafe', reason: 'symlink' }
  if (!st.stats.isDirectory()) return { kind: 'unsafe', reason: 'not a directory' }
  const real = await realpathOutcome(rootDir, fsOps)
  if (real.kind === 'missing') return { kind: 'missing' }
  if (real.kind === 'error') return { kind: 'error', reason: real.code ?? real.message }
  return { kind: 'ok', path: real.path }
}

async function resolveSafeRootDir(
  rootDir: string,
  fsOps: StorageCleanupFs,
  failures?: RemovalFailures,
): Promise<string | null> {
  const outcome = await resolveSafeRootDirOutcome(rootDir, fsOps)
  if (outcome.kind === 'error' && failures) {
    recordRemovalFailure(failures, outcome.reason)
  }
  return outcome.kind === 'ok' ? outcome.path : null
}

/**
 * Verifies a direct or nested directory is a real non-symlink directory contained within
 * `canonicalRoot`, distinguishing concurrent `ENOENT` from unsafe paths and access errors.
 */
async function resolveSafeSubdirOutcome(
  dir: string,
  canonicalRoot: string,
  platform: Platform,
  allowSame: boolean,
  fsOps: StorageCleanupFs,
): Promise<ResolveDirOutcome> {
  const st = await lstatOutcome(dir, fsOps)
  if (st.kind === 'missing') return { kind: 'missing' }
  if (st.kind === 'error') return { kind: 'error', reason: st.code ?? st.message }
  if (st.stats.isSymbolicLink()) return { kind: 'unsafe', reason: 'symlink' }
  if (!st.stats.isDirectory()) return { kind: 'unsafe', reason: 'not a directory' }
  const real = await realpathOutcome(dir, fsOps)
  if (real.kind === 'missing') return { kind: 'missing' }
  if (real.kind === 'error') return { kind: 'error', reason: real.code ?? real.message }
  if (!isWithinCanonicalRoot(real.path, canonicalRoot, platform, allowSame)) {
    return { kind: 'unsafe', reason: 'outside root' }
  }
  return { kind: 'ok', path: real.path }
}

async function resolveSafeSubdir(
  dir: string,
  canonicalRoot: string,
  platform: Platform,
  fsOps: StorageCleanupFs,
  allowSame = false,
  failures?: RemovalFailures,
): Promise<string | null> {
  const outcome = await resolveSafeSubdirOutcome(dir, canonicalRoot, platform, allowSame, fsOps)
  if (outcome.kind === 'error' && failures) {
    recordRemovalFailure(failures, outcome.reason)
  }
  return outcome.kind === 'ok' ? outcome.path : null
}

interface MeasureTotals {
  bytes: number
  fileCount: number
}

/** Recursively sums regular non-symlink files inside `dir`, never crossing symlink boundaries. */
async function measureSafeDir(
  dir: string,
  canonicalRoot: string,
  platform: Platform,
  fsOps: StorageCleanupFs,
  depth = 0,
): Promise<MeasureTotals> {
  if (depth > MAX_WALK_DEPTH) return { bytes: 0, fileCount: 0 }
  const safeDir = await resolveSafeSubdir(dir, canonicalRoot, platform, fsOps, true)
  if (!safeDir) return { bytes: 0, fileCount: 0 }
  const entries = await readDirEntries(safeDir, fsOps)
  let bytes = 0
  let fileCount = 0
  for (const name of entries) {
    const full = path.join(safeDir, name)
    const st = await safeLstat(full, fsOps)
    if (!st || st.isSymbolicLink()) continue
    if (st.isDirectory()) {
      const sub = await measureSafeDir(full, canonicalRoot, platform, fsOps, depth + 1)
      bytes += sub.bytes
      fileCount += sub.fileCount
    } else if (st.isFile()) {
      bytes += st.size
      fileCount += 1
    }
  }
  return { bytes, fileCount }
}

/**
 * Unlinks a single verified regular non-symlink file contained strictly inside `canonicalRoot`.
 * Distinguishes benign concurrent `ENOENT` from permission, lock, and path-safety failures.
 */
async function removeSafeRegularFile(
  filePath: string,
  canonicalRoot: string,
  platform: Platform,
  fsOps: StorageCleanupFs,
): Promise<RemoveFileOutcome> {
  const st = await lstatOutcome(filePath, fsOps)
  if (st.kind === 'missing') return { kind: 'missing' }
  if (st.kind === 'error') return { kind: 'failed', reason: st.code ?? st.message }
  if (st.stats.isSymbolicLink()) return { kind: 'failed', reason: 'symlink' }
  if (!st.stats.isFile()) return { kind: 'failed', reason: 'not a regular file' }
  const parent = await realpathOutcome(path.dirname(filePath), fsOps)
  if (parent.kind === 'missing') return { kind: 'missing' }
  if (parent.kind === 'error') return { kind: 'failed', reason: parent.code ?? parent.message }
  if (!isWithinCanonicalRoot(parent.path, canonicalRoot, platform, true)) {
    return { kind: 'failed', reason: 'outside root' }
  }
  const canonicalTarget = path.join(parent.path, path.basename(filePath))
  if (!isWithinCanonicalRoot(canonicalTarget, canonicalRoot, platform, false)) {
    return { kind: 'failed', reason: 'outside root' }
  }
  try {
    await fsOps.unlink(canonicalTarget)
    return { kind: 'removed' }
  } catch (error) {
    if (fsErrorCode(error) === 'ENOENT') return { kind: 'missing' }
    return { kind: 'failed', reason: fsErrorCode(error) ?? formatError(error) }
  }
}

/**
 * Bottom-up deletes regular non-symlink files inside `dir` (never following or deleting symlinks)
 * and removes empty verified subdirectories with `rmdir()`, reporting retained/failed entries.
 */
async function cleanSafeDir(
  dir: string,
  canonicalRoot: string,
  platform: Platform,
  removeSelf: boolean,
  fsOps: StorageCleanupFs,
  depth = 0,
): Promise<CleanDirOutcome> {
  const failures = createRemovalFailures()
  if (depth > MAX_WALK_DEPTH) {
    recordRemovalFailure(failures, 'max depth exceeded')
    return { removedFiles: 0, skippedEntries: true, failures }
  }
  const resolved = await resolveSafeSubdirOutcome(dir, canonicalRoot, platform, !removeSelf, fsOps)
  if (resolved.kind === 'missing') {
    return { removedFiles: 0, skippedEntries: false, failures }
  }
  if (resolved.kind !== 'ok') {
    recordRemovalFailure(failures, resolved.reason)
    return { removedFiles: 0, skippedEntries: true, failures }
  }
  const safeDir = resolved.path
  let entries: string[]
  try {
    entries = await fsOps.readdir(safeDir)
  } catch (error) {
    if (fsErrorCode(error) === 'ENOENT') {
      return { removedFiles: 0, skippedEntries: false, failures }
    }
    recordRemovalFailure(failures, fsErrorCode(error) ?? formatError(error))
    return { removedFiles: 0, skippedEntries: true, failures }
  }
  let removedFiles = 0
  let skippedEntries = false
  for (const name of entries) {
    const full = path.join(safeDir, name)
    const st = await lstatOutcome(full, fsOps)
    if (st.kind === 'missing') continue
    if (st.kind === 'error') {
      skippedEntries = true
      recordRemovalFailure(failures, st.code ?? st.message)
      continue
    }
    if (st.stats.isSymbolicLink()) {
      skippedEntries = true
      recordRemovalFailure(failures, 'symlink')
      continue
    }
    if (st.stats.isDirectory()) {
      const sub = await cleanSafeDir(full, canonicalRoot, platform, true, fsOps, depth + 1)
      removedFiles += sub.removedFiles
      if (sub.skippedEntries) skippedEntries = true
      mergeRemovalFailures(failures, sub.failures)
    } else if (st.stats.isFile()) {
      const outcome = await removeSafeRegularFile(full, canonicalRoot, platform, fsOps)
      if (outcome.kind === 'removed') {
        removedFiles += 1
      } else if (outcome.kind === 'failed') {
        skippedEntries = true
        recordRemovalFailure(failures, outcome.reason)
      }
    } else {
      skippedEntries = true
      recordRemovalFailure(failures, 'unsupported entry')
    }
  }
  if (removeSelf && !skippedEntries && isWithinCanonicalRoot(safeDir, canonicalRoot, platform)) {
    try {
      await fsOps.rmdir(safeDir)
    } catch (error) {
      if (fsErrorCode(error) !== 'ENOENT') {
        skippedEntries = true
        recordRemovalFailure(failures, fsErrorCode(error) ?? formatError(error))
      }
    }
  }
  return { removedFiles, skippedEntries, failures }
}

function versionFromFilename(name: string): string | null {
  return VERSION_IN_FILENAME_RE.exec(name)?.[1] ?? null
}

function isStaleVersion(version: string | null, currentVersion: string): boolean {
  if (!version) return false
  try {
    return compareVersions(version, currentVersion) <= 0
  } catch {
    return false
  }
}

interface PendingDisposition {
  kind: 'skip' | 'all_stale' | 'per_file'
  /** True when pending/ holds a valid staged installer newer than currentVersion. */
  hasNewerPending: boolean
}

async function inspectPendingDir(
  pendingDir: string,
  canonicalRoot: string,
  platform: Platform,
  currentVersion: string,
  updateBusy: boolean,
  fsOps: StorageCleanupFs,
  failures?: RemovalFailures,
): Promise<PendingDisposition> {
  const safePending = await resolveSafeSubdir(
    pendingDir,
    canonicalRoot,
    platform,
    fsOps,
    false,
    failures,
  )
  if (!safePending) return { kind: 'skip', hasNewerPending: false }
  const infoPath = path.join(safePending, 'update-info.json')
  const infoStat = await safeLstat(infoPath, fsOps)
  if (infoStat && !infoStat.isSymbolicLink() && infoStat.isFile()) {
    try {
      const raw = await fsOps.readFile(infoPath, 'utf8')
      const parsed = JSON.parse(raw) as { fileName?: unknown }
      const fileName = typeof parsed.fileName === 'string' ? parsed.fileName : null
      const cachedVersion = fileName ? versionFromFilename(fileName) : null
      if (cachedVersion) {
        if (!isStaleVersion(cachedVersion, currentVersion)) {
          return { kind: 'skip', hasNewerPending: true }
        }
        return { kind: updateBusy ? 'skip' : 'all_stale', hasNewerPending: false }
      }
    } catch {
      // Unparseable metadata falls back to per-file version/partial checks when idle.
    }
  }
  return { kind: updateBusy ? 'skip' : 'per_file', hasNewerPending: false }
}

export function createStorageCleanupService(options: StorageCleanupOptions): AdminStorage {
  const now = options.now ?? Date.now
  const fsOps: StorageCleanupFs = {
    lstat: options.fs?.lstat ?? lstat,
    readdir: options.fs?.readdir ?? readdir,
    readFile: options.fs?.readFile ?? readFile,
    realpath: options.fs?.realpath ?? realpath,
    rmdir: options.fs?.rmdir ?? rmdir,
    unlink: options.fs?.unlink ?? unlink,
  }
  const updaterCacheRoot =
    options.updaterCacheDir === undefined
      ? defaultUpdaterCacheDir(options.platform)
      : options.updaterCacheDir
  const daemonStaleAgeMs = options.daemonStaleAgeMs ?? DEFAULT_DAEMON_STALE_AGE_MS

  // Serialize cleanup runs so concurrent requests never race on search.db or cache folders.
  let cleanQueue: Promise<void> = Promise.resolve()

  async function scanThreads(): Promise<StorageCategoryStats> {
    const canonicalUserData = await resolveSafeRootDir(options.userDataPath, fsOps)
    if (!canonicalUserData) {
      return { id: 'threads', bytes: 0, fileCount: 0, protected: true, cleanable: false }
    }
    const stateDir = await resolveSafeSubdir(
      path.join(canonicalUserData, 'state'),
      canonicalUserData,
      options.platform,
      fsOps,
    )
    if (!stateDir) {
      return { id: 'threads', bytes: 0, fileCount: 0, protected: true, cleanable: false }
    }
    let bytes = 0
    let fileCount = 0
    for (const name of THREADS_DB_FILES) {
      const st = await safeLstat(path.join(stateDir, name), fsOps)
      if (st && !st.isSymbolicLink() && st.isFile()) {
        bytes += st.size
        fileCount += 1
      }
    }
    return { id: 'threads', bytes, fileCount, protected: true, cleanable: false }
  }

  async function listRotatedLogFiles(failures?: RemovalFailures): Promise<{
    canonicalLogs: string | null
    files: { filePath: string; size: number }[]
  }> {
    const rawLogsDir = options.logsDir()
    if (!rawLogsDir) return { canonicalLogs: null, files: [] }
    const canonicalLogs = await resolveSafeRootDir(rawLogsDir, fsOps, failures)
    if (!canonicalLogs) return { canonicalLogs: null, files: [] }
    const entries = await readDirEntries(canonicalLogs, fsOps, failures)
    const files: { filePath: string; size: number }[] = []
    for (const name of entries) {
      if (!ROTATED_LOG_RE.test(name)) continue
      const full = path.join(canonicalLogs, name)
      const st = await lstatOutcome(full, fsOps)
      if (st.kind === 'error') {
        if (failures) recordRemovalFailure(failures, st.code ?? st.message)
        continue
      }
      if (st.kind !== 'ok' || st.stats.isSymbolicLink() || !st.stats.isFile()) continue
      files.push({ filePath: full, size: st.stats.size })
    }
    return { canonicalLogs, files }
  }

  async function scanRotatedLogs(): Promise<StorageCategoryStats> {
    const { files } = await listRotatedLogFiles()
    return {
      id: 'rotatedLogs',
      bytes: files.reduce((sum, item) => sum + item.size, 0),
      fileCount: files.length,
      protected: false,
      cleanable: true,
    }
  }

  async function cleanRotatedLogs(): Promise<StorageCleanItemResult> {
    const failures = createRemovalFailures()
    const { canonicalLogs, files } = await listRotatedLogFiles(failures)
    const beforeBytes = files.reduce((sum, item) => sum + item.size, 0)
    let removedFiles = 0
    if (canonicalLogs) {
      for (const item of files) {
        const outcome = await removeSafeRegularFile(
          item.filePath,
          canonicalLogs,
          options.platform,
          fsOps,
        )
        if (outcome.kind === 'removed') {
          removedFiles += 1
        } else if (outcome.kind === 'failed') {
          recordRemovalFailure(failures, outcome.reason)
        }
      }
    }
    const after = await scanRotatedLogs()
    return buildCleanItemResult('rotatedLogs', beforeBytes, after.bytes, removedFiles, failures)
  }

  async function resolveCacheTargets(failures?: RemovalFailures): Promise<{
    canonicalUserData: string | null
    dirs: string[]
    files: string[]
  }> {
    const canonicalUserData = await resolveSafeRootDir(options.userDataPath, fsOps, failures)
    if (!canonicalUserData) return { canonicalUserData: null, dirs: [], files: [] }
    const dirs: string[] = []
    for (const name of CHROMIUM_CACHE_DIRS) {
      const safe = await resolveSafeSubdir(
        path.join(canonicalUserData, name),
        canonicalUserData,
        options.platform,
        fsOps,
        false,
        failures,
      )
      if (safe) dirs.push(safe)
    }
    const partitionsDir = await resolveSafeSubdir(
      path.join(canonicalUserData, 'Partitions'),
      canonicalUserData,
      options.platform,
      fsOps,
      false,
      failures,
    )
    if (partitionsDir) {
      const partitions = await readDirEntries(partitionsDir, fsOps, failures)
      for (const partition of partitions) {
        const safePartition = await resolveSafeSubdir(
          path.join(partitionsDir, partition),
          canonicalUserData,
          options.platform,
          fsOps,
          false,
          failures,
        )
        if (!safePartition) continue
        for (const name of CHROMIUM_CACHE_DIRS) {
          const safe = await resolveSafeSubdir(
            path.join(safePartition, name),
            canonicalUserData,
            options.platform,
            fsOps,
            false,
            failures,
          )
          if (safe) dirs.push(safe)
        }
      }
    }
    const releaseHighlightsDir = await resolveSafeSubdir(
      path.join(canonicalUserData, RELEASE_HIGHLIGHT_CACHE_DIR),
      canonicalUserData,
      options.platform,
      fsOps,
      false,
      failures,
    )
    if (releaseHighlightsDir) dirs.push(releaseHighlightsDir)
    const files: string[] = []
    const releaseNotesPath = path.join(canonicalUserData, RELEASE_NOTES_CACHE_FILE)
    const releaseNotesStat = await lstatOutcome(releaseNotesPath, fsOps)
    if (releaseNotesStat.kind === 'error') {
      if (failures)
        recordRemovalFailure(failures, releaseNotesStat.code ?? releaseNotesStat.message)
    } else if (
      releaseNotesStat.kind === 'ok' &&
      !releaseNotesStat.stats.isSymbolicLink() &&
      releaseNotesStat.stats.isFile()
    ) {
      files.push(releaseNotesPath)
    }
    return { canonicalUserData, dirs, files }
  }

  async function scanCaches(): Promise<StorageCategoryStats> {
    const { canonicalUserData, dirs, files } = await resolveCacheTargets()
    if (!canonicalUserData) {
      return { id: 'caches', bytes: 0, fileCount: 0, protected: false, cleanable: true }
    }
    let bytes = 0
    let fileCount = 0
    for (const dir of dirs) {
      const measured = await measureSafeDir(dir, canonicalUserData, options.platform, fsOps)
      bytes += measured.bytes
      fileCount += measured.fileCount
    }
    for (const file of files) {
      const st = await safeLstat(file, fsOps)
      if (st && !st.isSymbolicLink() && st.isFile()) {
        bytes += st.size
        fileCount += 1
      }
    }
    return { id: 'caches', bytes, fileCount, protected: false, cleanable: true }
  }

  async function cleanCaches(): Promise<StorageCleanItemResult> {
    const before = await scanCaches()
    let removedFiles = 0
    const failures = createRemovalFailures()
    try {
      if (options.clearRuntimeCaches) {
        await options.clearRuntimeCaches()
      }
      const { canonicalUserData, dirs, files } = await resolveCacheTargets(failures)
      if (canonicalUserData) {
        for (const dir of dirs) {
          // Keep the top-level Chromium cache folder shell intact so active sessions stay healthy.
          const cleaned = await cleanSafeDir(dir, canonicalUserData, options.platform, false, fsOps)
          removedFiles += cleaned.removedFiles
          mergeRemovalFailures(failures, cleaned.failures)
        }
        for (const file of files) {
          const outcome = await removeSafeRegularFile(
            file,
            canonicalUserData,
            options.platform,
            fsOps,
          )
          if (outcome.kind === 'removed') {
            removedFiles += 1
          } else if (outcome.kind === 'failed') {
            recordRemovalFailure(failures, outcome.reason)
          }
        }
      }
      const after = await scanCaches()
      return buildCleanItemResult('caches', before.bytes, after.bytes, removedFiles, failures)
    } catch (error) {
      const after = await scanCaches()
      return buildCleanItemResult(
        'caches',
        before.bytes,
        after.bytes,
        removedFiles,
        failures,
        formatError(error),
      )
    }
  }

  interface StaleUpdateTargets {
    /** Full directories to measure and remove bottom-up (e.g. stale pending/ or daemon staging dirs). */
    dirs: { dir: string; canonicalRoot: string }[]
    /** Individual regular files to measure and unlink safely. */
    files: { filePath: string; canonicalRoot: string; size: number }[]
  }

  async function collectStaleUpdateTargets(
    failures?: RemovalFailures,
  ): Promise<StaleUpdateTargets> {
    const dirs: { dir: string; canonicalRoot: string }[] = []
    const files: { filePath: string; canonicalRoot: string; size: number }[] = []
    const updateBusy = options.isUpdateBusy?.() ?? false
    const currentNow = now()

    // 1. Desktop electron-updater cache directory (kettu-updater)
    if (updaterCacheRoot) {
      const canonicalCache = await resolveSafeRootDir(updaterCacheRoot, fsOps, failures)
      if (canonicalCache) {
        const pendingDir = path.join(canonicalCache, 'pending')
        const disposition = await inspectPendingDir(
          pendingDir,
          canonicalCache,
          options.platform,
          options.currentVersion,
          updateBusy,
          fsOps,
          failures,
        )
        if (disposition.kind === 'all_stale') {
          dirs.push({ dir: pendingDir, canonicalRoot: canonicalCache })
        } else if (disposition.kind === 'per_file') {
          const safePending = await resolveSafeSubdir(
            pendingDir,
            canonicalCache,
            options.platform,
            fsOps,
            false,
            failures,
          )
          if (safePending) {
            const pendingEntries = await readDirEntries(safePending, fsOps, failures)
            for (const name of pendingEntries) {
              const full = path.join(safePending, name)
              const st = await lstatOutcome(full, fsOps)
              if (st.kind === 'error') {
                if (failures) recordRemovalFailure(failures, st.code ?? st.message)
                continue
              }
              if (st.kind !== 'ok' || st.stats.isSymbolicLink() || !st.stats.isFile()) continue
              const stale =
                PARTIAL_EXT_RE.test(name) ||
                isStaleVersion(versionFromFilename(name), options.currentVersion)
              if (stale) {
                files.push({ filePath: full, canonicalRoot: canonicalCache, size: st.stats.size })
              }
            }
          }
        }

        const rootEntries = await readDirEntries(canonicalCache, fsOps, failures)
        for (const name of rootEntries) {
          if (name === 'pending') continue
          const full = path.join(canonicalCache, name)
          const st = await lstatOutcome(full, fsOps)
          if (st.kind === 'error') {
            if (failures) recordRemovalFailure(failures, st.code ?? st.message)
            continue
          }
          if (st.kind !== 'ok' || st.stats.isSymbolicLink() || !st.stats.isFile()) continue
          // Keep macOS differential update baseline files (update.zip / current.blockmap).
          if (
            options.platform === 'win32' &&
            name.toLowerCase() === 'installer.exe' &&
            !updateBusy &&
            !disposition.hasNewerPending
          ) {
            files.push({ filePath: full, canonicalRoot: canonicalCache, size: st.stats.size })
            continue
          }
          if (PARTIAL_EXT_RE.test(name) && !updateBusy) {
            files.push({ filePath: full, canonicalRoot: canonicalCache, size: st.stats.size })
            continue
          }
          if (
            UPDATE_INSTALLER_EXT_RE.test(name) &&
            isStaleVersion(versionFromFilename(name), options.currentVersion)
          ) {
            files.push({ filePath: full, canonicalRoot: canonicalCache, size: st.stats.size })
          }
        }
      }
    }

    // 2. Desktop Link-mode DMG download folder (<userData>/updates)
    if (options.dmgFolder) {
      const canonicalDmg = await resolveSafeRootDir(options.dmgFolder, fsOps, failures)
      if (canonicalDmg) {
        const entries = await readDirEntries(canonicalDmg, fsOps, failures)
        for (const name of entries) {
          const full = path.join(canonicalDmg, name)
          const st = await lstatOutcome(full, fsOps)
          if (st.kind === 'error') {
            if (failures) recordRemovalFailure(failures, st.code ?? st.message)
            continue
          }
          if (st.kind !== 'ok' || st.stats.isSymbolicLink() || !st.stats.isFile()) continue
          if (PARTIAL_EXT_RE.test(name) && !updateBusy) {
            files.push({ filePath: full, canonicalRoot: canonicalDmg, size: st.stats.size })
            continue
          }
          if (
            UPDATE_INSTALLER_EXT_RE.test(name) &&
            isStaleVersion(versionFromFilename(name), options.currentVersion)
          ) {
            files.push({ filePath: full, canonicalRoot: canonicalDmg, size: st.stats.size })
          }
        }
      }
    }

    // 3. Headless daemon stale staging / update temp directories
    if (options.daemonTmpDir && !updateBusy) {
      const canonicalTmp = await resolveSafeRootDir(options.daemonTmpDir, fsOps, failures)
      if (canonicalTmp) {
        const entries = await readDirEntries(canonicalTmp, fsOps, failures)
        for (const name of entries) {
          if (!DAEMON_TEMP_PREFIXES.some((prefix) => name.startsWith(prefix))) continue
          const full = path.join(canonicalTmp, name)
          const st = await lstatOutcome(full, fsOps)
          if (st.kind === 'error') {
            if (failures) recordRemovalFailure(failures, st.code ?? st.message)
            continue
          }
          if (st.kind !== 'ok' || st.stats.isSymbolicLink() || !st.stats.isDirectory()) continue
          if (currentNow - st.stats.mtimeMs < daemonStaleAgeMs) continue
          dirs.push({ dir: full, canonicalRoot: canonicalTmp })
        }
      }
    }

    if (options.daemonVersionsDir && !updateBusy) {
      const canonicalVersions = await resolveSafeRootDir(options.daemonVersionsDir, fsOps, failures)
      if (canonicalVersions) {
        const entries = await readDirEntries(canonicalVersions, fsOps, failures)
        for (const name of entries) {
          if (!name.startsWith('.install.')) continue
          const full = path.join(canonicalVersions, name)
          const st = await lstatOutcome(full, fsOps)
          if (st.kind === 'error') {
            if (failures) recordRemovalFailure(failures, st.code ?? st.message)
            continue
          }
          if (st.kind !== 'ok' || st.stats.isSymbolicLink() || !st.stats.isDirectory()) continue
          if (currentNow - st.stats.mtimeMs < daemonStaleAgeMs) continue
          dirs.push({ dir: full, canonicalRoot: canonicalVersions })
        }
      }
    }

    return { dirs, files }
  }

  async function measureStaleUpdateTargets(targets: StaleUpdateTargets): Promise<MeasureTotals> {
    let bytes = targets.files.reduce((sum, item) => sum + item.size, 0)
    let fileCount = targets.files.length
    for (const target of targets.dirs) {
      const measured = await measureSafeDir(
        target.dir,
        target.canonicalRoot,
        options.platform,
        fsOps,
      )
      bytes += measured.bytes
      fileCount += measured.fileCount
    }
    return { bytes, fileCount }
  }

  async function scanStaleUpdates(): Promise<StorageCategoryStats> {
    const targets = await collectStaleUpdateTargets()
    const { bytes, fileCount } = await measureStaleUpdateTargets(targets)
    return { id: 'staleUpdates', bytes, fileCount, protected: false, cleanable: true }
  }

  async function cleanStaleUpdates(): Promise<StorageCleanItemResult> {
    const failures = createRemovalFailures()
    const targets = await collectStaleUpdateTargets(failures)
    const before = await measureStaleUpdateTargets(targets)
    let removedFiles = 0
    for (const target of targets.dirs) {
      const cleaned = await cleanSafeDir(
        target.dir,
        target.canonicalRoot,
        options.platform,
        true,
        fsOps,
      )
      removedFiles += cleaned.removedFiles
      mergeRemovalFailures(failures, cleaned.failures)
    }
    for (const item of targets.files) {
      const outcome = await removeSafeRegularFile(
        item.filePath,
        item.canonicalRoot,
        options.platform,
        fsOps,
      )
      if (outcome.kind === 'removed') {
        removedFiles += 1
      } else if (outcome.kind === 'failed') {
        recordRemovalFailure(failures, outcome.reason)
      }
    }
    const after = await scanStaleUpdates()
    return buildCleanItemResult('staleUpdates', before.bytes, after.bytes, removedFiles, failures)
  }

  async function listSearchIndexFiles(failures?: RemovalFailures): Promise<{
    canonicalUserData: string | null
    active: { filePath: string; size: number }[]
    obsolete: { filePath: string; size: number }[]
  }> {
    const canonicalUserData = await resolveSafeRootDir(options.userDataPath, fsOps, failures)
    if (!canonicalUserData) return { canonicalUserData: null, active: [], obsolete: [] }
    const stateDir = await resolveSafeSubdir(
      path.join(canonicalUserData, 'state'),
      canonicalUserData,
      options.platform,
      fsOps,
      false,
      failures,
    )
    if (!stateDir) return { canonicalUserData, active: [], obsolete: [] }
    const entries = await readDirEntries(stateDir, fsOps, failures)
    const active: { filePath: string; size: number }[] = []
    const obsolete: { filePath: string; size: number }[] = []
    for (const name of entries) {
      const match = SEARCH_INDEX_FILE_RE.exec(name)
      if (!match) continue
      const formatVersion = Number(match[1])
      if (!Number.isSafeInteger(formatVersion) || formatVersion > SEARCH_INDEX_FORMAT) continue
      const full = path.join(stateDir, name)
      const st = await lstatOutcome(full, fsOps)
      if (st.kind === 'error') {
        if (failures) recordRemovalFailure(failures, st.code ?? st.message)
        continue
      }
      if (st.kind !== 'ok' || st.stats.isSymbolicLink() || !st.stats.isFile()) continue
      if (formatVersion === SEARCH_INDEX_FORMAT)
        active.push({ filePath: full, size: st.stats.size })
      else obsolete.push({ filePath: full, size: st.stats.size })
    }
    return { canonicalUserData, active, obsolete }
  }

  async function scanSearchIndex(): Promise<StorageCategoryStats> {
    const { active, obsolete } = await listSearchIndexFiles()
    const all = [...active, ...obsolete]
    return {
      id: 'searchIndex',
      bytes: all.reduce((sum, item) => sum + item.size, 0),
      fileCount: all.length,
      protected: false,
      cleanable: true,
      rebuilds: true,
      ...(obsolete.length > 0 ? { obsoleteFileCount: obsolete.length } : {}),
    }
  }

  async function cleanSearchIndex(): Promise<StorageCleanItemResult> {
    const failures = createRemovalFailures()
    const { canonicalUserData, active, obsolete } = await listSearchIndexFiles(failures)
    const beforeBytes = [...active, ...obsolete].reduce((sum, item) => sum + item.size, 0)
    let removedFiles = 0
    if (canonicalUserData) {
      for (const item of obsolete) {
        const outcome = await removeSafeRegularFile(
          item.filePath,
          canonicalUserData,
          options.platform,
          fsOps,
        )
        if (outcome.kind === 'removed') {
          removedFiles += 1
        } else if (outcome.kind === 'failed') {
          recordRemovalFailure(failures, outcome.reason)
        }
      }
    }
    try {
      if (options.rebuildSearchIndex) {
        if (active.length > 0 || beforeBytes > 0) {
          await options.rebuildSearchIndex()
        }
      } else if (options.allowOfflineSearchDelete && canonicalUserData) {
        for (const item of active) {
          const outcome = await removeSafeRegularFile(
            item.filePath,
            canonicalUserData,
            options.platform,
            fsOps,
          )
          if (outcome.kind === 'removed') {
            removedFiles += 1
          } else if (outcome.kind === 'failed') {
            recordRemovalFailure(failures, outcome.reason)
          }
        }
      }
      const after = await scanSearchIndex()
      return buildCleanItemResult('searchIndex', beforeBytes, after.bytes, removedFiles, failures)
    } catch (error) {
      const after = await scanSearchIndex()
      return buildCleanItemResult(
        'searchIndex',
        beforeBytes,
        after.bytes,
        removedFiles,
        failures,
        formatError(error),
      )
    }
  }

  async function scan(): Promise<StorageScanResult> {
    const [rotatedLogs, caches, staleUpdates, searchIndex, threads] = await Promise.all([
      scanRotatedLogs(),
      scanCaches(),
      scanStaleUpdates(),
      scanSearchIndex(),
      scanThreads(),
    ])
    const categories: StorageCategoryStats[] = [
      rotatedLogs,
      caches,
      staleUpdates,
      searchIndex,
      threads,
    ]
    const cleanableBytes = rotatedLogs.bytes + caches.bytes + staleUpdates.bytes + searchIndex.bytes
    const protectedBytes = threads.bytes
    return {
      scannedAt: now(),
      totalBytes: cleanableBytes + protectedBytes,
      cleanableBytes,
      protectedBytes,
      categories,
    }
  }

  async function runClean(
    requested: readonly CleanableStorageCategoryId[],
  ): Promise<StorageCleanResult> {
    const valid = parseCleanableCategories(requested)
    if (!valid) {
      throw new Error(
        `Invalid storage cleanup categories (allowed: ${CLEANABLE_STORAGE_CATEGORIES.join(', ')})`,
      )
    }
    const items: StorageCleanItemResult[] = []
    for (const id of valid) {
      switch (id) {
        case 'rotatedLogs':
          items.push(await cleanRotatedLogs())
          break
        case 'caches':
          items.push(await cleanCaches())
          break
        case 'staleUpdates':
          items.push(await cleanStaleUpdates())
          break
        case 'searchIndex':
          items.push(await cleanSearchIndex())
          break
      }
    }
    const freedBytes = items.reduce((sum, item) => sum + item.freedBytes, 0)
    const removedFiles = items.reduce((sum, item) => sum + item.removedFiles, 0)
    options.log?.info('Completed safe storage cleanup', {
      categories: valid,
      freedBytes,
      removedFiles,
      failed: items.filter((item) => !item.ok).map((item) => item.id),
    })
    const latestScan = await scan()
    return {
      cleanedAt: now(),
      freedBytes,
      removedFiles,
      items,
      scan: latestScan,
    }
  }

  async function runPruneArchivedBotWork(
    pruneOptions?: ArchivedBotWorkPruneOptions,
  ): Promise<ArchivedBotWorkPruneResult> {
    if (!options.pruneArchivedBotWork) {
      throw new Error('Archived bot_work retention cleanup is not available on this host')
    }
    let validated: ArchivedBotWorkPruneOptions | undefined
    if (pruneOptions !== undefined && pruneOptions.retentionDays !== undefined) {
      const days = parseArchivedBotWorkRetentionDays(pruneOptions.retentionDays)
      if (days === null) {
        throw new Error('retentionDays must be an integer between 1 and 365')
      }
      validated = { retentionDays: days }
    }
    const beforeThreads = await scanThreads()
    const summary = await options.pruneArchivedBotWork(validated)
    const latestScan = await scan()
    const afterThreadsBytes =
      latestScan.categories.find((item) => item.id === 'threads')?.bytes ?? 0
    const freedBytes = Math.max(0, beforeThreads.bytes - afterThreadsBytes)
    options.log?.info('Completed archived bot_work retention cleanup', {
      retentionDays: summary.retentionDays,
      prunedSessions: summary.prunedSessionIds.length,
      prunedThreads: summary.prunedThreadCount,
      reclaimedPages: summary.reclaimedPages,
      freedBytes,
    })
    return {
      ...summary,
      prunedAt: now(),
      beforeThreadsBytes: beforeThreads.bytes,
      afterThreadsBytes,
      freedBytes,
      scan: latestScan,
    }
  }

  return {
    scan,
    clean(categories) {
      const next = cleanQueue.then(() => runClean(categories))
      cleanQueue = next.then(
        () => undefined,
        () => undefined,
      )
      return next
    },
    ...(options.pruneArchivedBotWork
      ? {
          pruneArchivedBotWork(pruneOptions?: ArchivedBotWorkPruneOptions) {
            const next = cleanQueue.then(() => runPruneArchivedBotWork(pruneOptions))
            cleanQueue = next.then(
              () => undefined,
              () => undefined,
            )
            return next
          },
        }
      : {}),
  }
}
