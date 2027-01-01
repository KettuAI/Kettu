// A Routine as cloud sync brings it: a template of the routine on another computer, which never
// turns one on here and keeps what only this computer has, as its project and the session it runs in.

import { isAgentId } from '@shared/agents'
import { withLocalAgentChoice, type HostSyncRoutineItem } from '@shared/config-sync-bridge'
import { receiveKeptRuns, receiveNewKeptRuns } from '@shared/kept-runs'
import { isWorkflowPermissionMode } from '@shared/permission-modes'
import {
  DEFAULT_ROUTINE_REPORT_POLICY,
  isKeptRunSessions,
  isPermissionScope,
  isRoutineReportPolicy,
  isSchedule,
  isTimeLimit,
  revisedAt,
  ROUTINE_ID,
  type Routine,
} from '@shared/routines'
import { syncedHold, withHold } from '@shared/routine-hold'
import { withoutWait } from '@shared/routine-wait'
import type { AgentId } from '@shared/thread'
import { routineName } from './helpers'

/** Whether a synced item has every field a routine needs. */
export function isSyncedRoutineItem(item: HostSyncRoutineItem): boolean {
  return (
    typeof item.id === 'string' &&
    ROUTINE_ID.test(item.id) &&
    isAgentId(item.agentId) &&
    typeof item.prompt === 'string' &&
    !!item.trigger &&
    item.trigger.kind === 'schedule' &&
    isSchedule(item.trigger.schedule) &&
    isPermissionScope(item.scope) &&
    isTimeLimit(item.timeLimitMinutes) &&
    isKeptRunSessions(item.keptRunSessions)
  )
}

/**
 * 应用来自云同步的定时任务模板：
 * - 新建时强制置 `enabled: false`（暂停态），绝不在新机自动激活重复触发；
 * - 已存在同 ID 时仅更新模板字段，完整保留本机当前 `enabled` 状态，绝不擅自把暂停项改为开启；
 * - 若 `projectName` 可匹配本机同名已打开项目则自动关联，否则留空待用户本机绑定。
 */
export function syncedRoutine(
  item: HostSyncRoutineItem,
  existing: Routine | undefined,
  context: { projectPath: string | null; now: number; added: readonly { id: AgentId }[] },
): { routine: Routine; triggerChanged: boolean } {
  const now = context.now
  const cleanOptions = Array.isArray(item.options)
    ? item.options
        .filter(
          (opt): opt is { id: string; value: string | boolean } =>
            typeof opt === 'object' &&
            opt !== null &&
            typeof opt.id === 'string' &&
            (typeof opt.value === 'string' || typeof opt.value === 'boolean'),
        )
        .map((opt) => ({ id: opt.id, value: opt.value }))
    : []
  if (existing) {
    const triggerChanged = JSON.stringify(existing.trigger) !== JSON.stringify(item.trigger)
    let next: Routine = {
      ...receiveKeptRuns(existing, item),
      name: routineName(item.name ?? '', item.prompt),
      prompt: item.prompt,
      agentId: withLocalAgentChoice(item.agentId, existing.agentId, context.added),
      // 本机已绑定项目时保持原路径，仅在未绑定且找到同名项目时自动补全
      projectPath: existing.projectPath ?? context.projectPath,
      options: cleanOptions,
      trigger: structuredClone(item.trigger),
      scope: structuredClone(item.scope),
      timeLimitMinutes: item.timeLimitMinutes,
      // 安全红线：绝不擅自把本机原本暂停的定时任务改为开启
      enabled: existing.enabled,
      checkedThrough: triggerChanged ? now : existing.checkedThrough,
      updatedAt: revisedAt(existing, now),
    }
    if (item.permissionMode !== undefined) {
      if (item.permissionMode === null || !isWorkflowPermissionMode(item.permissionMode)) {
        delete next.permissionMode
      } else {
        next.permissionMode = item.permissionMode
      }
    }
    if (item.allowSubsessions !== undefined) {
      if (item.allowSubsessions === true) next.allowSubsessions = true
      else delete next.allowSubsessions
    }
    if (item.reportPolicy !== undefined) {
      if (
        !isRoutineReportPolicy(item.reportPolicy) ||
        item.reportPolicy === DEFAULT_ROUTINE_REPORT_POLICY
      ) {
        delete next.reportPolicy
      } else {
        next.reportPolicy = item.reportPolicy
      }
    }
    next = withHold(next, syncedHold(item.hold, existing))
    if (triggerChanged) next = withoutWait(next)
    return { routine: next, triggerChanged }
  }
  const made: Routine = {
    id: item.id,
    name: routineName(item.name ?? '', item.prompt),
    prompt: item.prompt,
    agentId: item.agentId,
    projectPath: context.projectPath,
    options: cleanOptions,
    trigger: structuredClone(item.trigger),
    scope: structuredClone(item.scope),
    ...(item.permissionMode && isWorkflowPermissionMode(item.permissionMode)
      ? { permissionMode: item.permissionMode }
      : {}),
    ...(item.allowSubsessions === true ? { allowSubsessions: true } : {}),
    ...(item.reportPolicy &&
    isRoutineReportPolicy(item.reportPolicy) &&
    item.reportPolicy !== DEFAULT_ROUTINE_REPORT_POLICY
      ? { reportPolicy: item.reportPolicy }
      : {}),
    timeLimitMinutes: item.timeLimitMinutes,
    ...receiveNewKeptRuns(item),
    // 安全红线：跨机新建定时任务强制置为暂停态（enabled: false）
    enabled: false,
    createdAt: now,
    updatedAt: now,
    checkedThrough: now,
  }
  return { routine: withHold(made, syncedHold(item.hold)), triggerChanged: false }
}
