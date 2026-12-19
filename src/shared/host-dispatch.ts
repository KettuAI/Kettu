// Cross-session and cross-host dispatch types: bridge calls between the agent host and main,
// remote targets and catalogs, remote session reads and manual delegation parameters.

import type { AgentStatus, SessionAttention, SessionSummary } from './agent-host'
import { supportsModelProviders } from './agent-providers'
import { harnessOf, type AgentId, type HarnessId } from './agents'
import type { BotWorkVisibility } from './bots'
import type {
  ComputerScreenToolName,
  ComputerToolName,
  RemoteComputerCaller,
  RemoteComputerControlAction,
} from './computer-use'
import type { Platform } from './platform'
import type { PortErrorCode } from './port-rpc'
import type { WorkflowPermissionMode } from './permission-modes'
import type { FromSession, SessionStatus, UserContent } from './thread'

/** The session on another host that started this one, so the target allows no further hop. */
export interface RemoteStarterRef {
  hostId: string
  hostName?: string
  sessionId: string
}

/** A project in the cross-host target list. */
export interface HostTargetProject {
  path: string
  name: string
}

/** Optional Model API provider state overriding `AgentStatus` flags when resolving readiness. */
export interface AgentToolProviderReadiness {
  officialDisabled?: boolean
  hasUsableProvider?: boolean
}

/**
 * Resolves whether an agent can be started by session tools, Bots, or cross-host dispatch.
 * Returns null for unregistered, disabled, or hidden agents; aligns Model API readiness with
 * normal new sessions so agents with a usable bound custom provider are ready without official
 * sign-in while agents with no usable source stay `needs_sign_in`.
 */
export function resolveToolAgentStatus(
  status: Pick<
    AgentStatus,
    | 'id'
    | 'registered'
    | 'disabled'
    | 'hidden'
    | 'state'
    | 'uninstalled'
    | 'package'
    | 'cli'
    | 'signIn'
    | 'officialDisabled'
    | 'hasUsableProvider'
  > & { harnessId?: HarnessId },
  providerState?: AgentToolProviderReadiness,
): HostTargetAgent['status'] | null {
  if (status.registered === false || status.disabled || status.hidden) return null
  switch (status.state) {
    case 'not-installed':
    case 'node-missing':
    case 'node-outdated':
      return 'not_installed'
    case 'installing':
      return 'installing'
    case 'failed':
      return 'failed'
  }
  if (status.uninstalled || (status.package && !status.package.installed && !status.cli)) {
    return 'not_installed'
  }
  const harnessId = status.harnessId ?? harnessOf(status.id)
  const providerCapable = supportsModelProviders(harnessId)
  const officialDisabled =
    providerCapable && (providerState?.officialDisabled ?? status.officialDisabled === true)
  const hasUsableProvider =
    providerCapable && (providerState?.hasUsableProvider ?? status.hasUsableProvider === true)
  if (hasUsableProvider) return 'ready'
  if (officialDisabled) return 'needs_sign_in'
  return status.signIn === 'required' ? 'needs_sign_in' : 'ready'
}

/** An agent in the cross-host target list. */
export interface HostTargetAgent {
  id: AgentId
  name: string
  harnessId: HarnessId
  harnessName: string
  ready: boolean
  status: 'ready' | 'needs_sign_in' | 'installing' | 'not_installed' | 'failed'
  mcp: boolean
}

/** The local host or a paired host as a dispatch target; paired hosts are open to each other. */
export interface HostBridgeTarget {
  /** Null for the local host. */
  hostId: string | null
  name: string
  platform: Platform
  online: boolean
  self: boolean
  projects: HostTargetProject[]
  agents: HostTargetAgent[]
  load: {
    cpuPct: number | null
    memPct: number | null
    workingSessions: number
  } | null
}

/** A remote host's agent with its cached options, for cross-host list_agents and start_session. */
export interface RemoteAgentCatalogEntry {
  id: AgentId
  name: string
  harnessId: HarnessId
  harnessName: string
  status: 'ready' | 'needs_sign_in' | 'installing' | 'not_installed' | 'failed'
  offersFullAccess: boolean
  /** Whether optional Kettu-managed permission modes are turned on for this agent (Pi). */
  permissionModes?: boolean
  startMode?: string
  defaultMode?: string | null
  /** Optional native mode choices for unranked harnesses that expose a select mode option. */
  modes?: { id: string; name: string; description: string }[]
  models: { id: string; name: string; efforts: string[] | null }[] | null
  efforts: string[] | null
  /** Underlying config option id for `thought_level` (e.g. `effort` or `reasoning_effort`). */
  effortOptionId?: string
  /** Optional speed tiers offered by this agent (e.g. Codex fast-mode or proxy service_tier). */
  serviceTiers?: { id: string; name: string; description?: string }[] | null
  /** Underlying config option id for `serviceTiers` (`service_tier` or `fast-mode`). */
  serviceTierOptionId?: string
  /** Underlying config option type for `serviceTiers`. */
  serviceTierOptionType?: 'select' | 'boolean'
}

/** A role in a remote host's catalog. */
export interface RemoteRoleEntry {
  id: string
  name: string
  description: string
  agent?: string
  model?: string
  effort?: string
}

/** A remote host's agents and roles, from `sessions.toolCatalog`. */
export interface RemoteAgentCatalog {
  agents: RemoteAgentCatalogEntry[]
  roles: RemoteRoleEntry[]
}

/** A mode or option with its display name. */
export interface RemoteToolOption {
  id: string
  name: string
}

/** One session's details and full latest reply, from `sessions.toolInspect`. */
export interface RemoteSessionInspect {
  summary: SessionSummary
  lastReply: string | null
  mode: RemoteToolOption | null
  choices: {
    model: RemoteToolOption | null
    effort: RemoteToolOption | null
  }
  held: boolean
}

/** One formatted turn of history, from `sessions.toolHistory`. */
export interface RemoteHistoryTurn {
  number: number
  agentId: AgentId
  agentName: string
  text: string
}

/** How a cross-session message was delivered, from `sessions.toolSend`. */
export interface RemoteToolDelivery {
  delivered: 'sent' | 'queued' | 'steered' | 'interrupted'
  reason?: string
}

/** What `sessions.toolStop` stopped, cascade included. */
export interface RemoteToolStopResult {
  stoppedTurn: boolean
  clearedQueue: number
  stoppedSubagents: { id: string; title: string }[]
  stoppedSessions: { id: string; title: string }[]
  stoppedTasks: string[]
  alreadyIdle: boolean
}

/** 跨机或本机会话安全标记已读的返回结果（对应 `sessions.toolMarkRead`）。 */
export interface RemoteToolMarkReadResult {
  cleared: boolean
  attention: SessionAttention
  when: 'now' | 'after_turn'
}

/** 跨机取消归档会话的返回结果（对应 `sessions.unarchive`）。 */
export interface RemoteToolUnarchiveResult {
  unarchived: boolean
}

/** Parameters of `sessions.dispatchRemote`, manual cross-host delegation run on the host. */
export interface RemoteDispatchParams {
  originSessionId: string
  /** Null for this host itself (another local project); remote callers targeting another computer must pass its paired host id. */
  targetHostId: string | null
  targetHostName?: string
  targetHostPlatform?: Platform
  /** Absolute project path on the target host, or null for a scratch folder. */
  targetProjectPath: string | null
  targetProjectName?: string | null
  targetAgentId: AgentId
  targetAgentName?: string
  /** Short task text previewed on the origin session's card. */
  taskText: string
  /** The full first prompt sent to the target session. */
  promptText: string
  /** Any of the four permission modes, Full access included. */
  mode?: string
  /** Start the target session in a worktree of its own. */
  worktree?: boolean
  /** The client's interface language tag. */
  language?: string
}

/** Result of `sessions.dispatchRemote`. */
export interface RemoteDispatchResult {
  delegationId: string
  summary: SessionSummary
}

/** The session create parameters passed through to a remote host. */
export interface HostBridgeCreateSessionParams {
  agentId: AgentId
  projectPath: string | null
  options?: Record<string, string | boolean>
  prompt?: UserContent[]
  worktree?: { base: string; branch?: string; repositories?: string[] }
  role?: string
  title?: string
  language?: string
  from?: FromSession
  remoteStartedBy?: RemoteStarterRef
  /** Optional cross-harness permission mode propagated to the remote session. */
  permissionMode?: WorkflowPermissionMode | null
}

/** A cross-host bridge call from the agent host to main or the daemon. */
export type HostBridgeCall =
  | { kind: 'list_targets' }
  | { kind: 'list_agents'; hostId: string; agentId?: AgentId }
  | { kind: 'list_sessions'; hostId: string; projectPath?: string }
  | { kind: 'inspect_session'; hostId: string; sessionId: string }
  | { kind: 'read_history'; hostId: string; sessionId: string }
  | { kind: 'create_session'; hostId: string; params: HostBridgeCreateSessionParams }
  | {
      kind: 'send_session'
      hostId: string
      sessionId: string
      text: string
      from?: FromSession
      now?: boolean
      /** True when attributing a Bot's follow-up to its own `bot_work` session via `sessions.toolSend`. */
      ownBotWork?: boolean
    }
  | { kind: 'stop_session'; hostId: string; sessionId: string; cascade: boolean }
  | { kind: 'archive_session'; hostId: string; sessionId: string; byAgent?: string }
  | { kind: 'unarchive_session'; hostId: string; sessionId: string }
  | { kind: 'rename_session'; hostId: string; sessionId: string; title: string }
  | {
      kind: 'set_session_visibility'
      hostId: string
      sessionId: string
      visibility: BotWorkVisibility
    }
  | { kind: 'mark_session_read'; hostId: string; sessionId: string }
  | {
      kind: 'computer_call'
      hostId: string
      caller: RemoteComputerCaller
      tool: ComputerToolName
      input: Record<string, unknown>
    }
  | {
      kind: 'computer_control'
      hostId: string
      sourceSessionId: string
      action: RemoteComputerControlAction
    }
  | {
      kind: 'remote_desktop_agent_call'
      /** `'local'` for this computer's own sessions, or the paired calling device id. */
      deviceId: string
      caller: RemoteComputerCaller
      tool: ComputerScreenToolName
      input: Record<string, unknown>
    }
  | {
      kind: 'remote_desktop_agent_control'
      /** `'local'` for this computer's own sessions, or the paired calling device id. */
      deviceId: string
      sourceSessionId: string
      action: RemoteComputerControlAction
    }

/** The answer to a cross-host bridge call. */
export type HostBridgeAnswer =
  | { ok: true; data: unknown }
  | {
      ok: false
      code: 'offline' | 'not_found' | 'conflict' | 'invalid' | 'failed'
      message: string
      /** Original remote RPC / PortError code when the failure came from a peer host. */
      remoteCode?: PortErrorCode
      /** Optional structured error metadata forwarded from the remote RPC error. */
      data?: unknown
    }

/** Remote host lifecycle and session events pushed to the agent host. */
export type HostBridgeEvent =
  | { kind: 'host_online'; hostId: string; hostName: string }
  | { kind: 'host_offline'; hostId: string }
  | {
      kind: 'session_update'
      hostId: string
      summary: SessionSummary
    }
  | { kind: 'session_removed'; hostId: string; sessionId: string }

/** Statuses in which a dispatched session still counts as running. */
export const ACTIVE_DISPATCH_STATUSES: ReadonlySet<SessionStatus> = new Set([
  'starting',
  'running',
  'awaiting_permission',
])
