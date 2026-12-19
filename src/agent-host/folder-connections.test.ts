import { describe, expect, it, vi } from 'vitest'
import type { AgentConnection, SessionOptions, SessionTarget } from './connection'
import { FolderConnections } from './folder-connections'

interface Fake {
  connection: AgentConnection
  close: ReturnType<typeof vi.fn>
  prompt: ReturnType<typeof vi.fn>
  /** The subagents it was asked to load, with the parent session of each. */
  loaded: [string, string][]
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
  const loaded: [string, string][] = []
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
    ensureSubagentLoaded: (childId: string, parentId: string) => {
      loaded.push([childId, parentId])
      return Promise.resolve()
    },
    register: () => {},
    unregister: () => {},
    reopen: () => {},
    rootOf: (id: string) => id,
  } as unknown as AgentConnection
  return { connection, close, prompt, loaded }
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
    makeForProvider: (_held, launch, cwd, signal) => {
      const fake = fakeConnection()
      own.push({ fake, env: launch.env, cwd, signal, args: launch.args })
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

  it('asks the process that runs the parent session to load a subagent', async () => {
    const { folders, held, own } = setup()
    // Each fake numbers its own sessions from s1, so the shared one is taken past the process's.
    await folders.newSession('/other')
    const off = await folders.newSession('/other')
    const on = await folders.newSession('/work', onProvider)

    await folders.ensureSubagentLoaded!('child-1', on.sessionId)
    await folders.ensureSubagentLoaded!('child-2', off.sessionId)

    expect(own[0]!.fake.loaded).toEqual([['child-1', on.sessionId]])
    expect(held.loaded).toEqual([['child-2', off.sessionId]])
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

describe('FolderConnections with a shared process', () => {
  function sharedSetup() {
    const made: boolean[] = []
    const held = fakeConnection()
    const own: {
      fake: Fake
      env: Readonly<Record<string, string>>
      args?: readonly string[]
      files?: Readonly<Record<string, string>>
    }[] = []
    const folders = new FolderConnections({
      shared: true,
      make: (isHeld) => {
        made.push(isHeld)
        return held.connection
      },
      makeForProvider: async (_held, launch) => {
        await settle()
        const fake = fakeConnection()
        own.push({ fake, env: launch.env, args: launch.args, files: launch.files })
        return fake.connection
      },
    })
    return { folders, held, own, made }
  }
  const trusted = { projectTrusted: true } as unknown as SessionOptions

  it('keeps every session off a provider on the one process, whether or not its folder is trusted', async () => {
    const { folders, held, made } = sharedSetup()
    const first = await folders.newSession('/trusted', trusted)
    const second = await folders.newSession('/other')
    await folders.prompt(first.sessionId, [])
    await folders.prompt(second.sessionId, [])

    expect(made).toEqual([true])
    expect(held.prompt).toHaveBeenCalledTimes(2)
  })

  it('starts a process of its own for a launch with only files, handing the files over', async () => {
    const { folders, held, own } = sharedSetup()
    const onFiles = {
      providerLaunch: { env: {}, files: { 'config.toml': 'x = 1' } },
    } as unknown as SessionOptions
    const { sessionId } = await folders.newSession('/work', onFiles)
    await folders.prompt(sessionId, [])

    expect(own).toHaveLength(1)
    expect(own[0]!.files).toEqual({ 'config.toml': 'x = 1' })
    expect(own[0]!.fake.prompt).toHaveBeenCalledOnce()
    expect(held.prompt).not.toHaveBeenCalled()
  })

  it('does not start a process for a launch that carries nothing', async () => {
    const { folders, held, own } = sharedSetup()
    const empty = { providerLaunch: { env: {} } } as unknown as SessionOptions
    const { sessionId } = await folders.newSession('/work', empty)
    await folders.prompt(sessionId, [])

    expect(own).toHaveLength(0)
    expect(held.prompt).toHaveBeenCalledOnce()
  })
})

describe('FolderConnections trusted folder opening lifecycle', () => {
  it('clears the opening lock and recovers when trusted connection initialization fails', async () => {
    const held = fakeConnection()
    const opened: Fake[] = []
    let trustedAttempts = 0
    const folders = new FolderConnections({
      make: (isHeld) => {
        if (isHeld) return held.connection
        trustedAttempts++
        const fake = fakeConnection()
        if (trustedAttempts === 1) {
          fake.connection.initialize = () => Promise.reject(new Error('early exit'))
        }
        opened.push(fake)
        return fake.connection
      },
    })

    await expect(folders.newSession('/work', { projectTrusted: true })).rejects.toThrow(
      'early exit',
    )
    expect(opened[0]!.close).toHaveBeenCalledOnce()
    expect(folders.isClosed).toBe(false)

    const session = await folders.newSession('/work', { projectTrusted: true })
    expect(session.sessionId).toBe('s1')
    expect(opened).toHaveLength(2)
    expect(opened[1]!.close).not.toHaveBeenCalled()
  })

  it('aborts and closes an in-flight trusted connection when FolderConnections closes', async () => {
    const held = fakeConnection()
    const pending = fakeConnection()
    let seenSignal: AbortSignal | undefined
    pending.connection.initialize = (_appVersion, signal) => {
      seenSignal = signal
      return new Promise(() => {})
    }
    const folders = new FolderConnections({
      make: (isHeld) => (isHeld ? held.connection : pending.connection),
    })

    const opening = folders.newSession('/work', { projectTrusted: true })
    await settle()
    folders.close()

    await expect(opening).rejects.toMatchObject({ kind: 'closed' })
    expect(seenSignal?.aborted).toBe(true)
    expect(pending.close).toHaveBeenCalledOnce()
    expect(held.close).toHaveBeenCalledOnce()
  })

  it('rejects an aborted caller without leaking or locking shared trusted initialization', async () => {
    const held = fakeConnection()
    const shared = fakeConnection()
    let finishInit!: () => void
    shared.connection.initialize = () =>
      new Promise((resolve) => {
        finishInit = () => resolve({ capabilities: {} } as never)
      })
    const folders = new FolderConnections({
      make: (isHeld) => (isHeld ? held.connection : shared.connection),
    })

    const abort = new AbortController()
    const abortedCaller = folders.newSession('/work', {
      projectTrusted: true,
      signal: abort.signal,
    })
    const waitingCaller = folders.newSession('/work', { projectTrusted: true })
    await settle()

    const reason = new Error('caller cancelled')
    abort.abort(reason)
    await expect(abortedCaller).rejects.toBe(reason)

    finishInit()
    const opened = await waitingCaller
    expect(opened.sessionId).toBe('s1')
    expect(shared.close).not.toHaveBeenCalled()
  })
})
