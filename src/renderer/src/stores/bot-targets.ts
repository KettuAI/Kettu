// Per-home target host state helpers for `useBotsStore`, ensuring another host's cached targets
// are never read or returned across host switches.

import type { BotHostTarget } from '@shared/bots'
import { errorMessage, hostAt } from '@renderer/lib/host'

export type BotTargetsStatus = 'idle' | 'loading' | 'loaded' | 'error'

export interface BotTargetsFetchState {
  home: string | null
  status: BotTargetsStatus
  error: string | null
}

export interface BotTargetsSnapshot {
  targets: BotHostTarget[]
  loading: boolean
  error: string | null
}

export interface BotsTargetsSlice {
  targets: BotHostTarget[]
  targetsHome: string | null
  targetsState: BotTargetsFetchState
}

export const NO_BOT_TARGETS: BotHostTarget[] = []

export const INITIAL_BOT_TARGETS_STATE: BotTargetsFetchState = {
  home: null,
  status: 'idle',
  error: null,
}

/** Returns cached targets only when they were fetched from `home`; empty otherwise. */
export function selectBotTargets(
  state: Pick<BotsTargetsSlice, 'targets' | 'targetsHome'>,
  home: string | null,
): BotHostTarget[] {
  return (state.targetsHome ?? null) === home ? state.targets : NO_BOT_TARGETS
}

/**
 * Resolves the targets list plus loading/error flags for `home`. When the store holds another
 * host's targets (or has not started loading `home` yet), reports an empty loading state.
 */
export function selectBotTargetsSnapshot(
  state: Pick<BotsTargetsSlice, 'targets' | 'targetsHome' | 'targetsState'>,
  home: string | null,
): BotTargetsSnapshot {
  const targets = selectBotTargets(state, home)
  const req = state.targetsState ?? INITIAL_BOT_TARGETS_STATE
  if ((state.targetsHome ?? null) !== home) {
    return { targets: NO_BOT_TARGETS, loading: true, error: null }
  }
  if (req.home !== home) {
    if (targets.length > 0) return { targets, loading: false, error: null }
    return { targets: NO_BOT_TARGETS, loading: true, error: null }
  }
  if (req.status === 'loading') return { targets, loading: true, error: null }
  if (req.status === 'error') return { targets, loading: false, error: req.error }
  if (req.status === 'loaded' || targets.length > 0) {
    return { targets, loading: false, error: null }
  }
  return { targets: NO_BOT_TARGETS, loading: true, error: null }
}

/** Store patch when starting a `bots.listTargets` fetch for `home`. */
export function botTargetsStartPatch(
  state: Pick<BotsTargetsSlice, 'targets' | 'targetsHome'>,
  home: string | null,
): Partial<BotsTargetsSlice> {
  const sameHome = (state.targetsHome ?? null) === home
  return {
    targetsState: { home, status: 'loading', error: null },
    ...(sameHome ? {} : { targets: NO_BOT_TARGETS, targetsHome: home }),
  }
}

/** Store patch when `bots.listTargets` for `home` succeeds. */
export function botTargetsLoadedPatch(
  home: string | null,
  targets: BotHostTarget[],
): BotsTargetsSlice {
  return {
    targets,
    targetsHome: home,
    targetsState: { home, status: 'loaded', error: null },
  }
}

/**
 * Store patch when `bots.listTargets` for `home` fails. Keeps previously cached targets only if
 * they belong to the same `home`; clears stale targets from any other host.
 */
export function botTargetsFailedPatch(
  state: Pick<BotsTargetsSlice, 'targets' | 'targetsHome'>,
  home: string | null,
  error: string,
): Partial<BotsTargetsSlice> {
  const sameHome = (state.targetsHome ?? null) === home
  return {
    targetsState: { home, status: 'error', error },
    ...(sameHome ? {} : { targets: NO_BOT_TARGETS, targetsHome: home }),
  }
}

/** Updates cached target display names in place when `home` matches `state.targetsHome`. */
export function syncBotTargetNames(
  state: Pick<BotsTargetsSlice, 'targets' | 'targetsHome'>,
  home: string | null,
  names: ReadonlyMap<string | null, string>,
): Partial<BotsTargetsSlice> | null {
  if (state.targetsHome !== home || state.targets.length === 0) return null
  let changed = false
  const next = state.targets.map((target) => {
    const updated = names.get(target.hostId)?.trim()
    if (!updated || updated === target.name) return target
    changed = true
    return { ...target, name: updated }
  })
  return changed ? { targets: next } : null
}

let targetsSeq = 0

/**
 * Reads target hosts from `home`, guarding both store state and return values against cross-host
 * leaks on failure or out-of-order responses.
 */
export async function refreshBotTargets(
  set: (
    partial: Partial<BotsTargetsSlice> | ((state: BotsTargetsSlice) => Partial<BotsTargetsSlice>),
  ) => void,
  get: () => BotsTargetsSlice,
  home: string | null = null,
  options?: { force?: boolean },
): Promise<BotHostTarget[]> {
  const seq = ++targetsSeq
  set((state) => botTargetsStartPatch(state, home))
  try {
    const res = await hostAt(home, 'bots.listTargets', options?.force ? { force: true } : undefined)
    // Lazy-load `./hosts` so importing `stores/bots` in Node unit tests does not pull in
    // `@renderer/lib/platform` (which reads `window.kettu.platform` at module load).
    const { resolveHostLabel } = await import('./hosts')
    const targets = res.targets.map((target) => ({
      ...target,
      name: resolveHostLabel(target.hostId, target.name, { homeHostId: home }),
    }))
    if (seq === targetsSeq) set(botTargetsLoadedPatch(home, targets))
    return targets
  } catch (error) {
    const message = errorMessage(error)
    if (seq === targetsSeq) set((state) => botTargetsFailedPatch(state, home, message))
    return selectBotTargets(get(), home)
  }
}
