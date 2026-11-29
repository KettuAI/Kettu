import { describe, expect, it, vi } from 'vitest'
import type { HostResetEvent } from '@shared/ipc'
import type { PortConnectionState } from '@shared/port-rpc'
import { PortClient, type ClientPort, type PortTransport } from './port-client'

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
