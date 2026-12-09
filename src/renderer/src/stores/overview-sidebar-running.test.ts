import { describe, expect, it } from 'vitest'
import type { Project, SessionSummary } from '@shared/agent-host'
import type { BotRequest, BotView } from '@shared/bots'
import type { RoutineRun, RoutineView } from '@shared/routines'
import { overviewBadgeCounts } from '@renderer/features/overview/inbox-model'
import {
  countByState,
  formatOverviewSourceLabel,
  isInboxRestSectionOpen,
  overviewRows,
  overviewRowSource,
  resolveOverviewRowOpenAction,
  rowSubParts,
} from '@renderer/features/overview/model'
import { runningRoutinesCount, strongestSignal } from '@renderer/features/routines/signal'
import {
  countBotRunningSessions,
  countHostRunningBots,
} from '@renderer/features/sidebar/bot-group-model'
import {
  activeOverviewTree,
  groupSessionTree,
  hasNoProjectSessions,
  listedOrigin,
  projectGroupSummaries,
} from './sessions'

function makeSummary(overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id: 's-1',
    agentId: 'claude-code',
    projectPath: '/repo',
    title: '普通会话',
    status: 'running',
    attention: 'none',
    permissionCount: 0,
    parentId: null,
    origin: 'user',
    pinnedAt: null,
    archivedAt: null,
    createdAt: 1_000,
    updatedAt: 2_000,
    ...overrides,
  } as SessionSummary
}

function makeRun(overrides: Partial<RoutineRun> = {}): RoutineRun {
  return {
    id: 'run-1',
    routineId: 'r-000000000001',
    trigger: 'schedule',
    scheduledFor: 10_000,
    count: 1,
    status: 'running',
    reason: null,
    sessionId: 's-routine-1',
    startedAt: 10_500,
    endedAt: null,
    workingMs: 0,
    stopReason: null,
    error: null,
    output: null,
    usage: null,
    changedFiles: [],
    seen: false,
    ...overrides,
  }
}

function makeRoutine(overrides: Partial<RoutineView> = {}): RoutineView {
  return {
    id: 'r-000000000001',
    name: '早间巡检',
    prompt: '检查未处理 Issue',
    agentId: 'claude-code',
    projectPath: '/repo',
    options: [],
    trigger: {
      kind: 'schedule',
      schedule: { kind: 'weekly', days: [1, 2, 3, 4, 5], time: '09:00' },
    },
    scope: { level: 'read', web: false },
    timeLimitMinutes: 60,
    keptRunSessions: 50,
    enabled: true,
    createdAt: 1_000,
    updatedAt: 10_000,
    checkedThrough: 10_000,
    state: 'on',
    nextRunAt: 20_000,
    pause: null,
    activeRun: null,
    lastRun: null,
    unseen: { failed: 0, ended: 0 },
    runs: 1,
    sessions: 1,
    ...overrides,
  }
}

function makeBot(overrides: Partial<BotView> = {}): BotView {
  return {
    id: 'bot-1',
    name: '云效评审助手',
    handle: 'reviewer',
    agentId: 'codex',
    model: null,
    effort: null,
    description: '',
    roleMarkdown: '',
    roleHash: '',
    avatar: null,
    status: 'idle',
    paused: false,
    unread: false,
    activeCount: 0,
    needsYouCount: 0,
    pendingHostCount: 0,
    todayCount: 0,
    memoryCount: 0,
    mainSessionId: 's-bot-main-1',
    chats: [{ id: 'c-main', kind: 'main', sessionId: 's-bot-main-1', archived: false }],
    createdAt: 1_000,
    updatedAt: 2_000,
    ...overrides,
  } as unknown as BotView
}

function makeBotRequest(overrides: Partial<BotRequest> = {}): BotRequest {
  return {
    id: 'req-1',
    botId: 'bot-1',
    title: '排查构建失败',
    status: 'running',
    sessionId: 's-bot-work-1',
    archivedAt: null,
    createdAt: 1_000,
    updatedAt: 5_000,
    ...overrides,
  } as unknown as BotRequest
}

const zhOverviewT = (key: string, params?: Record<string, string>): string => {
  switch (key) {
    case 'source.routine':
      return '定时任务'
    case 'source.routineNamed':
      return `定时任务 · ${params?.name ?? ''}`
    case 'source.routineBot':
      return `定时任务 · ${params?.bot ?? ''}`
    case 'source.routineNamedBot':
      return `定时任务 · ${params?.name ?? ''} · ${params?.bot ?? ''}`
    case 'source.bot':
      return 'Bot'
    case 'source.botNamed':
      return `Bot · ${params?.name ?? ''}`
    default:
      return key
  }
}

describe('总览「进行中」聚合运行中的定时任务与 Bot 工作会话 (#4594)', () => {
  it('聚合运行中/启动中定时任务与 Bot 工作会话到 running，不重复计数且不打乱审批与可交付排序', () => {
    const readySession = makeSummary({
      id: 's-ready',
      status: 'ready',
      attention: 'unread',
      updatedAt: 9_000,
    })
    const waitingSession = makeSummary({
      id: 's-waiting',
      status: 'awaiting_permission',
      attention: 'permission',
      permissionCount: 2,
      updatedAt: 8_000,
    })
    const botWorkRunning = makeSummary({
      id: 's-bot-work-1',
      origin: 'bot_work',
      title: '自动修复单测',
      status: 'running',
      updatedAt: 12_000,
      bot: { botId: 'bot-1', botName: '旧名快照', role: 'work' },
    })
    const botMainRunning = makeSummary({
      id: 's-bot-main-1',
      origin: 'bot_main',
      title: '主对话',
      status: 'running',
      updatedAt: 11_000,
      bot: { botId: 'bot-1', botName: '云效评审助手', role: 'main' },
    })
    const botMainArchived = makeSummary({
      id: 's-bot-main-old',
      origin: 'bot_main',
      title: '已归档话题',
      status: 'running',
      updatedAt: 15_000,
      bot: { botId: 'bot-1', botName: '云效评审助手', role: 'main' },
    })
    const routineSessionLive = makeSummary({
      id: 's-routine-live',
      origin: 'routine',
      title: '检查依赖漏洞',
      status: 'running',
      updatedAt: 13_000,
      routine: {
        routineId: 'r-000000000001',
        runId: 'run-live',
        trigger: 'schedule',
        scheduledFor: 12_500,
      },
    })
    // 正在等待审批的定时任务会话：应只计入审批等待，不应再重复出现在「运行中」。
    const routineSessionWaiting = makeSummary({
      id: 's-routine-wait',
      origin: 'routine',
      title: '待审批定时任务',
      status: 'awaiting_permission',
      attention: 'permission',
      permissionCount: 1,
      updatedAt: 14_000,
      routine: {
        routineId: 'r-000000000004',
        runId: 'run-wait',
        trigger: 'manual',
        scheduledFor: null,
      },
    })

    const byId: Record<string, SessionSummary> = {
      [readySession.id]: readySession,
      [waitingSession.id]: waitingSession,
      [botWorkRunning.id]: botWorkRunning,
      [botMainRunning.id]: botMainRunning,
      [botMainArchived.id]: botMainArchived,
      [routineSessionLive.id]: routineSessionLive,
      [routineSessionWaiting.id]: routineSessionWaiting,
    }

    const bots: Record<string, BotView> = {
      'bot-1': makeBot({
        chats: [
          { id: 'c-main', kind: 'main', sessionId: botMainRunning.id, archived: false },
          { id: 'c-old', kind: 'topic', sessionId: botMainArchived.id, archived: true },
        ] as unknown as BotView['chats'],
      }),
    }

    const routines: Record<string, RoutineView> = {
      // 1. 本地已有会话摘要的运行中定时任务（与 byId 合并为 1 条，绝不重复）
      'r-000000000001': makeRoutine({
        id: 'r-000000000001',
        name: '依赖巡检',
        activeRun: makeRun({
          id: 'run-live',
          routineId: 'r-000000000001',
          status: 'running',
          sessionId: routineSessionLive.id,
          startedAt: 12_500,
        }),
      }),
      // 2. 窗口后打开、尚未拉取会话摘要的远端无项目定时任务（启动中）
      'r-000000000002': makeRoutine({
        id: 'r-000000000002',
        name: '远端夜间回归',
        projectPath: null,
        activeRun: makeRun({
          id: 'run-remote',
          routineId: 'r-000000000002',
          status: 'starting',
          sessionId: 's-routine-remote-unloaded',
          startedAt: 13_500,
        }),
      }),
      // 3. 排队与已结束定时任务：不得进入 running 或 ready
      'r-000000000003': makeRoutine({
        id: 'r-000000000003',
        name: '排队中的任务',
        activeRun: makeRun({
          id: 'run-queued',
          routineId: 'r-000000000003',
          status: 'queued',
          sessionId: null,
        }),
        unseen: { failed: 0, ended: 2 },
      }),
      // 4. 会话已转入等待审批的定时任务：即使 activeRun 滞后仍为 running 也不得重复出现在 running
      'r-000000000004': makeRoutine({
        id: 'r-000000000004',
        name: '待审批定时任务',
        activeRun: makeRun({
          id: 'run-wait',
          routineId: 'r-000000000004',
          status: 'running',
          sessionId: routineSessionWaiting.id,
        }),
      }),
    }

    const tree = activeOverviewTree(byId)
    const rows = overviewRows({}, tree, undefined, {
      bots,
      routines,
      sessionsById: byId,
      routineHostOf: (id) => (id === 'r-000000000002' ? 'host-linux' : null),
    })

    // 校验排序：ready -> you -> running（按 updatedAt 降序），不打乱审批与可交付。
    expect(rows.map((r) => [r.key, r.state, r.hostId])).toEqual([
      ['session:s-ready', 'ready', null],
      ['session:s-waiting', 'you', null],
      ['routine:r-000000000002:run-remote', 'running', 'host-linux'],
      ['routine:r-000000000001:run-live', 'running', null],
      ['session:s-bot-work-1', 'running', null],
      ['session:s-bot-main-1', 'running', null],
    ])
    expect(countByState(rows)).toEqual({
      ready: 1,
      you: 1,
      running: 4,
      waiting: 0,
      stopped: 0,
    })

    // 侧边栏总览角标：waiting 仅计普通等待(2) + 定时任务审批(1) = 3；ready 仅计可交付(1)，运行中定时任务零干扰。
    const badge = overviewBadgeCounts({}, byId, tree, undefined, {
      bots,
      routines,
      sessionsById: byId,
    })
    expect(badge).toEqual({ waiting: 3, ready: 1 })
  })

  it('定时任务列表未加载时兜底露出实时 routine 会话，权威表已结束时过滤过期摘要', () => {
    const liveRoutineSummary = makeSummary({
      id: 's-routine-fallback',
      origin: 'routine',
      status: 'running',
      updatedAt: 5_000,
      routine: {
        routineId: 'r-000000000099',
        runId: 'run-99',
        trigger: 'manual',
        scheduledFor: null,
      },
    })
    const byId = { [liveRoutineSummary.id]: liveRoutineSummary }

    // 尚未加载 routines 表时，能从实时 sessionsById 兜底露出。
    const beforeLoad = overviewRows({}, activeOverviewTree(byId), undefined, {
      sessionsById: byId,
    })
    expect(beforeLoad.map((r) => [r.key, r.state])).toEqual([
      ['session:s-routine-fallback', 'running'],
    ])

    // 当 routines 表已明确表明该定时任务没有活动运行后，过期摘要不再滞留。
    const afterEnded = overviewRows({}, activeOverviewTree(byId), undefined, {
      routines: {
        'r-000000000099': makeRoutine({
          id: 'r-000000000099',
          activeRun: null,
        }),
      },
      sessionsById: byId,
    })
    expect(afterEnded).toEqual([])
  })

  it('绝不污染普通项目会话列表与无项目会话列表', () => {
    const normal = makeSummary({ id: 's-user', origin: 'user', projectPath: '/repo' })
    const runningRoutine = makeSummary({
      id: 's-routine',
      origin: 'routine',
      projectPath: '/repo',
      status: 'running',
    })
    const runningRoutineScratch = makeSummary({
      id: 's-routine-scratch',
      origin: 'routine',
      projectPath: '/scratch',
      scratch: true,
      status: 'running',
    })
    const runningBotWork = makeSummary({
      id: 's-bot-work',
      origin: 'bot_work',
      projectPath: '/repo',
      status: 'running',
      lastTurn: undefined,
      bot: { botId: 'bot-1', botName: '云效评审助手', role: 'work' },
    })
    const runningBotMain = makeSummary({
      id: 's-bot-main',
      origin: 'bot_main',
      projectPath: '/repo',
      status: 'running',
      bot: { botId: 'bot-1', botName: '云效评审助手', role: 'main' },
    })

    const byId = {
      [normal.id]: normal,
      [runningRoutine.id]: runningRoutine,
      [runningRoutineScratch.id]: runningRoutineScratch,
      [runningBotWork.id]: runningBotWork,
      [runningBotMain.id]: runningBotMain,
    }

    expect(listedOrigin(normal)).toBe(true)
    expect(listedOrigin(runningRoutine)).toBe(false)
    expect(listedOrigin(runningBotWork)).toBe(false)
    expect(listedOrigin(runningBotMain)).toBe(false)

    const project = { path: '/repo', name: 'repo' } as Project
    // 普通项目会话树与无项目列表仅含普通用户会话，不包含运行中的定时任务与 Bot 工作/主对话会话。
    const repoTree = groupSessionTree(projectGroupSummaries(byId, project, null), project, null)
    expect(repoTree.map((n) => n.summary.id)).toEqual(['s-user'])
    expect(hasNoProjectSessions(byId, null)).toBe(false)
  })
})

describe('总览来源标签、副标题组装、展开策略与一键直达跳转 (#4594)', () => {
  it('清晰解析定时任务名与 Bot 名来源标签，并正确融入行副标题与悬停提示', () => {
    const bot = makeBot({ id: 'bot-1', name: '发布值班 Bot' })
    const botWorkSummary = makeSummary({
      id: 's-bw',
      origin: 'bot_work',
      title: '检查灰度日志',
      status: 'running',
      bot: { botId: 'bot-1', botName: '旧名字', role: 'work' },
    })
    const routineWithBot = makeRoutine({
      id: 'r-000000000010',
      name: '每小时日志巡检',
      botId: 'bot-1',
      activeRun: makeRun({
        id: 'run-10',
        routineId: 'r-000000000010',
        status: 'running',
        sessionId: 's-r10',
      }),
    })
    const routineSessionNamed = makeSummary({
      id: 's-r10',
      origin: 'routine',
      title: '发现 3 条异常堆栈',
      status: 'running',
      bot: { botId: 'bot-1', botName: '发布值班 Bot', role: 'work' },
    })
    const byId = {
      [botWorkSummary.id]: botWorkSummary,
      [routineSessionNamed.id]: routineSessionNamed,
    }
    const rows = overviewRows({}, activeOverviewTree(byId), undefined, {
      bots: { 'bot-1': bot },
      routines: { [routineWithBot.id]: routineWithBot },
      sessionsById: byId,
    })

    const routineRow = rows.find((r) => r.kind === 'routine')!
    const botWorkRow = rows.find((r) => r.kind === 'session' && r.node.summary.id === 's-bw')!

    const routineSource = overviewRowSource(routineRow, { bots: { 'bot-1': bot } })
    expect(routineSource).toEqual({
      kind: 'routine',
      name: '每小时日志巡检',
      routineId: 'r-000000000010',
      botId: 'bot-1',
      botName: '发布值班 Bot',
    })
    // 会话有独立标题时，来源标完整展示定时任务名与绑定 Bot 名。
    const routineSourceLabel = formatOverviewSourceLabel(
      routineSource,
      '发现 3 条异常堆栈',
      zhOverviewT,
    )
    expect(routineSourceLabel).toBe('定时任务 · 每小时日志巡检 · 发布值班 Bot')
    // 会话尚未起名、标题本身就是定时任务名时，避免重复任务名。
    expect(formatOverviewSourceLabel(routineSource, '每小时日志巡检', zhOverviewT)).toBe(
      '定时任务 · 发布值班 Bot',
    )

    // Bot 工作会话优先展示最新 Bot 名称而非过期快照名。
    const botWorkSource = overviewRowSource(botWorkRow, { bots: { 'bot-1': bot } })
    expect(botWorkSource).toEqual({
      kind: 'bot',
      name: '发布值班 Bot',
      botId: 'bot-1',
      botRole: 'work',
    })
    const botWorkLabel = formatOverviewSourceLabel(botWorkSource, '检查灰度日志', zhOverviewT)
    expect(botWorkLabel).toBe('Bot · 发布值班 Bot')

    const sub = rowSubParts(
      { sourceText: botWorkLabel, project: 'kettu', by: 'Codex', host: 'dev-box' },
      { separator: ' · ' },
    )
    expect(sub.source).toBe('Bot · 发布值班 Bot')
    expect(sub.fullText).toBe('Bot · 发布值班 Bot · kettu · Codex · dev-box')
  })

  it('准确解析不同类型总览行的一键直达实时对话目标', () => {
    const routineLiveSummary = makeSummary({
      id: 's-r-live',
      origin: 'routine',
      projectPath: '/repo/a',
      status: 'running',
    })
    const rWithNode = makeRoutine({
      id: 'r-000000000001',
      activeRun: makeRun({ id: 'run-1', routineId: 'r-000000000001', sessionId: 's-r-live' }),
    })
    const rRemoteSession = makeRoutine({
      id: 'r-000000000002',
      activeRun: makeRun({ id: 'run-2', routineId: 'r-000000000002', sessionId: 's-r-remote' }),
    })
    const rStartingNoSession = makeRoutine({
      id: 'r-000000000003',
      activeRun: makeRun({
        id: 'run-3',
        routineId: 'r-000000000003',
        status: 'starting',
        sessionId: null,
      }),
    })
    const botWorkRunning = makeSummary({
      id: 's-bw-run',
      origin: 'bot_work',
      projectPath: '/repo/b',
      status: 'running',
      bot: { botId: 'bot-1', botName: 'DevBot', role: 'work' },
    })
    const botMainRunning = makeSummary({
      id: 's-bm-run',
      origin: 'bot_main',
      projectPath: '/bots/dev',
      status: 'running',
      bot: { botId: 'bot-1', botName: 'DevBot', role: 'main' },
    })

    const byId = {
      [routineLiveSummary.id]: routineLiveSummary,
      [botWorkRunning.id]: botWorkRunning,
      [botMainRunning.id]: botMainRunning,
    }
    const rows = overviewRows({}, activeOverviewTree(byId), undefined, {
      routines: {
        [rWithNode.id]: rWithNode,
        [rRemoteSession.id]: rRemoteSession,
        [rStartingNoSession.id]: rStartingNoSession,
      },
      sessionsById: byId,
    })

    // 1. 本地已有会话摘要的定时任务 -> 直接打开实时会话
    expect(
      resolveOverviewRowOpenAction(rows.find((r) => r.key === 'routine:r-000000000001:run-1')!),
    ).toEqual({
      kind: 'session',
      sessionId: 's-r-live',
      projectPath: '/repo/a',
    })
    // 2. 仅有 sessionId 尚未拉取摘要的定时任务 -> 走 openActiveRun 拉取并打开会话
    expect(
      resolveOverviewRowOpenAction(rows.find((r) => r.key === 'routine:r-000000000002:run-2')!),
    ).toEqual({
      kind: 'routine_active_run',
      routine: rRemoteSession,
    })
    // 3. 刚启动尚未分配 sessionId 的定时任务 -> 打开定时任务详情页
    expect(
      resolveOverviewRowOpenAction(rows.find((r) => r.key === 'routine:r-000000000003:run-3')!),
    ).toEqual({
      kind: 'routine',
      routineId: 'r-000000000003',
    })
    // 4. 运行中 Bot 工作会话 -> 直接打开实时工作会话
    expect(resolveOverviewRowOpenAction(rows.find((r) => r.key === 'session:s-bw-run')!)).toEqual({
      kind: 'session',
      sessionId: 's-bw-run',
      projectPath: '/repo/b',
    })
    // 5. 运行中 Bot 主对话 -> 打开对应 Bot 对话页
    expect(resolveOverviewRowOpenAction(rows.find((r) => r.key === 'session:s-bm-run')!)).toEqual({
      kind: 'bot_chat',
      botId: 'bot-1',
      sessionId: 's-bm-run',
      entryId: null,
    })
  })

  it('Inbox 收件箱下方「运行中」默认展开露出，其他状态默认折叠，且尊重用户手动收起与分类筛选', () => {
    expect(isInboxRestSectionOpen('running', {}, 'all')).toBe(true)
    expect(isInboxRestSectionOpen('waiting', {}, 'all')).toBe(false)
    expect(isInboxRestSectionOpen('stopped', {}, 'all')).toBe(false)
    // 用户手动折叠运行中后，保持折叠。
    expect(isInboxRestSectionOpen('running', { running: false }, 'all')).toBe(false)
    // 用户手动展开等待中后，保持展开。
    expect(isInboxRestSectionOpen('waiting', { waiting: true }, 'all')).toBe(true)
    // 正在按具体审批类型筛选时，未手动展开的运行中保持收起不干扰筛选聚焦。
    expect(isInboxRestSectionOpen('running', {}, 'permission')).toBe(false)
  })
})

describe('侧边栏「定时任务」与「Bot」条目实时运行计数 (#4594)', () => {
  it('准确统计运行中的定时任务数量并在状态结束后实时归零，保持审批/失败信号兼容', () => {
    const rRunning = makeRoutine({
      id: 'r-000000000001',
      activeRun: makeRun({ id: 'run-1', status: 'running' }),
    })
    const rStarting = makeRoutine({
      id: 'r-000000000002',
      activeRun: makeRun({ id: 'run-2', status: 'starting' }),
    })
    const rQueued = makeRoutine({
      id: 'r-000000000003',
      activeRun: makeRun({ id: 'run-3', status: 'queued' }),
    })
    const rWaiting = makeRoutine({
      id: 'r-000000000004',
      activeRun: makeRun({ id: 'run-4', status: 'waiting' }),
    })
    const rFailed = makeRoutine({
      id: 'r-000000000005',
      activeRun: null,
      unseen: { failed: 1, ended: 1 },
    })

    // 仅运行中/启动中时，返回带精确计数的 running 信号。
    expect(runningRoutinesCount([rRunning, rStarting, rQueued])).toBe(2)
    expect(strongestSignal([rRunning, rStarting, rQueued])).toEqual({ kind: 'running', count: 2 })

    // 同时存在失败未看记录时，strongestSignal 保留 failed 供托盘兼容，而 runningRoutinesCount 仍精确返回 2。
    expect(runningRoutinesCount([rRunning, rStarting, rFailed])).toBe(2)
    expect(strongestSignal([rRunning, rStarting, rFailed])).toEqual({ kind: 'failed' })

    // 同时存在等待审批时，审批为最高优且不重复计入 runningRoutinesCount。
    expect(runningRoutinesCount([rRunning, rWaiting])).toBe(1)
    expect(strongestSignal([rRunning, rWaiting])).toEqual({ kind: 'waiting', count: 1 })

    // 所有运行结束后计数归零。
    const rEnded = makeRoutine({
      id: 'r-000000000001',
      activeRun: null,
      unseen: { failed: 0, ended: 1 },
    })
    expect(runningRoutinesCount([rEnded])).toBe(0)
    expect(strongestSignal([rEnded])).toEqual({ kind: 'unread' })
  })

  it('精准汇总单机与多机 Bot 实时运行计数，按 sessionId 去重并排除排队、审批、归档与离线主机', () => {
    const botA = makeBot({
      id: 'bot-a',
      name: '研发 Bot',
      mainSessionId: 's-a-main',
      chats: [
        { id: 'c-main', kind: 'main', sessionId: 's-a-main', archived: false },
        { id: 'c-arch', kind: 'topic', sessionId: 's-a-arch', archived: true },
      ] as unknown as BotView['chats'],
    })
    const botB = makeBot({
      id: 'bot-b',
      name: '值班 Bot',
      status: 'running',
      mainSessionId: 's-b-main',
      chats: [
        { id: 'c-b', kind: 'main', sessionId: 's-b-main', archived: false },
      ] as unknown as BotView['chats'],
    })

    const sessionsById: Record<string, SessionSummary> = {
      // botA 正在跑的 1 个工作会话（同时也在 requestsById 中存在，必须去重计 1）
      's-a-work-1': makeSummary({
        id: 's-a-work-1',
        origin: 'bot_work',
        status: 'running',
        bot: { botId: 'bot-a', botName: '研发 Bot', role: 'work' },
      }),
      // botA 正在跑的 1 个开放主对话
      's-a-main': makeSummary({
        id: 's-a-main',
        origin: 'bot_main',
        status: 'starting',
        bot: { botId: 'bot-a', botName: '研发 Bot', role: 'main' },
      }),
      // botA 已归档的话题对话：不计入
      's-a-arch': makeSummary({
        id: 's-a-arch',
        origin: 'bot_main',
        status: 'running',
        bot: { botId: 'bot-a', botName: '研发 Bot', role: 'main' },
      }),
      // botA 正在等待直审的工作会话：不计入运行中
      's-a-work-wait': makeSummary({
        id: 's-a-work-wait',
        origin: 'bot_work',
        status: 'awaiting_permission',
        permissionCount: 1,
        directPermissionCount: 1,
        bot: { botId: 'bot-a', botName: '研发 Bot', role: 'work' },
      }),
      // 已结束的工作会话：即便 request 尚未同步完也不计入
      's-a-work-done': makeSummary({
        id: 's-a-work-done',
        origin: 'bot_work',
        status: 'ready',
        bot: { botId: 'bot-a', botName: '研发 Bot', role: 'work' },
      }),
    }

    const requestsById: Record<string, BotRequest> = {
      // 与 s-a-work-1 共享 sessionId -> 去重
      'req-1': makeBotRequest({
        id: 'req-1',
        botId: 'bot-a',
        status: 'running',
        sessionId: 's-a-work-1',
      }),
      // 刚收到尚未分配 sessionId 的运行请求 -> 计 1
      'req-2': makeBotRequest({ id: 'req-2', botId: 'bot-a', status: 'received', sessionId: null }),
      // 排队中 / 等待审批 / 已被重试取代 / 已完成会话滞后请求 -> 全部排除
      'req-3': makeBotRequest({ id: 'req-3', botId: 'bot-a', status: 'queued', sessionId: null }),
      'req-4': makeBotRequest({
        id: 'req-4',
        botId: 'bot-a',
        status: 'waiting_user',
        sessionId: 's-a-work-wait',
      }),
      'req-5': makeBotRequest({
        id: 'req-5',
        botId: 'bot-a',
        status: 'running',
        sessionId: null,
        supersededBy: 'req-2',
      }),
      'req-6': makeBotRequest({
        id: 'req-6',
        botId: 'bot-a',
        status: 'running',
        sessionId: 's-a-work-done',
      }),
    }

    // botA：s-a-work-1(去重) + s-a-main + req-2 = 3
    expect(countBotRunningSessions(botA, sessionsById, Object.values(requestsById))).toBe(3)
    // botB：无具体会话摘要但 BotView.status === 'running' -> 兜底计 1
    expect(countBotRunningSessions(botB, sessionsById, Object.values(requestsById))).toBe(1)

    // 整台主机汇总：3 + 1 = 4 个运行中会话，2 个活跃 Bot
    expect(
      countHostRunningBots({
        bots: [botA, botB],
        sessionsById,
        requestsById,
      }),
    ).toEqual({ runningSessions: 4, runningBots: 2 })

    // 远端主机离线（away: true）时归零，避免残留虚假运行态
    expect(
      countHostRunningBots({
        bots: [botA, botB],
        sessionsById,
        requestsById,
        away: true,
      }),
    ).toEqual({ runningSessions: 0, runningBots: 0 })

    // 所有运行结束后实时计数归零
    const settledSessions: Record<string, SessionSummary> = {
      ...sessionsById,
      's-a-work-1': { ...sessionsById['s-a-work-1']!, status: 'ready' },
      's-a-main': { ...sessionsById['s-a-main']!, status: 'ready' },
    }
    const settledRequests: Record<string, BotRequest> = {
      ...requestsById,
      'req-1': { ...requestsById['req-1']!, status: 'delivered' },
      'req-2': { ...requestsById['req-2']!, status: 'delivered' },
    }
    expect(
      countHostRunningBots({
        bots: [botA, { ...botB, status: 'idle' }],
        sessionsById: settledSessions,
        requestsById: settledRequests,
      }),
    ).toEqual({ runningSessions: 0, runningBots: 0 })
  })
})
