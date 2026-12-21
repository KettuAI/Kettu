/**
 * Whether the sidebar renders per-computer host headings: two or more hosts shown in the By computer
 * arrangement. The Flat arrangement and a single shown host have none.
 */
export function hasMultiHostHeadings(
  hosts: readonly (string | null)[] | null | undefined,
  flat = false,
): boolean {
  return !flat && (hosts?.length ?? 0) > 1
}

/** Whether pinned items sit under each host's heading rather than together above the projects. */
export function pinsUnderHostHeadings(
  hosts: readonly (string | null)[] | null | undefined,
  flat: boolean | undefined,
): boolean {
  return hasMultiHostHeadings(hosts, Boolean(flat))
}
