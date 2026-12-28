// Folders and worktrees a session works in, and whether a frozen prompt still fits them.

import { harnessOf } from '@shared/agents'
import {
  MAX_STEP_ALLOWED_PATHS,
  STEP_ALLOWED_PATH_CHARS,
  normalizeStepAllowedPath,
} from '@shared/workflow'
import type { Platform } from '@shared/platform'
import { isBotWorkRulesContext, isLegacyBotWorkRoleContext } from '../bots/delivery'
import type { SessionOptions } from '../connection'
import { invalidParams } from '../errors'
import { isDirectory, isInside, mappedDrivePath, pathKey, verifiedDriveCwd } from '../paths'
import type { PromptPrefixPayload, SessionRecord, WorktreeRecord } from '../storage'
import type { SessionManagerDeps } from './deps'

/**
 * The folder a session works in: its worktree's when it has one, else its project's. A worktree
 * that was removed or did not read is never swapped for the project's folder.
 */
export function workDir(record: Pick<SessionRecord, 'projectPath' | 'worktree'>): string {
  return record.worktree ? (record.worktree.cwd ?? record.worktree.path) : record.projectPath
}

type DriveHost = Pick<SessionManagerDeps, 'platform' | 'projects'>

/** Keep the spelling of this session even if the same share is later opened on another drive. */
export function sessionDrive(
  { platform, projects }: DriveHost,
  projectPath: string,
  requested: string | null | undefined,
  parent?: SessionRecord,
): Pick<SessionRecord, 'drivePath'> {
  if (platform !== 'win32' || !projectPath.startsWith('\\\\')) return {}
  const drivePath =
    mappedDrivePath(requested, projectPath, platform) ??
    parent?.drivePath ??
    projects.findPrimary(projectPath)?.drivePath
  return drivePath ? { drivePath } : {}
}

/** Claude Code skips project instructions on UNC paths. Only change its launch directory. */
export function claudeDriveCwd(
  { platform, projects }: DriveHost,
  record: SessionRecord,
): Pick<SessionOptions, 'resolveClaudeCwd'> {
  if (!record.drivePath || record.worktree || harnessOf(record.agentId) !== 'claude-code') return {}
  const drive = mappedDrivePath(record.drivePath, record.projectPath, platform)
  if (!drive) return {}
  return {
    resolveClaudeCwd: (cwd) =>
      verifiedDriveCwd(drive, cwd, (path) => projects.resolveDirectory(path)),
  }
}

export function validateStepAllowedPaths(
  paths: readonly string[] | undefined,
): string[] | undefined {
  if (paths === undefined) return undefined
  if (!Array.isArray(paths)) {
    throw invalidParams('allowedPaths must be a list of relative file or directory paths')
  }
  if (paths.length > MAX_STEP_ALLOWED_PATHS) {
    throw invalidParams(`allowedPaths may have at most ${MAX_STEP_ALLOWED_PATHS} entries`)
  }
  const out: string[] = []
  paths.forEach((item, index) => {
    const clean = normalizeStepAllowedPath(item)
    if (clean === null) {
      throw invalidParams(
        `allowedPaths[${index}] must be a relative path without .. or absolute roots, up to ${STEP_ALLOWED_PATH_CHARS} characters`,
      )
    }
    if (!out.includes(clean)) out.push(clean)
  })
  return out.length > 0 ? out : undefined
}

/**
 * Whether `canonical` is allowed by a session record's worktree whitelist:
 * - Single-repo worktrees and agent worktrees allow exact path matches;
 * - Multi-repo task folders allow the container root, `cwd`, each linked repository root,
 *   and paths nested inside the container or any linked repository root.
 */
export function isWorktreeFolderAllowed(
  record: Pick<SessionRecord, 'worktree' | 'agentWorktree'>,
  canonical: string,
  platform: Platform,
): boolean {
  const key = pathKey(canonical, platform)
  const { worktree, agentWorktree } = record
  if (agentWorktree?.path && pathKey(agentWorktree.path, platform) === key) return true
  if (!worktree || worktree.path === '') return false
  if (pathKey(worktree.path, platform) === key) return true
  if (worktree.cwd && pathKey(worktree.cwd, platform) === key) return true
  if (worktree.removed === undefined && worktree.repositories && worktree.repositories.length > 0) {
    if (isInside(canonical, worktree.path, platform)) return true
    for (const repo of worktree.repositories) {
      if (pathKey(repo.path, platform) === key || isInside(canonical, repo.path, platform)) {
        return true
      }
    }
  }
  return false
}

export const WORKTREE_COMMIT_OID_RE = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/

export function cloneWorktreeRecord(worktree: WorktreeRecord): WorktreeRecord {
  return {
    ...worktree,
    ...(worktree.repositories
      ? { repositories: worktree.repositories.map((entry) => ({ ...entry })) }
      : {}),
    ...(worktree.agentCopies
      ? { agentCopies: worktree.agentCopies.map((copy) => ({ ...copy })) }
      : {}),
  }
}

export function hasActiveWorktree(worktree: WorktreeRecord | undefined): boolean {
  return Boolean(worktree && worktree.path !== '' && worktree.removed === undefined)
}

export function isExternalWorktreeRecord(
  record: Pick<SessionRecord, 'externalWorktree' | 'worktree'>,
): boolean {
  return record.externalWorktree === true || record.worktree?.externalWorktree === true
}

/**
 * Extracts a trailing `<kettu-bot-work>`, `<kettu-bot-work-rules>`, or `<kettu-bot-context>` block
 * appended by `kettuAhead()` at the end of a frozen `systemPromptAppend` string. Inspecting only a
 * trailing top-level block avoids false positives when `<kettu-memory>` or `<kettu-role>` mentions
 * those tag names in text.
 */
function trailingBotBlockOf(append: string | null | undefined): string | null {
  if (!append) return null
  const trimmed = append.trimEnd()
  for (const tag of ['kettu-bot-work', 'kettu-bot-work-rules', 'kettu-bot-context'] as const) {
    const closeTag = `</${tag}>`
    if (!trimmed.endsWith(closeTag)) continue
    const openTag = `<${tag}>`
    const openIdx = trimmed.lastIndexOf(openTag)
    if (openIdx < 0) continue
    if (openIdx === 0 || trimmed.slice(Math.max(0, openIdx - 2), openIdx) === '\n\n') {
      return trimmed.slice(openIdx)
    }
  }
  return null
}

/**
 * Whether a single frozen Bot context string is compatible with `record`'s current origin, Bot
 * ownership, and active worktree state.
 */
function isFrozenBotContextCompatible(record: SessionRecord, botContext: string | null): boolean {
  if (botContext === null || botContext === '') return true
  if (!record.bot?.botId) return false
  const trimmed = botContext.trimStart()
  if (record.origin === 'bot_main') {
    return !trimmed.startsWith('<kettu-bot-work>') && !trimmed.startsWith('<kettu-bot-work-rules>')
  }
  if (record.origin === 'bot_work') {
    if (trimmed.startsWith('<kettu-bot-context>')) return false
    if (isLegacyBotWorkRoleContext(botContext)) return false
    if (!hasActiveWorktree(record.worktree)) {
      return isBotWorkRulesContext(botContext)
    }
    return !trimmed.startsWith('<kettu-bot-work-rules>')
  }
  return false
}

/**
 * Whether a frozen prompt prefix payload is still compatible with `record`'s current execution
 * mode and Bot/worktree state (checking both `botContext` and any trailing Bot block embedded in
 * `systemPromptAppend`).
 */
export function isFrozenPromptPrefixCompatible(
  record: SessionRecord,
  payload: Pick<PromptPrefixPayload, 'botContext' | 'systemPromptAppend'>,
): boolean {
  if (!isFrozenBotContextCompatible(record, payload.botContext)) return false
  const trailing = trailingBotBlockOf(payload.systemPromptAppend)
  if (trailing !== null && !isFrozenBotContextCompatible(record, trailing)) return false
  return true
}

export async function isFolder(value: string): Promise<boolean> {
  if (value === '') return false
  return isDirectory(value)
}

/** The repositories sessions had worktrees of, for housekeeping in them. */
export function worktreeRepositories(records: Iterable<SessionRecord>): string[] {
  const repositories = new Set<string>()
  for (const { worktree, projectPath, externalWorktree } of records) {
    if (!worktree || externalWorktree || worktree.externalWorktree) continue
    const several = worktree.repositories ?? []
    for (const { repo } of several) repositories.add(repo)
    if (several.length === 0) repositories.add(projectPath)
  }
  return [...repositories]
}
