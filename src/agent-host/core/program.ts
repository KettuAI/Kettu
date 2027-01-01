// `kettu-core` (native/core), the program that does parts of the host's work that need no
// JavaScript: usage, the lists of a project's files and the search index. It runs while one of its services is open and
// takes one JSON object per line on its standard streams. When it does not start or stops on its own,
// the host does all of that work itself until it starts again.

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import type { LogFn } from '../storage'

/** Raised with `protocol` in native/core/main.go. */
const PROTOCOL = 1
const HELLO_TIMEOUT_MS = 10_000
/** How long the program may take to end by itself once its input is closed. */
const END_TIMEOUT_MS = 2_000
/** How long one service may take to end while others go on. */
const CLOSE_TIMEOUT_MS = 10_000
/** How much of what it writes about a failure is kept. */
const MOST_STDERR = 2_000

export interface CoreMessage {
  service: string
  type: string
}

export interface CoreListener {
  message(message: CoreMessage): void
  /** The program failed, before it took the first message or after; nothing more comes from it. */
  failed(reason: string, begun: boolean): void
}

export interface CoreService {
  send(message: object): void
  /** Ends the service, and the program with its last one. Its listener is not called any more. */
  close(): Promise<void>
}

/**
 * The zone this process reads times in: its name or, where TZ names none, such as `CST-8`, its
 * offset. Every system reads such a TZ in its own way, so the program is told instead.
 */
function zone(): string {
  const name: string | undefined = Intl.DateTimeFormat().resolvedOptions().timeZone
  if (name && /^[a-z]/i.test(name) && name !== 'Etc/Unknown') return name
  const minutes = -new Date().getTimezoneOffset()
  const two = (value: number): string => String(Math.trunc(Math.abs(value))).padStart(2, '0')
  return `${minutes < 0 ? '-' : '+'}${two(minutes / 60)}:${two(minutes % 60)}`
}

/** The program needs nothing of the environment but its home, its temporary folder and the time. */
export function coreEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { TZ: zone() }
  for (const name of ['HOME', 'USERPROFILE', 'TMPDIR', 'TEMP', 'TMP', 'SYSTEMROOT', 'LANG']) {
    if (process.env[name] !== undefined) env[name] = process.env[name]
  }
  return env
}

/** Calls `line` with each whole line of a stream, however it is cut into chunks. */
function eachLine(stream: NodeJS.ReadableStream, line: (text: string) => void): void {
  let parts: string[] = []
  stream.setEncoding('utf8')
  stream.on('data', (chunk: string) => {
    let from = 0
    for (;;) {
      const end = chunk.indexOf('\n', from)
      if (end < 0) break
      parts.push(chunk.slice(from, end))
      line(parts.join(''))
      parts = []
      from = end + 1
    }
    if (from < chunk.length) parts.push(chunk.slice(from))
  })
}

/** The program while it runs once. */
class Run {
  readonly services = new Map<string, CoreListener>()
  /** Settles when the program has ended. */
  readonly ended: Promise<void>
  /** Messages wait here until the program has said that it is there. */
  private waiting: string[] | null = []
  private readonly closing = new Map<string, () => void>()
  private child: ChildProcessWithoutNullStreams | null = null
  private stderr = ''
  private over = false
  private ending = false
  private resolveEnded: () => void = () => {}
  private readonly hello: NodeJS.Timeout

  constructor(
    file: string,
    private readonly failed: (reason: string) => void,
    private readonly log: LogFn,
  ) {
    this.ended = new Promise((resolve) => {
      this.resolveEnded = resolve
    })
    this.hello = setTimeout(
      () => this.kill(`it did not start within ${HELLO_TIMEOUT_MS / 1000} s`),
      HELLO_TIMEOUT_MS,
    )
    try {
      const child = spawn(file, [], { stdio: 'pipe', env: coreEnv(), windowsHide: true })
      this.child = child
      child.on('error', (error) => this.stopped(error.message))
      child.on('close', (code, signal) => this.stopped(`it ended with ${signal ?? `code ${code}`}`))
      // A write to a program that has ended fails here; its end says why.
      child.stdin.on('error', () => {})
      child.stderr.setEncoding('utf8')
      child.stderr.on('data', (text: string) => {
        if (this.stderr.length < MOST_STDERR) this.stderr += text
      })
      eachLine(child.stdout, (line) => {
        try {
          this.receive(JSON.parse(line) as CoreMessage)
        } catch (error) {
          log('warn', `A message of the background program failed: ${(error as Error).message}`)
        }
      })
    } catch (error) {
      // After the caller has what it opened.
      setImmediate(() => this.stopped((error as Error).message))
    }
  }

  send(message: object): void {
    const line = `${JSON.stringify(message)}\n`
    if (this.waiting) this.waiting.push(line)
    else if (this.child?.stdin.writable) this.child.stdin.write(line)
  }

  /** Ends one service while others go on. */
  async close(service: string): Promise<void> {
    const closed = new Promise<void>((resolve) => this.closing.set(service, resolve))
    // Not `close`, which is a request the usage service takes itself.
    this.send({ service, op: 'end' })
    const timer = setTimeout(
      () => this.kill(`its ${service} service did not end`),
      CLOSE_TIMEOUT_MS,
    )
    await Promise.race([closed, this.ended])
    clearTimeout(timer)
    this.closing.delete(service)
  }

  /** Whether the service of a name is on its way to its end. */
  isClosing(service: string): boolean {
    return this.closing.has(service)
  }

  async end(): Promise<void> {
    this.ending = true
    this.child?.stdin.end()
    const timer = setTimeout(() => this.child?.kill('SIGKILL'), END_TIMEOUT_MS)
    await this.ended
    clearTimeout(timer)
  }

  private receive(message: CoreMessage): void {
    if (this.over) return
    if (message.service !== 'core') {
      if (message.type === 'ended') this.closing.get(message.service)?.()
      else this.services.get(message.service)?.message(message)
      return
    }
    if (message.type !== 'hello' || !this.waiting) return
    const { protocol } = message as CoreMessage & { protocol: number }
    if (protocol !== PROTOCOL) {
      this.kill(`it speaks version ${protocol} instead of ${PROTOCOL}`)
      return
    }
    clearTimeout(this.hello)
    const lines = this.waiting
    this.waiting = null
    if (this.child?.stdin.writable) this.child.stdin.write(lines.join(''))
  }

  private kill(reason: string): void {
    this.child?.kill('SIGKILL')
    this.stopped(reason)
  }

  private stopped(reason: string): void {
    if (this.over) return
    this.over = true
    clearTimeout(this.hello)
    this.resolveEnded()
    if (this.ending) return
    const detail = this.stderr.trim()
    const message = detail ? `${reason}: ${detail}` : reason
    this.log('warn', `The background program failed, so the host does its work: ${message}`)
    this.failed(message)
    const begun = this.waiting === null
    for (const listener of [...this.services.values()]) listener.failed(message, begun)
  }
}

export class CoreProgram {
  private run: Run | null = null
  private usable = true

  constructor(
    private readonly file: string,
    private readonly log: LogFn,
  ) {}

  /**
   * Opens a service with its `options`. Null when the program has failed since the host started, or
   * while the service of that name still ends.
   */
  open(service: string, options: object, listener: CoreListener): CoreService | null {
    if (!this.usable) return null
    const run = (this.run ??= this.start())
    if (run.services.has(service) || run.isClosing(service)) return null
    run.services.set(service, listener)
    run.send({ service, op: 'open', ...options })
    let closed: Promise<void> | null = null
    return {
      send: (message) => run.send({ service, ...message }),
      close: () => (closed ??= this.close(run, service)),
    }
  }

  private start(): Run {
    return new Run(
      this.file,
      () => {
        this.usable = false
        this.run = null
      },
      this.log,
    )
  }

  private close(run: Run, service: string): Promise<void> {
    run.services.delete(service)
    if (this.run !== run) return run.ended
    if (run.services.size > 0) return run.close(service)
    this.run = null
    return run.end()
  }
}
