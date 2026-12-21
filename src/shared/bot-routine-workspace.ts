// Pure workspace selection and host-path helpers for Bot-scoped routines across local and remote
// hosts. Bot grants are stored from the Bot's home-host perspective (`grant.hostId === null` means
// the Bot's own host), whereas remote routine and session paths are already host-qualified
// (`kettu-host:<hostId>:<path>`).

import type { Project } from '@shared/agent-host'
import { grantLevelForTarget, maxGrantLevel } from '@shared/bot-grants'
import {
  isBotPathEqualOrInside,
  isBotPlaceGrant,
  normalizeBotProjectPath,
  type BotGrant,
  type BotGrantLevel,
  type BotView,
} from '@shared/bots'
import type { Platform } from '@shared/platform'

const HOST_PREFIX = 'kettu-host:'
const HOST_QUALIFIED = /^kettu-host:([0-9a-f]{32}):([\s\S]*)$/

function hostOfPath(path: string): string | null {
  return path.startsWith(HOST_PREFIX) ? (HOST_QUALIFIED.exec(path)?.[1] ?? null) : null
}

function hostPath(path: string): string {
  return path.startsWith(HOST_PREFIX) ? (HOST_QUALIFIED.exec(path)?.[2] ?? path) : path
}

function onHost(hostId: string | null, path: string): string {
  return hostId === null ? path : `${HOST_PREFIX}${hostId}:${path}`
}

function pathBasename(path: string): string {
  const trimmed = path.replace(/[\\/]+$/, '')
  const i = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'))
  return i < 0 ? trimmed : trimmed.slice(i + 1)
}

/** Whether a Bot grant targets the Bot's home host (`null` means the Bot's own host). */
function isBotHomeGrant(grantHostId: string | null, home: string | null): boolean {
  return (grantHostId === null ? home : grantHostId) === home
}

function findHomeProject(
  projects: readonly Project[],
  home: string | null,
  cleanPath: string,
): Project | undefined {
  return projects.find((p) => hostOfPath(p.path) === home && hostPath(p.path) === cleanPath)
}

function findHomePathGrant(
  grants: readonly BotGrant[],
  home: string | null,
  cleanPath: string,
): Extract<BotGrant, { kind: 'project' | 'folder' }> | undefined {
  return grants.find(
    (grant): grant is Extract<BotGrant, { kind: 'project' | 'folder' }> =>
      (grant.kind === 'project' || grant.kind === 'folder') &&
      isBotHomeGrant(grant.hostId, home) &&
      hostPath(grant.path) === cleanPath,
  )
}

export interface BotRoutineWorkspaceChoice {
  path: string
  name: string
}

/**
 * Authorized projects and folders on the Bot's home host for routine workspace selection.
 * Option paths are bare host-native paths so they align with `botRoutineWorkspaceValue(...)`.
 */
export function botRoutineWorkspaces(
  bot: Pick<BotView, 'grants'>,
  projects: readonly Project[],
  home: string | null,
  currentPath: string | null,
): BotRoutineWorkspaceChoice[] {
  const out: BotRoutineWorkspaceChoice[] = []
  const seen = new Set<string>()
  const add = (rawPath: string, label?: string) => {
    const clean = hostPath(rawPath)
    if (!clean || seen.has(clean)) return
    seen.add(clean)
    out.push({ path: clean, name: label || pathBasename(clean) || clean })
  }
  if (currentPath !== null) {
    const cleanCurrent = hostPath(currentPath)
    const matched = findHomeProject(projects, home, cleanCurrent)
    const matchedGrant = findHomePathGrant(bot.grants, home, cleanCurrent)
    add(cleanCurrent, matched?.name ?? matchedGrant?.name)
  }
  const hasHomeComputerGrant = bot.grants.some(
    (grant) => grant.kind === 'computer' && isBotHomeGrant(grant.hostId, home),
  )
  if (hasHomeComputerGrant) {
    for (const project of projects) {
      if (hostOfPath(project.path) !== home) continue
      add(project.path, project.name)
    }
  }
  for (const grant of bot.grants) {
    if (
      (grant.kind === 'project' || grant.kind === 'folder') &&
      isBotHomeGrant(grant.hostId, home)
    ) {
      const cleanGrant = hostPath(grant.path)
      const matched = findHomeProject(projects, home, cleanGrant)
      add(cleanGrant, grant.name ?? matched?.name)
    }
  }
  return out
}

/** Normalizes a routine's `projectPath` to match bare workspace select option values. */
export function botRoutineWorkspaceValue(projectPath: string | null): string {
  return projectPath === null ? '' : hostPath(projectPath)
}

/** Resolves a display label for a Bot routine's workspace without leaking host prefixes. */
export function botRoutineWorkspaceName(
  projectPath: string,
  projects: readonly Project[],
  home: string | null,
  grants?: readonly BotGrant[],
): string {
  const clean = hostPath(projectPath)
  const matched = findHomeProject(projects, home, clean)
  const matchedGrant = grants ? findHomePathGrant(grants, home, clean) : undefined
  return matched?.name ?? matchedGrant?.name ?? (pathBasename(clean) || clean)
}

/**
 * Resolves the Bot's effective grant ceiling for a Routine target on the Bot's home host:
 * - `projectPath === null` (the Bot's own workspace) returns `'full'`.
 * - A path on a different host than `home` fails closed (`null`).
 * - Otherwise checks home-host project, folder, and computer grants (limiting computer grants to
 *   registered projects and their subdirectories, matching backend enforcement).
 */
export function botRoutineGrantLevel(
  bot: Pick<BotView, 'grants'>,
  projects: readonly Project[],
  home: string | null,
  projectPath: string | null,
  platform: Platform = 'linux',
): BotGrantLevel | null {
  if (projectPath === null) return 'full'
  const targetHost = hostOfPath(projectPath)
  if (targetHost !== null && targetHost !== home) return null
  const cleanPath = hostPath(projectPath)
  if (!cleanPath) return null

  const homeGrants: BotGrant[] = []
  for (const grant of bot.grants) {
    if (!isBotPlaceGrant(grant) || !isBotHomeGrant(grant.hostId, home)) continue
    if (grant.kind === 'computer') {
      homeGrants.push({ ...grant, hostId: null })
    } else {
      homeGrants.push({ ...grant, hostId: null, path: hostPath(grant.path) })
    }
  }
  if (homeGrants.length === 0) return null

  const targetKey = normalizeBotProjectPath(cleanPath, platform)
  const isRegisteredProject = projects.some(
    (p) =>
      hostOfPath(p.path) === home &&
      normalizeBotProjectPath(hostPath(p.path), platform) === targetKey,
  )
  const hasExplicitProjectGrant = homeGrants.some(
    (g) => g.kind === 'project' && normalizeBotProjectPath(g.path, platform) === targetKey,
  )
  const enclosingProject = projects.find(
    (p) =>
      hostOfPath(p.path) === home && isBotPathEqualOrInside(cleanPath, hostPath(p.path), platform),
  )

  const projLevel =
    isRegisteredProject || hasExplicitProjectGrant
      ? grantLevelForTarget(
          homeGrants,
          [],
          { hostId: null, path: cleanPath, source: 'project' },
          platform,
        )
      : null
  const folderLevel = grantLevelForTarget(
    homeGrants,
    [],
    {
      hostId: null,
      path: cleanPath,
      source: 'extra_folder',
      ...(enclosingProject ? { inheritedProjectPath: hostPath(enclosingProject.path) } : {}),
    },
    platform,
  )
  if (projLevel && folderLevel) return maxGrantLevel(projLevel, folderLevel)
  return projLevel ?? folderLevel
}

/**
 * Qualifies a routine run session's `projectPath` for `openSession` idempotently so an already
 * host-qualified remote path is never prefixed a second time.
 */
export function botRoutineRunSessionPath(home: string | null, projectPath: string): string {
  return hostOfPath(projectPath) !== null ? projectPath : onHost(home, projectPath)
}
