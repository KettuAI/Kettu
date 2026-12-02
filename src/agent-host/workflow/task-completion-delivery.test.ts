import { afterEach, expect, it, vi } from 'vitest'
import { FakeAppServer, turn } from '../testing/fake-app-server'
import { startTestHost, type TestHost } from '../testing/harness'

const hosts: TestHost[] = []

afterEach(async () => {
  for (const host of hosts.splice(0)) await host.stop()
})

const TWO_STEP_WORKFLOW = `format: 1
name: Two Step Closure
steps:
  - id: plan
    name: Plan
    prompt: Analyze the problem.
    hand_in: note
    outcomes:
      - name: Next
        to: [finish]
  - id: finish
    name: Finish
    prompt: Produce the final answer.
    hand_in: note
    outcomes:
      - name: Done
        end: done
`

it('reports the final workflow step reply back to the originating main session and wakes it', async () => {
  const server = new FakeAppServer()
  const turns: { threadId: string; turnId: string; text: string }[] = []
  server.on('turn/start', (params, self) => {
    const turnId = self.nextTurnId()
    const input = params.input as { text?: string }[]
    const text = input[0]?.text ?? ''
    turns.push({ threadId: params.threadId as string, turnId, text })
    return { turn: turn(turnId) }
  })

  const host = await startTestHost({ fakeAppServer: server })
  hosts.push(host)
  const window = host.connect()

  // Create and open the originating main session.
  const origin = await window.request('sessions.create', {
    agentId: 'codex',
    projectPath: host.project,
  })
  await window.open(origin.id)
  await window.untilStatus(origin.id, 'ready')

  const entry = await window.request('workflows.add', {
    kind: 'file',
    name: 'two-step-closure.yaml',
    text: TWO_STEP_WORKFLOW,
  })
  await window.request('workflows.approve', { workflowId: entry.id, hash: entry.hash })

  // Start the workflow linked to the originating session (supply title to skip titling turn).
  const task = await window.request('tasks.start', {
    projectPath: host.project,
    workflowId: entry.id,
    title: 'Check remote workflow closure',
    text: 'Check remote workflow closure',
    pace: 'balanced',
    agentId: 'codex',
    options: {},
    from: { sessionId: origin.id },
  })

  // Step 1 starts and completes.
  await vi.waitFor(() =>
    expect(turns.some((item) => item.text.includes('Analyze the problem.'))).toBe(true),
  )
  const step1View = await window.request('tasks.get', { taskId: task.id })
  const step1SessionId = step1View.rounds[0]!.sessionId!
  const step1Turn = turns.find((item) => item.text.includes('Analyze the problem.'))!
  const step1Report = await host.host.tasks.report(step1SessionId, {
    outcome: 'Next',
    note: 'Plan ready.',
    artifactId: null,
  })
  expect(step1Report.accepted).toBe(true)
  await host.host.tasks.pick(step1SessionId, [
    { step: 'finish', agent: 'codex', model: null, effort: null, reason: 'Continue with Codex' },
  ])
  server.notify('turn/completed', {
    threadId: step1Turn.threadId,
    turn: turn(step1Turn.turnId, 'completed'),
  })

  // Step 2 starts, calls report_step while still finishing its turn, then writes its final reply.
  await vi.waitFor(() =>
    expect(turns.some((item) => item.text.includes('Produce the final answer.'))).toBe(true),
  )
  const step2View = await window.request('tasks.get', { taskId: task.id })
  const step2SessionId = step2View.rounds[1]!.sessionId!
  const step2Turn = turns.find((item) => item.text.includes('Produce the final answer.'))!

  const step2Report = await host.host.tasks.report(step2SessionId, {
    outcome: 'Done',
    note: 'Final audit complete with zero errors.',
    artifactId: null,
  })
  expect(step2Report.accepted).toBe(true)

  // Emit the final assistant reply right after report_step and end step 2's turn.
  server.notify('item/completed', {
    threadId: step2Turn.threadId,
    turnId: step2Turn.turnId,
    item: {
      type: 'agentMessage',
      id: 'final-msg-1',
      text: 'Root cause confirmed: workflow results were never reported back to the main session.',
      phase: 'final_answer',
    },
  })
  server.notify('turn/completed', {
    threadId: step2Turn.threadId,
    turn: turn(step2Turn.turnId, 'completed'),
  })

  // The originating main session gets both the task_delivery card and an automatic report turn.
  await window.untilEntry(
    origin.id,
    (item) => item.kind === 'task_delivery' && item.taskId === task.id,
  )
  await vi.waitFor(() =>
    expect(
      turns.some((item) =>
        item.text.includes('Root cause confirmed: workflow results were never reported back'),
      ),
    ).toBe(true),
  )

  const wakeupTurn = turns.find((item) =>
    item.text.includes('Root cause confirmed: workflow results were never reported back'),
  )!
  expect(wakeupTurn.text).toContain('Workflow "Two Step Closure"')
  expect(wakeupTurn.text).toContain('Final audit complete with zero errors.')

  const reportEntry = window
    .entries(origin.id)
    .find((item) => item.kind === 'user' && item.from?.ended !== undefined)
  expect(reportEntry).toMatchObject({
    kind: 'user',
    from: {
      sessionId: step2SessionId,
      ended: { stopReason: 'end_turn' },
    },
  })

  // Finish the main session's wake-up turn cleanly.
  server.notify('item/completed', {
    threadId: wakeupTurn.threadId,
    turnId: wakeupTurn.turnId,
    item: {
      type: 'agentMessage',
      id: 'origin-closure-1',
      text: 'Workflow finished: root cause confirmed and audited.',
      phase: 'final_answer',
    },
  })
  server.notify('turn/completed', {
    threadId: wakeupTurn.threadId,
    turn: turn(wakeupTurn.turnId, 'completed'),
  })
  await window.untilStatus(origin.id, 'ready')
}, 20_000)

it('does not wake the originating main session when a workflow task is cancelled', async () => {
  const server = new FakeAppServer()
  const turns: { threadId: string; turnId: string; text: string }[] = []
  server.on('turn/start', (params, self) => {
    const turnId = self.nextTurnId()
    const input = params.input as { text?: string }[]
    const text = input[0]?.text ?? ''
    turns.push({ threadId: params.threadId as string, turnId, text })
    return { turn: turn(turnId) }
  })

  const host = await startTestHost({ fakeAppServer: server })
  hosts.push(host)
  const window = host.connect()

  const origin = await window.request('sessions.create', {
    agentId: 'codex',
    projectPath: host.project,
  })
  await window.open(origin.id)
  await window.untilStatus(origin.id, 'ready')

  const entry = await window.request('workflows.add', {
    kind: 'file',
    name: 'two-step-cancel.yaml',
    text: TWO_STEP_WORKFLOW,
  })
  await window.request('workflows.approve', { workflowId: entry.id, hash: entry.hash })

  const task = await window.request('tasks.start', {
    projectPath: host.project,
    workflowId: entry.id,
    title: 'Cancel this workflow',
    text: 'Cancel this workflow',
    pace: 'balanced',
    agentId: 'codex',
    options: {},
    from: { sessionId: origin.id },
  })

  await vi.waitFor(() =>
    expect(turns.some((item) => item.text.includes('Analyze the problem.'))).toBe(true),
  )
  const turnsBeforeCancel = turns.length
  await window.request('tasks.cancel', { taskId: task.id })

  await window.untilEntry(
    origin.id,
    (item) =>
      item.kind === 'task_delivery' && item.taskId === task.id && item.status === 'cancelled',
  )
  await new Promise((resolve) => setTimeout(resolve, 120))
  expect(turns.length).toBe(turnsBeforeCancel)
  expect(window.entries(origin.id).some((item) => item.kind === 'user' && item.from?.ended)).toBe(
    false,
  )
}, 20_000)
