// 侧边栏「定时任务」导航条目的状态信号与实时运行计数（供主窗口与菜单栏托盘共享）。

import type { RoutineView } from '@shared/routines'

/** 侧边栏定时任务条目的最高优先级信号，与会话行状态优先级对齐。 */
export type RoutineSignal =
  | { kind: 'waiting'; count: number }
  | { kind: 'failed' }
  | { kind: 'running'; count: number }
  | { kind: 'unread' }

export type RoutineUnseenKind = 'failed' | 'ended'

/** Returns the unseen result category for a single routine, matching sidebar signal priority. */
export function routineUnseenKind(routine: RoutineView): RoutineUnseenKind | null {
  if (routine.unseen.failed > 0) return 'failed'
  if (routine.unseen.ended > 0) return 'ended'
  return null
}

/** Returns the count of unseen ended runs for a single routine. */
export function routineUnseenCount(routine: RoutineView): number {
  return Math.max(routine.unseen.ended, routine.unseen.failed)
}

/** 统计当前处于启动中或运行中的定时任务数量（不含排队、等待审批及已结束状态）。 */
export function runningRoutinesCount(routines: readonly RoutineView[]): number {
  let count = 0
  for (const routine of routines) {
    if (routine.activeRun?.status === 'starting' || routine.activeRun?.status === 'running') {
      count++
    }
  }
  return count
}

export function strongestSignal(routines: readonly RoutineView[]): RoutineSignal | null {
  let waiting = 0
  let failed = false
  let running = 0
  let unread = false
  for (const routine of routines) {
    if (routine.activeRun?.status === 'waiting') waiting++
    if (routine.unseen.failed > 0) failed = true
    if (routine.activeRun?.status === 'starting' || routine.activeRun?.status === 'running') {
      running++
    }
    if (routine.unseen.ended > 0) unread = true
  }
  if (waiting > 0) return { kind: 'waiting', count: waiting }
  if (failed) return { kind: 'failed' }
  if (running > 0) return { kind: 'running', count: running }
  if (unread) return { kind: 'unread' }
  return null
}
