// Unified settings-persistence guards and status warnings for the daemon CLI and control socket.

import { inspectSettingsFile, type SettingsStore } from '../main/settings'
import { SettingsError } from '../main/settings-schema'
import { ControlError } from './control'

/** Throws `ControlError('unavailable', ...)` when settings.json cannot be saved. */
export function requireWritableDaemonSettings(
  settings: Pick<SettingsStore, 'cannotSaveReason'>,
): void {
  const blocked = settings.cannotSaveReason
  if (blocked) throw new ControlError('unavailable', blocked)
}

/** Flushes `settings.json` to disk, converting write failures into `ControlError('unavailable')`. */
export async function flushDaemonSettings(settings: Pick<SettingsStore, 'flush'>): Promise<void> {
  try {
    await settings.flush()
  } catch (error) {
    throw new ControlError(
      'unavailable',
      `Could not save settings.json: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
}

/**
 * Ensures `settings.json` is writable and reloads any external edits on disk (refusing corrupt or
 * newer-version files with `ControlError('unavailable', ...)`).
 */
export async function syncWritableDaemonSettings(
  settings: Pick<SettingsStore, 'cannotSaveReason'> & Partial<Pick<SettingsStore, 'syncFromDisk'>>,
): Promise<void> {
  requireWritableDaemonSettings(settings)
  if (!settings.syncFromDisk) return
  try {
    await settings.syncFromDisk({ strict: true })
  } catch (error) {
    throw new ControlError(
      'unavailable',
      `Could not save settings.json: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
  requireWritableDaemonSettings(settings)
}

/**
 * Checks that `settings.json` is writable, reloads any external edits on disk (refusing corrupt or
 * newer-version files before mutating memory), applies `mutate`, maps validation errors to
 * `ControlError('invalid_params')`, and flushes to disk before reporting success.
 */
export async function saveDaemonSettings<T>(
  settings: Pick<SettingsStore, 'cannotSaveReason' | 'flush'> &
    Partial<Pick<SettingsStore, 'syncFromDisk'>>,
  mutate: () => T,
): Promise<T> {
  await syncWritableDaemonSettings(settings)
  let result: T
  try {
    result = mutate()
  } catch (error) {
    if (error instanceof SettingsError) throw new ControlError('invalid_params', error.message)
    throw error
  }
  await flushDaemonSettings(settings)
  return result
}

/** Optional `settingsWarning` field for `kettu status` when the running daemon cannot save settings. */
export function daemonSettingsStatusField(
  settings: Pick<SettingsStore, 'unread' | 'readOnly' | 'cannotSaveReason'> | null | undefined,
): { settingsWarning: string } | undefined {
  if (!settings) return undefined
  if (settings.unread) {
    return {
      settingsWarning: 'unreadable (running with default settings; changes cannot be saved)',
    }
  }
  if (settings.readOnly) {
    return {
      settingsWarning: 'newer version of Kettu (read-only; changes cannot be saved)',
    }
  }
  if (settings.cannotSaveReason) {
    return {
      settingsWarning: 'cannot be saved (running with fallback settings; changes cannot be saved)',
    }
  }
  return undefined
}

/**
 * Inspects `settings.json` for a stopped daemon `kettu status` without modifying, removing, or
 * quarantining the file and without leaking file paths or raw contents.
 */
export async function stoppedSettingsWarning(dataPath: string): Promise<string | null> {
  const inspected = await inspectSettingsFile(dataPath)
  switch (inspected.kind) {
    case 'ok':
    case 'missing':
      return null
    case 'failed':
      return 'unreadable (changes cannot be saved)'
    case 'corrupt':
      return 'corrupt JSON (cannot be read; changes cannot be saved)'
    case 'invalid':
      return 'invalid settings.json (changes cannot be saved)'
    case 'newer-version':
      return 'newer version of Kettu (read-only; changes cannot be saved)'
  }
}
