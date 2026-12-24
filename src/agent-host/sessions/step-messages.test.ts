import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { FromSession, StopReason, ThreadEntry } from '@shared/thread'
import type { AgentManager } from '../agents'
import type { AgentConnection, PromptBlock, PromptOptions, SessionTarget } from '../connection'
import { Diagnostics } from '../diagnostics'
import type { Projects } from '../projects'
import type { ScratchFolders } from '../scratch'
import { SessionManager } from '../sessions'
import { returnedFile, sessionsFile } from '../storage'
import type { SessionEvents } from './deps'
import { runningSessionsFile } from './running-file'

const textOf = (blocks: readonly PromptBlock[]): string =>
  blocks.map((block) => (block.type === 'text' ? block.text : '')).join('')

/** An agent whose turns, steps and calls the test ends itself. */
function fakeAgent() {
  const targets = new Map<string, SessionTarget>()
  const prompts: { text: string; end: (stopReason: StopReason) => void }[] = []
  const steers: {
    text: string
    options: PromptOptions | undefined
    read: (is: boolean) => void
  }[] = []
  const cancels: string[] = []
  let opened = 0
  const connection = {
    register: (id: string, target: SessionTarget) => void targets.set(id, target),
    unregister: (id: string) => void targets.delete(id),
    newSession: async () => ({ sessionId: `acp-${(opened += 1)}`, config: [] }),
    resumeSession: async (sessionId: string) => ({ sessionId, config: [] }),
    prompt: (_id: string, blocks: readonly PromptBlock[]) =>
      new Promise((resolve) => {
        prompts.push({
          text: textOf(blocks),
          end: (stopReason) => resolve({ stopReason }),
        })
      }),
    steer: async (_id: string, blocks: readonly PromptBlock[], options?: PromptOptions) => {
      let read: (is: boolean) => void = () => {}
      options?.read?.(new Promise((resolve) => (read = resolve)))
      steers.push({ text: textOf(blocks), options, read: (is) => read(is) })
      return 'injected'
    },
    cancel: async (id: string) => {
      cancels.push(id)
      prompts.at(-1)?.end('cancelled')
    },
    setConfigOption: async () => [],
  } as unknown as AgentConnection
  return { connection, targets, prompts, steers, cancels }
}

let dir = ''
const managers: SessionManager[] = []

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'kettu-step-messages-'))
})

afterEach(async () => {
  const created = managers.splice(0)
  for (const sessions of created) sessions.shutdown()
  await Promise.all(created.map((sessions) => sessions.flush()))
  await rm(dir, { recursive: true, force: true })
})

async function start(stepSteering = true) {
  const agent = fakeAgent()
  const capabilities = {
    steering: true,
    stepSteering,
    listSessions: false,
    loadSession: false,
    resumeSession: true,
  }
  const runtime = {
    agentId: 'codex',
    kettu: false,
    init: { capabilities },
    connection: agent.connection,
  }
  const agents = {
    has: () => true,
    isDisabled: () => false,
    assertEnabled: () => {},
    name: () => 'Codex',
    runningConfig: () => null,
    sessionsChanged: () => {},
    restoreConfig: (_id: string, config: unknown[]) => config,
    status: () => ({ id: 'codex', name: 'Codex', capabilities, limits: [] }),
    whileOpening: (_id: string, opening: Promise<unknown>) => opening,
    runtime: () => runtime,
    ensureReady: async () => runtime,
    signedIn: () => {},
    authRequired: () => {},
    offersFullAccess: () => true,
    hasContext: () => false,
    refreshLimits: async () => {},
  } as unknown as AgentManager
  const running = runningSessionsFile(dir, () => {})
  const sessions = new SessionManager({
    platform: 'darwin',
    agents,
    projects: {
      list: () => [],
      resolveDirectory: async (folder: string) => folder,
      add: async () => {},
    } as unknown as Projects,
    scratch: { contains: () => false } as unknown as ScratchFolders,
    file: sessionsFile(dir, () => {}),
    returned: returnedFile(dir, () => {}),
    runningSessions: running,
    portOpen: () => false,
    threads: null,
    reportsDir: path.join(dir, 'reports'),
    diagnostics: new Diagnostics(),
    git: () => null,
    events: new Proxy({}, { get: () => () => {} }) as unknown as SessionEvents,
    settings: () => ({ startModes: {}, startedSessions: {} }) as never,
  })
  managers.push(sessions)
  await sessions.load()
  return { agent, sessions, running }
}

type Started = Awaited<ReturnType<typeof start>>

/** A session at work, with the ways its agent asks for a call and ends it. */
async function working({ agent, sessions }: Started) {
  const { id } = await sessions.create({ agentId: 'codex', projectPath: '/repo' })
  await sessions.prompt(id, [{ type: 'text', text: 'Work' }])
  await vi.waitFor(() => expect(agent.prompts).toHaveLength(1))
  const target = agent.targets.get(sessions.summary(id).acpSessionId!)!
  const ask = async (call: string) => {
    void target.requestPermission(
      {
        toolCallId: call,
        toolEntryId: call,
        output: {
          patches: [
            {
              op: 'entry.add',
              entry: {
                kind: 'tool',
                id: call,
                title: `Run ${call}`,
                toolKind: 'execute',
                status: 'pending',
                content: [],
                locations: [],
                permission: null,
                permissionResult: null,
              },
            },
          ],
          effects: [],
        },
        options: [
          { id: 'allow', name: 'Allow', kind: 'allow_once' },
          { id: 'deny', name: 'Deny', kind: 'reject_once' },
        ],
      },
      new AbortController().signal,
    )
    await vi.waitFor(async () => expect(await permissionOf(call)).toBeTruthy())
  }
  const entries = async (): Promise<ThreadEntry[]> => (await sessions.open(id)).entries
  const permissionOf = async (call: string) => {
    const entry = (await entries()).find((other) => other.id === call)
    return entry?.kind === 'tool' ? entry.permission : null
  }
  const answer = async (call: string, optionId: 'allow' | 'deny') => {
    await sessions.respond(id, (await permissionOf(call))!.requestId, { optionId })
  }
  const end = (call: string, status: 'completed' | 'failed' = 'completed') =>
    target.apply({
      patches: [{ op: 'entry.update', id: call, changes: { status } }],
      effects: [],
    })
  const send = (text: string, now = false, from?: FromSession) =>
    sessions.sendFromTool(id, text, from, now)
  return { id, ask, answer, end, send, entries }
}

/** Lets everything a delivery would do happen. */
const settled = () => new Promise((resolve) => setTimeout(resolve, 60))

const plugin: FromSession = {
  sessionId: 'plugin:demo',
  title: 'Demo',
  report: false,
  plugin: 'demo',
}

describe('a message without `now`', () => {
  it.each([
    ['another session', undefined],
    ['a plugin', plugin],
  ])('from %s waits for the answer and for the allowed call', async (_name, from) => {
    const started = await start()
    const { agent } = started
    const { ask, answer, end, send } = await working(started)
    await ask('call-1')
    expect(await send('Hello', false, from)).toEqual({ delivered: 'queued' })
    await answer('call-1', 'allow')
    await settled()
    expect(agent.steers).toEqual([])

    end('call-1')
    await vi.waitFor(() => expect(agent.steers).toHaveLength(1))
    expect(agent.steers[0]!.text).toContain('Hello')
    expect(agent.steers[0]!.options?.betweenSteps).toBe(true)
    expect(agent.cancels).toEqual([])
  })

  it('from a Bot waits the same way', async () => {
    const started = await start()
    const { agent, sessions } = started
    const { id, ask, answer, end } = await working(started)
    await ask('call-1')
    const from: FromSession = {
      sessionId: 'bot-main-1',
      title: 'Helper',
      report: false,
      bot: { id: 'bot-1', name: 'Helper', level: 'full' },
    }
    expect((await sessions.sendFromBot(id, 'Hello', from)).delivered).toBe('queued')
    await answer('call-1', 'allow')
    await settled()
    expect(agent.steers).toEqual([])
    end('call-1')
    await settled()
    // A Bot's message lowers how the session may run, so it can also take the turn after.
    if (agent.steers.length === 0) agent.prompts[0]!.end('end_turn')
    await vi.waitFor(() =>
      expect([...agent.steers, ...agent.prompts.slice(1)].map(({ text }) => text)).toEqual([
        expect.stringContaining('Hello'),
      ]),
    )
    expect(agent.cancels).toEqual([])
  })

  it('sent while the allowed call already runs waits for it too, in order', async () => {
    const started = await start()
    const { agent } = started
    const { ask, answer, end, send } = await working(started)
    await ask('call-1')
    await send('First')
    await answer('call-1', 'allow')
    await send('Second')
    await settled()
    expect(agent.steers).toEqual([])
    end('call-1')
    await vi.waitFor(() =>
      expect(agent.steers.map(({ text }) => text).join('\n')).toMatch(/First[^]*Second/),
    )
  })

  it('waits through several approvals, and for a call that still asks beside one that ended', async () => {
    const started = await start()
    const { agent } = started
    const { ask, answer, end, send } = await working(started)
    await ask('call-1')
    await ask('call-2')
    await send('Hello')
    await answer('call-1', 'allow')
    end('call-1')
    await settled()
    expect(agent.steers).toEqual([])
    await answer('call-2', 'allow')
    await settled()
    expect(agent.steers).toEqual([])
    await ask('call-3')
    end('call-2')
    await settled()
    expect(agent.steers).toEqual([])
    await answer('call-3', 'allow')
    end('call-3')
    await vi.waitFor(() => expect(agent.steers).toHaveLength(1))
  })

  it('goes at once after a denied call', async () => {
    const started = await start()
    const { agent } = started
    const { ask, answer, send } = await working(started)
    await ask('call-1')
    await send('Hello')
    await answer('call-1', 'deny')
    await vi.waitFor(() => expect(agent.steers).toHaveLength(1))
    expect(agent.steers[0]!.options?.betweenSteps).toBe(true)
  })

  it('takes the next turn when the turn ends before the call does', async () => {
    const started = await start()
    const { agent } = started
    const { ask, answer, send } = await working(started)
    await ask('call-1')
    await send('Hello')
    await answer('call-1', 'allow')
    agent.prompts[0]!.end('end_turn')
    await vi.waitFor(() => expect(agent.prompts).toHaveLength(2))
    expect(agent.prompts[1]!.text).toContain('Hello')
    expect(agent.steers).toEqual([])
  })

  it('goes after the turn to an agent that would stop its work for it', async () => {
    const started = await start(false)
    const { agent } = started
    const { ask, answer, end, send } = await working(started)
    expect(await send('Early')).toEqual({ delivered: 'queued' })
    await ask('call-1')
    await answer('call-1', 'allow')
    end('call-1')
    await settled()
    expect(agent.steers).toEqual([])
    agent.prompts[0]!.end('end_turn')
    await vi.waitFor(() => expect(agent.prompts).toHaveLength(2))
    expect(agent.prompts[1]!.text).toContain('Early')
  })

  it('leaves the session with it when the user stops the turn while it waits', async () => {
    const started = await start()
    const { agent, sessions } = started
    const { id, ask, answer, send } = await working(started)
    await ask('call-1')
    await send('Hello')
    await answer('call-1', 'allow')
    await sessions.cancel(id)
    await settled()
    const sent = [...agent.steers, ...agent.prompts].filter(({ text }) => text.includes('Hello'))
    expect(sent.length + sessions.pendingInterSessionOf(id).length).toBe(1)
  })
})

describe('what may still interrupt', () => {
  it('sends a message with `now` into the allowed call', async () => {
    const started = await start()
    const { agent } = started
    const { ask, answer, send } = await working(started)
    await ask('call-1')
    await answer('call-1', 'allow')
    expect((await send('Urgent', true)).delivered).toBe('steered')
    expect(agent.steers[0]!.options?.betweenSteps).toBeUndefined()
  })

  it("steers the user's own message as before", async () => {
    const started = await start()
    const { agent, sessions } = started
    const { id, ask, answer } = await working(started)
    await ask('call-1')
    await answer('call-1', 'allow')
    const { itemId } = await sessions.queue(id, [{ type: 'text', text: 'Mine' }])
    await sessions.steer(id, itemId!)
    expect(agent.steers).toHaveLength(1)
    expect(agent.steers[0]!.options?.betweenSteps).toBeUndefined()
  })
})

describe('a message the agent took and did not read', () => {
  it('goes again, once, in front of the ones that came later', async () => {
    const started = await start()
    const { agent, sessions } = started
    const { id, send, entries } = await working(started)
    expect((await send('Hello')).delivered).toBe('steered')
    agent.steers[0]!.read(false)
    await vi.waitFor(() => expect(agent.steers).toHaveLength(2))
    agent.steers[1]!.read(true)
    await settled()
    expect(agent.steers.map(({ text }) => text)).toEqual([
      expect.stringContaining('Hello'),
      expect.stringContaining('Hello'),
    ])
    expect(sessions.pendingInterSessionOf(id)).toEqual([])
    const shown = (await entries()).filter((entry) => JSON.stringify(entry).includes('Hello'))
    expect(shown).toHaveLength(1)
  })

  it.each([
    [false, 1],
    [true, 0],
  ])('waits again after a restart only when it was not read (read: %s)', async (read, waits) => {
    const first = await start()
    const { id, send } = await working(first)
    await send('Hello')
    if (read) first.agent.steers[0]!.read(true)
    await settled()
    first.sessions.shutdown()
    first.agent.steers[0]!.read(false)
    await first.sessions.flush()
    await first.running.flush()
    managers.splice(0)

    const second = await start()
    await second.sessions.reconcileInterruptedOnStartup()
    expect(second.sessions.pendingInterSessionOf(id)).toHaveLength(waits)
    await second.sessions.resumeInterrupted(id)
    await vi.waitFor(() => expect(second.agent.prompts).toHaveLength(1))
    await settled()
    second.agent.prompts[0]!.end('end_turn')
    await settled()
    const texts = [...second.agent.prompts, ...second.agent.steers].map(({ text }) => text)
    expect(texts.filter((text) => text.includes('Hello'))).toHaveLength(waits)
    const shown = (await second.sessions.open(id)).entries.map((entry) => JSON.stringify(entry))
    expect(shown.filter((entry) => entry.includes('Hello')).length).toBeLessThanOrEqual(1)
  })
})
