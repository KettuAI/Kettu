import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { TERMINAL_FLOW } from './terminal-host'
import {
  BEFORE_FIRST_CONNECTION,
  HeldInput,
  INPUT_HOLD_BYTES,
  INPUT_HOLD_MS,
  splitTerminalInput,
  stripTerminalReports,
  terminalInput,
  TerminalInputQueue,
  TerminalReplayGate,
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

describe('splitTerminalInput', () => {
  const utf8Bytes = (s: string) => Buffer.byteLength(s, 'utf8')
  const hasLoneSurrogate = (s: string) => {
    for (let i = 0; i < s.length; i++) {
      const code = s.charCodeAt(i)
      if (code >= 0xd800 && code <= 0xdbff) {
        const next = i + 1 < s.length ? s.charCodeAt(i + 1) : 0
        if (next < 0xdc00 || next > 0xdfff) return true
        i++
      } else if (code >= 0xdc00 && code <= 0xdfff) {
        return true
      }
    }
    return false
  }

  it('chunks large ASCII, CJK, and emoji payloads within 64 KB without breaking UTF-8 or surrogate pairs', () => {
    const cases = [
      'a'.repeat(TERMINAL_FLOW.maxInputBytes + 500),
      '汉'.repeat(25_000),
      '😀'.repeat(17_000),
      `x${'😀'.repeat(17_000)}`,
      '👨‍👩‍👧‍👦'.repeat(4_000),
    ]
    for (const sample of cases) {
      const chunks = splitTerminalInput(sample, TERMINAL_FLOW.maxInputBytes)
      expect(chunks.length).toBeGreaterThan(1)
      expect(chunks.join('')).toBe(sample)
      for (const chunk of chunks) {
        expect(utf8Bytes(chunk)).toBeLessThanOrEqual(TERMINAL_FLOW.maxInputBytes)
        expect(hasLoneSurrogate(chunk)).toBe(false)
        // Re-encoding to UTF-8 and back proves no code point was broken.
        expect(Buffer.from(chunk, 'utf8').toString('utf8')).toBe(chunk)
      }
    }
  })

  it('keeps bracketed paste start and end markers single and intact across chunk boundaries', () => {
    // Choose a payload length so the 64 KB boundary lands right in the middle of `\x1b[201~`.
    const body = 'a'.repeat(TERMINAL_FLOW.maxInputBytes - 9)
    const bracketed = `\x1b[200~${body}\x1b[201~`
    const chunks = splitTerminalInput(bracketed, TERMINAL_FLOW.maxInputBytes)
    expect(chunks.length).toBe(2)
    expect(chunks.join('')).toBe(bracketed)
    expect(chunks[0]!.startsWith('\x1b[200~')).toBe(true)
    expect(chunks[1]).toBe('\x1b[201~')
    expect(chunks.join('').split('\x1b[200~').length - 1).toBe(1)
    expect(chunks.join('').split('\x1b[201~').length - 1).toBe(1)
    for (const chunk of chunks) {
      expect(utf8Bytes(chunk)).toBeLessThanOrEqual(TERMINAL_FLOW.maxInputBytes)
    }
  })
})

describe('TerminalInputQueue', () => {
  it('uses fast notify for single chunks and serializes multi-chunk pastes with trailing keys', async () => {
    const notified: string[] = []
    const requested: string[] = []
    const resolvers: Array<() => void> = []
    const errors: unknown[] = []
    const inputQueue = new TerminalInputQueue({
      maxBytes: 10,
      notify: (data) => notified.push(data),
      request: (data) => {
        requested.push(data)
        return new Promise<void>((resolve) => {
          resolvers.push(resolve)
        })
      },
      onError: (err) => errors.push(err),
    })

    inputQueue.send('hi')
    expect(notified).toEqual(['hi'])
    expect(requested).toEqual([])

    // Oversized paste splits into 3 chunks; trailing Enter must wait behind chunk 3.
    inputQueue.send('0123456789abcdefghij!')
    inputQueue.send('\r')
    expect(requested).toEqual(['0123456789'])

    resolvers.shift()!()
    await Promise.resolve()
    expect(requested).toEqual(['0123456789', 'abcdefghij'])

    resolvers.shift()!()
    await Promise.resolve()
    expect(requested).toEqual(['0123456789', 'abcdefghij', '!'])

    resolvers.shift()!()
    await Promise.resolve()
    expect(requested).toEqual(['0123456789', 'abcdefghij', '!', '\r'])

    resolvers.shift()!()
    await Promise.resolve()
    expect(errors).toEqual([])

    // Once drained, normal keystrokes return to the fast notify path.
    inputQueue.send('x')
    expect(notified).toEqual(['hi', 'x'])
  })

  it('stops remaining chunks and queued Enter on failure and reports once', async () => {
    const requested: string[] = []
    const errors: unknown[] = []
    const inputQueue = new TerminalInputQueue({
      maxBytes: 10,
      notify: () => undefined,
      request: async (data) => {
        requested.push(data)
        if (requested.length === 2) throw new Error('terminal gone')
      },
      onError: (err) => errors.push(err),
    })

    inputQueue.send('0123456789abcdefghij!')
    inputQueue.send('\r')
    await vi.waitFor(() => expect(errors).toHaveLength(1))
    expect(requested).toEqual(['0123456789', 'abcdefghij'])
  })
})

describe('TerminalReplayGate & stripTerminalReports', () => {
  it('strips xterm protocol replies while preserving ordinary user typing', () => {
    expect(
      stripTerminalReports(
        '\x1b[?1;2c\x1b[>0;276;0c\x1b[2;1R\x1b[?2004;2$y\x1b[8;24;80t\x1b]11;rgb:0/0/0\x1b\\\x1bP1$r0m\x1b\\\x1b[I\x1b[O',
      ),
    ).toBe('')
    expect(stripTerminalReports('\x1b[?1;2cls\r')).toBe('ls\r')
  })

  it('suppresses reports during reattached replay and resumes answering on live data', async () => {
    const gate = new TerminalReplayGate(true)
    const liveWritten: string[] = []
    let finishReplay!: () => void

    const replaying = gate.beginAttachReplay('old-\x1b[c', true, (_chunk, done) => {
      finishReplay = done
    })
    expect(gate.filterInput('\x1b[?1;2c')).toBe('')
    expect(gate.filterInput('a')).toBe('a')

    // Live output arriving mid-replay is queued until replay drains.
    gate.onData(
      'live-\x1b[6n',
      () => undefined,
      (d) => liveWritten.push(d),
    )
    expect(liveWritten).toEqual([])

    finishReplay()
    await replaying
    gate.enterLive((d) => liveWritten.push(d))
    expect(liveWritten).toEqual(['live-\x1b[6n'])
    expect(gate.filterInput('\x1b[1;1R')).toBe('\x1b[1;1R')
  })
})
