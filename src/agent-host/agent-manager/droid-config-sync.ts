// Factory Droid local `.factory/settings.json` state inspection, no-plan `customModels` options
// import, and sign-in reconciliation for `AgentManager` and `UsageLimits`.

import { createHash } from 'node:crypto'
import os from 'node:os'
import type { AgentAccount, AgentAuthMethod } from '@shared/agent-host'
import { isKettuManagedModelChoice } from '@shared/agent-providers'
import type { AgentId, ConfigOption } from '@shared/thread'
import {
  buildDroidCustomModelsOptions,
  droidSettingsState,
  mergeDroidCustomModelsIntoConfig,
  readDroidSettings,
  type DroidConfigLocateOptions,
  type DroidConnectionOptions,
  type ParsedDroidSettings,
} from '../acp/droid-config'
import { AgentRequestError } from '../connection'
import { HostError } from '../errors'
import { getEnv, type Env } from '../find-command'
import { t } from '../i18n'
import type { VendorUsage } from '../vendor-usage/common'
import { accountIdentityChanged, accountSnapshot } from './accounts'
import type { AgentManagerDeps, AgentRuntime, AgentSessionHooks, AgentTimings } from './deps'
import { liveSessionCount } from './hidden-activity'
import { accountMoved } from './limits-owner'
import { retryWait } from './model-lists'
import type { Slot } from './slot'

const CUSTOM_FP_PREFIX = 'droid:custom:'
const LIVE_FP_PREFIX = 'droid:live:'
const READ_ERROR_FP_PREFIX = 'droid:read-error:'

export function customModelsAccountLabel(): string {
  return t('droid.account.customModels')
}

export function droidAccountForStatus(account: AgentAccount | null): AgentAccount | null {
  if (!account?.localConfig) return account
  const label = customModelsAccountLabel()
  return account.label === label ? account : { ...account, label }
}

export function droidFallbackAuthMethods(): AgentAuthMethod[] {
  return [
    {
      id: 'device-pairing',
      name: t('droid.auth.login'),
      type: 'agent',
      delegated: true,
    },
  ]
}

export function appendDroidFallbackAuthMethods(
  slot: Slot,
  authMethods: AgentAuthMethod[],
  runnable: boolean,
): void {
  if (slot.def.id !== 'droid' || authMethods.length > 0 || !runnable) return
  authMethods.push(...droidFallbackAuthMethods())
}

function formatObservedSettingsFp(fingerprint: string, error?: boolean): string {
  return error && !fingerprint.startsWith('droid:error:')
    ? `${READ_ERROR_FP_PREFIX}${fingerprint}`
    : fingerprint
}

const slotSyncQueues = new WeakMap<Slot, Promise<unknown>>()

function enqueueDroidSlotOp<T>(slot: Slot, fn: () => Promise<T>): Promise<T> {
  const prev = slotSyncQueues.get(slot) ?? Promise.resolve()
  const run = prev
    .catch(() => undefined)
    .then(fn)
    .finally(() => {
      if (slotSyncQueues.get(slot) === run) slotSyncQueues.delete(slot)
    })
  slotSyncQueues.set(slot, run)
  return run
}

export type DroidPlanState = 'has-plan' | 'no-plan' | 'unknown'

export interface DroidConfigCheck {
  fingerprint: string
  mtimeMs: number
  exists: boolean
  available: boolean
  hasCustomModels: boolean
  planState: DroidPlanState
  stale: boolean
}

export interface DroidConfigSyncHost {
  readonly deps: Pick<AgentManagerDeps, 'platform' | 'reportsDir' | 'envKeyIsSet'>
  readonly timings?: Partial<AgentTimings>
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
  scheduleOptionsRefresh?(slot: Slot): void
  checkProxyUnreachable?(agentId: AgentId, error?: unknown): Promise<boolean>
  noteNetworkError?(agentId: AgentId, error: unknown): void
  authRequired?(agentId: AgentId, options?: { error?: unknown }): void
  computeRuntimeFingerprint?(
    slot: Slot,
  ): Promise<{ fingerprint: string | null; binaryMtimeMs: number }>
}

function isCustomModelsAccount(account: AgentAccount | null): boolean {
  return account?.localConfig === true
}

function scheduleDroidSettingsResync(
  host: DroidConfigSyncHost,
  slot: Slot,
  options?: { stopIdleOnChange?: boolean },
): void {
  const followUp = options?.stopIdleOnChange ? { stopIdleOnChange: true } : undefined
  queueMicrotask(() => {
    void syncDroidLocalConfig(host, slot, followUp).catch(() => {})
  })
}

/** True when Droid is installed and runnable (or already has an active runtime connection). */
export function isDroidAvailable(slot: Slot): boolean {
  if (slot.runtime && !slot.runtime.connection.isClosed) return true
  return slot.h.detection?.state === 'available' && Boolean(slot.h.detection.spec)
}

function notifyDroidReconcilers(slot: Slot): void {
  for (const reconcile of [...slot.droidReconcilers]) {
    void reconcile().catch(() => {})
  }
}

export function currentDroidFactoryKeyToken(
  host: Pick<DroidConfigSyncHost, 'deps' | 'openCodeEnv'>,
  slot: Slot,
): string {
  const raw = getEnv(host.openCodeEnv(slot), 'FACTORY_API_KEY', host.deps.platform)?.trim() ?? ''
  if (raw !== '') return createHash('sha256').update(raw).digest('hex')
  return host.deps.envKeyIsSet?.(slot.id, 'FACTORY_API_KEY') === true ? '__stored__' : ''
}

export interface DroidLimitsReadGuard {
  keyToken: string
  authEpoch: number
}

export function captureDroidLimitsRead(
  host: Pick<DroidConfigSyncHost, 'deps' | 'openCodeEnv'>,
  slot: Slot,
): DroidLimitsReadGuard | undefined {
  if (slot.def.id !== 'droid') return undefined
  return { keyToken: currentDroidFactoryKeyToken(host, slot), authEpoch: slot.droidAuthEpoch }
}

export function droidKeyChangedSince(
  host: Pick<DroidConfigSyncHost, 'deps' | 'openCodeEnv'>,
  slot: Slot,
  guard: DroidLimitsReadGuard | undefined,
): boolean {
  if (!guard || currentDroidFactoryKeyToken(host, slot) === guard.keyToken) return false
  slot.limitsReadVoid = true
  return true
}

function syncDroidFactoryKeyState(
  host: Pick<DroidConfigSyncHost, 'deps' | 'openCodeEnv'>,
  slot: Slot,
): boolean {
  const token = currentDroidFactoryKeyToken(host, slot)
  if (token !== '') slot.droidLastFactoryKeyToken = token
  if (
    slot.droidNoPlanConfirmed &&
    slot.droidConfirmedNoPlanKey !== null &&
    slot.droidConfirmedNoPlanKey !== token
  ) {
    slot.droidNoPlanConfirmed = false
    slot.droidConfirmedNoPlanKey = null
  }
  if (
    slot.droidAuthenticatedKeyToken !== null &&
    slot.droidAuthenticatedKeyToken !== '' &&
    slot.droidAuthenticatedKeyToken !== token
  ) {
    slot.authenticatedRun = null
    slot.droidAuthenticatedKeyToken = null
  }
  return token !== ''
}

export function noteDroidRuntimeStarted(
  host: Pick<DroidConfigSyncHost, 'deps'>,
  slot: Slot,
  env: Env,
): void {
  if (slot.def.id !== 'droid') return
  const raw = getEnv(env, 'FACTORY_API_KEY', host.deps.platform)?.trim() ?? ''
  const token =
    raw !== ''
      ? createHash('sha256').update(raw).digest('hex')
      : host.deps.envKeyIsSet?.(slot.id, 'FACTORY_API_KEY') === true
        ? '__stored__'
        : ''
  slot.droidRuntimeKeyToken = token
  if (token !== '') slot.droidLastFactoryKeyToken = token
}

export function isDroidRuntimeKeyStale(
  host: Pick<DroidConfigSyncHost, 'deps' | 'openCodeEnv'>,
  slot: Slot,
): boolean {
  if (slot.def.id !== 'droid' || slot.runtime === null || slot.droidRuntimeKeyToken === null) {
    return false
  }
  const current = currentDroidFactoryKeyToken(host, slot)
  return slot.droidRuntimeKeyToken !== '' && slot.droidRuntimeKeyToken !== current
}

export function resetDroidConfigDir(slot: Slot): void {
  slot.droidConfigFingerprint = null
  slot.droidObservedSettingsFp = null
  slot.droidParsedSettings = null
  slot.droidAppliedSettingsJson = null
  slot.droidAppliedCustomIds = new Set()
}

export function resetDroidCredentials(
  host: Pick<DroidConfigSyncHost, 'deps' | 'openCodeEnv' | 'hooks'>,
  slot: Slot,
  options?: { logout?: boolean },
): void {
  slot.droidAuthEpoch++
  if (slot.def.id !== 'droid') {
    slot.droidNoPlanConfirmed = false
    slot.droidConfirmedNoPlanKey = null
    if (options?.logout) slot.droidAuthenticatedKeyToken = null
    return
  }
  const hadFactoryKey = slot.droidLastFactoryKeyToken !== ''
  const hasFactoryKey = syncDroidFactoryKeyState(host, slot)
  if (!hasFactoryKey) slot.droidLastFactoryKeyToken = ''
  const prevFp =
    slot.droidConfigFingerprint ?? host.hooks().optionsMeta?.(slot.id)?.configFingerprint ?? null
  if (options?.logout) {
    slot.droidAuthenticatedKeyToken = null
    if (!hasFactoryKey) {
      slot.droidNoPlanConfirmed = true
      slot.droidConfirmedNoPlanKey = ''
    } else {
      slot.droidNoPlanConfirmed = false
      slot.droidConfirmedNoPlanKey = null
    }
    if (!isCustomOnlyFingerprint(prevFp)) clearCustomOnlyCatalog(host, slot)
    notifyDroidReconcilers(slot)
    return
  }
  slot.droidNoPlanConfirmed = false
  slot.droidConfirmedNoPlanKey = null
  if (hadFactoryKey && !hasFactoryKey && !hasDroidPlan(slot)) {
    if (!isCustomOnlyFingerprint(prevFp)) clearCustomOnlyCatalog(host, slot)
    notifyDroidReconcilers(slot)
  }
}

function configHasOfficialDroidModels(slot: Slot, config: readonly ConfigOption[]): boolean {
  const modelOpt = config.find(
    (opt) => opt.type === 'select' && (opt.category === 'model' || opt.id === 'model'),
  )
  const customIds = new Set<string>([
    ...slot.droidAppliedCustomIds,
    ...(slot.droidParsedSettings?.customModels.map((m) => m.id) ?? []),
  ])
  return Boolean(
    modelOpt?.choices?.some(
      (choice) =>
        !isKettuManagedModelChoice(choice) &&
        !choice.value.trim().toLowerCase().startsWith('custom:') &&
        !customIds.has(choice.value),
    ),
  )
}

/** True when cached options already list non-custom official Factory models. */
export function hasCachedOfficialDroidModels(
  host: Pick<DroidConfigSyncHost, 'hooks'>,
  slot: Slot,
): boolean {
  const meta = host.hooks().optionsMeta?.(slot.id)
  const fp = slot.droidConfigFingerprint ?? meta?.configFingerprint ?? null
  if (isCustomOnlyFingerprint(fp)) return false
  const config = meta?.config
  return Boolean(config && configHasOfficialDroidModels(slot, config))
}

/** True when `FACTORY_API_KEY` is configured in Kettu's secret store or `slot`'s environment. */
export function hasDroidFactoryEnvKey(
  host: Pick<DroidConfigSyncHost, 'deps' | 'openCodeEnv'>,
  slot: Slot,
): boolean {
  return syncDroidFactoryKeyState(host, slot)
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
 * Classifies `slot`'s Factory plan access for cached options management:
 * - `'has-plan'`: active limits/balances, stored Factory account, or OAuth-authenticated runtime;
 * - `'unknown'`: unqueried `FACTORY_API_KEY` or pre-existing official Factory model catalog whose
 *   no-plan status has not been confirmed;
 * - `'no-plan'`: confirmed no-plan, signed-out, or cold slot with no Factory key/account/catalog.
 */
export function droidPlanState(
  host: Pick<DroidConfigSyncHost, 'deps' | 'openCodeEnv' | 'hooks'>,
  slot: Slot,
): DroidPlanState {
  const hasFactoryKey = syncDroidFactoryKeyState(host, slot)
  if (hasDroidPlan(slot)) return 'has-plan'
  if (hasFactoryKey && !slot.droidNoPlanConfirmed) {
    if (slot.limitsReadAt === 0) return 'unknown'
    const token = currentDroidFactoryKeyToken(host, slot)
    if (slot.droidConfirmedNoPlanKey !== token) return 'unknown'
  }
  if (slot.droidNoPlanConfirmed || slot.signIn === 'required') {
    return 'no-plan'
  }
  if (hasCachedOfficialDroidModels(host, slot)) {
    return 'unknown'
  }
  return 'no-plan'
}

/**
 * Tri-state hook flag for live ACP connections:
 * - `true`: active plan or OAuth-authenticated run (enrich custom models, keep official models);
 * - `false`: confirmed no-plan (`droidNoPlanConfirmed` or signed out without `FACTORY_API_KEY`);
 * - `null`: unknown (leave live session models untouched).
 */
export function droidPlanFlag(
  host: Pick<DroidConfigSyncHost, 'deps' | 'openCodeEnv'>,
  slot: Slot,
): boolean | null {
  const hasFactoryKey = syncDroidFactoryKeyState(host, slot)
  if (hasDroidPlan(slot)) return true
  if (slot.droidNoPlanConfirmed || (slot.signIn === 'required' && !hasFactoryKey)) {
    return false
  }
  return null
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

export function droidConnectionHooks(
  host: Pick<DroidConfigSyncHost, 'deps' | 'openCodeEnv' | 'openCodeHome' | 'chosenFolder'>,
  slot: Slot,
): DroidConnectionOptions {
  if (slot.def.id !== 'droid') return {}
  return {
    hasDroidPlan: () => droidPlanFlag(host, slot),
    droidConfigOptions: () => droidConfigOptions(host, slot),
    droidSettings: () => slot.droidParsedSettings,
    beginDroidSettingsRead: () => ++slot.droidSettingsSeq,
    noteDroidSettings: (settings, fingerprint, options) => {
      const token = options?.token
      if (token !== undefined) {
        if (token < slot.droidSettingsCommittedSeq) return false
        slot.droidSettingsCommittedSeq = token
      }
      if (options?.error) {
        if (fingerprint !== undefined) {
          slot.droidObservedSettingsFp = formatObservedSettingsFp(fingerprint, true)
        }
        return true
      }
      slot.droidParsedSettings = settings
      slot.droidCustomModelsCount = settings.customModels.length
      if (fingerprint !== undefined) slot.droidObservedSettingsFp = fingerprint
      return true
    },
    registerDroidReconciler: (reconcile) => {
      slot.droidReconcilers.add(reconcile)
      return () => {
        slot.droidReconcilers.delete(reconcile)
      }
    },
  }
}

/** Updates `slot.droidNoPlanConfirmed` from an applied usage snapshot without wiping keyless auth confirmations. */
export function noteDroidUsageApplied(
  host: DroidConfigSyncHost,
  slot: Slot,
  usage: Pick<VendorUsage, 'authoritativeEmpty' | 'billingQueried'>,
  hasActiveUsage: boolean,
  guard?: DroidLimitsReadGuard | string | null,
  previousPlanFlag?: boolean | null,
): Promise<void> {
  if (slot.def.id !== 'droid') return Promise.resolve()
  const requestKeyToken = typeof guard === 'string' ? guard : guard?.keyToken
  const expectedAuthEpoch =
    typeof guard === 'object' && guard !== null ? guard.authEpoch : slot.droidAuthEpoch
  return enqueueDroidSlotOp(slot, async () => {
    if (!hasActiveUsage && slot.droidAuthEpoch !== expectedAuthEpoch) {
      return
    }
    const activeToken = currentDroidFactoryKeyToken(host, slot)
    if (
      requestKeyToken !== undefined &&
      requestKeyToken !== null &&
      requestKeyToken !== activeToken
    ) {
      return
    }
    const prevFlag = previousPlanFlag !== undefined ? previousPlanFlag : droidPlanFlag(host, slot)
    if (hasActiveUsage) {
      slot.droidNoPlanConfirmed = false
      slot.droidConfirmedNoPlanKey = null
    } else if (usage.authoritativeEmpty === true && usage.billingQueried === true) {
      slot.droidNoPlanConfirmed = true
      slot.droidConfirmedNoPlanKey = activeToken
    }
    await runSyncDroidLocalConfigSerial(host, slot).catch(() => {})
    if (droidPlanFlag(host, slot) !== prevFlag) notifyDroidReconcilers(slot)
  })
}

export function formatDroidCustomFingerprint(settingsFp: string): string {
  return `${CUSTOM_FP_PREFIX}${settingsFp}`
}

const LIVE_FP_B64_PREFIX = 'b64:'

function encodeLiveFpJson(value: unknown): string {
  return `${LIVE_FP_B64_PREFIX}${Buffer.from(JSON.stringify(value), 'utf8').toString('base64url')}`
}

function decodeLiveFpJson(encoded: string): unknown {
  if (!encoded.startsWith(LIVE_FP_B64_PREFIX)) return undefined
  const payload = encoded.slice(LIVE_FP_B64_PREFIX.length)
  if (!payload || !/^[A-Za-z0-9_-]+$/.test(payload)) return undefined
  return JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'))
}

export function formatDroidLiveFingerprint(
  settingsFp: string,
  runtimeFp: string | null,
  customIds?: Iterable<string>,
): string {
  const encodedSettings = encodeLiveFpJson(settingsFp)
  const base = `${LIVE_FP_PREFIX}${encodedSettings}|${runtimeFp ?? ''}`
  if (customIds === undefined) return base
  const sorted = [...new Set(customIds)].sort()
  return `${base}|custom=${encodeLiveFpJson(sorted)}`
}

interface ParsedDroidLiveFingerprint {
  settingsFp: string
  runtimeFp: string | null
  customIds: Set<string> | null
}

function parseDroidLiveFingerprint(fp: string | null): ParsedDroidLiveFingerprint | null {
  if (!fp || !fp.startsWith(LIVE_FP_PREFIX)) return null
  const rest = fp.slice(LIVE_FP_PREFIX.length)
  const customIdx = rest.lastIndexOf('|custom=')
  let customIds: Set<string> | null = null
  let body = rest
  if (customIdx >= 0) {
    const rawIds = rest.slice(customIdx + '|custom='.length)
    try {
      if (rawIds.startsWith(LIVE_FP_B64_PREFIX)) {
        const parsed = decodeLiveFpJson(rawIds)
        if (!Array.isArray(parsed) || !parsed.every((x) => typeof x === 'string')) return null
        customIds = new Set(parsed)
      } else {
        customIds = new Set(
          rawIds === '' ? [] : rawIds.split(',').map((part) => decodeURIComponent(part)),
        )
      }
    } catch {
      return null
    }
    body = rest.slice(0, customIdx)
  }
  const sep = body.indexOf('|')
  const rawSettings = sep >= 0 ? body.slice(0, sep) : body
  const rawRuntime = sep >= 0 ? body.slice(sep + 1) : ''
  let settingsFp = rawSettings
  if (rawSettings.startsWith(LIVE_FP_B64_PREFIX)) {
    try {
      const decoded = decodeLiveFpJson(rawSettings)
      if (typeof decoded !== 'string') return null
      settingsFp = decoded
    } catch {
      return null
    }
  }
  return {
    settingsFp,
    runtimeFp: rawRuntime !== '' ? rawRuntime : null,
    customIds,
  }
}

function isCustomOnlyFingerprint(fp: string | null): boolean {
  return fp !== null && fp.startsWith(CUSTOM_FP_PREFIX)
}

function droidFpMatchesSettings(prevFp: string | null, settingsFp: string): boolean {
  if (!prevFp) return false
  if (prevFp === formatDroidCustomFingerprint(settingsFp)) return true
  const parsed = parseDroidLiveFingerprint(prevFp)
  return parsed !== null && parsed.settingsFp === settingsFp
}

function updateLiveDroidSettingsFp(
  host: DroidConfigSyncHost,
  slot: Slot,
  prevFp: string | null,
  settingsFp: string,
  customIds: Iterable<string>,
): void {
  const parsed = parseDroidLiveFingerprint(prevFp)
  if (!parsed) return
  const nextFp = formatDroidLiveFingerprint(settingsFp, parsed.runtimeFp, customIds)
  slot.droidConfigFingerprint = nextFp
  host.hooks().optionsFingerprintSeen?.(slot.id, nextFp)
}

function clearCustomOnlyCatalog(host: Pick<DroidConfigSyncHost, 'hooks'>, slot: Slot): void {
  slot.droidConfigFingerprint = null
  slot.droidObservedSettingsFp = null
  slot.droidAppliedCustomIds = new Set()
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
  const available = isDroidAvailable(slot)
  const locate = droidConfigOptions(host, slot)
  const state = await droidSettingsState(locate)
  const read = available && state.exists ? await readDroidSettings(locate) : null
  if (read && !read.error) {
    if (slot.droidParsedSettings === null) slot.droidParsedSettings = read.settings
    slot.droidCustomModelsCount = read.settings.customModels.length
  } else if (!available || !state.exists) {
    slot.droidCustomModelsCount = 0
  }
  const customCount = slot.droidCustomModelsCount
  const hasCustomModels = customCount > 0
  const planState = droidPlanState(host, slot)

  if (!available) {
    return {
      fingerprint: state.fingerprint,
      mtimeMs: state.mtimeMs,
      exists: state.exists,
      available: false,
      hasCustomModels: false,
      planState,
      stale: false,
    }
  }

  if (slot.signIn === 'required' && !hasCustomModels) {
    return {
      fingerprint: state.fingerprint,
      mtimeMs: state.mtimeMs,
      exists: state.exists,
      available: true,
      hasCustomModels: false,
      planState,
      stale: false,
    }
  }

  const known = host.hooks().optionsKnown(slot.id)
  const meta = host.hooks().optionsMeta?.(slot.id) ?? null
  const last = slot.droidConfigFingerprint ?? meta?.configFingerprint ?? null
  const parsedLast = parseDroidLiveFingerprint(last)
  if (slot.droidAppliedCustomIds.size === 0 && parsedLast?.customIds) {
    slot.droidAppliedCustomIds = new Set(parsedLast.customIds)
  }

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
      available: true,
      hasCustomModels,
      planState,
      stale,
    }
  }

  if (!known) {
    return {
      fingerprint: state.fingerprint,
      mtimeMs: state.mtimeMs,
      exists: state.exists,
      available: true,
      hasCustomModels,
      planState,
      stale: false,
    }
  }

  const runtimeInfo = host.computeRuntimeFingerprint
    ? await host.computeRuntimeFingerprint(slot)
    : { fingerprint: null, binaryMtimeMs: 0 }
  const effectiveSettingsFp = formatObservedSettingsFp(state.fingerprint, Boolean(read?.error))
  const currentCustomIds =
    read && !read.error ? read.settings.customModels.map((m) => m.id) : undefined
  const expectedLiveFp = formatDroidLiveFingerprint(
    effectiveSettingsFp,
    runtimeInfo.fingerprint,
    currentCustomIds,
  )
  const now = Date.now()
  const throttled = (): boolean =>
    (slot.genericOptionsUnsupportedFingerprint !== null &&
      slot.genericOptionsUnsupportedFingerprint === expectedLiveFp) ||
    Boolean(
      host.timings?.optionsStaleMs !== undefined &&
      host.timings.optionsStaleRetryMs !== undefined &&
      slot.genericOptionsProbedAt > 0 &&
      now - slot.genericOptionsProbedAt <
        retryWait(
          {
            optionsStaleMs: host.timings.optionsStaleMs,
            optionsStaleRetryMs: host.timings.optionsStaleRetryMs,
          },
          slot.optionsFailures,
        ) &&
      slot.genericOptionsProbedFingerprint === expectedLiveFp,
    )

  if (isCustomOnlyFingerprint(last)) {
    return {
      fingerprint: expectedLiveFp,
      mtimeMs: state.mtimeMs,
      exists: state.exists,
      available: true,
      hasCustomModels,
      planState,
      stale: !throttled(),
    }
  }

  const staleMs = host.timings?.optionsStaleMs ?? 0
  const ageStale =
    staleMs > 0 && meta !== null && meta.observedAt > 0 && now - meta.observedAt >= staleMs
  const missingModel = meta?.hasModelOption === false

  if (last !== null && last.startsWith(LIVE_FP_PREFIX)) {
    const rawStale =
      parsedLast === null ||
      parsedLast.settingsFp !== effectiveSettingsFp ||
      parsedLast.runtimeFp !== (runtimeInfo.fingerprint ?? null) ||
      ageStale ||
      missingModel
    if (!rawStale) {
      if (slot.droidConfigFingerprint === null) slot.droidConfigFingerprint = last
      if (
        slot.droidAppliedCustomIds.size === 0 &&
        read &&
        !read.error &&
        read.settings.customModels.length > 0
      ) {
        slot.droidAppliedCustomIds = new Set(read.settings.customModels.map((m) => m.id))
      }
    }
    return {
      fingerprint: expectedLiveFp,
      mtimeMs: state.mtimeMs,
      exists: state.exists,
      available: true,
      hasCustomModels,
      planState,
      stale: rawStale && !throttled(),
    }
  }

  if (last !== null && last.startsWith('runtime:')) {
    const runtimeChanged = runtimeInfo.fingerprint !== null && last !== runtimeInfo.fingerprint
    const settingsModified =
      state.exists &&
      meta !== null &&
      meta.observedAt > 0 &&
      Math.floor(state.mtimeMs) > meta.observedAt
    const rawStale = runtimeChanged || settingsModified || ageStale || missingModel
    if (!rawStale) {
      slot.droidConfigFingerprint = expectedLiveFp
      host.hooks().optionsFingerprintSeen?.(slot.id, expectedLiveFp)
    }
    return {
      fingerprint: expectedLiveFp,
      mtimeMs: state.mtimeMs,
      exists: state.exists,
      available: true,
      hasCustomModels,
      planState,
      stale: rawStale && !throttled(),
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
      available: true,
      hasCustomModels,
      planState,
      stale: !throttled(),
    }
  }

  slot.droidConfigFingerprint = expectedLiveFp
  host.hooks().optionsFingerprintSeen?.(slot.id, expectedLiveFp)
  return {
    fingerprint: expectedLiveFp,
    mtimeMs: state.mtimeMs,
    exists: state.exists,
    available: true,
    hasCustomModels,
    planState,
    stale: false,
  }
}

function markCustomModelsReady(host: DroidConfigSyncHost, slot: Slot): void {
  if (host.isOfficialDisabled(slot.id) || !isDroidAvailable(slot)) return
  slot.storedSignInMissing = false
  let clearedError = false
  if (slot.limitsError !== null && !hasDroidPlan(slot)) {
    slot.limitsError = null
    slot.limitsErrorAction = null
    clearedError = true
  }
  const label = customModelsAccountLabel()
  if (!slot.account || slot.account.kind === 'none') {
    host.setAccount(slot, { kind: 'api_key', label, localConfig: true, email: null })
  } else if (isCustomModelsAccount(slot.account) && slot.account.label !== label) {
    host.setAccount(slot, { ...slot.account, label })
  } else if (slot.signIn === 'required') {
    host.signedIn(slot.id)
  } else if (clearedError) {
    host.emit(slot)
  }
}

/**
 * Reads `.factory/settings.json` and imports `customModels` into Kettu's cached options when no
 * Factory plan is active, delegating one-time `modelFavorites` seeding to `AgentOptionsStore`.
 */
export function importDroidCustomModels(
  host: DroidConfigSyncHost,
  slot: Slot,
  log: (message: string) => void,
): Promise<ConfigOption[] | null> {
  return enqueueDroidSlotOp(slot, () => runImportDroidCustomModelsSerial(host, slot, log))
}

async function runImportDroidCustomModelsSerial(
  host: DroidConfigSyncHost,
  slot: Slot,
  log: (message: string) => void,
): Promise<ConfigOption[] | null> {
  if (!isDroidAvailable(slot)) return null
  let readToken = ++slot.droidSettingsSeq
  let read = await readDroidSettings(droidConfigOptions(host, slot))
  if (read.error) return null
  if (readToken < slot.droidSettingsCommittedSeq) {
    readToken = ++slot.droidSettingsSeq
    read = await readDroidSettings(droidConfigOptions(host, slot))
    if (read.error) return null
  }
  if (readToken < slot.droidSettingsCommittedSeq) {
    scheduleDroidSettingsResync(host, slot)
    return null
  }
  slot.droidSettingsCommittedSeq = readToken
  slot.droidParsedSettings = read.settings
  slot.droidAppliedSettingsJson = JSON.stringify(read.settings)
  slot.droidObservedSettingsFp = read.fingerprint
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
  slot.droidCatalogSeq++
  if (built.favoriteModels.length > 0) {
    host.hooks().seedPinnedModels?.(slot.id, built.favoriteModels)
  }
  slot.droidAppliedCustomIds = new Set(read.settings.customModels.map((m) => m.id))
  slot.droidConfigFingerprint = customFp
  slot.droidOptionsReadAt = Date.now()
  host.hooks().optionsFingerprintSeen?.(slot.id, customFp)
  notifyDroidReconcilers(slot)
  return built.config
}

async function stopIdleDroidIfChanged(
  host: DroidConfigSyncHost,
  slot: Slot,
  shouldStop: boolean,
): Promise<void> {
  if (!shouldStop || !slot.runtime) return
  if (liveSessionCount(slot, host.hooks()) === 0) {
    await host.stopProcess(slot)
  }
}

/**
 * Reconciles Factory Droid's local `.factory/settings.json` against `slot`'s sign-in and cached
 * options without launching a subprocess. Skips uninstalled Droid slots, preserves official models
 * for subscribed/OAuth accounts, and clears removed custom models before recording removal.
 */
export function syncDroidLocalConfig(
  host: DroidConfigSyncHost,
  slot: Slot,
  options?: { stopIdleOnChange?: boolean; resetConfigDir?: boolean },
): Promise<{ hasCustomModels: boolean; changed: boolean }> {
  return enqueueDroidSlotOp(slot, () => runSyncDroidLocalConfigSerial(host, slot, options))
}

async function runSyncDroidLocalConfigSerial(
  host: DroidConfigSyncHost,
  slot: Slot,
  options?: { stopIdleOnChange?: boolean; resetConfigDir?: boolean },
): Promise<{ hasCustomModels: boolean; changed: boolean }> {
  if (slot.def.id !== 'droid') return { hasCustomModels: false, changed: false }
  if (options?.resetConfigDir) resetDroidConfigDir(slot)

  if (!isDroidAvailable(slot)) {
    slot.droidCustomModelsCount = 0
    slot.droidObservedSettingsFp = null
    slot.droidParsedSettings = null
    slot.droidAppliedSettingsJson = null
    slot.droidAppliedCustomIds = new Set()
    if (slot.h.detection !== null && isCustomModelsAccount(slot.account)) {
      slot.account = null
      host.emit(slot)
    }
    return { hasCustomModels: false, changed: false }
  }

  let readToken = ++slot.droidSettingsSeq
  let read = await readDroidSettings(droidConfigOptions(host, slot))
  if (read.error) {
    return { hasCustomModels: slot.droidCustomModelsCount > 0, changed: false }
  }
  if (readToken < slot.droidSettingsCommittedSeq) {
    readToken = ++slot.droidSettingsSeq
    read = await readDroidSettings(droidConfigOptions(host, slot))
    if (read.error) {
      return { hasCustomModels: slot.droidCustomModelsCount > 0, changed: false }
    }
  }
  if (readToken < slot.droidSettingsCommittedSeq) {
    scheduleDroidSettingsResync(host, slot, options)
    return { hasCustomModels: slot.droidCustomModelsCount > 0, changed: false }
  }
  const prevSettingsJson = slot.droidAppliedSettingsJson
  const nextSettingsJson = JSON.stringify(read.settings)
  const prevFp =
    slot.droidConfigFingerprint ?? host.hooks().optionsMeta?.(slot.id)?.configFingerprint ?? null
  const parsedPrevLiveFp = parseDroidLiveFingerprint(prevFp)
  const knownPriorCustomIds: ReadonlySet<string> | null =
    slot.droidAppliedCustomIds.size > 0 || prevSettingsJson !== null
      ? slot.droidAppliedCustomIds
      : (parsedPrevLiveFp?.customIds ?? null)
  const prevCount = slot.droidCustomModelsCount
  const nextCount = read.settings.customModels.length
  slot.droidSettingsCommittedSeq = readToken
  slot.droidObservedSettingsFp = read.fingerprint
  slot.droidParsedSettings = read.settings
  slot.droidAppliedSettingsJson = nextSettingsJson
  slot.droidCustomModelsCount = nextCount
  const parsedChanged = prevSettingsJson !== null && nextSettingsJson !== prevSettingsJson
  const planState = droidPlanState(host, slot)
  const settingsChanged = prevFp !== null && !droidFpMatchesSettings(prevFp, read.fingerprint)

  if (planState === 'has-plan') {
    slot.droidNoPlanConfirmed = false
    slot.droidConfirmedNoPlanKey = null
    let invalidated = false
    let needsRefresh = false
    if (isCustomModelsAccount(slot.account)) {
      slot.account = null
      host.emit(slot)
      invalidated = true
    }
    if (isCustomOnlyFingerprint(prevFp)) {
      clearCustomOnlyCatalog(host, slot)
      invalidated = true
      needsRefresh = true
    } else if (settingsChanged) {
      const existing = host.hooks().optionsMeta?.(slot.id)?.config
      if (existing && existing.length > 0) {
        const merged = mergeDroidCustomModelsIntoConfig(existing, read.settings, {
          previousCustomIds: knownPriorCustomIds ?? new Set(),
        })
        const built = buildDroidCustomModelsOptions(read.settings)
        host
          .hooks()
          .optionsSeen(slot.id, merged, host.deps.reportsDir, built?.modelLevels, undefined, {
            keepChoices: true,
          })
        slot.droidCatalogSeq++
        const nextCustomIds = new Set(read.settings.customModels.map((m) => m.id))
        slot.droidAppliedCustomIds = nextCustomIds
        if (knownPriorCustomIds !== null) {
          updateLiveDroidSettingsFp(host, slot, prevFp, read.fingerprint, nextCustomIds)
        } else {
          // Restored legacy catalog lacks prior custom-model classification: leave fingerprint
          // stale and refresh live options so removed non-`custom:` entries do not persist.
          needsRefresh = true
        }
      }
    } else if (slot.droidAppliedCustomIds.size === 0) {
      if (parsedPrevLiveFp?.customIds) {
        slot.droidAppliedCustomIds = new Set(parsedPrevLiveFp.customIds)
      } else if (read.settings.customModels.length > 0) {
        slot.droidAppliedCustomIds = new Set(read.settings.customModels.map((m) => m.id))
      }
    }
    await stopIdleDroidIfChanged(
      host,
      slot,
      Boolean(options?.stopIdleOnChange && (settingsChanged || invalidated)),
    )
    if (needsRefresh) host.scheduleOptionsRefresh?.(slot)
    if (parsedChanged || invalidated || settingsChanged) notifyDroidReconcilers(slot)
    return {
      hasCustomModels: nextCount > 0,
      changed: invalidated || settingsChanged || prevCount !== nextCount,
    }
  }

  if (planState === 'unknown') {
    let needsRefresh = false
    if (settingsChanged && hasCachedOfficialDroidModels(host, slot)) {
      const existing = host.hooks().optionsMeta?.(slot.id)?.config
      if (existing && existing.length > 0) {
        const merged = mergeDroidCustomModelsIntoConfig(existing, read.settings, {
          previousCustomIds: knownPriorCustomIds ?? new Set(),
        })
        const built = buildDroidCustomModelsOptions(read.settings)
        host
          .hooks()
          .optionsSeen(slot.id, merged, host.deps.reportsDir, built?.modelLevels, undefined, {
            keepChoices: true,
          })
        slot.droidCatalogSeq++
        const nextCustomIds = new Set(read.settings.customModels.map((m) => m.id))
        slot.droidAppliedCustomIds = nextCustomIds
        if (knownPriorCustomIds !== null) {
          updateLiveDroidSettingsFp(host, slot, prevFp, read.fingerprint, nextCustomIds)
        } else {
          needsRefresh = true
        }
      }
    } else if (slot.droidAppliedCustomIds.size === 0) {
      if (parsedPrevLiveFp?.customIds) {
        slot.droidAppliedCustomIds = new Set(parsedPrevLiveFp.customIds)
      } else if (read.settings.customModels.length > 0) {
        slot.droidAppliedCustomIds = new Set(read.settings.customModels.map((m) => m.id))
      }
    }
    await stopIdleDroidIfChanged(host, slot, Boolean(options?.stopIdleOnChange && settingsChanged))
    if (needsRefresh && (slot.runtime || slot.starting)) host.scheduleOptionsRefresh?.(slot)
    if (parsedChanged || settingsChanged) notifyDroidReconcilers(slot)
    return { hasCustomModels: nextCount > 0, changed: settingsChanged || prevCount !== nextCount }
  }

  // Confirmed `'no-plan'` or cold customModels-only branch.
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
        slot.droidCatalogSeq++
        if (built.favoriteModels.length > 0) {
          host.hooks().seedPinnedModels?.(slot.id, built.favoriteModels)
        }
        slot.droidAppliedCustomIds = new Set(read.settings.customModels.map((m) => m.id))
        slot.droidConfigFingerprint = customFp
        slot.droidOptionsReadAt = Date.now()
        host.hooks().optionsFingerprintSeen?.(slot.id, customFp)
      }
    }
    await stopIdleDroidIfChanged(host, slot, Boolean(options?.stopIdleOnChange && fpChanged))
    if (parsedChanged || fpChanged) notifyDroidReconcilers(slot)
    return { hasCustomModels: true, changed: fpChanged || prevCount !== nextCount }
  }

  const wasCustomAccount = isCustomModelsAccount(slot.account)
  const hadCustomCatalog = isCustomOnlyFingerprint(prevFp)
  if (wasCustomAccount || hadCustomCatalog) {
    clearCustomOnlyCatalog(host, slot)
    await stopIdleDroidIfChanged(host, slot, true)
    const hasFactoryKey = hasDroidFactoryEnvKey(host, slot)
    if (!hasFactoryKey && slot.authenticatedRun === null) {
      host.signedOut(slot, { localOnly: true })
    } else if (wasCustomAccount) {
      slot.account = null
      slot.droidNoPlanConfirmed = false
      slot.droidConfirmedNoPlanKey = null
      host.emit(slot)
    }
  }
  return { hasCustomModels: false, changed: prevCount > 0 || hadCustomCatalog }
}

/**
 * Clears any confirmed no-plan state and synthetic `Custom models` fallback immediately after
 * interactive `authenticate()` succeeds, even when the runtime does not expose `auth/status` or
 * its post-auth status read fails.
 */
export function noteDroidAuthenticated(host: DroidConfigSyncHost, slot: Slot): void {
  if (slot.def.id !== 'droid') return
  const currentToken = currentDroidFactoryKeyToken(host, slot)
  const launchToken = (slot.runtime !== null ? slot.droidRuntimeKeyToken : null) ?? currentToken
  slot.droidAuthEpoch++
  slot.droidAuthenticatedKeyToken = launchToken
  slot.droidNoPlanConfirmed = false
  slot.droidConfirmedNoPlanKey = null
  if (isCustomModelsAccount(slot.account)) {
    slot.account = null
  }
  const prevFp =
    slot.droidConfigFingerprint ?? host.hooks().optionsMeta?.(slot.id)?.configFingerprint ?? null
  if (isCustomOnlyFingerprint(prevFp)) {
    clearCustomOnlyCatalog(host, slot)
  }
  void enqueueDroidSlotOp(slot, async () => {
    if (!hasDroidPlan(slot)) return
    const fp =
      slot.droidConfigFingerprint ?? host.hooks().optionsMeta?.(slot.id)?.configFingerprint ?? null
    if (isCustomOnlyFingerprint(fp)) {
      clearCustomOnlyCatalog(host, slot)
      host.scheduleOptionsRefresh?.(slot)
    }
  }).catch(() => {})
  notifyDroidReconcilers(slot)
}

/**
 * Handles live ACP `auth/status` transitions for Droid slots:
 * - for `'authenticated'`, returns `true` when a synthetic custom-only catalog was cleared;
 * - for `'unauthenticated'`, returns `true` when sign-out was absorbed by `customModels`.
 */
export function noteDroidRuntimeAuthState(
  host: DroidConfigSyncHost,
  slot: Slot,
  state: 'authenticated' | 'unauthenticated' | 'not_required' | 'unknown',
): boolean | 'stale' {
  if (slot.def.id !== 'droid') return false
  const runtimeToken = slot.runtime !== null ? slot.droidRuntimeKeyToken : null
  if (state === 'authenticated') {
    const currentToken = currentDroidFactoryKeyToken(host, slot)
    const launchToken = runtimeToken ?? currentToken
    if (launchToken !== '' && launchToken !== currentToken) {
      return 'stale'
    }
    slot.droidAuthEpoch++
    slot.authenticatedRun = slot.launched
    slot.droidAuthenticatedKeyToken = launchToken
    slot.droidNoPlanConfirmed = false
    slot.droidConfirmedNoPlanKey = null
    if (isCustomModelsAccount(slot.account)) {
      slot.account = null
    }
    const prevFp =
      slot.droidConfigFingerprint ?? host.hooks().optionsMeta?.(slot.id)?.configFingerprint ?? null
    const cleared = isCustomOnlyFingerprint(prevFp)
    if (cleared) {
      clearCustomOnlyCatalog(host, slot)
    }
    void enqueueDroidSlotOp(slot, async () => {
      if (!hasDroidPlan(slot)) return
      const fp =
        slot.droidConfigFingerprint ??
        host.hooks().optionsMeta?.(slot.id)?.configFingerprint ??
        null
      if (isCustomOnlyFingerprint(fp)) {
        clearCustomOnlyCatalog(host, slot)
        host.scheduleOptionsRefresh?.(slot)
      }
    }).catch(() => {})
    notifyDroidReconcilers(slot)
    return cleared
  }
  if (state === 'unauthenticated') {
    const currentToken = currentDroidFactoryKeyToken(host, slot)
    if (runtimeToken !== null && runtimeToken !== currentToken) {
      return 'stale'
    }
    slot.droidAuthEpoch++
    slot.authenticatedRun = null
    slot.droidAuthenticatedKeyToken = null
    if (slot.limits.size > 0 || slot.balances.length > 0 || slot.account?.kind === 'account') {
      accountMoved(slot)
      slot.limitsPending = false
    }
    if (!isCustomModelsAccount(slot.account)) {
      slot.account = null
    }
    slot.droidNoPlanConfirmed = true
    slot.droidConfirmedNoPlanKey = currentToken
    notifyDroidReconcilers(slot)
    if (isDroidAvailable(slot)) {
      void syncDroidLocalConfig(host, slot).catch(() => {})
      if (slot.droidCustomModelsCount > 0 && !host.isOfficialDisabled(slot.id)) {
        markCustomModelsReady(host, slot)
        host.emit(slot)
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
  options?: { strict?: boolean },
): Promise<ConfigOption[] | null> {
  let config: ConfigOption[] | null
  try {
    config = await host.readInHiddenSession(slot, runtime, log, undefined, {
      externalConfigChanged,
    })
  } catch (error) {
    if (error instanceof AgentRequestError && error.kind === 'auth_required') {
      if (await host.checkProxyUnreachable?.(slot.id, error)) {
        slot.proxySuppressedAuth = true
        if (options?.strict) throw new HostError('agent_error', error.message)
        return null
      }
      if (
        slot.runtime !== runtime ||
        noteDroidRuntimeAuthState(host, slot, 'unauthenticated') === 'stale'
      ) {
        return null
      }
      const fallback = await importDroidCustomModels(host, slot, log)
      if (fallback) return fallback
      host.authRequired?.(slot.id, { error })
      return null
    }
    host.noteNetworkError?.(slot.id, error)
    throw error
  }
  if (slot.runtime !== runtime || isDroidRuntimeKeyStale(host, slot)) return null
  if (!config) {
    if (options?.strict) {
      throw new HostError(
        'agent_unavailable',
        t('agent.noOptions', {
          agent: slot.def.name,
          seconds: String((host.timings?.optionsMs ?? 15_000) / 1000),
        }),
      )
    }
    return null
  }
  if (config.length > 0) {
    const observedFp = slot.droidObservedSettingsFp
    const observedSettings = slot.droidParsedSettings
    const capturedSeq = slot.droidCatalogSeq
    await applyObservedDroidOptionsSerial(
      host,
      slot,
      config,
      observedFp,
      observedSettings,
      capturedSeq,
    )
  }
  return config
}

async function applyObservedDroidOptionsSerial(
  host: DroidConfigSyncHost,
  slot: Slot,
  config: readonly ConfigOption[] | undefined,
  observedFp: string | null,
  observedSettings: ParsedDroidSettings | null,
  capturedSeq: number,
): Promise<void> {
  await enqueueDroidSlotOp(slot, async () => {
    // Discard stale queued observations when a queued settings sync already installed a newer
    // catalog, keeping applied IDs and fingerprint tied to that catalog.
    if (slot.droidCatalogSeq !== capturedSeq) {
      return
    }
    slot.droidOptionsReadAt = Date.now()
    const effectiveConfig = config ?? host.hooks().optionsMeta?.(slot.id)?.config
    if (
      isCustomModelsAccount(slot.account) &&
      effectiveConfig &&
      configHasOfficialDroidModels(slot, effectiveConfig)
    ) {
      slot.account = null
      host.emit(slot)
    }
    let appliedSettings = observedSettings
    const [settingsFp, runtimeInfo] = await Promise.all([
      observedFp !== null
        ? Promise.resolve(observedFp)
        : readDroidSettings(droidConfigOptions(host, slot)).then((r) => {
            if (!r.error) {
              appliedSettings = r.settings
              slot.droidParsedSettings = r.settings
              slot.droidCustomModelsCount = r.settings.customModels.length
              return r.fingerprint
            }
            return formatObservedSettingsFp(r.fingerprint, true)
          }),
      host.computeRuntimeFingerprint
        ? host.computeRuntimeFingerprint(slot)
        : Promise.resolve({ fingerprint: null, binaryMtimeMs: 0 }),
    ])
    const nextCustomIds = new Set(appliedSettings?.customModels.map((m) => m.id) ?? [])
    slot.droidAppliedCustomIds = nextCustomIds
    const fp =
      droidPlanFlag(host, slot) === false && slot.droidCustomModelsCount > 0
        ? formatDroidCustomFingerprint(settingsFp)
        : formatDroidLiveFingerprint(settingsFp, runtimeInfo.fingerprint, nextCustomIds)
    slot.droidConfigFingerprint = fp
    host.hooks().optionsFingerprintSeen?.(slot.id, fp)
  })
}

export function recordObservedDroidOptions(host: DroidConfigSyncHost, slot: Slot): Promise<void> {
  const observedFp = slot.droidObservedSettingsFp
  const observedSettings = slot.droidParsedSettings
  const capturedSeq = slot.droidCatalogSeq
  return applyObservedDroidOptionsSerial(
    host,
    slot,
    undefined,
    observedFp,
    observedSettings,
    capturedSeq,
  )
}

export function createDroidSyncHost<
  H extends Omit<DroidConfigSyncHost, 'signedOut' | 'computeRuntimeFingerprint'> & {
    stopped(): boolean
    isDisabled(id: AgentId): boolean
    scheduleOptionsRefresh(slot: Slot): void
    readOptions(id: AgentId): Promise<unknown>
  },
>(
  host: H,
  signedOut: DroidConfigSyncHost['signedOut'],
  computeRuntimeFingerprint?: DroidConfigSyncHost['computeRuntimeFingerprint'],
): H & DroidConfigSyncHost {
  return {
    ...host,
    signedOut,
    scheduleOptionsRefresh: (s: Slot) => {
      if (host.stopped() || host.isDisabled(s.id)) return
      if (s.runtime || s.starting) host.scheduleOptionsRefresh(s)
      else if (!s.optionsRun && !s.firstOptionsRun) void host.readOptions(s.id)
    },
    computeRuntimeFingerprint,
  }
}

export interface ApplyVendorUsageOptions {
  skipOptionsRefresh?: boolean
  dropLimits?: boolean
  droidRead?: DroidLimitsReadGuard
}

export function droidStoredSignInContext(
  host: Pick<
    DroidConfigSyncHost,
    'deps' | 'openCodeEnv' | 'openCodeHome' | 'chosenFolder' | 'hooks'
  > & {
    deps: { env: { agentEnv(id: AgentId): Env }; homeDir?: string }
  },
  slot: Slot,
): {
  place: {
    env: Env
    home: string
    hasKnownPlan?: boolean
    chosenConfigDir?: string | null
  }
  droidRead: DroidLimitsReadGuard | undefined
  applyOptions: ApplyVendorUsageOptions | undefined
  keyChanged: () => boolean
} {
  const isDroid = slot.def.id === 'droid'
  const droidRead = captureDroidLimitsRead(host, slot)
  const env = isDroid ? host.openCodeEnv(slot) : host.deps.env.agentEnv(slot.id)
  const home = isDroid ? host.openCodeHome(env) : (host.deps.homeDir ?? os.homedir())
  const place = isDroid
    ? {
        env,
        home,
        hasKnownPlan: hasDroidPlan(slot) || hasCachedOfficialDroidModels(host, slot),
        chosenConfigDir: host.chosenFolder(slot),
      }
    : { env, home }
  return {
    place,
    droidRead,
    applyOptions: droidRead ? { droidRead } : undefined,
    keyChanged: () => droidKeyChangedSince(host, slot, droidRead),
  }
}

export function createDroidLimitsFacade<
  H extends Omit<DroidConfigSyncHost, 'signedOut' | 'computeRuntimeFingerprint'> & {
    stopped(): boolean
    isDisabled(id: AgentId): boolean
    scheduleOptionsRefresh(slot: Slot): void
    readOptions(id: AgentId): Promise<unknown>
    guardAuthFlip(
      slot: Slot,
      apply: () => void,
      options?: { error?: unknown; localOnly?: boolean },
    ): void
    readInHiddenSession(
      slot: Slot,
      runtime: AgentRuntime,
      log: (message: string) => void,
      folder: string | undefined,
      options?: { externalConfigChanged?: boolean },
    ): Promise<ConfigOption[] | null>
  },
>(
  getHost: () => H,
  deps: {
    signedOut: DroidConfigSyncHost['signedOut']
    refreshLimits: (id: AgentId, options?: { force?: boolean }) => Promise<unknown>
    resetLimitsBackoff: (slot: Slot) => void
  },
) {
  const syncHost = (compute?: DroidConfigSyncHost['computeRuntimeFingerprint']) =>
    createDroidSyncHost(getHost(), deps.signedOut, compute)
  const syncLocalConfig = (
    slot: Slot,
    options?: { stopIdleOnChange?: boolean; resetConfigDir?: boolean },
  ) => syncDroidLocalConfig(syncHost(), slot, options)

  return {
    hasPlan: (slot: Slot): boolean => hasDroidPlan(slot),
    hasFactoryKey: (slot: Slot): boolean => hasDroidFactoryEnvKey(getHost(), slot),
    isRuntimeKeyStale: (slot: Slot): boolean => isDroidRuntimeKeyStale(getHost(), slot),
    isStaleRuntime: (slot: Slot, runtime: AgentRuntime): boolean =>
      slot.def.id === 'droid' &&
      (slot.runtime !== runtime || isDroidRuntimeKeyStale(getHost(), slot)),
    noteRuntimeStarted: (slot: Slot, env: Env) => noteDroidRuntimeStarted(getHost(), slot, env),
    noteAuthenticated: (slot: Slot) => noteDroidAuthenticated(syncHost(), slot),
    accountForStatus: (account: AgentAccount | null) => droidAccountForStatus(account),
    appendFallbackAuthMethods: (slot: Slot, authMethods: AgentAuthMethod[], runnable: boolean) =>
      appendDroidFallbackAuthMethods(slot, authMethods, runnable),
    resetCredentials: (slot: Slot, options?: { logout?: boolean }) =>
      resetDroidCredentials(getHost(), slot, options),
    onLogout: (slot: Slot) => syncLocalConfig(slot),
    recordObservedOptions: (
      slot: Slot,
      compute?: DroidConfigSyncHost['computeRuntimeFingerprint'],
    ) => recordObservedDroidOptions(syncHost(compute), slot),
    planFlag: (slot: Slot): boolean | null => droidPlanFlag(getHost(), slot),
    configOptions: (slot: Slot) => droidConfigOptions(getHost(), slot),
    hooks: (slot: Slot) => droidConnectionHooks(getHost(), slot),
    onEnvChanged: async (slot: Slot): Promise<void> => {
      await syncLocalConfig(slot)
      if (hasDroidFactoryEnvKey(getHost(), slot))
        void deps.refreshLimits(slot.id, { force: true }).catch(() => {})
    },
    syncDetected: async (slots: Iterable<Slot>, has: (id: AgentId) => boolean): Promise<void> => {
      for (const slot of slots) {
        if (has(slot.id)) await syncLocalConfig(slot)
      }
    },
    noteAuthState: (slot: Slot, state: Parameters<typeof noteDroidRuntimeAuthState>[2]) =>
      noteDroidRuntimeAuthState(syncHost(), slot, state),
    handleAuthState: (
      slot: Slot,
      generation: number,
      state: 'authenticated' | 'unauthenticated' | 'not_required' | 'unknown',
    ): void => {
      const host = getHost()
      if (slot.runGeneration !== generation) return
      const onIdentityChange = (before: ReturnType<typeof accountSnapshot>) => {
        if (accountIdentityChanged(before, accountSnapshot(slot))) {
          deps.resetLimitsBackoff(slot)
          void host.hooks().accountChanged(slot.id)
        }
      }
      if (state === 'authenticated' || state === 'not_required') {
        const before = accountSnapshot(slot)
        const droidAuth = noteDroidRuntimeAuthState(syncHost(), slot, state)
        if (droidAuth === 'stale') return
        slot.proxyAuthGuardSeq++
        slot.proxySuppressedAuth = false
        slot.signIn = 'signed-in'
        slot.credentialExpired = false
        host.emit(slot)
        onIdentityChange(before)
        if (droidAuth === true) host.scheduleOptionsRefresh(slot)
        return
      }
      if (state === 'unauthenticated') {
        host.guardAuthFlip(slot, () => {
          if (slot.runGeneration !== generation) return
          const before = accountSnapshot(slot)
          const droidAuth = noteDroidRuntimeAuthState(syncHost(), slot, state)
          if (droidAuth === 'stale') return
          if (droidAuth !== true) {
            slot.signIn = 'required'
            slot.account = null
            host.emit(slot)
          }
          onIdentityChange(before)
        })
      }
    },
    inspectConfig: (slot: Slot, compute?: DroidConfigSyncHost['computeRuntimeFingerprint']) =>
      inspectDroidConfig(syncHost(compute), slot),
    importCustomModels: (slot: Slot, log: (message: string) => void) =>
      importDroidCustomModels(syncHost(), slot, log),
    syncLocalConfig,
    probeOptions: (
      slot: Slot,
      runtime: AgentRuntime,
      log: (message: string) => void,
      externalChanged: boolean,
      compute?: DroidConfigSyncHost['computeRuntimeFingerprint'],
      options?: { strict?: boolean },
    ) => probeDroidRuntimeOptions(syncHost(compute), slot, runtime, log, externalChanged, options),
    afterVendorUsage: (
      slot: Slot,
      usage: Pick<VendorUsage, 'authoritativeEmpty' | 'billingQueried'>,
      prevFlag: boolean | null,
      droidRead?: DroidLimitsReadGuard,
    ): void => {
      if (slot.def.id !== 'droid') return
      const hasUsage = slot.limits.size > 0 || slot.balances.length > 0
      void noteDroidUsageApplied(syncHost(), slot, usage, hasUsage, droidRead, prevFlag)
    },
  }
}
