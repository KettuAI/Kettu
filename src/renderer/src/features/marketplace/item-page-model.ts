// Pure helpers for Marketplace item pages: back/breadcrumb labels, "Before you install" items
// derived from real MCP specs and plugin permissions, sign-in/run summaries, and example prompts.

import {
  ComputerIcon,
  Globe02Icon,
  Key01Icon,
  Login02Icon,
  Message01Icon,
  PencilEdit02Icon,
  Shield01Icon,
  Tick02Icon,
} from '@hugeicons/core-free-icons'
import type { IconSvgElement } from '@hugeicons/react'
import type { TFunction } from 'i18next'
import type { McpSpec } from '@shared/marketplace'
import { classifyMcpSignIn, curatedMcpPromptKey, urlHost } from '@shared/marketplace-item'
import type { MarketplaceTab } from '@renderer/stores/view'
import { asksFirst, oauthFlow } from './model'
import { RUNS_PROGRAMS } from './plugin-model'

/** Where a need sits in "What happens after you install". */
export type NeedGroup = 'adds' | 'prepare' | 'can' | 'who'

export interface NeedItem {
  icon: IconSvgElement
  title: string
  detail: string
  tone?: 'ok' | 'warn'
  /** Defaults to what it can do. */
  group?: NeedGroup
}

/** Back link label reflecting the rail page the user came from. */
export function backLabelForTab(tab: MarketplaceTab, t: TFunction<'marketplace'>): string {
  switch (tab) {
    case 'plugins':
      return t('page.tabs.plugins')
    case 'skills':
      return t('page.tabs.skills')
    case 'mcp':
      return t('sections.mcp')
    case 'workflow':
      return t('page.tabs.workflow')
    case 'cards':
      return t('page.tabs.cards')
    case 'themes':
      return t('page.tabs.themes')
    case 'installed':
      return t('v2.spaces.installed')
    case 'published':
      return t('v5.rail.publish')
    case 'all':
    default:
      return t('v2.spaces.discover')
  }
}

function extractHostname(url: string, fallback: string): string {
  return urlHost(url) ?? fallback
}

/** Plain-language Sign-in fact text for an MCP server's Facts strip. */
export function mcpSignInFactText(
  spec: McpSpec,
  serviceTitle: string,
  t: TFunction<'marketplace'>,
  several = false,
): string {
  switch (classifyMcpSignIn(spec)) {
    case 'device':
      return several
        ? t('computers.fact.signInEach')
        : t('itemPage.signIn.device', { name: serviceTitle })
    case 'browser':
      return several
        ? t('computers.fact.signInEach')
        : t('itemPage.signIn.browser', { name: serviceTitle })
    case 'key-required':
      return t('itemPage.signIn.keyRequired')
    case 'key-optional':
      return t('itemPage.signIn.keyOptional')
    case 'values':
      return t('itemPage.signIn.values')
    case 'none':
      return t('itemPage.signIn.none')
  }
}

/** Derives truthful "Before you install" items directly from an MCP server's real spec. */
export function mcpNeedsFromSpec(
  spec: McpSpec,
  title: string,
  t: TFunction<'marketplace'>,
  several = false,
): NeedItem[] {
  const items: NeedItem[] = []
  const oauth = oauthFlow(spec)
  const hasInputs = asksFirst(spec)

  if (oauth === 'browser') {
    const host = spec.type === 'http' ? extractHostname(spec.url, title) : title
    items.push({
      group: 'prepare',
      icon: Login02Icon,
      title: several
        ? t('computers.needs.signInEach')
        : t('redesign.needs.signInTo', { name: title }),
      detail: several
        ? t('computers.needs.signInEachBrowser', { host })
        : t('redesign.needs.signInBrowserDetail', { host }),
    })
  } else if (oauth === 'device') {
    items.push({
      group: 'prepare',
      icon: Login02Icon,
      title: several
        ? t('computers.needs.signInEach')
        : t('redesign.needs.signInTo', { name: title }),
      detail: several
        ? t('computers.needs.signInEachDevice', {
            host: spec.type === 'http' ? extractHostname(spec.url, title) : title,
          })
        : t('redesign.needs.signInDeviceDetail', { name: title }),
    })
  } else if (hasInputs) {
    items.push({
      group: 'prepare',
      icon: Key01Icon,
      title: t('redesign.needs.asksForKeys'),
      detail: several ? t('computers.needs.keysEach') : t('redesign.needs.asksForKeysDetail'),
    })
  } else {
    items.push({
      group: 'prepare',
      icon: Tick02Icon,
      title: t('redesign.needs.nothingToSetUp'),
      detail: t('redesign.needs.noSignInDetail'),
      tone: 'ok',
    })
  }

  if (spec.type === 'http') {
    const host = extractHostname(spec.url, spec.url)
    const isLocal = host === '127.0.0.1' || host === 'localhost'
    items.push(
      isLocal
        ? {
            icon: ComputerIcon,
            title: t('redesign.needs.runsOnComputer'),
            detail: t('itemPage.needs.localHttpDetail', { host }),
          }
        : {
            icon: Globe02Icon,
            title: several
              ? t('computers.needs.nothingRunsOnComputers')
              : t('redesign.needs.nothingRunsHere'),
            detail: t('redesign.needs.remoteDetail', { host }),
          },
    )
  } else {
    items.push({
      icon: ComputerIcon,
      title: t('redesign.needs.runsOnComputer'),
      detail: [spec.command, ...spec.args].join(' '),
    })
  }

  if (oauth || hasInputs || spec.type === 'stdio') {
    items.push({
      icon: PencilEdit02Icon,
      title: t('itemPage.needs.canChangeThings'),
      detail: oauth
        ? t('itemPage.needs.canChangeAccountDetail', { name: title })
        : spec.type === 'stdio'
          ? t('itemPage.needs.canChangeLocalDetail')
          : t('itemPage.needs.canChangeKeyDetail', { name: title }),
    })
  }

  return items
}

/** Plain-language summary of where an MCP server runs, for the Facts strip. */
export function mcpRunsSummary(
  spec: McpSpec,
  t: TFunction<'marketplace'>,
  publisher?: string | null,
): string {
  if (spec.type === 'stdio') return t('itemPage.runs.thisComputer')
  const host = extractHostname(spec.url, '')
  if (!host) return t('redesign.item.remoteServer')
  if (host === '127.0.0.1' || host === 'localhost') return t('itemPage.runs.thisComputer')
  if (publisher && publisher !== t('listing.registry') && publisher !== t('listing.addedByYou')) {
    return t('itemPage.runs.publisherServers', { publisher })
  }
  return host
}

/** Permission/sandbox notice helper used in "Before you install" for plugins. */
export function pluginSandboxNeeds(
  script: boolean,
  permissions: readonly string[],
  t: TFunction<'marketplace'>,
  extra?: { hasBotChannels?: boolean; hasSettings?: boolean; ownProgram?: boolean },
): NeedItem[] {
  const items: NeedItem[] = []
  if (extra?.ownProgram) {
    items.push({
      icon: Shield01Icon,
      title: t('redesign.needs.ownProgram'),
      detail: t('plugin.permission.native.description'),
      tone: 'warn',
    })
  }
  if (!script) {
    // It says that nothing runs, which its own program does.
    if (!extra?.ownProgram)
      items.push({
        icon: Tick02Icon,
        title: t('redesign.needs.nothingToSetUp'),
        detail: t('plugin.script.noneNote'),
        tone: 'ok',
      })
  } else if (permissions.includes(RUNS_PROGRAMS)) {
    items.push({
      icon: Shield01Icon,
      title: t('redesign.needs.programsOutsideSandbox'),
      detail: t('plugin.permission.processRun.description'),
      tone: 'warn',
    })
  } else {
    const domains = permissions
      .filter((p) => p.startsWith('network:'))
      .map((p) => p.slice('network:'.length))
    items.push({
      icon: Shield01Icon,
      title: t(
        extra?.ownProgram ? 'redesign.needs.scriptInSandbox' : 'redesign.needs.runsInSandbox',
      ),
      detail:
        domains.length > 0
          ? t('redesign.needs.sandboxDomains', { domains: domains.join(', ') })
          : t('plugin.script.runsNote'),
    })
  }
  if (extra?.hasBotChannels) {
    items.push({
      icon: Message01Icon,
      title: t('itemPage.pluginNeeds.botMessagesTitle'),
      detail: t('itemPage.pluginNeeds.botMessagesDetail'),
    })
  }
  if (extra?.hasSettings) {
    items.push({
      group: 'prepare',
      icon: Key01Icon,
      title: t('itemPage.pluginNeeds.settingsTitle'),
      detail: t('itemPage.pluginNeeds.settingsDetail'),
    })
  }
  return items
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

/** Example "Try asking" prompt for a Skill item page. */
export function skillExamplePrompts(skillTitle: string, t: TFunction<'marketplace'>): string[] {
  return [t('itemPage.prompts.genericSkill', { name: skillTitle })]
}
