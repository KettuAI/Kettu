// The steps of a quit. Main and the daemon kill the host STOP_TIMEOUT_MS after they ask it to
// stop, so every step has a limit of its own: one that does not answer is named in the log and
// left behind, and the rest still run.

import type { LogFn } from './storage'

/**
 * How long each stage of a quit may take. The stages run one after another and the steps of a
 * stage together, so the longest quit is their sum, which leaves STOP_TIMEOUT_MS half a second for
 * the message to arrive and the process to end.
 */
export const QUIT_LIMITS = {
  /** The last writes to the databases arrive; after it nothing writes to them. */
  settleMs: 500,
  /** The state files are written and the databases closed. */
  saveMs: 1_000,
  /** Agents, MCP servers, plugins and commands stop. */
  stopMs: 3_250,
  /** What the stops changed is written, with the record of processes for the next host. */
  finishMs: 750,
} as const

/** Within `stopMs`: how long agents get to stop before they are killed, and then to be gone. */
export const QUIT_AGENT_STOP_MS = 2_700
export const QUIT_KILL_WAIT_MS = 500
/** Within `finishMs`: how long the stops of what the agents left are waited for. */
export const QUIT_TREES_WAIT_MS = 500

/** A step as the log names it, and what it does. */
export type QuitStep = readonly [name: string, run: () => unknown]

/** Logged in place of an error's message, which can quote what the step was handling. */
function errorKind(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code
  if (typeof code === 'string') return code
  return error instanceof Error ? error.name : 'unknown error'
}

async function runStep([name, run]: QuitStep, limitMs: number, log: LogFn): Promise<void> {
  const startedAt = performance.now()
  const elapsed = (): number => Math.round(performance.now() - startedAt)
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<true>((resolve) => {
    timer = setTimeout(() => resolve(true), limitMs)
  })
  const done = (async () => run())().then(
    () => false,
    (error: unknown) => {
      log('warn', `Quit: ${name} failed after ${elapsed()} ms (${errorKind(error)})`)
      return false
    },
  )
  if (await Promise.race([done, late])) {
    log('warn', `Quit: ${name} took over ${elapsed()} ms; going on without it`)
  }
  clearTimeout(timer)
}

/** Runs the steps of one stage together. Never rejects, and resolves within `limitMs`. */
export async function runQuitStage(
  steps: readonly QuitStep[],
  limitMs: number,
  log: LogFn,
): Promise<void> {
  await Promise.all(steps.map((step) => runStep(step, limitMs, log)))
}
