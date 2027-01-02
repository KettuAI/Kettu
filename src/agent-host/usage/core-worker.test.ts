import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { coreProgram } from '../testing/core-program'
import { answeringCore, coreHello, coreScript } from '../testing/core-script'
import { tempFolder } from '../testing/temp'
import { CoreProgram } from '../core/program'
import { coreUsageWorkers } from './core-worker'
import type { UsageReply, UsageRequest } from './protocol'
import { UsageStore, type UsageWorker } from './store'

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

// Windows runs no scripts by their first line.
describe.skipIf(process.platform === 'win32')('usage worker in a program of its own', () => {
  it('hands its requests to the host when the program cannot start or is of another version', async () => {
    for (const file of [
      '/nowhere/kettu-core',
      await coreScript('process.exit(3)'),
      await coreScript(coreHello(99)),
    ]) {
      const own = ownWorker()
      const log = vi.fn()
      const worker = coreUsageWorkers(new CoreProgram(file, log), own.create)('/usage.db')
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
    const file = await answeringCore(`
      const { op, id, file } = message
      if (op === 'stats') process.exit(5)
      say({ service: 'usage', type: 'result', id: id ?? 0, value: file ?? op })`)
    const own = ownWorker()
    const create = coreUsageWorkers(new CoreProgram(file, vi.fn()), own.create)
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
    const file = await answeringCore('')
    const worker = coreUsageWorkers(new CoreProgram(file, vi.fn()), ownWorker().create)('/usage.db')
    const heard = listen(worker)
    await worker.terminate()
    expect(heard.exits).toEqual([null])
  })
})

describe.runIf(process.env.KETTU_TEST_CORE)('the program with its other services', () => {
  it('closes the unused database and opens it again while they go on', async () => {
    const log = vi.fn()
    const program = coreProgram(log)!
    const failed = vi.fn()
    const files = program.open('files', {}, { message: () => {}, failed })!
    const own = ownWorker()
    const store = new UsageStore({
      file: join(await tempFolder('kettu-usage-'), 'usage.db'),
      createWorker: coreUsageWorkers(program, own.create),
      log,
      onChanged: () => {},
      onProgress: () => {},
      onStatus: () => {},
      idleTimeoutMs: 50,
    })
    expect(await store.ready).toBe('created')
    for (let time = 0; time < 3; time++) {
      expect(await store.projects()).toEqual([])
      await new Promise((resolve) => setTimeout(resolve, 200))
    }
    const began = performance.now()
    await store.close()
    expect(performance.now() - began).toBeLessThan(1_000)
    await files.close()
    expect([own.asked, failed.mock.calls, log.mock.calls]).toEqual([[], [], []])
  })
})
