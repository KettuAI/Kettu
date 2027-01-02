// The worktrees of a task's parallel branches once they are done with: removing them, saying why
// one stays, and setting right the ones an earlier version said it had removed.

import { stat } from 'node:fs/promises'
import path from 'node:path'
import type {
  WorktreeHold,
  WorktreeInspection,
  WorktreeRepositoryRecord,
  WorktreeSavedCommits,
} from '@shared/git'
import type { TaskKeptWorktree, TaskLeftWorktree } from '@shared/workflow'
import { HostError, isHostError } from '../errors'
import { t } from '../i18n'
import { mapLimit } from '../map-limit'
import type { WorktreeRecord } from '../storage'
import type { RemoveWorktreeOptions, RemoveWorktreeResult } from '../worktrees/api'
import { worktreeHeld, worktreeHolds } from '../worktrees/held-work'
import type { LaneRecord, TaskRecord } from './model'

const MAIN = 'main'
const LOOKS_AT_ONCE = 4

/** What became of a worktree that was to be removed. */
export type BranchRemoval =
  | { removed: true; saved?: WorktreeSavedCommits[] }
  /** `saved`: of the repositories of it that did go. */
  | { removed: false; kept: WorktreeHold[]; saved?: WorktreeSavedCommits[] }

/** A branch's worktree, and the task's other branches its work may have been merged into. */
export interface BranchWorktree {
  projectPath: string
  record: WorktreeRecord
  into: string[]
}

export interface TaskWorktreeRemoval {
  inspect(target: BranchWorktree): Promise<WorktreeInspection>
  /**
   * Removes it, or says what keeps it. Without `expected`, what the user was shown, it stays while
   * it holds anything not kept elsewhere.
   */
  remove(
    target: BranchWorktree,
    branch: 'keep' | 'delete',
    expected?: WorktreeInspection,
    stillWanted?: () => boolean,
  ): Promise<BranchRemoval>
  /** Whether the folder is certainly still there and still the task's. */
  onDisk?(record: WorktreeRecord, taskId: string): Promise<boolean>
  /** Whether the worktree folder still exists on disk (ignoring whether other sessions reference it). */
  folderExists?(record: WorktreeRecord): Promise<boolean>
  /** How many sessions outside the task work in it. */
  others?(record: WorktreeRecord, taskId: string): number
  /** Ends what its sessions run. */
  release?(record: WorktreeRecord): Promise<void>
}

/** What it needs of the sessions. */
interface FolderSessions {
  worktreeUsers(folder: string): readonly { task?: { taskId: string } }[]
  usersBesideTask(folder: string, taskId: string): readonly string[]
  closeUsers(folder: string): Promise<void>
}

const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error)

function basedOn(record: WorktreeRecord, base: string): WorktreeRecord {
  const repositories = record.repositories?.map((entry) => ({ ...entry, base }))
  return { ...record, base, ...(repositories ? { repositories } : {}) }
}

async function isWorktreeFolder(folder: string): Promise<boolean> {
  return stat(path.join(folder, '.git')).then(
    () => true,
    () => false,
  )
}

interface Manager {
  inspect(projectPath: string, record: WorktreeRecord): Promise<WorktreeInspection>
  remove(
    projectPath: string,
    record: WorktreeRecord,
    options: RemoveWorktreeOptions,
  ): Promise<RemoveWorktreeResult>
}

/** Removes a task's worktrees with the worktree manager. */
export function taskWorktreeRemoval(
  manager: Manager,
  sessions: FolderSessions,
): Required<TaskWorktreeRemoval> {
  /** Looks at it against the branch its work went into, when there is one. */
  const look = async ({
    projectPath,
    record,
    into,
  }: BranchWorktree): Promise<{ record: WorktreeRecord; state: WorktreeInspection }> => {
    const own = { record, state: await manager.inspect(projectPath, record) }
    if (own.state.merged || own.state.unreachable) return own
    for (const branch of into) {
      const against = basedOn(record, branch)
      const state = await manager.inspect(projectPath, against)
      if (state.merged) return { record: against, state }
    }
    return own
  }

  return {
    inspect: async (target) => (await look(target)).state,
    remove: async (target, branch, expected, stillWanted) => {
      const { projectPath } = target
      const failed = (error: unknown): BranchRemoval => ({
        removed: false,
        kept: [
          { repo: projectPath, path: target.record.path, why: 'failed', message: messageOf(error) },
        ],
      })
      try {
        const { record, state } = await look(target)
        if (!expected && worktreeHeld(state) !== null) {
          return { removed: false, kept: worktreeHolds(projectPath, record, state) }
        }
        const result = await manager.remove(projectPath, record, {
          branch,
          expected: expected ?? state,
          ...(expected ? { confirmed: true as const } : {}),
          ...(stillWanted ? { stillWanted } : {}),
        })
        const told = result.saved ? { saved: result.saved } : {}
        if (result.kept && result.kept.length > 0) {
          const holds = worktreeHolds(projectPath, record, state)
          const kept = result.kept.map(
            (entry): WorktreeHold =>
              holds.find((hold) => hold.path === entry.path) ?? {
                repo: entry.repo,
                path: entry.path,
                why: 'failed',
                message: entry.reason,
              },
          )
          return { removed: false, kept, ...told }
        }
        return { removed: true, ...told }
      } catch (error) {
        if (expected) throw error
        if (!isHostError(error) || error.code !== 'conflict') return failed(error)
        // Something was put in it after the look.
        const now = await look(target).catch(() => null)
        const kept = now ? worktreeHolds(projectPath, now.record, now.state) : []
        return kept.length > 0 ? { removed: false, kept } : failed(error)
      }
    },
    onDisk: async (record, taskId) => {
      const users = sessions.worktreeUsers(record.path)
      if (users.some((user) => user.task?.taskId !== taskId)) return false
      const folders = record.repositories?.length
        ? record.repositories.map((entry: WorktreeRepositoryRecord) => entry.path)
        : [record.path]
      for (const folder of folders) if (await isWorktreeFolder(folder)) return true
      return false
    },
    folderExists: async (record) => {
      const folders = record.repositories?.length
        ? record.repositories.map((entry: WorktreeRepositoryRecord) => entry.path)
        : [record.path]
      for (const folder of folders) if (await isWorktreeFolder(folder)) return true
      return false
    },
    others: (record, taskId) => sessions.usersBesideTask(record.path, taskId).length,
    release: (record) => sessions.closeUsers(record.path),
  }
}

/** The branch worktrees an ended task still has, for its page. */
export function keptWorktrees(task: TaskRecord): TaskKeptWorktree[] {
  if (task.status === 'running') return []
  return task.lanes.flatMap((lane) =>
    lane.worktree && lane.state !== 'removed' && lane.kept && lane.kept.length > 0
      ? [
          {
            lane: lane.id,
            path: lane.worktree.path,
            branch: lane.worktree.branch,
            holds: lane.kept.map((hold) => ({ ...hold })),
          },
        ]
      : [],
  )
}

/** What it needs of the task engine. */
export interface BranchWorktreesHost {
  worktrees(): TaskWorktreeRemoval | null
  tasks: ReadonlyMap<string, TaskRecord>
  locked<T>(run: () => T | Promise<T>): Promise<T>
  save(task: TaskRecord): void
  log(level: 'info' | 'warn', message: string): void
}

export class BranchWorktrees {
  /** The ones being removed, so none is removed twice at once. */
  private readonly busy = new Set<string>()

  constructor(private readonly host: BranchWorktreesHost) {}

  /** True when a lane worktree is currently being removed. */
  isCleaning(taskId: string, laneId: string): boolean {
    return this.busy.has(`${taskId}:${laneId}`)
  }

  private target(task: TaskRecord, lane: LaneRecord, record: WorktreeRecord): BranchWorktree {
    // What only a parallel branch has is not safe there: that branch may go as well.
    if (lane.id === MAIN) return { projectPath: task.projectPath, record, into: [] }
    const others = task.lanes.filter((other) => other !== lane)
    // Usually the task's own branch has the work, so it is asked first.
    others.sort((a, b) => Number(b.id === MAIN) - Number(a.id === MAIN))
    const into = others.flatMap((other) => (other.worktree ? [other.worktree.branch] : []))
    return { projectPath: task.projectPath, record, into: [...new Set(into)] }
  }

  /** Removes merged and dropped branch worktrees; the task's own stays with its branch. */
  async clean(task: TaskRecord): Promise<void> {
    const worktrees = this.host.worktrees()
    if (!worktrees) return
    let changed = false
    for (const lane of [...task.lanes]) {
      const target = await this.host.locked(() => {
        if (task.status === 'running' || lane.id === MAIN || !lane.worktree) return null
        if (lane.state !== 'merged' && lane.state !== 'abandoned') return null
        return {
          record: lane.worktree,
          state: lane.state,
          branch: lane.state === 'merged' ? ('delete' as const) : ('keep' as const),
        }
      })
      if (!target) continue
      const stillWanted = (): boolean =>
        task.status !== 'running' && lane.state === target.state && lane.worktree === target.record
      const result = await this.remove(
        worktrees,
        task,
        lane,
        target.record,
        target.branch,
        stillWanted,
      )
      if (!result) continue
      await this.host.locked(() => {
        if (this.host.tasks.get(task.id) !== task) return
        if (
          !result.removed &&
          (task.status === 'running' ||
            lane.state !== target.state ||
            lane.worktree !== target.record)
        ) {
          return
        }
        changed = this.settle(lane, result) || changed
      })
    }
    if (!changed) return
    await this.host.locked(() => {
      if (this.host.tasks.get(task.id) !== task) return
      this.host.save(task)
    })
  }

  /** Removes the worktree of one branch whose task is gone or never got to it. */
  async cleanOne(task: TaskRecord, lane: LaneRecord, record: WorktreeRecord): Promise<void> {
    const worktrees = this.host.worktrees()
    if (!worktrees || lane.state === 'removed') return
    const result = await this.remove(worktrees, task, lane, record, 'delete')
    if (result) this.settle(lane, result)
  }

  private async remove(
    worktrees: TaskWorktreeRemoval,
    task: TaskRecord,
    lane: LaneRecord,
    record: WorktreeRecord,
    branch: 'keep' | 'delete' = lane.state === 'merged' ? 'delete' : 'keep',
    stillWanted?: () => boolean,
  ): Promise<BranchRemoval | null> {
    const key = `${task.id}:${lane.id}`
    if (this.busy.has(key)) return null
    this.busy.add(key)
    try {
      const result = await worktrees.remove(
        this.target(task, lane, record),
        branch,
        undefined,
        stillWanted,
      )
      if (!result.removed) {
        const why = result.kept.map((hold) => hold.message ?? hold.why).join(', ')
        this.host.log('info', `Kept a task's branch worktree at ${record.path}: ${why}`)
      }
      return result
    } finally {
      this.busy.delete(key)
    }
  }

  /** True when the record is to be saved. */
  private settle(lane: LaneRecord, result: BranchRemoval): boolean {
    if (result.removed) {
      lane.state = 'removed'
      delete lane.kept
      return true
    }
    if (JSON.stringify(lane.kept) === JSON.stringify(result.kept)) return false
    lane.kept = result.kept
    return true
  }

  /**
   * After a start: takes back "removed" from worktrees whose folders are there, then tries the ones
   * that stayed again. A folder that cannot be read says nothing, so its record stays as it is.
   */
  async reconcile(): Promise<void> {
    const worktrees = this.host.worktrees()
    if (!worktrees) return
    for (const task of [...this.host.tasks.values()]) {
      const wrong: LaneRecord[] = []
      for (const lane of task.lanes) {
        if (lane.id === MAIN || !lane.worktree || task.status === 'running') continue
        if (lane.state !== 'removed' || this.claimed(task, lane.worktree.path)) continue
        if (await worktrees.onDisk?.(lane.worktree, task.id)) wrong.push(lane)
      }
      if (wrong.length > 0) {
        await this.host.locked(() => {
          if (this.host.tasks.get(task.id) !== task) return
          for (const lane of wrong) lane.state = 'abandoned'
          this.host.save(task)
        })
      }
      await this.clean(task)
    }
  }

  /** Whether another task's worktree has the folder now. */
  private claimed(own: TaskRecord, folder: string): boolean {
    for (const task of this.host.tasks.values()) {
      if (task === own) continue
      if (task.lanes.some((lane) => lane.state !== 'removed' && lane.worktree?.path === folder))
        return true
    }
    return false
  }

  /**
   * What stays on disk when the task is deleted, looked at now, the task's own worktree last. One
   * whose folder is gone does not count; one that cannot be looked at does, and can only stay.
   */
  async left(task: TaskRecord): Promise<TaskLeftWorktree[]> {
    const worktrees = this.host.worktrees()
    if (!worktrees || task.status === 'running') return []
    const lanes = task.lanes.filter((lane) => lane.worktree && lane.state !== 'removed')
    lanes.sort((a, b) => Number(a.id === MAIN) - Number(b.id === MAIN))
    const left = await mapLimit(lanes, LOOKS_AT_ONCE, (lane) =>
      this.lookAtLeft(worktrees, task, lane, lane.worktree!),
    )
    return left.filter((entry) => entry !== null)
  }

  private async lookAtLeft(
    worktrees: TaskWorktreeRemoval,
    task: TaskRecord,
    lane: LaneRecord,
    record: WorktreeRecord,
  ): Promise<TaskLeftWorktree | null> {
    const entry: TaskLeftWorktree = {
      lane: lane.id,
      path: record.path,
      branch: record.branch,
      ...(lane.id === MAIN ? { own: true as const } : {}),
      holds: [],
    }
    try {
      const target = this.target(task, lane, record)
      const state = await worktrees.inspect(target)
      if (!state.exists && !state.unlisted && !state.unreachable) return null
      const holds = worktreeHolds(target.projectPath, record, state)
      const others = worktrees.others?.(record, task.id) ?? 0
      const removable = state.exists && !state.unreachable && others === 0
      return {
        ...entry,
        holds,
        ...(others > 0 ? { others } : {}),
        ...(removable ? { state } : {}),
      }
    } catch (error) {
      return { ...entry, unchecked: messageOf(error) }
    }
  }

  /** What removing a worktree that stayed would lose. */
  async inspect(task: TaskRecord, laneId: string): Promise<WorktreeInspection | null> {
    const lane = this.onDisk(task, laneId)
    if (!lane?.worktree) return null
    return this.host.worktrees()?.inspect(this.target(task, lane, lane.worktree)) ?? null
  }

  /**
   * Removes a worktree that stayed, as the user was shown it. Null when there is none. One that a
   * session outside the task works in is refused.
   */
  async removeKept(
    task: TaskRecord,
    laneId: string,
    expected: WorktreeInspection,
  ): Promise<BranchRemoval | null> {
    const lane = this.onDisk(task, laneId)
    const worktrees = this.host.worktrees()
    const key = `${task.id}:${laneId}`
    if (!lane?.worktree || !worktrees || this.busy.has(key)) return null
    const { worktree } = lane
    const free = (): boolean => (worktrees.others?.(worktree, task.id) ?? 0) === 0
    if (!free()) throw new HostError('conflict', t('worktree.changedSinceInspected'))
    this.busy.add(key)
    try {
      await worktrees.release?.(worktree)
      const result = await worktrees.remove(
        this.target(task, lane, worktree),
        lane.state === 'merged' ? 'delete' : 'keep',
        expected,
        () => free() && this.onDisk(task, laneId) === lane && this.host.tasks.get(task.id) === task,
      )
      await this.host.locked(() => {
        // Why the task's own stays is not news: it always does.
        if (lane.id === MAIN && !result.removed) return
        if (this.settle(lane, result) && this.host.tasks.get(task.id) === task) this.host.save(task)
      })
      return result
    } finally {
      this.busy.delete(key)
    }
  }

  private onDisk(task: TaskRecord, laneId: string): LaneRecord | undefined {
    if (task.status === 'running') return undefined
    return task.lanes.find((lane) => lane.id === laneId && lane.state !== 'removed')
  }
}
