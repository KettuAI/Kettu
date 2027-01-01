// Prepares an agent instance for folder removal: blocks new starts/refreshes on the slot,
// cancels in-flight login/account/usage refreshes, stops any running process tree, and waits
// briefly for active refresh operations to release file handles (critical on Windows).

import type { AgentId } from '@shared/thread'
import { limitsUnderWay } from './read-turns'
import type { Slot } from './slot'

const REFRESH_SETTLE_TIMEOUT_MS = 5_000

export interface PrepareRemoveDeps {
  cancelAgyLogin(agentId: AgentId): void
  stopProcess(slot: Slot): Promise<void>
  stopAccountServers(slot: Slot): Promise<void>
  cancelAntigravityUsage(slot: Slot): Promise<void>
}

/** What the agent is asked for now, besides its sessions. */
export function inFlightRefreshes(slot: Slot): Promise<unknown>[] {
  const pending: Promise<unknown>[] = [...slot.accountRefreshRuns]
  for (const run of [
    limitsUnderWay(slot),
    slot.optionsRun,
    slot.firstOptionsRun,
    slot.providersRun,
    slot.providerActionRun,
    slot.balanceRun,
    slot.claudeAuthStatusRun,
    slot.grokIdentityRun,
    slot.resetsRun,
  ]) {
    if (run) pending.push(run)
  }
  return pending
}

/** Invalidate clients before their server disappears, so reads cannot restart the CLI. */
export function cancelOpenCodeAccounts(slots: readonly Slot[]): void {
  for (const slot of slots) {
    slot.openCodeAccountAbort?.abort()
    slot.openCodeAccountAbort = null
  }
}

/** Give cancelled refreshes time to release handles without waiting on a hung request. */
export async function settleRefreshes(
  promises: readonly Promise<unknown>[],
  signal?: AbortSignal,
): Promise<void> {
  if (promises.length === 0 || signal?.aborted) return
  const deadline = Promise.withResolvers<void>()
  const finish = () => deadline.resolve()
  const timer = setTimeout(finish, REFRESH_SETTLE_TIMEOUT_MS)
  timer.unref?.()
  signal?.addEventListener('abort', finish, { once: true })
  try {
    await Promise.race([Promise.allSettled(promises), deadline.promise])
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', finish)
  }
}

/**
 * Blocks further starts/refreshes on `slot`, stops its active agent process, cancels in-flight
 * login/usage reads, and waits briefly for in-flight account/usage refreshes to settle.
 */
export async function prepareSlotForRemoval(deps: PrepareRemoveDeps, slot: Slot): Promise<void> {
  slot.removing = true
  slot.removalRun = runRemoval(deps, slot)
  return slot.removalRun
}

async function runRemoval(deps: PrepareRemoveDeps, slot: Slot) {
  const released = slot.releasedRemoval
  await slot.removalRun?.catch(() => {})
  if (slot.releasedRemoval !== released) return
  cancelOpenCodeAccounts([slot])
  deps.cancelAgyLogin(slot.id)
  if (slot.resetsRetry) {
    clearTimeout(slot.resetsRetry)
    slot.resetsRetry = null
  }
  await Promise.allSettled([
    deps.stopProcess(slot),
    deps.stopAccountServers(slot),
    deps.cancelAntigravityUsage(slot),
  ])
  if (slot.releasedRemoval !== released) return
  await settleRefreshes(inFlightRefreshes(slot))
  if (slot.releasedRemoval !== released) return
  // Stop once more in case an in-flight refresh raced a spawn right before `slot.removing` flipped.
  if (slot.launched || slot.starting || slot.stopping) {
    await deps.stopProcess(slot).catch(() => {})
  }
}

/** Clears the removal hold when folder deletion fails so the still-registered agent stays usable. */
export async function releaseSlotRemoval(slot: Slot): Promise<void> {
  const run = slot.removalRun
  slot.releasedRemoval = run
  await run?.catch(() => {})
  if (slot.removalRun !== run) return
  slot.removing = false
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
])

/** Whether an idle process without live user sessions should be restarted after terminal sign-in. */
export function shouldRestartIdleSlotAfterSignIn(slot: Slot, liveSessions: number): boolean {
  return Boolean(slot.runtime) && liveSessions === 0 && !KEEP_IDLE_AFTER_SIGN_IN.has(slot.def.id)
}

/** Softly resets unverifiable `required` sign-in state back to `unknown` after terminal sign-in. */
export function clearUnverifiableSignInRequired(slot: Slot): boolean {
  if (slot.signIn !== 'required' || slot.storedSignInMissing) return false
  slot.signIn = 'unknown'
  slot.credentialExpired = false
  slot.accountRefused = false
  if (slot.account?.kind === 'none') slot.account = null
  return true
}
