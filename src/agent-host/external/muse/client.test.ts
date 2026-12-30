import type { ChildProcess } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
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

function clientOf(answers: Record<string, object>) {
  const called: string[] = []
  const spawn: HostedSpawn = (options) =>
    createFakeChild(options.signal, (req, self) => {
      if (req.id === undefined) return
      const { name } = (req.params ?? {}) as { name?: string }
      if (req.method === 'tools/call') called.push(name!)
      const result = req.method === 'tools/call' ? { structuredContent: answers[name!] } : {}
      self.send({ jsonrpc: '2.0', id: req.id, result })
    }).child
  const program = async () => '/fake/mused'
  return { client: new MuseClient({ folder, env: {}, spawn, program }), called }
}

describe('MuseClient conversations', () => {
  it('lists the threads by their last change, and not the main conversation', async () => {
    const at = 1_790_000_000_000
    const { client } = clientOf({
      muse_threads: {
        ok: true,
        threads: [
          { session_id: 's-old', title: 'Old', is_primary: false, updated_at_ms: at },
          { session_id: 's-main', title: 'Main', is_primary: true, updated_at_ms: at + 9 },
          { session_id: 's-new', title: 'New', is_primary: false, updated_at_ms: at + 5 },
        ],
      },
    })
    expect(await client.conversations()).toEqual([
      { id: 's-new', title: 'New', updatedAt: at + 5 },
      { id: 's-old', title: 'Old', updatedAt: at },
    ])
    client.close()
  })
})

describe('MuseClient reading', () => {
  const asked = [
    { seq: 1, event_name: 'message.user', payload: { message_id: 'u1', content: 'Hi' } },
  ]
  const answers = (status: string) => ({
    muse_history: { ok: true, events: asked },
    muse_threads: { ok: true, threads: [{ session_id: 's1', status }] },
    muse_raw: { ok: true, result: { approvals: [] } },
  })

  it('knows that an answer stopped before its first word is over', async () => {
    const stopped = clientOf(answers('interrupted')).client
    expect((await stopped.read('s1', 10)).working).toBe(false)
    stopped.close()
    const running = clientOf(answers('running')).client
    expect((await running.read('s1', 10)).working).toBe(true)
    running.close()
  })

  it('settles file-only answers on ended thread status, but ignores stale completed before any reply', async () => {
    // Stale completed status right after user sent a message (no agent content yet) stays working.
    const stale = clientOf(answers('completed')).client
    expect((await stale.read('s1', 10)).working).toBe(true)
    stale.close()

    // Proactive message after user message does not count as the answer to the user's message.
    const withProactive = clientOf({
      muse_history: {
        ok: true,
        events: [
          ...asked,
          {
            seq: 2,
            event_name: 'delta.presentation',
            payload: {
              message_id: 'p1',
              kind: 'file',
              metadata: { proactive: true },
              data: { file: { path: 'sandbox://workspace/pro.txt', mime: 'text/plain' } },
            },
          },
        ],
      },
      muse_threads: { ok: true, threads: [{ session_id: 's1', status: 'completed' }] },
      muse_raw: { ok: true, result: { approvals: [] } },
    }).client
    expect((await withProactive.read('s1', 10)).working).toBe(true)
    withProactive.close()

    const fileOnlyEvents = [
      ...asked,
      {
        seq: 2,
        event_name: 'delta.presentation',
        payload: {
          message_id: 'f1',
          kind: 'file',
          data: { file: { path: 'sandbox://workspace/out.txt', mime: 'text/plain' } },
        },
      },
    ]

    for (const status of ['completed', 'done', 'failed', 'cancelled']) {
      const done = clientOf({
        muse_history: { ok: true, events: fileOnlyEvents },
        muse_threads: { ok: true, threads: [{ session_id: 's1', status }] },
        muse_raw: { ok: true, result: { approvals: [] } },
      }).client
      expect((await done.read('s1', 10)).working).toBe(false)
      done.close()
    }

    for (const status of ['running', 'idle', 'pending']) {
      const active = clientOf({
        muse_history: { ok: true, events: fileOnlyEvents },
        muse_threads: { ok: true, threads: [{ session_id: 's1', status }] },
        muse_raw: { ok: true, result: { approvals: [] } },
      }).client
      expect((await active.read('s1', 10)).working).toBe(true)
      active.close()
    }
  })

  it('settles an ended thread whose last streaming answer shows nothing, once it stops changing', async () => {
    const read = async (metadata: object) => {
      const { client } = clientOf({
        muse_history: {
          ok: true,
          events: [
            ...asked,
            {
              seq: 2,
              event_name: 'message.assistant',
              payload: { message_id: 'a1', content: '[[hatch_widget:gone]]', metadata },
            },
          ],
        },
        muse_threads: { ok: true, threads: [{ session_id: 's1', status: 'completed' }] },
        muse_raw: { ok: true, result: { approvals: [] } },
      })
      const reads = [await client.read('s1', 10), await client.read('s1', 10)]
      client.close()
      return reads
    }
    const [first, second] = await read({ streaming: true })
    // The status may still be the one of the turn before.
    expect(first!.working).toBe(true)
    expect(second).toMatchObject({ working: false, messages: [{ kind: 'user' }] })
    const own = await read({ streaming: true, proactive: true })
    expect(own.map((item) => item.working)).toEqual([true, true])
  })

  it('checks thread status only when a growing message stops changing and settles interrupted streaming', async () => {
    let text = 'Part 1'
    let status = 'running'
    const called: string[] = []
    const spawn: HostedSpawn = (options) =>
      createFakeChild(options.signal, (req, self) => {
        if (req.id === undefined) return
        const { name } = (req.params ?? {}) as { name?: string }
        if (req.method === 'tools/call') called.push(name!)
        const content =
          name === 'muse_history'
            ? {
                ok: true,
                events: [
                  ...asked,
                  {
                    seq: 2,
                    event_name: 'message.assistant',
                    payload: { message_id: 'a1', content: text, streaming: true },
                  },
                ],
              }
            : name === 'muse_threads'
              ? { ok: true, threads: [{ session_id: 's1', status }] }
              : { ok: true, result: { approvals: [] } }
        const result = req.method === 'tools/call' ? { structuredContent: content } : {}
        self.send({ jsonrpc: '2.0', id: req.id, result })
      }).child
    const client = new MuseClient({ folder, env: {}, spawn, program: async () => '/fake/mused' })

    // Poll 1: first read of growing message must not query muse_threads.
    const r1 = await client.read('s1', 10)
    expect(r1.working).toBe(true)
    expect(r1.messages[1]).toMatchObject({ kind: 'agent', streaming: true, text: 'Part 1' })
    expect(called.filter((c) => c === 'muse_threads')).toHaveLength(0)

    // Poll 2: text grew, still must not query muse_threads.
    text = 'Part 1 and 2'
    const r2 = await client.read('s1', 10)
    expect(r2.working).toBe(true)
    expect(r2.messages[1]).toMatchObject({ kind: 'agent', streaming: true, text: 'Part 1 and 2' })
    expect(called.filter((c) => c === 'muse_threads')).toHaveLength(0)

    // Poll 3: text unchanged, queries muse_threads; still running.
    const r3 = await client.read('s1', 10)
    expect(r3.working).toBe(true)
    expect(r3.messages[1]).toMatchObject({ kind: 'agent', streaming: true })
    expect(called.filter((c) => c === 'muse_threads')).toHaveLength(1)

    // Poll 4: text unchanged and thread interrupted -> settles working and streaming.
    status = 'interrupted'
    const r4 = await client.read('s1', 10)
    expect(r4.working).toBe(false)
    expect(r4.messages[1]).toMatchObject({ kind: 'agent', streaming: false, text: 'Part 1 and 2' })
    expect(called.filter((c) => c === 'muse_threads')).toHaveLength(2)

    // Poll 5: subsequent read of the same stalled history stays settled (does not oscillate).
    const r5 = await client.read('s1', 10)
    expect(r5.working).toBe(false)
    expect(r5.messages[1]).toMatchObject({ kind: 'agent', streaming: false })
    client.close()
  })
})

describe('MuseClient account', () => {
  /** What mused 0.2.2 answers while the assistant's computer sleeps. */
  const ASLEEP = {
    ok: false,
    authenticated: true,
    auth_error: null,
    vm_id: null,
    vm_status: 'sleeping',
    identity: null,
  }

  it('is known from the sign-in while the computer of the assistant sleeps', async () => {
    const config = path.join(folder, 'config/accounts/default')
    await mkdir(config, { recursive: true })
    await writeFile(path.join(config, 'auth.json'), JSON.stringify({ vm_id: 'vm-1', cookies: [] }))
    const { client, called } = clientOf({ muse_status: ASLEEP })
    expect(await client.account()).toEqual({ id: 'vm-1', name: null, email: null })
    expect(called).toEqual(['muse_status'])
    client.close()
  })

  it('wakes the computer when the sign-in does not name it either', async () => {
    const { client, called } = clientOf({
      muse_status: ASLEEP,
      muse_wake: { ok: true, vm_id: 'vm-1', ready: false },
    })
    expect(await client.account()).toEqual({ id: 'vm-1', name: null, email: null })
    expect(called).toEqual(['muse_status', 'muse_wake'])
    client.close()
  })
})
