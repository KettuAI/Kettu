// Settings of the cloud that a sync recorded but could not apply here: they are applied, or merged
// into what the user changed meanwhile, before the next sync looks for local changes.

import type { SyncConflictCopy } from '@shared/config-sync'
import type { SyncApplyResult, SyncApplySettingOutcome } from './manager'
import { computeSyncChecksum } from './merge'
import { isClearedSetting, type ExportedSyncItems } from './provider'
import {
  mergeSettingValue,
  mergesSetting,
  recordToUpload,
  sameValue,
  settingDefaults,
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
   * Remote-winning field records from a confirmed push conflict merge or per-field apply failure
   * that have not yet been applied to the local adapter. Replayed before local reconciliation on
   * the next sync round so unapplied local values are never mistaken for fresh user edits.
   */
  pendingApplyFields?: SettingFields
  /** Failure or deferral reasons for keys in `pendingApplyFields`. */
  pendingApplyReasons?: Record<string, string>
  /** Checksums of leniently normalized local values written for remote records so they are not re-uploaded. */
  writtenChecksums?: Record<string, string>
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
const ITEM_MERGED_SETTINGS: ReadonlySet<string> = new Set(['startModes', 'atLimit'])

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
  apply(settings: Record<string, unknown>): Promise<SyncApplyResult | void>
  /** Reads exported local settings after applying so normalized writes record `writtenChecksums`. */
  readLocal?(): Promise<ExportedSyncItems['settings']>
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
    const matchesWritten =
      current !== undefined &&
      group.writtenChecksums?.[key] !== undefined &&
      computeSyncChecksum(current) === group.writtenChecksums[key]
    if (matchesWritten || sameValue(current, applied?.deleted ? undefined : applied?.value)) {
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
  failedOutcomes: ReadonlyMap<string, string>,
): void {
  const group = state.settingsGroups[groupId]!
  if (group.etag !== null && group.base?.etag !== group.etag) {
    // Before the merged values take the place of what tells the cloud's.
    const fields = cloudFieldsOf(group) ?? { ...group.base?.fields, ...pending }
    group.base = { etag: group.etag, fields: structuredClone(fields) }
  }
  const remainingPending: SettingFields = {}
  const remainingReasons: Record<string, string> = {}
  for (const [key, record] of Object.entries(plan.records)) {
    if (failedOutcomes.has(key)) {
      if (pending[key]) remainingPending[key] = structuredClone(pending[key]!)
      const reason = failedOutcomes.get(key)
      if (reason) remainingReasons[key] = reason
      continue
    }
    group.fields[key] = structuredClone(record)
    state.lamport = Math.max(state.lamport, record.lamport)
  }
  if (Object.keys(remainingPending).length > 0) {
    group.pendingApplyFields = remainingPending
    if (Object.keys(remainingReasons).length > 0) group.pendingApplyReasons = remainingReasons
    else delete group.pendingApplyReasons
  } else {
    delete group.pendingApplyFields
    delete group.pendingApplyReasons
  }
  if (plan.upload) group.pendingUpload = true
  const settledConflicts = plan.conflicts.filter(({ key }) => !failedOutcomes.has(key))
  if (settledConflicts.length === 0) return
  const found = [...deps.openConflicts(state, groupId), ...settledConflicts]
  deps.trackConflicts(state, groupId, found, deps.now(), pending)
}

/**
 * Settles what waits in every group of `draft`, and in `state`, which is saved at once: a later
 * error must not have the next sync apply it over an edit made since. A group that throws stays as
 * it was; individual settings reported as failed stay in `pendingApplyFields` without blocking the
 * rest of the group. Returns why, by group, and whether anything was written here.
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
      const applyKeys = Object.keys(plan.apply)
      let applyResult: SyncApplyResult | void = undefined
      if (applyKeys.length > 0) {
        applyResult = await deps.apply(plan.apply)
      }
      const failedOutcomes = new Map<string, string>()
      for (const outcome of applyResult?.settings ?? []) {
        if (outcome.status === 'failed' || outcome.status === 'deferred') {
          failedOutcomes.set(outcome.key, outcome.reason ?? outcome.status)
        }
      }
      const succeededApplyKeys = applyKeys.filter((key) => !failedOutcomes.has(key))
      if (succeededApplyKeys.length > 0) applied = true
      commit(deps, draft, groupId, pending, plan, failedOutcomes)
      if (succeededApplyKeys.length > 0 && deps.readLocal) {
        const afterLocal = await deps.readLocal()
        noteWrittenSettings(succeededApplyKeys, afterLocal, draft.settingsGroups, () => groupId)
      }
      const stateChanged =
        !sameValue(before.group, group) || !sameValue(before.conflicts, draft.conflicts)
      if (!stateChanged) continue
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

/**
 * Carries over `writtenChecksums` and still-pending `pendingApplyFields` for fields whose logical
 * cloud record did not change during a pull, keeping `next.fields[key]` at the applied local baseline.
 */
export function carryGroupMetadata(
  previous: PersistedSettingsGroupState,
  next: PersistedSettingsGroupState,
): void {
  if (previous.writtenChecksums) {
    const kept: Record<string, string> = {}
    for (const [key, checksum] of Object.entries(previous.writtenChecksums)) {
      const prevRec = previous.fields[key]
      const nextRec = next.fields[key]
      if (
        prevRec &&
        nextRec &&
        !prevRec.deleted &&
        !nextRec.deleted &&
        sameValue(prevRec.value, nextRec.value)
      ) {
        kept[key] = checksum
      }
    }
    if (Object.keys(kept).length > 0) next.writtenChecksums = kept
  }
  if (previous.pendingApplyFields) {
    for (const [key, pendingRec] of Object.entries(previous.pendingApplyFields)) {
      const nextRec = next.fields[key]
      if (
        !nextRec ||
        nextRec.deleted !== pendingRec.deleted ||
        !sameValue(nextRec.value, pendingRec.value)
      ) {
        continue
      }
      ;(next.pendingApplyFields ??= {})[key] = structuredClone(nextRec)
      const reason = previous.pendingApplyReasons?.[key]
      if (reason) (next.pendingApplyReasons ??= {})[key] = reason
      if (previous.fields[key]) next.fields[key] = structuredClone(previous.fields[key]!)
      else delete next.fields[key]
    }
  }
}

/**
 * Records per-setting outcomes returned by `LocalSyncAdapter.applyRemoteChanges`. Settings that
 * failed validation or write move into `pendingApplyFields` with their reason while restoring the
 * applied baseline to what was on disk before the pull so no false local edit is ever uploaded.
 */
export function recordSettingsApplyOutcomes(
  appliedSettings: Readonly<Record<string, unknown>>,
  result: SyncApplyResult | void,
  settingsGroups: Record<string, PersistedSettingsGroupState>,
  preApplyFields: ReadonlyMap<string, SettingRecord | undefined>,
  exportedBefore: Readonly<Record<string, unknown>>,
  deviceId: string,
  groupOf: (key: string) => string,
): string[] {
  const outcomeByKey = new Map<string, SyncApplySettingOutcome>()
  for (const outcome of result?.settings ?? []) {
    outcomeByKey.set(outcome.key, outcome)
  }
  const appliedKeys: string[] = []
  for (const key of Object.keys(appliedSettings)) {
    const group = settingsGroups[groupOf(key)]
    if (!group) continue
    const outcome = outcomeByKey.get(key)
    if (outcome && (outcome.status === 'failed' || outcome.status === 'deferred')) {
      const attempted = group.fields[key]
      if (attempted) {
        ;(group.pendingApplyFields ??= {})[key] = structuredClone(attempted)
        if (outcome.reason) {
          ;(group.pendingApplyReasons ??= {})[key] = outcome.reason
        } else if (group.pendingApplyReasons) {
          delete group.pendingApplyReasons[key]
          if (Object.keys(group.pendingApplyReasons).length === 0) delete group.pendingApplyReasons
        }
      }
      const known = preApplyFields.get(key)
      const before = exportedBefore[key]
      if (known) group.fields[key] = structuredClone(known)
      else if (before === undefined || isClearedSetting(key, before)) delete group.fields[key]
      else {
        group.fields[key] = {
          value: structuredClone(before),
          lamport: 0,
          updatedAt: 0,
          deviceId,
        }
      }
      if (group.writtenChecksums) {
        delete group.writtenChecksums[key]
        if (Object.keys(group.writtenChecksums).length === 0) delete group.writtenChecksums
      }
    } else {
      appliedKeys.push(key)
      if (group.pendingApplyFields) {
        delete group.pendingApplyFields[key]
        if (Object.keys(group.pendingApplyFields).length === 0) delete group.pendingApplyFields
      }
      if (group.pendingApplyReasons) {
        delete group.pendingApplyReasons[key]
        if (Object.keys(group.pendingApplyReasons).length === 0) delete group.pendingApplyReasons
      }
    }
  }
  return appliedKeys
}

/**
 * Notes settings whose applied local value differs from the cloud record (for example after
 * lenient normalization of an older version's value) so later syncs do not push them back.
 */
export function noteWrittenSettings(
  appliedKeys: readonly string[],
  exportedAfter: Readonly<Record<string, unknown>>,
  settingsGroups: Record<string, PersistedSettingsGroupState>,
  groupOf: (key: string) => string,
): void {
  for (const key of appliedKeys) {
    const group = settingsGroups[groupOf(key)]
    const record = group?.fields[key]
    if (!group || !record || record.deleted || group.pendingApplyFields?.[key]) continue
    const localValue = exportedAfter[key]
    if (localValue === undefined) continue
    const localChecksum = computeSyncChecksum(localValue)
    const recordChecksum = computeSyncChecksum(record.value)
    if (localChecksum !== recordChecksum) {
      ;(group.writtenChecksums ??= {})[key] = localChecksum
    } else if (group.writtenChecksums) {
      delete group.writtenChecksums[key]
      if (Object.keys(group.writtenChecksums).length === 0) delete group.writtenChecksums
    }
  }
}

/** Settles `pendingApplyFields` of one group after `applyPendingSettingsGroup` runs. */
export function settlePendingSettingsGroup(
  group: PersistedSettingsGroupState,
  attemptedKeys: readonly string[],
  result: SyncApplyResult | void,
): string[] {
  const pending = group.pendingApplyFields
  if (!pending) return []
  const failedReasons = new Map<string, string>()
  for (const outcome of result?.settings ?? []) {
    if (outcome.status === 'failed' || outcome.status === 'deferred') {
      failedReasons.set(outcome.key, outcome.reason ?? outcome.status)
    }
  }
  const succeededKeys: string[] = []
  for (const fieldKey of attemptedKeys) {
    if (failedReasons.has(fieldKey)) {
      const reason = failedReasons.get(fieldKey)
      if (reason) (group.pendingApplyReasons ??= {})[fieldKey] = reason
      continue
    }
    if (pending[fieldKey]) {
      group.fields[fieldKey] = structuredClone(pending[fieldKey]!)
      delete pending[fieldKey]
      succeededKeys.push(fieldKey)
    }
    if (group.pendingApplyReasons) {
      delete group.pendingApplyReasons[fieldKey]
    }
  }
  if (Object.keys(pending).length === 0) {
    delete group.pendingApplyFields
    delete group.pendingApplyReasons
  } else if (group.pendingApplyReasons && Object.keys(group.pendingApplyReasons).length === 0) {
    delete group.pendingApplyReasons
  }
  return succeededKeys
}

/** Plans which pending fields of one group can be applied without overwriting newer local edits. */
export function planPendingSettingsGroup(
  group: PersistedSettingsGroupState,
  localSettings: Readonly<Record<string, unknown>>,
): { settingsToApply: Record<string, unknown>; attemptedKeys: string[] } {
  const pending = group.pendingApplyFields
  if (!pending) return { settingsToApply: {}, attemptedKeys: [] }
  const settingsToApply: Record<string, unknown> = {}
  const attemptedKeys: string[] = []
  for (const [fieldKey, rec] of Object.entries(pending)) {
    const known = group.fields[fieldKey]
    const current = localSettings[fieldKey]
    const matchesWritten =
      current !== undefined &&
      group.writtenChecksums?.[fieldKey] !== undefined &&
      computeSyncChecksum(current) === group.writtenChecksums[fieldKey]
    // Changed here while the sync ran: the next one merges the waiting value into it.
    const edited = known
      ? !known.deleted &&
        current !== undefined &&
        !sameValue(current, known.value) &&
        !matchesWritten
      : current !== undefined && !isClearedSetting(fieldKey, current)
    if (edited && !sameValue(current, rec.value)) {
      continue
    }
    attemptedKeys.push(fieldKey)
    if (!rec.deleted) settingsToApply[fieldKey] = settingToApply(fieldKey, current, rec.value)
  }
  return { settingsToApply, attemptedKeys }
}

/**
 * Reconciles exported local settings against tracked group records, respecting pending remote
 * applies and `writtenChecksums` from lenient normalization so unchanged values are never pushed.
 */
export function reconcileSettingsGroups<S extends State>(params: {
  localSettings: Record<string, unknown>
  now: number
  state: S
  deviceId: string
  groupOf: (key: string) => string
  heldEntries: (state: S) => HeldEntries
  trackConflicts: (state: S, groupId: string, now: number) => void
}): Set<string> {
  const { localSettings, now, state, deviceId, groupOf } = params
  const dirtyGroups = new Set<string>()
  for (const group of Object.values(state.settingsGroups)) {
    const cloudFields = cloudFieldsOf(group)
    if (cloudFields && group.etag !== null && group.base?.etag !== group.etag) {
      group.base = { etag: group.etag, fields: structuredClone(cloudFields) }
      delete group.history
    }
  }
  const held = params.heldEntries(state)
  const defaults = settingDefaults()
  const grouped: Record<string, Record<string, unknown>> = {}
  for (const [key, value] of Object.entries(localSettings)) {
    const groupId = groupOf(key)
    grouped[groupId] ??= {}
    grouped[groupId]![key] = value
  }

  for (const [groupId, fields] of Object.entries(grouped)) {
    const stateGroup = state.settingsGroups[groupId] ?? {
      etag: null,
      revision: 0,
      fields: {},
    }
    let changed = false
    for (const [fieldKey, val] of Object.entries(fields)) {
      if (stateGroup.pendingApplyFields?.[fieldKey]) continue
      const existing = stateGroup.fields[fieldKey]
      // Never set as far as sync knows, so nothing was cleared.
      if ((!existing || existing.deleted) && isClearedSetting(fieldKey, val)) continue
      const nextChecksum = computeSyncChecksum(val)
      if (stateGroup.writtenChecksums?.[fieldKey] === nextChecksum) continue
      if (stateGroup.writtenChecksums && fieldKey in stateGroup.writtenChecksums) {
        delete stateGroup.writtenChecksums[fieldKey]
        if (Object.keys(stateGroup.writtenChecksums).length === 0) {
          delete stateGroup.writtenChecksums
        }
      }
      const prevChecksum =
        existing && !existing.deleted ? computeSyncChecksum(existing.value) : null
      if (nextChecksum !== prevChecksum) {
        const untouchedDefault =
          (!existing || existing.lamport === 0) && sameValue(val, defaults[fieldKey])
        if (!untouchedDefault) state.lamport += 1
        stateGroup.fields[fieldKey] = {
          value: structuredClone(val),
          lamport: untouchedDefault ? 0 : state.lamport,
          updatedAt: untouchedDefault && !existing ? 0 : now,
          deviceId,
          ...(mergesSetting(fieldKey) ? { merges: true as const } : {}),
        }
        const waiting = held.get(fieldKey)
        const inCloud = stateGroup.base?.fields[fieldKey]
        if (waiting && recordToUpload(stateGroup.fields[fieldKey], waiting, inCloud) === inCloud) {
          state.settingsGroups[groupId] = stateGroup
        } else changed = true
      }
    }
    if (changed) {
      stateGroup.pendingUpload = true
      state.settingsGroups[groupId] = stateGroup
      dirtyGroups.add(groupId)
    } else if (
      (stateGroup.etag === null && Object.keys(stateGroup.fields).length > 0) ||
      stateGroup.pendingUpload === true
    ) {
      stateGroup.pendingUpload = true
      state.settingsGroups[groupId] = stateGroup
      dirtyGroups.add(groupId)
    }
    if (held.size > 0) params.trackConflicts(state, groupId, now)
  }
  return dirtyGroups
}
