// The pages of Bot settings, in the order and groups of its left list, and where an older
// `openBotManage(botId, page)` key lands.

import type { BotGrantAsk, BotGrantRef } from './bots'

/** One page of Bot settings; the left list shows one at a time, like App Settings. */
export type BotSettingsPageId =
  | 'role'
  | 'agent'
  | 'tools'
  | 'projects'
  | 'ssh'
  | 'space'
  | 'channels'
  | 'webhooks'
  | 'routines'
  | 'bots'
  | 'notifications'
  | 'limits'
  | 'computer'
  | 'lifecycle'

/** The left list's groups, a hairline between each. */
export const BOT_SETTINGS_PAGE_GROUPS: readonly (readonly BotSettingsPageId[])[] = [
  ['role', 'agent', 'tools'],
  ['projects', 'ssh', 'space'],
  ['channels', 'webhooks', 'routines', 'bots'],
  ['notifications', 'limits', 'computer', 'lifecycle'],
]

/** Every page, in list order. */
export const BOT_SETTINGS_PAGES: readonly BotSettingsPageId[] = BOT_SETTINGS_PAGE_GROUPS.flat()

/** The page a pending access request waits on: SSH servers for a server, else Projects & computers. */
export function botGrantAskPage(ask: Pick<BotGrantAsk, 'ssh'>): 'projects' | 'ssh' {
  return ask.ssh ? 'ssh' : 'projects'
}

/** The page an authorization on hold is confirmed on. */
export function botGrantHoldPage(ref: BotGrantRef): 'ssh' | 'channels' | 'webhooks' {
  if (ref.kind === 'ssh') return 'ssh'
  return ref.kind === 'channel' ? 'channels' : 'webhooks'
}

/** Maps a current or older page key to the page it opens; anything unknown opens Identity. */
export function resolveBotSettingsPage(page: string | null | undefined): BotSettingsPageId {
  if (page && (BOT_SETTINGS_PAGES as readonly string[]).includes(page)) {
    return page as BotSettingsPageId
  }
  switch (page) {
    case 'model':
      return 'agent'
    case 'access':
    case 'resources':
      return 'projects'
    case 'triggers':
    case 'entries':
    case 'callers':
    case 'fences':
      return 'channels'
    case 'collab':
      return 'bots'
    case 'system':
    case 'advanced':
      return 'computer'
    default:
      return 'role'
  }
}
