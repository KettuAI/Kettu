import os from 'node:os'
import type { AgentStatus, Project } from '@shared/agent-host'
import type { BotHostTarget } from '@shared/bots'
import {
  resolveToolAgentStatus,
  toHostTargetProject,
  type HostTargetProject,
} from '@shared/host-dispatch'
import { APP_PAUSED } from '@shared/host-reach'
import type { Platform } from '@shared/platform'
import { HostError } from '../errors'

/** Why work waits on: its computer is offline, or gave no answer, which does not say it is. */
export function stillAway(hostName: string, message: string): HostError {
  if (message.includes(APP_PAUSED)) {
    return new HostError('conflict', `${hostName} cannot be asked. ${APP_PAUSED}`)
  }
  const reason = /timed out/i.test(message)
    ? 'did not answer. It may still be online; try again in a moment.'
    : 'is still offline.'
  return new HostError('conflict', `${hostName} ${reason}`)
}

/** Maps non-missing host projects to their Bot target representation. */
export function projectListToTargetProjects(
  projects: readonly Project[],
  platform: Platform,
): HostTargetProject[] {
  return projects.filter((p) => !p.missing).map((p) => toHostTargetProject(p, platform))
}

/** Builds the local Home Host `BotHostTarget` snapshot from current projects, agents, and load. */
export function buildLocalBotTarget(params: {
  hostName: string
  platform: Platform
  projects: readonly HostTargetProject[]
  agents: readonly AgentStatus[]
  workingSessions: number
}): BotHostTarget {
  return {
    hostId: null,
    name: params.hostName.trim() || os.hostname(),
    platform: params.platform,
    online: true,
    self: true,
    projects: [...params.projects],
    agents: params.agents
      .filter((a) => !a.disabled && !a.uninstalled)
      .map((a) => ({
        id: a.id,
        name: a.name,
        ready:
          (a.state === 'ready' || a.state === 'available') && resolveToolAgentStatus(a) === 'ready',
        mcp: a.kettuServer.runs && a.capabilities.mcpHttp !== false,
      })),
    load: { cpuPct: null, memPct: null, workingSessions: params.workingSessions },
  }
}

/** Keeps previously cached projects when a remote host goes offline and reports an empty list. */
export function mergeOfflineRemoteTargets(
  rawRemotes: readonly BotHostTarget[],
  previous: readonly BotHostTarget[],
): BotHostTarget[] {
  const prevById = new Map(previous.map((target) => [target.hostId, target]))
  return rawRemotes.map((remote) => {
    if (!remote.online && remote.projects.length === 0) {
      const cached = prevById.get(remote.hostId)
      if (cached && cached.projects.length > 0) return { ...remote, projects: cached.projects }
    }
    return remote
  })
}

/** Deterministic fingerprint of target-relevant project metadata (ignoring activity timestamps). */
export function targetProjectsSignature(projects: readonly HostTargetProject[]): string {
  return JSON.stringify(
    projects.map((p) => [
      p.path,
      p.name,
      p.multiRepo === true,
      p.repositories ?? null,
      p.defaultWorktreeRepositories ?? null,
      p.botsOnCurrentBranch === true,
    ]),
  )
}

/**
 * Applies a remote `projects_changed` snapshot to cached remote targets. Returns `changed: false`
 * when the host is cached and its target-relevant project metadata is unchanged (e.g. activity-only
 * updates), avoiding spurious cache invalidations and Bot context refreshes.
 */
export function applyRemoteTargetProjects(
  cache: readonly BotHostTarget[],
  hostId: string,
  projects?: readonly HostTargetProject[],
): { changed: boolean; nextCache: BotHostTarget[] } {
  const existing = cache.find((target) => target.hostId === hostId)
  if (!projects) return { changed: true, nextCache: [...cache] }
  if (
    existing &&
    targetProjectsSignature(existing.projects) === targetProjectsSignature(projects)
  ) {
    return { changed: false, nextCache: [...cache] }
  }
  const nextCache = existing
    ? cache.map((target) =>
        target.hostId === hostId ? { ...target, projects: [...projects] } : target,
      )
    : [...cache]
  return { changed: true, nextCache }
}
