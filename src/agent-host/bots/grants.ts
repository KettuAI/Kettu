// What a Bot may do and where, as text and as checks.

import type { Project } from '@shared/agent-host'
import {
  botGrantHold,
  checkBotExtraFolderSafety,
  sameBotGrantRef,
  deriveLegacyTargetsFromAuthorizedHosts,
  isBotPlaceGrant,
  resolveAuthorizedTarget,
  type Bot,
  type BotGrant,
  type BotGrantLevel,
  type BotGrantRef,
  type BotHostTarget,
  type BotTargetPolicy,
  type BotTemporaryGrant,
  type BotView,
} from '@shared/bots'
import {
  authorizedHostsFromGrants,
  grantLevelForTarget,
  highestGrantLevel,
  scopeOfLevel,
} from '@shared/bot-grants'
import type { Platform } from '@shared/platform'
import type { PermissionScope } from '@shared/routines'
import type { BotManagerDeps } from './manager-deps'
import { projectListToTargetProjects } from './target-cache'

/** Harnesses that gate each tool call, so a main chat's automatic allows stay in the Bot's folder. */
export const WORKSPACE_SCOPED_HARNESSES = new Set(['claude-code', 'codex'])

/** The grants' highest level as a Routines-style scope, for clients that still show one. */
export function legacyScopeOf(grants: readonly BotGrant[]): PermissionScope | null {
  const high = highestGrantLevel(grants)
  if (high === null) return null
  return scopeOfLevel(high === 'full' ? 'commands' : high)
}

/** What a client that predates grants reads off a Bot: its grants as hosts, scope and mode. */
export function legacyView(
  bot: Bot,
): Pick<
  BotView,
  | 'authorizedHosts'
  | 'unassignedTargetPolicy'
  | 'targetMode'
  | 'targets'
  | 'scope'
  | 'ownerPermissionMode'
> {
  const authorizedHosts = authorizedHostsFromGrants(bot.grants)
  const derived = deriveLegacyTargetsFromAuthorizedHosts(authorizedHosts)
  return {
    authorizedHosts,
    unassignedTargetPolicy: 'ask',
    targetMode: derived.targetMode,
    targets: derived.targets,
    scope: legacyScopeOf(bot.grants) ?? { level: 'read', web: true },
    ownerPermissionMode: highestGrantLevel(bot.grants) === 'full' ? 'full-access' : null,
  }
}

const LEVEL_TEXT: Record<BotGrantLevel, string> = {
  read: 'read-only',
  write: 'read-write files',
  commands: 'read-write + commands',
  full: 'full access',
}

/** The Bot with one authorization no longer waiting for the user. */
export function withoutGrantHold(bot: Bot, ref: BotGrantRef): Bot {
  const holds = bot.grantHolds?.filter((hold) => !sameBotGrantRef(hold, ref)) ?? []
  const next: Bot = { ...bot, grantHolds: holds }
  if (holds.length === 0) delete next.grantHolds
  return next
}

/** One line per grant for the main conversation's context. */
export function describeGrants(bot: Pick<Bot, 'grants' | 'grantHolds'>): string {
  return bot.grants
    .map((grant) => {
      if (grant.kind === 'ssh') {
        if (botGrantHold(bot, { kind: 'ssh', serverId: grant.serverId })) {
          return `- SSH server ${grant.name ?? grant.serverId} [${grant.serverId}]: paused, not usable until the user confirms it in this Bot's settings`
        }
        return `- SSH server ${grant.name ?? grant.serverId} [${grant.serverId}]: ${grant.level === 'exec' ? 'exec' : 'read-only'}`
      }
      if (grant.kind === 'mcp_tool') {
        return `- MCP tool ${grant.server} · ${grant.tool}: always allow`
      }
      const host = grant.hostId === null ? 'this computer' : (grant.hostName ?? grant.hostId)
      const what =
        grant.kind === 'computer'
          ? `every project on ${host}`
          : `${grant.kind} ${grant.name ?? grant.path} [${grant.path}] on ${host}`
      return `- ${what}: ${LEVEL_TEXT[grant.level]}`
    })
    .join('\n')
}

/** The allowlist of computers, projects and folders the Bot's grants name. */
export function targetPolicy(bot: Bot): BotTargetPolicy {
  return { authorizedHosts: authorizedHostsFromGrants(bot.grants) }
}

/** Whether a Bot's permanent or temporary grants reference any paired remote computer. */
export function botAuthorizesRemoteHost(
  bot: Pick<Bot, 'grants'>,
  temporary: readonly BotTemporaryGrant[],
): boolean {
  for (const grant of bot.grants) {
    if (isBotPlaceGrant(grant) && grant.hostId !== null) return true
  }
  for (const grant of temporary) {
    if (grant.hostId !== null) return true
  }
  return false
}

export function normalizeScopeBasename(scope: string): string {
  const part = scope.split('/').pop() ?? scope
  return part.trim().toLowerCase()
}

/**
 * Resolves a Bot's raw grant level for `(hostId, projectPath)` using the target's real source
 * (`project` vs `extra_folder`) via `resolveAuthorizedTarget`, without widening existing grants.
 */
export function resolveUserSessionGrantLevel(
  bot: Bot,
  temporary: readonly BotTemporaryGrant[],
  target: { hostId: string | null; projectPath: string; platform?: Platform },
  deps: Pick<BotManagerDeps, 'hostName' | 'platform' | 'projects'>,
  remoteTargets: readonly BotHostTarget[],
): BotGrantLevel | null {
  const cleanPath = target.projectPath.trim()
  if (!cleanPath) return null
  const cachedRemote =
    target.hostId === null ? undefined : remoteTargets.find((host) => host.hostId === target.hostId)
  const platform = target.platform ?? cachedRemote?.platform ?? deps.platform
  const localProjects: readonly Project[] = target.hostId === null ? deps.projects() : []
  const hostTarget: BotHostTarget =
    target.hostId === null
      ? {
          hostId: null,
          name: deps.hostName(),
          platform,
          online: true,
          self: true,
          projects: projectListToTargetProjects(localProjects, platform),
          agents: [],
          load: { cpuPct: null, memPct: null, workingSessions: 0 },
        }
      : cachedRemote
        ? { ...cachedRemote, platform }
        : {
            hostId: target.hostId,
            name: target.hostId,
            platform,
            online: false,
            self: false,
            projects: [],
            agents: [],
            load: { cpuPct: null, memPct: null, workingSessions: 0 },
          }
  const verdict = resolveAuthorizedTarget(
    targetPolicy(bot),
    target.hostId,
    cleanPath,
    [hostTarget],
    temporary,
  )
  if (verdict.ok) {
    return grantLevelForTarget(
      bot.grants,
      temporary,
      {
        hostId: target.hostId,
        path: verdict.project.path,
        source: verdict.source,
        ...(verdict.inheritedProjectPath
          ? { inheritedProjectPath: verdict.inheritedProjectPath }
          : {}),
      },
      platform,
    )
  }
  // Cold remote cache fallback: allow an existing computer grant on a non-traversal safe path
  // until that paired host's registered project list has been cached.
  if (
    target.hostId !== null &&
    !cachedRemote &&
    verdict.code === 'host_offline_unknown' &&
    !/(?:^|[\\/])\.\.(?:$|[\\/])/.test(cleanPath) &&
    checkBotExtraFolderSafety(cleanPath, platform).ok
  ) {
    return grantLevelForTarget(
      bot.grants,
      temporary,
      { hostId: target.hostId, path: cleanPath, source: 'project' },
      platform,
    )
  }
  return null
}
