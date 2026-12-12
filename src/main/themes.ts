// The themes folder in the data folder: every format 1 file and format 2 package checked in full
// before anything is written, installing from a file, zip, folder or the catalog, replacing and
// removing them, per-theme sources, plugin themes, and sync reads/writes.

import { createHash, randomUUID } from 'node:crypto'
import { lstat, mkdir, open, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, join, posix, sep } from 'node:path'
import type { Readable } from 'node:stream'
import { crc32 } from 'node:zlib'
import JSZip from 'jszip'
import { PLUGIN_THEMES_VERSION, pluginOfTheme, type PluginThemeEntry } from '@shared/plugin-themes'
import { PLUGIN_ID } from '@shared/plugins'
import type { HostThemes } from '@shared/remote/host-admin'
import {
  normalizePackageAssetPath,
  safeThemePackagePath,
  validateThemeCss,
  type ThemeAssetKind,
} from '@shared/theme-css'
import { validateThemePackage, type ThemePackageFile } from '@shared/theme-package'
import { themeAssetMimeType } from '@shared/theme-protocol'
import {
  BUILTIN_THEME_ID,
  gradientFallbackColor,
  parseColor,
  parseThemeFile,
  plainText,
  serializeThemeManifest,
  THEME_ASSET_MAX_BYTES,
  THEME_ID,
  THEME_MAX_BYTES,
  THEME_PACKAGE_MAX_BYTES,
  THEME_PACKAGE_MAX_FILES,
  themeField,
  themeSlug,
  toHex,
  type CatalogInstallResult,
  type CatalogState,
  type CatalogTheme,
  type FailedPluginTheme,
  type InstalledTheme,
  type Rgba,
  type Theme,
  type ThemeColors,
  type ThemeFileError,
  type ThemeInstallResult,
  type ThemeLoadFailure,
  type ThemeMode,
  type ThemeSafeModeState,
  type ThemesState,
} from '@shared/themes'
import { readJsonFile, writeFileAtomic } from './json-file'
import { createLogger, describeError } from './log'
import type { ThemeCatalog } from './theme-catalog'
import { compareVersions } from './update-state'

const log = createLogger('themes')

// Fatal, so a file that is not UTF-8 is refused rather than read with replacement characters.
const UTF8 = new TextDecoder('utf-8', { fatal: true })
const UTF8_ENCODER = new TextEncoder()

// Zip entry Unix mode type bits; anything other than a plain file or directory is refused.
const TYPE_BITS = 0o170000
const REGULAR = 0o100000
const DIRECTORY = 0o040000
const MAX_FOLDER_DEPTH = 16
const STAGING_PREFIX = '.staging-'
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
  catalogVersion?: string
  theme?: Theme
  packageFiles?: SyncThemePackageFile[]
}

export type SyncThemeApplyItem =
  | { kind: 'catalog'; id: string; catalogVersion: string }
  | { kind: 'custom'; id: string; theme: Theme; packageFiles?: SyncThemePackageFile[] }

/** The file's bytes, or null when it holds more than `max`. */
async function readCapped(path: string, max: number): Promise<Buffer | null> {
  const handle = await open(path, 'r')
  try {
    const buffer = Buffer.alloc(max + 1)
    let length = 0
    while (length < buffer.length) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length)
      if (bytesRead === 0) break
      length += bytesRead
    }
    return length > max ? null : buffer.subarray(0, length)
  } finally {
    await handle.close()
  }
}

function classifyAssetKind(relativePath: string): ThemeAssetKind | null {
  const slash = relativePath.lastIndexOf('/')
  const name = slash >= 0 ? relativePath.slice(slash + 1) : relativePath
  const dot = name.lastIndexOf('.')
  const ext = dot > 0 ? name.slice(dot).toLowerCase() : ''
  if (
    ext === '.png' ||
    ext === '.jpg' ||
    ext === '.jpeg' ||
    ext === '.webp' ||
    ext === '.gif' ||
    ext === '.avif'
  ) {
    return 'image'
  }
  if (ext === '.svg') return 'svg'
  if (ext === '.mp4' || ext === '.webm') return 'video'
  if (ext === '.woff2' || ext === '.ttf' || ext === '.otf') return 'font'
  if (ext === '.wav' || ext === '.mp3' || ext === '.ogg' || ext === '.m4a' || ext === '.flac') {
    return 'audio'
  }
  if (ext === '.json') return 'code'
  return null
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
      if (typeof expected !== 'number' || expected >>> 0 !== crc >>> 0) {
        reject(new Error('not-package'))
      } else {
        resolve(Buffer.concat(chunks, size))
      }
    })
  })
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
  const result = parseThemeFile(text, { file })
  if (!result.ok) return result
  // Single JSON file cannot carry extra assets; reject if manifest references package assets.
  if (result.assetRefs.length > 0) {
    const first = result.assetRefs[0]!
    return {
      ok: false,
      error: { code: 'missing-asset', asset: first.asset, file, line: first.line },
    }
  }
  return {
    ok: true,
    theme: result.theme,
    ignored: result.ignored,
    hasCss: false,
    assets: [],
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
    const declared = (entry as unknown as DeclaredZipEntry)._data?.uncompressedSize ?? 0
    if (declared < 0 || declaredBytes + declared > THEME_PACKAGE_MAX_BYTES) {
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

  const checked = validateThemePackage(files)
  if (!checked.ok) return checked
  return {
    ok: true,
    theme: checked.pkg.theme,
    ignored: checked.pkg.ignored,
    hasCss: checked.pkg.cssText !== null,
    assets: [...checked.pkg.assets.keys()].sort(),
    payload: { kind: 'package', files: checked.pkg.files },
  }
}

/** Reads and validates a theme folder from disk without following symlinks. */
export async function readThemePackageFolder(root: string): Promise<ThemeReadResult> {
  try {
    const rootInfo = await lstat(root)
    if (rootInfo.isSymbolicLink()) {
      return { ok: false, error: { code: 'unsafe-path', file: basename(root), line: 1 } }
    }
    if (!rootInfo.isDirectory()) {
      return { ok: false, error: { code: 'not-package', file: 'theme.json', line: 1 } }
    }
  } catch (error) {
    log.warn(`Could not read ${root}: ${describeError(error)}`)
    return { ok: false, error: { code: 'unreadable' } }
  }

  const files: ThemePackageFile[] = []
  let totalBytes = 0

  const walkDir = async (
    dir: string,
    prefix: string,
    depth: number,
  ): Promise<ThemeFileError | null> => {
    if (depth > MAX_FOLDER_DEPTH) {
      return { code: 'unsafe-path', file: prefix || 'theme.json', line: 1 }
    }
    const entries = await readdir(dir, { withFileTypes: true })
    entries.sort((a, b) => a.name.localeCompare(b.name))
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
      const info = await lstat(full)
      if (info.isSymbolicLink() || !info.isFile()) {
        return { code: 'unsafe-path', file: relative, line: 1 }
      }
      if (totalBytes + info.size > THEME_PACKAGE_MAX_BYTES) {
        return { code: 'too-large', file: relative, line: 1 }
      }
      const data = await readCapped(full, THEME_PACKAGE_MAX_BYTES - totalBytes)
      if (!data) {
        return { code: 'too-large', file: relative, line: 1 }
      }
      totalBytes += data.byteLength
      files.push({ path: relative, data })
    }
    return null
  }

  try {
    const walkError = await walkDir(root, '', 0)
    if (walkError) return { ok: false, error: walkError }
  } catch (error) {
    log.warn(`Could not read ${root}: ${describeError(error)}`)
    return { ok: false, error: { code: 'unreadable' } }
  }

  const checked = validateThemePackage(files)
  if (!checked.ok) return checked
  return {
    ok: true,
    theme: checked.pkg.theme,
    ignored: checked.pkg.ignored,
    hasCss: checked.pkg.cssText !== null,
    assets: [...checked.pkg.assets.keys()].sort(),
    payload: { kind: 'package', files: checked.pkg.files },
  }
}

/** Reads a single `.json` theme file from disk (rejecting symlinks). */
async function readSingleJsonTheme(path: string): Promise<ThemeReadResult> {
  try {
    const info = await lstat(path)
    if (info.isSymbolicLink()) {
      return { ok: false, error: { code: 'unsafe-path', file: basename(path), line: 1 } }
    }
    if (!info.isFile()) return { ok: false, error: { code: 'unreadable' } }
  } catch (error) {
    log.warn(`Could not read ${path}: ${describeError(error)}`)
    return { ok: false, error: { code: 'unreadable' } }
  }
  let data: Buffer | null
  try {
    data = await readCapped(path, THEME_MAX_BYTES)
  } catch (error) {
    log.warn(`Could not read ${path}: ${describeError(error)}`)
    return { ok: false, error: { code: 'unreadable' } }
  }
  if (!data) return { ok: false, error: { code: 'too-large', file: basename(path), line: 1 } }
  return checkThemeJsonBytes(data, basename(path))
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

/** Checks bytes downloaded from the catalog (`.json` or `.zip`). */
async function checkCatalogBytes(
  file: string,
  data: Buffer,
): Promise<Exclude<ThemeReadResult, { ok: false }> | { ok: false; error: ThemeFileError }> {
  if (file.toLowerCase().endsWith('.zip') || isZipBytes(data)) {
    return checkThemeZipBytes(data)
  }
  return checkThemeJsonBytes(data, basename(file))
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
  }
}

/** What the folder holds: the themes that pass the check, by name, and why the others fail. */
export interface ThemeFolder {
  installed: InstalledTheme[]
  failed: Map<string, ThemeLoadFailure>
  /** Disk layout for each known theme id (`<id>.json` vs `<id>/`). */
  layouts?: Map<string, 'file' | 'package'>
  /** Validated on-disk package root directory for each folder-based theme id. */
  packageRoots?: Map<string, string>
  /** Plugin themes that failed validation, with plugin metadata for visible display. */
  failedPlugins?: FailedPluginTheme[]
}

/** Reads every `<id>.json` and `<id>/` package in the folder; a missing folder holds no themes. */
export async function readThemeFolder(dir: string): Promise<ThemeFolder> {
  const layouts = new Map<string, 'file' | 'package'>()
  const packageRoots = new Map<string, string>()
  const folder: ThemeFolder = { installed: [], failed: new Map(), layouts, packageRoots }
  let entries
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      log.warn(`Could not read ${dir}: ${describeError(error)}`)
    }
    return folder
  }

  const candidates = new Map<
    string,
    { kind: 'file' | 'package'; fullPath: string; label: string }
  >()
  for (const entry of entries) {
    if (entry.name.startsWith(STAGING_PREFIX) || OS_JUNK_FILES.has(entry.name.toLowerCase())) {
      continue
    }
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
  const results = await Promise.all(
    list.map(([, item]) =>
      item.kind === 'package'
        ? readThemePackageFolder(item.fullPath)
        : readSingleJsonTheme(item.fullPath),
    ),
  )
  list.forEach(([id, item], i) => {
    layouts.set(id, item.kind)
    const result = results[i]!
    if (result.ok) {
      if (item.kind === 'package') packageRoots.set(id, item.fullPath)
      folder.installed.push(toInstalled(id, result))
      return
    }
    const failure: ThemeLoadFailure =
      result.error.code === 'unreadable'
        ? { code: 'unreadable' }
        : { code: 'invalid', error: result.error }
    folder.failed.set(id, failure)
    log.warn(`Skipped themes/${item.label}: ${describeFailure(failure)}`)
  })
  folder.installed.sort(
    (a, b) => a.theme.name.localeCompare(b.theme.name) || a.id.localeCompare(b.id),
  )
  return folder
}

const snapshot = (...folders: ThemeFolder[]) =>
  JSON.stringify(
    folders.map((folder) => [folder.installed, [...folder.failed], folder.failedPlugins ?? []]),
  )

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
 */
export async function readPluginThemes(
  indexFile: string,
  platform: NodeJS.Platform = process.platform,
): Promise<ThemeFolder> {
  const failedPlugins: FailedPluginTheme[] = []
  const packageRoots = new Map<string, string>()
  const folder: ThemeFolder = { installed: [], failed: new Map(), packageRoots, failedPlugins }
  const read = await readJsonFile(indexFile)
  if (read.kind === 'unreadable') log.warn(`plugin-themes.json is unreadable: ${read.reason}`)
  if (read.kind !== 'ok') return folder
  const entries = pluginThemeEntries(read.value, platform)
  const isPackageEntry = (file: string): boolean =>
    basename(file) === 'theme.json' && basename(dirname(file)) !== 'themes'
  const results = await Promise.all(
    entries.map((entry) =>
      isPackageEntry(entry.file)
        ? readThemePackageFolder(dirname(entry.file))
        : readSingleJsonTheme(entry.file),
    ),
  )
  entries.forEach((entry, i) => {
    const result = results[i]!
    const plugin = { id: entry.pluginId, title: entry.plugin }
    if (result.ok) {
      if (isPackageEntry(entry.file)) packageRoots.set(entry.id, dirname(entry.file))
      folder.installed.push({ ...toInstalled(entry.id, result), plugin })
      return
    }
    const failure: ThemeLoadFailure =
      result.error.code === 'unreadable'
        ? { code: 'unreadable' }
        : { code: 'invalid', error: result.error }
    folder.failed.set(entry.id, failure)
    failedPlugins.push({ id: entry.id, plugin, failure })
    log.warn(`Skipped the plugin theme ${entry.id}: ${describeFailure(failure)}`)
  })
  folder.installed.sort(
    (a, b) => a.theme.name.localeCompare(b.theme.name) || a.id.localeCompare(b.id),
  )
  failedPlugins.sort(
    (a, b) => a.plugin.title.localeCompare(b.plugin.title) || a.id.localeCompare(b.id),
  )
  return folder
}

/** Which installed themes came from the catalog, by id, and the version each was installed at. */
export type ThemeSources = Map<string, string>

/** Reads `theme-sources.json`; a missing or unreadable file counts every theme as a file theme. */
export async function readThemeSources(path: string): Promise<ThemeSources> {
  const sources: ThemeSources = new Map()
  const read = await readJsonFile(path)
  if (read.kind === 'unreadable') log.warn(`theme-sources.json is unreadable: ${read.reason}`)
  if (read.kind !== 'ok') return sources
  const { value } = read
  if (!isRecord(value) || value['version'] !== 1 || !isRecord(value['catalog'])) {
    log.warn('theme-sources.json is invalid; every theme counts as installed from a file')
    return sources
  }
  for (const [id, version] of Object.entries(value['catalog'])) {
    const checked = themeField('version', version)
    if (THEME_ID.test(id) && checked !== null) sources.set(id, checked)
  }
  return sources
}

async function writeThemePayload(dir: string, id: string, payload: ThemePayload): Promise<void> {
  await mkdir(dir, { recursive: true })
  const jsonPath = join(dir, `${id}.json`)
  const pkgPath = join(dir, id)
  if (payload.kind === 'file') {
    await writeFileAtomic(jsonPath, payload.text)
    await rm(pkgPath, { recursive: true, force: true })
    return
  }

  const staging = join(dir, `${STAGING_PREFIX}${randomUUID()}`)
  const backup = join(dir, `${STAGING_PREFIX}old-${randomUUID()}`)
  let movedOld = false
  try {
    await mkdir(staging, { recursive: true })
    for (const file of payload.files) {
      const target = join(staging, ...file.path.split('/'))
      await mkdir(dirname(target), { recursive: true })
      await writeFile(target, file.data)
    }
    try {
      await rename(pkgPath, backup)
      movedOld = true
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    await rename(staging, pkgPath)
    if (movedOld) await rm(backup, { recursive: true, force: true }).catch(() => {})
    await rm(jsonPath, { force: true }).catch(() => {})
  } catch (error) {
    if (movedOld) {
      await rename(backup, pkgPath).catch(() => {})
    }
    await rm(staging, { recursive: true, force: true }).catch(() => {})
    throw error
  }
}

export interface ThemeStoreDeps {
  /** `themes/` in the data folder. */
  dir: string
  /** `theme-sources.json` in the data folder, beside `themes/`. */
  sourcesFile: string
  /** `plugin-themes.json` in the data folder, the index of the themes plugins bring. */
  pluginFile: string
  catalog: ThemeCatalog
  /** Makes `id` the setting; the change comes back through `choose`. */
  select(id: string): void
  /** After an install, a removal, a change found on disk or another theme chosen. */
  changed(state: ThemesState, chosen: Theme | null): void
}

/** Makes an installed theme the one that shows: the setting's, or a device's own. */
export type ThemeSelect = (id: string) => void

/** Owns the themes folder; the setting, `appearance.colorTheme`, says which theme shows. */
export class ThemeStore {
  // A checked package that an install answer offered to put in place of an installed theme, with
  // the catalog version it comes at, if it comes from the catalog.
  private pending: {
    token: string
    id: string
    payload: ThemePayload
    ignored: string[]
    catalog?: string
    select: ThemeSelect
  } | null = null
  // Changes to the folder, one at a time, so two installs never write the same file at once.
  private queue: Promise<unknown> = Promise.resolve()
  private safeModeState: ThemeSafeModeState | null = null

  constructor(
    private folder: ThemeFolder,
    private sources: ThemeSources,
    // The themes plugins bring, which only the plugins add or remove.
    private plugin: ThemeFolder,
    private chosen: string,
    private readonly deps: ThemeStoreDeps,
  ) {
    this.logFailure()
  }

  state(): ThemesState {
    const { chosen, folder, plugin, sources, safeModeState } = this
    const failure: ThemeLoadFailure | null =
      chosen === BUILTIN_THEME_ID || this.shown(chosen)
        ? null
        : (folder.failed.get(chosen) ?? plugin.failed.get(chosen) ?? { code: 'missing' })
    const files = folder.installed.map((theme) => {
      const catalog = sources.get(theme.id)
      return catalog === undefined ? theme : { ...theme, catalog }
    })
    const installed = [...files, ...plugin.installed].sort(
      (a, b) => a.theme.name.localeCompare(b.theme.name) || a.id.localeCompare(b.id),
    )
    const failedPlugins = plugin.failedPlugins ? [...plugin.failedPlugins] : []
    return {
      installed,
      chosen,
      failed: failure && { id: chosen, failure },
      ...(failedPlugins.length > 0 ? { failedPlugins } : {}),
      ...(safeModeState ? { safeMode: safeModeState } : {}),
    }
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

  /** Validated on-disk package root directory for a package theme id, or null. */
  packageRootOf(id: string): string | null {
    if (!THEME_ID.test(id) || id === BUILTIN_THEME_ID) return null
    if (!this.shown(id)) return null
    return this.folder.packageRoots?.get(id) ?? this.plugin.packageRoots?.get(id) ?? null
  }

  /** Resolves a validated package asset inside `id` to its real on-disk file path, rejecting symlinks. */
  async resolvePackageAssetPath(id: string, assetPath: string): Promise<string | null> {
    const installed = this.shown(id)
    const root = this.packageRootOf(id)
    if (!installed || !root) return null
    const normalized = normalizePackageAssetPath(assetPath)
    if (!normalized || !installed.assets?.includes(normalized)) return null
    return resolveSafeFileInRoot(root, normalized)
  }

  /** Reads and re-validates a package theme's `theme.css`, or returns null when absent/invalid. */
  async readPackageCss(id: string): Promise<string | null> {
    const installed = this.shown(id)
    const root = this.packageRootOf(id)
    if (!installed || !root || !installed.hasCss) return null
    const cssPath = await resolveSafeFileInRoot(root, 'theme.css')
    if (!cssPath) return null
    try {
      const data = await readCapped(cssPath, THEME_ASSET_MAX_BYTES.css)
      if (!data) return null
      const cssText = UTF8.decode(data)
      const assetsMap = new Map<string, ThemeAssetKind>()
      for (const asset of installed.assets ?? []) {
        const kind = classifyAssetKind(asset)
        if (kind) assetsMap.set(asset, kind)
      }
      const checked = validateThemeCss(cssText, assetsMap, { file: 'theme.css' })
      return checked.ok ? cssText : null
    } catch {
      return null
    }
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
    const resolved = await this.resolvePackageAssetPath(id, normalized)
    if (!resolved) return null
    try {
      const bytes = await readCapped(resolved, THEME_ASSET_MAX_BYTES[kind])
      if (!bytes) return null
      return { bytes, mimeType }
    } catch {
      return null
    }
  }

  /** What a device lists: every theme the host holds, whichever one this host shows. */
  hostThemes(): HostThemes {
    const failed = [...this.folder.failed, ...this.plugin.failed].map(([id, failure]) => ({
      id,
      failure,
    }))
    const failedPlugins = this.plugin.failedPlugins ? [...this.plugin.failedPlugins] : []
    return {
      installed: this.state().installed,
      failed,
      ...(failedPlugins.length > 0 ? { failedPlugins } : {}),
    }
  }

  /** Ids of user theme files in `themes/` that failed to read or parse (excludes plugin themes). */
  failedThemeIds(): string[] {
    return [...this.folder.failed.keys()]
  }

  /** The chosen theme, or null while the built-in one or safe mode shows. */
  chosenTheme(): Theme | null {
    if (this.safeModeState?.active) return null
    return this.shown(this.chosen)?.theme ?? null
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

  /** `themes:get`: reads the folder again, so a file changed by hand shows. */
  async refresh(): Promise<ThemesState> {
    const before = snapshot(this.folder, this.plugin)
    const [folder, plugin] = await Promise.all([
      readThemeFolder(this.deps.dir),
      readPluginThemes(this.deps.pluginFile),
    ])
    this.folder = folder
    this.plugin = plugin
    if (snapshot(this.folder, this.plugin) !== before) this.publish()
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
    this.folder = await readThemeFolder(this.deps.dir)
    const installed = this.find(id)
    if (installed || this.folder.failed.has(id)) {
      const token = randomUUID()
      this.pending = { token, id, payload: read.payload, ignored: read.ignored, select }
      return {
        status: 'conflict',
        token,
        name: read.theme.name,
        installedName: installed?.theme.name ?? id,
      }
    }
    return this.write(id, read.payload, read.ignored, undefined, true, select)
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
      pending.catalog,
      true,
      pending.select,
    )
  }

  /**
   * `themes:catalog`: the catalog's themes and what installing each does, from the index read when
   * `refresh` is set or the first time, otherwise from the one read last.
   */
  async catalog(refresh: unknown): Promise<CatalogState> {
    const index = await this.deps.catalog.index(refresh === true)
    if (!index.ok) return { status: index.error }
    const themes = index.entries.map(({ id, name, author, version, license, preview }) => {
      const installedAt = this.find(id) && this.sources.get(id)
      const action: CatalogTheme['action'] = !installedAt
        ? 'install'
        : compareVersions(version, installedAt) > 0
          ? 'update'
          : 'installed'
      return { id, name, author, version, license, preview, action }
    })
    themes.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id))
    return { status: 'ok', themes }
  }

  /**
   * `themes:install-catalog`: downloads a theme the last index lists and installs it. A theme
   * installed from the catalog is replaced without asking, and an update keeps the chosen theme;
   * one installed from a file is named for `themes:replace` first.
   */
  async installCatalog(
    id: unknown,
    select: ThemeSelect = this.deps.select,
  ): Promise<CatalogInstallResult> {
    this.pending = null
    const entry = typeof id === 'string' ? this.deps.catalog.find(id) : undefined
    if (!entry) throw new Error('Not a theme in the catalog')
    const data = await this.deps.catalog.download(entry)
    if (!Buffer.isBuffer(data)) return { status: 'failed', error: data }
    const read = await checkCatalogBytes(entry.file, data)
    if (!read.ok) return { status: 'failed', error: read.error }
    if (themeId(read.theme.name) !== entry.id)
      return { status: 'failed', error: { code: 'mismatch' } }
    this.folder = await readThemeFolder(this.deps.dir)
    const installed = this.find(entry.id)
    const fromCatalog = installed && this.sources.has(entry.id)
    if ((installed || this.folder.failed.has(entry.id)) && !fromCatalog) {
      const token = randomUUID()
      this.pending = {
        token,
        id: entry.id,
        payload: read.payload,
        ignored: read.ignored,
        catalog: entry.version,
        select,
      }
      return {
        status: 'conflict',
        token,
        name: read.theme.name,
        installedName: installed?.theme.name ?? entry.id,
      }
    }
    return this.write(entry.id, read.payload, read.ignored, entry.version, !fromCatalog, select)
  }

  /** `themes:remove`: deletes the file/package; removing the chosen theme brings back Kettu. */
  async remove(id: unknown): Promise<void> {
    if (typeof id !== 'string' || !(this.find(id) || this.folder.failed.has(id))) {
      throw new Error('Not an installed theme')
    }
    await this.deleteTheme(id)
  }

  /**
   * Reads installed non-plugin themes for config sync, keeping catalog source versions and format 2
   * package files intact.
   */
  async syncInputs(): Promise<SyncThemeExport[]> {
    const out: SyncThemeExport[] = []
    for (const entry of this.folder.installed) {
      if (entry.plugin) continue
      const catalogVersion = this.sources.get(entry.id)
      if (catalogVersion !== undefined) {
        out.push({ id: entry.id, catalogVersion })
        continue
      }
      const layout = this.folder.layouts?.get(entry.id)
      if (layout === 'package' && (entry.hasCss || (entry.assets && entry.assets.length > 0))) {
        const read = await readThemePackageFolder(join(this.deps.dir, entry.id))
        if (!read.ok || read.payload.kind !== 'package') {
          this.folder = await readThemeFolder(this.deps.dir)
          continue
        }
        out.push({
          id: entry.id,
          theme: read.theme,
          packageFiles: read.payload.files.map((f) => ({
            path: f.path,
            dataBase64: Buffer.from(f.data).toString('base64'),
          })),
        })
        continue
      }
      out.push({ id: entry.id, theme: entry.theme })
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
      const version = themeField('version', item.catalogVersion)
      if (version === null) return { applied: false, reason: 'invalid-version' }
      if (this.find(item.id) && this.sources.get(item.id) === version) {
        return { applied: false }
      }
      let entry = this.deps.catalog.find(item.id)
      if (!entry) {
        const idx = await this.deps.catalog.index(false)
        if (idx.ok) entry = this.deps.catalog.find(item.id)
      }
      if (!entry) {
        const idx = await this.deps.catalog.index(true)
        if (idx.ok) entry = this.deps.catalog.find(item.id)
      }
      if (!entry) return { applied: false, reason: 'catalog-not-found' }
      const data = await this.deps.catalog.download(entry)
      if (!Buffer.isBuffer(data)) return { applied: false, reason: data.code }
      const read = await checkCatalogBytes(entry.file, data)
      if (!read.ok) return { applied: false, reason: read.error.code }
      if (themeId(read.theme.name) !== entry.id) return { applied: false, reason: 'mismatch' }
      await this.write(entry.id, read.payload, read.ignored, entry.version, false)
      return { applied: true }
    }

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
      const checked = validateThemePackage(files)
      if (!checked.ok) return { applied: false, reason: checked.error.code }
      await this.write(
        item.id,
        { kind: 'package', files: checked.pkg.files },
        checked.pkg.ignored,
        undefined,
        false,
      )
      return { applied: true }
    }

    const text = serializeThemeManifest(item.theme)
    const read = checkThemeText(text)
    if (!read.ok) return { applied: false, reason: read.error.code }
    await this.write(item.id, read.payload, read.ignored, undefined, false)
    return { applied: true }
  }

  /**
   * Removes a synced theme through the store's serial queue, clearing `theme-sources.json` and
   * falling back to the built-in Kettu theme when the removed theme was chosen.
   */
  async removeSyncedTheme(id: string): Promise<void> {
    if (!THEME_ID.test(id) || id === BUILTIN_THEME_ID || pluginOfTheme(id) !== null) return
    if (
      !this.find(id) &&
      !this.folder.failed.has(id) &&
      !this.sources.has(id) &&
      id !== this.chosen
    ) {
      return
    }
    await this.deleteTheme(id)
  }

  /** The name of the theme in a file the renderer built to export, checked in full. */
  exportName(text: unknown): string {
    if (typeof text !== 'string') throw new Error('A theme file must be text')
    if (UTF8_ENCODER.encode(text).byteLength > THEME_MAX_BYTES) {
      throw new Error('Not a theme file: too-large')
    }
    const parsed = parseThemeFile(text)
    if (!parsed.ok) throw new Error(`Not a theme file: ${parsed.error.code}`)
    return parsed.theme.name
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
    await this.serial(async () => {
      await Promise.all([
        rm(join(this.deps.dir, `${id}.json`), { force: true }),
        rm(join(this.deps.dir, id), { recursive: true, force: true }),
      ])
      this.folder = await readThemeFolder(this.deps.dir)
      await this.record(id, undefined)
    })
    if (wasChosen) {
      this.deps.select(BUILTIN_THEME_ID)
      // If select did not synchronously update chosen (e.g. headless stub), still notify listeners.
      if (this.chosen === id) this.publish()
    } else {
      this.publish()
    }
  }

  /**
   * Installs a checked file/package and records where it came from: the catalog at `catalog`, or a
   * file. Installing applies the theme unless `choose` is false, as for an update or config sync.
   */
  private async write(
    id: string,
    payload: ThemePayload,
    ignored: string[],
    catalog?: string,
    choose = true,
    select: ThemeSelect = this.deps.select,
  ): Promise<{ status: 'installed'; id: string; ignored: string[] }> {
    await this.serial(async () => {
      await writeThemePayload(this.deps.dir, id, payload)
      this.folder = await readThemeFolder(this.deps.dir)
      await this.record(id, catalog)
    })
    if (choose && select !== this.deps.select) {
      select(id)
      this.publish()
    } else if (choose && id !== this.chosen) {
      // Through the setting, unless the theme is the chosen one already.
      select(id)
    } else this.publish()
    return { status: 'installed', id, ignored }
  }

  /** Records the catalog version a theme was installed at, or drops its record when undefined. */
  private async record(id: string, catalog: string | undefined): Promise<void> {
    if (catalog === this.sources.get(id)) return
    if (catalog === undefined) this.sources.delete(id)
    else this.sources.set(id, catalog)
    // Records of themes no longer installed go with this write.
    const kept = [...this.sources].filter(([key]) => this.find(key) || this.folder.failed.has(key))
    this.sources = new Map(kept)
    const data = { version: 1, catalog: Object.fromEntries(kept) }
    await writeFileAtomic(this.deps.sourcesFile, `${JSON.stringify(data, null, 2)}\n`)
  }

  private serial<T>(task: () => Promise<T>): Promise<T> {
    const run = this.queue.then(task, task)
    this.queue = run.catch(() => undefined)
    return run
  }

  private publish(): void {
    this.deps.changed(this.state(), this.chosenTheme())
  }

  private logFailure(): void {
    const { failed } = this.state()
    if (failed) {
      log.warn(`The theme ${failed.id} could not load (${describeFailure(failed.failure)})`)
    }
  }
}

export interface WindowColors {
  background: string
  symbol: string
}

const WHITE: Rgba = { r: 1, g: 1, b: 1, a: 1 }
const BLACK: Rgba = { r: 0, g: 0, b: 0, a: 1 }

/**
 * A variant's window colors in hex, which Electron takes: its desk, `bg-sidebar`, laid over white
 * in light and black in dark, and its `text-primary` over that; `fallback` for what it leaves out.
 */
export function windowColors(
  colors: ThemeColors,
  mode: ThemeMode,
  fallback: WindowColors,
): WindowColors {
  const color = (token: 'bg-sidebar' | 'text-primary') => {
    const value = colors[token]
    if (value === undefined) return null
    return parseColor(value) ?? (token === 'bg-sidebar' ? gradientFallbackColor(value) : null)
  }
  const bg = color('bg-sidebar')
  const background = bg ? toHex(bg, mode === 'light' ? WHITE : BLACK) : fallback.background
  const fg = color('text-primary')
  return { background, symbol: fg ? toHex(fg, parseColor(background)!) : fallback.symbol }
}
