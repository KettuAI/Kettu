// Tracks ack-style MainToHost -> HostToMain (`{ ok, error? }`) requests with timeouts and clean
// host-exit cancellation so main and daemon share one implementation.

import type { AgentId } from '@shared/thread'

export interface AckResult {
  ok: boolean
  error?: string
}

export class HostAckRequests {
  private readonly pending = new Map<number, (result: AckResult) => void>()
  private nextId = 1

  send(options: {
    ready: boolean
    timeoutMs: number
    timeoutError: string
    unavailableError: string
    fallbackError: string
    post: (requestId: number) => boolean
  }): Promise<void> {
    if (!options.ready) return Promise.reject(new Error(options.unavailableError))
    const requestId = this.nextId++
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId)
        reject(new Error(options.timeoutError))
      }, options.timeoutMs)
      this.pending.set(requestId, (result) => {
        clearTimeout(timer)
        if (result.ok) resolve()
        else reject(new Error(result.error ?? options.fallbackError))
      })
      if (!options.post(requestId)) {
        this.pending.get(requestId)?.({ ok: false, error: options.unavailableError })
        this.pending.delete(requestId)
      }
    })
  }

  sendRebuildSearch(
    ready: boolean,
    timeoutMs: number,
    post: (requestId: number) => boolean,
  ): Promise<void> {
    return this.send({
      ready,
      timeoutMs,
      timeoutError: `Search index rebuild timed out after ${timeoutMs} ms`,
      unavailableError: 'Agent host is not ready',
      fallbackError: 'Failed to rebuild search index',
      post,
    })
  }

  sendPrepareAgentRemove(
    ready: boolean,
    agentId: AgentId,
    options: { release?: boolean; timeoutMs?: number } | undefined,
    post: (requestId: number, release: boolean) => boolean,
  ): Promise<void> {
    if (!ready) return Promise.resolve()
    const timeoutMs = options?.timeoutMs ?? 15_000
    const release = options?.release === true
    return this.send({
      ready: true,
      timeoutMs,
      timeoutError: `Timed out stopping ${agentId} before removal (${timeoutMs} ms)`,
      unavailableError: 'Agent host is not ready',
      fallbackError: `Failed to stop ${agentId} before removal`,
      post: (requestId) => post(requestId, release),
    })
  }

  answer(requestId: number, ok: boolean, error?: string): void {
    const resolve = this.pending.get(requestId)
    if (!resolve) return
    this.pending.delete(requestId)
    resolve({ ok, ...(error ? { error } : {}) })
  }

  failAll(error: string): void {
    for (const resolve of [...this.pending.values()]) resolve({ ok: false, error })
    this.pending.clear()
  }
}
