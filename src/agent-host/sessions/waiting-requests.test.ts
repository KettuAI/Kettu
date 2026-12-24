// What counts as waiting for the user (#10216): only requests that are still there, whichever way
// one ends, and every one that is.

import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { ALREADY_ANSWERED, type SessionSummary } from '@shared/agent-host'
import type { AgentId, ThreadEntry, ToolEntry } from '@shared/thread'
import type { AgentManager } from '../agents'
import type { PermissionAnswer, PermissionRequest, SessionTarget } from '../connection'
import { Diagnostics } from '../diagnostics'
import type { Projects } from '../projects'
import type { ScratchFolders } from '../scratch'
import type { SubagentState } from '../session-updates'
import { SessionManager } from '../sessions'
import { returnedFile, sessionsFile } from '../storage'
import { inThreadWorker } from '../testing/thread-worker'
import { ThreadStore } from '../threads/store'
import type { SessionEvents, SessionManagerDeps } from './deps'

let dir = ''
const stops: (() => Promise<void>)[] = []

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'kettu-waiting-requests-'))
})

afterEach(async () => {
  for (const stop of stops.splice(0)) await stop()
  await rm(dir, { recursive: true, force: true })
})

/** The app on the test's data folder, with one agent whose turns end when the test says so. */
async function launch(plugins?: SessionManagerDeps['plugins'], agentId: AgentId = 'codex') {
  const targets = new Map<string, SessionTarget>()
  let acpIds = 0
  let endTurn: ((failure?: Error) => void) | null = null
  let exit: (agentId: AgentId) => void = () => {}
  const badges: number[] = []
  const connection = {
    isClosed: false,
    closed: new Promise<void>(() => {}),
    register: (id: string, target: SessionTarget) => targets.set(id, target),
    unregister: (id: string) => targets.delete(id),
    newSession: async () => ({ sessionId: `acp-${++acpIds}`, config: [], commands: [] }),
    resumeSession: async () => ({ config: [], commands: [] }),
    reopen: () => {},
    closeSession: async () => {},
    cancel: async () => endTurn?.(),
    prompt: () =>
      new Promise((resolve, reject) => {
        endTurn = (failure) => {
          endTurn = null
          if (failure) reject(failure)
          else resolve({ stopReason: 'end_turn', tokens: null, models: [] })
        }
      }),
  }
  const runtime = {
    agentId,
    init: { capabilities: { resumeSession: true, closeSession: true }, agentInfo: null },
    connection,
  }
  const agents = {
    has: () => true,
    name: () => 'Codex',
    isDisabled: () => false,
    assertEnabled: () => {},
    signedIn: () => {},
    status: () => ({ state: 'ready', capabilities: runtime.init.capabilities, limits: [] }),
    runtime: () => runtime,
    ensureReady: async () => runtime,
    whileOpening: (_id: string, start: Promise<unknown>) => start,
    runningConfig: () => null,
    environmentConfig: () => null,
    sessionsChanged: () => {},
    sessionActivityChanged: () => {},
    restoreConfig: (_id: string, config: unknown) => config,
    context: () => false,
    contextEstimates: () => false,
    usesRouter: () => false,
    set hooks(hooks: { agentExited(agentId: AgentId): void }) {
      exit = (agentId) => hooks.agentExited(agentId)
    },
    onSignedIn: () => () => {},
    onAccountChanged: () => () => {},
  } as unknown as AgentManager
  const log = () => {}
  const threads = new ThreadStore({
    file: path.join(dir, 'threads.db'),
    createWorker: (data) => inThreadWorker(data),
    log,
  })
  const project = { path: dir, name: 'repo', addedAt: 1, lastOpenedAt: 1 }
  const sessions = new SessionManager({
    platform: 'darwin',
    agents,
    projects: {
      list: () => [project],
      find: () => project,
      resolveDirectory: async (folder: string) => folder,
      add: async () => {},
    } as unknown as Projects,
    scratch: { contains: () => false } as unknown as ScratchFolders,
    file: sessionsFile(dir, log),
    returned: returnedFile(dir, log),
    portOpen: () => false,
    threads,
    reportsDir: path.join(dir, 'reports'),
    diagnostics: new Diagnostics(),
    git: () => null,
    events: new Proxy({} as SessionEvents, {
      get: (_target, name) =>
        name === 'badge' ? (count: number) => void badges.push(count) : () => {},
    }),
    settings: () =>
      ({
        startModes: {},
        startedSessions: { working: null, reports: null, unarchived: null },
      }) as never,
    ...(plugins ? { plugins } : {}),
  })
  await sessions.load()
  let stopped = false
  const stop = async () => {
    if (stopped) return
    stopped = true
    endTurn?.()
    sessions.shutdown()
    await sessions.flush()
    await threads.close()
  }
  stops.push(stop)

  /** A session whose turn runs, and what its agent sends. */
  const running = async () => {
    const { id } = await sessions.create({ agentId, projectPath: dir })
    void sessions.prompt(id, [{ type: 'text', text: 'Go' }])
    await expect.poll(() => endTurn !== null && targets.has(`acp-${acpIds}`)).toBe(true)
    return { id, target: targets.get(`acp-${acpIds}`)! }
  }
  /** The agent of `target` asks to run a command. */
  const ask = (target: SessionTarget, name: string, extra: Partial<PermissionRequest> = {}) => {
    const entry: ToolEntry = {
      kind: 'tool',
      id: `tool-${name}`,
      title: `Run ${name}`,
      toolKind: 'execute',
      status: 'pending',
      content: [],
      locations: [],
      rawInput: name,
      permission: null,
      permissionResult: null,
    }
    const abort = new AbortController()
    const answer = target.requestPermission(
      {
        toolCallId: `call-${name}`,
        toolEntryId: entry.id,
        options: [
          { id: 'yes', name: 'Allow', kind: 'allow_once' },
          { id: 'no', name: 'Deny', kind: 'reject_once' },
        ],
        output: { patches: [{ op: 'entry.add', entry }], effects: [] },
        ...extra,
      },
      abort.signal,
    )
    answer.catch(() => {})
    return { answer, abort }
  }
  /** What the session is said to wait for, and the entries a click on that leads to. */
  const waiting = async (id: string): Promise<[number, string[]]> => [
    sessions.summary(id).permissionCount,
    (await sessions.requests(id)).entries.map((entry) => entry.id),
  ]
  const requestOf = async (id: string, entryId: string): Promise<string> => {
    const entry = (await sessions.open(id)).entries.find((item) => item.id === entryId)
    return (entry as Extract<ThreadEntry, { kind: 'tool' }>).permission!.requestId
  }
  return {
    sessions,
    targets,
    badges,
    stop,
    running,
    ask,
    waiting,
    requestOf,
    exit: () => exit(agentId),
    endTurn: (failure?: Error) => endTurn?.(failure),
  }
}

const shown = (summary: SessionSummary) => [
  summary.status,
  summary.attention === 'permission',
  summary.permissionCount,
]

describe('what waits for the user', () => {
  it('counts each request that is there, and drops only the one the agent takes back', async () => {
    const { sessions, running, ask, waiting, badges } = await launch()
    const { id, target } = await running()
    const first = ask(target, 'one')
    ask(target, 'two')
    expect(await waiting(id)).toEqual([2, ['tool-one', 'tool-two']])
    first.abort.abort(new Error('taken back'))
    expect(await waiting(id)).toEqual([1, ['tool-two']])
    expect(shown(sessions.summary(id))).toEqual(['awaiting_permission', true, 1])
    expect(badges.at(-1)).toBe(1)
  })

  it('leaves nothing behind when the session is stopped', async () => {
    const { sessions, running, ask, waiting, badges } = await launch()
    const { id, target } = await running()
    const { answer } = ask(target, 'one')
    await sessions.cancel(id)
    expect(await answer).toBe('cancelled')
    expect(await waiting(id)).toEqual([0, []])
    expect(sessions.summary(id).status).not.toBe('awaiting_permission')
    expect(badges.at(-1)).toBe(0)
  })

  it('asks nothing for a turn that was stopped while plugins looked at its request', async () => {
    const looks: ((verdict: null) => void)[] = []
    const { sessions, running, ask, waiting } = await launch({
      wants: (event: string) => event === 'session.permissionRequested',
      check: () => new Promise<null>((resolve) => void looks.push(resolve)),
    } as unknown as SessionManagerDeps['plugins'])
    const { id, target } = await running()
    const stopped = ask(target, 'one')
    await expect.poll(() => looks.length).toBe(1)
    await sessions.cancel(id)
    await expect.poll(() => sessions.summary(id).status).toBe('ready')
    looks[0]!(null)
    expect(await stopped.answer).toBe('cancelled')
    expect(await waiting(id)).toEqual([0, []])

    // One nobody stopped still comes to the user.
    void sessions.prompt(id, [{ type: 'text', text: 'Again' }])
    await expect.poll(() => sessions.summary(id).status).toBe('running')
    ask(target, 'two')
    await expect.poll(() => looks.length).toBe(2)
    looks[1]!(null)
    await expect.poll(() => waiting(id)).toEqual([1, ['tool-two']])
  })

  it('leaves nothing behind when the agent exits', async () => {
    const { running, ask, waiting, exit, badges, targets, sessions } = await launch()
    const { id, target } = await running()
    const own = ask(target, 'one')
    // A sub-agent that failed still holds the request nothing waits on, until its agent is gone.
    target.apply({
      patches: [],
      effects: [{ kind: 'subagent', sessionId: 'sub', state: { kind: 'running' } }],
    })
    const child = sessions.list().find((summary) => summary.parentId === id)!.id
    const late = ask(targets.get('sub')!, 'two', { nonBlocking: true })
    target.apply({
      patches: [],
      effects: [
        {
          kind: 'subagent',
          sessionId: 'sub',
          state: { kind: 'idle', stopReason: null, error: 'It failed', tokens: null },
        },
      ],
    } as unknown as Parameters<SessionTarget['apply']>[0])
    expect(sessions.summary(child).status).toBe('failed')
    expect(await waiting(child)).toEqual([1, ['tool-two']])
    exit()
    expect(await own.answer).toBe('cancelled')
    expect(await late.answer).toBe('cancelled')
    expect(await waiting(id)).toEqual([0, []])
    expect(await waiting(child)).toEqual([0, []])
    expect(badges.at(-1)).toBe(0)
  })

  it('takes one answer, and tells a later one that it was given elsewhere', async () => {
    const { sessions, running, ask, waiting, requestOf } = await launch()
    const { id, target } = await running()
    const { answer } = ask(target, 'one')
    const requestId = await requestOf(id, 'tool-one')
    const phone = { id: 'phone', name: 'Phone' }
    await sessions.respond(id, requestId, { optionId: 'yes' }, phone)
    expect(await answer).toEqual({ optionId: 'yes' } satisfies PermissionAnswer)
    expect(await waiting(id)).toEqual([0, []])
    expect(shown(sessions.summary(id))).toEqual(['running', false, 0])
    expect(() => sessions.respond(id, requestId, { optionId: 'no' })).toThrowError(
      expect.objectContaining({ data: { reason: ALREADY_ANSWERED, device: phone } }),
    )
  })

  it('clears a card whose request is gone once it is answered', async () => {
    const { sessions, running, waiting } = await launch()
    const { id, target } = await running()
    target.apply({
      patches: [
        {
          op: 'entry.add',
          entry: {
            kind: 'tool',
            id: 'left',
            title: 'Run left',
            toolKind: 'execute',
            status: 'pending',
            content: [],
            locations: [],
            rawInput: 'left',
            permission: { requestId: 'gone', options: [], risky: false },
            permissionResult: null,
          },
        },
      ],
      effects: [],
    })
    expect(await waiting(id)).toEqual([0, []])
    expect(() => sessions.respond(id, 'gone', { optionId: 'yes' })).toThrow()
    expect((await sessions.open(id)).entries.find((entry) => entry.id === 'left')).toMatchObject({
      permission: null,
      permissionResult: 'withdrawn',
    })
  })

  it("shows a sub-agent as waiting for its requests, not for its agent's word", async () => {
    const { sessions, running, ask, waiting, requestOf, targets } = await launch()
    const { id, target } = await running()
    const say = (state: SubagentState) =>
      target.apply({ patches: [], effects: [{ kind: 'subagent', sessionId: 'sub', state }] })
    say({ kind: 'running' })
    say({ kind: 'requires_action' })
    const child = sessions.list().find((summary) => summary.parentId === id)!.id
    expect(shown(sessions.summary(child))).toEqual(['running', false, 0])

    ask(targets.get('sub')!, 'one')
    expect(shown(sessions.summary(child))).toEqual(['awaiting_permission', true, 1])
    say({ kind: 'running' })
    expect(shown(sessions.summary(child))).toEqual(['awaiting_permission', true, 1])
    await sessions.respond(child, await requestOf(child, 'tool-one'), { optionId: 'yes' })
    expect(await waiting(child)).toEqual([0, []])
    say({ kind: 'requires_action' })
    expect(sessions.summary(child).status).toBe('running')
  })

  it('brings back after a restart only what its thread still asks', async () => {
    const before = await launch()
    const { id } = await before.running()
    const card = (title: string) =>
      before.sessions.decisionCreated(id, {
        title,
        context: '',
        options: ['a', 'b'].map((option) => ({
          id: option,
          label: option,
          summary: '',
          then: '',
          preview: { kind: 'artifact', artifactId: 'art', artifactVersion: 1, frame: option },
        })),
        compare: 'side',
        blocking: false,
        fallbackMarkdown: title,
        fallbackImages: [],
        blobs: [],
      })!.entryId
    const kept = card('Kept')
    before.endTurn()
    await expect.poll(() => before.sessions.summary(id).lastTurn).toBeTruthy()
    await before.stop()

    // The app ended before the index heard that another card had been answered.
    const file = path.join(dir, 'state', 'sessions.json')
    const index = JSON.parse(await readFile(file, 'utf8'))
    expect(index.sessions[0].waitingDecisions).toEqual([kept])
    index.sessions[0].waitingDecisions = [kept, 'gone']
    await writeFile(file, JSON.stringify(index))

    const { waiting, badges } = await launch()
    await expect.poll(() => waiting(id)).toEqual([1, [kept]])
    expect(badges.at(-1)).toBe(1)
  })

  it.each<AgentId>(['claude-code', 'codex', 'opencode', 'gemini', 'pi', 'cline'])(
    'takes what the history of an import from %s left open as over, and nothing newer',
    async (agentId) => {
      const before = await launch(undefined, agentId)
      const { id, target } = await before.running()
      before.ask(target, 'one')
      before.endTurn()
      await before.stop()
      const file = path.join(dir, 'state', 'sessions.json')
      const index = JSON.parse(await readFile(file, 'utf8'))
      index.sessions[0].imported = true
      await writeFile(file, JSON.stringify(index))

      const { sessions, targets, ask, waiting, endTurn } = await launch(undefined, agentId)
      void sessions.prompt(id, [{ type: 'text', text: 'Go on' }])
      await expect.poll(() => targets.has('acp-1')).toBe(true)
      const agent = targets.get('acp-1')!
      await expect.poll(() => sessions.summary(id).status).toBe('running')
      // While a turn runs, even a call the thread has had for long may ask.
      const during = ask(agent, 'one')
      expect(await waiting(id)).toEqual([1, ['tool-one']])
      during.abort.abort(new Error('taken back'))
      endTurn()
      await expect.poll(() => sessions.summary(id).status).toBe('ready')
      expect(await ask(agent, 'one').answer).toBe('cancelled')
      expect(await waiting(id)).toEqual([0, []])
      ask(agent, 'two')
      expect(await waiting(id)).toEqual([1, ['tool-two']])
    },
  )
})
