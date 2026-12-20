import type { MarketConnection, MarketServer } from '@shared/marketplace'
import type { BatchInstallHostResult } from '@shared/marketplace-multi-host'
import type { ConnectFlow } from '@renderer/stores/marketplace'

export type McpInstallStage = 'form' | 'oauth' | 'ready'

export type McpInstallOAuthView = 'device' | 'browser' | 'failed' | 'connecting'

/** What a person did with the sign-in of one computer, when several sign in one after another. */
export type SignInOutcome = 'done' | 'skipped'

export interface McpInstallSignInState {
  order: (string | null)[]
  outcome: Record<string, SignInOutcome>
}

export interface McpInstallReadySummary {
  ready: string[]
  failed: string[]
  targetHostId: string | null
}

/** A computer's key in the maps that say what became of its sign-in. */
export const mcpInstallHostKey = (id: string | null): string => id ?? 'local'

/** Picks the host that "Try in session" targets when several hosts finished installing. */
export function resolveMcpInstallReadyHostId(hostIds: readonly (string | null)[]): string | null {
  return hostIds.includes(null) ? null : (hostIds[0] ?? null)
}

/**
 * Resolves the succeeded/skipped Ready summary for a settled multi-host OAuth sign-in flow.
 * Computes `targetHostId` strictly from hosts whose sign-in succeeded rather than reactive `targets`.
 */
export function resolveMcpInstallSignInReady(
  signIn: McpInstallSignInState | null,
  hostName: (id: string | null) => string,
): { ready: McpInstallReadySummary | null; nothingReady: boolean } {
  if (!signIn) return { ready: null, nothingReady: false }
  const hasPending = signIn.order.some((id) => !signIn.outcome[mcpInstallHostKey(id)])
  if (hasPending) return { ready: null, nothingReady: false }
  const settledIds = signIn.order.filter((id) => signIn.outcome[mcpInstallHostKey(id)] === 'done')
  if (settledIds.length === 0) return { ready: null, nothingReady: true }
  return {
    ready: {
      ready: settledIds.map((id) => hostName(id)),
      failed: signIn.order
        .filter((id) => signIn.outcome[mcpInstallHostKey(id)] === 'skipped')
        .map((id) => hostName(id)),
      targetHostId: resolveMcpInstallReadyHostId(settledIds),
    },
    nothingReady: false,
  }
}

/**
 * Resolves the succeeded/failed Ready summary for a completed multi-host non-OAuth batch install.
 * Computes `targetHostId` strictly from hosts whose install succeeded rather than reactive `targets`.
 */
export function resolveMcpInstallBatchReady(
  results: readonly BatchInstallHostResult[],
): McpInstallReadySummary | null {
  const ready = results.filter((result) => result.ok)
  if (ready.length === 0) return null
  return {
    ready: ready.map((result) => result.hostName),
    failed: results.filter((result) => !result.ok).map((result) => result.hostName),
    targetHostId: resolveMcpInstallReadyHostId(ready.map((result) => result.hostId)),
  }
}

/**
 * Resolves the active host for the MCP install sheet:
 * - While a multi-host OAuth sign-in is running, the host currently signing in; once settled,
 *   the succeeded Ready target host (never a skipped host or emptied reactive `targets`).
 * - While a multi-host batch install is ready or running, its succeeded or pinned target host.
 * - While a single-host submit is running or ready, its pinned `submittedHostId` (so installing
 *   does not drop it from `targets` and flip back to local mid-install, mid-OAuth, or on Ready).
 * - Otherwise, the first currently picked target.
 */
export function resolveMcpInstallTargetHostId(params: {
  signIn: McpInstallSignInState | null
  nowId: string | null | undefined
  submittedHostId: string | null | undefined
  targets: readonly (string | null)[]
  batchTargets?: readonly (string | null)[] | null
  readyHostId?: string | null | undefined
}): string | null {
  if (params.signIn) {
    if (params.nowId !== undefined) return params.nowId
    const settledIds = params.signIn.order.filter(
      (id) => params.signIn!.outcome[mcpInstallHostKey(id)] === 'done',
    )
    if (settledIds.length > 0) return resolveMcpInstallReadyHostId(settledIds)
    return params.signIn.order[params.signIn.order.length - 1] ?? null
  }
  if (params.readyHostId !== undefined) return params.readyHostId
  if (params.batchTargets && params.batchTargets.length > 0) {
    return resolveMcpInstallReadyHostId(params.batchTargets)
  }
  if (params.submittedHostId !== undefined) return params.submittedHostId
  return params.targets[0] ?? null
}

/**
 * Advances a single-host OAuth install to `ready` once its connect flow settles and the host's
 * connection state reports `connected`, while keeping failed or in-flight flows on `oauth`.
 */
export function resolveMcpInstallEffectiveStage(params: {
  stage: McpInstallStage
  signIn: McpInstallSignInState | null
  signInReady: boolean
  flow: ConnectFlow | null
  connection: MarketConnection | null
}): McpInstallStage {
  if (params.signInReady) return 'ready'
  if (
    params.stage === 'oauth' &&
    !params.signIn &&
    !params.flow &&
    params.connection?.state === 'connected'
  ) {
    return 'ready'
  }
  return params.stage
}

/** Selects which OAuth panel body to render while the install sheet is in the `oauth` stage. */
export function resolveMcpInstallOAuthView(flow: ConnectFlow | null): McpInstallOAuthView {
  if (flow?.phase === 'waiting' && flow.start?.kind === 'device') return 'device'
  if (flow?.phase === 'waiting' && flow.start?.kind === 'browser') return 'browser'
  if (flow?.phase === 'failed') return 'failed'
  return 'connecting'
}

/** Keeps multi-host installs on `'all'` agents even as completed hosts leave `targets`. */
export function resolveMcpInstallAgents(params: {
  several: boolean
  signIn: McpInstallSignInState | null
  batchReady: boolean
  installingMany?: boolean
  chosenAgents: MarketServer['agents']
}): MarketServer['agents'] {
  return params.several || params.signIn !== null || params.batchReady || params.installingMany
    ? 'all'
    : params.chosenAgents
}
