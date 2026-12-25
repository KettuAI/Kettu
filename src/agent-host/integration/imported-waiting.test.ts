// An imported session's history may hold approvals and questions nobody answered. The work that
// asked ended elsewhere, so none of them waits for the user (#10806); what runs still does.

import { mkdir, realpath, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, expect, it } from 'vitest'
import type { ThreadStatus } from '../codex/protocol'
import { FakeAppServer, threadResponse } from '../testing/fake-app-server'
import { startTestHost, type TestHost } from '../testing/harness'

const THREAD = 'aaaaaaaa-1111-4111-8111-111111111111'
const CHILD = 'cccccccc-1111-4111-8111-111111111111'
const ACTIVE: ThreadStatus = { type: 'active', activeFlags: ['waitingOnApproval'] }

const hosts: TestHost[] = []
afterEach(async () => {
  for (const host of hosts.splice(0)) await host.stop()
})

const inTurn = (item: Record<string, unknown>) => ({ turnId: 't1', item })
const said = (id: string, text: string) =>
  inTurn({ type: 'userMessage', id, content: [{ type: 'text', text }] })
const command = (id: string) =>
  inTurn({
    type: 'commandExecution',
    id,
    command: 'rm notes.txt',
    cwd: '/project',
    status: 'inProgress',
    commandActions: [],
    aggregatedOutput: null,
    exitCode: null,
  })
const question = (id: string) =>
  inTurn({
    type: 'agentMessage',
    id,
    text: '',
    phase: null,
    delivery: 'async',
    questions: [{ title: 'Which one?', options: ['A', 'B'] }],
  })
const spawned = inTurn({
  type: 'collabAgentToolCall',
  id: 'spawn',
  tool: 'spawnAgent',
  status: 'completed',
  senderThreadId: THREAD,
  receiverThreadIds: [CHILD],
  prompt: 'Look',
  agentsStates: { [CHILD]: { status: 'running', message: null } },
})

interface History {
  items: unknown[]
  child?: unknown[]
  /** What Codex says of the thread as it resumes it. */
  status?: ThreadStatus
  folderServer?: boolean
}

/** A host whose Codex has one thread from outside Kettu, and that thread imported and opened. */
async function imported(history: History) {
  const server = new FakeAppServer()
  server.history.set(THREAD, history.items as never)
  if (history.child) server.history.set(CHILD, history.child as never)
  server.on('thread/resume', (params) => {
    const response = threadResponse(params.threadId as string)
    return {
      ...response,
      thread: { ...response.thread, status: history.status ?? { type: 'idle' } },
    }
  })
  const host = await startTestHost({ fakeAppServer: server })
  hosts.push(host)
  const home = await realpath(host.dir)
  const project = path.join(home, 'project')
  if (history.folderServer) {
    await mkdir(path.join(project, '.codex'), { recursive: true })
    await writeFile(path.join(project, '.codex/config.toml'), '[mcp_servers.x]\ncommand = "echo"\n')
  }
  const day = path.join(home, '.codex/sessions/2026/12/20')
  await mkdir(day, { recursive: true })
  const at = '2026-12-20T10:00:00.000Z'
  await writeFile(
    path.join(day, `rollout-2026-12-20T10-00-00-${THREAD}.jsonl`),
    [
      { timestamp: at, type: 'session_meta', payload: { id: THREAD, cwd: project } },
      { timestamp: at, type: 'event_msg', payload: { type: 'user_message', message: 'Clean up' } },
    ]
      .map((line) => `${JSON.stringify(line)}\n`)
      .join(''),
  )
  const port = host.connect()
  const { id } = await port.request('sessions.import', {
    agentId: 'codex',
    acpSessionId: THREAD,
    projectPath: project,
  })
  const list = () => port.request('sessions.list', {})
  const before = (await list()).find((session) => session.id === id)!
  await port.open(id)
  await expect.poll(() => port.entries(id).some((entry) => entry.kind === 'user')).toBe(true)
  const waits = async () =>
    (await list()).map(({ attention, permissionCount, folderAsk }) => ({
      attention: attention === 'permission',
      permissionCount,
      folderAsk,
    }))
  const approve = (threadId: string, itemId: string) =>
    server.request('item/commandExecution/requestApproval', {
      threadId,
      turnId: 't1',
      itemId,
      command: 'rm notes.txt',
      cwd: '/project',
      reason: null,
      startedAtMs: 1,
    }).answer
  /** Codex names the subagent again, as it does when it loads one. */
  const nameChild = async () => {
    const child = (await list()).find((session) => session.parentId)
    expect(child).toBeDefined()
    // Replay settles by unloading idle subagents; wait for that drop to finish so thread/started
    // wakes and re-registers the child deterministically instead of racing with dropLive.
    await port.untilStatus(child!.id, 'closed')
    const { thread } = threadResponse(CHILD)
    server.notify('thread/started', { thread: { ...thread, parentThreadId: THREAD } })
    await port.untilStatus(child!.id, 'ready')
  }
  return { host, server, port, id, before, list, waits, approve, nameChild }
}

const NOTHING = { attention: false, permissionCount: 0, folderAsk: undefined }

it('asks nothing for what the history of an import left unanswered', async () => {
  const { waits } = await imported({
    items: [said('u1', 'Clean up'), command('c1'), question('q1')],
  })
  expect(await waits()).toEqual([NOTHING])
})

it('asks nothing when Codex sends an old approval or question again', async () => {
  const { server, waits, approve, list, id, before } = await imported({
    items: [said('u1', 'Clean up'), command('c1'), question('q1')],
  })
  // Refused, never allowed: nobody looked at it.
  expect(await approve(THREAD, 'c1')).toMatchObject({ decision: 'cancel' })
  server.notify('item/completed', { threadId: THREAD, ...question('q1') })
  await new Promise((resolve) => setTimeout(resolve, 100))
  expect(await waits()).toEqual([NOTHING])
  const after = (await list()).find((session) => session.id === id)!
  expect([after.updatedAt, after.attention]).toEqual([before.updatedAt, before.attention])
})

it('asks nothing for an old approval of a subagent', async () => {
  const { port, list, waits, approve, nameChild } = await imported({
    items: [said('u1', 'Clean up'), spawned],
    child: [said('u2', 'Look'), command('c2')],
  })
  expect(await waits()).toHaveLength(2)
  await nameChild()
  expect(await approve(CHILD, 'c2')).toMatchObject({ decision: 'cancel' })
  expect(await waits()).toEqual([NOTHING, NOTHING])
  const child = (await list()).find((session) => session.parentId)!
  await port.open(child.id)
  expect(port.entries(child.id).filter((entry) => entry.kind === 'tool')).toHaveLength(1)
})

it('keeps asking for a thread that Codex still runs', async () => {
  const { waits, approve } = await imported({
    items: [said('u1', 'Clean up'), command('c1')],
    status: ACTIVE,
  })
  void approve(THREAD, 'c1')
  await expect.poll(waits).toEqual([{ ...NOTHING, attention: true, permissionCount: 1 }])
})

it('keeps asking for a subagent that Codex still runs', async () => {
  const { server, list, approve, nameChild } = await imported({
    items: [said('u1', 'Clean up'), spawned],
    child: [said('u2', 'Look'), command('c2')],
  })
  await nameChild()
  server.notify('thread/status/changed', { threadId: CHILD, status: ACTIVE })
  void approve(CHILD, 'c2')
  await expect
    .poll(async () => (await list()).find((session) => session.parentId)?.permissionCount)
    .toBe(1)
})

it('keeps asking in a turn the user started in the import', async () => {
  const { port, server, id, waits, approve } = await imported({
    items: [said('u1', 'Clean up'), command('c1')],
  })
  void port.request('sessions.prompt', { sessionId: id, content: [{ type: 'text', text: 'Go' }] })
  await expect.poll(() => server.sent('turn/start').length).toBe(1)
  void approve(THREAD, 'c1')
  await expect.poll(waits).toEqual([{ ...NOTHING, attention: true, permissionCount: 1 }])
})

it('asks about the folder of an import only once it is used', async () => {
  const { port, id, waits, list, before } = await imported({
    items: [said('u1', 'Clean up')],
    folderServer: true,
  })
  await expect.poll(() => port.entries(id).some((entry) => entry.kind === 'project_mcp')).toBe(true)
  expect(await waits()).toEqual([NOTHING])
  const after = (await list()).find((session) => session.id === id)!
  expect([after.updatedAt, after.attention]).toEqual([before.updatedAt, before.attention])
  void port.request('sessions.prompt', { sessionId: id, content: [{ type: 'text', text: 'Go' }] })
  await expect.poll(async () => (await waits())[0]?.folderAsk).toBe('here')
})
