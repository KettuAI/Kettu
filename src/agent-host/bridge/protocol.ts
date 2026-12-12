// JSONL control protocol and typed error helpers shared between the agent host and native/bridge.

import type { ProviderAuthKind, ProviderProtocol } from '@shared/providers'

export type BridgeWireProtocol = 'claude' | 'openai' | 'openai-response' | 'gemini'

export function toBridgeWireProtocol(protocol: ProviderProtocol): BridgeWireProtocol {
  switch (protocol) {
    case 'anthropic':
      return 'claude'
    case 'chat':
      return 'openai'
    case 'responses':
      return 'openai-response'
    case 'gemini':
      return 'gemini'
  }
}

export type HostToBridgeMessage =
  | {
      type: 'lease_set'
      token: string
      upstreamUrl: string
      agentProtocol: BridgeWireProtocol
      upstreamProtocol: BridgeWireProtocol
      authKind: ProviderAuthKind
      apiKey?: string
      headers?: Record<string, string>
      proxyUrl?: string
    }
  | {
      type: 'lease_delete'
      token: string
    }
  | {
      type: 'proxy_set'
      proxyUrl: string
    }
  | {
      type: 'shutdown'
    }

export type BridgeToHostMessage =
  | {
      type: 'ready'
      host: string
      port: number
      version?: string
    }
  | {
      type: 'port_in_use'
      port: number
      error?: string
    }
  | {
      type: 'conversion_error'
      token: string
      status?: number
      stage?: string
      detail?: string
    }
  | {
      type: 'error'
      message: string
    }

export interface BridgeConversionFailure {
  token: string
  statusCode: number | null
  stage: string | null
  detail: string
  at: number
}

/** Error raised when protocol conversion or the local conversion sidecar fails. */
export class ProtocolConversionError extends Error {
  readonly statusCode: number | null
  readonly stage: string | null

  constructor(
    message: string,
    options?: {
      statusCode?: number | null
      stage?: string | null
      cause?: unknown
    },
  ) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined)
    this.name = 'ProtocolConversionError'
    this.statusCode =
      typeof options?.statusCode === 'number' && Number.isFinite(options.statusCode)
        ? options.statusCode
        : null
    this.stage = options?.stage?.trim() || null
  }
}

export function encodeBridgeMessage(message: HostToBridgeMessage): string {
  return `${JSON.stringify(message)}\n`
}

export function parseBridgeMessage(line: string): BridgeToHostMessage | null {
  const trimmed = line.trim()
  if (!trimmed) return null
  let raw: unknown
  try {
    raw = JSON.parse(trimmed)
  } catch {
    return null
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null
  const o = raw as Record<string, unknown>
  switch (o.type) {
    case 'ready':
      if (typeof o.host !== 'string' || typeof o.port !== 'number' || !Number.isInteger(o.port)) {
        return null
      }
      return {
        type: 'ready',
        host: o.host,
        port: o.port,
        ...(typeof o.version === 'string' ? { version: o.version } : {}),
      }
    case 'port_in_use':
      return {
        type: 'port_in_use',
        port: typeof o.port === 'number' && Number.isInteger(o.port) ? o.port : 0,
        ...(typeof o.error === 'string' ? { error: o.error } : {}),
      }
    case 'conversion_error':
      if (typeof o.token !== 'string' || o.token.length === 0) return null
      return {
        type: 'conversion_error',
        token: o.token,
        ...(typeof o.status === 'number' && Number.isInteger(o.status) ? { status: o.status } : {}),
        ...(typeof o.stage === 'string' ? { stage: o.stage } : {}),
        ...(typeof o.detail === 'string' ? { detail: o.detail } : {}),
      }
    case 'error':
      if (typeof o.message !== 'string') return null
      return {
        type: 'error',
        message: o.message,
      }
    default:
      return null
  }
}
