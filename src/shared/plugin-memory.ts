// Shared wire contract and strict runtime validators for pluggable `memoryBackend` plugins:
// - Defines the `extensions["sh.kettu"].memoryBackend` manifest declaration and normalized backend
//   IDs (`'builtin'` or `plugin:<pluginId>:<backendId>`).
// - Defines the 7 `memory.*` hook events, request payloads, response shapes, and structured errors.
// - Strictly validates all cross-sandbox data (IDs, bounds, HTTPS-only externalUrl, error codes).

import { longer } from './artifacts'
import type { MemoryLayer } from './memory'
import type { PluginTexts } from './plugins'

/** Built-in local Markdown memory backend identifier. */
export const BUILTIN_MEMORY_BACKEND_ID = 'builtin' as const

/** Valid short identifier for `extensions["sh.kettu"].memoryBackend.id`. */
export const PLUGIN_MEMORY_BACKEND_ID = /^[a-z][a-z0-9-]{0,39}$/

/** Installed plugin ID format (matches `PLUGIN_ID` in `src/shared/plugins.ts`). */
const INSTALLED_PLUGIN_ID = /^p[0-9a-f]{12}$/

/** Activation trigger prefix that wakes a memory backend plugin's script on demand. */
export const PLUGIN_MEMORY_TRIGGER_PREFIX = 'memoryBackend:'

/** Normalized plugin memory backend ID prefix. */
const MEMORY_BACKEND_PREFIX = 'plugin:'

/** Valid external memory entry ID: 1..128 safe ASCII characters, no whitespace or brackets. */
export const PLUGIN_MEMORY_ENTRY_ID = /^[A-Za-z0-9._:/-]{1,128}$/

/** All supported memory layers in canonical order. */
export const MEMORY_LAYERS = ['global', 'project', 'bot'] as const satisfies readonly MemoryLayer[]

/** Manifest and cross-sandbox payload limits for memory backend plugins. */
export const PLUGIN_MEMORY_LIMITS = {
  title: 80,
  manifestDescription: 300,
  entryTitle: 80,
  entryDescription: 200,
  entryBody: 8_000,
  externalUrl: 2_048,
  maxListLimit: 100,
  maxSessionContextEntries: 200,
  maxSessionContextTextChars: 32_000,
  maxSummaryChars: 500,
  maxErrorMessageChars: 500,
  maxSourceChars: 128,
  maxProjectKeyChars: 200,
  maxProjectNameChars: 200,
  maxBotIdChars: 80,
  maxBotNameChars: 200,
  maxQueryChars: 200,
} as const

/** Hard wall-clock deadlines for time-sensitive memory backend plugin hooks (milliseconds). */
export const PLUGIN_MEMORY_DEADLINES = {
  /** Session startup context fetch: hard fail-open deadline. */
  sessionContextMs: 1_500,
  /** Health / status probe deadline. */
  statusMs: 5_000,
} as const

/** The 7 `memory.*` plugin hook events for pluggable memory backends. */
export const PLUGIN_MEMORY_EVENTS = {
  getStatus: 'memory.getStatus',
  getSessionContext: 'memory.getSessionContext',
  list: 'memory.list',
  get: 'memory.get',
  create: 'memory.create',
  update: 'memory.update',
  delete: 'memory.delete',
} as const

export type PluginMemoryAction = keyof typeof PLUGIN_MEMORY_EVENTS
export type PluginMemoryEventName = (typeof PLUGIN_MEMORY_EVENTS)[PluginMemoryAction]

/** Structured error codes returned by memory backend plugins and the host dispatcher. */
export const PLUGIN_MEMORY_ERROR_CODES = [
  'needs_setup',
  'auth_failed',
  'rate_limited',
  'quota_exceeded',
  'duplicate',
  'not_found',
  'read_only',
  'timeout',
  'invalid_response',
  'invalid_params',
  'failed',
] as const

export type PluginMemoryErrorCode = (typeof PLUGIN_MEMORY_ERROR_CODES)[number]

const ERROR_CODE_SET: ReadonlySet<string> = new Set(PLUGIN_MEMORY_ERROR_CODES)
const LAYER_SET: ReadonlySet<string> = new Set(MEMORY_LAYERS)

/** Declared feature flags of a memory backend. */
export interface PluginMemoryCapabilities {
  semanticSearch: boolean
  write: boolean
  update: boolean
  delete: boolean
  sessionContext: boolean
}

/** Capabilities of Kettu's built-in local Markdown memory driver. */
export const BUILTIN_MEMORY_CAPABILITIES: Readonly<PluginMemoryCapabilities> = {
  semanticSearch: false,
  write: true,
  update: true,
  delete: true,
  sessionContext: true,
}

/** Manifest `extensions["sh.kettu"].memoryBackend` declaration. */
export interface PluginMemoryBackendDecl {
  id: string
  /** Localized display names, with at least one non-empty locale. */
  title: PluginTexts
  /** Optional localized descriptions. */
  description?: PluginTexts
  /** Non-empty unique subset of `['global', 'project', 'bot']`. */
  layers: MemoryLayer[]
  capabilities: PluginMemoryCapabilities
}

/** Live host-evaluated availability state of an installed memory backend plugin. */
export type PluginMemoryBackendState = 'ready' | 'needs_setup' | 'disabled' | 'error'

/** Normalized memory backend identifier (`'builtin'` or `plugin:<pluginId>:<backendId>`). */
export type MemoryBackendId = typeof BUILTIN_MEMORY_BACKEND_ID | `plugin:${string}:${string}`

/** Summary of an installed plugin declaring `memoryBackend`, exposed to clients and MemoryService. */
export interface PluginMemoryBackendInfo {
  /** Normalized globally unique backend ID: `plugin:<pluginId>:<backendId>`. */
  id: `plugin:${string}:${string}`
  pluginId: string
  backendId: string
  name: string
  description?: string
  layers: MemoryLayer[]
  capabilities: PluginMemoryCapabilities
  state: PluginMemoryBackendState
  /** Optional single-line plugin status text set by the plugin script. */
  statusText?: string | null
}

/** Optional per-layer backend overrides; `null` or omitted inherits `defaultBackend`. */
export interface MemoryLayerOverrides {
  global?: MemoryBackendId | null
  project?: MemoryBackendId | null
  bot?: MemoryBackendId | null
}

/** Routing configuration selecting which backend handles each memory layer. */
export interface MemoryProvidersConfig {
  defaultBackend: MemoryBackendId
  layerOverrides?: MemoryLayerOverrides
}

/**
 * Incremental patch for updating memory provider routing without clobbering unrelated fields.
 * Only keys present on the patch are modified; omitted keys preserve the host's current values,
 * and setting a layer override to `null` clears that override so it inherits `defaultBackend`.
 */
export interface MemoryProvidersPatch {
  defaultBackend?: MemoryBackendId
  layerOverrides?: MemoryLayerOverrides
}

/**
 * Payload accepted by `memory.setProviders`:
 * - Full `MemoryProvidersConfig` (legacy whole-config replace semantics).
 * - Full `MemoryProvidersConfig` paired with `patch` (backward-compatible hybrid: new hosts apply
 *   `patch` atomically against current state, while older hosts fall back to the full fields).
 * - Patch-only `{ patch }` when talking directly to a host that supports patch semantics.
 */
export type MemoryProvidersUpdate =
  (MemoryProvidersConfig & { patch?: MemoryProvidersPatch }) | { patch: MemoryProvidersPatch }

/** Portable scope passed to memory backend plugins (never contains local filesystem paths). */
export type PluginMemoryScope =
  | { layer: 'global' }
  | { layer: 'project'; projectKey: string; projectName: string }
  | { layer: 'bot'; botId: string; botName: string }

/** Who wrote an entry, passed to and returned by memory backend plugins. */
export interface PluginMemorySource {
  agentId: string | null
  sessionId: string | null
}

/** Memory entry draft sent on create/update. */
export interface PluginMemoryDraft {
  title: string
  description: string
  body: string
}

/** Full memory entry returned by a memory backend plugin. */
export interface PluginMemoryEntry {
  id: string
  title: string
  description: string
  body: string
  createdAt: number
  updatedAt: number
  source?: PluginMemorySource
  readOnly?: boolean
  externalUrl?: string
}

/** `memory.getStatus` response. */
export interface PluginMemoryStatusResult {
  healthy: boolean
  summary?: string
  counts?: { global?: number; project?: number; bot?: number }
  quota?: { used?: number; limit?: number }
}

/** `memory.getSessionContext` request payload. */
export interface PluginMemoryGetSessionContextRequest {
  scope: PluginMemoryScope
  maxBytes: number
  projectName?: string
}

/** Entry summary returned in `{ kind: 'entries' }` session context. */
export interface PluginMemoryContextEntry {
  id: string
  title: string
  description: string
  updatedAt: number
}

/** `memory.getSessionContext` response. */
export type PluginMemorySessionContextResult =
  | { kind: 'entries'; entries: PluginMemoryContextEntry[]; total?: number }
  | { kind: 'text'; text: string; total?: number }

/** `memory.list` request payload. */
export interface PluginMemoryListRequest {
  scope: PluginMemoryScope
  query?: string
  offset: number
  limit: number
}

/** `memory.list` response. */
export interface PluginMemoryListResult {
  items: PluginMemoryEntry[]
  hasMore: boolean
  total?: number
  mode?: 'keyword' | 'semantic'
}

/** `memory.get` request payload. */
export interface PluginMemoryGetRequest {
  scope: PluginMemoryScope
  id: string
}

/** `memory.get` response (`null` when not found). */
export type PluginMemoryGetResult = PluginMemoryEntry | null

/** `memory.create` request payload. */
export interface PluginMemoryCreateRequest {
  scope: PluginMemoryScope
  draft: PluginMemoryDraft
  source: PluginMemorySource
}

/** `memory.update` request payload. */
export interface PluginMemoryUpdateRequest {
  scope: PluginMemoryScope
  id: string
  draft: PluginMemoryDraft
  source: PluginMemorySource
}

/** `memory.create` / `memory.update` response. */
export type PluginMemoryWriteResult =
  | { ok: true; entry: PluginMemoryEntry }
  | { ok: false; code: PluginMemoryErrorCode; message: string }

/** `memory.delete` request payload. */
export interface PluginMemoryDeleteRequest {
  scope: PluginMemoryScope
  id: string
}

/** `memory.delete` response. */
export type PluginMemoryDeleteResult =
  { ok: true; deleted: boolean } | { ok: false; code: PluginMemoryErrorCode; message: string }

/** Discriminated call envelope for `PluginMemoryBackendDispatcher.invoke`. */
export type PluginMemoryBackendCall =
  | { backendId: string; action: 'getStatus'; payload: Record<string, never> }
  | {
      backendId: string
      action: 'getSessionContext'
      payload: PluginMemoryGetSessionContextRequest
    }
  | { backendId: string; action: 'list'; payload: PluginMemoryListRequest }
  | { backendId: string; action: 'get'; payload: PluginMemoryGetRequest }
  | { backendId: string; action: 'create'; payload: PluginMemoryCreateRequest }
  | { backendId: string; action: 'update'; payload: PluginMemoryUpdateRequest }
  | { backendId: string; action: 'delete'; payload: PluginMemoryDeleteRequest }

/** Structured result envelope returned by `PluginMemoryBackendDispatcher`. */
export type PluginMemoryBackendAnswer<T = unknown> =
  { ok: true; result: T } | { ok: false; code: PluginMemoryErrorCode; message: string }

/** Builds the activation trigger token for a memory backend plugin. */
export function memoryBackendTrigger(backendId: string): string {
  return `${PLUGIN_MEMORY_TRIGGER_PREFIX}${backendId}`
}

/** Builds a collision-free normalized plugin memory backend ID: `plugin:<pluginId>:<backendId>`. */
export function pluginMemoryBackendId(
  pluginId: string,
  backendId: string,
): `plugin:${string}:${string}` {
  return `${MEMORY_BACKEND_PREFIX}${pluginId}:${backendId}`
}

/** Parses a normalized plugin memory backend ID; returns null for builtin or invalid IDs. */
export function parsePluginMemoryBackendId(
  fullId: string,
): { pluginId: string; backendId: string } | null {
  if (!fullId.startsWith(MEMORY_BACKEND_PREFIX)) return null
  const rest = fullId.slice(MEMORY_BACKEND_PREFIX.length)
  const colon = rest.indexOf(':')
  if (colon <= 0) return null
  const pluginId = rest.slice(0, colon)
  const backendId = rest.slice(colon + 1)
  if (!INSTALLED_PLUGIN_ID.test(pluginId) || !PLUGIN_MEMORY_BACKEND_ID.test(backendId)) {
    return null
  }
  return { pluginId, backendId }
}

/** Whether `value` is `'builtin'` or a valid normalized `plugin:<pluginId>:<backendId>` ID. */
export function isValidMemoryBackendId(value: unknown): value is MemoryBackendId {
  if (value === BUILTIN_MEMORY_BACKEND_ID) return true
  return typeof value === 'string' && parsePluginMemoryBackendId(value) !== null
}

/** Whether `value` is one of the 3 memory layers (`global`, `project`, `bot`). */
export function isMemoryLayer(value: unknown): value is MemoryLayer {
  return typeof value === 'string' && LAYER_SET.has(value)
}

/** Whether `value` is a valid memory entry ID (external pattern, no path traversal segments). */
export function isValidPluginMemoryEntryId(value: unknown): value is string {
  if (typeof value !== 'string' || !PLUGIN_MEMORY_ENTRY_ID.test(value)) return false
  return !/(?:^|\/)\.\.(?:\/|$)/.test(value)
}

/** Whether `value` is a recognized `PluginMemoryErrorCode`. */
export function isValidPluginMemoryErrorCode(value: unknown): value is PluginMemoryErrorCode {
  return typeof value === 'string' && ERROR_CODE_SET.has(value)
}

/** Validates an `https://` URL within `PLUGIN_MEMORY_LIMITS.externalUrl` chars; rejects all other schemes. */
export function isValidExternalMemoryUrl(value: unknown): value is string {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > PLUGIN_MEMORY_LIMITS.externalUrl
  ) {
    return false
  }
  // Reject control characters or whitespace inside URLs.
  if (/[\s\p{Cc}]/u.test(value)) return false
  try {
    const parsed = new URL(value)
    if (parsed.protocol !== 'https:') return false
    if (!parsed.hostname) return false
    if (parsed.username !== '' || parsed.password !== '') return false
    return true
  } catch {
    return false
  }
}

/** Validates a `PluginMemoryScope` object (portable keys only, never local filesystem paths). */
export function isValidPluginMemoryScope(value: unknown): value is PluginMemoryScope {
  if (!isRecord(value)) return false
  if (value.layer === 'global') return Object.keys(value).length === 1
  if (value.layer === 'project') {
    return (
      typeof value.projectKey === 'string' &&
      value.projectKey.length > 0 &&
      value.projectKey.length <= PLUGIN_MEMORY_LIMITS.maxProjectKeyChars &&
      !looksLikeFilesystemPath(value.projectKey) &&
      typeof value.projectName === 'string' &&
      value.projectName.length > 0 &&
      value.projectName.length <= PLUGIN_MEMORY_LIMITS.maxProjectNameChars
    )
  }
  if (value.layer === 'bot') {
    return (
      typeof value.botId === 'string' &&
      value.botId.length > 0 &&
      value.botId.length <= PLUGIN_MEMORY_LIMITS.maxBotIdChars &&
      typeof value.botName === 'string' &&
      value.botName.length > 0 &&
      value.botName.length <= PLUGIN_MEMORY_LIMITS.maxBotNameChars
    )
  }
  return false
}

const WINDOWS_ABS_PATH_RE = /^[A-Za-z]:[\\/]|^\\\\/

function looksLikeFilesystemPath(key: string): boolean {
  return key.startsWith('/') || key.startsWith('~') || WINDOWS_ABS_PATH_RE.test(key)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isNonNegativeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function parseSource(raw: unknown, at: string): PluginMemorySource {
  if (!isRecord(raw)) throw new Error(`${at} must be an object`)
  const agentId = raw.agentId
  if (
    agentId !== null &&
    (typeof agentId !== 'string' ||
      agentId.length === 0 ||
      agentId.length > PLUGIN_MEMORY_LIMITS.maxSourceChars)
  ) {
    throw new Error(`${at}.agentId must be a non-empty string or null`)
  }
  const sessionId = raw.sessionId
  if (
    sessionId !== null &&
    (typeof sessionId !== 'string' ||
      sessionId.length === 0 ||
      sessionId.length > PLUGIN_MEMORY_LIMITS.maxSourceChars)
  ) {
    throw new Error(`${at}.sessionId must be a non-empty string or null`)
  }
  return { agentId, sessionId }
}

/** Strictly parses and validates a `PluginMemoryEntry` returned from a plugin sandbox. */
export function parsePluginMemoryEntry(raw: unknown, at = 'memory entry'): PluginMemoryEntry {
  if (!isRecord(raw)) throw new Error(`${at} must be an object`)
  if (!isValidPluginMemoryEntryId(raw.id)) {
    throw new Error(`${at}.id must match ${PLUGIN_MEMORY_ENTRY_ID.source}`)
  }
  if (
    typeof raw.title !== 'string' ||
    raw.title.trim().length === 0 ||
    longer(raw.title, PLUGIN_MEMORY_LIMITS.entryTitle)
  ) {
    throw new Error(`${at}.title must be 1..${PLUGIN_MEMORY_LIMITS.entryTitle} characters`)
  }
  if (
    typeof raw.description !== 'string' ||
    longer(raw.description, PLUGIN_MEMORY_LIMITS.entryDescription)
  ) {
    throw new Error(
      `${at}.description must be 0..${PLUGIN_MEMORY_LIMITS.entryDescription} characters`,
    )
  }
  if (typeof raw.body !== 'string' || longer(raw.body, PLUGIN_MEMORY_LIMITS.entryBody)) {
    throw new Error(`${at}.body must be 0..${PLUGIN_MEMORY_LIMITS.entryBody} characters`)
  }
  if (!isNonNegativeInt(raw.createdAt)) {
    throw new Error(`${at}.createdAt must be a non-negative finite integer`)
  }
  if (!isNonNegativeInt(raw.updatedAt)) {
    throw new Error(`${at}.updatedAt must be a non-negative finite integer`)
  }
  const entry: PluginMemoryEntry = {
    id: raw.id,
    title: raw.title,
    description: raw.description,
    body: raw.body,
    createdAt: raw.createdAt,
    updatedAt: raw.updatedAt,
  }
  if (raw.source !== undefined) {
    entry.source = parseSource(raw.source, `${at}.source`)
  }
  if (raw.readOnly !== undefined) {
    if (typeof raw.readOnly !== 'boolean') {
      throw new Error(`${at}.readOnly must be a boolean`)
    }
    entry.readOnly = raw.readOnly
  }
  if (raw.externalUrl !== undefined) {
    if (!isValidExternalMemoryUrl(raw.externalUrl)) {
      throw new Error(
        `${at}.externalUrl must be an https:// URL within ${PLUGIN_MEMORY_LIMITS.externalUrl} characters`,
      )
    }
    entry.externalUrl = raw.externalUrl
  }
  return entry
}

/** Strictly parses `memory.getStatus` response. */
export function parsePluginMemoryStatus(raw: unknown): PluginMemoryStatusResult {
  if (!isRecord(raw)) throw new Error('memory.getStatus must return an object')
  if (typeof raw.healthy !== 'boolean') {
    throw new Error('memory.getStatus.healthy must be a boolean')
  }
  const out: PluginMemoryStatusResult = { healthy: raw.healthy }
  if (raw.summary !== undefined) {
    if (
      typeof raw.summary !== 'string' ||
      longer(raw.summary, PLUGIN_MEMORY_LIMITS.maxSummaryChars)
    ) {
      throw new Error(
        `memory.getStatus.summary must be a string within ${PLUGIN_MEMORY_LIMITS.maxSummaryChars} characters`,
      )
    }
    out.summary = raw.summary
  }
  if (raw.counts !== undefined) {
    if (!isRecord(raw.counts)) throw new Error('memory.getStatus.counts must be an object')
    const counts: NonNullable<PluginMemoryStatusResult['counts']> = {}
    for (const layer of MEMORY_LAYERS) {
      const value = raw.counts[layer]
      if (value === undefined) continue
      if (!isNonNegativeInt(value)) {
        throw new Error(`memory.getStatus.counts.${layer} must be a non-negative integer`)
      }
      counts[layer] = value
    }
    out.counts = counts
  }
  if (raw.quota !== undefined) {
    if (!isRecord(raw.quota)) throw new Error('memory.getStatus.quota must be an object')
    const quota: NonNullable<PluginMemoryStatusResult['quota']> = {}
    for (const key of ['used', 'limit'] as const) {
      const value = raw.quota[key]
      if (value === undefined) continue
      if (!isNonNegativeInt(value)) {
        throw new Error(`memory.getStatus.quota.${key} must be a non-negative integer`)
      }
      quota[key] = value
    }
    out.quota = quota
  }
  return out
}

/** Strictly parses `memory.getSessionContext` response. */
export function parsePluginMemorySessionContext(raw: unknown): PluginMemorySessionContextResult {
  if (!isRecord(raw)) throw new Error('memory.getSessionContext must return an object')
  if (raw.total !== undefined && !isNonNegativeInt(raw.total)) {
    throw new Error('memory.getSessionContext.total must be a non-negative integer')
  }
  if (raw.kind === 'entries') {
    if (
      !Array.isArray(raw.entries) ||
      raw.entries.length > PLUGIN_MEMORY_LIMITS.maxSessionContextEntries
    ) {
      throw new Error(
        `memory.getSessionContext.entries must be an array of at most ${PLUGIN_MEMORY_LIMITS.maxSessionContextEntries} items`,
      )
    }
    const entries: PluginMemoryContextEntry[] = raw.entries.map((item, idx) => {
      const at = `memory.getSessionContext.entries[${idx}]`
      if (!isRecord(item)) throw new Error(`${at} must be an object`)
      if (!isValidPluginMemoryEntryId(item.id)) {
        throw new Error(`${at}.id must match ${PLUGIN_MEMORY_ENTRY_ID.source}`)
      }
      if (
        typeof item.title !== 'string' ||
        item.title.trim().length === 0 ||
        longer(item.title, PLUGIN_MEMORY_LIMITS.entryTitle)
      ) {
        throw new Error(`${at}.title must be 1..${PLUGIN_MEMORY_LIMITS.entryTitle} characters`)
      }
      if (
        typeof item.description !== 'string' ||
        longer(item.description, PLUGIN_MEMORY_LIMITS.entryDescription)
      ) {
        throw new Error(
          `${at}.description must be 0..${PLUGIN_MEMORY_LIMITS.entryDescription} characters`,
        )
      }
      if (!isNonNegativeInt(item.updatedAt)) {
        throw new Error(`${at}.updatedAt must be a non-negative finite integer`)
      }
      return {
        id: item.id,
        title: item.title,
        description: item.description,
        updatedAt: item.updatedAt,
      }
    })
    return {
      kind: 'entries',
      entries,
      ...(raw.total !== undefined ? { total: raw.total } : {}),
    }
  }
  if (raw.kind === 'text') {
    if (
      typeof raw.text !== 'string' ||
      raw.text.length > PLUGIN_MEMORY_LIMITS.maxSessionContextTextChars
    ) {
      throw new Error(
        `memory.getSessionContext.text must be a string within ${PLUGIN_MEMORY_LIMITS.maxSessionContextTextChars} characters`,
      )
    }
    return {
      kind: 'text',
      text: raw.text,
      ...(raw.total !== undefined ? { total: raw.total } : {}),
    }
  }
  throw new Error('memory.getSessionContext.kind must be "entries" or "text"')
}

/** Strictly parses `memory.list` response. */
export function parsePluginMemoryList(raw: unknown): PluginMemoryListResult {
  if (!isRecord(raw)) throw new Error('memory.list must return an object')
  if (!Array.isArray(raw.items) || raw.items.length > PLUGIN_MEMORY_LIMITS.maxListLimit) {
    throw new Error(
      `memory.list.items must be an array of at most ${PLUGIN_MEMORY_LIMITS.maxListLimit} entries`,
    )
  }
  if (typeof raw.hasMore !== 'boolean') {
    throw new Error('memory.list.hasMore must be a boolean')
  }
  if (raw.total !== undefined && !isNonNegativeInt(raw.total)) {
    throw new Error('memory.list.total must be a non-negative integer')
  }
  if (raw.mode !== undefined && raw.mode !== 'keyword' && raw.mode !== 'semantic') {
    throw new Error('memory.list.mode must be "keyword" or "semantic"')
  }
  const items = raw.items.map((entry, idx) =>
    parsePluginMemoryEntry(entry, `memory.list.items[${idx}]`),
  )
  return {
    items,
    hasMore: raw.hasMore,
    ...(raw.total !== undefined ? { total: raw.total } : {}),
    ...(raw.mode !== undefined ? { mode: raw.mode } : {}),
  }
}

/** Strictly parses `memory.get` response (`null` or validated `PluginMemoryEntry`). */
export function parsePluginMemoryGet(raw: unknown): PluginMemoryGetResult {
  if (raw === null) return null
  return parsePluginMemoryEntry(raw, 'memory.get')
}

function parseErrorPayload(
  raw: Record<string, unknown>,
  event: string,
): { ok: false; code: PluginMemoryErrorCode; message: string } {
  if (!isValidPluginMemoryErrorCode(raw.code)) {
    throw new Error(`${event}.code is not a valid PluginMemoryErrorCode: ${String(raw.code)}`)
  }
  if (
    typeof raw.message !== 'string' ||
    raw.message.trim().length === 0 ||
    longer(raw.message, PLUGIN_MEMORY_LIMITS.maxErrorMessageChars)
  ) {
    throw new Error(
      `${event}.message must be a non-empty string within ${PLUGIN_MEMORY_LIMITS.maxErrorMessageChars} characters`,
    )
  }
  return { ok: false, code: raw.code, message: raw.message }
}

/** Strictly parses `memory.create` / `memory.update` response. */
export function parsePluginMemoryWrite(
  raw: unknown,
  event: 'memory.create' | 'memory.update' = 'memory.create',
): PluginMemoryWriteResult {
  if (!isRecord(raw) || typeof raw.ok !== 'boolean') {
    throw new Error(`${event} must return an object with boolean ok`)
  }
  if (raw.ok) {
    return { ok: true, entry: parsePluginMemoryEntry(raw.entry, `${event}.entry`) }
  }
  return parseErrorPayload(raw, event)
}

/** Strictly parses `memory.delete` response. */
export function parsePluginMemoryDelete(raw: unknown): PluginMemoryDeleteResult {
  if (!isRecord(raw) || typeof raw.ok !== 'boolean') {
    throw new Error('memory.delete must return an object with boolean ok')
  }
  if (raw.ok) {
    if (typeof raw.deleted !== 'boolean') {
      throw new Error('memory.delete.deleted must be a boolean')
    }
    return { ok: true, deleted: raw.deleted }
  }
  return parseErrorPayload(raw, 'memory.delete')
}

/** Normalizes and sanitizes a `MemoryProvidersConfig`, stripping null/invalid overrides. */
export function normalizeMemoryProvidersConfig(raw: unknown): MemoryProvidersConfig {
  if (!isRecord(raw)) return { defaultBackend: BUILTIN_MEMORY_BACKEND_ID }
  const defaultBackend: MemoryBackendId = isValidMemoryBackendId(raw.defaultBackend)
    ? raw.defaultBackend
    : BUILTIN_MEMORY_BACKEND_ID
  const overrides: MemoryLayerOverrides = {}
  if (isRecord(raw.layerOverrides)) {
    for (const layer of MEMORY_LAYERS) {
      const value = raw.layerOverrides[layer]
      if (value === null || value === undefined) continue
      if (isValidMemoryBackendId(value)) overrides[layer] = value
    }
  }
  return Object.keys(overrides).length > 0
    ? { defaultBackend, layerOverrides: overrides }
    : { defaultBackend }
}
