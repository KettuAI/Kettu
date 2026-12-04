// Fast, metadata-only fingerprinting for OpenCode's user and project configuration files so Kettu
// detects newly added providers or models without reading or logging file contents.

import { createHash } from 'node:crypto'
import { stat } from 'node:fs/promises'
import path from 'node:path'
import type { Platform } from '@shared/platform'
import { pathKey } from '../paths'

/** One directory and the filenames within it whose changes affect OpenCode's configuration. */
export interface OpenCodeWatchTarget {
  dir: string
  names: string[]
}

/** Stat-based snapshot of a set of OpenCode configuration sources. */
export interface OpenCodeConfigSnapshot {
  /** SHA-256 hex digest of stat metadata (and inline env config for user snapshots). */
  fingerprint: string
  /** Latest modification timestamp in milliseconds across existing files, or 0 when none exist. */
  latestMtimeMs: number
  /** True when at least one candidate file exists on disk. */
  exists: boolean
}

const USER_CONFIG_NAMES = ['opencode.json', 'opencode.jsonc', 'config.json'] as const
const PROJECT_CONFIG_NAMES = ['opencode.json', 'opencode.jsonc'] as const

function pathModule(platform: Platform): path.PlatformPath {
  return platform === 'win32' ? path.win32 : path.posix
}

function resolvedEnvPath(
  getEnv: (name: string) => string | undefined,
  name: string,
  home: string,
  platform: Platform,
): string | null {
  const value = getEnv(name)?.trim()
  if (!value) return null
  return pathModule(platform).resolve(home, value)
}

function dedupePaths(files: readonly string[], platform: Platform): string[] {
  const seen = new Set<string>()
  const unique: string[] = []
  for (const file of files) {
    const key = pathKey(file, platform)
    if (seen.has(key)) continue
    seen.add(key)
    unique.push(file)
  }
  return unique
}

/**
 * The user-level files OpenCode consults for providers, models and credentials:
 * - `$XDG_CONFIG_HOME/opencode/{opencode.json,opencode.jsonc,config.json}` (default `~/.config/opencode`)
 * - `$OPENCODE_CONFIG_DIR/{opencode.json,opencode.jsonc,config.json}` when set
 * - `$OPENCODE_CONFIG` when set
 * - `$XDG_DATA_HOME/opencode/auth.json` (default `~/.local/share/opencode/auth.json`)
 */
export function openCodeUserConfigFiles(
  getEnv: (name: string) => string | undefined,
  home: string,
  platform: Platform,
): string[] {
  const p = pathModule(platform)
  const files: string[] = []
  const xdgConfig = resolvedEnvPath(getEnv, 'XDG_CONFIG_HOME', home, platform)
  const configDir = p.join(xdgConfig ?? p.join(home, '.config'), 'opencode')
  for (const name of USER_CONFIG_NAMES) files.push(p.join(configDir, name))

  const customDir = resolvedEnvPath(getEnv, 'OPENCODE_CONFIG_DIR', home, platform)
  if (customDir) {
    for (const name of USER_CONFIG_NAMES) files.push(p.join(customDir, name))
  }

  const customFile = resolvedEnvPath(getEnv, 'OPENCODE_CONFIG', home, platform)
  if (customFile) files.push(customFile)

  const xdgData = resolvedEnvPath(getEnv, 'XDG_DATA_HOME', home, platform)
  const dataDir = p.join(xdgData ?? p.join(home, '.local', 'share'), 'opencode')
  files.push(p.join(dataDir, 'auth.json'))

  return dedupePaths(files, platform)
}

/** Project-level OpenCode config files inside `folder`. */
export function openCodeProjectConfigFiles(folder: string, platform: Platform): string[] {
  const p = pathModule(platform)
  const files: string[] = []
  for (const name of PROJECT_CONFIG_NAMES) files.push(p.join(folder, name))
  for (const name of PROJECT_CONFIG_NAMES) files.push(p.join(folder, '.opencode', name))
  return dedupePaths(files, platform)
}

/** Directory watch targets covering OpenCode's user-level config and auth files. */
export function openCodeUserWatchTargets(
  getEnv: (name: string) => string | undefined,
  home: string,
  platform: Platform,
): OpenCodeWatchTarget[] {
  const p = pathModule(platform)
  const targets = new Map<string, OpenCodeWatchTarget>()
  for (const file of openCodeUserConfigFiles(getEnv, home, platform)) {
    const dir = p.dirname(file)
    const name = p.basename(file)
    const key = pathKey(dir, platform)
    const existing = targets.get(key)
    if (existing) {
      if (!existing.names.includes(name)) existing.names.push(name)
    } else {
      targets.set(key, { dir, names: [name] })
    }
  }
  return [...targets.values()]
}

async function statFiles(
  files: readonly string[],
  platform: Platform,
  extraEntries: readonly string[] = [],
): Promise<OpenCodeConfigSnapshot> {
  const results = await Promise.all(
    files.map(async (file) => {
      try {
        const info = await stat(file, { bigint: true })
        return { file, info }
      } catch {
        return { file, info: null }
      }
    }),
  )
  const hash = createHash('sha256')
  let latestMtimeMs = 0
  let exists = false
  for (const { file, info } of results) {
    hash.update(pathKey(file, platform))
    hash.update('\0')
    if (!info) {
      hash.update('missing\n')
      continue
    }
    exists = true
    const mtimeMs =
      Number(info.mtimeNs / 1_000_000n) + Number(info.mtimeNs % 1_000_000n) / 1_000_000
    if (mtimeMs > latestMtimeMs) latestMtimeMs = mtimeMs
    if (info.isFile()) {
      hash.update(`file:${info.ino}:${info.size}:${info.mtimeNs}\n`)
    } else {
      hash.update(`other:${info.ino}:${info.mtimeNs}\n`)
    }
  }
  for (const entry of extraEntries) {
    hash.update(entry)
    hash.update('\n')
  }
  return {
    fingerprint: hash.digest('hex'),
    latestMtimeMs,
    exists,
  }
}

/** Computes a fast stat-based fingerprint of OpenCode's user config files and inline env config. */
export function fingerprintOpenCodeUserConfig(options: {
  getEnv: (name: string) => string | undefined
  home: string
  platform: Platform
}): Promise<OpenCodeConfigSnapshot> {
  const files = openCodeUserConfigFiles(options.getEnv, options.home, options.platform)
  const inline = options.getEnv('OPENCODE_CONFIG_CONTENT')
  const extra =
    inline !== undefined && inline !== '' ? [`env:OPENCODE_CONFIG_CONTENT\0${inline}`] : []
  return statFiles(files, options.platform, extra)
}

/** Computes a fast stat-based fingerprint of OpenCode's project config files in `folder`. */
export function fingerprintOpenCodeProjectConfig(
  folder: string,
  platform: Platform,
): Promise<OpenCodeConfigSnapshot> {
  return statFiles(openCodeProjectConfigFiles(folder, platform), platform)
}
