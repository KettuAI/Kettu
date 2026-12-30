// Per-agent quota-exhaustion rule, as the settings catalog lists its choice.

import type { AtLimitMode } from './at-limit'
import type { CatalogContext, CatalogEntry } from './settings-catalog'
import type { SettingsPatch } from './settings'
import type { AgentId } from './thread'

const isAgent = (ctx: CatalogContext, item: string | null) =>
  item !== null && ctx.agents.some((agent) => agent.id === item)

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
    get: (file, item) =>
      file.atLimit?.[item as AgentId]?.mode ??
      (file.general.autoSwitchAccountOnLimit
        ? 'swap'
        : file.general.continueAfterLimit
          ? 'wait'
          : 'stop'),
    patch: (value, file, item): SettingsPatch => {
      const existing = file.atLimit?.[item as AgentId]
      const to = existing?.to ?? []
      const autoNext =
        existing?.autoNext !== undefined
          ? existing.autoNext
          : value === 'swap' && to.length === 0
            ? true
            : undefined
      return {
        atLimit: {
          [item as AgentId]: {
            mode: value as AtLimitMode,
            to,
            ...(autoNext ? { autoNext: true } : {}),
            ...(existing?.onFailure ? { onFailure: true } : {}),
          },
        },
      }
    },
  },
} satisfies Record<string, CatalogEntry>
