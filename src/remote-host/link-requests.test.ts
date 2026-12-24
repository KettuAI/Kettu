import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { LinkRequests, type RequestWire } from './link-requests'

beforeEach(() => void vi.useFakeTimers())
afterEach(() => void vi.useRealTimers())

function setup() {
  const answers: unknown[] = []
  const links = new LinkRequests({
    toMain: (message) => answers.push(message),
    nextStream: () => 1,
    log: () => {},
  })
  const attach = (read: number): string[] => {
    const typed: string[] = []
    const wire: RequestWire = {
      send: (value) => typed.push((value as { params: { data: string } }).params.data),
      sendBytes: async () => {},
      buffered: () => 0,
      drained: async () => {},
      bytes: true,
    }
    links.attach(wire, read)
    return typed
  }
  let id = 0
  const type = (data: string) =>
    links.request({
      type: 'request',
      id: ++id,
      method: 'terminals.input',
      params: { id: 't1', data },
    })
  return { links, answers, attach, type }
}

it('sends typing to another host again after a short drop', () => {
  const { links, attach, type } = setup()
  attach(0)
  type('read')
  type('ls')
  links.detach()
  type('\r')
  vi.advanceTimersByTime(1_000)
  expect(attach(1)).toEqual(['ls', '\r'])
})

it('never sends it late, and says so', () => {
  const { links, answers, attach, type } = setup()
  attach(0)
  type('echo ')
  links.detach()
  type('old\r')
  vi.advanceTimersByTime(3_000)
  type('rm notes\r')
  const typed = attach(0)
  expect(typed).toEqual([])
  expect(answers).toHaveLength(3)
  expect(answers).toContainEqual(
    expect.objectContaining({
      type: 'error',
      error: expect.objectContaining({ code: 'unavailable' }),
    }),
  )
  type('ls\r')
  expect(typed).toEqual(['ls\r'])
})
