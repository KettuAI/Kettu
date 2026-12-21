// Auto-discovery of multi-profile and isolated local log homes for default CLI readers
// (e.g. ~/.claude-*, ~/.claude-profiles/*, Claude Desktop isolated homes, ~/.codex-*).

import { readdirSync, realpathSync, statSync } from 'node:fs'
import path from 'node:path'
import type { Platform } from '@shared/platform'
import { getEnv } from '../../find-command'
import type { ScanContext } from '../model'

const SKIP_SUBDIRS = new Set([
  '.git',
  'node_modules',
  'cache',
  'plugins',
  'backups',
  'downloads',
  'tmp',
  'logs',
  'file-history',
  'shell-snapshots',
  'session-env',
  'debug',
  'telemetry',
  'todos',
  'plans',
  'ide',
  'statsig',
  'skills',
  'memory',
  'projects',
  'sessions',
  'archived_sessions',
])

function pathApi(platform: Platform): path.PlatformPath {
  return platform === 'win32' ? path.win32 : path.posix
}

function normalizeCompareKey(rawPath: string, home: string, platform: Platform): string {
  const p = pathApi(platform)
  const resolved = p.resolve(home, rawPath.trim())
  let canonical = resolved
  if (platform === process.platform) {
    try {
      canonical = realpathSync(resolved)
    } catch {
      // Keep resolved path when target does not yet exist.
    }
  }
  return platform === 'win32' || platform === 'darwin' ? canonical.toLowerCase() : canonical
}

function isDirSync(target: string): boolean {
  try {
    return statSync(target).isDirectory()
  } catch {
    return false
  }
}

function buildExcludeKeys(
  excludePaths: readonly string[] | undefined,
  home: string,
  platform: Platform,
): Set<string> {
  const keys = new Set<string>()
  if (!excludePaths) return keys
  for (const raw of excludePaths) {
    if (!raw || !raw.trim()) continue
    keys.add(normalizeCompareKey(raw, home, platform))
  }
  return keys
}

function hasClaudeProjects(dir: string, p: path.PlatformPath): boolean {
  return isDirSync(p.join(dir, 'projects'))
}

function hasCodexSessions(dir: string, p: path.PlatformPath): boolean {
  return isDirSync(p.join(dir, 'sessions')) || isDirSync(p.join(dir, 'archived_sessions'))
}

function discoverPrefixedHomes(
  primaryDir: string,
  defaultDir: string,
  home: string,
  platform: Platform,
  prefix: 'claude' | 'codex',
  hasLogs: (dir: string, p: path.PlatformPath) => boolean,
  isExcluded: (dir: string) => boolean,
): string[] {
  const p = pathApi(platform)
  const out: string[] = []
  const seen = new Set<string>([normalizeCompareKey(primaryDir, home, platform)])

  const tryAdd = (dir: string): void => {
    const key = normalizeCompareKey(dir, home, platform)
    if (seen.has(key) || isExcluded(dir)) return
    if (!hasLogs(dir, p)) return
    seen.add(key)
    out.push(dir)
  }

  // Always check the standard default home even when an env override moves the primary folder.
  tryAdd(defaultDir)

  const roots: string[] = []
  const seenRoots = new Set<string>()
  for (const candidate of [home, p.dirname(primaryDir)]) {
    if (!candidate) continue
    const key = normalizeCompareKey(candidate, home, platform)
    if (seenRoots.has(key)) continue
    seenRoots.add(key)
    roots.push(candidate)
  }

  for (const root of roots) {
    let entries
    try {
      entries = readdirSync(root, { withFileTypes: true })
    } catch {
      continue
    }
    const sorted = [...entries].sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of sorted) {
      const normalizedName = entry.name.replace(/^\.+/, '').toLowerCase()
      if (!normalizedName.startsWith(prefix)) continue
      const dir = p.join(root, entry.name)
      if (!isDirSync(dir)) continue
      if (hasLogs(dir, p)) {
        tryAdd(dir)
        continue
      }
      // Look one level deeper for profile container folders such as ~/.claude-profiles/work.
      let children
      try {
        children = readdirSync(dir, { withFileTypes: true })
      } catch {
        continue
      }
      for (const child of [...children].sort((a, b) => a.name.localeCompare(b.name))) {
        if (SKIP_SUBDIRS.has(child.name.toLowerCase())) continue
        const sub = p.join(dir, child.name)
        if (isDirSync(sub)) tryAdd(sub)
      }
    }
  }

  return out
}

function claudeDesktopBaseDirs(
  env: ScanContext['env'],
  home: string,
  platform: Platform,
): string[] {
  const p = pathApi(platform)
  if (platform === 'darwin') {
    return [p.join(home, 'Library', 'Application Support', 'Claude')]
  }
  if (platform === 'win32') {
    const appData = getEnv(env, 'APPDATA', platform)?.trim()
    return [p.join(appData || p.join(home, 'AppData', 'Roaming'), 'Claude')]
  }
  const xdg = getEnv(env, 'XDG_CONFIG_HOME', platform)?.trim()
  return [p.join(xdg ? p.resolve(home, xdg) : p.join(home, '.config'), 'Claude')]
}

/**
 * Discovers additional Claude Code config homes alongside the primary folder:
 * default `~/.claude`, sibling `~/.claude*` / `claude*` (plus one level nested),
 * and Claude Desktop isolated session folders (`local-agent-mode-sessions/.../local_*\/.claude`).
 */
export function discoverExtraClaudeHomes(
  primaryDir: string,
  env: ScanContext['env'],
  home: string,
  platform: Platform,
  excludePaths?: readonly string[],
): string[] {
  const p = pathApi(platform)
  const excludeKeys = buildExcludeKeys(excludePaths, home, platform)
  const isExcluded = (dir: string): boolean =>
    excludeKeys.has(normalizeCompareKey(dir, home, platform)) ||
    excludeKeys.has(normalizeCompareKey(p.join(dir, 'projects'), home, platform))

  const discovered = discoverPrefixedHomes(
    primaryDir,
    p.join(home, '.claude'),
    home,
    platform,
    'claude',
    hasClaudeProjects,
    isExcluded,
  )

  const seen = new Set<string>([
    normalizeCompareKey(primaryDir, home, platform),
    ...discovered.map((dir) => normalizeCompareKey(dir, home, platform)),
  ])

  for (const base of claudeDesktopBaseDirs(env, home, platform)) {
    const sessionsRoot = p.join(base, 'local-agent-mode-sessions')
    if (!isDirSync(sessionsRoot)) continue
    let level1
    try {
      level1 = readdirSync(sessionsRoot, { withFileTypes: true })
    } catch {
      continue
    }
    for (const org of level1) {
      const orgDir = p.join(sessionsRoot, org.name)
      if (!isDirSync(orgDir)) continue
      let level2
      try {
        level2 = readdirSync(orgDir, { withFileTypes: true })
      } catch {
        continue
      }
      for (const user of level2) {
        const userDir = p.join(orgDir, user.name)
        if (!isDirSync(userDir)) continue
        let level3
        try {
          level3 = readdirSync(userDir, { withFileTypes: true })
        } catch {
          continue
        }
        for (const sess of level3) {
          if (!sess.name.startsWith('local_')) continue
          const claudeDir = p.join(userDir, sess.name, '.claude')
          const key = normalizeCompareKey(claudeDir, home, platform)
          if (seen.has(key) || isExcluded(claudeDir)) continue
          if (!hasClaudeProjects(claudeDir, p)) continue
          seen.add(key)
          discovered.push(claudeDir)
        }
      }
    }
  }

  return discovered
}

/**
 * Discovers additional Codex config homes alongside the primary folder:
 * default `~/.codex` and sibling `~/.codex*` / `codex*` (plus one level nested)
 * that hold `sessions/` or `archived_sessions/`.
 */
export function discoverExtraCodexHomes(
  primaryDir: string,
  home: string,
  platform: Platform,
  excludePaths?: readonly string[],
): string[] {
  const p = pathApi(platform)
  const excludeKeys = buildExcludeKeys(excludePaths, home, platform)
  const isExcluded = (dir: string): boolean =>
    excludeKeys.has(normalizeCompareKey(dir, home, platform)) ||
    excludeKeys.has(normalizeCompareKey(p.join(dir, 'sessions'), home, platform)) ||
    excludeKeys.has(normalizeCompareKey(p.join(dir, 'archived_sessions'), home, platform))

  return discoverPrefixedHomes(
    primaryDir,
    p.join(home, '.codex'),
    home,
    platform,
    'codex',
    hasCodexSessions,
    isExcluded,
  )
}
