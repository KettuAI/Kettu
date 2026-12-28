// Consecutive identical tool-call loop detector: injects a one-time corrective nudge first, and
// only hard-aborts a turn when the user explicitly opts into a hard abort cap.

import { createHash } from 'node:crypto'
import { TOOL_LOOP_NUDGE_THRESHOLD } from '@shared/tool-loop-guard'
import type { ThreadEntry } from '@shared/thread'
import { t } from './i18n'

/** Fields that differ per invocation even when a model repeats the exact same tool call/result. */
const VOLATILE_KEYS = new Set([
  'id',
  'callId',
  'call_id',
  'toolCallId',
  'startedAtMs',
  'completedAtMs',
  'timestamp',
])

const MAX_INLINE_CHARS = 1_024

function canonicalize(value: unknown, depth = 0): unknown {
  if (value === null || value === undefined) return null
  if (typeof value === 'string') {
    if (value.length <= MAX_INLINE_CHARS) return value
    const digest = createHash('sha256').update(value).digest('hex')
    return { __sha256: digest, length: value.length }
  }
  if (typeof value === 'number' || typeof value === 'boolean') return value
  if (depth >= 8) return '[depth]'
  if (Array.isArray(value)) {
    return value.map((item) => canonicalize(item, depth + 1))
  }
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>
    const out: Record<string, unknown> = {}
    for (const key of Object.keys(record).sort()) {
      if (VOLATILE_KEYS.has(key)) continue
      const entry = record[key]
      if (entry === undefined) continue
      out[key] = canonicalize(entry, depth + 1)
    }
    return out
  }
  return String(value)
}

/** Deterministic SHA-256 digest of a tool invocation and its outcome, ignoring volatile IDs. */
export function stableToolFingerprint(value: unknown): string {
  const serialized = JSON.stringify(canonicalize(value))
  return createHash('sha256').update(serialized).digest('hex')
}

export interface ToolLoopObservation {
  /** Human-readable tool identifier shown in nudges and notices. */
  toolLabel: string
  /** Canonical signature combining tool name, arguments, and result. */
  signature: string
}

export type ToolLoopDecision =
  | { kind: 'none' }
  | { kind: 'nudge'; toolLabel: string; count: number; message: string }
  | { kind: 'abort'; toolLabel: string; count: number; cap: number }

/** One-time corrective steer text injected when consecutive identical tool calls repeat in a loop. */
export function toolLoopNudgeMessage(toolLabel: string, count: number): string {
  return (
    `[Kettu guardrail] You have called \`${toolLabel}\` ${count} times in a row with the same arguments and received the same result each time. ` +
    'Stop repeating this call. Either call a different tool with different arguments, or explain the issue clearly to the user and finish the turn.'
  )
}

/** Visible thread notice emitted when the opt-in hard abort cap stops a looping turn. */
export function toolLoopAbortNotice(
  id: string,
  toolLabel: string,
  count: number,
  cap: number,
): ThreadEntry {
  return {
    kind: 'notice',
    id,
    severity: 'warning',
    title: t('notice.toolLoopAborted.title'),
    description: t('notice.toolLoopAborted.description', { tool: toolLabel, count, cap }),
  }
}

/**
 * Per-turn streak tracker for consecutive identical tool calls with identical results.
 * Injects at most one corrective nudge per turn by default; only emits `abort` when an opt-in
 * hard abort cap (`abortCap !== null`) is configured and reached.
 */
export class ToolCallLoopGuard {
  private lastSignature: string | null = null
  private streak = 0
  private nudged = false
  private aborted = false

  constructor(private readonly nudgeThreshold = TOOL_LOOP_NUDGE_THRESHOLD) {}

  observe(observation: ToolLoopObservation, abortCap: number | null): ToolLoopDecision {
    if (observation.signature === this.lastSignature) {
      this.streak += 1
    } else {
      this.lastSignature = observation.signature
      this.streak = 1
    }

    const effectiveCap =
      typeof abortCap === 'number' && Number.isInteger(abortCap) && abortCap > 0 ? abortCap : null
    const nudgeAt =
      effectiveCap !== null
        ? Math.min(this.nudgeThreshold, Math.max(2, effectiveCap - 1))
        : this.nudgeThreshold

    if (effectiveCap !== null && this.streak >= effectiveCap && !this.aborted) {
      this.aborted = true
      return {
        kind: 'abort',
        toolLabel: observation.toolLabel,
        count: this.streak,
        cap: effectiveCap,
      }
    }

    if (!this.nudged && this.streak >= nudgeAt) {
      this.nudged = true
      return {
        kind: 'nudge',
        toolLabel: observation.toolLabel,
        count: this.streak,
        message: toolLoopNudgeMessage(observation.toolLabel, this.streak),
      }
    }

    return { kind: 'none' }
  }

  reset(): void {
    this.lastSignature = null
    this.streak = 0
    this.nudged = false
    this.aborted = false
  }
}
