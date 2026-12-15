// Client for the lazy Antigravity SQLite worker thread so synchronous SQLite opens and protobuf
// decodes stay off the agent host event loop.

import { existsSync } from 'node:fs'
import { Worker } from 'node:worker_threads'

export type AgyWorkerRequestBody =
  | { op: 'maxGenIdx'; dbFile: string }
  | { op: 'contextSnapshot'; dbFile: string; now: number; minGenIdx: number | null }
  | { op: 'stepSupplement'; dbFile: string; stepIndex: number; statSig: string | null }

export type AgyWorkerRequest = AgyWorkerRequestBody & { id: number }

export type AgyWorkerReply =
  { id: number; ok: true; value: unknown } | { id: number; ok: false; message: string }

interface PendingCall {
  resolve: (value: unknown) => void
  reject: (error: Error) => void
}

const MAX_RESTARTS = 3
const RESTART_WINDOW_MS = 60_000

let workerPath: string | null = null
let worker: Worker | null = null
let stopping = false
let disabled = false
let nextId = 1
let crashes: number[] = []
const pending = new Map<number, PendingCall>()

function failAllPending(message: string): void {
  const error = new Error(message)
  for (const call of pending.values()) call.reject(error)
  pending.clear()
}

function ensureWorker(): Worker | null {
  if (disabled || !workerPath) return null
  if (worker) return worker
  if (!existsSync(workerPath)) {
    disabled = true
    return null
  }
  let created: Worker
  try {
    created = new Worker(workerPath)
  } catch {
    disabled = true
    return null
  }
  created.unref()
  created.on('message', (reply: AgyWorkerReply) => {
    const call = pending.get(reply.id)
    if (!call) return
    pending.delete(reply.id)
    if (reply.ok) call.resolve(reply.value)
    else call.reject(new Error(reply.message))
  })
  created.on('error', () => {
    // Exit handler cleans up pending calls and tracks restarts.
  })
  created.on('exit', () => {
    if (worker === created) worker = null
    failAllPending('Antigravity SQLite worker exited')
    if (stopping) return
    const now = Date.now()
    crashes = [...crashes.filter((at) => now - at < RESTART_WINDOW_MS), now]
    if (crashes.length >= MAX_RESTARTS) disabled = true
  })
  worker = created
  return created
}

/** Configures the bundled agy worker script path from `host:init`. */
export function configureAgyWorker(path: string | null): void {
  if (workerPath === path) return
  workerPath = path && path.length > 0 ? path : null
  disabled = false
  crashes = []
}

/** Stops the lazy worker thread during agent host shutdown. */
export async function stopAgyWorker(): Promise<void> {
  const active = worker
  worker = null
  if (!active) return
  stopping = true
  failAllPending('Antigravity SQLite worker stopped')
  try {
    await active.terminate()
  } finally {
    stopping = false
  }
}

/**
 * Sends a SQLite read + decode request to the lazy worker thread when configured.
 * Returns `{ handled: false }` when no worker is configured or available so callers fall back.
 */
export async function runAgyWorkerRequest<T>(
  body: AgyWorkerRequestBody,
): Promise<{ handled: true; value: T } | { handled: false }> {
  const active = ensureWorker()
  if (!active) return { handled: false }
  const id = nextId++
  const value = await new Promise<T>((resolve, reject) => {
    pending.set(id, { resolve: resolve as (v: unknown) => void, reject })
    try {
      active.postMessage({ ...body, id } satisfies AgyWorkerRequest)
    } catch (error) {
      pending.delete(id)
      reject(error instanceof Error ? error : new Error(String(error)))
    }
  })
  return { handled: true, value }
}
