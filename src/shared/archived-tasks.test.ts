import { describe, expect, it } from 'vitest'
import { archivedTasks } from './archived-tasks'
import type { TaskSummary } from './workflow'

const HOST = 'a'.repeat(32)

function task(id: string, archivedAt: number | null): TaskSummary {
  return {
    id,
    projectPath: '/work/app',
    title: id,
    workflowId: 'wf',
    workflowName: 'Workflow',
    status: 'done',
    end: null,
    steps: [],
    at: null,
    needsYou: false,
    error: false,
    running: false,
    branch: null,
    worktreePath: null,
    agents: [],
    pinnedAt: null,
    archivedAt,
    unread: false,
    createdAt: 1,
    updatedAt: 1,
  }
}

const byId = (...tasks: TaskSummary[]) => Object.fromEntries(tasks.map((t) => [t.id, t]))

describe('archivedTasks', () => {
  it('lists only archived tasks, the latest archived first', () => {
    const summaries = byId(task('old', 10), task('active', null), task('new', 20))
    const hosts = { old: null, active: null, new: null }
    expect(archivedTasks(summaries, hosts, null).map((t) => t.id)).toEqual(['new', 'old'])
  })

  it('keeps the tasks of each host apart', () => {
    const summaries = byId(task('here', 10), task('there', 20), task('unknown', 30))
    const hosts = { here: null, there: HOST }
    expect(archivedTasks(summaries, hosts, null).map((t) => t.id)).toEqual(['here'])
    expect(archivedTasks(summaries, hosts, HOST).map((t) => t.id)).toEqual(['there'])
  })

  it('drops a task once it is restored', () => {
    const hosts = { one: null }
    expect(archivedTasks(byId(task('one', 10)), hosts, null)).toHaveLength(1)
    expect(archivedTasks(byId(task('one', null)), hosts, null)).toEqual([])
  })
})
