import { create } from 'zustand'

const MAX_TRACKED_TURNS = 512

interface TurnStepsExpandedStore {
  overrides: Record<string, boolean>
}

export const useTurnStepsExpandedStore = create<TurnStepsExpandedStore>()(() => ({
  overrides: {},
}))

export function turnStepsOverrideKey(sessionId: string, itemKey: string): string {
  return `${sessionId}\0${itemKey}`
}

/** Persists a user's manual expand/collapse choice for a turn across re-renders and virtualization. */
export function setTurnStepsExpanded(sessionId: string, itemKey: string, expanded: boolean): void {
  const fullKey = turnStepsOverrideKey(sessionId, itemKey)
  useTurnStepsExpandedStore.setState((state) => {
    if (state.overrides[fullKey] === expanded) return state
    const next = { ...state.overrides, [fullKey]: expanded }
    const keys = Object.keys(next)
    if (keys.length > MAX_TRACKED_TURNS) {
      const overflow = keys.length - MAX_TRACKED_TURNS
      for (let i = 0; i < overflow; i++) {
        delete next[keys[i]!]
      }
    }
    return { overrides: next }
  })
}

/** Clears saved manual overrides for one session. */
export function clearSessionTurnStepsExpanded(sessionId: string): void {
  const prefix = `${sessionId}\0`
  useTurnStepsExpandedStore.setState((state) => {
    let changed = false
    const next: Record<string, boolean> = {}
    for (const [key, value] of Object.entries(state.overrides)) {
      if (key.startsWith(prefix)) changed = true
      else next[key] = value
    }
    return changed ? { overrides: next } : state
  })
}

/** Clears all saved manual expand/collapse overrides across sessions. */
export function resetTurnStepsExpanded(): void {
  useTurnStepsExpandedStore.setState((state) =>
    Object.keys(state.overrides).length === 0 ? state : { overrides: {} },
  )
}

export function useTurnStepsManualOpen(sessionId: string, itemKey: string): boolean | undefined {
  const fullKey = turnStepsOverrideKey(sessionId, itemKey)
  return useTurnStepsExpandedStore((s) => s.overrides[fullKey])
}

/**
 * Resolves whether an auto-collapsed turn summary is currently expanded.
 * A new find/search reveal opens the turn immediately; otherwise any manual click takes precedence
 * over the default collapsed state.
 */
export function resolveTurnStepsOpen(
  manualOpen: boolean | undefined,
  revealNonce: number,
  dismissedRevealNonce: number,
): boolean {
  if (revealNonce > dismissedRevealNonce) return true
  return manualOpen ?? false
}
