// Persisted providers.json types, resilient file I/O, and legacy record sanitization.

import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import {
  PROVIDER_ID_RE,
  PROVIDER_MAX_BALANCE_SCALE,
  PROVIDER_NEW_MODELS,
  PROVIDER_PROTOCOLS,
  isLocalEndpoints,
  normalizeProtocolEndpointUrl,
  parseBalanceJsonPath,
  type ModelPrice,
  type ProviderAuthKind,
  type ProviderBalance,
  type ProviderBalanceSpec,
  type ProviderBudget,
  type ProviderEndpoints,
  type ProviderErrorKind,
  type ProviderKind,
  type ProviderModel,
  type ProviderNewModels,
  type ProviderPreset,
  type ProviderProtocol,
  type ProviderProtocolTestResult,
  type ProviderQuotaSpec,
  type ProviderStatus,
} from '@shared/providers'
import { uniqueAtomicTempPath } from '../settings-file'

export const STORE_VERSION = 1
export const READ_RETRY_MS: readonly number[] = [50, 100, 150, 300, 400]

const TRANSIENT_READ_ERRORS = new Set([
  'EACCES',
  'EPERM',
  'EBUSY',
  'EMFILE',
  'ENFILE',
  'EAGAIN',
  'EIO',
])
const STORED_CURRENCY_RE = /^[A-Z]{3,8}$/

const VALID_ERROR_KINDS = new Set<ProviderErrorKind>([
  'auth_invalid',
  'auth_forbidden',
  'region_blocked',
  'insufficient_balance',
  'rate_limited',
  'invalid_address',
  'timeout',
  'not_running',
  'error',
])

/** Persisted provider record; never contains API keys. */
export interface StoredProvider {
  id: string
  name: string
  icon: string
  kind: ProviderKind
  presetId: string | null
  routeId?: string | null
  endpointsModified?: boolean
  followPresetUpdates: boolean
  endpoints: ProviderEndpoints
  authKind: ProviderAuthKind
  headers: Record<string, string>
  /** The addresses the headers that hold a key were entered for; absent when they still apply. */
  headerAddresses?: string[]
  currency: string | null
  balanceSpec: ProviderBalanceSpec | null
  balance: ProviderBalance | null
  quotaSpec?: ProviderQuotaSpec | null
  budget: ProviderBudget | null
  status: ProviderStatus
  models: ProviderModel[]
  modelsPicked?: boolean
  disabled?: boolean
  newModels?: ProviderNewModels
  createdAt: number
  updatedAt: number
}

export interface StoredProvidersFile {
  version: typeof STORE_VERSION
  providers: StoredProvider[]
  /** Written after a start that could not read the whole list, so providers may be missing. */
  partial?: true
}

export type ProvidersFileRead =
  { kind: 'missing' } | { kind: 'ok'; text: string } | { kind: 'failed'; reason: string }

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function validCurrencyCode(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const code = value.trim().toUpperCase()
  return STORED_CURRENCY_RE.test(code) ? code : null
}

export function sanitizeStoredPrice(
  raw: unknown,
  fallbackCurrency: string,
): { price: ModelPrice | null; healed: boolean } {
  if (raw === null || raw === undefined) return { price: null, healed: false }
  if (
    !isRecord(raw) ||
    typeof raw.input !== 'number' ||
    !Number.isFinite(raw.input) ||
    raw.input < 0 ||
    typeof raw.output !== 'number' ||
    !Number.isFinite(raw.output) ||
    raw.output < 0
  ) {
    return { price: null, healed: true }
  }
  const existingCurrency = validCurrencyCode(raw.currency)
  const currency = existingCurrency ?? fallbackCurrency
  let healed = raw.currency !== currency
  const price: ModelPrice = {
    currency,
    input: raw.input,
    output: raw.output,
  }
  if (raw.cacheRead !== undefined) {
    if (typeof raw.cacheRead === 'number' && Number.isFinite(raw.cacheRead) && raw.cacheRead >= 0) {
      price.cacheRead = raw.cacheRead
    } else {
      healed = true
    }
  }
  if (raw.cacheWrite !== undefined) {
    if (
      typeof raw.cacheWrite === 'number' &&
      Number.isFinite(raw.cacheWrite) &&
      raw.cacheWrite >= 0
    ) {
      price.cacheWrite = raw.cacheWrite
    } else {
      healed = true
    }
  }
  return { price, healed }
}

function sanitizeStoredModels(
  raw: unknown,
  fallbackCurrency: string,
): { models: ProviderModel[]; healed: boolean } {
  if (!Array.isArray(raw)) return { models: [], healed: false }
  let healed = false
  const models: ProviderModel[] = []
  for (const entry of raw) {
    if (!isRecord(entry) || typeof entry.id !== 'string' || entry.id.trim().length === 0) {
      healed = true
      continue
    }
    let model = entry as unknown as ProviderModel
    if (entry.price !== null && entry.price !== undefined) {
      const checked = sanitizeStoredPrice(entry.price, fallbackCurrency)
      if (checked.healed) {
        healed = true
        model = { ...model, price: checked.price }
      }
    }
    if (model.source === 'custom' && (model.missingUpstream || model.missingSince !== undefined)) {
      healed = true
      model = { ...model }
      delete model.missingUpstream
      delete model.missingSince
    }
    models.push(model)
  }
  return { models, healed }
}

export async function writeAtomicJson(file: string, data: unknown, mode = 0o600): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true })
  const temp = uniqueAtomicTempPath(file)
  try {
    await writeFile(temp, `${JSON.stringify(data, null, 2)}\n`, { mode })
    await rename(temp, file)
  } catch (error) {
    await rm(temp, { force: true }).catch(() => {})
    throw error
  }
}

export async function readProvidersFileText(
  file: string,
  retryMs: readonly number[],
): Promise<ProvidersFileRead> {
  for (let attempt = 0; ; attempt++) {
    try {
      return { kind: 'ok', text: await readFile(file, 'utf8') }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'ENOENT') return { kind: 'missing' }
      const wait = code && TRANSIENT_READ_ERRORS.has(code) ? retryMs[attempt] : undefined
      if (wait === undefined) {
        return {
          kind: 'failed',
          reason: error instanceof Error ? error.message : String(error),
        }
      }
      await new Promise((resolve) => setTimeout(resolve, wait))
    }
  }
}

export function defaultStatus(): ProviderStatus {
  return { state: 'unknown', checkedAt: null, latencyMs: null, error: null }
}

function sanitizeProtocolResults(
  raw: unknown,
): Partial<Record<ProviderProtocol, ProviderProtocolTestResult>> | undefined {
  if (!isRecord(raw)) return undefined
  const out: Partial<Record<ProviderProtocol, ProviderProtocolTestResult>> = {}
  let count = 0
  for (const proto of PROVIDER_PROTOCOLS) {
    const entry = raw[proto]
    if (!isRecord(entry)) continue
    const st = entry.status
    if (st !== 'ok' && st !== 'error' && st !== 'skipped' && st !== 'unsupported') continue
    out[proto] = {
      protocol: proto,
      status: st,
      url: typeof entry.url === 'string' ? entry.url : null,
      latencyMs: typeof entry.latencyMs === 'number' ? entry.latencyMs : null,
      ...(typeof entry.httpStatus === 'number' ? { httpStatus: entry.httpStatus } : {}),
      ...(typeof entry.error === 'string' ? { error: entry.error } : {}),
      ...(typeof entry.errorKind === 'string' &&
      VALID_ERROR_KINDS.has(entry.errorKind as ProviderErrorKind)
        ? { errorKind: entry.errorKind as ProviderErrorKind }
        : {}),
    }
    count++
  }
  return count > 0 ? out : undefined
}

export function cloneBalanceSpec(
  spec: ProviderBalanceSpec | null | undefined,
): ProviderBalanceSpec | null {
  if (!spec) return null
  return {
    reader: spec.reader,
    ...(spec.url !== undefined ? { url: spec.url } : {}),
    ...(spec.jsonPath !== undefined ? { jsonPath: spec.jsonPath } : {}),
    ...(spec.currency !== undefined ? { currency: spec.currency } : {}),
    ...(spec.scale !== undefined ? { scale: spec.scale } : {}),
  }
}

export function cloneQuotaSpec(
  spec: ProviderQuotaSpec | null | undefined,
): ProviderQuotaSpec | null {
  if (!spec) return null
  return {
    mode: spec.mode,
    ...(spec.url !== undefined ? { url: spec.url } : {}),
  }
}

function deserializeQuotaSpec(raw: unknown): ProviderQuotaSpec | null {
  if (!isRecord(raw)) return null
  if (raw.mode !== 'off' && raw.mode !== 'auto' && raw.mode !== 'kettu-v1') return null
  const spec: ProviderQuotaSpec = { mode: raw.mode }
  if (typeof raw.url === 'string' && raw.url.trim().length > 0) {
    spec.url = raw.url.trim()
  }
  if (spec.mode === 'kettu-v1' && !spec.url) return null
  return spec
}

function deserializeBalanceSpec(raw: unknown): ProviderBalanceSpec | null {
  if (!isRecord(raw) || typeof raw.reader !== 'string' || !PROVIDER_ID_RE.test(raw.reader)) {
    return null
  }
  const spec: ProviderBalanceSpec = { reader: raw.reader }
  if (typeof raw.url === 'string' && raw.url.trim().length > 0) {
    spec.url = raw.url.trim()
  }
  if (typeof raw.jsonPath === 'string' && parseBalanceJsonPath(raw.jsonPath)) {
    spec.jsonPath = raw.jsonPath.trim()
  }
  if (
    typeof raw.currency === 'string' &&
    STORED_CURRENCY_RE.test(raw.currency.trim().toUpperCase())
  ) {
    spec.currency = raw.currency.trim().toUpperCase()
  }
  if (
    typeof raw.scale === 'number' &&
    Number.isFinite(raw.scale) &&
    raw.scale > 0 &&
    raw.scale <= PROVIDER_MAX_BALANCE_SCALE
  ) {
    spec.scale = raw.scale
  }
  if (spec.reader === 'custom' && (!spec.url || !spec.jsonPath)) return null
  return spec
}

export function sanitizeStoredProvider(
  raw: unknown,
  findPreset: (presetId: string) => ProviderPreset | null,
  now: () => number,
): { provider: StoredProvider; healed: boolean } | null {
  if (!isRecord(raw)) return null
  if (typeof raw.id !== 'string' || !PROVIDER_ID_RE.test(raw.id)) return null
  if (typeof raw.name !== 'string' || raw.name.trim().length === 0) return null
  if (!isRecord(raw.endpoints)) return null
  const endpoints: ProviderEndpoints = {}
  for (const protocol of PROVIDER_PROTOCOLS) {
    if (typeof raw.endpoints[protocol] === 'string' && raw.endpoints[protocol].trim()) {
      endpoints[protocol] = normalizeProtocolEndpointUrl(raw.endpoints[protocol], protocol)
    }
  }
  const local = isLocalEndpoints(endpoints)
  const kind: ProviderKind =
    raw.kind === 'preset' || raw.kind === 'custom' || raw.kind === 'local' || raw.kind === 'plugin'
      ? raw.kind
      : local
        ? 'local'
        : 'custom'
  const authKind: ProviderAuthKind =
    raw.authKind === 'bearer' || raw.authKind === 'x-api-key' || raw.authKind === 'none'
      ? raw.authKind
      : local
        ? 'none'
        : 'bearer'
  const headers: Record<string, string> = {}
  if (isRecord(raw.headers)) {
    for (const [k, v] of Object.entries(raw.headers)) {
      if (typeof v === 'string') headers[k] = v
    }
  }
  const protocols = isRecord(raw.status) ? sanitizeProtocolResults(raw.status.protocols) : undefined
  const status: ProviderStatus = isRecord(raw.status)
    ? {
        state:
          raw.status.state === 'connected' ||
          raw.status.state === 'unreachable' ||
          raw.status.state === 'auth_error' ||
          raw.status.state === 'error'
            ? raw.status.state
            : 'unknown',
        checkedAt: typeof raw.status.checkedAt === 'number' ? raw.status.checkedAt : null,
        latencyMs: typeof raw.status.latencyMs === 'number' ? raw.status.latencyMs : null,
        error: typeof raw.status.error === 'string' ? raw.status.error : null,
        ...(typeof raw.status.errorKind === 'string' &&
        VALID_ERROR_KINDS.has(raw.status.errorKind as ProviderErrorKind)
          ? { errorKind: raw.status.errorKind as ProviderErrorKind }
          : {}),
        ...(typeof raw.status.httpStatus === 'number' ? { httpStatus: raw.status.httpStatus } : {}),
        ...(protocols ? { protocols } : {}),
      }
    : defaultStatus()

  const presetId =
    typeof raw.presetId === 'string' && PROVIDER_ID_RE.test(raw.presetId) ? raw.presetId : null
  const currency = typeof raw.currency === 'string' ? raw.currency : null
  const balanceSpec = !local ? deserializeBalanceSpec(raw.balanceSpec) : null
  const balance =
    !local && isRecord(raw.balance) ? (raw.balance as unknown as ProviderBalance) : null
  const budget = isRecord(raw.budget) ? (raw.budget as unknown as ProviderBudget) : null
  const preset = presetId ? findPreset(presetId) : null
  const defaultPriceCurrency =
    validCurrencyCode(currency) ??
    validCurrencyCode(balanceSpec?.currency) ??
    validCurrencyCode(balance?.currency) ??
    validCurrencyCode(budget?.currency) ??
    validCurrencyCode(preset?.currency) ??
    'USD'
  const { models, healed } = sanitizeStoredModels(raw.models, defaultPriceCurrency)

  return {
    healed,
    provider: {
      id: raw.id,
      name: raw.name.trim(),
      icon: typeof raw.icon === 'string' && PROVIDER_ID_RE.test(raw.icon) ? raw.icon : 'custom',
      kind,
      presetId,
      ...(typeof raw.routeId === 'string' && PROVIDER_ID_RE.test(raw.routeId)
        ? { routeId: raw.routeId }
        : {}),
      ...(typeof raw.endpointsModified === 'boolean'
        ? { endpointsModified: raw.endpointsModified }
        : {}),
      followPresetUpdates: raw.followPresetUpdates === true,
      endpoints,
      authKind,
      headers,
      ...(Array.isArray(raw.headerAddresses)
        ? { headerAddresses: raw.headerAddresses.filter((each) => typeof each === 'string') }
        : {}),
      currency,
      balanceSpec,
      balance,
      quotaSpec: deserializeQuotaSpec(raw.quotaSpec),
      budget,
      status,
      models,
      ...(raw.modelsPicked === true ? { modelsPicked: true } : {}),
      ...(raw.disabled === true ? { disabled: true } : {}),
      ...(PROVIDER_NEW_MODELS.includes(raw.newModels as ProviderNewModels)
        ? { newModels: raw.newModels as ProviderNewModels }
        : {}),
      createdAt: typeof raw.createdAt === 'number' ? raw.createdAt : now(),
      updatedAt: typeof raw.updatedAt === 'number' ? raw.updatedAt : now(),
    },
  }
}
