// Shared auth/limits refresh helpers: bounded RPC timeouts, cross-kind account-switch detection,
// and CLI-only usage/status probes that avoid needlessly cold-starting persistent ACP runtimes.

import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { AgentAccount } from '@shared/agent-host'
import type { Platform } from '@shared/platform'
import type { AgentId } from '@shared/thread'
import { runProgram, type ProgramOptions, type ProgramRun } from '../adapter-install'
import { EXTENSIONS_FOLDER, type CommandWords } from '../catalog'
import type { Env } from '../find-command'
import { GLM_API_KEY_VAR, hashGlmCredential, readGlmSignInState } from '../glm/credentials'
import { t } from '../i18n'
import { isTransientOrProxyNetworkError } from '../proxy-health'
import {
  ensureZCodeIsolatedSecret,
  inspectZCodeSignIn,
  zcodeAccountCacheFile,
  zcodeCredentialsFile,
} from '../zcode/credentials'
import { readAuggieAccount } from '../vendor-usage/auggie'
import type { VendorUsage } from '../vendor-usage/common'
import { readCopilotStatus, sanitizeCopilotStderr } from '../vendor-usage/copilot'
import { KiloProfileRefused, readKiloProfile } from '../vendor-usage/kilo'
import { readQoderStatus } from '../vendor-usage/qoder'
import { StdioRpcError } from '../vendor-usage/stdio-rpc'
import { SignInMissingError } from '../vendor-usage/stored-sign-in'
import { compareVersions, versionAtLeast } from '../versions'
import { throughGateway } from './accounts'
import type { AgentRuntime } from './deps'
import type { Slot } from './slot'

const CLI_LIMITS_HARNESSES = new Set(['copilot', 'qoder', 'qoder-cn', 'kilo', 'auggie'])

/** Whether a harness probes limits via standalone CLI commands rather than a live ACP connection. */
export function usesStandaloneCliLimitsProbe(harnessId: string): boolean {
  return CLI_LIMITS_HARNESSES.has(harnessId)
}

/**
 * Races `promise` against a `ms` timeout so a wedged auth or user-info RPC never blocks account
 * refreshes indefinitely. Attaches a no-op rejection handler on timeout to avoid unhandled rejections.
 */
export function withOperationTimeout<T>(
  promise: Promise<T>,
  ms: number,
  message: string,
): Promise<T> {
  if (ms <= 0) return promise
  let timer: ReturnType<typeof setTimeout> | null = null
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      promise.catch(() => {})
      reject(new Error(message))
    }, ms)
    timer.unref?.()
  })
  return Promise.race([promise, timeout]).finally(() => {
    if (timer) clearTimeout(timer)
  })
}

/**
 * Whether `before` and `after` represent two distinct concrete accounts (different auth kind,
 * email, vendor account id, or external account label), excluding initial discovery (`null`/`none`)
 * and same-account metadata enrichment.
 */
export function isAccountIdentitySwitch(
  before: AgentAccount | null,
  after: AgentAccount | null,
): boolean {
  if (!before || !after) return false
  if (before.kind === 'none' || after.kind === 'none') return false
  if (before.kind !== after.kind) return true
  if (before.id !== undefined && after.id !== undefined && before.id !== after.id) return true
  if (
    before.email !== null &&
    after.email !== null &&
    before.email.trim().toLowerCase() !== after.email.trim().toLowerCase()
  ) {
    return true
  }
  if (before.kind === 'external' && before.label && after.label && before.label !== after.label) {
    return true
  }
  return false
}

/**
 * Resolves a CLI harness version from detection/metadata without spawning a persistent ACP process;
 * falls back to `ensureReady` only when no version is known yet.
 */
async function resolveCliProbeVersion(
  slot: Slot,
  ensureReady: (agentId: AgentId) => Promise<AgentRuntime>,
): Promise<string | null> {
  const detection = slot.h.detection
  const adapter = detection?.state === 'available' ? detection.adapter : null
  const known =
    slot.init?.version ??
    (adapter ? (adapter.current?.version ?? adapter.version) : null) ??
    (detection?.state === 'available' ? detection.cli?.version : null) ??
    slot.h.binaryVersion
  if (known) return known
  if (slot.h.binaryVersionAsked) {
    await slot.h.binaryVersionAsked.catch(() => {})
    if (slot.h.binaryVersion) return slot.h.binaryVersion
  }
  const runtime = await ensureReady(slot.id)
  return runtime.init.version ?? slot.h.binaryVersion
}

export interface CliLimitsProbeHost {
  readonly platform: Platform
  readonly appVersion: string
  readonly runProgram?: (options: ProgramOptions) => Promise<ProgramRun>
  agentEnv(agentId: AgentId): Env
  display(slot: Slot): CommandWords
  ensureReady(agentId: AgentId): Promise<AgentRuntime>
  logWarn(message: string): void
  clearLimitsError(slot: Slot): void
  signedOut(slot: Slot, options?: { error?: unknown }): void
  setAccount(slot: Slot, account: AgentAccount): void
  applyVendorUsage(slot: Slot, usage: VendorUsage, now: number): void
  limitsError(slot: Slot, error: unknown): Error
}

/**
 * Runs standalone CLI/stdio usage probes for `copilot`, `qoder`, `qoder-cn`, `kilo`, and `auggie`
 * without cold-starting their persistent ACP subprocess when their CLI version is already known.
 */
export async function readStandaloneCliLimits(slot: Slot, host: CliLimitsProbeHost): Promise<void> {
  const version = await resolveCliProbeVersion(slot, (id) => host.ensureReady(id))
  if (slot.def.id === 'copilot' && !versionAtLeast(version, '1.0.112')) return
  if (['qoder', 'qoder-cn'].includes(slot.def.id) && !versionAtLeast(version, '1.1.89')) return
  if (slot.def.id === 'auggie' && !versionAtLeast(version, '0.36.0')) return
  if (slot.def.id === 'kilo' && (!version || compareVersions(version, '7.8.28') < 0)) return

  const command = host.display(slot)
  const env = { ...host.agentEnv(slot.id), ...command.env } as NodeJS.ProcessEnv
  const args = command.args.filter((arg) => arg !== '--acp')
  const now = Date.now()

  if (slot.def.id === 'copilot') {
    let status: Awaited<ReturnType<typeof readCopilotStatus>>
    try {
      status = await readCopilotStatus(command.command, args, env, now, {
        appVersion: host.appVersion,
      })
    } catch (error) {
      if (error instanceof StdioRpcError && error.stderr) {
        host.logWarn(`${slot.name}: copilot RPC stderr: ${sanitizeCopilotStderr(error.stderr)}`)
      }
      throw error
    }
    if (status.stderr) {
      host.logWarn(`${slot.name}: copilot RPC stderr: ${sanitizeCopilotStderr(status.stderr)}`)
    }
    if (status.signedOut && !status.usage) {
      host.clearLimitsError(slot)
      host.signedOut(slot)
      return
    }
    // 先写入已读到的账号信息，即使后续配额接口失败也不至于账号区一直空白。
    if (status.account && !throughGateway(slot)) {
      host.setAccount(slot, status.account)
    }
    if (status.usage) {
      host.applyVendorUsage(slot, status.usage, now)
      return
    }
    if (status.quotaError) {
      if (
        !status.account &&
        /\b(not authenticated|unauthenticated|not logged in|unauthorized|sign in)\b/i.test(
          status.quotaError,
        ) &&
        !isTransientOrProxyNetworkError(status.quotaError)
      ) {
        host.clearLimitsError(slot)
        host.signedOut(slot, { error: status.quotaError })
        return
      }
      throw host.limitsError(slot, new Error(status.quotaError))
    }
    throw host.limitsError(slot, new Error(t('agent.unknownAccountReply', { agent: slot.name })))
  }

  if (slot.def.id === 'qoder' || slot.def.id === 'qoder-cn') {
    const exec = host.runProgram ?? runProgram
    const status = await readQoderStatus(command.command, args, env, now, {
      platform: host.platform,
      runStatus: async (prog, statusArgs, statusEnv, timeoutMs) => {
        const run = await exec({
          program: prog,
          args: statusArgs,
          cwd: os.homedir(),
          env: statusEnv,
          platform: host.platform,
          timeoutMs,
        })
        return { code: run.code, stdout: run.stdout, stderr: run.output.toString() }
      },
    })
    if (status.signedOut && !status.usage) {
      host.clearLimitsError(slot)
      host.signedOut(slot)
      return
    }
    // 先写入已读到的账号身份，即使后续配额接口失败或套餐无正数额度也不拖垮已登录状态。
    if (status.account && !throughGateway(slot)) {
      host.setAccount(slot, status.account)
    }
    if (status.usage) {
      host.applyVendorUsage(slot, status.usage, now)
      return
    }
    if (status.quotaError) {
      if (
        !status.account &&
        /\b(not authenticated|unauthenticated|not logged in|not signed in|unauthorized|sign in|no credentials)\b/i.test(
          status.quotaError,
        ) &&
        !isTransientOrProxyNetworkError(status.quotaError)
      ) {
        host.clearLimitsError(slot)
        host.signedOut(slot, { error: status.quotaError })
        return
      }
      throw host.limitsError(slot, new Error(status.quotaError))
    }
    throw host.limitsError(slot, new Error(t('agent.unknownAccountReply', { agent: slot.name })))
  }

  let usage: VendorUsage | null
  try {
    usage =
      slot.def.id === 'kilo'
        ? await readKiloProfile(command.command, args, env, { platform: host.platform })
        : await readAuggieAccount(
            command.command,
            args,
            env,
            os.homedir(),
            now,
            host.runProgram ? { run: host.runProgram } : undefined,
          )
  } catch (error) {
    if (
      error instanceof SignInMissingError ||
      (error instanceof KiloProfileRefused && error.status === 401)
    ) {
      host.clearLimitsError(slot)
      host.signedOut(slot, { error })
      return
    }
    throw error
  }
  if (!usage) {
    throw host.limitsError(slot, new Error(t('agent.unknownAccountReply', { agent: slot.name })))
  }
  host.applyVendorUsage(slot, usage, now)
}

export interface LocalKeySignInHost {
  readonly platform: Platform
  readonly adaptersDir: string
  readonly homeDir?: string
  agentEnv(agentId: AgentId): Env
  envKeyIsSet?(agentId: AgentId, variable: string): boolean
  liveSessions(agentId: AgentId): number
  stopProcess(slot: Slot): Promise<void>
  setAccount(slot: Slot, account: AgentAccount): void
  signedOut(slot: Slot, options?: { localOnly?: boolean }): void
  signedInHook(agentId: AgentId): void
  logWarn(message: string): void
  zcodeConfigContext(slot: Slot): { env: Env; home: string; platform: Platform }
}

/**
 * Reads GLM Agent's sign-in state from `Z_AI_API_KEY` or `credentials.json` without launching
 * the process. Stops an idle running process and lifts `credentialExpired` when credentials change.
 */
export async function syncGlmSignIn(
  host: LocalKeySignInHost,
  slot: Slot,
  options?: { afterSignIn?: boolean; wasRequired?: boolean },
): Promise<void> {
  const env = host.agentEnv(slot.id)
  const hasEnvKey = host.envKeyIsSet?.(slot.id, GLM_API_KEY_VAR) === true
  const input = { env, home: host.homeDir ?? os.homedir(), platform: host.platform, hasEnvKey }
  const [state, credHash] = await Promise.all([readGlmSignInState(input), hashGlmCredential(input)])
  const prevFileKey = slot.apiKey
  const prevHash = slot.glmCredentialHash
  const prevSignIn = slot.signIn
  const keyChanged = prevHash !== null && credHash !== null && prevHash !== credHash
  slot.apiKey = state.fileKey
  slot.glmCredentialHash = credHash
  // Only count user sessions: hidden sessions run on the old key.
  if (
    (options?.afterSignIn || prevFileKey !== state.fileKey || keyChanged) &&
    slot.runtime &&
    host.liveSessions(slot.id) === 0
  ) {
    await host.stopProcess(slot)
  }
  if (state.signedIn) {
    if (options?.afterSignIn || keyChanged) slot.credentialExpired = false
    host.setAccount(slot, { kind: 'api_key', label: t('glm.account.apiKey'), email: null })
    if (options?.wasRequired && prevSignIn !== 'required') {
      host.signedInHook(slot.id)
    }
  } else {
    host.signedOut(slot, { localOnly: true })
  }
}

/**
 * 零解密探测 ZCode 的 OAuth/个人配置登录态，并在多账号隔离目录首次登录前排他初始化受管密钥文件。
 */
export async function syncZCodeSignIn(
  host: LocalKeySignInHost,
  slot: Slot,
  options?: { afterSignIn?: boolean },
): Promise<void> {
  const { env, home, platform } = host.zcodeConfigContext(slot)
  await ensureZCodeIsolatedSecret({ env, home, platform }).catch((error: unknown) => {
    host.logWarn(
      `${slot.name}: isolated credential secret setup failed: ${(error as Error).message}`,
    )
  })
  const credsFile = zcodeCredentialsFile(env, home, platform)
  const kettuDir = path.join(host.adaptersDir, EXTENSIONS_FOLDER, slot.def.id)
  const cacheFile = zcodeAccountCacheFile(kettuDir, credsFile, platform)
  const [state, rawCreds] = await Promise.all([
    inspectZCodeSignIn({ env, home, platform, cacheFile }),
    readFile(credsFile).catch(() => null),
  ])
  const credsDigest = rawCreds ? createHash('sha256').update(rawCreds).digest('hex') : 'missing'
  const nextKey =
    state.signedIn && state.account
      ? `signed-in:${state.account.kind}:${state.account.id ?? ''}:${state.account.email ?? ''}:${state.account.label}:${credsDigest}`
      : `signed-out:${credsDigest}`
  const prevKey = slot.zcodeCredentialKey
  slot.zcodeCredentialKey = nextKey
  const credChanged = prevKey !== null && prevKey !== nextKey
  if (state.signedIn && state.account) {
    if (options?.afterSignIn || credChanged) slot.credentialExpired = false
    host.setAccount(slot, state.account)
  } else {
    host.signedOut(slot, { localOnly: true })
  }
}
