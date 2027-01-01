// Per-agent quota-exhaustion rule, as the settings catalog lists its choice.

import { harnessOf } from './agents'
import { defaultAtLimitSteps, resolveAtLimitRule, type AtLimitMode } from './at-limit'
import type { CatalogContext, CatalogEntry } from './settings-catalog'
import type { SettingsFile, SettingsPatch } from './settings'
import type { AgentId } from './thread'

const isAgent = (ctx: CatalogContext, item: string | null) =>
  item !== null && ctx.agents.some((agent) => agent.id === item)

function enabledAgents(file: SettingsFile, ctx?: CatalogContext): AgentId[] {
  const disabled = new Set(file.disabledAgents ?? [])
  const order = file.agentOrder ?? []
  const known = ctx ? ctx.agents.map((a) => a.id) : order
  const allowed = ctx ? new Set(known) : null
  return [...new Set([...order, ...known])].filter(
    (id) => !disabled.has(id) && harnessOf(id) !== 'fake-agent' && (!allowed || allowed.has(id)),
  )
}

const modeOf = (file: SettingsFile, id: AgentId, order: readonly AgentId[], own = true) =>
  resolveAtLimitRule({
    agentId: id,
    ...(own ? { atLimit: file.atLimit } : {}),
    continueAfterLimit: file.general?.continueAfterLimit !== false,
    autoSwitchAccountOnLimit: file.general?.autoSwitchAccountOnLimit === true,
    agentOrder: order,
  }).mode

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
    get: (file, item, ctx) => modeOf(file, item as AgentId, enabledAgents(file, ctx)),
    patch: (value, file, item, ctx): SettingsPatch => {
      const agentId = item as AgentId
      const existing = file.atLimit?.[agentId]
      const existingTo = Array.isArray(existing?.to) ? existing.to : []
      const mode = value as AtLimitMode
      const order = enabledAgents(file, ctx)
      const legacy = modeOf(file, agentId, order, false)
      if (existingTo.length === 0 && mode === legacy && mode !== 'swap') {
        return existing ? { atLimit: { [agentId]: null } } : {}
      }
      if (!existing && mode === legacy) return {}
      if (existingTo.length > 0) return { atLimit: { [agentId]: { mode, to: existingTo } } }
      if (mode === 'swap') {
        const harness = harnessOf(agentId)
        const to = defaultAtLimitSteps({
          agentId,
          candidates: order.filter((id) => harnessOf(id) === harness).map((id) => ({ id })),
        })
        if (to.length === 0) throw new Error(`No enabled same-harness backup agent for ${agentId}.`)
        return { atLimit: { [agentId]: { mode, to } } }
      }
      return { atLimit: { [agentId]: { mode, to: [] } } }
    },
  },
} satisfies Record<string, CatalogEntry>
