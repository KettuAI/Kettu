import type { PermissionRequest } from '../connection'
import type { ThreadStatus } from './protocol'

/** The threads Codex says it is working on, whose requests really wait for an answer. */
export class ActiveThreads {
  private readonly active = new Set<string>()

  note(threadId: string, status: ThreadStatus | undefined): void {
    if (status?.type === 'active') this.active.add(threadId)
    else this.active.delete(threadId)
  }

  state(threadId: string): 'active' | 'inactive' {
    return this.active.has(threadId) ? 'active' : 'inactive'
  }

  /** The request, marked when the work that asks it runs. */
  mark(threadId: string, turn: object | null, request: PermissionRequest): PermissionRequest {
    return turn || this.active.has(threadId) ? { ...request, running: true } : request
  }
}
