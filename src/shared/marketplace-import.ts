// Pure helpers for summarizing and selecting external agent MCP servers and skills to import.

import type { AgentId } from '@shared/agents'
import { resolveSkillName, type AgentOwnSkill, type MarketSkill } from '@shared/marketplace'
import type { McpDiscovery, McpDiscoveryRow } from '@shared/mcp-discovery'

export interface ExternalSkillCandidate {
  key: string
  path: string
  folder: string
  folderShort: string
  name: string
  /** The name it installs under; null when the user has to give one. */
  installName: string | null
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
  agentIds: AgentId[]
}

export interface ImportSelectionOverrides {
  unchecked: ReadonlySet<string>
  checkedExtra: ReadonlySet<string>
}

export interface ResolvedImportSelection {
  defaultSelected: Set<string>
  selectableKeys: string[]
  selectableKeySet: Set<string>
  selectableCount: number
  selectedMcp: ExternalMcpCandidate[]
  selectedSkills: ExternalSkillCandidate[]
  selectedCount: number
  allSelected: boolean
  showSelectionBar: boolean
}

/** Shorten standard macOS, Linux and Windows home directory prefixes to `~` for display. */
export function homeShort(path: string): string {
  return path.replace(
    /^(\/Users\/[^/]+|\/home\/[^/]+|\/root|[A-Za-z]:\\Users\\[^\\]+)(?=[\\/]|$)/,
    '~',
  )
}

/** Return the containing folder of a POSIX or Windows path. */
export function parentPath(path: string): string {
  return path.slice(0, Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\')))
}

/** The last part of a POSIX or Windows path. */
function folderName(path: string): string {
  return path.slice(Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\')) + 1)
}

/** Merge external agent skills by directory, skipping plugin-owned or already-managed skill names. */
export function collectExternalSkills(
  own: readonly AgentOwnSkill[] | undefined,
  keptSkills: readonly MarketSkill[],
): ExternalSkillCandidate[] {
  if (!own || own.length === 0) return []
  const keptNames = new Set(keptSkills.map((skill) => skill.name))
  const keptShown = new Set(keptSkills.flatMap((skill) => skill.displayName ?? []))
  const byDir = new Map<string, ExternalSkillCandidate>()
  for (const item of own) {
    if (item.plugin) continue
    if (keptNames.has(item.name)) continue
    const skillDir = item.path.replace(/[/\\]SKILL\.md$/i, '').replace(/[/\\]+$/, '')
    const existing = byDir.get(skillDir)
    if (existing) {
      if (!existing.agents.includes(item.agentId)) existing.agents.push(item.agentId)
      continue
    }
    const { name: installName, displayName } = resolveSkillName(item.name, folderName(skillDir))
    if (displayName !== null && keptShown.has(displayName)) continue
    const container = parentPath(skillDir) || skillDir
    byDir.set(skillDir, {
      key: `skill:${skillDir}`,
      path: item.path,
      folder: skillDir,
      folderShort: homeShort(container),
      name: item.name,
      installName,
      description: item.description,
      agents: [item.agentId],
    })
  }
  return [...byDir.values()].sort((a, b) => a.name.localeCompare(b.name))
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
  const agentIds = new Set<AgentId>()
  const mcp: ExternalMcpCandidate[] = []

  const actionableRows = (discovery?.servers ?? []).filter(
    (row) =>
      row.existing.length === 0 ||
      (row.differentKeys.length > 0 && row.sources.some((source) => !source.imported)),
  )
  const nameCounts = new Map<string, number>()
  for (const row of actionableRows) {
    const normalized = row.name.trim().toLowerCase()
    nameCounts.set(normalized, (nameCounts.get(normalized) ?? 0) + 1)
  }

  for (const row of actionableRows) {
    for (const source of row.sources) {
      if (source.agentId) agentIds.add(source.agentId)
    }
    const rowSources = [
      ...new Set(
        row.sources.map((source) =>
          source.agentId ? agentName(source.agentId) : (source.app ?? projectLabel),
        ),
      ),
    ]
    for (const name of rowSources) sourceNames.add(name)
    const duplicateName = (nameCounts.get(row.name.trim().toLowerCase()) ?? 0) > 1
    const needsReview =
      row.existing.length > 0 ||
      row.differentKeys.length > 0 ||
      row.nameConflict === true ||
      duplicateName
    mcp.push({
      key: `mcp:${row.id}`,
      row,
      needsReview,
      sourcesLabel: listFormat.format(rowSources),
    })
  }

  const skills = collectExternalSkills(ownSkills, keptSkills)
  for (const skill of skills) {
    for (const id of skill.agents) {
      agentIds.add(id)
      sourceNames.add(agentName(id))
    }
  }

  return {
    mcp,
    skills,
    total: mcp.length + skills.length,
    sourceNames: [...sourceNames],
    agentIds: [...agentIds],
  }
}

export function formatSourceList(names: readonly string[], locale: string): string {
  if (names.length === 0) return ''
  return new Intl.ListFormat(locale, { type: 'conjunction' }).format(names.slice(0, 4))
}

export function createImportSelectionOverrides(): ImportSelectionOverrides {
  return {
    unchecked: new Set(),
    checkedExtra: new Set(),
  }
}

/** Collect keys that can be directly checked in the import dialog (skipping `needsReview` MCP items). */
export function collectSelectableImportKeys(
  summary: Pick<AgentImportSummary, 'mcp' | 'skills'>,
): string[] {
  const keys: string[] = []
  for (const item of summary.mcp) {
    if (!item.needsReview) keys.push(item.key)
  }
  for (const skill of summary.skills) {
    keys.push(skill.key)
  }
  return keys
}

/** Build the initial checked set: all non-review MCP servers and the first skill of each name. */
export function buildDefaultImportSelection(
  summary: Pick<AgentImportSummary, 'mcp' | 'skills'>,
): Set<string> {
  const keys = new Set<string>()
  for (const item of summary.mcp) {
    if (!item.needsReview) keys.add(item.key)
  }
  const seenSkillNames = new Set<string>()
  for (const item of summary.skills) {
    if (seenSkillNames.has(item.name)) continue
    seenSkillNames.add(item.name)
    keys.add(item.key)
  }
  return keys
}

export function isImportKeySelected(
  key: string,
  defaultSelected: ReadonlySet<string>,
  overrides: ImportSelectionOverrides,
): boolean {
  return defaultSelected.has(key) ? !overrides.unchecked.has(key) : overrides.checkedExtra.has(key)
}

function applyKeySelection(
  unchecked: Set<string>,
  checkedExtra: Set<string>,
  key: string,
  selected: boolean,
  defaultSelected: ReadonlySet<string>,
): void {
  if (defaultSelected.has(key)) {
    if (selected) unchecked.delete(key)
    else unchecked.add(key)
    checkedExtra.delete(key)
  } else {
    if (selected) checkedExtra.add(key)
    else checkedExtra.delete(key)
    unchecked.delete(key)
  }
}

/** Toggle one item; non-selectable keys (such as `needsReview` MCP rows) are ignored. */
export function toggleImportKey(
  overrides: ImportSelectionOverrides,
  key: string,
  selected: boolean,
  defaultSelected: ReadonlySet<string>,
  selectableKeySet?: ReadonlySet<string>,
): ImportSelectionOverrides {
  if (selectableKeySet && !selectableKeySet.has(key)) return overrides
  const unchecked = new Set(overrides.unchecked)
  const checkedExtra = new Set(overrides.checkedExtra)
  applyKeySelection(unchecked, checkedExtra, key, selected, defaultSelected)
  return { unchecked, checkedExtra }
}

/** Set every directly importable item to `selected`, leaving `needsReview` items untouched. */
export function setImportKeysSelected(
  overrides: ImportSelectionOverrides,
  selectableKeys: readonly string[],
  selected: boolean,
  defaultSelected: ReadonlySet<string>,
): ImportSelectionOverrides {
  if (selectableKeys.length === 0) return overrides
  const unchecked = new Set(overrides.unchecked)
  const checkedExtra = new Set(overrides.checkedExtra)
  for (const key of selectableKeys) {
    applyKeySelection(unchecked, checkedExtra, key, selected, defaultSelected)
  }
  return { unchecked, checkedExtra }
}

export function selectAllImportKeys(
  overrides: ImportSelectionOverrides,
  selectableKeys: readonly string[],
  defaultSelected: ReadonlySet<string>,
): ImportSelectionOverrides {
  return setImportKeysSelected(overrides, selectableKeys, true, defaultSelected)
}

export function deselectAllImportKeys(
  overrides: ImportSelectionOverrides,
  selectableKeys: readonly string[],
  defaultSelected: ReadonlySet<string>,
): ImportSelectionOverrides {
  return setImportKeysSelected(overrides, selectableKeys, false, defaultSelected)
}

/** Select all importable items if any are unchecked; otherwise clear all importable items. */
export function toggleAllImportKeys(
  overrides: ImportSelectionOverrides,
  selectableKeys: readonly string[],
  defaultSelected: ReadonlySet<string>,
): ImportSelectionOverrides {
  if (selectableKeys.length === 0) return overrides
  const allCurrentlySelected = selectableKeys.every((key) =>
    isImportKeySelected(key, defaultSelected, overrides),
  )
  return setImportKeysSelected(overrides, selectableKeys, !allCurrentlySelected, defaultSelected)
}

/** Invert the selection across all directly importable items, skipping disabled `needsReview` rows. */
export function invertImportSelection(
  overrides: ImportSelectionOverrides,
  selectableKeys: readonly string[],
  defaultSelected: ReadonlySet<string>,
): ImportSelectionOverrides {
  if (selectableKeys.length === 0) return overrides
  const unchecked = new Set(overrides.unchecked)
  const checkedExtra = new Set(overrides.checkedExtra)
  for (const key of selectableKeys) {
    const next = !isImportKeySelected(key, defaultSelected, overrides)
    applyKeySelection(unchecked, checkedExtra, key, next, defaultSelected)
  }
  return { unchecked, checkedExtra }
}

/** Resolve effective selected items and toolbar state from the current summary and user overrides. */
export function resolveImportSelection(
  summary: AgentImportSummary,
  overrides: ImportSelectionOverrides,
): ResolvedImportSelection {
  const defaultSelected = buildDefaultImportSelection(summary)
  const selectableKeys = collectSelectableImportKeys(summary)
  const selectableKeySet = new Set(selectableKeys)
  const selectedMcp = summary.mcp.filter(
    (item) => !item.needsReview && isImportKeySelected(item.key, defaultSelected, overrides),
  )
  const selectedSkills = summary.skills.filter((item) =>
    isImportKeySelected(item.key, defaultSelected, overrides),
  )
  const selectableCount = selectableKeys.length
  const selectedCount = selectedMcp.length + selectedSkills.length
  return {
    defaultSelected,
    selectableKeys,
    selectableKeySet,
    selectableCount,
    selectedMcp,
    selectedSkills,
    selectedCount,
    allSelected: selectableCount > 0 && selectedCount === selectableCount,
    showSelectionBar: selectableCount >= 2,
  }
}
