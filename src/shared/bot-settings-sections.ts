// Pure section registry, legacy page mapping, and scroll-spy logic for one-page Bot Settings (#4661).

/** Canonical scrolling sections in Bot Settings (A3 layout). */
export type BotSettingsSectionId =
  'role' | 'model' | 'access' | 'callers' | 'notifications' | 'limits' | 'computer' | 'lifecycle'

/** Ordered section list matching the left table of contents. */
export const BOT_SETTINGS_SECTIONS: readonly BotSettingsSectionId[] = [
  'role',
  'model',
  'access',
  'callers',
  'notifications',
  'limits',
  'computer',
  'lifecycle',
]

/**
 * Maps any current or legacy `openBotManage(botId, page)` target key to its canonical
 * section anchor on the unified scrolling settings page.
 */
export function resolveBotSettingsSection(page: string | null | undefined): BotSettingsSectionId {
  switch (page) {
    case 'model':
      return 'model'
    case 'access':
    case 'resources':
      return 'access'
    case 'triggers':
    case 'entries':
    case 'collab':
    case 'callers':
      return 'callers'
    case 'notifications':
      return 'notifications'
    case 'limits':
      return 'limits'
    case 'system':
    case 'advanced':
    case 'computer':
      return 'computer'
    case 'lifecycle':
      return 'lifecycle'
    case 'brain':
    case 'role':
    default:
      return 'role'
  }
}

export interface SettingsSectionOffset {
  id: BotSettingsSectionId
  /** Distance from the top of the scroll container viewport (px). */
  top: number
}

/**
 * Picks the currently active TOC section while scrolling: the last section whose top edge has
 * crossed `anchorOffset`, or the final section once scrolled to the bottom.
 */
export function pickActiveSettingsSection(
  offsets: readonly SettingsSectionOffset[],
  options: { anchorOffset?: number; atBottom?: boolean } = {},
): BotSettingsSectionId {
  if (offsets.length === 0) return 'role'
  if (options.atBottom) return offsets[offsets.length - 1]!.id
  const anchor = options.anchorOffset ?? 96
  let active = offsets[0]!.id
  for (const entry of offsets) {
    if (entry.top <= anchor) active = entry.id
    else break
  }
  return active
}
