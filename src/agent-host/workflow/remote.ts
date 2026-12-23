// 跨主机 Workflow 步骤辅助模块：负责解析节点的目标主机与项目、挑选远端可用 Agent，
// 以及按任务权限策略生成远端创建会话所需的配置选项。

import path from 'node:path'
import { harnessOf, type AgentId } from '@shared/agents'
import type { HostBridgeTarget, RemoteAgentCatalog } from '@shared/host-dispatch'
import { resolveWorkflowStepPermission, type TaskPermissionPolicy } from '@shared/permission-modes'
import {
  isLocalHostAlias,
  type BlockedReason,
  type StepPick,
  type WorkflowStep,
} from '@shared/workflow'
import { fallbackOptionIds } from './host-agents'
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
    options[fallback.level] = pick.effort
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
