// Lightweight gate so side-chat passage markers only load once a session has passages.

import { sideChatsOf, useSessionsStore } from '@renderer/stores/sessions'
import { LazySideMarks } from './side-lazy'

export function SideMarks({ sessionId }: { sessionId: string }) {
  const hasPassages = useSessionsStore((s) =>
    sideChatsOf(s.byId, sessionId).some((side) => (side.side?.passages?.length ?? 0) > 0),
  )
  return hasPassages ? <LazySideMarks sessionId={sessionId} /> : null
}
