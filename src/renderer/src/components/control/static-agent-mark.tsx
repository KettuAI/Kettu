import { useEffect, useState, type ComponentType } from 'react'
import { harnessOf, type AgentId, type HarnessId } from '@shared/agents'
import type { AgentColor } from '@shared/settings'

interface MarkBodyProps {
  mono: boolean
}

interface AgentMarkModule {
  viewBox: string
  Body: ComponentType<MarkBodyProps>
}

const markLoaders = import.meta.glob<AgentMarkModule>('../agents/marks/*.tsx')
const markCache = new Map<string, AgentMarkModule>()

function markFileKey(harness: HarnessId): string {
  const name = harness === 'qoder-cn' ? 'qoder' : harness
  return `../agents/marks/${name}.tsx`
}

function loadMark(harness: HarnessId): Promise<AgentMarkModule | null> {
  const key = markFileKey(harness)
  const cached = markCache.get(key)
  if (cached) return Promise.resolve(cached)
  const loader = markLoaders[key]
  if (!loader) return Promise.resolve(null)
  return loader().then((mod) => {
    markCache.set(key, mod)
    return mod
  })
}

function StaticAgentDot({ color, size }: { color: AgentColor; size: number }) {
  const diameter = Math.max(3, Math.min(7, Math.round(size / 4)))
  const ring = Math.min(1.5, diameter / 4)
  return (
    <span
      aria-hidden
      data-agent-dot={color}
      style={{
        backgroundColor: `var(--agent-${color})`,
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

/**
 * Lightweight presentational agent mark for control overlays: loads only the active harness's
 * SVG module on demand and avoids importing the agents store or host client.
 */
export function StaticAgentMark({
  agent,
  size = 14,
  mono = false,
  className,
  dot = null,
}: {
  agent: AgentId
  size?: number
  mono?: boolean
  className?: string
  dot?: AgentColor | null
}) {
  const harness = harnessOf(agent)
  const key = markFileKey(harness)
  const [asyncLoaded, setAsyncLoaded] = useState<{ key: string; mod: AgentMarkModule } | null>(null)
  const loaded = markCache.get(key) ?? (asyncLoaded?.key === key ? asyncLoaded.mod : null)

  useEffect(() => {
    if (markCache.has(key)) return
    let active = true
    void loadMark(harness).then((mod) => {
      if (active && mod) setAsyncLoaded({ key, mod })
    })
    return () => {
      active = false
    }
  }, [harness, key])

  const mark = loaded ? (
    <svg
      width={size}
      height={size}
      aria-hidden
      viewBox={loaded.viewBox}
      className={!dot && className ? `block shrink-0 ${className}` : 'block shrink-0'}
    >
      <loaded.Body mono={mono} />
    </svg>
  ) : (
    <span
      aria-hidden
      style={{ width: size, height: size }}
      className={!dot && className ? `block shrink-0 ${className}` : 'block shrink-0'}
    />
  )

  if (!dot) return mark
  return (
    <span
      aria-hidden
      data-agent-mark=""
      className={className ? `relative block shrink-0 ${className}` : 'relative block shrink-0'}
    >
      {mark}
      <StaticAgentDot color={dot} size={size} />
    </span>
  )
}
