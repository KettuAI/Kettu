// The usage worker as a program of its own, `kettu-core` (native/core), in place of the thread in
// worker.ts: it takes the same requests, one JSON object per line on its standard streams. When it
// does not start or stops on its own, the thread takes over until the host starts again, so usage
// goes on either way. Only one of the two has the database open at a time.

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import type { LogFn } from '../storage'
import type { UsageReply, UsageRequest } from './protocol'
import type { UsageWorker, UsageWorkerFactory } from './store'

/** Raised with `protocol` in native/core/main.go. */
const PROTOCOL = 1
const HELLO_TIMEOUT_MS = 10_000
/** How long the program may take to end by itself once its input is closed. */
const END_TIMEOUT_MS = 2_000
/** How much of what it writes about a failure is kept. */
const MOST_STDERR = 2_000

type CoreMessage =
  | { service: 'core'; type: 'hello'; protocol: number; version: string }
  | ({ service: 'usage' } & UsageReply)

export interface CoreWorkerOptions {
  /** The harnesses whose logs it reads; all it knows when left out. For tests. */
  readers?: readonly string[]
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

/** Makes usage workers that run `program`, and those of `otherwise` once it has failed. */
export function coreUsageWorkers(
  program: string,
  otherwise: UsageWorkerFactory,
  log: LogFn,
  options: CoreWorkerOptions = {},
): UsageWorkerFactory {
  let usable = true
  return (file) => {
    if (!usable) return otherwise(file)
    let instead: UsageWorker | null = null
    let onMessage: ((reply: UsageReply) => void) | null = null
    let onExit: ((error: Error | null) => void) | null = null
    // Requests wait here until the program has said that it is there.
    let waiting: UsageRequest[] | null = []
    let ending = false
    let ended = false
    let stderr = ''
    let child: ChildProcessWithoutNullStreams | null = null
    let resolveEnded: () => void = () => {}
    const whenEnded = new Promise<void>((resolve) => {
      resolveEnded = resolve
    })

    const send = (message: object): void => {
      if (child && child.stdin.writable) child.stdin.write(`${JSON.stringify(message)}\n`)
    }
    const stopped = (reason: string): void => {
      if (ended) return
      ended = true
      clearTimeout(hello)
      resolveEnded()
      if (ending) {
        onExit?.(null)
        return
      }
      usable = false
      const detail = stderr.trim()
      const message = detail ? `${reason}: ${detail}` : reason
      log('warn', `Usage: the program that reads usage failed, so the host does: ${message}`)
      if (!waiting) {
        // What it was asked is lost with it; the store starts a worker again.
        onExit?.(new Error(message))
        return
      }
      const requests = waiting
      waiting = null
      instead = otherwise(file)
      if (onMessage) instead.onMessage(onMessage)
      if (onExit) instead.onExit(onExit)
      for (const request of requests) instead.postMessage(request)
    }
    const hello = setTimeout(() => {
      child?.kill('SIGKILL')
      stopped(`it did not start within ${HELLO_TIMEOUT_MS / 1000} s`)
    }, HELLO_TIMEOUT_MS)

    const receive = (line: string): void => {
      if (ended) return
      const message = JSON.parse(line) as CoreMessage
      if (message.service === 'usage') {
        onMessage?.(message)
        return
      }
      if (message.type !== 'hello' || !waiting) return
      if (message.protocol !== PROTOCOL) {
        child?.kill('SIGKILL')
        stopped(`it speaks version ${message.protocol} instead of ${PROTOCOL}`)
        return
      }
      clearTimeout(hello)
      const requests = waiting
      waiting = null
      const { readers } = options
      send({ service: 'usage', op: 'open', file, ...(readers ? { readers } : {}) })
      for (const request of requests) send({ service: 'usage', ...request })
    }

    try {
      child = spawn(program, [], { stdio: 'pipe', env: coreEnv(), windowsHide: true })
      child.on('error', (error) => stopped(error.message))
      child.on('close', (code, signal) => stopped(`it ended with ${signal ?? `code ${code}`}`))
      // A write to a program that has ended fails here; its end says why.
      child.stdin.on('error', () => {})
      child.stderr.setEncoding('utf8')
      child.stderr.on('data', (text: string) => {
        if (stderr.length < MOST_STDERR) stderr += text
      })
      eachLine(child.stdout, (line) => {
        try {
          receive(line)
        } catch (error) {
          log('warn', `Usage: a message could not be read: ${(error as Error).message}`)
        }
      })
    } catch (error) {
      // After the caller has attached its listeners.
      setImmediate(() => stopped((error as Error).message))
    }

    return {
      postMessage: (request) => {
        if (instead) instead.postMessage(request)
        else if (waiting) waiting.push(request)
        else send({ service: 'usage', ...request })
      },
      onMessage: (listener) => {
        onMessage = listener
        instead?.onMessage(listener)
      },
      onExit: (listener) => {
        onExit = listener
        instead?.onExit(listener)
      },
      terminate: async () => {
        if (instead) return instead.terminate()
        ending = true
        child?.stdin.end()
        const timer = setTimeout(() => child?.kill('SIGKILL'), END_TIMEOUT_MS)
        await whenEnded
        clearTimeout(timer)
      },
    }
  }
}
