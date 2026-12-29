// Reconciles Claude Code's local settings (`settings.json` / `settings.local.json`) and auth
// files (`.claude.json`, `.credentials.json`) against in-memory account state and open sessions.

import { createHash } from 'node:crypto'
import os from 'node:os'
import path from 'node:path'
import type { AgentAccount } from '@shared/agent-host'
import type { Platform } from '@shared/platform'
import type { AgentId } from '@shared/thread'
import { runProgram, type ProgramOptions, type ProgramRun } from '../adapter-install'
import { resolveClaudeConfigDir } from '../claude/config-fingerprint'
import {
  configuredClaudeAccount,
  effectiveClaudeEnv,
  hasClaudeAuthToken,
  hasClaudeOAuthToken,
  hasCustomClaudeBaseUrl,
  isOAuthTokenAuthStatus,
  mapAuthStatus,
  OAUTH_ACCOUNT_LABEL,
  readClaudeSettingsDir,
} from '../claude/reports'
import { getEnv, type Env } from '../find-command'
import { isTransientOrProxyNetworkError } from '../proxy-health'
import { claudeWithoutSubscription, throughGateway } from './accounts'
import type { ConfigWatch } from './config-watch'
import type { AgentSessionHooks } from './deps'
import type { UsageLimits } from './limits'
import { accountMoved, processMoved } from './limits-owner'
import type { Slot } from './slot'
import { CLAUDE_AUTH_STATUS_MS } from './timings'

const CLAUDE_AUTH_ENV_KEYS = [
  'ANTHROPIC_BASE_URL',
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_CUSTOM_HEADERS',
  'ANTHROPIC_FOUNDRY_API_KEY',
  'CLAUDE_CODE_USE_BEDROCK',
  'CLAUDE_CODE_USE_VERTEX',
  'CLAUDE_CODE_USE_FOUNDRY',
  'CLAUDE_CODE_USE_MANTLE',
  'CLAUDE_CODE_OAUTH_TOKEN',
  'CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR',
] as const

const CLAUDE_AUTH_SETTING_KEYS = ['apiKeyHelper', 'awsAuthRefresh', 'awsCredentialExport'] as const

export interface ClaudeAuthSyncHost {
  readonly platform: Platform
  readonly configWatch: ConfigWatch
  readonly usageLimits: UsageLimits
  readonly runProgram?: (options: ProgramOptions) => Promise<ProgramRun>
  hooks(): AgentSessionHooks
  startEnv(slot: Slot): Env
  chosenFolder(slot: Slot): string | null
  claudeHome(env: Env): string
  claudeSettingsPath(slot: Slot, env: Env): string
  harnessProgram(agentId: AgentId): Promise<{ program: string } | null>
  noteNetworkError(agentId: AgentId, error: unknown): void
  setAccount(
    slot: Slot,
    account: AgentAccount,
    options?: { skipClaudeProfile?: boolean; skipAutoLimitsRefresh?: boolean },
  ): void
  emit(slot: Slot): void
}

export interface ClaudeConfiguredSyncOptions {
  /** Explicitly clear `credentialExpired` (e.g. during manual account refresh). */
  liftExpired?: boolean
  /** Treat removed settings-based `api_key` / `external` overrides as cleared even without prior hash. */
  clearWhenRemoved?: boolean
  /** Reconcile a stale running Claude runtime and await `accountChanged` when config changes. */
  reconcileRuntime?: boolean
}

export interface ClaudeConfiguredSyncResult {
  configured: AgentAccount | null
  changed: boolean
  cleared: boolean
}

/**
 * Hashes Claude Code's effective auth-related env and settings fields without keeping secrets, so
 * same-kind key/gateway rotations and external credential renewals can be detected reliably.
 */
export function hashClaudeConfiguredAuth(
  env: Readonly<Env>,
  settings: Record<string, unknown>,
  platform: Platform,
): string {
  const hash = createHash('sha256')
  for (const key of CLAUDE_AUTH_ENV_KEYS) {
    hash.update(key)
    hash.update('=')
    hash.update(effectiveClaudeEnv(env, settings, key, platform) ?? '')
    hash.update('\0')
  }
  for (const key of CLAUDE_AUTH_SETTING_KEYS) {
    hash.update(key)
    hash.update('=')
    const value = settings[key]
    hash.update(typeof value === 'string' ? value.trim() : '')
    hash.update('\0')
  }
  return hash.digest('hex')
}

/**
 * Returns the directories and filenames to watch for external Claude Code config and auth changes:
 * user `settings.json`, `settings.local.json`, `.credentials.json`, and `.claude.json`.
 */
export function claudeAuthWatchTargets(options: {
  env: Readonly<Env>
  home: string
  platform: Platform
  chosen?: string | null
}): { dir: string; names: string[] }[] {
  const get = (name: string) => getEnv(options.env, name, options.platform)
  const configDir = resolveClaudeConfigDir({
    getEnv: get,
    home: options.home,
    platform: options.platform,
    chosen: options.chosen,
  })
  const moved = Boolean(options.chosen?.trim() || get('CLAUDE_CONFIG_DIR')?.trim())
  const p = options.platform === 'win32' ? path.win32 : path.posix
  const targets: { dir: string; names: string[] }[] = [
    {
      dir: configDir,
      names: [
        'settings.json',
        'settings.local.json',
        '.credentials.json',
        ...(moved ? ['.claude.json'] : []),
      ],
    },
  ]
  if (!moved) {
    const homeDir = p.resolve(options.home)
    if (homeDir !== p.resolve(configDir)) {
      targets.push({ dir: homeDir, names: ['.claude.json'] })
    }
  }
  return targets
}

/**
 * Detects a Claude Code account configured directly via env or user `settings.json` /
 * `settings.local.json` (custom gateway, API key, or cloud provider) — and clears stale
 * gateway/configured overrides when removed — without requiring the SDK or spawning a subprocess.
 */
export async function syncClaudeConfiguredAccount(
  host: ClaudeAuthSyncHost,
  slot: Slot,
  options?: ClaudeConfiguredSyncOptions,
): Promise<ClaudeConfiguredSyncResult> {
  if (slot.def.id !== 'claude-code' || slot.h.detection?.state !== 'available') {
    return { configured: null, changed: false, cleared: false }
  }
  const env = host.startEnv(slot)
  const p = host.platform === 'win32' ? path.win32 : path.posix
  const settingsDir = p.dirname(host.claudeSettingsPath(slot, env))
  const settings = await readClaudeSettingsDir(settingsDir, host.platform)
  const configured = configuredClaudeAccount(env, settings, host.platform)
  const authHash = hashClaudeConfiguredAuth(env, settings, host.platform)
  const prevHash = slot.claudeConfiguredAuthHash
  const prevKind = slot.claudeConfiguredKind
  const secretChanged = prevHash !== null && authHash !== prevHash

  if (configured) {
    slot.claudeConfiguredAuthHash = authHash
    slot.claudeConfiguredKind = configured.kind
    const current = slot.account
    const kindOrLabelChanged =
      current?.kind !== configured.kind ||
      current.label !== configured.label ||
      current.email !== configured.email
    if (options?.liftExpired || kindOrLabelChanged || secretChanged) {
      slot.credentialExpired = false
    }
    const withoutPlan = throughGateway(slot) || claudeWithoutSubscription(slot)
    const unchanged =
      !kindOrLabelChanged &&
      !secretChanged &&
      slot.signIn === 'signed-in' &&
      (!withoutPlan || (slot.limits.size === 0 && slot.limitsError === null))
    if (!unchanged) {
      if (secretChanged && !kindOrLabelChanged) {
        // Same-kind gateway or API-key rotation: invalidate cached limits/sessions cleanly.
        slot.signIn = 'signed-in'
        slot.limits.clear()
        slot.balances = []
        host.usageLimits.clearLimitsError(slot)
        host.usageLimits.resetLimitsBackoff(slot)
        accountMoved(slot)
        slot.limitsPending = false
        processMoved(slot, host.hooks())
        host.emit(slot)
        if (options?.reconcileRuntime) await host.hooks().accountChanged(slot.id)
        else void host.hooks().accountChanged(slot.id)
      } else {
        host.setAccount(slot, configured, { skipAutoLimitsRefresh: true })
        if (options?.reconcileRuntime) await host.hooks().accountChanged(slot.id)
      }
    }
    if (options?.reconcileRuntime && (kindOrLabelChanged || secretChanged) && slot.runtime) {
      const check = await host.configWatch.inspectClaudeConfig(slot)
      await host.configWatch.reconcileClaudeRuntime(slot, {
        ...check,
        runtimeStale: true,
        stale: true,
      })
    }
    return { configured, changed: !unchanged, cleared: false }
  }

  slot.claudeConfiguredAuthHash = authHash
  slot.claudeConfiguredKind = null

  if (hasClaudeOAuthToken(env, settings, host.platform)) {
    if (secretChanged && slot.credentialExpired) {
      slot.credentialExpired = false
      slot.claudeTokenIdentityAuthoritative = false
      slot.limitsReadAt = 0
      host.usageLimits.resetLimitsBackoff(slot)
    }
    // Clear unverified cached email/tier (for example restored from disk or kept before
    // CLAUDE_CODE_OAUTH_TOKEN was set) so token-auth agents do not merge under a stale email.
    if (
      !slot.claudeTokenIdentityAuthoritative &&
      slot.account?.kind === 'account' &&
      (slot.account.email !== null || slot.account.tier !== undefined)
    ) {
      host.setAccount(
        slot,
        { kind: 'account', label: OAUTH_ACCOUNT_LABEL, email: null },
        { skipClaudeProfile: true, skipAutoLimitsRefresh: true },
      )
    }
  }

  const customBaseUrl = hasCustomClaudeBaseUrl(env, settings, host.platform)
  const staleGateway = slot.account?.kind === 'gateway' && !customBaseUrl
  const staleConfiguredOverride =
    slot.account !== null &&
    (slot.account.kind === 'api_key' || slot.account.kind === 'external') &&
    (prevKind === slot.account.kind || options?.clearWhenRemoved === true)

  if (staleGateway || staleConfiguredOverride) {
    slot.account = null
    slot.signIn = 'unknown'
    slot.credentialExpired = false
    slot.claudeTokenIdentityAuthoritative = false
    slot.claudeAuthStatusOAuthToken = false
    slot.limits.clear()
    slot.balances = []
    slot.limitsReadAt = 0
    host.usageLimits.resetLimitsBackoff(slot)
    host.usageLimits.clearLimitsError(slot)
    accountMoved(slot)
    slot.limitsPending = false
    processMoved(slot, host.hooks())
    host.emit(slot)
    if (options?.reconcileRuntime) {
      await host.hooks().accountChanged(slot.id)
      if (slot.runtime) {
        const check = await host.configWatch.inspectClaudeConfig(slot)
        await host.configWatch.reconcileClaudeRuntime(slot, {
          ...check,
          runtimeStale: true,
          stale: true,
        })
      }
    } else {
      void host.hooks().accountChanged(slot.id)
    }
    return { configured: null, changed: true, cleared: true }
  }

  if (options?.reconcileRuntime && secretChanged && slot.runtime) {
    await host.hooks().accountChanged(slot.id)
    const check = await host.configWatch.inspectClaudeConfig(slot)
    await host.configWatch.reconcileClaudeRuntime(slot, {
      ...check,
      runtimeStale: true,
      stale: true,
    })
  }

  return { configured: null, changed: secretChanged, cleared: false }
}

/**
 * Runs `claude auth status --json` (after preferring explicit `settings*.json` / env overrides)
 * and updates `slot` without spawning an SDK subprocess.
 */
export async function readClaudeAuthStatusOnce(
  host: ClaudeAuthSyncHost,
  slot: Slot,
): Promise<void> {
  const env = host.startEnv(slot)
  const p = host.platform === 'win32' ? path.win32 : path.posix
  const settings = await readClaudeSettingsDir(
    p.dirname(host.claudeSettingsPath(slot, env)),
    host.platform,
  )
  const configured = configuredClaudeAccount(env, settings, host.platform)
  if (configured) {
    // 生效配置已明确指向第三方 API / API Key / 云厂商，直接应用，避免 CLI 漏读 settings.local.json 误报未登录。
    slot.claudeAuthStatusReadAt = Date.now()
    const account = slot.account
    if (
      account === null ||
      account.kind !== configured.kind ||
      slot.signIn !== 'signed-in' ||
      (configured.kind === 'external' && account.label !== configured.label)
    ) {
      host.setAccount(slot, configured)
    }
    return
  }
  const found = await host.harnessProgram(slot.id)
  if (!found) return
  const run = await (host.runProgram ?? runProgram)({
    program: found.program,
    args: ['auth', 'status', '--json'],
    cwd: os.homedir(),
    env,
    platform: host.platform,
    timeoutMs: CLAUDE_AUTH_STATUS_MS,
  })
  slot.claudeAuthStatusReadAt = Date.now()
  if (run.error || run.timedOut || run.aborted) {
    throw new Error(run.error ?? `claude auth status ${run.timedOut ? 'timed out' : 'stopped'}`)
  }
  // Signed out, it exits with 1 and still writes its status.
  const status = mapAuthStatus(run.stdout, {
    authToken: hasClaudeAuthToken(env, settings, host.platform),
    customBaseUrl: hasCustomClaudeBaseUrl(env, settings, host.platform),
  })
  if (!status) return
  const usesOAuthToken =
    hasClaudeOAuthToken(env, settings, host.platform) || isOAuthTokenAuthStatus(run.stdout)
  slot.claudeAuthStatusOAuthToken = status.kind === 'account' && usesOAuthToken
  const account = slot.account
  // An asked-for read that finds a sign-in takes the refused one's mark off; the next request the
  // service refuses puts it back.
  if (status.kind !== 'none' && slot.claudeAuthStatusReportSignedOut) {
    slot.credentialExpired = false
  }
  if (status.kind === 'none') {
    if (isTransientOrProxyNetworkError(run.output.toString())) {
      slot.proxySuppressedAuth = true
      host.noteNetworkError(slot.id, run.output.toString())
      return
    }
    if (slot.claudeAuthStatusReportSignedOut) host.setAccount(slot, status)
    return
  }
  if (status.kind !== 'account') {
    if (
      account === null ||
      account.kind !== status.kind ||
      slot.signIn !== 'signed-in' ||
      (status.kind === 'external' && account.label !== status.label)
    ) {
      host.setAccount(slot, status)
    }
    return
  }
  // 显式账号刷新或登录后回调（claudeAuthStatusReportSignedOut）测得有效订阅时，必须把此前卡在 required 的状态恢复为 signed-in；
  // 静默探测保持谨慎，避免用本地未失效缓存覆盖刚被服务端拒绝的会话状态。
  const recoverRequired = slot.signIn === 'required' && slot.claudeAuthStatusReportSignedOut
  const staleTokenIdentity =
    usesOAuthToken &&
    account?.kind === 'account' &&
    ((status.email === null && account.email !== null) || Boolean(account.tier))
  const accountUpdated =
    account?.kind === 'account' &&
    ((status.email !== null && account.email !== status.email) ||
      (account.label === OAUTH_ACCOUNT_LABEL && status.label !== OAUTH_ACCOUNT_LABEL))
  if (
    recoverRequired ||
    staleTokenIdentity ||
    (account === null && slot.signIn !== 'required') ||
    (account !== null && account.kind !== 'account') ||
    accountUpdated
  ) {
    // No account was reported yet, the auth kind changed, or the stored sign-in is another one.
    host.setAccount(slot, status, usesOAuthToken ? { skipClaudeProfile: true } : undefined)
  }
}
