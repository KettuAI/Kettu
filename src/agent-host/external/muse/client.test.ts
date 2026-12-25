import type { ChildProcess } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { HostedSpawn, HostedSpawnOptions } from '../../driver'
import { MuseClient } from './client'

interface FakeChildRecord {
  child: ChildProcess
  stdin: PassThrough
  stdout: PassThrough
  signal: AbortSignal | undefined
  requests: Array<{ id?: number; method: string; params?: unknown }>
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
    requests: [],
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
      rec.requests.push(parsed)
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

let folder: string

beforeEach(async () => {
  folder = await mkdtemp(path.join(tmpdir(), 'kettu-muse-client-'))
})

afterEach(async () => {
  vi.useRealTimers()
  await rm(folder, { recursive: true, force: true, maxRetries: 3 })
})

describe('MuseClient process lifecycle', () => {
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
              error: { code: -32000, message: 'init failed' },
            })
          } else {
            self.send({ jsonrpc: '2.0', id: req.id, result: {} })
          }
          return
        }
        if (req.method === 'tools/call') {
          self.send({
            jsonrpc: '2.0',
            id: req.id,
            result: {
              structuredContent: {
                authenticated: true,
                vm_id: 'vm-1',
                identity: { user: { user_id: 'u-1', name: 'Muse User', email: 'm@example.com' } },
              },
            },
          })
        }
      })
      spawned.push(rec)
      return rec.child
    }

    const client = new MuseClient({
      folder,
      env: {},
      spawn,
      program: async () => '/fake/mused',
    })

    await expect(client.account()).rejects.toThrow('init failed')
    expect(spawned).toHaveLength(1)
    expect(spawned[0]!.signal).toBeDefined()
    expect(spawned[0]!.signal?.aborted).toBe(true)
    expect(spawned[0]!.stdin.writableEnded).toBe(true)

    const account = await client.account()
    expect(account).toEqual({ id: 'vm-1', name: 'Muse User', email: 'm@example.com' })
    expect(spawned).toHaveLength(2)
    expect(spawned[1]!.signal?.aborted).toBe(false)

    // Late exit from the first child must not clear the second running connection.
    spawned[0]!.emitExit()
    await client.account()
    expect(spawned).toHaveLength(2)

    client.close()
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

    const client = new MuseClient({
      folder,
      env: {},
      spawn,
      program: async () => '/fake/mused',
    })

    const pending = client.account()
    const rejection = expect(pending).rejects.toThrow('initialize did not answer in time')
    await vi.waitFor(() => expect(spawned).toHaveLength(1))
    await vi.advanceTimersByTimeAsync(60_000)
    await rejection

    expect(spawned[0]!.signal).toBeDefined()
    expect(spawned[0]!.signal?.aborted).toBe(true)
    expect(spawned[0]!.stdin.writableEnded).toBe(true)
    client.close()
  })

  it('does not spawn a child when close() runs while program() is pending', async () => {
    const programGate = deferred<string>()
    let programSignal: AbortSignal | undefined
    const spawn = vi.fn<HostedSpawn>()

    const client = new MuseClient({
      folder,
      env: {},
      spawn,
      program: (signal) => {
        programSignal = signal
        return programGate.promise
      },
    })

    const pending = client.account()
    await vi.waitFor(() => expect(programSignal).toBeDefined())
    client.close()
    expect(programSignal?.aborted).toBe(true)

    programGate.resolve('/fake/mused')
    await expect(pending).rejects.toThrow('Stopping')
    expect(spawn).not.toHaveBeenCalled()
  })

  it('aborts the child immediately when close() runs during initialize', async () => {
    const spawned: FakeChildRecord[] = []
    const spawn: HostedSpawn = (options: HostedSpawnOptions) => {
      const rec = createFakeChild(options.signal)
      spawned.push(rec)
      return rec.child
    }

    const client = new MuseClient({
      folder,
      env: {},
      spawn,
      program: async () => '/fake/mused',
    })

    const pending = client.account()
    await vi.waitFor(() => expect(spawned).toHaveLength(1))

    client.close()
    await expect(pending).rejects.toThrow()
    expect(spawned[0]!.signal).toBeDefined()
    expect(spawned[0]!.signal?.aborted).toBe(true)
    expect(spawned[0]!.stdin.writableEnded).toBe(true)
  })
})
