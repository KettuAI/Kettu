import type { ChildProcess, SpawnOptions } from 'node:child_process'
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

describe('Windows .cmd and .bat launches (#8676)', () => {
  const SHIM = 'C:\\Users\\alice\\npm\\agent.cmd'

  async function launched(command: string, args: string[], shell = true) {
    const calls: Array<{ file: string; args: readonly string[]; options: SpawnOptions }> = []
    await spawnAgentWithRetry(
      { command, args, env: {}, shell, display: { command, args, env: {} } },
      {
        platform: 'win32',
        env: { NAME: 'expanded' },
        cwd: 'C:\\Temp',
        onStderr: () => {},
        spawnImpl: ((file: string, words: readonly string[], options: SpawnOptions) => {
          calls.push({ file, args: words, options })
          return makeFakeChild(4242) as unknown as ChildProcess
        }) as unknown as SpawnImpl,
        retryDelaysMs: [],
      },
    )
    return calls[0]!
  }

  it.each([
    ['literal-%NAME%-value', '"literal-%%cd:~,%NAME%%cd:~,%-value"'],
    ['%%', '"%%cd:~,%%%cd:~,%"'],
    ['C:\\50% off\\a.txt', '"C:\\50%%cd:~,% off\\a.txt"'],
    ['!NAME!', '"!NAME!"'],
    ['a^b&c|d<e>f(g)', '"a^b&c|d<e>f(g)"'],
    ['say "hi" & exit', '"say ""hi"" & exit"'],
    ['back\\"quote', '"back\\\\""quote"'],
    ['C:\\dir\\', '"C:\\dir\\\\"'],
    ['a b', '"a b"'],
    ['', '""'],
    ['*.ts', '"*.ts"'],
    ['--port=5173', '"--port=5173"'],
    ['C:\\plain\\path_1.txt', 'C:\\plain\\path_1.txt'],
  ])('passes %j to the script as given', async (arg, encoded) => {
    const call = await launched(SHIM, ['--flag', arg])
    expect(call.file).toBe(process.env.comspec ?? 'cmd.exe')
    expect(call.args).toEqual([
      '/e:on',
      '/v:off',
      '/d',
      '/s',
      '/c',
      `""${SHIM}" --flag ${encoded}"`,
    ])
    expect(call.options.windowsVerbatimArguments).toBe(true)
    expect(call.options.shell).toBeUndefined()
  })

  it('keeps a percent sign in the path of the script', async () => {
    const call = await launched('C:\\100% tools\\agent.bat', [])
    expect(call.args.at(-1)).toBe('""C:\\100%%cd:~,% tools\\agent.bat""')
  })

  it.each(['a\nb', 'a\r\nb', 'a\0b'])('refuses %j, which cmd.exe cannot pass on', async (arg) => {
    await expect(launched(SHIM, [arg])).rejects.toThrow(/line break/)
  })

  it('starts other programs directly with their arguments untouched', async () => {
    const args = ['%NAME%', 'a "b"', '', 'a\nb']
    const call = await launched('C:\\bin\\agent.exe', args, false)
    expect(call.file).toBe('C:\\bin\\agent.exe')
    expect(call.args).toEqual(args)
    expect(call.options.windowsVerbatimArguments).toBe(false)
  })
})
