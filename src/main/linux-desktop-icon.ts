// Linux desktop launcher icon synchronization for packaged builds.
// Persists the chosen built-in or theme app icon PNG under $XDG_DATA_HOME/icons/kettu/
// (avoiding ephemeral AppImage /tmp/.mount_* paths and path-keyed compositor texture caches)
// and atomically rewrites matching user .desktop launcher Icon= entries.

import { createHash } from 'node:crypto'
import type { Stats } from 'node:fs'
import { lstat, mkdir, readdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { DEFAULT_SETTINGS, type AppIcon } from '@shared/settings'

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const DESKTOP_FILE_MAX_BYTES = 256 * 1024
const MANAGED_ICON_FILE_RE = /^app-icon-[a-z0-9-]+\.png$/
const ICON_ID_RE = /^[a-z0-9-]+$/
const DEFAULT_SYSTEM_DATA_DIRS = ['/usr/local/share', '/usr/share']
const KETTU_DESKTOP_FILENAME = 'kettu.desktop'
const KETTU_WM_CLASSES = new Set(['kettu', 'sh.kettu.app'])
const STATE_FILE_NAME = 'desktop-state.json'
const FORBIDDEN_RECORD_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

export interface LinuxDesktopPaths {
  xdgDataHome: string
  iconsDir: string
  userApplicationsDir: string
  systemApplicationDirs: string[]
  statePath: string
}

export interface LinuxDesktopPathsInput {
  env?: Readonly<Record<string, string | undefined>>
  home?: string
  systemApplicationDirs?: readonly string[]
}

export interface LinuxDesktopIconSyncRequest {
  icon: AppIcon
  /** Absolute path to the selected built-in or theme icon image, or null if unavailable. */
  sourcePath: string | null
  /** True when `sourcePath` comes from a user/marketplace theme rather than built-in app icons. */
  isThemeIcon: boolean
  /** Absolute path to the built-in default Kettu PNG, used only as a fallback if state is lost. */
  defaultSourcePath?: string | null
}

export interface LinuxDesktopIconSyncResult {
  persistedIconPath: string | null
  updatedDesktopFiles: string[]
  removedDesktopFiles: string[]
}

export interface LinuxDesktopIconSyncHandle {
  sync: (request: LinuxDesktopIconSyncRequest) => void
  flush: () => Promise<void>
}

export interface LinuxDesktopIconSyncDeps {
  isPackaged: boolean
  execPath: string
  appImage?: string | undefined
  env?: Readonly<Record<string, string | undefined>>
  home?: string
  systemApplicationDirs?: readonly string[]
  /** Converts non-PNG raster images (such as theme .jpg/.webp icons) into PNG bytes. */
  convertToPng?: (filePath: string) => Buffer | Uint8Array | null
  warn: (message: string) => void
}

interface ManagedDesktopEntryState {
  originalIcon: string | null
  createdOverride: boolean
  overrideSource: string | null
}

interface LinuxDesktopIconState {
  version: 1
  entries: Record<string, ManagedDesktopEntryState>
}

interface ParsedDesktopEntry {
  hasDesktopEntrySection: boolean
  type: string | null
  hidden: boolean
  name: string | null
  startupWmClass: string | null
  exec: string | null
  icon: string | null
}

function errorCode(error: unknown): string | null {
  if (typeof error !== 'object' || error === null || !('code' in error)) return null
  const { code } = error as { code?: unknown }
  return typeof code === 'string' && code.length > 0 ? code : null
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function isPngBuffer(bytes: Uint8Array): boolean {
  if (bytes.byteLength < PNG_SIGNATURE.byteLength) return false
  for (let i = 0; i < PNG_SIGNATURE.byteLength; i++) {
    if (bytes[i] !== PNG_SIGNATURE[i]) return false
  }
  return true
}

/** Resolves XDG data, icon, user application, and system application directories on Linux. */
export function resolveLinuxDesktopPaths(input: LinuxDesktopPathsInput): LinuxDesktopPaths | null {
  const env = input.env ?? {}
  const rawXdgDataHome = env['XDG_DATA_HOME']?.trim()
  const rawHome = input.home?.trim() || env['HOME']?.trim() || ''

  let xdgDataHome: string | null = null
  if (rawXdgDataHome && isAbsolute(rawXdgDataHome)) {
    xdgDataHome = resolve(rawXdgDataHome)
  } else if (rawHome && isAbsolute(rawHome)) {
    xdgDataHome = resolve(join(rawHome, '.local', 'share'))
  }
  if (!xdgDataHome) return null

  const iconsDir = join(xdgDataHome, 'icons', 'kettu')
  const userApplicationsDir = join(xdgDataHome, 'applications')

  let systemApplicationDirs: string[]
  if (input.systemApplicationDirs) {
    systemApplicationDirs = [...new Set(input.systemApplicationDirs.map((dir) => resolve(dir)))]
  } else {
    const rawDirs = env['XDG_DATA_DIRS']?.trim()
    const parsedDataDirs = rawDirs
      ? rawDirs
          .split(':')
          .map((entry) => entry.trim())
          .filter((entry) => entry.length > 0 && isAbsolute(entry))
      : []
    const effectiveDataDirs = parsedDataDirs.length > 0 ? parsedDataDirs : DEFAULT_SYSTEM_DATA_DIRS
    systemApplicationDirs = [
      ...new Set(effectiveDataDirs.map((dir) => resolve(join(dir, 'applications')))),
    ]
  }

  systemApplicationDirs = systemApplicationDirs.filter((dir) => dir !== userApplicationsDir)

  return {
    xdgDataHome,
    iconsDir,
    userApplicationsDir,
    systemApplicationDirs,
    statePath: join(iconsDir, STATE_FILE_NAME),
  }
}

/** Returns the AppImage path when running from an AppImage, otherwise the executable path. */
export function resolveLinuxLauncherExecPath(
  execPath: string,
  appImage?: string | undefined,
): string | null {
  const candidate = appImage?.trim() || execPath.trim()
  return candidate.length > 0 ? candidate : null
}

/** Whether `iconValue` points to a Kettu-managed persisted PNG inside `iconsDir`. */
export function isManagedLinuxIconPath(iconValue: string | null, iconsDir: string): boolean {
  if (!iconValue) return false
  const trimmed = iconValue.trim()
  if (!trimmed || !isAbsolute(trimmed)) return false
  return (
    resolve(dirname(trimmed)) === resolve(iconsDir) && MANAGED_ICON_FILE_RE.test(basename(trimmed))
  )
}

/**
 * Extracts the executable token from a Freedesktop `Exec=` line, handling quoted paths, escaped
 * characters, and leading `env KEY=VALUE ...` wrappers.
 */
export function parseDesktopExecCommand(execValue: string): string | null {
  const tokens: string[] = []
  let current = ''
  let inQuotes = false
  let hasToken = false

  for (let i = 0; i < execValue.length; i++) {
    const ch = execValue[i]
    if (inQuotes) {
      if (ch === '\\' && i + 1 < execValue.length) {
        current += execValue[++i]
        continue
      }
      if (ch === '"') {
        inQuotes = false
        continue
      }
      current += ch
      continue
    }

    if (ch === '"') {
      inQuotes = true
      hasToken = true
      continue
    }
    if (ch === '\\' && i + 1 < execValue.length) {
      current += execValue[++i]
      hasToken = true
      continue
    }
    if (/\s/.test(ch)) {
      if (hasToken) {
        tokens.push(current)
        current = ''
        hasToken = false
      }
      continue
    }
    current += ch
    hasToken = true
  }
  if (hasToken) tokens.push(current)
  if (tokens.length === 0) return null

  let idx = 0
  if (tokens[0] === 'env' || basename(tokens[0]) === 'env') {
    idx = 1
    while (idx < tokens.length) {
      const token = tokens[idx]
      if (token === '--') {
        idx++
        break
      }
      if (token.startsWith('-') || /^[A-Za-z_][A-Za-z0-9_]*=/.test(token)) {
        idx++
        continue
      }
      break
    }
  }

  return tokens[idx] ?? null
}

/** Parses key metadata from the `[Desktop Entry]` section of a `.desktop` file. */
export function parseDesktopEntry(content: string): ParsedDesktopEntry {
  const result: ParsedDesktopEntry = {
    hasDesktopEntrySection: false,
    type: null,
    hidden: false,
    name: null,
    startupWmClass: null,
    exec: null,
    icon: null,
  }

  let inDesktopEntry = false
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    if (line.startsWith('[') && line.endsWith(']')) {
      inDesktopEntry = line === '[Desktop Entry]'
      if (inDesktopEntry) result.hasDesktopEntrySection = true
      continue
    }
    if (!inDesktopEntry) continue
    const eq = line.indexOf('=')
    if (eq === -1) continue
    const key = line.slice(0, eq).trim()
    const value = line.slice(eq + 1).trim()
    switch (key) {
      case 'Type':
        result.type = value
        break
      case 'Hidden':
        result.hidden = value.toLowerCase() === 'true'
        break
      case 'Name':
        result.name = value
        break
      case 'StartupWMClass':
        result.startupWmClass = value
        break
      case 'Exec':
        result.exec = value
        break
      case 'Icon':
        result.icon = value
        break
      default:
        break
    }
  }

  return result
}

function execMatchesCurrent(execValue: string | null, currentExecPath: string | null): boolean {
  if (!execValue || !currentExecPath) return false
  const cmd = parseDesktopExecCommand(execValue)
  if (!cmd || !isAbsolute(cmd) || !isAbsolute(currentExecPath)) return false
  return resolve(cmd) === resolve(currentExecPath)
}

/**
 * Determines whether a `.desktop` file represents a Kettu application launcher.
 * Matches `StartupWMClass=kettu` (or `sh.kettu.app`) strictly when present, and falls back to
 * `kettu.desktop` or an exact `Exec=` match only when `StartupWMClass` is absent.
 */
export function isKettuDesktopEntry(
  content: string,
  fileName: string,
  currentExecPath?: string | null,
): boolean {
  const parsed = parseDesktopEntry(content)
  if (!parsed.hasDesktopEntrySection) return false
  if (parsed.type !== null && parsed.type !== 'Application') return false
  if (parsed.hidden) return false

  if (parsed.startupWmClass !== null && parsed.startupWmClass.length > 0) {
    return KETTU_WM_CLASSES.has(parsed.startupWmClass.toLowerCase())
  }

  const execMatch = execMatchesCurrent(parsed.exec, currentExecPath ?? null)
  if (execMatch) return true

  if (fileName.toLowerCase() === KETTU_DESKTOP_FILENAME) {
    if (parsed.name?.toLowerCase() === 'kettu') return true
    if (parsed.icon?.toLowerCase() === 'kettu') return true
  }

  return false
}

export interface DesktopIconRewriteResult {
  changed: boolean
  content: string
  previousIcon: string | null
}

/**
 * Rewrites or removes the `Icon=` key inside `[Desktop Entry]` while preserving all other lines,
 * comments, localized keys, and `[Desktop Action ...]` sections verbatim.
 */
export function rewriteDesktopEntryIcon(
  content: string,
  nextIcon: string | null,
): DesktopIconRewriteResult {
  if (nextIcon !== null && /[\r\n\0]/.test(nextIcon)) {
    throw new Error('Desktop entry Icon value cannot contain newlines or NUL bytes')
  }

  const eol = content.includes('\r\n') ? '\r\n' : '\n'
  const hadTrailingEol = content.endsWith('\n')
  const body = hadTrailingEol ? content.slice(0, content.endsWith('\r\n') ? -2 : -1) : content
  const lines = body.length === 0 && !hadTrailingEol ? [] : body.split(/\r?\n/)

  let sectionStart = -1
  let sectionEnd = lines.length
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim()
    if (!trimmed.startsWith('[') || !trimmed.endsWith(']')) continue
    if (trimmed === '[Desktop Entry]') {
      sectionStart = i
      continue
    }
    if (sectionStart !== -1) {
      sectionEnd = i
      break
    }
  }

  if (sectionStart === -1) {
    return { changed: false, content, previousIcon: null }
  }

  const iconLineIndices: number[] = []
  let previousIcon: string | null = null
  for (let i = sectionStart + 1; i < sectionEnd; i++) {
    const trimmed = lines[i].trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const eq = trimmed.indexOf('=')
    if (eq === -1) continue
    if (trimmed.slice(0, eq).trim() === 'Icon') {
      iconLineIndices.push(i)
      previousIcon = trimmed.slice(eq + 1).trim()
    }
  }

  const nextLines = [...lines]

  if (nextIcon === null) {
    if (iconLineIndices.length === 0) {
      return { changed: false, content, previousIcon: null }
    }
    for (let idx = iconLineIndices.length - 1; idx >= 0; idx--) {
      nextLines.splice(iconLineIndices[idx], 1)
    }
  } else if (iconLineIndices.length > 0) {
    const replacement = `Icon=${nextIcon}`
    if (iconLineIndices.length === 1 && nextLines[iconLineIndices[0]] === replacement) {
      return { changed: false, content, previousIcon }
    }
    nextLines[iconLineIndices[0]] = replacement
    for (let idx = iconLineIndices.length - 1; idx >= 1; idx--) {
      nextLines.splice(iconLineIndices[idx], 1)
    }
  } else {
    // Insert right after the last non-empty line in `[Desktop Entry]`.
    let insertAt = sectionStart + 1
    for (let i = sectionEnd - 1; i > sectionStart; i--) {
      if (nextLines[i].trim().length > 0) {
        insertAt = i + 1
        break
      }
    }
    nextLines.splice(insertAt, 0, `Icon=${nextIcon}`)
  }

  const joined = nextLines.join(eol)
  const updated = `${joined}${eol}`
  return { changed: true, content: updated, previousIcon }
}

/** Whether two `.desktop` files are identical once `[Desktop Entry]`'s `Icon=` line is removed. */
function desktopContentMatchesIgnoringIcon(a: string, b: string): boolean {
  const normA = rewriteDesktopEntryIcon(a, null).content.replace(/\r\n/g, '\n').trimEnd()
  const normB = rewriteDesktopEntryIcon(b, null).content.replace(/\r\n/g, '\n').trimEnd()
  return normA === normB
}

function emptyState(): LinuxDesktopIconState {
  return { version: 1, entries: Object.create(null) as Record<string, ManagedDesktopEntryState> }
}

function parseState(raw: string | null): LinuxDesktopIconState {
  const state = emptyState()
  if (!raw) return state
  try {
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return state
    const record = parsed as Record<string, unknown>
    if (record['version'] !== 1) return state
    const entries = record['entries']
    if (typeof entries !== 'object' || entries === null || Array.isArray(entries)) return state
    for (const [key, value] of Object.entries(entries as Record<string, unknown>)) {
      if (FORBIDDEN_RECORD_KEYS.has(key) || !isAbsolute(key)) continue
      if (typeof value !== 'object' || value === null || Array.isArray(value)) continue
      const entry = value as Record<string, unknown>
      const originalIcon =
        typeof entry['originalIcon'] === 'string'
          ? entry['originalIcon']
          : entry['originalIcon'] === null
            ? null
            : undefined
      if (originalIcon === undefined) continue
      const createdOverride = entry['createdOverride'] === true
      const overrideSource =
        typeof entry['overrideSource'] === 'string' && isAbsolute(entry['overrideSource'])
          ? entry['overrideSource']
          : null
      state.entries[key] = { originalIcon, createdOverride, overrideSource }
    }
  } catch {
    return emptyState()
  }
  return state
}

function serializeState(state: LinuxDesktopIconState): string {
  const sortedEntries: Record<string, ManagedDesktopEntryState> = {}
  for (const key of Object.keys(state.entries).sort()) {
    sortedEntries[key] = state.entries[key]
  }
  return `${JSON.stringify({ version: 1, entries: sortedEntries }, null, 2)}\n`
}

let atomicWriteSeq = 0

async function writeAtomic(
  filePath: string,
  data: string | Uint8Array,
  mode?: number,
): Promise<void> {
  const dir = dirname(filePath)
  const tempPath = join(dir, `.${basename(filePath)}.tmp.${process.pid}.${++atomicWriteSeq}`)
  try {
    await mkdir(dir, { recursive: true })
    if (typeof data === 'string') {
      await writeFile(tempPath, data, { encoding: 'utf8', mode: mode ?? 0o644 })
    } else {
      await writeFile(tempPath, data, { mode: mode ?? 0o644 })
    }
    await rename(tempPath, filePath)
  } catch (error) {
    await unlink(tempPath).catch(() => {})
    throw error
  }
}

async function readTextIfExists(filePath: string): Promise<string | null> {
  try {
    return await readFile(filePath, 'utf8')
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return null
    throw error
  }
}

async function readDesktopFileIfSafe(
  filePath: string,
  allowSymlink: boolean,
): Promise<{ content: string; mode: number } | null> {
  let info: Stats
  try {
    info = allowSymlink ? await stat(filePath) : await lstat(filePath)
  } catch (error) {
    const code = errorCode(error)
    if (code === 'ENOENT' || code === 'ENOTDIR') return null
    throw error
  }
  if (!info.isFile() || info.size > DESKTOP_FILE_MAX_BYTES) return null
  const content = await readFile(filePath, 'utf8')
  return { content, mode: info.mode & 0o777 }
}

async function pathExistsLstat(filePath: string): Promise<boolean> {
  try {
    await lstat(filePath)
    return true
  } catch (error) {
    const code = errorCode(error)
    if (code === 'ENOENT' || code === 'ENOTDIR') return false
    return true
  }
}

async function resolveIconPngBytes(
  sourcePath: string,
  convertToPng?: (filePath: string) => Buffer | Uint8Array | null,
): Promise<Buffer | null> {
  const raw = await readFile(sourcePath)
  if (isPngBuffer(raw)) return raw
  if (!convertToPng) return null
  const converted = convertToPng(sourcePath)
  if (!converted || !isPngBuffer(converted)) return null
  return Buffer.from(converted)
}

async function persistIconPng(
  iconsDir: string,
  fileName: string,
  pngBytes: Buffer,
): Promise<string> {
  const targetPath = join(iconsDir, fileName)
  try {
    const existing = await readFile(targetPath)
    if (existing.equals(pngBytes)) return targetPath
  } catch (error) {
    if (errorCode(error) !== 'ENOENT') {
      // Proceed to atomic overwrite if existing file is unreadable.
    }
  }
  await writeAtomic(targetPath, pngBytes, 0o644)
  return targetPath
}

async function cleanupManagedIcons(
  iconsDir: string,
  keepFileNames: ReadonlySet<string>,
  warn: (message: string) => void,
): Promise<void> {
  let entries: string[]
  try {
    entries = await readdir(iconsDir)
  } catch (error) {
    if (errorCode(error) === 'ENOENT' || errorCode(error) === 'ENOTDIR') return
    warn(`Could not list Linux app icon directory ${iconsDir}: ${errorMessage(error)}`)
    return
  }

  for (const name of entries) {
    if (!MANAGED_ICON_FILE_RE.test(name) || keepFileNames.has(name)) continue
    try {
      await unlink(join(iconsDir, name))
    } catch (error) {
      if (errorCode(error) !== 'ENOENT') {
        warn(
          `Could not remove stale Linux app icon ${join(iconsDir, name)}: ${errorMessage(error)}`,
        )
      }
    }
  }
}

interface DiscoveredDesktopFile {
  path: string
  content: string
  mode: number
}

async function discoverUserKettuDesktopFiles(
  userApplicationsDir: string,
  currentExecPath: string | null,
  warn: (message: string) => void,
): Promise<DiscoveredDesktopFile[]> {
  let entries
  try {
    entries = await readdir(userApplicationsDir, { withFileTypes: true })
  } catch (error) {
    const code = errorCode(error)
    if (code === 'ENOENT' || code === 'ENOTDIR') return []
    warn(`Could not scan Linux desktop entries in ${userApplicationsDir}: ${errorMessage(error)}`)
    return []
  }

  const matched: DiscoveredDesktopFile[] = []
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.desktop')) continue
    const filePath = join(userApplicationsDir, entry.name)
    try {
      const read = await readDesktopFileIfSafe(filePath, false)
      if (!read) continue
      if (isKettuDesktopEntry(read.content, entry.name, currentExecPath)) {
        matched.push({ path: filePath, content: read.content, mode: read.mode })
      }
    } catch (error) {
      warn(`Could not inspect Linux desktop entry ${filePath}: ${errorMessage(error)}`)
    }
  }
  matched.sort((a, b) => a.path.localeCompare(b.path))
  return matched
}

async function findSystemKettuDesktopFile(
  systemApplicationDirs: readonly string[],
  currentExecPath: string | null,
): Promise<{ path: string; content: string } | null> {
  for (const dir of systemApplicationDirs) {
    const candidate = join(dir, KETTU_DESKTOP_FILENAME)
    try {
      const read = await readDesktopFileIfSafe(candidate, true)
      if (!read) continue
      if (isKettuDesktopEntry(read.content, KETTU_DESKTOP_FILENAME, currentExecPath)) {
        return { path: candidate, content: read.content }
      }
    } catch {
      continue
    }
  }
  return null
}

async function persistState(
  statePath: string,
  state: LinuxDesktopIconState,
  existingRaw: string | null,
  warn: (message: string) => void,
): Promise<void> {
  const hasEntries = Object.keys(state.entries).length > 0
  if (!hasEntries) {
    if (existingRaw === null) return
    try {
      await unlink(statePath)
    } catch (error) {
      if (errorCode(error) !== 'ENOENT') {
        warn(`Could not remove Linux desktop icon state ${statePath}: ${errorMessage(error)}`)
      }
    }
    return
  }

  const nextRaw = serializeState(state)
  if (nextRaw === existingRaw) return
  try {
    await writeAtomic(statePath, nextRaw, 0o644)
  } catch (error) {
    warn(`Could not save Linux desktop icon state ${statePath}: ${errorMessage(error)}`)
  }
}

/**
 * Synchronizes the selected app/theme icon to `$XDG_DATA_HOME/icons/kettu/app-icon-<id>.png` and
 * updates matching user `.desktop` launchers (or creates a Freedesktop user override when only a
 * read-only system `kettu.desktop` exists). Resets cleanly when returning to the default icon.
 */
export async function syncLinuxDesktopIconOnce(
  request: LinuxDesktopIconSyncRequest,
  deps: LinuxDesktopIconSyncDeps,
): Promise<LinuxDesktopIconSyncResult> {
  const result: LinuxDesktopIconSyncResult = {
    persistedIconPath: null,
    updatedDesktopFiles: [],
    removedDesktopFiles: [],
  }
  if (!deps.isPackaged) return result

  const paths = resolveLinuxDesktopPaths({
    env: deps.env,
    home: deps.home,
    systemApplicationDirs: deps.systemApplicationDirs,
  })
  if (!paths) return result

  const currentExecPath = resolveLinuxLauncherExecPath(deps.execPath, deps.appImage)

  let existingStateRaw: string | null = null
  try {
    existingStateRaw = await readTextIfExists(paths.statePath)
  } catch (error) {
    deps.warn(`Could not read Linux desktop icon state ${paths.statePath}: ${errorMessage(error)}`)
  }
  const state = parseState(existingStateRaw)
  const keepIconFiles = new Set<string>()
  const isDefault = !request.isThemeIcon && request.icon === DEFAULT_SETTINGS.appearance.appIcon

  const userDesktopFiles = await discoverUserKettuDesktopFiles(
    paths.userApplicationsDir,
    currentExecPath,
    deps.warn,
  )

  if (isDefault) {
    const existingByPath = new Map(userDesktopFiles.map((file) => [file.path, file]))
    const candidatePaths = new Set<string>([
      ...Object.keys(state.entries),
      ...userDesktopFiles.map((file) => file.path),
    ])

    let cachedSystemFile: { path: string; content: string } | null | undefined
    const getSystemFile = async (): Promise<{ path: string; content: string } | null> => {
      if (cachedSystemFile === undefined) {
        cachedSystemFile = await findSystemKettuDesktopFile(
          paths.systemApplicationDirs,
          currentExecPath,
        )
      }
      return cachedSystemFile
    }

    let fallbackDefaultIconPath: string | null | undefined
    const getFallbackDefaultIcon = async (): Promise<string | null> => {
      if (fallbackDefaultIconPath !== undefined) return fallbackDefaultIconPath
      const source = request.defaultSourcePath ?? request.sourcePath
      if (!source) {
        fallbackDefaultIconPath = null
        return null
      }
      try {
        const pngBytes = await resolveIconPngBytes(source, deps.convertToPng)
        if (!pngBytes) {
          fallbackDefaultIconPath = null
          return null
        }
        const fileName = `app-icon-${DEFAULT_SETTINGS.appearance.appIcon}.png`
        fallbackDefaultIconPath = await persistIconPng(paths.iconsDir, fileName, pngBytes)
        keepIconFiles.add(fileName)
        result.persistedIconPath = fallbackDefaultIconPath
        return fallbackDefaultIconPath
      } catch (error) {
        deps.warn(`Could not persist default Linux app icon from ${source}: ${errorMessage(error)}`)
        fallbackDefaultIconPath = null
        return null
      }
    }

    for (const filePath of [...candidatePaths].sort()) {
      const tracked = state.entries[filePath] ?? null
      const discovered = existingByPath.get(filePath) ?? null

      let desktopFile = discovered
      if (!desktopFile && tracked) {
        try {
          const read = await readDesktopFileIfSafe(filePath, false)
          if (read) desktopFile = { path: filePath, content: read.content, mode: read.mode }
        } catch (error) {
          deps.warn(`Could not inspect Linux desktop entry ${filePath}: ${errorMessage(error)}`)
          continue
        }
      }

      if (!desktopFile) {
        delete state.entries[filePath]
        continue
      }

      const parsed = parseDesktopEntry(desktopFile.content)
      if (!isManagedLinuxIconPath(parsed.icon, paths.iconsDir)) {
        // User manually changed Icon= away from Kettu's managed icon (or it was already default).
        delete state.entries[filePath]
        continue
      }

      if (tracked?.createdOverride && tracked.overrideSource) {
        try {
          const systemRead = await readDesktopFileIfSafe(tracked.overrideSource, true)
          if (
            systemRead &&
            desktopContentMatchesIgnoringIcon(desktopFile.content, systemRead.content)
          ) {
            await unlink(filePath)
            result.removedDesktopFiles.push(filePath)
            delete state.entries[filePath]
            continue
          }
        } catch (error) {
          deps.warn(`Could not remove Linux desktop override ${filePath}: ${errorMessage(error)}`)
          if (parsed.icon) keepIconFiles.add(basename(parsed.icon))
          continue
        }
      }

      let restoredIcon: string | null
      if (tracked) {
        restoredIcon = tracked.originalIcon
      } else {
        const systemFile = await getSystemFile()
        const systemIcon = systemFile ? parseDesktopEntry(systemFile.content).icon : null
        if (systemIcon) {
          restoredIcon = systemIcon
        } else {
          restoredIcon = (await getFallbackDefaultIcon()) ?? DEFAULT_SETTINGS.appearance.appIcon
        }
      }

      try {
        const rewritten = rewriteDesktopEntryIcon(desktopFile.content, restoredIcon)
        if (rewritten.changed) {
          await writeAtomic(filePath, rewritten.content, desktopFile.mode)
          result.updatedDesktopFiles.push(filePath)
        }
        delete state.entries[filePath]
      } catch (error) {
        deps.warn(`Could not restore Linux desktop entry ${filePath}: ${errorMessage(error)}`)
        if (parsed.icon) keepIconFiles.add(basename(parsed.icon))
      }
    }

    await cleanupManagedIcons(paths.iconsDir, keepIconFiles, deps.warn)
    await persistState(paths.statePath, state, existingStateRaw, deps.warn)
    return result
  }

  // Non-default built-in icon or theme icon: persist a stable PNG under $XDG_DATA_HOME/icons/kettu/.
  if (!request.sourcePath) return result

  let pngBytes: Buffer | null
  try {
    pngBytes = await resolveIconPngBytes(request.sourcePath, deps.convertToPng)
  } catch (error) {
    deps.warn(
      `Could not read Linux app icon image at ${request.sourcePath}: ${errorMessage(error)}`,
    )
    return result
  }
  if (!pngBytes) {
    deps.warn(`Linux app icon image is not a readable PNG: ${request.sourcePath}`)
    return result
  }

  const iconId = request.isThemeIcon
    ? `theme-${createHash('sha256').update(pngBytes).digest('hex').slice(0, 12)}`
    : ICON_ID_RE.test(request.icon)
      ? request.icon
      : DEFAULT_SETTINGS.appearance.appIcon
  const iconFileName = `app-icon-${iconId}.png`

  let persistedIconPath: string
  try {
    persistedIconPath = await persistIconPng(paths.iconsDir, iconFileName, pngBytes)
  } catch (error) {
    deps.warn(
      `Could not persist Linux app icon to ${join(paths.iconsDir, iconFileName)}: ${errorMessage(error)}`,
    )
    return result
  }

  result.persistedIconPath = persistedIconPath
  keepIconFiles.add(iconFileName)

  const seenPaths = new Set<string>()
  if (userDesktopFiles.length > 0) {
    for (const file of userDesktopFiles) {
      seenPaths.add(file.path)
      const parsed = parseDesktopEntry(file.content)
      const existingTracked = state.entries[file.path]
      const currentIsManaged = isManagedLinuxIconPath(parsed.icon, paths.iconsDir)

      const nextTracked: ManagedDesktopEntryState | null = currentIsManaged
        ? (existingTracked ?? null)
        : {
            originalIcon: parsed.icon ?? null,
            createdOverride: existingTracked?.createdOverride ?? false,
            overrideSource: existingTracked?.overrideSource ?? null,
          }

      try {
        const rewritten = rewriteDesktopEntryIcon(file.content, persistedIconPath)
        if (rewritten.changed) {
          await writeAtomic(file.path, rewritten.content, file.mode)
          result.updatedDesktopFiles.push(file.path)
        }
        if (nextTracked) state.entries[file.path] = nextTracked
      } catch (error) {
        deps.warn(`Could not update Linux desktop entry ${file.path}: ${errorMessage(error)}`)
        if (currentIsManaged && parsed.icon) keepIconFiles.add(basename(parsed.icon))
      }
    }
  } else {
    // Only when no user Kettu .desktop launcher exists, create a Freedesktop user override if a
    // read-only system kettu.desktop is present (never invent a launcher for bare AppImages).
    const userOverridePath = join(paths.userApplicationsDir, KETTU_DESKTOP_FILENAME)
    if (!(await pathExistsLstat(userOverridePath))) {
      const systemFile = await findSystemKettuDesktopFile(
        paths.systemApplicationDirs,
        currentExecPath,
      )
      if (systemFile) {
        const parsedSystem = parseDesktopEntry(systemFile.content)
        try {
          const rewritten = rewriteDesktopEntryIcon(systemFile.content, persistedIconPath)
          await writeAtomic(userOverridePath, rewritten.content, 0o644)
          result.updatedDesktopFiles.push(userOverridePath)
          seenPaths.add(userOverridePath)
          state.entries[userOverridePath] = {
            originalIcon: parsedSystem.icon ?? null,
            createdOverride: true,
            overrideSource: systemFile.path,
          }
        } catch (error) {
          deps.warn(
            `Could not create Linux desktop override ${userOverridePath}: ${errorMessage(error)}`,
          )
        }
      }
    }
  }

  // Drop state entries whose files no longer exist on disk.
  for (const trackedPath of Object.keys(state.entries)) {
    if (seenPaths.has(trackedPath)) continue
    if (!(await pathExistsLstat(trackedPath))) {
      delete state.entries[trackedPath]
    }
  }

  await cleanupManagedIcons(paths.iconsDir, keepIconFiles, deps.warn)
  await persistState(paths.statePath, state, existingStateRaw, deps.warn)
  return result
}

/**
 * Creates a serialized, coalescing synchronizer for Linux app icon persistence and `.desktop`
 * launcher updates so rapid icon picks never race or block the Electron main thread.
 */
export function createLinuxDesktopIconSync(
  deps: LinuxDesktopIconSyncDeps,
): LinuxDesktopIconSyncHandle {
  let pending: LinuxDesktopIconSyncRequest | null = null
  let inFlight: Promise<void> | null = null

  const drain = async (): Promise<void> => {
    while (pending !== null) {
      const next = pending
      pending = null
      try {
        await syncLinuxDesktopIconOnce(next, deps)
      } catch (error) {
        deps.warn(`Linux desktop icon sync failed: ${errorMessage(error)}`)
      }
    }
  }

  return {
    sync: (request) => {
      if (!deps.isPackaged) return
      pending = request
      if (inFlight !== null) return
      inFlight = drain().finally(() => {
        inFlight = null
      })
    },
    flush: async () => {
      while (inFlight !== null) {
        await inFlight
      }
    },
  }
}
