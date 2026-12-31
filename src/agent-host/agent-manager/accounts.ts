// The account an agent is signed in to, and whether it or its limits changed.

import type {
  AgentAccount,
  AgentProvider,
  AgentStatus,
  LimitsErrorAction,
} from '@shared/agent-host'
import type { Platform } from '@shared/platform'
import type { EffectiveAgentProxy } from '@shared/settings'
import { ZCODE_HTTP_PROXY_VAR, ZCODE_NO_PROXY_VAR } from '../zcode/credentials'
import { OAUTH_ACCOUNT_LABEL } from '../claude/reports'
import { deleteEnv, type Env } from '../find-command'
import type { Slot } from './slot'

interface OpenCodeProviderSnapshot {
  id: string
  accounts: readonly AgentProvider['accounts'][number][]
}

interface AccountSnapshot {
  signIn: AgentStatus['signIn']
  kind: AgentAccount['kind'] | null
  email: string | null
  /** The vendor's account behind the sign-in, such as one of an email's workspaces. */
  id: string | null
  label: string | null
  signInMethod: string | null
  /** OpenCode 已连接服务商的结构化身份快照；本进程尚未完成首次读取或非 OpenCode 时为 null。 */
  openCodeProviders: readonly OpenCodeProviderSnapshot[] | null
  isOpenCode: boolean
  /** Pi 已探测到的模型供应商快照；非 Pi 或尚未探测时为 null。 */
  modelProvidersKey: string | null
}

/**
 * 判断两个 OpenCode 服务商账号列表是否代表同一组凭证。
 * `/api/credential` 瞬时失败或服务端跳过凭证表查询时会省略 `active`，缺失的 `active` 不视为账号切换。
 */
export function sameOpenCodeAccounts(
  before: readonly AgentProvider['accounts'][number][],
  after: readonly AgentProvider['accounts'][number][],
): boolean {
  if (before.length !== after.length) return false
  return before.every((prev, index) => {
    const next = after[index]!
    if (prev.id !== next.id || prev.method !== next.method || prev.needsAuth !== next.needsAuth) {
      return false
    }
    // 环境变量凭证没有唯一 id，此时 label 即环境变量名；持久化凭证以 id 为准，允许显示名微调。
    if (prev.id === null && prev.label !== next.label) return false
    return prev.active === undefined || next.active === undefined || prev.active === next.active
  })
}

/**
 * 提取 OpenCode 已连接服务商的规范化快照：忽略未连接项及其外部列表顺序波动，按 id 稳定排序。
 */
function openCodeProviderSnapshot(slot: Slot): readonly OpenCodeProviderSnapshot[] | null {
  if (slot.def.id !== 'opencode' || slot.providersReadAt === 0) return null
  return slot.providers
    .map((provider) => ({
      id: provider.id,
      accounts: provider.accounts.filter((account) => !account.needsAuth),
    }))
    .filter((provider) => provider.accounts.length > 0)
    .sort((a, b) => a.id.localeCompare(b.id))
}

function sameOpenCodeProviders(
  before: readonly OpenCodeProviderSnapshot[],
  after: readonly OpenCodeProviderSnapshot[],
): boolean {
  if (before.length !== after.length) return false
  return before.every((prev, index) => {
    const next = after[index]!
    return prev.id === next.id && sameOpenCodeAccounts(prev.accounts, next.accounts)
  })
}

export function sameEmail(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase()
}

/** Tells the accounts of one agent apart, for what is kept in memory for each. */
export function accountKey({ account }: Slot): string {
  return JSON.stringify([account?.kind, account?.id, account?.email, account?.label])
}

export function accountSnapshot(slot: Slot): AccountSnapshot {
  const modelProvidersKey =
    slot.def.id === 'pi' && slot.modelProviders !== null
      ? slot.modelProviders
          .map((provider) => `${provider.id}:${provider.models}`)
          .sort()
          .join(',')
      : null
  return {
    signIn: slot.signIn,
    kind: slot.account?.kind ?? null,
    email: slot.account?.email ?? null,
    id: slot.account?.id ?? null,
    label: slot.account?.label ?? null,
    signInMethod: slot.signInMethod,
    openCodeProviders: openCodeProviderSnapshot(slot),
    isOpenCode: slot.def.id === 'opencode',
    modelProvidersKey,
  }
}

/**
 * Whether two snapshots represent a real sign-in or account switch rather than an initial
 * discovery or metadata enrichment (such as filling in an email, tier, or expiry).
 */
export function accountIdentityChanged(before: AccountSnapshot, after: AccountSnapshot): boolean {
  if (before.signIn !== after.signIn) {
    if (
      (before.signIn === 'signed-in' && after.signIn === 'required') ||
      (before.signIn === 'required' && after.signIn === 'signed-in') ||
      (before.signIn === 'unknown' && after.signIn === 'required')
    ) {
      return true
    }
  }
  if (
    before.signInMethod !== null &&
    after.signInMethod !== null &&
    before.signInMethod !== after.signInMethod
  ) {
    return true
  }
  if (
    before.modelProvidersKey !== null &&
    after.modelProvidersKey !== null &&
    before.modelProvidersKey !== after.modelProvidersKey
  ) {
    return true
  }
  // OpenCode 统一按已连接服务商的结构化凭证快照判别账号切换，避免首次建基线或外部列表波动落入 external.label 误判。
  if (before.isOpenCode || after.isOpenCode) {
    if (before.openCodeProviders === null || after.openCodeProviders === null) {
      return false
    }
    return !sameOpenCodeProviders(before.openCodeProviders, after.openCodeProviders)
  }
  const beforeKind = before.kind === 'none' ? null : before.kind
  const afterKind = after.kind === 'none' ? null : after.kind
  if (beforeKind !== null && afterKind === null) return true
  if (beforeKind !== null && afterKind !== null && beforeKind !== afterKind) return true
  if (beforeKind !== null && afterKind !== null && beforeKind === afterKind) {
    if (before.email !== null && after.email !== null && before.email !== after.email) return true
    if (before.id !== null && after.id !== null && before.id !== after.id) return true
    if (beforeKind === 'external' && before.label && after.label && before.label !== after.label) {
      return true
    }
    if (
      beforeKind === 'account' &&
      before.email === null &&
      after.email === null &&
      (before.id === null || after.id === null) &&
      before.label &&
      after.label &&
      before.label !== OAUTH_ACCOUNT_LABEL &&
      after.label !== OAUTH_ACCOUNT_LABEL &&
      before.label !== after.label
    ) {
      return true
    }
  }
  return false
}

/**
 * Whether a signed-in agent's account changed in a way that can unlock or change its available
 * models (subscription plan/tier change, auth kind switch, or account email switch). Initial
 * discovery (`before === null`), sign-out, and pure metadata enrichment (filling in a previously
 * unset email/tier or resolving a generic OAuth placeholder label) return false.
 */
export function accountModelsMayHaveChanged(
  slot: Slot,
  before: AgentAccount | null,
  after: AgentAccount | null,
): boolean {
  if (!before || !after) return false
  if (before.kind === 'none' || after.kind === 'none') return false
  if (before.kind !== after.kind) return true
  const sameCodebuddyAccount =
    slot.def.id === 'codebuddy' &&
    before.id !== undefined &&
    after.id !== undefined &&
    before.id === after.id
  if (
    !sameCodebuddyAccount &&
    before.label &&
    after.label &&
    before.label !== OAUTH_ACCOUNT_LABEL &&
    before.label !== after.label
  ) {
    return true
  }
  if (before.tier && after.tier && before.tier !== after.tier) return true
  if (
    (slot.def.id === 'codex' || slot.def.id === 'codebuddy') &&
    ((before.email !== null && after.email !== null && before.email !== after.email) ||
      (before.id !== undefined && after.id !== undefined && before.id !== after.id))
  ) {
    return true
  }
  return false
}

/**
 * The agent's models go through a gateway, which has no plan: a sign-in it keeps, such as Codex's
 * ChatGPT one under a provider of the user's own, still answers for a plan that holds nothing back.
 */
export function throughGateway(slot: Slot): boolean {
  return slot.account?.kind === 'gateway'
}

/** Codex only exposes rate limits for ChatGPT subscriptions, never for API-key accounts. */
export function codexWithoutChatGptAuth(slot: Slot): boolean {
  return slot.def.id === 'codex' && slot.account?.kind === 'api_key'
}

/** Claude Code 仅官方订阅账号拥有套餐配额；自定义网关、API key 和第三方云服务商均无套餐配额。 */
export function claudeWithoutSubscription(slot: Slot): boolean {
  return (
    slot.def.id === 'claude-code' &&
    slot.account !== null &&
    slot.account.kind !== 'account' &&
    slot.account.kind !== 'none'
  )
}

/** Whether a limits-read error reflects an auth mode that cannot read plan limits until auth changes. */
export function isPermanentLimitsError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? '')
  return /chatgpt authentication required/i.test(message)
}

/** Whether two effective per-agent proxy decisions produce the same runtime proxy env. */
export function sameEffectiveAgentProxy(a: EffectiveAgentProxy, b: EffectiveAgentProxy): boolean {
  if (a.kind !== b.kind) return false
  if (a.kind === 'custom' && b.kind === 'custom') {
    return a.url.trim() === b.url.trim() && a.noProxy.trim() === b.noProxy.trim()
  }
  return true
}

/** Removes inherited ZCode-specific proxy variables before applying an explicit per-agent override. */
export function stripZCodeProxyEnv(env: Env, platform: Platform): Env {
  const out: Env = { ...env }
  deleteEnv(out, ZCODE_HTTP_PROXY_VAR, platform)
  deleteEnv(out, ZCODE_NO_PROXY_VAR, platform)
  if (platform !== 'win32') {
    deleteEnv(out, ZCODE_HTTP_PROXY_VAR.toLowerCase(), platform)
    deleteEnv(out, ZCODE_NO_PROXY_VAR.toLowerCase(), platform)
  }
  return out
}

/** Maps a failed request to the agent to the port error the renderer acts on. */
export function sameLimitsErrorAction(
  a: LimitsErrorAction | null,
  b: LimitsErrorAction | null,
): boolean {
  if (a === b) return true
  if (!a || !b) return false
  return a.kind === b.kind && a.url === b.url && a.learnMoreUrl === b.learnMoreUrl
}
