// 手动跨机派发（#2581）的前端调用入口：
// 彻底移除旧版前端 localStorage 状态机，直接走主机侧统一调度内核 `sessions.dispatchRemote`，
// 由发起主机持久化追踪并在目标会话完结或失败时回传结果；此处仅负责发请求、同步会话目录及一键打开目标会话。

import type { SessionSummary } from '@shared/agent-host'
import type {
  ActiveCrossHostDelegation,
  CrossHostDelegationOutcomeDetail,
  ExecuteCrossHostDelegationInput,
} from '@shared/cross-host-delegation'
import {
  dispatchManualCrossHostDelegation,
  learnSessionHosts,
  markSessionLocal,
  sessionKey,
} from '@renderer/lib/host'
import { hostPath, onHost } from '@renderer/lib/host-paths'
import { useHostsStore } from '@renderer/stores/hosts'
import { useSessionsStore } from '@renderer/stores/sessions'
import { openSession } from '@renderer/stores/view'

export type {
  ActiveCrossHostDelegation,
  CrossHostDelegationOutcomeDetail,
  ExecuteCrossHostDelegationInput,
}

/**
 * Executes manual cross-host delegation through the origin session's host (`sessions.dispatchRemote`)
 * and registers the created target session in the renderer store for immediate one-click navigation.
 */
export function executeCrossHostDelegation(
  input: ExecuteCrossHostDelegationInput,
): Promise<{ delegationId: string; summary: SessionSummary }> {
  return dispatchManualCrossHostDelegation(input, {
    getSelfHostId: () => useHostsStore.getState().status?.self.hostId ?? null,
    upsertSession: (summary) => useSessionsStore.getState().upsert(summary),
  })
}

/**
 * Opens a delegated session in one click, preferring the live session summary when loaded or
 * reconstructing the qualified path for the target host from the persisted delegation record.
 */
export function openRemoteDelegatedSession(target: {
  targetHostId: string | null
  targetSessionId: string
  targetProjectPath: string | null
}): boolean {
  const scopedSessionId = sessionKey(target.targetHostId, target.targetSessionId)
  const existing = useSessionsStore.getState().byId[scopedSessionId]
  if (existing) {
    openSession(existing.id, existing.projectPath)
    return true
  }
  if (target.targetProjectPath === null) return false
  const rawProjectPath = hostPath(target.targetProjectPath)
  if (target.targetHostId !== null) {
    learnSessionHosts(target.targetHostId, [target.targetSessionId])
  } else {
    markSessionLocal(target.targetSessionId)
  }
  openSession(scopedSessionId, onHost(target.targetHostId, rawProjectPath))
  return true
}
