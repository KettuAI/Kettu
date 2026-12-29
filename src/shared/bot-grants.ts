// What a Bot may touch and how far: grants, entry ceilings and the level a session runs at.

import {
  FULL_ACCESS_MODES,
  harnessOf,
  isFullAccessMode,
  isUnrestrictedSandboxMode,
  type AgentId,
} from './agents'
import {
  BOT_GATED_HARNESSES,
  BOT_MAX_GRANTS,
  isBotGrant,
  isBotPathEqualOrInside,
  isBotPlaceGrant,
  normalizeAuthorizedHosts,
  normalizeBotProjectPath,
  type BotAuthorizedFolder,
  type BotAuthorizedHost,
  type BotGrant,
  type BotGrantLevel,
  type BotMcpToolGrant,
  type BotRequest,
  type BotRequestSourceKind,
  type BotSshGrantLevel,
  type BotTemporaryGrant,
  type BotWorkOrigin,
  upgradeBotGrantLevel,
} from './bots'
import {
  effectiveModeOf,
  FULL_ACCESS_RANK,
  isRankedHarness,
  isReadOnlyModeValue,
  normalizeModeAlias,
  permissionModeRank,
  type ModeRank,
  type WorkflowPermissionMode,
} from './permission-modes'
import type { Platform } from './platform'
import { askingModeForScope, type PermissionScope } from './routines'
import type { ConfigOption } from './thread'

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

/** The highest of the given levels; null and undefined are skipped. */
export function maxGrantLevel(
  first: BotGrantLevel,
  ...rest: (BotGrantLevel | null | undefined)[]
): BotGrantLevel {
  let high = first
  for (const level of rest) {
    if (level && RANK[level] > RANK[high]) high = level
  }
  return high
}

function maxLevel(a: BotGrantLevel | null, b: BotGrantLevel): BotGrantLevel {
  return a === null || RANK[b] > RANK[a] ? b : a
}

/** Maps a ranked permission mode rank (1..4) to the corresponding Bot grant level. */
export function grantLevelOfModeRank(rank: ModeRank): BotGrantLevel {
  if (rank === FULL_ACCESS_RANK) return 'full'
  if (rank === 3) return 'commands'
  if (rank === 2) return 'write'
  return 'read'
}

const FULL_ACCESS_MODE_ALIASES: ReadonlySet<string> = new Set([
  ...FULL_ACCESS_MODES.map((mode) => mode.toLowerCase()),
  'full_access',
  'fullaccess',
  'full access',
  'always-approve',
  'always_approve',
])

function isFullAccessModeString(value: string, agentId?: AgentId): boolean {
  const lower = value.toLowerCase()
  if (agentId !== undefined && harnessOf(agentId) === 'kimi') {
    if (lower === 'auto') return true
    if (lower === 'yolo') return false
  }
  return isFullAccessMode(value, agentId) || FULL_ACCESS_MODE_ALIASES.has(lower)
}

/**
 * Maps an explicit native or cross-harness permission mode string to its `BotGrantLevel` ceiling.
 * Returns `null` when `mode` is empty or does not map to a known permission tier on `agentId`.
 */
export function requestedModeGrantLevel(
  agentId: AgentId,
  mode: string | null | undefined,
): BotGrantLevel | null {
  if (typeof mode !== 'string') return null
  const trimmed = mode.trim()
  if (!trimmed) return null
  if (isReadOnlyModeValue(trimmed)) return 'read'
  const lower = trimmed.toLowerCase()
  if (
    lower === 'plan' ||
    lower === 'ask' ||
    lower === 'default' ||
    lower === 'dontask' ||
    lower === 'dont-ask' ||
    lower === 'dont_ask'
  ) {
    return 'read'
  }
  const harness = harnessOf(agentId)
  if (isRankedHarness(harness)) {
    const normalized = normalizeModeAlias(harness, trimmed)
    if (isFullAccessModeString(normalized, agentId) || isUnrestrictedSandboxMode(normalized))
      return 'full'
    const rank = permissionModeRank(harness, normalized)
    if (rank !== null) return grantLevelOfModeRank(rank)
  }
  if (isFullAccessModeString(trimmed, agentId) || isUnrestrictedSandboxMode(trimmed)) return 'full'
  if (
    lower === 'accept-edits' ||
    lower === 'accept_edits' ||
    lower === 'accept edits' ||
    lower === 'acceptedits' ||
    lower === 'workspace-write' ||
    lower === 'workspace_write'
  ) {
    return 'write'
  }
  if (lower === 'auto' || lower === 'agent' || (harness === 'kimi' && lower === 'yolo')) {
    return 'commands'
  }
  return null
}

/**
 * Resolves the effective grant level of a `BotRequest`, narrowing `request.level` (or legacy
 * `request.scope.level`) by any explicit narrower `request.requestedMode`.
 */
export function effectiveBotRequestLevel(
  request: Pick<BotRequest, 'agentId' | 'level' | 'scope' | 'requestedMode'>,
): BotGrantLevel {
  const base = request.level ?? grantLevelOfScope(request.scope.level)
  return minGrantLevel(base, requestedModeGrantLevel(request.agentId, request.requestedMode))
}

function liveConfigGrantLevel(
  agentId: AgentId,
  config: readonly ConfigOption[] | undefined,
  requestLevel: BotGrantLevel | null,
): BotGrantLevel | null {
  if (!config || config.length === 0) return null
  const effective = effectiveModeOf(agentId, config)
  const fallback =
    effective === null
      ? config.find((option) => option.category === 'mode' && typeof option.value === 'string')
      : undefined
  const rawMode = effective?.value ?? (typeof fallback?.value === 'string' ? fallback.value : null)
  if (!rawMode) return null
  const trimmed = rawMode.trim()
  if (!trimmed) return null
  const isPlanning = effective?.planning === true || trimmed.toLowerCase() === 'plan'
  if (isPlanning || isReadOnlyModeValue(trimmed)) return 'read'

  const harness = harnessOf(agentId)
  // On scope-gated harnesses (Claude Code, Codex, Pi), non-full work sessions run in an asking
  // mode (`default` or `workspace-write`) while Kettu's scope gate answers tool calls up to
  // `requestLevel`; do not misread that asking mode as a narrower grant level.
  if (BOT_GATED_HARNESSES.has(harness)) {
    if (requestLevel === 'write' || requestLevel === 'commands') {
      const gateMode = askingModeForScope(agentId, scopeLevelOf(requestLevel))
      if (gateMode !== null && trimmed === gateMode) return null
    } else if (requestLevel === null && isRankedHarness(harness)) {
      const rank = permissionModeRank(harness, trimmed)
      if (rank === 1) return null
    }
  }

  return requestedModeGrantLevel(agentId, trimmed)
}

/**
 * Resolves the Bot's actual execution permission level for a `bot_work` session, separating it
 * from the watch-only viewing restriction in the bar. Takes the lowest (`minGrantLevel`) across
 * `request.level` (or legacy `request.scope.level`), `request.requestedMode`, and any
 * unambiguously narrower live mode in `config` (preserving compatibility with persisted legacy
 * `BotRequest` records).
 */
export function botWorkExecutionLevel(
  agentId: AgentId,
  request: Pick<BotRequest, 'level' | 'scope' | 'requestedMode'> | undefined,
  config?: readonly ConfigOption[],
): BotGrantLevel | null {
  const baseLevel: BotGrantLevel | null =
    request?.level ?? (request?.scope?.level ? grantLevelOfScope(request.scope.level) : null)
  const requestedLevel = requestedModeGrantLevel(agentId, request?.requestedMode)
  let requestLevel: BotGrantLevel | null =
    baseLevel !== null ? minGrantLevel(baseLevel, requestedLevel) : requestedLevel

  if (
    requestLevel === 'full' &&
    requestedLevel === null &&
    typeof request?.requestedMode === 'string' &&
    request.requestedMode.trim() !== '' &&
    !isFullAccessModeString(request.requestedMode.trim(), agentId) &&
    !isRankedHarness(harnessOf(agentId))
  ) {
    requestLevel = 'commands'
  }

  const configLevel = liveConfigGrantLevel(agentId, config, requestLevel)
  if (requestLevel !== null) {
    return minGrantLevel(requestLevel, configLevel)
  }
  return configLevel
}

/** Maps a 4-tier workflow permission mode to the corresponding Bot grant level. */
export function grantLevelOfWorkflowPermission(mode: WorkflowPermissionMode): BotGrantLevel {
  if (mode === 'full-access') return 'full'
  if (mode === 'auto') return 'commands'
  if (mode === 'accept-edits') return 'write'
  return 'read'
}

/** Maps a Bot grant level to the corresponding 4-tier workflow permission mode. */
export function workflowPermissionOfGrantLevel(level: BotGrantLevel): WorkflowPermissionMode {
  if (level === 'full') return 'full-access'
  if (level === 'commands') return 'auto'
  if (level === 'write') return 'accept-edits'
  return 'ask'
}

/**
 * Caps a routine's requested `permissionMode` against a Bot's effective grant level for the
 * target (`'full'` for the Bot's own workspace, or the target project/folder grant level).
 * Returns `null` when the routine follows its scope sandbox (`requested == null`) or when the
 * Bot holds no grant for the target (`grantLevel === null`, failing closed).
 */
export function capBotRoutinePermissionMode(
  requested: WorkflowPermissionMode | null | undefined,
  grantLevel: BotGrantLevel | null,
): WorkflowPermissionMode | null {
  if (!requested || grantLevel === null) return null
  const cappedLevel = minGrantLevel(grantLevel, grantLevelOfWorkflowPermission(requested))
  return workflowPermissionOfGrantLevel(cappedLevel)
}

/** Whether `mode` fits within a Bot's target `grantLevel` without exceeding its ceiling. */
export function botRoutinePermissionAllowed(
  mode: WorkflowPermissionMode,
  grantLevel: BotGrantLevel | null,
): boolean {
  if (grantLevel === null) return false
  return RANK[grantLevelOfWorkflowPermission(mode)] <= RANK[grantLevel]
}

/**
 * Resolves the effective permission level for a trusted `handoff_to_bot` workspace session:
 * - Ignores the target Bot's historical main-chat runtime mode so a stale `default` main chat
 *   never locks handoffs down to read-only.
 * - Honors an explicit Bot-level pin (`targetChatLevel`) when configured on the target Bot.
 * - Otherwise (unpinned / "Follow agent default"), uses the higher of the target Bot's highest
 *   place grant and its configured fallback level (`targetConfiguredLevel`).
 * - Strictly fails closed by intersecting with `callerLevel`, any explicit `levelCap`, and any
 *   explicit `requestedMode` (never escalating beyond either side's ceiling).
 */
export function resolveBotHandoffWorkspaceLevel(params: {
  callerLevel: BotGrantLevel
  targetChatLevel?: BotGrantLevel
  targetConfiguredLevel: BotGrantLevel
  targetGrants: readonly BotGrant[]
  targetAgentId: AgentId
  levelCap?: BotGrantLevel | null
  requestedMode?: string | null
}): BotGrantLevel {
  const targetBase =
    params.targetChatLevel !== undefined
      ? params.targetChatLevel
      : maxGrantLevel(params.targetConfiguredLevel, highestGrantLevel(params.targetGrants))
  const modeLevel = requestedModeGrantLevel(params.targetAgentId, params.requestedMode)
  return minGrantLevel(params.callerLevel, targetBase, params.levelCap, modeLevel)
}

/** A Routines-style scope level for a non-full level. */
export function scopeLevelOf(level: Exclude<BotGrantLevel, 'full'>): PermissionScope['level'] {
  return level === 'write' ? 'edit' : level
}

export function grantLevelOfScope(level: PermissionScope['level']): BotGrantLevel {
  return level === 'edit' ? 'write' : level
}

/**
 * What a Bot's routine runs at: its chosen mode capped to the Bot's grant for the target, or without
 * one its scope capped to the grant, which is `BOT_WORKSPACE_LEVEL` in the Bot's own workspace.
 */
export function botRoutineLevel(input: {
  permissionMode: WorkflowPermissionMode | null | undefined
  scope: PermissionScope
  grantLevel: BotGrantLevel
  workspace: boolean
}): {
  permissionMode: WorkflowPermissionMode | null
  level: BotGrantLevel
  scope: PermissionScope
} {
  const permissionMode = capBotRoutinePermissionMode(input.permissionMode, input.grantLevel)
  const level =
    permissionMode !== null
      ? grantLevelOfWorkflowPermission(permissionMode)
      : minGrantLevel(
          input.workspace ? BOT_WORKSPACE_LEVEL : input.grantLevel,
          grantLevelOfScope(input.scope.level),
        )
  return {
    permissionMode,
    level,
    scope: { level: scopeLevelOf(level === 'full' ? 'commands' : level), web: input.scope.web },
  }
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

function placePathKey(grant: Extract<BotGrant, { kind: 'project' | 'folder' }>): string {
  const host = grant.hostId ?? ''
  // Remote platforms are not known here; a case-sensitive key keeps distinct paths apart.
  return `${host}:${normalizeBotProjectPath(grant.path, 'linux')}`
}

function grantKey(grant: BotGrant): string {
  if (grant.kind === 'ssh') return `ssh:${grant.serverId}`
  if (grant.kind === 'mcp_tool') return `mcp_tool:${grant.server}\0${grant.tool}`
  const host = grant.hostId ?? ''
  if (grant.kind === 'computer') return `computer:${host}`
  return `${grant.kind}:${placePathKey(grant)}`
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
        // A granted server is full access; read-only SSH grants from before become exec.
        level: 'exec',
      }
    } else if (raw.kind === 'mcp_tool') {
      grant = {
        kind: 'mcp_tool',
        server: raw.server.trim(),
        tool: raw.tool.trim(),
        ...(raw.grantedAt !== undefined ? { grantedAt: raw.grantedAt } : {}),
      }
    } else {
      const hostId = raw.hostId === null ? null : raw.hostId.trim()
      const hostName = raw.hostName?.trim() ? { hostName: raw.hostName.trim() } : {}
      const level = upgradeBotGrantLevel(raw.level)
      if (raw.kind === 'computer') {
        grant = { kind: 'computer', hostId, ...hostName, level }
      } else {
        grant = {
          kind: raw.kind,
          hostId,
          ...hostName,
          path: raw.path.trim(),
          ...(raw.name?.trim() ? { name: raw.name.trim() } : {}),
          level,
        }
      }
    }
    if (grant.kind === 'project') {
      // Drop any same-path folder grant so project and folder entries never coexist for one path.
      const folderKey = `folder:${placePathKey(grant)}`
      const existingFolder = byKey.get(folderKey)
      if (existingFolder?.kind === 'folder') {
        byKey.delete(folderKey)
        if (RANK[existingFolder.level] > RANK[grant.level]) {
          grant = { ...grant, level: existingFolder.level }
        }
      }
    } else if (grant.kind === 'folder') {
      const projectKey = `project:${placePathKey(grant)}`
      const existingProject = byKey.get(projectKey)
      if (existingProject?.kind === 'project') {
        if (RANK[grant.level] > RANK[existingProject.level]) {
          byKey.set(projectKey, { ...existingProject, level: grant.level })
        }
        continue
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
 * Normalizes a grant list and collapses duplicate same-path `project` / `folder` entries (including
 * platform-specific path equivalents such as case-insensitive Windows paths) to a single `project`
 * grant without downgrading its level. Parent-folder grants and grants on other hosts stay intact.
 */
export function deduplicateBotGrants(
  grants: readonly unknown[],
  platformOf?: (hostId: string | null) => Platform,
): BotGrant[] {
  const normalized = normalizeBotGrants(grants)
  if (!platformOf) return normalized
  const keyOf = (grant: Extract<BotGrant, { kind: 'project' | 'folder' }>): string =>
    `${grant.hostId ?? ''}:${normalizeBotProjectPath(grant.path, platformOf(grant.hostId))}`

  const projectIndexByKey = new Map<string, number>()
  for (let i = 0; i < normalized.length; i++) {
    const grant = normalized[i]!
    if (grant.kind === 'project') projectIndexByKey.set(keyOf(grant), i)
  }
  if (projectIndexByKey.size === 0) return normalized

  const out = [...normalized]
  const drop = new Set<number>()
  for (let i = 0; i < out.length; i++) {
    const grant = out[i]!
    if (grant.kind === 'project') {
      const winnerIdx = projectIndexByKey.get(keyOf(grant))
      if (winnerIdx !== undefined && winnerIdx !== i) drop.add(i)
      continue
    }
    if (grant.kind !== 'folder') continue
    const projectIdx = projectIndexByKey.get(keyOf(grant))
    if (projectIdx === undefined) continue
    drop.add(i)
    const projectGrant = out[projectIdx]!
    if (projectGrant.kind === 'project' && RANK[grant.level] > RANK[projectGrant.level]) {
      out[projectIdx] = { ...projectGrant, level: grant.level }
    }
  }
  if (drop.size === 0) return out
  return normalizeBotGrants(out.filter((_, index) => !drop.has(index)))
}

/** Visual distinction descriptor for a grant row: distinct icon per kind and neutral detail tag. */
export function botGrantRowDisplay(
  grant: BotGrant,
  options?: { detail?: boolean },
): {
  iconKind: BotGrant['kind']
  badgeKind: 'project' | 'folder' | null
} {
  if (grant.kind === 'project' || grant.kind === 'folder') {
    return {
      iconKind: grant.kind,
      badgeKind: options?.detail ? grant.kind : null,
    }
  }
  return { iconKind: grant.kind, badgeKind: null }
}

/**
 * Resolves the effective permanent level when migrating an exact same-path folder grant to a
 * project grant: preserves at least the existing folder level (no silent downgrade) and flags
 * whether the selected level explicitly raises permissions above the existing folder grant.
 */
export function botTargetAccessMigrationLevel(
  selectedLevel: BotGrantLevel,
  existingFolderGrantLevel?: BotGrantLevel,
): { targetLevel: BotGrantLevel; raisesLevel: boolean } {
  if (!existingFolderGrantLevel) {
    return { targetLevel: selectedLevel, raisesLevel: false }
  }
  const targetLevel = maxGrantLevel(selectedLevel, existingFolderGrantLevel)
  return {
    targetLevel,
    raisesLevel: RANK[targetLevel] > RANK[existingFolderGrantLevel],
  }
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
    if (!isBotPlaceGrant(grant)) continue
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
    if (isBotPlaceGrant(grant)) high = maxLevel(high, grant.level)
  }
  return high
}

/** Where a work session runs: a registered project or a granted folder on a computer. */
export interface BotGrantTarget {
  hostId: string | null
  path: string
  source: 'project' | 'extra_folder'
  /**
   * Authorized enclosing project root path when `source === 'extra_folder'` inherits access
   * from a parent project or computer grant.
   */
  inheritedProjectPath?: string
}

/**
 * The highest level any grant gives the target, or null when none covers it. A computer grant
 * covers its registered projects (and subdirectories explicitly resolved inside them), not
 * arbitrary folders; a one-time grant without a level is read-only.
 */
export function grantLevelForTarget(
  grants: readonly BotGrant[],
  temporary: readonly BotTemporaryGrant[],
  target: BotGrantTarget,
  platform: Platform,
): BotGrantLevel | null {
  const want = normalizeBotProjectPath(target.path, platform)
  const same = (path: string) => normalizeBotProjectPath(path, platform) === want
  const coversFolder = (root: string) => isBotPathEqualOrInside(target.path, root, platform)
  const inheritedProjectKey =
    target.source === 'extra_folder' && target.inheritedProjectPath
      ? normalizeBotProjectPath(target.inheritedProjectPath, platform)
      : ''
  const inheritedValid =
    inheritedProjectKey !== '' &&
    isBotPathEqualOrInside(target.path, target.inheritedProjectPath!, platform)
  const sameInheritedProject = (path: string) =>
    inheritedValid && normalizeBotProjectPath(path, platform) === inheritedProjectKey
  let level: BotGrantLevel | null = null
  for (const grant of grants) {
    if (!isBotPlaceGrant(grant) || grant.hostId !== target.hostId) continue
    if (target.source === 'extra_folder') {
      if (grant.kind === 'folder' && coversFolder(grant.path)) {
        level = maxLevel(level, grant.level)
      } else if (
        grant.kind === 'project' &&
        (inheritedValid ? sameInheritedProject(grant.path) : coversFolder(grant.path))
      ) {
        level = maxLevel(level, grant.level)
      } else if (inheritedValid && grant.kind === 'computer') {
        level = maxLevel(level, grant.level)
      }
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
        : (once.folderPaths ?? []).some(coversFolder) ||
          (inheritedValid
            ? once.projectMode === 'all_projects' || once.projectPaths.some(sameInheritedProject)
            : once.projectPaths.some(coversFolder))
    if (covers) level = maxLevel(level, once.level ?? 'read')
  }
  return level
}

/** Who asked for a piece of work, which sets how high it may go. */
export type BotEntry =
  | { kind: 'owner' }
  | { kind: 'external'; maxLevel?: BotGrantLevel }
  | { kind: 'handoff'; callerLevel: BotGrantLevel; origin?: BotWorkOrigin }

/**
 * 返回任务来源入口允许的最高权限级别：主人及定时任务为 full，外部渠道与 Webhook 按用户配置的 `maxLevel`（缺省 read，可放开至 full），Bot 交接不超过调用方级别。
 */
export function entryCeiling(entry: BotEntry): BotGrantLevel {
  if (entry.kind === 'owner') return 'full'
  if (entry.kind === 'handoff') return entry.callerLevel
  return entry.maxLevel ?? 'read'
}

/** Whether a request source is the owner speaking, as opposed to someone else's text. */
export function isOwnerBotSource(kind: BotRequestSourceKind): boolean {
  return kind === 'main' || kind === 'mention' || kind === 'routine'
}

/**
 * Whether a Bot work source originates from a trusted owner-owned execution path (`main`,
 * `handoff`, or `routine`) rather than an external channel or webhook. Callers must still pair
 * this with outside/untrusted-origin checks so outside-held sessions never bypass scope gates.
 */
export function isTrustedBotWorkSource(kind: BotRequestSourceKind | undefined): boolean {
  return kind === 'main' || kind === 'handoff' || kind === 'routine'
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
  if (grant.kind === 'mcp_tool') {
    return !hasBotMcpToolGrant(holderGrants, grant.server, grant.tool)
  }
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
    const platform =
      grant.kind === 'ssh' || grant.kind === 'mcp_tool' ? 'linux' : platformOfHost(grant.hostId)
    if (grantNotHeldBy(grant, holderGrants, platform)) out.push(i)
  }
  return out
}

/** Whether `grants` contains an exact persistent MCP tool grant for `(server, tool)`. */
export function hasBotMcpToolGrant(
  grants: readonly BotGrant[],
  server: string,
  tool: string,
): boolean {
  const wantServer = server.trim()
  const wantTool = tool.trim()
  if (!wantServer || !wantTool) return false
  return grants.some(
    (grant) => grant.kind === 'mcp_tool' && grant.server === wantServer && grant.tool === wantTool,
  )
}

/** Returns the Bot's persistent MCP tool grants in stored order. */
export function mcpToolGrantsOf(grants: readonly BotGrant[]): BotMcpToolGrant[] {
  return grants.filter((grant): grant is BotMcpToolGrant => grant.kind === 'mcp_tool')
}

/** Adds or refreshes one concrete MCP tool grant in `grants` without disturbing other grants. */
export function addBotMcpToolGrant(
  grants: readonly BotGrant[],
  target: { server: string; tool: string; grantedAt?: number },
): BotGrant[] {
  const next: BotMcpToolGrant = {
    kind: 'mcp_tool',
    server: target.server.trim(),
    tool: target.tool.trim(),
    ...(target.grantedAt !== undefined ? { grantedAt: target.grantedAt } : {}),
  }
  return normalizeBotGrants([...grants, next])
}

/** Removes the matching concrete MCP tool grant from `grants`, leaving all others untouched. */
export function removeBotMcpToolGrant(
  grants: readonly BotGrant[],
  server: string,
  tool: string,
): BotGrant[] {
  const wantServer = server.trim()
  const wantTool = tool.trim()
  return grants.filter(
    (grant) => grant.kind !== 'mcp_tool' || grant.server !== wantServer || grant.tool !== wantTool,
  )
}
