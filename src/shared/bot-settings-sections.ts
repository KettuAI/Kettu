// The pages of Bot settings, in the order and groups of its left list, and where an older
// `openBotManage(botId, page)` key lands.

/** One page of Bot settings; the left list shows one at a time, like App Settings. */
export type BotSettingsPageId =
  | 'role'
  | 'agent'
  | 'projects'
  | 'ssh'
  | 'space'
  | 'channels'
  | 'webhooks'
  | 'routines'
  | 'bots'
  | 'fences'
  | 'notifications'
  | 'limits'
  | 'computer'
  | 'lifecycle'

/** The left list's groups, a hairline between each. */
export const BOT_SETTINGS_PAGE_GROUPS: readonly (readonly BotSettingsPageId[])[] = [
  ['role', 'agent'],
  ['projects', 'ssh', 'space'],
  ['channels', 'webhooks', 'routines', 'bots', 'fences'],
  ['notifications', 'limits', 'computer', 'lifecycle'],
]

/** Every page, in list order. */
export const BOT_SETTINGS_PAGES: readonly BotSettingsPageId[] = BOT_SETTINGS_PAGE_GROUPS.flat()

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
