// Maps Inbox visual kinds to their Hugeicons glyph without mixing component exports.

import {
  Alert02Icon,
  BubbleChatQuestionIcon,
  Clock01Icon,
  File02Icon,
  Note01Icon,
  UserCheck01Icon,
} from '@hugeicons/core-free-icons'
import type { IconSvgElement } from '@hugeicons/react'
import type { InboxVisualKind } from '@shared/inbox-groups'

/** Maps an Inbox visual kind to its Hugeicon. */
export function inboxVisualIcon(kind: InboxVisualKind): IconSvgElement {
  switch (kind) {
    case 'items':
      return File02Icon
    case 'fail':
      return Alert02Icon
    case 'hand':
      return UserCheck01Icon
    case 'chosen':
      return BubbleChatQuestionIcon
    case 'reminder':
      return Clock01Icon
    case 'report':
    default:
      return Note01Icon
  }
}
