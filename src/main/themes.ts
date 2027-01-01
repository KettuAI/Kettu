// The themes folder in the data folder: every format 1 file and format 2 package checked in full
// before anything is written, installing from a file, zip, folder or the Marketplace, replacing and
// removing them, per-theme sources, plugin themes, and sync reads/writes.

import { createHash, randomUUID } from 'node:crypto'
import { constants as fsConstants, type BigIntStats } from 'node:fs'
import { lstat, mkdir, open, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, join, posix, sep } from 'node:path'
import type { Readable } from 'node:stream'
import { crc32 } from 'node:zlib'
import type JSZip from 'jszip'
import {
  HANDLE,
  LISTING_ID,
  VERSION,
  type MarketCall,
  type MarketCallAnswer,
  type MarketListing,
  type MarketResults,
  type MarketVersionFiles,
} from '@shared/market-publish'
import { PLUGIN_THEMES_VERSION, pluginOfTheme, type PluginThemeEntry } from '@shared/plugin-themes'
import { PLUGIN_ID } from '@shared/plugins'
import type { HostThemes } from '@shared/remote/host-admin'
import {
  collectThemeCssSvgFilterRefs,
  normalizePackageAssetPath,
  safeThemePackagePath,
  validateThemeCss,
  type ThemeAssetKind,
} from '@shared/theme-css'
import {
  inspectSvgAsset,
  validateThemeAssetBytes,
  validateThemePackage,
  type ThemePackageFile,
  type ThemePackageResult,
  type CheckedThemePackage,
} from '@shared/theme-package'
import { classifyAssetKind, themeAssetKinds } from '@shared/theme-paths'
import {
  isThemePreviewAsset,
  isThemeTweakAssetPath,
  themeAssetMimeType,
  THEME_TWEAK_ASSET_PREFIX,
} from '@shared/theme-protocol'
import {
  allowedKindsForTweakAssetCategory,
  applyThemeOptions,
  buildMergedThemePackage,
  emptyThemeTweak,
  isEmptyThemeTweak,
  mergeThemeWithTweak,
  validateThemeTweak,
  type ThemePackageExportMetadata,
  type ThemeTweak,
  type ThemeTweakAssetCategory,
  type ThemeTweakAssetResult,
  type ThemeTweakRecord,
  type ThemeTweakSaveInput,
  type ThemeTweakSaveResult,
} from '@shared/theme-tweaks'
import type { ComponentId } from '@shared/theme-components/catalog'
import {
  checkComponent,
  COMPONENTS_DIR,
  THEME_COMPONENT_MAX_BYTES,
  type ThemeComponentNote,
  type ThemeComponentProblem,
  type ThemeComponentSource,
} from '@shared/theme-components/files'
import {
  BUILTIN_THEME_ID,
  parseStandaloneThemeFile,
  plainText,
  serializeThemeManifest,
  THEME_ASSET_MAX_BYTES,
  THEME_ID,
  THEME_MAX_BYTES,
  THEME_PACKAGE_MAX_BYTES,
  THEME_PACKAGE_MAX_FILES,
  themeField,
  themeSlug,
  type FailedPluginTheme,
  type InstalledTheme,
  type Theme,
  type ThemeFileError,
  type ThemeGithubSource,
  type ThemeInstallResult,
  type ThemeLoadFailure,
  type ThemeMarketplaceInstallError,
  type ThemeMarketplaceInstallResult,
  type ThemeMarketplaceSource,
  type ThemeSafeModeState,
  type ThemesState,
} from '@shared/themes'
import {
  recoverFolders,
  removeFolder,
  replacedName,
  replaceFolder,
} from '../agent-host/replace-folder'
import { readJsonFile, writeFileAtomic } from './json-file'
import { measureThemePackageBudget, ThemeBudgetCache } from './theme-budget'
import { fileFingerprint, FolderFingerprint, statFingerprint } from './theme-fingerprint'
import { mapMarketFailure, validateVersionFileList } from './theme-market'
import { createLogger, describeError } from './log'
import { isUnread } from './unread-files'
import { noteUnreadThemeSources } from './theme-sources-unread'
import type { ThemesInUse } from './theme-checks'
import { readContents, type ThemeContents } from './theme-contents'

const log = createLogger('themes')

// Fatal, so a file that is not UTF-8 is refused rather than read with replacement characters.
const UTF8 = new TextDecoder('utf-8', { fatal: true })

let appVersion: string | undefined

/** Tells which Kettu this is, so a theme that asks for a newer one is refused. */
export function setThemeAppVersion(version: string): void {
  appVersion = version
}

const UTF8_ENCODER = new TextEncoder()

// Zip entry Unix mode type bits; anything other than a plain file or directory is refused.
const TYPE_BITS = 0o170000
const REGULAR = 0o100000
const DIRECTORY = 0o040000
const MAX_FOLDER_DEPTH = 16
const STAGING_PREFIX = '.staging-'
const isStaging = (name: string): boolean =>
  name.startsWith(STAGING_PREFIX) || replacedName(name) !== null
const OS_JUNK_FILES = new Set(['.ds_store', 'thumbs.db'])

interface DeclaredZipEntry {
  unsafeOriginalName?: string
  _data?: { uncompressedSize?: number; crc32?: number }
}

/** The id a theme's name gives, or `theme-` and a hash of the name when no ASCII is left. */
export function themeId(name: string): string {
  return themeSlug(name) || `theme-${createHash('sha256').update(name).digest('hex').slice(0, 8)}`
}

export type ThemePayload =
  { kind: 'file'; text: string } | { kind: 'package'; files: ThemePackageFile[] }

export type ThemeReadResult =
  | {
      ok: true
      theme: Theme
      ignored: string[]
      hasCss: boolean
      assets: string[]
      components: ComponentId[]
      componentProblems: ThemeComponentProblem[]
      componentNotes: ThemeComponentNote[]
      payload: ThemePayload
    }
  | { ok: false; error: ThemeFileError | { code: 'unreadable' } }

/** Portable representation exchanged with config sync so sync never bypasses ThemeStore. */
export interface SyncThemePackageFile {
  path: string
  dataBase64: string
}

export interface SyncThemeExport {
  id: string
  theme?: Theme
  packageFiles?: SyncThemePackageFile[]
  marketplace?: ThemeMarketplaceSource
}

export type SyncThemeApplyItem =
  | { kind: 'catalog'; id: string; catalogVersion: string }
  | {
      kind: 'custom'
      id: string
      theme: Theme
      packageFiles?: SyncThemePackageFile[]
      marketplace?: ThemeMarketplaceSource
    }

export interface SyncThemeTweakExport {
  themeId: string
  tweak: ThemeTweak
  cssText?: string
  assets?: SyncThemePackageFile[]
}

export interface SyncThemeTweakApplyItem {
  kind: 'tweak'
  themeId: string
  tweak: ThemeTweak
  cssText?: string
  assets?: SyncThemePackageFile[]
}

export interface LoadedThemeTweak {
  tweak: ThemeTweak
  cssText: string | null
  assets: Map<string, ThemeAssetKind>
  totalBytes: number
  fileCount: number
  /** Metadata fingerprint collected during validation to skip unchanged re-reads. */
  fingerprint?: string
}

export type ThemeTweaksFolder = Map<string, LoadedThemeTweak>

/** Bundles validated theme package files into a portable `.zip` archive buffer. */
export async function zipThemePackageFiles(files: readonly ThemePackageFile[]): Promise<Buffer> {
  const { default: JSZip } = await import('jszip')
  const zip = new JSZip()
  for (const file of files) {
    zip.file(file.path, file.data)
  }
  return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' })
}

const READ_CAPPED_CHUNK_BYTES = 64 * 1024
const THEME_SCAN_PARALLEL = 4
const O_NOFOLLOW_FLAG =
  process.platform !== 'win32' && typeof fsConstants.O_NOFOLLOW === 'number'
    ? fsConstants.O_NOFOLLOW
    : 0

export interface CappedReadHandle {
  stat(): Promise<{ isFile(): boolean; size: number }>
  read(
    buffer: Uint8Array,
    offset: number,
    length: number,
    position: number,
  ): Promise<{ bytesRead: number }>
}

/**
 * Reads up to `max` bytes from an open file handle without over-allocating or retaining a larger
 * backing `ArrayBuffer`. Returns `null` when the file holds more than `max` bytes.
 */
export async function readCappedHandle(
  handle: CappedReadHandle,
  max: number,
): Promise<Buffer | null> {
  if (!Number.isFinite(max) || max < 0) return null
  const limit = Math.floor(max)
  const info = await handle.stat()
  if (!info.isFile()) {
    throw Object.assign(new Error('Not a regular file'), { code: 'EINVAL' })
  }
  if (!Number.isSafeInteger(info.size) || info.size < 0 || info.size > limit) return null

  const expected = info.size
  let initial: Buffer | null = null
  let length = 0
  if (expected > 0) {
    initial = Buffer.alloc(expected)
    while (length < expected) {
      const { bytesRead } = await handle.read(initial, length, expected - length, length)
      if (bytesRead === 0) break
      length += bytesRead
    }
    if (length < expected) {
      if (length === 0) return Buffer.alloc(0)
      // File shrank since stat(); copy into an exact-sized Buffer so excess memory is released.
      const compact = Buffer.alloc(length)
      initial.copy(compact, 0, 0, length)
      return compact
    }
  }

  // Probe 1 byte past the stat'd EOF to detect files that grew during the read.
  const probe = Buffer.alloc(1)
  const { bytesRead: extra } = await handle.read(probe, 0, 1, length)
  if (extra === 0) {
    return initial ?? Buffer.alloc(0)
  }

  let total = length + extra
  if (total > limit) return null

  // File grew while still within `limit`: finish reading in bounded chunks.
  const chunks: Buffer[] = []
  if (initial) chunks.push(initial)
  chunks.push(probe)
  while (total <= limit) {
    const toRead = Math.min(READ_CAPPED_CHUNK_BYTES, limit + 1 - total)
    const chunk = Buffer.alloc(toRead)
    let chunkLen = 0
    while (chunkLen < toRead) {
      const { bytesRead } = await handle.read(chunk, chunkLen, toRead - chunkLen, total)
      if (bytesRead === 0) break
      chunkLen += bytesRead
      total += bytesRead
      if (total > limit) return null
    }
    if (chunkLen === 0) break
    chunks.push(chunkLen === toRead ? chunk : chunk.subarray(0, chunkLen))
    if (chunkLen < toRead) break
  }

  const out = Buffer.alloc(total)
  let offset = 0
  for (const chunk of chunks) {
    chunk.copy(out, offset)
    offset += chunk.byteLength
  }
  return out
}

/** The file's bytes, or null when it holds more than `max`. */
export async function readCapped(path: string, max: number): Promise<Buffer | null> {
  if (!Number.isFinite(max) || max < 0) return null
  const handle = await open(path, fsConstants.O_RDONLY | O_NOFOLLOW_FLAG)
  try {
    return await readCappedHandle(handle, max)
  } finally {
    await handle.close()
  }
}

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return []
  const results = new Array<R>(items.length)
  let next = 0
  const run = async (): Promise<void> => {
    while (next < items.length) {
      const index = next++
      results[index] = await worker(items[index]!, index)
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, run))
  return results
}

function isInsideRoot(realRoot: string, realTarget: string): boolean {
  const prefix = realRoot.endsWith(sep) ? realRoot : `${realRoot}${sep}`
  if (process.platform === 'win32') {
    return realTarget.toLowerCase().startsWith(prefix.toLowerCase())
  }
  return realTarget.startsWith(prefix)
}

export async function resolveSafeFileInRoot(
  root: string,
  relativePosixPath: string,
): Promise<string | null> {
  if (!safeThemePackagePath(relativePosixPath)) return null
  try {
    const rootInfo = await lstat(root)
    if (rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) return null
    const parts = relativePosixPath.split('/')
    let current = root
    for (let i = 0; i < parts.length; i++) {
      current = join(current, parts[i]!)
      const info = await lstat(current)
      if (info.isSymbolicLink()) return null
      const isLast = i === parts.length - 1
      if (isLast ? !info.isFile() : !info.isDirectory()) return null
    }
    const [realRoot, realTarget] = await Promise.all([realpath(root), realpath(current)])
    if (!isInsideRoot(realRoot, realTarget)) return null
    return realTarget
  } catch {
    return null
  }
}

function isOsJunk(relativePath: string): boolean {
  const parts = relativePath.split('/')
  if (parts[0] === '__MACOSX') return true
  const base = parts[parts.length - 1]?.toLowerCase() ?? ''
  return OS_JUNK_FILES.has(base)
}

function isZipBytes(data: Buffer): boolean {
  return (
    data.byteLength >= 4 &&
    data[0] === 0x50 &&
    data[1] === 0x4b &&
    ((data[2] === 0x03 && data[3] === 0x04) || (data[2] === 0x05 && data[3] === 0x06))
  )
}

function inflateEntry(entry: JSZip.JSZipObject, budget: number): Promise<Buffer> {
  const expected = (entry as unknown as DeclaredZipEntry)._data?.crc32
  const chunks: Buffer[] = []
  let size = 0
  let crc = 0
  const stream = entry.nodeStream('nodebuffer') as unknown as Readable
  return new Promise<Buffer>((resolve, reject) => {
    stream.on('data', (chunk: Buffer) => {
      size += chunk.byteLength
      if (size > budget) {
        stream.destroy()
        reject(new Error('too-large'))
        return
      }
      crc = crc32(chunk, crc)
      chunks.push(chunk)
    })
    stream.on('error', () => reject(new Error('not-package')))
    stream.on('end', () => {
      // JSZip omits `_data.crc32` for 0-byte entries because it replaces their CompressedObject.
      const validCrc =
        typeof expected === 'number'
          ? expected >>> 0 === crc >>> 0
          : expected === undefined && size === 0
      if (!validCrc) {
        reject(new Error('not-package'))
      } else {
        resolve(Buffer.concat(chunks, size))
      }
    })
  })
}

function readOf(pkg: CheckedThemePackage): Exclude<ThemeReadResult, { ok: false }> {
  return {
    ok: true,
    theme: pkg.theme,
    ignored: pkg.ignored,
    hasCss: pkg.cssText !== null,
    assets: [...pkg.assets.keys()].sort(),
    components: pkg.components.map((component) => component.id),
    componentProblems: pkg.componentProblems,
    componentNotes: pkg.componentNotes,
    payload: { kind: 'package', files: pkg.files },
  }
}

/** Checks a single JSON theme file's bytes, from disk, a device, or the catalog. */
function checkThemeJsonBytes(
  data: Buffer,
  file = 'theme.json',
): Exclude<ThemeReadResult, { ok: false }> | { ok: false; error: ThemeFileError } {
  if (data.byteLength > THEME_MAX_BYTES) {
    return { ok: false, error: { code: 'too-large', file, line: 1 } }
  }
  let text: string
  try {
    text = UTF8.decode(data)
  } catch {
    return { ok: false, error: { code: 'not-json', file, line: 1 } }
  }
  const result = parseStandaloneThemeFile(text, { file })
  if (!result.ok) return result
  return {
    ok: true,
    theme: result.theme,
    ignored: result.ignored,
    hasCss: false,
    assets: [],
    components: [],
    componentProblems: [],
    componentNotes: [],
    payload: { kind: 'file', text },
  }
}

/**
 * Checks a theme `.zip` archive in memory without writing anything. Inspects paths, entry types,
 * counts, and declared sizes before inflating, then streams each entry under a strict byte budget.
 */
export async function checkThemeZipBytes(
  data: Buffer,
): Promise<Exclude<ThemeReadResult, { ok: false }> | { ok: false; error: ThemeFileError }> {
  if (data.byteLength > THEME_PACKAGE_MAX_BYTES) {
    return { ok: false, error: { code: 'too-large', file: 'theme.json', line: 1 } }
  }
  let zip: JSZip
  try {
    const { default: JSZip } = await import('jszip')
    zip = await JSZip.loadAsync(data, { checkCRC32: false })
  } catch {
    return { ok: false, error: { code: 'not-package', file: 'theme.json', line: 1 } }
  }

  const rawEntries: { entry: JSZip.JSZipObject; path: string }[] = []
  let declaredBytes = 0
  const seenRaw = new Set<string>()

  for (const entry of Object.values(zip.files)) {
    const original = (entry as unknown as DeclaredZipEntry).unsafeOriginalName ?? entry.name
    const mode = typeof entry.unixPermissions === 'number' ? entry.unixPermissions & TYPE_BITS : 0
    if (mode !== 0 && mode !== REGULAR && mode !== DIRECTORY) {
      return {
        ok: false,
        error: { code: 'unsafe-path', file: original.slice(0, 200), line: 1 },
      }
    }
    const clean = entry.dir ? original.replace(/\/+$/, '') : original
    if (clean.length === 0) continue
    if (isOsJunk(clean)) continue
    if (!safeThemePackagePath(clean)) {
      return { ok: false, error: { code: 'unsafe-path', file: clean.slice(0, 200), line: 1 } }
    }
    if (entry.dir) continue

    const key = clean.normalize('NFC').toLowerCase()
    if (seenRaw.has(key)) {
      return { ok: false, error: { code: 'unsafe-path', file: clean, line: 1 } }
    }
    seenRaw.add(key)

    if (rawEntries.length >= THEME_PACKAGE_MAX_FILES) {
      return { ok: false, error: { code: 'too-large', file: clean, line: 1 } }
    }
    const rawDeclared = (entry as unknown as DeclaredZipEntry)._data?.uncompressedSize
    if (
      rawDeclared !== undefined &&
      (typeof rawDeclared !== 'number' || !Number.isFinite(rawDeclared) || rawDeclared < 0)
    ) {
      return { ok: false, error: { code: 'not-package', file: clean, line: 1 } }
    }
    const declared = rawDeclared ?? 0
    if (declaredBytes + declared > THEME_PACKAGE_MAX_BYTES) {
      return { ok: false, error: { code: 'too-large', file: clean, line: 1 } }
    }
    declaredBytes += declared
    rawEntries.push({ entry, path: clean })
  }

  if (rawEntries.length === 0) {
    return { ok: false, error: { code: 'not-package', file: 'theme.json', line: 1 } }
  }

  // Unwrap a single top-level folder when the archive wraps the theme directory (e.g. my-theme/theme.json).
  let stripPrefix = ''
  if (!rawEntries.some((item) => item.path === 'theme.json')) {
    const firstTop = rawEntries[0]!.path.split('/')[0]!
    const candidate = `${firstTop}/`
    if (
      rawEntries.every((item) => item.path.startsWith(candidate)) &&
      rawEntries.some((item) => item.path === `${candidate}theme.json`)
    ) {
      stripPrefix = candidate
    }
  }

  const files: ThemePackageFile[] = []
  let inflated = 0
  for (const item of rawEntries) {
    const relPath = stripPrefix ? item.path.slice(stripPrefix.length) : item.path
    const budget = THEME_PACKAGE_MAX_BYTES - inflated
    let bytes: Buffer
    try {
      bytes = await inflateEntry(item.entry, budget)
    } catch (error) {
      const code = (error as Error).message === 'too-large' ? 'too-large' : 'not-package'
      return { ok: false, error: { code, file: relPath, line: 1 } }
    }
    inflated += bytes.byteLength
    files.push({ path: relPath, data: bytes })
  }

  const checked = validateThemePackage(files, { appVersion })
  if (!checked.ok) return checked
  return readOf(checked.pkg)
}

interface ThemeReadCounters {
  filesOpened: number
}

interface DetailedThemeRead {
  result: ThemeReadResult
  fingerprint?: string
}

export interface ThemeRefreshOptions {
  /** Bypass the metadata fingerprint cache and re-read and re-validate every file from disk. */
  force?: boolean
  /**
   * When a refresh is already in flight, queue one follow-up scan instead of joining the earlier
   * scan (used when an external signal such as `plugin-themes.json` just changed).
   */
  rescan?: boolean
}

export interface ThemeRefreshStats {
  forced: boolean
  filesOpened: number
  userThemesRead: number
  userThemesCached: number
  pluginThemesRead: number
  pluginThemesCached: number
  tweaksRead: number
  tweaksCached: number
}

export interface CachedThemeEntry {
  fingerprint: string
  kind: 'file' | 'package'
  installed: InstalledTheme
  packageRoot?: string
  /** Read its files again even when the fingerprint is the same; its edits still go on. */
  reread?: boolean
  /** Checked in an earlier run, so files that changed since are no edit in this one. */
  earlier?: boolean
}

export interface CachedPluginThemeEntry {
  file: string
  pluginId: string
  plugin: string
  fingerprint: string
  installed: InstalledTheme
  packageRoot?: string
  /** What its files held when an earlier run checked them. */
  contents?: ThemeContents
}

interface PluginThemesCache {
  indexFingerprint: string | null
  entries: ReadonlyMap<string, CachedPluginThemeEntry>
  hasFailures: boolean
  contents?: ReadonlyMap<string, ThemeContents> | undefined
  /** Read the index and every file again even when the fingerprints are the same. */
  reread: boolean
}

interface CachedTweakEntry {
  tweakFingerprint: string
  baseFingerprint: string
  loaded: LoadedThemeTweak
}

function compareEntryNames(a: { name: string }, b: { name: string }): number {
  return a.name < b.name ? -1 : a.name > b.name ? 1 : 0
}

async function statPackageFingerprint(root: string): Promise<string | null> {
  try {
    const rootInfo = await lstat(root, { bigint: true })
    if (rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) return null
  } catch {
    return null
  }

  const fingerprint = new FolderFingerprint()
  let fileCount = 0
  let totalBytes = 0

  const walk = async (dir: string, prefix: string, depth: number): Promise<boolean> => {
    if (depth > MAX_FOLDER_DEPTH) return false
    const entries = await readdir(dir, { withFileTypes: true })
    entries.sort(compareEntryNames)

    const fileItems: { relative: string; full: string }[] = []
    const ordered: Array<
      { kind: 'dir'; relative: string; full: string } | { kind: 'file'; index: number }
    > = []

    for (const entry of entries) {
      const relative = prefix === '' ? entry.name : `${prefix}/${entry.name}`
      if (isOsJunk(relative)) continue
      if (entry.isSymbolicLink()) return false
      if (!safeThemePackagePath(relative)) return false
      const full = join(dir, entry.name)
      if (entry.isDirectory()) {
        ordered.push({ kind: 'dir', relative, full })
        continue
      }
      if (!entry.isFile()) return false
      if (fileCount >= THEME_PACKAGE_MAX_FILES) return false
      fileCount += 1
      const index = fileItems.length
      fileItems.push({ relative, full })
      ordered.push({ kind: 'file', index })
    }

    const fileStats = await Promise.all(fileItems.map((item) => lstat(item.full, { bigint: true })))

    for (const item of ordered) {
      if (item.kind === 'dir') {
        fingerprint.folder(item.relative)
        if (!(await walk(item.full, item.relative, depth + 1))) return false
        continue
      }
      const info = fileStats[item.index]!
      if (info.isSymbolicLink() || !info.isFile()) return false
      const size = Number(info.size)
      if (!Number.isSafeInteger(size) || size < 0 || totalBytes + size > THEME_PACKAGE_MAX_BYTES) {
        return false
      }
      totalBytes += size
      fingerprint.file(fileItems[item.index]!.relative, info)
    }
    return true
  }

  try {
    if (!(await walk(root, '', 0))) return null
  } catch {
    return null
  }
  return fingerprint.finish()
}

async function readThemePackageFolderDetailed(
  root: string,
  counters?: ThemeReadCounters,
): Promise<DetailedThemeRead> {
  try {
    const rootInfo = await lstat(root, { bigint: true })
    if (rootInfo.isSymbolicLink()) {
      return {
        result: { ok: false, error: { code: 'unsafe-path', file: basename(root), line: 1 } },
      }
    }
    if (!rootInfo.isDirectory()) {
      return { result: { ok: false, error: { code: 'not-package', file: 'theme.json', line: 1 } } }
    }
  } catch (error) {
    log.warn(`Could not read ${root}: ${describeError(error)}`)
    return { result: { ok: false, error: { code: 'unreadable' } } }
  }

  const files: ThemePackageFile[] = []
  let totalBytes = 0
  const fingerprint = new FolderFingerprint()
  let fingerprintStable = true

  const walkDir = async (
    dir: string,
    prefix: string,
    depth: number,
  ): Promise<ThemeFileError | null> => {
    if (depth > MAX_FOLDER_DEPTH) {
      return { code: 'unsafe-path', file: prefix || 'theme.json', line: 1 }
    }
    const entries = await readdir(dir, { withFileTypes: true })
    entries.sort(compareEntryNames)
    for (const entry of entries) {
      const relative = prefix === '' ? entry.name : `${prefix}/${entry.name}`
      if (isOsJunk(relative)) continue
      if (entry.isSymbolicLink()) {
        return { code: 'unsafe-path', file: relative, line: 1 }
      }
      if (!safeThemePackagePath(relative)) {
        return { code: 'unsafe-path', file: relative.slice(0, 200), line: 1 }
      }
      const full = join(dir, entry.name)
      if (entry.isDirectory()) {
        fingerprint.folder(relative)
        const nested = await walkDir(full, relative, depth + 1)
        if (nested) return nested
        continue
      }
      if (!entry.isFile()) {
        return { code: 'unsafe-path', file: relative, line: 1 }
      }
      if (files.length >= THEME_PACKAGE_MAX_FILES) {
        return { code: 'too-large', file: relative, line: 1 }
      }
      const info = await lstat(full, { bigint: true })
      if (info.isSymbolicLink() || !info.isFile()) {
        return { code: 'unsafe-path', file: relative, line: 1 }
      }
      const declaredSize = Number(info.size)
      if (
        !Number.isSafeInteger(declaredSize) ||
        declaredSize < 0 ||
        totalBytes + declaredSize > THEME_PACKAGE_MAX_BYTES
      ) {
        return { code: 'too-large', file: relative, line: 1 }
      }
      if (counters) counters.filesOpened += 1
      const data = await readCapped(full, THEME_PACKAGE_MAX_BYTES - totalBytes)
      if (!data) {
        return { code: 'too-large', file: relative, line: 1 }
      }
      if (BigInt(data.byteLength) !== info.size) {
        fingerprintStable = false
      }
      fingerprint.file(relative, info)
      totalBytes += data.byteLength
      files.push({ path: relative, data })
    }
    return null
  }

  try {
    const walkError = await walkDir(root, '', 0)
    if (walkError) return { result: { ok: false, error: walkError } }
  } catch (error) {
    log.warn(`Could not read ${root}: ${describeError(error)}`)
    return { result: { ok: false, error: { code: 'unreadable' } } }
  }

  const checked = validateThemePackage(files, { appVersion })
  if (!checked.ok) return { result: checked }
  return {
    result: readOf(checked.pkg),
    ...(fingerprintStable ? { fingerprint: fingerprint.finish() } : {}),
  }
}

/** Reads and validates a theme folder from disk without following symlinks. */
export async function readThemePackageFolder(root: string): Promise<ThemeReadResult> {
  return (await readThemePackageFolderDetailed(root)).result
}

/** Reads a single `.json` theme file from disk (rejecting symlinks). */
async function readSingleJsonThemeDetailed(
  path: string,
  counters?: ThemeReadCounters,
): Promise<DetailedThemeRead> {
  let info: BigIntStats
  try {
    info = await lstat(path, { bigint: true })
    if (info.isSymbolicLink()) {
      return {
        result: { ok: false, error: { code: 'unsafe-path', file: basename(path), line: 1 } },
      }
    }
    if (!info.isFile()) return { result: { ok: false, error: { code: 'unreadable' } } }
  } catch (error) {
    log.warn(`Could not read ${path}: ${describeError(error)}`)
    return { result: { ok: false, error: { code: 'unreadable' } } }
  }
  let data: Buffer | null
  try {
    if (counters) counters.filesOpened += 1
    data = await readCapped(path, THEME_MAX_BYTES)
  } catch (error) {
    log.warn(`Could not read ${path}: ${describeError(error)}`)
    return { result: { ok: false, error: { code: 'unreadable' } } }
  }
  if (!data) {
    return { result: { ok: false, error: { code: 'too-large', file: basename(path), line: 1 } } }
  }
  const result = checkThemeJsonBytes(data, basename(path))
  return {
    result,
    ...(BigInt(data.byteLength) === info.size ? { fingerprint: fileFingerprint(info) } : {}),
  }
}

/**
 * Reads and validates any theme install source from disk: a format 1/2 `.json` file, a `.zip`
 * theme package, or a theme package folder.
 */
export async function readThemeFile(path: string): Promise<ThemeReadResult> {
  let info
  try {
    info = await lstat(path)
  } catch (error) {
    log.warn(`Could not read ${path}: ${describeError(error)}`)
    return { ok: false, error: { code: 'unreadable' } }
  }
  if (info.isSymbolicLink()) {
    return { ok: false, error: { code: 'unsafe-path', file: basename(path), line: 1 } }
  }
  if (info.isDirectory()) return readThemePackageFolder(path)
  if (!info.isFile()) return { ok: false, error: { code: 'unreadable' } }

  if (path.toLowerCase().endsWith('.zip')) {
    let data: Buffer | null
    try {
      data = await readCapped(path, THEME_PACKAGE_MAX_BYTES)
    } catch (error) {
      log.warn(`Could not read ${path}: ${describeError(error)}`)
      return { ok: false, error: { code: 'unreadable' } }
    }
    if (!data) return { ok: false, error: { code: 'too-large', file: basename(path), line: 1 } }
    return checkThemeZipBytes(data)
  }

  let data: Buffer | null
  try {
    data = await readCapped(path, THEME_MAX_BYTES)
  } catch (error) {
    log.warn(`Could not read ${path}: ${describeError(error)}`)
    return { ok: false, error: { code: 'unreadable' } }
  }
  if (!data) return { ok: false, error: { code: 'too-large', file: basename(path), line: 1 } }
  if (isZipBytes(data)) return checkThemeZipBytes(data)
  return checkThemeJsonBytes(data, basename(path))
}

/** Checks a theme file's text as a device sent it, held to a file's size. */
export function checkThemeText(text: string, file = 'theme.json'): ThemeReadResult {
  const data = Buffer.from(text, 'utf8')
  if (data.byteLength > THEME_MAX_BYTES) {
    return { ok: false, error: { code: 'too-large', file, line: 1 } }
  }
  return checkThemeJsonBytes(data, file)
}

const DOWNLOAD_PARALLEL = 4

/** Checks files downloaded from a Marketplace theme listing as a package, zip, or single JSON. */
async function checkMarketplaceThemeFiles(
  files: readonly ThemePackageFile[],
): Promise<Exclude<ThemeReadResult, { ok: false }> | { ok: false; error: ThemeFileError }> {
  if (files.length === 0) {
    return { ok: false, error: { code: 'not-package', file: 'theme.json', line: 1 } }
  }
  if (files.some((file) => file.path === 'theme.json')) {
    const checked = validateThemePackage(files, { appVersion })
    if (!checked.ok) return checked
    return readOf(checked.pkg)
  }
  if (files.length === 1) {
    const only = files[0]!
    const data = Buffer.from(only.data)
    if (only.path.toLowerCase().endsWith('.zip') || isZipBytes(data)) {
      return checkThemeZipBytes(data)
    }
    if (only.path.toLowerCase().endsWith('.json')) {
      return checkThemeJsonBytes(data, basename(only.path))
    }
  }
  return { ok: false, error: { code: 'not-package', file: 'theme.json', line: 1 } }
}

function describeFailure(failure: ThemeLoadFailure): string {
  if (failure.code !== 'invalid') return failure.code
  const { error } = failure
  const where = error.file ? ` at ${error.file}${error.line ? `:${error.line}` : ''}` : ''
  if ('path' in error) return `${error.code} (${error.path})${where}`
  if ('variant' in error) return `${error.code} (${error.variant})${where}`
  if ('asset' in error) return `${error.code} (${error.asset})${where}`
  if ('rule' in error) return `${error.code} (${error.rule})${where}`
  return `${error.code}${where}`
}

function toInstalled(id: string, result: Exclude<ThemeReadResult, { ok: false }>): InstalledTheme {
  return {
    id,
    theme: result.theme,
    ignored: result.ignored,
    ...(result.hasCss ? { hasCss: true } : {}),
    ...(result.assets.length > 0 ? { assets: result.assets } : {}),
    ...(result.components.length > 0 ? { components: result.components } : {}),
    ...(result.componentProblems.length > 0 ? { componentProblems: result.componentProblems } : {}),
    ...(result.componentNotes.length > 0 ? { componentNotes: result.componentNotes } : {}),
  }
}

/** What the folder holds: the themes that pass the check, by name, and why the others fail. */
export interface ThemeFolder {
  installed: InstalledTheme[]
  failed: Map<string, ThemeLoadFailure>
  /** Metadata fingerprints of the files among `failed` that were read and are no valid theme. */
  failedFingerprints?: Map<string, string>
  /** Disk layout for each known theme id (`<id>.json` vs `<id>/`). */
  layouts?: Map<string, 'file' | 'package'>
  /** Validated on-disk package root directory for each folder-based theme id. */
  packageRoots?: Map<string, string>
  /** Plugin themes that failed validation, with plugin metadata for visible display. */
  failedPlugins?: FailedPluginTheme[]
  /** Metadata fingerprints for validated entries, used to skip unchanged re-reads. */
  fingerprints?: Map<string, string>
  /** Metadata fingerprint of `plugin-themes.json` (or `'enoent'` when absent). */
  indexFingerprint?: string | null
  /** Validated plugin index entries keyed by theme id, used to avoid re-reading an unchanged index. */
  pluginEntries?: Map<string, PluginThemeEntry>
  /** What plugins' themes held when last read, kept for those that are off, gone or broken now. */
  contents?: Map<string, ThemeContents>
  /** Set when `readdir(dir)` failed with a non-ENOENT error so callers never wipe known themes. */
  dirReadError?: boolean
}

/**
 * Reads every `<id>.json` and `<id>/` package in the folder, or those in `only`; a missing folder
 * holds no themes.
 */
export async function readThemeFolder(
  dir: string,
  cache?: ReadonlyMap<string, CachedThemeEntry>,
  stats?: { read: number; cached: number; counters?: ThemeReadCounters },
  last?: Pick<ThemeFolder, 'failed' | 'failedFingerprints'> & { reread?: boolean },
  only?: ReadonlySet<string>,
): Promise<ThemeFolder> {
  const layouts = new Map<string, 'file' | 'package'>()
  const packageRoots = new Map<string, string>()
  const fingerprints = new Map<string, string>()
  const folder: ThemeFolder = {
    installed: [],
    failed: new Map(),
    failedFingerprints: new Map(),
    layouts,
    packageRoots,
    fingerprints,
  }
  let entries
  await recoverFolders(dir)
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      log.warn(`Could not read ${dir}: ${describeError(error)}`)
      folder.dirReadError = true
    }
    return folder
  }

  const candidates = new Map<
    string,
    { kind: 'file' | 'package'; fullPath: string; label: string }
  >()
  for (const entry of entries) {
    if (isStaging(entry.name) || OS_JUNK_FILES.has(entry.name.toLowerCase())) {
      continue
    }
    if (only && !only.has(entry.name.replace(/\.json$/, ''))) continue
    if (entry.isSymbolicLink()) {
      log.warn(`Skipped themes/${entry.name}: symlinks are not allowed`)
      continue
    }
    if (entry.isDirectory()) {
      const id = entry.name
      if (!THEME_ID.test(id) || id === BUILTIN_THEME_ID) {
        log.warn(`Skipped themes/${entry.name}: its name is not a theme id`)
        continue
      }
      if (candidates.has(id)) {
        log.warn(`Skipped themes/${id}.json: themes/${id}/ package takes precedence`)
      }
      candidates.set(id, { kind: 'package', fullPath: join(dir, id), label: `${id}/` })
      continue
    }
    if (entry.isFile() && entry.name.endsWith('.json')) {
      const id = entry.name.slice(0, -'.json'.length)
      if (!THEME_ID.test(id) || id === BUILTIN_THEME_ID) {
        log.warn(`Skipped themes/${entry.name}: its name is not a theme id`)
        continue
      }
      if (candidates.has(id)) {
        log.warn(`Skipped themes/${entry.name}: themes/${id}/ package takes precedence`)
        continue
      }
      candidates.set(id, { kind: 'file', fullPath: join(dir, entry.name), label: entry.name })
      continue
    }
    log.warn(`Skipped themes/${entry.name}: its name is not a theme id`)
  }

  const list = [...candidates.entries()]
  const summaries = await mapWithConcurrency(
    list,
    THEME_SCAN_PARALLEL,
    async ([id, item]): Promise<
      | { ok: true; installed: InstalledTheme; fingerprint?: string }
      | { ok: false; failure: ThemeLoadFailure; fingerprint?: string | undefined }
    > => {
      const failedBefore = last?.failed.get(id)
      const failedAs = last?.failedFingerprints?.get(id)
      if (item.kind === 'file' && failedBefore && failedAs && !last?.reread) {
        if ((await statFingerprint(item.fullPath)) === failedAs) {
          return { ok: false, failure: failedBefore, fingerprint: failedAs }
        }
      }
      const cached = cache?.get(id)
      if (cached && !cached.reread && cached.kind === item.kind) {
        const fp =
          item.kind === 'package'
            ? await statPackageFingerprint(item.fullPath)
            : await statFingerprint(item.fullPath)
        if (fp !== null && fp === cached.fingerprint) {
          if (stats) stats.cached += 1
          return { ok: true, installed: cached.installed, fingerprint: fp }
        }
      }
      if (stats) stats.read += 1
      const detailed =
        item.kind === 'package'
          ? await readThemePackageFolderDetailed(item.fullPath, stats?.counters)
          : await readSingleJsonThemeDetailed(item.fullPath, stats?.counters)
      if (detailed.result.ok) {
        const edited =
          cached !== undefined && !cached.earlier && cached.fingerprint !== detailed.fingerprint
        const edits = (cached?.installed.edits ?? 0) + (edited ? 1 : 0)
        // Drop `result.payload` immediately so scanning many themes does not retain every
        // package's file buffers in memory until the whole folder finishes.
        return {
          ok: true,
          installed: {
            ...toInstalled(id, detailed.result),
            ...(edits > 0 ? { edits } : {}),
          },
          ...(detailed.fingerprint ? { fingerprint: detailed.fingerprint } : {}),
        }
      }
      const failure: ThemeLoadFailure =
        detailed.result.error.code === 'unreadable'
          ? { code: 'unreadable' }
          : { code: 'invalid', error: detailed.result.error }
      return { ok: false, failure, fingerprint: detailed.fingerprint }
    },
  )
  list.forEach(([id, item], i) => {
    layouts.set(id, item.kind)
    const summary = summaries[i]!
    if (summary.ok) {
      if (item.kind === 'package') packageRoots.set(id, item.fullPath)
      if (summary.fingerprint) fingerprints.set(id, summary.fingerprint)
      folder.installed.push(summary.installed)
      return
    }
    folder.failed.set(id, summary.failure)
    if (summary.fingerprint) folder.failedFingerprints?.set(id, summary.fingerprint)
    const reason = describeFailure(summary.failure)
    const before = last?.failed.get(id)
    if (before && describeFailure(before) === reason) return
    log.warn(`Skipped themes/${item.label}: ${reason}`)
  })
  folder.installed.sort(
    (a, b) => a.theme.name.localeCompare(b.theme.name) || a.id.localeCompare(b.id),
  )
  return folder
}

/** What the folders say of the themes, or of those in `only`. */
const snapshot = (
  only: ReadonlySet<string> | undefined,
  tweaks: ThemeTweaksFolder,
  ...folders: ThemeFolder[]
) =>
  JSON.stringify([
    folders.map((folder) => [
      folder.installed.filter(({ id }) => !only || only.has(id)),
      [...folder.failed].filter(([id]) => !only || only.has(id)),
      (folder.failedPlugins ?? []).filter(({ id }) => !only || only.has(id)),
    ]),
    [...tweaks.entries()]
      .filter(([id]) => !only || only.has(id))
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([id, entry]) => [
        id,
        entry.tweak,
        entry.cssText !== null,
        [...entry.assets.keys()].sort(),
      ]),
  ])

function safeTweakAssetFileName(rawName: string): string {
  const base = basename(rawName)
  const dot = base.lastIndexOf('.')
  const ext = dot > 0 ? base.slice(dot).toLowerCase() : ''
  const rawStem = dot > 0 ? base.slice(0, dot) : base
  const cleanStem = rawStem
    .normalize('NFKD')
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32)
  const suffix = randomUUID().replace(/-/g, '').slice(0, 8)
  return `${cleanStem || 'asset'}-${suffix}${ext}`
}

async function loadSvgFilterIds(
  cssText: string,
  availableAssets: ReadonlyMap<string, ThemeAssetKind>,
  readSvgBytes: (assetPath: string) => Promise<Uint8Array | null>,
  options: { requireAllBaseAssets?: boolean } = {},
): Promise<Map<string, ReadonlySet<string>> | undefined> {
  let refs
  try {
    refs = collectThemeCssSvgFilterRefs(cssText)
  } catch {
    return undefined
  }
  if (refs.length === 0) return undefined
  if (
    options.requireAllBaseAssets === false &&
    refs.some((ref) => !isThemeTweakAssetPath(ref.asset))
  ) {
    return undefined
  }
  const uniqueAssets = [...new Set(refs.map((ref) => ref.asset))]
  const filterIds = new Map<string, ReadonlySet<string>>()
  await Promise.all(
    uniqueAssets.map(async (assetPath) => {
      if (availableAssets.get(assetPath) !== 'svg') return
      const bytes = await readSvgBytes(assetPath)
      if (!bytes || bytes.byteLength > THEME_ASSET_MAX_BYTES.svg) return
      const inspected = inspectSvgAsset(assetPath, bytes, { availableAssets })
      if (inspected.ok && inspected.info.filterIds.size > 0) {
        filterIds.set(assetPath, inspected.info.filterIds)
      }
    }),
  )
  return filterIds
}

async function readThemeTweakEntry(
  dir: string,
  baseTheme?: InstalledTheme | null,
  baseRoot?: string | null,
  counters?: ThemeReadCounters,
): Promise<LoadedThemeTweak | null> {
  try {
    const info = await lstat(dir, { bigint: true })
    if (info.isSymbolicLink() || !info.isDirectory()) return null
  } catch {
    return null
  }

  let totalBytes = 0
  let fileCount = 0
  const fingerprint = new FolderFingerprint()
  let fingerprintStable = true
  const textFiles: { tweakJson: string | null; css: string | null } = {
    tweakJson: null,
    css: null,
  }
  const assets = new Map<string, ThemeAssetKind>()
  const tweakSvgBytes = new Map<string, Uint8Array>()

  const walk = async (currentDir: string, prefix: string, depth: number): Promise<boolean> => {
    if (depth > MAX_FOLDER_DEPTH) return false
    const entries = await readdir(currentDir, { withFileTypes: true })
    entries.sort(compareEntryNames)
    for (const entry of entries) {
      const relative = prefix === '' ? entry.name : `${prefix}/${entry.name}`
      if (isOsJunk(relative)) continue
      if (entry.isSymbolicLink() || !safeThemePackagePath(relative)) return false
      const full = join(currentDir, entry.name)
      if (entry.isDirectory()) {
        fingerprint.folder(relative)
        if (!(await walk(full, relative, depth + 1))) return false
        continue
      }
      if (!entry.isFile()) return false
      if (fileCount >= THEME_PACKAGE_MAX_FILES) return false
      const stat = await lstat(full, { bigint: true })
      if (stat.isSymbolicLink() || !stat.isFile()) return false
      const declaredSize = Number(stat.size)
      if (
        !Number.isSafeInteger(declaredSize) ||
        declaredSize < 0 ||
        totalBytes + declaredSize > THEME_PACKAGE_MAX_BYTES
      ) {
        return false
      }

      if (relative === 'tweak.json') {
        if (counters) counters.filesOpened += 1
        const bytes = await readCapped(full, THEME_MAX_BYTES)
        if (!bytes) return false
        if (BigInt(bytes.byteLength) !== stat.size) fingerprintStable = false
        fingerprint.file(relative, stat)
        totalBytes += bytes.byteLength
        fileCount += 1
        try {
          textFiles.tweakJson = UTF8.decode(bytes)
        } catch {
          return false
        }
        continue
      }
      if (relative === 'theme.css') {
        if (counters) counters.filesOpened += 1
        const bytes = await readCapped(full, THEME_ASSET_MAX_BYTES.css)
        if (!bytes) return false
        if (BigInt(bytes.byteLength) !== stat.size) fingerprintStable = false
        fingerprint.file(relative, stat)
        totalBytes += bytes.byteLength
        fileCount += 1
        try {
          textFiles.css = UTF8.decode(bytes)
        } catch {
          return false
        }
        continue
      }
      if (isThemeTweakAssetPath(relative)) {
        if (counters) counters.filesOpened += 1
        const bytes = await readCapped(full, THEME_PACKAGE_MAX_BYTES - totalBytes)
        if (!bytes) return false
        if (BigInt(bytes.byteLength) !== stat.size) fingerprintStable = false
        fingerprint.file(relative, stat)
        const checked = validateThemeAssetBytes(relative, bytes)
        if (!checked.ok) return false
        totalBytes += bytes.byteLength
        fileCount += 1
        assets.set(relative, checked.kind)
        if (checked.kind === 'svg') tweakSvgBytes.set(relative, bytes)
        continue
      }
      return false
    }
    return true
  }

  try {
    if (!(await walk(dir, '', 0))) return null
  } catch (error) {
    log.warn(`Could not read theme tweaks at ${dir}: ${describeError(error)}`)
    return null
  }

  if (fileCount === 0) return null

  const availableAssets = new Map<string, ThemeAssetKind>(assets)
  if (baseTheme) {
    for (const asset of baseTheme.assets ?? []) {
      const kind = classifyAssetKind(asset)
      if (kind && !availableAssets.has(asset)) availableAssets.set(asset, kind)
    }
  }

  const rawCss = textFiles.css
  const manifestSource = textFiles.tweakJson ?? `${JSON.stringify(emptyThemeTweak())}\n`
  const svgFilterIds =
    rawCss && rawCss.trim().length > 0
      ? await loadSvgFilterIds(
          rawCss,
          availableAssets,
          async (assetPath) => {
            if (isThemeTweakAssetPath(assetPath)) return tweakSvgBytes.get(assetPath) ?? null
            if (!baseRoot) return null
            const resolved = await resolveSafeFileInRoot(baseRoot, assetPath)
            if (!resolved) return null
            if (counters) counters.filesOpened += 1
            return readCapped(resolved, THEME_ASSET_MAX_BYTES.svg).catch(() => null)
          },
          { requireAllBaseAssets: baseTheme === null || Boolean(baseRoot) },
        )
      : undefined
  const validateOpts =
    baseTheme !== undefined
      ? { baseTheme: baseTheme?.theme ?? null, availableAssets }
      : { tweakAssets: assets }

  const validatedWithCss = validateThemeTweak(manifestSource, {
    ...validateOpts,
    cssText: rawCss,
    ...(svgFilterIds !== undefined ? { svgFilterIds } : {}),
  })
  if (validatedWithCss.ok) {
    const cleanCss = rawCss && rawCss.trim().length > 0 ? rawCss : null
    if (isEmptyThemeTweak(validatedWithCss.tweak) && cleanCss === null && assets.size === 0) {
      return null
    }
    return {
      tweak: validatedWithCss.tweak,
      cssText: cleanCss,
      assets,
      totalBytes,
      fileCount,
      ...(fingerprintStable ? { fingerprint: fingerprint.finish() } : {}),
    }
  }

  // If a base theme update removed an asset referenced by tweak CSS, keep valid manifest tweaks.
  if (rawCss && validatedWithCss.error.file === 'theme.css') {
    const manifestOnly = validateThemeTweak(manifestSource, validateOpts)
    if (manifestOnly.ok) {
      log.warn(`Skipped invalid tweak CSS in ${dir}: ${validatedWithCss.error.code}`)
      if (isEmptyThemeTweak(manifestOnly.tweak) && assets.size === 0) return null
      return {
        tweak: manifestOnly.tweak,
        cssText: null,
        assets,
        totalBytes,
        fileCount,
      }
    }
  }

  log.warn(`Skipped invalid theme tweaks in ${dir}: ${validatedWithCss.error.code}`)
  return null
}

/**
 * Reads every validated per-theme tweak directory under `tweaksDir` (including built-in `kettu`),
 * or those of the themes in `only`.
 */
export async function readThemeTweaksFolder(
  tweaksDir: string,
  baseLookup?: (id: string) => InstalledTheme | null,
  baseRootLookup?: (id: string) => string | null,
  cache?: ReadonlyMap<string, CachedTweakEntry>,
  baseFingerprintLookup?: (id: string) => string | null,
  stats?: { read: number; cached: number; counters?: ThemeReadCounters },
  only?: ReadonlySet<string>,
): Promise<ThemeTweaksFolder> {
  const map: ThemeTweaksFolder = new Map()
  let entries
  await recoverFolders(tweaksDir)
  try {
    entries = await readdir(tweaksDir, { withFileTypes: true })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      log.warn(`Could not read ${tweaksDir}: ${describeError(error)}`)
    }
    return map
  }

  const dirs: { id: string; fullPath: string }[] = []
  for (const entry of entries) {
    if (isStaging(entry.name) || OS_JUNK_FILES.has(entry.name.toLowerCase())) {
      continue
    }
    if (entry.isSymbolicLink() || !entry.isDirectory()) continue
    if (!THEME_ID.test(entry.name) || (only && !only.has(entry.name))) continue
    dirs.push({ id: entry.name, fullPath: join(tweaksDir, entry.name) })
  }

  const results = await mapWithConcurrency(dirs, THEME_SCAN_PARALLEL, async ({ id, fullPath }) => {
    const cached = cache?.get(id)
    if (cached) {
      const baseFp = id === BUILTIN_THEME_ID ? 'builtin' : (baseFingerprintLookup?.(id) ?? null)
      if (baseFp !== null && baseFp === cached.baseFingerprint) {
        const tweakFp = await statPackageFingerprint(fullPath)
        if (tweakFp !== null && tweakFp === cached.tweakFingerprint) {
          if (stats) stats.cached += 1
          return cached.loaded
        }
      }
    }
    if (stats) stats.read += 1
    if (id === BUILTIN_THEME_ID) {
      return readThemeTweakEntry(fullPath, null, null, stats?.counters)
    }
    const base = baseLookup ? baseLookup(id) : undefined
    const baseRoot = baseRootLookup ? baseRootLookup(id) : undefined
    return readThemeTweakEntry(fullPath, base ?? undefined, baseRoot, stats?.counters)
  })
  dirs.forEach(({ id }, i) => {
    const loaded = results[i]
    if (loaded) map.set(id, loaded)
  })
  return map
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** A full path on `platform`: drive or UNC on Windows (not `\x`), rooted on POSIX. */
export function isFullPath(value: string, platform: NodeJS.Platform = process.platform): boolean {
  if (platform !== 'win32') return posix.isAbsolute(value)
  return /^[A-Za-z]:[\\/]/.test(value) || /^[\\/]{2}[^\\/]/.test(value)
}

/** The entries of the plugin themes index that are well formed, each id once. */
function pluginThemeEntries(
  value: unknown,
  platform: NodeJS.Platform = process.platform,
): PluginThemeEntry[] {
  if (!isRecord(value) || value['version'] !== PLUGIN_THEMES_VERSION) return []
  const list = value['themes']
  if (!Array.isArray(list)) return []
  const seen = new Set<string>()
  return list.flatMap((raw: unknown): PluginThemeEntry[] => {
    if (!isRecord(raw)) return []
    const { id, pluginId, file } = raw
    const plugin = plainText(raw['plugin'], 100)
    if (
      typeof id !== 'string' ||
      typeof pluginId !== 'string' ||
      typeof file !== 'string' ||
      plugin === null ||
      !PLUGIN_ID.test(pluginId) ||
      // The id a plugin's theme has, which no theme installed from a file can have.
      !id.startsWith(`${pluginId}--`) ||
      !THEME_ID.test(id) ||
      !isFullPath(file, platform) ||
      seen.has(id)
    ) {
      return []
    }
    seen.add(id)
    return [{ id, pluginId, plugin, file }]
  })
}

/**
 * Reads the themes the plugins that are on bring, from the index the agent host keeps. Folder
 * themes (`.../theme.json`) and single-file themes go through the exact same checks as user
 * installs, and broken ones are kept in `failedPlugins` so UI surfaces them instead of only logging.
 * With `only`, just those themes are read.
 */
export async function readPluginThemes(
  indexFile: string,
  platform: NodeJS.Platform = process.platform,
  cache?: PluginThemesCache,
  stats?: { read: number; cached: number; counters?: ThemeReadCounters },
  only?: ReadonlySet<string>,
): Promise<ThemeFolder> {
  const failedPlugins: FailedPluginTheme[] = []
  const packageRoots = new Map<string, string>()
  const fingerprints = new Map<string, string>()
  const pluginEntries = new Map<string, PluginThemeEntry>()
  const contents = new Map(cache?.contents)
  const indexFp = await statFingerprint(indexFile, 'enoent')
  const folder: ThemeFolder = {
    installed: [],
    failed: new Map(),
    packageRoots,
    failedPlugins,
    fingerprints,
    indexFingerprint: indexFp,
    pluginEntries,
    contents,
  }
  if (indexFp === 'enoent') return folder

  let entries: PluginThemeEntry[]
  if (
    cache &&
    !cache.reread &&
    indexFp !== null &&
    cache.indexFingerprint !== null &&
    indexFp === cache.indexFingerprint &&
    !cache.hasFailures
  ) {
    entries = [...cache.entries.entries()].map(([id, cached]) => ({
      id,
      pluginId: cached.pluginId,
      plugin: cached.plugin,
      file: cached.file,
    }))
  } else {
    if (stats?.counters) stats.counters.filesOpened += 1
    const read = await readJsonFile(indexFile)
    if (read.kind === 'unreadable') log.warn(`plugin-themes.json is unreadable: ${read.reason}`)
    if (read.kind !== 'ok') {
      folder.indexFingerprint = read.kind === 'missing' ? 'enoent' : null
      return folder
    }
    entries = pluginThemeEntries(read.value, platform)
  }
  if (only) entries = entries.filter(({ id }) => only.has(id))

  const isPackageEntry = (file: string): boolean =>
    basename(file) === 'theme.json' && basename(dirname(file)) !== 'themes'
  const summaries = await mapWithConcurrency(
    entries,
    THEME_SCAN_PARALLEL,
    async (
      entry,
    ): Promise<
      | { ok: true; installed: InstalledTheme; fingerprint?: string }
      | { ok: false; failure: ThemeLoadFailure }
    > => {
      const isPkg = isPackageEntry(entry.file)
      const cached = cache?.entries.get(entry.id)
      if (
        cached &&
        !cache?.reread &&
        cached.file === entry.file &&
        cached.pluginId === entry.pluginId &&
        cached.plugin === entry.plugin
      ) {
        const fp = isPkg
          ? await statPackageFingerprint(dirname(entry.file))
          : await statFingerprint(entry.file)
        if (fp !== null && fp === cached.fingerprint) {
          if (stats) stats.cached += 1
          if (cached.contents) contents.set(entry.id, cached.contents)
          return { ok: true, installed: cached.installed, fingerprint: fp }
        }
      }
      if (stats) stats.read += 1
      const detailed = isPkg
        ? await readThemePackageFolderDetailed(dirname(entry.file), stats?.counters)
        : await readSingleJsonThemeDetailed(entry.file, stats?.counters)
      const plugin = { id: entry.pluginId, title: entry.plugin }
      if (detailed.result.ok) {
        const held = readContents(detailed.result.payload, contents.get(entry.id))
        contents.set(entry.id, held)
        return {
          ok: true,
          installed: {
            ...toInstalled(entry.id, detailed.result),
            plugin,
            ...(held.edits > 0 ? { edits: held.edits } : {}),
          },
          ...(detailed.fingerprint ? { fingerprint: detailed.fingerprint } : {}),
        }
      }
      const failure: ThemeLoadFailure =
        detailed.result.error.code === 'unreadable'
          ? { code: 'unreadable' }
          : { code: 'invalid', error: detailed.result.error }
      return { ok: false, failure }
    },
  )
  entries.forEach((entry, i) => {
    const summary = summaries[i]!
    const plugin = { id: entry.pluginId, title: entry.plugin }
    if (summary.ok) {
      if (isPackageEntry(entry.file)) packageRoots.set(entry.id, dirname(entry.file))
      if (summary.fingerprint) fingerprints.set(entry.id, summary.fingerprint)
      pluginEntries.set(entry.id, entry)
      folder.installed.push(summary.installed)
      return
    }
    folder.failed.set(entry.id, summary.failure)
    failedPlugins.push({ id: entry.id, plugin, failure: summary.failure })
    log.warn(`Skipped the plugin theme ${entry.id}: ${describeFailure(summary.failure)}`)
  })
  folder.installed.sort(
    (a, b) => a.theme.name.localeCompare(b.theme.name) || a.id.localeCompare(b.id),
  )
  failedPlugins.sort(
    (a, b) => a.plugin.title.localeCompare(b.plugin.title) || a.id.localeCompare(b.id),
  )
  return folder
}

/** Where installed themes came from: Marketplace origins, GitHub origins, plus legacy catalog records. */
export interface ThemeSources {
  catalog: Map<string, string>
  marketplace: Map<string, ThemeMarketplaceSource>
  github: Map<string, ThemeGithubSource>
}

export function emptyThemeSources(): ThemeSources {
  return { catalog: new Map(), marketplace: new Map(), github: new Map() }
}

const GITHUB_COMMIT = /^[0-9a-f]{40}$/
const GITHUB_REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/

function parseGithubThemeSource(value: unknown): ThemeGithubSource | null {
  if (!isRecord(value)) return null
  const url = value['url']
  const repo = value['repo']
  if (typeof url !== 'string' || typeof repo !== 'string') return null
  if (url.length === 0 || url.length > 512 || !url.startsWith('https://github.com/')) return null
  if (!GITHUB_REPO.test(repo)) return null
  const ref =
    typeof value['ref'] === 'string' && value['ref'].length > 0 && value['ref'].length <= 200
      ? value['ref']
      : undefined
  const subpath =
    typeof value['subpath'] === 'string' &&
    value['subpath'].length > 0 &&
    value['subpath'].length <= 512
      ? value['subpath']
      : undefined
  const commit =
    typeof value['commit'] === 'string' && GITHUB_COMMIT.test(value['commit'])
      ? value['commit']
      : undefined
  return {
    url,
    repo,
    ...(ref ? { ref } : {}),
    ...(subpath ? { subpath } : {}),
    ...(commit ? { commit } : {}),
  }
}

function parseMarketplaceSource(value: unknown): ThemeMarketplaceSource | null {
  if (!isRecord(value)) return null
  const listingId = value['listingId']
  const version = value['version']
  if (
    typeof listingId !== 'string' ||
    !LISTING_ID.test(listingId) ||
    typeof version !== 'string' ||
    !VERSION.test(version)
  ) {
    return null
  }
  const rawHandle = value['handle']
  const handle = typeof rawHandle === 'string' && HANDLE.test(rawHandle) ? rawHandle : undefined
  return {
    listingId,
    version,
    ...(handle ? { handle } : {}),
    ...(value['official'] === true ? { official: true } : {}),
  }
}

/** Reads `theme-sources.json`; a missing or unreadable file counts every theme as a file theme. */
export async function readThemeSources(path: string): Promise<ThemeSources> {
  const sources = emptyThemeSources()
  const read = await readJsonFile(path)
  if (read.kind === 'unreadable') log.warn(`theme-sources.json is unreadable: ${read.reason}`)
  if (read.kind === 'failed') noteUnreadThemeSources(path, read.reason, sources, readThemeSources)
  if (read.kind !== 'ok') return sources
  const { value } = read
  if (!isRecord(value) || value['version'] !== 1) {
    log.warn('theme-sources.json is invalid; every theme counts as installed from a file')
    return sources
  }
  if (isRecord(value['catalog'])) {
    for (const [id, version] of Object.entries(value['catalog'])) {
      const checked = themeField('version', version)
      if (THEME_ID.test(id) && checked !== null) sources.catalog.set(id, checked)
    }
  }
  if (isRecord(value['marketplace'])) {
    for (const [id, raw] of Object.entries(value['marketplace'])) {
      const parsed = parseMarketplaceSource(raw)
      if (THEME_ID.test(id) && parsed !== null) sources.marketplace.set(id, parsed)
    }
  }
  if (isRecord(value['github'])) {
    for (const [id, raw] of Object.entries(value['github'])) {
      const parsed = parseGithubThemeSource(raw)
      if (THEME_ID.test(id) && parsed !== null) sources.github.set(id, parsed)
    }
  }
  return sources
}

async function writeThemePayload(
  dir: string,
  id: string,
  payload: ThemePayload,
  onBackupMoved?: () => void | Promise<void>,
): Promise<void> {
  await mkdir(dir, { recursive: true })
  const jsonPath = join(dir, `${id}.json`)
  const pkgPath = join(dir, id)
  if (payload.kind === 'file') {
    await writeFileAtomic(jsonPath, payload.text)
    await removeFolder(pkgPath)
    return
  }

  const staging = join(dir, `${STAGING_PREFIX}${randomUUID()}`)
  try {
    await mkdir(staging, { recursive: true })
    for (const file of payload.files) {
      const target = join(staging, ...file.path.split('/'))
      await mkdir(dirname(target), { recursive: true })
      await writeFile(target, file.data)
    }
    await replaceFolder(staging, pkgPath, onBackupMoved)
    await rm(jsonPath, { force: true }).catch(() => {})
  } catch (error) {
    await rm(staging, { recursive: true, force: true }).catch(() => {})
    throw error
  }
}

function samePayload(a: ThemePayload, b: ThemePayload): boolean {
  if (a.kind === 'file' || b.kind === 'file') {
    return a.kind === 'file' && b.kind === 'file' && a.text === b.text
  }
  const files = new Map(a.files.map((file) => [file.path, file.data]))
  return (
    files.size === b.files.length &&
    b.files.every((file) => {
      const data = files.get(file.path)
      return data !== undefined && Buffer.compare(data, file.data) === 0
    })
  )
}

export interface ThemeMarketClient {
  call<K extends MarketCall['kind']>(
    call: Extract<MarketCall, { kind: K }>,
  ): Promise<MarketCallAnswer>
  cloudEnabled(): boolean
  /** Whether a Kettu account is currently signed in (optional; defaults to true when omitted). */
  signedIn?(): boolean
}

export interface ThemeStoreDeps {
  /** `themes/` in the data folder. */
  dir: string
  /** `theme-tweaks/` in the data folder, beside `themes/`; defaults to sibling of `dir`. */
  tweaksDir?: string
  /** Preloaded per-theme tweaks for first-frame startup. */
  initialTweaks?: ThemeTweaksFolder
  /** Set when only the themes in use were read, as by a start; the first refresh reads the rest. */
  inUse?: ThemesInUse
  /** Told what each theme was found to be, whenever all of them were read. */
  checked?(folder: ThemeFolder, plugin: ThemeFolder): void
  /** `theme-sources.json` in the data folder, beside `themes/`. */
  sourcesFile: string
  /** `plugin-themes.json` in the data folder, the index of the themes plugins bring. */
  pluginFile: string
  /** Kettu Marketplace API bridge for downloading and installing theme listings. */
  market?: ThemeMarketClient
  /** Makes `id` the setting; the change comes back through `choose`. */
  select(id: string): void
  /** After an install, a removal, a change found on disk or another theme chosen. */
  changed(state: ThemesState, chosen: Theme | null): void
  /** Optional observer called before each refresh scan starts and after it finishes (for diagnostics/tests). */
  onRefreshScan?: (
    event: { phase: 'start'; forced: boolean } | { phase: 'end'; stats: ThemeRefreshStats },
  ) => void | Promise<void>
  /** Optional observer called during package swaps after the prior folder moves to backup (for tests). */
  onWritePhase?: (event: { id: string; phase: 'backup-moved' }) => void | Promise<void>
  /** Delay (ms) before re-verifying a previously valid chosen theme that suddenly reads as missing/unreadable. */
  transientFailureRetryMs?: number
}

/** Makes an installed theme the one that shows: the setting's, or a device's own. */
export type ThemeSelect = (id: string) => void

/** Owns the themes folder; the setting, `appearance.colorTheme`, says which theme shows. */
export class ThemeStore {
  // A checked package that an install answer offered to put in place of an installed theme.
  private pending: {
    token: string
    id: string
    payload: ThemePayload
    ignored: string[]
    marketplace?: ThemeMarketplaceSource
    github?: ThemeGithubSource
    choose: boolean
    select: ThemeSelect
  } | null = null
  // Changes to the folder, one at a time, so two installs never write the same file at once.
  private queue: Promise<unknown> = Promise.resolve()
  // Count of queued or running serial mutations so refreshes and CSS/asset reads wait for swaps to settle.
  private pendingMutations = 0
  // Count of mutations currently modifying files on disk.
  private activeMutations = 0
  // Coalesces rapid back-to-back `setTweak` calls per theme while preserving strict ordering
  // around every non-coalesced folder mutation.
  private readonly pendingTweakBatches = new Map<
    string,
    Array<{
      input: ThemeTweakSaveInput
      resolve: (result: ThemeTweakSaveResult) => void
      reject: (error: unknown) => void
    }>
  >()
  private safeModeState: ThemeSafeModeState | null = null
  private tweaks: ThemeTweaksFolder
  private readonly tweaksDir: string
  // Base-theme fingerprint that each cached tweak bundle was validated against.
  private readonly tweakBaseFingerprints = new Map<string, string>()
  private readonly baseBudgetCache = new ThemeBudgetCache()
  // Single-flight active refresh scan, so concurrent passive reads never overlap on disk.
  private refreshInFlight: { promise: Promise<ThemesState>; force: boolean } | null = null
  // Coalesced follow-up refresh queued when `force` or `rescan` arrives mid-scan.
  private pendingRefresh: { promise: Promise<ThemesState>; force: boolean } | null = null
  // Monotonic counter bumped before and after disk mutations so concurrent refreshes never commit torn scans.
  private mutationVersion = 0
  // Set while only the themes in use are known, which no list and no change may be made from.
  private partial: ThemesInUse | null
  // Set until the first refresh has read the rest: what changes before is announced then.
  private held: { changed: boolean } | null

  constructor(
    private folder: ThemeFolder,
    private sources: ThemeSources,
    // The themes plugins bring, which only the plugins add or remove.
    private plugin: ThemeFolder,
    private chosen: string,
    private readonly deps: ThemeStoreDeps,
  ) {
    this.tweaksDir = deps.tweaksDir ?? join(dirname(deps.dir), 'theme-tweaks')
    this.tweaks = deps.initialTweaks ?? new Map()
    this.partial = deps.inUse ?? null
    this.held = deps.inUse ? { changed: !deps.inUse.ids.has(chosen) } : null
    this.syncTweakBaseFingerprints(this.tweaks, (id) => this.baseFingerprintOf(id))
    this.logFailure()
  }

  private tweakRecords(): Record<string, ThemeTweakRecord> | undefined {
    if (this.tweaks.size === 0) return undefined
    const out: Record<string, ThemeTweakRecord> = {}
    for (const [id, entry] of [...this.tweaks.entries()].sort(([a], [b]) =>
      a < b ? -1 : a > b ? 1 : 0,
    )) {
      const assets = [...entry.assets.keys()].sort()
      out[id] = {
        tweak: entry.tweak,
        ...(entry.cssText !== null ? { hasCss: true } : {}),
        ...(assets.length > 0 ? { assets } : {}),
      }
    }
    return Object.keys(out).length > 0 ? out : undefined
  }

  state(): ThemesState {
    const { chosen, folder, plugin, sources, safeModeState } = this
    const failure: ThemeLoadFailure | null =
      chosen === BUILTIN_THEME_ID || this.shown(chosen)
        ? null
        : (folder.failed.get(chosen) ?? plugin.failed.get(chosen) ?? { code: 'missing' })
    const files = folder.installed.map((theme) => {
      const catalog = sources.catalog.get(theme.id)
      const marketplace = sources.marketplace.get(theme.id)
      const github = sources.github.get(theme.id)
      if (catalog === undefined && marketplace === undefined && github === undefined) return theme
      return {
        ...theme,
        ...(catalog !== undefined ? { catalog } : {}),
        ...(marketplace !== undefined ? { marketplace } : {}),
        ...(github !== undefined ? { github } : {}),
      }
    })
    const installed = [...files, ...plugin.installed].sort(
      (a, b) => a.theme.name.localeCompare(b.theme.name) || a.id.localeCompare(b.id),
    )
    const failedPlugins = plugin.failedPlugins ? [...plugin.failedPlugins] : []
    const failedMarketplace = failure ? sources.marketplace.get(chosen) : undefined
    const tweaks = this.tweakRecords()
    return {
      installed,
      chosen,
      failed: failure && {
        id: chosen,
        failure,
        ...(failedMarketplace ? { marketplace: failedMarketplace } : {}),
      },
      ...(failedPlugins.length > 0 ? { failedPlugins } : {}),
      ...(safeModeState ? { safeMode: safeModeState } : {}),
      ...(tweaks ? { tweaks } : {}),
    }
  }

  /**
   * Resolves once every theme was read, which a start has done only after its window. Whatever goes
   * by the whole list, or by a theme that may not be in use, waits for it.
   */
  async whole(): Promise<void> {
    if (this.partial) await this.refresh()
  }

  /** As `whole`, and throws where a theme missing from the list would pass for a removed one. */
  private async every(): Promise<void> {
    await this.whole()
    if (this.partial) throw new Error('Could not read the themes folder')
  }

  /** Enables or clears theme safe mode; while active, the built-in theme shows instead. */
  setSafeMode(next: ThemeSafeModeState | null): void {
    if (JSON.stringify(this.safeModeState) === JSON.stringify(next)) return
    this.safeModeState = next
    this.publish()
  }

  /** Whether theme safe mode is currently active (suppressing theme styles and assets). */
  isSafeMode(): boolean {
    return this.safeModeState?.active === true
  }

  /** Current safe-mode state, if any. */
  safeMode(): ThemeSafeModeState | null {
    return this.safeModeState
  }

  /** Valid installed theme ids (user + plugin). */
  installedIds(): Set<string> {
    const ids = new Set<string>()
    for (const item of this.folder.installed) ids.add(item.id)
    for (const item of this.plugin.installed) ids.add(item.id)
    return ids
  }

  /** Looks up a validated installed theme (user or plugin) by id. */
  themeById(id: string): InstalledTheme | null {
    return this.shown(id) ?? null
  }

  /** Whether installed theme `id` names `assetPath` as a preview image; never in safe mode. */
  isPreviewAsset(id: string, assetPath: string): boolean {
    return !this.isSafeMode() && isThemePreviewAsset(this.shown(id)?.theme, assetPath)
  }

  /** Theme ids that currently have user tweaks stored (may include built-in `kettu`). */
  tweakedIds(): Set<string> {
    return new Set(this.tweaks.keys())
  }

  /** Effective Theme for `id` (including built-in `kettu`), merging per-theme tweaks unless disabled. */
  effectiveTheme(id: string, options: { includeTweaks?: boolean } = {}): Theme | null {
    if (this.safeModeState?.active) return null
    const includeTweaks = options.includeTweaks !== false
    const base = id === BUILTIN_THEME_ID ? null : (this.shown(id)?.theme ?? null)
    if (id !== BUILTIN_THEME_ID && !base) return null
    const entry = includeTweaks ? this.tweaks.get(id) : undefined
    if (!entry) return applyThemeOptions(base, undefined)
    if (!isEmptyThemeTweak(entry.tweak)) return mergeThemeWithTweak(base, entry.tweak)
    if (id === BUILTIN_THEME_ID && entry.cssText !== null) {
      return { format: 2, name: 'Kettu', light: { colors: {} }, dark: { colors: {} } }
    }
    return applyThemeOptions(base, undefined)
  }

  /** Validated on-disk package root directory for a package theme id, or null. */
  packageRootOf(id: string): string | null {
    if (!THEME_ID.test(id) || id === BUILTIN_THEME_ID) return null
    if (!this.shown(id)) return null
    return this.folder.packageRoots?.get(id) ?? this.plugin.packageRoots?.get(id) ?? null
  }

  private async resolvePackageAssetPathUnlocked(
    id: string,
    assetPath: string,
  ): Promise<string | null> {
    if (!THEME_ID.test(id)) return null
    const normalized = normalizePackageAssetPath(assetPath)
    if (!normalized) return null
    if (isThemeTweakAssetPath(normalized)) {
      const tweakEntry = this.tweaks.get(id)
      if (!tweakEntry?.assets.has(normalized)) return null
      return resolveSafeFileInRoot(join(this.tweaksDir, id), normalized)
    }
    if (id === BUILTIN_THEME_ID) return null
    const installed = this.shown(id)
    const root = this.packageRootOf(id)
    if (!installed || !root) return null
    if (!installed.assets?.includes(normalized)) return null
    return resolveSafeFileInRoot(root, normalized)
  }

  /** Resolves a validated package or tweak asset inside `id` to its real on-disk file path. */
  async resolvePackageAssetPath(id: string, assetPath: string): Promise<string | null> {
    return this.withStableDiskRead(
      id,
      () => this.resolvePackageAssetPathUnlocked(id, assetPath),
      (value) => value === null,
    )
  }

  private availableAssetsMap(id: string): Map<string, ThemeAssetKind> {
    const map = themeAssetKinds(id === BUILTIN_THEME_ID ? [] : this.shown(id)?.assets)
    const tweakEntry = this.tweaks.get(id)
    if (tweakEntry) {
      for (const [asset, kind] of tweakEntry.assets) {
        map.set(asset, kind)
      }
    }
    return map
  }

  private async readBasePackageCssUnlocked(id: string): Promise<string | null> {
    if (id === BUILTIN_THEME_ID) return null
    const installed = this.shown(id)
    const root = this.packageRootOf(id)
    if (!installed || !root || !installed.hasCss) return null
    const cssPath = await resolveSafeFileInRoot(root, 'theme.css')
    if (!cssPath) return null
    try {
      const data = await readCapped(cssPath, THEME_ASSET_MAX_BYTES.css)
      if (!data) return null
      const cssText = UTF8.decode(data)
      const assetsMap = themeAssetKinds(installed.assets)
      const svgFilterIds = await loadSvgFilterIds(cssText, assetsMap, async (assetPath) => {
        const resolved = await resolveSafeFileInRoot(root, assetPath)
        if (!resolved) return null
        return readCapped(resolved, THEME_ASSET_MAX_BYTES.svg).catch(() => null)
      })
      const checked = validateThemeCss(cssText, assetsMap, {
        file: 'theme.css',
        ...(svgFilterIds !== undefined ? { svgFilterIds } : {}),
      })
      return checked.ok ? cssText : null
    } catch {
      return null
    }
  }

  private async readTweakCssUnlocked(id: string): Promise<string> {
    if (!THEME_ID.test(id)) return ''
    const tweakEntry = this.tweaks.get(id)
    if (!tweakEntry || tweakEntry.cssText === null) return ''
    const cssPath = await resolveSafeFileInRoot(join(this.tweaksDir, id), 'theme.css')
    if (!cssPath) return ''
    try {
      const data = await readCapped(cssPath, THEME_ASSET_MAX_BYTES.css)
      if (!data) return ''
      const cssText = UTF8.decode(data)
      const assetsMap = this.availableAssetsMap(id)
      const svgFilterIds = await loadSvgFilterIds(cssText, assetsMap, async (assetPath) => {
        const resolved = await this.resolvePackageAssetPathUnlocked(id, assetPath)
        if (!resolved) return null
        return readCapped(resolved, THEME_ASSET_MAX_BYTES.svg).catch(() => null)
      })
      const checked = validateThemeCss(cssText, assetsMap, {
        file: 'theme.css',
        ...(svgFilterIds !== undefined ? { svgFilterIds } : {}),
      })
      return checked.ok ? cssText : ''
    } catch {
      return ''
    }
  }

  /** Reads and re-validates only the user's tweak `theme.css` for `id`, or `''` when absent. */
  async readTweakCss(id: string): Promise<string> {
    if (!THEME_ID.test(id)) return ''
    return this.withStableDiskRead(
      id,
      () => this.readTweakCssUnlocked(id),
      (value) => value === '',
    )
  }

  /** The templates and styles of the parts a theme draws itself, those that pass the check. */
  async readComponents(id: string): Promise<ThemeComponentSource[]> {
    if (!THEME_ID.test(id)) return []
    return this.withStableDiskRead(
      id,
      async () => {
        const root = this.packageRootOf(id)
        const own = this.shown(id)?.components ?? []
        if (!root || own.length === 0) return []
        const assets = themeAssetKinds(this.shown(id)?.assets)
        const read = async (path: string): Promise<string> => {
          const file = await resolveSafeFileInRoot(root, path)
          if (!file) return ''
          const data = await readCapped(file, THEME_COMPONENT_MAX_BYTES)
          if (!data) throw new Error(`${path} is too large`)
          return UTF8.decode(data)
        }
        const sources = await Promise.all(
          own.map(async (component): Promise<ThemeComponentSource | null> => {
            try {
              const source = {
                id: component,
                html: await read(`${COMPONENTS_DIR}${component}.html`),
                css: await read(`${COMPONENTS_DIR}${component}.css`),
              }
              return checkComponent(source, assets).length === 0 ? source : null
            } catch {
              // Kettu draws this one; the others stay the theme's.
              return null
            }
          }),
        )
        return sources.filter((source) => source !== null)
      },
      // A part may be missing because its files were being written.
      (value) => value.length < (this.shown(id)?.components?.length ?? 0),
    )
  }

  /** Reads merged, re-validated base + tweak `theme.css` for `id`, or returns null when absent. */
  async readPackageCss(id: string): Promise<string | null> {
    if (!THEME_ID.test(id)) return null
    return this.withStableDiskRead(
      id,
      async () => {
        const [baseCss, tweakCss] = await Promise.all([
          this.readBasePackageCssUnlocked(id),
          this.readTweakCssUnlocked(id),
        ])
        const parts = [baseCss?.trim(), tweakCss.trim()].filter((part): part is string =>
          Boolean(part && part.length > 0),
        )
        return parts.length > 0 ? parts.join('\n\n') : null
      },
      (value) => value === null,
    )
  }

  /** Reads a validated package asset's bytes and MIME type (used by IPC code themes and web host). */
  async readPackageAssetBytes(
    id: string,
    assetPath: string,
  ): Promise<{ bytes: Buffer; mimeType: string } | null> {
    const normalized = normalizePackageAssetPath(assetPath)
    if (!normalized) return null
    const kind = classifyAssetKind(normalized)
    if (!kind) return null
    const mimeType = themeAssetMimeType(normalized, { allowCode: true })
    if (!mimeType) return null
    return this.withStableDiskRead(
      id,
      async () => {
        const resolved = await this.resolvePackageAssetPathUnlocked(id, normalized)
        if (!resolved) return null
        try {
          const bytes = await readCapped(resolved, THEME_ASSET_MAX_BYTES[kind])
          if (!bytes) return null
          return { bytes, mimeType }
        } catch {
          return null
        }
      },
      (value) => value === null,
    )
  }

  /** What a device lists: every theme the host holds, whichever one this host shows. */
  hostThemes(): HostThemes {
    const failed = [...this.folder.failed, ...this.plugin.failed].map(([id, failure]) => {
      const marketplace = this.sources.marketplace.get(id)
      return { id, failure, ...(marketplace ? { marketplace } : {}) }
    })
    const failedPlugins = this.plugin.failedPlugins ? [...this.plugin.failedPlugins] : []
    const tweaks = this.tweakRecords()
    return {
      installed: this.state().installed,
      failed,
      ...(failedPlugins.length > 0 ? { failedPlugins } : {}),
      ...(tweaks ? { tweaks } : {}),
    }
  }

  /** Ids of user theme files in `themes/` that failed to read or parse (excludes plugin themes). */
  failedThemeIds(): string[] {
    return [...this.folder.failed.keys()]
  }

  /** The chosen theme (merged with any active tweaks), or null for untweaked built-in / safe mode. */
  chosenTheme(): Theme | null {
    return this.effectiveTheme(this.chosen)
  }

  /** The chosen theme id as configured (ignoring safe mode). */
  chosenId(): string {
    return this.chosen
  }

  /** The setting changed, perhaps to another theme. */
  choose(id: string): void {
    const changed = id !== this.chosen
    this.chosen = id
    // Choosing a non-built-in theme explicitly exits safe mode; keep crash notices when resetting to built-in.
    if (id !== BUILTIN_THEME_ID && this.safeModeState?.active) {
      this.safeModeState = null
      this.logFailure()
      this.publish()
      return
    }
    if (!changed) return
    this.logFailure()
    this.publish()
  }

  private baseFingerprintOf(
    id: string,
    folder: ThemeFolder = this.folder,
    plugin: ThemeFolder = this.plugin,
  ): string | null {
    if (id === BUILTIN_THEME_ID) return 'builtin'
    const userFp = folder.fingerprints?.get(id)
    if (userFp) return userFp
    const pluginFp = plugin.fingerprints?.get(id)
    if (pluginFp) return pluginFp
    const exists =
      folder.installed.some((item) => item.id === id) ||
      plugin.installed.some((item) => item.id === id)
    return exists ? null : 'missing'
  }

  private syncTweakBaseFingerprints(
    tweaks: ThemeTweaksFolder,
    lookup: (id: string) => string | null,
  ): void {
    this.tweakBaseFingerprints.clear()
    for (const [id, entry] of tweaks) {
      if (!entry.fingerprint) continue
      const baseFp = lookup(id)
      if (baseFp !== null) this.tweakBaseFingerprints.set(id, baseFp)
    }
  }

  private recordTweakBaseFingerprint(id: string, loaded: LoadedThemeTweak | null): void {
    if (!loaded?.fingerprint) {
      this.tweakBaseFingerprints.delete(id)
      return
    }
    const baseFp = this.baseFingerprintOf(id)
    if (baseFp !== null) this.tweakBaseFingerprints.set(id, baseFp)
    else this.tweakBaseFingerprints.delete(id)
  }

  /** What is known of the installed themes; `reread`, or all, are read from disk again. */
  private themeFolderCache(options: {
    reread?: string | undefined
    all?: boolean
  }): Map<string, CachedThemeEntry> {
    const { partial } = this
    const cache = new Map<string, CachedThemeEntry>(options.all ? [] : partial?.checks.themes)
    const { fingerprints, layouts, packageRoots } = this.folder
    if (!fingerprints || !layouts) return cache
    for (const installed of this.folder.installed) {
      const fp = fingerprints.get(installed.id)
      const kind = layouts.get(installed.id)
      if (!kind || partial?.unchecked.has(installed.id)) continue
      const packageRoot = kind === 'package' ? packageRoots?.get(installed.id) : undefined
      cache.set(installed.id, {
        fingerprint: fp ?? '',
        kind,
        installed,
        ...(packageRoot ? { packageRoot } : {}),
        ...(options.all || installed.id === options.reread ? { reread: true } : {}),
      })
    }
    return cache
  }

  private pluginThemesCache(reread: boolean): PluginThemesCache | undefined {
    const { partial } = this
    const { fingerprints, pluginEntries, packageRoots, contents } = this.plugin
    // Without the other themes in it, what was read says nothing of the whole index.
    const indexFingerprint = partial ? null : this.plugin.indexFingerprint
    if (indexFingerprint === undefined) return undefined
    const entries = new Map<string, CachedPluginThemeEntry>(partial?.checks.plugins)
    if (fingerprints && pluginEntries) {
      for (const installed of this.plugin.installed) {
        const fp = fingerprints.get(installed.id)
        const meta = pluginEntries.get(installed.id)
        if (!fp || !meta || partial?.unchecked.has(installed.id)) continue
        const packageRoot = packageRoots?.get(installed.id)
        entries.set(installed.id, {
          file: meta.file,
          pluginId: meta.pluginId,
          plugin: meta.plugin,
          fingerprint: fp,
          installed,
          ...(packageRoot ? { packageRoot } : {}),
        })
      }
    }
    const hasFailures = this.plugin.failed.size > 0 || (this.plugin.failedPlugins?.length ?? 0) > 0
    return { indexFingerprint, entries, hasFailures, contents, reread }
  }

  private themeTweaksCache(): Map<string, CachedTweakEntry> {
    const cache = new Map<string, CachedTweakEntry>()
    for (const [id, loaded] of this.tweaks) {
      const baseFingerprint = this.tweakBaseFingerprints.get(id)
      if (!loaded.fingerprint || baseFingerprint === undefined) continue
      if (this.partial?.unchecked.has(id)) continue
      cache.set(id, { tweakFingerprint: loaded.fingerprint, baseFingerprint, loaded })
    }
    return cache
  }

  private readUserFolder(reread?: string): Promise<ThemeFolder> {
    return readThemeFolder(this.deps.dir, this.themeFolderCache({ reread }), undefined, this.folder)
  }

  /** Whether the installed theme already is what `payload` would write. */
  private async holds(id: string, payload: ThemePayload): Promise<boolean> {
    if (!this.find(id) || this.folder.layouts?.get(id) !== payload.kind) return false
    const read =
      payload.kind === 'package'
        ? await readThemePackageFolder(join(this.deps.dir, id))
        : (await readSingleJsonThemeDetailed(join(this.deps.dir, `${id}.json`))).result
    return read.ok && samePayload(read.payload, payload)
  }

  /**
   * `themes:get` / `themeCall({ kind: 'list' })`: refreshes the theme index with single-flight
   * coalescing and metadata-fingerprint caching so unchanged themes are never re-read from disk,
   * while `force: true` re-reads and re-validates every file from disk.
   */
  refresh(options?: ThemeRefreshOptions): Promise<ThemesState> {
    const force = options?.force === true
    const rescan = force || options?.rescan === true
    if (this.refreshInFlight) {
      if (!rescan) return this.refreshInFlight.promise
      if (this.pendingRefresh) {
        if (force) this.pendingRefresh.force = true
        return this.pendingRefresh.promise
      }
      const waitFor = this.refreshInFlight.promise
      const entry: { promise: Promise<ThemesState>; force: boolean } = {
        promise: Promise.resolve(this.state()),
        force,
      }
      entry.promise = waitFor
        .catch(() => undefined)
        .then(() => {
          const runForce = entry.force
          if (this.pendingRefresh === entry) {
            this.pendingRefresh = null
          }
          return this.runRefresh(runForce)
        })
      this.pendingRefresh = entry
      return entry.promise
    }
    if (this.pendingRefresh) {
      if (force) this.pendingRefresh.force = true
      return this.pendingRefresh.promise
    }
    return this.runRefresh(force)
  }

  private runRefresh(force: boolean): Promise<ThemesState> {
    const promise = this.performRefresh(force).finally(() => {
      if (this.refreshInFlight?.promise === promise) {
        this.refreshInFlight = null
      }
    })
    this.refreshInFlight = { promise, force }
    return promise
  }

  private async performRefresh(force: boolean): Promise<ThemesState> {
    let confirmedTransientLoss = false
    for (let attempt = 0; attempt < 5; attempt++) {
      if (this.pendingMutations > 0) {
        await this.waitForMutations()
      }
      const startVersion = this.mutationVersion
      const before = snapshot(undefined, this.tweaks, this.folder, this.plugin)
      const chosenId = this.chosen
      const chosenWasValid = chosenId !== BUILTIN_THEME_ID && Boolean(this.shown(chosenId))
      await this.deps.onRefreshScan?.({ phase: 'start', forced: force })
      const counters: ThemeReadCounters = { filesOpened: 0 }
      const userStats = { read: 0, cached: 0, counters }
      const pluginStats = { read: 0, cached: 0, counters }
      const tweakStats = { read: 0, cached: 0, counters }
      const folderCache = this.themeFolderCache({
        all: force,
        reread: confirmedTransientLoss ? chosenId : undefined,
      })
      const pluginCache = this.pluginThemesCache(force || confirmedTransientLoss)
      const [scannedFolder, plugin] = await Promise.all([
        readThemeFolder(this.deps.dir, folderCache, userStats, { ...this.folder, reread: force }),
        readPluginThemes(this.deps.pluginFile, process.platform, pluginCache, pluginStats),
      ])
      // A theme only another build has checked is no better than one that cannot be read.
      const keepsKnown = scannedFolder.dirReadError && !this.partial?.unchecked.size
      const folder = keepsKnown ? this.folder : scannedFolder
      const baseLookup = (id: string): InstalledTheme | null =>
        folder.installed.find((item) => item.id === id) ??
        plugin.installed.find((item) => item.id === id) ??
        null
      const baseRootLookup = (id: string): string | null =>
        folder.packageRoots?.get(id) ?? plugin.packageRoots?.get(id) ?? null
      const baseFingerprintLookup = (id: string): string | null =>
        this.baseFingerprintOf(id, folder, plugin)
      const tweakCache = force ? undefined : this.themeTweaksCache()
      const tweaks = await readThemeTweaksFolder(
        this.tweaksDir,
        baseLookup,
        baseRootLookup,
        tweakCache,
        baseFingerprintLookup,
        tweakStats,
      )
      const stats: ThemeRefreshStats = {
        forced: force,
        filesOpened: counters.filesOpened,
        userThemesRead: userStats.read,
        userThemesCached: userStats.cached,
        pluginThemesRead: pluginStats.read,
        pluginThemesCached: pluginStats.cached,
        tweaksRead: tweakStats.read,
        tweaksCached: tweakStats.cached,
      }
      await this.deps.onRefreshScan?.({ phase: 'end', stats })
      if (
        this.mutationVersion !== startVersion ||
        this.pendingMutations > 0 ||
        this.activeMutations > 0
      ) {
        // A mutation started or committed while this scan was reading disk; discard torn results.
        continue
      }
      const chosenNowPresent =
        chosenId === BUILTIN_THEME_ID ||
        folder.installed.some((item) => item.id === chosenId) ||
        plugin.installed.some((item) => item.id === chosenId)
      const chosenTransientFailure =
        chosenWasValid &&
        !chosenNowPresent &&
        (folder.failed.get(chosenId) ?? plugin.failed.get(chosenId))?.code !== 'invalid'
      if (chosenTransientFailure && !confirmedTransientLoss) {
        // A previously valid active theme suddenly vanished or failed to open (such as during an
        // external or cross-process folder swap); re-verify once before falling back to built-in.
        confirmedTransientLoss = true
        const delayMs = this.deps.transientFailureRetryMs ?? 40
        if (delayMs > 0) {
          await new Promise((resolve) => setTimeout(resolve, delayMs))
        }
        continue
      }
      const { held, partial } = this
      this.folder = folder
      this.plugin = plugin
      this.tweaks = tweaks
      this.syncTweakBaseFingerprints(tweaks, baseFingerprintLookup)
      this.held = null
      if (!scannedFolder.dirReadError) {
        this.partial = null
        this.deps.checked?.(folder, plugin)
      }
      if (held?.changed) this.logFailure()
      // The themes a start left out are no news: nobody was given a list without them.
      const after = snapshot(held ? partial?.ids : undefined, tweaks, folder, plugin)
      if (held?.changed || after !== before) this.publish()
      return this.state()
    }
    return this.state()
  }

  /**
   * Installs a checked package/file, or names the installed theme it would replace; `file` names
   * it in a failure. Installing shows the theme through `select`, a device's own when a device
   * installs it.
   */
  async add(
    file: string,
    read: ThemeReadResult,
    select: ThemeSelect = this.deps.select,
  ): Promise<ThemeInstallResult> {
    this.pending = null
    if (!read.ok) return { status: 'failed', file, error: read.error }
    const id = themeId(read.theme.name)
    const outcome = await this.serial(
      async (): Promise<
        | { kind: 'conflict'; result: Extract<ThemeInstallResult, { status: 'conflict' }> }
        | { kind: 'installed' }
      > => {
        this.folder = await this.readUserFolder()
        const installed = this.find(id)
        if (installed || this.folder.failed.has(id)) {
          const token = randomUUID()
          this.pending = {
            token,
            id,
            payload: read.payload,
            ignored: read.ignored,
            choose: true,
            select,
          }
          return {
            kind: 'conflict',
            result: {
              status: 'conflict',
              token,
              name: read.theme.name,
              installedName: installed?.theme.name ?? id,
            },
          }
        }
        await this.writeUnlocked(id, read.payload)
        return { kind: 'installed' }
      },
    )
    if (outcome.kind === 'conflict') return outcome.result
    return this.finishWrite(id, read.ignored, true, select)
  }

  /** `themes:replace`: installs the package the last install answer named. */
  async replace(token: unknown): Promise<ThemeInstallResult> {
    const pending = this.pending
    if (!pending || token !== pending.token) throw new Error('No theme is waiting to be installed')
    this.pending = null
    return this.write(
      pending.id,
      pending.payload,
      pending.ignored,
      pending.marketplace,
      pending.choose,
      pending.select,
      pending.github,
    )
  }

  /**
   * Installs a theme package or single JSON theme fetched from GitHub, re-validating every file
   * through `validateThemePackage` / `checkThemeJsonBytes` before writing anything and persisting
   * its GitHub origin metadata in `theme-sources.json`.
   */
  async installGithub(
    files: readonly ThemePackageFile[],
    github: ThemeGithubSource,
    options?: { use?: boolean },
    select: ThemeSelect = this.deps.select,
  ): Promise<ThemeInstallResult> {
    this.pending = null
    const parsedSource = parseGithubThemeSource(github)
    if (!parsedSource) {
      return {
        status: 'failed',
        file: github.repo || 'theme.json',
        error: { code: 'invalid-field', path: 'github', file: 'theme.json', line: 1 },
      }
    }
    const read = await checkMarketplaceThemeFiles(files)
    if (!read.ok) return { status: 'failed', file: parsedSource.repo, error: read.error }
    const id = themeId(read.theme.name)
    const shouldChoose = options?.use !== false
    const outcome = await this.serial(
      async (): Promise<
        | { kind: 'conflict'; result: Extract<ThemeInstallResult, { status: 'conflict' }> }
        | { kind: 'installed' }
      > => {
        this.folder = await this.readUserFolder()
        const installed = this.find(id)
        const sameGithub = this.sources.github.get(id)?.url === parsedSource.url
        if ((installed || this.folder.failed.has(id)) && !sameGithub) {
          const token = randomUUID()
          this.pending = {
            token,
            id,
            payload: read.payload,
            ignored: read.ignored,
            github: parsedSource,
            choose: shouldChoose,
            select,
          }
          return {
            kind: 'conflict',
            result: {
              status: 'conflict',
              token,
              name: read.theme.name,
              installedName: installed?.theme.name ?? id,
            },
          }
        }
        await this.writeUnlocked(id, read.payload, undefined, parsedSource)
        return { kind: 'installed' }
      },
    )
    if (outcome.kind === 'conflict') return outcome.result
    return this.finishWrite(id, read.ignored, shouldChoose, select)
  }

  /**
   * Installs a local theme folder, `.zip`, or `.json` file from an absolute disk path after full
   * validation (rejecting symlinks, unsafe paths, and oversized packages).
   */
  async installLocalPath(
    filePath: string,
    options?: { use?: boolean },
    select: ThemeSelect = this.deps.select,
  ): Promise<ThemeInstallResult> {
    const read = await readThemeFile(filePath)
    if (!read.ok) return { status: 'failed', file: basename(filePath), error: read.error }
    this.pending = null
    const id = themeId(read.theme.name)
    const shouldChoose = options?.use !== false
    const outcome = await this.serial(
      async (): Promise<
        | { kind: 'conflict'; result: Extract<ThemeInstallResult, { status: 'conflict' }> }
        | { kind: 'installed' }
      > => {
        this.folder = await this.readUserFolder()
        const installed = this.find(id)
        if (installed || this.folder.failed.has(id)) {
          const token = randomUUID()
          this.pending = {
            token,
            id,
            payload: read.payload,
            ignored: read.ignored,
            choose: shouldChoose,
            select,
          }
          return {
            kind: 'conflict',
            result: {
              status: 'conflict',
              token,
              name: read.theme.name,
              installedName: installed?.theme.name ?? id,
            },
          }
        }
        await this.writeUnlocked(id, read.payload)
        return { kind: 'installed' }
      },
    )
    if (outcome.kind === 'conflict') return outcome.result
    return this.finishWrite(id, read.ignored, shouldChoose, select)
  }

  /**
   * `themes:install-marketplace`: downloads a Marketplace theme package, checks all files and
   * SHA-256 hashes in memory before writing anything, and installs or updates it. Updates never
   * switch the chosen theme.
   */
  async installMarketplace(
    listingId: unknown,
    options?: { update?: boolean; use?: boolean },
    select: ThemeSelect = this.deps.select,
  ): Promise<ThemeMarketplaceInstallResult> {
    this.pending = null
    if (typeof listingId !== 'string' || !LISTING_ID.test(listingId)) {
      throw new Error('Not a theme listing id')
    }
    const market = this.deps.market
    if (!market || !market.cloudEnabled()) {
      return { status: 'failed', error: { code: 'cloud-off' } }
    }

    const signedIn = market.signedIn ? market.signedIn() : true

    const ask = async <K extends MarketCall['kind']>(
      call: Extract<MarketCall, { kind: K }>,
    ): Promise<
      { ok: true; value: MarketResults[K] } | { ok: false; error: ThemeMarketplaceInstallError }
    > => {
      try {
        const answer = await market.call(call)
        if ('error' in answer) return { ok: false, error: mapMarketFailure(answer.error, signedIn) }
        return { ok: true, value: answer.result as MarketResults[K] }
      } catch {
        return { ok: false, error: { code: 'unreachable' } }
      }
    }

    const listingRes = await ask({ kind: 'listing', id: listingId })
    if (!listingRes.ok) return { status: 'failed', error: listingRes.error }
    const listing: MarketListing = listingRes.value
    if (listing.visibility === 'private' && !listing.mine) {
      return { status: 'failed', error: { code: signedIn ? 'not-found' : 'signed-out' } }
    }
    if (listing.id !== listingId || listing.kind !== 'theme' || !VERSION.test(listing.version)) {
      return { status: 'failed', error: { code: 'not-found' } }
    }

    const versionRes = await ask({ kind: 'version', id: listing.id, version: listing.version })
    if (!versionRes.ok) return { status: 'failed', error: versionRes.error }
    const versionFiles: MarketVersionFiles = versionRes.value
    const listError = validateVersionFileList(versionFiles.files)
    if (listError) return { status: 'failed', error: listError }

    const downloaded: ThemePackageFile[] = new Array<ThemePackageFile>(versionFiles.files.length)
    let next = 0
    let downloadError: ThemeMarketplaceInstallError | null = null
    const worker = async (): Promise<void> => {
      while (next < versionFiles.files.length && downloadError === null) {
        const index = next++
        const file = versionFiles.files[index]!
        const res = await ask({
          kind: 'file',
          id: listing.id,
          version: listing.version,
          path: file.path,
        })
        if (!res.ok) {
          downloadError ??= res.error
          return
        }
        const data = Buffer.from(res.value.data, 'base64')
        const actual = createHash('sha256').update(data).digest('hex')
        const sent = res.value.sha256?.toLowerCase() ?? null
        if (
          data.byteLength !== file.size ||
          actual !== file.sha256.toLowerCase() ||
          (sent !== null && sent !== actual)
        ) {
          downloadError ??= { code: 'mismatch' }
          return
        }
        downloaded[index] = { path: file.path, data }
      }
    }
    await Promise.all(
      Array.from({ length: Math.min(DOWNLOAD_PARALLEL, versionFiles.files.length) }, worker),
    )
    if (downloadError) return { status: 'failed', error: downloadError }

    const read = await checkMarketplaceThemeFiles(downloaded)
    if (!read.ok) return { status: 'failed', error: read.error }

    const marketplace: ThemeMarketplaceSource = {
      listingId: listing.id,
      version: listing.version,
      ...(HANDLE.test(listing.handle) ? { handle: listing.handle } : {}),
      ...(listing.official ? { official: true } : {}),
    }
    // Updates never switch the chosen theme; fresh installs switch only when explicitly requested.
    const shouldChoose = options?.update === true ? false : options?.use === true

    const outcome = await this.serial(
      async (): Promise<
        | {
            kind: 'conflict'
            result: Extract<ThemeMarketplaceInstallResult, { status: 'conflict' }>
          }
        | { kind: 'installed'; id: string; isUpdate: boolean }
      > => {
        this.folder = await this.readUserFolder()
        const existingForListing = [...this.sources.marketplace.entries()].find(
          ([, src]) => src.listingId === listing.id,
        )
        const id = existingForListing ? existingForListing[0] : themeId(read.theme.name)
        const installed = this.find(id)
        const sameListing = this.sources.marketplace.get(id)?.listingId === listing.id
        const isUpdate = options?.update === true || (sameListing && Boolean(installed))

        if ((installed || this.folder.failed.has(id)) && !sameListing) {
          const token = randomUUID()
          this.pending = {
            token,
            id,
            payload: read.payload,
            ignored: read.ignored,
            marketplace,
            choose: shouldChoose,
            select,
          }
          return {
            kind: 'conflict',
            result: {
              status: 'conflict',
              token,
              name: read.theme.name,
              installedName: installed?.theme.name ?? id,
            },
          }
        }

        await this.writeUnlocked(id, read.payload, marketplace)
        return { kind: 'installed', id, isUpdate }
      },
    )
    if (outcome.kind === 'conflict') return outcome.result

    const result = this.finishWrite(outcome.id, read.ignored, shouldChoose, select)
    if (signedIn) {
      void market
        .call({
          kind: 'install',
          id: listing.id,
          version: listing.version,
          reason: outcome.isUpdate ? 'update' : 'install',
        })
        .catch(() => {})
    }
    return result
  }

  /** `themes:remove`: deletes the file/package; removing the chosen theme brings back Kettu. */
  async remove(id: unknown): Promise<void> {
    if (this.partial) await this.every()
    if (typeof id !== 'string' || !(this.find(id) || this.folder.failed.has(id))) {
      throw new Error('Not an installed theme')
    }
    await this.deleteTheme(id)
  }

  private basePackageBudgetUsage(id: string): Promise<{ bytes: number; files: number }> {
    if (id === BUILTIN_THEME_ID) return Promise.resolve({ bytes: 0, files: 0 })
    const root = this.packageRootOf(id)
    if (!root) {
      const installed = this.shown(id)
      if (!installed) return Promise.resolve({ bytes: 0, files: 0 })
      const bytes = UTF8_ENCODER.encode(serializeThemeManifest(installed.theme)).byteLength
      return Promise.resolve({ bytes, files: 1 })
    }
    return this.baseBudgetCache.get(id, this.baseFingerprintOf(id), async () => {
      return (await measureThemePackageBudget(root)) ?? { bytes: 0, files: 0 }
    })
  }

  /**
   * Validates and persists per-theme user tweaks (and optional tweak `theme.css`) without mutating
   * the installed theme's package files. Rejects invalid data with the first actionable error, and
   * coalesces rapid back-to-back writes for the same theme into a single disk flush and publish.
   */
  async setTweak(id: unknown, input: ThemeTweakSaveInput): Promise<ThemeTweakSaveResult> {
    if (this.partial) await this.every()
    if (typeof id !== 'string' || !THEME_ID.test(id)) {
      return {
        ok: false,
        error: { code: 'invalid-field', path: 'id', file: 'tweak.json', line: 1 },
      }
    }
    if (id !== BUILTIN_THEME_ID && !this.shown(id)) {
      return {
        ok: false,
        error: { code: 'invalid-field', path: 'id', file: 'tweak.json', line: 1 },
      }
    }

    return new Promise<ThemeTweakSaveResult>((resolve, reject) => {
      const existingBatch = this.pendingTweakBatches.get(id)
      if (existingBatch) {
        existingBatch.push({ input, resolve, reject })
        return
      }
      const batch = [{ input, resolve, reject }]
      this.pendingTweakBatches.set(id, batch)
      void this.enqueueSerial(async () => {
        if (this.pendingTweakBatches.get(id) === batch) {
          this.pendingTweakBatches.delete(id)
        }
        await this.flushTweakBatch(id, batch)
      })
    })
  }

  private async flushTweakBatch(
    id: string,
    batch: Array<{
      input: ThemeTweakSaveInput
      resolve: (result: ThemeTweakSaveResult) => void
      reject: (error: unknown) => void
    }>,
  ): Promise<void> {
    if (id !== BUILTIN_THEME_ID && !this.shown(id)) {
      const missing: ThemeTweakSaveResult = {
        ok: false,
        error: { code: 'invalid-field', path: 'id', file: 'tweak.json', line: 1 },
      }
      for (const entry of batch) entry.resolve(missing)
      return
    }

    const existing = this.tweaks.get(id)
    const baseInstalled = id === BUILTIN_THEME_ID ? null : (this.shown(id) ?? null)
    const availableAssets = this.availableAssetsMap(id)
    const existingAssetsBytes = existing
      ? Math.max(
          0,
          existing.totalBytes -
            UTF8_ENCODER.encode(`${JSON.stringify(existing.tweak, null, 2)}\n`).byteLength -
            (existing.cssText ? UTF8_ENCODER.encode(existing.cssText).byteLength : 0),
        )
      : 0
    const existingAssetsCount = existing?.assets.size ?? 0

    let baseUsage: { bytes: number; files: number } | null = null
    let effectiveCss = existing?.cssText ?? null
    let lastValid: {
      tweak: ThemeTweak
      manifestText: string
      normalizedCss: string | null
    } | null = null
    const succeeded: typeof batch = []

    try {
      for (const entry of batch) {
        const nextCss =
          entry.input.cssText === undefined ? effectiveCss : (entry.input.cssText ?? null)
        const normalizedCss = nextCss && nextCss.trim().length > 0 ? nextCss : null

        const svgFilterIds = normalizedCss
          ? await loadSvgFilterIds(normalizedCss, availableAssets, async (assetPath) => {
              const resolved = await this.resolvePackageAssetPathUnlocked(id, assetPath)
              if (!resolved) return null
              return readCapped(resolved, THEME_ASSET_MAX_BYTES.svg).catch(() => null)
            })
          : undefined
        const checked = validateThemeTweak(entry.input.tweak, {
          file: 'tweak.json',
          baseTheme: baseInstalled?.theme ?? null,
          availableAssets,
          cssText: normalizedCss,
          ...(svgFilterIds !== undefined ? { svgFilterIds } : {}),
        })
        if (!checked.ok) {
          entry.resolve(checked)
          continue
        }

        const manifestText = `${JSON.stringify(checked.tweak, null, 2)}\n`
        const manifestBytes = UTF8_ENCODER.encode(manifestText).byteLength
        const cssBytes = normalizedCss ? UTF8_ENCODER.encode(normalizedCss).byteLength : 0
        baseUsage ??= await this.basePackageBudgetUsage(id)
        const nextFiles = baseUsage.files + existingAssetsCount + 1 + (normalizedCss ? 1 : 0)
        const nextBytes = baseUsage.bytes + existingAssetsBytes + manifestBytes + cssBytes
        if (nextBytes > THEME_PACKAGE_MAX_BYTES || nextFiles > THEME_PACKAGE_MAX_FILES) {
          entry.resolve({
            ok: false,
            error: {
              code: 'too-large',
              file: normalizedCss ? 'theme.css' : 'tweak.json',
              line: 1,
            },
          })
          continue
        }

        effectiveCss = normalizedCss
        lastValid = { tweak: checked.tweak, manifestText, normalizedCss }
        succeeded.push(entry)
      }

      if (!lastValid) return
      const valid = lastValid

      const dir = join(this.tweaksDir, id)
      await this.runDiskMutation(async () => {
        if (
          isEmptyThemeTweak(valid.tweak) &&
          valid.normalizedCss === null &&
          existingAssetsCount === 0
        ) {
          await removeFolder(dir)
          this.tweaks.delete(id)
          this.tweakBaseFingerprints.delete(id)
        } else {
          await mkdir(dir, { recursive: true })
          await writeFileAtomic(join(dir, 'tweak.json'), valid.manifestText)
          const cssFilePath = join(dir, 'theme.css')
          if (valid.normalizedCss !== null) {
            await writeFileAtomic(cssFilePath, valid.normalizedCss)
          } else {
            await rm(cssFilePath, { force: true }).catch(() => {})
          }
          const reloaded = await readThemeTweakEntry(dir, baseInstalled, this.packageRootOf(id))
          if (reloaded) this.tweaks.set(id, reloaded)
          else this.tweaks.delete(id)
          this.recordTweakBaseFingerprint(id, reloaded)
        }
      })

      this.publish()
      const state = this.state()
      for (const entry of succeeded) entry.resolve({ ok: true, state })
    } catch (error) {
      for (const entry of batch) entry.reject(error)
    }
  }

  /** Validates and stores a user-picked tweak asset under `theme-tweaks/<id>/assets/tweaks/`. */
  async addTweakAssetBytes(
    id: unknown,
    category: ThemeTweakAssetCategory,
    fileName: string,
    data: Uint8Array,
  ): Promise<ThemeTweakAssetResult> {
    if (this.partial) await this.every()
    if (typeof id !== 'string' || !THEME_ID.test(id)) {
      return {
        status: 'failed',
        file: fileName,
        error: { code: 'invalid-field', path: 'id', file: fileName, line: 1 },
      }
    }
    if (id !== BUILTIN_THEME_ID && !this.shown(id)) {
      return {
        status: 'failed',
        file: fileName,
        error: { code: 'invalid-field', path: 'id', file: fileName, line: 1 },
      }
    }

    const assetPath = `${THEME_TWEAK_ASSET_PREFIX}${safeTweakAssetFileName(fileName)}`
    const checked = validateThemeAssetBytes(
      assetPath,
      data,
      allowedKindsForTweakAssetCategory(category),
    )
    if (!checked.ok) {
      return { status: 'failed', file: fileName, error: checked.error }
    }

    return this.serial(async () => {
      const existing = this.tweaks.get(id)
      const baseUsage = await this.basePackageBudgetUsage(id)
      const nextBytes = baseUsage.bytes + (existing?.totalBytes ?? 0) + data.byteLength
      const nextFiles = baseUsage.files + (existing?.fileCount ?? 0) + 1
      if (nextBytes > THEME_PACKAGE_MAX_BYTES || nextFiles > THEME_PACKAGE_MAX_FILES) {
        return {
          status: 'failed',
          file: fileName,
          error: { code: 'too-large', file: assetPath, line: 1 },
        }
      }

      const dir = join(this.tweaksDir, id)
      await this.runDiskMutation(async () => {
        const target = join(dir, ...assetPath.split('/'))
        await mkdir(dirname(target), { recursive: true })
        await writeFile(target, data)
        if (!existing) {
          await writeFileAtomic(
            join(dir, 'tweak.json'),
            `${JSON.stringify(emptyThemeTweak(), null, 2)}\n`,
          )
        }
        const baseInstalled = id === BUILTIN_THEME_ID ? null : (this.shown(id) ?? null)
        const reloaded = await readThemeTweakEntry(dir, baseInstalled, this.packageRootOf(id))
        if (reloaded) this.tweaks.set(id, reloaded)
        this.recordTweakBaseFingerprint(id, reloaded)
      })
      this.publish()
      return { status: 'added', asset: assetPath, state: this.state() }
    })
  }

  /** Removes a stored tweak asset under `assets/tweaks/` if present. */
  async removeTweakAsset(id: unknown, assetPath: unknown): Promise<ThemesState> {
    if (typeof id !== 'string' || !THEME_ID.test(id)) throw new Error('Not a theme id')
    if (typeof assetPath !== 'string') throw new Error('Not a tweak asset path')
    const normalized = normalizePackageAssetPath(assetPath)
    if (!normalized || !isThemeTweakAssetPath(normalized)) {
      throw new Error('Not a tweak asset path')
    }
    return this.serial(async () => {
      const dir = join(this.tweaksDir, id)
      await this.runDiskMutation(async () => {
        const resolved = await resolveSafeFileInRoot(dir, normalized)
        if (resolved) {
          await rm(resolved, { force: true })
        }
        const baseInstalled = id === BUILTIN_THEME_ID ? null : (this.shown(id) ?? null)
        const reloaded = await readThemeTweakEntry(dir, baseInstalled, this.packageRootOf(id))
        if (
          reloaded &&
          (!isEmptyThemeTweak(reloaded.tweak) ||
            reloaded.cssText !== null ||
            reloaded.assets.size > 0)
        ) {
          this.tweaks.set(id, reloaded)
          this.recordTweakBaseFingerprint(id, reloaded)
        } else {
          await removeFolder(dir).catch(() => {})
          this.tweaks.delete(id)
          this.tweakBaseFingerprints.delete(id)
        }
      })
      this.publish()
      return this.state()
    })
  }

  /** Clears all per-theme tweaks (manifest, custom CSS, and tweak assets) for `id` in one step. */
  async clearTweak(id: unknown): Promise<ThemesState> {
    if (typeof id !== 'string' || !THEME_ID.test(id)) throw new Error('Not a theme id')
    return this.serial(async () => {
      const existed = await this.runDiskMutation(async () => {
        await removeFolder(join(this.tweaksDir, id))
        const removed = this.tweaks.delete(id)
        this.tweakBaseFingerprints.delete(id)
        return removed
      })
      if (existed) {
        this.publish()
      }
      return this.state()
    })
  }

  /**
   * Builds and validates a complete format 2 theme package merging the chosen base theme (or
   * built-in `kettu`) with its active user tweaks, CSS, and referenced assets.
   */
  async buildMergedPackage(
    id: unknown,
    metadata: ThemePackageExportMetadata,
  ): Promise<ThemePackageResult> {
    if (this.partial) await this.every()
    if (typeof id !== 'string' || !THEME_ID.test(id)) {
      return {
        ok: false,
        error: { code: 'invalid-field', path: 'id', file: 'theme.json', line: 1 },
      }
    }
    const baseInstalled = id === BUILTIN_THEME_ID ? null : (this.shown(id) ?? null)
    if (id !== BUILTIN_THEME_ID && !baseInstalled) {
      return {
        ok: false,
        error: { code: 'invalid-field', path: 'id', file: 'theme.json', line: 1 },
      }
    }

    const baseAssets = new Map<string, Uint8Array>()
    const baseComponents = new Map<string, Uint8Array>()
    let baseCss: string | null = null
    if (baseInstalled) {
      const root = this.packageRootOf(id)
      if (root) {
        const read = await readThemePackageFolder(root)
        if (read.ok && read.payload.kind === 'package') {
          for (const file of read.payload.files) {
            if (file.path === 'theme.css') {
              baseCss = UTF8.decode(file.data)
            } else if (file.path.startsWith('assets/')) {
              baseAssets.set(file.path, file.data)
            } else if (file.path.startsWith(COMPONENTS_DIR)) {
              baseComponents.set(file.path, file.data)
            }
          }
        }
      }
    }

    const tweakEntry = this.tweaks.get(id)
    const tweakAssets = new Map<string, Uint8Array>()
    let tweakCss: string | null = null
    if (tweakEntry) {
      tweakCss = await this.readTweakCss(id)
      if (tweakCss.length === 0) tweakCss = null
      for (const [assetPath, kind] of tweakEntry.assets) {
        const resolved = await resolveSafeFileInRoot(join(this.tweaksDir, id), assetPath)
        if (!resolved) continue
        const bytes = await readCapped(resolved, THEME_ASSET_MAX_BYTES[kind])
        if (bytes) tweakAssets.set(assetPath, bytes)
      }
    }

    return buildMergedThemePackage({
      baseTheme: baseInstalled?.theme ?? null,
      baseCss,
      baseAssets,
      baseComponents,
      tweak: tweakEntry?.tweak ?? null,
      tweakCss,
      tweakAssets,
      metadata,
    })
  }

  /** Reads every validated per-theme tweak bundle for config sync. */
  async syncTweakInputs(): Promise<SyncThemeTweakExport[]> {
    if (this.partial) await this.every()
    const out: SyncThemeTweakExport[] = []
    const entries = [...this.tweaks.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    for (const [themeId, entry] of entries) {
      if (isEmptyThemeTweak(entry.tweak) && entry.cssText === null) continue
      const assets: SyncThemePackageFile[] = []
      for (const [assetPath, kind] of [...entry.assets.entries()].sort(([a], [b]) =>
        a < b ? -1 : a > b ? 1 : 0,
      )) {
        const resolved = await resolveSafeFileInRoot(join(this.tweaksDir, themeId), assetPath)
        if (!resolved) continue
        const bytes = await readCapped(resolved, THEME_ASSET_MAX_BYTES[kind])
        if (!bytes) continue
        assets.push({ path: assetPath, dataBase64: bytes.toString('base64') })
      }
      out.push({
        themeId,
        tweak: entry.tweak,
        ...(entry.cssText !== null ? { cssText: entry.cssText } : {}),
        ...(assets.length > 0 ? { assets } : {}),
      })
    }
    return out
  }

  /** Applies one synced per-theme tweak bundle atomically through the store's validator and queue. */
  async applySyncedThemeTweak(
    item: SyncThemeTweakApplyItem,
  ): Promise<{ applied: boolean; reason?: string }> {
    if (this.partial) await this.every()
    if (!THEME_ID.test(item.themeId)) return { applied: false, reason: 'invalid-id' }
    const rawAssets = item.assets ?? []
    if (rawAssets.length > THEME_PACKAGE_MAX_FILES - 2) {
      return { applied: false, reason: 'too-large' }
    }
    let totalBytes = 0
    const checkedAssets: { path: string; data: Buffer; kind: ThemeAssetKind }[] = []
    const tweakAssetsMap = new Map<string, ThemeAssetKind>()
    for (const file of rawAssets) {
      if (typeof file.path !== 'string' || typeof file.dataBase64 !== 'string') {
        return { applied: false, reason: 'invalid-asset' }
      }
      if (!isThemeTweakAssetPath(file.path)) {
        return { applied: false, reason: 'unsafe-path' }
      }
      const estimated = Math.floor((file.dataBase64.length * 3) / 4)
      if (totalBytes + estimated > THEME_PACKAGE_MAX_BYTES + 4) {
        return { applied: false, reason: 'too-large' }
      }
      const data = Buffer.from(file.dataBase64, 'base64')
      totalBytes += data.byteLength
      if (totalBytes > THEME_PACKAGE_MAX_BYTES) return { applied: false, reason: 'too-large' }
      const checkedAsset = validateThemeAssetBytes(file.path, data)
      if (!checkedAsset.ok) return { applied: false, reason: checkedAsset.error.code }
      checkedAssets.push({ path: file.path, data, kind: checkedAsset.kind })
      tweakAssetsMap.set(file.path, checkedAsset.kind)
    }

    const baseInstalled =
      item.themeId === BUILTIN_THEME_ID ? null : (this.shown(item.themeId) ?? null)
    const enforceExactAssets = item.themeId === BUILTIN_THEME_ID || baseInstalled !== null
    const availableAssets = enforceExactAssets
      ? new Map<string, ThemeAssetKind>(tweakAssetsMap)
      : undefined
    if (baseInstalled && availableAssets) {
      for (const asset of baseInstalled.assets ?? []) {
        const kind = classifyAssetKind(asset)
        if (kind && !availableAssets.has(asset)) availableAssets.set(asset, kind)
      }
    }
    const normalizedCss =
      typeof item.cssText === 'string' && item.cssText.trim().length > 0 ? item.cssText : null
    const syncedAssetBytes = new Map<string, Buffer>(
      checkedAssets.map((asset) => [asset.path, asset.data]),
    )
    const baseRoot = item.themeId === BUILTIN_THEME_ID ? null : this.packageRootOf(item.themeId)
    const svgFilterIds = normalizedCss
      ? await loadSvgFilterIds(
          normalizedCss,
          availableAssets ?? tweakAssetsMap,
          async (assetPath) => {
            if (isThemeTweakAssetPath(assetPath)) return syncedAssetBytes.get(assetPath) ?? null
            if (!baseRoot) return null
            const resolved = await resolveSafeFileInRoot(baseRoot, assetPath)
            if (!resolved) return null
            return readCapped(resolved, THEME_ASSET_MAX_BYTES.svg).catch(() => null)
          },
          { requireAllBaseAssets: enforceExactAssets },
        )
      : undefined
    const checked = validateThemeTweak(item.tweak, {
      file: 'tweak.json',
      baseTheme: baseInstalled?.theme ?? null,
      ...(availableAssets ? { availableAssets } : { tweakAssets: tweakAssetsMap }),
      cssText: normalizedCss,
      ...(svgFilterIds !== undefined ? { svgFilterIds } : {}),
    })
    if (!checked.ok) return { applied: false, reason: checked.error.code }

    const manifestText = `${JSON.stringify(checked.tweak, null, 2)}\n`
    const manifestBytes = Buffer.from(manifestText, 'utf8')
    const cssBytes = normalizedCss ? Buffer.from(normalizedCss, 'utf8') : null
    totalBytes += manifestBytes.byteLength + (cssBytes?.byteLength ?? 0)
    if (totalBytes > THEME_PACKAGE_MAX_BYTES) return { applied: false, reason: 'too-large' }

    if (isEmptyThemeTweak(checked.tweak) && cssBytes === null && checkedAssets.length === 0) {
      await this.clearTweak(item.themeId)
      return { applied: true }
    }

    await this.serial(() =>
      this.runDiskMutation(async () => {
        await mkdir(this.tweaksDir, { recursive: true })
        const targetDir = join(this.tweaksDir, item.themeId)
        const staging = join(this.tweaksDir, `${STAGING_PREFIX}${randomUUID()}`)
        try {
          await mkdir(staging, { recursive: true })
          await writeFile(join(staging, 'tweak.json'), manifestBytes)
          if (cssBytes) await writeFile(join(staging, 'theme.css'), cssBytes)
          for (const asset of checkedAssets) {
            const dest = join(staging, ...asset.path.split('/'))
            await mkdir(dirname(dest), { recursive: true })
            await writeFile(dest, asset.data)
          }
          await replaceFolder(staging, targetDir)
        } catch (error) {
          await rm(staging, { recursive: true, force: true }).catch(() => {})
          throw error
        }
        const reloaded = await readThemeTweakEntry(targetDir, baseInstalled, baseRoot)
        if (reloaded) this.tweaks.set(item.themeId, reloaded)
        else this.tweaks.delete(item.themeId)
        this.recordTweakBaseFingerprint(item.themeId, reloaded)
      }),
    )

    this.publish()
    return { applied: true }
  }

  /** Removes a synced per-theme tweak bundle through the store's serial queue. */
  async removeSyncedThemeTweak(themeId: string): Promise<void> {
    if (this.partial) await this.every()
    if (!THEME_ID.test(themeId)) return
    if (!this.tweaks.has(themeId)) return
    await this.clearTweak(themeId)
  }

  /**
   * Reads installed non-plugin themes for config sync, keeping Marketplace metadata and format 2
   * package files intact.
   */
  async syncInputs(): Promise<SyncThemeExport[]> {
    if (this.partial) await this.every()
    if (this.pendingMutations > 0) await this.waitForMutations()
    const out: SyncThemeExport[] = []
    const entries = [...this.folder.installed]
    for (const entry of entries) {
      if (entry.plugin) continue
      const marketplace = this.sources.marketplace.get(entry.id)
      const layout = this.folder.layouts?.get(entry.id)
      if (layout === 'package' && (entry.hasCss || (entry.assets && entry.assets.length > 0))) {
        const read = await this.withStableDiskRead(
          entry.id,
          () => readThemePackageFolder(join(this.deps.dir, entry.id)),
          (value) => !value.ok || value.payload.kind !== 'package',
        )
        if (!read.ok || read.payload.kind !== 'package') {
          await this.refresh()
          continue
        }
        const latestMarketplace = this.sources.marketplace.get(entry.id) ?? marketplace
        out.push({
          id: entry.id,
          theme: read.theme,
          packageFiles: read.payload.files.map((f) => ({
            path: f.path,
            dataBase64: Buffer.from(f.data).toString('base64'),
          })),
          ...(latestMarketplace ? { marketplace: latestMarketplace } : {}),
        })
        continue
      }
      out.push({
        id: entry.id,
        theme: entry.theme,
        ...(marketplace ? { marketplace } : {}),
      })
    }
    return out
  }

  /**
   * Applies one synced theme through the store's validator, serial write queue, and
   * `theme-sources.json` tracking without changing the active theme choice.
   */
  async applySyncedTheme(item: SyncThemeApplyItem): Promise<{ applied: boolean; reason?: string }> {
    if (
      !THEME_ID.test(item.id) ||
      item.id === BUILTIN_THEME_ID ||
      pluginOfTheme(item.id) !== null
    ) {
      return { applied: false, reason: 'invalid-id' }
    }
    if (item.kind === 'catalog') {
      return { applied: false, reason: 'catalog-removed' }
    }

    const marketplace = item.marketplace
      ? (parseMarketplaceSource(item.marketplace) ?? undefined)
      : undefined

    if (item.packageFiles && item.packageFiles.length > 0) {
      if (item.packageFiles.length > THEME_PACKAGE_MAX_FILES) {
        return { applied: false, reason: 'too-large' }
      }
      let totalBytes = 0
      const files: ThemePackageFile[] = []
      for (const file of item.packageFiles) {
        if (typeof file.path !== 'string' || typeof file.dataBase64 !== 'string') {
          return { applied: false, reason: 'not-package' }
        }
        const estimated = Math.floor((file.dataBase64.length * 3) / 4)
        if (totalBytes + estimated > THEME_PACKAGE_MAX_BYTES + 4) {
          return { applied: false, reason: 'too-large' }
        }
        const buf = Buffer.from(file.dataBase64, 'base64')
        totalBytes += buf.byteLength
        if (totalBytes > THEME_PACKAGE_MAX_BYTES) {
          return { applied: false, reason: 'too-large' }
        }
        files.push({ path: file.path, data: buf })
      }
      const checked = validateThemePackage(files, { appVersion })
      if (!checked.ok) return { applied: false, reason: checked.error.code }
      await this.write(
        item.id,
        { kind: 'package', files: checked.pkg.files },
        checked.pkg.ignored,
        marketplace,
        false,
      )
      return { applied: true }
    }

    const text = serializeThemeManifest(item.theme)
    const read = checkThemeText(text)
    if (!read.ok) return { applied: false, reason: read.error.code }
    await this.write(item.id, read.payload, read.ignored, marketplace, false)
    return { applied: true }
  }

  /**
   * Removes a synced theme through the store's serial queue, clearing `theme-sources.json` and
   * falling back to the built-in Kettu theme when the removed theme was chosen.
   */
  async removeSyncedTheme(id: string): Promise<void> {
    if (this.partial) await this.every()
    if (!THEME_ID.test(id) || id === BUILTIN_THEME_ID || pluginOfTheme(id) !== null) return
    if (
      !this.find(id) &&
      !this.folder.failed.has(id) &&
      !this.sources.catalog.has(id) &&
      !this.sources.marketplace.has(id) &&
      id !== this.chosen
    ) {
      return
    }
    await this.deleteTheme(id)
  }

  /** The name of the theme in a file the renderer built to export, checked in full. */
  exportName(text: unknown): string {
    if (typeof text !== 'string') throw new Error('A theme file must be text')
    const checked = checkThemeText(text)
    if (!checked.ok) throw new Error(`Not a theme file: ${checked.error.code}`)
    return checked.theme.name
  }

  /** An installed theme from a file or the catalog; the ones plugins bring are not these. */
  private find(id: string): InstalledTheme | undefined {
    return this.folder.installed.find((theme) => theme.id === id)
  }

  /** A theme that can show: an installed one, or one a plugin brings. */
  private shown(id: string): InstalledTheme | undefined {
    return this.find(id) ?? this.plugin.installed.find((theme) => theme.id === id)
  }

  /** The file or package folder of a theme the store holds, for an id from a window or device. */
  fileOf(id: unknown): string {
    if (typeof id !== 'string' || !(this.find(id) || this.folder.failed.has(id))) {
      throw new Error('Not an installed theme')
    }
    const layout = this.folder.layouts?.get(id)
    return layout === 'package' ? join(this.deps.dir, id) : join(this.deps.dir, `${id}.json`)
  }

  private async deleteTheme(id: string): Promise<void> {
    const wasChosen = id === this.chosen
    await this.serial(() =>
      this.runDiskMutation(async () => {
        await Promise.all([
          rm(join(this.deps.dir, `${id}.json`), { force: true }),
          removeFolder(join(this.deps.dir, id)),
        ])
        this.folder = await this.readUserFolder(id)
        await this.record(id, undefined)
      }),
    )
    if (wasChosen) {
      this.deps.select(BUILTIN_THEME_ID)
      // If select did not synchronously update chosen (e.g. headless stub), still notify listeners.
      if (this.chosen === id) this.publish()
    } else {
      this.publish()
    }
  }

  private async writeUnlocked(
    id: string,
    payload: ThemePayload,
    marketplace?: ThemeMarketplaceSource,
    github?: ThemeGithubSource,
  ): Promise<void> {
    await this.runDiskMutation(async () => {
      // The same files again would count as an edit, and have every client load them anew.
      if (!(await this.holds(id, payload))) {
        await writeThemePayload(
          this.deps.dir,
          id,
          payload,
          this.deps.onWritePhase
            ? () => this.deps.onWritePhase!({ id, phase: 'backup-moved' })
            : undefined,
        )
        this.folder = await this.readUserFolder(id)
      }
      await this.record(id, marketplace, github)
    })
  }

  private finishWrite(
    id: string,
    ignored: string[],
    choose: boolean,
    select: ThemeSelect,
  ): { status: 'installed'; id: string; ignored: string[] } {
    if (choose && select !== this.deps.select) {
      select(id)
      this.publish()
    } else if (choose && id !== this.chosen) {
      // Through the setting, unless the theme is the chosen one already.
      select(id)
      // A component pack changes no theme, so nothing came back to say it is there.
      if (id !== this.chosen) this.publish()
    } else this.publish()
    return { status: 'installed', id, ignored }
  }

  /**
   * Installs a checked file/package and records where it came from: the Marketplace, or a file.
   * Installing applies the theme unless `choose` is false, as for an update or config sync.
   */
  private async write(
    id: string,
    payload: ThemePayload,
    ignored: string[],
    marketplace?: ThemeMarketplaceSource,
    choose = true,
    select: ThemeSelect = this.deps.select,
    github?: ThemeGithubSource,
  ): Promise<{ status: 'installed'; id: string; ignored: string[] }> {
    await this.serial(async () => {
      this.folder = await this.readUserFolder()
      await this.writeUnlocked(id, payload, marketplace, github)
    })
    return this.finishWrite(id, ignored, choose, select)
  }

  /** Records the Marketplace or GitHub origin a theme was installed from, or drops its record when undefined. */
  private async record(
    id: string,
    marketplace: ThemeMarketplaceSource | undefined,
    github: ThemeGithubSource | undefined = undefined,
  ): Promise<void> {
    const prevMarket = this.sources.marketplace.get(id)
    const prevGithub = this.sources.github.get(id)
    const hadCatalog = this.sources.catalog.has(id)
    if (
      !hadCatalog &&
      JSON.stringify(prevMarket) === JSON.stringify(marketplace) &&
      JSON.stringify(prevGithub) === JSON.stringify(github)
    ) {
      return
    }
    this.sources.catalog.delete(id)
    if (marketplace === undefined) this.sources.marketplace.delete(id)
    else this.sources.marketplace.set(id, marketplace)
    if (github === undefined) this.sources.github.delete(id)
    else this.sources.github.set(id, github)
    // Records of themes no longer installed go with this write.
    const keepKey = (key: string) => this.find(key) || this.folder.failed.has(key)
    const keptCatalog = [...this.sources.catalog].filter(([key]) => keepKey(key))
    const keptMarket = [...this.sources.marketplace].filter(([key]) => keepKey(key))
    const keptGithub = [...this.sources.github].filter(([key]) => keepKey(key))
    Object.assign(this.sources, {
      catalog: new Map(keptCatalog),
      marketplace: new Map(keptMarket),
      github: new Map(keptGithub),
    })
    if (isUnread(this.deps.sourcesFile)) return
    const data = {
      version: 1,
      catalog: Object.fromEntries(keptCatalog),
      marketplace: Object.fromEntries(keptMarket),
      ...(keptGithub.length > 0 ? { github: Object.fromEntries(keptGithub) } : {}),
    }
    await writeFileAtomic(this.deps.sourcesFile, `${JSON.stringify(data, null, 2)}\n`)
  }

  private async waitForMutations(): Promise<void> {
    while (this.pendingMutations > 0) {
      await this.queue
    }
  }

  private async runDiskMutation<T>(task: () => Promise<T>): Promise<T> {
    this.activeMutations += 1
    this.mutationVersion += 1
    try {
      return await task()
    } finally {
      this.activeMutations -= 1
      this.mutationVersion += 1
    }
  }

  private async withStableDiskRead<T>(
    id: string,
    read: () => Promise<T>,
    isEmpty: (value: T) => boolean,
  ): Promise<T> {
    if (this.partial && !this.partial.ids.has(id)) await this.whole()
    if (this.pendingMutations > 0) await this.waitForMutations()
    for (let attempt = 0; attempt < 3; attempt++) {
      const startVersion = this.mutationVersion
      const result = await read()
      if (
        !isEmpty(result) ||
        (this.mutationVersion === startVersion &&
          this.pendingMutations === 0 &&
          this.activeMutations === 0)
      ) {
        return result
      }
      if (this.pendingMutations > 0) await this.waitForMutations()
    }
    return read()
  }

  private enqueueSerial<T>(task: () => Promise<T>): Promise<T> {
    this.pendingMutations += 1
    const run = this.queue.then(task, task).finally(() => {
      this.pendingMutations -= 1
    })
    this.queue = run.catch(() => undefined)
    return run
  }

  private serial<T>(task: () => Promise<T>): Promise<T> {
    // Non-coalesced operations act as a FIFO barrier so later tweaks never merge ahead of them.
    this.pendingTweakBatches.clear()
    // Before it queues, as reading the rest waits for the queue.
    if (this.partial) return this.every().then(() => this.enqueueSerial(task))
    return this.enqueueSerial(task)
  }

  private publish(): void {
    if (this.held) this.held.changed = true
    else this.deps.changed(this.state(), this.chosenTheme())
  }

  private logFailure(): void {
    const { failed } = this.state()
    // Not of one that is only yet to be read.
    if (failed && (!this.partial || this.partial.ids.has(failed.id))) {
      log.warn(`The theme ${failed.id} could not load (${describeFailure(failed.failure)})`)
    }
  }
}
