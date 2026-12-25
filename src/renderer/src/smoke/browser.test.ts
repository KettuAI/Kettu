import { EventEmitter } from 'node:events'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  closeSmokeBrowser,
  type BrowserProcessHandle,
  type SmokeBrowserClient,
  type SmokeBrowserServer,
  type SmokePreviewServer,
} from './browser'

interface FakeProcess extends BrowserProcessHandle {
  pid: number
  exitCode: number | null
  signalCode: BrowserProcessHandle['signalCode']
  kill: ReturnType<typeof vi.fn<BrowserProcessHandle['kill']>>
  finish(code: number | null, signal: BrowserProcessHandle['signalCode']): void
}

function makeFakeProcess(pid = 42_420, exitOnDirectKill = false): FakeProcess {
  const emitter = new EventEmitter()
  const proc: FakeProcess = {
    pid,
    exitCode: null,
    signalCode: null,
    once(event, listener) {
      emitter.once(event, listener)
      return proc
    },
    off(event, listener) {
      emitter.off(event, listener)
      return proc
    },
    kill: vi.fn((signal) => {
      if (exitOnDirectKill && proc.exitCode === null && proc.signalCode === null) {
        proc.finish(null, typeof signal === 'string' ? signal : 'SIGKILL')
        return true
      }
      return false
    }),
    finish(code, signal) {
      proc.exitCode = code
      proc.signalCode = signal
      emitter.emit('exit', code, signal)
    },
  }
  return proc
}

function deferred<T = void>(): {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (error: unknown) => void
} {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

describe('closeSmokeBrowser', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('closes the browser and preview server cleanly and concurrently without force-killing', async () => {
    vi.useFakeTimers()
    const proc = makeFakeProcess()
    const browserGate = deferred()
    const serverGate = deferred()
    const events: string[] = []

    const browser: SmokeBrowserClient = {
      close: vi.fn(async () => {
        events.push('client:start')
      }),
    }
    const browserServer: SmokeBrowserServer = {
      close: vi.fn(async () => {
        events.push('browser:start')
        await browserGate.promise
        proc.finish(0, null)
        events.push('browser:done')
      }),
      kill: vi.fn(async () => {
        proc.finish(null, 'SIGKILL')
      }),
      process: () => proc,
    }
    const closeAllConnections = vi.fn()
    const server: SmokePreviewServer = {
      close: vi.fn(async () => {
        events.push('server:start')
        await serverGate.promise
        events.push('server:done')
      }),
      httpServer: { closeAllConnections },
    }

    const done = closeSmokeBrowser({
      browser,
      browserServer,
      server,
      closeTimeoutMs: 4_000,
      killTimeoutMs: 4_000,
      serverTimeoutMs: 4_000,
    })

    // Both browser and preview server start closing right away without waiting for each other.
    expect(events).toEqual(['client:start', 'browser:start', 'server:start'])

    serverGate.resolve()
    await Promise.resolve()
    browserGate.resolve()
    await done

    expect(browserServer.kill).not.toHaveBeenCalled()
    expect(proc.kill).not.toHaveBeenCalled()
    expect(closeAllConnections).not.toHaveBeenCalled()
  })

  it('force-kills the launched browser process and succeeds when close() never returns', async () => {
    vi.useFakeTimers()
    const proc = makeFakeProcess()
    const never = new Promise<void>(() => {})
    const closeAllConnections = vi.fn()

    const browser: SmokeBrowserClient = {
      close: vi.fn(() => never),
    }
    const browserServer: SmokeBrowserServer = {
      close: vi.fn(() => never),
      kill: vi.fn(async () => {
        proc.finish(null, 'SIGKILL')
      }),
      process: () => proc,
    }
    const server: SmokePreviewServer = {
      close: vi.fn(() => never),
      httpServer: { closeAllConnections },
    }

    const done = closeSmokeBrowser({
      browser,
      browserServer,
      server,
      closeTimeoutMs: 3_000,
      killTimeoutMs: 3_000,
      serverTimeoutMs: 3_000,
    })

    // Still waiting gracefully before the close timeout elapses.
    await vi.advanceTimersByTimeAsync(2_999)
    expect(browserServer.kill).not.toHaveBeenCalled()
    expect(closeAllConnections).not.toHaveBeenCalled()

    await vi.advanceTimersByTimeAsync(1)
    await expect(done).resolves.toBeUndefined()

    expect(browserServer.kill).toHaveBeenCalledTimes(1)
    expect(proc.signalCode).toBe('SIGKILL')
    expect(closeAllConnections).toHaveBeenCalledTimes(1)
  })

  it('falls back to killing the launched process handle when browserServer.kill() rejects', async () => {
    vi.useFakeTimers()
    const proc = makeFakeProcess(42_421, true)
    const never = new Promise<void>(() => {})

    const browserServer: SmokeBrowserServer = {
      close: vi.fn(() => never),
      kill: vi.fn(async () => {
        throw new Error('kill IPC failed')
      }),
      process: () => proc,
    }

    const done = closeSmokeBrowser({
      browserServer,
      closeTimeoutMs: 2_000,
      killTimeoutMs: 2_000,
    })

    await vi.advanceTimersByTimeAsync(2_000)
    await expect(done).resolves.toBeUndefined()

    expect(browserServer.kill).toHaveBeenCalledTimes(1)
    expect(proc.kill).toHaveBeenCalledWith('SIGKILL')
    expect(proc.signalCode).toBe('SIGKILL')
  })

  it('fails when the browser process stays alive after force-kill', async () => {
    vi.useFakeTimers()
    const proc = makeFakeProcess(55_123, false)
    const never = new Promise<void>(() => {})

    const browserServer: SmokeBrowserServer = {
      close: vi.fn(() => never),
      kill: vi.fn(async () => {}),
      process: () => proc,
    }

    const done = closeSmokeBrowser({
      browserServer,
      closeTimeoutMs: 3_000,
      killTimeoutMs: 2_000,
    })
    const assertion = expect(done).rejects.toThrow(/55123.*did not exit/i)

    await vi.advanceTimersByTimeAsync(3_000)
    expect(browserServer.kill).toHaveBeenCalledTimes(1)
    expect(proc.kill).toHaveBeenCalledWith('SIGKILL')

    await vi.advanceTimersByTimeAsync(2_000)
    await assertion
  })

  it('fails when force-kill never resolves and the browser process stays alive', async () => {
    vi.useFakeTimers()
    const proc = makeFakeProcess(55_124, false)
    const never = new Promise<void>(() => {})

    const browserServer: SmokeBrowserServer = {
      close: vi.fn(() => never),
      kill: vi.fn(() => never),
      process: () => proc,
    }

    const done = closeSmokeBrowser({
      browserServer,
      closeTimeoutMs: 3_000,
      killTimeoutMs: 2_000,
    })
    const assertion = expect(done).rejects.toThrow(/55124.*did not exit/i)

    await vi.advanceTimersByTimeAsync(3_000)
    expect(browserServer.kill).toHaveBeenCalledTimes(1)

    await vi.advanceTimersByTimeAsync(3_000)
    await assertion
    expect(proc.kill).toHaveBeenCalledWith('SIGKILL')
  })

  it('fails immediately when both browserServer.kill() and direct process kill throw', async () => {
    vi.useFakeTimers()
    const proc = makeFakeProcess(55_125, false)
    proc.kill.mockImplementation(() => {
      throw new Error('EPERM')
    })
    const never = new Promise<void>(() => {})

    const browserServer: SmokeBrowserServer = {
      close: vi.fn(() => never),
      kill: vi.fn(async () => {
        throw new Error('kill failed')
      }),
      process: () => proc,
    }

    const done = closeSmokeBrowser({
      browserServer,
      closeTimeoutMs: 2_000,
      killTimeoutMs: 5_000,
    })
    const assertion = expect(done).rejects.toThrow(/55125.*did not exit/i)

    await vi.advanceTimersByTimeAsync(2_000)
    await assertion
  })

  it('force-kills the browser process immediately when close() rejects while it is still running', async () => {
    vi.useFakeTimers()
    const proc = makeFakeProcess(55_126)

    const browserServer: SmokeBrowserServer = {
      close: vi.fn(async () => {
        throw new Error('browser channel closed')
      }),
      kill: vi.fn(async () => {
        proc.finish(null, 'SIGKILL')
      }),
      process: () => proc,
    }

    await expect(
      closeSmokeBrowser({
        browserServer,
        closeTimeoutMs: 5_000,
        killTimeoutMs: 5_000,
      }),
    ).resolves.toBeUndefined()

    expect(browserServer.kill).toHaveBeenCalledTimes(1)
    expect(proc.signalCode).toBe('SIGKILL')
  })

  it('does not fail when kill() stalls after the browser process has already exited', async () => {
    vi.useFakeTimers()
    const proc = makeFakeProcess(55_127)
    const never = new Promise<void>(() => {})

    const browserServer: SmokeBrowserServer = {
      close: vi.fn(() => never),
      kill: vi.fn(() => {
        proc.finish(null, 'SIGKILL')
        return never
      }),
      process: () => proc,
    }

    const done = closeSmokeBrowser({
      browserServer,
      closeTimeoutMs: 2_000,
      killTimeoutMs: 2_000,
    })

    await vi.advanceTimersByTimeAsync(2_000)
    expect(browserServer.kill).toHaveBeenCalledTimes(1)
    expect(proc.signalCode).toBe('SIGKILL')

    await vi.advanceTimersByTimeAsync(2_000)
    await expect(done).resolves.toBeUndefined()
  })
})
