// 手动跨机派发（#2581）的前端调用入口：
// 彻底移除旧版前端 localStorage 状态机，直接走主机侧统一调度内核 `sessions.dispatchRemote`，
// 由发起主机持久化追踪并在目标会话完结或失败时回传结果；此处仅负责发请求、同步会话目录及一键打开目标会话。

import type { SessionSummary } from '@shared/agent-host'
import type {
  ActiveCrossHostDelegation,
  CrossHostDelegationOutcomeDetail,
  ExecuteCrossHostDelegationInput,
} from '@shared/cross-host-delegation'
import type { Platform } from '@shared/platform'
import { hostAt, learnSessionHosts } from '@renderer/lib/host'
import { hostPath, onHost } from '@renderer/lib/host-paths'
import { i18n } from '@renderer/lib/i18n'
import { useSessionsStore } from '@renderer/stores/sessions'
import { openSession } from '@renderer/stores/view'

export type {
  ActiveCrossHostDelegation,
  CrossHostDelegationOutcomeDetail,
  ExecuteCrossHostDelegationInput,
}

/**
 * 通过发起会话所在主机的统一调度内核（`sessions.dispatchRemote`）执行手动跨机派发，
 * 并将创建出的目标会话同步注册到渲染层会话表，支持用户立刻一键跳转打开。
 */
export async function executeCrossHostDelegation(
  input: ExecuteCrossHostDelegationInput,
): Promise<{ delegationId: string; summary: SessionSummary }> {
  const promptText = input.promptText.trim()
  if (!promptText) {
    throw new Error(i18n.t('composer:crossHostDelegation.emptyTask'))
  }
  const rawProjectPath =
    input.targetProjectPath === null ? null : hostPath(input.targetProjectPath)
  const targetHostId =
    input.originHostId !== null && input.targetHostId === input.originHostId
      ? null
      : input.targetHostId
  const language = i18n.language || undefined
  const result = await hostAt(input.originHostId, 'sessions.dispatchRemote', {
    originSessionId: input.originSessionId,
    targetHostId,
    targetHostName: input.targetHostName,
    ...(input.targetHostPlatform
      ? { targetHostPlatform: input.targetHostPlatform as Platform }
      : {}),
    targetProjectPath: rawProjectPath,
    targetProjectName: input.targetProjectName,
    targetAgentId: input.targetAgentId,
    targetAgentName: input.targetAgentName,
    taskText: input.taskText,
    promptText,
    ...(input.mode ? { mode: input.mode } : {}),
    ...(input.worktree ? { worktree: true } : {}),
    ...(language ? { language } : {}),
  })

  // 将目标主机返回的原始路径统一转换为当前渲染层的限定路径并写入本地索引。
  const effectiveTargetHostId = input.targetHostId
  const rawSummaryPath = hostPath(result.summary.projectPath)
  const qualifiedSummary: SessionSummary =
    effectiveTargetHostId !== null
      ? { ...result.summary, projectPath: onHost(effectiveTargetHostId, rawSummaryPath) }
      : { ...result.summary, projectPath: rawSummaryPath }

  if (effectiveTargetHostId !== null) {
    learnSessionHosts(effectiveTargetHostId, [qualifiedSummary.id])
  }
  useSessionsStore.getState().upsert(qualifiedSummary)
  return { delegationId: result.delegationId, summary: qualifiedSummary }
}

/**
 * 一键打开远程派发出的目标会话：优先复用已加载的实时摘要，否则按持久化记录拼装限定路径打开。
 */
export function openRemoteDelegatedSession(target: {
  targetHostId: string | null
  targetSessionId: string
  targetProjectPath: string | null
}): boolean {
  const existing = useSessionsStore.getState().byId[target.targetSessionId]
  if (existing) {
    openSession(existing.id, existing.projectPath)
    return true
  }
  if (target.targetProjectPath === null) return false
  if (target.targetHostId !== null) {
    learnSessionHosts(target.targetHostId, [target.targetSessionId])
  }
  openSession(target.targetSessionId, onHost(target.targetHostId, target.targetProjectPath))
  return true
}
