import type { MarketConnection, MarketServer } from '@shared/marketplace'
import type { ConnectFlow } from '@renderer/stores/marketplace'

export type McpInstallStage = 'form' | 'oauth' | 'ready'

export type McpInstallOAuthView = 'device' | 'browser' | 'failed' | 'connecting'

/** What a person did with the sign-in of one computer, when several sign in one after another. */
export type SignInOutcome = 'done' | 'skipped'

export interface McpInstallSignInState {
  order: (string | null)[]
  outcome: Record<string, SignInOutcome>
}

/** A computer's key in the maps that say what became of its sign-in. */
export const mcpInstallHostKey = (id: string | null): string => id ?? 'local'

/**
 * Resolves the active host for the MCP install sheet: the current multi-host sign-in target,
 * the pinned single-host submit target (so installing does not drop it from `targets` and flip
 * back to local mid-OAuth or on Ready), or the first currently picked target.
 */
export function resolveMcpInstallTargetHostId(params: {
  signIn: McpInstallSignInState | null
  nowId: string | null | undefined
  submittedHostId: string | null | undefined
  targets: readonly (string | null)[]
}): string | null {
  if (params.signIn) {
    return params.nowId !== undefined
      ? params.nowId
      : (params.signIn.order[params.signIn.order.length - 1] ?? null)
  }
  if (params.submittedHostId !== undefined) return params.submittedHostId
  return params.targets[0] ?? null
}

/** Picks the host that "Try in session" targets when several hosts finished installing. */
export function resolveMcpInstallReadyHostId(hostIds: readonly (string | null)[]): string | null {
  return hostIds.includes(null) ? null : (hostIds[0] ?? null)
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
  chosenAgents: MarketServer['agents']
}): MarketServer['agents'] {
  return params.several || params.signIn !== null || params.batchReady ? 'all' : params.chosenAgents
}
