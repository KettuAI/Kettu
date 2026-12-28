import type { ChildProcess } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { describe, expect, it } from 'vitest'
import { programFailure, runProgram } from './adapter-install'
import type { SpawnImpl } from './agent-process'
import { sleepWithAbort } from './spawn-retry'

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

describe('runProgram transient EBUSY/ETXTBSY spawn retry (#7028)', () => {
  it('retries transient sync EBUSY and async EBUSY errors and succeeds once unlocked', async () => {
    const failedAsync: FakeChild[] = []
    const sleeps: number[] = []
    let attempts = 0

    const run = await runProgram({
      program: 'C:\\Tools\\codex.exe',
      args: ['--version'],
      cwd: 'C:\\Temp',
      env: {},
      platform: 'win32',
      timeoutMs: 5_000,
      retryDelaysMs: [10, 20, 40],
      sleep: async (ms) => {
        sleeps.push(ms)
        return true
      },
      spawnImpl: (() => {
        attempts++
        if (attempts === 1) throw spawnErrno('EBUSY')
        if (attempts === 2) {
          const broken = makeFakeChild(undefined)
          failedAsync.push(broken)
          process.nextTick(() => broken.emit('error', spawnErrno('EBUSY')))
          return broken as unknown as ChildProcess
        }
        const ok = makeFakeChild(9001)
        process.nextTick(() => {
          ok.stdout.write('codex-cli 0.166.0\n')
          ok.stdout.end()
          ok.stderr.end()
          ok.emit('close', 0, null)
        })
        return ok as unknown as ChildProcess
      }) as unknown as SpawnImpl,
    })

    expect(attempts).toBe(3)
    expect(sleeps).toEqual([10, 20])
    expect(run.code).toBe(0)
    expect(run.error).toBeUndefined()
    expect(run.stdout).toBe('codex-cli 0.166.0\n')
    expect(programFailure('codex', run, 5_000)).toBeNull()
    expect(failedAsync).toHaveLength(1)
    expect(failedAsync[0]!.stdin.destroyed).toBe(true)
    expect(failedAsync[0]!.stdout.destroyed).toBe(true)
    expect(failedAsync[0]!.stderr.destroyed).toBe(true)
  })

  it('surfaces persistent EBUSY cleanly with errorCode once bounded retries exhaust', async () => {
    let attempts = 0
    const run = await runProgram({
      program: 'C:\\Tools\\codex.exe',
      args: ['logout'],
      cwd: 'C:\\Temp',
      env: {},
      platform: 'win32',
      timeoutMs: 5_000,
      retryDelaysMs: [5, 10],
      sleep: async () => true,
      spawnImpl: (() => {
        attempts++
        throw spawnErrno('EBUSY', 'spawn EBUSY')
      }) as unknown as SpawnImpl,
    })

    expect(attempts).toBe(3)
    expect(run.code).toBeNull()
    expect(run.error).toBe('spawn EBUSY')
    expect(run.errorCode).toBe('EBUSY')
    expect(run.timedOut).toBe(false)
    expect(run.aborted).toBe(false)
    expect(programFailure('codex logout', run, 5_000)).toContain('spawn EBUSY')
  })

  it('does not retry non-busy spawn failures', async () => {
    let attempts = 0
    const run = await runProgram({
      program: 'C:\\Tools\\codex.exe',
      args: ['--version'],
      cwd: 'C:\\Temp',
      env: {},
      platform: 'win32',
      timeoutMs: 5_000,
      retryDelaysMs: [5, 10],
      sleep: async () => true,
      spawnImpl: (() => {
        attempts++
        throw spawnErrno('UNKNOWN')
      }) as unknown as SpawnImpl,
    })

    expect(attempts).toBe(1)
    expect(run.error).toBe('spawn UNKNOWN')
    expect(run.errorCode).toBe('UNKNOWN')
  })

  it('respects signal cancellation during retry backoff without extra spawn attempts', async () => {
    const controller = new AbortController()
    let attempts = 0
    let markSleeping!: () => void
    const sleeping = new Promise<void>((resolve) => {
      markSleeping = resolve
    })

    const running = runProgram({
      program: 'C:\\Tools\\codex.exe',
      args: ['--version'],
      cwd: 'C:\\Temp',
      env: {},
      platform: 'win32',
      timeoutMs: 10_000,
      signal: controller.signal,
      retryDelaysMs: [5_000, 5_000],
      sleep: (ms, signal) => {
        markSleeping()
        return sleepWithAbort(ms, signal)
      },
      spawnImpl: (() => {
        attempts++
        throw spawnErrno('EBUSY')
      }) as unknown as SpawnImpl,
    })

    await sleeping
    controller.abort('user-cancelled')
    const run = await running
    expect(attempts).toBe(1)
    expect(run.aborted).toBe(true)
    expect(run.timedOut).toBe(false)
    expect(run.error).toBeUndefined()
  })

  it('respects overall timeoutMs while waiting in retry backoff', async () => {
    let attempts = 0
    const started = Date.now()
    const run = await runProgram({
      program: 'C:\\Tools\\codex.exe',
      args: ['--version'],
      cwd: 'C:\\Temp',
      env: {},
      platform: 'win32',
      timeoutMs: 30,
      retryDelaysMs: [5_000, 5_000],
      spawnImpl: (() => {
        attempts++
        throw spawnErrno('EBUSY')
      }) as unknown as SpawnImpl,
    })

    expect(attempts).toBe(1)
    expect(run.timedOut).toBe(true)
    expect(run.aborted).toBe(false)
    expect(Date.now() - started).toBeLessThan(1_000)
  })
})

describe('runProgram bounded stdout accumulation (#12312)', () => {
  it('caps retained stdout at maxStdoutBytes without splitting UTF-8 while streaming full output', async () => {
    const streamedStdout: string[] = []
    const streamedOutput: string[] = []
    const run = await runProgram({
      program: '/usr/bin/fake',
      args: ['install'],
      cwd: '/tmp',
      env: {},
      platform: 'darwin',
      timeoutMs: 5_000,
      maxStdoutBytes: 10,
      onStdout: (chunk) => streamedStdout.push(chunk),
      onOutput: (chunk) => streamedOutput.push(chunk),
      spawnImpl: (() => {
        const child = makeFakeChild(9010)
        process.nextTick(() => {
          // 8 ASCII bytes + 4-byte emoji exceeds 10 bytes: emoji must not be split into U+FFFD.
          child.stdout.write('12345678')
          child.stdout.write('😀tail-line\n')
          child.stdout.write('final-line\n')
          child.stdout.end()
          child.stderr.write('stderr-line\n')
          child.stderr.end()
          child.emit('close', 0, null)
        })
        return child as unknown as ChildProcess
      }) as unknown as SpawnImpl,
    })

    expect(run.code).toBe(0)
    expect(run.stdout).toBe('12345678')
    expect(Buffer.byteLength(run.stdout, 'utf8')).toBeLessThanOrEqual(10)
    expect(run.stdout).not.toContain('\ufffd')
    expect(run.stdoutTruncated).toBe(true)
    expect(streamedStdout.join('')).toBe('12345678😀tail-line\nfinal-line\n')
    expect(streamedOutput.join('')).toContain('final-line\n')
    expect(run.output.toString()).toContain('final-line\n')
    expect(run.output.toString()).toContain('stderr-line\n')
  })

  it('supports maxStdoutBytes: 0 while keeping TextRing and callbacks intact, and omits stdoutTruncated when within cap', async () => {
    const onOutput: string[] = []
    const skipped = await runProgram({
      program: '/usr/bin/fake',
      args: ['install'],
      cwd: '/tmp',
      env: {},
      platform: 'darwin',
      timeoutMs: 5_000,
      maxStdoutBytes: 0,
      onOutput: (chunk) => onOutput.push(chunk),
      spawnImpl: (() => {
        const child = makeFakeChild(9011)
        process.nextTick(() => {
          child.stdout.write('verbose output\n')
          child.stdout.end()
          child.stderr.end()
          child.emit('close', 0, null)
        })
        return child as unknown as ChildProcess
      }) as unknown as SpawnImpl,
    })

    expect(skipped.stdout).toBe('')
    expect(skipped.stdoutTruncated).toBe(true)
    expect(onOutput.join('')).toBe('verbose output\n')
    expect(skipped.output.toString()).toBe('verbose output\n')

    const exact = await runProgram({
      program: '/usr/bin/fake',
      args: ['--version'],
      cwd: '/tmp',
      env: {},
      platform: 'darwin',
      timeoutMs: 5_000,
      maxStdoutBytes: 6,
      spawnImpl: (() => {
        const child = makeFakeChild(9012)
        process.nextTick(() => {
          child.stdout.write('1.2.3\n')
          child.stdout.end()
          child.stderr.end()
          child.emit('close', 0, null)
        })
        return child as unknown as ChildProcess
      }) as unknown as SpawnImpl,
    })

    expect(exact.stdout).toBe('1.2.3\n')
    expect(exact.stdoutTruncated).toBeUndefined()
  })
})
