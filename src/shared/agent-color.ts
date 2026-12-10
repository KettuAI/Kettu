// Pure AgentColor dot resolution and sizing helpers shared across the renderer and tray panel.

import { isMultiVendorAgent, type AgentId } from './agents'
import { agentColor, isAgentColor, type AddedAgent, type AgentColor } from './settings'

/** Corner dot diameter and surface ring width for an icon of `size` px. */
export function agentDotGeometry(size: number): { diameter: number; ring: number } {
  const diameter = Math.max(3, Math.min(7, Math.round(size / 4)))
  const ring = Math.min(1.5, diameter / 4)
  return { diameter, ring }
}

/** CSS custom property reference for one of the 6 palette colors in tokens.css. */
export function agentColorVar(color: AgentColor): string {
  return `var(--agent-${color})`
}

export interface AgentDotLookup {
  agentId: AgentId | null
  hostId: string | null
  /** Color reported on the host's live AgentStatus, if loaded. */
  statusColor?: AgentColor | null
  /** Whether a live AgentStatus entry for `agentId` is loaded for `hostId`. */
  statusLoaded: boolean
  /** Local computer's `settings.addedAgents`, used on the local host for instant updates. */
  addedAgents?: readonly AddedAgent[]
}

/**
 * Resolves an agent's color dot across local and remote hosts:
 * - Returns null when no agent is given.
 * - On this computer (`hostId === null`), prefers the configured color in `addedAgents` so changes
 *   in Settings reflect immediately before `agent-host` re-emits status, falling back to the live
 *   status color when settings have not loaded yet.
 * - On a remote host (`hostId !== null`), uses only that host's live status color.
 */
export function resolveAgentDot({
  agentId,
  hostId,
  statusColor,
  statusLoaded,
  addedAgents,
}: AgentDotLookup): AgentColor | null {
  if (agentId === null) return null
  if (hostId === null && addedAgents) {
    const configured = agentColor(addedAgents, agentId)
    if (configured !== null) return configured
  }
  if (statusLoaded) {
    return isAgentColor(statusColor) ? statusColor : null
  }
  return null
}

/** Resolves an agent's color dot for the local menu bar panel with settings fallback. */
export function resolveTrayAgentDot(
  agentId: AgentId,
  byId: ReadonlyMap<AgentId, { color?: AgentColor | null }>,
  addedAgents?: readonly AddedAgent[],
): AgentColor | null {
  const status = byId.get(agentId)
  return resolveAgentDot({
    agentId,
    hostId: null,
    statusColor: status?.color ?? null,
    statusLoaded: status !== undefined,
    addedAgents,
  })
}

export type ModelTriggerGlyphKind = 'provider' | 'agent' | 'model-with-dot' | 'default'

/**
 * Decides what glyph the composer model picker trigger renders so added single-vendor accounts
 * (e.g. `antigravity~2`, `codex~work`, `claude-code~2`) and provider-bound added accounts keep
 * their color dot while default single-vendor accounts preserve the picker's built-in model glyph.
 */
export function resolveModelTriggerGlyphKind({
  hasActiveProvider,
  agentId,
  agentDot,
}: {
  hasActiveProvider: boolean
  agentId: AgentId
  agentDot: AgentColor | null
}): ModelTriggerGlyphKind {
  if (hasActiveProvider) return 'provider'
  if (isMultiVendorAgent(agentId)) return 'agent'
  if (agentDot !== null) return 'model-with-dot'
  return 'default'
}
