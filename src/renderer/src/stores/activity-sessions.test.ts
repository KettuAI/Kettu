import { describe, expect, it } from 'vitest'
import type { Project, SessionSummary } from '@shared/agent-host'
import type { TaskStepSummary, TaskSummary } from '@shared/workflow'
import { onHost } from '@renderer/lib/host-paths'
import {
  activityButtonTone,
  activityItems,
  collectInterruptedSessionIds,
  collectUnreadSessionIds,
  collectUnreadTaskIds,
  countActivitySessions,
} from '@renderer/features/sidebar/activity-sessions'

function makeProject(path: string, overrides: Partial<Project> = {}): Project {
  const name = path.split('/').filter(Boolean).pop() ?? 'proj'
  return {
    path,
    name,
    lastOpenedAt: 1,
    missing: false,
    ...overrides,
  }
}

function makeStep(
  overrides: Partial<TaskStepSummary> & { id: string; name: string },
): TaskStepSummary {
  return {
    state: 'running',
    rounds: 1,
    agentId: 'codex',
    sessionId: null,
    startedAt: 1,
    endedAt: null,
    ...overrides,
  }
}

function makeSummary(id: string, overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id,
    agentId: 'claude-code',
    projectPath: '/proj/a',
    acpSessionId: null,
    status: 'ready',
    title: id,
    createdAt: 1,
    updatedAt: 10,
    parentId: null,
    origin: 'user',
    description: null,
    routine: null,
    scratch: false,
    pinnedAt: null,
    archivedAt: null,
    attention: 'none',
    permissionCount: 0,
    missing: false,
    branch: null,
    pr: null,
    cache: null,
    model: null,
    ...overrides,
  }
}

function makeTask(id: string, overrides: Partial<TaskSummary> = {}): TaskSummary {
  return {
    id,
    projectPath: '/proj/a',
    title: `Task ${id}`,
    workflowId: 'wf-1',
    workflowName: 'Feature development',
    status: 'running',
    end: null,
    steps: [
      makeStep({
        id: 'plan',
        name: 'Plan',
        state: 'done',
        agentId: 'claude-code',
        sessionId: 'step-1',
        endedAt: 5,
      }),
      makeStep({
        id: 'build',
        name: 'Build',
        state: 'running',
        agentId: 'codex',
        sessionId: 'step-2',
      }),
    ],
    at: 2,
    needsYou: false,
    error: false,
    running: true,
    branch: 'kettu/task',
    worktreePath: '/proj/a/.worktrees/t',
    agents: ['claude-code', 'codex'],
    pinnedAt: null,
    archivedAt: null,
    unread: false,
    createdAt: 1,
    updatedAt: 20,
    ...overrides,
  }
}

describe('activityItems — Workflow 任务接入与统一状态统计 (#4225)', () => {
  it('仅有 workflow 在运行、无普通会话时，展示任务并准确统计（不出现空态）', () => {
    const project = makeProject('/proj/a')
    const stepSession = makeSummary('step-2', {
      origin: 'task',
      status: 'running',
      task: { taskId: 't1', stepId: 'build', roundId: 'r1' },
    })
    const task = makeTask('t1')

    const items = activityItems({ [stepSession.id]: stepSession }, { t1: task }, [project])
    const counts = countActivitySessions(items)

    expect(items).toHaveLength(1)
    expect(items[0]).toMatchObject({
      kind: 'task',
      id: 't1',
      bucket: 'running',
      projectName: 'a',
    })
    expect(counts).toEqual({
      waiting: 0,
      interrupted: 0,
      running: 1,
      background: 0,
      completed: 0,
      total: 1,
    })
    expect(activityButtonTone(counts)).toBe('running')
  })

  it('普通运行会话 + 含多个并行步骤的 workflow，按两条顶层活动统计且不重复计数步骤会话', () => {
    const project = makeProject('/proj/a')
    const normal = makeSummary('s-normal', { status: 'running', updatedAt: 50 })
    const parallelA = makeSummary('step-fe', {
      origin: 'task',
      status: 'running',
      updatedAt: 40,
      task: { taskId: 't-par', stepId: 'fe', roundId: 'r1' },
    })
    const parallelB = makeSummary('step-be', {
      origin: 'task',
      status: 'running',
      updatedAt: 45,
      task: { taskId: 't-par', stepId: 'be', roundId: 'r2' },
    })
    const task = makeTask('t-par', {
      steps: [
        makeStep({ id: 'fe', name: 'Frontend', agentId: 'claude-code', sessionId: 'step-fe' }),
        makeStep({ id: 'be', name: 'Backend', agentId: 'codex', sessionId: 'step-be' }),
      ],
      updatedAt: 30,
    })

    const items = activityItems(
      { [normal.id]: normal, [parallelA.id]: parallelA, [parallelB.id]: parallelB },
      { 't-par': task },
      [project],
    )
    const counts = countActivitySessions(items)

    expect(items.map((item) => `${item.kind}:${item.id}`)).toEqual([
      'session:s-normal',
      'task:t-par',
    ])
    expect(counts.running).toBe(2)
    expect(counts.total).toBe(2)
  })

  it('workflow 进入人工审核/人工步骤或步骤权限请求时优先归入 waiting（即使当前无智能体在跑）', () => {
    const project = makeProject('/proj/a')
    // 场景 1：停在人工审核/人工步骤，running=false, needsYou=true
    const reviewTask = makeTask('t-review', {
      running: false,
      needsYou: true,
      steps: [
        makeStep({
          id: 'review',
          name: 'Review',
          state: 'needs_you',
          agentId: null,
          sessionId: null,
        }),
      ],
    })
    // 场景 2：智能体步骤会话等待权限授权
    const permStep = makeSummary('step-perm', {
      origin: 'task',
      status: 'awaiting_permission',
      permissionCount: 1,
      task: { taskId: 't-perm', stepId: 'build', roundId: 'r1' },
    })
    const permTask = makeTask('t-perm', {
      running: true,
      needsYou: false,
      steps: [
        makeStep({
          id: 'build',
          name: 'Build',
          state: 'running',
          agentId: 'codex',
          sessionId: 'step-perm',
        }),
      ],
    })

    const items = activityItems(
      { [permStep.id]: permStep },
      { 't-review': reviewTask, 't-perm': permTask },
      [project],
    )
    const counts = countActivitySessions(items)

    expect(items.every((item) => item.bucket === 'waiting')).toBe(true)
    expect(counts.waiting).toBe(2)
    expect(counts.running).toBe(0)
    expect(activityButtonTone(counts)).toBe('waiting')
  })

  it('步骤被中断且无其他运行步骤时归入 interrupted，并支持统一收集待忽略的步骤会话 ID', () => {
    const project = makeProject('/proj/a')
    const interruptedStep = makeSummary('step-int', {
      origin: 'task',
      status: 'ready',
      interrupted: { at: 100, reason: 'restart' },
      task: { taskId: 't-int', stepId: 'build', roundId: 'r1' },
    })
    const task = makeTask('t-int', {
      running: false,
      needsYou: false,
      steps: [
        makeStep({
          id: 'build',
          name: 'Build',
          state: 'waiting',
          agentId: 'codex',
          sessionId: 'step-int',
        }),
      ],
    })

    const items = activityItems({ [interruptedStep.id]: interruptedStep }, { 't-int': task }, [
      project,
    ])
    expect(items).toHaveLength(1)
    expect(items[0]?.bucket).toBe('interrupted')
    expect(collectInterruptedSessionIds(items)).toEqual(['step-int'])
  })

  it('已结束任务按未读语义收尾：未读入 completed、前台打开或已读/归档后移除', () => {
    const project = makeProject('/proj/a')
    const unreadDone = makeTask('t-done', {
      status: 'done',
      end: 'done',
      running: false,
      unread: true,
      steps: [
        makeStep({
          id: 'ship',
          name: 'Ship',
          state: 'done',
          agentId: 'codex',
          sessionId: 'step-ship',
          endedAt: 15,
        }),
      ],
    })
    const unreadStep = makeSummary('step-ship', {
      origin: 'task',
      attention: 'unread',
      task: { taskId: 't-done', stepId: 'ship', roundId: 'r1' },
    })
    const readDone = makeTask('t-read', {
      status: 'done',
      end: 'done',
      running: false,
      unread: false,
      steps: [],
    })
    const archivedTask = makeTask('t-archived', {
      status: 'running',
      running: true,
      archivedAt: 99,
    })

    const items = activityItems(
      { [unreadStep.id]: unreadStep },
      { 't-done': unreadDone, 't-read': readDone, 't-archived': archivedTask },
      [project],
    )
    expect(items.map((item) => `${item.id}:${item.bucket}`)).toEqual(['t-done:completed'])
    expect(collectUnreadTaskIds(items)).toEqual(['t-done'])
    expect(collectUnreadSessionIds(items)).toEqual(['step-ship'])

    // 当任务正在前台打开时，从 completed 中自动收尾
    const itemsWhenActive = activityItems(
      { [unreadStep.id]: unreadStep },
      { 't-done': unreadDone },
      [project],
      { activeTaskIds: ['t-done'] },
    )
    expect(itemsWhenActive).toHaveLength(0)
  })

  it('遵循主机可见性、离线过滤与项目归档规则', () => {
    const localProject = makeProject('/proj/local')
    const archivedProject = makeProject('/proj/archived', { archivedAt: 10 })
    const remoteHostId = '0123456789abcdef0123456789abcdef'
    const remotePath = onHost(remoteHostId, '/srv/app')
    const remoteProject = makeProject(remotePath, { name: 'app' })

    const localTask = makeTask('t-local', { projectPath: '/proj/local' })
    const archivedProjTask = makeTask('t-arch-proj', { projectPath: '/proj/archived' })
    const remoteTask = makeTask('t-remote', { projectPath: remotePath })

    const tasks = {
      't-local': localTask,
      't-arch-proj': archivedProjTask,
      't-remote': remoteTask,
    }
    const projects = [localProject, archivedProject, remoteProject]

    // 仅本机可见时不包含远端与已归档项目
    const localOnly = activityItems({}, tasks, projects, { hosts: [null] })
    expect(localOnly.map((item) => item.id)).toEqual(['t-local'])

    // 开启远端主机可见时包含远端任务并标注 hostId
    const bothHosts = activityItems({}, tasks, projects, { hosts: [null, remoteHostId], away: [] })
    expect(bothHosts.map((item) => `${item.id}@${item.hostId ?? 'local'}`).sort()).toEqual([
      't-local@local',
      `t-remote@${remoteHostId}`,
    ])

    // 远端主机离线时自动过滤
    const remoteAway = activityItems({}, tasks, projects, {
      hosts: [null, remoteHostId],
      away: [remoteHostId],
    })
    expect(remoteAway.map((item) => item.id)).toEqual(['t-local'])
  })
})
