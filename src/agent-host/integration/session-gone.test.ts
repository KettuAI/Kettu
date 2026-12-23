// An ACP agent that no longer has the session Kettu goes on with, as OMP says it (#10229): the
// thread goes on in a new session of the agent. Any other failure keeps the session it has.

import { afterEach, describe, expect, it, vi } from 'vitest'
import type { HostParams } from '@shared/agent-host'
import type { AgentId } from '@shared/thread'
import {
  inProcessLauncher,
  loadFakeAgent,
  startTestHost,
  type InProcessLauncher,
  type TestHost,
  type TestPort,
} from '../testing/harness'
import { tempFolder } from '../testing/temp'

vi.setConfig({ testTimeout: 60_000 })

interface RpcError {
  code: number
  message: string
  data?: unknown
}
interface Message {
  id?: unknown
  method?: string
  params?: Record<string, unknown>
}
interface Prompt {
  session: string
  text: string
  kinds: string[]
  config: Record<string, unknown>
}
type Refuse = (sessionId: string) => RpcError | 'crash' | 'silence' | null

/** As OMP 19.8.11 answers `session/resume` and `session/load`, whatever its platform. */
const gone: Refuse = (id) => ({
  code: -32603,
  message: 'Internal error',
  data: { details: `ACP session not found: ${id}` },
})

const PNG = new Uint8Array(
  Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
    'base64',
  ),
).buffer

const hosts: TestHost[] = []
afterEach(async () => {
  for (const host of hosts.splice(0)) await host.stop()
})

/** What reached the fake agent, and how it answers when it is to take a session up. */
class Agent {
  refuse: Refuse = () => null
  readonly prompts: Prompt[] = []
  readonly taken: { method: string; session: string; cwd: string }[] = []
  exits = 0
  private readonly config = new Map<string, Record<string, unknown>>()

  watch(base: InProcessLauncher): InProcessLauncher {
    return {
      ...base,
      launch: (...args) => {
        const launched = base.launch(...args)
        void launched.exited.then(() => this.exits++)
        const { transport } = launched
        if (!('stream' in transport)) return launched
        let answers!: TransformStreamDefaultController<Message>
        const out = new TransformStream<Message, Message>({
          start: (controller) => void (answers = controller),
        })
        void transport.stream.readable.pipeTo(out.writable as never).catch(() => {})
        const tap = new TransformStream<Message, Message>({
          transform: (message, controller) => {
            const params = message.params ?? {}
            const session = String(params.sessionId)
            if (message.method === 'session/resume' || message.method === 'session/load') {
              this.taken.push({ method: message.method, session, cwd: String(params.cwd) })
              this.config.set(session, {})
              const refusal = this.refuse(session)
              if (refusal === 'crash') return base.crash()
              if (refusal === 'silence') return
              if (refusal) {
                answers.enqueue({ jsonrpc: '2.0', id: message.id, error: refusal } as Message)
                return
              }
            }
            if (message.method === 'session/set_config_option') {
              const set = this.config.get(session) ?? {}
              this.config.set(session, { ...set, [String(params.configId)]: params.value })
            }
            if (message.method === 'session/prompt') {
              const blocks = params.prompt as { type: string; text?: string }[]
              this.prompts.push({
                session,
                text: blocks.map((block) => block.text ?? '').join(''),
                kinds: blocks.map((block) => block.type),
                config: this.config.get(session) ?? {},
              })
            }
            controller.enqueue(message)
          },
        })
        void tap.readable.pipeTo(transport.stream.writable as never).catch(() => {})
        const stream = { readable: out.readable, writable: tap.writable }
        return { ...launched, transport: { ...transport, stream } as typeof transport }
      },
    }
  }
}

/** What the idle rule does to a session once its time is up. */
interface Idle {
  live: Map<string, unknown>
  release(live: unknown, why: string): void
}

interface Setup {
  agentId?: AgentId
  env?: Record<string, string>
  dir?: string
  idle?: boolean
}

async function start({ agentId = 'omp', env = {}, dir, idle = false }: Setup = {}) {
  const agent = new Agent()
  const host = await startTestHost({
    ...(dir ? { userDataPath: dir } : {}),
    fakeAs: agentId === 'fake-agent' ? [] : [agentId],
    launcher: agent.watch(inProcessLauncher(await loadFakeAgent(), env)),
    sessionTimings: { checkpointMs: 10 },
    agentTimings: idle ? { idleMs: 20 } : {},
  })
  hosts.push(host)
  return { host, agent, window: host.connect() }
}

type Content = HostParams<'sessions.prompt'>['content']
const text = (value: string): Content => [{ type: 'text', text: value }]

async function send(window: TestPort, id: string, content: Content, status = 'ready') {
  const from = window.events.length
  await window.request('sessions.prompt', { sessionId: id, content })
  await window.until(() =>
    window.events
      .slice(from)
      .some(
        (event) =>
          event.type === 'session.summary' &&
          event.summary.id === id &&
          event.summary.status === status,
      ),
  )
}

const users = (window: TestPort, id: string): string[] =>
  window
    .entries(id)
    .flatMap((entry) =>
      entry.kind === 'user'
        ? [entry.content.map((block) => (block.type === 'text' ? block.text : '')).join('')]
        : [],
    )
const notices = (window: TestPort, id: string) =>
  window
    .entries(id)
    .filter((entry) => entry.kind === 'notice' && entry.title.includes('no longer has'))

/** A session with one answered turn, in a host that then ended and started again. */
async function restarted(setup: Setup = {}) {
  const dir = await tempFolder('kettu-session-gone-')
  const first = await start({ ...setup, dir })
  const { id } = await first.window.request('sessions.create', {
    agentId: setup.agentId ?? 'omp',
    projectPath: first.host.project,
  })
  await first.window.open(id)
  await first.window.untilStatus(id, 'ready')
  await send(first.window, id, text('first message'))
  const old = first.agent.prompts[0]!.session
  hosts.splice(hosts.indexOf(first.host), 1)
  await first.host.stop()
  const next = await start({ ...setup, dir })
  await next.window.open(id)
  return { ...next, id, old, before: next.window.entries(id) }
}

describe('a session the agent still has', () => {
  it('goes on by the same id and folder after the host started again', async () => {
    const { window, agent, host, id, old } = await restarted()
    await send(window, id, text('second message'))
    expect(agent.taken).toEqual([{ method: 'session/resume', session: old, cwd: host.project }])
    expect(agent.prompts).toMatchObject([{ session: old }])
    expect(agent.prompts[0]!.text).not.toContain('first message')
    expect(notices(window, id)).toEqual([])
  })
})

describe('a session the agent no longer has', () => {
  it.each<[string, Setup]>([
    ['OMP', {}],
    ['another agent over ACP', { agentId: 'fake-agent' }],
    ['an agent that only loads sessions', { env: { FAKE_AGENT_WITHOUT: 'resume' } }],
  ])('goes on in a new one with the saved conversation: %s', async (_, setup) => {
    const { window, agent, id, old, before } = await restarted(setup)
    agent.refuse = (session) => (session === old ? gone(session) : null)
    await send(window, id, text('second message'))

    expect(agent.taken).toHaveLength(1)
    expect(agent.prompts).toHaveLength(1)
    const [prompt] = agent.prompts
    expect(prompt!.session).not.toBe(old)
    expect(prompt!.text).toContain('first message')
    expect(prompt!.text.split('second message')).toHaveLength(2)
    expect(window.entries(id).slice(0, before.length)).toEqual(before)
    expect(users(window, id)).toEqual(['first message', 'second message'])
    expect(notices(window, id)).toHaveLength(1)

    await send(window, id, text('third message'))
    expect(agent.prompts[1]!.session).toBe(prompt!.session)
    expect(agent.prompts[1]!.text).not.toContain('first message')
    expect(notices(window, id)).toHaveLength(1)
  })

  it('goes on each time after the idle agent ended, twice in a row', async () => {
    const { window, agent, host } = await start({ idle: true })
    const { id } = await window.request('sessions.create', {
      agentId: 'omp',
      projectPath: host.project,
    })
    await window.open(id)
    await window.untilStatus(id, 'ready')
    await send(window, id, text('first message'))
    const old = agent.prompts[0]!.session
    const { sessions } = host.host as unknown as { sessions: Idle }
    const goIdle = () => sessions.release(sessions.live.get(id), 'idle in view')
    agent.refuse = gone
    goIdle()
    await vi.waitFor(() => expect(agent.exits).toBe(1), { timeout: 10_000 })
    await send(window, id, text('second message'))
    goIdle()
    await vi.waitFor(() => expect(agent.exits).toBe(2), { timeout: 10_000 })
    await send(window, id, text('third message'))

    const [, second, third] = agent.prompts
    expect(agent.prompts).toHaveLength(3)
    expect(new Set([old, second!.session, third!.session]).size).toBe(3)
    expect(third!.text).toContain('first message')
    expect(third!.text).toContain('second message')
    expect(users(window, id)).toEqual(['first message', 'second message', 'third message'])
    expect(notices(window, id)).toHaveLength(2)
  })

  it('keeps the attachment, the model and the permission mode', async () => {
    const dir = await tempFolder('kettu-session-gone-')
    const agentId = 'fake-agent' as const
    const first = await start({ dir, agentId })
    const { id } = await first.window.request('sessions.create', {
      agentId,
      projectPath: first.host.project,
    })
    const { session } = await first.window.open(id)
    await first.window.untilStatus(id, 'ready')
    const mode = session.config.find((option) => option.category === 'mode')!
    const other = mode.choices!.find((choice) => choice.value !== mode.value)!.value
    const chosen = { model: 'deep', [mode.id]: other }
    for (const [optionId, value] of Object.entries(chosen)) {
      await first.window.request('sessions.setConfigOption', { sessionId: id, optionId, value })
    }
    await send(first.window, id, text('first message'))
    hosts.splice(hosts.indexOf(first.host), 1)
    await first.host.stop()

    const { window, agent } = await start({ dir, agentId })
    await window.open(id)
    agent.refuse = gone
    const attachment = await window.request('attachments.add', {
      source: { bytes: PNG, mimeType: 'image/png', name: 'shot.png' },
      thumb: null,
    })
    await send(window, id, [
      ...text('second message'),
      { type: 'ref', ref: { kind: 'attachment', attachment } },
    ])
    expect(agent.prompts).toHaveLength(1)
    expect(agent.prompts[0]!.kinds).toContain('image')
    expect(agent.prompts[0]!.config).toMatchObject(chosen)
    const { config } = window.thread(id).session
    expect(config.find((option) => option.id === 'model')?.value).toBe('deep')
    expect(config.find((option) => option.id === mode.id)?.value).toBe(other)
  })
})

describe('a session that could not be taken up for another reason', () => {
  const failed = (details: string): Refuse => {
    return () => ({ code: -32603, message: 'Internal error', data: { details } })
  }

  it.each<[string, Refuse]>([
    ['the network', failed('fetch failed: connect ECONNREFUSED 127.0.0.1:443')],
    ['an expired sign-in', () => ({ code: -32000, message: 'Authentication required' })],
    ['an expired token', failed('OAuth token has expired')],
    ['a timeout', failed('Request timed out')],
    ['a crash', () => 'crash'],
    ['a tool server without its session', failed('MCP server "docs": Session not found')],
    ['a missing file', () => ({ code: -32002, message: 'Resource not found: /work/a.md' })],
    ['words that say nothing', failed('ACP session load was cancelled')],
  ])('is kept, and gets the message once on Retry: %s', async (_, refuse) => {
    const { window, agent, id, old } = await restarted()
    agent.refuse = refuse
    await window.request('sessions.prompt', { sessionId: id, content: text('second message') })
    await window.untilStatus(id, 'failed', 'auth_required')
    expect(agent.prompts).toEqual([])
    expect(window.thread(id).session.acpSessionId).toBe(old)

    agent.refuse = () => null
    await window.request('sessions.retry', { sessionId: id })
    await window.until(() => window.summary(id)?.status === 'ready')
    expect(agent.prompts).toHaveLength(1)
    expect(agent.prompts[0]!.session).toBe(old)
    expect(users(window, id)).toEqual(['first message', 'second message'])
    expect(notices(window, id)).toEqual([])
  })
})
