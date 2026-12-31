// 主进程与 agent-host 之间配置 E2EE 云同步桥接的共享数据契约：
// 统一定义 5 个由 agent-host 托管的同步域（plugins、skills.custom、optional.bots、
// optional.routines、optional.providers）的快照读取与应用载荷，严格隔离敏感凭据。

import { sha256 } from '@noble/hashes/sha2.js'
import { harnessOf, isHarnessId, type AgentId, type HarnessId } from './agents'
import type { Bot, BotAvatar, BotRelocationInfo, BotSyncMode } from './bots'
import type { BotFromTemplate } from './bot-templates'
import type { MemoryProvidersConfig, MemorySource } from './memory'
import type { InstalledKettuPlugin, PluginSettingValue } from './plugins'
import type { ProjectIcon } from './project-icon'
import type { ProjectScript } from './project-scripts'
import type {
  ModelEdits,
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

/**
 * The one rule for what sync carries per agent: only harnesses' default agents mean the same on
 * every device. An added agent exists on its own device alone, even when two devices gave theirs
 * the same id, so what belongs to it is neither sent nor changed by what arrives.
 */
export function isPortableAgent(id: string): id is HarnessId {
  return isHarnessId(id)
}

/** A synced list of agents as this device keeps it: the cloud's, and its own added ones. */
export function withLocalAgentIds(
  synced: readonly AgentId[],
  local: readonly AgentId[],
): AgentId[] {
  return [...synced.filter(isPortableAgent), ...local.filter((id) => !isPortableAgent(id))]
}

/** `withLocalAgentIds` for a choice of agents that may be all of them. */
export function withLocalAgents(
  synced: 'all' | readonly AgentId[],
  local: 'all' | readonly AgentId[],
): 'all' | AgentId[] {
  if (synced === 'all') return 'all'
  return withLocalAgentIds(synced, local === 'all' ? [] : local)
}

/**
 * The agent a synced Bot or routine runs with here. Sync names an added agent by its harness, so
 * that harness's default agent arriving leaves the added one chosen here, while it still exists.
 */
export function withLocalAgentChoice(
  synced: AgentId,
  local: AgentId,
  added: readonly { id: AgentId }[],
): AgentId {
  const kept = synced === harnessOf(local) && added.some((agent) => agent.id === local)
  return kept ? local : synced
}

/** Scopes temporarily or intentionally excluded from sync snapshots so missing items are never tombstoned. */
export type SyncUnavailableScope =
  | 'plugins'
  | 'skills.custom'
  | 'optional.botPersonas'
  | 'optional.routines'
  | 'optional.modelProviders'
  | 'memory'
  | 'memory.global'
  | 'memory.project'
  | 'memory.bot'
  | 'tasksBoard'
  | 'secrets.marketKeys'
  | 'secrets.plugins'
  | 'secrets.ssh'
  | 'secrets.ownRelay'
  | 'secrets.cloudflare'
  | 'hostsNetwork.hostAliases'
  | 'commandsRoles.commands'
  | 'commandsRoles.roles'
  | 'workflows'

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

/** 附带原生能力/原生二进制/本地命令特征标记的已安装插件快照（供主进程 S6 门禁识别）。 */
export interface HostSyncInstalledPlugin extends InstalledKettuPlugin {
  /** 插件是否声明原生能力（`contents.native`），或包含原生二进制/本地 stdio MCP 命令。 */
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
  ownTools?: Bot['ownTools']
  /** False while the switch is off, true while on; an older Kettu sends neither this nor a list. */
  installedTools?: boolean
  syncMode?: BotSyncMode
  homeHostId?: string | null
  homeHostName?: string | null
  homeDeviceId?: string | null
  homeClaimedAt?: number
  /** Internal directive set by explicit local takeover to instantiate or reactivate on this host. */
  forceInstantiate?: boolean
  /** Internal directive set when another host explicitly took over this single-host Bot. */
  relocatedTo?: BotRelocationInfo | null
  /** Marketplace or local Bot template provenance metadata. */
  fromTemplate?: BotFromTemplate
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
  reportPolicy?: Routine['reportPolicy']
  timeLimitMinutes: TimeLimitMinutes
  keptRunSessions: Routine['keptRunSessions']
  /** Sent beside 200 only; versions before 0.1.98 omit it. */
  keepAllRunSessions?: boolean
  /** The turn that made or changed it, null for the owner's own; an older Kettu omits it. */
  hold?: Routine['hold'] | null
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
  /** The user took the price out (see `ProviderModel.priceCleared`). */
  priceCleared?: boolean
  enabled: boolean
  recommended?: boolean
  source: ProviderModel['source']
}

/** The marks of a model the user changed (see `ProviderModel`). */
export interface SyncedModelEdits {
  id: string
  userModified?: boolean
  onlyTicked?: boolean
  edits?: ModelEdits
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
  /** Whether the addresses are the user's own and not the preset's; 0.1.94 and earlier omit it. */
  endpointsModified?: boolean
  /** The preset's route the user chose. */
  routeId?: string
  endpoints: ProviderEndpoints
  authKind: ProviderAuthKind
  headers: Record<string, string>
  currency: string | null
  budget: ProviderBudget | null
  models: HostSyncProviderModel[]
  /** True once the user has ticked or unticked a model (see `ModelProvider.modelsPicked`). */
  modelsPicked?: boolean
  /** What the user edited of the models (see `ProviderModel`); 0.1.99 and earlier omit it. */
  modelEdits?: SyncedModelEdits[]
  /** The user chose this version: it applies whole. Set on this computer only, never synced. */
  replaces?: boolean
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
  /** Normalized credential-free Git origin identity (`host/owner/repo`) for cross-host disambiguation. */
  repoId?: string | null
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
  /** Normalized credential-free Git origin identity (`host/owner/repo`) for cross-host disambiguation. */
  repoId?: string | null
  /** Portable custom project icon (`null` clears custom icon; `undefined` preserves legacy local icon or unhydrated image icon). */
  icon?: ProjectIcon | null
  scripts?: ProjectScript[]
  pinnedAt?: number | null
  /** Portable sidebar group name (`null` clears group assignment; `undefined` preserves legacy local group). */
  groupName?: string | null
}

/** A memory the user deleted here, by the names its entry had in the snapshot. */
export interface HostSyncDeletedMemory extends Pick<
  HostSyncMemoryEntry,
  'layer' | 'id' | 'projectKey' | 'repoId' | 'botId'
> {
  /** The SHA-256 of its title and text. */
  content: string
}

/** The names of an open project, which find it for a memory from another computer. */
export interface HostSyncMemoryProject {
  rawName: string
  normalizedFolder: string
  normalizedName: string
  baseKey: string
  repoId: string | null
  /** The `projectKey` its memories have in the snapshot. */
  activeKey: string
  disambiguatedKeys: string[]
}

/** agent-host 返回给主进程的真实状态快照。 */
export interface HostSyncSnapshot {
  /** Host to local adapter only. No private source addresses or credentials cross this boundary. */
  localOnlyPluginIds?: string[]
  plugins: HostSyncInstalledPlugin[]
  customSkills: HostSyncCustomSkillInput[]
  botPersonas: HostSyncBotPersonaSnapshot[]
  routines: Routine[]
  modelProviders: ModelProvider[]
  memories?: HostSyncMemoryEntry[]
  /** The memories that are gone because they were deleted; any other may still exist. */
  deletedMemories?: HostSyncDeletedMemory[]
  memoryProjects?: HostSyncMemoryProject[]
  /** Memory backend routing config (`defaultBackend` + `layerOverrides`) synced under `settings`. */
  memoryProviders?: MemoryProvidersConfig
  projectMetas?: HostSyncProjectMetaItem[]
  /** 插件自带的只读工作流 ID 列表，供主进程同步适配器排除插件工作流导出。 */
  pluginWorkflowIds?: string[]
  /** 单模块读取失败导致暂时不可用的子域列表，避免被误判为本机已删除。 */
  unavailableScopes: SyncUnavailableScope[]
  warnings: string[]
}

/** 主进程下发给 agent-host 执行的同步应用请求。 */
export interface HostSyncApplyRequest {
  /** Local model providers to give another id, before anything else in the request is applied. */
  providerMoves?: Array<{ fromId: string; toId: string }>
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
  /** Synced memory backend routing config from the `settings` E2EE sync domain. */
  memoryProviders?: MemoryProvidersConfig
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

/** Per-item apply status reported by agent-host when applying synced changes. */
export type HostSyncApplyItemStatus = 'applied' | 'deferred' | 'failed'

/** Per-item apply outcome aligned with its corresponding request array entry. */
export interface HostSyncApplyItemOutcome {
  status: HostSyncApplyItemStatus
  reason?: string
}

/** Per-category apply outcomes aligned 1:1 with the corresponding `HostSyncApplyRequest` arrays. */
export interface HostSyncApplyOutcomes {
  providerMoves?: HostSyncApplyItemOutcome[]
  customSkillUpserts?: HostSyncApplyItemOutcome[]
  customSkillDeletes?: HostSyncApplyItemOutcome[]
  pluginUpserts?: HostSyncApplyItemOutcome[]
  pluginDeletes?: HostSyncApplyItemOutcome[]
  botUpserts?: HostSyncApplyItemOutcome[]
  botDeletes?: HostSyncApplyItemOutcome[]
  routineUpserts?: HostSyncApplyItemOutcome[]
  routineDeletes?: HostSyncApplyItemOutcome[]
  providerUpserts?: HostSyncApplyItemOutcome[]
  providerDeletes?: HostSyncApplyItemOutcome[]
  memoryUpserts?: HostSyncApplyItemOutcome[]
  memoryDeletes?: HostSyncApplyItemOutcome[]
  projectMetaUpserts?: HostSyncApplyItemOutcome[]
}

/** agent-host 执行 5 域同步应用后的回执与非致命告警列表。 */
export interface HostSyncApplyResult {
  appliedCustomSkills: HostSyncAppliedCustomSkill[]
  warnings: string[]
  /** Optional per-item apply outcomes so deferred/failed entries are not mistaken for local deletions. */
  outcomes?: HostSyncApplyOutcomes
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

const LEGACY_SAFE_ASCII_PROJECT_KEY_RE = /^[a-z0-9._-]+$/
const HAS_ASCII_ALNUM_RE = /[a-z0-9]/
// `project:<key>:<memoryId>` encoded via `encodeSyncItemId` must stay <= 128 chars in reversible `_e1_` form:
// `_e1_`(4) + `project_3a`(10) + encoded(key) + `_3a`(3) + maxMemoryId(64) <= 128 => encoded(key) <= 47.
const MAX_LEGACY_PROJECT_KEY_ENCODED_LEN = 47
const MAX_HASHED_PROJECT_PREFIX_LEN = 24
const PROJECT_KEY_HASH_HEX_LEN = 12
const PORTABLE_PROJECT_TEXT_ENCODER = new TextEncoder()
const WINDOWS_DRIVE_PATH_RE = /^[A-Za-z]:[\\/]/
const SCP_GIT_REMOTE_RE = /^(?:[^@/\s]+@)?([A-Za-z0-9][A-Za-z0-9.-]*):([^\\/\s].*)$/
const NORMALIZED_REPO_HOST_RE = /^[a-z0-9][a-z0-9.-]*$/
const ALLOWED_GIT_REMOTE_PROTOCOLS = new Set(['http:', 'https:', 'ssh:', 'git:'])

function sha256HexPrefix(input: string, hexLen: number): string {
  const digest = sha256(PORTABLE_PROJECT_TEXT_ENCODER.encode(input))
  let hex = ''
  const byteCount = Math.ceil(hexLen / 2)
  for (let i = 0; i < byteCount; i++) {
    hex += digest[i]!.toString(16).padStart(2, '0')
  }
  return hex.slice(0, hexLen)
}

function encodedSyncSegmentLength(asciiSafe: string): number {
  let len = asciiSafe.length
  for (let i = 0; i < asciiSafe.length; i++) {
    if (asciiSafe.charCodeAt(i) === 0x5f) len += 1
  }
  return len
}

function isLegacySafeAsciiProjectKey(normalized: string): boolean {
  return (
    normalized.length > 0 &&
    LEGACY_SAFE_ASCII_PROJECT_KEY_RE.test(normalized) &&
    HAS_ASCII_ALNUM_RE.test(normalized) &&
    normalized !== '.' &&
    normalized !== '..' &&
    !normalized.includes('..') &&
    encodedSyncSegmentLength(normalized) <= MAX_LEGACY_PROJECT_KEY_ENCODED_LEN
  )
}

function asciiProjectKeyPrefix(normalized: string): string {
  return normalized
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, MAX_HASHED_PROJECT_PREFIX_LEN)
    .replace(/-+$/g, '')
}

/** Normalizes a project folder name or display name into a cross-platform comparison key (NFC + trim + lower). */
export function normalizePortableProjectLabel(raw: string): string {
  return raw.normalize('NFC').trim().toLowerCase()
}

/**
 * Generates a cross-device stable, collision-free `projectKey` that fits `isValidSyncItemId`
 * and reversible `_e1_` length bounds while preserving legacy safe ASCII short keys verbatim.
 */
export function portableProjectKeyForLabel(rawLabel: string): string {
  const normalized = normalizePortableProjectLabel(rawLabel)
  if (!normalized) return ''
  if (isLegacySafeAsciiProjectKey(normalized)) {
    return normalized
  }
  const hash = sha256HexPrefix(normalized, PROJECT_KEY_HASH_HEX_LEN)
  const prefix = asciiProjectKeyPrefix(normalized)
  return `${prefix || 'p'}-${hash}`
}

/**
 * Derives a deterministic disambiguated `projectKey` when multiple projects share the same folder
 * basename, keeping the result strictly within `isValidSyncItemId` and reversible `_e1_` bounds.
 */
export function disambiguatedPortableProjectKey(
  rawBaseLabel: string,
  discriminator: string,
): string {
  const normalizedBase = normalizePortableProjectLabel(rawBaseLabel)
  if (!normalizedBase) return ''
  const baseKey = portableProjectKeyForLabel(normalizedBase)
  const normalizedDisc = normalizePortableProjectLabel(discriminator)
  if (!normalizedDisc) return baseKey
  const hash = sha256HexPrefix(
    `disambiguate\0${baseKey}\0${normalizedDisc}`,
    PROJECT_KEY_HASH_HEX_LEN,
  )
  const prefix = asciiProjectKeyPrefix(normalizedBase)
  return `${prefix || 'p'}-${hash}`
}

function normalizeRepoPathSegments(rawPath: string): string | null {
  const cleaned = rawPath
    .replace(/\\/g, '/')
    .replace(/^\/+|\/+$/g, '')
    .replace(/\/+/g, '/')
    .replace(/\.git$/i, '')
    .replace(/\/+$/g, '')
  if (!cleaned || /\s/.test(cleaned)) return null
  const segments = cleaned.split('/')
  if (segments.some((seg) => !seg || seg === '.' || seg === '..')) return null
  return segments.map((seg) => seg.normalize('NFC').toLowerCase()).join('/')
}

/**
 * Normalizes a Git remote URL (or an already-normalized `host/owner/repo` string when
 * `allowNormalized` is true) into a credential-free portable repository identifier.
 */
export function normalizePortableRepoId(
  raw: string,
  options?: { allowNormalized?: boolean },
): string | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  if (
    trimmed.startsWith('/') ||
    trimmed.startsWith('./') ||
    trimmed.startsWith('../') ||
    WINDOWS_DRIVE_PATH_RE.test(trimmed)
  ) {
    return null
  }

  if (trimmed.includes('://')) {
    let parsed: URL
    try {
      parsed = new URL(trimmed)
    } catch {
      return null
    }
    if (!ALLOWED_GIT_REMOTE_PROTOCOLS.has(parsed.protocol)) return null
    const host = parsed.hostname.normalize('NFC').trim().toLowerCase()
    if (!host || !NORMALIZED_REPO_HOST_RE.test(host)) return null
    const repoPath = normalizeRepoPathSegments(parsed.pathname)
    return repoPath ? `${host}/${repoPath}` : null
  }

  const scpMatch = SCP_GIT_REMOTE_RE.exec(trimmed)
  if (scpMatch) {
    const host = scpMatch[1]!.normalize('NFC').trim().toLowerCase()
    const repoPath = normalizeRepoPathSegments(scpMatch[2]!)
    if (!host || !NORMALIZED_REPO_HOST_RE.test(host) || !repoPath) return null
    return `${host}/${repoPath}`
  }

  if (options?.allowNormalized === false) return null

  const slash = trimmed.indexOf('/')
  if (slash <= 0) return null
  const host = trimmed.slice(0, slash).normalize('NFC').trim().toLowerCase()
  const repoPath = normalizeRepoPathSegments(trimmed.slice(slash + 1))
  if (!host || !NORMALIZED_REPO_HOST_RE.test(host) || !repoPath) return null
  return `${host}/${repoPath}`
}
