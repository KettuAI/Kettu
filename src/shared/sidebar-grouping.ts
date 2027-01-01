// How the sidebar arranges the sessions: by their projects, or across the projects by state.

export const SIDEBAR_GROUPINGS = ['project', 'status'] as const

export type SidebarGrouping = (typeof SIDEBAR_GROUPINGS)[number]

/** A stored grouping, by project when it is missing or unknown. */
export function readSidebarGrouping(value: unknown): SidebarGrouping {
  return value === 'status' ? 'status' : 'project'
}
