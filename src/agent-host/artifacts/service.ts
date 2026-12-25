// The artifacts service: the `kettu` MCP server on 127.0.0.1, which each attached session
// reaches with a token of its own, or for OpenCode with its process and folder's token. Streamable
// HTTP with JSON responses, stateful sessions for push notifications, and a stateless fallback for
// direct requests without a session id.

import {
  DEVICE_AUTO_MODE_TOOLS,
  DEVICE_READ_TOOLS,
  DEVICE_TOOLS,
  DeviceTools,
  isDeviceToolName,
  type DeviceToolDeps,
} from '../devices/tools'
import {
  callGuide,
  GUIDE_TOOL,
  guidePrompt,
  guideTool,
  guideTopics,
  isGuideGroupEnabled,
  serviceInstructions,
  type GuideFlags,
  type GuideTopic,
} from '../guide/guide'
import {
  isTerminalToolName,
  TERMINAL_AUTO_MODE_TOOLS,
  TERMINAL_READ_TOOLS,
  TERMINAL_TOOLS,
  TerminalTools,
  type TerminalToolDeps,
} from '../terminals/tools'
import { addLogSecret } from '@shared/log/process-log'
import { CLI_AGENTS_PATH, type CliAgentsSettings } from '@shared/cli-agents'
import {
  DEFAULT_EXTERNAL_MCP_SETTINGS,
  EXTERNAL_MCP_CLIENT_HEADER,
  EXTERNAL_MCP_CONN_PREFIX,
  EXTERNAL_MCP_PROJECT_HEADER,
  EXTERNAL_MCP_SERVER_NAME,
  EXTERNAL_MCP_STARTER,
  type ExternalMcpSettings,
} from '@shared/external-mcp'
import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import type { Server } from '@modelcontextprotocol/sdk/server/index.js'
import type { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import type { CallToolResult, Tool } from '@modelcontextprotocol/sdk/types.js'
import type { BrowserCallAnswer, BrowserCallRequest } from '@shared/browser'
import { isComputerToolName } from '@shared/computer-use'
import type { McpServer } from '../connection'
import {
  BRIDGE_AGENT_HEADER,
  BRIDGE_CWD_HEADER,
  BRIDGE_PREFIX,
  BRIDGE_SESSION_HEADER,
  BRIDGE_UPGRADE,
  McpRouter,
  type RouterCaller,
} from '../mcp-router/router'
import { LineTransport } from '../mcp-router/transports'
import type { Duplex } from 'node:stream'
import type { McpToolGroup, McpToolSummary } from '@shared/agent-host'
import {
  isBuiltinToolDisabled,
  KETTU_BUILTIN_GROUPS,
  type BuiltinMcpFilter,
  type KettuBuiltinGroup,
} from '@shared/kettu-builtin'
import type { MarketServer } from '@shared/marketplace'
import {
  isMarketToolName,
  MARKET_AUTO_ALLOW,
  MARKET_DELETE,
  MARKET_PUBLISH,
  MARKET_TOOLS,
  MARKET_UNLIST,
  type MarketTools,
} from '../marketplace/publish-tools'
import { isGeminiSchemaClient, toGeminiCompatibleTool } from '../mcp-schema'
import { SERVICE_NAME } from '../service-name'
import {
  CORE_TOOLS,
  declared,
  described,
  FIND_TOOL,
  findTools,
  type Findable,
  GATEWAY_TOOL,
  gatewayHasHidden,
  gatewayInput,
  gatewayList,
  tieredList,
  type ToolListing,
  topicTools,
  unknownTool,
  withArguments,
  withTextFallback,
} from '../tool-gateway'
import {
  CHANGE_SETTINGS,
  isSettingsToolName,
  SETTINGS_TOOL_NAMES,
  SETTINGS_TOOLS,
  type SettingsTools,
} from '../settings/tools'
import {
  isRoutineToolName,
  ROUTINE_ASKING_TOOLS,
  ROUTINE_TOOL_NAMES,
  ROUTINE_TOOLS,
  type RoutineTools,
} from '../routines/tools'
import {
  isMcpToolName,
  MCP_ASKING_TOOLS,
  MCP_TOOL_NAMES,
  MCP_TOOLS,
  type McpTools,
} from '../marketplace/mcp-tools'
import {
  EXTENSION_ASKING_TOOLS,
  EXTENSION_TOOL_NAMES,
  EXTENSION_TOOLS,
  isExtensionToolName,
  type ExtensionTools,
} from '../marketplace/extension-tools'
import { REPORT_DELIVERY } from '../bots/delivery'
import { ATTACH_REPLY_FILES } from '../bots/reply-file-tools'
import {
  BOT_ASKING_TOOLS,
  BOT_AUTO_ALLOW_TOOLS,
  BOT_TOOLS,
  LIST_BOT_CHANNEL_TARGETS,
  OPEN_BOT_CHAT,
  SEND_BOT_CHANNEL_MESSAGE,
  botToolsForRole,
  isBotToolAllowedForRole,
  isBotToolName,
  type BotTools,
} from '../bots/tools'
import { GENUI_TOOL_NAMES, GENUI_TOOLS, isGenUiToolName, type GenUiTools } from '../genui/tools'
import {
  DECISION_TOOL_NAMES,
  DECISION_TOOLS,
  isDecisionToolName,
  type DecisionTools,
} from '../decision/tools'
import { INBOX_TOOL_NAMES, INBOX_TOOLS, isInboxToolName, type InboxTools } from '../inbox/tools'
import {
  FILE_ACCESS_TOOL,
  FILE_ACCESS_TOOL_NAMES,
  FILE_ACCESS_TOOLS,
  type FileAccessTools,
} from '../file-access/service'
import { isFileAccessToolName } from '@shared/file-access'
import {
  isSshToolName,
  SSH_EXEC,
  SSH_FORWARD_PORT,
  SSH_LIST_PORTS,
  SSH_REQUEST_ACCESS,
  SSH_STOP_FORWARD,
  SSH_TOOL_NAMES,
  type SshTools,
} from '../ssh/tools'
import type { LogFn } from '../storage'
import { CliAgentsService, type CliSessionEvent } from '../cli-agents'
import { SessionTools } from '../session-tools'
import { botToolRefusal } from '../session-tools/bot-replies'
import {
  isSessionToolName,
  SESSION_TOOLS,
  sessionRoleRestrictionNote,
  sessionToolsForRole,
} from '../session-tools/schema'
import type { SessionToolsDeps, ToolSessionOrigin } from '../session-tools/types'
import {
  BrowserTools,
  BROWSER_ASKING_TOOLS,
  BROWSER_AUTO_MODE_TOOLS,
  BROWSER_READ_TOOLS,
  BROWSER_TOOLS,
  isBrowserToolName,
  type BrowserAccessDeps,
} from './browser-tools'
import {
  isPlanToolName,
  PlanTools,
  PLAN_PROMPT,
  PLAN_TOOL,
  PLAN_TOOLS,
  type PlanToolsDeps,
} from '../plan-tool'
import {
  isSuggestToolName,
  SUGGEST_MARKER_PROMPT,
  SUGGEST_PROMPT,
  SUGGEST_TOOL,
  SUGGEST_TOOLS,
  SuggestTools,
  type SuggestToolsDeps,
} from '../next-message'
import { DEFAULT_REPORT_TIMEOUT_MS } from '../workflow/engine'
import {
  GET_TASK_TOOL,
  isWorkflowToolName,
  LIST_TASKS_TOOL,
  REPORT_TOOL as WORKFLOW_REPORT_TOOL,
  REVOKE_WORKFLOW_SUGGESTION_TOOL,
  STEP_TOOL_NAMES,
  WORKFLOW_TOOL_NAMES,
  WORKFLOW_TOOLS,
  WorkflowTools,
  type WorkflowToolsDeps,
} from '../workflow/tools'
import { pathKey } from '../paths'
import type { Platform } from '@shared/platform'
import { replyCardsPrompt, type ReplyCardMode } from '@shared/reply-cards'
import {
  isReportToolName,
  REPORT_TOOL,
  REPORT_TOOLS,
  ReportTools,
  type ReportToolsDeps,
} from '../report-tool'
import { COMPUTER_AUTO_MODE_TOOLS, COMPUTER_READ_TOOLS, COMPUTER_TOOLS } from '../computer/tools'
import {
  ENTRY_MEMORY_TOOLS,
  FORGET_MEMORY_TOOL,
  isMemoryToolName,
  LIST_MEMORIES_TOOL,
  MEMORY_TOOL_NAMES,
  MEMORY_TOOLS,
  memoryToolsFor,
  MemoryTools,
  READ_MEMORY_TOOL,
  REMEMBER_TOOL,
  UPDATE_MEMORY_TOOL,
  type MemoryToolsDeps,
} from '../memory/tools'
import type { MemoryToolAccess } from '../memory/index-text'
import {
  isSkillToolName,
  SKILL_TOOL_NAMES,
  SKILL_TOOLS,
  SkillTools,
  type SkillToolsDeps,
} from '../marketplace/skill-tools'
import { isPluginToolName } from '@shared/plugins'
import type { PluginTools } from '../plugin-runtime/tools'
import { refusedAside } from './aside'
import { ExternalHttpListener } from './external-http'
import { artifactWrite, type ArtifactWrite } from './entries'
import { buildServiceEntry, SessionBridgePool } from './session-bridge'
import type { ArtifactData } from './runtime/data'
import { DATA_READ_TOOLS, DATA_TOOLS, DataTools, isDataToolName } from './runtime/data-tools'
import {
  ARTIFACT_AUTO_MODE_TOOLS,
  ARTIFACT_READ_TOOLS,
  ArtifactTools,
  isToolName,
  TOOLS,
  type ArtifactToolsDeps,
  type Caller,
} from './tools'
import { TOOL_GROUPS } from './tool-groups'

export { SERVICE_NAME }
export const SERVICE_PATH = '/mcp'
/** A call may carry several files of up to 5 MiB of text each, escaped as JSON. */
export const BODY_BYTES = 16 * 1024 * 1024
const TOKEN_BYTES = 32
const REVOKED_DELETE_GRACE_MS = 60_000
const REVOKED_GRANTS_MAX = 256
/** Most stateful MCP sessions kept per grant before evicting the oldest one. */
const SESSIONS_PER_GRANT = 8
/** A tool's description in Settings: its first sentence, at most this many characters. */
const SUMMARY_CHARS = 200
/** Where OpenCode names the calling session on each `tools/call`, a subagent's own included. */
const SESSION_META = 'ai.opencode/sessionID'

/** The tools `tools/list` always answers: the artifact tools, the session tools and the browser's. */
const SERVICE_TOOLS: Tool[] = [
  ...TOOLS,
  ...DATA_TOOLS,
  ...SESSION_TOOLS,
  ...PLAN_TOOLS,
  ...REPORT_TOOLS,
  ...BROWSER_TOOLS,
  ...DEVICE_TOOLS,
  ...TERMINAL_TOOLS,
]

/** 协议基础设施工具：随上层功能开关或剩余主题自动显隐，不接受用户手动禁用以免破坏基础能力。 */
const INFRA_TOOLS: ReadonlySet<string> = new Set([
  GUIDE_TOOL,
  ...SKILL_TOOL_NAMES,
  SUGGEST_TOOL,
  FILE_ACCESS_TOOL,
])

/**
 * The tools a tiered list holds behind the gateway: those of Bots, Routines, the Marketplace, MCP
 * servers and settings, which act only when the user asks. Each already runs without the agent's
 * own ask, since each that changes something waits for Kettu's card, so the gateway does too.
 */
const TIERED_TOOLS: ReadonlySet<string> = new Set([
  ...MARKET_AUTO_ALLOW,
  ...EXTENSION_TOOL_NAMES,
  ...SETTINGS_TOOL_NAMES,
  ...ROUTINE_TOOL_NAMES,
  ...MCP_TOOL_NAMES,
  // Attaching files is part of a reply to a channel, not something the user asks for by name.
  ...BOT_AUTO_ALLOW_TOOLS.filter((name) => name !== ATTACH_REPLY_FILES),
])
/** The group of tools each guide topic is about, for the tools it lists to call by the gateway. */
const TOPIC_GROUPS: Partial<Record<GuideTopic, McpToolGroup>> = {
  artifacts: 'artifacts',
  sessions: 'sessions',
  workflows: 'workflows',
  browser: 'browser',
  devices: 'devices',
  terminals: 'terminal',
  computer: 'computer',
  marketplace: 'marketplace',
  settings: 'settings',
  routines: 'routines',
  mcp: 'mcp',
  bots: 'bots',
  genui: 'genui',
  ssh: 'ssh',
}
/** The tools that wait for the user's answer in the session before they act. */
const ASKING_TOOLS: ReadonlySet<string> = new Set([
  MARKET_PUBLISH,
  MARKET_UNLIST,
  MARKET_DELETE,
  ...EXTENSION_ASKING_TOOLS,
  CHANGE_SETTINGS,
  ...ROUTINE_ASKING_TOOLS,
  ...MCP_ASKING_TOOLS,
  ...BOT_ASKING_TOOLS,
  ...BROWSER_ASKING_TOOLS,
  SSH_REQUEST_ACCESS,
  SSH_EXEC,
  FILE_ACCESS_TOOL,
])

/**
 * 对外开放给本机外部 Agent 时必须屏蔽的工具集合：
 * 包括强绑定 Kettu 会话审批卡片的 `ASKING_TOOLS`、纯会话内 UI 工具、工作流步骤工具、
 * Bot 内部专用工具、无审批租约的 SSH 读取以及依赖用户活跃回合的桌面操控工具。
 */
const EXTERNAL_EXCLUDED_TOOLS: ReadonlySet<string> = new Set([
  ...ASKING_TOOLS,
  PLAN_TOOL,
  SUGGEST_TOOL,
  REPORT_TOOL,
  ...GENUI_TOOL_NAMES,
  ...DECISION_TOOL_NAMES,
  ...INBOX_TOOL_NAMES,
  'open_settings',
  'browser_ask_user',
  'suggest_workflow',
  REVOKE_WORKFLOW_SUGGESTION_TOOL,
  'create_workflow',
  LIST_TASKS_TOOL,
  GET_TASK_TOOL,
  ...STEP_TOOL_NAMES,
  'answer_work_request',
  'escalate_work_request',
  'report_delivery',
  'handoff_to_bot',
  OPEN_BOT_CHAT,
  LIST_BOT_CHANNEL_TARGETS,
  SEND_BOT_CHANNEL_MESSAGE,
  ATTACH_REPLY_FILES,
  'ssh_read_file',
  SSH_LIST_PORTS,
  SSH_FORWARD_PORT,
  SSH_STOP_FORWARD,
  ...COMPUTER_TOOLS.map((tool) => tool.name),
])

/** 单个外部 HTTP MCP 端点允许同时保留的有状态会话数上限。 */
const EXTERNAL_HTTP_SESSIONS_LIMIT = 32

/** 外部 MCP 协议的简明能力与安全边界说明，写入 initialize instructions（随内置能力组开关同步裁剪）。 */
function externalInstructions(flags: GuideFlags): string {
  const sessionsOn = isGuideGroupEnabled('sessions', flags)
  const artifactsOn = isGuideGroupEnabled('artifacts', flags)
  const memoryOn = isGuideGroupEnabled('memory', flags)
  const surfaces: string[] = []
  if (isGuideGroupEnabled('browser', flags)) surfaces.push('browser')
  if (isGuideGroupEnabled('devices', flags)) surfaces.push('devices')
  if (isGuideGroupEnabled('terminal', flags)) surfaces.push('terminals')

  const capabilities: string[] = []
  if (sessionsOn) {
    capabilities.push(
      'orchestrate coding agents on this computer and paired hosts (list_targets, list_agents, start_session, send_message, switch_session_agent, get_session, read_session_history, list_sessions, stop_session, rename_session, archive_session, archive_completed_subsessions, unarchive_session)',
    )
  }
  if (artifactsOn && memoryOn) {
    capabilities.push('read/write artifacts and project memory')
  } else if (artifactsOn) {
    capabilities.push('read/write artifacts')
  } else if (memoryOn) {
    capabilities.push('read/write project memory')
  }
  if (surfaces.length > 0) {
    capabilities.push(`drive Kettu ${surfaces.join('/')} when available`)
  }

  const notes = ['You are connected to Kettu over its local external MCP server.']
  if (capabilities.length > 0) {
    const joined =
      capabilities.length === 1
        ? capabilities[0]!
        : `${capabilities.slice(0, -1).join(', ')}, and ${capabilities.at(-1)}`
    notes.push(`You can ${joined}.`)
  }
  if (sessionsOn) {
    notes.push(
      'Ownership boundary: send_message, switch_session_agent, stop_session, rename_session, archive_session, archive_completed_subsessions, and unarchive_session apply only to sessions started through external MCP — never to existing user sessions.',
      'External MCP callers do not receive push completion callbacks; poll progress with get_session or read_session_history.',
    )
  }
  if (guideTopics(flags).length > 0) {
    notes.push('Call read_kettu_guide with a topic name before using specialized tools.')
  }
  if (!flags.memory && !flags.disabledGroups?.includes('memory')) {
    notes.push('Memory is currently turned off in Kettu settings.')
  }
  return notes.join(' ')
}

/** Serves the computer use tools, on a host that carries the driver. */
export interface ComputerCalls {
  call(sessionId: string, name: string, input: unknown): Promise<CallToolResult>
  /** Whether Computer use is currently enabled in host settings (defaults to true when omitted). */
  enabled?(): boolean
}

// The SDK loads with the first request rather than with the host, which starts faster without it.
function loadSdk() {
  return Promise.all([
    import('@modelcontextprotocol/sdk/server/index.js'),
    import('@modelcontextprotocol/sdk/server/streamableHttp.js'),
    import('@modelcontextprotocol/sdk/types.js'),
  ]).then(([server, transport, types]) => ({ ...server, ...transport, ...types }))
}

type Sdk = Awaited<ReturnType<typeof loadSdk>>

/** An agent process that keeps one server of a name per folder, such as OpenCode's. */
export interface AgentProcess {
  /** Settles when the process exits, which ends its tokens. */
  readonly closed: Promise<void>
}

export interface ArtifactServiceDeps extends ArtifactToolsDeps {
  log: LogFn
  appVersion: string
  /** 当前宿主平台，用于按平台规则规范化目录路径键（如 Windows 忽略大小写与分隔符）。 */
  platform?: Platform
  /** The session manager behind the session tools. */
  sessions: SessionToolsDeps
  /**
   * The session in memory that a call of `process` names, a subagent's counting as the session
   * it runs under; null for an id Kettu does not have.
   */
  sessionOf(process: AgentProcess, id: string): string | null
  /** A call of the session's, or of a subagent of it, wrote to an artifact. */
  wrote?(sessionId: string, write: ArtifactWrite): void
  /** Runs a browser tool call of `caller`'s on main; without it every `browser_*` call fails. */
  browserCall?(request: BrowserCallRequest, caller: string): Promise<BrowserCallAnswer>
  /** How a browser tab the user opened is allowed for the agent. */
  browserAccess?: BrowserAccessDeps
  /** The session whose browser a call drives: a subagent's use the session it runs under. */
  browserSession?(sessionId: string): string | null
  /** The project whose always-allowed sites the page reads. */
  sessionProject?(sessionId: string): string | null
  /** The folder the session works in, its worktree's or its project's, for the files it names. */
  sessionFolder?(sessionId: string): string | null
  /** The artifacts' data, which the data tools read and write; without it they fail. */
  data?: ArtifactData
  /** Where the plan tool writes. */
  plan: PlanToolsDeps
  /** Where the problem report tool adds its drafts. */
  report: ReportToolsDeps
  /**
   * Where the next-message tool keeps a turn's suggestion, which only the sessions that suggest by
   * it are listed; without it none is.
   */
  suggest?: SuggestToolsDeps
  /** Kettu's memory behind the memory tools, listed only while it is on; without it none. */
  memory?: MemoryToolsDeps
  /** Whether the agent's session `id` is a subagent that runs under a session of its own. */
  subagentCall?(process: AgentProcess, id: string): boolean
  /** The mobile devices behind the `device_*` tools; without them every call fails. */
  devices?: Omit<DeviceToolDeps, 'sessionOf' | 'projectOf'>
  /** The terminal host behind the `terminal_*` tools; without it every call fails. */
  terminals?: Omit<TerminalToolDeps, 'sessionOf' | 'folderOf'>
  /** The computer use tools; without it the service lists none. */
  computer?: ComputerCalls
  /** The workflow tools; without them the service lists none. */
  workflow?: WorkflowToolsDeps
  /** 工作流卡片工具在服务端完成执行后的通知，供宿主在 ACP 省略输出时补齐卡片元数据。 */
  workflowCalled?(sessionId: string, name: string, result: CallToolResult): void
  /** 可选覆盖 `report_step` 的服务端执行期限（毫秒），默认 `DEFAULT_REPORT_TIMEOUT_MS`。 */
  reportStepTimeoutMs?: number
  /**
   * The Marketplace tools, listed only while the host is signed in to a Kettu account with Kettu's
   * services on; without them none.
   */
  market?: MarketTools
  /** Built-in Marketplace extension tools (search, list, install, switch); available even signed out. */
  extensions?: ExtensionTools
  /** Kettu's settings tools; without them the service lists none. */
  settings?: SettingsTools
  /** The Routine tools of the host's Routines; without them the service lists none. */
  routines?: RoutineTools
  /** The tools of the host's MCP library; without them the service lists none. */
  mcp?: McpTools
  /** Cross-computer Bot dispatch and controlled self-management MCP tool group. */
  bots?: BotTools
  /** In-session Generative Interactive UI (`render_ui`) tool group. */
  genui?: GenUiTools
  /** Whether agents draw cards in their replies; without it they are told of none. */
  replyCards?: () => ReplyCardMode
  /** Visual decision (`request_decision`) tool group. */
  decision?: DecisionTools
  /** Non-blocking Agent inbox (`post_inbox`) tool group. */
  inbox?: InboxTools
  /** macOS file access permission request (`request_file_access`) tool. */
  fileAccess?: FileAccessTools
  /** Managed SSH Servers tool group; exposed only while enabled with at least one server. */
  ssh?: SshTools
  /** The tools the plugins that are on give agents; without it the service lists none. */
  plugins?: PluginTools
  /** The skills behind the skill tools, which only an agent that loads no skill folders gets. */
  skills?: SkillToolsDeps
  /** The Marketplace's servers, each under a path of its own; without it none. */
  router?: Pick<McpRouter, 'handle' | 'upgrade' | 'upgradeEmpty' | 'forget' | 'tools' | 'call'>
  /**
   * The bridges started from agents' own files in a terminal: the key of the connect file, which
   * reaches the library's servers over the bridge alone, never Kettu's own tools; and who such a
   * bridge stands for, or null to answer it as a server with no tools.
   */
  terminal?: {
    key(): string | null
    caller(agent: string | null, cwd: string): RouterCaller | null
  }
  /** The library's servers by id, for the gateway's calls to the ones behind it. */
  libraryServer?(serverId: string): MarketServer | null
  /** 对外开放 Kettu 内置 MCP 时的项目目录解析与连接断开资源清理回调。 */
  external?: {
    /** 将外部客户端传入的工作目录/项目头解析为 `{ project, folder }`。 */
    resolveContext(rawDir: string | null): { project: string; folder: string }
    /** 外部连接关闭时回收该连接创建的浏览器标签、设备租约与终端。 */
    onDisconnect?(connId: string): void | Promise<void>
    /** Called when a background `EADDRINUSE` retry binds the external HTTP port. */
    onHttpListening?(): void
    /** Backoff delays (ms) for retrying transient `EADDRINUSE` binds; defaults to `PORT_IN_USE_RETRY_DELAYS_MS`. */
    retryDelaysMs?: readonly number[]
  }
  /** 主机全局的内置 MCP 裁剪配置（按能力组与按单工具关闭）。 */
  builtinFilter?(): BuiltinMcpFilter | undefined
  /** 用户在 Marketplace 中单独关闭的内置 `kettu-*` 技能名称列表（同步裁剪系统提示词）。 */
  disabledBuiltinSkills?(): readonly string[] | undefined
  /** Optional hooks supporting local `kettu agents` CLI wait and turn accounting. */
  cliAgents?: {
    permissionCount?(sessionId: string): number
    pendingCount?(sessionId: string): number
    subscribeSessionEvents?(listener: (event: CliSessionEvent) => void): () => void
  }
}

/** How a session receives next-message suggestions: via MCP tool, hidden marker, or none. */
export type ServiceSuggestMode = boolean | 'none' | 'tool' | 'marker'

function normalizeSuggestMode(mode: ServiceSuggestMode): 'none' | 'tool' | 'marker' {
  if (mode === true || mode === 'tool') return 'tool'
  if (mode === 'marker') return 'marker'
  return 'none'
}

/** A token for one session. */
interface SessionGrant {
  token: string
  project: string
  sessionId: string
  /** Tool-list revision bumped when this session's exposed tools change (e.g. step binding). */
  toolsRevision: number
  /** Reaches Kettu's own server too, not only the library's: Kettu's server is on for its agent. */
  own: boolean
  /** Whether the agent process has made at least one authenticated HTTP request to `/mcp`. */
  connected: boolean
  /** Lists the core tools and the gateway to the rest, for an agent that drops tools. */
  gateway: boolean
  /** Lists all but the tiered groups and a gateway to those, for an agent that declares all. */
  tiered: boolean
  /** Its agent loads Kettu's skills, which say what the server's instructions would. */
  skills: boolean
  /** Lists the next-message tool, for an agent that suggests by it. */
  suggests: boolean
  /** Lists Kettu's `set_plan` tool; false for agents that update plans via a built-in tool. */
  plan: boolean
  /** Projects tool inputSchemas to Gemini FunctionDeclaration format on `tools/list`. */
  geminiSchema: boolean
  /** The library servers handed to the session, which the token reaches, by id. */
  servers: Set<string>
  /** Those of them behind the gateway rather than declared, for an agent that drops tools. */
  gated: Set<string>
  /**
   * 首次 attach 时会话可见的记忆是否为空；整个授权期间不再重算，避免工具列表在会话中途变化
   * 而让预先加载的工具块失去 prompt cache。
   */
  memoryEmpty?: Promise<boolean>
}

/** A token for one agent process and folder, whose calls name their session in `_meta`. */
interface FolderGrant {
  token: string
  project: string
  /** 规范化后的目录键，用于 `folders` 索引定位与清理。 */
  folderKey: string
  process: AgentProcess
  /** The sessions in memory that attached through it. */
  sessions: Set<string>
  /** 当前目录授权内活跃会话的工作流工具暴露形态（普通/步骤/混合）。 */
  workflowExposure: 'ordinary' | 'step' | 'mixed'
  /** 目录工具列表修订号；步骤会话加入或离开导致工具集合变化时递增。 */
  toolsRevision: number
  own: boolean
  connected: boolean
  gateway: boolean
  tiered: boolean
  skills: boolean
  suggests: boolean
  plan: boolean
  geminiSchema: boolean
  servers: Set<string>
  gated: Set<string>
}

type Grant = SessionGrant | FolderGrant

interface McpHttpSession {
  grantKey: string
  server: Server
  transport: StreamableHTTPServerTransport
  at: number
  /** 当前在途 POST 响应及其取消控制器，供会话关闭/淘汰时中止工具并兜底回包。 */
  inFlight: Map<http.ServerResponse, AbortController>
}

interface ExternalHttpSession {
  connId: string
  caller: Caller
  server: Server
  transport: StreamableHTTPServerTransport
  at: number
  inFlight: Map<http.ServerResponse, AbortController>
}

interface ExternalBridgeConnection {
  connId: string
  server: Server
  transport: LineTransport
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isJsonContentType(header: string | undefined): boolean {
  const mediaType = header?.split(';')[0]?.trim().toLowerCase()
  return mediaType === 'application/json'
}

async function readJsonBody(req: http.IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length
    if (size > BODY_BYTES) throw new RangeError('The request is too large')
    chunks.push(chunk)
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

function newToken(): string {
  const token = randomBytes(TOKEN_BYTES).toString('base64url')
  addLogSecret(token)
  return token
}

function entry(
  url: string,
  token: string,
  prompt: string,
  plan = true,
  suggestMode: 'none' | 'tool' | 'marker' = 'none',
  tiered = false,
  toolsRevision = 0,
  isDisabled?: (name: string) => boolean,
  bridge?: { command: string; origin: string } | null,
): McpServer[] {
  const keep = (name: string): boolean => !isDisabled?.(name)
  const autoAllow = [
    ...(plan ? [PLAN_TOOL] : []),
    ...(suggestMode === 'marker' ? [] : [SUGGEST_TOOL]),
    ...ARTIFACT_READ_TOOLS,
    ...DATA_READ_TOOLS,
    ...TERMINAL_READ_TOOLS,
    ...BROWSER_READ_TOOLS,
    ...BROWSER_ASKING_TOOLS,
    ...DEVICE_READ_TOOLS,
    ...COMPUTER_READ_TOOLS,
    REPORT_TOOL,
    GUIDE_TOOL,
    FIND_TOOL,
    ...SKILL_TOOL_NAMES,
    ...MEMORY_TOOL_NAMES,
    ...SESSION_TOOLS.map((tool) => tool.name),
    ...WORKFLOW_TOOL_NAMES,
    ...MARKET_AUTO_ALLOW,
    ...EXTENSION_TOOL_NAMES,
    ...SETTINGS_TOOL_NAMES,
    ...ROUTINE_TOOL_NAMES,
    ...MCP_TOOL_NAMES,
    ...BOT_AUTO_ALLOW_TOOLS,
    ...GENUI_TOOL_NAMES,
    ...DECISION_TOOL_NAMES,
    ...INBOX_TOOL_NAMES,
    ...FILE_ACCESS_TOOL_NAMES,
    ...SSH_TOOL_NAMES,
    ...(tiered ? [GATEWAY_TOOL] : []),
  ].filter(keep)
  const autoModeAllow = [
    ...ARTIFACT_AUTO_MODE_TOOLS,
    ...BROWSER_AUTO_MODE_TOOLS,
    ...DEVICE_AUTO_MODE_TOOLS,
    ...TERMINAL_AUTO_MODE_TOOLS,
    ...COMPUTER_AUTO_MODE_TOOLS,
  ].filter(keep)
  return buildServiceEntry({ url, token, prompt, autoAllow, autoModeAllow, toolsRevision, bridge })
}

function digest(token: string): string {
  return createHash('sha256').update(token).digest('hex')
}

/** A tool's description up to its first ". ", cut at a word past `SUMMARY_CHARS`. */
export function firstSentence(text: string, limit = SUMMARY_CHARS): string {
  const end = text.indexOf('. ')
  const sentence = end === -1 ? text : text.slice(0, end + 1)
  if (sentence.length <= limit) return sentence
  const cut = sentence.slice(0, limit)
  const space = cut.lastIndexOf(' ')
  return space > 0 ? cut.slice(0, space) : cut
}

function refuse(
  res: http.ServerResponse,
  status: number,
  message: string,
  headers: Record<string, string> = {},
): void {
  res.writeHead(status, { 'Content-Type': 'application/json', ...headers })
  res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32000, message }, id: null }))
}

export class ArtifactService {
  private server: http.Server | null = null
  private port: number | null = null
  /** The live tokens by their SHA-256, so a lookup compares no secret byte by byte. */
  private readonly grants = new Map<string, Grant>()
  /**
   * Recently revoked grant digests kept briefly so asynchronous HTTP `DELETE` cleanup requests
   * (for example, Codex `rmcp` tearing down a session right after Kettu releases it) receive an
   * idempotent `204 No Content` instead of `401 Unauthorized`.
   */
  private readonly revokedGrants = new Map<string, number>()
  /** The token each session attached with, by its digest. */
  private readonly sessions = new Map<string, string>()
  /** Each agent process's folder tokens by folder, kept until the process exits. */
  private readonly folders = new Map<AgentProcess, Map<string, string>>()
  /** Live stateful MCP sessions by `mcp-session-id`, for server-initiated notifications. */
  private readonly mcpSessions = new Map<string, McpHttpSession>()
  private readonly sessionBridges = new SessionBridgePool()
  /** 对外开放 Kettu MCP 配置、独立 HTTP 服务与连接状态。 */
  private externalConfig: ExternalMcpSettings = { ...DEFAULT_EXTERNAL_MCP_SETTINGS }
  private externalToken: string | null = null
  private readonly externalHttp: ExternalHttpListener
  private readonly externalHttpSessions = new Map<string, ExternalHttpSession>()
  private readonly externalBridges = new Map<string, ExternalBridgeConnection>()
  /** 外部连接 ID 对应的工作目录与项目路径，供浏览器/设备/终端工具读取。 */
  private readonly externalContexts = new Map<string, { project: string; folder: string }>()
  /** 串行化外部 HTTP 端口启停与重绑，避免快速切换配置产生竞态。 */
  private externalConfigureChain: Promise<void> = Promise.resolve()
  /** 将当前 HTTP 请求的客户端断连 AbortSignal 关联至对应的 MCP 工具分派。 */
  private readonly requestAbortStorage = new AsyncLocalStorage<AbortSignal>()
  /** The project and folder of a plugin's running call, which each of its calls names anew. */
  private readonly callContexts = new AsyncLocalStorage<Caller>()
  private readonly tools: ArtifactTools
  private readonly sessionTools: SessionTools
  private readonly cliAgents: CliAgentsService
  private readonly planTools: PlanTools
  private readonly reportTools: ReportTools
  private readonly suggestTools: SuggestTools | null
  private readonly memoryTools: MemoryTools | null
  private readonly browserTools: BrowserTools
  private readonly deviceTools: DeviceTools | null
  private readonly terminalTools: TerminalTools | null
  private readonly dataTools: DataTools | null
  private readonly workflowTools: WorkflowTools | null
  private readonly skillTools: SkillTools | null
  private sdk: Promise<Sdk> | null = null
  /** Why the last `start()` could not listen; cleared once it does. */
  private startError: string | null = null
  private readonly serviceTools: Tool[]
  private readonly platform: Platform

  constructor(private readonly deps: ArtifactServiceDeps) {
    this.platform = deps.platform ?? (process.platform as Platform)
    this.externalHttp = new ExternalHttpListener({
      log: deps.log,
      handle: (req, res) => this.handleExternalHttp(req, res),
      refuse,
      schedule: (fn) => {
        const task = this.externalConfigureChain.then(fn)
        this.externalConfigureChain = task.then(
          () => undefined,
          () => undefined,
        )
      },
      ...(deps.external?.onHttpListening
        ? { onRecovered: () => deps.external?.onHttpListening?.() }
        : {}),
      ...(deps.external?.retryDelaysMs ? { retryDelaysMs: deps.external.retryDelaysMs } : {}),
    })
    this.tools = new ArtifactTools(deps)
    this.dataTools = deps.data ? new DataTools({ data: deps.data }) : null
    this.sessionTools = new SessionTools(deps.sessions)
    this.cliAgents = new CliAgentsService({
      sessionTools: this.sessionTools,
      sessions: {
        info: (id) => deps.sessions.info(id),
        list: (projectPath) => deps.sessions.list(projectPath),
        ...(deps.sessions.listAll ? { listAll: () => deps.sessions.listAll!() } : {}),
        lastReply: (id) => deps.sessions.lastReply(id),
        history: (id, before, limit) => deps.sessions.history(id, before, limit),
        mode: (id) => deps.sessions.mode(id),
        choices: (id) => deps.sessions.choices(id),
        held: (id) => deps.sessions.held(id),
        agentLabel: (agentId) => deps.sessions.agentLabel(agentId),
        ...(deps.cliAgents?.permissionCount
          ? { permissionCount: (id) => deps.cliAgents!.permissionCount!(id) }
          : {}),
        ...(deps.cliAgents?.pendingCount
          ? { pendingCount: (id) => deps.cliAgents!.pendingCount!(id) }
          : {}),
        ...(deps.sessions.dispatcher ? { dispatcher: deps.sessions.dispatcher } : {}),
      },
      platform: this.platform,
      ...(deps.cliAgents?.subscribeSessionEvents
        ? { subscribeSessionEvents: deps.cliAgents.subscribeSessionEvents }
        : {}),
    })
    this.planTools = new PlanTools(deps.plan)
    this.reportTools = new ReportTools(deps.report)
    this.suggestTools = deps.suggest ? new SuggestTools(deps.suggest) : null
    this.memoryTools = deps.memory ? new MemoryTools(deps.memory) : null
    this.workflowTools = deps.workflow ? new WorkflowTools(deps.workflow) : null
    this.skillTools = deps.skills ? new SkillTools(deps.skills) : null
    this.serviceTools = deps.computer ? [...SERVICE_TOOLS, ...COMPUTER_TOOLS] : SERVICE_TOOLS
    const browserCall = deps.browserCall
    this.browserTools = new BrowserTools({
      call: (request, caller) =>
        browserCall
          ? browserCall(request, caller)
          : Promise.resolve({
              error: {
                code: 'no_page',
                message: 'This build drives no browser. Use the user’s own browser instead.',
              },
            }),
      pageOf: (sessionId) => deps.browserSession?.(sessionId) ?? sessionId,
      projectOf: (sessionId) =>
        this.contextOf(sessionId)?.project ?? deps.sessionProject?.(sessionId) ?? '',
      folderOf: (sessionId) =>
        this.contextOf(sessionId)?.folder ||
        this.contextOf(sessionId)?.project ||
        deps.sessionFolder?.(sessionId) ||
        deps.sessionProject?.(sessionId) ||
        null,
      isolated: (sessionId) => this.sessionRoleOf(sessionId).origin === 'bot_work',
      ...(deps.browserAccess ? { access: deps.browserAccess } : {}),
    })
    const devices = deps.devices
    this.deviceTools = devices
      ? new DeviceTools({
          ...devices,
          sessionOf: (sessionId) => deps.browserSession?.(sessionId) ?? sessionId,
          projectOf: (sessionId) =>
            this.contextOf(sessionId)?.folder ||
            this.contextOf(sessionId)?.project ||
            deps.sessionFolder?.(sessionId) ||
            deps.sessionProject?.(sessionId) ||
            null,
        })
      : null
    const terminals = deps.terminals
    this.terminalTools = terminals
      ? new TerminalTools({
          ...terminals,
          sessionOf: (sessionId) => deps.browserSession?.(sessionId) ?? sessionId,
          folderOf: (sessionId) =>
            this.contextOf(sessionId)?.folder ||
            this.contextOf(sessionId)?.project ||
            deps.sessionFolder?.(sessionId) ||
            deps.sessionProject?.(sessionId) ||
            null,
        })
      : null
  }

  /** Takes back a session's allow for a device; its agent's next use of it asks again. */
  revokeDevice(sessionId: string, deviceId: string): void {
    this.deviceTools?.revoke(sessionId, deviceId)
  }

  /** The MCP SDK; a failed load is tried again with the next request rather than kept. */
  private loadedSdk(): Promise<Sdk> {
    this.sdk ??= loadSdk().catch((error: unknown) => {
      this.sdk = null
      throw error
    })
    return this.sdk
  }

  /** Where a caller without a session works: what its running call names, or its connection does. */
  private contextOf(callerId: string): { project: string; folder?: string } | undefined {
    const call = this.callContexts.getStore()
    return call?.sessionId === callerId ? call : this.externalContexts.get(callerId)
  }

  /** Kettu's own tools as a plugin may see them: what this host has now and the user left on. */
  toolsForPlugins(): Tool[] {
    const { genui, decision, inbox } = this.deps
    const tools = [
      ...this.hostTools(),
      ...(genui ? GENUI_TOOLS : []),
      ...(decision ? DECISION_TOOLS : []),
      ...(inbox ? INBOX_TOOLS : []),
    ]
    return tools.filter(
      (tool) =>
        !this.isToolDisabledForSession(tool.name, null) &&
        (this.computerOn || !isComputerToolName(tool.name)),
    )
  }

  /** Runs one of Kettu's tools for a plugin, whose rules `plugin-runtime/kettu-tools.ts` checks. */
  async callForPlugin(
    caller: Caller,
    name: string,
    input: unknown,
    signal: AbortSignal,
  ): Promise<CallToolResult> {
    const sdk = await this.loadedSdk()
    if (!caller.external) {
      return this.callTool(sdk, null, caller, name, input, this.guideFlags, signal)
    }
    this.externalContexts.set(caller.sessionId, { project: '', folder: '' })
    return this.callContexts.run(caller, () =>
      this.callTool(sdk, null, caller, name, input, this.guideFlags, signal),
    )
  }

  /** Closes what a plugin opened through its calls, as when an external connection ends. */
  releasePlugin(callerId: string): void {
    this.externalContexts.set(callerId, { project: '', folder: '' })
    this.cleanupExternalConnection(callerId)
  }

  /** Whether an external MCP client connection is currently open in this host process. */
  hasExternalSession(connId: string): boolean {
    return this.externalContexts.has(connId)
  }

  /** `host:browser-waiting`: the call waits on a new origin, so its own limit grows to that wait. */
  browserWaiting(callId: number, waiting: boolean): void {
    this.browserTools.browserWaiting(callId, waiting)
  }

  /** Listens on a port the system picks; without it, sessions attach with no service. */
  async start(): Promise<void> {
    this.externalHttp.reset()
    if (this.server) return
    const server = http.createServer((req, res) => {
      this.handle(req, res).catch((error: unknown) => {
        this.deps.log('error', `The artifacts service failed: ${(error as Error).message}`)
        if (!res.headersSent) refuse(res, 500, 'The artifacts service failed')
        else res.destroy()
      })
    })
    try {
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject)
        server.listen(0, '127.0.0.1', () => {
          server.off('error', reject)
          resolve()
        })
      })
    } catch (error) {
      this.startError = (error as Error).message
      this.deps.log('error', `The artifacts service cannot listen: ${this.startError}`)
      return
    }
    this.startError = null
    server.on('error', (error) => {
      this.deps.log('error', `The artifacts service: ${error.message}`)
    })
    server.on('upgrade', (req: http.IncomingMessage, socket: Duplex, head: Buffer) => {
      socket.on('error', () => socket.destroy())
      this.upgrade(req, socket, head)
    })
    // The host's own channel keeps its process alive; the service alone must not.
    server.unref()
    this.server = server
    this.port = (server.address() as AddressInfo).port
  }

  /** Stops listening; every token ends with it. */
  async stop(): Promise<void> {
    const server = this.server
    this.server = null
    this.port = null
    await this.externalHttp.shutdown()
    await this.closeAllExternalConnections()
    await this.sessionBridges.closeAll()
    const live = [...this.mcpSessions.values()]
    this.mcpSessions.clear()
    await Promise.allSettled(live.map((session) => this.closeMcpSession(session)))
    this.grants.clear()
    this.revokedGrants.clear()
    this.sessions.clear()
    this.folders.clear()
    if (!server) return
    server.closeAllConnections()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }

  /** Updates local `kettu agents` CLI opt-in configuration (independent of external MCP). */
  configureCliAgents(settings: CliAgentsSettings): void {
    this.cliAgents.configure(settings)
  }

  /**
   * 同步更新对外开放 Kettu MCP 配置与本地 HTTP 令牌；
   * 仅操作独立外部 HTTP 端点与外部连接，绝不中断任何内部 Kettu 会话。
   */
  async configureExternal(
    settings: ExternalMcpSettings,
    token: string | null,
  ): Promise<{ port: number | null; error: string | null }> {
    const generation = this.externalHttp.beginGeneration()
    const task = this.externalConfigureChain.then(() =>
      this.applyExternalConfig(settings, token, generation),
    )
    this.externalConfigureChain = task.then(
      () => undefined,
      () => undefined,
    )
    return task
  }

  private async applyExternalConfig(
    settings: ExternalMcpSettings,
    token: string | null,
    generation: number,
  ): Promise<{ port: number | null; error: string | null }> {
    if (this.externalHttp.isStale(generation)) {
      return { port: this.externalHttp.port, error: this.externalHttp.error }
    }
    const prev = this.externalConfig
    const prevToken = this.externalToken
    this.externalConfig = { ...settings }
    this.externalToken = token

    if (!settings.enabled) {
      await this.externalHttp.stop()
      await this.closeAllExternalConnections()
      this.externalHttp.clearError()
      return { port: null, error: null }
    }

    if (prevToken !== null && prevToken !== token) {
      await this.closeExternalHttpSessions()
    }

    if (!settings.httpEnabled) {
      await this.externalHttp.stop()
      await this.closeExternalHttpSessions()
      this.externalHttp.clearError()
      return { port: null, error: null }
    }

    const needRestart =
      !this.externalHttp.active || prev.port !== settings.port || !prev.enabled || !prev.httpEnabled
    if (needRestart) {
      await this.externalHttp.stop()
      await this.closeExternalHttpSessions()
      await this.externalHttp.listen(
        settings.port,
        generation,
        () => this.externalConfig.enabled && this.externalConfig.httpEnabled,
      )
    }
    return { port: this.externalHttp.port, error: this.externalHttp.error }
  }

  /** 外部 MCP HTTP 端点当前监听端口；未启动时为 null。 */
  get externalListeningPort(): number | null {
    return this.externalHttp.port
  }

  /** 外部 MCP HTTP 端点完整 URL；未启动时为 null。 */
  get externalHttpUrl(): string | null {
    return this.externalHttp.port === null
      ? null
      : `http://127.0.0.1:${this.externalHttp.port}${SERVICE_PATH}`
  }

  /** 外部 MCP HTTP 端点最近一次启动失败原因。 */
  get externalError(): string | null {
    return this.externalHttp.error
  }

  /** 当前活跃的外部连接数（含 stdio 桥接与有状态 HTTP 会话）。 */
  get externalActiveConnections(): number {
    return this.externalBridges.size + this.externalHttpSessions.size
  }

  /** The tools this host has for a caller without a session, before anything is left out. */
  private hostTools(): Tool[] {
    const flags = this.guideFlags
    const hasGuideTopics = guideTopics(flags).length > 0
    const devicesOn = this.devicesOn
    const raw: Tool[] = [
      ...(hasGuideTopics ? [guideTool(flags)] : []),
      ...(this.skillTools ? SKILL_TOOLS : []),
      ...this.serviceTools.filter((tool) => devicesOn || !isDeviceToolName(tool.name)),
      ...(this.memoryOn ? MEMORY_TOOLS : []),
      ...(this.marketOn ? MARKET_TOOLS : []),
      ...(this.deps.extensions ? EXTENSION_TOOLS : []),
      ...(this.workflowTools?.enabled !== false ? WORKFLOW_TOOLS : []),
      ...(this.deps.settings ? SETTINGS_TOOLS : []),
      ...(this.deps.routines ? ROUTINE_TOOLS : []),
      ...(this.deps.mcp ? MCP_TOOLS : []),
      ...(this.deps.bots ? BOT_TOOLS : []),
      ...(this.deps.ssh?.listed() ?? []),
    ]
    return this.terminalTools?.listed(raw) ?? raw
  }

  /** 对外开放给外部 Agent 的工具列表（过滤强会话 UI、审批卡片工具以及主机全局禁用的内置能力）。 */
  externalTools(): Tool[] {
    return this.hostTools().filter(
      (tool) =>
        !EXTERNAL_EXCLUDED_TOOLS.has(tool.name) && !this.isToolDisabledForSession(tool.name, null),
    )
  }

  /**
   * Notifies every live stateful MCP session that the tool list changed, without interrupting
   * running sessions or failing if a client did not open an SSE stream.
   */
  async notifyToolsChanged(): Promise<void> {
    await this.notifyMcpSessions([...this.mcpSessions.values()])
    await this.sessionBridges.notifyAll(this.deps.log)
    const externalServers = [
      ...[...this.externalHttpSessions.values()].map((session) => session.server),
      ...[...this.externalBridges.values()].map((conn) => conn.server),
    ]
    if (externalServers.length > 0) {
      await Promise.allSettled(
        externalServers.map((server) => server.sendToolListChanged().catch(() => {})),
      )
    }
  }

  /** 内置 MCP 组/工具裁剪配置变化后，递增所有目录授权修订号并通知所有活跃 MCP 会话刷新工具清单。 */
  async notifyBuiltinConfigChanged(): Promise<void> {
    for (const grant of this.grants.values()) {
      grant.toolsRevision++
    }
    await this.notifyToolsChanged()
  }

  /** Refreshes grant tool revisions and cached memory-empty checks after memory switches change. */
  async notifyMemoryConfigChanged(): Promise<void> {
    for (const grant of this.grants.values()) {
      grant.toolsRevision++
      if ('sessionId' in grant) delete grant.memoryEmpty
    }
    await this.notifyToolsChanged()
  }

  /**
   * 通知指定 Kettu 会话所关联授权下的所有活跃有状态 MCP 会话刷新工具列表（例如工作流步骤绑定或状态切换时）。
   */
  async notifySessionToolsChanged(sessionId: string): Promise<void> {
    const key = this.sessions.get(sessionId)
    if (key === undefined) return
    const grant = this.grants.get(key)
    if (grant && 'sessions' in grant) {
      const nextExposure = this.workflowExposureOf(grant)
      if (nextExposure !== grant.workflowExposure) {
        grant.workflowExposure = nextExposure
        grant.toolsRevision++
      }
    } else if (grant) {
      grant.toolsRevision++
    }
    await this.notifyGrantToolsChanged(key)
  }

  private async notifyGrantToolsChanged(grantKey: string): Promise<void> {
    const targets = [...this.mcpSessions.values()].filter(
      (session) => session.grantKey === grantKey,
    )
    await this.notifyMcpSessions(targets)
    await this.sessionBridges.notifyGrant(grantKey, this.deps.log)
  }

  private async notifyMcpSessions(live: readonly McpHttpSession[]): Promise<void> {
    if (live.length === 0) return
    await Promise.allSettled(
      live.map(async (session) => {
        try {
          await session.server.sendToolListChanged()
        } catch (error) {
          this.deps.log(
            'warn',
            `Could not notify an MCP session of tool list changes: ${(error as Error).message}`,
          )
        }
      }),
    )
  }

  /** 按平台规则规范化目录路径键，避免 Windows 大小写或分隔符差异导致同目录授权分裂。 */
  private folderKey(folder: string): string {
    return pathKey(folder, this.platform)
  }

  /** 计算共享目录授权当前对应的工作流工具暴露形态。 */
  private workflowExposureOf(grant: FolderGrant): 'ordinary' | 'step' | 'mixed' {
    return this.workflowTools?.folderExposure(grant.sessions) ?? 'ordinary'
  }

  get url(): string | null {
    return this.port === null ? null : `http://127.0.0.1:${this.port}${SERVICE_PATH}`
  }

  /** The port it listens on, so main can refuse a page's requests to it. */
  get listeningPort(): number | null {
    return this.port
  }

  /** Why it does not listen, from its last try; null while it does. */
  get error(): string | null {
    return this.startError
  }

  /** Whether Kettu's global/project memory is on. */
  private get memoryOn(): boolean {
    return this.memoryTools !== null && this.deps.memory?.service.enabled === true
  }

  /** Whether Kettu's Bot memory layer is enabled independently (defaults to `enabled` on stubs). */
  private get botMemoryOn(): boolean {
    const service = this.deps.memory?.service
    if (this.memoryTools === null || !service) return false
    return (service.botEnabled ?? service.enabled) === true
  }

  /** Whether `sessionId` belongs to a Bot (main/sibling/channel chat, work session, or Bot routine). */
  private isBotSession(sessionId: string | null): boolean {
    if (sessionId === null) return false
    const role = this.sessionRoleOf(sessionId)
    if (role.origin === 'bot_main' || role.origin === 'bot_work' || role.isBotRoutine === true) {
      return true
    }
    const key = this.sessions.get(sessionId)
    const grant = key === undefined ? undefined : this.grants.get(key)
    const project = grant && 'project' in grant ? grant.project : ''
    return Boolean(this.deps.memory?.botOf?.({ sessionId, project }))
  }

  /** Whether Kettu memory tools and guide hints are active for `sessionId`. */
  private memoryEnabledFor(sessionId: string | null): boolean {
    if (this.memoryOn) return true
    if (!this.botMemoryOn) return false
    return this.isBotSession(sessionId)
  }

  /** Whether any session attached to `grant` has Kettu memory active. */
  private memoryEnabledForGrant(grant: Grant, sessionId: string | null): boolean {
    if (sessionId !== null) return this.memoryEnabledFor(sessionId)
    if (this.memoryOn) return true
    if (!this.botMemoryOn) return false
    if ('sessions' in grant) {
      for (const id of grant.sessions) {
        if (this.isBotSession(id)) return true
      }
    }
    return false
  }

  /** Whether the host's Kettu account is signed in with Kettu's services on, for the Marketplace. */
  private get marketOn(): boolean {
    return this.deps.market?.on === true
  }

  /**
   * 运行时安全兜底：
   * - Workflow 步骤会话强制保留 `report_step` / `pick_step_agents`，防止工作流执行卡死；
   * - Bot 主会话与工作会话强制保留 Bot 协作工具与基础会话派发工具，防止日常裁剪影响后台 Bot。
   */
  private isRuntimeProtected(name: string, sessionId: string | null): boolean {
    if (sessionId === null) return false
    if (STEP_TOOL_NAMES.includes(name) && this.workflowTools?.isStep(sessionId) === true) {
      return true
    }
    const { origin, routineAllowSubsessions, isBotRoutine } = this.sessionRoleOf(sessionId)
    if (
      origin === 'bot_main' ||
      origin === 'bot_work' ||
      (origin === 'routine' && isBotRoutine === true && routineAllowSubsessions === true)
    ) {
      if (isBotToolName(name) || isSessionToolName(name)) return true
    }
    return false
  }

  /** 判断指定内置工具对某会话是否被主机全局裁剪配置禁用（协议基础工具与受保护会话工具永不禁用）。 */
  private isToolDisabledForSession(name: string, sessionId: string | null): boolean {
    if (INFRA_TOOLS.has(name)) return false
    if (this.deps.plugins?.has(name)) return false
    if (this.isRuntimeProtected(name, sessionId)) return false
    const filter = this.deps.builtinFilter?.()
    if (!filter) return false
    const group = TOOL_GROUPS.get(name)
    return isBuiltinToolDisabled(filter, group, name)
  }

  /** 计算当前实际关闭的内置能力组集合（含显式整组关闭以及组内工具已被单工具项全关的分组）。 */
  private effectiveDisabledGroups(): KettuBuiltinGroup[] {
    const filter = this.deps.builtinFilter?.()
    const explicit = new Set<KettuBuiltinGroup>(filter?.disabledGroups ?? [])
    if (filter?.disabledTools?.length) {
      const disabledTools = new Set(filter.disabledTools)
      const byGroup = new Map<KettuBuiltinGroup, string[]>()
      for (const tool of this.availableTools(undefined, undefined, false)) {
        if (INFRA_TOOLS.has(tool.name) || this.deps.plugins?.has(tool.name)) continue
        const group = TOOL_GROUPS.get(tool.name)
        if (!group || group === 'plugins') continue
        const list = byGroup.get(group) ?? []
        list.push(tool.name)
        byGroup.set(group, list)
      }
      for (const [group, names] of byGroup) {
        if (names.length > 0 && names.every((name) => disabledTools.has(name))) {
          explicit.add(group)
        }
      }
    }
    return KETTU_BUILTIN_GROUPS.filter((group) => explicit.has(group))
  }

  /** 计算指定会话的受保护能力组集合（步骤会话保护 workflows；Bot 会话保护 bots 与 sessions）。 */
  private protectedGroupsFor(sessionId: string | null): ReadonlySet<KettuBuiltinGroup> {
    const groups = new Set<KettuBuiltinGroup>()
    if (sessionId === null) return groups
    if (this.workflowTools?.isStep(sessionId) === true) groups.add('workflows')
    const { origin, routineAllowSubsessions, isBotRoutine } = this.sessionRoleOf(sessionId)
    if (
      origin === 'bot_main' ||
      origin === 'bot_work' ||
      (origin === 'routine' && isBotRoutine === true && routineAllowSubsessions === true)
    ) {
      groups.add('bots')
      groups.add('sessions')
    }
    return groups
  }

  /** 判断内置 MCP 的 `memory` 能力组是否已整体关闭（显式整组关闭或全部记忆工具已单关）。 */
  isMemoryGroupDisabled(): boolean {
    return this.effectiveDisabledGroups().includes('memory')
  }

  /** 返回指定会话当前有效的记忆 MCP 工具集合；记忆总开关关闭或全部记忆工具禁用时返回 null。 */
  memoryAccessFor(sessionId: string | null = null): MemoryToolAccess | null {
    if (!this.memoryEnabledFor(sessionId)) return null
    const access: MemoryToolAccess = {
      read: !this.isToolDisabledForSession(READ_MEMORY_TOOL, sessionId),
      list: !this.isToolDisabledForSession(LIST_MEMORIES_TOOL, sessionId),
      write: !this.isToolDisabledForSession(REMEMBER_TOOL, sessionId),
      update: !this.isToolDisabledForSession(UPDATE_MEMORY_TOOL, sessionId),
      forget: !this.isToolDisabledForSession(FORGET_MEMORY_TOOL, sessionId),
    }
    return access.read || access.list || access.write || access.update || access.forget
      ? access
      : null
  }

  /** 返回适用于指定会话的 GuideFlags（普通会话与全局一致；步骤/Bot 会话放行受保护能力组）。 */
  private guideFlagsFor(sessionId: string | null): GuideFlags {
    const filter = this.deps.builtinFilter?.()
    const protectedGroups = this.protectedGroupsFor(sessionId)
    const disabledGroups = this.effectiveDisabledGroups().filter(
      (group) => !protectedGroups.has(group),
    )
    const disabledTools = (filter?.disabledTools ?? []).filter(
      (name) => !this.isRuntimeProtected(name, sessionId),
    )
    const disabledSkills = this.deps.disabledBuiltinSkills?.()
    const browserNavigateOff = this.isToolDisabledForSession('browser_navigate', sessionId)
    return {
      computer: this.computerOn,
      market: this.marketOn,
      ...(this.deps.extensions !== undefined ? { extensions: true } : {}),
      suggest: this.workflowTools?.suggests ?? false,
      workflows: this.workflowTools?.enabled ?? true,
      memory: this.memoryEnabledFor(sessionId),
      passwords: this.deps.terminals?.passwords?.() === true,
      ssh: (this.deps.ssh?.listed().length ?? 0) > 0,
      devices: this.devicesOn,
      fileAccess: this.deps.fileAccess !== undefined,
      ...(disabledGroups.length > 0 ? { disabledGroups } : {}),
      ...(disabledTools.length > 0 ? { disabledTools } : {}),
      ...(disabledSkills && disabledSkills.length > 0 ? { disabledSkills } : {}),
      ...(browserNavigateOff ? { browserNavigateOff: true } : {}),
    }
  }

  /**
   * Whether none of `tools` is a built-in one the user can turn off: the tools always listed, the
   * plugins' and the user's own MCP servers do not count.
   */
  private noBuiltins(tools: readonly Tool[]): boolean {
    return tools.every(
      (tool) => INFRA_TOOLS.has(tool.name) || this.deps.plugins?.has(tool.name) === true,
    )
  }

  /** Whether the session's agent has the tool now. */
  offersTool(sessionId: string, name: string): boolean {
    const key = this.sessions.get(sessionId)
    const grant = key === undefined ? undefined : this.grants.get(key)
    return this.allTools(grant, sessionId).some((tool) => tool.name === name)
  }

  /** The groups of the tools the session's agent has now; null for one that was given none. */
  groupsOf(sessionId: string): McpToolGroup[] | null {
    const key = this.sessions.get(sessionId)
    const grant = key === undefined ? undefined : this.grants.get(key)
    if (!grant) return null
    const groups = this.allTools(grant, sessionId).map(({ name }) =>
      this.deps.plugins?.has(name) ? 'plugins' : (TOOL_GROUPS.get(name) ?? 'sessions'),
    )
    return [...new Set(groups)].sort()
  }

  /** Whether every built-in tool is off for the session, which is then told only `DIAGRAM_HINT`. */
  builtinsOff(sessionId: string): boolean {
    const key = this.sessions.get(sessionId)
    const grant = key === undefined ? undefined : this.grants.get(key)
    return this.noBuiltins(this.allTools(grant, sessionId))
  }

  /** The features that are on, which decide what agents are told and which skills they get. */
  get guideFlags(): GuideFlags {
    return this.guideFlagsFor(null)
  }

  /** Whether Computer use is available on this host and enabled in host settings. */
  private get computerOn(): boolean {
    return this.deps.computer !== undefined && this.deps.computer.enabled?.() !== false
  }

  /** 主机上找到了设备工具，或还不知道；否则不列 device_* 工具和设备的说明。 */
  private get devicesOn(): boolean {
    return this.deps.devices?.found?.() !== false
  }

  /**
   * The paragraph that goes into an agent's own instructions, or ahead of its first prompt: where
   * Kettu's tools are, and the skills or the guide's topics that say when to use them.
   */
  guidePrompt(
    skills: boolean,
    listing: ToolListing = 'all',
    suggests: ServiceSuggestMode = false,
    plan = true,
    sessionId?: string,
  ): string {
    const resolvedSessionId = sessionId ?? null
    const flags = this.guideFlagsFor(resolvedSessionId)
    const key = resolvedSessionId === null ? undefined : this.sessions.get(resolvedSessionId)
    const grant = key === undefined ? undefined : this.grants.get(key)
    const tools = this.allTools(grant, resolvedSessionId)
    const hasGated = (grant?.gated.size ?? 0) > 0
    const hasTools = !this.noBuiltins(tools)
    const hasGatewayTools =
      listing === 'core'
        ? gatewayHasHidden(tools, hasGated)
        : listing === 'tiered'
          ? grant
            ? tools.some((tool) => this.heldBack(grant, tool.name, resolvedSessionId))
            : tools.some((tool) => TIERED_TOOLS.has(tool.name))
          : false
    const hasSkillsTool =
      !skills &&
      (resolvedSessionId !== null
        ? Boolean(this.skillTools?.listed(resolvedSessionId))
        : this.skillTools !== null)
    const text = guidePrompt(flags, skills, listing, {
      hasTools,
      hasGatewayTools,
      hasSkillsTool,
      replyCards: replyCardsPrompt(this.deps.replyCards?.() ?? 'off'),
    })
    if (!hasTools) return text
    // set_plan 的描述不再携带规则，所以凡是列出它的会话都在这里收到完整的 plan 规则（plan 组或 set_plan 关闭时同步省略）。
    const planActive = plan && !this.isToolDisabledForSession(PLAN_TOOL, resolvedSessionId)
    const withPlan = planActive ? `${text}\n\n${PLAN_PROMPT}` : text
    const mode = normalizeSuggestMode(suggests)
    if (mode === 'tool') return this.suggestTools ? `${withPlan}\n\n${SUGGEST_PROMPT}` : withPlan
    if (mode === 'marker') return `${withPlan}\n\n${SUGGEST_MARKER_PROMPT}`
    return withPlan
  }

  /**
   * What `tools/list` answers now: for an agent that drops tools, the core and the gateway; for
   * one with a tiered list, all but the tools it holds back and the gateway to those.
   */
  private listedTools(grant?: Grant): Tool[] {
    const tools = this.allTools(grant)
    if (grant?.gateway) return gatewayList(tools, grant.gated.size > 0)
    if (grant?.tiered) return tieredList(tools, (tool) => this.heldBack(grant, tool.name))
    return tools
  }

  /**
   * `tools/list` 的回答：会话开始时记忆为空，则只作用于已有条目的记忆工具不再预先加载，
   * 仍可按需搜到；其余同 `listedTools`。
   */
  private async answeredTools(grant: Grant): Promise<Tool[]> {
    const listed = this.listedTools(grant)
    const tools =
      'sessionId' in grant && (await (grant.memoryEmpty ??= this.memoryListsNothing(grant)))
        ? listed.map((tool) => {
            if (!ENTRY_MEMORY_TOOLS.has(tool.name)) return tool
            // 这几个工具的 _meta 只用来标记预先加载。
            const deferred: Tool = { ...tool }
            delete deferred._meta
            return deferred
          })
        : listed
    return grant.geminiSchema ? tools.map(toGeminiCompatibleTool) : tools
  }

  /**
   * Resolves the session's upfront direct MCP tool names from `answeredTools()` (tools marked
   * `alwaysLoad`), reusing the grant's cached initial memory-empty check so the exposed set stays
   * stable across the session's lifetime and preserves prompt cache prefixes.
   */
  async directToolsForSession(sessionId: string): Promise<string[] | undefined> {
    const key = this.sessions.get(sessionId)
    const grant = key === undefined ? undefined : this.grants.get(key)
    if (!grant) return undefined
    const tools = await this.answeredTools(grant)
    return tools
      .filter(
        (tool) =>
          tool._meta?.['anthropic/alwaysLoad'] === true ||
          tool._meta?.['antigravity/alwaysLoad'] === true,
      )
      .map((tool) => tool.name)
  }

  /**
   * 会话可见的记忆（项目层与全局层）是否为空，判断与记忆索引的精简尾注一致：Bot 会话还看得到
   * Bot 的记忆，按非空处理；读不到时也按非空处理，保持预先加载。
   */
  private async memoryListsNothing(grant: SessionGrant): Promise<boolean> {
    const memory = this.deps.memory
    if (!memory || !this.memoryEnabledFor(grant.sessionId)) return false
    try {
      const caller = { sessionId: grant.sessionId, project: grant.project }
      if (
        (memory.service.botEnabled ?? memory.service.enabled) &&
        this.isBotSession(grant.sessionId)
      ) {
        return false
      }
      if (!memory.service.enabled) return false
      return await memory.service.listsNothing(memory.projectOf(caller))
    } catch {
      return false
    }
  }

  /**
   * Whether a tiered list holds the tool behind the gateway. A Bot's own sessions work through
   * the Bot tools, so those stay listed there.
   */
  private heldBack(grant: Grant, name: string, callerSessionId?: string | null): boolean {
    if (!TIERED_TOOLS.has(name)) return false
    if (!isBotToolName(name)) return true
    const sessionId =
      callerSessionId !== undefined
        ? callerSessionId
        : 'sessionId' in grant
          ? grant.sessionId
          : null
    if (sessionId !== null) {
      const { origin } = this.sessionRoleOf(sessionId)
      return origin !== 'bot_main' && origin !== 'bot_work'
    }
    if ('sessions' in grant) {
      for (const id of grant.sessions) {
        const { origin } = this.sessionRoleOf(id)
        if (origin === 'bot_main' || origin === 'bot_work') return false
      }
    }
    return true
  }

  /** Resolves the caller session's role and flags for role-scoped MCP tool exposure. */
  private sessionRoleOf(sessionId: string | null): {
    origin: ToolSessionOrigin | null
    isDerived: boolean
    isSubsession?: boolean
    hasWorktree?: boolean
    answersChannel?: boolean
    routineAllowSubsessions?: boolean
    routineOwnerTurn?: boolean
    isBotRoutine?: boolean
  } {
    if (!sessionId) return { origin: null, isDerived: false }
    const info =
      typeof this.deps.sessions?.info === 'function' ? this.deps.sessions.info(sessionId) : null
    if (!info) return { origin: null, isDerived: false }
    if (info.sideOf) return this.sessionRoleOf(info.sideOf)
    return {
      origin: info.origin ?? 'user',
      isDerived: info.startedBy != null,
      ...(info.parentId != null ? { isSubsession: true } : {}),
      ...(info.origin === 'bot_work'
        ? { hasWorktree: typeof info.worktreePath === 'string' && info.worktreePath !== '' }
        : {}),
      ...((info.origin === 'bot_main' || info.origin === 'bot_work') &&
      this.deps.bots?.answersChannel?.(sessionId)
        ? { answersChannel: true }
        : {}),
      ...(info.origin === 'routine'
        ? {
            routineAllowSubsessions: info.routineAllowSubsessions === true,
            routineOwnerTurn: info.routineOwnerTurn === true,
            isBotRoutine: info.botId !== null && info.botId !== undefined,
          }
        : {}),
    }
  }

  /**
   * The session whose tools a list shows: the caller's or the token's, and for a side chat the one
   * it belongs to, so that the start of its prompt is the one that session's cache holds.
   */
  private listedFor(grant?: Grant, callerSessionId?: string | null): string | null {
    const own = grant && 'sessionId' in grant ? grant.sessionId : null
    const id = callerSessionId === undefined ? own : callerSessionId
    return id === null ? null : (this.deps.sessions?.info?.(id)?.sideOf ?? id)
  }

  private refusedAside(sessionId: string, name: string): CallToolResult | null {
    if (!this.deps.sessions?.looksOnly?.(sessionId)) return null
    return refusedAside(name, this.allTools(undefined, sessionId))
  }

  /**
   * 返回当前主机与会话角色在应用用户禁用配置前的全量可用工具；
   * `includeGuide` 为 false 时跳过 `guideTool`（避免 `effectiveDisabledGroups` 计算 `guideFlags` 递归）。
   */
  private availableTools(
    grant?: Grant,
    callerSessionId?: string | null,
    includeGuide = true,
  ): Tool[] {
    const sessionId = this.listedFor(grant, callerSessionId)
    const folderSessions =
      callerSessionId === undefined && grant && 'sessions' in grant ? grant.sessions : null
    const role = this.sessionRoleOf(sessionId)
    // 按名字取该角色的版本：同名工具的声明可能随角色收窄（如非 Bot 会话的 start_session）。
    const roleSessionTools = new Map(sessionToolsForRole(role).map((tool) => [tool.name, tool]))
    // Without a session, as for the Marketplace's page, every tool some agent gets.
    const skills = grant
      ? sessionId !== null
        ? Boolean(this.skillTools?.listed(sessionId))
        : folderSessions !== null &&
          [...folderSessions].some((id) => this.skillTools?.listed(id) === true)
      : this.skillTools
    const base = this.terminalTools?.listed(this.serviceTools) ?? this.serviceTools
    const devicesOn = this.devicesOn
    const computerOn = this.computerOn
    const filteredBase = base.flatMap((tool) => {
      if (!devicesOn && isDeviceToolName(tool.name)) return []
      if (!computerOn && isComputerToolName(tool.name)) return []
      if (!isSessionToolName(tool.name)) return [tool]
      const own = roleSessionTools.get(tool.name)
      return own ? [own] : []
    })
    const serviceTools =
      grant && !grant.plan
        ? filteredBase.filter((tool) => !isPlanToolName(tool.name))
        : filteredBase
    const botTools = this.deps.bots ? botToolsForRole(role) : []
    const workflowTools =
      folderSessions !== null
        ? (this.workflowTools?.listedForSessions(folderSessions) ?? [])
        : (this.workflowTools?.listed(sessionId) ?? [])
    const memoryTools =
      grant === undefined && callerSessionId === undefined
        ? this.memoryOn || this.botMemoryOn
          ? MEMORY_TOOLS
          : []
        : sessionId !== null
          ? memoryToolsFor({
              globalProject: this.memoryOn,
              bot: this.botMemoryOn && this.isBotSession(sessionId),
            })
          : folderSessions !== null
            ? memoryToolsFor({
                globalProject: this.memoryOn,
                bot: this.botMemoryOn && [...folderSessions].some((id) => this.isBotSession(id)),
              })
            : this.memoryOn
              ? MEMORY_TOOLS
              : []
    const guide = includeGuide ? [guideTool(this.guideFlagsFor(sessionId))] : []
    return [
      ...guide,
      ...(skills ? SKILL_TOOLS : []),
      ...serviceTools,
      // Without a session, as for the Marketplace's page, while some agent may get it.
      ...(this.suggestTools && (grant ? grant.suggests : true) ? SUGGEST_TOOLS : []),
      ...memoryTools,
      ...(this.marketOn ? MARKET_TOOLS : []),
      ...(this.deps.extensions ? EXTENSION_TOOLS : []),
      ...workflowTools,
      ...(this.deps.settings ? SETTINGS_TOOLS : []),
      ...(this.deps.routines ? ROUTINE_TOOLS : []),
      ...(this.deps.mcp ? MCP_TOOLS : []),
      ...botTools,
      ...(this.deps.genui ? GENUI_TOOLS : []),
      ...(this.deps.decision ? DECISION_TOOLS : []),
      ...(this.deps.inbox ? INBOX_TOOLS : []),
      ...(this.deps.fileAccess ? FILE_ACCESS_TOOLS : []),
      ...(this.deps.ssh?.listed() ?? []),
      ...(this.deps.plugins?.listed(sessionId) ?? []),
    ]
  }

  /**
   * Every tool the session may use now; a step's session alone gets the step's tools.
   * 当已知具体调用方 `callerSessionId`（`tools/call` 阶段）时严格按该会话解析；
   * 共享目录授权（`FolderGrant`）在 `tools/list` 阶段无调用方会话 ID，则按目录内全部活跃会话汇总工作流工具。
   */
  private allTools(grant?: Grant, callerSessionId?: string | null): Tool[] {
    const sessionId = this.listedFor(grant, callerSessionId)
    const folderSessions =
      callerSessionId === undefined && grant && 'sessions' in grant ? grant.sessions : null
    const flags = this.guideFlagsFor(sessionId)
    let hasGuideTopics = guideTopics(flags).length > 0
    if (!hasGuideTopics && folderSessions !== null) {
      for (const id of folderSessions) {
        if (guideTopics(this.guideFlagsFor(id)).length > 0) {
          hasGuideTopics = true
          break
        }
      }
    }
    return this.availableTools(grant, callerSessionId, hasGuideTopics).filter((tool) => {
      if (folderSessions !== null) {
        // 共享目录授权下只要目录内任一活跃会话对该工具受保护（或全局未禁用），就保留在清单中，调用阶段再按具体会话把关。
        if (!this.isToolDisabledForSession(tool.name, null)) return true
        for (const id of folderSessions) {
          if (!this.isToolDisabledForSession(tool.name, id)) return true
        }
        return false
      }
      return !this.isToolDisabledForSession(tool.name, sessionId)
    })
  }

  /** 返回主机全量可用内置工具摘要（含字节数、开关状态与加载层级标注），供市场详情页管理。 */
  toolSummaries(): McpToolSummary[] {
    return this.availableTools().map((tool) => {
      const locked = INFRA_TOOLS.has(tool.name)
      const isPlugin = this.deps.plugins?.has(tool.name) === true
      const group: McpToolGroup = isPlugin ? 'plugins' : (TOOL_GROUPS.get(tool.name) ?? 'sessions')
      const off = !locked && !isPlugin && this.isToolDisabledForSession(tool.name, null)
      const readOnly = tool.annotations?.readOnlyHint === true
      return {
        name: tool.name,
        description: firstSentence(tool.description ?? ''),
        group,
        asks: ASKING_TOOLS.has(tool.name),
        // 仅按实际发送给模型的声明字段（name / description / inputSchema）估算体积，排除本地校验用 outputSchema 等元数据。
        bytes: Buffer.byteLength(JSON.stringify(declared(tool)), 'utf8'),
        off,
        ...(tool._meta?.['anthropic/alwaysLoad'] === true ||
        tool._meta?.['antigravity/alwaysLoad'] === true
          ? { alwaysLoad: true }
          : {}),
        ...(CORE_TOOLS.has(tool.name) ? { core: true } : {}),
        ...(TIERED_TOOLS.has(tool.name) ? { tiered: true } : {}),
        ...(readOnly ? { readOnly: true } : {}),
        ...(locked ? { locked: true } : {}),
      }
    })
  }

  /**
   * What an attach of the session passes in `mcpServers`: the service with the session's token,
   * made at its first attach and kept while it stays in memory, since Codex ignores new servers
   * when it resumes a session it still holds open. Empty while the service is not running.
   * `listing` says how the tools are listed (see `ToolListing`); `suggests` selects tool, marker,
   * or disabled next-message suggestions; `plan` controls whether Kettu's `set_plan` tool and
   * prompt are exposed; `skills`, that the agent loads Kettu's skills, shortens the instructions.
   */
  servers(
    sessionId: string,
    project: string,
    listing: ToolListing = 'all',
    suggests: ServiceSuggestMode = false,
    plan = true,
    skills = false,
    geminiSchema = false,
    bridge?: string | null,
  ): McpServer[] {
    const url = this.url
    if (!url) return []
    const grant = this.sessionGrant(sessionId, project, true)
    return this.ownEntry(url, grant, listing, suggests, plan, skills, geminiSchema, bridge)
  }

  /** Sets what the grant lists and how, and gives the server's entry for it. */
  private ownEntry(
    url: string,
    grant: Grant,
    listing: ToolListing,
    suggests: ServiceSuggestMode,
    plan: boolean,
    skills: boolean,
    geminiSchema = false,
    bridge?: string | null,
  ): McpServer[] {
    const mode = normalizeSuggestMode(suggests)
    grant.gateway = listing === 'core'
    grant.tiered = listing === 'tiered'
    grant.skills = skills
    grant.suggests = mode === 'tool'
    grant.plan = plan
    grant.geminiSchema = geminiSchema
    if ('sessionId' in grant) grant.memoryEmpty ??= this.memoryListsNothing(grant)
    const revision = grant.toolsRevision
    const grantSessionId = 'sessionId' in grant ? grant.sessionId : null
    const isStepSession =
      grantSessionId !== null && this.workflowTools?.isStep(grantSessionId) === true
    // Scope per-session HTTP MCP URLs by session and workflow role so shared app-servers (such as
    // Codex) never reuse a cached ordinary-session Kettu tool catalog on a workflow step thread.
    const serverUrl =
      grantSessionId !== null
        ? `${url}?scope=${isStepSession ? 'step' : 'session'}&session=${encodeURIComponent(grantSessionId)}`
        : url
    const effectivePlan = plan && !this.isToolDisabledForSession(PLAN_TOOL, grantSessionId)
    const listedId = this.listedFor(grant)
    const flags = this.guideFlagsFor(listedId)
    const hasGuideTopics = guideTopics(flags).length > 0
    const hasTieredHeld =
      grant.tiered &&
      this.allTools(grant).some((tool) => this.heldBack(grant, tool.name, grantSessionId))
    return entry(
      serverUrl,
      grant.token,
      this.guidePrompt(skills, listing, mode, effectivePlan, listedId ?? undefined),
      effectivePlan,
      mode,
      hasTieredHeld,
      revision,
      (name) =>
        (!hasGuideTopics && name === GUIDE_TOOL) ||
        (this.deps.computer?.enabled?.() === false && isComputerToolName(name)) ||
        (this.memoryTools !== null &&
          !this.memoryEnabledForGrant(grant, grantSessionId) &&
          isMemoryToolName(name)) ||
        (grantSessionId !== null
          ? this.isToolDisabledForSession(name, grantSessionId)
          : !STEP_TOOL_NAMES.includes(name) && this.isToolDisabledForSession(name, null)),
      bridge && this.port !== null
        ? { command: bridge, origin: `http://127.0.0.1:${this.port}` }
        : null,
    )
  }

  /**
   * How an attach of the session reaches the library's servers: the same token as for the service
   * itself, from `process` and its folder for an agent that keeps one server of a name per folder.
   * A token made here alone reaches only the servers it is handed. An attach hands a session its
   * whole set, so it replaces the set before; a folder's token reaches what any of its sessions
   * was handed. Null while the service is not running.
   */
  routerAccess(
    sessionId: string,
    project: string,
    process: AgentProcess | null,
  ): {
    origin: string
    token: string
    allow(serverIds: readonly string[]): void
    gate(serverIds: readonly string[]): void
  } | null {
    if (this.port === null) return null
    const grant = process
      ? this.folderGrant(process, project, sessionId, false)
      : this.sessionGrant(sessionId, project, false)
    if (!process) {
      grant.servers = new Set()
      grant.gated = new Set()
    }
    return {
      origin: `http://127.0.0.1:${this.port}`,
      token: grant.token,
      allow: (serverIds) => {
        for (const id of serverIds) grant.servers.add(id)
      },
      gate: (serverIds) => {
        for (const id of serverIds) {
          grant.servers.add(id)
          grant.gated.add(id)
        }
      },
    }
  }

  private sessionGrant(sessionId: string, project: string, own: boolean): SessionGrant {
    const held = this.sessions.get(sessionId)
    let grant = held === undefined ? undefined : this.grants.get(held)
    if (
      !grant ||
      !('sessionId' in grant) ||
      this.folderKey(grant.project) !== this.folderKey(project)
    ) {
      this.revoke(sessionId)
      grant = {
        token: newToken(),
        sessionId,
        project,
        toolsRevision: 0,
        own,
        connected: false,
        gateway: false,
        tiered: false,
        skills: false,
        suggests: false,
        plan: true,
        geminiSchema: false,
        servers: new Set(),
        gated: new Set(),
      }
      this.sessions.set(sessionId, this.add(grant))
    }
    if (own) grant.own = true
    return grant
  }

  /**
   * The same for an agent that keeps one server of a name per folder and names the session on
   * each call: one token for the process and folder, kept until the process exits so the mounted
   * folder MCP transport never loses auth between session close and reopen while `callerOf()`
   * still restricts tool execution to active sessions in `grant.sessions`.
   */
  folderServers(
    process: AgentProcess,
    folder: string,
    sessionId: string,
    listing: ToolListing = 'all',
    suggests: ServiceSuggestMode = false,
    plan = true,
    skills = false,
    geminiSchema = false,
    bridge?: string | null,
  ): McpServer[] {
    const url = this.url
    if (!url) return []
    const grant = this.folderGrant(process, folder, sessionId, true)
    return this.ownEntry(url, grant, listing, suggests, plan, skills, geminiSchema, bridge)
  }

  private folderGrant(
    process: AgentProcess,
    folder: string,
    sessionId: string,
    own: boolean,
  ): FolderGrant {
    let byFolder = this.folders.get(process)
    if (!byFolder) {
      byFolder = new Map()
      this.folders.set(process, byFolder)
      const exited = (): void => this.exited(process)
      void process.closed.then(exited, exited)
    }
    const dirKey = this.folderKey(folder)
    let key = byFolder.get(dirKey)
    let grant = key === undefined ? undefined : this.grants.get(key)
    const created = key === undefined || !grant || 'sessionId' in grant
    if (created) {
      grant = {
        token: newToken(),
        project: folder,
        folderKey: dirKey,
        process,
        sessions: new Set(),
        workflowExposure: 'ordinary',
        toolsRevision: 0,
        own,
        connected: false,
        gateway: false,
        tiered: false,
        skills: false,
        suggests: false,
        plan: true,
        geminiSchema: false,
        servers: new Set(),
        gated: new Set(),
      }
      key = this.add(grant)
      byFolder.set(dirKey, key)
    }
    const folderGrant = grant as FolderGrant
    const prevExposure = folderGrant.workflowExposure
    const prevBotMemory =
      !this.memoryOn &&
      this.botMemoryOn &&
      [...folderGrant.sessions].some((id) => this.isBotSession(id))
    if (this.sessions.get(sessionId) !== key) {
      this.leave(sessionId)
      folderGrant.sessions.add(sessionId)
      this.sessions.set(sessionId, key!)
    }
    if (own) folderGrant.own = true
    const nextExposure = this.workflowExposureOf(folderGrant)
    const nextBotMemory =
      !this.memoryOn &&
      this.botMemoryOn &&
      [...folderGrant.sessions].some((id) => this.isBotSession(id))
    folderGrant.workflowExposure = nextExposure
    if (!created && (nextExposure !== prevExposure || nextBotMemory !== prevBotMemory)) {
      folderGrant.toolsRevision++
      void this.notifyGrantToolsChanged(key!)
    }
    return folderGrant
  }

  /**
   * Whether the session's current Kettu HTTP MCP grant has received at least one authenticated
   * request from its agent process. Returns `null` when no active own-server grant exists.
   */
  hasSessionConnected(sessionId: string): boolean | null {
    const key = this.sessions.get(sessionId)
    const grant = key === undefined ? undefined : this.grants.get(key)
    if (!grant || !grant.own) return null
    return grant.connected
  }

  /** The session left memory: it closed, was released or was deleted. */
  revoke(sessionId: string): void {
    this.tools.forget(sessionId)
    this.dataTools?.forget(sessionId)
    this.planTools.forget(sessionId)
    this.leave(sessionId)
  }

  private add(grant: Grant): string {
    const key = digest(grant.token)
    this.grants.set(key, grant)
    return key
  }

  /**
   * Ends a session's grant. A `SessionGrant` is revoked immediately; a `FolderGrant` stays valid
   * while its agent process remains alive (for example, OpenCode keeps `kettu` mounted per folder
   * until `opencode serve` exits), so leaving only removes the session from `grant.sessions` and
   * updates workflow exposure without tearing down the folder's live SSE stream until `exited()`.
   */
  private leave(sessionId: string): void {
    const key = this.sessions.get(sessionId)
    if (key === undefined) return
    this.sessions.delete(sessionId)
    const grant = this.grants.get(key)
    if (!grant) return
    if ('sessionId' in grant) {
      this.grants.delete(key)
      this.rememberRevoked(key)
      this.closeGrantSessions(key)
      this.deps.router?.forget(key)
      return
    }
    const prevBotMemory =
      !this.memoryOn && this.botMemoryOn && [...grant.sessions].some((id) => this.isBotSession(id))
    grant.sessions.delete(sessionId)
    const nextExposure = this.workflowExposureOf(grant)
    const nextBotMemory =
      !this.memoryOn && this.botMemoryOn && [...grant.sessions].some((id) => this.isBotSession(id))
    if (nextExposure !== grant.workflowExposure || nextBotMemory !== prevBotMemory) {
      grant.workflowExposure = nextExposure
      grant.toolsRevision++
      void this.notifyGrantToolsChanged(key)
    }
  }

  /** The process exited: its folder tokens end, and its sessions get new ones as they attach. */
  private exited(process: AgentProcess): void {
    const byFolder = this.folders.get(process)
    if (!byFolder) return
    this.folders.delete(process)
    for (const key of byFolder.values()) {
      const grant = this.grants.get(key)
      this.grants.delete(key)
      this.rememberRevoked(key)
      this.closeGrantSessions(key)
      this.deps.router?.forget(key)
      if (!grant || 'sessionId' in grant) continue
      for (const sessionId of grant.sessions) {
        if (this.sessions.get(sessionId) === key) this.sessions.delete(sessionId)
      }
    }
  }

  /** 关闭单个有状态 MCP 会话：先取消并兜底结束尚未回包的在途 POST，避免 SDK 关闭后客户端静默挂起。 */
  private async closeMcpSession(session: McpHttpSession): Promise<void> {
    for (const [res, controller] of [...session.inFlight]) {
      session.inFlight.delete(res)
      if (!controller.signal.aborted) controller.abort(new Error('MCP session closed'))
      if (!res.headersSent && !res.writableEnded) {
        refuse(res, 404, 'Session closed')
      } else if (!res.writableEnded) {
        res.end()
      }
    }
    await Promise.allSettled([session.transport.close(), session.server.close()])
  }

  /** Closes and removes every stateful MCP session bound to `grantKey`. */
  private closeGrantSessions(grantKey: string): void {
    void this.sessionBridges.closeGrant(grantKey)
    for (const [id, session] of [...this.mcpSessions]) {
      if (session.grantKey !== grantKey) continue
      this.mcpSessions.delete(id)
      void this.closeMcpSession(session)
    }
  }

  /** Who a call is from: the token's session, or the session a folder token's call names. */
  private callerOf(grant: Grant, meta: Record<string, unknown> | undefined): Caller | null {
    if ('sessionId' in grant)
      return this.withFolder({ sessionId: grant.sessionId, project: grant.project })
    const id = meta?.[SESSION_META]
    const sessionId = typeof id === 'string' ? this.deps.sessionOf(grant.process, id) : null
    if (sessionId === null || !grant.sessions.has(sessionId)) return null
    const subagent = typeof id === 'string' && this.deps.subagentCall?.(grant.process, id) === true
    return this.withFolder({ sessionId, project: grant.project, ...(subagent ? { subagent } : {}) })
  }

  /** A caller in a worktree reads its sources there, while its artifacts stay its project's. */
  private withFolder(caller: Caller): Caller {
    const folder = this.deps.sessionFolder?.(caller.sessionId)
    return folder && folder !== caller.project ? { ...caller, folder } : caller
  }

  /** Whether a bridge brings the connect file's key, compared without leaking it by timing. */
  private isTerminalKey(header: string | undefined): boolean {
    const key = this.deps.terminal?.key()
    const match = /^Bearer ([A-Za-z0-9_-]{1,256})$/.exec(header ?? '')
    if (!key || !match) return false
    const given = createHash('sha256').update(match[1]!).digest()
    return timingSafeEqual(given, createHash('sha256').update(key).digest())
  }

  private rememberRevoked(key: string): void {
    const now = Date.now()
    for (const [oldKey, at] of this.revokedGrants) {
      if (now - at > REVOKED_DELETE_GRACE_MS) this.revokedGrants.delete(oldKey)
    }
    this.revokedGrants.delete(key)
    this.revokedGrants.set(key, now)
    while (this.revokedGrants.size > REVOKED_GRANTS_MAX) {
      this.revokedGrants.delete(this.revokedGrants.keys().next().value!)
    }
  }

  private isRecentlyRevoked(header: string | undefined): boolean {
    const match = /^Bearer ([A-Za-z0-9_-]{1,256})$/.exec(header ?? '')
    if (!match) return false
    const key = digest(match[1]!)
    const at = this.revokedGrants.get(key)
    if (at === undefined) return false
    if (Date.now() - at > REVOKED_DELETE_GRACE_MS) {
      this.revokedGrants.delete(key)
      return false
    }
    return true
  }

  private grantEntryOf(header: string | undefined): { key: string; grant: Grant } | null {
    const match = /^Bearer ([A-Za-z0-9_-]{1,256})$/.exec(header ?? '')
    if (!match) return null
    const token = match[1]!
    const key = digest(token)
    const grant = this.grants.get(key)
    if (!grant) return null
    const given = Buffer.from(token)
    const known = Buffer.from(grant.token)
    return given.length === known.length && timingSafeEqual(given, known) ? { key, grant } : null
  }

  private grantOf(header: string | undefined): Grant | null {
    return this.grantEntryOf(header)?.grant ?? null
  }

  /** Who a router request is from, by its token; null for a token Kettu does not have. */
  private routerCaller(header: string | undefined): RouterCaller | null {
    const grant = this.grantOf(header)
    return grant ? this.routerCallerOf(grant) : null
  }

  private routerCallerOf(grant: Grant): RouterCaller {
    const sessionId = 'sessionId' in grant ? grant.sessionId : null
    return {
      key: digest(grant.token),
      sessionId,
      folder: (sessionId && this.deps.sessionFolder?.(sessionId)) || grant.project,
      servers: grant.servers,
      ...('sessions' in grant ? { sessions: grant.sessions } : {}),
    }
  }

  /**
   * The bridge's connection to a server, checked as every request is before it becomes a stream:
   * no page's `Origin`, this host's `Host`, a token Kettu gave out.
   */
  private upgrade(req: http.IncomingMessage, socket: Duplex, head: Buffer): void {
    const deny = (status: number, message: string): void => {
      const reason = status === 401 ? 'Unauthorized' : status === 404 ? 'Not Found' : 'Forbidden'
      socket.end(
        `HTTP/1.1 ${status} ${reason}\r\nContent-Type: text/plain\r\nConnection: close\r\n` +
          `Content-Length: ${Buffer.byteLength(message)}\r\n\r\n${message}`,
      )
    }
    if (req.headers.origin !== undefined) return deny(403, 'Requests from web pages are refused')
    if (req.headers.host !== `127.0.0.1:${this.port}`) return deny(403, 'Unknown host')
    const path = (req.url ?? '').split('?')[0]!
    if (!path.startsWith(BRIDGE_PREFIX)) return deny(404, 'Not found')
    if (req.headers.upgrade?.toLowerCase() !== BRIDGE_UPGRADE) return deny(404, 'Not found')
    let name: string
    try {
      name = decodeURIComponent(path.slice(BRIDGE_PREFIX.length))
    } catch {
      return deny(404, 'Not found')
    }
    if (this.isTerminalKey(req.headers.authorization)) {
      const header = (value: string | string[] | undefined): string | null => {
        if (typeof value !== 'string') return null
        try {
          return decodeURIComponent(value)
        } catch {
          return null
        }
      }
      // 保留名 `kettu`：直连对外开放的 Kettu 内置 MCP，不再经第三方 MCP router 转发。
      if (name === EXTERNAL_MCP_SERVER_NAME) {
        if (req.headers[BRIDGE_SESSION_HEADER] !== undefined) {
          if (this.deps.router) return this.deps.router.upgradeEmpty(socket, head, name)
          return deny(403, 'Kettu is already provided inside Kettu sessions')
        }
        if (!this.externalConfig.enabled) {
          return deny(
            403,
            'External Kettu MCP is disabled. Enable it in Kettu (Marketplace -> Installed -> Kettu) or run `kettu mcp on`.',
          )
        }
        void this.upgradeExternalBridge(
          socket,
          head,
          header(req.headers[BRIDGE_AGENT_HEADER]),
          header(req.headers[BRIDGE_CWD_HEADER]),
        )
        return
      }
      const router = this.deps.router
      if (!router) return deny(404, 'Not found')
      // A copy of an entry Kettu wrote, started inside one of Kettu's own sessions, which already
      // has the server through its own token.
      const session = req.headers[BRIDGE_SESSION_HEADER] !== undefined
      const agent = header(req.headers[BRIDGE_AGENT_HEADER])
      const kettu = this.externalConfig.enabled
      if (session) return router.upgradeEmpty(socket, head, name, { agent, session, kettu })
      const cwd = header(req.headers[BRIDGE_CWD_HEADER]) ?? ''
      const caller = this.deps.terminal!.caller(agent, cwd)
      if (!caller) return router.upgradeEmpty(socket, head, name, { agent, session, kettu })
      return router.upgrade(socket, head, caller, name, kettu)
    }
    if (name === SERVICE_NAME && req.headers[BRIDGE_AGENT_HEADER] === undefined) {
      const entry = this.grantEntryOf(req.headers.authorization)
      if (!entry) return deny(401, 'Kettu does not know this token; reconnect the server')
      if (!entry.grant.own) return deny(403, "Kettu's own server is off for this agent")
      entry.grant.connected = true
      void this.sessionBridges.open({
        socket,
        head,
        grantKey: entry.key,
        createServer: async () => this.mcpServer(await this.loadedSdk(), entry.grant),
        isGrantAlive: () => this.grants.get(entry.key) === entry.grant,
        log: this.deps.log,
        maxPerGrant: SESSIONS_PER_GRANT,
      })
      return
    }
    const router = this.deps.router
    if (!router) return deny(404, 'Not found')
    const caller = this.routerCaller(req.headers.authorization)
    if (!caller) return deny(401, 'Kettu does not know this token; reconnect the server')
    router.upgrade(socket, head, caller, name)
  }

  /** 将 `/bridge/kettu` 升级为基于 `LineTransport` 的外部内置 MCP 连接，断连自动回收资源。 */
  private async upgradeExternalBridge(
    socket: Duplex,
    head: Buffer,
    agent: string | null,
    cwd: string | null,
  ): Promise<void> {
    let cleanup: (() => void) | null = null
    try {
      const sdk = await this.loadedSdk()
      if (socket.destroyed || !this.externalConfig.enabled) {
        socket.destroy()
        return
      }
      const connId = `${EXTERNAL_MCP_CONN_PREFIX}${randomUUID()}`
      const context = this.resolveExternalContext(cwd)
      const label = agent && agent.trim() !== '' ? agent.trim() : 'External MCP'
      const caller: Caller = {
        sessionId: connId,
        project: context.project,
        ...(context.folder && context.folder !== context.project ? { folder: context.folder } : {}),
        external: {
          starterId: EXTERNAL_MCP_STARTER,
          label,
          transport: 'bridge',
        },
      }
      const transport = new LineTransport(socket)
      const server = this.externalMcpServer(sdk, caller)
      const connection: ExternalBridgeConnection = { connId, server, transport }
      let cleaned = false
      cleanup = (): void => {
        if (cleaned) return
        cleaned = true
        this.externalBridges.delete(connId)
        void transport.close().catch(() => {})
        void server.close().catch(() => {})
        this.cleanupExternalConnection(connId)
      }
      this.externalContexts.set(connId, context)
      this.externalBridges.set(connId, connection)
      transport.onclose = cleanup
      transport.onerror = (error) => {
        this.deps.log('warn', `External MCP bridge stream error: ${error.message}`)
      }
      await server.connect(transport)
      socket.write(
        `HTTP/1.1 101 Switching Protocols\r\nUpgrade: ${BRIDGE_UPGRADE}\r\nConnection: Upgrade\r\n\r\n`,
      )
      transport.push(head)
    } catch (error) {
      cleanup?.()
      this.deps.log('error', `External MCP bridge failed: ${(error as Error).message}`)
      if (!socket.destroyed) socket.destroy()
    }
  }

  /** 处理独立本地 HTTP 端点上的 Streamable HTTP MCP 请求（强制校验回环 Host、禁 Origin 与 Bearer 令牌）。 */
  private async handleExternalHttp(
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> {
    if (req.headers.origin !== undefined) {
      return refuse(res, 403, 'Requests from web pages are refused')
    }
    const host = req.headers.host
    if (
      this.externalHttp.port === null ||
      (host !== `127.0.0.1:${this.externalHttp.port}` &&
        host !== `localhost:${this.externalHttp.port}`)
    ) {
      return refuse(res, 403, 'Unknown host')
    }
    const path = (req.url ?? '').split('?')[0]!
    if (path !== SERVICE_PATH) return refuse(res, 404, 'Not found')
    if (!this.externalConfig.enabled || !this.externalConfig.httpEnabled) {
      return refuse(res, 403, 'External Kettu MCP HTTP endpoint is disabled')
    }
    if (!this.isExternalToken(req.headers.authorization)) {
      return refuse(res, 401, 'A valid external MCP bearer token is required', {
        'WWW-Authenticate': 'Bearer',
      })
    }
    const sessionId = req.headers['mcp-session-id']
    if (typeof sessionId === 'string') {
      const held = this.externalHttpSessions.get(sessionId)
      if (!held) return refuse(res, 404, 'Session not found')
      held.at = Date.now()
      if (req.method !== 'POST') {
        await held.transport.handleRequest(req, res)
        return
      }
      const httpAbort = new AbortController()
      const onClose = () => {
        if (!res.writableEnded && !httpAbort.signal.aborted) {
          httpAbort.abort(new Error('HTTP client disconnected'))
        }
      }
      held.inFlight.set(res, httpAbort)
      res.once('close', onClose)
      try {
        await this.requestAbortStorage.run(httpAbort.signal, () =>
          held.transport.handleRequest(req, res),
        )
      } finally {
        res.off('close', onClose)
        held.inFlight.delete(res)
      }
      return
    }
    if (req.method !== 'POST') {
      return refuse(res, 405, 'Method not allowed', { Allow: 'POST' })
    }
    const sdk = await this.loadedSdk()
    let parsed: unknown = undefined
    if (isJsonContentType(req.headers['content-type'])) {
      try {
        parsed = await readJsonBody(req)
      } catch (error) {
        if (error instanceof RangeError) return refuse(res, 413, error.message)
        return refuse(res, 400, 'Parse error: Invalid JSON')
      }
    }
    const rawHeader = (name: string): string | null => {
      const value = req.headers[name]
      if (typeof value !== 'string' || value.trim() === '') return null
      try {
        return decodeURIComponent(value.trim())
      } catch {
        return value.trim()
      }
    }
    const rawProject = rawHeader(EXTERNAL_MCP_PROJECT_HEADER) ?? rawHeader(BRIDGE_CWD_HEADER)
    const clientLabel = rawHeader(EXTERNAL_MCP_CLIENT_HEADER) ?? 'External MCP'
    const messages = Array.isArray(parsed) ? parsed : parsed === undefined ? [] : [parsed]
    const opens = messages.some((item) => isRecord(item) && item.method === 'initialize')
    if (opens) {
      await this.openExternalHttpSession(sdk, req, res, rawProject, clientLabel, parsed)
      return
    }
    // Stateless single-POST fallback; does not persist session state and cleans up when done.
    const connId = `${EXTERNAL_MCP_CONN_PREFIX}${randomUUID()}`
    const context = this.resolveExternalContext(rawProject)
    const caller: Caller = {
      sessionId: connId,
      project: context.project,
      ...(context.folder && context.folder !== context.project ? { folder: context.folder } : {}),
      external: {
        starterId: EXTERNAL_MCP_STARTER,
        label: clientLabel,
        transport: 'http',
      },
    }
    const server = this.externalMcpServer(sdk, caller)
    const transport = new sdk.StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
      maxRequestBodySize: BODY_BYTES,
    })
    const httpAbort = new AbortController()
    let finished = false
    const finishStateless = () => {
      if (finished) return
      finished = true
      this.cleanupExternalConnection(connId)
      void transport.close().catch(() => {})
      void server.close().catch(() => {})
    }
    const onClose = () => {
      if (!res.writableEnded && !httpAbort.signal.aborted) {
        httpAbort.abort(new Error('HTTP client disconnected'))
      }
      finishStateless()
    }
    this.externalContexts.set(connId, context)
    res.once('close', onClose)
    try {
      await server.connect(transport)
      await this.requestAbortStorage.run(httpAbort.signal, () =>
        transport.handleRequest(req, res, parsed),
      )
    } finally {
      res.off('close', onClose)
      finishStateless()
    }
  }

  private async openExternalHttpSession(
    sdk: Sdk,
    req: http.IncomingMessage,
    res: http.ServerResponse,
    rawProject: string | null,
    clientLabel: string,
    parsed: unknown,
  ): Promise<void> {
    const existing = [...this.externalHttpSessions.entries()].sort(
      ([, a], [, b]) => a.inFlight.size - b.inFlight.size || a.at - b.at,
    )
    for (const [id, held] of existing.slice(
      0,
      Math.max(0, existing.length - EXTERNAL_HTTP_SESSIONS_LIMIT + 1),
    )) {
      this.externalHttpSessions.delete(id)
      await this.closeExternalHttpSession(held)
    }
    const connId = `${EXTERNAL_MCP_CONN_PREFIX}${randomUUID()}`
    const context = this.resolveExternalContext(rawProject)
    const caller: Caller = {
      sessionId: connId,
      project: context.project,
      ...(context.folder && context.folder !== context.project ? { folder: context.folder } : {}),
      external: {
        starterId: EXTERNAL_MCP_STARTER,
        label: clientLabel,
        transport: 'http',
      },
    }
    let opened: string | null = null
    let cleaned = false
    const server = this.externalMcpServer(sdk, caller)
    const cleanup = (): void => {
      if (cleaned) return
      cleaned = true
      if (opened !== null) this.externalHttpSessions.delete(opened)
      void server.close().catch(() => {})
      this.cleanupExternalConnection(connId)
    }
    const transport = new sdk.StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      enableJsonResponse: true,
      maxRequestBodySize: BODY_BYTES,
      onsessioninitialized: (id) => {
        opened = id
        this.externalHttpSessions.set(id, {
          connId,
          caller,
          server,
          transport,
          at: Date.now(),
          inFlight: new Map(),
        })
      },
      onsessionclosed: () => {
        cleanup()
      },
    })
    transport.onclose = cleanup
    this.externalContexts.set(connId, context)
    try {
      await server.connect(transport)
      await transport.handleRequest(req, res, parsed)
    } catch (error) {
      await transport.close().catch(() => {})
      cleanup()
      throw error
    }
    if (opened === null) {
      await transport.close().catch(() => {})
      cleanup()
    }
  }

  private async closeExternalHttpSession(session: ExternalHttpSession): Promise<void> {
    for (const [res, controller] of [...session.inFlight]) {
      session.inFlight.delete(res)
      if (!controller.signal.aborted) controller.abort(new Error('External MCP session closed'))
      if (!res.headersSent && !res.writableEnded) {
        refuse(res, 404, 'Session closed')
      } else if (!res.writableEnded) {
        res.end()
      }
    }
    await Promise.allSettled([session.transport.close(), session.server.close()])
    this.cleanupExternalConnection(session.connId)
  }

  private async closeExternalHttpSessions(): Promise<void> {
    const sessions = [...this.externalHttpSessions.values()]
    this.externalHttpSessions.clear()
    await Promise.allSettled(sessions.map((session) => this.closeExternalHttpSession(session)))
  }

  private async closeAllExternalConnections(): Promise<void> {
    await this.closeExternalHttpSessions()
    const bridges = [...this.externalBridges.values()]
    this.externalBridges.clear()
    await Promise.allSettled(
      bridges.map(async (conn) => {
        await Promise.allSettled([conn.transport.close(), conn.server.close()])
        this.cleanupExternalConnection(conn.connId)
      }),
    )
  }

  private cleanupExternalConnection(connId: string): void {
    const existed = this.externalContexts.delete(connId)
    this.tools.forget(connId)
    this.dataTools?.forget(connId)
    this.deviceTools?.forget(connId)
    if (existed) {
      void Promise.resolve(this.deps.external?.onDisconnect?.(connId)).catch((error: unknown) => {
        this.deps.log(
          'warn',
          `Failed to release resources for external MCP connection ${connId}: ${(error as Error).message}`,
        )
      })
    }
  }

  private resolveExternalContext(rawDir: string | null): { project: string; folder: string } {
    if (this.deps.external) return this.deps.external.resolveContext(rawDir)
    const dir = rawDir?.trim() ?? ''
    return { project: dir, folder: dir }
  }

  /** 常量时间比对外部 HTTP 端点的 Bearer Token。 */
  private isExternalToken(header: string | undefined): boolean {
    const token = this.externalToken
    const match = /^Bearer ([A-Za-z0-9_-]{1,256})$/.exec(header ?? '')
    if (!token || !match) return false
    const given = createHash('sha256').update(match[1]!).digest()
    return timingSafeEqual(given, createHash('sha256').update(token).digest())
  }

  /** 构造对外开放的 MCP Server 实例，严格按外部工具白名单校验每次调用。 */
  private externalMcpServer(sdk: Sdk, caller: Caller): Server {
    const { CallToolRequestSchema, ErrorCode, ListToolsRequestSchema, McpError } = sdk
    const server = new sdk.Server(
      { name: SERVICE_NAME, title: 'Kettu', version: this.deps.appVersion },
      {
        capabilities: { tools: { listChanged: true } },
        instructions: externalInstructions(this.guideFlags),
      },
    )
    server.setRequestHandler(ListToolsRequestSchema, () => {
      const tools = this.externalTools()
      return {
        tools: isGeminiSchemaClient(server.getClientVersion()?.name)
          ? tools.map(toGeminiCompatibleTool)
          : tools,
      }
    })
    server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
      if (!this.externalConfig.enabled) {
        throw new McpError(ErrorCode.InvalidRequest, 'External Kettu MCP has been turned off.')
      }
      const flags = this.guideFlags
      const { name, arguments: input } = request.params
      const allowed = new Set(this.externalTools().map((tool) => tool.name))
      if (!allowed.has(name)) {
        throw new McpError(
          ErrorCode.MethodNotFound,
          `Tool "${name}" is not available over external Kettu MCP.`,
        )
      }
      const signal = this.combineRequestSignal(extra.signal)
      return withTextFallback(await this.callTool(sdk, null, caller, name, input, flags, signal))
    })
    return server
  }

  /** Handles authenticated loopback `/cli/agents` RPC requests from the local `kettu agents` CLI. */
  private async handleCliAgentsHttp(
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> {
    if (req.method !== 'POST') {
      return refuse(res, 405, 'Method not allowed', { Allow: 'POST' })
    }
    if (!this.isTerminalKey(req.headers.authorization)) {
      return refuse(res, 401, 'A valid local bridge key is required', {
        'WWW-Authenticate': 'Bearer',
      })
    }
    if (!isJsonContentType(req.headers['content-type'])) {
      res.writeHead(400, { 'Content-Type': 'application/json' })
      res.end(
        JSON.stringify({
          ok: false,
          code: 'invalid',
          message: 'Content-Type must be application/json.',
        }),
      )
      return
    }
    let parsed: unknown
    try {
      parsed = await readJsonBody(req)
    } catch (error) {
      const status = error instanceof RangeError ? 413 : 400
      res.writeHead(status, { 'Content-Type': 'application/json' })
      res.end(
        JSON.stringify({
          ok: false,
          code: 'invalid',
          message: error instanceof RangeError ? error.message : 'Invalid JSON request body.',
        }),
      )
      return
    }
    const abort = new AbortController()
    const onClose = (): void => {
      if (!res.writableEnded && !abort.signal.aborted) {
        abort.abort(new Error('CLI client disconnected'))
      }
    }
    res.once('close', onClose)
    try {
      const answer = await this.cliAgents.handle(parsed, abort.signal)
      if (!res.writableEnded && !res.destroyed) {
        res.writeHead(answer.httpStatus, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify(answer.body))
      }
    } finally {
      res.off('close', onClose)
    }
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    // A browser sends Origin on every cross-origin request; no agent's MCP client does.
    if (req.headers.origin !== undefined) {
      return refuse(res, 403, 'Requests from web pages are refused')
    }
    // A name that resolves here by DNS rebinding still carries its own Host.
    if (req.headers.host !== `127.0.0.1:${this.port}`) {
      return refuse(res, 403, 'Unknown host')
    }
    const path = (req.url ?? '').split('?')[0]!
    if (path === CLI_AGENTS_PATH) {
      await this.handleCliAgentsHttp(req, res)
      return
    }
    if (McpRouter.owns(path) && this.deps.router) {
      const caller = this.routerCaller(req.headers.authorization)
      if (!caller) {
        if (req.method === 'DELETE' && this.isRecentlyRevoked(req.headers.authorization)) {
          res.writeHead(204)
          res.end()
          return
        }
        return refuse(res, 401, 'A session token is required', { 'WWW-Authenticate': 'Bearer' })
      }
      return this.deps.router.handle(req, res, caller, path)
    }
    if (path !== SERVICE_PATH) return refuse(res, 404, 'Not found')
    const entry = this.grantEntryOf(req.headers.authorization)
    if (!entry) {
      if (req.method === 'DELETE' && this.isRecentlyRevoked(req.headers.authorization)) {
        res.writeHead(204)
        res.end()
        return
      }
      return refuse(res, 401, 'A session token is required', { 'WWW-Authenticate': 'Bearer' })
    }
    const { key: grantKey, grant } = entry
    if (!grant.own) return refuse(res, 403, "Kettu's own server is off for this agent")
    grant.connected = true
    const sessionId = req.headers['mcp-session-id']
    if (typeof sessionId === 'string') {
      const held = this.mcpSessions.get(sessionId)
      if (!held || held.grantKey !== grantKey) {
        return refuse(res, 404, 'Session not found')
      }
      held.at = Date.now()
      if (req.method !== 'POST') {
        await held.transport.handleRequest(req, res)
        return
      }
      const httpAbort = new AbortController()
      const onClose = () => {
        if (!res.writableEnded && !httpAbort.signal.aborted) {
          httpAbort.abort(new Error('HTTP client disconnected'))
        }
      }
      held.inFlight.set(res, httpAbort)
      res.once('close', onClose)
      try {
        await this.requestAbortStorage.run(httpAbort.signal, () =>
          held.transport.handleRequest(req, res),
        )
      } finally {
        res.off('close', onClose)
        held.inFlight.delete(res)
      }
      return
    }
    if (req.method !== 'POST') {
      return refuse(res, 405, 'Method not allowed', { Allow: 'POST' })
    }
    const sdk = await this.loadedSdk()
    let parsed: unknown = undefined
    if (isJsonContentType(req.headers['content-type'])) {
      try {
        parsed = await readJsonBody(req)
      } catch (error) {
        if (error instanceof RangeError) return refuse(res, 413, error.message)
        return refuse(res, 400, 'Parse error: Invalid JSON')
      }
    }
    const messages = Array.isArray(parsed) ? parsed : parsed === undefined ? [] : [parsed]
    const opens = messages.some((item) => isRecord(item) && item.method === 'initialize')
    if (opens) {
      await this.openMcpSession(sdk, req, res, grantKey, grant, parsed)
      return
    }
    const server = this.mcpServer(sdk, grant)
    const transport = new sdk.StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
      maxRequestBodySize: BODY_BYTES,
    })
    const httpAbort = new AbortController()
    res.once('close', () => {
      if (!res.writableEnded && !httpAbort.signal.aborted) {
        httpAbort.abort(new Error('HTTP client disconnected'))
      }
      void transport.close()
      void server.close()
    })
    await server.connect(transport)
    await this.requestAbortStorage.run(httpAbort.signal, () =>
      transport.handleRequest(req, res, parsed),
    )
  }

  private async openMcpSession(
    sdk: Sdk,
    req: http.IncomingMessage,
    res: http.ServerResponse,
    grantKey: string,
    grant: Grant,
    parsed: unknown,
  ): Promise<void> {
    const mine = [...this.mcpSessions.entries()]
      .filter(([, held]) => held.grantKey === grantKey)
      // 优先淘汰没有在途 POST 请求的最旧会话，尽量不打断正在执行的工具调用。
      .sort(([, a], [, b]) => a.inFlight.size - b.inFlight.size || a.at - b.at)
    for (const [id, held] of mine.slice(0, Math.max(0, mine.length - SESSIONS_PER_GRANT + 1))) {
      this.mcpSessions.delete(id)
      void this.closeMcpSession(held)
    }
    let opened: string | null = null
    const server = this.mcpServer(sdk, grant)
    const transport = new sdk.StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      enableJsonResponse: true,
      maxRequestBodySize: BODY_BYTES,
      onsessioninitialized: (id) => {
        opened = id
        this.mcpSessions.set(id, {
          grantKey,
          server,
          transport,
          at: Date.now(),
          inFlight: new Map(),
        })
      },
      onsessionclosed: (id) => {
        this.mcpSessions.delete(id)
      },
    })
    transport.onclose = () => {
      if (opened !== null) this.mcpSessions.delete(opened)
      void server.close()
    }
    await server.connect(transport)
    await transport.handleRequest(req, res, parsed)
    if (opened === null) {
      void transport.close()
      void server.close()
    }
  }

  /** Hands the calling session's thread what a call wrote; a failure only costs the thread its entry. */
  private async record(
    sessionId: string,
    tool: string,
    input: unknown,
    result: CallToolResult,
  ): Promise<void> {
    const { wrote, store } = this.deps
    if (!wrote) return
    const titleOf = (id: string) =>
      store.get(id).then(
        (found) => found.artifact.title,
        () => null,
      )
    try {
      const write = await artifactWrite(tool, input, result, titleOf)
      if (write) wrote(sessionId, write)
    } catch (error) {
      this.deps.log('warn', `Could not add ${tool} to the thread: ${(error as Error).message}`)
    }
  }

  /** 合并 MCP 协议取消信号与当前 HTTP 连接断连信号。 */
  private combineRequestSignal(sdkSignal?: AbortSignal): AbortSignal | undefined {
    const httpSignal = this.requestAbortStorage.getStore()
    if (sdkSignal && httpSignal) return AbortSignal.any([sdkSignal, httpSignal])
    return sdkSignal ?? httpSignal
  }

  /** A server for a session or a stateless fallback request under `grant`. */
  private mcpServer(sdk: Sdk, grant: Grant): Server {
    const { CallToolRequestSchema, ErrorCode, ListToolsRequestSchema, McpError } = sdk
    const grantSessionId = this.listedFor(grant)
    const flags = this.guideFlagsFor(grantSessionId)
    const effectivePlan = grant.plan && !this.isToolDisabledForSession(PLAN_TOOL, grantSessionId)
    const sessionScopeNote = sessionRoleRestrictionNote(this.sessionRoleOf(grantSessionId))
    const hasTieredHeld =
      grant.tiered &&
      this.allTools(grant).some((tool) => this.heldBack(grant, tool.name, grantSessionId))
    const instructions = this.noBuiltins(this.allTools(grant))
      ? undefined
      : serviceInstructions(flags, effectivePlan, {
          skills: grant.skills,
          tiered: hasTieredHeld,
          sessionScopeNote,
        })
    const server = new sdk.Server(
      { name: SERVICE_NAME, title: 'Kettu', version: this.deps.appVersion },
      {
        capabilities: { tools: { listChanged: true } },
        ...(instructions ? { instructions } : {}),
      },
    )
    server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: await this.answeredTools(grant),
    }))
    server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
      const { name, arguments: input, _meta: meta } = request.params
      const caller = this.callerOf(grant, meta)
      if (!caller) {
        throw new McpError(
          ErrorCode.InvalidParams,
          'The call names no session of this agent in this folder',
        )
      }
      const flags = this.guideFlagsFor(caller.sessionId)
      const signal = this.combineRequestSignal(extra.signal)
      if (name === GATEWAY_TOOL && (grant.gateway || grant.tiered)) {
        return withTextFallback(await this.callGateway(sdk, grant, caller, input, flags, signal))
      }
      if (name === FIND_TOOL && grant.gateway && grant.gated.size > 0) {
        const query = (input as { query?: unknown } | undefined)?.query
        const visible = this.allTools(grant, caller.sessionId)
        const found = findTools(query, [
          ...visible.map((tool) => ({ server: null, tool })),
          ...(await this.gatedTools(grant)),
        ])
        if (!found.isError && typeof query === 'string') {
          const first = found.content[0]
          const note = sessionRoleRestrictionNote(this.sessionRoleOf(caller.sessionId))
          if (note && first?.type === 'text') {
            const visibleNames = new Set(visible.map((tool) => tool.name))
            const omitted = SESSION_TOOLS.filter((tool) => !visibleNames.has(tool.name))
            const probe = findTools(
              query,
              omitted.map((tool) => ({ server: null, tool })),
            )
            const probeText = probe.content[0]?.type === 'text' ? probe.content[0].text : ''
            if (!probe.isError && !probeText.startsWith('No tool has ')) {
              return {
                content: [{ type: 'text', text: `${first.text}\n\n${note}` }],
              }
            }
          }
        }
        return found
      }
      return withTextFallback(await this.callTool(sdk, grant, caller, name, input, flags, signal))
    })
    return server
  }

  /**
   * A call through the gateway: the tool's description and arguments without `arguments`, else the
   * tool's own call as if it had been called directly, a failed one with its arguments added.
   */
  private async callGateway(
    sdk: Sdk,
    grant: Grant,
    caller: Caller,
    input: unknown,
    flags: GuideFlags,
    signal?: AbortSignal,
  ): Promise<CallToolResult> {
    const call = gatewayInput(input)
    if ('error' in call) {
      return { content: [{ type: 'text', text: call.error }], isError: true }
    }
    if (call.server !== undefined) {
      return (
        this.refusedAside(caller.sessionId, `${call.server}/${call.tool}`) ??
        this.callGated(grant, call)
      )
    }
    const all = this.allTools(grant, caller.sessionId)
    // 分层列表的网关仅运行其收起的工具（其余工具保留智能体自带权限弹窗），
    // 同时对活跃工作流步骤会话放行已属自动允许的 `report_step` / `pick_step_agents`，
    // 防止客户端工具列表缓存未刷新时步骤无法上报。
    const isStepCaller = this.workflowTools?.isStep(caller.sessionId) === true
    const tools = grant.tiered
      ? all.filter(
          (listed) =>
            this.heldBack(grant, listed.name, caller.sessionId) ||
            (isStepCaller && STEP_TOOL_NAMES.includes(listed.name)),
        )
      : all
    const tool = tools.find((listed) => listed.name === call.tool)
    if (!tool) {
      return grant.tiered && all.some((listed) => listed.name === call.tool)
        ? {
            content: [
              { type: 'text', text: `${call.tool} is in your function list: call it directly.` },
            ],
            isError: true,
          }
        : unknownTool(call.tool, tools)
    }
    if (call.arguments === undefined) return described(tool)
    try {
      const result = withTextFallback(
        await this.callTool(sdk, grant, caller, tool.name, call.arguments, flags, signal),
      )
      if (!result.isError) return result
      // A plugin's tool that took its arguments and then failed has nothing in them to correct.
      if (
        isPluginToolName(tool.name) &&
        !this.deps.plugins?.argumentsWrong(tool.name, call.arguments)
      ) {
        return result
      }
      return withArguments(result, tool)
    } catch (error) {
      const text = (error as Error).message
      return withArguments({ content: [{ type: 'text', text }], isError: true }, tool)
    }
  }

  /** The servers behind the gateway for this grant, by name. */
  private gatedServers(grant: Grant): MarketServer[] {
    return [...grant.gated].flatMap((id) => this.deps.libraryServer?.(id) ?? [])
  }

  /** The tools of the servers behind the gateway; a server that cannot list is left out. */
  private async gatedTools(grant: Grant): Promise<Findable[]> {
    const router = this.deps.router
    if (!router) return []
    const caller = this.routerCallerOf(grant)
    const lists = await Promise.all(
      this.gatedServers(grant).map(async (server) => {
        try {
          const tools = await router.tools(server, caller)
          return tools.map((tool) => ({ server: server.name, tool }))
        } catch (error) {
          this.deps.log(
            'warn',
            `Could not list ${server.name}'s tools: ${(error as Error).message}`,
          )
          return []
        }
      }),
    )
    return lists.flat()
  }

  /** A gateway call to a tool of a server behind it, described when it has no arguments. */
  private async callGated(
    grant: Grant,
    call: { tool: string; server?: string; arguments?: Record<string, unknown> },
  ): Promise<CallToolResult> {
    const router = this.deps.router
    const server = this.gatedServers(grant).find((item) => item.name === call.server)
    const fail = (text: string): CallToolResult => ({
      content: [{ type: 'text', text }],
      isError: true,
    })
    if (!router || !server) {
      const names = this.gatedServers(grant).map((item) => item.name)
      return fail(
        `${call.server} is not an MCP server behind ${GATEWAY_TOOL}. Its servers: ${names.join(', ')}.`,
      )
    }
    const caller = this.routerCallerOf(grant)
    let tools: Tool[]
    try {
      tools = await router.tools(server, caller)
    } catch (error) {
      return fail(`${server.name} could not list its tools: ${(error as Error).message}`)
    }
    const tool = tools.find((item) => item.name === call.tool)
    if (!tool) {
      return fail(
        `${server.name} has no tool ${call.tool}. Its tools: ${tools.map((item) => item.name).join(', ')}.`,
      )
    }
    if (call.arguments === undefined) return described(tool, server.name)
    try {
      const result = withTextFallback(await router.call(server, caller, tool.name, call.arguments))
      return result.isError ? withArguments(result, tool) : result
    } catch (error) {
      return withArguments(fail((error as Error).message), tool)
    }
  }

  /** A guide topic; for an agent behind the gateway, with the topic's tools it calls by it. */
  private guideCall(
    grant: Grant | null,
    callerSessionId: string,
    input: unknown,
    flags: GuideFlags,
  ): CallToolResult {
    const result = callGuide(input, flags)
    const topic = result.structuredContent?.topic as GuideTopic | undefined
    const group = topic === undefined ? undefined : TOPIC_GROUPS[topic]
    if (result.isError || topic === undefined) return result
    const scopeNote =
      topic === 'sessions' ? sessionRoleRestrictionNote(this.sessionRoleOf(callerSessionId)) : null
    let extra = ''
    if (grant && (grant.gateway || grant.tiered) && group !== undefined) {
      const isStepCaller = this.workflowTools?.isStep(callerSessionId) === true
      extra = topicTools(
        this.allTools(grant, callerSessionId).filter(
          (tool) =>
            tool.name !== GUIDE_TOOL &&
            TOOL_GROUPS.get(tool.name) === group &&
            (grant.gateway ||
              this.heldBack(grant, tool.name, callerSessionId) ||
              (isStepCaller && STEP_TOOL_NAMES.includes(tool.name))),
        ),
      )
    }
    const suffix = `${scopeNote ? `\n\n${scopeNote}` : ''}${extra}`
    if (!suffix) return result
    const text = `${result.structuredContent!.text as string}${suffix}`
    return { content: [{ type: 'text', text }], structuredContent: { topic, text } }
  }

  /** Runs one of Kettu's tools for the caller. */
  private async callTool(
    sdk: Sdk,
    grant: Grant | null,
    caller: Caller,
    name: string,
    input: unknown,
    flags: GuideFlags,
    signal?: AbortSignal,
  ): Promise<CallToolResult> {
    const { ErrorCode, McpError } = sdk
    if (name === GUIDE_TOOL) return this.guideCall(grant, caller.sessionId, input, flags)
    const refused = this.refusedAside(caller.sessionId, name)
    if (refused) return refused
    if (this.isToolDisabledForSession(name, caller.sessionId)) {
      return {
        content: [
          {
            type: 'text',
            text: `Tool "${name}" is disabled in Kettu built-in MCP settings.`,
          },
        ],
        structuredContent: {
          code: 'disabled',
          message: `Tool "${name}" is disabled in Kettu built-in MCP settings.`,
        },
        isError: true,
      }
    }
    if (this.skillTools && isSkillToolName(name)) return this.skillTools.call(caller, name, input)
    if (isSessionToolName(name)) {
      try {
        return await this.sessionTools.call(caller, name, input)
      } catch (error) {
        this.deps.log('error', `${name} failed: ${(error as Error).message}`)
        throw new McpError(ErrorCode.InternalError, `${name} failed: ${(error as Error).message}`)
      }
    }
    if (this.workflowTools && isWorkflowToolName(name)) {
      const isReport = name === WORKFLOW_REPORT_TOOL
      const timeoutMs = isReport
        ? (this.deps.reportStepTimeoutMs ?? DEFAULT_REPORT_TIMEOUT_MS)
        : undefined
      const startedAt = isReport ? Date.now() : 0
      if (isReport) {
        this.deps.log(
          'info',
          `workflow.report_step mcp_received session=${caller.sessionId} timeoutMs=${timeoutMs}`,
        )
      }
      try {
        const res = await this.workflowTools.call(
          caller,
          name,
          input,
          isReport ? { signal, timeoutMs } : { signal },
        )
        if (isReport) {
          const code =
            typeof res.structuredContent?.code === 'string' ? res.structuredContent.code : 'none'
          const accepted =
            typeof res.structuredContent?.accepted === 'boolean'
              ? res.structuredContent.accepted
              : null
          this.deps.log(
            'info',
            `workflow.report_step mcp_responded session=${caller.sessionId} isError=${Boolean(res.isError)} accepted=${accepted} code=${code} totalMs=${Date.now() - startedAt}`,
          )
        }
        this.deps.workflowCalled?.(caller.sessionId, name, res)
        return res
      } catch (error) {
        if (isReport) {
          this.deps.log(
            'warn',
            `workflow.report_step mcp_failed session=${caller.sessionId} aborted=${Boolean(signal?.aborted)} totalMs=${Date.now() - startedAt}`,
          )
        }
        this.deps.log('error', `${name} failed: ${(error as Error).message}`)
        throw new McpError(ErrorCode.InternalError, `${name} failed: ${(error as Error).message}`)
      }
    }
    if (isPlanToolName(name)) {
      try {
        return this.planTools.call(caller, name, input)
      } catch (error) {
        this.deps.log('error', `${PLAN_TOOL} failed: ${(error as Error).message}`)
        throw new McpError(
          ErrorCode.InternalError,
          `${PLAN_TOOL} failed: ${(error as Error).message}`,
        )
      }
    }
    if (this.suggestTools && isSuggestToolName(name)) {
      return this.suggestTools.call(caller, name, input)
    }
    if (isReportToolName(name)) {
      try {
        return this.reportTools.call(caller, name, input)
      } catch (error) {
        this.deps.log('error', `${REPORT_TOOL} failed: ${(error as Error).message}`)
        throw new McpError(
          ErrorCode.InternalError,
          `${REPORT_TOOL} failed: ${(error as Error).message}`,
        )
      }
    }
    if (this.memoryTools && isMemoryToolName(name)) {
      // While memory is off they are not listed, and a call answers that it is off.
      try {
        return await this.memoryTools.call(caller, name, input)
      } catch (error) {
        this.deps.log('error', `${name} failed: ${(error as Error).message}`)
        throw new McpError(ErrorCode.InternalError, `${name} failed: ${(error as Error).message}`)
      }
    }
    const market = this.deps.market
    if (market && isMarketToolName(name)) {
      // While signed out they are not listed, and a call answers why.
      try {
        return await market.call(caller, name, input)
      } catch (error) {
        this.deps.log('error', `${name} failed: ${(error as Error).message}`)
        throw new McpError(ErrorCode.InternalError, `${name} failed: ${(error as Error).message}`)
      }
    }
    const extensions = this.deps.extensions
    if (extensions && isExtensionToolName(name)) {
      try {
        return await extensions.call(caller, name, input)
      } catch (error) {
        this.deps.log('error', `${name} failed: ${(error as Error).message}`)
        throw new McpError(ErrorCode.InternalError, `${name} failed: ${(error as Error).message}`)
      }
    }
    const settings = this.deps.settings
    if (settings && isSettingsToolName(name)) {
      try {
        return await settings.call(caller, name, input)
      } catch (error) {
        this.deps.log('error', `${name} failed: ${(error as Error).message}`)
        throw new McpError(ErrorCode.InternalError, `${name} failed: ${(error as Error).message}`)
      }
    }
    const ssh = this.deps.ssh
    if (ssh && isSshToolName(name)) {
      try {
        return await ssh.call(name, input, caller)
      } catch (error) {
        this.deps.log('error', `${name} failed: ${(error as Error).message}`)
        throw new McpError(ErrorCode.InternalError, `${name} failed: ${(error as Error).message}`)
      }
    }
    const routines = this.deps.routines
    if (routines && isRoutineToolName(name)) {
      try {
        return await routines.call(caller, name, input)
      } catch (error) {
        this.deps.log('error', `${name} failed: ${(error as Error).message}`)
        throw new McpError(ErrorCode.InternalError, `${name} failed: ${(error as Error).message}`)
      }
    }
    const mcp = this.deps.mcp
    if (mcp && isMcpToolName(name)) {
      try {
        return await mcp.call(caller, name, input)
      } catch (error) {
        this.deps.log('error', `${name} failed: ${(error as Error).message}`)
        throw new McpError(ErrorCode.InternalError, `${name} failed: ${(error as Error).message}`)
      }
    }
    const bots = this.deps.bots
    if (bots && isBotToolName(name)) {
      const role = this.sessionRoleOf(caller.sessionId)
      if (!isBotToolAllowedForRole(name, role)) {
        const isNoWorktreeDelivery = name === REPORT_DELIVERY && role.origin === 'bot_work'
        const noWorktreeMessage =
          'This work does not change code in a worktree of its own, so it has nothing to deliver.'
        return {
          content: [
            {
              type: 'text',
              text: isNoWorktreeDelivery
                ? noWorktreeMessage
                : botToolRefusal(name, (tool) => this.offersTool(caller.sessionId, tool)),
            },
          ],
          structuredContent: {
            code: 'not_allowed',
            message: isNoWorktreeDelivery
              ? noWorktreeMessage
              : `Tool "${name}" is not available in this session.`,
          },
          isError: true,
        }
      }
      try {
        return await bots.call(caller, name, input)
      } catch (error) {
        this.deps.log('error', `${name} failed: ${(error as Error).message}`)
        throw new McpError(ErrorCode.InternalError, `${name} failed: ${(error as Error).message}`)
      }
    }
    const genui = this.deps.genui
    if (genui && isGenUiToolName(name)) {
      try {
        return await genui.call(caller, name, input)
      } catch (error) {
        this.deps.log('error', `${name} failed: ${(error as Error).message}`)
        throw new McpError(ErrorCode.InternalError, `${name} failed: ${(error as Error).message}`)
      }
    }
    const decision = this.deps.decision
    if (decision && isDecisionToolName(name)) {
      try {
        return await decision.call(caller, name, input)
      } catch (error) {
        this.deps.log('error', `${name} failed: ${(error as Error).message}`)
        throw new McpError(ErrorCode.InternalError, `${name} failed: ${(error as Error).message}`)
      }
    }
    const inbox = this.deps.inbox
    if (inbox && isInboxToolName(name)) {
      try {
        return await inbox.call(caller, name, input)
      } catch (error) {
        this.deps.log('error', `${name} failed: ${(error as Error).message}`)
        throw new McpError(ErrorCode.InternalError, `${name} failed: ${(error as Error).message}`)
      }
    }
    const fileAccess = this.deps.fileAccess
    if (fileAccess && isFileAccessToolName(name)) {
      try {
        return await fileAccess.call(caller, name, input, signal)
      } catch (error) {
        this.deps.log('error', `${name} failed: ${(error as Error).message}`)
        throw new McpError(ErrorCode.InternalError, `${name} failed: ${(error as Error).message}`)
      }
    }
    // A plugin that was turned off since the agent listed its tools answers that it is off.
    if (this.deps.plugins && isPluginToolName(name)) {
      return this.deps.plugins.call(name, input, caller.sessionId)
    }
    if (isBrowserToolName(name)) {
      try {
        return await this.browserTools.call(caller, name, input)
      } catch (error) {
        this.deps.log('error', `${name} failed: ${(error as Error).message}`)
        throw new McpError(ErrorCode.InternalError, `${name} failed: ${(error as Error).message}`)
      }
    }
    if (isDeviceToolName(name)) {
      if (!this.deviceTools) {
        throw new McpError(ErrorCode.InternalError, `${name} is not available on this host`)
      }
      try {
        return await this.deviceTools.call(caller, name, input)
      } catch (error) {
        this.deps.log('error', `${name} failed: ${(error as Error).message}`)
        throw new McpError(ErrorCode.InternalError, `${name} failed: ${(error as Error).message}`)
      }
    }
    if (isTerminalToolName(name)) {
      if (!this.terminalTools) {
        throw new McpError(ErrorCode.InternalError, `${name} is not available on this host`)
      }
      try {
        return await this.terminalTools.call(caller, name, input)
      } catch (error) {
        this.deps.log('error', `${name} failed: ${(error as Error).message}`)
        throw new McpError(ErrorCode.InternalError, `${name} failed: ${(error as Error).message}`)
      }
    }
    const computer = this.deps.computer
    if (computer && isComputerToolName(name)) {
      if (!this.computerOn) {
        const message =
          'Computer use is disabled in Kettu settings. Turn on “Allow agents to use this computer” in Settings › Permissions › Computer use first.'
        return {
          content: [{ type: 'text', text: message }],
          structuredContent: { code: 'unavailable', message },
          isError: true,
        }
      }
      // A subagent uses the computer as the session it runs under.
      const sessionId = this.deps.browserSession?.(caller.sessionId) ?? caller.sessionId
      return computer.call(sessionId, name, input)
    }
    if (isDataToolName(name)) {
      if (!this.dataTools) {
        throw new McpError(ErrorCode.InternalError, `${name} is not available on this host`)
      }
      try {
        return await this.dataTools.call(caller, name, input)
      } catch (error) {
        this.deps.log('error', `${name} failed: ${(error as Error).message}`)
        throw new McpError(ErrorCode.InternalError, `${name} failed: ${(error as Error).message}`)
      }
    }
    if (!isToolName(name)) throw new McpError(ErrorCode.InvalidParams, `Unknown tool ${name}`)
    try {
      const result = await this.tools.call(caller, name, input)
      // Before the answer, while the agent still shows its tool call as running.
      await this.record(caller.sessionId, name, input, result)
      return result
    } catch (error) {
      this.deps.log('error', `${name} failed: ${(error as Error).message}`)
      throw new McpError(ErrorCode.InternalError, `${name} failed: ${(error as Error).message}`)
    }
  }
}
