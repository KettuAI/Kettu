import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AgentId, ConfigOption } from '@shared/thread'
import type { AgentManager } from '../agents'
import type { AgentConnection, PromptBlock, PromptResult, SessionTarget } from '../connection'
import { Diagnostics } from '../diagnostics'
import type { Projects } from '../projects'
import type { ScratchFolders } from '../scratch'
import { sendsFile } from '../sends'
import { SessionManager } from '../sessions'
import type { SessionEvents } from './deps'
import { returnedFile, sessionsFile } from '../storage'
import { HostsClient } from '../../preload/hosts-client'
import { LinkRequests, type RequestWire } from '../../remote-host/link-requests'
import { confirmSend, mayHaveArrived } from '@shared/pending-send'

interface Deferred<T> {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (error: unknown) => void
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function blocksText(blocks: readonly PromptBlock[]): string {
  return blocks
    .flatMap((block) => (block.type === 'text' ? [block.text] : []))
    .join('\n')
    .trim()
}

const tempDirs: string[] = []
const managers: SessionManager[] = []

afterEach(async () => {
  for (const mgr of managers.splice(0)) {
    mgr.shutdown()
    await mgr.flush()
  }
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

async function createQueueDedupeHarness(existing?: { dir: string; repoDir: string }) {
  const dir = existing?.dir ?? (await mkdtemp(path.join(os.tmpdir(), 'kettu-queue-dedupe-')))
  if (!existing) tempDirs.push(dir)
  const repoDir = existing?.repoDir ?? path.join(dir, 'repo')
  if (!existing) await mkdir(repoDir, { recursive: true })

  let seq = 0
  let failAssertEnabledOnce = false
  let holdResume: Deferred<void> | null = null
  const targets = new Map<string, SessionTarget>()
  const prompts: { acpSessionId: string; text: string; done: Deferred<PromptResult> }[] = []

  const makeConfig = (): ConfigOption[] => [
    {
      id: 'mode',
      name: 'Mode',
      category: 'mode',
      type: 'select',
      value: 'default',
      choices: [{ value: 'default', name: 'Default' }],
    },
  ]

  const connection: Partial<AgentConnection> = {
    isClosed: false,
    newSession: async () => ({ sessionId: `acp-${++seq}`, config: makeConfig() }),
    resumeSession: async (acpSessionId) => {
      if (holdResume) await holdResume.promise
      return { sessionId: acpSessionId, config: makeConfig() }
    },
    setConfigOption: async () => makeConfig(),
    prompt: async (acpSessionId, blocks: readonly PromptBlock[]) => {
      const done = deferred<PromptResult>()
      prompts.push({ acpSessionId, text: blocksText(blocks), done })
      return done.promise
    },
    cancel: async () => {},
    register: (acpId, target) => {
      targets.set(acpId, target)
    },
    unregister: (acpId) => {
      targets.delete(acpId)
    },
    reopen: () => {},
    closeSession: async () => {},
  }

  const runtime = {
    init: { capabilities: { steering: false, resumeSession: true, closeSession: true } },
    connection,
  }

  const sessions = new SessionManager({
    platform: 'darwin',
    agents: {
      has: (id: AgentId) => id === 'pi',
      name: () => 'Pi',
      isDisabled: () => false,
      assertEnabled: () => {
        if (failAssertEnabledOnce) {
          failAssertEnabledOnce = false
          throw new Error('temporary agent unavailable')
        }
      },
      runningConfig: () => null,
      sessionsChanged: () => {},
      restoreConfig: (_agentId: string, config: unknown[]) => config,
      status: () => ({ capabilities: { steering: false }, signIn: 'signed-in' }),
      whileOpening: (_agentId: string, start: Promise<unknown>) => start,
      runtime: () => runtime,
      ensureReady: async () => runtime,
      authRequired: () => {},
      signedIn: () => {},
    } as unknown as AgentManager,
    projects: {
      list: () => [],
      find: () => null,
      contains: () => true,
      has: () => true,
      touch: async () => {},
      resolve: () => repoDir,
      resolveDirectory: async (folder: string) => folder,
      add: async () => {},
    } as unknown as Projects,
    scratch: {
      has: () => false,
      contains: () => false,
      create: async () => dir,
      remove: async () => {},
    } as unknown as ScratchFolders,
    file: sessionsFile(dir, () => {}),
    returned: returnedFile(dir, () => {}),
    sends: sendsFile(dir, () => {}),
    portOpen: () => true,
    threads: null,
    reportsDir: path.join(dir, 'reports'),
    diagnostics: new Diagnostics(),
    git: () => null,
    events: new Proxy({}, { get: () => () => {} }) as SessionEvents,
    settings: () => ({ startModes: {} }) as never,
  })
  managers.push(sessions)
  await sessions.load()

  return {
    dir,
    repoDir,
    sessions,
    prompts,
    setFailAssertEnabledOnce: (on: boolean) => {
      failAssertEnabledOnce = on
    },
    setHoldResume: (gate: Deferred<void> | null) => {
      holdResume = gate
    },
  }
}

describe('SessionManager.queue requestId deduplication', () => {
  it('deduplicates retried queue calls with the same requestId while a turn is running', async () => {
    const h = await createQueueDedupeHarness()
    const created = await h.sessions.create(
      {
        agentId: 'pi',
        projectPath: h.repoDir,
        prompt: [{ type: 'text', text: 'Initial task' }],
      },
      'win-1',
    )
    await vi.waitFor(() => expect(h.prompts).toHaveLength(1))

    const queued1 = await h.sessions.queue(
      created.id,
      [{ type: 'text', text: 'Artifact comment A' }],
      undefined,
      undefined,
      undefined,
      { requestId: 'op-comment-1' },
    )
    expect(queued1.itemId).toEqual(expect.any(String))

    // Retrying with the same requestId returns the same itemId without enqueueing a duplicate.
    const queued2 = await h.sessions.queue(
      created.id,
      [{ type: 'text', text: 'Artifact comment A' }],
      undefined,
      undefined,
      undefined,
      { requestId: 'op-comment-1' },
    )
    expect(queued2).toEqual(queued1)

    // A distinct requestId enqueues a second separate item.
    const queued3 = await h.sessions.queue(
      created.id,
      [{ type: 'text', text: 'Artifact comment B' }],
      undefined,
      undefined,
      undefined,
      { requestId: 'op-comment-2' },
    )
    expect(queued3.itemId).toEqual(expect.any(String))
    expect(queued3.itemId).not.toBe(queued1.itemId)

    const snap = await h.sessions.open(created.id)
    expect(snap.session.queue).toHaveLength(2)
    expect(snap.session.queue.map((item) => item.id)).toEqual([queued1.itemId, queued3.itemId])

    h.prompts[0]!.done.resolve({ stopReason: 'end_turn', tokens: null, models: [] })
  })

  it('deduplicates concurrent in-flight queue calls sharing a requestId and allows retry after a real failure', async () => {
    const h1 = await createQueueDedupeHarness()
    const s1 = await h1.sessions.create({ agentId: 'pi', projectPath: h1.repoDir }, 'win-1')
    const s2 = await h1.sessions.create({ agentId: 'pi', projectPath: h1.repoDir }, 'win-1')

    // Fail the first attempt before enqueueing so requestId is NOT cached as completed.
    h1.setFailAssertEnabledOnce(true)
    await expect(
      h1.sessions.queue(
        s1.id,
        [{ type: 'text', text: 'Comment A' }],
        undefined,
        undefined,
        undefined,
        { requestId: 'op-retry-1' },
      ),
    ).rejects.toThrow('temporary agent unavailable')
    expect(h1.prompts).toHaveLength(0)

    // Reload from disk so s1 must revive via resumeSession, letting two concurrent retries overlap.
    h1.sessions.shutdown()
    await h1.sessions.flush()
    const h2 = await createQueueDedupeHarness({ dir: h1.dir, repoDir: h1.repoDir })

    const gate = deferred<void>()
    h2.setHoldResume(gate)
    const p1 = h2.sessions.queue(
      s1.id,
      [{ type: 'text', text: 'Comment A' }],
      undefined,
      undefined,
      undefined,
      { requestId: 'op-retry-1' },
    )
    const p2 = h2.sessions.queue(
      s1.id,
      [{ type: 'text', text: 'Comment A' }],
      undefined,
      undefined,
      undefined,
      { requestId: 'op-retry-1' },
    )
    gate.resolve()
    const [r1, r2] = await Promise.all([p1, p2])
    expect(r1).toEqual({ itemId: null })
    expect(r2).toEqual({ itemId: null })
    await vi.waitFor(() => expect(h2.prompts).toHaveLength(1))
    expect(h2.prompts[0]!.text).toBe('Comment A')

    // Same requestId on a different session does not collide.
    h2.setHoldResume(null)
    await h2.sessions.queue(
      s2.id,
      [{ type: 'text', text: 'Comment A on s2' }],
      undefined,
      undefined,
      undefined,
      { requestId: 'op-retry-1' },
    )
    await vi.waitFor(() => expect(h2.prompts).toHaveLength(2))
    expect(h2.prompts[1]!.text).toBe('Comment A on s2')

    for (const p of h2.prompts) p.done.resolve({ stopReason: 'end_turn', tokens: null, models: [] })
  })
})

type Harness = Awaited<ReturnType<typeof createQueueDedupeHarness>>

/** The app's window on one computer and a host on another, over a link the test drops and resumes. */
function pairedLink(first: Harness) {
  let host = first
  /** The last request the host read, and the answers a dropped link lost. */
  let read = 0
  let nextLimitMs: number | null = null
  let dropOnNextSend: (() => void) | null = null
  const wires = new Set<RequestWire>()
  let toPage: (data: unknown) => void = () => {}
  let openPort = (): void => {}
  const client = new HostsClient({
    requestPort: () => queueMicrotask(openPort),
    onPort: (listener) => {
      openPort = () => {
        const port = {
          onmessage: null as ((message: { data: unknown }) => void) | null,
          postMessage: (data: unknown) =>
            link.request((data as { message: Record<string, unknown> }).message),
          start: () => {},
          close: () => {},
        }
        toPage = (data) => port.onmessage?.({ data })
        listener(port as never)
      }
    },
    limitMs: () => nextLimitMs,
  })
  const link = new LinkRequests({
    toMain: (message) => toPage({ kind: 'message', hostId: 'other', message }),
    nextStream: () => 1,
    log: () => {},
  })
  const answer = async (method: string, params: Record<string, unknown>): Promise<unknown> => {
    if (method === 'sessions.checkSend') {
      return {
        sent: await host.sessions.sends.ran(params.scope as string, params.requestId as string),
      }
    }
    return host.sessions.queue(
      params.sessionId as string,
      params.content as [{ type: 'text'; text: string }],
      undefined,
      undefined,
      undefined,
      { requestId: params.requestId as string },
    )
  }
  const drop = () => {
    wires.clear()
    link.detach()
  }
  const newWire = (): RequestWire => {
    const wire: RequestWire = {
      send: (value) => {
        const { id, method, params } = value as {
          id: number
          method: string
          params: Record<string, unknown>
        }
        read = Math.max(read, id)
        const pending = answer(method, params)
        if (dropOnNextSend) {
          const notify = dropOnNextSend
          dropOnNextSend = null
          drop()
          notify()
        }
        void pending.then((result) => {
          if (wires.has(wire)) link.received({ type: 'response', id, result })
        })
      },
      sendBytes: async () => {},
      buffered: () => 0,
      drained: async () => {},
      bytes: true,
    }
    return wire
  }
  return {
    request: (method: string, params: unknown, limitMs: number | null = null) => {
      nextLimitMs = limitMs
      try {
        return client.request('other', method, params)
      } finally {
        nextLimitMs = null
      }
    },
    drop,
    /** Drops the wire synchronously as soon as the next request is handed to the host, losing only its answer. */
    dropNextAnswer: () =>
      new Promise<void>((resolve) => {
        dropOnNextSend = resolve
      }),
    /** Resumes the session; `anew` is a host that restarted and read nothing yet. */
    resume: (anew?: Harness) => {
      if (anew) {
        host = anew
        read = 0
      }
      const wire = newWire()
      wires.add(wire)
      link.attach(wire, read)
    },
  }
}

describe('a message to a session on another computer whose answer was lost', () => {
  const texts = (h: Harness) => h.prompts.map((prompt) => prompt.text)

  async function start() {
    const h = await createQueueDedupeHarness()
    const { id } = await h.sessions.create({ agentId: 'pi', projectPath: h.repoDir }, 'win-1')
    const link = pairedLink(h)
    const send = (requestId: string, text = 'Run it once', limitMs: number | null = null) =>
      link.request(
        'sessions.queue',
        {
          sessionId: id,
          content: [{ type: 'text', text }],
          requestId,
        },
        limitMs,
      )
    const confirm = (requestId: string) =>
      confirmSend({
        ask: () =>
          link.request('sessions.checkSend', { scope: id, requestId }) as Promise<{
            sent: boolean
          }>,
        current: () => true,
        wait: () => new Promise((resolve) => setTimeout(resolve, 5)),
      })
    return { h, id, link, send, confirm }
  }

  it('runs once when it times out on a dropped link and is sent again before the link resumes', async () => {
    const { h, id, link, send, confirm } = await start()

    const first = await send('send-1', 'Run it once', 10).catch((error: unknown) => error)
    expect(first).toMatchObject({ code: 'timeout' })
    expect(mayHaveArrived(first)).toBe(true)

    // The first is still on its way, and goes with the retry once the link is back.
    const retry = send('send-1')
    link.resume()
    await retry
    await expect(confirm('send-1')).resolves.toBe(true)
    await vi.waitFor(() => expect(h.prompts).toHaveLength(1))
    expect(texts(h)).toEqual(['Run it once'])
    expect((await h.sessions.open(id)).session.queue).toEqual([])

    // The same words sent on purpose after that are a message of their own.
    await send('send-2')
    expect((await h.sessions.open(id)).session.queue).toHaveLength(1)
    h.prompts[0]!.done.resolve({ stopReason: 'end_turn', tokens: null, models: [] })
    await vi.waitFor(() => expect(texts(h)).toEqual(['Run it once', 'Run it once']))
    h.prompts[1]!.done.resolve({ stopReason: 'end_turn', tokens: null, models: [] })
    await vi.waitFor(async () =>
      expect((await h.sessions.open(id)).session.status).not.toBe('running'),
    )
  })

  it('runs once when only the answer was lost and the host restarted before the retry', async () => {
    const { h, id, link, send, confirm } = await start()
    link.resume()
    const delivered = link.dropNextAnswer()
    const first = send('send-1', 'Run it once', 10).catch((error: unknown) => error)
    await delivered
    await expect(first).resolves.toMatchObject({ code: 'timeout' })
    await vi.waitFor(() => expect(h.prompts).toHaveLength(1))
    h.prompts[0]!.done.resolve({ stopReason: 'end_turn', tokens: null, models: [] })
    await vi.waitFor(async () =>
      expect((await h.sessions.open(id)).session.status).not.toBe('running'),
    )
    h.sessions.shutdown()
    await h.sessions.flush()

    const restarted = await createQueueDedupeHarness({ dir: h.dir, repoDir: h.repoDir })
    link.resume(restarted)
    await expect(confirm('send-1')).resolves.toBe(true)
    await send('send-1')
    expect(restarted.prompts).toEqual([])

    await send('send-2', 'Then this')
    await vi.waitFor(() => expect(texts(restarted)).toEqual(['Then this']))
    restarted.prompts[0]!.done.resolve({ stopReason: 'end_turn', tokens: null, models: [] })
    await vi.waitFor(async () =>
      expect((await restarted.sessions.open(id)).session.status).not.toBe('running'),
    )
  })
})
