import { describe, expect, it, vi } from 'vitest'
import type { HostResetEvent } from '@shared/ipc'
import type { PortConnectionState } from '@shared/port-rpc'
import { PortClient, resetOf, type ClientPort, type PortTransport } from './port-client'

function makeHarness() {
  let portListener: ((port: ClientPort) => void) | null = null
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
    methods: ['sessions.list'],
    transport,
    lazy: false,
  })
  const states: PortConnectionState[] = []
  client.onConnection((state) => states.push(state))
  return {
    client,
    states,
    requestPort,
    attachPort: () => {
      const port: ClientPort = {
        postMessage: vi.fn(),
        start: vi.fn(),
        close: vi.fn(),
        onmessage: null,
      }
      portListener?.(port)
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
