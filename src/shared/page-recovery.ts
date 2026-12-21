/**
 * URL hash appended by main's page recovery when reloading a window whose renderer process died.
 * The renderer consumes it on bootstrap to skip auto-restoring the last session/split layout so a
 * crashing session cannot trap the window in an immediate crash-reload loop.
 */
export const PAGE_RECOVERY_HASH = 'page-recovery'

/**
 * One-shot CLI flag passed when relaunching from main's repeated-crash prompt so the restarted app
 * opens its first window with `PAGE_RECOVERY_HASH` instead of immediately restoring the crashing
 * session again.
 */
export const PAGE_RECOVERY_ARG = '--page-recovery'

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

/** Whether process arguments request a one-shot page-crash recovery launch. */
export function hasPageRecoveryFlag(argv: readonly string[]): boolean {
  for (const arg of argv) {
    if (arg === '--') break
    if (arg === PAGE_RECOVERY_ARG) return true
    if (arg.startsWith(`${PAGE_RECOVERY_ARG}=`)) {
      const value = arg.slice(arg.indexOf('=') + 1).toLowerCase()
      if (value !== '0' && value !== 'false' && value !== 'off' && value !== '') return true
    }
  }
  return false
}

/** Strips any `--page-recovery` switch before `--` so relaunches stay one-shot. */
export function stripPageRecoveryFlags(argv: readonly string[]): string[] {
  const result: string[] = []
  let afterSeparator = false
  for (const arg of argv) {
    if (!afterSeparator && arg === '--') {
      afterSeparator = true
      result.push(arg)
      continue
    }
    if (!afterSeparator && (arg === PAGE_RECOVERY_ARG || arg.startsWith(`${PAGE_RECOVERY_ARG}=`))) {
      continue
    }
    result.push(arg)
  }
  return result
}

/** Returns relaunch arguments carrying a single one-shot `--page-recovery` switch before `--`. */
export function withPageRecoveryFlag(args: readonly string[]): string[] {
  const cleaned = stripPageRecoveryFlags(args)
  const separator = cleaned.indexOf('--')
  if (separator === -1) return [...cleaned, PAGE_RECOVERY_ARG]
  return [...cleaned.slice(0, separator), PAGE_RECOVERY_ARG, ...cleaned.slice(separator)]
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
