// Factory Droid local `.factory/settings.json` state inspection, no-plan `customModels` options
// import, and sign-in reconciliation for `AgentManager` and `UsageLimits`.

import type { AgentAccount } from '@shared/agent-host'
import type { AgentId, ConfigOption } from '@shared/thread'
import {
  buildDroidCustomModelsOptions,
  droidSettingsState,
  readDroidSettings,
  type DroidConfigLocateOptions,
} from '../acp/droid-config'
import type { Env } from '../find-command'
import type { AgentManagerDeps, AgentRuntime, AgentSessionHooks } from './deps'
import { liveSessionCount } from './hidden-activity'
import type { Slot } from './slot'

const CUSTOM_MODELS_ACCOUNT_LABEL = 'Custom models'

export interface DroidConfigCheck {
  fingerprint: string
  mtimeMs: number
  exists: boolean
  hasCustomModels: boolean
  stale: boolean
}

export interface DroidConfigSyncHost {
  readonly deps: Pick<AgentManagerDeps, 'platform' | 'reportsDir' | 'envKeyIsSet'>
  hooks(): AgentSessionHooks
  openCodeEnv(slot: Slot): Env
  openCodeHome(env: Env): string
  chosenFolder(slot: Slot): string | null
  isOfficialDisabled(agentId: AgentId): boolean
  stopProcess(slot: Slot): Promise<void>
  setAccount(slot: Slot, account: AgentAccount): void
  signedIn(agentId: AgentId): void
  signedOut(slot: Slot, options?: { localOnly?: boolean }): void
  emit(slot: Slot): void
}

/** True when `slot` has an active Factory subscription plan or positive extra-usage balance. */
export function hasDroidPlan(slot: Slot): boolean {
  return slot.limits.size > 0 || slot.balances.length > 0
}

/** Resolves the locate context for `slot`'s `.factory/settings.json`. */
export function droidConfigOptions(
  host: Pick<DroidConfigSyncHost, 'deps' | 'openCodeEnv' | 'openCodeHome' | 'chosenFolder'>,
  slot: Slot,
): DroidConfigLocateOptions {
  const env = host.openCodeEnv(slot)
  return {
    env,
    home: host.openCodeHome(env),
    platform: host.deps.platform,
    chosen: host.chosenFolder(slot),
  }
}

/**
 * Inspects whether `slot`'s cached Droid options lag behind `.factory/settings.json` or whether
 * uncached no-plan `customModels` are ready to import without starting a subprocess.
 */
export async function inspectDroidConfig(
  host: DroidConfigSyncHost,
  slot: Slot,
): Promise<DroidConfigCheck> {
  const locate = droidConfigOptions(host, slot)
  const state = await droidSettingsState(locate)
  const read = state.exists ? await readDroidSettings(locate) : null
  const customCount = read?.settings.customModels.length ?? 0
  slot.droidCustomModelsCount = customCount
  const hasCustomModels = customCount > 0

  const known = host.hooks().optionsKnown(slot.id)
  if (!known) {
    return {
      fingerprint: state.fingerprint,
      mtimeMs: state.mtimeMs,
      exists: state.exists,
      hasCustomModels,
      stale: !hasDroidPlan(slot) && hasCustomModels,
    }
  }

  const meta = host.hooks().optionsMeta?.(slot.id) ?? null
  const last = slot.droidConfigFingerprint ?? meta?.configFingerprint ?? null
  if (last !== null && last.startsWith('droid:')) {
    const stale = state.fingerprint !== last
    if (!stale && slot.droidConfigFingerprint === null) {
      slot.droidConfigFingerprint = state.fingerprint
    }
    return {
      fingerprint: state.fingerprint,
      mtimeMs: state.mtimeMs,
      exists: state.exists,
      hasCustomModels,
      stale,
    }
  }

  const missingModel = meta?.hasModelOption === false
  const changedAt = Math.floor(state.mtimeMs)
  const modifiedAfterObserved =
    state.exists && meta !== null && meta.observedAt > 0 && changedAt > meta.observedAt
  if (missingModel || modifiedAfterObserved) {
    return {
      fingerprint: state.fingerprint,
      mtimeMs: state.mtimeMs,
      exists: state.exists,
      hasCustomModels,
      stale: true,
    }
  }

  slot.droidConfigFingerprint = state.fingerprint
  host.hooks().optionsFingerprintSeen?.(slot.id, state.fingerprint)
  return {
    fingerprint: state.fingerprint,
    mtimeMs: state.mtimeMs,
    exists: state.exists,
    hasCustomModels,
    stale: false,
  }
}

function markCustomModelsReady(host: DroidConfigSyncHost, slot: Slot): void {
  if (host.isOfficialDisabled(slot.id)) return
  slot.storedSignInMissing = false
  if (slot.limitsError !== null && !hasDroidPlan(slot)) {
    slot.limitsError = null
    slot.limitsErrorAction = null
  }
  if (!slot.account || slot.account.kind === 'none') {
    host.setAccount(slot, { kind: 'api_key', label: CUSTOM_MODELS_ACCOUNT_LABEL, email: null })
  } else if (slot.signIn === 'required') {
    host.signedIn(slot.id)
  }
}

/**
 * Reads `.factory/settings.json` and imports `customModels` into Kettu's cached options when no
 * Factory plan is active, seeding `modelFavorites` as initial pins and persisting the fingerprint.
 */
export async function importDroidCustomModels(
  host: DroidConfigSyncHost,
  slot: Slot,
  log: (message: string) => void,
): Promise<ConfigOption[] | null> {
  const read = await readDroidSettings(droidConfigOptions(host, slot))
  slot.droidCustomModelsCount = read.settings.customModels.length
  if (hasDroidPlan(slot) || read.settings.customModels.length === 0) {
    if (read.path && read.settings.customModels.length === 0) {
      log(`no customModels configured in ${read.path}`)
    }
    return null
  }

  const built = buildDroidCustomModelsOptions(read.settings)
  if (!built) return null

  const prevFp =
    slot.droidConfigFingerprint ?? host.hooks().optionsMeta?.(slot.id)?.configFingerprint ?? null
  const externalConfigChanged = prevFp !== null && prevFp !== read.fingerprint

  markCustomModelsReady(host, slot)
  host
    .hooks()
    .optionsSeen(slot.id, built.config, host.deps.reportsDir, built.modelLevels, undefined, {
      ...(externalConfigChanged ? { externalConfigChanged: true } : {}),
    })
  if (built.favoriteModels.length > 0) {
    host.hooks().seedPinnedModels?.(slot.id, built.favoriteModels)
  }
  slot.droidConfigFingerprint = read.fingerprint
  host.hooks().optionsFingerprintSeen?.(slot.id, read.fingerprint)
  return built.config
}

/**
 * Reconciles Factory Droid's local `.factory/settings.json` against `slot`'s sign-in and cached
 * options without launching a subprocess. Safe to call during startup detection, `agents.list`,
 * settings updates, and file-watcher callbacks.
 */
export async function syncDroidLocalConfig(
  host: DroidConfigSyncHost,
  slot: Slot,
  options?: { stopIdleOnChange?: boolean },
): Promise<{ hasCustomModels: boolean; changed: boolean }> {
  if (slot.def.id !== 'droid') return { hasCustomModels: false, changed: false }

  const read = await readDroidSettings(droidConfigOptions(host, slot))
  const prevFp =
    slot.droidConfigFingerprint ?? host.hooks().optionsMeta?.(slot.id)?.configFingerprint ?? null
  const prevCount = slot.droidCustomModelsCount
  const nextCount = read.settings.customModels.length
  slot.droidCustomModelsCount = nextCount
  const fpChanged = prevFp !== null && prevFp !== read.fingerprint
  const changed = fpChanged || prevCount !== nextCount

  if (hasDroidPlan(slot)) {
    if (slot.account?.kind === 'api_key' && slot.account.label === CUSTOM_MODELS_ACCOUNT_LABEL) {
      slot.account = null
      host.emit(slot)
    }
    return { hasCustomModels: nextCount > 0, changed }
  }

  if (nextCount > 0) {
    markCustomModelsReady(host, slot)
    const missingCachedModels =
      !host.hooks().optionsKnown(slot.id) ||
      host.hooks().optionsMeta?.(slot.id)?.hasModelOption === false
    if (missingCachedModels || fpChanged) {
      const built = buildDroidCustomModelsOptions(read.settings)
      if (built) {
        host
          .hooks()
          .optionsSeen(slot.id, built.config, host.deps.reportsDir, built.modelLevels, undefined, {
            ...(fpChanged ? { externalConfigChanged: true } : {}),
          })
        if (built.favoriteModels.length > 0) {
          host.hooks().seedPinnedModels?.(slot.id, built.favoriteModels)
        }
        slot.droidConfigFingerprint = read.fingerprint
        host.hooks().optionsFingerprintSeen?.(slot.id, read.fingerprint)
      }
    }
    if (options?.stopIdleOnChange && fpChanged && slot.runtime) {
      if (liveSessionCount(slot, host.hooks()) === 0) {
        await host.stopProcess(slot)
      }
    }
    return { hasCustomModels: true, changed }
  }

  if (slot.account?.kind === 'api_key' && slot.account.label === CUSTOM_MODELS_ACCOUNT_LABEL) {
    slot.droidConfigFingerprint = read.fingerprint
    if (slot.runtime && liveSessionCount(slot, host.hooks()) === 0) {
      await host.stopProcess(slot)
    }
    const hasFactoryKey = host.deps.envKeyIsSet?.(slot.id, 'FACTORY_API_KEY') === true
    if (!hasFactoryKey && slot.authenticatedRun === null) {
      host.signedOut(slot, { localOnly: true })
    } else {
      slot.account = null
      host.emit(slot)
    }
  }
  return { hasCustomModels: false, changed }
}

/** Probes live Droid options in a hidden session and records `.factory/settings.json` fingerprint. */
export async function probeDroidRuntimeOptions(
  host: DroidConfigSyncHost & {
    readInHiddenSession(
      slot: Slot,
      runtime: AgentRuntime,
      log: (message: string) => void,
      folder: string | undefined,
      options?: { externalConfigChanged?: boolean },
    ): Promise<ConfigOption[] | null>
  },
  slot: Slot,
  runtime: AgentRuntime,
  log: (message: string) => void,
  externalConfigChanged: boolean,
): Promise<ConfigOption[] | null> {
  const config = await host.readInHiddenSession(slot, runtime, log, undefined, {
    externalConfigChanged,
  })
  if (config && config.length > 0) {
    const state = await droidSettingsState(droidConfigOptions(host, slot))
    slot.droidConfigFingerprint = state.fingerprint
    host.hooks().optionsFingerprintSeen?.(slot.id, state.fingerprint)
  }
  return config
}
