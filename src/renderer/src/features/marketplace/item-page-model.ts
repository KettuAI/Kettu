// Pure helpers for Marketplace item pages: back link labels, "Before you install" items
// derived from real MCP specs and plugin permissions, and plain-language run summaries.

import {
  ComputerIcon,
  Globe02Icon,
  Key01Icon,
  Login02Icon,
  Shield01Icon,
  Tick02Icon,
} from '@hugeicons/core-free-icons'
import type { IconSvgElement } from '@hugeicons/react'
import type { TFunction } from 'i18next'
import type { McpSpec } from '@shared/marketplace'
import type { MarketplaceTab } from '@renderer/stores/view'
import { asksFirst, oauthFlow } from './model'

export interface NeedItem {
  icon: IconSvgElement
  title: string
  detail: string
  tone?: 'ok' | 'warn'
}

/** Back link label reflecting the space the user came from. */
export function backLabelForTab(tab: MarketplaceTab, t: TFunction<'marketplace'>): string {
  if (tab === 'installed') return t('v2.spaces.installed')
  if (tab === 'published') return t('redesign.account.you')
  return t('v2.spaces.discover')
}

function extractHostname(url: string, fallback: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, '')
  } catch {
    return fallback
  }
}

/** Derives truthful "Before you install" items directly from an MCP server's real spec. */
export function mcpNeedsFromSpec(
  spec: McpSpec,
  title: string,
  t: TFunction<'marketplace'>,
): NeedItem[] {
  const items: NeedItem[] = []
  const oauth = oauthFlow(spec)
  const hasInputs = asksFirst(spec)

  if (oauth === 'browser') {
    const host = spec.type === 'http' ? extractHostname(spec.url, title) : title
    items.push({
      icon: Login02Icon,
      title: t('redesign.needs.signInTo', { name: title }),
      detail: t('redesign.needs.signInBrowserDetail', { host }),
    })
  } else if (oauth === 'device') {
    items.push({
      icon: Login02Icon,
      title: t('redesign.needs.signInTo', { name: title }),
      detail: t('redesign.needs.signInDeviceDetail', { name: title }),
    })
  } else if (hasInputs) {
    items.push({
      icon: Key01Icon,
      title: t('redesign.needs.asksForKeys'),
      detail: t('redesign.needs.asksForKeysDetail'),
    })
  } else {
    items.push({
      icon: Tick02Icon,
      title: t('redesign.needs.nothingToSetUp'),
      detail: t('redesign.needs.noSignInDetail'),
      tone: 'ok',
    })
  }

  if (spec.type === 'http') {
    const host = extractHostname(spec.url, spec.url)
    items.push({
      icon: Globe02Icon,
      title: t('redesign.needs.nothingRunsHere'),
      detail: t('redesign.needs.remoteDetail', { host }),
    })
  } else {
    items.push({
      icon: ComputerIcon,
      title: t('redesign.needs.runsOnComputer'),
      detail: [spec.command, ...spec.args].join(' '),
    })
  }

  return items
}

/** Plain-language summary of where an MCP server runs, for the Facts strip. */
export function mcpRunsSummary(spec: McpSpec, t: TFunction<'marketplace'>): string {
  if (spec.type === 'stdio') return t('listing.runsHere')
  const host = extractHostname(spec.url, '')
  if (!host) return t('redesign.item.remoteServer')
  if (host === '127.0.0.1' || host === 'localhost') return t('listing.runsHere')
  return host
}

/** Permission/sandbox notice helper used in "Before you install" for plugins. */
export function pluginSandboxNeeds(
  script: boolean,
  permissions: readonly string[],
  t: TFunction<'marketplace'>,
): NeedItem[] {
  if (!script) {
    return [
      {
        icon: Tick02Icon,
        title: t('redesign.needs.nothingToSetUp'),
        detail: t('plugin.script.noneNote'),
        tone: 'ok',
      },
    ]
  }
  const domains = permissions
    .filter((p) => p.startsWith('network:'))
    .map((p) => p.slice('network:'.length))
  return [
    {
      icon: Shield01Icon,
      title: t('redesign.needs.runsInSandbox'),
      detail:
        domains.length > 0
          ? t('redesign.needs.sandboxDomains', { domains: domains.join(', ') })
          : t('plugin.script.runsNote'),
    },
  ]
}
