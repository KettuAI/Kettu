// Shared failure precedence across single-address detection, configured connection testing, and
// `/v1/models` refresh. Region refusals outrank 401/403 key errors when no protocol succeeded,
// because geo-blocking rejects the request before checking credentials.

import type {
  ProviderDiscoveredModel,
  ProviderEndpoints,
  ProviderErrorKind,
  ProviderProtocol,
  ProviderProtocolTestResult,
  ProviderTestOutcome,
  ProviderTestResult,
} from '@shared/providers'
import { isProviderRedirectError } from './probe-fetch'

export const INSUFFICIENT_BALANCE_BODY_RE =
  /insufficient[_\s-]?(?:account[_\s-]?)?(?:balance|quota|credit)|quota[_\s-]?exceeded|out of credits|pre-?deduct.*quota|余额不足|额度不足|预扣费额度失败/i

const REGION_BLOCKED_BODY_RE =
  /\bregion_unavailable\b|\bunsupported_country|\bunsupported_location\b|\blocation is not supported\b|\b(?:unavailable|unsupported|not\s+(?:currently\s+)?(?:available|supported|allowed))\s+(?:in|from)\s+(?:your|unsupported)\s+(?:current\s+)?(?:countr|region|location|territor)|(?:当前|所在|您的|你的)的?(?:国家|地区)[^\n。！？；;]{0,16}(?:不可用|不支持|无法使用|未开放|受限)|不支持[^\n。！？；;]{0,8}所在的?(?:国家|地区)/i

/**
 * Whether the server refused where the request came from, usually the exit of a proxy. It answers so
 * before it looks at the key; Google does it with 400.
 */
export function isRegionRefusal(status: number, bodyText: string): boolean {
  return (
    (status === 400 || status === 403 || status === 451) && REGION_BLOCKED_BODY_RE.test(bodyText)
  )
}

export function classifyHttpError(
  status: number,
  bodyText: string,
): {
  outcome: ProviderTestOutcome
  errorKind: ProviderErrorKind
} {
  if (isRegionRefusal(status, bodyText)) return { outcome: 'error', errorKind: 'region_blocked' }
  if (status === 401) return { outcome: 'auth_error', errorKind: 'auth_invalid' }
  if (status === 402) return { outcome: 'error', errorKind: 'insufficient_balance' }
  if (status === 403) {
    if (INSUFFICIENT_BALANCE_BODY_RE.test(bodyText)) {
      return { outcome: 'error', errorKind: 'insufficient_balance' }
    }
    return { outcome: 'auth_error', errorKind: 'auth_forbidden' }
  }
  if (status === 429) return { outcome: 'error', errorKind: 'rate_limited' }
  if (status === 404) return { outcome: 'no_models_endpoint', errorKind: 'invalid_address' }
  if (status === 400 || status === 422) {
    if (
      /invalid[_\s-]?api[_\s-]?key|unauthorized|authentication[_\s-]?error|incorrect api key/i.test(
        bodyText,
      )
    ) {
      return { outcome: 'auth_error', errorKind: 'auth_invalid' }
    }
    if (INSUFFICIENT_BALANCE_BODY_RE.test(bodyText)) {
      return { outcome: 'error', errorKind: 'insufficient_balance' }
    }
  }
  return { outcome: 'error', errorKind: 'error' }
}

export function classifyNetworkFailure(
  error: unknown,
  isLocal: boolean,
): {
  errorKind: ProviderErrorKind
  message: string
} {
  const err = error as Error & { code?: string; cause?: { code?: string } }
  const code = err?.code ?? err?.cause?.code ?? ''
  const rawMessage = err?.message ?? 'Connection failed'
  if (isProviderRedirectError(error)) {
    return { errorKind: 'invalid_address', message: rawMessage }
  }
  if (isLocal) {
    return {
      errorKind: 'not_running',
      message: 'Local gateway is not running or could not be reached.',
    }
  }
  if (
    err?.name === 'TimeoutError' ||
    err?.name === 'AbortError' ||
    code === 'ETIMEDOUT' ||
    /timed? out|abort/i.test(rawMessage)
  ) {
    return {
      errorKind: 'timeout',
      message: rawMessage,
    }
  }
  return {
    errorKind: 'timeout',
    message: rawMessage,
  }
}

export interface SingleProbeOutcome {
  result: ProviderProtocolTestResult
  models: ProviderDiscoveredModel[]
  /** The parsed answer of a model list. */
  body?: unknown
  /** The service may have models that are not in `models`. */
  modelsPartial?: boolean
  networkFailed?: boolean
  redirectBlocked?: boolean
  noModelsEndpoint?: boolean
  modelRejected?: boolean
}

export type ModelsUrlProbeState = 'ok' | 'partial' | 'no_models_endpoint' | 'failed' | 'skipped'

export const listedState = (probe: SingleProbeOutcome): ModelsUrlProbeState =>
  probe.modelsPartial ? 'partial' : 'ok'

export function recordModelsUrlState(
  states: Map<string, ModelsUrlProbeState>,
  url: string,
  next: ModelsUrlProbeState,
): void {
  const prev = states.get(url)
  if (prev === 'ok') return
  if (next === 'ok' || next === 'partial' || next === 'failed') {
    states.set(url, next)
    return
  }
  if (!prev) states.set(url, next)
}

export function isModelsCatalogComplete(states: ReadonlyMap<string, ModelsUrlProbeState>): boolean {
  let anyOk = false
  for (const state of states.values()) {
    if (state === 'ok') {
      anyOk = true
    } else if (state !== 'no_models_endpoint') {
      return false
    }
  }
  return anyOk
}

/** Of two refusals the one to report: the region explains more than a bare 403. */
export function clearerRefusal(
  first: ProviderProtocolTestResult | null,
  next: ProviderProtocolTestResult,
): ProviderProtocolTestResult {
  return first && (first.errorKind === 'region_blocked' || next.errorKind !== 'region_blocked')
    ? first
    : next
}

export interface ProbeFailureInput {
  isLocal: boolean
  models: ProviderDiscoveredModel[]
  abortive: ProviderProtocolTestResult | null
  firstAuthInvalid: ProviderProtocolTestResult | null
  refusal: ProviderProtocolTestResult | null
  anyNetworkFailed: boolean
  firstNetworkError: ProviderProtocolTestResult | null
  primary: ProviderProtocolTestResult | null
  noModelsOutcome: boolean
  defaultErrorKind: ProviderErrorKind
  defaultHttpStatus: number | null
  defaultMessage: string | null
  protocols?: Partial<Record<ProviderProtocol, ProviderProtocolTestResult>>
  detectedEndpoints?: ProviderEndpoints
}

/**
 * Picks the top-level failure result when no protocol succeeded.
 * Precedence: insufficient balance > region blocked > invalid auth > forbidden auth > unreachable >
 * other/unsupported error.
 */
export function resolveProbeFailureResult(input: ProbeFailureInput): ProviderTestResult {
  const extra = {
    ...(input.protocols ? { protocols: input.protocols } : {}),
    ...(input.detectedEndpoints ? { detectedEndpoints: input.detectedEndpoints } : {}),
  }

  if (input.abortive) {
    return {
      outcome: 'error',
      errorKind: input.abortive.errorKind ?? 'insufficient_balance',
      isLocal: input.isLocal,
      latencyMs: input.abortive.latencyMs,
      models: input.models,
      httpStatus: input.abortive.httpStatus ?? null,
      message: input.abortive.error ?? null,
      ...extra,
    }
  }

  if (input.refusal?.errorKind === 'region_blocked') {
    return {
      outcome: 'error',
      errorKind: 'region_blocked',
      isLocal: input.isLocal,
      latencyMs: input.refusal.latencyMs,
      models: input.models,
      httpStatus: input.refusal.httpStatus ?? 403,
      message: input.refusal.error ?? null,
      ...extra,
    }
  }

  if (input.firstAuthInvalid) {
    return {
      outcome: 'auth_error',
      errorKind: input.firstAuthInvalid.errorKind ?? 'auth_invalid',
      isLocal: input.isLocal,
      latencyMs: input.firstAuthInvalid.latencyMs,
      models: input.models,
      httpStatus: input.firstAuthInvalid.httpStatus ?? null,
      message: input.firstAuthInvalid.error ?? null,
      ...extra,
    }
  }

  if (input.refusal) {
    return {
      outcome: 'auth_error',
      errorKind: input.refusal.errorKind ?? 'auth_forbidden',
      isLocal: input.isLocal,
      latencyMs: input.refusal.latencyMs,
      models: input.models,
      httpStatus: input.refusal.httpStatus ?? 403,
      message: input.refusal.error ?? null,
      ...extra,
    }
  }

  if (input.anyNetworkFailed) {
    const netError = input.firstNetworkError ?? input.primary
    return {
      outcome: 'unreachable',
      errorKind: netError?.errorKind ?? (input.isLocal ? 'not_running' : 'timeout'),
      isLocal: input.isLocal,
      latencyMs: netError?.latencyMs ?? null,
      models: input.models,
      httpStatus: null,
      message: netError?.error ?? null,
      ...extra,
    }
  }

  return {
    outcome: input.noModelsOutcome ? 'no_models_endpoint' : 'error',
    errorKind: input.primary?.errorKind ?? input.defaultErrorKind,
    isLocal: input.isLocal,
    latencyMs: input.primary?.latencyMs ?? null,
    models: input.models,
    httpStatus: input.primary?.httpStatus ?? input.defaultHttpStatus,
    message: input.primary?.error ?? input.defaultMessage,
    ...extra,
  }
}
