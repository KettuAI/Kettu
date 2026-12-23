// Read-only plugin API for cached per-account subscription quota snapshots (`usage.limits.list`)
// and for the numbers of use Kettu keeps in quarter hours (`usage.buckets.list`).
// Enforces the dedicated `usage.read` permission, reads strictly from what is stored already
// without triggering upstream provider requests, sanitizes all PII/secrets, derives stable opaque
// SHA-256 identifiers (`hostId` and `accountKey`), and represents missing metrics as `null`.
// Neither says what was asked or answered, and a project is named by its key, never by its folder.

import { createHash } from 'node:crypto'
import type { PlanLimit } from '@shared/agent-host'
import { harnessOf, isAgentId, sortAgentIds, type AgentId } from '@shared/agents'
import type { AgentLimitWindow, AgentLimitWindows } from '@shared/host-dispatch'
import type { UsageSource } from '@shared/usage'
import type { CachedAgentUsageSnapshot } from '../agent-manager/deps'
import type { BucketPage, BucketQuery } from '../usage/db'
import { QUARTER_MS } from '../usage/model'
import { oneOf, optionalText, options, whole } from './args'
import type { PluginApiCall } from './call'
import type { PluginProjectRefs } from './project-refs'

/** Dependencies injected by AgentHost to serve cached subscription quota snapshots to plugins. */
export interface PluginUsageDeps {
  /** Raw local host identifier used only to derive a stable, opaque, non-PII `hostId`. */
  hostId(): string
  /** Pure read-only cached quota snapshots (never triggers upstream provider requests). */
  cachedLimits(agentId?: AgentId): readonly CachedAgentUsageSnapshot[]
  /** Persisted user-defined display order of agents on this host. */
  agentOrder?: () => readonly AgentId[] | undefined
  /** The stored numbers of use; absent where Kettu keeps none. */
  buckets?: PluginUsageBuckets
}

/** What `usage.buckets.list` reads of the usage manager. */
export interface PluginUsageBuckets {
  read(query: BucketQuery): Promise<BucketPage>
  /** Every folder use is stored under, with the project it counts for. */
  folders(): Promise<{ folder: string; project: string | null }[]>
  /** The project a stored folder counts for; null for none. */
  projectOf(folder: string): string | null
  /** Which source Kettu's own Usage page counts for each agent. */
  sources(): Partial<Record<AgentId, UsageSource>>
  refs: Pick<PluginProjectRefs, 'of'>
}

export interface PluginUsageBucket {
  quarterMs: number
  source: UsageSource
  agentId: AgentId
  harnessId: string
  accountKey: string
  projectKey: string | null
  model: string
  rows: number
  turns: number
  inputTokens: number
  outputTokens: number
  reasoningTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  cacheWrite1hTokens: number
  estUsd: number | null
  counted: boolean
}

export interface PluginUsageBucketsListResult {
  hostId: string
  buckets: PluginUsageBucket[]
  nextCursor: string | null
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

export function sanitizeOptionalText(value: unknown): string | null {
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

/** An account's cached windows as plugins see them. */
export function limitWindows(limits: readonly PlanLimit[]): PluginUsageLimitWindow[] {
  return limits.map(sanitizeWindow)
}

/** An account's name as plugins see it; null when it is an address or a credential. */
export function accountLabel(name: string | undefined): string | null {
  return sanitizeOptionalText(name)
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

/** The account an agent is signed in to now, by the key `usage.limits.list` gives it too. */
export function agentAccountKey(
  agentId: AgentId,
  cachedLimits: PluginUsageDeps['cachedLimits'],
): string {
  const [snapshot] = cachedLimits(agentId)
  return stableAccountKey(agentId, snapshot?.accountIdentity ?? snapshot?.account?.email ?? null)
}

const BUCKETS_DEFAULT = 500
const BUCKETS_LIMIT = 2_000
/** The most a page of quarter hours holds as JSON, well under what may cross at once. */
const BUCKETS_PAGE_CHARS = 800_000
const TIME_MAX = 8_640_000_000_000_000
const CURSOR = /^[0-9]{1,12}$/

interface BucketsQuery {
  query: BucketQuery
  projectKey: string | undefined
}

function parseBucketsOptions(input: unknown): BucketsQuery {
  const o = options(input, ['from', 'to', 'agentId', 'projectKey', 'source', 'limit', 'cursor'])
  for (const key of ['from', 'to']) {
    if (o[key] === undefined) throw new Error(`${key} is missing: give a time in milliseconds`)
  }
  const from = whole(o, 'from', 0, TIME_MAX, 0)
  const to = whole(o, 'to', 0, TIME_MAX, 0)
  if (to <= from) throw new Error('to must be later than from')
  const { agentId } = o
  if (agentId !== undefined && !isAgentId(agentId)) {
    throw new Error('agentId must be a valid agent id')
  }
  const cursor = optionalText(o, 'cursor', 20)
  if (cursor !== undefined && !CURSOR.test(cursor)) {
    throw new Error('cursor must be the nextCursor of the page before')
  }
  const source = oneOf(o, 'source', ['kettu', 'log'])
  // A quarter hour belongs to the range it starts in, so ranges side by side share none.
  const first = Math.ceil(from / QUARTER_MS)
  return {
    query: {
      from: Math.max(first, cursor === undefined ? 0 : Number(cursor)),
      to: Math.ceil(to / QUARTER_MS),
      ...(agentId === undefined ? {} : { agentId }),
      ...(source === undefined ? {} : { source }),
      limit: whole(o, 'limit', 1, BUCKETS_LIMIT, BUCKETS_DEFAULT),
    },
    projectKey: optionalText(o, 'projectKey', 500),
  }
}

/** A page's quarter hours by agent, project and model, with a project's worktrees added to it. */
async function listBuckets(
  { query, projectKey }: BucketsQuery,
  deps: PluginUsageDeps,
  store: PluginUsageBuckets,
): Promise<{ buckets: PluginUsageBucket[]; nextCursor: string | null }> {
  let projects: string[] | undefined
  if (projectKey !== undefined) {
    const folders = await store.folders()
    const refs = await store.refs.of(folders.map((item) => item.project))
    projects = folders.filter((_, i) => refs[i]?.projectKey === projectKey).map((f) => f.folder)
    if (projects.length === 0) return { buckets: [], nextCursor: null }
  }
  const { rows, next } = await store.read({ ...query, ...(projects ? { projects } : {}) })
  const folders = [...new Set(rows.map((row) => row.project))]
  const refs = await store.refs.of(folders.map((folder) => store.projectOf(folder)))
  const keys = new Map(folders.map((folder, i) => [folder, refs[i]?.projectKey ?? null]))
  const sources = store.sources()
  const accounts = new Map<AgentId, string>()
  const merged = new Map<string, PluginUsageBucket>()
  for (const row of rows) {
    const { agentId } = row
    let accountKey = accounts.get(agentId)
    if (accountKey === undefined) {
      accountKey = agentAccountKey(agentId, deps.cachedLimits)
      accounts.set(agentId, accountKey)
    }
    const key = keys.get(row.project) ?? null
    const model = sanitizeOptionalText(row.model) ?? ''
    const id = JSON.stringify([row.quarter, row.source, agentId, model, key])
    const known = merged.get(id)
    const sum = (field: keyof PluginUsageBucket, more: number): number =>
      ((known?.[field] as number | undefined) ?? 0) + more
    merged.set(id, {
      quarterMs: row.quarter * QUARTER_MS,
      source: row.source,
      agentId,
      harnessId: harnessOf(agentId),
      accountKey,
      projectKey: key,
      model,
      rows: sum('rows', row.requests),
      turns: sum('turns', row.turns),
      inputTokens: sum('inputTokens', row.input),
      outputTokens: sum('outputTokens', row.output),
      reasoningTokens: sum('reasoningTokens', row.reasoning),
      cacheReadTokens: sum('cacheReadTokens', row.cacheRead),
      cacheWriteTokens: sum('cacheWriteTokens', row.cacheWrite),
      cacheWrite1hTokens: sum('cacheWrite1hTokens', row.cacheWrite1h),
      estUsd: row.cost === null ? (known?.estUsd ?? null) : (known?.estUsd ?? 0) + row.cost,
      counted: sources[agentId] === row.source,
    })
  }
  const buckets = [...merged.values()]
  let size = JSON.stringify(buckets).length
  let nextCursor = next === null ? null : String(next)
  // Long names can make a page too large to cross; its last quarter hours then start the next one.
  while (size > BUCKETS_PAGE_CHARS && buckets[0]!.quarterMs !== buckets.at(-1)!.quarterMs) {
    const last = buckets.at(-1)!.quarterMs
    const from = buckets.findIndex((bucket) => bucket.quarterMs === last)
    size -= JSON.stringify(buckets.splice(from)).length
    nextCursor = String(last / QUARTER_MS)
  }
  return { buckets, nextCursor }
}

/** Registers the read-only calls of the `usage.read` permission. */
export function usageCalls(deps?: PluginUsageDeps): Record<string, PluginApiCall> {
  return {
    'usage.limits.list': {
      permission: 'usage.read',
      run: (_, [input]): PluginUsageLimitsListResult => {
        if (input === null) throw new Error('The options must be an object')
        const { agentId } = options(input, ['agentId'])
        if (agentId !== undefined && !isAgentId(agentId)) {
          throw new Error('agentId must be a valid agent id')
        }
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
    'usage.buckets.list': {
      permission: 'usage.read',
      run: async (_, [input]): Promise<PluginUsageBucketsListResult> => {
        const query = parseBucketsOptions(input)
        if (!deps?.buckets) throw new Error('usage.buckets.list is unavailable in this host')
        return {
          hostId: stableHostId(deps.hostId()),
          ...(await listBuckets(query, deps, deps.buckets)),
        }
      },
    },
  }
}
