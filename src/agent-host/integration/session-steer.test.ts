import { afterEach, expect, it, vi } from 'vitest'
import type { ThreadEntry } from '@shared/thread'
import { FakeAppServer, turn } from '../testing/fake-app-server'
import { startTestHost, type TestHost } from '../testing/harness'

const hosts: TestHost[] = []

afterEach(async () => {
  for (const host of hosts.splice(0)) await host.stop()
})

const PROMPT = 'ask me something'

/** A Codex session with a turn that runs. */
async function runningSession() {
  const server = new FakeAppServer()
  // The session also starts a hidden thread to title itself, so the turn is found by its text.
  const started: { threadId?: string; turnId?: string } = {}
  server.on('turn/start', (params, self) => {
    const turnId = self.nextTurnId()
    const input = params.input as { text?: string }[]
    if (input[0]?.text === PROMPT) Object.assign(started, { threadId: params.threadId, turnId })
    return { turn: turn(turnId) }
  })
  const host = await startTestHost({ fakeAppServer: server })
  hosts.push(host)
  const window = host.connect()
  const { id } = await window.request('sessions.create', {
    agentId: 'codex',
    projectPath: host.project,
  })
  await window.open(id)
  await window.untilStatus(id, 'ready')
  void window.request('sessions.prompt', {
    sessionId: id,
    content: [{ type: 'text', text: PROMPT }],
  })
  // The fake server is no port event, so the wait polls.
  await vi.waitFor(() => expect(started.turnId).toBeDefined())
  return { server, host, window, id, started }
}

/** A Codex session whose turn waits on a question. */
async function askedSession() {
  const { server, window, id, started } = await runningSession()
  const asked = server.request('item/tool/requestUserInput', {
    ...started,
    itemId: 'ask-1',
    questions: [
      {
        id: 'q',
        header: 'Indent',
        question: 'Tabs or spaces?',
        isOther: true,
        isSecret: false,
        options: [
          { label: 'Tabs', description: '' },
          { label: 'Spaces', description: '' },
        ],
      },
    ],
  })
  await window.untilStatus(id, 'awaiting_permission')
  return { server, window, id, asked }
}

it('skips a waiting question when a message is sent into the turn', async () => {
  const { server, window, id, asked } = await askedSession()
  const { itemId } = await window.request('sessions.queue', {
    sessionId: id,
    content: [{ type: 'text', text: 'pick tabs' }],
  })
  await window.request('sessions.steer', { sessionId: id, itemId: itemId! })

  expect(server.sent('turn/steer')).toHaveLength(1)
  // Codex holds the turn until the question is answered, so the message would never be read.
  let answer: unknown
  void asked.answer.then((value) => (answer = value))
  await vi.waitFor(() => expect(answer).toEqual({ answers: {} }), { timeout: 2000 })
  await window.untilStatus(id, 'running')
  const ask = window.entries(id).find((entry) => entry.kind === 'tool' && entry.question)
  expect(ask).toMatchObject({ permissionResult: { kind: 'reject_once' } })
})

/** A Codex session whose turn goes on while a question it asked waits for the user. */
async function asyncAskedSession() {
  const { server, window, id, started } = await runningSession()
  server.notify('item/completed', {
    ...started,
    item: {
      type: 'agentMessage',
      id: 'call-1',
      text: 'Tabs or spaces?',
      phase: 'final_answer',
      delivery: 'async',
      questions: [{ title: 'Tabs or spaces?', options: ['Tabs', 'Spaces'] }],
    },
  })
  await window.untilEntry(id, (entry) => entry.kind === 'tool' && entry.permission !== null)
  return { server, window, id }
}

it('keeps a question the turn does not wait for when a message is sent into it', async () => {
  const { server, window, id } = await asyncAskedSession()
  expect(window.summary(id)?.status).toBe('running')
  const { itemId } = await window.request('sessions.queue', {
    sessionId: id,
    content: [{ type: 'text', text: 'pick tabs' }],
  })
  await window.request('sessions.steer', { sessionId: id, itemId: itemId! })

  expect(server.sent('turn/steer')).toHaveLength(1)
  const ask = window.entries(id).find((entry) => entry.kind === 'tool' && entry.question)
  expect(ask).toMatchObject({ permission: { questions: [{ question: 'Tabs or spaces?' }] } })
})

it('answers a question the turn does not wait for into the running turn', async () => {
  const { server, window, id } = await asyncAskedSession()
  const ask = window.entries(id).find((entry) => entry.kind === 'tool' && entry.permission)
  const requestId = ask?.kind === 'tool' ? ask.permission!.requestId : ''
  await window.request('permissions.respond', {
    sessionId: id,
    requestId,
    answers: [{ question: 0, choices: [1] }],
  })

  await vi.waitFor(() => expect(server.sent('turn/steer')).toHaveLength(1))
  const input = (server.sent('turn/steer')[0]!.input as { text: string }[])[0]!
  expect(input.text).toContain('<send_user_message_question_reply>')
  expect(input.text).toContain('"answer":"Spaces"')
  expect(window.thread(id).session.queue).toHaveLength(0)
})

it("drops a message of Kettu's that is no longer due when its turn comes, and sends the next", async () => {
  const { server, host, window, id, started } = await runningSession()
  let due = true
  await host.host.sessions.sendFromKettu(id, 'Your step is not reported yet.', () => due)
  await host.host.sessions.sendFromKettu(id, 'Your step was sent back.', () => true)
  await vi.waitFor(() => expect(window.thread(id).session.queue).toHaveLength(2))
  // The step reports while the messages wait.
  due = false
  server.notify('turn/completed', {
    threadId: started.threadId,
    turn: turn(started.turnId!, 'completed'),
  })

  const texts = () =>
    server.sent('turn/start').map((p) => (p.input as { text?: string }[])[0]?.text)
  await vi.waitFor(() => expect(texts()).toContain('Your step was sent back.'))
  expect(texts()).not.toContain('Your step is not reported yet.')
  await vi.waitFor(() => expect(window.thread(id).session.queue).toHaveLength(0))
})

it("marks Kettu's own messages as Kettu's, queued, steered into the turn or sent", async () => {
  const { server, host, window, id, started } = await runningSession()
  await host.host.sessions.sendFromKettu(id, 'Your step is not reported yet.')
  await host.host.sessions.sendFromKettu(id, 'Your step was sent back.')
  await vi.waitFor(() => expect(window.thread(id).session.queue).toHaveLength(2))
  const queue = window.thread(id).session.queue
  expect(queue.map((item) => item.kettu)).toEqual([true, true])
  await window.request('sessions.steer', { sessionId: id, itemId: queue[0]!.id })
  server.notify('turn/completed', {
    threadId: started.threadId,
    turn: turn(started.turnId!, 'completed'),
  })

  const text = (entry: ThreadEntry) =>
    entry.kind === 'user' && entry.content[0]?.type === 'text' ? entry.content[0].text : null
  await window.untilEntry(id, (entry) => text(entry) === 'Your step was sent back.')
  const users = window.entries(id).filter((entry) => entry.kind === 'user')
  expect(users.map((entry) => [text(entry), entry.kettu])).toEqual([
    [PROMPT, undefined],
    ['Your step is not reported yet.', true],
    ['Your step was sent back.', true],
  ])
})

it('withdraws leftover non-blocking requests and releases the waiting state', async () => {
  const { server, host, window, id, started } = await (async () => {
    const base = await runningSession()
    base.server.notify('item/completed', {
      ...base.started,
      item: {
        type: 'agentMessage',
        id: 'call-withdraw',
        text: 'Proceed?',
        phase: 'final_answer',
        delivery: 'async',
        questions: [{ title: 'Proceed?', options: ['Yes', 'No'] }],
      },
    })
    await base.window.untilEntry(
      base.id,
      (entry) => entry.kind === 'tool' && entry.permission !== null,
    )
    return base
  })()

  // Turn completes while the non-blocking question stays open and keeps the session waiting.
  server.notify('turn/completed', {
    threadId: started.threadId,
    turn: turn(started.turnId!, 'completed'),
  })
  await window.untilStatus(id, 'ready')
  expect(window.summary(id)?.permissionCount).toBe(1)

  const ask = window.entries(id).find((entry) => entry.kind === 'tool' && entry.permission)
  const requestId = ask?.kind === 'tool' ? ask.permission!.requestId : ''
  host.host.sessions.withdrawPending(id)

  await window.until(() => window.summary(id)?.permissionCount === 0)
  const settled = window.entries(id).find((entry) => entry.id === ask?.id)
  expect(settled).toMatchObject({ permission: null, permissionResult: 'withdrawn' })
  // A late click on the withdrawn card is rejected and cannot wake the session.
  await expect(
    window.request('permissions.respond', {
      sessionId: id,
      requestId,
      answers: [{ question: 0, choices: [0] }],
    }),
  ).rejects.toThrow()
  expect(server.sent('turn/start').filter((p) => p.threadId === started.threadId)).toHaveLength(1)
})

const ONE_STEP_WORKFLOW = `format: 1
name: One step
steps:
  - id: work
    name: Work
    prompt: Do the work.
    outcomes:
      - name: Done
        end: done
`

/** Starts a single-step Codex workflow task whose first turn asks a non-blocking question. */
async function workflowAsyncQuestion(itemId: string) {
  const server = new FakeAppServer()
  const turns: { threadId: string; turnId: string; text: string }[] = []
  server.on('turn/start', (params, self) => {
    const turnId = self.nextTurnId()
    const input = params.input as { text?: string }[]
    const text = input[0]?.text ?? ''
    if (text.includes('Do the work.') || turns.some((t) => t.threadId === params.threadId)) {
      turns.push({ threadId: params.threadId as string, turnId, text })
    }
    return { turn: turn(turnId) }
  })
  const host = await startTestHost({ fakeAppServer: server })
  hosts.push(host)
  const window = host.connect()
  const entry = await window.request('workflows.add', {
    kind: 'file',
    name: 'one-step.yaml',
    text: ONE_STEP_WORKFLOW,
  })
  await window.request('workflows.approve', { workflowId: entry.id, hash: entry.hash })
  const task = await window.request('tasks.start', {
    projectPath: host.project,
    workflowId: entry.id,
    text: 'Ship the fix',
    pace: 'balanced',
    agentId: 'codex',
    options: {},
  })
  await vi.waitFor(() => expect(turns).toHaveLength(1))
  const view = await window.request('tasks.get', { taskId: task.id })
  const sessionId = view.rounds[0]!.sessionId!
  await window.open(sessionId)

  const first = turns[0]!
  server.notify('item/completed', {
    threadId: first.threadId,
    turnId: first.turnId,
    item: {
      type: 'agentMessage',
      id: itemId,
      text: 'Which target?',
      phase: 'final_answer',
      delivery: 'async',
      questions: [{ title: 'Which target?', options: ['Staging', 'Production'] }],
    },
  })
  await window.untilEntry(sessionId, (e) => e.kind === 'tool' && e.permission !== null)
  await vi.waitFor(async () =>
    expect((await window.request('tasks.get', { taskId: task.id })).rounds[0]!.asking).toBe(true),
  )
  const ask = window.entries(sessionId).find((e) => e.kind === 'tool' && e.permission)
  const requestId = ask?.kind === 'tool' ? ask.permission!.requestId : ''
  return { server, host, window, taskId: task.id, sessionId, turns, requestId, askId: ask!.id }
}

it('gates report_step, pauses reminders while asking, and resumes cleanly on answer or skip', async () => {
  // 1. Answering after turn end starts the reply turn with no spurious reminder and keeps
  //    step-report tracking active for that reply turn.
  const answered = await workflowAsyncQuestion('wf-q-answer')
  const refused = await answered.host.host.tasks.report(answered.sessionId, {
    outcome: 'Done',
    note: 'Tried too early',
    artifactId: null,
  })
  expect(refused.accepted).toBe(false)
  expect(refused.checks).toContainEqual({
    check: 'answered',
    ok: false,
    detail: expect.stringContaining('report_step'),
  })

  // Turn ends while waiting for the user's answer: no reminder sent, task shows asking.
  answered.server.notify('turn/completed', {
    threadId: answered.turns[0]!.threadId,
    turn: turn(answered.turns[0]!.turnId, 'completed'),
  })
  await answered.window.untilStatus(answered.sessionId, 'ready')
  await new Promise((resolve) => setTimeout(resolve, 20))
  expect(answered.turns).toHaveLength(1)
  expect((await answered.window.request('tasks.get', { taskId: answered.taskId })).needs).toEqual([
    expect.objectContaining({ kind: 'asking', stepId: 'work', sessionId: answered.sessionId }),
  ])

  // User answers the async question: reply starts turn 2 without any spurious reminder.
  await answered.window.request('permissions.respond', {
    sessionId: answered.sessionId,
    requestId: answered.requestId,
    answers: [{ question: 0, choices: [0] }],
  })
  await vi.waitFor(() => expect(answered.turns).toHaveLength(2))
  await new Promise((resolve) => setTimeout(resolve, 20))
  expect(answered.turns).toHaveLength(2)
  expect(answered.turns[1]!.text).toContain('<send_user_message_question_reply>')
  expect(answered.turns[1]!.text).toContain('"answer":"Staging"')

  // If the reply turn ends without reporting, the engine still reminds (not treated as user chat).
  answered.server.notify('turn/completed', {
    threadId: answered.turns[1]!.threadId,
    turn: turn(answered.turns[1]!.turnId, 'completed'),
  })
  await vi.waitFor(() => expect(answered.turns).toHaveLength(3))
  expect(answered.turns[2]!.text).toContain('report_step')

  const ok = await answered.host.host.tasks.report(answered.sessionId, {
    outcome: 'Done',
    note: 'Deployed to staging.',
    artifactId: null,
  })
  expect(ok.accepted).toBe(true)
  expect((await answered.window.request('tasks.get', { taskId: answered.taskId })).status).toBe(
    'done',
  )

  // 2. Skipping an async question while idle wakes the step instead of hanging silently.
  const skipped = await workflowAsyncQuestion('wf-q-skip')
  skipped.server.notify('turn/completed', {
    threadId: skipped.turns[0]!.threadId,
    turn: turn(skipped.turns[0]!.turnId, 'completed'),
  })
  await skipped.window.untilStatus(skipped.sessionId, 'ready')
  await skipped.window.request('permissions.respond', {
    sessionId: skipped.sessionId,
    requestId: skipped.requestId,
    answers: [],
  })
  await vi.waitFor(() => expect(skipped.turns).toHaveLength(2))
  expect(skipped.turns[1]!.text).toContain('report_step')

  // 3. Cancelling a task while idle on an async question withdraws the card, releases waiting,
  //    never fires a reminder, and rejects a late click.
  const cancelled = await workflowAsyncQuestion('wf-q-cancel')
  cancelled.server.notify('turn/completed', {
    threadId: cancelled.turns[0]!.threadId,
    turn: turn(cancelled.turns[0]!.turnId, 'completed'),
  })
  await cancelled.window.untilStatus(cancelled.sessionId, 'ready')
  await cancelled.window.request('tasks.cancel', { taskId: cancelled.taskId })
  await cancelled.window.until(
    () => cancelled.window.summary(cancelled.sessionId)?.permissionCount === 0,
  )
  const card = cancelled.window.entries(cancelled.sessionId).find((e) => e.id === cancelled.askId)
  expect(card).toMatchObject({ permission: null, permissionResult: 'withdrawn' })
  await new Promise((resolve) => setTimeout(resolve, 20))
  expect(cancelled.turns).toHaveLength(1)
  await expect(
    cancelled.window.request('permissions.respond', {
      sessionId: cancelled.sessionId,
      requestId: cancelled.requestId,
      answers: [{ question: 0, choices: [1] }],
    }),
  ).rejects.toThrow()
})

const REVIEWED_WORKFLOW = `format: 1
name: Reviewed step
steps:
  - id: work
    name: Work
    you_review: true
    prompt: Do the work.
    outcomes:
      - name: Done
        end: done
`

/** Starts a Codex workflow task whose first round reports and awaits user review (ready to send back into round 2). */
async function reviewedWorkflowStep() {
  const server = new FakeAppServer()
  const turns: { threadId: string; turnId: string; text: string }[] = []
  server.on('turn/start', (params, self) => {
    const turnId = self.nextTurnId()
    const input = params.input as { text?: string }[]
    const text = input[0]?.text ?? ''
    if (text.includes('Do the work.') || turns.some((t) => t.threadId === params.threadId)) {
      turns.push({ threadId: params.threadId as string, turnId, text })
    }
    return { turn: turn(turnId) }
  })
  const host = await startTestHost({ fakeAppServer: server })
  hosts.push(host)
  const window = host.connect()
  const entry = await window.request('workflows.add', {
    kind: 'file',
    name: 'reviewed-step.yaml',
    text: REVIEWED_WORKFLOW,
  })
  await window.request('workflows.approve', { workflowId: entry.id, hash: entry.hash })
  const task = await window.request('tasks.start', {
    projectPath: host.project,
    workflowId: entry.id,
    text: 'Ship the fix',
    pace: 'balanced',
    agentId: 'codex',
    options: {},
  })
  await vi.waitFor(() => expect(turns).toHaveLength(1))
  const view = await window.request('tasks.get', { taskId: task.id })
  const round1 = view.rounds[0]!
  const sessionId = round1.sessionId!
  await window.open(sessionId)

  // Step reports round 1 while keeping turn 1 open (e.g. before ending or calling clock.sleep).
  const reported = await host.host.tasks.report(sessionId, {
    outcome: 'Done',
    note: 'First pass complete.',
    artifactId: null,
  })
  expect(reported.accepted).toBe(true)
  expect(reported.next).toEqual({ kind: 'review' })
  return { server, host, window, taskId: task.id, round1Id: round1.id, sessionId, turns }
}

it('wakes a reused workflow step session blocked in native sleep instead of deadlocking in queue', async () => {
  const native = await reviewedWorkflowStep()
  native.server.notify('item/started', {
    threadId: native.turns[0]!.threadId,
    turnId: native.turns[0]!.turnId,
    item: { type: 'sleep', id: 'sleep-1', durationMs: 300_000 },
  })
  await new Promise((resolve) => setTimeout(resolve, 20))

  await native.window.request('tasks.review', {
    taskId: native.taskId,
    roundId: native.round1Id,
    approve: false,
    note: 'Please address the edge case.',
  })

  await vi.waitFor(() => expect(native.server.sent('turn/steer')).toHaveLength(1))
  const nativeSteered = (native.server.sent('turn/steer')[0]!.input as { text?: string }[])[0]?.text
  expect(nativeSteered).toContain('starts again (round 2)')
  expect(nativeSteered).toContain('Please address the edge case.')
  await vi.waitFor(() =>
    expect(native.window.thread(native.sessionId).session.queue).toHaveLength(0),
  )

  const nativeView = await native.window.request('tasks.get', { taskId: native.taskId })
  expect(nativeView.rounds[1]).toMatchObject({
    n: 2,
    state: 'working',
    sessionId: native.sessionId,
  })
  expect(nativeView.steps[0]!.state).toBe('running')

  const nativeR2 = await native.host.host.tasks.report(native.sessionId, {
    outcome: 'Done',
    note: 'Edge case fixed.',
    artifactId: null,
  })
  expect(nativeR2.accepted).toBe(true)
})

it('wakes a reused workflow step session blocked in MCP clock.sleep instead of deadlocking in queue', async () => {
  const mcp = await reviewedWorkflowStep()
  mcp.server.notify('item/started', {
    threadId: mcp.turns[0]!.threadId,
    turnId: mcp.turns[0]!.turnId,
    item: {
      type: 'mcpToolCall',
      id: 'mcp-clock-sleep',
      server: 'clock',
      tool: 'sleep',
      status: 'inProgress',
      arguments: { durationMs: 300_000 },
      result: null,
      error: null,
    },
  })
  await mcp.window.untilEntry(
    mcp.sessionId,
    (e) => e.kind === 'tool' && e.status === 'in_progress' && /clock.*sleep/i.test(e.title),
  )

  await mcp.window.request('tasks.review', {
    taskId: mcp.taskId,
    roundId: mcp.round1Id,
    approve: false,
    note: 'Add a regression test.',
  })

  await vi.waitFor(() => expect(mcp.server.sent('turn/steer')).toHaveLength(1))
  const mcpSteered = (mcp.server.sent('turn/steer')[0]!.input as { text?: string }[])[0]?.text
  expect(mcpSteered).toContain('starts again (round 2)')
  await vi.waitFor(() => expect(mcp.window.thread(mcp.sessionId).session.queue).toHaveLength(0))
  const mcpView = await mcp.window.request('tasks.get', { taskId: mcp.taskId })
  expect(mcpView.rounds[1]).toMatchObject({ n: 2, state: 'working', sessionId: mcp.sessionId })
})

it('delivers directly without steering when reusing an idle step session', async () => {
  const idle = await reviewedWorkflowStep()
  idle.server.notify('turn/completed', {
    threadId: idle.turns[0]!.threadId,
    turn: turn(idle.turns[0]!.turnId, 'completed'),
  })
  await idle.window.untilStatus(idle.sessionId, 'ready')

  await idle.window.request('tasks.review', {
    taskId: idle.taskId,
    roundId: idle.round1Id,
    approve: false,
    note: 'Update docs too.',
  })

  await vi.waitFor(() => expect(idle.turns).toHaveLength(2))
  expect(idle.turns[1]!.text).toContain('starts again (round 2)')
  expect(idle.server.sent('turn/steer')).toHaveLength(0)
  const view = await idle.window.request('tasks.get', { taskId: idle.taskId })
  expect(view.rounds[1]).toMatchObject({ n: 2, state: 'working', sessionId: idle.sessionId })
})

it('queues without interrupting real non-sleep work, keeps round queued, and delivers cleanly on turn end', async () => {
  const busy = await reviewedWorkflowStep()
  busy.server.notify('item/started', {
    threadId: busy.turns[0]!.threadId,
    turnId: busy.turns[0]!.turnId,
    item: {
      type: 'commandExecution',
      id: 'cmd-1',
      command: 'pnpm test',
      cwd: busy.host.project,
      status: 'inProgress',
      commandActions: [{ type: 'unknown', command: 'pnpm test' }],
      aggregatedOutput: null,
      exitCode: null,
    },
  })
  await busy.window.untilEntry(
    busy.sessionId,
    (e) => e.kind === 'tool' && e.status === 'in_progress' && e.title === 'pnpm test',
  )

  await busy.window.request('tasks.review', {
    taskId: busy.taskId,
    roundId: busy.round1Id,
    approve: false,
    note: 'Refactor helper.',
  })

  await vi.waitFor(() => expect(busy.window.thread(busy.sessionId).session.queue).toHaveLength(1))
  expect(busy.server.sent('turn/steer')).toHaveLength(0)
  expect(busy.server.sent('turn/interrupt')).toHaveLength(0)

  const queuedView = await busy.window.request('tasks.get', { taskId: busy.taskId })
  expect(queuedView.rounds[1]).toMatchObject({
    n: 2,
    state: 'queued',
    startedAt: null,
    sessionId: busy.sessionId,
  })
  expect(queuedView.steps[0]!.state).toBe('waiting')

  // Completing the prior turn drains round 2 cleanly with no spurious report reminder.
  busy.server.notify('item/completed', {
    threadId: busy.turns[0]!.threadId,
    turnId: busy.turns[0]!.turnId,
    item: {
      type: 'commandExecution',
      id: 'cmd-1',
      command: 'pnpm test',
      cwd: busy.host.project,
      status: 'completed',
      commandActions: [{ type: 'unknown', command: 'pnpm test' }],
      aggregatedOutput: 'ok',
      exitCode: 0,
    },
  })
  busy.server.notify('turn/completed', {
    threadId: busy.turns[0]!.threadId,
    turn: turn(busy.turns[0]!.turnId, 'completed'),
  })

  await vi.waitFor(() => expect(busy.turns).toHaveLength(2))
  expect(busy.turns[1]!.text).toContain('starts again (round 2)')
  await vi.waitFor(() => expect(busy.window.thread(busy.sessionId).session.queue).toHaveLength(0))
  await vi.waitFor(async () =>
    expect(
      (await busy.window.request('tasks.get', { taskId: busy.taskId })).rounds[1],
    ).toMatchObject({ n: 2, state: 'working' }),
  )
})

it('wakes a queued reused round when non-sleep work finishes and the turn enters clock.sleep', async () => {
  const delayed = await reviewedWorkflowStep()
  delayed.server.notify('item/started', {
    threadId: delayed.turns[0]!.threadId,
    turnId: delayed.turns[0]!.turnId,
    item: {
      type: 'commandExecution',
      id: 'cmd-2',
      command: 'pnpm build',
      cwd: delayed.host.project,
      status: 'inProgress',
      commandActions: [{ type: 'unknown', command: 'pnpm build' }],
      aggregatedOutput: null,
      exitCode: null,
    },
  })
  await delayed.window.untilEntry(
    delayed.sessionId,
    (e) => e.kind === 'tool' && e.status === 'in_progress' && e.title === 'pnpm build',
  )

  await delayed.window.request('tasks.review', {
    taskId: delayed.taskId,
    roundId: delayed.round1Id,
    approve: false,
    note: 'Polish error message.',
  })
  await vi.waitFor(() =>
    expect(delayed.window.thread(delayed.sessionId).session.queue).toHaveLength(1),
  )
  expect(delayed.server.sent('turn/steer')).toHaveLength(0)

  // Non-sleep tool completes, then the agent enters sleep instead of ending the turn.
  delayed.server.notify('item/completed', {
    threadId: delayed.turns[0]!.threadId,
    turnId: delayed.turns[0]!.turnId,
    item: {
      type: 'commandExecution',
      id: 'cmd-2',
      command: 'pnpm build',
      cwd: delayed.host.project,
      status: 'completed',
      commandActions: [{ type: 'unknown', command: 'pnpm build' }],
      aggregatedOutput: 'built',
      exitCode: 0,
    },
  })
  delayed.server.notify('item/started', {
    threadId: delayed.turns[0]!.threadId,
    turnId: delayed.turns[0]!.turnId,
    item: { type: 'sleep', id: 'sleep-later', durationMs: 300_000 },
  })

  await vi.waitFor(() => expect(delayed.server.sent('turn/steer')).toHaveLength(1))
  await vi.waitFor(() =>
    expect(delayed.window.thread(delayed.sessionId).session.queue).toHaveLength(0),
  )
  await vi.waitFor(async () =>
    expect(
      (await delayed.window.request('tasks.get', { taskId: delayed.taskId })).rounds[1],
    ).toMatchObject({ n: 2, state: 'working' }),
  )
})

it('does not bypass an open blocking permission/question card even when sleep is active, then wakes once answered', async () => {
  const gated = await reviewedWorkflowStep()
  gated.server.notify('item/started', {
    threadId: gated.turns[0]!.threadId,
    turnId: gated.turns[0]!.turnId,
    item: { type: 'sleep', id: 'sleep-gated', durationMs: 300_000 },
  })
  const asked = gated.server.request('item/tool/requestUserInput', {
    threadId: gated.turns[0]!.threadId,
    turnId: gated.turns[0]!.turnId,
    itemId: 'ask-gated',
    questions: [
      {
        id: 'q',
        header: 'Confirm',
        question: 'Proceed?',
        isOther: false,
        isSecret: false,
        options: [
          { label: 'Yes', description: '' },
          { label: 'No', description: '' },
        ],
      },
    ],
  })
  await gated.window.untilStatus(gated.sessionId, 'awaiting_permission')

  await gated.window.request('tasks.review', {
    taskId: gated.taskId,
    roundId: gated.round1Id,
    approve: false,
    note: 'Retry step.',
  })

  await vi.waitFor(() => expect(gated.window.thread(gated.sessionId).session.queue).toHaveLength(1))
  expect(gated.server.sent('turn/steer')).toHaveLength(0)
  const queuedView = await gated.window.request('tasks.get', { taskId: gated.taskId })
  expect(queuedView.rounds[1]).toMatchObject({ n: 2, state: 'queued', startedAt: null })
  expect(queuedView.steps[0]!.state).toBe('waiting')

  // Answering the blocking card returns the session to running (still in sleep), which then wakes round 2.
  const ask = gated.window.entries(gated.sessionId).find((e) => e.kind === 'tool' && e.permission)
  const requestId = ask?.kind === 'tool' ? ask.permission!.requestId : ''
  await gated.window.request('permissions.respond', {
    sessionId: gated.sessionId,
    requestId,
    answers: [{ question: 0, choices: [0] }],
  })
  await expect(asked.answer).resolves.toEqual({ answers: { q: { answers: ['Yes'] } } })

  await vi.waitFor(() => expect(gated.server.sent('turn/steer')).toHaveLength(1))
  await vi.waitFor(() => expect(gated.window.thread(gated.sessionId).session.queue).toHaveLength(0))
  await vi.waitFor(async () =>
    expect(
      (await gated.window.request('tasks.get', { taskId: gated.taskId })).rounds[1],
    ).toMatchObject({ n: 2, state: 'working' }),
  )
})

const PARALLEL_STEPS_WORKFLOW = `format: 1
name: Parallel steps
steps:
  - id: split
    name: Split
    prompt: Split the work.
    outcomes:
      - name: Done
        to: [front, back]
  - id: front
    name: Front
    prompt: Implement front.
    outcomes:
      - name: Done
        to: join
  - id: back
    name: Back
    prompt: Implement back.
    outcomes:
      - name: Done
        to: join
  - id: join
    name: Join
    prompt: Integrate both.
    outcomes:
      - name: Done
        end: done
`

it('recovers parallel workflow steps stuck on no_report when resumed via user messages in-session', async () => {
  const server = new FakeAppServer()
  const turns: { threadId: string; turnId: string; text: string }[] = []
  server.on('turn/start', (params, self) => {
    const turnId = self.nextTurnId()
    const input = params.input as { text?: string }[]
    turns.push({ threadId: params.threadId as string, turnId, text: input[0]?.text ?? '' })
    return { turn: turn(turnId) }
  })
  const host = await startTestHost({ fakeAppServer: server })
  hosts.push(host)
  const window = host.connect()
  const entry = await window.request('workflows.add', {
    kind: 'file',
    name: 'parallel-steps.yaml',
    text: PARALLEL_STEPS_WORKFLOW,
  })
  await window.request('workflows.approve', { workflowId: entry.id, hash: entry.hash })

  const pin = { agentId: 'codex' as const, model: null, effort: null }
  const task = await window.request('tasks.start', {
    projectPath: host.project,
    workflowId: entry.id,
    text: 'Build both halves',
    pace: 'balanced',
    agentId: 'codex',
    options: {},
    pins: { front: pin, back: pin, join: pin },
  })
  await vi.waitFor(() => expect(turns.some((t) => t.text.includes('Split the work.'))).toBe(true))
  const splitSession = (await window.request('tasks.get', { taskId: task.id })).rounds[0]!
    .sessionId!

  const splitReport = await host.host.tasks.report(splitSession, {
    outcome: 'Done',
    note: 'Split ready.',
    artifactId: null,
  })
  expect(splitReport.accepted).toBe(true)

  // Both parallel steps start.
  await vi.waitFor(() => {
    expect(turns.some((t) => t.text.includes('Implement front.'))).toBe(true)
    expect(turns.some((t) => t.text.includes('Implement back.'))).toBe(true)
  })
  const started = await window.request('tasks.get', { taskId: task.id })
  const frontSession = started.rounds.find((r) => r.stepId === 'front')!.sessionId!
  const backSession = started.rounds.find((r) => r.stepId === 'back')!.sessionId!
  const frontTurn1 = turns.find((t) => t.text.includes('Implement front.'))!
  const backTurn1 = turns.find((t) => t.text.includes('Implement back.'))!

  // Complete initial turn + reminder turn on both parallel steps without calling report_step -> stuck(no_report).
  server.notify('turn/completed', {
    threadId: frontTurn1.threadId,
    turn: turn(frontTurn1.turnId, 'completed'),
  })
  server.notify('turn/completed', {
    threadId: backTurn1.threadId,
    turn: turn(backTurn1.turnId, 'completed'),
  })
  await vi.waitFor(() => {
    expect(turns.filter((t) => t.threadId === frontTurn1.threadId)).toHaveLength(2)
    expect(turns.filter((t) => t.threadId === backTurn1.threadId)).toHaveLength(2)
  })
  const frontTurn2 = turns.filter((t) => t.threadId === frontTurn1.threadId)[1]!
  const backTurn2 = turns.filter((t) => t.threadId === backTurn1.threadId)[1]!
  server.notify('turn/completed', {
    threadId: frontTurn2.threadId,
    turn: turn(frontTurn2.turnId, 'completed'),
  })
  server.notify('turn/completed', {
    threadId: backTurn2.threadId,
    turn: turn(backTurn2.turnId, 'completed'),
  })
  await vi.waitFor(async () => {
    const view = await window.request('tasks.get', { taskId: task.id })
    expect(view.rounds.find((r) => r.stepId === 'front')).toMatchObject({
      state: 'stuck',
      stuck: { reason: 'no_report' },
    })
    expect(view.rounds.find((r) => r.stepId === 'back')).toMatchObject({
      state: 'stuck',
      stuck: { reason: 'no_report' },
    })
  })

  // User opens both stuck step sessions and sends follow-up messages directly without clicking Retry.
  await window.request('sessions.queue', {
    sessionId: frontSession,
    content: [{ type: 'text', text: 'Continue and submit report_step.' }],
  })
  await window.request('sessions.queue', {
    sessionId: backSession,
    content: [{ type: 'text', text: 'Continue and submit report_step.' }],
  })
  await vi.waitFor(() => {
    expect(turns.filter((t) => t.threadId === frontTurn1.threadId)).toHaveLength(3)
    expect(turns.filter((t) => t.threadId === backTurn1.threadId)).toHaveLength(3)
  })
  await vi.waitFor(async () => {
    const view = await window.request('tasks.get', { taskId: task.id })
    expect(view.rounds.find((r) => r.stepId === 'front')).toMatchObject({
      state: 'working',
      stuck: null,
    })
    expect(view.rounds.find((r) => r.stepId === 'back')).toMatchObject({
      state: 'working',
      stuck: null,
    })
  })

  // Both parallel steps submit report_step and advance cleanly to the join step.
  const frontReport = await host.host.tasks.report(frontSession, {
    outcome: 'Done',
    note: 'Front complete.',
    artifactId: null,
  })
  expect(frontReport).toMatchObject({ accepted: true, next: { kind: 'wait', steps: ['join'] } })

  const backReport = await host.host.tasks.report(backSession, {
    outcome: 'Done',
    note: 'Back complete.',
    artifactId: null,
  })
  expect(backReport).toMatchObject({ accepted: true, next: { kind: 'start', steps: ['join'] } })

  await vi.waitFor(() => expect(turns.some((t) => t.text.includes('Integrate both.'))).toBe(true))
  const advanced = await window.request('tasks.get', { taskId: task.id })
  expect(advanced.rounds.find((r) => r.stepId === 'front')).toMatchObject({
    state: 'done',
    outcome: 'Done',
    stuck: null,
  })
  expect(advanced.rounds.find((r) => r.stepId === 'back')).toMatchObject({
    state: 'done',
    outcome: 'Done',
    stuck: null,
  })
  expect(advanced.rounds.find((r) => r.stepId === 'join')).toMatchObject({ state: 'working' })
})

it('Codex 工作流步骤会话在首次启动及释放重连（thread/resume）后均通过 MCP 暴露并接受 report_step (#4271)', async () => {
  const server = new FakeAppServer()
  const turns: { threadId: string; turnId: string; text: string }[] = []

  const kettuMcpOf = (params: Record<string, unknown> | undefined) => {
    const config = params?.config as
      | { mcp_servers?: { kettu?: { url?: string; http_headers?: Record<string, string> } } }
      | undefined
    const kettu = config?.mcp_servers?.kettu
    return kettu?.url && kettu.http_headers?.Authorization
      ? { url: kettu.url, auth: kettu.http_headers.Authorization }
      : null
  }

  server.on('turn/start', (params, self) => {
    const turnId = self.nextTurnId()
    const text = ((params.input as { text?: string }[] | undefined) ?? [])
      .map((item) => item.text ?? '')
      .join('\n')
    turns.push({ threadId: String(params.threadId), turnId, text })
    return { turn: turn(turnId) }
  })

  const host = await startTestHost({ fakeAppServer: server })
  hosts.push(host)
  const window = host.connect()
  const entry = await window.request('workflows.add', {
    kind: 'file',
    name: 'one-step.yaml',
    text: ONE_STEP_WORKFLOW,
  })
  await window.request('workflows.approve', { workflowId: entry.id, hash: entry.hash })
  const task = await window.request('tasks.start', {
    projectPath: host.project,
    workflowId: entry.id,
    text: 'Ship the Codex MCP check',
    pace: 'balanced',
    agentId: 'codex',
    options: {},
  })

  await vi.waitFor(() => expect(turns).toHaveLength(1))
  const firstView = await window.request('tasks.get', { taskId: task.id })
  const sessionId = firstView.rounds[0]!.sessionId!
  await window.open(sessionId)

  // 1. 首次启动后，通过真实 HTTP MCP 核验 tools/list 暴露 report_step 与 pick_step_agents。
  const startMcp = server
    .sent('thread/start')
    .map(kettuMcpOf)
    .findLast((item) => item !== null)
  expect(startMcp).toBeDefined()
  const listBefore = (await (
    await fetch(startMcp!.url, {
      method: 'POST',
      headers: {
        Authorization: startMcp!.auth,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    })
  ).json()) as { result: { tools: { name: string }[] } }
  expect(listBefore.result.tools.map((tool) => tool.name)).toContain('report_step')
  expect(listBefore.result.tools.map((tool) => tool.name)).toContain('pick_step_agents')

  // 2. 完成初始回合与提醒回合（不汇报）使步骤进入 stuck(no_report)，随后模拟会话释放并重连（thread/resume）。
  server.notify('turn/completed', {
    threadId: turns[0]!.threadId,
    turn: turn(turns[0]!.turnId, 'completed'),
  })
  await vi.waitFor(() => expect(turns).toHaveLength(2))
  server.notify('turn/completed', {
    threadId: turns[1]!.threadId,
    turn: turn(turns[1]!.turnId, 'completed'),
  })
  await vi.waitFor(async () => {
    const view = await window.request('tasks.get', { taskId: task.id })
    expect(view.rounds[0]?.state).toBe('stuck')
  })

  // 通过账号变更释放空闲步骤会话，确认旧 token 失效后用户追发消息触发 thread/resume 分配新 token。
  await (
    host.host.sessions as unknown as { accountChanged(agentId: string): Promise<void> }
  ).accountChanged('codex')
  await vi.waitFor(() => expect(server.sent('thread/unsubscribe').length).toBeGreaterThanOrEqual(1))

  void window.request('sessions.prompt', {
    sessionId,
    content: [{ type: 'text', text: 'Continue and call report_step.' }],
  })
  await vi.waitFor(() =>
    expect(turns.some((t) => t.text.includes('Continue and call report_step.'))).toBe(true),
  )

  const resumeMcp = server
    .sent('thread/resume')
    .map(kettuMcpOf)
    .findLast((item) => item !== null)
  expect(resumeMcp).toBeDefined()
  expect(resumeMcp!.auth).not.toBe(startMcp!.auth)

  const listAfter = (await (
    await fetch(resumeMcp!.url, {
      method: 'POST',
      headers: {
        Authorization: resumeMcp!.auth,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
    })
  ).json()) as { result: { tools: { name: string }[] } }
  expect(listAfter.result.tools.map((tool) => tool.name)).toContain('report_step')
  expect(listAfter.result.tools.map((tool) => tool.name)).toContain('pick_step_agents')

  // 3. 通过重连后的新 token 调用 report_step，确认工作流正常验收并结束。
  const reportRes = (await (
    await fetch(resumeMcp!.url, {
      method: 'POST',
      headers: {
        Authorization: resumeMcp!.auth,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: {
          name: 'report_step',
          arguments: { outcome: 'Done', note: 'Verified after resume' },
        },
      }),
    })
  ).json()) as { result: { isError?: boolean; structuredContent?: { accepted?: boolean } } }
  expect(reportRes.result.isError).toBeUndefined()
  expect(reportRes.result.structuredContent?.accepted).toBe(true)

  const finalView = await window.request('tasks.get', { taskId: task.id })
  expect(finalView.status).toBe('done')
  expect(finalView.rounds[0]).toMatchObject({ state: 'done', outcome: 'Done' })
})

it('手动 sessions.cancel 停止工作流步骤会话后直接收敛为 stuck，且 tasks.pin 切换模型不再报 conflict (#4408)', async () => {
  const server = new FakeAppServer()
  const turns: { threadId: string; turnId: string; text: string }[] = []
  server.on('turn/start', (params, self) => {
    const turnId = self.nextTurnId()
    const input = params.input as { text?: string }[]
    turns.push({ threadId: params.threadId as string, turnId, text: input[0]?.text ?? '' })
    return { turn: turn(turnId) }
  })
  server.on('turn/interrupt', (params, self) => {
    const { threadId, turnId } = params as { threadId: string; turnId: string }
    self.notify('turn/completed', { threadId, turn: turn(turnId, 'interrupted') })
    return {}
  })

  const host = await startTestHost({ fakeAppServer: server })
  hosts.push(host)
  const window = host.connect()
  const entry = await window.request('workflows.add', {
    kind: 'file',
    name: 'manual-cancel-pin.yaml',
    text: `format: 1
name: Manual cancel then pin
steps:
  - id: review
    name: Review
    prompt: Review the code carefully.
    outcomes:
      - name: Done
        end: done
`,
  })
  await window.request('workflows.approve', { workflowId: entry.id, hash: entry.hash })

  const task = await window.request('tasks.start', {
    projectPath: host.project,
    workflowId: entry.id,
    text: 'Check manual cancel and model switch',
    pace: 'balanced',
    agentId: 'codex',
    options: {},
  })

  await vi.waitFor(() =>
    expect(turns.some((t) => t.text.includes('Review the code carefully.'))).toBe(true),
  )
  const startedView = await window.request('tasks.get', { taskId: task.id })
  const firstSessionId = startedView.rounds[0]!.sessionId!
  const firstThreadId = turns.find((t) => t.text.includes('Review the code carefully.'))!.threadId

  // 运行中的普通步骤调用 tasks.pin 必须仍返回 conflict。
  await expect(
    window.request('tasks.pin', {
      taskId: task.id,
      stepId: 'review',
      pick: { agentId: 'codex', model: 'gpt-5.6-luna', effort: 'low' },
    }),
  ).rejects.toThrow(/cannot be pinned|不能固定|conflict/)

  // 1. 用户通过 sessions.cancel 手动停止该步骤会话。
  await window.request('sessions.cancel', { sessionId: firstSessionId })

  // 2. 引擎应直接收敛为 stuck(no_report)，且绝不自动向旧线程发送 reminder 重启会话。
  await vi.waitFor(async () => {
    const view = await window.request('tasks.get', { taskId: task.id })
    expect(view.rounds[0]).toMatchObject({
      state: 'stuck',
      stuck: { reason: 'no_report' },
    })
  })
  expect(turns.filter((t) => t.threadId === firstThreadId)).toHaveLength(1)

  // 3. 随后通过 tasks.pin 切换为新模型：应顺畅接管，旧轮次 stopped，仅启动一次替代轮次。
  const pinnedView = await window.request('tasks.pin', {
    taskId: task.id,
    stepId: 'review',
    pick: { agentId: 'codex', model: 'gpt-5.6-luna', effort: 'low' },
  })
  expect(pinnedView.pins.review).toEqual({
    agentId: 'codex',
    model: 'gpt-5.6-luna',
    effort: 'low',
  })

  await vi.waitFor(async () => {
    const view = await window.request('tasks.get', { taskId: task.id })
    expect(view.rounds).toHaveLength(2)
    expect(view.rounds[0]).toMatchObject({ state: 'stopped', stuck: null })
    expect(view.rounds[1]).toMatchObject({
      n: 2,
      state: 'working',
      by: { agentId: 'codex', model: 'gpt-5.6-luna', effort: 'low' },
      pickedBy: { kind: 'task_pin' },
    })
  })
  const afterPin = await window.request('tasks.get', { taskId: task.id })
  expect(afterPin.rounds[1]!.sessionId).not.toBe(firstSessionId)
  await vi.waitFor(() =>
    expect(turns.filter((t) => t.text.includes('Review the code carefully.'))).toHaveLength(2),
  )
})
