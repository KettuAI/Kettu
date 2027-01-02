import { afterEach, expect, it, vi } from 'vitest'
import { ALREADY_ANSWERED } from '@shared/agent-host'
import { DEFAULT_SETTINGS, type HostSettings } from '@shared/settings'
import { startTestHost, type TestHost, type TestPort } from '../testing/harness'
import { tempFolder } from '../testing/temp'

const hosts: TestHost[] = []

afterEach(async () => {
  for (const host of hosts.splice(0)) await host.stop()
})

async function readySession(limitMergeMs?: number): Promise<{ window: TestPort; id: string }> {
  const host = await startTestHost(limitMergeMs !== undefined ? { limitMergeMs } : {})
  hosts.push(host)
  const window = host.connect()
  const { id } = await window.request('sessions.create', {
    agentId: 'fake-agent',
    projectPath: host.project,
  })
  await window.open(id)
  await window.untilStatus(id, 'ready')
  return { window, id }
}

it('reads only what waits for an answer, as many as the summary counts', async () => {
  const { window, id } = await readySession()
  expect(await window.request('sessions.requests', { sessionId: id })).toEqual({
    entries: [],
    askedAt: {},
    suggestions: [],
  })
  await window.request('sessions.prompt', {
    sessionId: id,
    content: [{ type: 'text', text: '/parallel-permissions' }],
  })
  await window.until(() => window.summary(id)?.permissionCount === 3)

  const { entries } = await window.request('sessions.requests', { sessionId: id })
  expect(entries.map((entry) => (entry.kind === 'tool' ? entry.title : entry.kind))).toEqual([
    'Run pnpm lint --fix',
    'Edit package.json',
    'Delete .cache',
  ])
  for (const entry of entries) expect(entry).toMatchObject({ kind: 'tool', permission: {} })
})

it("carries the latest plan's progress in the session's summary", async () => {
  const { window, id } = await readySession()
  expect(window.summary(id)?.plan).toBeNull()
  await window.request('sessions.prompt', {
    sessionId: id,
    content: [{ type: 'text', text: '/plan --step 300' }],
  })
  await window.until(() => window.summary(id)?.plan?.done === 1)
  expect(window.summary(id)?.plan).toEqual({
    done: 1,
    total: 4,
    current: { index: 1, text: 'Find the second clock read' },
    lastCompleted: { index: 0, text: 'Read the failing test' },
  })
  await window.until(
    () => window.summary(id)?.plan?.done === 4 && window.summary(id)?.status === 'ready',
  )
  expect(window.summary(id)?.plan).toEqual({
    done: 4,
    total: 4,
    current: null,
    lastCompleted: { index: 3, text: 'Add a fake-timer regression test' },
  })
})

it("carries the running turn's start in the session's summary", async () => {
  const { window, id } = await readySession()
  expect(window.summary(id)?.turnStartedAt).toBeNull()
  const before = Date.now()
  await window.request('sessions.prompt', {
    sessionId: id,
    content: [{ type: 'text', text: '/plan --step 300' }],
  })
  await window.until(() => window.summary(id)?.status === 'running')
  const started = window.summary(id)?.turnStartedAt
  expect(started).toBeGreaterThanOrEqual(before)
  expect(started).toBeLessThanOrEqual(Date.now())
  await window.until(() => window.summary(id)?.status === 'ready')
  expect(window.summary(id)?.turnStartedAt).toBeNull()
})

it('says when each request began to wait', async () => {
  const { window, id } = await readySession()
  const before = Date.now()
  await window.request('sessions.prompt', {
    sessionId: id,
    content: [{ type: 'text', text: '/parallel-permissions' }],
  })
  await window.until(() => window.summary(id)?.permissionCount === 3)

  const { entries, askedAt } = await window.request('sessions.requests', { sessionId: id })
  expect(Object.keys(askedAt ?? {}).sort()).toEqual(entries.map((entry) => entry.id).sort())
  for (const at of Object.values(askedAt ?? {})) {
    expect(at).toBeGreaterThanOrEqual(before)
    expect(at).toBeLessThanOrEqual(Date.now())
  }
})

it("carries the tool the running turn calls in the session's summary", async () => {
  const { window, id } = await readySession()
  expect(window.summary(id)?.activity).toBeNull()
  const before = Date.now()
  await window.request('sessions.prompt', {
    sessionId: id,
    content: [{ type: 'text', text: '/permission' }],
  })
  await window.until(() => window.summary(id)?.permissionCount === 1)
  const activity = window.summary(id)?.activity
  expect(activity).toMatchObject({
    toolKind: 'execute',
    title: 'Run pnpm test --filter login',
    detail: 'pnpm test --filter login',
  })
  expect(activity?.startedAt).toBeGreaterThanOrEqual(before)

  const { entries } = await window.request('sessions.requests', { sessionId: id })
  const entry = entries[0]
  expect(entry?.kind === 'tool' && entry.id).toBe(activity?.entryId)
  if (entry?.kind !== 'tool' || !entry.permission) throw new Error('No request')
  await window.request('permissions.respond', {
    sessionId: id,
    requestId: entry.permission.requestId,
    optionId: 'reject-once',
  })
  await window.until(() => window.summary(id)?.status === 'ready')
  expect(window.summary(id)?.activity).toBeNull()
})

it("says in the session's summary how its last turn ended", async () => {
  const { window, id } = await readySession()
  expect(window.summary(id)?.lastTurn).toBeNull()
  const say = async (text: string) => {
    await window.request('sessions.prompt', { sessionId: id, content: [{ type: 'text', text }] })
    await window.until(() => window.summary(id)?.status === 'running')
  }

  const before = Date.now()
  await say('/plan --step 50')
  // A running turn has no ending yet.
  expect(window.summary(id)?.lastTurn).toBeNull()
  await window.untilStatus(id, 'ready')
  const ended = window.summary(id)?.lastTurn
  expect(ended).toMatchObject({ reason: 'end_turn', endedAt: expect.any(Number) })
  expect(ended?.endedAt).toBeGreaterThanOrEqual(before)
  if (ended?.workedMs !== undefined) {
    expect(ended.workedMs).toBeGreaterThanOrEqual(0)
  }

  await say('/error --hold 100')
  expect(window.summary(id)?.lastTurn).toBeNull()
  await window.until(() => window.summary(id)?.lastTurn?.reason === 'failed')
  expect(window.summary(id)?.lastTurn).toMatchObject({
    reason: 'failed',
    endedAt: expect.any(Number),
    error: 'Internal error: The fake agent failed this turn on purpose',
  })

  await say('/cancel')
  expect(window.summary(id)?.lastTurn).toBeNull()
  await window.request('sessions.cancel', { sessionId: id })
  await window.until(() => window.summary(id)?.lastTurn?.reason === 'cancelled')
  expect(window.summary(id)?.lastTurn).toMatchObject({
    reason: 'cancelled',
    endedAt: expect.any(Number),
  })
})

it('names the window that stopped a turn at a plan limit, and when it resets', async () => {
  const { window, id } = await readySession()
  await window.request('sessions.prompt', {
    sessionId: id,
    content: [{ type: 'text', text: '/limit-stop' }],
  })
  await window.until(() => window.summary(id)?.lastTurn?.reason === 'limit')
  const limit = window.summary(id)?.lastTurn?.limit
  expect(window.summary(id)?.lastTurn).toMatchObject({
    reason: 'limit',
    error: "Internal error: You've hit your limit",
    limit: { window: 'five_hour', label: expect.any(String), account: expect.any(String) },
  })
  expect(limit?.resetsAt).toBeGreaterThan(Date.now())
})

it('keeps how the last turn ended across a restart of the host', async () => {
  const dir = await tempFolder('kettu-last-turn-')
  const first = await startTestHost({ userDataPath: dir })
  hosts.push(first)
  const window = first.connect()
  const { id } = await window.request('sessions.create', {
    agentId: 'fake-agent',
    projectPath: first.project,
  })
  await window.open(id)
  await window.untilStatus(id, 'ready')
  await window.request('sessions.prompt', {
    sessionId: id,
    content: [{ type: 'text', text: '/error --silent' }],
  })
  await window.until(() => window.summary(id)?.lastTurn?.reason === 'failed')
  const ended = window.summary(id)?.lastTurn
  await first.stop()

  const second = await startTestHost({ userDataPath: dir })
  hosts.push(second)
  const listed = await second.connect().request('sessions.list', {})
  expect(listed.find((summary) => summary.id === id)?.lastTurn).toEqual(ended)
})

it('counts a workflow suggestion that waits among the requests and returns it apart', async () => {
  const host = await startTestHost()
  hosts.push(host)
  const window = host.connect()
  const { id } = await window.request('sessions.create', {
    agentId: 'fake-agent',
    projectPath: host.project,
  })
  await window.open(id)
  await window.untilStatus(id, 'ready')
  await window.request('sessions.prompt', {
    sessionId: id,
    content: [{ type: 'text', text: '/plan --step 10' }],
  })
  await window.untilStatus(id, 'ready')
  const cards = host.host.workflowSuggestions
  const draft = await cards.draft(id, WORKFLOW)
  if (!('draftId' in draft)) throw new Error('The workflow did not read')
  const card = await cards.suggest(id, {
    workflowId: draft.draftId,
    task: 'Fix the flaky login test',
    title: null,
    pace: 'balanced',
    paceReason: null,
  })

  await window.until(() => window.summary(id)?.permissionCount === 1)
  expect(window.summary(id)?.attention).toBe('permission')
  const read = await window.request('sessions.requests', { sessionId: id })
  expect(read.entries).toEqual([])
  expect(read.suggestions?.map((s) => [s.id, s.purpose, s.answer.kind])).toEqual([
    [card.id, 'start', 'waiting'],
  ])

  await window.request('workflows.answerSuggestion', { id: card.id, answer: 'decline' })
  await window.until(() => window.summary(id)?.permissionCount === 0)
  expect((await window.request('sessions.requests', { sessionId: id })).suggestions).toEqual([])
})

it('stops counting a waiting suggestion once the next turn starts, across a restart', async () => {
  const dir = await tempFolder('kettu-passed-card-')
  const first = await startTestHost({ userDataPath: dir })
  hosts.push(first)
  const window = first.connect()
  const { id } = await window.request('sessions.create', {
    agentId: 'fake-agent',
    projectPath: first.project,
  })
  await window.open(id)
  await window.untilStatus(id, 'ready')
  const cards = first.host.workflowSuggestions
  const draft = await cards.draft(id, WORKFLOW)
  if (!('draftId' in draft)) throw new Error('The workflow did not read')
  const card = await cards.suggest(id, {
    workflowId: draft.draftId,
    task: 'Fix the flaky login test',
    title: null,
    pace: 'balanced',
    paceReason: null,
  })
  await window.until(() => window.summary(id)?.permissionCount === 1)

  // The user talks past it: the next turn starts and the card no longer waits on the session.
  await window.request('sessions.prompt', {
    sessionId: id,
    content: [{ type: 'text', text: '/plan --step 10' }],
  })
  await window.until(() => window.summary(id)?.status === 'running')
  expect(window.summary(id)?.permissionCount).toBe(0)
  await window.untilStatus(id, 'ready')
  expect(window.summary(id)?.permissionCount).toBe(0)
  expect(window.summary(id)?.attention).not.toBe('permission')
  expect((await window.request('sessions.requests', { sessionId: id })).suggestions).toEqual([])
  await first.stop()

  const second = await startTestHost({ userDataPath: dir })
  hosts.push(second)
  const again = second.connect()
  const listed = await again.request('sessions.list', {})
  expect(listed.find((summary) => summary.id === id)?.permissionCount).toBe(0)
  expect((await again.request('sessions.requests', { sessionId: id })).suggestions).toEqual([])
  // The card itself still waits and can be answered.
  const [kept] = await again.request('workflows.suggestions', { sessionId: id })
  expect(kept?.answer.kind).toBe('waiting')
  const answered = await again.request('workflows.answerSuggestion', {
    id: card.id,
    answer: 'decline',
  })
  expect(answered.answer.kind).toBe('declined')
}, 20_000)

it('names the limit a notice ties to a failed turn, unless a turn started since', async () => {
  const { window, id } = await readySession(30)
  const host = hosts.at(-1)!
  const agents = host.host.agents
  const fiveHour = (state: 'ok' | 'reached') => ({
    window: 'five_hour',
    label: '5-hour',
    usedPercent: state === 'reached' ? 100 : 40,
    resetsAt: Date.now() + 3_600_000,
    state,
    observedAt: Date.now(),
  })
  const say = async (text: string) => {
    await window.request('sessions.prompt', { sessionId: id, content: [{ type: 'text', text }] })
    await window.untilStatus(id, 'ready')
  }
  // A window seen for the first time says nothing.
  agents.setLimit('fake-agent', fiveHour('ok'))

  await say('/error --silent')
  await window.until(() => window.summary(id)?.lastTurn?.reason === 'failed')
  agents.setLimit('fake-agent', fiveHour('reached'))
  await window.until(() => window.summary(id)?.lastTurn?.reason === 'limit')
  expect(window.summary(id)?.lastTurn?.limit).toMatchObject({
    window: 'five_hour',
    label: '5-hour',
  })

  // The window resets, the next turn fails, and a turn starts before the window is used up again.
  agents.setLimit('fake-agent', fiveHour('ok'))
  await say('/error --silent')
  await window.until(() => window.summary(id)?.lastTurn?.reason === 'failed')
  await say('/plan --step 10')
  agents.setLimit('fake-agent', fiveHour('reached'))
  await new Promise((resolve) => setTimeout(resolve, 120))
  expect(window.summary(id)?.lastTurn?.reason).toBe('end_turn')
}, 20_000)

it('其他模型池耗尽或明确非限额失败时，sendLimitNotice 绝不误升级为限额或调度自动继续 (#4556)', async () => {
  const { window, id } = await readySession(30)
  const host = hosts.at(-1)!
  const agents = host.host.agents
  const claudePool = (state: 'ok' | 'reached') => ({
    window: 'seven_day_claude_and_gpt_models',
    label: 'Weekly · Claude and GPT models',
    usedPercent: state === 'reached' ? 100 : 20,
    resetsAt: Date.now() + 3 * 24 * 3_600_000,
    state,
    observedAt: Date.now(),
    models: ['Claude Opus 5.5', 'GPT-OSS 120B'],
  })
  const fiveHour = (state: 'ok' | 'reached') => ({
    window: 'five_hour',
    label: '5-hour',
    usedPercent: state === 'reached' ? 100 : 20,
    resetsAt: Date.now() + 3_600_000,
    state,
    observedAt: Date.now(),
  })

  // 1. 失败后收到不相关模型池耗尽通知：不升级为 limit，不安排自动继续。
  agents.setLimit('fake-agent', claudePool('ok'))
  await window.request('sessions.prompt', {
    sessionId: id,
    content: [{ type: 'text', text: '/error --silent' }],
  })
  await window.untilStatus(id, 'ready')
  await window.until(() => window.summary(id)?.lastTurn?.reason === 'failed')

  agents.setLimit('fake-agent', claudePool('reached'))
  await new Promise((resolve) => setTimeout(resolve, 120))
  expect(window.summary(id)?.lastTurn?.reason).toBe('failed')
  expect(window.summary(id)?.lastTurn?.limit).toBeUndefined()
  expect(window.summary(id)?.lastTurn?.continuesAt).toBeUndefined()

  // 2. 明确非限额失败（如 auth_required）后即使全局 5-hour 达到 reached，也绝不误判为限额或安排自动继续。
  agents.setLimit('fake-agent', fiveHour('ok'))
  await window.request('sessions.prompt', {
    sessionId: id,
    content: [{ type: 'text', text: '/auth-required' }],
  })
  await window.untilStatus(id, 'auth_required')
  await window.until(() => window.summary(id)?.lastTurn?.reason === 'failed')

  agents.setLimit('fake-agent', fiveHour('reached'))
  await new Promise((resolve) => setTimeout(resolve, 120))
  expect(window.summary(id)?.lastTurn?.reason).toBe('failed')
  expect(window.summary(id)?.lastTurn?.limit).toBeUndefined()
  expect(window.summary(id)?.lastTurn?.continuesAt).toBeUndefined()
}, 20_000)

it('allows inline permissions.respond on bot_work with bidirectional sync and idempotency (#4603)', async () => {
  const host = await startTestHost()
  hosts.push(host)
  const window = host.connect()
  await window.request('projects.add', { path: host.project })
  const bot = await window.request('bots.create', {
    name: 'Ops',
    handle: 'ops',
    agentId: 'fake-agent',
    grants: [{ kind: 'project', hostId: null, path: host.project, level: 'read' }],
  })
  const { sessionId: mainId } = await window.request('bots.sendMain', {
    botId: bot.id,
    text: 'Ready',
  })
  await window.open(mainId)
  await window.untilStatus(mainId, 'ready')

  // 1. 从 bot_work 会话内直接就地审批：work 与 main 双向同步消卡，并保护重复审批幂等。
  const firstWork = await window.request('bots.dispatch', {
    botId: bot.id,
    targetHostId: null,
    projectPath: host.project,
    title: 'Scheduled test run',
    prompt: '/permission',
    agentId: 'fake-agent',
  })
  const firstWorkId = firstWork.sessionId!
  await window.open(firstWorkId)
  await window.until(
    () =>
      window.summary(firstWorkId)?.permissionCount === 1 &&
      window.summary(mainId)?.permissionCount === 1,
  )

  const workRequests = await window.request('sessions.requests', { sessionId: firstWorkId })
  const workTool = workRequests.entries.find((e) => e.kind === 'tool' && e.permission)
  if (workTool?.kind !== 'tool' || !workTool.permission) {
    throw new Error('Expected pending permission in bot_work session')
  }
  const firstRequestId = workTool.permission.requestId

  await window.request('permissions.respond', {
    sessionId: firstWorkId,
    requestId: firstRequestId,
    optionId: 'allow-once',
  })

  await window.until(
    () =>
      window.summary(firstWorkId)?.permissionCount === 0 &&
      window.summary(mainId)?.permissionCount === 0 &&
      window.summary(firstWorkId)?.status === 'ready',
  )
  expect((await window.request('bots.get', { botId: bot.id })).needsYouCount).toBe(0)

  await expect(
    window.request('permissions.respond', {
      sessionId: mainId,
      requestId: firstRequestId,
      optionId: 'allow-once',
    }),
  ).rejects.toMatchObject({
    code: 'not_found',
    data: { reason: ALREADY_ANSWERED },
  })
  await expect(
    window.request('permissions.respond', {
      sessionId: firstWorkId,
      requestId: firstRequestId,
      optionId: 'allow-once',
    }),
  ).rejects.toMatchObject({
    code: 'not_found',
    data: { reason: ALREADY_ANSWERED },
  })

  // 2. 反向验证：从 bot_main 上报卡审批后，bot_work 同步消卡且再次在 bot_work 点击返回 ALREADY_ANSWERED。
  const secondWork = await window.request('bots.dispatch', {
    botId: bot.id,
    targetHostId: null,
    projectPath: host.project,
    title: 'Second scheduled run',
    prompt: '/permission',
    agentId: 'fake-agent',
  })
  const secondWorkId = secondWork.sessionId!
  await window.open(secondWorkId)
  await window.until(
    () =>
      window.summary(secondWorkId)?.permissionCount === 1 &&
      window.summary(mainId)?.permissionCount === 1,
  )

  const mainRequests = await window.request('sessions.requests', { sessionId: mainId })
  const mainCard = mainRequests.entries.find((e) => e.kind === 'bot_work_request' && e.permission)
  if (mainCard?.kind !== 'bot_work_request' || !mainCard.permission) {
    throw new Error('Expected escalated bot_work_request in bot_main')
  }
  const secondRequestId = mainCard.permission.requestId

  await window.request('permissions.respond', {
    sessionId: mainId,
    requestId: secondRequestId,
    optionId: 'reject-once',
  })

  await window.until(
    () =>
      window.summary(secondWorkId)?.permissionCount === 0 &&
      window.summary(mainId)?.permissionCount === 0 &&
      window.summary(secondWorkId)?.status === 'ready',
  )
  await expect(
    window.request('permissions.respond', {
      sessionId: secondWorkId,
      requestId: secondRequestId,
      optionId: 'allow-once',
    }),
  ).rejects.toMatchObject({
    code: 'not_found',
    data: { reason: ALREADY_ANSWERED },
  })
}, 20_000)

it('routes notification answerPermission for bot_work through BotManager and surfaces bot_work direct browser_origin waits', async () => {
  const host = await startTestHost()
  hosts.push(host)
  const window = host.connect()
  await window.request('projects.add', { path: host.project })
  const bot = await window.request('bots.create', {
    name: 'Reviewer',
    handle: 'reviewer',
    agentId: 'fake-agent',
    grants: [{ kind: 'project', hostId: null, path: host.project, level: 'read' }],
  })
  const { sessionId: mainId } = await window.request('bots.sendMain', {
    botId: bot.id,
    text: 'Ready',
  })
  await window.open(mainId)
  await window.untilStatus(mainId, 'ready')

  // 1. OS 通知快捷审批直接传入 bot_work 的 sessionId 时，同样经 BotManager 走双向消卡链路。
  const work = await window.request('bots.dispatch', {
    botId: bot.id,
    targetHostId: null,
    projectPath: host.project,
    title: 'Check PR',
    prompt: '/permission',
    agentId: 'fake-agent',
  })
  const workId = work.sessionId!
  await window.open(workId)
  await window.until(
    () =>
      window.summary(workId)?.permissionCount === 1 &&
      window.summary(mainId)?.permissionCount === 1,
  )
  // 普通工具权限已由 Bot 接管/上报，不应计入 bot_work 的 directPermissionCount。
  expect(window.summary(workId)?.directPermissionCount).toBeUndefined()

  const workReq = (await window.request('sessions.requests', { sessionId: workId })).entries.find(
    (e) => e.kind === 'tool' && e.permission,
  )
  if (workReq?.kind !== 'tool' || !workReq.permission) {
    throw new Error('Expected pending tool permission on bot_work')
  }
  host.host.answerPermission(workId, workReq.permission.requestId, 'allow-once')

  await window.until(
    () =>
      window.summary(workId)?.permissionCount === 0 &&
      window.summary(mainId)?.permissionCount === 0 &&
      window.summary(workId)?.status === 'ready',
  )
  expect((await window.request('bots.get', { botId: bot.id })).needsYouCount).toBe(0)

  // 2. bot_work 触发非工具直审请求（browser_origin）时，directPermissionCount 计 1 且计入 badge，应答后归零。
  host.host.browserOriginAsked(42, workId, 'https://devops.aliyun.com')
  await window.until(
    () =>
      window.summary(workId)?.permissionCount === 1 &&
      window.summary(workId)?.directPermissionCount === 1,
  )
  const originEntry = (
    await window.request('sessions.requests', { sessionId: workId })
  ).entries.find((e) => e.kind === 'browser_origin' && e.decision === null)
  if (originEntry?.kind !== 'browser_origin') {
    throw new Error('Expected pending browser_origin entry on bot_work')
  }
  const latestBadge = [...host.sent].reverse().find((m) => m.type === 'host:badge')
  expect(latestBadge).toEqual({ type: 'host:badge', count: 1 })

  await window.request('browser.answerOrigin', {
    sessionId: workId,
    entryId: originEntry.id,
    decision: 'session',
  })
  expect(host.sent).toContainEqual({
    type: 'host:browser-origin-decide',
    sessionId: workId,
    requestId: 42,
    decision: 'session',
  })
  host.host.browserOriginSettled(42, 'session')
  await window.until(
    () =>
      window.summary(workId)?.permissionCount === 0 &&
      window.summary(workId)?.directPermissionCount === undefined,
  )

  // 3. addBotWorkRequestEntry 复用了 allowOnceOption：对表单/多行复杂命令不发无效 allowOnce 通知按钮。
  const beforeNotices = host.sent.length
  const sessions = (
    host.host as unknown as {
      sessions: {
        addBotWorkRequestEntry: (
          mainSessionId: string,
          draft: Record<string, unknown>,
        ) => Promise<string | null>
      }
    }
  ).sessions
  await sessions.addBotWorkRequestEntry(mainId, {
    kind: 'bot_work_request',
    workSessionId: workId,
    workSessionTitle: 'Check PR',
    workAgentId: 'fake-agent',
    workHostId: null,
    workHostName: 'Mac',
    toolTitle: 'Fill credentials',
    toolKind: 'other',
    locations: [],
    permission: {
      requestId: 'req-form-no-allow-once',
      options: [
        { id: 'allow-once', name: 'Submit', kind: 'allow_once' },
        { id: 'reject-once', name: 'Cancel', kind: 'reject_once' },
      ],
      elicitation: { kind: 'form', server: 'yunxiao', message: 'Token required', fields: [] },
    },
    permissionResult: null,
  })
  const formAttention = host.sent
    .slice(beforeNotices)
    .find((m) => m.type === 'host:attention' && m.kind === 'permission')
  expect(formAttention).toBeDefined()
  expect(
    formAttention && 'allowOnce' in formAttention ? formAttention.allowOnce : undefined,
  ).toBeUndefined()

  // A command of the work session: the Bot's notice shows the command, not the title beside it.
  const beforeCommand = host.sent.length
  await sessions.addBotWorkRequestEntry(mainId, {
    kind: 'bot_work_request',
    workSessionId: workId,
    workSessionTitle: 'Check PR',
    workAgentId: 'fake-agent',
    workHostId: null,
    workHostName: 'Mac',
    toolTitle: 'Clean up old files',
    toolKind: 'execute',
    locations: [],
    rawInput: 'rm -r out',
    permission: {
      requestId: 'req-command-title',
      options: [
        { id: 'allow-once', name: 'Allow', kind: 'allow_once' },
        { id: 'reject-once', name: 'Deny', kind: 'reject_once' },
      ],
    },
    permissionResult: null,
  })
  expect(
    host.sent
      .slice(beforeCommand)
      .find((m) => m.type === 'host:attention' && m.kind === 'permission'),
  ).toMatchObject({
    body: 'Wants to run rm -r out',
    parts: { kind: 'run', command: 'rm -r out' },
    allowOnce: { requestId: 'req-command-title', optionId: 'allow-once' },
  })

  // 4. bot_work 触发控制交接（control_ask）时，允许用户直接调用 control.answerAsk 放行，不再被 assertUserWritable 误拦。
  const controlSessions = (
    host.host as unknown as {
      sessions: {
        controlAsked: (
          sessionId: string,
          ask: { surface: 'browser'; step: 'sign_in'; target: string | null; reason: string },
        ) => void
      }
    }
  ).sessions
  controlSessions.controlAsked(workId, {
    surface: 'browser',
    step: 'sign_in',
    target: 'devops.aliyun.com',
    reason: '需要登录后继续评审',
  })
  await window.until(() => window.summary(workId)?.directPermissionCount === 1)
  const askEntry = (await window.request('sessions.requests', { sessionId: workId })).entries.find(
    (e) => e.kind === 'control_ask' && e.outcome === null,
  )
  if (askEntry?.kind !== 'control_ask') {
    throw new Error('Expected pending control_ask entry on bot_work')
  }
  await window.request('control.answerAsk', {
    sessionId: workId,
    entryId: askEntry.id,
    outcome: 'done',
  })
  expect(host.sent).toContainEqual({
    type: 'host:browser-ask-answer',
    sessionId: workId,
    outcome: 'done',
  })

  // 5. sessions.cancelContinue is allowed on bot_private bot_work sessions (never rejected with
  //    `restricted`), while write actions like sessions.prompt remain restricted (#6531).
  const cancelContinueTarget = (
    host.host as unknown as {
      sessions: {
        records: Map<
          string,
          {
            lastTurn?: {
              reason: string
              endedAt: number
              error?: string
              limit?: { window: string; label: string; account: string; resetsAt: number | null }
              continuesAt?: number | null
            }
          }
        >
        live: Map<
          string,
          {
            record: {
              lastTurn?: {
                reason: string
                endedAt: number
                error?: string
                limit?: { window: string; label: string; account: string; resetsAt: number | null }
                continuesAt?: number | null
              }
            }
          }
        >
        touch: (sessionId: string) => void
      }
    }
  ).sessions
  const resetAt = Date.now() + 72 * 3_600_000
  const limitLastTurn = {
    reason: 'limit',
    endedAt: Date.now(),
    error: 'Third-party quota reached. Resets in 72h31m53s.',
    limit: {
      window: 'seven_day',
      label: 'Weekly',
      account: 'fake-agent',
      resetsAt: resetAt,
    },
    continuesAt: resetAt,
  }
  const workRecord =
    cancelContinueTarget.live.get(workId)?.record ?? cancelContinueTarget.records.get(workId)
  if (!workRecord) throw new Error('Expected bot_work record')
  workRecord.lastTurn = limitLastTurn
  cancelContinueTarget.touch(workId)
  await window.until(() => window.summary(workId)?.lastTurn?.continuesAt === resetAt)

  await expect(
    window.request('sessions.cancelContinue', { sessionId: workId }),
  ).resolves.toBeUndefined()
  await window.until(() => window.summary(workId)?.lastTurn?.continuesAt === null)

  // Write actions on bot_private bot_work still fail closed with `restricted`.
  await expect(
    window.request('sessions.prompt', {
      sessionId: workId,
      content: [{ type: 'text', text: 'unauthorized write' }],
    }),
  ).rejects.toMatchObject({ code: 'restricted' })
}, 20_000)

it('silences bot_work turn-ended and error attention by default, restores with opt-in and subtask sound, and keeps user and bot_main unaffected (#5503)', async () => {
  const baseSettings: HostSettings = {
    locale: 'en',
    agents: { 'fake-agent': { enabled: true } },
    addedAgents: DEFAULT_SETTINGS.addedAgents,
    disabledAgents: DEFAULT_SETTINGS.disabledAgents,
    proxy: DEFAULT_SETTINGS.proxy,
    git: DEFAULT_SETTINGS.git,
    mcp: DEFAULT_SETTINGS.mcp,
    marketplace: DEFAULT_SETTINGS.marketplace,
    startModes: DEFAULT_SETTINGS.startModes,
    idleSessions: DEFAULT_SETTINGS.idleSessions,
    workflow: DEFAULT_SETTINGS.workflow,
    startedSessions: DEFAULT_SETTINGS.startedSessions,
    usage: { fromComputer: false },
    sessionTitles: true,
    promptSuggestions: true,
    continueAfterLimit: true,
    agentPasswords: false,
    lightModel: { mode: 'small' },
    localizeUpstreamTitles: true,
    sessionTitleConstraints: '',
    thinkingTranslationModel: { mode: 'follow' },
    initialSetupDone: true,
    defaultAgent: null,
    computerUse: DEFAULT_SETTINGS.computerUse,
    downloadService: false,
    botWorkNotifications: false,
  }
  const host = await startTestHost({ settings: baseSettings })
  hosts.push(host)
  const window = host.connect()
  await window.request('projects.add', { path: host.project })

  const attentionsFor = (since: number, sessionId: string) =>
    host.sent
      .slice(since)
      .filter(
        (
          m,
        ): m is Extract<
          typeof m,
          { type: 'host:attention'; kind: 'permission' | 'turn-ended' | 'error' | 'routine-ended' }
        > =>
          m.type === 'host:attention' &&
          (m.kind === 'permission' ||
            m.kind === 'turn-ended' ||
            m.kind === 'error' ||
            m.kind === 'routine-ended') &&
          m.sessionId === sessionId,
      )

  // 1. Regular user session: turn-ended and error always emit host:attention when botWorkNotifications is off.
  const { id: userId } = await window.request('sessions.create', {
    agentId: 'fake-agent',
    projectPath: host.project,
  })
  await window.open(userId)
  await window.untilStatus(userId, 'ready')

  let mark = host.sent.length
  await window.request('sessions.prompt', {
    sessionId: userId,
    content: [{ type: 'text', text: 'Hello user session' }],
  })
  await window.untilStatus(userId, 'ready')
  const userDone = attentionsFor(mark, userId).find((m) => m.kind === 'turn-ended')
  expect(userDone).toBeDefined()
  expect(userDone?.soundScenario).toBeUndefined()
  const userParts = userDone?.parts
  if (userParts?.kind !== 'turn-ended') throw new Error('The end of a turn names its parts')
  expect(userParts.done).toBe(true)
  expect(userDone?.title).toBe(`${userParts.session} \u00b7 done`)
  expect(userParts.changedFiles).toBe(2)
  expect(userDone?.body).toBe(`${userParts.reply} 2 files changed.`)

  mark = host.sent.length
  await window.request('sessions.prompt', {
    sessionId: userId,
    content: [{ type: 'text', text: '/error' }],
  })
  await vi.waitFor(() =>
    expect(attentionsFor(mark, userId).some((m) => m.kind === 'error')).toBe(true),
  )
  await window.untilStatus(userId, 'ready')

  // 2. Bot main conversation (bot_main): turn-ended (soundScenario: 'bot') and error stay active.
  const bot = await window.request('bots.create', {
    name: 'Orchestrator',
    handle: 'orchestrator',
    agentId: 'fake-agent',
    grants: [{ kind: 'project', hostId: null, path: host.project, level: 'read' }],
  })
  mark = host.sent.length
  const { sessionId: mainId } = await window.request('bots.sendMain', {
    botId: bot.id,
    text: 'Check status',
  })
  await window.open(mainId)
  await window.untilStatus(mainId, 'ready')
  const mainDone = attentionsFor(mark, mainId).find((m) => m.kind === 'turn-ended')
  expect(mainDone).toBeDefined()
  expect(mainDone?.soundScenario).toBe('bot')

  mark = host.sent.length
  await window.request('sessions.prompt', {
    sessionId: mainId,
    content: [{ type: 'text', text: '/error' }],
  })
  await vi.waitFor(() =>
    expect(attentionsFor(mark, mainId).some((m) => m.kind === 'error')).toBe(true),
  )
  await window.untilStatus(mainId, 'ready')

  // 3. Bot work session (bot_work) with default botWorkNotifications: false -> turn-ended and error stay silent.
  mark = host.sent.length
  const workOk = await window.request('bots.dispatch', {
    botId: bot.id,
    targetHostId: null,
    projectPath: host.project,
    title: 'Silent run',
    prompt: 'Do background check',
    agentId: 'fake-agent',
  })
  const workOkId = workOk.sessionId!
  await window.open(workOkId)
  await window.untilStatus(workOkId, 'ready')
  expect(attentionsFor(mark, workOkId).filter((m) => m.kind === 'turn-ended')).toEqual([])

  mark = host.sent.length
  const workErr = await window.request('bots.dispatch', {
    botId: bot.id,
    targetHostId: null,
    projectPath: host.project,
    title: 'Silent failure',
    prompt: '/error',
    agentId: 'fake-agent',
  })
  const workErrId = workErr.sessionId!
  await window.open(workErrId)
  await window.until(() => {
    const summary = window.summary(workErrId)
    return summary?.status === 'ready' && summary.lastTurn?.reason === 'failed'
  })
  expect(attentionsFor(mark, workErrId).filter((m) => m.kind === 'error')).toEqual([])

  // 4. Opt-in botWorkNotifications: true -> bot_work emits turn-ended with soundScenario: 'subtask' and error.
  await host.host.updateSettings({ ...baseSettings, botWorkNotifications: true })

  mark = host.sent.length
  const workOptInOk = await window.request('bots.dispatch', {
    botId: bot.id,
    targetHostId: null,
    projectPath: host.project,
    title: 'Opt-in run',
    prompt: 'Report progress',
    agentId: 'fake-agent',
  })
  const workOptInOkId = workOptInOk.sessionId!
  await window.open(workOptInOkId)
  await window.untilStatus(workOptInOkId, 'ready')
  const workDoneNotice = attentionsFor(mark, workOptInOkId).find((m) => m.kind === 'turn-ended')
  expect(workDoneNotice).toBeDefined()
  expect(workDoneNotice?.soundScenario).toBe('subtask')

  mark = host.sent.length
  const workOptInErr = await window.request('bots.dispatch', {
    botId: bot.id,
    targetHostId: null,
    projectPath: host.project,
    title: 'Opt-in failure',
    prompt: '/error',
    agentId: 'fake-agent',
  })
  const workOptInErrId = workOptInErr.sessionId!
  await window.open(workOptInErrId)
  await vi.waitFor(() =>
    expect(attentionsFor(mark, workOptInErrId).some((m) => m.kind === 'error')).toBe(true),
  )

  // 5. Even with botWorkNotifications: true, per-Bot notify switches (done/failed) are still respected.
  await window.request('bots.update', {
    botId: bot.id,
    changes: { notify: { waiting: true, done: false, failed: false } },
  })

  mark = host.sent.length
  const workBotMuted = await window.request('bots.dispatch', {
    botId: bot.id,
    targetHostId: null,
    projectPath: host.project,
    title: 'Bot muted run',
    prompt: 'Muted by bot config',
    agentId: 'fake-agent',
  })
  const workBotMutedId = workBotMuted.sessionId!
  await window.open(workBotMutedId)
  await window.untilStatus(workBotMutedId, 'ready')
  expect(attentionsFor(mark, workBotMutedId).filter((m) => m.kind === 'turn-ended')).toEqual([])

  mark = host.sent.length
  const workBotMutedErr = await window.request('bots.dispatch', {
    botId: bot.id,
    targetHostId: null,
    projectPath: host.project,
    title: 'Bot muted failure',
    prompt: '/error',
    agentId: 'fake-agent',
  })
  const workBotMutedErrId = workBotMutedErr.sessionId!
  await window.open(workBotMutedErrId)
  await window.until(() => {
    const summary = window.summary(workBotMutedErrId)
    return summary?.status === 'ready' && summary.lastTurn?.reason === 'failed'
  })
  expect(attentionsFor(mark, workBotMutedErrId).filter((m) => m.kind === 'error')).toEqual([])
}, 30_000)

it('routes sessions.toolArchive with summary through archiveWithBotWorkSummary + sessions.archive and keeps archiveFromTool policy-guarded (#13808)', async () => {
  const baseSettings: HostSettings = {
    locale: 'en',
    agents: { 'fake-agent': { enabled: true } },
    addedAgents: DEFAULT_SETTINGS.addedAgents,
    disabledAgents: DEFAULT_SETTINGS.disabledAgents,
    proxy: DEFAULT_SETTINGS.proxy,
    git: DEFAULT_SETTINGS.git,
    mcp: DEFAULT_SETTINGS.mcp,
    marketplace: DEFAULT_SETTINGS.marketplace,
    startModes: DEFAULT_SETTINGS.startModes,
    idleSessions: DEFAULT_SETTINGS.idleSessions,
    workflow: DEFAULT_SETTINGS.workflow,
    startedSessions: DEFAULT_SETTINGS.startedSessions,
    usage: { fromComputer: false },
    sessionTitles: true,
    promptSuggestions: true,
    continueAfterLimit: true,
    agentPasswords: false,
    lightModel: { mode: 'small' },
    localizeUpstreamTitles: true,
    sessionTitleConstraints: '',
    thinkingTranslationModel: { mode: 'follow' },
    initialSetupDone: true,
    defaultAgent: null,
    computerUse: DEFAULT_SETTINGS.computerUse,
    downloadService: false,
    autoArchiveFinishedBotWork: false,
    autoArchiveFinishedSessions: false,
  }
  const host = await startTestHost({ settings: baseSettings })
  hosts.push(host)
  const window = host.connect()
  await window.request('projects.add', { path: host.project })

  const { id: userId } = await window.request('sessions.create', {
    agentId: 'fake-agent',
    projectPath: host.project,
  })
  await window.open(userId)
  await window.untilStatus(userId, 'ready')

  const bot = await window.request('bots.create', {
    name: 'Archivist',
    handle: 'archivist',
    agentId: 'fake-agent',
    grants: [{ kind: 'project', hostId: null, path: host.project, level: 'read' }],
  })
  const privateWork = await window.request('bots.dispatch', {
    botId: bot.id,
    targetHostId: null,
    projectPath: host.project,
    title: 'Private work',
    prompt: 'Check status',
    agentId: 'fake-agent',
  })
  const privateId = privateWork.sessionId!
  await window.open(privateId)
  await window.untilStatus(privateId, 'ready')

  const projectWork = await window.request('bots.dispatch', {
    botId: bot.id,
    targetHostId: null,
    projectPath: host.project,
    title: 'Project work',
    prompt: 'Check status',
    agentId: 'fake-agent',
  })
  const projectId = projectWork.sessionId!
  await window.open(projectId)
  await window.untilStatus(projectId, 'ready')
  await window.request('sessions.setBotWorkVisibility', {
    sessionId: projectId,
    visibility: 'project',
  })

  const summary = { title: 'Work complete', context: 'Checked status cleanly.' }

  // 1. With autoArchiveFinishedBotWork off, both sessions.toolArchive and direct archiveFromTool refuse.
  await expect(
    window.request('sessions.toolArchive', { sessionId: privateId, subSessions: true, summary }),
  ).rejects.toMatchObject({ code: 'conflict' })
  await expect(
    host.host.sessions.archiveFromTool(privateId, true, {
      autoArchive: { inboxItemId: 'bypass' },
    }),
  ).rejects.toMatchObject({ code: 'conflict' })
  await expect(
    window.request('sessions.toolArchive', {
      sessionId: projectId,
      subSessions: true,
      botId: bot.id,
    }),
  ).rejects.toMatchObject({ code: 'conflict' })
  await expect(
    window.request('sessions.toolArchive', {
      sessionId: privateId,
      subSessions: true,
      botId: 'other-bot',
    }),
  ).rejects.toMatchObject({ code: 'conflict' })
  const privateManualWork = await window.request('bots.dispatch', {
    botId: bot.id,
    targetHostId: null,
    projectPath: host.project,
    title: 'Private manual archive work',
    prompt: 'Check status',
    agentId: 'fake-agent',
  })
  const privateManualId = privateManualWork.sessionId!
  await window.open(privateManualId)
  await window.untilStatus(privateManualId, 'ready')
  await window.request('sessions.toolArchive', {
    sessionId: privateManualId,
    subSessions: true,
    botId: bot.id,
  })
  expect(host.host.sessions.summary(privateManualId).archivedAt).not.toBeNull()
  expect((await window.request('agentInbox.list', { status: 'all' })).items).toEqual([])
  expect(host.host.sessions.summary(privateId).archivedAt).toBeNull()

  // 2. With autoArchiveFinishedBotWork on and autoArchiveFinishedSessions off:
  await host.host.updateSettings({
    ...baseSettings,
    autoArchiveFinishedBotWork: true,
    autoArchiveFinishedSessions: false,
  })
  await expect(
    host.host.sessions.archiveFromTool(userId, true, { autoArchive: { inboxItemId: 'bypass' } }),
  ).rejects.toMatchObject({ code: 'conflict' })
  expect(host.host.sessions.summary(userId).archivedAt).toBeNull()

  await expect(
    window.request('sessions.toolArchive', { sessionId: projectId, subSessions: true, summary }),
  ).rejects.toMatchObject({ code: 'conflict' })
  expect(
    (await window.request('agentInbox.list', { status: 'all' })).items.filter(
      (item) => item.sessionId === projectId,
    ),
  ).toEqual([])
  expect(host.host.sessions.summary(projectId).archivedAt).toBeNull()

  const archiveSpy = vi.spyOn(host.host.sessions, 'archive')
  const archiveFromToolSpy = vi.spyOn(host.host.sessions, 'archiveFromTool')
  await window.request('sessions.toolArchive', {
    sessionId: privateId,
    subSessions: true,
    summary,
  })
  expect(archiveFromToolSpy).not.toHaveBeenCalled()
  expect(archiveSpy).toHaveBeenCalledWith(privateId, true, {
    autoArchive: { inboxItemId: expect.any(String) },
  })
  const itemsAfterArchive = (
    await window.request('agentInbox.list', { status: 'all' })
  ).items.filter((item) => item.sessionId === privateId)
  expect(itemsAfterArchive).toHaveLength(1)
  expect(itemsAfterArchive[0]).toMatchObject({
    title: 'Work complete',
    context: 'Checked status cleanly.',
  })
  expect(host.host.sessions.summary(privateId).archivedAt).not.toBeNull()

  // 3. Retrying sessions.toolArchive on an already-archived session fails without rewriting Inbox.
  await expect(
    window.request('sessions.toolArchive', {
      sessionId: privateId,
      subSessions: true,
      summary: { title: 'Retry', context: 'Dup' },
    }),
  ).rejects.toMatchObject({ code: 'conflict' })
  const itemsAfterRetry = (await window.request('agentInbox.list', { status: 'all' })).items.filter(
    (item) => item.sessionId === privateId,
  )
  expect(itemsAfterRetry).toHaveLength(1)
  expect(itemsAfterRetry[0]).toMatchObject({
    title: 'Work complete',
    context: 'Checked status cleanly.',
  })

  // 4. Pinned bot_private work sessions must also be refused without writing an Inbox summary.
  const pinnedWork = await window.request('bots.dispatch', {
    botId: bot.id,
    targetHostId: null,
    projectPath: host.project,
    title: 'Pinned private work',
    prompt: 'Check status',
    agentId: 'fake-agent',
  })
  const pinnedId = pinnedWork.sessionId!
  await window.open(pinnedId)
  await window.untilStatus(pinnedId, 'ready')
  await window.request('sessions.setBotWorkVisibility', {
    sessionId: pinnedId,
    visibility: 'project',
  })
  await window.request('sessions.pin', { sessionId: pinnedId, pinned: true })
  await window.request('sessions.setBotWorkVisibility', {
    sessionId: pinnedId,
    visibility: 'bot_private',
  })
  await expect(
    window.request('sessions.toolArchive', { sessionId: pinnedId, subSessions: true, summary }),
  ).rejects.toMatchObject({ code: 'conflict' })
  expect(
    (await window.request('agentInbox.list', { status: 'all' })).items.filter(
      (item) => item.sessionId === pinnedId,
    ),
  ).toEqual([])
  expect(host.host.sessions.summary(pinnedId).archivedAt).toBeNull()
  archiveSpy.mockRestore()
  archiveFromToolSpy.mockRestore()
}, 30_000)

const WORKFLOW = `format: 1
name: Fix a bug
description: Reproduce, then fix.
steps:
  - id: reproduce
    name: Reproduce
    prompt: Reproduce the bug.
    outcomes:
      - name: Reproduced
        to: fix
  - id: fix
    name: Fix
    prompt: Fix it.
    outcomes:
      - name: Fixed
        end: done
`
