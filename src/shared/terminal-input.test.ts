import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import {
  BEFORE_FIRST_CONNECTION,
  HeldInput,
  INPUT_HOLD_BYTES,
  INPUT_HOLD_MS,
  terminalInput,
} from './terminal-input'

let queue: string[] = []
let held: HeldInput<string>
const type = (terminalId: string, data: string, at = Date.now()) => {
  queue.push(data)
  held.hold(data, terminalInput('terminals.input', { id: terminalId, data })!, at)
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  queue = []
  held = new HeldInput((item) => (queue = queue.filter((other) => other !== item)))
})
afterEach(() => void vi.useRealTimers())

it('keeps typing for a moment and drops it whole after that', () => {
  type('a', 'ls\r')
  vi.advanceTimersByTime(INPUT_HOLD_MS)
  held.release()
  expect(queue).toEqual(['ls\r'])

  queue = []
  type('a', 'echo old; ')
  vi.advanceTimersByTime(INPUT_HOLD_MS - 100)
  // Recent by itself, but the end of a line whose start is too old.
  type('a', 'rm notes\r')
  type('b', 'pwd\r')
  vi.advanceTimersByTime(200)
  held.release()
  expect(queue).toEqual(['pwd\r'])
})

it('drops what follows dropped typing until the next connection', () => {
  type('a', 'echo ')
  vi.advanceTimersByTime(INPUT_HOLD_MS + 1)
  type('a', 'rm ')
  expect(queue).toEqual([])
  type('a', 'notes\r')
  held.release()
  expect(queue).toEqual([])
  type('a', 'ls\r')
  held.release()
  expect(queue).toEqual(['ls\r'])
})

it('drops a terminal whole once too much waits, before the first connection too', () => {
  const part = 'x'.repeat(INPUT_HOLD_BYTES / 4)
  type('a', `${part}1`.slice(1), BEFORE_FIRST_CONNECTION)
  type('b', 'ls\r', BEFORE_FIRST_CONNECTION)
  type('a', `${part}2`.slice(1), BEFORE_FIRST_CONNECTION)
  expect(queue).toEqual(['ls\r'])
  type('a', '\r', BEFORE_FIRST_CONNECTION)
  vi.advanceTimersByTime(60_000)
  held.release()
  expect(queue).toEqual(['ls\r'])
})
