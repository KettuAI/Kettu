import { harnessOf, type AgentId } from '@shared/thread'
import { useThreadsStore } from '@renderer/stores/threads'

/**
 * Why Kiro CLI offers no lasting allow in this session: `asked` is the card that waits for the
 * folder's answer, null when the user said no to it. Null where nothing of the folder is held.
 */
export function useUntrustedFolder(
  sessionId: string,
  agentId: AgentId | null,
): { asked: string | null } | null {
  const kiro = agentId !== null && harnessOf(agentId) === 'kiro'
  const asked = useThreadsStore((s) => {
    const state = kiro ? s.replicas[sessionId]?.state : null
    return (
      state?.order.findLast((id) => {
        const entry = state.byId[id]
        return entry?.kind === 'project_mcp' && !entry.notice && entry.decision === null
      }) ?? null
    )
  })
  const declined = useThreadsStore(
    (s) => kiro && Boolean(s.replicas[sessionId]?.state?.session.projectConfigSkipped),
  )
  return asked || declined ? { asked } : null
}
