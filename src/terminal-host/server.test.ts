import { describe, expect, it, vi } from 'vitest'
import type { PortChannel } from '@shared/port-channel'
import type { FromPort } from '@shared/port-rpc'
import type { TerminalEvent } from '@shared/terminal-host'
import { PortServer, type Handlers } from './server'

function fakePort() {
  const sent: FromPort<TerminalEvent>[] = []
  let onMessage: ((data: unknown) => void) | null = null
  let onClose: (() => void) | null = null
  const port: PortChannel<FromPort<TerminalEvent>> = {
    send: (data) => sent.push(data),
    onMessage: (listener) => {
      onMessage = listener
    },
    onClose: (listener) => {
      onClose = listener
    },
    close: vi.fn(() => onClose?.()),
  }
  return {
    port,
    sent,
    receive: (data: unknown) => onMessage?.(data),
  }
}

describe('terminal-host PortServer', () => {
  it('allows paired devices to use terminals and receive broadcasts by default', async () => {
    const list = vi.fn(() => [])
    const handlers: Handlers = {
      'terminals.create': vi.fn(),
      'terminals.list': list,
      'terminals.assign': vi.fn(),
      'terminals.attach': vi.fn(),
      'terminals.detach': vi.fn(),
      'terminals.input': vi.fn(),
      'terminals.resize': vi.fn(),
      'terminals.ack': vi.fn(),
      'terminals.kill': vi.fn(),
      'terminals.restart': vi.fn(),
      'terminals.rename': vi.fn(),
      'terminals.takeOver': vi.fn(),
      'terminals.handBack': vi.fn(),
    }
    const server = new PortServer(handlers, vi.fn(), vi.fn())
    const devicePort = fakePort()
    server.attach(devicePort.port, 1, { id: 'dev-phone', name: 'Phone' })

    devicePort.receive({
      type: 'request',
      id: 1,
      method: 'terminals.list',
      params: {},
    })
    await Promise.resolve()

    expect(list).toHaveBeenCalledTimes(1)
    expect(devicePort.sent).toContainEqual({
      type: 'response',
      id: 1,
      result: [],
    })

    server.broadcast({ type: 'terminal.removed', id: 'term-1' })
    expect(devicePort.sent).toContainEqual({
      type: 'event',
      event: { type: 'terminal.removed', id: 'term-1' },
    })
  })

  it('validates one-way notify calls without sending a response', async () => {
    const input = vi.fn()
    const handlers: Handlers = {
      'terminals.create': vi.fn(),
      'terminals.list': vi.fn(),
      'terminals.assign': vi.fn(),
      'terminals.attach': vi.fn(),
      'terminals.detach': vi.fn(),
      'terminals.input': input,
      'terminals.resize': vi.fn(),
      'terminals.ack': vi.fn(),
      'terminals.kill': vi.fn(),
      'terminals.restart': vi.fn(),
      'terminals.rename': vi.fn(),
      'terminals.takeOver': vi.fn(),
      'terminals.handBack': vi.fn(),
    }
    const server = new PortServer(handlers, vi.fn(), vi.fn())
    const windowPort = fakePort()
    server.attach(windowPort.port, 1)

    windowPort.receive({
      type: 'notify',
      method: 'terminals.input',
      params: { id: 't1', data: 'ls\r' },
    })
    // Invalid params (missing data) and unknown methods must still be rejected silently.
    windowPort.receive({
      type: 'notify',
      method: 'terminals.input',
      params: { id: 't1' },
    })
    windowPort.receive({
      type: 'notify',
      method: 'terminals.unknown',
      params: {},
    })
    await Promise.resolve()

    expect(input).toHaveBeenCalledTimes(1)
    expect(input).toHaveBeenCalledWith('1:1', { id: 't1', data: 'ls\r' })
    expect(windowPort.sent).toEqual([])
  })
})
