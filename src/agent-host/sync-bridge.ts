// agent-host 侧配置 E2EE 云同步桥接协调器：
// 统一聚合与下发 5 个由 agent-host 托管的同步域（plugins、skills.custom、optional.bots、
// optional.routines、optional.providers），保证内存态、磁盘落盘与渲染层广播实时一致，
// 且任一子模块异常时优雅降级，绝不拖垮其他已就绪域。

import type { Project } from '@shared/agent-host'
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

export interface AgentHostSyncBridgeDeps {
  plugins: Pick<PluginsService, 'listForSync' | 'syncUpsert' | 'syncRemove'>
  marketSkills: Pick<
    MarketSkillsService,
    'exportCustomSkillsForSync' | 'syncUpsertCustomSkill' | 'syncDeleteCustomSkill' | 'sync'
  >
  bots: Pick<BotManager, 'exportPersonasForSync' | 'syncUpsertPersona' | 'syncDeletePersona'>
  routines: Pick<RoutinesManager, 'listRawForSync' | 'syncUpsertTemplate' | 'syncDeleteTemplate'>
  providers: Pick<ProviderLibrary, 'list' | 'syncUpsertStructure' | 'syncRemoveStructure'>
  /** 可选：记忆服务（Layer 1 Global / Layer 2 Project / Layer 3 Bot 三层全量同步）。 */
  memory?: Pick<MemoryService, 'list' | 'syncUpsert' | 'syncDelete'>
  /** 返回当前本机已打开/登记的项目列表，用于 Routine、Memory 与项目元数据按项目名自动关联。 */
  listProjects: () => readonly Pick<
    Project,
    'path' | 'name' | 'archivedAt' | 'icon' | 'scripts' | 'pinnedAt'
  >[]
  /** 可选：将跨机同步的项目元数据（图标、脚本、置顶状态）应用到本机已匹配项目。 */
  applyProjectMeta?: (
    projectPath: string,
    patch: {
      name?: string | null
      icon?: ProjectIcon | null
      scripts?: ProjectScript[]
      pinnedAt?: number | null
    },
  ) => Promise<void> | void
  /** 自建 Skill 变更后触发终端软链同步、事件广播与会话技能库刷新。 */
  onCustomSkillsChanged?: () => Promise<void> | void
  /** 插件变更后等待脚本宿主就绪，确保界面状态实时一致。 */
  onPluginsChanged?: () => Promise<void> | void
  log?: (level: 'info' | 'warn' | 'error', message: string) => void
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

    // 7. 读取跨机可移植项目元数据（图标、脚本、置顶顺序，不含本机绝对路径）
    const projectMetas: HostSyncProjectMetaItem[] = []
    try {
      const seenKeys = new Set<string>()
      for (const project of this.deps.listProjects()) {
        if (project.archivedAt != null) continue
        const key = this.portableProjectKey(project)
        if (!key || seenKeys.has(key)) continue
        seenKeys.add(key)
        projectMetas.push({
          kind: 'project_meta',
          key,
          name: project.name,
          ...(project.icon !== undefined ? { icon: project.icon } : {}),
          ...(project.scripts && project.scripts.length > 0 ? { scripts: project.scripts } : {}),
          ...(project.pinnedAt !== undefined ? { pinnedAt: project.pinnedAt } : {}),
        })
      }
    } catch (error: unknown) {
      unavailableScopes.push('tasksBoard')
      const msg = `Failed to read project metadata for sync: ${errorMessage(error)}`
      warnings.push(msg)
      this.deps.log?.('warn', msg)
    }

    return {
      plugins,
      customSkills,
      botPersonas,
      routines,
      modelProviders,
      memories,
      projectMetas,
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
        const matchedPath =
          this.matchLocalProjectByName(meta.key) ?? this.matchLocalProjectByName(meta.name)
        if (!matchedPath) continue
        try {
          await this.deps.applyProjectMeta(matchedPath, {
            name: meta.name,
            ...(meta.icon !== undefined ? { icon: meta.icon } : {}),
            ...(meta.scripts !== undefined ? { scripts: meta.scripts } : {}),
            ...(meta.pinnedAt !== undefined ? { pinnedAt: meta.pinnedAt } : {}),
          })
        } catch (error) {
          const msg = `Failed to apply synced project metadata "${meta.key}": ${errorMessage(error)}`
          warnings.push(msg)
          this.deps.log?.('warn', msg)
        }
      }
    }

    return { appliedCustomSkills, warnings }
  }

  private portableProjectKey(project: Pick<Project, 'path' | 'name'>): string {
    const base = folderName(project.path, process.platform).trim() || project.name.trim()
    return base.toLowerCase().replace(/[^a-z0-9._-]+/g, '-')
  }

  private resolveMemoryScope(ref: {
    layer: 'global' | 'project' | 'bot'
    projectKey?: string | null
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
    if (!ref.projectKey) return null
    const matchedPath = this.matchLocalProjectByName(ref.projectKey)
    return matchedPath ? { layer: 'project', project: matchedPath } : null
  }

  /** 根据跨机项目名匹配本机已打开的同名未归档项目路径；若未命中则返回 null 留空待本机绑定。 */
  private matchLocalProjectByName(projectName: string): string | null {
    const target = projectName.trim().toLowerCase()
    if (!target) return null
    const openProjects = this.deps.listProjects().filter((project) => project.archivedAt == null)
    const exact = openProjects.find(
      (project) =>
        project.name.trim().toLowerCase() === target ||
        folderName(project.path, process.platform).trim().toLowerCase() === target,
    )
    return exact?.path ?? null
  }
}
