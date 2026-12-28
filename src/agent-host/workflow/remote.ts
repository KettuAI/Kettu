// 跨主机 Workflow 步骤辅助模块：负责解析节点的目标主机与项目、挑选远端可用 Agent，
// 以及按任务权限策略生成远端创建会话所需的配置选项。

import path from 'node:path'
import { harnessOf, type AgentId } from '@shared/agents'
import type { BotToolItem, BotToolSet } from '@shared/bot-tools'
import type {
  HostBridgeCreateSessionParams,
  HostBridgeTarget,
  RemoteAgentCatalog,
} from '@shared/host-dispatch'
import type { FromSession } from '@shared/thread'
import { resolveWorkflowStepPermission, type TaskPermissionPolicy } from '@shared/permission-modes'
import {
  isLocalHostAlias,
  type BlockedReason,
  type StepPick,
  type StepTools,
  type WorkflowStep,
} from '@shared/workflow'
import { decodeProviderModelChoice } from '@shared/agent-providers'
import { fallbackOptionIds, normalizeFallbackEffort } from './host-agents'
import type { TaskRecord } from './model'
import { STEP_HARNESSES } from './picks'

/** 跨机远端会话在引擎内存索引中的复合键，避免多台主机偶发 sessionId 冲突。 */
export function remoteSessionKey(hostId: string, sessionId: string): string {
  return `${hostId}:${sessionId}`
}

/**
 * 按优先级解析步骤的目标主机与项目声明：
 * 本次任务 Pin > Workflow 级 Pin > YAML 节点声明。
 */
export function stepTargetSpecs(
  task: Pick<TaskRecord, 'pins'>,
  step: WorkflowStep,
  workflowPins: Record<string, StepPick>,
): { host: string | null; project: string | null } {
  const taskPin = task.pins[step.id]
  const wfPin = workflowPins[step.id]
  const host =
    taskPin?.host !== undefined
      ? taskPin.host
      : wfPin?.host !== undefined
        ? wfPin.host
        : (step.host ?? null)
  const project =
    taskPin?.project !== undefined
      ? taskPin.project
      : wfPin?.project !== undefined
        ? wfPin.project
        : (step.project ?? null)
  return {
    host: host?.trim() ? host.trim() : null,
    project: project?.trim() ? project.trim() : null,
  }
}

/** 判断主机引用是否指向本机（空值、local/self/this 别名，或匹配本机 ID/名称）。 */
export function isSelfHostRef(
  spec: string | null | undefined,
  selfHostId: string,
  selfHostName: string,
): boolean {
  if (isLocalHostAlias(spec)) return true
  const norm = spec!.trim().toLowerCase()
  if (selfHostId.trim() !== '' && norm === selfHostId.trim().toLowerCase()) return true
  if (selfHostName.trim() !== '' && norm === selfHostName.trim().toLowerCase()) return true
  return false
}

/** 在跨机目标快照列表中按 hostId 或名称（大小写不敏感）查找远端主机。 */
export function findRemoteTarget(
  targets: readonly HostBridgeTarget[],
  spec: string,
): HostBridgeTarget | null {
  const norm = spec.trim().toLowerCase()
  if (!norm) return null
  const byId = targets.find((t) => !t.self && t.hostId !== null && t.hostId.toLowerCase() === norm)
  if (byId) return byId
  return targets.find((t) => !t.self && t.name.trim().toLowerCase() === norm) ?? null
}

function basenameOf(filePath: string): string {
  const trimmed = filePath.replace(/[\\/]+$/, '')
  const sep = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'))
  return sep >= 0 ? trimmed.slice(sep + 1) : trimmed
}

function looksLikeAbsolutePath(value: string): boolean {
  return (
    value.startsWith('/') ||
    value.startsWith('~') ||
    /^[a-zA-Z]:[\\/]/.test(value) ||
    value.startsWith('\\\\')
  )
}

/**
 * Resolves the target project path on a remote host:
 * 1. Explicit `projectSpec`: match an exact path or case-insensitive project name/basename, or
 *    pass through an absolute path. Never fall back to `localProjectPath` or `null` when unmatched;
 *    return a `project_unknown` block so the step pauses instead of running in the wrong repository.
 * 2. Omitted `projectSpec`: match a remote project with the same basename as `localProjectPath`,
 *    or return `null` to use the remote host's default working directory.
 */
export function resolveRemoteProject(
  target: HostBridgeTarget,
  projectSpec: string | null,
  localProjectPath: string,
): { projectPath: string | null } | { blocked: BlockedReason } {
  const explicitProject = projectSpec?.trim() ?? ''
  if (explicitProject) {
    const exactPath = target.projects.find((p) => p.path === explicitProject)
    if (exactPath) return { projectPath: exactPath.path }
    const norm = explicitProject.toLowerCase()
    const byName = target.projects.find(
      (p) =>
        p.name.trim().toLowerCase() === norm || basenameOf(p.path).trim().toLowerCase() === norm,
    )
    if (byName) return { projectPath: byName.path }
    if (looksLikeAbsolutePath(explicitProject)) return { projectPath: explicitProject }
    return {
      blocked: {
        kind: 'project_unknown',
        host: target.name,
        project: explicitProject,
      },
    }
  }
  const localBase = path.basename(localProjectPath).trim().toLowerCase()
  if (localBase) {
    const matched = target.projects.find(
      (p) =>
        p.name.trim().toLowerCase() === localBase ||
        basenameOf(p.path).trim().toLowerCase() === localBase,
    )
    if (matched) return { projectPath: matched.path }
  }
  return { projectPath: null }
}

/**
 * 为远端步骤选择目标主机上的执行 Agent：
 * - 若有固定或指定 Agent，校验其存在性、Harness 兼容性与就绪状态。
 * - 若为 Auto 模式，优先匹配同 ID / 同 Harness 的就绪 Agent，其次选择首个就绪的可执行步骤 Agent。
 */
export function pickRemoteAgent(
  target: HostBridgeTarget,
  preferredAgentId: AgentId | null,
  pinned: StepPick | null,
): { pick: StepPick } | { blocked: BlockedReason } {
  const knownAgents = target.agents
  if (pinned) {
    if (!STEP_HARNESSES.has(harnessOf(pinned.agentId))) {
      return { blocked: { kind: 'unusable', agentId: pinned.agentId, why: 'harness' } }
    }
    if (knownAgents.length > 0) {
      const found = knownAgents.find((a) => a.id === pinned.agentId)
      if (!found) {
        return { blocked: { kind: 'unusable', agentId: pinned.agentId, why: 'removed' } }
      }
      if (!found.ready) {
        return { blocked: { kind: 'unusable', agentId: pinned.agentId, why: 'not_ready' } }
      }
    }
    return { pick: { ...pinned } }
  }

  const ready = knownAgents.filter((a) => a.ready && STEP_HARNESSES.has(a.harnessId))
  if (ready.length === 0) {
    return { blocked: { kind: 'no_agent' } }
  }
  const preferredHarness = preferredAgentId ? harnessOf(preferredAgentId) : null
  const chosen =
    (preferredAgentId ? ready.find((a) => a.id === preferredAgentId) : undefined) ??
    (preferredHarness ? ready.find((a) => a.harnessId === preferredHarness) : undefined) ??
    ready[0]!
  return {
    pick: {
      agentId: chosen.id,
      model: null,
      effort: null,
    },
  }
}

/** 根据远端步骤选定的 Agent、模型/推理强度及任务权限策略，组装远端创建会话的 options。 */
export function remoteSessionOptions(
  pick: StepPick,
  policy: TaskPermissionPolicy | null,
  catalog: RemoteAgentCatalog | null,
): Record<string, string | boolean> {
  const options: Record<string, string | boolean> = {}
  const fallback = fallbackOptionIds(pick.agentId)
  const catalogEntry = catalog?.agents.find((a) => a.id === pick.agentId)

  if (pick.model !== null) {
    options[fallback.model] = pick.model
  }
  if (pick.effort !== null && fallback.level !== null) {
    const isProviderModel = pick.model !== null && decodeProviderModelChoice(pick.model) !== null
    const normalized = normalizeFallbackEffort(pick.agentId, pick.effort, isProviderModel)
    if (normalized !== null) options[fallback.level] = normalized
  }
  if (pick.serviceTier) {
    options['service-tier'] = pick.serviceTier
  } else if (typeof pick.fast === 'boolean' && fallback.fast !== null) {
    options[fallback.fast] = pick.fast
  }

  const resolvedPermission = resolveWorkflowStepPermission({
    policy,
    targetAgentId: pick.agentId,
    allowFullAccess: catalogEntry?.offersFullAccess ?? true,
  })
  if (resolvedPermission.mode) {
    options[resolvedPermission.mode.optionId] = resolvedPermission.mode.value
  }

  return options
}

/**
 * Converts a workflow step's named skills and MCP servers into a closed `BotToolSet`
 * (`installed: false`) so a paired computer hands the remote step only what it names.
 */
export function stepToolSet(tools: StepTools): BotToolSet | null {
  const items: BotToolItem[] = [
    ...tools.skills.map((name): BotToolItem => ({
      kind: 'skill',
      id: name,
      name,
      source: 'local',
      byName: true,
    })),
    ...tools.mcp.map((name): BotToolItem => ({
      kind: 'mcp',
      id: name,
      name,
      source: 'manual',
      byName: true,
    })),
  ]
  return items.length > 0 ? { items, installed: false } : null
}

/** Resolves whether a workflow step runs locally or on a paired computer, or why it is blocked. */
export function resolveStepHostTarget(input: {
  task: Pick<TaskRecord, 'pins' | 'projectPath'>
  step: WorkflowStep
  workflowPins: Record<string, StepPick>
  hasRemote: boolean
  selfHostId: string
  selfHostName: string
  targets: readonly HostBridgeTarget[]
  fetchedAt: number
  now: number
  ttlMs: number
}):
  | { kind: 'local' }
  | { kind: 'blocked'; reason: BlockedReason; refresh?: boolean }
  | {
      kind: 'remote'
      target: HostBridgeTarget
      hostId: string
      hostName: string
      projectPath: string | null
    } {
  const specs = stepTargetSpecs(input.task, input.step, input.workflowPins)
  if (specs.host === null || isSelfHostRef(specs.host, input.selfHostId, input.selfHostName)) {
    return { kind: 'local' }
  }
  if (!input.hasRemote) {
    return { kind: 'blocked', reason: { kind: 'host_offline', host: specs.host, hostId: null } }
  }
  const target = findRemoteTarget(input.targets, specs.host)
  const stale = input.now - input.fetchedAt > input.ttlMs
  if (!target) {
    return {
      kind: 'blocked',
      reason: { kind: 'host_unknown', host: specs.host },
      refresh: stale || input.fetchedAt === 0,
    }
  }
  if (!target.online || !target.hostId) {
    return {
      kind: 'blocked',
      reason: { kind: 'host_offline', host: target.name, hostId: target.hostId },
      refresh: stale,
    }
  }
  const resolvedProject = resolveRemoteProject(target, specs.project, input.task.projectPath)
  if ('blocked' in resolvedProject) {
    return { kind: 'blocked', reason: resolvedProject.blocked, refresh: stale }
  }
  return {
    kind: 'remote',
    target,
    hostId: target.hostId,
    hostName: target.name,
    projectPath: resolvedProject.projectPath,
  }
}

/** Builds `sessions.create` params for a remote workflow step, including its named `BotToolSet`. */
export function buildRemoteCreateParams(input: {
  step: WorkflowStep
  pick: StepPick
  projectPath: string | null
  permission: TaskPermissionPolicy | null
  catalog: RemoteAgentCatalog | null
  promptText: string
  title: string
  selfHostId: string
  coordinatorName: string
  originSessionId: string
  from?: FromSession
}): HostBridgeCreateSessionParams {
  const { step, pick, projectPath, permission, catalog, promptText, title } = input
  const options = remoteSessionOptions(pick, permission, catalog)
  const tools = stepToolSet(step.tools)
  return {
    agentId: pick.agentId,
    projectPath,
    options,
    ...(permission?.level ? { permissionMode: permission.level } : {}),
    ...(step.allowedPaths && step.allowedPaths.length > 0
      ? { allowedPaths: [...step.allowedPaths] }
      : {}),
    prompt: [{ type: 'text' as const, text: promptText }],
    title,
    ...(step.role === undefined ? {} : { role: step.role }),
    remoteStartedBy: {
      hostId: input.selfHostId,
      hostName: input.coordinatorName,
      sessionId: input.originSessionId,
      ...(tools ? { tools } : {}),
    },
    ...(input.from ? { from: input.from } : {}),
  }
}
