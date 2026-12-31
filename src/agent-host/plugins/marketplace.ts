import type { SettingsCall, SettingsSnapshot } from '@shared/host-control'
import type { MarketSkill } from '@shared/marketplace'
import { pluginItemId, type PluginSkippedSkill } from '@shared/plugins'
import type { MarketSkillsService } from '../marketplace/skills'
import type { WorkflowLibrary } from '../workflow/library'
import type { PluginsDeps } from './service'

/** Use the same Marketplace services for ordinary installs and inventory recovery. */
export function pluginMarketplace(
  settingsCall: (call: SettingsCall) => Promise<SettingsSnapshot>,
  skills: MarketSkillsService,
  workflows: WorkflowLibrary,
): Pick<PluginsDeps, 'settings' | 'editSettings' | 'keepSkill' | 'recovery' | 'workflows'> {
  return {
    settings: async () => {
      const { marketplace } = (await settingsCall({ kind: 'read' })).file
      return { skills: marketplace.skills, servers: marketplace.mcp }
    },
    editSettings: async ({ skills, servers }) => {
      const marketplace = {
        ...(skills ? { skillsEdit: skills } : {}),
        ...(servers ? { mcpEdit: servers } : {}),
      }
      await settingsCall({ kind: 'change', plugins: true, patch: { marketplace } })
    },
    keepSkill: (id, name, files) => skills.keepFiles(id, name, files),
    recovery: { skills, workflows },
    workflows: {
      install: (text, origin) => workflows.installPlugin(text, origin),
      remove: (pluginId, keep) => workflows.removePlugin(pluginId, keep),
      changed: () => workflows.pluginChanged(),
    },
  }
}

/** Skip skills whose names are already taken by another source. */
export function taken(
  id: string,
  own: readonly { name: string }[],
  kept: readonly MarketSkill[],
): PluginSkippedSkill[] {
  return own.flatMap((skill) => {
    const other = kept.find(
      (item) => item.name === skill.name && item.id !== pluginItemId(id, skill.name),
    )
    return other ? [{ name: skill.name, from: other.origin }] : []
  })
}
