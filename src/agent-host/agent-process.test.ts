import type { ChildProcess } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { describe, expect, it } from 'vitest'
import { spawnAgentWithRetry, type SpawnImpl } from './agent-process'
import type { LaunchSpec } from './catalog'
import { SpawnRetryAbortedError, sleepWithAbort } from './spawn-retry'

interface FakeChild extends EventEmitter {
  pid: number | undefined
  stdin: PassThrough
  stdout: PassThrough
  stderr: PassThrough
  kill: () => boolean
}

function makeFakeChild(pid?: number): FakeChild {
  const child = new EventEmitter() as FakeChild
  child.pid = pid
  child.stdin = new PassThrough()
  child.stdout = new PassThrough()
  child.stderr = new PassThrough()
  child.kill = () => true
  return child
}

function spawnErrno(code: string, message = `spawn ${code}`): NodeJS.ErrnoException {
  return Object.assign(new Error(message), { code, syscall: 'spawn' })
}

const CODEX_SPEC: LaunchSpec = {
  command: 'C:\\Users\\alice\\AppData\\Local\\Programs\\OpenAI\\Codex\\bin\\codex.exe',
  args: ['app-server'],
  env: {},
  shell: false,
  display: { command: 'codex.exe', args: ['app-server'], env: {} },
}

describe('spawnAgentWithRetry (#7028)', () => {
  it('retries synchronous EBUSY and ETXTBSY spawn throws and succeeds once the lock clears', async () => {
    const events: Array<{ event: string; detail?: string }> = []
    const sleeps: number[] = []
    let attempts = 0
    const healthy = makeFakeChild(4242)

    const spawnImpl = (() => {
      attempts++
      if (attempts === 1) throw spawnErrno('EBUSY')
      if (attempts === 2) throw spawnErrno('ETXTBSY')
      return healthy as unknown as ChildProcess
    }) as unknown as SpawnImpl

    const spawned = await spawnAgentWithRetry(CODEX_SPEC, {
      platform: 'win32',
      env: {},
      cwd: 'C:\\Temp\\codex-cwd',
      onStderr: () => {},
      onEvent: (event, detail) => events.push({ event, detail }),
      spawnImpl,
      retryDelaysMs: [10, 20, 40],
      sleep: async (ms) => {
        sleeps.push(ms)
        return true
      },
    })

    expect(attempts).toBe(3)
    expect(spawned.pid).toBe(4242)
    expect(spawned.child).toBe(healthy)
    expect(sleeps).toEqual([10, 20])
    expect(events).toEqual([
      { event: 'spawn retry', detail: 'EBUSY (attempt 1/4, retrying in 10ms)' },
      { event: 'spawn retry', detail: 'ETXTBSY (attempt 2/4, retrying in 20ms)' },
    ])
  })

  it('retries asynchronous pre-PID EBUSY error events and cleans up failed child streams and listeners', async () => {
    const failedChildren: FakeChild[] = []
    const events: Array<{ event: string; detail?: string }> = []
    let attempts = 0
    const healthy = makeFakeChild(5150)

    const spawnImpl = (() => {
      attempts++
      if (attempts <= 2) {
        const broken = makeFakeChild(undefined)
        failedChildren.push(broken)
        process.nextTick(() => broken.emit('error', spawnErrno('EBUSY')))
        return broken as unknown as ChildProcess
      }
      return healthy as unknown as ChildProcess
    }) as unknown as SpawnImpl

    const spawned = await spawnAgentWithRetry(CODEX_SPEC, {
      platform: 'win32',
      env: {},
      cwd: 'C:\\Temp\\codex-cwd',
      onStderr: () => {},
      onEvent: (event, detail) => events.push({ event, detail }),
      spawnImpl,
      retryDelaysMs: [5, 10, 20],
      sleep: async () => true,
    })

    expect(attempts).toBe(3)
    expect(spawned.pid).toBe(5150)
    expect(failedChildren).toHaveLength(2)
    for (const failed of failedChildren) {
      expect(failed.stdin.destroyed).toBe(true)
      expect(failed.stdout.destroyed).toBe(true)
      expect(failed.stderr.destroyed).toBe(true)
      expect(failed.listenerCount('exit')).toBe(0)
      expect(failed.listenerCount('spawn')).toBe(0)
    }
    expect(events.map((e) => e.event)).toEqual(['spawn retry', 'spawn retry'])
  })

  it('surfaces persistent synchronous EBUSY cleanly once bounded retries exhaust', async () => {
    let attempts = 0
    const spawnImpl = (() => {
      attempts++
      throw spawnErrno('EBUSY', 'spawn EBUSY')
    }) as unknown as SpawnImpl

    await expect(
      spawnAgentWithRetry(CODEX_SPEC, {
        platform: 'win32',
        env: {},
        cwd: 'C:\\Temp\\codex-cwd',
        onStderr: () => {},
        spawnImpl,
        retryDelaysMs: [5, 10],
        sleep: async () => true,
      }),
    ).rejects.toMatchObject({ code: 'EBUSY', message: 'spawn EBUSY' })
    expect(attempts).toBe(3)
  })

  it('surfaces persistent asynchronous EBUSY cleanly once bounded retries exhaust', async () => {
    let attempts = 0
    const spawnImpl = (() => {
      attempts++
      const broken = makeFakeChild(undefined)
      process.nextTick(() => broken.emit('error', spawnErrno('EBUSY', 'spawn codex.exe EBUSY')))
      return broken as unknown as ChildProcess
    }) as unknown as SpawnImpl

    await expect(
      spawnAgentWithRetry(CODEX_SPEC, {
        platform: 'win32',
        env: {},
        cwd: 'C:\\Temp\\codex-cwd',
        onStderr: () => {},
        spawnImpl,
        retryDelaysMs: [5, 10],
        sleep: async () => true,
      }),
    ).rejects.toMatchObject({ code: 'EBUSY', message: 'spawn codex.exe EBUSY' })
    expect(attempts).toBe(3)
  })

  it('does not retry non-busy errors (sync UNKNOWN or async ENOENT)', async () => {
    let syncAttempts = 0
    await expect(
      spawnAgentWithRetry(CODEX_SPEC, {
        platform: 'win32',
        env: {},
        cwd: 'C:\\Temp\\codex-cwd',
        onStderr: () => {},
        spawnImpl: (() => {
          syncAttempts++
          throw spawnErrno('UNKNOWN')
        }) as unknown as SpawnImpl,
        retryDelaysMs: [5, 10],
        sleep: async () => true,
      }),
    ).rejects.toMatchObject({ code: 'UNKNOWN' })
    expect(syncAttempts).toBe(1)

    let asyncAttempts = 0
    const notFound = await spawnAgentWithRetry(CODEX_SPEC, {
      platform: 'win32',
      env: {},
      cwd: 'C:\\Temp\\codex-cwd',
      onStderr: () => {},
      spawnImpl: (() => {
        asyncAttempts++
        const missing = makeFakeChild(undefined)
        process.nextTick(() =>
          missing.emit('error', spawnErrno('ENOENT', 'spawn codex.exe ENOENT')),
        )
        return missing as unknown as ChildProcess
      }) as unknown as SpawnImpl,
      retryDelaysMs: [5, 10],
      sleep: async () => true,
    })
    expect(asyncAttempts).toBe(1)
    expect(notFound.hasExited).toBe(true)
    await expect(notFound.exited).resolves.toEqual({
      code: null,
      signal: null,
      error: 'spawn codex.exe ENOENT',
      errorCode: 'ENOENT',
    })
  })

  it('aborts cleanly before spawning or mid-backoff without issuing another spawn', async () => {
    const preAborted = new AbortController()
    preAborted.abort('shutdown')
    let preAttempts = 0
    await expect(
      spawnAgentWithRetry(CODEX_SPEC, {
        platform: 'win32',
        env: {},
        cwd: 'C:\\Temp\\codex-cwd',
        onStderr: () => {},
        signal: preAborted.signal,
        spawnImpl: (() => {
          preAttempts++
          return makeFakeChild(100) as unknown as ChildProcess
        }) as unknown as SpawnImpl,
      }),
    ).rejects.toBeInstanceOf(SpawnRetryAbortedError)
    expect(preAttempts).toBe(0)

    const midController = new AbortController()
    let midAttempts = 0
    let markSleeping!: () => void
    const sleeping = new Promise<void>((resolve) => {
      markSleeping = resolve
    })

    const pending = spawnAgentWithRetry(CODEX_SPEC, {
      platform: 'win32',
      env: {},
      cwd: 'C:\\Temp\\codex-cwd',
      onStderr: () => {},
      signal: midController.signal,
      retryDelaysMs: [5_000, 5_000],
      sleep: (ms, signal) => {
        markSleeping()
        return sleepWithAbort(ms, signal)
      },
      spawnImpl: (() => {
        midAttempts++
        throw spawnErrno('EBUSY')
      }) as unknown as SpawnImpl,
    })

    await sleeping
    midController.abort('cancelled')
    await expect(pending).rejects.toBeInstanceOf(SpawnRetryAbortedError)
    expect(midAttempts).toBe(1)
  })
})
