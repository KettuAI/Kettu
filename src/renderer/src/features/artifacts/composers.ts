import { isOutOfReach } from '@renderer/lib/covered'

// The composers on the page that take what is picked in an artifact beside them. A session's side
// panel may show an artifact while its composer does not: the panel covers it, or the session is
// archived. What is asked then needs a place of its own.

const composers = new Map<string, Set<() => Element | null>>()

/** Notes the composer of a session for as long as it is there; ends with the function returned. */
export function noteComposer(sessionId: string, element: () => Element | null): () => void {
  const of = composers.get(sessionId) ?? new Set()
  composers.set(sessionId, of.add(element))
  return () => {
    of.delete(element)
    if (of.size === 0 && composers.get(sessionId) === of) composers.delete(sessionId)
  }
}

/** Whether a composer of the session is on the page and not under something that covers it. */
export function composerInSight(sessionId: string): boolean {
  return [...(composers.get(sessionId) ?? [])].some((element) => {
    const at = element()
    return !!at?.isConnected && !isOutOfReach(at)
  })
}
