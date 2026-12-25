import { getEventListeners } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ExternalConnectState } from '@shared/external-bots'
import type { ArchiveInstallOptions, InstalledArchive } from '../../archive-install'
import type { ExternalAccounts } from '../accounts'
import { ExternalConnecting, type ExternalConnectingBots } from '../connecting'
import { ensureMused, MUSED_VERSION } from './program'

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function fakeInstalled(dir: string): InstalledArchive {
  return {
    version: MUSED_VERSION,
    dir,
    url: 'https://example.test/mused.tar.gz',
    sha256: '0'.repeat(64),
    cmd: 'mused',
    args: [],
    installedAt: Date.now(),
  }
}

let root: string

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'kettu-mused-program-'))
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true, maxRetries: 3 })
})

describe('ensureMused shared download cancellation', () => {
  it('lets caller B finish when caller A cancels and removes listeners from both signals', async () => {
    const runs: Array<{
      signal: AbortSignal | undefined
      gate: ReturnType<typeof deferred<InstalledArchive>>
    }> = []
    const install = async (options: ArchiveInstallOptions): Promise<InstalledArchive> => {
      const gate = deferred<InstalledArchive>()
      runs.push({ signal: options.signal, gate })
      return gate.promise
    }

    const callerA = new AbortController()
    const callerB = new AbortController()
    const base = { root, platform: 'linux' as const, arch: 'x64', env: {}, install }

    const pA = ensureMused({ ...base, signal: callerA.signal })
    const pB = ensureMused({ ...base, signal: callerB.signal })
    await vi.waitFor(() => expect(runs).toHaveLength(1))

    callerA.abort()
    await expect(pA).rejects.toThrow()
    expect(runs[0]!.signal?.aborted).toBe(false)
    expect(getEventListeners(callerA.signal, 'abort')).toHaveLength(0)

    const dir = path.posix.join(root, 'mused', MUSED_VERSION)
    runs[0]!.gate.resolve(fakeInstalled(dir))
    await expect(pB).resolves.toBe(path.posix.join(dir, 'mused'))
    expect(getEventListeners(callerB.signal, 'abort')).toHaveLength(0)
  })

  it('keeps the download alive when a caller without a signal is still waiting', async () => {
    const runs: Array<{
      signal: AbortSignal | undefined
      gate: ReturnType<typeof deferred<InstalledArchive>>
    }> = []
    const install = async (options: ArchiveInstallOptions): Promise<InstalledArchive> => {
      const gate = deferred<InstalledArchive>()
      runs.push({ signal: options.signal, gate })
      return gate.promise
    }

    const callerB = new AbortController()
    const base = { root, platform: 'linux' as const, arch: 'x64', env: {}, install }

    const pNoSignal = ensureMused(base)
    const pB = ensureMused({ ...base, signal: callerB.signal })
    await vi.waitFor(() => expect(runs).toHaveLength(1))

    callerB.abort()
    await expect(pB).rejects.toThrow()
    expect(runs[0]!.signal?.aborted).toBe(false)
    expect(getEventListeners(callerB.signal, 'abort')).toHaveLength(0)

    const dir = path.posix.join(root, 'mused', MUSED_VERSION)
    runs[0]!.gate.resolve(fakeInstalled(dir))
    await expect(pNoSignal).resolves.toBe(path.posix.join(dir, 'mused'))
  })

  it('aborts the download when all callers cancel and starts fresh for an immediate next caller', async () => {
    const runs: Array<{
      signal: AbortSignal | undefined
      gate: ReturnType<typeof deferred<InstalledArchive>>
    }> = []
    const install = async (options: ArchiveInstallOptions): Promise<InstalledArchive> => {
      const gate = deferred<InstalledArchive>()
      runs.push({ signal: options.signal, gate })
      return gate.promise
    }

    const callerA = new AbortController()
    const callerB = new AbortController()
    const callerC = new AbortController()
    const base = { root, platform: 'linux' as const, arch: 'x64', env: {}, install }

    const pA = ensureMused({ ...base, signal: callerA.signal })
    const pB = ensureMused({ ...base, signal: callerB.signal })
    await vi.waitFor(() => expect(runs).toHaveLength(1))

    callerA.abort()
    await expect(pA).rejects.toThrow()
    expect(runs[0]!.signal?.aborted).toBe(false)

    // Last waiter cancels: underlying download aborts immediately.
    callerB.abort()
    await expect(pB).rejects.toThrow()
    expect(runs[0]!.signal?.aborted).toBe(true)
    expect(getEventListeners(callerA.signal, 'abort')).toHaveLength(0)
    expect(getEventListeners(callerB.signal, 'abort')).toHaveLength(0)

    // A new caller arrives BEFORE the first download finishes abort cleanup.
    const pC = ensureMused({ ...base, signal: callerC.signal })
    await vi.waitFor(() => expect(runs).toHaveLength(2))
    expect(runs[1]!.signal?.aborted).toBe(false)

    // Old download rejects later; it must not disturb or clear the new download.
    runs[0]!.gate.reject(new Error('Install stopped'))
    await Promise.resolve()

    const dir = path.posix.join(root, 'mused', MUSED_VERSION)
    runs[1]!.gate.resolve(fakeInstalled(dir))
    await expect(pC).resolves.toBe(path.posix.join(dir, 'mused'))
    expect(getEventListeners(callerC.signal, 'abort')).toHaveLength(0)
  })

  it('allows a fresh retry after a download failure and cleans up caller listeners', async () => {
    let calls = 0
    const dir = path.posix.join(root, 'mused', MUSED_VERSION)
    const install = async (): Promise<InstalledArchive> => {
      calls++
      if (calls === 1) throw new Error('network down')
      return fakeInstalled(dir)
    }

    const first = new AbortController()
    const second = new AbortController()
    const base = { root, platform: 'linux' as const, arch: 'x64', env: {}, install }

    await expect(ensureMused({ ...base, signal: first.signal })).rejects.toThrow('network down')
    expect(getEventListeners(first.signal, 'abort')).toHaveLength(0)

    await expect(ensureMused({ ...base, signal: second.signal })).resolves.toBe(
      path.posix.join(dir, 'mused'),
    )
    expect(calls).toBe(2)
    expect(getEventListeners(second.signal, 'abort')).toHaveLength(0)
  })

  it('rejects an already-aborted caller without starting or cancelling an active download', async () => {
    const runs: Array<{
      signal: AbortSignal | undefined
      gate: ReturnType<typeof deferred<InstalledArchive>>
    }> = []
    const install = async (options: ArchiveInstallOptions): Promise<InstalledArchive> => {
      const gate = deferred<InstalledArchive>()
      runs.push({ signal: options.signal, gate })
      return gate.promise
    }
    const base = { root, platform: 'linux' as const, arch: 'x64', env: {}, install }

    const aborted = new AbortController()
    aborted.abort()
    await expect(ensureMused({ ...base, signal: aborted.signal })).rejects.toThrow()
    expect(runs).toHaveLength(0)

    const live = new AbortController()
    const pLive = ensureMused({ ...base, signal: live.signal })
    await vi.waitFor(() => expect(runs).toHaveLength(1))

    await expect(ensureMused({ ...base, signal: aborted.signal })).rejects.toThrow()
    expect(runs[0]!.signal?.aborted).toBe(false)

    const dir = path.posix.join(root, 'mused', MUSED_VERSION)
    runs[0]!.gate.resolve(fakeInstalled(dir))
    await expect(pLive).resolves.toBe(path.posix.join(dir, 'mused'))
    expect(getEventListeners(live.signal, 'abort')).toHaveLength(0)
  })

  it('propagates all-cancelled abort through installArchive to fetch', async () => {
    let fetchSignal: AbortSignal | undefined
    let markStarted!: () => void
    const started = new Promise<void>((resolve) => {
      markStarted = resolve
    })

    const fakeFetch = ((_input: unknown, init?: RequestInit) => {
      fetchSignal = init?.signal ?? undefined
      markStarted()
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener(
          'abort',
          () => reject(init.signal?.reason ?? new Error('aborted')),
          { once: true },
        )
      })
    }) as typeof globalThis.fetch

    const callerA = new AbortController()
    const callerB = new AbortController()
    const base = { root, platform: 'linux' as const, arch: 'x64', env: {}, fetch: fakeFetch }

    const pA = ensureMused({ ...base, signal: callerA.signal })
    const pB = ensureMused({ ...base, signal: callerB.signal })
    await started

    callerA.abort()
    await expect(pA).rejects.toThrow()
    expect(fetchSignal?.aborted).toBe(false)

    callerB.abort()
    await expect(pB).rejects.toThrow()
    expect(fetchSignal?.aborted).toBe(true)
    expect(getEventListeners(callerA.signal, 'abort')).toHaveLength(0)
    expect(getEventListeners(callerB.signal, 'abort')).toHaveLength(0)
  })
})

describe('ExternalConnecting.signIn cancellation during mused download', () => {
  it('forwards AbortSignal to accounts.mused and cancels immediately while preparing', async () => {
    let receivedSignal: AbortSignal | undefined
    let markCalled!: () => void
    const called = new Promise<void>((resolve) => {
      markCalled = resolve
    })

    const accounts = {
      get: () => null,
      folder: (agentId: string) => path.join(root, agentId),
      musedAvailable: () => true,
      mused: (signal?: AbortSignal) => {
        receivedSignal = signal
        markCalled()
        return new Promise<string>((_resolve, reject) => {
          signal?.addEventListener('abort', () => reject(signal.reason ?? new Error('aborted')), {
            once: true,
          })
        })
      },
      musedBrowser: async () => null,
    } as unknown as ExternalAccounts

    const bots: ExternalConnectingBots = {
      botOf: () => null,
      accountOf: () => null,
      create: async () => 'bot-1',
      renewed: () => {},
    }

    const states: ExternalConnectState[] = []
    const connecting = new ExternalConnecting(
      accounts,
      bots,
      (state) => states.push(state),
      () => {},
    )

    const { connectId } = connecting.start({ provider: 'muse' })
    await called

    expect(receivedSignal).toBeDefined()
    expect(receivedSignal?.aborted).toBe(false)

    connecting.cancel(connectId)
    await vi.waitFor(() => {
      expect(connecting.state(connectId)).toEqual({ connectId, phase: 'cancelled' })
    })
    expect(receivedSignal?.aborted).toBe(true)
  })
})
