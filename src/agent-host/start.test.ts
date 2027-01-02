import { expect, it, vi } from 'vitest'
import type { MainToHost } from '@shared/host-control'
import type { PortChannel } from '@shared/port-channel'
import type { AgentHost } from './host'
import type { HostOptions } from './host/options'
import { startAgentHost } from './start'

const given = vi.hoisted(() => ({
  options: null as unknown,
  start: Promise.withResolvers<unknown>(),
}))
vi.mock('./host', () => ({
  AgentHost: {
    start: (options: unknown) => {
      given.options = options
      return given.start.promise
    },
  },
}))
vi.mock('./perf', () => ({
  startAgentHostPerf: () => ({ stop: () => {} }),
  emitHostScaleBaseline: async () => {},
}))

function port() {
  let receive: (data: unknown) => void = () => {}
  return {
    send: vi.fn(),
    onMessage: (listener: (data: unknown) => void) => (receive = listener),
    onClose: vi.fn(),
    close: vi.fn(),
    asks: (method: string) => receive({ type: 'request', id: 1, method }),
  }
}

it('answers an early window what it can while the host starts, and then the rest', async () => {
  let receive: (message: MainToHost) => void = () => {}
  const started = startAgentHost({
    send: () => {},
    onMessage: (listener) => (receive = listener),
  })
  const asked: unknown[] = []
  const host = {
    connect: vi.fn((served: PortChannel) => {
      served.onMessage((data) => asked.push((data as { method: string }).method))
    }),
    perfScaleCounts: () => null,
  }
  receive({ type: 'host:init', userDataPath: '/data' } as MainToHost)
  ;(given.options as HostOptions).onCreated?.(host as unknown as AgentHost)

  const early = port()
  const other = port()
  started.connect(early, null, null, 1, true)
  started.connect(other, null, null, 2)
  for (const method of ['bots.list', 'sessions.list', 'tasks.list']) early.asks(method)
  await new Promise((resolve) => setImmediate(resolve))
  expect(asked).toEqual(['sessions.list'])
  expect(host.connect).toHaveBeenCalledTimes(1)
  expect(early.send).not.toHaveBeenCalled()

  given.start.resolve(host)
  await vi.waitFor(() => expect(host.connect).toHaveBeenCalledTimes(2))
  early.asks('routines.list')
  expect(asked).toEqual(['sessions.list', 'bots.list', 'tasks.list', 'routines.list'])
  expect(early.send.mock.calls).toEqual([[{ type: 'ready' }]])
  // Only an early window waits to hear it.
  expect(other.send).not.toHaveBeenCalled()
})
