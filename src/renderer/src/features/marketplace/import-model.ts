// Re-export pure agent-import aggregation and selection helpers from @shared.

export {
  buildAgentImportSummary,
  buildDefaultImportSelection,
  collectExternalSkills,
  collectSelectableImportKeys,
  createImportSelectionOverrides,
  deselectAllImportKeys,
  formatSourceList,
  invertImportSelection,
  isImportKeySelected,
  resolveImportSelection,
  selectAllImportKeys,
  setImportKeysSelected,
  toggleAllImportKeys,
  toggleImportKey,
  type AgentImportSummary,
  type ExternalMcpCandidate,
  type ExternalSkillCandidate,
  type ImportSelectionOverrides,
  type ResolvedImportSelection,
} from '@shared/marketplace-import'
