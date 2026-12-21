// Shared local CLI config-directory resolution and multi-profile auto-discovery across all
// supported harnesses, matching discovered directories against registered Kettu Agents and
// surfacing unregistered isolated profiles without reading or copying any credentials.

import { readdirSync, realpathSync, statSync } from 'node:fs'
import { realpath } from 'node:fs/promises'
import path from 'node:path'
import { MULTI_AGENT_HARNESSES, harnessOf, type AgentId, type HarnessId } from '@shared/agents'
import type { Platform } from '@shared/platform'
import { canonicalConfigDirKey } from '@shared/session-import'
import { AGENT_NAME_CHARS, type AddedAgent, type HostSettings } from '@shared/settings'
import { configLocations } from '../agent-details'
import { getEnv, type Env } from '../find-command'
import { piAgentDir } from '../pi/session-files'
import { codexHome } from '../usage/readers/codex'
import { discoverExtraClaudeHomes, discoverExtraCodexHomes } from '../usage/readers/discovery'
import { zcodeDataBaseDir } from '../zcode/credentials'

/** Harnesses backed by Kettu's read-only disk session discovery engine. */
export const DISK_DISCOVERY_HARNESSES: readonly HarnessId[] = [
  'claude-code',
  'codex',
  'opencode',
  'pi',
  'omp',
  'antigravity',
  'gemini',
  'copilot',
  'codebuddy',
  'deepseek',
  'kimi',
  'minimax',
  'grok',
  'qoder',
  'qoder-cn',
  'zcode',
  'cline',
  'cursor',
]

const DISK_DISCOVERY_SET: ReadonlySet<HarnessId> = new Set(DISK_DISCOVERY_HARNESSES)

/** Whether Kettu has a local disk session reader for `harnessId`. */
export function supportsDiskDiscovery(harnessId: HarnessId): boolean {
  return DISK_DISCOVERY_SET.has(harnessId)
}

/** A resolved local CLI config/data directory ready to be scanned for sessions. */
export interface DiscoveredConfigTarget {
  harnessId: HarnessId
  /** Raw resolved config directory path (e.g. `~/.claude-work` or `~/.zcode`). */
  configDir: string
  /** Canonical normalized config directory key for cross-source deduplication. */
  canonicalConfigDir: string
  /** True when this is the harness's default home/config directory. */
  isDefault: boolean
  /** Matching registered Kettu Agent ID, or null when not yet registered in Kettu. */
  agentId: AgentId | null
  /** True when this is an isolated directory on disk not yet registered as a Kettu Agent. */
  unregistered: boolean
  /** True when Kettu can safely register this directory via `AddedAgent` without copying credentials. */
  canRegister: boolean
  /** Clean display name suggestion when `unregistered` is true. */
  suggestedName: string
}

export interface RegisteredAgentConfig {
  agentId: AgentId
  harnessId: HarnessId
  configDir: string | null
  isDefault: boolean
}

function pathApi(platform: Platform): path.PlatformPath {
  return platform === 'win32' ? path.win32 : path.posix
}

function isDirSync(target: string): boolean {
  try {
    return statSync(target).isDirectory()
  } catch {
    return false
  }
}

function isFileSync(target: string): boolean {
  try {
    return statSync(target).isFile()
  } catch {
    return false
  }
}

/** Canonicalizes a directory path by resolving symlinks on the deepest existing ancestor. */
export async function canonicalizeConfigDir(
  rawPath: string,
  home: string,
  platform: Platform,
): Promise<string> {
  const p = pathApi(platform)
  const resolved = p.resolve(home, rawPath.trim())
  if (platform !== process.platform) {
    return canonicalConfigDirKey(resolved, platform)
  }
  const tail: string[] = []
  let current = resolved
  for (;;) {
    try {
      const real = await realpath(current)
      const joined = tail.length === 0 ? real : p.join(real, ...tail.reverse())
      return canonicalConfigDirKey(joined, platform)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code
      if (code !== 'ENOENT' && code !== 'ENOTDIR') {
        return canonicalConfigDirKey(resolved, platform)
      }
      const parent = p.dirname(current)
      if (parent === current) return canonicalConfigDirKey(resolved, platform)
      tail.push(p.basename(current))
      current = parent
    }
  }
}

function canonicalKeySync(rawPath: string, home: string, platform: Platform): string {
  const p = pathApi(platform)
  const resolved = p.resolve(home, rawPath.trim())
  let canonical = resolved
  if (platform === process.platform) {
    try {
      canonical = realpathSync(resolved)
    } catch {
      // Keep resolved path when target does not exist on disk yet.
    }
  }
  return canonicalConfigDirKey(canonical, platform)
}

/** Resolves the primary/default config directory for a harness using the same rules as `agent-details` & `usage/readers`. */
export function primaryConfigDirFor(
  harnessId: HarnessId,
  env: Env,
  home: string,
  platform: Platform,
  chosen: string | null = null,
): string {
  const p = pathApi(platform)
  const readEnv = (name: string): string | undefined => getEnv(env, name, platform)?.trim()
  switch (harnessId) {
    case 'codex':
      return chosen ? p.resolve(home, chosen) : codexHome(env, home, platform)
    case 'pi':
      return piAgentDir(env, home, platform, chosen)
    case 'zcode': {
      if (chosen) {
        const resolved = p.resolve(home, chosen)
        return p.basename(resolved) === '.zcode' ? p.dirname(resolved) : resolved
      }
      return zcodeDataBaseDir(env, home, platform)
    }
    case 'antigravity': {
      if (chosen) return p.resolve(home, chosen)
      const custom = readEnv('ANTIGRAVITY_GEMINI_DIR')
      return custom ? p.resolve(home, custom) : p.join(home, '.gemini')
    }
    case 'opencode': {
      if (chosen) return p.resolve(home, chosen)
      const xdg = readEnv('XDG_DATA_HOME')
      return p.join(xdg ? p.resolve(home, xdg) : p.join(home, '.local', 'share'), 'opencode')
    }
    case 'cline': {
      if (chosen) return p.resolve(home, chosen)
      const dir = readEnv('CLINE_DIR')
      return dir ? p.resolve(home, dir) : p.join(home, '.cline')
    }
    case 'cursor': {
      if (chosen) return p.resolve(home, chosen)
      const moved = readEnv('CURSOR_CONFIG_DIR')
      if (moved) return p.resolve(home, moved)
      const xdg = platform === 'darwin' || platform === 'win32' ? null : readEnv('XDG_CONFIG_HOME')
      return xdg ? p.join(p.resolve(home, xdg), 'cursor') : p.join(home, '.cursor')
    }
    default: {
      const folder = configLocations(harnessId, readEnv, home, platform, chosen).find(
        (item) => item.id === 'folder',
      )?.candidates[0]
      return folder ?? p.join(home, `.${harnessId}`)
    }
  }
}

/** Discovers sibling isolated config directories for multi-profile harnesses beyond Claude/Codex. */
function discoverSiblingHomes(
  primaryDir: string,
  home: string,
  platform: Platform,
  prefixes: readonly string[],
  hasData: (dir: string, p: path.PlatformPath) => boolean,
): string[] {
  const p = pathApi(platform)
  const out: string[] = []
  const seen = new Set<string>([canonicalKeySync(primaryDir, home, platform)])
  const roots = new Set<string>([home, p.dirname(primaryDir)])

  const tryAdd = (dir: string): void => {
    const key = canonicalKeySync(dir, home, platform)
    if (seen.has(key) || !hasData(dir, p)) return
    seen.add(key)
    out.push(dir)
  }

  for (const root of roots) {
    if (!root) continue
    let entries
    try {
      entries = readdirSync(root, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of [...entries].sort((a, b) => a.name.localeCompare(b.name))) {
      const normalized = entry.name.replace(/^\.+/, '').toLowerCase()
      if (!prefixes.some((prefix) => normalized.startsWith(prefix))) continue
      const dir = p.join(root, entry.name)
      if (!isDirSync(dir)) continue
      if (hasData(dir, p)) {
        tryAdd(dir)
        continue
      }
      // Look one level deeper for profile container folders (e.g. ~/.zcode-profiles/work).
      let children
      try {
        children = readdirSync(dir, { withFileTypes: true })
      } catch {
        continue
      }
      for (const child of [...children].sort((a, b) => a.name.localeCompare(b.name))) {
        const sub = p.join(dir, child.name)
        if (isDirSync(sub)) tryAdd(sub)
      }
    }
  }
  return out
}

function hasZCodeData(dir: string, p: path.PlatformPath): boolean {
  const base = p.basename(dir) === '.zcode' ? dir : p.join(dir, '.zcode')
  return (
    isFileSync(p.join(base, 'cli', 'db', 'db.sqlite')) ||
    isFileSync(p.join(base, 'v2', 'acp-lazy-sessions.json'))
  )
}

function hasCodeBuddyData(dir: string, p: path.PlatformPath): boolean {
  return isDirSync(p.join(dir, 'projects'))
}

function hasDeepSeekData(dir: string, p: path.PlatformPath): boolean {
  return isDirSync(p.join(dir, 'sessions'))
}

/** Suggests a clean human-readable agent name derived from an isolated config directory path. */
export function suggestAgentNameForConfigDir(
  harnessId: HarnessId,
  configDir: string,
  platform: Platform,
): string {
  const p = pathApi(platform)
  let leaf = p.basename(configDir)
  if (leaf === '.claude' || leaf === '.zcode' || leaf === '.gemini' || leaf === '.codex') {
    leaf = p.basename(p.dirname(configDir)) || leaf
  }
  const stripped = leaf
    .replace(/^\.+/, '')
    .replace(/^(?:claude-code|claude|codex|zcode|codebuddy|dsh|deepseek|antigravity)[-_]+/i, '')
    .replace(/[-_]+/g, ' ')
    .trim()
  const label = stripped || leaf.replace(/^\.+/, '') || harnessId
  return label.slice(0, AGENT_NAME_CHARS)
}

/**
 * Resolves all config-directory targets to scan for a given `harnessId` (registered default +
 * registered added agents + auto-discovered isolated directories on disk), annotating which
 * directories are already registered in Kettu vs unregistered isolated profiles.
 */
export async function discoverConfigTargetsForHarness(input: {
  harnessId: HarnessId
  env: Env
  home: string
  platform: Platform
  settings: Pick<HostSettings, 'agents' | 'addedAgents'>
  /** Optional explicit extra config directory (e.g. caller-supplied preview/import lookup). */
  extraConfigDirs?: readonly string[]
  includeUnregistered?: boolean
}): Promise<DiscoveredConfigTarget[]> {
  const { harnessId, env, home, platform, settings } = input
  const includeUnregistered = input.includeUnregistered ?? true
  const p = pathApi(platform)

  const defaultOverride = settings.agents[harnessId]?.configDir ?? null
  const primaryDir = primaryConfigDirFor(harnessId, env, home, platform, defaultOverride)
  const primaryKey = await canonicalizeConfigDir(primaryDir, home, platform)

  // Map canonicalConfigDir -> registered AgentId (default agent first, then addedAgents in order).
  const registeredByKey = new Map<string, { agentId: AgentId; dir: string; isDefault: boolean }>()
  registeredByKey.set(primaryKey, { agentId: harnessId, dir: primaryDir, isDefault: true })

  const addedForHarness: AddedAgent[] = settings.addedAgents.filter(
    (item) => harnessOf(item.id) === harnessId,
  )
  for (const added of addedForHarness) {
    const dir = primaryConfigDirFor(harnessId, env, home, platform, added.configDir)
    const key = await canonicalizeConfigDir(dir, home, platform)
    if (!registeredByKey.has(key)) {
      registeredByKey.set(key, { agentId: added.id, dir, isDefault: false })
    }
  }

  const targets: DiscoveredConfigTarget[] = []
  const seenKeys = new Set<string>()
  const addTarget = async (rawDir: string, forcedDefault = false): Promise<void> => {
    const dir =
      harnessId === 'zcode' && p.basename(rawDir) === '.zcode' ? p.dirname(rawDir) : rawDir
    const key = await canonicalizeConfigDir(dir, home, platform)
    if (seenKeys.has(key)) return
    seenKeys.add(key)
    const matched = registeredByKey.get(key)
    const isDefault = forcedDefault || matched?.isDefault === true || key === primaryKey
    const unregistered = !matched
    if (unregistered && !includeUnregistered) return
    // Can register isolated config dirs for multi-agent harnesses when the folder exists on disk.
    const canRegister =
      unregistered && !isDefault && MULTI_AGENT_HARNESSES.includes(harnessId) && isDirSync(dir)
    targets.push({
      harnessId,
      configDir: matched?.dir ?? dir,
      canonicalConfigDir: key,
      isDefault,
      agentId: matched?.agentId ?? null,
      unregistered,
      canRegister,
      suggestedName: suggestAgentNameForConfigDir(harnessId, dir, platform),
    })
  }

  // 1. Registered default + added agents first.
  await addTarget(primaryDir, true)
  for (const added of addedForHarness) {
    await addTarget(primaryConfigDirFor(harnessId, env, home, platform, added.configDir), false)
  }

  // 2. Explicit extra config dirs (e.g. from caller).
  for (const extra of input.extraConfigDirs ?? []) {
    if (extra.trim()) await addTarget(extra.trim(), false)
  }

  // 3. Auto-discovered isolated multi-profile directories on disk.
  if (includeUnregistered) {
    if (harnessId === 'claude-code') {
      const extras = discoverExtraClaudeHomes(primaryDir, env, home, platform)
      for (const dir of extras) await addTarget(dir, false)
    } else if (harnessId === 'codex') {
      const extras = discoverExtraCodexHomes(primaryDir, home, platform)
      for (const dir of extras) await addTarget(dir, false)
    } else if (harnessId === 'zcode') {
      const extras = discoverSiblingHomes(primaryDir, home, platform, ['zcode'], hasZCodeData)
      for (const dir of extras) await addTarget(dir, false)
    } else if (harnessId === 'codebuddy') {
      const extras = discoverSiblingHomes(
        primaryDir,
        home,
        platform,
        ['codebuddy'],
        hasCodeBuddyData,
      )
      for (const dir of extras) await addTarget(dir, false)
    } else if (harnessId === 'deepseek') {
      const extras = discoverSiblingHomes(
        primaryDir,
        home,
        platform,
        ['dsh', 'deepseek'],
        hasDeepSeekData,
      )
      for (const dir of extras) await addTarget(dir, false)
    }
  }

  return targets
}
