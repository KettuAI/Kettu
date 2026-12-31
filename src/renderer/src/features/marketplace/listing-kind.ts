// What kind of thing a listing is, as a card and a page name it.

import type { CommunityItem } from '@shared/market-community'
import type { MarketCardKind } from './item-parts'

export const KIND_OF_LISTING: Record<CommunityItem['kind'], MarketCardKind> = {
  skill: 'skill',
  workflow: 'workflow',
  plugin: 'plugin',
  'agent-plugin': 'plugin',
  'mcp-server': 'mcp',
  theme: 'theme',
  'avatar-pack': 'avatarPack',
  card: 'card',
  'bot-template': 'botTemplate',
  role: 'role',
}
