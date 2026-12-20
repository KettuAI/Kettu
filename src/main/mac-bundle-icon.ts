// Opt-in macOS .app bundle icon synchronization via AppKit's NSWorkspace.setIcon(_:forFile:options:).
// Runs in a short-lived JXA subprocess so no extra native helper binary or codesign step is needed.
// Disabled by default so signed app bundles stay strictly verifiable unless the user opts in.

import { execFile as execFileCallback } from 'node:child_process'
import { constants, existsSync } from 'node:fs'
import { access, mkdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { promisify } from 'node:util'
import type { AppIconBundleStatus } from '@shared/ipc'

const execFile = promisify(execFileCallback)

const OSASCRIPT_BIN = '/usr/bin/osascript'
const OSASCRIPT_TIMEOUT_MS = 8_000
const OSASCRIPT_MAX_BUFFER = 64 * 1024

export const MAC_BUNDLE_ICON_STAMP_FILE = 'bundle-icon.json'
export const MAC_CUSTOM_ICON_ENTRY = 'Icon\r'

// Fixed JXA script: receives the .app bundle path as argv[0] and the icon image path as argv[1]
// (empty string resets the custom icon). Paths are always passed via argv, never interpolated.
const MAC_SET_BUNDLE_ICON_JXA = [
  "ObjC.import('AppKit');",
  'function run(argv) {',
  '  var target = argv[0];',
  '  var imagePath = argv[1] || "";',
  "  if (!target) return 'error:missing-target';",
  '  var ws = $.NSWorkspace.sharedWorkspace;',
  '  if (!imagePath) {',
  "    return ws.setIconForFileOptions($(), target, 0) ? 'reset:ok' : 'reset:fail';",
  '  }',
  '  var img = $.NSImage.alloc.initWithContentsOfFile(imagePath);',
  "  if (!img || img.isNil()) return 'error:image-unreadable';",
  "  return ws.setIconForFileOptions(img, target, 0) ? 'set:ok' : 'set:fail';",
  '}',
].join('\n')

export interface MacBundleIconStamp {
  bundlePath: string
  imagePath: string
  appVersion: string
  imageMtimeMs: number | null
}

export interface MacBundleIconSyncRequest {
  enabled: boolean
  /** Absolute path to the PNG/image to apply, or null to restore the bundle's default icon. */
  imagePath: string | null
  /** True on startup checks so we skip redundant writes when the bundle already matches. */
  startupCheck?: boolean
}

export interface MacBundleIconSyncHandle {
  sync: (request: MacBundleIconSyncRequest) => void
  flush: () => Promise<void>
  status: () => AppIconBundleStatus
}

export interface MacBundleIconExecResult {
  stdout: string
  stderr: string
}

export interface MacBundleIconSyncDeps {
  isPackaged: boolean
  execPath: string
  appVersion: string
  stampPath: string
  warn: (message: string) => void
  fileExists?: (filePath: string) => boolean
  canWrite?: (filePath: string) => Promise<boolean>
  statMtimeMs?: (filePath: string) => Promise<number | null>
  readText?: (filePath: string) => Promise<string | null>
  writeTextAtomic?: (filePath: string, content: string) => Promise<void>
  removeFile?: (filePath: string) => Promise<void>
  runSetIcon?: (bundlePath: string, imagePath: string | null) => Promise<string>
}

/**
 * Extracts the outer `.app` bundle path from a macOS executable path such as
 * `/Applications/Kettu.app/Contents/MacOS/Kettu`. Returns null for non-bundle paths.
 */
export function resolveMacAppBundlePath(execPath: string): string | null {
  const trimmed = execPath.trim()
  if (!trimmed) return null
  const macOsDir = dirname(trimmed)
  if (basename(macOsDir) !== 'MacOS') return null
  const contentsDir = dirname(macOsDir)
  if (basename(contentsDir) !== 'Contents') return null
  const bundlePath = dirname(contentsDir)
  if (!bundlePath.endsWith('.app') || bundlePath === '.app') return null
  return bundlePath
}

/** Returns true when macOS Gatekeeper App Translocation mounted the bundle read-only. */
export function isAppTranslocatedPath(bundlePath: string): boolean {
  return bundlePath.includes('/AppTranslocation/')
}

/** Parses a persisted bundle-icon stamp JSON payload, returning null on invalid or legacy input. */
export function parseMacBundleIconStamp(raw: string | null): MacBundleIconStamp | null {
  if (!raw) return null
  try {
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null
    const record = parsed as Record<string, unknown>
    if (
      typeof record.bundlePath !== 'string' ||
      typeof record.imagePath !== 'string' ||
      typeof record.appVersion !== 'string'
    ) {
      return null
    }
    const mtime =
      typeof record.imageMtimeMs === 'number' && Number.isFinite(record.imageMtimeMs)
        ? record.imageMtimeMs
        : null
    return {
      bundlePath: record.bundlePath,
      imagePath: record.imagePath,
      appVersion: record.appVersion,
      imageMtimeMs: mtime,
    }
  } catch {
    return null
  }
}

async function defaultCanWrite(filePath: string): Promise<boolean> {
  try {
    await access(filePath, constants.W_OK)
    return true
  } catch {
    return false
  }
}

async function defaultStatMtimeMs(filePath: string): Promise<number | null> {
  try {
    const info = await stat(filePath)
    return Number.isFinite(info.mtimeMs) ? Math.trunc(info.mtimeMs) : null
  } catch {
    return null
  }
}

async function defaultReadText(filePath: string): Promise<string | null> {
  try {
    return await readFile(filePath, 'utf8')
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
}

async function defaultWriteTextAtomic(filePath: string, content: string): Promise<void> {
  const dir = dirname(filePath)
  const tempPath = join(dir, `.${basename(filePath)}.tmp.${process.pid}.${Date.now()}`)
  try {
    await mkdir(dir, { recursive: true })
    await writeFile(tempPath, content, 'utf8')
    await rename(tempPath, filePath)
  } catch (error) {
    await unlink(tempPath).catch(() => {})
    throw error
  }
}

async function defaultRemoveFile(filePath: string): Promise<void> {
  try {
    await unlink(filePath)
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
}

async function defaultRunSetIcon(bundlePath: string, imagePath: string | null): Promise<string> {
  const { stdout } = await execFile(
    OSASCRIPT_BIN,
    ['-l', 'JavaScript', '-e', MAC_SET_BUNDLE_ICON_JXA, '--', bundlePath, imagePath ?? ''],
    {
      timeout: OSASCRIPT_TIMEOUT_MS,
      maxBuffer: OSASCRIPT_MAX_BUFFER,
      killSignal: 'SIGKILL',
    },
  )
  return stdout.trim()
}

/**
 * Creates a serialized, coalescing synchronizer for the macOS `.app` bundle's custom icon.
 * Only modifies the bundle when explicitly enabled, or when resetting an icon previously applied
 * by Kettu. Never touches the bundle in unpackaged dev builds.
 */
export function createMacBundleIconSync(deps: MacBundleIconSyncDeps): MacBundleIconSyncHandle {
  const fileExists = deps.fileExists ?? ((filePath: string) => existsSync(filePath))
  const canWrite = deps.canWrite ?? defaultCanWrite
  const statMtimeMs = deps.statMtimeMs ?? defaultStatMtimeMs
  const readText = deps.readText ?? defaultReadText
  const writeTextAtomic = deps.writeTextAtomic ?? defaultWriteTextAtomic
  const removeFile = deps.removeFile ?? defaultRemoveFile
  const runSetIcon = deps.runSetIcon ?? defaultRunSetIcon

  let currentStatus: AppIconBundleStatus = deps.isPackaged ? 'idle' : 'not-packaged'
  let pending: MacBundleIconSyncRequest | null = null
  let inFlight: Promise<void> | null = null
  let appliedInSession = false

  const readStamp = async (): Promise<MacBundleIconStamp | null> => {
    try {
      return parseMacBundleIconStamp(await readText(deps.stampPath))
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error)
      deps.warn(`Could not read macOS bundle icon state at ${deps.stampPath}: ${message}`)
      return null
    }
  }

  const clearStamp = async (): Promise<void> => {
    try {
      await removeFile(deps.stampPath)
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error)
      deps.warn(`Could not remove macOS bundle icon state at ${deps.stampPath}: ${message}`)
    }
  }

  const writeStamp = async (stamp: MacBundleIconStamp): Promise<void> => {
    try {
      await writeTextAtomic(deps.stampPath, `${JSON.stringify(stamp)}\n`)
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error)
      deps.warn(`Could not persist macOS bundle icon state to ${deps.stampPath}: ${message}`)
    }
  }

  const resetBundle = async (bundlePath: string, hasCustomIcon: boolean): Promise<void> => {
    if (!hasCustomIcon) {
      appliedInSession = false
      await clearStamp()
      currentStatus = 'reset'
      return
    }
    if (isAppTranslocatedPath(bundlePath) || !(await canWrite(bundlePath))) {
      currentStatus = 'unwritable'
      deps.warn(`Cannot reset macOS app bundle icon because ${bundlePath} is not writable`)
      return
    }
    try {
      const outcome = await runSetIcon(bundlePath, null)
      if (outcome === 'reset:ok') {
        appliedInSession = false
        await clearStamp()
        currentStatus = 'reset'
        return
      }
      currentStatus = 'failed'
      deps.warn(`macOS app bundle icon reset failed (${outcome || 'empty output'})`)
    } catch (error: unknown) {
      currentStatus = 'failed'
      const message = error instanceof Error ? error.message : String(error)
      deps.warn(`Could not reset macOS app bundle icon: ${message}`)
    }
  }

  const processOne = async (request: MacBundleIconSyncRequest): Promise<void> => {
    if (!deps.isPackaged) {
      currentStatus = 'not-packaged'
      return
    }

    const bundlePath = resolveMacAppBundlePath(deps.execPath)
    if (!bundlePath) {
      currentStatus = 'not-packaged'
      return
    }

    const customIconPath = join(bundlePath, MAC_CUSTOM_ICON_ENTRY)
    const hasCustomIcon = fileExists(customIconPath)
    const stamp = await readStamp()
    const managedByKettu = appliedInSession || stamp !== null

    // Opt-in disabled: leave untouched unless Kettu previously wrote a custom bundle icon.
    if (!request.enabled) {
      if (!managedByKettu) {
        currentStatus = 'idle'
        return
      }
      await resetBundle(bundlePath, hasCustomIcon)
      return
    }

    // Opt-in enabled, default icon selected: reset only if Kettu previously wrote one.
    if (!request.imagePath) {
      if (!managedByKettu) {
        currentStatus = 'idle'
        return
      }
      await resetBundle(bundlePath, hasCustomIcon)
      return
    }

    const imageMtimeMs = await statMtimeMs(request.imagePath)
    const stampMatches =
      hasCustomIcon &&
      stamp !== null &&
      stamp.bundlePath === bundlePath &&
      stamp.imagePath === request.imagePath &&
      stamp.appVersion === deps.appVersion &&
      stamp.imageMtimeMs === imageMtimeMs

    if (stampMatches) {
      appliedInSession = true
      currentStatus = 'applied'
      return
    }

    if (isAppTranslocatedPath(bundlePath) || !(await canWrite(bundlePath))) {
      currentStatus = 'unwritable'
      deps.warn(`Cannot update macOS app bundle icon because ${bundlePath} is not writable`)
      return
    }

    if (!fileExists(request.imagePath)) {
      currentStatus = 'failed'
      deps.warn(`macOS app bundle icon source image is missing: ${request.imagePath}`)
      return
    }

    try {
      const outcome = await runSetIcon(bundlePath, request.imagePath)
      if (outcome === 'set:ok') {
        appliedInSession = true
        await writeStamp({
          bundlePath,
          imagePath: request.imagePath,
          appVersion: deps.appVersion,
          imageMtimeMs,
        })
        currentStatus = 'applied'
        return
      }
      currentStatus = 'failed'
      deps.warn(`macOS app bundle icon update failed (${outcome || 'empty output'})`)
    } catch (error: unknown) {
      currentStatus = 'failed'
      const message = error instanceof Error ? error.message : String(error)
      deps.warn(`Could not update macOS app bundle icon: ${message}`)
    }
  }

  const drain = async (): Promise<void> => {
    while (pending !== null) {
      const next = pending
      pending = null
      await processOne(next)
    }
  }

  return {
    sync: (request) => {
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
    status: () => currentStatus,
  }
}
