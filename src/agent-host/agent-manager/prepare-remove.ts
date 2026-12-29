// Prepares an agent instance for folder removal: blocks new starts/refreshes on the slot,
// cancels in-flight login/account/usage refreshes, stops any running process tree, and waits
// briefly for active refresh operations to release file handles (critical on Windows).

import type { AgentId } from '@shared/thread'
import type { Slot } from './slot'

const REFRESH_SETTLE_TIMEOUT_MS = 5_000
const holds = new WeakMap<Slot, { epoch: number; released: number; run: Promise<void> | null }>()

export interface PrepareRemoveDeps {
  cancelAgyLogin(agentId: AgentId): void
  stopProcess(slot: Slot): Promise<void>
  cancelAntigravityUsage(slot: Slot): Promise<void>
}

function inFlightRefreshes(slot: Slot): Promise<unknown>[] {
  const pending: Promise<unknown>[] = [...slot.accountRefreshRuns]
  for (const run of [
    slot.limitsRun,
    slot.optionsRun,
    slot.firstOptionsRun,
    slot.providersRun,
    slot.balanceRun,
    slot.claudeAuthStatusRun,
    slot.grokIdentityRun,
    slot.resetsRun,
  ]) {
    if (run) pending.push(run)
  }
  return pending
}

async function settleWithin(promises: readonly Promise<unknown>[], ms: number): Promise<void> {
  if (promises.length === 0) return
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([
      Promise.allSettled(promises),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, ms)
        timer.unref?.()
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

/**
 * Blocks further starts/refreshes on `slot`, stops its active agent process, cancels in-flight
 * login/usage reads, and waits briefly for in-flight account/usage refreshes to settle.
 */
export async function prepareSlotForRemoval(deps: PrepareRemoveDeps, slot: Slot): Promise<void> {
  slot.removing = true
  const s = holds.get(slot) ?? holds.set(slot, { epoch: 0, released: 0, run: null }).get(slot)!
  const run = runRemoval(deps, slot).finally(() => (s.run === run ? (s.run = null) : undefined))
  return (s.run = run)
}
async function runRemoval(deps: PrepareRemoveDeps, slot: Slot): Promise<void> {
  const s = holds.get(slot)!
  const [epoch, prev] = [++s.epoch, s.run]
  if (prev) await prev.catch(() => {})
  if (s.released > epoch) return
  deps.cancelAgyLogin(slot.id)
  if (slot.resetsRetry) {
    clearTimeout(slot.resetsRetry)
    slot.resetsRetry = null
  }
  await Promise.allSettled([deps.stopProcess(slot), deps.cancelAntigravityUsage(slot)])
  if (s.released > epoch) return
  await settleWithin(inFlightRefreshes(slot), REFRESH_SETTLE_TIMEOUT_MS)
  if (s.released > epoch) return
  // Stop once more in case an in-flight refresh raced a spawn right before `slot.removing` flipped.
  if (slot.launched || slot.starting || slot.stopping) {
    await deps.stopProcess(slot).catch(() => {})
  }
}

/** Clears the removal hold when folder deletion fails so the still-registered agent stays usable. */
export async function releaseSlotRemoval(slot: Slot): Promise<void> {
  const s = holds.get(slot)
  const epoch = s ? (s.released = ++s.epoch) : 0
  if (s?.run) await s.run.catch(() => {})
  if (!s || s.epoch === epoch) slot.removing = false
}

/** Tracks an in-flight `refreshAccount` promise on `slot` so folder removal can wait for it. */
export async function trackAccountRefresh(slot: Slot, run: Promise<void>): Promise<void> {
  slot.accountRefreshRuns.add(run)
  try {
    await run
  } finally {
    slot.accountRefreshRuns.delete(run)
  }
}

const KEEP_IDLE_AFTER_SIGN_IN: ReadonlySet<string> = new Set([
  'codex',
  'claude-code',
  'opencode',
  'deepseek',
  'glm',
  'zcode',
  'antigravity',
  'grok',
])

/** Whether an idle process without live user sessions should be restarted after terminal sign-in. */
export function shouldRestartIdleSlotAfterSignIn(slot: Slot, liveSessions: number): boolean {
  return Boolean(slot.runtime) && liveSessions === 0 && !KEEP_IDLE_AFTER_SIGN_IN.has(slot.def.id)
}

/** Softly resets unverifiable `required` sign-in state back to `unknown` after terminal sign-in. */
export function clearUnverifiableSignInRequired(slot: Slot): boolean {
  if (slot.signIn !== 'required' || slot.storedSignInMissing) return false
  slot.signIn = 'unknown'
  slot.accountRefused = false
  if (slot.account?.kind === 'none') slot.account = null
  return true
}
