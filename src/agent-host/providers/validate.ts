// Strict input validators for model provider and Kettu gateway host RPC methods.

import {
  GATEWAY_KEY_ID_RE,
  GATEWAY_KEY_MAX_LENGTH,
  GATEWAY_KEY_MIN_LENGTH,
  GATEWAY_KEY_NAME_MAX_CHARS,
  type GatewayKeyCap,
  type GatewayKeyCreateInput,
  type GatewayKeyUpdatePatch,
} from '@shared/gateway'
import {
  PROVIDER_ID_RE,
  PROVIDER_MAX_COUNT,
  PROVIDER_MAX_HEADER_NAME_CHARS,
  PROVIDER_MAX_HEADER_VALUE_CHARS,
  PROVIDER_MAX_HEADERS,
  PROVIDER_MAX_KEY_BYTES,
  PROVIDER_MAX_MODEL_ID_CHARS,
  PROVIDER_MAX_MODELS,
  PROVIDER_MAX_NAME_CHARS,
  PROVIDER_MAX_URL_CHARS,
  PROVIDER_PROTOCOLS,
  isModelReasoningLevel,
  isProviderAuthKind,
  isProviderProtocol,
  type ModelPrice,
  type ModelReasoningLevel,
  type ProviderAuthKind,
  type ProviderBalanceSpec,
  type ProviderBudget,
  type ProviderCreateInput,
  type ProviderEndpoints,
  type ProviderModel,
  type ProviderProbeMode,
  type ProviderProtocol,
  type ProviderSyncApplyInput,
  type ProviderTestInput,
  type ProviderUpdatePatch,
} from '@shared/providers'
import { isAgentId, type AgentId } from '@shared/thread'
import { invalidParams } from '../errors'

type Fields = Record<string, unknown>

const CURRENCY_RE = /^[A-Z]{3,8}$/
const HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/
const READER_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/
const ICON_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/

function fields(value: unknown, label = 'params'): Fields {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw invalidParams(`${label} must be an object`)
  }
  return value as Fields
}

function reqString(o: Fields, key: string, max: number): string {
  const value = o[key]
  if (typeof value !== 'string') throw invalidParams(`${key} must be a string`)
  const trimmed = value.trim()
  if (trimmed.length === 0) throw invalidParams(`${key} must not be empty`)
  if (trimmed.length > max) throw invalidParams(`${key} is too long`)
  return trimmed
}

function optString(o: Fields, key: string, max: number): string | undefined {
  if (o[key] === undefined) return undefined
  return reqString(o, key, max)
}

export function validateProviderId(value: unknown, key = 'providerId'): string {
  if (typeof value !== 'string' || !PROVIDER_ID_RE.test(value)) {
    throw invalidParams(`${key} must be a valid provider id`)
  }
  return value
}

export function validateGatewayKeyId(value: unknown, key = 'keyId'): string {
  if (typeof value !== 'string' || !GATEWAY_KEY_ID_RE.test(value)) {
    throw invalidParams(`${key} must be a valid gateway key id`)
  }
  return value
}

function validateHttpUrl(value: unknown, key: string): string {
  if (typeof value !== 'string') throw invalidParams(`${key} must be a string`)
  const trimmed = value.trim()
  if (trimmed.length === 0 || trimmed.length > PROVIDER_MAX_URL_CHARS) {
    throw invalidParams(`${key} must be a valid http(s) URL`)
  }
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    throw invalidParams(`${key} must be a valid http(s) URL`)
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw invalidParams(`${key} must use http or https`)
  }
  if (parsed.username || parsed.password) {
    throw invalidParams(`${key} must not contain credentials`)
  }
  return trimmed
}

function validateEndpoints(value: unknown, requireAtLeastOne: boolean): ProviderEndpoints {
  const o = fields(value, 'endpoints')
  const out: ProviderEndpoints = {}
  let count = 0
  for (const protocol of PROVIDER_PROTOCOLS) {
    const raw = o[protocol]
    if (raw === undefined || raw === null || raw === '') continue
    out[protocol] = validateHttpUrl(raw, `endpoints.${protocol}`)
    count++
  }
  if (requireAtLeastOne && count === 0) {
    throw invalidParams('endpoints must include at least one protocol URL')
  }
  return out
}

function validateHeaders(value: unknown): Record<string, string> {
  const o = fields(value, 'headers')
  const entries = Object.entries(o)
  if (entries.length > PROVIDER_MAX_HEADERS) {
    throw invalidParams(`headers may contain at most ${PROVIDER_MAX_HEADERS} entries`)
  }
  const out: Record<string, string> = {}
  for (const [name, raw] of entries) {
    if (
      name.length === 0 ||
      name.length > PROVIDER_MAX_HEADER_NAME_CHARS ||
      !HEADER_NAME_RE.test(name)
    ) {
      throw invalidParams(`Invalid header name "${name}"`)
    }
    if (typeof raw !== 'string' || raw.length > PROVIDER_MAX_HEADER_VALUE_CHARS) {
      throw invalidParams(`Invalid header value for "${name}"`)
    }
    if (/[\r\n\0]/.test(raw)) {
      throw invalidParams(`Header "${name}" must not contain line breaks or NUL`)
    }
    out[name] = raw
  }
  return out
}

function validateCurrency(value: unknown, key = 'currency'): string {
  if (typeof value !== 'string') throw invalidParams(`${key} must be a currency code`)
  const code = value.trim().toUpperCase()
  if (!CURRENCY_RE.test(code)) throw invalidParams(`${key} must be a 3-8 letter currency code`)
  return code
}

function validateNonNegativeNumber(value: unknown, key: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw invalidParams(`${key} must be a non-negative number`)
  }
  return value
}

function validatePrice(value: unknown): ModelPrice | null {
  if (value === null || value === undefined) return null
  const o = fields(value, 'price')
  const out: ModelPrice = {
    currency: validateCurrency(o.currency, 'price.currency'),
    input: validateNonNegativeNumber(o.input, 'price.input'),
    output: validateNonNegativeNumber(o.output, 'price.output'),
  }
  if (o.cacheRead !== undefined) {
    out.cacheRead = validateNonNegativeNumber(o.cacheRead, 'price.cacheRead')
  }
  if (o.cacheWrite !== undefined) {
    out.cacheWrite = validateNonNegativeNumber(o.cacheWrite, 'price.cacheWrite')
  }
  return out
}

function validateModel(value: unknown): ProviderModel {
  const o = fields(value, 'model')
  const id = reqString(o, 'id', PROVIDER_MAX_MODEL_ID_CHARS)
  if (/\s|\0/.test(id)) throw invalidParams('model.id must not contain whitespace')

  const name = optString(o, 'name', PROVIDER_MAX_NAME_CHARS)
  let contextWindow: number | null = null
  if (o.contextWindow !== null && o.contextWindow !== undefined) {
    if (
      typeof o.contextWindow !== 'number' ||
      !Number.isSafeInteger(o.contextWindow) ||
      o.contextWindow <= 0
    ) {
      throw invalidParams('model.contextWindow must be a positive integer or null')
    }
    contextWindow = o.contextWindow
  }

  let maxOutputTokens: number | null | undefined
  if (o.maxOutputTokens !== undefined) {
    if (o.maxOutputTokens === null) {
      maxOutputTokens = null
    } else if (
      typeof o.maxOutputTokens === 'number' &&
      Number.isSafeInteger(o.maxOutputTokens) &&
      o.maxOutputTokens > 0
    ) {
      maxOutputTokens = o.maxOutputTokens
    } else {
      throw invalidParams('model.maxOutputTokens must be a positive integer or null')
    }
  }

  let reasoning: boolean | undefined
  if (o.reasoning !== undefined) {
    if (typeof o.reasoning !== 'boolean') throw invalidParams('model.reasoning must be a boolean')
    reasoning = o.reasoning
  }

  let reasoningLevels: ModelReasoningLevel[] | undefined
  if (o.reasoningLevels !== undefined) {
    if (
      !Array.isArray(o.reasoningLevels) ||
      o.reasoningLevels.length > 10 ||
      !o.reasoningLevels.every(isModelReasoningLevel)
    ) {
      throw invalidParams('model.reasoningLevels must be a list of reasoning levels')
    }
    reasoningLevels = [...new Set(o.reasoningLevels)]
  }

  let protocols: ProviderProtocol[] | undefined
  if (o.protocols !== undefined) {
    if (
      !Array.isArray(o.protocols) ||
      o.protocols.length === 0 ||
      o.protocols.length > PROVIDER_PROTOCOLS.length ||
      !o.protocols.every(isProviderProtocol)
    ) {
      throw invalidParams('model.protocols must be a non-empty list of protocols')
    }
    protocols = [...new Set(o.protocols)]
  }

  if (typeof o.enabled !== 'boolean') throw invalidParams('model.enabled must be a boolean')
  const source = o.source
  if (source !== 'preset' && source !== 'synced' && source !== 'custom') {
    throw invalidParams('model.source must be preset, synced, or custom')
  }

  const out: ProviderModel = {
    id,
    contextWindow,
    price: validatePrice(o.price),
    enabled: o.enabled,
    source,
  }
  if (name !== undefined) out.name = name
  if (maxOutputTokens !== undefined) out.maxOutputTokens = maxOutputTokens
  if (reasoning !== undefined) out.reasoning = reasoning
  if (reasoningLevels !== undefined) out.reasoningLevels = reasoningLevels
  if (protocols !== undefined) out.protocols = protocols
  if (typeof o.recommended === 'boolean') out.recommended = o.recommended
  if (typeof o.missingUpstream === 'boolean') out.missingUpstream = o.missingUpstream
  if (typeof o.userModified === 'boolean') out.userModified = o.userModified
  return out
}

function validateModels(value: unknown): ProviderModel[] {
  if (!Array.isArray(value) || value.length > PROVIDER_MAX_MODELS) {
    throw invalidParams(`models must be an array of at most ${PROVIDER_MAX_MODELS} models`)
  }
  const seen = new Set<string>()
  const out: ProviderModel[] = []
  for (const item of value) {
    const model = validateModel(item)
    if (seen.has(model.id)) throw invalidParams(`Duplicate model id "${model.id}"`)
    seen.add(model.id)
    out.push(model)
  }
  return out
}

function validateBudget(value: unknown): ProviderBudget | null {
  if (value === null) return null
  const o = fields(value, 'budget')
  if (
    typeof o.monthlyAmount !== 'number' ||
    !Number.isFinite(o.monthlyAmount) ||
    o.monthlyAmount <= 0
  ) {
    throw invalidParams('budget.monthlyAmount must be a positive number')
  }
  return {
    monthlyAmount: o.monthlyAmount,
    currency: validateCurrency(o.currency, 'budget.currency'),
  }
}

function validateBalanceSpec(value: unknown): ProviderBalanceSpec | null {
  if (value === null) return null
  const o = fields(value, 'balanceSpec')
  if (typeof o.reader !== 'string' || !READER_ID_RE.test(o.reader)) {
    throw invalidParams('balanceSpec.reader must be a valid reader id')
  }
  return {
    reader: o.reader,
    ...(o.url !== undefined ? { url: validateHttpUrl(o.url, 'balanceSpec.url') } : {}),
  }
}

export function validateApiKeyValue(value: unknown, key = 'apiKey'): string {
  if (typeof value !== 'string') throw invalidParams(`${key} must be a string`)
  const trimmed = value.trim()
  if (trimmed.length === 0) throw invalidParams(`${key} must not be empty`)
  if (Buffer.byteLength(trimmed, 'utf8') > PROVIDER_MAX_KEY_BYTES) {
    throw invalidParams(`${key} is too large`)
  }
  if (/[\r\n\0]/.test(trimmed)) {
    throw invalidParams(`${key} must not contain line breaks or NUL`)
  }
  return trimmed
}

function validateAuthKind(value: unknown): ProviderAuthKind {
  if (!isProviderAuthKind(value)) {
    throw invalidParams('authKind must be bearer, x-api-key, or none')
  }
  return value
}

export function validateProviderCreate(params: unknown): ProviderCreateInput {
  const o = fields(params)
  const out: ProviderCreateInput = {
    name: reqString(o, 'name', PROVIDER_MAX_NAME_CHARS),
    endpoints: validateEndpoints(o.endpoints, true),
  }
  if (o.id !== undefined) out.id = validateProviderId(o.id, 'id')
  if (o.icon !== undefined) {
    if (typeof o.icon !== 'string' || !ICON_ID_RE.test(o.icon)) {
      throw invalidParams('icon must be a valid identifier')
    }
    out.icon = o.icon
  }
  if (o.presetId !== undefined) {
    out.presetId = o.presetId === null ? null : validateProviderId(o.presetId, 'presetId')
  }
  if (o.followPresetUpdates !== undefined) {
    if (typeof o.followPresetUpdates !== 'boolean') {
      throw invalidParams('followPresetUpdates must be a boolean')
    }
    out.followPresetUpdates = o.followPresetUpdates
  }
  if (o.authKind !== undefined) out.authKind = validateAuthKind(o.authKind)
  if (o.headers !== undefined) out.headers = validateHeaders(o.headers)
  if (o.apiKey !== undefined) {
    out.apiKey = o.apiKey === null || o.apiKey === '' ? null : validateApiKeyValue(o.apiKey)
  }
  if (o.currency !== undefined) {
    out.currency = o.currency === null ? null : validateCurrency(o.currency)
  }
  if (o.balanceSpec !== undefined) out.balanceSpec = validateBalanceSpec(o.balanceSpec)
  if (o.budget !== undefined) out.budget = validateBudget(o.budget)
  if (o.models !== undefined) out.models = validateModels(o.models)
  return out
}

export function validateProviderUpdate(params: unknown): {
  providerId: string
  patch: ProviderUpdatePatch
} {
  const o = fields(params)
  const providerId = validateProviderId(o.providerId)
  const p = fields(o.patch, 'patch')
  const patch: ProviderUpdatePatch = {}
  if (p.name !== undefined) patch.name = reqString(p, 'name', PROVIDER_MAX_NAME_CHARS)
  if (p.icon !== undefined) {
    if (typeof p.icon !== 'string' || !ICON_ID_RE.test(p.icon)) {
      throw invalidParams('patch.icon must be a valid identifier')
    }
    patch.icon = p.icon
  }
  if (p.followPresetUpdates !== undefined) {
    if (typeof p.followPresetUpdates !== 'boolean') {
      throw invalidParams('patch.followPresetUpdates must be a boolean')
    }
    patch.followPresetUpdates = p.followPresetUpdates
  }
  if (p.endpoints !== undefined) patch.endpoints = validateEndpoints(p.endpoints, true)
  if (p.authKind !== undefined) patch.authKind = validateAuthKind(p.authKind)
  if (p.headers !== undefined) patch.headers = validateHeaders(p.headers)
  if (p.currency !== undefined) {
    patch.currency = p.currency === null ? null : validateCurrency(p.currency, 'patch.currency')
  }
  if (p.budget !== undefined) patch.budget = validateBudget(p.budget)
  if (p.models !== undefined) patch.models = validateModels(p.models)
  return { providerId, patch }
}

export function validateProviderTest(params: unknown): ProviderTestInput {
  const o = fields(params)
  const out: ProviderTestInput = {}
  if (o.providerId !== undefined) out.providerId = validateProviderId(o.providerId)
  if (o.endpoints !== undefined) out.endpoints = validateEndpoints(o.endpoints, true)
  if (out.providerId === undefined && out.endpoints === undefined) {
    throw invalidParams('Either providerId or endpoints must be provided')
  }
  if (o.authKind !== undefined) out.authKind = validateAuthKind(o.authKind)
  if (o.headers !== undefined) out.headers = validateHeaders(o.headers)
  if (o.apiKey !== undefined) {
    out.apiKey = o.apiKey === null || o.apiKey === '' ? null : validateApiKeyValue(o.apiKey)
  }
  if (o.modelId !== undefined) {
    const modelId = reqString(o, 'modelId', PROVIDER_MAX_MODEL_ID_CHARS)
    if (/\s|\0/.test(modelId)) throw invalidParams('modelId must not contain whitespace')
    out.modelId = modelId
  }
  if (o.probeMode !== undefined) {
    if (o.probeMode !== 'models' && o.probeMode !== 'minimal_request') {
      throw invalidParams('probeMode must be models or minimal_request')
    }
    out.probeMode = o.probeMode as ProviderProbeMode
  }
  return out
}

export function validateProviderSyncApply(params: unknown): ProviderSyncApplyInput {
  const o = fields(params)
  const out: ProviderSyncApplyInput = {
    providerId: validateProviderId(o.providerId),
  }
  if (o.add !== undefined) out.add = validateModels(o.add)
  if (o.remove !== undefined) {
    if (!Array.isArray(o.remove) || o.remove.length > PROVIDER_MAX_MODELS) {
      throw invalidParams(`remove must be an array of at most ${PROVIDER_MAX_MODELS} model ids`)
    }
    const ids: string[] = []
    for (const item of o.remove) {
      if (
        typeof item !== 'string' ||
        item.length === 0 ||
        item.length > PROVIDER_MAX_MODEL_ID_CHARS ||
        /\s|\0/.test(item)
      ) {
        throw invalidParams('remove must contain valid model ids')
      }
      ids.push(item)
    }
    out.remove = [...new Set(ids)]
  }
  return out
}

function validateKeyScope(value: unknown): string[] | null {
  if (value === null) return null
  if (!Array.isArray(value) || value.length === 0 || value.length > PROVIDER_MAX_COUNT) {
    throw invalidParams('providers must be null or a non-empty list of provider ids')
  }
  const seen = new Set<string>()
  const out: string[] = []
  for (const item of value) {
    const id = validateProviderId(item, 'providers[]')
    if (!seen.has(id)) {
      seen.add(id)
      out.push(id)
    }
  }
  return out
}

function validateMonthlyCap(value: unknown): GatewayKeyCap | null {
  if (value === null) return null
  const o = fields(value, 'monthlyCap')
  if (typeof o.amount !== 'number' || !Number.isFinite(o.amount) || o.amount <= 0) {
    throw invalidParams('monthlyCap.amount must be a positive number')
  }
  return {
    amount: o.amount,
    currency: validateCurrency(o.currency, 'monthlyCap.currency'),
  }
}

function validateExpiresAt(value: unknown): number | null {
  if (value === null) return null
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw invalidParams('expiresAt must be a positive timestamp or null')
  }
  return Math.trunc(value)
}

function validateGatewayKeySecret(value: unknown): string {
  if (typeof value !== 'string') throw invalidParams('secret must be a string')
  if (value.length < GATEWAY_KEY_MIN_LENGTH) {
    throw invalidParams(`secret must be at least ${GATEWAY_KEY_MIN_LENGTH} characters`)
  }
  if (value.length > GATEWAY_KEY_MAX_LENGTH) {
    throw invalidParams(`secret must be at most ${GATEWAY_KEY_MAX_LENGTH} characters`)
  }
  if (/[\s\0]/.test(value)) {
    throw invalidParams('secret must not contain whitespace or NUL')
  }
  return value
}

export function validateGatewayKeyCreate(params: unknown): GatewayKeyCreateInput {
  const o = fields(params)
  const out: GatewayKeyCreateInput = {
    name: reqString(o, 'name', GATEWAY_KEY_NAME_MAX_CHARS),
    providers: validateKeyScope(o.providers),
  }
  if (o.monthlyCap !== undefined) out.monthlyCap = validateMonthlyCap(o.monthlyCap)
  if (o.expiresAt !== undefined) out.expiresAt = validateExpiresAt(o.expiresAt)
  if (o.secret !== undefined) {
    out.secret = o.secret === null ? null : validateGatewayKeySecret(o.secret)
  }
  if (o.managedForAgentId !== undefined) {
    if (o.managedForAgentId === null) {
      out.managedForAgentId = null
    } else if (isAgentId(o.managedForAgentId)) {
      out.managedForAgentId = o.managedForAgentId as AgentId
    } else {
      throw invalidParams('managedForAgentId must be a valid agent id or null')
    }
  }
  return out
}

export function validateGatewayKeyUpdate(params: unknown): GatewayKeyUpdatePatch {
  const o = fields(params)
  const out: GatewayKeyUpdatePatch = {
    id: validateGatewayKeyId(o.id, 'id'),
  }
  if (o.name !== undefined) out.name = reqString(o, 'name', GATEWAY_KEY_NAME_MAX_CHARS)
  if (o.providers !== undefined) out.providers = validateKeyScope(o.providers)
  if (o.monthlyCap !== undefined) out.monthlyCap = validateMonthlyCap(o.monthlyCap)
  if (o.expiresAt !== undefined) out.expiresAt = validateExpiresAt(o.expiresAt)
  return out
}
