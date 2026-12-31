// Reconciles a Codex slot's local `config.toml` (custom gateway) and `auth.json` (ChatGPT
// account/workspace or API key) against in-memory state and any running `codex app-server`.

import path from 'node:path'
import type { AgentAccount } from '@shared/agent-host'
import type { Platform } from '@shared/platform'
import type { HostSettings } from '@shared/settings'
import { configuredCodexAccount } from '../codex/account'
import {
  fingerprintCodexCatalog,
  readCodexConfig,
  readCodexLocalAuth,
  type CodexAuthSnapshot,
  type CodexCatalogSnapshot,
} from '../codex/originator'
import type { Env } from '../find-command'
import type { ConfigWatch } from './config-watch'
import type { CodexLocalSyncOptions, CodexLocalSyncResult, Slot } from './slot'
import type { UsageLimits } from './limits'

export interface CodexAuthSyncHost {
  readonly platform: Platform
  readonly settings: () => HostSettings
  readonly configWatch: ConfigWatch
  readonly usageLimits: UsageLimits
  codexHome(slot: Slot, env: Env): string
  setAccount(
    slot: Slot,
    account: AgentAccount,
    options?: { skipClaudeProfile?: boolean; skipAutoLimitsRefresh?: boolean },
  ): void
  emit(slot: Slot): void
}

export interface CodexLaunchState {
  snapshot: CodexCatalogSnapshot
  auth: CodexAuthSnapshot
}

/** Captures Codex config and auth snapshots right before spawning `codex app-server`. */
export async function captureCodexLaunchState(
  host: CodexAuthSyncHost,
  slot: Slot,
  env: Env,
  openCodeStartEnv: Env,
  specEnv?: Record<string, string>,
): Promise<CodexLaunchState | null> {
  if (slot.def.id !== 'codex') return null
  const opts = {
    platform: host.platform,
    home: host.configWatch.openCodeHome(openCodeStartEnv),
    specEnv,
    codexHome: host.codexHome(slot, env),
  }
  const [snapshot, auth] = await Promise.all([
    fingerprintCodexCatalog(env, opts),
    readCodexLocalAuth(env, opts),
  ])
  return { snapshot, auth }
}

/** Records the config/auth baseline observed when a Codex `app-server` process started. */
export function applyCodexLaunchState(slot: Slot, state: CodexLaunchState | null): void {
  if (!state) return
  slot.codexRuntimeFingerprint = state.snapshot.fingerprint
  slot.codexRestartPending = false
  slot.codexProbedFingerprint = null
  slot.codexRuntimeAuthKey = state.auth.authKey
  slot.codexRuntimeAuthCredHash = state.auth.credentialHash
  if (state.auth.credentialHash !== null) {
    slot.codexLastAuthCredHash = state.auth.credentialHash
  }
}

/** Syncs Codex local config/auth and recycles stale `app-server` before an account refresh. */
export async function syncCodexBeforeAccountRefresh(
  host: CodexAuthSyncHost,
  slot: Slot,
  afterSignIn: boolean,
): Promise<CodexLocalSyncResult> {
  if (afterSignIn && slot.runtime) {
    const check = await host.configWatch.inspectCodexConfig(slot)
    await host.configWatch.reconcileCodexRuntime(
      slot,
      { ...check, runtimeStale: true, stale: true },
      { ignoreHidden: true },
    )
    return syncCodexLocalAccount(host, slot, {
      reconcileRuntime: false,
      skipAutoLimitsRefresh: true,
    })
  }
  return syncCodexLocalAccount(host, slot, {
    reconcileRuntime: true,
    ignoreHidden: true,
    skipAutoLimitsRefresh: true,
  })
}

/** Recycles a running Codex `app-server` after `codex logout` so stale startup auth is dropped. */
export async function reconcileCodexAfterLogout(
  host: CodexAuthSyncHost,
  slot: Slot,
): Promise<void> {
  if (slot.def.id !== 'codex' || !slot.runtime) return
  const check = await host.configWatch.inspectCodexConfig(slot)
  await host.configWatch.reconcileCodexRuntime(
    slot,
    { ...check, runtimeStale: true, stale: true },
    { ignoreHidden: true },
  )
}

/** Updates runtime auth baselines after an in-process Codex sign-in so it is not treated as an external edit. */
export async function recordCodexRuntimeAuth(host: CodexAuthSyncHost, slot: Slot): Promise<void> {
  if (slot.def.id !== 'codex' || !slot.runtime) return
  const env = host.configWatch.openCodeEnv(slot)
  const home = host.configWatch.openCodeHome(env)
  const codexHome = host.codexHome(slot, env)
  const auth = await readCodexLocalAuth(env, {
    platform: host.platform,
    home,
    codexHome,
  })
  slot.codexRuntimeAuthKey = auth.authKey
  slot.codexRuntimeAuthCredHash = auth.credentialHash
  if (auth.credentialHash !== null) slot.codexLastAuthCredHash = auth.credentialHash
}

/**
 * Re-evaluates a Codex slot's local `config.toml` (custom gateway) and `auth.json` (ChatGPT
 * account/workspace or API key) without spawning `codex app-server`, and optionally recycles a
 * running `app-server` whose credentials or config became stale.
 */
export async function syncCodexLocalAccount(
  host: CodexAuthSyncHost,
  slot: Slot,
  options?: CodexLocalSyncOptions,
): Promise<CodexLocalSyncResult> {
  const empty: CodexLocalSyncResult = {
    gateway: null,
    auth: null,
    changed: false,
    runtimeStale: false,
    runtimeRestarted: false,
  }
  if (slot.def.id !== 'codex') return empty
  if (slot.h.detection !== null && slot.h.detection.state !== 'available') return empty
  if (host.settings().agents.codex?.uninstalled === true) return empty

  const env = host.configWatch.openCodeEnv(slot)
  const home = host.configWatch.openCodeHome(env)
  const codexHome = host.codexHome(slot, env)
  const p = host.platform === 'win32' ? path.win32 : path.posix
  const config = await readCodexConfig(p.join(codexHome, 'config.toml'))
  const gateway = configuredCodexAccount(config)
  const auth = await readCodexLocalAuth(env, {
    platform: host.platform,
    home,
    codexHome,
    config,
  })

  const prevCredHash = slot.codexRuntimeAuthCredHash ?? slot.codexLastAuthCredHash
  const credRenewedOnDisk =
    (slot.credentialExpired || slot.signIn === 'required') &&
    auth.credentialHash !== null &&
    prevCredHash !== null &&
    auth.credentialHash !== prevCredHash

  let configRuntimeChanged = false
  let runtimeStale = false
  let runtimeRestarted = false
  const hadRuntime = Boolean(slot.runtime && !slot.runtime.connection.isClosed)
  if (hadRuntime) {
    const check = await host.configWatch.inspectCodexConfig(slot)
    configRuntimeChanged = check.configRuntimeChanged
    const gatewaySwitched =
      (gateway !== null && slot.account?.kind !== 'gateway') ||
      (gateway === null &&
        slot.account?.kind === 'gateway' &&
        (options?.clearGatewayWhenRemoved === true || configRuntimeChanged))
    runtimeStale = check.runtimeStale || gatewaySwitched || credRenewedOnDisk
    if (options?.reconcileRuntime && runtimeStale) {
      const ignoreHidden =
        options.ignoreHidden ?? (check.authRuntimeChanged || gatewaySwitched || credRenewedOnDisk)
      await host.configWatch.reconcileCodexRuntime(
        slot,
        { ...check, runtimeStale: true, stale: true },
        { ignoreHidden },
      )
      runtimeRestarted = !slot.runtime || slot.runtime.connection.isClosed
    }
  }

  if (auth.credentialHash !== null) {
    slot.codexLastAuthCredHash = auth.credentialHash
  }

  let changed = false
  if (gateway) {
    const current = slot.account
    const unchanged =
      current?.kind === gateway.kind &&
      current.label === gateway.label &&
      current.email === gateway.email &&
      slot.signIn === 'signed-in' &&
      slot.limits.size === 0 &&
      slot.limitsError === null
    if (!unchanged) {
      slot.credentialExpired = false
      host.setAccount(slot, gateway, { skipAutoLimitsRefresh: true })
      changed = true
    }
  } else if (auth.account) {
    const local = auth.account
    const current = slot.account
    if (local.kind === 'api_key') {
      const unchanged =
        current?.kind === 'api_key' &&
        current.label === local.label &&
        slot.signIn === 'signed-in' &&
        !slot.credentialExpired &&
        slot.limits.size === 0 &&
        slot.limitsError === null
      if (!unchanged) {
        slot.credentialExpired = false
        host.setAccount(slot, local, { skipAutoLimitsRefresh: true })
        changed = true
      }
    } else if (local.kind === 'account') {
      const currentEmail =
        current?.kind === 'account' ? (current.email?.trim().toLowerCase() ?? null) : null
      const localEmail = local.email?.trim().toLowerCase() ?? null
      const knownId =
        current?.kind === 'account' ? (current.id ?? slot.limitsOwner?.id ?? null) : null
      const sameKind = current?.kind === 'account'
      const emailDiffers =
        sameKind && currentEmail !== null && localEmail !== null && currentEmail !== localEmail
      const idDiffers =
        sameKind && knownId !== null && local.id !== undefined && knownId !== local.id
      const accountSwitched = !sameKind || emailDiffers || idDiffers

      if (accountSwitched) {
        slot.credentialExpired = false
        host.setAccount(slot, local, {
          skipAutoLimitsRefresh: options?.skipAutoLimitsRefresh,
        })
        changed = true
      } else {
        const needsIdentityFill =
          (current.email === null && local.email !== null) ||
          (!current.id && local.id !== undefined)
        if (needsIdentityFill) {
          const label = current.label && current.label !== 'ChatGPT' ? current.label : local.label
          const enriched: AgentAccount = {
            kind: 'account',
            label,
            email: current.email ?? local.email,
            ...((current.id ?? local.id) ? { id: current.id ?? local.id } : {}),
          }
          host.setAccount(slot, enriched, {
            skipAutoLimitsRefresh: options?.skipAutoLimitsRefresh,
          })
          changed = true
        }
        if (
          credRenewedOnDisk ||
          (runtimeRestarted && (slot.credentialExpired || slot.signIn === 'required'))
        ) {
          slot.credentialExpired = false
          slot.signIn = 'unknown'
          slot.limitsReadAt = 0
          host.usageLimits.resetLimitsBackoff(slot)
          host.emit(slot)
          changed = true
        }
      }
    }
  } else if (
    slot.account?.kind === 'gateway' &&
    (options?.clearGatewayWhenRemoved === true || !hadRuntime || configRuntimeChanged)
  ) {
    slot.account = null
    slot.signIn = 'unknown'
    slot.limitsReadAt = 0
    host.usageLimits.resetLimitsBackoff(slot)
    host.emit(slot)
    changed = true
  } else if (
    credRenewedOnDisk ||
    (runtimeRestarted && (slot.credentialExpired || slot.signIn === 'required'))
  ) {
    slot.credentialExpired = false
    slot.signIn = 'unknown'
    slot.limitsReadAt = 0
    host.usageLimits.resetLimitsBackoff(slot)
    host.emit(slot)
    changed = true
  }

  return { gateway, auth, changed, runtimeStale, runtimeRestarted }
}

/**
 * Checks Codex local auth/config before a limits read: converges custom gateway (and idle
 * API-key) slots without launching `codex app-server`, and defers while a busy process awaits
 * restart on stale credentials. Returns true when the caller should skip reading limits.
 */
export async function prepareCodexLimitsRead(
  slot: Slot,
  deps: {
    syncCodexLocalAccount: (
      slot: Slot,
      options?: CodexLocalSyncOptions,
    ) => Promise<CodexLocalSyncResult>
    clearLimitsError: (slot: Slot) => void
    resetCodexCreditsTracking: (slot: Slot) => void
    emit: (slot: Slot) => void
    runsOnOldAccount: (slot: Slot) => boolean
    skipIdleApiKey?: boolean
  },
): Promise<boolean> {
  if (slot.def.id !== 'codex') return false
  const sync = await deps.syncCodexLocalAccount(slot, {
    reconcileRuntime: true,
    ignoreHidden: true,
    skipAutoLimitsRefresh: true,
  })
  if (sync.gateway) {
    slot.limitsReadAt = Date.now()
    deps.clearLimitsError(slot)
    slot.limits.clear()
    slot.balances = []
    slot.resets = null
    slot.resetsError = null
    deps.emit(slot)
    return true
  }
  if ((slot.codexRestartPending || deps.runsOnOldAccount(slot)) && slot.runtime) {
    return true
  }
  if (deps.skipIdleApiKey && !slot.runtime && sync.auth?.status === 'api_key') {
    slot.limitsReadAt = Date.now()
    slot.limitsUnsupported = true
    deps.clearLimitsError(slot)
    slot.limits.clear()
    slot.balances = []
    deps.resetCodexCreditsTracking(slot)
    deps.emit(slot)
    return true
  }
  return false
}
