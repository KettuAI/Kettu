// Harness-specific auth, credential-file, and CLI probe helpers for CodeBuddy, Cursor, Grok,
// and OpenCode. Keeps `agents.ts` and `limits.ts` concise while avoiding stale process caches.

import { createHash } from 'node:crypto'
import { lstat, readFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { AgentAccount, AgentProvider } from '@shared/agent-host'
import { signsInWithKeyOnly } from '@shared/agents'
import type { Platform } from '@shared/platform'
import type { AgentId } from '@shared/thread'
import { runProgram, type ProgramOptions, type ProgramRun } from '../adapter-install'
import type { CommandWords } from '../catalog'
import { codebuddyCredentialFile, codebuddyLogoutMarkerFile } from '../codebuddy/credentials'
import type { AgentConnection } from '../connection'
import { getEnv, type Env } from '../find-command'
import type { CursorSignIn } from '../vendor-usage/cursor'
import {
  parseGrokCliIdentity,
  parseGrokCliUsage,
  type GrokCliIdentity,
  type GrokCliUsageResult,
} from '../vendor-usage/grok'
import { throughGateway } from './accounts'
import { isAccountIdentitySwitch, withOperationTimeout } from './auth-refresh'
import type { AgentRuntime, AgentSessionHooks } from './deps'
import { agentError } from './errors'
import { liveSessionCount } from './hidden-activity'
import type { Slot } from './slot'

const MAX_CREDENTIAL_FILE_BYTES = 1024 * 1024

export interface CodebuddyDiskState {
  /** Prefixed state digest: `live:<sha256>`, `logged_out:<sha256>`, or `missing`. */
  hash: string
  hasFile: boolean
  loggedOut: boolean
  usesEnvKey: boolean
}

export interface CodebuddyLocalSyncResult {
  usesEnvKey: boolean
  changed: boolean
  renewed: boolean
  loggedOutExternally: boolean
  stoppedIdle: boolean
}

export interface CodebuddySyncHost {
  readonly platform: Platform
  readonly homeDir?: string
  readonly accountReadMs: number
  hooks(): AgentSessionHooks
  agentEnv(agentId: AgentId): Env
  ensureReady(agentId: AgentId): Promise<AgentRuntime>
  stopProcess(slot: Slot): Promise<void>
  readCodebuddySignIn(slot: Slot, connection: AgentConnection): Promise<void>
  hasLimits(agentId: AgentId): boolean
  refreshLimits(
    agentId: AgentId,
    options?: { force?: boolean; skipCooldown?: boolean },
  ): Promise<void>
  clearLimitsError(slot: Slot): void
  resetLimitsBackoff(slot: Slot): void
  signedOut(slot: Slot, options?: { localOnly?: boolean }): void
  hasStaleConfigOptions(agentId: AgentId): Promise<boolean>
  scheduleOptionsRefresh(slot: Slot): void
  logWarn(message: string): void
  emit(slot: Slot): void
}

export interface CursorSignInHost {
  hooks(): AgentSessionHooks
  setAccount(slot: Slot, account: AgentAccount): void
  signedOut(slot: Slot, options?: { localOnly?: boolean }): void
  stopProcess(slot: Slot): Promise<void>
}

export interface GrokCliHost {
  readonly platform: Platform
  readonly runProgram?: (options: ProgramOptions) => Promise<ProgramRun>
  agentEnv(agentId: AgentId): Env
  display(slot: Slot): CommandWords
  logWarn(message: string): void
}

async function fileExists(target: string): Promise<boolean> {
  try {
    await lstat(target)
    return true
  } catch {
    return false
  }
}

/** Directories and filenames watched for external CodeBuddy CLI credential/logout changes. */
export function codebuddyAuthWatchTargets(input: {
  env: Env
  home: string
  platform: Platform
}): { dir: string; names: string[] }[] {
  const file = codebuddyCredentialFile(input.env, input.home, input.platform)
  const marker = codebuddyLogoutMarkerFile(file)
  const p = input.platform === 'win32' ? path.win32 : path.posix
  return [{ dir: p.dirname(file), names: [p.basename(file), p.basename(marker)] }]
}

/**
 * Reads a non-sensitive state digest of CodeBuddy CLI's local credential file and `.logged-out`
 * marker so external re-logins, account switches, and logouts are distinguished from unchanged
 * expired credentials on disk.
 */
export async function readCodebuddyDiskState(input: {
  env: Env
  home: string
  platform: Platform
}): Promise<CodebuddyDiskState> {
  const usesEnvKey =
    Boolean(getEnv(input.env, 'CODEBUDDY_API_KEY', input.platform)?.trim()) ||
    Boolean(getEnv(input.env, 'CODEBUDDY_AUTH_TOKEN', input.platform)?.trim())
  const file = codebuddyCredentialFile(input.env, input.home, input.platform)
  const marker = codebuddyLogoutMarkerFile(file)
  const loggedOut = await fileExists(marker)

  let raw: Buffer | null = null
  try {
    const info = await lstat(file)
    if (info.isFile() && info.size <= MAX_CREDENTIAL_FILE_BYTES) {
      raw = await readFile(file)
    }
  } catch {
    raw = null
  }
  const hasFile = raw !== null
  if (loggedOut) {
    const digest = createHash('sha256')
      .update(raw ?? '')
      .digest('hex')
    return { hash: `logged_out:${digest}`, hasFile, loggedOut: true, usesEnvKey }
  }
  if (raw !== null) {
    const digest = createHash('sha256').update(raw).digest('hex')
    return { hash: `live:${digest}`, hasFile: true, loggedOut: false, usesEnvKey }
  }
  return { hash: 'missing', hasFile: false, loggedOut: false, usesEnvKey }
}

/**
 * Reconciles CodeBuddy CLI's local credential file against in-memory slot state and any running
 * idle `codebuddy --acp` process. Preserves `credentialExpired` while the exact same file remains
 * unchanged on disk, and self-heals + recycles idle processes when disk credentials change.
 */
export async function syncCodebuddyLocalCredentials(
  host: CodebuddySyncHost,
  slot: Slot,
): Promise<CodebuddyLocalSyncResult> {
  if (slot.def.id !== 'codebuddy' || signsInWithKeyOnly(slot.id)) {
    return {
      usesEnvKey: false,
      changed: false,
      renewed: false,
      loggedOutExternally: false,
      stoppedIdle: false,
    }
  }
  const state = await readCodebuddyDiskState({
    env: host.agentEnv(slot.id),
    home: host.homeDir ?? os.homedir(),
    platform: host.platform,
  })
  const prevHash = slot.codebuddyCredHash
  slot.codebuddyCredHash = state.hash

  if (state.usesEnvKey) {
    if (slot.limits.size > 0 || slot.balances.length > 0 || slot.limitsError !== null) {
      slot.limits.clear()
      slot.balances = []
      host.clearLimitsError(slot)
      host.emit(slot)
    }
    return {
      usesEnvKey: true,
      changed: false,
      renewed: false,
      loggedOutExternally: false,
      stoppedIdle: false,
    }
  }

  const changed = prevHash !== null && prevHash !== state.hash
  const prevWasLive = prevHash !== null && prevHash.startsWith('live:')
  const renewed = changed && state.hasFile && !state.loggedOut
  const loggedOutExternally =
    prevWasLive && (!state.hasFile || state.loggedOut) && !slot.apiKey && !throughGateway(slot)

  let stoppedIdle = false
  if (renewed) {
    slot.credentialExpired = false
    slot.authenticatedRun = null
    slot.limitsReadAt = 0
    host.resetLimitsBackoff(slot)
    await host.hooks().accountChanged(slot.id)
    if (slot.runtime && liveSessionCount(slot, host.hooks()) === 0) {
      await host.stopProcess(slot)
      stoppedIdle = true
    }
  } else if (loggedOutExternally) {
    slot.authenticatedRun = null
    if (slot.runtime && liveSessionCount(slot, host.hooks()) === 0) {
      await host.stopProcess(slot)
      stoppedIdle = true
    }
    host.signedOut(slot, { localOnly: true })
  }

  return { usesEnvKey: false, changed, renewed, loggedOutExternally, stoppedIdle }
}

/** Runs CodeBuddy's full account + limits refresh with disk-credential reconciliation. */
export async function refreshCodebuddyAccount(
  host: CodebuddySyncHost,
  slot: Slot,
  options: { force: boolean; afterSignIn: boolean },
): Promise<void> {
  const agentId = slot.id
  const disk = await syncCodebuddyLocalCredentials(host, slot)
  if (disk.loggedOutExternally) return
  const wasRunning = Boolean(slot.runtime && !slot.runtime.connection.isClosed)
  const runtime = await host.ensureReady(agentId)
  // A freshly started process already ran readCodebuddySignIn in startProcess; only re-read
  // when reusing an existing process.
  if (wasRunning && !signsInWithKeyOnly(agentId)) {
    await withOperationTimeout(
      host.readCodebuddySignIn(slot, runtime.connection),
      host.accountReadMs,
      `user info read timed out after ${host.accountReadMs}ms`,
    ).catch((error: unknown) => {
      host.logWarn(`${slot.name}: its user info read failed: ${(error as Error).message}`)
    })
  }
  if (slot.signIn === 'required' || slot.apiKey || disk.usesEnvKey || throughGateway(slot)) {
    if (slot.limits.size > 0 || slot.balances.length > 0 || slot.limitsError !== null) {
      slot.limits.clear()
      slot.balances = []
      host.clearLimitsError(slot)
      host.emit(slot)
    }
  } else if (!slot.credentialExpired && host.hasLimits(agentId)) {
    await host
      .refreshLimits(agentId, { force: options.force || options.afterSignIn })
      .catch((error: unknown) => {
        host.logWarn(`${slot.name}: the plan limits read failed: ${agentError(error).message}`)
      })
  }
  if (
    slot.signIn !== 'required' &&
    !slot.optionsRun &&
    runtime.connection.unpromptedSessions &&
    (options.afterSignIn ||
      disk.renewed ||
      !host.hooks().optionsKnown(agentId) ||
      (await host.hasStaleConfigOptions(agentId)))
  ) {
    host.scheduleOptionsRefresh(slot)
  }
}

/**
 * Applies a Cursor CLI `about` sign-in check to `slot` and recycles any idle `cursor-agent acp`
 * runtime when the account switched, logged out, or recovered from expired credentials.
 */
export async function applyCursorSignInResult(
  host: CursorSignInHost,
  slot: Slot,
  beforeAccount: AgentAccount | null,
  signIn: CursorSignIn,
): Promise<{ switched: boolean }> {
  const wasExpired = slot.credentialExpired
  if (signIn.account) {
    const switched = isAccountIdentitySwitch(beforeAccount, signIn.account)
    if (switched || wasExpired) {
      slot.authenticatedRun = null
      await host.hooks().accountChanged(slot.id)
      if (slot.runtime && liveSessionCount(slot, host.hooks()) === 0) {
        await host.stopProcess(slot)
      }
    }
    if (switched) slot.credentialExpired = false
    host.setAccount(slot, signIn.account)
    return { switched }
  }
  slot.authenticatedRun = null
  if (slot.runtime && liveSessionCount(slot, host.hooks()) === 0) {
    await host.stopProcess(slot)
  }
  host.signedOut(slot)
  return { switched: beforeAccount !== null && beforeAccount.kind !== 'none' }
}

/**
 * Builds a non-sensitive deterministic key of OpenCode's connected providers and their connected
 * accounts so external OpenCode DB account switches trigger runtime recycling and options refresh.
 */
export function openCodeConnectedAccountsKey(providers: readonly AgentProvider[]): string {
  const entries = providers
    .map((provider) => {
      const accounts = provider.accounts
        .filter((account) => !account.needsAuth)
        .map((account) => `${account.id}:${account.label}:${account.active === true ? '1' : '0'}`)
        .sort()
      return accounts.length > 0 ? `${provider.id}=${accounts.join(',')}` : null
    })
    .filter((entry): entry is string => entry !== null)
    .sort()
  return entries.join('|')
}

/** 解析当前 Grok CLI 去掉 ACP 启动参数后的命令、基础参数与环境变量。 */
export function grokCliBase(
  host: GrokCliHost,
  slot: Slot,
): { command: string; baseArgs: string[]; env: Record<string, string | undefined> } {
  const display = host.display(slot)
  const launched = slot.def.launch.kind === 'package' ? (slot.def.launch.args ?? []) : []
  const baseArgs =
    launched.length > 0 &&
    display.args.length >= launched.length &&
    launched.every(
      (arg, index) => display.args[display.args.length - launched.length + index] === arg,
    )
      ? display.args.slice(0, display.args.length - launched.length)
      : display.args
  const env = { ...host.agentEnv(slot.id), ...display.env }
  return { command: display.command, baseArgs, env }
}

/**
 * 带缓存、在途去重与超时保护地调用 `grok whoami`（缺邮箱或套餐时回退 `grok about`），
 * 用于在 `_x.ai/auth/info` 缺少邮箱时补全真实邮箱与订阅等级。
 */
export async function readGrokCliIdentity(
  host: GrokCliHost,
  slot: Slot,
  options: { force?: boolean } = {},
): Promise<GrokCliIdentity | null> {
  const CACHE_TTL_MS = 5 * 60_000
  const RETRY_TTL_MS = 60_000
  const RECENT_DEBOUNCE_MS = 5_000
  const TIMEOUT_MS = 8_000

  const cached = slot.grokIdentityCache
  if (cached) {
    const age = Date.now() - cached.at
    if (options.force) {
      if (age < RECENT_DEBOUNCE_MS) return cached.identity
    } else if (age < (cached.failed ? RETRY_TTL_MS : CACHE_TTL_MS)) {
      return cached.identity
    }
  }
  if (slot.grokIdentityRun) return slot.grokIdentityRun

  const run = (async (): Promise<GrokCliIdentity | null> => {
    const { command, baseArgs, env } = grokCliBase(host, slot)
    const exec = host.runProgram ?? runProgram
    const runSubcommand = async (
      subcommand: 'whoami' | 'about',
    ): Promise<GrokCliIdentity | null> => {
      try {
        const result = await exec({
          program: command,
          args: [...baseArgs, subcommand],
          cwd: os.homedir(),
          env,
          platform: host.platform,
          timeoutMs: TIMEOUT_MS,
        })
        return parseGrokCliIdentity({
          code: result.code,
          stdout: result.stdout,
          stderr: result.output.toString(),
        })
      } catch (error) {
        host.logWarn(`${slot.name}: grok ${subcommand} failed: ${(error as Error).message}`)
        return null
      }
    }

    const whoami = await runSubcommand('whoami')
    if (whoami?.email && whoami.tier) {
      slot.grokIdentityCache = { at: Date.now(), identity: whoami, failed: false }
      return whoami
    }

    const about = await runSubcommand('about')
    const mergedEmail = whoami?.email ?? about?.email ?? null
    const mergedTier = whoami?.tier ?? about?.tier ?? null
    const identity = mergedEmail || mergedTier ? { email: mergedEmail, tier: mergedTier } : null
    slot.grokIdentityCache = {
      at: Date.now(),
      identity,
      failed: !identity?.email,
    }
    return identity
  })().finally(() => {
    if (slot.grokIdentityRun === run) slot.grokIdentityRun = null
  })

  slot.grokIdentityRun = run
  return run
}

/**
 * 当新版 Grok（如 2.0 / 1.0.104 Cursor 统一构建）移除 `_x.ai/billing` 时，回退调用
 * `grok usage --json`（并在必要时再试纯文本 `grok usage`）读取套餐与用量。
 */
export async function readGrokCliUsage(
  host: GrokCliHost,
  slot: Slot,
  now: number,
): Promise<GrokCliUsageResult> {
  const { command, baseArgs, env } = grokCliBase(host, slot)
  const exec = host.runProgram ?? runProgram
  const runUsage = async (extraArgs: string[]): Promise<ProgramRun | null> => {
    try {
      return await exec({
        program: command,
        args: [...baseArgs, 'usage', ...extraArgs],
        cwd: os.homedir(),
        env,
        platform: host.platform,
        timeoutMs: 15_000,
      })
    } catch (error) {
      host.logWarn(
        `${slot.name}: grok usage ${extraArgs.join(' ')} failed: ${(error as Error).message}`,
      )
      return null
    }
  }

  const toUsageInput = (run: ProgramRun) => ({
    code: run.code,
    stdout: run.stdout,
    stderr: run.output.toString(),
  })

  const jsonRun = await runUsage(['--json'])
  if (jsonRun) {
    const input = toUsageInput(jsonRun)
    const parsed = parseGrokCliUsage(input, now)
    if (parsed.kind !== 'unavailable') return parsed
    // 若命令明确说明当前路由/后台不支持 `grok usage`，无需重复再跑一次纯文本命令。
    if (
      /can't show your plan's usage|can't report usage yet/i.test(
        `${input.stdout}\n${input.stderr}`,
      )
    ) {
      return parsed
    }
  }
  const plainRun = await runUsage([])
  return plainRun ? parseGrokCliUsage(toUsageInput(plainRun), now) : { kind: 'unavailable' }
}
