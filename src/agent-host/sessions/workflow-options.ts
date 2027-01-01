// The options and permission a workflow run starts with.

import {
  type TaskPermissionPolicy,
  explicitTaskPermission,
  modeOptionIdFor,
  CODEX_COLLABORATION_OPTION_ID,
  type WorkflowPermissionMode,
  captureTaskPermissionFromConfig,
} from '@shared/permission-modes'
import { type ConfigOption, type AgentId, harnessOf } from '@shared/thread'
import { encodedWorkflowProviderChoice } from './provider-switch'
import { startModeIn } from '../agent-options'
import { isRanked } from '../started-mode'
import { workflowOptionsFromConfig } from '../workflow/host-agents'
import type { SessionRecord } from '../storage'
import { SYNTHETIC_MODE_ID } from '../session-updates'
import type { Live } from './live'
import type { SessionManagerDeps } from './deps'

/** What it needs of the session manager. */
export interface WorkflowOptionsHost {
  readonly deps: SessionManagerDeps
  readonly live: Map<string, Live>
  readonly records: Map<string, SessionRecord>
  recordOf(sessionId: string): SessionRecord
  toolConfig(record: SessionRecord): Promise<ConfigOption[]>
}

/** Resolves what a workflow's sessions start with. */
export class WorkflowOptions {
  constructor(private readonly host: WorkflowOptionsHost) {}

  /** Remembered `model` and `thought_level` values for `agentId`, excluding per-model extras. */
  rememberedModelOptions(agentId: AgentId): Record<string, string | boolean> {
    const entry = this.host.deps.options?.get(agentId)
    if (!entry) return {}
    const allowed = new Set(
      [...entry.config, ...Object.values(entry.levels)]
        .filter((o) => o.category === 'model' || o.category === 'thought_level')
        .map((o) => o.id),
    )
    const options: Record<string, string | boolean> = {}
    for (const [id, value] of Object.entries(entry.remembered)) {
      if (allowed.has(id)) options[id] = value
    }
    return options
  }

  /**
   * The model and level a session the caller starts with `agentId` takes when the caller names
   * none: with the caller's agent its own, with another the ones New session remembers.
   */
  carriedOptions(callerId: string, agentId: AgentId): Record<string, string | boolean> {
    const caller = this.host.recordOf(callerId)
    if (agentId !== caller.agentId) return this.rememberedModelOptions(agentId)
    const options: Record<string, string | boolean> = {}
    const config = this.host.live.get(callerId)?.thread.session.config ?? []
    for (const option of config) {
      if (option.category !== 'model' && option.category !== 'thought_level') continue
      options[option.id] = option.value
    }
    return options
  }

  /**
   * Resolves the agent's default permission mode as an inherited `TaskPermissionPolicy` for
   * workflow steps when no parent or explicit mode applies: Settings > Harness > New session mode
   * first, then the last non-plan mode remembered for that agent.
   */
  workflowDefaultPermission(agentId: AgentId): TaskPermissionPolicy | null {
    const configured = startModeIn(this.host.deps.settings(), agentId)
    if (configured !== undefined) {
      const policy = explicitTaskPermission({ agentId, mode: configured })
      return policy ? { ...policy, source: 'inherited' } : null
    }
    const remembered = this.host.deps.options?.rememberedOf(agentId)
    if (!remembered) return null
    const knownId = modeOptionIdFor(agentId)
    const cachedModeId =
      knownId === null
        ? this.host.deps.options?.get(agentId)?.config.find((o) => o.category === 'mode')?.id
        : null
    const rawMode =
      (knownId !== null && typeof remembered[knownId] === 'string'
        ? remembered[knownId]
        : undefined) ??
      (typeof remembered[SYNTHETIC_MODE_ID] === 'string'
        ? remembered[SYNTHETIC_MODE_ID]
        : undefined) ??
      (cachedModeId && typeof remembered[cachedModeId] === 'string'
        ? remembered[cachedModeId]
        : undefined)
    if (rawMode === undefined || rawMode === 'plan') return null
    const policy = explicitTaskPermission({ agentId, mode: rawMode })
    return policy ? { ...policy, source: 'inherited' } : null
  }

  /**
   * Recovers an inherited `TaskPermissionPolicy` directly from `record.config` when neither live
   * session options nor cached agent option definitions are populated yet.
   */
  private taskPermissionFromRecord(record: SessionRecord): TaskPermissionPolicy | null {
    const saved = record.config
    if (!saved) return null
    const knownId = modeOptionIdFor(record.agentId)
    const cachedModeId =
      knownId === null
        ? this.host.deps.options?.get(record.agentId)?.config.find((o) => o.category === 'mode')?.id
        : null
    const rawMode =
      (knownId !== null && typeof saved[knownId] === 'string' ? saved[knownId] : undefined) ??
      (typeof saved[SYNTHETIC_MODE_ID] === 'string' ? saved[SYNTHETIC_MODE_ID] : undefined) ??
      (cachedModeId && typeof saved[cachedModeId] === 'string' ? saved[cachedModeId] : undefined)
    if (rawMode === undefined) return null
    const harness = harnessOf(record.agentId)
    const planning =
      rawMode === 'plan' || (harness === 'codex' && saved[CODEX_COLLABORATION_OPTION_ID] === 'plan')
    if (planning) {
      return isRanked(harness)
        ? { source: 'inherited', level: 'ask', agentId: record.agentId }
        : null
    }
    const policy = explicitTaskPermission({ agentId: record.agentId, mode: rawMode })
    return policy ? { ...policy, source: 'inherited' } : null
  }

  /**
   * Captures the effective permission policy from `sourceSessionId` for a workflow task started
   * from it, reading live memory, stored thread config, persisted `record.config`, or falling back
   * to Settings > Harness > New session mode when no session-specific mode is recorded.
   */
  async workflowPermission(sourceSessionId: string): Promise<TaskPermissionPolicy | null> {
    const live = this.host.live.get(sourceSessionId)
    const record = live?.record ?? this.host.records.get(sourceSessionId)
    if (!record) return null
    // Respect active Kettu scope gates on Bot main sessions so workflows never widen beyond them.
    if (record.origin === 'bot_main') {
      const scope =
        live !== undefined
          ? live.routineScope
          : record.bot?.botId && !record.botModeChosen
            ? (this.host.deps.botMainScope?.(record.bot.botId, record.agentId, record.id) ?? null)
            : null
      if (scope) {
        const level: WorkflowPermissionMode =
          scope.level === 'commands' ? 'auto' : scope.level === 'edit' ? 'accept-edits' : 'ask'
        return { source: 'inherited', level, agentId: record.agentId }
      }
    }
    const config = await this.host.toolConfig(record)
    const fromConfig = captureTaskPermissionFromConfig(record.agentId, config, 'inherited')
    if (fromConfig !== null) return fromConfig
    const fromRecord = this.taskPermissionFromRecord(record)
    if (fromRecord !== null) return fromRecord
    const existingPolicy = live?.taskPermission ?? record.permissionPolicy ?? null
    if (existingPolicy !== null) return { ...existingPolicy, source: 'inherited' }
    if (record.origin === 'user' || record.origin === 'bot_main') {
      return this.workflowDefaultPermission(record.agentId)
    }
    return null
  }

  /**
   * The model and reasoning-effort options inherited from `sourceSessionId` for a workflow step
   * starting on `targetAgentId`. Reads memory when live and falls back to the stored thread when
   * closed; cross-agent starts only inherit the source model when `targetAgentId` offers it.
   */
  async workflowOptions(
    sourceSessionId: string,
    targetAgentId: AgentId,
  ): Promise<Record<string, string | boolean>> {
    const record =
      this.host.live.get(sourceSessionId)?.record ?? this.host.records.get(sourceSessionId)
    if (!record) return {}
    const rawConfig = await this.host.toolConfig(record)
    const encodedProvider = encodedWorkflowProviderChoice(
      record,
      rawConfig,
      this.host.deps.agentProviders,
    )
    const config = encodedProvider
      ? rawConfig.map((o) =>
          o.category === 'model' && o.type === 'select' ? { ...o, value: encodedProvider } : o,
        )
      : rawConfig
    return workflowOptionsFromConfig(
      record.agentId,
      config,
      encodedProvider ?? record.model ?? null,
      targetAgentId,
      this.host.deps.options?.get(targetAgentId) ?? null,
    )
  }
}
