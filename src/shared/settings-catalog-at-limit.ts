// Per-agent quota-exhaustion rule, as the settings catalog lists its choice.

import { harnessOf, isDefaultAgent } from './agents'
import { defaultAtLimitSteps, resolveAtLimitRule, type AtLimitMode } from './at-limit'
import type { CatalogContext, CatalogEntry } from './settings-catalog'
import type { SettingsFile, SettingsPatch } from './settings'
import type { AgentId } from './thread'

const isAgent = (ctx: CatalogContext, item: string | null) =>
  item !== null && ctx.agents.some((agent) => agent.id === item)

function agentIds(file: SettingsFile, ctx?: CatalogContext, keepDisabled = false): AgentId[] {
  const skip = keepDisabled ? null : new Set(file.disabledAgents ?? [])
  const allowed = ctx ? new Set(ctx.agents.map((a) => a.id)) : null
  return [...new Set([...(file.agentOrder ?? []), ...(allowed ?? [])])].filter((id) => {
    if (skip?.has(id) || (isDefaultAgent(id) && file.agents?.[id]?.hidden)) return false
    return harnessOf(id) !== 'fake-agent' && (!allowed || allowed.has(id))
  })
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
    get: (file, item, ctx) => modeOf(file, item as AgentId, agentIds(file, ctx, true)),
    patch: (value, file, item, ctx): SettingsPatch => {
      const agentId = item as AgentId
      const existing = file.atLimit?.[agentId]
      const existingTo = Array.isArray(existing?.to) ? existing.to : []
      const mode = value as AtLimitMode
      const legacy = modeOf(file, agentId, agentIds(file, ctx, true), false)
      if (existingTo.length === 0 && mode === legacy && mode !== 'swap') {
        return existing ? { atLimit: { [agentId]: null } } : {}
      }
      if (!existing && mode === legacy) return {}
      if (existingTo.length > 0) return { atLimit: { [agentId]: { mode, to: existingTo } } }
      if (mode === 'swap') {
        const kin = agentIds(file, ctx).filter((id) => harnessOf(id) === harnessOf(agentId))
        const to = defaultAtLimitSteps({ agentId, candidates: kin.map((id) => ({ id })) })
        if (to.length === 0) throw new Error(`No enabled same-harness backup agent for ${agentId}.`)
        return { atLimit: { [agentId]: { mode, to } } }
      }
      return { atLimit: { [agentId]: { mode, to: [] } } }
    },
  },
} satisfies Record<string, CatalogEntry>
