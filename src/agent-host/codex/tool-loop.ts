// Maps completed Codex tool items into canonical loop-guard observations and dispatches one-time
// nudges or opt-in hard aborts when consecutive identical tool calls repeat in a loop.

import type { ThreadEntry } from '@shared/thread'
import {
  stableToolFingerprint,
  ToolCallLoopGuard,
  toolLoopAbortNotice,
  type ToolLoopObservation,
} from '../tool-loop-guard'
import type { ThreadItem } from './protocol'

/**
 * Extracts a tool label and canonical call+result signature from a completed Codex `ThreadItem`,
 * or null for non-tool items (such as reasoning or assistant text) that must not reset a streak.
 */
export function codexToolCallFingerprint(item: ThreadItem): ToolLoopObservation | null {
  switch (item.type) {
    case 'collabAgentToolCall': {
      const label = item.tool?.trim() || 'collaboration'
      return {
        toolLabel: label,
        signature: stableToolFingerprint({ type: item.type, item }),
      }
    }
    case 'mcpToolCall': {
      const label = `${item.server}.${item.tool}`
      return {
        toolLabel: label,
        signature: stableToolFingerprint({
          type: item.type,
          server: item.server,
          tool: item.tool,
          arguments: item.arguments,
          status: item.status,
          result: item.result,
          error: item.error,
        }),
      }
    }
    case 'dynamicToolCall':
      return {
        toolLabel: item.tool,
        signature: stableToolFingerprint({
          type: item.type,
          tool: item.tool,
          arguments: item.arguments,
          status: item.status,
          contentItems: item.contentItems,
        }),
      }
    case 'commandExecution':
      return {
        toolLabel: 'commandExecution',
        signature: stableToolFingerprint({
          type: item.type,
          command: item.command,
          cwd: item.cwd,
          status: item.status,
          exitCode: item.exitCode,
          aggregatedOutput: item.aggregatedOutput,
        }),
      }
    case 'fileChange':
      return {
        toolLabel: 'fileChange',
        signature: stableToolFingerprint({
          type: item.type,
          status: item.status,
          changes: item.changes,
        }),
      }
    case 'webSearch':
      return {
        toolLabel: 'webSearch',
        signature: stableToolFingerprint({
          type: item.type,
          query: item.query,
          action: item.action,
        }),
      }
    case 'imageView':
      return {
        toolLabel: 'imageView',
        signature: stableToolFingerprint({ type: item.type, path: item.path }),
      }
    case 'imageGeneration':
      return {
        toolLabel: 'imageGeneration',
        signature: stableToolFingerprint({
          type: item.type,
          status: item.status,
          revisedPrompt: item.revisedPrompt,
          failure: item.failure,
          result: item.result,
        }),
      }
    case 'sleep':
      return {
        toolLabel: 'clock.sleep',
        signature: stableToolFingerprint({ type: item.type, durationMs: item.durationMs ?? null }),
      }
    case 'functionCallOutput': {
      const extra = item as unknown as Record<string, unknown>
      const name =
        typeof extra.tool === 'string' && extra.tool.trim() !== ''
          ? extra.tool.trim()
          : typeof extra.name === 'string' && extra.name.trim() !== ''
            ? extra.name.trim()
            : null
      if (!name) return null
      return {
        toolLabel: name,
        signature: stableToolFingerprint({ type: item.type, item }),
      }
    }
    default:
      return null
  }
}

export interface CodexToolLoopActions {
  steer(message: string): Promise<unknown>
  abort(notice: ThreadEntry): Promise<unknown>
  nextNoticeId(): string
  log(level: 'info' | 'warn' | 'error', message: string): void
}

/** Per-thread controller applying the tool-call loop guardrail to live Codex turns. */
export class CodexToolLoopController {
  private readonly guards = new Map<string, ToolCallLoopGuard>()

  constructor(private readonly nudgeThreshold?: number) {}

  reset(threadId: string): void {
    this.guards.get(threadId)?.reset()
  }

  delete(threadId: string): void {
    this.guards.delete(threadId)
  }

  observeItem(
    threadId: string,
    item: ThreadItem,
    abortCap: number | null,
    actions: CodexToolLoopActions,
  ): void {
    const observation = codexToolCallFingerprint(item)
    if (!observation) return
    let guard = this.guards.get(threadId)
    if (!guard) {
      guard = new ToolCallLoopGuard(this.nudgeThreshold)
      this.guards.set(threadId, guard)
    }
    const decision = guard.observe(observation, abortCap)
    if (decision.kind === 'nudge') {
      actions.log(
        'warn',
        `Codex tool-call loop detected on ${threadId}: ${decision.count} consecutive identical "${decision.toolLabel}" calls; injecting one-time corrective nudge`,
      )
      void actions.steer(decision.message).catch((error: unknown) => {
        actions.log(
          'warn',
          `Could not steer Codex tool-loop nudge on ${threadId}: ${(error as Error).message}`,
        )
      })
      return
    }
    if (decision.kind === 'abort') {
      actions.log(
        'warn',
        `Codex tool-call loop reached opt-in abort cap (${decision.count}/${decision.cap}) on ${threadId} for "${decision.toolLabel}"; aborting turn`,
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
          `Could not abort looping Codex turn on ${threadId}: ${(error as Error).message}`,
        )
      })
    }
  }
}
