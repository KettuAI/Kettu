// Pure project-centric MCP model: classifies Kettu-managed library servers for one project,
// reverse-edits per-server `projects` scope rules, and merges them with project-declared servers
// (`.mcp.json`, etc.) and `#4367` folder consent status.

import type { MarketServer } from './marketplace'
import { servedInProject } from './mcp-insight'
import { switched } from './mcp-switch'
import type { ProjectConfigConsentStatus } from './project-config-consent'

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

/**
 * Effective scope and status of a Kettu-managed library MCP server when viewed from one project:
 * - `global`: active via all-projects (or `except` other projects) scope
 * - `only-this`: active and scoped solely to this project
 * - `only-selected`: active and scoped to a specific project list that includes this project
 * - `disabled-project`: enabled globally, but excluded or not selected for this project
 * - `disabled-global`: disabled globally or by its parent plugin
 */
export type ProjectManagedMcpScope =
  'global' | 'only-this' | 'only-selected' | 'disabled-project' | 'disabled-global'

export interface ProjectManagedMcpItem {
  server: MarketServer
  /** Whether sessions in this project will receive this server. */
  active: boolean
  scope: ProjectManagedMcpScope
  /** Whether the per-project switch can be toggled without altering global server state. */
  canToggle: boolean
  /** True when the server comes from a plugin that is currently turned off. */
  pluginDisabled: boolean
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
  const pluginDisabled = options?.pluginDisabled === true
  if (!server.on || pluginDisabled) {
    return {
      server,
      active: false,
      scope: 'disabled-global',
      canToggle: false,
      pluginDisabled,
    }
  }
  const active = servedInProject(server.projects, projectPath)
  if (!active) {
    return {
      server,
      active: false,
      scope: 'disabled-project',
      canToggle: true,
      pluginDisabled: false,
    }
  }
  if (server.projects?.mode === 'only') {
    const uniqueCount = new Set(server.projects.paths).size
    return {
      server,
      active: true,
      scope: uniqueCount === 1 ? 'only-this' : 'only-selected',
      canToggle: true,
      pluginDisabled: false,
    }
  }
  return {
    server,
    active: true,
    scope: 'global',
    canToggle: true,
    pluginDisabled: false,
  }
}

/**
 * Reverse-edits a Kettu-managed server's `projects` scope rule so it is enabled or disabled for
 * `projectPath`, reusing the canonical `mcp-switch` transition rules:
 * - Global (`undefined`) -> off: `{ mode: 'except', paths: [projectPath] }`
 * - `except` -> on: removes `projectPath` (and drops `projects` when no exclusions remain)
 * - `except` -> off: appends `projectPath`
 * - `only` -> on / off: adds or removes `projectPath`
 *
 * Servers turned off globally (`on: false`) are returned unchanged so toggling inside one project
 * never implicitly activates a globally disabled server for other projects.
 */
export function toggleServerForProject(
  server: MarketServer,
  projectPath: string,
  enabled: boolean,
): MarketServer {
  if (!server.on) return server
  return switched(server, { kind: 'project', path: projectPath }, enabled, [])
}

/** Short label for the primary config file declaring a project MCP server. */
export function declaredSourceFileLabel(files: readonly string[]): string {
  const raw = files[0]?.trim()
  if (!raw) return '.mcp.json'
  const normalized = raw.replace(/\\/g, '/')
  return normalized.startsWith('./') ? normalized.slice(2) : normalized
}

const SCOPE_SORT_RANK: Readonly<Record<ProjectManagedMcpScope, number>> = {
  global: 0,
  'only-this': 0,
  'only-selected': 0,
  'disabled-project': 1,
  'disabled-global': 2,
}

const CONSENT_SORT_RANK: Readonly<Record<ProjectDeclaredMcpConsent, number>> = {
  allowed: 0,
  pending: 1,
  skipped: 2,
}

function compareManagedDefault(a: ProjectManagedMcpItem, b: ProjectManagedMcpItem): number {
  const rank = SCOPE_SORT_RANK[a.scope] - SCOPE_SORT_RANK[b.scope]
  if (rank !== 0) return rank
  const aLabel = (a.server.title || a.server.name).toLocaleLowerCase()
  const bLabel = (b.server.title || b.server.name).toLocaleLowerCase()
  const byLabel = aLabel.localeCompare(bLabel)
  if (byLabel !== 0) return byLabel
  return a.server.id.localeCompare(b.server.id)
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

  let managed: ProjectManagedMcpItem[]
  if (pinnedManagedOrder && pinnedManagedOrder.length > 0) {
    const rank = new Map(pinnedManagedOrder.map((id, index) => [id, index]))
    managed = [...classified].sort((a, b) => {
      const aRank = rank.get(a.server.id)
      const bRank = rank.get(b.server.id)
      if (aRank !== undefined && bRank !== undefined) return aRank - bRank
      if (aRank !== undefined) return -1
      if (bRank !== undefined) return 1
      return compareManagedDefault(a, b)
    })
  } else {
    managed = [...classified].sort(compareManagedDefault)
  }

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
