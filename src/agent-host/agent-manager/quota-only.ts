// A process started only to read an agent's quota ends soon after the answer. It holds no session,
// so nothing is lost with it. Whatever else asks for the process keeps it: `ensureReady` takes the
// mark off, and the usual idle time applies from then on as it does to every other process.

import type { AgentManagerDeps, AgentSessionHooks } from './deps'
import { liveSessionCount } from './hidden-activity'
import { inFlightRefreshes } from './prepare-remove'
import type { Slot } from './slot'

/** A session often starts right after its agent's quota was checked, and finds the process here. */
const LINGER_MS = 10_000

interface QuotaOnlyHost {
  readonly deps: Pick<AgentManagerDeps, 'diagnostics'>
  stopped(): boolean
  hooks(): AgentSessionHooks
  stopProcess(slot: Slot): Promise<void>
}

/** Whether something still waits for an answer of the process, or is about to use it. */
function wanted(slot: Slot, hooks: AgentSessionHooks): boolean {
  return (
    liveSessionCount(slot, hooks) > 0 ||
    slot.openings.size > 0 ||
    slot.limitsRun !== null ||
    inFlightRefreshes(slot).length > 0 ||
    slot.optionsRefreshPending ||
    slot.signInAbort !== null ||
    slot.def.external?.keepRunning() === true
  )
}

/** Ends the process after an answer, unless it was started for more than the quota. */
export function endQuotaOnly(slot: Slot, host: QuotaOnlyHost): void {
  const { runtime } = slot
  // A run without a process of its own holds nothing to give back.
  if (!slot.quotaOnly || !runtime || slot.launched?.pid == null) return
  if (slot.quotaOnlyTimer) clearTimeout(slot.quotaOnlyTimer)
  slot.quotaOnlyTimer = setTimeout(() => {
    slot.quotaOnlyTimer = null
    if (!slot.quotaOnly || slot.runtime !== runtime || host.stopped()) return
    // The usual idle stop still ends a process that something keeps wanting.
    if (wanted(slot, host.hooks())) return endQuotaOnly(slot, host)
    host.deps.diagnostics.event(slot.id, 'idle stop', 'only read its quota')
    void host.stopProcess(slot)
  }, LINGER_MS)
  slot.quotaOnlyTimer.unref?.()
}
