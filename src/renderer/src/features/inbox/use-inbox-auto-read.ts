import { useEffect, useState } from 'react'
import type { AgentInboxItem } from '@shared/agent-inbox'
import * as vis from '@renderer/lib/page-visibility'
import { useAgentInboxStore } from '@renderer/stores/agent-inbox'
import { useBotsStore } from '@renderer/stores/bots'
import { useSessionsStore } from '@renderer/stores/sessions'
import { useViewStore } from '@renderer/stores/view'
import { useInboxUiStore } from './inbox-store'
import type { InboxSenderRow } from './senders-model'

const INBOX_SEL = '.k-ib-sheet, .k-ib-panel, .k-oi-two, .k-oi-empty-wrap'
const SIDE_SEL = '[data-sidebar-activity-view], .ui-as-side, .kettu-ab-panel'
const elOf = (e: Event) => (e.target instanceof Element ? e.target : null)
const rev = (i: AgentInboxItem) => `${i.updatedAt}\0${i.title}\0${i.context ?? ''}\0${i.times ?? 0}`
const entryOf = (i: AgentInboxItem) => [i.id, rev(i)] as const
const idsOf = <T>(r: Record<string, T>, p: (v: T) => boolean) =>
  new Set(Object.keys(r).filter((k) => p(r[k]!)))
const captureAck = () => ({
  items: new Map(Object.values(useAgentInboxStore.getState().byId).map(entryOf)),
  sessions: idsOf(useSessionsStore.getState().byId, (s) => s.attention === 'unread'),
  bots: idsOf(useBotsStore.getState().byId, (b) => b.unread),
})
const isFg = () =>
  typeof document === 'undefined' ||
  (!vis.isPageHidden() && !vis.isWindowUnfocused() && (!document.hasFocus || document.hasFocus()))

export function useInboxAutoRead(sender: InboxSenderRow | null | undefined): boolean {
  const [inForeground, setInForeground] = useState(isFg)
  const byId = useAgentInboxStore((s) => s.byId)
  const [ack, setAck] = useState(captureAck)
  useEffect(() => {
    const mountedAt = Date.now()
    let seen = new Set(Object.keys(useAgentInboxStore.getState().loadedHosts))
    const ac = new AbortController()
    const cap = { capture: true, signal: ac.signal }
    const sync = () => setInForeground(isFg())
    const snap = () => setAck(captureAck())
    const unsubs = [
      vis.subscribePageVisibility(sync),
      vis.subscribeWindowBlurred(sync),
      useViewStore.subscribe((s, p) => {
        if (s.sidebarResetSeq.overview !== p.sidebarResetSeq.overview && isFg()) snap()
      }),
      useInboxUiStore.subscribe((s, p) => {
        if (s.heldUnreadSenderKey && s.heldUnreadSenderKey !== p.heldUnreadSenderKey) snap()
      }),
      useAgentInboxStore.subscribe((s) => {
        const added = Object.keys(s.loadedHosts).filter((h) => !seen.has(h))
        seen = new Set(Object.keys(s.loadedHosts))
        if (!added.length) return
        const pre = Object.values(s.byId).filter(
          (i) => added.includes(s.hosts[i.id] ?? 'local') && i.updatedAt <= mountedAt,
        )
        if (pre.length) setAck((a) => ({ ...a, items: new Map([...a.items, ...pre.map(entryOf)]) }))
      }),
    ]
    const onDown = (e: Event) => isFg() && elOf(e)?.closest(INBOX_SEL) && snap()
    const onKey = (e: KeyboardEvent) => {
      if (!isFg() || e.metaKey || e.ctrlKey || e.altKey) return
      if (/^(Shift|Control|Alt|Meta|Escape|Tab)$/.test(e.key)) return
      const el = elOf(e)
      const nav = /^(ArrowUp|ArrowDown|r|R)$/.test(e.key) && !el?.closest(SIDE_SEL)
      if (el?.closest(INBOX_SEL) || nav) snap()
    }
    window.addEventListener('focus', sync, { signal: ac.signal })
    window.addEventListener('blur', sync, { signal: ac.signal })
    window.addEventListener('pointerdown', onDown, cap)
    window.addEventListener('keydown', onKey, cap)
    return () => {
      for (const u of unsubs) u()
      ac.abort()
    }
  }, [])
  const s = sender?.session
  const unreadSess = s?.attention === 'unread' && !s.manualUnread && sender?.sessionId
  if (!inForeground || !sender || (unreadSess && !ack.sessions.has(unreadSess))) return false
  if (sender.bot?.unread && !ack.bots.has(sender.bot.id)) return false
  const ok = (i?: AgentInboxItem) =>
    Boolean(i && (i.unread ? ack.items.get(i.id) === rev(i) : ack.items.has(i.id)))
  return sender.itemIds.every((id) => ok(byId[id]))
}
