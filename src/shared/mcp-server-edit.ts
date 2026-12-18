// Pure persistence and outcome propagation helpers for editing kept MCP server configurations.

import type { MarketServer } from './marketplace'

export type MarketServerChangeResult =
  | { ok: true; server: MarketServer }
  | { ok: false; reason: 'missing' }
  | { ok: false; reason: 'failed'; error: string }

export interface ApplyMarketServerChangeInput {
  servers: readonly MarketServer[]
  id: string
  change: (server: MarketServer) => MarketServer
  write: (next: MarketServer) => Promise<void>
  formatError: (error: unknown) => string
  onFailure?: (server: MarketServer, error: string) => void
}

/**
 * Applies a single-server edit against the current kept server list and reports the exact outcome
 * to callers instead of swallowing persistence errors.
 */
export async function applyMarketServerChange(
  input: ApplyMarketServerChangeInput,
): Promise<MarketServerChangeResult> {
  const server = input.servers.find((item) => item.id === input.id)
  if (!server) return { ok: false, reason: 'missing' }
  const next = input.change(server)
  try {
    await input.write(next)
    return { ok: true, server: next }
  } catch (error) {
    const message = input.formatError(error)
    input.onFailure?.(server, message)
    return { ok: false, reason: 'failed', error: message }
  }
}

export interface SubmitMcpServerEndpointInput {
  persist: () => Promise<MarketServerChangeResult>
  onCheck: () => void
  onSaved: () => void
  onError: (message: string | null) => void
  formatFailure: (error: string) => string
  missingError: string
}

/**
 * Coordinates saving an MCP server endpoint form: only triggers post-save health checks and
 * success feedback when persistence actually succeeded; otherwise preserves form input and
 * records the failure state for retry.
 */
export async function submitMcpServerEndpoint(
  input: SubmitMcpServerEndpointInput,
): Promise<boolean> {
  input.onError(null)
  const result = await input.persist()
  if (!result.ok) {
    input.onError(
      result.reason === 'failed' ? input.formatFailure(result.error) : input.missingError,
    )
    return false
  }
  input.onCheck()
  input.onSaved()
  return true
}
