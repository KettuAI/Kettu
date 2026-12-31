// Signed model provider preset manifest: Ed25519 envelope verification, rollback protection,
// remote refresh, and preset merge rules following the same format as harness-manifest.ts.

import {
  PROVIDER_ID_RE,
  PROVIDER_MAX_BALANCE_SCALE,
  PROVIDER_PROTOCOLS,
  isLoopbackUrl,
  isModelReasoningLevel,
  isProviderAuthKind,
  isProviderProtocol,
  parseBalanceJsonPath,
  sanitizePresetIconSvg,
  type ModelEdits,
  type ModelPrice,
  type ModelProvider,
  type ProviderBalanceSpec,
  type ProviderCatalogGroup,
  type ProviderEndpoints,
  type ProviderModel,
  type ProviderPreset,
  type ProviderPresetBanner,
  type ProviderPresetBannerFact,
  type ProviderPresetCategory,
  type ProviderPresetManifest,
  type ProviderPresetModel,
  type ProviderPresetRoute,
} from '@shared/providers'
import {
  MODEL_EDIT_FIELDS,
  fieldValues,
  modelEdits,
  sameField,
  withField,
  withModelEdits,
} from '@shared/model-edits'
import { ticksNewModel } from '@shared/provider-new-models'
import { hostFetch } from '../network'
import { verifySignature } from '../../main/update-sources'
import KEYS from '../../main/update-keys.json'
import type { Fetch } from '../proxy-fetch'
import { readLimited } from '../registry'
import { withPublicContext } from './model-facts'
import bundledPresets from './presets.json'

export const PROVIDERS_MANIFEST_URL = 'https://download.kettu.sh/providers.json'

const keyBag = KEYS as Record<string, { current: string; next: string } | undefined>
const signingPair = keyBag.providers ?? keyBag.harnesses!

/** A signature under either key is accepted for rotation without stranding existing installs. */
export const PROVIDERS_MANIFEST_KEYS: readonly string[] = [signingPair.current, signingPair.next]

/** Signed envelope as served by download.kettu.sh and cached locally. */
export interface SignedProviderManifest {
  payload: string // base64url of the document's JSON
  signature: string // base64url of the Ed25519 signature over the payload's bytes
}

export type ProviderManifestResult =
  | { ok: true; manifest: ProviderPresetManifest; signed: SignedProviderManifest }
  | { ok: false; reason: string }

const MAX_PAYLOAD = 512 * 1024
const MAX_BODY = 2 * MAX_PAYLOAD
const BASE64URL = /^[A-Za-z0-9_-]+$/
const CURRENCY_RE = /^[A-Z]{3,8}$/
const MAX_PRESETS = 200
const MAX_MODELS = 200
const MAX_BANNER_FACTS = 2
const MAX_ROUTES = 16

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isCategory(value: unknown): value is ProviderPresetCategory {
  return (
    value === 'partner' ||
    value === 'official' ||
    value === 'coding_plan' ||
    value === 'aggregator' ||
    value === 'local'
  )
}

function isCatalogGroup(value: unknown): value is ProviderCatalogGroup {
  return (
    value === 'partner' ||
    value === 'common' ||
    value === 'coding_plan' ||
    value === 'more' ||
    value === 'local'
  )
}

function readHttpsUrl(value: unknown): string | null {
  if (typeof value !== 'string' || value.length === 0 || value.length > 2048) return null
  try {
    const parsed = new URL(value)
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password) return null
    return value
  } catch {
    return null
  }
}

function readPresetEndpointUrl(value: unknown, allowLoopbackHttp: boolean): string | null {
  if (typeof value !== 'string' || value.length === 0 || value.length > 2048) return null
  try {
    const parsed = new URL(value)
    if (parsed.username || parsed.password) return null
    if (parsed.protocol === 'https:') return value
    if (allowLoopbackHttp && parsed.protocol === 'http:' && isLoopbackUrl(value)) return value
    return null
  } catch {
    return null
  }
}

function readPrice(value: unknown): ModelPrice | null | 'invalid' {
  if (value === null || value === undefined) return null
  if (!isRecord(value)) return 'invalid'
  const { currency, input, output, cacheRead, cacheWrite } = value
  if (typeof currency !== 'string' || !CURRENCY_RE.test(currency)) return 'invalid'
  if (typeof input !== 'number' || !Number.isFinite(input) || input < 0) return 'invalid'
  if (typeof output !== 'number' || !Number.isFinite(output) || output < 0) return 'invalid'
  if (
    cacheRead !== undefined &&
    (typeof cacheRead !== 'number' || !Number.isFinite(cacheRead) || cacheRead < 0)
  ) {
    return 'invalid'
  }
  if (
    cacheWrite !== undefined &&
    (typeof cacheWrite !== 'number' || !Number.isFinite(cacheWrite) || cacheWrite < 0)
  ) {
    return 'invalid'
  }
  return {
    currency,
    input,
    output,
    ...(cacheRead !== undefined ? { cacheRead } : {}),
    ...(cacheWrite !== undefined ? { cacheWrite } : {}),
  }
}

function readPresetModel(value: unknown): ProviderPresetModel | null {
  if (!isRecord(value)) return null
  if (typeof value.id !== 'string' || value.id.length === 0 || value.id.length > 256) return null
  if (/\s|\0/.test(value.id)) return null
  const contextWindow = value.contextWindow ?? null
  if (
    contextWindow !== null &&
    (typeof contextWindow !== 'number' ||
      !Number.isSafeInteger(contextWindow) ||
      contextWindow <= 0)
  ) {
    return null
  }
  const price = readPrice(value.price)
  if (price === 'invalid') return null
  const model: ProviderPresetModel = {
    id: value.id,
    contextWindow,
    price,
  }
  if (typeof value.name === 'string' && value.name.length > 0 && value.name.length <= 128) {
    model.name = value.name
  }
  if (
    value.maxOutputTokens === null ||
    (typeof value.maxOutputTokens === 'number' &&
      Number.isSafeInteger(value.maxOutputTokens) &&
      value.maxOutputTokens > 0)
  ) {
    model.maxOutputTokens = value.maxOutputTokens
  }
  if (typeof value.reasoning === 'boolean') model.reasoning = value.reasoning
  if (Array.isArray(value.reasoningLevels)) {
    const known = value.reasoningLevels.filter(isModelReasoningLevel)
    if (known.length > 0 || value.reasoningLevels.length === 0) {
      model.reasoningLevels = [...new Set(known)]
    }
  }
  if (
    Array.isArray(value.protocols) &&
    value.protocols.length > 0 &&
    value.protocols.every(isProviderProtocol)
  ) {
    model.protocols = [...new Set(value.protocols)]
  }
  if (typeof value.recommended === 'boolean') model.recommended = value.recommended
  return model
}

function readBalanceSpec(value: unknown): ProviderBalanceSpec | null | 'invalid' {
  if (value === null || value === undefined) return null
  if (!isRecord(value) || typeof value.reader !== 'string' || !PROVIDER_ID_RE.test(value.reader)) {
    return 'invalid'
  }
  const spec: ProviderBalanceSpec = { reader: value.reader }
  if (value.url !== undefined) {
    const url = readHttpsUrl(value.url)
    if (!url) return 'invalid'
    spec.url = url
  }
  if (value.jsonPath !== undefined) {
    if (typeof value.jsonPath !== 'string' || !parseBalanceJsonPath(value.jsonPath)) {
      return 'invalid'
    }
    spec.jsonPath = value.jsonPath.trim()
  }
  if (value.currency !== undefined) {
    if (
      typeof value.currency !== 'string' ||
      !/^[A-Z]{3,8}$/.test(value.currency.trim().toUpperCase())
    ) {
      return 'invalid'
    }
    spec.currency = value.currency.trim().toUpperCase()
  }
  if (value.scale !== undefined) {
    if (
      typeof value.scale !== 'number' ||
      !Number.isFinite(value.scale) ||
      value.scale <= 0 ||
      value.scale > PROVIDER_MAX_BALANCE_SCALE
    ) {
      return 'invalid'
    }
    spec.scale = value.scale
  }
  if (spec.reader === 'custom' && (!spec.url || !spec.jsonPath)) return 'invalid'
  return spec
}

function readEndpointsMap(value: unknown, allowLoopbackHttp: boolean): ProviderEndpoints | null {
  if (!isRecord(value)) return null
  const endpoints: ProviderEndpoints = {}
  let count = 0
  for (const protocol of PROVIDER_PROTOCOLS) {
    const raw = value[protocol]
    if (raw === undefined || raw === null || raw === '') continue
    const url = readPresetEndpointUrl(raw, allowLoopbackHttp)
    if (!url) return null
    endpoints[protocol] = url
    count++
  }
  return count > 0 ? endpoints : null
}

function readPresetRoutes(
  value: unknown,
  allowLoopbackHttp: boolean,
): ProviderPresetRoute[] | undefined | 'invalid' {
  if (value === undefined || value === null) return undefined
  if (!Array.isArray(value) || value.length > MAX_ROUTES) return 'invalid'
  const routes: ProviderPresetRoute[] = []
  const seen = new Set<string>()
  for (const item of value) {
    if (!isRecord(item)) return 'invalid'
    if (typeof item.id !== 'string' || !PROVIDER_ID_RE.test(item.id) || seen.has(item.id)) {
      return 'invalid'
    }
    if (typeof item.name !== 'string' || item.name.trim().length === 0 || item.name.length > 128) {
      return 'invalid'
    }
    const endpoints = readEndpointsMap(item.endpoints, allowLoopbackHttp)
    if (!endpoints) return 'invalid'
    seen.add(item.id)
    const route: ProviderPresetRoute = {
      id: item.id,
      name: item.name.trim(),
      endpoints,
    }
    if (
      typeof item.zhName === 'string' &&
      item.zhName.trim().length > 0 &&
      item.zhName.length <= 128
    ) {
      route.zhName = item.zhName.trim()
    }
    routes.push(route)
  }
  return routes.length > 0 ? routes : undefined
}

function readShortText(value: unknown, max: number): string | undefined {
  if (typeof value !== 'string' || value.length > max) return undefined
  return value.trim() || undefined
}

/** A strip that cannot be read is left out, and the partner keeps its card. */
function readPresetBanner(value: unknown): ProviderPresetBanner | undefined {
  if (!isRecord(value)) return undefined
  const text = readShortText(value.text, 96)
  if (!text) return undefined
  const banner: ProviderPresetBanner = { text }
  const zhText = readShortText(value.zhText, 96)
  if (zhText) banner.zhText = zhText
  const note = readShortText(value.note, 128)
  if (note) banner.note = note
  const zhNote = readShortText(value.zhNote, 128)
  if (zhNote) banner.zhNote = zhNote
  const offer = readShortText(value.offer, 24)
  if (offer) banner.offer = offer
  const zhOffer = readShortText(value.zhOffer, 24)
  if (zhOffer) banner.zhOffer = zhOffer
  if (Array.isArray(value.facts)) {
    const facts: ProviderPresetBannerFact[] = []
    for (const item of value.facts.slice(0, MAX_BANNER_FACTS)) {
      if (!isRecord(item)) continue
      const figure = readShortText(item.value, 12)
      const label = readShortText(item.label, 24)
      if (!figure || !label) continue
      const zhLabel = readShortText(item.zhLabel, 24)
      facts.push({ value: figure, label, ...(zhLabel ? { zhLabel } : {}) })
    }
    if (facts.length > 0) banner.facts = facts
  }
  return banner
}

function readPreset(value: unknown): ProviderPreset | null {
  if (!isRecord(value)) return null
  if (typeof value.id !== 'string' || !PROVIDER_ID_RE.test(value.id)) return null
  if (typeof value.name !== 'string' || value.name.trim().length === 0 || value.name.length > 128) {
    return null
  }
  if (typeof value.icon !== 'string' || !PROVIDER_ID_RE.test(value.icon)) return null
  if (!isCategory(value.category)) return null
  if (!isProviderAuthKind(value.authKind)) return null

  const allowLoopbackHttp = value.category === 'local'
  const endpoints = readEndpointsMap(value.endpoints, allowLoopbackHttp)
  if (!endpoints) return null

  const routes = readPresetRoutes(value.routes, allowLoopbackHttp)
  if (routes === 'invalid') return null

  const balance = readBalanceSpec(value.balance)
  if (balance === 'invalid') return null

  if (!Array.isArray(value.models) || value.models.length > MAX_MODELS) return null
  const models: ProviderPresetModel[] = []
  const seenModels = new Set<string>()
  for (const item of value.models) {
    const parsed = readPresetModel(item)
    if (!parsed || seenModels.has(parsed.id)) return null
    seenModels.add(parsed.id)
    models.push(parsed)
  }

  let headers: Record<string, string> | undefined
  if (value.headers !== undefined) {
    if (!isRecord(value.headers)) return null
    headers = {}
    for (const [k, v] of Object.entries(value.headers)) {
      if (typeof v !== 'string' || /[\r\n\0]/.test(v) || /[\r\n\0]/.test(k)) return null
      headers[k] = v
    }
  }

  const preset: ProviderPreset = {
    id: value.id,
    name: value.name.trim(),
    icon: value.icon,
    category: value.category,
    endpoints,
    ...(routes ? { routes } : {}),
    authKind: value.authKind,
    balance,
    models,
  }
  if (
    typeof value.zhName === 'string' &&
    value.zhName.trim().length > 0 &&
    value.zhName.length <= 128
  ) {
    preset.zhName = value.zhName.trim()
  }
  if (isCatalogGroup(value.catalogGroup)) preset.catalogGroup = value.catalogGroup
  const iconSvg = sanitizePresetIconSvg(value.iconSvg)
  if (iconSvg) preset.iconSvg = iconSvg
  if (
    typeof value.badge === 'string' &&
    value.badge.trim().length > 0 &&
    value.badge.length <= 24
  ) {
    preset.badge = value.badge.trim()
  }
  if (
    typeof value.zhBadge === 'string' &&
    value.zhBadge.trim().length > 0 &&
    value.zhBadge.length <= 24
  ) {
    preset.zhBadge = value.zhBadge.trim()
  }
  if (
    typeof value.description === 'string' &&
    value.description.trim().length > 0 &&
    value.description.length <= 256
  ) {
    preset.description = value.description.trim()
  }
  if (
    typeof value.zhDescription === 'string' &&
    value.zhDescription.trim().length > 0 &&
    value.zhDescription.length <= 256
  ) {
    preset.zhDescription = value.zhDescription.trim()
  }
  const banner = readPresetBanner(value.banner)
  if (banner) preset.banner = banner
  if (
    typeof value.endpointHint === 'string' &&
    value.endpointHint.trim().length > 0 &&
    value.endpointHint.length <= 256
  ) {
    preset.endpointHint = value.endpointHint.trim()
  }
  if (
    typeof value.zhEndpointHint === 'string' &&
    value.zhEndpointHint.trim().length > 0 &&
    value.zhEndpointHint.length <= 256
  ) {
    preset.zhEndpointHint = value.zhEndpointHint.trim()
  }
  if (
    typeof value.consoleName === 'string' &&
    value.consoleName.trim().length > 0 &&
    value.consoleName.length <= 128
  ) {
    preset.consoleName = value.consoleName.trim()
  }
  if (
    typeof value.zhConsoleName === 'string' &&
    value.zhConsoleName.trim().length > 0 &&
    value.zhConsoleName.length <= 128
  ) {
    preset.zhConsoleName = value.zhConsoleName.trim()
  }
  if (typeof value.currency === 'string' && CURRENCY_RE.test(value.currency)) {
    preset.currency = value.currency
  }
  if (value.keyUrl !== undefined) {
    const keyUrl = readHttpsUrl(value.keyUrl)
    if (keyUrl) preset.keyUrl = keyUrl
  }
  if (value.dashboardUrl !== undefined) {
    const dashboardUrl = readHttpsUrl(value.dashboardUrl)
    if (dashboardUrl) preset.dashboardUrl = dashboardUrl
  }
  if (typeof value.noBalanceApi === 'boolean') preset.noBalanceApi = value.noBalanceApi
  if (typeof value.isCodingPlan === 'boolean') preset.isCodingPlan = value.isCodingPlan
  if (
    Array.isArray(value.modelKeywords) &&
    value.modelKeywords.length <= 64 &&
    value.modelKeywords.every(
      (item) => typeof item === 'string' && item.trim().length > 0 && item.length <= 64,
    )
  ) {
    preset.modelKeywords = [
      ...new Set(value.modelKeywords.map((item) => item.trim().toLowerCase())),
    ]
  }
  if (isRecord(value.servedModelCounts)) {
    const counts: Record<string, number> = {}
    for (const [k, v] of Object.entries(value.servedModelCounts)) {
      if (
        k.trim().length > 0 &&
        k.length <= 64 &&
        typeof v === 'number' &&
        Number.isSafeInteger(v) &&
        v > 0
      ) {
        counts[k.trim().toLowerCase()] = v
      }
    }
    if (Object.keys(counts).length > 0) preset.servedModelCounts = counts
  }
  if (headers && Object.keys(headers).length > 0) preset.headers = headers
  return preset
}

export function readProviderManifestDocument(document: unknown): ProviderPresetManifest | string {
  if (!isRecord(document)) return 'it is not an object'
  const { sequence, updatedAt, pricesAsOf, presets } = document
  if (!Number.isSafeInteger(sequence) || (sequence as number) < 1) {
    return 'its sequence is not a positive integer'
  }
  if (typeof updatedAt !== 'string' || updatedAt.length === 0) return 'it has no updatedAt'
  if (typeof pricesAsOf !== 'string' || pricesAsOf.length === 0) return 'it has no pricesAsOf'
  if (!Array.isArray(presets) || presets.length > MAX_PRESETS) return 'it has no valid presets list'

  const parsed: ProviderPreset[] = []
  const seen = new Set<string>()
  for (const entry of presets) {
    const preset = readPreset(entry)
    if (!preset || seen.has(preset.id)) continue
    seen.add(preset.id)
    parsed.push(preset)
  }
  return {
    sequence: sequence as number,
    updatedAt,
    pricesAsOf,
    presets: parsed,
  }
}

export function verifyProviderManifest(
  envelope: unknown,
  minSequence: number,
  keys: readonly string[] = PROVIDERS_MANIFEST_KEYS,
): ProviderManifestResult {
  if (!isRecord(envelope)) return { ok: false, reason: 'it is not a signed manifest' }
  const { payload, signature } = envelope
  if (
    typeof payload !== 'string' ||
    typeof signature !== 'string' ||
    payload.length === 0 ||
    payload.length > MAX_PAYLOAD ||
    !BASE64URL.test(payload) ||
    !BASE64URL.test(signature)
  ) {
    return { ok: false, reason: 'it is not a signed manifest' }
  }
  const bytes = Buffer.from(payload, 'base64url')
  if (!verifySignature(bytes, Buffer.from(signature, 'base64url'), keys)) {
    return { ok: false, reason: 'its signature does not hold' }
  }
  let document: unknown
  try {
    document = JSON.parse(bytes.toString('utf8'))
  } catch {
    return { ok: false, reason: 'its document is not JSON' }
  }
  const manifest = readProviderManifestDocument(document)
  if (typeof manifest === 'string') return { ok: false, reason: manifest }
  if (manifest.sequence < minSequence) {
    return {
      ok: false,
      reason: `its sequence ${manifest.sequence} is older than ${minSequence}`,
    }
  }
  return { ok: true, manifest, signed: { payload, signature } }
}

export function parseProviderManifest(
  body: string,
  minSequence: number,
  keys: readonly string[] = PROVIDERS_MANIFEST_KEYS,
): ProviderManifestResult {
  if (body.length > MAX_BODY) return { ok: false, reason: 'it is too long' }
  let envelope: unknown
  try {
    envelope = JSON.parse(body)
  } catch {
    return { ok: false, reason: 'it is not JSON' }
  }
  return verifyProviderManifest(envelope, minSequence, keys)
}

export interface ProviderManifestFetchOptions {
  timeoutMs: number
  signal?: AbortSignal
  userAgent?: string
  url?: string
  fetch?: Fetch
}

export async function fetchProviderManifest(
  options: ProviderManifestFetchOptions,
): Promise<string> {
  const url = options.url ?? PROVIDERS_MANIFEST_URL
  const timeout = AbortSignal.timeout(options.timeoutMs)
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout
  let response: Response
  try {
    response = await (options.fetch ?? hostFetch)(url, {
      signal,
      redirect: 'error',
      ...(options.userAgent ? { headers: { 'User-Agent': options.userAgent } } : {}),
    })
  } catch (error) {
    if (timeout.aborted) {
      throw new Error(`${url} did not answer within ${options.timeoutMs} ms`, { cause: error })
    }
    throw new Error(`${url} could not be reached: ${(error as Error).message}`, { cause: error })
  }
  if (!response.ok) {
    void response.body?.cancel()
    throw new Error(`${url} answered ${response.status}`)
  }
  const text = await readLimited(response, MAX_BODY)
  if (text === null) throw new Error(`${url} sent more than a provider manifest`)
  return text
}

/** Parses the presets bundled with this build. */
export function loadBundledProviderManifest(): ProviderPresetManifest {
  const parsed = readProviderManifestDocument(bundledPresets)
  if (typeof parsed === 'string') {
    return { sequence: 1, updatedAt: '', pricesAsOf: '', presets: [] }
  }
  return parsed
}

const UPDATED_AT_RE =
  /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2}))?$/

/** When a list was made, or null for a text that is not an ISO 8601 date or time with its zone. */
function manifestTime(manifest: ProviderPresetManifest): number | null {
  const at = UPDATED_AT_RE.test(manifest.updatedAt) ? Date.parse(manifest.updatedAt) : NaN
  return Number.isNaN(at) ? null : at
}

/**
 * Whether the cached list is used over the bundled one: when its `updatedAt` is the same or later.
 * Their sequences cannot tell, since served and bundled lists are counted differently. A cached
 * list without a readable date cannot be shown to be as new and gives way; one with such a date is
 * used over a bundled list without.
 */
export function cachedManifestWins(
  cached: ProviderPresetManifest,
  bundled: ProviderPresetManifest,
): boolean {
  const cachedAt = manifestTime(cached)
  const bundledAt = manifestTime(bundled)
  return cachedAt !== null && (bundledAt === null || cachedAt >= bundledAt)
}

export function presetModelsToProviderModels(
  models: readonly ProviderPresetModel[],
): ProviderModel[] {
  return models.map((model) => ({
    ...model,
    enabled: model.recommended === true,
    source: 'preset',
  }))
}

function endpointHostOf(rawUrl: string | undefined): string | null {
  if (!rawUrl) return null
  try {
    return new URL(rawUrl).host.toLowerCase()
  } catch {
    return null
  }
}

/** True when `endpoints` still points at the legacy placeholder `yuyuapi.com` domain. */
export function hasLegacyYuyuEndpoints(endpoints: ProviderEndpoints): boolean {
  for (const proto of PROVIDER_PROTOCOLS) {
    const host = endpointHostOf(endpoints[proto])
    if (host === 'yuyuapi.com' || host?.endsWith('.yuyuapi.com')) return true
  }
  return false
}

export function endpointsMatchRoute(
  current: ProviderEndpoints,
  candidate: ProviderEndpoints,
): boolean {
  let compared = 0
  for (const proto of PROVIDER_PROTOCOLS) {
    const a = current[proto]?.trim().replace(/\/+$/, '') || ''
    const b = candidate[proto]?.trim().replace(/\/+$/, '') || ''
    if (a !== b) return false
    if (a) compared++
  }
  return compared > 0
}

export function inferPresetRoute(
  preset: Pick<ProviderPreset, 'routes'>,
  endpoints: ProviderEndpoints,
  preferredRouteId?: string | null,
): ProviderPresetRoute | null {
  const routes = preset.routes
  if (!routes || routes.length === 0) return null
  const preferred = routes.find((r) => r.id === preferredRouteId)
  if (preferred && endpointsMatchRoute(endpoints, preferred.endpoints)) return preferred
  for (const route of routes) {
    if (endpointsMatchRoute(endpoints, route.endpoints)) return route
  }
  // A manifest can move the selected route to an entirely new host.
  if (preferred) return preferred
  const currentHosts = new Set<string>()
  for (const proto of PROVIDER_PROTOCOLS) {
    const h = endpointHostOf(endpoints[proto])
    if (h) currentHosts.add(h)
  }
  if (currentHosts.size === 1) {
    const [onlyHost] = currentHosts
    const byHost = routes.find((r) =>
      PROVIDER_PROTOCOLS.some((proto) => endpointHostOf(r.endpoints[proto]) === onlyHost),
    )
    if (byHost) return byHost
  }
  return null
}

/** An edited model with what the preset says now about the fields the user did not edit. */
function withPreset(current: ProviderModel, preset: ProviderPresetModel): ProviderModel {
  const edits: ModelEdits = { ...modelEdits(current) }
  let next = { ...current }
  for (const field of MODEL_EDIT_FIELDS) {
    if (edits[field] === 'maybe' && sameField(current, preset, field)) edits[field] = false
    if (!edits[field]) next = withField(next, field, structuredClone(preset))
    else next.reported = { ...next.reported, ...structuredClone(fieldValues(preset, field)) }
  }
  if (preset.maxOutputTokens !== undefined) next.maxOutputTokens = preset.maxOutputTokens
  if (preset.protocols !== undefined) next.protocols = [...preset.protocols]
  return withPublicContext(withModelEdits(next, edits))
}

/**
 * Merges updated preset definitions into a provider that opted into `followPresetUpdates`.
 * Preserves user-selected preset routes, custom endpoint overrides, user-modified models, and toggles.
 */
export function mergePresetIntoProvider(
  provider: ModelProvider,
  preset: ProviderPreset,
  options?: { endpointsModified?: boolean; now?: number },
): {
  changed: boolean
  endpoints: ProviderEndpoints
  routeId: string | null
  models: ProviderModel[]
} {
  const matchedRoute = inferPresetRoute(preset, provider.endpoints, provider.routeId)
  const targetBaseEndpoints = matchedRoute ? matchedRoute.endpoints : preset.endpoints
  const nextRouteId = matchedRoute
    ? matchedRoute.id
    : preset.routes && preset.routes.length > 0 && !options?.endpointsModified
      ? (preset.routes.find((r) => endpointsMatchRoute(preset.endpoints, r.endpoints))?.id ??
        preset.routes[0]!.id)
      : null

  const preserveExistingEndpoints =
    (provider.isLocal || options?.endpointsModified === true) &&
    !hasLegacyYuyuEndpoints(provider.endpoints)

  // Addresses of the user's own stay as they are: the preset's would point the rest elsewhere.
  const endpoints: ProviderEndpoints = preserveExistingEndpoints
    ? options?.endpointsModified === true
      ? { ...provider.endpoints }
      : { ...targetBaseEndpoints, ...provider.endpoints }
    : { ...targetBaseEndpoints }

  const existingById = new Map(provider.models.map((model) => [model.id, model]))
  const merged: ProviderModel[] = []
  const handled = new Set<string>()

  for (const presetModel of preset.models) {
    handled.add(presetModel.id)
    const current = existingById.get(presetModel.id)
    if (!current) {
      merged.push(
        withPublicContext({
          ...presetModel,
          enabled: ticksNewModel(provider, presetModel.id),
          source: 'preset',
          isNew: true,
          newSince: options?.now ?? Date.now(),
        }),
      )
    } else if (current.userModified) {
      merged.push(withPreset(current, presetModel))
    } else {
      const { isNew, newSince, missingUpstream, missingSince } = current
      const keepMissing = current.source !== 'custom'
      merged.push(
        withPublicContext({
          ...presetModel,
          enabled: current.enabled,
          source: current.source,
          ...(current.priceCleared ? { price: null, priceCleared: true } : {}),
          ...(isNew !== undefined ? { isNew } : {}),
          ...(newSince !== undefined ? { newSince } : {}),
          ...(keepMissing && missingUpstream !== undefined ? { missingUpstream } : {}),
          ...(keepMissing && missingSince !== undefined ? { missingSince } : {}),
        }),
      )
    }
  }
  for (const model of provider.models) {
    if (!handled.has(model.id)) merged.push(model)
  }

  const prevRouteId = provider.routeId ?? null
  const changed =
    JSON.stringify(endpoints) !== JSON.stringify(provider.endpoints) ||
    nextRouteId !== prevRouteId ||
    JSON.stringify(merged) !== JSON.stringify(provider.models)
  return { changed, endpoints, routeId: nextRouteId, models: merged }
}
