import { useEffect } from 'react'
import { focusSession, useLiveSessionViewer } from '@renderer/stores/threads'

/** Keeps the session's thread up to date for a pane that shows what is in it. */
export function useTabThread(sessionId: string): void {
  useLiveSessionViewer(sessionId)
  useEffect(() => void focusSession(sessionId), [sessionId])
}
