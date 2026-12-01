import type { Project } from '@shared/agent-host'
import { hostOfPath } from '@renderer/lib/host-paths'
import type { OtherHost } from '@renderer/stores/hosts'

// The values of the No project and Open project... items, which no project's path can take.
export const NO_PROJECT = '\0no-project'
export const OPEN_PROJECT = '\0open-project'
// Open project on <host>..., followed by the host's id.
export const OPEN_ON = '\0open-on:'

export interface ProjectGroup {
  value: 'none' | 'recent' | 'open' | `host:${string}`
  /** With other hosts added, the host of a group of projects, null being this computer. */
  hostId?: string | null
  items: string[]
}

/**
 * The groups of the menu: No project, the projects, by host once there are others, and Open. With
 * `scope`, one host's projects alone (null being this computer), including No project on that host.
 */
export function projectGroups(
  projects: readonly Project[],
  hosts: readonly OtherHost[],
  scope?: string | null,
): ProjectGroup[] {
  if (scope !== undefined) {
    const online = hosts.some((h) => h.id === scope && h.connection.state === 'online')
    const scoped: ProjectGroup[] = [
      { value: 'none' as const, items: [NO_PROJECT] },
      {
        value: 'recent',
        items: projects.filter((p) => hostOfPath(p.path) === scope).map((p) => p.path),
      },
      {
        value: 'open',
        items: scope === null ? [OPEN_PROJECT] : online ? [`${OPEN_ON}${scope}`] : [],
      },
    ]
    return scoped.filter((group) => group.items.length > 0)
  }
  if (hosts.length === 0) {
    return [
      { value: 'none', items: [NO_PROJECT] },
      { value: 'recent', items: projects.map((p) => p.path) },
      { value: 'open', items: [OPEN_PROJECT] },
    ]
  }
  const of = (hostId: string | null) =>
    projects.filter((p) => hostOfPath(p.path) === hostId).map((p) => p.path)
  const byHost: ProjectGroup[] = [
    { value: 'host:', hostId: null, items: of(null) },
    ...hosts.map((h): ProjectGroup => ({ value: `host:${h.id}`, hostId: h.id, items: of(h.id) })),
  ]
  return [
    { value: 'none', items: [NO_PROJECT] },
    ...byHost.filter((group) => group.items.length > 0),
    {
      value: 'open',
      items: [
        OPEN_PROJECT,
        ...hosts.filter((h) => h.connection.state === 'online').map((h) => `${OPEN_ON}${h.id}`),
      ],
    },
  ]
}
