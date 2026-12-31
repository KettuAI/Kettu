// Which account an agent's plan limits are for. A reading counts only while the account it was
// taken of is still the agent's: one that began before a switch, was kept from an earlier run or
// comes from a process still on the account before is dropped.

import { createHash } from 'node:crypto'
import type { AgentSessionHooks } from './deps'
import { busySessionCount } from './hidden-activity'
import { RenewalDueError } from '../vendor-usage/stored-sign-in'
import type { Slot } from './slot'

/** How many reads one refresh makes at most when the account keeps changing under them. */
const SWITCH_READS = 3

/**
 * An account by hashes alone: the vendor's id for it (`AgentAccount.id`) and its email, each absent
 * while unknown. Only for comparing accounts: never shown, logged or reported.
 */
export interface LimitsOwner {
  id?: string
  email?: string
}

/** Limits kept without a word of whose they are, which are no known account's. */
const UNKNOWN_OWNER: LimitsOwner = { email: 'unknown' }

/** The account the agent is on; null while neither its id nor its email is known. */
export function accountOwner(slot: Slot): LimitsOwner | null {
  const { account } = slot
  if (account && account.kind !== 'account') return null
  const email = (account?.email ?? slot.agyEmail)?.trim().toLowerCase()
  if (!account?.id && !email) return null
  return {
    ...(account?.id ? { id: account.id } : {}),
    ...(email
      ? { email: createHash('sha256').update([slot.def.id, email].join('\0')).digest('hex') }
      : {}),
  }
}

/** Whether both are known and differ; an email may have several ids, so the id decides first. */
export function otherOwner(a: LimitsOwner, b: LimitsOwner): boolean {
  if (a.id && b.id) return a.id !== b.id
  return Boolean(a.email && b.email) && a.email !== b.email
}

function dropReadings(slot: Slot): void {
  slot.limitsPending = true
  slot.limits.clear()
  slot.balances = []
  slot.limitsReadAt = 0
  slot.limitsError = null
  slot.limitsErrorAction = null
  slot.limitsAwaitRun = false
  slot.resets = null
  slot.resetsError = null
  slot.resetsReadAt = 0
}

/** The agent is on another account: what was read before is gone, and reads under way are void. */
export function accountMoved(slot: Slot): void {
  slot.accountEpoch++
  slot.accountMovedAt = Date.now()
  slot.limitsOwner = null
  dropReadings(slot)
}

/**
 * Takes the account the agent is on now as the owner of its limits, after dropping those of
 * another one. True when the account changed.
 */
export function settleLimitsOwner(slot: Slot): boolean {
  const owner = accountOwner(slot)
  if (!owner) return false
  const before = slot.limitsOwner
  const moved = before !== null && otherOwner(before, owner)
  if (moved && before === UNKNOWN_OWNER) dropReadings(slot)
  else if (moved) accountMoved(slot)
  // An account read without its id, such as from a half-written file, keeps the one known.
  slot.limitsOwner = moved ? owner : { ...before, ...owner }
  return moved && before !== UNKNOWN_OWNER
}

/** The owner of limits kept from an earlier run; ones of another account than the kept are dropped. */
export function restoreLimitsOwner(slot: Slot, kept: LimitsOwner | undefined): void {
  const known = kept ?? accountOwner(slot)
  const unnamed = slot.def.id === 'antigravity' && slot.limits.size > 0
  slot.limitsOwner = known ?? (unnamed ? UNKNOWN_OWNER : null)
  settleLimitsOwner(slot)
}

/** The owner to keep with the limits. */
export function keptLimitsOwner(slot: Slot): LimitsOwner | null {
  const hasLimits = slot.limits.size > 0 || slot.balances.length > 0
  return hasLimits && slot.limitsOwner !== UNKNOWN_OWNER ? slot.limitsOwner : null
}

/**
 * Whether the account changed since `epoch`, when a read began, so its answer or failure is another
 * account's. The refresh it belongs to then reads again.
 */
export function readForOther(slot: Slot, epoch: number): boolean {
  if (slot.accountEpoch === epoch) return false
  slot.limitsReadVoid = true
  return true
}

/** Runs `read`, again when the account changed under it and voided its answer. */
export async function readForCurrentAccount(
  slot: Slot,
  read: () => Promise<void>,
  ended: () => boolean,
): Promise<void> {
  for (let reads = 0; reads < SWITCH_READS; reads++) {
    slot.limitsReadVoid = false
    await read()
    if (!slot.limitsReadVoid || slot.signIn === 'required' || ended()) return
  }
}

/**
 * Whether the running process may still hold the sign-in from before a switch: a busy turn keeps
 * its process until it ends, and that process goes on reporting the old account's limits.
 */
export function runsOnOldAccount(slot: Slot): boolean {
  if (slot.def.id === 'antigravity' || slot.def.id === 'claude-code') {
    return slot.accountEpoch !== slot.runEpoch
  }
  if (slot.def.id === 'codex') {
    return slot.codexRestartPending && slot.accountEpoch !== slot.runEpoch
  }
  return false
}

/**
 * The running process itself is signed in to the new account. A turn that still runs in it is not,
 * so with one the process counts as the old account's until it is replaced.
 */
export function processMoved(slot: Slot, hooks: AgentSessionHooks): void {
  if (busySessionCount(slot, hooks) === 0) slot.runEpoch = slot.accountEpoch
}

/** Whether to say that the limits of the account just switched to are being read. */
export function limitsPending(slot: Slot): boolean {
  return (
    slot.limitsPending &&
    slot.limits.size === 0 &&
    slot.balances.length === 0 &&
    slot.limitsError === null &&
    slot.agyLimitsReason === null &&
    slot.signIn === 'signed-in'
  )
}

/**
 * Whether a read ended only because the harness's own token is due for renewal. That is no
 * failure: what was read before stays, with its time, until the harness runs and renews it.
 */
export function awaitsRun(slot: Slot, error: unknown, now: number): boolean {
  if (!(error instanceof RenewalDueError)) return false
  slot.limitsReadAt = now
  slot.limitsAwaitRun = true
  return true
}
