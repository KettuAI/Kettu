export type ToolCallCardStatus = 'running' | 'success' | 'error' | 'cancelled'
export type ToolCallChevronPlacement = 'after' | 'before'

export interface ToolCallCardHeadStateInput {
  /** True when the card has no collapsible body (`children === false`). */
  bodyless: boolean
  /** True when clicking a bodyless card performs a custom action (`onActivate` is set). */
  hasActivate: boolean
  status: ToolCallCardStatus
  chevron: ToolCallChevronPlacement
}

export interface ToolCallCardHeadState {
  /** True when the header button is non-interactive (no body and no activation handler). */
  inert: boolean
  /** True when a disclosure chevron should be rendered in the header. */
  showChevron: boolean
  /** True when clicking the header toggles inline expand/collapse rather than activating. */
  expandable: boolean
}

/**
 * Derives header interactivity and disclosure chevron visibility for `ToolCallCard`.
 *
 * - Expandable cards (`!bodyless`) always render the disclosure chevron and toggle inline.
 * - Bodyless clickable cards (`bodyless && hasActivate`, e.g. memory step navigation rows) stay
 *   interactive (`inert: false`) but never render a collapse chevron, avoiding the misleading
 *   impression that the row can expand inline.
 * - Inert bodyless cards (`bodyless && !hasActivate`) stay non-interactive (`inert: true`).
 *   Leading chevrons stay hidden on finished inert rows (so undoing a memory step does not pop in
 *   a chevron or shift layout), while running lone steps keep their leading chevron before details
 *   arrive and rail (`'after'`) rows keep their hidden trailing chevron slot for timestamp
 *   alignment.
 */
export function resolveToolCallCardHeadState({
  bodyless,
  hasActivate,
  status,
  chevron,
}: ToolCallCardHeadStateInput): ToolCallCardHeadState {
  const expandable = !bodyless
  const inert = bodyless && !hasActivate
  const showChevron = expandable
    ? true
    : hasActivate
      ? false
      : chevron === 'after' || status === 'running'
  return { inert, showChevron, expandable }
}
