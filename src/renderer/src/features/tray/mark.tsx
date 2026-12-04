// An agent's mark for the panel, each harness's read only once an account of it shows, so the page
// carries no marks it does not draw.

import { useEffect, useState } from 'react'
import { harnessOf, type AgentId, type HarnessId } from '@shared/agents'
import type { AgentColor } from '@shared/settings'
import type { AgentMarkModule } from '@renderer/components/agents/marks'

const files = import.meta.glob<AgentMarkModule>('../../components/agents/marks/*.tsx', {
  query: '?tray',
})
const loaders = new Map(
  Object.entries(files).map(([path, load]) => [/\/([^/]+)\.tsx$/.exec(path)![1]!, load]),
)
// Harnesses that share another's mark, as the window's list of marks says.
const SHARED: Partial<Record<HarnessId, string>> = { 'qoder-cn': 'qoder' }

const loaded = new Map<HarnessId, AgentMarkModule>()

function useMark(harness: HarnessId): AgentMarkModule | null {
  const [mark, setMark] = useState(() => loaded.get(harness) ?? null)
  useEffect(() => {
    if (mark) return
    const load = loaders.get(SHARED[harness] ?? harness)
    if (!load) return
    let current = true
    void load().then(
      (module) => {
        loaded.set(harness, module)
        if (current) setMark(module)
      },
      (error: unknown) => console.warn(`Could not load the mark of ${harness}`, error),
    )
    return () => {
      current = false
    }
  }, [harness, mark])
  return mark
}

/** The mark in its own colors, an added agent's with its dot; empty room until it is read. */
export function Mark({
  agent,
  size,
  dot,
}: {
  agent: AgentId
  size: number
  dot: AgentColor | null
}) {
  const mark = useMark(harnessOf(agent))
  const svg = mark ? (
    <svg width={size} height={size} viewBox={mark.viewBox} aria-hidden className="block shrink-0">
      <mark.Body mono={false} />
    </svg>
  ) : (
    <span aria-hidden className="block shrink-0" style={{ width: size, height: size }} />
  )
  if (!dot) return svg
  const diameter = Math.max(3, Math.min(7, Math.round(size / 4)))
  const edge = Math.min(1.5, diameter / 4)
  return (
    <span aria-hidden className="relative block shrink-0">
      {svg}
      <span
        className="absolute rounded-full"
        style={{
          backgroundColor: `var(--agent-${dot})`,
          width: diameter,
          height: diameter,
          right: -edge,
          bottom: -edge,
          boxShadow: `0 0 0 ${edge}px var(--tray-badge-ring)`,
        }}
      />
    </span>
  )
}
