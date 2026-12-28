// Opt-in tool-call loop guardrail settings and defaults shared across main, host, and renderer.

/** Consecutive identical tool calls with identical results before injecting a one-time nudge. */
export const TOOL_LOOP_NUDGE_THRESHOLD = 4

/** Supported opt-in hard abort caps (consecutive identical calls with identical results). */
export const TOOL_LOOP_ABORT_CAPS = [6, 8, 12, 20] as const
export type ToolLoopAbortCap = (typeof TOOL_LOOP_ABORT_CAPS)[number]

/** Whether `value` is one of the allowed opt-in hard abort cap values. */
export function isToolLoopAbortCap(value: unknown): value is ToolLoopAbortCap {
  return (TOOL_LOOP_ABORT_CAPS as readonly unknown[]).includes(value)
}

/** Whether `value` is null (off, the default) or a supported opt-in hard abort cap. */
export function isToolLoopAbortCapOrNull(value: unknown): value is ToolLoopAbortCap | null {
  return value === null || isToolLoopAbortCap(value)
}

/** Resolves the effective opt-in hard abort cap, returning null when disabled or unset. */
export function effectiveToolLoopAbortCap(value: unknown): ToolLoopAbortCap | null {
  return isToolLoopAbortCap(value) ? value : null
}
