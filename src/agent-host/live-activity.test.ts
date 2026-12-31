import { describe, expect, it, vi } from 'vitest'
import type { SessionSummary } from '@shared/agent-host'
import {
  DEFAULT_CHOICES,
  LIVE_ACTIVITY_V2,
  LIVE_ACTIVITY_V4,
  type DevicePush,
  type PushFollowTarget,
  type StoredFollowEnd,
} from '@shared/remote/push'
import type { RoundView, TaskStepSummary, TaskView, Workflow } from '@shared/workflow'
import { parseHostActivity } from '../remote-host/notifications'
import { FOLLOW_DONE_END_MS, Notifier, type PushJob } from '../remote-host/notifier'
import {
  buildHostActivitySnapshot,
  HOST_ACTIVITY_ENDED_WINDOW_MS,
  HOST_ACTIVITY_ERROR_WINDOW_MS,
  LiveActivityReport,
} from './live-activity'

const BASE_NOW = 1_760_000_000_000

const SAMPLE_WORKFLOW: Workflow = {
  format: 1,
  name: 'Feature Flow',
  description: 'Design, build and ship a feature.',
  locales: {},
  sendBackLimit: 3,
  steps: [
    {
      id: 'design',
      name: 'Design',
      prompt: 'Design it',
      by: 'agent',
      handIn: 'document',
      outcomes: [{ name: 'Done', to: ['build'], end: null, limit: null }],
      youReview: true,
      hint: null,
      reviewOf: [],
      tools: { mcp: [], skills: [] },
    },
    {
      id: 'build',
      name: 'Build',
      prompt: 'Build it',
      by: 'agent',
      handIn: 'outcome',
      outcomes: [{ name: 'Done', to: ['ship'], end: null, limit: null }],
      youReview: false,
      hint: null,
      reviewOf: [],
      tools: { mcp: [], skills: [] },
    },
    {
      id: 'ship',
      name: 'Ship it',
      prompt: 'Confirm shipping',
      by: 'you',
      handIn: 'outcome',
      outcomes: [{ name: 'Yes', to: [], end: 'done', limit: null }],
      youReview: false,
      hint: null,
      reviewOf: [],
      tools: { mcp: [], skills: [] },
    },
  ],
}

function makeSession(overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id: 'session-1',
    agentId: 'claude-code',
    projectPath: '/Users/dev/Kettu',
    scratch: false,
    title: 'Origin chat',
    status: 'ready',
    attention: 'none',
    permissionCount: 0,
    createdAt: BASE_NOW - 60_000,
    updatedAt: BASE_NOW - 10_000,
    parentId: null,
    origin: 'user',
    routine: null,
    description: null,
    missing: false,
    branch: null,
    pr: null,
    cache: null,
    model: null,
    pinnedAt: null,
    archivedAt: null,
    acpSessionId: null,
    ...overrides,
  }
}

function makeRound(overrides: Partial<RoundView> = {}): RoundView {
  return {
    id: 'r-1',
    stepId: 'design',
    n: 1,
    state: 'working',
    by: { agentId: 'claude-code', model: 'sonnet', effort: null },
    pickedBy: { kind: 'first' },
    reason: null,
    sessionId: 'step-design-1',
    branch: null,
    queuedAt: BASE_NOW - 50_000,
    startedAt: BASE_NOW - 49_000,
    endedAt: null,
    outcome: null,
    note: null,
    document: null,
    sentBack: null,
    stuck: null,
    asking: false,
    merge: null,
    ...overrides,
  }
}

function makeStep(overrides: Partial<TaskStepSummary> = {}): TaskStepSummary {
  return {
    id: 'design',
    name: 'Design',
    state: 'not_reached',
    rounds: 0,
    agentId: null,
    sessionId: null,
    startedAt: null,
    endedAt: null,
    ...overrides,
  }
}

function makeTask(overrides: Partial<TaskView> = {}): TaskView {
  return {
    id: 't-111111111111',
    projectPath: '/Users/dev/Kettu',
    title: 'Fix Live Activity',
    text: 'Keep Live Activity alive for workflows',
    workflowId: 'wf-feature',
    workflowName: 'Feature Flow',
    status: 'running',
    end: null,
    steps: [
      makeStep({
        id: 'design',
        name: 'Design',
        state: 'running',
        rounds: 1,
        agentId: 'claude-code',
        sessionId: 'step-design-1',
      }),
      makeStep({ id: 'build', name: 'Build', state: 'not_reached' }),
      makeStep({ id: 'ship', name: 'Ship it', state: 'not_reached' }),
    ],
    at: 1,
    needsYou: false,
    needKinds: [],
    error: false,
    running: true,
    branch: null,
    worktreePath: null,
    agents: ['claude-code'],
    pinnedAt: null,
    archivedAt: null,
    unread: false,
    createdAt: BASE_NOW - 50_000,
    updatedAt: BASE_NOW - 5_000,
    endedAt: null,
    from: { sessionId: 'origin-chat' },
    pace: 'balanced',
    paceReason: null,
    workflow: SAMPLE_WORKFLOW,
    workflowHash: 'hash',
    pins: {},
    notes: [],
    rounds: [makeRound()],
    waiting: [],
    arrows: [],
    needs: [],
    ...overrides,
  }
}

describe('buildHostActivitySnapshot 工作流实时活动聚合', () => {
  it('工作流启动后即使原发起会话已空闲，仍以稳定任务级条目在 running 中保活', () => {
    const originIdle = makeSession({ id: 'origin-chat', status: 'ready', attention: 'none' })
    const queuedTask = makeTask({
      steps: [
        makeStep({ id: 'design', name: 'Design', state: 'waiting', rounds: 1 }),
        makeStep({ id: 'build', name: 'Build', state: 'not_reached' }),
        makeStep({ id: 'ship', name: 'Ship it', state: 'not_reached' }),
      ],
      rounds: [
        makeRound({
          state: 'queued',
          sessionId: null,
          startedAt: null,
        }),
      ],
    })

    const snap = buildHostActivitySnapshot({
      now: BASE_NOW,
      sessions: [originIdle],
      tasks: [queuedTask],
    })

    // 刚启动尚未建步骤会话时平滑回退到原发起会话 ID，并通过跨进程解析校验。
    expect(snap.running).toEqual([
      {
        sessionId: 'origin-chat',
        agentId: 'claude-code',
        title: 'Fix Live Activity',
        turnStartedAt: queuedTask.createdAt,
        project: 'Kettu',
        phase: 'working',
        plan: { done: 0, total: 3, current: 'Design' },
        parentId: null,
      },
    ])
    expect(snap.error).toEqual([])
    expect(snap.ended).toEqual([])
    expect(parseHostActivity(snap)).toEqual(snap)

    // 若无原发起会话且尚无步骤会话，兜底使用任务 ID 且保持合法协议格式。
    const standaloneTask = makeTask({
      id: 't-222222222222',
      from: null,
      agents: [],
      rounds: [],
      waiting: [{ stepId: 'design', since: BASE_NOW - 1_000, blocked: null, pick: null }],
      steps: [
        makeStep({ id: 'design', name: 'Design', state: 'waiting' }),
        makeStep({ id: 'build', name: 'Build', state: 'not_reached' }),
      ],
    })
    const standaloneSnap = buildHostActivitySnapshot({
      now: BASE_NOW,
      sessions: [],
      tasks: [standaloneTask],
    })
    expect(standaloneSnap.running[0]).toMatchObject({
      sessionId: 't-222222222222',
      agentId: 'kettu',
      plan: { done: 0, total: 2, current: 'Design' },
      parentId: null,
    })
    expect(parseHostActivity(standaloneSnap)).toEqual(standaloneSnap)
  })

  it('步骤切换间隙不掉线且实时更新进度与本机步骤实时活动，远端步骤不误用远端 sessionId', () => {
    const step1Summary = makeSession({
      id: 'step-design-1',
      origin: 'task',
      status: 'running',
      phase: 'execute',
      activity: {
        entryId: 'tool-1',
        toolKind: 'execute',
        title: 'Run tests',
        detail: 'pnpm vitest run',
        startedAt: BASE_NOW - 3_000,
      },
    })

    // 阶段 1：步骤 1 本机执行中，复用其工具活动、phase 与 activityKind。
    const step1Running = makeTask()
    const snap1 = buildHostActivitySnapshot({
      now: BASE_NOW,
      sessions: [],
      tasks: [step1Running],
      stepSessionSummary: (id) => (id === 'step-design-1' ? step1Summary : null),
    })
    expect(snap1.running).toEqual([
      {
        sessionId: 'step-design-1',
        agentId: 'claude-code',
        title: 'Fix Live Activity',
        turnStartedAt: step1Running.createdAt,
        project: 'Kettu',
        body: 'pnpm vitest run',
        phase: 'execute',
        activityKind: 'execute',
        plan: { done: 0, total: 3, current: 'Design' },
        parentId: null,
      },
    ])

    // 阶段 2：步骤 1 刚完成，步骤 2 尚在 waiting（尚未创建 step-build-1）的切换间隙。
    const betweenSteps = makeTask({
      steps: [
        makeStep({
          id: 'design',
          name: 'Design',
          state: 'done',
          rounds: 1,
          agentId: 'claude-code',
          sessionId: 'step-design-1',
        }),
        makeStep({ id: 'build', name: 'Build', state: 'waiting', rounds: 0 }),
        makeStep({ id: 'ship', name: 'Ship it', state: 'not_reached' }),
      ],
      rounds: [
        makeRound({
          id: 'r-1',
          stepId: 'design',
          state: 'done',
          sessionId: 'step-design-1',
          endedAt: BASE_NOW - 1_000,
          outcome: 'Done',
        }),
      ],
      waiting: [{ stepId: 'build', since: BASE_NOW - 1_000, blocked: null, pick: null }],
    })
    const snap2 = buildHostActivitySnapshot({
      now: BASE_NOW,
      sessions: [],
      tasks: [betweenSteps],
    })
    expect(snap2.running).toEqual([
      {
        sessionId: 'step-design-1',
        agentId: 'claude-code',
        title: 'Fix Live Activity',
        turnStartedAt: betweenSteps.createdAt,
        project: 'Kettu',
        phase: 'working',
        plan: { done: 1, total: 3, current: 'Build', lastCompleted: 'Design' },
        parentId: null,
      },
    ])

    // 阶段 3：步骤 2 在远端主机上运行，不得误传远端 sessionId，而是回退至最近本机步骤 ID 并展示远端主机名。
    const remoteStep = makeTask({
      steps: [
        makeStep({
          id: 'design',
          name: 'Design',
          state: 'done',
          rounds: 1,
          agentId: 'claude-code',
          sessionId: 'step-design-1',
        }),
        makeStep({
          id: 'build',
          name: 'Build',
          state: 'running',
          rounds: 1,
          agentId: 'codex',
          sessionId: 'remote-only-sid',
          hostId: 'remote-linux',
          hostName: 'kettu-it2',
        }),
        makeStep({ id: 'ship', name: 'Ship it', state: 'not_reached' }),
      ],
      rounds: [
        makeRound({
          id: 'r-1',
          stepId: 'design',
          state: 'done',
          sessionId: 'step-design-1',
          endedAt: BASE_NOW - 20_000,
          outcome: 'Done',
        }),
        makeRound({
          id: 'r-2',
          stepId: 'build',
          state: 'working',
          by: { agentId: 'codex', model: 'gpt-5', effort: null },
          sessionId: 'remote-only-sid',
          hostId: 'remote-linux',
          hostName: 'kettu-it2',
          startedAt: BASE_NOW - 15_000,
        }),
      ],
    })
    const snap3 = buildHostActivitySnapshot({
      now: BASE_NOW,
      sessions: [],
      tasks: [remoteStep],
    })
    expect(snap3.running[0]).toMatchObject({
      sessionId: 'step-design-1',
      agentId: 'codex',
      body: 'Running on kettu-it2',
      phase: 'working',
      plan: { done: 1, total: 3, current: 'Build', lastCompleted: 'Design' },
    })
  })

  it('等待人工审核、人工步骤、交互回复及权限确认均在 running 中保活并写入 waitingMeta', () => {
    // 1. 等待人工审核（reviewing）
    const reviewingTask = makeTask({
      needsYou: true,
      needKinds: ['review'],
      running: false,
      steps: [
        makeStep({
          id: 'design',
          name: 'Design',
          state: 'needs_you',
          rounds: 1,
          agentId: 'claude-code',
          sessionId: 'step-design-1',
        }),
        makeStep({ id: 'build', name: 'Build', state: 'not_reached' }),
        makeStep({ id: 'ship', name: 'Ship it', state: 'not_reached' }),
      ],
      rounds: [makeRound({ state: 'reviewing', startedAt: BASE_NOW - 30_000 })],
      needs: [{ kind: 'review', stepId: 'design', roundId: 'r-1' }],
    })
    const reviewSnap = buildHostActivitySnapshot({
      now: BASE_NOW,
      sessions: [],
      tasks: [reviewingTask],
    })
    expect(reviewSnap.running).toHaveLength(1)
    expect(reviewSnap.running[0]).toMatchObject({
      sessionId: 'step-design-1',
      body: 'Waiting for review',
      plan: { done: 0, total: 3, current: 'Design' },
    })
    expect(reviewSnap.waitingMeta['step-design-1']).toEqual({
      agentId: 'claude-code',
      title: 'Fix Live Activity',
      since: BASE_NOW - 30_000,
      project: 'Kettu',
    })

    // 2. 交互步骤等待用户回复（awaitingUser）
    const interactiveTask = makeTask({
      id: 't-interactive1',
      needsYou: false,
      running: false,
      rounds: [
        makeRound({
          id: 'r-i1',
          stepId: 'design',
          state: 'working',
          sessionId: 'step-interactive-1',
          awaitingUser: true,
        }),
      ],
      steps: [
        makeStep({
          id: 'design',
          name: 'Design',
          state: 'needs_you',
          rounds: 1,
          sessionId: 'step-interactive-1',
        }),
        makeStep({ id: 'build', name: 'Build', state: 'not_reached' }),
      ],
    })
    const interactiveSnap = buildHostActivitySnapshot({
      now: BASE_NOW,
      sessions: [],
      tasks: [interactiveTask],
      stepSessionSummary: (id) =>
        id === 'step-interactive-1'
          ? makeSession({ id, origin: 'task', updatedAt: BASE_NOW - 4_000 })
          : null,
    })
    expect(interactiveSnap.running[0]).toMatchObject({
      sessionId: 'step-interactive-1',
      body: 'Waiting for your reply',
    })
    expect(interactiveSnap.waitingMeta['step-interactive-1']).toEqual({
      agentId: 'claude-code',
      title: 'Fix Live Activity',
      since: BASE_NOW - 4_000,
      project: 'Kettu',
    })

    // 3. 人工决策步骤（person，无独立步骤会话）
    const personTask = makeTask({
      id: 't-person000001',
      needsYou: true,
      needKinds: ['person'],
      running: false,
      steps: [
        makeStep({
          id: 'design',
          name: 'Design',
          state: 'done',
          rounds: 1,
          sessionId: 'step-design-1',
        }),
        makeStep({
          id: 'build',
          name: 'Build',
          state: 'done',
          rounds: 1,
          sessionId: 'step-build-1',
        }),
        makeStep({ id: 'ship', name: 'Ship it', state: 'needs_you', rounds: 1 }),
      ],
      rounds: [
        makeRound({ id: 'r-1', stepId: 'design', state: 'done', sessionId: 'step-design-1' }),
        makeRound({ id: 'r-2', stepId: 'build', state: 'done', sessionId: 'step-build-1' }),
        makeRound({
          id: 'r-3',
          stepId: 'ship',
          state: 'person',
          by: null,
          sessionId: null,
          startedAt: BASE_NOW - 8_000,
        }),
      ],
      needs: [{ kind: 'person', stepId: 'ship', roundId: 'r-3' }],
    })
    const personSnap = buildHostActivitySnapshot({
      now: BASE_NOW,
      sessions: [],
      tasks: [personTask],
    })
    expect(personSnap.running[0]).toMatchObject({
      sessionId: 'step-build-1',
      body: 'Waiting for your answer',
      plan: { done: 2, total: 3, current: 'Ship it', lastCompleted: 'Build' },
    })
    expect(personSnap.waitingMeta['step-build-1']).toEqual({
      agentId: 'claude-code',
      title: 'Fix Live Activity',
      since: BASE_NOW - 8_000,
      project: 'Kettu',
    })

    // 4. 步骤会话内待权限审批（asking / permissionCount > 0）
    const askingTask = makeTask({
      id: 't-asking000001',
      needsYou: true,
      needKinds: ['asking'],
      rounds: [
        makeRound({
          id: 'r-ask',
          stepId: 'build',
          state: 'working',
          by: { agentId: 'codex', model: 'gpt-5', effort: null },
          sessionId: 'step-build-ask',
          asking: true,
        }),
      ],
      needs: [{ kind: 'asking', stepId: 'build', roundId: 'r-ask', sessionId: 'step-build-ask' }],
    })
    const askingSnap = buildHostActivitySnapshot({
      now: BASE_NOW,
      sessions: [],
      tasks: [askingTask],
      stepSessionSummary: (id) =>
        id === 'step-build-ask'
          ? makeSession({
              id,
              agentId: 'codex',
              origin: 'task',
              status: 'awaiting_permission',
              permissionCount: 1,
              updatedAt: BASE_NOW - 2_000,
            })
          : null,
    })
    expect(askingSnap.running).toHaveLength(1)
    expect(askingSnap.waitingMeta['step-build-ask']).toEqual({
      agentId: 'codex',
      title: 'Fix Live Activity',
      since: BASE_NOW - 2_000,
      project: 'Kettu',
    })
  })

  it('keeps a reply out of ended until its background tasks end (#9931)', () => {
    const replied = makeSession({
      attention: 'unread',
      lastTurn: { endedAt: BASE_NOW - 1_000, reason: 'end_turn', summary: 'Started the build' },
      stillRunning: { commands: 1, subagents: 0, reportsBack: true },
    })
    const endedOf = (session: SessionSummary) =>
      buildHostActivitySnapshot({ now: BASE_NOW, sessions: [session], tasks: [] }).ended
    expect(endedOf(replied)).toEqual([])
    expect(endedOf({ ...replied, stillRunning: null })).toHaveLength(1)
  })

  describe('background tasks after a reply (#10487)', () => {
    const REPLIED_AT = BASE_NOW - 60 * 60_000
    const replied = (overrides: Partial<SessionSummary> = {}) =>
      makeSession({
        attention: 'unread',
        lastTurn: { endedAt: REPLIED_AT, reason: 'end_turn', summary: 'Started the build' },
        stillRunning: { commands: 1, subagents: 1, monitors: 1, scheduled: 2, reportsBack: true },
        ...overrides,
      })
    const at = (report: LiveActivityReport, now: number, session: SessionSummary) =>
      report.next({ now, sessions: [session], tasks: [] })

    it('lists the reply with its tasks, without the scheduled ones, and not as running', () => {
      const snap = at(new LiveActivityReport(), BASE_NOW, replied())!
      expect(snap.running).toEqual([])
      expect(snap.ended).toEqual([])
      expect(snap.background).toEqual([
        {
          sessionId: 'session-1',
          agentId: 'claude-code',
          title: 'Origin chat',
          endedAt: REPLIED_AT,
          body: 'Started the build',
          project: 'Kettu',
          backgroundTasks: 3,
        },
      ])
      expect(parseHostActivity(JSON.parse(JSON.stringify(snap)))).toEqual(snap)
    })

    it('leaves out scheduled wake-ups alone, replies already read and failed turns', () => {
      const listed = (session: SessionSummary) =>
        buildHostActivitySnapshot({ now: BASE_NOW, sessions: [session], tasks: [] }).background
      const scheduled = { commands: 0, subagents: 0, scheduled: 1, reportsBack: true }
      expect(listed(replied({ stillRunning: scheduled }))).toEqual([])
      expect(listed(replied({ attention: 'none' }))).toEqual([])
      expect(
        listed(
          replied({ attention: 'error', lastTurn: { endedAt: REPLIED_AT, reason: 'failed' } }),
        ),
      ).toEqual([])
      expect(listed(replied({ origin: 'bot_work' }))).toEqual([])
    })

    it('is done from when the last task ends, however long ago the reply was', () => {
      const report = new LiveActivityReport()
      at(report, BASE_NOW, replied())
      const done = replied({ stillRunning: null })
      const snap = at(report, BASE_NOW + 5_000, done)!
      expect(snap.background).toEqual([])
      expect(snap.ended).toMatchObject([{ sessionId: 'session-1', endedAt: BASE_NOW + 5_000 }])
      // The same state later is no news, and the moment does not move.
      expect(at(report, BASE_NOW + 60_000, done)).toBeNull()
      expect(at(report, BASE_NOW + 5_000 + HOST_ACTIVITY_ENDED_WINDOW_MS + 1, done)!.ended).toEqual(
        [],
      )
    })

    it('goes back to running when a task wakes the agent, whose next reply ends by itself', () => {
      const report = new LiveActivityReport()
      at(report, BASE_NOW, replied())
      const woken = at(
        report,
        BASE_NOW + 1_000,
        replied({ status: 'running', phase: 'thinking', attention: 'none', lastTurn: null }),
      )!
      expect(woken.running).toHaveLength(1)
      expect(woken.running[0]).not.toHaveProperty('waitsOnBackground')
      expect(woken.background).toEqual([])
      const next = replied({
        stillRunning: null,
        lastTurn: { endedAt: BASE_NOW + 2_000, reason: 'end_turn' },
      })
      expect(at(report, BASE_NOW + 9_000, next)!.ended).toMatchObject([
        { endedAt: BASE_NOW + 2_000 },
      ])
    })

    it('marks a turn held open for its tasks, which only a newer phone app tells apart', () => {
      const held = replied({
        status: 'running',
        phase: 'waiting_background',
        attention: 'none',
        lastTurn: null,
      })
      const snap = at(new LiveActivityReport(), BASE_NOW, held)!
      expect(snap.running).toMatchObject([{ sessionId: 'session-1', waitsOnBackground: true }])
      expect(snap.background).toMatchObject([{ backgroundTasks: 3, turnOpen: true }])
      expect(parseHostActivity(JSON.parse(JSON.stringify(snap)))).toEqual(snap)
    })

    it('keeps scheduled-only waiting_background sessions out of running and background while forwarding optional scheduled metadata', () => {
      const nextAt = BASE_NOW + 3 * 60 * 60_000
      const waitingScheduled = makeSession({
        id: 'session-scheduled',
        status: 'running',
        phase: 'waiting_background',
        attention: 'none',
        lastTurn: null,
        stillRunning: {
          commands: 0,
          subagents: 0,
          scheduled: 1,
          nextScheduledAt: nextAt,
          reportsBack: true,
        },
      })
      const snap = buildHostActivitySnapshot({
        now: BASE_NOW,
        sessions: [waitingScheduled],
        tasks: [],
      })
      expect(snap.running).toEqual([])
      expect(snap.background ?? []).toEqual([])
      expect(snap.follow?.bySession['session-scheduled']).toMatchObject({
        scheduled: 1,
        nextScheduledAt: nextAt,
      })
      expect(parseHostActivity(JSON.parse(JSON.stringify(snap)))).toEqual(snap)

      // Once the scheduled job actually fires and wakes the turn, it enters running immediately.
      const fired = buildHostActivitySnapshot({
        now: nextAt,
        sessions: [{ ...waitingScheduled, phase: 'thinking' }],
        tasks: [],
      })
      expect(fired.running).toMatchObject([{ sessionId: 'session-scheduled' }])
    })
  })

  it('任务完成进入 ended 2 分钟窗口，超时或已读后自然清空', () => {
    const doneTask = makeTask({
      status: 'done',
      end: 'done',
      running: false,
      unread: true,
      createdAt: BASE_NOW - 180_000,
      endedAt: BASE_NOW - 30_000,
      updatedAt: BASE_NOW - 30_000,
      steps: [
        makeStep({
          id: 'design',
          name: 'Design',
          state: 'done',
          rounds: 1,
          sessionId: 'step-design-1',
        }),
        makeStep({
          id: 'build',
          name: 'Build',
          state: 'done',
          rounds: 1,
          sessionId: 'step-build-1',
        }),
      ],
      rounds: [
        makeRound({
          id: 'r-2',
          stepId: 'build',
          state: 'done',
          sessionId: 'step-build-1',
          endedAt: BASE_NOW - 30_000,
          note: 'All checks passed\nDetails...',
        }),
      ],
    })

    const activeEnded = buildHostActivitySnapshot({
      now: BASE_NOW,
      sessions: [],
      tasks: [doneTask],
    })
    expect(activeEnded.running).toEqual([])
    expect(activeEnded.error).toEqual([])
    expect(activeEnded.ended).toEqual([
      {
        sessionId: 'step-build-1',
        agentId: 'claude-code',
        title: 'Fix Live Activity',
        endedAt: BASE_NOW - 30_000,
        workedMs: 150_000,
        body: 'All checks passed',
        project: 'Kettu',
      },
    ])

    // 超过 2 分钟窗口后退出
    const expiredEnded = buildHostActivitySnapshot({
      now: BASE_NOW + HOST_ACTIVITY_ENDED_WINDOW_MS,
      sessions: [],
      tasks: [doneTask],
    })
    expect(expiredEnded.ended).toEqual([])

    // 标为已读后立即退出
    const readEnded = buildHostActivitySnapshot({
      now: BASE_NOW,
      sessions: [],
      tasks: [{ ...doneTask, unread: false }],
    })
    expect(readEnded.ended).toEqual([])
  })

  it('任务失败（stuck / end_merge）进入 error 15 分钟窗口；并行分支仍在跑时继续留 running', () => {
    const stuckTask = makeTask({
      status: 'running',
      running: false,
      needsYou: true,
      error: true,
      unread: true,
      updatedAt: BASE_NOW - 60_000,
      steps: [
        makeStep({
          id: 'design',
          name: 'Design',
          state: 'error',
          rounds: 1,
          sessionId: 'step-design-1',
        }),
        makeStep({ id: 'build', name: 'Build', state: 'not_reached' }),
      ],
      rounds: [
        makeRound({
          id: 'r-1',
          stepId: 'design',
          state: 'stuck',
          sessionId: 'step-design-1',
          stuck: { reason: 'start_failed', detail: 'Agent process exited with 1' },
        }),
      ],
      needs: [
        {
          kind: 'stuck',
          stepId: 'design',
          roundId: 'r-1',
          reason: 'start_failed',
          detail: 'Agent process exited with 1',
        },
      ],
    })

    const errorSnap = buildHostActivitySnapshot({
      now: BASE_NOW,
      sessions: [],
      tasks: [stuckTask],
    })
    expect(errorSnap.running).toEqual([])
    expect(errorSnap.error).toEqual([
      {
        sessionId: 'step-design-1',
        agentId: 'claude-code',
        title: 'Fix Live Activity',
        endedAt: BASE_NOW - 60_000,
        body: 'Agent process exited with 1',
        project: 'Kettu',
      },
    ])

    // 超过 15 分钟窗口后自然退出
    const expiredError = buildHostActivitySnapshot({
      now: BASE_NOW + HOST_ACTIVITY_ERROR_WINDOW_MS,
      sessions: [],
      tasks: [stuckTask],
    })
    expect(expiredError.error).toEqual([])

    // 并行分支里另一条步骤仍在跑时，整任务保留在 running 而不同时占 error
    const parallelMixed = makeTask({
      ...stuckTask,
      running: true,
      rounds: [
        ...stuckTask.rounds,
        makeRound({
          id: 'r-2',
          stepId: 'build',
          state: 'working',
          sessionId: 'step-build-1',
          startedAt: BASE_NOW - 5_000,
        }),
      ],
    })
    const parallelSnap = buildHostActivitySnapshot({
      now: BASE_NOW,
      sessions: [],
      tasks: [parallelMixed],
    })
    expect(parallelSnap.running).toHaveLength(1)
    expect(parallelSnap.running[0]!.sessionId).toBe('step-build-1')
    expect(parallelSnap.error).toEqual([])

    // 结束合并冲突（end_merge）同样进入 error 15 分钟窗口
    const mergeFailedTask = makeTask({
      id: 't-mergefail001',
      status: 'running',
      running: false,
      needsYou: true,
      error: true,
      unread: true,
      updatedAt: BASE_NOW - 10_000,
      rounds: [
        makeRound({ id: 'r-m1', stepId: 'build', state: 'done', sessionId: 'step-merge-1' }),
      ],
      needs: [
        {
          kind: 'end_merge',
          stepId: 'build',
          conflicts: ['src/index.ts'],
          error: null,
        },
      ],
    })
    const mergeSnap = buildHostActivitySnapshot({
      now: BASE_NOW,
      sessions: [],
      tasks: [mergeFailedTask],
    })
    expect(mergeSnap.running).toEqual([])
    expect(mergeSnap.error).toEqual([
      {
        sessionId: 'step-merge-1',
        agentId: 'claude-code',
        title: 'Fix Live Activity',
        endedAt: BASE_NOW - 10_000,
        body: 'Branch merge conflict',
        project: 'Kettu',
      },
    ])
  })

  it('任务取消、丢弃或归档后彻底清空，不进入任何快照槽位', () => {
    const cancelled = makeTask({
      id: 't-cancelled001',
      status: 'cancelled',
      end: null,
      running: false,
      unread: true,
      endedAt: BASE_NOW - 1_000,
    })
    const dropped = makeTask({
      id: 't-dropped00001',
      status: 'dropped',
      end: 'dropped',
      running: false,
      unread: true,
      endedAt: BASE_NOW - 1_000,
    })
    const archived = makeTask({
      id: 't-archived0001',
      status: 'running',
      archivedAt: BASE_NOW - 500,
    })

    const snap = buildHostActivitySnapshot({
      now: BASE_NOW,
      sessions: [],
      tasks: [cancelled, dropped, archived],
    })
    expect(snap).toEqual({
      running: [],
      error: [],
      ended: [],
      background: [],
      limit: null,
      waitingMeta: {},
    })
  })

  it('普通会话与工作流并存时遵循顶层优先时间倒序排序，并在共享原发起会话 ID 时严格去重', () => {
    const olderNormal = makeSession({
      id: 'normal-old',
      status: 'running',
      turnStartedAt: BASE_NOW - 60_000,
      parentId: null,
    })
    const newerNormal = makeSession({
      id: 'normal-new',
      status: 'running',
      turnStartedAt: BASE_NOW - 10_000,
      parentId: null,
      permissionCount: 1,
      updatedAt: BASE_NOW - 5_000,
    })
    const subagent = makeSession({
      id: 'sub-1',
      status: 'running',
      turnStartedAt: BASE_NOW - 1_000,
      parentId: 'normal-new',
    })
    // 工作流 A 处于两者之间启动，应排在 newerNormal 之后、olderNormal 之前，且高于子会话 subagent。
    const middleWorkflow = makeTask({
      id: 't-middle000001',
      createdAt: BASE_NOW - 30_000,
      rounds: [makeRound({ sessionId: 'step-middle-1' })],
    })
    // 工作流 B 刚从正在运行的 normal-new 启动且尚无步骤会话，应退避为 task.id 避免 sessionId 撞车，
    // 同时不得覆盖 normal-new 原有的 waitingMeta。
    const collidingWorkflow = makeTask({
      id: 't-collide00001',
      title: 'Colliding flow',
      createdAt: BASE_NOW - 20_000,
      from: { sessionId: 'normal-new' },
      rounds: [makeRound({ state: 'person', sessionId: null, by: null })],
      needs: [{ kind: 'person', stepId: 'design', roundId: 'r-1' }],
      needsYou: true,
    })

    const snap = buildHostActivitySnapshot({
      now: BASE_NOW,
      sessions: [olderNormal, newerNormal, subagent],
      tasks: [middleWorkflow, collidingWorkflow],
    })

    expect(snap.running.map((item) => item.sessionId)).toEqual([
      'normal-new',
      't-collide00001',
      'step-middle-1',
      'normal-old',
      'sub-1',
    ])
    // 所有 running 条目 sessionId 严格唯一
    expect(new Set(snap.running.map((item) => item.sessionId)).size).toBe(snap.running.length)
    // normal-new 原有 waitingMeta 不被工作流覆盖，碰撞工作流自己的等待元数据落在 t-collide00001 下
    expect(snap.waitingMeta['normal-new']?.title).toBe('Origin chat')
    expect(snap.waitingMeta['t-collide00001']?.title).toBe('Colliding flow')

    // error 与 ended 槽位同样按 endedAt 降序并在共享原会话 ID 时去重
    const normalEnded = makeSession({
      id: 'shared-origin',
      status: 'ready',
      attention: 'unread',
      lastTurn: {
        endedAt: BASE_NOW - 20_000,
        reason: 'end_turn',
        summary: 'Normal turn finished',
      },
    })
    const workflowEndedNewer = makeTask({
      id: 't-ended0000001',
      title: 'Workflow done',
      status: 'done',
      end: 'done',
      running: false,
      unread: true,
      from: { sessionId: 'shared-origin' },
      rounds: [],
      endedAt: BASE_NOW - 5_000,
      updatedAt: BASE_NOW - 5_000,
    })
    const normalError = makeSession({
      id: 'normal-err',
      status: 'failed',
      attention: 'error',
      lastTurn: {
        endedAt: BASE_NOW - 15_000,
        reason: 'failed',
        error: 'Command failed',
      },
    })
    const workflowErrorNewer = makeTask({
      id: 't-err000000001',
      title: 'Workflow error',
      status: 'running',
      running: false,
      needsYou: true,
      error: true,
      unread: true,
      updatedAt: BASE_NOW - 3_000,
      rounds: [
        makeRound({
          id: 'r-err',
          stepId: 'design',
          state: 'stuck',
          sessionId: 'step-err-1',
          stuck: { reason: 'no_report', detail: null },
        }),
      ],
      needs: [
        { kind: 'stuck', stepId: 'design', roundId: 'r-err', reason: 'no_report', detail: null },
      ],
    })

    const mixedRecent = buildHostActivitySnapshot({
      now: BASE_NOW,
      sessions: [normalEnded, normalError],
      tasks: [workflowEndedNewer, workflowErrorNewer],
    })
    expect(mixedRecent.ended.map((item) => item.sessionId)).toEqual([
      't-ended0000001',
      'shared-origin',
    ])
    expect(mixedRecent.error.map((item) => item.sessionId)).toEqual(['step-err-1', 'normal-err'])
    expect(mixedRecent.error[0]!.body).toBe('Design failed')
  })

  it('端到端联动 parseHostActivity 与 Notifier：工作流跨步骤/审批/审阅全程保活，完成 2 分钟后自然结束', () => {
    vi.useFakeTimers()
    try {
      vi.setSystemTime(BASE_NOW)
      const device: { id: string; push: DevicePush } = {
        id: 'iphone',
        push: {
          target: {
            apns: { token: 'a1'.repeat(32), environment: 'sandbox' },
            activity: {
              start: 'b2'.repeat(32),
              update: 'c3'.repeat(32),
              version: LIVE_ACTIVITY_V2,
            },
          },
          choices: { ...DEFAULT_CHOICES, onlyAway: false },
        },
      }
      const jobs: PushJob[] = []
      const notifier = new Notifier({
        devices: () => [device],
        showing: () => false,
        send: (job) => jobs.push(job),
        mergeMs: 10,
      })

      const pushSnapshot = (snap: ReturnType<typeof buildHostActivitySnapshot>): void => {
        const parsed = parseHostActivity(snap)
        expect(parsed).not.toBeNull()
        notifier.setActivity(parsed!)
        vi.advanceTimersByTime(20)
      }

      // 1. 原会话空闲，工作流 Step 1 开始运行 -> 发送 running update 保活，不发 end
      pushSnapshot(
        buildHostActivitySnapshot({
          now: Date.now(),
          sessions: [makeSession({ id: 'origin-chat', status: 'ready' })],
          tasks: [makeTask()],
        }),
      )
      expect(jobs.at(-1)).toMatchObject({
        type: 'activity',
        action: 'update',
        payload: {
          kind: 'running',
          sessionId: 'step-design-1',
          plan: { done: 0, total: 3, current: 'Design' },
        },
      })

      // 2. Step 1 弹出权限请求 -> host:waiting 与 waitingMeta 联手升为 P1 waiting
      const askingTask = makeTask({
        needsYou: true,
        needKinds: ['asking'],
        rounds: [makeRound({ sessionId: 'step-design-1', asking: true })],
        needs: [{ kind: 'asking', stepId: 'design', roundId: 'r-1', sessionId: 'step-design-1' }],
      })
      notifier.setWaiting({ 'step-design-1': ['req-1'] })
      pushSnapshot(
        buildHostActivitySnapshot({
          now: Date.now(),
          sessions: [makeSession({ id: 'origin-chat', status: 'ready' })],
          tasks: [askingTask],
        }),
      )
      expect(jobs.at(-1)).toMatchObject({
        type: 'activity',
        action: 'update',
        payload: {
          kind: 'waiting',
          count: 1,
          sessionId: 'step-design-1',
          title: 'Fix Live Activity',
          agentId: 'claude-code',
        },
      })

      // 3. 权限通过，Step 1 结束并进入 Step 2 切换间隙 -> 回落 P3 running（不发 end）
      notifier.setWaiting({})
      const switchingTask = makeTask({
        steps: [
          makeStep({
            id: 'design',
            name: 'Design',
            state: 'done',
            rounds: 1,
            sessionId: 'step-design-1',
          }),
          makeStep({ id: 'build', name: 'Build', state: 'waiting' }),
          makeStep({ id: 'ship', name: 'Ship it', state: 'not_reached' }),
        ],
        rounds: [makeRound({ state: 'done', sessionId: 'step-design-1', endedAt: Date.now() })],
        waiting: [{ stepId: 'build', since: Date.now(), blocked: null, pick: null }],
      })
      pushSnapshot(
        buildHostActivitySnapshot({
          now: Date.now(),
          sessions: [],
          tasks: [switchingTask],
        }),
      )
      expect(jobs.at(-1)).toMatchObject({
        type: 'activity',
        action: 'update',
        payload: {
          kind: 'running',
          sessionId: 'step-design-1',
          plan: { done: 1, total: 3, current: 'Build', lastCompleted: 'Design' },
        },
      })

      // 4. 工作流进入人工审核 -> 继续保活不发 end
      const reviewingTask = makeTask({
        running: false,
        needsYou: true,
        steps: [
          makeStep({
            id: 'design',
            name: 'Design',
            state: 'done',
            rounds: 1,
            sessionId: 'step-design-1',
          }),
          makeStep({
            id: 'build',
            name: 'Build',
            state: 'needs_you',
            rounds: 1,
            sessionId: 'step-build-1',
          }),
          makeStep({ id: 'ship', name: 'Ship it', state: 'not_reached' }),
        ],
        rounds: [
          makeRound({ id: 'r-1', stepId: 'design', state: 'done', sessionId: 'step-design-1' }),
          makeRound({ id: 'r-2', stepId: 'build', state: 'reviewing', sessionId: 'step-build-1' }),
        ],
        needs: [{ kind: 'review', stepId: 'build', roundId: 'r-2' }],
      })
      pushSnapshot(
        buildHostActivitySnapshot({
          now: Date.now(),
          sessions: [],
          tasks: [reviewingTask],
        }),
      )
      expect(jobs.at(-1)).toMatchObject({
        type: 'activity',
        action: 'update',
        payload: {
          kind: 'running',
          sessionId: 'step-build-1',
          body: 'Waiting for review',
        },
      })
      expect(jobs.some((j) => j.type === 'activity' && j.action === 'end')).toBe(false)

      // 5. 工作流全部完成 -> 切入 P4 turn-ended，2 分钟窗口到期后由 Notifier 自动发 end
      const finishedAt = Date.now()
      const doneTask = makeTask({
        status: 'done',
        end: 'done',
        running: false,
        unread: true,
        endedAt: finishedAt,
        updatedAt: finishedAt,
        rounds: [
          makeRound({
            id: 'r-2',
            stepId: 'build',
            state: 'done',
            sessionId: 'step-build-1',
            endedAt: finishedAt,
            note: 'Feature shipped',
          }),
        ],
      })
      pushSnapshot(
        buildHostActivitySnapshot({
          now: finishedAt,
          sessions: [],
          tasks: [doneTask],
        }),
      )
      expect(jobs.at(-1)).toMatchObject({
        type: 'activity',
        action: 'update',
        payload: {
          kind: 'turn-ended',
          sessionId: 'step-build-1',
          body: 'Feature shipped',
        },
      })

      vi.advanceTimersByTime(HOST_ACTIVITY_ENDED_WINDOW_MS + 50)
      expect(jobs.at(-1)).toMatchObject({
        type: 'activity',
        action: 'end',
      })
      notifier.stop()
    } finally {
      vi.useRealTimers()
    }
  })

  it('uses structured v2 step prefix and workflowShortName in plan progress and waitingMeta titles', () => {
    const task = makeTask({
      workflowShortName: 'Feature',
      steps: [
        makeStep({
          id: 'design',
          name: 'Design',
          prefix: '01 Design',
          state: 'needs_you',
          rounds: 2,
          agentId: 'claude-code',
          sessionId: 'step-design-2',
          generatedTitle: 'Draft API schema',
        }),
        makeStep({ id: 'build', name: 'Build', prefix: '02 Build', state: 'not_reached' }),
      ],
      rounds: [
        makeRound({
          id: 'r-2',
          stepId: 'design',
          n: 2,
          state: 'reviewing',
          sessionId: 'step-design-2',
          generatedTitle: 'Draft API schema',
        }),
      ],
      needs: [{ kind: 'review', stepId: 'design', roundId: 'r-2' }],
    })

    const snap = buildHostActivitySnapshot({
      now: BASE_NOW,
      sessions: [],
      tasks: [task],
    })

    expect(snap.running[0]?.plan?.current).toBe('01 Design')
    expect(snap.waitingMeta['step-design-2']?.title).toBe(
      '[Feature · 01 Design · R2] Draft API schema',
    )
    expect(parseHostActivity(snap)).toEqual(snap)
  })
})

describe('buildHostActivitySnapshot follow metadata and entity catalog (#9844)', () => {
  it('captures local Bot, project, parent, task, and liveness metadata while excluding scratch and bot_main from projectPath', () => {
    const localBotMain = makeSession({
      id: 'bot-main-1',
      origin: 'bot_main',
      projectPath: '/work/kettu',
      status: 'running',
      turnStartedAt: BASE_NOW - 5_000,
      bot: { botId: 'bot-dev', role: 'main', homeHostId: null, botName: 'Dev' },
    })
    const localBotWork = makeSession({
      id: 'bot-work-1',
      origin: 'bot_work',
      projectPath: '/work/kettu',
      status: 'running',
      turnStartedAt: BASE_NOW - 4_000,
      bot: { botId: 'bot-dev', role: 'work', homeHostId: null, botName: 'Dev' },
    })
    const remoteBotWork = makeSession({
      id: 'remote-bot-work-1',
      origin: 'bot_work',
      projectPath: '/work/kettu',
      status: 'running',
      turnStartedAt: BASE_NOW - 3_000,
      bot: { botId: 'bot-dev', role: 'work', homeHostId: 'other-host', botName: 'Dev' },
    })
    const scratchSession = makeSession({
      id: 'scratch-1',
      projectPath: '/tmp/scratch-1',
      scratch: true,
      status: 'running',
      turnStartedAt: BASE_NOW - 2_000,
    })
    const subagent = makeSession({
      id: 'sub-1',
      origin: 'subagent',
      parentId: 'parent-1',
      projectPath: '/work/kettu',
      status: 'running',
      turnStartedAt: BASE_NOW - 1_000,
    })
    const snap = buildHostActivitySnapshot({
      now: BASE_NOW,
      sessions: [localBotMain, localBotWork, remoteBotWork, scratchSession, subagent],
      tasks: [makeTask({ projectPath: '/work/kettu' })],
      bots: [{ id: 'bot-dev', name: 'Dev', mainSessionId: 'bot-main-1', paused: false }],
      projects: [{ path: '/work/kettu', name: 'Kettu' }],
      activeSessionIds: [
        'bot-main-1',
        'bot-work-1',
        'remote-bot-work-1',
        'scratch-1',
        'sub-1',
        'idle-old',
      ],
      activeTaskIds: ['t-111111111111', 't-older-done'],
    })

    expect(snap.follow?.bySession['bot-main-1']).toMatchObject({
      botId: 'bot-dev',
      botName: 'Dev',
      botMain: true,
    })
    expect(snap.follow?.bySession['bot-main-1']?.projectPath).toBeUndefined()

    expect(snap.follow?.bySession['bot-work-1']).toMatchObject({
      botId: 'bot-dev',
      botName: 'Dev',
      projectPath: '/work/kettu',
    })
    // A remote Bot's work on this host does not claim local Bot ownership.
    expect(snap.follow?.bySession['remote-bot-work-1']?.botId).toBeUndefined()
    expect(snap.follow?.bySession['remote-bot-work-1']?.projectPath).toBe('/work/kettu')

    expect(snap.follow?.bySession['scratch-1']).toMatchObject({ scratch: true })
    expect(snap.follow?.bySession['scratch-1']?.projectPath).toBeUndefined()

    expect(snap.follow?.bySession['sub-1']).toMatchObject({
      parentId: 'parent-1',
      projectPath: '/work/kettu',
    })
    expect(snap.follow?.tasks?.['t-111111111111']).toMatchObject({
      status: 'running',
      projectPath: '/work/kettu',
      steps: ['running', 'not_reached', 'not_reached'],
      done: 0,
      total: 3,
    })
    expect(snap.follow?.tasks?.['t-older-done']).toEqual({ title: '', status: 'done' })
    expect(snap.follow?.sessions).toContain('idle-old')
    expect(snap.follow?.bots).toEqual({
      'bot-dev': { name: 'Dev', mainSessionId: 'bot-main-1' },
    })
    expect(snap.follow?.projects).toEqual({ '/work/kettu': { name: 'Kettu' } })
    expect(parseHostActivity(snap)).toEqual(snap)
  })

  it('truncates follow bySession lastLine and task line to 300 UTF-16 units without splitting surrogate pairs', () => {
    const longWithEmoji = `${'a'.repeat(299)}🚀${'b'.repeat(120)}`
    const longTaskNote = 'x'.repeat(450)
    const longErrorText = 'e'.repeat(450)
    const longRunningDetail = 'r'.repeat(450)

    const doneSession = makeSession({
      id: 'sess-long-done',
      status: 'ready',
      lastTurn: {
        reason: 'end_turn',
        endedAt: BASE_NOW - 10_000,
        summary: `${longWithEmoji}\nsecond line ignored`,
      },
    })
    const errSession = makeSession({
      id: 'sess-long-err',
      status: 'ready',
      attention: 'error',
      lastTurn: {
        reason: 'failed',
        endedAt: BASE_NOW - 5_000,
        error: longErrorText,
      },
    })
    const runningTask = makeTask({
      id: 'task-long-run',
      projectPath: '/work/kettu',
      rounds: [
        makeRound({
          id: 'r-run',
          stepId: 'design',
          state: 'working',
          sessionId: 'step-long-run',
          queuedAt: BASE_NOW - 5_000,
          startedAt: BASE_NOW - 4_000,
        }),
      ],
    })
    const doneTask = makeTask({
      id: 'task-long-done',
      status: 'done',
      endedAt: BASE_NOW - 10_000,
      rounds: [
        makeRound({
          id: 'r-done',
          stepId: 'design',
          state: 'done',
          sessionId: 'step-done',
          note: longTaskNote,
          queuedAt: BASE_NOW - 20_000,
          startedAt: BASE_NOW - 19_000,
          endedAt: BASE_NOW - 10_000,
        }),
      ],
    })
    const errTask = makeTask({
      id: 'task-long-err',
      status: 'running',
      rounds: [
        makeRound({
          id: 'r-stuck',
          stepId: 'design',
          state: 'stuck',
          sessionId: 'step-stuck',
          queuedAt: BASE_NOW - 20_000,
          startedAt: BASE_NOW - 19_000,
          endedAt: BASE_NOW - 5_000,
        }),
      ],
      needs: [
        {
          kind: 'stuck',
          stepId: 'design',
          roundId: 'r-stuck',
          reason: 'no_report',
          detail: longErrorText,
        },
      ],
    })

    const snap = buildHostActivitySnapshot({
      now: BASE_NOW,
      sessions: [doneSession, errSession],
      tasks: [runningTask, doneTask, errTask],
      stepSessionSummary: (sid) =>
        sid === 'step-long-run'
          ? makeSession({
              id: 'step-long-run',
              status: 'running',
              activity: {
                entryId: 'act-1',
                toolKind: 'execute',
                title: 'Run',
                detail: longRunningDetail,
                startedAt: BASE_NOW - 3_000,
              },
            })
          : null,
    })

    const doneLine = snap.follow?.bySession['sess-long-done']?.lastLine
    expect(doneLine).toBe('a'.repeat(299))
    expect(doneLine?.length).toBeLessThanOrEqual(300)
    expect(snap.follow?.bySession['sess-long-err']?.lastLine).toBe('e'.repeat(300))
    expect(snap.follow?.tasks?.['task-long-run']?.line).toBe('r'.repeat(300))
    expect(snap.follow?.tasks?.['task-long-done']?.line).toBe('x'.repeat(300))
    expect(snap.follow?.tasks?.['task-long-err']?.line).toBe('e'.repeat(300))
  })

  it('keeps an explicitly followed session in background after reading the reply on desktop until background tasks finish', () => {
    vi.useFakeTimers()
    try {
      vi.setSystemTime(BASE_NOW)
      const followToken = '44'.repeat(32)
      const followSubject: PushFollowTarget['subject'] = {
        kind: 'session',
        sessionId: 'sess-bg-read',
      }
      const device: { id: string; push: DevicePush } = {
        id: 'phone-v4',
        push: {
          target: {
            apns: { token: 'a'.repeat(64), environment: 'sandbox' },
            activity: {
              start: 'b'.repeat(64),
              update: 'c'.repeat(64),
              version: LIVE_ACTIVITY_V4,
              follows: [{ token: followToken, subject: followSubject }],
            },
          },
          choices: { ...DEFAULT_CHOICES, onlyAway: false },
        },
      }
      const jobs: PushJob[] = []
      const persistedEnds = new Map<string, StoredFollowEnd>()
      const notifier = new Notifier({
        devices: () => [device],
        showing: () => false,
        foreground: () => false,
        send: (job) => jobs.push(job),
        setFollowEnd: (_id, entry) => persistedEnds.set(entry.token, entry),
        clearFollowEnd: (_id, token) => persistedEnds.delete(token),
        mergeMs: 10,
      })

      const report = new LiveActivityReport()
      const feed = (sessions: SessionSummary[], activeSessionIds = ['sess-bg-read']) => {
        const snap = report.next({
          now: Date.now(),
          sessions,
          tasks: [],
          activeSessionIds,
        })
        if (!snap) return null
        const parsed = parseHostActivity(JSON.parse(JSON.stringify(snap)))
        expect(parsed).toEqual(snap)
        notifier.setActivity(parsed!)
        vi.advanceTimersByTime(20)
        return parsed!
      }
      const followJobs = () =>
        jobs.filter(
          (job): job is Extract<PushJob, { type: 'follow' }> =>
            job.type === 'follow' && job.token === followToken,
        )

      // 1. Session starts working.
      feed([
        makeSession({
          id: 'sess-bg-read',
          status: 'running',
          turnStartedAt: Date.now(),
        }),
      ])
      expect(followJobs().at(-1)).toMatchObject({
        action: 'update',
        payload: { phase: 'working', count: 1 },
      })

      // 2. Turn finishes unread with 1 reporting background command still running.
      vi.advanceTimersByTime(5_000)
      const turnEndedAt = Date.now()
      const unreadSnap = feed([
        makeSession({
          id: 'sess-bg-read',
          status: 'ready',
          attention: 'unread',
          lastTurn: { reason: 'end_turn', endedAt: turnEndedAt, summary: 'Running test suite' },
          stillRunning: { commands: 1, subagents: 0, reportsBack: true },
        }),
      ])!
      expect(unreadSnap.background).toHaveLength(1)
      expect(followJobs().at(-1)).toMatchObject({
        action: 'update',
        payload: { phase: 'background', count: 1, line: 'Running test suite' },
      })
      expect(persistedEnds.size).toBe(0)

      // 3. User marks the reply as read on desktop while the same background command keeps running.
      vi.advanceTimersByTime(5_000)
      const readSnap = feed([
        makeSession({
          id: 'sess-bg-read',
          status: 'ready',
          attention: 'none',
          lastTurn: { reason: 'end_turn', endedAt: turnEndedAt, summary: 'Running test suite' },
          stillRunning: { commands: 1, subagents: 0, reportsBack: true },
        }),
      ])!
      // Ordinary notification list still omits read replies.
      expect(readSnap.background).toEqual([])
      // Followed card must NOT become done or schedule dismissal.
      expect(followJobs().some((j) => j.payload?.phase === 'done')).toBe(false)
      expect(persistedEnds.size).toBe(0)

      // Advancing past the 10-minute dismissal window must NOT end the card while the command runs.
      vi.advanceTimersByTime(FOLLOW_DONE_END_MS + 60_000)
      expect(followJobs().some((j) => j.action === 'end')).toBe(false)

      // 4. Command actually finishes while reply stays read -> now transitions to done and ends after 10m.
      const doneSnap = feed([
        makeSession({
          id: 'sess-bg-read',
          status: 'ready',
          attention: 'none',
          lastTurn: { reason: 'end_turn', endedAt: turnEndedAt, summary: 'Running test suite' },
          stillRunning: null,
        }),
      ])
      expect(doneSnap).not.toBeNull()
      expect(followJobs().at(-1)).toMatchObject({
        action: 'update',
        payload: { phase: 'done', count: 0, line: 'Running test suite' },
      })
      expect(persistedEnds.has(followToken)).toBe(true)

      vi.advanceTimersByTime(FOLLOW_DONE_END_MS + 50)
      expect(followJobs().at(-1)).toMatchObject({
        action: 'end',
        endPhase: 'done',
      })

      notifier.stop()
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps an explicitly followed older running session working when more than 50 sessions run concurrently', () => {
    vi.useFakeTimers()
    try {
      vi.setSystemTime(BASE_NOW)
      const followToken = '55'.repeat(32)
      const followSubject: PushFollowTarget['subject'] = {
        kind: 'session',
        sessionId: 'sess-watched',
      }
      const device: { id: string; push: DevicePush } = {
        id: 'phone-v4',
        push: {
          target: {
            apns: { token: 'a'.repeat(64), environment: 'sandbox' },
            activity: {
              start: 'b'.repeat(64),
              update: 'c'.repeat(64),
              version: LIVE_ACTIVITY_V4,
              follows: [{ token: followToken, subject: followSubject }],
            },
          },
          choices: { ...DEFAULT_CHOICES, onlyAway: false },
        },
      }
      const jobs: PushJob[] = []
      const persistedEnds = new Map<string, StoredFollowEnd>()
      const notifier = new Notifier({
        devices: () => [device],
        showing: () => false,
        foreground: () => false,
        send: (job) => jobs.push(job),
        setFollowEnd: (_id, entry) => persistedEnds.set(entry.token, entry),
        clearFollowEnd: (_id, token) => persistedEnds.delete(token),
        mergeMs: 10,
      })

      const report = new LiveActivityReport()
      const makeRunningSessions = (unrelatedCount: number): SessionSummary[] => {
        const list: SessionSummary[] = [
          makeSession({
            id: 'sess-watched',
            title: 'Watched session',
            status: 'running',
            turnStartedAt: BASE_NOW - 100_000,
          }),
        ]
        for (let i = 1; i <= unrelatedCount; i++) {
          list.push(
            makeSession({
              id: `sess-other-${i}`,
              title: `Other ${i}`,
              status: 'running',
              turnStartedAt: BASE_NOW - 50_000 + i * 100,
            }),
          )
        }
        return list
      }
      const feed = (sessions: SessionSummary[]) => {
        const snap = report.next({
          now: Date.now(),
          sessions,
          tasks: [],
          activeSessionIds: sessions.map((s) => s.id),
        })
        if (!snap) return null
        const parsed = parseHostActivity(JSON.parse(JSON.stringify(snap)))
        expect(parsed).toEqual(snap)
        notifier.setActivity(parsed!)
        vi.advanceTimersByTime(20)
        return parsed!
      }
      const followJobs = () =>
        jobs.filter(
          (job): job is Extract<PushJob, { type: 'follow' }> =>
            job.type === 'follow' && job.token === followToken,
        )

      // 1. 50 total running sessions (watched + 49 newer) -> working.
      const snap50 = feed(makeRunningSessions(49))!
      expect(snap50.running).toHaveLength(50)
      expect(followJobs()).toHaveLength(1)
      expect(followJobs()[0]).toMatchObject({
        action: 'update',
        payload: { phase: 'working', count: 1 },
      })

      // 2. 51 total running sessions (watched pushed past top-50 cap) -> general list stays at 50,
      //    but followed card stays working with no done transition or dismissal timer.
      const snap51 = feed(makeRunningSessions(50))!
      expect(snap51.running).toHaveLength(50)
      expect(snap51.running.some((item) => item.sessionId === 'sess-watched')).toBe(false)
      expect(followJobs().some((j) => j.payload?.phase === 'done')).toBe(false)
      expect(persistedEnds.size).toBe(0)

      // 3. Holding all 51 active past the 10-minute dismissal deadline must NOT end the card.
      vi.advanceTimersByTime(FOLLOW_DONE_END_MS + 60_000)
      expect(followJobs().some((j) => j.action === 'end')).toBe(false)

      // 4. Dropping back to 50 causes no spurious done/working churn.
      feed(makeRunningSessions(49))
      expect(followJobs().some((j) => j.payload?.phase === 'done')).toBe(false)
      expect(persistedEnds.size).toBe(0)

      // 5. Finishing the watched session while 50 unrelated sessions still run -> done, then end in 10m.
      const finished = makeRunningSessions(50).map((s) =>
        s.id === 'sess-watched'
          ? makeSession({
              id: 'sess-watched',
              title: 'Watched session',
              status: 'ready',
              attention: 'none',
              lastTurn: { reason: 'end_turn', endedAt: Date.now(), summary: 'Completed work' },
            })
          : s,
      )
      feed(finished)
      expect(followJobs().at(-1)).toMatchObject({
        action: 'update',
        payload: { phase: 'done', count: 0, line: 'Completed work' },
      })
      expect(persistedEnds.has(followToken)).toBe(true)

      vi.advanceTimersByTime(FOLLOW_DONE_END_MS + 50)
      expect(followJobs().at(-1)).toMatchObject({
        action: 'end',
        endPhase: 'done',
      })

      notifier.stop()
    } finally {
      vi.useRealTimers()
    }
  })

  it('retains bot_work, held-open-with-lastTurn, and >10 overflow background waits in follow.background while excluding failed/limit/cancelled/scheduled-only', () => {
    const unreadSessions = Array.from({ length: 11 }, (_, i) =>
      makeSession({
        id: `bg-unread-${i + 1}`,
        title: `Unread ${i + 1}`,
        status: 'ready',
        attention: 'unread',
        lastTurn: {
          reason: 'end_turn',
          endedAt: BASE_NOW - (i + 1) * 1_000,
          summary: `Bg ${i + 1}`,
        },
        stillRunning: { commands: 1, subagents: 0, reportsBack: true },
      }),
    )
    const botWorkBg = makeSession({
      id: 'bg-bot-work',
      origin: 'bot_work',
      attention: 'unread',
      bot: { botId: 'bot-dev', role: 'work', homeHostId: null, botName: 'Dev' },
      lastTurn: { reason: 'end_turn', endedAt: BASE_NOW - 500, summary: 'Bot task running' },
      stillRunning: { commands: 2, subagents: 0, reportsBack: true },
    })
    const heldOpenWithPriorTurn = makeSession({
      id: 'bg-held-prior',
      status: 'running',
      phase: 'waiting_background',
      attention: 'none',
      updatedAt: BASE_NOW - 200,
      lastTurn: { reason: 'end_turn', endedAt: BASE_NOW - 60_000, summary: 'Prior turn' },
      stillRunning: { commands: 1, subagents: 0, reportsBack: true },
    })
    const failedTurn = makeSession({
      id: 'bg-failed',
      attention: 'error',
      lastTurn: { reason: 'failed', endedAt: BASE_NOW - 300, error: 'Boom' },
      stillRunning: { commands: 1, subagents: 0, reportsBack: true },
    })
    const limitTurn = makeSession({
      id: 'bg-limit',
      attention: 'none',
      lastTurn: {
        reason: 'limit',
        endedAt: BASE_NOW - 300,
        limit: {
          window: 'five_hour',
          label: '5-hour',
          account: 'Claude',
          resetsAt: BASE_NOW + 60_000,
        },
      },
      stillRunning: { commands: 1, subagents: 0, reportsBack: true },
    })
    const cancelledTurn = makeSession({
      id: 'bg-cancelled',
      attention: 'none',
      lastTurn: { reason: 'cancelled', endedAt: BASE_NOW - 300 },
      stillRunning: { commands: 1, subagents: 0, reportsBack: true },
    })
    const scheduledOnly = makeSession({
      id: 'bg-scheduled',
      attention: 'none',
      lastTurn: { reason: 'end_turn', endedAt: BASE_NOW - 300, summary: 'Cron armed' },
      stillRunning: { commands: 0, subagents: 0, scheduled: 1, reportsBack: true },
    })

    const snap = buildHostActivitySnapshot({
      now: BASE_NOW,
      sessions: [
        ...unreadSessions,
        botWorkBg,
        heldOpenWithPriorTurn,
        failedTurn,
        limitTurn,
        cancelledTurn,
        scheduledOnly,
      ],
      tasks: [],
    })

    // Ordinary background list stays capped at 10 and keeps notification filtering intact.
    expect(snap.background?.map((item) => item.sessionId)).toEqual(
      Array.from({ length: 10 }, (_, i) => `bg-unread-${i + 1}`),
    )
    expect(snap.follow?.background?.map((item) => item.sessionId)).toEqual([
      'bg-held-prior',
      'bg-bot-work',
      'bg-unread-11',
    ])
    expect(snap.follow?.background?.[0]).toMatchObject({
      sessionId: 'bg-held-prior',
      backgroundTasks: 1,
      turnOpen: true,
    })
    expect(snap.follow?.background?.[1]).toMatchObject({
      sessionId: 'bg-bot-work',
      backgroundTasks: 2,
    })
    expect(parseHostActivity(JSON.parse(JSON.stringify(snap)))).toEqual(snap)
  })

  it('keeps followed subagents, bots, and projects working when pushed past the 50-item running cap', () => {
    vi.useFakeTimers()
    try {
      vi.setSystemTime(BASE_NOW)
      const tokSub = '61'.repeat(32)
      const tokBot = '62'.repeat(32)
      const tokProj = '63'.repeat(32)
      const device: { id: string; push: DevicePush } = {
        id: 'phone-v4',
        push: {
          target: {
            apns: { token: 'a'.repeat(64), environment: 'sandbox' },
            activity: {
              start: 'b'.repeat(64),
              update: 'c'.repeat(64),
              version: LIVE_ACTIVITY_V4,
              follows: [
                { token: tokSub, subject: { kind: 'session', sessionId: 'sess-parent' } },
                { token: tokBot, subject: { kind: 'bot', botId: 'bot-dev' } },
                { token: tokProj, subject: { kind: 'project', path: '/work/target' } },
              ],
            },
          },
          choices: { ...DEFAULT_CHOICES, onlyAway: false },
        },
      }
      const jobs: PushJob[] = []
      const notifier = new Notifier({
        devices: () => [device],
        showing: () => false,
        foreground: () => false,
        send: (job) => jobs.push(job),
        mergeMs: 10,
      })

      const top50 = Array.from({ length: 50 }, (_, i) =>
        makeSession({
          id: `top-${i + 1}`,
          projectPath: '/work/unrelated',
          status: 'running',
          turnStartedAt: BASE_NOW - 10_000 + i * 100,
        }),
      )
      const subagent = makeSession({
        id: 'sub-watched',
        origin: 'subagent',
        parentId: 'sess-parent',
        projectPath: '/work/unrelated',
        status: 'running',
        turnStartedAt: BASE_NOW,
      })
      const olderBotWork = makeSession({
        id: 'bot-work-old',
        origin: 'bot_work',
        projectPath: '/work/target',
        status: 'running',
        turnStartedAt: BASE_NOW - 90_000,
        bot: { botId: 'bot-dev', role: 'work', homeHostId: null, botName: 'Dev' },
      })

      const sessions = [...top50, subagent, olderBotWork]
      const snap = buildHostActivitySnapshot({
        now: BASE_NOW,
        sessions,
        tasks: [],
        bots: [{ id: 'bot-dev', name: 'Dev', mainSessionId: null, paused: false }],
        projects: [{ path: '/work/target', name: 'Target' }],
        activeSessionIds: ['sess-parent', ...sessions.map((s) => s.id)],
      })
      expect(snap.running).toHaveLength(50)
      expect(snap.follow?.running?.map((item) => item.sessionId)).toEqual([
        'bot-work-old',
        'sub-watched',
      ])
      const parsed = parseHostActivity(JSON.parse(JSON.stringify(snap)))!
      expect(parsed).toEqual(snap)

      notifier.setActivity(parsed)
      vi.advanceTimersByTime(20)

      const lastOf = (token: string) =>
        jobs
          .filter(
            (j): j is Extract<PushJob, { type: 'follow' }> =>
              j.type === 'follow' && j.token === token,
          )
          .at(-1)
      expect(lastOf(tokSub)).toMatchObject({
        action: 'update',
        payload: { phase: 'working', count: 1 },
      })
      expect(lastOf(tokBot)).toMatchObject({
        action: 'update',
        payload: { phase: 'working', count: 1 },
      })
      expect(lastOf(tokProj)).toMatchObject({
        action: 'update',
        payload: { phase: 'working', count: 1 },
      })

      notifier.stop()
    } finally {
      vi.useRealTimers()
    }
  })

  it('omits user-held workflow tasks from running, error, and needs-you live activity', () => {
    const heldTask = makeTask({
      running: false,
      needsYou: false,
      needKinds: [],
      error: false,
      steps: [
        makeStep({
          id: 'design',
          name: 'Design',
          state: 'waiting',
          heldByUser: 'stopped',
          rounds: 1,
          agentId: 'claude-code',
          sessionId: 'step-design-1',
        }),
        makeStep({ id: 'build', name: 'Build', state: 'not_reached' }),
        makeStep({ id: 'ship', name: 'Ship it', state: 'not_reached' }),
      ],
      rounds: [makeRound({ state: 'working', heldByUser: 'stopped', stuck: null })],
      needs: [],
    })

    const snap = buildHostActivitySnapshot({
      now: BASE_NOW,
      sessions: [],
      tasks: [heldTask],
    })

    expect(snap.running).toEqual([])
    expect(snap.error).toEqual([])
    expect(snap.ended).toEqual([])
  })
})
