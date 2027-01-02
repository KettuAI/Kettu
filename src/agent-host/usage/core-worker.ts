// The usage worker in `kettu-core` (native/core), in place of the thread in worker.ts: it takes the
// same requests. When the program fails, the thread takes over until the host starts again, so usage
// goes on either way. Only one of the two has the database open at a time.

import type { CoreProgram, CoreService } from '../core/program'
import type { UsageReply, UsageRequest } from './protocol'
import type { UsageWorker, UsageWorkerFactory } from './store'

export interface CoreWorkerOptions {
  /** The harnesses whose logs it reads; all it knows when left out. For tests. */
  readers?: readonly string[]
}

/** Makes usage workers of the program, and those of `otherwise` once it has failed. */
export function coreUsageWorkers(
  program: CoreProgram,
  otherwise: UsageWorkerFactory,
  options: CoreWorkerOptions = {},
): UsageWorkerFactory {
  return (file) => {
    let instead: UsageWorker | null = null
    let onMessage: ((reply: UsageReply) => void) | null = null
    let onExit: ((error: Error | null) => void) | null = null
    const requests: UsageRequest[] = []
    let answered = false
    const service: CoreService | null = program.open(
      'usage',
      { file, ...options },
      {
        message: (message) => {
          answered = true
          requests.length = 0
          onMessage?.(message as unknown as UsageReply)
        },
        failed: (reason, begun) => {
          if (begun) {
            // What it was asked is lost with it; the store starts a worker again.
            onExit?.(new Error(reason))
            return
          }
          instead = otherwise(file)
          if (onMessage) instead.onMessage(onMessage)
          if (onExit) instead.onExit(onExit)
          for (const request of requests) instead.postMessage(request)
        },
      },
    )
    if (!service) return otherwise(file)
    return {
      postMessage: (request) => {
        if (instead) {
          instead.postMessage(request)
          return
        }
        if (!answered) requests.push(request)
        service.send(request)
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
        await service.close()
        onExit?.(null)
      },
    }
  }
}
