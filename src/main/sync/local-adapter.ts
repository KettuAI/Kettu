// 本机工作区同步数据读写适配器：
// - 主进程侧：读写便携设置（SettingsStore）、自定义主题（ThemeStore）、脱敏 MCP/Skill 索引、
//   斜杠命令、智能体角色、Workflow 定义与 SSH 书签元数据（SshVault）；
// - agent-host 桥接侧：读写已安装非开发插件、自建纯文本 Skill 目录、Bot 人设模板、
//   Routines 定时任务模板与无 Key 模型服务商结构，保证内存态与 UI 实时刷新；
// - 全程严格遵守白名单边界，绝不泄露或覆盖任何本机密钥、渠道凭据、主机归属或 Routine 暂停态。

import { mkdir, readdir, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { botSyncMode, isBlankBotClone } from '@shared/bots'
import {
  CONFIG_SYNC_COLLECTION_DOMAINS,
  CONFIG_SYNC_DOMAINS,
  decodeSyncItemId,
  SYNC_HASHED_ITEM_ID_PREFIX,
  type ConfigSyncDomain,
  type SyncOptionalDomains,
} from '@shared/config-sync'
import {
  isPortableAgent,
  normalizeLocalCustomSkillId,
  withLocalAgentIds,
  withLocalAgents,
  type HostConfigSyncBridge,
  type HostSyncApplyRequest,
  type HostSyncBotPersonaItem,
  type HostSyncBotPersonaSnapshot,
  type HostSyncCustomSkillItem,
  type HostSyncMemoryEntry,
  type HostSyncModelProviderItem,
  type HostSyncPluginItem,
  type HostSyncProjectMetaItem,
  type HostSyncRoutineItem,
  type SyncUnavailableScope,
} from '@shared/config-sync-bridge'
import type { HostRelayRoute } from '@shared/remote/hosts'
import { isRelayRoutingMode } from '@shared/remote/relay'
import { encodeProviderModelChoice, moveProviderRefs } from '@shared/agent-providers'
import { normalizeMemoryProvidersConfig } from '@shared/plugin-memory'
import type { MarketServer, MarketSkill } from '@shared/marketplace'
import type { OwnRelayConfig, SettingsPatch } from '@shared/settings'
import { THEME_ID } from '@shared/themes'
import { USER_COMMANDS_DIR } from '../../agent-host/commands/service'
import { USER_ROLES_DIR } from '../../agent-host/roles/service'
import { writeFileAtomic } from '../json-file'
import { unreadFiles } from '../unread-files'
import type { MarketKeys } from '../market-keys'
import type { SettingsStore } from '../settings'
import type { SshSecretsStore } from '../ssh-secrets'
import type { SshVault } from '../ssh-vault'
import type { ThemeStore } from '../themes'
import {
  assertSyncRollbackSucceeded,
  type LocalSyncAdapter,
  type SyncApplyBatch,
  type SyncApplyItemOutcome,
  type SyncApplyResult,
  type SyncRestoreContext,
} from './manager'
import { computeSyncChecksum } from './merge'
import {
  applyPortableSettings,
  exportPortableWorkspace,
  isAddedAgentEnv,
  PORTABLE_SETTINGS_KEYS,
  THEME_TWEAK_SYNC_PREFIX,
  type ExportedSyncItems,
  type LocalBotOwnerIdentity,
  type LocalCommandRoleInput,
  type LocalHostsNetworkInput,
  type LocalSecretsVaultInput,
  type LocalSyncInput,
  type LocalThemeInput,
  type LocalThemeTweakInput,
  type LocalWorkflowInput,
  type PortableBotPersonaItem,
  type PortableClientPrefsItem,
  type PortableCommandRoleItem,
  type PortableHostsNetworkItem,
  type PortableMcpItem,
  type PortableMemoryItem,
  type PortableOptionalItem,
  type PortableOwnRelayItem,
  type PortablePluginItem,
  type PortableSecretItem,
  type PortableSkillItem,
  type PortableSshBookmarkItem,
  type PortableSshCredentialItem,
  type PortableTasksBoardItem,
  type PortableThemeItem,
  type PortableWorkflowItem,
} from './provider'
import { splitSetting } from './split-settings'
import { withoutLocalChoices } from './local-agents'

const FILE_MODE = 0o600
const SAFE_NAME_RE = /^[a-zA-Z0-9._-]+$/

/** 由 agent-host 托管的全部同步子域，未就绪时统一标记为暂不可用。 */
const ALL_HOST_SYNC_SCOPES: readonly SyncUnavailableScope[] = [
  'plugins',
  'skills.custom',
  'optional.botPersonas',
  'optional.routines',
  'optional.modelProviders',
  'memory',
  'tasksBoard',
]

export interface DesktopLocalSyncLogger {
  info(message: string): void
  warn(message: string): void
  error(message: string, error?: unknown): void
}

export interface DesktopLocalSyncAdapterDeps {
  userDataPath: string
  settings: SettingsStore
  themes?: ThemeStore
  sshVault?: SshVault
  /** 可选：本机市场/模型服务商/MCP/Bot/插件凭据存储（用于 `secrets` E2EE 凭据库域）。 */
  marketKeys?: Pick<MarketKeys, 'contentsForHost' | 'isReadOnly' | 'applySyncSecrets'>
  /** 可选：本机 SSH 凭据密钥库（用于 `secrets` E2EE 凭据库域）。 */
  sshSecrets?: Pick<SshSecretsStore, 'pushPayload' | 'isReadOnly' | 'set' | 'delete'>
  /** Legacy single self-hosted relay access key reader/writer (kept for older callers). */
  ownRelayKey?: {
    read(): Promise<string | null>
    write(key: string | null): Promise<void>
  }
  /** Per-ID self-hosted relay access keys reader/writer (for `service:own-relay-key:<id>`). */
  ownRelayKeys?: {
    read(): Promise<Record<string, string>>
    set(id: string, key: string): Promise<void>
    delete(id: string): Promise<void>
  }
  /** 可选：读写 Cloudflare 分享 API Token（用于 `secrets` 域）。 */
  cloudflareToken?: {
    read(): Promise<string | null>
    write(token: string | null): Promise<void>
  }
  /** 可选：读写已配对远端主机的自定义显示名与中继路由偏好（用于 `hosts-network` 域 `host_alias`）。 */
  hostAliases?: {
    /** 返回 null 表示远端主机列表尚未就绪，本轮跳过读写与删除判定。 */
    list(): Array<{
      hostId: string
      displayName?: string | null
      relayRoute?: HostRelayRoute
    }> | null
    apply(alias: {
      hostId: string
      displayName?: string | null
      relayRoute?: HostRelayRoute
    }): Promise<void> | void
    remove?(hostId: string): Promise<void> | void
  }
  /** Optional local host identity for attributing single-host Bots during config sync. */
  hostIdentity?: {
    getSelf(): Promise<LocalBotOwnerIdentity> | LocalBotOwnerIdentity
  }
  /** Optional policy flag disabling auto-instantiation of synced Bots (backup-only mode). */
  isBotPersonasBackupOnly?: () => boolean
  /** 可选：通往 agent-host 的同步读写桥接；未注入或未就绪时优雅降级。 */
  agentHost?: HostConfigSyncBridge
  log?: DesktopLocalSyncLogger
}

/** Optional runtime sync context injected by `ConfigSyncService` when adapter deps omit it. */
export interface DesktopBotSyncContext {
  getSelf: () => Promise<LocalBotOwnerIdentity> | LocalBotOwnerIdentity
  isBackupOnly: () => boolean
}

function isBotPersonaOwnedBySelf(
  persona: PortableBotPersonaItem,
  self: LocalBotOwnerIdentity | null,
): boolean {
  if (!self) return false
  if (persona.homeHostId && self.hostId) {
    return persona.homeHostId === self.hostId
  }
  if (persona.homeDeviceId && self.deviceId) {
    return persona.homeDeviceId === self.deviceId
  }
  return false
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function sanitizeFileStem(id: string): string {
  const cleaned = id.replace(/[^a-zA-Z0-9._-]/g, '-').replace(/^\.+/, '')
  return cleaned.length > 0 && SAFE_NAME_RE.test(cleaned) ? cleaned.slice(0, 120) : 'item'
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** 识别 `optional` 域条目的子开关类型，用于精准回滚与删除过滤（兼容逻辑键、`_e1_` 编码键与 `_h1_` 哈希前缀）。 */
function optionalDomainKeyOf(itemId: string, value?: unknown): keyof SyncOptionalDomains | null {
  if (isRecord(value) && typeof value.kind === 'string') {
    if (value.kind === 'bot_persona') return 'botPersonas'
    if (value.kind === 'routine') return 'routines'
    if (value.kind === 'ssh_bookmark' || value.kind === 'ssh_credential') return 'sshBookmarks'
    if (value.kind === 'model_provider') return 'modelProviders'
  }
  const logical = decodeSyncItemId(itemId) ?? itemId
  if (logical.startsWith('bot-persona:')) return 'botPersonas'
  if (logical.startsWith('routine:')) return 'routines'
  if (logical.startsWith('ssh-bookmark:') || logical.startsWith('ssh-credential:')) {
    return 'sshBookmarks'
  }
  if (logical.startsWith('model-provider:')) return 'modelProviders'
  if (itemId.startsWith(SYNC_HASHED_ITEM_ID_PREFIX)) {
    const rest = itemId.slice(SYNC_HASHED_ITEM_ID_PREFIX.length)
    if (rest.startsWith('bot-persona-') || rest.startsWith('bot-persona_')) return 'botPersonas'
    if (rest.startsWith('routine-') || rest.startsWith('routine_')) return 'routines'
    if (
      rest.startsWith('ssh-bookmark-') ||
      rest.startsWith('ssh-bookmark_') ||
      rest.startsWith('ssh-credential-') ||
      rest.startsWith('ssh-credential_')
    ) {
      return 'sshBookmarks'
    }
    if (rest.startsWith('model-provider-') || rest.startsWith('model-provider_')) {
      return 'modelProviders'
    }
  }
  return null
}

function insertOwnRelaySlotInOrder(order: readonly string[], id: string): string[] {
  const slot = `own:${id}`
  const filtered = order.filter((item) => item !== slot)
  const communityIdx = filtered.indexOf('community')
  if (communityIdx >= 0) {
    filtered.splice(communityIdx, 0, slot)
    return filtered
  }
  return [...filtered, slot]
}

function defaultRelayOrderFor(
  nonOwnOrder: readonly string[],
  ownRelays: readonly Pick<OwnRelayConfig, 'id'>[],
): string[] {
  let order = [...nonOwnOrder]
  for (const entry of ownRelays) {
    order = insertOwnRelaySlotInOrder(order, entry.id)
  }
  return order
}

/**
 * Strips default-positioned `own:<id>` slots from `relayOrder` on export so adding or removing
 * per-ID self-hosted relays never mutates `relay-prefs:default` unless the user explicitly reordered them.
 */
function portableRelayOrder(
  relayOrder: readonly string[],
  ownRelays: readonly Pick<OwnRelayConfig, 'id'>[],
): string[] {
  const nonOwnOrder = relayOrder.filter((slot) => !slot.startsWith('own:'))
  const expectedDefault = defaultRelayOrderFor(nonOwnOrder, ownRelays)
  if (
    expectedDefault.length === relayOrder.length &&
    expectedDefault.every((slot, index) => slot === relayOrder[index])
  ) {
    return nonOwnOrder
  }
  return [...relayOrder]
}

/** Merges a synced `relayOrder` with the local `ownRelays` list without displacing or dropping relays. */
function mergeSyncedRelayOrder(
  incomingOrder: readonly string[],
  ownRelays: readonly Pick<OwnRelayConfig, 'id'>[],
): string[] {
  const hasExplicitOwnSlot = incomingOrder.some((slot) => slot.startsWith('own:'))
  if (!hasExplicitOwnSlot) {
    return defaultRelayOrderFor(incomingOrder, ownRelays)
  }
  let merged = [...incomingOrder]
  for (const entry of ownRelays) {
    const slot = `own:${entry.id}`
    if (!merged.includes(slot)) {
      merged = insertOwnRelaySlotInOrder(merged, entry.id)
    }
  }
  return merged
}

/**
 * The name to show that a kept skill has on this device. It is not synced, since a version that
 * does not know it would send the skill back without it.
 */
function localDisplayName(
  list: readonly MarketSkill[],
  id: string,
  name: string,
): Pick<MarketSkill, 'displayName'> {
  const displayName = list.find((skill) => skill.id === id && skill.name === name)?.displayName
  return displayName === undefined ? {} : { displayName }
}

/**
 * Updates or appends a market entry by stable id. Returns false without modifying the list when
 * another local entry already uses the same name so settings validation does not fail the batch.
 */
function upsertMarketEntryById<T extends Pick<MarketServer, 'id' | 'name' | 'agents'>>(
  list: T[],
  entry: T,
  kind: 'mcp' | 'skill',
  log?: DesktopLocalSyncLogger,
): boolean {
  const existingIdx = list.findIndex((item) => item.id === entry.id)
  const nameConflict = list.find((item) => item.id !== entry.id && item.name === entry.name)
  if (nameConflict) {
    log?.warn(
      `Skipped synced ${kind} "${entry.id}" because name "${entry.name}" conflicts with local "${nameConflict.id}"`,
    )
    return false
  }
  const existing = list[existingIdx]
  if (existing) {
    list[existingIdx] = { ...entry, agents: withLocalAgents(entry.agents, existing.agents) }
  } else {
    list.push(entry)
  }
  return true
}

/** 读取指定目录下的纯文本 Markdown 文件作为命令或角色条目。 */
async function readMarkdownDir(
  dir: string,
  kind: 'command' | 'role',
): Promise<LocalCommandRoleInput[]> {
  let entries: string[]
  try {
    entries = await readdir(dir)
  } catch {
    return []
  }
  const out: LocalCommandRoleInput[] = []
  for (const name of entries) {
    if (!name.endsWith('.md') || !SAFE_NAME_RE.test(name)) continue
    try {
      const content = await readFile(join(dir, name), 'utf8')
      const stem = name.slice(0, -3)
      out.push({
        id: stem,
        kind,
        name: stem,
        content,
      })
    } catch {
      // 单文件读取失败不影响其余条目导出
    }
  }
  return out
}

/** 从 `state/workflows.json` 解析插件自带的只读工作流 ID 集合，防止裸扫目录时误导出。 */
async function readPluginWorkflowIdsFromState(
  stateFile: string,
  extraIds?: readonly string[],
): Promise<Set<string>> {
  const pluginIds = new Set<string>()
  for (const id of extraIds ?? []) {
    if (!id) continue
    pluginIds.add(id)
    pluginIds.add(id.toLowerCase())
  }
  try {
    const raw = await readFile(stateFile, 'utf8')
    const parsed: unknown = JSON.parse(raw)
    if (isRecord(parsed) && isRecord(parsed.entries)) {
      for (const [id, entry] of Object.entries(parsed.entries)) {
        if (!isRecord(entry)) continue
        const isPlugin =
          entry.source === 'plugin' || (isRecord(entry.origin) && entry.origin.kind === 'plugin')
        if (isPlugin) {
          pluginIds.add(id)
          pluginIds.add(id.toLowerCase())
        }
      }
    }
  } catch {
    // 状态文件缺失或损坏时回退为 extraIds，不阻断用户工作流同步
  }
  return pluginIds
}

function workflowExtRank(name: string): number {
  if (name.endsWith('.yaml')) return 0
  if (name.endsWith('.yml')) return 1
  return 2
}

/** 读取用户自建 Workflow 定义文件（YAML/Markdown），严格排除插件自带的只读工作流并按后缀优先级去重。 */
async function readWorkflowsDir(
  dir: string,
  pluginWorkflowIds: ReadonlySet<string>,
): Promise<LocalWorkflowInput[]> {
  let entries: string[]
  try {
    entries = await readdir(dir)
  } catch {
    return []
  }
  const candidates = entries
    .filter(
      (name) =>
        (name.endsWith('.yaml') || name.endsWith('.yml') || name.endsWith('.md')) &&
        SAFE_NAME_RE.test(name),
    )
    .sort((a, b) => workflowExtRank(a) - workflowExtRank(b) || a.localeCompare(b))
  const seenStems = new Set<string>()
  const out: LocalWorkflowInput[] = []
  for (const name of candidates) {
    const stem = name.replace(/\.(?:ya?ml|md)$/, '')
    const lowerStem = stem.toLowerCase()
    if (pluginWorkflowIds.has(stem) || pluginWorkflowIds.has(lowerStem)) continue
    if (seenStems.has(lowerStem)) continue
    seenStems.add(lowerStem)
    try {
      const content = await readFile(join(dir, name), 'utf8')
      out.push({
        id: stem,
        name: stem,
        content,
        source: { kind: 'custom' },
      })
    } catch {
      // 跳过无法读取的文件
    }
  }
  return out
}

const PORTABLE_SETTINGS_KEY_SET = new Set<string>(PORTABLE_SETTINGS_KEYS)
const TOP_LEVEL_PORTABLE_SETTINGS_KEY_SET = new Set<string>(
  PORTABLE_SETTINGS_KEYS.filter((key) => !key.includes('.')),
)

/** 根据便携设置变更集合构建合法的 `SettingsPatch`（仅触碰白名单键）。 */
function buildPortableSettingsPatch(
  current: Record<string, unknown>,
  portable: Record<string, unknown>,
): SettingsPatch {
  const next = applyPortableSettings(current, portable)
  const patch: Record<string, unknown> = {}

  for (const key of Object.keys(portable)) {
    if (!PORTABLE_SETTINGS_KEY_SET.has(key) || key === 'memory.providers') continue
    if (portable[key] === undefined) continue
    const path = splitSetting(key)?.parent ?? key
    const dot = path.indexOf('.')
    if (dot < 0) {
      patch[path] = next[path]
      continue
    }
    const section = path.slice(0, dot)
    const field = path.slice(dot + 1)
    const nextSection = next[section]
    if (!isRecord(nextSection) || !Object.hasOwn(nextSection, field)) continue
    const bucket = isRecord(patch[section]) ? (patch[section] as Record<string, unknown>) : {}
    bucket[field] = nextSection[field]
    patch[section] = bucket
  }

  return patch as SettingsPatch
}

/** Merges fallback settings patch entries into target at field granularity without overwriting existing keys. */
function mergeMissingSettingsPatch(
  target: Record<string, unknown>,
  fallback: Record<string, unknown>,
): void {
  for (const [k, v] of Object.entries(fallback)) {
    if (!Object.hasOwn(target, k)) {
      target[k] = isRecord(v) ? { ...v } : v
      continue
    }
    const existing = target[k]
    if (!TOP_LEVEL_PORTABLE_SETTINGS_KEY_SET.has(k) && isRecord(existing) && isRecord(v)) {
      const mergedSection: Record<string, unknown> = { ...existing }
      for (const [subKey, subVal] of Object.entries(v)) {
        if (!Object.hasOwn(mergedSection, subKey)) {
          mergedSection[subKey] = subVal
        }
      }
      target[k] = mergedSection
    }
  }
}

/** 将 `PortablePluginItem` 映射为发往 `agent-host` 的结构化同步项。 */
function toHostPluginItem(item: PortablePluginItem): HostSyncPluginItem {
  return {
    id: item.id,
    source: structuredClone(item.source),
    name: item.name,
    title: item.title,
    version: item.version,
    revision: item.revision,
    origin: item.origin,
    enabled: Boolean(item.enabled),
    values: structuredClone(item.values),
    ...(item.toolAgents !== undefined
      ? { toolAgents: item.toolAgents === 'all' ? 'all' : [...item.toolAgents] }
      : {}),
    ...(item.channelKinds !== undefined
      ? { channelKinds: structuredClone(item.channelKinds) }
      : {}),
    hasScript: Boolean(item.hasScript),
    ...(item.hasNativeBinary ? { hasNativeBinary: true } : {}),
    permissions: [...item.permissions],
    needsCredentials: Boolean(item.needsCredentials),
  }
}

/**
 * 桌面端工作区同步适配器：打通全部 7 个核心域 + 4 个可选扩展域的本机读写、删除与安全回滚。
 */
/** Returns true when the given collection item belongs to a scope flagged unavailable. */
function isSyncItemScopeUnavailable(
  domain: Exclude<ConfigSyncDomain, 'settings'>,
  rawItemId: string,
  value: unknown,
  unavailableScopes: ReadonlySet<SyncUnavailableScope>,
): boolean {
  if (unavailableScopes.size === 0) return false
  const itemId = decodeSyncItemId(rawItemId) ?? rawItemId
  if (domain === 'plugins') return unavailableScopes.has('plugins')
  if (domain === 'memory') {
    if (unavailableScopes.has('memory')) return true
    if (itemId.startsWith('global:') && unavailableScopes.has('memory.global')) return true
    if (itemId.startsWith('project:') && unavailableScopes.has('memory.project')) return true
    if (itemId.startsWith('bot:') && unavailableScopes.has('memory.bot')) return true
    return false
  }
  if (domain === 'tasks-board') return unavailableScopes.has('tasksBoard')
  if (domain === 'secrets') {
    if (itemId.startsWith('ssh-secret:') && unavailableScopes.has('secrets.ssh')) return true
    if (itemId === 'service:cloudflare-token' && unavailableScopes.has('secrets.cloudflare')) {
      return true
    }
    if (
      (itemId === 'service:own-relay-key' || itemId.startsWith('service:own-relay-key:')) &&
      unavailableScopes.has('secrets.ownRelay')
    ) {
      return true
    }
    if (
      (itemId.startsWith('provider-key:') ||
        itemId.startsWith('mcp-values:') ||
        itemId.startsWith('mcp-oauth:') ||
        itemId.startsWith('agent-env:') ||
        itemId.startsWith('plugin-secret:') ||
        itemId.startsWith('bot-webhook-secret:') ||
        itemId.startsWith('bot-channel-secret:')) &&
      unavailableScopes.has('secrets.marketKeys')
    ) {
      return true
    }
    return false
  }
  if (domain === 'hosts-network') {
    return itemId.startsWith('host-alias:') && unavailableScopes.has('hostsNetwork.hostAliases')
  }
  if (domain === 'skills') {
    return itemId.startsWith('custom:') && unavailableScopes.has('skills.custom')
  }
  if (domain === 'optional') {
    const optKey = optionalDomainKeyOf(rawItemId, value)
    if (optKey === 'botPersonas') return unavailableScopes.has('optional.botPersonas')
    if (optKey === 'routines') return unavailableScopes.has('optional.routines')
    if (optKey === 'modelProviders') return unavailableScopes.has('optional.modelProviders')
  }
  return false
}

/** The files whose contents sync takes from the stores that hold them, which cannot tell. */
const SYNCED_FILES = new Set([
  'settings.json',
  'ssh-servers.json',
  'published-artifacts.json',
  'theme-sources.json',
])

export class DesktopLocalSyncAdapter implements LocalSyncAdapter {
  private readonly commandsDir: string
  private readonly rolesDir: string
  private readonly workflowsDir: string
  private readonly workflowsStateFile: string
  private botSyncContext: DesktopBotSyncContext | null = null
  private loggedFailedThemes = ''

  constructor(private readonly deps: DesktopLocalSyncAdapterDeps) {
    this.commandsDir = join(deps.userDataPath, USER_COMMANDS_DIR)
    this.rolesDir = join(deps.userDataPath, USER_ROLES_DIR)
    this.workflowsDir = join(deps.userDataPath, 'workflows')
    this.workflowsStateFile = join(deps.userDataPath, 'state', 'workflows.json')
  }

  /** Supplies host identity and backup-only policy from ConfigSyncService when not wired directly. */
  setBotSyncContext(context: DesktopBotSyncContext): void {
    this.botSyncContext = context
  }

  private async resolveHostIdentity(): Promise<LocalBotOwnerIdentity | null> {
    if (this.deps.hostIdentity) {
      return await this.deps.hostIdentity.getSelf()
    }
    if (this.botSyncContext) {
      return await this.botSyncContext.getSelf()
    }
    return null
  }

  private isBackupOnly(): boolean {
    if (this.deps.isBotPersonasBackupOnly) return this.deps.isBotPersonasBackupOnly()
    return this.botSyncContext?.isBackupOnly() ?? false
  }

  async moveModelProvider(fromId: string, toId: string): Promise<void> {
    // With the key store unreadable, the key would stay behind for whichever provider comes next.
    if (!this.deps.marketKeys || this.deps.marketKeys.isReadOnly()) {
      throw new Error('market_keys_unavailable')
    }
    const result = await this.deps.agentHost?.applyChanges({ providerMoves: [{ fromId, toId }] })
    const outcome = result?.outcomes?.providerMoves?.[0]
    if (outcome?.status !== 'applied') {
      throw new Error(outcome?.reason ?? 'agent_host_unavailable')
    }
    this.moveSettingsProvider(fromId, toId)
    if (await this.moveWorkflowsProvider(fromId, toId)) {
      await this.deps.agentHost?.applyChanges({ refreshWorkflows: true })
    }
  }

  private moveSettingsProvider(fromId: string, toId: string): void {
    for (const [section, value] of Object.entries(this.deps.settings.get())) {
      if (!isRecord(value)) continue
      for (const [key, before] of Object.entries(value)) {
        const after = moveProviderRefs(before, fromId, toId)
        if (after === before) continue
        try {
          this.deps.settings.update({ [section]: { [key]: after } })
        } catch (error) {
          this.deps.log?.warn(
            `Could not point ${section}.${key} at the moved provider: ${errorMessage(error)}`,
          )
        }
      }
    }
  }

  private async moveWorkflowsProvider(fromId: string, toId: string): Promise<boolean> {
    const from = encodeProviderModelChoice(fromId, '')
    let moved = false
    for (const name of await readdir(this.workflowsDir).catch((): string[] => [])) {
      if (!/\.(?:ya?ml|md)$/.test(name) || !SAFE_NAME_RE.test(name)) continue
      const file = join(this.workflowsDir, name)
      try {
        const content = await readFile(file, 'utf8')
        if (!content.includes(from)) continue
        const next = content.replaceAll(from, encodeProviderModelChoice(toId, ''))
        await writeFileAtomic(file, next, FILE_MODE)
        moved = true
      } catch (error) {
        this.deps.log?.warn(
          `Could not point workflow "${name}" at the moved provider: ${errorMessage(error)}`,
        )
      }
    }
    return moved
  }

  async readLocalInput(): Promise<LocalSyncInput> {
    // What stands in for a file that could not be read would go to the other computers as changes.
    const unread = unreadFiles().filter((name) => SYNCED_FILES.has(name))
    if (unread.length > 0) throw new Error(`Could not read ${unread.join(', ')}`)
    const file = this.deps.settings.get()
    const themes: LocalThemeInput[] = this.deps.themes ? await this.deps.themes.syncInputs() : []
    const themeTweaks: LocalThemeTweakInput[] = this.deps.themes
      ? await this.deps.themes.syncTweakInputs()
      : []
    const failedThemeIds = this.deps.themes?.failedThemeIds?.() ?? []
    const failedThemes = failedThemeIds.join(', ')
    const loggedBefore = failedThemes === this.loggedFailedThemes
    this.loggedFailedThemes = failedThemes
    if (failedThemeIds.length > 0 && !loggedBefore) {
      this.deps.log?.warn(
        `Skipping deletion check for ${failedThemeIds.length} theme(s) that failed to load: ${failedThemes}`,
      )
    }

    const [commands, roles, hostSnapshot] = await Promise.all([
      readMarkdownDir(this.commandsDir, 'command'),
      readMarkdownDir(this.rolesDir, 'role'),
      this.deps.agentHost
        ? this.deps.agentHost.readSnapshot().catch((error: unknown) => {
            this.deps.log?.warn(
              `Failed to read agent-host sync snapshot, degrading gracefully: ${errorMessage(error)}`,
            )
            return null
          })
        : Promise.resolve(null),
    ])
    const pluginWorkflowIds = await readPluginWorkflowIdsFromState(
      this.workflowsStateFile,
      hostSnapshot?.pluginWorkflowIds,
    )
    const workflows = await readWorkflowsDir(this.workflowsDir, pluginWorkflowIds)

    const sshSnapshot = this.deps.sshVault ? this.deps.sshVault.snapshot() : null
    const sshBookmarks = sshSnapshot ? sshSnapshot.servers : []
    const sshCredentials = sshSnapshot ? sshSnapshot.credentials : []
    const skillRefs = file.marketplace.skills.filter(
      (skill) => skill.source !== 'local' && skill.source !== 'plugin',
    )

    const unavailableScopes: SyncUnavailableScope[] =
      hostSnapshot === null ? [...ALL_HOST_SYNC_SCOPES] : [...hostSnapshot.unavailableScopes]
    if (hostSnapshot === null) {
      if (this.deps.agentHost) {
        this.deps.log?.warn(
          'agent-host sync snapshot unavailable; skipping plugins, custom skills, Bots, Routines, model providers, memory and project metadata in this cycle',
        )
      }
    } else {
      for (const warning of hostSnapshot.warnings) {
        this.deps.log?.warn(warning)
      }
    }

    // 读取 E2EE 凭据库输入（严格故障隔离：钥匙串不可读时标记 unavailableScopes 绝不发删除墓碑）
    let secretsVault: LocalSecretsVaultInput | undefined
    if (
      this.deps.marketKeys ||
      this.deps.sshSecrets ||
      this.deps.ownRelayKeys ||
      this.deps.ownRelayKey ||
      this.deps.cloudflareToken
    ) {
      const vault: LocalSecretsVaultInput = {}
      if (this.deps.marketKeys) {
        if (this.deps.marketKeys.isReadOnly()) {
          unavailableScopes.push('secrets.marketKeys')
        } else {
          const push = this.deps.marketKeys.contentsForHost()
          if (push.providerKeys) vault.providerKeys = push.providerKeys
          if (push.providerKeyAddresses) vault.providerKeyAddresses = push.providerKeyAddresses
          vault.mcpValues = push.values
          vault.mcpOauth = push.oauth
          vault.agentEnv = push.agentEnv
          vault.pluginSecrets = push.pluginSecrets
          if (push.botWebhookSecrets) vault.botWebhookSecrets = push.botWebhookSecrets
          if (push.botChannelSecrets) vault.botChannelSecrets = push.botChannelSecrets
        }
      }
      if (this.deps.sshSecrets) {
        if (this.deps.sshSecrets.isReadOnly()) {
          unavailableScopes.push('secrets.ssh')
        } else {
          try {
            vault.sshSecrets = this.deps.sshSecrets.pushPayload().byId
          } catch {
            unavailableScopes.push('secrets.ssh')
          }
        }
      }
      if (this.deps.ownRelayKeys) {
        try {
          vault.ownRelayKeys = await this.deps.ownRelayKeys.read()
        } catch {
          unavailableScopes.push('secrets.ownRelay')
        }
      } else if (this.deps.ownRelayKey) {
        try {
          vault.ownRelayKey = await this.deps.ownRelayKey.read()
        } catch {
          unavailableScopes.push('secrets.ownRelay')
        }
      }
      if (this.deps.cloudflareToken) {
        try {
          vault.cloudflareToken = await this.deps.cloudflareToken.read()
        } catch {
          unavailableScopes.push('secrets.cloudflare')
        }
      }
      secretsVault = vault
    }

    // 主机/网络/中继偏好输入（无私钥元数据）
    let hostAliases: LocalHostsNetworkInput['hostAliases']
    if (this.deps.hostAliases) {
      try {
        const listed = this.deps.hostAliases.list()
        if (listed === null) {
          unavailableScopes.push('hostsNetwork.hostAliases')
        } else if (listed.length > 0) {
          hostAliases = listed
        }
      } catch {
        unavailableScopes.push('hostsNetwork.hostAliases')
      }
    }
    const hostsNetwork: LocalHostsNetworkInput = {
      sshBookmarks,
      sshCredentials,
      ownRelays: file.remote.ownRelays.map((entry) => ({ ...entry })),
      relayPrefs: {
        relayRegions: file.remote.relayRegions ? [...file.remote.relayRegions] : null,
        relayMode: file.remote.relayMode,
        officialRelay: file.remote.officialRelay,
        communityRelay: file.remote.communityRelay,
        relayOrder: portableRelayOrder(file.remote.relayOrder, file.remote.ownRelays),
        webhookRelayId: file.remote.webhookRelayId,
        allowUserForwards: file.remote.allowUserForwards,
        allowLanForwards: file.remote.allowLanForwards,
        inboxRequireConfirm: file.remote.inbox.requireConfirm,
        inboxMinFreeBytes: file.remote.inbox.minFreeBytes,
      },
      ...(hostAliases ? { hostAliases } : {}),
    }

    const botOwner = await this.resolveHostIdentity()

    return {
      settings: file,
      themes,
      ...(themeTweaks.length > 0 ? { themeTweaks } : {}),
      ...(failedThemeIds.length > 0 ? { failedThemeIds } : {}),
      skills: {
        disabledBuiltinSkills: file.marketplace.disabledBuiltinSkills ?? [],
        refs: skillRefs,
        ...(hostSnapshot ? { custom: hostSnapshot.customSkills } : {}),
      },
      mcp: {
        kettuBuiltin: {
          off: file.mcp.kettu.off,
          disabledGroups: file.mcp.kettu.disabledGroups,
          disabledTools: file.mcp.kettu.disabledTools,
        },
        servers: file.marketplace.mcp,
      },
      workflows,
      commandsRoles: [...commands, ...roles],
      ...(hostSnapshot ? { plugins: hostSnapshot.plugins } : {}),
      optional: {
        sshBookmarks,
        sshCredentials,
        ...(botOwner ? { botOwner } : {}),
        ...(hostSnapshot
          ? {
              botPersonas: hostSnapshot.botPersonas,
              routines: hostSnapshot.routines,
              modelProviders: hostSnapshot.modelProviders,
            }
          : {}),
      },
      ...(hostSnapshot?.memories ? { memories: hostSnapshot.memories } : {}),
      ...(hostSnapshot?.deletedMemories ? { deletedMemories: hostSnapshot.deletedMemories } : {}),
      ...(hostSnapshot?.memoryProjects ? { memoryProjects: hostSnapshot.memoryProjects } : {}),
      ...(hostSnapshot?.memoryProviders ? { memoryProviders: hostSnapshot.memoryProviders } : {}),
      ...(secretsVault ? { secretsVault } : {}),
      hostsNetwork,
      ...(hostSnapshot?.projectMetas ? { tasksBoard: hostSnapshot.projectMetas } : {}),
      ...(unavailableScopes.length > 0 ? { unavailableScopes } : {}),
    }
  }

  async listFileIds(domain: 'commands-roles' | 'workflows'): Promise<string[]> {
    const stems = async (dir: string, extension: RegExp): Promise<string[]> => {
      const names = await readdir(dir).catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return []
        throw error
      })
      return names.filter((name) => extension.test(name)).map((name) => name.replace(extension, ''))
    }
    if (domain === 'commands-roles') {
      const commands = await stems(this.commandsDir, /\.md$/i)
      const roles = await stems(this.rolesDir, /\.md$/i)
      return [...commands.map((id) => `command:${id}`), ...roles.map((id) => `role:${id}`)]
    }
    const host = await this.deps.agentHost?.readSnapshot().catch(() => null)
    return [
      ...(await stems(this.workflowsDir, /\.(?:ya?ml|md)$/i)),
      ...(await readPluginWorkflowIdsFromState(this.workflowsStateFile, host?.pluginWorkflowIds)),
    ]
  }

  async applyRemoteChanges(batch: SyncApplyBatch, restoring = false): Promise<SyncApplyResult> {
    const upsertOutcomes: SyncApplyItemOutcome[] = []
    const deleteOutcomes: SyncApplyItemOutcome[] = []
    const current = this.deps.settings.get()
    const local = current as unknown as Record<string, unknown>
    // A snapshot the user restores also takes the place of an account chosen here.
    const settingsPatch = buildPortableSettingsPatch(
      local,
      restoring ? batch.settings : withoutLocalChoices(local, batch.settings),
    ) as Record<string, unknown>

    let nextMcpServers: MarketServer[] | null = null
    let nextSkillRefs: MarketSkill[] | null = null
    let mcpServersMutated = false
    let skillRefsMutated = false
    let nextDisabledBuiltinSkills: string[] | null = null
    let nextKettuMcp: SettingsPatch['mcp'] | null = null
    let workflowsTouched = false
    const mcpServerUpserts: Array<{
      itemId: string
      item: Extract<PortableMcpItem, { kind: 'server' }>
    }> = []
    const skillRefUpserts: Array<{
      itemId: string
      item: Extract<PortableSkillItem, { kind: 'ref' }>
    }> = []
    const themeUpserts: Array<{
      itemId: string
      item: Exclude<PortableThemeItem, { kind: 'tweak' }>
    }> = []
    const themeTweakUpserts: Array<{
      itemId: string
      item: Extract<PortableThemeItem, { kind: 'tweak' }>
    }> = []
    const themeDeletes: Array<{ itemId: string; themeId: string }> = []
    const themeTweakDeletes: Array<{ itemId: string; themeId: string }> = []
    const workflowDeletes: string[] = []
    const hostAliasUpserts: Array<{
      hostId: string
      displayName?: string | null
      relayRoute?: HostRelayRoute
    }> = []
    const hostAliasDeletes: Array<{ itemId: string; hostId: string }> = []
    const hasWorkflowBatchOps =
      batch.upserts.some((u) => u.domain === 'workflows') ||
      batch.deletes.some((d) => d.domain === 'workflows')
    const pluginWorkflowIds = hasWorkflowBatchOps
      ? await readPluginWorkflowIdsFromState(this.workflowsStateFile)
      : new Set<string>()

    const customSkillUpserts: HostSyncCustomSkillItem[] = []
    const customSkillUpsertIds: string[] = []
    const customSkillDeletes: string[] = []
    const customSkillDeleteIds: string[] = []
    const pluginUpserts: HostSyncPluginItem[] = []
    const pluginUpsertIds: string[] = []
    const pluginDeletes: string[] = []
    const pluginDeleteIds: string[] = []
    const botPersonaUpserts: HostSyncBotPersonaItem[] = []
    const botPersonaUpsertIds: string[] = []
    const relocatedBotUpsertIndices = new Set<number>()
    const botPersonaDeletes: string[] = []
    const botPersonaDeleteIds: string[] = []
    const hasIncomingBotPersona = batch.upserts.some(
      (u) => u.domain === 'optional' && isRecord(u.value) && u.value.kind === 'bot_persona',
    )
    const hasIncomingBotDelete = batch.deletes.some(
      (d) =>
        d.domain === 'optional' &&
        (decodeSyncItemId(d.itemId) ?? d.itemId).startsWith('bot-persona:'),
    )
    const selfIdentity = hasIncomingBotPersona ? await this.resolveHostIdentity() : null
    const backupOnly = hasIncomingBotPersona ? this.isBackupOnly() : false
    let localBotMap: Map<string, HostSyncBotPersonaSnapshot> | null = null
    if ((hasIncomingBotPersona || hasIncomingBotDelete) && this.deps.agentHost) {
      const snap = await this.deps.agentHost.readSnapshot().catch(() => null)
      if (snap && !snap.unavailableScopes.includes('optional.botPersonas')) {
        localBotMap = new Map(snap.botPersonas.map((entry) => [entry.bot.id, entry]))
      }
    }
    const routineUpserts: HostSyncRoutineItem[] = []
    const routineUpsertIds: string[] = []
    const routineDeletes: string[] = []
    const routineDeleteIds: string[] = []
    const modelProviderUpserts: HostSyncModelProviderItem[] = []
    const modelProviderUpsertIds: string[] = []
    const modelProviderDeletes: string[] = []
    const modelProviderDeleteIds: string[] = []
    const memoryUpserts: HostSyncMemoryEntry[] = []
    const memoryUpsertIds: string[] = []
    const memoryDeletes: Array<{
      layer: 'global' | 'project' | 'bot'
      id: string
      projectKey?: string | null
      botId?: string | null
    }> = []
    const memoryDeleteIds: string[] = []
    const projectMetaUpserts: HostSyncProjectMetaItem[] = []
    const projectMetaUpsertIds: string[] = []
    const sshCredentialUpserts: Array<{
      domain: 'optional' | 'hosts-network'
      itemId: string
      item: PortableSshCredentialItem
    }> = []
    const sshBookmarkUpserts: Array<{
      domain: 'optional' | 'hosts-network'
      itemId: string
      item: PortableSshBookmarkItem
      replaces?: boolean
    }> = []
    const sshCredentialDeletes: Array<{
      domain: 'optional' | 'hosts-network'
      itemId: string
      id: string
    }> = []
    const sshBookmarkDeletes: Array<{
      domain: 'optional' | 'hosts-network'
      itemId: string
      id: string
    }> = []
    const marketSecretsPatch: {
      providerKeys: Record<string, string | null>
      providerKeyAddresses: Record<string, string[]>
      mcpValues: Record<string, Record<string, string> | null>
      mcpOauth: Record<string, string | null>
      agentEnv: Record<string, Record<string, string> | null>
      pluginSecrets: Record<string, Record<string, string> | null>
      botWebhookSecrets: Record<string, string | null>
      botChannelSecrets: Record<string, Record<string, string> | null>
    } = {
      providerKeys: {},
      providerKeyAddresses: {},
      mcpValues: {},
      mcpOauth: {},
      agentEnv: {},
      pluginSecrets: {},
      botWebhookSecrets: {},
      botChannelSecrets: {},
    }
    let hasMarketSecretsChange = false
    const marketSecretsUpsertIds: string[] = []
    const marketSecretsDeleteIds: string[] = []
    const sshSecretsUpserts: Array<{
      itemId: string
      id: string
      secret: import('@shared/ssh-vault').SshCredentialSecret
    }> = []
    const sshSecretsDeletes: Array<{ itemId: string; id: string }> = []
    const ownRelayUpserts: Array<{ itemId: string; item: PortableOwnRelayItem }> = []
    const ownRelayDeletes: Array<{ itemId: string; relayId: string }> = []
    let incomingRelayOrder: string[] | undefined = undefined
    let legacySingleOwnRelay: { url: string; pin: string | null } | undefined = undefined
    let legacySingleOwnRelayEnabled: boolean | undefined = undefined
    let legacyOwnRelays: OwnRelayConfig[] | undefined = undefined
    let nextOwnRelayKey: string | null | undefined = undefined
    const legacyOwnRelayKeyUpsertIds: string[] = []
    const legacyOwnRelayKeyDeleteIds: string[] = []
    const ownRelayKeyUpserts = new Map<string, { key: string; itemIds: string[] }>()
    const ownRelayKeyDeletes = new Map<string, string[]>()
    const addOwnRelayKeyDelete = (relayId: string, rawItemId: string): void => {
      const prev = ownRelayKeyDeletes.get(relayId)
      if (prev) prev.push(rawItemId)
      else ownRelayKeyDeletes.set(relayId, [rawItemId])
    }
    let nextCloudflareToken: string | null | undefined = undefined
    const cloudflareTokenUpsertIds: string[] = []
    const cloudflareTokenDeleteIds: string[] = []

    const ensureMcpServers = (): MarketServer[] => {
      if (!nextMcpServers) nextMcpServers = structuredClone(current.marketplace.mcp)
      return nextMcpServers
    }
    const ensureSkillRefs = (): MarketSkill[] => {
      if (!nextSkillRefs) nextSkillRefs = structuredClone(current.marketplace.skills)
      return nextSkillRefs
    }

    for (const upsert of batch.upserts) {
      if (upsert.domain === 'themes') {
        const themeItem = upsert.value as PortableThemeItem
        if (themeItem && themeItem.kind === 'tweak' && THEME_ID.test(themeItem.themeId)) {
          themeTweakUpserts.push({ itemId: upsert.itemId, item: themeItem })
        } else if (themeItem && themeItem.kind !== 'tweak' && THEME_ID.test(themeItem.id)) {
          themeUpserts.push({ itemId: upsert.itemId, item: themeItem })
        } else {
          upsertOutcomes.push({
            domain: 'themes',
            itemId: upsert.itemId,
            status: 'failed',
            reason: 'invalid_payload',
          })
        }
        continue
      }

      if (upsert.domain === 'commands-roles') {
        const item = upsert.value as PortableCommandRoleItem
        const targetDir = item.kind === 'role' ? this.rolesDir : this.commandsDir
        await mkdir(targetDir, { recursive: true })
        await writeFileAtomic(
          join(targetDir, `${sanitizeFileStem(item.name)}.md`),
          item.content,
          FILE_MODE,
        )
        continue
      }

      if (upsert.domain === 'workflows') {
        const wf = upsert.value as PortableWorkflowItem
        const stem = sanitizeFileStem(wf.id || wf.name)
        if (pluginWorkflowIds.has(stem) || pluginWorkflowIds.has(stem.toLowerCase())) {
          this.deps.log?.warn(
            `Skipped synced workflow "${stem}" because it is owned by an installed plugin`,
          )
          upsertOutcomes.push({
            domain: 'workflows',
            itemId: upsert.itemId,
            status: 'deferred',
            reason: 'owned_by_plugin',
          })
          continue
        }
        await mkdir(this.workflowsDir, { recursive: true })
        await writeFileAtomic(join(this.workflowsDir, `${stem}.yaml`), wf.content, FILE_MODE)
        // 清理历史上可能残留的 .yml/.md 同名文件，避免 WorkflowLibrary 与同步读取出现双份冲突
        await Promise.all([
          rm(join(this.workflowsDir, `${stem}.yml`), { force: true }).catch(() => {}),
          rm(join(this.workflowsDir, `${stem}.md`), { force: true }).catch(() => {}),
        ])
        workflowsTouched = true
        continue
      }

      if (upsert.domain === 'mcp') {
        const mcpItem = upsert.value as PortableMcpItem
        if (mcpItem.kind === 'kettu_builtin') {
          nextKettuMcp = {
            kettu: {
              off: withLocalAgentIds(mcpItem.off, current.mcp.kettu.off),
              disabledGroups: [...mcpItem.disabledGroups],
              disabledTools: [...mcpItem.disabledTools],
            },
          }
        } else if (mcpItem.kind === 'server') {
          mcpServerUpserts.push({ itemId: upsert.itemId, item: mcpItem })
        }
        continue
      }

      if (upsert.domain === 'skills') {
        const skillItem = upsert.value as PortableSkillItem
        if (skillItem.kind === 'builtin_disabled') {
          nextDisabledBuiltinSkills = [...skillItem.disabledBuiltinSkills]
        } else if (skillItem.kind === 'ref') {
          skillRefUpserts.push({ itemId: upsert.itemId, item: skillItem })
        } else if (skillItem.kind === 'custom') {
          customSkillUpserts.push({
            kind: 'custom',
            id: skillItem.id,
            name: skillItem.name,
            description: skillItem.description,
            agents: skillItem.agents === 'all' ? 'all' : [...skillItem.agents],
            on: Boolean(skillItem.on),
            files: skillItem.files.map((file) => ({
              relativePath: file.relativePath,
              content: file.content,
            })),
          })
          customSkillUpsertIds.push(upsert.itemId)
        }
        continue
      }

      if (upsert.domain === 'plugins') {
        const pluginItem = upsert.value as PortablePluginItem
        if (pluginItem && pluginItem.source) {
          pluginUpserts.push(toHostPluginItem(pluginItem))
          pluginUpsertIds.push(upsert.itemId)
        } else {
          upsertOutcomes.push({
            domain: 'plugins',
            itemId: upsert.itemId,
            status: 'failed',
            reason: 'invalid_payload',
          })
        }
        continue
      }

      if (upsert.domain === 'optional') {
        const opt = upsert.value as PortableOptionalItem
        if (opt.kind === 'ssh_credential') {
          sshCredentialUpserts.push({ domain: 'optional', itemId: upsert.itemId, item: opt })
        } else if (opt.kind === 'ssh_bookmark') {
          sshBookmarkUpserts.push({ ...upsert, domain: 'optional', item: opt })
        } else if (opt.kind === 'bot_persona') {
          const item = structuredClone(opt) as HostSyncBotPersonaItem
          const localMatch = localBotMap?.get(item.id)
          if (item.forceInstantiate) {
            botPersonaUpserts.push(item)
            botPersonaUpsertIds.push(upsert.itemId)
          } else if (item.syncMode === 'replica') {
            if (backupOnly && !localMatch) {
              upsertOutcomes.push({
                domain: 'optional',
                itemId: upsert.itemId,
                status: 'deferred',
                reason: 'backup_only',
              })
            } else {
              botPersonaUpserts.push(item)
              botPersonaUpsertIds.push(upsert.itemId)
            }
          } else if (isBotPersonaOwnedBySelf(opt, selfIdentity)) {
            botPersonaUpserts.push(item)
            botPersonaUpsertIds.push(upsert.itemId)
          } else if (!localMatch) {
            // Single-host Bot owned by another computer: keep encrypted backup without cloning locally.
            upsertOutcomes.push({
              domain: 'optional',
              itemId: upsert.itemId,
              status: 'deferred',
              reason: 'single_host_remote_owner',
            })
          } else {
            const remoteClaimedAt =
              typeof item.homeClaimedAt === 'number' && Number.isFinite(item.homeClaimedAt)
                ? item.homeClaimedAt
                : 0
            const localClaimedAt = localMatch.bot.homeClaimedAt ?? 0
            const takenOverByRemote = remoteClaimedAt > localClaimedAt
            const legacyBlankClone = isBlankBotClone(localMatch.bot)
            if (takenOverByRemote || legacyBlankClone) {
              relocatedBotUpsertIndices.add(botPersonaUpserts.length)
              botPersonaUpserts.push({
                ...item,
                relocatedTo: {
                  hostId: item.homeHostId ?? null,
                  hostName: item.homeHostName ?? null,
                  at: remoteClaimedAt || Date.now(),
                },
              })
              botPersonaUpsertIds.push(upsert.itemId)
            } else {
              upsertOutcomes.push({
                domain: 'optional',
                itemId: upsert.itemId,
                status: 'deferred',
                reason: 'single_host_remote_owner',
              })
            }
          }
        } else if (opt.kind === 'routine') {
          // 无论上游载荷如何，适配器写入前再次兜底：本机新建恒为暂停态（不自动激活）。
          routineUpserts.push({ ...structuredClone(opt), enabled: false })
          routineUpsertIds.push(upsert.itemId)
        } else if (opt.kind === 'model_provider') {
          modelProviderUpserts.push({ ...structuredClone(opt), replaces: upsert.replaces === true })
          modelProviderUpsertIds.push(upsert.itemId)
        }
        continue
      }

      if (upsert.domain === 'memory') {
        const mem = upsert.value as PortableMemoryItem
        if (mem && mem.kind === 'memory') {
          memoryUpserts.push(structuredClone(mem))
          memoryUpsertIds.push(upsert.itemId)
        } else {
          upsertOutcomes.push({
            domain: 'memory',
            itemId: upsert.itemId,
            status: 'failed',
            reason: 'invalid_payload',
          })
        }
        continue
      }

      if (upsert.domain === 'secrets') {
        const sec = upsert.value as PortableSecretItem
        if (!sec || typeof sec !== 'object') {
          upsertOutcomes.push({
            domain: 'secrets',
            itemId: upsert.itemId,
            status: 'failed',
            reason: 'invalid_payload',
          })
          continue
        }
        if (sec.kind === 'provider_key') {
          marketSecretsPatch.providerKeys[sec.providerId] = sec.apiKey
          if (Array.isArray(sec.addresses)) {
            marketSecretsPatch.providerKeyAddresses[sec.providerId] = sec.addresses
          }
          marketSecretsUpsertIds.push(upsert.itemId)
          hasMarketSecretsChange = true
        } else if (sec.kind === 'mcp_values') {
          marketSecretsPatch.mcpValues[sec.serverId] = { ...sec.values }
          marketSecretsUpsertIds.push(upsert.itemId)
          hasMarketSecretsChange = true
        } else if (sec.kind === 'mcp_oauth') {
          marketSecretsPatch.mcpOauth[sec.serverId] = sec.state
          marketSecretsUpsertIds.push(upsert.itemId)
          hasMarketSecretsChange = true
        } else if (sec.kind === 'agent_env') {
          if (!isPortableAgent(sec.agentId)) continue
          marketSecretsPatch.agentEnv[sec.agentId] = { ...sec.env }
          marketSecretsUpsertIds.push(upsert.itemId)
          hasMarketSecretsChange = true
        } else if (sec.kind === 'plugin_secret') {
          marketSecretsPatch.pluginSecrets[sec.pluginId] = { ...sec.values }
          marketSecretsUpsertIds.push(upsert.itemId)
          hasMarketSecretsChange = true
        } else if (sec.kind === 'bot_webhook_secret') {
          marketSecretsPatch.botWebhookSecrets[sec.entryId] = sec.secret
          marketSecretsUpsertIds.push(upsert.itemId)
          hasMarketSecretsChange = true
        } else if (sec.kind === 'bot_channel_secret') {
          marketSecretsPatch.botChannelSecrets[sec.connectionId] = { ...sec.values }
          marketSecretsUpsertIds.push(upsert.itemId)
          hasMarketSecretsChange = true
        } else if (sec.kind === 'ssh_secret') {
          sshSecretsUpserts.push({
            itemId: upsert.itemId,
            id: sec.credentialId,
            secret: { ...sec.secret },
          })
        } else if (sec.kind === 'own_relay_key') {
          const itemId = decodeSyncItemId(upsert.itemId) ?? upsert.itemId
          const relayId =
            sec.relayId ??
            (itemId.startsWith('service:own-relay-key:')
              ? itemId.slice('service:own-relay-key:'.length)
              : 'default')
          if (relayId) {
            const prev = ownRelayKeyUpserts.get(relayId)
            ownRelayKeyUpserts.set(relayId, {
              key: sec.accessKey,
              itemIds: prev ? [...prev.itemIds, upsert.itemId] : [upsert.itemId],
            })
            ownRelayKeyDeletes.delete(relayId)
            if (relayId === 'default' || !sec.relayId) {
              nextOwnRelayKey = sec.accessKey
              legacyOwnRelayKeyUpsertIds.push(upsert.itemId)
            }
          } else {
            upsertOutcomes.push({
              domain: 'secrets',
              itemId: upsert.itemId,
              status: 'failed',
              reason: 'invalid_payload',
            })
          }
        } else if (sec.kind === 'cloudflare_token') {
          nextCloudflareToken = sec.apiToken
          cloudflareTokenUpsertIds.push(upsert.itemId)
        } else {
          upsertOutcomes.push({
            domain: 'secrets',
            itemId: upsert.itemId,
            status: 'failed',
            reason: 'invalid_payload',
          })
        }
        continue
      }

      if (upsert.domain === 'hosts-network') {
        const item = upsert.value as PortableHostsNetworkItem
        if (item.kind === 'ssh_credential') {
          sshCredentialUpserts.push({ domain: 'hosts-network', itemId: upsert.itemId, item })
        } else if (item.kind === 'ssh_bookmark') {
          sshBookmarkUpserts.push({ ...upsert, domain: 'hosts-network', item })
        } else if (item.kind === 'own_relay') {
          ownRelayUpserts.push({ itemId: upsert.itemId, item })
        } else if (item.kind === 'relay_prefs') {
          const remotePatch: Record<string, unknown> = isRecord(settingsPatch.remote)
            ? { ...settingsPatch.remote }
            : {}
          if (Array.isArray(item.relayRegions) || item.relayRegions === null) {
            remotePatch.relayRegions = item.relayRegions ? [...item.relayRegions] : null
          }
          if (Array.isArray(item.ownRelays)) {
            legacyOwnRelays = item.ownRelays.map((entry) => ({ ...entry }))
          }
          if (isRelayRoutingMode(item.relayMode)) {
            remotePatch.relayMode = item.relayMode
          }
          if (typeof item.officialRelay === 'boolean') {
            remotePatch.officialRelay = item.officialRelay
          }
          if (typeof item.communityRelay === 'boolean') {
            remotePatch.communityRelay = item.communityRelay
          }
          if (Array.isArray(item.relayOrder)) {
            incomingRelayOrder = item.relayOrder.filter(
              (slot): slot is string => typeof slot === 'string',
            )
          }
          if (item.webhookRelayId === null || typeof item.webhookRelayId === 'string') {
            remotePatch.webhookRelayId = item.webhookRelayId
          }
          if (
            legacyOwnRelays === undefined &&
            typeof item.ownRelayUrl === 'string' &&
            item.ownRelayUrl.trim().length > 0
          ) {
            legacySingleOwnRelay = {
              url: item.ownRelayUrl.trim(),
              pin: typeof item.ownRelayPin === 'string' ? item.ownRelayPin : null,
            }
            if (typeof item.ownRelayEnabled === 'boolean') {
              legacySingleOwnRelayEnabled = item.ownRelayEnabled
            }
          }
          if (typeof item.allowUserForwards === 'boolean') {
            remotePatch.allowUserForwards = item.allowUserForwards
          }
          if (typeof item.allowLanForwards === 'boolean') {
            remotePatch.allowLanForwards = item.allowLanForwards
          }
          if (
            typeof item.inboxRequireConfirm === 'boolean' ||
            typeof item.inboxMinFreeBytes === 'number'
          ) {
            remotePatch.inbox = {
              ...(typeof item.inboxRequireConfirm === 'boolean'
                ? { requireConfirm: item.inboxRequireConfirm }
                : {}),
              ...(typeof item.inboxMinFreeBytes === 'number'
                ? { minFreeBytes: item.inboxMinFreeBytes }
                : {}),
            }
          }
          if (Object.keys(remotePatch).length > 0) settingsPatch.remote = remotePatch
        } else if (item.kind === 'host_alias' && item.hostId) {
          hostAliasUpserts.push({
            hostId: item.hostId,
            ...(item.displayName !== undefined ? { displayName: item.displayName } : {}),
            ...(item.relayRoute !== undefined ? { relayRoute: item.relayRoute } : {}),
          })
        }
        continue
      }

      if (upsert.domain === 'tasks-board') {
        const meta = upsert.value as PortableTasksBoardItem
        if (meta && meta.kind === 'project_meta') {
          projectMetaUpserts.push(structuredClone(meta))
          projectMetaUpsertIds.push(upsert.itemId)
        } else {
          upsertOutcomes.push({
            domain: 'tasks-board',
            itemId: upsert.itemId,
            status: 'failed',
            reason: 'invalid_payload',
          })
        }
        continue
      }

      if (upsert.domain === 'client-prefs') {
        const prefs = upsert.value as PortableClientPrefsItem
        if (prefs && prefs.kind === 'client_prefs' && isRecord(prefs.fields)) {
          const merged = buildPortableSettingsPatch(
            local,
            restoring ? prefs.fields : withoutLocalChoices(local, prefs.fields),
          ) as Record<string, unknown>
          mergeMissingSettingsPatch(settingsPatch, merged)
        }
      }
    }

    for (const del of batch.deletes) {
      const itemId = decodeSyncItemId(del.itemId) ?? del.itemId
      if (del.domain === 'themes') {
        if (itemId.startsWith(THEME_TWEAK_SYNC_PREFIX)) {
          const themeId = itemId.slice(THEME_TWEAK_SYNC_PREFIX.length)
          if (THEME_ID.test(themeId)) themeTweakDeletes.push({ itemId: del.itemId, themeId })
        } else if (THEME_ID.test(itemId)) {
          themeDeletes.push({ itemId: del.itemId, themeId: itemId })
        }
      } else if (del.domain === 'commands-roles') {
        const [kind, ...rest] = itemId.split(':')
        const stem = sanitizeFileStem(rest.join(':') || itemId)
        const dir = kind === 'role' ? this.rolesDir : this.commandsDir
        try {
          await rm(join(dir, `${stem}.md`), { force: true })
          deleteOutcomes.push({ domain: 'commands-roles', itemId: del.itemId, status: 'applied' })
        } catch (error: unknown) {
          const reason = errorMessage(error)
          this.deps.log?.warn(
            `Failed to remove synced ${kind === 'role' ? 'role' : 'command'} "${stem}": ${reason}`,
          )
          deleteOutcomes.push({
            domain: 'commands-roles',
            itemId: del.itemId,
            status: 'failed',
            reason,
          })
        }
      } else if (del.domain === 'workflows') {
        const stem = sanitizeFileStem(itemId)
        if (pluginWorkflowIds.has(stem) || pluginWorkflowIds.has(stem.toLowerCase())) continue
        const results = await Promise.allSettled([
          rm(join(this.workflowsDir, `${stem}.yaml`), { force: true }),
          rm(join(this.workflowsDir, `${stem}.yml`), { force: true }),
          rm(join(this.workflowsDir, `${stem}.md`), { force: true }),
        ])
        const rejected = results.find(
          (res): res is PromiseRejectedResult => res.status === 'rejected',
        )
        if (rejected) {
          const reason = errorMessage(rejected.reason)
          this.deps.log?.warn(`Failed to remove synced workflow "${stem}": ${reason}`)
          deleteOutcomes.push({
            domain: 'workflows',
            itemId: del.itemId,
            status: 'failed',
            reason,
          })
        } else {
          deleteOutcomes.push({ domain: 'workflows', itemId: del.itemId, status: 'applied' })
          workflowDeletes.push(stem)
          workflowsTouched = true
        }
      } else if (del.domain === 'mcp') {
        if (itemId === '_kettu-builtin' || itemId === 'kettu-builtin') continue
        const serverId = itemId.startsWith('server:') ? itemId.slice('server:'.length) : itemId
        const list = ensureMcpServers()
        // 绝不误删随插件自动注册的 MCP 服务器
        const filtered = list.filter((s) => !(s.id === serverId && s.source !== 'plugin'))
        if (filtered.length !== list.length) {
          nextMcpServers = filtered
          mcpServersMutated = true
        }
      } else if (del.domain === 'skills') {
        if (itemId === '_builtin-disabled' || itemId === 'builtin-disabled') continue
        if (itemId.startsWith('custom:')) {
          const rawId = itemId.slice('custom:'.length)
          const normalizedId = normalizeLocalCustomSkillId(rawId)
          customSkillDeletes.push(normalizedId)
          customSkillDeleteIds.push(del.itemId)
          const list = ensureSkillRefs()
          const filtered = list.filter(
            (s) => !(s.source === 'local' && (s.id === rawId || s.id === normalizedId)),
          )
          if (filtered.length !== list.length) {
            nextSkillRefs = filtered
            skillRefsMutated = true
          }
        } else {
          const refId = itemId.startsWith('ref:') ? itemId.slice('ref:'.length) : itemId
          const list = ensureSkillRefs()
          // 绝不误删插件自带或本地托管自建 Skill
          const filtered = list.filter(
            (s) => !(s.id === refId && s.source !== 'plugin' && s.source !== 'local'),
          )
          if (filtered.length !== list.length) {
            nextSkillRefs = filtered
            skillRefsMutated = true
          }
        }
      } else if (del.domain === 'plugins') {
        pluginDeletes.push(itemId)
        pluginDeleteIds.push(del.itemId)
      } else if (del.domain === 'optional') {
        if (itemId.startsWith('bot-persona:')) {
          const botId = itemId.slice('bot-persona:'.length)
          const localMatch = localBotMap?.get(botId)
          if (
            localMatch &&
            botSyncMode(localMatch.bot) === 'single_host' &&
            !localMatch.bot.relocatedTo
          ) {
            this.deps.log?.warn(
              `Skipped remote sync deletion for active single-host Bot "${botId}" owned by this host`,
            )
            deleteOutcomes.push({
              domain: 'optional',
              itemId: del.itemId,
              status: 'deferred',
              reason: 'single_host_local_owner',
            })
            continue
          }
          botPersonaDeletes.push(botId)
          botPersonaDeleteIds.push(del.itemId)
        } else if (itemId.startsWith('routine:')) {
          routineDeletes.push(itemId.slice('routine:'.length))
          routineDeleteIds.push(del.itemId)
        } else if (itemId.startsWith('model-provider:')) {
          modelProviderDeletes.push(itemId.slice('model-provider:'.length))
          modelProviderDeleteIds.push(del.itemId)
        } else if (itemId.startsWith('ssh-bookmark:')) {
          sshBookmarkDeletes.push({
            domain: 'optional',
            itemId: del.itemId,
            id: itemId.slice('ssh-bookmark:'.length),
          })
        } else if (itemId.startsWith('ssh-credential:')) {
          sshCredentialDeletes.push({
            domain: 'optional',
            itemId: del.itemId,
            id: itemId.slice('ssh-credential:'.length),
          })
        }
      } else if (del.domain === 'memory') {
        if (itemId.startsWith('global:')) {
          memoryDeletes.push({ layer: 'global', id: itemId.slice('global:'.length) })
          memoryDeleteIds.push(del.itemId)
        } else if (itemId.startsWith('project:')) {
          const rest = itemId.slice('project:'.length)
          const colon = rest.indexOf(':')
          if (colon > 0) {
            memoryDeletes.push({
              layer: 'project',
              projectKey: rest.slice(0, colon),
              id: rest.slice(colon + 1),
            })
            memoryDeleteIds.push(del.itemId)
          }
        } else if (itemId.startsWith('bot:')) {
          const rest = itemId.slice('bot:'.length)
          const colon = rest.indexOf(':')
          if (colon > 0) {
            memoryDeletes.push({
              layer: 'bot',
              botId: rest.slice(0, colon),
              id: rest.slice(colon + 1),
            })
            memoryDeleteIds.push(del.itemId)
          }
        }
      } else if (del.domain === 'secrets') {
        if (itemId.startsWith('provider-key:')) {
          marketSecretsPatch.providerKeys[itemId.slice('provider-key:'.length)] = null
          marketSecretsDeleteIds.push(del.itemId)
          hasMarketSecretsChange = true
        } else if (itemId.startsWith('mcp-values:')) {
          marketSecretsPatch.mcpValues[itemId.slice('mcp-values:'.length)] = null
          marketSecretsDeleteIds.push(del.itemId)
          hasMarketSecretsChange = true
        } else if (itemId.startsWith('mcp-oauth:')) {
          marketSecretsPatch.mcpOauth[itemId.slice('mcp-oauth:'.length)] = null
          marketSecretsDeleteIds.push(del.itemId)
          hasMarketSecretsChange = true
        } else if (itemId.startsWith('agent-env:')) {
          if (isAddedAgentEnv(itemId)) continue
          marketSecretsPatch.agentEnv[itemId.slice('agent-env:'.length)] = null
          marketSecretsDeleteIds.push(del.itemId)
          hasMarketSecretsChange = true
        } else if (itemId.startsWith('plugin-secret:')) {
          marketSecretsPatch.pluginSecrets[itemId.slice('plugin-secret:'.length)] = null
          marketSecretsDeleteIds.push(del.itemId)
          hasMarketSecretsChange = true
        } else if (itemId.startsWith('bot-webhook-secret:')) {
          marketSecretsPatch.botWebhookSecrets[itemId.slice('bot-webhook-secret:'.length)] = null
          marketSecretsDeleteIds.push(del.itemId)
          hasMarketSecretsChange = true
        } else if (itemId.startsWith('bot-channel-secret:')) {
          marketSecretsPatch.botChannelSecrets[itemId.slice('bot-channel-secret:'.length)] = null
          marketSecretsDeleteIds.push(del.itemId)
          hasMarketSecretsChange = true
        } else if (itemId.startsWith('ssh-secret:')) {
          sshSecretsDeletes.push({
            itemId: del.itemId,
            id: itemId.slice('ssh-secret:'.length),
          })
        } else if (itemId === 'service:own-relay-key') {
          nextOwnRelayKey = null
          legacyOwnRelayKeyUpsertIds.length = 0
          legacyOwnRelayKeyDeleteIds.push(del.itemId)
          addOwnRelayKeyDelete('default', del.itemId)
          ownRelayKeyUpserts.delete('default')
        } else if (itemId.startsWith('service:own-relay-key:')) {
          const relayId = itemId.slice('service:own-relay-key:'.length)
          if (relayId) {
            addOwnRelayKeyDelete(relayId, del.itemId)
            ownRelayKeyUpserts.delete(relayId)
            if (relayId === 'default') {
              nextOwnRelayKey = null
              legacyOwnRelayKeyUpsertIds.length = 0
              legacyOwnRelayKeyDeleteIds.push(del.itemId)
            }
          }
        } else if (itemId === 'service:cloudflare-token') {
          nextCloudflareToken = null
          cloudflareTokenUpsertIds.length = 0
          cloudflareTokenDeleteIds.push(del.itemId)
        }
      } else if (del.domain === 'hosts-network') {
        if (itemId.startsWith('ssh-bookmark:')) {
          sshBookmarkDeletes.push({
            domain: 'hosts-network',
            itemId: del.itemId,
            id: itemId.slice('ssh-bookmark:'.length),
          })
        } else if (itemId.startsWith('ssh-credential:')) {
          sshCredentialDeletes.push({
            domain: 'hosts-network',
            itemId: del.itemId,
            id: itemId.slice('ssh-credential:'.length),
          })
        } else if (itemId.startsWith('own-relay:')) {
          const relayId = itemId.slice('own-relay:'.length)
          if (relayId) ownRelayDeletes.push({ itemId: del.itemId, relayId })
        } else if (itemId.startsWith('host-alias:')) {
          const hostId = itemId.slice('host-alias:'.length)
          if (hostId) hostAliasDeletes.push({ itemId: del.itemId, hostId })
        }
      }
    }

    // Apply MCP server and skill ref upserts after deletes so replacements in the same batch
    // succeed immediately, and report name_conflict explicitly so skipped items stay pendingApply.
    for (const { itemId, item: mcpItem } of mcpServerUpserts) {
      const list = ensureMcpServers()
      const existing = list.find((item) => item.id === mcpItem.id)
      const nextEntry: MarketServer = {
        id: mcpItem.id,
        name: mcpItem.name,
        title: mcpItem.title,
        source: mcpItem.source,
        version: mcpItem.version,
        spec: structuredClone(mcpItem.spec),
        agents: mcpItem.agents === 'all' ? 'all' : [...mcpItem.agents],
        on: mcpItem.on,
        ...(mcpItem.run !== undefined ? { run: structuredClone(mcpItem.run) } : {}),
        ...(mcpItem.toolsOff !== undefined ? { toolsOff: [...mcpItem.toolsOff] } : {}),
        ...(existing?.projects !== undefined
          ? { projects: structuredClone(existing.projects) }
          : {}),
        ...(existing?.importedFrom !== undefined
          ? { importedFrom: structuredClone(existing.importedFrom) }
          : {}),
        ...(existing?.importedWith !== undefined
          ? { importedWith: structuredClone(existing.importedWith) }
          : {}),
        ...(mcpItem.terminal !== undefined ? { terminal: mcpItem.terminal } : {}),
      }
      if (upsertMarketEntryById(list, nextEntry, 'mcp', this.deps.log)) {
        mcpServersMutated = true
      } else {
        upsertOutcomes.push({
          domain: 'mcp',
          itemId,
          status: 'failed',
          reason: 'name_conflict',
        })
      }
    }

    for (const { itemId, item: skillItem } of skillRefUpserts) {
      const list = ensureSkillRefs()
      const nextEntry: MarketSkill = {
        id: skillItem.id,
        name: skillItem.name,
        ...localDisplayName(list, skillItem.id, skillItem.name),
        description: skillItem.description,
        source: skillItem.source,
        origin: skillItem.origin,
        version: skillItem.version,
        agents: skillItem.agents === 'all' ? 'all' : [...skillItem.agents],
        on: skillItem.on,
      }
      if (upsertMarketEntryById(list, nextEntry, 'skill', this.deps.log)) {
        skillRefsMutated = true
      } else {
        upsertOutcomes.push({
          domain: 'skills',
          itemId,
          status: 'failed',
          reason: 'name_conflict',
        })
      }
    }

    // 阶段 1：先经 agent-host 将自建纯文本 Skill 原子落盘，再把指向本机托管目录的元数据写入设置，
    // 确保 host:settings 推送到达时磁盘目录已就绪，且不产生悬空路径。
    let customSkillsTouched = false
    if (customSkillUpserts.length > 0) {
      if (!this.deps.agentHost) {
        this.deps.log?.warn(
          `Skipped ${customSkillUpserts.length} synced custom skill(s) because agent-host bridge is unavailable`,
        )
        for (const itemId of customSkillUpsertIds) {
          upsertOutcomes.push({
            domain: 'skills',
            itemId,
            status: 'failed',
            reason: 'agent_host_unavailable',
          })
        }
      } else {
        // Filter out name-conflicting custom skills before writing files on agent-host so no
        // orphaned managed folders are left behind and pendingApply blocks false DELETE tombstones.
        const currentSkills = nextSkillRefs ?? current.marketplace.skills
        const pendingCustomSkillUpserts: HostSyncCustomSkillItem[] = []
        const pendingCustomSkillUpsertIds: string[] = []
        const pendingCustomSkillNames = new Map<string, string>()
        for (let i = 0; i < customSkillUpserts.length; i++) {
          const skill = customSkillUpserts[i]!
          const itemId = customSkillUpsertIds[i]!
          const localId = normalizeLocalCustomSkillId(skill.id)
          const existingConflict = currentSkills.find(
            (item) => item.id !== localId && item.id !== skill.id && item.name === skill.name,
          )
          const batchConflictId = pendingCustomSkillNames.get(skill.name)
          const conflictId =
            existingConflict?.id ??
            (batchConflictId && batchConflictId !== localId ? batchConflictId : null)
          if (conflictId) {
            this.deps.log?.warn(
              `Skipped synced skill "${localId}" because name "${skill.name}" conflicts with local "${conflictId}"`,
            )
            upsertOutcomes.push({
              domain: 'skills',
              itemId,
              status: 'failed',
              reason: 'name_conflict',
            })
            continue
          }
          pendingCustomSkillNames.set(skill.name, localId)
          pendingCustomSkillUpserts.push(skill)
          pendingCustomSkillUpsertIds.push(itemId)
        }
        if (pendingCustomSkillUpserts.length > 0) {
          const stage1 = await this.deps.agentHost
            .applyChanges({ customSkillUpserts: pendingCustomSkillUpserts })
            .catch((error: unknown) => {
              this.deps.log?.warn(`Failed to write synced custom skills: ${errorMessage(error)}`)
              return null
            })
          if (!stage1) {
            this.deps.log?.warn(
              'agent-host unavailable while writing custom skills; skipped metadata update',
            )
            for (const itemId of pendingCustomSkillUpsertIds) {
              upsertOutcomes.push({
                domain: 'skills',
                itemId,
                status: 'failed',
                reason: 'agent_host_unavailable',
              })
            }
          } else {
            for (const warning of stage1.warnings) this.deps.log?.warn(warning)
            const stage1Outcomes = stage1.outcomes?.customSkillUpserts
            const outcomeByOriginalId = new Map<string, SyncApplyItemOutcome>()
            const outcomeByLocalId = new Map<string, SyncApplyItemOutcome>()
            for (let i = 0; i < pendingCustomSkillUpsertIds.length; i++) {
              const skill = pendingCustomSkillUpserts[i]!
              const outcome = stage1Outcomes?.[i]
              const recorded: SyncApplyItemOutcome = {
                domain: 'skills',
                itemId: pendingCustomSkillUpsertIds[i]!,
                status: outcome?.status ?? 'applied',
                ...(outcome?.reason ? { reason: outcome.reason } : {}),
              }
              upsertOutcomes.push(recorded)
              outcomeByOriginalId.set(skill.id, recorded)
              outcomeByLocalId.set(normalizeLocalCustomSkillId(skill.id), recorded)
            }
            if (stage1.appliedCustomSkills.length > 0) {
              const list = ensureSkillRefs()
              for (const applied of stage1.appliedCustomSkills) {
                const entry: MarketSkill = {
                  id: applied.id,
                  name: applied.name,
                  ...localDisplayName(list, applied.id, applied.name),
                  description: applied.description,
                  source: 'local',
                  origin: applied.managedDir,
                  version: null,
                  agents: applied.agents === 'all' ? 'all' : [...applied.agents],
                  on: applied.on,
                }
                if (upsertMarketEntryById(list, entry, 'skill', this.deps.log)) {
                  skillRefsMutated = true
                  customSkillsTouched = true
                } else {
                  const recorded =
                    (applied.originalId
                      ? outcomeByOriginalId.get(applied.originalId)
                      : undefined) ?? outcomeByLocalId.get(applied.id)
                  if (recorded) {
                    recorded.status = 'failed'
                    recorded.reason = 'name_conflict'
                  }
                }
              }
            }
          }
        }
      }
    }

    // 阶段 2：先提交主进程配置（settings / mcp / skills / themes / sshVault），
    // 避免与阶段 3 中 PluginsService.editSettings 修改 marketplace 发生覆写竞态。
    if (nextKettuMcp) settingsPatch.mcp = nextKettuMcp
    if (mcpServersMutated || skillRefsMutated || nextDisabledBuiltinSkills) {
      settingsPatch.marketplace = {
        ...(mcpServersMutated && nextMcpServers ? { mcp: nextMcpServers } : {}),
        ...(skillRefsMutated && nextSkillRefs ? { skills: nextSkillRefs } : {}),
        ...(nextDisabledBuiltinSkills ? { disabledBuiltinSkills: nextDisabledBuiltinSkills } : {}),
      }
    }

    // Apply per-ID own-relay deletes and upserts without wiping unrelated peer relays.
    const handledOwnRelayIds = new Set<string>()
    for (const { itemId, relayId } of ownRelayDeletes) {
      handledOwnRelayIds.add(relayId)
      try {
        this.deps.settings.removeOwnRelay(relayId)
        deleteOutcomes.push({ domain: 'hosts-network', itemId, status: 'applied' })
      } catch (error: unknown) {
        const reason = errorMessage(error)
        this.deps.log?.warn(`Failed to remove a synced own relay: ${reason}`)
        deleteOutcomes.push({
          domain: 'hosts-network',
          itemId,
          status: 'failed',
          reason,
        })
      }
    }
    if (ownRelayUpserts.length > 0) {
      // Disable entries being turned off first so enabling replacements respects the 5-enabled cap.
      const disabledHandled = new Set<string>()
      for (const { itemId, item } of ownRelayUpserts) {
        handledOwnRelayIds.add(item.id)
        if (!item.enabled) {
          const existing = this.deps.settings.get().remote.ownRelays.find((e) => e.id === item.id)
          if (existing) {
            try {
              this.deps.settings.updateOwnRelay({
                id: item.id,
                name: item.name,
                url: item.url,
                pin: item.pin,
                enabled: false,
              })
              disabledHandled.add(itemId)
              upsertOutcomes.push({ domain: 'hosts-network', itemId, status: 'applied' })
            } catch (error: unknown) {
              this.deps.log?.warn(
                `Failed to update synced own relay "${item.id}": ${errorMessage(error)}`,
              )
              disabledHandled.add(itemId)
              upsertOutcomes.push({
                domain: 'hosts-network',
                itemId,
                status: 'failed',
                reason: errorMessage(error),
              })
            }
          }
        }
      }
      for (const { itemId, item } of ownRelayUpserts) {
        if (disabledHandled.has(itemId)) continue
        const existing = this.deps.settings.get().remote.ownRelays.find((e) => e.id === item.id)
        try {
          if (existing) {
            this.deps.settings.updateOwnRelay({
              id: item.id,
              name: item.name,
              url: item.url,
              pin: item.pin,
              enabled: item.enabled,
            })
          } else {
            this.deps.settings.addOwnRelay({
              id: item.id,
              name: item.name,
              url: item.url,
              pin: item.pin,
              enabled: item.enabled,
            })
          }
          upsertOutcomes.push({ domain: 'hosts-network', itemId, status: 'applied' })
        } catch (error: unknown) {
          this.deps.log?.warn(
            `Failed to apply synced own relay "${item.id}": ${errorMessage(error)}`,
          )
          upsertOutcomes.push({
            domain: 'hosts-network',
            itemId,
            status: 'failed',
            reason: errorMessage(error),
          })
        }
      }
    }
    // Backward-compatible merge for legacy relay-prefs payloads carrying an ownRelays array:
    // upsert entries not already handled by per-ID records without deleting other local relays.
    if (legacyOwnRelays && legacyOwnRelays.length > 0) {
      const legacyPending = legacyOwnRelays.filter((entry) => !handledOwnRelayIds.has(entry.id))
      for (const entry of legacyPending) {
        if (!entry.enabled) {
          const existing = this.deps.settings.get().remote.ownRelays.find((e) => e.id === entry.id)
          if (existing) {
            try {
              this.deps.settings.updateOwnRelay({
                id: entry.id,
                name: entry.name,
                url: entry.url,
                pin: entry.pin,
                enabled: false,
              })
            } catch (error: unknown) {
              this.deps.log?.warn(
                `Failed to update legacy synced own relay "${entry.id}": ${errorMessage(error)}`,
              )
            }
          }
        }
      }
      for (const entry of legacyPending) {
        const existing = this.deps.settings.get().remote.ownRelays.find((e) => e.id === entry.id)
        try {
          if (existing) {
            this.deps.settings.updateOwnRelay({
              id: entry.id,
              name: entry.name,
              url: entry.url,
              pin: entry.pin,
              enabled: entry.enabled,
            })
          } else {
            this.deps.settings.addOwnRelay({
              id: entry.id,
              name: entry.name,
              url: entry.url,
              pin: entry.pin,
              enabled: entry.enabled,
            })
          }
        } catch (error: unknown) {
          this.deps.log?.warn(
            `Failed to apply legacy synced own relay "${entry.id}": ${errorMessage(error)}`,
          )
        }
      }
    } else if (
      ownRelayUpserts.length === 0 &&
      legacyOwnRelays === undefined &&
      legacySingleOwnRelay
    ) {
      try {
        this.deps.settings.useOwnRelay(legacySingleOwnRelay)
        if (legacySingleOwnRelayEnabled === false) {
          const matched = this.deps.settings
            .get()
            .remote.ownRelays.find((entry) => entry.url === legacySingleOwnRelay.url)
          if (matched && matched.enabled) {
            this.deps.settings.updateOwnRelay({ id: matched.id, enabled: false })
          }
        }
      } catch (error: unknown) {
        this.deps.log?.warn(`Failed to apply synced own-relay address: ${errorMessage(error)}`)
      }
    }
    if (incomingRelayOrder !== undefined) {
      const remotePatch: Record<string, unknown> = isRecord(settingsPatch.remote)
        ? { ...settingsPatch.remote }
        : {}
      remotePatch.relayOrder = mergeSyncedRelayOrder(
        incomingRelayOrder,
        this.deps.settings.get().remote.ownRelays,
      )
      settingsPatch.remote = remotePatch
    }

    // Apply synced theme upserts before tweaks and settings so newly synced themes are ready.
    if (themeUpserts.length > 0) {
      if (!this.deps.themes) {
        this.deps.log?.warn(
          `Skipped ${themeUpserts.length} synced theme(s) because ThemeStore is unavailable`,
        )
        for (const { itemId } of themeUpserts) {
          upsertOutcomes.push({
            domain: 'themes',
            itemId,
            status: 'failed',
            reason: 'theme_store_unavailable',
          })
        }
      } else {
        for (const { itemId, item } of themeUpserts) {
          try {
            const result = await this.deps.themes.applySyncedTheme(item)
            if (!result.applied) {
              if (result.reason) {
                this.deps.log?.warn(`Skipped synced theme "${item.id}" (${result.reason})`)
              }
              upsertOutcomes.push({
                domain: 'themes',
                itemId,
                status: 'failed',
                ...(result.reason ? { reason: result.reason } : {}),
              })
            } else {
              upsertOutcomes.push({ domain: 'themes', itemId, status: 'applied' })
            }
          } catch (error: unknown) {
            this.deps.log?.warn(`Failed to apply synced theme "${item.id}": ${errorMessage(error)}`)
            upsertOutcomes.push({
              domain: 'themes',
              itemId,
              status: 'failed',
              reason: errorMessage(error),
            })
          }
        }
      }
    }

    if (themeTweakUpserts.length > 0) {
      if (!this.deps.themes) {
        this.deps.log?.warn(
          `Skipped ${themeTweakUpserts.length} synced theme tweak(s) because ThemeStore is unavailable`,
        )
        for (const { itemId } of themeTweakUpserts) {
          upsertOutcomes.push({
            domain: 'themes',
            itemId,
            status: 'failed',
            reason: 'theme_store_unavailable',
          })
        }
      } else {
        for (const { itemId, item } of themeTweakUpserts) {
          try {
            const result = await this.deps.themes.applySyncedThemeTweak(item)
            if (!result.applied) {
              if (result.reason) {
                this.deps.log?.warn(
                  `Skipped synced theme tweak "${item.themeId}" (${result.reason})`,
                )
              }
              upsertOutcomes.push({
                domain: 'themes',
                itemId,
                status: 'failed',
                ...(result.reason ? { reason: result.reason } : {}),
              })
            } else {
              upsertOutcomes.push({ domain: 'themes', itemId, status: 'applied' })
            }
          } catch (error: unknown) {
            this.deps.log?.warn(
              `Failed to apply synced theme tweak "${item.themeId}": ${errorMessage(error)}`,
            )
            upsertOutcomes.push({
              domain: 'themes',
              itemId,
              status: 'failed',
              reason: errorMessage(error),
            })
          }
        }
      }
    }

    if (Object.keys(settingsPatch).length > 0) {
      this.deps.settings.update(settingsPatch)
    }

    // Apply synced theme deletions after settings so removing the chosen theme falls back to Kettu.
    if (themeDeletes.length > 0) {
      if (!this.deps.themes) {
        this.deps.log?.warn(
          `Skipped ${themeDeletes.length} synced theme deletion(s) because ThemeStore is unavailable`,
        )
        for (const { itemId } of themeDeletes) {
          deleteOutcomes.push({
            domain: 'themes',
            itemId,
            status: 'failed',
            reason: 'theme_store_unavailable',
          })
        }
      } else {
        for (const { itemId, themeId } of themeDeletes) {
          try {
            await this.deps.themes.removeSyncedTheme(themeId)
            deleteOutcomes.push({ domain: 'themes', itemId, status: 'applied' })
          } catch (error: unknown) {
            const reason = errorMessage(error)
            this.deps.log?.warn(`Failed to remove synced theme "${themeId}": ${reason}`)
            deleteOutcomes.push({ domain: 'themes', itemId, status: 'failed', reason })
          }
        }
      }
    }
    if (themeTweakDeletes.length > 0) {
      if (!this.deps.themes) {
        this.deps.log?.warn(
          `Skipped ${themeTweakDeletes.length} synced theme tweak deletion(s) because ThemeStore is unavailable`,
        )
        for (const { itemId } of themeTweakDeletes) {
          deleteOutcomes.push({
            domain: 'themes',
            itemId,
            status: 'failed',
            reason: 'theme_store_unavailable',
          })
        }
      } else {
        for (const { itemId, themeId } of themeTweakDeletes) {
          try {
            await this.deps.themes.removeSyncedThemeTweak(themeId)
            deleteOutcomes.push({ domain: 'themes', itemId, status: 'applied' })
          } catch (error: unknown) {
            const reason = errorMessage(error)
            this.deps.log?.warn(`Failed to remove synced theme tweak "${themeId}": ${reason}`)
            deleteOutcomes.push({ domain: 'themes', itemId, status: 'failed', reason })
          }
        }
      }
    }
    if (hasMarketSecretsChange) {
      if (!this.deps.marketKeys) {
        if (marketSecretsUpsertIds.length > 0) {
          this.deps.log?.warn(
            `Skipped ${marketSecretsUpsertIds.length} synced market secret update(s) because MarketKeys is unavailable`,
          )
          for (const itemId of marketSecretsUpsertIds) {
            upsertOutcomes.push({
              domain: 'secrets',
              itemId,
              status: 'failed',
              reason: 'market_keys_unavailable',
            })
          }
        }
        if (marketSecretsDeleteIds.length > 0) {
          this.deps.log?.warn(
            `Skipped ${marketSecretsDeleteIds.length} synced market secret deletion(s) because MarketKeys is unavailable`,
          )
          for (const itemId of marketSecretsDeleteIds) {
            deleteOutcomes.push({
              domain: 'secrets',
              itemId,
              status: 'failed',
              reason: 'market_keys_unavailable',
            })
          }
        }
      } else if (this.deps.marketKeys.isReadOnly()) {
        this.deps.log?.warn(
          'Skipped synced market secrets update because market-keys.json is read-only',
        )
        for (const itemId of marketSecretsUpsertIds) {
          upsertOutcomes.push({
            domain: 'secrets',
            itemId,
            status: 'failed',
            reason: 'market_keys_read_only',
          })
        }
        for (const itemId of marketSecretsDeleteIds) {
          deleteOutcomes.push({
            domain: 'secrets',
            itemId,
            status: 'failed',
            reason: 'market_keys_read_only',
          })
        }
      } else {
        try {
          await this.deps.marketKeys.applySyncSecrets(marketSecretsPatch)
          for (const itemId of marketSecretsDeleteIds) {
            deleteOutcomes.push({ domain: 'secrets', itemId, status: 'applied' })
          }
        } catch (error: unknown) {
          const reason = errorMessage(error)
          this.deps.log?.warn(`Failed to apply synced market secrets: ${reason}`)
          for (const itemId of marketSecretsUpsertIds) {
            upsertOutcomes.push({
              domain: 'secrets',
              itemId,
              status: 'failed',
              reason,
            })
          }
          for (const itemId of marketSecretsDeleteIds) {
            deleteOutcomes.push({
              domain: 'secrets',
              itemId,
              status: 'failed',
              reason,
            })
          }
        }
      }
    }
    // Apply SSH secrets before credential metadata and bookmarks so private keys and passwords are
    // ready before SshVault emits updated snapshots and server credential bindings resolve cleanly.
    if (sshSecretsUpserts.length > 0) {
      if (!this.deps.sshSecrets) {
        this.deps.log?.warn(
          `Skipped ${sshSecretsUpserts.length} synced SSH secret update(s) because SshSecretsStore is unavailable`,
        )
        for (const item of sshSecretsUpserts) {
          upsertOutcomes.push({
            domain: 'secrets',
            itemId: item.itemId,
            status: 'failed',
            reason: 'ssh_secrets_unavailable',
          })
        }
      } else if (this.deps.sshSecrets.isReadOnly()) {
        this.deps.log?.warn(
          `Skipped ${sshSecretsUpserts.length} synced SSH secret update(s) because ssh-secrets.json is read-only`,
        )
        for (const item of sshSecretsUpserts) {
          upsertOutcomes.push({
            domain: 'secrets',
            itemId: item.itemId,
            status: 'failed',
            reason: 'ssh_secrets_read_only',
          })
        }
      } else {
        for (const item of sshSecretsUpserts) {
          try {
            await this.deps.sshSecrets.set(item.id, item.secret)
          } catch (error: unknown) {
            const reason = errorMessage(error)
            this.deps.log?.warn(`Failed to apply synced SSH secret "${item.id}": ${reason}`)
            upsertOutcomes.push({
              domain: 'secrets',
              itemId: item.itemId,
              status: 'failed',
              reason,
            })
          }
        }
      }
    }
    if (sshCredentialUpserts.length > 0) {
      if (!this.deps.sshVault) {
        for (const { domain, itemId } of sshCredentialUpserts) {
          upsertOutcomes.push({
            domain,
            itemId,
            status: 'failed',
            reason: 'ssh_vault_unavailable',
          })
        }
      } else {
        for (const { domain, itemId, item } of sshCredentialUpserts) {
          try {
            await this.deps.sshVault.upsertSyncedCredential({
              id: item.id,
              name: item.name,
              authType: item.authType,
              ...(item.keyAlgorithm ? { keyAlgorithm: item.keyAlgorithm } : {}),
              ...(item.keyFingerprint ? { keyFingerprint: item.keyFingerprint } : {}),
              ...(item.hasPassphrase !== undefined ? { hasPassphrase: item.hasPassphrase } : {}),
            })
            upsertOutcomes.push({ domain, itemId, status: 'applied' })
          } catch (error: unknown) {
            this.deps.log?.warn(
              `Failed to apply synced SSH credential "${item.id}": ${errorMessage(error)}`,
            )
            upsertOutcomes.push({
              domain,
              itemId,
              status: 'failed',
              reason: errorMessage(error),
            })
          }
        }
      }
    }
    if (sshBookmarkUpserts.length > 0) {
      if (!this.deps.sshVault) {
        for (const { domain, itemId } of sshBookmarkUpserts) {
          upsertOutcomes.push({
            domain,
            itemId,
            status: 'failed',
            reason: 'ssh_vault_unavailable',
          })
        }
      } else {
        const pendingBookmarks = [...sshBookmarkUpserts]
        const orderedBookmarks: typeof sshBookmarkUpserts = []
        const batchIds = new Set(pendingBookmarks.map((entry) => entry.item.id))
        const placedIds = new Set<string>()
        while (pendingBookmarks.length > 0) {
          let progressed = false
          for (let i = 0; i < pendingBookmarks.length;) {
            const entry = pendingBookmarks[i]!
            const jumpId = entry.item.jumpServerId
            if (!jumpId || !batchIds.has(jumpId) || placedIds.has(jumpId)) {
              orderedBookmarks.push(entry)
              placedIds.add(entry.item.id)
              pendingBookmarks.splice(i, 1)
              progressed = true
            } else {
              i += 1
            }
          }
          if (!progressed) {
            orderedBookmarks.push(...pendingBookmarks)
            break
          }
        }
        const deletedCredIds = new Set(sshCredentialDeletes.map((entry) => entry.id))
        const applied = new Map<string, { checksum: string; outcome: SyncApplyItemOutcome }>()
        for (const { domain, itemId, item, replaces } of orderedBookmarks) {
          // A bookmark is synced in two domains. Written again, the change of its address would be
          // past, and a host key that came along with it would be taken.
          const checksum = computeSyncChecksum(item)
          const same = applied.get(itemId)
          if (same?.checksum === checksum) {
            upsertOutcomes.push({ ...same.outcome, domain })
            continue
          }
          try {
            const snap = this.deps.sshVault.snapshot()
            const existingServer = snap.servers.find((s) => s.id === item.id)
            const existingCred = existingServer?.credentialId
              ? snap.credentials.find((c) => c.id === existingServer.credentialId)
              : undefined
            const existingIsPortable =
              existingCred?.authType === 'managed_key' ||
              existingCred?.authType === 'managed_password'

            let resolvedSignIn = item.signIn
            let resolvedCredentialId: string | null | undefined = undefined
            let missingCredential = false

            if (item.signIn === 'ssh_config') {
              resolvedSignIn = 'ssh_config'
              resolvedCredentialId = null
            } else if (item.credentialId) {
              if (snap.credentials.some((c) => c.id === item.credentialId)) {
                resolvedSignIn = item.signIn ?? 'credential'
                resolvedCredentialId = item.credentialId
              } else {
                // Keep the bookmark applied even if its portable credential arrives in a later batch.
                resolvedSignIn = item.signIn ?? 'credential'
                resolvedCredentialId = existingIsPortable ? null : undefined
                missingCredential = !deletedCredIds.has(item.credentialId)
              }
            } else {
              resolvedCredentialId = existingIsPortable ? null : undefined
            }

            await this.deps.sshVault.upsertServer(
              {
                id: item.id,
                alias: item.alias,
                host: item.host,
                port: item.port,
                username: item.username,
                groups: item.groups,
                tier: item.tier,
                note: item.note,
                ...(resolvedSignIn !== undefined ? { signIn: resolvedSignIn } : {}),
                ...(resolvedCredentialId !== undefined
                  ? { credentialId: resolvedCredentialId }
                  : {}),
                jumpServerId: item.jumpServerId ?? null,
              },
              {
                preserveId: true,
                ...(item.hostKey ? { hostKey: item.hostKey, replaceHostKey: replaces } : {}),
              },
            )
            const outcome: SyncApplyItemOutcome = missingCredential
              ? { domain, itemId, status: 'deferred', reason: 'missing_ssh_credential' }
              : { domain, itemId, status: 'applied' }
            applied.set(itemId, { checksum, outcome })
            upsertOutcomes.push(outcome)
          } catch (error: unknown) {
            this.deps.log?.warn(
              `Failed to apply synced SSH bookmark "${item.id}": ${errorMessage(error)}`,
            )
            upsertOutcomes.push({
              domain,
              itemId,
              status: 'failed',
              reason: errorMessage(error),
            })
          }
        }
      }
    }
    if (sshBookmarkDeletes.length > 0) {
      if (!this.deps.sshVault) {
        for (const { domain, itemId } of sshBookmarkDeletes) {
          deleteOutcomes.push({
            domain,
            itemId,
            status: 'failed',
            reason: 'ssh_vault_unavailable',
          })
        }
      } else {
        try {
          await this.deps.sshVault.deleteServers(sshBookmarkDeletes.map((entry) => entry.id))
          for (const { domain, itemId } of sshBookmarkDeletes) {
            deleteOutcomes.push({ domain, itemId, status: 'applied' })
          }
        } catch (error: unknown) {
          const reason = errorMessage(error)
          this.deps.log?.warn(`Failed to delete synced SSH bookmarks: ${reason}`)
          for (const { domain, itemId } of sshBookmarkDeletes) {
            deleteOutcomes.push({ domain, itemId, status: 'failed', reason })
          }
        }
      }
    }
    if (sshCredentialDeletes.length > 0) {
      if (!this.deps.sshVault) {
        for (const { domain, itemId } of sshCredentialDeletes) {
          deleteOutcomes.push({
            domain,
            itemId,
            status: 'failed',
            reason: 'ssh_vault_unavailable',
          })
        }
      } else {
        try {
          await this.deps.sshVault.deleteSyncedCredentials(
            sshCredentialDeletes.map((entry) => entry.id),
          )
          for (const { domain, itemId } of sshCredentialDeletes) {
            deleteOutcomes.push({ domain, itemId, status: 'applied' })
          }
        } catch (error: unknown) {
          const reason = errorMessage(error)
          this.deps.log?.warn(`Failed to delete synced SSH credentials: ${reason}`)
          for (const { domain, itemId } of sshCredentialDeletes) {
            deleteOutcomes.push({ domain, itemId, status: 'failed', reason })
          }
        }
      }
    }
    if (sshSecretsDeletes.length > 0) {
      if (!this.deps.sshSecrets) {
        this.deps.log?.warn(
          `Skipped ${sshSecretsDeletes.length} synced SSH secret deletion(s) because SshSecretsStore is unavailable`,
        )
        for (const item of sshSecretsDeletes) {
          deleteOutcomes.push({
            domain: 'secrets',
            itemId: item.itemId,
            status: 'failed',
            reason: 'ssh_secrets_unavailable',
          })
        }
      } else if (this.deps.sshSecrets.isReadOnly()) {
        this.deps.log?.warn(
          `Skipped ${sshSecretsDeletes.length} synced SSH secret deletion(s) because ssh-secrets.json is read-only`,
        )
        for (const item of sshSecretsDeletes) {
          deleteOutcomes.push({
            domain: 'secrets',
            itemId: item.itemId,
            status: 'failed',
            reason: 'ssh_secrets_read_only',
          })
        }
      } else {
        for (const item of sshSecretsDeletes) {
          try {
            await this.deps.sshSecrets.delete(item.id)
            deleteOutcomes.push({ domain: 'secrets', itemId: item.itemId, status: 'applied' })
          } catch (error: unknown) {
            const reason = errorMessage(error)
            this.deps.log?.warn(`Failed to delete synced SSH secret "${item.id}": ${reason}`)
            deleteOutcomes.push({
              domain: 'secrets',
              itemId: item.itemId,
              status: 'failed',
              reason,
            })
          }
        }
      }
    }
    if (this.deps.ownRelayKeys) {
      for (const [relayId, entry] of ownRelayKeyUpserts) {
        try {
          await this.deps.ownRelayKeys.set(relayId, entry.key)
        } catch (error: unknown) {
          const reason = errorMessage(error)
          this.deps.log?.warn(`Failed to apply a synced own-relay key: ${reason}`)
          for (const itemId of entry.itemIds) {
            upsertOutcomes.push({
              domain: 'secrets',
              itemId,
              status: 'failed',
              reason,
            })
          }
        }
      }
      for (const [relayId, itemIds] of ownRelayKeyDeletes) {
        try {
          await this.deps.ownRelayKeys.delete(relayId)
          for (const itemId of itemIds) {
            deleteOutcomes.push({ domain: 'secrets', itemId, status: 'applied' })
          }
        } catch (error: unknown) {
          const reason = errorMessage(error)
          this.deps.log?.warn(`Failed to delete a synced own-relay key: ${reason}`)
          for (const itemId of itemIds) {
            deleteOutcomes.push({
              domain: 'secrets',
              itemId,
              status: 'failed',
              reason,
            })
          }
        }
      }
    } else if (this.deps.ownRelayKey) {
      if (nextOwnRelayKey !== undefined) {
        try {
          await this.deps.ownRelayKey.write(nextOwnRelayKey)
          for (const itemId of legacyOwnRelayKeyDeleteIds) {
            deleteOutcomes.push({ domain: 'secrets', itemId, status: 'applied' })
          }
        } catch (error: unknown) {
          const reason = errorMessage(error)
          this.deps.log?.warn(`Failed to apply synced own-relay key: ${reason}`)
          for (const itemId of legacyOwnRelayKeyUpsertIds) {
            upsertOutcomes.push({
              domain: 'secrets',
              itemId,
              status: 'failed',
              reason,
            })
          }
          for (const itemId of legacyOwnRelayKeyDeleteIds) {
            deleteOutcomes.push({
              domain: 'secrets',
              itemId,
              status: 'failed',
              reason,
            })
          }
        }
      }
      const legacyHandled = new Set(legacyOwnRelayKeyUpsertIds)
      for (const [relayId, entry] of ownRelayKeyUpserts) {
        for (const itemId of entry.itemIds) {
          if (legacyHandled.has(itemId)) continue
          this.deps.log?.warn(
            `Skipped synced own-relay key "${relayId}" because per-ID ownRelayKeys storage is unavailable`,
          )
          upsertOutcomes.push({
            domain: 'secrets',
            itemId,
            status: 'failed',
            reason: 'own_relay_keys_unavailable',
          })
        }
      }
      const legacyHandledDeletes = new Set(legacyOwnRelayKeyDeleteIds)
      for (const [relayId, itemIds] of ownRelayKeyDeletes) {
        for (const itemId of itemIds) {
          if (legacyHandledDeletes.has(itemId)) continue
          this.deps.log?.warn(
            `Skipped synced own-relay key deletion "${relayId}" because per-ID ownRelayKeys storage is unavailable`,
          )
          deleteOutcomes.push({
            domain: 'secrets',
            itemId,
            status: 'failed',
            reason: 'own_relay_keys_unavailable',
          })
        }
      }
    } else {
      if (ownRelayKeyUpserts.size > 0) {
        this.deps.log?.warn(
          `Skipped ${ownRelayKeyUpserts.size} synced own-relay key update(s) because ownRelayKeys storage is unavailable`,
        )
        for (const entry of ownRelayKeyUpserts.values()) {
          for (const itemId of entry.itemIds) {
            upsertOutcomes.push({
              domain: 'secrets',
              itemId,
              status: 'failed',
              reason: 'own_relay_keys_unavailable',
            })
          }
        }
      }
      if (ownRelayKeyDeletes.size > 0) {
        this.deps.log?.warn(
          `Skipped ${ownRelayKeyDeletes.size} synced own-relay key deletion(s) because ownRelayKeys storage is unavailable`,
        )
        for (const itemIds of ownRelayKeyDeletes.values()) {
          for (const itemId of itemIds) {
            deleteOutcomes.push({
              domain: 'secrets',
              itemId,
              status: 'failed',
              reason: 'own_relay_keys_unavailable',
            })
          }
        }
      }
    }
    if (nextCloudflareToken !== undefined) {
      if (!this.deps.cloudflareToken) {
        if (cloudflareTokenUpsertIds.length > 0) {
          this.deps.log?.warn(
            'Skipped synced Cloudflare token update because Cloudflare token storage is unavailable',
          )
          for (const itemId of cloudflareTokenUpsertIds) {
            upsertOutcomes.push({
              domain: 'secrets',
              itemId,
              status: 'failed',
              reason: 'cloudflare_token_unavailable',
            })
          }
        }
        if (cloudflareTokenDeleteIds.length > 0) {
          this.deps.log?.warn(
            'Skipped synced Cloudflare token deletion because Cloudflare token storage is unavailable',
          )
          for (const itemId of cloudflareTokenDeleteIds) {
            deleteOutcomes.push({
              domain: 'secrets',
              itemId,
              status: 'failed',
              reason: 'cloudflare_token_unavailable',
            })
          }
        }
      } else {
        try {
          await this.deps.cloudflareToken.write(nextCloudflareToken)
          for (const itemId of cloudflareTokenDeleteIds) {
            deleteOutcomes.push({ domain: 'secrets', itemId, status: 'applied' })
          }
        } catch (error: unknown) {
          const reason = errorMessage(error)
          this.deps.log?.warn(`Failed to apply synced Cloudflare token: ${reason}`)
          for (const itemId of cloudflareTokenUpsertIds) {
            upsertOutcomes.push({
              domain: 'secrets',
              itemId,
              status: 'failed',
              reason,
            })
          }
          for (const itemId of cloudflareTokenDeleteIds) {
            deleteOutcomes.push({
              domain: 'secrets',
              itemId,
              status: 'failed',
              reason,
            })
          }
        }
      }
    }
    if (this.deps.hostAliases) {
      for (const alias of hostAliasUpserts) {
        try {
          await this.deps.hostAliases.apply(alias)
        } catch (error: unknown) {
          this.deps.log?.warn(
            `Failed to apply synced host alias "${alias.hostId}": ${errorMessage(error)}`,
          )
        }
      }
    }
    if (hostAliasDeletes.length > 0) {
      if (!this.deps.hostAliases?.remove) {
        this.deps.log?.warn(
          `Skipped ${hostAliasDeletes.length} synced host alias deletion(s) because hostAliases storage is unavailable`,
        )
        for (const { itemId } of hostAliasDeletes) {
          deleteOutcomes.push({
            domain: 'hosts-network',
            itemId,
            status: 'failed',
            reason: 'host_aliases_unavailable',
          })
        }
      } else {
        for (const { itemId, hostId } of hostAliasDeletes) {
          try {
            await this.deps.hostAliases.remove(hostId)
            deleteOutcomes.push({ domain: 'hosts-network', itemId, status: 'applied' })
          } catch (error: unknown) {
            const reason = errorMessage(error)
            this.deps.log?.warn(`Failed to remove synced host alias "${hostId}": ${reason}`)
            deleteOutcomes.push({
              domain: 'hosts-network',
              itemId,
              status: 'failed',
              reason,
            })
          }
        }
      }
    }

    // 阶段 3：将 plugins、bots、routines、modelProviders、memory、tasksBoard、customSkillDeletes、workflows 刷新下发给 agent-host 落盘并广播刷新。
    const shouldSyncSkills =
      customSkillsTouched ||
      customSkillDeletes.length > 0 ||
      nextSkillRefs !== null ||
      nextDisabledBuiltinSkills !== null

    const syncedMemoryProviders = isRecord(batch.settings['memory.providers'])
      ? normalizeMemoryProvidersConfig(batch.settings['memory.providers'])
      : undefined
    const stage2Request: HostSyncApplyRequest = {
      ...(customSkillDeletes.length > 0 ? { customSkillDeletes } : {}),
      ...(pluginUpserts.length > 0 ? { pluginUpserts } : {}),
      ...(pluginDeletes.length > 0 ? { pluginDeletes } : {}),
      ...(botPersonaUpserts.length > 0 ? { botUpserts: botPersonaUpserts } : {}),
      ...(botPersonaDeletes.length > 0 ? { botDeletes: botPersonaDeletes } : {}),
      ...(routineUpserts.length > 0 ? { routineUpserts } : {}),
      ...(routineDeletes.length > 0 ? { routineDeletes } : {}),
      ...(modelProviderUpserts.length > 0 ? { providerUpserts: modelProviderUpserts } : {}),
      ...(modelProviderDeletes.length > 0 ? { providerDeletes: modelProviderDeletes } : {}),
      ...(memoryUpserts.length > 0 ? { memoryUpserts } : {}),
      ...(memoryDeletes.length > 0 ? { memoryDeletes } : {}),
      ...(syncedMemoryProviders ? { memoryProviders: syncedMemoryProviders } : {}),
      ...(projectMetaUpserts.length > 0 ? { projectMetaUpserts } : {}),
      ...(shouldSyncSkills ? { syncSkills: true } : {}),
      ...(workflowsTouched ? { refreshWorkflows: true } : {}),
      ...(workflowDeletes.length > 0 ? { workflowDeletes } : {}),
    }

    if (Object.keys(stage2Request).length > 0) {
      const recordStage2Failure = (reason: string): void => {
        for (const itemId of pluginUpsertIds) {
          upsertOutcomes.push({ domain: 'plugins', itemId, status: 'failed', reason })
        }
        for (const itemId of botPersonaUpsertIds) {
          upsertOutcomes.push({ domain: 'optional', itemId, status: 'failed', reason })
        }
        for (const itemId of routineUpsertIds) {
          upsertOutcomes.push({ domain: 'optional', itemId, status: 'failed', reason })
        }
        for (const itemId of modelProviderUpsertIds) {
          upsertOutcomes.push({ domain: 'optional', itemId, status: 'failed', reason })
        }
        for (const itemId of memoryUpsertIds) {
          upsertOutcomes.push({ domain: 'memory', itemId, status: 'failed', reason })
        }
        for (const itemId of projectMetaUpsertIds) {
          upsertOutcomes.push({ domain: 'tasks-board', itemId, status: 'failed', reason })
        }
        for (const itemId of customSkillDeleteIds) {
          deleteOutcomes.push({ domain: 'skills', itemId, status: 'failed', reason })
        }
        for (const itemId of pluginDeleteIds) {
          deleteOutcomes.push({ domain: 'plugins', itemId, status: 'failed', reason })
        }
        for (const itemId of botPersonaDeleteIds) {
          deleteOutcomes.push({ domain: 'optional', itemId, status: 'failed', reason })
        }
        for (const itemId of routineDeleteIds) {
          deleteOutcomes.push({ domain: 'optional', itemId, status: 'failed', reason })
        }
        for (const itemId of modelProviderDeleteIds) {
          deleteOutcomes.push({ domain: 'optional', itemId, status: 'failed', reason })
        }
        for (const itemId of memoryDeleteIds) {
          deleteOutcomes.push({ domain: 'memory', itemId, status: 'failed', reason })
        }
      }

      if (!this.deps.agentHost) {
        this.deps.log?.warn(
          'agent-host bridge unavailable; skipped applying host-managed sync changes',
        )
        recordStage2Failure('agent_host_unavailable')
      } else {
        const stage2 = await this.deps.agentHost
          .applyChanges(stage2Request)
          .catch((error: unknown) => {
            this.deps.log?.warn(`Failed to apply agent-host sync changes: ${errorMessage(error)}`)
            return null
          })
        if (!stage2) {
          this.deps.log?.warn(
            'agent-host did not confirm host-managed sync changes; remaining domains stay applied',
          )
          recordStage2Failure('agent_host_unavailable')
        } else {
          for (const warning of stage2.warnings) this.deps.log?.warn(warning)
          const mapOutcomes = (
            domain: Exclude<ConfigSyncDomain, 'settings'>,
            ids: readonly string[],
            list:
              readonly { status: 'applied' | 'deferred' | 'failed'; reason?: string }[] | undefined,
          ): void => {
            for (let i = 0; i < ids.length; i++) {
              const outcome = list?.[i]
              upsertOutcomes.push({
                domain,
                itemId: ids[i]!,
                status: outcome?.status ?? 'applied',
                ...(outcome?.reason ? { reason: outcome.reason } : {}),
              })
            }
          }
          mapOutcomes('plugins', pluginUpsertIds, stage2.outcomes?.pluginUpserts)
          for (let i = 0; i < botPersonaUpsertIds.length; i++) {
            const outcome = stage2.outcomes?.botUpserts?.[i]
            if (relocatedBotUpsertIndices.has(i) && (outcome?.status ?? 'applied') === 'applied') {
              // Keep relocated single-host Bots deferred so this former host never emits a delete tombstone.
              upsertOutcomes.push({
                domain: 'optional',
                itemId: botPersonaUpsertIds[i]!,
                status: 'deferred',
                reason: 'relocated_to_other_host',
              })
            } else {
              upsertOutcomes.push({
                domain: 'optional',
                itemId: botPersonaUpsertIds[i]!,
                status: outcome?.status ?? 'applied',
                ...(outcome?.reason ? { reason: outcome.reason } : {}),
              })
            }
          }
          mapOutcomes('optional', routineUpsertIds, stage2.outcomes?.routineUpserts)
          mapOutcomes('optional', modelProviderUpsertIds, stage2.outcomes?.providerUpserts)
          mapOutcomes('memory', memoryUpsertIds, stage2.outcomes?.memoryUpserts)
          mapOutcomes('tasks-board', projectMetaUpsertIds, stage2.outcomes?.projectMetaUpserts)
          const mapDeleteOutcomes = (
            domain: Exclude<ConfigSyncDomain, 'settings'>,
            ids: readonly string[],
            list:
              readonly { status: 'applied' | 'deferred' | 'failed'; reason?: string }[] | undefined,
          ): void => {
            for (let i = 0; i < ids.length; i++) {
              const outcome = list?.[i]
              deleteOutcomes.push({
                domain,
                itemId: ids[i]!,
                status: outcome?.status ?? 'applied',
                ...(outcome?.reason ? { reason: outcome.reason } : {}),
              })
            }
          }
          mapDeleteOutcomes('skills', customSkillDeleteIds, stage2.outcomes?.customSkillDeletes)
          mapDeleteOutcomes('plugins', pluginDeleteIds, stage2.outcomes?.pluginDeletes)
          mapDeleteOutcomes('optional', botPersonaDeleteIds, stage2.outcomes?.botDeletes)
          mapDeleteOutcomes('optional', routineDeleteIds, stage2.outcomes?.routineDeletes)
          mapDeleteOutcomes('optional', modelProviderDeleteIds, stage2.outcomes?.providerDeletes)
          mapDeleteOutcomes('memory', memoryDeleteIds, stage2.outcomes?.memoryDeletes)
        }
      }
    }

    return {
      upserts: upsertOutcomes,
      ...(deleteOutcomes.length > 0 ? { deletes: deleteOutcomes } : {}),
    }
  }

  /**
   * 完整回滚到指定快照状态（覆盖 7 核心域 + 4 可选扩展域）：
   * - 按快照记录的域范围与可选扩展开关计算差集删除同步后新增的条目，同时还原快照内已有条目；
   * - 严禁删除未启用同步的可选扩展域数据、本地开发插件与插件自带资产；
   * - 复用 `applyRemoteChanges` 遵守全部安全红线（不覆盖本机密钥/敏感头/渠道绑定、Routine 不误开启）。
   */
  async restoreBackupState(
    snapshotState: ExportedSyncItems,
    context?: SyncRestoreContext,
  ): Promise<void> {
    const restoreDomains = new Set<ConfigSyncDomain>(
      context?.domains && context.domains.length > 0 ? context.domains : CONFIG_SYNC_DOMAINS,
    )
    const effectiveOptional: SyncOptionalDomains = context?.optionalDomains
      ? {
          botPersonas: context.optionalDomains.botPersonas === true,
          routines: context.optionalDomains.routines === true,
          sshBookmarks: context.optionalDomains.sshBookmarks === true,
          modelProviders: context.optionalDomains.modelProviders === true,
        }
      : {
          botPersonas: restoreDomains.has('optional'),
          routines: restoreDomains.has('optional'),
          sshBookmarks: restoreDomains.has('optional'),
          modelProviders: restoreDomains.has('optional'),
        }

    const hasRetryFilter = context?.retryItems !== undefined
    const retryUpsertKeys = new Set<string>()
    const retryDeleteKeys = new Set<string>()
    const retryDeleteItemsByDomain = new Map<Exclude<ConfigSyncDomain, 'settings'>, string[]>()
    if (context?.retryItems) {
      for (const ref of context.retryItems) {
        const targetSet = ref.operation === 'delete' ? retryDeleteKeys : retryUpsertKeys
        targetSet.add(`${ref.domain}\0${ref.itemId}`)
        const decoded = decodeSyncItemId(ref.itemId)
        if (decoded && decoded !== ref.itemId) {
          targetSet.add(`${ref.domain}\0${decoded}`)
        }
        if (ref.operation === 'delete') {
          const list = retryDeleteItemsByDomain.get(ref.domain)
          if (list) {
            if (!list.includes(ref.itemId)) list.push(ref.itemId)
          } else {
            retryDeleteItemsByDomain.set(ref.domain, [ref.itemId])
          }
        }
      }
    }

    const currentRaw = await this.readLocalInput()
    const currentExported = exportPortableWorkspace(currentRaw, {
      enabledDomains: [...restoreDomains],
      optionalDomains: effectiveOptional,
    })
    const restoreUnavailableScopes = new Set<SyncUnavailableScope>(
      currentExported.unavailableScopes ?? [],
    )
    const captureUnavailableScopes = new Set<SyncUnavailableScope>(
      Array.isArray(snapshotState.unavailableScopes) ? snapshotState.unavailableScopes : [],
    )
    // Exclude scopes unavailable at capture or restore time from destructive deletes so
    // existing local items survive rollback when the snapshot could not read that scope.
    const unavailableScopes = new Set<SyncUnavailableScope>([
      ...restoreUnavailableScopes,
      ...captureUnavailableScopes,
    ])

    const settingsToRestore: Record<string, unknown> = {}
    if (!hasRetryFilter && restoreDomains.has('settings') && isRecord(snapshotState.settings)) {
      const currentSettings = isRecord(currentExported.settings) ? currentExported.settings : {}
      for (const [key, value] of Object.entries(snapshotState.settings)) {
        if (!PORTABLE_SETTINGS_KEY_SET.has(key) || value === undefined) continue
        if (
          Object.hasOwn(currentSettings, key) &&
          computeSyncChecksum(currentSettings[key]) === computeSyncChecksum(value)
        ) {
          continue
        }
        settingsToRestore[key] = value
      }
    }

    const batch: SyncApplyBatch = {
      settings: settingsToRestore,
      upserts: [],
      deletes: [],
    }

    const matchesRetryKey = (
      set: ReadonlySet<string>,
      domain: Exclude<ConfigSyncDomain, 'settings'>,
      itemId: string,
    ): boolean => {
      if (set.has(`${domain}\0${itemId}`)) return true
      const decoded = decodeSyncItemId(itemId)
      return decoded !== null && decoded !== itemId && set.has(`${domain}\0${decoded}`)
    }

    for (const domain of CONFIG_SYNC_COLLECTION_DOMAINS) {
      if (!restoreDomains.has(domain)) continue
      const targetMap = (snapshotState[domain] ?? {}) as Record<string, unknown>
      const currentMap = (currentExported[domain] ?? {}) as Record<string, unknown>

      // 1. Delete local items absent from the snapshot (excluding protected builtins and unavailable scopes).
      if (hasRetryFilter) {
        const seenDeleteIds = new Set<string>()
        const pushRetryDelete = (itemId: string, currentVal?: unknown): void => {
          const canonicalId = decodeSyncItemId(itemId) ?? itemId
          if (seenDeleteIds.has(itemId) || seenDeleteIds.has(canonicalId)) return
          if (domain === 'mcp' && canonicalId === '_kettu-builtin') return
          if (domain === 'skills' && canonicalId === '_builtin-disabled') return
          if (domain === 'optional') {
            const optKey = optionalDomainKeyOf(itemId, currentVal)
            if (!optKey || !effectiveOptional[optKey]) return
          }
          if (isSyncItemScopeUnavailable(domain, itemId, currentVal, captureUnavailableScopes)) {
            return
          }
          if (Object.hasOwn(targetMap, itemId) || Object.hasOwn(targetMap, canonicalId)) return
          seenDeleteIds.add(itemId)
          seenDeleteIds.add(canonicalId)
          batch.deletes.push({ domain, itemId })
        }
        for (const [itemId, currentVal] of Object.entries(currentMap)) {
          if (!matchesRetryKey(retryDeleteKeys, domain, itemId)) continue
          pushRetryDelete(itemId, currentVal)
        }
        for (const itemId of retryDeleteItemsByDomain.get(domain) ?? []) {
          const canonicalId = decodeSyncItemId(itemId) ?? itemId
          pushRetryDelete(itemId, currentMap[itemId] ?? currentMap[canonicalId])
        }
      } else {
        for (const [itemId, currentVal] of Object.entries(currentMap)) {
          if (domain === 'mcp' && itemId === '_kettu-builtin') continue
          if (domain === 'skills' && itemId === '_builtin-disabled') continue
          if (domain === 'optional') {
            const optKey = optionalDomainKeyOf(itemId, currentVal)
            if (!optKey || !effectiveOptional[optKey]) continue
          }
          if (isSyncItemScopeUnavailable(domain, itemId, currentVal, unavailableScopes)) continue
          if (!Object.hasOwn(targetMap, itemId)) {
            batch.deletes.push({ domain, itemId })
          }
        }
      }

      // 2. Restore snapshot items that differ from current local state (or match explicit retries).
      for (const [itemId, value] of Object.entries(targetMap)) {
        if (domain === 'optional') {
          const optKey = optionalDomainKeyOf(itemId, value)
          if (optKey && !effectiveOptional[optKey]) continue
        }
        if (hasRetryFilter) {
          if (!matchesRetryKey(retryUpsertKeys, domain, itemId)) continue
        } else if (
          !isSyncItemScopeUnavailable(domain, itemId, value, restoreUnavailableScopes) &&
          Object.hasOwn(currentMap, itemId) &&
          computeSyncChecksum(currentMap[itemId]) === computeSyncChecksum(value)
        ) {
          continue
        }
        batch.upserts.push({ domain, itemId, value, replaces: true })
      }
    }

    if (hasRetryFilter && batch.upserts.length === 0 && batch.deletes.length === 0) {
      return
    }

    const applyResult = await this.applyRemoteChanges(batch, true)
    assertSyncRollbackSucceeded(applyResult, { batch })
  }
}
