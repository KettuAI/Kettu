import { useEffect, useRef, useState } from 'react'
import * as vis from '@renderer/lib/page-visibility'
import { useAgentInboxStore } from '@renderer/stores/agent-inbox'
import { useBotsStore } from '@renderer/stores/bots'
import { useSessionsStore } from '@renderer/stores/sessions'
import { useViewStore } from '@renderer/stores/view'
import type { InboxSenderRow } from './senders-model'

const INBOX_SURFACE = '.k-ib-sheet, .k-ib-panel, .k-oi-two, .k-oi-empty-wrap'
const SIDEBAR_OTHER = '[data-sidebar-activity-view], .ui-as-side, .kettu-ab-panel'

const idsWhere = <T extends { id: string }>(rec: Record<string, T>, ok: (v: T) => boolean) =>
  new Set(Object.values(rec).flatMap((v) => (ok(v) ? [v.id] : [])))
const captureAck = () => ({
  items: new Set(Object.keys(useAgentInboxStore.getState().byId)),
  sessions: idsWhere(useSessionsStore.getState().byId, (s) => s.attention === 'unread'),
  bots: idsWhere(useBotsStore.getState().byId, (b) => b.unread),
})
const isInboxForeground = (): boolean =>
  typeof document === 'undefined' ||
  (!vis.isPageHidden() &&
    !vis.isWindowUnfocused() &&
    (typeof document.hasFocus !== 'function' || document.hasFocus()))

export function useInboxAutoRead(sender: InboxSenderRow | null | undefined): boolean {
  const [inForeground, setInForeground] = useState(isInboxForeground)
  const loadedKey = useAgentInboxStore((s) => Object.keys(s.loadedHosts).sort().join(','))
  const resetSeq = useViewStore((s) => s.sidebarResetSeq.overview)
  const [ack, setAck] = useState(captureAck)
  const prevRef = useRef({ loadedKey, resetSeq })

  useEffect(() => {
    const sync = () => setInForeground(isInboxForeground())
    const unsubVis = vis.subscribePageVisibility(sync)
    const unsubBlur = vis.subscribeWindowBlurred(sync)
    const onPointer = (e: PointerEvent) => {
      if (isInboxForeground() && e.target instanceof Element && e.target.closest(INBOX_SURFACE)) {
        setAck(captureAck())
      }
    }
    const onKey = (e: KeyboardEvent) => {
      if (!isInboxForeground() || e.metaKey || e.ctrlKey || e.altKey || e.key === 'Escape') return
      const el = e.target instanceof Element ? e.target : null
      if (!el?.closest(SIDEBAR_OTHER) || el.closest(INBOX_SURFACE)) setAck(captureAck())
    }
    window.addEventListener('focus', sync)
    window.addEventListener('blur', sync)
    window.addEventListener('pointerdown', onPointer, true)
    window.addEventListener('keydown', onKey, true)
    return () => {
      unsubVis()
      unsubBlur()
      window.removeEventListener('focus', sync)
      window.removeEventListener('blur', sync)
      window.removeEventListener('pointerdown', onPointer, true)
      window.removeEventListener('keydown', onKey, true)
    }
  }, [])

  useEffect(() => {
    const changed = prevRef.current.loadedKey !== loadedKey || prevRef.current.resetSeq !== resetSeq
    prevRef.current = { loadedKey, resetSeq }
    if (inForeground && changed) setAck(captureAck())
  }, [inForeground, loadedKey, resetSeq])

  const unreadSession = Boolean(
    sender?.session?.attention === 'unread' &&
    !sender.session.manualUnread &&
    sender.sessionId &&
    !ack.sessions.has(sender.sessionId),
  )
  return Boolean(
    inForeground &&
    sender &&
    sender.itemIds.every((id) => ack.items.has(id)) &&
    !unreadSession &&
    !(sender.bot?.unread && !ack.bots.has(sender.bot.id)),
  )
}
