import { describe, expect, it } from 'vitest'
import type { Project, SessionSummary } from '@shared/agent-host'
import type { BotRequest, BotView } from '@shared/bots'
import type { TaskStepSummary, TaskSummary } from '@shared/workflow'
import { onHost } from '@renderer/lib/host-paths'
import {
  activityButtonTone,
  activityContextText,
  activityItems,
  collectInterruptedSessionIds,
  collectUnreadSessionIds,
  collectUnreadTaskIds,
  countActivitySessions,
  shownBotChatSessionId,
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

function makeBot(id: string, overrides: Partial<BotView> = {}): BotView {
  return {
    id,
    name: 'Dev',
    handle: 'dev',
    description: '',
    roleMarkdown: '',
    avatar: { kind: 'preset', preset: 'fox', palette: 'fox' },
    agentId: 'claude-code',
    model: null,
    effort: null,
    grants: [],
    extraFolders: [],
    chatLevel: 'commands',
    mainSessionId: `${id}-main`,
    chats: [
      {
        id: 'chat-main',
        kind: 'main',
        sessionId: `${id}-main`,
        title: '默认对话',
        archived: false,
        createdAt: 1,
        updatedAt: 10,
      },
    ],
    defaultChatId: 'chat-main',
    paused: false,
    limits: { maxConcurrent: 4, dailyRuns: 50 },
    access: { mode: 'private' },
    createdAt: 1,
    updatedAt: 10,
    status: 'idle',
    activeCount: 0,
    queuedCount: 0,
    pendingHostCount: 0,
    needsYouCount: 0,
    unread: false,
    lastActivityAt: 10,
    lastWorkAt: null,
    ...overrides,
  } as BotView
}

function makeBotRequest(
  id: string,
  botId: string,
  overrides: Partial<BotRequest> = {},
): BotRequest {
  return {
    id,
    botId,
    title: `Work ${id}`,
    prompt: 'Do work',
    projectPath: '/proj/a',
    targetHostId: null,
    targetHostName: 'This computer',
    targetPlatform: 'darwin',
    agentId: 'codex',
    model: null,
    worktree: false,
    status: 'running',
    sessionId: `work-${id}`,
    source: { kind: 'main', sessionId: `${botId}-main` },
    createdAt: 1,
    updatedAt: 20,
    endedAt: null,
    archivedAt: null,
    ...overrides,
  } as BotRequest
}

describe('activityItems — Bot 对话与 Bot 启动的工作会话接入（方案 A）', () => {
  it('仅 Bot 对话与 Bot 工作会话活跃时不再显示空态，并正确归桶与计算顶部徽标', () => {
    const project = makeProject('/proj/a')
    const bot = makeBot('bot-dev', { name: 'Dev' })
    const botWorkspace = '/tmp/bots/bot-dev/workspace'
    const botMain = makeSummary('bot-dev-main', {
      origin: 'bot_main',
      projectPath: botWorkspace,
      status: 'running',
      updatedAt: 40,
      bot: { botId: 'bot-dev', role: 'main', botName: 'Dev' },
    })
    const botWork = makeSummary('work-1', {
      origin: 'bot_work',
      projectPath: '/proj/a',
      status: 'running',
      updatedAt: 50,
      bot: { botId: 'bot-dev', role: 'work', requestId: 'req-1', botName: 'OldName' },
    })
    const botUnread = makeSummary('bot-dev-chat2', {
      origin: 'bot_main',
      projectPath: botWorkspace,
      status: 'ready',
      attention: 'unread',
      updatedAt: 30,
      bot: { botId: 'bot-dev', role: 'main', botName: 'Dev' },
    })

    const items = activityItems(
      { [botMain.id]: botMain, [botWork.id]: botWork, [botUnread.id]: botUnread },
      {},
      [project],
      { bots: { 'bot-dev': bot } },
    )
    const counts = countActivitySessions(items)

    expect(items.map((item) => `${item.id}:${item.bucket}`)).toEqual([
      'work-1:running',
      'bot-dev-main:running',
      'bot-dev-chat2:completed',
    ])
    const workItem = items[0]
    expect(workItem?.kind === 'session' && workItem).toMatchObject({
      botId: 'bot-dev',
      botRole: 'work',
      botName: 'Dev',
      projectName: 'a',
    })
    const mainItem = items[1]
    expect(mainItem?.kind === 'session' && mainItem).toMatchObject({
      botId: 'bot-dev',
      botRole: 'main',
      botName: 'Dev',
      projectName: null,
    })
    expect(counts).toEqual({
      waiting: 0,
      interrupted: 0,
      running: 2,
      background: 0,
      completed: 1,
      total: 3,
    })
    expect(activityButtonTone(counts)).toBe('running')
  })

  it('R1 审批上报防重复计数：上报到可见 bot_main 时只列 bot_main；自主审阅中归入 running', () => {
    const project = makeProject('/proj/a')
    const bot = makeBot('bot-dev', { name: 'Dev' })
    const botMainWaiting = makeSummary('bot-dev-main', {
      origin: 'bot_main',
      projectPath: '/tmp/bots/bot-dev/workspace',
      status: 'awaiting_permission',
      attention: 'permission',
      permissionCount: 1,
      updatedAt: 60,
      bot: { botId: 'bot-dev', role: 'main', botName: 'Dev' },
    })
    const escalatedWork = makeSummary('work-esc', {
      origin: 'bot_work',
      projectPath: '/proj/a',
      status: 'awaiting_permission',
      attention: 'permission',
      permissionCount: 1,
      updatedAt: 55,
      bot: { botId: 'bot-dev', role: 'work', requestId: 'req-esc', botName: 'Dev' },
    })
    const selfReviewWork = makeSummary('work-self', {
      origin: 'bot_work',
      projectPath: '/proj/a',
      status: 'awaiting_permission',
      attention: 'permission',
      permissionCount: 1,
      updatedAt: 50,
      bot: { botId: 'bot-dev', role: 'work', requestId: 'req-self', botName: 'Dev' },
    })

    const reqEscalated = makeBotRequest('req-esc', 'bot-dev', {
      sessionId: 'work-esc',
      status: 'waiting_user',
      source: { kind: 'main', sessionId: 'bot-dev-main' },
    })
    const reqSelf = makeBotRequest('req-self', 'bot-dev', {
      sessionId: 'work-self',
      status: 'running',
      source: { kind: 'main', sessionId: 'bot-dev-main' },
    })

    const items = activityItems(
      {
        [botMainWaiting.id]: botMainWaiting,
        [escalatedWork.id]: escalatedWork,
        [selfReviewWork.id]: selfReviewWork,
      },
      {},
      [project],
      {
        bots: { 'bot-dev': bot },
        requestsById: { [reqEscalated.id]: reqEscalated, [reqSelf.id]: reqSelf },
      },
    )

    // waiting 只列 bot_main，不重复列已上报的 work-esc；未上报的 work-self 归入 running 且行尾清零 waiting 标志
    expect(items.map((item) => `${item.id}:${item.bucket}`)).toEqual([
      'bot-dev-main:waiting',
      'work-self:running',
    ])
    expect(items[1]?.status.waiting).toBe(0)
    expect(items[1]?.status.running).toBe(true)

    // 兜底：若仅筛选远端主机导致目标 bot_main 不可见，仍保留已上报的远端 bot_work 在 waiting
    const remoteHostId = '0123456789abcdef0123456789abcdef'
    const remoteWork = makeSummary('work-remote-esc', {
      origin: 'bot_work',
      projectPath: onHost(remoteHostId, '/srv/app'),
      status: 'awaiting_permission',
      permissionCount: 1,
      updatedAt: 70,
      bot: { botId: 'bot-dev', role: 'work', requestId: 'req-remote-esc', botName: 'Dev' },
    })
    const reqRemoteEsc = makeBotRequest('req-remote-esc', 'bot-dev', {
      sessionId: 'work-remote-esc',
      targetHostId: remoteHostId,
      status: 'waiting_user',
      source: { kind: 'main', sessionId: 'bot-dev-main' },
    })
    const remoteOnly = activityItems(
      { [botMainWaiting.id]: botMainWaiting, [remoteWork.id]: remoteWork },
      {},
      [project],
      {
        hosts: [remoteHostId],
        bots: { 'bot-dev': bot },
        requestsById: { [reqRemoteEsc.id]: reqRemoteEsc },
      },
    )
    expect(remoteOnly.map((item) => `${item.id}:${item.bucket}`)).toEqual([
      'work-remote-esc:waiting',
    ])

    // 审批超时释放槽位但卡片仍开启（approval_timeout + escalatedEntryId）：同样防重，不误归入 running。
    const reqTimeout = makeBotRequest('req-timeout', 'bot-dev', {
      sessionId: 'work-esc',
      status: 'approval_timeout',
      escalatedEntryId: 'card-timeout-1',
      escalatedSessionId: 'bot-dev-main',
      source: { kind: 'main', sessionId: 'bot-dev-main' },
    })
    const timeoutItems = activityItems(
      { [botMainWaiting.id]: botMainWaiting, [escalatedWork.id]: escalatedWork },
      {},
      [project],
      {
        bots: { 'bot-dev': bot },
        requestsById: { [reqTimeout.id]: reqTimeout },
      },
    )
    expect(timeoutItems.map((item) => `${item.id}:${item.bucket}`)).toEqual([
      'bot-dev-main:waiting',
    ])
  })

  it('R2 未读边界：bot_work 与空草稿 bot_main 不入刚完成，且正在前台查看的 Bot 对话自动收口', () => {
    const project = makeProject('/proj/a')
    const bot = makeBot('bot-dev', {
      chats: [
        {
          id: 'chat-main',
          kind: 'main',
          sessionId: 'bot-dev-main',
          title: '默认对话',
          archived: false,
          createdAt: 1,
          updatedAt: 20,
        },
        {
          id: 'chat-2',
          kind: 'user',
          sessionId: 'bot-dev-chat2',
          title: '第二个对话',
          archived: false,
          createdAt: 2,
          updatedAt: 30,
        },
        {
          id: 'chat-archived',
          kind: 'user',
          sessionId: 'bot-dev-archived',
          title: '已归档对话',
          archived: true,
          createdAt: 3,
          updatedAt: 40,
        },
      ],
    })
    const workUnread = makeSummary('work-done', {
      origin: 'bot_work',
      projectPath: '/proj/a',
      status: 'ready',
      attention: 'unread',
      bot: { botId: 'bot-dev', role: 'work', botName: 'Dev' },
    })
    const emptyMain = makeSummary('bot-dev-empty', {
      origin: 'bot_main',
      projectPath: '/tmp/bots/bot-dev/workspace',
      status: 'ready',
      attention: 'unread',
      empty: true,
      bot: { botId: 'bot-dev', role: 'main', botName: 'Dev' },
    })
    const mainUnread = makeSummary('bot-dev-main', {
      origin: 'bot_main',
      projectPath: '/tmp/bots/bot-dev/workspace',
      status: 'ready',
      attention: 'unread',
      updatedAt: 20,
      bot: { botId: 'bot-dev', role: 'main', botName: 'Dev' },
    })
    const chat2Unread = makeSummary('bot-dev-chat2', {
      origin: 'bot_main',
      projectPath: '/tmp/bots/bot-dev/workspace',
      status: 'ready',
      attention: 'unread',
      updatedAt: 30,
      bot: { botId: 'bot-dev', role: 'main', botName: 'Dev' },
    })
    const archivedChatUnread = makeSummary('bot-dev-archived', {
      origin: 'bot_main',
      projectPath: '/tmp/bots/bot-dev/workspace',
      status: 'ready',
      attention: 'unread',
      updatedAt: 40,
      bot: { botId: 'bot-dev', role: 'main', botName: 'Dev' },
    })

    const shownSessionId = shownBotChatSessionId(bot, { 'bot-dev': 'chat-2' })
    expect(shownSessionId).toBe('bot-dev-chat2')

    const items = activityItems(
      {
        [workUnread.id]: workUnread,
        [emptyMain.id]: emptyMain,
        [mainUnread.id]: mainUnread,
        [chat2Unread.id]: chat2Unread,
        [archivedChatUnread.id]: archivedChatUnread,
      },
      {},
      [project],
      {
        bots: { 'bot-dev': bot },
        activeIds: shownSessionId ? [shownSessionId] : [],
      },
    )

    // 仅未在前台打开的非空、未归档 bot_main 对话进入刚完成
    expect(items.map((item) => `${item.id}:${item.bucket}`)).toEqual(['bot-dev-main:completed'])
    expect(collectUnreadSessionIds(items)).toEqual(['bot-dev-main'])
  })

  it('R3 已中断只读保护：bot_work 中断可展示但 collectInterruptedSessionIds 严格跳过', () => {
    const project = makeProject('/proj/a')
    const bot = makeBot('bot-ops', { name: 'Ops' })
    const mainInt = makeSummary('bot-ops-main', {
      origin: 'bot_main',
      projectPath: '/tmp/bots/bot-ops/workspace',
      status: 'ready',
      interrupted: { at: 100, reason: 'restart' },
      bot: { botId: 'bot-ops', role: 'main', botName: 'Ops' },
    })
    const workInt = makeSummary('work-ops-1', {
      origin: 'bot_work',
      projectPath: '/proj/a',
      status: 'ready',
      interrupted: { at: 90, reason: 'restart' },
      bot: { botId: 'bot-ops', role: 'work', botName: 'Ops' },
    })

    const items = activityItems({ [mainInt.id]: mainInt, [workInt.id]: workInt }, {}, [project], {
      bots: { 'bot-ops': bot },
    })
    expect(items.map((item) => `${item.id}:${item.bucket}`)).toEqual([
      'bot-ops-main:interrupted',
      'work-ops-1:interrupted',
    ])
    // 批量忽略仅收集可写的 bot_main，跳过只读 bot_work
    expect(collectInterruptedSessionIds(items)).toEqual(['bot-ops-main'])
  })

  it('bot_work 嵌套子会话随父树纳入活动列表，且上下文副标题格式区分普通会话、Bot 对话与工作会话', () => {
    const project = makeProject('/proj/kettu')
    const bot = makeBot('bot-dev', { name: 'Dev' })
    const workParent = makeSummary('work-parent', {
      origin: 'bot_work',
      projectPath: '/proj/kettu',
      status: 'ready',
      updatedAt: 20,
      bot: { botId: 'bot-dev', role: 'work', botName: 'Dev' },
    })
    const workChild = makeSummary('work-child', {
      origin: 'user',
      parentId: 'work-parent',
      projectPath: '/proj/kettu',
      status: 'running',
      updatedAt: 50,
    })

    const items = activityItems(
      { [workParent.id]: workParent, [workChild.id]: workChild },
      {},
      [project],
      { bots: { 'bot-dev': bot } },
    )
    expect(items).toHaveLength(1)
    expect(items[0]).toMatchObject({ kind: 'session', id: 'work-parent', bucket: 'running' })
    expect(
      items[0]?.kind === 'session' ? items[0].node.children.map((c) => c.summary.id) : [],
    ).toEqual(['work-child'])

    expect(
      activityContextText(
        { projectName: null, botRole: 'main', botName: 'Dev' },
        {
          noProjectLabel: '无项目',
          botLabel: 'Bot',
          hostName: 'Mac Studio',
          showHost: true,
          separator: ' · ',
        },
      ),
    ).toBe('Bot · Mac Studio')

    expect(
      activityContextText(
        { projectName: null, botRole: 'main', botName: 'Docs' },
        {
          noProjectLabel: '无项目',
          botLabel: 'Bot',
          channelLabel: '飞书',
          hostName: null,
          showHost: false,
          separator: ' · ',
        },
      ),
    ).toBe('飞书 · Bot')

    expect(
      activityContextText(
        { projectName: 'kettu', botRole: 'work', botName: 'Dev' },
        { noProjectLabel: '无项目', hostName: 'kettu-it2', showHost: true, separator: ' · ' },
      ),
    ).toBe('Dev · kettu · kettu-it2')
  })

  it('bot_work 触发直审非工具权限（directPermissionCount > 0）时进入 waiting 桶而非被折叠到 running', () => {
    const project = makeProject('/proj/kettu', { name: 'kettu' })
    const bot = makeBot('bot-review', { name: '云效评审助手' })
    const workDirect = makeSummary('work-direct', {
      origin: 'bot_work',
      projectPath: '/proj/kettu',
      status: 'awaiting_permission',
      attention: 'permission',
      permissionCount: 1,
      directPermissionCount: 1,
      updatedAt: 80,
      bot: { botId: 'bot-review', role: 'work', botName: '云效评审助手' },
    })
    const items = activityItems({ [workDirect.id]: workDirect }, {}, [project], {
      bots: { 'bot-review': bot },
    })
    expect(items).toHaveLength(1)
    expect(items[0]).toMatchObject({
      kind: 'session',
      id: 'work-direct',
      bucket: 'waiting',
      status: { waiting: 1 },
    })
  })
})
