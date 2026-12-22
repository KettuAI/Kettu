// Shared contract for local `kettu agents` CLI control: settings, ownership identifier,
// RPC request/response payloads, and wait status types.

import type { SessionStatus } from './thread'

/** Stable ownership marker written to `startedBy` for sessions created via `kettu agents`. */
export const CLI_AGENTS_STARTER = 'external:cli'

/** Loopback HTTP RPC path served by `ArtifactService` on its existing internal loopback server. */
export const CLI_AGENTS_PATH = '/cli/agents'

/** Default display label recorded as the sender title for sessions driven by the local CLI. */
export const CLI_AGENTS_DEFAULT_LABEL = 'Kettu CLI'

/** Default and upper-bound timeout (seconds) for `kettu agents wait`. */
export const CLI_AGENTS_DEFAULT_TIMEOUT_SEC = 300
export const CLI_AGENTS_MAX_TIMEOUT_SEC = 86_400

/** Settings stored under `settings.json` -> `cli.agents`. */
export interface CliAgentsSettings {
  /** Opt-in toggle allowing local `kettu agents` CLI commands to control agents (off by default). */
  enabled: boolean
}

/** What runs `kettu agents` on the host's computer; a subcommand and its options follow `args`. */
export interface CliAgentsCommand {
  command: string
  args: string[]
}

/** Settings stored under `settings.json` -> `cli`. */
export interface CliSettings {
  agents: CliAgentsSettings
}

export const DEFAULT_CLI_AGENTS_SETTINGS: CliAgentsSettings = {
  enabled: false,
}

export const DEFAULT_CLI_SETTINGS: CliSettings = {
  agents: { ...DEFAULT_CLI_AGENTS_SETTINGS },
}

export function resolveCliAgentsSettings(
  value?: Partial<CliAgentsSettings> | null,
): CliAgentsSettings {
  return {
    enabled:
      typeof value?.enabled === 'boolean' ? value.enabled : DEFAULT_CLI_AGENTS_SETTINGS.enabled,
  }
}

export function resolveCliSettings(
  value?: { agents?: Partial<CliAgentsSettings> | null } | null,
): CliSettings {
  return {
    agents: resolveCliAgentsSettings(value?.agents),
  }
}

export type CliAgentsErrorCode =
  'disabled' | 'not_allowed' | 'not_found' | 'invalid' | 'busy' | 'unavailable' | 'internal'

export type CliWaitStatus = 'completed' | 'awaiting_permission' | 'held' | 'error' | 'timeout'

export interface CliAgentMode {
  id: string
  name: string
  description: string
}

export interface CliAgentModel {
  id: string
  name: string
  efforts?: string[]
}

export interface CliAgentServiceTier {
  id: string
  name: string
}

export interface CliAgentEntry {
  id: string
  name: string
  harness: string
  status: string
  modes: CliAgentMode[]
  models: CliAgentModel[] | null
  efforts: string[] | null
  serviceTiers?: CliAgentServiceTier[] | null
}

export interface CliRoleEntry {
  id: string
  name: string
  description: string
  agent?: string
  model?: string
  effort?: string
}

export interface CliSessionSummary {
  id: string
  title: string
  agent: string
  status: string
  sessionStatus: SessionStatus
  archived: boolean
  projectPath: string
  updatedAt: string
  createdAt?: string
  mode?: { id: string; name: string } | null
  model?: { id: string; name: string } | null
  effort?: { id: string; name: string } | null
  held?: boolean
  permissionCount?: number
  error?: string | null
  hostId?: string | null
  hostName?: string | null
}

export interface CliHistoryTurn {
  number: number
  agent: string
  user?: string
  reply?: string
  text: string
}

export type CliAgentsRpcRequest =
  | { action: 'status' }
  | { action: 'list'; host?: string; agent?: string }
  | {
      action: 'run'
      project: string
      agent: string
      prompt: string
      model?: string
      effort?: string
      mode?: string
      title?: string
      host?: string
    }
  | {
      action: 'send'
      id: string
      prompt: string
      now?: boolean
      host?: string
    }
  | {
      action: 'wait'
      id: string
      turn?: number
      timeoutSec?: number
      host?: string
    }
  | {
      action: 'show'
      id: string
      host?: string
    }
  | {
      action: 'history'
      id: string
      before?: number
      limit?: number
      host?: string
    }
  | {
      action: 'sessions'
      project?: string
      query?: string
      archived?: boolean
      limit?: number
      host?: string
    }

export interface CliStatusResult {
  enabled: boolean
}

export interface CliListResult {
  hostId: string | null
  hostName: string | null
  agents: CliAgentEntry[]
  roles: CliRoleEntry[]
}

export interface CliRunResult {
  id: string
  turn: number
  title: string
  agent: string
  status: string
  sessionStatus: SessionStatus
  projectPath: string
  mode: { id: string; name: string } | null
  model: { id: string; name: string } | null
  effort: { id: string; name: string } | null
  held: boolean
  modeLowered: boolean
  hostId: string | null
  hostName: string | null
}

export interface CliSendResult {
  id: string
  delivered: 'sent' | 'queued' | 'steered' | 'interrupted'
  reason?: string
  turn: number
  hostId: string | null
  hostName: string | null
}

export interface CliWaitResult {
  id: string
  status: CliWaitStatus
  sessionStatus: SessionStatus | null
  turn: number | null
  totalTurns: number
  permissionCount: number
  held: boolean
  reply: string | null
  error: string | null
  updatedAt: string | null
  hostId: string | null
  hostName: string | null
}

export interface CliShowResult {
  id: string
  title: string
  agent: string
  status: string
  sessionStatus: SessionStatus
  archived: boolean
  held: boolean
  permissionCount: number
  projectPath: string
  mode: { id: string; name: string } | null
  model: { id: string; name: string } | null
  effort: { id: string; name: string } | null
  totalTurns: number
  reply: string | null
  error: string | null
  updatedAt: string
  hostId: string | null
  hostName: string | null
}

export interface CliHistoryResult {
  id: string
  totalTurns: number
  moreBefore: number | null
  turns: CliHistoryTurn[]
  hostId: string | null
  hostName: string | null
}

export interface CliSessionsResult {
  hostId: string | null
  hostName: string | null
  sessions: CliSessionSummary[]
}

export type CliAgentsRpcResult =
  | CliStatusResult
  | CliListResult
  | CliRunResult
  | CliSendResult
  | CliWaitResult
  | CliShowResult
  | CliHistoryResult
  | CliSessionsResult

export type CliAgentsRpcResponse<T = CliAgentsRpcResult> =
  { ok: true; data: T } | { ok: false; code: CliAgentsErrorCode; message: string }
