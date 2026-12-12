// 主进程与 agent-host 之间配置 E2EE 云同步桥接的共享数据契约：
// 统一定义 5 个由 agent-host 托管的同步域（plugins、skills.custom、optional.bots、
// optional.routines、optional.providers）的快照读取与应用载荷，严格隔离敏感凭据。

import type { AgentId, HarnessId } from './agents'
import type { Bot, BotAvatar } from './bots'
import type { MemorySource } from './memory'
import type { InstalledKettuPlugin, PluginSettingValue } from './plugins'
import type { ProjectIcon } from './project-icon'
import type { ProjectScript } from './project-scripts'
import type {
  ModelPrice,
  ModelProvider,
  ProviderAuthKind,
  ProviderBudget,
  ProviderEndpoints,
  ProviderKind,
  ProviderModel,
  ProviderProtocol,
} from './providers'
import type {
  PermissionScope,
  Routine,
  RoutineOption,
  Schedule,
  TimeLimitMinutes,
} from './routines'

/** 同步读取时可能因进程未就绪或单模块异常而暂时不可用的子域标识。 */
export type SyncUnavailableScope =
  | 'plugins'
  | 'skills.custom'
  | 'optional.botPersonas'
  | 'optional.routines'
  | 'optional.modelProviders'
  | 'memory'
  | 'tasksBoard'
  | 'secrets.marketKeys'
  | 'secrets.ssh'
  | 'secrets.cloudflare'
  | 'hostsNetwork.hostAliases'

/** 自建纯文本 Skill 目录中的单个文件读取输入。 */
export interface HostSyncCustomSkillFile {
  relativePath: string
  content: string
  isSymlink?: boolean
  isBinary?: boolean
}

/** 从 agent-host 导出的单个自建纯文本 Skill 快照输入。 */
export interface HostSyncCustomSkillInput {
  id: string
  name: string
  description: string
  agents: 'all' | AgentId[]
  on: boolean
  isSymlink?: boolean
  files: HostSyncCustomSkillFile[]
}

/** 经 provider 脱敏与体积校验后的便携自建 Skill 条目。 */
export interface HostSyncCustomSkillItem {
  kind: 'custom'
  id: string
  name: string
  description: string
  agents: 'all' | HarnessId[]
  on: boolean
  files: Array<{ relativePath: string; content: string }>
}

/** 附带原生二进制/本地命令特征标记的已安装插件快照（供主进程 S6 门禁识别）。 */
export interface HostSyncInstalledPlugin extends InstalledKettuPlugin {
  /** 插件包内是否包含原生二进制或本地 stdio MCP 命令。 */
  hasNativeBinary?: boolean
}

/** 经 provider 脱敏后的便携插件条目（不含本地开发插件与任何密钥设置）。 */
export interface HostSyncPluginItem {
  id: string
  source: { kind: 'kettu'; id: string } | { kind: 'github'; url: string }
  name: string
  title: string
  version: string | null
  revision: string | null
  origin: string | null
  enabled: boolean
  values: Record<string, PluginSettingValue>
  toolAgents?: 'all' | HarnessId[]
  channelKinds?: Record<string, string[]>
  hasScript: boolean
  hasNativeBinary?: boolean
  permissions: string[]
  needsCredentials: boolean
}

/** 从 agent-host 导出的单条 Bot 原始元数据与 ROLE.md 内容。 */
export interface HostSyncBotPersonaSnapshot {
  bot: Bot
  roleMarkdown: string
}

/** 经 provider 脱敏后的便携 Bot 人设模板（不含渠道 Token、Webhook、主机归属与会话）。 */
export interface HostSyncBotPersonaItem {
  kind: 'bot_persona'
  id: string
  name: string
  handle: string
  description: string
  avatar: Exclude<BotAvatar, { kind: 'image' }>
  agentId: HarnessId
  model: string | null
  effort: string | null
  roleMarkdown: string
  limits: Bot['limits']
  chatLevel?: Bot['chatLevel']
  notify?: Bot['notify']
  collab?: Bot['collab']
  showWorkInProjects?: Bot['showWorkInProjects']
}

/** 经 provider 脱敏后的便携定时任务模板（远端模板恒为暂停态）。 */
export interface HostSyncRoutineItem {
  kind: 'routine'
  id: string
  name: string
  prompt: string
  agentId: HarnessId
  projectName: string | null
  options: RoutineOption[]
  trigger: { kind: 'schedule'; schedule: Schedule }
  scope: PermissionScope
  permissionMode?: Routine['permissionMode']
  allowSubsessions?: boolean
  timeLimitMinutes: TimeLimitMinutes
  keptRunSessions: Routine['keptRunSessions']
  /** 远端模板恒为 false，跨机应用时绝不允许自动激活重复触发。 */
  enabled: boolean
}

/** 经 provider 脱敏后的模型定义条目。 */
export interface HostSyncProviderModel {
  id: string
  name?: string
  contextWindow: number | null
  maxOutputTokens?: number | null
  reasoning?: boolean
  reasoningLevels?: readonly NonNullable<ProviderModel['reasoningLevels']>[number][]
  protocols?: readonly ProviderProtocol[]
  price: ModelPrice | null
  enabled: boolean
  recommended?: boolean
  source: ProviderModel['source']
}

/** 经 provider 脱敏后的便携模型服务商结构（绝不含 API Key 或敏感 Header）。 */
export interface HostSyncModelProviderItem {
  kind: 'model_provider'
  id: string
  name: string
  icon: string
  providerKind: ProviderKind
  presetId: string | null
  followPresetUpdates: boolean
  endpoints: ProviderEndpoints
  authKind: ProviderAuthKind
  headers: Record<string, string>
  currency: string | null
  budget: ProviderBudget | null
  models: HostSyncProviderModel[]
  needsCredentials: boolean
}

/** 跨机可移植记忆条目（Global / Project / Bot 三层，项目层以仓库或目录名索引，不含本机绝对路径）。 */
export interface HostSyncMemoryEntry {
  kind: 'memory'
  layer: 'global' | 'project' | 'bot'
  id: string
  projectKey?: string | null
  /** 项目层记忆对应的原始项目名（不含本机绝对路径），供跨机精确匹配。 */
  projectName?: string | null
  /** 项目层记忆对应的原始目录基名（不含本机绝对路径），供跨机精确匹配。 */
  folderName?: string | null
  botId?: string | null
  title: string
  description: string
  body: string
  source: MemorySource
  updatedAt: number
}

/** 跨机可移植项目元数据与看板排序摘要（不含本机绝对路径）。 */
export interface HostSyncProjectMetaItem {
  kind: 'project_meta'
  key: string
  name: string
  /** 原始目录基名（不含本机绝对路径），供跨机精确匹配与还原。 */
  folderName?: string | null
  icon?: ProjectIcon | null
  scripts?: ProjectScript[]
  pinnedAt?: number | null
  /** 所属侧栏项目分组名称（跨机可移植，不含本机分组 UUID；未分组时省略）。 */
  groupName?: string | null
}

/** agent-host 返回给主进程的真实状态快照。 */
export interface HostSyncSnapshot {
  plugins: HostSyncInstalledPlugin[]
  customSkills: HostSyncCustomSkillInput[]
  botPersonas: HostSyncBotPersonaSnapshot[]
  routines: Routine[]
  modelProviders: ModelProvider[]
  memories?: HostSyncMemoryEntry[]
  projectMetas?: HostSyncProjectMetaItem[]
  /** 插件自带的只读工作流 ID 列表，供主进程同步适配器排除插件工作流导出。 */
  pluginWorkflowIds?: string[]
  /** 单模块读取失败导致暂时不可用的子域列表，避免被误判为本机已删除。 */
  unavailableScopes: SyncUnavailableScope[]
  warnings: string[]
}

/** 主进程下发给 agent-host 执行的同步应用请求。 */
export interface HostSyncApplyRequest {
  customSkillUpserts?: HostSyncCustomSkillItem[]
  customSkillDeletes?: string[]
  /** 是否在本次调用结束时强制刷新托管技能索引与软链。 */
  syncSkills?: boolean
  /** 同步写入/删除用户工作流后通知 WorkflowLibrary 刷新并广播变更。 */
  refreshWorkflows?: boolean
  /** 同步删除的工作流 ID 列表，供 WorkflowLibrary 清理元数据记录与审批副本。 */
  workflowDeletes?: string[]
  pluginUpserts?: HostSyncPluginItem[]
  pluginDeletes?: string[]
  botUpserts?: HostSyncBotPersonaItem[]
  botDeletes?: string[]
  routineUpserts?: HostSyncRoutineItem[]
  routineDeletes?: string[]
  providerUpserts?: HostSyncModelProviderItem[]
  providerDeletes?: string[]
  memoryUpserts?: HostSyncMemoryEntry[]
  memoryDeletes?: Array<{
    layer: 'global' | 'project' | 'bot'
    id: string
    projectKey?: string | null
    botId?: string | null
  }>
  projectMetaUpserts?: HostSyncProjectMetaItem[]
}

/** 自建纯文本 Skill 成功落盘到本机托管目录后的元数据回执。 */
export interface HostSyncAppliedCustomSkill {
  originalId: string
  id: string
  name: string
  description: string
  managedDir: string
  agents: 'all' | HarnessId[]
  on: boolean
}

/** agent-host 执行 5 域同步应用后的回执与非致命告警列表。 */
export interface HostSyncApplyResult {
  appliedCustomSkills: HostSyncAppliedCustomSkill[]
  warnings: string[]
}

/** 主进程同步适配器依赖的 agent-host 同步桥接抽象接口。 */
export interface HostConfigSyncBridge {
  readSnapshot(): Promise<HostSyncSnapshot | null>
  applyChanges(request: HostSyncApplyRequest): Promise<HostSyncApplyResult | null>
}

const LOCAL_SKILL_UUID_RE = /^local:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

/**
 * 将自建 Skill 的同步 ID 规范化为符合 `settings-schema` 要求的 `local:<uuid>` 标识：
 * - 若本身已是合法 `local:<uuid>`，直接原样保留，确保多机双向同步 ID 严格一致；
 * - 若为外部/旧版自定义 ID，使用零依赖确定性 128-bit 摘要映射为稳定 `local:<uuid>`。
 */
export function normalizeLocalCustomSkillId(rawId: string): string {
  if (LOCAL_SKILL_UUID_RE.test(rawId)) return rawId
  // 四路独立种子的 32-bit 确定性混淆（零外部依赖，主进程与 agent-host 结果完全一致）
  const seeds = [0x811c9dc5, 0x9e3779b9, 0x85ebca6b, 0xc2b2ae35]
  const lanes = [...seeds]
  for (let i = 0; i < rawId.length; i++) {
    const code = rawId.charCodeAt(i)
    for (let lane = 0; lane < 4; lane++) {
      let h = lanes[lane]! ^ ((code + i * 31 + lane * 131) & 0xff)
      h = Math.imul(h, 0x01000193)
      h ^= h >>> 15
      lanes[lane] = h >>> 0
    }
  }
  const bytes = new Uint8Array(16)
  for (let lane = 0; lane < 4; lane++) {
    const v = lanes[lane]!
    bytes[lane * 4] = (v >>> 24) & 0xff
    bytes[lane * 4 + 1] = (v >>> 16) & 0xff
    bytes[lane * 4 + 2] = (v >>> 8) & 0xff
    bytes[lane * 4 + 3] = v & 0xff
  }
  bytes[6] = (bytes[6]! & 0x0f) | 0x40
  bytes[8] = (bytes[8]! & 0x3f) | 0x80
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
  return `local:${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}
