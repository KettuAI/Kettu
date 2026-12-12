import { describe, expect, it, vi } from 'vitest'
import type { AgentConnection, SessionOptions, SessionTarget } from './connection'
import { FolderConnections } from './folder-connections'

interface Fake {
  connection: AgentConnection
  close: ReturnType<typeof vi.fn>
  prompt: ReturnType<typeof vi.fn>
}

function fakeConnection(): Fake {
  let end!: () => void
  const closed = new Promise<void>((resolve) => {
    end = resolve
  })
  let isClosed = false
  const close = vi.fn(() => {
    isClosed = true
    end()
  })
  const prompt = vi.fn(() => Promise.resolve({ stopReason: 'end_turn' }))
  let next = 0
  const connection = {
    closed,
    get isClosed() {
      return isClosed
    },
    close,
    prompt,
    initialize: () => Promise.resolve({ capabilities: {} }),
    newSession: () => Promise.resolve({ sessionId: `s${++next}`, config: [] }),
    loadSession: () => Promise.resolve({ config: [] }),
    closeSession: () => Promise.resolve(),
    register: () => {},
    unregister: () => {},
    reopen: () => {},
    rootOf: (id: string) => id,
  } as unknown as AgentConnection
  return { connection, close, prompt }
}

function setup() {
  const held = fakeConnection()
  const own: {
    fake: Fake
    env: Readonly<Record<string, string>>
    cwd: string
    signal: AbortSignal
    args?: readonly string[]
  }[] = []
  const folders = new FolderConnections({
    make: () => held.connection,
    makeForProvider: (_held, env, cwd, signal, args) => {
      const fake = fakeConnection()
      own.push({ fake, env, cwd, signal, args })
      return fake.connection
    },
  })
  return { folders, held, own }
}

const onProvider = {
  providerLaunch: {
    env: { GEMINI_MODEL: 'example-model' },
    args: ['--model', 'example-model'],
  },
} as unknown as SessionOptions
const target = {} as SessionTarget
const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0))

describe('FolderConnections on a model provider', () => {
  it('runs the session on a process of its own, started in its folder with the provider env', async () => {
    const { folders, held, own } = setup()
    const { sessionId } = await folders.newSession('/work', onProvider)
    await folders.prompt(sessionId, [])

    expect(own).toHaveLength(1)
    expect(own[0]!.env).toEqual({ GEMINI_MODEL: 'example-model' })
    expect(own[0]!.args).toEqual(['--model', 'example-model'])
    expect(own[0]!.cwd).toBe('/work')
    expect(own[0]!.fake.prompt).toHaveBeenCalledOnce()
    expect(held.prompt).not.toHaveBeenCalled()
  })

  it('stops that process once the host lets the session go without closing it', async () => {
    const { folders, held, own } = setup()
    const { sessionId } = await folders.newSession('/work', onProvider)
    folders.register(sessionId, target)

    folders.unregister(sessionId, target)
    await settle()

    expect(own[0]!.fake.close).toHaveBeenCalledOnce()
    expect(own[0]!.signal.aborted).toBe(true)
    expect(held.close).not.toHaveBeenCalled()
  })

  it('keeps it when a quiet load hands the session straight back', async () => {
    const { folders, own } = setup()
    await folders.loadSession('s1', '/work', onProvider)
    const quiet = {} as SessionTarget
    folders.register('s1', quiet)

    folders.unregister('s1', quiet)
    folders.reopen('s1')
    await settle()
    folders.register('s1', target)
    await folders.prompt('s1', [])

    expect(own[0]!.signal.aborted).toBe(false)
    expect(own[0]!.fake.prompt).toHaveBeenCalledOnce()
  })

  it('leaves it running when an older target of the session is unregistered', async () => {
    const { folders, own } = setup()
    const { sessionId } = await folders.newSession('/work', onProvider)
    folders.register(sessionId, {} as SessionTarget)
    folders.register(sessionId, target)

    folders.unregister(sessionId, {} as SessionTarget)
    await settle()

    expect(own[0]!.signal.aborted).toBe(false)
  })
})
