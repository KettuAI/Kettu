// Pure comparison and completion rules for in-memory creation form drafts (New Bot, New routine,
// New workflow). Keeps newer drafts untouched when an earlier create request settles late.

/** Deep structural equality for plain in-memory form drafts (primitives, arrays, plain objects). */
export function sameFormDraft(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false
    for (let i = 0; i < a.length; i++) {
      if (!sameFormDraft(a[i], b[i])) return false
    }
    return true
  }
  const left = a as Record<string, unknown>
  const right = b as Record<string, unknown>
  const leftKeys = Object.keys(left).filter((key) => left[key] !== undefined)
  const rightKeys = Object.keys(right).filter((key) => right[key] !== undefined)
  if (leftKeys.length !== rightKeys.length) return false
  for (const key of leftKeys) {
    if (!Object.hasOwn(right, key) || !sameFormDraft(left[key], right[key])) return false
  }
  return true
}

export interface CreateCompletionInput<T> {
  /** Whether the form instance that started the create request is still mounted on screen. */
  mounted: boolean
  /** Snapshot of the form values captured when the create request was submitted. */
  submitted: T
  /** Latest values held by the initiating form instance (only meaningful while `mounted`). */
  current: T
  /** Current draft stored under the form's draft key, or null when no draft is stored. */
  storedDraft: T | null
  /** Equality check for drafts; defaults to deep structural comparison via `sameFormDraft`. */
  matches?: (a: T, b: T) => boolean
}

export interface CreateCompletionDecision {
  /** True only when a stored draft exists and still matches the submitted values. */
  clearStoredDraft: boolean
  /** True only when the initiating form is still on screen and unchanged since submission. */
  navigate: boolean
}

/**
 * Decides whether a completed create request may clear the stored draft and navigate to the newly
 * created item, or must keep a newer draft and notify with an Open action instead.
 */
export function resolveCreateCompletion<T>({
  mounted,
  submitted,
  current,
  storedDraft,
  matches = sameFormDraft,
}: CreateCompletionInput<T>): CreateCompletionDecision {
  const storedMatches = storedDraft !== null && matches(storedDraft, submitted)
  const storedChanged = storedDraft !== null && !storedMatches
  const currentMatches = matches(current, submitted)
  return {
    clearStoredDraft: storedMatches,
    navigate: mounted && currentMatches && !storedChanged,
  }
}
