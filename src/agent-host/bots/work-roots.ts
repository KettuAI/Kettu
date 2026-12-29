// Pure helpers for resolving a Bot's local readable/writable filesystem roots and summarizing
// standing local directory access for `handoff_to_bot` workspace sessions.

import { existsSync, readdirSync, realpathSync, statSync } from 'node:fs'
import { realpath } from 'node:fs/promises'
import path from 'node:path'
import type { Project } from '@shared/agent-host'
import { grantLevelRank } from '@shared/bot-grants'
import { isBotPlaceGrant, type Bot, type BotGrantLevel, type BotTemporaryGrant } from '@shared/bots'
import type { Platform } from '@shared/platform'
import { canonicalizePath, pathKey, samePath } from '../paths'

const MAX_GIT_ANCESTOR_DEPTH = 32
const SKIPPED_SUBDIRS: ReadonlySet<string> = new Set(['.git', 'node_modules'])

/** Expands local root paths with their resolved realpaths so symlinked grants match cleanly. */
export function expandLocalRootPaths(rawPaths: Iterable<string>): string[] {
  const out = new Set<string>()
  for (const raw of rawPaths) {
    const trimmed = raw.trim()
    if (!trimmed) continue
    out.add(trimmed)
    try {
      const resolved = realpathSync(trimmed)
      if (resolved) out.add(resolved)
    } catch {
      // Keep the configured path even if the folder is temporarily unavailable.
    }
  }
  return [...out]
}

/**
 * Whether `dirPath` is a Git repository root, lives inside a Git repository, or is a multi-repo
 * workspace containing immediate child Git repositories. Returns `true` for any directory that
 * should stay isolated via Git worktrees rather than receiving direct workspace writes.
 */
export function isGitDirectoryRoot(dirPath: string): boolean {
  const trimmed = dirPath.trim()
  if (!trimmed) return false
  let resolved: string
  try {
    resolved = realpathSync(trimmed)
    if (!statSync(resolved).isDirectory()) return false
  } catch {
    return false
  }

  let current = resolved
  for (let depth = 0; depth < MAX_GIT_ANCESTOR_DEPTH; depth++) {
    if (existsSync(path.join(current, '.git'))) return true
    const parent = path.dirname(current)
    if (parent === current) break
    current = parent
  }

  try {
    const entries = readdirSync(resolved, { withFileTypes: true })
    for (const entry of entries) {
      if (!entry.isDirectory() || SKIPPED_SUBDIRS.has(entry.name)) continue
      if (existsSync(path.join(resolved, entry.name, '.git'))) return true
    }
  } catch {
    // Unreadable directory: treat conservatively as non-multi-repo unless an ancestor matched.
  }
  return false
}

/**
 * Whether `dirPath` currently exists on disk as a directory outside any Git repository (neither
 * a Git repo itself, inside one, nor a multi-repo workspace holding child Git repos). Missing or
 * unmounted paths return `false` so write access fails closed.
 */
export function isWritableNonGitDirectory(dirPath: string): boolean {
  const trimmed = dirPath.trim()
  if (!trimmed) return false
  try {
    const resolved = realpathSync(trimmed)
    if (!statSync(resolved).isDirectory()) return false
  } catch {
    return false
  }
  return !isGitDirectoryRoot(trimmed)
}

function activeProjectFolders(project: Project): string[] {
  const roots = [project.path]
  const missing = new Set(project.missingFolders ?? [])
  for (const folder of project.folders ?? []) {
    if (!missing.has(folder)) roots.push(folder)
  }
  return roots
}

function collectProjectRoots(
  rawPath: string,
  localProjects: readonly Project[],
  platform: Platform,
): string[] {
  const matched = localProjects.find((project) => samePath(project.path, rawPath, platform))
  return matched ? activeProjectFolders(matched) : [rawPath]
}

/**
 * Folders on this computer a Bot session may read outside its own folder: every granted local
 * project (including multi-folder project directories) and extra folder, plus session-scoped
 * temporary grants.
 */
export function computeBotReadRoots(params: {
  bot: Bot
  projects: readonly Project[]
  temporaryGrants: readonly BotTemporaryGrant[]
  platform: Platform
}): string[] {
  const { bot, projects, temporaryGrants, platform } = params
  const localProjects = projects.filter((p) => !p.missing)
  const roots: string[] = []
  for (const grant of bot.grants) {
    if (!isBotPlaceGrant(grant) || grant.hostId !== null) continue
    if (grant.kind === 'computer') {
      for (const project of localProjects) roots.push(...activeProjectFolders(project))
    } else if (grant.kind === 'project') {
      roots.push(...collectProjectRoots(grant.path, localProjects, platform))
    } else {
      roots.push(grant.path)
    }
  }
  for (const once of temporaryGrants) {
    if (once.hostId !== null) continue
    if (once.projectMode === 'all_projects') {
      for (const project of localProjects) roots.push(...activeProjectFolders(project))
    } else {
      for (const projectPath of once.projectPaths) {
        roots.push(...collectProjectRoots(projectPath, localProjects, platform))
      }
    }
    if (once.folderPaths?.length) roots.push(...once.folderPaths)
  }
  return expandLocalRootPaths(roots)
}

/**
 * Local directories granted write/commands/full access to this Bot where workspace sessions may
 * write directly:
 * - All local `folder` grants (and temporary `folderPaths`) at level >= `write`.
 * - Existing non-Git local projects covered by `project`, `computer`, or temporary grants at
 *   level >= `write`. Registered Git projects (single-repo, monorepo subdirectories, and
 *   multi-repo workspaces) remain excluded so code edits still route through isolated worktrees.
 */
export function computeBotWriteRoots(params: {
  bot: Bot
  projects: readonly Project[]
  temporaryGrants: readonly BotTemporaryGrant[]
  platform: Platform
}): string[] {
  const { bot, projects, temporaryGrants, platform } = params
  const localProjects = projects.filter((p) => !p.missing)
  const roots: string[] = []
  const pushNonGit = (dirPath: string): void => {
    if (isWritableNonGitDirectory(dirPath)) roots.push(dirPath)
  }
  for (const grant of bot.grants) {
    if (!isBotPlaceGrant(grant) || grant.hostId !== null) continue
    if (grantLevelRank(grant.level) < grantLevelRank('write')) continue
    if (grant.kind === 'folder') {
      roots.push(grant.path)
    } else if (grant.kind === 'project') {
      for (const dir of collectProjectRoots(grant.path, localProjects, platform)) {
        pushNonGit(dir)
      }
    } else if (grant.kind === 'computer') {
      for (const project of localProjects) {
        for (const dir of activeProjectFolders(project)) {
          pushNonGit(dir)
        }
      }
    }
  }
  for (const once of temporaryGrants) {
    if (once.hostId !== null) continue
    if (grantLevelRank(once.level ?? 'read') < grantLevelRank('write')) continue
    if (once.folderPaths?.length) roots.push(...once.folderPaths)
    if (once.projectMode === 'all_projects') {
      for (const project of localProjects) {
        for (const dir of activeProjectFolders(project)) {
          pushNonGit(dir)
        }
      }
    } else {
      for (const projectPath of once.projectPaths) {
        for (const dir of collectProjectRoots(projectPath, localProjects, platform)) {
          pushNonGit(dir)
        }
      }
    }
  }
  return expandLocalRootPaths(roots)
}

/**
 * Whether `canonical` matches any local project, multi-folder project root, or extra folder
 * granted to `bot` (standing or session-scoped temporary grants) on this host.
 */
export async function isCanonicalGrantedReadRoot(params: {
  bot: Bot
  projects: readonly Project[]
  temporaryGrants: readonly BotTemporaryGrant[]
  canonical: string
  platform: Platform
}): Promise<boolean> {
  const { bot, projects, temporaryGrants, canonical, platform } = params
  const localProjects = projects.filter((project) => !project.missing)
  const candidates = new Set<string>()
  const addProjectRoots = (project: Project): void => {
    for (const root of activeProjectFolders(project)) candidates.add(root)
  }
  const addMatchingProjectFolders = (rawPath: string): void => {
    const matched = localProjects.find((project) => samePath(project.path, rawPath, platform))
    if (matched) addProjectRoots(matched)
  }
  for (const grant of bot.grants) {
    if (!isBotPlaceGrant(grant) || grant.hostId !== null) continue
    if (grant.kind === 'computer') {
      for (const project of localProjects) addProjectRoots(project)
    } else {
      candidates.add(grant.path)
      if (grant.kind === 'project') addMatchingProjectFolders(grant.path)
    }
  }
  for (const once of temporaryGrants) {
    if (once.hostId !== null) continue
    if (once.projectMode === 'all_projects') {
      for (const project of localProjects) addProjectRoots(project)
    } else {
      for (const projectPath of once.projectPaths) {
        candidates.add(projectPath)
        addMatchingProjectFolders(projectPath)
      }
    }
    for (const folderPath of once.folderPaths ?? []) candidates.add(folderPath)
  }
  for (const raw of candidates) {
    const trimmed = raw.trim()
    if (!trimmed) continue
    const resolved = await canonicalizePath(trimmed, platform, realpath).catch(() => null)
    if (resolved !== null && samePath(canonical, resolved, platform)) return true
  }
  return false
}

export interface HandoffWorkspaceAccessSummary {
  workspaceDir: string
  writableDirs: string[]
  gitProjectDirs: string[]
  readOnlyDirs: string[]
}

const MAX_PROMPT_DIRS = 12

function dedupeConfiguredPaths(paths: Iterable<string>, platform: Platform): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const raw of paths) {
    const trimmed = raw.trim()
    if (!trimmed) continue
    const key = pathKey(trimmed, platform)
    if (seen.has(key)) continue
    seen.add(key)
    out.push(trimmed)
    if (out.length >= MAX_PROMPT_DIRS) break
  }
  return out
}

/**
 * Summarizes a Bot's standing local directory grants for a `handoff_to_bot` workspace session,
 * capped by the handoff's resolved execution `level` so read-only handoffs never advertise write
 * targets.
 */
export function computeBotHandoffWorkspaceAccess(params: {
  bot: Bot
  workspaceDir: string
  projects: readonly Project[]
  level: BotGrantLevel
  platform: Platform
}): HandoffWorkspaceAccessSummary {
  const { bot, workspaceDir, projects, level, platform } = params
  const localProjects = projects.filter((p) => !p.missing)
  const canWrite = grantLevelRank(level) >= grantLevelRank('write')
  const writable: string[] = []
  const gitProjects: string[] = []
  const readOnly: string[] = []

  const classifyProject = (dirPath: string, grantLevel: BotGrantLevel): void => {
    const effectiveWritable = canWrite && grantLevelRank(grantLevel) >= grantLevelRank('write')
    if (!effectiveWritable) {
      readOnly.push(dirPath)
      return
    }
    if (isWritableNonGitDirectory(dirPath)) {
      writable.push(dirPath)
    } else {
      gitProjects.push(dirPath)
    }
  }

  for (const grant of bot.grants) {
    if (!isBotPlaceGrant(grant) || grant.hostId !== null) continue
    if (grant.kind === 'folder') {
      if (canWrite && grantLevelRank(grant.level) >= grantLevelRank('write')) {
        writable.push(grant.path)
      } else {
        readOnly.push(grant.path)
      }
    } else if (grant.kind === 'project') {
      for (const dir of collectProjectRoots(grant.path, localProjects, platform)) {
        classifyProject(dir, grant.level)
      }
    } else if (grant.kind === 'computer') {
      for (const project of localProjects) {
        for (const dir of activeProjectFolders(project)) {
          classifyProject(dir, grant.level)
        }
      }
    }
  }

  const writableDirs = dedupeConfiguredPaths(writable, platform)
  const writableKeys = new Set(writableDirs.map((dir) => pathKey(dir, platform)))
  const gitProjectDirs = dedupeConfiguredPaths(
    gitProjects.filter((dir) => !writableKeys.has(pathKey(dir, platform))),
    platform,
  )
  const usedKeys = new Set([
    ...writableKeys,
    ...gitProjectDirs.map((dir) => pathKey(dir, platform)),
  ])
  const readOnlyDirs = dedupeConfiguredPaths(
    readOnly.filter((dir) => !usedKeys.has(pathKey(dir, platform))),
    platform,
  )

  return { workspaceDir, writableDirs, gitProjectDirs, readOnlyDirs }
}
