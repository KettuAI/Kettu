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
      'terminals.signIn': vi.fn(),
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

  it('sends the answer to an attach between the output before and after its replay', async () => {
    let output = ''
    const { port, sent, receive } = fakePort()
    const print = (data: string) => {
      output += data
      for (const id of ids) server.send(id, { type: 'terminal.data', id: 'a', data })
    }
    const ids = new Set<string>()
    const attach: Handlers['terminals.attach'] = (id) => {
      // The manager sends the other ports what waits before it takes the replay.
      print('.')
      ids.add(id)
      return { replay: output, cols: 80, rows: 24 }
    }
    const server = new PortServer({ 'terminals.attach': attach } as Handlers, vi.fn(), vi.fn())
    server.attach(port, 1, { id: 'dev-phone', name: 'Phone' })

    for (let round = 1; round <= 50; round++) {
      receive({ type: 'request', id: round, method: 'terminals.attach', params: { id: 'a' } })
      // Output comes from the pty on tasks of its own.
      await new Promise((resolve) => setImmediate(resolve))
      for (let i = 0; i < 20; i++) print(String(i % 10))
    }

    let shown = ''
    for (const message of sent) {
      if (message.type === 'response') shown = (message.result as { replay: string }).replay
      else if (message.type === 'event' && message.event.type === 'terminal.data')
        shown += message.event.data
      if (message.type === 'response') expect(output.startsWith(shown)).toBe(true)
    }
    expect(shown).toBe(output)
  })

  it('validates one-way notify calls without sending a response', async () => {
    const input = vi.fn()
    const handlers: Handlers = {
      'terminals.create': vi.fn(),
      'terminals.signIn': vi.fn(),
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

  it('tracks port liveness and drops responses after a port closes mid-request', async () => {
    let resolveCreate!: (value: { id: string }) => void
    const create = vi.fn(
      () =>
        new Promise<{ id: string }>((resolve) => {
          resolveCreate = resolve
        }),
    )
    const onClose = vi.fn()
    const handlers: Handlers = {
      'terminals.create': create,
      'terminals.signIn': vi.fn(),
      'terminals.list': vi.fn(),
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
    const server = new PortServer(handlers, onClose, vi.fn())
    const windowPort = fakePort()
    server.attach(windowPort.port, 1)

    expect(server.isOpen('1:1')).toBe(true)

    windowPort.receive({
      type: 'request',
      id: 1,
      method: 'terminals.create',
      params: { projectPath: '/work/app', cols: 80, rows: 24 },
    })
    await Promise.resolve()
    expect(create).toHaveBeenCalledTimes(1)

    // Close the port before terminals.create resolves.
    windowPort.port.close()
    expect(server.isOpen('1:1')).toBe(false)
    expect(onClose).toHaveBeenCalledWith('1:1')

    resolveCreate({ id: 'term-1' })
    await Promise.resolve()
    await Promise.resolve()

    // No stale response is sent to the closed port, and further requests on it are ignored.
    expect(windowPort.sent).toEqual([])
    windowPort.receive({
      type: 'request',
      id: 2,
      method: 'terminals.list',
      params: {},
    })
    await Promise.resolve()
    expect(handlers['terminals.list']).not.toHaveBeenCalled()
  })
})
