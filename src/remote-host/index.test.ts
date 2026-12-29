import { EventEmitter } from 'node:events'
import { afterEach, expect, it, vi } from 'vitest'
import type { ControlChannel } from '@shared/port-channel'

const given = vi.hoisted(() => ({ control: null as unknown }))
vi.mock('./start', () => ({
  startRemoteHost: (control: unknown) => {
    given.control = control
    return {}
  },
}))
vi.mock('@shared/log/process-log', () => ({ startHostLog: () => {} }))
vi.mock('@shared/log/debug-inspector', () => ({ startHostInspector: () => {} }))
vi.mock('@shared/log/perf-node', () => ({
  startNodePerfMonitor: () => ({ sampleNow: () => {}, stop: () => {} }),
}))

afterEach(() => {
  Reflect.deleteProperty(process, 'parentPort')
})

it('stops sending while main takes nothing, and goes on once it does', async () => {
  const posted: Record<string, unknown>[] = []
  const parentPort = Object.assign(new EventEmitter(), {
    postMessage: (message: Record<string, unknown>) => posted.push(message),
  })
  Object.defineProperty(process, 'parentPort', { value: parentPort, configurable: true })
  await import('./index')
  const control = given.control as ControlChannel<unknown, unknown>
  const received: unknown[] = []
  control.onMessage((message) => received.push(message))

  const answers = Array.from({ length: 3000 }, (_, requestId) => ({
    type: 'remote-host:reset',
    requestId,
  }))
  for (const answer of answers) {
    control.send(answer)
    control.send({ type: 'remote-host:status', status: answer.requestId })
  }
  // Main's queue holds 1024 on macOS, and a full one keeps a core busy.
  expect(posted.length).toBeLessThan(300)

  for (let read = 0; read < posted.length; read++) {
    const { type, count } = posted[read]!
    if (type !== 'flow:mark') continue
    parentPort.emit('message', { data: { type: 'flow:ack', count }, ports: [] })
  }
  expect(posted.filter(({ type }) => type === 'remote-host:reset')).toEqual(answers)
  expect(posted.filter(({ type }) => type === 'remote-host:status').at(-1)).toMatchObject({
    status: 2999,
  })
  expect(posted.length).toBeLessThan(3500)

  parentPort.emit('message', { data: { type: 'hello' }, ports: [] })
  expect(received).toEqual([{ type: 'hello' }])
})
