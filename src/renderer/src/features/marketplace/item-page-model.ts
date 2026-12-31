// Pure helpers for Marketplace item pages: back/breadcrumb labels, "Before you install" items
// derived from real MCP specs and plugin permissions, sign-in/run summaries, and example prompts.

import type { TFunction } from 'i18next'
import { curatedMcpPromptKey } from '@shared/marketplace-item'
import type { MarketplaceTab } from '@renderer/stores/view'

/** Where a need sits in "What happens after you install". */

/** Back link label reflecting the rail page the user came from. */
export function backLabelForTab(tab: MarketplaceTab, t: TFunction<'marketplace'>): string {
  switch (tab) {
    case 'plugins':
      return t('market.kinds.plugins')
    case 'skills':
      return t('market.kinds.skills')
    case 'mcp':
      return t('market.kinds.mcp')
    case 'workflow':
      return t('market.kinds.workflow')
    case 'templates':
      return t('market.kinds.templates')
    case 'themes':
      return t('market.kinds.themes')
    case 'installed':
      return t('v2.spaces.installed')
    case 'published':
      return t('v5.rail.publish')
    case 'all':
    default:
      return t('v2.spaces.discover')
  }
}

/** Example "Try asking" prompts for an MCP server item page and Ready install sheet. */
export function mcpExamplePrompts(
  serverId: string,
  serviceTitle: string,
  t: TFunction<'marketplace'>,
): string[] {
  const key = curatedMcpPromptKey(serverId)
  if (key) {
    const prompts = t(`itemPage.prompts.${key}` as 'itemPage.prompts.github', {
      returnObjects: true,
    })
    if (Array.isArray(prompts) && prompts.length > 0) {
      return prompts.filter((p): p is string => typeof p === 'string' && p.length > 0)
    }
  }
  return [
    t('itemPage.prompts.genericInspect', { name: serviceTitle }),
    t('itemPage.prompts.genericSummarize', { name: serviceTitle }),
  ]
}

/** The skills with sentences of their own; any other has the one that fits all of them. */
const SKILL_PROMPTS = ['frontend-design', 'pdf', 'improve-animations'] as const

/** What to say to an agent to have it use the skill. */
export function skillPrompts(slug: string, title: string, t: TFunction<'marketplace'>): string[] {
  const key = SKILL_PROMPTS.find((name) => name === slug)
  if (!key) return [t('itemPage.prompts.genericSkill', { name: title })]
  return t(`itemPage.prompts.skills.${key}`, { returnObjects: true }) as string[]
}
