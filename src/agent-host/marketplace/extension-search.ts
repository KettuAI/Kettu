// How `search_marketplace` words what it finds: kinds, trust and what an item runs.

import type { CommunityItem } from '@shared/market-community'
import type { PublishableKind } from '@shared/market-publish'

export type SearchRiskSummary =
  'theme' | 'card' | 'content-only' | 'includes-mcp' | 'sandbox-script' | 'native-tier3' | 'unknown'

export interface SearchResultItem {
  id: string
  kind: 'plugin' | 'skill' | 'theme' | 'mcp' | 'bot-template' | 'role' | 'avatar-pack' | 'card'
  title: string
  publisher: string
  trust: 'official' | 'verified' | 'community' | 'private'
  summary: string
  installed: boolean
  riskSummary: SearchRiskSummary
  use?: string
  columns?: string[]
  note?: string
}

export function communityKindToSearch(
  kind: CommunityItem['kind'],
): SearchResultItem['kind'] | null {
  switch (kind) {
    case 'agent-plugin':
      return 'plugin'
    case 'skill':
      return 'skill'
    case 'theme':
      return 'theme'
    case 'mcp-server':
      return 'mcp'
    case 'bot-template':
      return 'bot-template'
    case 'role':
      return 'role'
    case 'avatar-pack':
      return 'avatar-pack'
    case 'card':
      return 'card'
    default:
      return null
  }
}

export function searchKindToCommunity(kind: SearchResultItem['kind']): PublishableKind {
  switch (kind) {
    case 'plugin':
      return 'agent-plugin'
    case 'skill':
      return 'skill'
    case 'theme':
      return 'theme'
    case 'mcp':
      return 'mcp-server'
    case 'bot-template':
      return 'bot-template'
    case 'role':
      return 'role'
    case 'avatar-pack':
      return 'avatar-pack'
    case 'card':
      return 'card'
  }
}

/** The most a listing says it runs; one that says nothing either way is never content only. */
export function communityRiskSummary(item: CommunityItem): SearchRiskSummary {
  if (item.kind === 'theme' || item.kind === 'avatar-pack') return 'theme'
  if (item.kind === 'card') return 'card'
  if (item.kind === 'skill' || item.kind === 'bot-template' || item.kind === 'role') {
    return 'content-only'
  }
  if (item.kind === 'mcp-server') return 'includes-mcp'
  const adds = new Set(item.adds?.map((group) => group.label.toLowerCase()))
  if (item.runtimeTier === 3 || item.native || adds.has('native')) return 'native-tier3'
  if (item.runtimeTier === 2 || adds.has('script')) return 'sandbox-script'
  if (adds.has('servers') || adds.has('mcp') || adds.has('mcp servers')) return 'includes-mcp'
  return item.runtimeTier === 1 ? 'content-only' : 'unknown'
}

export const UNKNOWN_RISK_NOTE =
  'Its listing does not say whether it runs a script or programs; the install card shows what it may do.'

export function communityTrust(
  item: Pick<CommunityItem, 'official' | 'visibility'>,
): SearchResultItem['trust'] {
  if (item.visibility === 'private') return 'private'
  return item.official ? 'official' : 'community'
}
