/** Minimal row shape needed to decide whether a profile menu keeps a trailing column. */
export interface ProfileMenuEndRow {
  heading?: boolean
  control?: unknown
  checked?: boolean
  shortcut?: string
  submenu?: readonly unknown[]
}

export type ProfileMenuEndSlot = 'chevron' | 'check' | 'blank' | null

/**
 * Whether any action row in the list carries a check or submenu chevron, so non-shortcut rows
 * reserve that trailing column.
 */
export function profileMenuKeepsEnd(rows: readonly ProfileMenuEndRow[], nested: boolean): boolean {
  return rows.some(
    (r) =>
      !r.heading && !r.control && (r.checked !== undefined || (!nested && !!r.submenu?.length)),
  )
}

/**
 * Chooses what renders in a profile menu row's trailing 16px slot:
 * - submenu rows render the chevron;
 * - checked rows render the check;
 * - rows with neither a shortcut nor a submenu chevron keep the 16px `.ui-pmc__end` blank when
 *   `end` is true, so shortcuts end flush at the same right edge as submenu chevrons.
 */
export function profileMenuRowEndSlot({
  opens,
  checked,
  end,
  shortcut,
}: {
  opens: boolean
  checked?: boolean
  end: boolean
  shortcut?: string
}): ProfileMenuEndSlot {
  if (opens) return 'chevron'
  if (checked) return 'check'
  if (end && !shortcut) return 'blank'
  return null
}
