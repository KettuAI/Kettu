// The skills and MCP servers a Bot's agent keeps itself, which the add dialog offers while the Bot
// leaves out what is installed on the computer. Adding one brings it into Kettu for the Bot.

import { useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { AgentId } from '@shared/agents'
import { MARKET_NAME } from '@shared/marketplace'
import { summarizeListDescription } from '@shared/marketplace-discover'
import { collectExternalSkills } from '@shared/marketplace-import'
import {
  importExternalSkillAction,
  keptServers,
  keptSkills,
} from '@renderer/features/marketplace/actions'
import { giveToBot, readyForBot } from '@renderer/features/marketplace/for-bot'
import { serverSubject, skillSubject } from '@renderer/features/marketplace/tile-art'
import { useHostScope } from '@renderer/stores/host-scope'
import { toolKey, type ToolText } from './bot-tools-model'

export interface FoundTool extends ToolText {
  key: string
  /** Brings it into Kettu for the Bot: its key in the library, or null when it was not. */
  add: () => Promise<string | null>
}

/** A name the library does not have yet. */
function freeName(wanted: string, taken: ReadonlySet<string>): string {
  let name = wanted
  for (let i = 2; taken.has(name.toLowerCase()) || name === 'kettu'; i++) name = `${wanted}-${i}`
  return name
}

export function useFoundTools(agentId: AgentId): (FoundTool & { addedAs?: string })[] {
  const { t } = useTranslation('bots')
  const scope = useHostScope()
  const own = scope.useMarketplaceStore((s) => s.skills?.own)
  const servers = scope.useMarketplaceStore((s) => s.discovery?.servers)
  const library = scope.useSettingsStore((s) => s.settings.marketplace)
  // One that was added leaves what the agent keeps itself, but its card stays where it is.
  const [added, setAdded] = useState<(FoundTool & { addedAs: string })[]>([])

  return useMemo(() => {
    const note = (tool: FoundTool): FoundTool => ({
      ...tool,
      add: async () => {
        const addedAs = await tool.add()
        if (addedAs) setAdded((all) => [...all, { ...tool, addedAs }])
        return addedAs
      },
    })
    const skills = collectExternalSkills(
      own?.filter((skill) => skill.agentId === agentId && skill.enabled),
      library.skills,
    ).map((skill) =>
      note({
        key: skill.key,
        title: skill.name,
        line: summarizeListDescription(skill.description) ?? t('tools.skillOnly'),
        subject: skillSubject(skill.name),
        add: async () => {
          const result = await importExternalSkillAction(
            scope,
            {
              path: skill.path,
              ...(skill.installName === null && {
                newName: freeName('skill', new Set(keptSkills(scope).map((s) => s.name))),
              }),
            },
            { via: 'computer' },
          )
          return result?.status === 'imported' ? toolKey('skill', result.skill.id) : null
        },
      }),
    )
    const found = (servers ?? [])
      .filter(
        (row) => row.existing.length === 0 && row.sources.some((from) => from.agentId === agentId),
      )
      .map((row) =>
        note({
          key: `found:${row.id}`,
          title: row.name,
          line: t('tools.mcpOnly'),
          subject: serverSubject({ id: row.id, name: row.name, brand: null, spec: row.spec }),
          add: async () => {
            const taken = new Set(keptServers(scope).map((s) => s.name.toLowerCase()))
            const name = freeName(MARKET_NAME.test(row.name) ? row.name : 'server', taken)
            const from = row.sources.find((source) => source.agentId === agentId)
            const [id] = await scope.request('market.importMcp', {
              choices: [
                {
                  id: row.id,
                  name,
                  agents: [],
                  ...(row.differentKeys.length > 0 && { sourceId: from?.id }),
                },
              ],
            })
            if (!id) return null
            const item = { kind: 'mcp', id, name, source: 'manual', via: 'computer' } as const
            await giveToBot(scope, [item])
            readyForBot(scope, item)
            void scope.useMarketplaceStore.getState().loadDiscovery()
            return toolKey('mcp', id)
          },
        }),
      )
    const kept = new Set(added.map((tool) => tool.key))
    return [...added, ...[...skills, ...found].filter((tool) => !kept.has(tool.key))].sort((a, b) =>
      a.title.localeCompare(b.title),
    )
  }, [own, servers, library, agentId, added, scope, t])
}
