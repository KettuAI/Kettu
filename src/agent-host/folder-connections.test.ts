import { describe, expect, it, vi } from 'vitest'
import {
  AgentRequestError,
  type AgentConnection,
  type SessionOptions,
  type SessionTarget,
} from './connection'
import { FolderConnections } from './folder-connections'

interface Fake {
  connection: AgentConnection
  close: ReturnType<typeof vi.fn<() => void>>
  closeSession: ReturnType<typeof vi.fn>
  deleteSession: ReturnType<typeof vi.fn>
  removeHidden: ReturnType<typeof vi.fn>
  prompt: ReturnType<typeof vi.fn>
  /** The subagents it was asked to load, with the parent session of each. */
  loaded: [string, string][]
}

function fakeConnection(prefix = 's'): Fake {
  let end!: () => void
  const closed = new Promise<void>((resolve) => {
    end = resolve
  })
  let isClosed = false
  const close = vi.fn<() => void>(() => {
    if (isClosed) return
    isClosed = true
    end()
  })
  const closeSession = vi.fn(() => Promise.resolve())
  const deleteSession = vi.fn(() =>
    isClosed
      ? Promise.reject(new AgentRequestError('closed', 'Connection closed'))
      : Promise.resolve(),
  )
  const removeHidden = vi.fn(() => Promise.resolve())
  const prompt = vi.fn(() =>
    isClosed
      ? Promise.reject(new AgentRequestError('closed', 'Connection closed'))
      : Promise.resolve({ stopReason: 'end_turn' }),
  )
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
    newSession: () => Promise.resolve({ sessionId: `${prefix}${++next}`, config: [] }),
    loadSession: () => Promise.resolve({ config: [] }),
    closeSession,
    deleteSession,
    removeHidden,
    ensureSubagentLoaded: (childId: string, parentId: string) => {
      loaded.push([childId, parentId])
      return Promise.resolve()
    },
    register: () => {},
    unregister: () => {},
    reopen: () => {},
    rootOf: (id: string) => id,
  } as unknown as AgentConnection
  return { connection, close, closeSession, deleteSession, removeHidden, prompt, loaded }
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
      const fake = fakeConnection(`p${own.length + 1}-`)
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

  it('releases the provider process and clears session mapping on removeHidden()', async () => {
    const { folders, held, own } = setup()
    const activeHeld = await folders.newSession('/other')
    const activeProvider = await folders.newSession('/work', onProvider)
    const hidden = await folders.newSession('/work', { ...onProvider, hidden: 'titles' })
    const log = vi.fn()

    await folders.removeHidden(hidden.sessionId, log)
    await settle()

    expect(own[1]!.fake.removeHidden).toHaveBeenCalledOnce()
    expect(own[1]!.fake.removeHidden).toHaveBeenCalledWith(hidden.sessionId, log)
    expect(own[1]!.fake.close).toHaveBeenCalledOnce()
    expect(own[1]!.signal.aborted).toBe(true)

    expect(folders.isClosed).toBe(false)
    expect(held.close).not.toHaveBeenCalled()
    expect(own[0]!.fake.close).not.toHaveBeenCalled()
    expect(own[0]!.signal.aborted).toBe(false)

    // Active sessions on both held and other provider processes remain usable.
    await folders.prompt(activeHeld.sessionId, [])
    await folders.prompt(activeProvider.sessionId, [])
    expect(held.prompt).toHaveBeenCalledOnce()
    expect(own[0]!.fake.prompt).toHaveBeenCalledOnce()

    // The removed hidden session id is no longer mapped to the released provider process.
    await folders.prompt(hidden.sessionId, [])
    expect(own[1]!.fake.prompt).not.toHaveBeenCalled()
    expect(held.prompt).toHaveBeenCalledTimes(2)
  })

  it('still releases the provider process when removeHidden() rejects', async () => {
    const { folders, held, own } = setup()
    const hidden = await folders.newSession('/work', { ...onProvider, hidden: 'titles' })
    own[0]!.fake.removeHidden.mockRejectedValueOnce(new Error('cleanup failed'))

    await expect(folders.removeHidden(hidden.sessionId, () => {})).rejects.toThrow('cleanup failed')
    await settle()

    expect(own[0]!.fake.close).toHaveBeenCalledOnce()
    expect(own[0]!.signal.aborted).toBe(true)
    expect(held.close).not.toHaveBeenCalled()
    expect(folders.isClosed).toBe(false)
  })

  it('aborts the signal and keeps active sessions alive if the provider exits during removeHidden()', async () => {
    const { folders, held, own } = setup()
    const activeProvider = await folders.newSession('/work', onProvider)
    const hidden = await folders.newSession('/work', { ...onProvider, hidden: 'titles' })
    own[1]!.fake.removeHidden.mockImplementationOnce(async () => {
      own[1]!.fake.connection.close()
      await settle()
    })

    await folders.removeHidden(hidden.sessionId, () => {})
    await settle()

    expect(own[1]!.signal.aborted).toBe(true)
    expect(held.close).not.toHaveBeenCalled()
    expect(own[0]!.fake.close).not.toHaveBeenCalled()
    expect(folders.isClosed).toBe(false)
    await folders.prompt(activeProvider.sessionId, [])
    expect(own[0]!.fake.prompt).toHaveBeenCalledOnce()
  })

  it('isolates unexpected provider process exit without closing held, trusted, or other provider sessions', async () => {
    const held = fakeConnection()
    const trusted = fakeConnection()
    const own: { fake: Fake; signal: AbortSignal }[] = []
    let nextId = 0
    const uniqueSession = () => Promise.resolve({ sessionId: `u${++nextId}`, config: [] })
    held.connection.newSession = uniqueSession
    trusted.connection.newSession = uniqueSession
    const folders = new FolderConnections({
      make: (isHeld) => (isHeld ? held.connection : trusted.connection),
      makeForProvider: (_held, _launch, _cwd, signal) => {
        const fake = fakeConnection()
        fake.connection.newSession = uniqueSession
        own.push({ fake, signal })
        return fake.connection
      },
    })

    const heldSession = await folders.newSession('/untrusted')
    const trustedSession = await folders.newSession('/trusted', { projectTrusted: true })
    const liveProvider = await folders.newSession('/work', onProvider)
    const doomedProvider = await folders.newSession('/work', onProvider)
    const doomedHidden = await folders.newSession('/work', { ...onProvider, hidden: 'titles' })
    const doomedRegistered = await folders.newSession('/work', onProvider)
    folders.register(doomedRegistered.sessionId, target)

    // Unexpected exits of individual provider processes must not cascade-close the agent.
    own[1]!.fake.connection.close()
    own[2]!.fake.connection.close()
    own[3]!.fake.connection.close()
    await settle()

    expect(folders.isClosed).toBe(false)
    expect(held.close).not.toHaveBeenCalled()
    expect(trusted.close).not.toHaveBeenCalled()
    expect(own[0]!.fake.close).not.toHaveBeenCalled()
    expect(own[0]!.signal.aborted).toBe(false)
    // Unexpected exits leave the abort signal untouched so HostedRun can record abnormal exit info.
    expect(own[1]!.signal.aborted).toBe(false)
    expect(own[2]!.signal.aborted).toBe(false)
    expect(own[3]!.signal.aborted).toBe(false)

    // Active sessions on held, trusted, and other provider processes continue working.
    await folders.prompt(heldSession.sessionId, [])
    await folders.prompt(trustedSession.sessionId, [])
    await folders.prompt(liveProvider.sessionId, [])
    expect(held.prompt).toHaveBeenCalledOnce()
    expect(trusted.prompt).toHaveBeenCalledOnce()
    expect(own[0]!.fake.prompt).toHaveBeenCalledOnce()

    // Prompting the dead provider session fails closed on its own connection rather than leaking to held.
    await expect(folders.prompt(doomedProvider.sessionId, [])).rejects.toMatchObject({
      kind: 'closed',
    })
    expect(held.prompt).toHaveBeenCalledOnce()

    // Deleting a session whose provider process already died delegates storage deletion to held.
    await folders.deleteSession(doomedProvider.sessionId)
    expect(held.deleteSession).toHaveBeenCalledWith(doomedProvider.sessionId)
    expect(own[1]!.fake.deleteSession).not.toHaveBeenCalled()

    // removeHidden() on an already-exited hidden provider session cleans up on its own connection.
    await folders.removeHidden(doomedHidden.sessionId, () => {})
    expect(own[2]!.fake.removeHidden).toHaveBeenCalledOnce()
    expect(held.removeHidden).not.toHaveBeenCalled()

    // unregister() on a session whose provider process already died clears the stale mapping.
    folders.unregister(doomedRegistered.sessionId, target)
    await settle()
    await folders.prompt(doomedRegistered.sessionId, [])
    expect(held.prompt).toHaveBeenCalledTimes(2)
  })

  it('keeps held and trusted connections open when removeHidden() removes a non-provider session', async () => {
    const held = fakeConnection()
    const trusted = fakeConnection()
    let nextId = 0
    const uniqueSession = () => Promise.resolve({ sessionId: `n${++nextId}`, config: [] })
    held.connection.newSession = uniqueSession
    trusted.connection.newSession = uniqueSession
    const folders = new FolderConnections({
      make: (isHeld) => (isHeld ? held.connection : trusted.connection),
      makeForProvider: () => fakeConnection().connection,
    })

    const heldHidden = await folders.newSession('/untrusted', { hidden: 'titles' })
    const trustedHidden = await folders.newSession('/trusted', {
      projectTrusted: true,
      hidden: 'titles',
    })

    await folders.removeHidden(heldHidden.sessionId, () => {})
    await folders.removeHidden(trustedHidden.sessionId, () => {})
    await settle()

    expect(held.removeHidden).toHaveBeenCalledOnce()
    expect(trusted.removeHidden).toHaveBeenCalledOnce()
    expect(held.close).not.toHaveBeenCalled()
    expect(trusted.close).not.toHaveBeenCalled()
    expect(folders.isClosed).toBe(false)
  })

  it('does not release a parent provider connection when closing a subagent hosted on it', async () => {
    const { folders, own } = setup()
    const parent = await folders.newSession('/work', onProvider)
    own[0]!.fake.connection.rootOf = (id: string) => (id === 'child-1' ? parent.sessionId : id)

    await folders.closeSession('child-1')
    await settle()

    expect(own[0]!.fake.closeSession).toHaveBeenCalledWith('child-1')
    expect(own[0]!.fake.close).not.toHaveBeenCalled()
    expect(own[0]!.signal.aborted).toBe(false)
    await folders.prompt(parent.sessionId, [])
    expect(own[0]!.fake.prompt).toHaveBeenCalledOnce()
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
