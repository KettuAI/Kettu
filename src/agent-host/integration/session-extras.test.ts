// Consolidated session lifecycle, origin rebuild, subagent plan linking, and turn undo integration tests.

import { afterEach, describe, expect, it, vi } from 'vitest'
import type { SessionSummary } from '@shared/agent-host'
import { startTestHost, type TestHost, type TestPort } from '../testing/harness'
import { rm, readFile, writeFile } from 'node:fs/promises'
import type { ThreadEntry, PlanEntry, ToolEntry } from '@shared/thread'
import { tempFolder } from '../testing/temp'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { ThreadItem } from '../codex/protocol'
import { wrapSubagentNotification } from '../codex/subagent-notification'
import { FakeAppServer, turn } from '../testing/fake-app-server'
import { originOf } from '../threads/origins'

vi.setConfig({ testTimeout: 60_000 })

describe('still-running', () => {
  const hosts: TestHost[] = []

  afterEach(async () => {
    for (const host of hosts.splice(0)) await host.stop()
  })

  async function readySession() {
    const host = await startTestHost()
    hosts.push(host)
    const window = host.connect()
    const { id } = await window.request('sessions.create', {
      agentId: 'fake-agent',
      projectPath: host.project,
    })
    await window.open(id)
    await window.untilStatus(id, 'ready')
    const prompt = (text: string) =>
      window.request('sessions.prompt', { sessionId: id, content: [{ type: 'text', text }] })
    return { window, id, prompt }
  }

  const ONE_SUBAGENT = { commands: 0, subagents: 1, reportsBack: false }

  it('says a subagent runs on during and after the turn, until it ends', async () => {
    const { window, id, prompt } = await readySession()
    await prompt('/subagent --then 1500')
    await window.until(() => window.entries(id).some((entry) => entry.kind === 'turn_end'))
    await window.untilStatus(id, 'ready')
    await window.until(() => window.summary(id)?.stillRunning != null)
    expect(window.summary(id)).toMatchObject({ status: 'ready', stillRunning: ONE_SUBAGENT })

    await window.until(() => window.summary(id)?.stillRunning === null)
    expect(window.summary(id)?.status).toBe('ready')
  })

  it('keeps reporting running background work while the next turn runs and after it ends', async () => {
    const { window, id, prompt } = await readySession()
    await prompt('/subagent --then 20000')
    await window.until(() => window.entries(id).some((entry) => entry.kind === 'turn_end'))
    await window.untilStatus(id, 'ready')
    await window.until(() => window.summary(id)?.stillRunning != null)

    const before = window.events.length
    await prompt('/basic-turn')
    await window.until(() =>
      window.events
        .slice(before)
        .some((event) => event.type === 'session.summary' && event.summary.status === 'running'),
    )
    const during = window.events
      .slice(before)
      .flatMap((event): SessionSummary[] =>
        event.type === 'session.summary' && event.summary.id === id ? [event.summary] : [],
      )
      .filter((summary) => summary.status === 'running')
    expect(during.length).toBeGreaterThan(0)
    expect(during.every((summary) => summary.stillRunning?.subagents === 1)).toBe(true)
    expect(during.every((summary) => summary.stillRunning?.reportsBack === false)).toBe(true)

    await window.untilStatus(id, 'ready')
    await window.until(() => window.summary(id)?.stillRunning != null)
    expect(window.summary(id)?.stillRunning).toEqual(ONE_SUBAGENT)
  })
})

describe('kettu-messages', () => {
  const hosts: TestHost[] = []
  let dir: string | null = null

  afterEach(async () => {
    for (const host of hosts.splice(0)) await host.stop()
    if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    dir = null
  })

  const STEP_PROMPT = 'You are the Build step of the Ship task.'

  const users = (entries: ThreadEntry[]) =>
    entries.flatMap((entry) =>
      entry.kind === 'user' && entry.content[0]?.type === 'text'
        ? [[entry.content[0].text, entry.kettu] as const]
        : [],
    )

  it("stores a step's prompt and Kettu's reminder as Kettu's, across a restart", async () => {
    dir = await tempFolder('kettu-messages-')
    const first = await startTestHost({ userDataPath: dir, sessionTimings: { checkpointMs: 10 } })
    hosts.push(first)
    const window = first.connect()
    const { id } = await first.host.sessions.createStep({
      agentId: 'fake-agent',
      projectPath: first.project,
      worktree: null,
      prepare: false,
      options: {},
      prompt: STEP_PROMPT,
      title: 'Build',
      task: { taskId: 'task-1', stepId: 'build', roundId: 'round-1' },
    })
    await window.open(id)
    await window.untilStatus(id, 'ready')
    await first.host.sessions.sendFromKettu(id, 'Your step is not reported yet.')
    await window.untilStatus(id, 'running')
    await window.untilStatus(id, 'ready')
    await window.request('sessions.prompt', {
      sessionId: id,
      content: [{ type: 'text', text: 'Use the staging branch.' }],
    })
    await window.untilStatus(id, 'running')
    await window.untilStatus(id, 'ready')
    const expected = [
      [STEP_PROMPT, true],
      ['Your step is not reported yet.', true],
      ['Use the staging branch.', undefined],
    ]
    expect(users(window.entries(id))).toEqual(expected)
    await first.stop()
    hosts.splice(0)

    const second = await startTestHost({ userDataPath: dir, sessionTimings: { checkpointMs: 10 } })
    hosts.push(second)
    const opened = await second.connect().open(id)
    expect(users(opened.entries)).toEqual(expected)
  })

  it("gives no failed message of Kettu's back to the composer", async () => {
    const host = await startTestHost()
    hosts.push(host)
    const window = host.connect()
    const { id } = await window.request('sessions.create', {
      agentId: 'fake-agent',
      projectPath: host.project,
    })
    await window.open(id)
    await window.untilStatus(id, 'ready')
    await host.host.sessions.sendFromKettu(id, '/error --silent')
    await window.untilEntry(id, (entry) => entry.kind === 'notice' && entry.cause === 'turn_failed')
    expect(await window.request('sessions.takeReturned', { sessionId: id })).toEqual([])
    expect(window.events.some((event) => event.type === 'session.returned')).toBe(false)
  })

  it("gives no failed message from another session back to the user's composer", async () => {
    const host = await startTestHost()
    hosts.push(host)
    const window = host.connect()
    const { id } = await window.request('sessions.create', {
      agentId: 'fake-agent',
      projectPath: host.project,
    })
    await window.open(id)
    await window.untilStatus(id, 'ready')
    const from = { sessionId: 'sender', title: 'Review' }
    await host.host.sessions.sendFromTool(id, '/error --silent', from, false)
    await window.untilEntry(id, (entry) => entry.kind === 'notice' && entry.cause === 'turn_failed')
    expect(await window.request('sessions.takeReturned', { sessionId: id })).toEqual([])
    expect(window.events.some((event) => event.type === 'session.returned')).toBe(false)
  })
})

describe('rebuilt-origins', () => {
  const hosts: TestHost[] = []
  let dir: string | null = null

  afterEach(async () => {
    for (const host of hosts.splice(0)) await host.stop()
    if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    dir = null
  })

  const DEVICE = { id: 'a'.repeat(32), name: 'Phone' }
  const OWN = 'Fix the login test'
  const REMINDER = 'Your step is not reported yet.'
  const OUTSIDE = 'Typed in a terminal'
  const PHONE = 'Check the result'
  const MESSAGE = 'Restart browser and check'
  const FROM = { sessionId: 'sender', title: 'Review' }

  const textOf = (entry: ThreadEntry): string | null =>
    entry.kind === 'user' && entry.content[0]?.type === 'text' ? entry.content[0].text : null

  const users = (entries: ThreadEntry[]) =>
    entries.flatMap((entry) => (entry.kind === 'user' ? [[textOf(entry), originOf(entry)]] : []))

  const said = (id: string, text: string): ThreadItem =>
    ({
      type: 'userMessage',
      id,
      content: [{ type: 'text', text, text_elements: [] }],
    }) as ThreadItem

  async function start(server: FakeAppServer): Promise<TestHost> {
    const host = await startTestHost({
      userDataPath: dir!,
      fakeAppServer: server,
      sessionTimings: { checkpointMs: 10 },
    })
    hosts.push(host)
    return host
  }

  it('gives a thread rebuilt from the agent history back who sent each message, and keeps it', async () => {
    dir = await tempFolder('kettu-rebuilt-')
    const server = new FakeAppServer()
    const started = new Map<string, { threadId: string; turnId: string }>()
    server.on('turn/start', (params, self) => {
      const turnId = self.nextTurnId()
      const text = (params.input as { text?: string }[])[0]?.text
      if (text) started.set(text, { threadId: params.threadId as string, turnId })
      return { turn: turn(turnId) }
    })
    const first = await start(server)
    const window = first.connect()
    const { id } = await window.request('sessions.create', {
      agentId: 'codex',
      projectPath: first.project,
    })
    await window.open(id)
    await window.untilStatus(id, 'ready')
    const phone: TestPort = first.connect(DEVICE)
    // Each message is one turn, ended before the next is sent.
    const send = async (text: string, go: () => Promise<unknown>, wireText = text) => {
      await go()
      await vi.waitFor(() => expect(started.has(wireText)).toBe(true))
      const { threadId, turnId } = started.get(wireText)!
      server.notify('turn/completed', { threadId, turn: turn(turnId, 'completed') })
      await window.until(
        () =>
          window.entries(id).some((entry) => textOf(entry) === text) &&
          window.summary(id)?.status === 'ready',
      )
    }
    const prompt = (port: TestPort, text: string) => () =>
      port.request('sessions.prompt', { sessionId: id, content: [{ type: 'text', text }] })
    await send(OWN, prompt(window, OWN))
    await send(REMINDER, () => first.host.sessions.sendFromKettu(id, REMINDER))
    await send(PHONE, prompt(phone, PHONE))
    await send(
      MESSAGE,
      () => first.host.sessions.sendFromTool(id, MESSAGE, FROM, false),
      wrapSubagentNotification(MESSAGE),
    )
    const threadId = started.get(OWN)!.threadId
    await first.stop()
    hosts.splice(0)

    // Nothing of the thread is stored any more, so it comes back from the agent's own history,
    // which also holds a message written outside Kettu.
    const raw = new DatabaseSync(path.join(dir, 'state', 'threads.db'))
    raw.exec('PRAGMA foreign_keys = ON')
    raw.prepare('DELETE FROM threads WHERE session_id = ?').run(id)
    raw.close()
    const history = new FakeAppServer()
    history.history.set(
      threadId,
      [said('i1', OWN), said('i2', REMINDER), said('i3', OUTSIDE), said('i4', PHONE)]
        .concat(said('i5', wrapSubagentNotification(MESSAGE)))
        .map((item, i) => ({ turnId: `turn-${i + 1}`, item })),
    )
    const second = await start(history)
    const reopened = second.connect()
    await reopened.open(id)
    const expected = [
      [OWN, null],
      [REMINDER, { kettu: true }],
      [OUTSIDE, null],
      [PHONE, { device: expect.objectContaining({ name: 'Phone' }) }],
      [MESSAGE, { from: FROM }],
    ]
    await vi.waitFor(() => expect(users(reopened.entries(id))).toEqual(expected))
    await second.stop()
    hosts.splice(0)

    // What the rebuild put back is stored with the thread.
    const third = await start(new FakeAppServer())
    const opened = await third.connect().open(id)
    expect(users(opened.entries)).toEqual(expected)
  })
})

describe('plan-subagents', () => {
  const hosts: TestHost[] = []

  afterEach(async () => {
    for (const host of hosts.splice(0)) await host.stop()
  })

  describe('plan step to child session linking in SessionManager', () => {
    it('links delegated child sessions to active plan steps and preserves them across plan updates', async () => {
      const host = await startTestHost()
      hosts.push(host)
      const window = host.connect()

      const { id: parentId } = await window.request('sessions.create', {
        agentId: 'fake-agent',
        projectPath: host.project,
      })
      await window.open(parentId)
      await window.untilStatus(parentId, 'ready')

      // Step 1 starts in progress.
      expect(
        host.host.sessions.planSet(parentId, [
          { content: '1. Investigate worktree cleanup', priority: 'medium', status: 'in_progress' },
          { content: '2. Implement parallel fixes', priority: 'medium', status: 'pending' },
          { content: '3. Verify in main session', priority: 'medium', status: 'pending' },
        ]),
      ).toBe(true)

      await window.untilEntry(parentId, (entry) => entry.kind === 'plan')

      // Delegating a child session while step 1 is in progress links it to step 1.
      const child1 = await window.request('sessions.delegate', {
        sessionId: parentId,
        agentId: 'fake-agent',
        title: 'Research sub-session',
        content: [{ type: 'text', text: 'Inspect worktree lifecycle.' }],
      })

      await window.until(() => {
        const plan = window
          .entries(parentId)
          .findLast((entry): entry is PlanEntry => entry.kind === 'plan')
        return plan?.items[0]?.sessionIds?.includes(child1.id) === true
      })

      // Advance plan to step 2 (in_progress): step 1 keeps child1's link.
      expect(
        host.host.sessions.planSet(parentId, [
          { content: '1. Investigate worktree cleanup', priority: 'medium', status: 'completed' },
          { content: '2. Implement parallel fixes', priority: 'medium', status: 'in_progress' },
          { content: '3. Verify in main session', priority: 'medium', status: 'pending' },
        ]),
      ).toBe(true)

      // Spawn two parallel child sessions during step 2.
      const child2 = await window.request('sessions.delegate', {
        sessionId: parentId,
        agentId: 'fake-agent',
        title: 'Scheduler worker',
        content: [{ type: 'text', text: 'Update scheduler.' }],
      })
      const child3 = await window.request('sessions.delegate', {
        sessionId: parentId,
        agentId: 'fake-agent',
        title: 'Tests worker',
        content: [{ type: 'text', text: 'Add edge case tests.' }],
      })

      await window.until(() => {
        const plan = window
          .entries(parentId)
          .findLast((entry): entry is PlanEntry => entry.kind === 'plan')
        return (
          plan?.items[0]?.sessionIds?.includes(child1.id) === true &&
          plan?.items[1]?.sessionIds?.includes(child2.id) === true &&
          plan?.items[1]?.sessionIds?.includes(child3.id) === true
        )
      })

      // Advance to step 3 (main session, no child spawned): step 1 & step 2 links remain intact.
      expect(
        host.host.sessions.planSet(parentId, [
          { content: '1. Investigate worktree cleanup', priority: 'medium', status: 'completed' },
          { content: '2. Implement parallel fixes', priority: 'medium', status: 'completed' },
          { content: '3. Verify in main session', priority: 'medium', status: 'in_progress' },
        ]),
      ).toBe(true)

      await window.until(() => {
        const plan = window
          .entries(parentId)
          .findLast((entry): entry is PlanEntry => entry.kind === 'plan')
        return plan?.items[2]?.status === 'in_progress'
      })

      const latestPlan = window
        .entries(parentId)
        .findLast((entry): entry is PlanEntry => entry.kind === 'plan')
      expect(latestPlan?.items[0]?.sessionIds).toEqual([child1.id])
      expect(latestPlan?.items[1]?.sessionIds).toEqual([child2.id, child3.id])
      expect(latestPlan?.items[2]?.sessionIds).toBeUndefined()

      // Snapshot RPC also returns the persisted step-to-child links.
      const snapshot = await window.request('sessions.snapshot', { sessionId: parentId })
      const snapshotPlan = snapshot.entries.findLast(
        (entry): entry is PlanEntry => entry.kind === 'plan',
      )
      expect(snapshotPlan?.items[0]?.sessionIds).toEqual([child1.id])
      expect(snapshotPlan?.items[1]?.sessionIds).toEqual([child2.id, child3.id])
      expect(snapshotPlan?.items[2]?.sessionIds).toBeUndefined()
    })

    it('carries linked child sessions forward when a new turn creates a continuation plan entry', async () => {
      const host = await startTestHost()
      hosts.push(host)
      const window = host.connect()

      const { id: parentId } = await window.request('sessions.create', {
        agentId: 'fake-agent',
        projectPath: host.project,
      })
      await window.open(parentId)
      await window.untilStatus(parentId, 'ready')

      // Turn 1 sets a plan and delegates step 1 to a child session.
      expect(
        host.host.sessions.planSet(parentId, [
          { content: '1. Audit worktree lifecycle', priority: 'medium', status: 'in_progress' },
          { content: '2. Update scheduler', priority: 'medium', status: 'pending' },
        ]),
      ).toBe(true)

      const child1 = await window.request('sessions.delegate', {
        sessionId: parentId,
        agentId: 'fake-agent',
        title: 'Audit worker',
        content: [{ type: 'text', text: 'Audit worktree.' }],
      })

      // Wait for child1 to finish and report back, which starts a fresh turn on the parent.
      await window.until(() =>
        window
          .entries(parentId)
          .some((entry) => entry.kind === 'user' && entry.from?.sessionId === child1.id),
      )
      await window.untilStatus(parentId, 'ready')

      // Turn 2 adds a new plan entry (because the turn scope reset): step 1 keeps child1's link.
      expect(
        host.host.sessions.planSet(parentId, [
          { content: '1. Audit worktree lifecycle', priority: 'medium', status: 'completed' },
          { content: '2. Update scheduler', priority: 'medium', status: 'in_progress' },
        ]),
      ).toBe(true)

      await window.until(() => {
        const plan = window
          .entries(parentId)
          .findLast((entry): entry is PlanEntry => entry.kind === 'plan')
        return plan?.items[0]?.status === 'completed'
      })

      const plans = window
        .entries(parentId)
        .filter((entry): entry is PlanEntry => entry.kind === 'plan')
      expect(plans.length).toBeGreaterThanOrEqual(2)
      expect(plans.at(-1)?.items[0]?.sessionIds).toEqual([child1.id])
      expect(plans.at(-1)?.items[1]?.sessionIds).toBeUndefined()
    })
  })
})

describe('session-turn-undo', () => {
  const hosts: TestHost[] = []
  let userData: string | null = null

  afterEach(async () => {
    for (const host of hosts.splice(0)) await host.stop()
    if (userData) {
      await rm(userData, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
      userData = null
    }
  })

  function fakeCodex() {
    const server = new FakeAppServer()
    const started = new Map<string, { threadId: string; turnId: string }>()
    server.on('turn/start', (params, self) => {
      const turnId = self.nextTurnId()
      const text = (params.input as { text?: string }[])[0]?.text
      if (text) started.set(text, { threadId: params.threadId as string, turnId })
      return { turn: turn(turnId) }
    })
    return { server, started }
  }

  it('previews, detects stale files, applies turn undo, marks entries undone, and persists across restart', async () => {
    userData = await tempFolder('kettu-session-undo-')
    const { server, started } = fakeCodex()
    const host = await startTestHost({
      userDataPath: userData,
      fakeAppServer: server,
      sessionTimings: { checkpointMs: 10 },
    })
    hosts.push(host)

    const fileA = path.join(host.project, 'a.ts')
    const fileB = path.join(host.project, 'b.ts')
    await writeFile(fileA, 'const a = 1\n', 'utf8')

    const window = host.connect()
    const { id } = await window.request('sessions.create', {
      agentId: 'codex',
      projectPath: host.project,
    })
    await window.open(id)
    await window.untilStatus(id, 'ready')

    // Run turn 1 modifying a.ts and creating b.ts.
    await window.request('sessions.queue', {
      sessionId: id,
      content: [{ type: 'text', text: 'turn 1' }],
    })
    await vi.waitFor(() => expect(started.has('turn 1')).toBe(true))
    const t1 = started.get('turn 1')!

    await writeFile(fileA, 'const a = 2\n', 'utf8')
    await writeFile(fileB, 'export const b = true\n', 'utf8')
    server.notify('item/completed', {
      threadId: t1.threadId,
      turnId: t1.turnId,
      item: {
        type: 'fileChange',
        id: 'fc-1',
        status: 'completed',
        changes: [
          {
            path: fileA,
            kind: { type: 'update', move_path: null },
            diff: '@@ -1 +1 @@\n-const a = 1\n+const a = 2\n',
          },
          {
            path: fileB,
            kind: { type: 'add' },
            diff: 'export const b = true\n',
          },
        ],
      },
    })

    // While the session is actively running, preview and apply must be rejected as busy.
    await expect(
      window.request('sessions.previewUndoTurn', { sessionId: id, toolIds: ['t:fc-1'] }),
    ).rejects.toThrow()

    server.notify('turn/completed', { threadId: t1.threadId, turn: turn(t1.turnId, 'completed') })
    await window.until(() => window.summary(id)?.status === 'ready')

    const toolEntries = window
      .entries(id)
      .filter((entry): entry is ToolEntry => entry.kind === 'tool')
    expect(toolEntries).toHaveLength(1)
    const toolId = toolEntries[0]!.id

    // Run turn 2 touching another file to verify cross-turn validation too.
    await window.request('sessions.queue', {
      sessionId: id,
      content: [{ type: 'text', text: 'turn 2' }],
    })
    await vi.waitFor(() => expect(started.has('turn 2')).toBe(true))
    const t2 = started.get('turn 2')!
    const fileC = path.join(host.project, 'c.ts')
    await writeFile(fileC, 'export const c = 1\n', 'utf8')
    server.notify('item/completed', {
      threadId: t2.threadId,
      turnId: t2.turnId,
      item: {
        type: 'fileChange',
        id: 'fc-2',
        status: 'completed',
        changes: [{ path: fileC, kind: { type: 'add' }, diff: 'export const c = 1\n' }],
      },
    })
    server.notify('turn/completed', { threadId: t2.threadId, turn: turn(t2.turnId, 'completed') })
    await window.until(() => window.summary(id)?.status === 'ready')
    const toolId2 = window
      .entries(id)
      .filter((entry): entry is ToolEntry => entry.kind === 'tool')[1]!.id

    // Cross-turn toolIds must be rejected.
    await expect(
      window.request('sessions.previewUndoTurn', { sessionId: id, toolIds: [toolId, toolId2] }),
    ).rejects.toThrow()

    // Preview turn 1 cleanly.
    const preview = await window.request('sessions.previewUndoTurn', {
      sessionId: id,
      toolIds: [toolId],
    })
    expect(preview.canApply).toBe(true)
    expect(preview.affectedFiles.map((f) => [f.path, f.action])).toEqual([
      ['a.ts', 'revert'],
      ['b.ts', 'delete'],
    ])

    // Modify a.ts on disk after preview opened -> undoTurn detects stale and writes nothing.
    await writeFile(fileA, 'const a = 2\n// user note\n', 'utf8')
    const stale = await window.request('sessions.undoTurn', {
      sessionId: id,
      toolIds: [toolId],
      expectedDigests: preview.fileDigests,
    })
    expect(stale.status).toBe('stale')
    if (stale.status !== 'stale') throw new Error('expected stale')
    expect(stale.changedPaths).toEqual(['a.ts'])
    expect(await readFile(fileB, 'utf8')).toBe('export const b = true\n')

    // Apply using the freshly re-verified digests -> reverts a.ts (keeping user note) and deletes b.ts.
    const applied = await window.request('sessions.undoTurn', {
      sessionId: id,
      toolIds: [toolId],
      expectedDigests: stale.preview.fileDigests,
    })
    expect(applied).toEqual({
      status: 'applied',
      revertedFiles: ['a.ts'],
      deletedFiles: ['b.ts'],
      restoredFiles: [],
    })
    expect(await readFile(fileA, 'utf8')).toBe('const a = 1\n// user note\n')
    await expect(readFile(fileB, 'utf8')).rejects.toThrow()
    // Turn 2's file stays untouched.
    expect(await readFile(fileC, 'utf8')).toBe('export const c = 1\n')

    // Tool entry is marked undone in the live thread and persists across restart.
    await window.until(
      () =>
        (window.entries(id).find((entry) => entry.id === toolId) as ToolEntry | undefined)
          ?.undone === true,
    )

    await host.stop()
    hosts.splice(0)

    const restarted = await startTestHost({
      userDataPath: userData,
      fakeAppServer: fakeCodex().server,
      sessionTimings: { checkpointMs: 10 },
    })
    hosts.push(restarted)
    const reopened = restarted.connect()
    const snap = await reopened.open(id)
    const persistedTool = snap.entries.find((entry) => entry.id === toolId) as ToolEntry | undefined
    expect(persistedTool?.undone).toBe(true)

    const previewAgain = await reopened.request('sessions.previewUndoTurn', {
      sessionId: id,
      toolIds: [toolId],
    })
    expect(previewAgain.alreadyUndone).toBe(true)
    expect(previewAgain.canApply).toBe(false)
  })
})
