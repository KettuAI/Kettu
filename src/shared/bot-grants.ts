// What a Bot may touch and how far: grants, entry ceilings and the level a session runs at.

import {
  BOT_MAX_GRANTS,
  isBotGrant,
  normalizeAuthorizedHosts,
  normalizeBotProjectPath,
  type BotAuthorizedFolder,
  type BotAuthorizedHost,
  type BotGrant,
  type BotGrantLevel,
  type BotRequestSourceKind,
  type BotSshGrantLevel,
  type BotTemporaryGrant,
} from './bots'
import type { ModeRank } from './permission-modes'
import type { Platform } from './platform'
import type { PermissionScope } from './routines'

const RANK: Record<BotGrantLevel, number> = { read: 0, write: 1, commands: 2, full: 3 }

/** The level the Bot's own folder runs at, before the entry's ceiling. */
export const BOT_WORKSPACE_LEVEL: BotGrantLevel = 'commands'

export function grantLevelRank(level: BotGrantLevel): number {
  return RANK[level]
}

/** The lowest of the given levels; null and undefined are skipped. */
export function minGrantLevel(
  first: BotGrantLevel,
  ...rest: (BotGrantLevel | null | undefined)[]
): BotGrantLevel {
  let low = first
  for (const level of rest) {
    if (level && RANK[level] < RANK[low]) low = level
  }
  return low
}

function maxLevel(a: BotGrantLevel | null, b: BotGrantLevel): BotGrantLevel {
  return a === null || RANK[b] > RANK[a] ? b : a
}

/** A Routines-style scope level for a non-full level. */
export function scopeLevelOf(level: Exclude<BotGrantLevel, 'full'>): PermissionScope['level'] {
  return level === 'write' ? 'edit' : level
}

export function grantLevelOfScope(level: PermissionScope['level']): BotGrantLevel {
  return level === 'edit' ? 'write' : level
}

/** The scope a non-full level is gated by; network is not a grant, so web is always on. */
export function scopeOfLevel(level: Exclude<BotGrantLevel, 'full'>): PermissionScope {
  return { level: scopeLevelOf(level), web: true }
}

/**
 * Whether a Bot work session or Bot routine at `level` can change files in a project and
 * therefore needs its own isolated Git worktree. Read-only work, work in the Bot's own
 * workspace, and non-project extra folders run directly in their folder.
 */
export function botWorktreeForLevel(
  level: BotGrantLevel,
  options?: { workspace?: boolean; extraFolder?: boolean },
): boolean {
  if (options?.workspace || options?.extraFolder) return false
  return level !== 'read'
}

function grantKey(grant: BotGrant): string {
  if (grant.kind === 'ssh') return `ssh:${grant.serverId}`
  const host = grant.hostId ?? ''
  if (grant.kind === 'computer') return `computer:${host}`
  // Remote platforms are not known here; a case-sensitive key keeps distinct paths apart.
  return `${grant.kind}:${host}:${normalizeBotProjectPath(grant.path, 'linux')}`
}

/** Drops malformed grants, trims text and keeps one grant per resource (the last one wins). */
export function normalizeBotGrants(grants: readonly unknown[]): BotGrant[] {
  const byKey = new Map<string, BotGrant>()
  for (const raw of grants) {
    if (!isBotGrant(raw)) continue
    let grant: BotGrant
    if (raw.kind === 'ssh') {
      grant = {
        kind: 'ssh',
        serverId: raw.serverId.trim(),
        ...(raw.name?.trim() ? { name: raw.name.trim() } : {}),
        level: raw.level,
      }
    } else {
      const hostId = raw.hostId === null ? null : raw.hostId.trim()
      const hostName = raw.hostName?.trim() ? { hostName: raw.hostName.trim() } : {}
      if (raw.kind === 'computer') {
        grant = { kind: 'computer', hostId, ...hostName, level: raw.level }
      } else {
        grant = {
          kind: raw.kind,
          hostId,
          ...hostName,
          path: raw.path.trim(),
          ...(raw.name?.trim() ? { name: raw.name.trim() } : {}),
          level: raw.level,
        }
      }
    }
    const key = grantKey(grant)
    byKey.delete(key)
    if (byKey.size >= BOT_MAX_GRANTS) continue
    byKey.set(key, grant)
  }
  return [...byKey.values()]
}

/**
 * Grants for an allowlist of computers: a whole computer, its selected projects and its extra
 * folders at `level`; a read-only extra folder stays read-only.
 */
export function grantsFromAuthorizedHosts(
  hosts: readonly BotAuthorizedHost[],
  level: BotGrantLevel,
): BotGrant[] {
  const grants: BotGrant[] = []
  for (const host of normalizeAuthorizedHosts(hosts)) {
    const hostName = host.hostName ? { hostName: host.hostName } : {}
    if (host.projectMode === 'all_projects') {
      grants.push({ kind: 'computer', hostId: host.hostId, ...hostName, level })
    } else {
      for (const project of host.projects) {
        grants.push({
          kind: 'project',
          hostId: host.hostId,
          ...hostName,
          path: project.path,
          ...(project.name ? { name: project.name } : {}),
          level,
        })
      }
    }
    for (const folder of host.extraFolders ?? []) {
      grants.push({
        kind: 'folder',
        hostId: host.hostId,
        ...hostName,
        path: folder.path,
        ...(folder.name ? { name: folder.name } : {}),
        level: folder.access === 'read' ? 'read' : level,
      })
    }
  }
  return normalizeBotGrants(grants)
}

/** The computers, projects and folders the grants name, as an allowlist of computers. */
export function authorizedHostsFromGrants(grants: readonly BotGrant[]): BotAuthorizedHost[] {
  const hosts: BotAuthorizedHost[] = []
  for (const grant of grants) {
    if (grant.kind === 'ssh') continue
    const hostName = grant.hostName ? { hostName: grant.hostName } : {}
    if (grant.kind === 'computer') {
      hosts.push({ hostId: grant.hostId, ...hostName, projectMode: 'all_projects', projects: [] })
    } else if (grant.kind === 'project') {
      hosts.push({
        hostId: grant.hostId,
        ...hostName,
        projectMode: 'selected_projects',
        projects: [{ path: grant.path, ...(grant.name ? { name: grant.name } : {}) }],
      })
    } else {
      const folder: BotAuthorizedFolder = {
        path: grant.path,
        ...(grant.name ? { name: grant.name } : {}),
        access: grant.level === 'read' ? 'read' : 'write',
      }
      hosts.push({
        hostId: grant.hostId,
        ...hostName,
        projectMode: 'selected_projects',
        projects: [],
        extraFolders: [folder],
      })
    }
  }
  return normalizeAuthorizedHosts(hosts)
}

/** The highest level among the project, folder and computer grants, or null without any. */
export function highestGrantLevel(grants: readonly BotGrant[]): BotGrantLevel | null {
  let high: BotGrantLevel | null = null
  for (const grant of grants) {
    if (grant.kind !== 'ssh') high = maxLevel(high, grant.level)
  }
  return high
}

/** Where a work session runs: a registered project or a granted folder on a computer. */
export interface BotGrantTarget {
  hostId: string | null
  path: string
  source: 'project' | 'extra_folder'
}

/**
 * The highest level any grant gives the target, or null when none covers it. A computer grant
 * covers its projects, not other folders; a one-time grant without a level is read-only.
 */
export function grantLevelForTarget(
  grants: readonly BotGrant[],
  temporary: readonly BotTemporaryGrant[],
  target: BotGrantTarget,
  platform: Platform,
): BotGrantLevel | null {
  const want = normalizeBotProjectPath(target.path, platform)
  const same = (path: string) => normalizeBotProjectPath(path, platform) === want
  let level: BotGrantLevel | null = null
  for (const grant of grants) {
    if (grant.kind === 'ssh' || grant.hostId !== target.hostId) continue
    if (target.source === 'extra_folder') {
      if (grant.kind === 'folder' && same(grant.path)) level = maxLevel(level, grant.level)
      continue
    }
    if (grant.kind === 'computer' || (grant.kind === 'project' && same(grant.path))) {
      level = maxLevel(level, grant.level)
    }
  }
  for (const once of temporary) {
    if (once.hostId !== target.hostId) continue
    const covers =
      target.source === 'project'
        ? once.projectMode === 'all_projects' || once.projectPaths.some(same)
        : (once.folderPaths ?? []).some(same)
    if (covers) level = maxLevel(level, once.level ?? 'read')
  }
  return level
}

/** Who asked for a piece of work, which sets how high it may go. */
export type BotEntry =
  | { kind: 'owner' }
  | { kind: 'external'; maxLevel?: Exclude<BotGrantLevel, 'full'> }
  | { kind: 'handoff'; callerLevel: BotGrantLevel }

/**
 * The highest level an entry allows: the owner and the owner's Routines up to full access,
 * other people's text and webhooks read-only unless widened to at most read-write + commands,
 * hand-offs no wider than the caller.
 */
export function entryCeiling(entry: BotEntry): BotGrantLevel {
  if (entry.kind === 'owner') return 'full'
  if (entry.kind === 'handoff') return entry.callerLevel
  return minGrantLevel('commands', entry.maxLevel ?? 'read')
}

/** Whether a request source is the owner speaking, as opposed to someone else's text. */
export function isOwnerBotSource(kind: BotRequestSourceKind): boolean {
  return kind === 'main' || kind === 'mention' || kind === 'routine'
}

/**
 * The level a session from another session may reach: one whose changes all ask is read-only,
 * one that edits without asking reaches read-write + commands, full access reaches the grant.
 */
export function callerLevelOfRank(rank: ModeRank | null): BotGrantLevel {
  if (rank === 4) return 'full'
  if (rank === 2 || rank === 3) return 'commands'
  return 'read'
}

/** The SSH grants with the level each runs at for a session at `sessionLevel`. */
export function sshGrantsAt(
  grants: readonly BotGrant[],
  sessionLevel: BotGrantLevel,
): { serverId: string; level: BotSshGrantLevel }[] {
  const readOnly = RANK[sessionLevel] < RANK.commands
  const out: { serverId: string; level: BotSshGrantLevel }[] = []
  for (const grant of grants) {
    if (grant.kind !== 'ssh') continue
    out.push({ serverId: grant.serverId, level: readOnly ? 'read' : grant.level })
  }
  return out
}

/** The level a Bot's message runs at in one of the user's sessions, and whether Kettu must lower it. */
export interface BotTurnLevel {
  level: BotGrantLevel
  /** True when the session's own mode goes further than `level`, so the turn needs a narrower one. */
  lowers: boolean
}

/**
 * The lower of the Bot's grant and the session's current mode. A mode Kettu cannot rank (null)
 * may let the agent do anything, so only a full access grant leaves it as it is.
 */
export function botTurnLevel(grant: BotGrantLevel, sessionRank: ModeRank | null): BotTurnLevel {
  if (sessionRank === null) {
    return grant === 'full' ? { level: 'full', lowers: false } : { level: grant, lowers: true }
  }
  const session = callerLevelOfRank(sessionRank)
  return RANK[grant] < RANK[session]
    ? { level: grant, lowers: true }
    : { level: session, lowers: false }
}

const SSH_RANK: Record<BotSshGrantLevel, number> = { read: 0, exec: 1 }

/**
 * Whether `grant` asks for a resource or level that `holderGrants` does not itself cover.
 * Used to highlight wider grants on a Bot creation card proposed by another Bot.
 */
export function grantNotHeldBy(
  grant: BotGrant,
  holderGrants: readonly BotGrant[],
  platform: Platform,
): boolean {
  if (grant.kind === 'ssh') {
    let held: BotSshGrantLevel | null = null
    for (const candidate of holderGrants) {
      if (candidate.kind !== 'ssh' || candidate.serverId !== grant.serverId) continue
      if (held === null || SSH_RANK[candidate.level] > SSH_RANK[held]) held = candidate.level
    }
    return held === null || SSH_RANK[grant.level] > SSH_RANK[held]
  }
  if (grant.kind === 'computer') {
    let held: BotGrantLevel | null = null
    for (const candidate of holderGrants) {
      if (candidate.kind !== 'computer' || candidate.hostId !== grant.hostId) continue
      held = maxLevel(held, candidate.level)
    }
    return held === null || RANK[grant.level] > RANK[held]
  }
  const held = grantLevelForTarget(
    holderGrants,
    [],
    {
      hostId: grant.hostId,
      path: grant.path,
      source: grant.kind === 'folder' ? 'extra_folder' : 'project',
    },
    platform,
  )
  return held === null || RANK[grant.level] > RANK[held]
}

/** Returns sorted indices of `proposed` grants that `holderGrants` does not cover. */
export function widerGrantIndices(
  proposed: readonly BotGrant[],
  holderGrants: readonly BotGrant[],
  platformOfHost: (hostId: string | null) => Platform,
): number[] {
  const out: number[] = []
  for (let i = 0; i < proposed.length; i++) {
    const grant = proposed[i]!
    const platform = grant.kind === 'ssh' ? 'linux' : platformOfHost(grant.hostId)
    if (grantNotHeldBy(grant, holderGrants, platform)) out.push(i)
  }
  return out
}
