// agent-host 侧配置 E2EE 云同步桥接协调器：
// 统一聚合与下发 5 个由 agent-host 托管的同步域（plugins、skills.custom、optional.bots、
// optional.routines、optional.providers），保证内存态、磁盘落盘与渲染层广播实时一致，
// 且任一子模块异常时优雅降级，绝不拖垮其他已就绪域。

import { createHash } from 'node:crypto'
import type { Project, ProjectGroup } from '@shared/agent-host'
import type {
  HostSyncAppliedCustomSkill,
  HostSyncApplyRequest,
  HostSyncApplyResult,
  HostSyncMemoryEntry,
  HostSyncProjectMetaItem,
  HostSyncSnapshot,
  SyncUnavailableScope,
} from '@shared/config-sync-bridge'
import type { ProjectIcon } from '@shared/project-icon'
import type { ProjectScript } from '@shared/project-scripts'
import type { BotManager } from './bots/manager'
import type { MarketSkillsService } from './marketplace/skills'
import type { MemoryService } from './memory/service'
import { folderName } from './paths'
import type { PluginsService } from './plugins/service'
import type { ProviderLibrary } from './providers/library'
import type { RoutinesManager } from './routines/manager'
import type { WorkflowLibrary } from './workflow/library'

export interface AgentHostSyncBridgeDeps {
  plugins: Pick<PluginsService, 'listForSync' | 'syncUpsert' | 'syncRemove'>
  marketSkills: Pick<
    MarketSkillsService,
    'exportCustomSkillsForSync' | 'syncUpsertCustomSkill' | 'syncDeleteCustomSkill' | 'sync'
  >
  bots: Pick<BotManager, 'exportPersonasForSync' | 'syncUpsertPersona' | 'syncDeletePersona'>
  routines: Pick<RoutinesManager, 'listRawForSync' | 'syncUpsertTemplate' | 'syncDeleteTemplate'>
  providers: Pick<ProviderLibrary, 'list' | 'syncUpsertStructure' | 'syncRemoveStructure'>
  /** 可选：工作流库（提供插件工作流过滤列表，并在同步写入/删除工作流后刷新广播）。 */
  workflows?: Pick<WorkflowLibrary, 'pluginWorkflowIds' | 'syncRefresh'>
  /** 可选：记忆服务（Layer 1 Global / Layer 2 Project / Layer 3 Bot 三层全量同步）。 */
  memory?: Pick<MemoryService, 'list' | 'syncUpsert' | 'syncDelete'>
  /** 返回当前本机已打开/登记的项目列表，用于 Routine、Memory 与项目元数据按项目名自动关联。 */
  listProjects: () => readonly Pick<
    Project,
    'path' | 'name' | 'archivedAt' | 'icon' | 'scripts' | 'pinnedAt' | 'groupId'
  >[]
  /** 可选：返回当前本机的侧栏项目分组列表，用于跨机同步项目所属分组名。 */
  listProjectGroups?: () => readonly ProjectGroup[]
  /** 可选：将跨机同步的项目元数据（图标、脚本、置顶状态、分组名）应用到本机已匹配项目。 */
  applyProjectMeta?: (
    projectPath: string,
    patch: {
      name?: string | null
      icon?: ProjectIcon | null
      scripts?: ProjectScript[]
      pinnedAt?: number | null
      groupName?: string | null
    },
  ) => Promise<void> | void
  /** 自建 Skill 变更后触发终端软链同步、事件广播与会话技能库刷新。 */
  onCustomSkillsChanged?: () => Promise<void> | void
  /** 插件变更后等待脚本宿主就绪，确保界面状态实时一致。 */
  onPluginsChanged?: () => Promise<void> | void
  log?: (level: 'info' | 'warn' | 'error', message: string) => void
}

const LEGACY_SAFE_ASCII_PROJECT_KEY_RE = /^[a-z0-9._-]+$/
const HAS_ASCII_ALNUM_RE = /[a-z0-9]/
// `project:<key>:<memoryId>` 经 `encodeSyncItemId` 编码后需保持 ≤128 字符可逆 `_e1_`：
// `_e1_`(4) + `project_3a`(10) + encoded(key) + `_3a`(3) + maxMemoryId(64) <= 128 => encoded(key) <= 47
const MAX_LEGACY_PROJECT_KEY_ENCODED_LEN = 47
const MAX_HASHED_PROJECT_PREFIX_LEN = 24
const PROJECT_KEY_HASH_HEX_LEN = 12

/** 将项目目录名或项目名规范化为跨平台一致的比较键（NFC + trim + lower）。 */
export function normalizePortableProjectLabel(raw: string): string {
  return raw.normalize('NFC').trim().toLowerCase()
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

/**
 * 基于规范化原始目录名/项目名（NFC + trim + lower）生成跨设备稳定、无碰撞、
 * 且严格契合 `isValidSyncItemId` 与可逆 `_e1_` 边界规范的 `projectKey`：
 * - 既有纯安全 ASCII 短键（如 `kettu`、`my-app`、`.github`）原样保留，兼容历史同步对象；
 * - 含非 ASCII/Unicode、空格、符号、`..` 或超长的名称生成 `<可读 ASCII 前缀>-<12 位 SHA-256>`
 *   （无可读 ASCII 字符时回落为 `p-<12 位 SHA-256>`）。
 */
export function portableProjectKeyForLabel(rawLabel: string): string {
  const normalized = normalizePortableProjectLabel(rawLabel)
  if (!normalized) return ''
  if (isLegacySafeAsciiProjectKey(normalized)) {
    return normalized
  }
  const hash = createHash('sha256')
    .update(normalized, 'utf8')
    .digest('hex')
    .slice(0, PROJECT_KEY_HASH_HEX_LEN)
  const prefix = normalized
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, MAX_HASHED_PROJECT_PREFIX_LEN)
    .replace(/-+$/g, '')
  return `${prefix || 'p'}-${hash}`
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * agent-host 侧同步桥接实现：封装 5 个真实 Store 的受控读写、容错降级与刷新触发。
 */
export class AgentHostSyncBridge {
  constructor(private readonly deps: AgentHostSyncBridgeDeps) {}

  /** 读取全部 5 个域的当前真实快照；单模块出错仅标记该子域为不可用，不影响其余域同步。 */
  async readSnapshot(): Promise<HostSyncSnapshot> {
    const unavailableScopes: SyncUnavailableScope[] = []
    const warnings: string[] = []

    const [plugins, customSkills, botPersonas, routines, modelProviders] = await Promise.all([
      this.deps.plugins.listForSync().catch((error: unknown) => {
        unavailableScopes.push('plugins')
        const msg = `Failed to read plugins for sync: ${errorMessage(error)}`
        warnings.push(msg)
        this.deps.log?.('warn', msg)
        return []
      }),
      this.deps.marketSkills.exportCustomSkillsForSync().catch((error: unknown) => {
        unavailableScopes.push('skills.custom')
        const msg = `Failed to read custom skills for sync: ${errorMessage(error)}`
        warnings.push(msg)
        this.deps.log?.('warn', msg)
        return []
      }),
      this.deps.bots.exportPersonasForSync().catch((error: unknown) => {
        unavailableScopes.push('optional.botPersonas')
        const msg = `Failed to read Bot personas for sync: ${errorMessage(error)}`
        warnings.push(msg)
        this.deps.log?.('warn', msg)
        return []
      }),
      this.deps.routines.listRawForSync().catch((error: unknown) => {
        unavailableScopes.push('optional.routines')
        const msg = `Failed to read routines for sync: ${errorMessage(error)}`
        warnings.push(msg)
        this.deps.log?.('warn', msg)
        return []
      }),
      Promise.resolve()
        .then(() => this.deps.providers.list())
        .catch((error: unknown) => {
          unavailableScopes.push('optional.modelProviders')
          const msg = `Failed to read model providers for sync: ${errorMessage(error)}`
          warnings.push(msg)
          this.deps.log?.('warn', msg)
          return []
        }),
    ])

    // 6. 读取三层记忆（Global / Project / Bot）
    const memories: HostSyncMemoryEntry[] = []
    if (this.deps.memory) {
      try {
        const globalEntries = await this.deps.memory.list({ layer: 'global' })
        for (const entry of globalEntries) {
          memories.push({
            kind: 'memory',
            layer: 'global',
            id: entry.id,
            title: entry.title,
            description: entry.description,
            body: entry.body,
            source: entry.source,
            updatedAt: entry.updatedAt,
          })
        }
        const openProjects = this.deps.listProjects().filter((p) => p.archivedAt == null)
        for (const project of openProjects) {
          const projectKey = this.portableProjectKey(project)
          if (!projectKey) continue
          const originalFolderName = folderName(project.path, process.platform)
            .normalize('NFC')
            .trim()
          const originalProjectName = project.name.normalize('NFC').trim()
          const projEntries = await this.deps.memory.list({
            layer: 'project',
            project: project.path,
          })
          for (const entry of projEntries) {
            memories.push({
              kind: 'memory',
              layer: 'project',
              id: entry.id,
              projectKey,
              ...(originalProjectName ? { projectName: originalProjectName } : {}),
              ...(originalFolderName ? { folderName: originalFolderName } : {}),
              title: entry.title,
              description: entry.description,
              body: entry.body,
              source: entry.source,
              updatedAt: entry.updatedAt,
            })
          }
        }
        for (const persona of botPersonas) {
          const botEntries = await this.deps.memory.list({
            layer: 'bot',
            botId: persona.bot.id,
          })
          for (const entry of botEntries) {
            memories.push({
              kind: 'memory',
              layer: 'bot',
              id: entry.id,
              botId: persona.bot.id,
              title: entry.title,
              description: entry.description,
              body: entry.body,
              source: entry.source,
              updatedAt: entry.updatedAt,
            })
          }
        }
      } catch (error: unknown) {
        unavailableScopes.push('memory')
        const msg = `Failed to read memories for sync: ${errorMessage(error)}`
        warnings.push(msg)
        this.deps.log?.('warn', msg)
      }
    }

    // 7. 读取跨机可移植项目元数据（图标、脚本、置顶顺序、分组名称，不含本机绝对路径）
    const projectMetas: HostSyncProjectMetaItem[] = []
    try {
      const seenKeys = new Set<string>()
      const groupNameById = new Map<string, string>()
      for (const group of this.deps.listProjectGroups?.() ?? []) {
        groupNameById.set(group.id, group.name)
      }
      for (const project of this.deps.listProjects()) {
        if (project.archivedAt != null) continue
        const key = this.portableProjectKey(project)
        if (!key || seenKeys.has(key)) continue
        seenKeys.add(key)
        const originalFolderName = folderName(project.path, process.platform)
          .normalize('NFC')
          .trim()
        const syncIcon =
          project.icon?.kind === 'image' && !project.icon.dataUrl ? undefined : project.icon
        const groupName = project.groupId ? groupNameById.get(project.groupId) : undefined
        projectMetas.push({
          kind: 'project_meta',
          key,
          name: project.name,
          ...(originalFolderName ? { folderName: originalFolderName } : {}),
          ...(syncIcon !== undefined ? { icon: syncIcon } : {}),
          ...(project.scripts && project.scripts.length > 0 ? { scripts: project.scripts } : {}),
          ...(project.pinnedAt !== undefined ? { pinnedAt: project.pinnedAt } : {}),
          ...(groupName ? { groupName } : {}),
        })
      }
    } catch (error: unknown) {
      unavailableScopes.push('tasksBoard')
      const msg = `Failed to read project metadata for sync: ${errorMessage(error)}`
      warnings.push(msg)
      this.deps.log?.('warn', msg)
    }

    const pluginWorkflowIds = this.deps.workflows
      ? this.deps.workflows.pluginWorkflowIds()
      : undefined

    return {
      plugins,
      customSkills,
      botPersonas,
      routines,
      modelProviders,
      memories,
      projectMetas,
      ...(pluginWorkflowIds && pluginWorkflowIds.length > 0 ? { pluginWorkflowIds } : {}),
      unavailableScopes,
      warnings,
    }
  }

  /** 将远端增量变更按域应用到真实 Store 并刷新实时事件；单条失败降级告警不阻断其余项。 */
  async applyChanges(request: HostSyncApplyRequest): Promise<HostSyncApplyResult> {
    const appliedCustomSkills: HostSyncAppliedCustomSkill[] = []
    const warnings: string[] = []
    let customSkillsTouched = false
    let pluginsTouched = false

    // 1. 自建纯文本 Skill 落盘与清理
    for (const skill of request.customSkillUpserts ?? []) {
      try {
        const applied = await this.deps.marketSkills.syncUpsertCustomSkill(skill)
        appliedCustomSkills.push(applied)
        customSkillsTouched = true
      } catch (error) {
        const msg = `Failed to apply custom skill "${skill.id}": ${errorMessage(error)}`
        warnings.push(msg)
        this.deps.log?.('warn', msg)
      }
    }

    for (const rawId of request.customSkillDeletes ?? []) {
      try {
        const removed = await this.deps.marketSkills.syncDeleteCustomSkill(rawId)
        if (removed) customSkillsTouched = true
      } catch (error) {
        const msg = `Failed to delete custom skill "${rawId}": ${errorMessage(error)}`
        warnings.push(msg)
        this.deps.log?.('warn', msg)
      }
    }

    if (customSkillsTouched || request.syncSkills) {
      try {
        await this.deps.marketSkills.sync()
        await this.deps.onCustomSkillsChanged?.()
      } catch (error) {
        const msg = `Failed to refresh skills after sync: ${errorMessage(error)}`
        warnings.push(msg)
        this.deps.log?.('warn', msg)
      }
    }

    // 2. 插件更新、安装与卸载
    for (const plugin of request.pluginUpserts ?? []) {
      try {
        const res = await this.deps.plugins.syncUpsert(plugin)
        if (res.warning) warnings.push(res.warning)
        if (res.status !== 'skipped') pluginsTouched = true
      } catch (error) {
        const msg = `Failed to apply synced plugin "${plugin.id}": ${errorMessage(error)}`
        warnings.push(msg)
        this.deps.log?.('warn', msg)
      }
    }

    for (const stableId of request.pluginDeletes ?? []) {
      try {
        const res = await this.deps.plugins.syncRemove(stableId)
        if (res.warning) warnings.push(res.warning)
        if (res.removed) pluginsTouched = true
      } catch (error) {
        const msg = `Failed to remove synced plugin "${stableId}": ${errorMessage(error)}`
        warnings.push(msg)
        this.deps.log?.('warn', msg)
      }
    }

    if (pluginsTouched) {
      await Promise.resolve(this.deps.onPluginsChanged?.()).catch((error: unknown) => {
        const msg = `Failed to settle plugin scripts after sync: ${errorMessage(error)}`
        warnings.push(msg)
        this.deps.log?.('warn', msg)
      })
    }

    // 3. Bot 人设模板更新、新建与删除
    for (const persona of request.botUpserts ?? []) {
      try {
        const res = await this.deps.bots.syncUpsertPersona(persona)
        if (res.warning) warnings.push(res.warning)
      } catch (error) {
        const msg = `Failed to apply synced Bot persona "${persona.id}": ${errorMessage(error)}`
        warnings.push(msg)
        this.deps.log?.('warn', msg)
      }
    }

    for (const botId of request.botDeletes ?? []) {
      try {
        await this.deps.bots.syncDeletePersona(botId)
      } catch (error) {
        const msg = `Failed to delete synced Bot "${botId}": ${errorMessage(error)}`
        warnings.push(msg)
        this.deps.log?.('warn', msg)
      }
    }

    // 4. Routines 定时任务模板更新、新建与删除
    const resolveProjectByName = (projectName: string): string | null =>
      this.matchLocalProjectByName(projectName)

    for (const routine of request.routineUpserts ?? []) {
      try {
        const res = await this.deps.routines.syncUpsertTemplate(routine, { resolveProjectByName })
        if (res.warning) warnings.push(res.warning)
      } catch (error) {
        const msg = `Failed to apply synced routine "${routine.id}": ${errorMessage(error)}`
        warnings.push(msg)
        this.deps.log?.('warn', msg)
      }
    }

    for (const routineId of request.routineDeletes ?? []) {
      try {
        await this.deps.routines.syncDeleteTemplate(routineId)
      } catch (error) {
        const msg = `Failed to delete synced routine "${routineId}": ${errorMessage(error)}`
        warnings.push(msg)
        this.deps.log?.('warn', msg)
      }
    }

    // 5. 模型服务商无 Key 结构更新、新建与删除
    for (const provider of request.providerUpserts ?? []) {
      try {
        const res = await this.deps.providers.syncUpsertStructure(provider)
        if (res.warning) warnings.push(res.warning)
      } catch (error) {
        const msg = `Failed to apply synced model provider "${provider.id}": ${errorMessage(error)}`
        warnings.push(msg)
        this.deps.log?.('warn', msg)
      }
    }

    for (const providerId of request.providerDeletes ?? []) {
      try {
        await this.deps.providers.syncRemoveStructure(providerId)
      } catch (error) {
        const msg = `Failed to delete synced model provider "${providerId}": ${errorMessage(error)}`
        warnings.push(msg)
        this.deps.log?.('warn', msg)
      }
    }

    // 6. 记忆条目（Global / Project / Bot）同步写入与删除
    if (this.deps.memory) {
      for (const entry of request.memoryUpserts ?? []) {
        try {
          const scope = this.resolveMemoryScope(entry)
          if (!scope) continue
          await this.deps.memory.syncUpsert(scope, {
            id: entry.id,
            title: entry.title,
            description: entry.description,
            body: entry.body,
            source: entry.source,
            updatedAt: entry.updatedAt,
          })
        } catch (error) {
          const msg = `Failed to apply synced memory "${entry.id}": ${errorMessage(error)}`
          warnings.push(msg)
          this.deps.log?.('warn', msg)
        }
      }
      for (const del of request.memoryDeletes ?? []) {
        try {
          const scope = this.resolveMemoryScope(del)
          if (!scope) continue
          await this.deps.memory.syncDelete(scope, del.id)
        } catch (error) {
          const msg = `Failed to delete synced memory "${del.id}": ${errorMessage(error)}`
          warnings.push(msg)
          this.deps.log?.('warn', msg)
        }
      }
    }

    // 7. 跨机项目元数据（名称/图标/脚本/置顶）应用到本机同名项目
    if (this.deps.applyProjectMeta) {
      for (const meta of request.projectMetaUpserts ?? []) {
        const matchedPath = this.matchLocalProject({
          folderName: meta.folderName,
          projectName: meta.name,
          projectKey: meta.key,
        })
        if (!matchedPath) continue
        try {
          await this.deps.applyProjectMeta(matchedPath, {
            name: meta.name,
            ...(meta.icon !== undefined ? { icon: meta.icon } : {}),
            ...(meta.scripts !== undefined ? { scripts: meta.scripts } : {}),
            ...(meta.pinnedAt !== undefined ? { pinnedAt: meta.pinnedAt } : {}),
            ...(meta.groupName !== undefined ? { groupName: meta.groupName } : {}),
          })
        } catch (error) {
          const msg = `Failed to apply synced project metadata "${meta.key}": ${errorMessage(error)}`
          warnings.push(msg)
          this.deps.log?.('warn', msg)
        }
      }
    }

    // 8. 同步写入或删除用户工作流后清理元数据并广播刷新 WorkflowLibrary
    if (
      (request.refreshWorkflows ||
        (request.workflowDeletes && request.workflowDeletes.length > 0)) &&
      this.deps.workflows
    ) {
      try {
        await this.deps.workflows.syncRefresh(request.workflowDeletes ?? [])
      } catch (error) {
        const msg = `Failed to refresh workflows after sync: ${errorMessage(error)}`
        warnings.push(msg)
        this.deps.log?.('warn', msg)
      }
    }

    return { appliedCustomSkills, warnings }
  }

  private portableProjectKey(project: Pick<Project, 'path' | 'name'>): string {
    const base =
      folderName(project.path, process.platform).normalize('NFC').trim() ||
      project.name.normalize('NFC').trim()
    return portableProjectKeyForLabel(base)
  }

  private resolveMemoryScope(ref: {
    layer: 'global' | 'project' | 'bot'
    projectKey?: string | null
    projectName?: string | null
    folderName?: string | null
    botId?: string | null
  }):
    | { layer: 'global' }
    | { layer: 'project'; project: string }
    | { layer: 'bot'; botId: string }
    | null {
    if (ref.layer === 'global') return { layer: 'global' }
    if (ref.layer === 'bot') {
      return ref.botId ? { layer: 'bot', botId: ref.botId } : null
    }
    const matchedPath = this.matchLocalProject({
      folderName: ref.folderName,
      projectName: ref.projectName,
      projectKey: ref.projectKey,
    })
    return matchedPath ? { layer: 'project', project: matchedPath } : null
  }

  /**
   * 解析跨机项目引用：优先按原始目录基名与原始项目名（NFC + trim + lower）精确比对，
   * 未命中时再按同一 `portableProjectKey()` 规则兜底匹配（兼容仅含 Key 的删除墓碑与历史载荷）。
   */
  private matchLocalProject(ref: {
    folderName?: string | null
    projectName?: string | null
    projectKey?: string | null
  }): string | null {
    const openProjects = this.deps.listProjects().filter((project) => project.archivedAt == null)
    if (openProjects.length === 0) return null

    const normalizedFolder = ref.folderName ? normalizePortableProjectLabel(ref.folderName) : ''
    const normalizedName = ref.projectName ? normalizePortableProjectLabel(ref.projectName) : ''
    const normalizedKey = ref.projectKey ? normalizePortableProjectLabel(ref.projectKey) : ''

    if (normalizedFolder) {
      const byFolder = openProjects.find(
        (project) =>
          normalizePortableProjectLabel(folderName(project.path, process.platform)) ===
          normalizedFolder,
      )
      if (byFolder) return byFolder.path
    }

    if (normalizedKey) {
      const byKey = openProjects.find(
        (project) =>
          normalizePortableProjectLabel(folderName(project.path, process.platform)) ===
            normalizedKey || this.portableProjectKey(project) === normalizedKey,
      )
      if (byKey) return byKey.path
    }

    if (normalizedName) {
      const byName = openProjects.find(
        (project) => normalizePortableProjectLabel(project.name) === normalizedName,
      )
      if (byName) return byName.path
    }

    for (const candidate of [normalizedFolder, normalizedName, normalizedKey]) {
      if (!candidate) continue
      const cross = openProjects.find(
        (project) =>
          normalizePortableProjectLabel(project.name) === candidate ||
          normalizePortableProjectLabel(folderName(project.path, process.platform)) === candidate,
      )
      if (cross) return cross.path
    }

    for (const candidate of [normalizedKey, normalizedFolder, normalizedName]) {
      if (!candidate) continue
      const matched = this.matchLocalProjectByName(candidate)
      if (matched) return matched
    }

    return null
  }

  /** 根据跨机项目名或 portableProjectKey 匹配本机已打开的同名未归档项目路径；若未命中则返回 null 留空待本机绑定。 */
  private matchLocalProjectByName(projectName: string): string | null {
    const target = normalizePortableProjectLabel(projectName)
    if (!target) return null
    const openProjects = this.deps.listProjects().filter((project) => project.archivedAt == null)
    const exact = openProjects.find(
      (project) =>
        normalizePortableProjectLabel(project.name) === target ||
        normalizePortableProjectLabel(folderName(project.path, process.platform)) === target,
    )
    if (exact) return exact.path

    const targetKey = portableProjectKeyForLabel(target)
    const byKey = openProjects.find((project) => {
      const key = this.portableProjectKey(project)
      return key.length > 0 && (key === target || key === targetKey)
    })
    if (byKey) return byKey.path

    const byNameKey = openProjects.find((project) => {
      const nameKey = portableProjectKeyForLabel(project.name)
      return nameKey.length > 0 && (nameKey === target || nameKey === targetKey)
    })
    return byNameKey?.path ?? null
  }
}
