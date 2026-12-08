// Connectivity testing and `/v1/models` synchronization for model providers and local gateways.

import {
  isLocalEndpoints,
  isLoopbackUrl,
  isModelReasoningLevel,
  isProviderProtocol,
  type ModelReasoningLevel,
  type ProviderAuthKind,
  type ProviderDiscoveredModel,
  type ProviderEndpoints,
  type ProviderProbeMode,
  type ProviderProtocol,
  type ProviderTestResult,
} from '@shared/providers'
import { createRedactor } from '@shared/log/redact'
import type { Fetch } from '../proxy-fetch'
import { readLimited } from '../registry'

const PROBE_TIMEOUT_MS = 15_000
const MAX_MODELS_RESPONSE_BYTES = 2 * 1024 * 1024
const MAX_ERROR_BODY_BYTES = 4 * 1024
const ANTHROPIC_VERSION = '2023-06-01'

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function stripTrailingSlash(url: string): string {
  return url.replace(/\/+$/, '')
}

/** Builds the `/models` URL from a protocol base URL. */
export function modelsEndpointUrl(baseUrl: string, protocol: ProviderProtocol): string {
  const base = stripTrailingSlash(baseUrl)
  if (protocol === 'anthropic') {
    return base.endsWith('/v1') ? `${base}/models` : `${base}/v1/models`
  }
  if (/\/v\d+$/.test(base)) return `${base}/models`
  return `${base}/v1/models`
}

/** Builds the inference endpoint URL for a minimal 1-token probe. */
function inferenceEndpointUrl(baseUrl: string, protocol: ProviderProtocol): string {
  const base = stripTrailingSlash(baseUrl)
  switch (protocol) {
    case 'anthropic':
      return base.endsWith('/v1') ? `${base}/messages` : `${base}/v1/messages`
    case 'chat':
      return `${base}/chat/completions`
    case 'responses':
      return `${base}/responses`
  }
}

export function buildProviderAuthHeaders(
  protocol: ProviderProtocol,
  authKind: ProviderAuthKind,
  apiKey: string | null,
  extraHeaders?: Record<string, string>,
): Record<string, string> {
  const headers: Record<string, string> = { ...(extraHeaders ?? {}) }
  if (protocol === 'anthropic' && !hasHeader(headers, 'anthropic-version')) {
    headers['anthropic-version'] = ANTHROPIC_VERSION
  }
  if (!apiKey || authKind === 'none') return headers
  if (authKind === 'x-api-key') {
    headers['x-api-key'] = apiKey
  } else {
    headers['Authorization'] = `Bearer ${apiKey}`
  }
  return headers
}

function hasHeader(headers: Record<string, string>, target: string): boolean {
  const lower = target.toLowerCase()
  return Object.keys(headers).some((key) => key.toLowerCase() === lower)
}

function sanitizeErrorText(text: string, apiKey: string | null): string {
  const redact = createRedactor({
    secrets: () => (apiKey ? [apiKey] : []),
  })
  return redact(text).slice(0, 500)
}

function parsePositiveInt(value: unknown): number | null {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) return value
  return null
}

function extractDiscoveredModels(body: unknown): ProviderDiscoveredModel[] {
  let list: unknown[] = []
  if (Array.isArray(body)) {
    list = body
  } else if (isRecord(body)) {
    if (Array.isArray(body.data)) list = body.data
    else if (Array.isArray(body.models)) list = body.models
  }
  const seen = new Set<string>()
  const out: ProviderDiscoveredModel[] = []
  for (const item of list) {
    if (!isRecord(item) || typeof item.id !== 'string') continue
    const id = item.id.trim()
    if (id.length === 0 || id.length > 256 || /\s|\0/.test(id) || seen.has(id)) continue
    seen.add(id)
    const contextWindow =
      parsePositiveInt(item.context_window) ??
      parsePositiveInt(item.contextWindow) ??
      parsePositiveInt(item.context_length) ??
      parsePositiveInt(item.max_context_length) ??
      parsePositiveInt(item.max_input_tokens) ??
      null
    const maxOutputTokens =
      parsePositiveInt(item.max_output_tokens) ??
      parsePositiveInt(item.maxOutputTokens) ??
      parsePositiveInt(item.max_completion_tokens)
    const name =
      typeof item.display_name === 'string' && item.display_name.trim().length > 0
        ? item.display_name.trim()
        : typeof item.name === 'string' && item.name.trim().length > 0 && item.name.trim() !== id
          ? item.name.trim()
          : undefined
    const reasoning =
      typeof item.reasoning === 'boolean'
        ? item.reasoning
        : typeof item.supports_reasoning === 'boolean'
          ? item.supports_reasoning
          : undefined
    let reasoningLevels: ModelReasoningLevel[] | undefined
    if (
      Array.isArray(item.reasoning_levels) &&
      item.reasoning_levels.every(isModelReasoningLevel)
    ) {
      reasoningLevels = [...new Set(item.reasoning_levels)]
    }
    let protocols: ProviderProtocol[] | undefined
    if (Array.isArray(item.protocols) && item.protocols.every(isProviderProtocol)) {
      const unique = [...new Set(item.protocols)]
      if (unique.length > 0) protocols = unique
    }
    out.push({
      id,
      ...(name ? { name } : {}),
      contextWindow,
      ...(maxOutputTokens !== null ? { maxOutputTokens } : {}),
      ...(reasoning !== undefined ? { reasoning } : {}),
      ...(reasoningLevels ? { reasoningLevels } : {}),
      ...(protocols ? { protocols } : {}),
    })
  }
  return out
}

/** Picks the preferred protocol endpoint to probe `/v1/models` against. */
function pickProbeTarget(
  endpoints: ProviderEndpoints,
): { protocol: ProviderProtocol; baseUrl: string } | null {
  for (const protocol of ['chat', 'responses', 'anthropic'] as const) {
    const url = endpoints[protocol]?.trim()
    if (url) return { protocol, baseUrl: url }
  }
  return null
}

export interface ProbeProviderOptions {
  endpoints: ProviderEndpoints
  authKind: ProviderAuthKind
  headers?: Record<string, string>
  apiKey: string | null
  modelId?: string
  probeMode?: ProviderProbeMode
  timeoutMs?: number
  fetch?: Fetch
}

async function runMinimalProbe(
  target: { protocol: ProviderProtocol; baseUrl: string },
  options: ProbeProviderOptions,
  isLocal: boolean,
): Promise<ProviderTestResult> {
  const started = Date.now()
  const url = inferenceEndpointUrl(target.baseUrl, target.protocol)
  const headers: Record<string, string> = {
    ...buildProviderAuthHeaders(target.protocol, options.authKind, options.apiKey, options.headers),
    'content-type': 'application/json',
  }
  const model = options.modelId || 'test'
  const payload =
    target.protocol === 'anthropic'
      ? { model, max_tokens: 1, messages: [{ role: 'user', content: 'hi' }] }
      : target.protocol === 'responses'
        ? { model, input: 'hi', max_output_tokens: 1 }
        : { model, max_tokens: 1, messages: [{ role: 'user', content: 'hi' }] }

  try {
    const response = await (options.fetch ?? fetch)(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(options.timeoutMs ?? PROBE_TIMEOUT_MS),
    })
    const latencyMs = Date.now() - started
    const bodyText = (await readLimited(response, MAX_ERROR_BODY_BYTES)) ?? ''
    if (response.status === 401 || response.status === 403) {
      return {
        outcome: 'auth_error',
        isLocal,
        latencyMs,
        models: [],
        httpStatus: response.status,
        message: sanitizeErrorText(bodyText || `HTTP ${response.status}`, options.apiKey),
      }
    }
    // 2xx or a 400 (e.g. unknown model id after passing auth) confirms the endpoint and key.
    if (response.ok || (response.status === 400 && !/auth|key|token/i.test(bodyText))) {
      return {
        outcome: 'ok',
        isLocal,
        latencyMs,
        models: [],
        httpStatus: response.status,
        message: null,
      }
    }
    return {
      outcome: 'error',
      isLocal,
      latencyMs,
      models: [],
      httpStatus: response.status,
      message: sanitizeErrorText(bodyText || `HTTP ${response.status}`, options.apiKey),
    }
  } catch (error) {
    return {
      outcome: 'unreachable',
      isLocal,
      latencyMs: Date.now() - started,
      models: [],
      httpStatus: null,
      message: isLocal
        ? 'Local gateway is not running or could not be reached.'
        : sanitizeErrorText((error as Error).message, options.apiKey),
    }
  }
}

export async function testProviderConnection(
  options: ProbeProviderOptions,
): Promise<ProviderTestResult> {
  const isLocal = isLocalEndpoints(options.endpoints)
  const target = pickProbeTarget(options.endpoints)
  if (!target) {
    return {
      outcome: 'error',
      isLocal,
      latencyMs: null,
      models: [],
      httpStatus: null,
      message: 'No protocol endpoint is configured.',
    }
  }
  if (options.probeMode === 'minimal_request') {
    return runMinimalProbe(target, options, isLocal)
  }

  const started = Date.now()
  const url = modelsEndpointUrl(target.baseUrl, target.protocol)
  const headers = buildProviderAuthHeaders(
    target.protocol,
    isLocal && !options.apiKey ? 'none' : options.authKind,
    options.apiKey,
    options.headers,
  )

  try {
    const response = await (options.fetch ?? fetch)(url, {
      method: 'GET',
      headers,
      signal: AbortSignal.timeout(options.timeoutMs ?? PROBE_TIMEOUT_MS),
    })
    const latencyMs = Date.now() - started
    if (response.status === 401 || response.status === 403) {
      const bodyText = (await readLimited(response, MAX_ERROR_BODY_BYTES)) ?? ''
      return {
        outcome: 'auth_error',
        isLocal,
        latencyMs,
        models: [],
        httpStatus: response.status,
        message: sanitizeErrorText(bodyText || `HTTP ${response.status}`, options.apiKey),
      }
    }
    if (response.status === 404 || response.status === 405 || response.status === 501) {
      void response.body?.cancel()
      return {
        outcome: 'no_models_endpoint',
        isLocal,
        latencyMs,
        models: [],
        httpStatus: response.status,
        message: 'Endpoint does not expose /v1/models.',
      }
    }
    if (!response.ok) {
      const bodyText = (await readLimited(response, MAX_ERROR_BODY_BYTES)) ?? ''
      return {
        outcome: 'error',
        isLocal,
        latencyMs,
        models: [],
        httpStatus: response.status,
        message: sanitizeErrorText(bodyText || `HTTP ${response.status}`, options.apiKey),
      }
    }
    const text = await readLimited(response, MAX_MODELS_RESPONSE_BYTES)
    if (text === null) {
      return {
        outcome: 'error',
        isLocal,
        latencyMs,
        models: [],
        httpStatus: response.status,
        message: 'Model listing response was too large.',
      }
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch {
      return {
        outcome: 'no_models_endpoint',
        isLocal,
        latencyMs,
        models: [],
        httpStatus: response.status,
        message: 'Model listing endpoint did not return JSON.',
      }
    }
    const models = extractDiscoveredModels(parsed)
    return {
      outcome: 'ok',
      isLocal,
      latencyMs,
      models,
      httpStatus: response.status,
      message: null,
    }
  } catch (error) {
    return {
      outcome: 'unreachable',
      isLocal,
      latencyMs: Date.now() - started,
      models: [],
      httpStatus: null,
      message: isLocal
        ? 'Local gateway is not running or could not be reached.'
        : sanitizeErrorText((error as Error).message, options.apiKey),
    }
  }
}

const LOCAL_GATEWAY_INFO_TIMEOUT_MS = 1_500
const MAX_LOCAL_INFO_BYTES = 64 * 1024

export interface LocalGatewayProbeInfo {
  name?: string
  endpoints: ProviderEndpoints
}

/**
 * Queries a running loopback gateway's root metadata endpoint (`GET /`) to discover all wire
 * protocols it advertises (e.g. `apis: ["/v1/chat/completions", "/v1/responses", "/v1/messages"]`).
 * Completely generic and non-fatal; returns empty endpoints if unreachable or unsupported.
 */
export async function probeLocalGatewayInfo(
  baseUrl: string,
  fetchFn: Fetch = fetch,
  timeoutMs = LOCAL_GATEWAY_INFO_TIMEOUT_MS,
): Promise<LocalGatewayProbeInfo> {
  if (!isLoopbackUrl(baseUrl)) return { endpoints: {} }
  let origin: string
  try {
    const parsed = new URL(baseUrl.trim())
    origin = `${parsed.protocol}//${parsed.host}`
  } catch {
    return { endpoints: {} }
  }
  try {
    const response = await fetchFn(`${origin}/`, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (!response.ok) {
      void response.body?.cancel()
      return { endpoints: {} }
    }
    const text = await readLimited(response, MAX_LOCAL_INFO_BYTES)
    if (!text) return { endpoints: {} }
    const parsed: unknown = JSON.parse(text)
    if (!isRecord(parsed)) return { endpoints: {} }
    const endpoints: ProviderEndpoints = {}
    if (Array.isArray(parsed.apis)) {
      const apiSet = new Set(
        parsed.apis
          .filter((item): item is string => typeof item === 'string')
          .map((s) => s.trim().toLowerCase()),
      )
      if (apiSet.has('/v1/messages') || apiSet.has('/messages')) {
        endpoints.anthropic = origin
      }
      if (apiSet.has('/v1/chat/completions') || apiSet.has('/chat/completions')) {
        endpoints.chat = `${origin}/v1`
      }
      if (apiSet.has('/v1/responses') || apiSet.has('/responses')) {
        endpoints.responses = `${origin}/v1`
      }
    }
    const name =
      typeof parsed.name === 'string' && parsed.name.trim().length > 0 && parsed.name.length <= 64
        ? parsed.name.trim()
        : undefined
    return { ...(name ? { name } : {}), endpoints }
  } catch {
    return { endpoints: {} }
  }
}
