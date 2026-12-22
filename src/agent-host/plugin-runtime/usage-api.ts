// Read-only plugin API for cached per-account subscription quota snapshots (`usage.limits.list`).
// Enforces the dedicated `usage.read` permission, reads strictly from existing cached snapshots
// without triggering upstream provider requests, sanitizes all PII/secrets, derives stable opaque
// SHA-256 identifiers (`hostId` and `accountKey`), and represents missing metrics as `null`.

import { createHash } from 'node:crypto'
import type { PlanLimit } from '@shared/agent-host'
import { isAgentId, sortAgentIds, type AgentId } from '@shared/agents'
import type { AgentLimitWindow, AgentLimitWindows } from '@shared/host-dispatch'
import type { CachedAgentUsageSnapshot } from '../agent-manager/deps'
import type { PluginApiCall } from './call'

/** Dependencies injected by AgentHost to serve cached subscription quota snapshots to plugins. */
export interface PluginUsageDeps {
  /** Raw local host identifier used only to derive a stable, opaque, non-PII `hostId`. */
  hostId(): string
  /** Pure read-only cached quota snapshots (never triggers upstream provider requests). */
  cachedLimits(agentId?: AgentId): readonly CachedAgentUsageSnapshot[]
  /** Persisted user-defined display order of agents on this host. */
  agentOrder?: () => readonly AgentId[] | undefined
}

/** One sanitized subscription quota window returned by `usage.limits.list`. */
export interface PluginUsageLimitWindow {
  window: string
  label: string
  usedPercent: number | null
  remainingPercent: number | null
  resetsAt: number | null
  updatedAt: number | null
  state: 'ok' | 'warning' | 'reached' | null
  extraUsage: boolean
  models: string[] | null
}

/** One sanitized per-account subscription quota snapshot returned by `usage.limits.list`. */
export interface PluginUsageAccountLimits {
  accountKey: string
  hostId: string
  agentId: AgentId
  harnessId: string
  agentName: string
  planLabel: string | null
  planTier: string | null
  accountKind: 'account' | 'api_key' | 'external' | 'gateway' | 'none' | null
  status: 'ok' | 'warning' | 'reached' | 'unavailable' | 'unknown'
  windows: PluginUsageLimitWindow[]
  updatedAt: number | null
}

/** Response payload of `usage.limits.list`. */
export interface PluginUsageLimitsListResult {
  hostId: string
  accounts: PluginUsageAccountLimits[]
}

const HOST_HASH_PREFIX = 'kettu:usage-host:v1\0'
const ACCOUNT_HASH_PREFIX = 'kettu:usage-account:v1\0'

// Patterns that indicate PII (emails) or credential material (tokens, JWTs, cookies, API keys).
const EMAIL_RE = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i
const AUTH_SCHEME_RE = /\b(?:bearer|basic)\s+[A-Za-z0-9._~+/=-]{8,}/i
const HEADER_SECRET_RE = /\b(?:set-cookie|cookie|authorization)\s*:/i
const KNOWN_TOKEN_RE =
  /\b(?:sk-[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9]{12,}|github_pat_[A-Za-z0-9_]{12,}|AIza[0-9A-Za-z_-]{16,}|xox[baprs]-[0-9A-Za-z-]{10,}|ya29\.[0-9A-Za-z._-]{12,}|ant-[A-Za-z0-9_-]{8,})\b/
const JWT_RE = /\beyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\b/
const KV_SECRET_RE =
  /\b(?:access_token|refresh_token|id_token|api_key|apikey|session_id|session|token|secret|password|cookie)\s*[:=]\s*[^\s;,]{4,}/i

function sha256Hex(input: string): string {
  return createHash('sha256').update(input, 'utf8').digest('hex')
}

/** Derives a stable, opaque, non-PII host identifier from a raw host name or id. */
export function stableHostId(rawHostId: string): string {
  const normalized = rawHostId.trim().toLowerCase() || 'local'
  return `host_${sha256Hex(`${HOST_HASH_PREFIX}${normalized}`).slice(0, 16)}`
}

/**
 * Derives a stable, opaque, non-PII account identifier from `agentId` and normalized account
 * identity (e.g. lowercased email when known, else the managed slot key).
 */
export function stableAccountKey(agentId: AgentId, accountIdentity: string | null): string {
  const normalized = typeof accountIdentity === 'string' ? accountIdentity.trim().toLowerCase() : ''
  const identity = normalized.length > 0 ? `email:${normalized}` : `slot:${agentId}`
  return `acct_${sha256Hex(`${ACCOUNT_HASH_PREFIX}${agentId}\0${identity}`).slice(0, 24)}`
}

/** Returns true when `text` contains an email address, token, JWT, cookie, or credential pattern. */
export function containsSensitivePii(text: string): boolean {
  return (
    EMAIL_RE.test(text) ||
    AUTH_SCHEME_RE.test(text) ||
    HEADER_SECRET_RE.test(text) ||
    KNOWN_TOKEN_RE.test(text) ||
    JWT_RE.test(text) ||
    KV_SECRET_RE.test(text)
  )
}

function sanitizeOptionalText(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const cleaned = value.replace(/[\r\n\t]+/g, ' ').trim()
  if (cleaned.length === 0 || containsSensitivePii(cleaned)) return null
  return cleaned
}

function normalizeUsedPercent(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null
  const clamped = Math.min(100, Math.max(0, value))
  return Math.round(clamped * 100) / 100
}

function deriveRemainingPercent(usedPercent: number | null): number | null {
  if (usedPercent === null) return null
  return Math.min(100, Math.max(0, Math.round((100 - usedPercent) * 100) / 100))
}

function normalizeTimestamp(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return null
  return Math.trunc(value)
}

function normalizeWindowState(value: unknown): PluginUsageLimitWindow['state'] {
  return value === 'ok' || value === 'warning' || value === 'reached' ? value : null
}

function normalizeAccountKind(value: unknown): PluginUsageAccountLimits['accountKind'] {
  return value === 'account' ||
    value === 'api_key' ||
    value === 'external' ||
    value === 'gateway' ||
    value === 'none'
    ? value
    : null
}

function sanitizeWindow(limit: PlanLimit): PluginUsageLimitWindow {
  const usedPercent = normalizeUsedPercent(limit.usedPercent)
  const remainingPercent = deriveRemainingPercent(usedPercent)
  const resetsAt = normalizeTimestamp(limit.resetsAt)
  const updatedAt = normalizeTimestamp(limit.observedAt)
  const state = normalizeWindowState(limit.state)
  const windowId = sanitizeOptionalText(limit.window) ?? 'window'
  const label = sanitizeOptionalText(limit.label) ?? windowId
  const models = Array.isArray(limit.models)
    ? limit.models
        .map((model) => sanitizeOptionalText(model))
        .filter((model): model is string => model !== null)
    : []

  return {
    window: windowId,
    label,
    usedPercent,
    remainingPercent,
    resetsAt,
    updatedAt,
    state,
    extraUsage: limit.extraUsage === true,
    models: models.length > 0 ? models : null,
  }
}

/** What `list_agents` tells of the cached windows: nothing of the account, plan or sign-in. */
export function agentLimitWindows(
  snapshots: readonly CachedAgentUsageSnapshot[],
): AgentLimitWindows {
  const out: AgentLimitWindows = {}
  for (const { agentId, limits } of snapshots) {
    if (limits.length === 0) continue
    out[agentId] = limits.map((limit): AgentLimitWindow => {
      const { label, remainingPercent, resetsAt, updatedAt, state, extraUsage } =
        sanitizeWindow(limit)
      return {
        window: label,
        // An agent may only say that a window is used up, without a percentage.
        remainingPercent: remainingPercent ?? (state === 'reached' && !extraUsage ? 0 : null),
        resetsAt,
        readAt: updatedAt,
      }
    })
  }
  return out
}

function deriveAccountStatus(
  snapshot: CachedAgentUsageSnapshot,
  windows: readonly PluginUsageLimitWindow[],
): PluginUsageAccountLimits['status'] {
  if (windows.length === 0) {
    if (snapshot.limitsUnsupported || snapshot.limitsReason !== null || !snapshot.hasLimits) {
      return 'unavailable'
    }
    return 'unknown'
  }
  if (
    windows.some(
      (window) =>
        !window.extraUsage &&
        (window.state === 'reached' || (window.usedPercent !== null && window.usedPercent >= 100)),
    )
  ) {
    return 'reached'
  }
  if (
    windows.some(
      (window) =>
        window.state === 'warning' || (window.usedPercent !== null && window.usedPercent >= 90),
    )
  ) {
    return 'warning'
  }
  if (windows.some((window) => window.state === 'ok' || window.usedPercent !== null)) {
    return 'ok'
  }
  return 'unknown'
}

function sanitizeAccountSnapshot(
  snapshot: CachedAgentUsageSnapshot,
  hostId: string,
): PluginUsageAccountLimits {
  const windows = snapshot.limits.map(sanitizeWindow)
  const timestamps = [
    normalizeTimestamp(snapshot.limitsReadAt),
    ...windows.map((window) => window.updatedAt),
  ].filter((ts): ts is number => ts !== null)
  const updatedAt = timestamps.length > 0 ? Math.max(...timestamps) : null

  const fallbackName = sanitizeOptionalText(snapshot.harnessName) ?? snapshot.harnessId
  const agentName = sanitizeOptionalText(snapshot.agentName) ?? fallbackName
  const planLabel = sanitizeOptionalText(snapshot.account?.label)
  const planTier = sanitizeOptionalText(snapshot.account?.tier)
  const accountKind = normalizeAccountKind(snapshot.account?.kind)
  const identity = snapshot.accountIdentity ?? snapshot.account?.email ?? null

  return {
    accountKey: stableAccountKey(snapshot.agentId, identity),
    hostId,
    agentId: snapshot.agentId,
    harnessId: snapshot.harnessId,
    agentName,
    planLabel,
    planTier,
    accountKind,
    status: deriveAccountStatus(snapshot, windows),
    windows,
    updatedAt,
  }
}

function parseListOptions(input: unknown): { agentId?: AgentId } {
  if (input === undefined) return {}
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    throw new Error('The options must be an object')
  }
  const obj = input as Record<string, unknown>
  for (const key of Object.keys(obj)) {
    if (key !== 'agentId') {
      throw new Error(`The options have no option ${key.slice(0, 100)}`)
    }
  }
  if (obj.agentId === undefined) return {}
  if (!isAgentId(obj.agentId)) {
    throw new Error('agentId must be a valid agent id')
  }
  return { agentId: obj.agentId }
}

/** Registers the read-only `usage.limits.list` plugin API call gated by `usage.read`. */
export function usageCalls(deps?: PluginUsageDeps): Record<string, PluginApiCall> {
  return {
    'usage.limits.list': {
      permission: 'usage.read',
      run: (_, [input]): PluginUsageLimitsListResult => {
        const { agentId } = parseListOptions(input)
        if (!deps) {
          throw new Error('usage.limits.list is unavailable in this host')
        }
        const hostId = stableHostId(deps.hostId())
        const raw = deps.cachedLimits(agentId)
        const order = new Map(
          sortAgentIds(
            raw.map((entry) => entry.agentId),
            deps.agentOrder?.(),
          ).map((id, index) => [id, index]),
        )
        const accounts = [...raw]
          .sort((a, b) => (order.get(a.agentId) ?? 0) - (order.get(b.agentId) ?? 0))
          .map((snapshot) => sanitizeAccountSnapshot(snapshot, hostId))
        return { hostId, accounts }
      },
    },
  }
}
