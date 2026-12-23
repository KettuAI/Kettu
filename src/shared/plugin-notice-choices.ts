// What the user chose for the kinds of notifications plugins declare (`notice.kind`). Whether a kind
// shows at all is kept with every other entry of plugins, in `appearance.pluginSlots`; here is how
// it shows. Both are kept by entry, also while the plugin is off, gone or without the kind.

import { isNotificationSoundPreset, type NotificationSoundPreset } from './notification-sounds'
import { isPluginSlotKey, type PluginSlotChoices, type PluginSlotKey } from './plugin-slot-key'

export interface PluginNoticeChoice {
  /** The sound it plays in place of the one of a finished turn. */
  sound?: NotificationSoundPreset
  /** Shown only while no window of Kettu is in front. */
  when?: 'background'
}

/** By entry; one that is as it comes is left out. */
export type PluginNoticeChoices = Record<string, PluginNoticeChoice>

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** The choices of a stored list, without what this version does not know. */
export function readPluginNoticeChoices(value: unknown): PluginNoticeChoices {
  if (!isRecord(value)) return {}
  return Object.fromEntries(
    Object.entries(value).flatMap(([key, given]): [string, PluginNoticeChoice][] => {
      if (!isPluginSlotKey(key) || !isRecord(given)) return []
      const choice: PluginNoticeChoice = {
        ...(isNotificationSoundPreset(given.sound) ? { sound: given.sound } : {}),
        ...(given.when === 'background' ? { when: given.when } : {}),
      }
      return Object.keys(choice).length > 0 ? [[key, choice]] : []
    }),
  )
}

export function isPluginNoticeChoices(value: unknown): value is PluginNoticeChoices {
  return (
    isRecord(value) &&
    Object.entries(value).every(
      ([key, choice]) =>
        isPluginSlotKey(key) &&
        isRecord(choice) &&
        Object.entries(choice).every(([name, given]) =>
          name === 'sound'
            ? isNotificationSoundPreset(given)
            : name === 'when' && given === 'background',
        ),
    )
  )
}

/**
 * How a plugin's notification shows, or null when the user keeps it away. `kind` is the entry it is
 * of, null for one the plugin gives no kind.
 */
export function pluginNoticeShown(
  settings: {
    appearance: { pluginSlots: PluginSlotChoices }
    notifications: { plugins: boolean; pluginKinds: PluginNoticeChoices }
  },
  kind: PluginSlotKey | null,
  focused: boolean,
): { sound?: NotificationSoundPreset } | null {
  if (!settings.notifications.plugins) return null
  if (kind === null) return {}
  if (settings.appearance.pluginSlots[kind] === false) return null
  const { sound, when } = settings.notifications.pluginKinds[kind] ?? {}
  if (when === 'background' && focused) return null
  return sound === undefined ? {} : { sound }
}
