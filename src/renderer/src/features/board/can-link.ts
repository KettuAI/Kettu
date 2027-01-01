import { useBotWorkReadOnly } from '@renderer/stores/bots'
import { useSessionsStore } from '@renderer/stores/sessions'

/**
 * Whether the user can link issues and pull requests to a session: not to a side chat, a subagent,
 * a Bot's chat or a Bot's work session that only the Bot may change, as the session menu and the
 * host have it.
 */
export function useCanLinkReferences(sessionId: string | null): boolean {
  const origin = useSessionsStore((s) => (sessionId ? s.byId[sessionId]?.origin : undefined))
  const bot = useSessionsStore((s) => (sessionId ? s.byId[sessionId]?.bot : undefined))
  const side = useSessionsStore((s) => (sessionId ? !!s.byId[sessionId]?.side : false))
  const readOnly = useBotWorkReadOnly(origin ? { origin, bot } : null)
  return (
    origin !== undefined && origin !== 'bot_main' && origin !== 'subagent' && !side && !readOnly
  )
}
