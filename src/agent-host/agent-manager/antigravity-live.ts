// An Antigravity account's plan limits from its running connection. The question runs in a hidden
// session of a process that is already there, so it starts nothing and no turn notices it.

import { withOperationTimeout } from './auth-refresh'
import type { UsageLimits } from './limits'
import type { Slot } from './slot'
import { AGY_ACP_DEFER_COOLDOWN_MS } from './timings'

/** The question ends by itself, but opening the session for it may not. */
const LIVE_ANSWER_MS = 45_000

/**
 * What asking brought: the limits are `read`, the connection could not tell them (`unsure`), or
 * the account signed out or is another one now (`moved`). Only `read` changes what is shown.
 */
export type LiveAnswer = 'read' | 'unsure' | 'moved'

/**
 * Whether the connection can be asked now. An account's first reading comes from the agent's own
 * report, which alone names each window's models and the exact time of its reset.
 */
export function canAskLive(limits: UsageLimits, slot: Slot, now = Date.now()): boolean {
  return (
    slot.limits.size > 0 &&
    !slot.agyPlanNeedsRefresh &&
    now >= slot.agyLiveHeldUntil &&
    limits.canReadAntigravityOverAcp(slot)
  )
}

/** Asks the running connection for the limits, once for all who ask meanwhile. */
export function askLive(limits: UsageLimits, slot: Slot): Promise<LiveAnswer> {
  if (!canAskLive(limits, slot)) return Promise.resolve('unsure')
  slot.agyLiveRun ??= ask(limits, slot).finally(() => {
    slot.agyLiveRun = null
  })
  return slot.agyLiveRun
}

async function ask(limits: UsageLimits, slot: Slot): Promise<LiveAnswer> {
  const { accountSwitched } = await limits.syncAntigravityIdentity(slot)
  if (accountSwitched) {
    await limits.releaseAfterAntigravitySwitch(slot)
    return 'moved'
  }
  // The process may still answer for a sign-in whose file is gone.
  const signedOut = limits.antigravityHome(slot).ownHome !== null && !slot.agyTokenPresent
  if (signedOut || slot.signIn === 'required') return 'moved'
  if (!limits.canReadAntigravityOverAcp(slot)) return 'unsure'
  const epoch = slot.accountEpoch
  const readAt = slot.limitsReadAt
  const asked = slot.runtime!.connection.readLiveLimits!([...slot.limits.values()])
  const answer = await withOperationTimeout(asked, LIVE_ANSWER_MS, 'no answer').catch(() => null)
  if (slot.accountEpoch !== epoch) return 'moved'
  if (answer && answer.length > 0) {
    slot.agyLiveHeldUntil = 0
    limits.applyVendorUsage(slot, { limits: answer, balances: slot.balances }, Date.now())
    limits.resetLimitsBackoff(slot)
    limits.limitsReadEnded(slot, null)
    return 'read'
  }
  // An account without numbers of its own, such as an administrator's, says so by itself.
  if (slot.limitsReadAt !== readAt) return 'read'
  // No numbers are no quota used up: the known ones stay, and the agent's own report tells more.
  slot.agyLiveHeldUntil = Date.now() + AGY_ACP_DEFER_COOLDOWN_MS
  return 'unsure'
}

function tryChildReadyRetry(limits: UsageLimits, slot: Slot, epoch: number): boolean {
  const now = Date.now()
  const blocked = slot.removing || slot.signIn === 'required' || slot.limitsUnsupported
  if (slot.def.id !== 'antigravity' || blocked || slot.accountEpoch !== epoch) return false
  if (now < slot.agyChildReadyRetryUntil || !limits.canRetryAntigravityChildReady(slot)) {
    return false
  }
  slot.agyChildReadyRetryUntil = now + AGY_ACP_DEFER_COOLDOWN_MS
  limits.clearAntigravityLimitsDeferred(slot)
  slot.agyLiveHeldUntil = 0
  queueMicrotask(() => {
    if (slot.accountEpoch !== epoch || !limits.canRetryAntigravityChildReady(slot)) return
    // Stays in-process over ACP while busy; may fall back to `agy usage` if already idle.
    void limits.refreshLimits(slot.id, { background: true, skipCooldown: true }).catch(() => {})
  })
  return true
}

/** Allows one ACP `/usage` retry once a reusable child registers after the startup race. */
export function retryAntigravityChildReady(limits: UsageLimits, slot: Slot): void {
  if (slot.limitsRun && Date.now() >= slot.agyChildReadyRetryUntil) {
    slot.agyChildReadyRetry = true
    return
  }
  if (!slot.limitsRun && slot.agyLiveRun && Date.now() >= slot.agyChildReadyRetryUntil) {
    const { accountEpoch: epoch, runGeneration: gen } = slot
    void slot.agyLiveRun.finally(() =>
      slot.accountEpoch === epoch && slot.runGeneration === gen
        ? retryAntigravityChildReady(limits, slot)
        : undefined,
    )
    return
  }
  if (!slot.limitsDeferred && !slot.limitsDeferredAfterAcpUntil && !slot.agyLiveHeldUntil) return
  tryChildReadyRetry(limits, slot, slot.accountEpoch)
}

/** Consumes any pending child-ready flag when a limits run finishes; true if a retry was queued. */
export function finishChildReadyRetry(limits: UsageLimits, slot: Slot, epoch: number): boolean {
  const retry = slot.agyChildReadyRetry
  slot.agyChildReadyRetry = false
  return retry && slot.limitsDeferred && tryChildReadyRetry(limits, slot, epoch)
}
