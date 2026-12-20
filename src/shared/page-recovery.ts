/**
 * URL hash appended by main's page recovery when reloading a window whose renderer process died.
 * The renderer consumes it on bootstrap to skip auto-restoring the last session/split layout so a
 * crashing session cannot trap the window in an immediate crash-reload loop.
 */
export const PAGE_RECOVERY_HASH = 'page-recovery'

export interface PageRecoveryLocationLike {
  readonly hash: string
  readonly pathname: string
  readonly search: string
}

export interface PageRecoveryHistoryLike {
  replaceState(data: unknown, unused: string, url?: string | URL | null): void
}

/** Whether a URL hash marks a crash-recovery reload triggered by the main process. */
export function isPageRecoveryHash(hash: string): boolean {
  return hash === `#${PAGE_RECOVERY_HASH}` || hash === PAGE_RECOVERY_HASH
}

/**
 * Checks whether the current page load came from main's renderer crash recovery and clears the
 * one-shot hash marker so subsequent manual reloads behave normally.
 */
export function consumePageRecoveryHash(
  loc: PageRecoveryLocationLike | undefined,
  hist?: PageRecoveryHistoryLike,
): boolean {
  if (!loc || !isPageRecoveryHash(loc.hash)) return false
  try {
    hist?.replaceState(null, '', `${loc.pathname}${loc.search}`)
  } catch {
    // Ignore history restrictions in opaque or test environments.
  }
  return true
}
