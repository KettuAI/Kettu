// Pure aggregation helpers for items discovered in external agents (MCP servers and skills).

import type { AgentId } from '@shared/agents'
import type { AgentOwnSkill, MarketSkill } from '@shared/marketplace'
import type { McpDiscovery, McpDiscoveryRow } from '@shared/mcp-discovery'
import { homeShort, parentPath } from './model'

export interface ExternalSkillCandidate {
  key: string
  path: string
  folder: string
  folderShort: string
  name: string
  description: string
  agents: AgentId[]
}

export interface ExternalMcpCandidate {
  key: string
  row: McpDiscoveryRow
  needsReview: boolean
  sourcesLabel: string
}

export interface AgentImportSummary {
  mcp: ExternalMcpCandidate[]
  skills: ExternalSkillCandidate[]
  total: number
  sourceNames: string[]
}

/** Merge external agent skills by path, skipping plugin-owned or already-managed skill names. */
export function collectExternalSkills(
  own: readonly AgentOwnSkill[] | undefined,
  keptSkills: readonly MarketSkill[],
): ExternalSkillCandidate[] {
  if (!own || own.length === 0) return []
  const keptNames = new Set(keptSkills.map((skill) => skill.name))
  const byPath = new Map<string, ExternalSkillCandidate>()
  for (const item of own) {
    if (item.plugin) continue
    if (keptNames.has(item.name)) continue
    const existing = byPath.get(item.path)
    if (existing) {
      if (!existing.agents.includes(item.agentId)) existing.agents.push(item.agentId)
      continue
    }
    const skillDir = item.path.replace(/[/\\]SKILL\.md$/i, '')
    const container = parentPath(skillDir) || skillDir
    byPath.set(item.path, {
      key: `skill:${item.path}`,
      path: item.path,
      folder: skillDir,
      folderShort: homeShort(container),
      name: item.name,
      description: item.description,
      agents: [item.agentId],
    })
  }
  return [...byPath.values()].sort((a, b) => a.name.localeCompare(b.name))
}

/** Collect unimported external MCP servers and skills together with the agent names they came from. */
export function buildAgentImportSummary(
  discovery: McpDiscovery | null,
  ownSkills: readonly AgentOwnSkill[] | undefined,
  keptSkills: readonly MarketSkill[],
  agentName: (id: AgentId) => string,
  projectLabel: string,
  locale: string,
): AgentImportSummary {
  const listFormat = new Intl.ListFormat(locale, { type: 'conjunction' })
  const sourceNames = new Set<string>()
  const mcp: ExternalMcpCandidate[] = []

  for (const row of discovery?.servers ?? []) {
    const actionable =
      row.existing.length === 0 ||
      (row.differentKeys.length > 0 && row.sources.some((source) => !source.imported))
    if (!actionable) continue
    const rowSources = [
      ...new Set(
        row.sources.map((source) =>
          source.agentId ? agentName(source.agentId) : (source.app ?? projectLabel),
        ),
      ),
    ]
    for (const name of rowSources) sourceNames.add(name)
    const needsReview =
      row.existing.length > 0 || row.differentKeys.length > 0 || row.nameConflict === true
    mcp.push({
      key: `mcp:${row.id}`,
      row,
      needsReview,
      sourcesLabel: listFormat.format(rowSources),
    })
  }

  const skills = collectExternalSkills(ownSkills, keptSkills)
  for (const skill of skills) {
    for (const id of skill.agents) sourceNames.add(agentName(id))
  }

  return {
    mcp,
    skills,
    total: mcp.length + skills.length,
    sourceNames: [...sourceNames],
  }
}

export function formatSourceList(names: readonly string[], locale: string): string {
  if (names.length === 0) return ''
  return new Intl.ListFormat(locale, { type: 'conjunction' }).format(names.slice(0, 4))
}
