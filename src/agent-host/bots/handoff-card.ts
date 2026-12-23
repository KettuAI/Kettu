// The card the owner answers before work from outside that may only read is handed to another Bot.

import type { Bot } from '@shared/bots'
import type { Platform } from '@shared/platform'
import { cutText } from '@shared/whole-text'
import type { BotHandoffParams, BotTargetAccessCardDraft } from './manager-deps'

const REASON_CHARS = 500

/** The ask from `from` to hand `bot` a job, with all of what it would be given. */
export function handoffCard(
  from: Bot,
  bot: Bot,
  params: Pick<BotHandoffParams, 'text' | 'contextSummary'>,
  platform: Platform,
): BotTargetAccessCardDraft {
  const text = [params.text, params.contextSummary?.trim()].filter(Boolean).join('\n\n')
  return {
    botId: from.id,
    botName: from.name,
    botHandle: from.handle,
    hostId: null,
    // A client older than this card shows it as an ask for a computer, by this name and reason.
    hostName: `@${bot.handle}`,
    platform,
    online: true,
    alreadyAuthorizedHost: false,
    requestedProjectPath: null,
    requestedProjectName: null,
    availableProjects: [],
    existingProjects: [],
    reason: cutText(text, REASON_CHARS),
    level: 'read',
    handoff: { botId: bot.id, name: bot.name, handle: bot.handle, text },
  }
}
