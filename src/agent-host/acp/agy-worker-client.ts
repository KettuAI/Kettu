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
const DEFAULT_IDLE_MS = 120_000

let workerPath: string | null = null
let worker: Worker | null = null
// A replacement can be serving requests before the previous worker emits exit.
const stopping = new WeakSet<Worker>()
let idleTimeoutMs = DEFAULT_IDLE_MS
let idleTimer: NodeJS.Timeout | null = null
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

function clearIdleTimer(): void {
  if (idleTimer) clearTimeout(idleTimer)
  idleTimer = null
}

function scheduleIdle(target: Worker): void {
  if (worker !== target || pending.size > 0 || idleTimeoutMs <= 0) return
  clearIdleTimer()
  idleTimer = setTimeout(() => {
    if (worker === target && pending.size === 0) void stopAgyWorker()
  }, idleTimeoutMs)
  idleTimer.unref()
}

function detachWorker(target: Worker): void {
  if (worker === target) {
    clearIdleTimer()
    worker = null
  }
  fallbackPendingFor(target)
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
    scheduleIdle(created)
    if (reply.ok) call.resolve({ handled: true, value: reply.value })
    else call.reject(new Error(reply.message))
  })
  created.on('error', () => detachWorker(created))
  created.on('exit', () => {
    detachWorker(created)
    if (stopping.has(created)) return
    const now = Date.now()
    crashes = [...crashes.filter((at) => now - at < RESTART_WINDOW_MS), now]
    if (crashes.length >= MAX_RESTARTS) disabled = true
  })
  worker = created
  return created
}

/** Configures the bundled agy worker script path from `host:init`. */
export function configureAgyWorker(path: string | null, idleMs = DEFAULT_IDLE_MS): void {
  if (idleTimeoutMs !== idleMs) {
    idleTimeoutMs = idleMs
    clearIdleTimer()
    if (worker) scheduleIdle(worker)
  }
  if (workerPath === path) return
  workerPath = path && path.length > 0 ? path : null
  disabled = false
  crashes = []
}

/** Retires this worker on idle or host shutdown, without charging the crash budget. */
export async function stopAgyWorker(): Promise<void> {
  const active = worker
  if (!active) return
  stopping.add(active)
  detachWorker(active)
  await active.terminate()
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
  clearIdleTimer()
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
      scheduleIdle(active)
      resolve({ handled: false })
    }
  })
}
