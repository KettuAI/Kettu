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
  now?: () => number
  log?: Logger
}

async function safeLstat(target: string): Promise<Stats | null> {
  try {
    return await lstat(target)
  } catch {
    return null
  }
}

async function safeRealpath(target: string): Promise<string | null> {
  try {
    return await realpath(target)
  } catch {
    return null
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
 * Resolves a configured root directory, rejecting it if the directory entry itself is a symlink
 * or not a directory.
 */
async function resolveSafeRootDir(rootDir: string): Promise<string | null> {
  const st = await safeLstat(rootDir)
  if (!st || st.isSymbolicLink() || !st.isDirectory()) return null
  return safeRealpath(rootDir)
}

/**
 * Verifies a direct or nested directory is a real non-symlink directory contained within
 * `canonicalRoot` and returns its canonical path, or null if unsafe/missing.
 */
async function resolveSafeSubdir(
  dir: string,
  canonicalRoot: string,
  platform: Platform,
  allowSame = false,
): Promise<string | null> {
  const st = await safeLstat(dir)
  if (!st || st.isSymbolicLink() || !st.isDirectory()) return null
  const real = await safeRealpath(dir)
  if (!real || !isWithinCanonicalRoot(real, canonicalRoot, platform, allowSame)) return null
  return real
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
  depth = 0,
): Promise<MeasureTotals> {
  if (depth > MAX_WALK_DEPTH) return { bytes: 0, fileCount: 0 }
  const safeDir = await resolveSafeSubdir(dir, canonicalRoot, platform, true)
  if (!safeDir) return { bytes: 0, fileCount: 0 }
  let entries: string[]
  try {
    entries = await readdir(safeDir)
  } catch {
    return { bytes: 0, fileCount: 0 }
  }
  let bytes = 0
  let fileCount = 0
  for (const name of entries) {
    const full = path.join(safeDir, name)
    const st = await safeLstat(full)
    if (!st || st.isSymbolicLink()) continue
    if (st.isDirectory()) {
      const sub = await measureSafeDir(full, canonicalRoot, platform, depth + 1)
      bytes += sub.bytes
      fileCount += sub.fileCount
    } else if (st.isFile()) {
      bytes += st.size
      fileCount += 1
    }
  }
  return { bytes, fileCount }
}

/** Unlinks a single verified regular non-symlink file contained strictly inside `canonicalRoot`. */
async function removeSafeRegularFile(
  filePath: string,
  canonicalRoot: string,
  platform: Platform,
): Promise<boolean> {
  const st = await safeLstat(filePath)
  if (!st || st.isSymbolicLink() || !st.isFile()) return false
  const parentReal = await safeRealpath(path.dirname(filePath))
  if (!parentReal || !isWithinCanonicalRoot(parentReal, canonicalRoot, platform, true)) return false
  const canonicalTarget = path.join(parentReal, path.basename(filePath))
  if (!isWithinCanonicalRoot(canonicalTarget, canonicalRoot, platform, false)) return false
  try {
    await unlink(canonicalTarget)
    return true
  } catch {
    return false
  }
}

/**
 * Bottom-up deletes regular non-symlink files inside `dir` (never following or deleting symlinks)
 * and removes empty verified subdirectories with `rmdir()`.
 */
async function cleanSafeDir(
  dir: string,
  canonicalRoot: string,
  platform: Platform,
  removeSelf: boolean,
  depth = 0,
): Promise<{ removedFiles: number; skippedEntries: boolean }> {
  if (depth > MAX_WALK_DEPTH) return { removedFiles: 0, skippedEntries: true }
  const safeDir = await resolveSafeSubdir(dir, canonicalRoot, platform, !removeSelf)
  if (!safeDir) return { removedFiles: 0, skippedEntries: true }
  let entries: string[]
  try {
    entries = await readdir(safeDir)
  } catch {
    return { removedFiles: 0, skippedEntries: true }
  }
  let removedFiles = 0
  let skippedEntries = false
  for (const name of entries) {
    const full = path.join(safeDir, name)
    const st = await safeLstat(full)
    if (!st) continue
    if (st.isSymbolicLink()) {
      skippedEntries = true
      continue
    }
    if (st.isDirectory()) {
      const sub = await cleanSafeDir(full, canonicalRoot, platform, true, depth + 1)
      removedFiles += sub.removedFiles
      if (sub.skippedEntries) skippedEntries = true
    } else if (st.isFile()) {
      const removed = await removeSafeRegularFile(full, canonicalRoot, platform)
      if (removed) removedFiles += 1
      else skippedEntries = true
    } else {
      skippedEntries = true
    }
  }
  if (removeSelf && !skippedEntries && isWithinCanonicalRoot(safeDir, canonicalRoot, platform)) {
    try {
      await rmdir(safeDir)
    } catch {
      skippedEntries = true
    }
  }
  return { removedFiles, skippedEntries }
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
): Promise<PendingDisposition> {
  const safePending = await resolveSafeSubdir(pendingDir, canonicalRoot, platform, false)
  if (!safePending) return { kind: 'skip', hasNewerPending: false }
  const infoPath = path.join(safePending, 'update-info.json')
  const infoStat = await safeLstat(infoPath)
  if (infoStat && !infoStat.isSymbolicLink() && infoStat.isFile()) {
    try {
      const raw = await readFile(infoPath, 'utf8')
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
  const updaterCacheRoot =
    options.updaterCacheDir === undefined
      ? defaultUpdaterCacheDir(options.platform)
      : options.updaterCacheDir
  const daemonStaleAgeMs = options.daemonStaleAgeMs ?? DEFAULT_DAEMON_STALE_AGE_MS

  // Serialize cleanup runs so concurrent requests never race on search.db or cache folders.
  let cleanQueue: Promise<void> = Promise.resolve()

  async function scanThreads(): Promise<StorageCategoryStats> {
    const canonicalUserData = await resolveSafeRootDir(options.userDataPath)
    if (!canonicalUserData) {
      return { id: 'threads', bytes: 0, fileCount: 0, protected: true, cleanable: false }
    }
    const stateDir = await resolveSafeSubdir(
      path.join(canonicalUserData, 'state'),
      canonicalUserData,
      options.platform,
    )
    if (!stateDir) {
      return { id: 'threads', bytes: 0, fileCount: 0, protected: true, cleanable: false }
    }
    let bytes = 0
    let fileCount = 0
    for (const name of THREADS_DB_FILES) {
      const st = await safeLstat(path.join(stateDir, name))
      if (st && !st.isSymbolicLink() && st.isFile()) {
        bytes += st.size
        fileCount += 1
      }
    }
    return { id: 'threads', bytes, fileCount, protected: true, cleanable: false }
  }

  async function listRotatedLogFiles(): Promise<{
    canonicalLogs: string | null
    files: { filePath: string; size: number }[]
  }> {
    const rawLogsDir = options.logsDir()
    if (!rawLogsDir) return { canonicalLogs: null, files: [] }
    const canonicalLogs = await resolveSafeRootDir(rawLogsDir)
    if (!canonicalLogs) return { canonicalLogs: null, files: [] }
    let entries: string[]
    try {
      entries = await readdir(canonicalLogs)
    } catch {
      return { canonicalLogs, files: [] }
    }
    const files: { filePath: string; size: number }[] = []
    for (const name of entries) {
      if (!ROTATED_LOG_RE.test(name)) continue
      const full = path.join(canonicalLogs, name)
      const st = await safeLstat(full)
      if (!st || st.isSymbolicLink() || !st.isFile()) continue
      files.push({ filePath: full, size: st.size })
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
    const before = await scanRotatedLogs()
    const { canonicalLogs, files } = await listRotatedLogFiles()
    let removedFiles = 0
    if (canonicalLogs) {
      for (const item of files) {
        if (await removeSafeRegularFile(item.filePath, canonicalLogs, options.platform)) {
          removedFiles += 1
        }
      }
    }
    const after = await scanRotatedLogs()
    return {
      id: 'rotatedLogs',
      beforeBytes: before.bytes,
      afterBytes: after.bytes,
      freedBytes: Math.max(0, before.bytes - after.bytes),
      removedFiles,
      ok: true,
    }
  }

  async function resolveCacheTargets(): Promise<{
    canonicalUserData: string | null
    dirs: string[]
    files: string[]
  }> {
    const canonicalUserData = await resolveSafeRootDir(options.userDataPath)
    if (!canonicalUserData) return { canonicalUserData: null, dirs: [], files: [] }
    const dirs: string[] = []
    for (const name of CHROMIUM_CACHE_DIRS) {
      const safe = await resolveSafeSubdir(
        path.join(canonicalUserData, name),
        canonicalUserData,
        options.platform,
      )
      if (safe) dirs.push(safe)
    }
    const partitionsDir = await resolveSafeSubdir(
      path.join(canonicalUserData, 'Partitions'),
      canonicalUserData,
      options.platform,
    )
    if (partitionsDir) {
      const partitions = await readdir(partitionsDir).catch(() => [] as string[])
      for (const partition of partitions) {
        const safePartition = await resolveSafeSubdir(
          path.join(partitionsDir, partition),
          canonicalUserData,
          options.platform,
        )
        if (!safePartition) continue
        for (const name of CHROMIUM_CACHE_DIRS) {
          const safe = await resolveSafeSubdir(
            path.join(safePartition, name),
            canonicalUserData,
            options.platform,
          )
          if (safe) dirs.push(safe)
        }
      }
    }
    const releaseHighlightsDir = await resolveSafeSubdir(
      path.join(canonicalUserData, RELEASE_HIGHLIGHT_CACHE_DIR),
      canonicalUserData,
      options.platform,
    )
    if (releaseHighlightsDir) dirs.push(releaseHighlightsDir)
    const files: string[] = []
    const releaseNotesPath = path.join(canonicalUserData, RELEASE_NOTES_CACHE_FILE)
    const releaseNotesStat = await safeLstat(releaseNotesPath)
    if (releaseNotesStat && !releaseNotesStat.isSymbolicLink() && releaseNotesStat.isFile()) {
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
      const measured = await measureSafeDir(dir, canonicalUserData, options.platform)
      bytes += measured.bytes
      fileCount += measured.fileCount
    }
    for (const file of files) {
      const st = await safeLstat(file)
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
    try {
      if (options.clearRuntimeCaches) {
        await options.clearRuntimeCaches()
      }
      const { canonicalUserData, dirs, files } = await resolveCacheTargets()
      if (canonicalUserData) {
        for (const dir of dirs) {
          // Keep the top-level Chromium cache folder shell intact so active sessions stay healthy.
          const cleaned = await cleanSafeDir(dir, canonicalUserData, options.platform, false)
          removedFiles += cleaned.removedFiles
        }
        for (const file of files) {
          if (await removeSafeRegularFile(file, canonicalUserData, options.platform)) {
            removedFiles += 1
          }
        }
      }
      const after = await scanCaches()
      return {
        id: 'caches',
        beforeBytes: before.bytes,
        afterBytes: after.bytes,
        freedBytes: Math.max(0, before.bytes - after.bytes),
        removedFiles,
        ok: true,
      }
    } catch (error) {
      const after = await scanCaches()
      return {
        id: 'caches',
        beforeBytes: before.bytes,
        afterBytes: after.bytes,
        freedBytes: Math.max(0, before.bytes - after.bytes),
        removedFiles,
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      }
    }
  }

  interface StaleUpdateTargets {
    /** Full directories to measure and remove bottom-up (e.g. stale pending/ or daemon staging dirs). */
    dirs: { dir: string; canonicalRoot: string }[]
    /** Individual regular files to measure and unlink safely. */
    files: { filePath: string; canonicalRoot: string; size: number }[]
  }

  async function collectStaleUpdateTargets(): Promise<StaleUpdateTargets> {
    const dirs: { dir: string; canonicalRoot: string }[] = []
    const files: { filePath: string; canonicalRoot: string; size: number }[] = []
    const updateBusy = options.isUpdateBusy?.() ?? false
    const currentNow = now()

    // 1. Desktop electron-updater cache directory (kettu-updater)
    if (updaterCacheRoot) {
      const canonicalCache = await resolveSafeRootDir(updaterCacheRoot)
      if (canonicalCache) {
        const pendingDir = path.join(canonicalCache, 'pending')
        const disposition = await inspectPendingDir(
          pendingDir,
          canonicalCache,
          options.platform,
          options.currentVersion,
          updateBusy,
        )
        if (disposition.kind === 'all_stale') {
          dirs.push({ dir: pendingDir, canonicalRoot: canonicalCache })
        } else if (disposition.kind === 'per_file') {
          const safePending = await resolveSafeSubdir(pendingDir, canonicalCache, options.platform)
          if (safePending) {
            const pendingEntries = await readdir(safePending).catch(() => [] as string[])
            for (const name of pendingEntries) {
              const full = path.join(safePending, name)
              const st = await safeLstat(full)
              if (!st || st.isSymbolicLink() || !st.isFile()) continue
              const stale =
                PARTIAL_EXT_RE.test(name) ||
                isStaleVersion(versionFromFilename(name), options.currentVersion)
              if (stale)
                files.push({ filePath: full, canonicalRoot: canonicalCache, size: st.size })
            }
          }
        }

        const rootEntries = await readdir(canonicalCache).catch(() => [] as string[])
        for (const name of rootEntries) {
          if (name === 'pending') continue
          const full = path.join(canonicalCache, name)
          const st = await safeLstat(full)
          if (!st || st.isSymbolicLink() || !st.isFile()) continue
          // Keep macOS differential update baseline files (update.zip / current.blockmap).
          if (
            options.platform === 'win32' &&
            name.toLowerCase() === 'installer.exe' &&
            !updateBusy &&
            !disposition.hasNewerPending
          ) {
            files.push({ filePath: full, canonicalRoot: canonicalCache, size: st.size })
            continue
          }
          if (PARTIAL_EXT_RE.test(name) && !updateBusy) {
            files.push({ filePath: full, canonicalRoot: canonicalCache, size: st.size })
            continue
          }
          if (
            UPDATE_INSTALLER_EXT_RE.test(name) &&
            isStaleVersion(versionFromFilename(name), options.currentVersion)
          ) {
            files.push({ filePath: full, canonicalRoot: canonicalCache, size: st.size })
          }
        }
      }
    }

    // 2. Desktop Link-mode DMG download folder (<userData>/updates)
    if (options.dmgFolder) {
      const canonicalDmg = await resolveSafeRootDir(options.dmgFolder)
      if (canonicalDmg) {
        const entries = await readdir(canonicalDmg).catch(() => [] as string[])
        for (const name of entries) {
          const full = path.join(canonicalDmg, name)
          const st = await safeLstat(full)
          if (!st || st.isSymbolicLink() || !st.isFile()) continue
          if (PARTIAL_EXT_RE.test(name) && !updateBusy) {
            files.push({ filePath: full, canonicalRoot: canonicalDmg, size: st.size })
            continue
          }
          if (
            UPDATE_INSTALLER_EXT_RE.test(name) &&
            isStaleVersion(versionFromFilename(name), options.currentVersion)
          ) {
            files.push({ filePath: full, canonicalRoot: canonicalDmg, size: st.size })
          }
        }
      }
    }

    // 3. Headless daemon stale staging / update temp directories
    if (options.daemonTmpDir && !updateBusy) {
      const canonicalTmp = await resolveSafeRootDir(options.daemonTmpDir)
      if (canonicalTmp) {
        const entries = await readdir(canonicalTmp).catch(() => [] as string[])
        for (const name of entries) {
          if (!DAEMON_TEMP_PREFIXES.some((prefix) => name.startsWith(prefix))) continue
          const full = path.join(canonicalTmp, name)
          const st = await safeLstat(full)
          if (!st || st.isSymbolicLink() || !st.isDirectory()) continue
          if (currentNow - st.mtimeMs < daemonStaleAgeMs) continue
          dirs.push({ dir: full, canonicalRoot: canonicalTmp })
        }
      }
    }

    if (options.daemonVersionsDir && !updateBusy) {
      const canonicalVersions = await resolveSafeRootDir(options.daemonVersionsDir)
      if (canonicalVersions) {
        const entries = await readdir(canonicalVersions).catch(() => [] as string[])
        for (const name of entries) {
          if (!name.startsWith('.install.')) continue
          const full = path.join(canonicalVersions, name)
          const st = await safeLstat(full)
          if (!st || st.isSymbolicLink() || !st.isDirectory()) continue
          if (currentNow - st.mtimeMs < daemonStaleAgeMs) continue
          dirs.push({ dir: full, canonicalRoot: canonicalVersions })
        }
      }
    }

    return { dirs, files }
  }

  async function scanStaleUpdates(): Promise<StorageCategoryStats> {
    const { dirs, files } = await collectStaleUpdateTargets()
    let bytes = files.reduce((sum, item) => sum + item.size, 0)
    let fileCount = files.length
    for (const target of dirs) {
      const measured = await measureSafeDir(target.dir, target.canonicalRoot, options.platform)
      bytes += measured.bytes
      fileCount += measured.fileCount
    }
    return { id: 'staleUpdates', bytes, fileCount, protected: false, cleanable: true }
  }

  async function cleanStaleUpdates(): Promise<StorageCleanItemResult> {
    const before = await scanStaleUpdates()
    const { dirs, files } = await collectStaleUpdateTargets()
    let removedFiles = 0
    for (const target of dirs) {
      const cleaned = await cleanSafeDir(target.dir, target.canonicalRoot, options.platform, true)
      removedFiles += cleaned.removedFiles
    }
    for (const item of files) {
      if (await removeSafeRegularFile(item.filePath, item.canonicalRoot, options.platform)) {
        removedFiles += 1
      }
    }
    const after = await scanStaleUpdates()
    return {
      id: 'staleUpdates',
      beforeBytes: before.bytes,
      afterBytes: after.bytes,
      freedBytes: Math.max(0, before.bytes - after.bytes),
      removedFiles,
      ok: true,
    }
  }

  async function listSearchIndexFiles(): Promise<{
    canonicalUserData: string | null
    active: { filePath: string; size: number }[]
    obsolete: { filePath: string; size: number }[]
  }> {
    const canonicalUserData = await resolveSafeRootDir(options.userDataPath)
    if (!canonicalUserData) return { canonicalUserData: null, active: [], obsolete: [] }
    const stateDir = await resolveSafeSubdir(
      path.join(canonicalUserData, 'state'),
      canonicalUserData,
      options.platform,
    )
    if (!stateDir) return { canonicalUserData, active: [], obsolete: [] }
    const entries = await readdir(stateDir).catch(() => [] as string[])
    const active: { filePath: string; size: number }[] = []
    const obsolete: { filePath: string; size: number }[] = []
    for (const name of entries) {
      const match = SEARCH_INDEX_FILE_RE.exec(name)
      if (!match) continue
      const formatVersion = Number(match[1])
      if (!Number.isSafeInteger(formatVersion) || formatVersion > SEARCH_INDEX_FORMAT) continue
      const full = path.join(stateDir, name)
      const st = await safeLstat(full)
      if (!st || st.isSymbolicLink() || !st.isFile()) continue
      if (formatVersion === SEARCH_INDEX_FORMAT) active.push({ filePath: full, size: st.size })
      else obsolete.push({ filePath: full, size: st.size })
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
    const before = await scanSearchIndex()
    const { canonicalUserData, active, obsolete } = await listSearchIndexFiles()
    let removedFiles = 0
    if (canonicalUserData) {
      for (const item of obsolete) {
        if (await removeSafeRegularFile(item.filePath, canonicalUserData, options.platform)) {
          removedFiles += 1
        }
      }
    }
    try {
      if (options.rebuildSearchIndex) {
        if (active.length > 0 || before.bytes > 0) {
          await options.rebuildSearchIndex()
        }
      } else if (options.allowOfflineSearchDelete && canonicalUserData) {
        for (const item of active) {
          if (await removeSafeRegularFile(item.filePath, canonicalUserData, options.platform)) {
            removedFiles += 1
          }
        }
      }
      const after = await scanSearchIndex()
      return {
        id: 'searchIndex',
        beforeBytes: before.bytes,
        afterBytes: after.bytes,
        freedBytes: Math.max(0, before.bytes - after.bytes),
        removedFiles,
        ok: true,
      }
    } catch (error) {
      const after = await scanSearchIndex()
      return {
        id: 'searchIndex',
        beforeBytes: before.bytes,
        afterBytes: after.bytes,
        freedBytes: Math.max(0, before.bytes - after.bytes),
        removedFiles,
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      }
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
