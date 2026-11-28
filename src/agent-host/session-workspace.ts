// Pure helpers for resolving a session's authorized workspace folders and formatting
// first-turn multi-directory workspace context for agents.

import type { Platform } from '@shared/platform'
import { folderName, isInside, pathKey, samePath } from './paths'
import type { SessionRecord } from './storage'

/** Resolved directories for one session: primary cwd, all authorized folders, and roots outside cwd. */
export interface SessionWorkspace {
  cwd: string
  folders: string[]
  /** Authorized folders that are neither `cwd` itself nor nested inside `cwd`. */
  extraRoots: string[]
}

export interface ResolveSessionWorkspaceInput {
  cwd: string
  folders?: readonly string[] | null
  worktreePath?: string | null
  platform?: Platform
}

/**
 * Computes a session's effective `{ cwd, folders, extraRoots }`.
 *
 * Single-repository worktree sessions remain strictly isolated to `worktreePath` so shared
 * checkouts are never granted automatically to an isolated worktree session.
 */
export function resolveSessionWorkspace({
  cwd,
  folders,
  worktreePath,
  platform = process.platform as Platform,
}: ResolveSessionWorkspaceInput): SessionWorkspace {
  if (worktreePath !== undefined && worktreePath !== null) {
    if (worktreePath === '') return { cwd: '', folders: [], extraRoots: [] }
    return { cwd: worktreePath, folders: [worktreePath], extraRoots: [] }
  }

  const resolvedFolders: string[] = []
  const seen = new Set<string>()
  const add = (folder: string): void => {
    if (folder === '') return
    const key = pathKey(folder, platform)
    if (seen.has(key)) return
    seen.add(key)
    resolvedFolders.push(folder)
  }

  add(cwd)
  for (const folder of folders ?? []) add(folder)

  const extraRoots = resolvedFolders.filter(
    (folder) => !samePath(folder, cwd, platform) && !isInside(folder, cwd, platform),
  )

  return { cwd, folders: resolvedFolders, extraRoots }
}

/** Resolves the workspace for a persisted or live session record. */
export function sessionWorkspace(
  record: Pick<SessionRecord, 'projectPath' | 'folders' | 'worktree'>,
  platform: Platform = process.platform as Platform,
): SessionWorkspace {
  return resolveSessionWorkspace({
    cwd: record.projectPath,
    folders: record.folders,
    ...(record.worktree ? { worktreePath: record.worktree.path } : {}),
    platform,
  })
}

export interface WorkspacePromptInput {
  cwd: string
  folders: readonly string[]
  extraRoots: readonly string[]
  /** False when the current harness does not accept `additionalDirectories` for `extraRoots`. */
  supportsAdditionalDirectories: boolean
  platform?: Platform
}

/**
 * Formats a concise multi-directory workspace notice injected once at session start.
 * Returns null for single-directory sessions so single-repository prompts stay untouched.
 */
export function workspacePromptBlock({
  cwd,
  folders,
  extraRoots,
  supportsAdditionalDirectories,
  platform = process.platform as Platform,
}: WorkspacePromptInput): string | null {
  if (folders.length <= 1) return null

  const extraKeys = new Set(extraRoots.map((folder) => pathKey(folder, platform)))
  const lines: string[] = [
    'This session belongs to a multi-directory project. You do not need to cd unless a command requires it.',
    `- ${folderName(cwd, platform)} (primary cwd): ${cwd}`,
  ]

  for (const folder of folders) {
    if (samePath(folder, cwd, platform)) continue
    const label = extraKeys.has(pathKey(folder, platform))
      ? 'additional directory'
      : 'project subdirectory'
    lines.push(`- ${folderName(folder, platform)} (${label}): ${folder}`)
  }

  if (extraRoots.length > 0 && !supportsAdditionalDirectories) {
    lines.push(
      'Note: this agent does not support additionalDirectories, so its sandbox may only allow accessing the primary cwd above.',
    )
  }

  return `<kettu-workspace>\n${lines.join('\n')}\n</kettu-workspace>`
}
