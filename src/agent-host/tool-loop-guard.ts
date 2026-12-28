// Consecutive identical tool-call loop detector: injects a one-time corrective nudge first, and
// only hard-aborts a turn when the user explicitly opts into a hard abort cap.

import { createHash } from 'node:crypto'
import { TOOL_LOOP_NUDGE_THRESHOLD } from '@shared/tool-loop-guard'
import type { ThreadEntry } from '@shared/thread'
import { t } from './i18n'

/**
 * Top-level envelope fields that differ per invocation even when a model repeats the exact same
 * tool call. Stripped only at depth 0 so nested business arguments and results keep their own
 * `id`, `timestamp`, and correlation keys intact.
 */
const TOP_LEVEL_VOLATILE_KEYS = new Set([
  'id',
  'callId',
  'call_id',
  'toolCallId',
  'startedAtMs',
  'completedAtMs',
  'timestamp',
])

type HashFrame =
  | { kind: 'value'; value: unknown; depth: number }
  | { kind: 'key'; key: string }
  | { kind: 'close'; container: object; token: string }

/**
 * Deterministic SHA-256 digest of a tool invocation and its outcome. Ignores volatile envelope
 * fields only at top level (depth 0), hashes arbitrarily deep payloads iteratively without
 * collapsing deep leaves, and terminates safely on circular references.
 */
export function stableToolFingerprint(value: unknown): string {
  const hash = createHash('sha256')
  const ancestors = new Set<object>()
  const stack: HashFrame[] = [{ kind: 'value', value, depth: 0 }]

  while (stack.length > 0) {
    const frame = stack.pop()!
    if (frame.kind === 'close') {
      ancestors.delete(frame.container)
      hash.update(frame.token)
      continue
    }
    if (frame.kind === 'key') {
      hash.update(`K:${frame.key.length}:`)
      hash.update(frame.key)
      hash.update('=')
      continue
    }

    const current = frame.value
    if (current === null || current === undefined) {
      hash.update('N;')
      continue
    }
    if (typeof current === 'string') {
      hash.update(`S:${current.length}:`)
      hash.update(current)
      hash.update(';')
      continue
    }
    if (typeof current === 'number') {
      const repr = Object.is(current, -0) ? '0' : String(current)
      hash.update(`D:${repr};`)
      continue
    }
    if (typeof current === 'boolean') {
      hash.update(current ? 'B:1;' : 'B:0;')
      continue
    }
    if (typeof current === 'bigint') {
      hash.update(`I:${current.toString()};`)
      continue
    }
    if (current instanceof Date) {
      const time = current.getTime()
      hash.update(`T:${Number.isNaN(time) ? 'NaN' : current.toISOString()};`)
      continue
    }
    if (Array.isArray(current)) {
      if (ancestors.has(current)) {
        hash.update('C;')
        continue
      }
      ancestors.add(current)
      hash.update(`A:${current.length}[`)
      stack.push({ kind: 'close', container: current, token: ']' })
      const nextDepth = frame.depth + 1
      for (let i = current.length - 1; i >= 0; i--) {
        stack.push({ kind: 'value', value: current[i], depth: nextDepth })
      }
      continue
    }
    if (typeof current === 'object') {
      if (ancestors.has(current)) {
        hash.update('C;')
        continue
      }
      const record = current as Record<string, unknown>
      const keys = Object.keys(record)
        .sort()
        .filter((key) => {
          if (frame.depth === 0 && TOP_LEVEL_VOLATILE_KEYS.has(key)) return false
          return record[key] !== undefined
        })
      ancestors.add(current)
      hash.update(`O:${keys.length}{`)
      stack.push({ kind: 'close', container: current, token: '}' })
      const nextDepth = frame.depth + 1
      for (let i = keys.length - 1; i >= 0; i--) {
        const key = keys[i]!
        stack.push({ kind: 'value', value: record[key], depth: nextDepth })
        stack.push({ kind: 'key', key })
      }
      continue
    }

    const fallback = String(current)
    hash.update(`X:${fallback.length}:`)
    hash.update(fallback)
    hash.update(';')
  }

  return hash.digest('hex')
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
