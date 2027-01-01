import { chmodSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { tempFolder } from '../testing/temp'
import { coreEnv, coreUsageWorkers } from './core-worker'
import type { UsageReply, UsageRequest } from './protocol'
import type { UsageWorker } from './store'

/** A program that is a script of a few lines, in place of kettu-core. */
async function program(lines: string): Promise<string> {
  const file = path.join(await tempFolder('kettu-core-'), 'core')
  writeFileSync(file, `#!${process.execPath}\n${lines}\n`)
  chmodSync(file, 0o755)
  return file
}

/** The host's own worker, which answers every request with its operation. */
function ownWorker(): { create: (file: string) => UsageWorker; asked: UsageRequest[] } {
  const asked: UsageRequest[] = []
  return {
    asked,
    create: () => {
      let listener: (reply: UsageReply) => void = () => {}
      return {
        postMessage: (request) => {
          asked.push(request)
          setImmediate(() => listener({ type: 'result', id: request.id, value: request.op }))
        },
        onMessage: (next) => {
          listener = next
        },
        onExit: () => {},
        terminate: async () => undefined,
      }
    },
  }
}

function listen(worker: UsageWorker): { replies: UsageReply[]; exits: (Error | null)[] } {
  const heard = { replies: [] as UsageReply[], exits: [] as (Error | null)[] }
  worker.onMessage((reply) => heard.replies.push(reply))
  worker.onExit((error) => heard.exits.push(error))
  return heard
}

const hello = (protocol: number): string =>
  `console.log(JSON.stringify({ service: 'core', type: 'hello', protocol: ${protocol}, version: 'x' }))`

// Windows runs no scripts by their first line.
describe.skipIf(process.platform === 'win32')('usage worker in a program of its own', () => {
  it('hands its requests to the host when the program cannot start or is of another version', async () => {
    for (const file of [
      '/nowhere/kettu-core',
      await program('process.exit(3)'),
      await program(hello(99)),
    ]) {
      const own = ownWorker()
      const log = vi.fn()
      const worker = coreUsageWorkers(file, own.create, log)('/usage.db')
      const heard = listen(worker)
      worker.postMessage({ id: 1, op: 'stats' })
      await expect.poll(() => heard.replies).toEqual([{ type: 'result', id: 1, value: 'stats' }])
      worker.postMessage({ id: 2, op: 'projects' })
      await expect.poll(() => own.asked.map((request) => request.op)).toEqual(['stats', 'projects'])
      expect(heard.exits).toEqual([])
      expect(log).toHaveBeenCalledOnce()
    }
  })

  it('opens the database before the first request, and leaves the next worker to the host after a crash', async () => {
    const file = await program(`${hello(1)}
      require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
        const { op, id, file } = JSON.parse(line)
        if (op === 'stats') process.exit(5)
        console.log(JSON.stringify({ service: 'usage', type: 'result', id: id ?? 0, value: file ?? op }))
      })`)
    const own = ownWorker()
    const create = coreUsageWorkers(file, own.create, vi.fn())
    const first = create('/usage.db')
    const heard = listen(first)
    first.postMessage({ id: 1, op: 'projects' })
    await expect
      .poll(() => heard.replies.map((reply) => 'value' in reply && reply.value))
      .toEqual(['/usage.db', 'projects'])
    first.postMessage({ id: 2, op: 'stats' })
    await expect
      .poll(() => heard.exits.map((error) => error?.message))
      .toEqual(['it ended with code 5'])
    expect(own.asked).toEqual([])
    create('/usage.db').postMessage({ id: 3, op: 'stats' })
    expect(own.asked).toEqual([{ id: 3, op: 'stats' }])
  })

  it('ends the program by closing its input, and is told of no failure', async () => {
    const file = await program(
      `${hello(1)}\nprocess.stdin.resume().on('end', () => process.exit(0))`,
    )
    const worker = coreUsageWorkers(file, ownWorker().create, vi.fn())('/usage.db')
    const heard = listen(worker)
    await worker.terminate()
    expect(heard.exits).toEqual([null])
  })
})

describe('the environment of the program', () => {
  afterEach(() => vi.restoreAllMocks())

  it('names the zone times are read in, or gives its offset when it has no name', () => {
    const named = vi.spyOn(Intl.DateTimeFormat.prototype, 'resolvedOptions')
    const as = (timeZone: string | undefined): void => {
      named.mockReturnValue({ timeZone } as Intl.ResolvedDateTimeFormatOptions)
    }
    as('America/New_York')
    expect(coreEnv()['TZ']).toBe('America/New_York')
    const behind = vi.spyOn(Date.prototype, 'getTimezoneOffset')
    for (const [name, minutes, offset] of [
      [undefined, -480, '+08:00'],
      ['+08:00', 480, '-08:00'],
      ['Etc/Unknown', 0, '+00:00'],
      [undefined, 210, '-03:30'],
    ] as const) {
      as(name)
      behind.mockReturnValue(minutes)
      expect(coreEnv()['TZ']).toBe(offset)
    }
  })
})
