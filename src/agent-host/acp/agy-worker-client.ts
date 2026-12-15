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

export type AgyWorkerResult<T = unknown> = { handled: true; value: T } | { handled: false }

interface PendingCall {
  worker: Worker
  resolve: (result: AgyWorkerResult) => void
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

function fallbackPendingFor(target: Worker): void {
  for (const [id, call] of pending) {
    if (call.worker !== target) continue
    pending.delete(id)
    call.resolve({ handled: false })
  }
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
    if (reply.ok) call.resolve({ handled: true, value: reply.value })
    else call.reject(new Error(reply.message))
  })
  created.on('error', () => {
    if (worker === created) worker = null
    fallbackPendingFor(created)
  })
  created.on('exit', () => {
    if (worker === created) worker = null
    fallbackPendingFor(created)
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
  fallbackPendingFor(active)
  try {
    await active.terminate()
  } finally {
    stopping = false
  }
}

/**
 * Sends a SQLite read + decode request to the lazy worker thread when configured.
 * Returns `{ handled: false }` when no worker is configured or available, or when the worker
 * crashes or fails transport, so callers fall back in-process immediately.
 */
export async function runAgyWorkerRequest<T>(
  body: AgyWorkerRequestBody,
): Promise<AgyWorkerResult<T>> {
  const active = ensureWorker()
  if (!active) return { handled: false }
  const id = nextId++
  return await new Promise<AgyWorkerResult<T>>((resolve, reject) => {
    pending.set(id, {
      worker: active,
      resolve: resolve as (result: AgyWorkerResult) => void,
      reject,
    })
    try {
      active.postMessage({ ...body, id } satisfies AgyWorkerRequest)
    } catch {
      pending.delete(id)
      resolve({ handled: false })
    }
  })
}
