// Field validators for the `notifications` settings section.

import { IN_APP_TOAST_DURATIONS } from '@shared/attention-toast'
import {
  isNotificationSoundPreset,
  isNotificationSoundScenario,
  NOTIFICATION_SOUND_PRESETS,
  NOTIFICATION_SOUND_TIMINGS,
} from '@shared/notification-sounds'
import { isPluginNoticeChoices } from '@shared/plugin-notice-choices'
import { ISLAND_DISPLAY_MODES, ISLAND_STYLES } from '@shared/settings'

type Check = (value: unknown, path: string) => string | null

const oneOf =
  (...values: readonly unknown[]): Check =>
  (value, path) =>
    values.includes(value)
      ? null
      : `"${path}" must be one of ${values.map((v) => JSON.stringify(v)).join(', ')}`

const isBoolean: Check = (value, path) =>
  typeof value === 'boolean' ? null : `"${path}" must be a boolean`

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

const MAX_ISLAND_DISPLAY_NAME_CHARS = 120
const MAX_DISPLAY_ID = 0xffff_ffff

/** Validates the Dynamic Island display target (follow, cursor, or fixed CGDirectDisplayID). */
export const isIslandDisplay: Check = (value, path) => {
  if (!isRecord(value)) return `"${path}" must be an object`
  const mode = value.mode
  if (typeof mode !== 'string' || !(ISLAND_DISPLAY_MODES as readonly string[]).includes(mode)) {
    return `"${path}.mode" must be one of ${ISLAND_DISPLAY_MODES.join(', ')}`
  }
  const allowedKeys = mode === 'fixed' ? new Set(['mode', 'displayId', 'name']) : new Set(['mode'])
  for (const key of Object.keys(value)) {
    if (!allowedKeys.has(key)) return `"${path}" has unknown key "${key}"`
  }
  if (mode === 'fixed') {
    const id = value.displayId
    if (typeof id !== 'number' || !Number.isSafeInteger(id) || id <= 0 || id > MAX_DISPLAY_ID) {
      return `"${path}.displayId" must be a positive integer`
    }
    if (value.name !== undefined) {
      if (typeof value.name !== 'string' || value.name.length > MAX_ISLAND_DISPLAY_NAME_CHARS) {
        return `"${path}.name" must be a string up to ${MAX_ISLAND_DISPLAY_NAME_CHARS} characters`
      }
    }
  }
  return null
}

const SOUND_PRESET_LIST = NOTIFICATION_SOUND_PRESETS.map((preset) => JSON.stringify(preset)).join(
  ', ',
)

const isNotificationSoundMap: Check = (value, path) => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return `"${path}" must be an object`
  }
  for (const [scenario, preset] of Object.entries(value)) {
    if (!isNotificationSoundScenario(scenario)) {
      return `"${path}" names an unknown scenario "${scenario}"`
    }
    if (!isNotificationSoundPreset(preset)) {
      return `"${path}.${scenario}" must be one of ${SOUND_PRESET_LIST}`
    }
  }
  return null
}

/** By kind of a plugin's notifications, how it shows. */
const isPluginKinds: Check = (value, path) =>
  isPluginNoticeChoices(value) ? null : `"${path}" must hold a sound and when for kinds, by name`

export const NOTIFICATIONS_FIELDS: Record<string, Check> = {
  permission: isBoolean,
  turnEnded: isBoolean,
  error: isBoolean,
  routines: isBoolean,
  subSessions: isBoolean,
  botWork: isBoolean,
  updates: isBoolean,
  planLimits: isBoolean,
  plugins: isBoolean,
  pluginKinds: isPluginKinds,
  sound: isBoolean,
  soundTiming: oneOf(...NOTIFICATION_SOUND_TIMINGS),
  sounds: isNotificationSoundMap,
  toastDuration: oneOf(...IN_APP_TOAST_DURATIONS),
  badge: isBoolean,
  island: isBoolean,
  islandSnapshotTitles: isBoolean,
  islandStyle: oneOf(...ISLAND_STYLES),
  islandDisplay: isIslandDisplay,
}
