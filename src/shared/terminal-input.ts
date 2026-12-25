// What becomes of typing in a terminal while its connection is away, plus shared helpers for
// terminal protocol report filtering, UTF-8 byte-bounded input chunking, ordered paste delivery,
// and replay-phase query suppression.

import { TERMINAL_FLOW } from './terminal-host'

/** How long typing waits for the connection before it is dropped. */
export const INPUT_HOLD_MS = 2_000

/** The most that waits, over all terminals; a single paste is at most 64 Ki characters. */
export const INPUT_HOLD_BYTES = 512 * 1024

/** Typed before the first connection, which it waits for however long that takes. */
export const BEFORE_FIRST_CONNECTION = Infinity

const BRACKETED_PASTE_END = '\x1b[201~'

// Terminal protocol replies emitted by xterm.js (focus, DSR/CPR, DECRQM, DA, XTWINOPS, OSC, DCS),
// which are not user typing and must not be echoed back into a pty during history replay.
/* eslint-disable no-control-regex */
export const TERMINAL_REPORT_SEQ =
  /\x1b\[(?:[IO]|\??\d+(?:;\d+)*[Rn]|\??\d+;\d+\$y|[?>=][\d;]*c|[1-9]\d*(?:;\d+)*t)|\x1b\]\d+;[^\x07\x1b]*(?:\x07|\x1b\\)|\x1bP[^\x1b]*\x1b\\/g
/* eslint-enable no-control-regex */

/** Strips xterm.js protocol query replies while leaving any real user input intact. */
export function stripTerminalReports(data: string): string {
  return data.replace(TERMINAL_REPORT_SEQ, '')
}

/**
 * Splits terminal input into chunks of at most `maxBytes` UTF-8 bytes without cutting multi-byte
 * characters, UTF-16 surrogate pairs, or a trailing bracketed-paste end marker (`\x1b[201~`).
 */
export function splitTerminalInput(
  data: string,
  maxBytes: number = TERMINAL_FLOW.maxInputBytes,
): string[] {
  if (data.length === 0) return []
  // Each UTF-16 code unit encodes to at most 3 UTF-8 bytes (a surrogate pair is 2 units -> 4 bytes).
  if (data.length * 3 <= maxBytes) return [data]

  const chunks: string[] = []
  const bracketedEndStart =
    BRACKETED_PASTE_END.length <= maxBytes &&
    data.length >= BRACKETED_PASTE_END.length &&
    data.endsWith(BRACKETED_PASTE_END)
      ? data.length - BRACKETED_PASTE_END.length
      : -1

  let start = 0
  let bytes = 0
  let i = 0
  while (i < data.length) {
    const code = data.charCodeAt(i)
    let step = 1
    let charBytes: number
    if (code < 0x80) {
      charBytes = 1
    } else if (code < 0x800) {
      charBytes = 2
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < data.length) {
      const low = data.charCodeAt(i + 1)
      if (low >= 0xdc00 && low <= 0xdfff) {
        step = 2
        charBytes = 4
      } else {
        charBytes = 3
      }
    } else {
      charBytes = 3
    }

    if (bytes + charBytes > maxBytes && i > start) {
      if (bracketedEndStart > start && i > bracketedEndStart) {
        chunks.push(data.slice(start, bracketedEndStart))
        start = bracketedEndStart
        bytes = 0
        i = bracketedEndStart
        continue
      }
      chunks.push(data.slice(start, i))
      start = i
      bytes = 0
    }

    bytes += charBytes
    i += step
  }
  if (start < data.length) chunks.push(data.slice(start))
  return chunks
}

export interface TerminalInputSender {
  /** Fast one-way send for normal single-chunk typing when no multi-chunk paste is draining. */
  notify(data: string): void
  /** Ordered request-response send for multi-chunk pastes and any input queued behind them. */
  request(data: string): Promise<void>
  /** Called once when a queued send fails so the UI can warn the user instead of dropping silently. */
  onError(error: unknown): void
  maxBytes?: number
}

/**
 * Preserves keystroke latency for ordinary typing while chunking oversized pastes within the
 * host's byte limit, keeping subsequent input strictly ordered, and reporting delivery failures.
 */
export class TerminalInputQueue {
  private readonly queue: string[][] = []
  private draining = false
  private disposed = false

  constructor(private readonly sender: TerminalInputSender) {}

  send(data: string): void {
    if (this.disposed || data.length === 0) return
    const chunks = splitTerminalInput(data, this.sender.maxBytes)
    if (chunks.length === 0) return
    if (chunks.length === 1 && !this.draining) {
      this.sender.notify(chunks[0]!)
      return
    }
    this.queue.push(chunks)
    if (!this.draining) void this.drain()
  }

  dispose(): void {
    this.disposed = true
    this.queue.length = 0
  }

  private async drain(): Promise<void> {
    this.draining = true
    try {
      while (!this.disposed && this.queue.length > 0) {
        const chunks = this.queue.shift()!
        for (const chunk of chunks) {
          if (this.disposed) return
          await this.sender.request(chunk)
        }
      }
    } catch (error) {
      // Drop anything queued behind a failed paste so a trailing Enter cannot run partial text.
      this.queue.length = 0
      if (!this.disposed) this.sender.onError(error)
    } finally {
      this.draining = false
    }
  }
}

/**
 * Coordinates attach/replay/live phases for one xterm instance: suppresses xterm's automatic
 * query responses during history replay so old queries are never re-answered into a running shell,
 * while queuing concurrent live output until replay drains so live queries are answered normally.
 */
export class TerminalReplayGate {
  private phase: 'attaching' | 'replaying' | 'live' = 'attaching'
  private suppressReports = false
  private readonly queued: string[] = []
  private replayGen = 0
  private disposed = false
  private cancelPendingReplay: (() => void) | null = null

  constructor(private readonly local: boolean) {}

  /** Filters xterm `onData` output, dropping protocol reports while replaying seen history. */
  filterInput(data: string): string {
    return this.suppressReports ? stripTerminalReports(data) : data
  }

  /** Routes incoming `terminal.data` according to the current attach/replay/live phase. */
  onData(data: string, ack: (chars: number) => void, writeLive: (data: string) => void): void {
    if (this.disposed) return
    if (this.phase === 'live') {
      writeLive(data)
    } else if (this.phase === 'attaching' && this.local) {
      // Sent on the local FIFO port before `attach` resolved, so it is already in `replay`.
      ack(data.length)
    } else {
      this.queued.push(data)
    }
  }

  /** Plays the initial `terminals.attach` replay buffer and resolves once xterm finishes parsing it. */
  beginAttachReplay(
    replay: string,
    suppress: boolean,
    writeReplay: (data: string, done: () => void) => void,
  ): Promise<void> {
    if (this.disposed) return Promise.resolve()
    const gen = ++this.replayGen
    this.phase = 'replaying'
    if (!replay) {
      this.suppressReports = false
      return Promise.resolve()
    }
    this.suppressReports = suppress
    return new Promise<void>((resolve) => {
      let done = false
      const finish = (): void => {
        if (done) return
        done = true
        if (this.cancelPendingReplay === finish) this.cancelPendingReplay = null
        if (this.replayGen === gen) this.suppressReports = false
        resolve()
      }
      this.cancelPendingReplay = finish
      writeReplay(replay, finish)
    })
  }

  /** Enters live mode after initial attach finishes and flushes any queued post-attach output. */
  enterLive(writeLive: (data: string) => void): void {
    if (this.disposed) return
    this.suppressReports = false
    this.phase = 'live'
    for (const data of this.queued.splice(0)) writeLive(data)
  }

  /** Handles a subsequent full-screen replay (reconnect or catch-up), always suppressing replies. */
  onStreamReplay(
    replay: string,
    resetAndWrite: (data: string, done: () => void) => void,
    writeLive: (data: string) => void,
  ): void {
    if (this.disposed) return
    const gen = ++this.replayGen
    this.cancelPendingReplay?.()
    this.phase = 'replaying'
    this.suppressReports = true
    let done = false
    const finish = (): void => {
      if (done) return
      done = true
      if (this.cancelPendingReplay === finish) this.cancelPendingReplay = null
      if (this.disposed || this.replayGen !== gen) return
      this.suppressReports = false
      this.phase = 'live'
      for (const data of this.queued.splice(0)) writeLive(data)
    }
    this.cancelPendingReplay = finish
    resetAndWrite(replay, finish)
  }

  dispose(): void {
    this.disposed = true
    this.suppressReports = false
    this.queued.length = 0
    this.cancelPendingReplay?.()
    this.cancelPendingReplay = null
  }
}

export interface TerminalInput {
  terminalId: string
  bytes: number
}

/** The typing a message to a host carries; null for any other message. */
export function terminalInput(method: unknown, params: unknown): TerminalInput | null {
  if (method !== 'terminals.input') return null
  const { id, data } = (params ?? {}) as { id?: unknown; data?: unknown }
  if (typeof id !== 'string' || typeof data !== 'string') return null
  return { terminalId: id, bytes: data.length * 2 }
}

/** The terminal a flow-control acknowledgement is for; null for any other message. */
export function terminalAck(method: string, params: unknown): string | null {
  if (method !== 'terminals.ack') return null
  const { id } = (params ?? {}) as { id?: unknown }
  return typeof id === 'string' ? id : null
}

interface Waiting<T> {
  since: number
  bytes: number
  items: T[]
}

/**
 * The typing in a queue that waits for its connection. Once any of a terminal's is too old, or too
 * much waits, all of that terminal's is dropped, and so is what is typed there until the next
 * connection: what is left of a line could be another command.
 */
export class HeldInput<T> {
  private readonly waiting = new Map<string, Waiting<T>>()
  private readonly lost = new Set<string>()
  private bytes = 0

  /** `drop` takes an item out of the queue; it never goes. */
  constructor(private readonly drop: (item: T) => void) {}

  /** Typing from `at` waits in the queue, unless it is dropped now. */
  hold(item: T, { terminalId, bytes }: TerminalInput, at: number): void {
    let waiting = this.waiting.get(terminalId)
    if (!waiting) {
      waiting = { since: at, bytes: 0, items: [] }
      this.waiting.set(terminalId, waiting)
    }
    waiting.since = Math.min(waiting.since, at)
    waiting.bytes += bytes
    waiting.items.push(item)
    this.bytes += bytes
    if (this.lost.has(terminalId) || late(waiting) || this.bytes > INPUT_HOLD_BYTES) {
      this.lose(terminalId, waiting)
    }
  }

  /** The connection is back: drops what is too old, and what is left in the queue goes. */
  release(): void {
    for (const [terminalId, waiting] of [...this.waiting]) {
      if (late(waiting)) this.lose(terminalId, waiting)
    }
    this.clear()
  }

  /** The queue was emptied. */
  clear(): void {
    this.waiting.clear()
    this.lost.clear()
    this.bytes = 0
  }

  private lose(terminalId: string, waiting: Waiting<T>): void {
    this.lost.add(terminalId)
    this.waiting.delete(terminalId)
    this.bytes -= waiting.bytes
    for (const item of waiting.items) this.drop(item)
  }
}

const late = ({ since }: { since: number }): boolean => Date.now() - since > INPUT_HOLD_MS
