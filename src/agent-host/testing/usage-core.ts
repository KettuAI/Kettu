// What tools/testing/core.mts puts in place of the readers and the usage worker, so that the tests
// written for them run against kettu-core (native/core).

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import type { AgentId } from '@shared/thread'
import { CoreProgram } from '../core/program'
import { coreUsageWorkers } from '../usage/core-worker'
import type { FileCursor, LogReader, ScanContext, SessionTotals, UsageRow } from '../usage/model'
import type { UsageWorker } from '../usage/store'

const FOLDER = process.env.KETTU_TEST_CORE ?? ''
const file = (name: string): string =>
  join(FOLDER, process.platform === 'win32' ? `${name}.exe` : name)

type StoredCursor = Omit<FileCursor, 'mtimeNs'> & { mtimeNs: string }

type Step =
  | { type: 'cursor'; message: string }
  | { type: 'commit'; rows?: UsageRow[]; cursor: StoredCursor; totals?: SessionTotals }
  | { type: 'plan'; files?: number; bytes?: number }
  | { type: 'done'; bytes?: number }
  | { type: 'log'; level: 'info' | 'warn' | 'error'; message: string }
  | { type: 'found'; found?: boolean }
  | { type: 'keys'; keys?: string[] }
  | { type: 'error'; message: string }

let child: ChildProcessWithoutNullStreams | null = null
let next: ((step: Step) => void) | null = null
let queue: Promise<unknown> = Promise.resolve()
let instances = 0

function program(): ChildProcessWithoutNullStreams {
  if (child) return child
  child = spawn(file('readtest'), [], { stdio: 'pipe' })
  child.stderr.pipe(process.stderr)
  createInterface({ input: child.stdout }).on('line', (line) => next?.(JSON.parse(line) as Step))
  child.on('close', (code) => next?.({ type: 'error', message: `readtest ended with ${code}` }))
  // The tests do not wait for it.
  child.unref()
  for (const stream of [child.stdin, child.stdout, child.stderr]) {
    ;(stream as unknown as { unref?(): void }).unref?.()
  }
  return child
}

function ask(message: object): Promise<Step> {
  return new Promise((resolve) => {
    next = resolve
    program().stdin.write(`${JSON.stringify(message)}\n`)
  })
}

function oneByOne<T>(run: () => Promise<T>): Promise<T> {
  const result = queue.then(run, run)
  queue = result.catch(() => undefined)
  return result
}

/** Answers what the program asks for until it is done with a request. */
async function follow(request: object, context: ScanContext | null): Promise<Step> {
  const alive = setInterval(() => {}, 1000)
  try {
    let step = await ask(request)
    for (;;) {
      const answer: Record<string, unknown> = {}
      try {
        switch (step.type) {
          case 'cursor': {
            const cursor = context!.cursor(step.message)
            answer.cursor = cursor && { ...cursor, mtimeNs: String(cursor.mtimeNs) }
            break
          }
          case 'commit':
            context!.commit(
              step.rows ?? [],
              { ...step.cursor, mtimeNs: BigInt(step.cursor.mtimeNs) },
              step.totals,
            )
            break
          case 'plan':
            context!.plan(step.files ?? 0, step.bytes ?? 0)
            break
          case 'done':
            context!.done(step.bytes ?? 0)
            break
          case 'log':
            context!.log(step.level, step.message)
            break
          default:
            return step
        }
      } catch (error) {
        answer.error = (error as Error).message
      }
      answer.cancel = context?.signal.aborted === true
      step = await ask(answer)
    }
  } finally {
    clearInterval(alive)
  }
}

const viaProgram = new WeakSet<LogReader>()

/** A reader that keeps its interface and has the program do its work. */
export function viaCore(own: LogReader, base: AgentId = own.agentId): LogReader {
  const { agentId } = own
  const instance = instances++
  const reader: LogReader = {
    agentId,
    locations: (...args) => own.locations(...args),
    scan: (context) =>
      oneByOne(async () => {
        context.signal.throwIfAborted()
        // The program follows the system it runs on, so a test of another one's rules is not for it.
        if (context.platform !== process.platform) return own.scan(context)
        const step = await follow(
          {
            reader: base,
            agent: agentId,
            instance,
            env: context.env,
            home: context.home,
            extraPaths: context.extraPaths ?? [],
            excludePaths: context.excludePaths ?? [],
            peerPaths: context.peerPaths ?? [],
          },
          context,
        )
        if (step.type === 'error') {
          context.signal.throwIfAborted()
          throw new Error(step.message)
        }
        return step.type === 'found' && step.found === true
      }),
    ...(own.forAgent ? { forAgent: (id) => viaCore(own.forAgent!(id), base) } : {}),
    ...(own.rowKeys
      ? {
          rowKeys: (log) =>
            oneByOne(async () => {
              const step = await follow(
                { reader: base, agent: agentId, instance, rowKeys: log },
                null,
              )
              if (step.type === 'error') throw new Error(step.message)
              return step.type === 'keys' ? (step.keys ?? []) : []
            }),
        }
      : {}),
  }
  viaProgram.add(reader)
  return reader
}

/** The usage service of the program; null for readers of a test's own, which it does not know. */
export function coreInUsageWorker(
  database: string,
  readers: readonly LogReader[],
): UsageWorker | null {
  if (readers.some((reader) => !viaProgram.has(reader))) return null
  const fail = (): never => {
    throw new Error('kettu-core did not start')
  }
  const log = (level: string, message: string): void => {
    if (level !== 'info') console.warn(message)
  }
  const names = readers.map((reader) => reader.agentId)
  return coreUsageWorkers(new CoreProgram(file('kettu-core'), log), fail, { readers: names })(
    database,
  )
}
