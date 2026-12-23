// agent-host 侧配置 E2EE 云同步桥接协调器：
// 统一聚合与下发 5 个由 agent-host 托管的同步域（plugins、skills.custom、optional.bots、
// optional.routines、optional.providers），保证内存态、磁盘落盘与渲染层广播实时一致，
// 且任一子模块异常时优雅降级，绝不拖垮其他已就绪域。

import type { Project, ProjectGroup } from '@shared/agent-host'
import {
  disambiguatedPortableProjectKey,
  normalizePortableProjectLabel,
  normalizePortableRepoId,
  portableProjectKeyForLabel,
  type HostSyncAppliedCustomSkill,
  type HostSyncApplyItemOutcome,
  type HostSyncApplyOutcomes,
  type HostSyncApplyRequest,
  type HostSyncApplyResult,
  type HostSyncMemoryEntry,
  type HostSyncDeletedMemory,
  type HostSyncProjectMetaItem,
  type HostSyncSnapshot,
  type SyncUnavailableScope,
} from '@shared/config-sync-bridge'
import type { MemoryLayer, MemoryScope } from '@shared/memory'
import { pluginProvider } from '@shared/plugin-additions'
import type { DeletedEntry } from './memory/builtin-driver'
import type { ProjectIcon } from '@shared/project-icon'
import type { ProjectScript } from '@shared/project-scripts'
import type { BotManager } from './bots/manager'
import type { MarketSkillsService } from './marketplace/skills'
import type { MemoryService } from './memory/service'
import {
  buildPortableProjectIdentities,
  readGitOriginRepoId,
  type PortableProjectIdentity,
} from './portable-project-key'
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
  bots: Pick<BotManager, 'exportPersonasForSync' | 'syncUpsertPersona' | 'syncDeletePersona'> &
    Partial<Pick<BotManager, 'hasSyncableBot'>>
  routines: Pick<RoutinesManager, 'listRawForSync' | 'syncUpsertTemplate' | 'syncDeleteTemplate'>
  providers: Pick<ProviderLibrary, 'list' | 'syncUpsertStructure' | 'syncRemoveStructure'>
  /** 可选：工作流库（提供插件工作流过滤列表，并在同步写入/删除工作流后刷新广播）。 */
  workflows?: Pick<WorkflowLibrary, 'pluginWorkflowIds' | 'syncRefresh'>
  /** Optional memory service: builtin layers sync under `memory`; routing config syncs under `settings`. */
  memory?: Pick<MemoryService, 'list' | 'syncUpsert' | 'syncDelete'> &
    Partial<
      Pick<MemoryService, 'isBuiltinLayer' | 'providersConfig' | 'syncApplyProviders' | 'deletions'>
    >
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
  /** Optional resolver returning a project's portable Git remote identity (defaults to reading `.git/config`). */
  resolveProjectRepoId?: (projectPath: string) => Promise<string | null> | string | null
  /** Gives a provider another id, with its key and what refers to it; rejects if it stays put. */
  moveProvider?: (fromId: string, toId: string) => Promise<void>
  /** Cleans up agent bindings, default selection, and managed terminal configs after a synced provider removal. */
  onProviderRemoved?: (providerId: string) => Promise<void> | void
  /** 自建 Skill 变更后触发终端软链同步、事件广播与会话技能库刷新。 */
  onCustomSkillsChanged?: () => Promise<void> | void
  /** 插件变更后等待脚本宿主就绪，确保界面状态实时一致。 */
  onPluginsChanged?: () => Promise<void> | void
  log?: (level: 'info' | 'warn' | 'error', message: string) => void
}

export {
  disambiguatedPortableProjectKey,
  normalizePortableProjectLabel,
  normalizePortableRepoId,
  portableProjectKeyForLabel,
}

type SyncProjectInput = Pick<
  Project,
  'path' | 'name' | 'archivedAt' | 'icon' | 'scripts' | 'pinnedAt' | 'groupId'
>

type ProjectIdentity = PortableProjectIdentity<SyncProjectInput>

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
        // What a plugin added comes and goes with it, on the computer it is installed on.
        .then(() => this.deps.providers.list().filter(({ id }) => pluginProvider(id) === null))
        .catch((error: unknown) => {
          unavailableScopes.push('optional.modelProviders')
          const msg = `Failed to read model providers for sync: ${errorMessage(error)}`
          warnings.push(msg)
          this.deps.log?.('warn', msg)
          return []
        }),
    ])

    let projectIdentities: ProjectIdentity[] | null = null
    const getProjectIdentities = async (): Promise<ProjectIdentity[]> => {
      if (projectIdentities === null) {
        projectIdentities = await this.buildProjectIdentities()
      }
      return projectIdentities
    }

    // 6. Export builtin-routed memory layers only (Global / Project / Bot); mark externally routed layers
    // unavailable so switching backends never tombstones synced builtin memories on other devices.
    const memories: HostSyncMemoryEntry[] = []
    const deletedMemories: HostSyncDeletedMemory[] = []
    const deletedIn = async (scope: MemoryScope): Promise<DeletedEntry[]> =>
      (await this.deps.memory?.deletions?.(scope)) ?? []
    const isBuiltinMemoryLayer = (layer: MemoryLayer): boolean =>
      this.deps.memory?.isBuiltinLayer ? this.deps.memory.isBuiltinLayer(layer) : true
    const memoryProviders = this.deps.memory?.providersConfig?.()
    if (this.deps.memory) {
      try {
        if (isBuiltinMemoryLayer('global')) {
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
          for (const entry of await deletedIn({ layer: 'global' })) {
            deletedMemories.push({ layer: 'global', ...entry })
          }
        } else {
          unavailableScopes.push('memory.global')
        }
        if (isBuiltinMemoryLayer('project')) {
          const identities = await getProjectIdentities()
          for (const identity of identities) {
            const projectKey = identity.activeKey
            if (!projectKey) continue
            const scope: MemoryScope = { layer: 'project', project: identity.project.path }
            const projEntries = await this.deps.memory.list(scope)
            for (const entry of await deletedIn(scope)) {
              deletedMemories.push({
                layer: 'project',
                ...entry,
                projectKey,
                ...(identity.repoId ? { repoId: identity.repoId } : {}),
              })
            }
            for (const entry of projEntries) {
              memories.push({
                kind: 'memory',
                layer: 'project',
                id: entry.id,
                projectKey,
                ...(identity.rawName ? { projectName: identity.rawName } : {}),
                ...(identity.rawFolder ? { folderName: identity.rawFolder } : {}),
                ...(identity.repoId ? { repoId: identity.repoId } : {}),
                title: entry.title,
                description: entry.description,
                body: entry.body,
                source: entry.source,
                updatedAt: entry.updatedAt,
              })
            }
          }
        } else {
          unavailableScopes.push('memory.project')
        }
        if (!isBuiltinMemoryLayer('bot') || unavailableScopes.includes('optional.botPersonas')) {
          unavailableScopes.push('memory.bot')
        } else {
          for (const persona of botPersonas) {
            const scope: MemoryScope = { layer: 'bot', botId: persona.bot.id }
            const botEntries = await this.deps.memory.list(scope)
            for (const entry of await deletedIn(scope)) {
              deletedMemories.push({ layer: 'bot', ...entry, botId: persona.bot.id })
            }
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
      const identities = await getProjectIdentities()
      for (const identity of identities) {
        const { project } = identity
        const key = identity.activeKey
        if (!key || seenKeys.has(key)) continue
        seenKeys.add(key)
        // Emit explicit `null` when no custom icon is set so removals propagate;
        // omit only when an image icon temporarily lacks hydrated image data.
        const syncIcon: ProjectIcon | null | undefined = project.icon
          ? project.icon.kind === 'image' && !project.icon.dataUrl
            ? undefined
            : { ...project.icon }
          : null
        // Emit explicit `null` when ungrouped so removals propagate; omit only when groupId cannot be resolved.
        const resolvedGroupName = project.groupId
          ? this.deps.listProjectGroups
            ? (groupNameById.get(project.groupId) ?? null)
            : undefined
          : null
        const scripts = project.scripts ? project.scripts.map((script) => ({ ...script })) : []
        projectMetas.push({
          kind: 'project_meta',
          key,
          name: project.name,
          ...(identity.rawFolder ? { folderName: identity.rawFolder } : {}),
          ...(identity.repoId ? { repoId: identity.repoId } : {}),
          ...(syncIcon !== undefined ? { icon: syncIcon } : {}),
          scripts,
          ...(project.pinnedAt !== undefined ? { pinnedAt: project.pinnedAt } : {}),
          ...(resolvedGroupName !== undefined ? { groupName: resolvedGroupName } : {}),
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
      deletedMemories,
      ...(memoryProviders ? { memoryProviders } : {}),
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
    const outcomes: HostSyncApplyOutcomes = {}
    let customSkillsTouched = false
    let pluginsTouched = false

    if (request.providerMoves && request.providerMoves.length > 0) {
      const moveOutcomes: HostSyncApplyItemOutcome[] = []
      for (const { fromId, toId } of request.providerMoves) {
        try {
          if (!this.deps.moveProvider) throw new Error('unsupported')
          await this.deps.moveProvider(fromId, toId)
          moveOutcomes.push({ status: 'applied' })
        } catch (error) {
          const reason = errorMessage(error)
          warnings.push(`Failed to move model provider "${fromId}": ${reason}`)
          moveOutcomes.push({ status: 'failed', reason })
        }
      }
      outcomes.providerMoves = moveOutcomes
    }

    // 1. 自建纯文本 Skill 落盘与清理
    if (request.customSkillUpserts && request.customSkillUpserts.length > 0) {
      const skillOutcomes: HostSyncApplyItemOutcome[] = []
      for (const skill of request.customSkillUpserts) {
        try {
          const applied = await this.deps.marketSkills.syncUpsertCustomSkill(skill)
          appliedCustomSkills.push(applied)
          customSkillsTouched = true
          skillOutcomes.push({ status: 'applied' })
        } catch (error) {
          const msg = `Failed to apply custom skill "${skill.id}": ${errorMessage(error)}`
          warnings.push(msg)
          this.deps.log?.('warn', msg)
          skillOutcomes.push({ status: 'failed', reason: errorMessage(error) })
        }
      }
      outcomes.customSkillUpserts = skillOutcomes
    }

    if (request.customSkillDeletes && request.customSkillDeletes.length > 0) {
      const skillDeleteOutcomes: HostSyncApplyItemOutcome[] = []
      for (const rawId of request.customSkillDeletes) {
        try {
          const removed = await this.deps.marketSkills.syncDeleteCustomSkill(rawId)
          if (removed) customSkillsTouched = true
          skillDeleteOutcomes.push({ status: 'applied' })
        } catch (error) {
          const reason = errorMessage(error)
          const msg = `Failed to delete custom skill "${rawId}": ${reason}`
          warnings.push(msg)
          this.deps.log?.('warn', msg)
          skillDeleteOutcomes.push({ status: 'failed', reason })
        }
      }
      outcomes.customSkillDeletes = skillDeleteOutcomes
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
    if (request.pluginUpserts && request.pluginUpserts.length > 0) {
      const pluginOutcomes: HostSyncApplyItemOutcome[] = []
      for (const plugin of request.pluginUpserts) {
        try {
          const res = await this.deps.plugins.syncUpsert(plugin)
          if (res.warning) warnings.push(res.warning)
          if (res.status !== 'skipped') {
            pluginsTouched = true
            pluginOutcomes.push({ status: 'applied' })
          } else {
            pluginOutcomes.push({ status: 'failed', reason: res.warning ?? 'skipped' })
          }
        } catch (error) {
          const msg = `Failed to apply synced plugin "${plugin.id}": ${errorMessage(error)}`
          warnings.push(msg)
          this.deps.log?.('warn', msg)
          pluginOutcomes.push({ status: 'failed', reason: errorMessage(error) })
        }
      }
      outcomes.pluginUpserts = pluginOutcomes
    }

    if (request.pluginDeletes && request.pluginDeletes.length > 0) {
      const pluginDeleteOutcomes: HostSyncApplyItemOutcome[] = []
      for (const stableId of request.pluginDeletes) {
        try {
          const res = await this.deps.plugins.syncRemove(stableId)
          if (res.warning) warnings.push(res.warning)
          if (res.removed) {
            pluginsTouched = true
            pluginDeleteOutcomes.push({ status: 'applied' })
          } else if (res.warning) {
            pluginDeleteOutcomes.push({ status: 'failed', reason: res.warning })
          } else {
            pluginDeleteOutcomes.push({ status: 'applied' })
          }
        } catch (error) {
          const reason = errorMessage(error)
          const msg = `Failed to remove synced plugin "${stableId}": ${reason}`
          warnings.push(msg)
          this.deps.log?.('warn', msg)
          pluginDeleteOutcomes.push({ status: 'failed', reason })
        }
      }
      outcomes.pluginDeletes = pluginDeleteOutcomes
    }

    if (pluginsTouched) {
      await Promise.resolve(this.deps.onPluginsChanged?.()).catch((error: unknown) => {
        const msg = `Failed to settle plugin scripts after sync: ${errorMessage(error)}`
        warnings.push(msg)
        this.deps.log?.('warn', msg)
      })
    }

    // 3. Bot 人设模板更新、新建与删除
    if (request.botUpserts && request.botUpserts.length > 0) {
      const botOutcomes: HostSyncApplyItemOutcome[] = []
      for (const persona of request.botUpserts) {
        try {
          const res = await this.deps.bots.syncUpsertPersona(persona)
          if (res.warning) warnings.push(res.warning)
          if (res.status === 'skipped') {
            botOutcomes.push({ status: 'failed', reason: res.warning ?? 'skipped' })
          } else {
            botOutcomes.push({ status: 'applied' })
          }
        } catch (error) {
          const msg = `Failed to apply synced Bot persona "${persona.id}": ${errorMessage(error)}`
          warnings.push(msg)
          this.deps.log?.('warn', msg)
          botOutcomes.push({ status: 'failed', reason: errorMessage(error) })
        }
      }
      outcomes.botUpserts = botOutcomes
    }

    if (request.botDeletes && request.botDeletes.length > 0) {
      const botDeleteOutcomes: HostSyncApplyItemOutcome[] = []
      for (const botId of request.botDeletes) {
        try {
          await this.deps.bots.syncDeletePersona(botId)
          botDeleteOutcomes.push({ status: 'applied' })
        } catch (error) {
          const reason = errorMessage(error)
          const msg = `Failed to delete synced Bot "${botId}": ${reason}`
          warnings.push(msg)
          this.deps.log?.('warn', msg)
          botDeleteOutcomes.push({ status: 'failed', reason })
        }
      }
      outcomes.botDeletes = botDeleteOutcomes
    }

    const needsProjectIdentities =
      (request.routineUpserts?.length ?? 0) > 0 ||
      (request.memoryUpserts?.length ?? 0) > 0 ||
      (request.memoryDeletes?.length ?? 0) > 0 ||
      (request.projectMetaUpserts?.length ?? 0) > 0
    const projectIdentities = needsProjectIdentities ? await this.buildProjectIdentities() : []

    // 4. Routines 定时任务模板更新、新建与删除
    const resolveProjectByName = (projectName: string): string | null =>
      this.matchLocalProjectByName(projectName, projectIdentities)

    if (request.routineUpserts && request.routineUpserts.length > 0) {
      const routineOutcomes: HostSyncApplyItemOutcome[] = []
      for (const routine of request.routineUpserts) {
        try {
          const res = await this.deps.routines.syncUpsertTemplate(routine, { resolveProjectByName })
          if (res.warning) warnings.push(res.warning)
          if (res.status === 'skipped') {
            routineOutcomes.push({ status: 'failed', reason: res.warning ?? 'skipped' })
          } else {
            routineOutcomes.push({ status: 'applied' })
          }
        } catch (error) {
          const msg = `Failed to apply synced routine "${routine.id}": ${errorMessage(error)}`
          warnings.push(msg)
          this.deps.log?.('warn', msg)
          routineOutcomes.push({ status: 'failed', reason: errorMessage(error) })
        }
      }
      outcomes.routineUpserts = routineOutcomes
    }

    if (request.routineDeletes && request.routineDeletes.length > 0) {
      const routineDeleteOutcomes: HostSyncApplyItemOutcome[] = []
      for (const routineId of request.routineDeletes) {
        try {
          await this.deps.routines.syncDeleteTemplate(routineId)
          routineDeleteOutcomes.push({ status: 'applied' })
        } catch (error) {
          const reason = errorMessage(error)
          const msg = `Failed to delete synced routine "${routineId}": ${reason}`
          warnings.push(msg)
          this.deps.log?.('warn', msg)
          routineDeleteOutcomes.push({ status: 'failed', reason })
        }
      }
      outcomes.routineDeletes = routineDeleteOutcomes
    }

    // 5. 模型服务商无 Key 结构更新、新建与删除
    if (request.providerUpserts && request.providerUpserts.length > 0) {
      const providerOutcomes: HostSyncApplyItemOutcome[] = []
      for (const provider of request.providerUpserts) {
        try {
          if (pluginProvider(provider.id)) throw new Error('It belongs to a plugin')
          const res = await this.deps.providers.syncUpsertStructure(provider)
          if (res.warning) warnings.push(res.warning)
          if (res.status === 'skipped') {
            providerOutcomes.push({ status: 'failed', reason: res.warning ?? 'skipped' })
          } else {
            providerOutcomes.push({ status: 'applied' })
          }
        } catch (error) {
          const msg = `Failed to apply synced model provider "${provider.id}": ${errorMessage(error)}`
          warnings.push(msg)
          this.deps.log?.('warn', msg)
          providerOutcomes.push({ status: 'failed', reason: errorMessage(error) })
        }
      }
      outcomes.providerUpserts = providerOutcomes
    }

    if (request.providerDeletes && request.providerDeletes.length > 0) {
      const providerDeleteOutcomes: HostSyncApplyItemOutcome[] = []
      for (const providerId of request.providerDeletes) {
        try {
          if (pluginProvider(providerId)) throw new Error('It belongs to a plugin')
          await this.deps.providers.syncRemoveStructure(providerId)
        } catch (error) {
          const reason = errorMessage(error)
          const msg = `Failed to delete synced model provider "${providerId}": ${reason}`
          warnings.push(msg)
          this.deps.log?.('warn', msg)
          providerDeleteOutcomes.push({ status: 'failed', reason })
          continue
        }
        providerDeleteOutcomes.push({ status: 'applied' })
        if (this.deps.onProviderRemoved) {
          try {
            await this.deps.onProviderRemoved(providerId)
          } catch (error) {
            const msg = `Failed to clean up bindings for deleted model provider "${providerId}": ${errorMessage(error)}`
            warnings.push(msg)
            this.deps.log?.('warn', msg)
          }
        }
      }
      outcomes.providerDeletes = providerDeleteOutcomes
    }

    // 6. Sync memory backend routing config (`settings` domain), then apply builtin memory upserts/deletes.
    if (request.memoryProviders && this.deps.memory?.syncApplyProviders) {
      try {
        await this.deps.memory.syncApplyProviders(request.memoryProviders)
      } catch (error) {
        const msg = `Failed to apply synced memory provider routing: ${errorMessage(error)}`
        warnings.push(msg)
        this.deps.log?.('warn', msg)
      }
    }

    const isBuiltinMemoryLayer = (layer: MemoryLayer): boolean =>
      this.deps.memory?.isBuiltinLayer ? this.deps.memory.isBuiltinLayer(layer) : true

    const botExistsCache = new Map<string, boolean>()
    const hasLocalBotForMemory = async (botId: string): Promise<boolean> => {
      if (!this.deps.bots.hasSyncableBot) return true
      const cached = botExistsCache.get(botId)
      if (cached !== undefined) return cached
      const exists = await this.deps.bots.hasSyncableBot(botId)
      botExistsCache.set(botId, exists)
      return exists
    }

    if (request.memoryUpserts && request.memoryUpserts.length > 0) {
      const memoryOutcomes: HostSyncApplyItemOutcome[] = []
      if (!this.deps.memory) {
        for (let i = 0; i < request.memoryUpserts.length; i++) {
          memoryOutcomes.push({ status: 'failed', reason: 'memory_unavailable' })
        }
      } else {
        for (const entry of request.memoryUpserts) {
          try {
            const scope = this.resolveMemoryScope(entry, projectIdentities)
            if (!scope) {
              memoryOutcomes.push({
                status: 'deferred',
                reason: entry.layer === 'project' ? 'unmapped_project' : 'unmapped_scope',
              })
              continue
            }
            if (!isBuiltinMemoryLayer(scope.layer)) {
              memoryOutcomes.push({
                status: 'deferred',
                reason: 'external_memory_backend',
              })
              continue
            }
            if (scope.layer === 'bot' && !(await hasLocalBotForMemory(scope.botId))) {
              memoryOutcomes.push({
                status: 'deferred',
                reason: 'unmapped_bot',
              })
              continue
            }
            await this.deps.memory.syncUpsert(scope, {
              id: entry.id,
              title: entry.title,
              description: entry.description,
              body: entry.body,
              source: entry.source,
              updatedAt: entry.updatedAt,
            })
            memoryOutcomes.push({ status: 'applied' })
          } catch (error) {
            const msg = `Failed to apply synced memory "${entry.id}": ${errorMessage(error)}`
            warnings.push(msg)
            this.deps.log?.('warn', msg)
            memoryOutcomes.push({ status: 'failed', reason: errorMessage(error) })
          }
        }
      }
      outcomes.memoryUpserts = memoryOutcomes
    }
    if (request.memoryDeletes && request.memoryDeletes.length > 0) {
      const memoryDeleteOutcomes: HostSyncApplyItemOutcome[] = []
      if (!this.deps.memory) {
        for (let i = 0; i < request.memoryDeletes.length; i++) {
          memoryDeleteOutcomes.push({ status: 'failed', reason: 'memory_unavailable' })
        }
      } else {
        for (const del of request.memoryDeletes) {
          try {
            const scope = this.resolveMemoryScope(del, projectIdentities)
            if (!scope) {
              memoryDeleteOutcomes.push({
                status: 'deferred',
                reason: del.layer === 'project' ? 'unmapped_project' : 'unmapped_scope',
              })
              continue
            }
            if (!isBuiltinMemoryLayer(scope.layer)) {
              memoryDeleteOutcomes.push({
                status: 'deferred',
                reason: 'external_memory_backend',
              })
              continue
            }
            if (scope.layer === 'bot' && !(await hasLocalBotForMemory(scope.botId))) {
              memoryDeleteOutcomes.push({
                status: 'deferred',
                reason: 'unmapped_bot',
              })
              continue
            }
            await this.deps.memory.syncDelete(scope, del.id)
            memoryDeleteOutcomes.push({ status: 'applied' })
          } catch (error) {
            const reason = errorMessage(error)
            const msg = `Failed to delete synced memory "${del.id}": ${reason}`
            warnings.push(msg)
            this.deps.log?.('warn', msg)
            memoryDeleteOutcomes.push({ status: 'failed', reason })
          }
        }
      }
      outcomes.memoryDeletes = memoryDeleteOutcomes
    }

    // 7. 跨机项目元数据（名称/图标/脚本/置顶）应用到本机同名项目
    if (request.projectMetaUpserts && request.projectMetaUpserts.length > 0) {
      const projectMetaOutcomes: HostSyncApplyItemOutcome[] = []
      if (!this.deps.applyProjectMeta) {
        for (let i = 0; i < request.projectMetaUpserts.length; i++) {
          projectMetaOutcomes.push({ status: 'deferred', reason: 'project_meta_unavailable' })
        }
      } else {
        for (const meta of request.projectMetaUpserts) {
          const matchedPath = this.matchLocalProject(
            {
              folderName: meta.folderName,
              projectName: meta.name,
              projectKey: meta.key,
              repoId: meta.repoId,
            },
            projectIdentities,
          )
          if (!matchedPath) {
            projectMetaOutcomes.push({ status: 'deferred', reason: 'unmapped_project' })
            continue
          }
          try {
            const incomingIcon =
              meta.icon?.kind === 'image' && !meta.icon.dataUrl ? undefined : meta.icon
            await this.deps.applyProjectMeta(matchedPath, {
              name: meta.name,
              ...(incomingIcon !== undefined ? { icon: incomingIcon } : {}),
              ...(meta.scripts !== undefined ? { scripts: meta.scripts } : {}),
              ...(meta.pinnedAt !== undefined ? { pinnedAt: meta.pinnedAt } : {}),
              ...(meta.groupName !== undefined ? { groupName: meta.groupName } : {}),
            })
            projectMetaOutcomes.push({ status: 'applied' })
          } catch (error) {
            const msg = `Failed to apply synced project metadata "${meta.key}": ${errorMessage(error)}`
            warnings.push(msg)
            this.deps.log?.('warn', msg)
            projectMetaOutcomes.push({ status: 'failed', reason: errorMessage(error) })
          }
        }
      }
      outcomes.projectMetaUpserts = projectMetaOutcomes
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

    return { appliedCustomSkills, warnings, outcomes }
  }

  private async resolveRepoId(projectPath: string): Promise<string | null> {
    if (this.deps.resolveProjectRepoId) {
      try {
        const raw = await this.deps.resolveProjectRepoId(projectPath)
        return raw ? normalizePortableRepoId(raw) : null
      } catch {
        return null
      }
    }
    return readGitOriginRepoId(projectPath)
  }

  private buildProjectIdentities(): Promise<ProjectIdentity[]> {
    const openProjects = this.deps.listProjects().filter((project) => project.archivedAt == null)
    return buildPortableProjectIdentities(openProjects, (projectPath) =>
      this.resolveRepoId(projectPath),
    )
  }

  private resolveMemoryScope(
    ref: {
      layer: 'global' | 'project' | 'bot'
      projectKey?: string | null
      projectName?: string | null
      folderName?: string | null
      repoId?: string | null
      botId?: string | null
    },
    identities: readonly ProjectIdentity[],
  ):
    | { layer: 'global' }
    | { layer: 'project'; project: string }
    | { layer: 'bot'; botId: string }
    | null {
    if (ref.layer === 'global') return { layer: 'global' }
    if (ref.layer === 'bot') {
      return ref.botId ? { layer: 'bot', botId: ref.botId } : null
    }
    const matchedPath = this.matchLocalProject(
      {
        folderName: ref.folderName,
        projectName: ref.projectName,
        projectKey: ref.projectKey,
        repoId: ref.repoId,
      },
      identities,
    )
    return matchedPath ? { layer: 'project', project: matchedPath } : null
  }

  /**
   * Resolves a portable project reference to a unique local unarchived project path.
   * Disambiguates shared folder basenames via Git repo identity, disambiguated projectKey, and
   * display name; returns `null` (deferring safely) whenever multiple candidates remain ambiguous.
   */
  private matchLocalProject(
    ref: {
      folderName?: string | null
      projectName?: string | null
      projectKey?: string | null
      repoId?: string | null
    },
    identities: readonly ProjectIdentity[],
  ): string | null {
    if (identities.length === 0) return null

    const normalizedRepo = ref.repoId ? normalizePortableRepoId(ref.repoId) : null
    const normalizedFolder = ref.folderName ? normalizePortableProjectLabel(ref.folderName) : ''
    const normalizedName = ref.projectName ? normalizePortableProjectLabel(ref.projectName) : ''
    const normalizedKey = ref.projectKey ? normalizePortableProjectLabel(ref.projectKey) : ''
    const refFolderBaseKey = normalizedFolder ? portableProjectKeyForLabel(normalizedFolder) : ''

    const compatible = normalizedRepo
      ? identities.filter((item) => !item.repoId || item.repoId === normalizedRepo)
      : identities
    if (compatible.length === 0) return null

    const pickUnique = (initial: readonly ProjectIdentity[]): string | null => {
      let candidates = initial
      if (candidates.length === 1) return candidates[0]!.project.path
      if (candidates.length === 0) return null
      if (normalizedRepo) {
        const byRepo = candidates.filter((item) => item.repoId === normalizedRepo)
        if (byRepo.length === 1) return byRepo[0]!.project.path
        if (byRepo.length > 1) candidates = byRepo
      }
      if (normalizedKey) {
        const byDisambig = candidates.filter((item) => item.disambiguatedKeys.has(normalizedKey))
        if (byDisambig.length === 1) return byDisambig[0]!.project.path
        if (byDisambig.length > 1) candidates = byDisambig
      }
      if (normalizedName) {
        const byName = candidates.filter((item) => item.normalizedName === normalizedName)
        if (byName.length === 1) return byName[0]!.project.path
      }
      return null
    }

    if (normalizedRepo) {
      const byRepo = compatible.filter((item) => item.repoId === normalizedRepo)
      if (byRepo.length > 0) {
        return pickUnique(byRepo)
      }
    }

    if (normalizedKey) {
      const byDisambiguated = compatible.filter((item) => item.disambiguatedKeys.has(normalizedKey))
      if (byDisambiguated.length > 0) {
        return pickUnique(byDisambiguated)
      }
    }

    const isDisambiguatedKey = Boolean(
      normalizedKey && refFolderBaseKey && normalizedKey !== refFolderBaseKey,
    )
    if (isDisambiguatedKey) {
      if (normalizedFolder && normalizedName && normalizedName !== normalizedFolder) {
        const byFolderAndName = compatible.filter(
          (item) =>
            item.normalizedFolder === normalizedFolder && item.normalizedName === normalizedName,
        )
        if (byFolderAndName.length === 1) return byFolderAndName[0]!.project.path
      }
      return null
    }

    if (normalizedFolder) {
      const byFolder = compatible.filter((item) => item.normalizedFolder === normalizedFolder)
      if (byFolder.length > 0) {
        return pickUnique(byFolder)
      }
    }

    if (normalizedKey) {
      const byKey = compatible.filter(
        (item) =>
          item.normalizedFolder === normalizedKey ||
          item.baseKey === normalizedKey ||
          item.activeKey === normalizedKey,
      )
      if (byKey.length > 0) {
        return pickUnique(byKey)
      }
    }

    if (normalizedName) {
      const byName = compatible.filter((item) => item.normalizedName === normalizedName)
      if (byName.length > 0) {
        return pickUnique(byName)
      }
    }

    for (const candidate of [normalizedFolder, normalizedName, normalizedKey]) {
      if (!candidate) continue
      const cross = compatible.filter(
        (item) => item.normalizedName === candidate || item.normalizedFolder === candidate,
      )
      if (cross.length > 0) {
        return pickUnique(cross)
      }
    }

    for (const candidate of [normalizedKey, normalizedFolder, normalizedName]) {
      if (!candidate) continue
      const matched = this.matchLocalProjectByName(candidate, compatible)
      if (matched) return matched
    }

    return null
  }

  /** Matches a portable project name or key to a unique local unarchived project, returning `null` if missing or ambiguous. */
  private matchLocalProjectByName(
    projectName: string,
    identities: readonly ProjectIdentity[],
  ): string | null {
    const target = normalizePortableProjectLabel(projectName)
    if (!target) return null

    const byName = identities.filter((item) => item.normalizedName === target)
    if (byName.length === 1) return byName[0]!.project.path
    if (byName.length > 1) return null

    const byFolder = identities.filter((item) => item.normalizedFolder === target)
    if (byFolder.length === 1) return byFolder[0]!.project.path
    if (byFolder.length > 1) return null

    const targetKey = portableProjectKeyForLabel(target)
    const byKey = identities.filter(
      (item) =>
        (item.activeKey.length > 0 &&
          (item.activeKey === target || item.activeKey === targetKey)) ||
        (item.baseKey.length > 0 && (item.baseKey === target || item.baseKey === targetKey)) ||
        item.disambiguatedKeys.has(target),
    )
    if (byKey.length === 1) return byKey[0]!.project.path
    if (byKey.length > 1) return null

    const byNameKey = identities.filter((item) => {
      const nameKey = portableProjectKeyForLabel(item.rawName)
      return nameKey.length > 0 && (nameKey === target || nameKey === targetKey)
    })
    return byNameKey.length === 1 ? byNameKey[0]!.project.path : null
  }
}
