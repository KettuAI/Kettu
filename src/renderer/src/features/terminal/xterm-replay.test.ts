// @vitest-environment happy-dom
// Verifies with the real xterm.js 6.0 parser that replayed terminal queries do not emit replies
// back into the pty on reattach/reconnect, while live queries (used by vim/tmux) still do.

import { Terminal } from '@xterm/xterm'
import { describe, expect, it } from 'vitest'
import { TerminalReplayGate } from '@shared/terminal-input'

function createWiredTerminal(local = true) {
  const term = new Terminal({
    allowProposedApi: true,
    windowOptions: { getWinSizeChars: true },
  })
  const gate = new TerminalReplayGate(local)
  const sentToPty: string[] = []
  term.onData((data) => {
    const filtered = gate.filterInput(data)
    if (filtered) sentToPty.push(filtered)
  })
  const writeLive = (data: string) => {
    term.write(data)
  }
  const flushXterm = () =>
    new Promise<void>((resolve) => {
      term.write('', resolve)
    })
  return { term, gate, sentToPty, writeLive, flushXterm }
}

const QUERIES = '\x1b[c\x1b[>c\x1b[6n\x1b[?6n\x1b[5n\x1b[?2004$p\x1b[18t\x1bP$qm\x1b\\'

describe('xterm.js replay query suppression (#11193)', () => {
  it('drops terminal query responses during reattach replay and answers live queries afterward', async () => {
    const { term, gate, sentToPty, writeLive, flushXterm } = createWiredTerminal(true)
    try {
      // 1. Reattach replay (`replayed: true`) with historical queries emits nothing to the pty.
      await gate.beginAttachReplay(`old screen ${QUERIES}$ `, true, (chunk, done) => {
        term.write(chunk, done)
      })
      expect(sentToPty).toEqual([])

      // 2. Live output after replay (e.g. starting vim or tmux) answers queries normally.
      gate.enterLive(writeLive)
      gate.onData('\x1b[c\x1b[>c\x1b[6n\x1b[?2004$p', () => undefined, writeLive)
      await flushXterm()
      expect(sentToPty).toEqual(['\x1b[?1;2c', '\x1b[>0;276;0c', '\x1b[1;14R', '\x1b[?2004;2$y'])
    } finally {
      gate.dispose()
      term.dispose()
    }
  })

  it('queues live queries arriving during replay and answers them once live', async () => {
    const { term, gate, sentToPty, writeLive, flushXterm } = createWiredTerminal(false)
    try {
      const replaying = gate.beginAttachReplay(QUERIES, true, (chunk, done) => {
        term.write(chunk, done)
      })
      // Live query arrives while replay is still draining.
      gate.onData('\x1b[c', () => undefined, writeLive)
      await replaying
      expect(sentToPty).toEqual([])

      gate.enterLive(writeLive)
      await flushXterm()
      expect(sentToPty).toEqual(['\x1b[?1;2c'])
    } finally {
      gate.dispose()
      term.dispose()
    }
  })

  it('answers startup queries on first-ever attach (replayed: false) and suppresses on stream reconnect replay', async () => {
    const { term, gate, sentToPty, writeLive, flushXterm } = createWiredTerminal(false)
    try {
      // First attach on a newly created terminal answers startup queries.
      await gate.beginAttachReplay('\x1b[c\x1b[6n', false, (chunk, done) => {
        term.write(chunk, done)
      })
      expect(sentToPty).toEqual(['\x1b[?1;2c', '\x1b[1;1R'])

      gate.enterLive(writeLive)
      sentToPty.length = 0

      // Subsequent remote reconnect / catch-up stream replay suppresses historical queries,
      // then resumes answering live queries once drained.
      await new Promise<void>((resolve) => {
        gate.onStreamReplay(
          QUERIES,
          (chunk, done) => {
            term.reset()
            term.write(chunk, () => {
              done()
              resolve()
            })
          },
          writeLive,
        )
      })
      expect(sentToPty).toEqual([])

      gate.onData('\x1b[?2004$p', () => undefined, writeLive)
      await flushXterm()
      expect(sentToPty).toEqual(['\x1b[?2004;2$y'])
    } finally {
      gate.dispose()
      term.dispose()
    }
  })
})
