// Lenient normalization and per-field validation for incoming synced settings so older or newer
// versions' values never abort an entire sync batch or write partial files before checking.

import { normalizeMemoryProvidersConfig } from '@shared/plugin-memory'
import { normalizeToolbarSettings, type SettingsFile, type SettingsPatch } from '@shared/settings'
import type { SettingsStore } from '../settings'
import {
  mergeSettings,
  normalizeLenientSettingField,
  validateSettingsPatch,
} from '../settings-schema'
import { withoutLocalChoices } from './local-agents'
import type { SyncApplySettingOutcome } from './manager'
import { applyPortableSettings, extractPortableSettings, PORTABLE_SETTINGS_KEYS } from './provider'
import { splitSetting } from './split-settings'

export const PORTABLE_SETTINGS_KEY_SET = new Set<string>(PORTABLE_SETTINGS_KEYS)
const TOP_LEVEL_PORTABLE_SETTINGS_KEY_SET = new Set<string>(
  PORTABLE_SETTINGS_KEYS.filter((key) => !key.includes('.')),
)
const TOOLBAR_KEYS = new Set(['toolbarLeft', 'toolbarRight', 'toolbarHidden'])

export interface SyncSettingsLogger {
  warn(message: string): void
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Normalizes a partial or legacy toolbar appearance patch using the same `normalizeToolbarSettings`
 * logic as `parseSettingsFile`, filling omitted sides from `currentAppearance`.
 */
export function normalizeLenientToolbarPatch(
  currentAppearance: Pick<
    SettingsFile['appearance'],
    'toolbarLeft' | 'toolbarRight' | 'toolbarHidden'
  >,
  incoming: { toolbarLeft?: unknown; toolbarRight?: unknown; toolbarHidden?: unknown },
): Partial<Pick<SettingsFile['appearance'], 'toolbarLeft' | 'toolbarRight' | 'toolbarHidden'>> {
  const hasLeft = 'toolbarLeft' in incoming && incoming.toolbarLeft !== undefined
  const hasRight = 'toolbarRight' in incoming && incoming.toolbarRight !== undefined
  const hasHidden = 'toolbarHidden' in incoming && incoming.toolbarHidden !== undefined
  if (!hasLeft && !hasRight && !hasHidden) return {}
  if (
    (hasLeft && !Array.isArray(incoming.toolbarLeft)) ||
    (hasRight && !Array.isArray(incoming.toolbarRight)) ||
    (hasHidden && !Array.isArray(incoming.toolbarHidden))
  ) {
    return incoming as Partial<
      Pick<SettingsFile['appearance'], 'toolbarLeft' | 'toolbarRight' | 'toolbarHidden'>
    >
  }
  const normalized = normalizeToolbarSettings(
    hasLeft ? incoming.toolbarLeft : currentAppearance.toolbarLeft,
    hasRight ? incoming.toolbarRight : currentAppearance.toolbarRight,
    hasHidden ? incoming.toolbarHidden : currentAppearance.toolbarHidden,
  )
  if (!hasLeft && !hasRight) {
    return { toolbarHidden: normalized.toolbarHidden }
  }
  return normalized
}

export interface PreparedPortableSettings {
  /** Validated, leniently normalized `SettingsPatch` ready for `SettingsStore.update`. */
  patch: Record<string, unknown>
  /** Normalized portable values keyed by incoming setting key, for pre-apply backup checks. */
  normalizedValues: Record<string, unknown>
  /** Per-key apply outcomes for known portable keys (excluding `memory.providers`). */
  outcomes: SyncApplySettingOutcome[]
  /** Maps each validated `(section.field | section)` patch path back to its source portable keys. */
  sourceKeysByPath: Map<string, string[]>
}

function setPatchPath(patch: Record<string, unknown>, targetPath: string, value: unknown): void {
  const dot = targetPath.indexOf('.')
  if (dot < 0) {
    patch[targetPath] = value
    return
  }
  const section = targetPath.slice(0, dot)
  const field = targetPath.slice(dot + 1)
  const bucket = isRecord(patch[section]) ? (patch[section] as Record<string, unknown>) : {}
  bucket[field] = value
  patch[section] = bucket
}

function readNextValue(
  next: Record<string, unknown>,
  targetPath: string,
): { found: boolean; value: unknown } {
  const dot = targetPath.indexOf('.')
  if (dot < 0) return { found: Object.hasOwn(next, targetPath), value: next[targetPath] }
  const section = targetPath.slice(0, dot)
  const field = targetPath.slice(dot + 1)
  const nextSection = next[section]
  if (!isRecord(nextSection) || !Object.hasOwn(nextSection, field)) {
    return { found: false, value: undefined }
  }
  return { found: true, value: nextSection[field] }
}

function buildSinglePathCandidate(targetPath: string, value: unknown): Record<string, unknown> {
  const dot = targetPath.indexOf('.')
  if (dot < 0) return { [targetPath]: value }
  const section = targetPath.slice(0, dot)
  const field = targetPath.slice(dot + 1)
  const lenient = normalizeLenientSettingField(section, field, value)
  return { [section]: { [field]: lenient.handled ? lenient.value : value } }
}

function validateCandidate(
  current: SettingsFile,
  candidate: Record<string, unknown>,
): { ok: true; validated: SettingsPatch; merged: SettingsFile } | { ok: false; reason: string } {
  try {
    const validated = validateSettingsPatch(candidate)
    const merged = mergeSettings(current, validated)
    return { ok: true, validated, merged }
  } catch (error) {
    return { ok: false, reason: errorMessage(error) }
  }
}

/**
 * Normalizes and validates incoming portable settings one target field at a time so legacy values
 * (like an older `appearance.sidebarOrder`) apply cleanly and a single invalid setting never
 * aborts the rest of the sync batch.
 */
export function preparePortableSettingsPatch(
  current: SettingsFile,
  portable: Record<string, unknown>,
  log?: SyncSettingsLogger,
): PreparedPortableSettings {
  const currentRecord = current as unknown as Record<string, unknown>
  const patch: Record<string, unknown> = {}
  const normalizedValues: Record<string, unknown> = {}
  const outcomes: SyncApplySettingOutcome[] = []
  const sourceKeysByPath = new Map<string, string[]>()

  const groups = new Map<string, string[]>()
  const toolbarIncoming: Record<string, unknown> = {}
  const toolbarSourceKeys: string[] = []

  for (const key of Object.keys(portable)) {
    if (!PORTABLE_SETTINGS_KEY_SET.has(key) || portable[key] === undefined) continue
    if (key === 'memory.providers') {
      if (isRecord(portable[key])) {
        normalizedValues[key] = normalizeMemoryProvidersConfig(portable[key])
      }
      continue
    }
    const targetPath = splitSetting(key)?.parent ?? key
    if (
      targetPath.startsWith('appearance.') &&
      TOOLBAR_KEYS.has(targetPath.slice('appearance.'.length))
    ) {
      toolbarIncoming[targetPath.slice('appearance.'.length)] = portable[key]
      toolbarSourceKeys.push(key)
      continue
    }
    const list = groups.get(targetPath)
    if (list) list.push(key)
    else groups.set(targetPath, [key])
  }

  const recordAccepted = (
    targetPath: string,
    keys: readonly string[],
    validated: SettingsPatch,
    merged: SettingsFile,
  ): void => {
    const { found, value } = readNextValue(
      validated as unknown as Record<string, unknown>,
      targetPath,
    )
    if (found) {
      setPatchPath(patch, targetPath, value)
      sourceKeysByPath.set(targetPath, [...(sourceKeysByPath.get(targetPath) ?? []), ...keys])
    }
    const exportedAfter = extractPortableSettings(merged as unknown as Record<string, unknown>)
    for (const key of keys) {
      if (Object.hasOwn(exportedAfter, key)) {
        normalizedValues[key] = exportedAfter[key]
      }
      outcomes.push({ key, status: 'applied' })
    }
  }

  const recordFailed = (keys: readonly string[], reason: string): void => {
    for (const key of keys) {
      log?.warn(`Skipped invalid synced setting "${key}": ${reason}`)
      outcomes.push({ key, status: 'failed', reason })
    }
  }

  // Handle linked toolbar keys together using the same lenient normalizer as settings.json.
  if (toolbarSourceKeys.length > 0) {
    const normalizedToolbar = normalizeLenientToolbarPatch(current.appearance, toolbarIncoming)
    const checked = validateCandidate(current, { appearance: normalizedToolbar })
    if (checked.ok) {
      const appearance = (checked.validated.appearance ?? {}) as Record<string, unknown>
      for (const field of Object.keys(appearance)) {
        const targetPath = `appearance.${field}`
        setPatchPath(patch, targetPath, appearance[field])
        sourceKeysByPath.set(targetPath, [...toolbarSourceKeys])
      }
      const exportedAfter = extractPortableSettings(
        checked.merged as unknown as Record<string, unknown>,
      )
      for (const key of toolbarSourceKeys) {
        if (Object.hasOwn(exportedAfter, key)) normalizedValues[key] = exportedAfter[key]
        outcomes.push({ key, status: 'applied' })
      }
    } else {
      recordFailed(toolbarSourceKeys, checked.reason)
    }
  }

  for (const [targetPath, keys] of groups) {
    const subset: Record<string, unknown> = {}
    for (const key of keys) subset[key] = portable[key]
    const next = applyPortableSettings(currentRecord, subset)
    const { found, value } = readNextValue(next, targetPath)
    if (!found) continue

    const combinedCheck = validateCandidate(current, buildSinglePathCandidate(targetPath, value))
    if (combinedCheck.ok) {
      recordAccepted(targetPath, keys, combinedCheck.validated, combinedCheck.merged)
      continue
    }

    // If a parent setting arrived with one or more split-part keys, isolate which key failed so
    // valid siblings still apply cleanly.
    if (keys.length > 1) {
      let baseSettings = current
      const acceptedKeys: string[] = []
      let latestValidated: SettingsPatch | null = null
      const ordered = [...keys].toSorted(
        (a, b) => Number(splitSetting(a) !== undefined) - Number(splitSetting(b) !== undefined),
      )
      for (const key of ordered) {
        const singleNext = applyPortableSettings(
          baseSettings as unknown as Record<string, unknown>,
          { [key]: portable[key] },
        )
        const single = readNextValue(singleNext, targetPath)
        if (!single.found) continue
        const singleCheck = validateCandidate(
          baseSettings,
          buildSinglePathCandidate(targetPath, single.value),
        )
        if (singleCheck.ok) {
          baseSettings = singleCheck.merged
          latestValidated = singleCheck.validated
          acceptedKeys.push(key)
        } else {
          recordFailed([key], singleCheck.reason)
        }
      }
      if (latestValidated && acceptedKeys.length > 0) {
        recordAccepted(targetPath, acceptedKeys, latestValidated, baseSettings)
      }
      continue
    }

    recordFailed(keys, combinedCheck.reason)
  }

  return { patch, normalizedValues, outcomes, sourceKeysByPath }
}

/** Previews which incoming portable settings are valid and what normalized values they will write. */
export function previewPortableSettingsApply(
  current: SettingsFile,
  incoming: Record<string, unknown>,
): Record<string, unknown> {
  const effective = withoutLocalChoices(current as unknown as Record<string, unknown>, incoming)
  return preparePortableSettingsPatch(current, effective).normalizedValues
}

/** Merges fallback settings patch entries into target at field granularity without overwriting existing keys. */
export function mergeMissingSettingsPatch(
  target: Record<string, unknown>,
  fallback: Record<string, unknown>,
): void {
  for (const [k, v] of Object.entries(fallback)) {
    if (!Object.hasOwn(target, k)) {
      target[k] = isRecord(v) ? { ...v } : v
      continue
    }
    const existing = target[k]
    if (!TOP_LEVEL_PORTABLE_SETTINGS_KEY_SET.has(k) && isRecord(existing) && isRecord(v)) {
      const mergedSection: Record<string, unknown> = { ...existing }
      for (const [subKey, subVal] of Object.entries(v)) {
        if (!Object.hasOwn(mergedSection, subKey)) {
          mergedSection[subKey] = subVal
        }
      }
      target[k] = mergedSection
    }
  }
}

/** Normalizes and validates fallback `client-prefs` fields and merges missing entries into `target`. */
export function mergeValidatedClientPrefsPatch(
  current: SettingsFile,
  target: Record<string, unknown>,
  fields: Record<string, unknown>,
  restoring: boolean,
  log?: SyncSettingsLogger,
): void {
  const effective = restoring
    ? fields
    : withoutLocalChoices(current as unknown as Record<string, unknown>, fields)
  const prepared = preparePortableSettingsPatch(current, effective, log)
  mergeMissingSettingsPatch(target, prepared.patch)
}

export interface ExtraSettingsPatchCallbacks {
  onSettingFailed: (key: string, reason: string) => void
  onMcpFailed?: (reason: string) => void
  onMarketplacePartFailed?: (
    part: 'mcp' | 'skills' | 'disabledBuiltinSkills',
    reason: string,
  ) => void
  onRemoteFailed?: (reason: string) => void
}

/**
 * Validates auxiliary domain sections (`mcp`, `marketplace`, `remote`) independently and applies
 * the combined `SettingsPatch` to `SettingsStore` with per-field isolation fallback so one bad
 * setting or section never throws and aborts the rest of `applyRemoteChanges`.
 */
export function applyIsolatedSettingsPatch(
  store: SettingsStore,
  patch: Record<string, unknown>,
  sourceKeysByPath: ReadonlyMap<string, string[]>,
  callbacks: ExtraSettingsPatchCallbacks,
  log?: SyncSettingsLogger,
): void {
  const safePatch: Record<string, unknown> = {}
  const current = store.get()

  for (const [section, value] of Object.entries(patch)) {
    if (section === 'mcp') {
      const checked = validateCandidate(current, { mcp: value })
      if (checked.ok) safePatch.mcp = checked.validated.mcp
      else {
        log?.warn(`Skipped invalid synced mcp settings: ${checked.reason}`)
        callbacks.onMcpFailed?.(checked.reason)
      }
      continue
    }
    if (section === 'remote') {
      const checked = validateCandidate(current, { remote: value })
      if (checked.ok) safePatch.remote = checked.validated.remote
      else {
        log?.warn(`Skipped invalid synced remote settings: ${checked.reason}`)
        callbacks.onRemoteFailed?.(checked.reason)
      }
      continue
    }
    if (section === 'marketplace' && isRecord(value)) {
      const validMarket: Record<string, unknown> = {}
      for (const part of ['mcp', 'skills', 'disabledBuiltinSkills'] as const) {
        if (!Object.hasOwn(value, part)) continue
        const checked = validateCandidate(current, { marketplace: { [part]: value[part] } })
        if (checked.ok && checked.validated.marketplace) {
          validMarket[part] = (checked.validated.marketplace as Record<string, unknown>)[part]
        } else if (!checked.ok) {
          log?.warn(`Skipped invalid synced marketplace.${part}: ${checked.reason}`)
          callbacks.onMarketplacePartFailed?.(part, checked.reason)
        }
      }
      if (Object.keys(validMarket).length > 0) safePatch.marketplace = validMarket
      continue
    }
    safePatch[section] = value
  }

  if (Object.keys(safePatch).length === 0) return

  try {
    store.update(safePatch)
    return
  } catch (error) {
    log?.warn(`Batched synced settings update failed; retrying per field: ${errorMessage(error)}`)
  }

  // Fallback: isolate the failing section/field so valid settings still apply.
  for (const [section, value] of Object.entries(safePatch)) {
    if (section === 'mcp') {
      try {
        store.update({ mcp: value })
      } catch (error) {
        const reason = errorMessage(error)
        log?.warn(`Skipped synced mcp settings: ${reason}`)
        callbacks.onMcpFailed?.(reason)
      }
      continue
    }
    if (section === 'remote') {
      try {
        store.update({ remote: value })
      } catch (error) {
        const reason = errorMessage(error)
        log?.warn(`Skipped synced remote settings: ${reason}`)
        callbacks.onRemoteFailed?.(reason)
      }
      continue
    }
    if (section === 'marketplace' && isRecord(value)) {
      for (const part of ['mcp', 'skills', 'disabledBuiltinSkills'] as const) {
        if (!Object.hasOwn(value, part)) continue
        try {
          store.update({ marketplace: { [part]: value[part] } })
        } catch (error) {
          const reason = errorMessage(error)
          log?.warn(`Skipped synced marketplace.${part}: ${reason}`)
          callbacks.onMarketplacePartFailed?.(part, reason)
        }
      }
      continue
    }
    if (TOP_LEVEL_PORTABLE_SETTINGS_KEY_SET.has(section) || !isRecord(value)) {
      try {
        store.update({ [section]: value })
      } catch (error) {
        const reason = errorMessage(error)
        log?.warn(`Skipped synced setting "${section}": ${reason}`)
        for (const key of sourceKeysByPath.get(section) ?? [section]) {
          callbacks.onSettingFailed(key, reason)
        }
      }
      continue
    }
    for (const [field, fieldValue] of Object.entries(value)) {
      try {
        store.update({ [section]: { [field]: fieldValue } })
      } catch (error) {
        const reason = errorMessage(error)
        const targetPath = `${section}.${field}`
        log?.warn(`Skipped synced setting "${targetPath}": ${reason}`)
        for (const key of sourceKeysByPath.get(targetPath) ?? [targetPath]) {
          callbacks.onSettingFailed(key, reason)
        }
      }
    }
  }
}
