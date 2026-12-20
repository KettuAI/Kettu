// Read-only inspection of macOS Dock preferences (`com.apple.dock`) to detect legacy pinned tiles
// whose `dock-extra` flag is disabled (0/false), which prevents macOS from waking
// `KettuDockTile.docktileplugin` after Kettu quits. Never modifies system preferences or Dock.

import { execFile as execFileCallback } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { app } from 'electron'
import type { AppIconDockStatus } from '@shared/ipc'
import { APP_USER_MODEL_ID } from './app-icon'
import { createLogger, describeError } from './log'

const execFile = promisify(execFileCallback)
const log = createLogger('mac-dock-status')

const DEFAULTS_BIN = '/usr/bin/defaults'
const DEFAULTS_TIMEOUT_MS = 3_000
const MAX_PLIST_BYTES = 8 * 1024 * 1024
const MAX_PLIST_DEPTH = 32
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

type PlistValue = string | number | boolean | null | PlistValue[] | { [key: string]: PlistValue }

function decodeXmlEntities(raw: string): string {
  return raw.replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (match, entity: string) => {
    switch (entity) {
      case 'amp':
        return '&'
      case 'lt':
        return '<'
      case 'gt':
        return '>'
      case 'quot':
        return '"'
      case 'apos':
        return "'"
      default: {
        const codePoint = entity.startsWith('#x')
          ? Number.parseInt(entity.slice(2), 16)
          : Number.parseInt(entity.slice(1), 10)
        if (!Number.isFinite(codePoint) || codePoint < 0 || codePoint > 0x10ffff) return match
        try {
          return String.fromCodePoint(codePoint)
        } catch {
          return match
        }
      }
    }
  })
}

/**
 * Parses an Apple XML 1.0 plist string into plain JS values without external dependencies.
 * Binary `<data>` and `<date>` elements are returned as raw text strings so entries containing
 * bookmark blobs (such as `com.apple.dock` `persistent-apps`) parse cleanly.
 */
export function parseApplePlistXml(xml: string): PlistValue | undefined {
  if (Buffer.byteLength(xml, 'utf8') > MAX_PLIST_BYTES) return undefined

  const len = xml.length
  let pos = 0

  const skipTrivia = (): void => {
    while (pos < len) {
      while (pos < len && /\s/.test(xml[pos]!)) pos++
      if (xml.startsWith('<!--', pos)) {
        const end = xml.indexOf('-->', pos + 4)
        if (end < 0) {
          pos = len
          return
        }
        pos = end + 3
        continue
      }
      if (xml.startsWith('<?', pos)) {
        const end = xml.indexOf('?>', pos + 2)
        if (end < 0) {
          pos = len
          return
        }
        pos = end + 2
        continue
      }
      if (xml.startsWith('<!', pos)) {
        const end = xml.indexOf('>', pos + 2)
        if (end < 0) {
          pos = len
          return
        }
        pos = end + 1
        continue
      }
      break
    }
  }

  const readTag = (): { name: string; closing: boolean; selfClosing: boolean } | null => {
    skipTrivia()
    if (pos >= len || xml[pos] !== '<') return null
    const end = xml.indexOf('>', pos + 1)
    if (end < 0) return null
    let raw = xml.slice(pos + 1, end).trim()
    pos = end + 1
    const closing = raw.startsWith('/')
    if (closing) raw = raw.slice(1).trim()
    const selfClosing = !closing && raw.endsWith('/')
    if (selfClosing) raw = raw.slice(0, -1).trim()
    const spaceIdx = raw.search(/\s/)
    const name = spaceIdx < 0 ? raw : raw.slice(0, spaceIdx)
    if (!name) return null
    return { name, closing, selfClosing }
  }

  const readTextUntilClose = (tagName: string): string | null => {
    const start = pos
    const closeToken = `</${tagName}>`
    const end = xml.indexOf(closeToken, start)
    if (end < 0) return null
    pos = end + closeToken.length
    return decodeXmlEntities(xml.slice(start, end))
  }

  const parseValue = (depth: number): PlistValue | undefined => {
    if (depth > MAX_PLIST_DEPTH) return undefined
    const tag = readTag()
    if (!tag || tag.closing) return undefined

    switch (tag.name) {
      case 'true':
        return tag.selfClosing ? true : readTextUntilClose('true') !== null ? true : undefined
      case 'false':
        return tag.selfClosing ? false : readTextUntilClose('false') !== null ? false : undefined
      case 'string':
      case 'data':
      case 'date': {
        if (tag.selfClosing) return ''
        const text = readTextUntilClose(tag.name)
        return text === null ? undefined : text
      }
      case 'integer':
      case 'real': {
        if (tag.selfClosing) return undefined
        const text = readTextUntilClose(tag.name)
        if (text === null) return undefined
        const num = Number(text.trim())
        return Number.isFinite(num) ? num : undefined
      }
      case 'array': {
        const items: PlistValue[] = []
        if (tag.selfClosing) return items
        while (pos < len) {
          skipTrivia()
          if (xml.startsWith('</array>', pos)) {
            pos += '</array>'.length
            return items
          }
          const item = parseValue(depth + 1)
          if (item === undefined) return undefined
          items.push(item)
        }
        return undefined
      }
      case 'dict': {
        const dict: { [key: string]: PlistValue } = Object.create(null)
        if (tag.selfClosing) return dict
        while (pos < len) {
          skipTrivia()
          if (xml.startsWith('</dict>', pos)) {
            pos += '</dict>'.length
            return dict
          }
          const keyTag = readTag()
          if (!keyTag || keyTag.closing || keyTag.name !== 'key') return undefined
          const key = keyTag.selfClosing ? '' : readTextUntilClose('key')
          if (key === null) return undefined
          const value = parseValue(depth + 1)
          if (value === undefined) return undefined
          if (!FORBIDDEN_KEYS.has(key)) {
            dict[key] = value
          }
        }
        return undefined
      }
      default:
        return undefined
    }
  }

  const rootTag = readTag()
  if (!rootTag || rootTag.closing || rootTag.name !== 'plist' || rootTag.selfClosing) {
    return undefined
  }
  const value = parseValue(1)
  if (value === undefined) return undefined
  const endTag = readTag()
  if (!endTag || !endTag.closing || endTag.name !== 'plist') return undefined
  return value
}

function normalizeAppPath(rawPath: string): string {
  return rawPath.replace(/\/+$/, '')
}

/** Extracts `/path/to/Kettu.app` from a packaged macOS executable path, or null if not inside `.app`. */
export function appBundlePathFromExecPath(execPath: string): string | null {
  const marker = '.app/Contents/MacOS/'
  const idx = execPath.indexOf(marker)
  if (idx < 0) return null
  return normalizeAppPath(execPath.slice(0, idx + 4))
}

function fileUrlToNormalizedPath(rawUrl: unknown): string | null {
  if (typeof rawUrl !== 'string' || !rawUrl.startsWith('file://')) return null
  try {
    return normalizeAppPath(fileURLToPath(rawUrl))
  } catch {
    return null
  }
}

function isPlainDict(value: PlistValue | undefined): value is { [key: string]: PlistValue } {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export interface DockPinMatchOptions {
  bundleId?: string
  appBundlePath?: string | null
}

/**
 * Determines whether Kettu's pinned macOS Dock tile has `dock-extra` enabled from exported
 * `com.apple.dock` XML plist data.
 */
export function dockPinStatusFromPlistXml(
  xml: string,
  options?: DockPinMatchOptions,
): AppIconDockStatus {
  const parsed = parseApplePlistXml(xml)
  if (!isPlainDict(parsed)) return 'unknown'

  const persistentApps = parsed['persistent-apps']
  if (persistentApps === undefined) return 'not-pinned'
  if (!Array.isArray(persistentApps)) return 'unknown'

  const targetBundleId = options?.bundleId ?? APP_USER_MODEL_ID
  const targetAppPath = options?.appBundlePath ? normalizeAppPath(options.appBundlePath) : null

  const pathMatches: boolean[] = []
  const bundleMatches: boolean[] = []

  for (const entry of persistentApps) {
    if (!isPlainDict(entry)) continue
    const tileData = entry['tile-data']
    if (!isPlainDict(tileData)) continue

    const rawDockExtra = tileData['dock-extra']
    const dockExtraEnabled = rawDockExtra === true || rawDockExtra === 1

    const fileData = tileData['file-data']
    const tilePath = isPlainDict(fileData)
      ? fileUrlToNormalizedPath(fileData['_CFURLString'])
      : null
    const tileBundleId =
      typeof tileData['bundle-identifier'] === 'string' ? tileData['bundle-identifier'] : null

    if (targetAppPath && tilePath === targetAppPath) {
      pathMatches.push(dockExtraEnabled)
    } else if (tileBundleId === targetBundleId) {
      bundleMatches.push(dockExtraEnabled)
    }
  }

  const matched = pathMatches.length > 0 ? pathMatches : bundleMatches
  if (matched.length === 0) return 'not-pinned'
  return matched.every(Boolean) ? 'active' : 'legacy-pin'
}

export interface ReadMacDockStatusDeps {
  platform?: NodeJS.Platform
  isPackaged?: boolean
  execPath?: string
  bundleId?: string
  exportDockPlist?: () => Promise<string>
  warn?: (message: string) => void
}

async function defaultExportDockPlist(): Promise<string> {
  const { stdout } = await execFile(DEFAULTS_BIN, ['export', 'com.apple.dock', '-'], {
    encoding: 'utf8',
    maxBuffer: MAX_PLIST_BYTES,
    timeout: DEFAULTS_TIMEOUT_MS,
  })
  return stdout
}

/**
 * Inspects `com.apple.dock` read-only on macOS to check whether Kettu's pinned Dock tile can wake
 * `KettuDockTile.docktileplugin`. Never writes to system preferences or restarts Dock.
 */
export async function readMacDockIconStatus(
  deps?: ReadMacDockStatusDeps,
): Promise<AppIconDockStatus> {
  const platform = deps?.platform ?? process.platform
  if (platform !== 'darwin') return 'unsupported'

  const isPackaged = deps?.isPackaged ?? app.isPackaged
  const execPath = deps?.execPath ?? process.execPath
  const appBundlePath = isPackaged ? appBundlePathFromExecPath(execPath) : null

  try {
    const xml = await (deps?.exportDockPlist ?? defaultExportDockPlist)()
    return dockPinStatusFromPlistXml(xml, {
      bundleId: deps?.bundleId ?? APP_USER_MODEL_ID,
      appBundlePath,
    })
  } catch (error: unknown) {
    ;(deps?.warn ?? ((msg) => log.warn(msg)))(
      `Could not inspect com.apple.dock preferences: ${describeError(error)}`,
    )
    return 'unknown'
  }
}
