import { describe, expect, it } from 'vitest'
import { REMOVED_PLUGIN_METHODS } from '@shared/agent-host'
import type { PortChannel } from '@shared/port-channel'
import type { PortDevice } from '@shared/remote/device'
import {
  DEVICE_LIVE_RUNNING,
  DEVICE_RUNNING,
  DEVICE_WAITING,
  PortHub,
  type Handlers,
  type Validators,
} from './rpc'

const DEVICE: PortDevice = { id: 'a'.repeat(32), name: 'Phone' }

interface Answer {
  type: string
  id: number
  result?: unknown
  error?: { code: string; message?: string }
}

class FakePort implements PortChannel<unknown> {
  readonly sent: Answer[] = []
  private listener: ((data: unknown) => void) | null = null
  send(message: unknown): void {
    this.sent.push(message as Answer)
  }
  onMessage(listener: (data: unknown) => void): void {
    this.listener = listener
  }
  onClose(): void {}
  close(): void {}
  request(id: number, method: string, params: unknown): void {
    this.listener?.({ type: 'request', id, method, params })
  }
  answer(id: number): Answer | undefined {
    return this.sent.find((message) => message.id === id)
  }
}

/** A handler per method that waits until released, counting its calls. */
function hub(): {
  hub: PortHub
  calls: { method: string; params: unknown }[]
  release: (index?: number) => void
} {
  const calls: { method: string; params: unknown }[] = []
  const waiting: (() => void)[] = []
  const handler = (method: string) => (params: unknown) => {
    calls.push({ method, params })
    return new Promise((resolve) =>
      waiting.push(() => resolve({ method, params, n: calls.length })),
    )
  }
  const handlers = new Proxy({} as Handlers, { get: (_, method: string) => handler(method) })
  const validators = new Proxy({} as Validators, { get: () => (params: unknown) => params })
  return {
    hub: new PortHub({ handlers, validators, closed: () => {}, log: () => {} }),
    calls,
    release: (index = 0) => waiting.splice(index, 1)[0]?.(),
  }
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0))

const SUMMARY = { dayStarts: [1, 2, 3], from: 1, to: 4, scope: 'computer' }

describe('a method that managed harness plugins', () => {
  it('answers that Kettu no longer manages them, and runs nothing', async () => {
    const { hub: h, calls } = hub()
    const port = new FakePort()
    h.add(port, DEVICE)
    REMOVED_PLUGIN_METHODS.forEach((method, id) => port.request(id, method, {}))
    await settle()
    expect(calls).toEqual([])
    REMOVED_PLUGIN_METHODS.forEach((_, id) => {
      expect(port.answer(id)).toMatchObject({
        type: 'error',
        error: {
          code: 'unavailable',
          message: expect.stringMatching(/no longer manages .* plugins/) as string,
        },
      })
    })
  })
})

describe("a paired device's requests", () => {
  it('share one answer while the same read with the same params is in flight', async () => {
    const { hub: h, calls, release } = hub()
    const port = new FakePort()
    h.add(port, DEVICE)
    for (let id = 1; id <= 25; id++) port.request(id, 'usage.summary', SUMMARY)
    await settle()
    expect(calls).toHaveLength(1)
    release()
    await settle()
    expect(port.sent).toHaveLength(25)
    const first = port.answer(1)!.result
    for (let id = 1; id <= 25; id++) {
      expect(port.answer(id)).toMatchObject({ type: 'response', id, result: first })
    }
    // Once answered, the same read runs again.
    port.request(26, 'usage.summary', SUMMARY)
    await settle()
    expect(calls).toHaveLength(2)
  })

  it('run apart when their params differ, and actions always run', async () => {
    const { hub: h, calls } = hub()
    const port = new FakePort()
    h.add(port, DEVICE)
    port.request(1, 'usage.summary', SUMMARY)
    port.request(2, 'usage.summary', { ...SUMMARY, to: 5 })
    port.request(3, 'sessions.rename', { sessionId: 's', title: 't' })
    port.request(4, 'sessions.rename', { sessionId: 's', title: 't' })
    await settle()
    expect(calls.map((call) => call.method)).toEqual([
      'usage.summary',
      'usage.summary',
      'sessions.rename',
      'sessions.rename',
    ])
  })

  it('run at most a bounded number at once, the rest in the order they came', async () => {
    const { hub: h, calls, release } = hub()
    const port = new FakePort()
    h.add(port, DEVICE)
    for (let id = 1; id <= DEVICE_RUNNING + 3; id++) {
      port.request(id, 'usage.summary', { ...SUMMARY, to: 10 + id })
    }
    await settle()
    expect(calls).toHaveLength(DEVICE_RUNNING)
    release()
    await settle()
    expect(calls).toHaveLength(DEVICE_RUNNING + 1)
    expect(calls.at(-1)!.params).toMatchObject({ to: 10 + DEVICE_RUNNING + 1 })
    expect(port.answer(1)).toMatchObject({ type: 'response' })
  })

  it('leave long operations out of the bound, so they never hold the rest back', async () => {
    const { hub: h, calls } = hub()
    const port = new FakePort()
    h.add(port, DEVICE)
    for (let id = 1; id <= DEVICE_RUNNING; id++) {
      port.request(id, 'agents.install', { harnessId: 'codex', id })
    }
    port.request(100, 'usage.summary', SUMMARY)
    await settle()
    expect(calls).toHaveLength(DEVICE_RUNNING + 1)
    expect(calls.at(-1)!.method).toBe('usage.summary')
  })

  it('are refused as busy past the bound of those waiting, with the code clients know', async () => {
    const { hub: h } = hub()
    const port = new FakePort()
    h.add(port, DEVICE)
    const total = DEVICE_RUNNING + DEVICE_WAITING + 2
    for (let id = 1; id <= total; id++) port.request(id, 'usage.summary', { ...SUMMARY, to: id })
    await settle()
    const busy = port.sent.filter((message) => message.error?.code === 'busy')
    expect(busy.map((message) => message.id)).toEqual([total - 1, total])
  })

  it("leave a window's requests as they are", async () => {
    const { hub: h, calls } = hub()
    const port = new FakePort()
    h.add(port)
    for (let id = 1; id <= DEVICE_RUNNING + 5; id++) port.request(id, 'usage.summary', SUMMARY)
    await settle()
    expect(calls).toHaveLength(DEVICE_RUNNING + 5)
  })

  it('do not hold back another device', async () => {
    const { hub: h, calls } = hub()
    const phone = new FakePort()
    const tablet = new FakePort()
    h.add(phone, DEVICE)
    h.add(tablet, { id: 'b'.repeat(32), name: 'Tablet' })
    for (let id = 1; id <= DEVICE_RUNNING + 2; id++) {
      phone.request(id, 'usage.summary', { ...SUMMARY, to: id })
    }
    tablet.request(1, 'usage.summary', SUMMARY)
    await settle()
    expect(calls).toHaveLength(DEVICE_RUNNING + 1)
  })

  it('run live requests while slow ones hold every place of the others', async () => {
    const { hub: h, calls } = hub()
    const port = new FakePort()
    h.add(port, DEVICE)
    for (let id = 1; id <= DEVICE_RUNNING + 2; id++) {
      port.request(id, 'git.issue', { projectPath: '/p', number: id })
    }
    await settle()
    expect(calls).toHaveLength(DEVICE_RUNNING)
    port.request(100, 'sessions.watch', { sessionId: 's1' })
    port.request(101, 'sessions.show', { sessionIds: ['s1'] })
    port.request(102, 'sessions.unwatch', { sessionId: 's2' })
    port.request(103, 'permissions.respond', { sessionId: 's1', requestId: 'r', optionId: 'o' })
    port.request(104, 'sessions.cancel', { sessionId: 's1' })
    await settle()
    expect(calls.slice(DEVICE_RUNNING).map((call) => call.method)).toEqual([
      'sessions.watch',
      'sessions.show',
      'sessions.unwatch',
      'permissions.respond',
      'sessions.cancel',
    ])
  })

  it('keep live requests out of the places of the others', async () => {
    const { hub: h, calls } = hub()
    const port = new FakePort()
    h.add(port, DEVICE)
    for (let id = 1; id <= DEVICE_LIVE_RUNNING; id++) {
      port.request(id, 'sessions.watch', { sessionId: `s${id}` })
    }
    port.request(100, 'git.issue', { projectPath: '/p', number: 1 })
    await settle()
    expect(calls).toHaveLength(DEVICE_LIVE_RUNNING + 1)
    expect(calls.at(-1)!.method).toBe('git.issue')
  })

  it('run at most a bounded number of live requests at once, the rest in order', async () => {
    const { hub: h, calls, release } = hub()
    const port = new FakePort()
    h.add(port, DEVICE)
    for (let id = 1; id <= DEVICE_LIVE_RUNNING + 2; id++) {
      port.request(id, 'sessions.watch', { sessionId: `s${id}` })
    }
    await settle()
    expect(calls).toHaveLength(DEVICE_LIVE_RUNNING)
    release()
    await settle()
    expect(calls).toHaveLength(DEVICE_LIVE_RUNNING + 1)
    expect(calls.at(-1)!.params).toEqual({ sessionId: `s${DEVICE_LIVE_RUNNING + 1}` })
    expect(port.answer(1)).toMatchObject({ type: 'response' })
  })

  it('run a live request even when the others are as many as may wait', async () => {
    const { hub: h, calls } = hub()
    const port = new FakePort()
    h.add(port, DEVICE)
    const slow = DEVICE_RUNNING + DEVICE_WAITING + 1
    for (let id = 1; id <= slow; id++) port.request(id, 'usage.summary', { ...SUMMARY, to: id })
    port.request(1000, 'permissions.respond', { sessionId: 's', requestId: 'r', optionId: 'o' })
    await settle()
    expect(port.sent.filter((message) => message.error?.code === 'busy')).toHaveLength(1)
    expect(calls.at(-1)!.method).toBe('permissions.respond')
    expect(port.answer(1000)).toBeUndefined()
  })

  it('refuse live requests as busy past the bound of those waiting', async () => {
    const { hub: h } = hub()
    const port = new FakePort()
    h.add(port, DEVICE)
    const total = DEVICE_LIVE_RUNNING + DEVICE_WAITING + 2
    for (let id = 1; id <= total; id++) port.request(id, 'sessions.watch', { sessionId: `s${id}` })
    await settle()
    const busy = port.sent.filter((message) => message.error?.code === 'busy')
    expect(busy.map((message) => message.id)).toEqual([total - 1, total])
  })
})

describe('a port that takes only some events', () => {
  it('gets only those, broadcast or sent to it, while the others get every event', () => {
    const { hub: h } = hub()
    const panel = new FakePort()
    const window = new FakePort()
    const panelId = h.add(panel, null, ['agent.status'])
    const windowId = h.add(window)
    h.broadcast({ type: 'session.removed', sessionId: 's' })
    h.broadcast({ type: 'agent.removed', agentId: 'claude-code' })
    h.send([panelId, windowId], { type: 'session.returned', sessionId: 's' })
    h.broadcast({ type: 'agent.status', status: { id: 'claude-code' } } as never)
    const types = (port: FakePort) =>
      port.sent.map((message) => (message as unknown as { event: { type: string } }).event.type)
    expect(types(panel)).toEqual(['agent.status'])
    expect(types(window)).toEqual([
      'session.removed',
      'agent.removed',
      'session.returned',
      'agent.status',
    ])
  })

  it('still gets the answers to its requests', async () => {
    const { hub: h, release } = hub()
    const panel = new FakePort()
    h.add(panel, null, [])
    panel.request(1, 'agents.list', undefined)
    await settle()
    release()
    await settle()
    expect(panel.answer(1)).toMatchObject({ type: 'response' })
  })
})

describe('market.openConnect on paired devices', () => {
  it('允许已配对设备调用 market.openConnect 而不被 forbiddenToDevices 拒绝', async () => {
    const { hub: h, calls, release } = hub()
    const port = new FakePort()
    h.add(port, DEVICE)
    const loginId = '0f8fad5b-d9cb-469f-a165-70867728950e'
    port.request(1, 'market.openConnect', { loginId })
    await settle()
    expect(calls).toEqual([{ method: 'market.openConnect', params: { loginId } }])
    release()
    await settle()
    expect(port.answer(1)).toMatchObject({ type: 'response', id: 1 })
  })
})
