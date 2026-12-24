import type { ReactNode } from 'react'
import { agentColorVar, agentDotGeometry } from '@shared/agent-color'
import type { AgentColor } from '@shared/settings'
import { externalProvider } from '@shared/external-bots'
import { harnessOf, type AgentId } from '@shared/thread'
import { cn } from '@renderer/lib/utils'
import { useAgentDot } from './use-agent-dot'
import { AGENT_MARKS, type AgentMarkModule } from './marks'
import { ExternalMark } from './marks/external-service'
import { PluginAgentIcon } from './plugin-agent-icon'
import { usePluginAgentIcon } from './use-plugin-agent-icon'

interface AgentMarkProps {
  agent: AgentId
  size?: number
  /** Draw the mark in `currentColor` instead of its brand colors. */
  mono?: boolean
  className?: string
  /** The host the agent is on, where the mark shows outside that host's scope, as a session's. */
  hostId?: string | null
  /** The dot to draw, in place of the one the agent's host reports; null for none. */
  dot?: AgentColor | null
}

/** The ring matches the surface unless an ancestor sets `--agent-dot-ring`. */
export function AgentDot({ color, size }: { color: AgentColor; size: number }) {
  const { diameter, ring } = agentDotGeometry(size)
  return (
    <span
      aria-hidden
      data-agent-dot={color}
      style={{
        backgroundColor: agentColorVar(color),
        width: diameter,
        height: diameter,
        right: -ring,
        bottom: -ring,
        boxShadow: `0 0 0 ${ring}px var(--agent-dot-ring,var(--bg-surface))`,
      }}
      className="absolute rounded-full"
    />
  )
}

/** Overlays the corner dot on a non-harness mark (subagent icon, provider mark, or quota ring). */
export function AgentDotWrap({
  color,
  size,
  className,
  children,
}: {
  color: AgentColor | null
  size: number
  className?: string
  children: ReactNode
}) {
  if (!color) return children
  return (
    <span
      aria-hidden
      data-agent-mark=""
      className={cn('relative inline-flex shrink-0 items-center justify-center', className)}
    >
      {children}
      <AgentDot color={color} size={size} />
    </span>
  )
}

/** Quiet inline palette dot for compact text-only labels that have no mark to overlay on. */
export function AgentColorDot({
  color,
  size = 6,
  className,
}: {
  color: AgentColor
  size?: number
  className?: string
}) {
  return (
    <span
      aria-hidden
      data-agent-dot={color}
      style={{
        backgroundColor: agentColorVar(color),
        width: size,
        height: size,
      }}
      className={cn('inline-block shrink-0 rounded-full', className)}
    />
  )
}

function resolveAgentId(agent: unknown): AgentId | null {
  return typeof agent === 'string' && agent.length > 0 ? (agent as AgentId) : null
}

function resolveAgentMark(agent: AgentId | null): AgentMarkModule | null {
  if (agent === null) return null
  const key = harnessOf(agent)
  return Object.hasOwn(AGENT_MARKS, key) ? AGENT_MARKS[key] : null
}

/**
 * The mark of the agent's harness in its own colors, the only brand colors in the interface; the
 * agents of one harness share it, an added agent's with its dot.
 */
export function AgentMark({
  agent,
  size = 14,
  mono = false,
  className,
  hostId,
  dot,
}: AgentMarkProps) {
  const id = resolveAgentId(agent)
  const icon = resolveAgentMark(id)
  const own = useAgentDot(id, hostId)
  const color = dot === undefined ? own : dot
  const pluginIcon = usePluginAgentIcon(id, hostId)
  const Body = icon?.Body
  const service = id && externalProvider(id)
  const mark = service ? (
    <ExternalMark
      provider={service}
      size={size}
      mono={mono}
      className={cn('block shrink-0', !color && className)}
    />
  ) : pluginIcon ? (
    <PluginAgentIcon src={pluginIcon} size={size} mono={mono} className={color ? '' : className} />
  ) : (
    <svg
      width={size}
      height={size}
      aria-hidden
      viewBox={icon?.viewBox ?? '0 0 24 24'}
      className={cn('block shrink-0', !color && className)}
    >
      {Body ? (
        <Body mono={mono} />
      ) : (
        <g fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinejoin="round">
          <path d="m12 3 8 4.5v9L12 21l-8-4.5v-9Z" />
          <path d="m4 7.5 8 4.5 8-4.5M12 12v9" />
        </g>
      )}
    </svg>
  )
  if (!color) return mark
  return (
    <span aria-hidden data-agent-mark="" className={cn('relative block shrink-0', className)}>
      {mark}
      <AgentDot color={color} size={size} />
    </span>
  )
}

/**
 * A flat avatar with consistent mark and dot proportions across sizes. A one-color mark is in the
 * primary text color, like the name beside it.
 */
export function AgentTile({
  agent,
  mono,
  size = 32,
  hostId,
  dot,
}: {
  agent: AgentId
  mono?: boolean
  size?: number
  hostId?: string | null
  dot?: AgentColor | null
}) {
  const own = useAgentDot(resolveAgentId(agent), hostId)
  const color = dot === undefined ? own : dot
  return (
    <span
      aria-hidden
      data-agent-mark=""
      style={{ width: size, height: size }}
      className="relative grid shrink-0 place-items-center text-primary"
    >
      <AgentMark agent={agent} size={Math.round(size * 0.75)} mono={mono} dot={null} />
      {color && <AgentDot color={color} size={size} />}
    </span>
  )
}
