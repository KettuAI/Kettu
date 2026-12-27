import { CURLED_APP_ICONS } from '@shared/settings'
import { canonicalJson } from './merge'
import type { SettingFields, SettingRecord } from './settings-merge'

/**
 * Parts of synced settings that travel under a key of their own. A released version refuses a field
 * or list entry it does not know, and all the settings that came with it, but it skips a key it
 * does not know. So whatever a synced setting gains after a release is listed here.
 */
interface SplitSetting {
  /** The setting the part belongs to. */
  parent: string
  /** The part, or undefined when the value does not say. */
  read(value: unknown): unknown
  /**
   * The value without the part, as released versions take it. Undefined when nothing is left that
   * they take: the setting then stays out of the upload, and they keep what they have.
   */
  without(value: unknown): unknown
  /** The value with the part set. */
  with(value: unknown, part: unknown): unknown
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** A field of a setting that is a record. */
function field(parent: string, name: string): SplitSetting {
  return {
    parent,
    read: (value) => (isRecord(value) && Object.hasOwn(value, name) ? value[name] : undefined),
    without: (value) =>
      isRecord(value)
        ? Object.fromEntries(Object.entries(value).filter(([key]) => key !== name))
        : value,
    with: (value, part) => (isRecord(value) ? { ...value, [name]: part } : value),
  }
}

/** An entry of a setting that is a list, synced as whether the list has it. */
function entry(parent: string, name: string): SplitSetting {
  const without = (value: unknown): unknown =>
    Array.isArray(value) ? value.filter((item) => item !== name) : value
  return {
    parent,
    read: (value) => (Array.isArray(value) ? value.includes(name) : undefined),
    without,
    with: (value, part) => {
      if (!Array.isArray(value)) return value
      return part === true ? [...(without(value) as unknown[]), name] : without(value)
    },
  }
}

/**
 * A setting that is one choice, of which released versions refuse `later`. The choice travels whole
 * under its own key, and under the setting's key only when released versions take it.
 */
function choice(parent: string, later: readonly string[]): SplitSetting {
  return {
    parent,
    read: (value) => value,
    without: (value) => (later.includes(value as string) ? undefined : value),
    with: (_, part) => part,
  }
}

export const SPLIT_SETTINGS = {
  'appearance.appIcon.choice': choice('appearance.appIcon', CURLED_APP_ICONS),
  'general.runningSend.choice': choice('general.runningSend', ['quickReply']),
  'idleSessions.compact': field('idleSessions', 'compact'),
  'idleSessions.compactMinPercent': field('idleSessions', 'compactMinPercent'),
  'idleSessions.compactLeadMinutes': field('idleSessions', 'compactLeadMinutes'),
  'idleSessions.compactShortCache': field('idleSessions', 'compactShortCache'),
  'usage.indicators.cacheHit': entry('usage.indicators', 'cacheHit'),
} as const satisfies Record<string, SplitSetting>

const SPLIT: ReadonlyMap<string, SplitSetting> = new Map(Object.entries(SPLIT_SETTINGS))

export function splitSetting(key: string): SplitSetting | undefined {
  return SPLIT.get(key)
}

/** A setting's value as it is uploaded, without the parts that have a key of their own. */
export function withoutSplitParts(key: string, value: unknown): unknown {
  let rest = value
  for (const split of SPLIT.values()) if (split.parent === key) rest = split.without(rest)
  return rest
}

/** A value from another device with the parts it leaves out as `current` has them. */
export function keepSplitParts(key: string, value: unknown, current: unknown): unknown {
  let kept = value
  for (const split of SPLIT.values()) {
    if (split.parent !== key || saysPart(split, value)) continue
    const part = split.read(current)
    if (part !== undefined) kept = split.with(kept, part)
  }
  return kept
}

/** Whether a value has the part inside. A list without the entry may just not know of it. */
function saysPart(split: SplitSetting, value: unknown): boolean {
  const part = split.read(value)
  return part !== undefined && !(Array.isArray(value) && part === false)
}

/**
 * The records of a group from the cloud with every part under its own key. Development builds
 * uploaded some inside their setting. Returns the same object when there are none.
 */
export function splitRecords(fields: SettingFields): SettingFields {
  let result = fields
  for (const [key, split] of SPLIT) {
    const record = Object.hasOwn(result, split.parent) ? result[split.parent] : undefined
    if (!record || record.deleted) continue
    const rest = split.without(record.value)
    if (rest === undefined || canonicalJson(rest) === canonicalJson(record.value)) continue
    const { lamport, updatedAt, deviceId } = record
    const part: SettingRecord = { value: split.read(record.value), lamport, updatedAt, deviceId }
    result = {
      [key]: part,
      ...result,
      [split.parent]: { ...record, value: rest },
    }
  }
  return result
}
