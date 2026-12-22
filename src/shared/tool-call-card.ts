export type ToolCallChevronPlacement = 'after' | 'before'

export interface ToolCallCardHeadStateInput {
  /** True when the card has no collapsible body (`children === false`). */
  bodyless: boolean
  /** True when clicking a bodyless card performs a custom action (`onActivate` is set). */
  hasActivate: boolean
  chevron: ToolCallChevronPlacement
}

export interface ToolCallCardHeadState {
  /** True when the header button is non-interactive (no body and no activation handler). */
  inert: boolean
  /** `shown` for a card that opens inline, `reserved` for its empty place, `none` for neither. */
  chevronSlot: 'shown' | 'reserved' | 'none'
  /** True when clicking the header toggles inline expand/collapse rather than activating. */
  expandable: boolean
}

/**
 * Derives header interactivity and the disclosure chevron for `ToolCallCard`.
 *
 * - Expandable cards (`!bodyless`) show the chevron and toggle inline.
 * - Bodyless cards never show one, since nothing would open. They are inert unless they activate
 *   something else, such as a memory step that opens its entry.
 * - A leading chevron's place stays reserved on a bodyless card, so the words do not move when
 *   details arrive or the step ends. A trailing one's stays only on inert rail rows, for the
 *   alignment of their times.
 */
export function resolveToolCallCardHeadState({
  bodyless,
  hasActivate,
  chevron,
}: ToolCallCardHeadStateInput): ToolCallCardHeadState {
  const expandable = !bodyless
  const chevronSlot = expandable
    ? 'shown'
    : chevron === 'before' || !hasActivate
      ? 'reserved'
      : 'none'
  return { inert: bodyless && !hasActivate, chevronSlot, expandable }
}
