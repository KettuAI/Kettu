// Optional shared `~/.gemini/config` directory link management for isolated Antigravity agents.
//
// By default every added Antigravity agent has its own isolated `<configDir>/.gemini/config/`.
// When a user explicitly enables `sharedConfig`, `<configDir>/.gemini/config` is linked to
// `<home>/.gemini/config` (symlink on POSIX, directory junction on Windows so no elevation is
// required) while `<configDir>/.gemini/antigravity-cli/` keeps sign-in tokens and sessions
// completely isolated. Always detach before trashing an added agent folder.

import { lstat, mkdir, readdir, realpath, rename, rm, symlink, unlink } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { Platform } from './platform'

const IGNORABLE_CONFIG_ENTRIES = new Set(['.migrated', '.DS_Store', 'Thumbs.db'])

function pathMod(platform: Platform): path.PlatformPath {
  return platform === 'win32' ? path.win32 : path.posix
}

function sameResolvedPath(a: string, b: string, platform: Platform): boolean {
  return platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b
}

async function resolveSafe(target: string): Promise<string> {
  return await realpath(target).catch(() => path.resolve(target))
}

/** Source shared configuration directory (`<home>/.gemini/config`). */
export function defaultAgyConfigDir(
  homeDir = os.homedir(),
  platform: Platform = process.platform as Platform,
): string {
  return pathMod(platform).join(homeDir, '.gemini', 'config')
}

/** Target configuration directory inside an added Antigravity agent folder (`<folder>/.gemini/config`). */
export function agentAgyConfigDir(
  agentFolder: string,
  platform: Platform = process.platform as Platform,
): string {
  return pathMod(platform).join(agentFolder, '.gemini', 'config')
}

/** Returns true when `dir` only contains empty boilerplate created by `agy` on first launch. */
async function isTrivialConfigDir(dir: string, platform: Platform): Promise<boolean> {
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => [])
  for (const entry of entries) {
    if (IGNORABLE_CONFIG_ENTRIES.has(entry.name)) continue
    if (entry.name === 'projects' && entry.isDirectory()) {
      const children = await readdir(pathMod(platform).join(dir, entry.name)).catch(() => [])
      if (children.length === 0) continue
    }
    return false
  }
  return true
}

/**
 * Idempotently links `<agentFolder>/.gemini/config` to `<homeDir>/.gemini/config`.
 * If an existing non-trivial isolated config directory is present, it is preserved as a timestamped
 * backup alongside `.gemini/` before creating the link.
 */
export async function ensureSharedAgyConfig(
  agentFolder: string,
  options: { homeDir?: string; platform?: Platform } = {},
): Promise<{ backupPath: string | null }> {
  const platform = options.platform ?? (process.platform as Platform)
  const homeDir = options.homeDir ?? os.homedir()
  const source = defaultAgyConfigDir(homeDir, platform)
  const target = agentAgyConfigDir(agentFolder, platform)
  const p = pathMod(platform)

  const resolvedAgent = await resolveSafe(agentFolder)
  const resolvedHome = await resolveSafe(homeDir)
  if (sameResolvedPath(resolvedAgent, resolvedHome, platform)) {
    return { backupPath: null }
  }

  await mkdir(source, { recursive: true, mode: 0o700 })
  await mkdir(p.dirname(target), { recursive: true, mode: 0o700 })

  const resolvedSource = await resolveSafe(source)
  const existing = await lstat(target).catch(() => null)
  let backupPath: string | null = null

  if (existing) {
    if (existing.isSymbolicLink()) {
      const resolvedTarget = await resolveSafe(target)
      if (sameResolvedPath(resolvedTarget, resolvedSource, platform)) {
        return { backupPath: null }
      }
      await unlink(target)
    } else if (existing.isDirectory()) {
      if (await isTrivialConfigDir(target, platform)) {
        await rm(target, { recursive: true, force: true })
      } else {
        backupPath = p.join(p.dirname(target), `config.isolated-backup-${Date.now()}`)
        await rename(target, backupPath)
      }
    } else {
      backupPath = p.join(p.dirname(target), `config.isolated-backup-${Date.now()}`)
      await rename(target, backupPath)
    }
  }

  // Directory junctions on Windows work without Developer Mode or administrator privileges.
  const linkType = platform === 'win32' ? 'junction' : 'dir'
  await symlink(resolvedSource, target, linkType)
  return { backupPath }
}

/**
 * Safely detaches `<agentFolder>/.gemini/config` when it is a symlink or junction so removing the
 * agent folder or disabling shared mode never deletes or mutates `~/.gemini/config`.
 */
export async function detachSharedAgyConfig(
  agentFolder: string,
  options: { recreateEmptyDir?: boolean; platform?: Platform } = {},
): Promise<boolean> {
  const platform = options.platform ?? (process.platform as Platform)
  const target = agentAgyConfigDir(agentFolder, platform)
  const existing = await lstat(target).catch(() => null)
  let detached = false
  if (existing?.isSymbolicLink()) {
    await unlink(target)
    detached = true
  }
  if (options.recreateEmptyDir) {
    await mkdir(target, { recursive: true, mode: 0o700 })
  }
  return detached
}

/** Returns true if `<agentFolder>/.gemini/config` is currently linked to `<homeDir>/.gemini/config`. */
export async function isSharedAgyConfigLinked(
  agentFolder: string,
  options: { homeDir?: string; platform?: Platform } = {},
): Promise<boolean> {
  const platform = options.platform ?? (process.platform as Platform)
  const homeDir = options.homeDir ?? os.homedir()
  const source = defaultAgyConfigDir(homeDir, platform)
  const target = agentAgyConfigDir(agentFolder, platform)
  const existing = await lstat(target).catch(() => null)
  if (!existing?.isSymbolicLink()) return false
  const [resolvedSource, resolvedTarget] = await Promise.all([
    resolveSafe(source),
    resolveSafe(target),
  ])
  return sameResolvedPath(resolvedSource, resolvedTarget, platform)
}
