import { useEffect, useState } from 'react'
import type { AgentInboxItem } from '@shared/agent-inbox'
import { botKey, sessionKeyForHost } from '@renderer/lib/host'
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
const isTyping = (el: Element | null) =>
  !!(el?.closest('input,textarea,select,.cm-editor') || (el as HTMLElement)?.isContentEditable)
const rev = (i: AgentInboxItem) => `${i.updatedAt}\0${i.title}\0${i.context ?? ''}\0${i.times ?? 0}`
const ids = <T>(r: Record<string, T>, p: (v: T) => boolean) =>
  new Set(Object.keys(r).filter((k) => p(r[k]!)))
const captureAck = () => ({
  items: new Map(Object.values(useAgentInboxStore.getState().byId).map((i) => [i.id, rev(i)])),
  sessions: ids(useSessionsStore.getState().byId, (s) => s.attention === 'unread'),
  bots: ids(useBotsStore.getState().byId, (b) => b.unread),
})
function mergePre(a: ReturnType<typeof captureAck>, added: Set<string>, t0: number) {
  const { byId, hosts: hs } = useAgentInboxStore.getState()
  const pre = Object.values(byId).filter((i) => i.updatedAt <= t0 && added.has(hs[i.id] ?? 'local'))
  if (!pre.length) return a
  const n = { items: new Map(a.items), sessions: new Set(a.sessions), bots: new Set(a.bots) }
  for (const i of pre) {
    const h = hs[i.id] ?? null
    const rawB = i.botId ?? (i.sender?.kind === 'bot' ? i.sender.id : '')
    const sid = sessionKeyForHost(i.sessionId, h)
    const bid = rawB ? (h ? botKey(h, rawB) : rawB) : ''
    n.items.set(i.id, rev(i))
    if (sid && useSessionsStore.getState().byId[sid]?.attention === 'unread') n.sessions.add(sid)
    if (bid && useBotsStore.getState().byId[bid]?.unread) n.bots.add(bid)
  }
  return n
}
const isFg = () => !vis.isPageHidden() && !vis.isWindowUnfocused() && document.hasFocus()
export function useInboxAutoRead(sender: InboxSenderRow | null | undefined): boolean {
  const [inForeground, setInForeground] = useState(isFg)
  const byId = useAgentInboxStore((s) => s.byId)
  const [ack, setAck] = useState(captureAck)
  useEffect(() => {
    const t0 = Date.now()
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
      useAgentInboxStore.subscribe((s, p) => {
        const add = new Set(Object.keys(s.loadedHosts).filter((h) => !p.loadedHosts[h]))
        if (add.size) setAck((a) => mergePre(a, add, t0))
      }),
    ]
    const onDown = (e: Event) => isFg() && elOf(e)?.closest(INBOX_SEL) && snap()
    const onKey = (e: KeyboardEvent) => {
      if (!isFg() || e.defaultPrevented || e.isComposing || e.metaKey || e.ctrlKey || e.altKey)
        return
      if (/^(Shift|Control|Alt|Meta|Escape|Tab)$/.test(e.key)) return
      const el = elOf(e)
      const nav = /^(ArrowUp|ArrowDown|r|R)$/.test(e.key) && !isTyping(el) && !el?.closest(SIDE_SEL)
      if (el?.closest(INBOX_SEL) || (nav && !useInboxUiStore.getState().requestCardOpen)) snap()
    }
    for (const k of ['focus', 'blur'] as const) window.addEventListener(k, sync, cap)
    window.addEventListener('pointerdown', onDown, cap)
    window.addEventListener('keydown', onKey, cap)
    return () => (unsubs.forEach((u) => u()), ac.abort())
  }, [])
  const { session: ss, bot, sessionId: sid } = sender ?? {}
  if (!inForeground || !sender || (bot?.unread && !ack.bots.has(bot.id))) return false
  if (ss?.attention === 'unread' && !ss.manualUnread && sid && !ack.sessions.has(sid)) return false
  const ok = (i?: AgentInboxItem) => !i?.unread || ack.items.get(i.id) === rev(i)
  return sender.itemIds.every((id) => ack.items.has(id) && ok(byId[id]))
}
