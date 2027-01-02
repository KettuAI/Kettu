// The cards in replies, as the settings catalog lists their choice.

import { REPLY_CARD_MODES, type ReplyCardMode } from './reply-cards/types'
import type { CatalogEntry } from './settings-catalog'

export const replyCardEntries = {
  'conversation.reply-cards': {
    section: 'conversation',
    row: 'reply-cards',
    group: 'conversation.groups.display',
    name: 'conversation.replyCards.name',
    description: 'conversation.replyCards.description',
    keywords: 'conversation.replyCards.keywords',
    part: 'host',
    access: 'change',
    kind: 'choice',
    options: REPLY_CARD_MODES.map((value) => ({
      value,
      label: { key: `conversation.replyCards.${value}` },
    })),
    get: (file) => file.general.replyCards,
    patch: (value) => ({ general: { replyCards: value as ReplyCardMode } }),
  },
  'conversation.table-cards': {
    section: 'conversation',
    row: 'table-cards',
    group: 'conversation.groups.display',
    name: 'conversation.tableCards.name',
    description: 'conversation.tableCards.description',
    keywords: 'conversation.tableCards.keywords',
    part: 'desktop',
    access: 'change',
    kind: 'switch',
    options: [
      { value: true, label: { key: 'agentSettings.on' } },
      { value: false, label: { key: 'agentSettings.off' } },
    ],
    get: (file) => file.thread.tableCards,
    patch: (value) => ({ thread: { tableCards: value === true } }),
  },
} satisfies Record<string, CatalogEntry>
