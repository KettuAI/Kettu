import { normalizeMemoryProvidersConfig } from '@shared/plugin-memory'
import { DEFAULT_SETTINGS, MAX_LINK_SITES, USAGE_INDICATORS } from '@shared/settings'
import { MAX_CUSTOM_MODELS_PER_AGENT } from '@shared/workflow-custom-models'
import { canonicalJson, compareLwwClock } from './merge'
import { extractPortableSettings, isClearedSetting, type PortableSettingKey } from './provider'

/** One synced setting as it travels and as each device keeps it. */
export interface SettingRecord {
  value: unknown
  lamport: number
  updatedAt: number
  deviceId: string
  deleted?: boolean
  /**
   * Set on merged settings and text by the versions that merge them. 0.1.96 and earlier replace a
   * record whole, without this, when their user changes the setting.
   */
  merges?: true
}

export type SettingFields = Record<string, SettingRecord>

/** Settings that hold several entries, merged entry by entry. All others are a single value. */
const MERGED_SETTINGS: ReadonlySet<string> = new Set<PortableSettingKey>([
  'appearance.themeMix',
  'appearance.themeComponents',
  'appearance.sidebarHidden',
  'appearance.pluginSlots',
  'appearance.trayWidgets',
  'appearance.fonts',
  'thread.alwaysOpenIn',
  'notifications.sounds',
  'notifications.pluginKinds',
  'workflow.customModels',
  'workflow.customModelTiers',
  'startModes',
  'atLimit',
  'idleSessions',
  'startedSessions',
  'bots',
  'usage.indicators',
  'memory.providers',
])

/**
 * The merged settings that are lists the user fills in: an entry both sides changed is for the user
 * to settle. In the others every entry is a single choice, where the later change wins.
 */
const LIST_SETTINGS: ReadonlySet<string> = new Set<PortableSettingKey>([
  'appearance.trayWidgets',
  'thread.alwaysOpenIn',
  'workflow.customModels',
  'workflow.customModelTiers',
  'startModes',
  'atLimit',
])

/** Free text, which only the user can merge. */
const TEXT_SETTINGS: ReadonlySet<string> = new Set<PortableSettingKey>([
  'general.sessionTitleConstraints',
])

/** What users fill in themselves, so a device that joins adds its own to what the cloud has. */
const JOINED_SETTINGS: ReadonlySet<string> = new Set<PortableSettingKey>([
  'thread.alwaysOpenIn',
  'workflow.customModels',
  'workflow.customModelTiers',
  'startModes',
  'atLimit',
  'general.sessionTitleConstraints',
])

/** The most entries the settings store takes; it refuses a longer value whole. */
const MAX_ENTRIES: ReadonlyMap<string, { record?: number; list?: number }> = new Map([
  ['thread.alwaysOpenIn', { record: MAX_LINK_SITES }],
  ['workflow.customModels', { list: MAX_CUSTOM_MODELS_PER_AGENT }],
])

const MAX_HISTORY = 5

/** The factory defaults, keyed like the exported portable settings. */
export function settingDefaults(): Readonly<Record<string, unknown>> {
  return {
    ...extractPortableSettings(DEFAULT_SETTINGS),
    'memory.providers': normalizeMemoryProvidersConfig(undefined),
  }
}

/** Whether a record of the setting carries the `merges` mark. */
export function mergesSetting(key: string): boolean {
  return MERGED_SETTINGS.has(key) || TEXT_SETTINGS.has(key)
}

export function sameValue(a: unknown, b: unknown): boolean {
  if (a === undefined || b === undefined) return a === b
  return canonicalJson(a) === canonicalJson(b)
}

function valueOf(record: SettingRecord | undefined): unknown {
  return record?.deleted ? undefined : record?.value
}

/**
 * Which of two changes made without knowing of each other counts as the later one. A device counts
 * on from the highest count it has seen, so a change made after seeing another always has more.
 */
function isLater(a: SettingRecord, b: SettingRecord): boolean {
  return a.lamport !== b.lamport ? a.lamport > b.lamport : a.deviceId > b.deviceId
}

/** The record with clocks that 0.1.96 and earlier, which compare only those, take over `other`. */
function outranking(record: SettingRecord, other: SettingRecord): SettingRecord {
  if (compareLwwClock(record, other) > 0) return structuredClone(record)
  return {
    ...structuredClone(record),
    lamport: Math.max(record.lamport, other.lamport),
    updatedAt: Math.max(record.updatedAt, other.updatedAt) + 1,
  }
}

type Container = 'list' | 'record'

function containerOf(value: unknown): Container | null {
  if (Array.isArray(value)) return 'list'
  return typeof value === 'object' && value !== null ? 'record' : null
}

/** A list or record as its entries by name. A list entry is named by its kind or is its own name. */
function entriesOf(value: unknown): Map<string, unknown> {
  if (Array.isArray(value)) {
    return new Map(
      value.map((item: unknown) => {
        const kind = containerOf(item) === 'record' ? (item as { kind?: unknown }).kind : undefined
        return [typeof kind === 'string' ? kind : canonicalJson(item), item]
      }),
    )
  }
  return new Map(Object.entries((value ?? {}) as Record<string, unknown>))
}

/** The names that lead to an entry inside a setting; empty for the setting as a whole. */
export type EntryPath = readonly string[]

/** The value at `path`, undefined where there is none. */
export function entryAt(value: unknown, path: EntryPath): unknown {
  return path.reduce<unknown>((at, name) => {
    return containerOf(at) === null ? undefined : entriesOf(at).get(name)
  }, value)
}

/** The value with another entry at `path`, or without it when `entry` is undefined. */
export function withEntry(value: unknown, path: EntryPath, entry: unknown): unknown {
  const [name, ...rest] = path
  if (name === undefined) return entry
  const container = containerOf(value)
  if (container === null && entry === undefined) return value
  const entries = container === null ? new Map<string, unknown>() : entriesOf(value)
  const next = withEntry(entries.get(name), rest, entry)
  if (next === undefined) entries.delete(name)
  else entries.set(name, next)
  return container === 'list' ? [...entries.values()] : Object.fromEntries(entries)
}

interface MergeRules {
  localLater: boolean
  limits: { record?: number; list?: number }
  /** Collects the entries both sides changed, which then keep the local value. */
  conflicts: EntryPath[] | null
}

/** Merges two values changed since `base`, which is undefined where an entry did not exist. */
function mergeValues(
  base: unknown,
  local: unknown,
  remote: unknown,
  rules: MergeRules,
  path: EntryPath = [],
): unknown {
  const { localLater, limits, conflicts } = rules
  if (sameValue(local, remote) || sameValue(local, base)) return remote
  if (sameValue(remote, base)) return local
  const container = containerOf(local ?? remote)
  if (
    container === null ||
    (local !== undefined && containerOf(local) !== container) ||
    (remote !== undefined && containerOf(remote) !== container)
  ) {
    if (conflicts && local !== undefined && remote !== undefined) {
      conflicts.push(path)
      return local
    }
    // An entry deleted on one side and changed on the other stays.
    return (localLater ? (local ?? remote) : (remote ?? local)) as unknown
  }
  const before = containerOf(base) === container ? entriesOf(base) : new Map<string, unknown>()
  const mine = entriesOf(local)
  const theirs = entriesOf(remote)
  const names = new Set(
    localLater ? [...mine.keys(), ...theirs.keys()] : [...theirs.keys(), ...mine.keys()],
  )
  const merged = [...names]
    .map(
      (name) =>
        [
          name,
          mergeValues(before.get(name), mine.get(name), theirs.get(name), rules, [...path, name]),
        ] as const,
    )
    .filter(([, value]) => value !== undefined)
    .slice(0, limits[container])
  if (merged.length === 0 && (local === undefined || remote === undefined)) return undefined
  return container === 'list' ? merged.map(([, value]) => value) : Object.fromEntries(merged)
}

/**
 * Merges the entries of a setting two sides changed since `base`. Entries of a list that both
 * changed keep the local value and are returned, as are those in `held` while the sides differ.
 */
export function mergeSettingValue(
  key: string,
  base: unknown,
  local: unknown,
  remote: unknown,
  localLater: boolean,
  held: readonly EntryPath[] = [],
): { value: unknown; conflicts: EntryPath[] } {
  const conflicts: EntryPath[] = []
  // Without a value both started from, neither side of a held entry counts as unchanged.
  const start = held.reduce((value, path) => withEntry(value, path, undefined), base)
  const merged = mergeValues(start, local, remote, {
    localLater,
    limits: MAX_ENTRIES.get(key) ?? {},
    conflicts: LIST_SETTINGS.has(key) ? conflicts : null,
  })
  if (key !== 'usage.indicators' || !Array.isArray(merged)) return { value: merged, conflicts }
  // The settings store keeps these in one order, and another order would count as a change.
  const rank = (item: unknown) => {
    const index = (USAGE_INDICATORS as readonly unknown[]).indexOf(item)
    return index < 0 ? USAGE_INDICATORS.length : index
  }
  return { value: merged.toSorted((a, b) => rank(a) - rank(b)), conflicts }
}

/** The entries of a value at every level, to count or compare. */
function leavesOf(value: unknown, path = ''): string[] {
  if (value === undefined) return []
  if (containerOf(value) === null) return [`${path}=${canonicalJson(value)}`]
  return [...entriesOf(value)].flatMap(([name, item]) =>
    leavesOf(item, `${path}/${JSON.stringify(name)}`),
  )
}

function countChanges(from: unknown, to: unknown): number {
  const before = new Set(leavesOf(from))
  const after = new Set(leavesOf(to))
  return before.symmetricDifference(after).size
}

/** Whether taking `next` loses anything of the local value, rather than only adding to it. */
export function losesContent(key: string, local: unknown, next: unknown): boolean {
  if (local === undefined || isClearedSetting(key, local) || sameValue(local, next)) return false
  if (!MERGED_SETTINGS.has(key)) return true
  const kept = new Set(leavesOf(next))
  return leavesOf(local).some((leaf) => !kept.has(leaf))
}

/**
 * The value a change in the cloud was made to. That is the last one seen there, unless a version
 * that does not merge wrote over it without having seen it. Its count tells when it cannot have.
 * Otherwise the value it changed the least is taken, so that what it left out by not knowing of it
 * is not mistaken for something its user removed.
 */
function ancestorOf(
  key: string,
  base: SettingRecord | undefined,
  history: readonly SettingRecord[],
  remote: SettingRecord,
): unknown {
  if (!base) return settingDefaults()[key]
  if (remote.merges || !mergesSetting(key)) return valueOf(base)
  const known = [base, ...history]
  const own = known.findIndex((record) => record.deviceId === remote.deviceId)
  const candidates = (own < 0 ? known : known.slice(0, own + 1)).filter(
    (record) => record === known[own] || record.lamport < remote.lamport,
  )
  if (candidates.length === 0) return settingDefaults()[key]
  if (TEXT_SETTINGS.has(key)) return valueOf(candidates[0])
  // Only removals from the last value: its user saw that value and removed them.
  if (candidates[0] === base && !losesContent(key, remote.value, valueOf(base))) {
    return valueOf(base)
  }
  let best = candidates[0]!
  let fewest = Infinity
  for (const candidate of candidates) {
    const changes = countChanges(valueOf(candidate), valueOf(remote))
    if (changes > 0 && changes < fewest) {
      best = candidate
      fewest = changes
    }
  }
  return valueOf(best)
}

/** A setting, or one entry of it, that both sides changed in a way only the user can settle. */
export interface SettingConflict {
  key: string
  entry: EntryPath
}

/** What waits for the user to choose a side, by setting. */
export type HeldEntries = ReadonlyMap<string, readonly EntryPath[]>

/**
 * The record to send to the cloud: what waits for the user keeps the cloud's value there. Returns
 * the cloud's own record when nothing else differs, so that it is not written again.
 */
export function recordToUpload(
  record: SettingRecord,
  held: readonly EntryPath[] | undefined,
  inCloud: SettingRecord | undefined,
): SettingRecord | undefined {
  if (!held) return record
  const theirs = valueOf(inCloud)
  const value = held.reduce(
    (shared, path) => withEntry(shared, path, entryAt(theirs, path)),
    record.value,
  )
  return value === undefined || (inCloud && sameValue(value, theirs))
    ? inCloud
    : { ...record, value }
}

export interface MergeSettingsInput {
  local: SettingFields
  remote: SettingFields
  /** What the cloud held when this device last saw it; undefined when that is not known. */
  base: SettingFields | undefined
  /** Earlier values of merged settings in the cloud, newest first. */
  history?: Record<string, SettingRecord[]>
  /** What already waits for the user to choose a side. */
  held?: HeldEntries
  lamport: number
  now: number
  deviceId: string
}

export interface MergeSettingsResult {
  /** What this device should hold. What is in conflict keeps the local value. */
  merged: SettingFields
  /** Settings whose merged value differs from the local one. */
  changedKeys: string[]
  conflicts: SettingConflict[]
  lamport: number
}

/**
 * Merges a group of settings with the cloud's. Every upload is made on top of the version it
 * replaces, so a side that still has the last value seen in the cloud made no change, whatever the
 * clocks say.
 */
export function mergeSettings(input: MergeSettingsInput): MergeSettingsResult {
  const { local, remote, base, now, deviceId } = input
  const merged: SettingFields = {}
  const changedKeys: string[] = []
  const conflicts: SettingConflict[] = []
  let lamport = input.lamport
  for (const record of [...Object.values(local), ...Object.values(remote)]) {
    lamport = Math.max(lamport, record.lamport)
  }

  const mergeOne = (key: string, mine: SettingRecord, theirs: SettingRecord): SettingRecord => {
    // Counts only rise in the cloud. A lower one means it is not the vault this device saw.
    const last = base?.[key]
    const seen = last && last.lamport <= theirs.lamport ? last : undefined
    const localLater = isLater(mine, theirs)
    if (sameValue(valueOf(mine), valueOf(theirs))) return theirs

    if (!mergesSetting(key) || mine.deleted || theirs.deleted) {
      if (seen && sameValue(valueOf(mine), valueOf(seen))) return theirs
      if (seen && sameValue(valueOf(theirs), valueOf(seen))) return outranking(mine, theirs)
      return localLater ? outranking(mine, theirs) : theirs
    }

    // Without a common value, a default nobody chose says nothing against a real change.
    if (!seen && (mine.lamport === 0) !== (theirs.lamport === 0)) {
      return mine.lamport === 0 ? theirs : outranking(mine, theirs)
    }
    const ancestor = ancestorOf(key, seen, input.history?.[key] ?? [], theirs)
    if (TEXT_SETTINGS.has(key)) {
      if (!input.held?.has(key)) {
        if (sameValue(mine.value, ancestor)) return theirs
        if (sameValue(theirs.value, ancestor)) return outranking(mine, theirs)
      }
      // A text cleared on one side and changed on the other stays.
      if (mine.value === '') return theirs
      if (theirs.value === '') return outranking(mine, theirs)
      conflicts.push({ key, entry: [] })
      return mine
    }
    const held = input.held?.get(key)
    const result = mergeSettingValue(key, ancestor, mine.value, theirs.value, localLater, held)
    const { value } = result
    conflicts.push(...result.conflicts.map((entry) => ({ key, entry })))
    if (sameValue(value, theirs.value)) return theirs
    if (sameValue(value, mine.value)) {
      const { deviceId: from } = mine
      return { ...outranking(mine, theirs), deviceId: from || deviceId, merges: true }
    }
    lamport += 1
    return { value, lamport, updatedAt: now, deviceId, merges: true }
  }

  for (const key of new Set([...Object.keys(local), ...Object.keys(remote)])) {
    const mine = Object.hasOwn(local, key) ? local[key] : undefined
    const theirs = Object.hasOwn(remote, key) ? remote[key] : undefined
    const record = mine && theirs ? mergeOne(key, mine, theirs) : (mine ?? theirs)!
    merged[key] = structuredClone(record)
    lamport = Math.max(lamport, record.lamport)
    if (!mine || !sameValue(valueOf(mine), valueOf(record))) changedKeys.push(key)
  }
  return { merged, changedKeys, conflicts, lamport }
}

/**
 * The local fields with what a device that joins puts beside the cloud's. Where both have an entry
 * the cloud's wins, since an empty device id loses every tie.
 */
export function joiningFields(
  exported: Record<string, unknown>,
  fields: SettingFields,
  remote: SettingFields,
): SettingFields {
  const joined: SettingFields = { ...fields }
  const defaults = settingDefaults()
  for (const [key, theirs] of Object.entries(remote)) {
    if (fields[key] || !JOINED_SETTINGS.has(key) || !Object.hasOwn(exported, key)) continue
    if (sameValue(exported[key], defaults[key])) continue
    joined[key] = {
      value: structuredClone(exported[key]),
      lamport: Math.min(1, theirs.lamport),
      updatedAt: 0,
      deviceId: '',
      merges: true,
    }
  }
  return joined
}

/** The history after the cloud moved from `before` to `after`. */
export function extendHistory(
  history: Record<string, SettingRecord[]> | undefined,
  before: SettingFields | undefined,
  after: SettingFields,
): Record<string, SettingRecord[]> {
  const next = { ...history }
  for (const [key, record] of Object.entries(before ?? {})) {
    if (!mergesSetting(key) || sameValue(valueOf(record), valueOf(after[key]))) continue
    next[key] = [structuredClone(record), ...(next[key] ?? [])].slice(0, MAX_HISTORY)
  }
  return next
}

/** Both texts in one, or null when they do not fit. */
export function joinTexts(local: unknown, remote: unknown, maxChars: number): string | null {
  if (typeof local !== 'string' || typeof remote !== 'string') return null
  const joined = [local, remote].filter((text) => text !== '').join('; ')
  return joined.length <= maxChars ? joined : null
}
