// Per-agent quota-exhaustion rule, as the settings catalog lists its choice.

import { defaultAtLimitSteps, type AtLimitMode } from './at-limit'
import type { CatalogContext, CatalogEntry } from './settings-catalog'
import type { SettingsFile, SettingsPatch } from './settings'
import type { AgentId } from './thread'

const isAgent = (ctx: CatalogContext, item: string | null) =>
  item !== null && ctx.agents.some((agent) => agent.id === item)

const legacyMode = (file: SettingsFile): AtLimitMode =>
  file.general.autoSwitchAccountOnLimit ? 'swap' : file.general.continueAfterLimit ? 'wait' : 'stop'

function defaultSwapSteps(file: SettingsFile, agentId: AgentId, ctx?: CatalogContext) {
  const disabled = new Set(file.disabledAgents)
  const known = ctx ? ctx.agents.map((agent) => agent.id) : file.agentOrder
  const allowed = ctx ? new Set(known) : null
  const seen = new Set<AgentId>()
  const candidates: { id: AgentId }[] = []
  for (const id of [...file.agentOrder, ...known]) {
    if (seen.has(id) || disabled.has(id) || (allowed && !allowed.has(id))) continue
    seen.add(id)
    candidates.push({ id })
  }
  return defaultAtLimitSteps({ agentId, candidates })
}

export const atLimitEntries = {
  'agents.at-limit': {
    section: 'agents',
    row: 'at-limit',
    group: 'agents.usage',
    name: 'agents.atLimit.name',
    description: 'agents.atLimit.catalogDescription',
    keywords: 'agents.atLimit.keywords',
    part: 'host',
    access: 'change',
    item: 'agent',
    on: isAgent,
    kind: 'choice',
    options: [
      { value: 'wait', label: { key: 'agents.atLimit.modes.wait.label' } },
      { value: 'swap', label: { key: 'agents.atLimit.modes.swap.label' } },
      { value: 'stop', label: { key: 'agents.atLimit.modes.stop.label' } },
    ],
    get: (file, item) => file.atLimit?.[item as AgentId]?.mode ?? legacyMode(file),
    patch: (value, file, item, ctx): SettingsPatch => {
      const agentId = item as AgentId
      const existing = file.atLimit?.[agentId]
      const mode = value as AtLimitMode
      if (!existing && mode === legacyMode(file)) return {}
      const to =
        existing && existing.to.length > 0
          ? existing.to
          : mode === 'swap'
            ? defaultSwapSteps(file, agentId, ctx)
            : (existing?.to ?? [])
      return {
        atLimit: {
          [agentId]: { mode, to },
        },
      }
    },
  },
} satisfies Record<string, CatalogEntry>
