import type { ChildProcess } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { createInterface } from 'node:readline'
import { PassThrough } from 'node:stream'
import { afterEach, expect, it, vi } from 'vitest'
import {
  agent as acpAgent,
  methods as acpMethods,
  RequestError as AcpRequestError,
} from '@agentclientprotocol/sdk/unstable'
import type { ThreadEntry } from '@shared/thread'
import { DualAcpConnection } from '../acp/negotiate'
import { inProcessTransport } from '../acp/connection'
import { ClaudeConnection } from '../claude/connection'
import { CodexConnection } from '../codex/connection'
import { AgentRequestError } from '../connection'
import { rewindForkAnchor } from '../sessions/fork'
import type { TranscriptRecord } from '../claude/rewind'
import { ClineConnection } from '../cline/connection'
import { METHOD as CLINE_METHOD } from '../cline/protocol'
import type { HostedDriver, HostedSpawnOptions } from '../driver'
import { OpenCodeConnection } from '../opencode/connection'
import type { ServerEvent } from '../opencode/protocol'
import { ServerError } from '../opencode/server'
import { FakeServer, recorded, rootOf } from '../opencode/testing'
import { PiConnection } from '../pi/connection'
import { readJsonLines } from '../pi/jsonl'
import type { PiEntry } from '../pi/protocol'
import { folderName } from '../pi/session-files'
import { FakeAppServer, FakeRpcError, threadResponse, turn } from '../testing/fake-app-server'
import { FakeChild, FakeClaudeSdk } from '../testing/fake-claude-sdk'
import { startTestHost, type TestHost, type TestPort } from '../testing/harness'
import { tempFolder } from '../testing/temp'

// A host starts more than once; a busy machine takes longer than the 5 s default.
vi.setConfig({ testTimeout: 60_000 })

const hosts: TestHost[] = []
let dir: string | null = null
const extraDirs: string[] = []

afterEach(async () => {
  for (const host of hosts.splice(0)) await host.stop()
  if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  dir = null
  for (const extra of extraDirs.splice(0)) {
    await rm(extra, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

const textOf = (entry: ThreadEntry): string | null =>
  entry.kind === 'user' && entry.content[0]?.type === 'text' ? entry.content[0].text : null

const said = (entries: ThreadEntry[]) => entries.flatMap((entry) => textOf(entry) ?? [])

/** A Codex app-server whose turns are found by their prompt, and which cuts a thread on revert. */
function appServer() {
  const server = new FakeAppServer()
  const started = new Map<string, { threadId: string; turnId: string }>()
  server.on('turn/start', (params, self) => {
    const turnId = self.nextTurnId()
    const text = (params.input as { text?: string }[])[0]?.text
    if (text) started.set(text, { threadId: params.threadId as string, turnId })
    return { turn: turn(turnId) }
  })
  server.on('thread/turns/list', (params) => ({
    data: [...started.values()]
      .filter((sent) => sent.threadId === params.threadId)
      .map((sent) => turn(sent.turnId, 'completed')),
    nextCursor: null,
  }))
  server.on('thread/revert', (params) => {
    const order = [...started]
    const at = order.findIndex(([, sent]) => sent.turnId === params.beforeTurnId)
    for (const [text] of order.slice(at)) started.delete(text)
    return { thread: threadResponse(params.threadId as string).thread }
  })
  return { server, started }
}

async function start(server: FakeAppServer): Promise<TestHost> {
  const host = await startTestHost({
    ...(dir ? { userDataPath: dir } : {}),
    fakeAppServer: server,
    sessionTimings: { checkpointMs: 10 },
  })
  hosts.push(host)
  return host
}

/** A Codex session with a turn for each of `texts`, each ended before the next is sent. */
async function session(texts: string[]) {
  const { server, started } = appServer()
  const host = await start(server)
  const window = host.connect()
  const { id } = await window.request('sessions.create', {
    agentId: 'codex',
    projectPath: host.project,
  })
  await window.open(id)
  await window.untilStatus(id, 'ready')
  const send = async (text: string) => {
    await window.request('sessions.queue', { sessionId: id, content: [{ type: 'text', text }] })
    await vi.waitFor(() => expect(started.has(text)).toBe(true))
    const { threadId, turnId } = started.get(text)!
    server.notify('turn/completed', { threadId, turn: turn(turnId, 'completed') })
    await window.until(
      () => said(window.entries(id)).includes(text) && window.summary(id)?.status === 'ready',
    )
  }
  for (const text of texts) await send(text)
  return { server, started, host, window, id, send }
}

const entryOf = (window: TestPort, id: string, text: string): ThreadEntry =>
  window.entries(id).find((entry) => textOf(entry) === text)!

it('sets the turns from an edited message aside and cuts the agent there at the next send', async () => {
  const { server, started, window, id, send } = await session(['one', 'two', 'three'])
  const two = entryOf(window, id, 'two')
  const turnOfTwo = started.get('two')!.turnId
  // The agent's own id for each prompt is kept with its message, for a cut that finds it.
  expect(two).toMatchObject({ agentRef: turnOfTwo })
  const before = window.entries(id).map((entry) => entry.id)

  const { content } = await window.request('sessions.rewind', {
    sessionId: id,
    entryId: two.id,
    draft: [],
  })
  expect(content).toEqual([{ type: 'text', text: 'two' }])
  await window.until(() => !said(window.entries(id)).includes('two'))
  expect(window.entries(id).map((entry) => entry.id)).toEqual(
    before.slice(0, before.indexOf(two.id)),
  )
  expect(window.thread(id).session.rewound).toEqual({ turns: 2 })
  // Until the next send only Kettu holds the turns aside; the agent still has them.
  expect(server.sent('thread/revert')).toEqual([])

  await send('two again')
  expect(server.sent('thread/revert')).toEqual([
    { threadId: started.get('one')!.threadId, beforeTurnId: turnOfTwo },
  ])
  const methods = server.requests.map((request) => request.method)
  // Codex reverts only a loaded thread: the session is resumed with its own options first.
  const resumed = methods.indexOf('thread/resume', methods.lastIndexOf('thread/unsubscribe'))
  const reverted = methods.lastIndexOf('thread/revert')
  expect(resumed).toBeGreaterThan(-1)
  expect(reverted).toBeGreaterThan(resumed)
  expect(methods.lastIndexOf('turn/start')).toBeGreaterThan(reverted)
  expect(said(window.entries(id))).toEqual(['one', 'two again'])
  expect(window.thread(id).session.rewound).toBeNull()
})

it('puts the set-aside turns back as they were, also after a restart', async () => {
  dir = await tempFolder('kettu-rewind-')
  const { server, host, window, id } = await session(['one', 'two'])
  const before = window.entries(id)
  const two = entryOf(window, id, 'two')
  const draft = [{ type: 'text' as const, text: 'half written' }]
  await window.request('sessions.rewind', { sessionId: id, entryId: two.id, draft })
  await host.stop()
  hosts.splice(0)

  const again = await start(appServer().server)
  const reopened = again.connect()
  const opened = await reopened.open(id)
  expect(said(opened.entries)).toEqual(['one'])
  expect(opened.session.rewound).toEqual({ turns: 1 })
  expect(await reopened.request('sessions.putBack', { sessionId: id })).toEqual({ draft })
  await reopened.until(() => said(reopened.entries(id)).includes('two'))
  expect(reopened.entries(id)).toEqual(before)
  expect(reopened.thread(id).session.rewound).toBeNull()
  expect(server.sent('thread/revert')).toEqual([])
  await again.stop()
  hosts.splice(0)

  const third = await start(appServer().server)
  const stored = await third.connect().open(id)
  expect(stored.entries).toEqual(before)
  expect(stored.session.rewound).toBeUndefined()
})

it('loses nothing when the agent cannot cut its session, and restores the turns automatically', async () => {
  const { server, started, window, id, send } = await session(['one', 'two'])
  server.on('thread/revert', () => {
    throw new FakeRpcError(-32603, 'revert failed')
  })
  const two = entryOf(window, id, 'two')
  await window.request('sessions.rewind', { sessionId: id, entryId: two.id, draft: [] })
  await window.request('sessions.queue', {
    sessionId: id,
    content: [{ type: 'text', text: 'two again' }],
  })
  await window.untilEntry(id, (entry) => entry.kind === 'notice' && entry.severity === 'error')
  const notice = window.entries(id).find((entry) => entry.kind === 'notice')
  expect(notice).toMatchObject({
    description: expect.stringMatching(/revert failed.*Restored the earlier turns/i),
  })
  expect(started.has('two again')).toBe(false)
  expect(window.thread(id).session.rewound).toBeNull()
  expect(said(window.entries(id))).toEqual(['one', 'two', 'two again'])
  expect(await window.request('sessions.takeReturned', { sessionId: id })).toEqual([
    { sessionId: id, content: [{ type: 'text', text: 'two again' }] },
  ])
  await send('three continues')
  expect(said(window.entries(id))).toContain('three continues')
})

it('refuses a message of an older thread its agent cannot cut', async () => {
  dir = await tempFolder('kettu-rewind-')
  const { host, window, id } = await session(['one'])
  const one = entryOf(window, id, 'one')
  await host.stop()
  hosts.splice(0)

  // The thread is asked as the session attaches again, here for its next message.
  const { server, started } = appServer()
  server.on('thread/read', (params) => ({
    thread: { ...threadResponse(params.threadId as string).thread, historyMode: 'legacy' },
  }))
  const again = await start(server)
  const reopened = again.connect()
  await reopened.open(id)
  await reopened.request('sessions.queue', {
    sessionId: id,
    content: [{ type: 'text', text: 'two' }],
  })
  await vi.waitFor(() => expect(started.has('two')).toBe(true))
  await reopened.until(() => reopened.thread(id).session.noRewind === true)
  await expect(
    reopened.request('sessions.rewind', { sessionId: id, entryId: one.id, draft: [] }),
  ).rejects.toMatchObject({ code: 'restricted' })
})

/**
 * OpenCode through its own server, scripted: each prompt becomes a user message with an id of its
 * own, and the revert it stages, clears and commits is recorded with the prompts it drops.
 */
function openCode() {
  const server = new FakeServer()
  const prompts: { id: string; text: string }[] = []
  server.on('POST', /\/prompt$/, ({ path, body }) => {
    const sessionId = path.split('/')[3]!
    const message = { id: `msg_u${prompts.length + 1}`, text: (body as { text: string }).text }
    prompts.push(message)
    const events = recorded('turn')
    const turn = JSON.parse(
      JSON.stringify(events).replaceAll(rootOf(events), sessionId),
    ) as ServerEvent[]
    queueMicrotask(() => server.push(...turn))
    return { data: { id: message.id, sessionID: sessionId, type: 'user' } }
  })
  let staged: string | null = null
  server.on('GET', /^\/api\/session\/ses_[^/]+$/, ({ path }) => {
    const info = server.info(path.split('/')[3]!)
    return { data: staged ? { ...info, revert: { messageID: staged } } : info }
  })
  server.on('POST', /\/revert\/stage$/, ({ body }) => {
    staged = (body as { messageID: string }).messageID
    return { data: { messageID: staged } }
  })
  server.on('DELETE', /\/revert$/, () => {
    staged = null
  })
  server.on('POST', /\/revert\/commit$/, () => {
    const at = prompts.findIndex((prompt) => prompt.id === staged)
    if (at >= 0) prompts.splice(at)
    staged = null
  })
  const driver: HostedDriver = {
    kind: 'hosted',
    connect: (context) =>
      new OpenCodeConnection(context, async () => ({
        api: server.api,
        version: '2.3.2',
        exited: new Promise<void>(() => {}),
        stop: () => {},
      })),
  }
  return { server, prompts, driver }
}

it('goes back in an OpenCode session with its files, puts them back, and commits at the next send', async () => {
  const { server, prompts, driver } = openCode()
  const host = await startTestHost({
    fakeAs: ['opencode'],
    programVersions: { opencode: '2.3.2' },
    drivers: { 'opencode-server': driver },
    sessionTimings: { checkpointMs: 10 },
  })
  hosts.push(host)
  const window = host.connect()
  const { id } = await window.request('sessions.create', {
    agentId: 'opencode',
    projectPath: host.project,
  })
  await window.open(id)
  await window.untilStatus(id, 'ready')
  const send = async (text: string) => {
    await window.request('sessions.queue', { sessionId: id, content: [{ type: 'text', text }] })
    await window.until(
      () => said(window.entries(id)).includes(text) && window.summary(id)?.status === 'ready',
    )
  }
  await send('one')
  await send('two')
  // The button shows for OpenCode, and its confirmation says the files go back too.
  const [status] = (await window.request('agents.list', undefined)).filter(
    (agent) => agent.id === 'opencode',
  )
  expect(status?.capabilities).toMatchObject({ rewind: true, rewindFiles: true })
  const two = entryOf(window, id, 'two')
  expect(two).toMatchObject({ agentRef: 'msg_u2' })
  const reverts = () =>
    server.posts(/\/revert/).map((sent) => `${sent.method} ${sent.path.split('/').pop()}`)

  // The revert is staged as the edit goes back, so OpenCode takes the files back at once.
  await window.request('sessions.rewind', { sessionId: id, entryId: two.id, draft: [] })
  expect(server.posts(/\/revert\/stage$/).map((sent) => sent.body)).toEqual([
    { messageID: 'msg_u2', files: true },
  ])
  expect(said(window.entries(id))).toEqual(['one'])

  // Put back clears it, which returns the files, and nothing is committed.
  await window.request('sessions.putBack', { sessionId: id })
  await window.until(() => said(window.entries(id)).includes('two'))
  expect(reverts()).toEqual(['POST stage', 'DELETE revert'])

  // Going back again and sending commits the revert before the new message goes.
  await window.request('sessions.rewind', { sessionId: id, entryId: two.id, draft: [] })
  await send('two again')
  expect(reverts()).toEqual(['POST stage', 'DELETE revert', 'POST stage', 'POST commit'])
  const order = server.sent.map((sent) => sent.path)
  expect(order.findLastIndex((path) => path.endsWith('/prompt'))).toBeGreaterThan(
    order.findLastIndex((path) => path.endsWith('/revert/commit')),
  )
  expect(prompts.map((prompt) => prompt.text.split('\n').at(-1))).toEqual(['one', 'two again'])
  expect(said(window.entries(id))).toEqual(['one', 'two again'])
  expect(window.thread(id).session.rewound).toBeNull()
})

it('keeps an OpenCode session as it was when its revert cannot be staged', async () => {
  const { server, driver } = openCode()
  server.on('POST', /\/revert\/stage$/, () => {
    throw new ServerError(409, 'SessionBusyError', 'Session is busy')
  })
  const host = await startTestHost({
    fakeAs: ['opencode'],
    programVersions: { opencode: '2.3.2' },
    drivers: { 'opencode-server': driver },
  })
  hosts.push(host)
  const window = host.connect()
  const { id } = await window.request('sessions.create', {
    agentId: 'opencode',
    projectPath: host.project,
  })
  await window.open(id)
  await window.untilStatus(id, 'ready')
  await window.request('sessions.queue', {
    sessionId: id,
    content: [{ type: 'text', text: 'one' }],
  })
  await window.until(
    () => said(window.entries(id)).includes('one') && window.summary(id)?.status === 'ready',
  )
  const one = entryOf(window, id, 'one')
  await expect(
    window.request('sessions.rewind', { sessionId: id, entryId: one.id, draft: [] }),
  ).rejects.toMatchObject({ message: 'Session is busy' })
  expect(said(window.entries(id))).toEqual(['one'])
  expect(window.thread(id).session.rewound ?? null).toBeNull()
})

/** Scripted Pi RPC driver backing real JSONL session files and native `fork` rewinds. */
function scriptedPi(options: { failFork?: boolean } = {}) {
  const sessions = new Map<string, { file: string; entries: PiEntry[]; leafId: string | null }>()
  let nextSession = 1
  let nextEntry = 1
  let nextTs = 1_795_200_000_000
  const forked: { from: string; entryId: string; into: string }[] = []

  const writeSessionFile = async (file: string, id: string, cwd: string): Promise<void> => {
    await mkdir(path.dirname(file), { recursive: true })
    await writeFile(
      file,
      `${JSON.stringify({ type: 'session', version: 3, id, cwd, timestamp: new Date().toISOString() })}\n`,
    )
  }

  const spawn = (spawnOptions: HostedSpawnOptions): ChildProcess => {
    const stdin = new PassThrough()
    const stdout = new PassThrough()
    const stderr = new PassThrough()
    const child = Object.assign(new EventEmitter(), {
      stdin,
      stdout,
      stderr,
      exitCode: null as number | null,
      signalCode: null as NodeJS.Signals | null,
      kill: () => {
        if (child.exitCode === null) {
          child.exitCode = 0
          stdout.end()
          child.emit('exit', 0, null)
        }
        return true
      },
    })
    const { args } = spawnOptions
    const cwd = spawnOptions.cwd ?? ''
    const sessionDir = args.includes('--session-dir')
      ? args[args.indexOf('--session-dir') + 1]!
      : path.join(cwd, '.pi-sessions', folderName(cwd))
    const sessionArg = args.includes('--session') ? args[args.indexOf('--session') + 1]! : null
    const idArg = args.includes('--session-id') ? args[args.indexOf('--session-id') + 1]! : null

    let currentId =
      idArg ??
      (sessionArg ? path.basename(sessionArg, '.jsonl').split('_').pop()! : `pi-s-${nextSession++}`)
    let currentFile =
      sessionArg ?? path.join(sessionDir, `2026-11-27T00-00-00-000Z_${currentId}.jsonl`)
    if (!sessions.has(currentId)) {
      const modelEntry: PiEntry = {
        type: 'model_change',
        id: `m${nextEntry++}`,
        parentId: null,
      }
      sessions.set(currentId, { file: currentFile, entries: [modelEntry], leafId: modelEntry.id })
    }

    const send = (record: unknown): void => void stdout.write(`${JSON.stringify(record)}\n`)
    const model = { provider: 'example', id: 'small', name: 'Small', contextWindow: 128_000 }

    void readJsonLines(stdin, {
      record: (raw) => {
        const cmd = raw as Record<string, unknown> & { id?: string; type: string }
        const ok = (data?: unknown) =>
          send({
            id: cmd.id,
            type: 'response',
            command: cmd.type,
            success: true,
            ...(data === undefined ? {} : { data }),
          })
        const fail = (error: string) =>
          send({ id: cmd.id, type: 'response', command: cmd.type, success: false, error })
        const cur = sessions.get(currentId)!
        switch (cmd.type) {
          case 'get_state':
            ok({
              model,
              thinkingLevel: 'high',
              isStreaming: false,
              sessionId: currentId,
              sessionFile: currentFile,
              autoCompactionEnabled: true,
              messageCount: cur.entries.length,
            })
            break
          case 'get_available_models':
            ok({ models: [model] })
            break
          case 'get_available_thinking_levels':
            ok({ levels: ['low', 'high'] })
            break
          case 'get_commands':
            ok({ commands: [] })
            break
          case 'get_session_stats':
            ok({ contextUsage: { tokens: 100, contextWindow: 128_000, percent: 0.1 } })
            break
          case 'get_entries':
            ok({ entries: [...cur.entries], leafId: cur.leafId })
            break
          case 'set_session_name':
            ok()
            break
          case 'fork': {
            if (options.failFork) {
              fail('fork rejected by hook')
              break
            }
            const entryId = String(cmd.entryId)
            const idx = cur.entries.findIndex((entry) => entry.id === entryId)
            if (idx < 0) {
              fail(`Unknown entry ${entryId}`)
              break
            }
            const kept = cur.entries.slice(0, idx)
            const newId = `pi-s-${nextSession++}`
            const newFile = path.join(sessionDir, `2026-11-27T00-00-00-000Z_${newId}.jsonl`)
            sessions.set(newId, { file: newFile, entries: kept, leafId: kept.at(-1)?.id ?? null })
            forked.push({ from: currentId, entryId, into: newId })
            currentId = newId
            currentFile = newFile
            void writeSessionFile(newFile, newId, cwd).then(() =>
              ok({ text: '', cancelled: false }),
            )
            break
          }
          case 'prompt': {
            const text = String(cmd.message ?? '')
            const ts = nextTs++
            const userEntry: PiEntry = {
              type: 'message',
              id: `u${nextEntry++}`,
              parentId: cur.leafId,
              message: { role: 'user', content: [{ type: 'text', text }], timestamp: ts },
            }
            const replyTs = nextTs++
            const replyEntry: PiEntry = {
              type: 'message',
              id: `a${nextEntry++}`,
              parentId: userEntry.id,
              message: {
                role: 'assistant',
                content: [{ type: 'text', text: `echo:${text.split('\n').at(-1)}` }],
                timestamp: replyTs,
                stopReason: 'stop',
              },
            }
            cur.entries.push(userEntry, replyEntry)
            cur.leafId = replyEntry.id
            void writeSessionFile(currentFile, currentId, cwd).then(() => {
              ok({ disposition: 'started' })
              send({ type: 'agent_start' })
              send({ type: 'message_start', message: userEntry.message })
              send({ type: 'message_end', message: userEntry.message })
              send({ type: 'message_start', message: replyEntry.message })
              send({ type: 'message_end', message: replyEntry.message })
              send({ type: 'agent_settled', aborted: false })
            })
            break
          }
          default:
            ok()
        }
      },
      garbage: () => {},
    }).then(() => child.kill())
    spawnOptions.signal?.addEventListener('abort', () => child.kill())
    return child as unknown as ChildProcess
  }

  const driver: HostedDriver = {
    kind: 'hosted',
    connect: (context) =>
      new PiConnection({
        ...context,
        cliVersion: '1.5.2',
        spawn,
      }),
  }
  return { driver, sessions, forked }
}

it('rewinds a Pi session via native fork, supports putBack and first-message reset, and leaves files untouched', async () => {
  const pi = scriptedPi()
  const host = await startTestHost({
    fakeAs: ['pi'],
    protocols: { pi: 'pi-rpc' },
    programVersions: { pi: '1.5.2' },
    drivers: { 'pi-rpc': pi.driver },
    sessionTimings: { checkpointMs: 10 },
  })
  hosts.push(host)
  const window = host.connect()
  const { id } = await window.request('sessions.create', {
    agentId: 'pi',
    projectPath: host.project,
  })
  await window.open(id)
  await window.untilStatus(id, 'ready')

  const [status] = (await window.request('agents.list', undefined)).filter(
    (agent) => agent.id === 'pi',
  )
  expect(status?.capabilities.rewind).toBe(true)
  expect(status?.capabilities.rewindFiles).toBeUndefined()

  const send = async (text: string) => {
    await window.request('sessions.queue', { sessionId: id, content: [{ type: 'text', text }] })
    await window.until(
      () => said(window.entries(id)).includes(text) && window.summary(id)?.status === 'ready',
    )
  }
  await send('first')
  await send('second')
  const originalSessionId = window.thread(id).session.acpSessionId!
  const two = entryOf(window, id, 'second')
  expect(two).toMatchObject({ agentRef: expect.stringMatching(/^ts:\d+$/) })

  // Rewind sets turns aside without touching Pi yet; putBack restores them cleanly.
  await window.request('sessions.rewind', { sessionId: id, entryId: two.id, draft: [] })
  expect(said(window.entries(id))).toEqual(['first'])
  expect(pi.forked).toEqual([])
  await window.request('sessions.putBack', { sessionId: id })
  await window.until(() => said(window.entries(id)).includes('second'))
  expect(pi.forked).toEqual([])

  // Rewind again and send the edited prompt: Pi forks before 'second' into a new native session.
  await window.request('sessions.rewind', { sessionId: id, entryId: two.id, draft: [] })
  await send('second edited')
  expect(pi.forked).toHaveLength(1)
  expect(pi.forked[0]!.from).toBe(originalSessionId)
  const forkedSessionId = window.thread(id).session.acpSessionId!
  expect(forkedSessionId).toBe(pi.forked[0]!.into)
  expect(forkedSessionId).not.toBe(originalSessionId)
  // The forked Pi branch kept 'first' and its reply, dropped 'second', and appended 'second edited'.
  const forkedUsers = pi.sessions
    .get(forkedSessionId)!
    .entries.filter((entry) => entry.message?.role === 'user')
    .map((entry) =>
      Array.isArray(entry.message?.content) && entry.message.content[0]?.type === 'text'
        ? entry.message.content[0].text.split('\n').at(-1)
        : '',
    )
  expect(forkedUsers).toEqual(['first', 'second edited'])
  expect(said(window.entries(id))).toEqual(['first', 'second edited'])

  // Editing the first message resets to an empty native session without creating an empty fork.
  const first = entryOf(window, id, 'first')
  await window.request('sessions.rewind', { sessionId: id, entryId: first.id, draft: [] })
  await send('brand new first')
  expect(pi.forked).toHaveLength(1)
  expect(window.thread(id).session.acpSessionId).not.toBe(forkedSessionId)
  expect(said(window.entries(id))).toEqual(['brand new first'])
})

it('restores set-aside turns and clears pending rewind when Pi native fork fails', async () => {
  const pi = scriptedPi({ failFork: true })
  const host = await startTestHost({
    fakeAs: ['pi'],
    protocols: { pi: 'pi-rpc' },
    programVersions: { pi: '1.5.2' },
    drivers: { 'pi-rpc': pi.driver },
    sessionTimings: { checkpointMs: 10 },
  })
  hosts.push(host)
  const window = host.connect()
  const { id } = await window.request('sessions.create', {
    agentId: 'pi',
    projectPath: host.project,
  })
  await window.open(id)
  await window.untilStatus(id, 'ready')
  const send = async (text: string) => {
    await window.request('sessions.queue', { sessionId: id, content: [{ type: 'text', text }] })
    await window.until(
      () => said(window.entries(id)).includes(text) && window.summary(id)?.status === 'ready',
    )
  }
  await send('one')
  await send('two')
  const two = entryOf(window, id, 'two')
  await window.request('sessions.rewind', { sessionId: id, entryId: two.id, draft: [] })
  await window.request('sessions.queue', {
    sessionId: id,
    content: [{ type: 'text', text: 'two retry' }],
  })
  await window.untilEntry(id, (entry) => entry.kind === 'notice' && entry.severity === 'error')
  expect(window.thread(id).session.rewound).toBeNull()
  expect(said(window.entries(id))).toContain('two')
  expect(await window.request('sessions.takeReturned', { sessionId: id })).toEqual([
    { sessionId: id, content: [{ type: 'text', text: 'two retry' }] },
  ])
  await send('three continues')
  expect(said(window.entries(id))).toContain('three continues')
})

/** Scripted Cline SDK host process for end-to-end SessionManager rewind verification. */
function scriptedCline() {
  const history = new Map<string, string[]>()
  const rewinds: { sessionId: string; ref: string | null; text: string; into: string }[] = []
  let nextFork = 1

  const spawn = (): ChildProcess => {
    const stdin = new PassThrough()
    const stdout = new PassThrough()
    const child = Object.assign(new EventEmitter(), {
      stdin,
      stdout,
      exitCode: null as number | null,
      signalCode: null as NodeJS.Signals | null,
      kill: () => {
        if (child.exitCode === null) {
          child.exitCode = 0
          stdout.end()
          child.emit('exit', 0, null)
        }
        return true
      },
    })
    const send = (msg: unknown) => void stdout.write(`${JSON.stringify(msg)}\n`)
    const settings = {
      provider: 'anthropic',
      model: 'model-a',
      mode: 'act',
      thinking: false,
      autoApprove: true,
    }
    const providers = [{ id: 'anthropic', name: 'Anthropic', ready: true, oauth: false }]
    const models = [{ id: 'model-a', name: 'Model A', reasoning: false, images: true }]
    createInterface({ input: stdin }).on('line', (line) => {
      const msg = JSON.parse(line) as {
        id?: number
        method?: string
        params?: Record<string, unknown>
      }
      if (!msg.method) return
      const reply = (result: unknown) => send({ jsonrpc: '2.0', id: msg.id, result })
      const params = msg.params ?? {}
      switch (msg.method) {
        case CLINE_METHOD.hello:
          reply({ core: '0.2.0', providers, provider: 'anthropic' })
          break
        case CLINE_METHOD.open:
          reply({ stored: params.resume === true, settings, providers, models })
          break
        case CLINE_METHOD.prompt: {
          const sid = String(params.sessionId)
          const text = String(params.text ?? '')
          const list = history.get(sid) ?? []
          list.push(text)
          history.set(sid, list)
          send({
            jsonrpc: '2.0',
            method: CLINE_METHOD.event,
            params: {
              sessionId: sid,
              event: { type: 'content_end', contentType: 'text', text: `reply:${text}` },
            },
          })
          reply({
            finishReason: 'completed',
            model: 'model-a',
            userRef: String(list.length),
            usage: null,
          })
          break
        }
        case CLINE_METHOD.rewind: {
          const sid = String(params.sessionId)
          const list = history.get(sid) ?? []
          const ref = (params.ref as string | null) ?? null
          const idx = ref
            ? Number.parseInt(ref, 10) - 1
            : list.findIndex((t) => t.includes(String(params.text)))
          if (idx <= 0) {
            rewinds.push({ sessionId: sid, ref, text: String(params.text), into: '' })
            reply({ sessionId: '' })
          } else {
            const newId = `cline_fork_${nextFork++}`
            history.set(newId, list.slice(0, idx))
            rewinds.push({ sessionId: sid, ref, text: String(params.text), into: newId })
            reply({ sessionId: newId })
          }
          break
        }
        default:
          reply({})
      }
    })
    return child as unknown as ChildProcess
  }

  const driver: HostedDriver = {
    kind: 'hosted',
    connect: (context) =>
      new ClineConnection({
        ...context,
        clineHostPath: '/fake/cline-host.js',
        spec: {
          ...context.spec,
          args: ['/fake/cline/bin/cline', '--acp'],
        },
        spawn,
      }),
  }
  return { driver, history, rewinds }
}

it('rewinds a Cline SDK session into a trimmed fork without reverting files', async () => {
  const cline = scriptedCline()
  const host = await startTestHost({
    fakeAs: ['cline'],
    protocols: { cline: 'cline-sdk' },
    installedVersions: { cline: '3.0.74' },
    drivers: { 'cline-sdk': cline.driver },
    sessionTimings: { checkpointMs: 10 },
  })
  hosts.push(host)
  const window = host.connect()
  const { id } = await window.request('sessions.create', {
    agentId: 'cline',
    projectPath: host.project,
  })
  await window.open(id)
  await window.untilStatus(id, 'ready')

  const [status] = (await window.request('agents.list', undefined)).filter(
    (agent) => agent.id === 'cline',
  )
  expect(status?.capabilities.rewind).toBe(true)
  expect(status?.capabilities.rewindFiles).toBeUndefined()

  const send = async (text: string) => {
    await window.request('sessions.queue', { sessionId: id, content: [{ type: 'text', text }] })
    await window.until(
      () => said(window.entries(id)).includes(text) && window.summary(id)?.status === 'ready',
    )
  }
  await send('first')
  await send('second')
  const two = entryOf(window, id, 'second')
  expect(two).toMatchObject({ agentRef: '2' })

  await window.request('sessions.rewind', { sessionId: id, entryId: two.id, draft: [] })
  await send('second revised')
  expect(cline.rewinds).toHaveLength(1)
  expect(cline.rewinds[0]!.into).toBe('cline_fork_1')
  expect(cline.history.get('cline_fork_1')).toEqual(['first', 'second revised'])
  expect(said(window.entries(id))).toEqual(['first', 'second revised'])
})

it('keeps rewind hidden and restricted for drivers without native rewind support', async () => {
  const host = await startTestHost({ sessionTimings: { checkpointMs: 10 } })
  hosts.push(host)
  const window = host.connect()
  const { id } = await window.request('sessions.create', {
    agentId: 'fake-agent',
    projectPath: host.project,
  })
  await window.open(id)
  await window.untilStatus(id, 'ready')

  const [status] = (await window.request('agents.list', undefined)).filter(
    (agent) => agent.id === 'fake-agent',
  )
  expect(status?.capabilities.rewind).toBeUndefined()

  await window.request('sessions.queue', {
    sessionId: id,
    content: [{ type: 'text', text: 'hello' }],
  })
  await window.until(
    () => said(window.entries(id)).includes('hello') && window.summary(id)?.status === 'ready',
  )
  const hello = entryOf(window, id, 'hello')
  await expect(
    window.request('sessions.rewind', { sessionId: id, entryId: hello.id, draft: [] }),
  ).rejects.toMatchObject({ code: 'restricted' })
})

/** A Codex session helper whose completed turns also emit an agent message with a forkable id. */
async function sessionWithReplies(texts: string[]) {
  const { server, started } = appServer()
  let nextReply = 0
  const host = await start(server)
  const window = host.connect()
  const { id } = await window.request('sessions.create', {
    agentId: 'codex',
    projectPath: host.project,
  })
  await window.open(id)
  await window.untilStatus(id, 'ready')
  const send = async (text: string) => {
    await window.request('sessions.queue', { sessionId: id, content: [{ type: 'text', text }] })
    await vi.waitFor(() => expect(started.has(text)).toBe(true))
    const { threadId, turnId } = started.get(text)!
    const replyId = `msg-${++nextReply}`
    const replyText = `reply:${text}`
    const items = server.history.get(threadId) ?? []
    items.push(
      {
        turnId,
        item: {
          type: 'userMessage',
          id: `u-${nextReply}`,
          content: [{ type: 'text', text, text_elements: [] }],
        },
      },
      { turnId, item: { type: 'agentMessage', id: replyId, text: replyText, phase: null } },
    )
    server.history.set(threadId, items)
    server.notify('item/completed', {
      threadId,
      turnId,
      item: { type: 'agentMessage', id: replyId, text: replyText },
    })
    server.notify('turn/completed', { threadId, turn: turn(turnId, 'completed') })
    await window.until(
      () =>
        window
          .entries(id)
          .some((entry) => entry.kind === 'agent' && entry.markdown === replyText) &&
        window.summary(id)?.status === 'ready',
    )
    return {
      threadId,
      turnId,
      reply: window
        .entries(id)
        .find((entry) => entry.kind === 'agent' && entry.markdown === replyText)!,
    }
  }
  const replies: Record<string, { threadId: string; turnId: string; reply: ThreadEntry }> = {}
  for (const text of texts) replies[text] = await send(text)
  return { server, started, host, window, id, send, replies }
}

it('does not deadlock when rewinding a trailing failed turn that never entered agent history', async () => {
  const { server, started, window, id, send } = await sessionWithReplies(['one'])
  server.on('turn/start', (params, self) => {
    const text = (params.input as { text?: string }[])[0]?.text
    if (text === 'bad image') throw new FakeRpcError(-32603, 'Invalid image')
    const turnId = self.nextTurnId()
    if (text) started.set(text, { threadId: params.threadId as string, turnId })
    return { turn: turn(turnId) }
  })

  await window.request('sessions.queue', {
    sessionId: id,
    content: [{ type: 'text', text: 'bad image' }],
  })
  await window.untilEntry(id, (entry) => entry.kind === 'notice' && entry.severity === 'error')
  expect(started.has('bad image')).toBe(false)

  const bad = entryOf(window, id, 'bad image')
  await window.request('sessions.rewind', { sessionId: id, entryId: bad.id, draft: [] })
  await window.until(() => window.thread(id).session.rewound?.turns === 1)
  expect(said(window.entries(id))).toEqual(['one'])

  // Next send must recover cleanly instead of deadlocking on rewind.noPoint.
  await send('two fixed')
  expect(server.sent('thread/revert')).toEqual([])
  expect(said(window.entries(id))).toEqual(['one', 'two fixed'])
  expect(window.thread(id).session.rewound).toBeNull()
})

it('recovers status and sends cleanly after rewinding a connect-failed trailing turn', async () => {
  const { server, started, window, id, send } = await sessionWithReplies(['one'])
  // Release the connection cleanly (closed status) so the next send must reconnect via thread/resume.
  const one = entryOf(window, id, 'one')
  await window.request('sessions.rewind', { sessionId: id, entryId: one.id, draft: [] })
  await window.request('sessions.putBack', { sessionId: id })
  await window.untilStatus(id, 'closed')

  let failResume = true
  server.on('thread/resume', (params) => {
    if (failResume) throw new FakeRpcError(-32603, 'upstream unavailable')
    return threadResponse(params.threadId as string)
  })
  await window.request('sessions.queue', {
    sessionId: id,
    content: [{ type: 'text', text: 'lost on connect' }],
  })
  await window.untilStatus(id, 'failed')
  expect(started.has('lost on connect')).toBe(false)

  const failed = entryOf(window, id, 'lost on connect')
  await window.request('sessions.rewind', { sessionId: id, entryId: failed.id, draft: [] })
  await window.until(() => window.thread(id).session.rewound?.turns === 1)
  expect(window.summary(id)?.status).toBe('closed')

  failResume = false
  await send('recovered')
  expect(server.sent('thread/revert')).toEqual([])
  expect(said(window.entries(id))).toEqual(['one', 'recovered'])
  expect(window.thread(id).session.rewound).toBeNull()
})

it('allows whole-session fork after rewinding a trailing failed turn', async () => {
  const { server, started, window, id } = await sessionWithReplies(['one'])
  server.on('turn/start', (params, self) => {
    const text = (params.input as { text?: string }[])[0]?.text
    if (text === 'rejected') throw new FakeRpcError(-32603, 'Request rejected')
    const turnId = self.nextTurnId()
    if (text) started.set(text, { threadId: params.threadId as string, turnId })
    return { turn: turn(turnId) }
  })

  await window.request('sessions.queue', {
    sessionId: id,
    content: [{ type: 'text', text: 'rejected' }],
  })
  await window.untilEntry(id, (entry) => entry.kind === 'notice' && entry.severity === 'error')
  const rejected = entryOf(window, id, 'rejected')
  await window.request('sessions.rewind', { sessionId: id, entryId: rejected.id, draft: [] })

  const forked = await window.request('sessions.fork', { sessionId: id })
  expect(forked.id).not.toBe(id)
  expect(server.sent('thread/revert')).toEqual([])
  expect(server.sent('thread/fork')).toHaveLength(1)
  expect(window.thread(id).session.rewound).toBeNull()
  const openedFork = await window.open(forked.id)
  expect(said(openedFork.entries)).toEqual(['one'])
})

it('forks from an earlier reply without committing or being blocked by a pending rewind', async () => {
  const { server, window, id, replies } = await sessionWithReplies(['one', 'two', 'three'])
  // Make revert fail so any attempt to applyRewind on source during an explicit-reply fork fails.
  server.on('thread/revert', () => {
    throw new FakeRpcError(-32603, 'revert should not run')
  })

  const three = entryOf(window, id, 'three')
  await window.request('sessions.rewind', { sessionId: id, entryId: three.id, draft: [] })
  await window.until(() => window.thread(id).session.rewound?.turns === 1)

  // 1) Fork from an earlier reply in the middle of source.thread (reply to 'one').
  const forkOne = await window.request('sessions.fork', {
    sessionId: id,
    entryId: replies.one!.reply.id,
  })
  expect(server.sent('thread/revert')).toEqual([])
  expect(server.sent('thread/fork').at(-1)).toMatchObject({ lastTurnId: replies.one!.turnId })
  expect(window.thread(id).session.rewound).toEqual({ turns: 1 })
  expect(said((await window.open(forkOne.id)).entries)).toEqual(['one'])

  // 2) Fork from the latest visible reply before the pending rewind (reply to 'two'):
  // must still pass lastTurnId so the unapplied set-aside turn ('three') is not leaked into the fork.
  const forkTwo = await window.request('sessions.fork', {
    sessionId: id,
    entryId: replies.two!.reply.id,
  })
  expect(server.sent('thread/revert')).toEqual([])
  expect(server.sent('thread/fork').at(-1)).toMatchObject({ lastTurnId: replies.two!.turnId })
  expect(window.thread(id).session.rewound).toEqual({ turns: 1 })
  expect(said((await window.open(forkTwo.id)).entries)).toEqual(['one', 'two'])

  // 3) Even after a transient failed send (connection drop during applyRewind leaves
  // status='ready' and connection=null with pending rewind preserved), forking from an earlier
  // reply still succeeds and leaves source's pending rewind intact.
  const disconnectOnce = vi
    .spyOn(CodexConnection.prototype, 'rewindSession')
    .mockRejectedValueOnce(new AgentRequestError('closed', 'temporary disconnect'))
  try {
    await window.request('sessions.queue', {
      sessionId: id,
      content: [{ type: 'text', text: 'three retry' }],
    })
    await window.untilEntry(id, (entry) => entry.kind === 'notice' && entry.severity === 'error')
  } finally {
    disconnectOnce.mockRestore()
  }
  const revertsBefore = server.sent('thread/revert').length
  const forkAfterFail = await window.request('sessions.fork', {
    sessionId: id,
    entryId: replies.one!.reply.id,
  })
  expect(server.sent('thread/revert')).toHaveLength(revertsBefore)
  expect(window.thread(id).session.rewound).toEqual({ turns: 1 })
  expect(said((await window.open(forkAfterFail.id)).entries)).toEqual(['one'])

  // Source's pending rewind can still be put back untouched.
  await window.request('sessions.putBack', { sessionId: id })
  await window.until(() => said(window.entries(id)).includes('three'))
})

it('clears pending rewind state and restores turns when set-aside turns contain completed agent output and history misses the point', async () => {
  const { server, started, window, id, send } = await sessionWithReplies(['one', 'two'])
  const two = entryOf(window, id, 'two')
  // Simulate the agent losing 'two' from its history even though Kettu recorded a full turn for it.
  const { threadId, turnId } = started.get('two')!
  started.delete('two')
  server.history.set(
    threadId,
    (server.history.get(threadId) ?? []).filter((entry) => entry.turnId !== turnId),
  )

  await window.request('sessions.rewind', { sessionId: id, entryId: two.id, draft: [] })
  await window.request('sessions.queue', {
    sessionId: id,
    content: [{ type: 'text', text: 'two replacement' }],
  })
  await window.untilEntry(id, (entry) => entry.kind === 'notice' && entry.severity === 'error')
  const notice = window.entries(id).find((entry) => entry.kind === 'notice')
  expect(notice).toMatchObject({
    description: expect.stringMatching(/no longer has this message.*Restored the earlier turns/i),
  })
  expect(started.has('two replacement')).toBe(false)
  // 坏回退挂起态被自动清除且原有对话已自动恢复，无需手动放回。
  expect(window.thread(id).session.rewound).toBeNull()
  expect(said(window.entries(id))).toContain('two')

  // 后续继续发送消息不再被坏挂起态阻塞。
  await send('three after recovery')
  expect(said(window.entries(id))).toContain('three after recovery')
})

it('preserves the original earlier rewind point when rewinding a newly failed send while rewound', async () => {
  const { server, started, window, id, send } = await sessionWithReplies(['one', 'two'])
  const two = entryOf(window, id, 'two')
  const turnOfTwo = started.get('two')!.turnId

  server.on('thread/revert', (params) => {
    const order = [...started]
    const at = order.findIndex(([, sent]) => sent.turnId === params.beforeTurnId)
    if (at >= 0) {
      for (const [text] of order.slice(at)) started.delete(text)
    }
    return { thread: threadResponse(params.threadId as string).thread }
  })

  // 1) Rewind completed turn 'two'.
  await window.request('sessions.rewind', { sessionId: id, entryId: two.id, draft: [] })
  await window.until(() => window.thread(id).session.rewound?.turns === 1)

  // 2) Send 'two failed', which hits a transient disconnect inside applyRewind and stays in thread after the cut.
  const disconnectOnce = vi
    .spyOn(CodexConnection.prototype, 'rewindSession')
    .mockRejectedValueOnce(new AgentRequestError('closed', 'temporary disconnect'))
  try {
    await window.request('sessions.queue', {
      sessionId: id,
      content: [{ type: 'text', text: 'two failed' }],
    })
    await window.untilEntry(id, (entry) => entry.kind === 'notice' && entry.severity === 'error')
  } finally {
    disconnectOnce.mockRestore()
  }
  expect(window.thread(id).session.rewound).toEqual({ turns: 1 })

  // 3) Click Edit from here on 'two failed': must preserve 'two' as the agent rewind point.
  const twoFailed = entryOf(window, id, 'two failed')
  const { content } = await window.request('sessions.rewind', {
    sessionId: id,
    entryId: twoFailed.id,
    draft: [],
  })
  expect(content).toEqual([{ type: 'text', text: 'two failed' }])
  await window.until(() => !said(window.entries(id)).includes('two failed'))
  expect(said(window.entries(id))).toEqual(['one'])

  // 4) Once connection recovers, the next send cuts at the original turnOfTwo and succeeds cleanly.
  await send('two finally works')
  expect(server.sent('thread/revert').at(-1)).toEqual({
    threadId: started.get('one')!.threadId,
    beforeTurnId: turnOfTwo,
  })
  expect(said(window.entries(id))).toEqual(['one', 'two finally works'])
  expect(window.thread(id).session.rewound).toBeNull()
})

it('skips staging and committing an unsent trailing failed turn in OpenCode', async () => {
  const { server, prompts, driver } = openCode()
  server.on('GET', /\/message\?/, () => ({
    data: prompts.map((prompt) => ({
      id: prompt.id,
      type: 'user',
      text: prompt.text,
      content: [{ type: 'text', text: prompt.text }],
    })),
    cursor: {},
  }))
  server.on('POST', /\/prompt$/, ({ path, body }) => {
    const text = (body as { text: string }).text
    if (text.includes('broken upload')) {
      throw new ServerError(400, 'BadRequestError', 'Image rejected')
    }
    const sessionId = path.split('/')[3]!
    const message = { id: `msg_u${prompts.length + 1}`, text }
    prompts.push(message)
    const events = recorded('turn')
    const turnEvents = JSON.parse(
      JSON.stringify(events).replaceAll(rootOf(events), sessionId),
    ) as ServerEvent[]
    queueMicrotask(() => server.push(...turnEvents))
    return { data: { id: message.id, sessionID: sessionId, type: 'user' } }
  })

  const host = await startTestHost({
    fakeAs: ['opencode'],
    programVersions: { opencode: '2.3.2' },
    drivers: { 'opencode-server': driver },
    sessionTimings: { checkpointMs: 10 },
  })
  hosts.push(host)
  const window = host.connect()
  const { id } = await window.request('sessions.create', {
    agentId: 'opencode',
    projectPath: host.project,
  })
  await window.open(id)
  await window.untilStatus(id, 'ready')
  const send = async (text: string) => {
    await window.request('sessions.queue', { sessionId: id, content: [{ type: 'text', text }] })
    await window.until(
      () => said(window.entries(id)).includes(text) && window.summary(id)?.status === 'ready',
    )
  }
  await send('one')

  await window.request('sessions.queue', {
    sessionId: id,
    content: [{ type: 'text', text: 'broken upload' }],
  })
  await window.untilEntry(id, (entry) => entry.kind === 'notice' && entry.severity === 'error')
  const broken = entryOf(window, id, 'broken upload')
  await window.request('sessions.rewind', { sessionId: id, entryId: broken.id, draft: [] })
  await window.until(() => !said(window.entries(id)).includes('broken upload'))
  expect(said(window.entries(id))).toEqual(['one'])

  await send('fixed upload')
  expect(said(window.entries(id))).toEqual(['one', 'fixed upload'])
  expect(window.thread(id).session.rewound).toBeNull()
})

it('skips staging and committing a zero-output cancelled turn in OpenCode', async () => {
  const { server, prompts, driver } = openCode()
  server.on('GET', /\/message\?/, () => ({
    data: prompts.map((prompt) => ({
      id: prompt.id,
      type: 'user',
      text: prompt.text,
      content: [{ type: 'text', text: prompt.text }],
    })),
    cursor: {},
  }))
  let cancelledSession: string | null = null
  server.on('POST', /\/prompt$/, ({ path: reqPath, body }) => {
    const text = (body as { text: string }).text
    const sessionId = reqPath.split('/')[3]!
    if (text.includes('cancel me')) {
      // Prompt is accepted on the wire before OpenCode persists it, and cancelled with no output.
      cancelledSession = sessionId
      return { data: { id: 'msg_cancelled_missing', sessionID: sessionId, type: 'user' } }
    }
    const message = { id: `msg_u${prompts.length + 1}`, text }
    prompts.push(message)
    const events = recorded('turn')
    const turnEvents = JSON.parse(
      JSON.stringify(events).replaceAll(rootOf(events), sessionId),
    ) as ServerEvent[]
    queueMicrotask(() => server.push(...turnEvents))
    return { data: { id: message.id, sessionID: sessionId, type: 'user' } }
  })
  server.on('POST', /\/interrupt$/, ({ path: reqPath }) => {
    const sessionId = reqPath.split('/')[3]!
    queueMicrotask(() =>
      server.push({
        type: 'session.execution.interrupted',
        data: { sessionID: sessionId },
      }),
    )
    return { data: true }
  })

  const host = await startTestHost({
    fakeAs: ['opencode'],
    programVersions: { opencode: '2.3.2' },
    drivers: { 'opencode-server': driver },
    sessionTimings: { checkpointMs: 10 },
  })
  hosts.push(host)
  const window = host.connect()
  const { id } = await window.request('sessions.create', {
    agentId: 'opencode',
    projectPath: host.project,
  })
  await window.open(id)
  await window.untilStatus(id, 'ready')
  const send = async (text: string) => {
    await window.request('sessions.queue', { sessionId: id, content: [{ type: 'text', text }] })
    await window.until(
      () => said(window.entries(id)).includes(text) && window.summary(id)?.status === 'ready',
    )
  }
  await send('one')

  await window.request('sessions.queue', {
    sessionId: id,
    content: [{ type: 'text', text: 'cancel me' }],
  })
  await vi.waitFor(() => expect(cancelledSession).not.toBeNull())
  await window.request('sessions.cancel', { sessionId: id })
  await window.until(
    () =>
      window.summary(id)?.status === 'ready' &&
      window
        .entries(id)
        .some((entry) => entry.kind === 'turn_end' && entry.stopReason === 'cancelled'),
  )

  const cancelled = entryOf(window, id, 'cancel me')
  await window.request('sessions.rewind', { sessionId: id, entryId: cancelled.id, draft: [] })
  await window.until(() => !said(window.entries(id)).includes('cancel me'))
  expect(said(window.entries(id))).toEqual(['one'])

  await send('two fixed')
  expect(said(window.entries(id))).toEqual(['one', 'two fixed'])
  expect(window.thread(id).session.rewound).toBeNull()
})

/**
 * Scripted Claude Code SDK backed by real JSONL transcript files on disk, supporting
 * zero-output cancellation, partial-output cancellation, and real `forkSession` UUID remapping.
 */
async function scriptedClaude(
  options: {
    configDir?: string
    omitForkedFrom?: boolean
    onPrompt?: (
      query: FakeClaudeSdk['queries'][number],
      input: Parameters<FakeClaudeSdk['script']>[1],
      helpers: {
        writeTranscript: (sessionId: string) => Promise<void>
        recordTurn: (
          sessionId: string,
          userUuid: string,
          text: string,
          replyText: string,
          userContent?: unknown,
        ) => Promise<string>
      },
    ) => void
  } = {},
) {
  const configDir = options.configDir ?? (await tempFolder('kettu-claude-rewind-'))
  if (!options.configDir) extraDirs.push(configDir)
  const projectsDir = path.join(configDir, 'projects', 'test-project')
  const sdkDir = path.join(configDir, 'sdk')
  await mkdir(projectsDir, { recursive: true })
  await mkdir(sdkDir, { recursive: true })
  await writeFile(path.join(sdkDir, 'package.json'), JSON.stringify({ version: '0.3.314' }))
  const sdkEntry = path.join(sdkDir, 'sdk.mjs')

  const sdk = new FakeClaudeSdk()
  const transcripts = new Map<string, TranscriptRecord[]>()
  const forks: { from: string; into: string; upToMessageId?: string }[] = []
  let nextReply = 0
  let nextFork = 0
  let nextCopyUuid = 0

  const writeTranscript = async (sessionId: string): Promise<void> => {
    const records = transcripts.get(sessionId) ?? []
    await writeFile(
      path.join(projectsDir, `${sessionId}.jsonl`),
      records.map((record) => JSON.stringify(record)).join('\n'),
    )
  }

  const recordTurn = async (
    sessionId: string,
    userUuid: string,
    text: string,
    replyText: string,
    userContent?: unknown,
  ): Promise<string> => {
    const list = transcripts.get(sessionId) ?? []
    const lastUuid = (list.at(-1)?.uuid as string | undefined) ?? null
    const replyUuid = `a-${++nextReply}`
    list.push(
      {
        type: 'user',
        uuid: userUuid,
        parentUuid: lastUuid,
        message: { role: 'user', content: userContent ?? [{ type: 'text', text }] },
      },
      {
        type: 'assistant',
        uuid: replyUuid,
        parentUuid: userUuid,
        message: { role: 'assistant', content: [{ type: 'text', text: replyText }] },
      },
    )
    transcripts.set(sessionId, list)
    await writeTranscript(sessionId)
    return replyUuid
  }

  // Real Claude Code rejects resuming a session whose transcript file was never created.
  const origQuery = sdk.query.bind(sdk)
  sdk.query = (params) => {
    const q = origQuery(params)
    const orig = q.initializationResult.bind(q)
    q.initializationResult = async () => {
      if (params.options.resume && !transcripts.has(params.options.resume)) {
        throw new Error(`No conversation found with session ID: ${params.options.resume}`)
      }
      return orig()
    }
    return q
  }

  sdk.forkSession = async (sessionId, forkOptions) => {
    sdk.calls.push({ method: 'forkSession', args: [sessionId, forkOptions] })
    const source = transcripts.get(sessionId) ?? []
    const cutIndex = forkOptions.upToMessageId
      ? source.findIndex((record) => record.uuid === forkOptions.upToMessageId)
      : source.length - 1
    const kept = cutIndex >= 0 ? source.slice(0, cutIndex + 1) : []
    const forkedId = `claude-fork-${++nextFork}`
    const uuidMap = new Map<string, string>()
    const copied: TranscriptRecord[] = kept.map((record) => {
      const oldUuid = String(record.uuid)
      const newUuid = `f${nextFork}-${++nextCopyUuid}`
      uuidMap.set(oldUuid, newUuid)
      const oldParent = typeof record.parentUuid === 'string' ? record.parentUuid : null
      const base: TranscriptRecord = {
        ...record,
        uuid: newUuid,
        parentUuid: oldParent ? (uuidMap.get(oldParent) ?? null) : null,
      }
      if (!options.omitForkedFrom) base.forkedFrom = { sessionId, messageUuid: oldUuid }
      else delete base.forkedFrom
      return base
    })
    transcripts.set(forkedId, copied)
    await writeTranscript(forkedId)
    forks.push({ from: sessionId, into: forkedId, upToMessageId: forkOptions.upToMessageId })
    return { sessionId: forkedId }
  }

  sdk.script = (query, input) => {
    if (options.onPrompt) {
      options.onPrompt(query, input, { writeTranscript, recordTurn })
      return
    }
    const text = promptTextOf(input)
    const replyText = `reply:${text}`
    query.running()
    void recordTurn(query.sessionId, input.uuid, text, replyText, input.message.content).then(
      (replyUuid) => {
        query.emit({
          type: 'assistant',
          message: {
            id: `msg_${replyUuid}`,
            model: 'claude-opus-5',
            content: [{ type: 'text', text: replyText }],
          },
          parent_tool_use_id: null,
          uuid: replyUuid,
          session_id: query.sessionId,
        })
        query.finish()
      },
    )
  }

  const driver: HostedDriver = {
    kind: 'hosted',
    connect: (context) =>
      new ClaudeConnection(
        {
          ...context,
          spec: { ...context.spec, command: sdkEntry },
          env: {
            ...context.env,
            CLAUDE_CONFIG_DIR: configDir,
            CLAUDE_CODE_EXECUTABLE: process.execPath,
          },
          claudeSettingsDir: path.join(configDir, 'settings'),
          spawn: () => new FakeChild() as never,
        },
        async () => sdk,
      ),
  }

  return { configDir, sdk, transcripts, forks, driver, recordTurn, writeTranscript }
}

const fullPromptTextOf = (input: Parameters<FakeClaudeSdk['script']>[1]): string => {
  const content = input.message.content
  return typeof content === 'string'
    ? content
    : content
        .flatMap((block) =>
          block.type === 'text' && 'text' in block && typeof block.text === 'string'
            ? [block.text]
            : [],
        )
        .join('\n')
}

const promptTextOf = (input: Parameters<FakeClaudeSdk['script']>[1]): string =>
  fullPromptTextOf(input).split('\n').at(-1) ?? ''

it('recovers cleanly when editing a zero-output cancelled turn and changing model before resending', async () => {
  let heldCancelQuery: FakeClaudeSdk['queries'][number] | null = null
  const claude = await scriptedClaude({
    onPrompt: (query, input, helpers) => {
      const text = promptTextOf(input)
      if (text === 'two cancelled') {
        // Turn starts running but is cancelled before Claude Code emits output or writes a transcript entry.
        query.running()
        heldCancelQuery = query
        return
      }
      query.running()
      void helpers
        .recordTurn(query.sessionId, input.uuid, text, `reply:${text}`)
        .then((replyUuid) => {
          query.emit({
            type: 'assistant',
            message: {
              id: `msg_${replyUuid}`,
              model: 'claude-opus-5',
              content: [{ type: 'text', text: `reply:${text}` }],
            },
            parent_tool_use_id: null,
            uuid: replyUuid,
            session_id: query.sessionId,
          })
          query.finish()
        })
    },
  })
  claude.sdk.onInterrupt = (query) => {
    query.finish({ terminal_reason: 'aborted_streaming', usage: {} })
  }

  const host = await startTestHost({
    fakeAs: ['claude-code'],
    protocols: { 'claude-code': 'claude-sdk' },
    drivers: { 'claude-sdk': claude.driver },
    sessionTimings: { checkpointMs: 10 },
  })
  hosts.push(host)
  const window = host.connect()
  const { id } = await window.request('sessions.create', {
    agentId: 'claude-code',
    projectPath: host.project,
  })
  await window.open(id)
  await window.untilStatus(id, 'ready')

  const send = async (text: string) => {
    await window.request('sessions.queue', { sessionId: id, content: [{ type: 'text', text }] })
    await window.until(
      () => said(window.entries(id)).includes(text) && window.summary(id)?.status === 'ready',
    )
  }

  await send('one')
  const originalAcpId = window.thread(id).session.acpSessionId!

  // Send a second turn and cancel it before any output or transcript record exists.
  await window.request('sessions.queue', {
    sessionId: id,
    content: [{ type: 'text', text: 'two cancelled' }],
  })
  await vi.waitFor(() => expect(heldCancelQuery).not.toBeNull())
  await window.request('sessions.cancel', { sessionId: id })
  await window.until(
    () =>
      window.summary(id)?.status === 'ready' &&
      window
        .entries(id)
        .some((entry) => entry.kind === 'turn_end' && entry.stopReason === 'cancelled'),
  )

  const cancelled = entryOf(window, id, 'two cancelled')
  await window.request('sessions.rewind', { sessionId: id, entryId: cancelled.id, draft: [] })
  await window.until(() => window.thread(id).session.rewound?.turns === 1)
  expect(said(window.entries(id))).toEqual(['one'])

  // Changing model while rewound must not break recovery on the next send.
  await window.request('sessions.setConfigOption', {
    sessionId: id,
    optionId: 'model',
    value: 'haiku',
  })
  await window.until(
    () =>
      window.thread(id).session.config.find((option) => option.id === 'model')?.value === 'haiku',
  )

  await send('two fixed')
  expect(claude.forks).toEqual([])
  expect(window.thread(id).session.acpSessionId).toBe(originalAcpId)
  expect(window.thread(id).session.rewound).toBeNull()
  expect(said(window.entries(id))).toEqual(['one', 'two fixed'])
  expect(window.thread(id).session.config.find((option) => option.id === 'model')?.value).toBe(
    'haiku',
  )
  expect(
    claude.sdk.last.calls.some((call) => call.method === 'setModel' && call.args[0] === 'haiku'),
  ).toBe(true)
})

it('recovers when editing or putting back a zero-output cancelled first turn without a transcript', async () => {
  let heldCancelQuery: FakeClaudeSdk['queries'][number] | null = null
  const claude = await scriptedClaude({
    onPrompt: (query, input, helpers) => {
      const text = promptTextOf(input)
      if (text === 'first cancelled') {
        query.running()
        heldCancelQuery = query
        return
      }
      query.running()
      void helpers
        .recordTurn(query.sessionId, input.uuid, text, `reply:${text}`)
        .then((replyUuid) => {
          query.emit({
            type: 'assistant',
            message: {
              id: `msg_${replyUuid}`,
              model: 'claude-opus-5',
              content: [{ type: 'text', text: `reply:${text}` }],
            },
            parent_tool_use_id: null,
            uuid: replyUuid,
            session_id: query.sessionId,
          })
          query.finish()
        })
    },
  })
  claude.sdk.onInterrupt = (query) => {
    query.finish({ terminal_reason: 'aborted_streaming', usage: {} })
  }

  const host = await startTestHost({
    fakeAs: ['claude-code'],
    protocols: { 'claude-code': 'claude-sdk' },
    drivers: { 'claude-sdk': claude.driver },
    sessionTimings: { checkpointMs: 10 },
  })
  hosts.push(host)
  const window = host.connect()
  const { id } = await window.request('sessions.create', {
    agentId: 'claude-code',
    projectPath: host.project,
  })
  await window.open(id)
  await window.untilStatus(id, 'ready')

  await window.request('sessions.queue', {
    sessionId: id,
    content: [{ type: 'text', text: 'first cancelled' }],
  })
  await vi.waitFor(() => expect(heldCancelQuery).not.toBeNull())
  await window.request('sessions.cancel', { sessionId: id })
  await window.until(
    () =>
      window.summary(id)?.status === 'ready' &&
      window
        .entries(id)
        .some((entry) => entry.kind === 'turn_end' && entry.stopReason === 'cancelled'),
  )

  // Rewind and putBack leaves the session closed with only [user, turn_end(cancelled)] and no transcript.
  const first = entryOf(window, id, 'first cancelled')
  await window.request('sessions.rewind', { sessionId: id, entryId: first.id, draft: [] })
  await window.request('sessions.putBack', { sessionId: id })
  await window.untilStatus(id, 'closed')

  // Changing model is kept for the next message instead of failing with "No conversation found".
  await window.request('sessions.setConfigOption', {
    sessionId: id,
    optionId: 'model',
    value: 'haiku',
  })
  await window.until(
    () => window.thread(id).session.config.find((o) => o.id === 'model')?.value === 'haiku',
  )
  expect(window.summary(id)?.status).toBe('closed')

  // Editing the cancelled first prompt and resending also succeeds without deadlocking.
  await window.request('sessions.rewind', { sessionId: id, entryId: first.id, draft: [] })
  await window.request('sessions.queue', {
    sessionId: id,
    content: [{ type: 'text', text: 'first fixed' }],
  })
  await window.until(
    () =>
      said(window.entries(id)).includes('first fixed') && window.summary(id)?.status === 'ready',
  )
  expect(said(window.entries(id))).toEqual(['first fixed'])
  expect(window.thread(id).session.rewound).toBeNull()
  expect(window.thread(id).session.config.find((o) => o.id === 'model')?.value).toBe('haiku')
})

it('still fails with rewind.noPoint when a cancelled turn already recorded partial agent or tool output', async () => {
  const modes = ['agent', 'tool'] as const
  for (const mode of modes) {
    let heldQuery: FakeClaudeSdk['queries'][number] | null = null
    const claude = await scriptedClaude({
      onPrompt: (query, input, helpers) => {
        const text = promptTextOf(input)
        if (text === 'two partial') {
          query.running()
          heldQuery = query
          if (mode === 'agent') {
            query.emit({
              type: 'assistant',
              message: {
                id: 'msg_partial_agent',
                model: 'claude-opus-5',
                content: [{ type: 'text', text: 'partial reply before stop' }],
              },
              parent_tool_use_id: null,
              uuid: 'a-partial',
              session_id: query.sessionId,
            })
          } else {
            query.emit({
              type: 'assistant',
              message: {
                id: 'msg_partial_tool',
                model: 'claude-opus-5',
                content: [
                  {
                    type: 'tool_use',
                    id: 'toolu_partial',
                    name: 'Read',
                    input: { file_path: '/repo/README.md' },
                  },
                ],
              },
              parent_tool_use_id: null,
              uuid: 'a-partial-tool',
              session_id: query.sessionId,
            })
          }
          return
        }
        query.running()
        void helpers
          .recordTurn(query.sessionId, input.uuid, text, `reply:${text}`)
          .then((replyUuid) => {
            query.emit({
              type: 'assistant',
              message: {
                id: `msg_${replyUuid}`,
                model: 'claude-opus-5',
                content: [{ type: 'text', text: `reply:${text}` }],
              },
              parent_tool_use_id: null,
              uuid: replyUuid,
              session_id: query.sessionId,
            })
            query.finish()
          })
      },
    })
    claude.sdk.onInterrupt = (query) => {
      query.finish({ terminal_reason: 'aborted_streaming', usage: {} })
    }

    const host = await startTestHost({
      fakeAs: ['claude-code'],
      protocols: { 'claude-code': 'claude-sdk' },
      drivers: { 'claude-sdk': claude.driver },
      sessionTimings: { checkpointMs: 10 },
    })
    hosts.push(host)
    const window = host.connect()
    const { id } = await window.request('sessions.create', {
      agentId: 'claude-code',
      projectPath: host.project,
    })
    await window.open(id)
    await window.untilStatus(id, 'ready')

    await window.request('sessions.queue', {
      sessionId: id,
      content: [{ type: 'text', text: 'one' }],
    })
    await window.until(
      () => said(window.entries(id)).includes('one') && window.summary(id)?.status === 'ready',
    )

    await window.request('sessions.queue', {
      sessionId: id,
      content: [{ type: 'text', text: 'two partial' }],
    })
    await vi.waitFor(() => expect(heldQuery).not.toBeNull())
    await window.untilEntry(id, (entry) => entry.kind === mode)
    await window.request('sessions.cancel', { sessionId: id })
    await window.until(
      () =>
        window.summary(id)?.status === 'ready' &&
        window
          .entries(id)
          .some((entry) => entry.kind === 'turn_end' && entry.stopReason === 'cancelled'),
    )

    const partial = entryOf(window, id, 'two partial')
    await window.request('sessions.rewind', { sessionId: id, entryId: partial.id, draft: [] })
    await window.request('sessions.queue', {
      sessionId: id,
      content: [{ type: 'text', text: 'two replacement' }],
    })
    await window.untilEntry(id, (entry) => entry.kind === 'notice' && entry.severity === 'error')
    const notice = window.entries(id).find((entry) => entry.kind === 'notice')
    expect(notice).toMatchObject({
      description: expect.stringMatching(/no longer has this message.*Restored the earlier turns/i),
    })
    // 自动清除挂起态并恢复已记录的部分产出，避免后续每轮连续失败。
    expect(window.thread(id).session.rewound).toBeNull()
    expect(said(window.entries(id))).toContain('two partial')

    // 后续发送新消息能直接恢复并成功完成。
    await window.request('sessions.queue', {
      sessionId: id,
      content: [{ type: 'text', text: 'three recovered' }],
    })
    await window.until(
      () =>
        said(window.entries(id)).includes('three recovered') &&
        window.summary(id)?.status === 'ready',
    )
  }
})

it('preserves remapped Claude Code agentRefs across consecutive rewinds, restarts, and session forks', async () => {
  dir = await tempFolder('kettu-claude-chained-')
  const claude = await scriptedClaude()

  const startClaudeHost = async () => {
    const host = await startTestHost({
      userDataPath: dir!,
      fakeAs: ['claude-code'],
      programVersions: { 'claude-code': '0.3.314' },
      protocols: { 'claude-code': 'claude-sdk' },
      drivers: { 'claude-sdk': claude.driver },
      sessionTimings: { checkpointMs: 10 },
    })
    hosts.push(host)
    return host
  }

  const host1 = await startClaudeHost()
  const window1 = host1.connect()
  const { id } = await window1.request('sessions.create', {
    agentId: 'claude-code',
    projectPath: host1.project,
  })
  await window1.open(id)
  await window1.untilStatus(id, 'ready')

  const sendOn = async (win: TestPort, sessionId: string, text: string) => {
    await win.request('sessions.queue', { sessionId, content: [{ type: 'text', text }] })
    await win.until(
      () =>
        said(win.entries(sessionId)).includes(text) && win.summary(sessionId)?.status === 'ready',
    )
  }

  await sendOn(window1, id, 'one')
  await sendOn(window1, id, 'two')
  await sendOn(window1, id, 'three')

  const oneRef0 = (entryOf(window1, id, 'one') as Extract<ThreadEntry, { kind: 'user' }>).agentRef!
  const twoRef0 = (entryOf(window1, id, 'two') as Extract<ThreadEntry, { kind: 'user' }>).agentRef!

  // 1) First rewind cuts before 'three' into claude-fork-1 and remaps earlier user agentRefs.
  const three = entryOf(window1, id, 'three')
  await window1.request('sessions.rewind', { sessionId: id, entryId: three.id, draft: [] })
  await sendOn(window1, id, 'three v2')
  expect(claude.forks).toHaveLength(1)
  expect(window1.thread(id).session.acpSessionId).toBe('claude-fork-1')
  const oneRef1 = (entryOf(window1, id, 'one') as Extract<ThreadEntry, { kind: 'user' }>).agentRef!
  const twoRef1 = (entryOf(window1, id, 'two') as Extract<ThreadEntry, { kind: 'user' }>).agentRef!
  expect(oneRef1).not.toBe(oneRef0)
  expect(twoRef1).not.toBe(twoRef0)

  // Wait for checkpoint to persist remapped refs to SQLite, then restart the host.
  await host1.stop()
  hosts.splice(0)

  const host2 = await startClaudeHost()
  const window2 = host2.connect()
  await window2.request('agents.list', undefined)
  const reopened = await window2.open(id)
  expect(
    (
      reopened.entries.find((entry) => textOf(entry) === 'one') as Extract<
        ThreadEntry,
        { kind: 'user' }
      >
    ).agentRef,
  ).toBe(oneRef1)
  expect(
    (
      reopened.entries.find((entry) => textOf(entry) === 'two') as Extract<
        ThreadEntry,
        { kind: 'user' }
      >
    ).agentRef,
  ).toBe(twoRef1)

  // 2) Second consecutive rewind cuts before 'two' into claude-fork-2 using the persisted remapped ref.
  const twoAfterRestart = entryOf(window2, id, 'two')
  await window2.request('sessions.rewind', {
    sessionId: id,
    entryId: twoAfterRestart.id,
    draft: [],
  })
  await sendOn(window2, id, 'two v2')
  expect(claude.forks).toHaveLength(2)
  expect(window2.thread(id).session.acpSessionId).toBe('claude-fork-2')
  expect(said(window2.entries(id))).toEqual(['one', 'two v2'])
  const oneRef2 = (entryOf(window2, id, 'one') as Extract<ThreadEntry, { kind: 'user' }>).agentRef!
  expect(oneRef2).not.toBe(oneRef1)

  // 3) Forking the session also remaps copied user agentRefs so subsequent rewinds in the fork succeed.
  const forked = await window2.request('sessions.fork', { sessionId: id })
  const openedFork = await window2.open(forked.id)
  const forkOneRef = (
    openedFork.entries.find((entry) => textOf(entry) === 'one') as Extract<
      ThreadEntry,
      { kind: 'user' }
    >
  ).agentRef!
  const forkTwo = openedFork.entries.find((entry) => textOf(entry) === 'two v2') as Extract<
    ThreadEntry,
    { kind: 'user' }
  >
  expect(forkOneRef).not.toBe(oneRef2)
  expect(forkTwo.agentRef).toBeTruthy()
  expect(forkTwo.agentRef).not.toBe(
    (entryOf(window2, id, 'two v2') as Extract<ThreadEntry, { kind: 'user' }>).agentRef,
  )

  await window2.request('sessions.rewind', { sessionId: forked.id, entryId: forkTwo.id, draft: [] })
  await sendOn(window2, forked.id, 'two v3 in fork')
  expect(said(window2.entries(forked.id))).toEqual(['one', 'two v3 in fork'])
  expect(window2.thread(forked.id).session.rewound).toBeNull()
})

it('unsticks a wedged Claude parallel session when interrupt hangs, tears down the hung query, and recovers on retry', async () => {
  const hungQueries: FakeClaudeSdk['queries'][number][] = []
  const receivedPrompts: { sessionId: string; text: string }[] = []
  const claude = await scriptedClaude({
    onPrompt: (query, input, helpers) => {
      const text = promptTextOf(input)
      receivedPrompts.push({ sessionId: query.sessionId, text: fullPromptTextOf(input) })
      if (text === 'hang forever') {
        query.running()
        hungQueries.push(query)
        // Stream partial work then stall without finishing or writing a transcript file.
        query.emit({
          type: 'assistant',
          message: {
            id: 'msg_hang_partial',
            model: 'claude-opus-5',
            content: [{ type: 'text', text: 'Working on task B...' }],
          },
          parent_tool_use_id: null,
          uuid: 'u-hang-partial',
          session_id: query.sessionId,
        })
        return
      }
      query.running()
      const replyText = `reply:${text}`
      void helpers.recordTurn(query.sessionId, input.uuid, text, replyText).then((replyUuid) => {
        query.emit({
          type: 'assistant',
          message: {
            id: `msg_${replyUuid}`,
            model: 'claude-opus-5',
            content: [{ type: 'text', text: replyText }],
          },
          parent_tool_use_id: null,
          uuid: replyUuid,
          session_id: query.sessionId,
        })
        query.finish()
      })
    },
  })
  // Simulate a wedged Claude CLI that never responds to the SDK `interrupt` control request.
  claude.sdk.onInterrupt = (query) => {
    if (hungQueries.includes(query)) return new Promise<void>(() => {})
    query.finish({ terminal_reason: 'aborted_streaming', usage: {} })
  }

  const host = await startTestHost({
    fakeAs: ['claude-code'],
    protocols: { 'claude-code': 'claude-sdk' },
    drivers: { 'claude-sdk': claude.driver },
    sessionTimings: { cancelFallbackMs: 80, checkpointMs: 10 },
  })
  hosts.push(host)
  const window = host.connect()

  // Run two parallel Claude sessions A and B at the same time.
  const sessionA = await window.request('sessions.create', {
    agentId: 'claude-code',
    projectPath: host.project,
  })
  const sessionB = await window.request('sessions.create', {
    agentId: 'claude-code',
    projectPath: host.project,
  })
  await window.open(sessionA.id)
  await window.open(sessionB.id)
  await window.untilStatus(sessionA.id, 'ready')
  await window.untilStatus(sessionB.id, 'ready')

  await window.request('sessions.queue', {
    sessionId: sessionA.id,
    content: [{ type: 'text', text: 'task A' }],
  })
  await window.request('sessions.queue', {
    sessionId: sessionB.id,
    content: [{ type: 'text', text: 'hang forever' }],
  })

  // Session A finishes normally while Session B streams partial text and stalls.
  await window.until(
    () =>
      said(window.entries(sessionA.id)).includes('task A') &&
      window.summary(sessionA.id)?.status === 'ready',
  )
  await window.untilEntry(sessionB.id, (entry) => entry.kind === 'agent')
  expect(hungQueries).toHaveLength(1)
  const wedgedQuery = hungQueries[0]!

  // Stopping Session B must NOT hang even though query.interrupt() never resolves.
  await window.request('sessions.cancel', { sessionId: sessionB.id })
  await window.until(
    () =>
      window.summary(sessionB.id)?.status === 'ready' &&
      window
        .entries(sessionB.id)
        .some((entry) => entry.kind === 'turn_end' && entry.stopReason === 'cancelled'),
  )
  // The unresponsive Claude query is torn down so the session is never stranded on `turnRunning`.
  expect(wedgedQuery.closed).toBe(true)

  // Follow-up on Session B renews cleanly (old session never flushed a transcript) and carries
  // Session B's earlier work from Kettu's thread without duplicating the new message.
  await window.request('sessions.queue', {
    sessionId: sessionB.id,
    content: [{ type: 'text', text: 'continue B' }],
  })
  await window.until(
    () =>
      said(window.entries(sessionB.id)).includes('continue B') &&
      window.summary(sessionB.id)?.status === 'ready',
  )
  const lastPrompt = receivedPrompts.at(-1)!
  expect(lastPrompt.sessionId).not.toBe(wedgedQuery.sessionId)
  expect(lastPrompt.text).toContain('<earlier_conversation>')
  expect(lastPrompt.text).toContain('hang forever')
  expect(lastPrompt.text).toContain('Working on task B...')
  expect(lastPrompt.text.match(/continue B/g)).toHaveLength(1)

  // Parallel Session A remains completely unaffected and keeps answering.
  await window.request('sessions.queue', {
    sessionId: sessionA.id,
    content: [{ type: 'text', text: 'task A2' }],
  })
  await window.until(
    () =>
      said(window.entries(sessionA.id)).includes('task A2') &&
      window.summary(sessionA.id)?.status === 'ready',
  )
})

it('resets cancelRequested when connection.cancel rejects so a second Stop attempt succeeds', async () => {
  let interruptAttempts = 0
  let heldQuery: FakeClaudeSdk['queries'][number] | null = null
  const claude = await scriptedClaude({
    onPrompt: (query) => {
      query.running()
      heldQuery = query
    },
  })
  claude.sdk.onInterrupt = (query) => {
    interruptAttempts += 1
    if (interruptAttempts === 1) return Promise.reject(new Error('transient interrupt error'))
    query.finish({ terminal_reason: 'aborted_streaming', usage: {} })
  }

  const host = await startTestHost({
    fakeAs: ['claude-code'],
    protocols: { 'claude-code': 'claude-sdk' },
    drivers: { 'claude-sdk': claude.driver },
    sessionTimings: { cancelFallbackMs: 5_000, checkpointMs: 10 },
  })
  hosts.push(host)
  const window = host.connect()
  const { id } = await window.request('sessions.create', {
    agentId: 'claude-code',
    projectPath: host.project,
  })
  await window.open(id)
  await window.untilStatus(id, 'ready')
  await window.request('sessions.queue', {
    sessionId: id,
    content: [{ type: 'text', text: 'slow turn' }],
  })
  await vi.waitFor(() => expect(heldQuery).not.toBeNull())

  await expect(window.request('sessions.cancel', { sessionId: id })).rejects.toThrow(
    /transient interrupt error/,
  )
  // Second Stop attempt must actually invoke interrupt() again instead of returning early.
  await window.request('sessions.cancel', { sessionId: id })
  await window.until(
    () =>
      window.summary(id)?.status === 'ready' &&
      window
        .entries(id)
        .some((entry) => entry.kind === 'turn_end' && entry.stopReason === 'cancelled'),
  )
  expect(interruptAttempts).toBe(2)
})

it('unblocks a pending Claude canUseTool request immediately on sessions.cancel even when interrupt waits on it', async () => {
  let permissionDecision: Awaited<
    ReturnType<NonNullable<FakeClaudeSdk['last']['options']['canUseTool']>>
  > | null = null
  let releaseInterrupt: (() => void) | null = null
  const claude = await scriptedClaude({
    onPrompt: (query) => {
      query.running()
      void query.options.canUseTool!(
        'Bash',
        { command: 'echo hi' },
        { signal: new AbortController().signal, toolUseID: 'tu_cancel_perm' },
      ).then((decision) => {
        permissionDecision = decision
        releaseInterrupt?.()
        query.finish({ terminal_reason: 'aborted_tools', usage: {} })
      })
    },
  })
  claude.sdk.onInterrupt = () =>
    new Promise<void>((resolve) => {
      if (permissionDecision) resolve()
      else releaseInterrupt = resolve
    })

  const host = await startTestHost({
    fakeAs: ['claude-code'],
    protocols: { 'claude-code': 'claude-sdk' },
    drivers: { 'claude-sdk': claude.driver },
    sessionTimings: { cancelFallbackMs: 5_000, checkpointMs: 10 },
  })
  hosts.push(host)
  const window = host.connect()
  const { id } = await window.request('sessions.create', {
    agentId: 'claude-code',
    projectPath: host.project,
  })
  await window.open(id)
  await window.untilStatus(id, 'ready')
  await window.request('sessions.queue', {
    sessionId: id,
    content: [{ type: 'text', text: 'run gated bash' }],
  })
  await window.untilStatus(id, 'awaiting_permission')

  await window.request('sessions.cancel', { sessionId: id })
  await window.until(
    () =>
      window.summary(id)?.status === 'ready' &&
      window
        .entries(id)
        .some((entry) => entry.kind === 'turn_end' && entry.stopReason === 'cancelled'),
  )

  expect(permissionDecision).toEqual({
    behavior: 'deny',
    message: 'The user cancelled this prompt.',
    interrupt: true,
    toolUseID: 'tu_cancel_perm',
  })
  expect(window.entries(id).some((entry) => entry.kind === 'notice')).toBe(false)
  expect(claude.sdk.last.closed).toBe(false)
})

it('recovers a multi-turn Claude session with carried context and preserved model when its transcript vanishes', async () => {
  dir = await tempFolder('kettu-claude-lost-history-')
  const received: { sessionId: string; text: string }[] = []
  const claude = await scriptedClaude({
    onPrompt: (query, input, helpers) => {
      const text = promptTextOf(input)
      received.push({ sessionId: query.sessionId, text: fullPromptTextOf(input) })
      query.running()
      const replyText = `reply:${text}`
      void helpers.recordTurn(query.sessionId, input.uuid, text, replyText).then((replyUuid) => {
        query.emit({
          type: 'assistant',
          message: {
            id: `msg_${replyUuid}`,
            model: 'claude-opus-5',
            content: [{ type: 'text', text: replyText }],
          },
          parent_tool_use_id: null,
          uuid: replyUuid,
          session_id: query.sessionId,
        })
        query.finish()
      })
    },
  })

  const startHost = async () => {
    const host = await startTestHost({
      userDataPath: dir!,
      fakeAs: ['claude-code'],
      programVersions: { 'claude-code': '0.3.314' },
      protocols: { 'claude-code': 'claude-sdk' },
      drivers: { 'claude-sdk': claude.driver },
      sessionTimings: { checkpointMs: 10 },
    })
    hosts.push(host)
    return host
  }

  const host1 = await startHost()
  const window1 = host1.connect()
  const { id } = await window1.request('sessions.create', {
    agentId: 'claude-code',
    projectPath: host1.project,
  })
  await window1.open(id)
  await window1.untilStatus(id, 'ready')
  await window1.request('sessions.setConfigOption', {
    sessionId: id,
    optionId: 'model',
    value: 'haiku',
  })
  await window1.request('sessions.queue', {
    sessionId: id,
    content: [{ type: 'text', text: 'turn one question' }],
  })
  await window1.until(
    () =>
      said(window1.entries(id)).includes('turn one question') &&
      window1.summary(id)?.status === 'ready',
  )
  const originalAcpId = window1.thread(id).session.acpSessionId!
  await host1.stop()
  hosts.splice(0)

  // Simulate Claude Code losing the session's transcript file on disk.
  claude.transcripts.delete(originalAcpId)

  const host2 = await startHost()
  const window2 = host2.connect()
  await window2.request('agents.list', undefined)
  await window2.open(id)
  await window2.request('sessions.queue', {
    sessionId: id,
    content: [{ type: 'text', text: 'turn two follow-up' }],
  })
  await window2.until(
    () =>
      said(window2.entries(id)).includes('turn two follow-up') &&
      window2.summary(id)?.status === 'ready',
  )

  const resumed = received.at(-1)!
  expect(resumed.sessionId).not.toBe(originalAcpId)
  expect(resumed.text).toContain('<earlier_conversation>')
  expect(resumed.text).toContain('turn one question')
  expect(resumed.text).toContain('reply:turn one question')
  expect(resumed.text.match(/turn two follow-up/g)).toHaveLength(1)
  expect(window2.thread(id).session.config.find((option) => option.id === 'model')?.value).toBe(
    'haiku',
  )
})

it('recovers editing the first turn when it streamed partial output before stopping without a transcript', async () => {
  let heldQuery: FakeClaudeSdk['queries'][number] | null = null
  const claude = await scriptedClaude({
    onPrompt: (query, input, helpers) => {
      const text = promptTextOf(input)
      if (text === 'first partial') {
        query.running()
        heldQuery = query
        query.emit({
          type: 'assistant',
          message: {
            id: 'msg_first_partial',
            model: 'claude-opus-5',
            content: [{ type: 'text', text: 'partial output before stop' }],
          },
          parent_tool_use_id: null,
          uuid: 'a-first-partial',
          session_id: query.sessionId,
        })
        return
      }
      query.running()
      const replyText = `reply:${text}`
      void helpers.recordTurn(query.sessionId, input.uuid, text, replyText).then((replyUuid) => {
        query.emit({
          type: 'assistant',
          message: {
            id: `msg_${replyUuid}`,
            model: 'claude-opus-5',
            content: [{ type: 'text', text: replyText }],
          },
          parent_tool_use_id: null,
          uuid: replyUuid,
          session_id: query.sessionId,
        })
        query.finish()
      })
    },
  })
  claude.sdk.onInterrupt = (query) => {
    query.finish({ terminal_reason: 'aborted_streaming', usage: {} })
  }

  const host = await startTestHost({
    fakeAs: ['claude-code'],
    protocols: { 'claude-code': 'claude-sdk' },
    drivers: { 'claude-sdk': claude.driver },
    sessionTimings: { checkpointMs: 10 },
  })
  hosts.push(host)
  const window = host.connect()
  const { id } = await window.request('sessions.create', {
    agentId: 'claude-code',
    projectPath: host.project,
  })
  await window.open(id)
  await window.untilStatus(id, 'ready')

  await window.request('sessions.queue', {
    sessionId: id,
    content: [{ type: 'text', text: 'first partial' }],
  })
  await vi.waitFor(() => expect(heldQuery).not.toBeNull())
  await window.untilEntry(id, (entry) => entry.kind === 'agent')
  await window.request('sessions.cancel', { sessionId: id })
  await window.until(
    () =>
      window.summary(id)?.status === 'ready' &&
      window
        .entries(id)
        .some((entry) => entry.kind === 'turn_end' && entry.stopReason === 'cancelled'),
  )

  const first = entryOf(window, id, 'first partial')
  await window.request('sessions.rewind', { sessionId: id, entryId: first.id, draft: [] })
  await window.request('sessions.queue', {
    sessionId: id,
    content: [{ type: 'text', text: 'first retried cleanly' }],
  })
  await window.until(
    () =>
      said(window.entries(id)).includes('first retried cleanly') &&
      window.summary(id)?.status === 'ready',
  )
  expect(said(window.entries(id))).toEqual(['first retried cleanly'])
  expect(window.thread(id).session.rewound).toBeNull()
})

it('rewinds image-only and text-plus-image prompts in a forked Claude Code session without forkedFrom metadata', async () => {
  const claude = await scriptedClaude({ omitForkedFrom: true })
  const host = await startTestHost({
    fakeAs: ['claude-code'],
    protocols: { 'claude-code': 'claude-sdk' },
    drivers: { 'claude-sdk': claude.driver },
    sessionTimings: { checkpointMs: 10 },
  })
  hosts.push(host)
  const window = host.connect()
  const { id } = await window.request('sessions.create', {
    agentId: 'claude-code',
    projectPath: host.project,
  })
  await window.open(id)
  await window.untilStatus(id, 'ready')

  const pngBase64 =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII='
  const imageRef = {
    type: 'ref' as const,
    ref: { kind: 'image' as const, mimeType: 'image/png', data: pngBase64 },
  }

  // 1) 发送文本、纯图片（无文字）、图文混合三轮消息。
  await window.request('sessions.queue', {
    sessionId: id,
    content: [{ type: 'text', text: 'one' }],
  })
  await window.until(
    () => said(window.entries(id)).includes('one') && window.summary(id)?.status === 'ready',
  )

  const countBeforeImage = window.entries(id).filter((e) => e.kind === 'user').length
  await window.request('sessions.queue', {
    sessionId: id,
    content: [imageRef],
  })
  await window.until(
    () =>
      window.entries(id).filter((e) => e.kind === 'user').length === countBeforeImage + 1 &&
      window.summary(id)?.status === 'ready',
  )

  await window.request('sessions.queue', {
    sessionId: id,
    content: [{ type: 'text', text: 'camera check' }, imageRef],
  })
  await window.until(
    () =>
      said(window.entries(id)).includes('camera check') && window.summary(id)?.status === 'ready',
  )

  // 2) Fork 会话（底层 fork transcript 故意省略 forkedFrom），验证图文与纯图片消息均能顺利 rewind。
  const forked = await window.request('sessions.fork', { sessionId: id })
  const openedFork = await window.open(forked.id)
  const forkUsers = openedFork.entries.filter(
    (entry): entry is Extract<ThreadEntry, { kind: 'user' }> => entry.kind === 'user',
  )
  expect(forkUsers).toHaveLength(3)
  const imageOnlyEntry = forkUsers[1]!
  const mixedEntry = forkUsers[2]!

  // 3) 先回退并重发图文混合消息。
  await window.request('sessions.rewind', {
    sessionId: forked.id,
    entryId: mixedEntry.id,
    draft: [],
  })
  await window.request('sessions.queue', {
    sessionId: forked.id,
    content: [{ type: 'text', text: 'camera check v2' }, imageRef],
  })
  await window.until(
    () =>
      said(window.entries(forked.id)).includes('camera check v2') &&
      window.summary(forked.id)?.status === 'ready',
  )
  expect(window.thread(forked.id).session.rewound).toBeNull()

  // 4) 再回退纯图片消息（即使人为清空其 agentRef 模拟老版本/导入记录，也应通过序号兜底精准回退）。
  const currentForkUsers = window
    .entries(forked.id)
    .filter((entry): entry is Extract<ThreadEntry, { kind: 'user' }> => entry.kind === 'user')
  expect(currentForkUsers[1]?.id).toBe(imageOnlyEntry.id)
  // 删除当前 fork transcript 中所有 forkedFrom 字段已由 omitForkedFrom 保证；同时把该条消息的
  // transcript uuid 改成不等于 agentRef，强制走无文本纯图片序号回退路径。
  const activeAcpId = window.thread(forked.id).session.acpSessionId!
  const records = claude.transcripts.get(activeAcpId)!
  for (const record of records) {
    if (record.type === 'user' && record.uuid === currentForkUsers[1]!.agentRef) {
      const oldUuid = String(record.uuid)
      record.uuid = 'rewritten-image-uuid'
      for (const next of records) {
        if (next.parentUuid === oldUuid) next.parentUuid = 'rewritten-image-uuid'
      }
    }
  }
  await claude.writeTranscript(activeAcpId)

  const userTextsOf = (entries: ThreadEntry[]) =>
    entries
      .filter((entry): entry is Extract<ThreadEntry, { kind: 'user' }> => entry.kind === 'user')
      .map((entry) =>
        entry.content.flatMap((part) => (part.type === 'text' ? [part.text] : [])).join('\n'),
      )

  await window.request('sessions.rewind', {
    sessionId: forked.id,
    entryId: imageOnlyEntry.id,
    draft: [],
  })
  await window.request('sessions.queue', {
    sessionId: forked.id,
    content: [imageRef, { type: 'text', text: 'image replaced' }],
  })
  await window.until(
    () =>
      userTextsOf(window.entries(forked.id)).includes('image replaced') &&
      window.summary(forked.id)?.status === 'ready',
  )
  expect(window.thread(forked.id).session.rewound).toBeNull()
  expect(userTextsOf(window.entries(forked.id))).toEqual(['one', 'image replaced'])
})

it('clears bad Claude rewind state and lets subsequent messages succeed when jsonl truly drops the target prompt', async () => {
  const claude = await scriptedClaude()
  const host = await startTestHost({
    fakeAs: ['claude-code'],
    protocols: { 'claude-code': 'claude-sdk' },
    drivers: { 'claude-sdk': claude.driver },
    sessionTimings: { checkpointMs: 10 },
  })
  hosts.push(host)
  const window = host.connect()
  const { id } = await window.request('sessions.create', {
    agentId: 'claude-code',
    projectPath: host.project,
  })
  await window.open(id)
  await window.untilStatus(id, 'ready')

  const send = async (text: string) => {
    await window.request('sessions.queue', { sessionId: id, content: [{ type: 'text', text }] })
    await window.until(
      () => said(window.entries(id)).includes(text) && window.summary(id)?.status === 'ready',
    )
  }

  await send('one')
  await send('two')

  // 模拟底层 jsonl 确实丢失了第二轮记录（仅剩第一轮），强制触发真实 RewindPointMissingError。
  const acpId = window.thread(id).session.acpSessionId!
  const records = claude.transcripts.get(acpId)!
  claude.transcripts.set(acpId, records.slice(0, 2))
  await claude.writeTranscript(acpId)

  const two = entryOf(window, id, 'two')
  await window.request('sessions.rewind', { sessionId: id, entryId: two.id, draft: [] })
  await window.until(() => window.thread(id).session.rewound?.turns === 1)

  await window.request('sessions.queue', {
    sessionId: id,
    content: [{ type: 'text', text: 'two edited' }],
  })
  await window.untilEntry(id, (entry) => entry.kind === 'notice' && entry.severity === 'error')
  const errorNotice = window.entries(id).find((entry) => entry.kind === 'notice')
  expect(errorNotice).toMatchObject({
    description: expect.stringMatching(/no longer has this message.*Restored the earlier turns/i),
  })
  // 坏回退挂起态已被清除且原对话已恢复，不再卡死会话。
  expect(window.thread(id).session.rewound).toBeNull()
  expect(said(window.entries(id))).toContain('two')

  // 后续继续发送新消息可以直接成功，不会再反复触发 rewind.noPoint。
  await send('three continues')
  expect(said(window.entries(id))).toContain('three continues')
  expect(window.entries(id).filter((entry) => entry.kind === 'notice')).toHaveLength(1)
})

it('preserves Claude Code Fable 5.2 model and effort across rewind instead of reverting to Haiku 5.5 / Xhigh (#5838)', async () => {
  const ALL_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'] as const
  const claude = await scriptedClaude()
  // User settings default to Haiku 5.5 + Xhigh; session explicitly uses Fable 5.2 + medium.
  claude.sdk.settings = { model: 'haiku', effortLevel: 'xhigh' }
  claude.sdk.init = {
    commands: [],
    models: [
      {
        value: 'default',
        resolvedModel: 'claude-haiku-5-5',
        displayName: 'Default (recommended)',
        description: 'Haiku 5.5',
        supportsEffort: true,
        supportedEffortLevels: [...ALL_LEVELS],
      },
      {
        value: 'haiku',
        resolvedModel: 'claude-haiku-5-5',
        displayName: 'Haiku 5.5',
        description: 'Fastest',
        supportsEffort: true,
        supportedEffortLevels: [...ALL_LEVELS],
      },
      {
        value: 'fable',
        resolvedModel: 'claude-fable-5-2',
        displayName: 'Fable 5.2',
        description: 'Strongest',
        supportsEffort: true,
        supportedEffortLevels: [...ALL_LEVELS],
      },
    ],
    account: { email: 'ada@example.com', subscriptionType: 'max', apiProvider: 'firstParty' },
    fast_mode_state: 'off',
  }

  const host = await startTestHost({
    fakeAs: ['claude-code'],
    protocols: { 'claude-code': 'claude-sdk' },
    drivers: { 'claude-sdk': claude.driver },
    sessionTimings: { checkpointMs: 10 },
  })
  hosts.push(host)
  const window = host.connect()
  const { id } = await window.request('sessions.create', {
    agentId: 'claude-code',
    projectPath: host.project,
    options: { model: 'fable', effort: 'medium' },
  })
  await window.open(id)
  await window.untilStatus(id, 'ready')

  const modelOf = () => window.thread(id).session.config.find((o) => o.id === 'model')
  const effortOf = () => window.thread(id).session.config.find((o) => o.id === 'effort')
  expect(modelOf()?.value).toBe('fable')
  expect(effortOf()?.value).toBe('medium')

  const send = async (text: string) => {
    await window.request('sessions.queue', { sessionId: id, content: [{ type: 'text', text }] })
    await window.until(
      () => said(window.entries(id)).includes(text) && window.summary(id)?.status === 'ready',
    )
  }

  await send('first prompt')
  await send('second prompt')

  // Simulate Claude CLI reopening with full model id `claude-fable-5-2` instead of alias `fable`.
  claude.sdk.init = {
    ...claude.sdk.init,
    models: [
      {
        value: 'default',
        resolvedModel: 'claude-haiku-5-5',
        displayName: 'Default (recommended)',
        description: 'Haiku 5.5',
        supportsEffort: true,
        supportedEffortLevels: [...ALL_LEVELS],
      },
      {
        value: 'haiku',
        resolvedModel: 'claude-haiku-5-5',
        displayName: 'Haiku 5.5',
        description: 'Fastest',
        supportsEffort: true,
        supportedEffortLevels: [...ALL_LEVELS],
      },
      {
        value: 'claude-fable-5-2',
        displayName: 'Fable 5.2',
        description: 'Strongest',
        supportsEffort: true,
        supportedEffortLevels: [...ALL_LEVELS],
      },
    ],
  }

  // 1. Rewind to prompt #2 (forked resume) and resend: must preserve Fable 5.2 + medium.
  const second = entryOf(window, id, 'second prompt')
  await window.request('sessions.rewind', { sessionId: id, entryId: second.id, draft: [] })
  await window.until(() => window.thread(id).session.rewound?.turns === 1)
  await send('second edited')

  expect(modelOf()?.value).toBe('claude-fable-5-2')
  expect(modelOf()?.choices?.find((c) => c.value === 'claude-fable-5-2')?.name).toBe('Fable 5.2')
  expect(modelOf()?.choices?.some((c) => c.name === 'fable')).toBe(false)
  expect(effortOf()?.value).toBe('medium')
  expect(
    claude.sdk.last.calls.some(
      (call) => call.method === 'setModel' && call.args[0] === 'claude-fable-5-2',
    ),
  ).toBe(true)

  // 2. Rewind to prompt #1 (renewed fresh session) and resend: must also preserve Fable 5.2 + medium.
  const first = entryOf(window, id, 'first prompt')
  await window.request('sessions.rewind', { sessionId: id, entryId: first.id, draft: [] })
  await window.until(() => window.thread(id).session.rewound?.turns === 2)
  await send('first edited')

  expect(modelOf()?.value).toBe('claude-fable-5-2')
  expect(effortOf()?.value).toBe('medium')
  expect(
    claude.sdk.last.calls.some(
      (call) => call.method === 'setModel' && call.args[0] === 'claude-fable-5-2',
    ),
  ).toBe(true)
})

it('resolves first click on alias fable while closed/rewound to Fable 5.2 without lowercase fable (#5838)', async () => {
  const ALL_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'] as const
  const claude = await scriptedClaude()
  claude.sdk.settings = { model: 'haiku', effortLevel: 'xhigh' }
  claude.sdk.init = {
    commands: [],
    models: [
      {
        value: 'haiku',
        resolvedModel: 'claude-haiku-5-5',
        displayName: 'Haiku 5.5',
        description: 'Fastest',
        supportsEffort: true,
        supportedEffortLevels: [...ALL_LEVELS],
      },
      {
        value: 'fable',
        resolvedModel: 'claude-fable-5-2',
        displayName: 'Fable 5.2',
        description: 'Strongest',
        supportsEffort: true,
        supportedEffortLevels: [...ALL_LEVELS],
      },
    ],
    account: { email: 'ada@example.com', subscriptionType: 'max', apiProvider: 'firstParty' },
    fast_mode_state: 'off',
  }

  const host = await startTestHost({
    fakeAs: ['claude-code'],
    protocols: { 'claude-code': 'claude-sdk' },
    drivers: { 'claude-sdk': claude.driver },
    sessionTimings: { checkpointMs: 10 },
  })
  hosts.push(host)
  const window = host.connect()
  const { id } = await window.request('sessions.create', {
    agentId: 'claude-code',
    projectPath: host.project,
  })
  await window.open(id)
  await window.untilStatus(id, 'ready')

  await window.request('sessions.queue', {
    sessionId: id,
    content: [{ type: 'text', text: 'initial turn' }],
  })
  await window.until(
    () =>
      said(window.entries(id)).includes('initial turn') && window.summary(id)?.status === 'ready',
  )

  const initial = entryOf(window, id, 'initial turn')
  await window.request('sessions.rewind', { sessionId: id, entryId: initial.id, draft: [] })
  await window.until(() => window.thread(id).session.rewound?.turns === 1)

  // Reopened process now lists `claude-fable-5-2` instead of alias `fable`, while the closed
  // composer menu still displays pre-attach choice `fable` (Fable 5.2).
  claude.sdk.init = {
    ...claude.sdk.init,
    models: [
      {
        value: 'haiku',
        resolvedModel: 'claude-haiku-5-5',
        displayName: 'Haiku 5.5',
        description: 'Fastest',
        supportsEffort: true,
        supportedEffortLevels: [...ALL_LEVELS],
      },
      {
        value: 'claude-fable-5-2',
        displayName: 'Fable 5.2',
        description: 'Strongest',
        supportsEffort: true,
        supportedEffortLevels: [...ALL_LEVELS],
      },
    ],
  }

  // The click sends pre-attach value 'fable', which is kept; the next message opens the session and
  // the host must resolve it to 'claude-fable-5-2'.
  await window.request('sessions.setConfigOption', {
    sessionId: id,
    optionId: 'model',
    value: 'fable',
  })
  await window.request('sessions.queue', {
    sessionId: id,
    content: [{ type: 'text', text: 'on the other model' }],
  })
  await window.until(
    () =>
      window.thread(id).session.config.find((o) => o.id === 'model')?.value === 'claude-fable-5-2',
  )
  const modelOpt = window.thread(id).session.config.find((o) => o.id === 'model')
  expect(modelOpt?.value).toBe('claude-fable-5-2')
  expect(modelOpt?.choices?.find((c) => c.value === 'claude-fable-5-2')?.name).toBe('Fable 5.2')
  expect(modelOpt?.choices?.some((c) => c.value === 'fable' || c.name === 'fable')).toBe(false)
  expect(
    claude.sdk.last.calls.some(
      (call) => call.method === 'setModel' && call.args[0] === 'claude-fable-5-2',
    ),
  ).toBe(true)
})

it('preserves concrete Fable 5.2 across rewind when default drifted to Haiku 5.5 (#5838)', async () => {
  const ALL_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'] as const
  const claude = await scriptedClaude()
  // Initially default resolves to Fable 5.2 (medium).
  claude.sdk.init = {
    commands: [],
    models: [
      {
        value: 'default',
        resolvedModel: 'claude-fable-5-2',
        displayName: 'Default (recommended)',
        description: 'Fable 5.2',
        supportsEffort: true,
        supportedEffortLevels: [...ALL_LEVELS],
      },
      {
        value: 'fable',
        resolvedModel: 'claude-fable-5-2',
        displayName: 'Fable 5.2',
        description: 'Strongest',
        supportsEffort: true,
        supportedEffortLevels: [...ALL_LEVELS],
      },
      {
        value: 'haiku',
        resolvedModel: 'claude-haiku-5-5',
        displayName: 'Haiku 5.5',
        description: 'Fastest',
        supportsEffort: true,
        supportedEffortLevels: [...ALL_LEVELS],
      },
    ],
    account: { email: 'ada@example.com', subscriptionType: 'max', apiProvider: 'firstParty' },
    fast_mode_state: 'off',
  }

  const host = await startTestHost({
    fakeAs: ['claude-code'],
    protocols: { 'claude-code': 'claude-sdk' },
    drivers: { 'claude-sdk': claude.driver },
    sessionTimings: { checkpointMs: 10 },
  })
  hosts.push(host)
  const window = host.connect()
  const { id } = await window.request('sessions.create', {
    agentId: 'claude-code',
    projectPath: host.project,
  })
  await window.open(id)
  await window.untilStatus(id, 'ready')

  const send = async (text: string) => {
    await window.request('sessions.queue', { sessionId: id, content: [{ type: 'text', text }] })
    await window.until(
      () => said(window.entries(id)).includes(text) && window.summary(id)?.status === 'ready',
    )
  }

  await send('turn one')
  await send('turn two')

  // Before rewind re-attaches, default drifts to Haiku 5.5 + Xhigh.
  claude.sdk.settings = { effortLevel: 'xhigh' }
  claude.sdk.init = {
    ...claude.sdk.init,
    models: [
      {
        value: 'default',
        resolvedModel: 'claude-haiku-5-5',
        displayName: 'Default (recommended)',
        description: 'Haiku 5.5',
        supportsEffort: true,
        supportedEffortLevels: [...ALL_LEVELS],
      },
      {
        value: 'haiku',
        resolvedModel: 'claude-haiku-5-5',
        displayName: 'Haiku 5.5',
        description: 'Fastest',
        supportsEffort: true,
        supportedEffortLevels: [...ALL_LEVELS],
      },
      {
        value: 'claude-fable-5-2',
        displayName: 'Fable 5.2',
        description: 'Strongest',
        supportsEffort: true,
        supportedEffortLevels: [...ALL_LEVELS],
      },
    ],
  }

  const second = entryOf(window, id, 'turn two')
  await window.request('sessions.rewind', { sessionId: id, entryId: second.id, draft: [] })
  await window.until(() => window.thread(id).session.rewound?.turns === 1)
  await send('turn two edited')

  const modelOpt = window.thread(id).session.config.find((o) => o.id === 'model')
  const effortOpt = window.thread(id).session.config.find((o) => o.id === 'effort')
  expect(modelOpt?.value).toBe('claude-fable-5-2')
  expect(effortOpt?.value).toBe('medium')
  expect(
    claude.sdk.last.calls.some(
      (call) => call.method === 'setModel' && call.args[0] === 'claude-fable-5-2',
    ),
  ).toBe(true)
})

it('rewinds an Antigravity 1.5.28+ session via native turn-level session/fork, resets first message, and surfaces rewind.noPoint on missing or -32602 anchors (#5714)', async () => {
  let nextSession = 0
  let nextStep = 0
  let emitMessageId = true
  let rejectInvalidPoint = false
  const newCalls: string[] = []
  const forkCalls: Array<{ sessionId: string; _meta?: unknown; into: string }> = []
  const resumedCalls: string[] = []

  const modelConfigOption = {
    type: 'select' as const,
    id: 'model',
    name: 'Model',
    category: 'model' as const,
    currentValue: 'gemini-4-neon',
    options: [{ value: 'gemini-4-neon', name: 'Gemini 4 Neon' }],
  }

  const agyDriver: HostedDriver = {
    kind: 'hosted',
    connect: (context) => {
      const app = acpAgent({ name: 'agy-1.5.28-test' })
        .onRequest(acpMethods.agent.initialize, () => ({
          protocolVersion: 1,
          agentCapabilities: {
            loadSession: true,
            sessionCapabilities: { resume: {}, close: {}, fork: {} },
          },
          agentInfo: { name: 'Antigravity ACP Server', version: '1.5.28' },
          authMethods: [],
        }))
        .onRequest(acpMethods.agent.session.new, () => {
          const sid = `agy-s-${++nextSession}`
          newCalls.push(sid)
          return { sessionId: sid, configOptions: [modelConfigOption] }
        })
        .onRequest(acpMethods.agent.session.resume, (ctx) => {
          const sid = (ctx.params as { sessionId: string }).sessionId
          resumedCalls.push(sid)
          return { configOptions: [modelConfigOption] }
        })
        .onRequest(acpMethods.agent.session.close, () => ({}))
        .onRequest(acpMethods.agent.session.fork, (ctx) => {
          const params = ctx.params as { sessionId: string; _meta?: unknown }
          if (rejectInvalidPoint) {
            throw new AcpRequestError(-32602, 'Fork point step not found')
          }
          const into = `agy-fork-${++nextSession}`
          forkCalls.push({ sessionId: params.sessionId, _meta: params._meta, into })
          return { sessionId: into, configOptions: [modelConfigOption] }
        })
        .onRequest(acpMethods.agent.session.prompt, async (ctx) => {
          const params = ctx.params as {
            sessionId: string
            prompt: Array<{ type: string; text?: string }>
          }
          const text =
            params.prompt
              .filter((b): b is { type: 'text'; text: string } => b.type === 'text' && !!b.text)
              .at(-1)?.text ?? ''
          const stepId = `step-${++nextStep}`
          await ctx.client.notify(acpMethods.client.session.update, {
            sessionId: params.sessionId,
            update: {
              sessionUpdate: 'agent_message_chunk',
              ...(emitMessageId ? { messageId: stepId } : {}),
              content: { type: 'text', text: `reply to ${text}` },
            },
          })
          return { stopReason: 'end_turn' as const }
        })

      return DualAcpConnection.connect(inProcessTransport(app), {
        ...context.hooks,
        agentId: context.def.id,
        name: context.def.name,
        protocol: 1,
        agyAppDataDir: async () => 'antigravity-cli',
      })
    },
  }

  const host = await startTestHost({
    fakeAs: ['antigravity'],
    protocols: { antigravity: 'acp' },
    programVersions: { antigravity: '1.5.28' },
    drivers: { acp: agyDriver },
    sessionTimings: { checkpointMs: 10 },
  })
  hosts.push(host)
  const window = host.connect()
  const { id } = await window.request('sessions.create', {
    agentId: 'antigravity',
    projectPath: host.project,
  })
  await window.open(id)
  await window.untilStatus(id, 'ready')

  const [status] = (await window.request('agents.list', undefined)).filter(
    (a) => a.id === 'antigravity',
  )
  expect(status?.capabilities.rewind).toBe(true)
  expect(status?.capabilities.rewindFiles).toBeUndefined()

  const send = async (text: string) => {
    await window.request('sessions.queue', { sessionId: id, content: [{ type: 'text', text }] })
    await window.until(
      () =>
        window
          .entries(id)
          .some((e) => e.kind === 'agent' && e.markdown.includes(`reply to ${text}`)) &&
        window.summary(id)?.status === 'ready',
    )
  }

  await send('first')
  await send('second')
  const origSessionId = window.thread(id).session.acpSessionId!
  const two = entryOf(window, id, 'second')

  // 1) Rewind enters edit state and putBack restores with zero fork RPCs.
  await window.request('sessions.rewind', { sessionId: id, entryId: two.id, draft: [] })
  expect(said(window.entries(id))).toEqual(['first'])
  expect(forkCalls).toHaveLength(0)
  await window.request('sessions.putBack', { sessionId: id })
  await window.until(() => said(window.entries(id)).includes('second'))
  expect(forkCalls).toHaveLength(0)

  // 2) Scenario B: rewind to turn 2 and send edited prompt -> forks at turn 1 reply via forkPointMeta.
  await window.request('sessions.rewind', { sessionId: id, entryId: two.id, draft: [] })
  await send('second edited')
  expect(forkCalls).toHaveLength(1)
  expect(forkCalls[0]!.sessionId).toBe(origSessionId)
  expect(forkCalls[0]!._meta).toMatchObject({
    jetbrains: {
      air: {
        fork: {
          version: 1,
          messageId: 'step-1',
          messageOccurrence: 1,
        },
      },
    },
  })
  const forkedId = forkCalls[0]!.into
  expect(window.thread(id).session.acpSessionId).toBe(forkedId)
  expect(resumedCalls).toContain(forkedId)

  // 3) Scenario C (-32602): upstream rejects fork point -> restores turns and surfaces rewind.noPoint.
  rejectInvalidPoint = true
  const twoEdited = entryOf(window, id, 'second edited')
  await window.request('sessions.rewind', { sessionId: id, entryId: twoEdited.id, draft: [] })
  await window.request('sessions.queue', {
    sessionId: id,
    content: [{ type: 'text', text: 'will fail' }],
  })
  await window.until(
    () =>
      window.thread(id).session.rewound === null &&
      said(window.entries(id)).includes('second edited') &&
      window.entries(id).some((e) => e.kind === 'notice' && e.severity === 'error'),
  )
  rejectInvalidPoint = false

  // 4) Scenario A: rewind to first user message -> resets to empty sessionId and opens fresh session.
  const first = entryOf(window, id, 'first')
  const newCountBefore = newCalls.length
  await window.request('sessions.rewind', { sessionId: id, entryId: first.id, draft: [] })
  await send('fresh start')
  expect(newCalls.length).toBe(newCountBefore + 1)
  expect(window.thread(id).session.acpSessionId).toBe(newCalls.at(-1))

  // 5) Scenario C (missing messageId anchor): reply without messageId -> rewind to turn 2 fails cleanly.
  emitMessageId = false
  await send('no anchor turn')
  emitMessageId = true
  await send('after no anchor')
  const afterNoAnchor = entryOf(window, id, 'after no anchor')
  await window.request('sessions.rewind', { sessionId: id, entryId: afterNoAnchor.id, draft: [] })
  await window.request('sessions.queue', {
    sessionId: id,
    content: [{ type: 'text', text: 'should reject missing anchor' }],
  })
  await window.until(
    () =>
      window.thread(id).session.rewound === null &&
      said(window.entries(id)).includes('after no anchor') &&
      window.entries(id).some((e) => e.kind === 'notice' && e.severity === 'error'),
  )
})

it('computes rewindForkAnchor accurately for first turn, post-takeover first turn, middle turns, and missing anchors (#5714)', () => {
  const entries: ThreadEntry[] = [
    { kind: 'user', id: 'u1', content: [{ type: 'text', text: 'old one' }] },
    { kind: 'agent', id: 'm:old-1', markdown: 'same reply', attachments: [], streaming: false },
    {
      kind: 'takeover',
      id: 'tk1',
      agentId: 'antigravity',
      turns: 1,
      omitted: 0,
      carried: 'summary',
      after: 'm:old-1',
    },
    { kind: 'user', id: 'u2', content: [{ type: 'text', text: 'first after switch' }] },
    { kind: 'agent', id: 'm:new-1', markdown: 'same reply', attachments: [], streaming: false },
    { kind: 'user', id: 'u3', content: [{ type: 'text', text: 'second after switch' }] },
    { kind: 'agent', id: 'e:no-id', markdown: 'legacy reply', attachments: [], streaming: false },
    { kind: 'user', id: 'u4', content: [{ type: 'text', text: 'third after switch' }] },
  ]
  const thread = {
    order: entries.map((e) => e.id),
    byId: Object.fromEntries(entries.map((e) => [e.id, e])),
  }
  const emptyRecord = {}

  // First user message after takeover resets to an empty underlying session.
  expect(rewindForkAnchor(thread, emptyRecord, 3)).toEqual({
    isFirst: true,
    previousForkPoint: null,
  })
  // Second user message after takeover anchors on m:new-1 with occurrence 1 (ignoring pre-takeover).
  expect(rewindForkAnchor(thread, emptyRecord, 5)).toEqual({
    isFirst: false,
    previousForkPoint: { messageId: 'new-1', text: 'same reply', occurrence: 1 },
  })
  // Third user message after a reply with no native messageId reports null previousForkPoint.
  expect(rewindForkAnchor(thread, emptyRecord, 7)).toEqual({
    isFirst: false,
    previousForkPoint: null,
  })
})

it('blocks Antigravity turn 2+ rewind after subagent invocation, keeps turn 1 reset working, and recovers cleanly from upstream fork rejection (#6243)', async () => {
  let nextSession = 0
  let nextStep = 0
  let rejectSubagentFork = false
  const forkCalls: string[] = []
  const newCalls: string[] = []

  const modelConfigOption = {
    type: 'select' as const,
    id: 'model',
    name: 'Model',
    category: 'model' as const,
    currentValue: 'gemini-4-neon',
    options: [{ value: 'gemini-4-neon', name: 'Gemini 4 Neon' }],
  }

  const agyDriver: HostedDriver = {
    kind: 'hosted',
    connect: (context) => {
      const app = acpAgent({ name: 'agy-6243-test' })
        .onRequest(acpMethods.agent.initialize, () => ({
          protocolVersion: 1,
          agentCapabilities: {
            loadSession: true,
            sessionCapabilities: { resume: {}, close: {}, fork: {} },
          },
          agentInfo: { name: 'Antigravity ACP Server', version: '1.5.28' },
          authMethods: [],
        }))
        .onRequest(acpMethods.agent.session.new, () => {
          const sid = `agy-s-${++nextSession}`
          newCalls.push(sid)
          return { sessionId: sid, configOptions: [modelConfigOption] }
        })
        .onRequest(acpMethods.agent.session.resume, () => ({
          configOptions: [modelConfigOption],
        }))
        .onRequest(acpMethods.agent.session.close, () => ({}))
        .onRequest(acpMethods.agent.session.fork, (ctx) => {
          const params = ctx.params as { sessionId: string }
          forkCalls.push(params.sessionId)
          if (rejectSubagentFork) {
            throw new AcpRequestError(
              -32603,
              `Failed to fork session ${params.sessionId}: forking is not supported for conversations that have invoked subagents`,
            )
          }
          return { sessionId: `agy-fork-${++nextSession}`, configOptions: [modelConfigOption] }
        })
        .onRequest(acpMethods.agent.session.prompt, async (ctx) => {
          const params = ctx.params as {
            sessionId: string
            prompt: Array<{ type: string; text?: string }>
          }
          const text =
            params.prompt
              .filter((b): b is { type: 'text'; text: string } => b.type === 'text' && !!b.text)
              .at(-1)?.text ?? ''
          if (text.includes('spawn-subagent')) {
            await ctx.client.notify(acpMethods.client.session.update, {
              sessionId: params.sessionId,
              update: {
                sessionUpdate: 'subagent_update',
                sessionId: `agy-child-${nextSession}`,
                title: 'Researcher',
                description: 'Inspect code',
                state: { kind: 'idle', stopReason: 'end_turn' },
              },
            })
          }
          const stepId = `step-${++nextStep}`
          await ctx.client.notify(acpMethods.client.session.update, {
            sessionId: params.sessionId,
            update: {
              sessionUpdate: 'agent_message_chunk',
              messageId: stepId,
              content: { type: 'text', text: `reply to ${text}` },
            },
          })
          return { stopReason: 'end_turn' as const }
        })

      return DualAcpConnection.connect(inProcessTransport(app), {
        ...context.hooks,
        agentId: context.def.id,
        name: context.def.name,
        protocol: 1,
        agyAppDataDir: async () => 'antigravity-cli',
        agyStore: async () => [],
      })
    },
  }

  const host = await startTestHost({
    fakeAs: ['antigravity'],
    protocols: { antigravity: 'acp' },
    programVersions: { antigravity: '1.5.28' },
    drivers: { acp: agyDriver },
    sessionTimings: { checkpointMs: 10 },
  })
  hosts.push(host)
  const window = host.connect()
  const { id } = await window.request('sessions.create', {
    agentId: 'antigravity',
    projectPath: host.project,
  })
  await window.open(id)
  await window.untilStatus(id, 'ready')

  const send = async (text: string) => {
    await window.request('sessions.queue', { sessionId: id, content: [{ type: 'text', text }] })
    await window.until(
      () =>
        window
          .entries(id)
          .some((e) => e.kind === 'agent' && e.markdown.includes(`reply to ${text}`)) &&
        window.summary(id)?.status === 'ready',
    )
  }

  // 1) Proactive guard: subagent invoked in turn 1 sets noForkRewind and blocks turn 2 rewind before truncating.
  await send('first spawn-subagent')
  await send('second')
  await window.until(() => window.thread(id).session.noForkRewind === true)
  const second = entryOf(window, id, 'second')
  await expect(
    window.request('sessions.rewind', { sessionId: id, entryId: second.id, draft: [] }),
  ).rejects.toMatchObject({
    code: 'restricted',
    message: expect.stringContaining('subagent'),
  })
  expect(said(window.entries(id))).toEqual(['first spawn-subagent', 'second'])
  expect(window.thread(id).session.rewound).toBeUndefined()
  expect(forkCalls).toHaveLength(0)

  // 2) Turn 1 still rewinds cleanly (resets to a fresh session without calling session/fork) and clears noForkRewind.
  const first = entryOf(window, id, 'first spawn-subagent')
  const newCountBefore = newCalls.length
  await window.request('sessions.rewind', { sessionId: id, entryId: first.id, draft: [] })
  await send('clean first')
  expect(newCalls.length).toBe(newCountBefore + 1)
  expect(forkCalls).toHaveLength(0)
  await window.until(() => window.thread(id).session.noForkRewind === false)

  // 3) Runtime fallback: if upstream still rejects session/fork with the subagent error (e.g. external subagent),
  // restore the earlier turns, clear rewound, mark noForkRewind, and surface a clear localized explanation.
  await send('clean second')
  rejectSubagentFork = true
  const cleanSecond = entryOf(window, id, 'clean second')
  await window.request('sessions.rewind', { sessionId: id, entryId: cleanSecond.id, draft: [] })
  await window.request('sessions.queue', {
    sessionId: id,
    content: [{ type: 'text', text: 'edited second' }],
  })
  await window.until(
    () =>
      window.thread(id).session.rewound === null &&
      window.thread(id).session.noForkRewind === true &&
      said(window.entries(id)).includes('clean second') &&
      window.entries(id).some((e) => e.kind === 'notice' && e.severity === 'error'),
  )
  const errorNotice = window
    .entries(id)
    .findLast((e) => e.kind === 'notice' && e.severity === 'error')
  expect(errorNotice?.kind === 'notice' && errorNotice.description).toContain('subagent')
  expect(errorNotice?.kind === 'notice' && errorNotice.description).not.toContain(
    'Failed to fork session',
  )

  // Session is no longer stuck in rewound state and can immediately continue sending.
  rejectSubagentFork = false
  await send('follow up works')
  expect(said(window.entries(id))).toContain('follow up works')
})

it('restores turns, clears pending rewind, returns edited text, and unblocks sends on non-transient rewind failure (#11314)', async () => {
  const claude = await scriptedClaude()
  const host = await startTestHost({
    fakeAs: ['claude-code'],
    protocols: { 'claude-code': 'claude-sdk' },
    drivers: { 'claude-sdk': claude.driver },
    sessionTimings: { checkpointMs: 10 },
  })
  hosts.push(host)
  const window = host.connect()
  const { id } = await window.request('sessions.create', {
    agentId: 'claude-code',
    projectPath: host.project,
  })
  await window.open(id)
  await window.untilStatus(id, 'ready')

  const send = async (text: string) => {
    await window.request('sessions.queue', { sessionId: id, content: [{ type: 'text', text }] })
    await window.until(
      () => said(window.entries(id)).includes(text) && window.summary(id)?.status === 'ready',
    )
  }

  await send('one')
  await send('two')

  const origFork = claude.sdk.forkSession.bind(claude.sdk)
  let failOnce = true
  claude.sdk.forkSession = async (sessionId, opts) => {
    if (failOnce) {
      failOnce = false
      throw new RangeError('Invalid string length')
    }
    return origFork(sessionId, opts)
  }

  const two = entryOf(window, id, 'two')
  await window.request('sessions.rewind', { sessionId: id, entryId: two.id, draft: [] })
  await window.until(() => window.thread(id).session.rewound?.turns === 1)

  await window.request('sessions.queue', {
    sessionId: id,
    content: [{ type: 'text', text: 'two edited after failure' }],
  })
  await window.untilEntry(id, (entry) => entry.kind === 'notice' && entry.severity === 'error')

  const notice = window.entries(id).findLast((entry) => entry.kind === 'notice')
  expect(notice).toMatchObject({
    description: expect.stringMatching(/Invalid string length.*Restored the earlier turns/i),
  })
  // Pending rewind is cleared and earlier turns are put back so history stays aligned with agent.
  expect(window.thread(id).session.rewound).toBeNull()
  expect(said(window.entries(id))).toContain('two')

  // The user's edited text is handed back to the composer.
  const returned = await window.request('sessions.takeReturned', { sessionId: id })
  expect(returned).toEqual([
    { sessionId: id, content: [{ type: 'text', text: 'two edited after failure' }] },
  ])

  // Subsequent sends succeed without re-triggering the failed rewind.
  await send('three after recovery')
  expect(said(window.entries(id))).toContain('three after recovery')
})

it('restores turns and clears pending rewind when switchAgent hits a non-transient rewind failure (#11314)', async () => {
  const claude = await scriptedClaude()
  const { server: codexServer } = appServer()
  const host = await startTestHost({
    fakeAs: ['claude-code'],
    protocols: { 'claude-code': 'claude-sdk' },
    drivers: { 'claude-sdk': claude.driver },
    fakeAppServer: codexServer,
    sessionTimings: { checkpointMs: 10 },
  })
  hosts.push(host)
  const window = host.connect()
  const { id } = await window.request('sessions.create', {
    agentId: 'claude-code',
    projectPath: host.project,
  })
  await window.open(id)
  await window.untilStatus(id, 'ready')

  const sendClaude = async (text: string) => {
    await window.request('sessions.queue', { sessionId: id, content: [{ type: 'text', text }] })
    await window.until(
      () => said(window.entries(id)).includes(text) && window.summary(id)?.status === 'ready',
    )
  }

  await sendClaude('one')
  await sendClaude('two')

  const origFork = claude.sdk.forkSession.bind(claude.sdk)
  let failOnce = true
  claude.sdk.forkSession = async (sessionId, opts) => {
    if (failOnce) {
      failOnce = false
      throw new RangeError('Invalid string length')
    }
    return origFork(sessionId, opts)
  }

  const two = entryOf(window, id, 'two')
  await window.request('sessions.rewind', { sessionId: id, entryId: two.id, draft: [] })
  await window.until(() => window.thread(id).session.rewound?.turns === 1)

  await expect(
    window.request('sessions.switchAgent', {
      sessionId: id,
      agentId: 'codex',
      content: [{ type: 'text', text: 'hand off to codex' }],
    }),
  ).rejects.toMatchObject({
    message: expect.stringMatching(/Invalid string length.*Restored the earlier turns/i),
  })

  // Pending rewind was cleared and earlier turns restored; session stayed on Claude Code.
  expect(window.thread(id).session.rewound).toBeNull()
  expect(window.thread(id).session.agentId).toBe('claude-code')
  expect(said(window.entries(id))).toEqual(['one', 'two'])

  // Retrying switchAgent now succeeds cleanly instead of failing on stale pending rewind.
  const codexTurns: { threadId: string; turnId: string; text: string }[] = []
  codexServer.on('turn/start', (params, self) => {
    const turnId = self.nextTurnId()
    const text = (params.input as { text?: string }[]).map((item) => item.text ?? '').join('\n')
    codexTurns.push({ threadId: params.threadId as string, turnId, text })
    return { turn: turn(turnId) }
  })
  await window.request('sessions.switchAgent', {
    sessionId: id,
    agentId: 'codex',
    content: [{ type: 'text', text: 'hand off to codex' }],
  })
  await vi.waitFor(() =>
    expect(codexTurns.some((t) => t.text.includes('hand off to codex'))).toBe(true),
  )
  const startedTurn = codexTurns.find((t) => t.text.includes('hand off to codex'))!
  codexServer.notify('turn/completed', {
    threadId: startedTurn.threadId,
    turn: turn(startedTurn.turnId, 'completed'),
  })
  await window.until(
    () =>
      window.thread(id).session.agentId === 'codex' &&
      said(window.entries(id)).includes('hand off to codex') &&
      window.summary(id)?.status === 'ready',
  )
})
