// Settling sessions on a real host: who may ask, what still blocks a settle, and what brings a
// settled session back without the user putting it there.

import { afterEach, describe, expect, it, vi } from 'vitest'
import type { PortDevice } from '@shared/remote/device'
import { startTestHost, TestPort, type TestHost } from '../testing/harness'

vi.setConfig({ testTimeout: 60_000 })

const DEVICE: PortDevice = { id: 'd'.repeat(32), name: 'Phone' }

const hosts: TestHost[] = []

afterEach(async () => {
  for (const host of hosts.splice(0)) await host.stop()
})

/** The manager's parts these tests set up directly, which no call reaches on purpose. */
interface Internals {
  records: Map<string, { settledAt?: number; queue?: unknown[] }>
  live: Map<
    string,
    {
      thread: { session: { queue: unknown[] } }
      first: unknown
      heldFirst: unknown
      promptSubmitHolds: number
    }
  >
  reviving: Map<string, Promise<unknown>>
}

async function start(): Promise<{ host: TestHost; window: TestPort; internals: Internals }> {
  const host = await startTestHost()
  hosts.push(host)
  // A window of the app names its window; a bare port is a program that reached the socket.
  const window = new TestPort()
  host.host.connect(window, null, null, 1)
  return { host, window, internals: host.host.sessions as unknown as Internals }
}

async function idleSession(host: TestHost, window: TestPort): Promise<string> {
  const { id } = await window.request('sessions.create', {
    agentId: 'fake-agent',
    projectPath: host.project,
  })
  await window.open(id)
  await window.untilStatus(id, 'ready')
  return id
}

const reasonOf = async (run: () => Promise<unknown>): Promise<unknown> => {
  try {
    await run()
  } catch (error) {
    const { code, data } = error as { code?: string; data?: { reason?: string } }
    return data?.reason ?? code
  }
  return null
}

describe('settling sessions on a real host', () => {
  it('takes it only from a window or a paired device, and lets only the asker undo', async () => {
    const { host, window } = await start()
    const id = await idleSession(host, window)

    const unnamed = host.connect()
    expect(
      await reasonOf(() => unnamed.request('sessions.settle', { sessionId: id, settled: true })),
    ).toBe('forbidden')

    const phone = host.connect(DEVICE)
    const receipt = await phone.request('sessions.settle', { sessionId: id, settled: true })
    expect(receipt.settledAt).toEqual(expect.any(Number))
    const undo = {
      sessionId: id,
      operationId: receipt.operationId!,
      expectedRevision: receipt.revision,
    }
    expect(await reasonOf(() => window.request('sessions.undoOrganization', undo))).toBe('expired')
    expect(await reasonOf(() => unnamed.request('sessions.undoOrganization', undo))).toBe(
      'forbidden',
    )
    expect((await phone.request('sessions.undoOrganization', undo)).settledAt).toBeNull()
  })

  it('refuses a session with prompts lined up, in memory, on disk, or while it revives', async () => {
    const { host, window, internals } = await start()
    const id = await idleSession(host, window)
    const settle = () => window.request('sessions.settle', { sessionId: id, settled: true })
    const prompt = { id: 'q1', content: [{ type: 'text', text: 'later' }], at: 1 }

    internals.records.get(id)!.queue = [prompt]
    expect(await reasonOf(settle)).toBe('running')
    delete internals.records.get(id)!.queue

    const session = internals.live.get(id)!.thread.session
    session.queue = [prompt]
    expect(await reasonOf(settle)).toBe('running')
    session.queue = []

    internals.reviving.set(id, new Promise(() => {}))
    expect(await reasonOf(settle)).toBe('running')
    internals.reviving.delete(id)

    // A first prompt held for its connection or a worktree's setup, or a prompt being submitted.
    const live = internals.live.get(id)!
    live.heldFirst = { content: [] }
    expect(await reasonOf(settle)).toBe('running')
    live.heldFirst = null
    live.first = { agentId: 'fake-agent', options: {} }
    expect(await reasonOf(settle)).toBe('running')
    live.first = null
    live.promptSubmitHolds = 1
    expect(await reasonOf(settle)).toBe('running')
    live.promptSubmitHolds = 0

    expect((await settle()).settledAt).toEqual(expect.any(Number))
  })

  it('refuses a session the stored list does not hold yet', async () => {
    const { host, window, internals } = await start()
    const id = await idleSession(host, window)
    const stored = internals.records.get(id)!
    // As a session still being prepared: live, but never written to the list.
    internals.records.delete(id)
    expect(
      await reasonOf(() => window.request('sessions.settle', { sessionId: id, settled: true })),
    ).toBe('not-eligible')
    expect(stored.settledAt).toBeUndefined()
    internals.records.set(id, stored)
  })

  it('brings a settled session back when its turn fails', async () => {
    const { host, window, internals } = await start()
    const id = await idleSession(host, window)
    await window.request('sessions.prompt', {
      sessionId: id,
      content: [{ type: 'text', text: '/error --hold 400' }],
    })
    await window.untilStatus(id, 'running')
    // Put away as an older settle would have left it, while the turn still runs.
    internals.records.get(id)!.settledAt = 5
    await window.untilStatus(id, 'ready')
    await window.until(() => window.summary(id)?.settledAt === null)
    expect(internals.records.get(id)!.settledAt).toBeUndefined()
  })

  it('leaves a settled session settled when a side question is refused', async () => {
    const { host, window, internals } = await start()
    const id = await idleSession(host, window)
    await window.request('sessions.settle', { sessionId: id, settled: true })
    expect(
      await reasonOf(() =>
        window.request('sessions.sideAsk', {
          sessionId: id,
          question: 'what next?',
          agentId: 'claude-code',
        }),
      ),
    ).toBe('agent_unavailable')
    expect(internals.records.get(id)!.settledAt).toEqual(expect.any(Number))
  })
})
