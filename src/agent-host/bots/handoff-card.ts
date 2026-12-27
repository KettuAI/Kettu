// The card the owner answers before a job is handed to another Bot: work from outside that may only
// read, and any job for an account at another service.

import type { BotHandoffAsk } from '@shared/bot-handoff-ask'
import type { Bot } from '@shared/bots'
import type { Platform } from '@shared/platform'
import { cutText } from '@shared/whole-text'
import { jobText } from './external-jobs'
import type { BotHandoffParams, BotTargetAccessCardDraft } from './manager-deps'

const REASON_CHARS = 500

/** The ask from `from` to hand `bot` a job, with all of what it would be given. */
export function handoffCard(
  from: Pick<Bot, 'id' | 'name' | 'handle'>,
  bot: Bot,
  params: Pick<BotHandoffParams, 'text' | 'content' | 'contextSummary'>,
  platform: Platform,
  external?: BotHandoffAsk['external'],
  remoteHost?: { hostId: string; hostName: string },
): BotTargetAccessCardDraft {
  const text = jobText(params)
  return {
    botId: from.id,
    botName: from.name,
    botHandle: from.handle,
    hostId: remoteHost?.hostId ?? null,
    // A client older than this card shows it as an ask for a computer, by this name and reason.
    hostName: remoteHost ? `@${bot.handle} (${remoteHost.hostName})` : `@${bot.handle}`,
    platform,
    online: true,
    alreadyAuthorizedHost: false,
    requestedProjectPath: null,
    requestedProjectName: null,
    availableProjects: [],
    existingProjects: [],
    reason: cutText(text, REASON_CHARS),
    level: 'read',
    handoff: {
      botId: bot.id,
      name: bot.name,
      handle: bot.handle,
      text,
      ...(external ? { external } : {}),
    },
  }
}
