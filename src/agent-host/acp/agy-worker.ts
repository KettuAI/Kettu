// Entry of the Antigravity SQLite worker, a worker_threads thread of the agent host that runs
// synchronous SQLite reads and protobuf decoding off the main event loop.

import { parentPort } from 'node:worker_threads'
import {
  readAgyContextSnapshotFromDb,
  readAgyDbStepSupplementFromDb,
  readAgyMaxGenIdxFromDb,
} from './agy-sqlite-queries'
import type { AgyWorkerReply, AgyWorkerRequest } from './agy-worker-client'

const port = parentPort!

async function handle(request: AgyWorkerRequest): Promise<void> {
  try {
    let value: unknown
    switch (request.op) {
      case 'maxGenIdx':
        value = await readAgyMaxGenIdxFromDb(request.dbFile)
        break
      case 'contextSnapshot':
        value = await readAgyContextSnapshotFromDb(request.dbFile, request.now, request.minGenIdx)
        break
      case 'stepSupplement':
        value = await readAgyDbStepSupplementFromDb(
          request.dbFile,
          request.stepIndex,
          request.statSig,
        )
        break
    }
    port.postMessage({ id: request.id, ok: true, value } satisfies AgyWorkerReply)
  } catch (error) {
    port.postMessage({
      id: request.id,
      ok: false,
      message: error instanceof Error ? error.message : String(error),
    } satisfies AgyWorkerReply)
  }
}

port.on('message', (request: AgyWorkerRequest) => {
  void handle(request)
})
