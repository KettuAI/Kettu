// 通用跨会话与跨主机调度协议：定义主机桥接调用、远端目标与目录快照、
// 远端会话检查与分页历史结构，以及主机侧统一跨机委派参数。

import type { SessionSummary } from './agent-host'
import type { AgentId, HarnessId } from './agents'
import type { Platform } from './platform'
import type { FromSession, SessionStatus, UserContent } from './thread'

/** 跨主机派生来源标识，用于在目标机强制执行最大跳数 = 1 防套娃约束。 */
export interface RemoteStarterRef {
  hostId: string
  hostName?: string
  sessionId: string
}

/** 跨主机目标视图中展示的项目摘要。 */
export interface HostTargetProject {
  path: string
  name: string
}

/** 跨主机目标视图中展示的 Agent 摘要。 */
export interface HostTargetAgent {
  id: AgentId
  name: string
  harnessId: HarnessId
  harnessName: string
  ready: boolean
  status: 'ready' | 'needs_sign_in' | 'installing' | 'not_installed' | 'failed'
  mcp: boolean
}

/** 本机或已配对远程主机的统一目标快照（已配对主机默认透明互通）。 */
export interface HostBridgeTarget {
  /** 远程主机 ID；null 表示本机。 */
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

/** 远端主机的可用 Agent 目录与选项缓存，供跨机 list_agents 与 start_session 校验使用。 */
export interface RemoteAgentCatalogEntry {
  id: AgentId
  name: string
  harnessId: HarnessId
  harnessName: string
  status: 'ready' | 'needs_sign_in' | 'installing' | 'not_installed' | 'failed'
  offersFullAccess: boolean
  startMode?: string
  defaultMode?: string | null
  /** Optional native mode choices for unranked harnesses that expose a select mode option. */
  modes?: { id: string; name: string; description: string }[]
  models: { id: string; name: string; efforts: string[] | null }[] | null
  efforts: string[] | null
  /** Optional speed tiers offered by this agent (e.g. Codex fast-mode or proxy service_tier). */
  serviceTiers?: { id: string; name: string; description?: string }[] | null
  /** Underlying config option id for `serviceTiers` (`service_tier` or `fast-mode`). */
  serviceTierOptionId?: string
  /** Underlying config option type for `serviceTiers`. */
  serviceTierOptionType?: 'select' | 'boolean'
}

/** 远端主机的角色目录条目。 */
export interface RemoteRoleEntry {
  id: string
  name: string
  description: string
  agent?: string
  model?: string
  effort?: string
}

/** `sessions.toolCatalog` 返回的远端主机 Agent 与角色目录。 */
export interface RemoteAgentCatalog {
  agents: RemoteAgentCatalogEntry[]
  roles: RemoteRoleEntry[]
}

/** 模式或选项展示对。 */
export interface RemoteToolOption {
  id: string
  name: string
}

/** `sessions.toolInspect` 返回的单会话详情与最新完整回复。 */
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

/** `sessions.toolHistory` 返回的已格式化单轮历史。 */
export interface RemoteHistoryTurn {
  number: number
  agentId: AgentId
  agentName: string
  text: string
}

/** `sessions.toolSend` 返回的跨会话投递结果。 */
export interface RemoteToolDelivery {
  delivered: 'sent' | 'queued' | 'steered' | 'interrupted'
  reason?: string
}

/** `sessions.toolStop` 返回的停止子会话与级联结果。 */
export interface RemoteToolStopResult {
  stoppedTurn: boolean
  clearedQueue: number
  stoppedSubagents: { id: string; title: string }[]
  stoppedSessions: { id: string; title: string }[]
  stoppedTasks: string[]
  alreadyIdle: boolean
}

/** `sessions.dispatchRemote` 的主机侧统一跨机委派参数（收编原前端手动跨机委派）。 */
export interface RemoteDispatchParams {
  originSessionId: string
  /** 目标主机 ID；null 表示本机（用于跨项目或远程源会话委派回本机）。 */
  targetHostId: string | null
  targetHostName?: string
  targetHostPlatform?: Platform
  /** 目标主机上的项目绝对路径，或 null 表示无项目临时目录。 */
  targetProjectPath: string | null
  targetProjectName?: string | null
  targetAgentId: AgentId
  targetAgentName?: string
  /** 简短任务描述（用于源会话卡片预览）。 */
  taskText: string
  /** 完整发送给目标会话的首条提示词。 */
  promptText: string
  /** 可选目标权限模式（支持完整 4 档，含 Full access）。 */
  mode?: string
  /** 可选：是否在目标 Git 仓库上新建独立 worktree。 */
  worktree?: boolean
  /** 可选：客户端界面语言标签。 */
  language?: string
}

/** `sessions.dispatchRemote` 返回结果。 */
export interface RemoteDispatchResult {
  delegationId: string
  summary: SessionSummary
}

/** 远端创建会话时透传的通用参数子集。 */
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
}

/** AgentHost 向主进程/宿主机发起的通用跨机桥调用。 */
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
    }
  | { kind: 'stop_session'; hostId: string; sessionId: string; cascade: boolean }
  | { kind: 'archive_session'; hostId: string; sessionId: string; byAgent?: string }
  | { kind: 'rename_session'; hostId: string; sessionId: string; title: string }

/** 主进程/宿主机返回给 AgentHost 的通用跨机桥应答。 */
export type HostBridgeAnswer =
  | { ok: true; data: unknown }
  | { ok: false; code: 'offline' | 'not_found' | 'failed'; message: string }

/** 主进程向 AgentHost 推送的通用跨机生命周期与会话状态事件。 */
export type HostBridgeEvent =
  | { kind: 'host_online'; hostId: string; hostName: string }
  | { kind: 'host_offline'; hostId: string }
  | {
      kind: 'session_update'
      hostId: string
      summary: SessionSummary
    }
  | { kind: 'session_removed'; hostId: string; sessionId: string }

/** 跨机会话状态快捷映射，用于判断是否仍处于活跃运行态。 */
export const ACTIVE_DISPATCH_STATUSES: ReadonlySet<SessionStatus> = new Set([
  'starting',
  'running',
  'awaiting_permission',
])
