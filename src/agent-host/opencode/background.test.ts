// The commands OpenCode runs in the background, and that a session is held from the start of one
// to the turn its report starts, since the server that is stopped for an idle session takes them
// along. The recorded streams are those of OpenCode 2.3.2 (`background`) and 2.6.7 (`stopped`).

import { afterEach, describe, expect, it } from 'vitest'
import type { BackgroundTaskView } from '@shared/thread'
import type { HostedContext } from '../driver'
import { OpenCodeConnection } from './connection'
import type { ServerEvent, ShellInfo } from './protocol'
import { ServerError } from './server'
import { CWD, FakeServer, TestThread, recorded, rootOf } from './testing'

const open: OpenCodeConnection[] = []

afterEach(() => {
  for (const connection of open.splice(0)) connection.close()
})

async function connect(
  handoffMs = 5_000,
): Promise<{ server: FakeServer; connection: OpenCodeConnection }> {
  const server = new FakeServer()
  const hooks = { traffic: () => {}, account: () => {}, ignored: () => {}, log: () => {} }
  const connection = new OpenCodeConnection(
    { def: { id: 'opencode', name: 'OpenCode' }, hooks } as unknown as HostedContext,
    async () => ({
      api: server.api,
      version: '2.6.7',
      exited: new Promise(() => {}),
      stop: () => {},
    }),
    { handoffMs },
  )
  open.push(connection)
  await connection.initialize('0.0.0')
  return { server, connection }
}

async function started(
  connection: OpenCodeConnection,
): Promise<{ id: string; thread: TestThread }> {
  const { sessionId } = await connection.newSession(CWD, {})
  const thread = new TestThread(sessionId)
  connection.register(sessionId, thread)
  return { id: sessionId, thread }
}

/** A recorded stream as `sessionId` would send it, cut where an event of `type` first comes. */
function split(name: string, sessionId: string, type: string): [ServerEvent[], ServerEvent[]] {
  const events = recorded(name)
  const renamed = JSON.parse(
    JSON.stringify(events).replaceAll(rootOf(events), sessionId),
  ) as ServerEvent[]
  const at = renamed.findIndex((event) => event.type === type)
  return [renamed.slice(0, at), renamed.slice(at)]
}

const wait = (ms = 0): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

const tasks = (thread: TestThread): BackgroundTaskView[] =>
  thread.effects.flatMap((effect) => (effect.kind === 'tasks' ? [effect.tasks] : [])).at(-1) ?? []

const running = (thread: TestThread): boolean[] =>
  thread.effects.flatMap((effect) => (effect.kind === 'backgroundRunning' ? [effect.running] : []))

const turns = (thread: TestThread): string[] =>
  thread.effects.flatMap((effect) => (effect.kind === 'agentTurn' ? [effect.phase] : []))

function shell(id: string, sessionID: string, more: Partial<ShellInfo> = {}): ShellInfo {
  return {
    id,
    status: 'running',
    command: `run ${id}`,
    metadata: { sessionID },
    time: { started: 1 },
    ...more,
  }
}

const created = (info: ShellInfo): ServerEvent => ({
  type: 'shell.created',
  data: { info },
  location: { directory: CWD },
})

const exited = (id: string, exit = 0): ServerEvent => ({
  type: 'shell.exited',
  data: { id, status: 'exited', exit },
})

const about = (type: string, sessionID: string, more: object = {}): ServerEvent => ({
  type,
  data: { sessionID, ...more },
})

describe('a command in the background', () => {
  it('is listed, and holds the session until the turn its report starts', async () => {
    const { server, connection } = await connect()
    const { id, thread } = await started(connection)
    const [before, after] = split('background', id, 'shell.exited')
    const turn = connection.prompt(id, [{ type: 'text', text: 'run it' }])
    await wait()

    server.push(...before)
    expect((await turn).stopReason).toBe('end_turn')
    expect(tasks(thread)).toMatchObject([
      {
        kind: 'shell',
        status: 'running',
        command: 'echo hi; sleep 5; echo done',
        startedAt: 1798301596676,
        endedAt: null,
      },
    ])
    expect(running(thread)).toEqual([true])

    // Between its end and the report nothing else holds the session.
    server.push(after[0]!)
    await wait(5)
    expect(tasks(thread)).toMatchObject([{ status: 'completed', summary: expect.any(String) }])
    expect(running(thread)).toEqual([true])

    server.push(after[1]!)
    expect(turns(thread)).toEqual(['started'])
    expect(running(thread)).toEqual([true, false])
    server.push(...after.slice(2))
    expect(turns(thread)).toEqual(['started', 'ended'])
    expect(thread.effects).toContainEqual({ kind: 'roundResumed', background: true })
  })

  it('is let go when no report comes', async () => {
    const { server, connection } = await connect(10)
    const { id, thread } = await started(connection)
    server.push(created(shell('sh_1', id, { metadata: { sessionID: id, background: true } })))
    expect(running(thread)).toEqual([true])
    server.push(exited('sh_1', 2))
    expect(tasks(thread)).toMatchObject([{ status: 'failed' }])
    await wait(40)
    expect(running(thread)).toEqual([true, false])
  })

  it('is not one whose call waits for it, unless the turn ends without it', async () => {
    const { server, connection } = await connect()
    const { id, thread } = await started(connection)
    server.push(about('session.execution.started', id), created(shell('sh_1', id)), exited('sh_1'))
    server.push(created(shell('sh_2', id)))
    expect(tasks(thread)).toEqual([])
    expect(running(thread)).toEqual([])
    server.push(about('session.execution.succeeded', id))
    expect(tasks(thread).map((task) => task.id)).toEqual(['sh_2'])
    expect(running(thread)).toEqual([true])
  })

  it('of a subagent is listed with the subagent, and its end holds the parent', async () => {
    const { server, connection } = await connect()
    const { id, thread } = await started(connection)
    const child = new TestThread('ses_child')
    connection.register('ses_child', child)
    server.push(
      about('session.created', 'ses_child', { parentID: id }),
      about('session.execution.started', 'ses_child'),
      created(
        shell('sh_1', 'ses_child', { metadata: { sessionID: 'ses_child', background: true } }),
      ),
    )
    expect(tasks(child).map((task) => task.id)).toEqual(['sh_1'])
    expect(running(child)).toEqual([true])
    expect(tasks(thread)).toEqual([])
    server.push(exited('sh_1'))
    expect(running(child)).toEqual([true, false])
    expect(running(thread)).toEqual([true])
  })
})

describe('stopping a command', () => {
  it('starts no turn over the report OpenCode sends of it', async () => {
    const { server, connection } = await connect()
    const { id, thread } = await started(connection)
    const [before, after] = split('stopped', id, 'shell.exited')
    const report = before.pop()!
    const turn = connection.prompt(id, [{ type: 'text', text: 'run it' }])
    await wait()
    server.push(...before)
    await turn
    const task = tasks(thread)[0]!
    const said = thread.lines.length

    await connection.stopTask(id, task.id)
    expect(server.posts(/^\/api\/shell\//)).toMatchObject([
      { method: 'DELETE', path: expect.stringContaining(`/api/shell/${task.id}?location`) },
    ])
    server.push(report, ...after)
    expect(tasks(thread)).toMatchObject([{ id: task.id, status: 'stopped', outputReadable: false }])
    expect(running(thread)).toEqual([true, false])
    expect(server.posts(/\/interrupt$/)).toHaveLength(1)
    expect(turns(thread)).toEqual([])
    expect(thread.lines).toHaveLength(said)

    // The next prompt is a turn like any other.
    const next = connection.prompt(id, [{ type: 'text', text: 'go on' }])
    await wait()
    server.push(
      about('session.execution.started', id),
      about('session.text.ended', id, { assistantMessageID: 'msg_n', ordinal: 0, text: 'Yes' }),
      about('session.execution.succeeded', id),
    )
    expect((await next).stopReason).toBe('end_turn')
    expect(server.posts(/\/interrupt$/)).toHaveLength(1)
    expect(thread.lines).toContain('agent Yes')
  })

  it('comes with closing the session, which waits for the report to stop its turn', async () => {
    const { server, connection } = await connect()
    const { id } = await started(connection)
    server.push(created(shell('sh_1', id, { metadata: { sessionID: id, background: true } })))
    server.on('DELETE', /^\/api\/shell\/sh_1\?/, () => {
      setTimeout(() => {
        const metadata = { source: 'shell', shellID: 'sh_1', jobID: 'sh_1' }
        const item = { type: 'synthetic', payload: { metadata } }
        server.push(
          about('session.inbox.enqueued', id, { inboxID: 'msg_1', item }),
          about('session.execution.started', id),
          about('session.execution.interrupted', id),
        )
      }, 30)
    })
    await connection.closeSession(id)
    expect(server.posts(/\/interrupt$/)).toHaveLength(1)
    expect(connection.has(id)).toBe(false)
  })
})

describe('what the stream did not tell', () => {
  it('is read when a session is opened again', async () => {
    const { server, connection } = await connect()
    server.on('GET', /^\/api\/shell\?/, () => ({
      location: { directory: CWD },
      data: [shell('sh_1', 'ses_1'), shell('sh_2', 'ses_other')],
    }))
    const thread = new TestThread('ses_1')
    connection.register('ses_1', thread)
    await connection.resumeSession('ses_1', CWD, {})
    await wait()
    expect(tasks(thread).map((task) => task.id)).toEqual(['sh_1'])
    expect(running(thread)).toEqual([true])
  })

  it('is caught up on after the stream dropped', async () => {
    const { server, connection } = await connect()
    const { id, thread } = await started(connection)
    const background = { metadata: { sessionID: id, background: true } }
    for (const name of ['sh_1', 'sh_2', 'sh_3']) server.push(created(shell(name, id, background)))
    server.on('GET', /^\/api\/shell\?/, () => ({ data: [shell('sh_3', id, background)] }))
    server.on('GET', /^\/api\/shell\/sh_1\?/, () => ({
      data: shell('sh_1', id, { status: 'exited', exit: 0, time: { started: 1, completed: 9 } }),
    }))
    server.on('GET', /^\/api\/shell\/sh_2\?/, () => {
      throw new ServerError(404, 'ShellNotFoundError', 'Shell command not found: sh_2')
    })
    server.drop()
    await wait(350)
    expect(tasks(thread)).toMatchObject([
      { id: 'sh_1', status: 'completed', endedAt: 9 },
      { id: 'sh_2', status: 'stopped', outputReadable: false },
      { id: 'sh_3', status: 'running' },
    ])
    expect(running(thread)).toEqual([true])
  })
})

it('reads the end of what a command printed, and what came before it', async () => {
  const { server, connection } = await connect()
  const { id } = await started(connection)
  server.push(created(shell('sh_1', id, { metadata: { sessionID: id, background: true } })))
  const printed = 'x'.repeat(10_000)
  server.on('GET', /^\/api\/shell\/sh_1\/output\?/, ({ path }) => {
    const query = new URL(path, 'http://127.0.0.1').searchParams
    const [cursor, limit] = [Number(query.get('cursor') ?? 0), Number(query.get('limit'))]
    return { data: { output: printed.slice(cursor, cursor + limit), cursor, size: 10_000 } }
  })
  const end = await connection.taskOutput(id, 'sh_1')
  expect(end).toEqual({ output: printed.slice(-8192), truncated: true })
  expect(await connection.taskLog(id, 'sh_1', { maxBytes: 100, beforeOffset: 60 })).toEqual({
    output: printed.slice(0, 60),
    startOffset: 0,
    endOffset: 60,
    totalBytes: 10_000,
    hasEarlier: false,
  })
  await expect(connection.taskOutput(id, 'sh_9')).rejects.toMatchObject({ kind: 'agent_error' })
})
