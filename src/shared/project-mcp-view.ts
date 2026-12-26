// Pure project-centric MCP model: classifies Kettu-managed library servers for one project,
// reverse-edits per-server `projects` scope rules, and merges them with project-declared servers
// (`.mcp.json`, etc.) and `#4367` folder consent status. The rule itself is in `project-scope`.

import type { MarketServer } from './marketplace'
import type { ProjectConfigConsentStatus } from './project-config-consent'
import {
  projectItemState,
  sortedForProject,
  toggledForProject,
  type ProjectItemScope,
  type ProjectItemState,
} from './project-scope'

/** Authorization state of a single project-declared MCP server (from `.mcp.json`, etc.). */
export type ProjectDeclaredMcpConsent = 'allowed' | 'skipped' | 'pending'

/** One MCP server declared in a project folder's own config files (read-only in Edit project). */
export interface ProjectDeclaredMcpServer {
  name: string
  /** Sanitized command or URL; never carries env or header secret values. */
  target: string
  /** Config file paths relative to the project folder (e.g. `.mcp.json`). */
  files: string[]
  /** Absolute host path to the primary config file declaring this server. */
  filePath: string
  /** Recorded project-config authorization status for this server in the project folder. */
  consent: ProjectDeclaredMcpConsent
}

/** Result of `projects.mcp`: project-declared MCP servers and folder authorization summary. */
export interface ProjectMcpOverview {
  /** Canonical folder key used by `projectConfig.allow` and `projectConfig.reset`. */
  folder: string
  /** Servers declared in the project folder's own files (`.mcp.json`, etc.). */
  declared: ProjectDeclaredMcpServer[]
  /** Aggregate project-config consent status for this folder, or null when none is recorded. */
  consentStatus: ProjectConfigConsentStatus | null
}

/** How one project sees a Kettu-managed library server; see `ProjectItemScope`. */
export type ProjectManagedMcpScope = ProjectItemScope

export interface ProjectManagedMcpItem extends ProjectItemState {
  server: MarketServer
}

export interface ProjectMcpSummary {
  managed: ProjectManagedMcpItem[]
  declared: ProjectDeclaredMcpServer[]
  /** Active Kettu-managed servers plus authorized project-declared servers. */
  activeCount: number
  hasSkippedDeclared: boolean
  hasPendingDeclared: boolean
}

/** Classifies a Kettu-managed server's effective scope and active state for `projectPath`. */
export function classifyManagedServerForProject(
  server: MarketServer,
  projectPath: string,
  options?: { pluginDisabled?: boolean },
): ProjectManagedMcpItem {
  return { server, ...projectItemState(server, projectPath, options) }
}

/** Turns a server on or off for one project; one that is off for everyone is returned as it is. */
export function toggleServerForProject(
  server: MarketServer,
  projectPath: string,
  enabled: boolean,
): MarketServer {
  return toggledForProject(server, projectPath, enabled)
}

/** Short label for the primary config file declaring a project MCP server. */
export function declaredSourceFileLabel(files: readonly string[]): string {
  const raw = files[0]?.trim()
  if (!raw) return '.mcp.json'
  const normalized = raw.replace(/\\/g, '/')
  return normalized.startsWith('./') ? normalized.slice(2) : normalized
}

const CONSENT_SORT_RANK: Readonly<Record<ProjectDeclaredMcpConsent, number>> = {
  allowed: 0,
  pending: 1,
  skipped: 2,
}

/**
 * Builds the sorted, merged MCP view for a single project.
 * Pass `pinnedManagedOrder` (captured when the dialog opens) to keep row positions stable while
 * the user flips switches live without rows jumping out from under the pointer.
 */
export function buildProjectMcpSummary(input: {
  servers: readonly MarketServer[]
  projectPath: string
  declared: readonly ProjectDeclaredMcpServer[]
  isPluginDisabled?: (serverId: string) => boolean
  pinnedManagedOrder?: readonly string[]
}): ProjectMcpSummary {
  const { servers, projectPath, isPluginDisabled, pinnedManagedOrder } = input
  const classified = servers.map((server) =>
    classifyManagedServerForProject(server, projectPath, {
      pluginDisabled: isPluginDisabled?.(server.id) ?? false,
    }),
  )

  const managed = sortedForProject(
    classified,
    ({ server }) => ({ id: server.id, title: server.title || server.name }),
    pinnedManagedOrder,
  )

  const declared = [...input.declared].sort((a, b) => {
    const rank = CONSENT_SORT_RANK[a.consent] - CONSENT_SORT_RANK[b.consent]
    if (rank !== 0) return rank
    const byName = a.name.toLocaleLowerCase().localeCompare(b.name.toLocaleLowerCase())
    if (byName !== 0) return byName
    return a.filePath.localeCompare(b.filePath)
  })

  const activeManaged = managed.filter((item) => item.active).length
  const allowedDeclared = declared.filter((item) => item.consent === 'allowed').length

  return {
    managed,
    declared,
    activeCount: activeManaged + allowedDeclared,
    hasSkippedDeclared: declared.some((item) => item.consent === 'skipped'),
    hasPendingDeclared: declared.some((item) => item.consent === 'pending'),
  }
}
