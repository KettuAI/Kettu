// Whether removing a finished delivery's folder is worth another try.

/** Maximum consecutive failed delivery worktree cleanup attempts before automatic retries stop. */
export const DELIVERY_CLEANUP_MAX_RETRIES = 6

/** Maximum exponential backoff delay between failed delivery worktree cleanup retries. */
export const DELIVERY_CLEANUP_MAX_BACKOFF_MS = 24 * 60 * 60_000

const PERMANENT_CLEANUP_ERRNO = new Set(['EPERM', 'EACCES', 'ENOENT', 'ENOTDIR'])

const PERMANENT_CLEANUP_RE =
  /operation not permitted|permission denied|no such file or directory|not a git repository|is not a working tree|unable to read current working directory|cannot chdir to|does not exist/i

/** Classifies non-transient worktree/repo errors that should stop automatic cleanup retries immediately. */
export function isPermanentDeliveryCleanupError(error: unknown): boolean {
  if (error && typeof error === 'object') {
    const code = (error as NodeJS.ErrnoException).code
    if (typeof code === 'string' && PERMANENT_CLEANUP_ERRNO.has(code.toUpperCase())) return true
  }
  const message = error instanceof Error ? error.message : String(error)
  return PERMANENT_CLEANUP_RE.test(message)
}
