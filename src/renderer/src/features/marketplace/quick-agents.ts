// Lightweight pub-sub for opening the Agents picker from a one-click install toast.

export interface QuickAgentsTarget {
  kind: 'skill' | 'mcp'
  id: string
  hostId: string | null
}

const listeners = new Set<(target: QuickAgentsTarget) => void>()

export function requestQuickAgents(target: QuickAgentsTarget): void {
  for (const listener of listeners) listener(target)
}

export function subscribeQuickAgents(listener: (target: QuickAgentsTarget) => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}
