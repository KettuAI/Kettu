// How far a session may go: its mode, rank and access.

import { isFullAccessMode } from '@shared/agents'
import {
  effectiveModeOf,
  isReadOnlyModeValue,
  CODEX_COLLABORATION_OPTION_ID,
  workflowPermissionRank,
} from '@shared/permission-modes'
import { isPluginStarter } from '@shared/plugins'
import { isExternalStarter } from '@shared/external-mcp'
import { pluginOfCaller } from '@shared/plugin-caller'
import type { BotGrantLevel } from '@shared/bots'
import type { SshSessionMode } from '../ssh/policy'
import { type ConfigOption, type AgentId, harnessOf } from '@shared/thread'
import {
  type ModeRank,
  isRanked,
  isUnrankedFullAccessMode,
  starterRank,
  FULL_ACCESS_RANK,
} from '../started-mode'
import type { GateAction, GateDecision, AccessTier } from '../permission-gates'
import type { TurnOrigin } from '../turn-origin'
import type { SessionRecord } from '../storage'
import type { Live } from './live'
import type { SessionManagerDeps } from './deps'
import { isExternalBotSource } from './bot-sessions'
import type { OutsideTurns } from './outside-turns'
import {
  resolveNativeCallerLevel,
  cachedModeIdOf as resolveCachedModeIdOf,
  savedModeRankOfRecord as resolveSavedModeRankOfRecord,
  starterRankFromConfig as resolveStarterRankFromConfig,
  storedModeOfRecord,
} from './native-caller'

/** What it needs of the session manager. */
export interface AccessRanksHost {
  readonly live: Map<string, Live>
  readonly records: Map<string, SessionRecord>
  readonly deps: SessionManagerDeps
  readonly outsideTurns: OutsideTurns
  turnOrigin(sessionId: string): TurnOrigin
  recordOf(sessionId: string): SessionRecord
  toolConfig(record: SessionRecord): Promise<ConfigOption[]>
  isOwnerDirectBotMain(sessionId: string): boolean
  rootOf(live: Live): Live | null
  gate(sessionId: string, action: GateAction): GateDecision
  agentName(sessionId: string): string
}

/** Ranks what a session is allowed, for itself and for what it starts. */
export class AccessRanks {
  constructor(private readonly host: AccessRanksHost) {}

  /** Effective handoff caller permission level for verified top-level native/unranked user sessions. */
  nativeCallerLevel(sessionId: string): BotGrantLevel | null {
    if (!sessionId || isPluginStarter(sessionId) || isExternalStarter(sessionId)) return null
    const live = this.host.live.get(sessionId)
    const record = live?.record ?? this.host.records.get(sessionId) ?? null
    if (!record) return null
    return resolveNativeCallerLevel({
      record,
      prepared: Boolean(live?.prepared),
      liveConfig: live ? live.thread.session.config : null,
      cachedModeId: this.cachedModeIdOf(record.agentId),
      settings: this.host.deps.settings(),
      turnOrigin: this.host.turnOrigin(sessionId),
      outsideHeld: live !== undefined && this.host.outsideTurns.isHeld(live),
      botTurn: live?.botTurn === true,
      routineScope: live?.routineScope ?? null,
      hasStartedMode: live?.startedMode != null,
      taskPermission: live?.taskPermission ?? null,
      isReadOnlyOrPlan: this.isReadOnlyOrPlanMode(sessionId),
    })
  }

  private cachedModeIdOf(agentId: AgentId): string | null | undefined {
    return resolveCachedModeIdOf(agentId, this.host.deps.options)
  }

  /** Reads the saved mode rank from `record.config` and reports whether a mode key was persisted. */
  savedModeRankOfRecord(record: SessionRecord): {
    hasMode: boolean
    rank: ModeRank | null
  } {
    return resolveSavedModeRankOfRecord(
      record,
      this.host.deps.settings(),
      this.cachedModeIdOf(record.agentId),
    )
  }

  /** Restores permission mode rank from a persisted session record's `config` field. */
  starterRankFromRecord(record: SessionRecord): ModeRank | null {
    return this.savedModeRankOfRecord(record).rank
  }

  starterRankFromConfig(agentId: AgentId, config: readonly ConfigOption[]): ModeRank | null {
    return resolveStarterRankFromConfig(agentId, config, this.host.deps.settings())
  }

  /** Reads `starterRank` from memory when live, or from the stored thread when closed. */
  async resolvedStarterRank(sessionId: string): Promise<ModeRank | null> {
    const record = this.host.recordOf(sessionId)
    const config = await this.host.toolConfig(record)
    return this.starterRankFromConfig(record.agentId, config)
  }

  /** Whether the session's current effective permission mode is read-only or plan. */
  isReadOnlyOrPlanMode(sessionId: string): boolean {
    const live = this.host.live.get(sessionId)
    const record = live?.record ?? this.host.records.get(sessionId)
    if (!record) return true
    if (live) {
      const effective = effectiveModeOf(record.agentId, live.thread.session.config)
      if (!effective) return false
      return effective.planning || isReadOnlyModeValue(effective.value)
    }
    const saved = record.config
    if (!saved) return false
    const harness = harnessOf(record.agentId)
    const rawMode = this.storedModeOf(record)
    const planning =
      rawMode === 'plan' || (harness === 'codex' && saved[CODEX_COLLABORATION_OPTION_ID] === 'plan')
    return planning || (rawMode !== undefined && isReadOnlyModeValue(rawMode))
  }

  /** The permission mode a session's stored options hold, for a session with no live mode yet. */
  private storedModeOf(record: SessionRecord): string | undefined {
    return storedModeOfRecord(record, this.cachedModeIdOf(record.agentId))
  }

  /**
   * Whether the session's agent may apply non-sensitive Kettu configuration directly (leaving an
   * inline Undo record instead of a confirmation card): a top-level user session or an
   * owner-direct `bot_main` chat whose current mode is not read-only or plan, and not running an
   * external channel or inter-session turn. Derived sessions, `bot_work`, external channels,
   * workflow steps, routines, and read-only/plan sessions always ask in a card.
   */
  directConfigAccess(sessionId: string): boolean {
    if (this.host.deps.settings().strictPermissions === true) return false
    const record = this.host.live.get(sessionId)?.record ?? this.host.records.get(sessionId)
    if (!record) return false
    const allowed =
      (record.origin === 'user' &&
        !record.parentId &&
        !record.startedBy &&
        !record.remoteStartedBy) ||
      this.host.isOwnerDirectBotMain(sessionId)
    if (!allowed) return false
    if (this.host.turnOrigin(sessionId) !== 'owner') return false
    return !this.isReadOnlyOrPlanMode(sessionId)
  }

  /**
   * Whether the session may skip non-dangerous surface confirmation cards (user-opened tabs,
   * external browser profile switch, user-opened terminals, simulators, and non-blocked Computer
   * Use apps) while Strict permissions is off. Never bypasses read-only/plan mode, external
   * channels/webhooks, unattended routines, physical devices, or local file uploads.
   */
  relaxedSurfaceAccess(sessionId: string): boolean {
    if (this.host.deps.settings().strictPermissions === true) return false
    const record = this.host.live.get(sessionId)?.record ?? this.host.records.get(sessionId)
    if (!record || record.origin === 'routine') return false
    if (this.requiresStrictBrowserOrigins(sessionId)) return false
    return !this.isReadOnlyOrPlanMode(sessionId)
  }

  /**
   * Whether external `http(s)` browser navigation must stay gated by per-origin confirmation cards
   * for `sessionId` even when Strict permissions is off (external-channel / webhook Bot sessions).
   */
  requiresStrictBrowserOrigins(sessionId: string): boolean {
    const record = this.host.live.get(sessionId)?.record ?? this.host.records.get(sessionId)
    if (!record) return true
    return isExternalBotSource(record.bot?.sourceKind) || this.isChannelTurn(sessionId)
  }

  /** Whether the session's turn came through a channel, a webhook or work either handed on. */
  isChannelTurn(sessionId: string): boolean {
    const origin = this.host.turnOrigin(sessionId)
    return origin === 'owner_channel' || origin === 'outside'
  }

  /**
   * Whether the user picked an unranked session's mode themselves and it is not Full access, so
   * the policy the session started with no longer answers for it.
   */
  policyReplacedByMode(sessionId: string): boolean {
    const record = this.host.recordOf(sessionId)
    if (record.modeChosen !== true || isRanked(harnessOf(record.agentId))) return false
    const config = this.host.live.get(sessionId)?.thread.session.config ?? []
    const mode = effectiveModeOf(record.agentId, config)?.value ?? this.storedModeOf(record)
    return mode === undefined || !isUnrankedFullAccessMode(mode)
  }

  /**
   * Whether an unranked session's start policy still holds beside its `mode`: only while the
   * harness is known to offer no Full access mode, so that Kettu enforces the policy itself, and
   * the user has not picked a mode. A mode menu Kettu cannot read counts as offering one.
   */
  private policyHoldsBesideMode(sessionId: string, mode: string): boolean {
    if (isUnrankedFullAccessMode(mode)) return true
    if (this.policyReplacedByMode(sessionId) || isReadOnlyModeValue(mode)) return false
    const { agentId } = this.host.recordOf(sessionId)
    // The cached menu too: a harness may leave the mode out of a session's own, as when untrusted.
    const choices = [
      ...(this.host.live.get(sessionId)?.thread.session.config ?? []),
      ...(this.host.deps.options?.get(agentId)?.config ?? []),
    ].flatMap((option) => (option.category === 'mode' ? (option.choices ?? []) : []))
    return choices.length > 0 && !choices.some((choice) => isUnrankedFullAccessMode(choice.value))
  }

  /**
   * The session's permission mode on the shared 1..4 scale and whether it plans. A live mode
   * decides; the policy the session started with stands in only before there is one, or as
   * `policyHoldsBesideMode` says. Before an attach, a stored plan mode comes first and the stored
   * mode can only narrow the policy. Null rank when none of them says. A turn someone outside set
   * off, its helpers included, never has more than that turn's level.
   */
  modeRankOf(sessionId: string): { rank: ModeRank | null; planning: boolean } {
    const { rank, planning } = this.ownModeRankOf(sessionId)
    const live = this.host.live.get(sessionId)
    return { rank: this.host.outsideTurns.capRank(live && this.host.rootOf(live), rank), planning }
  }

  private ownModeRankOf(sessionId: string): { rank: ModeRank | null; planning: boolean } {
    const record = this.host.recordOf(sessionId)
    const live = this.host.live.get(sessionId)
    const harness = harnessOf(record.agentId)
    const config = live?.thread.session.config ?? []
    const effective = effectiveModeOf(record.agentId, config)
    if (effective?.planning) return { rank: null, planning: true }
    const liveRank =
      effective !== null
        ? isRanked(harness)
          ? starterRank(harness, effective.value, false)
          : isFullAccessMode(effective.value, record.agentId)
            ? FULL_ACCESS_RANK
            : null
        : null
    const policy = live?.taskPermission ?? record.permissionPolicy ?? null
    const policyRank = policy?.readOnly
      ? 1
      : policy?.level
        ? workflowPermissionRank(policy.level)
        : null
    const capWithCeiling = (value: ModeRank | null): ModeRank | null => {
      if (value === null || !policy?.ceiling || this.policyReplacedByMode(sessionId)) return value
      return Math.min(value, workflowPermissionRank(policy.ceiling)) as ModeRank
    }
    const savedMode = effective === null ? this.storedModeOf(record) : undefined
    // Codex keeps plan apart from its mode. A stored plan also outranks the permission policy.
    if (
      effective === null &&
      (savedMode === 'plan' ||
        (harness === 'codex' && record.config?.[CODEX_COLLABORATION_OPTION_ID] === 'plan'))
    ) {
      return { rank: null, planning: true }
    }
    const savedRank =
      savedMode === undefined
        ? null
        : isRanked(harness)
          ? starterRank(harness, savedMode, false)
          : isFullAccessMode(savedMode, record.agentId)
            ? FULL_ACCESS_RANK
            : null
    if (effective === null && savedMode === undefined) {
      return {
        rank: capWithCeiling(this.policyReplacedByMode(sessionId) ? null : policyRank),
        planning: false,
      }
    }
    const mode = effective?.value ?? savedMode
    const holds =
      isRanked(harness) || (mode !== undefined && this.policyHoldsBesideMode(sessionId, mode))
    const heldRank = holds ? policyRank : null
    if (effective !== null) return { rank: capWithCeiling(liveRank ?? heldRank), planning: false }
    if (policyRank === null || savedRank === null) {
      return { rank: capWithCeiling(savedRank ?? heldRank), planning: false }
    }
    return { rank: capWithCeiling(Math.min(policyRank, savedRank) as ModeRank), planning: false }
  }

  /**
   * The calling session's permission rank on the shared 1..4 scale for Routine direct-apply
   * checks, or null when unranked/unknown (callers fail closed to rank 1). Plugins are governed
   * by their own controls and return `FULL_ACCESS_RANK`, matching `accessTier`.
   */
  sessionPermissionRank(sessionId: string): ModeRank | null {
    if (pluginOfCaller(sessionId) !== null) return FULL_ACCESS_RANK
    if (!this.host.live.has(sessionId) && !this.host.records.has(sessionId)) return null
    const record = this.host.recordOf(sessionId)
    const { rank, planning } = this.modeRankOf(sessionId)
    if (planning || this.isReadOnlyOrPlanMode(sessionId)) return 1
    if (record.origin === 'bot_main') {
      const live = this.host.live.get(sessionId)
      const scope =
        live !== undefined
          ? live.routineScope
          : record.bot?.botId && !record.botModeChosen
            ? (this.host.deps.botMainScope?.(record.bot.botId, record.agentId, record.id) ?? null)
            : null
      if (scope) {
        const scopeRank: ModeRank = scope.level === 'commands' ? 3 : scope.level === 'edit' ? 2 : 1
        return this.host.outsideTurns.capRank(live && this.host.rootOf(live), scopeRank)
      }
    }
    return rank
  }

  /**
   * The tier Kettu's own confirmation cards follow for `sessionId` (see `gateFor`): `full` for
   * Full access; `auto` for a ranked harness's rank 3 mode (Claude Code auto, Codex agent,
   * Antigravity/Pi/omp/Grok auto) while Strict permissions is off and no channel or external Bot
   * work drives the turn; `ask` for everything else, unknown ids and plan mode included.
   * Unranked harnesses only tell Full access from the rest. In Full access a turn that someone
   * else's text set off gets no more than `auto`, or `ask` with Strict permissions on. A plugin's
   * call is let through: the user agreed to the permission it needed when they installed the plugin.
   */
  accessTier(sessionId: string): AccessTier {
    if (pluginOfCaller(sessionId) !== null) return 'full'
    if (!this.host.live.has(sessionId) && !this.host.records.has(sessionId)) return 'ask'
    const { rank, planning } = this.modeRankOf(sessionId)
    if (planning) return 'ask'
    const origin = this.host.turnOrigin(sessionId)
    if (rank === FULL_ACCESS_RANK && origin !== 'outside') return 'full'
    if (this.host.deps.settings().strictPermissions === true) return 'ask'
    if (rank === FULL_ACCESS_RANK) return 'auto'
    const record = this.host.recordOf(sessionId)
    if (rank !== 3 || !isRanked(harnessOf(record.agentId))) return 'ask'
    if (origin === 'owner') return 'auto'
    return origin === 'unattended' && !isExternalBotSource(record.bot?.sourceKind) ? 'auto' : 'ask'
  }

  /** Whether Kettu's gate for `action` lets `sessionId` through without a card. */
  gatePasses(sessionId: string, action: GateAction): boolean {
    return this.host.gate(sessionId, action) === 'allow'
  }

  /** Maps a session's active harness permission mode and origin for Managed SSH policy checks. */
  sshSessionMode(sessionId: string): {
    mode: SshSessionMode
    tier: AccessTier
    unattended: boolean
    outside: boolean
    agentName: string
  } {
    const record = this.host.records.get(sessionId) ?? this.host.live.get(sessionId)?.record
    if (!record) {
      const plugin = pluginOfCaller(sessionId) !== null
      return {
        mode: plugin ? 'full_access' : 'unknown',
        tier: this.accessTier(sessionId),
        unattended: !plugin,
        outside: false,
        agentName: this.host.agentName(sessionId) || 'Agent',
      }
    }
    const agentName = this.host.deps.agents.name(record.agentId)
    const unattended = record.origin === 'routine'
    const outside = this.host.turnOrigin(sessionId) === 'outside'
    const tier = this.accessTier(sessionId)
    const { rank, planning } = this.modeRankOf(sessionId)
    if (planning) return { mode: 'plan', tier, unattended, outside, agentName }
    const mode: SshSessionMode =
      rank === 4
        ? 'full_access'
        : rank === 3 || rank === 2
          ? 'auto'
          : rank === 1
            ? 'ask'
            : 'unknown'
    return { mode, tier, unattended, outside, agentName }
  }

  /**
   * What a session's mode lets its agent do with a terminal the user opened: Full access uses it
   * without asking, planning only reads it. Unranked or policy-governed sessions honor their
   * persisted task permission policy when no live ranked mode is active.
   */
  surfaceAccessOf(sessionId: string): { fullAccess: boolean; planning: boolean } {
    if (pluginOfCaller(sessionId) !== null) return { fullAccess: true, planning: false }
    const { rank, planning } = this.modeRankOf(sessionId)
    if (planning) return { fullAccess: false, planning: true }
    return { fullAccess: rank === FULL_ACCESS_RANK, planning: false }
  }
}
