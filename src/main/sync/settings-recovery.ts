// Settings of the cloud that a sync recorded but could not apply here: they are applied, or merged
// into what the user changed meanwhile, before the next sync looks for local changes.

import type { SyncConflictCopy } from '@shared/config-sync'
import { isClearedSetting, type ExportedSyncItems } from './provider'
import {
  mergeSettingValue,
  mergesSetting,
  recordToUpload,
  sameValue,
  type HeldEntries,
  type SettingConflict,
  type SettingFields,
  type SettingRecord,
} from './settings-merge'

export interface PersistedSettingsGroupState {
  etag: string | null
  revision: number
  /** 远端实际存储使用的传输层键名（兼容编码键与历史未编码键）。 */
  remoteItemId?: string
  /** True while local field changes have not yet been confirmed by a successful remote PUT. */
  pendingUpload?: boolean
  /**
   * Remote-winning field records from a confirmed push conflict merge that have not yet been
   * applied to the local adapter. Replayed before local reconciliation on the next sync round so
   * unapplied local values are never mistaken for fresh user edits.
   */
  pendingApplyFields?: SettingFields
  /** The fields as last seen in the cloud, which a merge compares both sides with. */
  base?: { etag: string; fields: SettingFields }
  /** Earlier values in the cloud of settings that merge, newest first. */
  history?: Record<string, SettingRecord[]>
  fields: SettingFields
}

/**
 * The fields the cloud held when this device last saw them. A state from before they were kept has
 * them when nothing waits to be uploaded. An etag from another write means an older version ran
 * since.
 */
export function cloudFieldsOf(group: PersistedSettingsGroupState): SettingFields | undefined {
  if (group.etag === null) return undefined
  if (group.base?.etag === group.etag) return group.base.fields
  return group.pendingUpload ? undefined : { ...group.fields, ...group.pendingApplyFields }
}

/** Settings applied item by item, where leaving an item out keeps it and only `null` removes it. */
const ITEM_MERGED_SETTINGS: ReadonlySet<string> = new Set(['startModes'])

/** A value as the local adapter takes it, with the items it takes from `previous` set to `null`. */
export function settingToApply(key: string, previous: unknown, value: unknown): unknown {
  const next: unknown = structuredClone(value)
  if (!ITEM_MERGED_SETTINGS.has(key) || typeof next !== 'object' || next === null) return next
  const cleared = Object.keys(previous ?? {}).filter((id) => !Object.hasOwn(next, id))
  return { ...next, ...Object.fromEntries(cleared.map((id) => [id, null])) }
}

interface State {
  lamport: number
  settingsGroups: Record<string, PersistedSettingsGroupState>
  conflicts: SyncConflictCopy[]
}

export interface SettingsRecoveryDeps<S extends State> {
  deviceId: string
  now(): number
  stopped(): boolean
  heldEntries(state: S): HeldEntries
  openConflicts(state: S, groupId: string): SettingConflict[]
  trackConflicts(
    state: S,
    groupId: string,
    found: readonly SettingConflict[],
    now: number,
    waiting: SettingFields,
  ): void
  /** Writes settings to this device, after a snapshot when that loses any of their content. */
  apply(settings: Record<string, unknown>): Promise<void>
  save(): Promise<void>
}

/** What becomes of the waiting settings of a group. */
interface Plan {
  records: SettingFields
  /** What has to be written here first. */
  apply: Record<string, unknown>
  conflicts: SettingConflict[]
  /** The merge holds something the cloud does not have. */
  upload: boolean
}

function planGroup<S extends State>(
  deps: SettingsRecoveryDeps<S>,
  state: S,
  group: PersistedSettingsGroupState,
  pending: SettingFields,
  local: ExportedSyncItems['settings'],
): Plan {
  const plan: Plan = { records: {}, apply: {}, conflicts: [], upload: false }
  const mergedRecord = (value: unknown, theirs: SettingRecord): SettingRecord => {
    state.lamport = Math.max(state.lamport, theirs.lamport) + 1
    const { deviceId } = deps
    return { value, lamport: state.lamport, updatedAt: deps.now(), deviceId, merges: true }
  }
  for (const [key, theirs] of Object.entries(pending)) {
    // Unless something below says otherwise, the cloud's is what the next steps compare with: an
    // edit made here since then counts as made on top of it.
    plan.records[key] = theirs
    if (theirs.deleted) continue
    const applied = group.fields[key]
    // Never set here is no edit: only clearing a value that was applied is one.
    const current =
      applied !== undefined || !isClearedSetting(key, local[key]) ? local[key] : undefined
    if (sameValue(current, theirs.value)) continue
    if (sameValue(current, applied?.deleted ? undefined : applied?.value)) {
      plan.apply[key] = settingToApply(key, local[key], theirs.value)
      continue
    }
    if (!mergesSetting(key) || current === undefined || theirs.value === '') continue
    // A text cleared here and changed in the cloud stays, as in any other merge.
    const unchanged = group.base !== undefined && sameValue(theirs.value, applied?.value)
    if (current === '' && !unchanged) {
      plan.apply[key] = settingToApply(key, current, theirs.value)
      continue
    }
    // Edited without having seen the waiting value: a text keeps both for the user to choose.
    if (typeof current === 'string' && current !== '') {
      plan.records[key] = mergedRecord(current, theirs)
      plan.conflicts.push({ key, entry: [] })
      continue
    }
    const { value, conflicts } = mergeSettingValue(
      key,
      // Without the cloud's fields nothing tells what both sides started from.
      group.base ? applied?.value : undefined,
      current,
      theirs.value,
      true,
      deps.heldEntries(state).get(key),
    )
    if (!sameValue(value, current)) plan.apply[key] = settingToApply(key, current, value)
    if (sameValue(value, theirs.value)) continue
    const record = mergedRecord(value, theirs)
    plan.records[key] = record
    plan.conflicts.push(...conflicts.map((entry) => ({ key, entry })))
    const held = conflicts.length > 0 ? conflicts : undefined
    if (recordToUpload(record, held, theirs) !== theirs) plan.upload = true
  }
  return plan
}

function commit<S extends State>(
  deps: SettingsRecoveryDeps<S>,
  state: S,
  groupId: string,
  pending: SettingFields,
  plan: Plan,
): void {
  const group = state.settingsGroups[groupId]!
  if (group.etag !== null && group.base?.etag !== group.etag) {
    // Before the merged values take the place of what tells the cloud's.
    const fields = cloudFieldsOf(group) ?? { ...group.base?.fields, ...pending }
    group.base = { etag: group.etag, fields: structuredClone(fields) }
  }
  Object.assign(group.fields, structuredClone(plan.records))
  for (const { lamport } of Object.values(plan.records)) {
    state.lamport = Math.max(state.lamport, lamport)
  }
  delete group.pendingApplyFields
  if (plan.upload) group.pendingUpload = true
  if (plan.conflicts.length === 0) return
  const found = [...deps.openConflicts(state, groupId), ...plan.conflicts]
  deps.trackConflicts(state, groupId, found, deps.now(), pending)
}

/**
 * Settles what waits in every group of `draft`, and in `state`, which is saved at once: a later
 * error must not have the next sync apply it over an edit made since. A group that fails stays as
 * it was. Returns why, by group, and whether anything was written here.
 */
export async function recoverPendingSettings<S extends State>(
  deps: SettingsRecoveryDeps<S>,
  draft: S,
  state: S,
  local: ExportedSyncItems['settings'],
): Promise<{ applied: boolean; failed: Map<string, string> }> {
  const failed = new Map<string, string>()
  let applied = false
  for (const [groupId, group] of Object.entries(draft.settingsGroups)) {
    const pending = group.pendingApplyFields
    if (!pending || Object.keys(pending).length === 0) continue
    if (deps.stopped()) break
    const before = structuredClone({ group, conflicts: draft.conflicts })
    try {
      const plan = planGroup(deps, draft, group, pending, local)
      if (Object.keys(plan.apply).length > 0) {
        applied = true
        await deps.apply(plan.apply)
      }
      commit(deps, draft, groupId, pending, plan)
    } catch (error) {
      draft.settingsGroups[groupId] = before.group
      draft.conflicts = before.conflicts
      failed.set(groupId, error instanceof Error ? error.message : String(error))
      continue
    }
    state.settingsGroups[groupId] = structuredClone(group)
    state.conflicts = structuredClone(draft.conflicts)
    state.lamport = Math.max(state.lamport, draft.lamport)
    await deps.save()
  }
  return { applied, failed }
}
