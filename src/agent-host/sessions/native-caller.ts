// Pure helpers for persisted/live permission mode rank extraction, top-level native/unranked
// handoff caller permission derivation (#13319), and Bot workspace `additionalDirectories`
// resolution (#13521).

import { harnessOf, type AgentId } from '@shared/agents'
import {
  grantLevelOfWorkflowPermission,
  minGrantLevel,
  requestedModeGrantLevel,
  scopeOfLevel,
} from '@shared/bot-grants'
import type { BotGrantLevel } from '@shared/bots'
import {
  CODEX_COLLABORATION_OPTION_ID,
  effectiveModeOf,
  isReadOnlyModeValue,
  modeOptionIdFor,
  type ModeRank,
  type TaskPermissionPolicy,
} from '@shared/permission-modes'
import type { Platform } from '@shared/platform'
import type { PermissionScope } from '@shared/routines'
import { piPermissionModesEnabled, type HostSettings } from '@shared/settings'
import type { ConfigOption, ToolEntry } from '@shared/thread'
import type { AgentOptionsStore } from '../agent-options'
import { isInside, pathKey, samePath } from '../paths'
import { withinResolvedScope } from '../routines/scope'
import { SYNTHETIC_MODE_ID } from '../session-updates'
import {
  FULL_ACCESS_RANK,
  isRanked,
  modeRank,
  starterRank,
  unrankedModeAllowed,
} from '../started-mode'
import type { SessionRecord } from '../storage'
import type { TurnOrigin } from '../turn-origin'
import { isSyntheticOnlyConfig } from './config-values'
import type { BotWorkPermissionReason, BotWorkPermissionSnapshot } from './deps'
import { isTakeoverCarry } from './fork'
import type { Live } from './live'
import { hasActiveWorktree, workDir } from './worktree-records'

/**
 * The options a session goes on with: those saved for it or, when its agent was just switched and
 * has not opened a session yet, those chosen with the switch. Its fallbacks do not count, as the
 * new agent's own settings come before them.
 */
function savedValuesOf(
  record: Pick<SessionRecord, 'config' | 'carry'>,
): Readonly<Record<string, unknown>> | undefined {
  if (record.config || !isTakeoverCarry(record.carry)) return record.config
  return record.carry.values
}

/** Looks up the cached permission mode option id for an unranked agent; null for ranked agents. */
export function cachedModeIdOf(
  agentId: AgentId,
  options: Pick<AgentOptionsStore, 'get'> | undefined,
): string | null | undefined {
  return modeOptionIdFor(agentId) === null
    ? options?.get(agentId)?.config.find((o) => o.category === 'mode')?.id
    : null
}

/** Reads the permission mode string persisted for a session, if any. */
export function storedModeOfRecord(
  record: Pick<SessionRecord, 'agentId' | 'config' | 'carry'>,
  cachedModeId: string | null | undefined,
): string | undefined {
  const mode = storedModeIn(record, cachedModeId)
  const maxRank = record.config ? undefined : record.carry?.maxRank
  if (mode === undefined || maxRank === undefined) return mode
  // The switch opens in a narrower mode than one past its limit.
  const harness = harnessOf(record.agentId)
  const within = isRanked(harness)
    ? (modeRank(harness, mode) ?? FULL_ACCESS_RANK) <= maxRank
    : unrankedModeAllowed(mode, maxRank, record.agentId)
  return within ? mode : undefined
}

function storedModeIn(
  record: Pick<SessionRecord, 'agentId' | 'config' | 'carry'>,
  cachedModeId: string | null | undefined,
): string | undefined {
  const saved = savedValuesOf(record)
  if (!saved) return undefined
  const knownId = modeOptionIdFor(record.agentId)
  const fromKnown = knownId !== null ? saved[knownId] : undefined
  if (typeof fromKnown === 'string') return fromKnown
  const fromSynthetic = saved[SYNTHETIC_MODE_ID]
  if (typeof fromSynthetic === 'string') return fromSynthetic
  const fromCached = cachedModeId ? saved[cachedModeId] : undefined
  return typeof fromCached === 'string' ? fromCached : undefined
}

/** Reads the saved mode rank of a session and reports whether a mode key was persisted. */
export function savedModeRankOfRecord(
  record: Pick<SessionRecord, 'agentId' | 'config' | 'carry'>,
  settings: HostSettings,
  cachedModeId: string | null | undefined,
): { hasMode: boolean; rank: ModeRank | null } {
  const harness = harnessOf(record.agentId)
  const saved = savedValuesOf(record)
  const piNative = harness === 'pi' && !piPermissionModesEnabled(settings)
  if (!saved) return { hasMode: false, rank: isRanked(harness) && !piNative ? 1 : null }
  const rawMode = storedModeOfRecord(record, cachedModeId)
  const planning =
    rawMode === 'plan' || (harness === 'codex' && saved[CODEX_COLLABORATION_OPTION_ID] === 'plan')
  const hasMode = rawMode !== undefined || planning
  if (piNative && rawMode === undefined) return { hasMode, rank: null }
  if (!isRanked(harness)) return { hasMode, rank: planning ? 1 : null }
  return { hasMode, rank: starterRank(harness, rawMode, planning) }
}

/** Resolves `starterRank` from a session's live or restored `ConfigOption[]`. */
export function starterRankFromConfig(
  agentId: AgentId,
  config: readonly ConfigOption[],
  settings: HostSettings,
): ModeRank | null {
  const harness = harnessOf(agentId)
  const effective = effectiveModeOf(agentId, config)
  if (harness === 'pi' && effective === null && !piPermissionModesEnabled(settings)) {
    return null
  }
  if (!isRanked(harness)) {
    // Unranked agents in an explicit plan mode (e.g. OpenCode/Cline `plan`) stay capped to rank 1.
    return effective?.planning ? 1 : null
  }
  return starterRank(harness, effective?.value, effective?.planning === true)
}

export interface NativeCallerLevelInput {
  record: Pick<
    SessionRecord,
    | 'agentId'
    | 'origin'
    | 'parentId'
    | 'startedBy'
    | 'remoteStartedBy'
    | 'side'
    | 'startedOutside'
    | 'bot'
    | 'config'
    | 'carry'
    | 'permissionPolicy'
  > | null
  prepared: boolean
  liveConfig: readonly ConfigOption[] | null
  cachedModeId: string | null | undefined
  settings: HostSettings
  turnOrigin: TurnOrigin
  outsideHeld: boolean
  botTurn: boolean
  routineScope: PermissionScope | null
  hasStartedMode: boolean
  taskPermission: TaskPermissionPolicy | null
  isReadOnlyOrPlan: boolean
}

/**
 * Resolves the effective `handoff_to_bot` caller permission level for a verified top-level user
 * session whose `starterRank()` intentionally returns `null`:
 * - Top-level Pi sessions running with default `agents.pi.permissionModes !== true` and no active
 *   or persisted explicit mode option (matching `start_session` child inheritance).
 * - Top-level non-plan user sessions on unranked harnesses (e.g. OpenCode `build` or Kimi
 *   `auto`/`yolo`), mapped through any explicit mode ceiling on that harness.
 *
 * Strictly returns `null` (fail-closed) for ranked harnesses, Pi with `permissionModes: true`,
 * derived/child/Bot/routine/task/side/outside/restricted sessions, or any active read-only/plan
 * restriction.
 */
export function resolveNativeCallerLevel(input: NativeCallerLevelInput): BotGrantLevel | null {
  const { record } = input
  if (!record || input.prepared) return null
  if (record.origin !== 'user') return null
  if (
    record.parentId !== null ||
    record.startedBy !== undefined ||
    record.remoteStartedBy !== undefined ||
    record.side !== undefined ||
    record.startedOutside === true ||
    record.bot !== undefined
  ) {
    return null
  }
  if (
    input.turnOrigin === 'outside' ||
    input.outsideHeld ||
    input.botTurn ||
    input.routineScope !== null ||
    input.hasStartedMode ||
    input.isReadOnlyOrPlan
  ) {
    return null
  }

  const policy = input.taskPermission ?? record.permissionPolicy ?? null
  if (policy?.readOnly === true) return 'read'
  const policyCap: BotGrantLevel | null =
    policy?.level != null || policy?.ceiling != null
      ? minGrantLevel(
          policy.level != null ? grantLevelOfWorkflowPermission(policy.level) : 'full',
          policy.ceiling != null ? grantLevelOfWorkflowPermission(policy.ceiling) : null,
        )
      : null

  const harness = harnessOf(record.agentId)
  const hasLiveConfig = input.liveConfig !== null && !isSyntheticOnlyConfig(input.liveConfig)
  const liveEffective = hasLiveConfig ? effectiveModeOf(record.agentId, input.liveConfig!) : null
  const storedMode = storedModeOfRecord(record, input.cachedModeId)

  if (harness === 'pi' && !piPermissionModesEnabled(input.settings)) {
    if (hasLiveConfig) {
      if (liveEffective !== null) return null
    } else if (storedMode !== undefined) {
      return null
    }
    return policyCap ?? 'full'
  }

  if (isRanked(harness)) return null

  const rawMode = hasLiveConfig ? liveEffective?.value : storedMode
  if (typeof rawMode === 'string' && rawMode.trim() !== '') {
    const trimmed = rawMode.trim()
    if (isReadOnlyModeValue(trimmed) || trimmed.toLowerCase() === 'plan') {
      return 'read'
    }
    const modeLevel = requestedModeGrantLevel(record.agentId, trimmed)
    if (modeLevel !== null) {
      return minGrantLevel(modeLevel, policyCap)
    }
  }
  return policyCap ?? 'full'
}

/**
 * Merges a local writable non-worktree `bot_work` session's granted `botWriteRoots` into
 * `additionalDirectories` so agent sandboxes (Claude Code, Codex, Pi, ACP harnesses with
 * `additionalDirectories`) allow writes into granted non-Git projects and extra folders.
 * Read-only, worktree, and cross-host `bot_work` sessions never receive extra write directories.
 */
export function resolveBotWorkspaceAdditionalDirectories(params: {
  record: Pick<
    SessionRecord,
    'origin' | 'worktree' | 'bot' | 'botWorkPermission' | 'permissionPolicy'
  >
  cwd: string
  extraRoots: readonly string[]
  botWriteRoots: readonly string[]
  routineScopeLevel: PermissionScope['level'] | null
  isReadOnlyOrPlan: boolean
  platform: Platform
}): string[] {
  const { record, cwd, extraRoots, botWriteRoots, routineScopeLevel, isReadOnlyOrPlan, platform } =
    params
  const merged: string[] = [...extraRoots]
  const isLocalNonWorktreeBotWork =
    record.origin === 'bot_work' &&
    !hasActiveWorktree(record.worktree) &&
    record.bot !== undefined &&
    (record.bot.homeHostId === undefined || record.bot.homeHostId === null)
  if (!isLocalNonWorktreeBotWork || botWriteRoots.length === 0) {
    return merged
  }
  if (
    routineScopeLevel === 'read' ||
    record.botWorkPermission?.level === 'read' ||
    record.permissionPolicy?.level === 'ask' ||
    isReadOnlyOrPlan
  ) {
    return merged
  }

  const seen = new Set(merged.map((dir) => pathKey(dir, platform)))
  for (const raw of botWriteRoots) {
    const trimmed = raw.trim()
    if (!trimmed) continue
    if (cwd && (samePath(trimmed, cwd, platform) || isInside(trimmed, cwd, platform))) continue
    const key = pathKey(trimmed, platform)
    if (seen.has(key)) continue
    seen.add(key)
    merged.push(trimmed)
  }
  return merged
}

/** Classifies a pending Bot work session request and whether the Bot is forbidden to self-approve it. */
export function buildBotWorkPermissionSnapshot(params: {
  live: Pick<Live, 'id' | 'record' | 'routineScope'>
  requestId: string
  tool: ToolEntry | undefined
  permission: NonNullable<ToolEntry['permission']>
  mcpTool?: { server: string; tool: string } | null
  hostId: string | null
  platform: Platform
  defaultTitle: string
  readRoots: readonly string[]
  writeRoots: readonly string[]
}): BotWorkPermissionSnapshot | null {
  const {
    live,
    requestId,
    tool,
    permission,
    mcpTool,
    hostId,
    platform,
    defaultTitle,
    readRoots,
    writeRoots,
  } = params
  const bot = live.record.bot
  if (!bot) return null
  const toolKind = tool?.toolKind ?? 'other'
  const locations = tool?.locations ?? []
  let reason: BotWorkPermissionReason
  let requiresUser: boolean
  if (permission.questions && permission.questions.length > 0) {
    reason = 'question'
    requiresUser = false
  } else if (permission.plan !== undefined) {
    reason = 'plan'
    requiresUser = false
  } else if (permission.elicitation) {
    reason = 'elicitation'
    requiresUser = true
  } else if (permission.risky || (permission.risk && permission.risk !== 'safe')) {
    reason = 'risky'
    requiresUser = true
  } else {
    const policyLevel = live.record.permissionPolicy?.level ?? null
    const effectiveScope =
      live.routineScope ??
      (policyLevel !== null
        ? scopeOfLevel(
            policyLevel === 'full-access' || policyLevel === 'auto'
              ? 'commands'
              : policyLevel === 'accept-edits'
                ? 'write'
                : 'read',
          )
        : null)
    const scopeOptions = writeRoots.length > 0 ? { writeRoots } : undefined
    const inGrant =
      effectiveScope !== null &&
      withinResolvedScope(
        effectiveScope,
        workDir(live.record),
        { toolKind, locations: locations.map((loc) => loc.path) },
        platform,
        readRoots,
        scopeOptions,
      )
    if (!inGrant) {
      const outsidePath =
        locations.length > 0 &&
        effectiveScope !== null &&
        withinResolvedScope(
          { ...effectiveScope, level: 'commands', web: true },
          workDir(live.record),
          { toolKind, locations: locations.map((loc) => loc.path) },
          platform,
          readRoots,
          scopeOptions,
        ) === false
      reason = outsidePath ? 'outside_scope' : 'above_grant'
      requiresUser = true
    } else {
      reason = 'other'
      requiresUser = false
    }
  }
  if (permission.mustAsk) requiresUser = true
  return {
    workSessionId: live.id,
    botId: bot.botId,
    ...(bot.requestId ? { botRequestId: bot.requestId } : {}),
    requestId,
    toolEntryId: tool?.id ?? '',
    toolTitle: tool?.title ?? defaultTitle,
    toolKind,
    agentId: live.record.agentId,
    hostId,
    hostName: null,
    projectPath: live.record.projectPath,
    locations,
    ...(tool?.rawInput !== undefined ? { rawInput: tool.rawInput } : {}),
    permission,
    reason,
    requiresUser,
    ...(mcpTool ? { mcpTool } : {}),
  }
}
