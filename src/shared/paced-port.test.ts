import { describe, expect, it } from 'vitest'
import { flowAnswer, LANE_HELD, PACE_WINDOW, PacedPort, type LaneRules } from './paced-port'

/** Main as the process sees it: what reached it, and a way to have it take that. */
function setUp(rules: LaneRules = {}): {
  paced: PacedPort
  got: unknown[]
  send: (message: unknown) => void
  close: () => void
  take: () => void
} {
  const got: unknown[] = []
  let marks: unknown[] = []
  const paced = new PacedPort((message) => marks.push(message))
  const lane = paced.lane((message) => got.push(message), rules)
  return {
    paced,
    got,
    send: lane.send,
    close: lane.close,
    take: () => {
      while (marks.length > 0) {
        const read = marks
        marks = []
        for (const mark of read) paced.take(flowAnswer(mark))
      }
    },
  }
}

const count = (length: number, from = 0): number[] =>
  Array.from({ length }, (_, index) => from + index)

describe('PacedPort', () => {
  it('sends on while main takes the messages', () => {
    const { got, send, take } = setUp()
    for (const n of count(PACE_WINDOW * 10)) {
      send(n)
      if (n % 100 === 0) take()
    }
    take()
    expect(got).toEqual(count(PACE_WINDOW * 10))
  })

  it('stops at the window while main takes nothing, then sends the rest in order', () => {
    const { got, send, take } = setUp()
    const all = count(PACE_WINDOW * 20)
    for (const n of all) send(n)
    expect(got).toEqual(all.slice(0, PACE_WINDOW))
    take()
    expect(got).toEqual(all)
  })

  it('shares one window between the ports to main', () => {
    const { paced, got, send, take } = setUp()
    const other: unknown[] = []
    const lane = paced.lane((message) => other.push(message))
    for (const n of count(PACE_WINDOW)) {
      send(n)
      lane.send(n)
    }
    expect(got.length + other.length).toBe(PACE_WINDOW)
    take()
    expect(got).toEqual(count(PACE_WINDOW))
    expect(other).toEqual(count(PACE_WINDOW))
  })

  it('keeps only the latest of a state, after what came before it', () => {
    const { got, send, take } = setUp({
      key: (message) => (message as { state?: string }).state ?? null,
    })
    for (const n of count(PACE_WINDOW)) send({ n })
    for (const n of count(5000)) send({ state: 'badge', n })
    send({ call: 1 })
    send({ state: 'badge', n: 5000 })
    take()
    expect(got.slice(PACE_WINDOW)).toEqual([{ call: 1 }, { state: 'badge', n: 5000 }])
  })

  it('drops what it can do without past the limit, with one notice, and nothing else', () => {
    const { got, send, take } = setUp({
      droppable: (message) => (message as { patch?: number }).patch !== undefined,
      notice: { type: 'resync' },
    })
    for (const n of count(PACE_WINDOW)) send({ n })
    for (const n of count(LANE_HELD * 5)) {
      send({ patch: n })
      if (n % 100 === 0) send({ answer: n })
    }
    take()
    const late = got.slice(PACE_WINDOW)
    const answers = count(LANE_HELD * 5).filter((n) => n % 100 === 0)
    expect(late.length).toBeLessThan(LANE_HELD * 2)
    expect(late.filter((message) => 'answer' in (message as object))).toEqual(
      answers.map((answer) => ({ answer })),
    )
    expect(late.filter((message) => 'type' in (message as object))).toEqual([{ type: 'resync' }])
    // Patches sent after the last ones dropped follow the notice, or they would be lost again.
    const notice = late.findIndex((message) => 'type' in (message as object))
    const patches = late.findIndex((message) => 'patch' in (message as object))
    expect(patches).toBeGreaterThan(notice)
  })

  it('sends a message as it was when it was given', () => {
    const { got, send, take } = setUp()
    for (const n of count(PACE_WINDOW)) send(n)
    const message = { list: [1] }
    send(message)
    message.list.push(2)
    take()
    expect(got.at(-1)).toEqual({ list: [1] })
  })

  it('sends everything before the last message, whether main takes it or not', () => {
    const { got, send } = setUp({ last: (message) => message === 'stopped' })
    for (const n of count(PACE_WINDOW * 2)) send(n)
    send('stopped')
    expect(got).toEqual([...count(PACE_WINDOW * 2), 'stopped'])
  })

  it('forgets what waits for a port that closed', () => {
    const { got, send, close, take } = setUp()
    for (const n of count(PACE_WINDOW * 2)) send(n)
    close()
    take()
    expect(got).toEqual(count(PACE_WINDOW))
  })

  it('takes only confirmations of what it sent', () => {
    const { paced, got, send } = setUp()
    for (const n of count(PACE_WINDOW * 2)) send(n)
    expect(paced.take({ type: 'flow:ack', count: PACE_WINDOW * 100 })).toBe(true)
    expect(paced.take({ type: 'flow:ack', count: 'all' })).toBe(false)
    expect(paced.take({ type: 'host:init' })).toBe(false)
    expect(got).toHaveLength(PACE_WINDOW)
  })
})
