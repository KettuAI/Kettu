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
import { getEnv, type Env } from '../find-command'
import type { AgentManagerDeps, AgentRuntime, AgentSessionHooks, AgentTimings } from './deps'
import { liveSessionCount } from './hidden-activity'
import type { Slot } from './slot'

const CUSTOM_MODELS_ACCOUNT_LABEL = 'Custom models'
const CUSTOM_FP_PREFIX = 'droid:custom:'
const LIVE_FP_PREFIX = 'droid:live:'

export type DroidPlanState = 'has-plan' | 'no-plan' | 'unknown'

export interface DroidConfigCheck {
  fingerprint: string
  mtimeMs: number
  exists: boolean
  hasCustomModels: boolean
  planState: DroidPlanState
  stale: boolean
}

export interface DroidConfigSyncHost {
  readonly deps: Pick<AgentManagerDeps, 'platform' | 'reportsDir' | 'envKeyIsSet'>
  readonly timings?: Pick<AgentTimings, 'optionsStaleMs'>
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
  computeRuntimeFingerprint?(
    slot: Slot,
  ): Promise<{ fingerprint: string | null; binaryMtimeMs: number }>
}

function isCustomModelsAccount(account: AgentAccount | null): boolean {
  return account?.kind === 'api_key' && account.label === CUSTOM_MODELS_ACCOUNT_LABEL
}

/** True when `FACTORY_API_KEY` is configured in Kettu's secret store or `slot`'s environment. */
export function hasDroidFactoryEnvKey(
  host: Pick<DroidConfigSyncHost, 'deps' | 'openCodeEnv'>,
  slot: Slot,
): boolean {
  if (host.deps.envKeyIsSet?.(slot.id, 'FACTORY_API_KEY') === true) return true
  const raw = getEnv(host.openCodeEnv(slot), 'FACTORY_API_KEY', host.deps.platform)
  return Boolean(raw && raw.trim() !== '')
}

/** True when `slot` has an active Factory subscription plan, balance, or authenticated account. */
export function hasDroidPlan(slot: Slot): boolean {
  if (slot.limits.size > 0 || slot.balances.length > 0) return true
  if (slot.account?.kind === 'account') return true
  if (
    slot.authenticatedRun !== null &&
    (!slot.launched || slot.authenticatedRun === slot.launched) &&
    !isCustomModelsAccount(slot.account) &&
    !slot.droidNoPlanConfirmed
  ) {
    return true
  }
  return false
}

/**
 * Classifies `slot`'s Factory plan access into `'has-plan'`, confirmed `'no-plan'`, or `'unknown'`.
 * An unprobed fresh slot or unqueried `FACTORY_API_KEY` stays `'unknown'` so existing plan options
 * and session selections are never overwritten before no-plan status is established.
 */
export function droidPlanState(
  host: Pick<DroidConfigSyncHost, 'deps' | 'openCodeEnv'>,
  slot: Slot,
): DroidPlanState {
  if (hasDroidPlan(slot)) return 'has-plan'
  const hasFactoryKey = hasDroidFactoryEnvKey(host, slot)
  if (hasFactoryKey && slot.limitsReadAt === 0 && !slot.droidNoPlanConfirmed) {
    return 'unknown'
  }
  if (
    slot.droidNoPlanConfirmed ||
    slot.signIn === 'required' ||
    isCustomModelsAccount(slot.account)
  ) {
    return 'no-plan'
  }
  if (slot.limitsReadAt > 0 && slot.limits.size === 0 && slot.balances.length === 0) {
    return 'no-plan'
  }
  return 'unknown'
}

/** Tri-state hook flag for ACP connections: `true` = plan, `false` = confirmed no-plan, `null` = unknown. */
export function droidPlanFlag(
  host: Pick<DroidConfigSyncHost, 'deps' | 'openCodeEnv'>,
  slot: Slot,
): boolean | null {
  const state = droidPlanState(host, slot)
  return state === 'has-plan' ? true : state === 'no-plan' ? false : null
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

export function formatDroidCustomFingerprint(settingsFp: string): string {
  return `${CUSTOM_FP_PREFIX}${settingsFp}`
}

export function formatDroidLiveFingerprint(settingsFp: string, runtimeFp: string | null): string {
  return `${LIVE_FP_PREFIX}${settingsFp}|${runtimeFp ?? ''}`
}

function isCustomOnlyFingerprint(fp: string | null): boolean {
  return fp !== null && fp.startsWith(CUSTOM_FP_PREFIX)
}

function clearCustomOnlyCatalog(host: DroidConfigSyncHost, slot: Slot): void {
  slot.droidConfigFingerprint = null
  host.hooks().clearCachedOptions?.(slot.id)
  host.hooks().optionsFingerprintSeen?.(slot.id, null)
}

/**
 * Inspects whether `slot`'s cached Droid options lag behind `.factory/settings.json`, plan state
 * transitions, CLI/adapter binary updates, or `optionsStaleMs` cache expiry.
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
  const planState = droidPlanState(host, slot)

  const known = host.hooks().optionsKnown(slot.id)
  const meta = host.hooks().optionsMeta?.(slot.id) ?? null
  const last = slot.droidConfigFingerprint ?? meta?.configFingerprint ?? null

  if (planState === 'no-plan' && hasCustomModels) {
    const expectedCustomFp = formatDroidCustomFingerprint(state.fingerprint)
    const stale = !known || meta?.hasModelOption === false || last !== expectedCustomFp
    if (!stale && slot.droidConfigFingerprint === null) {
      slot.droidConfigFingerprint = expectedCustomFp
    }
    return {
      fingerprint: expectedCustomFp,
      mtimeMs: state.mtimeMs,
      exists: state.exists,
      hasCustomModels,
      planState,
      stale,
    }
  }

  // Normal plan-backed or non-custom path: invalidate any leftover custom-only catalog immediately,
  // and preserve generic runtime/binary + `optionsStaleMs` expiry checks alongside settings changes.
  if (!known) {
    return {
      fingerprint: state.fingerprint,
      mtimeMs: state.mtimeMs,
      exists: state.exists,
      hasCustomModels,
      planState,
      stale: false,
    }
  }

  if (isCustomOnlyFingerprint(last)) {
    return {
      fingerprint: state.fingerprint,
      mtimeMs: state.mtimeMs,
      exists: state.exists,
      hasCustomModels,
      planState,
      stale: true,
    }
  }

  const runtimeInfo = host.computeRuntimeFingerprint
    ? await host.computeRuntimeFingerprint(slot)
    : { fingerprint: null, binaryMtimeMs: 0 }
  const expectedLiveFp = formatDroidLiveFingerprint(state.fingerprint, runtimeInfo.fingerprint)

  const now = Date.now()
  const staleMs = host.timings?.optionsStaleMs ?? 0
  const ageStale =
    staleMs > 0 && meta !== null && meta.observedAt > 0 && now - meta.observedAt >= staleMs
  const missingModel = meta?.hasModelOption === false

  if (last !== null && last.startsWith(LIVE_FP_PREFIX)) {
    const stale = last !== expectedLiveFp || ageStale || missingModel
    if (!stale && slot.droidConfigFingerprint === null) {
      slot.droidConfigFingerprint = expectedLiveFp
    }
    return {
      fingerprint: expectedLiveFp,
      mtimeMs: state.mtimeMs,
      exists: state.exists,
      hasCustomModels,
      planState,
      stale,
    }
  }

  if (last !== null && last.startsWith('runtime:')) {
    const runtimeChanged = runtimeInfo.fingerprint !== null && last !== runtimeInfo.fingerprint
    const settingsModified =
      state.exists &&
      meta !== null &&
      meta.observedAt > 0 &&
      Math.floor(state.mtimeMs) > meta.observedAt
    const stale = runtimeChanged || settingsModified || ageStale || missingModel
    if (!stale) {
      slot.droidConfigFingerprint = expectedLiveFp
      host.hooks().optionsFingerprintSeen?.(slot.id, expectedLiveFp)
    }
    return {
      fingerprint: expectedLiveFp,
      mtimeMs: state.mtimeMs,
      exists: state.exists,
      hasCustomModels,
      planState,
      stale,
    }
  }

  const changedAt = Math.floor(state.mtimeMs)
  const modifiedAfterObserved =
    state.exists && meta !== null && meta.observedAt > 0 && changedAt > meta.observedAt
  const binaryUpdated =
    runtimeInfo.binaryMtimeMs > 0 &&
    meta !== null &&
    meta.observedAt > 0 &&
    runtimeInfo.binaryMtimeMs > meta.observedAt

  if (missingModel || modifiedAfterObserved || binaryUpdated || ageStale) {
    return {
      fingerprint: expectedLiveFp,
      mtimeMs: state.mtimeMs,
      exists: state.exists,
      hasCustomModels,
      planState,
      stale: true,
    }
  }

  slot.droidConfigFingerprint = expectedLiveFp
  host.hooks().optionsFingerprintSeen?.(slot.id, expectedLiveFp)
  return {
    fingerprint: expectedLiveFp,
    mtimeMs: state.mtimeMs,
    exists: state.exists,
    hasCustomModels,
    planState,
    stale: false,
  }
}

function markCustomModelsReady(host: DroidConfigSyncHost, slot: Slot): void {
  if (host.isOfficialDisabled(slot.id)) return
  slot.storedSignInMissing = false
  slot.droidNoPlanConfirmed = true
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
 * Reads `.factory/settings.json` and imports `customModels` into Kettu's cached options when
 * confirmed no Factory plan is active, seeding `modelFavorites` as initial pins.
 */
export async function importDroidCustomModels(
  host: DroidConfigSyncHost,
  slot: Slot,
  log: (message: string) => void,
): Promise<ConfigOption[] | null> {
  const read = await readDroidSettings(droidConfigOptions(host, slot))
  slot.droidCustomModelsCount = read.settings.customModels.length
  const planState = droidPlanState(host, slot)
  if (planState !== 'no-plan' || read.settings.customModels.length === 0) {
    if (planState === 'no-plan' && read.path && read.settings.customModels.length === 0) {
      log(`no customModels configured in ${read.path}`)
    }
    return null
  }

  const built = buildDroidCustomModelsOptions(read.settings)
  if (!built) return null

  const customFp = formatDroidCustomFingerprint(read.fingerprint)
  const prevFp =
    slot.droidConfigFingerprint ?? host.hooks().optionsMeta?.(slot.id)?.configFingerprint ?? null
  const externalConfigChanged = prevFp !== null && prevFp !== customFp

  markCustomModelsReady(host, slot)
  host
    .hooks()
    .optionsSeen(slot.id, built.config, host.deps.reportsDir, built.modelLevels, undefined, {
      ...(externalConfigChanged ? { externalConfigChanged: true } : {}),
    })
  if (built.favoriteModels.length > 0) {
    host.hooks().seedPinnedModels?.(slot.id, built.favoriteModels)
  }
  slot.droidConfigFingerprint = customFp
  host.hooks().optionsFingerprintSeen?.(slot.id, customFp)
  return built.config
}

/**
 * Reconciles Factory Droid's local `.factory/settings.json` against `slot`'s sign-in and cached
 * options without launching a subprocess. Leaves existing catalogs untouched while plan access is
 * still `'unknown'`, invalidates custom-only catalogs when plan access appears, and clears removed
 * custom models before recording removal.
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
  const planState = droidPlanState(host, slot)

  if (planState === 'has-plan') {
    slot.droidNoPlanConfirmed = false
    let invalidated = false
    if (isCustomModelsAccount(slot.account)) {
      slot.account = null
      host.emit(slot)
      invalidated = true
    }
    if (isCustomOnlyFingerprint(prevFp)) {
      clearCustomOnlyCatalog(host, slot)
      invalidated = true
    }
    return { hasCustomModels: nextCount > 0, changed: invalidated || prevCount !== nextCount }
  }

  if (planState === 'unknown') {
    return { hasCustomModels: nextCount > 0, changed: prevCount !== nextCount }
  }

  // Confirmed `'no-plan'` branch.
  if (nextCount > 0) {
    const customFp = formatDroidCustomFingerprint(read.fingerprint)
    const fpChanged = prevFp !== null && prevFp !== customFp
    const missingCachedModels =
      !host.hooks().optionsKnown(slot.id) ||
      host.hooks().optionsMeta?.(slot.id)?.hasModelOption === false
    const needsCustomImport = missingCachedModels || prevFp !== customFp

    markCustomModelsReady(host, slot)
    if (needsCustomImport) {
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
        slot.droidConfigFingerprint = customFp
        host.hooks().optionsFingerprintSeen?.(slot.id, customFp)
      }
    }
    if (options?.stopIdleOnChange && fpChanged && slot.runtime) {
      if (liveSessionCount(slot, host.hooks()) === 0) {
        await host.stopProcess(slot)
      }
    }
    return { hasCustomModels: true, changed: fpChanged || prevCount !== nextCount }
  }

  const wasCustomAccount = isCustomModelsAccount(slot.account)
  const hadCustomCatalog = isCustomOnlyFingerprint(prevFp)
  if (wasCustomAccount || hadCustomCatalog) {
    clearCustomOnlyCatalog(host, slot)
    if (slot.runtime && liveSessionCount(slot, host.hooks()) === 0) {
      await host.stopProcess(slot)
    }
    const hasFactoryKey = hasDroidFactoryEnvKey(host, slot)
    if (!hasFactoryKey && slot.authenticatedRun === null) {
      host.signedOut(slot, { localOnly: true })
    } else if (wasCustomAccount) {
      slot.account = null
      slot.droidNoPlanConfirmed = false
      host.emit(slot)
    }
  }
  return { hasCustomModels: false, changed: prevCount > 0 || hadCustomCatalog }
}

/** Handles live ACP `auth/status` transitions for Droid slots; returns true when sign-out was absorbed. */
export function noteDroidRuntimeAuthState(
  host: DroidConfigSyncHost,
  slot: Slot,
  state: 'authenticated' | 'unauthenticated' | 'not_required' | 'unknown',
): boolean {
  if (state === 'authenticated' || state === 'not_required') {
    slot.authenticatedRun = slot.launched
    slot.droidNoPlanConfirmed = false
    if (isCustomModelsAccount(slot.account)) {
      slot.account = null
    }
    const prevFp =
      slot.droidConfigFingerprint ?? host.hooks().optionsMeta?.(slot.id)?.configFingerprint ?? null
    if (isCustomOnlyFingerprint(prevFp)) {
      clearCustomOnlyCatalog(host, slot)
    }
    return false
  }
  if (state === 'unauthenticated') {
    slot.authenticatedRun = null
    if (!hasDroidPlan(slot)) {
      slot.droidNoPlanConfirmed = true
      if (slot.droidCustomModelsCount > 0) {
        void syncDroidLocalConfig(host, slot)
        return true
      }
    }
  }
  return false
}

/** Probes live Droid options in a hidden session and records composite settings + runtime fingerprint. */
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
    const [state, runtimeInfo] = await Promise.all([
      droidSettingsState(droidConfigOptions(host, slot)),
      host.computeRuntimeFingerprint
        ? host.computeRuntimeFingerprint(slot)
        : Promise.resolve({ fingerprint: null, binaryMtimeMs: 0 }),
    ])
    const fp =
      droidPlanState(host, slot) === 'no-plan' && slot.droidCustomModelsCount > 0
        ? formatDroidCustomFingerprint(state.fingerprint)
        : formatDroidLiveFingerprint(state.fingerprint, runtimeInfo.fingerprint)
    slot.droidConfigFingerprint = fp
    host.hooks().optionsFingerprintSeen?.(slot.id, fp)
  }
  return config
}
