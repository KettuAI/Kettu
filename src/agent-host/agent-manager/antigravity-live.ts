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

function canFire(limits: UsageLimits, slot: Slot, epoch: number, gen: number): boolean {
  if (slot.def.id !== 'antigravity' || slot.removing || slot.intentionalStop) return false
  if (slot.signIn === 'required' || slot.limitsUnsupported) return false
  if (slot.accountEpoch !== epoch || slot.runGeneration !== gen) return false
  return limits.canRetryAntigravityChildReady(slot)
}

function tryChildReadyRetry(limits: UsageLimits, slot: Slot, epoch: number, gen: number): boolean {
  const now = Date.now()
  if (now < slot.agyChildReadyRetryUntil || !canFire(limits, slot, epoch, gen)) return false
  slot.agyChildReadyRetryUntil = now + AGY_ACP_DEFER_COOLDOWN_MS
  limits.clearAntigravityLimitsDeferred(slot)
  slot.agyLiveHeldUntil = 0
  queueMicrotask(() => {
    if (!canFire(limits, slot, epoch, gen)) return
    void limits.refreshLimits(slot.id, { background: true, skipCooldown: true }).catch(() => {})
  })
  return true
}

/** Allows one ACP `/usage` retry once a reusable child registers after the startup race. */
export function retryAntigravityChildReady(limits: UsageLimits, slot: Slot): void {
  const now = Date.now()
  if (now < slot.agyChildReadyRetryUntil) return
  if (slot.limitsRun) {
    slot.agyChildReadyRetryGen = slot.runGeneration
    return
  }
  if (slot.agyLiveRun) {
    const { accountEpoch: epoch, runGeneration: gen } = slot
    const again = (): void => {
      if (slot.accountEpoch === epoch && slot.runGeneration === gen && !slot.intentionalStop)
        retryAntigravityChildReady(limits, slot)
    }
    void slot.agyLiveRun.then(again, again)
    return
  }
  const held = now < slot.limitsDeferredAfterAcpUntil || now < slot.agyLiveHeldUntil
  if (slot.limitsDeferred || held)
    tryChildReadyRetry(limits, slot, slot.accountEpoch, slot.runGeneration)
}

/** Consumes any pending child-ready retry when a limits run finishes; true if one was queued. */
export function finishChildReadyRetry(limits: UsageLimits, slot: Slot, epoch: number): boolean {
  const gen = slot.agyChildReadyRetryGen
  slot.agyChildReadyRetryGen = null
  return gen !== null && slot.limitsDeferred && tryChildReadyRetry(limits, slot, epoch, gen)
}
