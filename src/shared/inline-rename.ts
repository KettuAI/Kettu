// Commit guard for inline defaultValue rename fields so leaving an untouched input never writes
// the stale opening title back over a title that updated in the background (such as auto-title).

export type InlineRenameCommit =
  { readonly commit: true; readonly value: string } | { readonly commit: false }

export interface ResolveInlineRenameInput {
  /** Raw input value on submit/blur, or null when cancelled (for example Escape). */
  readonly value: string | null
  /** Title displayed in the field when editing started. */
  readonly openedWith: string
  /** Latest live title when committing, which may have changed while the field stayed open. */
  readonly current: string
  /** Whether an empty trimmed value is a valid commit (for example resetting to auto-title). */
  readonly allowEmpty?: boolean
}

export function resolveInlineRenameValue(input: ResolveInlineRenameInput): InlineRenameCommit {
  if (input.value === null) return { commit: false }
  const trimmed = input.value.trim()
  if (!input.allowEmpty && trimmed === '') return { commit: false }
  if (trimmed === input.openedWith.trim() || trimmed === input.current.trim()) {
    return { commit: false }
  }
  return { commit: true, value: trimmed }
}
