import type { ChildProcess } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { HostedSpawn, HostedSpawnOptions } from '../../driver'
import { CodexSignIn, type CodexLaunch } from './sign-in'

interface FakeChildRecord {
  child: ChildProcess
  stdin: PassThrough
  stdout: PassThrough
  signal: AbortSignal | undefined
  emitExit: () => void
  send: (message: object) => void
}

function createFakeChild(
  signal: AbortSignal | undefined,
  onRequest?: (
    req: { id?: number; method: string; params?: unknown },
    rec: FakeChildRecord,
  ) => void,
): FakeChildRecord {
  const emitter = new EventEmitter()
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const child = Object.assign(emitter, { stdin, stdout }) as unknown as ChildProcess
  const rec: FakeChildRecord = {
    child,
    stdin,
    stdout,
    signal,
    emitExit: () => {
      emitter.emit('exit', 0, null)
    },
    send: (message: object) => {
      stdout.write(`${JSON.stringify(message)}\n`)
    },
  }
  let buf = ''
  stdin.on('data', (chunk: Buffer) => {
    buf += chunk.toString('utf8')
    for (let at = buf.indexOf('\n'); at >= 0; at = buf.indexOf('\n')) {
      const line = buf.slice(0, at).trim()
      buf = buf.slice(at + 1)
      if (!line) continue
      const parsed = JSON.parse(line) as { id?: number; method: string; params?: unknown }
      onRequest?.(parsed, rec)
    }
  })
  return rec
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const LAUNCH: CodexLaunch = { command: '/fake/codex', args: [], env: {} }

afterEach(() => {
  vi.useRealTimers()
})

describe('CodexSignIn process lifecycle', () => {
  it('closes rpc and aborts spawn signal when initialize returns an error, then recovers on retry', async () => {
    const spawned: FakeChildRecord[] = []
    const spawn: HostedSpawn = (options: HostedSpawnOptions) => {
      const attempt = spawned.length
      const rec = createFakeChild(options.signal, (req, self) => {
        if (req.method === 'initialize') {
          if (attempt === 0) {
            self.send({
              jsonrpc: '2.0',
              id: req.id,
              error: { code: -32000, message: 'codex init failed' },
            })
          } else {
            self.send({ jsonrpc: '2.0', id: req.id, result: {} })
          }
          return
        }
        if (req.method === 'account/read') {
          self.send({
            jsonrpc: '2.0',
            id: req.id,
            result: {
              account: {
                email: 'user@example.com',
                workspaceRouting: {
                  chatgptAccountId: 'acc-1',
                  backendOrigin: 'https://chatgpt.com',
                },
              },
            },
          })
        }
      })
      spawned.push(rec)
      return rec.child
    }

    const signIn = new CodexSignIn({ spawn, launch: async () => LAUNCH })

    await expect(signIn.account()).rejects.toThrow('codex init failed')
    expect(spawned).toHaveLength(1)
    expect(spawned[0]!.signal).toBeDefined()
    expect(spawned[0]!.signal?.aborted).toBe(true)
    expect(spawned[0]!.stdin.writableEnded).toBe(true)

    const info = await signIn.account()
    expect(info).toEqual({ id: 'acc-1', name: null, email: 'user@example.com' })
    expect(spawned).toHaveLength(2)
    expect(spawned[1]!.signal?.aborted).toBe(false)

    // Late exit from the first child must not clear the second running connection.
    spawned[0]!.emitExit()
    await signIn.account()
    expect(spawned).toHaveLength(2)

    signIn.close()
    expect(spawned[1]!.signal?.aborted).toBe(true)
    expect(spawned[1]!.stdin.writableEnded).toBe(true)
  })

  it('closes rpc and aborts spawn signal when initialize times out', async () => {
    vi.useFakeTimers()
    const spawned: FakeChildRecord[] = []
    const spawn: HostedSpawn = (options: HostedSpawnOptions) => {
      const rec = createFakeChild(options.signal)
      spawned.push(rec)
      return rec.child
    }

    const signIn = new CodexSignIn({ spawn, launch: async () => LAUNCH })
    const pending = signIn.account()
    const rejection = expect(pending).rejects.toThrow()
    await vi.waitFor(() => expect(spawned).toHaveLength(1))
    await vi.advanceTimersByTimeAsync(30_000)
    await rejection

    expect(spawned[0]!.signal).toBeDefined()
    expect(spawned[0]!.signal?.aborted).toBe(true)
    expect(spawned[0]!.stdin.writableEnded).toBe(true)
    signIn.close()
  })

  it('does not spawn a child when close() runs while launch() is pending', async () => {
    const launchGate = deferred<CodexLaunch>()
    const spawn = vi.fn<HostedSpawn>()

    const signIn = new CodexSignIn({ spawn, launch: () => launchGate.promise })
    const pending = signIn.account()
    signIn.close()

    launchGate.resolve(LAUNCH)
    await expect(pending).rejects.toThrow('Stopping')
    expect(spawn).not.toHaveBeenCalled()
  })

  it('does not spawn a child when idle stopProgram() fires while launch() is pending, and aborts active child on idle stop', async () => {
    vi.useFakeTimers()
    const launchGate = deferred<CodexLaunch>()
    let launchCalls = 0
    const spawned: FakeChildRecord[] = []
    const spawn: HostedSpawn = (options: HostedSpawnOptions) => {
      const rec = createFakeChild(options.signal, (req, self) => {
        if (req.method === 'initialize') {
          self.send({ jsonrpc: '2.0', id: req.id, result: {} })
        } else if (req.method === 'account/read') {
          self.send({
            jsonrpc: '2.0',
            id: req.id,
            result: {
              account: {
                email: 'user@example.com',
                workspaceRouting: {
                  chatgptAccountId: 'acc-1',
                  backendOrigin: 'https://chatgpt.com',
                },
              },
            },
          })
        }
      })
      spawned.push(rec)
      return rec.child
    }

    const signIn = new CodexSignIn({
      spawn,
      launch: () => {
        launchCalls++
        return launchCalls === 1 ? launchGate.promise : Promise.resolve(LAUNCH)
      },
    })

    // First attempt sits in launch() past the 30s idle rest timer.
    const first = signIn.account()
    const firstReject = expect(first).rejects.toThrow('Stopping')
    await vi.advanceTimersByTimeAsync(30_000)
    launchGate.resolve(LAUNCH)
    await firstReject
    expect(spawned).toHaveLength(0)

    // Subsequent attempt works and then stops its process cleanly on idle timeout.
    const info = await signIn.account()
    expect(info.id).toBe('acc-1')
    expect(spawned).toHaveLength(1)
    expect(spawned[0]!.signal?.aborted).toBe(false)

    await vi.advanceTimersByTimeAsync(30_000)
    expect(spawned[0]!.signal?.aborted).toBe(true)
    expect(spawned[0]!.stdin.writableEnded).toBe(true)
    signIn.close()
  })

  it('aborts the child immediately when close() runs during initialize', async () => {
    const spawned: FakeChildRecord[] = []
    const spawn: HostedSpawn = (options: HostedSpawnOptions) => {
      const rec = createFakeChild(options.signal)
      spawned.push(rec)
      return rec.child
    }

    const signIn = new CodexSignIn({ spawn, launch: async () => LAUNCH })
    const pending = signIn.account()
    await vi.waitFor(() => expect(spawned).toHaveLength(1))

    signIn.close()
    await expect(pending).rejects.toThrow()
    expect(spawned[0]!.signal).toBeDefined()
    expect(spawned[0]!.signal?.aborted).toBe(true)
    expect(spawned[0]!.stdin.writableEnded).toBe(true)
  })
})
