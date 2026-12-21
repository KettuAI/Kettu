import { describe, expect, it } from 'vitest'
import {
  DEFAULT_SPAWN_BUSY_RETRY_DELAYS_MS,
  SpawnRetryAbortedError,
  isSpawnRetryAbortedError,
  isTransientSpawnBusyError,
  isTransientSpawnBusyFailure,
  retryTransientSpawnBusy,
  sleepWithAbort,
  transientSpawnBusyCode,
  transientSpawnBusyFailureCode,
} from './spawn-retry'

function spawnErrno(code: string, message = `spawn ${code}`): NodeJS.ErrnoException {
  return Object.assign(new Error(message), { code, syscall: 'spawn' })
}

describe('spawn-retry classification', () => {
  it('recognizes EBUSY and ETXTBSY by code, cause chain, and uncoded spawn message', () => {
    expect(transientSpawnBusyCode(spawnErrno('EBUSY'))).toBe('EBUSY')
    expect(transientSpawnBusyCode(spawnErrno('ETXTBSY'))).toBe('ETXTBSY')
    expect(isTransientSpawnBusyError(spawnErrno('EBUSY'))).toBe(true)
    expect(
      transientSpawnBusyCode(
        new Error('failed to start', { cause: spawnErrno('EBUSY', 'spawn codex.exe EBUSY') }),
      ),
    ).toBe('EBUSY')
    expect(transientSpawnBusyCode(new Error('spawn C:\\Tools\\codex.exe EBUSY'))).toBe('EBUSY')
    expect(transientSpawnBusyCode(new Error('spawn /tmp/codex ETXTBSY'))).toBe('ETXTBSY')
    expect(transientSpawnBusyFailureCode('EBUSY', 'any message')).toBe('EBUSY')
    expect(transientSpawnBusyFailureCode(undefined, 'spawn EBUSY')).toBe('EBUSY')
    expect(isTransientSpawnBusyFailure('ETXTBSY', undefined)).toBe(true)
  })

  it('rejects non-busy errno codes even if the message or path mentions EBUSY', () => {
    expect(transientSpawnBusyCode(spawnErrno('ENOENT', 'spawn C:\\EBUSY\\codex.exe ENOENT'))).toBe(
      null,
    )
    expect(transientSpawnBusyCode(spawnErrno('EACCES', 'spawn EBUSY EACCES'))).toBe(null)
    expect(transientSpawnBusyCode(spawnErrno('UNKNOWN', 'spawn UNKNOWN'))).toBe(null)
    expect(isTransientSpawnBusyError(new Error('resource EBUSY while deleting file'))).toBe(false)
    expect(isTransientSpawnBusyFailure('ENOENT', 'spawn EBUSY')).toBe(false)
    expect(isTransientSpawnBusyFailure(undefined, 'exited with code 1')).toBe(false)
  })
})

describe('sleepWithAbort', () => {
  it('resolves true when elapsed, false when pre-aborted or aborted mid-sleep', async () => {
    await expect(sleepWithAbort(0)).resolves.toBe(true)
    await expect(sleepWithAbort(5)).resolves.toBe(true)

    const preAborted = new AbortController()
    preAborted.abort('already-stopped')
    await expect(sleepWithAbort(50, preAborted.signal)).resolves.toBe(false)

    const midAbort = new AbortController()
    const started = Date.now()
    const waiting = sleepWithAbort(5_000, midAbort.signal)
    setTimeout(() => midAbort.abort('cancelled'), 10)
    await expect(waiting).resolves.toBe(false)
    expect(Date.now() - started).toBeLessThan(1_000)
  })
})

describe('retryTransientSpawnBusy', () => {
  it('retries transient EBUSY/ETXTBSY errors with bounded backoff and recovers cleanly', async () => {
    expect(DEFAULT_SPAWN_BUSY_RETRY_DELAYS_MS).toEqual([50, 100, 200, 400, 800])
    const sleeps: number[] = []
    const events: Array<{ attempt: number; maxAttempts: number; delayMs: number; code: string }> =
      []
    let calls = 0

    const result = await retryTransientSpawnBusy(
      () => {
        calls++
        if (calls === 1) throw spawnErrno('EBUSY')
        if (calls === 2) throw spawnErrno('ETXTBSY')
        return 'started'
      },
      {
        delaysMs: [10, 20, 40],
        sleep: async (ms) => {
          sleeps.push(ms)
          return true
        },
        onRetry: (event) => events.push(event),
      },
    )

    expect(result).toBe('started')
    expect(calls).toBe(3)
    expect(sleeps).toEqual([10, 20])
    expect(events).toEqual([
      { attempt: 1, maxAttempts: 4, delayMs: 10, code: 'EBUSY' },
      { attempt: 2, maxAttempts: 4, delayMs: 20, code: 'ETXTBSY' },
    ])
  })

  it('surfaces the final error cleanly once bounded retries are exhausted', async () => {
    let calls = 0
    await expect(
      retryTransientSpawnBusy(
        () => {
          calls++
          throw spawnErrno('EBUSY', `spawn EBUSY #${calls}`)
        },
        {
          delaysMs: [5, 10],
          sleep: async () => true,
        },
      ),
    ).rejects.toMatchObject({ code: 'EBUSY', message: 'spawn EBUSY #3' })
    expect(calls).toBe(3)
  })

  it('does not retry non-busy errors', async () => {
    let calls = 0
    await expect(
      retryTransientSpawnBusy(
        () => {
          calls++
          throw spawnErrno('ENOENT')
        },
        {
          delaysMs: [5, 10],
          sleep: async () => true,
        },
      ),
    ).rejects.toMatchObject({ code: 'ENOENT' })
    expect(calls).toBe(1)
  })

  it('cancels immediately without extra attempts when aborted during retry backoff', async () => {
    const controller = new AbortController()
    let calls = 0
    let releaseAttempt1!: () => void
    const enteredSleep = new Promise<void>((resolve) => {
      releaseAttempt1 = resolve
    })

    const running = retryTransientSpawnBusy(
      () => {
        calls++
        throw spawnErrno('EBUSY')
      },
      {
        signal: controller.signal,
        delaysMs: [5_000, 5_000],
        sleep: (ms, signal) => {
          releaseAttempt1()
          return sleepWithAbort(ms, signal)
        },
      },
    )

    await enteredSleep
    controller.abort('stop-requested')
    const error = await running.catch((err: unknown) => err)
    expect(isSpawnRetryAbortedError(error)).toBe(true)
    expect(error).toBeInstanceOf(SpawnRetryAbortedError)
    expect(calls).toBe(1)
  })
})
