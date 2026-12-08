// 本机工作区同步数据读写适配器：
// - 主进程侧：读写便携设置（SettingsStore）、自定义主题（ThemeStore）、脱敏 MCP/Skill 索引、
//   斜杠命令、智能体角色、Workflow 定义与 SSH 书签元数据（SshVault）；
// - agent-host 桥接侧：读写已安装非开发插件、自建纯文本 Skill 目录、Bot 人设模板、
//   Routines 定时任务模板与无 Key 模型服务商结构，保证内存态与 UI 实时刷新；
// - 全程严格遵守白名单边界，绝不泄露或覆盖任何本机密钥、渠道凭据、主机归属或 Routine 暂停态。

import { mkdir, readdir, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import {
  CONFIG_SYNC_DOMAINS,
  type ConfigSyncDomain,
  type SyncOptionalDomains,
} from '@shared/config-sync'
import {
  normalizeLocalCustomSkillId,
  type HostConfigSyncBridge,
  type HostSyncApplyRequest,
  type HostSyncBotPersonaItem,
  type HostSyncCustomSkillItem,
  type HostSyncModelProviderItem,
  type HostSyncPluginItem,
  type HostSyncRoutineItem,
  type SyncUnavailableScope,
} from '@shared/config-sync-bridge'
import type { MarketServer, MarketSkill } from '@shared/marketplace'
import type { SettingsPatch } from '@shared/settings'
import { THEME_ID } from '@shared/themes'
import { writeFileAtomic } from '../json-file'
import type { SettingsStore } from '../settings'
import type { SshVault } from '../ssh-vault'
import type { ThemeStore } from '../themes'
import type { LocalSyncAdapter, SyncApplyBatch, SyncRestoreContext } from './manager'
import {
  applyPortableSettings,
  exportPortableWorkspace,
  PORTABLE_SETTINGS_KEYS,
  type ExportedSyncItems,
  type LocalCommandRoleInput,
  type LocalSyncInput,
  type LocalThemeInput,
  type LocalWorkflowInput,
  type PortableCommandRoleItem,
  type PortableMcpItem,
  type PortableOptionalItem,
  type PortablePluginItem,
  type PortableSkillItem,
  type PortableThemeItem,
  type PortableWorkflowItem,
} from './provider'

const FILE_MODE = 0o600
const SAFE_NAME_RE = /^[a-zA-Z0-9._-]+$/

/** 由 agent-host 托管的全部 5 个同步子域，未就绪时统一标记为暂不可用。 */
const ALL_HOST_SYNC_SCOPES: readonly SyncUnavailableScope[] = [
  'plugins',
  'skills.custom',
  'optional.botPersonas',
  'optional.routines',
  'optional.modelProviders',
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
  /** 可选：通往 agent-host 的 5 域同步读写桥接；未注入或未就绪时优雅降级。 */
  agentHost?: HostConfigSyncBridge
  log?: DesktopLocalSyncLogger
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

/** 识别 `optional` 域条目的子开关类型，用于精准回滚与删除过滤。 */
function optionalDomainKeyOf(itemId: string, value?: unknown): keyof SyncOptionalDomains | null {
  if (isRecord(value) && typeof value.kind === 'string') {
    if (value.kind === 'bot_persona') return 'botPersonas'
    if (value.kind === 'routine') return 'routines'
    if (value.kind === 'ssh_bookmark') return 'sshBookmarks'
    if (value.kind === 'model_provider') return 'modelProviders'
  }
  if (itemId.startsWith('bot-persona:')) return 'botPersonas'
  if (itemId.startsWith('routine:')) return 'routines'
  if (itemId.startsWith('ssh-bookmark:')) return 'sshBookmarks'
  if (itemId.startsWith('model-provider:')) return 'modelProviders'
  return null
}

/** 按稳定 id 更新或新增市场条目，并在出现不同 id 的同名冲突时跳过告警以防整批设置校验失败。 */
function upsertMarketEntryById<T extends { id: string; name: string }>(
  list: T[],
  entry: T,
  kind: 'mcp' | 'skill',
  log?: DesktopLocalSyncLogger,
): void {
  const existingIdx = list.findIndex((item) => item.id === entry.id)
  const nameConflict = list.find((item) => item.id !== entry.id && item.name === entry.name)
  if (nameConflict) {
    log?.warn(
      `Skipped synced ${kind} "${entry.id}" because name "${entry.name}" conflicts with local "${nameConflict.id}"`,
    )
    return
  }
  if (existingIdx >= 0) list[existingIdx] = entry
  else list.push(entry)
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

/** 读取用户自建 Workflow 定义文件（YAML/Markdown）。 */
async function readWorkflowsDir(dir: string): Promise<LocalWorkflowInput[]> {
  let entries: string[]
  try {
    entries = await readdir(dir)
  } catch {
    return []
  }
  const out: LocalWorkflowInput[] = []
  for (const name of entries) {
    if (!(name.endsWith('.yaml') || name.endsWith('.yml') || name.endsWith('.md'))) continue
    if (!SAFE_NAME_RE.test(name)) continue
    try {
      const content = await readFile(join(dir, name), 'utf8')
      const stem = name.replace(/\.(?:ya?ml|md)$/, '')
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

/** 根据便携设置变更集合构建合法的 `SettingsPatch`（仅触碰白名单键）。 */
function buildPortableSettingsPatch(
  current: Record<string, unknown>,
  portable: Record<string, unknown>,
): SettingsPatch {
  const next = applyPortableSettings(current, portable)
  const patch: Record<string, unknown> = {}
  const portableSet = new Set<string>(PORTABLE_SETTINGS_KEYS)

  for (const key of Object.keys(portable)) {
    if (!portableSet.has(key)) continue
    const dot = key.indexOf('.')
    if (dot < 0) {
      patch[key] = next[key]
      continue
    }
    const section = key.slice(0, dot)
    const field = key.slice(dot + 1)
    const nextSection = next[section]
    if (!isRecord(nextSection) || !Object.hasOwn(nextSection, field)) continue
    const bucket = isRecord(patch[section]) ? (patch[section] as Record<string, unknown>) : {}
    bucket[field] = nextSection[field]
    patch[section] = bucket
  }

  return patch as SettingsPatch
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
export class DesktopLocalSyncAdapter implements LocalSyncAdapter {
  private readonly themesDir: string
  private readonly commandsDir: string
  private readonly rolesDir: string
  private readonly workflowsDir: string

  constructor(private readonly deps: DesktopLocalSyncAdapterDeps) {
    this.themesDir = join(deps.userDataPath, 'themes')
    this.commandsDir = join(deps.userDataPath, 'commands')
    this.rolesDir = join(deps.userDataPath, 'roles')
    this.workflowsDir = join(deps.userDataPath, 'workflows')
  }

  async readLocalInput(): Promise<LocalSyncInput> {
    const file = this.deps.settings.get()
    const installedThemes = this.deps.themes?.state().installed ?? []
    const themes: LocalThemeInput[] = installedThemes
      .filter((entry) => !entry.plugin)
      .map((entry) => ({
        id: entry.id,
        theme: entry.theme,
      }))

    const [commands, roles, workflows, hostSnapshot] = await Promise.all([
      readMarkdownDir(this.commandsDir, 'command'),
      readMarkdownDir(this.rolesDir, 'role'),
      readWorkflowsDir(this.workflowsDir),
      this.deps.agentHost
        ? this.deps.agentHost.readSnapshot().catch((error: unknown) => {
            this.deps.log?.warn(
              `Failed to read agent-host sync snapshot, degrading gracefully: ${errorMessage(error)}`,
            )
            return null
          })
        : Promise.resolve(null),
    ])

    const sshBookmarks = this.deps.sshVault ? this.deps.sshVault.snapshot().servers : []
    const skillRefs = file.marketplace.skills.filter(
      (skill) => skill.source !== 'local' && skill.source !== 'plugin',
    )

    const unavailableScopes: readonly SyncUnavailableScope[] =
      hostSnapshot === null ? ALL_HOST_SYNC_SCOPES : hostSnapshot.unavailableScopes
    if (hostSnapshot === null) {
      if (this.deps.agentHost) {
        this.deps.log?.warn(
          'agent-host sync snapshot unavailable; skipping plugins, custom skills, Bots, Routines and model providers in this cycle',
        )
      }
    } else {
      for (const warning of hostSnapshot.warnings) {
        this.deps.log?.warn(warning)
      }
    }

    return {
      settings: file,
      themes,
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
        ...(hostSnapshot
          ? {
              botPersonas: hostSnapshot.botPersonas,
              routines: hostSnapshot.routines,
              modelProviders: hostSnapshot.modelProviders,
            }
          : {}),
      },
      ...(unavailableScopes.length > 0 ? { unavailableScopes } : {}),
    }
  }

  async applyRemoteChanges(batch: SyncApplyBatch): Promise<void> {
    const current = this.deps.settings.get()
    const settingsPatch: Record<string, unknown> = buildPortableSettingsPatch(
      current as unknown as Record<string, unknown>,
      batch.settings,
    ) as Record<string, unknown>

    let nextMcpServers: MarketServer[] | null = null
    let nextSkillRefs: MarketSkill[] | null = null
    let nextDisabledBuiltinSkills: string[] | null = null
    let nextKettuMcp: SettingsPatch['mcp'] | null = null
    let themesTouched = false

    const customSkillUpserts: HostSyncCustomSkillItem[] = []
    const customSkillDeletes: string[] = []
    const pluginUpserts: HostSyncPluginItem[] = []
    const pluginDeletes: string[] = []
    const botPersonaUpserts: HostSyncBotPersonaItem[] = []
    const botPersonaDeletes: string[] = []
    const routineUpserts: HostSyncRoutineItem[] = []
    const routineDeletes: string[] = []
    const modelProviderUpserts: HostSyncModelProviderItem[] = []
    const modelProviderDeletes: string[] = []
    const sshBookmarkDeletes: string[] = []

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
        if (themeItem.kind === 'custom' && THEME_ID.test(themeItem.id)) {
          await mkdir(this.themesDir, { recursive: true })
          await writeFileAtomic(
            join(this.themesDir, `${themeItem.id}.json`),
            `${JSON.stringify(themeItem.theme, null, 2)}\n`,
            FILE_MODE,
          )
          themesTouched = true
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
        await mkdir(this.workflowsDir, { recursive: true })
        await writeFileAtomic(
          join(this.workflowsDir, `${sanitizeFileStem(wf.id || wf.name)}.yaml`),
          wf.content,
          FILE_MODE,
        )
        continue
      }

      if (upsert.domain === 'mcp') {
        const mcpItem = upsert.value as PortableMcpItem
        if (mcpItem.kind === 'kettu_builtin') {
          nextKettuMcp = {
            kettu: {
              off: [...mcpItem.off],
              disabledGroups: [...mcpItem.disabledGroups],
              disabledTools: [...mcpItem.disabledTools],
            },
          }
        } else if (mcpItem.kind === 'server') {
          const list = ensureMcpServers()
          const nextEntry: MarketServer = {
            id: mcpItem.id,
            name: mcpItem.name,
            title: mcpItem.title,
            source: mcpItem.source,
            version: mcpItem.version,
            spec: structuredClone(mcpItem.spec),
            agents: mcpItem.agents === 'all' ? 'all' : [...mcpItem.agents],
            on: mcpItem.on,
            ...(mcpItem.run !== undefined ? { run: mcpItem.run } : {}),
            ...(mcpItem.toolsOff !== undefined ? { toolsOff: [...mcpItem.toolsOff] } : {}),
            ...(mcpItem.terminal !== undefined ? { terminal: mcpItem.terminal } : {}),
          }
          upsertMarketEntryById(list, nextEntry, 'mcp', this.deps.log)
        }
        continue
      }

      if (upsert.domain === 'skills') {
        const skillItem = upsert.value as PortableSkillItem
        if (skillItem.kind === 'builtin_disabled') {
          nextDisabledBuiltinSkills = [...skillItem.disabledBuiltinSkills]
        } else if (skillItem.kind === 'ref') {
          const list = ensureSkillRefs()
          const nextEntry: MarketSkill = {
            id: skillItem.id,
            name: skillItem.name,
            description: skillItem.description,
            source: skillItem.source,
            origin: skillItem.origin,
            version: skillItem.version,
            agents: skillItem.agents === 'all' ? 'all' : [...skillItem.agents],
            on: skillItem.on,
          }
          upsertMarketEntryById(list, nextEntry, 'skill', this.deps.log)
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
        }
        continue
      }

      if (upsert.domain === 'plugins') {
        const pluginItem = upsert.value as PortablePluginItem
        if (pluginItem && pluginItem.source) {
          pluginUpserts.push(toHostPluginItem(pluginItem))
        }
        continue
      }

      if (upsert.domain === 'optional') {
        const opt = upsert.value as PortableOptionalItem
        if (opt.kind === 'ssh_bookmark') {
          if (this.deps.sshVault) {
            await this.deps.sshVault.upsertServer(
              {
                id: opt.id,
                alias: opt.alias,
                host: opt.host,
                port: opt.port,
                username: opt.username,
                groups: opt.groups,
                tier: opt.tier,
                note: opt.note,
                ...(opt.jumpServerId ? { jumpServerId: opt.jumpServerId } : {}),
              },
              { preserveId: true, ...(opt.hostKey ? { hostKey: opt.hostKey } : {}) },
            )
          }
        } else if (opt.kind === 'bot_persona') {
          botPersonaUpserts.push(structuredClone(opt))
        } else if (opt.kind === 'routine') {
          // 无论上游载荷如何，适配器写入前再次兜底：本机新建恒为暂停态（不自动激活）。
          routineUpserts.push({ ...structuredClone(opt), enabled: false })
        } else if (opt.kind === 'model_provider') {
          modelProviderUpserts.push(structuredClone(opt))
        }
      }
    }

    for (const del of batch.deletes) {
      if (del.domain === 'themes' && THEME_ID.test(del.itemId)) {
        await rm(join(this.themesDir, `${del.itemId}.json`), { force: true }).catch(() => {})
        themesTouched = true
      } else if (del.domain === 'commands-roles') {
        const [kind, ...rest] = del.itemId.split(':')
        const stem = sanitizeFileStem(rest.join(':') || del.itemId)
        const dir = kind === 'role' ? this.rolesDir : this.commandsDir
        await rm(join(dir, `${stem}.md`), { force: true }).catch(() => {})
      } else if (del.domain === 'workflows') {
        const stem = sanitizeFileStem(del.itemId)
        await Promise.all([
          rm(join(this.workflowsDir, `${stem}.yaml`), { force: true }).catch(() => {}),
          rm(join(this.workflowsDir, `${stem}.yml`), { force: true }).catch(() => {}),
          rm(join(this.workflowsDir, `${stem}.md`), { force: true }).catch(() => {}),
        ])
      } else if (del.domain === 'mcp') {
        if (del.itemId === '_kettu-builtin' || del.itemId === 'kettu-builtin') continue
        const serverId = del.itemId.startsWith('server:')
          ? del.itemId.slice('server:'.length)
          : del.itemId
        const list = ensureMcpServers()
        // 绝不误删随插件自动注册的 MCP 服务器
        nextMcpServers = list.filter((s) => !(s.id === serverId && s.source !== 'plugin'))
      } else if (del.domain === 'skills') {
        if (del.itemId === '_builtin-disabled' || del.itemId === 'builtin-disabled') continue
        if (del.itemId.startsWith('custom:')) {
          const rawId = del.itemId.slice('custom:'.length)
          const normalizedId = normalizeLocalCustomSkillId(rawId)
          customSkillDeletes.push(normalizedId)
          const list = ensureSkillRefs()
          nextSkillRefs = list.filter(
            (s) => !(s.source === 'local' && (s.id === rawId || s.id === normalizedId)),
          )
        } else {
          const refId = del.itemId.startsWith('ref:') ? del.itemId.slice('ref:'.length) : del.itemId
          const list = ensureSkillRefs()
          // 绝不误删插件自带或本地托管自建 Skill
          nextSkillRefs = list.filter(
            (s) => !(s.id === refId && s.source !== 'plugin' && s.source !== 'local'),
          )
        }
      } else if (del.domain === 'plugins') {
        pluginDeletes.push(del.itemId)
      } else if (del.domain === 'optional') {
        if (del.itemId.startsWith('bot-persona:')) {
          botPersonaDeletes.push(del.itemId.slice('bot-persona:'.length))
        } else if (del.itemId.startsWith('routine:')) {
          routineDeletes.push(del.itemId.slice('routine:'.length))
        } else if (del.itemId.startsWith('model-provider:')) {
          modelProviderDeletes.push(del.itemId.slice('model-provider:'.length))
        } else if (del.itemId.startsWith('ssh-bookmark:')) {
          sshBookmarkDeletes.push(del.itemId.slice('ssh-bookmark:'.length))
        }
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
      } else {
        const stage1 = await this.deps.agentHost
          .applyChanges({ customSkillUpserts })
          .catch((error: unknown) => {
            this.deps.log?.warn(`Failed to write synced custom skills: ${errorMessage(error)}`)
            return null
          })
        if (!stage1) {
          this.deps.log?.warn(
            'agent-host unavailable while writing custom skills; skipped metadata update',
          )
        } else {
          for (const warning of stage1.warnings) this.deps.log?.warn(warning)
          if (stage1.appliedCustomSkills.length > 0) {
            const list = ensureSkillRefs()
            for (const applied of stage1.appliedCustomSkills) {
              const entry: MarketSkill = {
                id: applied.id,
                name: applied.name,
                description: applied.description,
                source: 'local',
                origin: applied.managedDir,
                version: null,
                agents: applied.agents === 'all' ? 'all' : [...applied.agents],
                on: applied.on,
              }
              upsertMarketEntryById(list, entry, 'skill', this.deps.log)
            }
            customSkillsTouched = true
          }
        }
      }
    }

    // 阶段 2：先提交主进程配置（settings / mcp / skills / themes / sshVault），
    // 避免与阶段 3 中 PluginsService.editSettings 修改 marketplace 发生覆写竞态。
    if (nextKettuMcp) settingsPatch.mcp = nextKettuMcp
    if (nextMcpServers || nextSkillRefs || nextDisabledBuiltinSkills) {
      settingsPatch.marketplace = {
        ...(nextMcpServers ? { mcp: nextMcpServers } : {}),
        ...(nextSkillRefs ? { skills: nextSkillRefs } : {}),
        ...(nextDisabledBuiltinSkills ? { disabledBuiltinSkills: nextDisabledBuiltinSkills } : {}),
      }
    }

    if (Object.keys(settingsPatch).length > 0) {
      this.deps.settings.update(settingsPatch)
    }
    if (themesTouched) {
      await this.deps.themes?.refresh().catch(() => {})
    }
    if (sshBookmarkDeletes.length > 0 && this.deps.sshVault) {
      await this.deps.sshVault.deleteServers(sshBookmarkDeletes).catch((error: unknown) => {
        this.deps.log?.warn(`Failed to delete synced SSH bookmarks: ${errorMessage(error)}`)
      })
    }

    // 阶段 3：将 plugins、bots、routines、modelProviders、customSkillDeletes 下发给 agent-host 落盘并广播刷新。
    const shouldSyncSkills =
      customSkillsTouched ||
      customSkillDeletes.length > 0 ||
      nextSkillRefs !== null ||
      nextDisabledBuiltinSkills !== null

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
      ...(shouldSyncSkills ? { syncSkills: true } : {}),
    }

    if (Object.keys(stage2Request).length > 0) {
      if (!this.deps.agentHost) {
        this.deps.log?.warn(
          'agent-host bridge unavailable; skipped applying host-managed sync changes',
        )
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
        } else {
          for (const warning of stage2.warnings) this.deps.log?.warn(warning)
        }
      }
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

    const currentRaw = await this.readLocalInput()
    const currentExported = exportPortableWorkspace(currentRaw, {
      optionalDomains: effectiveOptional,
    })
    const unavailableScopes = new Set<SyncUnavailableScope>(currentExported.unavailableScopes ?? [])

    const batch: SyncApplyBatch = {
      settings: restoreDomains.has('settings') ? snapshotState.settings : {},
      upserts: [],
      deletes: [],
    }

    const collectionDomains = [
      'themes',
      'skills',
      'mcp',
      'workflows',
      'commands-roles',
      'plugins',
      'optional',
    ] as const

    for (const domain of collectionDomains) {
      if (!restoreDomains.has(domain)) continue
      const targetMap = (snapshotState[domain] ?? {}) as Record<string, unknown>
      const currentMap = (currentExported[domain] ?? {}) as Record<string, unknown>

      // 1. 删除当前本机存在但快照中不存在的同步新增条目
      for (const [itemId, currentVal] of Object.entries(currentMap)) {
        if (domain === 'mcp' && itemId === '_kettu-builtin') continue
        if (domain === 'skills' && itemId === '_builtin-disabled') continue
        if (domain === 'plugins' && unavailableScopes.has('plugins')) continue
        if (
          domain === 'skills' &&
          itemId.startsWith('custom:') &&
          unavailableScopes.has('skills.custom')
        ) {
          continue
        }
        if (domain === 'optional') {
          const optKey = optionalDomainKeyOf(itemId, currentVal)
          if (!optKey || !effectiveOptional[optKey]) continue
          if (optKey === 'botPersonas' && unavailableScopes.has('optional.botPersonas')) continue
          if (optKey === 'routines' && unavailableScopes.has('optional.routines')) continue
          if (optKey === 'modelProviders' && unavailableScopes.has('optional.modelProviders')) {
            continue
          }
        }
        if (!Object.hasOwn(targetMap, itemId)) {
          batch.deletes.push({ domain, itemId })
        }
      }

      // 2. 还原快照中的全部条目
      for (const [itemId, value] of Object.entries(targetMap)) {
        if (domain === 'optional') {
          const optKey = optionalDomainKeyOf(itemId, value)
          if (optKey && !effectiveOptional[optKey]) continue
        }
        batch.upserts.push({ domain, itemId, value })
      }
    }

    await this.applyRemoteChanges(batch)
  }

  /**
   * 文本并发冲突选择「两份都保留」时，将远端版本另存为带冲突副本后缀的同目录文件，
   * 确保本机与远端版本均完整保留。
   */
  async writeConflictBothCopy(params: {
    domain: 'commands-roles' | 'workflows'
    itemId: string
    remoteValue: unknown
    remoteDeviceLabel: string
  }): Promise<void> {
    const suffix = sanitizeFileStem(`conflict-${params.remoteDeviceLabel || 'remote'}`).slice(0, 32)
    if (params.domain === 'commands-roles') {
      const item = params.remoteValue as Partial<PortableCommandRoleItem> | null
      if (!item || typeof item.content !== 'string') return
      const dir = item.kind === 'role' ? this.rolesDir : this.commandsDir
      const base = sanitizeFileStem(item.name || params.itemId.replace(/^(?:command|role):/, ''))
      await mkdir(dir, { recursive: true })
      await writeFileAtomic(join(dir, `${base}-${suffix}.md`), item.content, FILE_MODE)
      return
    }
    if (params.domain === 'workflows') {
      const wf = params.remoteValue as Partial<PortableWorkflowItem> | null
      if (!wf || typeof wf.content !== 'string') return
      const base = sanitizeFileStem(wf.id || wf.name || params.itemId)
      await mkdir(this.workflowsDir, { recursive: true })
      await writeFileAtomic(
        join(this.workflowsDir, `${base}-${suffix}.yaml`),
        wf.content,
        FILE_MODE,
      )
    }
  }
}
