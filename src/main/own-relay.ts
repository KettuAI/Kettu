// Managing self-hosted relays on a host: every relay and its access key are checked before
// saving, and each entry's key is kept in isolated per-ID secure storage (never in settings.json).
// Deleting an entry immediately purges its key from both memory and storage.

import {
  isAccessKey,
  isRelayPin,
  parseRelayLink,
  type AddOwnRelayInput,
  type OwnRelayCheck,
  type OwnRelayCheckOptions,
  type OwnRelayInput,
  type UpdateOwnRelayInput,
} from '@shared/remote/own-relay'
import {
  isOwnRelayId,
  isRelayRoutingMode,
  MAX_ENABLED_OWN_RELAYS,
  MAX_SAVED_OWN_RELAYS,
  type RelayRoutingMode,
} from '@shared/remote/relay'
import type { OwnRelayConfig, OwnRelaySettings } from '@shared/settings'
import { normalizeOwnRelayName } from './settings-schema'

/** The input as a renderer or a device sent it, or null when it is not one. */
export function parseOwnRelayInput(value: unknown): OwnRelayInput | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null
  const { url, key, pin } = value as Record<string, unknown>
  if (typeof url !== 'string' || url.length > 2048) return null
  if (key !== null && (typeof key !== 'string' || key.length > 512)) return null
  if (pin !== null && pin !== undefined && (typeof pin !== 'string' || pin.length > 256))
    return null
  return { url, key: key as string | null, pin: (pin as string | null | undefined) ?? null }
}

/** Validates an `addOwnRelay` RPC/IPC payload, or returns null when malformed. */
export function parseAddOwnRelayInput(value: unknown): AddOwnRelayInput | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null
  const base = parseOwnRelayInput(value)
  if (!base) return null
  const { name } = value as Record<string, unknown>
  if (name !== undefined && name !== null && (typeof name !== 'string' || name.length > 256)) {
    return null
  }
  return { ...base, ...(name !== undefined ? { name: name as string | null } : {}) }
}

/** Validates an `updateOwnRelay` RPC/IPC payload, or returns null when malformed. */
export function parseUpdateOwnRelayInput(value: unknown): UpdateOwnRelayInput | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null
  const { id, name, url, key, pin, enabled } = value as Record<string, unknown>
  if (!isOwnRelayId(id)) return null
  if (name !== undefined && name !== null && (typeof name !== 'string' || name.length > 256)) {
    return null
  }
  if (url !== undefined && (typeof url !== 'string' || url.length > 2048)) return null
  if (key !== undefined && key !== null && (typeof key !== 'string' || key.length > 512)) {
    return null
  }
  if (pin !== undefined && pin !== null && (typeof pin !== 'string' || pin.length > 256)) {
    return null
  }
  if (enabled !== undefined && typeof enabled !== 'boolean') return null
  return {
    id,
    ...(name !== undefined ? { name: name as string | null } : {}),
    ...(url !== undefined ? { url: url as string } : {}),
    ...(key !== undefined ? { key: key as string | null } : {}),
    ...(pin !== undefined ? { pin: pin as string | null } : {}),
    ...(enabled !== undefined ? { enabled } : {}),
  }
}

/** Validates a `reorderRelays` order array, or returns null when malformed. */
export function parseRelayOrderInput(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.length > MAX_SAVED_OWN_RELAYS + 4) return null
  if (
    !value.every((entry) => typeof entry === 'string' && entry.length > 0 && entry.length <= 64)
  ) {
    return null
  }
  return [...value]
}

/** Validates a `setRelayMode` value, or returns null when malformed. */
export function parseRelayModeInput(value: unknown): RelayRoutingMode | null {
  return isRelayRoutingMode(value) ? value : null
}

export interface OwnRelayDeps {
  /** The access key kept now, null for none. */
  key(): string | null
  /** Keeps the key that passed, in place of the one before. */
  saveKey(key: string): Promise<void>
  /** The relay kept in the settings now, null for none. */
  current(): OwnRelaySettings | null
  /** Makes the relay the one in use, in the settings. */
  apply(own: OwnRelaySettings): void
  /** Tells the remote host, as when only the key changed and the settings did not. */
  changed(): void
  /** Checks the relay from this computer. */
  check(options: Omit<OwnRelayCheckOptions, 'fetchInfo' | 'openSocket'>): Promise<OwnRelayCheck>
  /** Optional cancellation signal; when aborted, cancels the check and skips settings/key writes. */
  signal?: AbortSignal
}

/**
 * Checks the relay and the key and switches to it once both pass; a failure changes nothing. A
 * null key keeps the one kept, for a new address of the same relay.
 */
export async function useOwnRelay(
  input: OwnRelayInput,
  deps: OwnRelayDeps,
): Promise<OwnRelayCheck> {
  if (deps.signal?.aborted) return { ok: false, problem: 'unreachable' }
  const link = parseRelayLink(input.url)
  if (!link || link.key !== null) return { ok: false, problem: 'address' }
  const pin = input.pin === null || input.pin === '' ? null : input.pin
  if (pin !== null && !isRelayPin(pin)) return { ok: false, problem: 'certificate' }
  const key = input.key ?? deps.key()
  if (!isAccessKey(key)) return { ok: false, problem: 'key' }
  const result = await deps.check({
    url: link.url,
    key,
    pin,
    ...(deps.signal ? { signal: deps.signal } : {}),
  })
  if (!result.ok || deps.signal?.aborted)
    return { ok: false, problem: result.ok ? 'unreachable' : result.problem }
  const keyChanged = key !== deps.key()
  if (keyChanged) await deps.saveKey(key)
  if (deps.signal?.aborted) return { ok: false, problem: 'unreachable' }
  const before = deps.current()
  deps.apply({ url: link.url, pin })
  // The settings stay the same when only the key changed, so the host hears it here.
  if (keyChanged && before?.url === link.url && before.pin === pin) deps.changed()
  return result
}

export interface MultiOwnRelayDeps {
  /** Current saved self-hosted relay list from settings. */
  list(): readonly OwnRelayConfig[]
  /** Reads the stored access key for a specific relay entry ID (never another entry's key). */
  keyOf(id: string): string | null
  /** Persists the access key for `id` in isolated secure storage. */
  saveKeyFor(id: string, key: string): Promise<void>
  /** Immediately purges the access key for `id` from memory and secure storage. */
  deleteKeyFor(id: string): Promise<void>
  /** Persists a new validated relay entry in settings and returns its assigned config. */
  add(entry: {
    name: string | null
    url: string
    pin: string | null
    enabled: boolean
  }): OwnRelayConfig
  /** Updates an existing relay entry in settings and returns the updated config. */
  update(patch: {
    id: string
    name?: string | null
    url?: string
    pin?: string | null
    enabled?: boolean
  }): OwnRelayConfig
  /** Removes a relay entry from settings; returns the removed entry or null. */
  remove(id: string): OwnRelayConfig | null
  /** Flushes pending settings writes to disk before reporting completion. */
  flush?(): Promise<void>
  /** Notifies remote host / agent host / sync after key-only mutations. */
  changed(): void
  /** Probes connectivity and verifies the access key against the target relay. */
  check(options: Omit<OwnRelayCheckOptions, 'fetchInfo' | 'openSocket'>): Promise<OwnRelayCheck>
  /** Optional cancellation signal; when aborted, cancels the probe and skips settings/key writes. */
  signal?: AbortSignal
}

/**
 * Validates and adds a new self-hosted relay entry (enforcing URL uniqueness, saved/enabled caps,
 * and live relay + access key verification), storing its key under the newly assigned entry ID.
 */
export async function addOwnRelay(
  input: AddOwnRelayInput,
  deps: MultiOwnRelayDeps,
): Promise<OwnRelayCheck> {
  if (deps.signal?.aborted) return { ok: false, problem: 'unreachable' }
  const link = parseRelayLink(input.url)
  if (!link) return { ok: false, problem: 'address' }
  const effectiveKey = input.key ?? link.key
  const rawPin = input.pin === null || input.pin === '' ? link.pin : input.pin
  const pin = rawPin === null || rawPin === '' ? null : rawPin
  if (pin !== null && !isRelayPin(pin)) return { ok: false, problem: 'certificate' }
  const name = normalizeOwnRelayName(input.name)
  if (name === 'invalid') return { ok: false, problem: 'invalid_name' }
  if (!isAccessKey(effectiveKey)) return { ok: false, problem: 'key' }

  const existing = deps.list()
  if (existing.some((entry) => entry.url === link.url)) {
    return { ok: false, problem: 'duplicate' }
  }
  if (existing.length >= MAX_SAVED_OWN_RELAYS) {
    return { ok: false, problem: 'limit_reached' }
  }
  const enabledCount = existing.filter((entry) => entry.enabled).length
  const shouldEnable = enabledCount < MAX_ENABLED_OWN_RELAYS

  const checked = await deps.check({
    url: link.url,
    key: effectiveKey,
    pin,
    ...(deps.signal ? { signal: deps.signal } : {}),
  })
  if (!checked.ok || deps.signal?.aborted) {
    return { ok: false, problem: checked.ok ? 'unreachable' : checked.problem }
  }

  // Re-check uniqueness & caps after the async network probe to prevent race duplicates.
  const latest = deps.list()
  if (latest.some((entry) => entry.url === link.url)) {
    return { ok: false, problem: 'duplicate' }
  }
  if (latest.length >= MAX_SAVED_OWN_RELAYS) {
    return { ok: false, problem: 'limit_reached' }
  }
  const latestEnabledCount = latest.filter((entry) => entry.enabled).length
  const added = deps.add({
    name,
    url: link.url,
    pin,
    enabled: shouldEnable && latestEnabledCount < MAX_ENABLED_OWN_RELAYS,
  })
  try {
    await deps.saveKeyFor(added.id, effectiveKey)
  } catch (error) {
    deps.remove(added.id)
    throw error
  }
  deps.changed()
  return { ...checked, id: added.id }
}

/**
 * Updates an existing self-hosted relay entry by ID. Re-verifies against the relay whenever
 * URL, pin, or key changes (or when enabling an entry whose key is provided/changed).
 * Re-checks existence, URL uniqueness, and enabled caps after async steps and rolls back
 * any saved access key if the settings update fails.
 */
export async function updateOwnRelay(
  input: UpdateOwnRelayInput,
  deps: MultiOwnRelayDeps,
): Promise<OwnRelayCheck> {
  if (deps.signal?.aborted) return { ok: false, problem: 'unreachable' }
  const existing = deps.list().find((entry) => entry.id === input.id)
  if (!existing) return { ok: false, problem: 'not_found' }

  let nextName = existing.name
  if (input.name !== undefined) {
    const normalized = normalizeOwnRelayName(input.name)
    if (normalized === 'invalid') return { ok: false, problem: 'invalid_name' }
    nextName = normalized
  }

  let nextUrl = existing.url
  let linkKey: string | null = null
  let linkPin: string | null = null
  if (input.url !== undefined) {
    const link = parseRelayLink(input.url)
    if (!link) return { ok: false, problem: 'address' }
    nextUrl = link.url
    linkKey = link.key
    linkPin = link.pin
  }

  if (deps.list().some((other) => other.id !== existing.id && other.url === nextUrl)) {
    return { ok: false, problem: 'duplicate' }
  }

  let nextPin = existing.pin
  if (input.pin !== undefined) {
    nextPin = input.pin === null || input.pin === '' ? null : input.pin
  } else if (linkPin !== null) {
    nextPin = linkPin
  }
  if (nextPin !== null && !isRelayPin(nextPin)) return { ok: false, problem: 'certificate' }

  const nextEnabled = input.enabled ?? existing.enabled
  if (nextEnabled && !existing.enabled) {
    const enabledCount = deps.list().filter((entry) => entry.enabled).length
    if (enabledCount >= MAX_ENABLED_OWN_RELAYS) {
      return { ok: false, problem: 'limit_reached' }
    }
  }

  const storedKey = deps.keyOf(existing.id)
  const providedKey = input.key !== undefined && input.key !== null ? input.key : linkKey
  const effectiveKey = providedKey ?? storedKey
  const connectionChanged =
    nextUrl !== existing.url || nextPin !== existing.pin || providedKey !== null

  let checked: Extract<OwnRelayCheck, { ok: true }> = {
    ok: true,
    id: existing.id,
    url: nextUrl,
    pin: nextPin,
    version: null,
  }
  if (connectionChanged) {
    if (!isAccessKey(effectiveKey)) return { ok: false, problem: 'key' }
    const probe = await deps.check({
      url: nextUrl,
      key: effectiveKey,
      pin: nextPin,
      ...(deps.signal ? { signal: deps.signal } : {}),
    })
    if (!probe.ok || deps.signal?.aborted) {
      return { ok: false, problem: probe.ok ? 'unreachable' : probe.problem }
    }
    checked = { ...probe, id: existing.id }
  } else if (nextEnabled && !existing.enabled && !isAccessKey(effectiveKey)) {
    return { ok: false, problem: 'key' }
  }
  if (deps.signal?.aborted) return { ok: false, problem: 'unreachable' }

  // Re-check existence, URL uniqueness, and enabled cap against live settings after async steps
  // so concurrent deletes or conflicting edits cannot write orphaned or mismatched access keys.
  const recheck = ():
    | { ok: true; latest: OwnRelayConfig; resolvedName: string | null; resolvedEnabled: boolean }
    | { ok: false; problem: 'not_found' | 'duplicate' | 'limit_reached' } => {
    const latestList = deps.list()
    const latest = latestList.find((entry) => entry.id === input.id)
    if (!latest) return { ok: false, problem: 'not_found' }
    if (latestList.some((other) => other.id !== latest.id && other.url === nextUrl)) {
      return { ok: false, problem: 'duplicate' }
    }
    const resolvedName = input.name !== undefined ? nextName : latest.name
    const resolvedEnabled = input.enabled ?? latest.enabled
    if (resolvedEnabled && !latest.enabled) {
      const enabledCount = latestList.filter((entry) => entry.enabled).length
      if (enabledCount >= MAX_ENABLED_OWN_RELAYS) {
        return { ok: false, problem: 'limit_reached' }
      }
    }
    return { ok: true, latest, resolvedName, resolvedEnabled }
  }

  const afterProbe = recheck()
  if (!afterProbe.ok) return afterProbe

  const latestStoredKey = deps.keyOf(afterProbe.latest.id)
  if (connectionChanged && providedKey === null && latestStoredKey !== effectiveKey) {
    return { ok: false, problem: 'key' }
  }

  const nextKey = providedKey !== null && providedKey !== latestStoredKey ? providedKey : null
  const rollbackKey = async (): Promise<void> => {
    if (nextKey === null) return
    const stillExists = deps.list().some((entry) => entry.id === afterProbe.latest.id)
    if (!stillExists || latestStoredKey === null) {
      await deps.deleteKeyFor(afterProbe.latest.id)
    } else {
      await deps.saveKeyFor(afterProbe.latest.id, latestStoredKey)
    }
  }

  let target = afterProbe
  if (nextKey !== null) {
    await deps.saveKeyFor(afterProbe.latest.id, nextKey)
    if (deps.signal?.aborted) return { ok: false, problem: 'unreachable' }
    const afterSave = recheck()
    if (!afterSave.ok) {
      await rollbackKey()
      return afterSave
    }
    target = afterSave
  }

  let updated: OwnRelayConfig
  try {
    updated = deps.update({
      id: target.latest.id,
      name: target.resolvedName,
      url: nextUrl,
      pin: nextPin,
      enabled: target.resolvedEnabled,
    })
  } catch (error) {
    try {
      await rollbackKey()
    } catch {
      // Best-effort restore so the intact relay keeps its previous key; surface the primary error.
    }
    throw error
  }
  deps.changed()
  return { ...checked, id: updated.id, url: updated.url, pin: updated.pin }
}

/**
 * Removes a saved self-hosted relay entry and immediately purges its access key from memory & disk.
 * Purges the key before mutating settings so a key-store failure leaves the relay configuration
 * intact and retryable, with no orphaned credential left on disk.
 */
export async function removeOwnRelay(id: string, deps: MultiOwnRelayDeps): Promise<boolean> {
  const previousKey = deps.keyOf(id)
  await deps.deleteKeyFor(id)
  let removed: OwnRelayConfig | null
  try {
    removed = deps.remove(id)
  } catch (error) {
    if (previousKey !== null) {
      try {
        await deps.saveKeyFor(id, previousKey)
      } catch {
        // Best-effort restore so the intact relay keeps its key; surface the primary error.
      }
    }
    throw error
  }
  if (removed) {
    await deps.flush?.()
    deps.changed()
  }
  return removed !== null
}
