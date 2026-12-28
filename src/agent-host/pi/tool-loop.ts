// Tracks Pi tool_execution_start/end pairs and applies the tool-call loop guardrail.

import type { ThreadEntry } from '@shared/thread'
import { stableToolFingerprint, ToolCallLoopGuard, toolLoopAbortNotice } from '../tool-loop-guard'
import type { PiToolResult } from './protocol'

export interface PiToolLoopActions {
  canSteer: boolean
  steer(message: string): Promise<unknown>
  abort(notice: ThreadEntry): Promise<unknown>
  nextNoticeId(): string
  log(level: 'info' | 'warn' | 'error', message: string): void
}

interface SessionLoopState {
  guard: ToolCallLoopGuard
  pendingArgs: Map<string, unknown>
}

/** Per-session controller applying the tool-call loop guardrail to live Pi turns. */
export class PiToolLoopController {
  private readonly sessions = new Map<string, SessionLoopState>()

  private stateOf(sessionId: string): SessionLoopState {
    let state = this.sessions.get(sessionId)
    if (!state) {
      state = { guard: new ToolCallLoopGuard(), pendingArgs: new Map() }
      this.sessions.set(sessionId, state)
    }
    return state
  }

  reset(sessionId: string): void {
    const state = this.sessions.get(sessionId)
    if (!state) return
    state.guard.reset()
    state.pendingArgs.clear()
  }

  delete(sessionId: string): void {
    this.sessions.delete(sessionId)
  }

  noteStart(sessionId: string, toolCallId: string, args: unknown): void {
    this.stateOf(sessionId).pendingArgs.set(toolCallId, args ?? null)
  }

  noteEnd(
    sessionId: string,
    toolCallId: string,
    toolName: string,
    result: PiToolResult | undefined,
    isError: boolean | undefined,
    abortCap: number | null,
    actions: PiToolLoopActions,
  ): void {
    const state = this.stateOf(sessionId)
    const args = state.pendingArgs.get(toolCallId) ?? null
    state.pendingArgs.delete(toolCallId)
    const signature = stableToolFingerprint({
      toolName,
      args,
      isError: isError === true,
      result: result ?? null,
    })
    const decision = state.guard.observe({ toolLabel: toolName, signature }, abortCap)
    if (decision.kind === 'nudge') {
      if (!actions.canSteer) return
      actions.log(
        'warn',
        `Pi tool-call loop detected on ${sessionId}: ${decision.count} consecutive identical "${decision.toolLabel}" calls; injecting one-time corrective nudge`,
      )
      void actions.steer(decision.message).catch((error: unknown) => {
        actions.log(
          'warn',
          `Could not steer Pi tool-loop nudge on ${sessionId}: ${(error as Error).message}`,
        )
      })
      return
    }
    if (decision.kind === 'abort') {
      actions.log(
        'warn',
        `Pi tool-call loop reached opt-in abort cap (${decision.count}/${decision.cap}) on ${sessionId} for "${decision.toolLabel}"; aborting turn`,
      )
      const notice = toolLoopAbortNotice(
        actions.nextNoticeId(),
        decision.toolLabel,
        decision.count,
        decision.cap,
      )
      void actions.abort(notice).catch((error: unknown) => {
        actions.log(
          'warn',
          `Could not abort looping Pi turn on ${sessionId}: ${(error as Error).message}`,
        )
      })
    }
  }
}
