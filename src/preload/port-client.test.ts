import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { HostResetEvent } from '@shared/ipc'
import type { PortConnectionState } from '@shared/port-rpc'
import { PortClient, resetOf, type ClientPort, type PortTransport } from './port-client'

function makeHarness() {
  let portListener: ((port: ClientPort, early?: boolean) => void) | null = null
  let resetListener: ((event: HostResetEvent) => void) | null = null
  const requestPort = vi.fn()
  const transport: PortTransport = {
    requestPort,
    onPort: (listener) => {
      portListener = listener
    },
    onReset: (listener) => {
      resetListener = listener
    },
  }
  const client = new PortClient({
    label: 'agent host',
    methods: ['sessions.list', 'terminals.input', 'terminals.ack', 'terminals.detach'],
    transport,
    lazy: false,
  })
  const states: PortConnectionState[] = []
  client.onConnection((state) => states.push(state))
  return {
    client,
    states,
    requestPort,
    attachPort: (early = false) => {
      const port: ClientPort = {
        postMessage: vi.fn(),
        start: vi.fn(),
        close: vi.fn(),
        onmessage: null,
      }
      portListener?.(port, early)
      return port
    },
    emitReset: (event: HostResetEvent) => resetListener?.(event),
  }
}

describe('PortClient reset states', () => {
  it('transitions to revoked (not failed) with window_revoked errors when main revokes window IPC', async () => {
    const harness = makeHarness()
    const port = harness.attachPort()
    const inFlight = harness.client.request('sessions.list', {})

    harness.emitReset({ failed: true, revoked: true })

    expect(port.close).toHaveBeenCalledTimes(1)
    expect(harness.states).toEqual(['connected', 'revoked'])
    await expect(inFlight).rejects.toMatchObject({
      name: 'PortRequestError',
      code: 'window_revoked',
    })
    await expect(harness.client.request('sessions.list', {})).rejects.toMatchObject({
      name: 'PortRequestError',
      code: 'window_revoked',
    })
  })

  it('still transitions to failed with host_restarted errors when the utility process gives up', async () => {
    const harness = makeHarness()
    harness.attachPort()
    const inFlight = harness.client.request('sessions.list', {})

    harness.emitReset({ failed: true })

    expect(harness.states).toEqual(['connected', 'failed'])
    await expect(inFlight).rejects.toMatchObject({
      name: 'PortRequestError',
      code: 'host_restarted',
    })
    await expect(harness.client.request('sessions.list', {})).rejects.toMatchObject({
      name: 'PortRequestError',
      code: 'host_restarted',
    })
  })
})

describe('PortClient disconnect', () => {
  it('closes the port, fails what was asked and connects again on the next request', async () => {
    const harness = makeHarness()
    const port = harness.attachPort()
    const inFlight = harness.client.request('sessions.list', {})

    harness.client.disconnect()
    expect(port.close).toHaveBeenCalledTimes(1)
    await expect(inFlight).rejects.toMatchObject({ code: 'unavailable' })
    // A reset or a port that crosses the close is not taken while disconnected.
    harness.emitReset({ failed: false })
    const late = harness.attachPort()
    expect(late.close).toHaveBeenCalledTimes(1)
    expect(harness.requestPort).toHaveBeenCalledTimes(1)

    const next = harness.client.request('sessions.list', {})
    expect(harness.requestPort).toHaveBeenCalledTimes(2)
    const fresh = harness.attachPort()
    expect(fresh.postMessage).toHaveBeenCalledWith({
      type: 'request',
      id: 1,
      method: 'sessions.list',
      params: {},
    })
    // Connected again after a close is reported again, so the page reads what it missed.
    expect(harness.states).toEqual(['connected', 'connected'])
    fresh.onmessage?.({ data: { type: 'response', id: 1, result: [] } })
    await expect(next).resolves.toEqual([])
  })

  it('passes on why the host stays down, until it is started again', async () => {
    const harness = makeHarness()
    harness.attachPort()
    harness.emitReset({ failed: true, reason: 'projects.json is locked' })
    await expect(harness.client.request('sessions.list', {})).rejects.toMatchObject({
      code: 'host_restarted',
      data: { reason: 'projects.json is locked' },
    })
    harness.emitReset({ failed: false })
    const waiting = harness.client.request('sessions.list', {})
    harness.emitReset({ failed: true })
    await expect(waiting).rejects.not.toHaveProperty('data')
  })
})

describe('PortClient requests', () => {
  it('say what they were made for, also one that waited for the port', () => {
    const harness = makeHarness()
    void harness.client.request('sessions.list', {}, 'turn')
    const port = harness.attachPort()
    void harness.client.request('sessions.list', {}, 'focus')
    expect(vi.mocked(port.postMessage).mock.calls).toEqual([
      [{ type: 'request', id: 1, method: 'sessions.list', params: {}, cause: 'turn' }],
      [{ type: 'request', id: 2, method: 'sessions.list', params: {}, cause: 'focus' }],
    ])
  })
})

describe('PortClient with a host that still starts', () => {
  const asked = (port: ClientPort): unknown[] =>
    vi
      .mocked(port.postMessage)
      .mock.calls.map(([message]) => (message as { method: string }).method)

  it('asks for everything at once, and the page hears only of a host that is ready', async () => {
    const harness = makeHarness()
    void harness.client.request('terminals.detach', { terminalId: 'a' })
    const port = harness.attachPort(true)
    harness.client.notify('terminals.ack', { terminalId: 'a', seq: 1 })
    const list = harness.client.request('sessions.list', {})
    expect(asked(port)).toEqual(['terminals.detach', 'sessions.list'])
    port.onmessage?.({ data: { type: 'response', id: 2, result: [] } })
    await expect(list).resolves.toEqual([])
    expect(harness.states).toEqual([])

    port.onmessage?.({ data: { type: 'ready' } })
    expect(asked(port).slice(2)).toEqual(['terminals.ack'])
    expect(harness.states).toEqual(['connected'])
  })

  it('asks the next host what the one that did not get ready left open', async () => {
    const harness = makeHarness()
    harness.attachPort(true)
    const list = harness.client.request('sessions.list', {})
    void harness.client.request('terminals.detach', { terminalId: 'a' })

    harness.emitReset({ failed: false })
    expect(harness.states).toEqual(['reconnecting'])
    const next = harness.attachPort()
    expect(asked(next)).toEqual(['sessions.list', 'terminals.detach'])
    next.onmessage?.({ data: { type: 'response', id: 1, result: [] } })
    await expect(list).resolves.toEqual([])
  })

  it('says why when no host gets ready', async () => {
    const harness = makeHarness()
    harness.attachPort(true)
    const list = harness.client.request('sessions.list', {})
    harness.emitReset({ failed: true, reason: 'projects.json is locked' })
    expect(harness.states).toEqual(['failed'])
    await expect(list).rejects.toMatchObject({
      code: 'host_restarted',
      data: { reason: 'projects.json is locked' },
    })
  })
})

describe('resetOf', () => {
  it('keeps why the host stays down', () => {
    expect(resetOf({ failed: true, reason: 'projects.json is locked' })).toEqual({
      failed: true,
      reason: 'projects.json is locked',
    })
    expect(resetOf({ failed: true, revoked: true })).toEqual({ failed: true, revoked: true })
    expect(resetOf({ failed: false, reason: 7 })).toEqual({ failed: false })
    expect(resetOf(undefined)).toEqual({ failed: false })
  })
})

describe('PortClient while its port is away', () => {
  beforeEach(() => void vi.useFakeTimers())
  afterEach(() => void vi.useRealTimers())

  const input = (data: string, id = 't1') => ['terminals.input', { id, data }] as const
  const sent = (port: ClientPort) =>
    vi.mocked(port.postMessage).mock.calls.map(([message]) => {
      const { method, params } = message as { method: string; params: unknown }
      return [method, params]
    })

  it('sends what was typed before the first port, however long that took', () => {
    const { client, attachPort } = makeHarness()
    client.notify(...input('ls'))
    vi.advanceTimersByTime(60_000)
    client.notify(...input('\r'))
    expect(sent(attachPort())).toEqual([input('ls'), input('\r')])
  })

  it('sends what was typed during a short drop, in order', () => {
    const { client, attachPort, emitReset } = makeHarness()
    attachPort()
    emitReset({ failed: false })
    client.notify(...input('ls'))
    vi.advanceTimersByTime(1_000)
    client.notify(...input('\r'))
    expect(sent(attachPort())).toEqual([input('ls'), input('\r')])
  })

  it('never sends old typing, nor the rest of its line', async () => {
    const { client, attachPort, emitReset } = makeHarness()
    attachPort()
    emitReset({ failed: false })
    client.notify(...input('echo '))
    const interrupt = client.request(...input('\x03'))
    vi.advanceTimersByTime(3_000)
    client.notify(...input('rm notes\r'))
    client.notify(...input('pwd\r', 't2'))
    const port = attachPort()
    expect(sent(port)).toEqual([input('pwd\r', 't2')])
    await expect(interrupt).rejects.toMatchObject({ code: 'unavailable' })
    client.notify(...input('ls\r'))
    expect(sent(port).at(-1)).toEqual(input('ls\r'))
  })

  it('keeps the newest acknowledgement of each terminal, and every other message', () => {
    const { client, attachPort, emitReset } = makeHarness()
    attachPort()
    emitReset({ failed: false })
    const ack = (id: string, chars: number) => ['terminals.ack', { id, chars }] as const
    client.notify(...ack('t1', 1))
    client.notify(...ack('t2', 2))
    client.notify('terminals.detach', { id: 't2' })
    client.notify(...ack('t1', 3))
    client.notify('terminals.detach', { id: 't1' })
    vi.advanceTimersByTime(60_000)
    expect(sent(attachPort())).toEqual([
      ack('t2', 2),
      ['terminals.detach', { id: 't2' }],
      ack('t1', 3),
      ['terminals.detach', { id: 't1' }],
    ])
  })

  it('disconnects silently on idle reset without respawning until the next request', async () => {
    const { client, attachPort, emitReset, requestPort } = makeHarness()
    const port1 = attachPort()
    expect(requestPort).toHaveBeenCalledTimes(1)

    emitReset({ failed: false, idle: true })
    expect(port1.close).toHaveBeenCalledTimes(1)
    // Must not immediately request a new port when the host exited after idle timeout.
    expect(requestPort).toHaveBeenCalledTimes(1)

    // Next explicit request transparently reconnects and succeeds.
    const req = client.request('terminals.input', { id: 't1', data: 'hi' })
    expect(requestPort).toHaveBeenCalledTimes(2)
    const port2 = attachPort()
    const posted = vi.mocked(port2.postMessage).mock.calls[0]?.[0] as { id: number }
    port2.onmessage?.({ data: { type: 'response', id: posted.id, result: 'ok' } })
    await expect(req).resolves.toBe('ok')
  })
})
