// Per-harness model-options freshness policies used across first read, background refresh,
// staleness checks, external config sync, and live-session observation recording. Harnesses with
// no custom policy default to `GENERIC_OPTIONS_FRESHNESS`.

import type { ConfigOption } from '@shared/thread'
import { validAgyModelChoices } from '../acp/agy-model'
import { readDroidSettings } from '../acp/droid-config'
import { fingerprintHermesConfig } from '../acp/hermes-config'
import { hasModelOption } from '../agent-options'
import type { AgentDefinition } from '../catalog'
import { antigravityLimitsExpectMultipleModels } from '../vendor-usage/antigravity'
import { fingerprintZCodeProviderConfig } from '../zcode/credentials'
import type { ConfigWatch, ConfigWatchHost } from './config-watch'
import { formatDroidCustomFingerprint, formatDroidLiveFingerprint } from './droid-config-sync'
import { agentError } from './errors'
import { activeSessionCount, busySessionCount, liveSessionCount } from './hidden-activity'
import type { ModelListCheck } from './model-lists'
import type {
  ClaudeConfigCheck,
  CodexConfigCheck,
  GenericOptionsCheck,
  OpenCodeConfigCheck,
  Slot,
} from './slot'

export interface OptionsFreshnessContext {
  readonly watch: ConfigWatch
  readonly host: ConfigWatchHost
}

export interface OptionsFreshnessCheck {
  readonly needsRead: boolean
  readonly externalConfigChanged?: boolean
  readonly list?: ModelListCheck
}

export type OptionsFreshnessMode = 'first' | 'background'

export type OptionsFreshnessUnreadReason =
  'start_failed' | 'unsupported' | 'auth_required' | 'empty' | 'error_or_null'

export interface OptionsFreshness<Check extends OptionsFreshnessCheck = OptionsFreshnessCheck> {
  /** Keeps remembered user choices when reading in Kettu's default reports directory. */
  readonly keepDefaultFolderChoices?: boolean
  /** Skips background stale refresh while sessions are busy. */
  readonly skipBackgroundWhenBusy?: boolean
  /** Throttles background stale refresh through the bounded slot queue even while running. */
  readonly queueBackgroundWhenRunning?: boolean
  /** Re-reads stale options after a non-reportsAccount account refresh. */
  readonly refreshAfterAccountCheck?: boolean
  /** True when a manual `refreshOptions` call verified freshness without bumping `observedAt`. */
  readonly manualRefreshRead?: (
    ctx: OptionsFreshnessContext,
    slot: Slot,
    askedAt: number,
  ) => boolean

  /** Direct first-read path for harnesses that read models outside a hidden session. */
  readonly readFirst?: (
    ctx: OptionsFreshnessContext,
    slot: Slot,
    options: { force: boolean; known: () => boolean; log: (message: string) => void },
  ) => Promise<void>
  /** Direct background/config read path for harnesses that read models outside a hidden session. */
  readonly readBackground?: (
    ctx: OptionsFreshnessContext,
    slot: Slot,
    options: { start: boolean; log: (message: string) => void },
  ) => Promise<ConfigOption[] | null>

  /** Inspects external config, binary, or age freshness before starting or probing. */
  readonly inspect?: (
    ctx: OptionsFreshnessContext,
    slot: Slot,
    folder: string | undefined,
  ) => Promise<Check>
  /** Re-inspects after `ensureReady` settles during `readFirstOptions` when needed. */
  readonly reinspectAfterStart?: (
    ctx: OptionsFreshnessContext,
    slot: Slot,
    check: Check,
  ) => Promise<Check>
  /**
   * Aligns a running process with external config changes before reading options.
   * Returning `'defer'` aborts a background refresh until active work settles.
   */
  readonly reconcile?: (
    ctx: OptionsFreshnessContext,
    slot: Slot,
    folder: string | undefined,
    check: Check,
    options: { mode: OptionsFreshnessMode; start: boolean },
  ) => Promise<'continue' | 'defer'>
  /** Records that fresh options were successfully observed from a hidden session read. */
  readonly record?: (
    ctx: OptionsFreshnessContext,
    slot: Slot,
    folder: string | undefined,
    check: Check | null,
    config: readonly ConfigOption[],
  ) => Promise<void> | void
  /** Notes that a hidden-session read failed, was unsupported, or returned no options. */
  readonly unread?: (
    ctx: OptionsFreshnessContext,
    slot: Slot,
    check: Check | null,
    reason: OptionsFreshnessUnreadReason,
    mode: OptionsFreshnessMode,
  ) => Promise<void> | void

  /** Returns whether `slot`'s cached model options are currently stale. */
  readonly isStale: (
    ctx: OptionsFreshnessContext,
    slot: Slot,
    folder: string | undefined,
  ) => Promise<boolean>
  /** Reconciles a running process with external config changes before creating/reusing a session. */
  readonly syncExternal?: (
    ctx: OptionsFreshnessContext,
    slot: Slot,
    folder: string | undefined,
  ) => Promise<boolean>
  /** Records external config or runtime fingerprints after a live session observed options. */
  readonly noteObserved: (
    ctx: OptionsFreshnessContext,
    slot: Slot,
    folder: string | undefined,
  ) => Promise<void>
}

/**
 * Erases a harness's concrete `Check` type into the shared `OptionsFreshness` contract without
 * losing static type checking inside each harness's policy implementation.
 */
function defineOptionsFreshness<Check extends OptionsFreshnessCheck>(
  policy: OptionsFreshness<Check>,
): OptionsFreshness {
  return {
    keepDefaultFolderChoices: policy.keepDefaultFolderChoices,
    skipBackgroundWhenBusy: policy.skipBackgroundWhenBusy,
    queueBackgroundWhenRunning: policy.queueBackgroundWhenRunning,
    refreshAfterAccountCheck: policy.refreshAfterAccountCheck,
    manualRefreshRead: policy.manualRefreshRead,
    readFirst: policy.readFirst,
    readBackground: policy.readBackground,
    inspect: policy.inspect,
    reinspectAfterStart: policy.reinspectAfterStart
      ? (ctx, slot, check) => policy.reinspectAfterStart!(ctx, slot, check as Check)
      : undefined,
    reconcile: policy.reconcile
      ? (ctx, slot, folder, check, options) =>
          policy.reconcile!(ctx, slot, folder, check as Check, options)
      : undefined,
    record: policy.record
      ? (ctx, slot, folder, check, config) =>
          policy.record!(ctx, slot, folder, check as Check | null, config)
      : undefined,
    unread: policy.unread
      ? (ctx, slot, check, reason, mode) =>
          policy.unread!(ctx, slot, check as Check | null, reason, mode)
      : undefined,
    isStale: policy.isStale,
    syncExternal: policy.syncExternal,
    noteObserved: policy.noteObserved,
  }
}

type GenericFreshnessCheck = GenericOptionsCheck & OptionsFreshnessCheck

/** Shared `ModelLists.unread` handling for external-config-watched harnesses. */
function markConfigListUnread(
  ctx: OptionsFreshnessContext,
  slot: Slot,
  check: OptionsFreshnessCheck | null,
  reason: OptionsFreshnessUnreadReason,
  mode: OptionsFreshnessMode,
): void {
  if (reason === 'unsupported') {
    if (mode === 'background') ctx.watch.lists.unread(slot, check?.list, true)
    return
  }
  if (reason === 'empty' && mode === 'first') return
  ctx.watch.lists.unread(slot, check?.list)
}

/** Default binary/adapter/age freshness policy for harnesses without special config watching. */
export const GENERIC_OPTIONS_FRESHNESS: OptionsFreshness =
  defineOptionsFreshness<GenericFreshnessCheck>({
    keepDefaultFolderChoices: true,
    skipBackgroundWhenBusy: true,
    queueBackgroundWhenRunning: true,
    refreshAfterAccountCheck: true,
    async inspect({ watch }, slot) {
      const check = await watch.inspectGenericOptions(slot)
      return { ...check, needsRead: check.stale }
    },
    async reinspectAfterStart({ watch, host }, slot, check) {
      if (!check.needsRead || !host.hooks().optionsKnown(slot.id)) return check
      const next = await watch.inspectGenericOptions(slot)
      return { ...next, needsRead: next.stale }
    },
    async record({ watch }, slot, _folder, check, config) {
      const healthyModels =
        hasModelOption(config) &&
        !(
          slot.def.id === 'antigravity' &&
          antigravityLimitsExpectMultipleModels([...slot.limits.values()]) &&
          validAgyModelChoices(config).length <= 1
        )
      await watch.recordGenericOptionsObserved(slot, check, healthyModels)
    },
    async unread({ watch }, slot, check, reason) {
      if (reason === 'unsupported') {
        if (!check) return
        const current = await watch.computeGenericOptionsFingerprint(slot)
        slot.genericOptionsUnsupportedFingerprint = current.fingerprint ?? check.fingerprint
        return
      }
      if (reason === 'auth_required') return
      if (check?.needsRead) {
        watch.genericOptionsUnread(slot, check.fingerprint)
      }
    },
    async isStale({ watch }, slot) {
      return (await watch.inspectGenericOptions(slot)).stale
    },
    async noteObserved({ watch, host }, slot) {
      const hasModel = host.hooks().optionsMeta?.(slot.id)?.hasModelOption !== false
      await watch.recordGenericOptionsObserved(slot, null, hasModel)
    },
  })

export const OPENCODE_OPTIONS_FRESHNESS: OptionsFreshness =
  defineOptionsFreshness<OpenCodeConfigCheck>({
    inspect: ({ watch }, slot, folder) => watch.inspectOpenCodeConfig(slot, folder),
    async reconcile({ watch }, slot, folder, check) {
      await watch.reconcileOpenCodeRuntime(slot, folder, check)
      return 'continue'
    },
    record({ watch }, slot, folder, check) {
      watch.recordOpenCodeOptionsObserved(slot, folder, check)
    },
    unread: markConfigListUnread,
    async isStale({ watch, host }, slot, folder) {
      if (!slot.runtime) {
        if (slot.h.detection === null) await host.detectAll()
        if (slot.h.detection?.state !== 'available' || !slot.h.detection.spec) return false
        if (!host.hooks().optionsKnown(slot.id) && !slot.openCodeOptionsDirty) return false
      }
      const check = await watch.inspectOpenCodeConfig(slot, folder)
      if (!check.needsRead) return false
      const activeCount = activeSessionCount(slot, host.hooks())
      if (slot.runtime && activeCount > 0 && slot.openCodeProbedFingerprint === check.probeKey) {
        return false
      }
      return true
    },
    async syncExternal({ watch }, slot, folder) {
      const check = await watch.inspectOpenCodeConfig(slot, folder)
      await watch.reconcileOpenCodeRuntime(slot, folder, check)
      return check.stale
    },
    async noteObserved({ watch }, slot, folder) {
      const check = await watch.inspectOpenCodeConfig(slot, folder)
      if (slot.openCodeRestartPending || (slot.runtime && check.runtimeStale)) {
        slot.openCodeRestartPending = true
        slot.openCodeProbedFingerprint = check.probeKey
        return
      }
      watch.recordOpenCodeOptionsObserved(slot, folder, check)
    },
  })

type CodexFreshnessCheck = CodexConfigCheck & OptionsFreshnessCheck

export const CODEX_OPTIONS_FRESHNESS: OptionsFreshness =
  defineOptionsFreshness<CodexFreshnessCheck>({
    async inspect({ watch }, slot) {
      const check = await watch.inspectCodexConfig(slot)
      return { ...check, externalConfigChanged: check.stale }
    },
    async reconcile({ watch }, slot, _folder, check) {
      await watch.reconcileCodexRuntime(slot, check)
      return 'continue'
    },
    record({ watch }, slot, _folder, check) {
      watch.recordCodexOptionsObserved(slot, check)
    },
    unread: markConfigListUnread,
    async isStale({ watch, host }, slot) {
      if (!slot.runtime) {
        if (slot.h.detection === null) await host.detectAll()
        if (slot.h.detection?.state !== 'available' || !slot.h.detection.spec) return false
        if (!host.hooks().optionsKnown(slot.id) && !slot.codexOptionsDirty) return false
      }
      const check = await watch.inspectCodexConfig(slot)
      if (!check.needsRead) return false
      const busyCount = busySessionCount(slot, host.hooks())
      if (slot.runtime && busyCount > 0 && slot.codexProbedFingerprint === check.probeKey) {
        return false
      }
      return true
    },
    async syncExternal({ watch }, slot) {
      const check = await watch.inspectCodexConfig(slot)
      await watch.reconcileCodexRuntime(slot, check)
      return check.stale
    },
    async noteObserved({ watch }, slot) {
      const check = await watch.inspectCodexConfig(slot)
      if (slot.codexRestartPending || (slot.runtime && check.runtimeStale)) {
        slot.codexRestartPending = true
        slot.codexProbedFingerprint = check.probeKey
        return
      }
      watch.recordCodexOptionsObserved(slot, check)
    },
  })

export const CLAUDE_OPTIONS_FRESHNESS: OptionsFreshness = defineOptionsFreshness<ClaudeConfigCheck>(
  {
    inspect: ({ watch }, slot, folder) => watch.inspectClaudeConfig(slot, folder),
    async reconcile({ watch, host }, slot, _folder, check, { mode, start }) {
      await watch.reconcileClaudeRuntime(slot, check)
      if (mode === 'background') {
        const busyCount = busySessionCount(slot, host.hooks())
        if (slot.runtime && busyCount > 0 && !start) {
          // Defer background refresh while turns are busy so running sessions are not disrupted.
          slot.claudeRefreshPending = true
          slot.claudeProbedFingerprint = check.probeKey
          return 'defer'
        }
      }
      return 'continue'
    },
    record({ watch }, slot, folder, check) {
      watch.recordClaudeOptionsObserved(slot, folder, check)
    },
    unread: markConfigListUnread,
    async isStale({ watch, host }, slot, folder) {
      if (!slot.runtime) {
        if (slot.h.detection === null) await host.detectAll()
        if (slot.h.detection?.state !== 'available' || !slot.h.detection.spec) return false
        if (!host.hooks().optionsKnown(slot.id) && !slot.claudeOptionsDirty) return false
      }
      const check = await watch.inspectClaudeConfig(slot, folder)
      if (!check.needsRead) return false
      const busyCount = busySessionCount(slot, host.hooks())
      if (slot.runtime && busyCount > 0 && slot.claudeProbedFingerprint === check.probeKey) {
        return false
      }
      const activeCount = activeSessionCount(slot, host.hooks())
      if (
        slot.runtime &&
        check.runtimeConfigDirChanged &&
        activeCount > 0 &&
        slot.claudeProbedFingerprint === check.probeKey
      ) {
        return false
      }
      return true
    },
    async syncExternal({ watch }, slot, folder) {
      const check = await watch.inspectClaudeConfig(slot, folder)
      if (!check.stale) return false
      await watch.reconcileClaudeRuntime(slot, check)
      return true
    },
    async noteObserved({ watch }, slot, folder) {
      const check = await watch.inspectClaudeConfig(slot, folder)
      if (slot.claudeRestartPending || (slot.runtime && check.runtimeConfigDirChanged)) {
        slot.claudeRestartPending = true
        slot.claudeProbedFingerprint = check.probeKey
        return
      }
      watch.recordClaudeOptionsObserved(slot, folder, check)
    },
  },
)

export const CURSOR_OPTIONS_FRESHNESS: OptionsFreshness = {
  manualRefreshRead: ({ watch }, slot, askedAt) => watch.cursor.comparedSince(slot, askedAt),
  async readFirst({ watch, host }, slot, { force, known, log }) {
    if (slot.h.detection === null) await host.detectAll()
    await host.afterOpenings(slot)
    await slot.limitsRun?.catch(() => {})
    await slot.optionsRun?.catch(() => {})
    if ((!force && !(await watch.cursor.due(slot))) || slot.signIn === 'required') return
    if (!slot.runtime && !(slot.h.detection?.state === 'available' && slot.h.detection.spec)) {
      await host.ensureReady(slot.id)
      if (known() || (slot.signIn as string) === 'required') return
    }
    await watch.cursor.read(slot, log, { strict: true })
  },
  async readBackground({ watch, host }, slot, { start, log }) {
    if (slot.h.detection === null) await host.detectAll()
    if (!(await watch.cursor.due(slot))) return null
    const hasSpec = slot.h.detection?.state === 'available' && Boolean(slot.h.detection.spec)
    if (!hasSpec && !slot.runtime) {
      if (!start) return null
      await host.ensureReady(slot.id)
      if (!(await watch.cursor.due(slot)) || (slot.signIn as string) === 'required') return null
    }
    return await watch.cursor.read(slot, log, { strict: false })
  },
  async isStale({ watch, host }, slot) {
    if (!host.hooks().optionsKnown(slot.id)) return false
    if (slot.h.detection === null) await host.detectAll()
    if (slot.h.detection?.state !== 'available' || !slot.h.detection.spec) return false
    return await watch.cursor.due(slot)
  },
  async noteObserved({ watch }, slot) {
    watch.lists.observed(slot, await watch.lists.check(slot))
  },
}

export const HERMES_OPTIONS_FRESHNESS: OptionsFreshness = {
  refreshAfterAccountCheck: true,
  manualRefreshRead: ({ host }, slot) => host.hooks().optionsKnown(slot.id),
  async readFirst({ host }, slot, { log }) {
    await host.afterOpenings(slot)
    await slot.limitsRun?.catch(() => {})
    await slot.optionsRun?.catch(() => {})
    if (slot.signIn === 'required') return
    const stale = await host.usageLimits.hasStaleHermesConfig(slot)
    if (host.hooks().optionsKnown(slot.id) && !stale) return
    await host.usageLimits.readHermesConfigModels(slot, log)
  },
  async readBackground({ host }, slot, { start, log }) {
    const stale = await host.usageLimits.hasStaleHermesConfig(slot)
    if (!start && host.hooks().optionsKnown(slot.id) && !stale) return null
    return await host.usageLimits.readHermesConfigModels(slot, log)
  },
  isStale: ({ host }, slot) => host.usageLimits.hasStaleHermesConfig(slot),
  async syncExternal({ host }, slot) {
    const stale = await host.usageLimits.hasStaleHermesConfig(slot)
    if (!stale) return false
    const log = (message: string): void =>
      host.deps.diagnostics.log('warn', `${slot.name}: ${message}`)
    await host.usageLimits.readHermesConfigModels(slot, log)
    if (slot.runtime && liveSessionCount(slot, host.hooks()) === 0) {
      await host.stopProcess(slot)
    }
    return true
  },
  async noteObserved({ host }, slot) {
    const fingerprint = await fingerprintHermesConfig(host.usageLimits.hermesConfigOptions(slot))
    slot.hermesConfigFingerprint = fingerprint
    host.hooks().optionsFingerprintSeen?.(slot.id, fingerprint)
  },
}

export const DROID_OPTIONS_FRESHNESS: OptionsFreshness = {
  skipBackgroundWhenBusy: true,
  refreshAfterAccountCheck: true,
  manualRefreshRead: (_ctx, slot, askedAt) => slot.droidOptionsReadAt >= askedAt,
  async readFirst({ watch, host }, slot, { force, known, log }) {
    if (slot.h.detection === null) await host.detectAll()
    await host.afterOpenings(slot)
    await slot.limitsRun?.catch(() => {})
    await slot.optionsRun?.catch(() => {})
    const computeRuntime = (s: Slot) => watch.computeGenericOptionsFingerprint(s)
    let check = await host.usageLimits.inspectDroidConfig(slot, computeRuntime)
    if (!check.available) return
    const hasFactoryKey = host.usageLimits.hasDroidFactoryKey(slot)
    if ((check.planState === 'unknown' || force) && hasFactoryKey) {
      await host.usageLimits
        .refreshLimits(slot.id, force ? { force: true } : undefined)
        .catch(() => {})
      check = await host.usageLimits.inspectDroidConfig(slot, computeRuntime)
    } else if (force && slot.droidNoPlanConfirmed && slot.droidConfirmedNoPlanKey === '') {
      slot.droidNoPlanConfirmed = false
      slot.droidConfirmedNoPlanKey = null
      check = await host.usageLimits.inspectDroidConfig(slot, computeRuntime)
    }
    if (
      check.planState === 'no-plan' &&
      check.hasCustomModels &&
      (!force || (hasFactoryKey && slot.droidNoPlanConfirmed))
    ) {
      if (!known() || check.stale || force) {
        await host.usageLimits.importDroidCustomModels(slot, log)
      }
      return
    }
    if (!force && slot.signIn === 'required') return
    if (!force && known() && !check.stale) return
    const putBack = watch.beforeOptionsStart(slot)
    const runtime =
      slot.runtime ??
      (await host.ensureReady(slot.id).catch((error: unknown) => {
        if (known()) {
          putBack()
          watch.genericOptionsUnread(slot, check.fingerprint)
        }
        throw error
      }))
    const afterStart = await host.usageLimits.inspectDroidConfig(slot, computeRuntime)
    if (
      slot.droidNoPlanConfirmed &&
      afterStart.planState === 'no-plan' &&
      afterStart.hasCustomModels
    ) {
      if (force || !known() || afterStart.stale) {
        await host.usageLimits.importDroidCustomModels(slot, log)
      }
      watch.forgetOptionsFailures(slot)
      return
    }
    if ((slot.signIn as string) === 'required') return
    if (!runtime.connection.unpromptedSessions) {
      slot.genericOptionsUnsupportedFingerprint = afterStart.fingerprint
      await watch.readInitOrMarkUnread(slot, runtime, undefined, null, 'first')
      return
    }
    let read: ConfigOption[] | null
    try {
      read = await host.usageLimits.probeDroidOptions(
        slot,
        runtime,
        log,
        force || afterStart.stale,
        computeRuntime,
        { strict: true },
      )
    } catch (error) {
      watch.genericOptionsUnread(slot, afterStart.fingerprint)
      throw agentError(error)
    }
    if (read && read.length > 0 && hasModelOption(read)) {
      watch.forgetOptionsFailures(slot)
    } else {
      watch.genericOptionsUnread(slot, afterStart.fingerprint)
    }
  },
  async readBackground({ watch, host }, slot, { start, log }) {
    if (slot.h.detection === null) await host.detectAll()
    const computeRuntime = (s: Slot) => watch.computeGenericOptionsFingerprint(s)
    let check = await host.usageLimits.inspectDroidConfig(slot, computeRuntime)
    if (!check.available) return null
    if (check.planState === 'unknown' && host.usageLimits.hasDroidFactoryKey(slot)) {
      await host.usageLimits.refreshLimits(slot.id).catch(() => {})
      check = await host.usageLimits.inspectDroidConfig(slot, computeRuntime)
    }
    if (check.planState === 'no-plan' && check.hasCustomModels) {
      if (!start && host.hooks().optionsKnown(slot.id) && !check.stale) return null
      const imported = await host.usageLimits.importDroidCustomModels(slot, log)
      if (imported) watch.forgetOptionsFailures(slot)
      return imported
    }
    if (slot.signIn === 'required') return null
    if (!start && host.hooks().optionsKnown(slot.id) && !check.stale) return null
    const wasRunning = Boolean(slot.runtime)
    const shouldStart =
      start ||
      check.stale ||
      (!host.hooks().optionsKnown(slot.id) && check.planState === 'has-plan')
    const autoStarted = shouldStart && !start && !wasRunning
    const putBack = watch.beforeOptionsStart(slot)
    try {
      const runtime = shouldStart ? await host.ensureReady(slot.id) : slot.runtime
      const afterStart = await host.usageLimits.inspectDroidConfig(slot, computeRuntime)
      if (afterStart.planState === 'no-plan' && afterStart.hasCustomModels) {
        const imported = await host.usageLimits.importDroidCustomModels(slot, log)
        if (imported) watch.forgetOptionsFailures(slot)
        return imported
      }
      if (!runtime || (slot.signIn as string) === 'required') return null
      if (!runtime.connection.unpromptedSessions) {
        slot.genericOptionsUnsupportedFingerprint = afterStart.fingerprint
        return await watch.readInitOrMarkUnread(slot, runtime, undefined, null, 'background')
      }
      const config = await host.usageLimits.probeDroidOptions(
        slot,
        runtime,
        log,
        afterStart.stale,
        computeRuntime,
      )
      if (config && config.length > 0 && hasModelOption(config)) {
        watch.forgetOptionsFailures(slot)
      } else {
        watch.genericOptionsUnread(slot, afterStart.fingerprint)
      }
      return config
    } catch (error) {
      watch.genericOptionsUnread(slot, check.fingerprint)
      if (autoStarted) putBack()
      throw error
    } finally {
      if (
        autoStarted &&
        !wasRunning &&
        slot.runtime &&
        liveSessionCount(slot, host.hooks()) === 0
      ) {
        host.sessionsChanged(slot.id)
      }
    }
  },
  async isStale({ watch, host }, slot) {
    if (slot.h.detection === null) await host.detectAll()
    const check = await host.usageLimits.inspectDroidConfig(slot, (s) =>
      watch.computeGenericOptionsFingerprint(s),
    )
    return check.available && check.stale
  },
  async syncExternal({ watch, host }, slot) {
    const check = await host.usageLimits.inspectDroidConfig(slot, (s) =>
      watch.computeGenericOptionsFingerprint(s),
    )
    if (!check.available || !check.stale) return false
    if (check.planState === 'no-plan') {
      await host.usageLimits.syncDroidLocalConfig(slot, { stopIdleOnChange: true })
      return true
    }
    if (slot.runtime && liveSessionCount(slot, host.hooks()) === 0) {
      await host.stopProcess(slot)
    }
    return true
  },
  async noteObserved({ watch, host }, slot) {
    const [settingsFp, runtimeInfo] = await Promise.all([
      slot.droidObservedSettingsFp !== null
        ? Promise.resolve(slot.droidObservedSettingsFp)
        : readDroidSettings(host.usageLimits.droidConfigOptions(slot)).then((r) => {
            if (!r.error) {
              slot.droidParsedSettings = r.settings
              slot.droidCustomModelsCount = r.settings.customModels.length
            }
            return r.fingerprint
          }),
      watch.computeGenericOptionsFingerprint(slot),
    ])
    if (slot.droidParsedSettings && slot.droidParsedSettings.customModels.length > 0) {
      slot.droidAppliedCustomIds = new Set([
        ...slot.droidAppliedCustomIds,
        ...slot.droidParsedSettings.customModels.map((m) => m.id),
      ])
    }
    const fingerprint =
      host.usageLimits.droidPlanFlag(slot) === false && slot.droidCustomModelsCount > 0
        ? formatDroidCustomFingerprint(settingsFp)
        : formatDroidLiveFingerprint(
            settingsFp,
            runtimeInfo.fingerprint,
            slot.droidAppliedCustomIds,
          )
    slot.droidConfigFingerprint = fingerprint
    host.hooks().optionsFingerprintSeen?.(slot.id, fingerprint)
  },
}

export const ZCODE_OPTIONS_FRESHNESS: OptionsFreshness = {
  manualRefreshRead: ({ host }, slot) => host.hooks().optionsKnown(slot.id),
  async readFirst({ host }, slot) {
    if (slot.h.detection === null) await host.detectAll()
    await host.afterOpenings(slot)
    await slot.limitsRun?.catch(() => {})
    await slot.optionsRun?.catch(() => {})
    if (slot.signIn === 'required') return
    const check = await host.usageLimits.inspectZCodeConfig(slot)
    if (host.hooks().optionsKnown(slot.id) && !check.stale) return
    const hasSpec = slot.h.detection?.state === 'available' && Boolean(slot.h.detection.spec)
    if (!hasSpec && !slot.runtime) {
      await host.ensureReady(slot.id)
      if ((slot.signIn as string) === 'required') return
      const afterReady = await host.usageLimits.inspectZCodeConfig(slot)
      if (host.hooks().optionsKnown(slot.id) && !afterReady.stale) return
    }
    await host.usageLimits.readZCodeConfigOptions(slot)
  },
  async readBackground({ host }, slot, { start }) {
    if (slot.h.detection === null) await host.detectAll()
    if ((slot.signIn as string) === 'required') return null
    const hasSpec = slot.h.detection?.state === 'available' && Boolean(slot.h.detection.spec)
    if (!hasSpec && !slot.runtime) return null
    const check = await host.usageLimits.inspectZCodeConfig(slot)
    if (!start && host.hooks().optionsKnown(slot.id) && !check.stale) return null
    return await host.usageLimits.readZCodeConfigOptions(slot)
  },
  async isStale({ host }, slot) {
    if (!slot.runtime) {
      if (slot.h.detection === null) await host.detectAll()
      if (slot.h.detection?.state !== 'available' || !slot.h.detection.spec) return false
    }
    const check = await host.usageLimits.inspectZCodeConfig(slot)
    return check.stale
  },
  async noteObserved({ host }, slot) {
    const snapshot = await fingerprintZCodeProviderConfig(host.usageLimits.zcodeConfigContext(slot))
    slot.zcodeConfigFingerprint = snapshot.fingerprint
    host.hooks().optionsFingerprintSeen?.(slot.id, snapshot.fingerprint)
  },
}

/** Returns the harness's options freshness policy, defaulting to `GENERIC_OPTIONS_FRESHNESS`. */
export function optionsFreshnessOf(
  def: Pick<AgentDefinition, 'optionsFreshness'> | undefined,
): OptionsFreshness {
  return def?.optionsFreshness ?? GENERIC_OPTIONS_FRESHNESS
}

/** True when `def` uses the default generic binary/age options freshness policy. */
export function isGenericOptionsFreshness(
  def: Pick<AgentDefinition, 'optionsFreshness'> | undefined,
): boolean {
  return optionsFreshnessOf(def) === GENERIC_OPTIONS_FRESHNESS
}
