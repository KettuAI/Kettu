// Main's side of computer use: where the driver the app ships lies, what the agent host is told
// about Kettu's own processes, and the macOS permissions Kettu holds for the driver, which
// Settings shows and asks for. The driver is Kettu's child, so its grants are Kettu's.

import { execFile } from 'node:child_process'
import { access, constants, readFile, realpath } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { promisify } from 'node:util'
import {
  app,
  desktopCapturer,
  dialog,
  nativeImage,
  shell,
  systemPreferences,
  type BrowserWindow,
  type OpenDialogOptions,
  type OpenDialogReturnValue,
  type Session,
} from 'electron'
import {
  isComputerApp,
  normalizeComputerAppId,
  type ComputerApp,
  type ComputerHold,
  type ComputerPermission,
  type ComputerPermissionKind,
  type ComputerUseStatus,
} from '@shared/computer-use'
import { probeFullDiskAccess } from '../agent-host/file-access/probe'
import { t } from './i18n'

const execFileAsync = promisify(execFile)

/** Pixel size for rendered app icons: crisp on 2x/3x displays while keeping IPC payloads small. */
const APP_ICON_PX = 64
const ICONS_KEPT = 64
const ICON_TIMEOUT_MS = 4_000
const JXA_MAX_BUFFER = 2 * 1024 * 1024
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

// AppKit fallback for macOS when QuickLook thumbnails are unavailable: renders NSWorkspace's icon
// for argv[0] into a square PNG at argv[1] pixels and returns base64. The path is always passed
// via argv rather than interpolated into script source.
const MAC_WORKSPACE_ICON_JXA = [
  "ObjC.import('AppKit');",
  'function run(argv) {',
  '  var filePath = argv[0];',
  '  var px = Number(argv[1]) || 64;',
  "  if (!filePath) return '';",
  '  var icon = $.NSWorkspace.sharedWorkspace.iconForFile(filePath);',
  "  if (!icon || icon.isNil()) return '';",
  '  var rep = $.NSBitmapImageRep.alloc.initWithBitmapDataPlanesPixelsWidePixelsHighBitsPerSampleSamplesPerPixelHasAlphaIsPlanarColorSpaceNameBytesPerRowBitsPerPixel(',
  '    null, px, px, 8, 4, true, false, $.NSCalibratedRGBColorSpace, 0, 0',
  '  );',
  "  if (!rep || rep.isNil()) return '';",
  '  rep.setSize($.NSMakeSize(px, px));',
  '  $.NSGraphicsContext.saveGraphicsState;',
  '  var ctx = $.NSGraphicsContext.graphicsContextWithBitmapImageRep(rep);',
  "  if (!ctx || ctx.isNil()) { $.NSGraphicsContext.restoreGraphicsState; return ''; }",
  '  $.NSGraphicsContext.setCurrentContext(ctx);',
  '  ctx.imageInterpolation = $.NSImageInterpolationHigh;',
  '  icon.drawInRectFromRectOperationFraction(',
  '    $.NSMakeRect(0, 0, px, px),',
  '    $.NSZeroRect,',
  '    $.NSCompositingOperationCopy,',
  '    1.0',
  '  );',
  '  $.NSGraphicsContext.restoreGraphicsState;',
  '  var data = rep.representationUsingTypeProperties($.NSBitmapImageFileTypePNG, $({}));',
  "  if (!data || data.isNil()) return '';",
  '  return ObjC.unwrap(data.base64EncodedStringWithOptions(0));',
  '}',
].join('\n')

const PRIVACY_PANES: Record<ComputerPermissionKind | 'full-disk-access', string> = {
  'full-disk-access': 'x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles',
  accessibility: 'x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility',
  'screen-recording':
    'x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture',
}

/** The `cua-driver` program: in the app's resources, or where the fetch script puts it. */
export function computerDriverPath(): string {
  const file = process.platform === 'win32' ? 'cua-driver.exe' : 'cua-driver'
  const dir = app.isPackaged ? process.resourcesPath : join(app.getAppPath(), 'resources')
  return join(dir, 'cua-driver', file)
}

/** What the agent host's `host:init` carries for computer use. */
export function computerHostOptions(): { driverPath: string; selfPid: number; selfIds: string[] } {
  return {
    driverPath: computerDriverPath(),
    selfPid: process.pid,
    // The bundle id on macOS, the executable's name elsewhere, as the host names apps.
    selfIds: ['sh.kettu.app', basename(process.execPath).toLowerCase()],
  }
}

function normalizeScreenRecording(
  status: ReturnType<typeof systemPreferences.getMediaAccessStatus>,
): ComputerPermission {
  if (status === 'granted' || status === 'denied' || status === 'not-determined') return status
  return status === 'restricted' ? 'denied' : 'unknown'
}

function screenRecording(): ComputerPermission {
  return normalizeScreenRecording(systemPreferences.getMediaAccessStatus('screen'))
}

function sessionType(): ComputerUseStatus['sessionType'] {
  const type = process.env.XDG_SESSION_TYPE?.toLowerCase()
  if (type === 'x11' || type === 'wayland') return type
  if (process.env.WAYLAND_DISPLAY) return 'wayland'
  return process.env.DISPLAY ? 'x11' : null
}

/** This computer as Settings › Computer use and System permissions show it. */
export async function computerUseStatus(): Promise<ComputerUseStatus> {
  const mac = process.platform === 'darwin'
  const linux = process.platform === 'linux'
  const [driver, fullDiskAccess] = await Promise.all([
    access(computerDriverPath(), constants.X_OK).then(
      () => true,
      () => false,
    ),
    mac ? probeFullDiskAccess().catch(() => 'unknown' as const) : Promise.resolve(null),
  ])
  return {
    driver,
    // Without a prompt the check cannot tell a refusal from no answer yet.
    accessibility: mac
      ? systemPreferences.isTrustedAccessibilityClient(false)
        ? 'granted'
        : 'not-determined'
      : null,
    screenRecording: mac ? screenRecording() : null,
    fullDiskAccess,
    sessionType: linux ? sessionType() : null,
    desktop: linux ? (process.env.XDG_CURRENT_DESKTOP ?? null) : null,
  }
}

export interface ComputerPermissionDeps {
  platform?: NodeJS.Platform
  isTrustedAccessibilityClient?: (prompt: boolean) => boolean
  getScreenAccessStatus?: () => ReturnType<typeof systemPreferences.getMediaAccessStatus>
  requestScreenSources?: () => Promise<unknown>
  openExternal?: (url: string) => Promise<void>
}

/**
 * Asks macOS for a permission: its own prompt the first time, and the pane in System Settings
 * where the user turns Kettu on, since a refused permission is never asked again.
 */
export async function requestComputerPermission(
  kind: ComputerPermissionKind,
  deps: ComputerPermissionDeps = {},
): Promise<void> {
  const platform = deps.platform ?? process.platform
  if (platform !== 'darwin') return
  const openExternal = deps.openExternal ?? ((url: string) => shell.openExternal(url))
  if (kind === 'accessibility') {
    const isTrusted =
      deps.isTrustedAccessibilityClient ??
      ((prompt: boolean) => systemPreferences.isTrustedAccessibilityClient(prompt))
    if (isTrusted(true)) return
  } else {
    const getStatus =
      deps.getScreenAccessStatus ?? (() => systemPreferences.getMediaAccessStatus('screen'))
    const requestSources =
      deps.requestScreenSources ??
      (() =>
        desktopCapturer.getSources({
          types: ['screen'],
          thumbnailSize: { width: 0, height: 0 },
        }))
    if (normalizeScreenRecording(getStatus()) === 'granted') return
    // On macOS, getMediaAccessStatus('screen') checks CGPreflightScreenCaptureAccess() and only
    // returns 'granted' or 'denied' (never 'not-determined'). Always probe desktopCapturer before
    // opening System Settings so Electron calls CGRequestScreenCaptureAccess(), which registers
    // Kettu in TCC's Screen Recording list. Electron rejects getSources() when access is missing.
    try {
      await requestSources()
    } catch {
      // Expected when CGRequestScreenCaptureAccess() returns false on macOS.
    }
    if (normalizeScreenRecording(getStatus()) === 'granted') return
  }
  await openExternal(PRIVACY_PANES[kind])
}

/** Minimal subset of Electron's NativeImage needed to turn an icon into a data URL. */
export interface ComputerIconImage {
  isEmpty(): boolean
  toDataURL(): string
  getSize?(): { width: number; height: number }
  resize?(options: {
    width?: number
    height?: number
    quality?: 'good' | 'better' | 'best'
  }): ComputerIconImage
}

export interface ComputerAppIconDeps {
  platform?: NodeJS.Platform
  realpath?: (path: string) => Promise<string>
  createThumbnail?: (
    path: string,
    size: { width: number; height: number },
  ) => Promise<ComputerIconImage>
  readMacFallback?: (path: string) => Promise<string | null>
  getFileIcon?: (path: string, options: { size: 'normal' }) => Promise<ComputerIconImage>
  timeoutMs?: number
  maxCached?: number
}

export interface MacWorkspaceIconDeps {
  execFile?: (
    file: string,
    args: readonly string[],
    options: { timeout: number; maxBuffer: number; killSignal: NodeJS.Signals },
  ) => Promise<{ stdout: string }>
  size?: number
  timeoutMs?: number
}

/**
 * Normalizes a macOS path inside an `.app` bundle (such as `.../App.app/Contents/MacOS/App` or a
 * nested helper bundle) back to the outermost `.app` bundle directory and trims trailing slashes.
 */
export function normalizeMacAppPath(path: string): string {
  const trimmed = path.replace(/\/+$/, '') || path
  const match = /^((?:.*?\/)?[^/]+\.app)(?:\/|$)/i.exec(trimmed)
  return match ? match[1]! : trimmed
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Timed out after ${ms}ms`)), ms)
    timer.unref?.()
    promise.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (error: unknown) => {
        clearTimeout(timer)
        reject(error)
      },
    )
  })
}

function toPngDataUrl(base64: string): string | null {
  const clean = base64.trim()
  if (!clean) return null
  const bytes = Buffer.from(clean, 'base64')
  if (bytes.length < PNG_MAGIC.length || !bytes.subarray(0, PNG_MAGIC.length).equals(PNG_MAGIC)) {
    return null
  }
  return `data:image/png;base64,${bytes.toString('base64')}`
}

function encodeIconImage(image: ComputerIconImage, maxPx?: number): string | null {
  if (image.isEmpty()) return null
  if (maxPx !== undefined && image.getSize && image.resize) {
    const { width, height } = image.getSize()
    if (width > 0 && height > 0) {
      // QuickLook thumbnails on Retina displays carry high-DPI representations even for a 64x64
      // request; resize to a 1x pixel buffer bounded by maxPx so IPC payloads stay compact.
      const resized =
        width >= height
          ? image.resize({ width: Math.min(width, maxPx), quality: 'best' })
          : image.resize({ height: Math.min(height, maxPx), quality: 'best' })
      return resized.isEmpty() ? null : resized.toDataURL()
    }
  }
  return image.toDataURL()
}

async function resolveMacIconPath(
  rawPath: string,
  resolvePath: (path: string) => Promise<string>,
): Promise<string | null> {
  const normalized = normalizeMacAppPath(rawPath)
  if (!normalized) return null
  let resolved: string
  try {
    resolved = await resolvePath(normalized)
  } catch {
    return null
  }
  // A symlink outside a bundle (e.g. /usr/local/bin/tool -> .../Foo.app/Contents/...) resolves
  // inside the bundle; fold back to the outermost .app so macOS returns the bundle's own icon.
  const outer = normalizeMacAppPath(resolved)
  if (outer !== resolved) {
    try {
      return await resolvePath(outer)
    } catch {
      return outer
    }
  }
  return resolved
}

async function runOsascript(
  file: string,
  args: readonly string[],
  options: { timeout: number; maxBuffer: number; killSignal: NodeJS.Signals },
): Promise<{ stdout: string }> {
  const { stdout } = await execFileAsync(file, [...args], {
    ...options,
    encoding: 'utf8',
  })
  return { stdout }
}

/**
 * Reads a macOS file or app bundle icon via AppKit's `NSWorkspace.iconForFile` in a short-lived
 * JXA subprocess, returning a PNG data URL or null on failure.
 */
export async function readMacWorkspaceIcon(
  filePath: string,
  deps: MacWorkspaceIconDeps = {},
): Promise<string | null> {
  if (!filePath) return null
  const exec = deps.execFile ?? runOsascript
  const size = deps.size ?? APP_ICON_PX
  const timeout = deps.timeoutMs ?? ICON_TIMEOUT_MS
  try {
    const { stdout } = await exec(
      '/usr/bin/osascript',
      ['-l', 'JavaScript', '-e', MAC_WORKSPACE_ICON_JXA, '--', filePath, String(size)],
      { timeout, maxBuffer: JXA_MAX_BUFFER, killSignal: 'SIGKILL' },
    )
    return toPngDataUrl(stdout)
  } catch {
    return null
  }
}

/**
 * Builds a cached, concurrency-deduplicated app icon reader. Successful icons are kept in an LRU
 * cache; failures are never cached so transient errors recover on the next request.
 */
export function createComputerAppIconReader(
  deps: ComputerAppIconDeps = {},
): (path: string) => Promise<string | null> {
  const platform = deps.platform ?? process.platform
  const resolvePath = deps.realpath ?? ((file: string) => realpath(file))
  const createThumbnail =
    deps.createThumbnail ??
    ((file: string, size: { width: number; height: number }) =>
      nativeImage.createThumbnailFromPath(file, size))
  const timeoutMs = deps.timeoutMs ?? ICON_TIMEOUT_MS
  const readMacFallback =
    deps.readMacFallback ?? ((file: string) => readMacWorkspaceIcon(file, { timeoutMs }))
  const getFileIcon =
    deps.getFileIcon ??
    ((file: string, options: { size: 'normal' }) => app.getFileIcon(file, options))
  const maxCached = deps.maxCached ?? ICONS_KEPT

  const cache = new Map<string, string>()
  const pending = new Map<string, Promise<string | null>>()

  const load = async (path: string): Promise<string | null> => {
    if (platform === 'darwin') {
      // On macOS, app.getFileIcon returns the generic .app blueprint icon for every bundle (and
      // size:'large' crashes Electron 44 with SIGTRAP). Resolve symlinks first so QuickLook never
      // treats symlinked system apps like Safari.app as plain files, and fall back to NSWorkspace.
      const resolved = await resolveMacIconPath(path, resolvePath)
      if (!resolved) return null
      try {
        const thumbnail = await withTimeout(
          createThumbnail(resolved, { width: APP_ICON_PX, height: APP_ICON_PX }),
          timeoutMs,
        )
        const encoded = encodeIconImage(thumbnail, APP_ICON_PX)
        if (encoded) return encoded
      } catch {
        // Fall through to AppKit NSWorkspace when QuickLook fails or times out.
      }
      return readMacFallback(resolved).catch(() => null)
    }

    try {
      const image = await withTimeout(getFileIcon(path, { size: 'normal' }), timeoutMs)
      return encodeIconImage(image)
    } catch {
      return null
    }
  }

  return (path: string): Promise<string | null> => {
    if (!path) return Promise.resolve(null)
    const key = platform === 'darwin' ? normalizeMacAppPath(path) : path
    const cached = cache.get(key)
    if (cached !== undefined) {
      cache.delete(key)
      cache.set(key, cached)
      return Promise.resolve(cached)
    }
    const existing = pending.get(key)
    if (existing) return existing

    const request = load(path).then(
      (url) => {
        pending.delete(key)
        if (url) {
          cache.delete(key)
          cache.set(key, url)
          if (cache.size > maxCached) cache.delete(cache.keys().next().value!)
        }
        return url
      },
      () => {
        pending.delete(key)
        return null
      },
    )
    pending.set(key, request)
    return request
  }
}

const defaultAppIconReader = createComputerAppIconReader()

/** The icon of the app at `path` as a data URL, for a session's label; null when there is none. */
export function computerAppIcon(path: string): Promise<string | null> {
  return defaultAppIconReader(path)
}

export interface ResolveComputerAppDeps {
  platform?: NodeJS.Platform
  execFile?: (
    file: string,
    args: readonly string[],
    options: { timeout: number; maxBuffer: number; killSignal: NodeJS.Signals },
  ) => Promise<{ stdout: string }>
  readFile?: (filePath: string) => Promise<string>
  fileExists?: (filePath: string) => Promise<boolean>
  timeoutMs?: number
}

export interface PickComputerAppDeps extends ResolveComputerAppDeps {
  showOpenDialog?: (
    window: BrowserWindow | null,
    options: OpenDialogOptions,
  ) => Promise<OpenDialogReturnValue>
}

function pathBaseName(filePath: string): string {
  const parts = filePath.split(/[\\/]/).filter(Boolean)
  return parts[parts.length - 1] ?? ''
}

const ENV_ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/
const ENV_FLAGS_NO_ARG = new Set(['-i', '--ignore-environment', '-0', '--null', '-v', '--debug'])
const ENV_FLAGS_WITH_ARG = new Set(['-u', '--unset', '-C', '--chdir', '-P', '-a', '--argv0'])
const LINUX_WRAPPER_EXECUTABLES = new Set([
  'sh',
  'bash',
  'dash',
  'zsh',
  'fish',
  'ash',
  'ksh',
  'csh',
  'tcsh',
  'flatpak',
  'flatpak-spawn',
  'snap',
  'firejail',
  'bwrap',
  'bubblewrap',
  'gamemoderun',
  'primusrun',
  'optirun',
  'mangohud',
  'xdg-open',
  'gio',
  'kioclient',
  'kioclient5',
  'kde-open',
  'kde-open5',
  'dbus-launch',
  'gtk-launch',
  'nohup',
  'setsid',
  'sudo',
  'pkexec',
  'gksu',
  'kdesudo',
  'su',
  'nice',
  'ionice',
  'taskset',
  'timeout',
  'chrt',
  'env',
])

function tokenizeDesktopExec(execLine: string): string[] | null {
  const tokens: string[] = []
  let current = ''
  let inToken = false
  let quote: '"' | "'" | null = null
  for (let i = 0; i < execLine.length; i++) {
    const ch = execLine[i]!
    if (quote === "'") {
      if (ch === "'") quote = null
      else current += ch
      continue
    }
    if (quote === '"') {
      if (ch === '"') {
        quote = null
      } else if (ch === '\\' && i + 1 < execLine.length) {
        current += execLine[++i]!
      } else {
        current += ch
      }
      continue
    }
    if (/\s/.test(ch)) {
      if (inToken) {
        tokens.push(current)
        current = ''
        inToken = false
      }
      continue
    }
    inToken = true
    if (ch === '"' || ch === "'") {
      quote = ch
    } else if (ch === '\\' && i + 1 < execLine.length) {
      current += execLine[++i]!
    } else {
      current += ch
    }
  }
  if (quote !== null) return null
  if (inToken) tokens.push(current)
  return tokens
}

function resolveDesktopExecCommand(execLine: string): string | null {
  const tokens = tokenizeDesktopExec(execLine)
  if (!tokens || tokens.length === 0) return null
  let i = 0
  while (i < tokens.length) {
    const token = tokens[i]!
    if (ENV_ASSIGNMENT.test(token)) {
      i++
      continue
    }
    if (normalizeComputerAppId(pathBaseName(token)) === 'env') {
      i++
      while (i < tokens.length) {
        const arg = tokens[i]!
        if (arg === '--') {
          i++
          break
        }
        if (ENV_ASSIGNMENT.test(arg) || ENV_FLAGS_NO_ARG.has(arg)) {
          i++
          continue
        }
        if (ENV_FLAGS_WITH_ARG.has(arg)) {
          if (i + 1 >= tokens.length) return null
          i += 2
          continue
        }
        if (
          arg.startsWith('--unset=') ||
          arg.startsWith('--chdir=') ||
          arg.startsWith('--argv0=')
        ) {
          i++
          continue
        }
        if (arg.startsWith('-')) return null
        break
      }
      continue
    }
    break
  }
  const cmd = tokens[i]
  if (!cmd || cmd.startsWith('-') || cmd.startsWith('%')) return null
  const base = pathBaseName(cmd)
  const id = normalizeComputerAppId(base)
  if (!id || LINUX_WRAPPER_EXECUTABLES.has(id)) return null
  return base
}

function parseDesktopEntry(text: string): { app: ComputerApp | null; name: string } {
  let inDesktopEntry = false
  let name = ''
  let execLine = ''
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    if (line.startsWith('[') && line.endsWith(']')) {
      inDesktopEntry = line === '[Desktop Entry]'
      continue
    }
    if (!inDesktopEntry) continue
    if (!name && line.startsWith('Name=')) name = line.slice(5).trim()
    else if (!execLine && line.startsWith('Exec=')) execLine = line.slice(5).trim()
  }
  if (!execLine) return { app: null, name }
  const cmdBase = resolveDesktopExecCommand(execLine)
  if (!cmdBase) return { app: null, name }
  const id = normalizeComputerAppId(cmdBase)
  const appInfo: ComputerApp = { id, name: name || cmdBase || id }
  return { app: isComputerApp(appInfo) ? appInfo : null, name }
}

function cannotIdentifyAppError(name: string): Error {
  return new Error(t('computer.cannotIdentifyApp', { name }))
}

async function macPlistExists(filePath: string): Promise<boolean> {
  try {
    await access(filePath, constants.F_OK)
    return true
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code
    if (code === 'ENOENT' || code === 'ENOTDIR') return false
    throw error
  }
}

type ExtractedPlistString = { value: string; foundKey: boolean }

function classifyPlistExtractError(error: unknown): 'missing' | 'non-string' | 'fatal' {
  if (!error || typeof error !== 'object') return 'fatal'
  const e = error as {
    code?: unknown
    killed?: unknown
    signal?: unknown
    stderr?: unknown
    message?: unknown
  }
  if (e.killed || e.signal) return 'fatal'
  if (e.code !== undefined && e.code !== 1) return 'fatal'
  const detail = `${typeof e.stderr === 'string' ? e.stderr : ''}\n${typeof e.message === 'string' ? e.message : ''}`
  if (/expected to be string/i.test(detail)) return 'non-string'
  if (/No value at that key path/i.test(detail)) return 'missing'
  return 'fatal'
}

async function extractMacPlistString(
  exec: NonNullable<ResolveComputerAppDeps['execFile']>,
  plistPath: string,
  key: string,
  options: { timeout: number; maxBuffer: number; killSignal: NodeJS.Signals },
): Promise<ExtractedPlistString> {
  try {
    const { stdout } = await exec(
      '/usr/bin/plutil',
      ['-extract', key, 'raw', '-expect', 'string', '-o', '-', '--', plistPath],
      options,
    )
    return { value: stdout.replace(/\r?\n$/, '').trim(), foundKey: true }
  } catch (error) {
    const kind = classifyPlistExtractError(error)
    if (kind === 'non-string') return { value: '', foundKey: true }
    if (kind === 'missing') return { value: '', foundKey: false }
    throw error
  }
}

async function findMacInfoPlistPath(
  bundlePath: string,
  exists: (filePath: string) => Promise<boolean>,
): Promise<string | null> {
  const candidates = [
    join(bundlePath, 'Contents', 'Info.plist'),
    join(bundlePath, 'WrappedBundle', 'Info.plist'),
  ]
  for (const candidate of candidates) {
    if (await exists(candidate)) return candidate
  }
  return null
}

/**
 * Resolves a picked desktop application path into the same `{ id, name }` identity Computer use
 * policy matches on that platform: bundle id (lowercased) on macOS, executable filename elsewhere.
 * Throws a user-facing error when the app's real identifier cannot be determined reliably.
 */
export async function resolveComputerAppFromPath(
  filePath: string,
  deps: ResolveComputerAppDeps = {},
): Promise<ComputerApp | null> {
  const trimmed = filePath.trim()
  if (!trimmed) return null
  const platform = deps.platform ?? process.platform

  if (platform === 'darwin') {
    const bundlePath = normalizeMacAppPath(trimmed)
    const file = pathBaseName(bundlePath)
    const fallbackName = file.replace(/\.app$/i, '').trim()
    let bundleId = ''
    let plistName = ''
    if (/\.app$/i.test(bundlePath)) {
      const exec = deps.execFile ?? runOsascript
      const exists = deps.fileExists ?? macPlistExists
      const execOptions = {
        timeout: deps.timeoutMs ?? ICON_TIMEOUT_MS,
        maxBuffer: JXA_MAX_BUFFER,
        killSignal: 'SIGKILL' as const,
      }
      let plistPath: string | null
      try {
        plistPath = await findMacInfoPlistPath(bundlePath, exists)
      } catch {
        throw cannotIdentifyAppError(fallbackName || file)
      }
      if (!plistPath) throw cannotIdentifyAppError(fallbackName || file)
      try {
        const idField = await extractMacPlistString(
          exec,
          plistPath,
          'CFBundleIdentifier',
          execOptions,
        )
        if (idField.value) bundleId = normalizeComputerAppId(idField.value)
        const displayNameField = await extractMacPlistString(
          exec,
          plistPath,
          'CFBundleDisplayName',
          execOptions,
        )
        plistName = displayNameField.value
        let foundAnyKey = idField.foundKey || displayNameField.foundKey
        if (!plistName) {
          const nameField = await extractMacPlistString(
            exec,
            plistPath,
            'CFBundleName',
            execOptions,
          )
          plistName = nameField.value
          foundAnyKey = foundAnyKey || nameField.foundKey
        }
        if (!foundAnyKey) {
          // None of the expected bundle keys existed; confirm the plist root is a dictionary
          // (rejecting arrays or bare OpenStep strings like plain text files) before falling back.
          await exec(
            '/usr/bin/plutil',
            ['-replace', '__kettu_root_check', '-bool', 'true', '-o', '/dev/null', '--', plistPath],
            execOptions,
          )
        }
      } catch {
        throw cannotIdentifyAppError(fallbackName || file)
      }
    }
    // Only fall back to the `.app` bundle filename when Info.plist was read cleanly and genuinely
    // has no CFBundleIdentifier, matching `cua-driver`'s `launch_path` (the `.app` bundle path)
    // and `appIdentity`'s `bundle || baseName(launchPath).toLowerCase()`.
    const id = bundleId || normalizeComputerAppId(file)
    const name = plistName || fallbackName || id
    const appInfo: ComputerApp = { id, name }
    if (!isComputerApp(appInfo)) throw cannotIdentifyAppError(fallbackName || file)
    return appInfo
  }

  if (platform === 'win32') {
    const file = pathBaseName(trimmed)
    const id = normalizeComputerAppId(file)
    const name = file.replace(/\.exe$/i, '').trim() || id
    const appInfo: ComputerApp = { id, name }
    if (!isComputerApp(appInfo)) throw cannotIdentifyAppError(name || file)
    return appInfo
  }

  if (trimmed.toLowerCase().endsWith('.desktop')) {
    const file = pathBaseName(trimmed)
    const fallbackName = file.replace(/\.desktop$/i, '').trim() || file
    const read = deps.readFile ?? ((p: string) => readFile(p, 'utf8'))
    let text: string
    try {
      text = await read(trimmed)
    } catch {
      throw cannotIdentifyAppError(fallbackName)
    }
    const { app: parsed, name } = parseDesktopEntry(text)
    if (!parsed) throw cannotIdentifyAppError(name || fallbackName)
    return parsed
  }
  const file = pathBaseName(trimmed)
  const id = normalizeComputerAppId(file)
  const appInfo: ComputerApp = { id, name: file || id }
  if (!isComputerApp(appInfo)) throw cannotIdentifyAppError(file)
  return appInfo
}

/** Opens the OS file dialog to pick an app on this computer and resolves its Computer use identity. */
export async function pickComputerApp(
  window: BrowserWindow | null,
  deps: PickComputerAppDeps = {},
): Promise<ComputerApp | null> {
  const platform = deps.platform ?? process.platform
  const programs = t('dialogs.programs')
  const options: OpenDialogOptions = {
    title: t('dialogs.chooseApp'),
    properties: ['openFile', 'dontAddToRecent'],
    ...(platform === 'darwin'
      ? { defaultPath: '/Applications', filters: [{ name: programs, extensions: ['app'] }] }
      : platform === 'win32'
        ? { filters: [{ name: programs, extensions: ['exe'] }] }
        : {}),
  }
  const show =
    deps.showOpenDialog ??
    ((win: BrowserWindow | null, opts: OpenDialogOptions) =>
      win ? dialog.showOpenDialog(win, opts) : dialog.showOpenDialog(opts))
  const result = await show(window, options)
  const [picked] = result.filePaths
  if (result.canceled || !picked) return null
  return resolveComputerAppFromPath(picked, deps)
}

/**
 * The Computer pane's live picture: a page's request to capture the screen gets the one window the
 * session holding the computer uses, picked here and never by the page, and only the window's own
 * page asks with any effect. The picture stays in that page; nothing sends it on.
 */
export function serveComputerCapture(
  session: Session,
  hold: () => ComputerHold | null,
  isOwnPage: (url: string | undefined) => boolean,
): void {
  session.setDisplayMediaRequestHandler(
    (request, callback) => {
      const window = hold()?.window
      const frame = request.frame
      if (!window || !frame || frame.parent !== null || !isOwnPage(frame.url)) {
        callback(null)
        return
      }
      desktopCapturer
        .getSources({ types: ['window'], thumbnailSize: { width: 0, height: 0 } })
        .then((sources) => {
          // A source is named `window:<id>:<n>`, its id the one the driver gives the window.
          const source = sources.find((found) => found.id.startsWith(`window:${window.id}:`))
          callback(source && hold()?.window?.id === window.id ? { video: source } : null)
        })
        .catch(() => callback(null))
    },
    { useSystemPicker: false },
  )
}
