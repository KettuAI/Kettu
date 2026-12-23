// Renderer Zustand store for external workbench migration (#3451):
// caches millisecond-level directory detection, migrator cache status, live scan progress,
// wizard modal state, and first-run onboarding strip dismissal.

import { create } from 'zustand'
import type {
  DetectedSource,
  MigrationCacheStatus,
  MigrationProgressEvent,
  MigrationSourceId,
} from '@shared/migration-contract'
import { errorCode, errorMessage, hostAt } from '@renderer/lib/host'
import { readJson, writeJson } from '@renderer/lib/storage'

const ONBOARDING_DISMISSED_KEY = 'kettu:migration-onboarding-dismissed'

export type MigrationWizardRequest =
  | { kind: 'source'; source: MigrationSourceId; sourceDir?: string }
  | { kind: 'offline'; targetPath: string }

export interface MigrationWizardState {
  open: boolean
  hostId: string | null
  request: MigrationWizardRequest
}

export interface HostMigrationState {
  loaded: boolean
  loading: boolean
  sources: DetectedSource[]
  cache: MigrationCacheStatus | null
  /** Whether the host's version can migrate from another tool; null until it answered. */
  canMigrate: boolean | null
  error: string | null
}

const EMPTY_HOST_STATE: HostMigrationState = {
  loaded: false,
  loading: false,
  sources: [],
  cache: null,
  canMigrate: null,
  error: null,
}

/** `failed` is a check that did not get through and may the next time; `unavailable` is a no. */
export type MigrationAvailability = 'checking' | 'available' | 'unavailable' | 'failed'

export function migrationAvailability(
  state: HostMigrationState | undefined,
): MigrationAvailability {
  if (state?.canMigrate === true) return 'available'
  if (state?.canMigrate === false) return 'unavailable'
  return state?.error ? 'failed' : 'checking'
}

export function migrationHostKey(hostId: string | null): string {
  return hostId ?? 'local'
}

export function migrationProgressKey(hostId: string | null, scanId: string): string {
  return `${migrationHostKey(hostId)}:${scanId}`
}

function readInitialOnboardingDismissed(): boolean {
  return readJson<boolean>(ONBOARDING_DISMISSED_KEY, false) === true
}

interface MigrationStoreState {
  byHost: Record<string, HostMigrationState>
  progressByKey: Record<string, MigrationProgressEvent>
  wizard: MigrationWizardState | null
  onboardingDismissed: boolean
}

export const useMigrationStore = create<MigrationStoreState>(() => ({
  byHost: {},
  progressByKey: {},
  wizard: null,
  onboardingDismissed: readInitialOnboardingDismissed(),
}))

const inFlightDetect = new Map<string, Promise<void>>()

/**
 * Runs the millisecond-level external workbench directory existence check & cache status read.
 * Only a host that can migrate is not asked again, since another may be updated in the meantime.
 */
export async function detectMigration(hostId: string | null, force = false): Promise<void> {
  const key = migrationHostKey(hostId)
  const existing = useMigrationStore.getState().byHost[key]
  if (!force && existing?.canMigrate && !existing.error) return
  const active = inFlightDetect.get(key)
  if (active) return active

  useMigrationStore.setState((s) => ({
    byHost: {
      ...s.byHost,
      [key]: {
        ...(s.byHost[key] ?? EMPTY_HOST_STATE),
        loading: true,
        error: null,
      },
    },
  }))

  const task = (async () => {
    try {
      const result = await hostAt(hostId, 'migration.detect', undefined)
      useMigrationStore.setState((s) => ({
        byHost: {
          ...s.byHost,
          [key]: {
            loaded: true,
            loading: false,
            sources: result.sources,
            cache: result.cache,
            canMigrate: result.canMigrate === true,
            error: null,
          },
        },
      }))
    } catch (error) {
      useMigrationStore.setState((s) => ({
        byHost: {
          ...s.byHost,
          [key]: {
            ...(s.byHost[key] ?? EMPTY_HOST_STATE),
            loaded: true,
            loading: false,
            // A host from before migration will not learn it by asking again.
            ...(errorCode(error) === 'unknown_method' ? { canMigrate: false } : {}),
            error: errorMessage(error),
          },
        },
      }))
    } finally {
      inFlightDetect.delete(key)
    }
  })()

  inFlightDetect.set(key, task)
  return task
}

/** Clears the on-demand cached `kettu-migrate.mjs` script on the target host. */
export async function clearMigrationCache(hostId: string | null): Promise<boolean> {
  const key = migrationHostKey(hostId)
  const result = await hostAt(hostId, 'migration.clearCache', undefined)
  const cache = await hostAt(hostId, 'migration.cacheStatus', undefined).catch(() => ({
    cached: false,
    version: null,
    sizeBytes: 0,
    sha256: null,
    verified: false,
    updatedAt: null,
  }))
  useMigrationStore.setState((s) => ({
    byHost: {
      ...s.byHost,
      [key]: {
        ...(s.byHost[key] ?? EMPTY_HOST_STATE),
        cache,
      },
    },
  }))
  return result.cleared
}

/**
 * Records a live `migration.progress` host event for the active wizard scan. An `error` event names
 * no step, so the last stage before it stays, and the wizard marks that step as failed.
 */
export function receiveMigrationProgress(
  hostId: string | null,
  progress: MigrationProgressEvent,
): void {
  if (progress.stage === 'error') return
  const key = migrationProgressKey(hostId, progress.scanId)
  useMigrationStore.setState((s) => ({
    progressByKey: {
      ...s.progressByKey,
      [key]: progress,
    },
  }))
}

export function clearMigrationProgress(hostId: string | null, scanId: string): void {
  const key = migrationProgressKey(hostId, scanId)
  useMigrationStore.setState((s) => {
    if (!(key in s.progressByKey)) return s
    const next = { ...s.progressByKey }
    delete next[key]
    return { progressByKey: next }
  })
}

export function openMigrationWizard(hostId: string | null, request: MigrationWizardRequest): void {
  useMigrationStore.setState({
    wizard: { open: true, hostId, request },
  })
}

export function closeMigrationWizard(): void {
  useMigrationStore.setState({ wizard: null })
}

export function dismissOnboardingMigrationStrip(): void {
  writeJson(ONBOARDING_DISMISSED_KEY, true)
  useMigrationStore.setState({ onboardingDismissed: true })
}
