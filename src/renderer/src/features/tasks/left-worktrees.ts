// The worktrees tasks leave on disk when they are deleted, and removing them along with the tasks.

import type { TFunction } from 'i18next'
import type { WorktreeHold, WorktreeInspection, WorktreeSavedCommits } from '@shared/git'
import type { TaskLeftWorktree, TaskSummary } from '@shared/workflow'
import { shownState } from '@renderer/features/worktrees/remove-worktree-model'
import { basename } from '@renderer/lib/format'
import { errorCode, host, taskHost } from '@renderer/lib/host'
import { onHost } from '@renderer/lib/host-paths'
import { i18n } from '@renderer/lib/i18n'
import { allowsTerminal } from '@renderer/stores/hosts'
import { useTasksStore } from '@renderer/stores/tasks'
import { killTerminal, loadTerminals, useTerminalsStore } from '@renderer/stores/terminals'

export interface LeftWorktree extends TaskLeftWorktree {
  task: TaskSummary
}

export type RemovableWorktree = LeftWorktree & { state: WorktreeInspection }

export const isRemovable = (entry: LeftWorktree): entry is RemovableWorktree =>
  entry.state !== undefined

/** What stays of these tasks; null from an older host, which cannot say. */
export async function readLeftWorktrees(
  tasks: readonly TaskSummary[],
): Promise<LeftWorktree[] | null> {
  const read = await Promise.all(
    tasks.map(async (task) => {
      try {
        const left = await host('tasks.leftWorktrees', { taskId: task.id })
        return left.map((entry): LeftWorktree => ({ ...entry, task }))
      } catch (error) {
        if (errorCode(error) === 'unknown_method') return null
        throw error
      }
    }),
  )
  const known = read.filter((entries) => entries !== null)
  return known.length === 0 ? null : known.flat()
}

/** Why a worktree stays, in words. */
export function holdReasons(t: TFunction<'tasks'>, holds: readonly WorktreeHold[]): string[] {
  const several = new Set(holds.map((hold) => hold.path)).size > 1
  return holds.map((hold) => {
    const why =
      hold.why === 'failed'
        ? t('kept.failed', { message: hold.message ?? '' })
        : hold.why === 'unknown'
          ? t('kept.unknown')
          : t(`kept.${hold.why}`, { count: hold.count ?? 1 })
    return several ? t('kept.inRepository', { name: basename(hold.repo), why }) : why
  })
}

async function endTerminals(folder: string): Promise<void> {
  await loadTerminals(folder, undefined, { onlyIfRunning: true })
  const open = Object.values(useTerminalsStore.getState().byId).filter(
    (terminal) => !terminal.stale && terminal.exitCode === null && terminal.projectPath === folder,
  )
  await Promise.all(open.map((terminal) => killTerminal(terminal.id)))
}

/**
 * Removes one as the user was shown it; throws when any of it stays. `saved` gets where the commits
 * of what did go are kept, either way.
 */
export async function removeLeft(
  entry: RemovableWorktree,
  saved: WorktreeSavedCommits[],
): Promise<void> {
  const hostId = taskHost(entry.task.id)
  if (allowsTerminal(hostId)) await endTerminals(onHost(hostId, entry.path))
  const { task, kept, ...removed } = await host('tasks.removeWorktree', {
    taskId: entry.task.id,
    lane: entry.lane,
    expected: shownState(entry.state),
  })
  useTasksStore.getState().receive(task, hostId)
  saved.push(...(removed.saved ?? []))
  if (kept) throw new Error(i18n.t('tasks:kept.partlyRemoved', { branch: entry.branch }))
}
